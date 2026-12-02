/**
 * 這是哪一種資料庫、體例怎麼定？—— 都讀來源最前面的 `<集>`（作者 2026-10／11-14）
 *
 * 目前從 `<集 c="…">` 讀兩件事：`isdict`（詞典型）與 `noindent`（段首不縮排）。
 *
 * 詞典型 adb 的本文**不需要 `docHead`**：詞條名稱已經在分頁標題上，而且第一個詞條字串
 * 通常就是搜尋命中、會被塗紅 —— 再放一次標題就變成同一個詞顯示三次。
 *
 * 作者指定的判定：**有 `$詞`（`<樹 s="$詞">`）就算詞典型**；`c="isdict"` 只是補充
 * （會漏掉像佛光大辭典這種沒標 isdict 的庫）。最後再加一道保險：詞／字標籤有現成且
 * 對得上的名稱表（就是詞條表）也算。
 *
 * 判定只看來源文字的前幾行（開啟後一次、快取在 mapper 上），成本可忽略。
 */
import type { VaPaMapper } from './vapa';
import type { AdbReader } from './adb';

const dictCache = new WeakMap<VaPaMapper, boolean>();

/** 來源前幾行就夠了：`<集>` 與 `<樹>` 都宣告在最前面 */
const HEAD_LINES = 16;

/** 詞條標籤的候選（`$詞` 宣告會優先） */
const ENTRY_TAGS = ['詞', '字', '詞條', '字頭'];

/** 來源前幾行（`<集>` 與 `<樹>` 都宣告在最前面）；讀不到回空字串 */
async function headText(m: VaPaMapper): Promise<string> {
  let head = '';
  try {
    for (let i = 0; i < HEAD_LINES; i++) {
      const line = await m.lineText(i);
      if (!line) continue;
      head += line + '\n';
      if (head.length > 4096) break;
      // <樹> 宣告通常在前 6 行；看到第一個內容標籤就不用再讀
      if (i >= 3 && /<(書|章|節|詞|字)\b/.test(head)) break;
    }
  } catch {
    /* 讀不到就用結構判定 */
  }
  return head;
}

/**
 * `<集 c="…">` 的 c 旗標（空白分隔；沒有就回空陣列）。
 *
 * `c` 是既有的旗標位：taisho 用 `c="hidden"`、詞典型用 `c="isdict"`。
 * 新的旗標往這裡加，不要另開屬性名。
 */
export function collectionFlags(head: string): string[] {
  // 注意：JS 的 `\b` 只認 ASCII 單字字元，`<集` 的 `集` 是非 ASCII → `<集\b` 永遠不匹配，
  // 所以這裡用「空白或 >」當邊界（作者 2026-10 踩過的坑）。
  const ji = /<集(?:\s[^>]*)?>/.exec(head);
  if (!ji) return [];
  const cAttr = /(?:^|\s)c\s*=\s*"([^"]*)"/.exec(ji[0]);
  return cAttr ? cAttr[1].trim().split(/\s+/).filter(Boolean) : [];
}

/** `<集 c="… isdict …">` 的 c 屬性裡有沒有獨立的 isdict 字（作者 2026-10 的標記） */
function isdictInHead(head: string): boolean {
  return collectionFlags(head).includes('isdict');
}

/**
 * 只問「`集 c` 有沒有 isdict」——設定頁的「只列出 c="isdict"」用。
 * 和 detectDictDb 不同：沒有 `$詞` 樹、沒有詞條表的庫也可能是 isdict，這裡只回報標記本身。
 */
export async function detectIsdict(m: VaPaMapper): Promise<boolean> {
  return isdictInHead(await headText(m));
}

export async function detectDictDb(m: VaPaMapper): Promise<boolean> {
  const head = await headText(m);
  const isdict = isdictInHead(head);
  // **有 $詞 就算詞典型**（$詞／$字／$詞條／$字頭）
  const decl = [...head.matchAll(/<樹(?:\s[^>]*)?\ss\s*=\s*"\$([^".\s]+)/g)].map((x) => x[1]);
  let entryTable = false;
  const reader = (m as unknown as { reader?: AdbReader }).reader;
  const tags = reader?.containers.get('tags');
  if (!isdict && !decl.length && reader && tags) {
    // 最後一道保險：詞／字 標籤有現成且對得上的名稱表（就是詞條表）
    for (const tag of ENTRY_TAGS) {
      const ti = tags.names.indexOf(tag);
      if (ti < 0) continue;
      try {
        const names = await reader.cachedStrings(tag);
        if (names.length >= 50 && names.length === (await reader.decodeBlockList('tags', ti)).length) {
          entryTable = true;
          break;
        }
      } catch {
        /* 沒有名稱表就跳過 */
      }
    }
  }
  const dict = isdict || decl.length > 0 || entryTable;
  dictCache.set(m, dict);
  return dict;
}

/** 這個 mapper 對應的庫是不是詞典型（沒偵測過 → false，之後會補上） */
export function isDictDb(m: VaPaMapper | null | undefined): boolean {
  return !!m && dictCache.get(m) === true;
}

/** 測試／診斷用：直接指定 */
export function setDictDb(m: VaPaMapper, on: boolean): void {
  dictCache.set(m, !!on);
}

/**
 * 段首要不要縮排 —— **由書稿自己的 `<集>` 標記決定，不看庫名**（作者 2026-11-14）。
 *
 * 同一個 exe 要服務好幾種書：《福嚴講義》紙本正文頂格（厚觀法師 2026-11-14），
 * 《印順法師著作集》正文空兩格（陳裕文 2026-11-13）。這是**書稿的體例**，不是
 * 閱讀器的偏好，所以寫在資料裡：
 *
 *     <集 c="noindent">福嚴講義</集>
 *
 * 沒宣告的庫照舊縮排（預設 true）。旗標放 `c`，與 `isdict` 同一套寫法。
 */
const noIndentCache = new WeakMap<VaPaMapper, boolean>();

export async function detectNoIndent(m: VaPaMapper): Promise<boolean> {
  const v = collectionFlags(await headText(m)).includes('noindent');
  noIndentCache.set(m, v);
  return v;
}

/** 這個庫宣告了 `c="noindent"` 嗎（沒偵測過 → false，之後會補上） */
export function isNoIndent(m: VaPaMapper | null | undefined): boolean {
  return !!m && noIndentCache.get(m) === true;
}

/** 測試／診斷用：直接指定 */
export function setNoIndent(m: VaPaMapper, on: boolean): void {
  noIndentCache.set(m, !!on);
}

/**
 * 科判條要不要按層級往內縮 —— 同樣**由書稿的 `<集>` 旗標決定**（厚觀法師 2026-12-02 450 二：
 * 「（一）與（二）對齊、1、2、3、4 對齊、（1）（2）（3）對齊、A、B 對齊。**但你沒有縮排，
 * 科判階層看不出來**，所以常亂掉又找不到！請照我原書編排」）。
 *
 *     <集 c="noindent kepanindent">福嚴講義</集>
 *
 * `noindent` 講的是**正文**頂格（法師的紙本正文不空兩格）；`kepanindent` 講的是**科判條**
 * 依層級縮排，兩件事分開，所以正文照舊頂格、科判照層級往內縮。沒宣告的庫一個像素都不動
 * （法華那一系已有 `lv=` 層號，走原本那條路，不受這個旗標影響）。
 */
const kepanIndentCache = new WeakMap<VaPaMapper, boolean>();

export async function detectKepanIndent(m: VaPaMapper): Promise<boolean> {
  const v = collectionFlags(await headText(m)).includes('kepanindent');
  kepanIndentCache.set(m, v);
  return v;
}

/** 這個庫宣告了 `c="kepanindent"` 嗎（沒偵測過 → false，之後會補上） */
export function isKepanIndent(m: VaPaMapper | null | undefined): boolean {
  return !!m && kepanIndentCache.get(m) === true;
}

/** 測試／診斷用：直接指定 */
export function setKepanIndent(m: VaPaMapper, on: boolean): void {
  kepanIndentCache.set(m, !!on);
}
