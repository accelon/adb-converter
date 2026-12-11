/* 科判逐筆確認 — CodeMirror 版
 * 資料：kepan-data/meta.js、kepan-data/text.js
 * 依賴：kepan-data/vendor/codemirror.min.js
 */
(function () {
  'use strict';

  var META = window.KEPAN_META;
  var LINES = window.KEPAN_TEXT;
  var boot = document.getElementById('boot');

  function fatal(msg) {
    if (boot) {
      boot.style.display = 'flex';
      boot.innerHTML = '<div class="boot-box"><b>無法啟動</b><br>' + msg + '</div>';
    }
    throw new Error(msg);
  }
  if (!META || !LINES) {
    fatal('找不到 kepan-data/meta.js 或 kepan-data/text.js。<br>請把 HTML 與 kepan-data 資料夾放在同一層，不要只搬 HTML。');
  }
  if (typeof CodeMirror === 'undefined') {
    fatal('找不到 kepan-data/vendor/codemirror.min.js（CodeMirror）。<br>請確認 vendor 資料夾完整。');
  }
  if (META.totalLines !== LINES.length) {
    fatal('資料不一致：meta 說 ' + META.totalLines + ' 行，text 有 ' + LINES.length + ' 行。<br>請重跑 src/kepan_review_build.py。');
  }

  var TOTAL = LINES.length;
  // localStorage 鍵：優先取 meta 內嵌的 lsKey（每本書獨立）；向後相容舊 flat meta 無此欄時退回舊鍵
  var BOOK = META.book || '成佛之道講義';
  var KEY = META.lsKey || 'fuyan.kepan.yl12.v1';
  var CAND = {};
  META.cands.forEach(function (c) { CAND[c.i] = c; });
  var TIER_NAME = { A: '已標記', B: '未標記', C: '未標記', D: '正文列舉', P: '品', M: '手動加入' };
  var MAXLV = 10;
  // 4（2026-12-11 ＃552–＃555）：停止符切下去只剩序號時不切，整行作科文；自動節點依此重算
  var RULE_VERSION = 4;
  // 顯示用修訂號：同一天上線過好幾版，法師靠標題這一個字母就知道自己吃到哪一版（＃550 標籤修正＝e、＃555 全部補上＝f）
  var REV = 'g';

  var state = { dec: {}, manual: [], draft: {}, filter: 'main', cur: null, seed: 0, ruleVersion: 0, author: '' };
  var CHAPTERS = [];
  var curLevel = 6;
  var els = {};
  var cm, curLine = null;
  var lineLv = {};
  var foldMarks = [];
  var expandedWidgets = [];
  var bodyCollapsed = true;
  var treeTimer = null;
  var treeFocus = null, treePending = false;
  var saveTimer = null;

  function $(id) { return document.getElementById(id); }
  function esc(s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }
  function treeLabel(s) {
    s = String(s || '');
    return s.length > 140 ? s.slice(0, 140) + '…' : s;
  }
  function treeText(s) {
    return esc(s).replace(/&lt;原頁 p="([\d\-]+)"\s*\/&gt;/g, '<span class="pref">p.$1</span>');
  }
  // 法師 12-10 裁定（UID 546）：他的科判都帶序號（壹（壹）一（一）1（1）A（A）a（a）等）或「※」；
  // 無記號者＝本文，不納入科判樹與待確認名單。只影響顯示，不刪除任何已存決策（行號不變）。
  var MK_RX = [
    /^[甲乙丙丁戊己庚辛壬癸]、/,
    /^[（(][甲乙丙丁戊己庚辛壬癸][）)]/,
    /^[壹貳參肆伍陸柒捌玖拾]+、/,
    /^[（(][壹貳參肆伍陸柒捌玖拾]+[）)]/,
    /^[一二三四五六七八九十]+、/,
    /^[（(][一二三四五六七八九十]+[）)]/,
    /^\d{1,2}[、.]/,
    /^[（(]\d{1,2}[）)]/,
    /^[A-Za-z][、．]/,
    /^[（(][A-Za-z][）)]/,
    /^※/,
    /^☆/  /* 法師 12-10 裁示（UID 548）：「☆☆」也算記號，「☆☆ 同歸佛道」留在樹上 */
  ];
  function hasMarker(t) {
    t = String(t || '').replace(/^(?:<原頁 p="[\d\-]+"\/>\s*)+/, '');
    for (var k = 0; k < MK_RX.length; k++) if (MK_RX[k].test(t)) return true;
    return false;
  }
  function save() {
    try { localStorage.setItem(KEY, JSON.stringify(state)); } catch (e) {}
  }
  function saveSoon() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(save, 250);
  }
  function load() {
    try {
      var s = JSON.parse(localStorage.getItem(KEY) || 'null');
      if (s && typeof s === 'object') {
        state.dec = s.dec || {};
        state.manual = Array.isArray(s.manual) ? s.manual : [];
        state.draft = s.draft || {};
        state.filter = s.filter || 'main';
        state.cur = (typeof s.cur === 'number') ? s.cur : null;
        state.seed = s.seed || 0;
        state.ruleVersion = s.ruleVersion || 0;
        if (typeof s.author === 'string') state.author = s.author;
      }
    } catch (e) {}
  }
  var toastTimer = null;
  function toast(msg) {
    var t = $('toast');
    t.textContent = msg; t.className = 'on';
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { t.className = ''; }, 2400);
  }

  function tierOf(i) {
    if (state.manual.indexOf(i) >= 0) return 'M';
    return CAND[i] ? CAND[i].tier : 'M';
  }
  function queue() {
    var set = {};
    META.cands.forEach(function (c) { set[c.i] = 1; });
    state.manual.forEach(function (i) { set[i] = 1; });
    var f = state.filter, arr = [];
    Object.keys(set).forEach(function (k) {
      var i = +k, tr = tierOf(i), ok = false;
      if (f === 'main') ok = (tr === 'B' || tr === 'C' || tr === 'M');
      else if (f === 'auto') ok = !!(state.dec[i] && state.dec[i].auto);
      else if (f === 'd') ok = (tr === 'D');
      else ok = true;
      if (ok && (f === 'main' || f === 'auto') && !hasMarker(LINES[i] ? LINES[i].t : '')) ok = false;
      if (ok) arr.push(i);
    });
    arr.sort(function (a, b) { return a - b; });
    return arr;
  }
  function isPending(i) {
    var d = state.dec[i];
    if (state.filter === 'auto') return !!(d && d.auto);
    return !d;
  }
  function seedAuto() {
    if (state.seed === 2) return 0;
    var n = 0;
    META.cands.forEach(function (c) {
      if (c.tier !== 'A' && c.tier !== 'P') return;
      if (c.tier !== 'P' && !hasMarker(LINES[c.i] ? LINES[c.i].t : '')) return;
      if (state.dec[c.i]) return;
      var stop = defaultStop(LINES[c.i]);
      state.dec[c.i] = { ok: true, auto: true, stop: stop, level: c.level, head: headFor(c.i, stop) };
      n++;
    });
    state.seed = 2;
    return n;
  }
  function migrateAuto() {
    // 規則版號變更時，自動節點套用新規則；之後手動改的停止符／層級會保留
    if (state.ruleVersion === RULE_VERSION) return;
    Object.keys(state.dec).forEach(function (k) {
      var i = +k, d = state.dec[k];
      if (!d.auto || !CAND[i]) return;
      var stop = defaultStop(LINES[i]);
      d.stop = stop;
      d.level = CAND[i].level;
      d.head = headFor(i, stop);
    });
    state.ruleVersion = RULE_VERSION;
  }
  function inferLevel(t) {
    var rules = [
      [/^[甲乙丙丁戊己庚辛壬癸]、/, 2],
      [/^[壹貳參肆伍陸柒捌玖拾]+、/, 3],
      [/^[（(][壹貳參肆伍陸柒捌玖拾]+[）)]/, 4],
      [/^[一二三四五六七八九十]+、/, 5],
      [/^[（(][一二三四五六七八九十]+[）)]/, 6],
      [/^\d{1,2}[、.]/, 7],
      [/^[（(]\d{1,2}[）)]/, 8]
    ];
    for (var k = 0; k < rules.length; k++) if (rules[k][0].test(t)) return rules[k][1];
    return 6;
  }
  // 法師 12-10 ＃550：第二章「十三、」「十五、」在書裡把頁碼寫成明文「（p.64、p.98）」，
  // 而不是別處那種隱藏的 <原頁 p=".."/> 標記；停止符選「（」時，標籤在頁碼前就斷掉，
  // 畫面上只剩序號。這裡**只在「序號後立刻就是頁碼」時**跳過那一整段頁碼，再往下一個停止符切，
  // 標題就回來了；句子中間／結尾才出現的（p.…）一律不動（免得別頁的標籤被順手改樣）。
  var PAGE_REF_RX = /^（p{1,2}\.[0-9０-９]+(?:[、，,\-–—\s]+p{1,2}\.[0-9０-９]+)*[、，,\-–—\s]*[0-9０-９]*）/;
  var SEQ_ONLY_RX = /^[（(]?([0-9A-Za-z]{1,3}|[〇一二三四五六七八九十佰仟壹貳參肆伍陸柒捌玖拾]{1,4})[）)]?[、.．]\s*$/;
  // 法師 ＃553／＃554／＃555（2026-12-10～11）：「凡是\*有序號而沒有內文的，請全部補上\*」。
  // 現行停止符（：／【／（／《）切下去只剩一個序號時，畫面上就只有「1、」「（一）」「（2）」這種空標題——
  // 序號写成全形括號、後面沒有「、」的（（一）（2））也一樣要算進去。這一條比 SEQ_ONLY_RX 寬，
  // 只用来決定「要不要干脆不切」，不改動任何文字、不刪任何決策（行號不變）。
  var SEQ_BARE_RX = /^[（(]?\s*(?:[0-9０-９]{1,3}|[〇一二三四五六七八九十佰仟壹貳參肆伍陸柒捌玖拾]{1,4}|[A-Za-z]{1,2}|[甲乙丙丁戊己庚辛壬癸])\s*(?:[）)]\s*[、.．。：:，,]?|[、.．])?\s*$/;
  function seqBare(s) {
    s = String(s || '').replace(/<原頁 p="[\d\-]+"\/>/g, '').trim();
    return !!s && SEQ_BARE_RX.test(s);
  }
  function stopIndex(L, stop) {
    if (!stop) return -1;
    var start = 0;
    if (stop === '（' && /^[（(]/.test(L.t)) start = 1;
    else if ((stop === '【' || stop === '《') && L.t.charAt(0) === stop) start = 1;
    var k = L.t.indexOf(stop, start);
    if (stop === '（' && k >= 0 && SEQ_ONLY_RX.test(L.t.slice(0, k))) {
      var m = PAGE_REF_RX.exec(L.t.slice(k));
      if (m) return L.t.indexOf('（', k + m[0].length);   // 跳過頁碼，找下一個（；沒有就回 -1（整行當標題）
    }
    return k;
  }
  function defaultStop(L) {
    // 使用者裁定：有「：」先用「：」；否則【、（、《 取最前面的一個作停止符
    var t = L.t;
    var k = t.indexOf('：');
    if (k >= 0) return '：';
    k = t.indexOf(':');
    if (k >= 0) return ':';
    var syms = ['【', '（', '《'], best = -1, bestSym = '';
    for (var m = 0; m < syms.length; m++) {
      var sym = syms[m], start = 0;
      if (sym === '（' && /^[（(]/.test(t)) start = 1;
      else if ((sym === '【' || sym === '《') && t.charAt(0) === sym) start = 1;
      var p = t.indexOf(sym, start);
      if (p >= 0 && (best < 0 || p < best)) { best = p; bestSym = sym; }
    }
    if (best >= 0) {
      // 切在這裡就只剩序號 ⇒ 不切，整行當標題（法師 ＃555「全部補上」）
      if (seqBare(t.slice(0, best))) return '';
      return bestSym;
    }
    if (L.h && L.t.slice(0, L.h.length) === L.h) {
      var rest = L.t.slice(L.h.length);
      if (rest && '，。；、'.indexOf(rest[0]) >= 0) return rest[0];
    }
    return '';
  }
  function headFor(i, stop) {
    var L = LINES[i];
    if (!L) return '';
    if (stop) {
      var k = stopIndex(L, stop);
      if (k >= 0) return L.t.slice(0, k).trim();
    }
    if (L.h) return L.h;
    return L.t;
  }
  function bodyFor(i, stop) {
    var L = LINES[i];
    if (!L) return '';
    if (stop) {
      var k = stopIndex(L, stop);
      if (k >= 0) return L.t.slice(k + stop.length).trim();
    }
    if (L.h && L.t.slice(0, L.h.length) === L.h) {
      return L.t.slice(L.h.length).replace(/^[：:，。；、\s]+/, '').trim();
    }
    return '';
  }
  function effStop(i) {
    if (state.draft[i] && typeof state.draft[i].stop === 'string') return state.draft[i].stop;
    if (state.dec[i]) return state.dec[i].stop || '';
    return defaultStop(LINES[i]);
  }
  function effLevel(i) {
    if (state.draft[i] && state.draft[i].level) return state.draft[i].level;
    if (state.dec[i] && state.dec[i].level) return state.dec[i].level;
    if (CAND[i] && CAND[i].level) return CAND[i].level;
    return inferLevel(LINES[i].t);
  }
  function levelOf(i) {
    if (state.dec[i] && state.dec[i].ok) return state.dec[i].level;
    if (CAND[i]) return CAND[i].level;
    if (state.manual.indexOf(i) >= 0) return inferLevel(LINES[i].t);
    return 0;
  }

  /* ---------- CodeMirror ---------- */
  cm = CodeMirror(document.getElementById('cmHost'), {
    value: LINES.map(function (L) { return L.t; }).join('\n'),
    lineWrapping: true,
    readOnly: true,
    viewportMargin: 20,
    lineNumbers: false,
    gutters: ['kepan'],
    scrollbarStyle: 'native',
    cursorBlinkRate: -1
  });
  cm.setSize('100%', '100%');

  function buildPageChips() {
    var re = /<原頁 p="([\d\-]+)"\s*\/>/g;
    cm.operation(function () {
      for (var i = 0; i < TOTAL; i++) {
        var t = LINES[i].t, m;
        re.lastIndex = 0;
        while ((m = re.exec(t))) {
          var w = document.createElement('span');
          w.className = 'cm-pref';
          w.textContent = 'p.' + m[1];
          cm.markText(
            { line: i, ch: m.index },
            { line: i, ch: m.index + m[0].length },
            { replacedWith: w, collapsed: true, clearOnEnter: false }
          );
        }
      }
    });
  }
  buildPageChips();

  function decorateLine(i) {
    var L = LINES[i];
    if (!L) return;
    var d = state.dec[i];
    var lv = levelOf(i);
    var old = lineLv[i] || 0;
    if (old && old !== lv) {
      cm.removeLineClass(i, 'background', 'kp-lv' + old);
      cm.removeLineClass(i, 'wrap', 'kp-lv' + old);
    }
    if (lv && old !== lv) {
      cm.addLineClass(i, 'wrap', 'kp-lv' + lv);
      lineLv[i] = lv;
    } else if (!lv) {
      lineLv[i] = 0;
    }
    if (d && !d.ok) {
      cm.addLineClass(i, 'wrap', 'kp-rej');
    } else {
      cm.removeLineClass(i, 'wrap', 'kp-rej');
    }
    // 法師 12-10 方案二：人工按「是」確認的行——淡綠底＋左粗框線，捲回去一眼認得。
    // 走 'background' 層（同 cm-cur 的已驗證做法；'wrap' 落在無基底類的 DIV，CSS 選不到）
    if (d && d.ok && !d.auto) {
      cm.addLineClass(i, 'background', 'kp-mok');
    } else {
      cm.removeLineClass(i, 'background', 'kp-mok');
    }
  }
  function decorateStatic() {
    cm.operation(function () {
      for (var i = 0; i < TOTAL; i++) {
        var L = LINES[i];
        if (L.k === 'p') cm.addLineClass(i, 'wrap', 'cm-page');
        else if (L.k === 'part') cm.addLineClass(i, 'wrap', 'cm-part');
        else if (L.k === 'fig') cm.addLineClass(i, 'wrap', 'cm-fig');
        else if (L.k === 'x') cm.addLineClass(i, 'wrap', 'cm-figtext');
        if (L.dup) cm.addLineClass(i, 'wrap', 'cm-dup');
        if (L.toc) cm.addLineClass(i, 'wrap', 'cm-toc');
      }
    });
  }
  function gutterNode(i) {
    var d = state.dec[i], c = CAND[i], man = state.manual.indexOf(i) >= 0;
    if (!d && !c && !man) return null;
    var n = document.createElement('span');
    if (d) {
      if (d.auto) {
        n.className = 'gm gm-auto';
        n.textContent = '自';
      } else {
        n.className = 'gm ' + (d.ok ? 'gm-ok' : 'gm-no');
        n.textContent = d.ok ? '✓' : '✕';
      }
    } else {
      n.className = 'gm gm-cand';
      n.textContent = (c && c.tag) ? c.tag : (man ? '?' : '');
    }
    return n;
  }
  function setGutter(i) {
    cm.setGutterMarker(i, 'kepan', gutterNode(i));
  }

  /* ---------- 內文收摺 ---------- */
  function keepSet() {
    var keep = {};
    META.cands.forEach(function (c) {
      if (!(state.dec[c.i] && !state.dec[c.i].ok)) keep[c.i] = 1;
    });
    state.manual.forEach(function (i) {
      if (!(state.dec[i] && !state.dec[i].ok)) keep[i] = 1;
    });
    for (var i = 0; i < TOTAL; i++) {
      var L = LINES[i];
      if (L.k === 'p' || L.k === 'fig' || L.dup) keep[i] = 1;
    }
    if (state.cur !== null) keep[state.cur] = 1;
    return keep;
  }
  function clearExpanded() {
    expandedWidgets.forEach(function (w) { w.clear(); });
    expandedWidgets = [];
  }
  function clearFolds() {
    foldMarks.forEach(function (m) { m.clear(); });
    foldMarks = [];
    clearExpanded();
  }
  function addCollapse(a, b) {
    var n = b - a + 1;
    var node = document.createElement('div');
    node.className = 'cm-collapse';
    node.textContent = '▾ 收起內文（' + n + ' 行）';
    var lw;
    node.onclick = function (e) {
      e.preventDefault();
      e.stopPropagation();
      lw.clear();
      var k = expandedWidgets.indexOf(lw);
      if (k >= 0) expandedWidgets.splice(k, 1);
      makeFold(a, b);
      updateCmInfo();
    };
    lw = cm.addLineWidget(a, node, { coverGutter: false, noHScroll: true });
    expandedWidgets.push(lw);
  }
  function makeFold(a, b, hideLabel) {
    if (a > b) return;
    var n = b - a + 1;
    var w = document.createElement('span');
    var mark;
    if (hideLabel) {
      // 目錄：整段消失，連「內文 N 行」標記都不顯示
      w.className = 'cm-toc-hidden';
      w.textContent = '';
    } else {
      w.className = 'cm-fold';
      w.textContent = '內文 ' + n + ' 行（點開）';
      w.onclick = function (e) {
        e.preventDefault();
        e.stopPropagation();
        mark.clear();
        addCollapse(a, b);
        updateCmInfo();
      };
    }
    var from = { line: a, ch: 0 };
    // 只收到本段最後一行的行尾，保留換行，否則下一個科判會被吸到 widget 同一行
    var to = { line: b, ch: cm.getLine(b).length };
    mark = cm.markText(from, to, { collapsed: true, replacedWith: w, clearOnEnter: false });
    foldMarks.push(mark);
  }
  function buildFolds() {
    clearFolds();
    bodyCollapsed = true;
    var keep = keepSet();
    var start = null;
    cm.operation(function () {
      for (var i = 0; i <= TOTAL; i++) {
        var isKeep = (i === TOTAL) || keep[i];
        if (!isKeep && start === null) start = i;
        else if (isKeep && start !== null) {
          var onlyToc = true;
          for (var k = start; k < i; k++) {
            var L = LINES[k];
            if (!(L.toc || (L.k === 'part' && L.t === '目次'))) { onlyToc = false; break; }
          }
          makeFold(start, i - 1, onlyToc);
          start = null;
        }
      }
    });
    updateCmInfo();
    if (state.cur !== null) setCurrentLine(state.cur);
  }
  function expandAll() {
    clearFolds();
    bodyCollapsed = false;
    updateCmInfo();
    cm.refresh();
    if (state.cur !== null) setCurrentLine(state.cur);
  }
  function updateCmInfo() {
    var active = 0;
    foldMarks.forEach(function (m) { if (m.find()) active++; });
    var ex = expandedWidgets.length;
    var txt = TOTAL.toLocaleString() + ' 行 · ' + (bodyCollapsed ? '內文 ' + active + ' 段收摺' : '內文全展開');
    if (ex) txt += ' · ' + ex + ' 段展開';
    $('cmInfo').textContent = txt;
  }

  /* ---------- 畫布定位 ---------- */
  var scrollAnim = null;
  function smoothScrollTo(target) {
    // 法師 12-10 反映「點非後一跳很遠」⇒ 移動改平順捲動（Yap 裁定方案一）
    var sc = cm.getScrollerElement();
    var y0 = sc.scrollTop;
    if (Math.abs(target - y0) < 4) { cm.scrollTo(null, target); return; }
    if (scrollAnim) cancelAnimationFrame(scrollAnim);
    var t0 = Date.now(), dur = 480;
    var step = function () {
      var p = Math.min(1, (Date.now() - t0) / dur);
      var e = 1 - Math.pow(1 - p, 3);
      cm.scrollTo(null, y0 + (target - y0) * e);
      scrollAnim = (p < 1) ? requestAnimationFrame(step) : null;
    };
    scrollAnim = requestAnimationFrame(step);
  }
  function setCurrentLine(i, smooth) {
    if (curLine !== null && curLine !== i) cm.removeLineClass(curLine, 'background', 'cm-cur');
    curLine = i;
    if (i !== null) cm.addLineClass(i, 'background', 'cm-cur');
    if (i === null) return;
    var sc = cm.getScrollerElement();
    var top = Math.max(0, cm.heightAtLine(i, 'local') - sc.clientHeight * 0.32);
    if (smooth) smoothScrollTo(top); else cm.scrollTo(null, top);
  }
  function scrollElIntoTree(el) {
    var box = $('tree');
    if (!el) return;
    var r = el.getBoundingClientRect(), b = box.getBoundingClientRect();
    if (r.top >= b.top - 1 && r.bottom <= b.bottom + 1) return;
    var top = el.offsetTop - box.clientHeight * 0.35;
    box.scrollTop = Math.max(0, top); // 直接定位，長距離不用 smooth（第 4 章會卡）
  }
  function scrollTreeTo(i) {
    var box = $('tree');
    var el = box.querySelector('.tn[data-i="' + i + '"]');
    scrollElIntoTree(el);
  }

  /* ---------- 畫面上方 ---------- */
  function updatePreview() {
    var i = state.cur;
    if (i === null) return;
    var L = LINES[i];
    var stop = $('stopInput').value || '';
    var head = headFor(i, stop);
    var body = bodyFor(i, stop);
    $('pvHead').textContent = head || '（空）';
    $('pvBody').innerHTML = body ? esc(body) : (stop ? '<em>（無內文）</em>' : '<em>（不切，整行作科判）</em>');
  }
  function markPreset() {
    var v = $('stopInput').value;
    var bs = $('presets').querySelectorAll('button');
    for (var k = 0; k < bs.length; k++) {
      bs[k].className = (bs[k].getAttribute('data-s') === v) ? 'sel' : '';
    }
  }
  function updateTop(i) {
    var L = LINES[i], c = CAND[i], d = state.dec[i];
    var q = queue(), pos = q.indexOf(i);
    $('qpos').innerHTML = pos >= 0
      ? '<b>第 ' + (pos + 1) + ' / ' + q.length + ' 筆</b>'
      : '<b>不在目前篩選範圍</b>';
    var tr = tierOf(i);
    $('qtag').textContent = d
      ? (d.auto ? '自動建樹' : (d.ok ? '已確認' : '已排除'))
      : (TIER_NAME[tr] || '');
    $('qtag').style.display = $('qtag').textContent ? '' : 'none';
    var hint = '';
    if (c) {
      hint += c.tag ? ('現有標記：' + c.tag + '（層級 ' + c.level + '）') : ('未標記候選（建議層級 ' + c.level + '）');
    } else if (state.manual.indexOf(i) >= 0) {
      hint += '手動加入';
    }
    if (L.pg) hint += (hint ? ' · ' : '') + L.pg;
    $('qhint').textContent = hint;
    $('stopInput').value = effStop(i);
    curLevel = effLevel(i);
    $('lvVal').textContent = curLevel;
    $('lvAuto').textContent = '自動 ' + ((c && c.level) || inferLevel(L.t));
    markPreset();
    updatePreview();
  }

  function setCur(i, smooth) {
    if (i === null || i < 0 || i >= TOTAL) return;
    state.cur = i;
    updateTop(i);
    setCurrentLine(i, smooth);
    markTreeCur(i);
    updateChapterNav();
    saveSoon();
  }
  function markTreeCur(i) {
    var box = $('tree');
    var old = box.querySelectorAll('.tn.cur');
    for (var k = 0; k < old.length; k++) old[k].classList.remove('cur');
    var el = box.querySelector('.tn[data-i="' + i + '"]');
    if (el) {
      el.classList.add('cur');
      scrollTreeTo(i);
      return;
    }
    // 目前候選還不是節點：把樹捲到最接近的前一個節點，讓法師知道自己在哪一段
    // .tn 依 data-i 遞增排列，用二分搜尋取代 1600+ 節點的線性掃描
    var ns = box.querySelectorAll('.tn');
    var lo = 0, hi = ns.length - 1, best = null;
    while (lo <= hi) {
      var mid = (lo + hi) >> 1, mi = +ns[mid].getAttribute('data-i');
      if (mi <= i) { best = ns[mid]; lo = mid + 1; } else { hi = mid - 1; }
    }
    if (best) scrollElIntoTree(best);
  }
  function chapLabel(t) {
    if (t.indexOf('自序') >= 0) return '自序';
    if (t.indexOf('附錄') >= 0) return '附錄';
    var m = t.match(/^第([一二三四五六七八九十]+)章/);
    if (m) {
      var cn = { '一': 1, '二': 2, '三': 3, '四': 4, '五': 5, '六': 6, '七': 7, '八': 8, '九': 9, '十': 10 };
      return String(cn[m[1]] || m[1]);
    }
    return t.slice(0, 4);
  }
  function buildChapters() {
    if (META.chapters && META.chapters.length) {
      CHAPTERS = META.chapters.map(function (c) { return { i: c.i, label: c.label, title: c.title }; });
    } else {
      CHAPTERS = META.cands.filter(function (c) { return c.tier === 'P'; }).map(function (c) {
        var t = LINES[c.i].t;
        return { i: c.i, label: chapLabel(t), title: t };
      }).sort(function (a, b) { return a.i - b.i; });
    }
    var bar = $('chapterbar');
    bar.innerHTML = '<span class="ch-label">章節</span>';
    CHAPTERS.forEach(function (ch, idx) {
      var b = document.createElement('button');
      b.setAttribute('data-ci', idx);
      b.textContent = ch.label;
      b.title = ch.title;
      b.onclick = function () { jumpToChapter(idx); };
      bar.appendChild(b);
    });
  }
  function updateChapterNav() {
    var ci = -1;
    for (var k = 0; k < CHAPTERS.length; k++) {
      if (state.cur !== null && state.cur >= CHAPTERS[k].i) ci = k;
      else break;
    }
    var bs = $('chapterbar').querySelectorAll('button[data-ci]');
    for (var j = 0; j < bs.length; j++) {
      bs[j].className = (+bs[j].getAttribute('data-ci') === ci) ? 'on' : '';
    }
  }
  function jumpToChapter(ci) {
    var ch = CHAPTERS[ci];
    if (!ch) return;
    var end = (ci + 1 < CHAPTERS.length) ? CHAPTERS[ci + 1].i : TOTAL;
    var q = queue(), target = null;
    for (var k = 0; k < q.length; k++) {
      if (q[k] >= ch.i && q[k] < end) { target = q[k]; break; }
    }
    if (target === null) {
      target = ch.i;
      toast('本章在此範圍沒有候選，已跳到章首');
    }
    setCur(target);
  }
  function selectLine(i) {
    var L = LINES[i];
    if (!L || L.k === 'p' || L.k === 'fig' || L.toc) return;
    if (!CAND[i] && state.manual.indexOf(i) < 0) {
      state.manual.push(i);
      state.manual.sort(function (a, b) { return a - b; });
      decorateLine(i);
      setGutter(i);
      renderProgress();
    }
    setCur(i);
  }

  /* ---------- 決策 ---------- */
  function paintLine(i) {
    decorateLine(i);
    setGutter(i);
  }
  function decide(ok) {
    var i = state.cur;
    if (i === null) return;
    var stop = $('stopInput').value || '';
    var lv = curLevel || 6;
    state.dec[i] = { ok: ok, stop: stop, level: lv, head: headFor(i, stop), auto: false };
    delete state.draft[i];
    paintLine(i);
    scheduleTree(i);
    renderProgress();
    // 法師 12-10 方案（UID 548）：點「是／非」只記錄並就地強調，**不再立刻跳下一筆**；
    // 要往下走請按 Space／「下一筆待定」，改平順捲動，不再一跳很遠、難找回原處。
    saveSoon();
    toast(ok ? '已標「是」（本筆高亮）· 按 Space／「下一筆待定」往下'
             : '已標「非」· 按 Space／「下一筆待定」往下');
  }
  function advance(from) {
    var q = queue();
    if (!q.length) { setCur(from); return; }
    var pos = q.indexOf(from);
    if (pos < 0) {
      pos = q.length - 1;
      for (var k = 0; k < q.length; k++) {
        if (q[k] > from) { pos = k - 1; break; }
      }
    }
    for (var step = 1; step <= q.length; step++) {
      var j = q[(pos + step + q.length) % q.length];
      if (isPending(j)) { setCur(j, true); return; }
    }
    setCur(from);
    toast('目前範圍已全部確認');
  }
  function prev() {
    var q = queue(); if (!q.length) return;
    var i = state.cur, pos = q.indexOf(i);
    if (pos < 0) pos = 0;
    setCur(q[(pos - 1 + q.length) % q.length], true);
  }
  function skip() {
    // 「下一筆待定」：平順捲動到下一筆尚未決定的（法師 12-10 方案三）
    var q = queue(); if (!q.length) { toast('此範圍沒有可看的條目'); return; }
    var pos = q.indexOf(state.cur);
    if (pos < 0) pos = -1;
    for (var step = 1; step <= q.length; step++) {
      var j = q[(pos + step + q.length) % q.length];
      if (isPending(j)) { setCur(j, true); return; }
    }
    toast('本範圍已全部過濾完');
  }

  /* ---------- 樹 ---------- */
  function scheduleTree(focusI) {
    if (focusI != null) treeFocus = focusI;
    if (treePending) return;
    treePending = true;
    var run = function () {
      treePending = false;
      var f = treeFocus;
      treeFocus = null;
      renderTree(f);
    };
    // 用 requestAnimationFrame 合併同一幀內的連續點擊，讓按鍵反應先回到主執行緒，樹在下一次繪圖重建
    if (window.requestAnimationFrame) requestAnimationFrame(run); else setTimeout(run, 0);
  }
  function renderTree(focusI) {
    var items = [];
    var inTree = {};
    // 已確認（綠）：所有 ok 決策（含 A/P 自動建樹 ＋ 人工按「是」）
    Object.keys(state.dec).forEach(function (k) {
      var i = +k, d = state.dec[k];
      if (!d.ok) return;
      // P（品/章）是章節導航骨架，豁免記號過濾；其餘（含法師手動判定）無記號者依 546 裁定退出樹
      var isP = !!(CAND[i] && CAND[i].tier === 'P');
      if (!isP && !hasMarker(LINES[i] ? LINES[i].t : '')) return;
      items.push({ i: i, lv: d.level, text: headFor(i, d.stop), ok: true, man: !d.auto });
      inTree[i] = 1;
    });
    // 待他確認（棕）：未決的 B/C 候選 ＋ 手動加入未決者
    META.cands.forEach(function (c) {
      if (c.tier !== 'B' && c.tier !== 'C') return;
      if (!hasMarker(LINES[c.i] ? LINES[c.i].t : '')) return;
      if (state.dec[c.i] || inTree[c.i]) return;
      items.push({ i: c.i, lv: effLevel(c.i), text: headFor(c.i, effStop(c.i)), ok: false });
      inTree[c.i] = 1;
    });
    state.manual.forEach(function (i) {
      if (state.dec[i] || inTree[i]) return;
      if (!hasMarker(LINES[i] ? LINES[i].t : '')) return;
      items.push({ i: i, lv: effLevel(i), text: headFor(i, effStop(i)), ok: false });
      inTree[i] = 1;
    });
    items.sort(function (a, b) { return a.i - b.i; });
    var root = { ch: [] }, st = [{ lv: 0, n: root }];
    items.forEach(function (it) {
      while (st.length > 1 && st[st.length - 1].lv >= it.lv) st.pop();
      var node = { i: it.i, text: it.text, lv: it.lv, ok: it.ok, man: it.man, ch: [] };
      st[st.length - 1].n.ch.push(node);
      st.push({ lv: it.lv, n: node });
    });
    var count = 0, nOk = 0, nPend = 0, html = '<div class="root">《' + esc(BOOK) + '》</div>';
    (function rec(list, prefix, depth) {
      list.forEach(function (n, idx) {
        var num = prefix ? prefix + '.' + (idx + 1) : String(idx + 1);
        count++; if (n.ok) nOk++; else nPend++;
        html += '<div class="tn ' + (n.ok ? (n.man ? 'ok mok' : 'ok') : 'pend') + (n.i === state.cur ? ' cur' : '') + '" data-i="' + n.i + '" style="padding-left:' + (6 + (depth - 1) * 13) + 'px" title="' + (n.ok ? (n.man ? '法師已手動確認' : '自動建樹') : '待確認') + ' · 層級 ' + n.lv + '">'
          + '<span class="num">' + num + '</span>'
          + '<span class="lv kpb-lv' + n.lv + '">L' + n.lv + '</span>'
          + '<span class="t">' + treeText(treeLabel(n.text || '（無標題）')) + '</span></div>';
        rec(n.ch, num, depth + 1);
      });
    })(root.ch, '', 1);
    if (!count) {
      html += '<div class="empty">尚無節點<br><span>按「✓ 是科判」後，這裡會即時長出樹</span></div>';
    }
    var box = $('tree');
    box.innerHTML = html;
    $('treeCount').textContent = '已確認 ' + nOk + ' · 待確認 ' + nPend;
    if (focusI != null) scrollTreeTo(focusI);
  }
  function renderProgress() {
    var auto = 0, ok = 0, no = 0;
    Object.keys(state.dec).forEach(function (k) {
      var d = state.dec[k];
      if (d.auto) auto++;
      else if (d.ok) ok++;
      else no++;
    });
    var q = queue(), und = 0;
    q.forEach(function (i) { if (isPending(i)) und++; });
    $('prog').textContent = '自動 ' + auto + ' · 手動 ✓ ' + ok + ' · ✕ ' + no + ' ｜ 本範圍未決 ' + und;
  }

  /* ---------- 篩選 ---------- */
  function setFilter(f) {
    state.filter = f;
    var bs = $('filters').querySelectorAll('button');
    for (var k = 0; k < bs.length; k++) bs[k].className = (bs[k].getAttribute('data-f') === f ? 'sel' : '');
    renderProgress();
    var q = queue();
    if (!q.length) return;
    var target = state.cur;
    if (target === null || q.indexOf(target) < 0) {
      target = null;
      for (var j = 0; j < q.length; j++) if (isPending(q[j])) { target = q[j]; break; }
      if (target === null) target = q[0];
    }
    setCur(target);
  }

  /* ---------- 匯出／匯入 ---------- */
  function buildExport() {
    var out = {
      version: 4,
      book: META.book,
      source: META.source,
      exportedAt: new Date().toISOString(),
      author: state.author || '',
      counts: {},
      decisions: [],
      rejected: [],
      undecided: [],
      manual: state.manual.slice(),
      byTier: {}
    };
    var all = (function () {
      var set = {};
      META.cands.forEach(function (c) { set[c.i] = 1; });
      state.manual.forEach(function (i) { set[i] = 1; });
      return Object.keys(set).map(Number).sort(function (a, b) { return a - b; });
    })();
    all.forEach(function (i) {
      var L = LINES[i], d = state.dec[i], tr = tierOf(i);
      if (!out.byTier[tr]) out.byTier[tr] = { confirmed: 0, rejected: 0, undecided: 0, auto: 0 };
      if (!d) { out.undecided.push(i); out.byTier[tr].undecided++; return; }
      if (!d.ok) { out.rejected.push({ line: i, by: out.author }); out.byTier[tr].rejected++; return; }
      out.decisions.push({
        line: i,
        page: L.pg || '',
        tag: CAND[i] ? (CAND[i].tag || '') : '',
        tier: tr,
        auto: !!d.auto,
        by: out.author,
        stop: d.stop || '',
        level: d.level,
        text: headFor(i, d.stop),
        raw: L.t
      });
      out.byTier[tr].confirmed++;
      if (d.auto) out.byTier[tr].auto++;
    });
    out.counts = {
      confirmed: out.decisions.length,
      auto: out.decisions.filter(function (x) { return x.auto; }).length,
      rejected: out.rejected.length,
      undecided: out.undecided.length
    };
    return out;
  }
  function downloadText(text) {
    var blob = new Blob([text], { type: 'application/json' });
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = '科判確認-' + BOOK + '.json';
    document.body.appendChild(a); a.click();
    setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 500);
  }
  function closeExport() { $('exportModal').hidden = true; }
  function exportJSON() {
    var out = buildExport();
    var text = JSON.stringify(out, null, 1);
    $('exportText').value = text;
    $('exportInfo').textContent = '確認 ' + out.counts.confirmed + '（自動 ' + out.counts.auto + '） · 排除 ' + out.counts.rejected + ' · 未決 ' + out.counts.undecided + ' · ' + Math.round(text.length / 1024) + ' KB';
    $('exportModal').hidden = false;
    downloadText(text); // 瀏覽器若擋下載，仍可用「複製 JSON」
    toast('已產生 JSON；若沒下載，請用「複製 JSON」');
  }
  function copyExport() {
    var ta = $('exportText');
    ta.focus(); ta.select();
    toast('已選取；按 Ctrl+C 或允許複製');
    var ok = false;
    try { ok = document.execCommand('copy'); } catch (e) {}
    if (ok) { toast('已複製 JSON'); return; }
    if (navigator.clipboard) {
      navigator.clipboard.writeText(ta.value).then(function () {
        toast('已複製 JSON');
      }).catch(function () {});
    }
  }
  function importJSON(file) {
    var r = new FileReader();
    r.onload = function () {
      try {
        var j = JSON.parse(r.result);
        var nd = {}, n = 0;
        if (typeof j.author === 'string' && j.author) {
          state.author = j.author;
          var _ai = $('authorInput'); if (_ai) _ai.value = j.author;
        }
        if (Array.isArray(j.decisions)) {
          j.decisions.forEach(function (d) {
            if (typeof d.line === 'number') {
              nd[d.line] = { ok: true, auto: !!d.auto, stop: d.stop || '', level: d.level || 6, head: d.text || '' };
              n++;
            }
          });
        }
        if (Array.isArray(j.rejected)) {
          j.rejected.forEach(function (item) {
            var i = (item && typeof item === 'object') ? item.line : item;
            if (typeof i === 'number') { nd[i] = { ok: false, auto: false, stop: '', level: 0, head: '' }; n++; }
          });
        }
        state.dec = nd;
        state.draft = {};
        state.seed = 0; // 重載後補上缺少的 A/P 自動節點
        state.manual = (Array.isArray(j.manual) ? j.manual.filter(function (i) {
          return typeof i === 'number' && i >= 0 && i < TOTAL;
        }) : []).slice();
        Object.keys(nd).forEach(function (k) {
          var i = +k;
          if (!CAND[i] && state.manual.indexOf(i) < 0) state.manual.push(i);
        });
        state.manual.sort(function (a, b) { return a - b; });
        // 重畫所有行
        for (var i = 0; i < TOTAL; i++) {
          if (CAND[i] || state.manual.indexOf(i) >= 0) { decorateLine(i); setGutter(i); }
        }
        renderTree(); renderProgress();
        var q = queue();
        if (q.length) setCur(q[0]);
        save();
        toast('已匯入 ' + n + ' 筆，重新載入…');
        setTimeout(function () { location.reload(); }, 600);
      } catch (e) {
        toast('匯入失敗：檔案格式不符');
      }
    };
    r.readAsText(file, 'utf-8');
  }

  /* ---------- 初始化 ---------- */
  load();
  (function sanitize() {
    Object.keys(state.dec).forEach(function (k) {
      var i = +k;
      if (!(i >= 0 && i < TOTAL)) delete state.dec[k];
    });
    state.manual = state.manual.filter(function (i) { return i >= 0 && i < TOTAL; });
    if (state.cur !== null && !(state.cur >= 0 && state.cur < TOTAL)) state.cur = null;
    if (['main', 'auto', 'd', 'all'].indexOf(state.filter) < 0) state.filter = 'main';
    (META.dups || []).forEach(function (i) { delete state.dec[i]; });
    state.manual = state.manual.filter(function (i) { return (META.dups || []).indexOf(i) < 0; });
  })();
  var seeded = seedAuto();
  migrateAuto();
  buildChapters();

  // 通用 reader：把書名寫進分頁標題與左上標題列（HTML 內為佔位，由資料決定）
  document.title = '科判逐筆確認 · ' + BOOK;
  var titleEl = document.querySelector('#top .title');
  if (titleEl) titleEl.innerHTML = '《' + esc(BOOK) + '》<span>科判逐筆確認</span><span class="kpver" id="kpVer" style="margin-left:8px;font-size:12px;color:var(--dim);font-weight:normal">版本 ' + esc(META.generated || '2026-12-10') + '（' + REV + '）' + (META.adbCode ? '｜書庫 ' + esc(META.adbTime || '') + '／' + esc(META.adbCode) : '') + '</span>';

  decorateStatic();
  cm.operation(function () {
    META.cands.forEach(function (c) {
      decorateLine(c.i);
      setGutter(c.i);
    });
    state.manual.forEach(function (i) {
      decorateLine(i);
      setGutter(i);
    });
  });
  buildFolds();
  renderTree();
  renderProgress();

  $('filters').addEventListener('click', function (e) {
    var b = e.target.closest('button');
    if (!b) return;
    setFilter(b.getAttribute('data-f'));
    saveSoon();
  });
  $('tree').addEventListener('click', function (e) {
    var n = e.target.closest('.tn');
    if (n) setCur(+n.getAttribute('data-i'));
  });
  cm.getWrapperElement().addEventListener('click', function (e) {
    if (e.target.closest && (e.target.closest('.cm-fold') || e.target.closest('.cm-collapse'))) return;
    if (cm.getSelection()) return;
    var pos = cm.coordsChar({ left: e.clientX, top: e.clientY }, 'window');
    if (!pos) return;
    selectLine(pos.line);
  });
  cm.on('keydown', function (instance, e) {
    if (!$('exportModal').hidden) {
      if (e.key === 'Escape') { e.preventDefault(); closeExport(); }
      return;
    }
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    var k = e.key;
    if (k === 'y' || k === 'Y' || k === 'Enter') { e.preventDefault(); decide(true); }
    else if (k === 'n' || k === 'N') { e.preventDefault(); decide(false); }
    else if (k === ' ') { e.preventDefault(); skip(); }
    else if (k === 'ArrowUp' || k === 'ArrowLeft') { e.preventDefault(); prev(); }
  });

  $('presets').addEventListener('click', function (e) {
    var b = e.target.closest('button');
    if (!b) return;
    $('stopInput').value = b.getAttribute('data-s');
    if (state.cur !== null) {
      state.draft[state.cur] = state.draft[state.cur] || {};
      state.draft[state.cur].stop = $('stopInput').value;
    }
    markPreset(); updatePreview();
    onStopEdited();
    saveSoon();
  });
  $('stopInput').addEventListener('input', function () {
    if (state.cur === null) return;
    state.draft[state.cur] = state.draft[state.cur] || {};
    state.draft[state.cur].stop = $('stopInput').value;
    markPreset(); updatePreview();
    onStopEdited();
    saveSoon();
  });
  function onStopEdited() {
    var i = state.cur;
    var d = state.dec[i];
    if (d && d.ok) {
      d.stop = $('stopInput').value || '';
      d.head = headFor(i, d.stop);
      clearTimeout(treeTimer);
      treeTimer = setTimeout(function () { renderTree(i); }, 120);
    }
  }
  function setLevel(v) {
    v = Math.max(1, Math.min(MAXLV, v));
    curLevel = v;
    $('lvVal').textContent = v;
    if (state.cur === null) return;
    state.draft[state.cur] = state.draft[state.cur] || {};
    state.draft[state.cur].level = v;
    var d = state.dec[state.cur];
    if (d && d.ok) {
      d.level = v;
      d.head = headFor(state.cur, d.stop);
      decorateLine(state.cur);
      scheduleTree(state.cur);
    }
    saveSoon();
  }
  $('lvMinus').addEventListener('click', function () { setLevel(curLevel - 1); });
  $('lvPlus').addEventListener('click', function () { setLevel(curLevel + 1); });
  $('btnYes').addEventListener('click', function () { decide(true); });
  $('btnNo').addEventListener('click', function () { decide(false); });
  $('btnSkip').addEventListener('click', skip);
  $('btnPrev').addEventListener('click', prev);
  $('btnExport').addEventListener('click', exportJSON);
  $('btnDownloadExport').addEventListener('click', function () { downloadText($('exportText').value); toast('已觸發下載'); });
  $('btnCopyExport').addEventListener('click', copyExport);
  $('btnCloseExport').addEventListener('click', closeExport);
  $('btnImport').addEventListener('click', function () { $('fileImport').click(); });
  $('fileImport').addEventListener('change', function (e) {
    if (e.target.files && e.target.files[0]) importJSON(e.target.files[0]);
    e.target.value = '';
  });
  var authorInput = $('authorInput');
  if (authorInput) {
    authorInput.value = state.author || '';
    authorInput.addEventListener('input', function () {
      state.author = authorInput.value.trim().slice(0, 24);
      saveSoon();
    });
  }
  var kpVer = $('kpVer');
  if (kpVer) kpVer.textContent = '版本 ' + (META.generated || '2026-12-10') + '（' + REV + '）' + (META.adbCode ? '｜書庫 ' + (META.adbTime || '') + '／' + META.adbCode : '');
  $('btnCollapse').addEventListener('click', function () { buildFolds(); toast('內文已收摺'); });
  $('btnExpand').addEventListener('click', function () { expandAll(); toast('內文已全部展開'); });

  document.addEventListener('click', function (e) {
    var b = e.target && e.target.closest ? e.target.closest('button') : null;
    if (b) b.blur();
  });
  document.addEventListener('keydown', function (e) {
    if (!$('exportModal').hidden) {
      if (e.key === 'Escape') { e.preventDefault(); closeExport(); }
      return;
    }
    var tag = (e.target.tagName || '').toLowerCase();
    if (tag === 'input' || tag === 'select' || tag === 'textarea') {
      if (e.key === 'Enter' && e.target.id === 'stopInput') { e.preventDefault(); decide(true); }
      return;
    }
    if (tag === 'button' && (e.key === 'Enter' || e.key === ' ')) return;
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    var k = e.key;
    if (k === 'y' || k === 'Y' || k === 'Enter') { e.preventDefault(); decide(true); }
    else if (k === 'n' || k === 'N') { e.preventDefault(); decide(false); }
    else if (k === ' ') { e.preventDefault(); skip(); }
    else if (k === 'ArrowUp' || k === 'ArrowLeft') { e.preventDefault(); prev(); }
  });
  window.addEventListener('beforeunload', save);

  if (state.filter) setFilter(state.filter); else setFilter('main');
  if (state.cur !== null && state.dec[state.cur]) advance(state.cur);
  if (boot) boot.style.display = 'none';
  if (seeded) toast('已自動建樹 ' + seeded + ' 個節點；待確認 ' + queue().length + ' 筆');
  cm.refresh();

  window.__kepan = {
    state: state, cm: cm, META: META, LINES: LINES, queue: queue, buildExport: buildExport,
    importJSON: importJSON, save: save,
    folds: function () { return foldMarks; }, renderTree: renderTree, renderProgress: renderProgress,
    setFilter: setFilter, setCur: setCur, decorateLine: decorateLine, setGutter: setGutter,
    buildFolds: buildFolds, expandAll: expandAll
  };
})();