/**
 * 版面與 wiring：欄寬、分隔線、分頁切換、進階模式、boot。
 *
 * Split out of viewer.ts (ACCELON26-HANDOVER 3.2). Shared state is read from
 * ./viewer and the other split modules as ESM live bindings; a module OWNS the
 * state it declares, and other modules get/set it through that module's exports.
 */
import { $, currentFile, docs, fmtInt, lastOpen, mapper, openFile, opening, reader, session, setJumpLineHook, setStatus, tokens, statusText } from './viewer';
import { type AdbSource } from './adb';
import { DOCFS_DEFAULT, EDIT_SIZE_LIMIT, applySideFonts, autoFitFont, boundsOfRealm, ctxOf, docActive, docSession, docTabs, ensurePage, enterEdit, exitEdit, fitDebugInfo, flushEdit, glyphsEnabled, setGlyphsEnabled, hardBreaksOn, lastDocLines, lastFit, lastLink, lineTipEnabled, pageBounds, pagerLog, readDocFont, readSideFont, openHistoryPage, pageMarksOn, rememberDocSelection, renderDoc, renderDocTabs, renderRawOn, rerenderDoc, saveLastReadNow, setDocFont, setHardBreaks, setLineTip, setPageMarks, setRenderRaw, setSideFont, setSimMode, setSharedDocTabs, staleRenderCount, tabDbIds, trailAnchorVa, setTermMode, setTrailMax, sharedDocTabsOn, simModeOf, stepFontSize, syncFontButtons, termModeOf, trailMaxOf } from './doc-pane';
import { renderTextPane } from './text-pane';
import { cursorNode, initEntryLinks, lastReveal, nodeLabelOf, pinnedHit, revealCursorInTree, revealHit, showLine } from './link';
import { formatAddress, parseAddress, type PosMap } from './posmap';
import { addressAtLine, convertText, initMap, mapPosMap, mapState, renderMap } from './map-pane';
import { initNoteLinks, notePagesOf } from './notes';
import { initTableDownload } from './tbl-download';
import { PARALLEL_DBS, initParallelSegments, openSegment, segmentVa } from './parallel';
import { appendTokenRows, renderDocs, renderHeader, renderMeta, renderResources, renderRevisions, renderTokens, showToken, tokenList, tokenOffset, vapaProbe } from './panes';
import { collapseDirTree, dirActive, dirError, dirLoading, dirTrees, hitTotal, renderDirTree, renderFolio, renderFreq, renderGlossary, renderConcept, renderJump, jumpByQuery, jumpByTocPath, jumpByTocIndex, isTocPathQuery, isTocIndexQuery, renderLatin, renderTerms, selectDirTree, selectFreqTree, syncTreeTabs, treePhases, growTreeFully, treeSnapshot } from './scopes';
import { SNIPPET_LIMIT, lastQuery, lastResult, renderSnippets, repaintSummary, runSearch, searchSeq, showMoreSnippets, snippetScope, snippetShown } from './summary';
import { getExpandMode, setExpandMode } from './expand';
import { backendKind, goQueryCount, lastGoAnswer } from './backend';
import { list as listSaved, add as addSaved, remove as removeSaved, clear as clearSaved, isPosition } from './saved-inputs';
import { fusionViewEnabled, setFusionView, hasFusionTag, initFusion, disposeFusion } from './fusion-view';
import { isDictDb } from './db-kind';
import { BOOK_CATALOG, WORK_CATALOG, bookById, findBooks, resolveBook, findWorks, resolveWork, workById, worksOfBook } from './book-catalog';
import { resolveDocCtx } from './doc-ctx';
import { parsePageCite } from './page-cite';
import { looksLikeQuote } from './page-alias';
import { parseNoteQuery } from './note-label';
import { parseWildcard } from './wildcard';
import { allSearchMode, closeSearchAll, initSearchAll, openSearchAll, runSearchAll, searchAllState, setAllSearchMode, stopSearchAll } from './allsearch';
import { dictLookupAt, dictPaneState, initDictPane } from './dict-pane';
import { initLexPane } from './lex-pane';
import { setLexHooks } from './lex-hooks';
import { listDicts, type DictListEntry } from './dict-lookup';
import { dictOnlyIsdict, dictOrder, orderByFile, setDictOnlyIsdict, setDictOrder } from './dict-settings';
import { setDictHooks } from './dict-hooks';
import { initTour, openTourMenu, play as playTour, startTour, stopTour, tourState } from './tour';
import { toggleInspect } from './inspect';
import { getUserId, setUserId } from './user-id';
import { desktopLaunchAdb, desktopRevealInFolder, desktopSources } from './host';
import {
  BODY_KEY, GROUP_ID, GROUP_TAGS, STRUCTURAL_TAGS, activeDb, bodyStyleOf, counts as tagStyleCounts,
  defaultFontOf, entryOf, fontFamilyOf, memberIndex, notifyTagStyles, onActiveDbChange,
  onTagStyleChange, rampColor, resetTagStyles, setEntry, type TagStyle,
} from './tag-style';
import {
  exportSettingsFile, importSettingsFile, initSettings as initTagSettings, installedFonts,
  saveSettingsSoon, settingsError, settingsLocation, settingsVersion,
} from './settings';
import { tagChromaIndex } from './render_accelon3';
import { renderSanskritDemo } from './siddham-demo';
import { nodeOwningVa, type TreeNode } from './search';

// -------------------------------------------------------------------- wiring
/**
 * Column widths: default left / middle / right = 25 / 50 / 25 (percent), but the
 * RIGHT column starts hidden — the token pane is only needed once you look
 * something up. Dragging a splitter below MIN_SIDE (15%) hides that side;
 * the header buttons toggle them. Everything is stored in localStorage.
 */
const COLS_KEY = 'accelon26.cols.v2';

const MIN_SIDE = 15;

const MAX_SIDE = 60;

const DEFAULT_COLS = { left: 25, right: 25 };

/** 中間欄的下限；兩側相加超過時按比例縮，免得 grid 出現負的 fr。 */
const CENTER_MIN = 20;

/**
 * 一個側欄的寬度有兩份：現在顯示的（0＝收起）與**上一次顯示時真的用過的寬度**。
 * 作者 2026-10：按 ◧／◨ 收起再打開要回到「上回調整的寬度」，不是回到 25% 預設。
 */
type Cols = { left: number; right: number; last: { left: number; right: number } };

function readCols(): Cols {
  try {
    const raw = JSON.parse(localStorage.getItem(COLS_KEY) ?? '');
    if (typeof raw?.left === 'number' && typeof raw?.right === 'number') {
      // 舊格式（沒有 last）就用存下來的寬度當「上回的寬度」——那正是讀者調過的值
      const shown = (side: 'left' | 'right') =>
        (raw[side] >= MIN_SIDE ? Math.min(MAX_SIDE, raw[side]) : DEFAULT_COLS[side]);
      return {
        left: raw.left,
        right: raw.right,
        last: {
          left: typeof raw?.last?.left === 'number' ? raw.last.left : shown('left'),
          right: typeof raw?.last?.right === 'number' ? raw.last.right : shown('right'),
        },
      };
    }
  } catch { /* fall through to defaults */ }
  return { left: DEFAULT_COLS.left, right: DEFAULT_COLS.right, last: { ...DEFAULT_COLS } };
}

/** 把兩側寬度寫進 CSS 變數（中間欄至少 CENTER_MIN；收起的側欄記 0）。回傳實際生效的值。 */
function layoutCols(left: number, right: number) {
  let l = left < MIN_SIDE ? 0 : left;
  let r = right < MIN_SIDE ? 0 : right;
  const room = 100 - CENTER_MIN;
  if (l + r > room && l + r > 0) {
    const k = room / (l + r);
    l = Math.floor(l * k);
    r = Math.floor(r * k);
  }
  const root = document.documentElement.style;
  root.setProperty('--left', l + 'fr');
  root.setProperty('--right', r + 'fr');
  root.setProperty('--center', (100 - l - r) + 'fr');
  ($('#toggleLeft') as HTMLButtonElement).classList.toggle('off', l === 0);
  ($('#toggleRight') as HTMLButtonElement).classList.toggle('off', r === 0);
  return { l, r };
}

function applyCols() {
  // persist on first run so the setting exists even before the user drags
  if (localStorage.getItem(COLS_KEY) === null) {
    localStorage.setItem(COLS_KEY, JSON.stringify({ ...DEFAULT_COLS, last: { ...DEFAULT_COLS } }));
  }
  const { left, right } = readCols();
  layoutCols(left, right);
}

function saveCols(left: number, right: number) {
  // anything below the minimum is stored as 0, i.e. hidden — so the persisted
  // state and the rendered state always agree
  const norm = (v: number) => (v < MIN_SIDE ? 0 : Math.min(MAX_SIDE, v));
  const l = norm(left);
  const r = norm(right);
  // 0 不代表「讀者要的寬度是 0」：收起時保留上一次顯示的寬度，打開才回得去
  const prev = readCols();
  const last = { left: l || prev.last.left, right: r || prev.last.right };
  localStorage.setItem(COLS_KEY, JSON.stringify({ left: l, right: r, last }));
  applyCols();
}

function setSide(side: 'left' | 'right', visible: boolean) {
  const c = readCols();
  if (visible) {
    // 顯示時回到「上回調整的寬度」（作者 2026-10），沒有記錄才用預設
    const shown = Math.min(MAX_SIDE, Math.max(MIN_SIDE, c.last[side] || DEFAULT_COLS[side]));
    if (side === 'left') c.left = shown;
    else c.right = shown;
  } else if (side === 'left') c.left = 0;
  else c.right = 0;
  saveCols(c.left, c.right);
}

/** 雙擊分隔線＝那一側回到預設寬度（不是回到上回的寬度）。 */
function resetSide(side: 'left' | 'right') {
  const c = readCols();
  if (side === 'left') saveCols(DEFAULT_COLS.left, c.right);
  else saveCols(c.left, DEFAULT_COLS.right);
}

function toggleSide(side: 'left' | 'right') {
  const c = readCols();
  setSide(side, (side === 'left' ? c.left : c.right) < MIN_SIDE);
}

/** Drag a splitter; returns the new percentage for that side. */
function attachSplitter(el: HTMLElement, side: 'left' | 'right') {
  let dragging = false;
  let startX = 0;
  let startPct = 0;
  const pctOfDrag = (clientX: number) => {
    const dxPct = ((clientX - startX) / window.innerWidth) * 100;
    // dragging the right-hand splitter to the right shrinks the right column
    const raw = side === 'left' ? startPct + dxPct : startPct - dxPct;
    return Math.max(0, Math.min(MAX_SIDE, raw));
  };
  el.addEventListener('pointerdown', (ev) => {
    dragging = true;
    startX = ev.clientX;
    const c = readCols();
    startPct = side === 'left' ? c.left : c.right;
    el.setPointerCapture(ev.pointerId);
    el.classList.add('dragging');
    document.body.classList.add('colDragging');
    ev.preventDefault();
  });
  el.addEventListener('pointermove', (ev) => {
    if (!dragging) return;
    const pct = pctOfDrag(ev.clientX);
    // live preview; below the minimum the side visually collapses
    const shown = pct < MIN_SIDE ? 0 : pct;
    const c = readCols();
    if (side === 'left') layoutCols(shown, c.right);
    else layoutCols(c.left, shown);
  });
  const finish = (ev: PointerEvent) => {
    if (!dragging) return;
    dragging = false;
    el.classList.remove('dragging');
    document.body.classList.remove('colDragging');
    try { el.releasePointerCapture(ev.pointerId); } catch { /* already released */ }
    const pct = pctOfDrag(ev.clientX);
    // below 15% → snap shut (hidden), otherwise keep the dragged width
    const value = pct < MIN_SIDE ? 0 : Math.round(pct);
    const c = readCols();
    // 存「實際畫出來的」寬度：中間欄的 20% 下限可能把拖曳值縮小，兩者不能走鐘
    const eff = layoutCols(side === 'left' ? value : c.left, side === 'left' ? c.right : value);
    saveCols(eff.l, eff.r);
  };
  el.addEventListener('pointerup', finish);
  el.addEventListener('pointercancel', finish);
  // double click = reset that side to the default width (NOT the last width)
  el.addEventListener('dblclick', () => resetSide(side));
}

/**
 * Switch the tab of ONE column. The two columns have independent tab sets
 * (left: 全文搜尋 / token; right: 目錄 / META / 容量 / 文件 / 圖片), so the tab
 * name alone is ambiguous and a column selector is required.
 */
function showTab(name: string, col: 'left' | 'right' = 'left') {
  const root = col === 'left' ? $('#colLeft') : $('#colRight');
  if (!root) return;
  // A tab this database does not declare (e.g. 頻次 when there is no `s="*u=…"`
  // tree) is hidden and must never become the active pane.
  const btn = root.querySelector<HTMLElement>(`.tabBtn[data-tab="${name}"]`);
  if (btn && (btn.hidden || getComputedStyle(btn).display === 'none')) return;
  root.querySelectorAll('.tabBtn').forEach((b) => b.classList.toggle('active', (b as HTMLElement).dataset.tab === name));
  root.querySelectorAll('.tabPane').forEach((p) => p.classList.toggle('active', (p as HTMLElement).dataset.tab === name));
  // the right column's 文字內容 pane draws itself (text-pane owns that rendering)
  if (col === 'right' && name === 'text') void renderTextPane();
  if (col === 'right' && name === 'heat') void renderHeatTab();
  if (col === 'right' && name === 'revisions') void renderRevisions();
  // 圖片清單跟著「當前庫」走（2026-11-13，陳裕文）：切庫時 refreshAll 只重畫當前分頁，
  // 沒有這條就一直留著上一庫的縮圖。renderResources 內部有「同庫不重畫」的快取。
  if (col === 'right' && name === 'images') void renderResources();
  // left panes are built on demand: each one walks its own tree/attribute table
  if (col === 'left') {
    if (name === 'freq') void renderFreq();
    else if (name === 'terms') void renderTerms();
    else if (name === 'folio') void renderFolio();
    else if (name === 'jump') void renderJump();
    else if (name === 'map') void renderMap().catch((e) => {
      console.error('map pane failed', e);
      setStatus('對照表讀取失敗：' + String((e as Error)?.message ?? e), 'err');
    });
    else if (name === 'bookmark') void renderBookmarks();
    else if (name === 'latin') void renderLatin();
    else if (name === 'glossary') void renderGlossary();
    else if (name === 'concept') void renderConcept();
  }
}

// ------------------------------------------------------------------ advanced mode
/**
 * Advanced mode reveals the token browser (left) and everything except the
 * directory (right). The default is the reader's view: search summaries, the
 * document, and this database's default directory tree.
 */
const ADV_KEY = 'accelon26.advanced';

let advanced = false;

function readAdvanced(): boolean {
  return localStorage.getItem(ADV_KEY) === '1';
}

/** The left tab a reader lands on: the first shown tab that is not 進階-only. */
function defaultLeftTab(): string {
  const btns = [...document.querySelectorAll<HTMLElement>('#colLeft .tabBtn')];
  const first = btns.find((b) => getComputedStyle(b).display !== 'none' && !b.classList.contains('advOnly'));
  return first?.dataset.tab ?? 'dir';
}

/**
 * 繁簡通檢（作者 2026-10）：**系統級**開關，對所有 adb 生效（存 localStorage）。
 * 開著時，查詢的每個漢字都會換成它那一組的所有寫法（繁／簡／異體），
 * posting 取聯集 —— 見 `variants.ts` 與 `SearchSession.lookup()`。
 */
const VAR_KEY = 'accelon26.variants';

function readVariants(): boolean {
  return localStorage.getItem(VAR_KEY) === '1';
}

function setVariants(on: boolean) {
  setVariantSearch(on);
  localStorage.setItem(VAR_KEY, on ? '1' : '0');
  updateSettingsUi();
  // 已經有查詢就重跑一次，讓讀者立刻看到差別（沒有查詢就只更新開關）
  if (lastQuery) void runSearch(lastQuery);
  const lt = $('#colLeft .tabBtn.active') as HTMLElement | null;
  if (lt && !lt.hidden) showTab(lt.dataset.tab!, 'left');
}

/** 開機時只還原設定，不重跑查詢 */
function initVariants(): void {
  setVariantSearch(readVariants());
  updateSettingsUi();
}

function toggleVariants(): boolean {
  setVariants(!variantSearchOn());
  return variantSearchOn();
}

// -------------------------------------------------- 查不到時自動通檢（設置）
const VAR_AUTO_KEY = 'accelon26.variantAuto';

/** 預設開：localStorage 沒寫過就是開（只有明確存 '0' 才關） */
function readVariantAuto(): boolean {
  return localStorage.getItem(VAR_AUTO_KEY) !== '0';
}

function applyVariantAuto(on: boolean) {
  setVariantAuto(on);
  localStorage.setItem(VAR_AUTO_KEY, on ? '1' : '0');
  updateSettingsUi();
}

/** 開機還原自動通檢設定 */
function initVariantAuto(): void {
  setVariantAuto(readVariantAuto());
}

// ---- 閱讀態假光標樣式（粗細/顏色，作者 2026-11-24）----
const CARET_W_KEY = 'accelon26.caretW';
const CARET_C_KEY = 'accelon26.caretColor';
function caretW(): number { const v = Number(localStorage.getItem(CARET_W_KEY)); return v >= 1 && v <= 8 ? v : 2; }
function caretColor(): string { try { return localStorage.getItem(CARET_C_KEY) || ''; } catch { return ''; } }   // ''＝跟主題(--accent)
function applyCaretStyle(): void {
  const root = document.documentElement.style;
  root.setProperty('--caret-w', caretW() + 'px');
  const c = caretColor();
  if (c) root.setProperty('--caret-color', c); else root.removeProperty('--caret-color');
}
function setCaretW(px: number): void { try { localStorage.setItem(CARET_W_KEY, String(px)); } catch { /* 私密 */ } applyCaretStyle(); }
function setCaretColor(hex: string): void { try { if (hex) localStorage.setItem(CARET_C_KEY, hex); else localStorage.removeItem(CARET_C_KEY); } catch { /* 私密 */ } applyCaretStyle(); }
/** 開機套用已存的光標粗細/顏色到 CSS 變數。 */
function initCaretStyle(): void { applyCaretStyle(); }

// ---------------------------------------------------------------- 設置（齒輪）
/**
 * 設置彈窗（作者 2026-10）：原本的 🧑‍💻 與「繁簡」按鈕都收進來。
 *
 * 三組設定都立即生效（存在 localStorage）：
 *   介面   —— 進階模式（token 瀏覽／META 等分頁）
 *   繁簡   —— 輸入通檢（查詢時把各寫法合併）、文字顯示（原樣／無損簡體／強制簡體）
 */
let settingsOpen = false;

export function settingsState(): { open: boolean; advanced: boolean; variants: boolean; variantAuto: boolean; simMode: number; caretW: number; caretColor: string } {
  return { open: settingsOpen, advanced, variants: variantSearchOn(), variantAuto: variantAutoOn(), simMode: simModeOf(), caretW: caretW(), caretColor: caretColor() };
}

/**
 * 文字顯示的範例（作者 2026-10）：三種模式各列一行、逐字比較，
 * **不一樣的字**用黃色底線標出來，讓「無損」與「強制」的差別一眼看見；
 * 目前選的那一列會突顯，切換設定時立刻重畫。
 */
const SIM_DEMO = '王后與後代，頭髮乾燥，臺灣的醫生後來又發心。';

function escapeDemo(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function renderSimDemo(mode: 0 | 1 | 2): void {
  const box = $('#simDemo');
  if (!box) return;
  const labels = ['保持原樣', '無損簡體', '強制簡體'];
  const texts = [0, 1, 2].map((m) => toSimplified(SIM_DEMO, m as 0 | 1 | 2));
  const base = [...texts[0]];
  box.innerHTML = texts.map((text, m) => {
    const chars = [...text].map((ch, i) => (ch === base[i] ? escapeDemo(ch) : `<em>${escapeDemo(ch)}</em>`)).join('');
    return `<div class="simRow${m === mode ? ' active' : ''}" data-mode="${m}">`
      + `<span class="simLabel">${labels[m]}</span><span class="simText">${chars}</span></div>`;
  }).join('');
}

/** 把目前設定反映到彈窗（也順便更新齒輪的提示狀態） */
function updateSettingsUi(): void {
  const adv = $('#setAdvanced') as HTMLInputElement | null;
  if (adv) adv.checked = advanced;
  const v = $('#setVariants') as HTMLInputElement | null;
  if (v) v.checked = variantSearchOn();
  const va = $('#setVariantAuto') as HTMLInputElement | null;
  if (va) va.checked = variantAutoOn();
  const pm = $('#setPageMarks') as HTMLInputElement | null;
  if (pm) pm.checked = pageMarksOn();
  const si = $('#setSvgInvert') as HTMLInputElement | null;
  if (si) si.checked = svgInvertOn();
  const gl = $('#setGlyphs') as HTMLInputElement | null;
  if (gl) gl.checked = glyphsEnabled();
  const tm = $('#setTrailMax') as HTMLSelectElement | null;
  if (tm) tm.value = String(trailMaxOf());
  const cw = $('#setCaretW') as HTMLSelectElement | null;
  if (cw) cw.value = String(caretW());
  const cc = $('#setCaretColor') as HTMLInputElement | null;
  if (cc) { const c = caretColor(); cc.value = c || getComputedStyle(document.documentElement).getPropertyValue('--accent').trim() || '#2f6fd0'; }
  const tmode = $('#setTermMode') as HTMLSelectElement | null;
  if (tmode) tmode.value = termModeOf();
  const lt = $('#setLineTip') as HTMLInputElement | null;
  if (lt) lt.checked = lineTipEnabled();
  const jc = $('#setJumpCheat') as HTMLInputElement | null;
  if (jc) jc.checked = jumpCheatOn();
  const sdt = $('#setSharedDocTabs') as HTMLInputElement | null;
  if (sdt) sdt.checked = sharedDocTabsOn();
  const mode = simModeOf();
  document.querySelectorAll<HTMLElement>('#simSeg button').forEach((b) => {
    b.classList.toggle('active', Number(b.dataset.mode) === mode);
  });
  renderSimDemo(mode);
  const stats = $('#setStats');
  if (stats) {
    const st = simplifiedStats();
    const label = mode === 0 ? '原樣' : mode === 1 ? '無損簡體' : '強制簡體';
    stats.textContent = `文字顯示：${label}（表 ${mode === 1 ? st.safe : st.force} 組）`;
  }
  const btn = $('#settingsBtn') as HTMLButtonElement | null;
  if (btn) {
    const custom = advanced || variantSearchOn() || simModeOf() !== 0;
    btn.classList.toggle('on', custom);
    btn.title = custom ? '設置（有不是預設的設定）' : '設置（進階模式、繁簡通檢、文字顯示）';
  }
  const dictOnly = $('#dictOnlyIsdict') as HTMLInputElement | null;
  if (dictOnly) dictOnly.checked = dictOnlyIsdict();
}

function showSettings(open: boolean): void {
  settingsOpen = open;
  const box = $('#settingsBox') as HTMLElement | null;
  const back = $('#settingsBackdrop') as HTMLElement | null;
  if (box) box.hidden = !open;
  if (back) back.hidden = !open;
  if (open) { updateSettingsUi(); setSettingsPane(settingsPane); }
}

export function openSettings(): void {
  showSettings(true);
  ($('#settingsClose') as HTMLElement | null)?.focus();
}

export function closeSettings(): void {
  showSettings(false);
}

/**
 * 設置 → 悉曇 的「在 taisho／wxzj 開啟」按鈕（作者 2026-11-01）：
 * demo 模組只發事件，這裡才 import 整個閱讀器，避免循環 import。
 * `phrase` 有給就把頁面捲到那句話（頁首通常是校注，梵字在下面）。
 */
document.addEventListener('accelon:jump-page', (ev) => {
  const detail = (ev as CustomEvent<{ db?: string; page?: string; label?: string; phrase?: string }>).detail;
  const db = detail?.db || 'taisho';
  const page = detail?.page;
  if (!page) return;
  void (async () => {
    if (!(await readerFor(db))) {
      setStatus('請先開啟 ' + db + '.adb', 'warn');
      return;
    }
    closeSettings();
    const ok = await openInMain(db, { anchor: page, label: detail?.label || page, phrase: detail?.phrase });
    if (!ok) setStatus(db + ' 找不到頁碼 ' + page, 'err');
  })();
});

/** 「閱讀狀態」的名稱（記在 JSON 裡；設定頁下次開啟還看得到，作者 2026-11-01） */
const READ_STATE_NAME_KEY = 'accelon26.readstate.name';

/**
 * 離開 exe 之前存一次「閱讀狀態」（作者 2026-11-01）。
 *
 * 平常不寫任何東西；這是唯一會寫的地方。全部用 localStorage 的同步寫入，
 * 所以視窗正在關閉（WebView2 可能已經不讓頁面做非同步工作）時也寫得進去。
 *
 * 存兩份：
 *   1. `accelon26.openset.v1`：開著哪幾個 adb、哪一個是 active（下次啟動恢復用）
 *   2. `accelon26.lastRead.v1`：目前這一頁的捲動位置與**選取區**（每個檔一份）
 *
 * 由 `beforeunload`／`pagehide`，以及 Wails 的 WindowClosing（Go 端 ExecJS）呼叫。
 * 重複呼叫沒有關係（只是再寫一次同樣的值）。
 */
export function saveOnExit(): void {
  try { writeOpenSetNow(); } catch { /* 記不住就算了，不要擋關窗 */ }
  try { saveLastReadNow({ view: true }); } catch { /* 同上 */ }
}

function initSettings(): void {
  ($('#settingsBtn') as HTMLButtonElement | null)?.addEventListener('click', () => openSettings());
  ($('#settingsClose') as HTMLElement | null)?.addEventListener('click', () => closeSettings());
  ($('#settingsDone') as HTMLElement | null)?.addEventListener('click', () => closeSettings());
  ($('#settingsBackdrop') as HTMLElement | null)?.addEventListener('click', () => closeSettings());
  ($('#setAdvanced') as HTMLInputElement | null)?.addEventListener('change', (ev) => {
    setAdvanced((ev.target as HTMLInputElement).checked);
  });
  ($('#setVariants') as HTMLInputElement | null)?.addEventListener('change', (ev) => {
    setVariants((ev.target as HTMLInputElement).checked);
  });
  // 查不到時自動繁簡通檢（作者 2026-11-17）
  ($('#setVariantAuto') as HTMLInputElement | null)?.addEventListener('change', (ev) => {
    applyVariantAuto((ev.target as HTMLInputElement).checked);
  });
  // 顯示原書頁碼（作者 2026-10）：`<頁>`／`<_頁>` 要不要渲染
  ($('#setPageMarks') as HTMLInputElement | null)?.addEventListener('change', (ev) => {
    const on = (ev.target as HTMLInputElement).checked;
    setPageMarks(on);
    rerenderDoc();
    void renderTextPane();
    updateSettingsUi();
    setStatus(on ? '顯示原書頁碼：開' : '顯示原書頁碼：關（不渲染 <頁>／<_頁>）', 'info');
  });
  // 圖表自適應背景色（原 SVG 圖反轉；暗色模式把黑線圖表反轉成亮線，SVG／PNG 都適用）
  ($('#setSvgInvert') as HTMLInputElement | null)?.addEventListener('change', (ev) => {
    const on = (ev.target as HTMLInputElement).checked;
    setSvgInvert(on);
    setStatus(on ? '圖表自適應背景色：開（暗色模式）' : '圖表自適應背景色：關', 'info');
  });
  // 罕用字改用字形庫（作者 2026-11-06）：關掉就重畫本文（.gw 會消失、回到原字）
  ($('#setGlyphs') as HTMLInputElement | null)?.addEventListener('change', (ev) => {
    const on = (ev.target as HTMLInputElement).checked;
    setGlyphsEnabled(on);
    setStatus(on ? '罕用字改用字形庫：開' : '罕用字改用字形庫：關（顯示原字）', 'info');
    rerenderDoc();
  });
  // 路徑每層字數（作者 2026-10-31；fuyan 的節點名很長）
  ($('#setTrailMax') as HTMLSelectElement | null)?.addEventListener('change', (ev) => {
    const n = Number((ev.target as HTMLSelectElement).value) || 0;
    setTrailMax(n);
    setStatus(n ? '路徑每層最多 ' + n + ' 字' : '路徑每層不限字數', 'info');
  });
  // 閱讀態假光標粗細/顏色（作者 2026-11-24）：存 localStorage、套 CSS 變數、預覽即時跟
  ($('#setCaretW') as HTMLSelectElement | null)?.addEventListener('change', (ev) => {
    setCaretW(Number((ev.target as HTMLSelectElement).value) || 2);
    setStatus(`光標粗細 ${(ev.target as HTMLSelectElement).value} px`, 'info');
  });
  ($('#setCaretColor') as HTMLInputElement | null)?.addEventListener('input', (ev) => {
    setCaretColor((ev.target as HTMLInputElement).value);
  });
  ($('#setCaretReset') as HTMLElement | null)?.addEventListener('click', () => {
    setCaretColor(''); updateSettingsUi(); setStatus('光標顏色回復跟主題', 'info');
  });
  // 術語顯示（作者 2026-10-31）：hover／inline／off
  ($('#setTermMode') as HTMLSelectElement | null)?.addEventListener('change', (ev) => {
    const v = (ev.target as HTMLSelectElement).value;
    setTermMode(v === 'inline' ? 'inline' : v === 'off' ? 'off' : v === 'orig' ? 'orig' : 'hover');
    rerenderDoc();
    setStatus(v === 'inline' ? '術語：行內顯示外語' : v === 'off' ? '術語：只顯示漢詞' : v === 'orig' ? '術語：只顯示原書標注' : '術語：滑過顯示外語', 'info');
  });
  // 滑過本文顯示頁位置（debug，作者 2026-10-29；預設關閉）
  ($('#setLineTip') as HTMLInputElement | null)?.addEventListener('change', (ev) => {
    const on = (ev.target as HTMLInputElement).checked;
    setLineTip(on);
    updateSettingsUi();
    setStatus(on ? '滑過本文顯示頁位置：開（校對用）' : '滑過本文顯示頁位置：關', 'info');
  });
  // 輸入跳至提示（作者 2026-11-01）：卡片上的「不再提示」會關閉這個開關
  ($('#setJumpCheat') as HTMLInputElement | null)?.addEventListener('change', (ev) => {
    const on = (ev.target as HTMLInputElement).checked;
    setJumpCheat(on);
    setStatus(on ? '輸入跳至提示：開（空白停留 1.5 秒顯示）' : '輸入跳至提示：關', 'info');
  });
  // 共享本文分頁（作者 2026-11-01）：預設關；開啟後所有 adb 共用同一條 docTab
  ($('#setSharedDocTabs') as HTMLInputElement | null)?.addEventListener('change', (ev) => {
    const on = (ev.target as HTMLInputElement).checked;
    setSharedDocTabs(on);
    setStatus(on ? '共享本文分頁：開（切換 adb 會保留分頁）' : '共享本文分頁：關（各庫各自一組）', 'info');
  });
  // 閱讀狀態匯出／載入（作者 2026-11-01）：回報問題時把「開著的 adb ＋ 本文分頁 ＋
  // 選取區」存成 JSON，作者載入後就能重現同一個畫面。檔名＝修訂者 ID＋本地時間。
  const rsName = $('#readStateName') as HTMLInputElement | null;
  if (rsName) {
    try { rsName.value = localStorage.getItem(READ_STATE_NAME_KEY) || ''; } catch { /* 私密模式 */ }
    rsName.addEventListener('change', () => {
      try { localStorage.setItem(READ_STATE_NAME_KEY, rsName.value.trim()); } catch { /* 私密模式 */ }
    });
  }
  ($('#readStateExport') as HTMLButtonElement | null)?.addEventListener('click', () => {
    const out = $('#readStateStatus') as HTMLElement | null;
    try {
      const { filename, state } = exportReadState(rsName?.value ?? '');
      const sel = state.active?.selection ? '、含選取區' : '';
      const msg = `已匯出 ${filename}（${state.dbs.length} 個 adb、${state.tabs.length} 個本文分頁${sel}）`;
      setStatus(msg, 'info');
      if (out) out.textContent = msg;
    } catch (e) {
      const msg = '匯出閱讀狀態失敗：' + (e as Error).message;
      setStatus(msg, 'err');
      if (out) out.textContent = msg;
    }
  });
  const rsFile = $('#readStateFile') as HTMLInputElement | null;
  ($('#readStateImport') as HTMLButtonElement | null)?.addEventListener('click', () => rsFile?.click());
  rsFile?.addEventListener('change', () => {
    const f = rsFile.files?.[0];
    rsFile.value = '';
    if (!f) return;
    const out = $('#readStateStatus') as HTMLElement | null;
    void loadReadStateFile(f).then((r) => {
      if (!r.ok) {
        const msg = '載入閱讀狀態失敗：' + (r.error || '未知錯誤');
        setStatus(msg, 'err');
        if (out) out.textContent = msg;
        return;
      }
      // 注意：不要在這裡 refreshAll() —— 那會重畫本文、把剛還原的選取區清掉
      const parts = (r.applied ?? []).join('、');
      const miss = r.missing?.length ? `；找不到：${r.missing.join('、')}` : '';
      const msg = `已載入 ${f.name}（${parts}${miss}）`;
      setStatus(msg, miss ? 'warn' : 'info');
      if (out) out.textContent = msg;
    }).catch((e) => {
      const msg = '載入閱讀狀態失敗：' + (e as Error).message;
      setStatus(msg, 'err');
      if (out) out.textContent = msg;
    });
  });
  document.querySelectorAll<HTMLElement>('#simSeg button').forEach((b) => {
    b.addEventListener('click', () => setSimDisplay(Number(b.dataset.mode) as 0 | 1 | 2));
  });
  document.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape' && settingsOpen) { ev.stopPropagation(); closeSettings(); }
  }, true);
  updateSettingsUi();
  wireTagStyle();
}

/* ================================================================== 標籤樣式（作者 2026-10-22） *
 * 設置 → 標籤樣式：全域／此資料庫、每個標籤的顏色／大小／字型、天干地支 22 層，
 * 以及 settings.json 的位置與匯出／匯入。資料模型在 tag-style.ts、讀寫在 settings.ts；
 * 這裡只做 DOM 與事件。
 */

type TagScope = 'global' | 'adb';
let settingsPane = 'ui';
let tagScope: TagScope = 'adb';
let tagFonts: [string, string][] | null = null;
let tagFontSource: 'desktop' | 'builtin' | null = null;
let tagFontsRequested = false;
let tagInitRequested = false;
let tagFullyInit = false;

/** 目前本文字級（pt）；標籤的大小是它的百分比 */
/** 目前 scope 的本文 pt：本文自訂字級 → 文件字級（兩者都以 pt 表示） */
const bodyPt = (): number => {
  const { base } = scopedEntry(BODY_KEY);
  return base?.size ?? readDocFont() * 0.75;
};

/** 網頁版（沒有宿主）用的內建字型清單；桌面版會換成系統已安裝的字型 */
const BUILTIN_FONTS: [string, string][] = [
  ['', '本文'],
  ['PMingLiU', '細明體'],
  ['MingLiU', '新細明體'],
  ['DFKai-SB', '標楷體'],
  ['Microsoft JhengHei', '微軟正黑體'],
  ['SimSun', '宋體'],
  ['KaiTi', '楷體'],
  ['Source Han Serif TC', '思源宋體'],
  ['Source Han Sans TC', '思源黑體'],
  ['Noto Serif CJK TC', 'Noto Serif TC'],
  ['Noto Sans CJK TC', 'Noto Sans TC'],
];
const FONT_LABELS: Record<string, string> = Object.fromEntries(BUILTIN_FONTS.filter(([v]) => v));

const tagAll = <T extends Element = HTMLElement>(sel: string, root: ParentNode = document): T[] =>
  [...root.querySelectorAll<T>(sel)];

const escHtml = (s: string): string => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c] as string));

/** 自動配色／大小：設定頁的顯示與「自訂」的起點（實際 auto 由 renderer 算） */
function tagDepthMap(): Map<string, number> {
  const map = new Map<string, number>();
  const d = dirTrees[dirActive];
  if (!d) return map;
  const walk = (ns: TreeNode[]): void => {
    for (const n of ns) {
      const cur = map.get(n.tag);
      if (cur === undefined || n.depth < cur) map.set(n.tag, n.depth);
      walk(n.children);
    }
  };
  walk(d.roots);
  return map;
}
function tagDepth(tag: string, depths = tagDepthMap()): number {
  const d = depths.get(tag);
  if (d !== undefined) return d;
  const i = memberIndex(tag);
  if (i >= 0) return i < 10 ? 2 : 3;
  return 2;
}
const autoSizePct = (depth: number): number => Math.min(180, Math.round((100 + depth * 12.5) * 10) / 10);

let colorProbe: HTMLElement | null = null;
function probeHex(cssColor: string): string {
  if (!colorProbe) {
    colorProbe = document.createElement('span');
    colorProbe.style.cssText = 'position:absolute;left:-9999px;visibility:hidden';
    document.body.appendChild(colorProbe);
  }
  colorProbe.style.color = cssColor;
  const c = getComputedStyle(colorProbe).color;
  const m = c.match(/rgba?\((\d+)[,\s]+(\d+)[,\s]+(\d+)/);
  if (!m) return '#909090';
  return '#' + [1, 2, 3].map((i) => Number(m[i]).toString(16).padStart(2, '0')).join('');
}
function autoColorHex(tag: string, depth: number): string {
  return probeHex(`var(--tag-text-${tagChromaIndex(tag, depth)})`);
}
function autoBodyColorHex(): string {
  return probeHex('var(--fg)');
}
const isHex = (s: string | undefined | null): boolean => !!s && /^#[0-9a-f]{6}$/i.test(s);

function tagFontList(): [string, string][] {
  return tagFonts ?? BUILTIN_FONTS;
}
function fontOptionsHtml(sel: string, fallback: boolean): string {
  const base = fallback ? [['', '無'], ...tagFontList().slice(1)] : tagFontList().slice();
  if (fallback && sel === '') {
    // 空字串＝沒有第二種
  }
  if (sel && !base.some(([v]) => v === sel)) base.push([sel, FONT_LABELS[sel] ?? sel]);
  return base.map(([v, label]) => `<option value="${escHtml(v)}"${v === sel ? ' selected' : ''}>${escHtml(label)}</option>`).join('');
}

function ensureTagFonts(): void {
  if (tagFontsRequested) return;
  tagFontsRequested = true;
  void installedFonts().then((list) => {
    if (list.length) {
      tagFonts = [['', '本文'], ...list.map((n): [string, string] => [n, FONT_LABELS[n] ?? n])];
      tagFontSource = 'desktop';
    } else {
      tagFonts = BUILTIN_FONTS;
      tagFontSource = 'builtin';
    }
    if (settingsOpen && settingsPane === 'tags') renderTagStylePane();
  }).catch(() => {
    tagFonts = BUILTIN_FONTS;
    tagFontSource = 'builtin';
    if (settingsOpen && settingsPane === 'tags') renderTagStylePane();
  });
}

function setSettingsPane(name: string): void {
  settingsPane = name || 'ui';
  tagAll('#setTabs .setTab').forEach((b) => b.classList.toggle('active', b.dataset.setpane === settingsPane));
  tagAll('#setBody .setPane').forEach((p) => { (p as HTMLElement).hidden = p.dataset.setpane !== settingsPane; });
  if (settingsPane === 'tags') renderTagStylePane();
  else if (settingsPane === 'dict') void renderDictOrder();
  else if (settingsPane === 'sanskrit') renderSanskritDemo();
}

/* ---------------------------------------------------------- 查字典（作者 2026-10-22）
 *
 * 設置 → 介面：自動查字典的兩個開關；設置 → 辭典順序（作者 2026-10-26 獨立成頁）：
 * 順序清單。順序存**檔名**；清單只列目前 catalog 裡真的是詞典的 adb；找不到的檔名
 * 在查詢時直接略過（不警告）。勾「只列出 c="isdict"」時，清單與查詢都只留 isdict 的辭典。
 */
let dictRows: DictListEntry[] = [];
let dictSeq = 0;

/** 目前清單裡看得到的列（「只列出 c="isdict"」時濾掉沒有標記的） */
function visibleDictRows(): number[] {
  const only = dictOnlyIsdict();
  const out: number[] = [];
  dictRows.forEach((d, i) => { if (!only || d.isdict) out.push(i); });
  return out;
}

function paintDictOrder(): void {
  const box = $('#dictOrderList');
  if (!box) return;
  if (!dictRows.length) {
    box.innerHTML = '<div class="note">目前沒有詞典型 adb（有 <code>&lt;樹 s="$詞"&gt;</code> 宣告的庫）。</div>';
    return;
  }
  const shown = visibleDictRows();
  if (!shown.length) {
    box.innerHTML = '<div class="note">沒有 <code>c="isdict"</code> 的詞典；取消勾選可看到全部。</div>';
    return;
  }
  box.innerHTML = shown.map((i, k) => {
    const d = dictRows[i];
    return `<div class="dictOrderRow" data-dict-file="${escHtml(d.file)}">
    <span class="idx">${k + 1}</span>
    <span class="dn">${escHtml(d.name)}</span>
    <span class="df">${escHtml(d.file)}</span>
    ${d.isdict ? '<span class="di" title="集 c 有 isdict">isdict</span>' : ''}
    <span class="de">${fmtInt(d.entries)} 條</span>
    <span class="dictMoves">
      <button type="button" class="setBtn" data-dict-up="${i}" title="往上移（先查）"${k === 0 ? ' disabled' : ''}>↑</button>
      <button type="button" class="setBtn" data-dict-down="${i}" title="往下移（後查）"${k === shown.length - 1 ? ' disabled' : ''}>↓</button>
    </span>
  </div>`;
  }).join('');
}

/** 存目前清單的順序；這一輪沒找到的舊檔名留在最後（查詢時略過，不警告） */
function saveDictOrder(): void {
  const current = dictRows.map((d) => d.file);
  const stale = dictOrder().filter((f) => !current.includes(f));
  setDictOrder([...current, ...stale]);
}

/** 重新掃描 catalog 裡的詞典；套用已存順序，新詞典排最後並存檔 */
async function renderDictOrder(force = false): Promise<void> {
  const box = $('#dictOrderList');
  if (!box) return;
  const seq = ++dictSeq;
  if (force || !dictRows.length) box.innerHTML = '<div class="note">讀取詞典中…</div>';
  const list = await listDicts().catch(() => [] as DictListEntry[]);
  if (seq !== dictSeq) return;
  dictRows = orderByFile(list);
  // 作者 2026-10-22：列出目前有的詞典就存起來
  saveDictOrder();
  paintDictOrder();
}

function wireDictOrder(): void {
  $('#dictRefresh')?.addEventListener('click', () => { void renderDictOrder(true); });
  // 只列出 c="isdict"（作者 2026-10-26）：清單與查詢一起過濾（dictLookup 也看這個旗標）
  const only = $('#dictOnlyIsdict') as HTMLInputElement | null;
  only?.addEventListener('change', () => {
    setDictOnlyIsdict(only.checked);
    paintDictOrder();
    setStatus(only.checked ? '辭典順序：只列出並只查 c="isdict"' : '辭典順序：列出並查全部辭典', 'info');
  });
  $('#dictOrderList')?.addEventListener('click', (ev) => {
    const b = (ev.target as HTMLElement)?.closest('button[data-dict-up],button[data-dict-down]') as HTMLButtonElement | null;
    if (!b) return;
    const up = b.dataset.dictUp !== undefined;
    const i = Number(up ? b.dataset.dictUp : b.dataset.dictDown);
    if (!Number.isInteger(i) || i < 0 || i >= dictRows.length) return;
    // 只在「看得到的列」之間交換：勾了 isdict 時，沒列出的辭典位置不動
    const shown = visibleDictRows();
    const at = shown.indexOf(i);
    const j = at < 0 ? undefined : shown[at + (up ? -1 : 1)];
    if (j === undefined) return;
    [dictRows[i], dictRows[j]] = [dictRows[j], dictRows[i]];
    saveDictOrder();
    paintDictOrder();
    setStatus('辭典順序已更新', 'info');
  });
}

function setTagScope(s: TagScope): void {
  if (s === 'adb' && !activeDb().file) return;
  tagScope = s;
  renderTagStylePane();
}

/** 這一列在目前 scope 下看到的「自己」與「繼承來源」；global scope 不偷看 adb 的值 */
function scopedEntry(key: string): { own?: TagStyle; base?: TagStyle; inherited: boolean } {
  const own = entryOf(tagScope, key);
  const global = tagScope === 'adb' ? entryOf('global', key) : undefined;
  const base = own ?? global;
  return { own, base, inherited: !own && !!global };
}

/** 標籤樣式的「自訂」起點：把目前 scope 生效的值抄成一份完整條目 */
function seedTagStyle(key: string): TagStyle {
  const { base } = scopedEntry(key);
  if (key === BODY_KEY) {
    const out: TagStyle = {
      color: base?.color && isHex(base.color) ? base.color : autoBodyColorHex(),
      font: base?.font ?? '',
      font2: base?.font2 ?? '',
    };
    if (base?.size !== undefined) out.size = base.size;   // 保留既有本文字級（pt）
    return out;
  }
  const depths = tagDepthMap();
  const autoTag = key === GROUP_ID ? GROUP_TAGS[0] : key;
  const depth = tagDepth(key, depths);
  const color = base && isHex(base.color) ? base.color : autoColorHex(autoTag, depth);
  return {
    color,
    size: base?.size ?? Math.round(autoSizePct(depth)),
    // 作者 2026-10-22：自訂 <經> 時把預設楷體一起帶進條目，之後仍可改成別的字型
    font: base?.font ?? defaultFontOf(key) ?? '',
    font2: base?.font2 ?? '',
  };
}

function rowHtml(key: string, kind: 'body' | 'tag' | 'group', depths: Map<string, number>): string {
  const { own: ownEntry, base, inherited } = scopedEntry(key);
  const editable = !!ownEntry;
  const ro = editable ? '' : ' disabled';
  const baseSize = bodyPt();
  let colorCss = '';
  let colorInput = '';
  let font = '';
  let font2 = '';
  let sizeLabel = '';
  let sampleText = key;
  let samplePct = 0;
  let meta = '';
  let sizeDisabled = !editable;
  let sizeMin = 50, sizeMax = 300, sizeStep = 5;
  let sizeValue = 0;

  if (kind === 'body') {
    colorCss = ownEntry?.color || base?.color || 'var(--fg)';
    colorInput = isHex(base?.color) ? base!.color! : autoBodyColorHex();
    font = base?.font ?? '';
    font2 = base?.font2 ?? '';
    sampleText = '本文';
    meta = '整篇正文';
    sizeValue = Math.round(baseSize);
    sizeLabel = `${sizeValue}pt`;
    sizeDisabled = false;
    sizeMin = 8; sizeMax = 30; sizeStep = 1;
  } else if (kind === 'group') {
    const depth = tagDepth(GROUP_TAGS[0], depths);
    const baseColor = base?.color ?? null;
    colorCss = baseColor && isHex(baseColor) ? rampColor(baseColor, 0) : `var(--tag-text-${tagChromaIndex(GROUP_TAGS[0], depth)})`;
    colorInput = isHex(base?.color) ? base!.color! : autoColorHex(GROUP_TAGS[0], depth);
    const size = base?.size ?? Math.round(autoSizePct(depth));
    samplePct = size;
    sizeValue = size;
    sizeLabel = `${Math.round(size)}%`;
    sampleText = GROUP_TAGS[0];
    font = base?.font ?? '';
    font2 = base?.font2 ?? '';
    meta = '天干地支・22 層（每層 +30°）';
  } else {
    const depth = tagDepth(key, depths);
    colorCss = base?.color || `var(--tag-text-${tagChromaIndex(key, depth)})`;
    colorInput = isHex(base?.color) ? base!.color! : autoColorHex(key, depth);
    const size = base?.size ?? Math.round(autoSizePct(depth));
    samplePct = size;
    sizeValue = size;
    sizeLabel = `${Math.round(size)}%`;
    font = base?.font ?? defaultFontOf(key) ?? '';
    font2 = base?.font2 ?? '';
    if (!base?.font && defaultFontOf(key)) meta = `預設${defaultFontOf(key)}`;
  }

  const samplePt = samplePct ? (baseSize * samplePct / 100) : baseSize;
  const style = `color:${colorCss};font-family:${fontFamilyOf({ font: font || null, font2: font2 || null })};font-size:${samplePt.toFixed(1)}pt`;
  const name = `<span class="tchip" data-pct="${samplePct || ''}" style="${style}">${escHtml(sampleText)}</span>`
    + (meta ? `<span class="tMeta">${escHtml(meta)}</span>` : '');
  const src = ownEntry
    ? (tagScope === 'adb' ? '此庫' : '全域')
    : (inherited ? (tagScope === 'adb' ? '繼承全域' : '全域') : (kind === 'body' ? '預設' : '自動'));
  const srcCls = ownEntry ? (tagScope === 'adb' ? 'adb' : 'global') : (inherited ? 'global' : 'auto');
  const offLabel = kind === 'body'
    ? (tagScope === 'adb' ? '繼承全域' : '預設')
    : (tagScope === 'adb' ? '繼承全域' : '自動');
  const hexLabel = ownEntry ? (ownEntry.color ?? '自動') : (inherited ? '繼承' : (kind === 'body' ? '預設' : '自動'));
  return `<div class="tagRow${ownEntry ? ' own' : ''}${kind === 'group' ? ' groupRow' : ''}${kind === 'body' ? ' bodyRow' : ''}"
      data-key="${escHtml(key)}" data-kind="${kind}">
    <div class="tName">${name}</div>
    <div class="modeSeg">
      <button type="button" data-act="inherit" class="${ownEntry ? '' : 'on'}">${offLabel}</button>
      <button type="button" data-act="own" class="${ownEntry ? 'on' : ''}">自訂</button>
    </div>
    <div class="ctl${editable ? '' : ' disabled'}">
      <input type="color" value="${colorInput}" data-field="color"${ro}>
      <span class="val hex">${hexLabel}</span>
    </div>
    <div class="ctl sizeCtl${sizeDisabled ? ' disabled' : ''}">
      <input type="range" min="${sizeMin}" max="${sizeMax}" step="${sizeStep}" value="${Math.round(sizeValue)}" data-field="size"${sizeDisabled ? ' disabled' : ''}>
      <span class="val sizeVal">${sizeLabel}</span>
    </div>
    <div class="ctl fontCtl${editable ? '' : ' disabled'}">
      <select data-field="font"${ro}>${fontOptionsHtml(font, false)}</select>
      <select data-field="font2"${ro}>${fontOptionsHtml(font2, true)}</select>
    </div>
    <div class="src">
      <span class="srcTag ${srcCls}">${src}</span>
      ${ownEntry ? '<button type="button" class="mini" data-act="reset">重設</button>' : ''}
    </div>
  </div>`;
}

function renderTagTable(): void {
  const host = $('#tagTable');
  if (!host) return;
  const depths = tagDepthMap();
  let h = '<div class="tagHead"><span>標籤</span><span>樣式</span><span>顏色</span><span>大小（本文 pt／標籤 %）</span><span>字型（第一／第二 fallback）</span><span>來源</span></div>';
  // 作者 2026-10-22：本文置頂；示範字直接長在每一列（不再有預覽）
  h += rowHtml(BODY_KEY, 'body', depths);
  const known = STRUCTURAL_TAGS as readonly string[];
  for (const t of known) h += rowHtml(t, 'tag', depths);
  h += rowHtml(GROUP_ID, 'group', depths);
  const others = [...depths.entries()]
    .filter(([t]) => !known.includes(t) && memberIndex(t) < 0)
    .sort((a, b) => a[0].localeCompare(b[0], 'zh-Hant'));
  if (others.length) {
    h += '<div class="tagSectionHead" style="margin:8px 0 2px"><b>此庫的其他標籤</b><span>目錄樹用到、不在內置清單的標籤</span></div>';
    for (const [t] of others) h += rowHtml(t, 'tag', depths);
  }
  host.innerHTML = h;
}

/** 字型清單來源（取代原本預覽卡的字型說明） */
function renderTagFontSource(): void {
  const source = tagFontSource === 'desktop'
    ? '桌面版：系統已安裝字型'
    : tagFontSource === 'builtin' ? '網頁版：內建字型' : '字型清單載入中…';
  const n = tagFonts ? tagFonts.length - 1 : 0;
  const el = $('#tagFontSource');
  if (el) el.textContent = `字型清單：${source}（${n} 個）；第二種字型只在第一種缺字時用到。`;
}

/** 把本文的顏色／字型／字級套到中欄（字級以 pt 為單位，沒自訂時用文件字級） */
function applyBodyStyleToDoc(): void {
  const b = bodyStyleOf();
  const root = document.documentElement;
  if (b?.color) root.style.setProperty('--doc-body-color', b.color);
  else root.style.removeProperty('--doc-body-color');
  if (b && (b.font || b.font2)) root.style.setProperty('--doc-body-font', fontFamilyOf(b));
  else root.style.removeProperty('--doc-body-font');
  if (b?.size != null) root.style.setProperty('--doc-body-size', `${b.size}pt`);
  else root.style.removeProperty('--doc-body-size');
}

/** 本文 pt 改了：每一列的示範字級（pt）跟著重算，不必重建整張表 */
function updateTagSampleSizes(): void {
  const base = bodyPt();
  tagAll('#tagTable .tagRow').forEach((row) => {
    const chip = row.querySelector('.tchip') as HTMLElement | null;
    if (!chip) return;
    const pct = Number(chip.dataset.pct || '0');
    chip.style.fontSize = `${(pct ? base * pct / 100 : base).toFixed(1)}pt`;
  });
  const sv = document.querySelector('#tagTable .tagRow[data-kind="body"] .sizeVal');
  if (sv) sv.textContent = `${Math.round(base)}pt`;
}

function renderTagStore(): void {
  const loc = settingsLocation();
  const path = $('#tagStorePath');
  const badge = $('#tagStoreBadge');
  const note = $('#tagStoreNote');
  const status = $('#tagStoreStatus');
  const reveal = $('#tagReveal') as HTMLButtonElement | null;
  if (path) path.textContent = loc ? loc.path : '（尚未決定）';
  const ver = $('#tagStoreVersion');
  if (ver) ver.textContent = `v${settingsVersion()}`;
  if (badge) {
    badge.innerHTML = !loc ? '' : loc.kind === 'localStorage'
      ? '<span class="okchip">瀏覽器</span>'
      : loc.kind === 'exe' ? '<span class="okchip">可寫入</span>' : '<span class="warnchip">退路</span>';
  }
  if (note) {
    note.textContent = !loc ? '設定檔位置讀取中…'
      : loc.kind === 'localStorage' ? '網頁版存在 localStorage；用「匯出」可以存成 settings.json 帶走。'
        : (loc.note || (loc.kind === 'exe' ? '與 accelon26.exe 同一個資料夾，可以直接備份／分享。' : 'exe 資料夾不可寫，改存使用者設定資料夾。'));
  }
  if (reveal) reveal.hidden = !loc || loc.kind === 'localStorage';
  if (status) status.textContent = settingsError();
  if (!loc && !tagInitRequested) {
    tagInitRequested = true;
    void initTagSettings().then(() => renderTagStore());
  }
}

function renderTagStylePane(): void {
  const db = activeDb();
  if (!db.file && tagScope === 'adb') tagScope = 'global';
  tagAll('#tagScopeSeg button').forEach((b) => {
    const btn = b as HTMLButtonElement;
    btn.classList.toggle('active', b.dataset.tagScope === tagScope);
    btn.disabled = b.dataset.tagScope === 'adb' && !db.file;
  });
  const now = $('#tagScopeNow');
  if (now) {
    now.innerHTML = tagScope === 'adb'
      ? `此資料庫：<b>${escHtml(db.name || db.file)}</b> <span class="dim">（${escHtml(db.file)}）</span>`
      : '全域預設：<b>出廠預設值</b>';
  }
  const path = $('#tagScopePath');
  if (path) {
    path.innerHTML = tagScope === 'adb' && db.file
      ? `<code>profiles.adb["${escHtml(db.file)}"]</code>`
      : '<code>profiles.global</code>';
  }
  const n = tagStyleCounts();
  const hasTree = !!dirTrees[dirActive];
  const banner = $('#tagBanner');
  if (banner) {
    banner.innerHTML = tagScope === 'adb'
      ? `<span>ⓘ</span><span><b>此庫目前 ${n.adb} 個自訂、其餘繼承全域。</b> 在這裡改的只影響這一本書；按「繼承全域」可以還原。`
        + (hasTree ? '' : ' <span class="dim">（此庫沒有目錄樹，只列出預設標籤。）</span>') + '</span>'
      : `<span>ⓘ</span><span><b>全域是出廠預設，所有資料庫都繼承它。</b> 這裡改了會影響還沒自訂的庫。`
        + (hasTree ? '' : ' <span class="dim">（此庫沒有目錄樹，只列出預設標籤。）</span>') + '</span>';
  }
  renderTagTable();
  renderTagFontSource();
  renderTagStore();
  if (!tagFullyInit) {
    tagFullyInit = true;
    void initTagSettings().then(() => {
      if (settingsOpen && settingsPane === 'tags') renderTagStylePane();
    }).catch(() => { /* 讀不到就用預設 */ });
  }
}

function onTagTableClick(ev: Event): void {
  const btn = (ev.target as HTMLElement)?.closest('button[data-act]') as HTMLButtonElement | null;
  if (!btn) return;
  const row = btn.closest('[data-key]') as HTMLElement | null;
  const key = row?.dataset.key;
  if (!key) return;
  const label = key === BODY_KEY ? '本文' : key === GROUP_ID ? '天干地支' : key;
  if (btn.dataset.act === 'own') {
    setEntry(tagScope, key, seedTagStyle(key));
    setStatus(`標籤樣式：${label} 已自訂`, 'info');
  } else {
    setEntry(tagScope, key, null);
    setStatus(`標籤樣式：${label} 回到${tagScope === 'adb' ? '全域' : (key === BODY_KEY ? '預設' : '自動')}`, 'info');
  }
  saveSettingsSoon();
  renderTagStylePane();
}

function onTagTableField(ev: Event): void {
  const el = ev.target as HTMLInputElement | HTMLSelectElement | null;
  const field = el?.dataset?.field;
  if (!el || !field) return;
  const row = el.closest('[data-key]') as HTMLElement | null;
  const key = row?.dataset.key;
  if (!key) return;
  const live = ev.type === 'input';

  // 本文的字級：建立在本文條目（pt；per-adb 也可以），沒自訂時用文件字級
  if (key === BODY_KEY && field === 'size') {
    const raw = Number((el as HTMLInputElement).value);
    if (!Number.isFinite(raw)) return;
    const pt = Math.max(8, Math.min(30, Math.round(raw)));
    const { base } = scopedEntry(BODY_KEY);
    setEntry(tagScope, BODY_KEY, { ...(base ?? {}), size: pt }, { silent: live });
    saveSettingsSoon();
    applyBodyStyleToDoc();
    updateTagSampleSizes();
    const sv = row.querySelector('.sizeVal');
    if (sv) sv.textContent = `${pt}pt`;
    setStatus(`本文字級：${pt}pt`, 'info');
    if (!live) { notifyTagStyles(); renderTagStylePane(); }
    return;
  }

  const entry = entryOf(tagScope, key);
  if (!entry) return;                      // 只有自訂的列可以改（本文的字級除外）
  const next: TagStyle = { ...entry };
  if (field === 'color') next.color = (el as HTMLInputElement).value;
  if (field === 'size') next.size = Number((el as HTMLInputElement).value);
  if (field === 'font') next.font = (el as HTMLSelectElement).value;
  if (field === 'font2') next.font2 = (el as HTMLSelectElement).value;
  setEntry(tagScope, key, next, { silent: live });
  saveSettingsSoon();

  const chip = row.querySelector('.tchip') as HTMLElement | null;
  if (field === 'color' && chip) {
    if (key === GROUP_ID && next.color) chip.style.color = rampColor(next.color, 0);
    else chip.style.color = next.color || 'var(--fg)';
    if (key === BODY_KEY) applyBodyStyleToDoc();
  }
  if (field === 'size' && chip) {
    const pct = next.size ?? entry.size ?? 0;
    chip.style.fontSize = `${(bodyPt() * pct / 100).toFixed(1)}pt`;
    const sv = row.querySelector('.sizeVal');
    if (sv) sv.textContent = `${Math.round(pct)}%`;
  }
  if ((field === 'font' || field === 'font2') && chip) {
    const f = next.font ?? (key === BODY_KEY ? null : defaultFontOf(key)) ?? null;
    chip.style.fontFamily = fontFamilyOf({ font: f, font2: next.font2 ?? null });
    if (key === BODY_KEY) applyBodyStyleToDoc();
  }
  const hex = row.querySelector('.hex');
  if (hex) hex.textContent = next.color || '自動';
  if (!live) {
    notifyTagStyles();
    renderTagStylePane();
  }
}

function wireTagStyle(): void {
  tagAll('#setTabs .setTab').forEach((b) => b.addEventListener('click', () => setSettingsPane(b.dataset.setpane || 'tags')));
  tagAll('#tagScopeSeg button').forEach((b) => b.addEventListener('click', () => setTagScope(b.dataset.tagScope as TagScope)));
  $('#tagTable')?.addEventListener('click', onTagTableClick);
  $('#tagTable')?.addEventListener('input', onTagTableField);
  $('#tagTable')?.addEventListener('change', onTagTableField);
  $('#tagExport')?.addEventListener('click', () => { exportSettingsFile(); setStatus('已匯出 accelon26-settings.json', 'info'); });
  const importInput = $('#tagImportFile') as HTMLInputElement | null;
  $('#tagImport')?.addEventListener('click', () => importInput?.click());
  importInput?.addEventListener('change', () => {
    const f = importInput.files?.[0];
    if (!f) return;
    void importSettingsFile(f).then((r) => {
      if (r.ok) {
        setStatus(`已匯入 ${f.name}（v${r.version ?? 1}）`, 'info');
        notifyTagStyles();
        renderTagStylePane();
      } else {
        setStatus('匯入失敗：' + (r.error || '未知錯誤'), 'err');
      }
    });
    importInput.value = '';
  });
  $('#tagReveal')?.addEventListener('click', () => {
    const loc = settingsLocation();
    if (!loc || loc.kind === 'localStorage') return;
    void desktopRevealInFolder(loc.path);
  });
  ensureTagFonts();
  wireDictOrder();
  applyBodyStyleToDoc();
  onTagStyleChange(() => {
    applyBodyStyleToDoc();
    rerenderDoc();
    if (dirTrees.length) void renderDirTree();
  });
  onActiveDbChange(() => {
    applyBodyStyleToDoc();
    if (settingsOpen && settingsPane === 'tags') renderTagStylePane();
  });
  void initTagSettings().then(() => {
    if (settingsOpen && settingsPane === 'tags') renderTagStylePane();
  });
}

/** 文字顯示三態：0 原樣、1 無損簡體、2 強制簡體（只影響畫面，不影響搜尋） */
function setSimDisplay(mode: 0 | 1 | 2): void {
  setSimMode(mode);
  updateSettingsUi();
  rerenderDoc();
  void renderTextPane();
  setStatus(mode === 0 ? '文字顯示：保持原樣' : mode === 1 ? '文字顯示：無損簡體（合併字保留原樣）' : '文字顯示：強制簡體', 'info');
}

function setAdvanced(on: boolean) {
  advanced = on;
  localStorage.setItem(ADV_KEY, on ? '1' : '0');
  document.body.classList.toggle('advanced', on);
  // 只有進階模式能編輯：關掉進階時先暫存並離開編輯態（修訂仍留著）
  if (!on) { const s = docSession(); if (s?.editing) exitEdit(s); }
  updateSettingsUi();
  // leave a tab that is no longer available. The advanced-only tabs (token, META,
  // 容量, 文件, 圖片) disappear with the mode, and a database without `s="*"` has no
  // 目錄 at all (fgdict lands on 名詞) — so the fallback is the database's own first
  // reader-facing tab, not a hard-coded 'dir'.
  if (!on) {
    const activeLeft = $('#colLeft .tabBtn.active') as HTMLElement | null;
    if (!activeLeft || getComputedStyle(activeLeft).display === 'none') showTab(defaultLeftTab(), 'left');
    if (!$('#colRight .tabPane.active')?.getAttribute('data-tab')?.includes('sum')) showTab('sum', 'right');
  }
  // 目錄的 meta 列只在進階模式顯示（作者 2026-10）：正在看目錄就重畫一次
  const dirBtn = $('#colLeft .tabBtn[data-tab="dir"]') as HTMLElement | null;
  if (dirBtn && !dirBtn.hidden && dirBtn.classList.contains('active')) void renderDirTree();
}

/** identity of a pick, used to recognise the SAME pick fired twice */
const pickSig = (fs: AdbSource[]) => fs.map((f) => f.name + ':' + f.size + ':' + f.lastModified).join('|');
let picking: AdbSource[] | null = null;     // the pick currently loading, if any
let queuedPick: AdbSource[] | null = null;  // a genuinely new pick that arrived meanwhile

/**
 * Take a pick: every file enters the dropdown's catalogue (header read only) and the
 * ones that fit are loaded right away.
 *
 * The file input fires `change` twice for one pick (and the browser tests dispatch
 * one more). Running the list twice would race itself: the second run sees
 * `openFile() === 'busy'` for everything. So a pick that is still on the way in is
 * remembered, and the same pick is ignored.
 */
async function openPicked(files: AdbSource[]): Promise<void> {
  if (picking) {
    if (files.length === picking.length && pickSig(files) === pickSig(picking)) return;
    queuedPick = files;      // a real second pick: run it once this one settles
    return;
  }
  picking = files;
  try {
    // Every picked file goes into the dropdown's catalogue (header read only). The ones
    // that fit are loaded right away; the rest wait there for the reader to choose —
    // choosing one then evicts the least recently used database (author 2026-10).
    for (const f of files) await catalogAddFile(f);
    // ONE file = the reader wants to see it now: it opens even when five are already
    // open (the least recently used gives way). A multi-file pick loads while there is
    // room and leaves the rest in the dropdown.
    const always = files.length === 1;
    for (const f of files) {
      if (!always && openDbs.length >= MAX_DBS) break;
      const r = await openFile(f);
      dbLog.push('pick ' + f.name + ' -> ' + r);
      if (dbLog.length > 40) dbLog.shift();
      if (r) { try { localStorage.setItem(LAST_ADB_KEY, f.name); } catch { /* 私密模式 */ } }
      refreshStudyIndexButton();
    }
  } finally {
    picking = null;
  }
  const next = queuedPick;
  queuedPick = null;
  if (next) await openPicked(next);
}

/**
 * Desktop build only: the exe lists every .adb in its working directory (the host
 * reads just the headers) and opens one of them. On `file://` this is a no-op, so
 * one page serves both builds.
 *
 * 先開哪一本（作者 2026-10-18）：**優先有 logo 圖的庫**（例如 yinshun.adb，中間才有
 * 那張大圖），都沒有才開第一個。判斷只讀檔頭＋資源名稱表（`hasLogoResource`），
 * 不算「已載入」。
 */
async function bootDesktop(): Promise<void> {
  // 左上角：桌面版顯示建置時間（hover hint），有新版本時閃動、點擊更新，更新後顯示改版說明。
  // 網頁版沒有宿主，initDesktopBrand 直接返回（左上角就只是一行標題）。
  void initDesktopBrand((msg, kind) => setStatus(msg, kind ?? 'info'));
  void initDesktopWindowKeys();   // F11 全螢幕／Esc 回視窗（全螢幕時沒有標題列）
  // 以檔案開啟（作者 2026-11-08）：先問宿主「這次是不是雙擊某個 .adb 進來的」，
  // 清單才能預設照資料夾排（啟動檔那一夾在前、exe 資料夾在後）。
  const launch = await desktopLaunchAdb();
  if (launch) {
    setLaunchAdbPath(launch);
    setDbPickSort('dir', 1, false);   // 只套用到這次啟動，不覆寫使用者的排序偏好
  }
  const srcs = await refreshHostDbs();
  // 沒有書的時候，標題列的提示改成「說明手冊」：點它就打開內建手冊（作者 2026-11-06）。
  if (hostState().available) {
    const hint = document.getElementById('dbHint');
    if (hint) {
      hint.textContent = '說明手冊';
      hint.title = '開啟內建說明手冊';
      hint.style.cursor = 'pointer';
      hint.onclick = () => { void openBundledManual(true); };
    }
  }
  if (!srcs.length) {
    await bootWebAutoload();
    // 桌面版沒有任何書：打開內建說明手冊（作者 2026-11-06），打開失敗才退回引導卡。
    if (!await openBundledManual()) showWelcome();
    return;
  }
  // 作者 2026-11-01：啟動要把上次開著的 adb 全部開回來，不要每次都只剩一個。
  // 2026-11-08：雙擊檔案進來時，除了恢復上次的分頁，再把那一個開到最上面（active）。
  const launchSrc = launch
    ? srcs.find((s) => !!s.path && s.path.replace(/\\/g, '/').toLowerCase() === launch.replace(/\\/g, '/').toLowerCase()) ?? null
    : null;
  if (!openDbs.length) {
    const restored = await restoreOpenSet(srcs);
    // 恢復成功就不再用「挑一個有 logo 的」那條路；有雙擊檔時也不挑，等下面直接開它
    if (!restored && !launchSrc) await openPicked([await pickStartupDb(srcs)]);
  }
  if (launchSrc) {
    await openPicked([launchSrc]);
    if (openDbs.length) setStatus('已開啟 ' + launchSrc.name + '（雙擊的檔案）', 'info');
  } else if (launch) {
    setStatus('找不到雙擊開啟的 adb：' + (launch.split(/[\\/]/).pop() ?? launch), 'warn');
  }
  if (!openDbs.length && !await openBundledManual()) showWelcome();
  // 作者 2026-11-01：adb 更新只在「開啟 adb」時檢查（viewer.openFile 的 hook），
  // 這裡不再另外檢查、也不輪詢；啟動開庫本身就會觸發。
}

/**
 * 內建說明手冊（作者 2026-11-06）：`wails/assets/manual.adb` 打包進 exe，
 * 桌面版第一次開啟（資料夾裡還沒有書）時直接打開它，取代「按 📁 下載或開啟」的引導卡。
 * 網頁版沒有這個檔案（單檔 HTML 不帶 .adb），fetch 失敗就維持原本的引導。
 */
let manualTried = false;
let manualLoading = false;
async function openBundledManual(force = false): Promise<boolean> {
  if (openDbs.length || manualLoading) return false;
  if (manualTried && !force) return false;
  manualTried = true;
  manualLoading = true;
  // 不檢查宿主：桌面版有這個檔案，網頁版沒有（fetch 失敗就退回引導卡）。
  // 這樣 `http://…/index.html` 旁邊放 manual.adb 也能手動試。
  try {
    const res = await fetch('manual.adb', { cache: 'no-store' });
    if (!res.ok) {
      if (force) setStatus('找不到內建說明手冊（manual.adb）', 'err');
      return false;
    }
    const buf = await res.arrayBuffer();
    const file = new File([buf], 'manual.adb', { type: 'application/octet-stream' }) as unknown as AdbSource;
    await openPicked([file]);
    if (openDbs.length) {
      // 開庫不會自動開文件，中間會停在引導卡 → 直接把第一頁打開
      void revealHit(0, '說明手冊', 1, { mode: 'node', noMark: true });
      setStatus('已開啟內建說明手冊（📁 可切換到自己的資料庫）', 'info');
    }
    return openDbs.length > 0;
  } catch {
    if (force) setStatus('開啟內建說明手冊失敗', 'err');
    return false;
  } finally {
    manualLoading = false;
  }
}

/** 網頁版：上次開的 adb 檔名（同一個目錄才抓得到） */
const LAST_ADB_KEY = 'accelon26.lastAdb';

/**
 * 網頁版記住上次開的 adb（作者 2026-11-05）：
 * 開檔成功後把檔名寫進 localStorage；下次載入頁面時用 fetch 抓同一個檔自動開回來。
 * 只有「同一個目錄、http(s)」的情況可行；抓不到就維持原本的歡迎畫面。
 */
async function bootWebAutoload(): Promise<void> {
  if (openDbs.length) return;
  let name = '';
  try { name = localStorage.getItem(LAST_ADB_KEY) || ''; } catch { return; }
  if (!name) return;
  try {
    const res = await fetch(name, { cache: 'no-store' });
    if (!res.ok) return;
    const buf = await res.arrayBuffer();
    const file = new File([buf], name, { type: 'application/octet-stream' }) as unknown as AdbSource;
    await openPicked([file]);
    if (openDbs.length) setStatus('已自動開啟上次的資料庫：' + name, 'info');
  } catch { /* 抓不到就算了，維持手動選檔 */ }
}

/**
 * 依 settings.json 記下的清單，把上次開著的 adb 開回來（桌面版啟動用）。
 * 回傳有沒有恢復成功；false 就退回「挑一個有 logo 的庫」。
 *
 * 順序：紀錄是 dbTabs 由左到右，而 `openFile` 會把新開的放最左，
 * 所以**反著開**才會得到同樣的排列。開完再切回上次 active 的那一個。
 */
async function restoreOpenSet(srcs: AdbSource[]): Promise<boolean> {
  const set = savedOpenSet();
  if (!set) return false;
  const { found, missing, active } = resolveOpenSet(srcs, set);
  if (!found.length) {
    if (missing.length) setStatus('上次開著的 adb 找不到了（' + missing.map((m) => m.file).join('、') + '），改開現有的', 'warn');
    return false;
  }
  for (const src of [...found].reverse()) {
    if (openDbs.length >= MAX_DBS) break;
    try { await openFile(src); } catch { /* 單一檔壞掉不要擋其他 */ }
  }
  if (!openDbs.length) return false;
  if (active) {
    const recs = openDbRecs();
    const at = recs.findIndex((r) => recKey(r) === active);
    if (at >= 0 && openDbs[at] && activeSlot()?.id !== openDbs[at].id) switchTo(openDbs[at].id);
  }
  const names = openDbs.map((d) => d.name).join('、');
  setStatus(`已恢復上次開著的 ${openDbs.length} 個資料庫：${names}`, missing.length ? 'warn' : 'info');
  if (missing.length) console.warn('[open-set] 找不到：', missing.map((m) => m.file));
  return true;
}

/** 啟動要開的那一個：第一個有自帶 logo 的庫；都沒有就第一個。
 *  只探前 12 個（每個都只讀檔頭＋資源名稱表）；資料夾裡幾十個 adb 時不會拖慢啟動。 */
async function pickStartupDb(srcs: AdbSource[]): Promise<AdbSource> {
  for (const s of srcs.slice(0, 12)) {
    if (await hasLogoResource(s)) return s;
  }
  return srcs[0];
}

/**
 * 「操作導覽」可以做的事（作者 2026-10）。
 *
 * 播放器（tour.ts）**刻意不 import 這一支**：它只認得這個介面，所以不會有
 * ui → tour → ui 的循環，也不會為了加一個導覽動作就要改播放器。劇本裡能用的
 * 動作就是在這裡註冊的這些（`tools/build-tours.ts` 也照同一份名字做靜態檢查）。
 */
const TOUR_APP = {
  tab: (col: 'L' | 'R', name: string) => showTab(name, col === 'L' ? 'left' : 'right'),
  side: (col: 'L' | 'R', on: boolean) => setSide(col === 'L' ? 'left' : 'right', on),
  set: (key: string, value: string): boolean => {
    const on = value === '1' || value === 'on' || value === 'true' || value === '開';
    const box = (id: string, v: boolean) => {
      const e = document.getElementById(id) as HTMLInputElement | null;
      if (e) e.checked = v;
    };
    switch (key) {
      case 'advanced': setAdvanced(on); return true;
      case 'variants': setVariants(on); return true;
      case 'pagemarks': setPageMarks(on); box('setPageMarks', on); rerenderDoc(); void renderTextPane(); return true;
      case 'linetip': setLineTip(on); box('setLineTip', on); return true;
      case 'hardbreaks': setHardBreaks(on); box('showHardBreaks', on); rerenderDoc(); void renderTextPane(); return true;
      case 'raw': setRenderRaw(on); box('showRaw', on); rerenderDoc(); void renderTextPane(); return true;
      case 'simmode': setSimDisplay(Math.max(0, Math.min(2, Number(value) || 0)) as 0 | 1 | 2); return true;
      default: return false;
    }
  },
  call: async (name: string, arg: string): Promise<unknown> => {
    switch (name) {
      case 'openSettings': openSettings(); return true;
      case 'closeSettings': closeSettings(); return true;
      case 'openSearchAll': openSearchAll(); return true;
      case 'closeSearchAll': closeSearchAll(); return true;
      case 'openAbout': void openAbout(); return true;
      case 'runSearchAll': await runSearchAll(arg); return true;
      case 'dictLookup': await dictLookupAt(arg); return true;
      case 'search': await runSearch(arg); return true;
      default: return false;
    }
  },
  // `api:` 條件讀 state()；這是測試／診斷用的同一份快照，不是第二套狀態
  state: (): Record<string, unknown> => {
    const api = (window as unknown as { __accelon26?: { state?: () => Record<string, unknown> } }).__accelon26;
    return api?.state?.() ?? {};
  },
};

const JUMP_CHEAT_KEY = 'accelon26.jumpcheat';
/** 「輸入跳至提示」預設開；按過一次「不再提示」就存 0（作者 2026-11-01）。 */
function jumpCheatOn(): boolean {
  try { return localStorage.getItem(JUMP_CHEAT_KEY) !== '0'; } catch { return true; }
}
function hideJumpCheat(): void {
  const card = $('#jumpCheatCard') as HTMLElement | null;
  if (card) card.hidden = true;
}
function setJumpCheat(on: boolean): void {
  try { localStorage.setItem(JUMP_CHEAT_KEY, on ? '1' : '0'); } catch { /* 無痕模式 */ }
  const cb = $('#setJumpCheat') as HTMLInputElement | null;
  if (cb) cb.checked = on;
  if (!on) hideJumpCheat();
}

/** 搜尋框目前會走哪一種檢索（作者 2026-11-01；顯示在輸入框右側）。 */
function queryModeOf(s: string): string {
  const q = s.trim();
  if (!q) return '';
  if (isTocIndexQuery(q)) return '節點序號';
  if (isTocPathQuery(q)) return '目錄路徑';
  // 詞典庫的「#lex/daḍḍhāni」：先於 #行號，否則會被當成跳行。
  if (/^#?[\w.-]+\/.+/.test(q)) return '詞形';
  if (q.startsWith('#')) return '行號';
  if (/\sj=\d+-\d+$/.test(q) || /#[0-9]+(?:[-–—][0-9]+)?$/.test(q)) return '字元位置';
  if (parseTaishoCite(q)) return '大正引用';
  if (parseNoteQuery(q)) return '註／釋';
  if (parsePageCite(q, dbNameCandidates())) return '頁行';
  if (/^(?:[\w.-]+\?)?\d+p[\da-z-]+$/i.test(q)) return '頁 id';
  return '全文';
}

/**
 * 「跳至」語法提示 ＋「已存輸入」（作者 2026-11-01／2026-11-12）。
 *
 * 一張卡、四個分頁：提示／位置／此庫／全域。
 * - focus 且空白：有存項就立即顯示（可直接點）；沒有存項才照舊 1.5 秒後顯示「提示」。
 * - 搜尋框右側的 ☆（#savedOpen）可隨時開卡，帶文字時可「＋存目前輸入」。
 * - 位置分頁點一下＝跳；此庫／全域點一下＝搜。位置與詞分開，是因為走不同管線。
 */
interface SavedCardHooks {
  dbName?: () => string;
  run?: (text: string, bucket: 'pos' | 'db' | 'global') => void;
  syncMode?: () => void;
}
type SavedTab = 'hint' | 'pos' | 'db' | 'global';

function wireJumpCheat(input: HTMLInputElement | null, hooks?: SavedCardHooks): void {
  if (!input) return;
  const card = $('#jumpCheatCard') as HTMLElement | null;
  if (!card) return;
  const citeRow = card.querySelector<HTMLElement>('#ccCiteRow');
  const pageEl = card.querySelector<HTMLElement>('#ccPage');
  const pageHint = card.querySelector<HTMLElement>('#ccPageHint');
  const posEl = card.querySelector<HTMLElement>('#ccPos');
  const lineEl = card.querySelector<HTMLElement>('#ccLine');
  // 「不再提示」只綁一次（wireJumpCheat 會對兩個輸入框各呼叫一次）
  if (card.dataset.gotIt !== '1') {
    card.dataset.gotIt = '1';
    card.querySelector<HTMLButtonElement>('#ccGotIt')?.addEventListener('click', () => {
      setJumpCheat(false);
      setStatus('已關閉「輸入跳至提示」；可在 設置 → 閱讀 重新開啟', 'info');
    });
  }

  // 目前的已存分頁（只有 #query 那次會真的接上；其餘輸入框沿用同一張卡）
  let tab: SavedTab = 'hint';
  let onShowSaved: () => void = () => { /* 尚未接上已存分頁 */ };
  let savedHas: () => boolean = () => false;
  let onDbChanged: () => void = () => { /* 尚未接上已存分頁 */ };

  let timer = 0;
  let forced = false;
  const hide = (): void => { window.clearTimeout(timer); timer = 0; card.hidden = true; };
  const show = (): void => {
    if (!forced && document.activeElement !== input) return;
    if (!forced && input.value.trim()) return;
    const r = input.getBoundingClientRect();
    const width = Math.min(Math.max(r.width, 320), window.innerWidth - 16);
    const left = Math.min(Math.max(8, r.left), window.innerWidth - 8 - width);
    card.style.width = width + 'px';
    card.style.left = Math.round(left) + 'px';
    card.style.top = Math.round(r.bottom + 6) + 'px';
    card.hidden = false;
    onShowSaved();
  };

  // ── 已存輸入分頁：整張卡只接一次（避免第二次呼叫把分頁藏掉／重複綁事件）──
  if (hooks && card.dataset.savedWired !== '1') {
    card.dataset.savedWired = '1';
    const TAB_KEY = 'accelon26.savedInputs.tab';
    const readTab = (): SavedTab => {
      try {
        const v = localStorage.getItem(TAB_KEY);
        if (v === 'pos' || v === 'db' || v === 'global' || v === 'hint') return v;
      } catch { /* 無痕模式 */ }
      return 'hint';
    };
    const writeTab = (t: SavedTab): void => { try { localStorage.setItem(TAB_KEY, t); } catch { /* 無痕模式 */ } };
    const dbName = (): string => hooks.dbName?.() ?? (reader?.header.dbname ?? '');
    const tabs = Array.from(card.querySelectorAll<HTMLButtonElement>('.ccTab'));
    const panes = Array.from(card.querySelectorAll<HTMLElement>('.ccPane'));
    const lists: Record<string, HTMLElement | null> = {
      pos: card.querySelector('[data-cc-list="pos"]'),
      db: card.querySelector('[data-cc-list="db"]'),
      global: card.querySelector('[data-cc-list="global"]'),
    };
    const saveBtn = card.querySelector<HTMLButtonElement>('#ccSave');
    const clearBtn = card.querySelector<HTMLButtonElement>('#ccClear');
    const noteEl = card.querySelector<HTMLElement>('#ccNote');
    const gotItBtn = card.querySelector<HTMLElement>('#ccGotIt');

    const hasSaved = (): boolean => {
      const d = dbName();
      return listSaved(d, 'pos').length + listSaved(d, 'db').length + listSaved('', 'global').length > 0;
    };
    const syncFooter = (): void => {
      const onSaved = tab !== 'hint';
      if (saveBtn) saveBtn.hidden = !onSaved;
      if (clearBtn) clearBtn.hidden = !onSaved;
      if (noteEl) noteEl.hidden = onSaved;
      if (gotItBtn) gotItBtn.hidden = onSaved;
    };
    const rowFor = (bucket: 'pos' | 'db' | 'global', it: { id: string; text: string; label?: string }): HTMLElement => {
      const wrap = document.createElement('div');
      wrap.className = 'ccItem';
      const pick = document.createElement('button');
      pick.type = 'button';
      pick.className = 'ccPick';
      pick.textContent = it.label || it.text;
      pick.title = it.text;
      pick.addEventListener('click', () => {
        input.value = it.text;
        hooks.syncMode?.();
        hooks.run?.(it.text, bucket);
        hide();
      });
      const del = document.createElement('button');
      del.type = 'button';
      del.className = 'ccDel';
      del.textContent = '✕';
      del.title = '從清單移除';
      del.addEventListener('click', (ev) => {
        ev.stopPropagation();
        removeSaved(bucket === 'global' ? '' : dbName(), bucket, it.id);
        render(tab);
      });
      wrap.append(pick, del);
      return wrap;
    };
    const render = (t: SavedTab): void => {
      if (t === 'hint') return;
      const el = lists[t];
      if (!el) return;
      const items = t === 'global' ? listSaved('', 'global') : listSaved(dbName(), t);
      el.textContent = '';
      if (!items.length) {
        const d = document.createElement('div');
        d.className = 'ccEmpty';
        d.textContent = t === 'pos'
          ? '還沒有存位置；用選取選單「複製 → 存為位置」。'
          : t === 'db' ? '這個庫還沒有存詞；搜尋後點摘要會自動記下。'
            : '還沒有全域詞；打字後按「＋ 存目前輸入」。';
        el.appendChild(d);
        return;
      }
      for (const it of items) el.appendChild(rowFor(t, it));
    };
    const setTab = (t: SavedTab): void => {
      tab = t;
      writeTab(t);
      for (const b of tabs) b.classList.toggle('active', b.dataset.cc === t);
      for (const p of panes) p.hidden = p.dataset.cc !== t;
      syncFooter();
      render(t);
    };

    // 卡片 pointer-events:none（只有按鈕與清單可互動）；卡內按下時 preventDefault，
    // 免得輸入框失焦把卡收掉。
    card.addEventListener('mousedown', (ev) => ev.preventDefault());
    for (const b of tabs) b.addEventListener('click', () => setTab((b.dataset.cc as SavedTab) ?? 'hint'));
    saveBtn?.addEventListener('click', () => {
      if (tab === 'hint') return;
      const text = input.value.trim();
      if (!text) { setStatus('先輸入內容再存', 'warn'); return; }
      if (tab === 'pos' && !isPosition(text)) { setStatus('這不是位置寫法（例：49p15、y38p4#12-34）', 'warn'); return; }
      addSaved(tab === 'global' ? '' : dbName(), tab, text);
      setStatus('已存到「' + (tab === 'pos' ? '位置' : tab === 'db' ? '此庫' : '全域') + '」', 'info');
      render(tab);
    });
    clearBtn?.addEventListener('click', () => {
      if (tab === 'hint') return;
      clearSaved(tab === 'global' ? '' : dbName(), tab);
      setStatus('已清空這個分頁', 'info');
      render(tab);
    });
    // 搜尋框右側的 ☆：隨時開卡（可帶文字）。
    if (input.id === 'query') {
      document.getElementById('savedOpen')?.addEventListener('click', () => {
        forced = true;
        input.focus();
        show();
      });
    }

    savedHas = hasSaved;
    onShowSaved = () => { syncFooter(); render(tab); };
    onDbChanged = () => { render('pos'); render('db'); };
    setTab(readTab());
  }

  let filledFor = '';
  /**
   * 依目前 adb 調整卡片內容（作者 2026-11-01）：不是 taisho 就不顯示「大正引用」，
   * 例子也換成該庫的頁 id／dbname。
   */
  const fill = async (): Promise<void> => {
    const r = reader;
    const db = r?.header.dbname || '';
    if (!db || db === filledFor) return;
    filledFor = db;
    const isTaisho = /^taisho/i.test(db) || /大正/.test(r?.header.dbcname ?? '');
    if (citeRow) citeRow.hidden = !isTaisho;
    if (posEl) posEl.textContent = isTaisho ? 'taisho?5p2c#12-34' : `${db}?<頁 id>#12-34`;
    if (lineEl) lineEl.textContent = `#L123@${db}`;
    // 頁行引用（作者 2026-11-01）：例子依庫換（ys 有 46 部書、fuyan 只有 1 部）
    const pageLineEl = card.querySelector<HTMLElement>('#ccPageLine');
    if (pageLineEl) {
      const prefix = db.slice(0, 1).toLowerCase() || 'y';
      pageLineEl.textContent = /^ys/i.test(db) ? 'y38p7a8'
        : /^fuyan/i.test(db) ? 'f1p7a3'
          : `${prefix}1p7a8`;
    }
    // 換了庫：重畫已存的「位置／此庫」
    onDbChanged();
    if (isTaisho) {
      if (pageEl) pageEl.textContent = '8p848c';
      if (pageHint) pageHint.innerHTML = '、<code>49p15</code>（英文字母後的 0 可以省略）';
      return;
    }
    let sample = '';
    try {
      const av = r ? await r.attributeValues('頁.id') : null;
      const vals = av?.values ?? [];
      // 作者 2026-11-01：範例不要用 p0 這種頭幾頁；優先挑頁碼 8 的那一頁
      sample = vals.find((v) => /p0*8[a-z]?$/.test(v))
        ?? vals.find((v) => !/p0+$/.test(v))
        ?? vals[0]
        ?? '';
    } catch { /* 沒有頁 id 就用通用寫法 */ }
    if (pageEl) pageEl.textContent = sample || '頁 id';
    if (pageHint) pageHint.textContent = sample ? '（英文字母後的 0 可以省略；輸入片段即可）' : '（輸入頁 id 的一部份即可）';
  };

  input.addEventListener('focus', () => {
    hide();
    void fill();                       // 1.5 秒內先依 adb 換好內容
    if (hooks && savedHas()) { show(); return; }   // 有存項：立即顯示，方便直接點
    if (!jumpCheatOn()) return;
    if (!input.value.trim()) timer = window.setTimeout(show, 1500);
  });
  input.addEventListener('input', () => { forced = false; hide(); });
  input.addEventListener('blur', () => { forced = false; hide(); });
  // 捲動或視窗大小改變時，固定的卡片位置會不準；直接收起
  window.addEventListener('scroll', hide, true);
  window.addEventListener('resize', hide);
}

function boot() {
  applyCols();
  attachSplitter($('#splitLeft'), 'left');
  attachSplitter($('#splitRight'), 'right');
  $('#toggleLeft').onclick = () => toggleSide('left');
  $('#toggleRight').onclick = () => toggleSide('right');
  // 設置（齒輪）：主題、進階模式、繁簡通檢、文字顯示
  initVariants();
  initVariantAuto();
  initCaretStyle();
  initSettings();
  // 更新鏡像（作者 2026-10-29）：設定頁的選項＋自動探測；選好後 adb 清單重新讀
  initUpdateMirrorUi();
  void initUpdateMirror();
  // 主題（作者 2026-10-18）：暗色系／亮色系／春綠／秋黃，預設暗色系
  initTheme((name) => setStatus('主題：' + THEME_LABEL[name], 'info'));
  // 搜尋所有 adb（放大鏡，作者 2026-10）
  initSearchAll();
  // 右欄「詞典」分頁：點本文就查詞條（作者 2026-10）
  initDictPane();
  initLexPane();
  // 本文的 `<聯 n="詞">`（別名／參見）點擊後聯動到該詞條（作者 2026-10）
  initEntryLinks();
  // 本文的 `<註 n>` ↔ `<釋 n>` 腳注連動（作者 2026-10-26）
  initNoteLinks();
  // `<表>` 區塊的「下載」按鈕（厚觀法師 354 二，2026-11-21）
  initTableDownload();
  initParallelSegments();
  setDictHooks.current = () => { setSide('right', true); showTab('dict', 'right'); };
  // 詞卡（lex-pane）也是右欄分頁，不再用浮動 drawer（作者 2026-11-03）。
  setLexHooks.current = () => { setSide('right', true); showTab('lex', 'right'); };
  // 操作導覽（🎬）：劇本 → 宏 → 播放器，見 tour.ts 與 ts/tour/*.tour
  initTour(TOUR_APP);
  // 軟件說明（About）：點左上角 accelon26 開啟，順便檢查更新
  initAbout();
  // 快速鍵卡片（作者 2026-10-29）：About →「⌨ 快速鍵」；✕／背景／Esc 由它自己接
  initShortcuts();
  // 加入 Obsidian（作者 2026-10-25）：vault → adb，選單與兩個隱藏 input 都在這裡接線
  initVaultImport();
  // 取得更多 ADB（作者 2026-10-29）：桌面版從官網研究用資料庫下載，完成後重刷 📁 清單
  initAdbStore();
  initStudyIndex();
  // 🪾 left of the 文件內容 title: only on demand does the tree open up to the node
  // the document pane is sitting on, and scroll it into view
  const treeReveal = $('#treeReveal') as HTMLButtonElement | null;
  if (treeReveal) treeReveal.onclick = () => { void revealCursorInTree(); };
  setAdvanced(readAdvanced());
  window.addEventListener('resize', applyCols);

  // 字級：三顆按鈕（正文／左欄／右欄）——點一下 +2px、Alt+點 −2px（作者 2026-10）
  applySideFonts();
  setDocFont(readDocFont());                  // 套用儲存的字級，也同步按鈕提示
  const wireFontButton = (id: string, kind: 'left' | 'body' | 'right') => {
    const btn = document.getElementById(id) as HTMLButtonElement | null;
    if (!btn) return;
    btn.onclick = (ev) => {
      const px = stepFontSize(kind, ev.altKey);
      setStatus(`${id === 'fsBodyPick' ? '正文' : id === 'fsLeftPick' ? '左欄' : '右欄'}字級 ${px}px`, 'info');
    };
  };
  wireFontButton('fsBodyPick', 'body');
  wireFontButton('fsLeftPick', 'left');
  wireFontButton('fsRightPick', 'right');
  syncFontButtons();
  // 「原書分行」：保留原書的硬換行（預設開）；取消＝文字連著排、<頁> 變成行內頁碼
  const showHardBreaks = $('#showHardBreaks') as HTMLInputElement;
  showHardBreaks.checked = hardBreaksOn();
  showHardBreaks.onchange = () => {
    setHardBreaks(showHardBreaks.checked);
    rerenderDoc();
    void renderTextPane();
    setStatus(showHardBreaks.checked ? '原書分行：保留原書的硬換行' : '原書分行：關閉（文字連著排，只有標題與空行換段）', 'info');
  };
  // 「原始文件」已取消（作者 2026-10-24），改成鉛筆：進入／離開這一頁的編輯態。
  const editBtn = $('#editBtn') as HTMLButtonElement | null;
  if (editBtn) {
    // mousedown 在瀏覽器收合選取之前先記住本文選取，進編輯後才能捲到它
    editBtn.addEventListener('mousedown', () => rememberDocSelection(), true);
    editBtn.onclick = () => {
      const s = docSession();
      if (!s) return;
      if (s.editing) exitEdit(s); else enterEdit(s, true);
    };
  }
  const showDiff = $('#showDiff') as HTMLInputElement | null;
  if (showDiff) showDiff.onchange = () => {
    const s = docSession();
    if (!s) return;
    s.showDiff = showDiff.checked;
    renderDoc(s);
  };
  // 設定／測試仍可能呼叫 raw；有舊元素才綁（新介面沒有）
  const showRaw = $('#showRaw') as HTMLInputElement | null;
  if (showRaw) {
    showRaw.checked = renderRawOn();
    showRaw.onchange = () => {
      setRenderRaw(showRaw.checked);
      rerenderDoc();
      void renderTextPane();
      setStatus(showRaw.checked ? '顯示原始文件（不渲染標籤）' : '渲染標籤（預設）', 'info');
    };
  }  // 「不換行（自動字級）」按鈕已移除（作者 2026-10：讓讀者自己用上面的下拉調整字級）。
  // autoFitFont() 仍留在 `window.__accelon26` 供診斷使用。

  // opening another database: the file picker before the first one, the Chinese
  // name button afterwards
  const fileInput = $('#file') as HTMLInputElement;
  // The picker accepts several files at once. They are opened one after another (each
  // openFile is async and rewrites the globals), and only the first MAX_DBS that fit are
  // kept — the rest are reported, not silently dropped.
  fileInput.onchange = () => {
    const picked = [...(fileInput.files ?? [])];
    if (picked.length) void openPicked(picked);
  };
  // 「加入 adb」是 adb 下拉（📁）的第一項，由 dbs.ts 的 renderDbPick 產生；
  // header 不再有獨立的 ＋ 按鈕（作者 2026-10）。file:// 版才有這一項，
  // 桌面版啟動時就把工作目錄的 adb 列好了。
  // adb 清單（作者 2026-10）：黃色資料夾按鈕按一下才展開，點空白處收起來
  const pickBtn = $('#dbPickBtn') as HTMLButtonElement | null;
  if (pickBtn) {
    pickBtn.onclick = (ev) => {
      ev.stopPropagation();
      // file:// 版而且還沒開過任何 adb：直接開檔案挑選（作者 2026-10-18），
      // 不必先展開空選單再按「＋ 加入 adb」。
      if (catalogEmpty() && needsAddItem()) { pickAddFile(); return; }
      setDbPickOpen();
    };
    document.addEventListener('click', (ev) => {
      if (!dbPickOpen()) return;
      const wrap = document.querySelector('.dbPickWrap');
      if (wrap && !wrap.contains(ev.target as Node)) setDbPickOpen(false);
    });
    document.addEventListener('keydown', (ev) => {
      if (ev.key === 'Escape' && dbPickOpen()) setDbPickOpen(false);
    });
  }
  setDbHooks({ refresh: () => { refreshAll(); void refreshReverse(); void repaintSummary(); }, clear: clearDbUi });
  // 作者 2026-11-01：「開著哪幾個 adb」與「本文的捲動／選取區」**只在離開 exe 之前**
  // 存一次（saveOnExit）—— 平時不寫。三個訊號都接：beforeunload（瀏覽器／WebView2）、
  // pagehide（部分環境只發這個）、以及 Wails 的 WindowClosing（Go 端 ExecJS 呼叫）。
  window.addEventListener('beforeunload', () => saveOnExit());
  window.addEventListener('pagehide', () => saveOnExit());
  // 舊版曾把「開著哪幾個 adb（含路徑）」寫進 settings.json；settings.json 不該放
  // 這台機器的路徑（別人的環境不一樣），啟動時清掉一次（作者 2026-11-01）。
  void dropLegacyReadingSetting();
  // 「閱讀狀態」匯出需要的介面資訊（read-state.ts 只負責組 JSON，值由這裡給）
  setReadStateUiInfo(() => ({
    leftTab: $('#colLeft .tabBtn.active')?.getAttribute('data-tab') ?? null,
    rightTab: $('#colRight .tabBtn.active')?.getAttribute('data-tab') ?? null,
    cols: readCols(),
    theme: themeOf(),
    advanced,
    build: ((window as unknown as { __ACCELON_BUILD__?: { buildTimeText?: string } }).__ACCELON_BUILD__?.buildTimeText) ?? '',
    backend: backendKind(reader?.io ?? null),
    searchQuery: lastQuery,
    hitTotal: hitTotal(),
    snippetScope: snippetScope ? { from: snippetScope.realm.from, to: snippetScope.realm.to, label: snippetScope.label } : null,
    cursorNode: cursorNode ? { va: cursorNode.va, tag: cursorNode.tag, name: nodeLabelOf(cursorNode) } : null,
    lastLink,
    pagerLog: pagerLog.slice(-4),
    dbLog,
    dirActive,
    docRows: document.querySelectorAll('#docText .docLine').length,
    marks: document.querySelectorAll('#docText mark.docHit').length,
  }));
  // 共享 docTab（作者 2026-11-01）：點分頁只換本文、**不換 adb**；
  // 要切庫是按 header 的 🌲（`revealCursorInTree` 會處理），所以這裡不再需要 hook。

  // dbChip 的「n 頁修訂」按鈕 → 產生新 ADB（file:// 版下載 blob）；F2 也走這裡
  const requestRebuild = (): void => {
    const slot = activeSlot();
    if (!reader || !slot) { setStatus('請先開啟 adb 再重建', 'err'); return; }
    if (reader.header.size > EDIT_SIZE_LIMIT) {
      setStatus('這個 adb 超過 50 MB：唯讀，不能存檔', 'err');
      return;
    }
    const modal = document.getElementById('editModal');
    if (modal && !modal.hidden) return;   // 已經在重建／回滾流程
    flushEdit();
    const es = findSession(sourceKey(slot.file));
    if ((!es || editCount(es) === 0) && !extraRevisions(reader).length) {
      setStatus('目前沒有未產生的修訂；請先編輯或匯入 revisions 再用 F2', 'err');
      return;
    }
    void rebuildAndDownload(reader, { id: slot.id, name: slot.name, file: slot.file }, {
      status: (msg, kind) => setStatus(msg, kind ?? 'info'),
      openFile: (f) => openFile(f),
      // 桌面版覆蓋原檔後：關掉舊的庫，用宿主的新檔頭重新開啟（作者 2026-10-27）
      reloadPath: async (path) => {
        closeDb(slot.id);
        const fresh = (await desktopSources()).find((s) => s.path === path);
        if (!fresh) return false;
        await openFile(fresh);
        return true;
      },
    });
  };
  window.addEventListener('accelon26:rebuild', (ev) => {
    const id = Number((ev as CustomEvent).detail?.id ?? 0);
    const slot = openDbs.find((d) => d.id === id);
    if (!slot) return;
    if (activeSlot()?.id !== id) switchTo(id);
    requestRebuild();
  });

  // 功能鍵（作者 2026-10-25）：F1 導覽、F2 重建、F3 編輯、F9 元素檢查
  const anyModalOpen = (): boolean => ['settingsBox', 'allSearchBox', 'aboutBox', 'editModal']
    .some((id) => { const el = document.getElementById(id); return !!el && !el.hidden; });
  const toggleEditHotkey = (): void => {
    const s = docSession();
    if (!s) { setStatus('目前沒有本文分頁', 'err'); return; }
    if (s.history) { setStatus('歷史版本只能檢視，不能編輯', 'err'); return; }
    if (s.editing) exitEdit(s);
    else {
      // F3 用鍵盤觸發，選取區還保留著：先抓當下的選取（無選取就記中線行），
      // 進編輯後才能選中同一段／大致捲到那裡（作者 2026-11-10）。
      rememberDocSelection();
      enterEdit(s, true);
    }
  };
  window.addEventListener('keydown', (ev) => {
    const mod = ev.ctrlKey || ev.metaKey;
    if (!mod || ev.shiftKey || ev.repeat || ev.defaultPrevented) return;
    if (ev.key.toLowerCase() !== 'b') return;
    ev.preventDefault();
    ev.stopPropagation();
    if (anyModalOpen()) return;
    if (ev.altKey) {
      toggleSide('right');
      setStatus('右欄：' + (readCols().right > 0 ? '開' : '關') + '（Ctrl+Alt+B）', 'info');
    } else {
      toggleSide('left');
      setStatus('左欄：' + (readCols().left > 0 ? '開' : '關') + '（Ctrl+B）', 'info');
    }
  }, true);
  // Ctrl+Alt+F：把 focus 移到左欄目前分頁的輸入框（作者 2026-11-01）
  window.addEventListener('keydown', (ev) => {
    const mod = ev.ctrlKey || ev.metaKey;
    if (!mod || !ev.altKey || ev.shiftKey || ev.repeat || ev.defaultPrevented) return;
    if ((ev.code || '').replace(/^Key/, '').toLowerCase() !== 'f'
      && ev.key.toLowerCase() !== 'f') return;
    ev.preventDefault();
    ev.stopPropagation();
    if (anyModalOpen()) return;
    if (readCols().left <= 0) toggleSide('left');
    let target = document.querySelector<HTMLInputElement>('#colLeft .tabPane.active input[type="search"]');
    if (!target) {
      // 目前分頁（書籤／目錄…）沒有輸入框：切回目錄再 focus 搜尋框
      showTab('dir', 'left');
      target = document.getElementById('query') as HTMLInputElement | null;
    }
    target?.focus();
  }, true);
  // Alt+1…5 切換 adb；Alt+O 開 adb 清單；Alt+S 搜尋所有 adb；Alt+A 關於；
  // Alt+←／→ 上一頁／下一頁（2026-10-30）
  window.addEventListener('keydown', (ev) => {
    if (ev.defaultPrevented || ev.repeat || ev.ctrlKey || ev.metaKey || ev.shiftKey || !ev.altKey) return;
    if (ev.key === 'ArrowLeft' || ev.key === 'ArrowRight') {
      ev.preventDefault();
      ev.stopPropagation();
      if (anyModalOpen()) return;
      const id = ev.key === 'ArrowLeft' ? 'pagePrev' : 'pageNext';
      const btn = document.getElementById(id) as HTMLButtonElement | null;
      const bar = document.getElementById('docPager');
      if (!btn || (bar && bar.hidden) || btn.getAttribute('aria-disabled') === 'true') {
        setStatus(ev.key === 'ArrowLeft' ? '沒有上一頁（Alt+←）' : '沒有下一頁（Alt+→）', 'warn');
        return;
      }
      btn.click();
      return;
    }
    const m = /^(?:Digit|Numpad)([1-5])$/.exec(ev.code ?? '');
    const n = m ? Number(m[1]) : (/^[1-5]$/.test(ev.key) ? Number(ev.key) : 0);
    const code = (ev.code || '').replace(/^Key/, '').toLowerCase();
    if (!n && code !== 'o' && code !== 's' && code !== 'a') return;
    ev.preventDefault();
    ev.stopPropagation();
    if (n) {
      if (anyModalOpen()) return;
      const slot = openDbs[n - 1];
      if (!slot) { setStatus(`Alt+${n}：沒有第 ${n} 個已開啟的 adb`, 'warn'); return; }
      if (activeSlot()?.id !== slot.id) switchTo(slot.id);
      setStatus(`切換到 ${slot.name}（Alt+${n}）`, 'info');
      return;
    }
    if (code === 'o') {
      if (anyModalOpen()) return;
      setDbPickOpen(true, true);          // 開著，↑↓ 選、Enter 開
      return;
    }
    if (code === 's') {
      if (anyModalOpen()) return;
      openSearchAll();
      requestAnimationFrame(() => (document.getElementById('allSearchQuery') as HTMLInputElement | null)?.focus());
      return;
    }
    if (code === 'a') {
      if (aboutState().open) closeAbout(); else void openAbout();
    }
  }, true);
  window.addEventListener('keydown', (ev) => {
    if (ev.defaultPrevented || ev.repeat || ev.ctrlKey || ev.metaKey || ev.altKey) return;
    switch (ev.key) {
      case 'F1':
        ev.preventDefault();
        startTour(true);   // 熱鍵固定從導覽第一頁開始
        break;
      case 'F2':
        ev.preventDefault();
        if (!anyModalOpen()) requestRebuild();
        break;
      case 'F3':
        ev.preventDefault();
        if (!anyModalOpen()) toggleEditHotkey();
        break;
      case 'F9':
        ev.preventDefault();
        // #docText 有光標時：F9 先複製光標位置（可貼回「跳至」跳回）；沒有才走元素檢查器
        void caretCopyRef().then((handled) => { if (!handled) toggleInspect((msg, kind) => setStatus(msg, kind ?? 'info')); });
        break;
    }
  }, true);
  // 修訂頁點某一頁：開一個歷史版本分頁，自動顯示 diff（唯讀）
  window.addEventListener('accelon26:history', (ev) => {
    const detail = (ev as CustomEvent).detail;
    if (detail?.page) void openHistoryPage(detail);
  });
  // 修訂頁的「退回上一版」按鈕
  window.addEventListener('accelon26:rollback', () => {
    const slot = activeSlot();
    if (!slot || !reader) return;
    flushEdit();
    void rollbackAndDownload(reader, { id: slot.id, name: slot.name, file: slot.file }, {
      status: (msg, kind) => setStatus(msg, kind ?? 'info'),
      openFile: (f) => openFile(f),
    });
  });
  // headless 測試／診斷：直接回傳重建結果（不觸發下載）
  (window as any).__accelon26EditBuild = async () => {
    const slot = activeSlot();
    if (!reader || !slot) return null;
    flushEdit();
    const res = await runRebuild(reader, { id: slot.id, name: slot.name, file: slot.file }, { status: (m, k) => setStatus(m, k ?? 'info') });
    return res ? { filename: res.filename, revisionId: res.revisionId, pages: res.pages, size: res.bytes.length } : null;
  };
  (window as any).__accelon26OpenBuilt = async () => {
    const slot = activeSlot();
    if (!reader || !slot) return null;
    flushEdit();
    const res = await runRebuild(reader, { id: slot.id, name: slot.name, file: slot.file }, { status: (m, k) => setStatus(m, k ?? 'info') });
    if (!res) return null;
    const file = new File([res.bytes as unknown as BlobPart], res.filename, { type: 'application/octet-stream', lastModified: Date.now() }) as unknown as AdbSource;
    await openFile(file);
    return { name: res.filename, size: res.bytes.length, revisionId: res.revisionId };
  };
  // 有未產生的修訂就攔一下關閉（瀏覽器只允許顯示制式訊息）
  window.addEventListener('beforeunload', (ev) => {
    saveLastReadNow();
    const dirty = openDbs.some((d) => editCount(findSession(sourceKey(d.file))) > 0);
    if (!dirty) return;
    ev.preventDefault();
    ev.returnValue = '';
  });


  // #行號（可帶 @db）＝跳到那一行；輸入時不搜尋，等 Enter（作者 2026-10-25）。
  // 加上 `:欄`（F9 複製光標位置用的語法）＝跳那一行後再落光標到該欄（作者 2026-11-24）。
  const lineJumpTarget = (q: string): { line: number; col: number | null; db: string | null } | null => {
    const m = /^#(?:L)?(\d+)(?::(\d+))?(?:@([^\s@]+))?$/i.exec(q.trim());
    return m ? { line: Number(m[1]), col: m[2] != null ? Number(m[2]) : null, db: m[3] || null } : null;
  };
  setJumpLineHook((line) => void jumpToLine({ line, col: null, db: null }));
  const jumpToLine = async (target: { line: number; col: number | null; db: string | null }): Promise<void> => {
    if (!reader || !mapper) { setStatus('請先開啟 adb', 'err'); return; }
    const now = (reader.header.dbname || '').toLowerCase();
    if (target.db && target.db.toLowerCase() !== now) {
      setStatus('這一行屬於 ' + target.db + '；請先開啟或切換到那個庫', 'err');
      return;
    }
    const v = mapper.linesVirtual;
    if (target.line < 0 || target.line >= v.length) {
      setStatus('沒有第 ' + fmtInt(target.line) + ' 行', 'err');
      return;
    }
    // 目前分頁的 realm 已經包含這一行就留在原分頁，不要為此另開整個檔的分頁
    const act = docSession();
    if (act && !act.history && ctxOf(act)?.dbId === (activeSlot()?.id ?? 0)) {
      const b = boundsOfRealm(ctxOf(act), act.realm);
      if (target.line >= b.first && target.line <= b.last) {
        await ensurePage(act, target.line);
        requestAnimationFrame(() => {
          document.getElementById('L' + target.line)?.scrollIntoView({ block: 'center' });
          if (target.col != null) caretJumpTo(target.line, target.col);
        });
        setStatus(target.col != null ? '跳到第 ' + fmtInt(target.line) + ' 行、光標第 ' + fmtInt(target.col) + ' 字' : '跳到第 ' + fmtInt(target.line) + ' 行', 'info');
        return;
      }
    }
    await showLine(target.line, v[target.line]);
    requestAnimationFrame(() => {
      document.getElementById('L' + target.line)?.scrollIntoView({ block: 'center' });
      if (target.col != null) caretJumpTo(target.line, target.col);
    });
    setStatus(target.col != null ? '跳到第 ' + fmtInt(target.line) + ' 行、光標第 ' + fmtInt(target.col) + ' 字' : '跳到第 ' + fmtInt(target.line) + ' 行', 'info');
  };
  /**
   * 全文搜尋的 Enter：直接跳到第一筆（2026-10-31）。
   * 不自己開本文，而是點第一個 snippet，讓它走原本的「開本文／塗色／記住 active」流程。
   */
  const jumpToFirstHit = (q: string): boolean => {
    const first = document.querySelector<HTMLElement>('#searchList .snippet[data-va]');
    if (!first) return false;
    first.click();
    return true;
  };
  // 作者 2026-11-01：「跳至」分頁取消，併進第一個目錄樹的搜尋框。
  // 先當全文搜尋；**搜尋找不到時**才判讀頁 id／大正引用／字元級位置語法。
  const tryJumpQuery = async (q: string): Promise<void> => {
    if (await jumpByQuery(q)) return;
    setStatus(`「${q}」沒有結果`, 'warn');
  };
  // live search: re-run on every keystroke (posting lists are cached per token)
  const query = $('#query') as HTMLInputElement;
  const modeBadge = $('#queryMode') as HTMLElement | null;
  /** 作者 2026-11-01：在搜尋框右側顯示目前觸發的檢索模式 */
  const syncQueryMode = (): void => {
    if (!modeBadge) return;
    const mode = queryModeOf(query.value);
    modeBadge.hidden = !mode;
    modeBadge.textContent = mode;
  };
  syncQueryMode();
  let timer: number | undefined;
  const isPathMode = (): boolean => {
    const m = queryModeOf(query.value);
    return m === '目錄路徑' || m === '節點序號';
  };
  query.oninput = (ev) => {
    window.clearTimeout(timer);
    syncQueryMode();
    // 貼上引用複製／字元位置（`ys?38p74a#229-231`、`( … )`）：直接跳，
    // 不要再當全文搜尋而顯示「沒有結果」（作者 2026-11-06）。
    if ((ev as InputEvent).inputType === 'insertFromPaste') {
      const text = query.value.trim();
      if (text && (parseCharPosition(text) || findCharPosition(text))) {
        void jumpByQuery(text);
        return;
      }
    }
    // 目錄路徑／節點序號（作者 2026-11-01）：不跑全文搜尋、不要摘要；等 Enter 再跳
    if (isPathMode()) {
      if (lastQuery || lastResult) void runSearch('');   // 清掉上一輪摘要與塗色
      return;
    }
    // #行號：等 Enter，不要邊打邊查
    if (lineJumpTarget(query.value)) return;
    timer = window.setTimeout(() => void runSearch(query.value), 120);
  };
  query.onkeydown = (ev) => {
    if (ev.key === 'Enter') {
      ev.preventDefault();
      window.clearTimeout(timer);
      const jump = lineJumpTarget(query.value);
      if (jump) { void jumpToLine(jump); return; }
      const q = query.value.trim();
      if (!q) return;
      // 目錄路徑：直接走 TOC，不經過搜尋（作者 2026-11-01）
      if (isTocIndexQuery(q)) { void jumpByTocIndex(q); return; }
      if (isTocPathQuery(q)) { void jumpByTocPath(q); return; }
      // 貼上「引用複製」的整段（《書名》…（p.93））或字元級位置時，先當跳頁：
      // 這種字串搜尋也命中得到，但命中的是「某一段」；讀者要的是「那一頁」。
      if (looksLikeQuote(q)) {
        void jumpByQuery(q).then((ok) => {
          if (ok) return;
          void runSearch(query.value, { subtoken: true }).then(() => {
            if (!jumpToFirstHit(q)) setStatus(`「${q}」沒有結果`, 'warn');
          });
        });
        return;
      }
      // 全文搜尋：Enter 直接跳到第一筆（2026-10-31）。同一個查詢不必重跑；
      // 但上一次 0 筆時要重跑一次（帶「詞內」回退，作者 2026-11-03）。
      if (lastQuery === q && lastResult && lastResult.hits.length) {
        if (jumpToFirstHit(q)) return;
        void tryJumpQuery(q);
        return;
      }
      void runSearch(query.value, { subtoken: true }).then(() => {
        if (jumpToFirstHit(q)) return;
        void tryJumpQuery(q);
      });
      return;
    }
    // Escape must NOT clear the box (author, 2026-10): the ✕ is the way to clear, and
    // Escape is how you leave the field without losing the query. `<input type="search">`
    // clears ITSELF on Escape (Chromium default action), so the event has to be stopped.
    if (ev.key === 'Escape') ev.preventDefault();
  };
  wireJumpCheat(query, {
    dbName: () => reader?.header.dbname ?? '',
    run: (text, bucket) => {
      if (bucket === 'pos') void tryJumpQuery(text);
      else void runSearch(text, { subtoken: true });
    },
    syncMode: syncQueryMode,
  });
  $('#searchList').addEventListener('scroll', (ev) => {
    const el = ev.target as HTMLElement;
    if (!lastResult) return;
    const pool = snippetScope
      ? lastResult.hits.filter((h) => h.va >= snippetScope!.realm.from && h.va < snippetScope!.realm.to).length
      : lastResult.hits.length;
    if (el.scrollTop + el.clientHeight > el.scrollHeight - 200 && snippetShown < pool) showMoreSnippets();
  });

  // 頻次 and 西文 have their OWN inputs (the two panes are independent searches);
  // both re-render on input, with the same small debounce as the 目錄 box.
  const wireOwnSearch = (inputSel: string, clearSel: string,
    run: () => void | Promise<unknown>, after?: { input?: () => void; enter?: () => void }) => {
    const input = $(inputSel) as HTMLInputElement | null;
    if (!input) return;
    let t: number | undefined;
    let seq = 0;
    input.oninput = () => {
      window.clearTimeout(t);
      const my = ++seq;
      t = window.setTimeout(() => {
        const done = run();
        const cb = after?.input;
        if (cb) {
          // 使用者又打了字（或按 Enter）就不要用這一輪的舊清單自動開
          void Promise.resolve(done).then(() => { if (my === seq) cb(); });
        }
      }, 120);
    };
    input.onkeydown = (ev) => {
      if (ev.key === 'Enter') {
        window.clearTimeout(t);
        seq++;
        const done = run();
        // 等這一輪清單畫好再跳（詞組分頁 Enter 直接開第一條，作者 2026-11-06）
        if (after?.enter) void Promise.resolve(done).then(after.enter);
      }
      // Escape must NOT clear the box (author, 2026-10) — use the ✕. Without
      // preventDefault the `type="search"` field clears itself (Chromium default).
      if (ev.key === 'Escape') ev.preventDefault();
    };
    const clear = $(clearSel) as HTMLButtonElement | null;
    if (clear) clear.onclick = () => { input.value = ''; run(); input.focus(); };
  };
  wireOwnSearch('#freqQuery', '#freqClear', () => void renderFreq());
  wireOwnSearch('#latinQuery', '#latinClear', () => void renderLatin());
  wireOwnSearch('#glossaryQuery', '#glossaryClear', () => void renderGlossary());
  document.getElementById('glossaryMode')?.addEventListener('change', () => void renderGlossary());
  document.getElementById('glossaryMatch')?.addEventListener('change', () => void renderGlossary());
  // 相關概念分頁（concept 容器，2026-12-03）
  wireOwnSearch('#conceptQuery', '#conceptClear', () => void renderConcept());
  // 搜尋框「關鍵字展開」開關（expand 容器；預設 off＝原樣查）。單一圖示钮，點一下
  // 在 關↔聯集 兩態切換（省輸入區空間，取代舊「展開：…」下拉）。換模式就重跑目前查詢。
  const expandBtn = document.getElementById('expandBtn') as HTMLButtonElement | null;
  if (expandBtn) {
    const paintExpand = (): void => {
      const on = getExpandMode() !== 'off';
      expandBtn.setAttribute('aria-pressed', on ? 'true' : 'false');
      expandBtn.classList.toggle('on', on);
    };
    paintExpand();
    expandBtn.onclick = () => {
      setExpandMode(getExpandMode() === 'off' ? 'union' : 'off');
      paintExpand();
      const cur = ($('#query') as HTMLInputElement | null)?.value ?? '';
      void runSearch(cur);
    };
  }
  /** 詞組分頁：清單第一條＝最接近的詞條 */
  const termRows = (): HTMLElement[] =>
    [...document.querySelectorAll<HTMLElement>('#termsList .snippet[data-va]')];
  const activeShowsTerm = (row: HTMLElement): boolean => {
    const s = docSession();
    if (!s) return false;
    const from = Number(row.dataset.va);
    // 以條目起點認分頁：連續閱讀的 realm 起點是整本，不算「這一條的分頁」
    return Number.isFinite(from) && s.realm.from === from;
  };
  /** 開一條詞條；`newTab` 給 true 時保留目前分頁 */
  const openTermRow = (row: HTMLElement, newTab: boolean): void => {
    const from = Number(row.dataset.va);
    const to = Number(row.dataset.to);
    if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from) { row.click(); return; }
    const name = row.querySelector('b')?.textContent?.trim() ?? '';
    void revealHit(from, name, 1, { newTab, exact: true, realm: { from, to } });
  };
  /**
   * 字頭搜尋只有一筆時直接開它（作者 2026-11-06）。
   * 目前分頁已經就是這一條 → 不自動開；否則開一個新分頁，保留讀到一半的詞條。
   */
  const autoOpenSingleTerm = (): void => {
    if (!($('#termsQuery') as HTMLInputElement | null)?.value.trim()) return;
    const rows = termRows();
    if (rows.length !== 1 || activeShowsTerm(rows[0])) return;
    openTermRow(rows[0], true);
  };
  /** Enter：單筆一律另開新分頁（目前分頁已是它時，作者要能再開一個）；多筆開第一條 */
  const enterTerm = (): void => {
    if (!($('#termsQuery') as HTMLInputElement | null)?.value.trim()) return;
    const rows = termRows();
    if (!rows.length) return;
    if (rows.length === 1) { openTermRow(rows[0], true); return; }
    rows[0].click();
  };
  wireOwnSearch('#termsQuery', '#termsClear', () => renderTerms(),
    { input: autoOpenSingleTerm, enter: enterTerm });
  wireOwnSearch('#folioQuery', '#folioClear', () => void renderFolio());
  // 跳至（作者 2026-10）：邊打邊列符合的頁 id，Enter 直接跳到最接近的一頁。
  {
    const input = $('#jumpQuery') as HTMLInputElement | null;
    if (input) {
      wireJumpCheat(input);
      let t = 0;
      const run = (enter: boolean) => void renderJump(enter);
      input.oninput = (ev) => {
        window.clearTimeout(t);
        // 貼上引用複製／字元位置：直接跳，不要再等 120 ms 或只更新清單。
        if ((ev as InputEvent).inputType === 'insertFromPaste') {
          const text = input.value.trim();
          if (text && (parseCharPosition(text) || findCharPosition(text))) { run(true); return; }
        }
        t = window.setTimeout(() => run(false), 120);
      };
      input.onkeydown = (ev) => {
        if (ev.key === 'Enter') { window.clearTimeout(t); ev.preventDefault(); run(true); }
        if (ev.key === 'Escape') ev.preventDefault();
      };
      const clear = $('#jumpClear') as HTMLButtonElement | null;
      if (clear) clear.onclick = () => { input.value = ''; run(false); input.focus(); };
    }
  }
  const termsMode = $('#termsMode') as HTMLButtonElement | null;
  if (termsMode) {
    // 三態 toggle（作者 2026-10）：開頭 → 中間 → 結尾 → 開頭，不用下拉
    const CYCLE = ['start', 'mid', 'end'];
    const LABEL: Record<string, string> = { start: '開頭', mid: '中間', end: '結尾' };
    // 按鈕裡除了模式名還有「符合詞條數」（#termsCount，由 scopes.ts 寫）；
    // 所以只改名字那個 span，不能覆寫整個按鈕的 textContent。
    const nameEl = document.getElementById('termsModeName');
    const show = () => {
      const m = termsMode.dataset.mode ?? 'start';
      const label = LABEL[m] ?? '開頭';
      if (nameEl) nameEl.textContent = label;
      else termsMode.textContent = label;
      termsMode.title = `比對位置：${label}（按一下切換 開頭 → 中間 → 結尾）`;
    };
    show();
    termsMode.onclick = () => {
      const cur = termsMode.dataset.mode ?? 'start';
      const next = CYCLE[(CYCLE.indexOf(cur) + 1) % CYCLE.length];
      termsMode.dataset.mode = next;
      show();
      void renderTerms();
    };
  }
  const latinMode = $('#latinMode') as HTMLSelectElement | null;
  if (latinMode) latinMode.onchange = () => void renderLatin();

  // every left pane is built on demand — showTab() dispatches to its renderer
  $('#colLeft').querySelectorAll<HTMLElement>('.tabBtn').forEach((b) => {
    b.onclick = () => {
      // 再點一次「已經 active」的目錄分頁：把所有子孫收起來，只留第一層
      // （作者 2026-10）。其他分頁再點一次沒有特別行為。
      const again = b.classList.contains('active');
      showTab(b.dataset.tab!, 'left');
      if (again && b.dataset.tab === 'dir') collapseDirTree();
    };
  });
  $('#colRight').querySelectorAll<HTMLElement>('.tabBtn').forEach((b) => { b.onclick = () => showTab(b.dataset.tab!, 'right'); });
  // 一個 pane 有多棵 <樹> 時的下拉（taisho：經目／分卷、分書頻次／分卷頻次）
  const dirPick = $('#dirPick') as HTMLSelectElement | null;
  if (dirPick) dirPick.onchange = () => selectDirTree(Number(dirPick.value));
  const freqPick = $('#freqPick') as HTMLSelectElement | null;
  if (freqPick) freqPick.onchange = () => selectFreqTree(Number(freqPick.value));
  showTab('dir', 'left');
  showTab('dir', 'left');          // 目錄：搜尋 + 目錄樹

  $('#tokenRows')?.addEventListener('scroll', (ev) => {
    const el = ev.target as HTMLElement;
    if (el.scrollTop + el.clientHeight > el.scrollHeight - 300 && tokenOffset < tokenList.length) appendTokenRows();
  });
  const drop = document.body;
  drop.addEventListener('dragover', (e) => { e.preventDefault(); drop.classList.add('dragging'); });
  drop.addEventListener('dragleave', () => drop.classList.remove('dragging'));
  drop.addEventListener('drop', (e) => {
    e.preventDefault();
    drop.classList.remove('dragging');
    const f = e.dataTransfer?.files?.[0];
    if (f) void openFile(f);
  });
  initTextPane();   // Ctrl+點樹節點／本文分頁 → 右欄文字內容
  initXref();       // <聯 i="db?anchor"> 跨庫錨點（本文 ⇄ 右欄）
  initEmbed();      // <嵌 i="db?anchor"> 文內嵌入（transclusion）
  // 融視圖（R1 V6–V10）：boot 裝 observer，本文每次重畫自動補填；開關依本庫 <融> 數顯隱。
  initFusion($('#docText') as HTMLElement | null);
  {
    const box = $('#fusionOn') as HTMLInputElement | null;
    const wrap = $('#fusionWrap') as HTMLElement | null;
    if (box) {
      box.checked = fusionViewEnabled();
      box.onchange = () => {
        setFusionView(box.checked);
        disposeFusion();
        void rerenderDoc();                                        // 重畫本文（ON→殼 / OFF→透明）
        initFusion($('#docText') as HTMLElement | null);
      };
    }
    const syncFusionToggle = (): void => { if (wrap) wrap.hidden = !hasFusionTag(reader); };
    syncFusionToggle();
    const dtree = $('#dirTree');
    if (dtree && wrap) new MutationObserver(syncFusionToggle).observe(dtree, { childList: true, subtree: true });  // 換庫→重估顯隱
  }
  initHeatTab();    // 右欄「引紋」：反鏈的引用分布熱圖
  initMap();        // 左欄「對照」：高麗藏 ⇄ 大正藏 位置換算（goryeo_taisho.adb）
  initRevList();    // 反鏈清單抽屜
  initBookmarks();  // 左欄書籤＋選取文字選單
  initCaretMode();  // 閱讀態假光標＋鍵盤導航＋Shift 選取（#docText focus 自動開）
  setCaretStatus((msg, kind) => setStatus(msg, kind ?? 'info'));   // F9／還原光標的回報走同一條狀態列
  initAdbUpdate();  // #dbTabs 的資料庫更新（New）＋下載對話盒
  setEnsureRight(() => setSide('right', true));
  setOpenInMain((db, opts) => openInMain(db, opts));   // 右欄跨庫分頁 Ctrl+點 → 中間開啟
  renderDbPick();   // 下拉第一項是「加入 adb」（file:// 版）
  void bootDesktop().catch(() => showWelcome());   // desktop build: catalogue + open the adbs next to the exe
  setStatus('請開啟或下載資料庫（📁，或中間的按鈕）', 'info');
  showWelcomeWhenEmpty();
  // 引導卡的兩個按鈕（本文區委派；只有引導卡在的時候才會有 data-welcome）
  $('#docText')?.addEventListener('click', (ev) => {
    const b = (ev.target as Element | null)?.closest?.('[data-welcome]') as HTMLElement | null;
    if (!b) return;
    if (b.dataset.welcome === 'store') openAdbStore();
    else pickAddFile();
  });
  installDebugApi();
  // 「關於」預設在啟動時顯示（作者 2026-10-18）：它現在也是操作導覽的入口。
  // 放在最後，因為這一頁會讀取 logo／版本，也會順便檢查更新。
  showAboutOnStartup();
}

document.addEventListener('DOMContentLoaded', boot);

/**
 * 對照表（`align/posmap`）：2026-10-30 起住在 `goryeo_taisho.adb`，不再跟著
 * 高麗藏經文。map-pane 會先看目前這個庫（舊 goryeo.adb 仍有 align），再找
 * 開著的 goryeo_taisho，最後從 catalog 開檔。
 */
async function posmapOf(): Promise<PosMap | null> {
  return mapPosMap();
}

/** Test seam: the same functions the UI calls, reachable from DevTools. */
export function installDebugApi(): void {
(window as unknown as Record<string, unknown>).__accelon26 = {
  openFile, showLine, showToken, revealHit, vapaProbe, showTab, toggleSide,
  bookmarkState, citationForSelection, citationHtmlForSelection, citationDebug,
  /** 打包進 app 的書目登錄（目標 id／別名；不是 xref 本身） */
  bookCatalog: BOOK_CATALOG,
  workCatalog: WORK_CATALOG,
  bookById,
  findBooks,
  resolveBook,
  findWorks,
  resolveWork,
  workById,
  worksOfBook,
  sutraLookup: (q: string) => lookupBook('taisho', q),
  /** 大正藏 ⇄ 高麗藏 換址（需要開著帶 align 的 goryeo.adb） */
  /** 跨庫錨點：模擬點 <聯 i="db?anchor">（測試／診斷用） */
  xrefJump: async (v: string, fromRight = false, newTab = false, quote = '') => { await xrefJump(v, fromRight, newTab, quote); return true; },
  /** 在中间開啟某庫的一頁（設置頁的「在 taisho／wxzj 開啟」用同一條路徑） */
  openPage: (db: string, page: string, phrase = '') => openInMain(db, { anchor: page, label: page, phrase, exactLine: true }),
  xrefDebug: () => xrefDebug(),
  xrefProbe: (db: string, a: string) => xrefProbe(db, a),
  xrefPreview: (db: string, a: string, q?: string) => previewForeign(db, a, q),
  posmapConvert: async (addr: string) => {
    const pm = await posmapOf();
    if (!pm) return { error: '找不到對照表（請先開 goryeo_taisho.adb）' };
    const out = await convertText(addr);
    if ('error' in out) return { error: out.error };
    return {
      ...out,
      from: formatAddress(out.from),
      to: formatAddress((out.from.side === 'T' ? out.k : out.t) ?? out.from),
    };
  },
  /** adb 行號 → 位址 → 換址（han = 游標前的漢字數） */
  posmapLineOf: async (addr: string) => {
    const pm = await posmapOf();
    if (!pm) return { error: '找不到對照表' };
    const a = parseAddress(addr);
    if (!a) return { error: '看不懂位址' };
    return { line: pm.lineOfAddress(a.side, a) };
  },
  posmapAtLine: async (line: number, han = 0) => {
    const pm = await posmapOf();
    if (!pm) return { error: '找不到對照表（請先開 goryeo_taisho.adb）' };
    const at = await addressAtLine(line, han);
    if (!at) return { error: `第 ${line} 行不在對照範圍` };
    const out = await convertText(formatAddress(at));
    if ('error' in out) return { error: out.error };
    return {
      ...out,
      from: formatAddress(out.from),
      to: formatAddress((out.from.side === 'T' ? out.k : out.t) ?? out.from),
    };
  },
  /** 「對照」分頁的狀態（測試用） */
  mapState: () => mapState(),
  /** 搜尋找不到時的「跳至」語法（測試用；成功回 true） */
  jumpByQuery,
  /** 這個庫宣告的 <樹>（測試用：s=／t=／m= 與分頁名） */
  treesInfo: () => (session?.trees ?? []).map((t) => ({
    scope: t.scope, tiers: t.tiers, map: t.map ?? '', caption: t.caption ?? '', va: t.va,
  })),
  setSide, resetCols: () => saveCols(DEFAULT_COLS.left, DEFAULT_COLS.right),
  setCols: (left: number, right: number) => saveCols(left, right),
  /** 繁簡通檢：回傳切換後的值 */
  setVariants, toggleVariants, variantsOn: () => variantSearchOn(),
  caretDebug: () => caretDebug(),
  /** F9／驗證用：目前光標位置的可跳至字串（無光標或該行不在 DOM→null） */
  caretRef: () => caretRefString(),
  /** 驗證用：直接把光標落到 (line,col)，等同貼「跳至」引用落點 */
  caretJumpTo: (line: number, col: number) => caretJumpTo(line, col),
  variantAutoOn: () => variantAutoOn(), setVariantAuto: applyVariantAuto,
  /** 顯示原始文件（不渲染）：測試／指令用 */
  setRenderRaw, renderRawOn, rerenderDoc,
  /** 原書分行（保留硬換行／連著排） */
  setHardBreaks, hardBreaksOn,
  /** 顯示原書頁碼（<頁>／<_頁> 要不要渲染） */
  setPageMarks: (on: boolean) => { setPageMarks(on); rerenderDoc(); void renderTextPane(); },
  pageMarksOn,
  /** 設置彈窗 */
  openSettings, closeSettings, settingsState,
  /** 標籤樣式：測試／診斷用（清空後存檔；正常使用者在設置頁操作） */
  resetTagStyles: () => { resetTagStyles(); saveSettingsSoon(); },
  /** 搜尋所有 adb */
  openSearchAll, closeSearchAll, runSearchAll, searchAllState,
  /** 三種模式（作者 2026-11-01）：index／single／all；wildcardParse 給測試驗語法 */
  setAllSearchMode, allSearchMode, stopSearchAll,
  wildcardParse: (text: string) => { const p = parseWildcard(text); return { ok: p.ok, error: p.error ?? '', describe: p.describe, narrowChar: p.narrowChar }; },

  /** 詞典分頁 */
  dictLookupAt, dictPaneState,
  /** 操作導覽（🎬）：劇本 → 宏 → 播放器 */
  openTourMenu, playTour: (id: string, from?: number) => playTour(id, from), stopTour, tourState,
  /** 加入 Obsidian（vault → adb）：診斷／測試用（最近一次的檔名、大小、sha256） */
  vaultImport: vaultImportState,
  /** 軟件說明（About） */
  openAbout, closeAbout, aboutState,
  /** 研究用資料庫更新（測試／診斷用） */
  adbUpdate: adbUpdateState, checkAdbUpdates: () => checkAdbUpdates(true),
  openAdbUpdate: openAdbUpdateDialog, closeAdbUpdate: closeAdbUpdateDialog, paintAdbUpdateButton,
  /** 更新鏡像（測試／診斷用） */
  mirror: mirrorState, setMirrorMode, reprobeMirror,
  /** 快速鍵卡片（作者 2026-10-29）：About →「⌨ 快速鍵」 */
  openShortcuts, closeShortcuts,
  /** 頁行引用（作者 2026-11-01）：只解析，給測試／診斷用 */
  pageCite: (text: string) => { const c = parsePageCite(text, dbNameCandidates()); return c ? { db: c.db, book: c.book ?? null, page: c.page ?? null, col: c.col, line: c.line ?? null } : null; },
  /** 解析並回報會跳到哪一頁哪一行（會切換／開啟目標庫；測試用） */
  pageCiteResolve: async (text: string) => {
    const c = parsePageCite(text, dbNameCandidates());
    if (!c) return null;
    const hit = await resolvePageCite(c);
    return hit ? { db: hit.db, book: c.book, bookCount: hit.bookCount, pages: hit.pages, id: hit.id, col: hit.col, baseLine: hit.baseLine, line: hit.line } : null;
  },
  /** 搜尋框會走哪一種檢索（測試 use） */
  queryMode: (text: string) => queryModeOf(text),
  /** 腳注診斷（測試用）：某個 n 的所有 <註>/<釋>、各在哪一行哪一頁、帶什麼 pg */
  notePagesOf: (n: string) => notePagesOf(n),
  /** 平行段對讀（作者 2026-11-02）：清單、查段號 VA、打開某庫的某一段 */
  parallelDbs: () => PARALLEL_DBS.map((d) => ({ ...d })),
  segmentVa: async (n: string) => (reader ? segmentVa(reader, n) : null),
  openSegment: (file: string, n: string) => openSegment(file, n),
  shortcutsState: () => ({ open: shortcutsOpen(), count: shortcutCount() }),
  /** 修訂者 ID（About 頁／測試） */
  setUserId, userId: getUserId,
  cols: () => ({ ...readCols(), css: {
    left: document.documentElement.style.getPropertyValue('--left'),
    center: document.documentElement.style.getPropertyValue('--center'),
    right: document.documentElement.style.getPropertyValue('--right'),
  } }),
  status: () => statusText(),
  /** mount every 目錄樹 row (rows are mounted lazily; tests assert on the whole tree) */
  growTree: growTreeFully,
  treeSnapshot,
  setDocFont, autoFitFont, docFont: () => readDocFont(),
  setAdvanced, isAdvanced: () => advanced,
  /** 共享 docTab（跨庫分頁並存；測試與診斷用，作者 2026-11-01） */
  setSharedDocTabs, sharedDocTabsOn,
  /** 閱讀狀態（作者 2026-11-01；測試／診斷用，不會真的下載檔案） */
  readState: (name = '') => buildReadState(name),
  readStateJson: (name = '') => JSON.stringify(buildReadState(name), null, 2),
  readStateFilename: () => readStateFileName(getUserId(), new Date()),
  readStateApply: (json: string) => applyReadState(JSON.parse(json)),
  readStateLoadFile: (f: File) => loadReadStateFile(f),
  /** 上次開著哪幾個 adb（桌面版啟動恢復用；診斷看得到） */
  openSet: () => savedOpenSet(),
  /** 離開 exe 之前的那一次存檔（Wails 的 WindowClosing 會透過 ExecJS 呼叫；測試也用它） */
  saveOnExit,
  /** 測試用：模擬「重啟前的紀錄」，再呼叫 restoreOpenSet 驗恢復 */
  openSetWrite: (set: unknown) => { if (set) localStorage.setItem('accelon26.openset.v1', JSON.stringify(set)); else localStorage.removeItem('accelon26.openset.v1'); },
  openSetRestore: (srcs: AdbSource[]) => restoreOpenSet(srcs),
  catalogSources: () => catalog.map((e) => e.file),
  closeDbById: (id: number) => closeDb(id),
  openBreakdown: () => lastOpen,
  /** diagnostics: what a tree tier instance looks like at its VA */
  treeDebug: async (va: number) => {
    const el = await mapper!.elementAt(va);
    return el ? { kind: el.element.kind, text: el.element.text, tag: el.element.tag } : null;
  },
  treeTrace: () => (loadTree as unknown as { trace?: string[] }).trace ?? null,
  /** diagnostics for the "no wrapping" calculation */
  fitDebug: fitDebugInfo,
  /** diagnostics: what the painter would mark for the pinned hit */
  pinnedSpans: async () => (pinnedHit && mapper ? mapper.phraseSpans(pinnedHit.va, pinnedHit.units) : null),
  debugDoc: () => {
    const body = document.querySelector<HTMLElement>('#docText .docBody');
    return {
      rows: document.querySelectorAll('#docText .docLine').length,
      ids: [...document.querySelectorAll('#docText .docLine')].map((x) => x.id).join(','),
      markLines: [...document.querySelectorAll('#docText mark.docHit')].map((m) => m.closest('.docLine')?.id).join(','),
      clientWidth: body?.clientWidth ?? 0,
      scrollWidth: body?.scrollWidth ?? 0,
      longestLine: Math.max(0, ...lastDocLines.map((l) => l.length)),
      sample: lastDocLines.length,
    };
  },
  /**
   * 麵包屑與本文是否一致（作者 2026-11-01 回報「切換 adb／頁籤時 breadcrumb 與本文不一致」）。
   *
   * 全部從**畫面上的 DOM** 與**目前的 session** 各自算一次，再讓測試比對：
   *   * `rows`：畫面上實際出現的行號 → 應該落在目前分頁的 realm 範圍內
   *   * `textNode`：畫面上第一行（或釘選那一行）屬於哪個目錄節點
   *   * `anchorNode`：麵包屑用的那個 VA 屬於哪個節點（＝state 的 pinned.va / realm.from）
   *   * `trailLabels`：畫面上麵包屑的文字
   */
  trailInfo: () => {
    const s = docSession();
    const ctx = ctxOf(s);
    const v = ctx?.mapper?.linesVirtual ?? [];
    const d = dirTrees[dirActive];
    const nodeOfVa = (va: number): { va: number; label: string; depth: number } | null => {
      if (!d) return null;
      const n = nodeOwningVa(d.roots, va, docs);
      return n ? { va: n.va, label: d.labels.get(n.va) || n.label, depth: n.depth } : null;
    };
    const rows = [...document.querySelectorAll<HTMLElement>('#docText .docLine')].map((r) => Number(r.id.replace(/^L/, '')));
    const range = s ? (() => { const b = boundsOfRealm(ctxOf(s), s.realm); return { first: b.first, last: b.last }; })() : null;
    const pinnedLine = typeof s?.pinned?.line === 'number' ? s.pinned.line : null;
    const onPage = pinnedLine != null && rows.length > 0 && pinnedLine >= rows[0] && pinnedLine <= rows[rows.length - 1];
    // 麵包屑實際用的錨點（由 renderDoc 記下來）：釘選那一行在這一頁才用它，
    // 否則用這一頁的第一行（2026-11-01 修「麵包屑與本文不一致」）
    const anchorVa = trailAnchorVa() || (s ? (typeof s.pinned?.va === 'number' ? s.pinned.va : s.realm.from) : 0);
    return {
      db: ctx?.dbName ?? null,
      isActiveDb: !!ctx && ctx.dbId === (activeSlot()?.id ?? 0),
      docTab: docActive,
      tabName: s?.name ?? null,
      realm: s?.realm ?? null,
      range,
      rows: rows.length ? { first: rows[0], last: rows[rows.length - 1], count: rows.length } : null,
      rowsInsideRange: !!(range && rows.length && rows[0] >= range.first && rows[rows.length - 1] <= range.last),
      pinned: s?.pinned ? { va: s.pinned.va, line: s.pinned.line, onPage } : null,
      anchorVa,
      anchorNode: nodeOfVa(anchorVa),
      textNode: rows.length ? nodeOfVa(v[onPage ? (pinnedLine as number) : rows[0]] ?? 0) : null,
      trailLabels: [...document.querySelectorAll('#docTrail .trail, #docTrail .trailSib, #docTrail .trailMore')]
        .map((x) => (x.textContent ?? '').replace(/[▾▸]/g, '').trim()),
      trailCurrent: (document.querySelector('#docTrail .trailSib.cur') ?? document.querySelector('#docTrail .trailMore'))?.textContent?.replace(/[▾▸]/g, '').trim() ?? '',
      staleRenders: staleRenderCount(),
    };
  },
  state: () => ({
    db: reader?.header.dbname ?? null,
    theme: themeOf(),
    /** 標籤樣式（作者 2026-10-22）：設定頁的分頁與「哪一本 adb」 */
    tagStyles: tagStyleCounts(),
    settings: (() => { const l = settingsLocation(); return l ? { kind: l.kind, path: l.path } : null; })(),
    settingsError: settingsError(),
    /** 查字典：2026-10-28 起改由本文選取選單明確觸發 */
    dictOrder: dictOrder(),
    dictOnlyIsdict: dictOnlyIsdict(),
    dbLog,
    dbs: openDbs.map((d: any) => ({ name: d.name, tabs: d.docPane?.docTabs?.length ?? -1, docs: d.core?.docs?.length ?? -1 })),
    tokens: tokens.length,
    docs: docs.length,
    listed: tokenList.length,
    pinned: pinnedHit,
    lastReveal,
    docFont: readDocFont(),
    advanced,
    rightTab: $('#colRight .tabBtn.active')?.getAttribute('data-tab') ?? null,
    text: textState(),
    catalog: catalogState(),
    host: hostState(),
    hostSearch: lastGoAnswer,   // 桌面版：上一次由 Go 回答的查詢（網頁版 null）
    dbPick: activeCatalogKey(),
    dbPickOpen: dbPickOpen(),
    /** adb 選單目前的排序（`k`＝id／file／chars／size／date，`d`＝1 升冪、-1 降冪） */
    dbPickSort: dbPickSortState(),
    logo: logoState(),
    leftTab: $('#colLeft .tabBtn.active')?.getAttribute('data-tab') ?? null,
    treePhases,
    dirActive,
    dirRows: document.querySelectorAll('#dirTree .tRow').length,
    // the middle pane: one entry per linked node (Ctrl+click opens another)
    docTab: docActive,
    docTabs: docTabs.map((t) => ({
      name: t.name, from: t.realm.from, to: t.realm.to, page: t.page,
      pagelines: t.cache?.dt?.lines.length ?? 0,
      /** 這個分頁屬於哪一庫（跨庫分頁並存時看得出來） */
      db: ctxOf(t)?.dbName ?? null,
      dbId: ctxOf(t)?.dbId ?? 0,
      /** 記住的捲動位置（切回這個分頁會回到那裡） */
      scroll: typeof t.scrollTop === 'number' ? t.scrollTop : null,
    })),
    docPage: docSession() ? docSession()!.page + 1 : 0,
    docPages: docSession() ? pageBounds(ctxOf(docSession()), docSession()!.realm, docSession()!.page).pages : 0,
    docTabPages: docSession() ? boundsOfRealm(ctxOf(docSession()), docSession()!.realm).pages : 0,
    /** 目前分頁屬於哪一庫（跨庫分頁時 !== db） */
    docTabDb: ctxOf(docSession())?.dbName ?? null,
    docTabDbId: ctxOf(docSession())?.dbId ?? 0,
    /** 有本文分頁的庫（dbChip 的 owner 標記） */
    tabDbs: tabDbIds(),
    docPageLines: docSession()?.cache?.dt?.lines.length ?? 0,
    docRealm: docSession()?.realm ?? null,
    /** 目前分頁的 realm 換成行號範圍（測「畫面上的行是不是這一頁的」用） */
    docRange: docSession()
      ? (() => { const b = boundsOfRealm(ctxOf(docSession()), docSession()!.realm); return { first: b.first, last: b.last }; })()
      : null,
    /** 丟掉的舊分頁渲染次數（非同步競態的診斷；應該一直是 0） */
    staleRenders: staleRenderCount(),
    pagerHidden: ($('#docPager') as HTMLElement | null)?.hidden ?? null,
    docStrip: document.querySelectorAll('#docTabStrip .docTab').length,
    snippetScope: snippetScope ? { from: snippetScope.realm.from, to: snippetScope.realm.to, label: snippetScope.label } : null,
    searchQuery: lastQuery,   // the query that produced lastResult (tests wait on it)
    /** 總命中數：結果被 maxHits 截斷時仍然是精確值（taisho「佛」＝567,678） */
    hitTotal: hitTotal(),
    /** 繁簡通檢是否開著（系統級） */
    variants: variantSearchOn(),
    /** 是否顯示原始文件（進階模式；false＝渲染成 HTML） */
    renderRaw: renderRawOn(),
    /** 原書分行（true＝保留硬換行；false＝文字連著排） */
    hardBreaks: hardBreaksOn(),
    /** 文字顯示：0 原樣、1 無損簡體、2 強制簡體 */
    simMode: simModeOf(),
    /** 後端：'go'（桌面宿主的 wails/query.go）或 'ts'（網頁版自己算） */
    backend: backendKind(reader?.io ?? null),
    /** Go 後端已經回答了幾個查詢（file:// 永遠 0） */
    goQueries: goQueryCount(),
    /** 詞典型 adb（`集 c="isdict"` 或 `$詞` 樹）：本文不顯示 docHead */
    dict: isDictDb(mapper),
    /** 多詞組 + BM25 的診斷（單詞組查詢是 null） */
    multi: lastResult?.multi ? {
      clauses: lastResult.multi.clauses.map((c) => ({
        text: c.text, role: c.role, nearOf: c.nearOf, idf: c.idf, df: c.df,
        occurrences: c.occurrences, colorIndex: c.colorIndex, wildcard: c.wildcard,
      })),
      segments: lastResult.multi.segments,
      hits: lastResult.multi.hits.length,
      truncated: lastResult.multi.truncated,
      docs: lastResult.multi.docCount,
      avgdl: Math.round(lastResult.multi.avgdl),
      ms: Math.round(lastResult.multi.ms),
    } : null,
    lastLink,
    pagerLog: pagerLog.slice(-4),
    cursorNode: cursorNode ? { va: cursorNode.va, tag: cursorNode.tag, name: nodeLabelOf(cursorNode) } : null,
    textCache: reader ? reader.textCacheSize : 0,
    lastFit,
    dirOpen: dirTrees[dirActive] ? dirTrees[dirActive].open.size : 0,
    dirActive,
    dirTreeCount: dirTrees.length,
    // the `<樹>` declarations of this database (the tab set), then the trees that were
    // actually built for the 目錄 pane — taisho declares 7 and builds 2 of them
    scopes: (session?.trees ?? []).map((t) => t.scope),
    treeNames: (session?.trees ?? []).map((t) => t.caption ?? ''),
    builtScopes: dirTrees.map((d) => d.tree.scope),
    freqHidden: ($('#colLeft .tabBtn[data-tab="freq"]') as HTMLButtonElement | null)?.hidden ?? null,
    dirInfo: dirTrees[dirActive]
      ? {
        tiers: dirTrees[dirActive].tree.tiers,
        scope: dirTrees[dirActive].tree.scope,
        nodes: dirTrees[dirActive].nodes,
        roots: dirTrees[dirActive].roots.length,
        firstRoot: {
          tag: dirTrees[dirActive].roots[0]?.tag,
          va: dirTrees[dirActive].roots[0]?.va,
          kids: dirTrees[dirActive].roots[0]?.children.length,
        },
        kidsTotal: dirTrees[dirActive].roots.reduce((a, r) => a + r.children.length, 0),
      }
      : null,
    dirError,
    dirLoading,
    marks: document.querySelectorAll('#docText mark.docHit').length,
    docRows: document.querySelectorAll('#docText .docLine').length,
    classes: reader ? reader.classStats() : null,
    mapper: mapper ? mapper.progress : null,
    cols: readCols(),
    tab: document.querySelector('.tabBtn.active')?.getAttribute('data-tab') ?? null,
  }),
};
}

import { loadTree } from './search';

import { setTabBinderPlaceholder } from './noop-unused';
import { MAX_DBS, activeCatalogKey, activeSlot, catalog, dbNameCandidates, catalogAdd, catalogAddFile, catalogEmpty, catalogState, closeDb, dbLog, dbPickOpen, dbPickSortState, needsAddItem, openDbs, pickAddFile, refreshHostDbs, renderDbPick, setDbHooks, setDbPickOpen, setDbPickSort, setLaunchAdbPath, switchTo } from './dbs';
import { dropLegacyReadingSetting, openDbRecs, recKey, resolveOpenSet, savedOpenSet, writeOpenSetNow } from './open-set';
import { applyReadState, buildReadState, exportReadState, loadReadStateFile, readStateFileName, setReadStateUiInfo } from './read-state';
import { editCount, findSession, sourceKey } from './edit-session';
import { extraRevisions } from './revisions-store';
import { rebuildAndDownload, rollbackAndDownload, runRebuild } from './rebuild-ui';
import { initTextPane, renderTextPane, resetTextPane, setEnsureRight, setOpenInMain, textState } from './text-pane';
import { findCharPosition, initXref, lookupBook, openInMain, parseCharPosition, parseTaishoCite, readerFor, previewForeign, refreshReverse, resolvePageCite, xrefDebug, xrefJump, xrefProbe } from './xref';
import { initEmbed } from './embed';
import { initHeatTab, renderHeatTab, syncHeatTab } from './heat-tab';
import { initRevList } from './rev-list';
import { initBookmarks, renderBookmarks } from './bookmarks';
import { bookmarkState, citationForSelection, citationHtmlForSelection, citationDebug } from './bookmarks';
import { initCaretMode, caretDebug, caretCopyRef, caretJumpTo, caretRefString, setCaretStatus } from './caret-mode';
import { initVaultImport, vaultImportState } from './vault-import';
import { initAdbStore, openAdbStore } from './adb-store';
import { initStudyIndex, refreshStudyIndexButton } from './study-index';
import { hasLogoResource, hideDocLogo, logoState, updateDocLogo } from './logo';
import { hostState } from './host';
import { setVariantSearch, variantSearchOn, setVariantAuto, variantAutoOn } from './variants';
import { aboutState, closeAbout, initAbout, openAbout, showAboutOnStartup } from './about';
import { initShortcuts, openShortcuts, closeShortcuts, shortcutCount, shortcutsOpen } from './shortcuts';
import { initTheme, setSvgInvert, svgInvertOn, THEME_LABEL, themeOf } from './theme';
import { simplifiedStats, toSimplified } from './lossless';
import { initDesktopBrand } from './update-ui';
import { adbUpdateState, checkAdbUpdates, closeAdbUpdateDialog, initAdbUpdate, openAdbUpdateDialog, paintAdbUpdateButton } from './adb-update';
import { initUpdateMirror, initUpdateMirrorUi, mirrorState, reprobeMirror, setMirrorMode } from './mirror';
import { initDesktopWindowKeys } from './window-keys';

export { ADV_KEY, COLS_KEY, DEFAULT_COLS, MAX_SIDE, MIN_SIDE, advanced, applyCols, attachSplitter, boot, defaultLeftTab, readAdvanced, readCols, saveCols, setAdvanced, setSide, showTab, toggleSide };

/**
 * Redraw everything from the (restored) globals — used after switching database.
 * Every pane is re-rendered by its own showTab(), so no state is guessed here.
 */
function refreshAll(): void {
  if (!reader) { clearDbUi(); return; }
  renderMeta(reader, lastOpen?.parseMs ?? 0, 0, 0, 0);
  void renderHeader();
  renderDocs();
  renderTokens(reader.classStats(), 0);
  syncTreeTabs();
  void updateDocLogo();          // 本文區還空著就顯示這個庫自己的 logo
  // The tree belongs to the database's state, so it is re-shown after a switch — but only
  // for a database that declares s="*" (renderDirTree clears the box otherwise). Rows are
  // mounted a CHUNK at a time (lazy-list): fgdict's 6,966 rows used to be built
  // synchronously in the switch (measured 390 ms), now only a screenful is.
  void renderDirTree();
  const cur = docSession();
  renderDocTabs(cur);
  if (cur) void ensurePage(cur);
  // The panes redraw THEMSELVES through showTab(), which is also what rebuilds the
  // summary and the tree: rendering them here as well did every expensive thing twice
  // (a full search for 頻次, 22k cached strings for 名詞, the tree rows) on each switch.
  const lt = $('#colLeft .tabBtn.active')?.getAttribute('data-tab');
  if (lt) showTab(lt, 'left');
  else { $('#dirTree').innerHTML = '<p class="dim">此庫沒有左欄分頁。</p>'; }
  const rt = $('#colRight .tabBtn.active')?.getAttribute('data-tab');
  if (rt) showTab(rt, 'right');
  void syncHeatTab();
  setStatus(`${reader.header.dbcname || reader.header.dbname}：${fmtInt(tokens.length)} 詞、${fmtInt(docs.length)} 文件`, 'info');
}

/** 還沒有資料庫時，中間那一塊的引導（桌面版第一次使用；2026-10-30） */
const WELCOME_HTML = '<div id="docWelcome">'
  + '<h2>開始閱讀</h2>'
  + '<p>桌面版需要一個資料庫（<code>.adb</code>）才能看書。下載後會放在 <code>accelon26.exe</code> 旁邊，清單會自動更新。</p>'
  + '<p class="welcomeBtns">'
  + '<button type="button" class="mini primary" data-welcome="store">⬇ 下載研究用資料庫</button>'
  + '<button type="button" class="mini" data-welcome="open">📂 開啟本機 .adb</button>'
  + '</p>'
  + '<p class="dim">也可以把 .adb 放進 exe 同一個資料夾，重新開啟就會列出。網頁版請用「開啟本機 .adb」。</p>'
  + '</div>';

function showWelcome(): void {
  const doc = $('#docText') as HTMLElement | null;
  if (!doc) return;
  doc.innerHTML = WELCOME_HTML;
  const store = doc.querySelector<HTMLElement>('[data-welcome="store"]');
  if (store && !hostState().available) store.hidden = true;   // 網頁版沒有桌面宿主
}

/** 開機時若還沒開庫，就把引導放進本文區。 */
function showWelcomeWhenEmpty(): void {
  if (reader) return;
  // 桌面版先不要畫引導卡：bootDesktop 會先試內建說明手冊，真的開不起來才呼叫 showWelcome。
  if (hostState().available) return;
  showWelcome();
}

/** no database left: empty every pane so nothing of the closed file is shown */
function clearDbUi(): void {
  document.body.classList.remove('loaded');
  renderDocs();
  for (const sel of ['#meta', '#headerText', '#capacity', '#docs', '#resources', '#dirTree', '#termsList',
    '#freqList', '#folioList', '#latinList', '#searchList', '#tokenRows', '#bookmarkList', '#bookmarkMeta']) {
    const el = $(sel);
    if (el) el.innerHTML = '<p class="dim">尚未開啟資料庫。</p>';
  }
  resetTextPane();
  showWelcome();
  // 關庫：中間的 logo 不可以留著（作者 2026-10）。這裡**不能**再叫 updateDocLogo()：
  // 它會因為 reader 還指著剛關掉的那個庫、而且 #docText 已經沒有 .docLine，又把 logo 打開。
  hideDocLogo();
  renderDocTabs(null);
  ($('#docTabs') as HTMLElement | null)!.hidden = true;
  setStatus('已關閉資料庫', 'info');
}
















