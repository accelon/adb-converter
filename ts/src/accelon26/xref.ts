/**
 * 跨庫錨點：<聯 i="taisho?51p185b"> 的點擊入口，以及「逆鏈結」。
 *
 * 正向（本文 → 右欄）：
 *   中間點聯 → 右欄「文字內容」顯示目標庫那一頁（含經名／經號／卷）
 *   右欄點聯 → 目標是本庫就回中間；是別庫就換掉右欄
 *   Ctrl/Cmd → 同一側再開分頁
 *
 * 逆鏈結（大正藏 → 其他藏）：
 *   載入一個庫時，掃它的 `聯.i` 屬性（不讀全文），建一張
 *   「目標庫頁碼 → 來源書／頁」的表；顯示大正藏經文時，若這一頁被
 *   某庫連過，就畫出按鈕（《書名》 頁碼），按下在右欄讀來源庫。
 *
 * 目標庫必須已在同一工作階段開過（file:// 不能自己讀硬碟）。
 */
import { AdbReader, BlobIO, type AdbSource } from './adb';
import { parseCharPosition } from './char-position';
import { activeSlot, catalog, openCatalogEntry, openDbs, switchTo } from './dbs';
import { mapper, reader, setStatus } from './viewer';
import { ensureRightPane, openForeignTab, setForeignNeighbor, setForeignRender } from './text-pane';
import { taishoPlateUrl } from './plates';
import { linkTo, revealHit } from './link';
import { highlightCharBand, markLineRange } from './doc-pane';
import { setJumpRange } from './jump-band';
import { VaPaMapper } from './vapa';
import { variantGroupOf } from './variants';
import { SHORT_TITLES } from './short-titles';
import { bookById, resolveWork } from './book-catalog';
import { openAdbStore } from './adb-store';
import { hostState, desktopSources } from './host';
import { bz2Decompress } from '../bzip2-wasm';
import { HAN_RE, isHan, hanChars, hanCount } from './han';
import { anchorIndex, anchorVa, blockOf, nodeAnchorInfo, nodeSpanChunk, nodeSubtreeEnd, pageHanTextOf, revPageKey, revPageWholeKey, type AnchorIndex } from './page-text';
import { citationEntryTag, entryById, entryByName, entryLineOfHan } from './entry-anchor';
import { splitPageCol, type PageCite } from './page-cite';
import { splitWordKey } from './word-hl';

export { anchorVa } from './page-text';
const foreignReaders = new Map<string, AdbReader>();
const mapperCache = new WeakMap<AdbReader, VaPaMapper>();

let bakedQuotes: Map<string, string[]> | null = null;
/** 從 yinshun.adb 的 xref block 讀「每一頁的候選引文」（對照表抽出的文字） */
async function ensureBaked(rd: AdbReader | null): Promise<void> {
  if (bakedQuotes !== null || !rd) return;
  bakedQuotes = new Map();
  const c = rd.containers.get('xref');
  if (!c) return;
  const bytes = await rd.readBlock('xref', 0);
  const mag = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3], bytes[4], bytes[5]);
  if (mag !== 'XREFQ2') return;
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const n = dv.getUint32(8, true);
  let p = 12;
  const dec = new TextDecoder();
  for (let k = 0; k < n; k++) {
    const la = dv.getUint16(p, true); p += 2;
    const page = dec.decode(bytes.subarray(p, p + la)); p += la;
    const cnt = dv.getUint16(p, true); p += 2;
    const qs: string[] = [];
    for (let j = 0; j < cnt; j++) {
      const lq = dv.getUint16(p, true); p += 2;
      qs.push(dec.decode(bytes.subarray(p, p + lq))); p += lq;
    }
    bakedQuotes.set(page, qs);
  }
}

async function mapperOf(r: AdbReader): Promise<VaPaMapper> {
  let m = mapperCache.get(r);
  if (!m) { m = new VaPaMapper(r); await m.init(); mapperCache.set(r, m); }
  return m;
}

/**
 * 跨庫分頁翻頁（2026-10-31）：回傳別庫某一頁的上一／下一頁（頁 id 與 VA）。
 * 頁序就是 `attributes/頁.id` 的順序；VA 走和 `anchorVa` 同一條 tags/頁 鏈。
 */
export async function foreignPageNeighbor(
  db: string, anchor: string, dir: 1 | -1,
): Promise<{ anchor: string; va: number } | null> {
  const r = await readerFor(db);
  if (!r) return null;
  const idx = await anchorIndex(r);
  if (!idx) return null;
  const k = idx.values.indexOf(anchor);
  if (k < 0) return null;
  const nk = k + dir;
  if (nk < 0 || nk >= idx.values.length) return null;
  const ptr = idx.pointers[nk];
  if (idx.tags[(ptr >>> 24) & 0xff] !== '頁') return null;
  const va = idx.vas[(ptr & 0xffffff) - 1];
  if (va == null) return null;
  return { anchor: idx.values[nk], va };
}

export async function readerFor(db: string): Promise<AdbReader | null> {
  if (reader && reader.header.dbname === db) return reader;
  const cached = foreignReaders.get(db);
  if (cached) return cached;
  const slot = openDbs.find((s) => s.file.name.replace(/\.adb$/i, '').toLowerCase() === db.toLowerCase()
    || s.name === db
    || (s.core as { reader?: AdbReader } | undefined)?.reader?.header.dbname === db);
  if (!slot) return autoOpenAdb(db);
  // 這個庫已經在分頁裡開著就直接用它（作者 2026-10-29）：重新 AdbReader.open 一次
  // 會再解析容器，而且桌面版會失去宿主的 Go 解壓／查詢，第一次點聯會慢好幾秒。
  const live = (slot.core as { reader?: AdbReader } | undefined)?.reader;
  if (live && live.header.dbname === db) { foreignReaders.set(db, live); return live; }
  const r = await AdbReader.open(new BlobIO(slot.file));
  foreignReaders.set(db, r);
  return r;
}

// 依 dbname 自動開啟「沒被開進工作階段」的庫（圖版掃描庫 chanyaoN 等）：
// catalog →（桌面）宿主資料夾 desktopSources →（瀏覽器）fetch /adb/<db>.adb。
// 與 mapReader 找對照庫同一條路，省得讀者要手動開掃描庫才能點頁碼出圖（作者 2026-11-20）。
const hostDbMemo = new Map<string, AdbSource | null>();
async function autoOpenAdb(db: string): Promise<AdbReader | null> {
  const base = (n: string) => n.replace(/\.adb$/i, '').toLowerCase();
  const b = db.toLowerCase();
  // 1) catalog（已列進目錄、可能握著 File/Blob）
  const e = catalog.find((x) => x.name === db || base(x.file.name) === b || (x.dbname ?? '').toLowerCase() === b);
  if (e) {
    try { const r = await AdbReader.open(new BlobIO(e.file)); foreignReaders.set(db, r); return r; } catch { /* 繼續找 */ }
  }
  // 2) 桌面版宿主目錄（exe 旁 *.adb）
  if (!hostDbMemo.has(db)) {
    const host = await desktopSources().catch(() => [] as AdbSource[]);
    hostDbMemo.set(db, host.find((s) => base(s.name) === b || (s.dbname ?? '').toLowerCase() === b) ?? null);
  }
  const src = hostDbMemo.get(db);
  if (src) {
    try { const r = await AdbReader.open(new BlobIO(src)); foreignReaders.set(db, r); return r; } catch { return null; }
  }
  // 3) 瀏覽器/dev server：從 /adb/<db>.adb 抓（本地快、免線上）
  try {
    const resp = await fetch('/adb/' + encodeURIComponent(db) + '.adb');
    if (resp.ok) {
      const buf = await resp.arrayBuffer();
      const file = new File([buf], db + '.adb', { type: 'application/octet-stream' });
      const r = await AdbReader.open(new BlobIO(file));
      foreignReaders.set(db, r);
      return r;
    }
  } catch { /* 非 dev server 環境 */ }
  return null;
}

export interface BookHit { db: string; va: number; title: string; pageVa?: number; pageId?: string }

const bookCache = new WeakMap<AdbReader, Promise<{ title: string; va: number }[]>>();

async function bookList(r: AdbReader): Promise<{ title: string; va: number }[]> {
  const cached = bookCache.get(r);
  if (cached) return cached;
  const p = (async () => {
    const tc = r.containers.get('tags');
    const i = tc?.names.indexOf('書') ?? -1;
    if (!tc || i < 0) return [];
    const vas = await r.decodeBlockList('tags', i);
    const names = await r.cachedStrings('書').catch(() => [] as string[]);
    const out: { title: string; va: number }[] = [];
    for (let k = 0; k < vas.length; k++) {
      const title = names[k] ?? '';
      if (title) out.push({ title, va: vas[k] });
    }
    return out;
  })();
  bookCache.set(r, p);
  return p;
}

const normBook = (s: string): string => s.replace(/[^\p{L}\p{N}]/gu, '');

/** 常見簡稱 → 大正藏題名（《金剛經》這種簡稱不能只靠字面比對）。 */
const BOOK_ALIASES: Record<string, string[]> = {
  金剛經: ['金剛般若波羅蜜經'],
  心經: ['般若波羅蜜多心經'],
  法華經: ['妙法蓮華經'],
  華嚴經: ['大方廣佛華嚴經'],
  般若經: ['大般若波羅蜜多經'],
  大般若經: ['大般若波羅蜜多經'],
  涅槃經: ['大般涅槃經'],
  大涅槃經: ['大般涅槃經'],
  楞嚴經: ['大佛頂如來密因修證了義諸菩薩萬行首楞嚴經'],
  楞伽經: ['楞伽阿跋多羅寶經'],
  圓覺經: ['大方廣圓覺修多羅了義經'],
  維摩經: ['維摩詰所說經'],
  起信論: ['大乘起信論'],
  俱舍論: ['阿毘達磨俱舍論'],
};

/** 書名相似度：完全符合 → 開頭 → 包含 → 依序出現（處理《金剛經》→《金剛般若波羅蜜經》）。 */
function bookScore(q: string, title: string): number {
  if (title === q) return 0;
  const qEnd = [...q].at(-1);
  const tEnd = [...title].at(-1);
  // 選《金剛經》時，優先「…經」本經，不要先抓到《金剛經疏》這類註疏。
  const endingPenalty = (qEnd === '經' || qEnd === '論') && tEnd !== qEnd ? 20 : 0;
  if (title.startsWith(q)) return 1 + title.length / 100 + endingPenalty;
  if (q.startsWith(title)) return 2 + q.length / 100 + endingPenalty;
  if (title.includes(q)) return 12 + title.length / 100 + endingPenalty;
  if (q.includes(title)) return 13 + title.length / 100 + endingPenalty;
  const qa = [...q], ta = [...title];
  let at = 0, gaps = 0;
  for (const ch of qa) {
    const k = ta.indexOf(ch, at);
    if (k < 0) return Infinity;
    gaps += Math.max(0, k - at);
    at = k + 1;
  }
  return 10 + gaps + title.length / 100 + endingPenalty;
}

/**
 * 在有「書名」快取的庫（大正藏）裡找一本書；給選取選單的「開《…》」用。
 * query 可以是《金剛經》這類簡稱，會用書名子序列比對完整題名。
 */
export async function lookupBook(db: string, query: string): Promise<BookHit | null> {
  const r = await readerFor(db);
  if (!r) return null;
  let q = query.trim();
  const inside = /《([^》]+)》/.exec(q);
  if (inside) q = inside[1];
  q = q.replace(/^[「『《〈（(【\[]+|[」』》〉）)】\]]+$/g, '').replace(/[，。；：、！？…\s]+$/g, '').trim();
  const nq = normBook(q);
  if ([...nq].length < 2) return null;
  const books = await bookList(r);
  const aliases = BOOK_ALIASES[nq];
  if (aliases) {
    for (const a of aliases) {
      const hits = books.filter((b) => normBook(b.title) === normBook(a));
      const hit = hits.at(-1);       // 同一題名有幾個版本時，取最後一個（通常才是正文，不是前面的參照）
      if (hit) return { db, va: hit.va, title: hit.title };
    }
  }
  let best: { title: string; va: number } | null = null;
  let bestScore = Infinity;
  for (const b of books) {
    const nt = normBook(b.title);
    if (!nt) continue;
    const score = bookScore(nq, nt);
    if (score < Infinity && score <= bestScore) { bestScore = score; best = b; }
  }
  if (!best) return null;
  const hit: BookHit = { db, va: best.va, title: best.title };
  const idx = await anchorIndex(r);
  if (idx) {
    let pi = -1;
    for (let i = 0; i < idx.values.length; i++) {
      const ptr = idx.pointers[i];
      if (idx.tags[(ptr >>> 24) & 0xff] !== '頁') continue;
      const v = idx.vas[(ptr & 0xffffff) - 1];
      if (v < best.va) continue;
      if (pi < 0 || v < idx.vas[(idx.pointers[pi] & 0xffffff) - 1]) pi = i;
    }
    if (pi >= 0) {
      hit.pageId = idx.values[pi];
      hit.pageVa = idx.vas[(idx.pointers[pi] & 0xffffff) - 1];
    }
  }
  return hit;
}

function esc(s: string): string {
  // `"` 一定要跳脫：revButtonHtml 把 cite / quote 放進 data-* 屬性，
  // 引文裡可能出現 `"`（或整段 `<聯 …>` 標記），不跳脫會把屬性切斷。
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/** 一行 adb 文字（含標記）→ HTML；<聯> 變成可點的錨點，其餘標記去掉 */
export function lineHtml(s: string, markFrom = -1, markTo = -1): string {
  s = s.replace(/^[^<>]*\/>/, ''); // 行首可能是上一個標籤的殘尾
  let out = '';
  let i = 0;
  let cjk = 0;
  let inMark = false;
  while (i < s.length) {
    if (s[i] === '<') {
      const gt = s.indexOf('>', i);
      if (gt < 0) break; // 行尾被切斷的半個標籤：丟掉，不要當文字畫
      const tag = s.slice(i, gt + 1);
      i = gt + 1;
      if (tag.startsWith('</聯')) { out += '</a>'; continue; }
      if (/^<\/_?節聯/.test(tag)) { out += '</a>'; continue; }
      if (tag.startsWith('</')) continue;
      const mn = /^<(?:_?)節聯([^>]*)>/.exec(tag);
      if (mn) {
        // 節聯在嵌入內容裡也要可點（捲動語義，link.ts linkToNode 接手）
        const ni = /\bi="([^"]*)"/.exec(mn[1]!)?.[1];
        const nn = /\bn="([^"]*)"/.exec(mn[1]!)?.[1];
        if (ni) {
          const q0 = ni.indexOf('?');
          out += `<a class="entryLink nodeLink" href="#" data-link="node" data-node="${esc(q0 >= 0 ? ni.slice(q0 + 1) : ni)}"`
            + (q0 >= 0 ? ` data-nodedb="${esc(ni.slice(0, q0))}"` : '') + ` title="跳到 ${esc(ni)}">`;
        } else if (nn) out += `<a class="entryLink nodeLink" href="#" data-link="node" data-node="${esc(nn)}" title="跳到 ${esc(nn)}">`;
        continue;
      }
      if (tag.startsWith('<融') || tag.startsWith('</融')) continue;
      const ms = /^<嵌始([^>]*)>/.exec(tag);
      if (ms) {
        const eid = /\be="([^"]*)"/.exec(ms[1])?.[1];
        const si = /\bi="([^"]*)"/.exec(ms[1])?.[1];
        const sj = /\bj="([^"]*)"/.exec(ms[1])?.[1];
        if (eid) out += `<span class="embedSegStart" data-eid="${esc(eid)}"></span>`;
        else if (si && sj) out += `<span class="embedSegStart" data-key="${esc(si + '|' + sj)}" data-i="${esc(si)}" data-j="${esc(sj)}"></span>`;
        continue;
      }
      const me = /^<嵌([^>]*)>/.exec(tag);
      if (me) {
        const attrs = me[1];
        const xref = /\bi="([^"]*)"/.exec(attrs)?.[1];
        const targets = /\bt="([^"]*)"/.exec(attrs)?.[1];
        const eid = /\be="([^"]*)"/.exec(attrs)?.[1];
        const xq = /\bq="([^"]*)"/.exec(attrs)?.[1];
        const xj = /\bj="([^"]*)"/.exec(attrs)?.[1];
        const label = /\bn="([^"]*)"/.exec(attrs)?.[1] ?? '嵌';
        if (targets) {
          const key = xref && xj ? xref + '|' + xj : '';
          out += `<button type="button" class="embedChip embedGroupChip" data-embed-targets="${esc(targets)}"`
            + (eid ? ` data-eid="${esc(eid)}"` : '')
            + (key ? ` data-key="${esc(key)}" data-i="${esc(xref)}" data-j="${esc(xj)}"` : '')
            + (xq ? ` data-q="${esc(xq)}"` : '') + ` data-label="${esc(label)}" title="展開 ${esc(label)}">▸ ${esc(label)}</button>`;
        } else if (xref) {
          out += `<button type="button" class="embedChip" data-embed="${esc(xref)}"`
            + (xq ? ` data-q="${esc(xq)}"` : '') + (xj ? ` data-j="${esc(xj)}"` : '')
            + ` data-label="${esc(label)}" title="嵌入 ${esc(label)} 的引文">▸ ${esc(label)}</button>`;
        }
        continue;
      }
      const m = /^<聯([^>]*)>/.exec(tag);
      if (m) {
        const attrs = m[1];
        const xref = /\bi="([^"]*)"/.exec(attrs)?.[1];
        const xq = /\bq="([^"]*)"/.exec(attrs)?.[1];
        const entry = /\bn="([^"]*)"/.exec(attrs)?.[1];
        if (xref) { out += `<a class="entryLink xrefLink" href="#" data-xref="${esc(xref)}"` + (xq ? ` data-q="${esc(xq)}"` : '') + ` title="${esc(xref)}">`; continue; }
        if (entry) { out += `<a class="entryLink" href="#" data-entry="${esc(entry)}" title="${esc(entry)}">`; continue; }
        continue;
      }
      continue;
    }
    // 開頭要落在「字」上：j／q 的起點是漢字索引，若在漢字之前就開 mark，
    // 會把前一句的收引號、句號一起吃進來（作者 2026-10-29）。
    // 逐 code point（擴充區代理對算一個字），i 仍是 code unit 索引。
    const cp = s.codePointAt(i)!;
    const ch = String.fromCodePoint(cp);
    const width = cp > 0xffff ? 2 : 1;
    if (markFrom >= 0 && !inMark && isHan(ch) && cjk >= markFrom && cjk < markTo) { out += '<mark class="xrefHit">'; inMark = true; }
    if (inMark && cjk >= markTo) { out += '</mark>'; inMark = false; }
    out += esc(ch);
    if (isHan(ch)) cjk++;
    i += width;
  }
  if (inMark) out += '</mark>';
  return out;
}

// ---------------------------------------------------------------- 逆鏈結表

interface RevEntry { src: string; db: string; va: number; pageId: string; bookVa: number; cite: string; quote: string; tq: string; targetPage: string; entry: string; citeTried?: boolean }
let revKey = '';
let revIndex: Map<string, RevEntry[]> = new Map();
/** 全部 <聯> 的扁平清單（給「引用分布」熱圖用；每個聯只收一次） */
let allEntries: RevEntry[] = [];
const linkedDbs = new Set<string>();
/** dbname → 中文庫名（回連結那一排的來源標籤） */
const srcLabels = new Map<string, string>();

/**
 * 反連表的來源：**每一個開著的庫**，不只主庫。
 *
 * 原本只掃主庫的 `聯.i`，所以把大正藏當成主庫（例如用「跳至」跳過去）時，
 * 大正藏自己沒有 `聯` 屬性，表就空著——明明右邊還開著印順，卻看不到回連結按鈕。
 * 現在主庫優先，其餘開啟中的庫依序補上；同一個庫只掃一次。
 */
function reverseSources(): AdbReader[] {
  const out: AdbReader[] = [];
  const seen = new Set<string>();
  const push = (r: AdbReader | null | undefined): void => {
    if (!r) return;
    // 同一個庫可能同時以主 reader 與 openDbs 的 reader 出現，用 dbname 去重；
    // 用物件去重會讓同一個庫被掃兩次，反鏈與熱圖的數量都會變兩倍。
    if (seen.has(r.header.dbname)) return;
    seen.add(r.header.dbname);
    out.push(r);
  };
  push(reader);
  for (const s of openDbs) push((s.core as { reader?: AdbReader } | undefined)?.reader);
  return out;
}

let revBuilding: Promise<void> | null = null;
async function ensureReverse(): Promise<void> {
  // 建表期間來的呼叫先排隊；建完再重算 key，避免兩支同時清表／塞表
  // （先前會讓 allEntries 累積成兩倍、三倍，熱圖數字越開越大）。
  for (;;) {
    if (revBuilding) {
      await revBuilding;
      continue;
    }
    const sources = reverseSources();
    const key = sources.map((r) => r.header.dbname + ':' + r.header.lineCount).join('|');
    if (key === revKey) return;
    const idx = new Map<string, RevEntry[]>();
    const entries: RevEntry[] = [];
    const linked = new Set<string>();
    const labels = new Map<string, string>();
    const tBuild0 = performance.now();
    const build = (async () => {
      for (const r of sources) {
        // 有建置時算好的 xrev 就直接讀（ys 20,752 條約 0.1 秒）；舊 adb 才退回屬性表（約 1.7 秒）
        if (r.containers.has('xrev')) await addReverseFromXrev(r, idx, entries, linked, labels);
        else await addReverseFrom(r, idx, entries, linked, labels);
      }
    })();
    revBuilding = build;
    try {
      await build;
      revKey = key;
      (globalThis as any).__revPerf = { ms: Math.round(performance.now() - tBuild0), n: entries.length, xrev: sources.some((r) => r.containers.has('xrev')) };
      revIndex = idx;
      allEntries = entries;
      linkedDbs.clear();
      for (const d of linked) linkedDbs.add(d);
      srcLabels.clear();
      for (const [k, v] of labels) srcLabels.set(k, v);
      document.dispatchEvent(new CustomEvent('accelon26:reverse'));
    } finally {
      revBuilding = null;
    }
    return;
  }
}

/**
 * 反鏈來源若是詞典，取 `<聯>` 所屬的詞條（最近的 `<詞>` 實例）。
 *
 * 2026-11-15 使用者：從 taisho 反鏈回 fgdict 時應顯示「詞條」，頁碼沒有意義。
 * `caches/詞` 與 `tags/詞` 的實例一一對應（fgdict 22,648），只要二分找最後一個
 * VA <= 聯 VA 即可；沒有 `<詞>` 的庫回空字串，顯示端自然退回頁碼。
 */
const entryLabelTables = new WeakMap<AdbReader, { vas: number[]; names: string[] }>();
async function entryLabelAt(r: AdbReader, va: number): Promise<string> {
  let t = entryLabelTables.get(r);
  if (!t) {
    const tc = r.containers.get('tags');
    const i = tc?.names.indexOf('詞') ?? -1;
    const vas = i < 0 ? [] : await r.decodeBlockList('tags', i);
    const names = i < 0 ? [] : await r.cachedStrings('詞').catch(() => [] as string[]);
    t = { vas, names };
    entryLabelTables.set(r, t);
  }
  if (!t.vas.length || t.names.length !== t.vas.length) return '';
  let lo = 0, hi = t.vas.length - 1, ans = -1;
  while (lo <= hi) { const m = (lo + hi) >> 1; if (t.vas[m] <= va) { ans = m; lo = m + 1; } else hi = m - 1; }
  return ans >= 0 ? (t.names[ans] ?? '') : '';
}

/** 把一個庫的 `聯.i` 併進反連表：目標頁碼 → 來源的書／頁。只讀屬性，不讀全文。 */
async function addReverseFrom(
  r: AdbReader,
  outIndex: Map<string, RevEntry[]>,
  outAll: RevEntry[],
  outLinked: Set<string>,
  outLabels: Map<string, string>,
): Promise<void> {
  // 無 <頁> 的庫（ybh 漢文集成，`頁.id` 不存在）→ anchorIndex() 回 null；
  // 舊碼在此整庫早退 → 該庫全部 <聯> 從未進反鏈索引（ybh revindex-empty 報告 §一）。
  // 反鏈真正需要的只有 tags 名稱表與 lianVas，兩者都可從 tags 容器直接取——
  // 故 idx=null 時降級續跑（頁相關 pageByVa 為空 → entry.pageId=''／bookVa=-1 自然降級）。
  const idx = await anchorIndex(r);
  const tagsC = r.containers.get('tags');
  if (!tagsC) return;
  const tagNames = idx?.tags ?? tagsC.names;
  const listTag = async (name: string): Promise<number[]> => {
    const i = tagsC.names.indexOf(name);
    return i < 0 ? [] : await r.decodeBlockList('tags', i);
  };
  const bookVas = idx?.bookVas ?? await listTag('書');
  // 頁 VA → 頁碼（無頁庫 idx=null → 空表，pageId 降級為 ''）
  const pageByVa = new Map<number, string>();
  if (idx) for (let k = 0; k < idx.values.length; k++) pageByVa.set(idx.vas[(idx.pointers[k] & 0xffffff) - 1], idx.values[k]);
  const pageVas = [...pageByVa.keys()].sort((a, b) => a - b);
  const lastLE = (arr: number[], v: number): number => {
    let lo = 0, hi = arr.length - 1, ans = -1;
    while (lo <= hi) { let mid = 0; mid = (lo + hi) >> 1; if (arr[mid] <= v) { ans = mid; lo = mid + 1; } else hi = mid - 1; }
    return ans;
  };
  // 反鏈吃兩種連結標籤：`聯`（大正引用）與 `連`（人名／地名 → authority，作者 2026-12-03）。
  // 兩者規格同構（i="db?anchor" [+ q 引文]），只差外觀；逐標籤掃 attributes，併進同一張反鏈表。
  for (const LINK of ['聯', '連']) {
    const av = await r.attributeValues(`${LINK}.i`);
    if (!av || !av.pointers) continue;
    const lianVas = LINK === '聯' && idx?.lianVas ? idx.lianVas : await listTag(LINK);
    if (!lianVas.length) continue;                   // 這個標籤一條都沒有 → 換下一個
    // 同一批 <LINK> 的 q 屬性（目標庫原文），用來把按鈕嵌到經文那一行（作者 2026-10-28）
    const avq = await r.attributeValues(`${LINK}.q`);
    const lianTag = tagNames[(av.pointers[0] >>> 24) & 0xff];
    const qByInst = new Map<number, string>();
    if (avq?.pointers) {
      for (let k = 0; k < avq.values.length; k++) {
        const p = avq.pointers[k];
        if (tagNames[(p >>> 24) & 0xff] !== lianTag) continue;
        qByInst.set((p & 0xffffff) - 1, avq.values[k]);
      }
    }
    for (let k = 0; k < av.values.length; k++) {
      const val = av.values[k];
      const q = val.indexOf('?');
      if (q <= 0) continue;
      const db = val.slice(0, q);
      const anchor = val.slice(q + 1);
      const ptr = av.pointers[k];
      if (tagNames[(ptr >>> 24) & 0xff] !== LINK) continue;
      const inst = (ptr & 0xffffff) - 1;
      const va = lianVas[inst];
      if (va == null) continue;
      outLinked.add(db);
      outLabels.set(r.header.dbname, r.header.dbcname || r.header.dbname);
      const pi = lastLE(pageVas, va);
      const bi = lastLE(bookVas, va);
      const entry: RevEntry = {
        src: r.header.dbname, db, va,
        pageId: pi >= 0 ? pageByVa.get(pageVas[pi]) ?? '' : '',
        bookVa: bi >= 0 ? bookVas[bi] : -1,
        cite: '',
        quote: '',
        tq: qByInst.get(inst) ?? '',
        targetPage: anchor,
        entry: await entryLabelAt(r, va),
      };
      // 這一條連結的顯示文字（例「五一‧一八五中」／人名），回來源庫時用來塗紅
      try {
        const m = await mapperOf(r);
        const dt = await m.docText(va, va + 700, 20);
        const raw = dt.lines.join('');
        const mm = new RegExp(`<${LINK}[^>]*>([\\s\\S]*?)<\\/${LINK}>`).exec(raw);
        if (mm) entry.cite = mm[1].replace(/<[^>]*>/g, '').trim();
        // 連結後面的「…」引文，回來源庫時一起塗紅
        const tail = mm ? raw.slice((mm.index ?? 0) + mm[0].length) : raw;
        const qm = /「([^」]{8,240})」/.exec(tail) || /「([^」]{8,240})」/.exec(raw.slice(0, mm?.index ?? 0));
        if (qm) entry.quote = qm[1].replace(/<[^>]*>/g, '').trim();
      } catch { /* 取不到就算了 */ }
      outAll.push(entry);
      // 反鏈鍵必須剝掉 anchor 的 `#a-b` 窗綴（ybh v14+ 用 `i="taisho?頁欄#a-b"`，
      //   shortPageId 的 $ 錨不吃帶 # 的串 → 建鍵與查表鍵不一致、反鏈恒為 0）。走 page-text 的
      //   revPageKey／revPageWholeKey，與 reverseItemsForPage 查表側對稱。
      const key = revPageKey(db, anchor);
      const arr = outIndex.get(key);
      if (arr) arr.push(entry); else outIndex.set(key, [entry]);
      // 大正藏一頁有三欄（a/b/c）：讀者在 a 欄時，連到 b、c 欄的引文也該看得到，
      // 所以另外用「頁」為鍵收一份（作者 2026-10-28）。
      const pageKey = revPageWholeKey(db, anchor);
      if (pageKey !== key) {
        const parr = outIndex.get(pageKey);
        if (parr) parr.push(entry); else outIndex.set(pageKey, [entry]);
      }
    }
  }
}

/** 某個目標庫被哪些主庫連過（載入時就知道了） */
export function linkedTargets(): string[] { return [...linkedDbs]; }

/** xrev 的 bzip2 可能是多 block 的 stream：vendor 的 simple 只解第一塊，這裡用 wasm（已打包）。 */
async function bunzipAll(src: Uint8Array): Promise<Uint8Array> {
  let cap = Math.max(src.length * 8, 1 << 21);
  for (;;) {
    try { return await bz2Decompress(src, cap); }
    catch (e) {
      // rc=-8：輸出緩衝不夠（多 block stream），放大再試
      if (String((e as Error)?.message ?? e).includes('rc=-8') && cap < (1 << 26)) { cap *= 2; continue; }
      throw e;
    }
  }
}

/**
 * 讀建置時算好的 `xrev` 容器（2026-10-31；產生器在 D:\2026\ys）。
 * 一行一個 JSON：第一行 `["XREV1",N]`，之後
 * `["<srcDb>","<srcPage>",<srcVa>,"<targetDb>","<targetPage>","<quote>"]`。
 * 建置端只存 `聯.q`，`cite`／`quote` 等真的要顯示時再補（fillEntryByVa）。
 */
async function addReverseFromXrev(
  r: AdbReader,
  outIndex: Map<string, RevEntry[]>,
  outAll: RevEntry[],
  outLinked: Set<string>,
  outLabels: Map<string, string>,
): Promise<void> {
  // 同 addReverseFrom：無 <頁> 的庫 idx=null 不再整庫早退（bookVas 從 tags 容器直取），
  // 否則改點 2（建置端發 xrev）對無頁庫上不了線。
  const idx = await anchorIndex(r);
  const tagsC = r.containers.get('tags');
  const bookVas = idx?.bookVas ?? await (async (): Promise<number[]> => {
    const i = tagsC?.names.indexOf('書') ?? -1;
    return i < 0 ? [] : await r.decodeBlockList('tags', i);
  })();
  const block = await r.readBlock('xrev', 0);
  const raw = block[0] === 0x42 && block[1] === 0x5a ? await bunzipAll(block) : block;
  const text = new TextDecoder().decode(raw);
  let first = true;
  for (const line of text.split('\n')) {
    if (!line) continue;
    let rec: unknown;
    try { rec = JSON.parse(line); } catch { continue; }
    if (!Array.isArray(rec)) continue;
    if (first) { first = false; continue; }        // ["XREV1", N]
    const [srcDb, srcPage, va, db, targetPage, quote] = rec as [string, string, number, string, string, string];
    if (!db || !targetPage || typeof va !== 'number') continue;
    outLinked.add(db);
    outLabels.set(r.header.dbname, r.header.dbcname || r.header.dbname);
    const bi = lastLEof(bookVas, va);
    const entry: RevEntry = {
      src: srcDb || r.header.dbname, db, va,
      pageId: String(srcPage ?? ''),
      bookVa: bi >= 0 ? bookVas[bi] : -1,
      cite: '', quote: '',
      tq: typeof quote === 'string' ? quote : '',
      targetPage: String(targetPage),
      entry: '',
    };
    outAll.push(entry);
    // 同 :470：建鍵必須剝 `#a-b` 窗綴，與 reverseItemsForPage 查表側一致（xrev 快速反鏈路）
    const key = revPageKey(db, entry.targetPage);
    const arr = outIndex.get(key);
    if (arr) arr.push(entry); else outIndex.set(key, [entry]);
    const pageKey = revPageWholeKey(db, entry.targetPage);
    if (pageKey !== key) {
      const parr = outIndex.get(pageKey);
      if (parr) parr.push(entry); else outIndex.set(pageKey, [entry]);
    }
  }
}

/**
 * 補一條反鏈的 `cite`／`quote`（建置端沒存）。只有要顯示這一頁的反鏈時才算；
 * 一次 docText 讀 700 字、20 行，每頁只有幾條，比建表時算全部 20,752 條便宜得多。
 */
async function fillEntryByVa(r: AdbReader, e: RevEntry): Promise<void> {
  if (e.citeTried) return;
  e.citeTried = true;
  try {
    const m = await mapperOf(r);
    const dt = await m.docText(e.va, e.va + 700, 20);
    const raw = dt.lines.join('');
    const mm = /<聯[^>]*>([\s\S]*?)<\/聯>/.exec(raw);
    if (mm) e.cite = mm[1].replace(/<[^>]*>/g, '').trim();
    const tail = mm ? raw.slice((mm.index ?? 0) + mm[0].length) : raw;
    const qm = /「([^」]{8,240})」/.exec(tail) || /「([^」]{8,240})」/.exec(raw.slice(0, mm?.index ?? 0));
    if (qm) e.quote = qm[1].replace(/<[^>]*>/g, '').trim();
  } catch { /* 取不到就算了 */ }
}

function lastLEof(arr: number[] | Int32Array, v: number): number {
  let lo = 0, hi = arr.length - 1, ans = -1;
  while (lo <= hi) { const mid = (lo + hi) >> 1; if (arr[mid] <= v) { ans = mid; lo = mid + 1; } else hi = mid - 1; }
  return ans;
}

/** 目標庫的「頁碼 → 頁 VA」表；熱圖要按 host 的自然次序排，不能每次線性搜頁碼。 */
const pageVaMaps = new Map<string, Map<string, number>>();
async function pageVaMapOf(db: string): Promise<Map<string, number>> {
  const hit = pageVaMaps.get(db);
  if (hit) return hit;
  const m = new Map<string, number>();
  const r = await readerFor(db);
  if (r) {
    const idx = await anchorIndex(r);
    if (idx) {
      for (let k = 0; k < idx.values.length; k++) {
        m.set(idx.values[k], idx.vas[(idx.pointers[k] & 0xffffff) - 1] ?? 0);
      }
    }
  }
  pageVaMaps.set(db, m);
  return m;
}

// ---------------------------------------------------------------- 顯示

interface TagCtx { title: string; no: string; juan: string }

/** VA → source block index（實作在 page-text.ts，產生器也用同一份） */

/** 從 va 往前找最近一個 <tag>…</tag> 的純文字（可跨回前幾個區塊） */
async function prevTagText(r: AdbReader, idx: AnchorIndex, va: number, tag: string, maxBlocks = 6): Promise<string> {
  const blk0 = blockOf(idx, va);
  for (let b = blk0; b >= 0 && b > blk0 - maxBlocks; b--) {
    const text = await r.sourceText(b);
    const upto = b === blk0 ? Math.max(0, va - idx.bv[b]) : text.length;
    const i = text.lastIndexOf('<' + tag, upto);
    if (i < 0) continue;
    const open = text.indexOf('>', i);
    if (open < 0) continue;
    const close = text.indexOf('</' + tag + '>', open);
    const body = close > open ? text.slice(open + 1, close) : text.slice(open + 1, open + 400);
    return body.replace(/<[^>]*>/g, '').trim();
  }
  return '';
}

/** va 往前最近的 <書>（書名）＋其後 800 字內的 No. N */
async function bookAt(r: AdbReader, idx: AnchorIndex, va: number): Promise<{ title: string; no: string }> {
  const blk0 = blockOf(idx, va);
  for (let b = blk0; b >= 0 && b > blk0 - 8; b--) {
    const text = await r.sourceText(b);
    const upto = b === blk0 ? Math.max(0, va - idx.bv[b]) : text.length;
    const i = text.lastIndexOf('<書', upto);
    if (i < 0) continue;
    const open = text.indexOf('>', i);
    const close = text.indexOf('</書>', open);
    const title = (close > open ? text.slice(open + 1, close) : '').replace(/<[^>]*>/g, '').trim();
    // 經號：taisho.adb 的 `<書 id="n99">`（2026-10-31）；舊資料也有 `<書>` 後面寫
    // 「No. 99」的，兩種都收（SAT 連結要四位數的經號）。
    const tag = text.slice(i, open + 1);
    const idNo = /\bid="n?(\d+)"(?=[\s>])/.exec(tag)?.[1] ?? '';
    let tail = text.slice(open + 1, open + 900);
    if (b + 1 < idx.bv.length && tail.length < 900) tail += await r.sourceText(b + 1);
    const m = /No\.\s*(\d+)/.exec(tail);
    return { title, no: m ? m[1] : idNo };
  }
  return { title: '', no: '' };
}

/**
 * 某個 VA 所屬的經號（2026-10-31，給 SAT 連結用）。
 * `bookAt` 是由 va 往前找 8 個 block，大部頭的經（雜阿含經）`<書>` 會在很前面，
 * 找不到就沒有 No.；這裡改用 `tags/書` 的 VA 表直接定位最近的一本書，再讀它的
 * `<書 id="n99">`（舊資料則讀後面的「No. 99」）。
 */
async function bookNoAt(r: AdbReader, idx: AnchorIndex, va: number): Promise<string> {
  const vas = idx.bookVas;
  let lo = 0, hi = vas.length - 1, at = -1;
  while (lo <= hi) { const mid = (lo + hi) >> 1; if (vas[mid] <= va) { at = mid; lo = mid + 1; } else hi = mid - 1; }
  if (at < 0) return '';
  const bva = vas[at];
  const b = blockOf(idx, bva);
  const text = await r.sourceText(b);
  const off = Math.max(0, bva - idx.bv[b]);
  const i = text.lastIndexOf('<書', off);
  if (i >= 0) {
    const open = text.indexOf('>', i);
    const tag = text.slice(i, open + 1);
    const idNo = /\bid="n?(\d+)"(?=[\s>])/.exec(tag)?.[1];
    if (idNo) return idNo;
  }
  const tail = text.slice(off, off + 900);
  const m = /No\.\s*(\d+)/.exec(tail);
  return m ? m[1] : '';
}

const labelCache = new WeakMap<AdbReader, Map<string, string[]>>();
const tagVasCache = new WeakMap<AdbReader, Map<string, number[]>>();

/** 某個標籤在 tags 容器的 VA 表（快取；太虛的 <編>/<章> 需要） */
async function tagVasOf(r: AdbReader, tag: string): Promise<number[]> {
  let m = tagVasCache.get(r);
  if (!m) { m = new Map(); tagVasCache.set(r, m); }
  const hit = m.get(tag);
  if (hit) return hit;
  const ti = r.containers.get('tags')?.names.indexOf(tag) ?? -1;
  const vas = ti < 0 ? [] : await r.decodeBlockList('tags', ti);
  m.set(tag, vas);
  return vas;
}

/** 一個 VA 所屬的書名；沒有 <書> 的庫（太虛）退到 <編>/<集>/<章>。 */
async function sourceLabelAt(r: AdbReader, idx: AnchorIndex, va: number): Promise<string> {
  const book = await cachedLabel(r, '書', idx.bookVas, va);
  if (book) return book;
  for (const tag of ['編', '集', '篇', '章', '節', '文']) {
    const vas = await tagVasOf(r, tag);
    if (!vas.length) continue;
    const name = await cachedLabel(r, tag, vas, va);
    if (name) return name;
  }
  return '';
}

/** 用 caches/<tag> 的標籤（書名、卷名）對回 tags/<tag> 的順序 */
async function cachedLabel(r: AdbReader, tag: string, vas: number[], va: number): Promise<string> {
  let m = labelCache.get(r);
  if (!m) { m = new Map(); labelCache.set(r, m); }
  let names = m.get(tag);
  if (!names) { try { names = await r.cachedStrings(tag); } catch { names = []; } m.set(tag, names); }
  if (!names.length) return '';
  let lo = 0, hi = vas.length - 1, ans = -1;
  while (lo <= hi) { const mid = (lo + hi) >> 1; if (vas[mid] <= va) { ans = mid; lo = mid + 1; } else hi = mid - 1; }
  return ans >= 0 ? (names[ans] ?? '') : '';
}

async function contextOf(r: AdbReader, idx: AnchorIndex, va: number): Promise<TagCtx> {
  const title = await cachedLabel(r, '書', idx.bookVas, va);
  const juan = await cachedLabel(r, '卷', idx.juanVas, va);
  const no = (await bookAt(r, idx, va)).no || (await bookNoAt(r, idx, va));
  return { title, no, juan };
}

/** 把目標庫的某一頁（從 anchor 起，到下一個 <頁> 為止）畫成右欄 HTML */
/** 把一行含標記的文字畫成 HTML，並把第 from..to 個漢字包進 <mark>（純比對用，這一行不再長聯結錨點） */
/** 異體字折疊：把每個字換成它那一組的代表字（比對用，不改原文） */
function foldVariants(s: string): string {
  const out: string[] = [];
  for (const ch of s) {
    const g = variantGroupOf(ch);
    out.push(g ? g[0] : ch);
  }
  return out.join('');
}
/** 依「原始字元位置」（含標點，不含標籤）塗紅；同一底本的精確引文用這個最準 */
function markRaw(s: string, from: number, to: number): string {
  let out = '', i = 0, inMark = false;
  while (i < s.length) {
    if (s[i] === '<') { const gt = s.indexOf('>', i); if (gt < 0) break; i = gt + 1; continue; }
    if (i >= from && i < to && !inMark) { out += '<mark class="xrefHit">'; inMark = true; }
    if (i >= to && inMark) { out += '</mark>'; inMark = false; }
    out += esc(s[i]);
    i++;
  }
  if (inMark) out += '</mark>';
  return out;
}

function markLine(s: string, from: number, to: number): string {
  let out = '', i = 0, n = 0, inMark = false;
  while (i < s.length) {
    if (s[i] === '<') { const gt = s.indexOf('>', i); if (gt < 0) break; i = gt + 1; continue; }
    const cp = s.codePointAt(i)!;
    const ch = String.fromCodePoint(cp);
    const width = cp > 0xffff ? 2 : 1;
    if (isHan(ch)) {
      if (n >= from && n < to && !inMark) { out += '<mark class="xrefHit">'; inMark = true; }
      if ((n >= to || n < from) && inMark) { out += '</mark>'; inMark = false; }
      n++;
    }
    out += esc(ch);
    i += width;
  }
  if (inMark) out += '</mark>';
  return out;
}

/** 最長共同子序列（允許插入／刪字），回傳匹配字數與在 b 的首尾位置 */
function lcsSpan(a: string, b: string): { count: number; bFirst: number; bLast: number } {
  const A = Array.from(a), B = Array.from(b);
  const n = A.length, m = B.length;
  if (!n || !m) return { count: 0, bFirst: 0, bLast: 0 };
  // dp[i][j] = LCS 長度（只保留兩列以省記憶體）
  const prev = new Int32Array(m + 1);
  const rows: Int32Array[] = [];
  for (let i = 1; i <= n; i++) {
    const cur = new Int32Array(m + 1);
    for (let j = 1; j <= m; j++) {
      cur[j] = A[i - 1] === B[j - 1] ? prev[j - 1] + 1 : Math.max(prev[j], cur[j - 1]);
    }
    rows.push(cur);
    prev.set(cur);
  }
  const count = prev[m];
  // 回溯找出最後一個匹配在 b 的位置，以及第一個
  let i = n, j = m, bLast = -1, bFirst = -1;
  while (i > 0 && j > 0) {
    if (A[i - 1] === B[j - 1]) { if (bLast < 0) bLast = j - 1; bFirst = j - 1; i--; j--; }
    else if (rows[i - 2]?.[j] >= rows[i - 1]?.[j - 1]) i--;
    else j--;
  }
  return { count, bFirst, bLast };
}

export async function renderForeign(db: string, va: number, anchor?: string, quote?: string, range?: string, overlay?: { x: number; y: number; w: number; h: number }[]): Promise<{ html: string; title: string }> {
  const tA = performance.now();
  const r = await readerFor(db);
  if (!r) return { html: '<p class="dim">請先把 ' + esc(db) + '.adb 開起來（同一個瀏覽器工作階段）。</p>', title: db };
  const tB = performance.now();
  const idx = await anchorIndex(r);
  if (!idx) return { html: '<p class="dim">這個庫沒有頁碼表。</p>', title: db };
  const tC = performance.now();
  const tD = performance.now();
  const maxChars = 2000;
  let blk = 0;
  for (let k = 0; k < idx.bv.length; k++) { if (idx.bv[k] <= va) blk = k; else break; }
  let blockText = await r.sourceText(blk);
  let startAt = va - idx.bv[blk];
  if (anchor) {
    // 頁碼的 VA 與實際標籤位置可能有差；往前後幾個 block 找，找到才切。
    // 同一頁 id 可能出現兩次（大正藏有這種情形），有 quote 時選「含這段引文」的那一個。
    const qh = quote ? foldVariants(Array.from(quote).filter((c) => HAN_RE.test(c)).join('')).slice(0, 40) : '';
    const pageAt = async (b: number, at: number): Promise<string> => {
      let t = (await r.sourceText(b)).slice(at);
      for (let bb = b + 1; t.indexOf('<頁 ') < 0 && bb < idx.bv.length && t.length < maxChars + 500; bb++) t += await r.sourceText(bb);
      const cut = t.indexOf('<頁 ', 1);
      if (cut > 0) t = t.slice(0, cut);
      const gt = t.indexOf('>');
      if (gt >= 0) t = t.slice(gt + 1);
      return t.length > maxChars ? t.slice(0, maxChars) : t;
    };
    let first: { b: number; at: number } | null = null;
    let chosen: { b: number; at: number } | null = null;
    for (const off of [0, -1, 1, -2, 2, -3, 3, -4, 4, -5, 5, -6, 6, -8, 8]) {
      const b = blk + off;
      if (b < 0 || b >= idx.bv.length) continue;
      const t = off === 0 ? blockText : await r.sourceText(b);
      let from = 0, k = t.indexOf('<頁 id="' + anchor + '"');
      while (k >= 0) {
        const cand = { b, at: k };
        if (!first) first = cand;
        if (qh) {
          const pt = await pageAt(b, k);
          const ph = foldVariants(Array.from(pt).filter((c) => HAN_RE.test(c)).join(''));
          if (ph.includes(qh.slice(0, 8))) { chosen = cand; break; }
        }
        from = k + 1;
        k = t.indexOf('<頁 id="' + anchor + '"', from);
      }
      if (chosen) break;
    }
    const pick = chosen ?? first;
    if (pick) {
      blockText = pick.b === blk ? blockText : await r.sourceText(pick.b);
      blk = pick.b;
      startAt = pick.at;
    }
  }
  let raw = blockText.slice(startAt);
  let baseVa = idx.bv[blk] + startAt;
  if (raw.startsWith('<頁')) {
    const gt = raw.indexOf('>');
    if (gt > 0) { raw = raw.slice(gt + 1); baseVa += gt + 1; }
  }
  for (let b = blk + 1; raw.length < maxChars && b < idx.bv.length; b++) raw += await r.sourceText(b);
  const cut = raw.indexOf('<頁 ');
  if (cut > 0) raw = raw.slice(0, cut);
  if (raw.length > maxChars) raw = raw.slice(0, maxChars);
  const tE = performance.now();

  const pageId = anchor ?? idx.values.find((v, k) => idx.vas[(idx.pointers[k] & 0xffffff) - 1] === va) ?? '';  await ensureBaked(reader && reader.containers.has('xref') ? reader : null);
  const cands: string[] = db === 'taisho' ? bakedQuotes?.get(pageId) ?? [] : [];

  // 不再用 lines.virtual 切行：它與原始字元的對應不可靠，會把 <聯> 標籤切斷。
  const rawLines: string[] = [raw];

  // 引文塗紅：有 j 就直接用 j（0 起算、end 不含），不再搜 q；沒有 j 才退回文字比對。
  let bodyHtml = '';
  let hitLen = 0;
  let via: 'j' | 'quote' | 'baked' | 'none' = 'none';
  {
    const chars: string[] = [];
    const rawAt: number[] = [];
    // 逐 code point（擴充區代理對算一個漢字），i 仍是 code unit 索引
    for (let i = 0; i < raw.length; ) {
      if (raw[i] === '<') { const gt = raw.indexOf('>', i); if (gt < 0) break; i = gt + 1; continue; }
      const cp = raw.codePointAt(i)!;
      const ch = String.fromCodePoint(cp);
      if (isHan(ch)) { chars.push(ch); rawAt.push(i); }
      i += cp > 0xffff ? 2 : 1;
    }
    const pn = foldVariants(chars.join(''));
    /** q 的漢字串（去標點、異體字折疊，最多 160 字） */
    const qnOf = (src: string): string =>
      foldVariants(Array.from(src).filter((c) => HAN_RE.test(c)).join('').slice(0, 160));
    /**
     * 引文跨頁（2026-10-31）：q 的開頭在這一頁，後面被下一個 <頁> 切掉，
     * 所以整段 q 在 pn 裡找不到。這時「這一頁的尾巴」就是 q 的開頭，
     * 直接塗到頁末（右欄只有這一頁，下一頁的部份無法在這張圖上塗）。
     */
    const cutTailOf = (src: string) => {
      const qn = qnOf(src);
      if (!qn || !pn) return null;
      for (let at = Math.max(0, pn.length - qn.length); at < pn.length; at++) {
        const tail = pn.slice(at);
        if (tail.length >= 4 && qn.startsWith(tail)) {
          return { count: tail.length, bFirst: at, bLast: pn.length - 1, qn };
        }
      }
      return null;
    };
    const matchOf = (src: string) => {
      const qn = qnOf(src);
      if (!qn || !pn) return null;
      let count = 0, bFirst = -1, bLast = -1;
      const exact = pn.indexOf(qn);
      if (exact >= 0) { count = qn.length; bFirst = exact; bLast = exact + qn.length - 1; }
      else if (qn.length >= 12) {
        const r2 = lcsSpan(qn, pn);
        count = r2.count; bFirst = r2.bFirst; bLast = r2.bLast;
        if (bLast - bFirst + 1 > qn.length * 2 + 4) count = 0;
      }
      const denom = Math.min(qn.length, 80);
      const ok = count > 0 && (count >= 12 || (count >= 6 && count >= denom * 0.5)) && bFirst >= 0;
      return ok ? { count, bFirst, bLast, qn } : null;
    };
    let hit = null as { count: number; bFirst: number; bLast: number; qn: string } | null;
    // <聯 i="…" j="12-34">：目標頁的漢字索引（0 起算、end 不含）。
    // 這是建庫時算好的座標，直接用；不要再拿 q 去全頁找一次（作者 2026-10-29）。
    if (range) {
      const mm = /^(\d+)-(\d+)$/.exec(range);
      if (mm) {
        const from = Number(mm[1]), to = Number(mm[2]);
        if (from >= 0 && to > from && to <= pn.length) {
          hit = { count: to - from, bFirst: from, bLast: to - 1, qn: '' };
          via = 'j';
        }
      }
    }
    if (!hit && quote) { hit = matchOf(quote); if (hit) via = 'quote'; }
    // 跨頁引文：整段 q 在這一頁找不到，但頁末就是 q 的開頭 → 塗到頁末
    if (!hit && quote) { hit = cutTailOf(quote); if (hit) via = 'quote'; }
    if (!hit && cands.length === 1) { hit = matchOf(cands[0]) ?? cutTailOf(cands[0]); if (hit) via = 'baked'; }
    if (!hit && quote && cands.length > 1) {
      const qn = foldVariants(Array.from(quote).filter((c) => HAN_RE.test(c)).join('')).slice(0, 40);
      let best: { count: number; bFirst: number; bLast: number; qn: string } | null = null;
      for (const c of cands) {
        const m = matchOf(c);
        if (!m) continue;
        const sim = qn ? lcsSpan(qn, m.qn) : 0;
        if (sim >= 8 && (!best || m.count > best.count)) best = m;
      }
      hit = best;
      if (hit) via = 'baked';
    }
    (globalThis as any).__xrefLast = { cands: cands.length, quoteLen: quote?.length ?? 0, hit: hit?.count ?? 0, via, j: range ?? '' };
    if (hit) { hitLen = hit.count; bodyHtml = lineHtml(raw, hit.bFirst, hit.bLast + 1); }
  }
  if (!bodyHtml) bodyHtml = rawLines.map((t) => lineHtml(t)).join('<br>');

  // 這一段的經名／經號／卷
  const ctx = await contextOf(r, idx, baseVa);
  const meta: string[] = [];
  if (ctx.no) meta.push('No. ' + ctx.no);
  if (ctx.title) meta.push(ctx.title);
  if (ctx.juan) {
    const j = ctx.title && ctx.juan.includes(ctx.title) ? ctx.juan.split(ctx.title).filter(Boolean).pop() ?? '' : ctx.juan;
    if (j.trim()) meta.push(j.trim());
  }
  // 分頁標籤已經是「大正9p18c」，標題就不再重複「大正新脩大藏經」（作者 2026-10-31，省空間）
  const head = '<div class="docHead">'
    + (meta.length ? '<span class="docHeadMeta">' + esc(meta.join(' · ')) + '</span> ' : '')
    + '<span class="docHeadMeta">' + esc(pageId) + '</span></div>';

  // 逆鏈結：這一頁被哪些庫／書連過
  await ensureReverse();
  const rev = await revBarHtml(db, pageId);

  // 右欄如果是大正藏：附上「→SAT」「→圖版」的網址（2026-10-31）
  let satUrl = '';
  let plateUrl = '';
  if (db === 'taisho') {
    const pm = /^(\d+)p(\d+)([a-c])/.exec(pageId);
    if (pm) {
      const vol = Number(pm[1]), pageN = Number(pm[2]);
      plateUrl = taishoPlateUrl(vol, pageN, 'abc'.indexOf(pm[3]));
      if (ctx.no) {
        const no = String(ctx.no).replace(/[^0-9]/g, '').padStart(4, '0');
        satUrl = 'https://21dzk.l.u-tokyo.ac.jp/SAT2018/satdb2018pre.php?ob=1&mode2=2&mode=detail&nonum=&kaeri=&useid='
          + no + '_.' + String(vol).padStart(2, '0') + '.' + String(pageN).padStart(4, '0') + pm[3] + '01';
      }
    }
  }
  // 掃描／圖庫（作 2026-11-19，改用錨點直查 resources、不再靠 raw 切片）：目標庫有 resources
  // 容器、且錨點 id 直接對應到一個圖檔資源（檔名＝錨點＋副檔名）時，右欄顯示該頁掃描圖。
  // 不用 renderForeign 的 raw：掃描庫分塊的位元組座標與解碼字元偏移不一致，raw 會只剩回連
  // 標籤「文字」、抓不到 <圖>（實測 01d0579）。文字庫錨點（如 51p185b）對不上 resources 檔名，
  // 故不受影響、引文行為不變。圖點一下走 #imgView（見 doc-pane bindInlineImageZoom）。
  if (r.containers.has('resources') && anchor) {
    const base = anchor.split('#')[0]!;
    const resC = r.containers.get('resources')!;
    const ridx = new Map<string, number>();
    for (let i = 0; i < (resC.count ?? 0); i++) ridx.set(resC.names[i], i);
    let imgs = '';
    for (const ext of ['png', 'jpg', 'jpeg', 'gif', 'svg', 'webp']) {
      const name = `${base}.${ext}`;
      const ri = ridx.get(name);
      if (ri === undefined) continue;
      const { bytes } = await r.resourceBytes(ri);
      const type = ext === 'jpg' || ext === 'jpeg' ? 'image/jpeg'
        : ext === 'gif' ? 'image/gif'
        : ext === 'svg' ? 'image/svg+xml'
        : ext === 'webp' ? 'image/webp' : 'image/png';
      const url = URL.createObjectURL(new Blob([bytes.slice().buffer as ArrayBuffer], { type }));
      const imgHtml = `<img class="inlineImg figureImg scanPlate" data-scandb="${esc(db)}" data-scananchor="${esc(anchor)}" style="max-width:100%;height:auto" src="${url}" alt="${esc(name)}" title="${esc(name)}">`;
      if (overlay && overlay.length) {
        const rects = overlay.map((r) => `<span class="scanRect" style="left:${(r.x * 100).toFixed(3)}%;top:${(r.y * 100).toFixed(3)}%;width:${(r.w * 100).toFixed(3)}%;height:${(r.h * 100).toFixed(3)}%"></span>`).join('');
        imgs += `<span class="scanPlateWrap">${imgHtml}<span class="scanOverlay">${rects}</span></span>`;
      } else {
        imgs += imgHtml;
      }
      break;
    }
    if (imgs) bodyHtml = imgs;
  }
  const html = head + rev + '<div class="docBody reflow"><p class="docPara">' + bodyHtml + '</p></div>';
  const tEnd = performance.now();
  // 診斷（作者 2026-10-29）：第一次點聯慢在哪一段。probe 用 globalThis.__xrefPerf 讀。
  (globalThis as any).__xrefPerf = {
    reader: Math.round(tB - tA), index: Math.round(tC - tB), reverse: Math.round(tD - tC),
    page: Math.round(tE - tD), paint: Math.round(tEnd - tE), total: Math.round(tEnd - tA),
    via: (globalThis as any).__xrefLast?.via ?? 'none', j: range ?? '',
  };
  return { html, title: db + ' ' + pageId, sat: satUrl, plate: plateUrl };
}

/**
 * 按鈕上的書名：corpus 的短名（「般若經講記」→「般若」）。
 * CBETA 的書名寫「華雨集（二）」，corpus 寫「華雨集第二冊」，去掉「第、冊、括號」再比一次。
 */
function shortTitle(name: string): string {
  const hit = SHORT_TITLES[name];
  if (hit) return hit;
  const k = name.replace(/[\s第冊（）()]/g, '');
  for (const full of Object.keys(SHORT_TITLES)) {
    if (full.replace(/[\s第冊（）()]/g, '') === k) return SHORT_TITLES[full];
  }
  return name;
}

/** 反鏈按鈕上要顯示的東西（書名短名＋頁碼＋大正原文 tq，給中間本文定位用） */
export interface RevItem {
  src: string; va: number; pageId: string;
  /** 來源若是詞典，顯示該聯所屬詞條；空字串表示退回頁碼 */
  entry: string;
  label: string; book: string; page: string;
  full: string; tq: string; cite: string; quote: string;
  /** 同一來源頁對這一頁的引用次數（跨行引文只算一筆） */
  count: number;
  /** 來源庫的自然次序（VA）：按「來源序」排用 */
  srcVa: number;
  /** 目標庫的自然次序（VA）：按「目標序」排用（同一頁時都相同） */
  hostVa: number;
  hostPage: string;
}

export type RevSort = 'freq' | 'src' | 'host';

/** 三種排序：引用頻次、來源庫自然次序、目標庫自然次序。 */
export function sortRevItems(items: RevItem[], mode: RevSort): RevItem[] {
  const out = items.slice();
  if (mode === 'src') {
    out.sort((a, b) => a.src.localeCompare(b.src) || a.srcVa - b.srcVa || b.count - a.count);
  } else if (mode === 'host') {
    out.sort((a, b) => a.hostVa - b.hostVa || a.src.localeCompare(b.src) || a.srcVa - b.srcVa);
  } else {
    out.sort((a, b) => b.count - a.count || a.src.localeCompare(b.src) || a.srcVa - b.srcVa);
  }
  return out;
}

/**
 * 這一頁的反鏈清單（去重、算好短名、算引用次數）。中間本文拿它逐條比對經文，
 * 把按鈕嵌到引用處；右欄的跨庫頁面則整排畫在標題下。
 */
export async function reverseItemsForPage(db: string, pageId: string, mode: RevSort = 'freq'): Promise<RevItem[]> {
  if (!revIndex.size || !pageId) return [];
  // 先看這一欄；整頁（a/b/c 三欄）如果還有別的欄被引用，就一併列出（作者 2026-10-28）
  // 鍵走 revPageKey／revPageWholeKey（剝 `#a-b` 窗綴），與索引建鍵側對稱——否則 ybh 帶窗鏈查不中。
  const colEntries = revIndex.get(revPageKey(db, pageId)) ?? [];
  const pageEntries = revIndex.get(revPageWholeKey(db, pageId)) ?? [];
  const entries = pageEntries.length > colEntries.length ? pageEntries : colEntries;
  if (!entries.length) return [];
  const uniq = new Map<string, RevEntry>();
  for (const e of entries) uniq.set(e.src + ':' + e.pageId + ':' + e.va, e);
  // 目標頁的 VA（給「目標序」用；同一頁的所有按鈕都一樣，但語義要對）
  let hostVa = 0;
  const hostR = await readerFor(db);
  if (hostR) hostVa = (await anchorVa(hostR, pageId)) ?? 0;

  // 先按「來源庫＋來源頁」分組：同一頁引用好幾次 → count；跨行引文的同一個 q 只算一筆。
  interface Group { e: RevEntry; count: number; firstVa: number; tqs: Set<string> }
  const groups = new Map<string, Group>();
  for (const e of uniq.values()) {
    // xrev 建置時沒存詞條：真的要看這一頁才補（同 cite／quote 的延遲策略）。
    if (!e.entry) {
      const srcR = await readerFor(e.src);
      if (srcR) e.entry = await entryLabelAt(srcR, e.va);
    }
    // 有詞條就按詞條分組：同一頁可能有多個詞條各自引用同一頁，按頁分組會把
    // 不同詞條併成一條、只顯示其中一個（2026-11-15）。
    const gk = e.src + '\u0000' + (e.entry ? 'entry:' + e.entry : 'page:' + e.pageId);
    let g = groups.get(gk);
    if (!g) { g = { e, count: 0, firstVa: e.va, tqs: new Set() }; groups.set(gk, g); }
    if (e.va < g.firstVa) { g.e = e; g.firstVa = e.va; }
    const ck = e.tq || e.quote || 'va:' + e.va;
    if (!g.tqs.has(ck)) { g.tqs.add(ck); g.count++; }
  }

  const temp: RevItem[] = [];
  const nameCache = new Map<string, { srcR: AdbReader | null; srcIdx: AnchorIndex | null }>();
  for (const g of groups.values()) {
    const e = g.e;
    // xrev 建置時沒存 cite／quote：這一頁真的要顯示時才補（2026-10-31）
    if (!e.cite && !e.citeTried) {
      const srcR0 = await readerFor(e.src);
      if (srcR0) await fillEntryByVa(srcR0, e);
    }
    let cached = nameCache.get(e.src);
    if (!cached) {
      const srcR = await readerFor(e.src);
      cached = { srcR, srcIdx: srcR ? await anchorIndex(srcR) : null };
      nameCache.set(e.src, cached);
    }
    // 沒有 <書> 的庫（例如太虛全書用 <集>/<編>/<文>）先退到 <編>/<章>，再退中文庫名。
    const name = (cached.srcR && cached.srcIdx ? await sourceLabelAt(cached.srcR, cached.srcIdx, e.va) : '')
      || (cached.srcR ? cached.srcR.header.dbcname : '') || e.src;
    const page = shortPage(e.pageId);
    temp.push({
      src: e.src, va: e.va, pageId: e.pageId, entry: e.entry, label: '', book: shortTitle(name), page,
      full: name, tq: e.tq, cite: e.cite, quote: e.quote,
      count: g.count, srcVa: g.firstVa, hostVa, hostPage: pageId,
    });
  }

  const out = sortRevItems(temp, mode);
  // 同一本書的連續幾條只寫詞條（沒有詞條才寫頁碼），讓按鈕群短一些。
  let lastBook = '';
  for (const it of out) {
    const bkey = it.src + '|' + it.book;
    const shown = it.entry || it.page;
    it.label = bkey === lastBook ? shown : it.book + ' ' + shown;
    lastBook = bkey;
  }
  return out;
}

/** 按鈕上的頁碼：去掉冊號前綴與前導 0（`11p0035a` → `35a`、`2p206a` → `206a`） */
function shortPage(id: string): string {
  return id.replace(/^\d+p/, '').replace(/^0+(?=\d)/, '');
}

/** 一顆反鏈按鈕（按鈕上文字很短，完整書名與頁碼放 title／data） */
export function revButtonHtml(it: RevItem, hidden = false): string {
  const badge = it.count > 1 ? '<span class="xrefRevN">×' + it.count + '</span>' : '';
  const shown = it.entry || it.pageId;
  const where = it.entry ? it.entry + '（頁 ' + it.pageId + '）' : it.pageId;
  const title = '《' + it.full + '》 ' + where + (it.count > 1 ? ' · ' + it.count + ' 次' : '');
  return '<button class="mini xrefRev' + (hidden ? ' is-hidden' : '') + '" type="button" title="' + esc(title) + '" data-rrev="' + esc(it.src + '|' + it.va) + '" data-rrev-label="' + esc(it.full + ' ' + shown) + '" data-rpage="' + esc(it.pageId) + '" data-rentry="' + esc(it.entry) + '" data-rcite="' + esc(it.cite) + '" data-rquote="' + esc(it.quote) + '"'
    + ' data-rbook="' + esc(it.book) + '" data-rp="' + esc(it.page) + '"'
    + ' data-count="' + it.count + '" data-srcva="' + it.srcVa + '" data-hostva="' + it.hostVa + '"'
    + '><span class="revLabel">' + esc(it.label) + '</span>' + badge + '</button>';
}

/**
 * 換行處補回書名（作者 2026-10-28）：同一本書的按鈕只寫頁碼，但一排排到折行時，
 * 新的一行開頭若只剩「69a」，讀者就得回頭找是哪一本。這裡按實際版面（offsetTop）
 * 把每一行第一顆補上書名。
 */
export function relabelRevRows(): void {
  document.querySelectorAll<HTMLElement>('.xrefRevBar, .xrefRevInline').forEach((box) => {
    let lastTop = Number.NaN;
    box.querySelectorAll<HTMLElement>('.xrefRev:not(.is-hidden)').forEach((btn) => {
      const top = btn.offsetTop;
      if (top !== lastTop) {
        const book = btn.dataset.rbook;
        const page = btn.dataset.rp;
        const entry = btn.dataset.rentry;
        if (book && (page || entry)) {
          const want = book + ' ' + (entry || page);
          const label = btn.querySelector<HTMLElement>('.revLabel');
          if (label && label.textContent !== want) label.textContent = want;
        }
        lastTop = top;
      }
    });
  });
}

/** 一次顯示幾顆；超過就分批，按「＋N」再放一批（作者 2026-10-28） */
const REV_BATCH = 10;
/**
 * R7（ybh batch-reply F）：單頁欄反鏈 >REV_INLINE_ALL 條時，一排不再逐批「＋N」，
 * 只列前 REV_INLINE_TOP 顆＋一顆「顯示全部 N 條」直接開右欄完整清單抽屜。
 * ≤REV_INLINE_ALL 條沿用上面 REV_BATCH 的分批；引紋熱圖與抽屜分頁不受影響。
 */
const REV_INLINE_ALL = 40;
const REV_INLINE_TOP = 20;

/** 一整組回連結按鈕（含分批的「＋N」） */
export function revButtonsHtml(items: RevItem[]): string {
  const btns = items.map((it, i) => revButtonHtml(it, i >= REV_BATCH)).join('');
  const rest = items.length - REV_BATCH;
  const more = rest > 0
    ? '<button class="mini xrefMore" type="button" data-revmore="' + rest + '" title="再顯示 ' + Math.min(rest, REV_BATCH) + ' 條">＋' + rest + '</button>'
    : '';
  return btns + more;
}

/**
 * 「反鏈那一排」的 chips（R7）：量大（>40 條）時只列前 20 顆＋「顯示全部 N 條」開抽屜；
 * 否則沿用 `revButtonsHtml` 的逐批「＋N」。按鈕本身不帶 db/頁欄，委派由父 `.xrefRevBar`
 * 提供 `data-revhost`/`data-revpage`（见 initXref 的 `[data-revall]` 分支）。
 */
export function revChipsHtml(items: RevItem[]): string {
  if (items.length <= REV_INLINE_ALL) return revButtonsHtml(items);
  const btns = items.slice(0, REV_INLINE_TOP).map((it) => revButtonHtml(it)).join('');
  const more = '<button class="mini revShowAll" type="button" data-revall="' + items.length
    + '" title="查看全部 ' + items.length + ' 條（含同書多次引用）">顯示全部 ' + items.length + ' 條</button>';
  return btns + more;
}

/**
 * 「反鏈」那一排（作者 2026-10-28；2026-10-28 改成可排序＋帶次數）：
 * 右欄的跨庫頁面用。按鈕上的書名用 corpus 的短名（「般若經講記」→「般若」）。
 */
async function revBarHtml(db: string, pageId: string): Promise<string> {
  const items = await reverseItemsForPage(db, pageId, 'freq');
  (globalThis as any).__revBar = { db, pageId, count: items.length, srcs: [...new Set(items.map((i) => i.src))] };
  if (!items.length) return '';
  const srcList = [...new Set(items.map((e) => e.src))];
  const srcs = esc(srcList.map((s) => srcLabels.get(s) ?? s).join('、'));
  const tr = await readerFor(db);
  const hostName = esc(tr?.header.dbcname || db);
  const total = items.reduce((n, it) => n + it.count, 0);
  const singleSrc = srcList.length === 1 ? srcList[0] : '';
  return '<div class="xrefRevBar" data-revhost="' + esc(db) + '" data-revpage="' + esc(pageId) + '" data-revlistname="' + hostName + '">'
    + '<div class="revTop">'
    + '<span class="revTitle">反鏈 <b>' + total + '</b></span>'
    + '<span class="dim revFrom" title="' + srcs + ' → ' + hostName + '">' + srcs + ' → ' + hostName + '</span>'
    + '<span class="revSortSeg" role="group" aria-label="反鏈排序">'
    + '<button type="button" data-revsort="freq" class="active" title="引用次數多的在前">頻次</button>'
    + '<button type="button" data-revsort="src" title="按來源庫的閱讀次序">來源序</button>'
    + '<button type="button" data-revsort="host" title="按目標庫的閱讀次序">目標序</button>'
    + '</span>'
    + '<button type="button" class="mini revHeatBtn" data-revheat="' + esc(db) + '"'
    + (singleSrc ? ' data-revsrc="' + esc(singleSrc) + '"' : '') + ' title="引用分布熱圖">分布</button>'
    + '<button type="button" class="mini revListBtn" data-revlisthost="' + esc(db) + '" data-revlistpage="' + esc(pageId) + '" data-revlistname="' + hostName + '" title="完整反鏈清單">清單</button>'
    + '</div>'
    + '<div class="revChips">' + revChipsHtml(items) + '</div></div>';
}

/** 本文中間那一頁的頁 id（給中間的「回連結」用） */
export async function pageIdAtVa(va: number): Promise<string> {
  if (!reader) return '';
  const idx = await anchorIndex(reader);
  if (!idx) return '';
  let lo = 0, hi = idx.vas.length - 1, k = -1;
  while (lo <= hi) { const m = (lo + hi) >> 1; if (idx.vas[m] <= va) { k = m; lo = m + 1; } else hi = m - 1; }
  return k >= 0 ? idx.values[k] : '';
}

/** 中間那一頁的回連結列（doc-pane 畫完頁面後呼叫；沒有就回空字串） */
export async function reverseBarForPage(pageId: string): Promise<string> {
  if (!reader || !pageId) return '';
  await ensureReverse();
  return revBarHtml(reader.header.dbname, pageId);
}

/**
 * 右欄跨庫頁的反鏈 bar（2026-10-31）。
 * 原本在 renderForeign 裡 await ensureReverse()，但那個表要掃 ys（約 1.7 秒），
 * 會讓經文等它；現在 text-pane 先畫經文，這一支在背景補上。
 */
export async function revBarForDbPage(db: string, pageId: string): Promise<string> {
  if (!db || !pageId) return '';
  await ensureReverse();
  return revBarHtml(db, pageId);
}

/** 中間本文用的版本：回傳這一頁的反鏈清單（由 doc-pane 逐條嵌進經文） */
export async function reverseItemsOf(pageId: string): Promise<RevItem[]> {
  if (!reader || !pageId) return [];
  // 反鏈表還沒建好就先不畫（開庫後在閒置時建；建好會發 accelon26:reverse 重畫，2026-10-31）
  await ensureReverse();
  return reverseItemsForPage(reader.header.dbname, pageId);
}

// ---------------------------------------------------------------- 引用分布（熱圖）

export interface RevHeatAxis { label: string; total: number; key: number }
export type HeatGrain = 'volume' | 'sutra' | 'juan';
export interface RevHeatData {
  hostDb: string; hostName: string; srcDb: string; srcName: string;
  grain: HeatGrain;
  rowTag: string; colTag: string;
  rows: RevHeatAxis[]; cols: RevHeatAxis[];
  cells: number[][];
  rowVas: number[]; colVas: number[];
  total: number; hostPages: number; srcPages: number;
  topRows: RevHeatAxis[]; topCols: RevHeatAxis[];
  sources: { db: string; name: string; total: number }[];
}

/** 目前開啟的來源庫中，有哪些對 hostDb 有 <聯>（給熱圖的來源選單） */
export async function reverseHeatSources(hostDb: string): Promise<{ db: string; name: string; total: number }[]> {
  await ensureReverse();
  const m = new Map<string, { db: string; name: string; total: number }>();
  for (const e of allEntries) {
    if (e.db !== hostDb) continue;
    const hit = m.get(e.src) ?? { db: e.src, name: srcLabels.get(e.src) ?? e.src, total: 0 };
    hit.total++;
    m.set(e.src, hit);
  }
  return [...m.values()].sort((a, b) => b.total - a.total);
}

/** 有 <聯> 指向的目標庫（給「引紋」頁籤的 host 選單） */
export async function reverseHosts(): Promise<{ db: string; name: string; total: number }[]> {
  await ensureReverse();
  const m = new Map<string, { db: string; name: string; total: number }>();
  for (const e of allEntries) {
    const hit = m.get(e.db) ?? { db: e.db, name: e.db, total: 0 };
    hit.total++;
    m.set(e.db, hit);
  }
  const out: { db: string; name: string; total: number }[] = [];
  for (const v of m.values()) {
    const r = await readerFor(v.db);
    if (!r) continue;
    v.name = r.header.dbcname || v.db;
    out.push(v);
  }
  return out.sort((a, b) => b.total - a.total);
}

/**
 * 引用分布：host 的「部（冊）／經（書）／卷」× 來源庫的「書」。
 *
 * 列的次序＝host 的自然次序（冊 1→85、書的 VA、卷的 VA），欄的次序＝來源庫的
 * 自然次序（書的 VA）；格子是 <聯> 的數量。這正是「作者思想指紋」要看的分佈。
 */
export async function reverseHeat(hostDb: string, srcDb?: string, grain: HeatGrain = 'volume'): Promise<RevHeatData | null> {
  await ensureReverse();
  const all = allEntries.filter((e) => e.db === hostDb);
  if (!all.length) return null;
  const sources = await reverseHeatSources(hostDb);
  const useSrc = srcDb && sources.some((s) => s.db === srcDb) ? srcDb : sources[0]?.db;
  if (!useSrc) return null;
  const entries = all.filter((e) => e.src === useSrc);
  if (!entries.length) return null;

  const hostR = await readerFor(hostDb);
  const srcR = await readerFor(useSrc);
  if (!hostR || !srcR) return null;
  const hostIdx = await anchorIndex(hostR);
  const srcIdx = await anchorIndex(srcR);
  if (!hostIdx || !srcIdx) return null;

  // 部＝<冊>（大正 85 冊）；經＝<書>；卷＝<卷>。沒有冊就退回書。
  let rowTag = '書';
  let rowVas = hostIdx.bookVas;
  if (grain === 'volume' && hostIdx.volVas.length) { rowTag = '冊'; rowVas = hostIdx.volVas; }
  else if (grain === 'juan' && hostIdx.juanVas.length) { rowTag = '卷'; rowVas = hostIdx.juanVas; }
  const colTag0 = '書';
  let colTag = colTag0;
  let colVas = srcIdx.bookVas;
  if (!colVas.length) {
    // 太虛全書沒有 <書>（用 <集>/<編>/<文>）；挑第一個「夠細」的層級當來源欄。
    let fallbackTag = '';
    let fallbackVas: number[] = [];
    for (const t of ['集', '編', '篇', '章', '節', '文', '類']) {
      const ti = srcIdx.tags.indexOf(t);
      if (ti < 0) continue;
      const vas = await srcR.decodeBlockList('tags', ti);
      if (!vas.length) continue;
      if (!fallbackTag) { fallbackTag = t; fallbackVas = vas; }
      if (vas.length >= 4) { colTag = t; colVas = vas; break; }
    }
    if (!colVas.length && fallbackTag) { colTag = fallbackTag; colVas = fallbackVas; }
  }
  const rowNames = await hostR.cachedStrings(rowTag).catch(() => [] as string[]);
  const colNames = await srcR.cachedStrings(colTag).catch(() => [] as string[]);
  const bookNames = rowTag === '卷' ? await hostR.cachedStrings('書').catch(() => [] as string[]) : [];
  const pageVa = await pageVaMapOf(hostDb);
  const rowCount = new Map<number, number>();
  const colCount = new Map<number, number>();
  const cellMap = new Map<string, number>();
  const hostPages = new Set<string>();
  const srcPages = new Set<string>();
  for (const e of entries) {
    const tva = pageVa.get(e.targetPage);
    if (tva == null) continue;
    const ri = lastLEof(rowVas, tva);
    const ci = lastLEof(colVas, e.va);
    if (ri < 0 || ci < 0) continue;
    rowCount.set(ri, (rowCount.get(ri) ?? 0) + 1);
    colCount.set(ci, (colCount.get(ci) ?? 0) + 1);
    const key = ri + ',' + ci;
    cellMap.set(key, (cellMap.get(key) ?? 0) + 1);
    hostPages.add(e.targetPage);
    srcPages.add(e.src + ':' + e.pageId);
  }
  const rowLabel = (v: number): string => {
    const name = rowNames[v] || '';
    if (rowTag === '冊') return name ? '第' + (v + 1) + '冊 ' + name : '第' + (v + 1) + '冊';
    if (rowTag === '卷') {
      const bi = lastLEof(hostIdx.bookVas, rowVas[v]);
      const book = bi >= 0 ? (bookNames[bi] || '') : '';
      const jn = name || '卷' + (v + 1);
      // 大正藏的 <卷> 快取常已含書名（佛說長阿含經卷第一），不要重複加。
      return book && !jn.includes(book) ? book + ' ' + jn : jn;
    }
    return name || String(v + 1);
  };
  const rowIdx = [...rowCount.keys()].sort((a, b) => a - b);
  const colIdx = [...colCount.keys()].sort((a, b) => a - b);
  const rowPos = new Map(rowIdx.map((v, i) => [v, i]));
  const colPos = new Map(colIdx.map((v, i) => [v, i]));
  const rows: RevHeatAxis[] = rowIdx.map((v) => ({
    key: v,
    label: rowLabel(v),
    total: rowCount.get(v) ?? 0,
  }));
  const cols: RevHeatAxis[] = colIdx.map((v) => ({
    key: v,
    label: shortTitle(colNames[v] || srcR.header.dbcname || String(v + 1)),
    total: colCount.get(v) ?? 0,
  }));
  const cells: number[][] = rows.map(() => new Array(cols.length).fill(0));
  for (const [key, n] of cellMap) {
    const [r, c] = key.split(',').map(Number);
    const rp = rowPos.get(r), cp = colPos.get(c);
    if (rp != null && cp != null) cells[rp][cp] = n;
  }
  const topRows = rows.slice().sort((a, b) => b.total - a.total).slice(0, 8);
  const topCols = cols.slice().sort((a, b) => b.total - a.total).slice(0, 8);
  return {
    hostDb, hostName: hostR.header.dbcname || hostDb,
    srcDb: useSrc, srcName: srcR.header.dbcname || useSrc,
    grain,
    rowTag, colTag, rows, cols, cells,
    rowVas, colVas,
    total: entries.length, hostPages: hostPages.size, srcPages: srcPages.size,
    topRows, topCols, sources,
  };
}

function shortHeatLabel(s: string, n = 10): string {
  const t = s.replace(/[（(].*$/, '').trim();
  return t.length > n ? t.slice(0, n) + '…' : t;
}

/** 點熱圖一格 → 這一格（某個目標範圍 × 某部來源書）的所有反鏈。 */
export async function reverseHeatCellItems(data: RevHeatData, ri: number, ci: number): Promise<RevItem[]> {
  return reverseHeatRangeItems(data, ri, ri + 1, ci, ci + 1);
}

/** 點縮圖的合併格 → 該範圍（列 r0..r1-1、欄 c0..c1-1）內的所有反鏈。 */
export async function reverseHeatRangeItems(data: RevHeatData, r0: number, r1: number, c0: number, c1: number): Promise<RevItem[]> {
  const rowKey0 = data.rows[r0]?.key;
  const rowKey1 = data.rows[Math.max(r0, r1 - 1)]?.key;
  const colKey0 = data.cols[c0]?.key;
  const colKey1 = data.cols[Math.max(c0, c1 - 1)]?.key;
  if (rowKey0 == null || rowKey1 == null || colKey0 == null || colKey1 == null) return [];
  const hostR = await readerFor(data.hostDb);
  const srcR = await readerFor(data.srcDb);
  if (!hostR || !srcR) return [];
  const srcIdx = await anchorIndex(srcR);
  if (!srcIdx) return [];
  const pageVa = await pageVaMapOf(data.hostDb);
  const groups = new Map<string, { e: RevEntry; count: number; tqs: Set<string>; firstVa: number; hostVa: number }>();
  for (const e of allEntries) {
    if (e.db !== data.hostDb || e.src !== data.srcDb) continue;
    const tva = pageVa.get(e.targetPage);
    if (tva == null) continue;
    const ri = lastLEof(data.rowVas, tva);
    const ci = lastLEof(data.colVas, e.va);
    if (ri < rowKey0 || ri > rowKey1 || ci < colKey0 || ci > colKey1) continue;
    const k = e.src + '\u0000' + e.pageId;
    let g = groups.get(k);
    if (!g) { g = { e, count: 0, tqs: new Set(), firstVa: e.va, hostVa: data.rowVas[rowKey0] }; groups.set(k, g); }
    if (e.va < g.firstVa) { g.e = e; g.firstVa = e.va; }
    const ck = e.tq || e.quote || 'va:' + e.va;
    if (!g.tqs.has(ck)) { g.tqs.add(ck); g.count++; }
  }
  const out: RevItem[] = [];
  for (const g of groups.values()) {
    const e = g.e;
    const name = (await sourceLabelAt(srcR, srcIdx, e.va)) || srcR.header.dbcname || e.src;
    out.push({
      src: e.src, va: e.va, pageId: e.pageId, label: '', book: shortTitle(name), page: shortPage(e.pageId),
      full: name, tq: e.tq, cite: e.cite, quote: e.quote,
      count: g.count, srcVa: g.firstVa, hostVa: g.hostVa, hostPage: e.targetPage,
    });
  }
  const sorted = sortRevItems(out, 'freq');
  let last = '';
  for (const it of sorted) {
    const bk = it.src + '|' + it.book;
    it.label = bk === last ? it.page : it.book + ' ' + it.page;
    last = bk;
  }
  return sorted;
}

/** 畫熱圖（右欄「分布」按鈕）。用 fixed overlay，不开新分頁，避免打斷閱讀位置。 */
export async function openRevHeat(hostDb: string, srcDb?: string): Promise<void> {
  const box = document.getElementById('revHeat') as HTMLElement | null;
  const body = document.getElementById('revHeatBody') as HTMLElement | null;
  if (!box || !body) return;
  body.innerHTML = '<p class="dim">計算中…</p>';
  box.hidden = false;
  const data = await reverseHeat(hostDb, srcDb);
  if (!data) { body.innerHTML = '<p class="dim">這個庫目前沒有可用的 <聯> 反鏈。</p>'; return; }
  const title = document.getElementById('revHeatTitle');
  const sub = document.getElementById('revHeatSub');
  const sel = document.getElementById('revHeatSrc') as HTMLSelectElement | null;
  if (title) title.textContent = '引用分布：' + data.srcName + ' → ' + data.hostName;
  if (sub) sub.textContent = '共 ' + data.total.toLocaleString() + ' 條 · 來源頁 ' + data.srcPages.toLocaleString() + ' · 目標頁 ' + data.hostPages.toLocaleString();
  if (sel) {
    sel.innerHTML = data.sources.map((s) => '<option value="' + esc(s.db) + '"' + (s.db === data.srcDb ? ' selected' : '') + '>' + esc(s.name) + '（' + s.total.toLocaleString() + '）</option>').join('');
    sel.hidden = data.sources.length < 2;
    sel.onchange = () => { void openRevHeat(hostDb, sel.value); };
  }
  const max = Math.max(1, ...data.cells.flat());
  const cellColor = (n: number): string => {
    if (!n) return '';
    const a = 0.10 + 0.90 * Math.sqrt(n / max);
    return 'background:rgba(198,84,54,' + a.toFixed(3) + ');color:' + (a > 0.55 ? '#fff' : 'var(--fg)');
  };
  const colW = 30, rowW = 150;
  let grid = '<div class="revHeatGrid" style="grid-template-columns:' + rowW + 'px repeat(' + data.cols.length + ',' + colW + 'px) 56px">';
  grid += '<div class="hgCorner">' + esc(data.rowTag) + ' ＼ ' + esc(data.colTag) + '</div>';
  for (const c of data.cols) {
    grid += '<div class="hgCol" title="' + esc(c.label) + '（' + c.total + ' 條）">' + esc(shortHeatLabel(c.label, 4)) + '</div>';
  }
  grid += '<div class="hgCorner hgCornerTot"></div>';
  data.rows.forEach((r, ri) => {
    grid += '<div class="hgRow" title="' + esc(r.label) + '">' + esc(shortHeatLabel(r.label, 10)) + '</div>';
    data.cells[ri].forEach((n, ci) => {
      grid += n
        ? '<div class="hgCell" style="' + cellColor(n) + '" title="' + esc(r.label) + ' × ' + esc(data.cols[ci].label) + '：' + n + ' 條">' + n + '</div>'
        : '<div class="hgCell"></div>';
    });
    grid += '<div class="hgTot">' + r.total + '</div>';
  });
  grid += '</div>';
  const topList = (xs: RevHeatAxis[]): string => '<ol>' + xs.map((x) => '<li><span>' + esc(x.label) + '</span><b>' + x.total + '</b></li>').join('') + '</ol>';
  body.innerHTML = '<div class="revHeatMain"><div class="revHeatWrap">' + grid + '</div>'
    + '<div class="revHeatTops"><div><h4>引用最多的目標</h4>' + topList(data.topRows) + '</div>'
    + '<div><h4>引用最多的來源</h4>' + topList(data.topCols) + '</div></div></div>'
    + '<p class="dim revHeatNote">列＝' + esc(data.hostName) + '的自然次序；欄＝' + esc(data.srcName) + '的自然次序。格內數字是 <聯> 條數，顏色越深代表引用越集中；右側是總量最高的目標／來源。</p>';
}

/**
 * 少了目標庫時的引導（作者 2026-10-29）：讀者只下載了 ys.adb，點到 <聯> 才發現
 * 沒有 taisho.adb。桌面版直接打開「取得更多 ADB」（從官網下載，不用開瀏覽器）；
 * 網頁版開官網的研究用資料庫頁，下載後用 📁 選取即可。
 */
function guideMissingDb(db: string): void {
  const work = resolveWork(db);
  const edition = work?.editions.find((e) => e.status !== 'wip') ?? work?.editions[0];
  const book = bookById(edition?.adb ?? db);
  const name = book?.adb ?? db + '.adb';
  const title = work?.title ?? book?.title ?? db;
  if (book?.status === 'wip') {
    setStatus(`《${title}》（${name}）施工中，尚未提供下載`, 'warn');
    return;
  }
  if (hostState().available) {
    setStatus(`《${title}》（${name}）還沒安裝：已打開「取得更多 ADB」，下載後重新點一次連結`, 'warn');
    openAdbStore();
    return;
  }
  setStatus(`《${title}》（${name}）還沒安裝：已開官網資料庫頁，下載後用 📁 選取`, 'warn');
  const id = book?.id ?? db;
  window.open(`https://shutonggui.cn/accelon26/adb/${encodeURIComponent(id)}.html`, '_blank', 'noopener');
}

async function handleXref(value: string, fromRight: boolean, newTab: boolean, quote?: string, j?: string): Promise<void> {
  const h0 = performance.now();
  const q = value.indexOf('?');
  const db = q >= 0 ? value.slice(0, q) : '';
  const anchor = q >= 0 ? value.slice(q + 1) : value;
  if (!db || !anchor) return;
  ensureRightPane();
  const main = reader;
  const mainName = main?.header.dbname ?? '';
  const target = await readerFor(db);
  const h1 = performance.now();
  if (!target) { guideMissingDb(db); return; }
  const va = await anchorVa(target, anchor);
  const h2 = performance.now();
  (globalThis as any).__xrefClick = { reader: Math.round(h1 - h0), anchorVa: Math.round(h2 - h1), db };
  if (va == null) { setStatus((db === mainName ? '本庫' : db) + ' 找不到頁碼 ' + anchor, 'err'); return; }
  // `頁#起-止` 是「這一頁第幾個漢字到第幾個漢字」（char-position.ts），不是句內詞序。
  // 走 openCharPosition 才會精準塗整段引文；先前落到 linkTo → 被當成詞序，只會亂塗幾個字
  // （厚觀法師 2026-11-09 回報「跳引用只亮引號」）。
  const charPos = parseCharPosition(db + '?' + anchor);
  if (charPos && !fromRight && db === mainName) {
    await openCharPosition(charPos);
    return;
  }
  const short = db === 'taisho' ? 'T' : db.slice(0, 4);
  const anchorBase = splitWordKey(anchor).base;
  if (!fromRight) {
    if (db === mainName) { await linkTo(va, anchor, 1, { newTab, exact: true }); return; }
    openForeignTab(db, va, short + ' ' + anchorBase, newTab, anchor, quote, j);
    return;
  }
  if (db === mainName) { await linkTo(va, anchor, 1, { newTab, exact: true }); return; }
  openForeignTab(db, va, short + ' ' + anchorBase, newTab, anchor, quote, j);
}

function flashPane(id: string): void {
  const el = document.getElementById(id);
  if (!el) return;
  el.classList.remove('embedFlash');
  void el.offsetWidth;
  el.classList.add('embedFlash');
  window.setTimeout(() => el.classList.remove('embedFlash'), 1200);
}

/**
 * 注疏名稱旁的「大正」鏈結。
 * 普通點：在對側（右欄）開目標頁；Ctrl/⌘+點：在本側（中間）開新分頁。
 */
export async function openTaishoAt(db: string, anchor: string, label: string, range = '', newTab = false): Promise<void> {
  const r = await readerFor(db);
  if (!r) { setStatus('請先開啟 ' + db + '.adb', 'warn'); return; }
  const va = await anchorVa(r, anchor);
  if (va == null) { setStatus(db + ' 找不到頁碼 ' + anchor, 'err'); return; }
  let quote = '';
  if (range) {
    const page = await pageHanText(db, anchor);
    const mm = /^(\d+)-(\d+)$/.exec(range);
    if (mm) quote = page.slice(Number(mm[1]), Number(mm[2]));
  }
  if (newTab) {
    // Ctrl/⌘：在「本側」（中間）開——切到那個庫再跳
    if (await openInMain(db, { va, anchor, label: label || anchor, phrase: quote || undefined })) {
      flashPane('docText');
    }
    return;
  }
  openForeignTab(db, va, label || anchor, false, anchor, quote || undefined, range);
  flashPane('colRight');
}

export async function xrefJump(value: string, fromRight = false, newTab = false, quote?: string, j?: string): Promise<void> {
  await handleXref(value, fromRight, newTab, quote, j);
}

/* ------------------------------------------------------------------ 大正藏引用
 *
 * 「大正2，206a15-b13」＝第二冊、206 頁 a 欄第 15 行，到同頁 b 欄第 13 行。
 * 冊號有時寫成國字（大正二），所以數字兩種都吃。
 * 頁 id 在 taisho.adb 就是 `2p206a`，a 欄的行號 1..N 對應 `<頁 id="2p206a">` 那一行起算的 N 行。
 */

/**
 * 頁標（`<頁 id>`）→ taisho.adb 的頁 id。
 *
 * DILA 的《成唯識論》會注本頁 id：`T43p0736c`（冊 43／頁 0736／欄 c），
 * taisho.adb 認的是 `43p736c`（頁碼去前導零）。舊式 `T43n1830_0229a` 也相容。
 * 只認這兩種形狀；一般庫的 `38p93`、`1p1a` 原樣放行。
 */
export function taishoAnchorOfPageId(id: string): string {
  const v = (id ?? '').trim();
  const m = /^T(\d+)p(\d+)([a-c])$/i.exec(v)
    ?? /^T(\d+)n\d+_(\d+)([a-c])$/i.exec(v);
  if (!m) return '';
  return `${Number(m[1])}p${Number(m[2])}${m[3].toLowerCase()}`;
}
export interface TaishoCite {
  vol: number;
  page: string;
  col: string;
  line: number;
  endPage?: string;
  endCol?: string;
  endLine?: number;
}

const CN_NUM: Record<string, number> = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };

/** 「二」「二十四」「一百零五」→ 24 / 105；阿拉伯數字原樣 */
function numOf(s: string): number | null {
  if (/^\d+$/.test(s)) return Number(s);
  let total = 0, cur = 0, seen = false;
  for (const ch of s) {
    if (ch === '百') { total += (cur || 1) * 100; cur = 0; seen = true; }
    else if (ch === '十') { total += (cur || 1) * 10; cur = 0; seen = true; }
    else if (CN_NUM[ch]) { cur = CN_NUM[ch]; seen = true; }
    else if (ch === '〇' || ch === '零') continue;
    else return null;
  }
  if (!seen) return null;
  return total + cur;
}

export function parseTaishoCite(raw: string): TaishoCite | null {
  // 全形 → 半形，去掉空白與最外層括號（讀者多半是整段複製：(CBETA 2025.R1, T02, no. 99, p. 1a7-9)）
  const s = raw
    .replace(/[\uFF01-\uFF5E]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
    .replace(/\s+/g, '')
    .replace(/^[(（]+|[(）)]+$/g, '');
  // ① CBETA style：CBETA 2025.R1, T02, no. 99, p. 1a7-9（版本段可省略、T 可省略）
  const cb = /^(?:(?:CBETA|C)[\d.A-Za-z]*[,，])?T?(\d{1,2})[,，]no\.?(\d+)[,，]p\.?(\d+)([abc])(\d{1,2})(?:[-–—~至](?:(\d+)?([abc])(\d{1,2})|(\d{1,2})))?$/i.exec(s);
  if (cb) {
    const vol = Number(cb[1]);
    // 「1a7-9」只有行號（同欄）；「1a7-2b3」才跨頁跨欄
    const sameColEnd = cb[9] ? Number(cb[9]) : undefined;
    return {
      vol,
      page: cb[3],
      col: cb[4].toLowerCase(),
      line: Number(cb[5]),
      endPage: cb[6] ?? undefined,
      endCol: cb[7] ? cb[7].toLowerCase() : undefined,
      endLine: cb[7] ? Number(cb[8]) : sameColEnd,
    };
  }
  // ② 大正 style：大正2，206a15-b13
  const m = /^(?:大正|T)?([0-9]+|[一二三四五六七八九十百〇零]+)[,，](\d+)([abc])(\d{1,2})(?:[-–—~至](?:(\d+)?([abc])(\d{1,2})|(\d{1,2})))?$/i.exec(s);
  if (m) {
    const vol = numOf(m[1]);
    if (vol != null) {
      return {
        vol,
        page: m[2],
        col: m[3].toLowerCase(),
        line: Number(m[4]),
        endPage: m[5] ?? undefined,
        endCol: m[6]?.toLowerCase(),
        endLine: m[6] ? Number(m[7]) : (m[8] ? Number(m[8]) : undefined),
      };
    }
  }
  // ③ 頁 id 直接加行號：`2p1a7`＝第 2 冊 1 頁 a 欄第 7 行（與庫裡的頁 id `2p1a` 同一種寫法）。
  //    沒有尾隨行號的 `49p15a`、`20p0065a` 不匹配，仍走頁 id 清單那條路。
  const m3 = /^(\d{1,2})p(\d+)([abc])(\d{1,2})(?:[-–—~至](?:(\d{1,2})p)?(\d+)?([abc])(\d{1,2}))?$/i.exec(s);
  if (m3) {
    return {
      vol: Number(m3[1]),
      page: m3[2],
      col: m3[3].toLowerCase(),
      line: Number(m3[4]),
      endPage: m3[6] ?? undefined,
      endCol: m3[7]?.toLowerCase(),
      endLine: m3[7] ? Number(m3[8]) : undefined,
    };
  }
  return null;
}

const taishoDbSlot = () => openDbs.find((d) => d.name.includes('大正') || /^taisho/i.test(d.file.name));

/**
 * 跳到「大正 V，P C L[-C L]」並把整段塗上色帶。
 * 目前開的庫裡沒有這個頁時，會切到已開啟的大正藏（讀者常在印順的頁上抄大正藏座標）。
 */
export async function jumpTaishoCite(c: TaishoCite): Promise<boolean> {
  const id = `${c.vol}p${c.page}${c.col}`;
  let va = reader ? await anchorVa(reader, id) : null;
  if (va == null) {
    const slot = taishoDbSlot();
    if (slot) {
      switchTo(slot.id);
      va = reader ? await anchorVa(reader, id) : null;
    }
  }
  if (va == null || !reader) { setStatus('找不到 ' + id + '（這個庫沒有這一頁）', 'err'); return false; }
  await linkTo(va, '', 1, { mode: 'node', noMark: true, name: id });
  const m = mapper;
  if (!m) return true;
  const startLine = m.lineOfVa(va) + Math.max(0, c.line - 1);
  let endLine = startLine;
  if (c.endCol) {
    const eid = `${c.vol}p${c.endPage ?? c.page}${c.endCol}`;
    const eva = await anchorVa(reader, eid);
    if (eva != null) endLine = m.lineOfVa(eva) + Math.max(0, (c.endLine ?? 1) - 1);
  } else if (c.endLine != null) {
    // 同一欄的行範圍（CBETA 的「p. 1a7-9」）
    endLine = m.lineOfVa(va) + Math.max(0, c.endLine - 1);
  }
  markLineRange(startLine, endLine);
  return true;
}

/* ------------------------------------------------------------------ 頁行引用
 *
 * ys／fuyan 沒有大正的卷號，但每一頁都有 `<頁 id="…">`。作者 2026-11-01 要的寫法：
 *
 *   y38p7a8   ys 第 38 部書第 7 頁 a 欄第 8 行
 *   y38p7     頁首
 *   y38       書首
 *
 * 解析在 `page-cite.ts`（純函式）；這裡負責把「第幾部書、第幾頁」換成頁 id／行號。
 * 「第幾頁」照文件順序數，同一頁的 a/b/c 欄算**一頁**（`splitPageCol`）。
 */
export interface PageCiteHit {
  db: string;
  /** 這個庫有幾部書（沒有 `<書>` 就當 1 部） */
  bookCount: number;
  /** 這一部書有幾頁 */
  pages: number;
  /** 解析到的頁 id */
  id: string;
  col: string;
  /** 頁標記所在的行 */
  baseLine: number;
  /** 實際跳到的行（頁首時＝baseLine） */
  line: number;
}

/** 前綴 → 已開啟的 slot（或 catalog 裡的庫），並切換／開啟它 */
async function activateByPrefix(prefix: string): Promise<boolean> {
  const p = prefix.toLowerCase();
  const openHit = openDbs.find((d) => (readerDbName(d) || '').toLowerCase().startsWith(p))
    ?? openDbs.find((d) => baseNameOf(d.file.name).startsWith(p));
  if (openHit) {
    if (activeSlot()?.id !== openHit.id) switchTo(openHit.id);
    return !!reader;
  }
  const e = catalog.find((x) => (x.dbname ?? '').toLowerCase().startsWith(p))
    ?? catalog.find((x) => baseNameOf(x.file.name).startsWith(p));
  if (!e) return false;
  const before = reader?.header.dbname ?? '';
  await openCatalogEntry(e);
  return !!reader && (reader.header.dbname !== before || (e.dbname ?? '').toLowerCase().startsWith(p));
}

const readerDbName = (d: { core?: unknown }): string =>
  ((d.core as { reader?: AdbReader } | undefined)?.reader?.header.dbname ?? '');

/** 這個庫的「第 n 部書」→ 頁清單（照文件順序，同頁的 a/b/c 欄合成一頁） */
async function pagesOfBook(r: AdbReader, book?: number): Promise<{
  bookCount: number; pages: { key: string; cols: { col: string; id: string; va: number }[] }[];
} | null> {
  const idx = await anchorIndex(r);
  if (!idx || !idx.values.length) return null;
  const books = [...idx.bookVas].sort((a, b) => a - b);
  const bookCount = Math.max(1, books.length);
  // book 省略＝整庫算頁（`yl38p24` 這種庫名帶數字、不指定書的寫法）
  const bva = book && books.length ? books[book - 1] : 0;
  if (book && books.length && bva === undefined) return { bookCount, pages: [] };
  const bend = book && books.length ? (books[book] ?? Number.POSITIVE_INFINITY) : Number.POSITIVE_INFINITY;
  const list: { id: string; va: number; key: string; col: string }[] = [];
  for (let i = 0; i < idx.values.length; i++) {
    const va = idx.vas[(((idx.pointers[i] >>> 0) & 0xffffff) as number) - 1];
    if (va === undefined || va < bva || va >= bend) continue;
    // 前置頁（`(1)`、`(2)`…：紙本頁腳印的就是括號，厚觀法師 2026-11-15）**不佔「第 N 頁」的序號**。
    // 否則法華前面多 11 頁，(1) 之後的 `7p87` 會變成紙本第 76 頁——全部頁行引用一起錯位。
    // 這些頁照樣在正文裡（右緣有頁碼晶片、可以用 `7p(3)` 跳），只是不進這個序號表。
    if (!/^\d/.test(idx.values[i])) continue;
    const { key, col } = splitPageCol(idx.values[i]);
    list.push({ id: idx.values[i], va, key, col });
  }
  list.sort((a, b) => a.va - b.va);
  const pages: { key: string; cols: { col: string; id: string; va: number }[] }[] = [];
  for (const e of list) {
    const last = pages[pages.length - 1];
    if (last && last.key === e.key) last.cols.push({ col: e.col, id: e.id, va: e.va });
    else pages.push({ key: e.key, cols: [{ col: e.col, id: e.id, va: e.va }] });
  }
  return { bookCount, pages };
}

/** 只解析、不跳（測試與 cheat card 用），會把目標庫切換／開啟 */
export async function resolvePageCite(c: PageCite): Promise<PageCiteHit | null> {
  if (!(await activateByPrefix(c.db))) return null;
  const r = reader;
  const m = mapper;
  if (!r || !m) return null;
  const found = await pagesOfBook(r, c.book);
  if (!found) { setStatus(`${r.header.dbname} 沒有 <頁>，不能跳到頁`, 'err'); return null; }
  if (c.book && c.book > found.bookCount) {
    setStatus(`${r.header.dbname} 只有 ${found.bookCount} 部書，沒有第 ${c.book} 部`, 'err');
    return null;
  }
  const pg = found.pages[(c.page ?? 1) - 1];
  if (!pg) {
    const where = c.book ? `${r.header.dbname} 第 ${c.book} 部書` : `${r.header.dbname}`;
    setStatus(`${where}只有 ${found.pages.length} 頁，沒有第 ${c.page ?? 1} 頁`, 'err');
    return null;
  }
  // 欄：指定欄優先，沒有就退回這一頁的第一欄（沒有分欄的庫一律 a）
  const pick = pg.cols.find((x) => x.col === c.col) ?? pg.cols[0];
  const ml = await pageMarkerLine(r, pick.id, pick.va);
  const baseLine = ml >= 0 ? ml : m.lineOfVa(pick.va);
  const line = baseLine + Math.max(0, (c.line ?? 1) - 1);
  return { db: r.header.dbname, bookCount: found.bookCount, pages: found.pages.length, id: pick.id, col: pick.col, baseLine, line };
}

/** 跳到「頁行」引用並把那一行塗成色帶（作者 2026-11-01） */
export async function jumpPageCite(c: PageCite): Promise<boolean> {
  // 前綴認不出是任何庫 → 不是這種語法，交回一般的搜尋／頁 id
  const known = openDbs.some((d) => (readerDbName(d) || '').toLowerCase().startsWith(c.db)
      || baseNameOf(d.file.name).startsWith(c.db))
    || catalog.some((x) => (x.dbname ?? '').toLowerCase().startsWith(c.db) || baseNameOf(x.file.name).startsWith(c.db));
  if (!known) return false;
  const hit = await resolvePageCite(c);
  if (!hit) return true;
  const r = reader;
  const m = mapper;
  if (!r || !m) return false;
  const va = await anchorVa(r, hit.id);
  if (va == null) { setStatus(`找不到頁碼 ${hit.id}`, 'err'); return true; }
  await linkTo(va, hit.id, 1, { mode: 'node', noMark: true, name: hit.id });
  // 不論有沒有指定行，都把那一行塗成色帶（少 a8 時＝頁首那一行，讀者才看得到跳過去了）
  markLineRange(hit.line, hit.line);
  setStatus((c.line && c.line > 1)
    ? `${hit.id}（${hit.col} 欄）第 ${c.line} 行`
    : `已跳到 ${hit.id}（${c.book ? `第 ${c.book} 部書` : ''}第 ${c.page ?? 1} 頁${c.page === undefined ? '，書首' : ''}）`, 'info');
  return true;
}

/* ------------------------------------------------------------------ 字元級位置
 *
 * 使用者看到的寫法（2026-11-06 定案）：
 *
 *   taisho?5p2c#12-34        頁 id ＋ 這一頁第 12–34 個漢字（起訖都算）
 *   taisho?5p2c#12           只標第 12 個字
 *   fuyan?yl38p4#12-34       頁 id 不必是 `<數字>p<數字>` 形式
 *   foo?L123#5-12            沒有 <頁> 的庫：行號 ＋ 這一行的第 5–12 個漢字
 *
 * 舊的 `j=` 寫法仍可解析（相容），但**不再產生**：
 *
 *   taisho?5p2c j=12-34      舊格式：end 不含 → 內部換成 12-33（含）
 *
 * 解析器抽到 `char-position.ts`（不碰 DOM，方便單元測試）；這裡保留同樣的匯出。
 */
export { findCharPosition, formatCharPosition, parseCharPosition, type CharPosition } from './char-position';
import type { CharPosition } from './char-position';


export interface CharBandHit {
  db: string; anchor: string; va: number;
  fromLine: number; fromHan: number; toLine: number; toHan: number;
}

const baseNameOf = (n: string): string => n.replace(/\.adb$/i, '').toLowerCase();

/** 把某個庫變成「現在這個」：已開就切過去，沒開就從 catalog 開（file:// 只能開選過的）。 */
async function activateDb(db: string): Promise<boolean> {
  if (!db || reader?.header.dbname === db) return true;
  const slot = openDbs.find((d) => d.name === db || baseNameOf(d.file.name) === db
    || (d.core as { reader?: AdbReader } | undefined)?.reader?.header.dbname === db);
  if (slot) {
    switchTo(slot.id);
    return reader?.header.dbname === db;
  }
  // 桌面版的 `AdbSource.name` 是**中文庫名**（dbcname），不是檔名；只比 name／檔名會讓
  // `openPage('vedic')`、`readerFor('cs')` 這類用 dbname 的呼叫找不到庫（2026-11-04）。
  const e = catalog.find((x) => x.dbname === db || x.name === db || baseNameOf(x.file.name) === db);
  if (!e) return false;
  await openCatalogEntry(e);
  return reader?.header.dbname === db;
}

/**
 * 在**中間**開啟某個庫的一頁（2026-10-30）。
 *
 * 中間一次只顯示一個庫，所以先切到那個庫（已開的分頁，或 catalog 裡的檔案），
 * 再 `linkTo` 到那一頁。選取選單、對照分頁的「在大正藏／高麗藏開啟」、
 * 右欄跨庫分頁 Ctrl+點都用這一個入口。
 */
export async function openInMain(
  db: string,
  opts: { va?: number; anchor?: string; label?: string; phrase?: string; exactLine?: boolean } = {},
): Promise<boolean> {
  if (!(await activateDb(db))) {
    guideMissingDb(db);
    return false;
  }
  const r = reader;
  if (!r) return false;
  let va = opts.va ?? (opts.anchor ? await anchorVa(r, opts.anchor) : null);
  if (va == null) {
    setStatus(db + ' 找不到 ' + (opts.anchor || '這個位置'), 'err');
    return false;
  }
  // phrase 有給：在這一頁往後找含那句話的行，直接落在那一行（頁首常常是校注）。
  // 用這一本 reader 自己的 mapper，才不會拿到切換前的舊行表。
  if (opts.phrase) {
    const m = new VaPaMapper(r);
    await m.init();
    const i0 = m.lineOfVa(va);
    const n = Math.min(m.lineCount, i0 + 200);
    for (let i = i0; i < n; i++) {
      const text = await m.lineText(i);
      if (text.includes(opts.phrase)) { va = i > 0 ? (m.linesVirtual[i - 1] ?? 0) + 1 : 0; break; }
    }
  }
  const rawAnchor = opts.anchor ?? '';
  const label = opts.label || splitWordKey(rawAnchor).base || '';
  // 頁跳轉（`exactLine`）不要用 `mode: 'node'`：那會滾到 VA 所屬**節點的開頭**，
  // 於是敲 `38p107` 卻停在「第二節」的標題上，讀者以為頁跳錯了（厚觀法師 2026-11-12
  // 第三項：「107 頁的第一行應該是（圖二）」）。頁 id 就是要落在那一行。
  const o: Record<string, unknown> = { mode: opts.exactLine ? 'hit' : 'node', name: label, alignTop: !!opts.exactLine };
  if (opts.phrase) { o.exact = false; o.phrase = opts.phrase; } else o.noMark = true;
  // token 保留完整 `#`（word-hl 要用）；分頁名／狀態列用 label（已切掉）。
  await linkTo(va, rawAnchor || label, 1, o as never);
  return true;
}

/** 頁 id 的等價寫法（fuyan 舊資料 `yl38p107` ↔ 新寫法 `38p107`）。 */
function pageIdCandidates(r: AdbReader, pageId: string): string[] {
  const out = [pageId];
  if (r.header.dbname === 'fuyan' && /^[0-9]+p/i.test(pageId)) out.push('yl' + pageId);
  return out;
}

/** 頁標記所在的行；標記在行尾時 `lineOfVa` 會指到下一行，所以要回頭找。 */
async function pageMarkerLine(r: AdbReader, pageId: string, va: number): Promise<number> {  const m = mapper;
  if (!m) return -1;
  const ml = m.lineOfVa(va);
  const ids = pageIdCandidates(r, pageId);
  const has = async (i: number): Promise<boolean> => {
    if (i < 0) return false;
    const text = await r.physicalText(m.lineStartOf(i), m.lineStartOf(i + 1));
    return ids.some((id) => text.includes(`<頁 id="${id}"`));
  };
  // 頁標記可能寫在上一行行尾（ys 的 `<頁 id="38p74a"/>` 就是），lineOfVa 可能
  // 指到下一行；再往前後各找一兩行，免得合法的頁 id 被說「找不到頁標記」。
  for (const i of [ml, ml - 1, ml + 1, ml - 2, ml + 2]) {
    if (await has(i)) return i;
  }
  return -1;
}

/**
 * 字元級位置 → 頁 VA ＋「哪一行、行內第幾個字」。
 *
 * `a`／`b` 是「這一頁第幾個漢字」，0 起、**起訖都算**；切法跟 `pageHanText` 一致：
 * 頁標記那一行只算標記後面的字，遇到下一個 `<頁>` 就結束。
 */
export async function resolveCharPosition(pos: CharPosition): Promise<CharBandHit | null> {
  if (!(await activateDb(pos.db))) {
    setStatus('請先開啟 ' + (pos.db || '這個') + '.adb', 'warn');
    return null;
  }
  const r = reader;
  const m = mapper;
  if (!r || !m) return null;
  const db = r.header.dbname || pos.db;

  const lm = /^L([0-9]+)$/i.exec(pos.anchor);
  if (lm) {
    const line = Number(lm[1]);
    const va = m.linesVirtual[line];
    if (va == null) { setStatus(`第 ${line} 行不存在`, 'err'); return null; }
    return { db, anchor: pos.anchor, va, fromLine: line, fromHan: pos.a, toLine: line, toHan: pos.b };
  }

  // 詞書類 adb：`一毛不拔#a-b`（詞條名稱）或舊 `詞1#a-b`（tag＋id）當錨點，
  // `a/b` 是這一條內第幾個漢字（不是全庫頁碼）。
  const entryTag = await citationEntryTag(r);
  if (entryTag) {
    let entry = null;
    if (pos.anchor.startsWith(entryTag + ':')) {
      entry = await entryByName(r, m, entryTag, pos.anchor.slice(entryTag.length + 1));
    } else if (pos.anchor.startsWith(entryTag) && pos.anchor.length > entryTag.length) {
      entry = await entryById(r, m, entryTag, pos.anchor.slice(entryTag.length));
    }
    if (!entry) entry = await entryByName(r, m, entryTag, pos.anchor);
    if (entry) {
      const from = await entryLineOfHan(m, entry, pos.a);
      const to = await entryLineOfHan(m, entry, pos.b);
      const va = m.linesVirtual[from.line] ?? entry.startVa;
      return { db, anchor: pos.anchor, va, fromLine: from.line, fromHan: from.han, toLine: to.line, toHan: to.han };
    }
  }

  const va = await anchorVa(r, pos.anchor);
  if (va == null) { setStatus(db + ' 找不到頁碼 ' + pos.anchor, 'err'); return null; }
  const ml = await pageMarkerLine(r, pos.anchor, va);
  if (ml < 0) { setStatus('找不到 ' + pos.anchor + ' 的頁標記', 'err'); return null; }
  const pageIds = pageIdCandidates(r, pos.anchor);

  let acc = 0;
  let fromLine = -1, fromHan = 0, toLine = -1, toHan = 0;
  let lastLine = ml, lastHan = 0;
  for (let i = ml; i < ml + 400; i++) {
    const t = await r.physicalText(m.lineStartOf(i), m.lineStartOf(i + 1));
    let han: number;
    if (i === ml) {
      const at = pageIds.map((id) => t.indexOf(`<頁 id="${id}"`)).find((k) => k >= 0) ?? -1;
      const close = at >= 0 ? t.indexOf('>', at) : -1;
      han = hanCount(close >= 0 ? t.slice(close + 1) : '');
    } else {
      const next = t.indexOf('<頁 ');
      han = hanCount(next >= 0 ? t.slice(0, next) : t);
    }
    if (fromLine < 0 && pos.a < acc + han) { fromLine = i; fromHan = pos.a - acc; }
    // `b` 是含在內的最後一個漢字（`#12-34` 是 12..34）；`<` 才不會多塗下一個字。
    if (toLine < 0 && pos.b < acc + han) { toLine = i; toHan = pos.b - acc; }
    acc += han;
    lastLine = i; lastHan = han;
    if (fromLine >= 0 && toLine >= 0) break;
    if (i > ml && /<頁 /.test(t)) break;
  }
  if (fromLine < 0) { fromLine = lastLine; fromHan = Math.max(0, lastHan - 1); }
  if (toLine < 0) { toLine = lastLine; toHan = Math.max(0, lastHan - 1); }
  return { db, anchor: pos.anchor, va, fromLine, fromHan, toLine, toHan };
}

/**
 * 「跳至」和對照清單共用：切到那個庫、跳到那一頁，再把 `j` 指到的字塗色帶。
 * 回傳解析後的位置（找不到就 null）。
 */
export async function openCharPosition(pos: CharPosition): Promise<CharBandHit | null> {
  const hit = await resolveCharPosition(pos);
  if (!hit) return null;
  setJumpRange(null);
  // 用 `fromLine` 的 VA 開頁，不要用頁標記的 VA：頁標記常常落在頁界前一兩行，
  // `lineOfVa` 會先畫到上一頁，然後才靠讀窗底部自動載入補頁（實測多等 2 秒）。
  const lineVa = mapper?.linesVirtual?.[hit.fromLine] ?? hit.va;
  await revealHit(lineVa, hit.anchor, 1, { mode: 'node', noMark: true });
  for (let i = 0; i < 40 && !document.getElementById('L' + hit.fromLine); i++) {
    await new Promise((r) => setTimeout(r, 50));
  }
  highlightCharBand(hit);
  return hit;
}

export async function xrefProbe(db: string, anchor: string) {
  const r = await readerFor(db);
  if (!r) return { error: 'no db' };
  const idx = await anchorIndex(r);
  if (!idx) return { error: 'no index' };
  const va = await anchorVa(r, anchor);
  const blk = va == null ? 0 : blockOf(idx, va);
  const text = va == null ? '' : await r.sourceText(blk);
  const at = text.indexOf('<頁 id="' + anchor + '"');
  const raw = at >= 0 ? text.slice(at, at + 60) : text.slice(Math.max(0, (va ?? 0) - idx.bv[blk] - 20), (va ?? 0) - idx.bv[blk] + 60);
  return { va, blk, bv0: idx.bv[blk], raw };
}

/** 目標頁的純漢字序列（給選取→`<融>`／`<嵌>` 片段算 j 用）。 */
export async function pageHanText(db: string, anchor: string): Promise<string> {
  const r = await readerFor(db);
  return r ? pageHanTextOf(r, anchor) : '';
}

/**
 * `<嵌>` 的內容：只取目標頁上「被引用的那一段」，不是整頁。
 *
 *   <嵌 i="jingang?33p158a" q="佛言善哉…" j="61-123" n="纂要"/>
 *
 * `j` 是目標頁的漢字索引（0 起，end 不含）；和 `q` 對不上時退回 q 比對。
 * 回傳的 HTML 只包含一段 `.embedDoc`，由 embed.ts 插在晶片後面。
 */
/**
 * `<嵌>` 節點分支的行渲染（2026-11-13，作者：「科判也要有樹，不能舖平」）。
 * 行首的 `<科NN …>標題</科NN>` 依 tier 縮排成樹形 outline（每行一個 block div，
 * 不再 <br> 平舖）；標題後的同行文字縮在同一層下。引文、內嵌的 <嵌> 晶片／
 * <節聯> 照 lineHtml 走，單行多標籤逐段拆。
 */
export function embedNodeBody(raw: string): string {
  const out: string[] = [];
  for (const line of raw.split('\n')) {
    let s = line;
    let pad = '';
    for (;;) {
      const m = /^<(?:_?)科([一-鿿]?)(\d\d)(?:\s[^>]*)?>([^<]*)<\/(?:_?)科\1\2>/.exec(s);
      if (!m) break;
      const depth = Math.min(Math.max(+m[2]!, 1) - 1, 14);
      pad = 'padding-left:' + (depth * 1.2).toFixed(1) + 'em;';
      out.push('<div class="embedTier" style="' + pad + 'font-weight:600">▸ ' + lineHtml(m[3]!) + '</div>');
      s = s.slice(m[0].length);
    }
    const rest = s.trim();
    if (rest) out.push('<div class="embedBodyLine" style="' + pad + '">' + lineHtml(rest) + '</div>');
  }
  return out.join('');
}

export async function renderEmbed(db: string, anchor: string, quote = '', range = '', label = '', bare = false, rIn?: AdbReader, opts?: { sub?: boolean; max?: number; from?: number }): Promise<{ html: string; title: string }> {
  const r = rIn ?? await readerFor(db);
  if (!r) return { html: '<p class="dim">請先開啟 ' + esc(db) + '.adb（同一個瀏覽器工作階段）。</p>', title: label || db };
  const va = await anchorVa(r, anchor);
  if (va == null) return { html: '<p class="dim">找不到位置 ' + esc(anchor) + '。</p>', title: label || db };
  // 通用節點錨點（科判等結構節點，2026-11-13）：用節點範圍取文，不依賴 <頁>。
  const node = await nodeAnchorInfo(r, anchor);
  if (node && node.va === va) {
    // sub="1"＝整棵子樹（到下一個同層或更淺節點為止，ybh 回函 §4）；max 覆寫行數上限。
    const vaEnd = opts?.sub ? await nodeSubtreeEnd(r, node.va) : node.vaEnd;
    const maxLines = opts?.max && opts.max > 0 ? opts.max : opts?.sub ? 200 : 60;
    const chunk = await nodeSpanChunk(r, node.va, vaEnd, opts?.from ?? null, maxLines);
    const body = embedNodeBody(chunk.text);
    // R6：子樹比 maxLines 長 → 附「繼續展開」鈕（帶 db/anchor/sub/max/next 行）。
    const more = chunk.next != null
      ? '<button type="button" class="embedMore" data-embed="' + esc(db + '?' + anchor) + '"'
        + ' data-label="' + esc(label) + '"' + (opts?.sub ? ' data-sub="1"' : '')
        + ' data-max="' + maxLines + '" data-from="' + chunk.next + '"'
        + ' title="還有更多，展開下一 ' + maxLines + ' 行">⋯ 繼續展開（尚有後續）</button>'
      : '';
    if (opts?.from != null) return { html: body + more, title: '' };   // 續段：只回片段
    const head = label || [node.ns, node.tag].filter(Boolean).join(' · ') || anchor;
    if (bare) return { html: '<div class="embedText reflow">' + body + more + '</div>', title: head };
    return {
      html: '<div class="embedDoc">'
        + '<div class="embedHead"><span class="embedSrc">' + esc(head) + '</span>'
        + '<span class="embedPage">' + esc(anchor) + '</span></div>'
        + '<div class="embedText reflow">' + body + more + '</div>'
        + '</div>',
      title: head,
    };
  }
  const idx = await anchorIndex(r);
  if (!idx) return { html: '<p class="dim">這個庫沒有頁碼表。</p>', title: label || db };

  const blk0 = blockOf(idx, va);
  let blk = blk0;
  let blockText = await r.sourceText(blk);
  let startAt = Math.max(0, va - idx.bv[blk]);
  // VA 與 source block 的邊界不一定對得剛好（作者的 adb 有這個情形）；
  // 直接在附近 block 找 `<頁 id="anchor">`，找到就以它為起點。
  for (const off of [0, -1, 1, -2, 2, -3, 3]) {
    const b = blk0 + off;
    if (b < 0 || b >= idx.bv.length) continue;
    const t = off === 0 ? blockText : await r.sourceText(b);
    const k = t.indexOf('<頁 id="' + anchor + '"');
    if (k >= 0) { blk = b; blockText = t; startAt = k; break; }
  }
  let raw = blockText.slice(startAt);
  if (raw.startsWith('<頁')) {
    const gt = raw.indexOf('>');
    if (gt > 0) raw = raw.slice(gt + 1);
  }
  for (let b = blk + 1; raw.length < 5000 && b < idx.bv.length; b++) raw += await r.sourceText(b);
  const cut = raw.indexOf('<頁 ');
  if (cut > 0) raw = raw.slice(0, cut);

  // 漢字 → 原始字元位置；標籤跳過（逐 code point，代理對算一個字）
  const chars: string[] = [];
  const rawAt: number[] = [];
  for (let i = 0; i < raw.length; ) {
    if (raw[i] === '<') {
      const gt = raw.indexOf('>', i);
      if (gt < 0) break;
      i = gt + 1;
      continue;
    }
    const cp = raw.codePointAt(i)!;
    const ch = String.fromCodePoint(cp);
    if (isHan(ch)) { chars.push(ch); rawAt.push(i); }
    i += cp > 0xffff ? 2 : 1;
  }
  const pn = foldVariants(chars.join(''));
  let from = 0;
  let to = Math.min(pn.length, 300);
  if (quote) {
    const qn = foldVariants(Array.from(quote).filter((c) => HAN_RE.test(c)).join(''));
    if (qn) {
      let hit = pn.indexOf(qn);
      if (hit < 0 && qn.length >= 10) hit = pn.indexOf(qn.slice(0, 10));
      if (hit >= 0) { from = hit; to = Math.min(pn.length, hit + qn.length); }
    }
  }
  // j 優先；但 q 必須大致對得上，否則 j 可能是舊資料
  // 缺陷 1（ybh cooperation 單）：原本 `b <= pn.length` 使「je 超出頁長」整段跳過 →
  //   from/to 留在預設 0/300 → 無聲回退成「頁首 300 字」，UI 看來像正常引文實為錯位文字。
  //   ① je 越界：鉗製到頁尾（`bb = min(b, pn.length)`）照實回傳，mark 長度＝實際可取字數，
  //     消費者據 `mark 字數 < je-js` 即知「窗尾被截短」。
  //   ② js 已在頁長之外（`a >= pn.length`）：窗根本取不出來 → 給明確失敗態（jMiss），
  //     不再偽造頁首內容；消費者見 `data-jmiss` 自行降級成純頁欄聯。
  const mm = /^(\d+)-(\d+)$/.exec(range);
  let jMiss = false;
  if (mm) {
    const a = Number(mm[1]), b = Number(mm[2]);
    if (a >= 0 && b > a && a < pn.length) {
      const bb = Math.min(b, pn.length);
      const piece = pn.slice(a, bb);
      const qn = foldVariants(Array.from(quote).filter((c) => HAN_RE.test(c)).join(''));
      if (!qn || piece.slice(0, Math.min(12, qn.length)) === qn.slice(0, Math.min(12, qn.length))) {
        from = a; to = bb;
      }
    } else if (a >= pn.length) {
      jMiss = true;
    }
  }
  if (jMiss) {
    // ② 明確失敗態：起點落在頁長之外，照實回報取不到，別回傳頁首。
    return {
      html: '<p class="dim" data-jmiss="1">（引用位置超出本頁，無法取窗；請按頁欄連結查看整頁）</p>',
      title: label || db,
    };
  }

  // 擴到句子邊界（前後各找 60 字內的句號／分號），讓引文讀得通
  let a = rawAt[from] ?? 0;
  let b = (rawAt[Math.max(0, to - 1)] ?? raw.length - 1) + 1;
  const back = raw.slice(Math.max(0, a - 80), a);
  const bi = Math.max(back.lastIndexOf('。'), back.lastIndexOf('！'), back.lastIndexOf('？'), back.lastIndexOf('；'));
  if (bi >= 0) a = Math.max(0, a - 80) + bi + 1;
  const fwd = raw.slice(b, b + 80);
  const fi = [fwd.indexOf('。'), fwd.indexOf('！'), fwd.indexOf('？')].filter((x) => x >= 0).sort((x, y) => x - y)[0];
  if (fi !== undefined) b = b + fi + 1;
  if (b - a > 900) b = a + 900;
  // 去掉開頭的收引號／標點（引文常從句子中間開始）
  while (a < b && /[」』）】〉》\s、，。；：]/.test(raw[a])) a++;

  const piece = raw.slice(a, b);
  const markFrom = hanCount(raw.slice(a, rawAt[from] ?? a));
  const markTo = markFrom + Math.max(0, to - from);
  // 缺陷 3（ybh cooperation 單）：卡頭書名改用「該 VA 所屬《書》區塊」——走 `idx.bookVas`
  //   二分 + `caches/書` 名稱表（`sourceLabelAt`），不再用 `bookAt` 的「往回掃最多 8 個
  //   block、取 `lastIndexOf('<書')`」文字標記法——書開頭第一頁的 `<頁>` 排在 `<書>`
  //   之前時會抓到上一部（實測 30p279a 誤指「大乘掌珍論」）；查不到時留空白，不再把
  //   adb 庫別名當書名顯示（實測 30p576b 顯示 "taisho"）。無《書》的庫仍由
  //   `sourceLabelAt` 退到 `<編>/<集>/<篇>/<章>/<節>/<文>`。
  const title = await sourceLabelAt(r, idx, va).catch(() => '');
  const head = (label || title) + (label && title ? ' · ' + title : '');
  const body = lineHtml(piece, markFrom, markTo);
  if (bare) {
    return { html: '<div class="embedText reflow">' + body + '</div>', title: head };
  }
  return {
    html: '<div class="embedDoc">'
      + '<div class="embedHead"><span class="embedSrc">' + esc(head) + '</span>'
      + '<span class="embedPage">' + esc(anchor) + '</span></div>'
      + '<div class="embedText reflow">' + body + '</div>'
      + '</div>',
    title: head,
  };
}

/**
 * `<嵌 q="經文段落" t="db?page@start-end@label|…" n="3 家注疏"/>`
 *
 * 同一段經文的所有註疏一次展開；每一家只取目標頁的引文，標上來源。
 */
export async function renderEmbedGroup(segment: string, targets: string, label = ''): Promise<{ html: string; title: string }> {
  const items = targets.split('|').map((s) => s.trim()).filter(Boolean);
  const parts: string[] = [];
  for (const item of items) {
    const at = item.indexOf('@');
    const ref = at >= 0 ? item.slice(0, at) : item;
    const rest = at >= 0 ? item.slice(at + 1) : '';
    const dash = rest.lastIndexOf('@');
    const range = dash >= 0 ? rest.slice(0, dash) : rest;
    const name = dash >= 0 ? rest.slice(dash + 1) : '';
    const q = ref.indexOf('?');
    const db = q >= 0 ? ref.slice(0, q) : '';
    const page = q >= 0 ? ref.slice(q + 1) : ref;
    const res = await renderEmbed(db, page, '', range, name, true).catch((e) => ({ html: '<div class="embedText">讀取失敗：' + esc(String(e)) + '</div>', title: name }));
    const shown = name || res.title;
    const tlink = ref
      ? '<button type="button" class="embedTLink" data-topen="' + esc(ref) + '" data-trange="' + esc(range) + '"'
        + ' data-tlabel="' + esc(shown) + '" title="右欄開大正原文；Ctrl+點：本側開新頁">大正<span class="embedTArrow">↗</span></button>'
      : '';
    parts.push('<div class="embedItem"><div class="embedSrc"><span class="embedSrcName">' + esc(shown) + '</span>' + tlink + '</div>' + res.html + '</div>');
  }
  const firstDb = items[0]?.split('?')[0] ?? '';
  const sameDb = firstDb === (reader?.header.dbname ?? '');
  return {
    html: '<div class="embedDoc embedGroup">'
      + '<div class="embedHead"><span class="embedSrc">本段經文共有 <b>' + items.length + '</b> 家注疏</span>'
      + '<span class="embedHint">正文已亮起 · 點：右欄 · Ctrl+點：' + (sameDb ? '本側' : '右欄新分頁') + '</span></div>'
      + '<div class="embedItems">' + parts.join('') + '</div>'
      + '</div>',
    title: label,
  };
}

export async function previewForeign(db: string, anchor: string, quote?: string, j?: string) {
  const r = await readerFor(db);
  if (!r) return 'no db';
  const va = await anchorVa(r, anchor);
  if (va == null) return 'no va';
  const out = await renderForeign(db, va, anchor, quote, j);
  const dm = /data-q="([^"]+)"/.exec(out.html);
  return { mark: out.html.includes('<mark'), dbg: (globalThis as any).__xrefLast ?? null, dataQ: dm ? dm[1].slice(0, 40) : null, xrefSnippet: (out.html.match(/<a[^>]*data-xref[^>]*>/) || [''])[0].slice(0, 120), head: out.html.slice(0, 120) };
}

export function xrefDebug() {
  const bySrc: Record<string, number> = {};
  for (const e of allEntries) bySrc[e.src] = (bySrc[e.src] ?? 0) + 1;
  return {
    main: reader?.header.dbname ?? '',
    slots: openDbs.map((s) => ({ name: s.name, file: s.file.name })),
    foreign: [...foreignReaders.keys()],
    linked: [...linkedDbs],
    revKeys: revIndex.size,
    revSample: [...revIndex.keys()].filter((k) => k.includes('49p15')).slice(0, 12),
    allEntries: allEntries.length,
    bySrc,
    hasXref: !!reader?.containers.has('xref'),
    baked: bakedQuotes?.size ?? -1,
  };
}

/** 取連結前後的引文（含「」的段落優先），給目標頁做塗紅比對 */
function quoteNear(a: HTMLElement): string {
  const line = a.closest('.docLine');
  if (!line) return '';
  let before = '', after = '';
  try {
    const r = document.createRange();
    r.setStart(line, 0); r.setEndBefore(a);
    before = r.toString();
    r.setStartAfter(a); r.setEnd(line, line.childNodes.length);
    after = r.toString();
  } catch { /* 取不到就用整行 */ }
  let tail = '';
  let el: Element | null = line.nextElementSibling;
  for (let i = 0; i < 3 && el; i++) { tail += (el as HTMLElement).textContent ?? ''; el = el.nextElementSibling; }
  // 優先取「…」裡的引文（聯後面最常見），沒有才用前後文
  const quoted = (s: string) => {
    const m = /「([^」]{8,300})」/.exec(s);
    return m ? m[1] : '';
  };
  const qa = quoted(after + tail) || quoted(before.slice(-200)) || quoted(before);
  if (qa) return qa.slice(0, 240);
  return (before.slice(-80) + after + tail).slice(0, 240);
}

let bound = false;

/** 伺服器端重排：重算 items（含次數、同書省略書名）後換掉 chips，比只搬 DOM 可靠。 */
async function resortRevBar(box: HTMLElement, mode: RevSort): Promise<void> {
  const host = box.dataset.revhost ?? '';
  const page = box.dataset.revpage ?? '';
  const holder = box.querySelector<HTMLElement>('.revChips');
  if (!host || !page || !holder) return;
  // 先亮起按鈕，讓讀者知道有反應；資料是非同步重算的。
  box.querySelectorAll<HTMLElement>('[data-revsort]').forEach((b) => b.classList.toggle('active', b.dataset.revsort === mode));
  const items = await reverseItemsForPage(host, page, mode);
  if (!items.length) return;
  holder.innerHTML = revChipsHtml(items);
  relabelRevRows();
}

/** 依 data-* 重排一排反鏈按鈕，重新套用「一次 10 顆」的分批。 */
function sortRevBox(box: HTMLElement, mode: RevSort): void {
  const holder = box.querySelector<HTMLElement>('.revChips') ?? box;
  const chips = [...holder.querySelectorAll<HTMLElement>('.xrefRev')];
  const num = (el: HTMLElement, k: string): number => Number(el.dataset[k] ?? 0) || 0;
  const srcOf = (el: HTMLElement): string => (el.dataset.rrev ?? '').split('|')[0] ?? '';
  chips.sort((a, b) => {
    if (mode === 'src') return srcOf(a).localeCompare(srcOf(b)) || num(a, 'srcva') - num(b, 'srcva') || num(b, 'count') - num(a, 'count');
    if (mode === 'host') return num(a, 'hostva') - num(b, 'hostva') || srcOf(a).localeCompare(srcOf(b)) || num(a, 'srcva') - num(b, 'srcva');
    return num(b, 'count') - num(a, 'count') || srcOf(a).localeCompare(srcOf(b)) || num(a, 'srcva') - num(b, 'srcva');
  });
  holder.querySelectorAll('.xrefRev,[data-revmore]').forEach((el) => el.remove());
  chips.forEach((el, i) => { el.classList.toggle('is-hidden', i >= REV_BATCH); holder.append(el); });
  const rest = Math.max(0, chips.length - REV_BATCH);
  if (rest) {
    const more = document.createElement('button');
    more.type = 'button';
    more.className = 'mini xrefMore';
    more.dataset.revmore = String(rest);
    more.title = '再顯示 ' + Math.min(rest, REV_BATCH) + ' 條';
    more.textContent = '＋' + rest;
    holder.append(more);
  }
  box.querySelectorAll<HTMLElement>('[data-revsort]').forEach((b) => b.classList.toggle('active', b.dataset.revsort === mode));
  relabelRevRows();
}

export function initXref(): void {
  setForeignRender(renderForeign);
  setForeignNeighbor(foreignPageNeighbor);
  if (bound) return;
  bound = true;
  // 版面一變（右欄換頁、中間換頁、視窗縮放）就重算「每一行第一顆按鈕」的書名
  {
    let t = 0;
    const soon = (): void => { window.clearTimeout(t); t = window.setTimeout(() => relabelRevRows(), 60); };
    for (const id of ['textBody', 'docText']) {
      const box = document.getElementById(id);
      if (box) new MutationObserver(soon).observe(box, { childList: true, subtree: true, attributes: true, attributeFilter: ['class'] });
    }
    window.addEventListener('resize', soon);
  }
  document.addEventListener('click', (ev) => {
    // 反鏈排序：頻次／來源序／目標序（2026-10-28）
    const sortBtn = (ev.target as Element | null)?.closest?.('[data-revsort]') as HTMLElement | null;
    if (sortBtn) {
      ev.preventDefault();
      ev.stopPropagation();
      const box = sortBtn.closest('.xrefRevBar') as HTMLElement | null;
      if (box) void resortRevBar(box, (sortBtn.dataset.revsort as RevSort) || 'freq');
      return;
    }
    // R7：一排排到 20 顆後改「顯示全部 N 條」，點擊直接開右欄完整清單抽屜
    const allBtn = (ev.target as Element | null)?.closest?.('[data-revall]') as HTMLElement | null;
    if (allBtn) {
      ev.preventDefault();
      ev.stopPropagation();
      const box = allBtn.closest('.xrefRevBar') as HTMLElement | null;
      if (!box) return;
      document.dispatchEvent(new CustomEvent('accelon26:revlist', {
        detail: { host: box.dataset.revhost ?? '', page: box.dataset.revpage ?? '', name: box.dataset.revlistname ?? '' },
      }));
      return;
    }
    // 完整反鏈清單抽屜
    const listBtn = (ev.target as Element | null)?.closest?.('[data-revlisthost]') as HTMLElement | null;
    if (listBtn) {
      ev.preventDefault();
      ev.stopPropagation();
      document.dispatchEvent(new CustomEvent('accelon26:revlist', {
        detail: { host: listBtn.dataset.revlisthost ?? '', page: listBtn.dataset.revlistpage ?? '', name: listBtn.dataset.revlistname ?? '' },
      }));
      return;
    }
    // 引用分布熱圖
    const heatBtn = (ev.target as Element | null)?.closest?.('[data-revheat]') as HTMLElement | null;
    if (heatBtn) {
      ev.preventDefault();
      ev.stopPropagation();
      document.dispatchEvent(new CustomEvent('accelon26:heat', {
        detail: { host: heatBtn.dataset.revheat ?? '', src: heatBtn.dataset.revsrc || undefined },
      }));
      return;
    }
    // 「＋N」：同一組反鏈再放一批（超過 10 顆才分批，作者 2026-10-28）
    const more = (ev.target as Element | null)?.closest?.('[data-revmore]') as HTMLElement | null;
    if (more) {
      ev.preventDefault();
      ev.stopPropagation();
      const box = more.parentElement;
      if (!box) return;
      box.querySelectorAll<HTMLElement>('.xrefRev.is-hidden').forEach((el, i) => {
        if (i < 10) el.classList.remove('is-hidden');
      });
      const left = box.querySelectorAll('.xrefRev.is-hidden').length;
      if (left > 0) more.textContent = '＋' + left;
      else more.remove();
      relabelRevRows();
      return;
    }
    const rev = (ev.target as Element | null)?.closest?.('[data-rrev]') as HTMLElement | null;
    if (rev) {
      ev.preventDefault();
      ev.stopPropagation();
      const [db, vaStr] = (rev.dataset.rrev ?? '').split('|');
      if (!db || !vaStr) return;
      const va = Number(vaStr);
      const inList = !!rev.closest('#revList');
      if (inList) setTimeout(() => { const box = document.getElementById('revList'); if (box) box.hidden = true; }, 50);
      // 回連結指回「主庫」（例如中間讀印順、右欄讀大正，按鈕指回印順的另一個地方）：
      // 直接在中間開一個新分頁，不必按 Ctrl（作者 2026-10-28）。指到別的庫才放右欄。
      if (reader && db === reader.header.dbname) {
        const label = rev.dataset.rrevLabel ?? '';
        void linkTo(va, label, 1, { newTab: true, exact: false, name: label, noMark: false, phrase: rev.dataset.rquote || undefined });
        return;
      }
      ensureRightPane();
      openForeignTab(db, va, rev.dataset.rrevLabel ?? db, ev.ctrlKey || ev.metaKey, rev.dataset.rpage || undefined, rev.dataset.rcite || rev.dataset.rquote || undefined);
      return;
    }
    // 頁標（`<頁 id="T43p0736c">`）：點一下在右欄開大正藏同一頁。
    // 只認 DILA 那種大正座標頁 id；一般書的頁碼不攔，保留原本的選字／查詞手勢。
    const pm = (ev.target as Element | null)?.closest?.('.pageBreak[data-page],.pageMark[data-page]') as HTMLElement | null;
    if (pm) {
      const anchor = taishoAnchorOfPageId(pm.dataset.page ?? '');
      if (anchor) {
        ev.preventDefault();
        ev.stopPropagation();
        void openTaishoAt('taisho', anchor, 'T' + anchor);
        return;
      }
    }
    const a = (ev.target as Element | null)?.closest?.('a[data-link="xref"],a[data-xref]') as HTMLElement | null;
    if (!a) return;
    ev.preventDefault();
    ev.stopPropagation();
    const fromRight = !!a.closest('#textBody');
    void handleXref(a.dataset.xref ?? '', fromRight, ev.ctrlKey || ev.metaKey,
      (a.dataset.q || (fromRight ? '' : quoteNear(a))), a.dataset.j || undefined);
  }, true);
  // 主庫換了（或第一次載入）：反鏈表等閒置再建（2026-10-31，不要擋開庫／點聯）
  document.addEventListener('accelon26:db', () => { revKey = ''; void buildReverseIfPossible(); });
  // 熱圖關閉：✕、點背景、Esc
  document.getElementById('revHeatClose')?.addEventListener('click', () => {
    const box = document.getElementById('revHeat');
    if (box) box.hidden = true;
  });
  document.getElementById('revHeat')?.addEventListener('click', (ev) => {
    if (ev.target === ev.currentTarget) (ev.currentTarget as HTMLElement).hidden = true;
  });
  window.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape') {
      const box = document.getElementById('revHeat');
      if (box && !box.hidden) box.hidden = true;
    }
  });
  void buildReverseIfPossible();
}

async function buildReverseIfPossible(): Promise<void> {
  if (!reader) return;
  await ensureReverse();
  void linkedTargets();
}

/** 由 UI 在開庫後呼叫：建立反連表（很快，只讀屬性）。 */
export async function refreshReverse(): Promise<void> {
  revKey = '';
  await buildReverseIfPossible();
}




