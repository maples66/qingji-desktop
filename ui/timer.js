/* 轻记 · 计时悬浮窗：显示倒计时与备忘标题，可暂停 / 结束 / 返回 */
"use strict";
const $ = s => document.querySelector(s);
const { timerOf, timerRunning, fmtElapsed, confirmAsk } = window.QW;

let notes = [], cats = [], cur = null;   /* cur = { id, title, origin } */

function setTheme(th) { document.documentElement.dataset.theme = th; }
function resolveTheme(mode) {
  /* 已知主题直接生效；auto / 未知值回退跟随系统 */
  if (window.QD.THEMES.some(x => x.id === mode)) return mode;
  return matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

async function reload() {
  try {
    const d = window.QD.migrateData(await Bridge.load());
    notes = d.notes; cats = d.cats;
  } catch {}
  /* 计时上下文：窗口是按需新建的，Rust 用初始化脚本注入（不依赖事件时序） */
  const injected = window.__QINGJI_TIMER_CTX;
  try {
    const cfg = window.QD.migrateSettings(await Bridge.configLoad());
    setTheme(resolveTheme(cfg.theme));
    const ctx = injected || cfg.timer;
    if (ctx && ctx.id && (!cur || cur.id !== ctx.id)) {
      cur = { id: ctx.id, title: ctx.title || "", origin: ctx.origin || "main" };
    }
  } catch {}
}

/* 从磁盘取最新数据 → 改计时状态 → 写回（避免用旧快照覆盖别的窗口） */
async function patchTimer(mutate) {
  if (!cur) return null;
  try {
    const latest = await Bridge.load();
    const d = window.QD.migrateData(latest);
    const n = d.notes.find(x => x.id === cur.id);
    if (!n) return null;
    if (!n.timer) n.timer = { running: false, startedAt: null, elapsed: 0, added: true };
    mutate(n);
    n.updated = Date.now();
    const res = await Bridge.save({ version: 2, notes: d.notes, cats: d.cats });
    notes = d.notes;
    if (res && res.resolved && res.resolved.length) QW.applyResolved(notes, res.resolved);
    return n;
  } catch { return null; }
}

function render() {
  const n = cur ? notes.find(x => x.id === cur.id) : null;
  if (!n) return;
  $("#tfTitle").textContent = (n.title || "（无标题）").slice(0, 40);
  $("#tfTime").textContent = fmtElapsed(timerOf(n));
  const running = timerRunning(n);
  $("#tfState").textContent = running ? "计时中" : ((n.timer && (n.timer.elapsed || 0) > 0) ? "已暂停" : "");
  $("#tfToggle").textContent = running ? "暂停" : "继续";
}

/* 暂停 / 继续：写回磁盘后立即刷新，界面与状态同步 */
$("#tfToggle").onclick = async () => {
  const n = cur ? notes.find(x => x.id === cur.id) : null;
  if (!n) return;
  const running = timerRunning(n);
  const elapsed = timerOf(n);
  const updated = await patchTimer(t => {
    if (!t.timer) t.timer = { running: false, startedAt: null, elapsed: 0, added: true };
    if (running) { t.timer.elapsed = elapsed; t.timer.running = false; t.timer.startedAt = null; }
    else { t.timer.running = true; t.timer.startedAt = Date.now(); t.timer.added = true; }
  });
  if (!updated) { await reload(); render(); return; }
  /* 本地立即更新，避免等待下一次轮询 */
  const i = notes.findIndex(x => x.id === cur.id);
  if (i >= 0) notes[i] = updated;
  render();
};

/* 结束：询问是否任务已完成；确认则标记完成并结束计时 */
$("#tfStop").onclick = async () => {
  const n = cur ? notes.find(x => x.id === cur.id) : null;
  if (!n) return;
  const origin = cur.origin || "main";
  const used = fmtElapsed(timerOf(n));
  confirmAsk("结束这个任务？",
    `已计时 ${used}。确认结束并标记为已完成？`,
    async () => {
      const updated = await patchTimer(t => {
        if (!t.timer) t.timer = { running: false, startedAt: null, elapsed: 0, added: true };
        t.timer.elapsed = timerOf(t); t.timer.running = false; t.timer.startedAt = null;
        t.done = true; t.doneAt = Date.now();
      });
      if (!updated) return;
      await clearTimerCtx();
      cur = null;
      Bridge.timerEnd(origin);   /* 计时窗由 Rust 销毁，销毁后不能 await 自己 */
    }, "结束并标记完成", "继续计时");
};

/* v1.4.5-alpha8：「更多」菜单——把「返回不结束 / 复制耗时 / 打开主界面」
   从常驻按钮降级到菜单里，让计时窗只保留任务名、计时数字、暂停/继续、结束 4 项 */
$("#tfMore").addEventListener("click", async e => {
  e.stopPropagation();
  const origin = cur ? cur.origin : "main";
  const n = cur ? notes.find(x => x.id === cur.id) : null;
  const elapsed = n ? fmtElapsed(timerOf(n)) : "";
  const items = [
    { key: "back", label: "返回不结束（保留计时）", run: () => { cur = null; Bridge.timerEnd(origin); } },
    { key: "copy", label: elapsed ? `复制耗时 ${elapsed}` : "复制耗时", run: async () => {
      try { await navigator.clipboard.writeText(elapsed || ""); }
      catch { try { window.prompt("复制以下耗时：", elapsed || ""); } catch {} }
    } },
    { key: "main", label: "打开主界面", run: () => Bridge.showMain() }
  ];
  QW.openMenu(e.currentTarget, items);
});
addEventListener("keydown", e => {
  if (e.key === "Escape") { const m = document.querySelector(".qw-menu"); if (m && !m.hidden) m.remove(); }
});

/* 自由拖动：手动跟随指针移动窗口（不依赖系统原生拖动，行为更可控）。
   按下时记录指针与窗口左上角的差值，移动时按差量更新窗口位置。
   注意：screenX/screenY 是 CSS 像素，需要乘以系统缩放比才是物理像素。 */
const w = Bridge.self();
let drag = null;
let geoCache = null;      /* 窗口当前位置缓存（拖动开始时同步可用） */
async function currentGeo() {
  try { geoCache = JSON.parse(await Bridge.winGeo("timer")); } catch {}
  return geoCache;
}
function onDown(e) {
  if (e.button !== 0) return;
  if (e.target.closest("button")) return;
  /* 捕获指针：拖到窗口外松手也能收到抬起事件，避免「松手后还在跟着走」 */
  try { e.target.setPointerCapture && e.target.setPointerCapture(e.pointerId); } catch {}
  const begin = () => {
    if (!geoCache) return;
    const s = geoCache.s || 1;
    drag = { dx: e.screenX * s - geoCache.x, dy: e.screenY * s - geoCache.y, s };
  };
  if (geoCache) begin(); else currentGeo().then(begin);
}
/* 兜底：指针抬起事件可能收不到（拖出窗口、窗口失焦）。
   mousemove 事件里带按键状态，按钮已松开就立刻结束拖动，避免窗口继续跟着鼠标走。 */
function onMove(e) {
  if (e.buttons === 0) { onUp(); return; }
  if (!drag) return;
  const x = e.screenX * drag.s - drag.dx, y = e.screenY * drag.s - drag.dy;
  try {
    const P = window.__TAURI__.window.PhysicalPosition;
    w.setPosition(new P(x, y));
    if (geoCache) { geoCache.x = x; geoCache.y = y; }
  } catch {}
  /* 边拖边存：拖到窗口外松手时可能收不到 mouseup，移动中就先把位置记下来 */
  scheduleSave();
}
function onUp() {
  if (!drag) return;
  drag = null;
  scheduleSave();
}
document.addEventListener("pointerenter", () => { currentGeo(); }, true);
document.addEventListener("mousedown", onDown, true);
document.addEventListener("mousemove", onMove, true);
document.addEventListener("mouseup", onUp, true);
document.addEventListener("pointerdown", onDown, true);
document.addEventListener("pointermove", onMove, true);
document.addEventListener("pointerup", onUp, true);
document.addEventListener("pointercancel", onUp, true);
document.addEventListener("blur", onUp, true);
window.addEventListener("blur", onUp, true);
/* 拖动结束后记住位置，下次打开还在这里（位置单独存一个文件，避免与设置互相覆盖） */
let posT = null;
function scheduleSave() { clearTimeout(posT); posT = setTimeout(savePos, 220); }
document.addEventListener("mouseup", () => { scheduleSave(); });
function savePos() {
  clearTimeout(posT);
  posT = setTimeout(async () => {
    try { await Bridge.timerSavePos(); } catch {}
  }, 60);
}
/* 定时保存一次位置：即使拖动结束时收不到 mouseup 也能记住 */
setInterval(() => { if (cur) savePos(); }, 3000);

/* 清掉配置里的计时上下文 */
async function clearTimerCtx() {
  try {
    const cfg = window.QD.migrateSettings(await Bridge.configLoad());
    delete cfg.timer;
    await Bridge.configSave(cfg);
  } catch {}
}

Bridge.onTimerShow(payload => {
  try {
    const p = typeof payload === "string" ? JSON.parse(payload) : payload;
    cur = p;
    reload().then(render);
  } catch {}
});

/* 每秒刷新一次：先从配置取回计时上下文（事件可能早于页面加载送达），再刷新显示 */
setInterval(() => {
  reload().then(() => { if (cur) render(); });
  currentGeo();
}, 1000);
reload().then(() => { if (cur) render(); });
currentGeo();

/* 主题跟随系统 */
matchMedia("(prefers-color-scheme: dark)").addEventListener?.("change", () => reload());
