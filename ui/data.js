/* 轻记 · 共享数据模型与工具 */
(function () {
  const COLORS = ["var(--c-amber)", "var(--c-mint)", "var(--c-rose)", "var(--c-violet)", "var(--c-sky)"];
  const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
  const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
  const stripInline = t => String(t == null ? "" : t).replace(/\[\[img:[^\]]*\]\]/g, "").replace(/^\s*[-*]\s+\[[ xX]\]\s?/gm, "");
  const snippet = t => {
    const lines = stripInline(t).split(/\n+/);
    const first = lines.find(x => x.trim()) || "";
    return (first.trim() || (String(t || "").indexOf("[[img:") >= 0 ? "［图片］" : "空白备忘")).slice(0, 60);
  };
  function fmtTime(ts) {
    const d = new Date(ts), now = new Date();
    const p = n => String(n).padStart(2, "0");
    if (d.toDateString() === now.toDateString()) return `${p(d.getHours())}:${p(d.getMinutes())}`;
    if (d.getFullYear() === now.getFullYear()) return `${d.getMonth() + 1}月${d.getDate()}日`;
    return `${d.getFullYear()}/${p(d.getMonth() + 1)}/${p(d.getDate())}`;
  }
  /* 图片条目稳定 id（基于内容，跨启动一致，保证内联标记匹配） */
  function imgHash(s) { const t = String(s || ""); let h = 5381; for (let i = 0; i < t.length; i += 7) h = ((h * 33) ^ t.charCodeAt(i)) >>> 0; return h.toString(36); }
  /* 清洗图片：丢弃空/损坏条目（无 src）；给缺 id 的补稳定 id；把未被正文引用的图片补成内联标记 */
  function normalizeImages(n) {
    if (!Array.isArray(n.images)) n.images = [];
    n.images = n.images.filter(im => im && typeof im.src === "string" && im.src.length > 0);
    n.images.forEach((im, i) => { if (!im.id) im.id = "img" + imgHash(im.src) + "_" + i; });
    const txt = String(n.text || "");
    const missing = n.images.filter(im => txt.indexOf("[[img:" + im.id + "]]") < 0);
    if (missing.length) n.text = (txt ? txt + "\n" : "") + missing.map(im => "[[img:" + im.id + "]]").join("\n");
  }
  function defaultSettings() {
    return {
      theme: "auto",            /* auto | light | dark | mist | sage（见 THEMES） */
      uiScale: 100,             /* 界面缩放 90–130 */
      dockEnabled: true,        /* 允许侧边悬浮窗（总开关） */
      floatOnlyDesktop: false,  /* 仅桌面时显示悬浮窗 */
      dockOnClose: true,        /* 点悬浮窗按钮后再收起主界面 */
      closeToTray: true,        /* 主界面 ✕ = 关闭到托盘 / 直接退出 */
      freqDefault: "none",      /* 新建备忘默认频次 */
      defaultNotify: "popup",     /* 默认提醒方式：popup 消息提示(前台卡片/后台任务栏闪烁) | toast 系统弹框(通知中心) */
      activeMode: "none",       /* 浮窗模式：none | dock | stick（互斥） */
      sidebarCollapsed: false,  /* 主界面侧栏是否收起 */
      listW: null,             /* 列表栏宽度（null=随断点自动） */
      sideW: null,             /* 侧栏宽度（null=随断点自动） */
      panelMonitor: "cursor",  /* 悬浮窗所在屏：cursor=跟随鼠标所在屏 | primary=主屏 */
      listDensity: "standard", /* 列表密度：standard=标准（含摘要与关键元信息）| compact=紧凑 */
      lastBackup: null,         /* 上次备份时间戳 */
      autoUpdateCheck: true,    /* 启动后自动检查更新（设置 → 关于 可关） */
      updateSeen: null,         /* 已提示过的新版本 {version, at}，避免重复打扰 */
      imageStorage: null,       /* 备忘图片保存方式：null=首次添加时询问 | "embed"=存进数据(可跨设备/云同步) | "path"=仅存本机路径(单设备) */
      newNoteUntitled: false,   /* 无标题模式：新建的备忘不带标题，列表/便捷界面只显示正文（小字） */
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
    if (n.notify === undefined) n.notify = "popup";                    /* 提醒方式：popup=消息提示 | toast=系统弹框 */
    if (n.notify === "msg") n.notify = "popup";                        /* 旧的「应用内底部提示」已移除，迁移为消息提示 */
    if (n.monthPolicy === undefined) n.monthPolicy = "skip";          /* 短月策略：skip | lastday */
    /* 提醒是可选的：老数据里凡是设了提醒时间 / 截止时间的都视为「已开启提醒」 */
    if (n.remind === undefined) {
      const repeating = n.freq && n.freq !== "none" && n.freq !== "once";
      n.remind = !!(n.deadline || (repeating && n.ftime != null));
    }
    if (n.rev === undefined) n.rev = 0;                                /* 版本戳：并发编辑冲突检测 */
    if (!Array.isArray(n.images)) n.images = [];
    normalizeImages(n);                                   /* 清洗图片条目并补齐内联标记 */
    if (!Array.isArray(n.tasks)) n.tasks = [];                         /* 分点小任务 [{id,text,done}] */
    if (n.untitled === undefined) n.untitled = false;                  /* 无标题模式：正文即标题 */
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
    /* 清空回收站后的条目标记为 purged：加载时彻底丢弃（不再进回收站、也不被跨窗口保存复活） */
    d.notes = d.notes.filter(n => n && !n.purged);
    return d;
  }
  /* 主题目录：新增主题只需在这里加一项（id 与 base.css 的 [data-theme] 对应），
     swatch 用于主题卡片上的真实色块（app / paper / accent） */
  const THEMES = [
    { id: "light", name: "纸感浅色", swatch: ["#F2F0EC", "#FFFFFF", "#B2563A"] },
    { id: "dark",  name: "暖夜深色", swatch: ["#1D1B18", "#2A2823", "#C9714F"] },
    { id: "mist",  name: "雾蓝",     swatch: ["#E8ECEF", "#F7F9FA", "#4A7396"] },
    { id: "sage",  name: "鼠尾草绿", swatch: ["#E9ECE6", "#F6F7F2", "#5F7D5A"] }
  ];
  function migrateSettings(cfg) {
    const def = defaultSettings();
    const s = Object.assign({}, def, cfg || {});
    s.stick = Object.assign({}, def.stick, s.stick || {});
    s.workClock = Object.assign({}, def.workClock, s.workClock || {});
    /* 未知主题（旧配置 / 手改配置文件）回退跟随系统 */
    if (!["auto", ...THEMES.map(t => t.id)].includes(s.theme)) s.theme = "auto";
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
  window.QD = { COLORS, THEMES, uid, esc, fmtTime, snippet, seedData, defaultSettings, migrate, migrateData, migrateSettings, migrateNote, isoDate };
})();
