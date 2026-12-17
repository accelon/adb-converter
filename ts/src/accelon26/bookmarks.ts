/**
 * 書籤與選取文字選單（2026-10-28）
 *
 *   - 左欄「書籤」分頁：所有 adb 都有；存在 localStorage，依 dbname 分開。
 *   - 選取本文 → 浮動選單：加入書籤／複製／引用複製。
 *   - 引用格式由該 adb 檔頭的 `<引>…</引>` 決定（$書;、$_;、$*頁;…）。
 *   - 產生的引用含頁 id，貼到「跳至」即可跳到那一頁（見 scopes.ts 的 embedded 頁 id）。
 */
import { mapper, reader, setStatus } from './viewer';
import { anchorIndex, anchorVa } from './page-text';
import { lookupBook, openTaishoAt, pageHanText, pageIdAtVa, readerFor, openCharPosition, type BookHit } from './xref';
import { formatCharPosition } from './char-position';
import { HAN_RE } from './han';
import { citationEntryTag, entryAt, entryHanOffset } from './entry-anchor';
import { cursorNode, focusTreeNode, revealCursorInTree, revealHit } from './link';
import { openDictLookup } from './dict-pane';
import { openLexPaneForHan } from './lex-pane';
import { openForeignTab } from './text-pane';
import { openImageView } from './panes';
import {
  addressAtLine, adbAvailable, mapPosMap, mapSideOf, openOtherTextFromRange, plateLinksAtLine, taishoPlateForPageId, type PlateLinks,
} from './map-pane';
import { formatAddress, type Address } from './posmap';
import { openExternalUrl } from './plates';
import { GLOSS_LANG_NAME, foldGlossary, loadGlossary } from './glossary';
import { add as addSaved } from './saved-inputs';

interface Bookmark {
  id: string;
  db: string;
  va: number;
  pageId: string;
  book: string;
  page: string;
  text: string;
  createdAt: number;
}

interface SelInfo {
  text: string;
  raw: string;
  /** 逐行文字（已去掉夾在文中的頁碼標記）；「引用複製」要保留原書分行用。 */
  lines: string[];
  /** 與 lines 對齊的 HTML 片段（保留楷體／粗體，貼進 Word 用）。 */
  htmls: string[];
  va: number;
  pageId: string;
  book: string;
  page: string;
  rect: { left: number; top: number; bottom: number; width: number };
  /** 只有「不超過 10 個字、且不含標點」的短詞才顯示「搜尋」。 */
  searchable: boolean;
  /** 選取的是原書頁 <頁> 的標記（只給「一般複製」，作者 2026-10-31）。 */
  pageMark: boolean;
  startLine: number;
  endLine: number;
  /** 選取終點所在的頁 id（跨頁引用時和 pageId 不同）。 */
  endPageId: string;
  /** 選取起點前面有幾個漢字（換算位置用；標點與標記不計）。 */
  hanPrefix: number;
  /** 選取終點在它的那一行前面有幾個漢字（複製位址範圍用）。 */
  hanPrefixEnd: number;
}

const KEY = 'accelon26.bookmarks.v1';
/** 終點庫：只讀，不提供「引用複製」（例如金剛經研究讀本）。 */
const TERMINAL_DBS = new Set(['jingang', 'study']);
const isTerminalDb = (): boolean => !!reader && TERMINAL_DBS.has(reader.header.dbname);
let inited = false;
let pending: SelInfo | null = null;
let sutraHit: BookHit | null = null;
/** study 頁碼／大正引用：選單只留「打開經文」「複製」。 */
let pendingRef: string | null = null;
/** 這次選取算出來的圖版網址（「看大正藏／高麗藏圖版」）。 */
let plateUrls: PlateLinks = {};

const $id = <T extends HTMLElement>(id: string): T | null => document.getElementById(id) as T | null;
const esc = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function loadAll(): Record<string, Bookmark[]> {
  try {
    const raw = localStorage.getItem(KEY);
    const all = raw ? JSON.parse(raw) : {};
    return all && typeof all === 'object' ? all : {};
  } catch { return {}; }
}
function saveAll(all: Record<string, Bookmark[]>): void {
  try { localStorage.setItem(KEY, JSON.stringify(all)); } catch { /* localStorage 可能被禁用 */ }
}
function dbKey(): string {
  return reader?.header.dbname ?? '';
}
function bookmarksOf(db = dbKey()): Bookmark[] {
  const list = loadAll()[db] ?? [];
  return list.slice().sort((a, b) => b.createdAt - a.createdAt);
}

/** 最後加入的書籤（作者 2026-10-31：重開同一個 adb 時回到這裡）。 */
export function lastBookmark(db = dbKey()): Bookmark | null {
  return bookmarksOf(db)[0] ?? null;
}

/**
 * 開庫後回到最後加入的書籤，並把目錄指到那個節點（作者 2026-10-31）。
 * 由 viewer 在目錄樹建好後發的 `accelon26:tree-ready` 呼叫。
 */
export async function resumeLastBookmark(): Promise<boolean> {
  const bm = lastBookmark();
  if (!bm) return false;
  (globalThis as any).__bmVa = bm.va;
  await revealHit(bm.va, bm.book || bm.text || bm.pageId, 1, { mode: 'node', noMark: true });
  // 目錄要等游標節點算出來（paint 之後）才展開；樹是背景建置的，稍等再試
  for (let i = 0; i < 40 && !cursorNode; i++) await new Promise((r) => setTimeout(r, 50));
  focusTreeNode(bm.va);          // 目錄指到書籤的節點（不是頁面中段的最深節點）
  void revealCursorInTree();
  setStatus('已回到最後的書籤：' + (bm.book || bm.pageId || ''), 'info');
  return true;
}

/** 目前 reader 的某個標籤在 VA 之前最近的名稱。 */
async function labelAt(va: number, tag: string): Promise<string> {
  const r = reader;
  if (!r) return '';
  const tc = r.containers.get('tags');
  const i = tc?.names.indexOf(tag) ?? -1;
  if (!tc || i < 0) return '';
  const vas = await r.decodeBlockList('tags', i);
  if (!vas.length) return '';
  const names = await r.cachedStrings(tag).catch(() => [] as string[]);
  let lo = 0, hi = vas.length - 1, ans = -1;
  while (lo <= hi) { const m = (lo + hi) >> 1; if (vas[m] <= va) { ans = m; lo = m + 1; } else hi = m - 1; }
  return ans >= 0 ? (names[ans] ?? '') : '';
}

async function bookAt(va: number): Promise<string> {
  for (const tag of ['書', '集', '編', '篇', '章']) {
    const t = await labelAt(va, tag);
    if (t) return t;
  }
  return reader?.header.dbcname || reader?.header.dbname || '';
}

/** 全形字（漢字與全形標點／全形英數）：接行的空白只在它兩側出現時才去掉。 */
const WIDE = '\\u3000-\\u303f\\u3400-\\u4dbf\\u4e00-\\u9fff\\uf900-\\ufaff\\uff00-\\uffef';

function normalize(s: string): string {
  // 選取跨行時瀏覽器給的是換行；中文接行不該多出半形空白（厚觀法師 2026-11-07
  // 回報：隔行的地方會多出半形空格）。兩側都是全形字就整段拿掉，其餘（英文、
  // 數字）照舊壓成一個空白。
  return s
    .replace(/\s+/g, ' ')
    .replace(new RegExp(`(?<=[${WIDE}]) (?=[${WIDE}])`, 'g'), '')
    .trim();
}

/** 逐行正規化，保留換行（引用複製要「隨原書分行」，厚觀法師 2026-11-12）。 */
function normalizeLines(s: string): string {
  return s.split('\n').map((x) => normalize(x)).filter((x, i, a) => x || i === a.length - 1).join('\n').trim();
}

/**
 * 取選取範圍內每一行的文字（去掉 `.pageBreak` 裡的頁碼：那個頁碼是給人看的，
 * 選進引用會變成「5p8（1）略說」這種夾在文中的雜訊）。
 *
 * 同時回傳每一行的 HTML 片段（法師 2026-11-14 要求「引用複製依原格式，引文要
 * 標楷體」）。畫面上的格式是 class（quote／fmt-kai／fmt-bold），貼到 Word 不認，
 * 所以這裡直接改成**內聯樣式**，並把 class／id 全部拿掉。
 */
const KAI_STACK = "'標楷體', KaiTi, 楷體, DFKai-SB, serif";
// `<明>`（厚觀法師 2026-12-04 470【七】）：貼進 Word 也要是新細明體，不能掉回本文字型。
const MING_STACK = "'新細明體', PMingLiU, 細明體, MingLiU, serif";

function formatHtml(box: HTMLElement): string {
  box.querySelectorAll<HTMLElement>('*').forEach((e) => {
    const cls = e.className || '';
    if (/\bquote\b|\bfmt-kai\b/.test(cls)) e.style.fontFamily = KAI_STACK;
    if (/\bfmt-ming\b/.test(cls)) e.style.fontFamily = MING_STACK;
    if (/\bfmt-bold\b/.test(cls)) e.style.fontWeight = 'bold';
    if (/\bfmt-sup\b/.test(cls)) {
      e.style.verticalAlign = 'super';
      e.style.fontSize = 'smaller';
    }
    for (const a of [...e.attributes]) {
      if (a.name !== 'style') e.removeAttribute(a.name);
    }
  });
  return box.innerHTML.replace(/<br\s*\/?>/gi, '');
}

/**
 * 引用複製的「段界」標記（2026-11-14，厚觀法師 UID 208 第二項）。
 *
 * fuyan 的注文在資料層是**照紙本腳註逐行**存的（畫面才像紙本），所以單看
 * `.docLine` 分不出「同一段被排版折行」與「真的換段」——複製出來就變成
 * 「其誰當往來\n？」、梵文 `bhav｜et`、日文一段斷成四行。
 *
 * 轉檔端在每段的第一行前面加了 `<段界/>`（零 VA 的 skip tag，畫面看不到），
 * 每行的原始標記都掛在 `data-src` 上，所以這裡不必改渲染：看到這一行
 * 不是段首就接回上一段，是段首才另起一段。段內接行沿用 doc-pane.ts 的
 * 「英數邊界才補空白、中文直接接」規則。
 */
const PARA_MARK = '<段界/>';
const SPACE_MARK = '<空格/>';

function selectedLines(range: Range, startLine: number, endLine: number): { lines: string[]; htmls: string[] } {
  const out: string[] = [];
  const htmls: string[] = [];
  let cur = '';
  let curHtml = '';
  /** 目前這一段是不是「可以往下接」的段落（只有 <段界/> 開頭才算）。
   *  其他庫沒有這個標記，行為與以前完全一樣：一行一段。 */
  let mergeable = false;
  const flush = (): void => {
    if (cur) { out.push(cur); htmls.push(curHtml); }
    cur = '';
    curHtml = '';
    mergeable = false;
  };
  for (let n = startLine; n <= endLine; n++) {
    const node = document.querySelector<HTMLElement>(`#docText .docLine[id="L${n}"]`)
      ?? document.querySelector<HTMLElement>(`#docText .docLine[id="L${n}a"]`);
    if (!node) continue;
    const r = document.createRange();
    r.selectNodeContents(node);
    if (n === startLine) { try { r.setStart(range.startContainer, range.startOffset); } catch { /* 起點不在這一行 */ } }
    if (n === endLine) { try { r.setEnd(range.endContainer, range.endOffset); } catch { /* 終點不在這一行 */ } }
    const box = document.createElement('div');
    box.appendChild(r.cloneContents());
    box.querySelectorAll('.pageBreak').forEach((e) => e.remove());
    const t = (box.textContent || '').replace(/[ \t\u00a0]+/g, ' ').trim();
    if (!t) continue;
    const html = formatHtml(box);
    const src = node.getAttribute('data-src') || '';
    // 圖版文字（`.figText`）不成段：不併進前後文
    const solo = !!node.closest('.figText');
    const segStart = src.startsWith(PARA_MARK);
    if (solo) {
      flush();
      cur = t;
      curHtml = html;
      flush();
      continue;
    }
    if (segStart) {
      flush();
      cur = t;
      curHtml = html;
      mergeable = true;
      continue;
    }
    if (!mergeable || !cur) {
      flush();
      cur = t;
      curHtml = html;
      continue;
    }
    // 接回上一行：只有資料標了 <空格/> 才補空白（梵文斷字如 bhav｜et 不能補）
    const sep = src.startsWith(SPACE_MARK) ? ' ' : '';
    cur += sep + t;
    curHtml += sep + html;
  }
  flush();
  return { lines: out, htmls };
}

/** 取目前選取範圍（只接受中間本文的 .docLine，避免左右欄混在一起）。 */
async function selectionInfo(): Promise<SelInfo | null> {
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed) return null;
  const raw = sel.toString();
  const text = normalize(raw);
  if (!text) return null;
  const range = sel.getRangeAt(0);
  const root = range.startContainer;
  const el = root.nodeType === 1 ? root as Element : root.parentElement;
  const line = el?.closest?.('#docText .docLine') as HTMLElement | null;
  if (!line) return null;
  const n = Number((line.id || '').slice(1));
  if (!Number.isFinite(n)) return null;
  const va = mapper?.linesVirtual?.[n];
  if (va == null) return null;
  let pageId = (await pageIdAtVa(va)) || '';
  // 卷首兜底（任玄 2026-11-19：taisho 卷首「引用複製」缺頁碼 → `taisho?#181-199` 少了 `1p1a`）：
  // 選區落在第一個 <頁> 標記之前（<冊>/<書>/譯者行那段），pageIdAtVa 二分 k<0 回空 →
  // 這段文字其實歸屬第一頁，取錨點索引的第一個頁 id，別讓引用串的 `?` 與 `#` 之間空著。
  if (!pageId && reader) {
    const idx = await anchorIndex(reader);
    if (idx?.values.length) pageId = idx.values[0];
  }
  const book = await bookAt(va);
  const rects = range.getClientRects();
  const rect = rects.length ? rects[0] : range.getBoundingClientRect();
  const compact = text.replace(/\s+/g, '');
  const searchable = Array.from(compact).length <= 10 && !/[\p{P}\p{S}]/u.test(text);
  // 雙擊原書頁 <頁>：只留「複製文字」（作者 2026-10-31）
  const anchorEl = range.startContainer.nodeType === 1
    ? (range.startContainer as Element)
    : (range.startContainer.parentElement as Element | null);
  const pageMark = !!anchorEl?.closest?.('.pageBreak, .pageMark');
  const endRoot = range.endContainer;
  const endEl = endRoot.nodeType === 1 ? endRoot as Element : endRoot.parentElement;
  const endLineEl = endEl?.closest?.('#docText .docLine') as HTMLElement | null;
  const endN = Number((endLineEl?.id || '').slice(1));
  const endLine = Number.isFinite(endN) && endN >= n ? endN : n;
  // 選取終點所在的頁（跨頁引用要用；同頁時等於 pageId）
  let endPageId = pageId;
  const endVa = mapper?.linesVirtual?.[endLine];
  if (endVa != null) endPageId = (await pageIdAtVa(endVa)) || pageId;
  // 選取起點在這一行的第幾個漢字（標點、標記不計）：換址要的欄內偏置。
  let hanPrefix = 0;
  try {
    const pre = document.createRange();
    pre.selectNodeContents(line);
    pre.setEnd(range.startContainer, range.startOffset);
    for (const ch of pre.toString()) if (HAN_RE.test(ch)) hanPrefix++;
  } catch { hanPrefix = 0; }
  // 選取終點在它的那一行的第幾個漢字（複製位址範圍用）
  let hanPrefixEnd = 0;
  try {
    const endLineEl2 = (endLineEl ?? line) as HTMLElement;
    const pre = document.createRange();
    pre.selectNodeContents(endLineEl2);
    pre.setEnd(range.endContainer, range.endOffset);
    for (const ch of pre.toString()) if (HAN_RE.test(ch)) hanPrefixEnd++;
  } catch { hanPrefixEnd = hanPrefix; }
  const { lines, htmls } = selectedLines(range, n, endLine);
  return { text, raw, lines, htmls, va, pageId, endPageId, book, page: pageId, rect: { left: rect.left, top: rect.top, bottom: rect.bottom, width: rect.width }, searchable, pageMark, startLine: n, endLine, hanPrefix, hanPrefixEnd };
}

/**
 * 選取處對應的「原文標記」（一行自滿足，作者 2026-11-10）：
 * 從選中的 .docLine 讀 `data-src`（＝該行原始 XML，含 <粗>、<經> 等），
 * 起點到終點各取整行拼起來。選中哪、標記就在哪，不必往上翻祖先節點。
 * 回傳帶「庫名＋行數＋頁 id」，方便接手者定位（作者 2026-11-10）。
 */
function rawMarkFor(info: SelInfo): string {
  const el = (n: number): HTMLElement | null =>
    document.querySelector<HTMLElement>(`#docText .docLine[id="L${n}"]`)
    ?? document.querySelector<HTMLElement>(`#docText .docLine[id="L${n}a"]`);
  const lines: string[] = [];
  for (let n = info.startLine; n <= info.endLine; n++) {
    const node = el(n);
    if (!node) continue;
    const src = node.getAttribute('data-src');
    if (src != null) lines.push(`[L${n}] ${src}`);
  }
  if (!lines.length) return info.text;
  const db = reader?.header.dbname || '';
  const page = info.pageId || '';
  const head = `${db ? db + ' ' : ''}${page ? page + ' ' : ''}L${info.startLine}${info.endLine !== info.startLine ? `-${info.endLine}` : ''}`;
  return `${head}\n${lines.join('\n')}`;
}

/**
 * 用 DOM 行序估計「選取某一行內第 prefix 個漢字」在本頁的漢字偏移：本頁內、line 之前
 * 各行的漢字數累加 + prefix。回傳 null 表示無法用 DOM 定位（找不到頁 VA 等）。
 */
async function pageHanOffsetAt(info: SelInfo, line: number, prefix: number): Promise<number | null> {
  try {
    const r = reader, mp = mapper;
    if (!r || !mp) return null;
    const pageVa = await anchorVa(r, info.pageId);
    if (pageVa == null) return null;
    let acc = prefix;
    for (const el of Array.from(document.querySelectorAll<HTMLElement>('#docText .docLine'))) {
      const ln = Number((el.id || '').slice(1));
      if (!Number.isFinite(ln) || ln >= line) continue;
      const v = mp.linesVirtual?.[ln];
      if (v == null || v < pageVa) continue;
      acc += (el.textContent || '').match(/\p{Script=Han}/gu)?.length || 0;
    }
    return acc;
  } catch { return null; }
}

/** 選取起點在本頁第幾個漢字（DOM 定位）。 */
async function pageHanOffsetFromDom(info: SelInfo): Promise<number | null> {
  return pageHanOffsetAt(info, info.startLine, info.hanPrefix);
}

async function hanRange(info: SelInfo): Promise<[number, number]> {
  // 優先用 DOM 行序定位起訖偏移（pageHanOffsetAt）：重複句用 indexOf 只會命中第一次，不準。
  const a = await pageHanOffsetAt(info, info.startLine, info.hanPrefix);
  const bEx = await pageHanOffsetAt(info, info.endLine, info.hanPrefixEnd);
  if (a != null && bEx != null && bEx >= a) return [a, bEx];
  // 退回舊的 indexOf 路徑（DOM 定位失敗時）。
  const db = reader?.header.dbname ?? '';
  const page = await pageHanText(db, info.pageId);
  const pageChars = [...page];
  const needleChars = [...info.raw].filter((c) => HAN_RE.test(c));
  if (!needleChars.length) return [0, 0];
  const needle = needleChars.join('');
  const cpAt = (unitAt: number): number => [...page.slice(0, unitAt)].length;
  let at = -1;
  let atUnit = page.indexOf(needle);
  at = atUnit >= 0 ? cpAt(atUnit) : -1;
  if (at < 0) {
    for (let n = Math.min(needleChars.length, 24); n >= 4; n--) {
      atUnit = page.indexOf(needleChars.slice(0, n).join(''));
      if (atUnit >= 0) { at = cpAt(atUnit); break; }
    }
  }
  if (at < 0) return [0, Math.min(pageChars.length, needleChars.length)];
  // end 不含；跨頁時會夾到起點頁最後一個字。
  return [at, Math.min(pageChars.length, at + needleChars.length)];
}

const escAttr = (s: string) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/**
 * 由選取產生可貼進 jingang.txt 的片段；指針用母庫的頁＋漢字範圍。
 * 取不到頁（或範圍是空的）就**不產生**：以前照樣拼出 `<融 i="GuangLun?" j="0-0">`，
 * 頁空、範圍也空，貼進筆記就是一顆指向虛空的連結，滑過去只會顯示「找不到」
 * （2026-11-11 讀者 avatar q 回報，他的庫頁標記與我們不同）。
 */
async function snippetFor(kind: 'rong' | 'qian', info: SelInfo): Promise<string | null> {
  const db = reader?.header.dbname ?? 'taisho';
  if (!info.pageId) {
    setStatus('這一段不在任何頁碼標記之下（這本書可能沒有 <頁> 標記），無法產生片段', 'err');
    return null;
  }
  const [a, b] = await hanRange(info);
  if (b <= a) {
    setStatus('這一段在 ' + info.pageId + ' 這一頁裡找不到字位，無法產生片段', 'err');
    return null;
  }
  const i = `${db}?${info.pageId}`;
  const q = Array.from(info.raw).filter((c) => /[\u3400-\u9fff\uf900-\ufaff]/.test(c)).join('');
  const label = info.text.slice(0, 10) || '選文';
  if (kind === 'rong') return `<融 i="${i}" j="${a}-${b}"></融>`;
  return `<嵌 i="${i}" j="${a}-${b}" q="${escAttr(q)}" t="${i}@${a}-${b}@${escAttr(label)}" n="1 家注疏"/>`;
}
function hideMenu(): void {
  const m = $id('selMenu');
  if (m) { m.hidden = true; closeSubs(m); }
  pending = null;
  sutraHit = null;
  pendingRef = null;
}

/** 認得的大正位置：18p14c、T18n0890_p0014c…；回傳可給 openTaishoAt 的頁碼。 */
function taishoRef(text: string): string {
  const t = text.replace(/\s+/g, '').replace(/[，。；：、！？「」『』（）()【】\[\]]/g, '');
  let m = /^(\d{1,3})p(\d{1,4})([a-c])?$/i.exec(t);
  if (m) return `${m[1]}p${m[2]}${(m[3] || 'a').toLowerCase()}`;
  // CBETA 常見：T18n0890_p0014c / T18n0890_0014c
  m = /^T(\d{1,3})n\d{3,4}[A-Za-z]?[_-]?p?(\d{1,4})([a-c])/i.exec(t);
  if (m) return `${m[1]}p${m[2]}${m[3].toLowerCase()}`;
  return '';
}

function sutraQuery(text: string): string {
  const inside = /《([^》]{1,40})》/.exec(text);
  if (inside) return inside[1];
  const t = text.replace(/^[「『《〈（(【\[]+|[」』》〉）)】\]]+$/g, '').replace(/[，。；：、！？…\s]+$/g, '').trim();
  return /[經論]$/.test(t) ? t : '';
}

/** 詞彙表查詢的結果：選單那顆按鈕要帶入的字串（null＝這次選取查不到）。 */
let glossQuery: string | null = null;

/**
 * 選取文字 → 詞彙表（2026-10-31）：
 *   選到漢詞且詞彙表有 → 按鈕寫「查梵語／查巴利語／查藏語」；
 *   選到外語（可省略變音符號）→ 按鈕寫「查漢語」；
 *   查不到就不顯示。按下後把查詢字串丟進左欄「詞彙」分頁。
 */
async function fillGlossary(info: SelInfo): Promise<void> {
  const btn = document.querySelector<HTMLButtonElement>('#selMenu [data-sel="gloss"]');
  if (btn) { btn.hidden = true; btn.textContent = ''; }
  clearDynGloss();
  glossQuery = null;
  const text = info.text.trim();
  if (!btn || !reader || !text) return;
  const rows = await loadGlossary(reader);
  if (!rows || pending !== info) return;

  // 選到漢詞 → 每一個對應外語各一筆（例如「涅槃」→ 梵 mahā-parinirvāṇa／nirvāṇa、巴 nibbāna）
  // 選到外語 → 一筆「查漢語」。作者 2026-10-31。
  type Item = { label: string; q: string };
  const items: Item[] = [];
  const hanHits = rows.filter((r) => r.han === text);
  if (hanHits.length) {
    const seen = new Set<string>();
    for (const r of hanHits) {
      const key = r.lang + '\u0000' + r.foreign;
      if (seen.has(key)) continue;
      seen.add(key);
      items.push({ label: '查 ' + r.foreign, q: r.foreign });
    }
  } else {
    const f = foldGlossary(text);
    if (!f) return;
    const foreignHits = rows.filter((r) => foldGlossary(r.foreign) === f);
    if (!foreignHits.length) return;
    const hans = [...new Set(foreignHits.map((r) => r.han))];
    for (const h of hans) items.push({ label: '查 ' + h, q: h });
  }
  if (!items.length) return;

  if (items.length === 1) {
    btn.textContent = items[0].label;
    btn.title = '用詞典查「' + items[0].q + '」';
    glossQuery = items[0].q;
    btn.hidden = false;
    return;
  }
  // 多筆：在「查看」子選單動態長出多顆按鈕，各查各的對應語。
  const sub = document.querySelector<HTMLElement>('#selMenu .selSub[data-sub="view"]');
  if (!sub) return;
  for (const it of items) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'selDynGloss';
    b.textContent = it.label;
    b.title = '用詞典查「' + it.q + '」';
    b.addEventListener('click', (ev) => {
      ev.stopPropagation();
      hideMenu();
      void openDictLookup(it.q);
    });
    sub.appendChild(b);
  }
  if (pending === info) {
    const mEl = document.getElementById('selMenu');
    if (mEl) placeMenu(mEl, info);
  }
}

function clearDynGloss(): void {
  document.querySelectorAll('#selMenu .selDynGloss').forEach((el) => el.remove());
}


/** 有開大正藏時，選取書名／結尾經論 → 在選單加一顆「開《…》」。 */
async function fillSutra(info: SelInfo): Promise<void> {
  sutraHit = null;
  const btn = document.querySelector<HTMLButtonElement>('#selMenu [data-sel="sutra"]');
  if (!btn) return;
  btn.hidden = true;
  btn.textContent = '';
  const q = sutraQuery(info.text);
  if (!q) return;
  const hit = await lookupBook('taisho', q);
  if (!hit || pending !== info) return;
  sutraHit = hit;
  btn.textContent = '開《' + hit.title + '》';
  btn.title = '在右欄打開大正藏《' + hit.title + '》';
  btn.hidden = false;
}

/**
 * 選取位置的圖版（2026-10-30）：
 *   大正藏 → DIA 的 uViewer（只需冊與頁，讀大正藏時一定有）
 *   高麗藏 → KABC（要有對照表才知道經號、卷與冊頁欄；也就是 goryeo_taisho.adb）
 */
async function fillPlates(info: SelInfo): Promise<void> {
  const tBtn = document.querySelector<HTMLButtonElement>('#selMenu [data-sel="plateT"]');
  const kBtn = document.querySelector<HTMLButtonElement>('#selMenu [data-sel="plateK"]');
  if (kBtn) kBtn.hidden = true;
  let links: PlateLinks = plateUrls.taisho ? { taisho: plateUrls.taisho } : {};
  try {
    links = await plateLinksAtLine(info.startLine, info.hanPrefix);
  } catch (e) {
    // 換址失敗（例如對照表不在）不應該讓整個選單都沒有圖版：大正藏那顆已經先顯示了
    console.debug('plates: address failed', e);
  }
  if (pending !== info) return;
  plateUrls = { ...links, taisho: links.taisho || plateUrls.taisho };
  if (tBtn && plateUrls.taisho) { tBtn.hidden = false; tBtn.title = plateUrls.taisho; }
  if (kBtn && links.goryeo) { kBtn.hidden = false; kBtn.title = links.goryeo; }
  const m = $id('selMenu');
  if (m && !m.hidden) placeMenu(m, info);
}

/**
 * 「開另一藏經文」項（2026-11-18，作者需求）：讀大正藏時在「看高麗藏圖版」前給
 * 「開高麗藏經文」，讀高麗藏時在「看大正藏圖版」前給「開大正藏經文」。需要對照表
 * （goryeo_taisho.adb——mapReader 會自動從資料夾開檔，讀者不必先自己開）。
 * 只在「另一藏」那一顆顯示（T 側給 textK、K 側給 textT），另一顆保持隱藏。
 */
async function fillOtherText(info: SelInfo): Promise<void> {
  const m = $id('selMenu');
  if (!m) return;
  const tBtn = actOf(m, 'textT');
  const kBtn = actOf(m, 'textK');
  if (tBtn) tBtn.hidden = true;
  if (kBtn) kBtn.hidden = true;
  const side = mapSideOf(reader);
  if (!side) return;                       // 不是大正／高麗，沒有互跳
  if (!(await mapPosMap())) return;        // 沒有對照表（含自動開檔失敗）→ 不顯示
  // 作者 2026-11-19：對方 adb 必須在本機資料夾找得到（不必先開），才能「跳經文」；
  // 找不到就只給外部「看圖版」，不顯示「開…經文」（否則 openInMain 會報「請先開啟」）。
  const target = side === 'T' ? 'goryeo' : 'taisho';
  if (!(await adbAvailable(target))) return;
  if (pending !== info) return;            // 選取已換人
  const btn = side === 'T' ? kBtn : tBtn;  // 大正→開高麗；高麗→開大正
  if (btn) btn.hidden = false;
}

function showMenu(info: SelInfo): void {
  const m = $id('selMenu');
  if (!m) return;
  pending = info;
  clearDynGloss();
  pendingRef = reader?.header.dbname === 'study' ? taishoRef(info.text) : '';
  plateUrls = {};
  addrRange = '';
  closeSubs(m);
  m.hidden = false;

  // 先全部顯示，再依情況收起來（不要留下上一個選取的狀態）
  for (const kind of ['search', 'copy', 'view']) {
    const g = grpOf(m, kind);
    if (g) g.hidden = false;
  }
  m.querySelectorAll<HTMLButtonElement>('[data-sel]').forEach((b) => { b.hidden = false; });
  const minor = m.querySelector<HTMLButtonElement>('.selMinor');
  if (minor) minor.hidden = false;
  for (const sel of ['plateT', 'plateK', 'textT', 'textK', 'sutra', 'addr', 'gloss', 'lexHan', 'scanplate']) {
    const b = actOf(m, sel);
    if (b) b.hidden = true;
  }
  // 選取處所在頁若連結到一個內嵌掃描庫（該庫 resources 含 scanplate.json 自宣告），給「查看圖版」。
  // 異步判定（要開掃描庫讀宣告），不再硬編碼「chanyaoscan」。
  if (!info.pageMark) void resolveScanPlateButton(info);

  // 雙擊原書頁 <頁>：只留「複製文字」（作者 2026-10-31）；
  // 頁碼不是可搜尋／可加書籤／可查字典的文字。
  if (info.pageMark) {
    sutraHit = null;
    for (const kind of ['search', 'view']) {
      const g = grpOf(m, kind);
      if (g) g.hidden = true;
    }
    for (const sel of ['cite', 'rong', 'qian', 'pos', 'savepos', 'addr', 'gloss', 'lexHan']) {
      const b = actOf(m, sel);
      if (b) b.hidden = true;
    }
    if (minor) minor.hidden = true;
    openSub(m, 'copy');
    placeMenu(m, info);
    return;
  }

  fillSearch(m);

  if (pendingRef) {
    // study 的頁碼／大正引用：只留「複製文字」與「查看→打開經文」
    sutraHit = null;
    const gs = grpOf(m, 'search');
    if (gs) gs.hidden = true;
    for (const sel of ['cite', 'rong', 'qian', 'pos', 'savepos', 'addr', 'dict', 'plateT', 'plateK', 'gloss', 'lexHan']) {
      const b = actOf(m, sel);
      if (b) b.hidden = true;
    }
    const open = actOf(m, 'sutra');
    if (open) {
      open.textContent = '打開經文';
      open.title = '在大正藏打開 ' + pendingRef;
      open.hidden = false;
    }
    if (minor) minor.hidden = true;
    placeMenu(m, info);
    return;
  }

  pendingRef = null;
  const citeBtn = actOf(m, 'cite');
  if (citeBtn) citeBtn.hidden = isTerminalDb();
  // 大正藏圖版只要頁 id：選單一開就先給，不必等換址完成
  if (reader?.header.dbname === 'taisho' && info.pageId) {
    const url = taishoPlateForPageId(info.pageId);
    const b = actOf(m, 'plateT');
    if (url && b) { plateUrls.taisho = url; b.hidden = false; b.title = url; }
  }
  placeMenu(m, info);
  // 漢語譯本沒有逐詞語法（sz D6）：選到漢字才給「查詞」→ 反向查 lex.adb 的中文詞條，
  // 列出對應巴利詞。詞典庫本身（lex）不用再查自己。
  const lexBtn = actOf(m, 'lexHan');
  if (lexBtn) {
    const han = /[\u3400-\u9fff\uf900-\ufaff]/.test(info.text);
    lexBtn.hidden = !(han && reader?.header.dbname !== 'lex');
    if (!lexBtn.hidden) lexBtn.title = `用 lex.adb 反向查「${info.text.trim().slice(0, 12)}」對應的巴利詞`;
  }
  void fillSutra(info);
  void fillPlates(info);
  void fillOtherText(info);
  void fillAddress(info);
  void fillGlossary(info);
}

/** 先顯示再量大小，才不會超出視窗。 */
function placeMenu(m: HTMLElement, info: SelInfo): void {
  const w = m.offsetWidth || 120, h = m.offsetHeight || 36;
  m.style.left = Math.max(6, Math.min(window.innerWidth - w - 6, info.rect.left)) + 'px';
  m.style.top = Math.max(6, Math.min(window.innerHeight - h - 6, info.rect.bottom + 6)) + 'px';
}

async function copyText(text: string, message: string, html?: string): Promise<void> {
  // 測試／診斷：最近一次複製的字串（不管剪貼簿有沒有成功）
  (window as unknown as { __lastCopy?: string }).__lastCopy = text;
  (window as unknown as { __lastCopyHtml?: string }).__lastCopyHtml = html ?? '';
  let ok = false;
  if (html && typeof ClipboardItem !== 'undefined' && navigator.clipboard?.write) {
    try {
      const item = new ClipboardItem({
        'text/plain': new Blob([text], { type: 'text/plain' }),
        'text/html': new Blob([html], { type: 'text/html' }),
      });
      await navigator.clipboard.write([item]);
      ok = true;
    } catch { ok = false; }
  }
  if (!ok) {
    try {
      await navigator.clipboard.writeText(text);
      ok = true;
    } catch {
      ok = legacyCopy(text, html);
    }
  }
  if (!ok) {
    // Safari 等嚴格要求「使用者動作」的瀏覽器：前面的 await 已把動作消耗掉，
    // 三個寫入路徑都會被擋（蔣先生 2026-11-17 回報 macOS Safari「複製失敗（瀏覽器阻擋）」）。
    // 最後一招：把內容放進看得見的浮層並已全選，請讀者按 ⌘C／Ctrl+C——任何瀏覽器都可行。
    manualCopy(text, html);
    setStatus('剪貼簿被瀏覽器擋住：內容已幫您選好，請按 ⌘C（Windows 按 Ctrl+C）複製', 'warn');
    return;
  }
  setStatus(ok ? message : '複製失敗（瀏覽器阻擋）', ok ? 'info' : 'err');
}

/** execCommand 後備：contenteditable 選取後 copy，HTML 版也能帶格式（Safari／file:// 可用）。 */
function legacyCopy(text: string, html?: string): boolean {
  const box = document.createElement(html ? 'div' : 'textarea') as HTMLElement;
  if (html) {
    (box as HTMLDivElement).contentEditable = 'true';
    (box as HTMLDivElement).innerHTML = html;
  } else {
    (box as HTMLTextAreaElement).value = text;
  }
  box.style.cssText = 'position:fixed;left:-100000px;top:0;white-space:pre-wrap;';
  document.body.appendChild(box);
  const range = document.createRange();
  range.selectNodeContents(box);
  const sel = window.getSelection();
  sel?.removeAllRanges();
  sel?.addRange(range);
  let ok = false;
  try { ok = document.execCommand('copy'); } catch { ok = false; }
  sel?.removeAllRanges();
  box.remove();
  return ok;
}

/** 手動複製浮層：內容已全選，讀者按 ⌘C／Ctrl+C 即可；關閉時移除。 */
function manualCopy(text: string, html?: string): void {
  const old = document.getElementById('manualCopyLayer');
  old?.remove();
  const layer = document.createElement('div');
  layer.id = 'manualCopyLayer';
  layer.style.cssText = 'position:fixed;inset:0;z-index:9999;background:rgba(0,0,0,.45);'
    + 'display:flex;align-items:center;justify-content:center;';
  const panel = document.createElement('div');
  panel.style.cssText = 'background:var(--panel,#fff);color:var(--fg,#000);max-width:720px;width:86vw;'
    + 'max-height:70vh;border-radius:8px;padding:14px 16px;display:flex;flex-direction:column;gap:8px;'
    + 'box-shadow:0 8px 30px rgba(0,0,0,.35);';
  const tip = document.createElement('div');
  tip.textContent = '瀏覽器擋住自動複製。內容已選好，請按 ⌘C（Windows 按 Ctrl+C），再按「關閉」。';
  const box = document.createElement('div');
  box.contentEditable = 'true';
  box.style.cssText = 'overflow:auto;border:1px solid var(--line,#ccc);border-radius:4px;'
    + 'padding:8px;white-space:pre-wrap;font-family:inherit;font-size:14px;max-height:46vh;';
  if (html) box.innerHTML = html;
  else box.textContent = text;
  const close = document.createElement('button');
  close.textContent = '關閉';
  close.style.cssText = 'align-self:flex-end;padding:4px 14px;cursor:pointer;';
  close.onclick = () => layer.remove();
  panel.append(tip, box, close);
  layer.appendChild(panel);
  document.body.appendChild(layer);
  const range = document.createRange();
  range.selectNodeContents(box);
  const sel = window.getSelection();
  sel?.removeAllRanges();
  sel?.addRange(range);
  box.focus();
}

/** 引用／跳至 URL 的頁 id：fuyan 的 `yl38p107` 與 ys 同步後寫成 `38p107`。 */
function urlPageId(db: string, pageId: string): string {
  return db === 'fuyan' ? pageId.replace(/^yl(?=\d)/i, '') : pageId;
}

/** 頁 id（`9p219`、`38p107`）→ 紙本頁碼字串；不是這種形式就回空字串。 */
function pageNumberOf(pageId: string): string {
  const m = /^\d+p(\d+)$/.exec(pageId);
  return m ? m[1] : '';
}

/** `p.219` 或跨頁的 `pp.219-220`（厚觀法師 2026-11-08 要求）。 */
function pageRangeLabel(info: SelInfo): string {
  const a = pageNumberOf(info.pageId);
  const b = pageNumberOf(info.endPageId || info.pageId);
  if (!a) return info.pageId;
  // 藏要 pageId 形如「{冊}p{印刷頁}」；第2冊起帶上冊號，避免「p.4」與第1冊同頁碼混淆（作者 2026-11-20）。
  const vol = /^(\d+)p/.exec(info.pageId)?.[1];
  const vp = vol && vol !== '1' ? `冊${vol} ` : '';
  if (!b || b === a) return `${vp}p.${a}`;
  return `${vp}pp.${a}-${b}`;
}

/** 依檔頭的 <引> 展開引用文字；`$URL;` ＝ db?頁#起-止。找不到 <引> 用預設樣板。 */
export async function citationFor(info: SelInfo): Promise<string> {
  return (await buildCitation(info)).text;
}

/** 同一份引用的 HTML 版：頁碼範圍包成超連結（網址藏在文字底下，厚觀法師 2026-11-08）。 */
export async function citationHtmlFor(info: SelInfo): Promise<string> {
  return (await buildCitation(info)).html;
}

function escHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}


/**
 * 「引用複製」的 HTML 版：逐行組，能與原書行對上的就用**帶格式的片段**
 * （楷體 span、粗體 span 已轉成內聯樣式），模板補的字（書名、頁碼）照舊轉義。
 * 法師 2026-11-14：「引用複製依原格式，引文標楷體要正確顯示」——先前這裡
 * 是 `escHtml(out)`，貼到 Word 只剩純文字，楷體全丟。
 */
function quoteHtml(out: string, lines: string[], htmls: string[]): string {
  if (!htmls || !htmls.length) return escHtml(out).replace(/\n/g, '<br>');
  // 選取文字裡會夾著 pageBreak 的頁 id（「…此論是6p9《十地經》…」），而 lines 已經
  // 把 pageBreak 拿掉了；比對前先把頁 id 去掉，否則永遠對不上、整段退回純文字。
  const flat = out.replace(/\d+p\d+[a-z]?/gi, '');
  let html = escHtml(flat);
  for (let i = 0; i < lines.length; i++) {
    const t = lines[i];
    if (!t) continue;
    const pos = html.indexOf(escHtml(t));
    if (pos < 0) continue;
    html = html.slice(0, pos) + htmls[i] + html.slice(pos + escHtml(t).length);
  }
  return html.replace(/\n/g, '<br>');
}

async function buildCitation(info: SelInfo): Promise<{ text: string; html: string }> {
  const r = reader;
  if (!r) return { text: info.text, html: escHtml(info.text) };
  const raw = await r.sourceText(0).catch(() => '');
  // `sourceText(0)` 是整個 block：檔頭後面緊接著正文。只取第一個 <檔>…</檔>，
  // 否則會把正文某一段的 <引> 當成模板（fuyan 的引用變成別段經文，2026-11-01）。
  const tail = raw.indexOf('</檔>');
  const header = tail >= 0 ? raw.slice(0, tail + 5) : raw;
  const m = /<引(?:\s[^>]*)?>([\s\S]*?)<\/引>/.exec(header);
  const tpl = m?.[1] ?? '《$書;》：「$_;」($URL;)';
  const hasUrl = /\$URL;/i.test(tpl);
  const tags = [...tpl.matchAll(/\$(\*?)([^;]+);/g)].map((x) => x[2]);
  const values = new Map<string, string>();
  for (const tag of tags) {
    if (tag === '_' || tag === 'URL' || tag === '頁範圍') continue;
    if (tag === '頁') { values.set(tag, info.pageId); continue; }
    const v = await labelAt(info.va, tag);
    values.set(tag, v || (tag === '書' ? (r.header.dbcname || r.header.dbname) : ''));
  }
  // `$URL;` 是 db name＋頁碼＋字元（例如 fuyan?38p107#106-110）。
  const url = await charPosition(info);
  // 頁 id 是「9p219」這種形式時，顯示改成紙本頁碼（p.219／pp.219-220），
  // 網址只留在 HTML 版的連結裡（厚觀法師 2026-11-08）。其他庫照舊顯示網址。
  const label = pageRangeLabel(info);
  const useLabel = /^\d+p\d+$/.test(info.pageId);
  // 一) 引用複製要帶字元級定位：useLabel 時把 url 的字元範圍（#a-b）附在紙本頁碼後。
  const charSuffix = url.includes('#') ? url.slice(url.indexOf('#')) : '';
  const urlOut = useLabel ? label + charSuffix : url;
  // 「引用複製」要「保留原有的段落與格式，並隨原書分行」（厚觀法師 2026-11-12）：
  // 選到多段才插換行，單段／短句照舊，免得一句話被硬拆成兩行。
  // 只有一段時也要用 selectedLines() 的結果：`info.text` 是 DOM 選取的字串，
  // 跨行的西文會被 render 端的「英數邊界補空白」規則插一個空白，貼出來就變成
  // 「puru ṣapudgalāḥ」（厚觀法師 2026-11-14 16:32 第二項）。lines 已經是照
  // <段界/>／<空格/> 接好的段落，不會多也不會少。
  const quoted = info.lines && info.lines.length ? info.lines.join('\n') : info.text;
  let out = tpl.replace(/\$(\*?)([^;]+);/g, (_all, _star, tag: string) => {
    if (tag === 'URL') return urlOut;
    if (tag === '_') return quoted;
    if (tag === '頁') return info.pageId;
    if (tag === '頁範圍') return label;
    return values.get(tag) ?? '';
  });
  out = normalizeLines(out);
  // 樣板用 `$頁範圍;` 時就沒有網址可補；其餘舊樣板照舊在尾端補 URL。
  const hasRange = /\$頁範圍;/i.test(tpl);
  if (!hasUrl && !hasRange) {
    if (info.pageId) {
      const page = info.pageId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      out = normalizeLines(out.replace(new RegExp(`[ \\t]*[（(]\\s*(?:Y\\s*)?[^（）()\\n]{0,48}?${page}[^（）()\\n]{0,48}?\\s*[）)]`, 'i'), ''));
    }
    if (url) out += '(' + url + ')';
  }
  // HTML 版（貼進 Word 用）也要分行，否則貼過去又擠成一團。
  let html = quoteHtml(out, info.lines, info.htmls);
  if ((hasRange || useLabel) && urlOut && url && html.includes(escHtml(urlOut))) {
    html = html.replace(escHtml(urlOut), `<a href="${escHtml(url)}">${escHtml(urlOut)}</a>`);
  }
  return { text: out, html };
}

// ---------------------------------------------------------------- 兩層選單（2026-10-30）

/** 左欄可以接受輸入的分頁：第一層「搜尋」的目的地。 */
const INPUT_TABS: [kind: string, inputId: string][] = [
  ['dir', 'query'],
  ['terms', 'termsQuery'],
  ['freq', 'freqQuery'],
  ['folio', 'folioQuery'],
  ['jump', 'jumpQuery'],
  ['latin', 'latinQuery'],
  ['map', 'mapQuery'],
];

function visibleInputTabs(): { kind: string; inputId: string; label: string }[] {
  const out: { kind: string; inputId: string; label: string }[] = [];
  for (const [kind, inputId] of INPUT_TABS) {
    const btn = document.querySelector<HTMLElement>(`#colLeft .tabBtn[data-tab="${kind}"]`);
    if (!btn || btn.hidden) continue;
    out.push({ kind, inputId, label: (btn.textContent || kind).trim() });
  }
  return out;
}

/** 把選取文字送到指定的左欄分頁，並切過去。 */
function sendToTab(kind: string, text: string): void {
  const left = document.getElementById('colLeft');
  if (left && left.getBoundingClientRect().width < 10) document.getElementById('toggleLeft')?.click();
  const btn = document.querySelector<HTMLElement>(`#colLeft .tabBtn[data-tab="${kind}"]`);
  if (!btn || btn.hidden) return;
  // 已經在這一頁就不要重點（再點一次目錄會把樹收起來）
  if (!btn.classList.contains('active')) btn.click();
  const inputId = INPUT_TABS.find(([k]) => k === kind)?.[1] ?? '';
  const input = document.getElementById(inputId) as HTMLInputElement | null;
  if (!input) return;
  input.value = text;
  input.dispatchEvent(new Event('input', { bubbles: true }));
  input.focus();
}

const subOf = (m: HTMLElement, kind: string) => m.querySelector<HTMLElement>(`.selSub[data-sub="${kind}"]`);
const actOf = (m: HTMLElement, sel: string) => m.querySelector<HTMLButtonElement>(`[data-sel="${sel}"]`);
const grpOf = (m: HTMLElement, kind: string) => m.querySelector<HTMLElement>(`.selGroup[data-grp="${kind}"]`);

function closeSubs(m: HTMLElement): void {
  m.querySelectorAll<HTMLElement>('.selSub').forEach((s) => { s.hidden = true; });
  m.querySelectorAll<HTMLElement>('.selGroup').forEach((g) => g.classList.remove('open'));
}

/** 開第二層；靠近視窗右邊／下面時翻到左邊、往上收。 */
function openSub(m: HTMLElement, kind: string): void {
  m.querySelectorAll<HTMLElement>('.selSub').forEach((s) => { s.hidden = s.dataset.sub !== kind; });
  m.querySelectorAll<HTMLElement>('.selGroup').forEach((g) => g.classList.toggle('open', g.dataset.grp === kind));
  const sub = subOf(m, kind);
  if (!sub) return;
  m.classList.remove('flip');
  let r = sub.getBoundingClientRect();
  if (r.right > window.innerWidth - 6) {
    m.classList.add('flip');
    r = sub.getBoundingClientRect();
  }
  const dy = Math.min(0, window.innerHeight - 6 - r.bottom);
  sub.style.top = (dy < 0 ? -5 + dy : -5) + 'px';
}

/** 第一層「搜尋」的第二層：這個庫現在有、而且能接受輸入的分頁。 */
function fillSearch(m: HTMLElement): void {
  const sub = subOf(m, 'search');
  const grp = grpOf(m, 'search');
  if (!sub) return;
  const tabs = visibleInputTabs();
  sub.innerHTML = tabs.map((t) =>
    `<button type="button" data-sel="search:${t.kind}">${esc(t.label)}</button>`).join('');
  if (grp) grp.hidden = tabs.length === 0;
}

/**
 * 字元級位置：`db?頁#起-止`（頁＋這一頁第幾個漢字；起訖都算）。
 * 沒有 `<頁>` 的詞書類 adb 用詞條名稱當錨點：
 * `db?一毛不拔#起-止`（這一條的第幾個漢字），沒有詞條才退回 `db?L行號#…`。
 */
async function charPosition(info: SelInfo): Promise<string> {
  const db = reader?.header.dbname || 'db';
  if (!info.pageId) {
    const tag = reader ? await citationEntryTag(reader) : '';
    const entry = reader && mapper && tag ? await entryAt(reader, mapper, tag, info.va) : null;
    if (entry?.id) {
      const a = await entryHanOffset(mapper!, entry, info.startLine, info.hanPrefix);
      const end = await entryHanOffset(mapper!, entry, info.endLine, info.hanPrefixEnd);
      const b = Math.max(a, end - 1);
      const readable = entry.name && /^[\p{Script=Han}A-Za-z0-9_.:·（）()、-]+$/u.test(entry.name);
      const anchor = readable ? entry.name : `${tag}${entry.id}`;
      return `${db}?${formatCharPosition({ anchor, a, b })}`;
    }
    const a = info.hanPrefix;
    const total = Array.from(info.raw).filter((c) => HAN_RE.test(c)).length;
    const endExclusive = info.endLine === info.startLine ? info.hanPrefixEnd : a + total;
    const b = Math.max(a, endExclusive - 1);
    return `${db}?${formatCharPosition({ anchor: `L${info.startLine}`, a, b })}`;
  }
  const [a, endExclusive] = await hanRange(info);
  const b = Math.max(a, endExclusive - 1);
  return `${db}?${formatCharPosition({ anchor: urlPageId(db, info.pageId), a, b })}`;
}

let addrRange = '';

/** 「複製高麗⇄大正位址」：起點-終點（只對 taisho／goryeo 有意義，需要對照表）。 */
async function fillAddress(info: SelInfo): Promise<void> {
  const m = $id('selMenu');
  if (!m) return;
  const btn = actOf(m, 'addr');
  if (btn) btn.hidden = true;
  addrRange = '';
  if (!mapSideOf(reader)) return;
  try {
    if (!(await mapPosMap())) return;
    const a = await addressAtLine(info.startLine, info.hanPrefix);
    const b = await addressAtLine(info.endLine, info.hanPrefixEnd);
    if (!a || !b || pending !== info) return;
    addrRange = `${formatAddress(a)}-${formatAddress(b)}`;
    if (btn) { btn.hidden = false; btn.title = addrRange; }
  } catch (e) {
    console.debug('addr range failed', e);
  }
}

function addBookmark(info: SelInfo): void {  const db = dbKey();
  if (!db) return;
  const all = loadAll();
  const list = (all[db] ?? []).slice();
  list.unshift({
    id: (globalThis.crypto as Crypto | undefined)?.randomUUID?.() ?? String(Date.now()) + Math.random().toString(16).slice(2),
    db, va: info.va, pageId: info.pageId, book: info.book, page: info.page,
    text: info.text.slice(0, 240), createdAt: Date.now(),
  });
  all[db] = list.slice(0, 500);
  saveAll(all);
  setStatus('已加入書籤：' + (info.book || db) + (info.pageId ? ' ' + info.pageId : ''), 'info');
  if (document.querySelector('#colLeft .tabBtn[data-tab="bookmark"]')?.classList.contains('active')) void renderBookmarks();
}

function jumpBookmark(b: Bookmark): void {
  void revealHit(b.va, b.book || b.pageId || '書籤', 1, { mode: 'node', noMark: true });
}

function bookmarkFileStem(db: string): string {
  const day = new Date().toISOString().slice(0, 10);
  return 'accelon26-bookmarks-' + (db || 'db').replace(/[^A-Za-z0-9_.-]+/g, '_') + '-' + day;
}

/** 匯出目前這個庫的書籤；客戶把 JSON 傳回來，作者匯入就能看到同一個問題點。 */
function exportBookmarks(): void {
  const db = dbKey();
  if (!db) { setStatus('請先開啟資料庫', 'warn'); return; }
  const items = bookmarksOf(db);
  if (!items.length) { setStatus('這個庫還沒有書籤', 'warn'); return; }
  const payload = {
    app: 'accelon26',
    version: 1,
    exportedAt: new Date().toISOString(),
    db,
    dbname: reader?.header.dbcname || db,
    bookmarks: items,
  };
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = bookmarkFileStem(db) + '.json';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  setStatus('已匯出 ' + items.length + ' 個書籤（' + db + '）', 'note');
}

/** 接受單庫 `{db,bookmarks}`、多庫 `{databases:{db:[…]}}`，或直接一個書籤陣列。 */
function mergeBookmarkData(data: unknown, fallbackDb: string): { added: number; skipped: number; dbs: Set<string> } {
  const all = loadAll();
  const groups: [string, unknown[]][] = [];
  if (Array.isArray(data)) {
    groups.push([fallbackDb, data]);
  } else if (data && typeof data === 'object') {
    const o = data as Record<string, unknown>;
    if (o.databases && typeof o.databases === 'object') {
      for (const [db, list] of Object.entries(o.databases as Record<string, unknown>)) {
        if (Array.isArray(list)) groups.push([db, list]);
      }
    } else if (Array.isArray(o.bookmarks)) {
      groups.push([typeof o.db === 'string' && o.db ? o.db : fallbackDb, o.bookmarks]);
    }
  }
  let added = 0, skipped = 0;
  const dbs = new Set<string>();
  for (const [groupDb, list] of groups) {
    const db = String(groupDb || '').trim();
    if (!db || !/^[A-Za-z0-9_.-]{1,80}$/.test(db) || db === '__proto__' || db === 'constructor' || db === 'prototype') {
      skipped += list.length;
      continue;
    }
    const before = added;
    const target = (all[db] ?? []).slice();
    for (const raw of list) {
      if (!raw || typeof raw !== 'object') { skipped++; continue; }
      const o = raw as Record<string, unknown>;
      const va = Number(o.va);
      if (!Number.isFinite(va) || va < 0) { skipped++; continue; }
      const id = typeof o.id === 'string' && o.id ? o.id : String(Date.now()) + Math.random().toString(16).slice(2);
      if (target.some((x) => x.id === id)) { skipped++; continue; }
      const at = Number(o.createdAt);
      const createdAt = Number.isFinite(at) && at > 0 ? at : Date.now();
      target.unshift({
        id, db, va,
        pageId: typeof o.pageId === 'string' ? o.pageId : '',
        book: typeof o.book === 'string' ? o.book : '',
        page: typeof o.page === 'string' ? o.page : '',
        text: typeof o.text === 'string' ? o.text.slice(0, 240) : '',
        createdAt,
      });
      added++;
    }
    all[db] = target.slice(0, 500);
    if (added > before) dbs.add(db);
  }
  saveAll(all);
  return { added, skipped, dbs };
}

function importBookmarksFile(file: File): void {
  if (file.size > 2 * 1024 * 1024) { setStatus('書籤檔太大（上限 2 MB）', 'err'); return; }
  const fr = new FileReader();
  fr.onload = () => {
    try {
      const data = JSON.parse(String(fr.result ?? ''));
      const r = mergeBookmarkData(data, dbKey());
      if (!r.added) {
        setStatus('沒有新的書籤' + (r.skipped ? '（' + r.skipped + ' 筆重複或格式不符）' : ''), 'warn');
      } else {
        const other = [...r.dbs].filter((d) => d !== dbKey()).length;
        setStatus('已匯入 ' + r.added + ' 個書籤' + (other ? '（另有 ' + other + ' 個庫，開啟該庫才看得到）' : ''), 'note');
      }
      void renderBookmarks();
    } catch {
      setStatus('匯入失敗：不是有效的書籤 JSON', 'err');
    }
  };
  fr.onerror = () => setStatus('讀取書籤檔失敗', 'err');
  fr.readAsText(file, 'utf-8');
}

function pickBookmarkFile(): void {
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = '.json,application/json';
  input.setAttribute('data-bm-import', '1');
  input.style.display = 'none';
  input.onchange = () => {
    const f = input.files?.[0];
    if (f) importBookmarksFile(f);
    input.remove();
  };
  document.body.appendChild(input);
  input.click();
}

export async function renderBookmarks(): Promise<void> {
  const list = $id('bookmarkList');
  const meta = $id('bookmarkMeta');
  if (!list) return;
  if (!reader) {
    list.innerHTML = '<p class="dim">尚未開啟資料庫。</p>';
    if (meta) meta.textContent = '';
    return;
  }
  const items = bookmarksOf();
  if (meta) {
    meta.innerHTML = '<span class="bmMetaText">' + items.length + ' 個書籤（'
      + esc(reader.header.dbcname || reader.header.dbname) + '）</span>'
      + '<span class="bmTools">'
      + '<button type="button" class="bmTool" data-bm="export" title="匯出這個庫的書籤（JSON）">匯出</button>'
      + '<button type="button" class="bmTool" data-bm="import" title="匯入客戶回傳的書籤（JSON）">匯入</button>'
      + '</span>';
    meta.querySelector<HTMLElement>('[data-bm="export"]')?.addEventListener('click', exportBookmarks);
    meta.querySelector<HTMLElement>('[data-bm="import"]')?.addEventListener('click', pickBookmarkFile);
  }
  if (!items.length) {
    list.innerHTML = '<p class="dim">選一段本文，按「加入書籤」。書籤只存在這個瀏覽器。</p>';
    return;
  }
  list.innerHTML = items.map((b) => {
    const title = (b.book || reader.header.dbcname || b.db) + (b.pageId ? ' ' + b.pageId : '');
    return '<div class="bmRow" data-id="' + esc(b.id) + '">'
      + '<button type="button" class="bmJump" title="跳到 ' + esc(title) + '">'
      + '<span class="bmTitle">' + esc(title) + '</span>'
      + '<span class="bmText">' + esc(b.text.slice(0, 100)) + '</span></button>'
      + '<button type="button" class="bmDel" data-del="' + esc(b.id) + '" title="刪除書籤">✕</button></div>';
  }).join('');
  list.querySelectorAll<HTMLElement>('.bmRow').forEach((row) => {
    const id = row.dataset.id;
    const b = items.find((x) => x.id === id);
    if (!b) return;
    row.querySelector<HTMLElement>('.bmJump')?.addEventListener('click', () => jumpBookmark(b));
    row.querySelector<HTMLElement>('.bmDel')?.addEventListener('click', (ev) => {
      ev.stopPropagation();
      const all = loadAll();
      all[b.db] = (all[b.db] ?? []).filter((x) => x.id !== b.id);
      saveAll(all);
      void renderBookmarks();
      setStatus('已刪除書籤', 'info');
    });
  });
}

export function bookmarkState(): { count: number; db: string } {
  return { count: bookmarksOf().length, db: dbKey() };
}

/** 測試／診斷：目前選取範圍的引用文字（不複製）。 */
export async function citationForSelection(): Promise<string | null> {
  const info = await selectionInfo();
  return info ? citationFor(info) : null;
}

/** 同上，但回傳 HTML 版（診斷「貼到 Word 有沒有楷體」用）。 */
export async function citationHtmlForSelection(): Promise<string | null> {
  const info = await selectionInfo();
  return info ? (await buildCitation(info)).html : null;
}

/** 診斷用：把選取的行、每行的 HTML 片段、套完模板的結果一起回傳。 */
export async function citationDebug(): Promise<unknown> {
  const info = await selectionInfo();
  if (!info) return { error: 'no selection' };
  const c = await buildCitation(info);
  return { lines: info.lines, htmls: info.htmls, text: c.text, html: c.html };
}

/** 掃描疊加參數（各掃描庫以 resources/scanplate.json 自宣告；缺欄位退回通用預設）。 */
interface ScanPlateCfg { cells: number; mt: number; mb: number; ml: number; mr: number; }
const scanPlateCache = new Map<string, ScanPlateCfg | null>();

/**
 * 讀某庫 resources 裡的 scanplate.json 自宣告 → 有就是內嵌掃描庫，回傳疊加參數；沒有回傳 null。
 * 每個 db 只開一次並快取。取代母區對「chanyaoscan」的硬編碼，之後任何掃描庫靠資料接上。
 */
async function scanPlateCfg(db: string): Promise<ScanPlateCfg | null> {
  if (scanPlateCache.has(db)) return scanPlateCache.get(db) ?? null;
  let out: ScanPlateCfg | null = null;
  try {
    const r: any = await readerFor(db);
    const resC = r?.containers?.get?.('resources');
    if (resC) {
      const idx: number = resC.names.indexOf('scanplate.json');
      if (idx >= 0) {
        const { bytes } = await r.resourceBytes(idx);
        const j = JSON.parse(new TextDecoder('utf-8').decode(bytes as Uint8Array));
        out = { cells: j.cells ?? 33, mt: j.mt ?? 0.03, mb: j.mb ?? 0.03, ml: j.ml ?? 0.02, mr: j.mr ?? 0.02 };
      }
    }
  } catch { out = null; }
  scanPlateCache.set(db, out);
  return out;
}

/** 掃描庫索引（每 db 一次）：printed→掃描錨點、掃描錨點→文字頁 id。
 *  掃描庫文字很小（數個 block），直接掃 block 文字抓 `<頁 n="印刷頁" id="{NN}d{pdf}"/>` 與回連 `<聯 i="chanyao?…">`。
 *  不依賴 DOM 頁標：虛擬捲動下頁標常不在視窗內（實測 data-xref 24 條、含 pageBreak 0 條）。 */
const scanIdxCache = new Map<string, { byPrinted: Map<number, string>; textPageOf: Map<string, string> } | null>();
async function scanIndexOf(db: string): Promise<{ byPrinted: Map<number, string>; textPageOf: Map<string, string> } | null> {
  const hit = scanIdxCache.get(db);
  if (hit !== undefined) return hit;
  let out: { byPrinted: Map<number, string>; textPageOf: Map<string, string> } | null = null;
  try {
    const r: any = await readerFor(db);
    const idxAny: any = await anchorIndex(r);
    const nBlocks: number = idxAny?.bv?.length ?? 0;
    if (nBlocks > 0) {
      const byPrinted = new Map<number, string>();
      const textPageOf = new Map<string, string>();
      let lastId = '';
      for (let b = 0; b < nBlocks; b++) {
        const text: string = await r.sourceText(b);
        const re = /<頁[^>]*?n="(\d+)"[^>]*?id="([^"]+)"|<聯 i="chanyao\?([^"]+)"/g;
        let m: RegExpExecArray | null;
        while ((m = re.exec(text))) {
          if (m[2]) { lastId = m[2]!; const pr = +m[1]!; if (!byPrinted.has(pr)) byPrinted.set(pr, lastId); }
          else if (m[3] && lastId && !textPageOf.has(lastId)) textPageOf.set(lastId, m[3]!);
        }
      }
      out = { byPrinted, textPageOf };
    }
  } catch { out = null; }
  scanIdxCache.set(db, out);
  return out;
}

/** 本頁各欄（每欄＝一個源碼行，右起）與其漢字數——從文字庫源碼算，不依賴 DOM（虛擬捲動也成立）。 */
async function pageLinesFromSource(pageId: string): Promise<{ va: number; han: number }[] | null> {
  const mp = mapper, r = reader;
  if (!mp || !r) return null;
  const pageVa = await anchorVa(r, pageId);
  if (pageVa == null) return null;
  const vas: number[] = mp.linesVirtual ?? [];
  const i0 = vas.findIndex((v) => v >= pageVa);
  if (i0 < 0) return null;
  // 跳過本頁的頁標列（頁標自成一行、無漢字；實測 raw 14473/14486）
  let start = i0;
  for (let i = i0; i < Math.min(vas.length, i0 + 8); i++) {
    const l = await mp.lineText(i);
    if (l.includes(`id="${pageId}"`)) { start = i + 1; break; }
  }
  const out: { va: number; han: number }[] = [];
  for (let i = start; i < vas.length && out.length < 80; i++) {
    const l = await mp.lineText(i);
    if (/<頁[\s>]/.test(l)) break; // 下一頁的頁標 → 本頁結束
    const han = (l.replace(/<[^>]*>/g, '').match(/\p{Script=Han}/gu) || []).length;
    if (han > 0) out.push({ va: vas[i]!, han });
  }
  return out.length ? out : null;
}

/** 由文字頁 id（`{冊}p{印刷頁}`／敘 `{冊}ps{k}`）直接推導掃描目標：db=chanyao{冊}、錨點=掃描庫中 n=印刷頁 的那頁。
 *  全程不依賴 DOM——引用/選取本來就拿得到 pageId，虛擬捲動、敘頁都成立。 */
async function scanTargetForPage(pageId: string): Promise<{ db: string; anchor: string; cfg: ScanPlateCfg; textPageId: string } | null> {
  let m = /^(\d+)p(\d+)$/.exec(pageId);
  if (m) {
    const vol = +m[1]!, printed = +m[2]!;
    if (vol < 1 || printed < 1) return null;
    const db = `chanyao${vol}`;
    const idx = await scanIndexOf(db);
    if (!idx) return null;
    const anchor = idx.byPrinted.get(printed);
    if (!anchor) return null;
    const cfg = await scanPlateCfg(db);
    if (!cfg) return null;
    return { db, anchor, cfg, textPageId: idx.textPageOf.get(anchor) ?? pageId };
  }
  m = /^(\d+)ps(\d+)$/.exec(pageId);
  if (m) {
    // 敘頁：{N}ps{k} → 掃描 pdf 5+k（建庫規則：1ps1→06、1ps2→07、1ps3→08…）
    const vol = +m[1]!, k = +m[2]!;
    const db = `chanyao${vol}`;
    const cfg = await scanPlateCfg(db);
    if (!cfg) return null;
    const pad = String(vol).padStart(2, '0');
    return { db, anchor: `${pad}d${String(5 + k).padStart(4, '0')}`, cfg, textPageId: pageId };
  }
  return null;
}

/** 異步決定選單「查看圖版」按鈕是否顯示：由 info.pageId 直接推導（不走 DOM 頁標）。 */
async function resolveScanPlateButton(info: SelInfo): Promise<void> {
  const t = await scanTargetForPage(info.pageId);
  if (pending !== info) return; // 選單已換到別的選取
  const b = document.querySelector<HTMLButtonElement>('#selMenu [data-sel="scanplate"]');
  if (b) b.hidden = !t;
}

/**
 * 選取區→圖版（2026-11-19，2026-11-20 通用化）：開選取處所屬頁的掃描圖（任意內嵌掃描庫，
 * 依 resources/scanplate.json 自宣告判定），把選取到的行疊成半透明直欄（本文一行＝圖一直欄，
 * 右起）。只在「從選取區開圖版」時疊加；從 <頁> 開不疊。cells/邊框來自該庫自宣告。
 */
async function openScanPlate(info: SelInfo): Promise<void> {
  const st = await scanTargetForPage(info.pageId);
  if (!st) { setStatus('這一頁沒有對應的掃描圖（' + info.pageId + '）', 'warn'); return; }
  const { db, anchor, cfg } = st;
  const r = await readerFor(db);
  if (!r) { setStatus('無法開啟 ' + db + '.adb', 'warn'); return; }
  const va = await anchorVa(r, anchor);
  if (va == null) { setStatus('掃描庫找不到頁 ' + anchor, 'err'); return; }
  // 幾何：從文字庫「源碼行」取本頁各欄（每行漢字數），不依賴 DOM 頁標（虛擬捲動/敘頁都成立）。
  const rects: { x: number; y: number; w: number; h: number }[] = [];
  const lines = await pageLinesFromSource(info.pageId);
  if (lines) {
    const N = Math.max(1, lines.length);
    const CELLS = Math.max(1, cfg.cells); // 每欄字格數（該庫自宣告）
    const { mt: MT, mb: MB, ml: ML, mr: MR } = cfg;
    const areaW = 1 - ML - MR, areaH = 1 - MT - MB, colW = areaW / N;
    const colOf = (ln: number): number => {
      const va = mapper?.linesVirtual?.[ln];
      return va == null ? -1 : lines.findIndex((L) => L.va === va);
    };
    const c0 = colOf(info.startLine);
    const c1 = colOf(info.endLine) >= 0 ? colOf(info.endLine) : c0; // 跨頁選取的尾頁不在本頁 → 只到起欄底
    if (c0 >= 0) {
      for (let c = Math.min(c0, c1); c <= Math.max(c0, c1); c++) {
        const L = lines[c];
        if (!L) continue;
        let rA = c === c0 ? info.hanPrefix : 0;
        let rB = c === c1 ? info.hanPrefixEnd - 1 : CELLS - 1;
        rA = Math.min(CELLS - 1, Math.max(0, rA));
        rB = Math.min(CELLS - 1, Math.max(rA, rB));
        rects.push({
          x: (1 - MR) - (c + 1) * colW,
          w: colW,
          y: MT + (rA / CELLS) * areaH,
          h: ((rB - rA + 1) / CELLS) * areaH,
        });
      }
    }
  }
  // 直接畫在右欄（開該掃描頁的分頁＋疊加），不用會蓋住本文的 #imgView 彈窗
  openForeignTab(db, va, db.slice(0, 4) + ' ' + anchor, false, anchor, '', '', rects);
  setStatus(`已在右欄開啟掃描圖 ${anchor}，疊 ${rects.length} 段`, 'info');
}

let scanPlateClickBound = false;

/** 讀右欄掃描圖現存疊加框（.scanRect），比例座標 0..1。 */
function scanPlateOverlayRects(wrap: HTMLElement): { x: number; y: number; w: number; h: number }[] {
  const ov = wrap.querySelector<HTMLElement>('.scanOverlay');
  if (!ov) return [];
  return [...ov.querySelectorAll<HTMLElement>('.scanRect')].map((s) => ({
    x: (parseFloat(s.style.left) || 0) / 100, y: (parseFloat(s.style.top) || 0) / 100,
    w: (parseFloat(s.style.width) || 0) / 100, h: (parseFloat(s.style.height) || 0) / 100,
  }));
}
function addScanOverlayRect(wrap: HTMLElement, r: { x: number; y: number; w: number; h: number }): void {
  let ov = wrap.querySelector<HTMLElement>('.scanOverlay');
  if (!ov) { ov = document.createElement('span'); ov.className = 'scanOverlay'; wrap.appendChild(ov); }
  const s = document.createElement('span'); s.className = 'scanRect';
  s.style.left = (r.x * 100).toFixed(3) + '%'; s.style.top = (r.y * 100).toFixed(3) + '%';
  s.style.width = (r.w * 100).toFixed(3) + '%'; s.style.height = (r.h * 100).toFixed(3) + '%';
  ov.appendChild(s);
}

/** 掃描圖上一個點擊點 (x,y 0..1) → 反查成左欄本文一個漢字（該字頁內漢字序 a、文字庫/頁錨點）＋該格矩形。
 *  欄=本掃描圖對應本文頁的內容行（右起），格內 row→該行第幾個字。幾何從文字庫源碼行算，不依賴 DOM。 */
async function charUnderScanPoint(
  img: HTMLImageElement, x: number, y: number,
): Promise<{ a: number; db: string; anchor: string; rect: { x: number; y: number; w: number; h: number } } | null> {
  const mp = mapper, rd = reader;
  if (!mp || !rd) return null;
  const name = (img.getAttribute('alt') || img.getAttribute('title') || '');
  const scanAnchor = img.getAttribute('data-scananchor') || name.replace(/\.(png|jpe?g|gif|svg|webp)$/i, '');
  const scanDb = img.getAttribute('data-scandb') || '';
  const cfg = await scanPlateCfg(scanDb);
  if (!cfg) return null;
  const idx = await scanIndexOf(scanDb);
  if (!idx) return null;
  const textPageId = idx.textPageOf.get(scanAnchor);
  if (!textPageId) return null;
  const lines = await pageLinesFromSource(textPageId);
  if (!lines) return null;
  const N = Math.max(1, lines.length);
  const { mt: MT, mb: MB, ml: ML, mr: MR, cells } = cfg;
  const areaW = 1 - ML - MR, areaH = 1 - MT - MB, colW = areaW / N;
  const c = Math.min(N - 1, Math.max(0, Math.floor((1 - MR - x) / colW)));
  const r = Math.min(cells - 1, Math.max(0, Math.floor((y - MT) / areaH * cells)));
  const line = lines[c];
  if (!line) return null;
  const charInLine = Math.min(line.han - 1, r);
  let a = charInLine;
  for (let k = 0; k < c; k++) a += lines[k]!.han;
  const rect = { x: (1 - MR) - (c + 1) * colW, w: colW, y: MT + (charInLine / cells) * areaH, h: (1 / cells) * areaH };
  return { a, db: rd.header.dbname, anchor: textPageId, rect };
}

/** 掃描圖版手勢（右欄通用，從 <頁> 或選取區開圖皆可）：
 *  - 點「已塗色」的格 → 開大圖 #imgView（連現存塗色一起放大）。
 *  - 點「沒塗色」的格 → 反查該格對應本文一個漢字、選取+捲入視窗，並塗上該格（再點一次即開大圖）。 */
function bindScanPlateClick(): void {
  if (scanPlateClickBound) return; scanPlateClickBound = true;
  document.addEventListener('click', async (ev) => {
    const img = (ev.target as Element | null)?.closest?.('#textBody img.scanPlate') as HTMLImageElement | null;
    if (!img) return;
    ev.preventDefault(); ev.stopPropagation();
    const box = img.getBoundingClientRect();
    if (!box.width || !box.height) return;
    const x = (ev.clientX - box.left) / box.width, y = (ev.clientY - box.top) / box.height;
    let wrap = img.closest('.scanPlateWrap') as HTMLElement | null;
    if (!wrap) { // 裸圖（從 <頁> 開、無疊加層）：包一層 scanPlateWrap 以便塗色
      wrap = document.createElement('span'); wrap.className = 'scanPlateWrap';
      img.parentNode?.insertBefore(wrap, img); wrap.appendChild(img);
    }
    const rects = scanPlateOverlayRects(wrap);
    const src = img.currentSrc || img.src;
    const name = img.getAttribute('alt') || img.getAttribute('title') || 'scan.png';
    if (rects.some((rr) => x >= rr.x && x <= rr.x + rr.w && y >= rr.y && y <= rr.y + rr.h)) {
      const bytes = await fetch(src).then((r) => r.arrayBuffer()).then((b) => new Uint8Array(b)).catch(() => new Uint8Array());
      openImageView(name, src, bytes, rects); // 已有塗色：開大圖
      return;
    }
    const hit = await charUnderScanPoint(img, x, y);
    if (!hit) { setStatus('左欄目前沒顯示這一頁，無法反查文字（請先開對應本文頁）', 'warn'); return; }
    await openCharPosition({ db: hit.db, anchor: hit.anchor, a: hit.a, b: hit.a }); // 選取單字+捲入
    addScanOverlayRect(wrap, hit.rect); // 塗這格，下次點同格即看大圖
    setStatus('已選取對應文字，再點同一格看大圖', 'info');
  }, true);
}

/** 選單動作（第一層三組＋書籤）。動態產生的第二層項目也用同一個入口。 */
async function runAction(action: string): Promise<void> {
  const info = pending ?? await selectionInfo();
  if (!info) return;
  if (action.startsWith('search:')) {
    sendToTab(action.slice('search:'.length), info.text);
  } else if (action === 'bookmark') addBookmark(info);
  else if (action === 'rawmark') await copyText(rawMarkFor(info), '已複製原文標記（含庫名與行數）；貼到信裡即可定位');
  else if (action === 'copy') await copyText(info.raw, '已複製選取文字');
  else if (action === 'cite' && !isTerminalDb()) {
    const c = await buildCitation(info);
    await copyText(c.text, '已複製引用', c.html);
  }
  else if (action === 'rong') {
    const s = await snippetFor('rong', info);
    if (s) {
      (window as unknown as { __lastSnippet?: string }).__lastSnippet = s;
      await copyText(s, '已複製 <融> 片段；貼到 jingang.txt 的頁面位置');
    }
  } else if (action === 'qian') {
    const s = await snippetFor('qian', info);
    if (s) {
      (window as unknown as { __lastSnippet?: string }).__lastSnippet = s;
      await copyText(s, '已複製 <嵌> 模板；把 q 改成要標記的經文，貼到段落後');
    }
  } else if (action === 'pos') {
    await copyText(await charPosition(info), '已複製位置（頁＋字元範圍）');
  } else if (action === 'savepos') {
    const text = await charPosition(info);
    const db = reader?.header.dbname ?? '';
    if (!text) setStatus('這一段找不到可存的位置', 'warn');
    else if (!db) setStatus('尚未開啟資料庫', 'warn');
    else {
      addSaved(db, 'pos', text, info.text.trim().slice(0, 20) || undefined);
      setStatus('已存為位置（輸入框提示卡 → 位置）', 'info');
    }
  } else if (action === 'addr' && addrRange) {
    await copyText(addrRange, '已複製高麗⇄大正位址範圍');
  } else if (action === 'dict') await openDictLookup(info.text);
  else if (action === 'lexHan') await openLexPaneForHan(info.text);
  else if (action === 'gloss' && glossQuery) await openDictLookup(glossQuery);
  else if (action === 'plateT' && plateUrls.taisho) await openExternalUrl(plateUrls.taisho);
  else if (action === 'plateK' && plateUrls.goryeo) await openExternalUrl(plateUrls.goryeo);
  else if (action === 'scanplate') await openScanPlate(info);
  else if (action === 'textT' || action === 'textK') {
    // 開另一藏經文並選同段：讀大正藏→開高麗藏經文；讀高麗藏→開大正藏經文。
    const startAddr = await addressAtLine(info.startLine, info.hanPrefix);
    const endAddr = await addressAtLine(info.endLine, info.hanPrefixEnd);
    if (!startAddr) setStatus('取不到這個選取的對照位址', 'warn');
    else {
      const r = await openOtherTextFromRange(startAddr, endAddr);
      if (!r.ok) setStatus(r.note ?? '開另一藏經文失敗', 'warn');
      else setStatus(mapSideOf(reader) === 'T' ? '已在中間開啟高麗藏經文（同段已標示）' : '已在中間開啟大正藏經文（同段已標示）', 'info');
    }
  }
  else if (action === 'sutra') {
    if (pendingRef) {
      await openTaishoAt('taisho', pendingRef, '大正 ' + pendingRef);
    } else if (sutraHit) {
      openForeignTab(sutraHit.db, sutraHit.pageVa ?? sutraHit.va, sutraHit.title, false, sutraHit.pageId);
      setStatus('右欄開啟《' + sutraHit.title + '》', 'info');
    }
  }
  hideMenu();
}

/**
 * 選取時自動捲動（厚觀法師 2026-11-08：滑鼠拖到視窗底部就卡住，選不到下一頁的內容）。
 *
 * 按住左鍵、已經有選取時，游標靠近本文區的上下邊緣就持續捲動，並把選取終點
 * 跟著延伸到游標下的字（Chromium 的 caretRangeFromPoint）。
 */
function installSelectAutoScroll(): void {
  let raf = 0;
  let dy = 0;
  let last = { x: 0, y: 0 };
  const stop = (): void => { if (raf) cancelAnimationFrame(raf); raf = 0; dy = 0; };
  const tick = (): void => {
    const body = document.querySelector<HTMLElement>('#docText .docBody');
    if (!body || !dy) { stop(); return; }
    const before = body.scrollTop;
    body.scrollTop = before + dy;
    if (body.scrollTop === before) { stop(); return; }
    const sel = window.getSelection();
    if (sel && !sel.isCollapsed) {
      const doc = document as Document & { caretRangeFromPoint?: (x: number, y: number) => Range | null };
      const r = doc.caretRangeFromPoint?.(last.x, last.y);
      if (r) { try { sel.extend(r.startContainer, r.startOffset); } catch { /* 選取已失效就忽略 */ } }
    }
    raf = requestAnimationFrame(tick);
  };
  window.addEventListener('mousemove', (ev) => {
    if (!(ev.buttons & 1)) { stop(); return; }
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed) { stop(); return; }
    const body = document.querySelector<HTMLElement>('#docText .docBody');
    if (!body) { stop(); return; }
    last = { x: ev.clientX, y: ev.clientY };
    const r = body.getBoundingClientRect();
    const edge = 40;
    dy = 0;
    if (ev.clientY > r.bottom - edge) dy = Math.min(28, 6 + (ev.clientY - (r.bottom - edge)) * 0.6);
    else if (ev.clientY < r.top + edge) dy = -Math.min(28, 6 + ((r.top + edge) - ev.clientY) * 0.6);
    if (dy) { if (!raf) raf = requestAnimationFrame(tick); } else stop();
  }, { passive: true });
  window.addEventListener('mouseup', stop, { passive: true });
  window.addEventListener('blur', stop);
}

export function initBookmarks(): void {
  if (inited) return;
  inited = true;
  installSelectAutoScroll();
  bindScanPlateClick();
  // 開庫＋目錄樹建好後，回到最後加入的書籤（作者 2026-10-31）
  document.addEventListener('accelon26:tree-ready', () => { void resumeLastBookmark(); });
  const menu = $id('selMenu');
  menu?.addEventListener('mousedown', (ev) => ev.preventDefault());

  // 動作都用事件委派：第二層的「搜尋」項目是每次開選單才長出來的
  menu?.addEventListener('click', (ev) => {
    const b = (ev.target as Element | null)?.closest<HTMLElement>('[data-sel]');
    if (!b) return;
    ev.stopPropagation();
    void runAction(b.dataset.sel ?? '');
  });

  // 第一層：滑過就開第二層；點一下也可以（觸控）。
  // 離開時延遲一點再收，讓游標有時間跨過兩層之間的空隙。
  let closeTimer: number | undefined;
  const scheduleClose = (): void => {
    window.clearTimeout(closeTimer);
    closeTimer = window.setTimeout(() => { if (menu) closeSubs(menu); }, 180);
  };
  menu?.querySelectorAll<HTMLElement>('.selGroup').forEach((g) => {
    const kind = g.dataset.grp ?? '';
    if (!kind) return;
    const btn = g.querySelector<HTMLButtonElement>('.selGroupBtn');
    g.addEventListener('mouseenter', () => {
      window.clearTimeout(closeTimer);
      if (menu) openSub(menu, kind);
    });
    g.addEventListener('mouseleave', scheduleClose);
    btn?.addEventListener('click', (ev) => {
      ev.stopPropagation();
      if (!menu) return;
      if (g.classList.contains('open')) closeSubs(menu);
      else openSub(menu, kind);
    });
  });

  document.addEventListener('mouseup', (ev) => {
    if (ev.button !== 0) return;
    if ((ev.target as Element | null)?.closest?.('#selMenu')) return;
    setTimeout(() => {
      void (async () => {
        const info = await selectionInfo();
        if (info) showMenu(info); else hideMenu();
      })();
    }, 0);
  }, true);
  document.addEventListener('keyup', (ev) => {
    if (ev.key === 'Shift' || (ev.key.startsWith('Arrow') && ev.shiftKey)) {
      setTimeout(() => { void (async () => { const info = await selectionInfo(); if (info) showMenu(info); })(); }, 0);
    }
  });
  document.addEventListener('selectionchange', () => {
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed) hideMenu();
  });
  document.addEventListener('mousedown', (ev) => {
    if (!(ev.target as Element | null)?.closest?.('#selMenu')) hideMenu();
  }, true);
  document.addEventListener('keydown', (ev) => { if (ev.key === 'Escape') hideMenu(); });
  window.addEventListener('scroll', hideMenu, true);
}
