/**
 * 概念相關（`concept` 容器，rag-plan §0-7 / Phase D）。
 *
 * 外層容器 `concept`、block `data`＝未壓縮 UTF-8 JSON：
 *   { "v":1,
 *     "items": [ {"id":25,"canon":"釋迦牟尼佛","type":"person","w":2472}, … ],
 *     "related": [ [0,2752,2184,…], [1,…], … ],   // 與 items 同序（位置索引）；每列是該概念的 top-k 相關概念「位置」，含自身在首
 *     "weights_max": 2472 }
 * items 的 `w`＝該概念提及量；`type`＝person/place/concept…。related 由母區 build_aux 以
 * 「提及該概念的 u 单元向量質心兩兩餘弦」預計算（Phase B 後會再減所屬 `<書>` 均值＝§5-3 刷新）。
 *
 * 純查表（運行期零模型）：給一個概念取 top-k 相關，供側欄「概念雲／相關概念」。
 */
import type { AdbReader } from './adb';

export interface ConceptItem { id: number; canon: string; type: string; w: number; /** 語料實際出現的表面形（別稱優先）；點選搜索用 */ s?: string[] }
export interface Concept {
  v: number;
  items: ConceptItem[];
  related: number[][];
  weights_max: number;
  /** canon → items 下標（位置）。同名取首個。 */
  byCanon: Map<string, number>;
  /** items.id → 位置。 */
  byId: Map<number, number>;
}

const cache = new WeakMap<AdbReader, Concept | null>();

export async function loadConcept(r: AdbReader): Promise<Concept | null> {
  const hit = cache.get(r);
  if (hit !== undefined) return hit;
  const c = r.containers.get('concept');
  if (!c || c.count < 1) { cache.set(r, null); return null; }
  let cp: Concept | null = null;
  try {
    const d = JSON.parse(new TextDecoder('utf-8').decode(await r.readBlock('concept', 0)));
    const items: ConceptItem[] = Array.isArray(d?.items) ? d.items : [];
    const related: number[][] = Array.isArray(d?.related) ? d.related : [];
    const byCanon = new Map<string, number>();
    const byId = new Map<number, number>();
    items.forEach((it, i) => {
      if (it?.canon && !byCanon.has(it.canon)) byCanon.set(it.canon, i);
      if (it?.id !== undefined && !byId.has(it.id)) byId.set(it.id, i);
    });
    cp = { v: d?.v ?? 1, items, related, weights_max: d?.weights_max ?? 0, byCanon, byId };
  } catch { cp = null; }
  cache.set(r, cp);
  return cp;
}

export function hasConcept(r: AdbReader | null | undefined): boolean {
  return !!r?.containers.get('concept');
}

/** 某概念位置的 top-k 相關概念 items（去自身；related 若含首元素＝自身會略過）。 */
export function relatedConcepts(cp: Concept, pos: number, k = 8): ConceptItem[] {
  const row = cp.related[pos];
  if (!row) return [];
  const out: ConceptItem[] = [];
  for (const p of row) {
    if (p === pos) continue;
    const it = cp.items[p];
    if (it) { out.push(it); if (out.length >= k) break; }
  }
  return out;
}

/** 用查詢字串找概念位置（完全符合 canon；找不到回 -1）。可再餵 relatedConcepts。 */
export function conceptPosByName(cp: Concept, q: string): number {
  const t = q.trim();
  return cp.byCanon.get(t) ?? -1;
}

/** 列出提及量最高的 top-N 概念（做「概念雲」的預設集）。 */
export function topConcepts(cp: Concept, n = 60): ConceptItem[] {
  return cp.items.slice().sort((a, b) => (b.w || 0) - (a.w || 0)).slice(0, n);
}

/**
 * 點選概念→組檢索字串：canon ＋ 語料實際 surface（＋ expand 同族），空白分隔＝OR 排序。
 * 修復（作者 2026-12-03 實測）：陳燊/慧空東/喜馬拉雅山脈 等真條目書中只用別稱
 * （維東/慧空/大雪山），搜 canon 字面會 0 命中。
 */
export function conceptQuery(it: ConceptItem, extraGroup?: string[]): string {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const t of [it.canon, ...(it.s ?? []), ...(extraGroup ?? [])]) {
    if (t && !seen.has(t)) { seen.add(t); out.push(t); }
  }
  return out.join(' ');
}
