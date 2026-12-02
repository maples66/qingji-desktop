/* 轻记 · 共享数据模型与工具 */
(function () {
  const COLORS = ["var(--c-amber)", "var(--c-mint)", "var(--c-rose)", "var(--c-violet)", "var(--c-sky)"];
  const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
  const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
  const snippet = t => (String(t || "").split(/\n+/).find(x => x.trim()) || "空白备忘").trim().slice(0, 60);
  function fmtTime(ts) {
    const d = new Date(ts), now = new Date();
    const p = n => String(n).padStart(2, "0");
    if (d.toDateString() === now.toDateString()) return `${p(d.getHours())}:${p(d.getMinutes())}`;
    if (d.getFullYear() === now.getFullYear()) return `${d.getMonth() + 1}月${d.getDate()}日`;
    return `${d.getFullYear()}/${p(d.getMonth() + 1)}/${p(d.getDate())}`;
  }
  function defaultSettings() {
    return {
      theme: "auto",            /* auto | light | dark */
      uiScale: 100,             /* 界面缩放 90–130 */
      dockEnabled: true,        /* 允许侧边悬浮窗（总开关） */
      floatOnlyDesktop: false,  /* 仅桌面时显示悬浮窗 */
      dockOnClose: true,        /* 点悬浮窗按钮后再收起主界面 */
      closeToTray: true,        /* 主界面 ✕ = 关闭到托盘 / 直接退出 */
      freqDefault: "none",      /* 新建备忘默认频次 */
      defaultNotify: "msg",     /* 默认提醒方式：msg 消息 | toast 系统弹框 | popup 界面提醒 */
      activeMode: "none",       /* 浮窗模式：none | dock | stick（互斥） */
      sidebarCollapsed: false,  /* 主界面侧栏是否收起 */
      listW: null,             /* 列表栏宽度（null=随断点自动） */
      sideW: null,             /* 侧栏宽度（null=随断点自动） */
      panelMonitor: "cursor",  /* 悬浮窗所在屏：cursor=跟随鼠标所在屏 | primary=主屏 */
      listDensity: "standard", /* 列表密度：standard=标准（含摘要与关键元信息）| compact=紧凑 */
      lastBackup: null,         /* 上次备份时间戳 */
      autoUpdateCheck: true,    /* 启动后自动检查更新（设置 → 关于 可关） */
      updateSeen: null,         /* 已提示过的新版本 {version, at}，避免重复打扰 */
      stick: { opacity: 45, onTop: false, pinned: false, x: null, y: null, w: 380, h: 440, displayMode: "desktop" },
      workClock: { enabled: false, on: "09:00", off: "18:00" }  /* 班次倒计时 */
    };
  }
  /* 把旧频次映射到新模型，并补齐完成/截止字段 */
  function migrateNote(n) {
    if (n.freq === "weekly" || n.freq === "biweekly") {
      n.fdays = [new Date(n.created).getDay()]; n.freq = "custom";
    } else if (n.freq === "monthly" && !Array.isArray(n.fmdates)) {
      n.fmdates = [new Date(n.created).getDate()];
    }
    if (n.freq === "custom" && !Array.isArray(n.fdays)) n.fdays = [new Date(n.created).getDay()];
    if (n.done === undefined) n.done = false;
    if (n.doneAt === undefined) n.doneAt = null;
    if (n.deadline === undefined) n.deadline = null;
    if (n.ftime === undefined) n.ftime = null;
    if (n.freq === undefined) n.freq = "none";
    if (n.notify === undefined) n.notify = "msg";                       /* 提醒方式 */
    if (n.monthPolicy === undefined) n.monthPolicy = "skip";          /* 短月策略：skip | lastday */
    /* 提醒是可选的：老数据里凡是设了提醒时间 / 截止时间的都视为「已开启提醒」 */
    if (n.remind === undefined) {
      const repeating = n.freq && n.freq !== "none" && n.freq !== "once";
      n.remind = !!(n.deadline || (repeating && n.ftime != null));
    }
    if (n.rev === undefined) n.rev = 0;                                /* 版本戳：并发编辑冲突检测 */
    if (!n.timer) n.timer = { running: false, startedAt: null, elapsed: 0 };  /* 计时器 */
    return n;
  }
  function migrate(d) {
    const def = defaultSettings();
    d.settings = Object.assign({}, def, d.settings || {});
    d.settings.stick = Object.assign({}, def.stick, d.settings.stick || {});
    d.settings.workClock = Object.assign({}, def.workClock, d.settings.workClock || {});
    (d.notes || []).forEach(migrateNote);
    return d;
  }
  /* 拆分后的迁移：数据文件(notes/cats) 与 配置文件(settings) 各自独立 */
  function migrateData(d) {
    if (!d || !Array.isArray(d.notes)) d = { version: 2, notes: [], cats: [] };
    d.notes.forEach(migrateNote);
    if (!Array.isArray(d.cats)) d.cats = [];
    return d;
  }
  function migrateSettings(cfg) {
    const def = defaultSettings();
    const s = Object.assign({}, def, cfg || {});
    s.stick = Object.assign({}, def.stick, s.stick || {});
    s.workClock = Object.assign({}, def.workClock, s.workClock || {});
    return s;
  }
  function seedData() {
    /* 正式版：首次打开为空，不放任何演示备忘与分类 */
    return migrate({ version: 2, cats: [], notes: [] });
  }
  function isoDate(ts) {
    const d = new Date(ts), p = n => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T23:59`;
  }
  window.QD = { COLORS, uid, esc, fmtTime, snippet, seedData, defaultSettings, migrate, migrateData, migrateSettings, migrateNote, isoDate };
})();
