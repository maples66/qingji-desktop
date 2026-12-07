/* 轻记 · 侧边悬浮窗：peek（半露）→ card（悬停全展）→ panel（备忘面板）
   显隐由 settings.activeMode 驱动（与钉屏互斥）。防抖：380ms 冷却 + 520ms 折叠延时 */
"use strict";
const $ = s => document.querySelector(s);
const { uid, esc, fmtTime, snippet, migrate, defaultSettings } = window.QD;
const { renderList, renderRead } = window.QW;
const root = $("#p");

const GEO = {
  hidden: [62, 104, 23],
  peek:   [62, 104, 23],
  card:   [260, 132, 0],   /* v1.4.5-alpha8：单条最近备忘预览卡片，紧凑，不再多行工具栏 */
  panel:  [408, 620, 0]
};

let notes = [], cats = [], settings = defaultSettings(), lastSent = null;
let state = "hidden", desktopVisible = true, lastSwitch = Date.now(), collapseT = null;
let geoLock = false, geoQueue = null, readId = null;
/* 用户主动要求显示悬浮窗时的宽限期：此刻前台可能刚被切到别的应用（非桌面），
   若立刻按「非桌面」判定会把把手藏掉，表现为「点了没反应 / 闪一下就没了」 */
let explicitUntil = 0, explicitT = null;
function markExplicit(ms) {
  explicitUntil = Date.now() + ms;
  clearTimeout(explicitT);
  explicitT = setTimeout(syncWants, ms + 200);
}

/* ── 几何：合并连续请求，一请求在途时只保留最新目标 ── */
function applyGeo() { geoQueue = GEO[state]; if (!geoLock) flushGeo(); }
async function flushGeo() {
  geoLock = true;
  const g = geoQueue; geoQueue = null;
    try { await Bridge.dock(g[0], g[1], g[2], state !== "hidden", settings.panelMonitor === "primary"); } catch {}
  geoLock = false;
  if (geoQueue) flushGeo();
}
function cooldownOk() {
  const n = Date.now();
  if (n - lastSwitch < 200) return false;   /* 展开/折叠冷却收紧，避免迟钝 */
  lastSwitch = n;
  return true;
}
function setState(s, force) {
  if (s === state) return;
  if (!force && !cooldownOk()) return;
  else lastSwitch = Date.now();
  clearTimeout(collapseT);
  state = s; root.dataset.state = s;
  applyGeo();
  if (s === "panel") { render(); setTimeout(() => { try { $("#quick").focus(); } catch {} }, 120); }
}
function wanted() {              /* 悬浮窗是否应出现：模式为 dock + 总开关 + 仅桌面判定 */
  const onlyDesk = settings.floatOnlyDesktop;
  return settings.dockEnabled && settings.activeMode === "dock" && (!onlyDesk || desktopVisible || Date.now() < explicitUntil);
}
function syncWants() {
  if (!wanted()) { if (state !== "hidden") setState("hidden", true); }
  else if (state === "hidden") setState("peek", true);
}

/* ── 数据（notes/cats）与配置（settings）分开持久化 ── */
function persistData(immediate) {
  const payload = JSON.stringify({ version: 2, notes, cats });
  if (payload === lastSent) return;
  lastSent = payload;
  clearTimeout(persistData.t);
  const send = () => Bridge.save(JSON.parse(payload)).then(res => {
    /* 磁盘上存在更新版本时同步过来，避免本窗口一直带旧版本号反复被判冲突 */
    if (QW.applyResolved(notes, res && res.resolved)) lastSent = null;
  }).catch(() => {});
  if (immediate) send();
  else persistData.t = setTimeout(send, 400);
}
function persistSettings() { Bridge.configSave(Object.assign({ version: 2 }, settings)); }
const persist = persistData;
function applyTheme() {
const t = settings.theme;
/* 已知主题直接生效；auto / 未知值回退跟随系统 */
if (window.QD.THEMES.some(x => x.id === t)) setTheme(t);
else setTheme(matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light");
}
async function reload() {
  try {
    let d = window.QD.migrateData(await Bridge.load());
    notes = d.notes; cats = d.cats;
    settings = window.QD.migrateSettings(await Bridge.configLoad());
    applyTheme();
  } catch {}
  render(); syncWants();
}
function setTheme(th) { document.documentElement.dataset.theme = th; }

/* ── 右键管理菜单（把手与面板通用）── */
function ctxAnchor(x, y) { return { getBoundingClientRect: () => ({ left: x, top: y, right: x, bottom: y, width: 0, height: 0 }) }; }
function panelMenuItems() {
  const onlyDesk = settings.floatOnlyDesktop !== false;
  return [
    { key: "open", label: state === "panel" ? "收起面板" : "展开面板", run: () => setState(state === "panel" ? "peek" : "panel", true) },
    { key: "main", label: "打开主界面", run: () => backToMain() },
    { key: "desk", label: onlyDesk ? "改为始终显示" : "改为仅桌面显示", run: () => { settings.floatOnlyDesktop = !onlyDesk; persistSettings(true); syncWants(); } },
    { key: "off", label: "关闭悬浮窗", run: () => { closeFloat(); } },
  ];
}
document.addEventListener("contextmenu", e => {
  e.preventDefault();
  QW.openMenu(ctxAnchor(e.clientX, e.clientY), panelMenuItems());
});

/* ── 渲染 ── */
function renderCardPreview() {
  /* v1.4.5-alpha8：卡片只显示一条「最近/选中」备忘的标题 + 摘要 + 计数提示；
     整张卡是一个点击热区（点击展开完整面板），没有多行工具栏 */
  const arr = QW.undone(notes);
  const top = arr[0];
  const titleEl = $("#ccTitle"), sumEl = $("#ccSummary"), hintEl = $("#ccHint");
  if (!top) {
    titleEl.textContent = "还没有备忘";
    sumEl.textContent = "点击展开面板速记一条";
    hintEl.hidden = true;
    return;
  }
  const unt = !!top.untitled;
  const title = unt ? "" : (top.title || "");
  const firstLine = (top.text || "").split("\n").map(s => s.trim()).filter(Boolean)[0] || "";
  titleEl.textContent = unt ? (firstLine || "（无标题）") : (title || "（无标题）");
  sumEl.textContent = unt ? ((top.text || "").split("\n").slice(1).join(" ").slice(0, 60) || "点击展开面板查看详情") : snippet(top.text, 60);
  const n = arr.length;
  hintEl.hidden = false;
  hintEl.textContent = n > 1 ? `还有 ${n - 1} 条待办 · 点击查看全部 →` : "点击查看完整面板 →";
}
function itemHtml(n) {
  const done = QW.effectiveDone(n);
  /* 置顶：与主界面一致的红色描边标签 */
  const pinTag = n.pinned ? '<span class="pl-pin">置顶</span>' : "";
  const unt = !!n.untitled;
  return `<li class="pitem ${done ? "is-done" : ""}" data-open="${n.id}" style="--nc:${n.color || "var(--blue)"}">
    <button class="done-box ${done ? "checked" : ""}" data-done="${n.id}"><i class="ic ${done ? "ic-checkbox-checked" : "ic-checkbox"}"></i></button>
    <div class="pi-main"><div class="pi-t">${pinTag}<span class="pi-tt${unt ? " pi-unt" : ""}">${ unt ? (esc(QW.summaryOf(n)) || "（无内容）") : (esc(n.title) || "（无标题）") }</span>${QW.isRepeating(n.freq) ? '<i class="ic ic-nav-repeat"></i>' : ""}${QW.timerControls(n)}</div></div></li>`;
}
function render() {
  const arr = QW.undone(notes);
  $("#gCount").textContent = arr.length;
  renderCardPreview();
  if (state === "panel") {
    const r = readId && notes.find(x => x.id === readId && !x.deleted);
    if (r) renderRead($("#pBody"), r, cats);
    else renderList($("#pBody"), notes, cats, "暂无待办；已完成的备忘可在主界面查看", { ctx: "panel", compact: (settings.listDensity || "standard") === "compact" });
  }
}

/* ── 完成切换 ── */
function toggleDone(id) {
  const n = notes.find(x => x.id === id); if (!n) return;
  n.done = !QW.effectiveDone(n); n.doneAt = n.done ? Date.now() : null;
  QW.applyDoneToText(n);
  QW.touchNote(n);
  persist(true); render();
}

/* ── 悬停交互：碰到 → 单条摘要卡片；点击 → 展开完整面板 ── */
let expandT = null;
let previewOpen = false;   /* true = 悬停展开的预览态，离开即收起 */
$("#grip").addEventListener("pointerenter", () => {
  if (state !== "peek") return;
  clearTimeout(expandT);
  /* v1.4.5-alpha8：悬停只显示「最近一条备忘」的紧凑摘要卡，不再直接展开完整面板；
     避免默认视图出现多行工具栏，用户想再看全部就点击卡片 */
  expandT = setTimeout(() => { if (state === "peek") { previewOpen = true; setState("card"); } }, 180);
});
$("#grip").addEventListener("pointerleave", () => clearTimeout(expandT));
$("#card").addEventListener("pointerenter", () => { clearTimeout(collapseT); clearTimeout(expandT); });
$("#card").addEventListener("pointerleave", () => {
  clearTimeout(collapseT);
  collapseT = setTimeout(() => { if (state === "card") setState("peek"); }, 420);
});
$("#panel").addEventListener("pointerenter", () => { clearTimeout(collapseT); clearTimeout(expandT); });
$("#panel").addEventListener("pointerleave", () => {
  if (!previewOpen) return;          /* 点击固定展开的不自动收起 */
  clearTimeout(collapseT);
  collapseT = setTimeout(() => { if (state === "panel") { previewOpen = false; setState("peek"); } }, 420);
});
$("#grip").addEventListener("click", () => {
  if (state === "panel") { readId = null; setState("peek", true); return; }
  if (state === "card")  { readId = null; previewOpen = false; setState("panel", true); return; }
  if (state === "peek")  { previewOpen = false; setState("panel", true); }
});
$("#card").addEventListener("click", () => { readId = null; previewOpen = false; setState("panel", true); });
$("#panelX").addEventListener("click", () => { readId = null; previewOpen = false; setState("peek", true); });
/* 关闭悬浮窗 = 销毁面板窗口（回收渲染进程）。
   applyMode 之前先把设置落盘；销毁由 Rust 完成，之后不能再 await 自己。 */
async function closeFloat() {
  settings.activeMode = "none";
  try { await Bridge.configSave(Object.assign({ version: 2 }, settings)); } catch {}
  Bridge.applyMode("none");
}
function backToMain() {
  closeFloat();
  Bridge.showMain();
}
$("#panelHome").addEventListener("click", backToMain);
$("#pBody").addEventListener("click", e => onOpenClick(e));
function handleDone(e, fn, after) {
  const d = e.target.closest("[data-done]");
  if (d) { fn(d.dataset.done); return true; }
  return false;
}
function onOpenClick(e) {
  if (handleDone(e, toggleDone, render)) return;
  /* 列表里的计时控件：开始 / 暂停（继续）/ 更多（结束、打开悬浮窗） */
  const tb = e.target.closest("[data-timer]");
  if (tb) {
    e.stopPropagation();
    const id = tb.dataset.timer;
    if (tb.dataset.act === "menu") {
      const n = notes.find(x => x.id === id); if (!n) return;
      QW.openMenu(tb, [
        { key: "stop", label: "结束计时并确认完成", run: () => QW.timerAction("stop", id, { getNotes: () => notes, save: () => persist(true), origin: "panel", render: () => render() }) },
        { key: "float", label: "打开计时悬浮窗", run: () => QW.timerAction("float", id, { getNotes: () => notes, save: () => persist(true), setCtx: (nn, o) => { settings.timer = { id: nn.id, title: nn.title || "", origin: o, at: Date.now() }; persistSettings(true); }, origin: "panel", render: () => render() }) }
      ]);
      return;
    }
    QW.timerAction(tb.dataset.act, id, {
      getNotes: () => notes,
      save: () => persist(true),
      setCtx: (nn, o) => { settings.timer = { id: nn.id, title: nn.title || "", origin: o, at: Date.now() }; persistSettings(true); },
      origin: "panel",
      render: () => render()
    });
    return;
  }
  const o = e.target.closest("[data-open]");
  if (o && state === "panel") { readId = o.dataset.open; render(); return; }
  if (e.target.closest("[data-back]")) { readId = null; render(); return; }
  if (e.target.closest("[data-editmain]")) {
    if (readId) localStorage.setItem("qingji.editNote", readId);
    Bridge.showMain();
  }
}

/* 速记 */
function bindQuick(sel, tipSel) {
  QW.bindQuickSave(sel, tipSel, {
    getNotes: () => notes,
    getCats: () => cats,
    setNotes: v => { notes = v; },
    afterSave: () => render(),
    tipText: "回车保存"
  });
}
bindQuick("#quick", "#qTip");

addEventListener("keydown", e => {
  if (e.key === "Escape" && state === "panel") { readId = null; setState("peek", true); }
});

/* 计时器标签每秒就地刷新 */
setInterval(() => {
  if (!notes.some(n => QW.timerRunning(n))) return;
  QW.refreshTimerChips(notes);
}, 1000);

/* 顶部班次倒计时 */
QW.mountWorkClock($("#phClock"), {
  get: () => settings.workClock,
  save: v => { settings.workClock = Object.assign({}, settings.workClock, v); persistSettings(); }
});

/* ── 启动 ── */
(async function boot() {
  /* 窗口是按需新建的：mode-changed 事件可能在监听器注册前就发过了。
     先读一次配置，若本次就是为「悬浮窗」而建的，给一段宽限期，
     避免 reload() 里的 syncWants() 因为「前台此刻不是桌面」刚建好就把自己藏回去。 */
  try {
    const c0 = window.QD.migrateSettings(await Bridge.configLoad());
    settings = c0;
    if (c0.activeMode === "dock") markExplicit(6000);
  } catch {}
  await reload();
  Bridge.onChange(raw => {
    try { const d = window.QD.migrateData(JSON.parse(raw)); notes = d.notes; cats = d.cats; render(); syncWants(); } catch {}
  });
  Bridge.onConfigChanged(cfg => {
    try { settings = window.QD.migrateSettings(cfg); applyTheme(); render(); syncWants(); } catch {}
  });
  Bridge.onModeChanged(mode => {
    settings.activeMode = mode;
    reload();   /* 重新读取最新数据，确保手动改回未完成的备忘即时出现 */
    if (mode === "dock") { if (state === "hidden") setState("peek", true); markExplicit(6000); }
    else { if (state !== "hidden") setState("hidden", true); }
  });
  /* v1.4.5-alpha8：互斥替换的轻量提示——当用户从主界面或托盘切模式导致另一浮窗被静默关闭时，
     由当前存活的浮窗（或刚被建起来的这个）用 toast 说明，而不是让用户以为程序没响应 */
  function showSwitchHint(h) {
    if (!h || !h.from || !h.to) return;
    if (h.from === h.to) return;                 /* 无实际变化 */
    if (h.to !== "dock") return;                 /* 本窗口只在被切到 dock 时提示 */
    const label = h.from === "stick" ? "钉屏便签" : (h.from === "dock" ? "悬浮窗" : null);
    if (!label) return;                          /* from==="none" 是首次启用，不算被替换 */
    const tip = $("#tip"); if (!tip) return;
    tip.textContent = `悬浮窗已启用，${label}已收起`;
    tip.classList.add("show");
    clearTimeout(showSwitchHint.t);
    showSwitchHint.t = setTimeout(() => tip.classList.remove("show"), 2600);
  }
  if (window.__QJ_MODE_HINT) { try { showSwitchHint(window.__QJ_MODE_HINT); } catch {} }
  if (Bridge.onModeSwitchHint) Bridge.onModeSwitchHint(showSwitchHint);
  Bridge.onDockReinit(() => { settings.activeMode = "dock"; persistSettings(); reload(); if (state === "hidden") setState("peek", true); markExplicit(6000); });
  Bridge.onDesktopVisible(v => { desktopVisible = v; syncWants(); });
  Bridge.onAppTick(() => { try { render(); } catch {} });   /* 心跳：重算「已逾期」等时间文案 */
  syncWants();
  QW.enableAltDrag("panel");
})();
