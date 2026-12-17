// @ts-check
/**
 * Standard fMP4 tracks play directly, with HTTP Range, via the browser's decoders.
 * The page owns access checks and reads. No manifest, directory scan or transcoder.
 * @typedef {{ name: string, source: () => string }} TrackChoice
 * @typedef {{ source: () => string, file?: File, joined?: string }} Track
 */

/**
 * Add a paired-track player to an existing media frame. Video is the clock.
 * @param {{ frame: HTMLElement, video: HTMLVideoElement, primary: string, choices: TrackChoice[],
 *   checkAccess: () => Promise<void>, readFragment: (url: string, signal: AbortSignal) => Promise<Blob> }} options
 * @returns {() => void} Dispose before replacing the viewer or leaving the page.
 */
export function mountTracks({ frame, video, primary, choices, checkAccess, readFragment }) {
  const controller = new AbortController();
  const listen = { signal: controller.signal };
  const audio = document.createElement("audio");
  audio.preload = "metadata";
  const panel = document.createElement("div");
  panel.className = "ql-tracks";
  panel.innerHTML = [
    '<div class="ql-track-controls">',
    '<select aria-label="选择音轨"></select>',
    '<button type="button" class="ql-button" data-local>本机音轨</button>',
    '<button type="button" class="ql-button ql-button--primary" data-pair disabled>组合播放</button>',
    '<button type="button" class="ql-button" data-mute aria-pressed="false" hidden>静音</button>',
    '</div><div class="ql-track-info"><span role="status"></span>',
    '<button type="button" class="ql-button" data-retry hidden>重试</button>',
    '<button type="button" class="ql-button" data-init hidden>补充初始化段</button></div>',
  ].join("");
  frame.classList.add("ql-track-player");
  frame.append(audio, panel);
  const select = panel.querySelector("select");
  const status = panel.querySelector('[role="status"]');
  /** @param {string} name */
  const button = name => /** @type {HTMLButtonElement} */ (panel.querySelector("[data-" + name + "]"));
  const pair = button("pair"), mute = button("mute"), retry = button("retry"), init = button("init");
  const main = /** @type {Track} */ ({ source: () => primary });
  /** @type {Track|null} */
  let extra = null;
  /** @type {Track|null} */
  let failed = null;
  let audioFirst = false, paired = false, epoch = 0;
  let repair = new AbortController();
  const primaryTrack = () => paired && audioFirst ? extra : main;
  const soundTrack = () => audioFirst ? main : extra;

  function offerTracks() {
    if (paired || failed || extra || controller.signal.aborted) return;
    audioFirst = !video.videoWidth;
    const kind = audioFirst ? "视频" : "音轨";
    select.setAttribute("aria-label", "选择" + kind);
    select.replaceChildren(new Option("不合并" + kind, ""));
    const formats = audioFirst ? /\.(m4s|mp4|m4v|webm)$/i : /\.(m4s|m4a|aac|mp3|wav|ogg|opus|flac)$/i;
    choices.forEach(({ name }, i) => {
      if (formats.test(name)) select.add(new Option(name, String(i)));
    });
    button("local").textContent = "本机" + kind;
    button("local").disabled = false;
    status.textContent = (audioFirst ? "当前为音频。" : "") + (select.length > 1 ?
      "可选列表内或本机的" + kind + "，本机文件不会上传。" : "选择本机" + kind + "同步播放，文件不会上传。");
  }

  function unpair() {
    epoch++;
    repair.abort();
    repair = new AbortController();
    video.pause();
    audio.pause();
    audio.removeAttribute("src");
    audio.load();
    if (extra?.file) URL.revokeObjectURL(extra.source());
    if (extra?.joined) URL.revokeObjectURL(extra.joined);
    if (paired && audioFirst) video.src = main.joined || primary;
    failed = extra = null;
    paired = false;
    pair.disabled = true;
    mute.hidden = retry.hidden = init.hidden = true;
    pair.textContent = "组合播放";
  }

  function changeTrack() {
    const local = select.querySelector('option[value="local"]');
    if (select.value === "local") return;
    local?.remove();
    unpair();
    if (select.value) extra = choices[Number(select.value)];
    pair.disabled = !extra;
    status.textContent = extra ? "点“组合播放”，画面和声音将同步控制。" : "单轨播放";
  }
  select.addEventListener("change", changeTrack, listen);

  /** @param {string} accept @param {(file: File) => void} pick */
  function chooseFile(accept, pick) {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = accept;
    input.onchange = () => {
      const file = input.files?.[0];
      if (file && !controller.signal.aborted) pick(file);
    };
    input.click();
  }

  button("local").disabled = true;
  button("local").onclick = () => chooseFile(audioFirst ? "video/*,.m4s" : "audio/*,.m4s,.m4a", file => {
    unpair();
    select.querySelector('option[value="local"]')?.remove();
    const url = URL.createObjectURL(/\.m4s$/i.test(file.name) ?
      file.slice(0, file.size, audioFirst ? "video/mp4" : "audio/mp4") : file);
    extra = { source: () => url, file };
    select.add(new Option("本机 · " + file.name, "local", true, true));
    pair.disabled = false;
    status.textContent = "仅在本机播放，不上传文件。";
  });

  function sync(force = false) {
    if (!paired || failed || !audio.readyState || (!force && (audio.seeking || audio.ended))) return;
    const delta = Math.abs(video.currentTime - audio.currentTime);
    if (delta < (force ? .02 : .18)) return;
    const target = Math.min(video.currentTime, audio.duration || video.currentTime);
    // Native streams without a seekable range can reset to 0 on every seek.
    for (let i = 0; i < audio.seekable.length; i++) {
      if (target >= audio.seekable.start(i) && target <= audio.seekable.end(i)) {
        audio.currentTime = target;
        return;
      }
    }
    if (delta > .5) status.textContent = "音轨暂不可定位，请稍后重新同步，或下载后播放。";
  }
  function volume() {
    audio.volume = video.volume;
    audio.muted = video.muted || mute.getAttribute("aria-pressed") === "true";
  }
  mute.onclick = () => {
    const silent = mute.getAttribute("aria-pressed") !== "true";
    mute.setAttribute("aria-pressed", String(silent));
    mute.textContent = silent ? "取消静音" : "静音";
    volume();
  };

  /** @param {Promise<void>} started */
  function checkPlay(started) {
    const stamp = epoch;
    started.catch(error => {
      if (stamp !== epoch || failed || error.name === "AbortError" || controller.signal.aborted) return;
      video.pause();
      audio.pause();
      status.textContent = "未能同时播放，请点“组合播放”重试或下载后播放。";
      pair.textContent = "组合播放";
    });
  }
  function follow() {
    if (!paired || failed || video.paused || video.seeking) return;
    sync();
    if (audio.paused && !audio.ended) checkPlay(audio.play());
  }
  function playPair() {
    if (!extra) return;
    if (!extra.source()) {
      unpair();
      select.value = "";
      status.textContent = "该文件当前不可用，请重新选择。";
      return;
    }
    if (!paired || failed) {
      paired = true;
      const picture = primaryTrack(), sound = soundTrack();
      if (audioFirst || failed === picture) video.src = picture.joined || picture.source();
      audio.src = sound.joined || sound.source();
      audio.playbackRate = video.playbackRate;
      volume();
    }
    failed = null;
    retry.hidden = init.hidden = true;
    mute.hidden = false;
    status.textContent = "正在同步音画…";
    // Start both from the same user gesture, including on mobile browsers.
    sync(true);
    const stamp = epoch;
    checkPlay(Promise.all([video.play(), audio.play()]).then(() => {
      if (stamp === epoch && !controller.signal.aborted) reportPlaying();
    }));
  }
  pair.onclick = playPair;
  audio.addEventListener("waiting", () => {
    if (paired && !failed) status.textContent = "正在缓冲音轨…";
  }, listen);
  function reportPlaying() {
    if (!paired || failed || audio.paused || video.paused) return;
    status.textContent = "已组合 · 播放、进度和倍速同步";
    pair.textContent = "重新同步";
  }
  audio.addEventListener("playing", reportPlaying, listen);
  video.addEventListener("loadedmetadata", offerTracks, listen);
  audio.addEventListener("loadedmetadata", () => sync(true), listen);
  video.addEventListener("volumechange", volume, listen);
  video.addEventListener("ratechange", () => { audio.playbackRate = video.playbackRate; }, listen);
  video.addEventListener("timeupdate", () => sync(), listen);
  video.addEventListener("playing", follow, listen);
  video.addEventListener("seeked", () => { sync(true); follow(); }, listen);
  for (const event of ["pause", "waiting", "seeking", "ended"]) {
    video.addEventListener(event, () => audio.pause(), listen);
  }

  /** @param {Track} track */
  async function trackError(track) {
    if (!track || controller.signal.aborted) return;
    video.pause();
    audio.pause();
    const stamp = ++epoch;
    failed = track;
    if (track === main) {
      try { await checkAccess(); } catch { /* The page handles expired or protected files. */ }
    }
    if (stamp !== epoch || controller.signal.aborted) return;
    status.textContent = (track === main ? "当前文件" : "所选配轨") +
      "无法播放。检查权限和编码；纯分片需补充匹配的初始化段，也可下载后播放。";
    retry.hidden = false;
    init.hidden = false;
  }
  video.onerror = () => trackError(primaryTrack());
  audio.onerror = () => trackError(soundTrack());
  function retryTrack() {
    if (paired) return playPair();
    failed = null;
    retry.hidden = init.hidden = true;
    status.textContent = "正在读取媒体…";
    video.src = main.joined || primary;
  }
  retry.onclick = retryTrack;

  // A raw moof/mdat fragment is not independently playable. Only join a matching
  // initialization segment after explicit selection; normal tracks remain streamed.
  init.onclick = () => chooseFile(".mp4,.m4s,.m4a,.mp4a,.mp4v", async file => {
    const track = failed, stamp = epoch;
    if (!track) return;
    if (file.size > 2 * 1024 * 1024) {
      status.textContent = "请选择不超过 2 MB 的初始化段。";
      return;
    }
    init.disabled = retry.disabled = pair.disabled = true;
    status.textContent = "正在拼接初始化段…";
    try {
      const fragment = track.file || await readFragment(track.source(), repair.signal);
      if (controller.signal.aborted || stamp !== epoch || track !== failed) return;
      if (track.joined) URL.revokeObjectURL(track.joined);
      track.joined = URL.createObjectURL(new Blob([file, fragment], {
        type: track === primaryTrack() ? "video/mp4" : "audio/mp4",
      }));
      retryTrack();
    } catch {
      if (stamp === epoch) status.textContent = "无法读取分片，请确认访问权限。超过 32 MB 的远端纯分片请下载后合并。";
    } finally {
      init.disabled = retry.disabled = false;
      pair.disabled = !extra;
    }
  });
  status.textContent = "正在读取媒体…";
  video.src = primary;
  return () => {
    controller.abort();
    repair.abort();
    video.onerror = audio.onerror = null;
    video.pause();
    audio.pause();
    if (extra?.file) URL.revokeObjectURL(extra.source());
    for (const track of [main, extra]) if (track?.joined) URL.revokeObjectURL(track.joined);
  };
}
