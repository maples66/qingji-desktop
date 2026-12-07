/* 桥接层：Tauri IPC（正式版）/ localStorage（本地调试回退） */
(function () {
  const T = window.__TAURI__;
  const hasTauri = () => !!(T && T.core && T.core.invoke);
  const KEY = "qingji.desktop.v1";
  const CKEY = "qingji.config.v1";

  async function load() {
    try {
      if (hasTauri()) { const raw = await T.core.invoke("data_load"); return raw ? JSON.parse(raw) : null; }
      const raw = localStorage.getItem(KEY); return raw ? JSON.parse(raw) : null;
    } catch { return null; }
  }
  async function save(data, force) {
    try {
      if (hasTauri()) {
        const res = await T.core.invoke("data_save", { payload: JSON.stringify(data), force: !!force });
        try { return typeof res === "string" ? JSON.parse(res) : (res || { ok: true, conflicts: [] }); }
        catch { return { ok: true, conflicts: [] }; }
      }
      localStorage.setItem(KEY, JSON.stringify(data));
      return { ok: true, conflicts: [] };
    } catch { return { ok: false, conflicts: [] }; }
  }
  async function configLoad() {
    try {
      if (hasTauri()) { const raw = await T.core.invoke("config_load"); return raw ? JSON.parse(raw) : null; }
      const raw = localStorage.getItem(CKEY); return raw ? JSON.parse(raw) : null;
    } catch { return null; }
  }
  async function configSave(settings) {
    try {
      if (hasTauri()) { await T.core.invoke("config_save", { payload: JSON.stringify(settings) }); }
      else { localStorage.setItem(CKEY, JSON.stringify(settings)); }
      return true;
    } catch { return false; }
  }
  function onChange(cb) {
    if (hasTauri() && T.event) { T.event.listen("data-changed", e => { try { cb(JSON.parse(e.payload)); } catch {} }); }
    else { addEventListener("storage", e => { if (e.key === KEY && e.newValue) { try { cb(JSON.parse(e.newValue)); } catch {} } }); }
  }
  function onConfigChanged(cb) {
    if (hasTauri() && T.event) { T.event.listen("config-changed", e => { try { cb(JSON.parse(e.payload)); } catch {} }); }
    else { addEventListener("storage", e => { if (e.key === CKEY && e.newValue) { try { cb(JSON.parse(e.newValue)); } catch {} } }); }
  }
  function onDockReinit(cb) {
    if (hasTauri() && T.event) { T.event.listen("dock-reinit", () => cb()); }
  }
  function onStickShow(cb) {
    if (hasTauri() && T.event) { T.event.listen("stick-show", () => cb()); }
  }
  function onModeChanged(cb) {
    if (hasTauri() && T.event) { T.event.listen("mode-changed", e => cb(e.payload)); }
  }
  /* v1.4.5-alpha8：模式切换前后快照（{from,to,at}），给新出现的窗口做「已从 X 切到 Y」提示 */
  function onModeSwitchHint(cb) {
    if (hasTauri() && T.event) {
      T.event.listen("mode-switch-hint", e => { try { cb(typeof e.payload === "string" ? JSON.parse(e.payload) : e.payload); } catch {} });
    }
  }
  async function applyMode(mode) {
    if (hasTauri()) { try { await T.core.invoke("apply_mode", { mode }); } catch {} }
  }
  async function dock(w, h, overflow, visible, preferPrimary) {
    if (hasTauri()) await T.core.invoke("dock_layout", { label: "panel", w, h, overflow, visible, preferPrimary: !!preferPrimary });
  }
  async function winShow(label, visible) {
    if (hasTauri()) await T.core.invoke("win_show", { label, visible });
  }
  async function dragWindow(label) {
    if (hasTauri()) { try { await T.core.invoke("drag_window", { label: label || "main" }); } catch {} }
  }
  /* 计时悬浮窗：隐藏其它界面、浮窗置顶显示；结束时回到 origin 指定的界面 */
  async function timerStart(id, title, origin) {
    if (hasTauri()) { try { await T.core.invoke("timer_start", { noteId: String(id || ""), title: String(title || ""), origin: String(origin || "main") }); } catch {} }
  }
  async function timerEnd(origin) {
    if (hasTauri()) { try { await T.core.invoke("timer_end", { origin: String(origin || "main") }); } catch {} }
  }
  /* 记录计时浮窗的位置（单独存文件，避免与主窗口的设置互相覆盖） */
  async function timerSavePos() {
    if (hasTauri()) { try { await T.core.invoke("timer_save_pos", {}); } catch {} }
  }
  function onTimerShow(cb) {
    if (hasTauri() && T.event) { T.event.listen("timer-show", e => { try { cb(e.payload); } catch {} }); }
  }
  /* 窗口是否真的可见（未隐藏且未最小化） */
  async function winVisible(label) {
    if (hasTauri()) { try { return await T.core.invoke("win_visible", { label: label || "main" }); } catch { return null; } }
    return null;
  }
  async function winGeo(label) {
    if (hasTauri()) return T.core.invoke("win_geo", { label: label || null });
    return JSON.stringify({});
  }
  async function setStickTop(onTop) {
    if (hasTauri()) { try { await T.core.invoke("set_stick_on_top_cmd", { onTop: !!onTop }); } catch {} }
  }
  async function dataDir() {
    if (hasTauri()) { try { return await T.core.invoke("data_dir"); } catch { return ""; } }
    return "%APPDATA%\\com.qingji.desktop";
  }
  async function exportBackup(dir) {
    if (hasTauri()) return T.core.invoke("export_backup", { dir });
    throw new Error("仅桌面版支持");
  }
  async function exportJson(dir, filename, payload) {
    if (hasTauri()) return T.core.invoke("export_json", { dir, filename, payload });
    throw new Error("仅桌面版支持");
  }
  async function openFolder(path) {
    if (hasTauri()) return T.core.invoke("open_folder", { path });
  }
  /* 读取备份：列出文件夹里的备份文件 / 恢复某一份 */
  async function listBackups(dir) {
    if (hasTauri()) {
      const raw = await T.core.invoke("list_backups", { dir });
      try { return JSON.parse(raw); } catch { return []; }
    }
    return [];
  }
  async function restoreBackup(path) {
    if (hasTauri()) return T.core.invoke("restore_backup", { path });
    throw new Error("仅桌面版支持读取备份");
  }
  /* ── 在线更新（GitHub Releases）── */
  async function appVersion() {
    if (hasTauri()) { try { return await T.core.invoke("app_version"); } catch { return ""; } }
    return "dev";
  }
  async function updateCheck() {
    if (hasTauri()) return T.core.invoke("update_check");
    throw new Error("仅桌面版支持在线更新");
  }
  async function updateDownload(url, filename, urls, sumsUrl) {
    if (hasTauri()) {
      const raw = await T.core.invoke("update_download", { url, filename, urls: urls || null, sumsUrl: sumsUrl || null });
      /* 新返回是 JSON（含校验信息）；旧版返回纯路径字符串，兼容处理 */
      try { return JSON.parse(raw); } catch { return { path: raw, verified: false, source: "", note: "" }; }
    }
    throw new Error("仅桌面版支持在线更新");
  }
  async function updateApply(path, portable) {
    if (hasTauri()) return T.core.invoke("update_apply", { path, portable });
    throw new Error("仅桌面版支持在线更新");
  }
  function onUpdateProgress(cb) {
    if (hasTauri() && T.event) {
      T.event.listen("update-progress", e => {
        const p = e.payload;
        try { cb(typeof p === "string" ? JSON.parse(p) : p); } catch {}
      });
    }
  }
  async function openUrl(url) {
    if (hasTauri()) return T.core.invoke("open_url", { url });
    window.open(url, "_blank");
  }
  /* ── 云存储（QQ 邮箱）── */
  async function cloudConfig() {
    if (hasTauri()) {
      try { const raw = await T.core.invoke("cloud_config"); return raw ? JSON.parse(raw) : null; }
      catch { return null; }
    }
    return null; /* 本地调试无云存储 */
  }
  async function cloudConfigSave(patch) {
    if (hasTauri()) return T.core.invoke("cloud_config_save", patch);
    throw new Error("仅桌面版支持云存储");
  }
  async function cloudTest() {
    if (hasTauri()) return T.core.invoke("cloud_test");
    throw new Error("仅桌面版支持云存储");
  }
  async function cloudSync(force) {
    if (hasTauri()) return T.core.invoke("cloud_sync", { force: force || null });
    throw new Error("仅桌面版支持云存储");
  }
  async function cloudStatus() {
    if (hasTauri()) {
      try { const raw = await T.core.invoke("cloud_status"); return raw ? JSON.parse(raw) : null; }
      catch { return null; }
    }
    return null;
  }
  async function pickFolder() {
    if (!hasTauri()) return null;
    try {
      if (T.dialog && T.dialog.open) return await T.dialog.open({ directory: true, title: "选择备份文件夹" });
      return await T.core.invoke("plugin:dialog|open", { options: { directory: true, title: "选择备份文件夹" } });
    } catch { return null; }
  }
  function onDesktopVisible(cb) {
    if (hasTauri() && T.event) { T.event.listen("desktop-visible", e => cb(!!e.payload)); }
  }
  /* Rust 心跳（每 20 秒）：窗口被隐藏/最小化时 JS 定时器会被节流，靠它补跑提醒与刷新时间 */
  function onAppTick(cb) {
    if (hasTauri() && T.event) { T.event.listen("app-tick", () => cb()); }
  }
  function onWinShown(cb) {
    if (hasTauri() && T.event) { T.event.listen("win-shown", () => cb()); }
  }
  /* Rust 提醒线程判定「到点」后发来的一次提醒（payload: {id,title,text,late}） */
  function onReminderFire(cb) {
    if (hasTauri() && T.event) {
      T.event.listen("reminder-fire", e => { try { cb(typeof e.payload === "string" ? JSON.parse(e.payload) : e.payload); } catch {} });
    }
  }
  /* 自动同步（启动/退出）结果回传 */
  function onCloudStatus(cb) {
    if (hasTauri() && T.event) {
      T.event.listen("cloud-status", e => { try { cb(typeof e.payload === "string" ? JSON.parse(e.payload) : e.payload); } catch {} });
    }
  }
  /* ── 备忘图片 ── */
  /* 「仅保存本机路径」模式：渲染时按绝对路径读回本机图片，转成 data:URL 显示 */
  async function readImage(path) {
    if (hasTauri()) { try { return await T.core.invoke("read_image_b64", { path }); } catch { return ""; } }
    return "";
  }
  /* 「仅保存本机路径」模式：用系统文件框多选图片，返回绝对路径数组 */
  async function pickImages() {
    if (!hasTauri()) return [];
    const opt = { multiple: true, title: "选择图片", filters: [{ name: "图片", extensions: ["png", "jpg", "jpeg", "gif", "webp", "bmp"] }] };
    try {
      if (T.dialog && T.dialog.open) return (await T.dialog.open(opt)) || [];
      return (await T.core.invoke("plugin:dialog|open", { options: opt })) || [];
    } catch { return []; }
  }
  async function showMain() {
    if (hasTauri()) { await T.core.invoke("show_main"); return; }
    localStorage.setItem("qingji.openPending", "1"); /* 调试回退：主标签页自行拾取 */
  }
  async function notifyBalloon(title, body, noteId) {
    if (hasTauri()) { try { await T.core.invoke("notify_balloon", { title: title || "轻记", body: body || "", noteId: noteId || null }); } catch {} }
  }
  async function appendLog(line) {
    if (hasTauri()) { try { await T.core.invoke("append_log", { line: String(line || "") }); } catch {} }
  }
  function onOpenNote(cb) {
    if (hasTauri() && T.event) { T.event.listen("open-note", e => { try { cb(e.payload); } catch {} }); }
  }
  const quit = () => hasTauri() && T.core.invoke("quit_app");
  const self = () => (hasTauri() ? T.window.getCurrentWindow() : null);

  window.hasTauri = hasTauri;
  window.Bridge = { load, save, configLoad, configSave, onChange, onConfigChanged, onDockReinit, onStickShow, onModeChanged, onModeSwitchHint, applyMode, dock, winShow, dragWindow, winGeo, winVisible, setStickTop, dataDir, exportBackup, exportJson, openFolder, pickFolder, onDesktopVisible, onWinShown, onAppTick, onReminderFire, onCloudStatus, showMain, notifyBalloon, appendLog, onOpenNote, timerStart, timerEnd, timerSavePos, onTimerShow, quit, self, appVersion, updateCheck, updateDownload, updateApply, onUpdateProgress, openUrl, cloudConfig, cloudConfigSave, cloudTest, cloudSync, cloudStatus, listBackups, restoreBackup, readImage, pickImages };
})();
