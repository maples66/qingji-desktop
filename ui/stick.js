/* 轻记 · 钉屏便签：贴桌面、透明、碰到显形；钉住锁定位置与大小；仅在桌面模式可操作 */
"use strict";
const $ = s => document.querySelector(s);
const { esc, fmtTime, migrate, defaultSettings } = window.QD;
const { renderList, renderRead, live } = window.QW;
const w = Bridge.self();
const root = $("#s");

let notes = [], cats = [], settings = defaultSettings(), lastSent = null, readId = null, pinned = false;
let desktopVisible = true, winVisible = false;

function persistData(immediate) {
  const payload = JSON.stringify({ version: 2, notes, cats });
  if (payload === lastSent) return;
  lastSent = payload;
  clearTimeout(persistData.t);
  const send = () => Bridge.save(JSON.parse(payload)).then(res => {
    /* 磁盘上存在更新版本时同步过来，避免本窗口一直带旧版本号反复被判冲突 */
    if (QW.applyResolved(notes, res && res.resolved)) lastSent = null;
  }).catch(() => {});
  (immediate ? send() : (persistData.t = setTimeout(send, 600)));
}
function persistSettings(immediate) {
  clearTimeout(persistSettings.t);
  const obj = Object.assign({ version: 2 }, settings);
  if (immediate) { persistSettings.t = null; return Bridge.configSave(obj); }
  return new Promise(res => {
    persistSettings.t = setTimeout(() => Bridge.configSave(obj).then(res), 300);
  });
}
const persist = persistData;

/* ── 透明度 / 悬停显形 ── */
function applyOpacity() {
  const op = Math.max(0, Math.min(100, settings.stick.opacity));
  root.style.setProperty("--sop", op / 100);
  $("#opVal").textContent = op + "%";
  $("#opRange").value = op;
  document.querySelectorAll("#opPop .op-p").forEach(b => b.classList.toggle("on", +b.dataset.op === op));
}
/* 触碰显形只在「未锁定」时生效：锁定后保持设定透明度，鼠标经过不再变化 */
root.addEventListener("pointerenter", () => { if (!pinned) root.classList.add("reveal"); });
root.addEventListener("pointerleave", () => { root.classList.remove("reveal"); $("#opPop").hidden = true; });

/* ── 钉住 / 未钉住 ── */
function applyPin() {
  pinned = !!settings.stick.pinned;
  $("#sPin").classList.toggle("on", pinned);
  $("#sPin").title = pinned ? "已锁定：位置与大小固定，鼠标触碰不改变透明度（点击解锁）" : "未锁定：可拖动、可调整大小，鼠标触碰时取消透明（点击锁定）";
  $("#sResize").hidden = pinned;
  $("#sHead").classList.toggle("movable", !pinned);
  root.classList.toggle("locked", pinned);
  if (pinned) root.classList.remove("reveal");
  try { w.setResizable(!pinned); } catch {}
}
$("#sPin").onclick = () => { settings.stick.pinned = !settings.stick.pinned; applyPin(); persistSettings(true); };
$("#sHead").addEventListener("pointerdown", e => {
  if (pinned || e.target.closest("button")) return;
  try { w.startDragging(); } catch {}
});
$("#sResize").addEventListener("pointerdown", async e => {
  e.preventDefault(); e.stopPropagation();
  if (pinned) return;
  try { await w.startResizeDragging("bottom-right"); } catch {}
  scheduleRemember();
});

/* ── 几何记忆：拖动 / 缩放后记住位置与大小，下次打开原样恢复 ──
   注意：必须在「恢复过一次」之后才开始记录，否则窗口刚打开时的默认位置
   会把用户保存的位置覆盖掉（表现为每次打开都回到默认位置）。 */
let geoT = null;
let geoReady = false;
function scheduleRemember() {
  clearTimeout(geoT);
  geoT = setTimeout(() => { remember(); }, 220);   /* 等拖动 / 缩放动作结束再取几何 */
}
async function remember() {
  if (!geoReady) return;
  try {
    const g = JSON.parse(await Bridge.winGeo("stick"));
    if (!g || g.w === undefined) return;
    const s = settings.stick;
    if (g.x !== s.x || g.y !== s.y || g.w !== s.w || g.h !== s.h) { Object.assign(s, { x: g.x, y: g.y, w: g.w, h: g.h }); persistSettings(); }
  } catch {}
}
async function restore() {
  const s = settings.stick;
  try {
    /* 只有真正拖动过才套用几何：默认的 380/440 是逻辑尺寸，
       当成物理尺寸套用会在高 DPI 下把便签缩小。
       winGeo 存的 w/h 是物理像素，两边一致。 */
    if (s.x != null) {
      if (s.w) await w.setSize(new (window.__TAURI__.window.PhysicalSize)(s.w, s.h));
      await w.setPosition(new (window.__TAURI__.window.PhysicalPosition)(s.x, s.y));
    }
  } catch {}
  geoReady = true;   /* 恢复完成后再开始记录几何 */
}
/* 拖动 / 缩放结束时补记一次；指针抬起事件可能收不到，再加一个低频巡检兜底 */
document.addEventListener("pointerup", scheduleRemember);
document.addEventListener("pointercancel", scheduleRemember);
setInterval(() => { if (winVisible) remember(); }, 1500);

/* ── 显隐：模式为 stick 时显示；「仅桌面显示」下需当前台是桌面，「始终显示」则一直留在桌面上 ── */
/* 用户通过托盘 / 主界面按钮主动要求显示时，给一段宽限期：
   此刻前台往往是刚被最小化的其它程序而非桌面，若立刻按「非桌面」判定会把便签藏回去，
   表现为「点了没反应 / 闪一下就没了」。便签本身不置顶，宽限期内也不会挡住别的应用。 */
let explicitUntil = 0, explicitT = null;
function markExplicit(ms) {
  explicitUntil = Date.now() + ms;
  clearTimeout(explicitT);
  explicitT = setTimeout(syncVis, ms + 200);   /* 宽限期结束后重新按桌面状态收敛 */
}
function shouldShow() {
  if (settings.activeMode !== "stick") return false;
  if ((settings.stick.displayMode || "desktop") === "always") return true;
  return desktopVisible || Date.now() < explicitUntil;
}
function syncVis() {
  const show = shouldShow();
  if (show && !winVisible) { winVisible = true; Bridge.winShow("stick", true); }
  else if (!show && winVisible) { winVisible = false; Bridge.winShow("stick", false); }
}

/* ── 右键管理菜单 ── */
function ctxAnchor(x, y) { return { getBoundingClientRect: () => ({ left: x, top: y, right: x, bottom: y, width: 0, height: 0 }) }; }
function stickMenuItems() {
  const always = (settings.stick.displayMode || "desktop") === "always";
  const items = [
    { key: "lock", label: pinned ? "解锁（可拖动 / 触碰显形）" : "锁定（固定位置与透明度）", run: () => { settings.stick.pinned = !pinned; applyPin(); persistSettings(true); } },
    { key: "mode", label: always ? "改为仅桌面显示" : "改为始终显示", run: () => { settings.stick.displayMode = always ? "desktop" : "always"; applyTop(); persistSettings(true); syncVis(); } },
    { key: "main", label: "打开主界面", run: () => Bridge.showMain() },
    { key: "off", label: "关闭钉屏", run: () => { closeStick(); } },
  ];
  const ops = [25, 45, 65, 85, 100].map(v => ({
    key: "op" + v,
    label: v === 100 ? "透明度：不透明" : "透明度：" + v + "%",
    run: () => { settings.stick.opacity = v; applyOpacity(); persistSettings(true); }
  }));
  return items.slice(0, 3).concat(ops).concat([items[3]]);
}
root.addEventListener("contextmenu", e => {
  e.preventDefault();
  QW.openMenu(ctxAnchor(e.clientX, e.clientY), stickMenuItems());
});

/* ── 数据与渲染 ── */
async function reload() {
  try {
    let d = window.QD.migrateData(await Bridge.load());
    notes = d.notes; cats = d.cats;
    settings = window.QD.migrateSettings(await Bridge.configLoad());
    setTheme(resolveTheme(settings.theme));
  } catch {}
  applyOpacity(); applyPin(); applyTop(); render(); syncVis();
  /* 显示后再恢复上次的位置与大小（配置是在显示之前才读到的） */
  if (winVisible) restore();
}
function applyThemeOnly() {
  settings = window.QD.migrateSettings(settings);
  setTheme(resolveTheme(settings.theme));
  applyOpacity(); applyPin(); applyTop(); render(); syncVis();
}
function applyTop() {
  /* 「始终显示」时置顶，便签不会沉到其它应用下面；「仅桌面显示」保持普通层级 */
  try { w.setAlwaysOnTop((settings.stick.displayMode || "desktop") === "always"); w.setIgnoreCursorEvents(false); } catch {}
}
function setTheme(th) { document.documentElement.dataset.theme = th; }
function resolveTheme(mode) {
  /* 已知主题直接生效；auto / 未知值回退跟随系统 */
  if (window.QD.THEMES.some(x => x.id === mode)) return mode;
  return matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}
function render() {
  $("#sCount").textContent = QW.undone(notes).length + " 条";
  const n = readId && notes.find(x => x.id === readId && !x.deleted);
  if (n) QW.renderEditMini($("#sBody"), n, cats, { onSave: () => { persist(true); render(); }, onBack: () => { readId = null; render(); }, onAttr: (attr, note) => { Bridge.showMain(); localStorage.setItem('qingji.editNote', note.id); } });
  else renderList($("#sBody"), notes, cats, "还没有备忘", { ctx: "stick", compact: (settings.listDensity || "standard") === "compact" });
}
function toggleDone(id) {
  const n = notes.find(x => x.id === id); if (!n) return;
  n.done = !QW.effectiveDone(n); n.doneAt = n.done ? Date.now() : null;
  QW.applyDoneToText(n);
  QW.touchNote(n);
  persist(true); render();
}

/* ── 面板内交互 ── */
$("#sBody").addEventListener("click", e => {
  const d = e.target.closest("[data-done]"); if (d) { toggleDone(d.dataset.done); return; }
  /* 列表里的计时控件：开始 / 暂停（继续）/ 更多（结束、打开悬浮窗） */
  const tb = e.target.closest("[data-timer]");
  if (tb) {
    e.stopPropagation();
    const id = tb.dataset.timer;
    if (tb.dataset.act === "menu") {
      const n = notes.find(x => x.id === id); if (!n) return;
      QW.openMenu(tb, [
        { key: "stop", label: "结束计时并确认完成", run: () => QW.timerAction("stop", id, { getNotes: () => notes, save: () => persist(true), origin: "stick", render: () => render() }) },
        { key: "float", label: "打开计时悬浮窗", run: () => QW.timerAction("float", id, { getNotes: () => notes, save: () => persist(true), setCtx: (nn, o) => { settings.timer = { id: nn.id, title: nn.title || "", origin: o, at: Date.now() }; persistSettings(true); }, origin: "stick", render: () => render() }) }
      ]);
      return;
    }
    QW.timerAction(tb.dataset.act, id, {
      getNotes: () => notes,
      save: () => persist(true),
      setCtx: (nn, o) => { settings.timer = { id: nn.id, title: nn.title || "", origin: o, at: Date.now() }; persistSettings(true); },
      origin: "stick",
      render: () => render()
    });
    return;
  }
  const o = e.target.closest("[data-open]");
  if (o && !readId) { readId = o.dataset.open; render(); return; }
  if (e.target.closest("[data-back]")) { readId = null; render(); return; }
  if (e.target.closest("[data-editmain]")) {
    if (readId) localStorage.setItem("qingji.editNote", readId);
    Bridge.showMain();
  }
  if (o && readId && o.dataset.open !== readId) { readId = o.dataset.open; render(); }
});
/* 速记已移除（v1.4.5-alpha8 用户反馈：钉屏/浮窗不需要速记入口，编辑走内联工具栏） */
/* 关闭钉屏 = 销毁便签窗口（回收渲染进程）。
   applyMode 之前先同步落盘设置与几何；销毁由 Rust 完成，之后不能再 await 自己。 */
async function closeStick() {
  settings.activeMode = "none";
  lastSent = null;
  try { await remember(); } catch {}
  try { await persistSettings(true); } catch {}
  winVisible = false;
  Bridge.applyMode("none");
}
$("#sToMain").onclick = async () => {
  settings.activeMode = "none";
  lastSent = null;
  try { await remember(); } catch {}
  try { await persistSettings(true); } catch {}
  winVisible = false;
  Bridge.showMain();
  Bridge.applyMode("none");
};
$("#sX").onclick = async () => { closeStick(); };
$("#sOpBtn").onclick = e => { e.stopPropagation(); $("#opPop").hidden = !$("#opPop").hidden; };
$("#opPop").addEventListener("pointerdown", e => e.stopPropagation());
let opT = null;
$("#opRange").addEventListener("input", e => {
  settings.stick.opacity = +e.target.value; applyOpacity();
  clearTimeout(opT); opT = setTimeout(() => persistSettings(), 300);
});
$("#opPop").addEventListener("click", e => {
  const b = e.target.closest("[data-op]"); if (!b) return;
  settings.stick.opacity = +b.dataset.op; applyOpacity(); persistSettings(true);
});
addEventListener("keydown", e => { if (e.key === "Escape") { $("#opPop").hidden = true; readId = null; render(); } });

/* 计时器标签每秒就地刷新 */
setInterval(() => {
  if (!notes.some(n => QW.timerRunning(n))) return;
  QW.refreshTimerChips(notes);
}, 1000);

/* 顶部班次倒计时 */
QW.mountWorkClock($("#shClock"), {
  get: () => settings.workClock,
  save: v => { settings.workClock = Object.assign({}, settings.workClock, v); persistSettings(true); }
});

/* ── 启动 ── */
(async function boot() {
  /* 窗口是按需新建的：mode-changed 事件可能在页面注册监听器之前就发过了。
     先读一次配置自举——若本次就是为「钉屏」而建的，给宽限期，
     并先恢复上次的位置/大小，再让窗口显示出来（否则会先在默认位置闪一下）。 */
  try {
    const c0 = window.QD.migrateSettings(await Bridge.configLoad());
    settings = c0;
    if (c0.activeMode === "stick") { markExplicit(6000); winVisible = true; }
  } catch {}
  await reload();
  if (settings.activeMode === "stick") {
    /* 恢复上次的位置/大小后再显示，避免便签先在默认位置闪一下再跳走 */
    try { await restore(); } catch {}
    Bridge.winShow("stick", true);
  }
  Bridge.onChange(raw => { try { const d = window.QD.migrateData(JSON.parse(raw)); notes = d.notes; cats = d.cats; render(); } catch {} });
  Bridge.onConfigChanged(cfg => { try { settings = cfg; applyThemeOnly(); } catch {} });
  Bridge.onWinShown(() => { if (settings.stick.x) restore(); applyOpacity(); render(); });
  Bridge.onModeChanged(mode => {
    settings.activeMode = mode;
    if (mode === "stick") { reload(); winVisible = true; Bridge.winShow("stick", true); markExplicit(6000); }
    else { winVisible = false; }
  });
  /* v1.4.5-alpha8：悬浮窗 ↔ 钉屏互斥替换时用轻量 toast 说明，不再静默关闭另一个窗口 */
  function showSwitchHint(h) {
    if (!h || !h.from || !h.to) return;
    if (h.from === h.to) return;
    if (h.to !== "stick") return;                /* 只在被切到 stick 时提示 */
    const label = h.from === "dock" ? "悬浮窗" : (h.from === "stick" ? "钉屏便签" : null);
    if (!label) return;                          /* from==="none" 是首次启用 */
    QW.toastMsg && QW.toastMsg(`钉屏便签已启用，${label}已收起`, "msg");
  }
  if (window.__QJ_MODE_HINT) { try { showSwitchHint(window.__QJ_MODE_HINT); } catch {} }
  if (Bridge.onModeSwitchHint) Bridge.onModeSwitchHint(showSwitchHint);
  Bridge.onStickShow(() => { settings.activeMode = "stick"; persistSettings(); reload(); winVisible = true; Bridge.winShow("stick", true); markExplicit(6000); });
  Bridge.onDesktopVisible(v => { desktopVisible = v; syncVis(); });
  Bridge.onAppTick(() => { try { render(); } catch {} });   /* 心跳：重算「已逾期」等时间文案 */
  matchMedia("(prefers-color-scheme: dark)").addEventListener?.("change", () => reload());
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) { persistData(true); persistSettings(true); return; }
    /* 重新可见时读一次磁盘：隐藏期间可能漏掉其它窗口对计时状态的修改 */
    reloadFromDiskNow();
  });
  function reloadFromDiskNow() {
    QW.reloadFromDisk({
      getNotes: () => notes,
      setNotes: v => { notes = v; },
      setCats: v => { cats = v; },
      render: () => render()
    });
  }
  Bridge.onWinShown(() => { reloadFromDiskNow(); });
  QW.enableAltDrag("stick");
})();
