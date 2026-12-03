/**
 * 關鍵字展開（`expand` 容器，rag-plan §0-6 / Phase D）。
 *
 * 外層容器 `expand`、block `data`＝未壓縮 UTF-8 JSON：
 *   { "v":1, "map": { "<正名或外文頭詞>": ["別稱A","別稱B", …], … } }
 * map 由母區 `build_aux.py` 產生（authority 別名圖 ∩ 語料，surface 頻次≥300 過濾泛義詞）。
 *
 * 這個模組只負責「讀 ＋ 展開」；接到 query／search：
 *   · union（並集）：查詢詞 → 該概念全部別名一起做 OR，撿回異寫／異譯的命中。
 *   · replace（正名）：查詢詞 → group 頭詞（正名），統一檢索入口。
 * 純查表，運行期零模型。
 */
import type { AdbReader } from './adb';

export interface Expand {
  v: number;
  map: Record<string, string[]>;
  /** 每個 surface（含頭詞）→ 它所屬的整組（[頭詞, ...別名]）；反向索引，O(1) 展開。 */
  groupOf: Map<string, string[]>;
}

const cache = new WeakMap<AdbReader, Expand | null>();

/** 讀 `expand` 容器；沒有（舊 adb）回 null。 */
export async function loadExpand(r: AdbReader): Promise<Expand | null> {
  const hit = cache.get(r);
  if (hit !== undefined) return hit;
  const c = r.containers.get('expand');
  if (!c || c.count < 1) { cache.set(r, null); return null; }
  let exp: Expand | null = null;
  try {
    const d = JSON.parse(new TextDecoder('utf-8').decode(await r.readBlock('expand', 0)));
    const map: Record<string, string[]> = (d?.map && typeof d.map === 'object') ? d.map : {};
    const groupOf = new Map<string, string[]>();
    for (const [canon, alts] of Object.entries(map)) {
      const group = [canon, ...(Array.isArray(alts) ? alts : [])];
      for (const s of group) if (s && !groupOf.has(s)) groupOf.set(s, group);
    }
    exp = { v: d?.v ?? 1, map, groupOf };
  } catch { exp = null; }
  cache.set(r, exp);
  return exp;
}

/** 這個庫有沒有展開表（決定搜尋框要不要顯示「聯集／正名」開關）。 */
export function hasExpand(r: AdbReader | null | undefined): boolean {
  return !!r?.containers.get('expand');
}

/**
 * 展開一組查詢 token（保序去重）。沒有命中展開組的 token 原樣保留。
 * 大小寫不敏感比對（拉丁頭詞）：先精確、再小寫。
 */
export function expandTokens(tokens: string[], exp: Expand, mode: 'union' | 'replace'): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (s: string) => { if (s && !seen.has(s)) { seen.add(s); out.push(s); } };
  const lower = new Map<string, string[]>();
  const lookup = (t: string): string[] | undefined => {
    const g = exp.groupOf.get(t);
    if (g) return g;
    if (!lower.size) for (const [k, v] of exp.groupOf) lower.set(k.toLowerCase(), v);
    return lower.get(t.toLowerCase());
  };
  for (const raw of tokens) {
    const g = lookup(raw);
    if (!g) { push(raw); continue; }
    if (mode === 'replace') push(g[0]);
    else for (const m of g) push(m);
  }
  return out;
}

// ── 查詢字串展開 ＋ 模式持久化（Phase D，2026-12-03） ─────────────────────────

export type ExpandMode = 'off' | 'union' | 'replace';
const EXPAND_MODE_KEY = 'accelon26.expandMode';

/** 搜尋框「展開」模式（存 localStorage；預設 off＝行為與舊版完全相同）。 */
export function getExpandMode(): ExpandMode {
  try {
    const v = localStorage.getItem(EXPAND_MODE_KEY);
    if (v === 'union' || v === 'replace') return v;
  } catch { /* file:// 某些情境 localStorage 可能禁用 */ }
  return 'off';
}

export function setExpandMode(m: ExpandMode): void {
  try { localStorage.setItem(EXPAND_MODE_KEY, m); } catch { /* ignore */ }
}

const lowerCache = new WeakMap<Expand, Map<string, string[]>>();
function lowerOf(exp: Expand): Map<string, string[]> {
  let m = lowerCache.get(exp);
  if (m) return m;
  m = new Map();
  for (const [k, v] of exp.groupOf) m.set(k.toLowerCase(), v);
  lowerCache.set(exp, m);
  return m;
}

/**
 * 對查詢字串做展開：只動「純詞」token；語法 token（`+`/`-` 開頭、含 `# @ " * ,`）原樣保留。
 * 空白分隔的詞在 query 語法裡＝OR（optional、排序，query.ts），所以
 * 「聯集」＝把同族成員並排（同時查別稱）、「正名」＝換成族頭詞（權威正名）。
 */
export function expandQuery(q: string, exp: Expand, mode: 'union' | 'replace'): string {
  const parts = q.split(/\s+/).filter(Boolean);
  const out: string[] = [];
  for (const t of parts) {
    if (/^[+\-]/.test(t) || /[#@"*,]/.test(t)) { out.push(t); continue; }
    const g = exp.groupOf.get(t) ?? lowerOf(exp).get(t.toLowerCase());
    if (!g) { out.push(t); continue; }
    if (mode === 'replace') out.push(g[0]);
    else out.push(...g);
  }
  return out.join(' ');
}
