/**
 * dock-indicator.mjs —— 底部 Dock 液态玻璃 + 滑动指示器 + 跟手拖拽
 * ---------------------------------------------------------------------------
 * 验证 upload.html 底部 Dock 改造：
 *   ① 指示器存在且「玻璃化」（渐变 + inset 高光 + spring 过渡）
 *   ② 点击各格 → 指示器真实渲染位右移（读 getBoundingClientRect，不读 --dock-pos，
 *      后者只是输入、会造成假阳性）
 *   ③ slot 1（上传设置）在存储/目录两 tab 间切换不漂移，slot 3 停在「更多功能」
 *   ④ 跟手拖拽 → 2px 细粒度采样全程无瞬移（相邻位移 ≤ 步长×4）+ 松手吸附到
 *      最近格并执行对应抽屉行为；且拖后不误触发点击
 *   ⑤ 容器高透（背景 alpha 显著低于原不透明玻璃）
 *   ⑥ 无横向溢出、无 JS 报错
 *   ⑦ 移动视口：padding 收紧、blur 降级 ≤14px、指示器仍等分对齐
 *
 * 前置：本地全栈 `npx wrangler pages dev ./ ...`（BASE 默认 8099）
 * 运行：BASE=http://127.0.0.1:8099 BASIC_USER=admin BASIC_PASS=123 \
 *        node scripts/verify/dock-indicator.mjs
 */
import { loadPlaywright, findChrome } from "./_playwright.mjs";

const { chromium } = await loadPlaywright();

const BASE = process.env.BASE || "http://127.0.0.1:8099";
const USER = process.env.BASIC_USER || "admin";
const PASS = process.env.BASIC_PASS || "123";

let failures = 0;
const ok = (m) => console.log(`PASS  ${m}`);
const bad = (m) => { failures++; console.log(`FAIL  ${m}`); };
const near = (a, b, tol) => Math.abs(a - b) <= tol;

// dev 环境 BASIC 认证门会对匿名 /api/* 轮询回 401，属环境副作用
const IGNORE = /Failed to load resource|401|Unauthorized|net::|ERR_/i;

async function loginAndBoot(page) {
  await page.goto(`${BASE}/upload.html`, { waitUntil: "domcontentloaded" });
  await page.evaluate(async ({ u, p }) => {
    await fetch("/api/auth/login", {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: u, password: p }),
    }).catch(() => {});
  }, { u: USER, p: PASS });
  await page.goto(`${BASE}/upload.html`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("#app .dock", { timeout: 15000 });
  await page.waitForTimeout(1500);
}

/** 指示器真实渲染左边界（唯一可信来源） */
const indicatorLeft = (page) =>
  page.evaluate(() => {
    const el = document.querySelector(".dock__indicator");
    return el ? el.getBoundingClientRect().left : -1;
  });

async function main() {
  const browser = await chromium.launch({
    executablePath: findChrome(),
    args: ["--no-sandbox", "--disable-dev-shm-usage"],
  });

  /* ---------- 桌面视口 ---------- */
  const ctx = await browser.newContext({ viewport: { width: 1200, height: 900 } });
  const page = await ctx.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  page.on("console", (m) => { if (m.type() === "error" && !IGNORE.test(m.text())) errors.push(m.text()); });

  await loginAndBoot(page);

  // ① 指示器存在 + 玻璃化
  const style = await page.evaluate(() => {
    const el = document.querySelector(".dock__indicator");
    if (!el) return null;
    const cs = getComputedStyle(el);
    return {
      bg: cs.backgroundImage,
      shadow: cs.boxShadow,
      transition: cs.transition,
      radius: cs.borderTopLeftRadius,
    };
  });
  if (!style) { bad("未找到 .dock__indicator"); }
  else {
    ok("存在 .dock__indicator");
    /linear-gradient/.test(style.bg) ? ok("指示器为渐变玻璃底") : bad(`指示器无渐变底：${style.bg}`);
    /inset/.test(style.shadow) ? ok("指示器含 inset 高光") : bad(`指示器缺 inset 高光：${style.shadow}`);
    /cubic-bezier/.test(style.transition) ? ok("指示器过渡为 spring 曲线") : bad(`指示器过渡无曲线：${style.transition}`);
  }

  // ② 点击各格 → 指示器真实右移
  // 注意：抽屉打开时 modal-mask(z-index 2000) 会覆盖 dock(z-index 100)，
  // dock 不可点 —— 这是既有产品行为。故每次点击前先关抽屉。
  const closeDrawer = async () => {
    await page.evaluate(() => {
      const app = document.querySelector("#app")._vnode.component.proxy;
      app.showDrawer = false;
    });
    await page.waitForTimeout(450);
  };

  const xs = [];
  for (const slot of [0, 1, 2, 3]) {
    await closeDrawer();
    await page.click(`.dock__btn[data-dock-slot="${slot}"]`);
    await page.waitForTimeout(700);
    xs.push(await indicatorLeft(page));
  }
  const mono = xs.every((v, i) => i === 0 || v > xs[i - 1] + 20);
  mono ? ok(`点击 0→3 指示器逐格右移：${xs.map((v) => Math.round(v)).join(" → ")}`)
       : bad(`指示器未逐格右移：${xs.map((v) => Math.round(v)).join(" → ")}`);

  // 回主控台
  await closeDrawer();
  await page.click('.dock__btn[data-dock-slot="0"]');
  await page.waitForTimeout(700);
  const x0 = await indicatorLeft(page);
  near(x0, xs[0], 2) ? ok("回主控台指示器复位到第 1 格") : bad(`复位偏差：${x0} vs ${xs[0]}`);

  // ③ 同槽位多 tab 映射（storage 与 folder 共享 slot 1；menu 停在 slot 3）
  await closeDrawer();
  await page.click('.dock__btn[data-dock-slot="1"]');
  await page.waitForTimeout(700);
  const xSlot1 = await indicatorLeft(page);
  near(xSlot1, xs[1], 2) ? ok("上传设置停在指示器第 2 格") : bad(`上传设置落点异常：${xSlot1} vs ${xs[1]}`);

  const folderTab = page.locator('.drawer-tab', { hasText: "上传目录" }).first();
  if (await folderTab.count().catch(() => 0)) {
    await folderTab.scrollIntoViewIfNeeded();
    await folderTab.click({ timeout: 5000 });
    await page.waitForTimeout(700);
    const xAfterFolder = await indicatorLeft(page);
    near(xAfterFolder, xSlot1, 2)
      ? ok("抽屉内切到「上传目录」后指示器仍在第 2 格（storage/folder 共槽）")
      : bad(`切 tab 后指示器漂移：${xAfterFolder} vs ${xSlot1}`);
  } else {
    console.log("SKIP  未找到「上传目录」tab（未登录时隐藏），跳过共槽子项");
  }

  await closeDrawer();
  await page.click('.dock__btn[data-dock-slot="3"]');
  await page.waitForTimeout(700);
  const xMore = await indicatorLeft(page);
  near(xMore, xs[3], 2) ? ok("更多功能停在指示器第 4 格") : bad(`更多功能落点异常：${xMore} vs ${xs[3]}`);

  // ④ 跟手拖拽 → 连续跟手 + 吸附 + 不误触发点击
  await closeDrawer();
  await page.click('.dock__btn[data-dock-slot="0"]');
  await page.waitForTimeout(600);
  const dock = await page.locator(".dock").boundingBox();
  if (dock) {
    const y = dock.y + dock.height / 2;
    const startX = dock.x + dock.width * 0.12;
    await page.mouse.move(startX, y);
    await page.mouse.down();

    // 先越过 6px 死区锁定横向
    await page.mouse.move(startX + 10, y, { steps: 2 });
    await page.waitForTimeout(60);

    /* ④a 无瞬移硬断言（本脚本的核心防线）
       ------------------------------------------------------------------
       历史 bug：位移曾是 `i * 步长 + dragX` 双变量叠加，换格时 i 跳一整格
       而 dragX 已含该位移 → 指示器瞬移一整个槽位（实测 +102~125px）。
       根治方式：位移改为单一浮点 --dock-pos，换格不再改变任何变量语义。
       判据：以 2px 步长连续移动，逐点采样 getBoundingClientRect().left。
       跟手时位移应≈手指位移，故相邻采样差应贴住 2px；一旦出现阶跃
       （换格重新累计）就会飙到 ~100px。取 4×步长(=8px) 作上限：
       既容忍采样抖动与 transition 残留，又远低于一个槽位宽度。 */
    const SAMPLING_PX = 2;             // 手指每步移动的像素
    const JUMP_LIMIT = SAMPLING_PX * 4; // 单次采样允许的最大位移（像素）
    const fineSamples = [];
    const span = dock.width * 0.75;    // 拖过约 3 格
    const fineSteps = Math.round(span / SAMPLING_PX);
    for (let i = 1; i <= fineSteps; i++) {
      const tx = startX + (span * i) / fineSteps;
      await page.mouse.move(tx, y);
      fineSamples.push(await indicatorLeft(page));
    }
    let maxJump = 0;
    let jumpAt = -1;
    for (let i = 1; i < fineSamples.length; i++) {
      const d = fineSamples[i] - fineSamples[i - 1];
      if (Math.abs(d) > Math.abs(maxJump)) { maxJump = d; jumpAt = i; }
    }
    Math.abs(maxJump) <= JUMP_LIMIT
      ? ok(`拖拽全程无瞬移（${fineSamples.length} 点采样，最大相邻位移 ${maxJump.toFixed(1)}px ≤ ${JUMP_LIMIT.toFixed(0)}px）`)
      : bad(`检测到瞬移：第 ${jumpAt} 个采样点突跳 ${maxJump.toFixed(1)}px（上限 ${JUMP_LIMIT.toFixed(0)}px）`);

    // 跟手判据：整体单调递增，且存在「非格点」的中间位置
    const samples = fineSamples;
    const monoCount = samples.filter((v, i) => i === 0 || v > samples[i - 1] - 1).length;
    const slotXs = xs; // 先前点击得到的四格坐标
    const offGrid = samples.filter(
      (v) => slotXs.every((s) => Math.abs(v - s) > 6)
    ).length;
    monoCount >= samples.length - 1
      ? ok(`拖拽过程连续跟手（${samples.length} 个采样大体单调）`)
      : bad(`拖拽不跟手（采样：${samples.map((v) => Math.round(v)).join(",")}）`);
    offGrid >= 2
      ? ok(`指示器可停在格间（${offGrid}/${samples.length} 个非格点位置）`)
      : bad(`指示器只会在格点间跳动（非格点仅 ${offGrid} 个）`);

    await page.mouse.move(startX + dock.width * 0.5, y, { steps: 4 });
    await page.mouse.up();
    await page.waitForTimeout(800);

    const xDrag = await indicatorLeft(page);
    const landedSlot = xs.reduce((best, v, i) => (Math.abs(v - xDrag) < Math.abs(xs[best] - xDrag) ? i : best), 0);
    landedSlot >= 1
      ? ok(`拖拽后吸附到第 ${landedSlot + 1} 格（x=${Math.round(xDrag)}）`)
      : bad(`拖拽后未离开首格（x=${Math.round(xDrag)}）`);
    // 吸附精度：落点必须与目标格坐标几乎重合（弹簧动画结束后）
    near(xDrag, xs[landedSlot], 2)
      ? ok(`吸附落点与目标格重合（${xDrag.toFixed(1)} vs ${xs[landedSlot].toFixed(1)}）`)
      : bad(`吸附落点偏离目标格：${xDrag.toFixed(1)} vs ${xs[landedSlot].toFixed(1)}`);

    // 拖拽落点对应的抽屉状态应已打开
    const state = await page.evaluate(() => {
      const app = document.querySelector("#app")._vnode.component.proxy;
      return { showDrawer: app.showDrawer, tab: app.activeDrawerTab };
    });
    state.showDrawer
      ? ok(`拖拽已执行对应行为（showDrawer=true, tab=${state.tab}）`)
      : bad("拖拽后未打开对应抽屉");

    // 拖后不误触发点击：拖到 slot1 上方松手后，页面不应再被合成 click 二次切换
    const before = await page.evaluate(() => document.querySelector("#app")._vnode.component.proxy.activeDrawerTab);
    await page.waitForTimeout(120);
    const after = await page.evaluate(() => document.querySelector("#app")._vnode.component.proxy.activeDrawerTab);
    before === after ? ok("拖拽后无重复点击副作用") : bad(`拖拽后状态被二次改变：${before} → ${after}`);
  } else {
    bad("取不到 .dock 边界，拖拽测试跳过");
  }

  // ⑤ 容器高透
  const dockStyle = await page.evaluate(() => {
    const el = document.querySelector(".dock");
    const cs = getComputedStyle(el);
    const m = cs.backgroundColor.match(/rgba?\(([^)]+)\)/);
    const parts = m ? m[1].split(",").map((s) => parseFloat(s)) : [];
    return {
      alpha: parts.length === 4 ? parts[3] : 1,
      backdrop: cs.backdropFilter || cs.webkitBackdropFilter || "",
    };
  });
  dockStyle.alpha <= 0.6
    ? ok(`Dock 背景高透（alpha=${dockStyle.alpha}）`)
    : bad(`Dock 背景仍不透明（alpha=${dockStyle.alpha}）`);
  /blur\(/.test(dockStyle.backdrop) && /saturate\(/.test(dockStyle.backdrop)
    ? ok(`Dock backdrop-filter 含 blur + saturate（${dockStyle.backdrop}）`)
    : bad(`Dock backdrop-filter 异常：${dockStyle.backdrop}`);

  // ⑤b 指示器宽度必须与按钮槽宽一致 —— 这是「右边超出」的根因。
  // absolute 元素的 % 参照 padding box（含 dock padding），若只减 gap
  // 就会宽出 2*pad/4，且误差随索引累积放大（第 4 格明显越界）。
  const widths = await page.evaluate(() => {
    const ind = document.querySelector(".dock__indicator").getBoundingClientRect();
    const btns = Array.from(document.querySelectorAll(".dock__btn")).map(
      (b) => b.getBoundingClientRect().width
    );
    return { indW: ind.width, btnW: btns[0], allBtnW: btns };
  });
  near(widths.indW, widths.btnW, 1)
    ? ok(`指示器宽度与按钮槽宽一致（${widths.indW.toFixed(1)} vs ${widths.btnW.toFixed(1)}）`)
    : bad(`指示器宽度偏移：${widths.indW.toFixed(1)} vs ${widths.btnW.toFixed(1)}（差 ${(widths.indW - widths.btnW).toFixed(1)}px）`);

  // ⑤c 最后一格不得越出 dock 右内缘（误差累积的最终判据）
  const lastSlot = await page.evaluate(() => {
    const dock = document.querySelector(".dock");
    const ind = document.querySelector(".dock__indicator");
    const cs = getComputedStyle(dock);
    const pad = parseFloat(cs.paddingLeft);
    const dr = dock.getBoundingClientRect();
    // 把指示器移到最后一格所需的位移
    const ir = ind.getBoundingClientRect();
    const lastBtn = document.querySelector('.dock__btn[data-dock-slot="3"]').getBoundingClientRect();
    return {
      indW: ir.width,
      innerRight: dr.right - pad,
      lastBtnRight: lastBtn.right,
      lastBtnLeft: lastBtn.left,
    };
  });
  near(lastSlot.lastBtnRight, lastSlot.innerRight, 1)
    ? ok(`末格按钮右缘贴齐 dock 内地缘（${lastSlot.lastBtnRight.toFixed(1)} vs ${lastSlot.innerRight.toFixed(1)}）`)
    : bad(`末格按钮右缘越界：${lastSlot.lastBtnRight.toFixed(1)} vs ${lastSlot.innerRight.toFixed(1)}`);

  // ⑥ 无横向溢出（不开 isMobile，见 README 已知坑）
  const overflow = await page.evaluate(() => ({
    sw: document.documentElement.scrollWidth,
    cw: document.documentElement.clientWidth,
  }));
  overflow.sw <= overflow.cw + 1
    ? ok(`无横向溢出（scrollWidth=${overflow.sw} clientWidth=${overflow.cw}）`)
    : bad(`横向溢出：scrollWidth=${overflow.sw} clientWidth=${overflow.cw}`);

  errors.length === 0 ? ok("无 JS 报错") : bad(`JS 报错：${errors.slice(0, 3).join(" | ")}`);

  await ctx.close();

  /* ---------- 移动视口 ---------- */
  const mctx = await browser.newContext({
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 3,
    hasTouch: true,
  });
  const mpage = await mctx.newPage();
  const merr = [];
  mpage.on("pageerror", (e) => merr.push(String(e)));
  await loginAndBoot(mpage);

  const m = await mpage.evaluate(() => {
    const dock = document.querySelector(".dock");
    const ind = document.querySelector(".dock__indicator");
    const cs = getComputedStyle(dock);
    const r = dock.getBoundingClientRect();
    const ir = ind.getBoundingClientRect();
    const pad = parseFloat(cs.paddingLeft);
    const gap = parseFloat(cs.columnGap || cs.gap);
    const inner = r.width - pad * 2;
    const slotW = (inner - gap * 3) / 4;
    // i=3 时右边缘理论值
    return {
      pad,
      innerRight: r.right - pad,
      slot3Right: ir.left + slotW * 3 + gap * 3 + slotW,
      blur: cs.backdropFilter || "",
    };
  });
  near(m.pad, 5, 0.6) ? ok(`移动端 dock padding 收紧至 5px（实测 ${m.pad}）`)
                      : bad(`移动端 padding 未收紧：${m.pad}`);
  near(m.slot3Right, m.innerRight, 2.5)
    ? ok(`指示器 4 格右缘对齐 dock 内地缘（${Math.round(m.slot3Right)} vs ${Math.round(m.innerRight)}）`)
    : bad(`指示器槽位不对齐：${Math.round(m.slot3Right)} vs ${Math.round(m.innerRight)}`);
  /blur\(/.test(m.blur) ? ok("移动端 dock 仍保留模糊") : bad(`移动端模糊丢失：${m.blur}`);
  // dock 内联的 --glass-blur 特异性高于共享层媒体查询，必须显式降级
  const mBlurPx = parseFloat((m.blur.match(/blur\(([\d.]+)px\)/) || [])[1] || "-1");
  mBlurPx > 0 && mBlurPx <= 14
    ? ok(`移动端 dock blur 已降级（${mBlurPx}px ≤ 14px）`)
    : bad(`移动端 dock blur 未降级：${mBlurPx}px`);
  merr.length === 0 ? ok("移动端无 JS 报错") : bad(`移动端 JS 报错：${merr.slice(0, 2).join(" | ")}`);

  await mctx.close();
  await browser.close();

  console.log("-----------------------------------------------");
  if (failures) {
    console.log(`存在 ${failures} 项失败`);
    process.exit(1);
  }
  console.log("ALL PASS");
}

main().catch((e) => {
  console.error("脚本异常：", e);
  process.exit(1);
});
