/* 轻记 · 主窗口逻辑（Tauri） */
"use strict";
const $ = s => document.querySelector(s);
const $$ = s => [...document.querySelectorAll(s)];
const { COLORS, uid, esc, fmtTime, snippet, seedData, migrate, defaultSettings } = window.QD;
const win = window.Bridge.self();

let notes = [], cats = [], settings = defaultSettings();
const state = { view: "all", catId: null, activeId: null, search: "", sort: "updated", doneFilter: "all" };
const GEO_PEEK = [62, 104, 23];
const MODES = [["none", "不设重复"], ["once", "单次截止"], ["daily", "每天"], ["workday", "工作日"], ["weekend", "周末"], ["custom", "自定义星期"], ["monthly", "每月日期"]];
/* 每种规则的解释文案：说清「这条备忘会不会按周期再来一次」 */
const MODE_HINT = {
  none: "这条备忘不按固定周期再次出现。",
  once: "为这条备忘设置一个截止日期和时间。",
  daily: "每天在下面设定的时间提醒一次。",
  workday: "工作日默认指周一至周五，不自动排除法定节假日。",
  weekend: "每周六与周日。",
  custom: "按你选中的星期重复。",
  monthly: "按你选中的日期重复。"
};
const FREQ_OPTS = [["none", "不设重复"], ["once", "单次截止"], ["daily", "每天"], ["workday", "工作日"], ["weekend", "周末"]];

/* ── 持久化：备忘数据(notes/cats) 与 用户配置(settings) 分开保存 ── */
let saveT = null, cfgT = null;
/* 本地有未保存改动的备忘（用于并发编辑冲突检测） */
const dirtyNotes = new Set();
/* 保存状态：typing → saving → saved(含时间) / failed(可重试、可复制) */
function setSaveState(kind) {
  const el = $("#saveState"); if (!el) return;
  el.classList.remove("typing", "err");
  const retry = $("#saveRetry"), copy = $("#saveCopy");
  if (kind === "typing") { el.textContent = "正在输入…"; el.classList.add("typing"); if (retry) retry.hidden = true; if (copy) copy.hidden = true; }
  else if (kind === "saving") { el.textContent = "正在保存…"; el.classList.add("typing"); }
  else if (kind === "saved") {
    el.textContent = "已保存 · " + new Date().toLocaleTimeString("zh-CN", { hour12: false });
    clearTimeout(el._t);
    el._t = setTimeout(() => { el.textContent = "已保存"; }, 3000);
    if (retry) retry.hidden = true; if (copy) copy.hidden = true;
  } else if (kind === "failed") {
    el.textContent = "保存失败"; el.classList.add("err");
    if (retry) retry.hidden = false; if (copy) copy.hidden = false;
    toast("保存失败：内容尚未写入磁盘。可点「重试保存」，或先「复制内容」备份。", "err");
  }
}
async function writeData(force) {
  setSaveState("saving");
  try {
    const res = await Bridge.save({ version: 2, notes, cats }, force);
    if (res && res.ok === false) { setSaveState("failed"); return res; }
    /* 采用磁盘上的权威版本（含 rev）：否则本地版本号一直落后，
       每次自动保存都会重复判定为「在另一窗口被更新」并反复弹提示 */
    if (res && res.resolved && res.resolved.length) {
      let activeTouched = false;
      QW.applyResolved(notes, res.resolved);
      for (const r of res.resolved) if (r.id === state.activeId) activeTouched = true;
      dirtyNotes.clear();
      const typing = document.activeElement === $("#edTitle") || document.activeElement === $("#edBody");
      if (activeTouched && !typing) renderEditor();
    }
    if (res && res.conflicts && res.conflicts.length) {
      /* 磁盘上已有更新版本：已保留对方版本，并提示用户 */
      dirtyNotes.clear();
      setSaveState("saved");
      toast(`已保存，但「${res.conflicts.join("、")}」在另一窗口被更新，已保留对方版本`, "", "查看", () => { state.view = "all"; renderAll(); });
      return res;
    }
    dirtyNotes.clear();
    setSaveState("saved");
    return res;
  } catch (e) {
    setSaveState("failed");
    return { ok: false, conflicts: [] };
  }
}
function persistData(immediate) {
  clearTimeout(saveT);
  if (immediate) return writeData(false);
  saveT = setTimeout(() => writeData(false), 400);
}
/* 冲突时用户选择「保留本地版本」：强制写入（版本戳 +1 覆盖磁盘版本） */
function forceSaveLocal() {
  const ids = Array.from(dirtyNotes);
  ids.forEach(id => { const n = noteById(id); if (n) n.rev = (n.rev || 0) + 1; });
  writeData(true);
}
function persistSettings(immediate) {
  const payload = JSON.stringify(Object.assign({ version: 2 }, settings));
  clearTimeout(cfgT);
  if (immediate) return Bridge.configSave(JSON.parse(payload));
  cfgT = setTimeout(() => Bridge.configSave(JSON.parse(payload)), 300);
}
/* 兼容旧调用：note 相关用 persist()，settings 相关用 persistSettings() */
const persist = persistData;

/* ── 设置应用 ── */
function systemDark() { return matchMedia("(prefers-color-scheme: dark)").matches; }
function resolveTheme() { return settings.theme === "auto" ? (systemDark() ? "dark" : "light") : settings.theme; }
/* 编辑区正文宽度优先：窗口不够宽时先压缩列表列，不把正文挤成窄列 */
const ED_MIN = 360;
function listWidthNow() {
  const vw = window.innerWidth || 1120;
  const collapsed = !!settings.sidebarCollapsed;
  const side = collapsed ? 60 : (settings.sideW || 190);
  const def = vw >= 1080 ? 290 : (vw >= 900 ? 270 : 250);
  const want = settings.listW || def;
  const maxList = Math.max(230, vw - side - ED_MIN);
  return Math.max(230, Math.min(want, maxList));
}
function applySettings() {
  document.documentElement.dataset.theme = resolveTheme();
  document.documentElement.style.zoom = (settings.uiScale || 100) / 100;
  /* 用户拖拽过的宽度优先，但先给编辑区留够正文宽度 */
  document.documentElement.style.setProperty("--list-w", listWidthNow() + "px");
  document.documentElement.style.setProperty("--side-w", settings.sideW ? settings.sideW + "px" : "");
  syncCloseHint();
}
/* ✕ 的悬停提示随「关闭行为」设置变化：常驻托盘 / 直接退出 */
function syncCloseHint() {
  const b = $("#btnClose"); if (!b) return;
  const tray = settings.closeToTray !== false;
  b.title = tray ? "关闭到托盘" : "退出程序";
  b.setAttribute("aria-label", tray ? "关闭到托盘" : "退出程序");
}
matchMedia("(prefers-color-scheme: dark)").addEventListener?.("change", () => { if (settings.theme === "auto") applySettings(); });

/* ── 查询工具 ── */
const liveNotes = () => notes.filter(n => !n.deleted);
const noteById = id => notes.find(n => n.id === id);
const catName = id => cats.find(c => c.id === id)?.name || "未分类";
const isDone = n => QW.effectiveDone(n);
function baseList() {
  if (state.view === "trash") return notes.filter(n => n.deleted);
  if (state.view === "fav") return liveNotes().filter(n => n.fav);
  if (state.view === "freq") return liveNotes().filter(n => QW.isRepeating(n.freq) && !isDone(n));
  if (state.view === "cat") return liveNotes().filter(n => n.catId === state.catId);
  return liveNotes();
}
const SORTS = [["updated", "最近编辑"], ["created", "创建时间"], ["due", "截止时间"], ["manual", "置顶优先"]];
function visibleNotes() {
  let arr = baseList();
  const q = state.search.trim().toLowerCase();
  if (q) arr = arr.filter(n => (n.title + "\n" + n.text).toLowerCase().includes(q));
  /* 全部视图的「已完成 / 未完成」筛选（仅非搜索时生效，搜索时展示全部命中） */
  if (state.view === "all" && !q && state.doneFilter !== "all") arr = arr.filter(n => state.doneFilter === "done" ? isDone(n) : !isDone(n));
  if (state.view === "trash") return arr.slice().sort((a, b) => (b.deletedAt || b.updated) - (a.deletedAt || a.updated));
  const sort = state.sort || "updated";
  if (state.view === "freq" && sort === "due") return arr.slice().sort((a, b) => (QW.nextDue(a) || Infinity) - (QW.nextDue(b) || Infinity));
  /* 未完成永远整体在前；已完成一律排到末尾（即使置顶也不再插到未完成之前） */
  return arr.slice().sort((a, b) => {
    const dd = isDone(a) - isDone(b);
    if (dd) return dd;
    if (sort === "created") return b.created - a.created;
    if (sort === "due") return (dueOf(a) || Infinity) - (dueOf(b) || Infinity);
    if (sort === "manual") return (b.pinned - a.pinned) || (b.created - a.created);
    return (b.pinned - a.pinned) || (b.updated - a.updated);
  });
}
/* 截止时间：重复任务取下一次发生，一次性取 deadline */
function dueOf(n) {
  if (QW.isRepeating(n.freq)) return QW.nextDue(n);
  if (n.deadline) { const t = new Date(n.deadline).getTime(); return isNaN(t) ? null : t; }
  return null;
}
/* 搜索命中词高亮（淡陶土底，不整行染色） */
function hl(text) {
  const s = String(text ?? "");
  const q = state.search.trim();
  if (!q) return esc(s);
  const idx = s.toLowerCase().indexOf(q.toLowerCase());
  if (idx < 0) return esc(s);
  return esc(s.slice(0, idx)) + '<mark class="hl">' + esc(s.slice(idx, idx + q.length)) + '</mark>' + esc(s.slice(idx + q.length));
}

/* ── 渲染 ── */
function renderSidebar() {
  const act = n => !isDone(n);
  /* 「全部备忘录」的数量以括号文本显示在名称后；其余视图仍用计数徽标 */
  const allN = liveNotes().filter(act).length;
  const cntAll = $('[data-count="all"]');
  if (cntAll) cntAll.textContent = `（共${allN}条）`;
  $('[data-count="fav"]').textContent = liveNotes().filter(n => n.fav && act(n)).length;
  $('[data-count="freq"]').textContent = liveNotes().filter(n => QW.isRepeating(n.freq) && act(n)).length;
  $('[data-count="trash"]').textContent = notes.filter(n => n.deleted).length;
  $$(".nav-item").forEach(b => b.classList.toggle("active", state.view === b.dataset.view));
  $("#catList").innerHTML = cats.map(c => {
    const n = liveNotes().filter(x => x.catId === c.id && !isDone(x)).length;
    const all = liveNotes().filter(x => x.catId === c.id).length;
    /* 折叠态只显示首字，tooltip 要含完整分类名与条数，避免重名看不出是哪个 */
    const tip = `${c.name || "未命名"} · ${all} 条备忘`;
    return `<button class="cat-item ${state.view === "cat" && state.catId === c.id ? "active" : ""}" data-cat="${c.id}" title="${esc(tip)}">
      <span class="cat-initial" aria-hidden="true">${esc((c.name || "分").slice(0, 1))}</span><span class="nav-label">${esc(c.name) || "未命名"}</span>
      <span class="nav-count ${n ? "" : "zero"}">${n}</span>
      <span class="cat-more" data-catmore="${c.id}" title="分类操作" aria-label="${esc(tip)} 的操作"><i class="ic ic-more"></i></span></button>`;
  }).join("");
}
function dueBadge(n) {
  if (isDone(n)) {
    /* 重复任务：说明「今日已完成 · 下一次再次」，避免被误读为永久完成 */
    if (QW.isRepeating(n.freq)) {
      const nx = QW.nextDue(n);
      return `<span class="ni-done-tag"><i class="ic ic-checkbox-checked"></i> 今日已完成${nx ? " · " + QW.fmtDue(nx) + " 再次" : ""}</span>`;
    }
    return `<span class="ni-done-tag"><i class="ic ic-checkbox-checked"></i> 已完成</span>`;
  }
  if (QW.isRepeating(n.freq)) { const nx = QW.nextDue(n); return nx ? `<span class="ni-due">下次 ${QW.fmtDue(nx)}</span>` : ""; }
  if (n.deadline) { const dl = new Date(n.deadline).getTime(); if (!isNaN(dl)) { const over = dl < Date.now(); return `<span class="ni-due ${over ? "ni-over" : ""}">${over ? "已逾期" : "截止"} ${QW.fmtDeadline(dl)}</span>`; } }
  return "";
}
function renderList() {
  const arr = visibleNotes();
  const compact = listDensity() === "compact";
  const titles = { all: "全部备忘录", fav: "收藏", freq: "周期提醒", trash: "回收站", cat: catName(state.catId) };
  const searching = !!state.search.trim();
  const listEl = $("#noteList");
  listEl.classList.toggle("compact", compact);
  requestAnimationFrame(() => listEl.classList.toggle("narrow", listEl.clientWidth < 260));
  $("#listTitle").textContent = searching ? `“${state.search.trim()}” 的搜索结果` : titles[state.view];
  /* 全部视图的数量已在侧栏「全部备忘录（共 x 条）」显示，列表头不再重复 */
  $("#listCount").textContent = searching ? `找到 ${arr.length} 条` : (state.view === "all" ? "" : (arr.length + " 条备忘"));
  const sortName = (SORTS.find(s => s[0] === (state.sort || "updated")) || SORTS[0])[1];
  const sortBtn = $("#sortBtn");
  if (sortBtn) { sortBtn.title = `排序方式：${sortName}`; sortBtn.setAttribute("aria-label", `排序方式：${sortName}`); }
  const dfEl = $("#doneFilter");
  if (dfEl) {
    dfEl.hidden = !(state.view === "all" && !searching);
    dfEl.querySelectorAll("[data-df]").forEach(b => b.classList.toggle("on", b.dataset.df === state.doneFilter));
  }
  $("#listEmpty").hidden = arr.length > 0;
  const emptyText = $("#listEmptyText"), clearBox = $("#listEmptyClear");
  if (searching && arr.length === 0) { emptyText.textContent = "没有找到相关备忘"; clearBox.hidden = false; }
  else { emptyText.textContent = state.view === "trash" ? "回收站是空的" : "还没有备忘"; clearBox.hidden = true; }
  $("#noteList").innerHTML = arr.map(n => {
    const done = isDone(n);
    const compact = listDensity() === "compact";
    const sum = compact ? "" : QW.summaryOf(n);
    const meta = QW.metaLine(n, cats, compact);
    /* 置顶：不再用图标，改为标题最前的红色「置顶」描边标签（更强视觉提醒） */
    const pinTag = n.pinned ? '<span class="ni-pin-tag">置顶</span>' : "";
    /* 分类：放到与时间同一行的最右侧，显示完整名称 */
    const catLabel = n.catId ? catName(n.catId) : "";
    const showCat = !!(catLabel && catLabel !== "未分类");
    const marks = (n.fav ? '<i class="ic ic-star-fill" title="已收藏" aria-label="已收藏"></i>' : "") +
                  (QW.isRepeating(n.freq) ? '<i class="ic ic-nav-repeat" title="周期任务" aria-label="周期任务"></i>' : "") +
                  (n.deleted ? '<i class="ic ic-trash" title="已删除" aria-label="已删除"></i>' : "");
    const trashBtns = n.deleted ? `<span class="ni-cat"><button data-restore="${n.id}">恢复</button>&nbsp;<button data-purge="${n.id}">彻底删除</button></span>` : "";
    const footCat = showCat ? `<span class="ni-foot-cat" title="分类：${esc(catLabel)}">${esc(catLabel)}</span>` : "";
  return `
    <li class="note-item ${n.id === state.activeId ? "active" : ""} ${done ? "is-done" : ""}" data-id="${n.id}" style="--nc:${n.color || "var(--line)"}">
      <div class="ni-row">
        ${state.view === "trash" ? "" : `<button class="ni-check ${done ? "on" : ""}" data-done="${n.id}" title="${done ? "标记未完成" : "标记已完成"}" aria-label="${done ? "标记未完成" : "标记已完成"}"><i class="ic ${done ? "ic-checkbox-checked" : "ic-checkbox"}"></i></button>`}
        <div class="ni-main">
          <div class="ni-top">
            ${pinTag}<span class="ni-title">${hl(n.title) || "（无标题）"}</span>
            <span class="ni-mark">${marks}</span>
          </div>
          ${sum ? `<div class="ni-desc">${hl(sum)}</div>` : ""}
          ${(meta.text || footCat || n.deleted) ? `<div class="ni-foot">${meta.text ? `<span class="${meta.cls}">${meta.text}</span>` : ""}${footCat}${trashBtns}</div>` : ""}
          ${n.timer && n.timer.added ? `<div class="ni-timer">${QW.timerControls(n)}</div>` : ""}
        </div>
      </div>
    </li>`;
  }).join("");
}
/* 列表密度：标准（默认，含摘要与关键元信息）/ 紧凑（仅标题与必要状态） */
function listDensity() { return settings.listDensity === "compact" ? "compact" : "standard"; }

/* 编辑区专用：始终显示「日期 + 时间」（列表仍用 fmtTime 只显示时刻，避免过长） */
function fmtFull(ts) {
  const d = new Date(ts), now = new Date(), p = n => String(n).padStart(2, "0");
  const hm = `${p(d.getHours())}:${p(d.getMinutes())}`;
  if (d.getFullYear() === now.getFullYear()) return `${d.getMonth() + 1}月${d.getDate()}日 ${hm}`;
  return `${d.getFullYear()}/${p(d.getMonth() + 1)}/${p(d.getDate())} ${hm}`;
}

/* 字数口径：不含空格、换行与 Markdown 标记（tooltip 里说明） */
function countText(text) {
  const plain = String(text || "").replace(/(\*\*|__|~~|\*|_|`|!\[|\]\([^)]*\))/g, "");
  return plain.replace(/\s/g, "").length;
}

/* 编辑区太窄时（例如系统缩放 130%）收起 chip 里的状态短语，但保留图标与名称 */
function fitChips() {
  const row = document.querySelector(".ed-freq");
  if (!row) return;
  const w = row.clientWidth;
  if (!w) return;
  /* 三个 chip 完整显示约需 360px（含图标与状态短语） */
  row.classList.toggle("chips-narrow", w < 356);
}

function renderEditor() {
  const n = noteById(state.activeId) || null;
  const editingHere = document.activeElement === $("#edTitle") || document.activeElement === $("#edBody");
  $("#editor").hidden = !n;
  $("#editorEmpty").hidden = !!n || state.view === "trash";
  $("#trashBar").hidden = state.view !== "trash";
  document.querySelector(".editor-pane").classList.toggle("trash-mode", state.view === "trash");
  renderTimer();
  if (!n) return;
  if (!editingHere) {
    /* 只在内容确实变化时才写回输入框：直接赋值会清空原生撤销栈，
       导致自动保存后再按 Ctrl+Z / Ctrl+Y 无法撤销或重做 */
    if ($("#edTitle").value !== (n.title || "")) $("#edTitle").value = n.title || "";
    if ($("#edBody").value !== (n.text || "")) $("#edBody").value = n.text || "";
    $("#edTime").innerHTML = `更新于 <span class="nw">${fmtFull(n.updated)}</span> · 创建于 <span class="nw">${fmtFull(n.created)}</span>`;
    restoreScroll(n.id);
  }
  const done = isDone(n);
  const setIc = (sel, cls) => { const i = $(sel + " .ic"); if (i) i.className = "ic " + cls; };
  /* 编辑区不再放「完成」勾选框：完成任务通常在列表里直接勾选（见列表左侧方框） */
  $("#btnPin").classList.toggle("on", n.pinned);
  setIc("#btnFav", n.fav ? "ic-star-fill" : "ic-star");
  $("#btnFav").classList.toggle("on", n.fav);
  setIc("#btnTrash", n.deleted ? "ic-restore" : "ic-trash");
  $("#btnTrash").title = n.deleted ? "从回收站恢复" : "移到回收站";
  const nm = (QW.NOTIFY_MODES.find(x => x[0] === (n.notify || "msg")) || [])[1] || "消息提示";
  $("#btnReminder").title = QW.remindOn(n) ? `提醒（${nm}）` : "提醒已关闭：点击开启";
  $("#freqHint").textContent = QW.freqLabelShort(n);
  $("#reminderHint").textContent = !QW.remindOn(n) ? "关闭"
    : (QW.isRepeating(n.freq)
      ? (() => { const t = n.ftime != null ? n.ftime : QW.timeOf(n); return String(Math.floor(t / 60)).padStart(2, "0") + ":" + String(t % 60).padStart(2, "0"); })()
      : (n.deadline ? "截止 " + QW.fmtDeadline(new Date(n.deadline).getTime()) : "已开启"));
  $("#edCount").textContent = `${countText(n.text)} 字`;
  /* 底部「设置分类」：显示当前所属分类，点击可改到其它已有分类 */
  const catBtn = $("#btnSetCat"), catLab = $("#edCatLabel");
  if (catBtn && catLab) {
    const c = n.catId ? cats.find(x => x.id === n.catId) : null;
    catLab.textContent = c ? c.name : "设置分类";
    catBtn.title = c ? `当前分类：${c.name} · 点击更换` : "把这条备忘加入已有分类";
  }
  fitChips();
}
function renderAll() { renderSidebar(); renderList(); renderEditor(); scheduleReset(); }

/* ── 重复任务到点自动恢复未完成：仅安排一个最近的定时器 ── */
let resetT = null;
function scheduleReset() {
  clearTimeout(resetT);
  let soonest = Infinity;
  const now = Date.now();
  for (const n of liveNotes()) {
    if (!n.done || !QW.isRepeating(n.freq)) continue;
    const mins = QW.resetMinsOf(n);
    const cur = QW.currentOccurrence(n, n.doneAt || now, mins);
    const next = cur != null ? QW.nextOccurrence(n, cur, mins) : null;
    if (next && next > now && next < soonest) soonest = next;
  }
  if (isFinite(soonest)) resetT = setTimeout(() => { renderAll(); }, Math.min(soonest - now + 1500, 2 ** 31 - 1));
}

/* ── 提示 / 弹窗 ── */
let toastT = null;
/* 提示条：支持撤销等操作；kind="err" 用危险色 */
function toast(msg, kind, actionLabel, actionFn) {
  const t = $("#toast");
  t.textContent = msg;
  t.classList.remove("err");
  if (kind === "err") t.classList.add("err");
  if (actionLabel) {
    let b = t.querySelector(".toast-act");
    if (!b) { b = document.createElement("button"); b.className = "toast-act"; t.appendChild(b); }
    b.textContent = actionLabel; b.hidden = false;
    b.onclick = () => { try { actionFn && actionFn(); } catch {} t.classList.remove("show"); };
  } else {
    const b = t.querySelector(".toast-act");
    if (b) b.hidden = true;
  }
  t.classList.add("show");
  clearTimeout(toastT);
  toastT = setTimeout(() => t.classList.remove("show"), actionLabel ? 7000 : 2400);
}
let modalCb = null, modalWide = false;
function openModal(title, bodyHtml, okText, cb, opts = {}) {
  $("#modalTitle").textContent = title; $("#modalBody").innerHTML = bodyHtml;
  $("#modal").className = "modal" + (opts.wide ? " wide" : "") + (opts.settings ? " settings" : "");
  $("#modalOk").textContent = okText || "确定"; $("#modalOk").hidden = okText === null;
  $("#modalCancel").textContent = opts.cancelText || "取消"; $("#modalCancel").hidden = okText === null;
  $("#modal").hidden = false; modalCb = cb;
  if (!opts.noAutoFocus && !opts.customBind) {
    const inp = $("#modalBody input:not([type=range]):not([type=checkbox])");
    if (inp) { inp.focus(); inp.onkeydown = e => { if (e.key === "Enter") $("#modalOk").click(); }; }
  }
  opts.after && opts.after();
}
$("#modalOk").onclick = () => { const inp = $("#modalBody input:not([type=range]):not([type=checkbox])"); if (modalCb) modalCb(inp ? inp.value.trim() : null); closeModal(); };
$("#modalCancel").onclick = closeModal;
$("#modal").addEventListener("click", e => { if (e.target.id === "modal") closeModal(); });
function closeModal() { $("#modal").hidden = true; modalCb = null; remDraft = null; }

/* ── 频次（必选） / 提醒（可选） 专门弹窗 ── */
let remDraft = null;
function openReminder(n, focusBlock) {
  if (!n) return;
  remDraft = { freq: n.freq || "none", remind: QW.remindOn(n), ftime: (n.ftime != null ? n.ftime : QW.timeOf(n)), fdays: (n.fdays || []).slice(), fmdates: (n.fmdates || []).slice(), deadline: n.deadline || null, notify: n.notify || "msg", monthPolicy: n.monthPolicy || "skip" };
  openModal("任务安排与通知提醒", reminderHtml(), "完成", () => commitReminder(n), { customBind: true, wide: true, cancelText: "取消", after: () => { bindReminder(); if (focusBlock === "remind") { const el = $("#remBlock"); if (el) el.scrollIntoView({ block: "nearest" }); } } });
}
function reminderHtml() {
  const NOTIFY_DESC = {
    msg: "应用内轻提示，出现在窗口底部，不打断当前操作",
    toast: "通过 Windows 通知中心显示；是否弹出还受系统通知与勿扰设置影响",
    popup: "弹出居中提醒卡片，最醒目，会打断当前操作"
  };
  const r = remDraft;
  return `<div class="rem-block">
      <div class="rem-block-title">任务安排 <span class="rem-tag req">必选</span></div>
      <div class="rem-modes">${MODES.map(([v, l]) => `<button class="rem-mode ${r.freq === v ? "on" : ""}" data-m="${v}"><span class="chk"></span>${l}</button>`).join("")}</div>
      <p class="rem-tip rem-mode-hint" id="remModeHint">${esc(MODE_HINT[r.freq] || "")}</p>
      <div class="rem-detail" id="remFreqDetail">${remFreqDetailHtml()}</div>
    </div>
    <div class="rem-block" id="remBlock">
      <div class="rem-block-title">通知提醒 <span class="rem-tag opt">到点是否通知</span>
        <label class="switch rem-switch" title="开启 / 关闭到点通知"><input type="checkbox" id="remOn" ${r.remind ? "checked" : ""}><i></i></label>
      </div>
      <div class="rem-detail" id="remDetail" ${r.remind ? "" : "hidden"}>${remDetailHtml()}</div>
      <div class="rem-notify" id="remNotify" ${r.remind ? "" : "hidden"}>${QW.NOTIFY_MODES.map(([v, l]) => `<button class="nm-btn ${r.notify === v ? "on" : ""}" data-nm="${v}" role="radio" aria-checked="${r.notify === v}"><span class="nm-radio"></span><span><span class="nm-t">${l}</span><span class="nm-d">${NOTIFY_DESC[v] || ""}</span></span></button>`).join("")}</div>
      <p class="rem-tip" id="remOffTip" ${r.remind ? "hidden" : ""}>到点不会弹出通知，但截止状态仍会显示在列表中。</p>
    </div>
    <div class="rem-block">
      <div class="rem-block-title">结果预览</div>
      <div class="rem-preview" id="remPreview">${remPreviewHtml()}</div>
    </div>`;
}
/* 频次专属字段：重复日 / 每月几号 / 短月策略 / 最迟完成时间 */
function remFreqDetailHtml() {
  const r = remDraft;
  if (r.freq === "custom") {
    return `<div class="rem-field"><label>重复日（选星期）</label><div class="rem-days">${QW.WD.map((w, i) => `<button class="rem-day ${r.fdays.includes(i) ? "on" : ""}" data-wd="${i}">${w.replace("周", "")}</button>`).join("")}</div></div>`;
  }
  if (r.freq === "monthly") {
    return `<div class="rem-field"><label>每月日期</label><div class="rem-days md">${Array.from({ length: 31 }, (_, i) => i + 1).map(d => `<button class="rem-day ${r.fmdates.includes(d) ? "on" : ""}" data-md="${d}">${d}</button>`).join("")}</div>
      <div class="rem-notify" style="margin-top:8px">
        <button class="nm-btn ${(r.monthPolicy || "skip") === "skip" ? "on" : ""}" data-mp="skip"><span class="nm-radio"></span><span><span class="nm-t">当月没有该日期则跳过</span><span class="nm-d">如 2 月没有 30/31 日，本次不触发</span></span></button>
        <button class="nm-btn ${r.monthPolicy === "lastday" ? "on" : ""}" data-mp="lastday"><span class="nm-radio"></span><span><span class="nm-t">按当月最后一天</span><span class="nm-d">如 2 月 30 日，落到 2 月 28/29 日</span></span></button>
      </div></div>`;
  }
  if (r.freq === "once") {
    const v = r.deadline ? r.deadline.slice(0, 16) : "";
    return `<div class="rem-field"><label>最迟完成时间</label><input type="datetime-local" id="remDate" value="${v}"></div>`;
  }
  return "";
}
/* 提醒专属字段：提醒时间（重复任务） */
function remDetailHtml() {
  const r = remDraft;
  if (!QW.isRepeating(r.freq)) {
    return `<p class="rem-tip">单次截止的提醒时间＝上面设置的最迟完成时间。</p>`;
  }
  const h = Math.floor((r.ftime ?? 540) / 60), m = (r.ftime ?? 540) % 60;
  const p = x => String(x).padStart(2, "0");
  return `<div class="rem-field"><label>提醒时间（每天几点）</label><input type="time" id="remTime" value="${p(h)}:${p(m)}"></div>`;
}
/* 结果预览：始终显示下一次发生时间；提醒关闭时明确说明「不会通知」 */
function remPreviewHtml() {
  const r = remDraft, tmp = { freq: r.freq, ftime: r.ftime, fdays: r.fdays, fmdates: r.fmdates, deadline: r.deadline, created: Date.now() };
  const WD2 = ["日", "一", "二", "三", "四", "五", "六"];
  /* 用系统区域格式显示日期，避免固定「月 / 日」写法 */
  const full = ts => {
    const d = new Date(ts), p = x => String(x).padStart(2, "0");
    let date;
    try { date = d.toLocaleDateString("zh-CN", { year: "numeric", month: "long", day: "numeric" }); }
    catch { date = `${d.getFullYear()} 年 ${d.getMonth() + 1} 月 ${d.getDate()} 日`; }
    return `${date}（周${WD2[d.getDay()]}）${p(d.getHours())}:${p(d.getMinutes())}`;
  };
  const notifyTxt = r.remind ? "会通知" : "不会通知";
  if (QW.isRepeating(r.freq)) {
    const nx = QW.nextDue(tmp);
    if (!nx) return `下一次发生：还没定 —— 请选择重复规则与提醒时间。当前${notifyTxt}。`;
    return `下一次发生：${full(nx)}（本机时间） · ${notifyTxt}`;
  }
  if (r.freq === "once") {
    if (!r.deadline) return `下一次发生：还没定 —— 请设置最迟完成时间。当前${notifyTxt}。`;
    const dl = new Date(r.deadline).getTime();
    if (isNaN(dl)) return "下一次发生：日期无效。";
    return `最迟完成：${full(dl)}（本机时间）${dl < Date.now() ? " · 已过期" : ""} · ${notifyTxt}`;
  }
  return `下一次发生：没有固定安排 · ${notifyTxt}`;
}
function refreshRem() {
  $("#remFreqDetail").innerHTML = remFreqDetailHtml();
  $("#remDetail").innerHTML = remDetailHtml();
  $("#remPreview").innerHTML = remPreviewHtml();
  const hint = $("#remModeHint"); if (hint) hint.textContent = MODE_HINT[remDraft.freq] || "";
  const on = remDraft.remind;
  const sw = $("#remOn"); if (sw) sw.checked = on;
  /* 提醒关闭时只留一行解释：时间字段与三张方式卡片都收起；开启后再展开 */
  const detailBox = $("#remDetail"); if (detailBox) detailBox.hidden = !on;
  const notifyBox = $("#remNotify"); if (notifyBox) notifyBox.hidden = !on;
  const offTip = $("#remOffTip"); if (offTip) offTip.hidden = on;
  bindRemInputs();
  $$(".rem-mode").forEach(b => b.classList.toggle("on", b.dataset.m === remDraft.freq));
  $$("[data-nm]").forEach(b => { const on2 = b.dataset.nm === remDraft.notify; b.classList.toggle("on", on2); b.setAttribute("aria-checked", String(on2)); });
  $$("[data-mp]").forEach(b => { const on2 = b.dataset.mp === (remDraft.monthPolicy || "skip"); b.classList.toggle("on", on2); b.setAttribute("aria-checked", String(on2)); });
}
function bindRemInputs() {
  const time = $("#remTime"); if (time) time.onchange = e => { const [h, m] = e.target.value.split(":").map(Number); remDraft.ftime = (h || 0) * 60 + (m || 0); $("#remPreview").innerHTML = remPreviewHtml(); };
  const date = $("#remDate"); if (date) date.onchange = e => { remDraft.deadline = e.target.value ? e.target.value : null; $("#remPreview").innerHTML = remPreviewHtml(); };
}
function bindReminder() {
  $$(".rem-mode").forEach(b => b.onclick = () => { remDraft.freq = b.dataset.m; refreshRem(); });
  $$("[data-nm]").forEach(b => b.onclick = () => { remDraft.notify = b.dataset.nm; refreshRem(); });
  $$("[data-mp]").forEach(b => b.onclick = () => { remDraft.monthPolicy = b.dataset.mp; refreshRem(); });
  const sw = $("#remOn");
  if (sw) sw.onchange = e => { remDraft.remind = e.target.checked; refreshRem(); };
  const detail = $("#remFreqDetail");
  if (detail) detail.addEventListener("click", e => {
    const wd = e.target.closest("[data-wd]"), md = e.target.closest("[data-md]");
    if (wd) { const i = +wd.dataset.wd; const k = remDraft.fdays.indexOf(i); k >= 0 ? remDraft.fdays.splice(k, 1) : remDraft.fdays.push(i); refreshRem(); }
    if (md) { const d = +md.dataset.md; const k = remDraft.fmdates.indexOf(d); k >= 0 ? remDraft.fmdates.splice(k, 1) : remDraft.fmdates.push(d); refreshRem(); }
  });
  bindRemInputs();
}
function commitReminder(n) {
  n.freq = remDraft.freq;
  n.remind = !!remDraft.remind;
  n.ftime = QW.isRepeating(n.freq) ? (remDraft.ftime ?? 540) : null;
  n.fdays = n.freq === "custom" ? remDraft.fdays.slice() : [];
  n.fmdates = n.freq === "monthly" ? remDraft.fmdates.slice() : [];
  if (!QW.isRepeating(n.freq) && n.freq !== "once") n.deadline = null;
  else n.deadline = remDraft.deadline || null;
  n.notify = remDraft.notify || "msg";
  n.monthPolicy = remDraft.monthPolicy || "skip";
  QW.touchNote(n);
  persist(true); renderAll();
}

/* ── 计时器：编辑区只做「开启 / 关闭」开关，计时过程在列表里操作 ── */
function renderTimer() {
  const n = noteById(state.activeId);
  const chip = $("#btnTimer"); if (!chip) return;
  const on = !!(n && n.timer && n.timer.added);
  chip.classList.toggle("on", on);
  chip.title = on ? "计时器已开启：点击关闭" : "计时器已关闭：点击开启";
  const hint = $("#timerHint"); if (hint) hint.textContent = on ? "开启" : "关闭";
}
/* 计时上下文写进配置，计时悬浮窗据此恢复 */
function setTimerCtx(n, origin) {
  settings.timer = { id: n.id, title: n.title || "", origin: origin || "main", at: Date.now() };
  persistSettings(true);
}
function clearTimerCtx() {
  delete settings.timer;
  persistSettings(true);
}
/* 编辑区的「计时器」按钮：点击切换开启 / 关闭。
   关闭时保留已累计的时长（先结算正在跑的秒数），再次开启时接着用，不会清零。 */
$("#btnTimer").onclick = () => {
  const n = noteById(state.activeId); if (!n) return;
  if (n.timer && n.timer.added) {
    if (!n.timer) n.timer = { running: false, startedAt: null, elapsed: 0, added: false };
    n.timer.elapsed = QW.timerOf(n);      /* 先结算正在计时的部分 */
    n.timer.running = false;
    n.timer.startedAt = null;
    n.timer.added = false;                 /* 关闭：列表里不再显示计时控件，但时长留着 */
    clearTimerCtx();
  } else {
    const prev = (n.timer && n.timer.elapsed) || 0;
    n.timer = { running: false, startedAt: null, elapsed: prev, added: true };
  }
  QW.bumpRev(n);
  persist(true); renderAll();
};
/* 每秒刷新计时显示（就地更新，不整表重绘） */
setInterval(() => {
  const any = notes.some(n => QW.timerRunning(n) || (n.timer && n.timer.added));
  if (!any) return;
  QW.refreshTimerChips(notes);
}, 1000);

/* ── 到点提醒：按「提醒方式」触发（消息 / 系统弹框 / 界面提醒） ── */
/* 主界面是否真的看得见：以窗口的实际可见/最小化状态为准（本地缓存，异步刷新） */
let mainVis = true;
async function mainVisibleNow() {
  try { const v = await Bridge.winVisible("main"); if (v !== null && v !== undefined) mainVis = !!v; }
  catch { mainVis = getMode() === "none"; }
  return mainVis;
}
async function fireNotify(n, style, late) {
  const title = "轻记 · " + (n.title || "（无标题）");
  const body = (n.text || "到点了").slice(0, 120);
  const mark = late ? "（补发）" : "";
  try {
    if (style === "toast") { Bridge.notifyBalloon(title + mark, body, n.id); return; }
    const vis = await mainVisibleNow();
    if (style === "popup") {
      /* 界面提醒：窗口在后台/被隐藏时，先把主界面唤回前台再弹提醒框；唤不回则退化为系统通知 */
      if (!vis) { try { await Bridge.showMain(); } catch {} }
      const shown = vis || await mainVisibleNow();
      if (shown) { QW.showReminderPopup(n, () => { state.activeId = n.id; state.view = "all"; renderAll(); }); return; }
      Bridge.notifyBalloon(title + mark, body, n.id); return;
    }
    /* msg */
    if (vis) { QW.toastMsg("⏰ " + title + mark + "　" + body, "msg"); return; }
    Bridge.notifyBalloon(title + mark, body, n.id);
  } catch (err) {
    Bridge.appendLog("提醒发送失败：" + (err && err.message || err));
    QW.toastMsg("提醒发送失败，已记录到诊断日志", "err");
  }
}
/* 系统通知被点击 → 打开主窗口并定位到该备忘 */
Bridge.onOpenNote(id => {
  const n = noteById(id); if (!n) return;
  state.activeId = id; state.view = "all"; state.search = "";
  $("#searchInput").value = "";
  renderAll();
});
/* 到点监控：数据加载完成后再启动，避免空数据误判 */
let reminderWatcher = null;
function startReminderWatch() {
  if (reminderWatcher) return;
  reminderWatcher = QW.startReminderWatcher({
    getNotes: () => notes,
    getSettings: () => settings,
    saveSettings: st => { settings = st; persistSettings(true); },
    canShow: () => true,          /* 不再因「看不见」而丢弃提醒；通道由 fireNotify 选择 */
    onNotify: async (n, style, late) => fireNotify(n, style, late),
    logError: msg => Bridge.appendLog(msg)
  });
  /* 心跳：窗口在后台时 JS 定时器会被节流，这里由 Rust 定时驱动补跑一次 */
  Bridge.onAppTick(() => {
    try { reminderWatcher && reminderWatcher.tick(); } catch {}
    /* 「已逾期 / 提醒 / 更新」按当前时刻重算；正在编辑时不打扰输入 */
    const ae = document.activeElement;
    const editing = ae && (ae.id === "edTitle" || ae.id === "edText");
    renderList();
    if (!editing) renderEditor();
  });
}
/* ── 完成状态切换（各视图共用） ── */
function toggleDone(id) {
  const n = noteById(id); if (!n) return;
  n.done = !isDone(n) ? true : false;
  n.doneAt = n.done ? Date.now() : null;
  QW.touchNote(n);
  persist(true); renderAll();
}

/* ── 显示模式（悬浮窗 / 钉屏 互斥） ── */
const getMode = () => settings.activeMode || "none";
function refreshModeButtons() {
  $("#btnStick").classList.toggle("on", getMode() === "stick");
  $("#btnDock").classList.toggle("on", getMode() === "dock");
}
function setMode(m) {
  if (getMode() === m) return;
  settings.activeMode = m;
  persistSettings(true);
  Bridge.applyMode(m);                    /* 由 Rust 定向通知并直接显隐浮窗，保证可靠 + 互斥 */
  /* 启用任一浮窗 → 自动隐藏主界面（走 win_show：先取消最小化再隐藏，避免留下屏幕外的夹缝状态） */
  if (m !== "none") { Bridge.winShow("main", false); }
  refreshModeButtons();
}

/* ── 侧栏收起 / 展开（窄窗口自动折叠，但不覆盖用户手动状态） ── */
let sidebarManual = false;
function applySidebar() {
  const collapsed = !!settings.sidebarCollapsed;
  const el = $("#sidebar");
  const wasCollapsed = el.classList.contains("collapsed");
  el.classList.toggle("collapsed", collapsed);
  const ic = $("#sideToggle .ic"); if (ic) ic.className = "ic " + (collapsed ? "ic-side-expand" : "ic-side-collapse");
  $("#sideToggle").title = collapsed ? "展开侧栏 (Ctrl+B)" : "收起侧栏 (Ctrl+B)";
  /* 展开过程中先不显示文字：侧栏宽度是渐变的，过渡途中文字会被挤成竖排 */
  if (wasCollapsed && !collapsed) {
    el.classList.add("sidebar-widen");
    clearTimeout(el._widenT);
    el._widenT = setTimeout(() => el.classList.remove("sidebar-widen"), 220);
  }
}
function applyResponsive() {
  const narrow = window.innerWidth <= 899;
  const el = $("#sidebar");
  if (narrow && !sidebarManual) {
    if (!el.classList.contains("collapsed")) { el.classList.add("collapsed"); const ic = $("#sideToggle .ic"); if (ic) ic.className = "ic ic-side-expand"; $("#sideToggle").title = "展开侧栏 (Ctrl+B)"; }
  } else if (!narrow) {
    sidebarManual = false;
    applySidebar();
  }
  /* 窗口尺寸变化时重新分配三栏：正文宽度优先 */
  applySettings();
  fitChips();
}
function toggleSidebar() {
  sidebarManual = true;
  settings.sidebarCollapsed = !settings.sidebarCollapsed;
  applySidebar(); persistSettings(true);
}
/* 收起态点搜索图标：展开侧栏并聚焦搜索框（保证搜索始终可达） */
$(".side-search").addEventListener("click", () => {
  if (!settings.sidebarCollapsed) { $("#searchInput").focus(); return; }
  settings.sidebarCollapsed = false;
  applySidebar(); persistSettings(true);
  setTimeout(() => { try { $("#searchInput").focus(); } catch {} }, 220);
});
$("#sideToggle").onclick = toggleSidebar;
addEventListener("resize", applyResponsive);

/* ── 键盘可达性：↑↓ 选择、Enter 打开、Space 完成、Esc 关闭弹窗/清空搜索 ── */
document.addEventListener("keydown", e => {
  const tag = (e.target.tagName || "").toLowerCase();
  const typing = tag === "input" || tag === "textarea" || tag === "button" || e.target.isContentEditable;
  if (e.key === "Escape") {
    if (!$("#modal").hidden) { closeModal(); return; }
    if (state.search) { state.search = ""; $("#searchInput").value = ""; renderList(); return; }
  }
  if (typing || e.ctrlKey || e.metaKey || e.altKey) return;
  const arr = visibleNotes();
  if (!arr.length) return;
  const idx = arr.findIndex(n => n.id === state.activeId);
  if (e.key === "ArrowDown" || e.key === "ArrowUp") {
    e.preventDefault();
    const ni = e.key === "ArrowDown" ? Math.min(arr.length - 1, idx + 1) : Math.max(0, idx - 1);
    if (state.activeId && state.activeId !== arr[ni].id) rememberScroll(state.activeId, $("#edBody").scrollTop);
    state.activeId = arr[ni].id; renderList(); renderEditor();
    const li = $(`#noteList .note-item[data-id="${state.activeId}"]`);
    if (li) li.scrollIntoView({ block: "nearest" });
  } else if (e.key === " " && idx >= 0 && state.view !== "trash") {
    e.preventDefault(); toggleDone(arr[idx].id);
  } else if (e.key === "Enter" && idx >= 0) {
    e.preventDefault(); $("#edTitle").focus();
  }
});

/* ── 可拖拽分隔线：调整侧栏 / 列表宽度并记忆 ── */
function bindSplit(el, paneSel, key, min, max) {
  if (!el) return;
  let drag = false;
  const apply = e => {
    const pane = $(paneSel); if (!pane) return;
    const r = pane.getBoundingClientRect();
    const w = Math.max(min, Math.min(max, Math.round(e.clientX - r.left)));
    document.documentElement.style.setProperty(key === "listW" ? "--list-w" : "--side-w", w + "px");
    settings[key] = w;
  };
  el.addEventListener("mousedown", e => {
    if (key === "sideW" && $("#sidebar").classList.contains("collapsed")) return;
    drag = true; el.classList.add("dragging"); document.body.classList.add("resizing");
    e.preventDefault();
  });
  addEventListener("mousemove", e => { if (drag) apply(e); });
  addEventListener("mouseup", () => {
    if (!drag) return;
    drag = false; el.classList.remove("dragging"); document.body.classList.remove("resizing");
    persistSettings(true);
  });
  /* 键盘：← → 每次 8px，Shift 每次 24px */
  el.addEventListener("keydown", e => {
    const step = e.shiftKey ? 24 : 8;
    const pane = $(paneSel); if (!pane) return;
    const cur = settings[key] || Math.round(pane.getBoundingClientRect().width);
    if (e.key === "ArrowLeft") { settings[key] = Math.max(min, cur - step); e.preventDefault(); }
    else if (e.key === "ArrowRight") { settings[key] = Math.min(max, cur + step); e.preventDefault(); }
    else return;
    document.documentElement.style.setProperty(key === "listW" ? "--list-w" : "--side-w", settings[key] + "px");
    persistSettings(true);
  });
}
bindSplit($("#sideSplit"), ".sidebar", "sideW", 190, 260);
bindSplit($("#listSplit"), ".list-pane", "listW", 230, 360);

/* ── 窗口控制（Tauri） ── */
$("#btnMin").onclick = () => win && win.minimize();
$("#btnMax").onclick = () => win && win.toggleMaximize();
$("#btnClose").onclick = async () => {
  persist(true);
  if (!settings.closeToTray) { if (win) await Bridge.quit(); return; }
  if (win) { await Bridge.winShow("main", false); } else { document.getElementById("app").style.display = "none"; }
  toast(getMode() !== "none" ? "已关闭到托盘，浮窗仍在桌面" : "已关闭到托盘（右下角图标可找回）");
};
$("#btnDock").onclick = () => {
  if (getMode() === "dock") { setMode("none"); toast("已关闭悬浮窗"); return; }
  if (!settings.dockEnabled) { toast("悬浮窗总开关已停用，可在「设置」里开启"); return; }
  setMode("dock"); toast("悬浮窗已启用，主界面已收起（屏幕右缘半露把手）");
};
$("#btnStick").onclick = () => {
  if (getMode() === "stick") { setMode("none"); toast("已关闭钉屏便签"); return; }
  setMode("stick"); toast("钉屏便签已启用：贴桌面、透明、碰到显形（主界面已收起）");
};
$("#btnDark").onclick = (() => {
  let i = 0;
  return () => { const c = ["auto", "light", "dark"]; i = (i + 1) % 3; settings.theme = c[i]; applySettings(); persistSettings(true); toast("主题：" + ({ auto: "跟随系统", light: "浅色", dark: "深色" })[c[i]]); };
})();

/* ── 导航 / 分类 / 搜索 / 新建 ── */
document.querySelector(".nav-list").addEventListener("click", e => {
  const b = e.target.closest(".nav-item"); if (!b) return;
  state.view = b.dataset.view; state.catId = null; renderAll();
});
/* 右键/更多菜单用的定位锚点：openMenu 依据 getBoundingClientRect 定位 */
function ctxAnchor(x, y) { return { getBoundingClientRect: () => ({ left: x, top: y, right: x, bottom: y, width: 0, height: 0 }) }; }
/* 分类操作项（更多按钮与右键菜单共用） */
function catMenuItems(c) {
  const affected = notes.filter(n => n.catId === c.id && !n.deleted).length;
  return [
    { key: "rename", label: "重命名分类", run: () => openModal("重命名分类", `<input maxlength="12" value="${esc(c.name || "")}" placeholder="分类名称">`, "保存", name => {
        if (!name) { toast("名称不能为空"); return; }
        c.name = name; persist(true); renderAll(); toast("分类已重命名");
      }) },
    { key: "del", label: "删除分类", run: () => openModal("删除分类", `<p style="font-size:13px;color:var(--ink-2)">删除「${esc(c.name)}」？<br><b style="color:var(--danger)">该分类下 ${affected} 条备忘将改为未分类</b>，备忘内容不会删除。</p>`, "删除", () => {
        cats = cats.filter(x => x.id !== c.id);
        notes.forEach(n => { if (n.catId === c.id) { n.catId = null; QW.touchNote(n); } });
        if (state.catId === c.id) { state.view = "all"; state.catId = null; }
        persist(true); renderAll(); toast("分类已删除");
      }) }
  ];
}
$("#catList").addEventListener("click", e => {
  /* 分类行只留一个「更多」按钮：重命名 / 删除放在菜单里，
     避免每行都摆着铅笔和叉号、看起来像一直在编辑状态 */
  const more = e.target.closest("[data-catmore]");
  if (more) {
    e.stopPropagation();
    const c = cats.find(x => x.id === more.dataset.catmore); if (!c) return;
    QW.openMenu(more, catMenuItems(c));
    return;
  }
  const b = e.target.closest(".cat-item"); if (!b) return;
  state.view = "cat"; state.catId = b.dataset.cat; renderAll();
});
/* 分类右键菜单：查看 / 在此新建 / 重命名 / 删除 */
$("#catList").addEventListener("contextmenu", e => {
  const b = e.target.closest(".cat-item"); if (!b) return;
  e.preventDefault();
  const c = cats.find(x => x.id === b.dataset.cat); if (!c) return;
  const items = [
    { key: "view", label: "查看该分类", run: () => { state.view = "cat"; state.catId = c.id; renderAll(); } },
    { key: "new", label: "在此分类新建", run: () => { newNote(); const n = noteById(state.activeId); if (n) { n.catId = c.id; QW.touchNote(n); persist(true); renderAll(); } } }
  ].concat(catMenuItems(c));
  QW.openMenu(ctxAnchor(e.clientX, e.clientY), items);
});
/* 双击分类名 → 重命名 */
$("#catList").addEventListener("dblclick", e => {
  const b = e.target.closest(".cat-item"); if (!b) return;
  const c = cats.find(x => x.id === b.dataset.cat); if (!c) return;
  openModal("重命名分类", `<input maxlength="12" value="${esc(c.name || "")}" placeholder="分类名称">`, "保存", name => {
    if (!name) { toast("名称不能为空"); return; }
    c.name = name; persist(true); renderAll(); toast("分类已重命名");
  });
});
$("#btnAddCat").onclick = () => openModal("新建分类", `<input maxlength="12" placeholder="名称，比如：灵感 / 项目A">`, "创建", name => {
  if (!name) return;
  cats.push({ id: uid(), name, color: COLORS[cats.length % COLORS.length] });
  persist(); renderAll(); toast(`分类「${name}」已创建`);
});
/* ── 搜索：200ms 防抖 + 结果反馈 + 命中高亮 ── */
let searchT = null;
$("#searchInput").addEventListener("input", e => {
  const v = e.target.value;
  clearTimeout(searchT);
  searchT = setTimeout(() => { state.search = v; renderList(); }, 200);
});
$("#searchInput").addEventListener("keydown", e => {
  if (e.key === "Escape") { state.search = ""; e.target.value = ""; renderList(); e.target.blur(); }
});
$("#btnClearSearch").onclick = () => { state.search = ""; $("#searchInput").value = ""; renderList(); $("#searchInput").focus(); };
/* ── 排序入口（入口放在侧栏「全部备忘录」条目上） ── */
$("#sortBtn").onclick = e => {
  e.stopPropagation();
  const pop = $("#sortPop"); pop.hidden = !pop.hidden;
  $("#sortBtn").setAttribute("aria-expanded", String(!pop.hidden));
};
$("#sortBtn").onkeydown = e => {
  if (e.key === "Enter" || e.key === " ") { e.preventDefault(); e.stopPropagation(); $("#sortBtn").click(); }
};
$("#sortPop").addEventListener("click", e => {
  const b = e.target.closest("[data-sort]"); if (!b) return;
  state.sort = b.dataset.sort;
  $("#sortPop").hidden = true; $("#sortBtn").setAttribute("aria-expanded", "false");
  renderList();
});
document.addEventListener("click", () => { const p = $("#sortPop"); if (p && !p.hidden) { p.hidden = true; $("#sortBtn").setAttribute("aria-expanded", "false"); } });
/* ── 显示方式（列表密度）：标准 / 紧凑，切换后记在本机 ── */
$("#densityBtn").onclick = e => {
  e.stopPropagation();
  const pop = $("#densityPop"); pop.hidden = !pop.hidden;
  $("#densityBtn").setAttribute("aria-expanded", String(!pop.hidden));
  $$("[data-density]").forEach(b => b.classList.toggle("on", b.dataset.density === listDensity()));
};
$("#densityPop").addEventListener("click", e => {
  const b = e.target.closest("[data-density]"); if (!b) return;
  settings.listDensity = b.dataset.density;
  persistSettings(true);
  $("#densityPop").hidden = true; $("#densityBtn").setAttribute("aria-expanded", "false");
  renderList();
  toast(b.dataset.density === "compact" ? "列表已切换为紧凑模式" : "列表已切换为标准模式");
});
/* ── 全部备忘录：已完成 / 未完成 筛选（仅本视图，会话内保持） ── */
$("#doneFilter").addEventListener("click", e => {
  const b = e.target.closest("[data-df]"); if (!b) return;
  state.doneFilter = b.dataset.df; renderList();
});
document.addEventListener("click", () => { const p = $("#densityPop"); if (p && !p.hidden) { p.hidden = true; $("#densityBtn").setAttribute("aria-expanded", "false"); } });
/* ── 编辑区底部「设置分类」：把当前备忘放入已有分类 ── */
$("#btnSetCat").onclick = e => {
  e.stopPropagation();
  const n = noteById(state.activeId); if (!n) return;
  const items = [{ key: "__none", label: "未分类" }]
    .concat(cats.map(c => ({ key: c.id, label: c.name || "未命名" })))
    .map(it => ({
      key: it.key, label: it.label,
      run: () => {
        n.catId = it.key === "__none" ? null : it.key;
        QW.touchNote(n); persist(true); renderAll();
        toast(it.key === "__none" ? "已移出分类" : "已加入分类：" + it.label);
      }
    }));
  QW.openMenu(e.currentTarget, items);
};
async function newNote() {
  const t = Date.now();
  const n = { id: uid(), title: "", text: "", color: null, catId: state.view === "cat" ? state.catId : null,
              pinned: false, fav: false, freq: settings.freqDefault || "none", remind: false, ftime: null, fdays: [], fmdates: [], deadline: null,
              notify: settings.defaultNotify || "msg", rev: 0, timer: { running: false, startedAt: null, elapsed: 0, added: false },
              done: false, doneAt: null, created: t, updated: t, deleted: false };
  /* 先合并磁盘上的最新内容，避免用旧快照覆盖其它窗口刚写入的备忘 */
  try {
    const latest = await Bridge.load();
    if (latest && Array.isArray(latest.notes)) {
      const have = new Set(notes.map(x => x.id));
      latest.notes.forEach(x => { if (!have.has(x.id)) notes.push(x); });
      if (Array.isArray(latest.cats)) cats = latest.cats;
    }
  } catch {}
  notes.unshift(n);
  if (state.view === "fav" || state.view === "trash" || state.view === "freq") state.view = "all";
  state.activeId = n.id; state.search = ""; $("#searchInput").value = "";
  persist(true); renderAll(); $("#edTitle").focus();
  toast("已新建备忘，输入标题即可开始记录");
}
$("#btnNew").onclick = newNote;
document.body.addEventListener("click", e => { if (e.target.closest(".js-new")) newNote(); });

/* ── 列表 / 回收站 / 完成 ── */
$("#noteList").addEventListener("click", e => {
  const d = e.target.closest("[data-done]");
  if (d) { toggleDone(d.dataset.done); return; }
  /* 列表里的计时控件：开始 / 暂停（继续）/ 结束 / 进入悬浮窗 */
  const tb = e.target.closest("[data-timer]");
  if (tb) {
    e.stopPropagation();
    const id = tb.dataset.timer;
    if (tb.dataset.act === "menu") {
      const n = noteById(id); if (!n) return;
      QW.openMenu(tb, [
        { key: "stop", label: "结束计时并确认完成", run: () => QW.timerAction("stop", id, { getNotes: () => notes, save: () => persist(true), origin: "main", render: () => renderAll() }) },
        { key: "float", label: "打开计时悬浮窗", run: () => QW.timerAction("float", id, { getNotes: () => notes, save: () => persist(true), setCtx: (nn, o) => setTimerCtx(nn, o), origin: "main", render: () => renderAll() }) }
      ]);
      return;
    }
    QW.timerAction(tb.dataset.act, id, {
      getNotes: () => notes,
      save: () => persist(true),
      setCtx: (nn, o) => setTimerCtx(nn, o),
      origin: "main",
      render: () => renderAll()
    });
    return;
  }
  const r = e.target.closest("[data-restore]"), p = e.target.closest("[data-purge]");
  if (r) { const n = noteById(r.dataset.restore); if (n) { n.deleted = false; n.deletedAt = null; QW.touchNote(n); } persist(true); renderAll(); toast("已恢复"); return; }
  if (p) {
    openModal("彻底删除", `<p style="font-size:13px;color:var(--ink-2)">这条备忘将从本机<b>永久删除，无法找回</b>。</p>`, "彻底删除", () => {
      notes = notes.filter(x => x.id !== p.dataset.purge);
      if (state.activeId === p.dataset.purge) state.activeId = null;
      persist(); renderAll(); toast("已彻底删除");
    });
    return;
  }
  const li = e.target.closest(".note-item"); if (!li) return;
  /* 切走前先记下当前备忘的正文滚动位置 */
  if (state.activeId && state.activeId !== li.dataset.id) rememberScroll(state.activeId, $("#edBody").scrollTop);
  state.activeId = li.dataset.id; renderList(); renderEditor();
});
/* 列表备忘右键菜单：置顶 / 收藏 / 完成 / 回收站 */
$("#noteList").addEventListener("contextmenu", e => {
  const li = e.target.closest("li[data-id]"); if (!li) return;
  e.preventDefault();
  const n = noteById(li.dataset.id); if (!n) return;
  const items = [
    { key: "pin", label: n.pinned ? "取消置顶" : "置顶", run: () => { n.pinned = !n.pinned; QW.touchNote(n); persist(true); renderAll(); } },
    { key: "fav", label: n.fav ? "取消收藏" : "收藏", run: () => { n.fav = !n.fav; QW.touchNote(n); persist(true); renderAll(); } }
  ];
  if (!n.deleted) items.push({ key: "done", label: isDone(n) ? "标记未完成" : "标记已完成", run: () => toggleDone(n.id) });
  items.push(n.deleted
    ? { key: "restore", label: "从回收站恢复", run: () => { n.deleted = false; n.deletedAt = null; QW.touchNote(n); persist(true); renderAll(); toast("已恢复"); } }
    : { key: "trash", label: "移到回收站", run: () => { n.deleted = true; n.deletedAt = Date.now(); QW.touchNote(n); if (state.activeId === n.id) state.activeId = null; persist(true); renderAll(); toast("已移到回收站", "", "撤销", () => { n.deleted = false; n.deletedAt = null; QW.touchNote(n); persist(true); renderAll(); }); } });
  QW.openMenu(ctxAnchor(e.clientX, e.clientY), items);
});
$("#btnRestoreAll").onclick = () => {
  const k = notes.filter(n => n.deleted).length;
  notes.forEach(n => { if (n.deleted) { n.deleted = false; n.deletedAt = null; QW.touchNote(n); } });
  persist(true); renderAll(); toast(`已恢复 ${k} 条备忘`);
};
$("#btnClearTrash").onclick = () => {
  const k = notes.filter(n => n.deleted).length;
  if (!k) { toast("回收站已经是空的"); return; }
  openModal("清空回收站", `<p style="font-size:13px;color:var(--ink-2)"><b style="color:var(--danger)">${k} 条备忘将被永久删除，此操作不可撤销。</b><br>回收站中的内容不会被备份，建议先到「数据 → 立即备份」留存。</p>`, "清空", () => {
    notes = notes.filter(n => !n.deleted); state.activeId = null; persist(true); renderAll(); toast("回收站已清空");
  });
};

/* ── 编辑器 ── */
let editT = null;
/* 长文本滚动位置记忆：按备忘 id 记住正文滚动位置，切走再回来仍停在原处 */
const scrollMem = new Map();
function scrollKey(id) { return "qingji.scroll." + id; }
function rememberScroll(id, top) {
  if (!id) return;
  scrollMem.set(id, top);
  try { localStorage.setItem(scrollKey(id), String(top)); } catch {}
}
function restoreScroll(id) {
  if (!id) return;
  let top = scrollMem.get(id);
  if (top === undefined) { try { top = parseInt(localStorage.getItem(scrollKey(id)) || "0", 10) || 0; } catch { top = 0; } }
  const el = $("#edBody");
  if (el && top) requestAnimationFrame(() => { el.scrollTop = top; });
}
let scrollT = null;
$("#edBody").addEventListener("scroll", () => {
  const id = state.activeId; if (!id) return;
  clearTimeout(scrollT);
  scrollT = setTimeout(() => rememberScroll(id, $("#edBody").scrollTop), 200);
}, { passive: true });
/* 粘贴纯文本：从网页等富文本来源粘贴时只保留文字，不带入样式 */
QW.bindPastePlain($("#edBody"));
QW.bindPastePlain($("#edTitle"));
function onEdit() {
  const n = noteById(state.activeId); if (!n) return;
  n.title = $("#edTitle").value; n.text = $("#edBody").value; n.updated = Date.now();
  n.rev = (n.rev || 0) + 1;                 /* 版本戳递增，用于并发冲突检测 */
  dirtyNotes.add(n.id);
  $("#edCount").textContent = `${countText(n.text)} 字`;
  setSaveState("typing");
  clearTimeout(editT);
  editT = setTimeout(() => {
    persist(true);
    renderSidebar(); renderList();
  }, 400);
}
$("#edTitle").addEventListener("input", onEdit);
$("#edBody").addEventListener("input", onEdit);
/* 失焦即落盘，避免关闭窗口时丢内容 */
$("#edBody").addEventListener("blur", () => { if (editT) { clearTimeout(editT); persist(true); renderSidebar(); renderList(); } });
$("#edTitle").addEventListener("blur", () => { if (editT) { clearTimeout(editT); persist(true); renderSidebar(); renderList(); } });
$("#saveRetry").onclick = () => { persist(true); toast("正在重新保存…"); };
$("#saveCopy").onclick = async () => {
  const n = noteById(state.activeId); if (!n) return;
  try {
    await navigator.clipboard.writeText((n.title ? n.title + "\n" : "") + (n.text || ""));
    toast("已复制标题与正文到剪贴板");
  } catch { toast("复制失败，请手动选择文本"); }
};
$("#btnReminder").onclick = () => openReminder(noteById(state.activeId), "remind");
$("#btnFreq").onclick = () => openReminder(noteById(state.activeId), "freq");
$("#btnPin").onclick = () => { const n = noteById(state.activeId); if (!n) return; n.pinned = !n.pinned; QW.touchNote(n); persist(true); renderAll(); toast(n.pinned ? "已置顶" : "已取消置顶"); };
$("#btnFav").onclick = () => { const n = noteById(state.activeId); if (!n) return; n.fav = !n.fav; QW.touchNote(n); persist(true); renderAll(); };
$("#btnTrash").onclick = () => {
  const n = noteById(state.activeId); if (!n) return;
  if (n.deleted) { n.deleted = false; n.deletedAt = null; QW.touchNote(n); persist(true); renderAll(); toast("已从回收站恢复"); return; }
  n.deleted = true; n.deletedAt = Date.now(); QW.touchNote(n); state.activeId = null; persist(true); renderAll();
  toast("已移到回收站", "", "撤销", () => { n.deleted = false; n.deletedAt = null; QW.touchNote(n); persist(true); renderAll(); toast("已撤销"); });
};

/* ── 设置面板（左导航 + 右内容） ── */
const SET_TABS = [["general", "通用"], ["float", "浮窗 / 钉屏"], ["data", "数据"], ["cloud", "云存储"], ["about", "关于"]];
let setTab = "general";
function settingsHtml() {
  return `<div class="settings-nav">${SET_TABS.map(([v, l]) => `<button data-stab="${v}" class="${setTab === v ? "on" : ""}">${l}</button>`).join("")}</div>
    <div class="settings-body" id="settingsBody">${setTabHtml()}</div>`;
}
function setTabHtml() {
  if (setTab === "general") {
  const TIP_RESET = "默认布局：侧栏与列表宽度都随窗口宽度自动计算。列表宽度也可直接拖拽两栏之间的分隔线调整（230–360px），拖拽结果记在本机；点「恢复默认」清除本机记录。";
  const TIP_SIDEW = "可填 190–260px；留空表示随窗口宽度自动计算。";
  const TIP_LISTW = "可填 230–360px；留空表示随窗口自动。也可直接拖拽两栏之间的分隔线调整。";
  const TIP_DENSITY = "标准：标题 + 一行正文摘要 + 一条关键状态。紧凑：只显示标题与必要状态。";
  const numStyle = "width:78px;font-size:13px;padding:5px 8px;border:1px solid var(--line);border-radius:4px;background:var(--bg-app);color:var(--ink)";
  return `
  <p class="set-note" style="margin-bottom:10px">本页所有设置<b>即时生效</b>，无需保存；改动会立即写入本机配置文件。</p>
  <div class="set-row"><span>主题</span>
    <select id="setTheme"><option value="auto" ${settings.theme === "auto" ? "selected" : ""}>跟随系统</option>
      <option value="light" ${settings.theme === "light" ? "selected" : ""}>浅色</option>
      <option value="dark" ${settings.theme === "dark" ? "selected" : ""}>深色</option></select></div>
  <div class="set-row"><span>界面缩放</span>
    <span class="zoom-step"><button id="zoomMinus" type="button" aria-label="缩小">−</button><b class="mono" id="setZoomV"></b><button id="zoomPlus" type="button" aria-label="放大">＋</button></span></div>
  <div class="set-row"><span>恢复默认布局<span class="set-q" data-tip="${esc(TIP_RESET)}" tabindex="0" aria-label="默认布局说明">?</span></span>
    <button class="btn-mini" id="btnResetLayout">恢复默认</button></div>
  <div class="set-row"><span>侧栏宽度<span class="set-q" data-tip="${esc(TIP_SIDEW)}" tabindex="0" aria-label="侧栏宽度说明">?</span></span>
    <span class="set-range"><input id="setSideW" type="number" min="190" max="260" step="2" placeholder="自动" style="${numStyle}" value="${settings.sideW ?? ""}"><b class="mono">px</b></span></div>
  <div class="set-row"><span>列表宽度<span class="set-q" data-tip="${esc(TIP_LISTW)}" tabindex="0" aria-label="列表宽度说明">?</span></span>
    <span class="set-range"><input id="setListW" type="number" min="230" max="360" step="2" placeholder="自动" style="${numStyle}" value="${settings.listW ?? ""}"><b class="mono">px</b></span></div>
  <div class="set-row"><span>主界面「关闭」按钮的行为</span>
    <select id="setClose"><option value="tray" ${settings.closeToTray ? "selected" : ""}>关闭到托盘</option>
      <option value="quit" ${!settings.closeToTray ? "selected" : ""}>直接退出程序</option></select></div>
  <div class="set-row"><span>开机自动启动</span>
    <span class="set-value" id="valAuto">—</span>
    <label class="switch"><input type="checkbox" id="setAuto"><i></i></label></div>
  <div class="set-row"><span>新建备忘默认频次</span>
    <select id="setFreq">${FREQ_OPTS.map(([v, l]) => `<option value="${v}" ${settings.freqDefault === v ? "selected" : ""}>${l}</option>`).join("")}</select></div>
  <div class="set-row"><span>默认提醒方式</span>
    <select id="setNotify">${QW.NOTIFY_MODES.map(([v, l]) => `<option value="${v}" ${(settings.defaultNotify || "msg") === v ? "selected" : ""}>${l}</option>`).join("")}</select></div>
  <div class="set-row"><span>侧栏默认收起</span>
    <span class="set-value" id="valSide">—</span>
    <label class="switch"><input type="checkbox" id="setSide" ${settings.sidebarCollapsed ? "checked" : ""}><i></i></label></div>
  <div class="set-row"><span>显示班次倒计时</span>
    <span class="set-value" id="valClock">—</span>
    <label class="switch"><input type="checkbox" id="setClock" ${settings.workClock && settings.workClock.enabled ? "checked" : ""}><i></i></label></div>
  <div class="set-row"><span>列表显示方式<span class="set-q" data-tip="${esc(TIP_DENSITY)}" tabindex="0" aria-label="显示方式说明">?</span></span>
    <select id="setDensity"><option value="standard" ${(settings.listDensity || "standard") === "standard" ? "selected" : ""}>标准</option>
      <option value="compact" ${settings.listDensity === "compact" ? "selected" : ""}>紧凑</option></select></div>`;
  }
  if (setTab === "float") return `
  <div class="set-row"><span>允许使用悬浮窗</span>
    <span class="set-value" id="valDock">—</span>
    <label class="switch"><input type="checkbox" id="setDock" ${settings.dockEnabled ? "checked" : ""}><i></i></label></div>
  <div class="set-row"><span>仅在桌面时显示悬浮窗<span class="set-q" data-tip="打开其他窗口时自动隐藏，回到桌面自动恢复" tabindex="0" aria-label="悬浮窗显示说明">?</span></span>
    <span class="set-value" id="valOnlyDesk">—</span>
    <label class="switch"><input type="checkbox" id="setOnlyDesk" ${settings.floatOnlyDesktop ? "checked" : ""}><i></i></label></div>
  <div class="set-row"><span>悬浮窗所在屏幕<span class="set-q" data-tip="多显示器时，悬浮窗可跟随鼠标所在屏幕或固定在主屏；支持负坐标副屏与混合 DPI" tabindex="0" aria-label="屏幕选择说明">?</span></span>
    <select id="setPanelMonitor"><option value="cursor" ${(settings.panelMonitor || "cursor") === "cursor" ? "selected" : ""}>跟随鼠标所在屏幕</option>
      <option value="primary" ${settings.panelMonitor === "primary" ? "selected" : ""}>固定在主屏</option></select></div>
  <div class="set-row"><span>钉屏便签显示方式<span class="set-q" data-tip="「仅桌面显示」：切到其它应用时自动隐藏，回到桌面恢复；「始终显示」：一直留在桌面上并置顶" tabindex="0" aria-label="钉屏显示说明">?</span></span>
    <select id="setStickDisplay"><option value="desktop" ${(settings.stick.displayMode || "desktop") === "desktop" ? "selected" : ""}>仅桌面显示</option>
      <option value="always" ${settings.stick.displayMode === "always" ? "selected" : ""}>始终显示</option></select></div>
  <div class="set-row"><span>找不到钉屏便签？<span class="set-q" data-tip="随时点右下角托盘图标 → 「显示钉屏便签」即可恢复；也可以在这里直接唤出" tabindex="0" aria-label="钉屏找回说明">?</span></span>
    <button class="btn-mini" id="btnShowStick">立即显示</button></div>`;
  if (setTab === "data") return `
  <div class="set-sec">数据文件</div>
  <div class="set-path"><input id="dataPath" readonly value="加载中…"><button class="btn-mini" id="btnOpenData"><i class="ic ic-folder"></i> 打开文件夹</button></div>
  <p class="set-note" style="margin-top:8px">上次备份：<b>${settings.lastBackup ? esc(fmtTime(settings.lastBackup)) + "（" + new Date(settings.lastBackup).toLocaleTimeString("zh-CN", { hour12: false }) + "）" : "从未备份"}</b></p>
  <div class="set-actions">
    <button class="btn-mini" id="btnRestoreBackup"><i class="ic ic-import"></i> 读取备份<span class="set-q" data-tip="选文件夹 → 列出该文件夹里的历史备份 → 选一份恢复，会覆盖当前内容" tabindex="0" aria-label="读取备份说明">?</span></button>
    <button class="btn-mini" id="btnBackupNow"><i class="ic ic-backup"></i> 立即备份<span class="set-q" data-tip="把备忘数据与配置各存一份带时间戳的 JSON，存到你选的文件夹" tabindex="0" aria-label="立即备份说明">?</span></button>
    <button class="btn-mini" id="btnExport2"><i class="ic ic-export"></i> 导出数据<span class="set-q" data-tip="只导出备忘内容为 JSON，用于跨设备迁移" tabindex="0" aria-label="导出数据说明">?</span></button>
  </div>`;
  if (setTab === "cloud") {
  const cloudOn = !!cloudCfg.enabled;
  const secretTip = "登录 QQ 邮箱网页版开启 IMAP 并生成「授权码」（设置→账号与安全→安全设置→POP3/IMAP/SMTP/Exchange/CardDAV→服务生成授权码）";
  return `
  <div class="set-row"><span>启用云存储<small>用你的 QQ 邮箱当云盘，数据只存在你的邮箱里</small></span>
    <span class="set-value" id="valCloud">—</span>
    <label class="switch"><input type="checkbox" id="setCloudOn" ${cloudOn ? "checked" : ""}><i></i></label></div>
  <div id="cloudFields" ${cloudOn ? "" : "hidden"}>
  <div class="set-row"><span>QQ 邮箱地址<small>目前仅支持QQ邮箱</small></span>
    <input id="cloudEmail" type="email" placeholder="" style="width:200px;font-size:13px;padding:5px 8px;border:1px solid var(--line);border-radius:4px;background:var(--bg-app);color:var(--ink)" value="${esc(cloudCfg.email || "")}"></div>
  <div class="set-row"><span>授权码<span class="cloud-q" data-tip="${esc(secretTip)}" tabindex="0" aria-label="授权码获取说明">?</span><small>16 位字母${cloudCfg.hasSecret ? "；已保存" : ""}</small></span>
    <input id="cloudSecret" type="password" placeholder="\x22 style="width:200px;font-size:13px;padding:5px 8px;border:1px solid var(--line);border-radius:4px;background:var(--bg-app);color:var(--ink)"></div>
  <div class="set-row"><span>同步频次<span class="cloud-q" data-tip="打开/关闭软件时同步：把新数据端同步到旧数据端，两端一致则不触发同步" tabindex="0" aria-label="同步频次说明">?</span></span>
    <select id="cloudInterval">${[[0, "不自动"], [1001, "打开软件时同步"], [1002, "关闭软件时同步"], [15, "每 15 分钟"], [60, "每 1 小时"], [360, "每 6 小时"], [1440, "每 24 小时"]].map(([v, l]) => `<option value="${v}" ${(cloudCfg.intervalMin || 0) === v ? "selected" : ""}>${l}</option>`).join("")}</select></div>
  <div class="set-actions">
    <button class="btn-mini" id="btnCloudTest">测试连接</button>
    <button class="btn-mini" id="btnCloudSave">保存配置</button>
    <button class="btn-mini" id="btnCloudSync">立即同步</button>
  </div>
  <p class="set-note" id="cloudStatus" style="margin-top:8px">${cloudStatusText(cloudCfg)}</p>
  <div class="set-actions">
    <button class="btn-mini" id="btnCloudUp" title="忽略时间戳，把本地数据强制上传覆盖云端">本地上传云端</button>
    <button class="btn-mini" id="btnCloudDown" title="忽略时间戳，把云端数据强制恢复到本地（会覆盖本地）">云端恢复到本地</button>
  </div>
  </div>
  `;
  }
  return `
  <div class="set-about">
    <p><b>轻记 QingJi</b> · 低占用 Windows 桌面备忘录 · v<span class="mono" id="verNow">—</span></p>
    <p>快捷键：Ctrl+N 新建 · Ctrl+F 搜索 · Ctrl+B 收起侧栏 · Ctrl+Q 设置</p>
    <p>钉屏与悬浮窗互斥，启用任一自动收起主界面；钉屏默认贴桌面、触碰显形。</p>
    <p>数据保存在本机 <b class="mono">%APPDATA%\\com.qingji.desktop\\qingji.json</b>。</p>

    <div class="upd-card">
      <div class="upd-head">
        <div class="upd-titles">
          <div class="upd-title">检查更新</div>
          <div class="upd-sub" id="updStatus">从 GitHub Releases 获取新版本</div>
        </div>
        <button class="btn-mini" id="btnUpdCheck" type="button">检测更新</button>
      </div>
      <div class="upd-body" id="updBody" hidden></div>
      <div class="upd-bar" id="updBar" hidden><i id="updBarFill"></i><span class="upd-bartext" id="updBarText"></span></div>
      <div class="upd-actions" id="updActions" hidden>
        <button class="btn-mini upd-primary" id="btnUpdGo" type="button">下载更新</button>
        <button class="btn-mini" id="btnUpdPage" type="button">打开发布页</button>
      </div>
      <div class="upd-note" id="updNote" hidden></div>
    </div>
  </div>`;
}
/* ── 在线更新（GitHub Releases）── */
const upd = { info: null, file: null, phase: "idle" };   // phase: idle | downloading | downloaded
const MB = 1048576;
function updSet(msg) { const s = $("#updStatus"); if (s) s.textContent = msg; }
function updShow(el, on) { if (el) el.hidden = !on; }

async function doUpdCheck() {
  const btn = $("#btnUpdCheck");
  if (btn) btn.disabled = true;
  upd.file = null; upd.phase = "idle";
  updSet("正在检查…");
  const body = $("#updBody"), bar = $("#updBar"), act = $("#updActions"), note = $("#updNote");
  updShow(bar, false); updShow(note, false);
  try {
    const r = await Bridge.updateCheck();
    upd.info = r;
    updShow(body, true);
    if (!r.available) {
      updSet(`已是最新版本 v${r.current}`);
      body.className = "upd-body ok";
      body.textContent = `当前 v${r.current} 已是最新（最新标签 ${r.latest}）。`;
      updShow(act, false);
      return;
    }
    updSet(`发现新版本 ${r.latest}（当前 v${r.current}）`);
    body.className = "upd-body";
    body.innerHTML =
      `<div class="upd-row"><span>新版本</span><b>${esc(r.latest)}</b></div>` +
      `<div class="upd-row"><span>下载文件</span><b class="mono">${r.assetName ? esc(r.assetName) : "未找到"}</b></div>` +
      `<div class="upd-row"><span>体积</span><b>${(r.assetSize / MB).toFixed(1)} MB</b></div>` +
      `<div class="upd-row"><span>下载通道</span><b>${esc(r.channels || "GitHub 直连")}</b></div>` +
      `<div class="upd-inline">${r.portable
        ? "当前为<b>便携版</b>：下载新版 QingJi.exe，覆盖自身后自动重启。"
        : "当前为<b>安装版</b>：下载新版安装程序，就地覆盖更新，备忘数据保留。"}</div>` +
      (r.notes ? `<div class="upd-changes"><div class="upd-changes-t">更新内容</div><pre>${esc(r.notes.slice(0, 1200))}</pre></div>` : "");
    const has = !!r.assetUrl;
    updShow(act, true);
    const go = $("#btnUpdGo");
    if (go) { go.disabled = !has; go.textContent = "下载更新"; }
    if (!has) {
      updShow(note, true);
      note.textContent = "该 Release 没有可下载的构建产物。请到发布页手动上传 QingJi.exe 或安装程序后再试。";
    }
  } catch (e) {
    updSet("检查失败：" + (e && e.message ? e.message : String(e)));
    updShow(body, true); body.className = "upd-body err";
    body.textContent = "无法获取版本信息，请检查网络后重试。";
    updShow(act, false);
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function doUpdGo() {
  const r = upd.info;
  if (!r || !r.assetUrl) return;
  const go = $("#btnUpdGo"), note = $("#updNote");

  /* 已下载 → 执行安装（会退出并重启） */
  if (upd.phase === "downloaded") {
    try {
      updSet("正在更新，轻记即将重启…");
      await Bridge.updateApply(upd.file, !!r.portable);
    } catch (e) {
      updSet("启动安装程序失败：" + (e && e.message ? e.message : String(e)));
    }
    return;
  }

  if (upd.phase === "downloading") return;
  upd.phase = "downloading";
  if (go) { go.disabled = true; go.textContent = "下载中…"; }
  updShow(note, false); updShow($("#updBar"), true);
  updSet("正在下载（优先 CDN 加速，失败自动换源）…");
  try {
    const res = await Bridge.updateDownload(
      r.assetUrl, r.assetName || "qingji-update.exe",
      (r.urls && r.urls.length) ? r.urls : null, r.sumsUrl || null
    );
    upd.file = res.path; upd.phase = "downloaded";
    updSet(`下载完成（${res.source || "下载源"}）`);
    if (go) { go.disabled = false; go.textContent = "立即安装并重启"; }
    updShow(note, true);
    note.textContent = (res.verified ? "已通过 SHA-256 校验，" : (res.note || "未做哈希校验，"))
      + "点击「立即安装并重启」完成更新：轻记会退出并自动重启到新版本，备忘数据不受影响。";
  } catch (e) {
    upd.phase = "idle";
    updSet("下载失败：" + (e && e.message ? e.message : String(e)));
    updShow($("#updBar"), false);
    if (go) { go.disabled = false; go.textContent = "重试下载"; }
  }
}

/* 进度事件：整进程只注册一次 */
let updProgressBound = false;
function bindUpdProgress() {
  if (updProgressBound || !window.Bridge || !Bridge.onUpdateProgress) return;
  updProgressBound = true;
  Bridge.onUpdateProgress(p => {
    const bar = $("#updBar"), fill = $("#updBarFill"), txt = $("#updBarText");
    if (!bar || !fill) return;
    updShow(bar, true);
    const pct = p.total > 0 ? Math.min(100, Math.round(p.done * 100 / p.total)) : 0;
    fill.style.width = pct + "%";
    if (txt) txt.textContent = p.total > 0
      ? `${pct}% · ${(p.done / MB).toFixed(1)} / ${(p.total / MB).toFixed(1)} MB`
      : `已下载 ${(p.done / MB).toFixed(1)} MB`;
  });
}

/* ── 云存储（QQ 邮箱）── */
let cloudCfg = { enabled: false, email: "", hasSecret: false, folder: "轻记云存储", intervalMin: 0, lastSync: 0, lastStatus: "" };
let cloudBusy = false;
async function cloudReloadCfg() {
  try { const c = await Bridge.cloudConfig(); if (c) cloudCfg = c; } catch {}
  return cloudCfg;
}
/* 同步时间：当天只显示 HH:mm，非当天显示 MM-dd HH:mm（不再重复展示两次时间） */
function cloudWhen(ts) {
  if (!ts) return "从未同步";
  const d = new Date(ts), p = n => String(n).padStart(2, "0");
  const hm = `${p(d.getHours())}:${p(d.getMinutes())}`;
  const now = new Date();
  const sameDay = d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
  return sameDay ? hm : `${p(d.getMonth() + 1)}-${p(d.getDate())} ${hm}`;
}
function cloudStatusText(c) {
  const when = esc(cloudWhen(c.lastSync));
  return `上次同步：<b>${when}</b>${c.lastStatus ? " · " + esc(c.lastStatus) : ""}`;
}
function cloudSyncing(msg) { const el = $("#cloudStatus"); if (el) el.innerHTML = `<b>${esc(msg || "同步中…")}</b>`; }

/* 执行一次同步；dir: null 自动 / "upload" / "download"。返回是否成功 */
async function cloudDoSync(dir, quiet) {
  if (cloudBusy) return false;
  cloudBusy = true;
  if (!quiet) cloudSyncing("正在连接邮箱并同步…");
  try {
    const r = JSON.parse(await Bridge.cloudSync(dir));
    if (!quiet) {
      toast(r.message || "同步完成", "", "查看", () => { setTab = "cloud"; openSettings(); });
    }
    await cloudReloadCfg();
    const el = $("#cloudStatus");
    if (el) el.innerHTML = cloudStatusText(cloudCfg);
    /* 云端恢复到本地：立即刷新界面，不等手动触发 */
    if (r.action === "downloaded") {
      dirtyNotes.clear();
      reloadFromDiskNow();
      renderAll();
    }
    return true;
  } catch (err) {
    const m = String((err && err.message) || err);
    if (!quiet) {
      toast("同步失败：" + m.slice(0, 120), "err");
      const el = $("#cloudStatus");
      if (el) el.innerHTML = `<b style="color:var(--danger,#b2563a)">同步失败</b>：${esc(m.slice(0, 160))}`;
    } else {
      /* 后台静默失败：只记录状态，不打扰 */
      Bridge.appendLog("cloud auto-sync failed: " + m.slice(0, 160)).catch(() => {});
    }
    return false;
  } finally { cloudBusy = false; }
}

/* 保存当前输入框里的配置；返回是否成功 */
async function cloudSaveInputs() {
  const email = ($("#cloudEmail") ? $("#cloudEmail").value : cloudCfg.email || "").trim();
  const secret = $("#cloudSecret") ? $("#cloudSecret").value.trim() : "";
  const folder = ($("#cloudFolder") ? $("#cloudFolder").value : "").trim();
  if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) { toast("邮箱地址格式不对", "err"); return false; }
  if (email && !email.toLowerCase().endsWith("@qq.com") && !confirm("非 QQ 邮箱地址将连接 imap.qq.com，可能无法登录。仍要保存吗？")) return false;
  if (!cloudCfg.hasSecret && !secret) { toast("请填写授权码（登录 QQ 邮箱网页版：设置→账号与安全→安全设置→POP3/IMAP/SMTP 服务，生成授权码）", "err"); return false; }
  try {
    const r = JSON.parse(await Bridge.cloudConfigSave({
      enabled: cloudCfg.enabled, email, secret: secret || null,
      folder: folder || null, intervalMin: cloudCfg.intervalMin
    }));
    cloudCfg = r; cloudCfg.hasSecret = r.hasSecret;
    toast("云存储配置已保存");
    const el = $("#cloudStatus"); if (el) el.innerHTML = cloudStatusText(cloudCfg);
    return true;
  } catch (err) { toast("保存失败：" + ((err && err.message) || err), "err"); return false; }
}

function bindCloudTab() {
  const on = (sel, ev, fn) => { const el = $(sel); if (el) el.addEventListener(ev, fn); };
  const st = $("#cloudStatus"); if (st) st.innerHTML = cloudStatusText(cloudCfg);
  /* 授权码问号提示：浮层挂 body 顶层（position:fixed），悬停或点击显示，不被弹窗/导航裁剪 */
  const q = $(".cloud-q");
  if (q) {
    let tip = null;
    const hide = () => { if (tip) { tip.remove(); tip = null; } q.classList.remove("on"); };
    const show = () => {
      if (tip) return;
      tip = document.createElement("div");
      tip.className = "cloud-tip";
      tip.textContent = q.getAttribute("data-tip") || "";
      document.body.appendChild(tip);
      const r = q.getBoundingClientRect();
      const tw = tip.offsetWidth, th = tip.offsetHeight;
      let x = Math.min(Math.max(8, r.left + r.width / 2 - tw / 2), innerWidth - tw - 8);
      let y = r.bottom + 8;
      if (y + th > innerHeight - 8) y = r.top - th - 8; /* 下方放不下则翻到上方 */
      tip.style.left = Math.max(8, x) + "px";
      tip.style.top = Math.max(8, y) + "px";
      q.classList.add("on");
    };
    q.addEventListener("mouseenter", show);
    q.addEventListener("mouseleave", hide);
    q.addEventListener("focus", show);
    q.addEventListener("blur", hide);
    q.addEventListener("click", e => { e.stopPropagation(); tip ? hide() : show(); });
    /* 点空白处或滚动时收起 */
    document.addEventListener("click", hide);
  }
  const sw = $("#setCloudOn"); if (sw) sw.checked = !!cloudCfg.enabled;
  on("#setCloudOn", "change", async e => {
    cloudCfg.enabled = e.target.checked;
    $("#valCloud").textContent = cloudCfg.enabled ? "已开启" : "已关闭";
    /* 关闭状态不显示邮箱授权码等后续设置内容；开启=展开配置，点「保存配置」生效 */
    const fields = $("#cloudFields"); if (fields) fields.hidden = !cloudCfg.enabled;
    if (!cloudCfg.enabled) {
      /* 关闭：无校验直接落盘（此时不需要邮箱授权码） */
      try { await Bridge.cloudConfigSave({ enabled: false }); await cloudReloadCfg(); } catch {}
      toast("云存储已关闭");
    }
  });
  on("#btnCloudTest", "click", async () => {
    if (!(await cloudSaveInputs())) return;
    cloudSyncing("正在连接 imap.qq.com 测试…");
    try {
      const r = JSON.parse(await Bridge.cloudTest());
      toast("连接成功，邮箱可用");
      const el = $("#cloudStatus");
      if (el) el.innerHTML = `<b>连接成功</b> · 云端文件夹「${esc(r.folder)}」${(r.folders || []).includes(r.folder) ? "已存在" : "（首次同步时自动创建）"}`;
    } catch (err) {
      const m = String((err && err.message) || err);
      const el = $("#cloudStatus");
      if (el) el.innerHTML = `<b style="color:var(--danger,#b2563a)">连接失败</b>：${esc(m.slice(0, 200))}`;
      toast("连接失败：" + m.slice(0, 100), "err");
    }
  });
  on("#btnCloudSave", "click", () => cloudSaveInputs());
  on("#btnCloudSync", "click", () => cloudDoSync(null));
  on("#btnCloudUp", "click", async () => {
    if (!confirm("把本地数据强制上传并覆盖云端？（云端旧数据将被替换）")) return;
    cloudDoSync("upload");
  });
  on("#btnCloudDown", "click", async () => {
    if (!confirm("把云端数据恢复到本地？本地现有数据将被云端覆盖！")) return;
    cloudDoSync("download");
  });
  const iv = $("#cloudInterval");
  if (iv) iv.value = String(cloudCfg.intervalMin || 0);
  on("#cloudInterval", "change", async e => {
    cloudCfg.intervalMin = +e.target.value;
    await cloudSaveInputs();
    toast(+e.target.value > 0 ? `同步频次已更新（${e.target.selectedOptions[0].textContent}）` : "自动同步已关闭");
  });
}

/* 自动同步：每 60 秒看一眼 cloud_status，due 就同步一次（静默） */
async function cloudAutoTick() {
  try {
    const s = await Bridge.cloudStatus();
    if (s && s.due) await cloudDoSync(null, true);
  } catch {}
}

function bindSettings() {
  $$("#modalBody .settings-nav button").forEach(b => b.onclick = () => {
    setTab = b.dataset.stab;
    $("#settingsBody").innerHTML = setTabHtml();
    $$("#modalBody .settings-nav button").forEach(x => x.classList.toggle("on", x.dataset.stab === setTab));
    bindTab();
  });
  bindTab();
}
/* 开关旁的文字状态（不只用颜色表达） */
function syncSetValues() {
  const set = (id, on) => { const el = $(id); if (el) el.textContent = on ? "已开启" : "已关闭"; };
  set("#valAuto", $("#setAuto") ? $("#setAuto").checked : false);
  set("#valSide", $("#setSide") ? $("#setSide").checked : false);
  set("#valClock", $("#setClock") ? $("#setClock").checked : false);
  set("#valDock", $("#setDock") ? $("#setDock").checked : false);
  set("#valOnlyDesk", $("#setOnlyDesk") ? $("#setOnlyDesk").checked : false);
  set("#valCloud", $("#setCloudOn") ? ($("#setCloudOn").checked || !!cloudCfg.enabled) : false);
}
/* 通用「?」提示：浮层挂 body 顶层，悬停/聚焦/点击显示，不被弹窗或导航裁剪 */
function bindTips() {
  $$(".cloud-q, .set-q").forEach(q => {
    if (q.dataset.tipBound) return;
    q.dataset.tipBound = "1";
    let tip = null;
    const hide = () => { if (tip) { tip.remove(); tip = null; } q.classList.remove("on"); };
    const show = () => {
      if (tip) return;
      tip = document.createElement("div");
      tip.className = "cloud-tip";
      tip.textContent = q.getAttribute("data-tip") || "";
      document.body.appendChild(tip);
      const r = q.getBoundingClientRect();
      const tw = tip.offsetWidth, th = tip.offsetHeight;
      let x = Math.min(Math.max(8, r.left + r.width / 2 - tw / 2), innerWidth - tw - 8);
      let y = r.bottom + 8;
      if (y + th > innerHeight - 8) y = r.top - th - 8;
      tip.style.left = Math.max(8, x) + "px";
      tip.style.top = Math.max(8, y) + "px";
      q.classList.add("on");
    };
    q.addEventListener("mouseenter", show);
    q.addEventListener("mouseleave", hide);
    q.addEventListener("focus", show);
    q.addEventListener("blur", hide);
    q.addEventListener("click", e => { e.stopPropagation(); tip ? hide() : show(); });
    document.addEventListener("click", hide);
  });
}

function bindTab() {
  bindTips();
  const on = (sel, ev, fn) => { const el = $(sel); if (el) el.addEventListener(ev, fn); };  on("#setTheme", "change", e => { settings.theme = e.target.value; persistSettings(true); applySettings(); });
  const zoomSet = v => {
    settings.uiScale = Math.max(90, Math.min(130, v));
    const b = $("#setZoomV"); if (b) b.textContent = settings.uiScale + "%";
    const mn = $("#zoomMinus"), mp = $("#zoomPlus");
    if (mn) mn.disabled = settings.uiScale <= 90;
    if (mp) mp.disabled = settings.uiScale >= 130;
    applySettings(); persistSettings(true);
  };
  on("#zoomMinus", "click", () => zoomSet((settings.uiScale || 100) - 5));
  on("#zoomPlus", "click", () => zoomSet((settings.uiScale || 100) + 5));
  on("#setClose", "change", e => { settings.closeToTray = e.target.value === "tray"; persistSettings(true); syncCloseHint(); });
  on("#setFreq", "change", e => { settings.freqDefault = e.target.value; persistSettings(true); });
  on("#setNotify", "change", e => { settings.defaultNotify = e.target.value; persistSettings(true); });
  on("#setPanelMonitor", "change", e => { settings.panelMonitor = e.target.value; persistSettings(true); toast("悬浮窗位置策略已更新"); });
  on("#setDensity", "change", e => { settings.listDensity = e.target.value; persistSettings(true); renderList(); toast(e.target.value === "compact" ? "列表已切换为紧凑模式" : "列表已切换为标准模式"); });
  on("#setStickDisplay", "change", e => {
    settings.stick.displayMode = e.target.value;
    persistSettings(true);
    toast(e.target.value === "always" ? "钉屏便签：始终显示并置顶" : "钉屏便签：仅在桌面时显示");
  });
  on("#btnShowStick", "click", () => {
    settings.activeMode = "stick";
    persistSettings(true);
    Bridge.applyMode("stick");
    toast("已唤出钉屏便签；若看不到，右键托盘图标选「显示钉屏便签」");
  });
  on("#btnResetLayout", "click", () => {
    settings.listW = null; settings.sideW = null;
    applySettings(); persistSettings(true);
    const a = $("#setListW"), b = $("#setSideW");
    if (a) a.value = ""; if (b) b.value = "";
    toast("已恢复默认布局");
  });
  const setWidth = (sel, key, min, max) => on(sel, "change", e => {
    const v = e.target.value.trim();
    if (v === "") { settings[key] = null; }
    else {
      const n = Math.max(min, Math.min(max, parseInt(v, 10) || min));
      settings[key] = n; e.target.value = n;
    }
    applySettings(); persistSettings(true);
  });
  setWidth("#setSideW", "sideW", 190, 260);
  setWidth("#setListW", "listW", 230, 360);
  on("#setSide", "change", e => { settings.sidebarCollapsed = e.target.checked; applySidebar(); persistSettings(true); syncSetValues(); });
  on("#setClock", "change", e => {
    settings.workClock = Object.assign({ enabled: false, on: "09:00", off: "18:00" }, settings.workClock);
    settings.workClock.enabled = e.target.checked;
    persistSettings(true); syncSetValues();
    toast(settings.workClock.enabled ? "已开启班次倒计时" : "已关闭班次倒计时");
  });
  on("#setDock", "change", e => { settings.dockEnabled = e.target.checked; if (!e.target.checked && getMode() === "dock") setMode("none"); persistSettings(true); syncSetValues(); });
  on("#setOnlyDesk", "change", e => { settings.floatOnlyDesktop = e.target.checked; persistSettings(true); syncSetValues(); });
  on("#setAuto", "change", async e => {
    try {
      const A = window.__TAURI__ && window.__TAURI__.autostart;
      if (!A) return toast("当前环境不支持自启设置");
      e.target.checked ? await A.enable() : await A.disable();
      syncSetValues();
      toast(e.target.checked ? "已开启开机自启" : "已关闭开机自启");
    } catch (err) { toast("自启设置失败：" + (err && err.message || err)); }
  });
  (async () => {
    try { const A = window.__TAURI__ && window.__TAURI__.autostart; if (A && $("#setAuto")) $("#setAuto").checked = await A.isEnabled(); } catch {}
    const z = $("#setZoomV"); if (z) z.textContent = (settings.uiScale || 100) + "%";
    syncSetValues();
  })();
  const dp = $("#dataPath");
  if (dp) {
    Bridge.dataDir().then(p => { dp.value = p || "（未知）"; });
    on("#btnOpenData", "click", async () => { const p = await Bridge.dataDir(); if (p) Bridge.openFolder(p).catch(() => toast("无法打开文件夹")); });
    /* 点按钮里的「?」只看说明，不触发按钮动作 */
    const noTip = fn => e => { if (e.target.closest(".set-q")) return; fn(); };
    on("#btnRestoreBackup", "click", noTip(() => runRestore()));
    on("#btnBackupNow", "click", noTip(() => runBackup("backup")));
    on("#btnExport2", "click", noTip(() => runBackup("export")));
  }
  if (setTab === "cloud") bindCloudTab();
  if (setTab === "about") {
    const vn = $("#verNow");
    if (vn && Bridge.appVersion) {
      Promise.resolve(Bridge.appVersion()).then(v => { if (v) vn.textContent = v; }).catch(() => { vn.textContent = "—"; });
    }
    bindUpdProgress();
    on("#btnUpdCheck", "click", () => doUpdCheck());
    on("#btnUpdGo", "click", () => doUpdGo());
    on("#btnUpdPage", "click", () => {
      const r = upd.info;
      Bridge.openUrl((r && r.page) || "https://github.com/maples66/qingji-desktop/releases");
    });
  }
}
function hasTauriDialog() { return !!(window.__TAURI__ && window.__TAURI__.dialog && window.__TAURI__.dialog.open); }
function openSettings() {
  setTab = "general";
  openModal("设置", settingsHtml(), null, null, { settings: true, cancelText: "完成", customBind: true, after: bindSettings });
}

/* ── 快捷键 / 帮助 / 导入导出 ── */
function openHelp() { openModal("快捷键与提示", `<div class="help-kbd">
  <b>Ctrl+N</b> 新建备忘　<b>Ctrl+F</b> 搜索备忘　<b>Ctrl+Q</b> 设置　<b>Ctrl+B</b> 收起侧栏<br>
  列表内：<b>↑ ↓</b> 切换备忘　<b>Enter</b> 打开编辑　<b>Space</b> 标记完成　<b>Esc</b> 清空搜索 / 关闭弹窗<br>
  移动窗口：按住 <b>Alt</b> 再拖动窗口空白处即可移动（窄窗口时标题栏不好抓时的备用方式）<br>
  编辑区：<b>Ctrl+Z</b> 撤销　<b>Ctrl+Y</b> 重做　<b>Ctrl+Shift+V</b> 只粘贴纯文本<br>
  左侧方框：点击标记已完成（已完成的只在主界面末尾半透明显示）<br>
  频次与提醒：编辑区点「提醒」按钮，可设置重复规则、时间与提醒方式<br>
  计时器：编辑区点「计时器」按钮开始计时，可暂停/继续/结束<br>
   钉屏、悬浮窗互斥，启用任一都会自动收起主界面<br>
  数据文件：<b class="mono">%APPDATA%\\com.qingji.desktop\\qingji.json</b></div>`, null, null, { cancelText: "关闭" }); }
$("#btnHelp").onclick = openHelp;
$("#btnSetting").onclick = openSettings;
addEventListener("keydown", e => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "n") { e.preventDefault(); newNote(); }
  else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "f") { e.preventDefault(); $("#searchInput").focus(); $("#searchInput").select(); }
  else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "q") { e.preventDefault(); openSettings(); }
  else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "b") { e.preventDefault(); toggleSidebar(); }
  else if (e.key === "Escape" && !$("#modal").hidden) closeModal();
});
/* ── 备份 / 下载：首次询问存放位置，之后自动沿用；可在设置里手动改 ── */
/* 备份 / 导出每次都弹出路径选择（不再记忆默认目录） */
async function pickBackupDir() {
  let dir = null;
  try { dir = await Bridge.pickFolder(); } catch { dir = null; }
  if (!dir) { toast("未选择文件夹，已取消"); return null; }
  return dir;
}
function stampName(prefix) {
  const d = new Date(), p = n => String(n).padStart(2, "0");
  return `${prefix}-${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}.json`;
}
/* ── 读取备份（从备份恢复）：选文件夹 → 列出备份 → 选一份 → 恢复 ── */
const BACKUP_KIND = { data: "备忘数据", config: "用户配置", export: "导出数据（备忘）" };
async function runRestore() {
  const dir = await Bridge.pickFolder();
  if (!dir) { toast("未选择文件夹，已取消"); return; }
  let list = [];
  try { list = await Bridge.listBackups(dir); } catch (e) { toast("读取文件夹失败：" + ((e && e.message) || e), "err"); return; }
  if (!list.length) { toast("该文件夹里没有找到轻记备份"); return; }
  const rows = list.map((b, i) =>
    `<button class="bk-item" data-bk="${i}" role="menuitem">` +
    `<span class="bk-name">${esc(b.name)}</span>` +
    `<span class="bk-meta">${BACKUP_KIND[b.kind] || b.kind} · ${new Date(b.mtime).toLocaleString("zh-CN", { hour12: false })}</span></button>`).join("");
  openModal("读取备份",
    `<p class="set-note" style="margin-bottom:8px">选择要恢复的备份。<b>恢复会覆盖当前内容</b>，建议先用「备份到文件夹」保存一份现状。</p><div class="bk-list">${rows}</div>`, "关闭", null, { noAutoFocus: true });
  const body = $("#modalBody");
  if (!body) return;
  body.addEventListener("click", async e => {
    const b = e.target.closest("[data-bk]");
    if (!b) return;
    const item = list[+b.dataset.bk];
    if (!item) return;
    closeModal();
    if (!confirm(`确定用「${item.name}」恢复${BACKUP_KIND[item.kind] || ""}？当前内容会被覆盖。`)) return;
    try {
      const msg = await Bridge.restoreBackup(item.path);
      toast(msg + "，界面已刷新");
      /* 数据/配置的广播可能早于本地缓存，这里主动重读一次 */
      dirtyNotes.clear();
      await cloudlessReload();
    } catch (err) {
      toast("恢复失败：" + ((err && err.message) || err), "err");
    }
  });
}

/* 恢复后统一重读磁盘数据与配置，并刷新界面 */
async function cloudlessReload() {
  try {
    const d = window.QD.migrateData(await Bridge.load());
    notes = d.notes; cats = d.cats;
    const cfg = await Bridge.configLoad();
    if (cfg) { settings = window.QD.migrateSettings(cfg); applySettings(); refreshModeButtons(); applySidebar(); }
  } catch {}
  renderAll();
}

async function runBackup(kind) {
  const dir = await pickBackupDir();
  if (!dir) return;
  try {
    if (kind === "export") {
      persistData(true);
      const payload = JSON.stringify({ app: "qingji", version: 2, notes, cats }, null, 2);
      const path = await Bridge.exportJson(dir, stampName("轻记备份"), payload);
      toast(`已导出到 ${path}`, "", "打开文件夹", () => Bridge.openFolder(dir));
    } else {
      persistData(true); persistSettings(true);
      const path = await Bridge.exportBackup(dir);
      settings.lastBackup = Date.now(); persistSettings(true);
      toast(`已备份到 ${path}（含备忘数据与配置）`, "", "打开文件夹", () => Bridge.openFolder(path));
    }
  } catch (err) {
    toast(`${kind === "export" ? "导出" : "备份"}失败：${(err && err.message) || err}，请检查目标文件夹是否可写`);
  }
}
$("#btnExport").onclick = () => runBackup("export");
  $("#btnRestoreMain").onclick = () => runRestore();

/* ── 并发编辑冲突：另一窗口更新了同一条备忘 ── */
function showConflictDialog(list) {
  const titles = list.map(n => esc(n.title || "（无标题）")).join("、");
  openModal("内容在另一窗口被更新",
    `<p style="font-size:13px;color:var(--ink-2);line-height:1.8">「${titles}」已在另一个窗口被更新。<br>请选择保留哪一份，避免覆盖对方的改动。</p>
     <div class="demo-row" style="margin-top:12px">
       <button class="btn-mini" id="cfKeep">保留本地版本</button>
       <button class="btn-mini" id="cfTake">载入另一窗口的版本</button>
     </div>`,
    null, null, { customBind: true, cancelText: "稍后处理" });
  setTimeout(() => {
    const k = document.getElementById("cfKeep"), t = document.getElementById("cfTake");
    if (k) k.onclick = () => { closeModal(); forceSaveLocal(); toast("已保留本地版本并覆盖写入"); };
    if (t) t.onclick = async () => {
      closeModal();
      try {
        const latest = await Bridge.load();
        if (latest && Array.isArray(latest.notes)) {
          const ids = list.map(n => n.id);
          notes = notes.map(n => ids.includes(n.id) ? (latest.notes.find(x => x.id === n.id) || n) : n);
          ids.forEach(id => dirtyNotes.delete(id));
          persist(true); renderAll();
          toast("已载入另一窗口的版本");
        }
      } catch { toast("读取最新版本失败，请稍后重试"); }
    };
  }, 0);
}

/* ── 跨窗口同步 ── */
Bridge.onChange(async raw => {
  try {
    const d = JSON.parse(raw);
    if (!Array.isArray(d.notes)) return;
    /* 本地有未保存改动且对方版本更新 → 先保留本地，稍后由用户选择 */
    const conflicts = [];
    const merged = d.notes.map(n => {
      const local = noteById(n.id);
      if (local && dirtyNotes.has(n.id) && (n.rev || 0) > (local.rev || 0)) { conflicts.push(local); return local; }
      return n;
    });
    notes = merged; cats = d.cats || cats;
    renderAll();
    if (conflicts.length) showConflictDialog(conflicts);
  } catch {}
});
Bridge.onConfigChanged(cfg => {
  try {
    settings = window.QD.migrateSettings(cfg);
    applySettings(); refreshModeButtons(); applySidebar(); renderAll();
  } catch {}
});
/* 模式变化（含浮窗内 ✕ 关闭）实时同步按钮状态，避免需要点两次 */
Bridge.onModeChanged(mode => {
  settings.activeMode = mode;
  refreshModeButtons();
});
function pickPending() {
  const id = localStorage.getItem("qingji.editNote");
  if (id && noteById(id)) {
    localStorage.removeItem("qingji.editNote");
    const focusTitle = localStorage.getItem("qingji.focusTitle") === "1";
    if (focusTitle) localStorage.removeItem("qingji.focusTitle");
    state.view = "all"; state.search = ""; $("#searchInput").value = ""; state.activeId = id;
    renderAll();
    requestAnimationFrame(() => {
      if (focusTitle) { const t = $("#edTitle"); t.focus(); t.select(); }
      else $("#edBody").focus();
    });
  }
}
document.addEventListener("visibilitychange", () => {
  if (document.hidden) {
    /* 窗口即将隐藏：先把未保存的内容落盘，避免隐藏后丢字 */
    if (editT) { clearTimeout(editT); persist(true); }
    return;
  }
  pickPending(); renderAll();
  reloadFromDiskNow();
});
/* 从磁盘重新载入（窗口隐藏期间可能漏掉其它窗口的更新） */
function reloadFromDiskNow() {
  QW.reloadFromDisk({
    getNotes: () => notes,
    setNotes: v => { notes = v; },
    setCats: v => { cats = v; },
    dirty: () => dirtyNotes,
    render: () => renderAll()
  });
}
/* 计时悬浮窗结束后回到主界面：同样重新读一次磁盘，保证计时状态是最新的 */
Bridge.onWinShown(() => { reloadFromDiskNow(); });
addEventListener("focus", () => { refreshModeButtons(); });

/* ── 启动 ── */
(async function boot() {
  let d = await Bridge.load();
  let cfg = await Bridge.configLoad();
  if (!d || !Array.isArray(d.notes)) {
    const seed = seedData();
    d = { version: 2, notes: seed.notes, cats: seed.cats };
    cfg = seed.settings;
    await Bridge.save(d); await Bridge.configSave(cfg);
  } else if (!cfg) {
    /* 旧单文件迁移：把 settings 从数据文件搬到配置文件 */
    cfg = (d && d.settings) ? d.settings : {};
    await Bridge.configSave(window.QD.migrateSettings(cfg));
    await Bridge.save({ version: 2, notes: d.notes, cats: d.cats || [] });
  }
  d = window.QD.migrateData(d);
  notes = d.notes; cats = d.cats;
  settings = window.QD.migrateSettings(cfg);
  applySettings();
  refreshModeButtons();
  applySidebar();
  /* 顶部班次倒计时（可在设置里启用；点击设置上下班时间） */
  QW.mountWorkClock($("#tbClock"), {
    get: () => settings.workClock,
    save: v => { settings.workClock = Object.assign({}, settings.workClock, v); persistSettings(true); }
  });
  const first = visibleNotes()[0];
  state.activeId = first ? first.id : null;
  renderAll();
  pickPending();
  startReminderWatch();
  QW.enableAltDrag("main");
  /* 云存储：读配置 + 自动同步心跳（每 60 秒检查一次是否到期） */
  await cloudReloadCfg();
  setInterval(cloudAutoTick, 60_000);
  cloudAutoTick();
  /* 「打开软件时同步」：启动后静默把新数据端同步到旧数据端（两端一致则不触发） */
  if (cloudCfg.enabled && cloudCfg.intervalMin === 1001) cloudDoSync(null, true);
  /* 上次退出时若处于浮窗模式：不重新弹出主界面，交给悬浮窗/钉屏 */
  if (getMode() !== "none") { try { await Bridge.winShow("main", false); } catch {} }
})();
