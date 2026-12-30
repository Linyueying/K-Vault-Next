// @ts-check
/// <reference path="../../types/workspace-classic.d.ts" />
(() => {
  const coverSection = document.getElementById('show-cover');
  const coverOpen = document.getElementById('cover-open');
  const coverMedia = document.getElementById('cover-media');
  const pager = /** @type {HTMLElement} */ (coverSection.querySelector('.cover__pager'));
  const shareButton = document.getElementById('share-page');
  const filterBar = document.getElementById('show-filter-bar');
  const journal = document.getElementById('journal');
  const grid = document.getElementById('journal-grid');
  const status = document.getElementById('gallery-status');
  const more = /** @type {HTMLButtonElement} */ (document.getElementById('more-work'));
  const workTemplate = /** @type {HTMLTemplateElement} */ (document.getElementById('work-template'));
  const seriesTemplate = /** @type {HTMLTemplateElement} */ (document.getElementById('series-template'));
  const dialog = /** @type {HTMLDialogElement} */ (document.getElementById('show-lightbox'));
  const stage = dialog.querySelector('.lightbox__stage');
  const zoomMedia = /** @type {HTMLElement} */ (dialog.querySelector('.lightbox__media'));
  const downloadBtn = document.getElementById('lightbox-download');
  const motion = window.matchMedia('(prefers-reduced-motion: no-preference)');
  const staticView = () => !motion.matches || document.documentElement.dataset.perf === 'low';
  const activeAnimations = new Set();
  const ease = 'cubic-bezier(.2,.8,.2,1)';

  const settings = { showTagFilter: true, showShareButton: true, allowDownload: false };
  const groups = new Map();
  const cards = new Map();
  const allItems = [];
  let selectedGroup = null;
  let coverIndex = 0;
  let coverItem = null;
  let startupCover = null;
  let cursor = null;
  let loading = false;
  let viewing = null;
  let closing = false;
  let zoomAnimation = null;
  let borrowedImage = null;

  function wrappedIndex(index, length) {
    return ((index % length) + length) % length;
  }

  function pad2(n) {
    return String(n).padStart(2, '0');
  }

  function animate(element, keyframes, duration, options = {}) {
    if (staticView() || !element?.animate) return null;
    const animation = element.animate(keyframes, { duration, easing: ease, ...options });
    activeAnimations.add(animation);
    const release = () => activeAnimations.delete(animation);
    animation.finished.then(release, release);
    return animation;
  }

  function syncMotion() {
    const off = staticView();
    document.documentElement.toggleAttribute('data-show-static', off);
    // 切换为静态显示时，完成正在进行的预览过渡并归还焦点。
    if (off) for (const effect of activeAnimations) effect.finish();
  }
  motion.addEventListener?.('change', syncMotion);
  new MutationObserver(syncMotion).observe(document.documentElement, { attributes:true, attributeFilter:['data-perf'] });
  syncMotion();

  function applySettings(incoming) {
    Object.assign(settings, incoming);
    window.applyShowStyle(settings.style);
    document.documentElement.dataset.showCaptions = settings.showCaptions === false ? 'off' : 'on';
    const title = String(settings.title || 'Show').trim() || 'Show';
    document.title = title + ' · K-Vault';
    const wordmark = document.getElementById('show-wordmark');
    wordmark.firstChild.textContent = title;
    wordmark.classList.toggle('is-long', title.length > 10);
    const eyebrow = document.getElementById('show-eyebrow');
    eyebrow.textContent = settings.eyebrow ?? '影像手记';
    eyebrow.hidden = !eyebrow.textContent.trim();
    if (settings.intro != null) document.getElementById('show-intro').textContent = settings.intro;
    const labels = { gallery: 'DARKROOM GALLERY', filmstrip: 'CONTACT SHEET' };
    document.getElementById('show-footer-style').textContent = labels[document.documentElement.dataset.showStyle] || '';
  }

  function ratioFrom(media, fallback) {
    return (media?.naturalWidth && media.naturalHeight && media.naturalWidth / media.naturalHeight) ||
      (media?.videoWidth && media.videoHeight && media.videoWidth / media.videoHeight) || fallback;
  }

  function startMedia(media, priority = 'auto') {
    if (!media?.dataset.source) return;
    if (media.tagName === 'IMG') media.fetchPriority = priority;
    media.src = media.dataset.source;
    delete media.dataset.source;
  }

  function createMedia(item, isZoom, allowStartup = true) {
    const video = item.kind === 'video';
    const early = allowStartup && startupCover?.id === item.id && !isZoom ? startupCover : null;
    const media = early ? early.image : document.createElement(video ? 'video' : 'img');
    if (early) startupCover = null;
    if (video) {
      media.preload = 'metadata';
      media.playsInline = true;
      media.controls = isZoom;
      media.setAttribute('aria-label', item.title);
      if (!isZoom) {
        media.muted = true;
        media.disablePictureInPicture = true;
      }
    } else {
      media.alt = isZoom ? item.title : '';
      media.draggable = false;
      media.decoding = 'async';
    }
    if (!early) {
      media.dataset.source = item.src;
      if (isZoom) startMedia(media, 'high');
    }
    return media;
  }

  function attachMedia(container, media, item) {
    const notice = document.createElement('span');
    notice.className = 'media-unavailable';
    const icon = document.createElement('i');
    icon.className = window.KVault.fileIconClass(item.fileName, item.kind === 'video' ? 'video/*' : 'image/*');
    icon.setAttribute('aria-hidden', 'true');
    notice.append(icon, '暂时无法显示这件作品');
    notice.hidden = true;
    const showError = () => {
      media.hidden = true;
      notice.hidden = false;
    };
    if (media.dataset.failed) showError();
    else media.addEventListener('error', showError, { once: true });
    container.append(media, notice);
  }

  function addPlayBadgeIfVideo(frame, item) {
    if (item.kind !== 'video') return;
    const play = document.createElement('span');
    play.className = 'play-badge';
    play.textContent = '▶';
    play.setAttribute('aria-hidden', 'true');
    frame.append(play);
  }

  // 仅在作品接近视口时读取原文件，包括横向胶片中尚未滚到的作品。
  const mediaObserver = typeof IntersectionObserver === 'function' ? new IntersectionObserver(entries => {
    for (const { target, isIntersecting } of entries) {
      if (!isIntersecting) continue;
      mediaObserver.unobserve(target);
      startMedia(target.querySelector('img,video'));
    }
  }, { rootMargin: '240px' }) : null;

  function currentItems() {
    return selectedGroup ? selectedGroup.items : allItems;
  }

  function mediaLabel(item) {
    return (item.kind === 'video' ? '播放 ' : '放大 ') + item.title;
  }

  function showCover(index, transition = true) {
    const items = currentItems();
    if (!items.length) return;
    coverIndex = wrappedIndex(index, items.length);
    const item = items[coverIndex];
    pager.hidden = items.length < 2;
    document.getElementById('cover-count').textContent = pad2(coverIndex + 1) + ' / ' + pad2(items.length);
    if (item === coverItem) return;
    const media = createMedia(item, false);
    coverMedia.replaceChildren();
    attachMedia(coverMedia, media, item);
    startMedia(media, 'high');
    addPlayBadgeIfVideo(coverMedia, item);
    coverOpen.hidden = false;
    coverOpen.setAttribute('aria-label', mediaLabel(item));
    if (transition && coverItem) animate(media, [{ opacity: .45 }, { opacity: 1 }], 240);
    coverItem = item;
  }

  coverOpen.addEventListener('click', () => openViewer(currentItems(), coverIndex, coverOpen));
  /** @type {NodeListOf<HTMLButtonElement>} */ (pager.querySelectorAll('[data-step]')).forEach(button => {
    button.addEventListener('click', () => showCover(coverIndex + Number(button.dataset.step)));
  });
  coverSection.addEventListener('keydown', event => {
    if (!['ArrowLeft', 'ArrowRight'].includes(event.key)) return;
    event.preventDefault();
    showCover(coverIndex + (event.key === 'ArrowLeft' ? -1 : 1));
  });

  function enableSwipe(element, step) {
    let start = null;
    let suppressClick = false;
    element.addEventListener('pointerdown', event => {
      if (!event.isPrimary || event.button !== 0 || /** @type {Element} */ (event.target).tagName === 'VIDEO') return;
      suppressClick = false;
      start = { id: event.pointerId, x: event.clientX, y: event.clientY };
      element.setPointerCapture(event.pointerId);
    });
    element.addEventListener('lostpointercapture', () => { start = null; });
    element.addEventListener('pointerup', event => {
      if (start?.id !== event.pointerId) return;
      const dx = event.clientX - start.x;
      const dy = event.clientY - start.y;
      start = null;
      suppressClick = Math.abs(dx) > 10;
      if (Math.abs(dx) > Math.max(44, Math.abs(dy))) step(dx < 0 ? 1 : -1);
    });
    element.addEventListener('click', event => {
      if (suppressClick && event.detail) event.stopImmediatePropagation();
    }, true);
  }
  enableSwipe(coverOpen, direction => showCover(coverIndex + direction));
  enableSwipe(zoomMedia, stepViewer);

  function createGroup(label) {
    const group = { label, items: [], container: grid };
    if (document.documentElement.dataset.showStyle === 'journal') return group;
    const node = /** @type {HTMLElement} */ (seriesTemplate.content.firstElementChild.cloneNode(true));
    node.querySelector('h3').textContent = label;
    node.querySelector('.series__index').textContent = pad2(groups.size + 1);
    group.node = node;
    group.container = node.querySelector('.series__works');
    group.count = node.querySelector('.series__count');
    if (document.documentElement.dataset.showStyle === 'filmstrip') {
      const rail = group.container;
      group.nav = node.querySelector('.series__nav');
      const updateNav = () => {
        group.nav.hidden = rail.scrollWidth <= rail.clientWidth + 1;
        group.nav.firstElementChild.disabled = rail.scrollLeft <= 1;
        group.nav.lastElementChild.disabled = rail.scrollLeft + rail.clientWidth >= rail.scrollWidth - 1;
      };
      group.nav.querySelectorAll('button').forEach(button => {
        button.addEventListener('click', () => {
          rail.scrollBy({
            left: Number(button.dataset.step) * rail.clientWidth * .8,
            behavior: staticView() ? 'instant' : 'smooth',
          });
        });
      });
      rail.addEventListener('scroll', updateNav, { passive: true });
      if (typeof ResizeObserver === 'function') new ResizeObserver(updateNav).observe(rail);
      group.updateNav = updateNav;
    }
    grid.append(node);
    return group;
  }

  function addWork(item, group) {
    const card = /** @type {HTMLButtonElement} */ (workTemplate.content.firstElementChild.cloneNode(true));
    const frame = card.querySelector('.work-media');
    const media = createMedia(item, false, false);
    card.setAttribute('aria-label', mediaLabel(item));
    attachMedia(frame, media, item);
    addPlayBadgeIfVideo(frame, item);
    card.querySelector('.work__title').textContent = item.title;
    const caption = /** @type {HTMLElement|null} */ (card.querySelector('.work__caption'));
    caption.textContent = item.caption || '';
    caption.hidden = !item.caption;
    card.querySelector('.work__label').textContent = group.node
      ? pad2(group.items.length) + (item.kind === 'video' ? ' VID' : ' IMG')
      : group.label;
    card.addEventListener('click', () => {
      const items = group.node ? group.items : currentItems();
      openViewer(items, items.indexOf(item), card);
    });
    cards.set(item.id, card);
    group.container.append(card);
    if (mediaObserver) mediaObserver.observe(frame);
    else startMedia(media);
  }

  let filterAnimation;
  function addFilter(group) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'kv-segment__item';
    const label = document.createElement('span');
    label.textContent = group ? group.label : '全部';
    const count = document.createElement('span');
    count.className = 'kv-segment__count';
    button.append(label, count);
    button.setAttribute('aria-pressed', String(selectedGroup === group));
    button.addEventListener('click', () => {
      if (selectedGroup === group) return;
      selectedGroup = group;
      filterBar.querySelector('[aria-pressed="true"]').setAttribute('aria-pressed', 'false');
      button.setAttribute('aria-pressed', 'true');
      for (const series of groups.values()) {
        const hidden = selectedGroup !== null && series !== selectedGroup;
        if (series.node) series.node.hidden = hidden;
        else for (const item of series.items) cards.get(item.id).hidden = hidden;
      }
      showCover(0, false);
      filterAnimation?.cancel();
      filterAnimation = animate(grid, [{ opacity: .6 }, { opacity: 1 }], 160);
    });
    filterBar.append(button);
    return count;
  }

  const totalCount = addFilter(null);
  function appendItems(items) {
    const updated = new Set();
    for (const item of items) {
      if (cards.has(item.id)) continue;
      const tag = String(item.tag || '').normalize('NFKC').trim();
      const key = tag.toLowerCase();
      let group = groups.get(key);
      if (!group) {
        group = createGroup(tag ? '#' + tag : '未加标签');
        groups.set(key, group);
        group.filterCount = addFilter(group);
      }
      allItems.push(item);
      group.items.push(item);
      addWork(item, group);
      const node = group.node || cards.get(item.id);
      node.hidden = selectedGroup !== null && selectedGroup !== group;
      updated.add(group);
    }
    journal.hidden = !allItems.length;
    filterBar.hidden = settings.showTagFilter === false || groups.size < 2;
    document.getElementById('show-stat-works').textContent = pad2(allItems.length);
    document.getElementById('show-stat-groups').textContent = pad2(groups.size);
    totalCount.textContent = String(allItems.length);
    for (const group of updated) {
      group.filterCount.textContent = String(group.items.length);
      if (group.count) group.count.textContent = group.items.length + ' 件作品';
      group.updateNav?.();
    }
    showCover(coverIndex);
  }

  function lockPageScroll() {
    const scrollbarWidth = Math.max(
      0,
      window.innerWidth - document.documentElement.clientWidth,
      window.innerWidth - document.body.clientWidth
    );
    // 在隐藏滚动条前记录其宽度，避免底图和预览动画的起点偏移。
    document.documentElement.style.setProperty('--scrollbar-comp', scrollbarWidth + 'px');
    document.documentElement.classList.add('show-zoomed');
  }

  function unlockPageScroll() {
    document.documentElement.classList.remove('show-zoomed');
    document.documentElement.style.removeProperty('--scrollbar-comp');
  }

  function restoreViewerImage() {
    if (!borrowedImage) return;
    const { image, frame } = borrowedImage;
    image.alt = '';
    frame.prepend(image);
    borrowedImage = null;
  }

  // 从裁切缩略图过渡到原比例预览。切换作品或源卡片离开视口时只淡入淡出。
  function zoomFrames() {
    const from = viewing.trigger.querySelector('.work-media').getBoundingClientRect();
    const to = zoomMedia.getBoundingClientRect();
    const full = { transform: 'none', clipPath: 'inset(0 round 6px)', opacity: 1 };
    if (viewing.index !== viewing.initial || !from.width || !to.width || from.bottom <= 0 ||
        from.top >= innerHeight || from.left >= innerWidth || from.right <= 0) {
      return [{ transform: 'scale(.96)', opacity: 0 }, full];
    }
    const scale = Math.max(from.width / to.width, from.height / to.height);
    const dx = from.left + from.width / 2 - to.left - to.width / 2;
    const dy = from.top + from.height / 2 - to.top - to.height / 2;
    const x = Math.max(0, (to.width - from.width / scale) / 2);
    const y = Math.max(0, (to.height - from.height / scale) / 2);
    return [{
      transform: `translate(${dx}px, ${dy}px) scale(${scale})`,
      clipPath: `inset(${y}px ${x}px round ${12 / scale}px)`,
      opacity: 1,
    }, full];
  }

  function drawViewer() {
    const item = viewing.items[viewing.index];
    const sourceBox = viewing.index === viewing.initial ? viewing.trigger : cards.get(item.id);
    const source = sourceBox?.querySelector('img,video');
    let media = source;
    if (source?.tagName === 'IMG' && !source.hidden && source.complete && source.naturalWidth) {
      borrowedImage = { image: source, frame: source.parentElement };
      source.alt = item.title;
    } else {
      media = createMedia(item, true, false);
    }
    const updateRatio = () => {
      if (!zoomMedia.contains(media)) return;
      const ratio = ratioFrom(media, ratioFrom(source, 4 / 3));
      zoomMedia.style.setProperty('--zoom-ratio', String(Math.min(3.2, Math.max(.33, ratio))));
    };
    if (!borrowedImage) {
      media.addEventListener(item.kind === 'video' ? 'loadedmetadata' : 'load', updateRatio, { once: true });
    }
    zoomMedia.replaceChildren();
    if (borrowedImage) zoomMedia.append(media);
    else attachMedia(zoomMedia, media, item);
    updateRatio();

    dialog.querySelector('h2').textContent = item.title;
    const caption = /** @type {HTMLParagraphElement} */ (dialog.querySelector('.lightbox__text p'));
    caption.textContent = item.caption || '';
    caption.hidden = !item.caption;
    dialog.querySelector('.lightbox__text').scrollTop = 0;
    dialog.querySelector('.lightbox__count').textContent = (viewing.index + 1) + ' / ' + viewing.items.length;
    /** @type {HTMLElement} */ (dialog.querySelector('.lightbox__controls')).hidden = viewing.items.length < 2;
    if (downloadBtn) downloadBtn.hidden = !(settings.allowDownload && item.src);
  }

  downloadBtn?.addEventListener('click', () => {
    const item = viewing?.items[viewing.index];
    if (closing || downloadBtn.hidden || !settings.allowDownload || !item?.src) return;
    void closeViewer();
    window.KVault.scheduleDownload({ url: item.src, fileName: item.fileName || item.title, source: 'show',
      file: { telegramChunked: item.telegramChunked } });
  });

  function openViewer(items, index, trigger) {
    if (dialog.open) return;
    viewing = { items, index, initial: index, trigger };
    drawViewer();
    lockPageScroll();
    dialog.showModal();
    zoomAnimation = animate(zoomMedia, zoomFrames(), 340);
    if (staticView()) dialog.dataset.open = 'true';
    else requestAnimationFrame(() => { if (dialog.open && !closing) dialog.dataset.open = 'true'; });
  }

  function stepViewer(direction) {
    if (!viewing || viewing.items.length < 2 || closing) return;
    zoomAnimation?.cancel();
    restoreViewerImage();
    viewing.index = wrappedIndex(viewing.index + direction, viewing.items.length);
    drawViewer();
    zoomAnimation = animate(zoomMedia, [
      { opacity: 0, transform: 'translateX(' + (direction * 26) + 'px)' },
      { opacity: 1, transform: 'none' },
    ], 220);
  }

  async function closeViewer() {
    if (!viewing || closing) return;
    closing = true;
    zoomAnimation?.cancel();
    zoomMedia.querySelector('video')?.pause();
    delete dialog.dataset.open;
    const exit = animate(zoomMedia, zoomFrames().reverse(), 240, { fill: 'forwards' });
    if (exit) await exit.finished.catch(() => {});
    restoreViewerImage();
    if (viewing.trigger === coverOpen) showCover(viewing.index);
    dialog.close();
    exit?.cancel();
    zoomMedia.replaceChildren();
    unlockPageScroll();
    viewing.trigger.focus({ preventScroll: true });
    viewing = null;
    closing = false;
  }

  dialog.querySelector('[data-close]').addEventListener('click', closeViewer);
  /** @type {NodeListOf<HTMLButtonElement>} */ (dialog.querySelectorAll('[data-step]')).forEach(button => {
    button.addEventListener('click', () => stepViewer(Number(button.dataset.step)));
  });
  dialog.addEventListener('click', event => {
    if (event.target === dialog || event.target === stage) void closeViewer();
  });
  dialog.addEventListener('cancel', event => {
    event.preventDefault();
    void closeViewer();
  });
  dialog.addEventListener('keydown', event => {
    if (/** @type {Element} */ (event.target).tagName === 'VIDEO' || !['ArrowLeft', 'ArrowRight'].includes(event.key)) return;
    event.preventDefault();
    stepViewer(event.key === 'ArrowLeft' ? -1 : 1);
  });

  /** @param {MouseEvent} [event] */
  async function loadWorks(event) {
    if (loading) return;
    const previous = event?.detail === 0 && event.currentTarget === more && document.activeElement === more
      ? new Set(currentItems()) : null;
    const previousGroup = selectedGroup;
    loading = true;
    more.disabled = true;
    status.textContent = '正在加载作品…';
    try {
      let isDisabled = false;
      for (let page = 0; page < 4; page += 1) {
        let data;
        const startup = cursor === null ? window.showStartup : null;
        if (startup) {
          delete window.showStartup;
          const initial = await startup;
          if (!initial) throw new Error();
          data = initial.page;
          startupCover = initial.coverImage;
        } else {
          const response = await fetch('/api/show' + (cursor ? '?before=' + cursor : ''), { cache: 'no-store' });
          if (!response.ok) throw new Error();
          data = await response.json();
        }
        if (cursor === null && data.settings) {
          applySettings(data.settings);
        }
        if (data.disabled || data.settings?.enabled === false) {
          isDisabled = true;
          cursor = null;
          break;
        }
        if (!Array.isArray(data.items)) throw new Error("invalid works response");
        cursor = data.next;
        appendItems(data.items);
        if ((data.items && data.items.length) || !cursor) break;
      }
      if (isDisabled) {
        downloadBtn.hidden = true;
        if (dialog.open) void closeViewer();
        shareButton.hidden = true;
        coverSection.hidden = true;
        filterBar.hidden = true;
        journal.hidden = true;
        status.textContent = 'Show 展示页当前未对外开放。';
        more.hidden = true;
      } else {
        shareButton.hidden = settings.showShareButton === false;
        coverSection.hidden = false;
        status.textContent = !allItems.length && !cursor ? '还没有发布的作品。' : '';
        more.textContent = '查看更多';
        more.hidden = !cursor;
      }
    } catch {
      status.textContent = '作品暂时加载失败。';
      more.textContent = '重试';
      more.hidden = false;
    } finally {
      more.disabled = false;
      loading = false;
      if (previous && selectedGroup === previousGroup &&
          (document.activeElement === document.body || document.activeElement === more)) {
        const firstNew = currentItems().find(item => !previous.has(item));
        const card = firstNew && cards.get(firstNew.id);
        if (card?.isConnected && !card.closest('[hidden]')) card.focus();
        else if (!more.hidden && more.isConnected) more.focus({ preventScroll: true });
      }
    }
  }

  shareButton.addEventListener('click', async () => {
    const url = new URL('/show', location.href).href;
    if (navigator.share) {
      try {
        await navigator.share({ title: document.title, url });
        return;
      } catch (error) {
        if (error.name === 'AbortError') return;
      }
    }
    if (await KVault.copy(url)) KVault.showToast('链接已复制', 'success');
    else KVault.showToast('可从地址栏复制链接');
  });

  more.addEventListener('click', loadWorks);
  void loadWorks();
})();
