/**
 * 把研究用資料庫的 .adb 同步到主站與鏡像（作者 2026-10-29）。
 *
 *   cd ts && bun run tools/publish-adb.ts                       # index.txt 裡的每一個 adb，兩站
 *   cd ts && bun run tools/publish-adb.ts --files swjzz.adb,ys.adb
 *   cd ts && bun run tools/publish-adb.ts --mirror-only         # 只補鏡像
 *   cd ts && bun run tools/publish-adb.ts --primary-only
 *   cd ts && bun run tools/publish-adb.ts --files fuyan.adb --pull-primary
 *                                                                # 海外慢線（作者 2026-11-27）：
 *                                                                # 先直推鏡像 nissaya（法師用的，
 *                                                                # 也是下載入口），再請主站站端用
 *                                                                # curl 向鏡像公網拉齊——本機只上傳
 *                                                                # 一份，26 MB 不必再等半小時
 *   cd ts && bun run tools/publish-adb.ts --pscp               # 退回 pscp（預設走 rsync 斷線續傳）
 *   cd ts && bun run tools/publish-adb.ts --force              # 線上已一致也重推（實測 rsync 續傳用）
 *   # 預設 rsync 需本機 rsync＋deploy 金鑰＋站上 rsync，任一缺就自動退回 pscp。
 *   cd ts && bun run tools/publish-adb.ts --cos                # 走廣州 COS 中轉（作者 2026-11-28）
 *   cd ts && bun run tools/publish-adb.ts --no-cos             # 這次不要走 COS
 *
 * 來源是本機 `D:\accelon3`（作者維護的那一份）；只上傳線上 sha256 不同的檔案，
 * 上傳一律 `.tmp` → 原子 mv，再從真正的網址抓回來驗 sha256。
 *
 * 幾百 MB 的 adb（taisho 331 MB／wxzj 245 MB）怎麼傳：
 *   走 COS（`--cos` 或預設自動）時**分段＋可續傳**——
 *     ① 本機 → 桶：8 MB 一塊分塊上傳，**每塊都存 checkpoint**（`.local/cos-mp-*.json`）；
 *        中途中斷再跑同一支指令會**接著傳**（已上傳的塊以桶端 multipartListPart 為準，不重傳）。
 *     ② 桶 → 站：站端 `curl -C -` 從 `.cos.tmp` 現有長度**接著抓**（COS 支援 Range → 206）；
 *        預簽名 URL 15 分鐘過期 → 外層最多換 3 輪 URL，`.cos.tmp` 留著所以是接著抓不是重抓。
 *   實測（2026-11-28，40 MiB）：本機→桶 7～8 MB/s；主站→桶 **86 MB/s**（同地域內網）、
 *   鏡像→桶 **7 MB/s**（跨區）。比本機跨海直傳 154 kB/s 快 45～560 倍。
 *
 * 帳密與站點設定在 `.local/server.env`（見 tools/deploy.ts 的說明）。
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const ROOT = resolve(import.meta.dir, '../..');
const LOCAL = resolve(ROOT, '.local');
const PLINK = 'C:\\Program Files\\PuTTY\\plink.exe';
const PSCP = 'C:\\Program Files\\PuTTY\\pscp.exe';

const args = process.argv.slice(2);
const opt = (n: string, d = '') => { const i = args.indexOf('--' + n); return i >= 0 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : d; };
const MIRROR_ONLY = args.includes('--mirror-only');
const PRIMARY_ONLY = args.includes('--primary-only');
const SRC_DIR = resolve(opt('dir', 'D:\\accelon3'));
// 作者 2026-11-28：`.adb` 本體也要吃廣州 COS 中轉（作者「我正在加廣州 COS bucket 解決上傳慢的問題」）。
// 之前只有 deploy.ts（官網 HTML／exe／versions.json／zip）走桶，adb 仍是本機跨海直推 → 主站那段最慢。
// --cos 強制走、--no-cos 這次不走；預設自動：人在國內（TCP < 120ms）就直推，海外才繞桶。
const COS_FORCE = args.includes('--cos');
const COS_OFF = args.includes('--no-cos');

// 作者 2026-11-25：--rsync 嘗試斷線續傳（本機 choco cwRsync 在非互動環境多半 spawn 失敗→自動退 pscp）；
// 預設仍是 pscp（穩定）。加 --rsync 才會走 rsync，且任一檔失敗立即退 pscp 重傳該檔。
const USE_RSYNC = args.includes('--rsync');
const RSYNC_BIN = opt('rsync-bin', 'rsync');
const SSH_BIN = opt('ssh-bin', 'ssh');
const DEPLOY_KEY = resolve(LOCAL, 'deploy_ed25519');

const env: Record<string, string> = {};
for (const line of readFileSync(resolve(LOCAL, 'server.env'), 'utf8').split(/\r?\n/)) {
  const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
  if (m) env[m[1].toUpperCase()] = m[2].trim().replace(/^["']|["']$/g, '');
}
if (!env.HOST || !env.USER || !env.PASS) { console.error('server.env 缺少 HOST/USER/PASS'); process.exit(2); }

interface Target { id: 'primary' | 'mirror'; label: string; host: string; port: string; user: string; pass: string; docroot: string; base: string; hostkey: string }
const DOCROOT = (env.DOCROOT || '/var/www/html/accelon26').replace(/\/+$/, '');
const targets: Target[] = [{
  id: 'primary', label: '主站', host: env.HOST, port: env.PORT || '22', user: env.USER, pass: env.PASS,
  docroot: DOCROOT, base: (env.PRIMARY_URL || 'https://shutonggui.cn/accelon26/').replace(/\/+$/, '') + '/',
  hostkey: resolve(LOCAL, 'hostkey.txt'),
}];
if (env.MIRROR_HOST) {
  const h = env.MIRROR_HOST;
  targets.push({
    id: 'mirror', label: '鏡像', host: h, port: env.MIRROR_PORT || env.PORT || '22',
    user: env.MIRROR_USER || env.USER, pass: env.MIRROR_PASS || env.PASS,
    docroot: (env.MIRROR_DOCROOT || DOCROOT).replace(/\/+$/, ''),
    base: (env.MIRROR_URL || `https://${h}/accelon26/`).replace(/\/+$/, '') + '/',
    hostkey: resolve(LOCAL, `hostkey-${h}.txt`),
  });
}
const chosen = targets.filter((t) => (MIRROR_ONLY ? t.id === 'mirror' : PRIMARY_ONLY ? t.id === 'primary' : true));
// 海外慢線（作者 2026-11-27）：--pull-primary ＝ 本機只把檔推給鏡像（nissaya，法師用的下載入口），
// 主站（shutonggui）改由站端 curl 向鏡像公網拉齊。鏡像必須排在第一位先推。
const PULL_PRIMARY = args.includes('--pull-primary');
if (PULL_PRIMARY) {
  if (!targets.some((t) => t.id === 'mirror')) { console.error('--pull-primary 需要 server.env 有 MIRROR_HOST'); process.exit(2); }
  if (!chosen.some((t) => t.id === 'mirror')) { console.error('--pull-primary 需要鏡像也在上傳目標內（別和 --primary-only 併用）'); process.exit(2); }
  chosen.sort((a, b) => (a.id === 'mirror' ? -1 : 0) - (b.id === 'mirror' ? -1 : 0));
}
if (!chosen.length) { console.error('沒有可同步的站'); process.exit(2); }

// 檔案清單：--files，或 www/adb/index.txt 的每一筆
function indexFiles(): string[] {
  const out: string[] = [];
  const p = resolve(ROOT, 'www/adb/index.txt');
  if (existsSync(p)) {
    for (const line of readFileSync(p, 'utf8').split(/\r?\n/)) {
      const t = line.trim();
      if (t && !t.startsWith('#')) out.push(t.split(/\t+|\s{2,}/)[0].trim());
    }
  }
  // 不列在頁面、但要同步的大檔（taisho/wxzj）
  const extra = resolve(ROOT, 'deploy/adb-extra.txt');
  if (existsSync(extra)) {
    for (const line of readFileSync(extra, 'utf8').split(/\r?\n/)) {
      const t = line.trim();
      if (t && !t.startsWith('#') && !out.some((x) => x.toLowerCase() === t.toLowerCase())) out.push(t);
    }
  }
  return out;
}
const MAX_PUBLIC = 41 * 1024 * 1024;   // 大於 41 MB 的底座仍可整檔下載，但要明確加 --allow-large
                                       // （作者 2026-12-19：30→31 MiB，ys.adb 注文照原書斷行後 30.06 MiB；
                                       //   作者 2026-12-30 裁「自動更新 放寬到 40MB」→ 31→41 MiB，
                                       //   讓合併了《俱舍論講義》的 fuyan.adb（約 33.4 MiB）不用帶 --allow-large，
                                       //   與 adb-update.ts 的 LARGE_ADB_BYTES＝40 MiB 留 1 MiB 餘量）
const ALLOW_LARGE = args.includes('--allow-large');
const FORCE = args.includes('--force');   // 即便線上 sha 已相同也重推（用來實測 rsync 續傳）
let statuses: Record<string, { status?: string }> = {};
try { statuses = JSON.parse(readFileSync(resolve(ROOT, 'deploy/adb-status.json'), 'utf8')); } catch { /* none */ }
const requested = (opt('files', '') ? opt('files', '').split(',') : indexFiles()).map((s) => s.trim()).filter(Boolean);
const files: string[] = [];
for (const name of requested) {
  if (statuses[name]?.status && statuses[name].status !== 'available') {
    console.warn('  ! ' + name + ' 狀態是 ' + statuses[name].status + '，不公開上傳（施工中）');
    continue;
  }
  const p = resolve(SRC_DIR, name);
  const size = existsSync(p) ? statSync(p).size : 0;
  if (size > MAX_PUBLIC && !ALLOW_LARGE) {
    console.warn('  ! ' + name + ' ' + (size / 1048576).toFixed(1) + ' MB > '
      + (MAX_PUBLIC / 1048576).toFixed(0) + ' MiB：大型底座要整檔散布時加 --allow-large');
    continue;
  }
  files.push(name);
}
if (!files.length) { console.error('沒有要上傳的 adb（施工中的庫不上傳；>'
  + (MAX_PUBLIC / 1048576).toFixed(0) + ' MiB 需 --allow-large）'); process.exit(2); }

const shaOf = (b: Uint8Array | Buffer): string => createHash('sha256').update(b).digest('hex');
const local = new Map<string, { path: string; sha: string; size: number }>();
for (const name of files) {
  const path = resolve(SRC_DIR, name);
  if (!existsSync(path)) { console.error('找不到 ' + path); process.exit(2); }
  const buf = readFileSync(path);
  local.set(name, { path, sha: shaOf(buf), size: buf.length });
  console.log(`本機 ${name}  ${(buf.length / 1048576).toFixed(1)} MiB  sha256 ${shaOf(buf).slice(0, 16)}…`);
}

const sh = (cmd: string[], label: string): string => {
  const r = Bun.spawnSync({ cmd, stdout: 'pipe', stderr: 'pipe' });
  const out = new TextDecoder().decode(r.stdout).trim();
  const err = new TextDecoder().decode(r.stderr).trim();
  if (r.exitCode !== 0) { console.error(`✗ ${label}（exit ${r.exitCode}）\n${out}\n${err}`); throw new Error(label); }
  return out;
};

function fingerprint(t: Target): string {
  for (const p of [t.hostkey, ...(t.id === 'primary' ? [resolve(LOCAL, 'hostkey.txt')] : [])]) {
    if (existsSync(p)) { const s = readFileSync(p, 'utf8').trim(); if (s) return s; }
  }
  console.error('缺少主機金鑰：' + t.hostkey + '（先用 deploy.ts 連一次）');
  process.exit(2);
}

let _rsyncLocal: boolean | null = null;
function rsyncLocalOk(): boolean {
  if (_rsyncLocal === null) { try { _rsyncLocal = Bun.spawnSync({ cmd: [RSYNC_BIN, '--version'] }).exitCode === 0; } catch { _rsyncLocal = false; } }
  return _rsyncLocal;
}

// ---- 廣州 COS 中轉（作者 2026-11-28）------------------------------------------------
// 做法與 deploy.ts 的 pullViaCos() 同一套（已實測可用）：
//   本機 put 到 ap-guangzhou 桶（加速域名）→ 簽 15 分鐘預簽名 GET → 主站站端 curl 走內網拉。
// 桶裡的物件放在 deploy/<時間戳>/adb/ 前綴下，靠既有的生命週期規則（1 天）清除。
//
// ⚠ 上傳用 `cos-multipart.ts` 的**自製分塊上傳**，不用 SDK 的 `sliceUploadFile`：
//   它內部會先「列桶」（GET /?uploads）找可續傳的 UploadId → 桶層級 → 子賬號若只有
//   物件層級權限就 403 AccessDenied（Resource: "/"）。自製那條路只要 PutObject 權限。
import { loadCos as loadCosCfg, cosPut as cosPutFile, cosGetUrl as cosSignedGetUrl } from './cos-multipart';

let _cos: Awaited<ReturnType<typeof loadCosCfg>> | null = null;
async function loadCos(): Promise<typeof _cos> {
  if (_cos === null) {
    _cos = await loadCosCfg();
    if (!_cos) {
      if (COS_FORCE) { console.error('--cos 需要 .local/cos.env（COS_SECRET_ID／COS_SECRET_KEY／COS_BUCKET）'); process.exit(2); }
      console.log('· .local/cos.env 不完整 → 這次不走 COS');
    }
  }
  return _cos;
}

// 位置自動判定：主站 TCP 連線時間。實測馬來西亞→廣州 460～570ms、國內→國內 <40ms，取 120ms 為界。
let _near: boolean | null = null, _nearMs = 0;
async function primaryIsNear(t: Target): Promise<boolean> {
  if (_near !== null) return _near;
  for (const url of [t.base + 'versions.json', t.base]) {
    try {
      const p = Bun.spawn(['curl', '-s', '--noproxy', '*', '-r', '0-0', '-m', '10', '-o', '/dev/null',
        '-w', '%{time_connect}', url], { stdout: 'pipe', stderr: 'ignore' });
      const ms = Number((await new Response(p.stdout).text()).trim()) * 1000;
      await p.exited;
      if (Number.isFinite(ms) && ms > 0) { _nearMs = ms; _near = ms < 120; return _near; }
    } catch { /* 換下一個 url 再試 */ }
  }
  console.log('· 探不到主站連線時間 → 依海外模式處理');
  _near = false;
  return false;
}

let failures = 0;
for (const t of chosen) {
  const fp = fingerprint(t);
  const pw = resolve(LOCAL, `.pw-${t.id}.tmp`);
  writeFileSync(pw, t.pass + '\n', { mode: 0o600 });
  const remote = (script: string): string => {
    const f = resolve(LOCAL, `.remote-${t.id}.sh`);
    writeFileSync(f, script);
    try {
      return sh([PLINK, '-batch', '-ssh', '-P', t.port, '-l', t.user, '-hostkey', fp, '-pwfile', pw, '-m', f, t.host], `[${t.label}] ssh`);
    } finally { rmSync(f, { force: true }); }
  };
  try {
    console.log(`\n=== ${t.label} ${t.base} ===`);
    remote(`mkdir -p '${t.docroot}/adb'\n`);   // 新主機第一次同步時還沒有 adb/
    // ---- 海外慢線：主站不從本機上傳，改由站端 curl 向鏡像公網拉齊 ----
    if (PULL_PRIMARY && t.id === 'primary') {
      const mirror = targets.find((x) => x.id === 'mirror')!;
      const hasCurl = remote(`command -v curl >/dev/null 2>&1 && echo YES || echo NO`).trim().endsWith('YES');
      if (!hasCurl) {
        console.warn('  ! 主站沒有 curl → 這站退回本機直推');
      } else {
        console.log(`  主站向鏡像拉齊（本機只上傳鏡像那一份）：${mirror.base}adb/`);
        for (const name of files) {
          const l = local.get(name)!;
          const cur = remote(`cd '${t.docroot}/adb' && sha256sum '${name}' 2>/dev/null || echo MISSING\n`).trim();
          if (cur.startsWith(l.sha) && !FORCE) { console.log(`  = ${name} 已是最新`); continue; }
          console.log(`  ← ${name}（${cur === 'MISSING' ? '站上沒有' : '線上不同'}）拉 ${mirror.base}adb/${name} …`);
          const out = remote(`cd '${t.docroot}/adb' && curl -fL --connect-timeout 20 --retry 3 --retry-delay 5 `
            + `-o '${name}.tmp' '${mirror.base}adb/${name}' `
            + `&& chmod 644 '${name}.tmp' && mv -f '${name}.tmp' '${name}' && ls -l '${name}' && sha256sum '${name}'\n`);
          console.log(out.split(/\r?\n/).map((s) => '    ' + s).join('\n'));
        }
        const again = remote(`cd '${t.docroot}/adb' && sha256sum ${files.map((n) => `'${n}'`).join(' ')} 2>&1 || true\n`);
        for (const line of again.split(/\r?\n/)) {
          const m = /^([0-9a-f]{64})\s+\*?(.+)$/.exec(line.trim());
          if (!m) continue;
          const ok = m[1] === local.get(m[2].trim())?.sha;
          console.log(`  ${ok ? '✓' : '✗'} ${m[2].trim()}  ${m[1].slice(0, 16)}…`);
          if (!ok) failures++;
        }
        continue;
      }
    }
    // 決定這站用 rsync 還是 pscp：本機有 rsync ＋ 有金鑰 ＋ 站上有 rsync → rsync，否則 pscp。
    let useRsync = USE_RSYNC && rsyncLocalOk() && existsSync(DEPLOY_KEY);
    if (useRsync) { try { useRsync = remote(`command -v rsync >/dev/null 2>&1 && echo YES || echo NO`).trim().endsWith('YES'); } catch { useRsync = false; } }
    if (USE_RSYNC && !useRsync) console.log(`  （rsync 不可用：${!rsyncLocalOk() ? '本機無 rsync' : !existsSync(DEPLOY_KEY) ? '未 --setup-key' : '站上無 rsync'} → 這站用 pscp）`);
    else if (useRsync) console.log('  傳輸=rsync（斷線可續傳）');
    const listing = remote(`cd '${t.docroot}/adb' && sha256sum ${files.map((n) => `'${n}'`).join(' ')} 2>&1 || true\n`);
    const online = new Map<string, string>();
    for (const line of listing.split(/\r?\n/)) {
      const m = /^([0-9a-f]{64})\s+\*?(.+)$/.exec(line.trim());
      if (m) online.set(m[2].trim(), m[1]);
    }
    // ---- 廣州 COS 中轉（作者 2026-11-28）：本機 put 到桶，站端 curl 走內網/跨區拉 ----
    // 主站在廣州、桶也在廣州 → 站端走**內網**（實測 86 MB/s）；鏡像是境外站，從廣州桶拉
    // 仍有 7 MB/s（比本機跨海直傳 154 kB/s 快 45 倍）→ **兩站都走桶**，本機只上傳一份。
    // 桶裡的物件放 deploy/<戳>/adb/ 前綴，靠生命週期規則 1 天清掉。
    let cosCfg: Awaited<ReturnType<typeof loadCosCfg>> = null;
    if (!COS_OFF) {
      cosCfg = await loadCos();
      if (cosCfg && !COS_FORCE) {
        // 一次判定（對主站量）：人在國內 → 兩站都直推；海外 → 兩站都走桶
        const near = await primaryIsNear(t);
        if (near) {
          console.log(`主站 ${t.host} TCP 連線 ${_nearMs.toFixed(0)}ms → 判定人在國內，兩站都直推不繞 COS`);
          cosCfg = null;
        }
      }
    }
    const stamp = new Date().toISOString().slice(0, 19).replace(/[-: T]/g, '');
    for (const name of files) {
      const l = local.get(name)!;
      const o = online.get(name);
      if (o === l.sha && !FORCE) { console.log(`  = ${name} 已是最新`); continue; }
      if (cosCfg) {
        console.log(`  ↑ ${name}（${o === l.sha ? '--force 重推' : o ? '線上不同' : '線上沒有'}）→ COS 中轉（${cosCfg.region}）…`);
        const key = `deploy/${stamp}/adb/${name}`;
        const t0 = Date.now();
        const how = await cosPutFile(cosCfg, key, l.path);
        const secs = (Date.now() - t0) / 1000;
        console.log(`    本機→廣州桶 ${(l.size / 1048576).toFixed(1)} MiB／${secs.toFixed(1)}s ≈ ${(l.size / 1048576 / secs).toFixed(2)} MB/s（${how === 'multipart' ? '分塊（可續傳）' : '整檔'}）`);
        // 站端續傳：curl -C - 從 .cos.tmp 現有長度接著抓（實測預簽名 URL 支援 Range → 206）；
        // 預簽名 URL 15 分鐘會過期 → 外層最多 3 輪，每輪換新 URL（.cos.tmp 留著 → 接著抓）。
        let ok = false;
        for (let attempt = 1; attempt <= 3 && !ok; attempt++) {
          const url = await cosSignedGetUrl(cosCfg, key);
          const out = remote(
            `cd '${t.docroot}/adb' || exit 1\n`
            + `f='${name}.cos.tmp'; want=${l.size}\n`
            + `for i in 1 2 3 4 5 6; do\n`
            + `  sz=$(stat -c %s "$f" 2>/dev/null || echo 0)\n`
            + `  if [ "$sz" -ge "$want" ]; then break; fi\n`
            + `  curl -fsSL -C - --retry 3 --retry-delay 3 --connect-timeout 20 -m 3600 -o "$f" '${url}' || true\n`
            + `done\n`
            + `sz=$(stat -c %s "$f" 2>/dev/null || echo 0)\n`
            + `if [ "$sz" -ge "$want" ]; then chmod 644 "$f" && mv -f "$f" '${name}' && ls -l '${name}' && sha256sum '${name}'; `
            + `else echo "PARTIAL $sz/$want"; fi\n`);
          console.log(out.split(/\r?\n/).map((s) => '    ' + s).join('\n'));
          const last = out.trim().split(/\r?\n/).pop() ?? '';
          const m = /^([0-9a-f]{64})\s+\*?(.+)$/.exec(last.trim());
          if (m && m[1] === l.sha && m[2].trim() === name) ok = true;
          else if (attempt < 3) console.log('  · 站端還沒拿到完整檔（換新 URL 再試，續傳接著抓）');
        }
        if (!ok) { console.error(`  ✗ ${t.label} ${name}：經桶中轉後 sha 不符`); failures++; }
        continue;
      }
      console.log(`  ↑ ${name}（${o === l.sha ? '--force 重推' : o ? '線上不同' : '線上沒有'}）…`);
      if (useRsync) {
        try {
          const rsh = `${SSH_BIN} -i "${DEPLOY_KEY}" -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new -p ${t.port}`;
          sh([RSYNC_BIN, '-a', '--partial', '--info=progress2', '-z', '--timeout=180', '-e', rsh,
            l.path, `${t.user}@${t.host}:${t.docroot}/adb/${name}.tmp`], `[${t.label}] rsync 上傳 ${name}`);
        } catch (e) {
          console.error(`  ⚠ rsync 失敗（${String((e as Error)?.message ?? e).split('\n').pop()}）→ 改用 pscp 重傳 ${name}`);
          useRsync = false;
          sh([PSCP, '-batch', '-P', t.port, '-hostkey', fp, '-pwfile', pw, l.path,
            `${t.user}@${t.host}:${t.docroot}/adb/${name}.tmp`], `[${t.label}] 上傳 ${name}`);
        }
      } else {
        sh([PSCP, '-batch', '-P', t.port, '-hostkey', fp, '-pwfile', pw, l.path,
          `${t.user}@${t.host}:${t.docroot}/adb/${name}.tmp`], `[${t.label}] 上傳 ${name}`);
      }
      const out = remote(`cd '${t.docroot}/adb' && chmod 644 '${name}.tmp' && mv -f '${name}.tmp' '${name}' && ls -l '${name}' && sha256sum '${name}'\n`);
      console.log(out.split(/\r?\n/).map((s) => '    ' + s).join('\n'));
    }
    // 線上 sha256 複驗（不必重新下載 100 MB）
    const again = remote(`cd '${t.docroot}/adb' && sha256sum ${files.map((n) => `'${n}'`).join(' ')}\n`);
    for (const line of again.split(/\r?\n/)) {
      const m = /^([0-9a-f]{64})\s+\*?(.+)$/.exec(line.trim());
      if (!m) continue;
      const name = m[2].trim();
      const ok = m[1] === local.get(name)?.sha;
      console.log(`  ${ok ? '✓' : '✗'} ${name}  ${m[1].slice(0, 16)}…`);
      if (!ok) failures++;
    }
  } catch (e) {
    console.error('✗ ' + t.label + '：' + String((e as Error)?.message ?? e));
    failures++;
  } finally {
    rmSync(pw, { force: true });
  }
}
if (failures) process.exit(1);
console.log(`\n✓ ${files.length} 個 adb 在 ${chosen.length} 個站都與本機一致`);
