'use strict';

// Wave 104 (geminireview3 §87, M1): support expedition fleets (支援艦隊: 前衛支援 = en-route support, 艦隊決戦支援 = boss support).
// Everything here runs only when a run gets options.support: runs without support never call this module (no random draw, no
// result key), so every default result and pin stays bit-identical.
//
// Engine option (built by src/supportIo.js from the port, or by library callers):
//   options.support = { node?: { ships: [shipDef], cond: 'none' | 'flag' | 'all' | 'snapshot', label? },
//                       boss?: { ... } }
// Flow per sortie: createSortieState -> battleHook at every battle node (arrival roll on the fleet's arrival stream;
// the returned hook runs the support attacks inside simulateBattle, on the fleet's attack stream) -> finishSortie (costs).
// Block 9 B: sorties run in the native kernel (kcsim); its compile layer reads these rules, with in-memory patches of this file.
// Sources (fetched 2026-12): ww = wikiwiki 支援艦隊 / 命中と回避について / 戦闘について, en = en.kancollewiki Support_Expedition /
// Damage_Calculations / Accuracy,_Evasion_and_Criticals, kancolle-replay js/kcsim.js @ ef68754 (KR). Where they disagree or mark a
// value 推定, the KCNav battle records decide (data/kcnav/support_validation.json); where no record exists the comment says so.
//   Maps: world 5 + events only (ww / en). Nodes: en-route support at non-boss battle nodes; night-start nodes: shelling / long-range
//   torpedo support only; aerial-battle nodes: aerial support only; air-raid nodes: none; submarine-only enemies: only ASW support
//   attacks (ww). Order: after the fleet's aerial combat, before the opening ASW; at a night-start node before the night battle.
//   Composition: >= 2 DD (DE do not count). Type (ww order): aerial first, then shelling, else long-range torpedo; ASW patrol replaces
//   aerial when a CVL and an ASW ship carry ASW planes (classifyType).
//   Arrival (ww = en, ww marks it 推定): en-route 51 + 15 (sparkled flagship) + 5 x sparkled escorts (max 91 %), boss 86 + ... (100 %
//   with the flagship sparkled); fatigue does not lower it.
//   Cost (en / ww): fuel 50 % and ammo 80 % (40 % with >= 3 CV / CVL / AV) of each ship's max, rounded up, charged for every dispatch
//   whether it arrived or not; bauxite 5 per plane shot down. The consumption is paid back at the next resupply, so a married ship
//   pays floor(0.85 x it) (never below 1) like every resupply (en Supply / KC3 Ship.calcResupplyCost).

const { STYPE, ETYPE, FORMATIONS, CF_BATTLE, AIR_STATES, getPlaneAAR } = require('./constants');
const { withRng } = require('./rng');
const C = require('./combat');
const LB = require('./lbas');

const { cloneShipForSortie, applyDamage, calcEvasionTerm, applyCap, isAlive, isSub, isCarrier, isPtBoat, randInt, pickTarget, getVanguardHitMult } = C;

const SUPPORT_CAP = 170; // shelling / torpedo / aerial / ASW support cap (raised from 150 on 2021-03-01; ww / en), night included
const SUPPORT_COST = { fuelPct: 50, ammoPctGun: 80, ammoPctAir: 40 };
const ARRIVAL = { node: 51, boss: 86, flag: 15, perEscort: 5 };

const KIND_LABEL = { node: '道中支援', boss: '决战支援' };
const TYPE_LABEL = { shelling: '炮击支援', aerial: '航空支援', asw: '对潜支援哨戒', torpedo: '雷击支援（长距离雷击）' };
const COND_LABEL = { none: '不闪（士气 49）', flag: '旗舰闪', all: '全闪', snapshot: '快照士气' };
const COND_POLICIES = Object.keys(COND_LABEL);
// Sparkle threshold (キラ, cond >= 50) for the arrival bonus; a sparkled ship is simulated at cond 53 (accuracy modifier x1.2 is
// the same for every cond >= 50), an unsparkled one at 49 (the cond of a ship that rested to full).
const SPARKLE_COND = 53;
const PLAIN_COND = 49;
const isSparkled = (cond) => Number(cond) >= 50;

function supportError(msg) {
  const err = new Error(msg);
  err.statusCode = 400;
  err.code = 'INVALID_SUPPORT';
  return err;
}

// ---------------------------------------------------------------------------------------------------------------------
// Composition: type decision, sparkle policy, arrival rate
// ---------------------------------------------------------------------------------------------------------------------
function condOfPolicy(policy, ship, idx) {
  if (policy === 'snapshot') return Number.isFinite(Number(ship.cond)) ? Number(ship.cond) : PLAIN_COND;
  if (policy === 'all') return SPARKLE_COND;
  if (policy === 'flag') return idx === 0 ? SPARKLE_COND : PLAIN_COND;
  return PLAIN_COND; // 'none'
}

// Planes able to attack surface ships in an aerial support (ww / en: 艦攻 / 艦爆 / 水爆 / 噴式) and planes of an ASW patrol support
// (ww: 艦攻 / 艦爆 / 水偵 / 水戦 / 水爆 / 回転翼機 / 対潜哨戒機 / 大型飛行艇 with ASW >= 1; fighters, carrier recon and jets do not).
const AIR_ATTACK_TYPES = new Set([ETYPE.DIVE_BOMBER, ETYPE.TORP_BOMBER, ETYPE.SEAPLANE_BOMBER, ETYPE.JET_FIGHTER_BOMBER]);
const ASW_PLANE_TYPES = new Set([ETYPE.TORP_BOMBER, ETYPE.DIVE_BOMBER, ETYPE.SEAPLANE_RECON, ETYPE.SEAPLANE_FIGHTER, ETYPE.SEAPLANE_BOMBER,
  ETYPE.AUTOGYRO, ETYPE.ASW_PATROL, ETYPE.FLYING_BOAT]);
const isAswSupportPlane = (e) => !!e && ASW_PLANE_TYPES.has(e.type2) && (e.asw || 0) >= 1;
// (equipment, slot size) of the main slots of a ship definition (port ship / test def: equips aligned with slotPlanes)
function slotsOf(d) {
  const out = [];
  const eqs = d.equips || [];
  for (let i = 0; i < eqs.length; i++) if (eqs[i]) out.push({ e: eqs[i], n: (d.slotPlanes && d.slotPlanes[i]) || 0 });
  return out;
}
const hasAswPlane = (d) => slotsOf(d).some((x) => x.n >= 1 && isAswSupportPlane(x.e));
const hasAirAttacker = (d) => slotsOf(d).some((x) => x.n >= 1 && AIR_ATTACK_TYPES.has(x.e.type2));

// Support type (ww 支援艦隊「支援攻撃の種類」, checked in this order; en Support_Expedition lists the same thresholds):
//   1. aerial: without BB / FBB / CA: >= 1 CV / CVB / CVL, or >= 2 AV / LHA, or >= 2 BBV / CAV / AO (1 AV + 1 BBV does not count);
//      with a BB / FBB / CA: CV-types + AV / LHA >= 2. ASW patrol instead when a CVL with an ASW plane and another CVL / AV / CL / CT /
//      AO / LHA with an ASW plane (or 2 DE, en) sail with it (ww: both need an ASW >= 1 plane in a slot of size >= 1).
//   2. shelling: >= 2 battleships (BB / FBB / BBV), or battleships + CA + CAV >= 4 (kancolle-replay kcships.js getSupportType
//      and KC3 Fleet.js agree; ww's 1 battleship + 3 CA / CAV and 4 CA are cases of it; 4 CAV alone are aerial before this).
//   3. long-range torpedo otherwise.
function classifyType(ships) {
  const c = {};
  for (const s of ships) c[s.stype] = (c[s.stype] || 0) + 1;
  const n = (...ts) => ts.reduce((a, t) => a + (c[t] || 0), 0);
  if (n(STYPE.DD) < 2) return { error: `需要至少 2 艘驱逐舰（海防舰不算；当前 ${n(STYPE.DD)} 艘）` };
  const heavy = n(STYPE.BB, STYPE.FBB, STYPE.XBB, STYPE.CA);
  const carriers = n(STYPE.CV, STYPE.CVB, STYPE.CVL);
  const avLha = n(STYPE.AV, STYPE.LHA);
  const air = heavy === 0 ? (carriers >= 1 || avLha >= 2 || n(STYPE.BBV, STYPE.CAV, STYPE.AO) >= 2) : carriers + avLha >= 2;
  if (air) {
    const cvl = ships.find((s) => s.stype === STYPE.CVL && hasAswPlane(s));
    const partner = cvl && ships.some((s) => s !== cvl && [STYPE.CVL, STYPE.AV, STYPE.CL, STYPE.CT, STYPE.AO, STYPE.LHA].includes(s.stype) && hasAswPlane(s));
    const asw = !!cvl && (partner || n(STYPE.DE) >= 2);
    return { type: asw ? 'asw' : 'aerial' };
  }
  const bbs = n(STYPE.BB, STYPE.FBB, STYPE.XBB, STYPE.BBV);
  if (bbs >= 2 || bbs + n(STYPE.CA, STYPE.CAV) >= 4) return { type: 'shelling' };
  return { type: 'torpedo' };
}

function arrivalRateOf(kind, conds) {
  const flag = isSparkled(conds[0]) ? ARRIVAL.flag : 0;
  const esc = conds.slice(1).filter(isSparkled).length;
  return Math.min(100, (kind === 'boss' ? ARRIVAL.boss : ARRIVAL.node) + flag + ARRIVAL.perEscort * esc) / 100;
}

// Fleet summary for the request echo and prepare: { type, typeLabel, cond, condLabel, arrivalRate, notes } or { error }.
function describeFleet(ships, cond, kind) {
  if (!Array.isArray(ships) || !ships.length) return { error: '支援舰队为空' };
  if (ships.length > 6) return { error: `支援舰队最多 6 艘（当前 ${ships.length} 艘）` };
  const cls = classifyType(ships);
  if (cls.error) return cls;
  const type = cls.type;
  const conds = ships.map((s, i) => condOfPolicy(cond, s, i));
  const notes = [];
  if (type === 'shelling') notes.push('炮击支援火力按本队阵形：单纵 1.0 / 复纵 0.8 / 轮型 0.7 / 梯形 0.75 / 单横 0.6；本队警戒阵时 ×0.5');
  if (type === 'torpedo') notes.push('长距离雷击支援（没有满足航空 / 炮击支援的编成）：命中正常、每发只有擦伤（kancolle-replay 与 ww「微ダメ」一致）');
  if (kind === 'node') {
    if (type === 'aerial' || type === 'asw') notes.push('航空 / 对潜支援不到达开幕夜战点；航空战点只有航空支援到场；空袭点不到场');
    else notes.push('开幕夜战点也会到场（炮击 / 雷击支援）；航空战点与空袭点不到场');
  }
  if (type !== 'asw') notes.push('纯潜艇点只有对潜支援哨戒会攻击（本支援到场也不攻击）');
  else notes.push('有潜艇的点只攻击潜艇；没有潜艇的点按航空支援攻击水面舰');
  if ((type === 'aerial' || type === 'asw') && !ships.some(hasAirAttacker)) notes.push('没有可攻击水面舰的舰攻 / 舰爆 / 水爆 / 喷式机：对水面舰到场也不攻击');
  const fc = fullCostOf(ships);
  notes.push(`每次出击固定消耗 油 ${fc.fuel} / 弹 ${fc.ammo}（满油 50% / 满弹 ${fc.ammoPct}%，向上取整；不论是否到场，wiki）`);
  return { type, typeLabel: TYPE_LABEL[type], cond, condLabel: COND_LABEL[cond], conds, arrivalRate: arrivalRateOf(kind, conds), notes };
}

// Prepared fleet (once per run): ships cloned for battle with the sparkle policy applied, type, arrival rate, costs, notes.
function prepareFleet(kind, raw, where) {
  if (!raw || typeof raw !== 'object') throw supportError(`${where} 必须为对象 { ships, cond }`);
  const ships = raw.ships;
  if (!Array.isArray(ships) || !ships.length) throw supportError(`${where}.ships 必须为 1~6 艘舰娘`);
  if (ships.length > 6) throw supportError(`${where}.ships 最多 6 艘（收到 ${ships.length}）`);
  const cond = raw.cond == null ? (kind === 'node' ? 'all' : 'flag') : raw.cond;
  if (!COND_POLICIES.includes(cond)) throw supportError(`${where}.cond 无效: ${JSON.stringify(raw.cond)}（可选 ${COND_POLICIES.join(' / ')}）`);
  const info = describeFleet(ships, cond, kind);
  if (info.error) throw supportError(`${where}: ${info.error}`);
  const battleShips = ships.map((d, i) => {
    const c = cloneShipForSortie(d, false);
    c.cond = condOfPolicy(cond, d, i);
    c.hp = c.maxHp; c.fuelPct = 100; c.ammoPct = 100;
    c.slotPos = i; c.isFlagship = i === 0;
    c._support = kind;
    return c;
  });
  const gun = info.type === 'shelling' || info.type === 'torpedo';
  const fc = fullCostOf(ships);
  return {
    kind, label: raw.label || '自定义编成', cond, type: info.type, arrivalRate: info.arrivalRate,
    nightCapable: gun, aerialNodeCapable: !gun,
    ships: battleShips, fullCost: { fuel: fc.fuel, ammo: fc.ammo }, notes: info.notes,
  };
}

// options.support -> prepared object | null (no fleet). 400 INVALID_SUPPORT on maps without supportAllowed / bad input.
function prepareSupport(mapDef, opt) {
  if (opt == null) return null;
  if (typeof opt !== 'object' || Array.isArray(opt)) throw supportError('support 必须为对象 { node?, boss? }');
  const unknown = Object.keys(opt).filter((k) => k !== 'node' && k !== 'boss');
  if (unknown.length) throw supportError(`support 包含未知字段: ${unknown.join(', ')}（可用: node, boss）`);
  if (!opt.node && !opt.boss) return null;
  if (!mapDef || mapDef.supportAllowed !== true) throw supportError(`${mapDef ? mapDef.id : '该海域'} 不能派出支援舰队（目前只有第 5 海域 5-1～5-6 可派前卫 / 决战支援）`);
  const fleets = { node: null, boss: null };
  for (const kind of ['node', 'boss']) if (opt[kind]) fleets[kind] = prepareFleet(kind, opt[kind], `support.${kind}`);
  // the same ship cannot sail in both support fleets
  if (fleets.node && fleets.boss) {
    const ids = new Set(fleets.node.ships.map((s) => s.rosterId).filter(Boolean));
    const dup = fleets.boss.ships.find((s) => s.rosterId && ids.has(s.rosterId));
    if (dup) throw supportError(`${dup.name} 同时出现在道中支援和决战支援中`);
  }
  return { fleets };
}
// A sortie ship cannot also sail in a support fleet (roster id match; ships without a roster id -- tests -- are not checked).
function assertNoMainOverlap(prep, mainShips) {
  if (!prep) return;
  const ids = new Set((mainShips || []).map((s) => s && s.rosterId).filter(Boolean));
  for (const kind of ['node', 'boss']) {
    const f = prep.fleets[kind];
    const dup = f && f.ships.find((s) => s.rosterId && ids.has(s.rosterId));
    if (dup) throw supportError(`${dup.name} 同时出现在出击本队和${KIND_LABEL[kind]}中`);
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Per-sortie state, arrival, costs
// ---------------------------------------------------------------------------------------------------------------------
// rngs = { nodeArrive, nodeAttack, bossArrive, bossAttack } (runMonteCarlo, seeded) or null (draw from the Math.random in effect
// now). Plane counts of an aerial / ASW support fleet carry over between the nodes it supports (no resupply on the way).
function createSortieState(prep, rngs = null) {
  const amb = Math.random;
  const st = { fleets: {} };
  for (const kind of ['node', 'boss']) {
    const f = prep.fleets[kind];
    if (!f) continue;
    st.fleets[kind] = {
      arriveRng: (rngs && rngs[`${kind}Arrive`]) || amb,
      attackRng: (rngs && rngs[`${kind}Attack`]) || amb,
      ships: f.ships.map((s) => ({ ...s, planes: s.planes.slice() })),
      attempts: 0, arrivals: 0, damage: 0, kills: 0, flagKills: 0, planesLost: 0, shots: 0, hits: 0,
      nodes: {}, // node -> { attempts, arrivals, damage, kills }
    };
  }
  return st;
}

// Which support (if any) is rolled at a battle node of type nodeType: boss support at the boss; en-route support at a non-boss
// battle / night-start / aerial-battle node; never at air-raid nodes (ww 支援艦隊 / en Support Expedition).
function kindAt(nodeType) {
  if (nodeType === 'boss') return 'boss';
  if (nodeType === 'battle' || nodeType === 'night_start' || nodeType === 'aerial_battle') return 'node';
  return null;
}

function battleHook(state, prep, nodeId, nodeType) {
  const kind = kindAt(nodeType);
  if (!kind) return null;
  const f = prep.fleets[kind];
  const fs = state.fleets[kind];
  if (!f || !fs) return null;
  // a night-start node takes shelling / torpedo support only, an aerial-battle node aerial / ASW support only (ww): otherwise no
  // arrival roll and no attempt (the dispatch cost is charged per sortie anyway)
  if (nodeType === 'night_start' && !f.nightCapable) return null;
  if (nodeType === 'aerial_battle' && !f.aerialNodeCapable) return null;
  fs.attempts++;
  const nrec = fs.nodes[nodeId] || (fs.nodes[nodeId] = { attempts: 0, arrivals: 0, damage: 0, kills: 0 });
  nrec.attempts++;
  const u = fs.arriveRng();
  if (!(u < f.arrivalRate)) return null;
  fs.arrivals++;
  nrec.arrivals++;
  return (enemyMain, info) => withRng(fs.attackRng, () => runSupport(f, fs, nrec, enemyMain, info || {}));
}

// Married ships (Lv >= 100) resupply 85 % of what they used (floor, never below 1 when anything was used), like the sortie
// fleet's resupply (KC3 Ship.calcResupplyCost).
function resupplyOf(ship, used) {
  const married = (ship.lv || 1) >= 100;
  return married && used > 1 ? Math.floor((used * 85) / 100) : used;
}
// One dispatch of a support fleet (en Support_Expedition / ww 支援艦隊): fuel 50 % and ammo 80 % of each ship's max, ammo 40 % when
// the fleet holds >= 3 CV / CVL / AV (the legacy air-support rule: CVB / LHA do not count), each rounded UP (unlike normal
// expeditions); charged whether the fleet arrived or not. Married ships pay 85 % of it at the resupply (floor, >= 1; en Supply /
// KC3 Ship.calcResupplyCost, the rule sortie.js uses for the sortie fleet).
function fullCostOf(ships) {
  let fuel = 0, ammo = 0;
  const air = ships.filter((s) => s.stype === STYPE.CV || s.stype === STYPE.CVL || s.stype === STYPE.AV).length >= 3;
  const ap = air ? SUPPORT_COST.ammoPctAir : SUPPORT_COST.ammoPctGun;
  for (const s of ships) {
    fuel += resupplyOf(s, Math.ceil((s.fuelMax || 25) * SUPPORT_COST.fuelPct / 100 - 1e-9));
    ammo += resupplyOf(s, Math.ceil((s.ammoMax || 25) * ap / 100 - 1e-9));
  }
  return { fuel, ammo, ammoPct: ap };
}

function finishSortie(state, prep) {
  const cost = { fuel: 0, ammo: 0, bauxite: 0 };
  const rec = {};
  for (const kind of ['node', 'boss']) {
    const f = prep.fleets[kind];
    const fs = state.fleets[kind];
    if (!f || !fs) continue;
    const c = { fuel: f.fullCost.fuel, ammo: f.fullCost.ammo, bauxite: fs.planesLost * 5 };
    cost.fuel += c.fuel; cost.ammo += c.ammo; cost.bauxite += c.bauxite;
    rec[kind] = { attempts: fs.attempts, arrivals: fs.arrivals, damage: fs.damage, kills: fs.kills, flagKills: fs.flagKills, planesLost: fs.planesLost, shots: fs.shots, hits: fs.hits, cost: c, nodes: fs.nodes };
  }
  rec.cost = cost;
  return rec;
}

// ---------------------------------------------------------------------------------------------------------------------
// Support attacks (inside simulateBattle, on the fleet's attack stream)
// ---------------------------------------------------------------------------------------------------------------------
// Shelling support (ww 支援艦隊 / 命中と回避について, en Damage_Calculations / Accuracy,_Evasion_and_Criticals, kancolle-replay
// js/kcsim.js supportPhase @ ef68754 = KR):
//   power  = (FP + 4) [FP = displayed firepower: naked + equipment + visible fit bonus; no ★, no hidden fit] x engagement x Mod_form,
//            carriers (CV / CVL / CVB with a 艦攻 / 艦爆 slot; none -> no attack) floor((FP + TP + floor(1.3 DB) - 1) x 1.5) + 55 (KR's
//            25 + floor(1.5 (15 + FP + 4 + TP + floor(1.3 DB))) is the same value); Mod_form = the SORTIE fleet's day shelling modifier
//            (単縦 1.0 / 複縦 0.8 / 輪形 0.7 / 梯形 0.75 / 単横 0.6, 警戒陣 0.5 for every support ship; the KCNav replay confirms 梯形 0.75:
//            単縦 / 梯形 damage per hit 1.52 : 1 in the records and the model), 1.0 against an enemy combined fleet (ww / KR);
//            night-start nodes: the same modifiers, no engagement; cap 170 (170 + sqrt(x - 170), floored); post-cap only the critical
//            x1.5 (no AP shell / spotting / anti-installation / anti-PT modifiers).
//   hit    = acc = floor((B + 2 sqrt(Lv) + 1.5 sqrt(luck) + sum of the items' own accuracy) x Mod_form_acc x morale) [Mod_form_acc =
//            the sortie fleet's shelling accuracy modifier: 単縦 / 輪形 1.0, 複縦 / 梯形 / 単横 1.2 (confirmed by the 単縦 / 梯形 split of
//            the replay), 警戒陣 0.8 (ww); morale 1.2 / 1.0 / 0.8 / 0.5], eva = the defender's capped evasion term with the formation
//            factor 単縦 / 複縦 1.0, 輪形 1.1, 梯形 1.2, 単横 1.3 (ww), an enemy in 警戒陣: x the vanguard hit multiplier (en / KR),
//            Hit% = floor(min(max(acc - eva, 10), 96)) + 1, Crit% = floor(1.0 sqrt(capped hit)) + 1.
//            B = SUPPORT_ACC_BASE 52: fitted to 516 KCNav shelling-support records (the wikis' / KR's 64 overestimates, see below).
//   targets: chosen for every support ship BEFORE any damage is applied, among the enemy's living surface ships at the start of the
//            phase (installations included), uniform, flagship protection by the enemy formation (KR choiceWProtect; KCNav: without it
//            the flagship would be hit in 0.68 of the battles, observed 0.19); a ship sunk by an earlier support shot still takes the
//            later shots (wasted). KR supportPhase picks all targets first (commit 6e18ac0 "#79"); the KCNav raw damage (overkill
//            included) confirms it (observed 223.7 per battle; sequential targeting 199.9, simultaneous 231.6). Enemy combined fleet:
//            main fleet 40 % / escort 60 % first (KR kcsim.js L2767), then uniform inside.
// Long-range torpedo support (KR; ww「命中は標準程度だが、微ダメに留まる」, en "a bug massively reduced" it): only ships with a
//   torpedo stat attack; acc = floor((54 + 2 sqrt(Lv) + 1.5 sqrt(luck) + items' accuracy) x the sortie fleet's torpedo accuracy
//   modifier x torpedo morale (1.3 / 1.0 / 0.7 / 0.35)), eva = the defender's torpedo evasion (its formation's torpedo factor),
//   Crit% = floor(1.2 sqrt(capped hit)) + 1; every hit does scratch damage only (KR: power forced to 0 unless FIXTORPEDOSUPPORT;
//   en's TP + 8 power never shows: ww「微ダメ」). Targets as shelling support.
// Accuracy base (KCNav replay, %TEMP%\kcw\support\tools\replay2.js, 516 records 5-6 G / U / V / Z, 2026-06..12, nearly all vs 輪形陣,
// simultaneous targeting): base 64 -> HP removed 165.6 vs 136.4 observed, kills 1.33 vs 1.04, targets hit 3.71 vs 3.13; base 52 ->
// HP removed 131.3 (z 2.2), raw damage 231.6 / 223.7 (z -1.9), targets hit 3.09 / 3.13, crit targets 0.51 / 0.54, kills 1.11 / 1.04
// (z -2.2), flagship hit 0.19 / 0.19: the smallest total deviation (50 / 53 / 55 and the sequential model fit worse).
const SUPPORT_ACC_BASE = 52;
const TORP_SUPPORT_ACC_BASE = 54;
const GUN_EVA_FORM = { 1: 1.0, 2: 1.0, 3: 1.1, 4: 1.2, 5: 1.3 };
const moraleAcc = (cond) => (cond >= 50 ? 1.2 : cond >= 30 ? 1.0 : cond >= 20 ? 0.8 : 0.5);
const moraleTorpAcc = (cond) => (cond >= 50 ? 1.3 : cond >= 30 ? 1.0 : cond >= 20 ? 0.7 : 0.35);
const rawEquipAcc = (s) => (s.equips || []).reduce((a, e) => a + ((e && e.acc) || 0), 0);

function gunBase(s) {
  if (isCarrier(s)) {
    const hasBomber = s.equips.some((e, i) => e && (e.type2 === ETYPE.TORP_BOMBER || e.type2 === ETYPE.DIVE_BOMBER) && (s.planes[i] || 0) > 0);
    if (!hasBomber) return null;
    const fp = (s.baseFp || 0) + (s.eqFp || 0);
    const tp = (s.baseTorp || 0) + (s.eqTorp || 0);
    return Math.floor((fp + tp + Math.floor(1.3 * (s.eqBomb || 0)) - 1) * 1.5) + 55;
  }
  return (s.baseFp || 0) + (s.eqFp || 0) + 4;
}

function gunFormMods(ctx) {
  const form = ctx.info.allyForm || FORMATIONS[1];
  if (ctx.isCF) return { pow: 1.0, acc: 1.0, torpAcc: 1.0 };
  if (form.isVanguard) return { pow: 0.5, acc: 0.8, torpAcc: form.torpAcc != null ? form.torpAcc : 1.0 };
  return { pow: form.shell != null ? form.shell : 1.0, acc: form.shellAcc != null ? form.shellAcc : 1.0, torpAcc: form.torpAcc != null ? form.torpAcc : 1.0 };
}

// cfSplit: P(main fleet) against an enemy combined fleet (shelling / torpedo 0.4, ASW 0.5, aerial null = uniform over both; KR)
function pickSupportTarget(ctx, cands, cfSplit = null) {
  if (!cands.length) return null;
  if (!ctx.isCF) return pickTarget(cands, ctx.info.enemyForm || null, ctx.main.length);
  if (cfSplit == null) return cands[randInt(0, cands.length - 1)];
  const mainC = cands.filter((e) => ctx.mainSet.has(e));
  const escC = cands.filter((e) => !ctx.mainSet.has(e));
  let pool = Math.random() < cfSplit ? mainC : escC;
  if (!pool.length) pool = pool === mainC ? escC : mainC;
  return pool === mainC ? pickTarget(pool, ctx.info.enemyForm || null, ctx.main.length) : pool[randInt(0, pool.length - 1)];
}

// PT imps (PT小鬼群 / Schnellboot) as support targets (KCNav event records, 111 battles vs PT imps, 63 of them night-start support at
// 59-4 U; %TEMP%\kcw\support\tools\replay8.js): the support hit formula above with the PT's evasion stat taken as 30 (the 260+
// of enemies.json belongs to the PT-specific hit formula of the sortie fleet: with it support would hit 2.23 targets per battle,
// observed 3.31), and the PT damage formula with its equipment modifiers (combat.calcPtPower 'shell': 0.3 X + sqrt X + 10 x small
// gun / secondary / AA gun / lookout ... factors) on the capped power, the critical after it -> targets hit 3.23 / 3.31, crit
// targets 0.53 / 0.60, kills 2.22 / 2.13, HP removed 220 / 234, raw damage 350 / 376 (night only: 3.32 / 3.51, 3.01 / 2.89, 48 /
// 47, 221 / 216), all |z| <= 1.8. (Full power without the PT formula: raw damage 2.5x the observed one at night.)
// setPtSupport: replay scripts only.
const PT_SUPPORT = { eva: 30, dmg: 'ptEq' };
function setPtSupport(cfg) { Object.assign(PT_SUPPORT, cfg); }
const ptEvaTerm = (t, evaMod) => calcEvasionTerm({ ...t, baseEva: PT_SUPPORT.eva, eqEva: 0, equips: [] }, evaMod, {});

function runGunSupport(ctx) {
  const { f, fs } = ctx;
  const torp = f.type === 'torpedo';
  const mods = gunFormMods(ctx);
  const engMod = ctx.info.isNightStart ? 1.0 : (ctx.info.engMod || 1.0);
  const enemyFormDef = ctx.info.enemyForm || null;
  const evaMod = ctx.isCF ? 1.0 : torp ? ((enemyFormDef && enemyFormDef.torpEva) || 1.0) : (GUN_EVA_FORM[enemyFormDef && enemyFormDef.id] || 1.0);
  const start = ctx.enemies.filter((e) => isAlive(e) && !isSub(e));
  if (!start.length) return;
  // 1. every support ship picks its target and rolls hit / crit before any damage (simultaneous targeting)
  const shots = [];
  for (const s of fs.ships) {
    let power;
    if (torp) {
      if (!((s.baseTorp || 0) + (s.eqTorp || 0) > 0)) continue;
      power = 0;
    } else {
      const base = gunBase(s);
      if (base == null) continue;
      power = Math.floor(applyCap(base * engMod * mods.pow, SUPPORT_CAP));
    }
    const t = pickSupportTarget(ctx, start, 0.4);
    const accBase = (torp ? TORP_SUPPORT_ACC_BASE : SUPPORT_ACC_BASE) + 2 * Math.sqrt(s.lv || 1) + 1.5 * Math.sqrt(s.luck || 0) + rawEquipAcc(s);
    let acc = Math.floor(accBase * (torp ? mods.torpAcc * moraleTorpAcc(s.cond) : mods.acc * moraleAcc(s.cond)));
    if (enemyFormDef && enemyFormDef.isVanguard) acc = Math.floor(acc * getVanguardHitMult(t, ctx.main.length, enemyFormDef, torp));
    const pt = isPtBoat(t);
    const eva = pt && PT_SUPPORT.eva != null ? ptEvaTerm(t, evaMod) : calcEvasionTerm(t, evaMod, torp ? { isTorp: true } : {});
    const hitCap = Math.min(Math.max(acc - eva, 10), 96);
    const hitPct = Math.floor(hitCap) + 1;
    const critPct = Math.floor((torp ? 1.2 : 1.0) * Math.sqrt(hitCap)) + 1;
    const r = Math.random() * 100;
    ctx.shots++;
    let pw = power;
    if (pt && !torp && PT_SUPPORT.dmg === 'pt') pw = Math.floor(0.3 * power + Math.sqrt(power) + 10);
    else if (pt && !torp && PT_SUPPORT.dmg === 'ptEq') pw = Math.floor(C.calcPtPower(power, s, 'shell'));
    shots.push({ t, hit: r < hitPct, crit: r < critPct, power: pw });
  }
  // 2. damage in fleet order; a target sunk by an earlier shot absorbs the later ones (no effect)
  for (const x of shots) {
    if (!x.hit) {
      if (ctx.info.ev) ctx.info.ev({ type: 'supportShot', target: x.t, hit: false, crit: false, damage: 0, raw: 0 });
      continue;
    }
    ctx.hits++;
    const out = ctx.info.ev ? {} : null;
    if (out && !isAlive(x.t)) {
      // diagnostics only (replays): the raw damage the game would show on the already sunk target
      const ar = x.t.armor || 1;
      out.raw = Math.max(0, Math.floor((x.crit ? Math.floor(x.power * 1.5) : x.power) - (ar * 0.7 + randInt(0, Math.max(0, Math.floor(ar) - 1)) * 0.6)));
      out.dealt = 0;
    } else {
      applyDamage(x.t, x.crit ? Math.floor(x.power * 1.5) : x.power, 100, true, null, 0, out);
    }
    if (out) ctx.info.ev({ type: 'supportShot', target: x.t, hit: true, crit: x.crit, damage: out.dealt, raw: out.raw });
  }
}

// Aerial support (ww / en / kancolle-replay = KR for the structure; the constants fitted to KCNav event records, see below):
//   Stage 1: fighters / bombers of the support fleet (no recon, autogyro, ASW patrol: KCNav api_f_count) with a fighter power WITHOUT
//            proficiency / improvement (KR; KCNav 62-2 C2) vs the planes of EVERY enemy ship, sunk ones included (ww; KCNav 62-2 C2)
//            -> air state; own losses floor(n (U(0, C/3) + C/4) / 10) per slot (no rotorcraft factor), enemy losses as the fleet's
//            (lbas.enemyStage1Loss). Stage 2: the sortie fleet's enemy-AA formula with the fixed shot x1/8 (supportStage2Loss).
//            Planes lost cost 5 bauxite each and stay lost for the rest of the sortie (no resupply on the way).
//   attack : one per attacking slot, targets locked after Stage 2 (KR / the fleet airstrike); power = Type x (stat x sqrt(n) + 3)
//            [艦爆 / 水爆 / 噴式: bomb, Type 1.0; 艦攻: torpedo, Type 0.8 or 1.5 at random] (ww = en = KR), cap 170, floor, critical
//            x1.5; no post-cap x1.35 (the wikis' / KR's 1.35 does not fit the records, see AIR_SUPPORT_POST); 艦攻 never pick an
//            installation (ww / en airstrike rule; KR lets them pick one with torpedo 0 -> scratch: no record decides it).
//   hit    : AIR_SUPPORT_ACC - the defender's evasion term with its formation factor 複縦 1.1 / 輪形 1.6 / other 1.0 (ww),
//            Hit% = floor(min(max(acc - eva, 10), 96)) + 1, Crit% = floor(AIR_SUPPORT_CRIT sqrt(capped hit)) + 1.
// ASW patrol support (only against submarines; else it acts as aerial support): planes with ASW >= 1 of ASW_PLANE_TYPES;
//   power = floor(floor(0.6 x plane ASW) x sqrt(n) + 3), cap 170, critical x1.5, then x 1.75 x {1.2 (40 %) / 1.5 (10 %) / 2.0 (50 %)}
//   (ww, kancolle-replay since 2023-09 and KC3 Ship.js agree; en's (ASW sqrt(n) + 3) x U[0.9, 1.65] x 1.35 is KR's pre-2023 form);
//   enemy combined fleet: subs of the main / escort fleet 50 / 50 (KR); hit = ASW_SUPPORT_ACC - evasion.
const AIR_EVA_FORM = { 2: 1.1, 3: 1.6 };
// Accuracy / crit constants. ASW patrol (KCNav event records, 124 battles at 61-4 O / 62-2 B2 / 61-1 T, %TEMP%\kcw\support\tools\
// replay5.js): hit = 50 - the sub's evasion term (no level / luck; kancolle-replay supportASWAccBase 50), Crit% = floor(1.0 sqrt(capped
// hit)) + 1 -> subs attacked 4.59 / 4.65 observed, subs hit 3.13 / 2.99, crit targets 0.92 / 0.82, HP removed 100.1 / 95.5, raw damage
// 175.7 / 173.7, kills 1.56 / 1.51 (all |z| <= 1.6). (kancolle-replay's 1 % crit gives 0.17 crit targets, z 18; en's 85 / 0.2 with
// its damage form doubles the damage, z -23.)
// Aerial support (KCNav event records: 115 battles, 112 at 61-4 Q, without the two 59-2 M ones vs the event supply depot whose event
// bonuses dominate; %TEMP%\kcw\support\tools\replay6.js): hit = 65 - evasion, Crit% = floor(1.0 sqrt(capped hit)) + 1, no x1.35
// after the cap, Stage 2 with the fleet formula but the fixed shot x1/8 (AIR_SUPPORT_FIX) -> stage-2 losses 15.9 / 16.5 observed,
// targets attacked 2.64 / 2.70, hit 0.71 / 0.70, crit 0.28 / 0.26, raw damage 18.5 / 18.9, HP removed 15.4 / 16.5, kills 0.10 /
// 0.12 (all |z| <= 1.4). The wikis' / kancolle-replay's acc 85, crit 0.2 and x1.35 give hit 1.13 (z -6), crit 0.08 (z 7), raw
// damage z -2.1; the fleet's full Stage 2 loses 46.7 planes (z -18) although the same formula fits the sortie fleet's own Stage 2
// at 61-4 Q (1020 battles: 30.1 vs 31.1 observed, replay7.js).
const AIR_SUPPORT_ACC = 65;
const ASW_SUPPORT_ACC = 50;
const AIR_SUPPORT_CRIT = 1.0;
const ASW_SUPPORT_CRIT = 1.0;
const AIR_SUPPORT_POST = 1.0;
const AIR_SUPPORT_FIX = 0.125;

function runAirSupport(ctx, mode) {
  const { fs } = ctx;
  const ships = fs.ships;
  // Stage 1
  // fighter power of the support fleet without proficiency / improvement: sum of floor(AA x sqrt(n)) over the Stage-1 planes
  // (kancolle-replay loads support gear at proficiency 0 / ★0; KCNav 62-2 C2 id 16977552: 174 support planes vs 41 enemy planes
  // lost 41 / 174 while the enemy lost 6 / 41 = air denial, which proficiency bonuses would have turned into air supremacy)
  const stage1Plane = (e) => (mode === 'asw' ? isAswSupportPlane(e) : (C.isAirCombatPlane(e) && e.type2 !== ETYPE.AUTOGYRO && e.type2 !== ETYPE.ASW_PATROL));
  let fp = 0;
  for (const s of ships) s.equips.forEach((e, i) => { const n = s.planes[i] || 0; if (e && n > 0 && stage1Plane(e)) fp += Math.floor((e.aa || 0) * Math.sqrt(n)); });
  // enemy fighter power over EVERY enemy ship, sunk ones included (ww 支援艦隊: enemy carriers sunk earlier still count; KCNav 62-2
  // C2 id 16977552: the 軽母ヌ級 sunk by land-based air still put 41 planes into the support's Stage 1 and the support fleet lost
  // 41 of 174 planes = air denial)
  let efp = 0;
  for (const en of ctx.enemies) en.equips.forEach((q, i) => { const n = en.planes[i] || 0; if (n > 0 && C.isAnyPlane(q)) efp += Math.floor((q.aa || 0) * Math.sqrt(n)); });
  const airState = LB.calcAirState(fp, efp);
  const ev = ctx.info.ev || null; // diagnostics only (replays); never set in normal runs
  let s1Count = 0, s1Lost = 0, e1Count = 0, e1Lost = 0;
  for (const s of ships) {
    for (let i = 0; i < s.equips.length; i++) {
      const e = s.equips[i];
      const n = s.planes[i] || 0;
      // Stage 1 takes the air-combat planes only (fighters / bombers / seaplane bombers): KCNav 5-6 Z record 19095995, support
      // api_stage1.api_f_count 276 = every fighter + bomber of the fleet, its 彩雲 (16 planes) not counted
      // ASW patrol: its ASW planes fly the Stage 1 (KCNav 124 records: api_f_count 255 per battle = the ASW planes; kancolle-replay
      // kcsim.js: losses on the canSupportASW slots)
      // aerial support: fighters / bombers only -- autogyros and ASW patrol planes (ASW Hayabusa included) stay out (KCNav 117 records:
      // api_f_count 160 per battle = 艦攻 128 + 艦爆 31 + 艦戦 3 while the fleets also carried 59 ASW patrol planes and 46 autogyros;
      // kancolle-replay strips both types from support fleets)
      if (!(n > 0) || !stage1Plane(e)) continue;
      const loss = Math.min(n, supportStage1Loss(e, n, airState));
      s.planes[i] = n - loss;
      fs.planesLost += loss;
      s1Count += n; s1Lost += loss;
    }
  }
  for (const en of ctx.enemies) {
    for (let i = 0; i < en.equips.length; i++) {
      const n = en.planes[i] || 0;
      if (n > 0 && C.isAnyPlane(en.equips[i])) { const l = Math.min(n, LB.enemyStage1Loss(n, airState)); en.planes[i] = n - l; e1Count += n; e1Lost += l; }
    }
  }
  // Stage 2 on the attacking slots
  const isAttacker = mode === 'asw' ? isAswSupportPlane : (e) => AIR_ATTACK_TYPES.has(e.type2);
  const slots = [];
  for (const s of ships) s.equips.forEach((e, i) => { if (e && (s.planes[i] || 0) > 0 && isAttacker(e)) slots.push({ s, i, e }); });
  if (ev) ev({ type: 'supportAir1', fp, efp, airState, fCount: s1Count, fLost: s1Lost, eCount: e1Count, eLost: e1Lost });
  if (!slots.length) return;
  const nc = LB._internal.makeNodeCtx(ctx.main, { enemyEscort: ctx.escort, enemyForm: ctx.info.enemyForm || null, ...(ctx.info.enemyCF ? { enemyCF: ctx.info.enemyCF } : {}) });
  for (const x of slots) {
    const n = x.s.planes[x.i];
    const loss = Math.min(n, supportStage2Loss(nc, x.e, n));
    x.s.planes[x.i] = n - loss;
    fs.planesLost += loss;
    if (ev) ev({ type: 'supportAir2', count: n, lost: loss });
  }
  // targets locked, then one attack per slot
  const locked = [];
  for (const x of slots) {
    const n = x.s.planes[x.i];
    if (!(n > 0)) continue;
    const cands = ctx.enemies.filter((e) => isAlive(e) && (mode === 'asw' ? isSub(e) : (!isSub(e) && !(x.e.type2 === ETYPE.TORP_BOMBER && e.isInstallation))));
    const t = pickSupportTarget(ctx, cands, mode === 'asw' ? 0.5 : null);
    if (t) locked.push({ ...x, n, t });
  }
  const formId = ctx.info.enemyForm && ctx.info.enemyForm.id;
  const accConst = mode === 'asw' ? ASW_SUPPORT_ACC : AIR_SUPPORT_ACC;
  for (const x of locked) {
    // (ASW patrol: no formation factor on the sub's evasion -- the fit above used 1.0)
    const eva = calcEvasionTerm(x.t, ctx.isCF || mode === 'asw' ? 1.0 : (AIR_EVA_FORM[formId] || 1.0), { isAir: true });
    const hitCap = Math.min(Math.max(accConst - eva, 10), 96);
    const hitPct = Math.floor(hitCap) + 1;
    const critPct = Math.floor((mode === 'asw' ? ASW_SUPPORT_CRIT : AIR_SUPPORT_CRIT) * Math.sqrt(hitCap)) + 1;
    const r = Math.random() * 100;
    ctx.shots++;
    if (r >= hitPct) { if (ev) ev({ type: 'supportShot', target: x.t, hit: false, crit: false, damage: 0, raw: 0, mode }); continue; }
    ctx.hits++;
    let p;
    if (mode === 'asw') {
      // ww / KR / KC3: floor(floor(0.6 x ASW) x sqrt(n) + 3), cap 170, crit, x 1.75 x {1.2 (40 %) / 1.5 (10 %) / 2.0 (50 %)}
      p = Math.floor(applyCap(Math.floor(Math.floor(0.6 * (x.e.asw || 0)) * Math.sqrt(x.n) + 3), SUPPORT_CAP));
      if (r < critPct) p = Math.floor(p * 1.5);
      const u = Math.random();
      p = p * 1.75 * (u < 0.4 ? 1.2 : u < 0.5 ? 1.5 : 2.0);
    } else {
      const pre = x.e.type2 === ETYPE.TORP_BOMBER ? (Math.random() < 0.5 ? 0.8 : 1.5) * ((x.e.torp || 0) * Math.sqrt(x.n) + 3) : (x.e.bomb || 0) * Math.sqrt(x.n) + 3;
      p = Math.floor(applyCap(pre, SUPPORT_CAP));
      if (r < critPct) p = Math.floor(p * 1.5);
      p *= AIR_SUPPORT_POST;
    }
    const out = ev ? {} : null;
    applyDamage(x.t, p, 100, true, null, 0, out);
    if (ev) ev({ type: 'supportShot', target: x.t, hit: true, crit: r < critPct, damage: out.dealt, raw: out.raw, mode });
  }
}

// Stage 1 own losses of a support slot: floor(n x (U(0, C/3) + C/4) / 10) by the air-state constant C, jet fighter-bombers x0.6
// (the fleet / land-base form); autogyros and ASW patrol planes take it in full (no rotorcraft reduction: KCNav ASW patrol records,
// 124 battles of mostly autogyro / ASW patrol slots, lose 3.07 planes per battle vs 1.88 with the land-based rotor factors;
// kancolle-replay kcsim.js applies the same formula to every support slot).
function supportStage1Loss(p, n, airState) {
  const Cst = AIR_STATES[airState].C;
  const base = n * (Math.random() * (Cst / 3) + Cst / 4) / 10;
  return Math.floor(p.type2 === ETYPE.JET_FIGHTER_BOMBER ? base * 0.6 : base);
}

// Stage 2 vs one support slot: the sortie fleet's enemy-AA formula (a uniform living defender, two independent 50 % rolls: prop
// floor(floor(adjAA x AAR) x Mod_CF / 400 x n), fixed floor((floor(adjAA x AAR) + floor(fleetAA x AAR_fleet)) x Mod_CF x 0.75 / 8))
// with the fixed shot x AIR_SUPPORT_FIX (floored); no AACI.
function supportStage2Loss(nc, p, n) {
  const alive = nc.enemies.filter(isAlive);
  if (!alive.length || !(n > 0)) return 0;
  const def = alive[randInt(0, alive.length - 1)];
  const [aShip, aFleet] = getPlaneAAR(p.id);
  const modCF = nc.isCF ? CF_BATTLE.aaModCF[nc.mainSet.has(def) ? 'main' : 'escort'] : 1;
  const adj = Math.floor(nc.aaOf(def).adjustedAA * aShip);
  let loss = 0;
  if (Math.random() < 0.5) loss += Math.floor(adj * modCF / 400 * n);
  if (Math.random() < 0.5) loss += Math.floor(Math.floor((adj + Math.floor(nc.fleetAA * aFleet)) * modCF * 0.75 / 8) * AIR_SUPPORT_FIX);
  return Math.min(n, loss);
}

// One arrival: the attacks of this support fleet on the enemy in place (hp / planes); statistics into fs / nrec.
function runSupport(f, fs, nrec, enemyMain, info) {
  const escort = info.enemyEscort && info.enemyEscort.length ? info.enemyEscort : null;
  const enemies = escort ? enemyMain.concat(escort) : enemyMain;
  const hpOf = () => enemies.reduce((a, e) => a + Math.max(0, e.hp), 0);
  const hp0 = hpOf();
  const dead0 = enemies.filter((e) => !isAlive(e)).length;
  const flagAlive0 = !!(enemyMain[0] && isAlive(enemyMain[0]));
  const ctx = { f, fs, info, main: enemyMain, mainSet: new Set(enemyMain), escort, enemies, isCF: !!escort, shots: 0, hits: 0 };
  const subs = enemies.some((e) => isAlive(e) && isSub(e));
  const surf = enemies.some((e) => isAlive(e) && !isSub(e));
  if (f.type === 'shelling' || f.type === 'torpedo') {
    if (surf && !info.isAerialBattle) runGunSupport(ctx);
  } else if (!info.isNightStart) {
    if (f.type === 'asw' && subs) runAirSupport(ctx, 'asw');
    else if (surf) runAirSupport(ctx, 'surface');
  }
  const dmg = hp0 - hpOf();
  const kills = enemies.filter((e) => !isAlive(e)).length - dead0;
  fs.damage += dmg; fs.kills += kills; fs.shots = (fs.shots || 0) + ctx.shots; fs.hits = (fs.hits || 0) + ctx.hits;
  if (flagAlive0 && !isAlive(enemyMain[0])) fs.flagKills++;
  nrec.damage += dmg; nrec.kills += kills;
  if (info.ev) info.ev({ type: 'support', kind: f.kind, supportType: f.type, damage: dmg, kills, shots: ctx.shots, hits: ctx.hits });
  return { damage: dmg, kills };
}

// ---------------------------------------------------------------------------------------------------------------------
// Run aggregation (runMonteCarlo -> result.support)
// ---------------------------------------------------------------------------------------------------------------------
function createAggregator(prep) {
  const acc = {};
  for (const kind of ['node', 'boss']) {
    if (!prep.fleets[kind]) continue;
    acc[kind] = { attempts: 0, arrivals: 0, arrivedSorties: 0, damage: 0, kills: 0, flagKills: 0, planesLost: 0, shots: 0, hits: 0, fuel: 0, ammo: 0, baux: 0, nodes: {} };
  }
  return {
    add(r) {
      if (!r) return;
      for (const kind of Object.keys(acc)) {
        const a = acc[kind];
        const x = r[kind];
        if (!x) continue;
        a.attempts += x.attempts; a.arrivals += x.arrivals; if (x.arrivals > 0) a.arrivedSorties++;
        a.damage += x.damage; a.kills += x.kills; a.flagKills += x.flagKills; a.planesLost += x.planesLost; a.shots += x.shots; a.hits += x.hits;
        a.fuel += x.cost.fuel; a.ammo += x.cost.ammo; a.baux += x.cost.bauxite;
        for (const [n, v] of Object.entries(x.nodes)) {
          const b = a.nodes[n] || (a.nodes[n] = { attempts: 0, arrivals: 0, damage: 0, kills: 0 });
          b.attempts += v.attempts; b.arrivals += v.arrivals; b.damage += v.damage; b.kills += v.kills;
        }
      }
    },
    finalize(trials) {
      const r1 = (x) => Number(x.toFixed(1));
      const r2 = (x) => Number(x.toFixed(2));
      const r3 = (x) => Number(x.toFixed(3));
      const fleets = [];
      for (const kind of ['node', 'boss']) {
        const a = acc[kind];
        if (!a) continue;
        const f = prep.fleets[kind];
        const byNode = {};
        for (const n of Object.keys(a.nodes).sort()) {
          const b = a.nodes[n];
          byNode[n] = { attemptsPct: r1((b.attempts / trials) * 100), arrivedPct: r1((b.arrivals / trials) * 100), damage: r2(b.damage / trials), kills: r3(b.kills / trials) };
        }
        fleets.push({
          kind, kindLabel: KIND_LABEL[kind], label: f.label, type: f.type, typeLabel: TYPE_LABEL[f.type], cond: f.cond, condLabel: COND_LABEL[f.cond],
          arrivalRate: f.arrivalRate,
          measuredArrivalPct: a.attempts ? r1((a.arrivals / a.attempts) * 100) : null,
          attemptsPerSortie: r3(a.attempts / trials), arrivalsPerSortie: r3(a.arrivals / trials), sortieArrivedPct: r1((a.arrivedSorties / trials) * 100),
          damagePerSortie: r2(a.damage / trials), killsPerSortie: r3(a.kills / trials),
          flagKillPct: kind === 'boss' ? r1((a.flagKills / trials) * 100) : null,
          planesLostPerSortie: r2(a.planesLost / trials),
          hitRatePct: a.shots ? r1((a.hits / a.shots) * 100) : null, // attacks that hit / attacks made (all arrivals)
          cost: { fuel: r1(a.fuel / trials), ammo: r1(a.ammo / trials), bauxite: r1(a.baux / trials) },
          fullCost: { ...f.fullCost },
          notes: f.notes.slice(),
          ships: f.ships.map((s) => ({ name: s.name, lv: s.lv, cond: s.cond })),
          byNode,
        });
      }
      return { fleets };
    },
  };
}

module.exports = {
  KIND_LABEL, TYPE_LABEL, COND_LABEL, COND_POLICIES,
  supportError, condOfPolicy, isSparkled, SPARKLE_COND, PLAIN_COND,
  createSortieState, battleHook, finishSortie, createAggregator, fullCostOf, kindAt,
  prepareSupport, assertNoMainOverlap, describeFleet, classifyType, arrivalRateOf,
  SUPPORT_CAP, SUPPORT_COST, ARRIVAL, SUPPORT_ACC_BASE, AIR_SUPPORT_ACC, ASW_SUPPORT_ACC, AIR_SUPPORT_CRIT, ASW_SUPPORT_CRIT, AIR_SUPPORT_POST, AIR_SUPPORT_FIX,
  _internal: { setPtSupport, PT_SUPPORT, runSupport, runGunSupport, runAirSupport, gunBase, gunFormMods, prepareFleet },
};
