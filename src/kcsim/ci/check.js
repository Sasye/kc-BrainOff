'use strict';
// CI 用的最小检查（build.cmd 之后跑；只用仓库根的 src\ / data\，不读 tests\，不含固定的舰队定义，不比对任何存档结果）：
//   node kcsim\ci\check.js [--threads N]
// 1) 新编的 kcsim.node 能加载、能打开 CPU 引擎；从公开主数据里临时取一艘任意的我方驱逐舰（舰 id 最小的那艘），编 1-1 一批，在本进程 CPU 上跑完；
// 2) 改名宿主：把 node.exe 复制成临时目录里的 kchost.exe，用它 require kcsim.node 跑同一批，结果要与本进程逐位相同，且 kchost 进程里没有映进任何 node.exe
//    （对应 poi 用 Electron——不叫 node.exe——启动服务器的情况：N-API 的延迟导入钩子有效）。
// 任何一项不通过都以退出码 1 结束。
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const SEED = 20261218, TRIALS = 2048;
const sha = (u) => crypto.createHash('sha256').update(Buffer.from(u.buffer, u.byteOffset, u.byteLength)).digest('hex').slice(0, 32);
const fail = (m) => { console.error('[check] 不通过: ' + m); process.exit(1); };
const argThreads = (() => { const i = process.argv.indexOf('--threads'); return i >= 0 ? Math.max(1, Math.floor(Number(process.argv[i + 1]))) : Math.max(1, Math.min(8, os.cpus().length)); })();

// ---- 子进程：改名宿主里跑同一批（只 require native.js）
if (process.argv[2] === '--child') {
  const raw = fs.readFileSync(process.argv[3]);
  const hd = new Uint32Array(raw.buffer, raw.byteOffset, 4);
  const { openEngine, layout } = require('../js/native');
  const L = layout(), nLoad = hd[0], nTrials = hd[1], threads = hd[2];
  const all = new Float32Array(raw.buffer.slice(raw.byteOffset + 16));
  const eng = openEngine(all.slice(nLoad * L.L_N), { backend: 'cpu:' + threads });
  const out = eng.runSync(all.subarray(0, nLoad * L.L_N), nLoad, SEED, nTrials, 0, true); eng.close();
  const libs = process.report.getReport().sharedObjects || [];
  console.log(JSON.stringify({ exe: process.execPath, full: sha(out), nodeExes: libs.filter((p) => /(^|[\\/])node\.exe$/i.test(p)), kcsim: libs.filter((p) => /kcsim\.node$/i.test(p)).length }));
  process.exit(0);
}

const t0 = Date.now();
const kc = require('../js/compile');
const { openEngine, layout } = require('../js/native');
const E = kc.loadEngine(), L = layout();
// 公开主数据里舰 id 最小的我方驱逐舰（运行时现取，不写死）
const { srcFile } = require('../js/srcpath');   // 应用仓库的 src/rules、src/sim（2026-12-22 起），或旧布局的 src/engine
const { buildOpponentDef } = require(srcFile(kc.SIM_DIR, 'engine/pvp.js'));
const SM = E.portLoader.loadShipMaster();
const ids = [...SM.s2ById.keys()].filter((id) => id < 1500 && SM.s2ById.get(id).api_stype === 2).sort((a, b) => a - b);
if (!ids.length) fail('主数据里找不到我方驱逐舰');
const d = buildOpponentDef({ masterId: ids[0], lv: 99 });
const ship = { ...d, rosterId: 900000 + ids[0], cond: 49, equips: (d.equips || []).map(() => null), exEquip: null, nakedStats: true };
ship.hp = ship.maxHp;
let b;
try { b = kc.compileBatch([{ ships: [ship], formation: 1 }], E.maps.MAPS['1-1'], { hqLevel: 100, useEmpirical: false }); } catch (e) { fail('编 1-1 失败: ' + e.message); }
const eng = openEngine(b.MP, { backend: 'cpu:' + argThreads });
const out = eng.runSync(b.FP, b.nLoad, SEED, TRIALS, 0, true); eng.close();
if (out.length !== b.nLoad * TRIALS * L.K_OUT) fail(`记录长度 ${out.length}，应为 ${b.nLoad * TRIALS * L.K_OUT}`);
const want = sha(out);
console.log(`[check] 本进程：${ship.name}（#${ids[0]}）单舰出 1-1，${TRIALS} 场，cpu:${argThreads}，摘要 ${want.slice(0, 16)}`);

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kcsim_check_'));
try {
  const host = path.join(dir, 'kchost.exe'), input = path.join(dir, 'input.bin');
  fs.copyFileSync(process.execPath, host);
  const hd = Buffer.alloc(16); hd.writeUInt32LE(b.nLoad, 0); hd.writeUInt32LE(TRIALS, 4); hd.writeUInt32LE(argThreads, 8);
  fs.writeFileSync(input, Buffer.concat([hd, Buffer.from(b.FP.buffer, b.FP.byteOffset, b.FP.byteLength), Buffer.from(b.MP.buffer, b.MP.byteOffset, b.MP.byteLength)]));
  const p = spawnSync(host, [__filename, '--child', input], { encoding: 'utf8', env: process.env, timeout: 120000 });
  let r = null; try { r = JSON.parse(String(p.stdout).trim().split('\n').pop()); } catch (e) { /* 下面报 */ }
  if (p.status !== 0 || !r) fail(`kchost.exe 退出码 ${p.status}${p.error ? '（' + p.error.message + '）' : ''}\n${p.stdout}\n${p.stderr}`);
  if (r.full !== want) fail(`改名宿主的结果与本进程不同（${r.full.slice(0, 16)} vs ${want.slice(0, 16)}）`);
  if (r.nodeExes.length) fail('kchost.exe 的进程里映进了 node.exe：' + r.nodeExes.join('、'));
  if (!r.kcsim) fail('kchost.exe 的进程里没有看到 kcsim.node');
  console.log(`[check] 改名宿主：${r.exe} 里结果与本进程逐位相同，进程里没有 node.exe`);
} finally { try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { /* 临时目录删不掉不算失败 */ } }
console.log(`[check] 通过（${((Date.now() - t0) / 1000).toFixed(1)} 秒）`);
