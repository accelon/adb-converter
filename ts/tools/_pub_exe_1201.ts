/**
 * 一次性（2026-12-01）：主站補傳 exe／versions.json／accelon26.zip／12-01 release zip／fuyan.html。
 * 用於 deploy --site 主站 COS 中轉卡住（鏡像已上新、主站 exe/versions 還是 11-30 舊版）的情境。
 * 順序照 deploy.ts 規定：先 exe，後 versions.json。憑證沿用 .local/server.env（不打印）。
 *   cd ts && bun run tools/_pub_exe_1201.ts
 */
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';

const ROOT = resolve(import.meta.dir, '../..');
const LOCAL = resolve(ROOT, '.local');
const PLINK = 'C:\\Program Files\\PuTTY\\plink.exe';
const PSCP = 'C:\\Program Files\\PuTTY\\pscp.exe';
// [本機路徑(相對 adb-converter 根), 遠端路徑(相對 docroot/)]，先 exe 後 versions
const FILES: Array<[string, string]> = [
  ['build/pkg/accelon26.exe', 'accelon26.exe'],
  ['accelon3/versions.json', 'versions.json'],
  ['www/accelon26.zip', 'accelon26.zip'],
  ['www/releases/accelon26-2026-12-01.zip', 'releases/accelon26-2026-12-01.zip'],
  ['www/adb/fuyan.html', 'adb/fuyan.html'],
];

function die(m: string): never { console.error('✗ ' + m); process.exit(1); }
const envPath = resolve(LOCAL, 'server.env');
if (!existsSync(envPath)) die('找不到 ' + envPath);
const env: Record<string, string> = {};
for (const line of readFileSync(envPath, 'utf8').split(/\r?\n/)) {
  const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
  if (m) env[m[1].toUpperCase()] = m[2].trim().replace(/^["']|["']$/g, '');
}
if (!env.HOST || !env.USER || !env.PASS) die('server.env 的 HOST/USER/PASS 有空值');
const DOCROOT = (env.DOCROOT || '/var/www/html/accelon26').replace(/\/+$/, '');
const targets = [{ id: 'primary', label: '主站', host: env.HOST, port: env.PORT || '22', user: env.USER, pass: env.PASS,
  docroot: DOCROOT, hostkey: resolve(LOCAL, 'hostkey.txt') }];
if (env.MIRROR_HOST) targets.push({ id: 'mirror', label: '鏡像', host: env.MIRROR_HOST, port: env.MIRROR_PORT || env.PORT || '22',
  user: env.MIRROR_USER || env.USER, pass: env.MIRROR_PASS || env.PASS,
  docroot: (env.MIRROR_DOCROOT || DOCROOT).replace(/\/+$/, ''),
  hostkey: resolve(LOCAL, `hostkey-${env.MIRROR_HOST}.txt`) });

const locals = FILES.map(([rel, remote]) => {
  const lp = resolve(ROOT, rel);
  if (!existsSync(lp)) die('找不到 ' + lp);
  const sha = createHash('sha256').update(readFileSync(lp)).digest('hex');
  console.log(`本機 ${rel}  sha256 ${sha.slice(0, 16)}…  → ${remote}`);
  return { rel, lp, sha, remote };
});

function sh(cmd: string[], label: string): string {
  const r = Bun.spawnSync({ cmd, stdout: 'pipe', stderr: 'pipe' });
  const out = new TextDecoder().decode(r.stdout);
  const err = new TextDecoder().decode(r.stderr);
  if (r.exitCode !== 0) die(`${label}（exit ${r.exitCode}）\n${err || out}`);
  return out;
}

for (const t of targets) {
  console.log(`\n=== ${t.label} https://${t.host}/ ===`);
  if (!existsSync(t.hostkey)) die(`缺少 ${t.hostkey}`);
  const fp = readFileSync(t.hostkey, 'utf8').trim();
  const pw = resolve(LOCAL, `.pw-${t.id}.tmp`);
  writeFileSync(pw, t.pass + '\n', { mode: 0o600 });
  try {
    for (const l of locals) {
      const parts = l.remote.split('/');
      const rfile = parts.pop()!;
      const rdir = t.docroot + (parts.length ? '/' + parts.join('/') : '');
      sh([PSCP, '-batch', '-P', t.port, '-hostkey', fp, '-pwfile', pw, l.lp,
        `${t.user}@${t.host}:${rdir}/${rfile}.tmp`], `[${t.label}] 上傳 ${l.remote}`);
      const rs = resolve(LOCAL, `_rem-${t.id}.sh`);
      writeFileSync(rs, `cd '${rdir}' && chmod 644 '${rfile}.tmp' && mv -f '${rfile}.tmp' '${rfile}' && sha256sum '${rfile}'\n`, { mode: 0o600 });
      const out = sh([PLINK, '-batch', '-ssh', '-P', t.port, '-l', t.user, '-hostkey', fp, '-pwfile', pw, '-m', rs, t.host], `[${t.label}] ssh`);
      const found = out.match(/[0-9a-f]{64}/g) ?? [];
      if (found[0] === l.sha) console.log(`  ✓ ${l.remote} 線上 sha 一致（${l.sha.slice(0, 16)}…）`);
      else console.log(`  ✗ ${l.remote} 線上 sha 不符：${found[0] ?? '讀不到'}`);
      rmSync(rs, { force: true });
    }
  } finally {
    rmSync(pw, { force: true });
  }
}
console.log('\n完成');
