'use strict';
// 第 8 块（下之一）：支援舰队的编译层（compile.js 的 compileBatch 调用）。
// 规则都在引擎的 support.js 里：prepareSupport（编成的种类、士气、到达率、成本）、gunBase、gunFormMods、pickSupportTarget……能直接调的直接调；
// support.js 没有导出的常数 / 小函数（GUN_EVA_FORM、AIR_EVA_FORM、TORP_SUPPORT_ACC_BASE、moraleAcc、moraleTorpAcc、rawEquipAcc、AIR_ATTACK_TYPES、
// isAswSupportPlane、ptEvaTerm……）由 compile.js 的 loadEngine 在内存里给 support.js 的 module.exports 加一个 __kc 字段带出来（磁盘文件不动），这里不抄。
// 公式的组合（命中项 / 攻击力表）是这里写的，所以再「让引擎真的打一次」核对：炮击 / 雷击支援对靶舰跑引擎的 runSupport（各交战形态 × 各阵型 × 各舰），
// 比较命中率 / 暴击率 / 攻击力；航空 / 对潜支援对靶舰按每一格、每一个机数跑一次，比较命中率 / 暴击率 / 攻击力。对不上就拒绝（unsupported）。
//   地图级（与配装无关）：createSupportMap —— 地图参数块的 M_SU / M_SUCRIT、敌舰的 S_SU_EVA（支援打它时的回避项）与制空值表 PS_LBFP；
//   配装级：compileSupportLoadout —— 配装参数块的 L_SU 区（两支舰队、各舰的攻击力 / 命中项表、各格的表、到达率、成本）。
const path = require('path');

const TYPE_CODE = { shelling: 1, torpedo: 2, aerial: 3, asw: 4 };
const AAR_SHIP = [1, 0.6, 0.5, 0.4], AAR_FLEET = [1, 0.7, 0.5, 0.4];

function engineSupport(E) {
  const SP = E.support;
  if (!SP || !SP.__kc) throw new Error('support.js 没有带出内部函数（loadEngine 的补丁没有生效）');
  return SP;
}

// 地图级。没有 supportAllowed 的图返回 null（内核里支援的分支都不走；prepareSupport 对这些图本来就报 400）
function createSupportMap(E, K, mapDef, MP, epool, unsupported) {
  if (!mapDef || mapDef.supportAllowed !== true) return null;
  const SP = engineSupport(E), SI = SP.__kc, C = E.combat, CT = E.constants;
  MP[K.M_SU] = SP.AIR_SUPPORT_ACC; MP[K.M_SU + 1] = SP.ASW_SUPPORT_ACC;
  const crits = [1.0, 1.2, SP.AIR_SUPPORT_CRIT, SP.ASW_SUPPORT_CRIT];   // 炮击 / 雷击支援的 1.0 / 1.2 写在 runGunSupport 里（下面的探测核对）
  crits.forEach((c, r) => { for (let h = 0; h <= 96; h++) MP[K.M_SUCRIT + r * 97 + h] = Math.floor(c * Math.sqrt(h)) + 1; });
  if (SP.AIR_SUPPORT_POST !== 1 || SP.AIR_SUPPORT_FIX !== 0.125) throw unsupported(`航空支援的上限后倍率 ${SP.AIR_SUPPORT_POST} / 第二阶段固定击坠的系数 ${SP.AIR_SUPPORT_FIX} 与内核的写法不同（1 / 1/8）`);
  if (SP.SUPPORT_CAP !== 170) throw unsupported(`支援的上限 ${SP.SUPPORT_CAP}`);
  // 敌联合舰队：支援第二阶段的舰队防空补正取 ENEMY_CF_FORMATIONS 的整条（makeNodeCtx 的 cf.fleetAA），内核用阵型表里主力那一行——核对相同
  for (const [f, cf] of Object.entries(CT.ENEMY_CF_FORMATIONS)) if (cf.fleetAA !== cf.main.fleetAA) throw unsupported(`敌联合舰队阵型 ${f} 的舰队防空补正与主力舰队的不同`);
  // 固定击坠的整数式（单精度版；双精度版照 JS 的浮点式）：与 JS 的 floor(floor(X × Mod_CF × 0.75 / 8) × 0.125) 在用得到的范围内处处相同才用
  for (const m of [1, CT.CF_BATTLE.aaModCF.main, CT.CF_BATTLE.aaModCF.escort]) {
    const m100 = Math.round(m * 100);
    for (let X = 0; X <= 2000; X++) if (Math.floor(Math.floor(X * m * 0.75 / 8) * 0.125) !== Math.floor(Math.floor((X * m100 * 300) / 320000) / 8)) throw unsupported(`支援第二阶段固定击坠的整数式与 JS 不同（Mod_CF ${m}，X = ${X}）`);
  }
  const untracked = new Set();
  return {
    untracked,
    // 敌舰的参数块：S_SU_EVA 与各飞机格的 PS_LBFP。info = shipBlock 的返回值；nodeId = 所在节点
    enemy(ship, role, out, off, info, nodeId) {
      const pt = C.isPtBoat(ship) && SI.PT_SUPPORT.eva != null;
      for (let r = 1; r <= 7; r++) {
        const F = r <= 6 ? CT.FORMATIONS[r] : null;
        const gm = r <= 6 ? (SI.GUN_EVA_FORM[r] || 1.0) : 1.0, tm = r <= 6 ? ((F && F.torpEva) || 1.0) : 1.0, am = r <= 6 ? (SI.AIR_EVA_FORM[r] || 1.0) : 1.0;
        const v = [pt ? SI.ptEvaTerm(ship, gm) : C.calcEvasionTerm(ship, gm, {}), pt ? SI.ptEvaTerm(ship, tm) : C.calcEvasionTerm(ship, tm, { isTorp: true }), C.calcEvasionTerm(ship, am, { isAir: true })];
        v.forEach((x, q) => { if (!Number.isInteger(x)) throw unsupported(`敌方 ${ship.name}: 支援打它时的回避项 ${x} 不是整数`); out[off + K.S_SU_EVA + q * 7 + r - 1] = x; });
      }
      info.planeSlots.forEach((p, k) => {
        const tab = []; for (let n = 0; n <= p.max; n++) tab.push(Math.floor((p.e.aa || 0) * Math.sqrt(n)));
        out[off + K.S_PS + k * K.PS_N + K.PS_LBFP] = epool.put(tab, `lbfp|${ship.masterId}|${p.i}`);
        if (!C.isAnyPlane(p.e)) untracked.add(nodeId);
      });
      // 航空支援的第一阶段看全部飞机格（isAnyPlane）；内核只跟踪参加航空战的格。跟踪不到的格有飞机 = 这个节点不能有航空 / 对潜支援
      if ((ship.equips || []).some((e, i) => C.isAnyPlane(e) && (ship.planes[i] || 0) > 0 && !info.planeSlots.some((p) => p.i === i))) untracked.add(nodeId);
    },
  };
}

// 靶舰：深海一侧（没有士气 / 燃料补正），装甲 1（伤害 = floor(攻击力 − 0.7) = 攻击力 − 1），回避可调
function probeShip(E, stype, baseEva) {
  const t = E.combat.cloneShipForSortie({ name: '(probe)', stype, lv: 1, luck: 1, maxHp: 9999, hp: 9999, armor: 1, baseEva: 0, baseAsw: 0, baseAa: 0, equips: [] }, true);
  t.baseEva = baseEva; t.eqEva = 0; t.isFlagship = false; t.slotPos = 1;
  return t;
}
function withHooks(handler, body) {
  const keep = { su: globalThis.__kcSu, evt: globalThis.__kcEvt, dmg: globalThis.__kcDmg, cnt: globalThis.__kcCnt, cf: globalThis.__kcCfPhase };
  globalThis.__kcSu = handler; globalThis.__kcEvt = null; globalThis.__kcDmg = null; globalThis.__kcCnt = null; globalThis.__kcCfPhase = null;
  try { return body(); } finally { globalThis.__kcSu = keep.su; globalThis.__kcEvt = keep.evt; globalThis.__kcDmg = keep.dmg; globalThis.__kcCnt = keep.cnt; globalThis.__kcCfPhase = keep.cf; }
}
function withRandom(fn, body) { const prev = Math.random; Math.random = fn; try { return body(); } finally { Math.random = prev; } }
const freshState = (f) => ({ ships: f.ships.map((s) => ({ ...s, planes: s.planes.slice() })), attempts: 0, arrivals: 0, damage: 0, kills: 0, flagKills: 0, planesLost: 0, shots: 0, hits: 0, nodes: {} });

let ptProbeCache = null;
// 配装级：把 supportOpt（出击选项，同 sortie.js 的 options.support）编进 FP[base + L_SU ...]。返回 meta（null = 不带支援）
function compileSupportLoadout(E, K, mapDef, supportOpt, mainShips, FP, base, suMap, makePool, unsupported) {
  const B = base + K.L_SU;
  FP[B + K.SU_ON] = 0;
  for (let k = 0; k < 2; k++) FP[B + K.SU_K + k * K.SK_N + K.SK_ON] = 0;
  if (supportOpt == null || supportOpt === false) return null;
  const SP = engineSupport(E), SI = SP.__kc, I = SP._internal, C = E.combat, CT = E.constants, { ETYPE } = CT;
  const prep = SP.prepareSupport(mapDef, supportOpt);   // （输入错误 / 不能派支援的图：照样抛引擎的 400 INVALID_SUPPORT）
  if (!prep) return null;
  SP.assertNoMainOverlap(prep, mainShips);
  if (!suMap) throw new Error('能派支援的地图没有建地图级的支援数据');
  const poolData = [];
  const pool = makePool(poolData, K.L_SU + K.SU_POOL, K.K_SUPOOL, '支援舰队的表池');
  const nodeIds = Object.keys(mapDef.nodes);
  FP[B + K.SU_ON] = 1;
  const meta = {};
  const engMods = [...CT.ENGAGEMENTS.map((e) => e.mod), 1.0];   // 下标 0~3 = 内核的 s->engId（同航 / 反航 / T 有利 / T 不利），4 = 夜战点（1.0）
  if (CT.ENGAGEMENTS.length !== 4) throw unsupported('交战形态不是 4 种');
  const allyRow = (r) => (r <= 6 ? { info: { allyForm: CT.FORMATIONS[r] }, isCF: false } : { info: { allyForm: CT.FORMATIONS[1] }, isCF: true });
  for (const [k, kind] of [[0, 'node'], [1, 'boss']]) {
    const f = prep.fleets[kind];
    if (!f) continue;
    const KB = B + K.SU_K + k * K.SK_N;
    const ty = TYPE_CODE[f.type];
    if (!ty) throw unsupported(`支援的种类 ${f.type}`);
    if (f.ships.length > K.K_SUSH) throw unsupported(`支援舰队 ${f.ships.length} 艘`);
    FP[KB + K.SK_ON] = 1; FP[KB + K.SK_TYPE] = ty; FP[KB + K.SK_ARR] = f.arrivalRate; FP[KB + K.SK_NS] = f.ships.length;
    FP[KB + K.SK_FUEL] = f.fullCost.fuel; FP[KB + K.SK_AMMO] = f.fullCost.ammo;
    const gun = ty <= 2, torp = ty === 2;
    // 航空 / 对潜支援：会到场的节点上有内核不跟踪的敌方飞机格 -> 拒绝
    if (!gun) for (const id of nodeIds) {
      const t = mapDef.nodes[id].type;
      if ((kind === 'boss' ? t === 'boss' : (t === 'battle' || t === 'aerial_battle')) && suMap.untracked.includes(id)) throw unsupported(`${kind === 'boss' ? '决战' : '道中'}支援（航空 / 对潜）会到场的节点 ${id} 有带着内核不跟踪的飞机格的敌舰`);
    }
    const shipMeta = [];
    f.ships.forEach((s, i) => {
      const HB = KB + K.SK_SH + i * K.SH_N;
      let atk = 0;
      if (gun) {
        const gb = I.gunBase(s);
        atk = torp ? (((s.baseTorp || 0) + (s.eqTorp || 0)) > 0 ? 1 : 0) : (gb != null ? 1 : 0);
        for (let r = 1; r <= 7; r++) {
          const ctx = allyRow(r), mods = I.gunFormMods(ctx);
          for (let e5 = 0; e5 < 5; e5++) {
            const p = torp || gb == null ? 0 : Math.floor(C.applyCap(gb * engMods[e5] * mods.pow, SP.SUPPORT_CAP));
            FP[HB + K.SH_POW + e5 * 7 + r - 1] = p;
            FP[HB + K.SH_PTP + e5 * 7 + r - 1] = torp || gb == null ? 0 : Math.floor(C.calcPtPower(p, s, 'shell'));
          }
          const accBase = (torp ? SI.TORP_SUPPORT_ACC_BASE : SP.SUPPORT_ACC_BASE) + 2 * Math.sqrt(s.lv || 1) + 1.5 * Math.sqrt(s.luck || 0) + SI.rawEquipAcc(s);
          FP[HB + K.SH_ACC + r - 1] = Math.floor(accBase * (torp ? mods.torpAcc * SI.moraleTorpAcc(s.cond) : mods.acc * SI.moraleAcc(s.cond)));
        }
      }
      FP[HB + K.SH_ATK] = atk;
      const eqs = s.equips || [];
      for (let j = K.K_NSLOT; j < eqs.length; j++) if (eqs[j] && (s.planes[j] || 0) > 0) throw unsupported(`支援舰 ${s.name} 的第 ${j + 1} 格有飞机（内核只有 ${K.K_NSLOT} 格）`);
      const slots = [];
      for (let j = 0; j < K.K_NSLOT; j++) {
        const L = HB + K.SH_SL + j * K.SL_N, e = eqs[j], n0 = s.planes[j] || 0;
        FP[L + K.SL_FL] = 0; FP[L + K.SL_MAX] = 0; FP[L + K.SL_FPT] = -1; FP[L + K.SL_AAR] = 0; FP[L + K.SL_PT] = -1; FP[L + K.SL_PTA] = -1;
        if (gun || !e || !(n0 > 0)) continue;
        if (n0 > 255) throw unsupported(`支援舰 ${s.name} 第 ${j + 1} 格 ${n0} 架`);
        let fl = K.SLF_ON;
        const s1s = C.isAirCombatPlane(e) && e.type2 !== ETYPE.AUTOGYRO && e.type2 !== ETYPE.ASW_PATROL;
        const s1a = ty === 4 && SI.isAswSupportPlane(e);
        const ats = SI.AIR_ATTACK_TYPES.has(e.type2);
        if (s1s) fl |= K.SLF_S1S;
        if (s1a) fl |= K.SLF_S1A | K.SLF_ATA;
        if (ats) fl |= K.SLF_ATS;
        if (e.type2 === ETYPE.TORP_BOMBER) fl |= K.SLF_TB;
        if (e.type2 === ETYPE.JET_FIGHTER_BOMBER) fl |= K.SLF_JETB;
        FP[L + K.SL_FL] = fl; FP[L + K.SL_MAX] = n0;
        if (s1s || s1a) FP[L + K.SL_FPT] = pool.put(Array.from({ length: n0 + 1 }, (_, n) => Math.floor((e.aa || 0) * Math.sqrt(n))), null);
        const [aS, aF] = CT.getPlaneAAR(e.id), ai = AAR_SHIP.indexOf(aS), af = AAR_FLEET.indexOf(aF);
        if (ai < 0 || af < 0) throw unsupported(`支援舰 ${s.name} 的 ${e.name} 的对空射击回避 ${aS} / ${aF} 不在表里`);
        FP[L + K.SL_AAR] = ai + 4 * af;
        if (ats) {
          const tab = [];
          for (const m of (e.type2 === ETYPE.TORP_BOMBER ? [0.8, 1.5] : [null])) for (let n = 0; n <= n0; n++) {
            const pre = m != null ? m * ((e.torp || 0) * Math.sqrt(n) + 3) : (e.bomb || 0) * Math.sqrt(n) + 3;
            tab.push(Math.floor(C.applyCap(pre, SP.SUPPORT_CAP)));
          }
          FP[L + K.SL_PT] = pool.put(tab, null);
        }
        if (s1a) FP[L + K.SL_PTA] = pool.put(Array.from({ length: n0 + 1 }, (_, n) => Math.floor(C.applyCap(Math.floor(Math.floor(0.6 * (e.asw || 0)) * Math.sqrt(n) + 3), SP.SUPPORT_CAP))), null);
        slots.push(`${e.name}×${n0}`);
      }
      shipMeta.push({ name: s.name, lv: s.lv, cond: s.cond, atk, slots });
    });
    poolData.forEach((v, q) => { FP[base + K.L_SU + K.SU_POOL + q] = v; });   // （探测要读表）
    probeFleet(E, K, SP, f, FP, KB, base, ty, unsupported);
    meta[kind] = { type: f.type, typeCode: ty, arrivalRate: f.arrivalRate, cond: f.cond, fullCost: { ...f.fullCost }, ships: shipMeta };
  }
  poolData.forEach((v, q) => { FP[base + K.L_SU + K.SU_POOL + q] = v; });
  meta.poolUsed = poolData.length;
  return meta;
}

// 「让引擎真的打一次」：用靶舰跑引擎的 runSupport，经 support.js 里的钩子（__kcSu）取回命中率 / 暴击率 / 攻击力，与上面编出来的表逐项比较
function probeFleet(E, K, SP, f, FP, KB, base, ty, unsupported) {
  const I = SP._internal, C = E.combat, CT = E.constants;
  const MPcrit = (row, h) => Math.floor([1.0, 1.2, SP.AIR_SUPPORT_CRIT, SP.ASW_SUPPORT_CRIT][row] * Math.sqrt(h)) + 1;
  const engMods = [...CT.ENGAGEMENTS.map((e) => e.mod), 1.0];
  const who = (i) => `支援舰 ${f.ships[i].name}`;
  if (ty <= 2) {
    const torp = ty === 2;
    if (!ptProbeCache) ptProbeCache = Object.values(E.maps.ENEMIES).filter((e) => C.isPtBoat({ ...e, isEnemy: true })).map((e) => C.cloneShipForSortie(e, true)).find((x) => C.isPtBoat(x));
    f.ships.forEach((s, i) => {
      const HB = KB + K.SK_SH + i * K.SH_N;
      if (!FP[HB + K.SH_ATK]) return;
      for (let r = 1; r <= 7; r++) for (let e5 = 0; e5 < 5; e5++) for (const pt of [false, true]) {
        const acc = FP[HB + K.SH_ACC + r - 1];
        // 靶舰的回避项调到让「命中项 − 回避项」落在 10~96 里（命中率才看得出命中项）
        let t = null, eva = 0;
        if (pt) { if (!ptProbeCache) continue; t = { ...ptProbeCache, hp: ptProbeCache.maxHp, slotPos: 1, isFlagship: false }; }
        else {
          for (let b = -1; b < 40; b++) { const x = probeShip(E, 2, b); const ev = C.calcEvasionTerm(x, 1.0, torp ? { isTorp: true } : {}); if (acc - ev <= 60 || b === 39) { t = x; eva = ev; break; } }
        }
        const recs = [];
        const enemyMain = [t];
        const info = { allyForm: r <= 6 ? CT.FORMATIONS[r] : CT.FORMATIONS[1], enemyForm: CT.FORMATIONS[1], engMod: engMods[e5], isNightStart: e5 === 4, enemyEscort: r === 7 ? [probeShip(E, 2, 0)] : null };
        if (r === 7) { info.enemyEscort[0].slotPos = 6; }
        withHooks((ev, ...a) => { if (ev === 'gun') recs.push(a); }, () => withRandom(() => 0.3, () => I.runSupport(f, freshState(f), { damage: 0, kills: 0 }, enemyMain, info)));
        const rec = recs.find((x) => x[0].slotPos === i && x[1] === t);
        if (!rec) throw unsupported(`${who(i)}: 引擎的炮击支援没有打靶舰（阵型 ${r}，交战形态 ${e5}）`);
        const [, , hitPct, critPct, pw] = rec;
        const wantPw = torp ? 0 : FP[HB + (pt ? K.SH_PTP : K.SH_POW) + e5 * 7 + r - 1];
        if (pw !== wantPw) throw unsupported(`${who(i)}: ${torp ? '雷击' : '炮击'}支援的攻击力 ${pw} 与编译层的 ${wantPw} 不一致（阵型 ${r}，交战形态 ${e5}${pt ? '，打 PT' : ''}）`);
        if (!pt) {
          const hc = Math.min(Math.max(acc - eva, 10), 96);
          if (acc - eva >= 10 && acc - eva <= 96 && (hitPct !== hc + 1 || critPct !== MPcrit(torp ? 1 : 0, hc))) throw unsupported(`${who(i)}: ${torp ? '雷击' : '炮击'}支援的命中率 / 暴击率 ${hitPct} / ${critPct} 与编译层的 ${hc + 1} / ${MPcrit(torp ? 1 : 0, hc)} 不一致（阵型 ${r}）`);
        }
      }
    });
    return;
  }
  // 航空 / 对潜支援：只留一格有飞机，对一艘靶舰（对潜 = 靶潜艇）跑一次，随机数全给 0（第一阶段损失 floor(n × C/4 / 10)、第二阶段 0、
  // 命中且暴击、舰攻取 × 0.8、对潜取 × 1.2）；每格、每个机数都跑
  const C1 = CT.AIR_STATES[1].C;
  const modes = ty === 4 ? ['surface', 'asw'] : ['surface'];
  for (const mode of modes) {
    const target = probeShip(E, mode === 'asw' ? 13 : 2, 0);
    const evaAir = C.calcEvasionTerm(target, 1.0, { isAir: true });
    const hc = Math.min(Math.max((mode === 'asw' ? SP.ASW_SUPPORT_ACC : SP.AIR_SUPPORT_ACC) - evaAir, 10), 96);
    f.ships.forEach((s, i) => {
      for (let j = 0; j < K.K_NSLOT; j++) {
        const L = KB + K.SK_SH + i * K.SH_N + K.SH_SL + j * K.SL_N, fl = FP[L + K.SL_FL], n0 = FP[L + K.SL_MAX];
        if (!(fl & K.SLF_ON)) continue;
        const s1 = mode === 'asw' ? (fl & K.SLF_S1A) : (fl & K.SLF_S1S), at = mode === 'asw' ? (fl & K.SLF_ATA) : (fl & K.SLF_ATS);
        for (let n = 1; n <= n0; n++) {
          const fs = freshState(f); target.hp = target.maxHp;   // （靶舰每次回满：同一个对象，不然会被打沉）
          fs.ships.forEach((x, q) => { x.planes = x.planes.map((v, jj) => (q === i && jj === j ? n : 0)); });
          const recs = [];
          withHooks((ev, ...a) => { if (ev === 'airShot' || ev === 'airDmg') recs.push([ev, ...a]); }, () => withRandom(() => 0, () => I.runSupport(f, fs, { damage: 0, kills: 0 }, [target], { allyForm: CT.FORMATIONS[1], enemyForm: CT.FORMATIONS[1], engMod: 1, isNightStart: false })));
          const shot = recs.find((x) => x[0] === 'airShot'), dmg = recs.find((x) => x[0] === 'airDmg');
          if (!at) { if (shot) throw unsupported(`${who(i)} 第 ${j + 1} 格：编译层认为它不攻击，引擎的${mode === 'asw' ? '对潜' : '航空'}支援却攻击了`); continue; }
          if (!shot || !dmg) throw unsupported(`${who(i)} 第 ${j + 1} 格（${n} 架）：引擎的${mode === 'asw' ? '对潜' : '航空'}支援没有攻击靶舰`);
          const l1 = s1 ? Math.min(n, Math.floor((fl & K.SLF_JETB) ? n * (C1 / 4) / 10 * 0.6 : n * (C1 / 4) / 10)) : 0, n2 = n - l1;
          const [, , , , hitPct, critPct] = shot;
          if (hitPct !== hc + 1 || critPct !== MPcrit(mode === 'asw' ? 3 : 2, hc)) throw unsupported(`${who(i)} 第 ${j + 1} 格：航空支援的命中率 / 暴击率 ${hitPct} / ${critPct} 与编译层的不一致`);
          let want;
          if (mode === 'asw') want = Math.floor(FP[base + FP[L + K.SL_PTA] + n2] * 1.5) * 1.75 * 1.2;
          else want = Math.floor(FP[base + FP[L + K.SL_PT] + n2] * 1.5);
          if (dmg[4] !== want) throw unsupported(`${who(i)} 第 ${j + 1} 格（${n} 架）：${mode === 'asw' ? '对潜' : '航空'}支援的攻击力 ${dmg[4]} 与编译层的 ${want} 不一致`);
        }
      }
    });
  }
}

module.exports = { createSupportMap, compileSupportLoadout, TYPE_CODE };
