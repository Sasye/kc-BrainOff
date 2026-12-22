'use strict';
const { srcFile } = require('./srcpath'); // (the app's src/rules / src/sim, or the old src/engine)
// 第 8 块（下之二，8c）：演习（kc-sortie-sim/src/sim/pvp.js）的编译层入口与 JS 参考。
//   compilePractice(loadouts, enemyDefs, opts) -> 批（同 kc.compileBatch 的结果；内核按 M_PVP 走「单场演习」）
//     loadouts = [{ ships: 我方的舰定义（同出击）, formation: 我方阵型（1~6，按舰数修正：<= 3 艘单纵、轮型要 >= 5 艘——同 runPvp 的 effForm）,
//                   enemyFormation: 'auto'（默认，pvpEnemyFormation）| 1~6, night: true（默认，= runPvp 的 'on'）| false（'off'）,
//                   fullHp: false（默认：按舰定义的 HP；true = 满血）, cond: null（默认：舰定义的士气）| 数 }]
//     enemyDefs = 对手（pvp.js 的 buildOpponentDef / parseEnemySpec / parseEnemyJson / loadPracticeLog 的 defs；一批一支对手）
//   refRunPvp(allyDefs, enemyDefs, o, trials, seed) -> 统计（kc.newStats 的格式 + 演习的几项）：照 runPvp 的 oneSide 逐场跑引擎（同一套随机数流）
//   statsFromKernelPvp(u32, n, maxHps, off, stride, st) -> 内核记录的统计（kc.statsFromKernel + 演习的几项）
// 编译层的规则全部直接调引擎：对手的准备（prepOpponent：熟练度 0、满血满补给、士气 49、isPlayerShip）、我方的准备（prepAlly 的满补给 / _practice）、
// 阵型（pvpEnemyFormation）、「旗舰大破不能演习」（runPvp 的 400）。
const path = require('path');
const kc = require('./compile');

let PVJ = null;
function pvpEngine() {
  if (PVJ) return PVJ;
  kc.loadEngine();   // （先装好 combat.js 的补丁：pvp.js 拿到的是同一个 combat 模块）
  PVJ = require(srcFile(kc.SIM_DIR, 'engine/pvp.js'));
  return PVJ;
}
// 演习用的「地图」：出击点 -> P（Boss）；P 的敌编成由编译层换成对手
const PVP_MAP = { id: 'PVP', name: '演习', nodes: { P: { type: 'boss' } } };
const badInput = (msg) => Object.assign(new Error(msg), { statusCode: 400, code: 'INVALID_PVP_INPUT' });

// 一个配装的演习参数：我方阵型（修正后）、对手的阵型、夜战、开战时的 HP、士气（与 runPvp 相同的规则；报错照 runPvp 的 400）
function practiceParams(E, PV, lo, enemyPreview) {
  const C = E.combat, CT = E.constants;
  const ships = lo.ships || [];
  if (!ships.length) throw badInput('我方舰队为空');
  if (ships.length > 6) throw badInput('我方舰队超过 6 艘');
  const formation = lo.formation != null ? Number(lo.formation) : 1;
  if (!CT.FORMATIONS[formation]) throw badInput(`我方阵型无效: ${lo.formation}`);
  if (!lo.fullHp) {
    const f = C.cloneShipForSortie(ships[0], false);
    if (C.isTaiha(f) || f.hp <= 0) throw badInput(`旗舰 ${ships[0].name} 大破，无法演习（可用 fullHp 按满血模拟）`);
  }
  const allyN = ships.length;
  const effForm = allyN <= 3 ? 1 : (formation === 3 && allyN < 5 ? 1 : formation);
  const auto = PV.pvpEnemyFormation(ships.map((d) => C.cloneShipForSortie(d, false)), enemyPreview);
  let ef = auto.formation, efRule = `${auto.rule}（自动）`;
  if (lo.enemyFormation != null && lo.enemyFormation !== 'auto') {
    ef = Number(lo.enemyFormation);
    if (!CT.FORMATIONS[ef]) throw badInput(`敌阵型无效: ${lo.enemyFormation}`);
    efRule = '手动指定';
  }
  const ally = ships.map((d) => PV.prepAlly(d, { fullHp: !!lo.fullHp, cond: lo.cond != null ? Number(lo.cond) : null }));
  // 开战时 HP 为 0 的舰：引擎照样放进舰队（阵型按总艘数），内核的阵型修正按「还浮着的舰」——不一致，拒绝（快照里不会出现）
  if (ally.some((s) => !(s.hp > 0))) throw kc.unsupported('演习: 我方有开战时 HP 为 0 的舰');
  const hp0 = ally.map((s) => s.hp);
  const startTaiha = ally.map((s) => s.hp <= 0 || C.isTaiha(s));
  return { af: effForm, afWanted: formation, ef, efRule, night: lo.night !== false, hp0, startTaiha, cond: lo.cond != null ? Number(lo.cond) : null, fullHp: !!lo.fullHp };
}

function compilePractice(loadouts, enemyDefs, opts = {}) {
  const E = kc.loadEngine(); const PV = pvpEngine();
  if (!Array.isArray(enemyDefs) || !enemyDefs.length) throw badInput('对手舰队为空');
  if (enemyDefs.length > 6) throw badInput('对手超过 6 艘');
  const enemyPreview = enemyDefs.map(PV.prepOpponent);
  const los = loadouts.map((lo) => {
    const pv = practiceParams(E, PV, lo, enemyPreview);
    return { ships: lo.ships, formation: pv.af, _pv: pv };
  });
  // 第 9 块之六（9f，F4）：出击选项与 compileBatch 同一个口径严格核对（kc.OPTION_TABLE：不认识的键拒绝；演习里没有意义的选项只接受不给 / 默认值，见 kc.checkPracticeOptions）。
  // 原来静默丢掉 lbas / support / gaugeLeft / nightNodes——现在给了非默认值就报 unsupported
  kc.checkPracticeOptions(opts);
  // （第 9 块之七，9f 审查 R3：接受并忽略的键——经验编成的几个、等价于不给的值——交给编译层之前去掉：参数块与不给时逐字节相同）
  const o2 = {};
  for (const [k, v] of Object.entries(opts || {})) if (v !== undefined && v !== null && !kc.PRACTICE_IGNORED.has(k) && !(kc.PRACTICE_NOOP[k] && kc.PRACTICE_NOOP[k](v))) o2[k] = v;
  return kc.compileBatch(los, PVP_MAP, { hqLevel: 100, ...o2, _pvp: { enemyDefs, prepOpponent: PV.prepOpponent } });
}

// ---- JS 参考：照 runPvp 的 oneSide（同一套随机数流：createTrialRngs(seed, t) 的 envRng / combatRng）----
// o = { formation, enemyFormation, night, fullHp, cond }；返回 kc.newStats 的统计（到达 = 每场都算到达、Boss 评价 = 演习的评价）+ 演习的几项：
//   pvNew（有新增大破 / 击沉的场次）、pvNewSum（新增大破 / 击沉的舰数之和）、sFlags（Uint8Array：每场是不是 S——nightCompare 的配对差用）
function refRunPvp(allyDefs, enemyDefs, o, trials, seed, onProgress) {
  const E = kc.loadEngine(); const PV = pvpEngine();
  const { combat: C, rng: R, special: SA } = E;
  const enemyPreview = enemyDefs.map(PV.prepOpponent);
  const pv = practiceParams(E, PV, { ships: allyDefs, ...o }, enemyPreview);
  const st = kc.newStats(allyDefs.length);
  st.pvNew = 0; st.pvNewSum = 0; st.pvNewSq = 0; st.pvSunkSq = 0; st.sFlags = new Uint8Array(trials);
  const t0 = process.hrtime.bigint();
  for (let t = 0; t < trials; t++) {
    const { envRng, combatRng } = R.createTrialRngs(seed, t);
    const ally = allyDefs.map((d) => PV.prepAlly(d, { fullHp: pv.fullHp, cond: pv.cond }));
    const enemy = enemyDefs.map(PV.prepOpponent);
    const startTaiha = ally.map((s) => s.hp <= 0 || C.isTaiha(s));
    const res = R.withRng(combatRng, () => C.simulateBattle(ally, enemy, {
      allyFormation: pv.af, enemyFormation: pv.ef, enterNight: pv.night, normalCost: true, practice: true, envRng, sortieState: SA.createSortieSpecialState({}),
    }));
    st.n++; st.reach++; st.battles++;
    const ri = kc.RANKS.indexOf(res.rank);
    st.rank[ri]++; st.firstRank[ri]++;
    if (ri <= 1) st.sFlags[t] = 1;
    if (res.enemyFlagSunk) st.bossFlagSunk++;
    if (res.didNight) st.bossNight++;
    const es = enemy.filter((s) => s.hp <= 0).length; st.bossSunkSum += es; st.pvSunkSq += es * es;
    st.bossAir[res.airState || 0]++;
    let nw = 0;
    ally.forEach((s, k) => {
      st.hpSum[k] += s.hp; st.hpSq[k] += s.hp * s.hp;
      if (s.hp <= 0) st.sunk[k]++; else if (4 * s.hp <= s.maxHp) st.taiha[k]++; else if (2 * s.hp <= s.maxHp) st.chuuha[k]++;
      if (!startTaiha[k] && (s.hp <= 0 || C.isTaiha(s))) nw++;
    });
    if (nw) st.pvNew++;
    st.pvNewSum += nw; st.pvNewSq += nw * nw;
    const dc = ally.reduce((a, s) => a + (s.damconConsumed || 0), 0);
    st.cost.damconUsed.sum += dc; st.cost.damconUsed.sq += dc * dc;
    if (onProgress && (t + 1) % 50000 === 0) onProgress(t + 1);
  }
  st.seconds = Number(process.hrtime.bigint() - t0) / 1e9;
  st.pv = pv;
  return st;
}

// 内核的记录（完整记录，stride = K_OUT）：kc.statsFromKernel 之外再数演习的几项（第 20 个字 bits24-29 = 新增大破 / 击沉的舰）
function statsFromKernelPvp(u32, n, maxHps, off, stride, st) {
  st = kc.statsFromKernel(u32, n, maxHps, off, stride, st);
  if (st.pvNew == null) { st.pvNew = 0; st.pvNewSum = 0; st.pvNewSq = 0; st.pvSunkSq = 0; }
  for (let i = 0; i < n; i++) {
    const p = off + i * stride, w = u32[p + 20];
    if (!((w >>> 30) & 1)) throw new Error('statsFromKernelPvp: 记录不是演习的（第 20 个字 bit30 = 0）');
    const m = (w >>> 24) & 63; let c = 0; for (let k = m; k; k &= k - 1) c++;
    if (c) st.pvNew++;
    st.pvNewSum += c; st.pvNewSq += c * c;
    const es = (u32[p + 2] >>> 16) & 255; st.pvSunkSq += es * es;
  }
  return st;
}

module.exports = { pvpEngine, PVP_MAP, practiceParams, compilePractice, refRunPvp, statsFromKernelPvp };
