/**
 * 搜尋 scheme／左欄分頁：目錄樹、名詞、頻次（全文）、原書分頁、西文。
 *
 * Split out of viewer.ts (ACCELON26-HANDOVER 3.2). Shared state is read from
 * ./viewer and the other split modules as ESM live bindings; a module OWNS the
 * state it declares, and other modules get/set it through that module's exports.
 */
import { $, altKey, currentFile, currentSource, displayName, docs, escapeHtml, fmtBytes, fmtInt, jumpToAdbLine, mapper, mods, newTabKey, openFile, opening, reader, session, setStatus, tokens } from './viewer';
import { advanced, showTab } from './ui';
import { showToken } from './panes';
import { paintTreeActive, revealHit, treeRowClasses } from './link';
import { findCharPosition, jumpPageCite, jumpTaishoCite, openCharPosition, parseCharPosition, parseTaishoCite } from './xref';
import { parsePageCite } from './page-cite';
import { pageAliasForms, pageAliasMissing, pageIdFromQuote } from './page-alias';
import { parseNoteQuery } from './note-label';
import { jumpToNote } from './notes';
import { dbNameCandidates } from './dbs';
import { anchorVa } from './page-text';
import { setJumpRange } from './jump-band';
import { renderChunked } from './lazy-list';
import { renderAllVirtualRows, renderVirtual, scrollVirtualToIndex } from './virtual-list';
import { lastResult, runSearch, showNodeHits, snippetScope } from './summary';
import { parseQuery, namePattern } from './query';
import { variantNamePattern, variantSearchOn } from './variants';
import { computeTierContext, labelDepthIndex, setTierContext, tagChromaIndex, tierContext } from './render_accelon3';
import { tagColorOf } from './tag-style';
import { diffPage, findSession, onEditsChange, sourceKey } from './edit-session';
import { decodeXmlEntities } from '../xml-entities';
import { GLOSS_LANG_BADGE, GLOSS_LANG_NAME, foldGlossary, hasGlossary, loadGlossary, matchGlossaryAt } from './glossary';
import { hasConcept, loadConcept, relatedConcepts, conceptQuery, type ConceptItem } from './concept';
import { loadExpand } from './expand';


function editSessionNow() {
  return currentSource ? findSession(sourceKey(currentSource)) : undefined;
}

/**
 * The DEEPEST tree node for each actually changed line.
 *
 * A page edit covers ~200 lines, which may contain many child nodes; marking by
 * realm overlap painted every child (and all ancestors). Here each changed line
 * is mapped to its owning node, so only the edited node is red.
 */
function editedNodeVas(es: ReturnType<typeof editSessionNow>): Set<number> {
  const out = new Set<number>();
  if (!es || !es.edits.size) return out;
  const v = mapper?.linesVirtual;
  if (!v || !v.length) return out;
  for (const e of es.edits.values()) {
    for (const c of diffPage(e).changes) {
      const line = Math.max(0, Number(c.line) || 0);
      const va = line > 0 ? (v[line - 1] ?? 0) + 1 : 0;
      const node = nodeContainingVa(va);
      if (node) out.add(node.va);
    }
  }
  return out;
}

/** directory tree state (one entry per `<樹>` declaration) */
interface DirTree {
  tree: SearchTree;
  roots: TreeNode[];
  nodes: number;
  labels: Map<number, string>;
  open: Set<number>;
  /** child VA -> parent VA, for lighting the ancestors of the scroll cursor */
  parentOf: Map<number, number>;
  loaded: boolean;
  /** R5 惰性建：佔位槽「正在建」旗標，避免連點重入（roots 仍空時用） */
  builting?: boolean;
  /** 這棵樹是哪一個庫建的（dbname）；換庫後絕不能拿上一庫的樹來畫（2026-11-06） */
  db: string;
}

let dirTrees: DirTree[] = [];

/** 目錄樹全部節點的 DFS 順序（上一頁／下一頁跨節點時用；建樹時順便填好） */
let dirOrder: TreeNode[] = [];

/** where the background directory-tree build spends its time (diagnostics) */
let treePhases: Record<string, number> = {};

let dirActive = 0;

let dirError = '';

let dirLoading = false;

/**
 * 目錄樹的「世代」（2026-11-06）：換庫時 +1，還在跑的那一輪看到世代變了就把結果丟掉。
 * 沒有這個的話，A 庫的樹建到一半、B 庫被打開，A 的結果會 push 進 B 的 dirTrees，
 * 左欄就會停在 A 的目錄，直到切換資料庫才恢復。
 */
let scopesGen = 0;

// ------------------------------------------------------------------ directory tree
/**
 * Load the `<樹>` trees: tier instances, then the nesting. Labels are filled in
 * once per tree (a label means walking source text for an `n=` child tag, since
 * yinshun has no `書.n` attribute). One `<樹>` declaration becomes one tab.
 */
/**
 * Per-tag label table, taken from the CONTAINERS instead of the source.
 *
 * A label used to cost a VA→PA walk per node (`mapper.nodeLabel`), and fgdict's
 * folio tree has 6,966 instances — that walk was the ~1 s delay before the 名詞
 * pane could appear. The values are already stored: `caches/<tag>` in instance
 * order (fgdict's 書 = 7 book titles), else the `<tag>.n` / `<tag>.id` attribute
 * table (fgdict's 頁.n = the 6,959 page labels). Both cost ONE container read, so
 * the source walk is kept only as the last resort (yinshun stores neither).
 */
const labelTables = new Map<string, { vas: number[]; names: string[] } | null>();

async function labelTableFor(tag: string): Promise<{ vas: number[]; names: string[] } | null> {
  const known = labelTables.get(tag);
  if (known !== undefined) return known;
  const vas = await tagVas(tag);
  let names = vas.length ? await reader!.cachedStrings(tag) : [];
  if (names.length !== vas.length) {
    for (const attr of ['n', 'w', 'id']) {
      const m = await loadInstanceAttrs(reader!, tag, attr);
      if (!m.size) continue;
      names = vas.map((_, i) => m.get(i) ?? '');
      if (names.some(Boolean)) break;
    }
  }
  // Always keep the VA list: when the values are not stored (yinshun has neither
  // `caches/<tag>` nor `<tag>.n`), the caller resolves the label from the LINE TABLE
  // with `wrappedText` — one line read instead of `nodeLabel`'s VA walk (~150 µs).
  const table = vas.length ? { vas, names: names.length === vas.length ? names : [] } : null;
  labelTables.set(tag, table);
  return table;
}

/**
 * One node's label: the stored table first, then the text its tag wraps (read from
 * the LINE TABLE — \`nodeLabel\` walks the VA space and costs ~150 µs per node).
 */
async function labelFor(tag: string, va: number, vaEnd: number): Promise<string> {
  const table = await labelTableFor(tag);
  if (table) {
    const i = lowerBound(table.vas, va);
    if (table.vas[i] === va && table.names[i]) {
      const cached = table.names[i];
      // 有些庫把 `塊 id="w019952"` 也存進 caches；流水號不是標題，改用內文。
      // （lex：74,219 塊的目錄若顯示 w074219，等於沒有名字。）
      if (!/^[a-z]{1,2}\d{3,}$/i.test(cached)) return cached;
    }
    const wrapped = await wrappedText(tag, va, table.vas);
    if (wrapped) return wrapped;
  }
  return (await mapper!.nodeLabel(va, vaEnd)) || '';
}

/**
 * `<樹>` element text per database (VA → caption), read once.
 *
 * Keyed by READER: VA numbers are per database, so a shared Map would hand one
 * database another's caption after a switch.
 */
const treeCaptions = new WeakMap<object, Map<number, string>>();

function captionCache(): Map<number, string> {
  if (!reader) return new Map();
  let m = treeCaptions.get(reader);
  if (!m) { m = new Map(); treeCaptions.set(reader, m); }
  return m;
}

/**
 * Fill `SearchTree.caption` from the `<樹>…</樹>` element text.
 *
 * The author's pane name (`ss.caption := removetag(getnNodeValue(dn))`); `s=` cannot
 * express it — taisho's seven trees are 經目／書名／分書頻次／分卷／分卷頻次／西文／
 * 反連結, and two pairs of them share the same `s=`. Costs one line read per
 * declaration, all of them in the first source block.
 */
async function fillTreeCaptions(trees: SearchTree[]): Promise<void> {
  if (!mapper || !reader) return;
  const cache = captionCache();
  const missing = trees.filter((t) => !cache.has(t.va));
  if (missing.length) {
    const vas = await tagVas('樹');
    for (const t of missing) {
      let cap = '';
      try { cap = await wrappedText('樹', t.va, vas, 24); } catch { /* leave empty */ }
      cache.set(t.va, cap);
    }
  }
  for (const t of trees) if (t.caption === undefined) t.caption = cache.get(t.va) ?? '';
}

async function loadDirectoryTrees() {
  // Guard against a second call: openFile can be re-entered (e.g. a drop while a
  // load is still running) and re-running would discard the trees already built.
  if (dirTrees.length) return;
  if (!reader) return;
  if (dirLoading) return;
  dirLoading = true;
  const gen = scopesGen;
  const tTree0 = performance.now();
  const phase: Record<string, number> = { trees: 0, load: 0, build: 0, instances: 0 };
  treePhases = phase;
  const declared = session?.trees?.length ? session.trees : await loadTrees(reader);
  // 分頁名＝`<樹>` 自己的文字（作者：`ss.caption := removetag(getnNodeValue(dn))`）。
  await fillTreeCaptions(declared);
  // Only the 目錄 pane's own tree is built — it is the last consumer. The search
  // grouping reads the indexer's own string tables now (search.ts groupNames →
  // caches/<tag>), so nothing else needs a walked tree. A database without `s="*"`
  // has no 目錄 pane at all, and per the author (2026-10 「可以拿掉背景建樹」) nothing
  // is built for it: fgdict's 88k tree instances were ~160 ms of background work for
  // a pane that cannot be opened.
  // the 目錄 pane is the EXACT `s="*"` tree (syncTreeTabs: /^\*$/); `*u=文` / `*詞`
  // are 頻次／全文 panes with their own scopes and never enter dirTrees
  const wanted = declared.filter((t) => /^\*$/.test(t.scope) && t.tiers.length > 0);
  if (!wanted.length) {
    dirTrees = [];
    dirActive = -1;
    phase.skipped = 1;          // diagnostics: nothing to build for this database
    syncTreeTabs();
    phase.trees = performance.now() - tTree0;
    treePhases = phase;
    dirLoading = false;
    return;
  }
  // R5（惰性建樹）：先為每棵 wanted 佔位一個 DirTree（roots 空、loaded=false），
  // 於是 #dirPick 立刻列滿全部 s="*" 樹；只把「選中的第 0 棵」實際建好，
  // 其餘等切到該棵時由 ensureDirTree(i) 惰性建（見 buildDirTreeSlot）。
  dirTrees = wanted.map((t) => ({
    tree: t, roots: [], nodes: 0, labels: new Map<number, string>(), open: new Set<number>(),
    parentOf: new Map<number, number>(), loaded: false, db: reader?.header.dbname ?? '',
  }));
  dirActive = dirTrees.length ? 0 : -1;
  await buildDirTreeSlot(0, phase);
  if (gen !== scopesGen) { dirLoading = false; return; }
  // Every entry built above IS a full-text (`s="*"`) tree: 頻次 and 西文 have their own
  // panes driven by their own scopes and never look at dirTrees.
  dirActive = dirTrees.length ? 0 : -1;
  // 內文渲染要知道「每個標籤在第幾層」與「樹有幾層」——從剛建好的樹算一次（有界走訪）。
  setTierContext(dirTrees.length
    ? computeTierContext(dirTrees[0].roots, 20000, dirTrees[0].tree.tiers) : null);
  // 文件順序（DFS）：上一頁／下一頁在邊界時要跳到「上／下一個 text node」
  dirOrder = dirTrees.length ? [...iterNodes(dirTrees[0].roots)] : [];
  syncTreeTabs();
  // Render only when the 目錄 pane exists AND is on screen. fgdict declares no
  // `s="*"` (so the tab is hidden) and its folio tree holds 88k instances: building
  // those rows into a hidden pane cost ~6 s of the main thread. The pane renders
  // lazily, when the reader switches to it.
  const tRender = performance.now();
  phase.rendered = dirPaneShown() ? 1 : 0;
  if (phase.rendered) await renderDirTree();
  phase.render = performance.now() - tRender;
  phase.trees = performance.now() - tTree0;
  treePhases = phase;
  dirLoading = false;
}

/**
 * R5：真正建 wanted[i] 這一棵，寫回 dirTrees[i] 佔位槽（roots 原本是空）。冪等：
 * 已建（roots 非空）或正在建（builting）就直接返回。原本內嵌在 loadDirectoryTrees 的
 * for 迴圈主體，抽出後「開庫建第 0 棵」與「切頁籤惰性建其餘」共用同一份。
 */
async function buildDirTreeSlot(i: number, phase: Record<string, number>): Promise<void> {
  const slot = dirTrees[i];
  if (!slot || slot.roots.length || slot.builting) return;
  if (!slot.tree.tiers.length) return;
  slot.builting = true;
  const gen = scopesGen;
  const t = slot.tree;
  try {
    const firstTag = t.tiers[0] ?? '';
    const firstVas = firstTag ? await tagVas(firstTag) : [];
    const firstNames = firstTag && reader ? await reader.cachedStrings(firstTag) : [];
    const namesOk = firstNames.length > 0 && firstNames.length === firstVas.length;
    const tLoad = performance.now();
    const instances = await loadTree(reader!, t, {
      entryLabelsOnly: true,
      label: async (va, vaEnd, _attrs, tag) => {
        if (namesOk) {
          const k = lowerBound(firstVas, va);
          if (firstVas[k] === va && firstNames[k]) return firstNames[k];
        }
        return labelFor(tag, va, vaEnd);
      },
    });
    phase.load += performance.now() - tLoad;
    phase.instances += instances.length;
    if (gen !== scopesGen) return;                        // 建到一半換庫：丟掉
    if (!instances.length) return;
    const tBuild = performance.now();
    const roots = buildTree(instances);
    if (namesOk) {
      for (const node of iterNodes(roots)) {
        if (node.tag !== firstTag) continue;
        const k = lowerBound(firstVas, node.va);
        if (firstVas[k] === node.va && firstNames[k]) node.label = firstNames[k];
      }
    }
    await fillCachedLabels(roots);
    try {
      await resolveSemanticLabels(roots);
      repairSemanticTree(roots);
    } catch (e) {
      console.warn('semantic tree repair failed', e);
    }
    const byTag = new Map<string, string[]>();
    for (const node of iterNodes(roots)) {
      const list = byTag.get(node.tag) ?? [];
      list.push(node.label || `#${node.index}`);
      byTag.set(node.tag, list);
    }
    if (mapper) for (const [tag, labels] of byTag) mapper.treeLabels.set(tag, labels);
    const parentOf = new Map<number, number>();
    for (const n of iterNodes(roots)) for (const c of n.children) parentOf.set(c.va, n.va);
    phase.build += performance.now() - tBuild;
    if (gen !== scopesGen) return;                        // 換庫了：這一棵也不要
    slot.roots = roots;
    slot.nodes = countNodes(roots);
    slot.parentOf = parentOf;
    slot.loaded = false;
  } finally {
    slot.builting = false;
  }
}

/** R5：惰性建某棵目錄樹（尚未建才建）。#dirPick 切樹、renderDirTree 之前調用。 */
export async function ensureDirTree(i: number): Promise<void> {
  const d = dirTrees[i];
  if (!d || d.roots.length) return;
  await buildDirTreeSlot(i, treePhases);
}

/**
 * 用 `caches/<tag>`（索引器存好的字串表）補齊還沒解名字的節點。
 *
 * 目錄樹只先解第一層（`entryLabelsOnly`），深層的名字等畫到那一列才解。可是
 * breadcrumb、「同層」選單與搜尋分組都會碰到沒畫到的節點，那時標籤就是空的
 * （顯示成 `#136`）。有快取表就一次補滿：一個容器解析換 570 個名字，比回讀
 * source 便宜得多。沒有表就維持惰性解名。
 */
async function fillCachedLabels(roots: TreeNode[]): Promise<void> {
  if (!reader) return;
  const byTag = new Map<string, TreeNode[]>();
  let missing = 0;
  for (const node of iterNodes(roots)) {
    if (!node.label) missing++;
    const list = byTag.get(node.tag);
    if (list) list.push(node);
    else byTag.set(node.tag, [node]);
  }
  if (!missing) return;
  for (const [tag, nodes] of byTag) {
    if (!nodes.some((n) => !n.label)) continue;
    if (nodes.length > 5000) continue;           // 大庫不為了沒人看的節點花這個記憶體
    let names: string[];
    let vas: number[];
    try {
      names = await reader.cachedStrings(tag);
      vas = await tagVas(tag);
    } catch {
      continue;
    }
    if (!names.length || names.length !== vas.length) continue;
    for (const node of nodes) {
      if (node.label) continue;
      const i = lowerBound(vas, node.va);
      if (vas[i] === node.va && names[i]) node.label = names[i];
    }
  }
}

function countNodes(ns: TreeNode[]): number {  let n = 0;
  for (const x of ns) n += 1 + countNodes(x.children);
  return n;
}

/**
 * The left column's tabs are declared by the database's `<樹>` tags — one pane per
 * SCOPE KIND, captioned with the `<樹>` element's own text:
 *
 *   s="*"          → 目錄        the tier tree + full-text search
 *   s="$詞"        → 名詞        the `<詞>` instances as a term list (dictionary lookup)
 *   s="*u=文"      → 頻次        hits per `<tag u="文">` segment, sorted by count
 *   s="*詞"        → 全文        hits per `<詞>` segment (tag-name segment)
 *   s="頁.n"       → 原書分頁    the `<頁>` instances labelled by their `n` attribute
 *   s="~00602000"  → 西文        the codepoint slice
 *
 * A database that declares fewer trees gets fewer tabs, and the first available one
 * becomes the active pane (fgdict has no `s="*"` tree, so it lands on 名詞).
 *
 * Two declarations can share a kind — taisho's 經目 + 分卷 are both `s="*"`, its
 * 分書頻次 + 分卷頻次 are `*書`/`*卷`. One pane cannot show both at once, so the pane
 * gets a picker (syncTreePickers); the declarations are never silently dropped.
 */
const DEFAULT_TAB_LABEL: Record<string, string> = {
  dir: '目錄', terms: '名詞', freq: '頻次', folio: '原書分頁', latin: '西文', map: '高麗⇄大正',
};

function syncTreeTabs() {
  // `m="taisho"`／`m="goryeo"`：不是內文階層，而是「高麗藏 ⇄ 大正藏 對照」分頁
  // （goryeo_taisho.adb，2026-10-30）。
  const kindOf = (tree: SearchTree): string => {
    if (tree.map) return 'map';
    const scope = tree.scope;
    if (/^\*$/.test(scope)) return 'dir';
    if (/^\$/.test(scope)) return 'terms';
    if (/^\*u=/.test(scope) || /^\*[^u]/.test(scope)) return 'freq';
    if (/^~/.test(scope)) return 'latin';
    if (/^[^*/~$]+\.[^.]+$/.test(scope)) return 'folio';
    return '';
  };
  // The tab set comes from the `<樹>` DECLARATIONS, which are known immediately —
  // the instances behind them (and their labels) are built in the background. So the
  // reader's pane can appear at once instead of waiting for the tree to finish.
  // It must be the DECLARATIONS and not `dirTrees`: that array only ever holds the
  // `s="*"` trees, so taking the tab set from it hid every other pane the moment the
  // background build finished (taisho declares 7 trees and showed only 目錄).
  const declared = (session?.trees ?? []) as SearchTree[];
  const src = declared.length ? declared : dirTrees.map((d) => d.tree);
  // 沒有 `s="*"` 的庫（例如 goryeo_taisho 只有 `m="taisho"`）不會跑 loadDirectoryTrees，
  // 分頁名就永遠是預設值。這裡補讀 `<樹>` 的文字（每個 VA 只讀一次），讀完再排一次分頁。
  // 沒有 reader／mapper 時不要排（fillTreeCaptions 會直接返回，排了會無限重試）。
  const needCaption = reader && mapper ? declared.filter((t) => t.caption === undefined) : [];
  if (needCaption.length) {
    void fillTreeCaptions(needCaption).then(() => syncTreeTabs()).catch(() => { /* 名稱退回預設 */ });
  }
  const present = new Map<string, { scope: string; caption: string; map: string }>();   // kind -> first declaration
  for (const t of src) {
    const k = kindOf(t);
    if (k && !present.has(k)) present.set(k, { scope: t.scope, caption: t.caption ?? '', map: t.map ?? '' });
  }
  for (const kind of ['dir', 'terms', 'freq', 'folio', 'latin', 'map']) {
    const hit = present.get(kind);
    const btn = $(`#colLeft .tabBtn[data-tab="${kind}"]`) as HTMLButtonElement | null;
    if (!btn) continue;
    btn.hidden = !hit;
    if (hit) {
      // `*u=…` counts hits per attribute segment (頻次), `*tag` per tag (全文) — but
      // the declared `<樹>` text wins when it has one (taisho: 分書頻次)
      btn.textContent = hit.caption
        || (kind === 'freq' ? (/^\*u=/.test(hit.scope) ? '頻次' : '全文') : DEFAULT_TAB_LABEL[kind]);
      btn.title = (hit.map ? 'm="' + hit.map + '"' : 's="' + hit.scope + '"') + (hit.caption ? '｜' + hit.caption : '');
    }
  }
  // 詞彙（2026-10-31）：庫裡有 glossary 容器才出現
  const glossBtn = $('#colLeft .tabBtn[data-tab="glossary"]') as HTMLButtonElement | null;
  if (glossBtn) glossBtn.hidden = !hasGlossary(reader);
  // 相關概念（2026-12-03）：庫裡有 concept 容器才出現
  const conceptBtn = $('#colLeft .tabBtn[data-tab="concept"]') as HTMLButtonElement | null;
  if (conceptBtn) conceptBtn.hidden = !hasConcept(reader);
  // 跳至（作者 2026-11-01）：有樹時，功能併進第一個目錄分頁的搜尋框
  //（搜尋找不到才試頁 id／位置語法）；完全沒有任何樹的庫才留獨立「跳至」分頁。
  const jumpBtn = $('#colLeft .tabBtn[data-tab="jump"]') as HTMLButtonElement | null;
  const jumpAlone = present.size === 0 && hasPageTags();
  if (jumpBtn) {
    jumpBtn.hidden = !jumpAlone;
    if (jumpAlone) jumpBtn.title = '依 <頁 id> 跳到某一頁（例：49p15、20p0065a）';
  }
  syncTreePickers(declared);
  // keep the active tab sane: a dictionary opens on 名詞（`$詞`）first, then 目錄
  const active = $('#colLeft .tabBtn.active') as HTMLButtonElement | null;
  if (!active || active.hidden) {
    const first = ['terms', 'dir', 'freq', 'folio', 'latin', 'map'].find((k) => present.has(k))
      ?? (jumpAlone ? 'jump' : undefined);
    if (first) showTab(first, 'left');
  }
}

/**
 * Pickers for the panes whose kind is declared more than once.
 *
 *   #dirPick   every `s="*"` tree that produced instances（taisho：經目／分卷）
 *   #freqPick  every `*…` tree（taisho：分書頻次／分卷頻次）
 *
 * Both stay hidden when the database declares only one, so 13j／yinshun／fgdict look
 * exactly as they did.
 */
function syncTreePickers(trees: SearchTree[]) {
  const dirWrap = $('#dirPickWrap') as HTMLElement | null;
  const dirSel = $('#dirPick') as HTMLSelectElement | null;
  if (dirWrap && dirSel) {
    dirWrap.hidden = dirTrees.length < 2;
    if (dirTrees.length > 1) {
      dirSel.innerHTML = dirTrees
        .map((d, i) => `<option value="${i}"${i === dirActive ? ' selected' : ''}>${escapeHtml(d.tree.caption || d.tree.scope)}</option>`)
        .join('');
    }
  }
  const freqWrap = $('#freqPickWrap') as HTMLElement | null;
  const freqSel = $('#freqPick') as HTMLSelectElement | null;
  if (freqWrap && freqSel) {
    const list = trees.filter((t) => /^\*./.test(t.scope));      // `*u=文` / `*書`, not the bare `*`
    freqWrap.hidden = list.length < 2;
    if (list.length > 1) {
      if (freqTree < 0) freqTree = trees.indexOf(list[0]);
      freqSel.innerHTML = list
        .map((t) => `<option value="${trees.indexOf(t)}"${trees.indexOf(t) === freqTree ? ' selected' : ''}>${escapeHtml(t.caption || t.scope)}</option>`)
        .join('');
    }
  }
}

/** 目錄 pane: switch to another `s="*"` tree of the same database（taisho 的 分卷） */
export async function selectDirTree(i: number): Promise<void> {
  if (i < 0 || i >= dirTrees.length || i === dirActive) return;
  await ensureDirTree(i);                                 // R5：佔位槽可能還沒建
  if (i !== dirActive) dirActive = i;                     // ensure 期間可能已切過
  const d = dirTrees[i];
  if (!d) return;
  setTierContext(computeTierContext(d.roots, 20000, d.tree.tiers));
  dirOrder = [...iterNodes(d.roots)];
  void renderDirTree();
}

/** 頻次 pane: switch to another `*…` tree of the same database */
export function selectFreqTree(i: number) {
  const trees = session?.trees ?? [];
  if (i < 0 || i >= trees.length || !/^\*./.test(trees[i].scope)) return;
  freqTree = i;
  void renderFreq();
}

/**
 * Hits inside a node's realm `[from, to)`.
 *
 * `phraseMatch` returns the hits in ascending VA order, so the first index is a
 * binary search and the count is a short forward scan — cheap enough to run for
 * every rendered row.
 */
function realmHits(from: number, to: number): number {
  const hits = lastResult?.hits;
  if (!hits?.length) return 0;
  // hits are VA-ascending, so the count is the difference of two lower bounds —
  // a node with thousands of hits must not cost a scan on every rendered row
  const lower = (v: number) => {
    let lo = 0, hi = hits.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (hits[mid].va < v) lo = mid + 1; else hi = mid;
    }
    return lo;
  };
  return lower(to) - lower(from);
}

/**
 * Can the badges be counted EXACTLY?
 *
 * Only when the result list was cut off at `maxHits` AND the query is a single clause
 * (`+`／`−`／`*` are resolved by `rankClauses`, whose counts cannot be recomputed from
 * the posting lists alone). When the list is complete, `realmHits` is already exact
 * and costs nothing.
 */
function exactCounting(): boolean {
  const res = lastResult;
  return !!res && !!session && !!res.truncated && !res.multi;
}

/** realm counts for the CURRENT query, counted from the posting lists */
const realmCounts = new Map<string, number>();
let realmTotal = -1;
let realmQuery = '';

function realmKey(from: number, to: number): string {
  return (lastResult?.query ?? '') + '|' + from + '|' + to;
}

/** sync read of an already counted realm (the render pass fills it in `prepare`) */
function cachedRealmCount(from: number, to: number): number {
  const n = realmCounts.get(realmKey(from, to));
  if (n !== undefined) return n;
  // not prepared yet (a row mounted outside the prepare slice): fall back to the
  // list, which is an undercount but never a lie about *where* hits are
  return realmHits(from, to);
}

/** exact hit count of `[from, to)` (memoised per query) */
async function realmCount(from: number, to: number): Promise<number> {
  const res = lastResult;
  if (!res || !session) return 0;
  if (realmQuery !== res.query) { realmCounts.clear(); realmTotal = -1; realmQuery = res.query; }
  const key = realmKey(from, to);
  const hit = realmCounts.get(key);
  if (hit !== undefined) return hit;
  const stat = await session.rangeStats(res.query, from, to);
  // a newer query may have won while we counted: do not poison the new cache
  if (lastResult !== res) return stat.count;
  realmCounts.set(key, stat.count);
  if (realmCounts.size > 20000) realmCounts.clear();
  return stat.count;
}

/** total hits of the current query (exact when it was truncated) */
async function searchTotal(): Promise<number> {
  const res = lastResult;
  if (!res) return 0;
  if (!res.truncated || res.multi) return res.hits.length;
  if (realmQuery !== res.query) { realmCounts.clear(); realmTotal = -1; realmQuery = res.query; }
  if (realmTotal >= 0) return realmTotal;
  const stat = await session!.rangeStats(res.query, 0, reader?.header.maxBlockOffset ?? 0);
  if (lastResult === res) realmTotal = stat.count;
  return stat.count;
}

/**
 * Hits of the current query — the EXACT number when the result list was truncated
 * (taisho 佛: 567,678, not 5,000). Diagnostics/tests read it through `state()`.
 */
export function hitTotal(): number {
  if (!lastResult) return 0;
  return realmTotal >= 0 && realmQuery === lastResult.query ? realmTotal : lastResult.hits.length;
}

/** Compact directory tree: 30% colours per depth, no growing whitespace. */
/**
 * The graded hit badge, shared by the tree (<`tCount`>) and the 頻次／全文 list.
 *
 * Graded by BOTH the share of the whole result and the absolute count, so the
 * heaviest nodes shout and a big number never looks small.
 */
function hitBadge(count: number, total: number, where = '', hint = '', asButton = false): string {
  const share = total ? count / total : 0;
  const shareTier = share >= 0.3 ? 4 : share >= 0.1 ? 3 : share >= 0.03 ? 2 : 1;
  const absTier = count >= 1000 ? 4 : count >= 300 ? 3 : count >= 50 ? 2 : 1;
  const tier = Math.max(shareTier, absTier);
  const big = count >= 1000 ? ' big' : '';
  const title = `${where}${fmtInt(count)} 筆命中（占全體 ${(share * 100).toFixed(1)}%${hint}；點一下跳到第一筆）`;
  // 目錄樹的命中數要像按鈕（作者 2026-10-29：純數字不直觀，讀者不知道可以點）；
  // 頻次／全文清單是整列可點，就不加按鈕外框。
  return `<span class="tCount hit t${tier}${big}${asButton ? ' tBtn' : ''}" title="${title}">${fmtInt(count)}</span>`;
}

/**
 * The 目錄 pane exists only for a database that declares s="*" (fgdict declares none and
 * lands on 名詞 instead). Without it there is no 目錄樹 to show — and per the author
 * (2026-10) none should be built into the DOM at all.
 */
export function dirPaneShown(): boolean {
  const btn = $('#colLeft .tabBtn[data-tab="dir"]') as HTMLElement | null;
  return !!btn && !btn.hidden && getComputedStyle(btn).display !== 'none';
}

async function renderDirTree(): Promise<void> {
  const box = $('#dirTree');
  // 換庫的保險（2026-11-06）：手上的樹若是上一庫建的，絕不能拿來畫——
  // 清掉重建，免得左欄停在上一本的目錄（切換資料庫才會恢復）。
  if (reader && dirTrees.length && dirTrees[0].db !== reader.header.dbname) {
    resetScopes();
    void loadDirectoryTrees();
  }
  // 沒有 s="*" 就沒有目錄樹：面板本來就藏著，連列都不必掛進 DOM。
  // 清空是為了不讓上一個資料庫的列留在裡面（萬一之後有誰把它揭露出來）。
  if (!dirPaneShown()) {
    box.innerHTML = '';
    const head0 = $('#dirMeta');
    if (head0) head0.textContent = '';
    return;
  }
  await ensureDirTree(dirActive);                         // R5：佔位槽可能還沒建
  const d = dirTrees[dirActive];
  if (!d || !mapper) {
    if (reader && !dirLoading && !dirTrees.length) void loadDirectoryTrees();
    box.innerHTML = dirLoading
      ? '<p class="dim">目錄樹建立中…（讀取各層標籤）</p>'
      : '<p class="dim">此庫沒有 <code>&lt;樹&gt;</code> 宣告。</p>';
    return;
  }
  const rows = flattenTree(d.roots, (n) => d.open.has(n.va));
  d.loaded = true;
  const editedSet = editedNodeVas(editSessionNow());
  // While a search is active the badge is ALWAYS the hit count of this node's realm
  // (`[va, vaEnd)`) — the same number whether the node is open or collapsed. The
  // child count is only shown when there is no search to report on.
  const searching = !!lastResult;
  // The result list holds at most 5,000 hits (a PREFIX in VA order — taisho 佛 occurs
  // 567,678 times, so the list stops at VA 954,553 and 55 of 56 冊 would read 0).
  // The realm's count therefore comes from the posting lists (`rangeStats`), which is
  // also what the 命中數 badge promises (HANDOVER §4 五).
  const exact = exactCounting();
  const totalHits = exact ? await searchTotal() : (lastResult?.hits.length ?? 0);
  // 74,219 個塊的目錄不能全部掛進 DOM（作者 2026-11-02）：用固定列高的
  // 虛擬捲動，只掛視窗附近；標籤只為視窗內的列解讀（`prepare`）。
  await renderVirtual(box, rows, {
    // Labels are resolved for the ROWS BEING DRAWN (the entry tier first, a node's
    // children when it is expanded) instead of for every node up front.
    prepare: async (slice) => {
      for (const r of slice) {
        const n = r.node;
        if (exact) await realmCount(n.va, n.vaEnd);
        if (d.labels.has(n.va)) continue;
        n.label = n.label || (await labelFor(n.tag, n.va, n.vaEnd));
        d.labels.set(n.va, n.label);
      }
    },
    html: (r) => {
      const n = r.node;
      const open = d.open.has(n.va);
      const twisty = r.hasChildren ? (open ? '▾' : '▸') : '·';
      // 打開的節點（▾）用亮字色，才不會和收合的 ▸ 混在一起（作者 2026-11-06）
      const twistyCls = r.hasChildren && open ? 'tTwisty open' : 'tTwisty';
      const hits = searching ? (exact ? cachedRealmCount(n.va, n.vaEnd) : realmHits(n.va, n.vaEnd)) : 0;
      let badge = '';
      if (searching) {
        if (hits > 0) badge = hitBadge(hits, totalHits, '此節點範圍內 ', '；點一下顯示這些命中', true);
      } else if (r.hasChildren && !open) {
        badge = `<span class="tCount">${fmtInt(n.children.length)}</span>`;
      }
      const edited = editedSet.has(n.va);
      // 目錄的縮進（作者 2026-11-15 晚）：19 層科判疊好之後，光靠色點看不出
      // 誰是誰的孩子——每一層縮 5px（最多 16 層，免得把目錄擠成一條窄縫）。
      // 只有一兩層的庫幾乎看不出差別。
      const indent = 4 + Math.min(n.depth, 16) * 5;
      // 游標的 current／ancestor 直接長進列裡（作者 2026-11-05）：目錄是虛擬捲動，
      // 捲動後重掛的列若只靠 paintTreeActive() 事後補 class，捲過去就掉了。
      return `<div class="tRow${edited ? ' edited' : ''}${open ? ' open' : ''}${treeRowClasses(n.va)}" data-va="${n.va}" style="padding-left:${indent}px">
      <span class="${twistyCls}">${twisty}</span>
      <span class="tDot" style="background:${depthColor(n.depth, n.tag, d.labels.get(n.va) || '')}"></span>
      <span class="tTag">${escapeHtml(n.tag)}</span>
      <span class="tName">${escapeHtml(d.labels.get(n.va) || '#' + n.index)}</span>
      ${badge}
    </div>`;
    },
    bind: (el, r) => {
      const node = r.node;
      const va = node.va;
      const hasKids = !!node.children.length;
      const setOpen = (open: boolean) => {
        if (open) {
          d.open.add(va);
        } else {
          // Collapsing closes the WHOLE branch: otherwise an expanded subtree pops
          // back open the next time this node is expanded.
          d.open.delete(va);
          for (const x of iterNodes(node.children)) d.open.delete(x.va);
        }
        void renderDirTree();
      };
      const openAll = () => {
        for (const x of iterNodes(node.children)) d.open.add(x.va);
        d.open.add(va);
        void renderDirTree();
      };
      // Hit zones come from `closest`, not `ev.target.classList`: the click may
      // land on a text node inside the span.
      //   tTwisty / tDot / tName  開得起來就開，並聯動本文；開著就只關，不動本文
      //   Ctrl/Cmd + 上述任一       聯動本文時改開一個新的本文分頁
      //   Alt + tTwisty/tName        展開全部子孫（舊版是 Ctrl）
      //   tCount                    顯示該節點命中的摘要，並直接跳到第一筆（2026-10-31）
      el.onclick = (ev) => {
        const t = ev.target as HTMLElement | null;
        const onCount = !!t?.closest('.tCount');
        const onTwisty = !!t?.closest('.tTwisty');
        const onNode = onTwisty || !!t?.closest('.tDot') || !!t?.closest('.tName');
        if (!onCount && !onNode) return;
        const label = node.label || `VA ${va}`;
        const wantsNewTab = newTabKey(ev);
        /**
         * 直接跳到這個節點的第一筆命中（2026-10-31）。
         * 先讓摘要顯示這個節點範圍的命中，再點第一張卡——等於原本
         * 「點紅數字 → 到摘要點第一筆」兩步；範圍內沒有命中才退回節點起點。
         */
        const jumpToFirstHit = async (): Promise<void> => {
          // the count must be the realm's real hit count: the result list stops at
          // 5,000, and `cachedRealmCount` has the exact number the badge showed
          const count = cachedRealmCount(va, node.vaEnd);
          if (count <= 0) {
            void revealHit(va, label, 1, { newTab: wantsNewTab, mode: 'node' });
            return;
          }
          await showNodeHits({ from: va, to: node.vaEnd }, label, count);
          // 等摘要回來時使用者可能已經換節點：不是這個範圍就不要亂跳
          if (!snippetScope || snippetScope.realm.from !== va) return;
          const first = document.querySelector<HTMLElement>('#searchList .snippet[data-va]');
          if (!first) {
            void revealHit(va, label, 1, { newTab: wantsNewTab, mode: 'node' });
            return;
          }
          first.click();
        };

        // 點 tCount：顯示該節點命中的摘要，並直接跳到第一筆（本來要再點一次摘要）
        if (onCount) {
          void jumpToFirstHit();
          return;
        }

        // 作者 2026-10-28 定下的兩態行為：
        //   未展開（不管點箭頭、色塊、名稱）→ 展開一層子節點，本文跳到這個節點
        //   Alt ＋ 未展開 → 展開所有子孫，本文照樣跳過去
        //   已展開（到任何深度）→ 收合所有子孫，**不移動本文**
        //
        // 2026-10-31 修正：Alt 展開全書後每個節點都是「已展開」，點名稱就只會收合、
        // 不能跳（作者回報「展開了但節點都不能點」）。改成只有點箭頭才收合；
        // 點名稱／色塊在已展開時仍然跳到本文。
        //
        // 2026-11-06（作者）：本文**已經停在這個節點**時，點名稱不必再跳——改成開合
        // （已展開就收合整枝），這樣目錄檢視可以快速收起來；從別的節點點過來才跳，
        // 而且不動它的子孫。
        const link = () => void jumpToFirstHit();
        const open = d.open.has(va);
        // 「本文已經停在這個節點」看的是**這個分頁的 realm 起點**：
        // 點一個節點後 realm 就從它的 va 開始；同一本書再點一次＝開合（不用再跳）。
        // 不能比 realm.to === vaEnd：有些節點（例如腳注那一本）的第一個子節點和書共用
        // 同一個 va，跳過去時 realm 會是「子節點的範圍」，to 對不上，按第二次就只會再跳。
        const readingHere = (): boolean => {
          const st = (window as unknown as { __accelon26?: { state?: () => { docRealm?: { from: number; to: number } | null } } })
            .__accelon26?.state?.();
          return st?.docRealm?.from === va;
        };

        if (altKey(ev) && hasKids && !open) {
          openAll();
          link();
          return;
        }
        if (onNode && readingHere() && hasKids) {
          setOpen(!open);
          return;
        }
        if (open && onTwisty) {
          setOpen(false);
          return;
        }
        if (!open && hasKids) setOpen(true);
        link();
      };
    },
  });
  paintTreeActive();
  const head = $('#dirMeta');
  if (head) {
    // 進階模式才顯示（作者 2026-10：一般讀者不必看層級／節點數／scope）
    head.hidden = !advanced;
    if (!advanced) {
      head.textContent = '';
    } else {
      const t = d.tree;
      head.textContent = `${t.tiers.join(' › ')}${t.terminalTier >= 0 ? `（${t.tiers[t.terminalTier]} 為末層）` : ''}`
        + `　${fmtInt(d.nodes)} 節點／展開 ${fmtInt(rows.length)} 列`
        + (t.fullText ? '　s="*" 全文' : `　s="${t.scope}"`);
    }
  }
}

/**
 * 再點一次 active 的「目錄」分頁：把所有子孫收起來，整棵樹只留第一層
 * （作者 2026-10）。展開狀態記在 `d.open`，清空它再重畫即可。
 */
function collapseDirTree(): void {
  const d = dirTrees[dirActive];
  if (!d) return;
  d.open.clear();
  void renderDirTree();
  const box = $('#dirTree');
  if (box) box.scrollTop = 0;
}


/**
 * Depth colour: HSV with the hue rotating over the levels and the value held at
 * ~30%, so depth reads at a glance while every row keeps the same height and
 * indent (no file-manager style growing whitespace).
 *
 * 作者 2026-11-05：**色點要和內文標題同色**（預設值）——內文標題用
 * `--tag-text-N`（render_accelon3 的 openSpan），所以這裡也用 `--tag-text-N`，
 * 不要再用 `--tag-N` 的深色版；使用者自己在「標籤樣式」設定的顏色仍然優先。
 */
function depthColor(depth: number, tag?: string, label?: string): string {
  // 作者 2026-10-22：標籤樣式有自訂顏色就用它（目錄色點與本文標題同色）；
  // 沒有才回到主題的 tag 色相／深度。
  const semantic = labelDepthIndex(label);
  const custom = tag ? tagColorOf(tag) : null;
  if (custom && semantic == null) return custom;
  // 作者 2026-10-28：同一標籤跨深度（ys 的甲一、乙一…都是 <項>）不能再只用
  // 標籤色；標題以天干／地支開頭時，直接依那個序換色，其餘才看 tagChroma。
  const idx = semantic ?? (tag ? tagChromaIndex(tag, depth, tierContext(), label) : depth);
  const n = (((idx ?? depth) % 8) + 8) % 8;
  return `var(--tag-text-${n}, hsl(${((idx ?? depth) * 55) % 360}, 55%, 66%))`;
}

function* iterNodes(ns: TreeNode[]): Generator<TreeNode> {
  for (const n of ns) { yield n; yield* iterNodes(n.children); }
}

function findNode(ns: TreeNode[], va: number): TreeNode | null {
  for (const n of ns) {
    if (n.va === va) return n;
    const hit = findNode(n.children, va);
    if (hit) return hit;
  }
  return null;
}

/**
 * VA 落在哪個節點的範圍裡（最深的那一個）；沒有樹就 null。
 *
 * 作者 2026-10-22：改用 `search.nodeOwningVa`（`<檔>` 邊界優先）——舊的寫法是
 * 直接比 `va < n.vaEnd`，而節點的 `vaEnd` 會跨進下一個 `<檔>` 的檔頭 4 個 VA，
 * 於是本文 realm 從檔頭開始時（摘要把命中設成整個 `<檔>`），breadcrumb 會把
 * 「華雨集第二冊」的命中說成「華雨集第一」。
 */
function nodeContainingVa(va: number): TreeNode | null {
  const d = dirTrees[dirActive];
  if (!d) return null;
  return nodeOwningVa(d.roots, va, docs);
}

/** 整個目錄樹的 DFS 順序（文件順序）；供上一頁／下一頁跨節點用 */
export function treeOrder(): TreeNode[] {
  return dirOrder;
}

/** 目錄節點的最小描述（breadcrumb／兄弟清單用） */
export interface TrailNode {
  va: number;
  tag: string;
  depth: number;
  label: string;
}

const asTrail = (n: TreeNode): TrailNode => ({ va: n.va, tag: n.tag, depth: n.depth, label: n.label || '#' + n.index });

/** 精確找到某個 VA 的節點（breadcrumb 的兄弟清單要它的父節點） */
export function nodeAt(va: number): TreeNode | null {
  const d = dirTrees[dirActive];
  if (!d) return null;
  return findNode(d.roots, va);
}

/**
 * 某個節點的兄弟（含自己）；沒有父節點＝最上層，回傳所有根節點。
 * 作者 2026-10：breadcrumb 點下去要下拉出「同一層的所有節點」，並突顯目前這一個。
 */
export function siblingsOf(va: number): TrailNode[] {
  const d = dirTrees[dirActive];
  if (!d) return [];
  const node = findNode(d.roots, va);
  if (!node) return [];
  const parentVa = d.parentOf.get(node.va);
  const list = parentVa === undefined ? d.roots : (findNode(d.roots, parentVa)?.children ?? []);
  return list.map(asTrail);
}

/**
 * 目前 VA 所在節點的祖先（由外到內，不含自己）。
 *
 * 作者 2026-10：點「丁一 請說」時，本文上方也要顯示「丙一 開示 次第」「乙一 般若
 * 道次第」「甲二 正宗分」——就是往上找比較大的標題。
 */
export function ancestorTrail(va: number): TrailNode[] {
  const d = dirTrees[dirActive];
  if (!d) return [];
  let cur = nodeContainingVa(va);
  if (!cur) return [];
  const out: TrailNode[] = [];
  for (let guard = 0; guard < 40; guard++) {
    const parentVa = d.parentOf.get(cur.va);
    if (parentVa === undefined) break;
    const p = findNode(d.roots, parentVa);
    if (!p) break;
    out.unshift(asTrail(p));
    cur = p;
  }
  return out;
}

/** 目前 VA 落在哪個節點（breadcrumb 只有祖先時，最後一項用得到） */
export function currentNodeAt(va: number): TrailNode | null {
  const n = nodeContainingVa(va);
  return n ? asTrail(n) : null;
}

// ------------------------------------------------------------------ 頻次（segments）
/**
 * The `s="*u=文"` tab: hits grouped by the segment tag (yinshun: `<文>`), sorted by
 * hit count. With no query it lists the segments themselves (the name is the text
 * inside the tags); with a query it takes the search's hits, counts them per
 * segment, sorts by that count and hides the zero-hit ones — the "一次不必看太多"
 * view the format was designed for.
 */
/** 頻次／全文 pane: same stale-render guard as the 名詞 pane. */
let freqSeq = 0;
/** total hits of the 頻次 pane's own query (exact even when the list was truncated) */
let freqTotal = -1;

async function renderFreq() {
  const meta = $('#freqMeta');
  const list = $('#freqList');
  if (!reader || !mapper || !session) { list.innerHTML = '<p class="dim">尚未開啟資料庫。</p>'; return; }
  const seq = ++freqSeq;
  freqTotal = -1;
  const segs = await freqSegments();
  if (seq !== freqSeq) return;
  if (!segs.length) {
    meta.textContent = '';
    list.innerHTML = '<p class="dim">此庫沒有 <code>&lt;樹 s="*u=…"&gt;</code> 可用的分段。</p>';
    return;
  }
  // A tag-name scope (`*詞`) wraps every segment with one tag, so the segment name
  // is exactly what that tag wraps; an attribute scope (`*u=文`) needs the
  // leading-text heuristic instead.
  const spec = freqScope().replace(/^\*/, '').trim();
  const segTag = spec && spec.indexOf('=') < 0 ? spec : undefined;
  // 頻次 has its OWN input: the two panes are independent searches.
  const q = ($('#freqQuery') as HTMLInputElement).value.trim();
  /** the rows on screen — a click needs their VA range for the 摘要 scope */
  let rows: { from: number; to: number; name: string; count: number; firstHit?: number }[] = [];
  let res: SearchResult | null = null;
  if (!q) {
    // names are a source walk each, so they are resolved per mounted chunk
    rows = segs.map((s) => ({ ...s, count: 0 }));
    meta.textContent = `${fmtInt(segs.length)} 段：未輸入條件，列出段名（捲動分批載入全部）`;
  } else {
    // searchAuto: 單詞組走舊引擎，多詞組／運算子走 BM25（s="*u=文" 與 s="*詞" 都適用）
    res = await searchAutoVia(session, reader?.io ?? null, q);
    if (seq !== freqSeq) return;              // a newer query already started
    const counts = segs.map((s) => ({ ...s, count: 0, firstHit: -1 }));
    const exactFreq = !!res.truncated && !res.multi;
    if (exactFreq) {
      // 5,000 筆只是 VA 順序的前綴：分段計數要回到 posting 清單，否則後面的段全是 0
      for (const c of counts) {
        const st = await session!.rangeStats(res.query, c.from, c.to);
        if (seq !== freqSeq) return;
        c.count = st.count;
        if (st.first >= 0) c.firstHit = st.first;
      }
    } else {
      for (const h of res.hits) {
        let lo = 0, hi = counts.length - 1, at = -1;
        while (lo <= hi) {
          const mid = (lo + hi) >> 1;
          if (counts[mid].from <= h.va) { at = mid; lo = mid + 1; } else hi = mid - 1;
        }
        if (at >= 0 && h.va < counts[at].to) {
          counts[at].count++;
          // remember WHERE the word is: the segment start is its heading, and marking
          // the query there would find nothing (the hit lives further inside)
          if (counts[at].firstHit < 0) counts[at].firstHit = h.va;
        }
      }
    }
    const withHits = counts.filter((c) => c.count > 0);
    rows = withHits.sort((a, b) => b.count - a.count);
    const total = exactFreq ? counts.reduce((s, c) => s + c.count, 0) : res.hits.length;
    freqTotal = total;
    meta.textContent = `「${q}」${fmtInt(total)} 筆命中，分布於 ${fmtInt(withHits.length)} / ${fmtInt(segs.length)} 段`
      + '（依命中數排序，0 不顯示）';
  }
  const total = freqTotal >= 0 ? freqTotal : (res?.hits.length ?? 0);
  // One row per segment, mounted a chunk at a time (yinshun has 6,978 of them): the
  // list stays complete, the DOM holds only what the reader is looking at.
  await renderChunked(list, rows, {
    prepare: (slice) => (seq === freqSeq ? nameSegs(slice, segTag) : undefined),
    html: (s) => `<div class="snippet" data-va="${s.from}">
        <div><b>${escapeHtml(displayName(s.name))}</b>${s.count > 0 ? ' ' + hitBadge(s.count, total) : ''}</div></div>`,
    bind: (el, s) => {
      const name = () => displayName(s.name) || '段';
      // The tab is named after the SEGMENT (法王家) but the jump goes to the first
      // HIT inside it, where the QUERY (法王) is what gets painted.
      el.onclick = (ev) => {
        const at = s.firstHit !== undefined && s.firstHit >= 0 ? s.firstHit : s.from;
        // 以「標籤名」分段的 scope（`*詞`）＝段就是那一個 <詞> 實例，內文只顯示
        // 這一段（作者 2026-10）；`*u=文` 這種屬性分段仍然開整個 <檔>。
        const realm = segTag ? { from: s.from, to: s.to } : undefined;
        void revealHit(at, q || name(), 1, { ...(mods(ev) ?? {}), exact: true, phrase: q || undefined, name: name(), realm });
        // the 摘要 pane follows the row that was clicked, scoped to that segment
        void showNodeHits({ from: s.from, to: s.to }, name(), s.count, res, q || undefined);
      };
    },
  });
}
/**
 * The `s="~…"` tab (西文): the tokens of the database restricted to the code-point
 * range the scope names. With no input it lists them; with input it filters by
 * substring, and clicking one jumps to its first occurrence.
 */
/**
 * 詞彙（`glossary` 容器，2026-10-31）：ys.adb 打包時產生的「語言／外語／漢詞」清單。
 * 輸入漢詞或外語都可以查；外語可以省略變音符號、不分大小寫，但顯示保留原樣。
 * 點一列會把漢詞丟進全文搜尋（跟 s="$詞" 一樣的入口）。
 */
async function renderGlossary() {
  const tStart = performance.now();
  const meta = $('#glossaryMeta');
  const list = $('#glossaryList');
  if (!reader) {
    if (list) list.innerHTML = '<p class="dim">尚未開啟資料庫。</p>';
    return;
  }
  const rows = await loadGlossary(reader);
  if (!rows) {
    if (meta) meta.textContent = '';
    if (list) list.innerHTML = '<p class="dim">此庫沒有 <code>glossary</code> 容器。</p>';
    return;
  }
  const q = ($('#glossaryQuery') as HTMLInputElement | null)?.value ?? '';
  const matchMode = (document.getElementById('glossaryMatch') as HTMLSelectElement | null)?.value ?? 'any';
  const hit = q.trim() ? rows.filter((r) => matchGlossaryAt(r, q, matchMode)) : rows;
  if (meta) {
    meta.textContent = `詞彙 ${fmtInt(rows.length)} 筆`
      + (q.trim() ? `；「${q.trim()}」符合 ${fmtInt(hit.length)} 筆（外語可省略變音符號）` : '（輸入漢詞或外語）');
  }
  if (!list) return;
  if (!hit.length) {
    list.innerHTML = '<p class="dim">沒有符合的詞彙。</p>';
    return;
  }
  // 排序（作者 2026-10-31）：漢語＝依漢詞排，外語＝依外語排（都忽略變音符號）。
  // 用預先算好的 simp／fold 直接比較（localeCompare 在 4,000 列上太慢）。
  const t0 = performance.now();
  const mode = ($('#glossaryMode') as HTMLSelectElement | null)?.value ?? 'han';
  const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  const sorted = [...hit];
  if (mode === 'foreign') {
    sorted.sort((a, b) => cmp(a.fold, b.fold) || cmp(a.simp, b.simp));
  } else {
    sorted.sort((a, b) => cmp(a.simp, b.simp) || cmp(a.fold, b.fold));
  }
  const t1 = performance.now();
  // 一次組字串再一次 innerHTML；第一屏只畫 80 列，其餘按「顯示更多」再追加
  // （WebView 裡 300 列同時排版就會卡，作者 2026-10-31）。
  const esc = escapeHtml;
  const rowHtml = (r: (typeof sorted)[number]) => {
    const badge = GLOSS_LANG_BADGE[r.lang] ?? r.lang;
    const badgeHtml = `<span class="glossLang ${r.lang}" title="${GLOSS_LANG_NAME[r.lang] ?? r.lang}">${badge}</span>`;
    const han = `<b class="glossHan" data-q="${esc(r.han)}" title="點一下查這個漢詞">${esc(r.han)}</b>`;
    const foreign = `<span class="glossForeign" data-q="${esc(r.foreign)}" title="點一下查這個外語">${badgeHtml}${esc(r.foreign)}</span>`;
    const body = mode === 'foreign'
      ? `${badgeHtml}<b class="glossForeign" data-q="${esc(r.foreign)}" title="點一下查這個外語">${esc(r.foreign)}</b> <span class="dim glossHan" data-q="${esc(r.han)}" title="點一下查這個漢詞">${esc(r.han)}</span>`
      : `${han} ${foreign}`;
    return `<div class="snippet" data-han="${esc(r.han)}" data-line="${r.line || ''}" data-page="${esc(r.page || '')}" data-off="${r.off ?? -1}" data-hanline="${r.hanline ?? -1}">${body} <span class="dim">×${r.count}</span> <span class="glossFind" data-find="1" title="搜尋所有出現">🔍</span></div>`;
  };
  let shown = Math.min(80, sorted.length);
  list.innerHTML = sorted.slice(0, shown).map(rowHtml).join('') + (sorted.length > shown ? '<p class="dim glossMore" data-more="1">顯示更多…</p>' : '');
  const t2 = performance.now();
  if (t2 - t0 > 30) console.debug(`[glossary] filter+sort ${(t1 - t0).toFixed(1)}ms render ${(t2 - t1).toFixed(1)}ms rows ${sorted.length}`);
  // 事件代理：點詞＝全文檢索（不改輸入區，只更新摘要，作者 2026-10-31）。
  list.onclick = (ev) => {
    const t = ev.target as HTMLElement | null;
    if (t?.dataset?.more) {
      ev.stopPropagation();
      const more = list.querySelector('.glossMore');
      const next = sorted.slice(shown, shown + 200);
      shown += next.length;
      more?.insertAdjacentHTML('beforebegin', next.map(rowHtml).join(''));
      if (shown >= sorted.length) more?.remove();
      return;
    }
    if (t?.dataset?.find) {
      ev.stopPropagation();
      const rowFind = t.closest('.snippet') as HTMLElement | null;
      const hf = rowFind?.dataset.han;
      if (hf) void runSearch(hf);
      return;
    }
    const row = t?.closest('.snippet') as HTMLElement | null;
    if (!row) return;
    // 直接跳到第一次出現：有 page+off 就精準跳到頁內位置（2026-10-31），
    // 舊資料沒有 off 才退回行號。
    const pg = row.dataset.page || '';
    const off = Number(row.dataset.off ?? -1);
    const ln = Number(row.dataset.line || 0);
    const hl = Number(row.dataset.hanline ?? -1);
    const hanN = Math.max(1, [...(row.dataset.han || '')].filter((ch) => /\p{Script=Han}/u.test(ch)).length);
    // 先用行號＋行內漢字位置（最穩，2026-10-31 實測正確）；沒有才用頁＋頁內位移。
    if (ln > 0 && hl >= 0) {
      void openCharPosition({ db: '', anchor: 'L' + (ln - 1), a: hl, b: hl + hanN - 1 });
      return;
    }
    if (pg && off >= 0) {
      void (async () => {
        const hit = await openCharPosition({ db: '', anchor: pg, a: off, b: off + hanN - 1 });
        if (!hit && ln && jumpToAdbLine(ln)) return;
      })();
      return;
    }
    if (ln && jumpToAdbLine(ln)) return;
    const h = row.dataset.han;
    if (h) void runSearch(h);
  };
}

/**
 * 相關概念（concept 容器，2026-12-03，rag-plan §0-7）。
 * 清單＝依提及量（`items.w`）排序的概念；點概念 → 展開「共現 PPMI 相關」八個；
 * 點相關名或 🔍 → 全文檢索該正名（跟詞彙分頁同套路）。
 */
async function renderConcept() {
  const meta = $('#conceptMeta');
  const list = $('#conceptList');
  if (!reader) {
    if (list) list.innerHTML = '<p class="dim">尚未開啟資料庫。</p>';
    return;
  }
  const cp = await loadConcept(reader);
  if (!cp) {
    if (meta) meta.textContent = '';
    if (list) list.innerHTML = '<p class="dim">此庫沒有 <code>concept</code> 容器。</p>';
    return;
  }
  const exp = await loadExpand(reader);   // 點選檢索帶同族別稱（陳燊→維東 這類）
  const searchCanon = (c: string | undefined): void => {
    if (!c) return;
    const pos = cp.byCanon.get(c);
    const it = pos !== undefined ? cp.items[pos] : undefined;
    const g = exp?.groupOf.get(c);
    const q = it ? conceptQuery(it, g) : (g ? [c, ...g].join(' ') : c);
    void runSearch(q, { subtoken: true });   // 詞內回退：釋葦一這類非索引 token 才搜得到
  };
  const q = ($('#conceptQuery') as HTMLInputElement | null)?.value ?? '';
  const needle = q.trim();
  // 清單只收「有共現相關」的概念（作者 2026-12-03）：無 related ＝本頁死條目
  // （實測恰為 比丘/大乘/歡喜/清淨 這類泛用大詞——夥伴全被 lift 濾光）。
  const hasRel = (i: number): boolean => (cp.related[i]?.length ?? 0) > 0;
  const pool = cp.items.filter((_, i) => hasRel(i));
  const hit: ConceptItem[] = needle ? pool.filter((it) => it.canon.includes(needle)) : pool;
  if (meta) {
    meta.textContent = `概念 ${fmtInt(pool.length)} 筆有相關（全庫 ${fmtInt(cp.items.length)}）`
      + (needle ? `；「${needle}」符合 ${fmtInt(hit.length)} 筆` : '（依提及量排序；點概念看相關）');
  }
  if (!list) return;
  if (!hit.length) {
    list.innerHTML = '<p class="dim">沒有符合的概念。</p>';
    return;
  }
  const esc = escapeHtml;
  const TYPE_BADGE: Record<string, string> = { person: '人', place: '地', concept: '概' };
  const sorted = [...hit].sort((a, b) => (b.w || 0) - (a.w || 0));
  const rowHtml = (it: ConceptItem): string => {
    const badge = TYPE_BADGE[it.type] ?? it.type.slice(0, 1);
    return `<div class="snippet conceptItem" data-pos="${cp.byCanon.get(it.canon) ?? -1}" data-canon="${esc(it.canon)}">`
      + `<span class="glossLang ${it.type === 'person' ? 'sk' : 'pi'}" title="${esc(it.type)}">${esc(badge)}</span>`
      + `<b class="glossHan">${esc(it.canon)}</b> <span class="dim">×${fmtInt(it.w || 0)}</span>`
      + ` <span class="glossFind" data-find="1" title="搜尋所有出現">🔍</span>`
      + `<div class="conceptRel" hidden></div></div>`;
  };
  let shown = Math.min(80, sorted.length);
  list.innerHTML = sorted.slice(0, shown).map(rowHtml).join('')
    + (sorted.length > shown ? '<p class="dim glossMore" data-more="1">顯示更多…</p>' : '');
  list.onclick = (ev) => {
    const t = ev.target as HTMLElement | null;
    if (t?.dataset?.more) {
      ev.stopPropagation();
      const more = list.querySelector('.glossMore');
      const next = sorted.slice(shown, shown + 200);
      shown += next.length;
      more?.insertAdjacentHTML('beforebegin', next.map(rowHtml).join(''));
      if (shown >= sorted.length) more?.remove();
      return;
    }
    if (t?.dataset?.find) {
      ev.stopPropagation();
      const row = t.closest('.conceptItem') as HTMLElement | null;
      searchCanon(row?.dataset.canon);
      return;
    }
    const relHit = t?.closest('.conceptRelName') as HTMLElement | null;
    if (relHit) {
      ev.stopPropagation();
      searchCanon(relHit.dataset.canon);
      return;
    }
    const row = t?.closest('.conceptItem') as HTMLElement | null;
    if (!row) return;
    // 點概念 → 展開／收起「相關概念」（共現 PPMI top-8）
    const pos = Number(row.dataset.pos ?? -1);
    const rel = row.querySelector('.conceptRel') as HTMLElement | null;
    if (!rel || pos < 0) return;
    if (!rel.hidden) { rel.hidden = true; return; }
    const names = relatedConcepts(cp, pos, 8);
    rel.innerHTML = names.length
      ? '相關：' + names.map((n) => `<span class="conceptRelName" data-canon="${esc(n.canon)}" title="搜尋這個概念">${esc(n.canon)}</span>`).join('、')
      : '<span class="dim">（沒有共現相關）</span>';
    rel.hidden = false;
  };
}

async function renderLatin() {
  const meta = $('#latinMeta');
  const list = $('#latinList');
  if (!reader) { list.innerHTML = '<p class="dim">尚未開啟資料庫。</p>'; return; }
  const scope = treeScope(/^~/);
  const range = scope ? parseScope(scope).codepoints : undefined;
  if (!range) {
    meta.textContent = '';
    list.innerHTML = '<p class="dim">此庫沒有 <code>&lt;樹 s="~…"&gt;</code> 宣告。</p>';
    return;
  }
  const [from, to] = range;
  const inRange = tokens.filter((t) => {
    const cp = displayName(t.name).codePointAt(0) ?? 0;
    return cp >= from && cp <= to;
  });
  const q = ($('#latinQuery') as HTMLInputElement).value.trim();
  const mode = ($('#latinMode') as HTMLSelectElement | null)?.value ?? 'any';
  const hit = q ? inRange.filter((t) => modeMatch(displayName(t.name), q, mode)) : inRange;
  const hex = (n: number) => 'U+' + n.toString(16).toUpperCase().padStart(4, '0');
  meta.textContent = `${hex(from)}–${hex(to)} 範圍內 ${fmtInt(inRange.length)} 個 token`
    + (q ? `；「${q}」${MODE_NAMES[mode] ?? '任意'} 符合 ${fmtInt(hit.length)} 個` : '（捲動分批載入全部）');
  if (!hit.length) {
    list.innerHTML = '<p class="dim">沒有符合的 token。</p>';
    return;
  }
  await renderChunked(list, hit, {
    html: (t) => `<div class="snippet" data-i="${t.i}">
      <div><b>${escapeHtml(displayName(t.name))}</b> <span class="dim">${fmtBytes(t.bytes)}</span></div></div>`,
    bind: (el, t) => {
      el.onclick = () => void showToken(t);
    },
  });
}
/**
 * The segments of a `s="*…"` scope that names one.
 *
 * Two different forms, per the format (and confirmed by the author):
 *
 *   s="*u=文"  → ATTRIBUTE FILTER. `parseTAV` splits `attr=value`, so this picks
 *                the instances carrying `u="文"` — in yinshun the 節-level headings
 *                (`<戊 u="文">`, `<庚 u="文">` …), 6,978 of them across 40 tags.
 *   s="*文"    → TAG NAME. The instances of the `<文>` tag itself (12 in yinshun).
 *
 * Both are answered from the `attributes` / `tags` containers, so neither needs a
 * source scan; names are resolved later and only for the rows actually shown.
 */
async function freqSegments(): Promise<{ from: number; to: number; name: string }[]> {
  if (!reader || !mapper) return [];
  const spec = freqScope().replace(/^\*/, '').trim();
  if (!spec) return [];
  const eq = spec.indexOf('=');
  const attrName = eq > 0 ? spec.slice(0, eq).split('.').pop()!.trim() : '';
  const attrValue = eq > 0 ? spec.slice(eq + 1).trim() : '';
  const tagName = eq > 0 ? '' : spec;
  const attrs = reader.containers.get('attributes');
  const tagsC = reader.containers.get('tags');
  if (!tagsC) return [];
  const tags = new Set<string>();
  if (attrName && attrValue) {
    // attr=value: every `<tag>.<attr>` table whose values contain the value
    for (const key of attrs?.names ?? []) {
      const dot = key.lastIndexOf('.');
      if (dot <= 0 || key.slice(dot + 1) !== attrName) continue;
      const av = await reader.attributeValues(key);
      if (av?.values?.some((v) => v.trim() === attrValue)) tags.add(key.slice(0, dot));
    }
  } else if (tagName) {
    tags.add(tagName);
  }
  const vas: number[] = [];
  for (const tag of tags) {
    const at = tagsC.names.indexOf(tag);
    // names 可能比 block 數多（ys／fuyan 的 tags 容器就是這樣：35 個 block、36 個名字），
    // 超出的直接跳過，不然頻次分頁會丟 "tags[35] out of range"。
    if (at >= 0 && at < tagsC.count) vas.push(...(await reader.decodeBlockList('tags', at)));
  }
  vas.sort((a, b) => a - b);
  const out: { from: number; to: number; name: string }[] = [];
  for (let i = 0; i < vas.length; i++) {
    const from = vas[i];
    const to = i + 1 < vas.length ? vas[i + 1] : reader.header.maxBlockOffset;
    // names are resolved later, and only for the rows actually shown: this set can
    // be thousands of segments and each name is a source walk.
    out.push({ from, to, name: '' });
  }
  return out;
}

/** resolve the display names of the given segments (bounded to the shown slice) */
async function nameSegs(segs: { from: number; to: number; name: string }[], tag?: string): Promise<void> {
  if (!mapper) return;
  if (tag) {
    // The indexer already STORED the innerText of every instance as a string table
    // (`caches/詞` for fgdict, 22,648 entries in instance order). Reading it is one
    // container parse; slicing the same text out of `source` costs a bzip2 decode
    // per block touched, so the cache wins whenever it is present and complete.
    const vas = await tagVas(tag);
    const cached = reader ? await reader.cachedStrings(tag) : [];
    const usable = cached.length === vas.length;
    for (const s of segs) {
      if (s.name) continue;
      if (usable) {
        const i = lowerBound(vas, s.from);
        if (vas[i] === s.from && cached[i]) { s.name = cached[i]; continue; }
      }
      const wrapped = await wrappedText(tag, s.from, vas);
      s.name = wrapped || (await mapper.nodeLabel(s.from, s.to)) || `VA ${s.from}`;
    }
    return;
  }
  for (const s of segs) {
    if (!s.name) s.name = (await mapper.nodeLabel(s.from, s.to)) || `VA ${s.from}`;
  }
}

/** the VA of every instance of one tag (from the `tags` container, ascending) */
async function tagVas(tag: string): Promise<number[]> {
  if (!reader) return [];
  const c = reader.containers.get('tags');
  const at = c?.names.indexOf(tag) ?? -1;
  if (at < 0) return [];
  return (await reader.decodeBlockList('tags', at)).slice().sort((a, b) => a - b);
}

/**
 * The instances of one tag as VA segments. Read straight from the `tags`
 * container, so a 22,648-entry dictionary needs no source scan.
 */
async function tagSegments(tag: string): Promise<{ from: number; to: number; name: string }[]> {
  if (!reader) return [];
  const vas = await tagVas(tag);
  const max = reader.header.maxBlockOffset;
  return vas.map((va, i) => ({ from: va, to: i + 1 < vas.length ? vas[i + 1] : max, name: '' }));
}

/** first index whose value is >= v (values ascending) */
function lowerBound(xs: number[], v: number): number {
  let lo = 0, hi = xs.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (xs[mid] < v) lo = mid + 1; else hi = mid;
  }
  return lo;
}

/**
 * The text WRAPPED by `<tag>…</tag>` for one instance — sliced out of the cached
 * source block, NOT derived from a VA→PA walk.
 *
 * fgdict's `<詞>一</詞>` is the headword, but the mapper's walk drifts here, so
 * `nodeLabel` returned a neighbouring entry's tail (measured: `<詞>一</詞>`
 * came out as 「』」 一一」). The source text is the ground truth: the line table
 * says which lines hold the instance, the `tags` container says which `<tag>`
 * occurrence on that line this one is, and the block cache supplies the text.
 */
async function wrappedText(tag: string, va: number, tagVasList: number[], maxChars = 60): Promise<string> {
  if (!mapper) return '';
  const line = mapper.edgeLine(va);
  const lineVaStart = line > 0 ? (mapper.linesVirtual[line - 1] ?? 0) : 0;
  let ordinal = 0;
  for (let i = lowerBound(tagVasList, lineVaStart); i < tagVasList.length && tagVasList[i] < va; i++) ordinal++;
  const open = '<' + tag;
  const close = '</' + tag;
  let text = await mapper.lineText(line);
  let at = -1;
  for (let k = 0; k <= ordinal; k++) {
    at = text.indexOf(open, at + 1);
    if (at < 0) return '';
  }
  let end = text.indexOf(close, at);
  // a headword may be split by a hard line break (which costs no VA): keep reading
  for (let more = line + 1; end < 0 && more < line + 6; more++) {
    text += await mapper.lineText(more);
    end = text.indexOf(close, at);
  }
  if (end < 0) return '';
  const plain = text.slice(at, end).replace(/^<[^>]*>/, '').replace(/<[^>]*>/g, '').trim();
  return decodeXmlEntities(plain).slice(0, maxChars);
}

/** hits per segment (segments are VA-ascending and disjoint) */
function countHitsPerSegment(segs: { from: number; to: number }[], hits: readonly { va: number }[]): number[] {
  const counts = new Array<number>(segs.length).fill(0);
  for (const h of hits) {
    let lo = 0, hi = segs.length - 1, at = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (segs[mid].from <= h.va) { at = mid; lo = mid + 1; } else hi = mid - 1;
    }
    if (at >= 0 && h.va < segs[at].to) counts[at]++;
  }
  return counts;
}

/** the raw `s=` of the first declared tree whose scope matches */
function treeScope(re: RegExp): string {
  const built = dirTrees.find((d) => re.test(d.tree.scope))?.tree.scope;
  if (built) return built;
  // the panes render before the trees are built, so fall back to the declarations
  return (session?.trees ?? []).find((t) => re.test(t.scope))?.scope ?? '';
}

/**
 * 頻次 pane's tree: the reader's pick when the database declares several `*…` trees
 * (taisho: 分書頻次 `*書` / 分卷頻次 `*卷`), else the first declaration.
 */
let freqTree = -1;

function freqScope(): string {
  const trees = session?.trees ?? [];
  const pick = freqTree >= 0 ? trees[freqTree] : undefined;
  if (pick && /^\*./.test(pick.scope)) return pick.scope;
  return trees.find((t) => /^\*./.test(t.scope))?.scope ?? '';
}

/**
 * 名詞 (`s="$詞"`): the terms the `<詞>` tags wrap, matched the way the format's
 * scheme does — **only against the innerText**, with the position as the mode:
 *
 *   開頭 (^)   the term STARTS with the query
 *   中間       the query occurs inside but neither at the start nor at the end
 *   結尾 ($)   the term ENDS with the query
 *   全部       anywhere
 *
 * The names come from the indexer's own string table (`caches/詞`, 22,648 entries in
 * instance order) — one container parse. Slicing them out of `source` instead costs
 * a bzip2 decode per block touched, and the mapper's VA walk drifts on fgdict.
 */
/** Option labels for the 開頭／中間／結尾 filter (名詞 and 西文 share it). */
const MODE_NAMES: Record<string, string> = { any: '任意', start: '開頭', mid: '中間', end: '結尾' };

/**
 * The 開頭／中間／結尾 position filter: where does `q` sit inside `name`?
 * `任意` accepts any occurrence.
 */
/**
 * 詞條查詢：**第一個字母不分大小寫**，其餘照原樣。
 *
 * 作者 2026-11-04：Pali／英文詞頭通常只有首字母大寫（`Dukkha`、`Sukha`），
 * 使用者打 `D` 時要同時找到 `dukkha`／`Dukkha`；第二個字母以後不做大小寫摺疊。
 */
function firstCaseVariants(q: string): string[] {
  if (!q) return [];
  const a = q[0]!.toLowerCase() + q.slice(1);
  const b = q[0]!.toUpperCase() + q.slice(1);
  return a === b ? [q] : [q, a, b];
}

function includesCI1(name: string, q: string): boolean {
  return firstCaseVariants(q).some((v) => name.includes(v));
}

function startsWithCI1(name: string, q: string): boolean {
  return firstCaseVariants(q).some((v) => name.startsWith(v));
}

function endsWithCI1(name: string, q: string): boolean {
  return firstCaseVariants(q).some((v) => name.endsWith(v));
}

function modeMatch(name: string, q: string, mode: string): boolean {
  if (!q || !includesCI1(name, q)) return false;
  const atStart = startsWithCI1(name, q);
  const atEnd = endsWithCI1(name, q);
  if (mode === 'start') return atStart;
  if (mode === 'end') return atEnd;
  if (mode === 'mid') return !atStart && !atEnd;
  return true;
}

/** 名詞 pane: 每次重畫遞增。非同步工作（字串表、內文走訪）回來時若序號變了，
 *  那一輪的結果就是過期的，直接丟掉 —— 否則舊查詢會蓋掉新查詢的清單。 */
let termsSeq = 0;

async function renderTerms(): Promise<void> {
  const meta = $('#termsMeta');
  const list = $('#termsList');
  if (!reader || !session) { list.innerHTML = '<p class="dim">尚未開啟資料庫。</p>'; return; }
  const seq = ++termsSeq;
  const tag = treeScope(/^\$/).replace(/^\$/, '').trim();
  const segs = tag ? await tagSegments(tag) : [];
  if (seq !== termsSeq) return;                 // a newer query already started
  if (!segs.length) {
    meta.textContent = '';
    const c = $('#termsCount');
    if (c) { c.textContent = ''; c.hidden = true; }
    list.innerHTML = '<p class="dim">此庫沒有 <code>&lt;樹 s="$…"&gt;</code> 的詞條。</p>';
    return;
  }
  const names = await reader.cachedStrings(tag);
  if (seq !== termsSeq) return;
  const usable = names.length === segs.length;
  // 三態 toggle（作者 2026-10）：開頭 → 中間 → 結尾，沒有「任意」
  const modeEl = $('#termsMode') as HTMLButtonElement | null;
  const mode = modeEl?.dataset.mode ?? 'start';
  const modeName = MODE_NAMES[mode] ?? '開頭';
  const q = ($('#termsQuery') as HTMLInputElement).value.trim();
  if (modeEl) {
    // 沒有查詢時三種模式都只會列出全部詞條，看起來像「沒有作用」；
    // 直接停用並在 tooltip 說清楚（作者 2026-11-04 回報）。
    modeEl.disabled = !usable || !q;
    modeEl.title = q
      ? `比對位置：${modeName}（按一下切換 開頭 → 中間 → 結尾）`
      : '先輸入詞條，再切換開頭／中間／結尾';
  }
  const countEl = $('#termsCount');
  const advancedOn = document.body.classList.contains('advanced');

  /** `idx` = this row's position in `segs`, the ONLY index the string table may be used with. */
  type TermRow = { from: number; to: number; idx: number; name: string; count: number };
  // 多詞組（+／-／*，空白分隔）：詞條名要同時滿足所有必要詞、不含排除詞。
  const parsed = parseQuery(q);
  const multiQ = parsed.clauses.length > 1 || parsed.hasOperators;
  const nameOk = (n: string): boolean => {
    // 繁簡通檢：詞條名也要通（「菩萨」找得到「菩薩」）
    const matchOne = (needle: string): boolean => {
      if (variantSearchOn()) {
        // 繁簡通檢：展開變體後仍要套「開頭／中間／結尾」（mid 不錨定、再排除頭尾）
        const re = variantNamePattern(needle, mode === 'mid' ? 'any' : mode);
        if (re) {
          if (!re.test(n)) return false;
          if (mode === 'mid') {
            const s = variantNamePattern(needle, 'start');
            const e = variantNamePattern(needle, 'end');
            if ((s && s.test(n)) || (e && e.test(n))) return false;
          }
          return true;
        }
        // 無可展開變體：退回一般字串比對，仍要吃 mode（原本 n.includes 漏掉 → 通檢開著時「開頭」失效）
        return modeMatch(n, needle, mode);
      }
      const re = namePattern(needle, mode);
      return re ? re.test(n) : modeMatch(n, needle, mode);
    };
    if (!multiQ) {
      if (!variantSearchOn() && !namePattern(q, mode)) return modeMatch(n, q, mode);
      return matchOne(q);
    }
    // 多詞組也吃「開頭／中間／結尾」模式（否則 `法王 -大慈` 會用 includes 比對，
    // 列出的詞條比單詞查詢還多 —— 作者 2026-10 回報）
    const matchMode = (needle: string): boolean =>
      variantSearchOn() ? matchOne(needle) : modeMatch(n, needle, mode);
    let any = false;
    for (const c of parsed.clauses) {
      const m = matchMode(c.text);
      if (c.role === 'excluded') { if (m) return false; }
      else if (c.role === 'required') { if (!m) return false; any = true; }
      else if (m) any = true;
    }
    return parsed.clauses.some((c) => c.role !== 'excluded') ? any : true;
  };

  /**
   * 依輸入詞把詞條名塗紅（作者 2026-10）：
   *   * 純文字 → 所有出現位置都塗（`法王` 在「大乘法王」只塗「法王」）
   *   * 含 `.` 萬用字元 → 用同一個樣式（含開頭／結尾錨點）比對到的片段塗紅
   * 找不到可比對的片段（例如繁簡通檢的異體字）就原文照印，寧可不上色也不標錯位置。
   */
  const markName = (name: string, needle: string): string => {
    if (!needle) return escapeHtml(name);
    const ranges: [number, number][] = [];
    const re = namePattern(needle, mode);
    if (re) {
      const g = new RegExp(re.source, 'g');
      for (const m of name.matchAll(g)) {
        if (!m[0]) continue;
        ranges.push([m.index ?? 0, (m.index ?? 0) + m[0].length]);
        if (ranges.length > 40) break;
      }
    } else {
      let at = name.indexOf(needle);
      while (at >= 0 && ranges.length < 40) {
        ranges.push([at, at + needle.length]);
        at = name.indexOf(needle, at + needle.length);
      }
    }
    if (!ranges.length) return escapeHtml(name);
    let out = '';
    let from = 0;
    for (const [s, e] of ranges) {
      if (s < from) continue;                       // 重疊（萬用字元）就跳過
      out += escapeHtml(name.slice(from, s)) + `<mark class="kw">${escapeHtml(name.slice(s, e))}</mark>`;
      from = e;
    }
    return out + escapeHtml(name.slice(from));
  };
  /** 要塗紅的字：多詞組時用第一個必要詞（`法王 -大慈` → 塗「法王」） */
  const markNeedle = multiQ
    ? (parsed.clauses.find((c) => c.role !== 'excluded')?.text ?? '')
    : q;
  const hits: TermRow[] = [];
  if (usable && q) {
    // pure table scan: no source read, no full-text search, no VA walk
    for (let i = 0; i < names.length; i++) {
      const n = names[i];
      if (!nameOk(n)) continue;
      hits.push({ from: segs[i].from, to: segs[i].to, idx: i, name: n, count: 0 });
      if (hits.length >= 2000) break;
    }
  }

  let items: TermRow[] = [];
  let res: SearchResult | null = null;
  /** 一般模式只把「符合幾個詞條」的**數字**放進 #termsMode 按鈕裡（作者 2026-10-18：
      不寫「個詞條」）；詳細統計留在進階模式的 #termsMeta。 */
  const setMeta = (brief: string, full: string) => {
    if (countEl) { countEl.textContent = brief; countEl.hidden = !brief; }
    if (meta) { meta.textContent = full; meta.hidden = !advancedOn; }
  };
  if (!q) {
    items = segs.map((s, i) => ({ from: s.from, to: s.to, idx: i, name: '', count: 0 }));
    setMeta(fmtInt(segs.length),
      `${fmtInt(segs.length)} 個詞條（<${tag}> 包住的字）：未輸入條件，捲動分批載入全部`
        + '（開頭／中間／結尾要先輸入詞條）');
  } else if (usable) {
    items = hits;
    setMeta(fmtInt(hits.length),
      multiQ
        ? `「${q}」：${fmtInt(hits.length)} 個詞條符合（共 ${fmtInt(segs.length)} 個；+ 必須、− 排除）`
        : `「${q}」${modeName}：${fmtInt(hits.length)} 個詞條符合`
          + `（共 ${fmtInt(segs.length)} 個；只比對 <${tag}> 包住的字）`);
  } else {
    // no string table in this database: fall back to the full-text search + names
    res = await searchAutoVia(session, reader?.io ?? null, q);
    if (seq !== termsSeq) return;
    let counts: number[];
    if (res.truncated && !res.multi) {
      // the result is a 5,000-hit prefix; per-entry counts come from the postings
      counts = [];
      for (const s of segs) {
        const st = await session!.rangeStats(res.query, s.from, s.to);
        if (seq !== termsSeq) return;
        counts.push(st.count);
      }
    } else {
      counts = countHitsPerSegment(segs, res.hits);
    }
    const withHits = segs.map((s, i) => ({ ...s, idx: i, name: '', count: counts[i] }))
      .filter((s) => s.count > 0)
      .sort((a, b) => b.count - a.count);
    items = withHits;
    setMeta(fmtInt(withHits.length),
      `「${q}」：${fmtInt(withHits.length)} 個詞條有命中（此庫沒有 <${tag}> 字串表，先用內文搜尋）`);
  }
  if (!items.length) {
    list.innerHTML = '<p class="dim">沒有符合的詞條。</p>';
    return;
  }
  // Mounted a chunk at a time: fgdict has 22,648 詞條, so the list is complete but
  // the DOM only ever holds what the reader is looking at.
  await renderChunked(list, items, {
    // The indexer already STORED the innerText of every instance as a string table
    // (caches/詞 for fgdict, 22,648 entries in instance order); a database without it
    // falls back to a bounded source walk, per mounted chunk only.
    prepare: (slice, from, to) => {
      if (seq !== termsSeq) return;            // this chunk belongs to an older query
      if (usable) {
        // 只補「還沒有名字」的列，而且用那一列自己在 segs 裡的位置取名字。
        // （舊寫法用 slice 的位移去取 names[…]，所以一輸入查詢，清單就變成
        //  字典最前面的 N 個詞條 —— 「查法王卻列出 一、一一、一一心識」。）
        for (let i = from; i < to; i++) {
          const row = slice[i - from];
          if (!row.name) row.name = names[row.idx] ?? '';
        }
      } else {
        return nameSegs(slice, tag);
      }
    },
    html: (h) => `<div class="snippet" data-va="${h.from}" data-to="${h.to}">
        ${h.count > 0 ? `<div class="snippetHead">${fmtInt(h.count)} 筆</div>` : ''}
        <div><b>${markName(displayName(h.name), markNeedle)}</b></div></div>`,
    bind: (el, h) => {
      // pass the TERM as the token: it is what the status shows and what the painter
      // marks inside the line.
      // 詞條＝閱讀單位（作者 2026-10）：`$詞` 這個 scope 讓 <詞> 成為內文分界，
      // 所以內文只顯示「這個 <詞> 實例的 realm」（VA 到下一筆 <詞>，也就是整個詞條），
      // 不是整個 <檔>。`s="*"` 的目錄維持原本的節點 realm。
      el.onclick = (ev) => void revealHit(h.from, displayName(h.name) || tag, 1, {
        ...(mods(ev) ?? {}), exact: true, realm: { from: h.from, to: h.to },
      });
    },
  });
}
/** the `頁.n` folio list: label + the VA of that `<頁>` instance (cached) */
let folioCache: { label: string; va: number }[] | null = null;

async function folioEntries(): Promise<{ label: string; va: number }[]> {
  if (folioCache) return folioCache;
  const spec = treeScope(/^[^*/~$]+\.[^.]+$/);
  const dot = spec.lastIndexOf('.');
  if (!reader || dot <= 0) return [];
  const av = await reader.attributeValues(spec);
  const tagsC = reader.containers.get('tags');
  if (!av?.values?.length || !tagsC) return [];
  const byTag = new Map<string, number[]>();
  const out: { label: string; va: number }[] = [];
  for (let i = 0; i < av.values.length; i++) {
    const t = av.tags[i] || spec.slice(0, dot);
    const inst = ((av.pointers?.[i] ?? 0) & 0xffffff) - 1;
    if (inst < 0) continue;
    let list = byTag.get(t);
    if (!list) {
      const at = tagsC.names.indexOf(t);
      if (at < 0) continue;
      list = await reader.decodeBlockList('tags', at);
      byTag.set(t, list);
    }
    const va = list[inst];
    if (va === undefined) continue;
    out.push({ label: av.values[i], va });
  }
  out.sort((a, b) => a.label.localeCompare(b.label, 'en', { numeric: true }));
  folioCache = out;
  return out;
}

/**
 * 原書分頁 (`s="頁.n"`): the `<頁>` instances labelled by their `n` attribute.
 * Pick a folio from the list or type its label; either way the text jumps there.
 */
async function renderFolio(): Promise<void> {
  const meta = $('#folioMeta');
  const list = $('#folioList');
  if (!reader) { list.innerHTML = '<p class="dim">尚未開啟資料庫。</p>'; return; }
  const entries = await folioEntries();
  if (!entries.length) {
    meta.textContent = '';
    list.innerHTML = '<p class="dim">此庫沒有 <code>&lt;樹 s="標籤.屬性"&gt;</code> 的原書分頁。</p>';
    return;
  }
  const q = ($('#folioQuery') as HTMLInputElement).value.trim();
  let hit = entries;
  if (q) {
    const rank = (l: string) => (l === q ? 0 : l.startsWith(q) ? 1 : 2);
    hit = entries.filter((e) => e.label.includes(q));
    hit.sort((a, b) => rank(a.label) - rank(b.label));   // exact match first
  }
  meta.textContent = `${fmtInt(entries.length)} 個原書分頁`
    + (q ? `；「${q}」符合 ${fmtInt(hit.length)} 個` : '（可輸入頁碼；捲動分批載入全部）');
  if (!hit.length) {
    list.innerHTML = '<p class="dim">沒有符合的頁碼。</p>';
    return;
  }
  await renderChunked(list, hit, {
    html: (e) => `<div class="snippet${q && e.label === q ? ' active' : ''}" data-va="${e.va}">
      <div><b>${escapeHtml(e.label)}</b></div></div>`,
    bind: (el, e) => {
      // 原書分頁 is a milestone, not a hit: jump to the <頁> node itself
      // (mode:'node' gives the page its own realm, so the tab is named 1/2/… and a
      // repeat click reuses it instead of opening a second tab) and paint nothing.
      el.onclick = (ev) => { setJumpRange(null); void revealHit(e.va, e.label, 1, { ...(mods(ev) ?? {}), mode: 'node', noMark: true }); };
    },
  });
}
/* ------------------------------------------------------------------ 跳至（頁 id）
 *
 * 原書分頁（folio）要資料庫自己宣告 `<樹 s="頁.n">` 才出現；很多庫有 `<頁 id=…>` 卻沒宣告。
 * 這一頁改成直接讀 `attributes/頁.id`，所以「有 <頁> 標記的 adb」都有跳至可用。
 * 頁 id 是讀者認得的座標（大正藏 `49p15`、印順 `20p0065a`），輸入片段就能找。
 */
let jumpCache: { label: string; va: number }[] | null = null;

/** 這個庫有沒有 `<頁>` 實例（有的話左欄才顯示「跳至」分頁） */
export function hasPageTags(): boolean {
  return !!reader?.containers.get('tags')?.names.includes('頁');
}

async function jumpEntries(): Promise<{ label: string; va: number }[]> {
  if (jumpCache) return jumpCache;
  if (!reader) return [];
  const av = await reader.attributeValues('頁.id');
  const tagsC = reader.containers.get('tags');
  if (!av?.values?.length || !av.pointers || !tagsC) return [];
  const at = tagsC.names.indexOf('頁');
  if (at < 0) return [];
  const vas = await reader.decodeBlockList('tags', at);
  const out: { label: string; va: number }[] = [];
  for (let i = 0; i < av.values.length; i++) {
    const ptr = av.pointers[i];
    if (tagsC.names[(ptr >>> 24) & 0xff] !== '頁') continue;
    const va = vas[(ptr & 0xffffff) - 1];
    if (va === undefined) continue;
    out.push({ label: av.values[i], va });
  }
  // 只快取「有東西」的結果：這個函式會被跳至分頁在別的載入階段叫到，
  // 那時 tags 還沒備好會回空陣列；把空陣列記成答案，跳至就整個庫都空的了。
  if (out.length) jumpCache = out;
  return out;
}

/**
 * 詞典型 adb：`塊` 的內文就是詞形（lex 的 `<塊 id="w019952">(daḍḍhāni)</塊>`）。
 * 74,219 塊不可能每塊先讀一次 nodeLabel（約 11 秒），所以第一次要「按詞形跳」時，
 * 把 source 掃一遍（lex 31 MB／約 3 秒），建一次 詞形／id → VA 的索引，之後快取。
 */
interface BlockWord { label: string; va: number }
const blockWordCache = new WeakMap<object, Map<string, BlockWord>>();

function normWord(s: string): string {
  return s.replace(/^[（(]\s*/, '').replace(/\s*[）)]$/, '').trim().toLowerCase();
}

async function blockWordIndex(): Promise<Map<string, BlockWord>> {
  if (!reader) return new Map();
  const cached = blockWordCache.get(reader);
  if (cached) return cached;
  const tags = reader.containers.get('tags');
  const ti = tags?.names.indexOf('塊') ?? -1;
  if (!tags || ti < 0) return new Map();
  const vas = await reader.decodeBlockList('tags', ti);
  if (!vas.length) return new Map();
  const out = new Map<string, BlockWord>();
  const add = (key: string, label: string, va: number): void => {
    const k = key.toLowerCase();
    if (k && !out.has(k)) out.set(k, { label, va });
  };
  // 新 lex.adb 把詞形寫進 `塊 w="…"`：一次屬性表讀取就建好，不必掃 source。
  const wav = await reader.attributeValues('塊.w').catch(() => null);
  if (wav?.values?.length && wav.pointers) {
    for (let i = 0; i < wav.values.length; i++) {
      const ptr = wav.pointers[i];
      if (((ptr >>> 24) & 0xff) !== ti) continue;
      const va = vas[(ptr & 0xffffff) - 1];
      if (va === undefined) continue;
      const label = wav.values[i].replace(/^[（(]\s*/, '').replace(/\s*[）)]$/, '').trim();
      add(label, label, va);
    }
    const idav = await reader.attributeValues('塊.id').catch(() => null);
    if (idav?.values?.length && idav.pointers) {
      for (let i = 0; i < idav.values.length; i++) {
        const ptr = idav.pointers[i];
        if (((ptr >>> 24) & 0xff) !== ti) continue;
        const va = vas[(ptr & 0xffffff) - 1];
        if (va === undefined) continue;
        add(idav.values[i], idav.values[i], va);
      }
    }
    blockWordCache.set(reader, out);
    setStatus(`詞形索引完成：${fmtInt(out.size)} 個`, 'info');
    return out;
  }
  setStatus('建立詞形索引…（第一次，約幾秒）', 'info');
  await new Promise((r) => setTimeout(r, 0));
  const src = reader.containers.get('source');
  let text = '';
  for (let i = 0; src && i < src.count; i++) text += await reader.sourceText(i);
  const re = /<塊(?=[\s>])([^>]*)>([\s\S]*?)<\/塊>/g;
  let m: RegExpExecArray | null;
  let i = 0;
  while ((m = re.exec(text))) {
    const va = vas[i++];
    if (va === undefined) break;
    const body = decodeXmlEntities(m[2].replace(/<[^>]*>/g, '')).trim();
    const label = body.replace(/^[（(]\s*/, '').replace(/\s*[）)]$/, '').trim();
    if (label) add(label, label, va);
    const id = /\bid\s*=\s*"([^"]+)"/.exec(m[1])?.[1];
    if (id) add(id, label || id, va);
  }
  blockWordCache.set(reader, out);
  setStatus(`詞形索引完成：${fmtInt(out.size)} 個`, 'info');
  return out;
}

/** 輸入詞形／塊 id（可寫 `#lex/daḍḍhāni`）→ 跳到該塊；找不到回 false */
async function jumpByBlockWord(q: string): Promise<boolean> {
  if (!reader) return false;
  const tags = reader.containers.get('tags');
  if (!tags?.names.includes('塊')) return false;
  // `#lex/daḍḍhāni`：只認目前庫的 dbname（避免把別庫的詞當成本庫）
  const m = /^#?([^/\s]+)\/(.+)$/.exec(q.trim());
  if (m && m[1].toLowerCase() !== (reader.header.dbname ?? '').toLowerCase()) return false;
  const key = (m ? m[2] : q).trim();
  if (!key) return false;
  const idx = await blockWordIndex();
  const hit = idx.get(normWord(key)) ?? idx.get(key.toLowerCase());
  if (!hit) return false;
  setStatus(`跳到 ${hit.label}`, 'info');
  void revealHit(hit.va, hit.label, 1, { mode: 'node', noMark: true });
  return true;
}

/** 符合程度：完全相同 → 開頭 → 結尾（例：`0065a` 對 `20p0065a`）→ 中間 */
function jumpRank(label: string, q: string): number {
  if (label === q) return 0;
  if (label.startsWith(q)) return 1;
  if (label.endsWith(q)) return 2;
  return 3;
}

/** 從一段引用文字裡找頁 id（引用複製的格式會是《書》：「…」( Y 1pa001a )）。 */
function embeddedPage(entries: { label: string; va: number }[], q: string): { label: string; va: number } | null {
  let best: { label: string; va: number } | null = null;
  for (const e of entries) {
    if (e.label.length < 3) continue;
    const at = q.indexOf(e.label);
    if (at < 0) continue;
    const before = at > 0 ? q[at - 1] : '';
    const after = q[at + e.label.length] ?? '';
    // 頁 id 前後不能緊貼英數，避免把書名或引文中的數字當頁碼
    if (/[0-9A-Za-z]/.test(before) || /[0-9A-Za-z]/.test(after)) continue;
    if (!best || e.label.length > best.label.length) best = e;
  }
  return best;
}

/**
 * 跳至：列出（符合的）頁 id；`enter` 為真時直接跳到最接近的一頁。
 * 捲動分批載入，行為與原書分頁一致。
 */
/** 頁 id 可以省略 `p` 之後的前導 0：`8p52a` → `8p0052a`（作者 2026-10-29）。 */
function normalizePageQuery(q: string): string {
  const m = /^(\d+)[pP](\d+)(.*)$/.exec(q.trim());
  if (!m) return q.trim();
  return `${m[1]}p${m[2].padStart(4, '0')}${m[3]}`;
}

/* ---------------------------------------------------- 目錄路徑跳轉（1.2.3）
 * 作者 2026-11-01：`1.2.3` ＝第 1 書（層）→ 第 2 章 → 第 3 節，依 TOC 結構計數，
 * 不是解析標題文字。序／前言／自序算 0；同層沒有編號的節點照 TOC 順序接在後面。
 */
const TOC_TIERS = ['書', '章', '節', '項', '目', '小目', '細目'];
// 標題可能被書名號包住（〈印順法師序〉），所以看的是標題裡有沒有「序」這類字
const TOC_ORDINAL = /(?:序|前言|自序|序文|序言|原序|編序|推薦序|譯序|導讀)/;

/**
 * 這個查詢是不是目錄路徑（`1.2`、`一.二.三`）。
 * 作者 2026-11-01：`.` 與 `-` 可交錯，但**至少兩組數字**才觸發；
 * 含 `-` 的走節點序號（見 isTocIndexQuery），純 `.` 的走「序＝0」的智慧模式。
 */
export function isTocPathQuery(q: string): boolean {
  return /^[0-9一二三四五六七八九十]+(?:\.[0-9一二三四五六七八九十]+)+$/.test(q.trim());
}

/** 連字號（或混用）路徑：`1-3-4`、`1.2-3`；至少兩組、全部阿拉伯數字，0 起算 */
export function isTocIndexQuery(q: string): boolean {
  const s = q.trim();
  return s.includes('-') && /^\d+(?:[.-]\d+)+$/.test(s);
}

/** 中文數字 → 整數（`十`、`十一`、`二十三`；也接受阿拉伯數字） */
function tocNum(s: string): number | null {
  if (/^\d+$/.test(s)) return Number(s);
  const digits: Record<string, number> = {
    〇: 0, 零: 0, 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9,
  };
  let total = 0, cur = 0;
  for (const ch of s) {
    if (ch === '十') { total += (cur || 1) * 10; cur = 0; }
    else if (ch === '百') { total += (cur || 1) * 100; cur = 0; }
    else if (ch in digits) cur = digits[ch];
    else return null;
  }
  return total + cur;
}

/** 同一層的候選節點：有對應層名（書／章／…）就只取那個標籤，否則整層都算。 */
function tocLevel(nodes: TreeNode[], tier: string): TreeNode[] {
  const named = nodes.filter((n) => n.tag === tier);
  return named.length ? named : nodes;
}

/**
 * 依目錄樹跳到 `1.2.3`。認得的路徑一定回 true（成功或已顯示錯誤訊息）；
 * 不是路徑格式回 false，交給其他「跳至」語法。
 */
export async function jumpByTocPath(q: string): Promise<boolean> {
  const text = q.trim();
  if (!isTocPathQuery(text)) return false;
  if (!reader) return false;
  if (!dirTrees.length) {
    try { await loadDirectoryTrees(); } catch { /* 建不起來就下面報錯 */ }
  }
  const dt = dirTrees[dirActive] ?? dirTrees[0];
  if (!dt || !dt.roots.length) {
    setStatus(`找不到 ${text}（這個庫沒有可用的目錄樹）`, 'warn');
    return true;
  }
  const segs: number[] = [];
  for (const raw of text.split('.')) {
    const n = tocNum(raw);
    if (n == null) { setStatus(`看不懂路徑「${text}」`, 'warn'); return true; }
    segs.push(n);
  }
  let level: TreeNode[] = dt.roots;
  let node: TreeNode | null = null;
  const trail: string[] = [];
  for (let i = 0; i < segs.length; i++) {
    const tier = TOC_TIERS[i] ?? '';
    const pool = tocLevel(level, tier);
    const ords = pool.filter((n) => TOC_ORDINAL.test(n.label));
    const normals = pool.filter((n) => !TOC_ORDINAL.test(n.label));
    const n = segs[i];
    if (n === 0) node = ords[0] ?? null;
    else node = normals[n - 1] ?? null;
    if (!node) {
      const where = tier || `第 ${i + 1} 層`;
      const count = n === 0 ? 0 : normals.length;
      const why = n === 0
        ? (ords.length ? '序的位置不對' : `${where}沒有「序」`)
        : `${where}只有 ${count} 個`;
      setStatus(`找不到 ${text}（${why}）`, 'warn');
      return true;
    }
    trail.push(node.label || `VA ${node.va}`);
    level = node.children;
  }
  setJumpRange(null);
  await revealHit(node!.va, node!.label, 1, { mode: 'node', noMark: true });
  setStatus('已跳到 ' + trail.join(' › '), 'note');
  return true;
}

/**
 * 連字號路徑（`1-3-4`，作者 2026-11-01）：直接取同層第 n 個節點，**0 起算**。
 * 不做「序＝0」的重排，也不看中文數字／標題——就是 TOC 上該層節點的清單序號。
 */
export async function jumpByTocIndex(q: string): Promise<boolean> {
  const text = q.trim();
  if (!isTocIndexQuery(text)) return false;
  if (!reader) return false;
  if (!dirTrees.length) {
    try { await loadDirectoryTrees(); } catch { /* 建不起來就下面報錯 */ }
  }
  const dt = dirTrees[dirActive] ?? dirTrees[0];
  if (!dt || !dt.roots.length) {
    setStatus(`找不到 ${text}（這個庫沒有可用的目錄樹）`, 'warn');
    return true;
  }
  const segs = text.split(/[.-]/).map(Number);
  let level: TreeNode[] = dt.roots;
  let node: TreeNode | null = null;
  const trail: string[] = [];
  for (let i = 0; i < segs.length; i++) {
    const tier = TOC_TIERS[i] ?? '';
    const pool = tocLevel(level, tier);
    node = pool[segs[i]] ?? null;
    if (!node) {
      const where = tier || `第 ${i + 1} 層`;
      setStatus(`找不到 ${text}（${where}只有 ${pool.length} 個，序號從 0 起算）`, 'warn');
      return true;
    }
    trail.push(node.label || `VA ${node.va}`);
    level = node.children;
  }
  setJumpRange(null);
  await revealHit(node!.va, node!.label, 1, { mode: 'node', noMark: true });
  setStatus('已跳到 ' + trail.join(' › '), 'note');
  return true;
}

export async function renderJump(enter = false): Promise<void> {
  const meta = $('#jumpMeta');
  const list = $('#jumpList');
  if (!reader) { list.innerHTML = '<p class="dim">尚未開啟資料庫。</p>'; return; }
  const q = ($('#jumpQuery') as HTMLInputElement | null)?.value.trim() ?? '';
  // 目錄路徑（2026-11-01）：1.2.3／一.二.三；1-3-4 是 0 起算節點序號
  if (isTocPathQuery(q) || isTocIndexQuery(q)) {
    meta.textContent = '目錄路徑：按 Enter 跳到該節點（1.2.3 序＝0；1-3-4 為 0 起算序號）';
    list.innerHTML = '';
    if (enter) {
      if (isTocIndexQuery(q)) await jumpByTocIndex(q);
      else await jumpByTocPath(q);
    }
    return;
  }
  // 字元級位置（2026-10-30；2026-11-06 改成 `#`）：
  //   taisho?5p2c#12-34 ／ yl38p4#12-34 ／ foo?L123#5-12
  // 直接跳到那一段，並只把這幾個字塗色帶。
  const pos = parseCharPosition(q);
  if (pos) {
    const db = pos.db || reader.header.dbname;
    meta.textContent = `${db} ${pos.anchor} 第 ${pos.a}–${pos.b} 個字：按 Enter 跳到這一段並高亮`;
    list.innerHTML = '';
    if (enter) {
      const hit = await openCharPosition(pos);
      if (!hit) return;
      setStatus(`已跳到 ${hit.anchor} 第 ${hit.fromHan}–${hit.toHan} 個字`, 'info');
    }
    return;
  }
  // 大正藏引用（作者 2026-10-28）：
  //   「大正2，206a15-b13」「2，206a15」「大正二，206a15-b13」
  //   「(CBETA 2025.R1, T02, no. 99, p. 1a7-9)」「T02, no. 99, p. 1a7-9」
  // 這一種直接跳頁並把整段塗上色帶，不走下面的頁 id 清單。
  const cite = parseTaishoCite(q);
  if (cite) {
    const tail = cite.endCol
      ? `–${cite.endPage ?? cite.page}${cite.endCol}${cite.endLine ?? ''}`
      : (cite.endLine != null ? `–${cite.endLine}` : '');
    meta.textContent = `大正 ${cite.vol} 冊 ${cite.page}${cite.col}${cite.line}${tail}：按 Enter 跳到這一段`;
    list.innerHTML = '';
    if (enter) await jumpTaishoCite(cite);
    return;
  }
  // 引用複製的整段字串（尾端有 `#a-b` token）：大正引用先處理，這個放其後，
  // 才不會影響 `T02, no. 99, p. 1a7-9` 的既有路徑（作者 2026-11-06）。
  const embeddedPos = findCharPosition(q);
  if (embeddedPos) {
    const db = embeddedPos.db || reader.header.dbname;
    const span = embeddedPos.b > embeddedPos.a ? `${embeddedPos.a}-${embeddedPos.b}` : `${embeddedPos.a}`;
    meta.textContent = `引用字串含位置 ${db} ${embeddedPos.anchor}#${span}：按 Enter 跳到這一段並高亮`;
    list.innerHTML = '';
    if (enter) {
      const hit = await openCharPosition(embeddedPos);
      if (hit) setStatus(`已跳到 ${hit.anchor} 第 ${hit.fromHan}–${hit.toHan} 個字`, 'info');
    }
    return;
  }
  const entries = await jumpEntries();
  if (!entries.length) {
    meta.textContent = '';
    list.innerHTML = '<p class="dim">此庫沒有 <code>&lt;頁 id="…"&gt;</code> 的頁標記。</p>';
    return;
  }
  let hit = entries;
  // 省略前導 0 的寫法（8p52a）也接受：短寫與補零後兩種形式都比一次
  const qn = normalizePageQuery(q);
  // 講記代號（厚觀法師 2026-11-12）：`HG02p93`／`2p93` 也當成頁 id
  const forms = [...new Set([...pageAliasForms(q, reader?.header.dbname ?? ''), ...(qn && qn !== q ? [qn] : []), q])]
    .filter((f) => !!f);
  const rankOf = (label: string): number => {
    let best = 9;
    for (const f of forms) best = Math.min(best, jumpRank(label, f));
    return best;
  };
  if (q) {
    hit = entries.filter((e) => forms.some((f) => e.label.includes(f)));
    hit.sort((a, b) => rankOf(a.label) - rankOf(b.label)
      || a.label.localeCompare(b.label, 'en', { numeric: true }));
  }
  const go = (e: { label: string; va: number }) => {
    setJumpRange(null);            // 換頁就收起上一段的大正藏色帶
    // 頁跳轉要落在**那一行**、而且貼齊頂端（厚觀法師 2026-11-12 第三項）：
    // 原本 mode:'node' 會滾到節點開頭，敲 38p107 卻停在「第二節」的標題上。
    void revealHit(e.va, e.label, 1, { mode: 'hit', noMark: true, alignTop: true });
  };
  // 貼上「引用複製」的整段文字時，從裡面認出頁 id（例：( Y 1pa001a )）。
  const emb = q ? embeddedPage(entries, q) : null;
  if (emb && q !== emb.label) {
    meta.textContent = `引用字串含頁 id ${emb.label}：按 Enter 跳到這一段`;
    if (enter) { go(emb); return; }
    list.innerHTML = `<div class="snippet active" data-va="${emb.va}"><div><b>${escapeHtml(emb.label)}</b></div></div>`;
    list.querySelector<HTMLElement>('[data-va]')!.onclick = (ev) => {
      setJumpRange(null);
      void revealHit(emb.va, emb.label, 1, { ...(mods(ev) ?? {}), mode: 'hit', noMark: true, alignTop: true });
    };
    return;
  }
  if (enter && hit.length) { go(hit[0]); return; }
  const shown = qn && qn !== q ? qn : q;
  // 作者 2026-11-01：不必告知使用者「一共有多少頁」；只提示下一步。
  meta.textContent = q
    ? `「${shown}」：按 Enter 跳到最接近的一頁`
    : (reader.header.dbname?.toLowerCase() === 'fuyan'
      ? '輸入頁 id 的一部份即可（38p107、HG02p107 都行）；Enter 直接跳'
      : '輸入頁 id 的一部份即可；Enter 直接跳');
  if (!hit.length) {
    // 講記代號認得、但這本書還沒進來：說出書名，不要只回「沒有符合的頁 id」
    const miss = pageAliasMissing(q, reader.header.dbname ?? '');
    list.innerHTML = `<p class="dim">${miss ? `${escapeHtml(miss)}不在這個資料庫。` : '沒有符合的頁 id。'}</p>`;
    return;
  }
  await renderChunked(list, hit, {
    html: (e) => `<div class="snippet${qn && e.label === qn ? ' active' : ''}" data-va="${e.va}">
      <div><b>${escapeHtml(e.label)}</b></div></div>`,
    bind: (el, e) => {
      el.onclick = (ev) => { setJumpRange(null); void revealHit(e.va, e.label, 1, { ...(mods(ev) ?? {}), mode: 'hit', noMark: true, alignTop: true }); };
    },
  });
}

/**
 * 搜尋找不到時，把查詢當「跳至」語法再試一次（作者 2026-11-01：跳至分頁併入目錄樹）。
 *
 * 可接受的寫法：
 *   - 字元級位置：`taisho?5p2c#12-34`（選取選單「複製字元級位置」；舊 `j=` 仍相容）
 *   - 大正藏引用：`大正2，206a15-b13`／`T02, no. 99, p. 1a7-9`
 *   - 頁 id：`49p15`、`8p52a`（英文字母後的 0 可以省略）、含頁 id 的整段引用
 *
 * 回傳 true＝已跳頁；false＝不是可接受的語法（呼叫端再顯示「沒有結果」）。
 */
export async function jumpByQuery(q: string): Promise<boolean> {
  const text = q.trim();
  if (!text || !reader) return false;
  // 跳到註／釋（作者 2026-11-02）：`[11.001`＝跳到註、`]11.001`＝跳到釋文（一個字元前綴）。
  // 一定要有前綴：`11.001` 看起來就是目錄路徑（1.2.3），不加會和「跳到節點」衝突。
  const noteQ = parseNoteQuery(text);
  if (noteQ) return jumpToNote(noteQ);
  // 目錄路徑（2026-11-01）：1.2.3／一.二.三；1-3-4 是 0 起算節點序號
  if (isTocIndexQuery(text)) return jumpByTocIndex(text);
  if (isTocPathQuery(text)) return jumpByTocPath(text);
  const pos = parseCharPosition(text);
  if (pos) {
    const hit = await openCharPosition(pos);
    if (hit) setStatus(`已跳到 ${hit.anchor} 第 ${hit.fromHan}–${hit.toHan} 個字`, 'info');
    return !!hit;
  }
  // 引用複製字串尾端的 `#a-b`（大正引用先走，既有路徑不變）
  const cite = parseTaishoCite(text);
  if (cite) { await jumpTaishoCite(cite); return true; }
  const embeddedPos = findCharPosition(text);
  if (embeddedPos) {
    const hit = await openCharPosition(embeddedPos);
    if (hit) setStatus(`已跳到 ${hit.anchor} 第 ${hit.fromHan}–${hit.toHan} 個字`, 'info');
    return !!hit;
  }
  // 講記代號（厚觀法師 2026-11-12）：`HG02p93`／`2p93` 先翻成這個庫的頁 id（`38p93`）再走原路。
  // 這一步要**自己跳**，不能只丟給下面的頁 id 清單：清單（`jumpEntries`）是第一次用到才建，
  // 打代號的那一刻可能還沒好，於是 `38p93` 跳得動、`2p93` 卻回「沒有結果」
  // （2026-11-12 實測就是這樣，而信上已經跟法師說三種寫法都通——不能讓它不通）。
  const aliasPage = pageAliasForms(text, reader.header.dbname ?? '')[0];
  if (aliasPage) {
    const aliasVa = await anchorVa(reader, aliasPage);
    if (aliasVa != null) {
      setJumpRange(null);
      void revealHit(aliasVa, aliasPage, 1, { mode: 'hit', noMark: true, alignTop: true });
      return true;
    }
  }
  // 「引用複製」整段貼回來（厚觀法師 2026-11-12「字元級引用複製，我們都可以直接跳」）：
  // 文字裡是紙本頁碼（`p.93`）而不是頁 id（`38p93`），靠書名補前綴。
  const quotePage = pageIdFromQuote(text, reader.header.dbname ?? '');
  if (quotePage) {
    const qv = await anchorVa(reader, quotePage);
    if (qv != null) {
      setJumpRange(null);
      void revealHit(qv, quotePage, 1, { mode: 'hit', noMark: true, alignTop: true });
      return true;
    }
  }
  // 只打頁碼（`93`）不能猜：fuyan 三本書都有第 93 頁，猜錯就是跳到別本書（實測會落到
  // 《中觀論頌講記》去）。與其亂跳，不如告訴讀者怎麼寫（厚觀法師 2026-11-12 問的就是寫法）。
  // 只攔這種「一個庫裝好幾本書」的庫；一般庫的 `93` 照舊當第 93 頁。
  const barePage = /^\d{1,4}$/.test(text)
    ? pageAliasForms('2p' + text, reader.header.dbname ?? '')[0]
    : '';
  if (barePage) {
    setStatus(`請寫成「${barePage}」這樣（書的代號＋p＋頁碼）`, 'warn');
    return true;
  }
  // 先看整串是不是這個庫現成的頁 id（`yl38p24` 是 yl38 的頁 id，庫名本身就帶數字），
  // 是的話交給下面的頁 id 清單，不要被頁行引用搶走。
  const asPageId = await anchorVa(reader, text);
  const pc = asPageId != null ? null : parsePageCite(text, dbNameCandidates());
  if (pc && await jumpPageCite(pc)) return true;
  const entries = await jumpEntries();
  if (!entries.length) return jumpByBlockWord(text);
  const qn = normalizePageQuery(text);
  // 講記代號（厚觀法師 2026-11-12）：`HG02p93`／`2p93` → `38p93`
  const forms = [...new Set([...pageAliasForms(text, reader.header.dbname ?? ''), ...(qn && qn !== text ? [qn] : []), text])]
    .filter((f) => !!f);
  let hit = entries.filter((e) => forms.some((f) => e.label.includes(f)));
  if (!hit.length) {
    const emb = embeddedPage(entries, text);
    if (!emb) return false;
    hit = [emb];
  }
  hit.sort((a, b) => {
    const rank = (label: string): number => Math.min(...forms.map((f) => jumpRank(label, f)));
    return rank(a.label) - rank(b.label) || a.label.localeCompare(b.label, 'en', { numeric: true });
  });
  setJumpRange(null);
  void revealHit(hit[0].va, hit[0].label, 1, { mode: 'hit', noMark: true, alignTop: true });
  return true;
}

/** mount every row of the current tree (tests assert on the whole list) */
export async function growTreeFully(): Promise<number> {
  const box = $('#dirTree');
  if (!box) return 0;
  return await renderAllVirtualRows(box);
}

/** 把目錄捲到某個 VA（「在目錄中顯示目前位置」用；虛擬清單不能只靠 growUntil） */
export function scrollDirTreeToVa(va: number): boolean {
  const box = $('#dirTree');
  const d = dirTrees[dirActive];
  if (!box || !d) return false;
  const rows = flattenTree(d.roots, (n) => d.open.has(n.va));
  const i = rows.findIndex((r) => r.node.va === va);
  if (i < 0) return false;
  scrollVirtualToIndex(box, i);
  return true;
}

export const setDirLoading = (b: boolean): void => { dirLoading = b; };
export const setDirError = (s: string): void => { dirError = s; };

/** a fresh database drops every built tree and its caches */
export function resetScopes(): void {
  scopesGen++;          // 作廢還在跑的那一輪建樹（它的結果不能再進新庫）
  dirLoading = false;   // 新庫要能立刻開始建，不必等舊的那一輪收尾
  dirTrees = [];
  dirOrder = [];
  dirError = '';
  dirActive = 0;
  freqTree = -1;
  // 分頁名快取是 WeakMap（key＝reader）：換庫自然失效，不必（也不能）clear。
  folioCache = null;
  jumpCache = null;
  labelTables.clear();
  treePhases = {};
  setTierContext(null);      // 換庫：上一個庫的層級不能留在渲染器裡
}

import { SearchResult, SearchTree, TreeNode, buildTree, flattenTree, loadInstanceAttrs, loadTree, loadTrees, nodeOwningVa, parseScope } from './search';
import { searchAutoVia } from './backend';

// 修訂數變動：目錄樹已掛載的節點名稱即時轉紅（不重畫，保留捲動位置）
onEditsChange(() => {
  const edited = editedNodeVas(editSessionNow());
  document.querySelectorAll<HTMLElement>('#dirTree .tRow[data-va]').forEach((row) => {
    const n = findNode(dirOrder, Number(row.dataset.va));
    row.classList.toggle('edited', !!n && edited.has(n.va));
  });
});

/** the trees of ONE database (labelTables is a pure cache: dropped on switch) */
function snapshotScopes() {
  return { dirTrees, dirActive, dirError, treePhases, folioCache, jumpCache, freqTree };
}
function restoreScopes(s: any): void {
  dirTrees = s.dirTrees ?? [];
  dirActive = s.dirActive ?? 0;
  dirError = s.dirError ?? '';
  treePhases = s.treePhases ?? {};
  folioCache = s.folioCache ?? null;
  jumpCache = s.jumpCache ?? null;
  freqTree = s.freqTree ?? -1;
  labelTables.clear();
  dirLoading = false;
}
/** 診斷：目前目錄樹的扁平快照（含 parent／depth），給樹的測試用。 */
export function treeSnapshot(rootLabel?: string): { label: string; tag: string; depth: number; parent: string }[] {
  const d = dirTrees[dirActive];
  if (!d) return [];
  const out: { label: string; tag: string; depth: number; parent: string }[] = [];
  const walk = (ns: TreeNode[], parent: string) => {
    for (const n of ns) {
      out.push({ label: n.label || `#${n.index}`, tag: n.tag, depth: n.depth, parent });
      walk(n.children, n.label || `#${n.index}`);
    }
  };
  const start = rootLabel ? d.roots.filter((n) => (n.label ?? '').includes(rootLabel)) : d.roots;
  walk(start, '');
  return out;
}

/** 天干／地支序：目錄的「甲一、乙一…」即使同一個標籤、同一層，也依序換色。 */
const STEMS = '甲乙丙丁戊己庚辛壬癸';
const BRANCHES = '子丑寅卯辰巳午未申酉戌亥';

function semanticLevel(label?: string): number | null {
  const ch = [...(label ?? '').trim()][0];
  if (!ch) return null;
  const s = STEMS.indexOf(ch);
  if (s >= 0) return s;
  const b = BRANCHES.indexOf(ch);
  if (b >= 0) return STEMS.length + b;
  return null;
}

/** 有些庫（ys 的勝鬘經講記）天干／地支標題的標籤只是 <章>/<節>/<項>，
 *  tag 階層和「甲、乙、丙、丁」的語意階層不一致。這裡按標題序重掛一次：
 *  甲→書／所屬章節，乙→甲，丙→乙，丁→丙…；甲乙丙丁以外的節點不動。 */
function repairSemanticTree(roots: TreeNode[]): void {
  for (const book of roots) {
    if (book.tag !== '書') continue;
    const all = [...iterNodes(book.children)].sort((a, b) => a.va - b.va);
    const parentOf = new Map<TreeNode, TreeNode>();
    for (const n of all) for (const c of n.children) parentOf.set(c, n);
    const nearestNonSemantic = (n: TreeNode | undefined): TreeNode => {
      let p = n;
      while (p && p !== book && semanticLevel(p.label) != null) p = parentOf.get(p);
      return p ?? book;
    };
    const stack: (TreeNode | undefined)[] = [];
    let base: TreeNode = book;
    for (const node of all) {
      /**
       * 帶 `lv=` 的節點不參加語意重掛（《法華經講義》2026-11-16）。
       *
       * `lv` 是作者／編者在 Word 裡就編好的科判層號，`buildTree` 的 regroup 已按它
       * 疊好父子；再按「天干地支序」重掛一次會**跨品錯掛**：方便品的「丙二　正說」
       * 認到 lvl=2，就被掛回**序品**最後一個「乙x」底下（stack 只在甲層重置），
       * 於是品底下只剩「※前言」，天干科判全跑到上一品去 —— 厚觀法師看到的
       * 「點開一品只有前言」正是這個。ys 沒有 lv，照舊走這條路。
       */
      if (node.lv !== undefined) continue;
      const lvl = semanticLevel(node.label);
      if (lvl == null) continue;
      let parent: TreeNode;
      if (lvl === 0) {
        const cand = nearestNonSemantic(parentOf.get(node));
        if (cand !== book) base = cand;
        parent = base;
        stack.length = 0;
      } else {
        parent = stack[lvl - 1] ?? base;
        for (let j = lvl - 2; j >= 0 && parent === base; j--) {
          if (stack[j]) { parent = stack[j]; break; }
        }
      }
      let cur: TreeNode | undefined = parent;
      let cycle = false;
      while (cur) { if (cur === node) { cycle = true; break; } cur = parentOf.get(cur); }
      if (cycle) continue;
      // 先把 node 從所有舊 parent 拿掉（parentOf 在多次搬動後可能不是唯一參考）
      for (const p of all) {
        if (p === parent) continue;
        const at = p.children.indexOf(node);
        if (at >= 0) p.children.splice(at, 1);
      }
      if (book !== parent) {
        const at = book.children.indexOf(node);
        if (at >= 0) book.children.splice(at, 1);
      }
      if (!parent.children.includes(node)) parent.children.push(node);
      parentOf.set(node, parent);
      stack[lvl] = node;
      stack.length = lvl + 1;
    }
    const sortAndDepth = (n: TreeNode, depth: number) => {
      n.depth = depth;
      n.children.sort((a, b) => a.va - b.va);
      for (const c of n.children) sortAndDepth(c, depth + 1);
    };
    sortAndDepth(book, 0);
  }
}

async function resolveSemanticLabels(roots: TreeNode[]): Promise<void> {
  for (const n of iterNodes(roots)) {
    if (n.label || !['章', '節', '項'].includes(n.tag)) continue;
    n.label = await labelFor(n.tag, n.va, n.vaEnd);
  }
}

export { DirTree, collapseDirTree, countHitsPerSegment, countNodes, depthColor, dirActive, dirError, dirLoading, dirTrees, findNode, folioCache, folioEntries, freqSegments, hitBadge, labelFor, labelTableFor, labelTables, loadDirectoryTrees, lowerBound, nameSegs, realmHits, renderDirTree, renderFolio, renderFreq, renderGlossary, renderConcept, renderLatin, renderTerms, restoreScopes, snapshotScopes, syncTreeTabs, tagSegments, tagVas, treePhases, treeScope, wrappedText };

