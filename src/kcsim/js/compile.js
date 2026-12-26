'use strict';
const { srcFile } = require('./srcpath'); // (the app's src/rules / src/sim, or the old src/engine)
// 第 2 步的 JS 侧：
//   1) 只读加载 kc-sortie-sim 的引擎（KC_SIM_DIR；发布目录 kcsim-dist 的缺省 = 本文件的上两级，即发布仓库的根：<仓库>/kcsim/js/compile.js -> <仓库>），不改它的任何文件；
//   2) 「编译层」compileBatch：把（配装 × 地图）里对一次寻优不变的东西算成内核的参数块 —— 能调用引擎现成函数的地方一律调用
//      （cloneShipForSortie / calcEvasionTerm / calcFitGunBonus / calcShellingImprovFp / rollDDNightSpecialCI / mapDef.route ...），
//      内核不支持的机制在这里检查并拒绝；
//   3) 参考实现 refRun：用引擎原样的 simulateOneSortie（与 runMonteCarlo 相同的种子 / 流设置）跑同一配装，供统计对比。
const fs = require('fs');
const path = require('path');
const Module = require('module');

// （发布目录 kcsim-dist）引擎目录：KC_SIM_DIR 优先；否则从 kcsim/js 往上找第一个同时有 src/ 和 data/ 的目录——应用仓库的布局
// <仓库>/src/kcsim/js（2026-12-22 起）与旧的 <仓库>/kcsim/js 都适用
const SIM_DIR = process.env.KC_SIM_DIR || (() => {
  const fs0 = require('fs');
  for (let d = path.resolve(__dirname, '..', '..'), i = 0; i < 4; i++, d = path.dirname(d)) {
    if (fs0.existsSync(path.join(d, 'src')) && fs0.existsSync(path.join(d, 'data'))) return d;
  }
  return path.resolve(__dirname, '..', '..');
})();
const KERNEL_H = path.join(__dirname, '..', 'kernel', 'kernel.h');

// 内核头文件里的 #define 就是参数块布局的唯一定义
function loadLayout() {
  const src = fs.readFileSync(KERNEL_H, 'utf8');
  const raw = {};
  for (const m of src.matchAll(/^#define\s+([A-Z][A-Z0-9_]*)\s+(.+?)\s*(?:\/\/.*)?$/gm)) raw[m[1]] = m[2];
  const out = {};
  const ev = (name, depth = 0) => {
    if (name in out) return out[name];
    if (depth > 20) throw new Error('layout: cyclic ' + name);
    const expr = raw[name].replace(/[A-Z][A-Z0-9_]*/g, (id) => (id in raw ? String(ev(id, depth + 1)) : id));
    if (!/^[\d\s+\-*/()]+$/.test(expr)) return undefined;
    return (out[name] = Function(`"use strict";return (${expr});`)());
  };
  // 第 9 块之五（9e）：不再按前缀白名单解析（9d 漏了 ST_ 前缀时 K.ST_xx 是 undefined，FP[base + NaN] = … 被类型数组悄悄丢掉）：
  // 全部 #define 都求值，取得到数值的进 K；K 是访问未知键就抛错的 Proxy（漏了 / 拼错的布局名在第一次用到时报错，不会静默失效）
  for (const k of Object.keys(raw)) ev(k);
  const num = {};
  for (const [k, v] of Object.entries(out)) if (typeof v === 'number' && Number.isFinite(v)) num[k] = v;
  Object.freeze(num);
  const PASS = new Set(['toJSON', 'then', 'inspect', 'constructor', 'valueOf', 'toString', 'asymmetricMatch', 'nodeType', '$$typeof']);
  return new Proxy(num, {
    get(t, p) {
      if (typeof p === 'symbol' || Object.prototype.hasOwnProperty.call(t, p)) return t[p];
      if (PASS.has(p)) return undefined;
      throw new Error(`布局: kernel.h 里没有数值的 #define ${String(p)}（K.${String(p)}）`);
    },
  });
}
const K = loadLayout();

// ---- 引擎加载：sortie.js 在内存里多返回一个字段（结束时的我方舰队），其余文件原样 ----
// opts.trace = true（必须在第一次加载时给）：再给 combat.js 在内存里装三个钩子，供逐事件对拍用（见 trace_compare.js）：
//   战斗开始 __kcEvt(0, 我方, 敌方, options)；命中判定 __kcEvt(1, 攻击者, 目标, 命中率, 暴击率, opts)；伤害结算 __kcEvt(2, 攻击者, 目标, 攻击力, 弹药%)。
// 钩子只读不写，不取随机数；找不到插入点就报错（说明引擎改了这几处，需要更新这里）。磁盘上的引擎文件不动。
let ENGINE = null;
function patchCombatForTrace(src) {
  const nl = src.includes('\r\n') ? '\r\n' : '\n';
  const hook = (code) => code + nl;
  const within = (startMark, fn) => {
    const a = src.indexOf(startMark); if (a < 0) throw new Error('trace: 找不到 ' + startMark);
    const b = src.indexOf(nl + '}' + nl, a); if (b < 0) throw new Error('trace: 找不到函数结尾 ' + startMark);
    src = src.slice(0, a) + fn(src.slice(a, b)) + src.slice(b);
  };
  within('function calcHitAndCrit(', (body) => {
    const mark = '    const roll = Math.random() * 100;', mark2 = '  const roll = Math.random() * 100;';
    const n1 = body.split(mark).length - 1;
    let out = body.split(mark).join(hook('    if (globalThis.__kcEvt) globalThis.__kcEvt(1, attacker, defender, hitRatePct, critRatePct, opts);') + mark);
    const parts = out.split(nl + mark2);
    if (parts.length !== 2 || n1 !== 1) throw new Error('trace: calcHitAndCrit 的掷骰位置与预期不符');
    return parts[0] + nl + hook('  if (globalThis.__kcEvt) globalThis.__kcEvt(1, attacker, defender, hitRatePct, critRatePct, opts);') + mark2 + parts[1];
  });
  within('function applyDamage(', (body) => {
    const mark = '  const safeAmmoPct = Number.isFinite(ammoPct) ? ammoPct : 100;';
    if (body.split(mark).length !== 2) throw new Error('trace: applyDamage 的插入点与预期不符');
    // （第 5 块：safePower 是乘过史实补正之后的攻击力；最后一项 = 目标带着生效的北方迷彩）
    return body.replace(mark, mark + nl + '  if (globalThis.__kcEvt) globalThis.__kcEvt(2, attacker, target, safePower, safeAmmoPct, Number.isFinite(armorReduction) ? armorReduction : 0, (target._inNorthernMap && target.hasNorthernCamo) ? 1 : 0);');
  });
  within('function simulateBattle(', (body) => {
    const mark = '  const enemyStartHPs = enemyFleet.map((s) => s.hp);';
    if (body.split(mark).length !== 2) throw new Error('trace: simulateBattle 的插入点与预期不符');
    return body.replace(mark, mark + nl + '  if (globalThis.__kcEvt) globalThis.__kcEvt(0, allyFleet, enemyFleet, options);');
  });
  // 第 7 块：敌联合舰队的战斗开始（y = 主力 + 护卫的 12 艘）；夜战对手的选择（kind 14：a = 0 主力 / 1 护卫，b = 护卫舰队的得分 × 10，主力全灭 = 999）
  within('function simulateBattleVsCombined(', (body) => {
    const mark = '  const enemyStartHPs = enemyAll.map((s) => s.hp);';
    if (body.split(mark).length !== 2) throw new Error('trace: simulateBattleVsCombined 的插入点与预期不符');
    return body.replace(mark, mark + nl + '  if (globalThis.__kcEvt) globalThis.__kcEvt(0, allyFleet, enemyAll, options);');
  });
  within('function chooseCFNightOpponent(', (body) => {
    const m1 = "  if (!mainFleet.some(isAlive)) return 'escort';", m2 = "  return score >= S.threshold ? 'escort' : 'main';";
    if (body.split(m1).length !== 2 || body.split(m2).length !== 2) throw new Error('trace: chooseCFNightOpponent 的插入点与预期不符');
    return body.replace(m1, "  if (!mainFleet.some(isAlive)) { if (globalThis.__kcEvt) globalThis.__kcEvt(14, null, null, 1, 999); return 'escort'; }")
      .replace(m2, '  if (globalThis.__kcEvt) globalThis.__kcEvt(14, null, null, score >= S.threshold ? 1 : 0, Math.round(score * 10));' + nl + m2);
  });
  // 第 3 块：航空战里的确定量。制空（两边的制空值与状态）、对空射击（加重对空、舰队防空项、保证击坠、对空 CI 的 K）、
  // 开幕空袭的命中判定（伤害结算走 applyDamage 的钩子）、炮击的观测项。
  const after = (body, mark, code, what) => {
    if (body.split(mark).length !== 2) throw new Error('trace: ' + what + ' 的插入点与预期不符');
    return body.replace(mark, mark + nl + code);
  };
  within('function runAerialCombat(', (body) => {
    let out = after(body, '  const C = AIR_STATES[airState].C;', '  if (globalThis.__kcEvt) globalThis.__kcEvt(4, allyFleet, enemyFleet, allyFP, enemyFP, { airState, wave: airWave });', '制空');
    out = after(out, '        const aGuar = (aShip === 0.6 && aFleet === 1) ? 1 : aShip;', '        let __kcS2 = true;', '对空射击');
    const m2 = '        const modCF = cfAA ? (CF_BATTLE.aaModCF[aliveDefs[idx]._cfRole] || 1) : 1;';
    if (out.split(m2).length !== 2) throw new Error('trace: 对空射击（击坠）的插入点与预期不符');
    out = out.replace(m2, '        if (__kcS2 && globalThis.__kcEvt) globalThis.__kcEvt(3, atk, aliveDefs[idx], adjustedAA * 1024 + Math.floor(fleetAA * aFleet), loss * 1024 + Math.round(K * 100), { slot: i, wave: airWave });' + nl + m2);
    out = after(out, '        const critRatePct = (atk.isEnemy ? 0 : shipProf.profCritRate) + 1;', '        if (globalThis.__kcEvt) globalThis.__kcEvt(1, atk, target, hitRatePct, critRatePct, { isAir: true, slot: strikes[k].si, wave: airWave, aarb: !!(aarbShips && aarbShips.has(target)) });', '空袭命中');
    return out;
  });
  within('function doDayShellAttack(', (body) => {
    let out = after(body, '    ) + (atk.isFlagship ? 15 : 0);', '    if (globalThis.__kcEvt) globalThis.__kcEvt(5, atk, target, obsTerm, sideAirState, null);', '观测项');
    // 第 6 块：战爆连合 CI 的候选种类（位图，顺序同 CVCI_ORDER）
    out = after(out, '          BA: regDbCnt >= 1 && tbCnt >= 1,' + nl + '        };',
      '        if (globalThis.__kcEvt) globalThis.__kcEvt(10, atk, target, (eligible.J_FBB ? 1 : 0) + (eligible.J_FB ? 2 : 0) + (eligible.J_FDBT ? 4 : 0) + (eligible.FBA ? 8 : 0) + (eligible.BBA ? 16 : 0) + (eligible.BA ? 32 : 0), 0);', '战爆连合 CI 的候选');
    // 第 6 块（下）：立体攻击的候选（位图：1 瑞雲立体攻击、2 海空立体攻击；有候选时才记）
    return after(out, '      const ise = mainCount >= 1 ? SA.getIseDayCISetup(atk) : null;',
      '      if (ise && globalThis.__kcEvt) globalThis.__kcEvt(11, atk, target, (ise.zuiun ? 1 : 0) + (ise.suisei ? 2 : 0), 0);', '立体攻击的候选');
  });
  // 第 4 块：反潜攻击属于哪个阶段（先制 4 / 炮击 6 / 夜战点 7）、雷击是开幕还是闭幕、普通夜战里只造成擦伤的反潜（事件 7：
  // 它不经过命中判定，对拍工具靠这个事件知道后面那次伤害结算是谁打的）
  within('function doASWAttack(', (body) => after(body, '  let aswAccBonus = 0;', "  globalThis.__kcAswPh = phase === 'shell' ? 6 : (phase === 'night' ? 7 : 4);", '反潜阶段'));
  within('function runTorpedoPhase(', (body) => after(body, "  const phase = isOpening ? 'otorp' : 'ctorp';", '  globalThis.__kcTorpOpen = !!isOpening;', '雷击阶段'));
  within('function runNightBattle(', (body) => {
    const mark = '      applyDamage(subTarget, 1, atk.ammoPct, true, atk, 0, dmgOut); // single-fleet night ASW does scratch only';
    if (body.split(mark).length !== 2) throw new Error('trace: 夜战反潜擦伤 的插入点与预期不符');
    let out = body.replace(mark, '      if (globalThis.__kcEvt) globalThis.__kcEvt(7, atk, subTarget);' + nl + mark);
    // 第 6 块：夜战里这次命中判定属于哪一种（3 普通夜战 / 10 Swordfish 夜战 / 9 夜间航空攻击），以及夜间航空攻击的确定量
    // （基本攻击力、夜袭 CI 的 CI 项与在机的夜间机格数）
    out = after(out, '    const sfProf = swordfishNight ? calcCarrierProfBonuses(atk, null) : null;', '    globalThis.__kcNightKind = swordfishNight ? 10 : 3;', '夜战的种类');
    out = after(out, '    const { base, counts } = calcCarrierNightAirPower(atk, isVsInstall, nrPower);', '    globalThis.__kcNightKind = 9; if (globalThis.__kcEvt) globalThis.__kcEvt(9, atk, target, base, isVsInstall ? 1 : 0);', '夜间航空攻击的基本攻击力');
    out = after(out, '    const mult = rollCarrierNightCI(counts, ciScore);', '    if (globalThis.__kcEvt) globalThis.__kcEvt(8, atk, target, ciScore, counts.NF + 8 * counts.NTB + 64 * counts.NDB + 512 * counts.PHOTO + 4096 * counts.OTHER);', '夜袭 CI');
    // 第 6 块（下）：夜间瑞云 CI 的判定量（CI 项、倍率）——插在掷骰的那一行之前
    const zm = '      zuiunTriggered = Math.random() < zScore / NIGHT_ZUIUN_CI_COEFF;';
    if (out.split(zm).length !== 2) throw new Error('trace: 夜间瑞云 CI 的插入点与预期不符');
    out = out.replace(zm, '      if (globalThis.__kcEvt) globalThis.__kcEvt(12, atk, null, zScore, Math.round(zuiun.mult * 100));' + nl + zm);
    return out;
  });
  // 第 6 块：噴式强袭的对空射击（确定量：加重对空、舰队防空项）与命中判定（它不经过 calcHitAndCrit）
  within('function runFleetJetAssault(', (body) => {
    let out = after(body, '    const adj = Math.floor(aaStats[idx].adjustedAA * aShip);', '    if (globalThis.__kcEvt) globalThis.__kcEvt(3, s, defs[idx], adj * 1024 + Math.floor(fleetAA * aFleet), 100, { slot: i, wave: 1, jet: true });', '噴式强袭的对空射击');
    return after(out, '    const hitRatePct = Math.floor(Math.min(Math.max(95 - evaTerm, 10), 96)) + prof.profAcc + 1;', '    if (globalThis.__kcEvt) globalThis.__kcEvt(1, s, target, hitRatePct, prof.profCritRate + 1, { isJet: true, slot: s.equips.indexOf(e) });', '噴式强袭的命中');
  });
  return src;
}
// 常驻的统计钩子（compare.js 用；不取随机数、不改状态）：每一轮航空战结束时回调 globalThis.__kcAir(我方, 敌方, 之前各舰 HP, 制空状态, 第几轮)。
// 第 4 块：每次伤害结算回调 globalThis.__kcDmg(目标, 实际伤害, 标签, 攻击者, 是否在夜战里)，标签 = 1 / 2 / 3 反潜攻击（先制 / 炮击 / 夜战点），
// 4 开幕雷击，5 噴式强袭（第 6 块），0 其它。
// 做法都是把原函数改个名字、再用原名包一层（函数声明会提升，引擎内部的调用自动走到包装上）。
function patchCombatForStats(src) {
  const nl = src.includes('\r\n') ? '\r\n' : '\n';
  const wrap = (name, code) => {
    const mk = 'function ' + name + '(';
    if (src.split(mk).length !== 2) throw new Error('stats: 找不到 ' + name);
    src = src.replace(mk, 'function __kc0_' + name + '(') + nl + code.join(nl) + nl;
  };
  wrap('applyDamage', [
    'let __kcTag = 0, __kcNight = false;',
    'function applyDamage(...a) {',
    '  const d = __kc0_applyDamage(...a);',
    '  const h = globalThis.__kcDmg;',
    '  if (h && d > 0) h(a[0], d, __kcTag, a[4], __kcNight);',
    '  return d;',
    '}']);
  wrap('runFleetJetAssault', [
    'function runFleetJetAssault(...a) {',
    '  const p = __kcTag; __kcTag = 5;',
    '  try { return __kc0_runFleetJetAssault(...a); } finally { __kcTag = p; }',
    '}']);
  wrap('runNightBattle', [
    'function runNightBattle(...a) {',
    '  const p = __kcNight; __kcNight = true;',
    '  try { return __kc0_runNightBattle(...a); } finally { __kcNight = p; }',
    '}']);
  // 第 6 块（下）：executeSpecialPlan 里的各发——伤害标签 6；globalThis.__kcSpShot = { sub: 潜水舰队攻击, night: 夜战 }（对拍工具靠它给命中判定分阶段）
  wrap('executeSpecialPlan', [
    'function executeSpecialPlan(...a) {',
    "  const p = __kcTag, q = globalThis.__kcSpShot; __kcTag = 6; globalThis.__kcSpShot = { sub: a[0].kind === 'subFleetAttack', night: a[1] === 'night' };",
    '  try { return __kc0_executeSpecialPlan(...a); } finally { __kcTag = p; globalThis.__kcSpShot = q; }',
    '}']);
  // 立体攻击 / 夜间瑞云 CI 发动时回调 globalThis.__kcCnt(1 / 2)
  {
    const ins = (mark, code, what) => { if (src.split(mark).length !== 2) throw new Error('stats: ' + what + ' 的插入点与预期不符'); src = src.replace(mark, mark + ' ' + code); };
    ins("iseFired = true; attackTag = { iseCI: 'zuiun' };", 'if (globalThis.__kcCnt) globalThis.__kcCnt(1);', '瑞雲立体攻击');
    ins("iseFired = true; attackTag = { iseCI: 'suisei' };", 'if (globalThis.__kcCnt) globalThis.__kcCnt(1);', '海空立体攻击');
    ins("if (starRef) starRef[atk.isEnemy ? 'enemy' : 'ally'] = true;", 'if (globalThis.__kcCnt) globalThis.__kcCnt(2);', '夜间瑞云 CI');
  }
  wrap('doASWAttack', [
    'function doASWAttack(...a) {',
    "  const p = __kcTag; __kcTag = a[8] === 'shell' ? 2 : (a[8] === 'night' ? 3 : 1);",
    '  try { return __kc0_doASWAttack(...a); } finally { __kcTag = p; }',
    '}']);
  wrap('runTorpedoPhase', [
    'function runTorpedoPhase(...a) {',
    '  const p = __kcTag; __kcTag = a[5] ? 4 : 0;',
    '  try { return __kc0_runTorpedoPhase(...a); } finally { __kcTag = p; }',
    '}']);
  // 第 5 块：编译层要直接问引擎的几条规则（哪些舰按空母式炮击、带内火艇的潜艇、先打陆上型的舰、天雾补正、PT 的舰种命中补正、
  // 空袭的特殊补正……）在引擎里没有导出。这里在内存里给 module.exports 加一个 __kc 字段把它们带出来（磁盘文件不动）；
  // 引擎改了名字的话加载时直接报错。
  // 第 7 块：敌联合舰队的各阶段开始时回调 globalThis.__kcCfPhase(阶段名, { opponent })（统计：夜战对手；对拍：阶段顺序、三轮炮击各自的阶段号）
  {
    const mark = "  const cfPhase = (phase, extra) => { if (ev) ev({ type: 'cfPhase', phase, ...(extra || {}) }); };";
    if (src.split(mark).length !== 2) throw new Error('stats: 找不到 simulateBattleVsCombined 的 cfPhase');
    src = src.replace(mark, "  const cfPhase = (phase, extra) => { if (globalThis.__kcCfPhase) globalThis.__kcCfPhase(phase, extra || null); if (ev) ev({ type: 'cfPhase', phase, ...(extra || {}) }); };");
  }
  const INTERNALS = ['isAoCarrierStyle', 'isCarrierStyleShelling', 'hasAmpTank', 'prefersInstallations', 'canCarrierShell', 'markAmagiriPt', 'getPtShipTypeAccMod', 'isVanguardMain',
    'rollPtAirMod', 'AIRSTRIKE_SPECIAL_MOD', 'isInstallAttackEquip', 'isCarrierAttackPlane', 'doDayShellAttack',
    // 第 6 块（上）：能夜间炮击的空母、Gambier Bay Mk.II / 夜间反潜的护航空母、战爆连合 CI 的判定顺序、噴式机
    'isNightShellCarrier', 'GAMBIER_BAY_MK2_ID', 'ESCORT_NIGHT_ASW_IDS', 'CVCI_ORDER', 'isJetPlane',
    // 第 6 块（下）：潜水舰队攻击的一发、夜间瑞云 CI 的种别系数 / 命中倍率
    'doSubFleetAttackShot', 'NIGHT_ZUIUN_CI_COEFF', 'NIGHT_ZUIUN_ACC_MULT',
    // 第 9 块之五（9e）：经验校准（useEmpirical）的深海潜艇梯形阵雷击命中补正（runTorpedoPhase 用它；编译层写 M_ETORP4）
    'getEmpiricalEnemyEchelonTorpAcc'];
  for (const name of INTERNALS) if (!new RegExp('(?:function|const|let)\\s+' + name + '\\b').test(src)) throw new Error('stats: 引擎里找不到 ' + name + '（第 5 块的编译层要用）');
  src += nl + 'module.exports.__kc = { ' + INTERNALS.join(', ') + ' };' + nl;
  const mark = 'function runAerialCombat(';
  if (src.split(mark).length !== 2) throw new Error('stats: 找不到 runAerialCombat');
  return src.replace(mark, 'function __kcRunAerialCombat0(') + nl
    + 'function runAerialCombat(allyFleet, enemyFleet, allyForm, enemyForm, isAirRaid = false, ev = null, airWave = 1) {' + nl
    + '  const h = globalThis.__kcAir;' + nl
    + '  if (!h) return __kcRunAerialCombat0(allyFleet, enemyFleet, allyForm, enemyForm, isAirRaid, ev, airWave);' + nl
    + '  const ah = allyFleet.map((s) => s.hp), eh = enemyFleet.map((s) => s.hp);' + nl
    + '  const r = __kcRunAerialCombat0(allyFleet, enemyFleet, allyForm, enemyForm, isAirRaid, ev, airWave);' + nl
    + '  h(allyFleet, enemyFleet, ah, eh, r, airWave);' + nl
    + '  return r;' + nl + '}' + nl;
}
// 第 6 块（下）：specialAttacks.js 的对拍钩子——三个 roll 函数在「全部条件都满足、马上要掷骰」的那一行之前回调
// __kcEvt(13, 旗舰, null, 发动率, 种类编号, ctx)。磁盘文件不动；找不到插入点就报错
const SP_KIND = { nelsonTouch: 1, nagatoTouch: 2, coloradoTouch: 3, yamato3Touch: 4, yamato2Touch: 5, richelieuTouch: 6, qeTouch: 7, kongouTouch: 8, subFleetAttack: 9 };
function patchSpecialForTrace(src) {
  const nl = src.includes('\r\n') ? '\r\n' : '\n';
  const within = (startMark, mark, code) => {
    const a = src.indexOf(startMark); if (a < 0) throw new Error('trace: 找不到 ' + startMark);
    const b = src.indexOf(nl + '}' + nl, a); if (b < 0) throw new Error('trace: 找不到函数结尾 ' + startMark);
    const body = src.slice(a, b);
    if (body.split(mark).length !== 2) throw new Error('trace: ' + startMark + ' 里的插入点与预期不符');
    src = src.slice(0, a) + body.replace(mark, code + nl + mark) + src.slice(b);
  };
  const K13 = JSON.stringify(SP_KIND);
  within('function rollFlagshipTouch(', '    if (Math.random() < p.rate / 100) {', '    if (globalThis.__kcEvt) globalThis.__kcEvt(13, f, null, p.rate, (' + K13 + ')[p.kind], ctx);');
  within('function rollKongouTouch(', '  if (!(Math.random() < rate / 100)) return null;', '  if (globalThis.__kcEvt) globalThis.__kcEvt(13, f, null, rate, 8, ctx);');
  within('function rollSubFleetAttack(', '  if (!(Math.random() < rate / 100)) return null;', '  if (globalThis.__kcEvt) globalThis.__kcEvt(13, f, null, rate, 9, ctx);');
  return src;
}
// 第 8 块（上）：lbas.js 的对拍钩子（只在 trace 模式装；磁盘文件不动，找不到插入点就报错）。事件的编号与内核的 K_EVT 相同：
//   16 一波的制空（a / b = 基地 / 敌方制空值，o = { wid, st, eff }）、17 第二阶段的对空射击（a = 加重对空 × 1024 + 舰队防空项，o.ph）、
//   18 触接的判定（a = 1 + 触发值之和，b = 状态 × 16 + 候选数，o.wid）、19 基地空袭（o.ph = 0 发生率 / 1 发生了 / 2 攻击机格的攻击力）、
//   101 陆航的命中判定（a / b = 命中率 / 暴击率，o = { ph, ai }）；伤害结算走 applyDamage 的钩子，globalThis.__kcLbDmg = { ph, ai } 标明是陆航的哪一格
function patchLbasForTrace(src) {
  const nl = src.includes('\r\n') ? '\r\n' : '\n';
  const put = (mark, before, after, what) => {
    if (src.split(mark).length !== 2) throw new Error('trace: lbas.js 的 ' + what + ' 的插入点与预期不符');
    src = src.replace(mark, (before ? before + nl : '') + mark + (after ? nl + after : ''));
  };
  put('  const counts = state.counts[si];', null, '  globalThis.__kcLbWid = si * 2 + w;', '波号');
  put('  nc.prevStates.push(airState);', null, '  if (globalThis.__kcEvt) globalThis.__kcEvt(16, null, null, fp, efp, { wid: si * 2 + w, st: airState, eff: effState });', '制空');
  put('  const adj = Math.floor(adjustedAA * aShip);', null, '  if (globalThis.__kcEvt) globalThis.__kcEvt(17, null, def, adj * 1024 + Math.floor(nc.fleetAA * aFleet), 0, { ph: globalThis.__kcLbPh });', '第二阶段');
  put('    const loss = stage2Loss(nc, planes[i], n);', '    globalThis.__kcLbPh = 128 + si * 4 + i;', null, '第二阶段的格');
  put('    const loss = stage2Loss(nc, s.p, n);', '    globalThis.__kcLbPh = 160 + s.si * 4 + s.i;', null, '噴式强袭的第二阶段');
  put('  if (Math.random() >= (1 + sum) / trig) return 1.0;', '  if (globalThis.__kcEvt) globalThis.__kcEvt(18, null, null, 1 + sum, effState * 16 + cands.length, { wid: globalThis.__kcLbWid });', null, '触接');
  put('  for (const s of locked) strike(nc, planes[s.i], counts[s.i], s.t, s.role, contact, lbr, rec);', null, '', '结算');
  s2();
  function s2() {
    src = src.replace('  for (const s of locked) strike(nc, planes[s.i], counts[s.i], s.t, s.role, contact, lbr, rec);' + nl,
      '  for (const s of locked) { globalThis.__kcLbSlot = si * 4 + s.i; strike(nc, planes[s.i], counts[s.i], s.t, s.role, contact, lbr, rec); }' + nl + '  globalThis.__kcLbSlot = null;' + nl);
  }
  put('  const { hitPct, critPct, prof } = lbasHitRates(p, target, nc.isCF);', null,
    "  const __kcPh = (role === 'asw' ? 144 : 128) + globalThis.__kcLbSlot;" + nl + '  if (globalThis.__kcEvt) globalThis.__kcEvt(101, null, target, hitPct, critPct, { ph: __kcPh, ai: globalThis.__kcLbSlot });', '命中');
  put('  const dealt = applyDamage(target, power, 100, true, null);', '  globalThis.__kcLbDmg = { ph: __kcPh, ai: globalThis.__kcLbSlot };', '  globalThis.__kcLbDmg = null;', '伤害');
  put('    const hitPct = Math.floor(Math.min(Math.max(base - evaTerm, 10), 96)) + prof.acc + 1;', null,
    '    if (globalThis.__kcEvt) globalThis.__kcEvt(101, null, s.t, hitPct, 1, { ph: 160 + s.si * 4 + s.i, ai: s.si * 4 + s.i });', '噴式强袭的命中');
  put('    rec.damage += applyDamage(s.t, jetAssaultPower(s.p, s.n, crit), 100, true, null);', '    globalThis.__kcLbDmg = { ph: 160 + s.si * 4 + s.i, ai: s.si * 4 + s.i };', '    globalThis.__kcLbDmg = null;', '噴式强袭的伤害');
  put('  rec.p = raidProbabilityFor(spec, visitedBefore);', null, '  if (globalThis.__kcEvt) globalThis.__kcEvt(19, null, null, Math.round(rec.p * 1e6), 0, { ph: 0, ai: 0, ti: 0 });', '空袭的发生率');
  put('  rec.airState = airState; rec.efp = efp; rec.dfp = dfp;', null, '  if (globalThis.__kcEvt) globalThis.__kcEvt(19, null, null, efp, dfp, { ph: 1, ai: spec.comps.indexOf(comp), ti: airState });', '空袭的制空');
  put('      const k = randInt(0, bases.length - 1);', '      if (globalThis.__kcEvt) globalThis.__kcEvt(19, null, null, Math.floor(S * Math.sqrt(n) + 25), n, { ph: 2, ai: eSlots.indexOf(x), ti: 0 });', null, '空袭的攻击力');
  return src;
}
// 第 8 块（下之一）：support.js 在内存里的补丁（常驻，不只是 trace 模式；磁盘文件不动，找不到插入点就报错）：
//   1) 把没有导出的常数 / 小函数带出来（module.exports.__kc：GUN_EVA_FORM、AIR_EVA_FORM、TORP_SUPPORT_ACC_BASE、moraleAcc、moraleTorpAcc、rawEquipAcc、
//      AIR_ATTACK_TYPES、ASW_PLANE_TYPES、isAswSupportPlane、ptEvaTerm、PT_SUPPORT）——编译层直接用引擎的值，不抄；
//   2) 钩子 globalThis.__kcSu(事件, ...)（没装时什么都不做，不取随机数、不改状态）：'arr' / 'arrOk'（到达判定：舰队、到达率）、'mode'（到达之后做什么）、
//      'gun'（炮击 / 雷击支援的一发：支援舰、目标、命中率、暴击率、攻击力、是不是雷击）、'air1'（航空支援的制空）、'air2'（第二阶段的对空射击）、
//      'airShot'（航空 / 对潜支援的一发：命中率、暴击率）、'airDmg'（攻击力）；另在伤害结算前后设 globalThis.__kcSuDmg = { ph, ai }（对拍工具靠它给伤害结算归类）。
//   编译层的探测（support_compile.js）和对拍（trace_compare.js）都用这一个钩子
function patchSupport(src) {
  const nl = src.includes('\r\n') ? '\r\n' : '\n';
  const put = (mark, before, after, what) => {
    if (src.split(mark).length !== 2) throw new Error('support.js 的 ' + what + ' 的插入点与预期不符');
    src = src.replace(mark, (before ? before + nl : '') + mark + (after ? nl + after : ''));
  };
  const sub = (mark, to, what) => { if (src.split(mark).length !== 2) throw new Error('support.js 的 ' + what + ' 的插入点与预期不符'); src = src.replace(mark, to); };
  put('  fs.attempts++;', null, "  if (globalThis.__kcSu) globalThis.__kcSu('arr', kind, f.arrivalRate);", '到达判定');
  put('  fs.arrivals++;', null, "  if (globalThis.__kcSu) globalThis.__kcSu('arrOk', kind, f.arrivalRate);", '到达');
  put("  if (f.type === 'shelling' || f.type === 'torpedo') {", '  let __kcM = 0;', null, '支援的分支');
  sub('    if (surf && !info.isAerialBattle) runGunSupport(ctx);', '    if (surf && !info.isAerialBattle) { __kcM = 1; runGunSupport(ctx); }', '炮击支援的分支');
  sub("    if (f.type === 'asw' && subs) runAirSupport(ctx, 'asw');", "    if (f.type === 'asw' && subs) { __kcM = 3; runAirSupport(ctx, 'asw'); }", '对潜支援的分支');
  sub("    else if (surf) runAirSupport(ctx, 'surface');", "    else if (surf) { __kcM = 2; runAirSupport(ctx, 'surface'); }", '航空支援的分支');
  put('  const dmg = hp0 - hpOf();', "  if (globalThis.__kcSu) globalThis.__kcSu('mode', f.kind, f.type, __kcM);", null, '支援的分支（事件）');
  sub('    shots.push({ t, hit: r < hitPct, crit: r < critPct, power: pw });', "    shots.push({ t, hit: r < hitPct, crit: r < critPct, power: pw, __s: s });" + nl + "    if (globalThis.__kcSu) globalThis.__kcSu('gun', s, t, hitPct, critPct, pw, torp);", '炮击支援的一发');
  put('      applyDamage(x.t, x.crit ? Math.floor(x.power * 1.5) : x.power, 100, true, null, 0, out);', '      globalThis.__kcSuDmg = { ph: torp ? 177 : 176, ai: x.__s.slotPos };', '      globalThis.__kcSuDmg = null;', '炮击支援的伤害');
  put('  const airState = LB.calcAirState(fp, efp);', null, "  if (globalThis.__kcSu) globalThis.__kcSu('air1', mode, fp, efp, airState);", '航空支援的制空');
  put('    const loss = Math.min(n, supportStage2Loss(nc, x.e, n));', '    globalThis.__kcSuSlot = x.s.slotPos * 8 + x.i;', null, '航空支援第二阶段的格');
  put('  const adj = Math.floor(nc.aaOf(def).adjustedAA * aShip);', null, "  if (globalThis.__kcSu) globalThis.__kcSu('air2', globalThis.__kcSuSlot, def, adj * 1024 + Math.floor(nc.fleetAA * aFleet));", '航空支援的第二阶段');
  put("    const critPct = Math.floor((mode === 'asw' ? ASW_SUPPORT_CRIT : AIR_SUPPORT_CRIT) * Math.sqrt(hitCap)) + 1;", null, "    if (globalThis.__kcSu) globalThis.__kcSu('airShot', x.s, x.i, x.t, hitPct, critPct, mode);", '航空支援的命中');
  put('    applyDamage(x.t, p, 100, true, null, 0, out);', "    if (globalThis.__kcSu) globalThis.__kcSu('airDmg', x.s, x.i, x.t, p, mode);" + nl + "    globalThis.__kcSuDmg = { ph: mode === 'asw' ? 179 : 178, ai: x.s.slotPos * 8 + x.i };", '    globalThis.__kcSuDmg = null;', '航空支援的伤害');
  const INTERNALS = ['GUN_EVA_FORM', 'AIR_EVA_FORM', 'TORP_SUPPORT_ACC_BASE', 'moraleAcc', 'moraleTorpAcc', 'rawEquipAcc', 'AIR_ATTACK_TYPES', 'ASW_PLANE_TYPES', 'isAswSupportPlane', 'ptEvaTerm', 'PT_SUPPORT'];
  for (const name of INTERNALS) if (!new RegExp('(?:function|const|let)\\s+' + name + '\\b').test(src)) throw new Error('support.js 里找不到 ' + name + '（第 8 块下的编译层要用）');
  return src + nl + 'module.exports.__kc = { ' + INTERNALS.join(', ') + ' };' + nl;
}
function loadEngine(opts = {}) {
  if (ENGINE) { if (opts.trace && !ENGINE.hasTraceHooks) throw new Error('loadEngine({ trace: true }) 必须是第一次加载'); return ENGINE; }
  const sortiePath = srcFile(SIM_DIR, 'engine/sortie.js');
  const combatPath = srcFile(SIM_DIR, 'engine/combat.js');
  const specialPath = srcFile(SIM_DIR, 'engine/specialAttacks.js');
  const lbasPath = srcFile(SIM_DIR, 'engine/lbas.js');
  const supportPath = srcFile(SIM_DIR, 'engine/support.js');
  const origJs = Module._extensions['.js'];
  let patched = false;
  Module._extensions['.js'] = function (module, filename) {
    if (path.resolve(filename) === path.resolve(sortiePath)) {
      let src = fs.readFileSync(filename, 'utf8');
      const anchor = '  return {\n    visited,\n    battleCount,';
      const anchorCr = anchor.replace(/\n/g, '\r\n');
      if (src.includes(anchor)) { src = src.replace(anchor, '  return {\n    _allyFleet: allyFleet,\n    visited,\n    battleCount,'); patched = true; }
      else if (src.includes(anchorCr)) { src = src.replace(anchorCr, '  return {\r\n    _allyFleet: allyFleet,\r\n    visited,\r\n    battleCount,'); patched = true; }
      return module._compile(src, filename);
    }
    if (opts.trace && path.resolve(filename) === path.resolve(specialPath)) return module._compile(patchSpecialForTrace(fs.readFileSync(filename, 'utf8')), filename);
    if (opts.trace && path.resolve(filename) === path.resolve(lbasPath)) return module._compile(patchLbasForTrace(fs.readFileSync(filename, 'utf8')), filename);
    if (path.resolve(filename) === path.resolve(supportPath)) return module._compile(patchSupport(fs.readFileSync(filename, 'utf8')), filename);
    if (path.resolve(filename) === path.resolve(combatPath)) {
      let src = fs.readFileSync(filename, 'utf8');
      if (opts.trace) src = patchCombatForTrace(src);     // （先装对拍钩子：它按原函数名找插入点）
      return module._compile(patchCombatForStats(src), filename);
    }
    return origJs(module, filename);
  };
  try {
    const req = (p) => require(srcFile(SIM_DIR, p));
    // 对空 CI 的掷骰结果（统计 / 对拍用）：combat.js 在加载时解构取走 rollAACI，所以要在它加载之前包一层
    const aaci = req('engine/aaci.js');
    const rollAACI0 = aaci.rollAACI;
    aaci.rollAACI = function (fleet) { const r = rollAACI0(fleet); const h = globalThis.__kcAaci; if (h) h(fleet, r); return r; };
    const sortie = req('engine/sortie.js');
    ENGINE = {
      sortie, hasFleetPatch: patched, hasTraceHooks: !!opts.trace,
      combat: req('engine/combat.js'), constants: req('engine/constants.js'), rng: req('engine/rng.js'),
      special: req('engine/specialAttacks.js'), maps: req('data/maps.js'), portLoader: req('data/portLoader.js'),
      equipBonuses: req('data/equipBonuses.js'), routeKit: req('data/routeKit.js'), support: req('engine/support.js'),
    };
  } finally { Module._extensions['.js'] = origJs; }
  return ENGINE;
}

function withRandom(fn, body) { const prev = Math.random; Math.random = fn; try { return body(); } finally { Math.random = prev; } }
const unsupported = (msg) => Object.assign(new Error('内核原型不支持: ' + msg), { unsupported: true });

// 对空射击回避的两档补正（constants.js AAR_PLANES 里出现的值），内核按下标查
const AAR_SHIP = [1, 0.6, 0.5, 0.4], AAR_FLEET = [1, 0.7, 0.5, 0.4];
// 弹着观测（doDayShellAttack 里按这个顺序逐个判定；引擎把它们写在函数里，没有导出）：条件、种别系数、威力倍率、命中倍率、发数
const OBS_DEFS = [
  { ok: (m, s, ap) => m >= 2 && ap >= 1, den: 150, mult: 1.5, acc: 1.20, hits: 1 },               // 主主徹
  { ok: (m, s, ap) => m >= 1 && s >= 1 && ap >= 1, den: 140, mult: 1.3, acc: 1.30, hits: 1 },     // 主副徹
  { ok: (m, s, ap, r) => m >= 1 && s >= 1 && r >= 1, den: 130, mult: 1.2, acc: 1.50, hits: 1 },   // 主副电
  { ok: (m, s) => m >= 1 && s >= 1, den: 120, mult: 1.1, acc: 1.30, hits: 1 },                    // 主副
  { ok: (m) => m >= 2, den: 130, mult: 1.2, acc: 1.10, hits: 2 },                                 // 连击
];
const CVCI_TYPES = ['J_FBB', 'J_FB', 'J_FDBT', 'FBA', 'BBA', 'BA'];   // 战爆连合 CI，判定顺序同 combat.js 的 CVCI_ORDER（编译时核对）

// 表池：往 out 的 abs 处顺序写，返回相对下标（rel 起）。key 相同的表只存一份（敌舰按 masterId 共用）。
function makePool(sink, rel0, capacity, what) {
  const cache = new Map();
  return {
    put(values, key) {
      if (key != null && cache.has(key)) return cache.get(key);
      for (const v of values) if (!Number.isFinite(v)) throw new Error(what + ': 表里有非有限数');
      if (sink.length + values.length > capacity) throw unsupported(`${what}放不下（${sink.length + values.length} > ${capacity}）`);
      const rel = rel0 + sink.length;
      for (const v of values) sink.push(v);
      if (key != null) cache.set(key, rel);
      return rel;
    },
  };
}

// ---- 一艘舰的静态参数块 ----
function shipBlock(E, ship, slotPos, out, off, ctx) {
  const { combat: C, constants: CT, equipBonuses: EB } = E;
  const { ETYPE, STYPE, FORMATIONS } = CT;
  const isEnemy = !!ship.isEnemy;
  // 第 8 块（下之二）：演习的对手是敌方一侧的玩家舰（pvp.js prepOpponent：isEnemy = true、isPlayerShip = true）。引擎里按阵营的规则（isEnemy：
  // 随机数的舰键、选目标、士气 / 燃料、击沉保护、熟练度、制空值的熟练度、喷进弹幕、立体攻击……）把它当敌方，按舰的规则（isAbyssal：对空 CI 的行、
  // 加重对空、先制反潜、开幕雷击、改修 / 蓝字加成、空母的夜间攻击……）把它当玩家舰。下面 isAbys = 深海舰（敌方且不是玩家舰），isOpp = 演习的对手
  const isAbys = isEnemy && !ship.isPlayerShip, isOpp = isEnemy && !!ship.isPlayerShip;
  const who = `${isEnemy ? (isOpp ? '对手' : '敌方') : '我方'} ${ship.name}`;
  const eqs = ship.equips || [];
  const I = C.__kc;   // 引擎没有导出的几条规则（loadEngine 在内存里带出来的）
  if (!isEnemy && ship.isInstallation) throw unsupported(`${who}: 我方的陆上型`);
  if (isOpp && ship.isInstallation) throw unsupported(`${who}: 演习对手是陆上型（速力 0 的舰）`);
  const isCv = C.isCarrier(ship);
  // 第 5 块：空母式炮击（isCarrierStyleShelling）除了空母，还有带舰攻 / 舰爆的补给舰（速吸改 / 山汐丸改 / しまね丸改）和带攻击机的深海陆上型。
  // 它们炮击照空母（中破 / 攻击机打光就不能炮击、空母的攻击力公式），但没有战爆连合 CI / 弹着观测，夜战按水面舰（isCv 才是真空母）
  const isCvStyle = I.isCarrierStyleShelling(ship), isAoCv = I.isAoCarrierStyle(ship);
  const isInst = isEnemy && !!ship.isInstallation, isPt = C.isPtBoat(ship);
  // 第 3 块：飞机。在航空战 / 炮击 / 夜战里有作用的格才进内核（旋翼机 / 对潜哨戒机不参加航空战，没有潜艇时不起作用）。
  // （第 6 块下：夜间瑞云 CI、伊势改二 / 日向改二的立体攻击已经支持；深海舰带夜间瑞云的情形引擎的数据里没有，遇到就拒绝。
  //  第 8 块下之二：演习的对手（玩家舰）带夜间瑞云照我方的做法编，内核按 SF_PSHIP 判定）
  if (isAbys && C.getNightZuiunSetup({ ...ship, hp: ship.maxHp })) throw unsupported(`${who}: 深海舰的夜间瑞云 CI`);
  const PT = ETYPE, KNOWN_PLANES = new Set([PT.FIGHTER, PT.DIVE_BOMBER, PT.TORP_BOMBER, PT.CARRIER_RECON, PT.CARRIER_RECON_2, PT.SEAPLANE_RECON, PT.SEAPLANE_BOMBER, PT.SEAPLANE_FIGHTER, PT.FLYING_BOAT]);
  const planeSlots = [];   // { i: equips 下标, e, max, flags }
  eqs.forEach((e, i) => {
    const max = ship.planes[i] || 0;
    if (!C.isAnyPlane(e) || max <= 0) return;
    const t = e.type2;
    // 旋翼机 / 对潜哨戒机不参加航空战（机数不变，只在反潜里起作用：反潜表按满载算）。例外是一式战 隼（20 战队）：引擎让它
    // 参加航空战三个阶段（isAirCombatPlane / isAttackPlane：制空值照舰战算、被对空射击、以爆装 0 参加空袭）——第 4 块起当作飞机格
    const haya = (t === PT.AUTOGYRO || t === PT.ASW_PATROL) && C.isAirCombatPlane(e);
    if ((t === PT.AUTOGYRO || t === PT.ASW_PATROL) && !haya) return;
    // （第 8 块下之二：演习的对手带「隼」照我方的做法——引擎的航空战三个阶段不看阵营；深海舰的数据里没有，遇到就拒绝）
    if (haya && isAbys) throw unsupported(`${who}: 深海舰的对潜哨戒机 ${e.name} 参加航空战`);
    // 第 6 块：噴式战斗机（56）/ 噴式战斗爆击机（57）。第 8 块（下之二）：演习的对手、不是空母的舰也可以带——噴式强袭（PF_JET：钢成本、
    // 噴式强袭的攻击）只有我方的空母（引擎的 fleetJetSlots：allyFleet 里 isCarrier 的舰）；别的舰的噴式机照航空战 / 空袭的规则（第一阶段 × 0.6、
    // 机种倍率 1/√2、战爆连合 CI 只有空母）。深海舰的数据里没有噴式机，遇到就拒绝
    const jet = t === PT.JET_FIGHTER || t === PT.JET_FIGHTER_BOMBER;
    if (jet !== I.isJetPlane(e)) throw unsupported(`${who}: ${e.name} 是不是噴式机，编译层与引擎的判断不一致（类型 ${t}）`);
    if (jet && isAbys) throw unsupported(`${who}: 深海舰的噴式机 ${e.name}`);
    if (!haya && !jet && !KNOWN_PLANES.has(t)) throw unsupported(`${who}: 飞机 ${e.name}（陆上机等，类型 ${t}）`);
    if (max > 255) throw unsupported(`${who}: 单格搭载 ${max} > 255`);
    const attack = t === PT.DIVE_BOMBER || t === PT.TORP_BOMBER || t === PT.SEAPLANE_BOMBER || t === PT.JET_FIGHTER_BOMBER || haya;
    if (attack !== (C.isAirCombatPlane(e) && !(t === PT.FIGHTER || t === PT.SEAPLANE_FIGHTER || t === PT.JET_FIGHTER))) throw unsupported(`${who}: ${e.name} 是不是攻击机，编译层的判断与预期不符`);
    let flags = K.PF_LAUNCH;
    // （PF_JET：空母的噴式机——我方的进噴式强袭，演习对手的只给战爆连合 CI 的「有噴式机在机」用：内核的噴式强袭只看我方）
    if (jet) flags |= (isCv ? K.PF_JET : 0) | (t === PT.JET_FIGHTER ? K.PF_JETF : K.PF_JETB);
    if (C.isAirCombatPlane(e)) flags |= K.PF_AIRCOMBAT;
    if (attack) flags |= K.PF_ATTACK;
    // 空母式炮击需要的攻击机：舰爆 / 舰攻；深海陆上型是「带雷装或爆装的飞机」（canCarrierShell 的两支）
    if (isInst && isCvStyle ? I.isInstallAttackEquip(e) : I.isCarrierAttackPlane(e)) flags |= K.PF_CVATK;
    // 空母式炮击能不能打陆上型（canCarrierAttackInstallation）：有对地舰爆在机就能；否则有别的舰爆在机就不能
    if (t === PT.DIVE_BOMBER) flags |= CT.ANTI_INSTALL_DB_IDS.has(e.id) ? K.PF_AIDB : K.PF_BLKDB;
    if (t === PT.JET_FIGHTER_BOMBER) flags |= K.PF_BLKDB;   // （噴式战斗爆击机在机也挡住对陆）
    if (t === PT.FIGHTER) flags |= K.PF_FIGHTER;
    if (t === PT.DIVE_BOMBER) flags |= K.PF_REGDB;
    if (t === PT.TORP_BOMBER) flags |= K.PF_TB;
    if (t === PT.CARRIER_RECON || t === PT.CARRIER_RECON_2 || t === PT.SEAPLANE_RECON || t === PT.FLYING_BOAT || t === PT.TORP_BOMBER) flags |= K.PF_CONTACT;
    if (t === PT.SEAPLANE_RECON || t === PT.SEAPLANE_BOMBER) flags |= K.PF_OBS;
    if (C.isNightRecon(e)) flags |= K.PF_NREC;
    planeSlots.push({ i, e, max, flags, attack, haya, jet });
    if (isEnemy && attack && ctx.stat && max > ctx.stat.maxEnemySlot) ctx.stat.maxEnemySlot = max;
  });
  if (planeSlots.length > K.K_NSLOT) throw unsupported(`${who}: 飞机格 ${planeSlots.length} > ${K.K_NSLOT}`);
  // 内核的「空母式炮击需要的攻击机」「能不能打陆上型」是按飞机格的标志判的：逐个在机格位图与引擎核对
  if (isCvStyle) {
    for (let m = 0; m < (1 << planeSlots.length); m++) {
      const probe = { ...ship, hp: ship.maxHp, planes: ship.planes.map(() => 0) };
      let orf = 0;
      planeSlots.forEach((p, k) => { if ((m >> k) & 1) { probe.planes[p.i] = p.max; orf |= p.flags; } });
      if (I.canCarrierShell(probe) !== !!(orf & K.PF_CVATK)) throw unsupported(`${who}: 空母式炮击的条件与内核的写法不一致（在机格位图 ${m}）`);
      if (C.canCarrierAttackInstallation(probe) !== (!!(orf & K.PF_AIDB) || !(orf & K.PF_BLKDB))) throw unsupported(`${who}: 能不能打陆上型的条件与内核的写法不一致（在机格位图 ${m}）`);
    }
  }

  // 第 6 块（上）：我方空母的夜间攻击（canAllyActAtNight 的三类）。「能不能做」只取决于哪些格还有飞机和损伤：按在机格位图问引擎的
  // canCarrierNightAirAttack / canArkRoyalSwordfishNight，再核对内核的写法（夜间航空攻击：没有中破、装甲空母没有大破；Swordfish：没有中破；
  // 能夜间炮击的空母总是能）在每个位图 × 每种损伤下与引擎的三个函数相符。对不上就拒绝
  const ncvInfo = { ncv: 0, air: [], sw: [] };
  let x2sw = 0, x2nz = 0;   // （第 9 块之一（续）：S_X2 里 Swordfish 夜战表 / 夜间瑞云 CI 表全是两位小数的位）
  if (!isAbys) {   // （第 8 块下之二：演习的对手照玩家舰：引擎的三个函数都看 isAbyssal）
    const nMask = 1 << planeSlots.length, id = ship.masterId || 0;
    const withMask = (m, hp) => { const p = { ...ship, hp, planes: ship.planes.map(() => 0) }; planeSlots.forEach((q, k) => { if ((m >> k) & 1) p.planes[q.i] = q.max; }); return p; };
    for (let m = 0; m < nMask; m++) { ncvInfo.air.push(!!C.canCarrierNightAirAttack(withMask(m, ship.maxHp))); ncvInfo.sw.push(!!C.canArkRoyalSwordfishNight(withMask(m, ship.maxHp))); }
    const shell = isCv && !!I.isNightShellCarrier(ship), cvb = isCv && ship.stype === STYPE.CVB;
    if (ncvInfo.air.some(Boolean)) ncvInfo.ncv |= K.NCV_AIR;
    if (ncvInfo.sw.some(Boolean)) ncvInfo.ncv |= K.NCV_SWORD;
    if (shell) ncvInfo.ncv |= K.NCV_SHELL;
    if ((ncvInfo.ncv & K.NCV_AIR) && id === I.GAMBIER_BAY_MK2_ID) ncvInfo.ncv |= K.NCV_GAMBIER;
    if ((ncvInfo.ncv & K.NCV_AIR) && I.ESCORT_NIGHT_ASW_IDS.has(id)) ncvInfo.ncv |= K.NCV_ESCORT;
    if ((ncvInfo.ncv & (K.NCV_SWORD | K.NCV_SHELL)) && !isCv) throw unsupported(`${who}: 不是空母却按空母的夜间攻击处理`);
    for (let m = 0; m < nMask; m++) for (const hp of [ship.maxHp, Math.floor(ship.maxHp * 0.7), Math.floor(ship.maxHp / 2), Math.floor(ship.maxHp / 4)]) {
      if (hp < 1) continue;
      const probe = withMask(m, hp), d = C.dmgState(probe);
      const kAir = ncvInfo.air[m] && d < (cvb ? 3 : 2), kSw = ncvInfo.sw[m] && d < 2;
      const kCan = d >= 3 ? false : (!isCv ? true : (shell || kAir || kSw));
      if (!!C.canCarrierNightAirAttack(probe) !== kAir || !!C.canArkRoyalSwordfishNight(probe) !== kSw || !!C.canAllyActAtNight(probe) !== kCan) {
        throw unsupported(`${who}: 空母夜间攻击的条件与内核的写法不一致（在机格位图 ${m}，HP ${hp} / ${ship.maxHp}）`);
      }
    }
  }
  const ncv = ncvInfo.ncv;

  const isMainGun = (e) => e.type2 === ETYPE.SMALL_GUN || e.type2 === ETYPE.MEDIUM_GUN || e.type2 === ETYPE.LARGE_GUN;
  const isRadar = (e) => e.type2 === ETYPE.SMALL_RADAR || e.type2 === ETYPE.LARGE_RADAR || e.type2 === ETYPE.LARGE_RADAR_2;
  const isSearchlight = (e) => e.type2 === ETYPE.SEARCHLIGHT || e.type2 === ETYPE.LARGE_SEARCHLIGHT;
  const surfGear = (e) => isMainGun(e) || e.type2 === ETYPE.SECONDARY_GUN || e.type2 === ETYPE.AP_SHELL || e.type2 === ETYPE.TYPE3_SHELL
    || isSearchlight(e) || e.type2 === ETYPE.LOOKOUT || e.type2 === ETYPE.AAFD || e.type2 === ETYPE.LANDING_CRAFT || e.type2 === ETYPE.AMP_TANK
    || e.type2 === ETYPE.ANTI_GROUND_ROCKET || e.type2 === ETYPE.COMMAND_FACILITY || e.type2 === ETYPE.SCAMP || e.type2 === ETYPE.SMOKE_GENERATOR;
  // 改修命中 / 雷击改修（combat.js 里写在各攻击函数内部的几段循环，这里是它们在编译层的对应）
  let shellImprovAcc = 0, nightImprovAcc = 0, torpImprovPow = 0, torpImprovAcc = 0;
  for (const e of eqs) {
    const lv = e.lv || 0; if (lv <= 0) continue;
    const rt = Math.sqrt(lv);
    if (surfGear(e)) shellImprovAcc += rt; else if (isRadar(e)) shellImprovAcc += ((e.acc || 0) >= 3 ? 1.7 : 1.0) * rt;
    if (isRadar(e)) nightImprovAcc += ((e.acc || 0) >= 3 ? 1.6 : 1.3) * rt;
    else if (isMainGun(e) || e.type2 === ETYPE.SECONDARY_GUN || e.type2 === ETYPE.TORPEDO || e.type2 === ETYPE.SS_TORP || e.type2 === ETYPE.MIDGET_SUB
      || e.type2 === ETYPE.AP_SHELL || e.type2 === ETYPE.TYPE3_SHELL || isSearchlight(e) || e.type2 === ETYPE.LOOKOUT || e.type2 === ETYPE.AAFD
      || e.type2 === ETYPE.ANTI_GROUND_ROCKET || e.type2 === ETYPE.LANDING_CRAFT || e.type2 === ETYPE.AMP_TANK || e.type2 === ETYPE.COMMAND_FACILITY
      || e.type2 === ETYPE.SCAMP || e.type2 === ETYPE.SMOKE_GENERATOR) nightImprovAcc += 1.3 * rt;
    if (e.type2 === ETYPE.TORPEDO || e.type2 === ETYPE.AA_GUN) { torpImprovPow += 1.2 * rt; torpImprovAcc += 2.0 * rt; }
    else if (e.type2 === ETYPE.SS_TORP) torpImprovPow += 0.2 * lv;
  }
  const lvLuck = 2 * Math.sqrt(ship.lv) + 1.5 * Math.sqrt(ship.luck);
  const mainCnt = eqs.filter(isMainGun).length;
  const secCnt = eqs.filter((e) => e.type2 === ETYPE.SECONDARY_GUN).length;
  const apCnt = eqs.filter((e) => e.type2 === ETYPE.AP_SHELL).length;
  const radarCnt = eqs.filter(isRadar).length;
  const torpCnt = eqs.filter((e) => e.type2 === ETYPE.TORPEDO || e.type2 === ETYPE.SS_TORP).length;
  const fitDay = EB.calcFitGunBonus(ship, false), fitNight = EB.calcFitGunBonus(ship, true);
  const ap = C.apShellMods(true, mainCnt, secCnt, apCnt, radarCnt);

  let flags = 0;
  if ((ship.range || 0) > 0) flags |= K.SF_SHELL;
  if (ship.baseTorp > 0) flags |= K.SF_TORP;
  // 夜战能不能攻击（水面舰的夜战公式）：空母另有规则——深海空母要有 nightattack 标志；我方空母只有能夜间炮击的那一类
  // （第 6 块；夜间航空攻击 / Swordfish 夜战不看这个标志）
  // （第 8 块下之二：按舰的规则——演习的对手照玩家舰）
  if ((ship.baseFp + ship.eqFp + ship.baseTorp + ship.eqTorp) > 0 && !(!isAbys && C.ZERO_INIT_FP_TORP_IDS.has(ship.masterId || 0))
    && (!isCv || (isAbys ? !!ship.nightattack : !!(ncv & K.NCV_SHELL)))) flags |= K.SF_NIGHT;
  if (isCvStyle) flags |= K.SF_CARRIER;
  if (isCvStyle && !isCv) flags |= K.SF_NOCVCI;
  if (isAoCv) flags |= K.SF_AOCV;
  if (isInst) flags |= K.SF_INST;
  if (isPt) flags |= K.SF_PT;
  if (C.isSub(ship) && I.hasAmpTank(ship)) flags |= K.SF_AMPSUB;
  if (I.prefersInstallations(ship)) flags |= K.SF_INST1ST;
  // 北方迷彩（applyDamage：3-x 海域里带着它的我方舰装甲 +3）：直接并进装甲
  const camo = !isEnemy && !!ctx.northern && !!ship.hasNorthernCamo;
  if (camo) flags |= K.SF_CAMO;
  if (isCv && ship.stype === STYPE.CVB) flags |= K.SF_CVB;
  if (isCv && !isAbys && ncv === 0) flags |= K.SF_NONIGHT;   // 普通的我方空母：夜战不行动（三类能行动的见 S_NCV）
  if (!isEnemy && eqs.some((e, i) => (ship.planes[i] || 0) > 0 && (e.id === 54 || /彩云|彩雲/.test(e.name || '')))) flags |= K.SF_SAIUN;
  if (C.AP_HEAVY_TARGET_STYPES.has(ship.stype)) flags |= K.SF_HEAVY;
  if (eqs.some((e) => e.type2 === ETYPE.SEARCHLIGHT)) flags |= K.SF_SL_SMALL;
  if (eqs.some((e) => e.type2 === ETYPE.LARGE_SEARCHLIGHT)) flags |= K.SF_SL_LARGE;
  if (eqs.some((e) => e.type2 === ETYPE.STAR_SHELL)) flags |= K.SF_STAR;
  if (eqs.some((e) => e.type2 === ETYPE.SMALL_RADAR || e.type2 === ETYPE.LARGE_RADAR || e.type2 === ETYPE.LARGE_RADAR_2 || e.type2 === ETYPE.SUB_RADAR)) flags |= K.SF_RADAR;
  if (isAbys && ship.nightattackType === 3) flags |= K.SF_NEED_OPPSL;
  if (isOpp) flags |= K.SF_PSHIP;   // 第 8 块（下之二）：敌方一侧的玩家舰
  // 第 4 块：潜艇、开幕雷击（能不能打直接问引擎的 runTorpedoPhase）、夜战里先打潜艇的深海轻空母（runNightBattle 里的那一条判断）
  if (C.isSub(ship)) flags |= K.SF_SUB;
  if (probeOpeningTorp(E, ship)) flags |= K.SF_OPTORP;
  if (isCv && C.isAbyssal(ship) && !!ship.nightattack && ship.stype === STYPE.CVL && (ship.baseAsw || 0) > 0 && !(ship.enemyFlags && ship.enemyFlags.canASW === false)) flags |= K.SF_CVL_NASW;

  const o = (k, v) => { if (!Number.isFinite(v)) throw new Error(`${who}: 参数 ${k} 不是有限数`); out[off + k] = v; };
  o(K.S_MAXHP, ship.maxHp);
  o(K.S_ARMOR, (Number.isFinite(ship.armor) ? ship.armor : 10) + (camo ? 3 : 0));
  o(K.S_RANGE, ship.range || 0);
  o(K.S_FLAGS, flags);
  o(K.S_KEY, isEnemy ? 0x800000 + slotPos : (ship.rosterId ? ship.rosterId % 0x700000 : 0x700000 + slotPos));
  // 第 7 块：第二份舰键——敌联合舰队的护卫舰在「夜战对手是护卫舰队」时站位变成护卫舰队里的 0~5（引擎重新编号），其余的舰同上
  o(K.S_KEY2, isEnemy ? 0x800000 + (ctx.cfRole === 'escort' ? slotPos - 6 : slotPos) : (ship.rosterId ? ship.rosterId % 0x700000 : 0x700000 + slotPos));
  // 第 7 块：敌联合舰队（CF_BATTLE）。doDayShellAttack / runTorpedoPhase 在联合舰队的战斗里（CFX.shell / CFX.torp）给基本攻击力加一个 Mod_CF、
  // 基本命中换一个值。敌联合舰队的舰（ctx.cfRole = 'main' / 'escort'）只会出现在这种战斗里，直接并进它的参数；我方另存一份（S_CF_*）
  const CFB = CT.CF_BATTLE, cfRole = isEnemy ? (ctx.cfRole || null) : null;
  const dayBaseOf = (cfShell) => {
    if (!isCvStyle) return ship.baseFp + ship.eqFp + C.calcShellingImprovFp(ship) + 5 + cfShell;
    // doDayShellAttack 的空母式炮击（对水面目标）：floor((火力 + 装备火力 + 装备雷装 + floor(装备爆装 × 1.3) + 改修 + Mod_CF) × 1.5) + 55
    let improvCV = 0;
    for (const e of eqs) {
      if (!e || !(e.lv > 0)) continue;
      const isRegDb = (e.type2 === ETYPE.DIVE_BOMBER || e.type2 === ETYPE.JET_FIGHTER_BOMBER) && !CT.FIGHTER_BOMBER_IDS.has(e.id);
      if (isRegDb || e.type2 === ETYPE.TORP_BOMBER) improvCV += 0.2 * e.lv;
    }
    improvCV += C.calcShellingImprovFp(ship);
    return Math.floor((ship.baseFp + ship.eqFp + ship.eqTorp + Math.floor(ship.eqBomb * 1.3) + improvCV + cfShell) * 1.5) + 55;
  };
  o(K.S_DAY_BASE, dayBaseOf(cfRole ? (CFB.pow.shellEnemy[cfRole] || 0) : 0));
  o(K.S_DAY_FIT, fitDay.fpBonus);
  o(K.S_DAY_ACC, Math.floor((cfRole ? (CFB.acc.shellEnemy[cfRole] || 90) : (ship.stype === STYPE.DE ? 77 : 90)) + lvLuck + ship.eqAcc + shellImprovAcc));
  o(K.S_DAY_FITACC, fitDay.accBonus);
  o(K.S_AP_POW, ap.pow); o(K.S_AP_ACC, ap.acc);
  o(K.S_TORP_BASE, ship.baseTorp + ship.eqTorp + torpImprovPow + 5 + (cfRole ? CFB.pow.torp : 0));
  o(K.S_TORP_ACC, (cfRole ? CFB.acc.torpEnemy : 85) + lvLuck + ship.eqAcc + torpImprovAcc + C.getAbyssalTorpAccBonus(ship, ctx.useEmpirical));
  if (!isEnemy) {
    o(K.S_CF_DAYBASE, dayBaseOf(CFB.pow.shellAlly));
    o(K.S_CF_DAYACC, Math.floor(CFB.acc.shellAlly + lvLuck + ship.eqAcc + shellImprovAcc));
    o(K.S_CF_TORPBASE, ship.baseTorp + ship.eqTorp + torpImprovPow + 5 + CFB.pow.torp);
    o(K.S_CF_TORPACC, CFB.acc.torpAlly + lvLuck + ship.eqAcc + torpImprovAcc + C.getAbyssalTorpAccBonus(ship, ctx.useEmpirical));
  }
  // 第 7 块：警戒阵。是不是主力舰、被攻击时的命中倍率都只取决于站位、舰队的总艘数与舰种：直接问引擎（isVanguardMain / getVanguardHitMult）
  if (!(ctx.fleetLen >= 1)) throw new Error(who + ': 编译层没有给舰队的艘数');
  {
    const F6 = FORMATIONS[6], vs = { ...ship, slotPos };
    o(K.S_VG_MAIN, cfRole ? 0 : (I.isVanguardMain(slotPos, ctx.fleetLen) ? 1 : 0));
    o(K.S_VG_DEFS, cfRole ? 1 : C.getVanguardHitMult(vs, ctx.fleetLen, F6, false));
    o(K.S_VG_DEFT, cfRole ? 1 : C.getVanguardHitMult(vs, ctx.fleetLen, F6, true));
    o(K.S_VG_DD, ship.stype === STYPE.DD ? 1 : 0);
  }
  o(K.S_NIGHT_BASE, ship.baseFp + ship.eqFp + ship.baseTorp + ship.eqTorp + C.calcNightImprovFp(ship, false));
  o(K.S_NIGHT_FIT, fitNight.fpBonus);
  o(K.S_NIGHT_ACC, lvLuck + ship.eqAcc + nightImprovAcc);
  o(K.S_NIGHT_FITACC, fitNight.accBonus);
  const ciBase = ship.luck < 50 ? 15 + ship.luck + Math.floor(0.75 * Math.sqrt(ship.lv)) : 65 + Math.floor(Math.sqrt(ship.luck - 50)) + Math.floor(0.80 * Math.sqrt(ship.lv));
  o(K.S_CI_BASE, ciBase + C.calcNightLookoutBonus(ship));
  const gen = C.NIGHT_GENERIC_ATTACKS[C.classifyNightAttack(mainCnt, secCnt, torpCnt)];
  // 潜艇的专用 CI（后期型鱼雷 + 潜艇电探 / 后期型鱼雷 ×2）：引擎只掷一次，成功 = 两发，失败也不再掷通用 CI —— 与「通用 CI 一条」同形，
  // 所以放进通用 CI 的参数里；种别系数探测引擎的 rollSubNightSpecialCI 得到
  const subCi = probeSubNightCI(C, ship);
  if (subCi) {
    o(K.S_NGEN_DEN, subCi.den); o(K.S_NGEN_FIXED, 0); o(K.S_NGEN_HITS, subCi.hits); o(K.S_NGEN_MULT, subCi.mult); o(K.S_NGEN_ACC, subCi.accMult);
  } else {
    o(K.S_NGEN_DEN, gen && gen.coeff ? gen.coeff : 0);
    o(K.S_NGEN_FIXED, gen && !gen.coeff ? gen.rate : 0);
    o(K.S_NGEN_HITS, gen ? gen.hits : 1); o(K.S_NGEN_MULT, gen ? gen.mult : 1); o(K.S_NGEN_ACC, gen ? gen.acc : 1);
  }
  // 驱逐专用 CI：直接「探测」引擎的 rollDDNightSpecialCI（脚本化随机数），不复制它的表
  const dd = probeDDNightCI(C, ship, mainCnt, torpCnt);
  if (dd.length > 4) throw new Error(`${who}: 驱逐专用 CI 条目超过 4 条`);
  o(K.S_NDD_N, dd.length);
  dd.forEach((e, k) => { o(K.S_NDD + k * 4, e.den); o(K.S_NDD + k * 4 + 1, e.mult); o(K.S_NDD + k * 4 + 2, e.accMult); o(K.S_NDD + k * 4 + 3, e.p2); });
  const evaShip = isEnemy ? ship : { ...ship, fuelPct: 100 };
  for (let f = 1; f <= 5; f++) {
    const F = FORMATIONS[f];
    o(K.S_EVA_SHELL + f - 1, C.calcEvasionTerm(evaShip, F.shellEva, {}));
    o(K.S_EVA_TORP + f - 1, C.calcEvasionTerm(evaShip, F.torpEva, { isTorp: true }));
    o(K.S_EVA_NIGHT + f - 1, C.calcEvasionTerm(evaShip, F.nightEva || 1.0, { isNight: true }));
    o(K.S_EVA_NIGHT_SL + f - 1, C.calcEvasionTerm(evaShip, F.nightEva || 1.0, { isNight: true, searchlightPenalty: true }));
  }
  o(K.S_EVA_SHELL + 5, C.calcEvasionTerm(evaShip, CT.ECHELON_SHELL_EVA_VS_DOUBLE_LINE, {}));
  // 被反潜攻击时的回避项（doASWAttack：阵型用 aswEva；梯形阵的后置倍率和燃料惩罚在内核里按引擎的顺序乘 / 减）
  for (let f = 1; f <= 5; f++) o(K.S_EVA_ASW + f - 1, C.calcEvasionTerm(evaShip, FORMATIONS[f].aswEva || FORMATIONS[f].shellEva, {}));
  // 第 7 块：备用列（ctx.evx = 这一侧的舰在「单舰队的 5 种阵型里没有的回避补正」下的值：我方 = 梯形阵对敌联合舰队，敌方 = 联合舰队的阵型；
  // 没有就照单纵阵填——阵型表不会指到它）
  {
    const x = ctx.evx || {}, v = (k, d) => (x[k] != null ? x[k] : d), F1 = FORMATIONS[1];
    o(K.S_EVX, C.calcEvasionTerm(evaShip, v('shell', F1.shellEva), {}));
    o(K.S_EVX + 1, C.calcEvasionTerm(evaShip, v('torp', F1.torpEva), { isTorp: true }));
    o(K.S_EVX + 2, C.calcEvasionTerm(evaShip, v('night', F1.nightEva || 1.0), { isNight: true }));
    o(K.S_EVX + 3, C.calcEvasionTerm(evaShip, v('night', F1.nightEva || 1.0), { isNight: true, searchlightPenalty: true }));
    o(K.S_EVX + 4, C.calcEvasionTerm(evaShip, v('asw', F1.aswEva || F1.shellEva), {}));
  }
  if (isEnemy) {
    const KG = E.sortie.KILL_GROUPS;   // 击沉统计的类别（sortie.js：补给舰 15、潜艇 13 / 14、空母 7 / 11 / 18）
    o(K.S_KCLS, KG.AP.includes(ship.stype) ? 1 : KG.SS.includes(ship.stype) ? 2 : KG.CV.includes(ship.stype) ? 3 : 0);
  }
  if (!isEnemy) {
    const mF = ship.fuelMax > 0 ? ship.fuelMax : 25, mA = ship.ammoMax > 0 ? ship.ammoMax : 25;
    o(K.S_FUEL_DAY, (C.battleUnits(mF, 20) * 100) / mF);
    o(K.S_FMAX, mF); o(K.S_AMAX, mA);
    o(K.S_FUEL_U, C.battleUnits(mF, 20));
    o(K.S_AMMO_U, C.battleUnits(mA, 20));
    o(K.S_AMMO_NIGHT_U, Math.ceil(C.battleUnits(mA, 20) * 1.5));
    o(K.S_MARRIED, (ship.lv || 1) >= 100 ? 1 : 0);
    if (mF > K.K_UMAX - 1 || mA > K.K_UMAX - 1) throw unsupported(`${who}: 燃料 / 弹药上限超过 ${K.K_UMAX - 1}`);
    o(K.S_FUEL_NS, (C.battleUnits(mF, 10) * 100) / mF); o(K.S_FUEL_NS_U, C.battleUnits(mF, 10)); o(K.S_AMMO_NS_U, C.battleUnits(mA, 10));
    // 潜艇点（finishBattle：燃料 8%、弹药 0）
    o(K.S_FUEL_SUB, (C.battleUnits(mF, 8) * 100) / mF); o(K.S_FUEL_SUB_U, C.battleUnits(mF, 8));
    if (C.battleUnits(mA, 0) !== 0) throw new Error('潜艇点的弹药消耗不是 0');
    // 洋上补给（装备 146）：1 / 2 / 3 个时每次补 floor(上限 × 比例)
    o(K.S_UR_N, eqs.filter((e) => e.id === 146).length);
    [0.25, 0.36, 0.47].forEach((rate, k) => { o(K.S_UR_F + k, Math.floor(mF * rate)); o(K.S_UR_A + k, Math.floor(mA * rate)); });
    // 应急修理：发动顺序 = 补强增设栏在前，其余按格位（combat.js applyDamage 的 find 顺序）
    const DC = CT.DAMCON_IDS; const isDc = (e) => e.type2 === ETYPE.DAMCON || e.id === DC.TEAM || e.id === DC.GODDESS;
    const dcs = [...eqs.filter((e) => e.isExSlot && isDc(e)), ...eqs.filter((e) => !e.isExSlot && isDc(e))];
    if (dcs.length > 4) throw unsupported(`${who}: 应急修理超过 4 个`);
    // （第 8 块下之二：演习里应急修理不发动、也不消耗——只有击沉判定：pvp.js 的 _practice；内核里就当没有带）
    if (!ctx.practice) { o(K.S_DC_N, dcs.length); dcs.forEach((e, k) => o(K.S_DC_K + k, e.id === DC.GODDESS ? 2 : 1)); } else o(K.S_DC_N, 0);
    // 空袭点的消耗（finishBattle 的 isAirRaid 分支；种类由地图的空袭点决定）
    (ctx.arKinds || []).forEach(([fc, ac], k) => {
      const fU = C.battleUnits(mF, fc);
      o(K.S_AR + 3 * k, (fU * 100) / mF); o(K.S_AR + 3 * k + 1, fU); o(K.S_AR + 3 * k + 2, C.battleUnits(mA, ac));
    });
  }
  // ---- 第 3 块：航空战 ----
  o(K.S_EVA_AIR, C.calcEvasionTerm(evaShip, 1.0, { ignoreFormEva: true, isAir: true }));
  // 观测项（doDayShellAttack）与弹着观测的种类（按判定顺序；空母走战爆连合 CI，不在这里）
  const nlos = ship.nakedBaseLos != null ? ship.nakedBaseLos : ship.baseLos;
  if (!Number.isInteger(nlos) || !Number.isInteger(ship.eqLos) || nlos < 0) throw unsupported(`${who}: 索敌值不是整数`);
  o(K.S_OBS_L, Math.floor(Math.sqrt(ship.luck))); o(K.S_OBS_E16, 1.6 * ship.eqLos); o(K.S_OBS_E12, 1.2 * ship.eqLos); o(K.S_NLOS, nlos);
  let obsMask = 0;
  if (!isCvStyle && !C.isSub(ship)) OBS_DEFS.forEach((d, k) => { if (d.ok(mainCnt, secCnt, apCnt, radarCnt)) obsMask |= 1 << k; });
  o(K.S_OBS_MASK, obsMask);
  // 对空：加重对空（按来袭飞机的对空射击回避等级）、舰队防空、喷进弹幕、对空 CI
  const aa = C.calcShipAA(ship);
  if (!Number.isInteger(aa.adjustedAA) || aa.adjustedAA < 0) throw unsupported(`${who}: 加重对空不是整数`);
  AAR_SHIP.forEach((m, k) => {
    const adj = m === 1 ? aa.adjustedAA : Math.floor(aa.adjustedAA * m);
    o(K.S_ADJAA + k, adj);
    // 比例击坠 floor(加重对空 / 400 × 机数) 在内核里用整数算；JS 的双精度结果在极少数（加重对空，机数）上少 1，记下来备查
    // （只查用得到的机数：打我方的是这张图里敌舰的攻击机格，打敌方的是我方的格——编译地图时还不知道配装，按 100 架查）
    for (let c = 0; c <= (isEnemy ? 100 : ctx.maxEnemySlot || 0); c++) if (Math.floor((adj / 400) * c) !== Math.floor((adj * c) / 400)) ctx.notes.add(`比例击坠: 加重对空 ${adj} × 机数 ${c} 时 JS 的双精度结果比精确值少 1（${who}）`);
  });
  o(K.S_FAA, aa.fleetAAContrib);
  o(K.S_AARB, isEnemy ? 0 : C.calcAarbRate(ship));
  const aacis = C.getShipAACIs(ship);
  const acVals = [];
  for (const a of aacis) {
    const split = a.A != null && a.B != null && a.A + a.B === a.total;
    acVals.push(a.prio, a.prob, Math.round(a.K * 100), split ? a.A : 1, split ? a.B : a.fixed, a.id);
    if (Math.abs(a.K * 100 - Math.round(a.K * 100)) > 1e-9) throw unsupported(`${who}: 对空 CI ${a.id} 的 K 不是两位小数`);
  }
  o(K.S_AACI_N, aacis.length);
  o(K.S_AACI_OFF, aacis.length ? ctx.pool.put(acVals, isAbys ? `ac|${ship.masterId}` : null) : 0);
  // 飞机格
  o(K.S_NPS, planeSlots.length);
  // 蓝字雷装 / 爆装（只有我方）：引擎把全舰的加成给「在机的、雷装 / 爆装最高的那一格」。候选只有一格时它是固定的；多于一格时
  // 那一格被打光后加成会换格，内核没有做 -> 拒绝
  // ---- 第 6 块（上）：我方空母夜间攻击的参数 ----
  const ncvPlane = planeSlots.map(() => null);   // 各飞机格的夜间航空攻击表（null = 不是夜间机 / 这艘舰不做夜间航空攻击）
  if (!isAbys) {   // （第 8 块下之二：演习的对手也编：表进敌舰的表池，内核按 SF_PSHIP 用）
    o(K.S_NCV, ncv);
    const nMask = 1 << planeSlots.length;
    const withCounts = (cnt) => { const p = { ...ship, hp: ship.maxHp, planes: ship.planes.map(() => 0) }; planeSlots.forEach((q, k) => { p.planes[q.i] = cnt[k]; }); return p; };
    const maskCounts = (m) => planeSlots.map((q, k) => (((m >> k) & 1) ? q.max : 0));
    const ciBaseNoLookout = ship.luck < 50 ? 15 + ship.luck + Math.floor(0.75 * Math.sqrt(ship.lv)) : 65 + Math.floor(Math.sqrt(ship.luck - 50)) + Math.floor(0.80 * Math.sqrt(ship.lv));
    o(K.S_NCV_CI, ciBaseNoLookout);
    o(K.S_NCV_ACC, lvLuck + ship.eqAcc + 0);
    const rows = [];
    for (let m = 0; m < nMask; m++) rows.push((ncvInfo.air[m] ? K.NCF_AIR : 0) | (ncvInfo.sw[m] ? K.NCF_SWORD : 0), 0, 0);
    if (ncv & K.NCV_AIR) {
      // 夜间航空攻击的基本攻击力（calcCarrierNightAirPower）：整数部分 + 各夜间机格按机数的项。式子照引擎写一遍，再与引擎逐个核对：
      // 每格「对水面舰算进去的装备值」有两个候选（算不算爆装：TBM-3W+3S 不算），取与引擎相符的那个；然后随机取若干组机数，
      // 把「内核的算法」（整数部分 + 按格位顺序累加各格的项 + 夜间触接）与引擎的结果逐位比较
      const bT = ship.bonusTorp || 0, bB = ship.bonusBomb || 0, baseFp = ship.baseFp || 0, shipTorp = ship.baseTorp || 0;
      for (const v of [bT, bB, baseFp, shipTorp]) if (!Number.isInteger(v)) throw unsupported(`${who}: 夜间航空攻击的素火力 / 素雷装 / 蓝字加成不是整数`);
      const iShip = baseFp + shipTorp + bT + bB, iInst = baseFp + bB;
      o(K.S_NCV_BASE, iShip); o(K.S_NCV_BASEI, iInst);
      const kinds = planeSlots.map((q) => C.nightPlaneKind(q.e));
      const core = (kd) => kd === 'NF' || kd === 'NTB' || kd === 'NDB';
      const term = (q, kd, n) => { const e = q.e, fp = e.fp || 0, tp = e.torp || 0, db = e.bomb || 0, asw = e.asw || 0; const A = core(kd) ? 3 : 0, B = core(kd) ? 0.45 : 0.3; return A * n + B * (fp + tp + db + asw) * Math.sqrt(n) + Math.sqrt(e.lv || 0); };
      planeSlots.forEach((q, k) => {
        const kd = kinds[k]; if (!kd) return;
        const e = q.e, fp = e.fp || 0, tp = e.torp || 0, db = e.bomb || 0;
        for (const v of [fp, tp, db]) if (!Number.isInteger(v)) throw unsupported(`${who}: ${e.name} 的火力 / 雷装 / 爆装不是整数`);
        // 只有这一格在机时引擎的结果（这一格不是夜战 / 夜攻 / 夜爆的话，引擎不加蓝字加成）
        const cnt = planeSlots.map((_, j) => (j === k ? q.max : 0)), fit = core(kd) ? bT + bB : 0, fitI = core(kd) ? bB : 0;
        const eng = C.calcCarrierNightAirPower(withCounts(cnt), false, 0).base, engI = C.calcCarrierNightAirPower(withCounts(cnt), true, 0).base;
        const cand = [fp + tp + db, fp + tp].filter((sv) => baseFp + shipTorp + sv + fit + term(q, kd, q.max) + 0 === eng);
        if (!cand.length || baseFp + (fp + db) + fitI + term(q, kd, q.max) + 0 !== engI) throw new Error(`${who}: 编译层的夜间航空攻击力与引擎不一致（${e.name}）`);
        const vals = [cand[0], fp + db, 0];
        for (let n = 1; n <= q.max; n++) vals.push(term(q, kd, n));
        ncvPlane[k] = vals;
      });
      let seed = 12345; const rnd = () => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return seed / 4294967296; };
      for (let trial = 0; trial < 48; trial++) {
        const cnt = planeSlots.map((q) => (trial < 2 ? (trial === 0 ? q.max : 1) : Math.floor(rnd() * (q.max + 1))));
        const probe = withCounts(cnt);
        if (!C.canCarrierNightAirAttack(probe)) continue;   // （没有夜战 / 夜攻 / 夜爆在机时不会走到这条公式）
        for (const vsInst of [false, true]) for (const nr of [0, 5, 7, 9]) {
          let isum = vsInst ? iInst : iShip, sm = 0;
          planeSlots.forEach((q, k) => { if (cnt[k] > 0 && ncvPlane[k]) { isum += ncvPlane[k][vsInst ? 1 : 0]; sm = sm + ncvPlane[k][2 + cnt[k]]; } });
          const mine = isum + sm + nr, eng = C.calcCarrierNightAirPower(probe, vsInst, nr).base;
          if (mine !== eng) throw new Error(`${who}: 编译层的夜间航空攻击力与引擎不一致（机数 ${cnt.join('/')}，${vsInst ? '对陆' : '对舰'}，触接 ${nr}：引擎 ${eng}，编译层 ${mine}）`);
        }
      }
      // 夜袭 CI：按在机格位图问引擎（counts 取 calcCarrierNightAirPower 的结果，判定序列探测 rollCarrierNightCI）
      const pairs = nightCvciPairs(C);
      for (let m = 0; m < nMask; m++) {
        if (!ncvInfo.air[m]) continue;
        const counts = C.calcCarrierNightAirPower(withCounts(maskCounts(m)), false, 0).counts;
        const seq = probeNightCvci(C, counts);
        if (seq.length > 8) throw unsupported(`${who}: 夜袭 CI 的判定超过 8 项`);
        let code = 0;
        seq.forEach((x, q) => { const pi = pairs.findIndex((p) => p.den === x.den && p.mult === x.mult); if (pi < 0) throw new Error(`${who}: 夜袭 CI 的（种别系数，倍率）${x.den} / ${x.mult} 不在表里`); code += (pi + 1) * 2 ** (3 * q); });
        rows[m * K.NC_N + K.NC_CI] = code;
        rows[m * K.NC_N + K.NC_CNT] = counts.NF + 8 * counts.NTB + 64 * counts.NDB + 512 * counts.PHOTO + 4096 * counts.OTHER;
      }
    }
    if (ncv !== 0) o(K.S_NCV_OFF, ctx.pool.put(rows, null));
    if (ncv & K.NCV_SWORD) {
      // Swordfish 夜战的基本攻击力（doNightAttack 的 calcRawNightBase，swordfishNight 那一支）：素火力 + 夜间触接 + 在机的 Swordfish 的
      // （火力 + 雷装 + √改修），对陆上型不算雷装。哪些格是 Swordfish 问引擎（只留这一格时 canArkRoyalSwordfishNight 是否成立）。
      // 这条式子在引擎里是闭包、调不到，所以让引擎真的打一次夜战来核对（见 probeSwordNight）
      const isSf = planeSlots.map((q, k) => ncvInfo.sw[1 << k]);
      const swBase = (m, vsInst, nr) => { let sb = (ship.baseFp || 0) + nr; planeSlots.forEach((q, k) => { if (isSf[k] && ((m >> k) & 1)) sb += (q.e.fp || 0) + (vsInst ? 0 : (q.e.torp || 0)) + Math.sqrt(q.e.lv || 0); }); return sb; };
      const sw = [];
      for (let m = 0; m < nMask; m++) for (const vsInst of [false, true]) for (const nr of [0, 5, 7, 9]) sw.push(swBase(m, vsInst, nr));
      o(K.S_NSW_OFF, ctx.pool.put(sw, null)); if (sw.every(is2v)) x2sw = K.X2_SWORD;
      const gen = (torpImmune) => C.NIGHT_GENERIC_ATTACKS[C.classifyNightAttack(eqs.filter(isMainGun).length, eqs.filter((e) => e.type2 === ETYPE.SECONDARY_GUN).length, torpImmune ? 0 : eqs.filter((e) => e.type2 === ETYPE.TORPEDO || e.type2 === ETYPE.SS_TORP).length)];
      for (let m = 0; m < nMask; m++) {
        if (!ncvInfo.sw[m]) continue;
        for (const tgt of [null, ...(ctx.instTargets || [])]) {
          const got = probeSwordNight(E, withCounts(maskCounts(m)), tgt);
          if (!got) throw new Error(`${who}: Swordfish 夜战的探测没有得到命中（在机格位图 ${m}）`);
          const g = gen(!!tgt && tgt.installType !== 'northern');
          const want = Math.floor(C.applyCap(swBase(m, !!tgt, 0) * (got.special ? (g ? g.mult : 1) : 1) * FORMATIONS[1].night * 1.0 + 0, CT.CAPS.NIGHT));
          if (got.power !== want) throw new Error(`${who}: 编译层的 Swordfish 夜战攻击力与引擎不一致（在机格位图 ${m}，${tgt ? tgt.name : '水面舰'}：引擎 ${got.power}，编译层 ${want}）`);
        }
      }
    }
  }
  // 第 6 块：候选多于一格时，每个候选格存两份表（不带 / 带加成），内核按锁定目标时的在机格现选「雷装 / 爆装最高的那一格」（S_BONUSF、PS_BSTAT）
  const torpCands = planeSlots.filter((p) => p.attack && !p.haya && p.e.type2 === PT.TORP_BOMBER), bombCands = planeSlots.filter((p) => p.attack && !p.haya && p.e.type2 !== PT.TORP_BOMBER);
  const bonusTorp = !isAbys ? (ship.bonusTorp || 0) : 0, bonusBomb = !isAbys ? (ship.bonusBomb || 0) : 0;   // （演习的对手照玩家舰：引擎看 isAbyssal）
  const multiT = bonusTorp > 0 && torpCands.length > 1, multiB = bonusBomb > 0 && bombCands.length > 1;
  if (!isAbys) o(K.S_BONUSF, (multiT ? 1 : 0) | (multiB ? 2 : 0));
  const LB = (planeSlots.some((p) => p.jet)) ? require(srcFile(SIM_DIR, 'engine/lbas.js')) : null;
  planeSlots.forEach((p, k) => {
    const b = K.S_PS + k * K.PS_N, e = p.e, t = e.type2;
    const key = (what) => (isAbys ? `${what}|${ship.masterId}|${p.i}` : null);   // （演习的对手的装备不固定：不按舰共用）
    o(b + K.PS_IDX, p.i); o(b + K.PS_MAX, p.max); o(b + K.PS_FLAGS, p.flags);
    if (p.flags & K.PF_AIRCOMBAT) {
      const tab = []; for (let c = 0; c <= p.max; c++) tab.push(C.calcSlotAirPower(e, c, isEnemy));
      o(b + K.PS_APTAB, ctx.pool.put(tab, key('ap')));
    }
    if (p.attack) {
      // 开幕空袭的攻击力（resolveStrikes，对水面目标）：floor(上限(机种倍率 × ((爆装 / 雷装 + 改修 + 蓝字) × √机数 + 25)))
      const isTb = t === PT.TORP_BOMBER, isJetB = t === PT.JET_FIGHTER_BOMBER;
      const baseStat = isTb ? (e.torp || 0) : (p.haya ? 0 : (e.bomb || 0));   // （隼的爆装按 0 算，也不吃蓝字爆装）
      const eligibleImprov = isTb || t === PT.SEAPLANE_BOMBER || ((t === PT.DIVE_BOMBER || isJetB) && (!CT.FIGHTER_BOMBER_IDS.has(e.id) || CT.AIR_IMPROV_FB_IDS.has(e.id)));
      const airImprov = (!isAbys && (e.lv || 0) > 0 && eligibleImprov) ? 0.2 * e.lv : 0;
      // 蓝字加成：候选只有一格时固定给它（并进表里）；多于一格时先存不带加成的，后面再接一份带加成的
      const multi = !p.haya && (isTb ? multiT : multiB), bonus = p.haya ? 0 : (isTb ? bonusTorp : bonusBomb);
      // 机种倍率：舰攻 1.5 / 0.8 各半，噴式战斗爆击机 1 / √2（无理数：按机数做成表，内核不用算），其余 1
      // （第 7 块：modCF = 对敌联合舰队时加在上限之前的 Mod_CF：0 = 平常，主力 -10、护卫 -20）
      const strikeTab = (modCF) => {
        const tab = [], raw = [];
        for (const withBonus of (multi ? [false, true] : [true])) {
          const stat = baseStat + airImprov + (withBonus ? bonus : 0);
          for (const typeMod of (isTb ? [1.5, 0.8] : [isJetB ? Math.SQRT1_2 : 1.0])) for (let c = 0; c <= p.max; c++) {
            const v = C.applyCap(typeMod * (stat * Math.sqrt(c) + 25 + modCF), CT.CAPS.AIR); tab.push(Math.floor(v));
            // 第 9 块之一（续）：raw 表只用来乘空袭的特殊补正 c（集积地 1.5 / 2.4、空母棲姫 / 砲台小鬼）再取整：存一个让内核的单 / 双精度乘法
            // floor(raw × c) 对图里每个 c 都等于精确值的数（通常就是 v 本身）
            raw.push(ctx.airRaw && !isEnemy ? airRawExact(v, stat, c, isTb ? (typeMod === 1.5 ? 'tb15' : 'tb08') : (isJetB ? 'jet' : 'one'), 25 + modCF, ctx.airMults || [], who) : v);
          }
        }
        return { tab, raw };
      };
      const { tab, raw } = strikeTab(0);
      o(b + K.PS_STKTAB, ctx.pool.put(tab, key('stk')));
      // 第 5 块：图里有带空袭特殊补正的目标（集积地 / 空母棲姫 / 砲台小鬼）时，补正乘在取整之前 -> 另存一份没有取整的表（只有我方用）
      o(b + K.PS_STKRAW, !isEnemy && ctx.airRaw ? ctx.pool.put(raw, null) : -1);
      // 第 7 块：图里有敌联合舰队时，我方另存「对主力 / 对护卫」的两份（[0] = 一份的长度）
      if (!isEnemy && ctx.hasCF) {
        const m = strikeTab(CFB.pow.airAlly.main), es = strikeTab(CFB.pow.airAlly.escort);
        o(b + K.PS_CFTAB, ctx.pool.put([m.tab.length, ...m.tab, ...es.tab], null));
        o(b + K.PS_CFRAW, ctx.airRaw ? ctx.pool.put([m.raw.length, ...m.raw, ...es.raw], null) : -1);
      } else { o(b + K.PS_CFTAB, -1); o(b + K.PS_CFRAW, -1); }
    } else { o(b + K.PS_STKRAW, -1); o(b + K.PS_CFTAB, -1); o(b + K.PS_CFRAW, -1); }
    o(b + K.PS_BSTAT, (!isAbys && p.attack && !p.haya) ? (t === PT.TORP_BOMBER ? (e.torp || 0) : (e.bomb || 0)) : -1);
    // 第 6 块：噴式强袭表 [钢成本系数 × 10, 攻击力(机数 0~满载)]（攻击力直接调 lbas.js 的 jetAssaultPower；噴式战斗机不攻击，只有钢成本）
    let xtab = -1;
    if (p.jet) {
      const vals = [C.FLEET_JET_STEEL_X10[e.id] || 0];
      if (t !== PT.JET_FIGHTER) for (let c = 0; c <= p.max; c++) vals.push(LB.jetAssaultPower(e, c, false));
      xtab = ctx.pool.put(vals, null);
    } else if (ncvPlane[k]) xtab = ctx.pool.put(ncvPlane[k], null);
    o(b + K.PS_XTAB, xtab);
    if (ncvPlane[k]) out[off + b + K.PS_FLAGS] |= K.PF_NIGHTP;
    const [aS, aF] = CT.getPlaneAAR(e.id);
    const si = AAR_SHIP.indexOf(aS), fi = AAR_FLEET.indexOf(aF);
    if (si < 0 || fi < 0) throw unsupported(`${who}: ${e.name} 的对空射击回避 ${aS} / ${aF} 不在表里`);
    o(b + K.PS_AAR, si + 4 * fi);
    o(b + K.PS_AGUAR, (aS === 0.6 && aF === 1) ? 1 : aS);
    const los = e.los || 0;
    if (!Number.isInteger(los)) throw unsupported(`${who}: ${e.name} 的索敌不是整数`);
    o(b + K.PS_LOS, los);
    o(b + K.PS_CT_TRIG, (p.flags & K.PF_CONTACT) && t !== PT.TORP_BOMBER ? Math.floor(Math.sqrt(p.max) * los) : 0);
    o(b + K.PS_CT_MOD, (e.acc || 0) >= 3 ? 120 : (e.acc || 0) === 2 ? 117 : 112);
    if (p.flags & K.PF_NREC) {
      o(b + K.PS_NR_PROC, (4 * Math.floor(Math.sqrt(Math.max(1, e.los || 3) * ship.lv))) / 100);
      o(b + K.PS_NR_CLS, (e.acc || 0) >= 3 ? 2 : (e.acc || 0) === 2 ? 1 : 0);
    }
  });
  // ---- 第 6 块（下）：立体攻击、夜间瑞云 CI、潜水舰队攻击的一发（都只有我方）----
  // （第 8 块下之二：演习的对手也编——夜间瑞云 CI 照玩家舰；立体攻击引擎对 isEnemy 不判定，表全 0；潜水舰队攻击的量内核不用）
  if (!isAbys) {
    const nMask = 1 << planeSlots.length;
    const withMaskH = (m, hp) => { const p = { ...ship, hp, planes: ship.planes.map(() => 0) }; planeSlots.forEach((q, k) => { if ((m >> k) & 1) p.planes[q.i] = q.max; }); return p; };
    // 立体攻击（getIseDayCISetup：伊势改二 / 日向改二，在机的瑞云系 2 格 / 彗星 634 空系 2 格；doDayShellAttack 另要主炮 1 门以上、
    // 不是潜艇、不是空母式炮击）：按在机格位图问引擎
    const iseRows = [], nzRows = [];
    for (let m = 0; m < nMask; m++) {
      const st = (mainCnt >= 1 && !isCvStyle && !C.isSub(ship)) ? E.special.getIseDayCISetup(withMaskH(m, ship.maxHp)) : null;
      iseRows.push(st ? (st.zuiun ? 1 : 0) + (st.suisei ? 2 : 0) : 0);
      // 夜间瑞云 CI（getNightZuiunSetup：轻巡 / 航巡 / 航战 / 水母，主炮 2 门，在机的夜间瑞云 1 / 2 格，带不带素索敌 5 以上的电探）：
      // 倍率按在机格位图问引擎；内核另按「没有中破」现判——核对一下中破时引擎确实不给
      const z = C.getNightZuiunSetup(withMaskH(m, ship.maxHp));
      nzRows.push(z ? z.mult : 0);
      if (z && ship.maxHp >= 2 && C.getNightZuiunSetup(withMaskH(m, Math.floor(ship.maxHp / 2)))) throw unsupported(`${who}: 夜间瑞云 CI 在中破时仍然成立（内核按「没有中破」判）`);
    }
    o(K.S_ISE_OFF, iseRows.some(Boolean) ? ctx.pool.put(iseRows, null) : 0);
    const hasNz = nzRows.some(Boolean);
    if (hasNz && (isCv || ncv !== 0 || C.isSub(ship))) throw unsupported(`${who}: 空母 / 潜艇的夜间瑞云 CI`);
    o(K.S_NZ_OFF, hasNz ? ctx.pool.put(nzRows, null) : 0); if (nzRows.every(is2v)) x2nz = K.X2_NZ;
    // CI 项的静态部分：运 / Lv 项 + 熟练见张员 8（水雷战队熟练见张员不算）。这条式子在引擎里是闭包：让引擎真的打一次来核对（probeNightZuiun）
    const zBase = ship.luck < 50 ? 15 + ship.luck + Math.floor(0.75 * Math.sqrt(ship.lv)) : 65 + Math.floor(Math.sqrt(ship.luck - 50)) + Math.floor(0.80 * Math.sqrt(ship.lv));
    const nzCi = zBase + (eqs.some((e) => e && e.type2 === ETYPE.LOOKOUT && e.id !== CT.TORP_SQD_LOOKOUT_ID) ? 8 : 0);
    o(K.S_NZ_CI, nzCi);
    if (hasNz) {
      const got = probeNightZuiun(E, withMaskH(nMask - 1, ship.maxHp));
      const want = nzCi + 15 - (eqs.some(isSearchlight) ? 10 : 0);
      if (got == null || Math.abs(got - want) > 1e-6) throw new Error(`${who}: 编译层的夜间瑞云 CI 项与引擎不一致（引擎 ${got}，编译层 ${want}）`);
    }
    // 潜水舰队攻击的一发（doSubFleetAttackShot）的静态量；倍率 / 发数由 compileSpecial 从引擎的方案里读出来再写
    let subImprov = 0;
    for (const e of eqs) if ((e.lv || 0) > 0 && e.type2 === ETYPE.SS_TORP) subImprov += 0.2 * e.lv;
    o(K.S_SUBF_DAY, ship.baseTorp + ship.eqTorp + subImprov + 5);
    o(K.S_SUBF_NIGHT, ship.baseFp + ship.eqFp + ship.baseTorp + ship.eqTorp + subImprov);
    o(K.S_SUBF_ACCD, 85 + 2 * Math.sqrt(ship.lv) + 1.5 * Math.sqrt(ship.luck) + ship.eqAcc);
    o(K.S_SUBF_MULT, 1); o(K.S_SUBF_SHOTS, 1);
  }
  // ---- 第 4 块：反潜 ----
  const asw = aswTable(E, ship, planeSlots, who, !!(ncv & (K.NCV_GAMBIER | K.NCV_ESCORT)));
  o(K.S_ASW_OFF, asw.rows ? ctx.pool.put(asw.rows, isAbys ? `aw|${ship.masterId}` : null) : -1);
  o(K.S_ASW_SYN, asw.syn); o(K.S_ASW_ACC, asw.acc); o(K.S_ASW_AR, asw.ar);
  // 第 9 块之一：带装甲减少的反潜攻击的表（内核 k_apply_damage 的 art，精确值）
  o(K.S_ASW_ART, asw.ar > 0 ? ctx.pool.put(arTable(asw.arK, asw.arN, asw.ar, who), `art|${asw.arK}|${asw.arN.join(',')}`) : -1);   // （第 9 块之一（续）：同样的装甲减少共用一份表）
  // 熟练度（我方、带攻击机的舰）：calcCarrierProfBonuses 只取决于哪些格还有飞机 -> 按在机格位图做表
  // （第 4 块：只带大艇的水母用飞机反潜时也有熟练度命中，所以大艇也算）
  let profOff = -1;
  if (!isEnemy && planeSlots.some((p) => p.attack || p.e.type2 === PT.FLYING_BOAT)) {
    const vals = [];
    for (let m = 0; m < (1 << planeSlots.length); m++) {
      const probe = { ...ship, planes: ship.planes.map(() => 0) };
      planeSlots.forEach((p, k) => { if ((m >> k) & 1) probe.planes[p.i] = p.max; });
      const base = C.calcCarrierProfBonuses(probe, null);
      vals.push(intOf(base.profAcc, '熟练度命中'), intOf(base.profCritRate, '熟练度暴击率'), cdm6(base.profCritDmgMult));
      for (const t of CVCI_TYPES) { const r = C.calcCarrierProfBonuses(probe, t); if (r.profAcc !== base.profAcc) throw new Error('熟练度命中不该随 CI 种类变'); vals.push(intOf(r.profCritRate, '熟练度暴击率'), cdm6(r.profCritDmgMult)); }
    }
    profOff = ctx.pool.put(vals, null);
  }
  o(K.S_PROF_OFF, profOff);
  // ---- 第 5 块：陆上型 / PT / 空袭的特殊补正 ----
  if (isEnemy) {
    o(K.S_INST, isInst ? ctx.instClass(ship) : 0);
    if (isPt) for (let f = 1; f <= 5; f++) o(K.S_PT_EVA + f - 1, C.getPtEvasion(ship, f));
    // 开幕空袭的特殊补正（resolveStrikes）：集积地（installType 'depot'）与 AIRSTRIKE_SPECIAL_MOD 里的目标，各两档、各 50%
    const sp = C.isAbyssal(ship) ? I.AIRSTRIKE_SPECIAL_MOD[ship.masterId] : null;
    if (sp) { o(K.S_AIRSP, sp[0]); o(K.S_AIRSP + 1, sp[1]); }
    if (ship.installType === 'depot') { o(K.S_AIRDEP, CT.DEPOT_POSTCAP.airstrike[0]); o(K.S_AIRDEP + 1, CT.DEPOT_POSTCAP.airstrike[1]); }
    if ((sp || ship.installType === 'depot') && ctx.stat) ctx.stat.airRaw = true;
    // 第 9 块之一（续）：图里出现的这些补正值（我方的 raw 表按它们做精确的取整核对，见 airRawExact）；内核对同一个目标两种补正会连乘，引擎的目标没有两种都带的
    if (sp && ship.installType === 'depot') throw unsupported(`${ship.name}: 集积地又带空袭的特殊补正（内核会连乘两次，没有核对过）`);
    if (ctx.stat) { ctx.stat.airMults = ctx.stat.airMults || new Set(); for (const v of (sp || (ship.installType === 'depot' ? CT.DEPOT_POSTCAP.airstrike : []))) ctx.stat.airMults.add(v); }
    if (isPt && ctx.stat) ctx.stat.hasPt = true;   // （第 9 块之一：图里有 PT——我方的 PT 命中项表只在这时做）
  } else {
    // 打 PT 的补正（calcPtHitTerm / calcPtPower 里的装备补正、舰种补正）；核对一下「内核的写法」与引擎的 calcPtHitTerm 相同
    const ptEq = C.calcPtAccEquipMod(ship), ptSt = I.getPtShipTypeAccMod(ship);
    for (const acc of [37, 90, 141.5]) for (const kind of ['shell', 'night']) {
      const base = Math.floor(acc * 0.42 + 24);
      const mine = Math.floor(kind === 'night' ? base * ptEq * ptSt * 0.7 : base * ptEq * ptSt);
      if (mine !== C.calcPtHitTerm(acc, ship, kind) || base !== C.calcPtHitTerm(acc, ship, 'torp')) throw new Error(`${who}: 编译层的 PT 命中项与引擎不一致`);
    }
    // 第 9 块之一：PT 命中项的表 [昼 / 夜][base] = floor(base × 装备补正 × 舰种补正 (× 0.7))，精确值（BigInt）；图里没有 PT 时不做（-1）
    o(K.S_PT_ACCEQ, ctx.hasPt ? ctx.pool.put(ptAccTable(ptEq, ptSt, (ship.equips || []).filter(Boolean).length + (ship.exEquip ? 1 : 0), who), `ptacc|${ptEq}|${ptSt}`) : -1); o(K.S_PT_ACCST, ptSt); o(K.S_PT_DMGEQ, C.calcPtDmgEquipMod(ship));   // （第 9 块之一（续）：PT 命中项表按（装备补正，舰种补正）共用）
    for (const X of [0, 57, 131.25]) {
      const base = 0.3 * X + Math.sqrt(X) + 10;
      if (C.calcPtPower(X, ship, 'torp') !== base || C.calcPtPower(X, ship, 'shell') !== base * C.calcPtDmgEquipMod(ship) || C.calcPtPower(X, ship, 'night') !== base * C.calcPtDmgEquipMod(ship) * 0.6) throw new Error(`${who}: 编译层的 PT 伤害公式与引擎不一致`);
    }
    o(K.S_AMAGIRI, ship._amagiriAcc || 0);   // （compileBatch 先对整支舰队调过引擎的 markAmagiriPt）
    // 对陆表：这张图里每种陆上型一条
    const ai = antiInstallTable(E, ship, planeSlots, ctx.instTargets || [], { dayAcc: null, mainCnt, secCnt, torpCnt, isCvStyle, fitDay, ap, cfShell: CFB.pow.shellAlly }, who);
    o(K.S_AI_OFF, ai ? ctx.pool.put(ai, null) : -1);
  }
  // 第 9 块之一（续）：内核的整数式要的「这个量是不是两位以内的小数」由这里判定（编译层是双精度、知道这些量的来历），放进 S_X2 的位；
  // 原来内核里的 k_is2 用单精度的容差猜，x ≥ 256 时把两位小数判成「不是」（x × 100 的单精度误差超过容差 0.001），退回浮点式
  {
    const g = (k) => out[off + k];
    let x2 = x2sw | x2nz;
    if (is2v(g(K.S_DAY_BASE))) x2 |= K.X2_DAY; if (is2v(g(K.S_CF_DAYBASE))) x2 |= K.X2_CFDAY;
    if (is2v(g(K.S_DAY_FIT))) x2 |= K.X2_DAYFIT; if (is2v(g(K.S_DAY_FITACC))) x2 |= K.X2_DAYFITACC;
    if (is2v(g(K.S_TORP_BASE))) x2 |= K.X2_TORP; if (is2v(g(K.S_CF_TORPBASE))) x2 |= K.X2_CFTORP;
    if (is2v(g(K.S_NIGHT_BASE))) x2 |= K.X2_NIGHT; if (is2v(g(K.S_NIGHT_FIT))) x2 |= K.X2_NFIT;
    if (is2v(g(K.S_NGEN_MULT))) x2 |= K.X2_NGEN;
    for (let k = 0; k < 4; k++) if (is2v(g(K.S_NDD + k * 4 + 1))) x2 |= K.X2_NDD << k;
    o(K.S_X2, x2);
  }
  return { planeSlots, fleetAA: aa.fleetAAContrib, ncv, isCv };
}

// 对陆表（第 5 块）：这艘我方舰对图里每一种陆上型（targets[k] = 该种类的一艘敌舰）的
//   昼战基本攻击力（已含对陆补正）× 3（在机的舰爆格数 0 / 1 / 2 以上：硬目标的补正表里有一列按它算）、集积地的上限后补正、
//   夜战基本攻击力 × 3 × 4（在机的舰爆格数 × 夜间触接的四档）、对它的通用夜战特殊攻击（雷装当作没有）、驱逐专用 CI 是否判定。
// 对陆补正那一长串按装备 / 按陆上型种类分支的规则不重写：直接调引擎的 applyAntiInstallPreCap / calcDepotPostCapMult / calcNightImprovFp；
// 编译层只照 doDayShellAttack / runNightBattle 把「基本攻击力」的那一行式子写一遍，然后让引擎对这种陆上型真的打一次来核对昼战的结果
// （几种交战形态倍率各打一次，伤害逐个相同才算过；对不上就报错）。
function antiInstallTable(E, ship, planeSlots, targets, x, who) {
  if (!targets.length) return null;
  const { combat: C, constants: CT } = E; const { ETYPE, FORMATIONS } = CT; const I = C.__kc;
  const eqs = ship.equips || [];
  const withMask = (m) => { const p = { ...ship, hp: ship.maxHp, cond: 49, ammoPct: 100, fuelPct: 100, slotPos: 1, isFlagship: false, planes: ship.planes.map(() => 0) }; planeSlots.forEach((q, k) => { if ((m >> k) & 1) p.planes[q.i] = q.max; }); return p; };
  const nMask = 1 << planeSlots.length, full = nMask - 1;
  const dbBits = planeSlots.map((q, k) => (q.e.type2 === ETYPE.DIVE_BOMBER ? 1 << k : 0)).reduce((a, b) => a | b, 0);
  const pop = (v) => { let n = 0; for (; v; v &= v - 1) n++; return n; };
  // 昼战的基本攻击力（doDayShellAttack 的 basePower，目标是陆上型）
  // （第 7 块：cfShell = 敌联合舰队的战斗里加在对陆补正之前的 Mod_CF；平常 0）
  const dayBase = (probe, tgt, cfShell = 0) => {
    if (!x.isCvStyle) return C.applyAntiInstallPreCap(probe.baseFp + probe.eqFp + C.calcShellingImprovFp(probe) + 5 + cfShell, probe, tgt, false);
    // 空母式：舰攻的改修不算、雷装当 0，只有对地舰爆（以及舰攻 / 舰侦、速吸改的水爆）的爆装算
    let improvCV = 0;
    for (const e of eqs) { if (!e || !(e.lv > 0)) continue; if ((e.type2 === ETYPE.DIVE_BOMBER || e.type2 === ETYPE.JET_FIGHTER_BOMBER) && !CT.FIGHTER_BOMBER_IDS.has(e.id)) improvCV += 0.2 * e.lv; }
    improvCV += C.calcShellingImprovFp(probe);
    let aiBomb = 0, hasAiDb = false;
    const spbCounts = probe.masterId === 352 && I.isAoCarrierStyle(probe);
    for (const e of eqs) {
      if (e.type2 === ETYPE.DIVE_BOMBER && CT.ANTI_INSTALL_DB_IDS.has(e.id)) { aiBomb += (e.bomb || 0); hasAiDb = true; }
      else if (e.type2 === ETYPE.TORP_BOMBER || e.type2 === ETYPE.CARRIER_RECON || e.type2 === ETYPE.CARRIER_RECON_2 || (spbCounts && e.type2 === ETYPE.SEAPLANE_BOMBER)) aiBomb += (e.bomb || 0);
    }
    if (hasAiDb && probe.bonusBomb) aiBomb += probe.bonusBomb;
    const aiSurfaceBase = C.applyAntiInstallPreCap(probe.baseFp + probe.eqFp + improvCV + 5 + cfShell, probe, tgt, false);
    return Math.floor((aiSurfaceBase + Math.floor(aiBomb * 1.3) + 15) * 1.5) + 25;
  };
  const out = [];
  quiet(() => {
    for (const tgt of targets) {
      // 按在机格位图逐个算，确认只取决于「在机的舰爆格数（封顶 2）」
      const byCnt = [null, null, null], byCntCF = [null, null, null];
      for (let m = 0; m < nMask; m++) {
        const k = Math.min(2, pop(m & dbBits)), v = dayBase(withMask(m), tgt), vc = dayBase(withMask(m), tgt, x.cfShell || 0);
        if (byCntCF[k] == null) byCntCF[k] = vc; else if (byCntCF[k] !== vc) throw unsupported(who + ': 对陆的基本攻击力（对敌联合舰队）不只取决于在机的舰爆格数');
        if (byCnt[k] == null) byCnt[k] = v; else if (byCnt[k] !== v) throw unsupported(`${who}: 对陆的基本攻击力不只取决于在机的舰爆格数`);
      }
      for (let k = 0; k < 3; k++) if (byCnt[k] == null) { byCnt[k] = byCnt[k - 1] != null ? byCnt[k - 1] : byCnt[0]; byCntCF[k] = byCntCF[k - 1] != null ? byCntCF[k - 1] : byCntCF[0]; }
      const post = tgt.installType === 'depot' ? C.calcDepotPostCapMult(ship) : 1;
      const postQ = tgt.installType === 'depot' ? depotExact(E, ship, who) : [1n, 1n];   // （第 9 块之一（续）：精确值 N / D）
      // 让引擎真的打一次（满机、无伤）：floor(floor(上限(基本攻击力 × 阵型 × 交战形态) + 口径适重) × 徹甲弹倍率 × 上限后补正 - 0.7)
      const probe = withMask(full);
      const canHit = !(C.isSub(ship) && !I.hasAmpTank(ship)) && !(x.isCvStyle && (!I.canCarrierShell(probe) || !C.canCarrierAttackInstallation(probe))) && (x.isCvStyle || C.isSub(ship) || (ship.range || 0) > 0);
      const heavy = C.AP_HEAVY_TARGET_STYPES.has(tgt.stype);
      for (const eng of [1.0, 0.6, 0.25, 0.1]) {
        const shot = (u) => {
          const t = { ...tgt, hp: 9999, maxHp: 9999, armor: 1, slotPos: 0, isFlagship: false, planes: (tgt.planes || []).slice() }; let got = null;
          withRandom(() => u, () => I.doDayShellAttack({ ...probe, planes: probe.planes.slice() }, [t], [probe], FORMATIONS[1], FORMATIONS[1], eng, 3, (ev) => { if (ev.type === 'attack') got = ev; }));
          return got;
        };
        let ev = shot(0.5);
        if (!canHit) { if (ev) throw new Error(`${who}: 预期不能打陆上型，引擎却打了`); continue; }
        if (!ev) throw new Error(`${who}: 对陆探测没有得到攻击事件（${tgt.name}）`);
        if (!ev.hit || ev.crit) { ev = shot((ev.critRatePct + ev.hitRatePct) / 200); if (!ev || !ev.hit || ev.crit) throw new Error(`${who}: 对陆探测无法得到非暴击的命中`); }
        const fp = Math.floor(C.applyCap(byCnt[Math.min(2, pop(full & dbBits))] * FORMATIONS[1].shell * eng * 1.0 + x.fitDay.fpBonus, CT.CAPS.DAY_SHELL));
        let fin = fp * 1.0 * (heavy ? x.ap.pow : 1.0);
        if (post !== 1) fin *= post;
        if (heavy) fin = Math.floor(fin);
        const want = Math.floor((fin - 0.7) * 1.0);
        if (want <= 0) continue;   // （攻击力太小、只剩擦伤：这一档核对不了）
        if (ev.rawDamage !== want) throw new Error(`${who}: 编译层的对陆攻击力与引擎不一致（${tgt.name}，交战形态倍率 ${eng}：引擎的伤害 ${ev.rawDamage}，编译层 ${want}）`);
      }
      // 夜战的基本攻击力（runNightBattle 的 calcRawNightBase）：对陆补正（夜战）之后，雷装只对北端上陸姫加
      const torpImmune = tgt.installType !== 'northern';
      const improvN = C.calcNightImprovFp(ship, true);
      // （硬目标的补正表里按「在机的舰爆格数」算的那一列夜战也有：带舰爆又能在夜战行动的只有空母式炮击的补给舰，照样按格数做表）
      const nightAt = (m) => [0, 5, 7, 9].map((nr) => { const pre = C.applyAntiInstallPreCap(ship.baseFp + ship.eqFp + improvN + nr, withMask(m), tgt, true); return torpImmune ? pre : pre + ship.baseTorp + ship.eqTorp; });
      const nightBy = [null, null, null];
      for (let m = 0; m < nMask; m++) {
        const k = Math.min(2, pop(m & dbBits)), v = nightAt(m);
        if (nightBy[k] == null) nightBy[k] = v; else if (nightBy[k].some((y, q) => y !== v[q])) throw unsupported(`${who}: 夜战对陆的基本攻击力不只取决于在机的舰爆格数`);
      }
      for (let k = 0; k < 3; k++) if (nightBy[k] == null) nightBy[k] = nightBy[k - 1] != null ? nightBy[k - 1] : nightBy[0];
      const night = [...nightBy[0], ...nightBy[1], ...nightBy[2]];
      const gen = C.NIGHT_GENERIC_ATTACKS[C.classifyNightAttack(x.mainCnt, x.secCnt, torpImmune ? 0 : x.torpCnt)];
      out.push(byCnt[0], byCnt[1], byCnt[2], post, ...night,
        gen && gen.coeff ? gen.coeff : 0, gen && !gen.coeff ? gen.rate : 0, gen ? gen.hits : 1, gen ? gen.mult : 1, gen ? gen.acc : 1,
        x.mainCnt >= 1 ? 1 : 0, byCntCF[0], byCntCF[1], byCntCF[2], ...split21(postQ[0]), ...split21(postQ[1]),
        byCnt.reduce((m, v, q) => m | (is2v(v) ? 1 << q : 0), 0) | byCntCF.reduce((m, v, q) => m | (is2v(v) ? 8 << q : 0), 0) | night.reduce((m, v, q) => m | (is2v(v) ? 64 << q : 0), 0)
          | ((gen ? is2v(gen.mult) : true) ? 1 << 18 : 0));   // AI_X2（第 9 块之一（续）：逐项的两位小数位）
    }
  });
  if (out.length !== targets.length * K.AI_N) throw new Error('对陆表的长度不对');
  return out;
}

// 夜袭 CI（rollCarrierNightCI）的判定序列：给定在机的夜间机格数，依次让前 k 项失败、第 k + 1 项成功，二分出它的种别系数；
// 返回 [{ den, mult }]（按判定顺序）
function probeNightCvci(C, counts) {
  const call = (seq, score) => { let n = 0; const r = withRandom(() => (n < seq.length ? seq[n++] : (n++, 0.999999999)), () => C.rollCarrierNightCI(counts, score)); return { r, n }; };
  const out = [];
  for (let k = 0; k < 12; k++) {
    const fail = new Array(k).fill(0.999999999);
    const first = call([...fail, 0], 1);
    if (first.n <= k) break;                                  // 没有第 k + 1 项
    if (!(first.r > 1)) throw new Error('夜袭 CI 的探测结果与预期不符');
    let lo = 0, hi = 1;
    for (let i = 0; i < 50; i++) { const mid = (lo + hi) / 2; const res = call([...fail, mid], 100); if (res.r === first.r && res.n === k + 1) lo = mid; else hi = mid; }
    const den = Number((100 / ((lo + hi) / 2)).toFixed(6));
    if (!(den > 100.5)) throw unsupported(`夜袭 CI 的种别系数 ${den} 不大于 100，探测不出来`);
    out.push({ den, mult: first.r });
  }
  return out;
}
// 夜袭 CI 里出现的（种别系数，倍率）对：对各种夜间机格数的组合探测一遍，按出现的先后编号。与配装无关（地图参数块的 M_NCVCI）
let nightCvciCache = null;
function nightCvciPairs(C) {
  if (nightCvciCache) return nightCvciCache;
  const pairs = [];
  for (let NF = 0; NF <= 3; NF++) for (let NTB = 0; NTB <= 2; NTB++) for (let NDB = 0; NDB <= 2; NDB++) for (let PHOTO = 0; PHOTO <= 2; PHOTO++) for (let OTHER = 0; OTHER <= 3; OTHER++) {
    for (const x of probeNightCvci(C, { NF, NTB, NDB, PHOTO, OTHER })) if (!pairs.some((p) => p.den === x.den && p.mult === x.mult)) pairs.push(x);
  }
  if (pairs.length > 7) throw unsupported(`夜袭 CI 的（种别系数，倍率）有 ${pairs.length} 种 > 7`);
  return (nightCvciCache = pairs);
}
// 让引擎真的打一次 Swordfish 夜战（夜战点、单舰对一艘装甲 1 的靶舰 / 陆上型，单纵对单纵）：返回 { power 上限后取整的攻击力, special 这次是不是 CI / 连击 }；
// 得不到非暴击的命中时返回 null
function probeSwordNight(E, probe, tgt) {
  const { combat: C, constants: CT } = E;
  const shot = (u) => {
    // （第 8 块下之二：演习的对手也放在我方的位置问：Swordfish 夜战的攻击力与阵营无关）
    const a = { ...probe, isEnemy: false, isPlayerShip: false, hp: probe.maxHp, cond: 49, ammoPct: 100, fuelPct: 100, slotPos: 0, isFlagship: true, planes: probe.planes.slice(), equips: probe.equips.map((e) => ({ ...e })) };
    const t = tgt ? { ...tgt, hp: 9999, maxHp: 9999, armor: 1, planes: (tgt.planes || []).slice(), equips: [] } : probeTarget(E, CT.STYPE.DD, 1);
    let got = null;
    quiet(() => withRandom(() => u, () => C.simulateBattle([a], [t], { allyFormation: 1, enemyFormation: 1, isNightStart: true, onEvent: (ev) => { if (ev.type === 'attack' && ev.phase === 'night' && ev.attacker === a && !got) got = ev; } })));
    return got;
  };
  let ev = shot(0.9999);
  if (!ev) return null;
  if (!ev.hit || ev.crit) { if (!(ev.critRatePct < ev.hitRatePct)) return null; ev = shot((ev.critRatePct + ev.hitRatePct) / 200); }
  if (!ev || !ev.hit || ev.crit) return null;
  return { power: ev.rawDamage + 1, special: !!ev.isSpecial };   // 靶舰装甲 1：伤害 = floor(攻击力 - 0.7) = 攻击力 - 1
}

// 探测引擎时不让对拍 / 统计钩子看到这些「假」战斗
function quiet(body) {
  const e = globalThis.__kcEvt, d = globalThis.__kcDmg, c = globalThis.__kcCnt, p = globalThis.__kcCfPhase, u = globalThis.__kcSu;
  globalThis.__kcEvt = null; globalThis.__kcDmg = null; globalThis.__kcCnt = null; globalThis.__kcCfPhase = null; globalThis.__kcSu = null;
  try { return body(); } finally { globalThis.__kcEvt = e; globalThis.__kcDmg = d; globalThis.__kcCnt = c; globalThis.__kcCfPhase = p; globalThis.__kcSu = u; }
}
// 探测用的靶舰（深海一侧：没有士气 / 燃料补正）
function probeTarget(E, stype, armor) {
  return E.combat.cloneShipForSortie({ name: '(probe)', stype, lv: 1, luck: 1, maxHp: 9999, hp: 9999, armor, baseEva: 0, baseAsw: 0, equips: [] }, true);
}
// 这艘舰能不能打开幕雷击：让它对一艘靶舰跑一次引擎的开幕雷击阶段，看有没有出手（甲标的、Lv 10 以上的我方潜艇、
// 深海的 canOpTorp 标志 / elite 以上的潜艇——规则全在 runTorpedoPhase 里，这里不重写）
function probeOpeningTorp(E, ship) {
  const { combat: C, constants: CT } = E;
  const atk = { ...ship, hp: ship.maxHp, planes: (ship.planes || []).slice() };
  const tgt = probeTarget(E, CT.STYPE.DD, 10);
  let fired = false;
  quiet(() => withRandom(() => 0.5, () => C.runTorpedoPhase([atk], [tgt], CT.FORMATIONS[1], CT.FORMATIONS[1], 1.0, true, (ev) => { if (ev.type === 'attack' && ev.attacker === atk) fired = true; }, false)));
  return fired;
}
// 潜艇的夜战专用 CI：null = 没有；否则 { den 种别系数, hits, mult, accMult }
function probeSubNightCI(C, ship) {
  const call = (u, ciScore) => withRandom(() => u, () => C.rollSubNightSpecialCI(ship, ciScore));
  const first = call(0, 1);
  if (!first) return null;
  if (!(first.hits > 1 || first.mult > 1)) throw new Error('潜艇专用 CI 的探测结果与预期不符');
  let lo = 0, hi = 1;
  for (let i = 0; i < 50; i++) { const mid = (lo + hi) / 2; const r = call(mid, 100); if (r && r.type === first.type) lo = mid; else hi = mid; }
  return { den: Number((100 / ((lo + hi) / 2)).toFixed(6)), hits: first.hits, mult: first.mult, accMult: first.accMult };
}
// 反潜（doASWAttack / canAttackSub / canAttackSubAtNight / canOASW）。能不能打、能不能先制：直接问引擎（按「哪些飞机格还有飞机」逐个问）。
// 攻击力：引擎写在 doASWAttack 里，没有单独的函数，所以这里照它的顺序把只取决于装备的几项重算一遍（命中项、协同倍率、装甲减少量、
// 2√素对潜 + 1.5 × 装备对潜 + 改修），然后让引擎真的打一次靶舰来核对——种别常数（飞机 8 / 爆雷 13，引擎里是一长串按舰判断的规则）
// 就是从这次核对里读出来的：两个候选值里与引擎的攻击力相符的那个；都不相符就报错（说明引擎改了这段公式）。
// 返回 { rows: [位图] × AW_N（null = 任何时候都不能反潜）, syn, acc, ar }
const aswEnemyCache = new Map();   // 敌舰按 masterId 只算一次（同一种敌舰的参数完全相同）
// ---- 第 9 块之一：整数式的编译层一侧 ----
const intOf = (v, what) => { if (!Number.isInteger(v)) throw unsupported(`${what} ${v} 不是整数（内核按整数算）`); return v; };
// 熟练度的暴击伤害倍率 × K_CDM（600000）：非 CI 是 round(…, 4 位小数)、战爆 CI 是 1 + 0.106 × 平均 / 10 + 0.15 × C / 10（平均的分母 1~6）——都是整数
const cdm6 = (v) => { const x = v * K.K_CDM, r = Math.round(x); if (Math.abs(x - r) > 1e-6) throw unsupported(`熟练度的暴击伤害倍率 ${v} × ${K.K_CDM} 不是整数`); return r; };
// 第 9 块之一（续）：v 是不是两位以内的小数（双精度：v × 100 离整数 1e-7 以内；编译层的量都 < 10^5，双精度误差远小于它）——内核按 S_X2 / AI_X2 / TP_X2 的位选整数式
// 第 9 块之二（9b）：另加大小限制 |v| < 32768——内核的 k_r100s（floor(x × 100 + 0.5)，单精度）只在 |x| < 65536 时取对（v = 65536.02 起错），超出的退回浮点式（留一倍余量）
const is2v = (v) => Number.isFinite(v) && Math.abs(v) < 32768 && Math.abs(v * 100 - Math.round(v * 100)) <= 1e-7;
// 一位小数的系数（内核按 × 10 的整数用：被反潜攻击时的后置倍率、陆攻补正；第 9 块之一（续））
const dec1 = (v, what) => { const x = v * 10; if (!(v >= 0) || Math.abs(x - Math.round(x)) > 1e-9) throw unsupported(`${what} ${v} 不是一位小数（内核按 × 10 的整数算）`); return v; };
// 两位小数的系数（内核 k_r100 × 100 当整数用）
const dec2 = (v, what) => { const x = v * 100; if (!(v >= 0) || Math.abs(x - Math.round(x)) > 1e-9) throw unsupported(`${what} ${v} 不是两位小数（内核按 × 100 的整数算）`); return v; };
// 带装甲减少的反潜攻击的表：ar = k + Σ √n_i（n_i 整数）。[round(ar × 1000), ceil(10 ar), 然后 m = 0~50 的 floor(700000 × ar × m) 拆成 ÷ 2^20 / 余数两段]。
// 用 BigInt 算精确的取整：每个 √(n_i c²) 取 30 位小数的下界，和的上下界取整相同就是答案（全是完全平方数时是精确值）；对不上就拒绝（不会发生：只有和正好落在整数上时才可能，而那要全是完全平方数）
function arTable(k, ns, ar, who) {
  const B = 10n ** 30n;
  const isqrt = (n) => { if (n < 2n) return n; let x = 1n << BigInt((n.toString(2).length >> 1) + 1); for (;;) { const y = (x + n / x) >> 1n; if (y >= x) break; x = y; } while (x * x > n) x--; while ((x + 1n) * (x + 1n) <= n) x++; return x; };
  const allSq = ns.every((n) => { const r = isqrt(BigInt(n)); return r * r === BigInt(n); });
  const floorC = (c) => {   // floor(c × ar)，c 是正整数
    const C = BigInt(c); let lo = 0n;
    for (const n of ns) lo += isqrt(BigInt(n) * C * C * B * B);
    const f0 = lo / B, f1 = (lo + BigInt(ns.length)) / B;
    if (f0 !== f1 && !allSq) throw unsupported(`${who}: 装甲减少 ${ar} × ${c} 的取整定不下来`);
    return Number(C * BigInt(k) + f0);
  };
  const f10 = floorC(10), exact10 = allSq;
  const out = [Math.round(ar * 1000), exact10 ? f10 : f10 + 1];
  for (let m = 0; m <= 50; m++) { const w = m === 0 ? 0 : floorC(700000 * m); out.push(Math.floor(w / 1048576), w % 1048576); }
  if (Math.abs(out[1] - Math.ceil(10 * ar - 1e-9)) > 1) throw new Error(`${who}: 装甲减少的表与双精度值对不上`);
  return out;
}
// 第 9 块之一（续）：集积地的上限后补正 m（combat.js calcDepotPostCapMult）的精确有理数 [N, D]（BigInt，约分后）。照引擎的写法逐项重写一遍：
// 两位小数的常数（DEPOT_POSTCAP）× (1 + 大発★平均 / 50 + 内火艇★平均 / 50)^n × (1 + 特二式★平均 / 30)；算完与引擎的双精度值核对（相对差 1e-12 以内），对不上就报错
// （说明引擎改了这段规则，要同步改这里）。内核按 21 位三段存，要求 N、D < 2^62（全部 ≤ 6 格的组合里最大是 58 位，见 out\block9a2_logs\depot_bits.log）
function depotExact(E, ship, who) {
  const { combat: C, constants: CT } = E; const T = CT.DEPOT_POSTCAP;
  const gcd = (a, b) => { while (b) { const t = a % b; a = b; b = t; } return a; };
  const R = (n, d) => { const g = gcd(n, d); return [n / g, d / g]; };
  let m = [1n, 1n];
  const mul = (f) => { const x = Math.round(f * 100); if (Math.abs(x - f * 100) > 1e-9) throw unsupported(`${who}: 集积地的上限后补正的常数 ${f} 不是两位小数`); m = R(m[0] * BigInt(x), m[1] * 100n); };
  const mulQ = (n, d) => { m = R(m[0] * n, m[1] * d); };
  let wg = 0, rocket = 0, mortar = 0, ca = 0, cb = 0, cc1 = 0, cc1s = 0, cc2 = 0, cc3 = 0, cd = 0, ce = 0;
  let kami = 0, kamiLv = 0, katsuKai = 0, forces = 0, dlcN = 0, dlcLv = 0, katsuN = 0, katsuLv = 0, grpA = false, grpB = false;
  for (const e of (ship.equips || [])) {
    if (!e) continue; const id = e.id, lv = e.lv || 0;
    if (id === CT.WG42_ID) wg++; else if (id === CT.TYPE4_ROCKET_ID || id === CT.TYPE4_ROCKET_CONC_ID) rocket++; else if (id === CT.MORTAR_ID || id === CT.MORTAR_CONC_ID) mortar++;
    const isLC = e.type2 === CT.ETYPE.LANDING_CRAFT, isKatsu = id === CT.KATSU_TANK_ID || id === CT.KATSU_TANK_KAI_ID, isForce = e.type2 === T.landingForceType2;
    if (isLC || isKatsu || isForce) ca++;
    if (isLC) { dlcN++; dlcLv += lv; }
    if (isKatsu) { katsuN++; katsuLv += lv; }
    if (isForce) forces++;
    if (T.cbIds.has(id)) cb++; if (T.cc1Ids.has(id)) cc1++; if (T.cc1Ids.has(id) || T.cc1StarExtraIds.has(id)) cc1s++;
    if (T.cc2Ids.has(id)) cc2++; if (T.cc3Ids.has(id)) cc3++; if (T.cdIds.has(id)) cd++; if (T.ceIds.has(id)) ce++;
    if (id === T.cfId) { kami++; kamiLv += lv; } if (id === T.cfStarKaiId) katsuKai++;
    if (T.groupAIds.has(id)) grpA = true; if (T.groupBIds.has(id)) grpB = true;
  }
  const pair = (cnt, f) => { if (cnt >= 1) mul(f[0]); if (cnt >= 2) mul(f[1]); };
  pair(wg, T.wg); pair(rocket, T.rocket); pair(mortar, T.mortar);
  if (ca >= 1) mul(T.ca); if (cb >= 1) mul(T.cb); if (cc1 >= 1) mul(T.cc1); if (cc1s >= 2) mul(T.cc1Star);
  pair(cc2, T.cc2); pair(cc3, T.cc3);
  if (cd >= 1) mul(T.cd); if (ce >= 1) mul(T.ce); if (ce >= 2 || katsuN >= 2) mul(T.ceStar);
  if (kami >= 1) mul(T.cf); if (kami + 2 * katsuKai >= 2) mul(T.cfStar);
  for (let k = 0; k < Math.min(forces, T.forces.length); k++) mul(T.forces[k]);
  if (dlcN + katsuN > 0) {
    const n = 1 + (grpA ? 1 : 0) + (grpB ? 1 : 0);
    let s = [1n, 1n];   // 1 + (dlcLv / dlcN) / 50 + (katsuLv / katsuN) / 50
    if (dlcN) s = R(s[0] * 50n * BigInt(dlcN) + BigInt(dlcLv) * s[1], s[1] * 50n * BigInt(dlcN));
    if (katsuN) s = R(s[0] * 50n * BigInt(katsuN) + BigInt(katsuLv) * s[1], s[1] * 50n * BigInt(katsuN));
    for (let i = 0; i < n; i++) mulQ(s[0], s[1]);
  }
  if (kami >= 1) mulQ(30n * BigInt(kami) + BigInt(kamiLv), 30n * BigInt(kami));
  const js = C.calcDepotPostCapMult(ship), v = Number(m[0]) / Number(m[1]);
  if (!(Math.abs(v - js) <= 1e-12 * js)) throw new Error(`${who}: 编译层的集积地上限后补正 ${m[0]}/${m[1]} 与引擎的 ${js} 不一致`);
  if (m[0] >= (1n << 62n) || m[1] >= (1n << 62n)) throw unsupported(`${who}: 集积地的上限后补正的分子 / 分母超过 2^62（${m[0]} / ${m[1]}）`);
  return m;
}
// 第 9 块之一（续）：开幕空袭打带特殊补正的目标（集积地 × 1.5 / 2.4、空母棲姫 × 1.4 / 2.2、砲台小鬼 × 1.1 / 1.7）：内核算 floor(raw × c)，raw 是没有取整的上限后攻击力
// raw = 上限(机种倍率 × (s5 / 5 × √n + B))（s5 = 爆装 / 雷装 × 5，机种倍率 tm：'tb15' 3/2、'tb08' 4/5、'one' 1、'jet' 1/√2；上限 170 之后开方）——一般是无理数，
// 内核的单 / 双精度乘法在离整数很近时会取错（例：舰攻 1.5 倍、雷装 10.4、69 架，× 2.4 的精确值 400.99…，单精度得 401；网格见 out\block9a2_logs\air_depot_grid.log）。
// 这里用 BigInt 区间算出每个 c 的精确的 floor(raw × c)，然后给表里存一个数：内核的单精度 fround(fround(r) × fround(c)) 与双精度 r × c 取整后对每个 c 都等于精确值
// （先试 raw 本身，不行就在它附近逐个试单精度数）。这样不用改内核、各设备逐位相同，结果是精确值。找不到就拒绝（网格上没有遇到）
const AIR_SC = 1n << 200n;
function bigIsqrt(n) { if (n < 2n) return n; let x = 1n << BigInt((n.toString(2).length >> 1) + 1); for (;;) { const y = (x + n / x) >> 1n; if (y >= x) break; x = y; } while (x * x > n) x--; while ((x + 1n) * (x + 1n) <= n) x++; return x; }
function airFloorExact(s5, n, tm, B, c, who) {
  const c100 = Math.round(c * 100); if (Math.abs(c100 - c * 100) > 1e-9) throw unsupported(`${who}: 空袭的特殊补正 ${c} 不是两位小数`);
  const fd = (a, b) => (a >= 0n ? a / b : -((-a + b - 1n) / b));
  const sq = (lo, hi) => [bigIsqrt(lo * AIR_SC), bigIsqrt(hi * AIR_SC) + 1n];   // √ 的区间（× AIR_SC）
  const sn = sq(BigInt(n) * AIR_SC, BigInt(n) * AIR_SC), Bs = BigInt(B) * AIR_SC;
  const a = [fd(BigInt(s5) * sn[0], 5n) + Bs, fd(BigInt(s5) * sn[1], 5n) + 1n + Bs];
  let x;
  if (tm === 'tb15') x = [fd(a[0] * 3n, 2n), fd(a[1] * 3n, 2n) + 1n];
  else if (tm === 'tb08') x = [fd(a[0] * 4n, 5n), fd(a[1] * 4n, 5n) + 1n];
  else if (tm === 'one') x = a;
  else { const h = sq(AIR_SC / 2n, AIR_SC / 2n); x = [fd(a[0] * h[0], AIR_SC), fd(a[1] * h[1], AIR_SC) + 1n]; }
  const cap = 170n * AIR_SC; let v = null;
  if (x[1] <= cap) v = x; else if (x[0] > cap) { const r = sq(x[0] - cap, x[1] - cap); v = [cap + r[0], cap + r[1]]; }
  if (v) { const lo = fd(v[0] * BigInt(c100), 100n * AIR_SC), hi = fd(v[1] * BigInt(c100), 100n * AIR_SC); if (lo === hi) return Number(lo); }
  // 区间定不下来：只可能是 raw × c 是有理数（√n 是整数、机种倍率是有理数）——直接用有理数算
  const r = bigIsqrt(BigInt(n)); if (r * r !== BigInt(n) || tm === 'jet') throw unsupported(`${who}: 空袭 raw × ${c} 的取整定不下来（n = ${n}）`);
  const q = { tb15: [3n, 2n], tb08: [4n, 5n], one: [1n, 1n] }[tm];
  const X = (BigInt(s5) * r + 5n * BigInt(B)) * q[0], den = 5n * q[1];   // raw 上限前 = X / den
  if (X <= 170n * den) return Number((X * BigInt(c100)) / (den * 100n));
  const Y = X - 170n * den, t = bigIsqrt(Y * den); if (t * t !== Y * den) throw unsupported(`${who}: 空袭 raw × ${c} 的取整定不下来（上限之后）`);
  return Number(((170n * den + t) * BigInt(c100)) / (den * 100n));   // √(Y / den) = t / den
}
const f32Bits = new Float32Array(1), i32Bits = new Int32Array(f32Bits.buffer);
const airRawStats = { entries: 0, nudged: 0, bad32: 0, bad64: 0, examples: [] };   // （统计：核对过的表项数、改了存值的表项数）
function airRawExact(v, stat, n, tm, B, cs, who) {
  if (!cs.length) return v;
  airRawStats.entries++;
  const s5 = Math.round(stat * 5); if (Math.abs(s5 - stat * 5) > 1e-9) throw unsupported(`${who}: 空袭的装备值 ${stat} 不是 0.2 的倍数`);
  const want = cs.map((c) => airFloorExact(s5, n, tm, B, c, who));
  const ok = (r) => cs.every((c, k) => Math.floor(Math.fround(Math.fround(r) * Math.fround(c))) === want[k] && Math.floor(r * c) === want[k]);
  if (ok(v)) return v;
  if (!cs.every((c, k) => Math.floor(Math.fround(Math.fround(v) * Math.fround(c))) === want[k])) airRawStats.bad32++;
  if (!cs.every((c, k) => Math.floor(v * c) === want[k])) airRawStats.bad64++;
  f32Bits[0] = v; const b0 = i32Bits[0];
  for (let k = 1; k <= 64; k++) for (const d of [-k, k]) { i32Bits[0] = b0 + d; const r = f32Bits[0]; if (r > 0 && ok(r)) { airRawStats.nudged++; if (airRawStats.examples.length < 20) airRawStats.examples.push({ who, stat, n, tm, B, raw: v, stored: r, want: want.join('/'), cs: cs.join('/') }); return r; } }
  throw unsupported(`${who}: 空袭 raw 表找不到让单 / 双精度都取到精确值的数（raw ${v}，补正 ${cs.join(' / ')}）`);
}
// 21 位三段（低段在前）：内核 k_r63
const split21 = (x) => [Number(x & 0x1FFFFFn), Number((x >> 21n) & 0x1FFFFFn), Number(x >> 42n)];
// PT 命中项（第 9 块之一（续）：表换成倍率的精确有理数）：装备补正 M（calcPtAccEquipMod）是装备给的两位小数的连乘——每件装备至多一个因子
// （小口径 1.3 / 第 2 门 1.15、副炮 1.55、机枪 1.45 / 1.35、见张员 1.75、水爆 1.5、舰爆 / 噴式 1.38 / 1.2、武装大发 1.45、第 2 艘 / 内火艇 ×2 1.3），
// 所以因子个数 k ≤ 装备数（≤ 6），M × 100^k 必须是整数。核对：x = M × 100^k 离最近的整数不到 0.01（双精度下 x < 2^44，误差约 10^-3；
// 不是两位小数的因子会留下 ≥ 0.1 的小数部分）——原来的「超过 12 位小数」检查拿 round(M × 10^12) / 10^12 与 M 比，永远过，不起作用。
// 舰种补正 st 是两位小数（1 / 0.82 / 0.7）。返回 [昼 N, 昼 D, 夜 N, 夜 D] 各 21 位三段（约分后；夜 = × 0.7；内核 floor(base × N / D)，要求 N < 2^54）
function ptAccTable(M, st, nEq, who) {
  const k = Math.min(6, nEq), P = 100 ** k, x = M * P, p = Math.round(x);
  if (!(Math.abs(x - p) < 0.01)) throw unsupported(`${who}: PT 命中的装备补正 ${M} 不是 ${k} 个以内两位小数的连乘（× 100^${k} = ${x}）`);
  const S = Math.round(st * 100); if (Math.abs(S / 100 - st) > 1e-12) throw unsupported(`${who}: PT 命中的舰种补正 ${st} 不是两位小数`);
  const gcd = (u, v) => { while (v) { const t = u % v; u = v; v = t; } return u; };
  const red = (n, d) => { const g = gcd(n, d); return [n / g, d / g]; };
  const day = red(BigInt(p) * BigInt(S), BigInt(P) * 100n), night = red(BigInt(p) * BigInt(S) * 7n, BigInt(P) * 1000n);
  for (const [n, d] of [day, night]) if (n >= (1n << 54n) || d >= (1n << 62n)) throw unsupported(`${who}: PT 命中倍率的分子 / 分母太大（${n} / ${d}）`);
  if (Math.abs(Number(day[0]) / Number(day[1]) - M * st) > 1e-12 * M * st) throw new Error(`${who}: PT 命中倍率的有理数与双精度值对不上`);
  return [...split21(day[0]), ...split21(day[1]), ...split21(night[0]), ...split21(night[1])];
}
function aswTable(E, ship, planeSlots, who, force = false) {
  if (!ship.isEnemy || ship.isPlayerShip) return aswTable0(E, ship, planeSlots, who, force);   // （演习的对手：装备不固定，不按舰缓存）
  const key = ship.masterId + '|' + planeSlots.length;
  if (!aswEnemyCache.has(key)) aswEnemyCache.set(key, aswTable0(E, ship, planeSlots, who));
  return aswEnemyCache.get(key);
}
// force（第 6 块）：Gambier Bay Mk.II / 夜间反潜的护航空母能做夜间航空攻击时，不管 canAttackSubAtNight 怎么说都可能打潜艇
// （doNightAttack 的夜间航空攻击那一支）：每个位图都把基本攻击力算出来
function aswTable0(E, ship, planeSlots, who, force = false) {
  const { combat: C, constants: CT } = E; const { ETYPE, STYPE, FORMATIONS } = CT;
  const eqs = ship.equips || [];
  let accBonus = 0, ar = 0, small = false, large = false, dcp = false, dc = false, mortar = false; const arN = []; let arK = 0;   // （第 9 块之一：ar = arK + Σ √arN）
  for (const e of eqs) {
    if (e.type2 === ETYPE.SONAR) accBonus += 2 * (e.asw || 0) + 1.3 * Math.sqrt(e.lv || 0);
    else if (e.type2 === ETYPE.LARGE_SONAR || (e.type2 === ETYPE.DEPTH_CHARGE && !CT.NO_SHELL_ASW_IMPROV_DC_IDS.has(e.id))) accBonus += 1.3 * Math.sqrt(e.lv || 0);
    if (e.type2 === ETYPE.SONAR) small = true;
    else if (e.type2 === ETYPE.LARGE_SONAR) large = true;
    else if (e.type2 === ETYPE.DEPTH_CHARGE) {
      if (CT.PURE_DC_IDS.has(e.id)) { ar += Math.sqrt(Math.max(0, (e.asw || 0) - 2)) + (ship.stype === STYPE.DE ? 1 : 0); arN.push(Math.max(0, (e.asw || 0) - 2)); if (ship.stype === STYPE.DE) arK++; }
      if (CT.ASW_SYNERGY_DC_IDS.has(e.id)) dc = true; else if (CT.ASW_SYNERGY_DCP_IDS.has(e.id)) dcp = true; else if (e.id === 346 || e.id === 347) mortar = true;
    }
  }
  let syn = 1.0;
  if (small && dcp && dc) syn = 1.4375; else if (large && dcp && dc) syn = 1.265; else if ((small || large) && dcp) syn = 1.15;
  else if ((small || large) && dc) syn = 1.15; else if ((small || large) && mortar) syn = 1.15; else if (dcp && dc) syn = 1.10;
  const acc = Math.floor(80 + 2 * Math.sqrt(ship.lv) + 1.5 * Math.sqrt(ship.luck) + accBonus);
  const out = { rows: null, syn, acc, ar, arK, arN };
  // 2√素对潜 + 1.5 × (装备对潜 + 蓝字) + 改修：飞机只在还有机数时算（照 doASWAttack 的循环顺序累加）
  const partX = (probe) => {
    let eqAsw = 0, improv = 0;
    for (let i = 0; i < probe.equips.length; i++) {
      const e = probe.equips[i]; const a = e.asw || 0;
      if (e.type2 === ETYPE.SONAR || e.type2 === ETYPE.LARGE_SONAR || e.type2 === ETYPE.DEPTH_CHARGE) { eqAsw += a; improv += Math.sqrt(e.lv || 0); }
      else if ((probe.planes[i] || 0) > 0 && C.isAswDamageAircraft(e)) { eqAsw += a; improv += C.calcAswAircraftImprov(e); }
    }
    return 2 * Math.sqrt(Math.max(0, probe.baseAsw)) + 1.5 * (eqAsw + (probe.bonusAsw || 0)) + improv;
  };
  // 让引擎打一次靶舰（单纵阵对单纵阵、T 字不利：攻击力远在上限之下，两个种别常数的结果至少差 1）：返回 { hitRatePct, power }
  const F1 = FORMATIONS[1], ENG = 0.6;
  const fire = (probe, phase) => {
    const shot = (u) => {
      const tgt = probeTarget(E, STYPE.SS, 1); let got = null;
      withRandom(() => u, () => C.doASWAttack({ ...probe, planes: probe.planes.slice() }, tgt, 6, 6, F1, F1, ENG, (ev) => { if (ev.type === 'attack') got = ev; }, phase));
      if (!got) throw new Error(`${who}: 反潜探测没有得到攻击事件`);
      return got;
    };
    let ev = shot(0.9999);
    if (!ev.hit) {
      if (!(ev.critRatePct < ev.hitRatePct)) throw new Error(`${who}: 反潜探测无法得到非暴击的命中`);
      const h = ev.hitRatePct; ev = shot((ev.critRatePct + ev.hitRatePct) / 200);
      if (!ev.hit || ev.crit || ev.hitRatePct !== h) throw new Error(`${who}: 反潜探测的命中结果与预期不符`);
    } else if (ev.crit) throw new Error(`${who}: 反潜探测得到了暴击`);
    return { hitRatePct: ev.hitRatePct, power: ev.rawDamage + 1 };   // 靶舰装甲 1：伤害 = floor(攻击力 - 0.7) = 攻击力 - 1
  };
  const nMask = 1 << planeSlots.length, rows = [];
  let any = false;
  const chHp = Math.max(1, Math.floor(ship.maxHp / 2));
  quiet(() => {
    for (let m = 0; m < nMask; m++) {
      const probe = { ...ship, hp: ship.maxHp, cond: 49, ammoPct: 100, fuelPct: 100, planes: (ship.maxPlanes || ship.planes).slice() };
      planeSlots.forEach((p, k) => { if (!((m >> k) & 1)) probe.planes[p.i] = 0; });
      const hurt = { ...probe, hp: chHp };
      let fl = 0;
      if (C.canAttackSub(probe)) fl |= K.AWF_DAY;
      if (ship.maxHp >= 2 && C.canAttackSub(hurt)) fl |= K.AWF_DAY_CH;
      if (C.canAttackSubAtNight(probe)) fl |= K.AWF_NIGHT;
      if (ship.maxHp >= 2 && C.canAttackSubAtNight(hurt)) fl |= K.AWF_NIGHT_CH;
      if (C.canOASW(probe)) fl |= K.AWF_OASW;
      if (!C.isAbyssal(ship) && (ship.masterId === 508 || ship.masterId === 509)) fl |= K.AWF_SURF1ST;   // combat.js SURFACE_FIRST_CVL_IDS
      let bDay = 0, bNight = 0;
      if (force || (fl & (K.AWF_DAY | K.AWF_DAY_CH | K.AWF_NIGHT | K.AWF_NIGHT_CH | K.AWF_OASW))) {
        any = true;
        const X = partX(probe);
        const expectHit = Math.floor(Math.min(Math.max(Math.floor(acc * F1.aswAcc * 1.0) - C.calcEvasionTerm(probeTarget(E, STYPE.SS, 1), F1.aswEva || F1.shellEva, {}), 10), 96)) + 1;
        const base = (phase) => {
          const r = fire(probe, phase);
          const cand = [8, 13].filter((tc) => Math.floor(C.applyCap((X + tc) * syn * F1.asw * ENG * 1.0, CT.CAPS.ASW)) === r.power);
          if (cand.length !== 1) throw new Error(`${who}: 编译层的反潜攻击力与引擎不一致（${phase}，引擎 ${r.power}，候选 ${[8, 13].map((tc) => Math.floor(C.applyCap((X + tc) * syn * F1.asw * ENG, CT.CAPS.ASW))).join(' / ')}）`);
          return { tc: cand[0], hit: r.hitRatePct };
        };
        const d = base('shell'), o2 = base('oasw'), nt = base('night');
        if (o2.tc !== d.tc) throw new Error(`${who}: 先制反潜与炮击反潜的种别常数不同`);
        // 命中率：先制 / 夜战没有熟练度项，应当正好是内核的式子；炮击里的航空反潜（我方）多一个熟练度命中
        if (o2.hit !== expectHit || nt.hit !== expectHit) throw new Error(`${who}: 编译层的反潜命中项与引擎不一致（引擎 ${o2.hit} / ${nt.hit}，编译层 ${expectHit}）`);
        const prof = !ship.isEnemy && d.tc === 8 && ship.masterId !== 352 && ship.masterId !== 646;
        const profAcc = prof ? C.calcCarrierProfBonuses(probe, null).profAcc : 0;
        if (d.hit !== expectHit + profAcc) throw new Error(`${who}: 炮击反潜的命中率与预期不符（引擎 ${d.hit}，编译层 ${expectHit} + 熟练度 ${profAcc}）`);
        if (prof) fl |= K.AWF_PROF;
        bDay = X + d.tc; bNight = X + nt.tc;
      }
      rows.push(fl, bDay, bNight);
    }
  });
  if (any) out.rows = rows;
  return out;
}

// ---- 第 6 块（下）：舰娘特殊攻击 / 潜水舰队攻击 ----
// 夜间瑞云 CI 的 CI 项：让引擎真的打一次（夜战点，这艘舰单舰当旗舰，对一艘没有装备的驱逐），二分出发动的阈值 = CI 项 / 种别系数。
// 引擎在这场战斗里取随机数的顺序：己方照明弹（带着才掷）-> 夜间触接（每个在机的夜侦格一次）-> 夜间瑞云 CI；交战形态走 envRng。
// 前面几次都给「失败」的值，轮到夜间瑞云 CI 的那一次给要试的值。返回 CI 项（探测不出来 = null）
function probeNightZuiun(E, probe) {
  const { combat: C, constants: CT } = E; const I = C.__kc;
  const eqs = probe.equips || [];
  const pre = (probe.hp >= 5 && eqs.some((e) => e.type2 === CT.ETYPE.STAR_SHELL) ? 1 : 0) + eqs.filter((e, i) => (probe.planes[i] || 0) > 0 && C.isNightRecon(e)).length;
  const fire = (u) => {
    // （第 8 块下之二：演习的对手也放在我方的位置问：夜间瑞云 CI 的 CI 项与阵营无关）
    const a = { ...probe, isEnemy: false, isPlayerShip: false, cond: 49, ammoPct: 100, fuelPct: 100, slotPos: 0, isFlagship: true, planes: probe.planes.slice(), equips: eqs.map((e) => ({ ...e })) };
    const t = probeTarget(E, CT.STYPE.DD, 1); let n = 0, got = false;
    quiet(() => withRandom(() => (n++ < pre ? 0.9999999 : (n === pre + 1 ? u : 0.5)), () => C.simulateBattle([a], [t], { allyFormation: 1, enemyFormation: 1, isNightStart: true, envRng: () => 0.5,
      onEvent: (ev) => { if (ev.type === 'special' && ev.nightZuiun) got = true; } })));
    return got;
  };
  if (!fire(0) || fire(0.9999999)) return null;
  let lo = 0, hi = 1;
  for (let i = 0; i < 50; i++) { const mid = (lo + hi) / 2; if (fire(mid)) lo = mid; else hi = mid; }
  return Number((((lo + hi) / 2) * I.NIGHT_ZUIUN_CI_COEFF).toFixed(6));
}

// 特殊攻击的方案表（配装参数块的 L_SP 区）。发动条件、发动率、参加的舰、各发的倍率都不重写：
//   1) 旗舰的特殊攻击 / 金刚级夜战突击：用脚本化的随机数探测引擎的 rollFlagshipTouch / rollKongouTouch——对每种阵型、昼 / 夜、
//      四种交战形态各问一遍，得到会判定的方案（按判定顺序）及其发动率、各发的攻击者与倍率、命中倍率、参加的舰；
//      各舰允许的最重损伤逐艘、逐档问出来；弹药门槛 / 多扣的弹药调 touchAmmoExtraPct，再把门槛拿去问引擎核对；
//      最后把「内核的判定式」（下面的 mirror，与 kernel.h 的 k_plan_ok 同一个式子）在 6 艘舰 × 5 档损伤的全部组合上与引擎逐个比较，
//      有一处不同就拒绝（说明引擎里有内核的式子表达不了的条件）。
//   2) 潜水舰队攻击：同样探测 rollSubFleetAttack——旗舰与 2 / 3 / 4 号舰的损伤的全部组合 × 5 种阵型 × 昼 / 夜，
//      与内核的选舰规则（k_special_roll 的后半）逐个比较；各攻击舰的一发让引擎的 doSubFleetAttackShot 真的打一次，核对攻击力与命中率。
// 结果按舰队的静态特征缓存（同一支舰队在一个进程里只探测一次）。
// 1) 最后那步穷举核对（6 舰 5 档损伤 = 15,625 种组合 × 阵型 × 昼夜）另外按「编成 + 各方案的条件」记账，换装备时不重做：装备只改发动率与倍率，
// 引擎的损伤条件不看装备；装备唯一能影响的「发动率是不是大于 0」（低等级金刚级）已经反映在方案表里，方案表也在键里。
// 引擎以后要是加了看装备的损伤条件，键里得补上装备（tests/verify_wave124_bigport.js 给每种特攻各配几套装备做完整核对，会报出来）。
// （用户反馈 2026-12-23：港区里有特攻旗舰时，寻优每换一件装备就重跑一遍，占整局寻优时间的一半）
const specialCache = new Map(), specialChecked = new Set(), SPECIAL_MAX = 10000;   // （各最多这么多条，满了清空：只是重新探测 / 核对，结果不变）
function compileSpecial(E, fleet, infos, opts, FP, base) {
  const { combat: C, constants: CT, special: SA, maps } = E; const I = C.__kc;
  const supRaw = opts.subFleetSupplies;
  if (supRaw != null && supRaw !== true && supRaw !== false && !(Number.isInteger(Number(supRaw)) && Number(supRaw) >= 0)) throw unsupported(`潜水舰补给物资的数量 ${supRaw} 不是非负整数`);
  const sup = supRaw === true ? 255 : Math.min(254, Number(supRaw) || 0);   // （255 = 不限；一次出击最多十几战，254 与不限没有区别）
  const sig = JSON.stringify([sup > 0, fleet.map((x) => [x.masterId, x.stype, x.lv, x.luck, x.maxHp, x.ammoMax, x.baseTorp, x.baseFp, x.eqTorp, x.eqFp, x.eqAcc, (x.equips || []).map((e) => [e.id, e.lv || 0])])]);
  let R = specialCache.get(sig);
  if (!R) { R = quiet(() => probeSpecial(E, fleet, sup > 0)); if (specialCache.size >= SPECIAL_MAX) specialCache.clear(); specialCache.set(sig, R); }
  // 参加的舰不能是空母（引擎的夜战一发对空母另有分支，内核没有做）；参加的潜艇 / 不能炮击的舰由引擎的条件自己排除
  for (const p of R.plans) for (const i of new Set([...p.atk, ...p.part])) if (infos[i].isCv || infos[i].ncv) throw unsupported(`${fleet[i].name}: 空母参加舰娘特殊攻击`);
  const b = base + K.L_SP;
  FP[b + K.SP_SUP] = R.sub ? sup : 0;
  FP[b + K.SP_SUBFORMS] = R.sub ? R.sub.forms : 0;
  FP[b + K.SP_SUBHAS4] = R.sub && R.sub.has4 ? 1 : 0;
  for (let k = 0; k < 3; k++) FP[b + K.SP_SUBRATE + k] = R.sub ? R.sub.rate[k] : 0;
  if (R.sub) for (const [i, v] of Object.entries(R.sub.ships)) { const sb = base + K.L_SHIPS + Number(i) * K.S_N; FP[sb + K.S_SUBF_MULT] = v.mult; FP[sb + K.S_SUBF_SHOTS] = v.mode; }
  if (R.plans.length > K.K_NPLAN) throw unsupported(`特殊攻击的方案 ${R.plans.length} 条 > ${K.K_NPLAN}`);
  if (R.plans.some((p) => p.kind <= 7) && R.plans.some((p) => p.kind === 8)) throw unsupported('同一支舰队既有旗舰的特殊攻击又有金刚级夜战突击');
  FP[b + K.SP_NPLAN] = R.plans.length;
  R.plans.forEach((p, k) => {
    const o = b + K.SP_PLANS + k * K.TP_N;
    FP[o + K.TP_KIND] = p.kind; FP[o + K.TP_FORMS] = p.forms; FP[o + K.TP_PHASE] = p.phase; FP[o + K.TP_RATE] = p.rate;
    for (let i = 0; i < 6; i++) FP[o + K.TP_THR + i] = i < p.thr.length ? p.thr[i] : 4;
    FP[o + K.TP_NSHOT] = p.atk.length;
    p.atk.forEach((a, q) => { FP[o + K.TP_ATK + q] = a; });
    for (let g = 0; g < 4; g++) p.mults[g].forEach((m, q) => { FP[o + K.TP_MULT + g * 3 + q] = m; });
    FP[o + K.TP_X2] = p.mults.every((row) => row.every(is2v)) ? 1 : 0;   // （第 9 块之一（续）：各发的倍率全是两位小数 = 1：夜战一发的上限前攻击力走整数式）
    FP[o + K.TP_ACC] = p.acc;
    FP[o + K.TP_PART] = p.part.reduce((a, i) => a | (1 << i), 0);
    p.need.forEach((v, q) => { FP[o + K.TP_NEED + q] = v; });
    p.extra.forEach((v, q) => { FP[o + K.TP_EXTRA + q] = v; });
  });
  FP[b + K.SP_ON] = (R.plans.length || (R.sub && R.sub.forms)) ? 1 : 0;
  return R;
}
function probeSpecial(E, fleet, withSub) {
  const { combat: C, constants: CT, special: SA, maps } = E; const I = C.__kc;
  const n = fleet.length;
  const SURF = [probeTarget(E, CT.STYPE.DD, 10)]; const surfTgt = () => SURF;   // （靶舰不会被这几个函数改动：只造一次）
  // 损伤 0~4 各取一个 HP（无伤 / 小破 / 中破 / 大破 / 击沉）
  const HPS = fleet.map((x) => [x.maxHp, Math.floor(x.maxHp * 0.75), Math.floor(x.maxHp / 2), Math.floor(x.maxHp / 4), 0]);
  // 每艘舰的五种损伤状态各造一份，反复用（引擎的判定函数只读舰；冻结 = 万一以后改了舰，当场报错而不是悄悄串状态）；弹药不满的情形另造
  const STATES = fleet.map((x, i) => HPS[i].map((hp) => Object.freeze({ ...x, hp, ammoPct: 100 })));
  const hpOk = STATES.every((s) => s.every((x, d) => C.dmgState(x) === d));
  const mk = (dv, ammo) => (ammo ? fleet.map((x, i) => ({ ...x, hp: HPS[i][dv ? dv[i] : 0], ammoPct: ammo[i] })) : STATES.map((s, i) => s[dv ? dv[i] : 0]));
  // 引擎在给定状态下会依次判定哪些方案：第 k 次让前 k 条都失败（随机数给一个比任何发动率都大的值）、下一条成功
  const listPlans = (F, G, phase, ns, dv, ammo, enemy) => {
    const out = [];
    for (let k = 0; k < 4; k++) {
      const fl = mk(dv, ammo); let c = 0;
      const ctx = { formationId: F, engagementId: G, phase, isNightStart: ns, state: SA.createSortieSpecialState({}) };
      const plan = withRandom(() => (c++ < k ? 1e9 : 0), () => SA.rollFlagshipTouch(fl, enemy || surfTgt(), ctx) || (phase === 'night' ? SA.rollKongouTouch(fl, enemy || surfTgt(), ctx) : null));
      if (!plan) break;
      if (!(plan.kind in SP_KIND) || SP_KIND[plan.kind] > 8) throw unsupported('没有见过的特殊攻击 ' + plan.kind);
      out.push({ kind: SP_KIND[plan.kind], rate: plan.rate, atk: plan.attackers.map((a) => fl.indexOf(a)), mults: plan.mults.slice(), acc: plan.accMult, part: plan.participants.map((a) => fl.indexOf(a)).sort((x, y) => x - y) });
    }
    return out;
  };
  const plans = [];
  for (let F = 1; F <= 6; F++) for (const phase of ['day', 'night']) {   // （第 7 块：6 = 警戒阵也问一遍）
    const list = listPlans(F, 1, phase, false);
    list.forEach((q, idx) => {
      let p = plans.find((x) => x.kind === q.kind);
      const perG = [1, 2, 3, 4].map((G) => { const l = listPlans(F, G, phase, false); if (l.length !== list.length || l[idx].kind !== q.kind) throw unsupported('特殊攻击的方案随交战形态变'); return l[idx]; });
      const same = (a, b2) => a.rate === b2.rate && a.acc === b2.acc && a.atk.join() === b2.atk.join() && a.part.join() === b2.part.join();
      if (perG.some((x) => !same(x, q))) throw unsupported('特殊攻击的发动率 / 参加舰随交战形态变');
      const mults = perG.map((x) => x.mults);
      if (!p) { p = { ...q, mults, forms: 0, phase: 0, F0: F, ph0: phase }; plans.push(p); }
      else if (!same(p, q) || JSON.stringify(p.mults) !== JSON.stringify(mults)) throw unsupported('同一种特殊攻击在不同阵型 / 昼夜下的方案不同');
      p.forms |= 1 << F; p.phase |= phase === 'night' ? 2 : 1;
    });
  }
  // 判定顺序：旗舰的 7 种按引擎的顺序（大和三舰 -> 二舰），金刚级排最后
  for (const p of plans) {
    if (!hpOk) throw unsupported('特殊攻击: 有舰的 HP 太小，分不出五档损伤');
    if (p.atk.some((a) => a < 0) || p.part.some((a) => a < 0) || p.atk.length > 3 || p.mults.some((m) => m.length !== p.atk.length)) throw unsupported('特殊攻击的参加舰 / 发数与预期不符');
    if (!Number.isInteger(p.rate)) throw unsupported('特殊攻击的发动率不是整数');
    const has = (dv, ammo, ph, ns) => listPlans(p.F0, 1, ph || p.ph0, !!ns, dv, ammo).some((x) => x.kind === p.kind);
    // 各舰允许的最重损伤
    p.thr = [];
    for (let i = 0; i < n; i++) {
      let thr = -1, closed = false;
      for (let d = 0; d <= 4; d++) { const dv = new Array(n).fill(0); dv[i] = d; const ok = has(dv); if (ok && closed) throw unsupported('特殊攻击的损伤条件不是「不超过某一档」'); if (ok) thr = d; else closed = true; }
      if (thr < 0) throw new Error('特殊攻击: 无伤时探测不到方案');
      p.thr.push(thr);
    }
    // 多扣的弹药（按这一战实际的消耗档）与发动前的门槛（按估计的消耗档）：都应当是整数个百分点
    const int = (v) => { if (!(v > 0)) return 0; if (Math.abs(v - Math.round(v)) > 1e-9) throw unsupported(`特殊攻击的弹药百分点 ${v} 不是整数`); return Math.round(v); };
    const kindName = Object.keys(SP_KIND).find((k2) => SP_KIND[k2] === p.kind);
    p.extra = [[20, false, false], [30, true, false], [10, true, true], [0, false, false], [0, true, false]].map(([c2, nt, ns]) => int(SA.touchAmmoExtraPct(kindName, c2, nt, ns)));
    const needAll = [[20, false, false], [30, true, false], [10, true, true]].map(([c2, nt, ns]) => int(SA.touchAmmoExtraPct(kindName, c2, nt, ns)));
    // 哪些舰的弹药会挡住发动（Nelson 的参加舰不付弹药、也不看弹药）
    const gate = [];
    for (let i = 0; i < n; i++) { const ammo = new Array(n).fill(100); ammo[i] = 0; if (!has(null, ammo)) gate.push(i); }
    if (gate.length && gate.join() !== p.part.join()) throw unsupported('特殊攻击: 看弹药的舰与参加的舰不一致');
    p.need = gate.length ? needAll : [0, 0, 0];
    if (!gate.length && p.extra.some((v) => v > 0)) throw unsupported('特殊攻击: 不看弹药却要多扣弹药');
    // 门槛拿去问引擎：正好够 = 能判定，差一点 = 不能
    [['day', false], ['night', false], ['night', true]].forEach(([ph, ns], q) => {
      if (!(p.phase & (ph === 'night' ? 2 : 1)) || !gate.length) return;
      for (const i of gate) {
        const a1 = new Array(n).fill(100), a2 = new Array(n).fill(100); a1[i] = p.need[q]; a2[i] = p.need[q] - 0.01;
        if (!has(null, a1, ph, ns) || (p.need[q] > 0 && has(null, a2, ph, ns))) throw new Error(`特殊攻击: 编译层的弹药门槛与引擎不一致（${kindName}，${ph}${ns ? ' 夜战点' : ''}，门槛 ${p.need[q]}）`);
      }
    });
  }
  plans.sort((a, b2) => (a.kind === 8) - (b2.kind === 8));
  // 内核的判定式（k_plan_ok；敌方有水面舰、弹药满）在全部损伤组合上与引擎比较
  if (plans.length) {
    const isSub = fleet.map((x) => C.isSub(x));
    const mirror = (F, night, dv) => {
      let surf = 0; dv.forEach((d, i) => { if (d < 4 && !isSub[i]) surf++; });
      return plans.filter((p) => ((p.forms >> F) & 1) && (p.phase & (night ? 2 : 1)) && dv.every((d, i) => d <= p.thr[i]) && (p.kind <= 7 ? surf >= 6 : surf >= 5)).map((p) => p.kind).join();
    };
    const forms = []; for (let F = 1; F <= 6; F++) if (plans.some((p) => (p.forms >> F) & 1)) forms.push(F);
    const condKey = JSON.stringify([fleet.map((x) => [x.masterId, x.stype, x.lv, x.luck, x.maxHp]), plans.map((p) => [p.kind, p.forms, p.phase, p.thr])]);
    if (!specialChecked.has(condKey)) {
      const dv = new Array(n).fill(0);
      const total = 5 ** n;
      for (let code = 0; code < total; code++) {
        let c = code; for (let i = 0; i < n; i++) { dv[i] = c % 5; c = (c - dv[i]) / 5; }
        for (const F of forms) for (const ph of ['day', 'night']) {
          const eng = listPlans(F, 1, ph, false, dv).map((x) => x.kind).join(), mine = mirror(F, ph === 'night', dv);
          if (eng !== mine) throw unsupported(`特殊攻击的发动条件与内核的写法不一致（阵型 ${F}，${ph}，各舰损伤 ${dv.join('')}：引擎 [${eng}]，内核 [${mine}]）`);
        }
      }
      if (specialChecked.size >= SPECIAL_MAX) specialChecked.clear();
      specialChecked.add(condKey);   // （不一致时已经抛出，不会记成核对过）
    }
    // 敌方的条件：清一色 PT 小鬼群时旗舰的 7 种不判定（金刚级照常）；没有水面舰时都不判定
    const pt = () => [C.cloneShipForSortie(maps.ENEMIES[1637], true)], subOnly = () => [probeTarget(E, CT.STYPE.SS, 10)];
    for (const F of forms) for (const ph of ['day', 'night']) {
      const a = listPlans(F, 1, ph, false, null, null, pt()).map((x) => x.kind).join();
      const want = plans.filter((p) => p.kind === 8 && ((p.forms >> F) & 1) && (p.phase & (ph === 'night' ? 2 : 1))).map((p) => p.kind).join();
      if (a !== want) throw unsupported('特殊攻击: 对 PT 小鬼群的条件与内核的写法不一致');
      if (listPlans(F, 1, ph, false, null, null, subOnly()).length) throw unsupported('特殊攻击: 对面没有水面舰时引擎仍然判定');
    }
  }
  // ---- 潜水舰队攻击 ----
  let sub = null;
  if (withSub && n >= 3) {
    const call = (F, phase, dv, v, enemy) => {
      const fl = mk(dv, null); let c = 0;
      const ctx = { formationId: F, engagementId: 1, phase, isNightStart: false, state: { subSupplies: 1 } };
      const plan = withRandom(() => (c++ === 0 ? 0 : v), () => SA.rollSubFleetAttack(fl, enemy || surfTgt(), ctx));
      if (!plan) return null;
      const seq = plan.attackers.map((a) => fl.indexOf(a)); const order = [...new Set(seq)];
      return { order, cnt: order.map((a) => seq.filter((x) => x === a).length), rate: plan.rate, mults: order.map((a) => plan.mults[seq.indexOf(a)]) };
    };
    const pairOf = (o) => (o[0] === 1 && o[1] === 3 ? 0 : o[0] === 2 && o[1] === 3 ? 1 : o[0] === 1 && o[1] === 2 ? 2 : -1);
    const S = { forms: 0, has4: n > 3 && C.isSub(fleet[3]), rate: [0, 0, 0], ships: {} };
    const m = Math.min(n, 4), results = [];
    for (let F = 1; F <= 6; F++) for (const phase of ['day', 'night']) for (let code = 0; code < 5 ** m; code++) {
      const dv = new Array(n).fill(0); let c = code; for (let i = 0; i < m; i++) { dv[i] = c % 5; c = (c - dv[i]) / 5; }
      const hi = call(F, phase, dv, 0), lo = call(F, phase, dv, 0.9);
      if (!hi !== !lo) throw unsupported('潜水舰队攻击: 探测结果不稳定');
      results.push({ F, phase, dv, hi, lo });
      if (!hi) continue;
      if (!hpOk) throw unsupported('潜水舰队攻击: 有舰的 HP 太小，分不出五档损伤');
      const pr = pairOf(hi.order);
      if (hi.order.length !== 2 || pr < 0 || hi.order.join() !== lo.order.join() || !Number.isInteger(hi.rate)) throw unsupported('潜水舰队攻击: 攻击的舰与预期不符');
      S.forms |= 1 << F;
      if (S.rate[pr] && S.rate[pr] !== hi.rate) throw unsupported('潜水舰队攻击: 同一对攻击舰的发动率不唯一');
      S.rate[pr] = hi.rate;
      hi.order.forEach((a, q) => {
        const mode = hi.cnt[q] === 1 && lo.cnt[q] === 1 ? 1 : hi.cnt[q] === 2 && lo.cnt[q] === 2 ? 2 : hi.cnt[q] === 2 && lo.cnt[q] === 1 ? 3 : 0;
        if (!mode) throw unsupported('潜水舰队攻击: 发数的规则与预期不符');
        const prev = S.ships[a];
        if (prev && (prev.mode !== mode || prev.mult !== hi.mults[q])) throw unsupported('潜水舰队攻击: 同一艘舰的发数 / 倍率不唯一');
        S.ships[a] = { mode, mult: hi.mults[q] };
      });
    }
    if (S.forms) {
      // 内核的选舰规则（k_special_roll 的后半）与引擎逐个比较
      for (const r of results) {
        const d = r.dv; let mine = null;
        const formOk = (S.forms >> r.F) & 1;
        if (formOk && d[0] <= 2 && d[1] < 4 && d[2] < 4) {
          const has4 = S.has4 && d[3] < 4, d3 = has4 ? d[3] : 4;
          if ((d[1] <= 1) + (d[2] <= 1) + (has4 && d3 <= 1) >= 2) {
            let a0 = 1, a1 = 2;
            if (has4) { a1 = 3; if (d[1] >= 2 && d[2] < 2) a0 = 2; if (d3 >= 2 && d[2] < 2) a1 = 2; if (a0 === a1) { a0 = 1; a1 = 3; } }
            mine = [a0, a1];
          }
        }
        const eng = r.hi ? r.hi.order : null;
        if (String(mine) !== String(eng)) throw unsupported(`潜水舰队攻击的发动条件与内核的写法不一致（阵型 ${r.F}，${r.phase}，损伤 ${d.slice(0, m).join('')}：引擎 ${eng}，内核 ${mine}）`);
        if (r.hi && r.hi.rate !== S.rate[pairOf(r.hi.order)]) throw unsupported('潜水舰队攻击: 发动率与表不一致');
      }
      // 对面只有陆上型：昼战不发动，夜战照常；没有水面舰：都不发动
      const F0 = [1, 2, 3, 4, 5, 6].find((F) => (S.forms >> F) & 1);
      const inst = () => [{ ...probeTarget(E, CT.STYPE.BB, 10), isInstallation: true }], subOnly = () => [probeTarget(E, CT.STYPE.SS, 10)];
      if (call(F0, 'day', null, 0, inst()) || !call(F0, 'night', null, 0, inst()) || call(F0, 'day', null, 0, subOnly()) || call(F0, 'night', null, 0, subOnly())) throw unsupported('潜水舰队攻击: 对陆上型 / 潜艇的条件与内核的写法不一致');
      // 各攻击舰的一发：让引擎的 doSubFleetAttackShot 对一艘装甲 1 的靶舰真的打一次（单纵对单纵），核对攻击力与命中率
      const F1 = CT.FORMATIONS[1];
      for (const [i, v] of Object.entries(S.ships)) {
        const ship = fleet[Number(i)], eqs = ship.equips || [];
        let improv = 0; for (const e of eqs) if ((e.lv || 0) > 0 && e.type2 === CT.ETYPE.SS_TORP) improv += 0.2 * e.lv;
        const lvLuck = 2 * Math.sqrt(ship.lv) + 1.5 * Math.sqrt(ship.luck);
        for (const night of [false, true]) {
          const shot = (u) => {
            const a = { ...ship, hp: ship.maxHp, cond: 49, ammoPct: 100, fuelPct: 100, planes: (ship.planes || []).slice() }, t = probeTarget(E, CT.STYPE.DD, 1); let got = null;
            withRandom(() => u, () => I.doSubFleetAttackShot(a, t, 6, 6, F1, F1, night, v.mult, (ev) => { if (ev.type === 'attack') got = ev; }, {}, night ? { nrPower: 5, nrAccMult: 1.1, nrCritConst: 0.07, star: true } : {}));
            return got;
          };
          let ev = shot(0.9999);
          if (!ev) throw new Error('潜水舰队攻击: 探测没有得到攻击事件');
          if (!ev.hit || ev.crit) { if (!(ev.critRatePct < ev.hitRatePct)) throw new Error('潜水舰队攻击: 探测得不到非暴击的命中'); ev = shot((ev.critRatePct + ev.hitRatePct) / 200); }
          if (!ev || !ev.hit || ev.crit) throw new Error('潜水舰队攻击: 探测得不到非暴击的命中');
          const tEva = (opt, fe) => C.calcEvasionTerm(probeTarget(E, CT.STYPE.DD, 1), fe, opt);
          let pow, accTerm, eva;
          if (night) {
            pow = C.applyCap((ship.baseFp + ship.eqFp + ship.baseTorp + ship.eqTorp + improv + 5) * 1.0, CT.CAPS.NIGHT);
            accTerm = Math.floor((74 * 1.1 + (lvLuck + ship.eqAcc + 0)) * (F1.nightAcc || 1.0) * 1.0);
            eva = tEva({ isNight: true }, F1.nightEva || 1.0);
          } else {
            pow = C.applyCap((ship.baseTorp + ship.eqTorp + improv + 5) * 1.0, CT.CAPS.TORPEDO);
            accTerm = Math.floor(Math.floor(85 + 2 * Math.sqrt(ship.lv) + 1.5 * Math.sqrt(ship.luck) + ship.eqAcc + Math.floor(0.2 * pow)) * (F1.torpAcc || 1.0) * 1.0);
            eva = tEva({ isTorp: true }, F1.torpEva || 1.0);
          }
          const wantHit = Math.floor(Math.min(Math.max(accTerm - eva, 10), 96)) + 1;
          const wantDmg = Math.floor(Math.floor(pow) * v.mult - 0.7);
          if (ev.hitRatePct !== wantHit || ev.rawDamage !== wantDmg) throw new Error(`${ship.name}: 编译层的潜水舰队攻击（${night ? '夜' : '昼'}）与引擎不一致（命中 引擎 ${ev.hitRatePct} / 编译层 ${wantHit}，伤害 ${ev.rawDamage} / ${wantDmg}）`);
        }
      }
      sub = S;
    }
  }
  return { plans, sub };
}

// 用脚本化的随机数探测 rollDDNightSpecialCI：依次让前 k 条失败、第 k+1 条成功，二分出它的触发阈值与两发概率
function probeDDNightCI(C, ship, mainCnt, torpCnt) {
  const call = (seq, ciScore) => { let n = 0; const r = withRandom(() => (n < seq.length ? seq[n++] : (n++, 0.999999999)), () => C.rollDDNightSpecialCI(ship, mainCnt, torpCnt, ciScore)); return { r, n }; };
  const out = [];
  for (let k = 0; k < 8; k++) {
    const fail = new Array(k).fill(0.999999999);
    const first = call([...fail, 0, 0.999999999], 1);
    if (!first.r) break;
    // 触发阈值 t = ciScore / den（ciScore 取 100）
    let lo = 0, hi = 1;
    for (let i = 0; i < 50; i++) { const mid = (lo + hi) / 2; const res = call([...fail, mid, 0.999999999], 100); if (res.r && res.r.type === first.r.type) lo = mid; else hi = mid; }
    const den = Number((100 / ((lo + hi) / 2)).toFixed(6));
    let p2 = 0;
    if (call([...fail, 0, 0], 1).r.hits === 2) { let a = 0, b = 1; for (let i = 0; i < 50; i++) { const mid = (a + b) / 2; if (call([...fail, 0, mid], 1).r.hits === 2) a = mid; else b = mid; } p2 = Number(((a + b) / 2).toFixed(9)); }
    out.push({ type: first.r.type, den, mult: first.r.mult, accMult: first.r.accMult, p2 });
  }
  return out;
}

// ---- 第 7 块：警戒阵 / 敌联合舰队 ----
// 警戒阵攻击方的补正。引擎把这些常数直接写在各攻击函数里（doDayShellAttack / runTorpedoPhase / doASWAttack / runNightBattle），没有导出；
// 这里写一份，再让引擎真的各打一次来核对：攻击方用警戒阵（主力舰 / 警戒舰 × 目标是不是驱逐舰）的命中率与伤害，
// 防守方用警戒阵时命中倍率（getVanguardHitMult，引擎导出的）在命中项里的位置（昼战 / 雷击 / 反潜是 floor(floor(基本项) × 倍率)，夜战不取整）。
// 对不上就报错（说明引擎改了这些常数或式子）。每个进程核对一次。
const VG_EXPECT = { main: { shell: 0.5, shellAcc: 0.8, torpAcc: 0.7, asw: 1.0, aswAcc: 1.0, night: 0.5, nightAcc: 0.8 },
  guard: { shell: 1.0, shellAcc: 1.2, torpAcc: 0.9, asw: 0.6, aswAcc: 1.1, night: 1.0, nightAcc: 1.2 }, dd: [1.1, 1.2, 1.1] };
let vgChecked = false;
function vanguardConsts(E) {
  if (vgChecked) return VG_EXPECT;
  const { combat: C, constants: CT } = E; const I = C.__kc; const { FORMATIONS, STYPE, CAPS } = CT;
  const F1 = FORMATIONS[1], F6 = FORMATIONS[6];
  if (!F6 || !F6.isVanguard) throw unsupported('引擎的阵型 6 不是警戒阵');
  const mkAlly = (pos) => { const a = C.cloneShipForSortie({ name: '(vg)', rosterId: 100 + pos, stype: STYPE.DD, lv: 50, luck: 20, maxHp: 30, hp: 30, baseFp: 50, baseTorp: 60, baseArmor: 40, baseEva: 50, baseAsw: 60, baseLos: 10, range: 1, equips: [], slotPlanes: [], fuelMax: 15, ammoMax: 20, cond: 49 }, false); a.slotPos = pos; a.isFlagship = pos === 0; a.cond = 49; a.hp = a.maxHp; a.fuelPct = 100; a.ammoPct = 100; return a; };
  const mkTgt = (stype, pos) => { const t = C.cloneShipForSortie({ name: '(probe)', stype, lv: 1, luck: 1, maxHp: 9999, hp: 9999, armor: 1, baseFp: 0, baseTorp: 0, baseEva: 0, baseAsw: 0, range: 0, equips: [] }, true); t.slotPos = pos; t.isFlagship = pos === 0; return t; };
  const lvLuck = (a) => 2 * Math.sqrt(a.lv) + 1.5 * Math.sqrt(a.luck);
  const hitPct = (accTerm, eva) => Math.floor(Math.min(Math.max(accTerm - eva, 10), 96)) + 1;
  const chk = (what, got, want) => { if (got !== want) throw new Error(`警戒阵: 编译层的${what}与引擎不一致（引擎 ${got}，编译层 ${want}）——引擎改了警戒阵的常数或式子`); };
  // 取一次攻击事件：先给 0.9999（不中：读命中率 / 暴击率），再给一个「命中而不暴击」的随机数（读伤害）
  const two = (run, what) => {
    const miss = run(0.9999); if (!miss || miss.hit) throw new Error(`警戒阵: ${what}的探测没有得到「不中」的攻击事件`);
    const hit = run((miss.critRatePct + miss.hitRatePct) / 200); if (!hit || !hit.hit || hit.crit) throw new Error(`警戒阵: ${what}的探测得不到非暴击的命中`);
    return { hitRate: miss.hitRatePct, dmg: hit.rawDamage };
  };
  const six = () => [0, 1, 2, 3, 4, 5].map(mkAlly);
  quiet(() => {
    const a0 = mkAlly(0);
    if (C.getMoraleAtkMod && C.getMoraleAtkMod(49, false) !== 1) throw new Error('警戒阵: 探测用的士气补正不是 1');
    for (const [pos, key] of [[0, 'main'], [5, 'guard']]) {
      const V = VG_EXPECT[key];
      if (I.isVanguardMain(pos, 6) !== (key === 'main')) throw new Error('警戒阵: isVanguardMain 与预期不符');
      for (const [st, isDD] of [[STYPE.DD, true], [STYPE.CL, false]]) {
        const tgt = mkTgt(st, 0), tag = `（${key === 'main' ? '主力舰' : '警戒舰'}打${isDD ? '驱逐舰' : '轻巡'}）`;
        // 昼战炮击：攻击力补正代替阵型的，命中补正 ×（打驱逐舰的倍率）
        {
          const r = two((u) => { const fl = six(); let got = null; withRandom(() => u, () => I.doDayShellAttack(fl[pos], [mkTgt(st, 0)], fl, F6, F1, 1.0, 3, (ev) => { if (ev.type === 'attack') got = ev; })); return got; }, '昼战炮击');
          const pw = Math.floor(C.applyCap((a0.baseFp + a0.eqFp + 0 + 5 + 0) * V.shell * 1.0 * 1.0 + 0, CAPS.DAY_SHELL));
          const fa = isDD ? V.shellAcc * VG_EXPECT.dd[0] : V.shellAcc;
          chk('昼战炮击命中率' + tag, r.hitRate, hitPct(Math.floor((Math.floor(Math.floor(90 + lvLuck(a0) + 0) * 1.0) * fa * 1.0 + 0) * 1.0), C.calcEvasionTerm(tgt, F1.shellEva, {})));
          chk('昼战炮击伤害' + tag, r.dmg, Math.floor(pw - 0.7));
        }
        // 闭幕雷击：命中补正 ×（打驱逐舰的倍率），攻击力照阵型表
        {
          const r = two((u) => { const fl = six(); let got = null; withRandom(() => u, () => C.runTorpedoPhase(fl, [mkTgt(st, 0)], F6, F1, 1.0, false, (ev) => { if (ev.type === 'attack' && ev.attacker === fl[pos]) got = ev; }, false)); return got; }, '雷击');
          const power = C.applyCap((a0.baseTorp + a0.eqTorp + 0 + 5 + 0) * F6.torp * 1.0 * 1.0, CAPS.TORPEDO);
          const fa = isDD ? V.torpAcc * VG_EXPECT.dd[1] : V.torpAcc;
          const baseSum = 85 + 2 * Math.sqrt(a0.lv) + 1.5 * Math.sqrt(a0.luck) + 0 + Math.floor(0.2 * power) + 0;
          chk('雷击命中率' + tag, r.hitRate, hitPct(Math.floor(Math.floor(Math.floor(baseSum) * 1.0) * fa * 1.0), C.calcEvasionTerm(tgt, F1.torpEva, { isTorp: true })));
          chk('雷击伤害' + tag, r.dmg, Math.floor(Math.floor(power) - 0.7));
        }
        // 夜战（夜战点，6 艘对 1 艘）：攻击力 / 命中补正代替阵型的
        {
          const run = (u) => { const fl = six(); let got = null; withRandom(() => u, () => C.simulateBattle(fl, [mkTgt(st, 0)], { allyFormation: 6, enemyFormation: 1, isNightStart: true, envRng: () => 0.2,
            onEvent: (ev) => { if (ev.type === 'attack' && ev.phase === 'night' && ev.attacker === fl[pos] && !got) got = ev; } })); return got; };
          const r = two(run, '夜战');
          const pw = Math.floor(C.applyCap((a0.baseFp + a0.eqFp + a0.baseTorp + a0.eqTorp + 0 + 0) * 1.0 * V.night * 1.0 + 0, CAPS.NIGHT));
          const fa = isDD ? V.nightAcc * VG_EXPECT.dd[2] : V.nightAcc;
          const baseSum = 69 * 1.0 + 2 * Math.sqrt(a0.lv) + 1.5 * Math.sqrt(a0.luck) + 0;
          chk('夜战命中率' + tag, r.hitRate, hitPct(Math.floor(baseSum * 1.0 * fa * 1.0 * 1.0 + 0 + 0), C.calcEvasionTerm(tgt, F1.nightEva || 1.0, { isNight: true })));
          chk('夜战伤害' + tag, r.dmg, Math.floor(pw - 0.7));
        }
        // 防守方用警戒阵（攻击方单纵，防守方只有 1 艘：按站位的倍率问引擎）：倍率在命中项里的位置
        if (key === 'main') {
          const vmS = C.getVanguardHitMult(tgt, 1, F6, false), vmT = C.getVanguardHitMult(tgt, 1, F6, true);
          if (!(vmS < 1) || !(vmT < 1)) throw new Error('警戒阵: 防守方的命中倍率不小于 1，核对不了它的位置');
          const d = (run) => { const ev = run(0.9999); if (!ev || ev.hit) throw new Error('警戒阵: 防守方的探测没有得到「不中」的攻击事件'); return ev.hitRatePct; };
          chk('昼战炮击命中率（防守方警戒阵）', d((u) => { const a = mkAlly(0); let got = null; withRandom(() => u, () => I.doDayShellAttack(a, [mkTgt(st, 0)], [a], F1, F6, 1.0, 3, (ev) => { if (ev.type === 'attack') got = ev; })); return got; }),
            hitPct(Math.floor((Math.floor(Math.floor(90 + lvLuck(a0) + 0) * vmS) * F1.shellAcc * 1.0 + 0) * 1.0), C.calcEvasionTerm(tgt, F6.shellEva, {})));
          const power = C.applyCap((a0.baseTorp + a0.eqTorp + 0 + 5 + 0) * F1.torp * 1.0 * 1.0, CAPS.TORPEDO);
          chk('雷击命中率（防守方警戒阵）', d((u) => { const a = mkAlly(0); let got = null; withRandom(() => u, () => C.runTorpedoPhase([a], [mkTgt(st, 0)], F1, F6, 1.0, false, (ev) => { if (ev.type === 'attack' && ev.attacker === a) got = ev; }, false)); return got; }),
            hitPct(Math.floor(Math.floor(Math.floor(85 + 2 * Math.sqrt(a0.lv) + 1.5 * Math.sqrt(a0.luck) + 0 + Math.floor(0.2 * power) + 0) * vmT) * F1.torpAcc * 1.0), C.calcEvasionTerm(tgt, F6.torpEva, { isTorp: true })));
          chk('夜战命中率（防守方警戒阵）', d((u) => { const a = mkAlly(0); let got = null; withRandom(() => u, () => C.simulateBattle([a], [mkTgt(st, 0)], { allyFormation: 1, enemyFormation: 6, isNightStart: true, envRng: () => 0.2,
            onEvent: (ev) => { if (ev.type === 'attack' && ev.phase === 'night' && ev.attacker === a && !got) got = ev; } })); return got; }),
            hitPct(Math.floor((69 * 1.0 + 2 * Math.sqrt(a0.lv) + 1.5 * Math.sqrt(a0.luck) + 0) * vmS * (F1.nightAcc || 1.0) * 1.0 * 1.0 + 0 + 0), C.calcEvasionTerm(tgt, F6.nightEva || 1.0, { isNight: true })));
        }
      }
      // 反潜（炮击里的）：命中补正不被阵型相克抵消；攻击力补正
      {
        const sub = () => mkTgt(STYPE.SS, 0), tsub = sub();
        const r = two((u) => { const fl = six(); let got = null; withRandom(() => u, () => C.doASWAttack(fl[pos], sub(), 6, 1, F6, F1, 1.0, (ev) => { if (ev.type === 'attack') got = ev; }, 'shell')); return got; }, '反潜');
        const pw = Math.floor(C.applyCap((2 * Math.sqrt(a0.baseAsw) + 1.5 * 0 + 0 + 13) * 1.0 * V.asw * 1.0 * 1.0, CAPS.ASW));
        chk(`反潜命中率（${key}）`, r.hitRate, hitPct(Math.floor(Math.floor(Math.floor(80 + lvLuck(a0) + 0) * 1.0) * V.aswAcc * 1.0), C.calcEvasionTerm(tsub, F1.aswEva || F1.shellEva, {})));
        chk(`反潜伤害（${key}）`, r.dmg, Math.floor(pw - 0.7));
        if (key === 'main') {
          const vm = C.getVanguardHitMult(tsub, 1, F6, false);
          const ev = (() => { const a = mkAlly(0); let got = null; withRandom(() => 0.9999, () => C.doASWAttack(a, sub(), 1, 1, F1, F6, 1.0, (e) => { if (e.type === 'attack') got = e; }, 'shell')); return got; })();
          if (!ev || ev.hit) throw new Error('警戒阵: 反潜（防守方）的探测没有得到「不中」的攻击事件');
          chk('反潜命中率（防守方警戒阵）', ev.hitRatePct, hitPct(Math.floor(Math.floor(Math.floor(80 + lvLuck(a0) + 0) * vm) * F1.aswAcc * 1.0), C.calcEvasionTerm(tsub, F6.aswEva || F6.shellEva, {})));
        }
      }
    }
  });
  vgChecked = true;
  return VG_EXPECT;
}
// 敌联合舰队：内核里用整数算的两条式子与引擎的写法核对（每个进程一次）——
//   固定击坠 floor(和 × Mod_CF × K × 0.75 / 8) 的整数式在用得到的范围内与 JS 的双精度结果处处相同；
//   夜战对手的选择（chooseCFNightOpponent）：内核的得分式（× 10 的整数）在护卫 1~6 艘 × 5 档损伤的全部组合 × 主力有没有全灭上与引擎相同
let cfChecked = false;
const CF_AA_KMAX = 200;   // 固定击坠的整数式核对到 K = 2.00；敌联合舰队里对空 CI 的 K 超过它就拒绝
function cfSelfCheck(E) {
  if (cfChecked) return;
  const { combat: C, constants: CT } = E; const CFB = CT.CF_BATTLE;
  for (const role of ['main', 'escort']) {
    const m = CFB.aaModCF[role], m100 = Math.round(m * 100);
    // （只核对 K 是 0.05 的倍数、不超过 2.00 的：对空 CI 的 K 都是这样的值，最大 1.85。别的 K 有不同的点：1.16 × 1000、2.5 × 720、2.8 × 900）
    for (let K100 = 100; K100 <= CF_AA_KMAX; K100 += 5) for (let s = 0; s <= 1200; s++) {
      if (Math.floor((s * m * (K100 / 100) * 0.75) / 8) !== Math.floor((s * m100 * K100 * 3) / 320000)) throw unsupported(`敌联合舰队固定击坠的整数式与 JS 不同: 和 ${s} × Mod_CF ${m} × K ${K100 / 100}`);
    }
  }
  const NS = CFB.nightScore, thr = Math.round(NS.threshold * 10), hv = Math.round(NS.healthy * 10), cv = Math.round(NS.chuuha * 10), fv = Math.round(NS.flagAlive * 10);
  const mk = (d) => ({ hp: [40, 30, 20, 10, 0][d], maxHp: 40 });
  for (let d = 0; d <= 4; d++) if (C.dmgState(mk(d)) !== d) throw new Error('夜战对手的核对: 损伤档与预期不符');
  quiet(() => {
    for (let n = 1; n <= 6; n++) for (let code = 0; code < 5 ** n; code++) {
      const dv = []; let c = code; for (let i = 0; i < n; i++) { dv.push(c % 5); c = (c - dv[i]) / 5; }
      for (const mainAlive of [true, false]) {
        const eng = C.chooseCFNightOpponent([{ hp: mainAlive ? 5 : 0, maxHp: 10 }, { hp: 0, maxHp: 10 }], dv.map(mk));
        let mine;
        if (!mainAlive) mine = 'escort';
        else { let sc = dv[0] < 4 ? fv : 0; for (const d of dv) sc += d <= 1 ? hv : (d === 2 ? cv : 0); mine = sc >= thr ? 'escort' : 'main'; }
        if (eng !== mine) throw unsupported(`夜战对手的选择与内核的写法不一致（护卫各舰损伤 ${dv.join('')}，主力${mainAlive ? '还有' : '全灭'}：引擎 ${eng}，内核 ${mine}）`);
      }
    }
  });
  cfChecked = true;
}
// 让引擎真的打一场「这艘舰单舰对敌联合舰队」（主力、护卫各一艘没有武器的靶舰，我方单纵、敌方第四警戒航行序列、同航战），
// 核对它对联合舰队的昼战炮击（S_CF_DAYBASE / S_CF_DAYACC）与雷击（S_CF_TORPBASE / S_CF_TORPACC）：
//   昼战：对护卫的那一轮炮击里它的第一次攻击——不中时读命中率（没有弹着观测 / CI），再给一个「命中而不暴击」的随机数读伤害（观测倍率取事件里的）；
//   雷击：它的第一发（开幕或闭幕）。不能炮击 / 不能雷击的舰没有事件，跳过。对不上就报错。
function probeCfShip(E, ship, FP, off) {
  const { combat: C, constants: CT, equipBonuses: EB } = E; const I = C.__kc; const { FORMATIONS, STYPE, CAPS } = CT;
  const F1 = FORMATIONS[1], CFE = C.resolveEnemyCFFormation(14).escort, who = `我方 ${ship.name}`;
  const mkTgt = () => C.cloneShipForSortie({ name: '(probe)', stype: STYPE.DD, lv: 1, luck: 1, maxHp: 9999, hp: 9999, armor: 1, baseFp: 0, baseTorp: 0, baseEva: 0, baseAsw: 0, range: 0, equips: [] }, true);
  const tgt = mkTgt();
  const run = (u, pick) => {
    const a = { ...ship, hp: ship.maxHp, cond: 49, ammoPct: 100, fuelPct: 100, planes: (ship.maxPlanes || ship.planes).slice(), equips: (ship.equips || []).map((e) => ({ ...e })) };
    let got = null;
    quiet(() => withRandom(() => u, () => C.simulateBattle([a], [mkTgt()], { enemyEscort: [mkTgt()], allyFormation: 1, enemyFormation: 14, envRng: () => 0.2,
      onEvent: (ev) => { if (!got && ev.type === 'attack' && ev.attacker === a && pick(ev)) got = ev; } })));
    return got;
  };
  const hitPct = (accTerm, eva, prof) => Math.floor(Math.min(Math.max(accTerm - eva, 10), 96)) + prof + 1;
  const isShell = (ev) => ev.phase === 'shell' && ev.cat === 'shell', isTorp = (ev) => ev.cat === 'torp' && (ev.phase === 'otorp' || ev.phase === 'ctorp');
  // 昼战炮击
  let ev = run(0.9999, isShell);
  if (ev) {
    // （随机数 0.9999：弹着观测 / CI 不发动；命中率不到 100% 时不中。带熟练度命中的空母打回避 0 的靶舰命中率会超过 100%——那就直接命中）
    if (ev.isSpecial || ev.crit) throw new Error(`${who}: 对联合舰队的炮击探测与预期不符`);
    const isCvStyle = I.isCarrierStyleShelling(ship), fit = EB.calcFitGunBonus(ship, false);
    const prof = (C.isCarrier(ship) || I.isAoCarrierStyle(ship)) ? C.calcCarrierProfBonuses({ ...ship, planes: (ship.maxPlanes || ship.planes).slice() }, null).profAcc : 0;
    const acc = Math.floor((Math.floor(FP[off + K.S_CF_DAYACC] * 1.0) * F1.shellAcc * 1.0 + fit.accBonus) * (1.0 * 1.0));
    const want = hitPct(acc, C.calcEvasionTerm(tgt, CFE.shellEva, {}), prof);
    if (ev.hitRatePct !== want) throw new Error(`${who}: 编译层的对联合舰队炮击命中率与引擎不一致（引擎 ${ev.hitRatePct}，编译层 ${want}）`);
    // 伤害：给「命中而不暴击」的随机数（弹着观测 / CI 发动了的话命中率会变，按新的事件再试）
    let h = ev, ok = ev.hit && !ev.crit;
    for (let k = 0; k < 4 && !ok; k++) { if (!(h.critRatePct < h.hitRatePct)) break; h = run((h.critRatePct + h.hitRatePct) / 200, isShell); if (!h) break; ok = h.hit && !h.crit; }
    if (ok) {
      const fp = Math.floor(C.applyCap(FP[off + K.S_CF_DAYBASE] * F1.shell * 1.0 * 1.0 + fit.fpBonus, CAPS.DAY_SHELL));
      const wantD = Math.floor(fp * (h.postMult || 1) * 1.0 - 0.7);
      if (h.rawDamage !== wantD) throw new Error(`${who}: 编译层的对联合舰队炮击攻击力与引擎不一致（引擎的伤害 ${h.rawDamage}，编译层 ${wantD}${isCvStyle ? '，空母式' : ''}）`);
    }
  }
  // 雷击
  ev = run(0.9999, isTorp);
  if (ev) {
    if (ev.hit) throw new Error(`${who}: 对联合舰队的雷击探测与预期不符`);
    const power = C.applyCap(FP[off + K.S_CF_TORPBASE] * F1.torp * 1.0 * 1.0, CAPS.TORPEDO);
    const acc = Math.floor(Math.floor(Math.floor(FP[off + K.S_CF_TORPACC] + Math.floor(0.2 * power)) * 1.0) * F1.torpAcc * 1.0);
    const want = hitPct(acc, C.calcEvasionTerm(tgt, CFE.torpEva, { isTorp: true }), 0);
    if (ev.hitRatePct !== want) throw new Error(`${who}: 编译层的对联合舰队雷击命中率与引擎不一致（引擎 ${ev.hitRatePct}，编译层 ${want}）`);
    if (ev.critRatePct < ev.hitRatePct) {
      const h = run((ev.critRatePct + ev.hitRatePct) / 200, isTorp);
      if (h && h.hit && !h.crit && h.rawDamage !== Math.floor(Math.floor(power) - 0.7)) throw new Error(`${who}: 编译层的对联合舰队雷击攻击力与引擎不一致（引擎的伤害 ${h.rawDamage}，编译层 ${Math.floor(Math.floor(power) - 0.7)}）`);
    }
  }
}

// 探测地图的分歧函数：把 Math.random 换成给定的 u，二分出各出口的概率区间（只支持「至多取一次随机数、只依赖编成」的分歧）
function probeRoute(E, mapDef, cur, fleet, hq, visited) {
  const { combat: C, routeKit: RK } = E;
  const ctx = RK.makeRouteCtx ? RK.makeRouteCtx(mapDef, visited, null, null) : { visited };
  const at = (u) => { let n = 0; const r = withRandom(() => { n++; return u; }, () => mapDef.route(cur, fleet, hq, C.calcFleetLoS33, ctx)); if (n > 1) throw unsupported(`分歧 ${cur} 取了 ${n} 次随机数`); return r || null; };
  const G = 256; const pts = []; for (let i = 0; i <= G; i++) pts.push(Math.min(i / G, 1 - 2 ** -40));
  const vals = pts.map(at);
  const segs = []; let start = 0, curVal = vals[0];
  for (let i = 1; i <= G; i++) {
    if (vals[i] !== curVal) {
      let lo = pts[i - 1], hi = pts[i];
      for (let k = 0; k < 44; k++) { const mid = (lo + hi) / 2; if (at(mid) === curVal) lo = mid; else hi = mid; }
      segs.push({ next: curVal, lo: start, hi }); start = hi; curVal = vals[i];
    }
  }
  segs.push({ next: curVal, lo: start, hi: 1 });
  return segs;
}

let ptShipsCache = null;
// 节点类型 -> 内核的 ND_TYPE（没列出的 = 2：不战斗的经过点）
const NODE_TYPE = { battle: 0, boss: 1, night_start: 3, whirlpool: 4, air_raid: 5, aerial_battle: 6 };
// 第 9 块之一（续）：分歧状态表 rt（routes.js）上，每个战斗点在一场出击里最多被进入几次（取所有战斗点的最大值）。
// 照内核 k_sim_one 的走法：每步沿一条正概率的出口进一个状态（至多 14 步）；进到 Boss、死路（isDeadEnd）、不战斗的终点（isGoal）时出击结束——这些状态之后的边不算
// （routes.js 的状态表在这些节点本来就没有出口，这里再按节点的定义截断一次，免得状态表来自别处时误拒）；撤退是随机的（没有大破就继续走），不截断。
// 写法：对每个战斗点 X，g(状态, 步数) = 从这里往后 X 最多还进几次 =（这个状态是 X ? 1 : 0）+ max(各出口的 g(下一状态, 步数 + 1))，按（状态，步数）记忆化——
// 原来的写法枚举全部路径，合并过的状态 DAG 上路径数可以指数增长；现在是 O(战斗点数 × 状态数 × 15 × 出口数)
// 第 9 块之二（9b）：截断的条件照内核的结束条件收紧——Boss、isDeadEnd（任何类型）、类型 2（不战斗的经过点）上的 isGoal；战斗点 / 涡潮上的 isGoal 内核不结束，
// 原来对任何类型都截断会少数进入次数（偏向不安全）
function maxBattleVisits(rt, mapDef) {
  const nodeOf = (st) => (st.node === 'START' ? null : mapDef.nodes[st.node]);
  const term = (nd) => !!nd && (nd.type === 'boss' || !!nd.isDeadEnd || (!!nd.isGoal && NODE_TYPE[nd.type] == null));
  const battles = [...new Set(rt.states.filter((st) => { const nd = nodeOf(st); return !!(nd && BATTLE_NODE_TYPE[nd.type]); }).map((st) => st.node))];
  let worst = 0, where = '';
  for (const X of battles) {
    const memo = new Map();
    const g = (si, depth) => {
      const key = si * 16 + depth; if (memo.has(key)) return memo.get(key);
      const st = rt.states[si]; let best = 0;
      if (!term(nodeOf(st)) && depth < 14) for (const e of st.edges) if (e.to >= 0 && e.p > 0) { const v = g(e.to, depth + 1); if (v > best) best = v; }
      const v = (st.node === X ? 1 : 0) + best; memo.set(key, v); return v;
    };
    const c = g(0, 0); if (c > worst) { worst = c; where = X; }
  }
  return { worst, where };
}
const BATTLE_NODE_TYPE = { battle: 1, boss: 1, night_start: 1, air_raid: 1, aerial_battle: 1 };
// 第 9 块之二（9b）：分歧表的一行（RS_N 个数：所在节点（出击点 -1）、K_MAXEXIT ×（累计概率，下一状态；-1 = 无路）；最后一个出口的累计概率写 2）
function routeRow(nodeVal, edges, what) {
  if (edges.length > K.K_MAXEXIT) throw unsupported(`分歧 ${what} 出口 ${edges.length} > ${K.K_MAXEXIT}`);
  const r = [nodeVal]; let cum = 0;
  for (let k = 0; k < K.K_MAXEXIT; k++) { const e = edges[k]; if (e) { cum += e.p; r.push(k === edges.length - 1 ? 2 : cum, e.to); } else r.push(2, -1); }
  return r;
}
// 第 9 块之二：带撤退的配装什么时候会在有舰沉没之后再问分歧。舰只会在「开战时已经大破」的那一战里沉（击沉保护），带撤退时大破的僚舰（没有应急修理）
// 在战后就撤退了——除非那一点是 beforeGoal（大破照样进击）。所以只有「beforeGoal 的点 → 又一个 beforeGoal、之后还有出口的战斗点（在那里沉了也不撤退）」这种链
// 才会让带撤退的配装带着沉了的舰再问分歧；有这种链就同样按幸存舰展开（引擎自带的图里没有：beforeGoal 的点之后都是不战斗的终点）
// 第 9 块之三（9c）：原来只认「beforeGoal 战斗点 x → 紧挨着的 beforeGoal 战斗点 y」，漏了中间隔着不战斗的点的链：x（beforeGoal 战斗点，大破的僚舰不撤退）→ 一个或几个
// 不战斗、非终点的点（没有战斗就没有撤退判定，也不会沉）→ y（beforeGoal 战斗点，非 Boss、非死路、之后还有出口：在 y 沉了舰、因为 beforeGoal 不撤退，再问分歧时舰队少了舰）。
// 现在从每个 beforeGoal 的战斗状态出发，穿过不战斗的状态（rt 里有出口 = 非终点）往下找 y。y 必须是 beforeGoal：沉了的舰（hp <= 0）在引擎里算「没有应急修理的大破」
// （combat.js 的 anyUnprotectedTaiha），不是 beforeGoal 的战斗点之后一定撤退，不会再问分歧
function sunkRouteUnderRetreat(rt, mapDef, fromStart = false) {
  const nodeOf = (st) => (st.node === 'START' ? null : mapDef.nodes[st.node]);
  const isBattle = (nd) => !!(nd && BATTLE_NODE_TYPE[nd.type]);
  const isY = (st) => { const y = nodeOf(st); return !!(y && y.beforeGoal && isBattle(y) && y.type !== 'boss' && !y.isDeadEnd && st.edges.length > 0); };
  // 第 9 块之四（9d）：fromStart = 非满出发、有僚舰出发就大破——第一战就可能沉，所以链也可以从出击点开始（出击点 →（不战斗的点）→ 有出口的 beforeGoal 战斗点）
  return rt.states.some((st) => {
    const x = nodeOf(st);
    if (!(fromStart && st.node === 'START') && !(x && x.beforeGoal && isBattle(x))) return false;
    const seen = new Set(), stack = st.edges.filter((e) => e.to >= 0).map((e) => e.to);
    while (stack.length) {
      const si = stack.pop(); if (seen.has(si)) continue; seen.add(si);
      const ys = rt.states[si], y = nodeOf(ys);
      if (isBattle(y)) { if (isY(ys)) return true; continue; }   // 别的战斗点：链在这里断（那一战之后有撤退判定）
      if (ys.edges.length) for (const e of ys.edges) if (e.to >= 0) stack.push(e.to);   // 不战斗、非终点的点：接着往下找
    }
    return false;
  });
}
// 第 9 块之三（9c）：按幸存舰展开（routes.js 的 buildRouteTableMasks）之后，满编那一张（L_ROUTE）每个状态的出口。从（J 状态 0，原表 rt 状态 0）出发沿满编的出口联合遍历，
// 建「J 状态 → 原表状态」的对应：每个满编可达的 J 状态的出口照原表那个状态的顺序和概率（去向换成同一个节点的 J 状态），所以没有舰沉没的场次与不展开时逐场相同；
// 遍历不到的 J 状态才是「只有沉了舰才走得到」的（内核走到那里时一定已经换了表，满编那一行用不到，取 em[满编]）。
// 返回 { fullEdges: [每个 J 状态的出口], oldOf: [J 状态 → 原表状态（-1 = 只有沉舰可达）], sunkOnly: 只有沉舰可达的状态数 }；对不上（同一个 J 状态对应原表的两个状态、
// 满编的出口与原表不同）就抛错——这是编译层的错，不是 unsupported
function fullRouteEdges(rt, J) {
  const fk = J.masks.indexOf(J.fullMask);
  const oldOf = new Array(J.states.length).fill(-1), fullEdges = new Array(J.states.length).fill(null);
  oldOf[0] = 0; const stack = [0];
  while (stack.length) {
    const j = stack.pop(), so = oldOf[j], st = J.states[j], os = rt.states[so];
    if (st.node !== os.node) throw new Error(`分歧（按幸存舰展开）: 状态 ${j}（${st.node}）对应的原表状态是 ${os.node}`);
    const ed = os.edges.map((e) => {
      const x = st.em[fk].find((y) => (e.to < 0 ? y.to < 0 : y.to >= 0 && J.states[y.to].node === rt.states[e.to].node));
      if (!x || Math.abs(x.p - e.p) > 1e-9) throw new Error(`分歧（按幸存舰展开）: ${st.node} 满编的出口与原表不同`);
      return { p: e.p, to: x.to, so: e.to };
    });
    if (ed.length !== st.em[fk].length) throw new Error(`分歧（按幸存舰展开）: ${st.node} 满编的出口数与原表不同`);
    fullEdges[j] = ed.map((e) => ({ p: e.p, to: e.to }));
    for (const e of ed) {
      if (e.to < 0) continue;
      if (oldOf[e.to] < 0) { oldOf[e.to] = e.so; stack.push(e.to); }
      else if (oldOf[e.to] !== e.so) throw new Error(`分歧（按幸存舰展开）: 状态 ${e.to}（${J.states[e.to].node}）对应原表的两个状态 ${oldOf[e.to]} / ${e.so}`);
    }
  }
  let sunkOnly = 0;
  J.states.forEach((st, j) => { if (!fullEdges[j]) { fullEdges[j] = st.em[fk]; sunkOnly++; } });
  return { fullEdges, oldOf, sunkOnly };
}
// 触接机的判定顺序（rollContact：按命中降序稳定排序，同命中保持舰 / 格的顺序）。infos[i] = shipBlock 的返回值
function contactOrder(infos) {
  const c = [];
  infos.forEach((inf, i) => inf.planeSlots.forEach((p, k) => { if (p.flags & K.PF_CONTACT) c.push({ key: i * 8 + k, acc: p.e.acc || 0 }); }));
  c.sort((a, b) => b.acc - a.acc);
  if (c.length > K.K_MAXCT) throw unsupported(`触接机格 ${c.length} > ${K.K_MAXCT}`);
  const out = new Array(K.K_MAXCT).fill(-1);
  c.forEach((x, k) => { out[k] = x.key; });
  return out;
}
// 内核里用整数算的几条航空战公式，与 JS 引擎的双精度写法在用得到的范围内逐项相同（每个进程验一次）
let airChecked = false;
function airSelfCheck() {
  if (airChecked) return;
  for (let c = 0; c <= 255; c++) for (let a = 0; a <= 10; a++) for (let b = 0; b <= 10; b++) {
    if (Math.floor(c * (0.035 * a + 0.065 * b)) !== Math.floor((c * (7 * a + 13 * b)) / 200)) throw new Error(`敌方第一阶段击坠的整数式与 JS 不同: 机数 ${c}, ${a}, ${b}`);
  }
  for (const m of [112, 117, 120]) for (let P = 0; P <= 1200; P++) if (Math.floor(P * (m / 100)) !== Math.floor((P * m) / 100)) throw new Error(`触接倍率的整数式与 JS 不同: ${P} × ${m / 100}`);
  for (let a = 0; a <= 4000; a++) {   // calcFleetObsLoS：floor(√A + 0.1 × A)
    const q = Math.floor(a / 10), r = a - 10 * q; let m = Math.floor(Math.sqrt(a)); while ((m + 1) * (m + 1) <= a) m++; while (m * m > a) m--;
    if ((10 * (m + 1) - r) * (10 * (m + 1) - r) <= 100 * a) m++;
    if (q + m !== Math.floor(Math.sqrt(a) + 0.1 * a)) throw new Error(`观测索敌的整数式与 JS 不同: A = ${a}`);
  }
  airChecked = true;
}

// ---- 第 9 块之五（9e）：出击选项的清点（E3）----
// runMonteCarlo / simulateOneSortie / 服务器（server.js）/ 命令行（cli.js）/ 寻优器（optimizer.js、globalOptimizer.js 的 mcOptions）传给引擎的全部选项。
// 编译层对每个键要么支持（'ok'：口径同 JS）、要么只在运行层有意义（'run'：种子 / 场数 / 统计的汇总方式——与参数块无关，编译层不看），
// 要么遇到非默认值就抛 unsupported（函数：返回 null = 这个值可以，返回字符串 = 拒绝的理由）。表里没有的键一律拒绝（拼错的键、per-trial 的随机数流之类）。
// README「第 9 块之五（9e）做了什么」有同一张表（含默认值）。
const OPTION_TABLE = {
  hqLevel: 'ok', gaugePhase: 'ok', nightOnBoss: 'ok', retreatOnTaiha: 'ok', fullHpStart: 'ok', condOverride: 'ok', formation: 'ok', nodeFormations: 'ok',
  nightNodes: 'ok', routeChoices: 'ok', strongMaelstromProb: 'ok', subFleetSupplies: 'ok', underwayReplenishment: 'ok', assumeHqSub: 'ok', battleDetection: 'ok',
  resourceWeights: 'ok', bucketRule: 'ok', bucketMinutes: 'ok', bucketCost: 'ok', repairMinuteCost: 'ok', bucketCurve: 'ok', bucketMinMinutes: 'ok', bucketCvChuuha: 'ok', _timeRule: 'ok',
  lbas: 'ok', support: 'ok', metricTargets: 'ok',
  useEmpirical: 'ok', empiricalCompWeights: 'ok', compTable: 'ok', compModel: 'ok', compSmooth: 'ok', compAsOf: 'ok', compSource: 'ok',
  _pvp: 'ok',
  // 运行层：eng.run 的种子 / 场数；按场取记录；JS 的「按节点分流」（内核的随机数本来就按（种子，场次，节点）定根，分布与 JS 的任一种都相同）；
  // 试验分段（寻优器把一次评估拆成几段跑：内核按场次寻址，trial0 就是分段）；运输血条的「剩余 TP」只决定通关统计的口径；B 侧的逐场来源钩子
  trials: 'run', seed: 'run', collectTrials: 'run', nodeStreams: 'run', segFrom: 'run', segInit: 'run', segKeep: 'run', segStateOnly: 'run', tpLeft: 'run', _trialSource: 'run',
  // 剩余击沉数（第 9 块之六（9f）接上）：compileMap 照 runMonteCarlo 用 sortie.js 的 resolveGaugeLeft 校验（非法值照引擎抛 400）、定海域阶段（1 = final，>= 2 = pre），
  // 敌编成按 weightByGaugeLeft 重新加权 / 去掉（filterNodeComps → applyGaugeLeftWeights）、陆航的基地空袭发生率按 raid.byGaugeLeft（prepareLbas 的 gaugeLeft）
  gaugeLeft: 'ok',
  // runMonteCarlo 的内部标记：已经解析过的 routeChoices / 陆航 / 支援。编译层自己从 routeChoices / lbas / support 解析，不接受预先解析的对象
  _routeChoicesResolved: (v) => (!v ? null : '预先解析过的 routeChoices（_routeChoicesResolved；请直接给 routeChoices）'),
  _lbasPrep: (v) => (v === undefined ? null : '预先准备的陆航（_lbasPrep；请给 lbas）'),
  _supportPrep: (v) => (v === undefined ? null : '预先准备的支援舰队（_supportPrep；请给 support）'),
};
const LOADOUT_KEYS = new Set(['ships', 'formation', 'nodeFormations', 'lbas', 'support', 'fullHpStart', 'routeChoices', 'condOverride', '_pv']);
function checkOptions(opts) {
  for (const k of Object.keys(opts)) {
    if (opts[k] === undefined) continue;
    const r = OPTION_TABLE[k];
    if (r === undefined) throw unsupported(`不认识的出击选项 ${k}（编译层只接受 OPTION_TABLE 里的键）`);
    if (typeof r === 'function') { const why = r(opts[k]); if (why) throw unsupported(why); }
  }
}
function checkLoadout(lo, li) {
  for (const k of Object.keys(lo)) if (lo[k] !== undefined && !LOADOUT_KEYS.has(k)) throw unsupported(`配装 ${li}: 不认识的配装选项 ${k}`);
}
// 第 9 块之六（9f，F4）：演习（pvp_compile.js 的 compilePractice）的出击选项。口径同 compileBatch：表里没有的键一律拒绝；运行层的键（'run'）接受；
// hqLevel 接受（演习的对手是固定的玩家舰，参数块与它无关）；其余出击选项演习里没有意义（runPvp 不看它们）：只接受「不给」（undefined / null）或 runMonteCarlo 的默认值，别的值拒绝
// 第 9 块之七（9f 审查 R3）：「等价于不给」的值都接受——formation: 1（runMonteCarlo 的默认；演习的阵型照旧放在配装上 lo.formation）、gaugeLeft: ''、lbas / support: false、
// nightNodes: []、nodeFormations / routeChoices: {}；经验编成的键（useEmpirical 的两个值、empiricalCompWeights / compTable / compAsOf / compSource / compModel / compSmooth：
// 演习不抽敌编成，B 的 kernelSim.compileOpts 会注入 empiricalCompWeights）接受并忽略（PRACTICE_IGNORED：compilePractice 交给编译层之前去掉）。
// 所以演习入口可以直接复用普通出击的选项对象（只要那几个演习里没有意义的选项是默认值）
const PRACTICE_DEFAULTS = { gaugePhase: 'pre', nightOnBoss: true, retreatOnTaiha: true, fullHpStart: true, battleDetection: true, underwayReplenishment: true, assumeHqSub: false, formation: 1 };
const PRACTICE_IGNORED = new Set(['useEmpirical', 'empiricalCompWeights', 'compTable', 'compAsOf', 'compSource', 'compModel', 'compSmooth']);
const isEmptyPlain = (v) => v && typeof v === 'object' && (Array.isArray(v) ? v.length === 0 : Object.getPrototypeOf(v) === Object.prototype && Object.keys(v).length === 0);
const PRACTICE_NOOP = { gaugeLeft: (v) => v === '', lbas: (v) => v === false, support: (v) => v === false, nightNodes: isEmptyPlain, nodeFormations: isEmptyPlain, routeChoices: isEmptyPlain };
function checkPracticeOptions(opts) {
  for (const k of Object.keys(opts || {})) {
    const v = opts[k];
    if (v === undefined) continue;
    const r = OPTION_TABLE[k];
    if (r === undefined) throw unsupported(`不认识的出击选项 ${k}（编译层只接受 OPTION_TABLE 里的键）`);
    if (r === 'run' || k === 'hqLevel') continue;
    if (k === '_pvp') throw unsupported('演习: _pvp 是编译层内部用的选项');
    if (v === null || PRACTICE_IGNORED.has(k) || (Object.prototype.hasOwnProperty.call(PRACTICE_DEFAULTS, k) && v === PRACTICE_DEFAULTS[k]) || (PRACTICE_NOOP[k] && PRACTICE_NOOP[k](v))) continue;
    const what = k === 'formation' ? '演习的阵型请放在配装上（lo.formation）；出击选项 formation 只接受默认值 1' : `演习里没有出击选项 ${k} 的作用（只接受不给、默认值或等价于不给的值）`;
    { let j; try { j = JSON.stringify(v); } catch (e) { j = String(v); } throw unsupported(`${what}: ${k} = ${String(j).slice(0, 60)}${String(j).length > 60 ? '…' : ''}`); }
  }
}

// 第 9 块之六（9f，F6）：出击选项的快照——compileMap 把调用方的 opts 深拷贝后深冻结存进 mapCtx（之后改调用方的 opts 不影响 compileLoadouts）。
// 纯数据（对象 / 数组 / 原始值）逐层拷贝并冻结；keep 里的对象（S.NO_COMP_TABLE 之类靠身份判断的哨兵，本来就是冻结的）与函数（演习内部的 _pvp.prepOpponent）原样保留引用；
// 别的非纯数据（Set / Map / 类实例 / 类型数组）拒绝——出击选项都是 JSON（sortie.js 的 options、服务器的请求体）
function snapshotOpts(v, keep, where = 'opts', depth = 0) {
  if (v === null || typeof v !== 'object') return v;   // （原始值、函数）
  if (keep.has(v)) return v;
  if (depth > 32) throw unsupported(`出击选项 ${where} 嵌套过深`);
  if (Array.isArray(v)) return Object.freeze(v.map((x, i) => snapshotOpts(x, keep, `${where}[${i}]`, depth + 1)));
  const pr = Object.getPrototypeOf(v);
  if (pr !== Object.prototype && pr !== null) throw unsupported(`出击选项 ${where} 不是纯数据（${(v.constructor && v.constructor.name) || '对象'}）`);
  const o = {};
  for (const k of Object.keys(v)) o[k] = snapshotOpts(v[k], keep, `${where}.${k}`, depth + 1);
  return Object.freeze(o);
}
// 深冻结编译层自己建的对象（mapCtx 里的表、敌舰的克隆、陆航 / 支援的地图级数据；里面的 Set 由调用方先换成冻结的数组）。类型数组冻结不了（MP 另用 getter 给拷贝）
function deepFreeze(v, seen = new Set()) {
  if (v === null || typeof v !== 'object' || seen.has(v) || ArrayBuffer.isView(v)) return v;
  seen.add(v);
  for (const k of Object.keys(v)) deepFreeze(v[k], seen);
  return Object.freeze(v);
}

// ---- 第 9 块之五（9e）：我方舰的静态块（shipBlock）缓存（E6）；第 9 块之六（9f）：F7 哨兵的断言、F8 按字节计的上限；第 9 块之八（9h）：试跑 + 可疑时重跑 ----
// 键 = 舰对象（cloneShipForSortie 之后、markAmagiriPt / 士气覆盖 / 站位 / 旗舰标志都已写上）的完整序列化 + 站位 + 舰队艘数；
// shipBlock 读到的地图上下文（maxEnemySlot / airRaw / airMults / hasPt / instTargets / evx / arKinds / northern / hasCF / practice / useEmpirical）都由 mapCtx 定，
// 所以缓存挂在 mapCtx 上（WeakMap：上下文没了缓存跟着释放）。缓存的内容 = 块的值（S_N 个）+ 它往表池里 put 的条目序列（值、去重键）+ 加过的 notes + 返回值的模板；
// 命中时按同样的顺序对当前配装的表池重放 put（偏移、去重由当前表池给出），再把块里存偏移的那几格换成重放得到的偏移。
// 哪几格存偏移：没命中时让 shipBlock 拿到的 put 返回值是一个哨兵（2^50 + 序号），调用后找出等于哨兵的格（再换回真偏移）。舰对象在调用前后序列化不同
// （shipBlock 改了它）、含函数 / 类实例 / 循环引用、规模过大时不缓存。
// 「可疑的数」的处理（第 9 块之六 F7 的断言，第 9 块之八（9h，9g 审查 Q2）改成「重跑、不缓存」；缓存开 / 关结果逐字节相同）：
//   没命中时先试跑（put 只记下、不写真表池，返回哨兵）。试跑结果里块的格（正好是哨兵的除外）/ put 的值 / 返回值里只要有 |v| >= 2^40 的数，
//   或某个哨兵在块里没出现 / 出现不止一次（偏移没存或做了运算），就把块恢复、用真表池重跑 sbFn，以重跑的结果为准、这一艘不缓存（shipCacheStats 的 big）。
//   没有可疑的数时把记下的 put 按原顺序交给真表池、哨兵换成真偏移（与缓存关时同样的表池内容与偏移）。sbFn 改了舰对象、又需要重跑时报错（不能安全地做两次）。
// 第 9 块之六（9f，F8）上限按字节计：每个条目 = 键（UTF-16，2 字节 / 字符）+ 去重键 + 存的数（8 字节 / 个）+ 固定开销（ENTRY_OVERHEAD，按实测定），
// 每个 mapCtx 超过上限（默认 64 MB；环境变量 KCSIM_SHIPCACHE_MB，旧的 KCSIM_SHIPCACHE_MAX（数的个数）仍认、按 × 8 字节换算）就整个清空。
const SHIP_CACHE = new WeakMap();   // mapCtx -> { map: Map(键 -> 条目), bytes: 估计的字节数, nums: 已存的数的个数, hits, misses, skipped, big }
const SHIP_CACHE_BYTES = Number(process.env.KCSIM_SHIPCACHE_MB) > 0 ? Number(process.env.KCSIM_SHIPCACHE_MB) * 1048576
  : (Number(process.env.KCSIM_SHIPCACHE_MAX) > 0 ? Number(process.env.KCSIM_SHIPCACHE_MAX) * 8 : 64 * 1048576);
const ENTRY_OVERHEAD = 1800, PUT_OVERHEAD = 120;   // （字节：Map 的槽、条目对象、Float64Array 的头、patch / info 的小数组；out\block9f_logs\cache_mem9f.js 实测：600 / 120 时实测是估计的 1.13 倍，加大到估计略高于实测）
// 第 9 块之七（9f 审查 R2）：哨兵 = 2^50 + 序号 × 2^20（间隔大，「偏移 + 1」落不到别的哨兵上）。第 9 块之八：|v| >= 2^40 而不是正好的哨兵一律算可疑（见上）
const SENT = 2 ** 50, SENT_STEP = 2 ** 20, SENT_NEAR = 2 ** 40;
const sentIndex = (v) => { const d = v - SENT; return Number.isInteger(d / SENT_STEP) && d >= 0 ? d / SENT_STEP : -1; };
// 第 9 块之八（9h，9g 审查 Q2）：返回值里有 |v| >= 2^40 的数（含 NaN / ±Infinity）或嵌套太深看不全——试跑的结果不可信，重跑、不缓存
function infoHasBig(v, depth = 0) {
  if (typeof v === 'number') return !(Math.abs(v) < SENT_NEAR);
  if (!v || typeof v !== 'object') return false;
  if (depth > 4) return true;
  for (const k of Object.keys(v)) { if (k === 'e') continue; if (infoHasBig(v[k], depth + 1)) return true; }
  return false;
}
function shipCacheOf(mapCtx) {
  let c = SHIP_CACHE.get(mapCtx);
  if (!c) { c = { map: new Map(), bytes: 0, nums: 0, hits: 0, misses: 0, skipped: 0, big: 0 }; SHIP_CACHE.set(mapCtx, c); }
  return c;
}
function shipCacheStats(mapCtx) { const c = SHIP_CACHE.get(mapCtx); return c ? { entries: c.map.size, bytes: c.bytes, nums: c.nums, hits: c.hits, misses: c.misses, skipped: c.skipped, big: c.big, maxBytes: SHIP_CACHE_BYTES } : null; }
function clearShipCache(mapCtx) { const c = SHIP_CACHE.get(mapCtx); if (c) { c.map.clear(); c.nums = 0; c.bytes = 0; } }
const NC = Symbol('不可缓存');
// Field names repeat across every ship and every slot. Cache only their
// encoded spelling, never the values or mutable object identities.
const encodedFields = new Map();
function fieldPrefix(k) {
  let prefix = encodedFields.get(k);
  if (prefix === undefined) {
    prefix = JSON.stringify(k) + ':';
    if (encodedFields.size < 512 && k.length <= 128) encodedFields.set(k, prefix);
  }
  return prefix;
}
function serKey(v, depth, out) {
  switch (typeof v) {
    case 'number': out.push(Object.is(v, -0) ? 'n-0' : 'n' + v); return;
    case 'string': out.push(JSON.stringify(v)); return;
    case 'boolean': out.push(v ? 'T' : 'F'); return;
    case 'undefined': out.push('U'); return;
    case 'bigint': out.push('b' + v); return;
    case 'object': {
      if (v === null) { out.push('N'); return; }
      if (depth > 6) throw NC;
      if (Array.isArray(v)) {
        if (Object.keys(v).length !== v.length) throw NC;   // （带额外属性 / 空洞的数组）
        out.push('['); for (const x of v) { serKey(x, depth + 1, out); out.push(','); } out.push(']'); return;
      }
      const pr = Object.getPrototypeOf(v);
      if (pr !== Object.prototype && pr !== null) throw NC;   // （Set / Map / 类实例 / 类型数组：不缓存）
      if (Object.getOwnPropertySymbols(v).length) throw NC;
      out.push('{');
      for (const k of Object.keys(v)) { out.push(fieldPrefix(k)); serKey(v[k], depth + 1, out); out.push(','); }
      out.push('}'); return;
    }
    default: throw NC;   // 函数 / Symbol
  }
}
function shipKeyOf(ship) { const out = []; try { serKey(ship, 0, out); } catch (e) { if (e === NC) return null; throw e; } return out.join(''); }
// sbFn：测试用（out\block9f_logs\opts_check9f.js 的 F7 一节、out\block9g_logs\review9f_check9g.js 换成假的 shipBlock 核对断言）；平时就是 shipBlock
function shipBlockCached(cache, E, ship, slotPos, out, off, ctx, sbFn = shipBlock) {
  if (!cache) return sbFn(E, ship, slotPos, out, off, ctx);
  const sk = shipKeyOf(ship);
  if (sk == null) { cache.skipped++; return sbFn(E, ship, slotPos, out, off, ctx); }
  const key = slotPos + '|' + ctx.fleetLen + '|' + sk;
  const hit = cache.map.get(key);
  const eqs = ship.equips || [];
  if (hit) {
    cache.hits++;
    const rels = hit.puts.map((p) => ctx.pool.put(p.values, p.key));
    out.set(hit.block, off);
    for (const [k, j] of hit.patch) out[off + k] = rels[j];
    for (const n of hit.notes) ctx.notes.add(n);
    return { planeSlots: hit.info.planeSlots.map((p) => ({ ...p, e: eqs[p.i] })), fleetAA: hit.info.fleetAA, ncv: hit.info.ncv, isCv: hit.info.isCv };
  }
  cache.misses++;
  // 第 9 块之八（9h，9g 审查 Q2）：没命中时先「试跑」一次——put 只记下来、不写真表池（返回哨兵），notes 也先记在旁边。试跑的结果里只要有可疑的数
  // （块里除了「正好是哨兵」的格以外、put 的值里、返回值里出现 |v| >= 2^40 的数；或者某个哨兵在块里没出现 / 出现不止一次），就把块恢复原样、
  // 用真表池 / 真 notes 重跑一次 sbFn，以重跑的结果为准、不缓存——与缓存关时逐字节相同（表池只被重跑写一次）。原来只在「离 2^50 不到 2^40」时报错、
  // 其余 >= 2^49 的当普通大数留着：偏移做了乘法 / 移位（2a、a / 2、1.25a、a / 4 ……）时会落在这两段之外，缓存开 / 关静默不同（out\block9h_logs\r2_mul9h.js）。
  // 没有可疑的数时把记下的 put 按原顺序交给真表池（偏移、去重与缓存关时一样由真表池给出），块里的哨兵换成真偏移，notes 并进真 notes。
  // 前提（缓存关时也成立）：sbFn 除了表池 / notes 之外的副作用（ctx.stat 的 max / 置真 / 集合加入）做两次与做一次相同；sbFn 改了舰对象时不能重跑——那种情形报错。
  const puts = [], noteLog = [], realPool = ctx.pool, realNotes = ctx.notes, noteSet = new Set();
  let susp = false;
  const isBig = (v) => typeof v === 'number' && !(Math.abs(v) < SENT_NEAR);   // （NaN / ±Infinity 也算可疑：照缓存关的写法重跑）
  const ctx2 = { ...ctx,
    pool: { put(values, k) {
      for (let q = 0; q < values.length; q++) if (isBig(values[q])) susp = true;
      puts.push({ values, key: k }); return SENT + (puts.length - 1) * SENT_STEP;
    } },
    notes: { add(n) { noteLog.push(n); noteSet.add(n); return this; }, has: (n) => realNotes.has(n) || noteSet.has(n) } };
  const saved = Float64Array.from(out.subarray(off, off + K.S_N));
  let info = sbFn(E, ship, slotPos, out, off, ctx2);
  const sentSlots = [], used = new Int32Array(puts.length);
  for (let k = 0; k < K.S_N; k++) {
    const v = out[off + k];
    if (!isBig(v)) continue;
    const j = sentIndex(v);
    if (j >= 0 && j < puts.length) { sentSlots.push([k, j]); used[j]++; continue; }
    susp = true;
  }
  for (let j = 0; j < puts.length; j++) if (used[j] !== 1) susp = true;
  if (infoHasBig(info)) susp = true;
  if (susp) {
    if (shipKeyOf(ship) !== sk) throw new Error(`舰块缓存: ${ship.name} 的 shipBlock 改了舰对象、试跑的结果里又有可疑的大数（不能重跑：编译层的写法变了，舰块缓存需要更新）`);
    out.set(saved, off);
    info = sbFn(E, ship, slotPos, out, off, ctx);
    cache.big++; cache.skipped++; return info;
  }
  const patch = [];
  for (const p of puts) p.rel = realPool.put(p.values, p.key);
  for (const [k, j] of sentSlots) { out[off + k] = puts[j].rel; patch.push([k, j]); }
  for (const n of noteLog) realNotes.add(n);
  // 能不能存：shipBlock 没有改舰对象、返回值的飞机格都指向这艘舰自己的装备
  if (shipKeyOf(ship) !== sk || !info.planeSlots.every((p) => p.e === eqs[p.i])) { cache.skipped++; return info; }
  let nums = K.S_N, bytes = ENTRY_OVERHEAD + 2 * key.length + 8 * K.S_N;
  for (const p of puts) { nums += p.values.length; bytes += PUT_OVERHEAD + 8 * p.values.length + (typeof p.key === 'string' ? 2 * p.key.length : 0); }
  for (const n of noteLog) bytes += 2 * String(n).length;
  if (cache.bytes + bytes > SHIP_CACHE_BYTES) { cache.map.clear(); cache.nums = 0; cache.bytes = 0; }
  cache.map.set(key, { block: Float64Array.from(out.subarray(off, off + K.S_N)), puts: puts.map((p) => ({ values: Float64Array.from(p.values), key: p.key })), patch, notes: noteLog,
    info: { planeSlots: info.planeSlots.map((p) => ({ ...p, e: null })), fleetAA: info.fleetAA, ncv: info.ncv, isCv: info.isCv } });
  cache.nums += nums; cache.bytes += bytes;
  return info;
}

// 第 9 块之五（9e）：经验编成的选项在编译层这份引擎里的等价写法。
//   - compTable：empiricalCompWeights 的别名（服务器 / worker 里 setActiveCompTable 装的表、寻优器的 compTbl 都是「解析好的表」，直接给它）；两个都给且不是同一个对象时拒绝
//   - NO_COMP_TABLE 哨兵（「解析过、没有表」）：别的那份引擎的哨兵（{ noCompTable: true }）换成这份的 S.NO_COMP_TABLE
//   - compModel 是别的那份引擎 resolveCompModel 的结果（这份的 WeakMap 里没有它，compModelOptsFrom 会把它当成模型名、抛 400）：按它的全部参数
//     （model / kernel / bandwidth / tau / tauRates / tauRatesCap / rateNDefault / hqBand）再交给这份的 resolveCompModel——参数一个不少，解析结果的取值与原对象相同
function empOptsOf(S, opts) {
  let eo = opts;
  if (opts.compTable !== undefined) {
    if (opts.empiricalCompWeights !== undefined && opts.empiricalCompWeights !== opts.compTable) throw unsupported('compTable 与 empiricalCompWeights 都给了、又不是同一张表');
    eo = { ...eo, empiricalCompWeights: opts.compTable };
  }
  const w = eo.empiricalCompWeights;
  if (w && typeof w === 'object' && w !== S.NO_COMP_TABLE && w.noCompTable === true && Object.keys(w).length === 1) eo = { ...eo, empiricalCompWeights: S.NO_COMP_TABLE };
  const m = eo.compModel;
  if (m && typeof m === 'object' && !Array.isArray(m)) {
    const KEYS = ['model', 'kernel', 'bandwidth', 'tau', 'tauRates', 'tauRatesCap', 'rateNDefault', 'hqBand'];
    if (!KEYS.every((k) => k in m) || Object.keys(m).some((k) => !KEYS.includes(k))) throw unsupported('compModel 是对象但不是 resolveCompModel 的解析结果（键 ' + Object.keys(m).join(', ') + '）');
    if (eo.compSmooth != null) throw unsupported('compModel 已经是解析好的模型，又给了 compSmooth');
    const mo = {}; for (const k of KEYS) mo[k] = m[k];
    eo = { ...eo, compModel: m.model, compSmooth: mo };   // （compModelOptsFrom = { ...compSmooth, model }，再经 resolveCompModel：取值与 m 相同）
  }
  return eo;
}

// ---- 编译一张图：compileMap(mapDef, opts) -> 地图上下文（第 9 块之五（9e）：从原来的 compileBatch 拆出来）----
// 只取决于（地图，出击选项）：地图参数块 MP（含敌舰的表池）、各节点的敌编成、地图级的陆航 / 支援数据、敌舰编出来的几个统计量（stat）等。
// 返回的上下文是只读的：compileLoadouts 只读它（写的只有它自己的 notes 拷贝、配装参数块、配装的表池；舰块缓存挂在 WeakMap 里，不在上下文上）。
// mpHash = MP（单精度，交给内核的那一份）的 SHA-256：同一张图、同一组选项得到同一个值，可以当引擎缓存的键。
function compileMap(mapDef, opts0 = {}) {
  const E = loadEngine();
  const { combat: C, constants: CT, sortie: S, special: SA, maps } = E;
  checkOptions(opts0);   // 第 9 块之五（9e）：出击选项一律核对——支持的照用，不支持的非默认值抛 unsupported，不认识的键也抛（见 OPTION_TABLE）
  // 第 9 块之六（9f，F6）：mapCtx 存的是出击选项的快照（深拷贝 + 深冻结），之后改调用方的 opts 不影响 compileLoadouts。经验编成的几个键先按 empOptsOf 规整
  // （别的那份引擎的 compModel 解析结果 → 模型名 + 参数、NO_COMP_TABLE → 这份的哨兵（按身份保留）、compTable → empiricalCompWeights）再拷贝；
  // 表与模型的解析仍用调用方原来的对象（eo0：引擎按表的身份缓存，结果与拷贝相同）
  const eo0 = empOptsOf(S, opts0);
  const { compTable: _ct, ...eoRest } = eo0;
  // 第 9 块之七（9f 审查 R1）：运行层的键（OPTION_TABLE 里的 'run'：种子 / 场数 / 试验分段……）与参数块无关，不进快照（segInit 里有类型数组，原来会被误判成「不是纯数据」）；
  // （R4）经验编成表按身份保留、不深拷贝（整张表很大，compileLoadouts 也不读快照里的这份）
  for (const k of Object.keys(eoRest)) if (OPTION_TABLE[k] === 'run') delete eoRest[k];
  const keep = new Set([S.NO_COMP_TABLE]);
  if (eoRest.empiricalCompWeights && typeof eoRest.empiricalCompWeights === 'object') keep.add(eoRest.empiricalCompWeights);
  let opts = snapshotOpts(eoRest, keep);
  // 第 9 块之六（9f，F1）：剩余击沉数 gaugeLeft，照 runMonteCarlo（sortie.js:1825-1827）：resolveGaugeLeft 校验（没有按击沉数计的血条 / 不在 1~kills / 与明确给的 phase 矛盾 → 照引擎抛 400），
  // 定海域阶段（1 = final，>= 2 = pre；没给 phase 时跟着它）；空字符串 = 不给。之后整张图（敌编成的权重、分歧、陆航的空袭发生率）都用解析后的值
  const glRun = opts.gaugeLeft != null && opts.gaugeLeft !== '' ? S.resolveGaugeLeft(mapDef, opts.gaugeLeft, opts.gaugePhase) : null;
  if (glRun) opts = Object.freeze({ ...opts, gaugeLeft: glRun.gaugeLeft, gaugePhase: glRun.gaugePhase });
  else if (opts.gaugeLeft !== undefined) { const { gaugeLeft: _g, ...rest } = opts; opts = Object.freeze(rest); }
  const hq = opts.hqLevel || 100, gaugePhase = opts.gaugePhase || 'pre';
  // 第 9 块之五（9e）：经验编成 / 经验校准（useEmpirical）。默认照 runMonteCarlo：options.useEmpirical !== false（不给就是 true）。
  // 表与模型用 sortie.js 同一套函数解析、每次编译解析一次（同 runMonteCarlo：resolveCompTableForOptions（empiricalCompWeights > compAsOf / compSource > 进程默认）、
  // 「解析了但没有表」记成 NO_COMP_TABLE、resolveCompModel(compModelOptsFrom(opts), 表)）；useEmpirical = false 时给了 compModel 只核对不用（同 runMonteCarlo）。
  // 演习不抽敌编成（对手是玩家舰，经验校准也只对深海舰）：不解析
  const useEmpirical = !opts._pvp && opts.useEmpirical !== false;
  let empComp = null, empModel = null, empTbl = null;
  // （寻优器 / 服务器在自己的那份引擎里解析好的对象（compModel 的解析结果、NO_COMP_TABLE 哨兵）交过来时，在编译层这份引擎里不认得：empOptsOf 换成等价的写法）
  const eo = eo0;
  if (useEmpirical) {
    const raw = S.resolveCompTableForOptions(eo);
    empTbl = S.isNoCompTable(raw) ? null : raw;
    empComp = empTbl || S.NO_COMP_TABLE;
    empModel = S.resolveCompModel(S.compModelOptsFrom(eo), empTbl);
  } else if (!opts._pvp && opts.compModel != null) S.resolveCompModel(S.compModelOptsFrom(eo), null);   // （只核对：无效的 compModel 照引擎抛 400）
  // 第 5 块：北方海域（sortie.js 的 isNorthernMap：带北方迷彩的我方舰装甲 +3）、史实补正（mapDef.historicalBonus[节点]）都进参数块
  const northern = typeof mapDef.id === 'string' && mapDef.id.startsWith('3-');
  const I = C.__kc;
  const nodeIds = Object.keys(mapDef.nodes);
  if (nodeIds.length > K.K_MAXNODES) throw unsupported(`节点数 ${nodeIds.length} > ${K.K_MAXNODES}`);
  const nodeIdx = Object.fromEntries(nodeIds.map((id, i) => [id, i]));

  // 地图参数块
  // 第 8 块（下之二）：演习（pvp_compile.js 的 compilePractice 经 opts._pvp 调进来）：地图是「出击点 -> P（Boss）」，P 的唯一敌编成是对手（玩家舰，
  // 引擎 pvp.js 的 prepOpponent），对手的阵型 / 进不进夜战 / 我方开战时的 HP 按配装给（lo._pv，写进 L_PVP）
  const PV = opts._pvp || null;
  if (PV && (nodeIds.length !== 1 || mapDef.nodes[nodeIds[0]].type !== 'boss')) throw new Error('演习: 地图应当只有一个 Boss 节点');
  // 第 9 块之四（9d）：击沉目标（出击选项 metricTargets：sortie.js 的 compileMetricTargets，同一套校验——scope 无效照引擎抛 400）。只取 stypes（任意敌方舰种的集合，整批共用）：
  // 编译层给舰种在集合里的敌舰打 S_KTGT，内核按道中 / Boss 战分别数「结束时 hp <= 0」的带标志敌舰（输出记录第 27 个字）；scope 由 JS 一侧从两个数合成。
  // nodes（节点胜利 / 到达）不在这里：由第 5~8 个字的各节点评价、第 3 / 4 个字的到达位图得出
  const mtC = PV ? null : S.compileMetricTargets(opts.metricTargets, mapDef);
  const ktSet = mtC && mtC.hasKills ? mtC.stypes : null;
  // 第 9 块之六（9f，F1）：按剩余击沉数直接用 KCNav 分级出现率、不混合经验编成的节点（nodeDrawPool 的 glNode；JS 的结果里是到过的这些节点 gaugeLeftCompNodes + notes 里的一句说明）
  const glNodes = [];
  const pools = nodeIds.map((id) => {
    const node = mapDef.nodes[id];
    if (PV) return [{ ships: PV.enemyDefs.map((d) => d.masterId), weight: 1, formation: 1 }];
    if (node.type === 'empty' || node.type === 'resource' || node.type === 'whirlpool') return [];
    if (!BATTLE_NODE_TYPE.hasOwnProperty(node.type)) throw unsupported(`节点 ${id} 类型 ${node.type}`);
    if (node.unsupported) throw unsupported(`节点 ${id} 的特殊规则`);
    const { pool, glNode } = S.nodeDrawPool(mapDef.id, id, node.comps || [], hq, gaugePhase, opts, useEmpirical, empComp, empModel, node);
    if (glNode) glNodes.push(id);
    if (!pool.length) throw unsupported(`节点 ${id} 没有敌编成`);
    return pool;
  });
  const nComps = pools.reduce((a, p) => a + p.length, 0);
  const wpNodes = nodeIds.filter((id) => mapDef.nodes[id].type === 'whirlpool');
  const WP_N = 2 * 7 * K.K_UMAX;   // 涡潮损失表：[强 / 弱][带电探舰数 0~6][现有单位数 0~K_UMAX-1]
  const MP = new Float64Array(K.M_COMPS + nComps * K.C_N + wpNodes.length * WP_N);   // 先用双精度算好，交给内核时再转成 float
  MP[K.M_OPT_UR] = opts.underwayReplenishment === false || PV ? 0 : 1;   // （演习没有洋上补给）
  MP[K.M_PVP] = PV ? 1 : 0;
  MP[K.M_NNODES] = nodeIds.length;
  let acc = 0; CT.ENGAGEMENTS.forEach((e, i) => { acc += e.prob; MP[K.M_ENG + 2 * i] = acc; MP[K.M_ENG + 2 * i + 1] = e.mod; });
  // 第 7 块：阵型表 K_NFORM 行。1~6 = 单舰队的阵型（6 = 警戒阵）；7~10 = 敌联合舰队的阵型 11~14（主力 / 护卫是同一组数）；
  // 11 = 我方梯形阵对敌联合舰队（allyFormVsCF：别的阵型对联合舰队不变）。这张图里有没有敌联合舰队、用到哪几种联合舰队阵型：
  const cfComps = pools.flat().filter((c) => c && c.escort);
  const hasCF = cfComps.length > 0;
  const cfFormIds = [...new Set(cfComps.flatMap((c) => (c.formations && c.formations.length ? c.formations : [c.formation])))];
  for (const f of cfFormIds) if (!(f >= 11 && f <= 14) || !CT.ENEMY_CF_FORMATIONS[f]) throw unsupported(`敌联合舰队的阵型 ${f}`);
  const formRows = new Array(K.K_NFORM + 1).fill(null);   // [行号] = { F: 引擎的阵型对象, id: 引擎的编号, side: 哪一侧会用它防守 }
  for (let f = 1; f <= 6; f++) formRows[f] = { F: CT.FORMATIONS[f], id: f, sides: ['ally', 'enemy'], used: true };
  for (let f = 11; f <= 14; f++) {
    const cfE = C.resolveEnemyCFFormation(f);
    if (JSON.stringify(cfE.main) !== JSON.stringify(cfE.escort)) throw unsupported(`敌联合舰队阵型 ${f} 的主力 / 护卫补正不同（内核用同一行）`);
    formRows[f - 4] = { F: cfE.main, id: f, sides: ['enemy'], used: cfFormIds.includes(f) };
  }
  for (let f = 1; f <= 6; f++) if (f !== 4 && C.allyFormVsCF(CT.FORMATIONS[f]) !== CT.FORMATIONS[f]) throw unsupported(`我方阵型 ${f} 对敌联合舰队另有补正（内核只做了梯形阵的）`);
  formRows[11] = { F: C.allyFormVsCF(CT.FORMATIONS[4]), id: 4, sides: ['ally'], used: hasCF };
  // 回避补正：单舰队的 5 种阵型各占一列（S_EVA_*）；别的阵型的回避补正与其中某一列相同就共用，否则用备用列（S_EVX，每一侧每种一列）
  const evx = { ally: {}, enemy: {} };
  const EVA_KIND = [['shell', (F) => F.shellEva, K.S_EVA_SHELL, 0, K.FM_EC_SHELL], ['torp', (F) => F.torpEva, K.S_EVA_TORP, 1, K.FM_EC_TORP],
    ['night', (F) => F.nightEva || 1.0, K.S_EVA_NIGHT, 2, K.FM_EC_NIGHT], ['asw', (F) => F.aswEva || F.shellEva, K.S_EVA_ASW, 4, K.FM_EC_ASW]];
  if (!ptShipsCache) ptShipsCache = Object.values(maps.ENEMIES).filter((e) => C.isPtBoat({ ...e, isEnemy: true })).map((e) => C.cloneShipForSortie(e, true)).filter((s) => C.isPtBoat(s));
  const ptShips = ptShipsCache;
  if (!ptShips.length) throw new Error('敌舰数据里找不到 PT 小鬼群（阵型表的 PT 回避列靠它们核对）');
  for (let r = 1; r <= K.K_NFORM; r++) {
    const { F, id, sides, used } = formRows[r], b = K.M_FORM + (r - 1) * K.FM_N;
    MP[b + K.FM_SHELL] = F.shell; MP[b + K.FM_SHELLACC] = F.shellAcc; MP[b + K.FM_TORP] = F.torp; MP[b + K.FM_TORPACC] = F.torpAcc;
    MP[b + K.FM_NIGHT] = F.night; MP[b + K.FM_NIGHTACC] = F.nightAcc || 1.0; MP[b + K.FM_FLAGPROT] = C.getFlagshipProtectionRate(F);
    // 第 9 块之一：舰队防空的阵型补正 × 100（两位小数；内核 floor(和 × 补正) = (和 × 补正100) / 100，数学上的精确值，没有 255 的上限）
    if (Math.abs(Math.round(F.fleetAA * 100) - F.fleetAA * 100) > 1e-9) throw new Error(`阵型 ${id} 的舰队防空补正 ${F.fleetAA} 不是两位小数`);
    MP[b + K.FM_FLEETAA] = Math.round(F.fleetAA * 100);
    MP[b + K.FM_ASW] = F.asw; MP[b + K.FM_ASWACC] = F.aswAcc; MP[b + K.FM_ASWEVAPOST] = F.aswEvaPost || 1.0;
    for (const [kind, get, sBase, xi, fm] of EVA_KIND) {
      const v = get(F);
      let col = -1;
      for (let c = 1; c <= 5 && col < 0; c++) if (get(CT.FORMATIONS[c]) === v) col = sBase + c - 1;
      if (r <= 5 && col !== sBase + r - 1 && get(CT.FORMATIONS[r]) !== v) throw new Error('阵型表: 回避列的映射不对');
      if (r <= 5) col = sBase + r - 1;   // （单舰队的 5 种阵型：各用自己的那一列，与原来逐位相同）
      if (col < 0 && used) {
        for (const sd of sides) { if (evx[sd][kind] != null && evx[sd][kind] !== v) throw unsupported(`回避补正的备用列不够（${kind}：${evx[sd][kind]} 与 ${v}）`); evx[sd][kind] = v; }
        col = K.S_EVX + xi;
      }
      if (col < 0) col = sBase;   // （这张图用不到的阵型：随便指一列）
      MP[b + fm] = col;
      if (kind === 'night') MP[b + K.FM_EC_NIGHTSL] = col === K.S_EVX + 2 ? K.S_EVX + 3 : K.S_EVA_NIGHT_SL + (col - K.S_EVA_NIGHT);
    }
    // PT 回避（getPtEvasion 按引擎的阵型编号）：找一列在全部 PT 小鬼群上都与它相同的
    let pc = -1;
    for (let c = 1; c <= 5 && pc < 0; c++) if (ptShips.every((p) => C.getPtEvasion(p, c) === C.getPtEvasion(p, id))) pc = c;
    if (r <= 5) pc = r;
    if (pc < 0) { if (used) throw unsupported(`阵型 ${id} 的 PT 回避与单舰队的 5 种阵型都不同`); pc = 1; }
    MP[b + K.FM_EC_PT] = K.S_PT_EVA + pc - 1;
  }
  // 第 7 块：警戒阵攻击方的常数（让引擎真的打一次核对过）、敌联合舰队的常数（CF_BATTLE）
  {
    const VG = vanguardConsts(E);
    [VG.main, VG.guard].forEach((v, k) => { const b = K.M_VG + k * K.VG_N; MP[b + K.VG_SHELL] = v.shell; MP[b + K.VG_SHELLACC] = v.shellAcc; MP[b + K.VG_TORPACC] = v.torpAcc; MP[b + K.VG_ASW] = v.asw; MP[b + K.VG_ASWACC] = v.aswAcc; MP[b + K.VG_NIGHT] = v.night; MP[b + K.VG_NIGHTACC] = v.nightAcc; });
    VG.dd.forEach((v, k) => { MP[K.M_VG_DD + k] = v; });
    const CFB = CT.CF_BATTLE, b = K.M_CF;
    cfSelfCheck(E);
    ['main', 'escort'].forEach((role, k) => {
      const m = CFB.aaModCF[role]; if (!(m > 0) || Math.abs(m * 100 - Math.round(m * 100)) > 1e-9) throw unsupported(`敌联合舰队的对空 Mod_CF ${m} 不是两位小数`);
      MP[b + K.CF_AAMOD + k] = Math.round(m * 100); MP[b + K.CF_AAMODF + k] = m; MP[b + K.CF_AIRACC + k] = CFB.acc.airAlly[role];
      // 舰攻打联合舰队里的陆上型（雷装当 0）：机种倍率 × (0 × √机数 + 25 + Mod_CF)，照 resolveStrikes 的写法
      [1.5, 0.8].forEach((tm, q) => { MP[b + K.CF_AIRTB + 2 * k + q] = C.applyCap(tm * (0 * Math.sqrt(1) + 25 + CFB.pow.airAlly[role]), CT.CAPS.AIR); });
    });
    MP[b + K.CF_SELSHELL] = CFB.selectMain.shellBoth; MP[b + K.CF_SELTORP] = CFB.selectMain.closingTorp;
    const NS = CFB.nightScore;
    [NS.threshold, NS.healthy, NS.chuuha, NS.flagAlive].forEach((v, k) => { if (Math.abs(v * 10 - Math.round(v * 10)) > 1e-9) throw unsupported(`夜战对手的得分 ${v} 不是一位小数`); MP[b + K.CF_NS + k] = Math.round(v * 10); });
  }
  airSelfCheck();
  // 第 4 块：弹药补正表（applyDamage：floor(弹药 %) / 50）、运输血条的揚陆点
  for (let p = 0; p < 50; p++) MP[K.M_AMMOMOD + p] = Math.max(0, Math.floor(p + 1e-9) / 50);
  // 第 5 块：空袭打 PT 的补正（rollPtAirMod：概率 p 取一个值，否则另一个）——探测引擎的函数得到
  {
    const at = (u) => withRandom(() => u, () => I.rollPtAirMod());
    const a = at(0), b = at(1 - 2 ** -40);
    let lo = 0, hi = 1;
    if (a !== b) for (let k = 0; k < 50; k++) { const mid = (lo + hi) / 2; if (at(mid) === a) lo = mid; else hi = mid; }
    MP[K.M_PTAIR] = a === b ? 1 : Number(((lo + hi) / 2).toFixed(9)); MP[K.M_PTAIR + 1] = a; MP[K.M_PTAIR + 2] = b;
  }
  const TR = require(srcFile(SIM_DIR, 'engine/transport.js'));
  const tpGauge = TR.isTpGauge(mapDef) ? mapDef.gauge : null;
  if (tpGauge && tpGauge.tpNode && !(tpGauge.tpNode in nodeIdx)) throw unsupported(`运输血条的揚陆点 ${tpGauge.tpNode} 不在地图里`);
  MP[K.M_TPNODE] = !tpGauge ? -2 : (tpGauge.tpNode ? nodeIdx[tpGauge.tpNode] : -1);
  // 节点的潜艇分类（sortie.js poolSubClass：只看抽得到的编成）：全是纯潜艇编成的节点自动用单横阵
  const nodeAllSub = nodeIds.map((id, ni) => {
    if (PV) return false;
    const pos = pools[ni].filter((c) => c && (c.weight != null ? c.weight : 1) > 0);
    if (pools[ni].length && !pos.length) throw unsupported(`节点 ${id} 没有权重为正的敌编成`);
    return pos.length > 0 && pos.every((c) => S.isPureSubComp(c, maps.ENEMIES));
  });
  // 航空战的小表：制空状态常数、弹着观测、战爆连合 CI、floor(舰队防空 × 回避补正)
  for (let st = 1; st <= 5; st++) { const Cc = CT.AIR_STATES[st].C; MP[K.M_AIRC + (st - 1) * 2] = Cc / 3; MP[K.M_AIRC + (st - 1) * 2 + 1] = Cc / 4; }
  OBS_DEFS.forEach((d, k) => { MP[K.M_OBS + 4 * k] = d.den; MP[K.M_OBS + 4 * k + 1] = d.mult; MP[K.M_OBS + 4 * k + 2] = d.acc; MP[K.M_OBS + 4 * k + 3] = d.hits; });
  if (I.CVCI_ORDER.join() !== CVCI_TYPES.join() || CVCI_TYPES.length !== K.K_NCVCI) throw new Error('战爆连合 CI 的判定顺序与引擎的 CVCI_ORDER 不一致');
  CVCI_TYPES.forEach((t, k) => { const d = C.CVCI_DEFS[t]; MP[K.M_CVCI + 3 * k] = d.coeff; MP[K.M_CVCI + 3 * k + 1] = d.mult; MP[K.M_CVCI + 3 * k + 2] = d.acc; });
  // 第 6 块：夜袭 CI 的（种别系数，倍率）对（与配装无关；各舰按在机格位图存判定序列）
  nightCvciPairs(C).forEach((p, k) => { MP[K.M_NCVCI + 2 * k] = p.den; MP[K.M_NCVCI + 2 * k + 1] = p.mult; });
  // 第 6 块（下）：立体攻击（瑞雲 / 海空）的（种别系数，威力倍率，命中倍率）、夜间瑞云 CI 的种别系数与命中倍率
  [SA.ISE_ZUIUN_CI, SA.ISE_SUISEI_CI].forEach((d, k) => { MP[K.M_ISE + 3 * k] = d.coeff; MP[K.M_ISE + 3 * k + 1] = d.mult; MP[K.M_ISE + 3 * k + 2] = d.acc; });
  MP[K.M_NZ] = I.NIGHT_ZUIUN_CI_COEFF; MP[K.M_NZ + 1] = I.NIGHT_ZUIUN_ACC_MULT;
  // 第 9 块之一：舰队防空的回避补正 × 100（内核的 k_fat：玩家 floor(FA × af100 / 65)、深海 floor(FA × af100 / 50)；原来的表 M_FAT 去掉了）
  AAR_FLEET.forEach((af, fi) => { if (Math.abs(Math.round(af * 100) - af * 100) > 1e-9) throw new Error(`舰队防空的回避补正 ${af} 不是两位小数`); MP[K.M_AARF + fi] = Math.round(af * 100); });
  // 空袭点的油弹消耗种类（finishBattle：默认 6% / 4%，重空袭 4% / 8%，或节点自带的值）
  const arKinds = [];
  const arKindOf = (node) => {
    const fc = node.heavyAirRaid ? 4 : (node.fuelCost != null ? node.fuelCost : 6), ac = node.heavyAirRaid ? 8 : (node.ammoCost != null ? node.ammoCost : 4);
    let k = arKinds.findIndex((x) => x[0] === fc && x[1] === ac);
    if (k < 0) { k = arKinds.length; arKinds.push([fc, ac]); }
    if (arKinds.length > K.K_ARKINDS) throw unsupported(`空袭点的消耗种类超过 ${K.K_ARKINDS} 种`);
    return k;
  };
  const notes = new Set();
  const stat = { maxEnemySlot: 0, airRaw: false };   // 这张图里敌舰攻击机格的最大搭载数；有没有带空袭特殊补正的目标
  // 陆上型的种类（引擎的 installType）：按出现的先后编号，每种留一艘敌舰给编译我方的对陆表用
  const instTypes = [], instTargets = [];
  const instClass = (ship) => {
    const t = ship.installType || 'soft';
    let k = instTypes.indexOf(t);
    if (k < 0) { k = instTypes.length; instTypes.push(t); instTargets.push(ship); }
    return k + 1;
  };
  const epoolData = [];   // 敌舰的表池：接在地图参数块的末尾
  const epool = makePool(epoolData, MP.length, 1 << 22, '敌舰表池');
  // 第 8 块（上）：基地航空队的地图级数据（图里没有 mapDef.lbas 时为 null）：常数表、基地空袭的敌编成、敌舰的目标类别（lbas_compile.js）
  const LBC = require('./lbas_compile');
  const lbMap = LBC.createLbasMap(E, K, SIM_DIR, mapDef, opts, MP, epool, unsupported);
  // 第 8 块（下之一）：支援舰队的地图级数据（图没有 supportAllowed 时为 null）：常数表、敌舰的 S_SU_EVA 与制空值表（support_compile.js）
  const SUC = require('./support_compile');
  const suMap = SUC.createSupportMap(E, K, mapDef, MP, epool, unsupported);
  const enemyFleets = [];   // 供特殊攻击检查
  const compShips = nodeIds.map(() => []);   // [节点][敌编成序号] = 敌舰 masterId 列表（敌联合舰队：主力 + 护卫）
  const compEsc = nodeIds.map(() => []);     // [节点][敌编成序号] = 护卫舰队的艘数（0 = 单舰队）
  const compStypes = nodeIds.map(() => []);  // 第 9 块之七（9g）：[节点][敌编成序号][站位 0~11] = 敌舰的舰种（null = 空着的站位）——报告模式解码沉没的敌舰（kills.byStype）用
  let compOff = K.M_COMPS;
  nodeIds.forEach((id, ni) => {
    const node = mapDef.nodes[id], pool = pools[ni], nb = K.M_NODES + ni * K.ND_N;
    MP[nb + K.ND_TYPE] = NODE_TYPE[node.type] != null ? NODE_TYPE[node.type] : 2;
    MP[nb + K.ND_DEADEND] = node.isDeadEnd ? 1 : 0;
    // 夜战：节点自带的照进；用户指定的道中点抽到纯潜艇编成时不进（sortie.js enterNightForNode）
    MP[nb + K.ND_NIGHT] = node.enterNight ? 1 : ((Array.isArray(opts.nightNodes) && opts.nightNodes.includes(id)) ? 2 : 0);
    // 油弹消耗的算法（finishBattle：(纯潜艇编成 && !normalCost) || subCost；Boss 一律 normalCost、不看 subCost）
    MP[nb + K.ND_COSTK] = (node.subCost && node.type !== 'boss') ? 2 : ((node.normalCost || node.type === 'boss') ? 1 : 0);
    MP[nb + K.ND_GOAL] = node.isGoal ? 1 : 0;
    MP[nb + K.ND_BEFOREGOAL] = node.beforeGoal ? 1 : 0;
    if (node.type === 'air_raid') MP[nb + K.ND_ARKIND] = arKindOf(node);   // （复用 ND_NIGHT 的槽位：空袭点没有夜战）
    if (node.type === 'whirlpool') {
      // 涡潮：损失表直接用引擎的 calcWhirlpoolShipLoss 逐项算好（含上限与「不超过现有量」）
      const baseRate = node.maelstromRate != null ? node.maelstromRate : 0.30;
      const strongRate = node.maelstromStrongRate != null ? node.maelstromStrongRate : baseRate;
      const cap = node.maelstromCap != null ? node.maelstromCap : 0;
      const tab = K.M_COMPS + nComps * K.C_N + wpNodes.indexOf(id) * WP_N;
      for (let st = 0; st < 2; st++) for (let r = 0; r < 7; r++) for (let cur = 0; cur < K.K_UMAX; cur++) MP[tab + (st * 7 + r) * K.K_UMAX + cur] = S.calcWhirlpoolShipLoss(cur, r, st ? strongRate : baseRate, cap);
      MP[nb + K.ND_WP_AMMO] = node.resource === 'ammo' ? 1 : 0;
      MP[nb + K.ND_WP_TAB] = tab;
      MP[nb + K.ND_WP_STRONG] = strongRate > baseRate ? (opts.strongMaelstromProb != null ? opts.strongMaelstromProb : S.DEFAULT_STRONG_MAELSTROM_PROB) : 0;
      return;
    }
    // 第 9 块之八（9h，9g 审查 Q5）：报告记录的 RP_BAT a bits15-22 只放得下敌编成序号 0~255（kernel.h 里封顶 255）；超过就解码错，直接拒绝（现有的图每节点至多几十个）
    if (pool.length > 256) throw unsupported(`节点 ${id} 的敌编成有 ${pool.length} 个，超过 256 个（报告记录的敌编成序号只有 8 位）`);
    MP[nb + K.ND_NCOMPS] = pool.length;
    MP[nb + K.ND_COMPOFF] = compOff;
    let cum = 0;
    for (const comp of pool) {
      const mkShip = (sid) => C.cloneShipForSortie(maps.ENEMIES[sid] || (() => { throw unsupported(`敌舰 ${sid} 无数据`); })(), true);
      const fleet = PV ? PV.enemyDefs.map(PV.prepOpponent) : comp.ships.map(mkShip);   // （演习：对手 = pvp.js 的 prepOpponent）
      fleet.forEach((s, i) => { s.slotPos = i; s.isFlagship = i === 0; });
      if (fleet.length > 6 || fleet.length < 1) throw unsupported(`节点 ${id}: 敌舰数 ${fleet.length}`);
      // 第 7 块：敌联合舰队（comp.escort）。主力在站位 0~5、护卫在站位 6~11（引擎的 slotPos；随机数流的舰键 = 0x800000 + 站位），
      // 主力不满 6 艘时中间的站位空着。引擎只在普通的昼战点 / Boss 支持它（simulateBattleVsCombined 对夜战点 / 空袭点 / 航空战点直接报错）
      const escort = comp.escort ? comp.escort.map(mkShip) : null;
      if (escort) {
        if (escort.length < 1 || escort.length > 6) throw unsupported(`节点 ${id}: 敌护卫舰队的舰数 ${escort.length}`);
        if (node.type !== 'battle' && node.type !== 'boss') throw unsupported(`节点 ${id}: ${node.type} 上的敌联合舰队（引擎只支持普通的昼战点 / Boss）`);
        escort.forEach((s, i) => { s.slotPos = 6 + i; s.isFlagship = false; });
      }
      const all = escort ? fleet.concat(escort) : fleet;                         // 引擎的 enemyAll
      const slots = escort ? fleet.map((s, i) => [s, i, 'main']).concat(escort.map((s, i) => [s, 6 + i, 'escort'])) : fleet.map((s, i) => [s, i, null]);
      enemyFleets.push(all); compShips[ni].push(escort ? comp.ships.concat(comp.escort) : comp.ships.slice()); compEsc[ni].push(escort ? escort.length : 0);
      { const st = new Array(K.K_NE).fill(null); for (const [s, pos] of slots) st[pos] = s.stype; compStypes[ni].push(st); }
      cum += comp.weight != null ? comp.weight : 1;
      MP[compOff + K.C_CUMW] = cum;
      MP[compOff + K.C_NSHIPS] = escort ? 6 + escort.length : fleet.length;
      MP[compOff + K.C_EXIST] = slots.reduce((a, x) => a + 2 ** x[1], 0);
      MP[compOff + K.C_CF] = escort ? fleet.length : 0;
      MP[compOff + K.C_HASBB] = fleet.some(C.isBB) ? 1 : 0;                       // （敌联合舰队：「对两个舰队的炮击」看的是主力舰队里有没有战舰）
      MP[compOff + K.C_PURESUB] = all.every(C.isSub) ? 1 : 0;
      // rollFlagshipTouch：对面清一色 PT 小鬼群时不发动（按 specialAttacks.js 自己的 isPtImp）。位 0 = 整个敌舰队，位 1 / 2 = 联合舰队的主力 / 护卫
      MP[compOff + K.C_ALLPT] = (all.every(SA.isPtImp) ? 1 : 0) + (escort && fleet.every(SA.isPtImp) ? 2 : 0) + (escort && escort.every(SA.isPtImp) ? 4 : 0);
      if (!PV && (all.every(C.isSub) ? 1 : 0) !== (S.isPureSubComp(comp, maps.ENEMIES) ? 1 : 0)) throw new Error(`节点 ${id}: 纯潜艇编成的两种判断不一致`);
      const forms = comp.formations && comp.formations.length ? comp.formations : [comp.formation || 1];
      const fw = PV ? null : S.compFormationWeights(comp, hq, gaugePhase);
      const w = fw && fw.length === forms.length ? fw : forms.map(() => 1);
      if (forms.length > 5) throw unsupported(`节点 ${id}: 敌阵型种类 > 5`);
      const tot = w.reduce((a, b) => a + b, 0); let c2 = 0;
      MP[compOff + K.C_NFORMS] = forms.length;
      forms.forEach((f, k) => {
        // 单舰队：1~6（6 = 警戒阵）；敌联合舰队：11~14（引擎对别的编号另有一张映射表，地图数据的校验不允许出现，这里也不接受）
        if (escort ? !(f >= 11 && f <= 14) : !(f >= 1 && f <= 6)) throw unsupported(`节点 ${id}: 敌阵型 ${f}${escort ? '（联合舰队）' : ''}`);
        c2 += w[k]; MP[compOff + K.C_FORMS + 2 * k] = f; MP[compOff + K.C_FORMS + 2 * k + 1] = k === forms.length - 1 ? 1 : c2 / tot;
      });
      const infoAt = new Array(escort ? 6 + escort.length : fleet.length).fill(null);
      for (const [s, pos, role] of slots) {
        infoAt[pos] = shipBlock(E, s, pos, MP, compOff + K.C_SHIPS + pos * K.S_N, { useEmpirical, pool: epool, notes, arKinds, stat, instClass, evx: evx.enemy, fleetLen: role ? (role === 'main' ? fleet.length : escort.length) : fleet.length, cfRole: role });
        MP[compOff + K.C_SHIPS + pos * K.S_N + K.S_KTGT] = ktSet && ktSet.has(s.stype) ? 1 : 0;   // 第 9 块之四：击沉目标（sortie.js 按 battleLog 的 sunk 里的 stype 数）
        if (lbMap) lbMap.enemy(s, role, MP, compOff + K.C_SHIPS + pos * K.S_N, infoAt[pos], id);
        if (suMap) suMap.enemy(s, role, MP, compOff + K.C_SHIPS + pos * K.S_N, infoAt[pos], id);
      }
      const infos = infoAt.map((x) => x || { planeSlots: [], fleetAA: 0 });   // （空着的站位：没有舰）
      contactOrder(infos).forEach((v, k) => { MP[compOff + K.C_CTORD + k] = v; });
      // （第 9 块之一：「敌舰队防空超过 255」与演习按实际阵型的那条拒绝都去掉了——内核的舰队防空改成整数式，没有上限）
      // 敌联合舰队的比例击坠 floor(加重对空 × Mod_CF / 400 × 机数)：内核的单精度版用整数算（精确值），JS 的双精度结果在极少数组合上少 1（双精度版照 JS 算）
      if (escort) for (const [s, pos, role] of slots) {
        if (C.getShipAACIs(s).some((a) => Math.round(a.K * 100) > CF_AA_KMAX || Math.round(a.K * 100) % 5 !== 0)) throw unsupported('节点 ' + id + ': 敌联合舰队里 ' + s.name + ' 的对空 CI 的 K 不是 0.05 的倍数或超过 ' + CF_AA_KMAX / 100 + '（固定击坠的整数式没有核对到）');
        const adjs = [0, 1, 2, 3].map((q) => MP[compOff + K.C_SHIPS + pos * K.S_N + K.S_ADJAA + q]), m = CT.CF_BATTLE.aaModCF[role], m100 = Math.round(m * 100);
        for (const adj of new Set(adjs)) for (let c = 0; c <= 100; c++) if (Math.floor(((adj * m) / 400) * c) !== Math.floor((adj * c * m100) / 40000)) notes.add(`比例击坠（敌联合舰队 Mod_CF ${m}）: 加重对空 ${adj} × 机数 ${c} 时 JS 的双精度结果比精确值少 1（敌方 ${s.name}）`);
      }
      compOff += K.C_N;
    }
    MP[nb + K.ND_WTOTAL] = cum;
  });

  // 资源权重（逐场成本）：只取决于出击选项 resourceWeights（cost.js 的 buildCostTables，与配装无关；原来在配装循环里 li === 0 时写）
  { const rw = require('./cost').buildCostTables([], opts).rw; MP[K.M_RW] = rw.fuel; MP[K.M_RW + 1] = rw.ammo; MP[K.M_RW + 2] = rw.steel; MP[K.M_RW + 3] = rw.bauxite; }
  // 第 9 块之五（9e）：经验校准的深海潜艇梯形阵雷击命中补正（runTorpedoPhase：useEmpirical 且引擎有这个值时换掉阵型的雷击命中补正）。内核按 × 10000 的整数用
  {
    const v = useEmpirical ? I.getEmpiricalEnemyEchelonTorpAcc() : null;
    if (v != null) { if (!(v > 0) || Math.abs(v * 10000 - Math.round(v * 10000)) > 1e-6) throw unsupported(`经验校准的梯形阵雷击命中补正 ${v} 不是四位以内的正小数`); MP[K.M_ETORP4] = Math.round(v * 10000); }
  }
  // 第 9 块之一（续）：舰攻打陆上型时 raw 是常数（内核里的 37.5 / 20、对联合舰队的 CF_AIRTB）：它们 × 图里的空袭特殊补正，单 / 双精度取整都要等于精确值
  if (stat.airMults) for (const c of stat.airMults) for (const t of [37.5, 20, ...[0, 1, 2, 3].map((q) => MP[K.M_CF + K.CF_AIRTB + q])]) {
    if (!(t > 0)) continue;
    const t2 = Math.round(t * 2); if (Math.abs(t2 - t * 2) > 1e-9) throw unsupported(`舰攻打陆上型的空袭攻击力 ${t} 不是 0.5 的倍数`);
    const want = Math.floor((t2 * Math.round(c * 100)) / 200);
    if (Math.floor(Math.fround(Math.fround(t) * Math.fround(c))) !== want || Math.floor(t * c) !== want) throw unsupported(`舰攻打陆上型 ${t} × 空袭特殊补正 ${c}：内核的取整不是精确值`);
  }
  verifyExact9a(MP, null, 0, nodeIds, mapDef);
  const MPall = new Float64Array(MP.length + epoolData.length);
  MPall.set(MP); MPall.set(epoolData, MP.length);
  const MP32 = new Float32Array(MPall);
  const mpHash = require('crypto').createHash('sha256').update(Buffer.from(MP32.buffer, MP32.byteOffset, MP32.byteLength)).digest('hex');
  // 第 9 块之六（9f，F2）：陆航各目标节点上敌方制空值的上界（各敌编成满载时的 Σ floor(对空 × √机数)，取最大）——输出记录第 29~34 个字每个值 15 位，编译层保证不超过 32767
  if (lbMap) {
    const maxEfp = {};
    nodeIds.forEach((id, ni) => {
      const nb = K.M_NODES + ni * K.ND_N, nc = MPall[nb + K.ND_NCOMPS] | 0, co = MPall[nb + K.ND_COMPOFF] | 0;
      if (!nc || mapDef.nodes[id].type === 'whirlpool') return;
      let mx = 0;
      for (let c = 0; c < nc; c++) {
        const cb = co + c * K.C_N, ex = MPall[cb + K.C_EXIST]; let sum = 0;
        for (let pos = 0; pos < K.K_NE; pos++) {
          if (!(Math.floor(ex / 2 ** pos) % 2)) continue;
          const sb = cb + K.C_SHIPS + pos * K.S_N, nps = MPall[sb + K.S_NPS] | 0;
          for (let q = 0; q < nps; q++) { const pb = sb + K.S_PS + q * K.PS_N; sum += MPall[(MPall[pb + K.PS_LBFP] | 0) + (MPall[pb + K.PS_MAX] | 0)]; }
        }
        if (sum > mx) mx = sum;
      }
      maxEfp[id] = mx;
    });
    lbMap.maxEfp = Object.freeze(maxEfp);
  }
  // 第 9 块之六（9f，F6）：mapCtx 里编译层自己建的可变的东西都冻结：Set 换成冻结的数组（stat.airMults、陆航 / 支援的 dcUsed / untracked），
  // 敌编成（pools：引擎的地图数据或经验编成 / gaugeLeft 加权的拷贝）深拷贝后深冻结，compShips / compEsc / nodeAllSub / 陆航的目标类别深冻结；
  // 陆航 / 支援的 enemy()（只在 compileMap 里给敌舰编表用）之后再调就报错。敌舰的克隆对象（instTargets、陆航目标类别里的 ship）只冻结容器、不冻结舰本身
  // （克隆可能与引擎的主数据共用下层对象，深冻结会连带冻结引擎的数据；compileLoadouts 只读它们）。MP / MP64 是类型数组、冻结不了：mapCtx 上的 MP / MP64 是 getter，
  // 每次给一份拷贝（取一次存起来用），compileLoadouts 读内部那份；mpHash 是编译时那份的哈希
  if (stat.airMults) stat.airMults = Object.freeze([...stat.airMults]);
  const sealed = () => { throw new Error('地图上下文已经编好了：陆航 / 支援的 enemy() 只在 compileMap 里用'); };
  if (lbMap) {
    lbMap.dcUsed = Object.freeze([...lbMap.dcUsed]); lbMap.untracked = Object.freeze([...lbMap.untracked]); lbMap.enemy = sealed;
    Object.freeze(lbMap.comps); Object.freeze(lbMap.nodeIdx); lbMap.classes.forEach((c) => Object.freeze(c)); Object.freeze(lbMap.classes); Object.freeze(lbMap);
  }
  if (suMap) { suMap.untracked = Object.freeze([...suMap.untracked]); suMap.enemy = sealed; Object.freeze(suMap); }
  const poolsSnap = Object.freeze(pools.map((p, ni) => Object.freeze(p.map((c, k) => snapshotOpts(c, new Set(), `${nodeIds[ni]} 的敌编成 ${k}`)))));
  deepFreeze(compShips); deepFreeze(compEsc); Object.freeze(nodeAllSub);
  // 第 9 块之七（9g）：报告模式的解码要的地图级静态量（reportDecoder）：节点名 / 是不是 Boss、各敌编成各站位的舰种、
  // 潜艇与水面混着抽的节点的纯潜艇编成比例（sortie.js poolSubClass 的 share：battleLog 的 formSub；不是混着的节点为 null）
  const report = deepFreeze({ nodeIds: nodeIds.slice(), boss: nodeIds.map((id) => mapDef.nodes[id].type === 'boss'), compStypes,
    subShare: nodeIds.map((id, ni) => { if (PV || !pools[ni].length) return null; const c = S.poolSubClass(pools[ni], maps.ENEMIES); return c && c.mixed ? c.share : null; }) });
  const ctx = {
    E, mapDef, opts, hq, gaugePhase, gaugeLeft: glRun ? glRun.gaugeLeft : null, gaugeLeftNodes: Object.freeze(glNodes.slice()),
    useEmpirical, empTable: empTbl, empModel, northern, nodeIds, nodeIdx, PV, pools: poolsSnap, nodeAllSub, hasCF, evx, stat, instTypes, instTargets, arKinds,
    mapNotes: Object.freeze([...notes]), lbMap, suMap, compShips, compEsc, ktSet: ktSet ? Object.freeze([...ktSet]) : null, tpGauge, TR, mpHash,
    killTargets: ktSet ? Object.freeze([...ktSet].sort((x, y) => x - y)) : null, report,
  };
  Object.defineProperty(ctx, 'MP', { enumerable: true, get: () => MP32.slice() });
  Object.defineProperty(ctx, 'MP64', { enumerable: true, get: () => MPall.slice() });
  MP_INTERNAL.set(ctx, MPall);
  for (const o of [evx.ally, evx.enemy, evx, stat, instTypes, instTargets, nodeIds, nodeIdx]) Object.freeze(o);
  deepFreeze(arKinds);
  return Object.freeze(ctx);
}
const MP_INTERNAL = new WeakMap();   // mapCtx -> 编译时的 MP64（compileLoadouts 只读它）

// ---- 编译配装：compileLoadouts(mapCtx, loadouts, lopts) -> { FP, FP64, nLoad, meta, notes }（第 9 块之五（9e））----
// loadouts = [{ ships: [shipDef...], formation?, nodeFormations?, lbas?, support?, fullHpStart?, routeChoices?, condOverride? }]：配装上给了的优先于出击选项（opts）里的。
// 同一个 mapCtx 可以反复用、顺序随意：结果与 compileBatch(loadouts, mapDef, opts) 逐字节相同。
// lopts.shipCache（默认 true；环境变量 KCSIM_SHIPCACHE=0 关掉）= 我方舰的静态块（shipBlock）按输入缓存（见 shipBlockCached）
function compileLoadouts(mapCtx, loadouts, lopts = {}) {
  const { E, mapDef, opts, hq, gaugePhase, useEmpirical, northern, nodeIds, nodeIdx, PV, nodeAllSub, hasCF, evx, stat, instTargets, arKinds, lbMap, suMap, tpGauge, TR } = mapCtx;
  const MP = MP_INTERNAL.get(mapCtx);   // （只读：配装部分只读 M_OPT_UR；第 9 块之六：mapCtx.MP64 是给拷贝的 getter，这里读内部那份）
  if (!MP) throw new Error('compileLoadouts: 第一个参数不是 compileMap 返回的地图上下文');
  const { combat: C, constants: CT, sortie: S, special: SA, maps } = E;
  const I = C.__kc;
  const LBC = require('./lbas_compile'), SUC = require('./support_compile');
  const notes = new Set(mapCtx.mapNotes);
  const sbCache = (lopts.shipCache !== undefined ? lopts.shipCache : process.env.KCSIM_SHIPCACHE !== '0') ? shipCacheOf(mapCtx) : null;
  // 配装参数块
  const FP = new Float64Array(loadouts.length * K.L_N);
  const meta = [];
  loadouts.forEach((lo, li) => {
    const base = li * K.L_N;
    checkLoadout(lo, li);
    // 第 9 块之五（9e）：寻优器按候选给的选项（配装上的优先于整批的）：士气覆盖 condOverride（null = 不覆盖）、分歧选择 routeChoices
    const condOv = lo.condOverride !== undefined ? lo.condOverride : opts.condOverride;
    const routeChoices = lo.routeChoices !== undefined ? lo.routeChoices : opts.routeChoices;
    // （第 8 块下之二：演习的我方 = pvp.js 的 prepAlly：满补给、_practice、士气按选项 / 快照；编译时 HP 一律按满，开战时的 HP 另记在 L_PVP）
    // 第 9 块之四（9d）：非满状态出发（sortie.js 的 fullHpStart = false：命令行 sim --current-hp / 服务器的 fullHpStart）。出发时的 HP = cloneShipForSortie 给的 hp（shipDefs 的 hp，
    // 没给就是最大 HP），油弹 = shipDefs 的 fuelPct / ammoPct（没给就是 100），不重置成满；士气照旧（shipDefs 的 cond，或 condOverride）。
    // 编译用的舰（下面的 fleet）仍按满状态编：各舰的参数块与 HP / 油弹无关（受伤 / 消耗后的规则本来就由内核按当时的值现算）；出发时的值另写进 L_ST
    const fullStart = PV ? true : ((lo.fullHpStart !== undefined ? lo.fullHpStart : opts.fullHpStart) !== false);
    const start0 = fullStart ? null : [];
    const fleet = lo.ships.map((d) => {
      const c = C.cloneShipForSortie(d, false);
      if (start0) start0.push({ hp: c.hp, maxHp: c.maxHp, fuelPct: d.fuelPct ?? 100, ammoPct: d.ammoPct ?? 100 });
      c.hp = c.maxHp; c.fuelPct = 100; c.ammoPct = 100;
      if (PV) { c._practice = true; if (lo._pv.cond != null) c.cond = lo._pv.cond; }
      else if (condOv != null) c.cond = condOv;
      return c;
    });
    fleet.forEach((s, i) => { s.slotPos = i; s.isFlagship = i === 0; });
    if (fleet.length < 1 || fleet.length > 6) throw unsupported(`我方舰数 ${fleet.length}`);
    const startTaihaEscort = !fullStart && start0.some((x, i) => i > 0 && 4 * x.hp <= x.maxHp);
    FP[base + K.L_NSHIPS] = fleet.length;
    FP[base + K.L_NIGHT_BOSS] = opts.nightOnBoss === false ? 0 : 1;
    FP[base + K.L_RETREAT] = opts.retreatOnTaiha === false ? 0 : 1;
    FP[base + K.L_HASBB] = fleet.some(C.isBB) ? 1 : 0;
    fleet.forEach((s, i) => { FP[base + K.L_COND + i] = s.cond; });
    const formReq = [], formWhy0 = [];   // 第 9 块之七（9g）：报告模式的解码用（battleLog 的 formReq / 阵型照想用的时 formWhy：sortie.js FORM_WHY 0 default / 1 override / 2 autoSub）
    nodeIds.forEach((id, ni) => {
      // 想用的阵型；「<= 3 艘只能单纵、轮型要 >= 5 艘」按当时还浮着的舰数在内核里修正（sortie.js 也是按存活舰数算的）
      // 第 4 块：全是纯潜艇编成的节点自动单横（明确指定梯形 / 单横的除外）；潜艇与水面混着抽的节点照指定的阵型
      // （第 9 块之五（9e）：配装没给 formation / nodeFormations 时用出击选项的——同 runMonteCarlo 的 options.formation / nodeFormations）
      const nf = lo.nodeFormations !== undefined ? lo.nodeFormations : opts.nodeFormations;
      const ov = nf && nf[id];
      const want = nodeAllSub[ni] ? ((ov === 4 || ov === 5) ? ov : 5) : (ov || lo.formation || opts.formation || 1);
      // （第 7 块：6 = 警戒阵。引擎对它没有另外的条件——与别的阵型一样，3 艘以下强制单纵，由内核按当时还浮着的舰数修正）
      if (!(want >= 1 && want <= 6) || !CT.FORMATIONS[want]) throw unsupported(`我方阵型 ${want}`);
      FP[base + K.L_FORM + ni] = want;
      formReq.push(ov || lo.formation || opts.formation || 1);
      formWhy0.push(nodeAllSub[ni] && ov !== 4 && ov !== 5 ? 2 : (ov ? 1 : 0));
    });
    // 分歧状态表（routes.js）：状态 0 = 出击点
    // （演习：出击点 -> P 一条路）
    const RT = require('./routes'), routeOpts = { hqLevel: hq, gaugePhase, routeChoices };
    const rt = PV ? { states: [{ node: 'START', edges: [{ to: 1, p: 1 }] }, { node: nodeIds[0], edges: [] }] } : RT.buildRouteTable(mapDef, fleet, routeOpts);
    if (rt.states.length > K.K_MAXSTATES) throw unsupported(`分歧状态数 ${rt.states.length} > ${K.K_MAXSTATES}`);
    // 第 9 块之二（9b）：不撤退（retreatOnTaiha = false）时有舰沉没之后，引擎按幸存舰重判分歧（sortie.js 的 routeFleet）。这样的配装另按「可能的幸存舰集合」展开（routes.js 的
    // buildRouteTableMasks：各表共用一套状态编号），去重后不止一张表时：L_ROUTE = 满编那一张（出口的顺序与概率照原表 rt，所以没有舰沉没的场次与原来逐场相同），
    // 别的表进表池（行指针表 + 按内容去重的行，L_RMIX 是 [存活位图 >> 1] → 行指针表的索引）。带撤退的配装不会在有舰沉没时再问分歧（见 sunkRouteUnderRetreat），不展开、不多占表池
    let J = null;
    // （第 9 块之四：非满出发时僚舰出发就大破（没有应急修理时开战即可能沉），带撤退的配装在「出击点 →（不战斗的点）→ 有出口的 beforeGoal 战斗点」上也会带着沉了的舰再问分歧）
    if (!PV && (opts.retreatOnTaiha === false || sunkRouteUnderRetreat(rt, mapDef, startTaihaEscort))) {
      J = RT.buildRouteTableMasks(mapDef, fleet, routeOpts);
      if (J.classes.length <= 1) J = null;
    }
    const nodeVal = (nd) => { if (nd === 'START') return -1; if (!(nd in nodeIdx)) throw unsupported(`分歧走到了地图里没有的节点 ${nd}`); return nodeIdx[nd]; };
    let fullRows, rmix = null;
    if (!J) fullRows = rt.states.map((st) => routeRow(nodeVal(st.node), st.edges, st.node));
    else {
      if (J.states.length > K.K_MAXSTATES) throw unsupported(`分歧状态数（按幸存舰展开）${J.states.length} > ${K.K_MAXSTATES}`);
      const fullClass = J.classOf.get(J.fullMask);
      // 满编那一张：出口照原表 rt 的顺序和概率，去向换成同一个节点的展开后状态（展开后的状态是原状态的细分）。第 9 块之三（9c）：J 状态 → 原表状态的对应改成
      // 从（0, 0）沿满编的出口联合遍历得到（fullRouteEdges）；原来按状态的代表路径（深度优先第一次走到的路径）在 rt 上走，代表路径只有沉舰才走得到时对应不上，
      // 这些「满编可达」的状态用了 em[fk] 的顺序（与 v9a2 不同），自检也被跳过
      const { fullEdges } = fullRouteEdges(rt, J);
      fullRows = J.states.map((st, j) => routeRow(nodeVal(st.node), fullEdges[j], st.node));
      const sameSet = (a, b) => a.length === b.length && a.every((x) => b.some((y) => y.to === x.to && Math.abs(y.p - x.p) <= 1e-9));
      // 别的表：每个状态一行（与满编那一行的出口相同的指回 L_ROUTE）
      rmix = { fullClass, classOf: J.classOf, masks: J.masks, rows: J.classes.map((ms, c) => (c === fullClass ? null : J.states.map((st, j) => { const ed = st.em[J.masks.indexOf(ms[0])]; return sameSet(ed, fullEdges[j]) ? null : routeRow(nodeVal(st.node), ed, st.node); }))) };
    }
    // 第 9 块之一：战斗骰子的根按「这是第几次进这个节点」（nv）取，内核的 nv 封顶 K_NVCAP。在分歧状态表上求每个战斗点在一场出击里最多进几次，
    // 超过封顶就拒绝（引擎自带的 43 张图 + 测试图都是至多 1 次）。第 9 块之一（续）：改成 maxBattleVisits（按（状态，步数）记忆化，多项式；到 Boss / 死路 / 终点截断）
    // 第 9 块之二：按幸存舰展开时，所有表的出口并在一起算（换表只发生在战斗之后、存活位图只减不增，并集是保守的上界）
    {
      const uni = J ? { states: J.states.map((st) => ({ node: st.node, edges: [...new Map(st.em.flat().map((e) => [e.to, e])).values()] })) } : rt;
      const mv = maxBattleVisits(uni, mapDef);
      if (mv.worst > K.K_NVCAP) throw unsupported(`分歧: 战斗点 ${mv.where} 在一场出击里可能进 ${mv.worst} 次（内核的随机数根按进入次数取，封顶 ${K.K_NVCAP}）`);
    }
    fullRows.forEach((row, si) => row.forEach((v, k) => { FP[base + K.L_ROUTE + si * K.RS_N + k] = v; }));
    const routes = {};
    rt.states.forEach((st, si) => {
      if (st.edges.length) routes[st.node + (rt.states.filter((x) => x.node === st.node).length > 1 ? '#' + si : '')] = st.edges.map((e) => `${e.to < 0 ? '无路' : rt.states[e.to].node}:${e.p.toFixed(4)}`).join(' ');
    });
    const poolData = [];
    const pool = makePool(poolData, K.L_POOL, K.K_POOL, '我方表池（制空值 / 空袭攻击力 / 熟练度表 / 反潜表 / 对陆表）');
    // 第 5 块：天雾补正（markAmagiriPt：天雾改二 / 改二丁自己 64、相邻的驱逐 / 海防 32；按站位，与舰是否还浮着无关）——让引擎给这支舰队标一次
    I.markAmagiriPt(fleet);
    const infos = fleet.map((s, i) => shipBlockCached(sbCache, E, s, i, FP, base + K.L_SHIPS + i * K.S_N, { useEmpirical, pool, notes, arKinds, maxEnemySlot: stat.maxEnemySlot, northern, instTargets, airRaw: stat.airRaw, airMults: stat.airMults ? [...stat.airMults] : [], hasPt: !!stat.hasPt,
      evx: evx.ally, fleetLen: fleet.length, hasCF, practice: !!PV }));
    // 第 7 块：图里有敌联合舰队时，让引擎真的打一场「对联合舰队」的战斗来核对各舰的 S_CF_*（昼战的命中 / 攻击力、雷击的命中 / 攻击力）
    if (hasCF) fleet.forEach((s, i) => probeCfShip(E, s, FP, base + K.L_SHIPS + i * K.S_N));
    // 第 6 块（下）：舰娘特殊攻击 / 潜水舰队攻击的方案（探测引擎得到；与地图无关，只看舰队与出击选项）
    // （演习：舰娘特殊攻击不发动——引擎的 bctx.practice；SP_ON 留 0）
    const special = PV ? { plans: [], sub: null } : compileSpecial(E, fleet, infos, opts, FP, base);
    // 第 8 块（上）：基地航空队（配装的 lbas 优先，没有就用出击选项 opts.lbas；同 sortie.js 的 options.lbas）
    const lbMeta = LBC.compileLbasLoadout(E, K, SIM_DIR, mapDef, PV ? null : (lo.lbas !== undefined ? lo.lbas : opts.lbas), opts, FP, base, pool, lbMap, unsupported);
    // 第 8 块（下之一）：支援舰队（配装的 support 优先，没有就用出击选项 opts.support；同 sortie.js 的 options.support）
    const suMeta = SUC.compileSupportLoadout(E, K, mapDef, PV ? null : (lo.support !== undefined ? lo.support : opts.support), lo.ships, FP, base, suMap, makePool, unsupported);
    // 第 9 块之二（9b）：按幸存舰展开的分歧表放在表池的最后（别的表的位置不变）。行按内容去重；每张表一列行指针（[状态] → 行的下标，与满编相同的行指向 L_ROUTE）；
    // L_RMIX = 32 格的索引表 [存活位图 >> 1] → 行指针表的下标（-1 = 与满编同一类：走 L_ROUTE）
    let routeTables = 1, routePool = 0;
    if (rmix) {
      const p0 = poolData.length;
      const ptOf = rmix.rows.map((rows) => (rows ? pool.put(rows.map((r, j) => (r ? pool.put(r, 'rrow|' + r.join(',')) : K.L_ROUTE + j * K.RS_N)), null) : -1));
      const idx = new Array(32).fill(-1);
      for (const m of rmix.masks) { const c = rmix.classOf.get(m); idx[m >> 1] = c === rmix.fullClass ? -1 : ptOf[c]; }
      FP[base + K.L_RMIX] = pool.put(idx, null);
      routeTables = rmix.rows.length; routePool = poolData.length - p0;
    }
    // 弹药取整的提示：特殊攻击多扣的弹药按百分点算，之后遇到弹药涡潮 / 洋上补给时引擎把现有量取整成整数单位；正好半个单位时
    // 引擎（JS 双精度）的取整方向取决于它的浮点累计，内核的单精度版按精确值进位——可能差 1 个单位的弹药
    if (special.plans.length && (nodeIds.some((id) => mapDef.nodes[id].type === 'whirlpool' && mapDef.nodes[id].resource === 'ammo') || (MP[K.M_OPT_UR] && fleet.some((x) => (x.equips || []).some((e) => e.id === 146))))) {
      for (const p of special.plans) p.part.forEach((i) => { const mA = fleet[i].ammoMax > 0 ? fleet[i].ammoMax : 25; for (const ex of new Set(p.extra)) if (ex > 0 && (ex * mA) % 100 === 50) notes.add(`弹药取整: ${fleet[i].name}（弹药上限 ${mA}）发动特殊攻击多扣 ${ex}% 之后带半个单位，遇到弹药涡潮 / 洋上补给时 JS 的取整方向不定（内核单精度版按精确值进位）`); });
    }
    // 史实补正：每个节点、每艘舰的攻击力倍率（calcHistoricalMult；没有就是 1）
    nodeIds.forEach((id, ni) => fleet.forEach((s, i) => { FP[base + K.L_HIST + ni * 6 + i] = C.calcHistoricalMult(s, mapDef.historicalBonus ? mapDef.historicalBonus[id] : null); }));
    for (let ni = 0; ni < K.K_MAXNODES; ni++) for (let i = 0; i < 6; i++) if (!(FP[base + K.L_HIST + ni * 6 + i] > 0)) FP[base + K.L_HIST + ni * 6 + i] = 1;
    poolData.forEach((v, k) => { FP[base + K.L_POOL + k] = v; });
    contactOrder(infos).forEach((v, k) => { FP[base + K.L_CTORD + k] = v; });
    // 索敌失败的概率（combat.js detectionFailProb）：只取决于哪些舰还浮着
    // （演习：不掷索敌——pvp.js 不给 options.detection）
    for (let m = 0; m < 64; m++) FP[base + K.L_DETECT + m] = (PV || opts.battleDetection === false) ? 0 : C.detectionFailProb(fleet.map((s, i) => (((m >> i) & 1) ? s : { ...s, hp: 0 })));
    if (PV) { FP[base + K.L_PVP + K.PV_EF] = lo._pv.ef; FP[base + K.L_PVP + K.PV_NIGHT] = lo._pv.night ? 1 : 0; lo._pv.hp0.forEach((h, i) => { FP[base + K.L_PVP + K.PV_HP0 + i] = h; }); }
    // 第 9 块之四（9d）：出发时的状态（L_ST）。满状态出发：ST_ON = 0（内核照原来按最大 HP / 满油弹出发，参数块里其余各格留 0）
    let startMeta = null;
    if (!fullStart) {
      FP[base + K.L_ST + K.ST_ON] = 1; startMeta = [];
      start0.forEach((x, i) => {
        const who = `${fleet[i].name}（${i + 1} 号舰）`;
        if (!Number.isInteger(x.hp) || x.hp > x.maxHp) throw unsupported(`${who}: 出发时的 HP ${x.hp} / ${x.maxHp} 不是 0~最大 HP 的整数`);
        // 出发时就沉了的舰（hp 0）：游戏里不存在；JS 引擎会让它带着 hp 0 出击（不开战、不补给），内核不支持这种状态
        if (x.hp < 1) throw unsupported(`${who}: 出发时的 HP 为 0（已沉没的舰不能出击）`);
        const blk = base + K.L_SHIPS + i * K.S_N, mF = FP[blk + K.S_FMAX], mA = FP[blk + K.S_AMAX];
        // 油弹按整数单位进内核：港区快照给的是整数的量，portLoader 由它算 fuelPct = 量 / 上限 × 100（双精度，夹在 0~100）。不是整数单位的百分比（手写的 shipDefs）拒绝
        const unitsOf = (pct, max, what) => {
          if (!(Number.isFinite(pct) && pct >= 0 && pct <= 100)) throw unsupported(`${who}: 出发时的${what} ${pct}% 不在 0~100`);
          const u = Math.round((max * pct) / 100);
          if (Math.abs((max * pct) / 100 - u) > 1e-6) throw unsupported(`${who}: 出发时的${what} ${pct}% × 上限 ${max} 不是整数单位（内核的油弹按整数单位记）`);
          return u;
        };
        const fu = unitsOf(Number(x.fuelPct), mF, '燃料'), am = unitsOf(Number(x.ammoPct), mA, '弹药');
        FP[base + K.L_ST + K.ST_HP + i] = x.hp; FP[base + K.L_ST + K.ST_FU + i] = fu; FP[base + K.L_ST + K.ST_AM + i] = am;
        startMeta.push({ hp: x.hp, maxHp: x.maxHp, fuel: fu, fuelMax: mF, ammo: am, ammoMax: mA });
      });
    }
    // 成本表（cost.js）：每艘舰按结束时的 HP 查「是否用桶 / 折合桶数 / 综合成本里的修理部分」
    const ct = require('./cost').buildCostTables(fleet, opts);
    let row = 0;
    ct.ships.forEach((t, i) => {
      if (row + t.maxHp + 1 > K.K_COSTROWS) throw unsupported(`成本表超出上限（各舰最大 HP 之和过大）`);
      FP[base + K.L_SHIPS + i * K.S_N + K.S_COSTOFF] = row;
      for (let hp = 0; hp <= t.maxHp; hp++) { const b = base + K.L_COST + (row + hp) * K.K_COSTW; FP[b] = t.bucket[hp]; FP[b + 1] = t.natural[hp]; FP[b + 2] = t.comp[hp]; }
      row += t.maxHp + 1;
    });
    // （第 9 块之一：燃料百分比表 L_FPCT 去掉了——内核按整数单位精确算回避的燃料惩罚）
    // （资源权重 M_RW 在 compileMap 里写）
    const tpTab = tpGauge ? Array.from({ length: 64 }, (_, m) => TR.fleetTransportPoints(fleet.map((s, i) => (((m >> i) & 1) ? s : { ...s, hp: 0 })))) : null;
    meta.push({ ships: fleet.map((s) => ({ name: s.name, maxHp: s.maxHp, lv: s.lv })), start: startMeta, routes, routeTables, routePool, routeStates: J ? J.states.length : rt.states.length, poolUsed: poolData.length, tpTab,
      hist: fleet.map((s, i) => [...new Set(nodeIds.map((id, ni) => FP[base + K.L_HIST + ni * 6 + i]))].filter((v) => v !== 1)), amagiri: fleet.map((s) => s._amagiriAcc || 0),
      planes: infos.map((x) => x.planeSlots.map((p) => `${p.e.name}×${p.max}`)), ncv: infos.map((x) => x.ncv),
      // 第 6 块（下）：这支舰队的特殊攻击方案（种类、能发动的阵型位图、昼 1 / 夜 2、发动率、各发的攻击者）与潜水舰队攻击
      lbas: lbMeta, support: suMeta, pvp: PV ? lo._pv : null, report: { formReq, formWhy: formWhy0 }, special: special.plans.map((p) => ({ kind: p.kind, forms: p.forms, phase: p.phase, rate: p.rate, atk: p.atk, thr: p.thr, need: p.need, extra: p.extra, mults: p.mults[0] })), subFleet: special.sub && special.sub.forms ? special.sub : null });
  });
  verifyExact9a(null, FP, loadouts.length, nodeIds, mapDef);
  return { FP: new Float32Array(FP), FP64: FP, nLoad: loadouts.length, meta, notes: [...notes] };
}

// ---- 编译一批：loadouts = [{ ships: [shipDef...], formation, nodeFormations }]，同一张图（= compileMap + compileLoadouts）----
function compileBatch(loadouts, mapDef, opts = {}, lopts = {}) {
  const m = compileMap(mapDef, opts);
  const l = compileLoadouts(m, loadouts, lopts);
  let MP = m.MP, MP64 = m.MP64;
  // （原来的资源权重只在有配装时写：没有配装的批 M_RW 留 0——逐字节照旧）
  if (!loadouts.length) { MP64 = Float64Array.from(MP64); for (let k = 0; k < 4; k++) MP64[K.M_RW + k] = 0; MP = new Float32Array(MP64); }
  // （第 9 块之六（9f，F6）：compShips / compEsc 给拷贝，不与 mapCtx 共用引用；gaugeLeft = 解析后的剩余击沉数（没给为 null），gaugeLeftNodes = 按它直接用 KCNav 分级出现率、不混合经验编成的节点）
  return { FP: l.FP, MP, FP64: l.FP64, MP64, nLoad: l.nLoad, nodeIds: [...m.nodeIds],
    compShips: m.compShips.map((a) => a.map((x) => x.slice())), compEsc: m.compEsc.map((a) => a.slice()), meta: l.meta, notes: l.notes, instTypes: [...m.instTypes], hasCF: m.hasCF,
    killTargets: m.killTargets ? [...m.killTargets] : null, report: m.report, gaugeLeft: m.gaugeLeft, gaugePhase: m.gaugePhase, gaugeLeftNodes: [...m.gaugeLeftNodes], mpHash: loadouts.length ? m.mpHash : null };
}

// 第 9 块之一：内核按整数比例算的那些量，在参数块里核对一遍（两位小数 / 整数 / 史实补正最多四位小数），不满足就拒绝
function verifyExact9a(MP, FP, nLoad, nodeIds, mapDef) {
  // （第 9 块之五（9e）：MP = null 只核对配装（compileLoadouts），FP = null / nLoad = 0 只核对地图（compileMap））
  if (MP) {
  for (let r = 1; r <= K.K_NFORM; r++) { const b = K.M_FORM + (r - 1) * K.FM_N; for (const k of [K.FM_SHELLACC, K.FM_TORPACC, K.FM_ASWACC]) dec2(MP[b + k], `阵型表 ${r}`); }
  // 第 9 块之一（续）：补核对——上限前攻击力的整数式要的阵型攻击力补正（昼战 / 雷击）、交战形态倍率、警戒阵的昼战攻击力补正（都按 × 100 用）、
  // 空袭打 PT 的补正（× 100）、对联合舰队的空袭基本命中（整数）；被反潜攻击时的后置倍率内核按 × 10 用：一位小数
  for (let r = 1; r <= K.K_NFORM; r++) { const b = K.M_FORM + (r - 1) * K.FM_N; dec2(MP[b + K.FM_SHELL], `阵型表 ${r} 的昼战攻击力补正`); dec2(MP[b + K.FM_TORP], `阵型表 ${r} 的雷击攻击力补正`); dec1(MP[b + K.FM_ASWEVAPOST], `阵型表 ${r} 的被反潜回避后置倍率`); }
  for (let k = 0; k < 4; k++) dec2(MP[K.M_ENG + 2 * k + 1], '交战形态的倍率');
  for (let k = 0; k < 2; k++) dec2(MP[K.M_VG + k * K.VG_N + K.VG_SHELL], '警戒阵的昼战攻击力补正');
  dec2(MP[K.M_PTAIR + 1], '空袭打 PT 的补正'); dec2(MP[K.M_PTAIR + 2], '空袭打 PT 的补正');
  for (let k = 0; k < 2; k++) intOf(MP[K.M_CF + K.CF_AIRACC + k], '对联合舰队的空袭基本命中');
  // 第 9 块之一（续）：夜战的阵型补正（内核原来用 k_is2 现判，现在直接当两位小数用）
  for (let r = 1; r <= K.K_NFORM; r++) dec2(MP[K.M_FORM + (r - 1) * K.FM_N + K.FM_NIGHT], `阵型表 ${r} 的夜战补正`);
  for (let k = 0; k < 2; k++) dec2(MP[K.M_VG + k * K.VG_N + K.VG_NIGHT], '警戒阵的夜战攻击力补正');
  for (let k = 0; k < 2; k++) for (const v of [K.VG_SHELLACC, K.VG_TORPACC, K.VG_ASWACC]) dec2(MP[K.M_VG + k * K.VG_N + v], '警戒阵的命中补正');
  for (let k = 0; k < 3; k++) dec2(MP[K.M_VG_DD + k], '警戒阵打驱逐舰的命中倍率');
  for (let k = 0; k < 5; k++) { dec2(MP[K.M_OBS + 4 * k + 1], '弹着观测的倍率'); dec2(MP[K.M_OBS + 4 * k + 2], '弹着观测的命中倍率'); }
  for (let k = 0; k < K.K_NCVCI; k++) { dec2(MP[K.M_CVCI + 3 * k + 1], '战爆连合 CI 的倍率'); dec2(MP[K.M_CVCI + 3 * k + 2], '战爆连合 CI 的命中倍率'); }
  for (let k = 0; k < 2; k++) { dec2(MP[K.M_ISE + 3 * k + 1], '立体攻击的倍率'); dec2(MP[K.M_ISE + 3 * k + 2], '立体攻击的命中倍率'); }
  }
  const ship = (blk, who) => {
    dec2(blk[K.S_VG_DEFS], who + ' 警戒阵被攻击的命中倍率'); dec2(blk[K.S_VG_DEFT], who + ' 警戒阵被雷击的命中倍率');
    dec2(blk[K.S_AP_POW], who + ' 徹甲弹的威力倍率'); dec2(blk[K.S_AP_ACC], who + ' 徹甲弹的命中倍率');
    for (const k of [K.S_DAY_ACC, K.S_CF_DAYACC, K.S_ASW_ACC]) intOf(blk[k], who + ' 命中项');
    for (const k of [K.S_OBS_E16, K.S_OBS_E12]) { const x = blk[k] * 10; if (Math.abs(x - Math.round(x)) > 1e-6) throw unsupported(`${who} 观测项的装备索敌不是整数（${blk[k]}）`); }
    intOf(blk[K.S_OBS_L], who + ' 观测项 floor(√运)');   // （口径适重的命中补正可能带 √ / 0.8 倍：内核按它是不是两位小数选整数式或浮点）
    for (const [k, n] of [[K.S_EVA_SHELL, 6], [K.S_EVA_TORP, 5], [K.S_EVA_NIGHT, 5], [K.S_EVA_NIGHT_SL, 5], [K.S_EVA_AIR, 1], [K.S_EVA_ASW, 5], [K.S_EVX, 5]]) for (let c = 0; c < n; c++) intOf(blk[k + c], who + ' 回避项');
    const nps = blk[K.S_NPS]; for (let q = 0; q < nps; q++) dec2(blk[K.S_PS + q * K.PS_N + K.PS_AGUAR], who + ' 保证击坠的回避补正');
    if (blk[K.S_LB_MP] > 0) { dec2(blk[K.S_LB_M0], who + ' 陆航的随机补正'); dec2(blk[K.S_LB_M1], who + ' 陆航的随机补正'); }
  };
  if (MP) nodeIds.forEach((id, ni) => {
    const nb = K.M_NODES + ni * K.ND_N, t = MP[nb + K.ND_TYPE]; if (t === 2 || t === 4) return;
    for (let c = 0; c < MP[nb + K.ND_NCOMPS]; c++) { const cb = MP[nb + K.ND_COMPOFF] + c * K.C_N; for (let i = 0; i < K.K_NE; i++) if ((MP[cb + K.C_EXIST] >> i) & 1) ship(MP.subarray(cb + K.C_SHIPS + i * K.S_N, cb + K.C_SHIPS + (i + 1) * K.S_N), `节点 ${id} 的敌舰`); }
  });
  for (let l = 0; l < nLoad; l++) {
    const base = l * K.L_N;
    for (let i = 0; i < FP[base + K.L_NSHIPS]; i++) ship(FP.subarray(base + K.L_SHIPS + i * K.S_N, base + K.L_SHIPS + (i + 1) * K.S_N), `配装 ${l} 的舰 ${i}`);
    for (let p = 0; p < FP[base + K.L_SP + K.SP_NPLAN]; p++) dec2(FP[base + K.L_SP + K.SP_PLANS + p * K.TP_N + K.TP_ACC], '特殊攻击的命中倍率');
    if (FP[base + K.L_LB + K.LB_ON]) for (let g = 0; g < K.K_LBSL; g++) { const b = base + K.L_LB + K.LB_SL + g * K.LS_N; if (!(FP[b + K.LS_FL] & K.LSF_ON)) continue;
      dec2(FP[b + K.LS_CTM], '陆航的触接倍率'); dec2(FP[b + K.LS_CDMG], '陆航的暴击伤害倍率'); dec1(FP[b + K.LS_LBB], '陆攻补正'); }   // （陆攻补正内核按 × 10 用：一位小数，第 9 块之一（续））
    for (let k = 0; k < K.K_MAXNODES * 6; k++) { const h = FP[base + K.L_HIST + k] * 10000; if (Math.abs(h - Math.round(h)) > 1e-6) throw unsupported(`史实补正 ${FP[base + K.L_HIST + k]} 超过四位小数`); }
  }
}
function writeBatch(file, batch, f64 = false) {
  const head = new Uint32Array([f64 ? 0x3442434b : 0x3242434b, batch.nLoad, K.L_N, batch.MP.length, K.S_N, K.C_N, K.K_OUT, 0]);
  const fp = f64 ? batch.FP64 : batch.FP, mp = f64 ? batch.MP64 : batch.MP;
  fs.writeFileSync(file, Buffer.concat([Buffer.from(head.buffer), Buffer.from(fp.buffer), Buffer.from(mp.buffer)]));
}

// ---- 统计：内核输出 / JS 参考都汇总成同一组计数 ----
// statsFromKernel 读的是每场 3 个字的精简记录（完整记录的前 3 个字：标志、1~4 号舰 HP、5~6 号舰 HP 等，见 kernel.h）
const RANKS = ['SS', 'S', 'A', 'B', 'C', 'D', 'E'];
const COST_KEYS = ['fuelCost', 'ammoCost', 'repairFuel', 'repairSteel', 'resourceCost', 'compositeCost', 'bucketsUsed', 'naturalBuckets'];
// 第 3 块：航空战的逐场指标（输出记录第 14 / 15 个字）。planesLost × 5 = 铝成本
const AIR_KEYS = ['planesLost', 'airSunk', 'detectFail', 'airDmgAlly', 'airDmgEnemy', 'aaciAlly', 'aaciEnemy'];
// 第 4 块：按类别的击沉数（道中 / Boss；补给舰、潜艇、空母）、反潜与开幕雷击的伤害、运输量（输出记录第 16 / 17 个字）
const SUB_KEYS = ['killRouteAP', 'killRouteSS', 'killRouteCV', 'killBossAP', 'killBossSS', 'killBossCV', 'aswDmg', 'openTorpDmg', 'openTaken', 'tpDelivered'];
// 第 6 块：噴式强袭的钢 / 伤害、能在夜战行动的我方空母在夜战里造成的伤害（输出记录第 18 个字）
const J6_KEYS = ['jetSteel', 'jetDmg', 'ncvDmg'];
// 第 6 块（下）：旗舰的特殊攻击（发动过 / 在 Boss 战发动 / 各种类）、金刚级夜战突击的次数（其中 Boss 战）、潜水舰队攻击发动过的战斗数、
// 特殊攻击 / 潜水舰队攻击各发的伤害、立体攻击与夜间瑞云 CI 的发动次数（输出记录第 19 / 20 个字）
const SP_KEYS = ['touchFired', 'touchBoss', 'touchK1', 'touchK2', 'touchK3', 'touchK4', 'touchK5', 'touchK6', 'touchK7', 'kongouUses', 'kongouBoss', 'subFleetBattles', 'spDmg', 'iseCI', 'nightZuiun'];
// 第 7 块：对敌联合舰队的战斗里夜战打主力 / 打护卫的次数（输出记录第 20 个字的 bits16-23）
const CF_KEYS = ['cfNightMain', 'cfNightEscort'];
// 第 8 块（上）：基地航空队（输出记录第 21~23 个字）：资源（燃料 / 弹药 / 铝 / 钢）、给敌方的伤害、击沉数、执行了的波数、基地空袭（发生 / 资源损失 / 地上击破）、
// 噴式强袭的伤害、触接成功的波数
const LB_KEYS = ['lbFuel', 'lbAmmo', 'lbBaux', 'lbSteel', 'lbDmg', 'lbKills', 'lbWaves', 'lbRaid', 'lbRaidLoss', 'lbGround', 'lbJaDmg', 'lbContact'];
// 第 8 块（下之一）：支援舰队（输出记录第 24~26 个字）：燃料 / 弹药（每次出击的消耗）、被击坠的飞机、道中支援的到达判定 / 到达 / 伤害 / 击沉、
// 决战支援的到达判定 / 到达 / 伤害 / 击沉 / 击沉敌旗舰、命中的次数
const SU_KEYS = ['suFuel', 'suAmmo', 'suLost', 'suNodeAtt', 'suNodeArr', 'suNodeDmg', 'suNodeKills', 'suBossAtt', 'suBossArr', 'suBossDmg', 'suBossKills', 'suBossFlag', 'suHits'];
// 第 9 块之四（9d）：击沉目标（出击选项 metricTargets.stypes）的道中 / Boss 战击沉数（输出记录第 27 个字）；JS 的 trialMetrics.kills = scope 对应的和
const KT_KEYS = ['ktRoute', 'ktBoss'];
// 第 9 块之六（9f）：支援的攻击 / 命中次数（道中 / 决战分开；输出记录第 28 个字）；陆航各目标槽 j 的「执行了」与打之前 / 之后的敌方制空值（执行了的场次才有值，第 29~34 个字）
const SU2_KEYS = ['suNodeShots', 'suNodeHits', 'suBossShots', 'suBossHits'];
const LBFP_KEYS = [0, 1, 2, 3, 4, 5].flatMap((j) => ['lbFp' + j + 'On', 'lbFp' + j + 'B', 'lbFp' + j + 'A']);
const EXTRA_KEYS = ['damconUsed', ...AIR_KEYS, ...SUB_KEYS, ...J6_KEYS, ...SP_KEYS, ...CF_KEYS, ...LB_KEYS, ...SU_KEYS, ...KT_KEYS, ...SU2_KEYS, ...LBFP_KEYS];
// 运输量：到达揚陆点时的 TP_S（查表）按 Boss 评价折算（transport.js deliveredTp：S 全额，A 七成，其余 0）
function tpDelivered(tpS, rankIdx) { return !(tpS > 0) ? 0 : rankIdx <= 1 ? tpS : rankIdx === 2 ? Math.floor((tpS * 7) / 10) : 0; }
const addCost = (st, k, v) => { st.cost[k].sum += v; st.cost[k].sq += v * v; };
function newStats(nShips) {
  return { n: 0, reach: 0, retreat: 0, deadEnd: 0, bossFlagSunk: 0, bossNight: 0, battles: 0, rank: new Array(7).fill(0), firstRank: new Array(8).fill(0),
    taiha: new Array(nShips).fill(0), chuuha: new Array(nShips).fill(0), sunk: new Array(nShips).fill(0), hpSum: new Array(nShips).fill(0), hpSq: new Array(nShips).fill(0), bossSunkSum: 0,
    nodeRank: new Int32Array(K.K_MAXNODES * 8),   // [节点下标][0 = 没在这里打，1~7 = 评价 + 1]（同一节点打两次时记后一次）
    bossAir: new Array(6).fill(0),   // Boss 战的制空状态（0 = 没有：终点 / 夜战点；1 确保 ~ 5 丧失），只统计到达 Boss 的场次
    touchNode: new Int32Array(K.K_MAXNODES),   // 旗舰的特殊攻击在各节点发动的场次（第 6 块下）
    cost: Object.fromEntries([...COST_KEYS, ...EXTRA_KEYS].map((k) => [k, { sum: 0, sq: 0 }])) };
}
// 把内核输出累加进 st。stride = 3（精简记录，没有成本）或 K_OUT（完整记录）；ext.tpTab = 编译结果里这支舰队的运输量表（有运输血条的图）
function statsFromKernel(u32, n, maxHps, off = 0, stride = 3, st = null, ext = null) {
  st = st || newStats(maxHps.length);
  const s16 = (v) => (v << 16) >> 16;
  for (let i = 0; i < n; i++) {
    const p = off + i * stride; const a = u32[p], b = u32[p + 1], c = u32[p + 2];
    if (stride >= 14) {
      addCost(st, 'fuelCost', s16(u32[p + 9] & 0xFFFF)); addCost(st, 'ammoCost', s16(u32[p + 9] >>> 16));
      addCost(st, 'repairFuel', u32[p + 10] & 0xFFFF); addCost(st, 'repairSteel', u32[p + 10] >>> 16);
      addCost(st, 'resourceCost', (u32[p + 11] | 0) / 64); addCost(st, 'compositeCost', (u32[p + 12] | 0) / 64);
      addCost(st, 'bucketsUsed', u32[p + 13] & 15); addCost(st, 'naturalBuckets', (u32[p + 13] >>> 4) / 1048576);
      addCost(st, 'damconUsed', (c >>> 27) & 15);
      for (let k = 0; k < K.K_MAXNODES; k++) st.nodeRank[k * 8 + ((u32[p + 5 + ((k / 10) | 0)] >>> (3 * (k % 10))) & 7)]++;
    }
    if (stride >= 16) {
      const w = u32[p + 14], x = u32[p + 15];
      addCost(st, 'planesLost', w & 4095); addCost(st, 'airSunk', (w >>> 15) & 127); addCost(st, 'detectFail', (w >>> 22) & 15);
      addCost(st, 'airDmgAlly', x & 1023); addCost(st, 'airDmgEnemy', (x >>> 10) & 4095); addCost(st, 'aaciAlly', (x >>> 22) & 31); addCost(st, 'aaciEnemy', x >>> 27);
      if (a & 1) st.bossAir[(w >>> 12) & 7]++;
    }
    if (stride >= 18) {
      const y = u32[p + 16], z = u32[p + 17];
      addCost(st, 'killRouteAP', y & 127); addCost(st, 'killRouteSS', (y >>> 7) & 127); addCost(st, 'killRouteCV', (y >>> 14) & 127);
      addCost(st, 'killBossAP', (y >>> 21) & 7); addCost(st, 'killBossSS', (y >>> 24) & 7); addCost(st, 'killBossCV', (y >>> 27) & 7);
      addCost(st, 'aswDmg', (z >>> 7) & 511); addCost(st, 'openTorpDmg', (z >>> 16) & 511); addCost(st, 'openTaken', z >>> 25);
      addCost(st, 'tpDelivered', ext && ext.tpTab && (z & 1) && (a & 1) ? tpDelivered(ext.tpTab[(z >>> 1) & 63], (a >>> 4) & 7) : 0);
    }
    if (stride >= 19) {
      const v = u32[p + 18];
      addCost(st, 'jetSteel', v & 4095); addCost(st, 'jetDmg', (v >>> 12) & 1023); addCost(st, 'ncvDmg', v >>> 22);
    }
    if (stride >= 21) {
      const w = u32[p + 19], x = u32[p + 20], kd = w & 15;
      addCost(st, 'touchFired', kd ? 1 : 0); addCost(st, 'touchBoss', (w >>> 10) & 1);
      for (let q = 1; q <= 7; q++) addCost(st, 'touchK' + q, kd === q ? 1 : 0);
      if (kd) st.touchNode[(w >>> 4) & 63]++;
      addCost(st, 'kongouUses', (w >>> 11) & 3); addCost(st, 'kongouBoss', (w >>> 13) & 1); addCost(st, 'subFleetBattles', (w >>> 14) & 15); addCost(st, 'spDmg', w >>> 18);
      addCost(st, 'iseCI', x & 255); addCost(st, 'nightZuiun', (x >>> 8) & 255);
      addCost(st, 'cfNightMain', (x >>> 16) & 15); addCost(st, 'cfNightEscort', (x >>> 20) & 15);
    }
    if (stride >= 24) {
      const u = u32[p + 21], v = u32[p + 22], w = u32[p + 23];
      addCost(st, 'lbFuel', u & 4095); addCost(st, 'lbAmmo', (u >>> 12) & 255); addCost(st, 'lbBaux', u >>> 20);
      addCost(st, 'lbSteel', v & 2047); addCost(st, 'lbDmg', (v >>> 11) & 4095); addCost(st, 'lbKills', (v >>> 23) & 31); addCost(st, 'lbWaves', (v >>> 28) & 7); addCost(st, 'lbRaid', v >>> 31);
      addCost(st, 'lbRaidLoss', w & 2047); addCost(st, 'lbJaDmg', (w >>> 12) & 1023); addCost(st, 'lbContact', (w >>> 22) & 7); addCost(st, 'lbGround', w >>> 25);
    }
    if (stride >= 27) {
      const u = u32[p + 24], v = u32[p + 25], w = u32[p + 26];
      addCost(st, 'suFuel', u & 4095); addCost(st, 'suAmmo', (u >>> 12) & 4095); addCost(st, 'suNodeAtt', (u >>> 24) & 15); addCost(st, 'suNodeArr', u >>> 28);
      addCost(st, 'suLost', v & 4095); addCost(st, 'suNodeDmg', (v >>> 12) & 4095); addCost(st, 'suNodeKills', (v >>> 24) & 63); addCost(st, 'suBossAtt', (v >>> 30) & 1); addCost(st, 'suBossArr', v >>> 31);
      addCost(st, 'suBossDmg', w & 4095); addCost(st, 'suBossKills', (w >>> 12) & 63); addCost(st, 'suBossFlag', (w >>> 18) & 1); addCost(st, 'suHits', w >>> 19);
    }
    if (stride >= 28) { const q = u32[p + 27]; addCost(st, 'ktRoute', q & 1023); addCost(st, 'ktBoss', (q >>> 10) & 31); }
    if (stride >= 35) {
      const q = u32[p + K.K_OUT_SU2];
      addCost(st, 'suNodeShots', q & 511); addCost(st, 'suNodeHits', (q >>> 9) & 511); addCost(st, 'suBossShots', (q >>> 18) & 63); addCost(st, 'suBossHits', (q >>> 24) & 63);
      for (let j = 0; j < K.K_LBND; j++) { const w = u32[p + K.K_OUT_LBFP + j]; addCost(st, 'lbFp' + j + 'On', (w >>> 30) & 1); addCost(st, 'lbFp' + j + 'B', w & 32767); addCost(st, 'lbFp' + j + 'A', (w >>> 15) & 32767); }
    }
    st.n++;
    if (a & 1) { st.reach++; st.rank[(a >>> 4) & 7]++; if (a & 8) st.bossFlagSunk++; st.bossSunkSum += (c >>> 16) & 255; if (a & 128) st.bossNight++; }
    if (a & 2) st.retreat++;
    if (a & 4) st.deadEnd++;
    st.battles += (a >>> 8) & 15;
    st.firstRank[(c >>> 24) & 7]++;
    const hp = [b & 255, (b >>> 8) & 255, (b >>> 16) & 255, b >>> 24, c & 255, (c >>> 8) & 255];
    for (let k = 0; k < maxHps.length; k++) {
      const h = hp[k], m = maxHps[k];
      st.hpSum[k] += h; st.hpSq[k] += h * h;
      if (h <= 0) st.sunk[k]++; else if (4 * h <= m) st.taiha[k]++; else if (2 * h <= m) st.chuuha[k]++;
    }
  }
  return st;
}

// ---- 第 9 块之七（9g）：报告模式（run 的 full = 'report' / 2）的参考解码 ----
// 报告模式的结果每场 K_OUT + K_REP 个字：前 K_OUT 个字 = 主记录（与 full = true 逐位相同），后 K_REP 个字 = 报告记录（布局见 kernel.h 的 RP_*、README「报告模式」）。
// reportDecoder(report, meta) -> decode(rec, p)：rec = 报告模式的结果（Uint32Array），p = 这一场记录的开头（主记录的第 0 个字）；
//   report = compileBatch 的结果的 .report（或 compileMap 的地图上下文的 .report）；meta = 这个配装的 meta（compileBatch / compileLoadouts 的 meta[i]）。
// 返回 simulateOneSortie 的单场对象 r 里主记录给不出、runMonteCarlo 的逐场汇总要用的几项（形状与 JS 相同，B 把它们并进 kernelSim.trialSource 解码出的 r 即可）：
//   visited（按顺序、含再访）、battleLog（每战 { node, rank, boss, sunk: [敌舰种…], form, formWhy, formReq, formSub?, detectFail? }）、
//   underwayReplenishmentUsed（用了才有）、sunkRefund（有舰沉没、返还不为 0 才有）、lbas / lbasCost（带陆航时：LB.createAggregator().add() 要的那个对象）、
//   support / supportCost（带支援时：SP.createAggregator().add() 要的那个对象）。
// 陆航各波 / 节点 / 噴式强袭 / 基地空袭里 JS 的汇总不读的几项（波的 reason 以外的说明、raid.p / efp / dfp / baseDamage / groundByBase、ja 的 flagKill）不给。
const REP_LB_REASON = ['notReached', null, 'stopped', 'pureSub', 'empty', 'wasted'];
function reportDecoder(report, meta) {
  if (!report || !report.nodeIds || !report.compStypes) throw new Error('reportDecoder: 第一个参数应当是 compileBatch 结果（或地图上下文）的 report');
  if (!meta || !meta.report) throw new Error('reportDecoder: 第二个参数应当是这个配装的 meta（编译层 9g 以后的版本）');
  const KO = K.K_OUT, ids = report.nodeIds, isBoss = report.boss, cst = report.compStypes, sub = report.subShare;
  const fr = meta.report.formReq, fw = meta.report.formWhy;
  const lb = meta.lbas || null, su = meta.support || null;
  const lbSq = lb ? lb.squadrons : [], fpNodes = lb ? lb.fpNodes : [];
  return function decode(rec, p) {
    const R = p + KO;
    const h0 = rec[R + K.RP_HDR];
    const nVis = h0 & 15, nBat = (h0 >>> 4) & 15, ur = (h0 >>> 8) & 3;
    const visited = [];
    for (let k = 0; k < nVis; k++) visited.push(ids[(rec[R + K.RP_PATH + ((k / 5) | 0)] >>> (6 * (k % 5))) & 63]);
    const battleLog = [], bat = [];
    for (let b = 0; b < nBat && b < K.K_REP_BAT; b++) {
      const a = rec[R + K.RP_BAT + 2 * b], c = rec[R + K.RP_BAT + 2 * b + 1];
      const ni = a & 63, ci = (a >>> 15) & 255, why = (a >>> 13) & 3, mask = c & 4095;
      const sunk = [];
      if (mask) { const st = cst[ni][ci]; for (let i = 0; i < K.K_NE; i++) if ((mask >>> i) & 1) sunk.push(st[i]); }
      const e = { node: ids[ni], rank: RANKS[(a >>> 6) & 7], boss: isBoss[ni], sunk, form: (a >>> 10) & 7, formWhy: why === 0 ? fw[ni] : (why === 1 ? 3 : 4), formReq: fr[ni] };
      if (sub[ni] != null) e.formSub = sub[ni];
      if ((a >>> 9) & 1) e.detectFail = true;
      battleLog.push(e);
      bat.push({ ni, att: (a >>> 23) & 1, arr: (a >>> 24) & 1, dmg: (c >>> 12) & 16383, kills: (c >>> 26) & 15 });
    }
    const out = { visited, battleLog };
    if (ur) out.underwayReplenishmentUsed = ur;
    const rf = rec[R + K.RP_REF];
    if (rf) out.sunkRefund = { fuel: rf & 65535, ammo: rf >>> 16 };
    if (lb) {
      const w21 = rec[p + 21], w22 = rec[p + 22], w23 = rec[p + 23];
      const occurred = (w22 >>> 31) & 1, loss = w23 & 2047, fuelSide = (w23 >>> 11) & 1;
      const cost = { fuel: w21 & 4095, ammo: (w21 >>> 12) & 255, steel: w22 & 2047, bauxite: w21 >>> 20 };
      const waves = lbSq.map((sq, si) => [0, 1].map((wi) => {
        const q = si * 2 + wi, W = R + K.RP_LBW + q * 3, x = rec[W], code = x & 7;
        if (code !== 1) return { node: sq.targets[wi], executed: false, reason: REP_LB_REASON[code] };
        return { node: sq.targets[wi], executed: true, reason: null, damage: (rec[W + 1] >>> 12) & 65535, kills: (x >>> 24) & 15, flagKill: !!((x >>> 7) & 1),
          fp: rec[W + 1] & 4095, efpBefore: rec[W + 2] & 32767, airState: (x >>> 3) & 7, lost1: (x >>> 8) & 255, contact: !!((x >>> 6) & 1), lost2: (x >>> 16) & 255,
          efpAfter: (rec[W + 2] >>> 15) & 32767 };
      }));
      const nodes = {}, ja = {};
      fpNodes.forEach((nd, j) => {
        const w = rec[p + K.K_OUT_LBFP + j], n0 = rec[R + K.RP_LBN + 2 * j], n1 = rec[R + K.RP_LBN + 2 * j + 1];
        if ((w >>> 30) & 1) nodes[nd] = { efpBefore: w & 32767, efpAfter: (w >>> 15) & 32767, damage: n0 & 65535, kills: (n0 >>> 16) & 15 };
        if ((n0 >>> 20) & 1) ja[nd] = { damage: n1 & 65535, kills: (n0 >>> 21) & 15, flagKill: false, lost: (n1 >>> 16) & 1023 };
      });
      const wipe = rec[R + K.RP_LBX] & 4095;
      const returnCounts = lbSq.map((sq, si) => Array.from({ length: sq.nPlanes }, (_, i) => { const g = si * 4 + i; return (rec[R + K.RP_LBRET + ((g / 5) | 0)] >>> (6 * (g % 5))) & 63; }));
      const wiped = lbSq.map((sq, si) => Array.from({ length: sq.nPlanes }, (_, i) => !!((wipe >>> (si * 4 + i)) & 1)));
      let raid = null;
      if ((h0 >>> 10) & 1) {
        raid = occurred ? { occurred: true, airState: (h0 >>> 11) & 7, damage: (h0 >>> 14) & 4095, defLost: (rec[R + K.RP_LBX] >>> 12) & 1023, groundLost: (w23 >>> 25) & 127,
          fuelLoss: fuelSide ? loss : 0, bauxLoss: fuelSide ? 0 : loss } : { occurred: false };
      }
      const missing = (cost.bauxite - (occurred && !fuelSide ? loss : 0)) / 5;
      out.lbas = { cost, missing, waves, nodes, ja, returnCounts, wiped, raid };
      out.lbasCost = cost;
    }
    if (su) {
      const w28 = rec[p + K.K_OUT_SU2], w26 = rec[p + 26];
      const rec2 = {}, tot = { fuel: 0, ammo: 0, bauxite: 0 };
      for (const kind of ['node', 'boss']) {
        const f = su[kind]; if (!f) continue;
        const isB = kind === 'boss';
        const x = { attempts: 0, arrivals: 0, damage: 0, kills: 0, flagKills: 0, planesLost: 0, shots: 0, hits: 0, cost: null, nodes: {} };
        for (const b of bat) {
          if (!b.att || isBoss[b.ni] !== isB) continue;
          const nd = ids[b.ni], v = x.nodes[nd] || (x.nodes[nd] = { attempts: 0, arrivals: 0, damage: 0, kills: 0 });
          x.attempts++; v.attempts++;
          if (b.arr) { x.arrivals++; v.arrivals++; x.damage += b.dmg; x.kills += b.kills; v.damage += b.dmg; v.kills += b.kills; }
        }
        x.flagKills = isB ? (w26 >>> 18) & 1 : (rec[R + K.RP_SU] >>> 16) & 255;
        x.planesLost = rec[R + K.RP_SU + (isB ? 1 : 0)] & 65535;
        x.shots = isB ? (w28 >>> 18) & 63 : w28 & 511; x.hits = isB ? (w28 >>> 24) & 63 : (w28 >>> 9) & 511;
        x.cost = { fuel: f.fullCost.fuel, ammo: f.fullCost.ammo, bauxite: x.planesLost * 5 };
        tot.fuel += x.cost.fuel; tot.ammo += x.cost.ammo; tot.bauxite += x.cost.bauxite;
        rec2[kind] = x;
      }
      rec2.cost = tot;
      out.support = rec2; out.supportCost = tot;
    }
    return out;
  };
}
// 报告模式的结果里只取主记录（每场 K_OUT 个字；B 现有的 trialSource 按完整记录解码）：rec 的步长 K_OUT + K_REP -> 新的 Uint32Array（步长 K_OUT）
function mainRecords(rec) {
  const S = K.K_OUT + K.K_REP, n = rec.length / S;
  if (!Number.isInteger(n)) throw new Error('mainRecords: 长度不是 K_OUT + K_REP 的整数倍');
  const o = new Uint32Array(n * K.K_OUT);
  for (let g = 0; g < n; g++) o.set(rec.subarray(g * S, g * S + K.K_OUT), g * K.K_OUT);
  return o;
}

// JS 参考：与 runMonteCarlo 的带种子路径相同的每场随机数流（envRng / combatRng / detectRng + keyed 节点流）
function refRun(shipDefs, mapDef, opts, trials, seed, onProgress) {
  const E = loadEngine();
  const { sortie: S, rng: R, maps } = E;
  // （2026-12-21）kc-sortie-sim 本体已删掉 simulateOneSortie：JS 参照只在冻结副本 kc-sortie-sim-ref9h 里（refsim.js；命令行工具会自动指过去）
  if (typeof S.simulateOneSortie !== 'function') throw new Error(`refRun 需要 JS 的逐场模拟，但 ${SIM_DIR} 里的 sortie.js 没有 simulateOneSortie（JS 引擎已删除）：JS 参照只在开发目录（kc-gpu-proto 的 kcsim + 冻结副本 kc-sortie-sim-ref9h）里，发布目录不带`);
  const st = newStats(shipDefs.length);
  const base = { hqLevel: opts.hqLevel || 100, gaugePhase: opts.gaugePhase || 'pre', formation: opts.formation || 1, nodeFormations: opts.nodeFormations || {},
    nightOnBoss: opts.nightOnBoss !== false, retreatOnTaiha: opts.retreatOnTaiha !== false, fullHpStart: opts.fullHpStart !== false, useEmpirical: opts.useEmpirical !== false };   // （第 9 块之四：fullHpStart 照选项；第 9 块之五：useEmpirical 照选项，默认同 runMonteCarlo = true）
  // 第 9 块之六（9f）：剩余击沉数照 runMonteCarlo（sortie.js:1825-1827）：resolveGaugeLeft 校验、海域阶段跟着它；陆航的 prepareLbas 也带上（:1848）
  const glRun = opts.gaugeLeft != null && opts.gaugeLeft !== '' ? S.resolveGaugeLeft(mapDef, opts.gaugeLeft, opts.gaugePhase) : null;
  if (glRun) { base.gaugeLeft = glRun.gaugeLeft; base.gaugePhase = glRun.gaugePhase; }
  // 第 9 块之五（9e）：经验编成的表与模型照 runMonteCarlo 每次运行解析一次（同一套 sortie.js 的函数），每场拿解析好的对象
  if (base.useEmpirical) { const eo = empOptsOf(S, opts); const raw = S.resolveCompTableForOptions(eo); const tbl = S.isNoCompTable(raw) ? null : raw; base.empiricalCompWeights = tbl || S.NO_COMP_TABLE; base.compModel = S.resolveCompModel(S.compModelOptsFrom(eo), tbl); }
  if (opts.condOverride != null) base.condOverride = opts.condOverride;
  for (const k of ['resourceWeights', 'bucketRule', 'bucketMinutes', 'bucketCost', 'repairMinuteCost', 'bucketCurve', 'bucketMinMinutes', 'bucketCvChuuha', 'routeChoices', 'strongMaelstromProb', 'underwayReplenishment', 'nightNodes', 'subFleetSupplies', 'assumeHqSub', 'battleDetection']) if (opts[k] != null) base[k] = opts[k];
  // 航空战的逐场统计：靠 loadEngine 装的常驻钩子（每轮航空战结束 / 每次对空 CI 掷骰各回调一次）
  const air = { sunk: 0, dmgA: 0, dmgE: 0, aaciA: 0, aaciE: 0 };
  const nodeIds = Object.keys(mapDef.nodes), nodeOf = Object.fromEntries(nodeIds.map((id, i) => [id, i])), lastRank = new Int8Array(K.K_MAXNODES);
  const prevAir = globalThis.__kcAir, prevAaci = globalThis.__kcAaci;
  globalThis.__kcAir = (ally, enemy, ah, eh) => {
    enemy.forEach((e, i) => { if (eh[i] > 0 && e.hp <= 0) air.sunk++; if (eh[i] > e.hp) air.dmgE += eh[i] - e.hp; });
    ally.forEach((a, i) => { if (ah[i] > a.hp) air.dmgA += ah[i] - a.hp; });
  };
  globalThis.__kcAaci = (fleet, r) => { if (r) { if (fleet[0].isEnemy) air.aaciE++; else air.aaciA++; } };
  // 第 4 块：反潜攻击 / 开幕雷击的伤害（loadEngine 装的常驻钩子：每次伤害结算回调一次，带着所在阶段的标签）
  const sub = { asw: 0, ot: 0, taken: 0 };
  const prevDmg = globalThis.__kcDmg;
  // 第 6 块：噴式强袭的伤害（标签 5）、能在夜战行动的我方空母（内核里 S_NCV != 0 的舰：空母，或带夜战 / 夜攻 / 夜爆的しまね丸改；
  // 其余空母夜里本来就不行动）在夜战里造成的伤害
  const C6 = E.combat, ncvOf = new Map();
  const isNcv = (a) => { if (!ncvOf.has(a)) ncvOf.set(a, C6.isCarrier(a) || (a.equips || []).some((e, i) => ((a.maxPlanes || a.planes)[i] || 0) > 0 && ['NF', 'NTB', 'NDB'].includes(C6.nightPlaneKind(e))) && !!C6.canCarrierNightAirAttack({ ...a, hp: a.maxHp, planes: (a.maxPlanes || a.planes).slice() })); return ncvOf.get(a); };
  const j6 = { jet: 0, ncv: 0 };
  // 第 6 块（下）：特殊攻击 / 潜水舰队攻击各发的伤害（标签 6）、立体攻击 / 夜间瑞云 CI 的发动次数（__kcCnt）
  const sp6 = { dmg: 0, ise: 0, nz: 0 };
  const prevCnt = globalThis.__kcCnt;
  globalThis.__kcCnt = (what) => { if (what === 1) sp6.ise++; else if (what === 2) sp6.nz++; };
  // 第 7 块：敌联合舰队的夜战对手（simulateBattleVsCombined 的 cfPhase('night', { opponent })；对拍工具在这个钩子外面再包一层）
  const cf7 = { main: 0, escort: 0 };
  const prevCf = globalThis.__kcCfPhase;
  globalThis.__kcCfPhase = (phase, extra) => { if (prevCf) prevCf(phase, extra); if (phase === 'night' && extra) { if (extra.opponent === 'escort') cf7.escort++; else cf7.main++; } };
  globalThis.__kcDmg = (target, d, tag, attacker, inNight) => {
    if (target.isEnemy) {
      if (tag >= 1 && tag <= 3) sub.asw += d; else if (tag === 4) sub.ot += d; else if (tag === 5) j6.jet += d; else if (tag === 6) sp6.dmg += d;
      if (inNight && attacker && !attacker.isEnemy && isNcv(attacker)) j6.ncv += d;
    } else if (tag === 1 || tag === 4) sub.taken += d;
  };
  // 第 8 块（上）：基地航空队——与 runMonteCarlo 相同：出击选项 lbas 只准备一次（_lbasPrep），每场一条陆航流（+ 空袭的子流）
  const lbPrep = opts.lbas != null ? require(srcFile(SIM_DIR, 'engine/lbas.js')).prepareLbas(mapDef, opts.lbas, { gaugePhase: base.gaugePhase, ...(glRun ? { gaugeLeft: glRun.gaugeLeft } : {}) }) : null;
  // （第 9 块之六：陆航的目标槽 = 各中队的目标按（中队，波）的顺序去重，同编译层的 meta.lbas.fpNodes）
  const fpNodes = []; if (lbPrep) for (const sq of lbPrep.squadrons) for (const nd of sq.targets) if (!fpNodes.includes(nd)) fpNodes.push(nd);
  if (opts.lbas != null) { base.lbas = opts.lbas; base._lbasPrep = lbPrep; }
  // 第 8 块（下之一）：支援舰队——与 runMonteCarlo 相同：出击选项 support 只准备一次（_supportPrep），每场每支舰队两条流（到达 / 攻击；sortie.js 的 SUPPORT_SEED_SALT）
  const suPrep = opts.support != null ? E.support.prepareSupport(mapDef, opts.support) : null;
  if (suPrep) E.support.assertNoMainOverlap(suPrep, shipDefs);
  if (opts.support != null) { base.support = opts.support; base._supportPrep = suPrep; }
  const SU_SALT = { nodeArrive: 0x53504e41, nodeAttack: 0x53504e42, bossArrive: 0x53504241, bossAttack: 0x53504242 };
  const KG = S.KILL_GROUPS, killCls = (st2) => (KG.AP.includes(st2) ? 0 : KG.SS.includes(st2) ? 1 : KG.CV.includes(st2) ? 2 : -1);
  const KR = ['killRouteAP', 'killRouteSS', 'killRouteCV'], KB = ['killBossAP', 'killBossSS', 'killBossCV'];
  const mtJ = S.compileMetricTargets(opts.metricTargets, mapDef), ktSet = mtJ && mtJ.hasKills ? mtJ.stypes : null;
  const t0 = process.hrtime.bigint();
  for (let t = 0; t < trials; t++) {
    air.sunk = 0; air.dmgA = 0; air.dmgE = 0; air.aaciA = 0; air.aaciE = 0;
    sub.asw = 0; sub.ot = 0; sub.taken = 0; j6.jet = 0; j6.ncv = 0; ncvOf.clear(); sp6.dmg = 0; sp6.ise = 0; sp6.nz = 0; cf7.main = 0; cf7.escort = 0;
    const { envRng, combatRng } = R.createTrialRngs(seed, t);
    const simOpts = { ...base, envRng, combatRng, ...(base.battleDetection !== false ? { detectRng: R.createDetectRng(seed, t) } : {}), nodeCombatRng: (nodeId, visit) => R.createKeyedCombatRng(seed, t, nodeId, visit) };
    if (lbPrep) { simOpts.lbasRng = R.createLbasRng(seed, t); if (lbPrep.raidSpec) simOpts.lbasRaidRng = R.createLbasRng((seed ^ 0x52414944) >>> 0, t); }
    if (suPrep) simOpts.supportRngs = Object.fromEntries(Object.entries(SU_SALT).map(([k, salt]) => [k, R.createSupportRng((seed ^ salt) >>> 0, t)]));
    const r = S.simulateOneSortie(shipDefs, mapDef, maps.ENEMIES, simOpts);
    st.n++;
    {
      const lb = r.lbas, lc = r.lbasCost || { fuel: 0, ammo: 0, steel: 0, bauxite: 0 }, raid = lb && lb.raid && lb.raid.occurred ? lb.raid : null;
      const sumOf = (o, k) => (o ? Object.values(o).reduce((a, x) => a + x[k], 0) : 0);
      const waves = lb ? lb.waves.flat() : [];
      addCost(st, 'lbFuel', Math.min(4095, lc.fuel)); addCost(st, 'lbAmmo', Math.min(255, lc.ammo)); addCost(st, 'lbBaux', Math.min(4095, lc.bauxite)); addCost(st, 'lbSteel', Math.min(2047, lc.steel));
      addCost(st, 'lbDmg', Math.min(4095, sumOf(lb && lb.nodes, 'damage'))); addCost(st, 'lbKills', Math.min(31, sumOf(lb && lb.nodes, 'kills'))); addCost(st, 'lbWaves', waves.filter((w) => w.executed).length);
      addCost(st, 'lbRaid', raid ? 1 : 0); addCost(st, 'lbRaidLoss', raid ? Math.min(2047, raid.fuelLoss + raid.bauxLoss) : 0); addCost(st, 'lbGround', raid ? Math.min(127, raid.groundLost) : 0);
      addCost(st, 'lbJaDmg', Math.min(1023, sumOf(lb && lb.ja, 'damage'))); addCost(st, 'lbContact', waves.filter((w) => w.executed && w.contact).length);
      // 第 9 块之六（9f）：各目标槽这一场的 nodeRec（lbas.js runNodeLbas：有就是执行了），打之前 / 之后的敌方制空值
      for (let j = 0; j < K.K_LBND; j++) { const x = lb && j < fpNodes.length ? lb.nodes[fpNodes[j]] : null; addCost(st, 'lbFp' + j + 'On', x ? 1 : 0); addCost(st, 'lbFp' + j + 'B', x ? x.efpBefore : 0); addCost(st, 'lbFp' + j + 'A', x ? x.efpAfter : 0); }
    }
    {
      const su = r.support || null, sc = r.supportCost || { fuel: 0, ammo: 0, bauxite: 0 }, nd = su && su.node, bs = su && su.boss;
      addCost(st, 'suFuel', Math.min(4095, sc.fuel)); addCost(st, 'suAmmo', Math.min(4095, sc.ammo)); addCost(st, 'suLost', Math.min(4095, sc.bauxite / 5));
      addCost(st, 'suNodeAtt', nd ? Math.min(15, nd.attempts) : 0); addCost(st, 'suNodeArr', nd ? Math.min(15, nd.arrivals) : 0); addCost(st, 'suNodeDmg', nd ? Math.min(4095, nd.damage) : 0); addCost(st, 'suNodeKills', nd ? Math.min(63, nd.kills) : 0);
      addCost(st, 'suBossAtt', bs ? Math.min(1, bs.attempts) : 0); addCost(st, 'suBossArr', bs ? Math.min(1, bs.arrivals) : 0); addCost(st, 'suBossDmg', bs ? Math.min(4095, bs.damage) : 0); addCost(st, 'suBossKills', bs ? Math.min(63, bs.kills) : 0);
      addCost(st, 'suBossFlag', bs && bs.flagKills ? 1 : 0); addCost(st, 'suHits', Math.min(8191, (nd ? nd.hits : 0) + (bs ? bs.hits : 0)));
      // 第 9 块之六（9f）：攻击 / 命中次数（support.js 的 fs.shots / fs.hits），道中 / 决战分开
      addCost(st, 'suNodeShots', nd ? nd.shots : 0); addCost(st, 'suNodeHits', nd ? nd.hits : 0); addCost(st, 'suBossShots', bs ? bs.shots : 0); addCost(st, 'suBossHits', bs ? bs.hits : 0);
    }
    if (r.reachedBoss) {
      st.reach++; st.rank[RANKS.indexOf(r.bossResult.rank)]++; if (r.bossResult.enemyFlagSunk) st.bossFlagSunk++; if (r.bossResult.didNight) st.bossNight++;
      const bl = r.battleLog[r.battleLog.length - 1]; st.bossSunkSum += bl.sunk.length;
    } else if (r.retreatedAt) st.retreat++;
    else st.deadEnd++;
    st.battles += r.battleCount;
    for (const k of COST_KEYS) addCost(st, k, r[k] || 0);
    addCost(st, 'damconUsed', r.damconUsed || 0);
    addCost(st, 'planesLost', Math.min(4095, (r.bauxCost || 0) / 5)); addCost(st, 'airSunk', Math.min(127, air.sunk));
    addCost(st, 'detectFail', Math.min(15, r.battleLog.filter((b) => b.detectFail).length));
    addCost(st, 'airDmgAlly', Math.min(1023, air.dmgA)); addCost(st, 'airDmgEnemy', Math.min(4095, air.dmgE));
    addCost(st, 'aaciAlly', Math.min(31, air.aaciA)); addCost(st, 'aaciEnemy', Math.min(31, air.aaciE));
    if (r.reachedBoss) st.bossAir[(r.bossResult && r.bossResult.airState) || 0]++;
    const kr = [0, 0, 0], kb = [0, 0, 0];
    for (const b of r.battleLog) for (const st2 of b.sunk) { const c = killCls(st2); if (c >= 0) (b.boss ? kb : kr)[c]++; }
    for (let c = 0; c < 3; c++) { addCost(st, KR[c], Math.min(127, kr[c])); addCost(st, KB[c], Math.min(7, kb[c])); }
    // 第 9 块之四：击沉目标——同 runMonteCarlo 的 trialMetrics.kills（battleLog 每一战的 sunk 里舰种在集合里的，按 b.boss 分道中 / Boss）
    if (ktSet) { let a = 0, b2 = 0; for (const b of r.battleLog) for (const st2 of b.sunk) if (ktSet.has(st2)) { if (b.boss) b2++; else a++; } addCost(st, 'ktRoute', Math.min(1023, a)); addCost(st, 'ktBoss', Math.min(31, b2)); }
    addCost(st, 'aswDmg', Math.min(511, sub.asw)); addCost(st, 'openTorpDmg', Math.min(511, sub.ot)); addCost(st, 'openTaken', Math.min(127, sub.taken));
    addCost(st, 'tpDelivered', r.tpDelivered || 0);
    addCost(st, 'jetSteel', Math.min(4095, r.jetSteel || 0)); addCost(st, 'jetDmg', Math.min(1023, j6.jet)); addCost(st, 'ncvDmg', Math.min(1023, j6.ncv));
    {
      const tf = r.touchFired, kd = tf ? SP_KIND[tf.kind] : 0;
      if (tf && !(kd >= 1 && kd <= 7)) throw new Error('JS 参考: 没有见过的特殊攻击 ' + tf.kind);
      addCost(st, 'touchFired', tf ? 1 : 0); addCost(st, 'touchBoss', tf && tf.atBoss ? 1 : 0);
      for (let q = 1; q <= 7; q++) addCost(st, 'touchK' + q, kd === q ? 1 : 0);
      if (tf) st.touchNode[nodeOf[tf.node]]++;
      addCost(st, 'kongouUses', Math.min(3, r.kongouTouches || 0)); addCost(st, 'kongouBoss', r.kongouAtBoss ? 1 : 0); addCost(st, 'subFleetBattles', Math.min(15, r.subSuppliesUsed || 0));
      addCost(st, 'spDmg', Math.min(16383, sp6.dmg)); addCost(st, 'iseCI', Math.min(255, sp6.ise)); addCost(st, 'nightZuiun', Math.min(255, sp6.nz));
      addCost(st, 'cfNightMain', Math.min(15, cf7.main)); addCost(st, 'cfNightEscort', Math.min(15, cf7.escort));
    }
    lastRank.fill(0);
    for (const b of r.battleLog) lastRank[nodeOf[b.node]] = RANKS.indexOf(b.rank) + 1;
    for (let k = 0; k < K.K_MAXNODES; k++) st.nodeRank[k * 8 + lastRank[k]]++;
    st.firstRank[r.battleLog.length ? RANKS.indexOf(r.battleLog[0].rank) : 7]++;
    if (r._allyFleet) r._allyFleet.forEach((s, k) => {
      st.hpSum[k] += s.hp; st.hpSq[k] += s.hp * s.hp;
      if (s.hp <= 0) st.sunk[k]++; else if (4 * s.hp <= s.maxHp) st.taiha[k]++; else if (2 * s.hp <= s.maxHp) st.chuuha[k]++;
    });
    if (onProgress && (t + 1) % 50000 === 0) onProgress(t + 1);
  }
  st.seconds = Number(process.hrtime.bigint() - t0) / 1e9;
  globalThis.__kcAir = prevAir; globalThis.__kcAaci = prevAaci; globalThis.__kcDmg = prevDmg; globalThis.__kcCnt = prevCnt; globalThis.__kcCfPhase = prevCf;
  return st;
}

module.exports = { K, SIM_DIR, loadEngine, compileBatch, reportDecoder, mainRecords, compileMap, compileLoadouts, OPTION_TABLE, checkPracticeOptions, PRACTICE_DEFAULTS, PRACTICE_IGNORED, PRACTICE_NOOP, _shipBlockCached: shipBlockCached, _shipCacheOf: shipCacheOf, shipCacheStats, clearShipCache, depotExact, airRawStats, maxBattleVisits, fullRouteEdges, sunkRouteUnderRetreat, writeBatch, refRun, statsFromKernel, newStats, RANKS, COST_KEYS, EXTRA_KEYS, LB_KEYS, SU_KEYS, SU2_KEYS, LBFP_KEYS, makePool, unsupported, AIR_KEYS, SUB_KEYS, J6_KEYS, SP_KEYS, CF_KEYS, KT_KEYS, SP_KIND, tpDelivered, withRandom };
