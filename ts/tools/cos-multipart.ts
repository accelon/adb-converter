/**
 * 廣州 COS 上傳小工具（作者 2026-11-28）。
 *
 * 為什麼不用 SDK 的 `sliceUploadFile`：
 *   它內部（`getUploadIdAndPartList` → `wholeMultipartList` → `multipartList`）會**先列桶**
 *   （`GET /?uploads`，列舉桶內未完成的分塊上傳）來找可續傳的 UploadId。
 *   那是**桶層級**請求 → 子賬號若只有物件層級權限，就會吃到
 *   `403 AccessDenied`（`Resource: "/"`）。實測：`getBucket` 403、`multipartInit` OK、
 *   `multipartUpload` OK —— 分塊上傳本身沒問題，卡在「列桶」那一步。
 *
 * 這裡改成自己走三支**物件層級**的 API（multipartInit → multipartUpload → completeMultipartUpload），
 * 完全不需要列桶權限；權限只要 `name/cos:PutObject` 就夠（SDK 那條路另外還要
 * `name/cos:ListBucketMultipartUploads`，權限範圍比較大）。
 *
 * 憑證只從 `.local/cos.env` 讀，不印出、不寫進任何檔案。
 */
import { createHash } from 'node:crypto';
import { readFileSync, statSync, openSync, readSync, closeSync, writeFileSync, rmSync } from 'node:fs';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

export interface CosCfg {
  put: any;          // 加速域名（UseAccelerate: true）用來上傳
  get: any;          // 一般域名，用來簽預簽名 GET
  bucket: string;
  region: string;
}

const LOCAL = resolve(import.meta.dir, '../../.local');

/** 讀 .local/cos.env；檔案不在或欄位不齊回 null（呼叫端決定要不要報錯）。 */
export async function loadCos(): Promise<CosCfg | null> {
  const p = resolve(LOCAL, 'cos.env');
  if (!existsSync(p)) return null;
  const e: Record<string, string> = {};
  for (const line of readFileSync(p, 'utf8').split(/\r?\n/)) {
    const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (m) e[m[1].toUpperCase()] = m[2].trim().replace(/^["']|["']$/g, '');
  }
  if (!e.COS_SECRET_ID || !e.COS_SECRET_KEY || !e.COS_BUCKET) return null;
  const COS = ((await import('cos-nodejs-sdk-v5')) as any).default;
  // 加速域名必須由 SDK 自己組 host 並配套簽名（UseAccelerate）；事後換域名會 SignatureDoesNotMatch。
  return {
    put: new COS({ SecretId: e.COS_SECRET_ID, SecretKey: e.COS_SECRET_KEY, UseAccelerate: true }),
    get: new COS({ SecretId: e.COS_SECRET_ID, SecretKey: e.COS_SECRET_KEY }),
    bucket: e.COS_BUCKET,
    region: e.COS_REGION || 'ap-guangzhou',
  };
}

export function cosBucketName(cfg: CosCfg): string { return cfg.bucket; }
export function cosRegion(cfg: CosCfg): string { return cfg.region; }

/** 站上下內網用的 15 分鐘預簽名 GET（普通廣州域名，站上解析到 169.254.*＝內網）。 */
export function cosGetUrl(cfg: CosCfg, key: string): Promise<string> {
  return new Promise((res, rej) => cfg.get.getObjectUrl(
    { Bucket: cfg.bucket, Region: cfg.region, Key: key, Method: 'GET', Expires: 900, Sign: true },
    (e: unknown, d: { Url?: string } | undefined) => (e || !d?.Url) ? rej(new Error('COS 簽名失敗：' + JSON.stringify(e).slice(0, 200))) : res(d.Url)));
}

const PART = 8 * 1024 * 1024;      // 8 MB／塊（COS 單塊 1 MB～10 GB，最多 10,000 塊）
const RETRY = 3;

function readChunk(fd: number, buf: Buffer, pos: number, len: number): Buffer {
  let got = 0;
  while (got < len) {
    const n = readSync(fd, buf, got, len - got, pos + got);
    if (n <= 0) break;
    got += n;
  }
  return buf.subarray(0, got);
}

/**
 * 分塊上傳一個本機檔（不列桶、不需要 ListBucketMultipartUploads 權限）。
 * 逐塊上傳→每塊 ETag 收起來→一次 complete。任一塊重試 3 次。
 */
export async function cosPutMultipart(cfg: CosCfg, key: string, file: string): Promise<void> {
  const size = statSync(file).size;
  const base = { Bucket: cfg.bucket, Region: cfg.region, Key: key };
  const uploadId: string = await new Promise((res, rej) =>
    cfg.put.multipartInit(base, (e: any, d: any) =>
      e || !d?.UploadId ? rej(new Error('multipartInit 失敗：' + JSON.stringify(e).slice(0, 200))) : res(d.UploadId)));

  const fd = openSync(file, 'r');
  try {
    const parts: Array<{ PartNumber: number; ETag: string }> = [];
    const total = Math.ceil(size / PART) || 1;
    for (let i = 0; i < total; i++) {
      const pos = i * PART;
      const len = Math.min(PART, size - pos);
      const buf = readChunk(fd, Buffer.alloc(len), pos, len);
      let done = false;
      for (let attempt = 1; attempt <= RETRY && !done; attempt++) {
        try {
          const r: any = await new Promise((res, rej) =>
            cfg.put.multipartUpload({ ...base, UploadId: uploadId, PartNumber: i + 1, Body: buf },
              (e: any, d: any) => (e ? rej(e) : res(d))));
          const etag = String(r?.ETag ?? r?.headers?.etag ?? '').replace(/"/g, '');
          if (!etag) throw new Error('UploadPart 沒有回 ETag');
          parts.push({ PartNumber: i + 1, ETag: etag });
          done = true;
        } catch (e) {
          if (attempt === RETRY) throw new Error(`第 ${i + 1} 塊上傳失敗：${JSON.stringify(e).slice(0, 200)}`);
          console.log(`  · 第 ${i + 1} 塊重試（${attempt}/${RETRY}）：${JSON.stringify(e).slice(0, 120)}`);
          await new Promise((r) => setTimeout(r, attempt * 1000));
        }
      }
    }
    await new Promise<void>((res, rej) =>
      cfg.put.multipartComplete({ ...base, UploadId: uploadId, Parts: parts },
        (e: any) => (e ? rej(new Error('multipartComplete 失敗：' + JSON.stringify(e).slice(0, 200))) : res())));
  } catch (e) {
    // 留下未完成的分塊上傳會佔空間；盡力中止（沒權限就算了，靠生命週期規則清）
    try {
      cfg.put.multipartAbort({ ...base, UploadId: uploadId }, () => { /* ignore */ });
    } catch { /* ignore */ }
    throw e;
  } finally {
    closeSync(fd);
  }
}

// ---- 續傳（作者 2026-11-28：adb 常有數百 MB，上傳中斷要能接著傳）---------------------
// 做法：在本機 .local/ 留一份 checkpoint（uploadId＋已完成的塊），中斷後再跑同一支指令
// 就從斷點接著傳；已上傳的塊以**桶端的 multipartListPart** 為準（物件層級權限，不用列桶）。
export interface MpCheckpoint {
  bucket: string; region: string; key: string; uploadId: string;
  size: number; mtimeMs: number; parts: Array<{ PartNumber: number; ETag: string }>;
}

function ckptPath(key: string): string {
  const h = createHash('sha1').update(key).digest('hex').slice(0, 16);
  return resolve(LOCAL, `cos-mp-${h}.json`);
}

function readCkpt(p: string): MpCheckpoint | null {
  try {
    if (!existsSync(p)) return null;
    const c = JSON.parse(readFileSync(p, 'utf8')) as MpCheckpoint;
    if (!c?.uploadId || !c?.key) return null;
    return c;
  } catch { return null; }
}

function writeCkpt(p: string, c: MpCheckpoint): void {
  // 寫不進去要講話（2026-11-28 實測踩過：漏 import writeFileSync → 每次都拋錯卻被空 catch 吞掉，
  // 續傳看起來「有 checkpoint」其實沒有 → 靜默地從頭傳）
  try { writeFileSync(p, JSON.stringify(c), { mode: 0o600 }); }
  catch (e) { console.log('  ! checkpoint 寫不進去（' + String((e as Error)?.message ?? e).slice(0, 120) + '）→ 續傳會退成重傳'); }
}

/** 列出某個分塊上傳已完成的部分（物件層級權限）。 */
function listParts(cfg: CosCfg, key: string, uploadId: string): Promise<Array<{ PartNumber: number; ETag: string }>> {
  return new Promise((res, rej) => {
    const all: Array<{ PartNumber: number; ETag: string }> = [];
    const send = (marker?: string) => {
      cfg.put.multipartListPart(
        { Bucket: cfg.bucket, Region: cfg.region, Key: key, UploadId: uploadId, ...(marker ? { PartNumberMarker: marker } : {}) },
        (e: any, d: any) => {
          if (e) return rej(new Error('multipartListPart 失敗：' + JSON.stringify(e).slice(0, 200)));
          for (const p of (d?.Part ?? [])) {
            all.push({ PartNumber: Number(p.PartNumber), ETag: String(p.ETag ?? '').replace(/"/g, '') });
          }
          if (d?.IsTruncated === 'true' && d?.NextPartNumberMarker) return send(d.NextPartNumberMarker);
          res(all);
        });
    };
    send();
  });
}

/**
 * 可續傳的分塊上傳。中斷（Ctrl-C／斷線／行程被殺）後再跑一次同一支指令即可接著傳。
 * 續傳依據：本機 checkpoint（uploadId）＋桶端 multipartListPart（哪些塊真的上傳了）。
 */
export async function cosPutMultipartResumable(cfg: CosCfg, key: string, file: string): Promise<{ resumed: boolean; parts: number }> {
  const st = statSync(file);
  const base = { Bucket: cfg.bucket, Region: cfg.region, Key: key };
  const cp = ckptPath(key);
  let ck = readCkpt(cp);
  let resumed = false;
  let uploadId = '';
  let done = new Map<number, string>();

  if (ck && ck.bucket === cfg.bucket && ck.region === cfg.region && ck.key === key
      && ck.size === st.size && Math.abs(ck.mtimeMs - st.mtimeMs) < 1) {
    try {
      const remote = await listParts(cfg, key, ck.uploadId);
      for (const p of remote) if (p.ETag) done.set(p.PartNumber, p.ETag);
      if (done.size) {
        uploadId = ck.uploadId;
        resumed = true;
        console.log(`  · 續傳：桶上已有 ${done.size} 塊（uploadId ${uploadId.slice(0, 12)}…），接著傳剩下的`);
      }
    } catch (e) {
      console.log('  · 續傳失敗（' + JSON.stringify(e).slice(0, 120) + '）→ 改從頭傳');
    }
  } else if (ck) {
    // checkpoint 對不上（檔案改了／key 變了）→ 中止舊的上傳，重新開一個
    try { cfg.put.multipartAbort({ ...base, UploadId: ck.uploadId }, () => { /* ignore */ }); } catch { /* ignore */ }
    ck = null;
  }

  if (!uploadId) {
    uploadId = await new Promise((res, rej) =>
      cfg.put.multipartInit(base, (e: any, d: any) =>
        e || !d?.UploadId ? rej(new Error('multipartInit 失敗：' + JSON.stringify(e).slice(0, 200))) : res(d.UploadId)));
  }
  const state: MpCheckpoint = {
    bucket: cfg.bucket, region: cfg.region, key, uploadId,
    size: st.size, mtimeMs: st.mtimeMs,
    parts: [...done.entries()].map(([PartNumber, ETag]) => ({ PartNumber, ETag })),
  };
  writeCkpt(cp, state);

  const fd = openSync(file, 'r');
  try {
    const total = Math.ceil(st.size / PART) || 1;
    for (let i = 0; i < total; i++) {
      const no = i + 1;
      if (done.has(no)) continue;
      const pos = i * PART;
      const len = Math.min(PART, st.size - pos);
      const buf = readChunk(fd, Buffer.alloc(len), pos, len);
      let etag = '';
      for (let attempt = 1; attempt <= RETRY && !etag; attempt++) {
        try {
          const r: any = await new Promise((res, rej) =>
            cfg.put.multipartUpload({ ...base, UploadId: uploadId, PartNumber: no, Body: buf },
              (e: any, d: any) => (e ? rej(e) : res(d))));
          etag = String(r?.ETag ?? r?.headers?.etag ?? '').replace(/"/g, '');
          if (!etag) throw new Error('UploadPart 沒有回 ETag');
        } catch (e) {
          if (attempt === RETRY) throw new Error(`第 ${no} 塊上傳失敗：${JSON.stringify(e).slice(0, 200)}`);
          console.log(`  · 第 ${no} 塊重試（${attempt}/${RETRY}）：${JSON.stringify(e).slice(0, 120)}`);
          await new Promise((r) => setTimeout(r, attempt * 1000));
        }
      }
      done.set(no, etag);
      state.parts = [...done.entries()].map(([PartNumber, ETag]) => ({ PartNumber, ETag }));
      writeCkpt(cp, state);            // 每塊都存一次 → 中途被殺也能接
    }
    const parts = [...done.entries()].map(([PartNumber, ETag]) => ({ PartNumber, ETag }))
      .sort((a, b) => a.PartNumber - b.PartNumber);
    await new Promise<void>((res, rej) =>
      cfg.put.multipartComplete({ ...base, UploadId: uploadId, Parts: parts },
        (e: any) => (e ? rej(new Error('multipartComplete 失敗：' + JSON.stringify(e).slice(0, 200))) : res())));
    try { rmSync(cp, { force: true }); } catch { /* ignore */ }
    return { resumed, parts: parts.length };
  } catch (e) {
    // checkpoint 留著 → 下次跑同一支指令會接著傳
    console.log('  · 中斷了，checkpoint 留著（' + ckptPath(key) + '）→ 再跑一次同一支指令會接著傳');
    throw e;
  } finally {
    closeSync(fd);
  }
}

/** 整檔 putObject（不分塊；大檔會整份進記憶體，只當分塊失敗時的退路）。 */
export async function cosPutObject(cfg: CosCfg, key: string, file: string): Promise<void> {
  await new Promise<void>((res, rej) => cfg.put.putObject(
    { Bucket: cfg.bucket, Region: cfg.region, Key: key, Body: readFileSync(file) },
    (e: any) => (e ? rej(new Error('putObject 失敗：' + JSON.stringify(e).slice(0, 200))) : res())));
}

/** 上傳一個檔到桶：先分塊（可續傳），失敗再退回整檔（小檔才退，大檔會整份進記憶體）。 */
export async function cosPut(cfg: CosCfg, key: string, file: string): Promise<'multipart' | 'object'> {
  try {
    await cosPutMultipartResumable(cfg, key, file);
    return 'multipart';
  } catch (e) {
    const size = statSync(file).size;
    if (size > 64 * 1024 * 1024) {
      // 大檔不要退整檔（會把整個檔讀進記憶體）；保留 checkpoint，讓使用者再跑一次續傳
      console.log('  · 分塊上傳失敗（' + JSON.stringify(e).slice(0, 160) + '）→ 大檔不退回整檔（會吃太多記憶體）');
      throw e;
    }
    console.log('  · 分塊上傳失敗（' + JSON.stringify(e).slice(0, 160) + '）→ 改整檔 putObject');
    await cosPutObject(cfg, key, file);
    return 'object';
  }
}

/** 檔案 sha256（給上傳前後比對）。 */
export function fileSha(file: string): string {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}
