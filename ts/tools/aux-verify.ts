/**
 * aux-verify.ts — 驗證 `expand`／`concept` 容器已被 reader 模組正確讀取與運用（純查表、零模型）。
 * 用法: bun ts/tools/aux-verify.ts <adb-with-aux> [report.txt]
 * 也供 Phase B 後續複驗（換 u 鍵／去書均值版）使用。
 */
import { writeFileSync } from 'node:fs';
import { AdbEngine } from './adb-skill/engine';
import { loadExpand, hasExpand, expandTokens } from '../src/accelon26/expand';
import { loadConcept, hasConcept, relatedConcepts, conceptPosByName, topConcepts } from '../src/accelon26/concept';

const adb = process.argv[2];
const reportPath = process.argv[3];
if (!adb) { console.error('用法: aux-verify <adb> [report.txt]'); process.exit(2); }

const eng = await AdbEngine.open(adb);
const r = eng.reader;
const lines: string[] = [];
const p = (...a: unknown[]) => { const s = a.map(x => typeof x === 'string' ? x : JSON.stringify(x)).join(' '); lines.push(s); console.log(s); };

p('adb =', adb);
p('containers =', [...r.containers.keys()].join(','));

// --- expand ---
const ex = await loadExpand(r);
p('\n[expand] has=', hasExpand(r), 'map keys=', ex ? Object.keys(ex.map).length : 0, 'group surfaces=', ex ? ex.groupOf.size : 0);
if (ex) {
  // 找一個含 ≥2 別名的 CJK 頭詞做示範
  const key = Object.keys(ex.map).find(k => /[㐀-鿿]/.test(k) && (ex.map[k]?.length ?? 0) >= 2);
  if (key) {
    p('  sample 頭詞 =', key, '→ 別名 =', ex.map[key].join(' / '));
    p('  union([頭詞])   =', expandTokens([key], ex, 'union').join(' | '));
    p('  replace([別名0]) =', expandTokens([ex.map[key][0]], ex, 'replace').join(' | '));
  } else p('  （沒有含≥2別名的 CJK 頭詞可示範）');
}

// --- concept ---
const cp = await loadConcept(r);
p('\n[concept] has=', hasConcept(r), 'items=', cp?.items.length, 'related rows=', cp?.related.length, 'weights_max=', cp?.weights_max);
if (cp) {
  // 確認 related 是否「位置索引＋含自身首位」
  const selfFirst = cp.related.slice(0, 50).filter((row, i) => row[0] === i).length;
  p('  related[i][0]===i 命中(前50) =', selfFirst, '/', Math.min(50, cp.related.length), '→ 位置索引' + (selfFirst > 40 ? '成立' : '需改 id 索引'));
  const pos = cp.byCanon.get('釋迦牟尼佛') ?? cp.byId.get(25) ?? 0;
  p('  items[pos] =', cp.items[pos]);
  p('  relatedNames(pos,8) =', relatedConcepts(cp, pos, 8).map(x => `${x.canon}(${x.type},${x.w})`).join(' , '));
  p('  topConcepts(10) =', topConcepts(cp, 10).map(x => `${x.canon}:${x.w}`).join(' , '));
  p('  conceptPosByName("彌勒") =', conceptPosByName(cp, '彌勒'));
}

p('\nDONE');
if (reportPath) writeFileSync(reportPath, lines.join('\n') + '\n', 'utf-8');
process.exit(0);
