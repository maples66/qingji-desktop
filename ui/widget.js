/* 轻记 · 悬浮窗与钉屏便签共用的渲染/操作组件 + 日程引擎 */
(function () {
  const { uid, esc, fmtTime, snippet } = window.QD;

  /* ── 频次判定 ── */
  const isRepeating = f => !!f && f !== "none" && f !== "once";
  const timeOf = n => {
    if (n.ftime != null) return n.ftime;                 /* 分钟 [0,1440) */
    const d = new Date(n.created); return d.getHours() * 60 + d.getMinutes();
  };
  function matchDay(n, dt) {
    const f = n.freq, w = dt.getDay();
    if (f === "daily") return true;
    if (f === "workday") return w >= 1 && w <= 5;
    if (f === "custom") return (n.fdays || []).includes(w);
    if (f === "monthly") {
      const days = (n.fmdates || []);
      const cur = dt.getDate();
      const dim = new Date(dt.getFullYear(), dt.getMonth() + 1, 0).getDate(); /* 当月天数 */
      return days.some(d => d === cur || (n.monthPolicy === "lastday" && d > dim && cur === dim));
    }
    return false;
  }
  /* 从 from（含之后）起，匹配到的下一个「发生时刻」时间戳；无则 null */
  /* 「完成状态刷新」一律按自然日边界（重复日的 0 点）：
     在某个重复日完成 → 该日剩余时间保持已完成；到了下一个重复日 0 点自动恢复未完成。
     提醒时间（ftime）只决定提醒推送的时刻，不再影响刷新时刻——
     否则「昨天 17:05 完成的每天任务」要等到今天 17:05 才变回待办，跨天语义不符合直觉。 */
  const resetMinsOf = () => 0;
  function nextOccurrence(n, from, mins) {
    if (!isRepeating(n.freq)) return null;
    if (from == null) from = Date.now();
    const m = mins == null ? timeOf(n) : mins, h = Math.floor(m / 60), mm = m % 60;
    const d = new Date(from); d.setHours(h, mm, 0, 0);
    if (d.getTime() <= from) d.setDate(d.getDate() + 1);
    for (let i = 0; i < 800; i++) {
      if (matchDay(n, d) && d.getTime() > from) return d.getTime();
      d.setDate(d.getDate() + 1);
    }
    return null;
  }
  /* 到 to 为止，最近一次（<= to）匹配到的发生时刻 */
  function currentOccurrence(n, to, mins) {
    if (!isRepeating(n.freq)) return null;
    if (to == null) to = Date.now();
    const m = mins == null ? timeOf(n) : mins, h = Math.floor(m / 60), mm = m % 60;
    const d = new Date(to); d.setHours(h, mm, 0, 0);
    if (d.getTime() > to) d.setDate(d.getDate() - 1);
    for (let i = 0; i < 800; i++) {
      if (matchDay(n, d) && d.getTime() <= to) return d.getTime();
      d.setDate(d.getDate() - 1);
    }
    return null;
  }
  /* 兼容旧字段：下次提醒时间 */
  function nextDue(n) { return nextOccurrence(n, Date.now()); }
  function fmtDue(ts) {
    if (!ts) return "";
    const d = new Date(ts), now = new Date(), p = x => String(x).padStart(2, "0");
    const dayDiff = Math.round((new Date(d.getFullYear(), d.getMonth(), d.getDate()) - new Date(now.getFullYear(), now.getMonth(), now.getDate())) / 864e5);
    const hm = `${p(d.getHours())}:${p(d.getMinutes())}`;
    if (dayDiff <= 0) return "今天 " + hm;
    if (dayDiff === 1) return "明天 " + hm;
    if (dayDiff < 7) return `${dayDiff}天后 ` + hm;
    return `${d.getMonth() + 1}/${d.getDate()} ${hm}`;
  }
  /* 是否「真正已完成」：重复任务到对应刷新时刻自动恢复未完成。
     刷新时刻：设了提醒时间＝每天该时刻；没设＝每天 0 点（跨天即恢复） */
  function effectiveDone(n, at) {
    if (!n.done) return false;
    if (!isRepeating(n.freq)) return true;
    const now = at == null ? Date.now() : at;
    const mins = resetMinsOf(n);
    const cur = currentOccurrence(n, n.doneAt || now, mins);
    const next = cur != null ? nextOccurrence(n, cur, mins) : nextOccurrence(n, now, mins);
    if (next == null) return true;
    return now < next;
  }
  /* 最迟完成时间（deadline 或重复的下次时刻），返回时间戳或 null */
  function dueAt(n) {
    if (isRepeating(n.freq)) return nextOccurrence(n, Date.now());
    if (n.deadline) { const d = new Date(n.deadline); return isNaN(d) ? null : d.getTime(); }
    return null;
  }
  function fmtDeadline(ts) {
    if (!ts) return "";
    const d = new Date(ts), now = new Date(), p = x => String(x).padStart(2, "0");
    const dayDiff = Math.round((new Date(d.getFullYear(), d.getMonth(), d.getDate()) - new Date(now.getFullYear(), now.getMonth(), now.getDate())) / 864e5);
    const hm = `${p(d.getHours())}:${p(d.getMinutes())}`;
    if (dayDiff <= 0) return "今天 " + hm;
    if (dayDiff === 1) return "明天 " + hm;
    if (dayDiff < 7) return `${dayDiff}天后 ${hm}`;
    return `${d.getMonth() + 1}/${d.getDate()} ${hm}`;
  }
  function freqSummary(n) {
    const f = n.freq;
    if (!f || f === "none") return "";
    if (f === "once") return "单次截止";
    const hm = (() => { const t = timeOf(n); return String(Math.floor(t / 60)).padStart(2, "0") + ":" + String(t % 60).padStart(2, "0"); })();
    if (f === "daily") return "每天 " + hm;
    if (f === "workday") return "工作日 " + hm;
    if (f === "weekend") return "周末 " + hm;
    if (f === "custom") { const s = (n.fdays || []).slice().sort().map(d => WD[d]).join("、"); return "每周 " + (s || "—") + " " + hm; }
    if (f === "monthly") { const s = (n.fmdates || []).slice().sort((a, b) => a - b).join("、") + " 日"; return "每月 " + s + " " + hm; }
    return "";
  }
  const WD = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];
  const FREQ_LABEL = { none: "", once: "单次截止", daily: "每天", workday: "工作日", weekend: "周末", custom: "自定义星期", monthly: "每月日期" };
  /* 频次短标签（编辑区「频次」按钮用） */
  function freqLabelShort(n) {
    const f = (n && n.freq) || "none";
    if (f === "none") return "不设重复";
    if (f === "custom") {
      const s = ((n.fdays || []).slice().sort().map(d => WD[d]).join("、"));
      return s ? "每周 " + s : "自定义星期";
    }
    return FREQ_LABEL[f] || "不设重复";
  }
  /* 提醒是否开启（提醒是可选的；关闭时只保留截止时间，不弹通知） */
  function remindOn(n) { return !!(n && n.remind !== false); }

  const live = notes => notes.filter(n => !n.deleted);
  /* 未完成（活跃）：用于悬浮窗 / 钉屏，已完成不显示 */
  const undone = notes => live(notes).filter(n => !effectiveDone(n)).sort((a, b) => (b.pinned - a.pinned) || (b.updated - a.updated));
  const catName = (cats, id) => cats.find(c => c.id === id)?.name || "未分类";

  /* 完成方框（各视图共用）：图标随 currentColor，data-done 触发切换 */
  const doneBox = (n, ctx) =>
    `<button class="done-box ${effectiveDone(n) ? "checked" : ""}" data-done="${n.id}" data-ctx="${ctx || ""}" title="${effectiveDone(n) ? "标记未完成" : "标记已完成"}"><i class="ic ${effectiveDone(n) ? "ic-checkbox-checked" : "ic-checkbox"}"></i></button>`;

  /* 列表渲染：opts={ctx:"main"|"stick"|"panel", compact:true} —— main 含已完成，其余仅未完成 */
  function renderList(target, notes, cats, emptyText, opts = {}) {
    const ctx = opts.ctx || "";
    const compact = !!opts.compact;
    let arr = ctx === "main" ? live(notes) : undone(notes);
    arr = arr.slice(0, 60);
    target.innerHTML = arr.map(n => {
      const done = effectiveDone(n);
      const unt = !!n.untitled;
      const bodyTxt = summaryOf(n);
      const sum = compact ? "" : bodyTxt;
      const meta = metaLine(n, cats, compact);
      /* 置顶：标题最前的红色描边标签（与主界面一致，不再用图钉图标） */
      const pinTag = n.pinned ? '<span class="pl-pin">置顶</span>' : "";
      /* 分类：与时间同一行的最右侧，显示完整名称 */
      const catLabel = n.catId ? catName(cats, n.catId) : "";
      const showCat = !!(catLabel && catLabel !== "未分类");
      const marks = (n.fav ? '<i class="ic ic-star-fill" title="已收藏"></i>' : "") +
                    (isRepeating(n.freq) ? '<i class="ic ic-nav-repeat" title="周期任务"></i>' : "");
      return `<div class="pl ${done ? "is-done" : ""}" data-open="${n.id}" style="--nc:${n.color || "var(--blue)"}">
        ${doneBox(n, ctx)}
        <span class="pl-bar"></span>
        <div class="pl-m">
          <div class="pl-t">${pinTag}<span class="pl-tt${unt ? " pl-unt" : ""}">${ unt ? (esc(bodyTxt) || "（无内容）") : (esc(n.title) || "（无标题）") }</span>${marks}</div>
          ${ (sum && !unt) ? `<div class="pl-d">${esc(sum)}</div>` : "" }
          ${(meta.text || showCat) ? `<div class="pl-x ${meta.cls}">${meta.text ? esc(meta.text) : ""}${showCat ? `<span class="pl-cat">${esc(catLabel)}</span>` : ""}</div>` : ""}
          ${n.timer && n.timer.added ? `<div class="pl-timer">${timerControls(n)}</div>` : ""}
        </div>
      </div>`;
    }).join("") || `<p class="pempty">${emptyText || "暂无备忘，输入即可速记"}</p>`;
  }
  /* ── 浮窗 / 钉屏 内联编辑视图（v1.4.5-alpha8）──
     与主界面相同效果的编辑，但因窗口小只显示图标 + tooltip；
     空间足够时全部按钮直接显示，不做收纳。
     分点 `- [ ]` 渲染为可点击勾选框（与主界面 .ck 一致）。
     频次 / 提醒 / 计时器 chip 也在工具栏旁直接显示。
     opts: { onSave(note), onBack() } */
  function renderEditMini(target, n, cats, opts) {
    opts = opts || {};
    const cat = n.catId ? cats.find(c => c.id === n.catId) : null;
    const meta = `${fmtTime(n.updated)}${cat ? ' · ' + esc(cat.name) : ''}${isRepeating(n.freq) ? ' · ' + freqSummary(n) : ''}`;
    /* 工具栏：全部按钮直接显示 */
    const toolbar = `<div class="me-toolbar" role="toolbar" aria-label="格式工具">
      <button class="me-btn" data-cmd="bold" title="加粗" aria-label="加粗"><i class="ic ic-format-bold"></i></button>
      <button class="me-btn" data-cmd="italic" title="斜体" aria-label="斜体"><i class="ic ic-format-italic"></i></button>
      <button class="me-btn" data-cmd="underline" title="下划线" aria-label="下划线"><i class="ic ic-format-underline"></i></button>
      <button class="me-btn" data-cmd="strike" title="删除线" aria-label="删除线"><i class="ic ic-format-strike"></i></button>
      <button class="me-btn" data-cmd="todo" title="分点（任务列表）" aria-label="分点"><i class="ic ic-list-check"></i></button>
      <button class="me-btn" data-cmd="quote" title="引用" aria-label="引用"><i class="ic ic-format-quote"></i></button>
      <button class="me-btn" data-cmd="code" title="行内代码" aria-label="行内代码"><i class="ic ic-format-code"></i></button>
      <button class="me-btn" data-cmd="clear" title="清除格式" aria-label="清除格式"><i class="ic ic-format-clear"></i></button>
      <span class="me-chips">
        <button class="me-chip" data-attr="freq" title="${isRepeating(n.freq) ? freqSummary(n) : '设置频次'}"><i class="ic ic-nav-repeat"></i></button>
        <button class="me-chip" data-attr="remind" title="${remindOn(n) ? '提醒已开启' : '设置提醒'}"><i class="ic ic-bell"></i></button>
        <button class="me-chip${n.timer && n.timer.added ? ' on' : ''}" data-attr="timer" title="${n.timer && n.timer.added ? '计时器' : '开启计时器'}"><i class="ic ic-timer"></i></button>
      </span>
    </div>`;
    target.innerHTML = `<div class="me-wrap">
      <div class="me-head"><button class="back" data-back="1"><i class="ic ic-side-collapse"></i></button>
        <input class="me-title" value="${esc(n.title || '')}" placeholder="备忘标题" spellcheck="false">
        ${doneBox(n, "read")}</div>
      <div class="me-meta">${meta}</div>
      ${toolbar}
      <div class="me-body ed-edit" contenteditable="true" spellcheck="false" aria-label="正文"></div>
    </div>`;
    /* 渲染正文为带 .ln / .ck 的结构（与主界面 setEditorBody 同语义） */
    const body = target.querySelector('.me-body');
    function renderBody(text) {
      body.innerHTML = '';
      String(text || '').split('\n').forEach(line => {
        const td = line.match(/^([-*])\s+\[([ xX])\]\s?(.*)$/);
        if (td) {
          const d = document.createElement('div'); d.className = 'ln todo' + (td[2] !== ' ' ? ' done' : '');
          const ck = document.createElement('span'); ck.className = 'ck'; ck.setAttribute('contenteditable', 'false');
          ck.setAttribute('role', 'checkbox'); ck.dataset.d = td[2] !== ' ' ? '1' : '0'; ck.title = td[2] !== ' ' ? '标记未完成' : '标记完成';
          d.appendChild(ck);
          const t = document.createElement('span'); t.textContent = td[3] || ''; d.appendChild(t);
          body.appendChild(d);
        } else {
          const d = document.createElement('div'); d.className = 'ln'; d.textContent = line; body.appendChild(d);
        }
      });
      if (!body.childNodes.length) { const d = document.createElement('div'); d.className = 'ln'; d.innerHTML = '<br>'; body.appendChild(d); }
    }
    renderBody(n.text);
    /* 点击 .ck 切换勾选 + 全部勾选时自动完成 */
    body.addEventListener('click', e => {
      const ck = e.target.closest('.ck');
      if (!ck) return;
      const done = ck.dataset.d !== '1';
      ck.dataset.d = done ? '1' : '0'; ck.title = done ? '标记未完成' : '标记完成';
      ck.closest('.ln').classList.toggle('done', done);
      /* 与主界面一致：全部分点勾选 → 备忘自动标记完成；取消任一 → 取消完成 */
      const todos = Array.from(body.querySelectorAll('.ln.todo'));
      if (todos.length) { const all = todos.every(l => l.classList.contains('done')); n.done = all; n.doneAt = all ? Date.now() : null; }
      scheduleSave();
    });
    /* 序列化：.ln.todo → `- [ ]` / `- [x]`，其余 → 纯文本 */
    function serializeBody() {
      const parts = [];
      Array.from(body.childNodes).forEach(node => {
        if (node.nodeType === 3) { const t = node.textContent; if (t) parts.push(t); return; }
        if (node.nodeName === 'BR') { parts.push(''); return; }
        if (node.nodeType === 1) {
          if (node.classList.contains('todo')) {
            const txt = (node.querySelector('span:not(.ck)') || {}).textContent || '';
            parts.push(node.classList.contains('done') ? '- [x] ' + txt : '- [ ] ' + txt);
          } else {
            parts.push(node.textContent || '');
          }
        }
      });
      return parts.join('\n');
    }
    /* 自动保存 */
    const titleEl = target.querySelector('.me-title');
    let saveT = null;
    function scheduleSave() {
      clearTimeout(saveT);
      saveT = setTimeout(() => {
        n.text = serializeBody();
        n.title = titleEl.value;
        n.updated = Date.now(); n.rev = (n.rev || 0) + 1;
        if (opts.onSave) opts.onSave(n);
      }, 600);
    }
    body.addEventListener('input', scheduleSave);
    titleEl.addEventListener('input', scheduleSave);
    /* 格式命令 + chip 交互 */
    target.querySelector('.me-toolbar').addEventListener('click', e => {
      const btn = e.target.closest('[data-cmd]');
      if (btn) { execFormat(btn.dataset.cmd, body); return; }
      const chip = e.target.closest('[data-attr]');
      if (!chip) return;
      const attr = chip.dataset.attr;
      if (attr === 'freq') {
        /* 频次选择菜单（与主界面 MODES 一致） */
        const FREQ_OPTS = [['none','不设重复'],['daily','每天'],['weekday','工作日'],['weekend','周末'],['custom','每周指定天'],['monthly','每月']];
        openMenu(chip, FREQ_OPTS.map(([v, l]) => ({
          key: v, label: (n.freq === v ? '✓ ' : '   ') + l,
          run: () => { n.freq = v; if (v === 'none') { n.fdays = []; n.fmdates = []; } touchNote(n); bumpRev(n); if (opts.onSave) opts.onSave(n); if (opts.onBack) opts.onBack(); }
        })));
      } else if (attr === 'remind') {
        /* 提醒开关：直接 toggle */
        n.remind = !remindOn(n);
        if (n.remind && n.ftime == null) n.ftime = 540; /* 默认 9:00 */
        touchNote(n); bumpRev(n); if (opts.onSave) opts.onSave(n);
        chip.title = n.remind ? '提醒已开启' : '设置提醒';
        chip.classList.toggle('on', !!n.remind);
      } else if (attr === 'timer') {
        /* 计时器开关（与主界面 btnTimer 同逻辑） */
        if (n.timer && n.timer.added) {
          if (!n.timer) n.timer = { running: false, startedAt: null, elapsed: 0, added: false };
          n.timer.elapsed = timerOf(n); n.timer.running = false; n.timer.startedAt = null; n.timer.added = false;
        } else {
          const prev = (n.timer && n.timer.elapsed) || 0;
          n.timer = { running: false, startedAt: null, elapsed: prev, added: true };
        }
        touchNote(n); bumpRev(n); if (opts.onSave) opts.onSave(n);
        chip.classList.toggle('on', !!(n.timer && n.timer.added));
        chip.title = (n.timer && n.timer.added) ? '计时器' : '开启计时器';
      }
    });
    /* 返回 / 完成切换 */
    target.querySelector('[data-back]')?.addEventListener('click', () => {
      n.text = serializeBody(); if (opts.onBack) opts.onBack();
    });
    target.querySelector('.done-box')?.addEventListener('click', () => {
      const done = effectiveDone(n);
      n.done = !done; n.doneAt = n.done ? Date.now() : null;
      applyDoneToText(n); touchNote(n);
      if (opts.onSave) opts.onSave(n);
      if (opts.onBack) opts.onBack();
    });
    setTimeout(() => { try { body.focus(); } catch {} }, 80);
  }
  /* 浮窗 / 钉屏 内联格式命令（与主界面 execCommand 同语义） */
  function execFormat(cmd, body) {
    body.focus();
    switch (cmd) {
      case 'bold': document.execCommand('bold'); break;
      case 'italic': document.execCommand('italic'); break;
      case 'underline': document.execCommand('underline'); break;
      case 'strike': document.execCommand('strikeThrough'); break;
      case 'quote': document.execCommand('formatBlock', false, 'blockquote'); break;
      case 'code': {
        const sel = window.getSelection();
        if (sel && sel.toString()) document.execCommand('insertHTML', false, '<code>' + esc(sel.toString()) + '</code>');
        break;
      }
      case 'clear': document.execCommand('removeFormat'); break;
      case 'todo': {
        const sel = window.getSelection();
        if (!sel || !sel.rangeCount) return;
        const line = sel.getRangeAt(0).startContainer.textContent || '';
        const prefix = line.match(/^\s*[-*]\s+\[[ xX]\]/) ? '' : '- [ ] ';
        if (prefix) document.execCommand('insertText', false, prefix);
        break;
      }
    }
  }
  /* 阅读视图（只读，用于不需要编辑的场景） */
  function renderRead(target, n, cats = []) {
    target.innerHTML = `<div class="rh"><button class="back" data-back="1"><i class="ic ic-side-collapse"></i> 返回</button>
      <div class="rt">${esc(n.title) || "（无标题）"}</div>${doneBox(n, "read")}</div>
      <div class="rtime">${fmtTime(n.updated)} · ${n.catId ? esc(catName(cats, n.catId)) : "未分类"}${isRepeating(n.freq) ? ' · <i class="ic ic-nav-repeat"></i> ' + freqSummary(n) : (n.deadline ? " · 截止 " + fmtDeadline(new Date(n.deadline).getTime()) : "")}</div>
      <div class="rtext">${readHtml(n.text) || "（空白备忘）"}</div>
      <p style="margin-top:12px"><button class="btn-mini" data-editmain="1">在主界面编辑 <i class="ic ic-logo"></i></button></p>`;
  }
  /* 阅读视图：内联分点 ☐/☑、图片占位、行内 Markdown（加粗/斜体/删除线/下划线/行内代码/链接） */
  function readMd(s) {
    return s
      .replace(/\*\*\*([^*]+)\*\*\*/g, "<strong><em>$1</em></strong>")
      .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
      .replace(/\*([^*]+)\*/g, "<em>$1</em>")
      .replace(/~~([^~]+)~~/g, "<s>$1</s>")
      .replace(/&lt;u&gt;([\s\S]+?)&lt;\/u&gt;/g, "<u>$1</u>")
      .replace(/`([^`]+)`/g, '<code class="r-code">$1</code>')
      .replace(/\[([^\]]+)\]\(([^)]+)\)/g, '<span class="r-link" title="$2">$1</span>');
  }
  function readHtml(text) {
    return String(text || "").split("\n").map(line => {
      if (/^\s*\[\[img:[^\]]+\]\]\s*$/.test(line)) return `<span class="r-img">🖼 图片</span>`;
      let l = line.replace(/^(\s*)([-*])\s+\[([ xX])\]\s?/, (m, a, b, chk) => a + (chk === " " ? "☐ " : "☑ "));
      const isQ = /^&gt;|^>/.test(l);
      if (/^>/.test(l)) l = l.replace(/^&gt;|^>\s?/, "");
      const wasQ = /^\s*>/.test(line);
      l = readMd(esc(l));
      return (wasQ ? `<span class="r-quote">` : "") + l + (wasQ ? `</span>` : "");
    }).join("<br>");
  }
  /* 速记 */
  function quickNote(text) {
    const t = Date.now(), d = new Date(t), p = x => String(x).padStart(2, "0");
    return { id: uid(), title: `速记 ${p(d.getHours())}:${p(d.getMinutes())}`, text: text.slice(0, 4000), color: null, catId: null,
      pinned: false, fav: false, freq: "none", done: false, doneAt: null, created: t, updated: t, deleted: false, rev: 0, notify: "popup", timer: { running: false, startedAt: null, elapsed: 0, added: false } };
  }

  /* ── 班次倒计时（主界面 / 悬浮窗 / 钉屏共用） ── */
  function parseHM(s) {
    const m = /^(\d{1,2}):(\d{2})$/.exec(String(s || ""));
    if (!m) return null;
    const h = +m[1], mi = +m[2];
    if (h > 23 || mi > 59) return null;
    return h * 60 + mi;
  }
  /* 根据当前时间算出「距上班 / 距下班」的精确倒计时 */
  function workClockInfo(cfg, now) {
    const c = cfg || {};
    const on = parseHM(c.on), off = parseHM(c.off);
    if (on == null || off == null) return null;
    const d = now ? new Date(now) : new Date();
    const cur = d.getHours() * 60 + d.getMinutes() + d.getSeconds() / 60;
    let phase, target, remainMin;
    if (on < off) {                       /* 常规班：on ~ off 为上班时段 */
      if (cur < on) { phase = "before"; target = "on"; remainMin = on - cur; }
      else if (cur < off) { phase = "work"; target = "off"; remainMin = off - cur; }
      else { phase = "after"; target = "on"; remainMin = (24 * 60 - cur) + on; }
    } else {                              /* 跨夜班：on ~ 次日 off 为上班时段 */
      if (cur < off) { phase = "work"; target = "off"; remainMin = off - cur; }
      else if (cur < on) { phase = "offtime"; target = "on"; remainMin = on - cur; }
      else { phase = "work"; target = "off"; remainMin = (24 * 60 - cur) + off; }
    }
    const secs = Math.max(0, Math.round(remainMin * 60));
    const p = x => String(x).padStart(2, "0");
    return {
      phase, target,
      label: target === "off" ? "距下班" : "距上班",
      hms: `${p(Math.floor(secs / 3600))}:${p(Math.floor((secs % 3600) / 60))}:${p(secs % 60)}`,
      secs
    };
  }
  /* 挂载倒计时组件：api = { get: () => cfg, save: (patch) => void } */
  function mountWorkClock(host, api) {
    if (!host) return null;
    host.classList.add("wclock-host");
    host.innerHTML = `<button class="wclock" type="button" title="点击设置上班 / 下班时间">
        <span class="wc-state"></span><span class="wc-hms"></span></button>
      <div class="wc-pop" hidden>
        <div class="wc-row"><label>上班</label><input type="time" class="wc-on"></div>
        <div class="wc-row"><label>下班</label><input type="time" class="wc-off"></div>
        <div class="wc-pop-act"><button class="btn-mini wc-ok">保存</button><button class="btn-mini wc-no">取消</button></div>
      </div>`;
    const btn = host.querySelector(".wclock"), pop = host.querySelector(".wc-pop");
    const onI = host.querySelector(".wc-on"), offI = host.querySelector(".wc-off");
    const st = host.querySelector(".wc-state"), hm = host.querySelector(".wc-hms");
    /* 用 pointerdown 打开：标题栏区域可能被窗口拖拽吞掉 mouseup，导致 click 不触发 */
    let openedAt = 0;
    const togglePop = () => {
      const cfg = api.get() || {};
      onI.value = cfg.on || "09:00"; offI.value = cfg.off || "18:00";
      pop.hidden = !pop.hidden; openedAt = Date.now();
    };
    btn.addEventListener("pointerdown", e => { e.stopPropagation(); e.preventDefault(); togglePop(); });
    btn.addEventListener("click", e => {
      e.stopPropagation();
      if (Date.now() - openedAt < 500) return;   /* 刚由 pointerdown 处理过，避免重复切换 */
      togglePop();
    });
    host.querySelector(".wc-ok").addEventListener("click", () => {
      api.save({ on: onI.value || "09:00", off: offI.value || "18:00" });
      pop.hidden = true;
    });
    host.querySelector(".wc-no").addEventListener("click", () => { pop.hidden = true; });
    document.addEventListener("click", e => { if (!pop.hidden && !host.contains(e.target)) pop.hidden = true; });
    const tick = () => {
      const cfg = api.get() || {};
      const on = !!cfg.enabled;
      host.hidden = !on;
      if (!on) { pop.hidden = true; return; }
      const info = workClockInfo(cfg);
      if (!info) { st.textContent = "未设置"; hm.textContent = ""; return; }
      /* 窄窗口压缩为短标签（省略秒），避免挤压标题栏 */
      const narrow = window.innerWidth <= 899;
      const short = info.hms.slice(0, 5);
      st.textContent = narrow ? (info.target === "off" ? "下班" : "上班") : info.label;
      hm.textContent = narrow ? short : info.hms;
      btn.classList.toggle("is-work", info.phase === "work");
      btn.title = info.phase === "work" ? `上班中 · 距下班 ${info.hms}（点击修改上下班时间）`
        : `${info.label} ${info.hms}（点击修改上下班时间）`;
    };
    tick();
    const timer = setInterval(tick, 1000);
    return { tick, destroy: () => clearInterval(timer) };
  }

  /* ── 计时器：记录任务耗时（可暂停 / 结束） ── */
  function timerOf(n) {
    const t = (n && n.timer) || { running: false, startedAt: null, elapsed: 0 };
    const base = t.elapsed || 0;
    return t.running && t.startedAt ? base + (Date.now() - t.startedAt) : base;
  }
  function timerRunning(n) { const t = (n && n.timer) || {}; return !!t.running; }
  function fmtElapsed(ms) {
    const s = Math.max(0, Math.floor((ms || 0) / 1000));
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), ss = s % 60;
    const p = x => String(x).padStart(2, "0");
    return `${p(h)}:${p(m)}:${p(ss)}`;
  }
  /* 列表项里的计时小标签（主界面 / 悬浮窗 / 钉屏共用） */
  function timerChip(n) {
    const t = (n && n.timer) || {};
    if (!t.running && !(t.elapsed > 0)) return "";
    return `<span class="tm-chip ${t.running ? "on" : ""}" data-tid="${esc(n.id)}" title="${t.running ? "计时中" : "已暂停"}"><i class="ic ic-timer"></i>${fmtElapsed(timerOf(n))}</span>`;
  }
  /* 计时控件组（主界面左侧列表 / 悬浮窗 / 钉屏共用）：
     未启用计时不显示；启用后显示 HH:MM:SS + 主操作（开始 / 暂停 / 继续），
     次要操作（结束 / 打开悬浮窗）收进「更多」菜单，避免一行摆四个同权重按钮。 */
  function timerControls(n) {
    const t = (n && n.timer) || {};
    if (!t.added) return "";
    const id = esc(n.id);
    const running = !!t.running;
    const started = running || (t.elapsed || 0) > 0;
    const time = `<span class="tm-hm ${running ? "on" : ""}" data-tmtime="${id}">${fmtElapsed(timerOf(n))}</span>`;
    if (!started) {
      return `<span class="tm-ctl">${time}<button class="tm-ib" data-timer="${id}" data-act="start" title="开始计时" aria-label="开始计时"><i class="ic ic-play"></i></button></span>`;
    }
    return `<span class="tm-ctl">${time}` +
      `<button class="tm-ib" data-timer="${id}" data-act="toggle" title="${running ? "暂停" : "继续"}" aria-label="${running ? "暂停" : "继续"}"><i class="ic ${running ? "ic-pause" : "ic-play"}"></i></button>` +
      `<button class="tm-ib tm-more" data-timer="${id}" data-act="menu" title="更多操作" aria-label="更多操作" aria-haspopup="menu"><i class="ic ic-more"></i></button>` +
      `</span>`;
  }

  /* 小菜单：在按钮下方弹出（任意窗口可用）
     注意：菜单节点会被复用，点击回调必须取「本次调用」的条目，
     否则第二次打开菜单时仍会执行第一次的回调（表现为操作无效但提示成功）。 */
  function openMenu(anchor, items) {
    let menu = document.querySelector(".qw-menu");
    if (!menu) {
      menu = document.createElement("div");
      menu.className = "qw-menu";
      menu.setAttribute("role", "menu");
      document.body.appendChild(menu);
      menu.addEventListener("click", e => {
        const b = e.target.closest("[data-mi]");
        if (!b) { closeMenu(); return; }
        const it = (menu._items || []).find(x => x.key === b.dataset.mi);
        closeMenu();
        if (it && it.run) { try { it.run(); } catch {} }
      });
      document.addEventListener("pointerdown", e => { if (!menu.contains(e.target) && e.target !== anchor) closeMenu(); }, true);
    }
    menu._items = items;
    menu.innerHTML = items.map(it => `<button class="qw-menu-item" data-mi="${esc(it.key)}" role="menuitem">${it.label}</button>`).join("");
    const r = anchor.getBoundingClientRect();
    menu.hidden = false;
    const mw = menu.offsetWidth, mh = menu.offsetHeight;
    let left = Math.min(Math.max(8, r.left), window.innerWidth - mw - 8);
    let top = r.bottom + 4;
    if (top + mh > window.innerHeight - 8) top = Math.max(8, r.top - mh - 4);
    menu.style.left = left + "px";
    menu.style.top = top + "px";
    function closeMenu() { menu.hidden = true; }
    menu._close = closeMenu;
  }

  /* ── 列表卡片：摘要 / 关键元信息 / 状态文案 ── */
  /* 相对时间：刚刚 / 12 分钟前 / 3 小时前 / 昨天 / 3 天前 / 具体日期 */
  function fmtAgo(ts) {
    if (!ts) return "";
    const d = new Date(ts), now = new Date();
    const p = x => String(x).padStart(2, "0");
    /* 注意方向：d 在过去，所以「几天前」= 今天零点 - d 零点（dayDiff 本身是负数） */
    const daysAgo = Math.round((new Date(now.getFullYear(), now.getMonth(), now.getDate()) - new Date(d.getFullYear(), d.getMonth(), d.getDate())) / 864e5);
    const min = Math.floor((now - d) / 60000);
    if (min < 1) return "刚刚";
    if (min < 60) return `${min} 分钟前`;
    const hour = Math.floor(min / 60);
    /* 同一天按小时；跨天一律用日历语义，避免「昨天」和「N 小时前」互相打架 */
    if (daysAgo <= 0) return `${hour} 小时前`;
    if (daysAgo === 1) return "昨天";
    if (daysAgo === 2) return "前天";
    if (daysAgo < 7) return `${daysAgo} 天前`;
    if (d.getFullYear() === now.getFullYear()) return `${d.getMonth() + 1}月${d.getDate()}日`;
    return `${d.getFullYear()}/${p(d.getMonth() + 1)}/${p(d.getDate())}`;
  }
  /* 正文摘要：取第一段的第一句有效文本，去掉 Markdown 标记与多余空白；
     约 24 个中文字符后省略（更窄时由 CSS 省略号接管） */
  function summaryOf(n, limit) {
    const raw = String((n && n.text) || "")
      .replace(/\[\[img:[^\]]*\]\]/g, " ")
      .replace(/<\/?u>/gi, " ")
      .replace(/^(\s*)[-*]\s+\[[ xX]\]\s?/gm, "$1");
    if (!raw.trim()) return "";
    const firstBlock = raw.split(/\n\s*\n/).map(b => b.trim()).find(Boolean) || "";
    let s = firstBlock
      .replace(/```[\s\S]*?```/g, " ")      /* 代码块 */
      .replace(/`([^`]*)`/g, "$1")            /* 行内代码 */
      .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")  /* 图片 */
      .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")/* 链接只留文字 */
      .replace(/^\s{0,3}#{1,6}\s+/gm, "")     /* 标题 */
      .replace(/^\s{0,3}>\s?/gm, "")          /* 引用 */
      .replace(/^\s*[-*+]\s+/gm, "")          /* 列表符号 */
      .replace(/^\s*[-*+]\s\[[ x]\]\s*/gim, "")/* 任务列表 */
      .replace(/(\*\*|__|\*|_|~~)/g, "")      /* 强调 / 删除线 */
      .replace(/\s+/g, " ")
      .trim();
    const m = s.match(/^(.+?[。！？!?；;])\s*/);
    if (m) s = m[1];
    const max = limit || 24;
    if (s.length > max) s = s.slice(0, max) + "…";
    return s;
  }
  /* 关键元信息：只保留一条最有用的上下文
     优先级：已逾期 / 截止 > 下一次重复 > 分类 + 最近修改 */
  /* 今天（本重复日）的提醒时刻；不是重复日则返回 null */
  function todayOccurrence(n) {
    if (!isRepeating(n)) return null;
    const mins = timeOf(n), h = Math.floor(mins / 60), m = mins % 60;
    const d = new Date(); d.setHours(h, m, 0, 0);
    return matchDay(n, d) ? d.getTime() : null;
  }
  /* 逾期时长文案：分钟 → 小时 → 天+小时 */
  function overdueText(ts, now) {
    const mins = Math.floor(((now || Date.now()) - ts) / 60000);
    if (mins < 60) return `已逾期 ${Math.max(1, mins)} 分钟`;
    const h = Math.floor(mins / 60);
    if (h < 24) return `已逾期 ${h} 小时`;
    return `已逾期 ${Math.floor(h / 24)} 天 ${h % 24} 小时`;
  }

  function metaLine(n, cats, compact) {
    const done = effectiveDone(n);
    const repeating = isRepeating(n.freq);
    /* 只有「真正设置了提醒」才显示提醒：开启了通知(remind===true) 或 设了最迟完成时间(deadline)。
       仅设了频次但没开提醒的，不谎报「提醒」，改按更新时间显示。 */
    const hasRemind = n.remind === true || !!n.deadline;
    /* 周期任务今天已完成 → 显示下一次发生时间 */
    if (repeating && done) {
      if (!hasRemind) { /* 未开提醒的重复任务，完成后也按更新时间 */ }
      else {
        const nx = nextOccurrence(n, Date.now());
        return { text: nx ? `今天已完成 · 下次提醒 ${fmtDue(nx)}` : "今天已完成", cls: "ni-meta-done" };
      }
    } else if (n.deadline) {
      const dl = new Date(n.deadline).getTime();
      if (!isNaN(dl)) {
        if (dl < Date.now()) return { text: overdueText(dl), cls: "ni-meta-over" };
        return { text: `提醒：${fmtDeadline(dl)}`, cls: "ni-meta-due" };
      }
    } else if (repeating && hasRemind) {
      const label = FREQ_LABEL[n.freq] || "重复";
      /* 今天这个重复日的提醒时刻已过而仍未完成 → 红色标注逾期多久 */
      const tOcc = todayOccurrence(n);
      if (tOcc != null && Date.now() >= tOcc) return { text: overdueText(tOcc), cls: "ni-meta-over" };
      const nx = nextOccurrence(n, Date.now());
      return { text: nx ? `提醒：${fmtDue(nx)} · ${label}` : `提醒：${label}`, cls: "ni-meta-rep" };
    }
    if (compact) return { text: "", cls: "" };
    return { text: `更新 ${fmtAgo(n.updated)}`, cls: "ni-meta-time" };
  }

  /* 开始计时：隐藏其它界面，弹出计时悬浮窗（origin 记录从哪个界面开始，结束后回到它） */
  function startTimerFloat(n, origin) {
    if (!n) return;
    try { Bridge.timerStart(n.id, n.title || "（无标题）", origin || "main"); } catch {}
  }
  /* 结束计时：关闭悬浮窗并回到开始计时的界面 */
  function endTimerFloat(origin) {
    try { Bridge.timerEnd(origin || "main"); } catch {}
  }
  /* 统一的「我改了这条备忘」标记：必须同时推进版本号 rev 与更新时间 updated，
     否则并发合并会把它当成旧版本、用磁盘上的旧内容覆盖回来
     （典型症状：删除后一刷新又出现）。所有改备忘内容的地方都要调用它。 */
  function touchNote(n) {
    if (!n) return n;
    n.rev = (n.rev || 0) + 1;
    n.updated = Date.now();
    return n;
  }
  /* 只推进版本号、不动「修改时间」：用于计时器这类不影响正文的改动 */
  function bumpRev(n) {
    if (!n) return n;
    n.rev = (n.rev || 0) + 1;
    return n;
  }

  /* 统一的计时操作（主界面 / 悬浮窗 / 钉屏共用）：
     start=开始（首次会自动进入计时悬浮窗）、toggle=暂停/继续、stop=结束（询问是否完成）、
     float=手动打开计时悬浮窗（计时状态不变）。
     ctx = { getNotes, save, origin, render } */
  async function timerAction(act, id, ctx) {
    const notes = ctx.getNotes() || [];
    const n = notes.find(x => x.id === id);
    if (!n) return;
    if (!n.timer) n.timer = { running: false, startedAt: null, elapsed: 0, added: true };
    const t = n.timer;
    if (act === "stop") {
      const title = n.title || "（无标题）";
      const used = fmtElapsed(timerOf(n));
      confirmAsk("结束这个任务？",
        `「${title}」已计时 ${used}。确认结束并把这条备忘标记为已完成吗？`,
        async () => {
          const list = ctx.getNotes() || [];
          const nn = list.find(x => x.id === id);
          if (!nn) return;
          if (!nn.timer) nn.timer = { running: false, startedAt: null, elapsed: 0, added: true };
          nn.timer.elapsed = timerOf(nn);      /* 先结算正在计时的部分，别把时长丢掉 */
          nn.timer.running = false; nn.timer.startedAt = null;
          nn.done = true; nn.doneAt = Date.now();
          touchNote(nn);
          await ctx.save();
          ctx.render && ctx.render();
        }, "结束并标记完成", "继续计时");
      return;
    }
    if (act === "float") {
      await ctx.save();
      ctx.setCtx && ctx.setCtx(n, ctx.origin);
      startTimerFloat(n, ctx.origin);
      return;
    }
    if (act === "start") {
      t.running = true; t.startedAt = Date.now(); t.added = true;
    } else if (act === "toggle") {
      if (t.running) { t.elapsed = timerOf(n); t.running = false; t.startedAt = null; }
      else { t.running = true; t.startedAt = Date.now(); t.added = true; }
    }
    n.updated = Date.now();
    bumpRev(n);
    await ctx.save();
    ctx.render && ctx.render();
    /* 只有首次开始才自动跳到计时悬浮窗，之后由用户手动进入 */
    if (act === "start") {
      ctx.setCtx && ctx.setCtx(n, ctx.origin);
      startTimerFloat(n, ctx.origin);
    }
  }

  /* 从磁盘重新载入（窗口重新可见时用：隐藏期间跨窗口的更新可能收不到事件）。
     本地仍有未保存改动的条目保持本地版本。 */
  async function reloadFromDisk(ctx) {
    try {
      const d = window.QD.migrateData(await Bridge.load());
      if (!Array.isArray(d.notes)) return;
      const local = ctx.getNotes() || [];
      const dirty = ctx.dirty ? ctx.dirty() : null;
      const merged = d.notes.map(n => {
        const cur = local.find(x => x.id === n.id);
        if (cur && dirty && dirty.has(n.id)) return cur;
        return n;
      });
      ctx.setNotes(merged);
      ctx.setCats && ctx.setCats(d.cats || []);
      ctx.render && ctx.render();
    } catch {}
  }

  /* 通用确认框（任意窗口可用）：用于「结束任务」这类需要用户拍板的场合 */
  function confirmAsk(title, desc, onOk, okText, cancelText) {
    let ov = document.querySelector(".qw-ask");
    if (!ov) {
      ov = document.createElement("div");
      ov.className = "qw-ask";
      ov.innerHTML = `<div class="qw-ask-card">
          <div class="qw-ask-title"></div>
          <div class="qw-ask-desc"></div>
          <div class="qw-ask-act"><button class="btn-mini qw-ask-cancel"></button><button class="btn-mini qw-ask-ok"></button></div>
        </div>`;
      document.body.appendChild(ov);
      ov.addEventListener("click", e => { if (e.target === ov) hide(); });
      ov.querySelector(".qw-ask-cancel").onclick = () => hide();
      ov.querySelector(".qw-ask-ok").onclick = () => { hide(); try { onOk && onOk(); } catch {} };
    }
    ov.querySelector(".qw-ask-title").textContent = title || "确认";
    ov.querySelector(".qw-ask-desc").textContent = desc || "";
    ov.querySelector(".qw-ask-ok").textContent = okText || "确定";
    ov.querySelector(".qw-ask-cancel").textContent = cancelText || "取消";
    ov.classList.add("show");
    function hide() { ov.classList.remove("show"); }
  }
  /* 就地刷新计时显示（避免整表重绘导致滚动跳动） */
  function refreshTimerChips(notes) {
    const list = notes || [];
    document.querySelectorAll("[data-tmtime]").forEach(el => {
      const n = list.find(x => x.id === el.dataset.tmtime);
      if (!n) return;
      el.textContent = fmtElapsed(timerOf(n));
    });
    document.querySelectorAll(".tm-chip[data-tid]").forEach(el => {
      const n = list.find(x => x.id === el.dataset.tid);
      if (!n) return;
      const txt = fmtElapsed(timerOf(n));
      if (el.lastChild && el.lastChild.nodeType === 3) el.lastChild.textContent = txt;
      el.classList.toggle("on", timerRunning(n));
    });
  }
  /* ── 提醒：到点检测 + 弹框/界面提醒 ── */
  /* 两种提醒方式：popup=消息提示（前台弹卡片/后台任务栏闪烁，置首）、toast=系统弹框（Windows 通知中心） */
  const NOTIFY_MODES = [["popup", "消息提示"], ["toast", "系统弹框"]];
  function dueReminders(notes, now) {
    const t = now || Date.now();
    const out = [];
    for (const n of notes || []) {
      if (!n || n.deleted || n.done) continue;
      if (!remindOn(n)) continue;          /* 提醒是可选的：关闭后不再弹通知 */
      if (n.freq && n.freq !== "none" && n.freq !== "once") {
        const occ = currentOccurrence(n, t);
        if (occ && t >= occ && t - occ <= 90000) out.push({ n, at: occ, late: false });
        else if (occ && t > occ) {
          /* 补发：睡眠唤醒 / 长时间未运行后，把最近 12 小时内错过的提醒补一次 */
          const prev = previousOccurrence(n, occ);
          if (prev != null && t - prev <= 12 * 3600 * 1000) out.push({ n, at: prev, late: true });
        }
      } else if (n.deadline) {
        const dl = new Date(n.deadline).getTime();
        if (!isNaN(dl) && t >= dl) {
          if (t - dl <= 90000) out.push({ n, at: dl, late: false });
          else if (t - dl <= 12 * 3600 * 1000) out.push({ n, at: dl, late: true });
        }
      }
    }
    return out;
  }
  /* 上一次发生时刻（用于补发判定） */
  function previousOccurrence(n, before) {
    const f = n.freq;
    if (!f || f === "none" || f === "once") return null;
    const d = new Date(before);
    const mins = (n.ftime != null ? n.ftime : timeOf(n));
    const h = Math.floor(mins / 60), m = mins % 60;
    for (let i = 0; i < 800; i++) {
      d.setDate(d.getDate() - 1);
      if (matchDay(n, d)) {
        const cand = new Date(d.getFullYear(), d.getMonth(), d.getDate(), h, m, 0, 0);
        if (cand.getTime() < before) return cand.getTime();
      }
    }
    return null;
  }
  /* 轻量消息提示（任意窗口可用）；可带一个动作按钮（如「补标题」） */
  function toastMsg(text, kind, actionLabel, actionFn) {
    let box = document.querySelector(".qw-toast");
    if (!box) {
      box = document.createElement("div");
      box.className = "qw-toast";
      document.body.appendChild(box);
    }
    box.textContent = text;
    let btn = box.querySelector(".qw-toast-act");
    if (actionLabel) {
      if (!btn) { btn = document.createElement("button"); btn.className = "qw-toast-act"; box.appendChild(btn); }
      btn.textContent = actionLabel; btn.hidden = false;
      btn.onclick = () => { try { actionFn && actionFn(); } catch {} hide(); };
    } else if (btn) btn.hidden = true;
    box.className = "qw-toast show " + (kind || "msg");
    clearTimeout(box._t);
    box._t = setTimeout(hide, actionLabel ? 7000 : 2400);
    function hide() { box.className = "qw-toast " + (kind || "msg"); }
  }
  /* 界面提醒（弹层） */
  function showReminderPopup(note, onOpen) {
    let ov = document.querySelector(".qw-remind");
    if (!ov) {
      ov = document.createElement("div");
      ov.className = "qw-remind";
      ov.innerHTML = `<div class="qw-remind-card">
          <div class="qw-remind-title"></div>
          <div class="qw-remind-body"></div>
          <div class="qw-remind-act"><button class="btn-mini qw-remind-open">打开这条备忘</button><button class="btn-mini qw-remind-ok">知道了</button></div>
        </div>`;
      document.body.appendChild(ov);
      ov.addEventListener("click", e => {
        if (e.target.closest(".qw-remind-ok") || e.target === ov) ov.classList.remove("show");
        if (e.target.closest(".qw-remind-open")) { ov.classList.remove("show"); try { onOpen && onOpen(); } catch {} }
      });
    }
    ov.querySelector(".qw-remind-title").textContent = "⏰ 到点提醒 · " + (note.title || "（无标题）");
    ov.querySelector(".qw-remind-body").textContent = ((note.text || "").replace(/\[\[img:[^\]]*\]\]/g, "［图片］").replace(/^\s*[-*]\s+\[[ xX]\]\s?/gm, "").trim()).slice(0, 120) || "到点了";
    ov.classList.add("show");
  }
  /* 到点监控：任意窗口都可运行；按「提醒实例」去重，支持补发与失败诊断 */
  function startReminderWatcher(api) {
    const tick = () => {
      try {
        const notes = api.getNotes() || [];
        const due = dueReminders(notes, Date.now());
        if (!due.length) return;
        const st = api.getSettings() || {};
        const fired = Object.assign({}, st.fired || {});
        let dirty = false;
        for (const d of due) {
          /* 去重键 = 备忘 id + 本次发生时刻，同一条的下一个实例不会被误抑制 */
          const key = d.n.id + "@" + Number(d.at || 0);
          if (fired[key]) continue;
          const style = d.n.notify || "popup";
          if (!api.canShow(style)) continue;
          fired[key] = Date.now();
          dirty = true;
          try {
            api.onNotify(d.n, style, !!d.late);
          } catch (err) {
            /* 发送失败：写入诊断日志，不把「尝试发出」当作「用户已收到」 */
            try { api.logError("提醒发送失败：" + (err && err.message || err)); } catch {}
          }
        }
        if (dirty) {
          /* 只保留最近 60 条记录，避免配置无限增长 */
          const keys = Object.keys(fired).sort((a, b) => fired[a] - fired[b]).slice(-60);
          const next = {}; keys.forEach(k => next[k] = fired[k]);
          st.fired = next;
          api.saveSettings(st);
        }
      } catch {}
    };
    tick();
    const t = setInterval(tick, 15000);
    /* 睡眠唤醒 / 窗口重新获得焦点时立即补查一次 */
    const onWake = () => { if (!document.hidden) tick(); };
    document.addEventListener("visibilitychange", onWake);
    addEventListener("focus", onWake);
    return { stop: () => { clearInterval(t); document.removeEventListener("visibilitychange", onWake); }, tick };
  }

  /* 采用磁盘上更权威的版本（rev 对齐）：否则本窗口会一直带着旧版本号，
     每次自动保存都被判成「在另一窗口被更新」而反复弹提示 */
  function applyResolved(notesArr, resolved) {
    if (!notesArr || !resolved || !resolved.length) return false;
    let touched = false;
    for (const r of resolved) {
      const i = notesArr.findIndex(x => x.id === r.id);
      if (i >= 0) { notesArr[i] = r; touched = true; }
    }
    return touched;
  }

  /* 速记追加：先读取磁盘最新数据再合并，避免用旧快照覆盖其它窗口的新内容 */
  async function appendNote(note, notesArr, catsArr) {
    let base = notesArr;
    try {
      const latest = await Bridge.load();
      if (latest && Array.isArray(latest.notes)) base = latest.notes;
    } catch {}
    const merged = base.slice();
    merged.unshift(note);
    const res = await Bridge.save({ version: 2, notes: merged, cats: catsArr });
    /* 若磁盘上存在更新版本，同步过来，避免本窗口一直带着旧版本号反复被判冲突 */
    applyResolved(merged, res && res.resolved);
    return { notes: merged, res };
  }

  /* 速记输入（悬浮窗 / 钉屏共用）：
     Enter 保存，Shift+Enter 换行；保存后提示「已保存到全部备忘」，并可一键回到主界面补标题。 */
  function bindQuickSave(inputSel, tipSel, ctx) {
    const el = document.querySelector(inputSel);
    const tip = tipSel ? document.querySelector(tipSel) : null;
    if (!el) return null;
    const tipText = (ctx && ctx.tipText) || "回车保存";
    const grow = () => {
      el.style.height = "auto";
      el.style.height = Math.min(el.scrollHeight, 96) + "px";
      el.style.overflowY = el.scrollHeight > 96 ? "auto" : "hidden";
    };
    el.addEventListener("input", grow);
    el.addEventListener("keydown", async e => {
      if (e.key !== "Enter") return;
      if (e.shiftKey) { setTimeout(grow, 0); return; }   /* Shift+Enter 换行 */
      e.preventDefault();
      const v = el.value.trim(); if (!v) return;
      const n = quickNote(v);
      const r = await appendNote(n, ctx.getNotes(), ctx.getCats());
      if (r) ctx.setNotes(r.notes);
      el.value = ""; grow();
      if (ctx.afterSave) ctx.afterSave();
      if (tip) {
        tip.textContent = "已保存到全部备忘录";
        clearTimeout(tip._t);
        tip._t = setTimeout(() => { tip.textContent = tipText; }, 2600);
      }
      toastMsg("已保存到全部备忘录", "msg", "补标题", () => {
        try {
          localStorage.setItem("qingji.editNote", n.id);
          localStorage.setItem("qingji.focusTitle", "1");
        } catch {}
        Bridge.showMain();
      });
    });
    grow();
    return { grow };
  }

  /* 粘贴纯文本：从网页等富文本来源粘贴时只保留文字，不带入样式 */
  function bindPastePlain(el) {
    if (!el) return;
    el.addEventListener("paste", e => {
      const cd = e.clipboardData; if (!cd) return;
      const isHtml = Array.prototype.indexOf.call(cd.types || [], "text/html") >= 0;
      if (!isHtml) return;                     /* 纯文本来源走系统默认行为 */
      e.preventDefault();
      const text = cd.getData("text/plain");
      const s = el.selectionStart, t = el.selectionEnd, v = el.value;
      el.value = v.slice(0, s) + text + v.slice(t);
      el.selectionStart = el.selectionEnd = s + text.length;
      el.dispatchEvent(new Event("input", { bubbles: true }));
    });
  }

  /* Alt + 拖拽移动窗口：窗口极窄、标题栏可拖区域不足时的备用方式。
     仅在按住 Alt 的情况下生效，且避开输入区、按钮与可拖拽控件，不影响原有交互。 */
  function enableAltDrag(label) {
    const winLabel = label || "main";
    document.addEventListener("mousedown", e => {
      if (!e.altKey || e.button !== 0) return;
      const t = e.target;
      if (!t || !t.closest) return;
      if (t.closest("input,textarea,select,button,a,[contenteditable],[data-tauri-drag-region],[data-no-alt-drag],.split-divider,.s-resize,.grip")) return;
      e.preventDefault();
      try { Bridge.dragWindow(winLabel); } catch {}
    }, true);
  }

  /* 备忘整体完成态 → 同步正文内联分点（`- [ ]`/`- [x]`）的勾选，保持双向一致 */
  function applyDoneToText(n) {
    if (!n || !n.text || !/^\s*[-*]\s+\[[ xX]\]/m.test(n.text)) return n;
    n.text = n.text.replace(/^(\s*)([-*])\s+\[[ xX]\]/gm, (m, a, b) => a + b + (n.done ? " [x]" : " [ ]"));
    return n;
  }

  window.QW = {
    isRepeating, timeOf, matchDay, nextOccurrence, currentOccurrence, resetMinsOf, todayOccurrence, overdueText, nextDue, fmtDue, fmtDeadline,
    effectiveDone, dueAt, freqSummary, freqLabelShort, remindOn, FREQ_LABEL, WD,
    live, undone, catName, doneBox, renderList, renderRead, quickNote, appendNote,
    summaryOf, metaLine, fmtAgo, openMenu, touchNote, bumpRev,
    workClockInfo, mountWorkClock,
    timerOf, timerRunning, fmtElapsed, timerChip, timerControls, startTimerFloat, endTimerFloat, confirmAsk, timerAction, reloadFromDisk, refreshTimerChips,
    NOTIFY_MODES, dueReminders, previousOccurrence, toastMsg, showReminderPopup, startReminderWatcher, applyDoneToText,
    renderEditMini, execFormat,
    enableAltDrag, bindQuickSave, bindPastePlain, applyResolved
  };
})();
