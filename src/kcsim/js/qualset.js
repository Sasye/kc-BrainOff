'use strict';
// 资格核对集的生成（2026-12-21 起：在用户的机器上用他自己的港区现场生成，不随发布包发；见 README「资格核对集」）。
//
//   const QS = require('./qualset');
//   const r  = QS.buildQualSet(batches, file, { threads, trials, seed });          // 同步：阻塞到写完（期望值在本机 CPU 上算）
//   const r  = await QS.buildQualSetAsync(batches, file, { threads, trials, seed }); // 异步：CPU 计算与压缩都在线程池里做，不阻塞 JS 线程
//   //  -> { ms, refMs, batches, loadouts, sorties, file, kernelSha, setSha, bytes, written, truncated, notes }
//
//   batches  [{ name, MP, FP, nLoad }]：已经编译好的批（MP / FP 是 Float32Array，同 compile.js 的 compileBatch / pvp_compile.js 的 compilePractice 的返回；
//            多余的字段不看）。name = 批名（应用给，核对结果里按它报哪一批不同；要互不相同）。
//   file     输出文件（建议 qualSetFile()：%LOCALAPPDATA%\kcsim\qual_set_<内核 SHA 前 16 位>.bin）。先写同目录的临时文件再改名（原子：核对不会读到半截文件）；
//            目标文件已经存在且内容逐字节相同时不重写（written: false，修改时间不变）
//   opts     threads   CPU 线程数，缺省 min(8, 逻辑核数)（结果与线程数无关）
//            trials    每个配装的场数，缺省 4096；seed 缺省 20261218（与 qual/make_qual.js 相同；场次 [0, trials)）
//            limits    上限（缺省 LIMITS，见下）；false = 不截（make_qual.js 用：CI 时代的 97 批本来就超过上限）
//            dedupe    true（缺省）：同一批里逐字节相同的配装只留第一个；false = 照给的留（make_qual.js 用：与以前生成的核对集逐项相同）
//            kernelSrc 内核源码（头里的 kernelSha 用它算），缺省 kernel/kernel.h
//            source    头里的 source 说明，缺省「应用现场生成」
//
// 输出文件与 qual/make_qual.js 同格式（native.js 的 loadQualSet 读）：'KCQS'（u32 LE 0x5351434b）、版本 1、JSON 头的字节数、JSON 头、deflate（level 9）的 float32 数据
// （各批的 MP 与 FP 依次相接，偏移在头里）。头 = { version: 1, source, kernelSha, layout, seed, nTrials, sorties, items: [{ name, nLoad, seed, trial0, nTrials, mpOff, mpLen, fpOff,
// wantFull, wantFlags, wantRep }] }。期望摘要 = 本机 CPU 上算的两种输出方式 + 报告模式的 FNV-64（addon.qualify 的 digestOnly，同 make_qual.js）。
// **头里不写生成时间**：同一份输入（同样的批、同样的 trials / seed、同一个内核）得到逐字节相同的文件 => 文件的 SHA-256 不变 => 资格核对的缓存键不变，不会重复核对。
// （zlib 的 deflate 对同样的输入与参数是确定的；Node 换了带不同 zlib 的大版本时压缩字节可能不同——那时只是多核对一次，结论不变。）
//
// 上限（LIMITS；目标：首次生成在普通 8 线程 CPU 上 10~20 秒以内，依据见 README「资格核对集」的耗时一节）：
//   maxBatches 64 批；maxLoadPerBatch 16 个配装 / 批；maxSorties 786432 场（= 192 个配装 × 4096 场）。
//   截的规则（按输入的顺序 = 调用方的优先级）：先在每批里去掉与前面逐字节相同的配装（同一批里重复的配装没有用），再每批只留前 maxLoadPerBatch 个；
//   然后按批的顺序累计场数，超过 maxSorties 的那一批只留放得下的前几个配装（一个都放不下就整批不要），之后的批都不要；批数超过 maxBatches 的部分不要。
//   截掉了什么写在返回的 truncated（[{ name, kept, of, why }]）里。场数上限按 trials 折算：trials 改小时能放更多配装。
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const os = require('os');
const N = require('./native');

const QUAL_MAGIC = 0x5351434b;   // "KCQS"
const DEFAULTS = Object.freeze({ trials: 4096, seed: 20261218 });
const LIMITS = Object.freeze({ ...require('./qualplan').LIMITS });   // （上限的数值放在 qualplan.js：它不加载原生模块，应用排批时也能用）
const SOURCE = '应用现场生成（批由应用从本机的舰队编译；数据只在本机）';
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const defaultThreads = () => Math.max(1, Math.min(8, (os.cpus() || []).length || 1));

// 建议的核对集路径：%LOCALAPPDATA%\kcsim\qual_set_<内核 SHA-256 前 16 位>.bin（与核对缓存 igpu_qual.json 同一个目录）。dir 可换目录
function qualSetFile(dir, kernelSrc) {
  const d = dir || path.dirname(N.layout().defaultCacheDir);
  return path.join(d, `qual_set_${N.kernelSha(kernelSrc || N.KERNEL_SRC).slice(0, 16)}.bin`);
}
// 现有的核对集文件能不能直接用（存在、格式对、内核 SHA 与布局都与当前内核相同、条目都带期望摘要）：应用据此决定要不要生成。
// -> { ok, why, kernelSha, setSha, batches, sorties }
function checkQualSet(file, kernelSrc) {
  let q;
  try { if (!fs.existsSync(file)) return { ok: false, why: '文件不存在' }; q = N.loadQualSet(file); } catch (e) { return { ok: false, why: e.message }; }
  const L = N.layout(), hl = q.head.layout || {}, ksha = N.kernelSha(kernelSrc || N.KERNEL_SRC);
  const base = { kernelSha: q.head.kernelSha, setSha: q.sha, batches: q.head.items.length, sorties: q.head.sorties };
  if (q.head.kernelSha !== ksha) return { ok: false, why: '内核 SHA 不同（核对集是别的内核版本生成的）', ...base };
  if (hl.L_N !== L.L_N || hl.S_N !== L.S_N || hl.C_N !== L.C_N || hl.K_OUT !== L.K_OUT || hl.K_REP !== L.K_REP) return { ok: false, why: '布局与内核不符', ...base };
  if (!q.head.items.length || q.head.items.some((it) => typeof it.wantFull !== 'string' || typeof it.wantFlags !== 'string')) return { ok: false, why: '没有条目或条目缺期望摘要', ...base };
  return { ok: true, why: '', ...base };
}

// 检查输入、去重、按上限截。-> { items: [{ name, nLoad, MP, FP }], truncated: [...], notes: [...] }
function prepare(batches, opts) {
  const L = N.layout();
  if (!Array.isArray(batches) || !batches.length) throw new TypeError('buildQualSet: batches 要给非空数组 [{ name, MP, FP, nLoad }]');
  const lim = opts.limits === false ? null : { ...LIMITS, ...(opts.limits || {}) };
  const trials = opts.trials;
  const names = new Set(), items = [], truncated = [], notes = [];
  for (const [i, b] of batches.entries()) {
    const where = `batches[${i}]`;
    if (!b || typeof b.name !== 'string' || !b.name) throw new TypeError(`${where}: 要有 name（非空字符串）`);
    if (names.has(b.name)) throw new Error(`${where}: 批名 ${b.name} 重复`);
    names.add(b.name);
    if (!(b.MP instanceof Float32Array) || !(b.FP instanceof Float32Array)) throw new TypeError(`${where}（${b.name}）: MP / FP 要是 Float32Array`);
    const nLoad = b.nLoad;
    if (!Number.isInteger(nLoad) || nLoad < 1 || b.FP.length !== nLoad * L.L_N) throw new Error(`${where}（${b.name}）: nLoad = ${nLoad} 与 FP 的长度 ${b.FP.length} 对不上（每个配装 ${L.L_N} 个 float），或者没有配装`);
    if (!b.MP.length) throw new Error(`${where}（${b.name}）: MP 是空的`);
    // 同一批里逐字节相同的配装只留第一个
    const seen = new Set(), keep = [];
    for (let l = 0; l < nLoad; l++) {
      const blk = b.FP.subarray(l * L.L_N, (l + 1) * L.L_N), h = sha256(Buffer.from(blk.buffer, blk.byteOffset, blk.byteLength));
      if (!seen.has(h)) { seen.add(h); keep.push(l); }
    }
    let kept = keep;
    if (opts.dedupe === false) { keep.length = 0; for (let l = 0; l < nLoad; l++) keep.push(l); }
    else if (keep.length < nLoad) notes.push(`${b.name}: ${nLoad - keep.length} 个配装与同批前面的逐字节相同，去掉`);
    if (lim && kept.length > lim.maxLoadPerBatch) { truncated.push({ name: b.name, kept: lim.maxLoadPerBatch, of: kept.length, why: `每批最多 ${lim.maxLoadPerBatch} 个配装` }); kept = kept.slice(0, lim.maxLoadPerBatch); }
    items.push({ name: b.name, MP: b.MP, FP: b.FP, nLoad, keep: kept });
  }
  let sorties = 0; const out = [];
  for (const it of items) {
    let kept = it.keep;
    if (lim && out.length >= lim.maxBatches) { truncated.push({ name: it.name, kept: 0, of: kept.length, why: `批数上限 ${lim.maxBatches}` }); continue; }
    if (lim && sorties + kept.length * trials > lim.maxSorties) {
      const fit = Math.max(0, Math.floor((lim.maxSorties - sorties) / trials));
      truncated.push({ name: it.name, kept: Math.min(fit, kept.length), of: kept.length, why: `总场数上限 ${lim.maxSorties}` });
      kept = kept.slice(0, fit);
      if (!kept.length) continue;
    }
    sorties += kept.length * trials;
    const FP = kept.length === it.nLoad ? it.FP : (() => { const f = new Float32Array(kept.length * L.L_N); kept.forEach((l, j) => f.set(it.FP.subarray(l * L.L_N, (l + 1) * L.L_N), j * L.L_N)); return f; })();
    out.push({ name: it.name, nLoad: kept.length, MP: it.MP, FP });
  }
  if (!out.length) throw new Error('buildQualSet: 按上限截完之后没有剩下的批');
  return { items: out, truncated, notes, sorties };
}
function normOpts(opts = {}) {
  const num = (v, def, name, lo, hi) => { if (v == null) return def; const n = Number(v); if (!Number.isInteger(n) || n < lo || n > hi) throw new RangeError(`buildQualSet: ${name} 要是 ${lo} ~ ${hi} 的整数（给的是 ${v}）`); return n; };
  return { threads: num(opts.threads, defaultThreads(), 'threads', 1, 256), trials: num(opts.trials, DEFAULTS.trials, 'trials', 1, 1 << 20), seed: num(opts.seed, DEFAULTS.seed, 'seed', 0, 0xffffffff),
    limits: opts.limits, dedupe: opts.dedupe !== false, kernelSrc: opts.kernelSrc || N.KERNEL_SRC, source: opts.source ? String(opts.source) : SOURCE };
}
function qualArgs(p, o) {
  const items = p.items.map((it) => ({ name: it.name, MP: it.MP, FP: it.FP, nLoad: it.nLoad, seed: o.seed, trial0: 0, nTrials: o.trials }));
  return [`cpu:${o.threads}`, items, { digestOnly: true, stopOnFail: false, flags: true }];
}
// 头 + 未压缩的数据（不含生成时间：同样的输入逐字节相同）
function assemble(p, o, r) {
  const L = N.layout();
  if (r.items.length !== p.items.length) throw new Error('CPU 上算期望值失败: ' + (r.why || '条目数不对'));
  let off = 0; const parts = [], headItems = [];
  p.items.forEach((it, i) => {
    const d = r.items[i];
    if (d.name !== it.name || d.err) throw new Error(`CPU 上算期望值失败（${it.name}）: ${d.err || '顺序不对'}`);
    if (typeof d.full !== 'string' || typeof d.flags !== 'string') throw new Error(`CPU 上算期望值失败（${it.name}）: 没有摘要`);
    headItems.push({ name: it.name, nLoad: it.nLoad, seed: o.seed, trial0: 0, nTrials: o.trials, mpOff: off, mpLen: it.MP.length, fpOff: off + it.MP.length, wantFull: d.full, wantFlags: d.flags, ...(d.rep ? { wantRep: d.rep } : {}) });
    parts.push(Buffer.from(it.MP.buffer, it.MP.byteOffset, it.MP.byteLength), Buffer.from(it.FP.buffer, it.FP.byteOffset, it.FP.byteLength));
    off += it.MP.length + it.FP.length;
  });
  const kernelSha = N.kernelSha(o.kernelSrc);
  const head = { version: 1, source: o.source, kernelSha, layout: { L_N: L.L_N, S_N: L.S_N, C_N: L.C_N, K_OUT: L.K_OUT, K_REP: L.K_REP }, seed: o.seed, nTrials: o.trials, sorties: p.sorties, items: headItems };
  return { kernelSha, hb: Buffer.from(JSON.stringify(head), 'utf8'), raw: Buffer.concat(parts) };
}
function frame(hb, body) {
  const pre = Buffer.alloc(12); pre.writeUInt32LE(QUAL_MAGIC, 0); pre.writeUInt32LE(1, 4); pre.writeUInt32LE(hb.length, 8);
  return Buffer.concat([pre, hb, body]);
}
// 原子地写：同目录的临时文件 -> 改名（Windows 上目标正被别的进程读着时改名会暂时失败：稍等重试）。内容与现有文件相同就不写
function sleepMs(ms) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }
function writeAtomic(file, buf) {
  try { const cur = fs.readFileSync(file); if (cur.equals(buf)) return false; } catch (e) { /* 没有现有文件 */ }
  fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  try {
    fs.writeFileSync(tmp, buf);
    for (let i = 0; ; i++) {
      try { fs.renameSync(tmp, file); break; } catch (e) {
        if (i < 50 && (e.code === 'EPERM' || e.code === 'EACCES' || e.code === 'EBUSY')) { sleepMs(20); continue; }
        throw e;
      }
    }
  } catch (e) { try { fs.unlinkSync(tmp); } catch (e2) { /* 已经没了 */ } throw e; }
  return true;
}
function result(p, o, file, buf, kernelSha, written, t0, refMs) {
  return { ms: Date.now() - t0, refMs, batches: p.items.length, loadouts: p.items.reduce((a, it) => a + it.nLoad, 0), sorties: p.sorties, file: path.resolve(file), kernelSha, setSha: sha256(buf), bytes: buf.length, written,
    threads: o.threads, trials: o.trials, seed: o.seed, truncated: p.truncated, notes: p.notes };
}
function buildQualSet(batches, file, opts = {}) {
  if (!file) throw new TypeError('buildQualSet: 要给输出文件');
  const t0 = Date.now(), o = normOpts(opts), p = prepare(batches, o);
  const r = N.addon.qualify(...qualArgs(p, o)); const refMs = Date.now() - t0;
  const { kernelSha, hb, raw } = assemble(p, o, r);
  const buf = frame(hb, zlib.deflateSync(raw, { level: 9 }));
  const written = writeAtomic(file, buf);
  return result(p, o, file, buf, kernelSha, written, t0, refMs);
}
async function buildQualSetAsync(batches, file, opts = {}) {
  if (!file) throw new TypeError('buildQualSetAsync: 要给输出文件');
  const t0 = Date.now(), o = normOpts(opts), p = prepare(batches, o);
  const r = await N.addon.qualifyAsync(...qualArgs(p, o)); const refMs = Date.now() - t0;
  if (r && r.cancelled) throw new Error('生成核对集被取消（进程正在退出）');
  const { kernelSha, hb, raw } = assemble(p, o, r);
  const body = await new Promise((resolve, reject) => zlib.deflate(raw, { level: 9 }, (e, b) => (e ? reject(e) : resolve(b))));
  const buf = frame(hb, body);
  const written = writeAtomic(file, buf);
  return result(p, o, file, buf, kernelSha, written, t0, refMs);
}

module.exports = { buildQualSet, buildQualSetAsync, qualSetFile, checkQualSet, LIMITS, DEFAULTS, SOURCE, _test: { prepare } };
