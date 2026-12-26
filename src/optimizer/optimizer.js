'use strict';

const {
  STYPE, STYPE_ZH, ETYPE, PURE_DC_IDS, ASW_SYNERGY_DC_IDS, ASW_SYNERGY_DCP_IDS,
  GUN_D2_ID, GUN_D3_ID, TORP_SQD_LOOKOUT_ID, UNCONDITIONAL_OASW_NAME_RE, isUnconditionalOasw,
  ANTI_INSTALL_DB_IDS, WG42_ID, TYPE4_ROCKET_ID, TYPE4_ROCKET_CONC_ID,
  MORTAR_ID, MORTAR_CONC_ID, TOKU_DAIHATSU_IDS, DAIHATSU_TANK_IDS,
  DAIHATSU_11TH_REG_ID, DAIHATSU_M4A1_ID, DAIHATSU_TYPE1_ID, AMP_TANK_IDS, FORMATIONS,
} = require('../rules/constants');
const { findTouchArrangements, describeTouchPlan, isPtImp, staticTouchSetups, touchValueOf } = require('../rules/specialAttacks');
const KS = require('../sim/kernelSim'); // Block 9 B: every sortie runs on the native kernel
const { calcSlotAirPower, calcFleetAirPower, calcFleetLoS33, cloneShipForSortie, calcEffectiveSpeed, nightPlaneKind, canOASW, isPtBoat } = require('../rules/combat');
const { filterNodeComps, resolveCompTableForOptions, resolveCompModel, compModelOptsFrom, NO_COMP_TABLE, resolveGaugeLeft, resolveTpLeft, mixedSubNodes } = require('../sim/sortie');
// Wave 61: transport (TP) gauges -- TP tables / ladder for the TP objective's equipment step (gated on objective 'tp')
const TR = require('../rules/transport');
const { pairedCompare, buildVsTop1, mulberry32, withRng } = require('../rules/rng');
const { MAPS, ENEMIES } = require('../data/maps');
// Phase D (E1 / E2): route context for the pure route walks + branch-choice validation
const { makeRouteCtx, resolveRouteChoices, ROUTE_COUNTS_MEMO } = require('../data/routeKit');
// Block 9 B: the probing walks below call mapDef.route with one fleet many times; tagging the (never mutated) fleet array with
// ROUTE_COUNTS_MEMO lets routeKit count its ship types once (the census mechanism, Wave 66) -- same values, no recount per step.
const memoFleet = (fleet) => { fleet[ROUTE_COUNTS_MEMO] = new Map(); return fleet; };
const { canEquipMaster, canEquipExSlotMaster, canEquipInSlot, hasSlotRestrictions, slotAllows, legalEquipType, shipIdentityKey, matchesShipQuery } = require('../data/portLoader');
const { calcEquipFitScoreBonus, CL_OVERWEIGHT_203_IDS } = require('../data/equipBonuses');
const FC = require('./fleetConstraints');
// Wave 27 (Phase B): resource weights / bucket threshold / --compare-sparkle
const CM = require('../sim/costModel');
// Wave 28 (Phase C): shared objectives (nodeS / kills count objectives) and equipment rules
const OBJ = require('./objectives');
const ER = require('./equipRules');
// Phase L (design_lbas §5): land-based air squadrons (constraints.lbas); every use below is gated on a resolved LBAS run
const LP = require('./lbasPlanner');
// Wave 104 (geminireview3 §87 M2): support expedition fleets (constraints.support); every use gated on a resolved support run
const SPP = require('./supportPlanner');
// Wave 34: exact same-kind equipment reassignment (Hungarian) after the greedy
const EA = require('./equipAssign');
// §92 C (geminireview3 §92-6): anti-installation gear by the engine's value (pickerMode 'engine' only; antiInstall.js)
const AI = require('./antiInstall');

const isRadarEq = (e) => e && (e.type2 === ETYPE.SMALL_RADAR || e.type2 === ETYPE.LARGE_RADAR || e.type2 === ETYPE.LARGE_RADAR_2);
const hasLookout = (s) => ((s.equips || []).some((e) => e && e.type2 === ETYPE.LOOKOUT) || (s.exEquip && s.exEquip.type2 === ETYPE.LOOKOUT)) ? 1 : 0;
const isSaiunEq = (e) => e && (e.id === 54 || /彩云|彩雲/.test(e.name || ''));
// Night recon = api icon 50 (all 7 kinds: 102/469/471/510/515/538/540); ids 102/469 kept as fallback for items without icon data
const isNightReconEq = (e) => e && (e.icon === 50 || e.id === 102 || e.id === 469 || /夜侦|夜偵/.test(e.name || ''));
const isSearchlightEq = (e) => e && (e.type2 === ETYPE.SEARCHLIGHT || e.type2 === ETYPE.LARGE_SEARCHLIGHT);
// Carrier-based recon (type2 9 = 彩雲/二式艦偵, 94 = 試製景雲 etc.)
const isCarrierReconEq = (e) => !!e && (e.type2 === ETYPE.CARRIER_RECON || e.type2 === ETYPE.CARRIER_RECON_2);
const isJetEq = (e) => !!e && (e.type2 === ETYPE.JET_FIGHTER_BOMBER || e.type2 === ETYPE.JET_FIGHTER);
const isAircraftEq = (e) => !!e && (
  e.type2 === ETYPE.FIGHTER || e.type2 === ETYPE.DIVE_BOMBER || e.type2 === ETYPE.TORP_BOMBER
  || isCarrierReconEq(e) || isJetEq(e)
  || e.type2 === ETYPE.SEAPLANE_RECON || e.type2 === ETYPE.SEAPLANE_BOMBER || e.type2 === ETYPE.SEAPLANE_FIGHTER
  || e.type2 === ETYPE.ASW_PATROL || e.type2 === ETYPE.AUTOGYRO
);

// Carrier night air attack (CNAA) gear: 夜間作戦航空要員 (258) / +熟練甲板員 (259); intrinsic night carriers need no NOAP
// (545 Saratoga Mk.II / 599 赤城改二戊 / 610 加賀改二戊 / 883 龍鳳改二戊 / 1036 Independence改 / 1008 しまね丸改, same list as combat.js).
const NOAP_IDS = new Set([258, 259]);
const INTRINSIC_NIGHT_CARRIER_IDS = EA.INTRINSIC_NIGHT_CARRIER_IDS;
const isNoapEq = (e) => !!e && NOAP_IDS.has(e.id);
const NIGHT_PLANE_KINDS = new Set(['NF', 'NTB', 'NDB']);
const isNightPlaneEq = (e) => !!e && NIGHT_PLANE_KINDS.has(nightPlaneKind(e));
const isNightCarrierHull = (s) => !!s && (s.stype === STYPE.CV || s.stype === STYPE.CVB || s.stype === STYPE.CVL);
// Night-carrier slot spec: which day plane type each night plane kind replaces (NF -> fighter, NTB -> torp bomber, NDB -> dive bomber)
const NIGHT_PLANE_SPECS = [
  { kind: 'NF', replaces: ETYPE.FIGHTER, score: (e) => (e.aa || 0) * 10 + (e.torp || 0) * 6 + (e.bomb || 0) * 6 + (e.alv || 0) * 4 + (e.lv || 0) },
  { kind: 'NTB', replaces: ETYPE.TORP_BOMBER, score: (e) => (e.torp || 0) * 10 + (e.asw || 0) + (e.alv || 0) * 4 + (e.lv || 0) },
  { kind: 'NDB', replaces: ETYPE.DIVE_BOMBER, score: (e) => (e.bomb || 0) * 10 + (e.alv || 0) * 4 + (e.lv || 0) },
];
// Whether a warehouse (+ port) can build at least one night carrier at all (used to add the 夜战空母 profile variants)
function hasNightCarrierGear(warehouse, ships = []) {
  const hasPlane = warehouse.some(isNightPlaneEq);
  if (!hasPlane) return false;
  return warehouse.some(isNoapEq) || ships.some((s) => INTRINSIC_NIGHT_CARRIER_IDS.has(s.masterId || 0));
}

function isAntiInstallGear(e) {
  if (!e) return false;
  return e.type2 === ETYPE.TYPE3_SHELL
    || e.type2 === ETYPE.ANTI_GROUND_ROCKET
    || e.type2 === ETYPE.LANDING_CRAFT
    || e.type2 === ETYPE.AMP_TANK
    || e.id === WG42_ID
    || e.id === TYPE4_ROCKET_ID
    || e.id === TYPE4_ROCKET_CONC_ID
    || e.id === MORTAR_ID
    || e.id === MORTAR_CONC_ID
    || AMP_TANK_IDS.has(e.id)
    || e.type2 === 52; // army land units (only 第百一号輸送艦(改) carries them; §92 KCNav follow-up: their fitted pre-cap multiplier)
}

function antiInstallGearScore(e) {
  if (!e) return -1e9;
  let base = 0;
  if (e.type2 === ETYPE.TYPE3_SHELL) base = 520;
  else if (e.id === DAIHATSU_11TH_REG_ID || e.id === DAIHATSU_M4A1_ID || e.id === DAIHATSU_TYPE1_ID) base = 470;
  else if (DAIHATSU_TANK_IDS.has(e.id)) base = 450;
  else if (e.id === WG42_ID) base = 430;
  else if (e.id === TYPE4_ROCKET_CONC_ID) base = 410;
  else if (e.id === TYPE4_ROCKET_ID) base = 370;
  else if (e.type2 === ETYPE.AMP_TANK || AMP_TANK_IDS.has(e.id)) base = 360;
  else if (TOKU_DAIHATSU_IDS.has(e.id)) base = 320;
  else if (e.type2 === ETYPE.LANDING_CRAFT) base = 300;
  else if (e.id === MORTAR_CONC_ID) base = 270;
  else if (e.id === MORTAR_ID) base = 230;
  return base + (e.lv || 0) * 6 + (e.fp || 0) * 5;
}

// Wave 39 (geminireview §28 RC1): "pure anti-sub map" from the routes that reach the boss, not from every battle node.
// The legacy rule (every battle node of the map has only submarine comps) made 1-5 a mixed map because of its surface dead
// ends H / I (and C, which a 5+-ship / all-DE / AO fleet crosses on the way to J), although every 4-ship fleet without
// SS / BB / CV goes A-D-F-G-J (submarines only). New rule (one definition for analyzeMapFeatures and detectMapCombatTraits):
//   - no boss node (1-6 goal map): the legacy rule;
//   - else the boss comps are all submarines AND (legacy rule OR the majority of boss arrivals of a fixed route census see
//     submarine-only battles). The census walks the map's own route() with PURE_ASW_CENSUS.fleets random fleets (ship types
//     from DE to AO, 1-6 ships, random speeds / drums / radars / LoS / HQ / branch choices; seeded, Math.random replaced
//     during the walks, so the result is deterministic) and counts, per arrival at the boss, whether every battle node of
//     the walk had submarine-only comps. Measured (2026-12-02): 1-5 91 % of the arrivals pure (A-D-F-G-J / A-D-E-J; impure
//     only via C) -> true; 7-1 0 % (every boss route crosses B / C / G surface nodes) -> false; no other map has a
//     submarine-only boss (so no census runs there).
const PURE_ASW_CENSUS = { fleets: 3000, seed: 0x39a5b055, steps: 25, minShare: 0.5 };
const CENSUS_STYPES = [STYPE.DE, STYPE.DD, STYPE.DD, STYPE.DD, STYPE.DE, STYPE.CL, STYPE.CL, STYPE.CLT, STYPE.CT, STYPE.CA, STYPE.CA, STYPE.CAV,
  STYPE.CVL, STYPE.CV, STYPE.CVB, STYPE.FBB, STYPE.BB, STYPE.BBV, STYPE.SS, STYPE.SSV, STYPE.AV, STYPE.AO, STYPE.LHA, STYPE.AS, STYPE.AR];
const isSubEnemyId = (id) => !!ENEMIES[id] && (ENEMIES[id].stype === STYPE.SS || ENEMIES[id].stype === STYPE.SSV);
const nodeIsPureSub = (node) => !!(node && node.comps && node.comps.length) && node.comps.every((c) => c.ships.every(isSubEnemyId));
const pureAswCache = new WeakMap();
function bossRoutePureSubShare(mapDef, bossNode) {
  const r = mulberry32(PURE_ASW_CENSUS.seed);
  let arrivals = 0, pure = 0;
  withRng(mulberry32((PURE_ASW_CENSUS.seed ^ 0x5a5a5a5a) >>> 0), () => {
    for (let t = 0; t < PURE_ASW_CENSUS.fleets; t++) {
      const k = 1 + Math.floor(r() * 6);
      const pal = r() < 0.5 ? Array.from({ length: 1 + Math.floor(r() * 3) }, () => CENSUS_STYPES[Math.floor(r() * CENSUS_STYPES.length)]) : CENSUS_STYPES;
      const fleetSpeed = r() < 0.5 ? [5, 10, 15, 20][Math.floor(r() * 4)] : null;
      const pDrum = r(), pRadar = r();
      const fleet = [];
      for (let i = 0; i < k; i++) {
        const speed = fleetSpeed || [5, 10, 10, 15, 20][Math.floor(r() * 5)];
        const equips = [];
        if (r() < pDrum) equips.push({ id: 75, type2: ETYPE.DRUM });
        if (r() < pRadar) equips.push({ id: 28, type2: ETYPE.SMALL_RADAR });
        fleet.push({ stype: pal[Math.floor(r() * pal.length)], speed, baseSpeed: speed, masterId: 0, maxHp: 40, hp: 40, equips, name: `C${i}` });
      }
      const los = r() * 130;
      const hq = r() < 0.5 ? 70 : 120;
      const chosen = {};
      for (const [node, c] of Object.entries(mapDef.choices || {})) chosen[node] = c.options[Math.floor(r() * c.options.length)];
      const visited = [];
      const ctx = makeRouteCtx(mapDef, visited, mapDef.choices ? chosen : null);
      let cur = 'START';
      for (let s = 0; s < PURE_ASW_CENSUS.steps; s++) {
        let nx;
        try { nx = mapDef.route(cur, fleet, hq, () => los, ctx); } catch (_) { break; }
        const nd = nx ? mapDef.nodes[nx] : null;
        if (!nd || visited.includes(nx)) break;
        visited.push(nx);
        if (nx === bossNode) {
          arrivals++;
          if (visited.every((v) => !(mapDef.nodes[v].comps && mapDef.nodes[v].comps.length) || nodeIsPureSub(mapDef.nodes[v]))) pure++;
          break;
        }
        if (nd.type === 'boss' || nd.isDeadEnd || nd.isGoal) break;
        cur = nx;
      }
    }
  });
  return { arrivals, pure, share: arrivals ? pure / arrivals : 0 };
}
// legacyAllPure / hasBattleNode: the legacy scan over every battle node (each caller's own loop)
function resolvePureASWMap(mapDef, hasBattleNode, legacyAllPure) {
  if (!hasBattleNode) return false;
  const bossNode = Object.entries(mapDef.nodes || {}).find(([, n]) => n.type === 'boss')?.[0] || null; // (first boss node)
  if (!bossNode) return legacyAllPure;
  if (!nodeIsPureSub(mapDef.nodes[bossNode])) return false;
  if (legacyAllPure) return true;
  let hit = pureAswCache.get(mapDef);
  if (!hit) {
    hit = bossRoutePureSubShare(mapDef, bossNode);
    pureAswCache.set(mapDef, hit);
  }
  return hit.arrivals > 0 && hit.share >= PURE_ASW_CENSUS.minShare;
}
// Diagnostics (tests / report): census numbers of a map (null when no census is needed)
function pureASWCensusOf(mapDef) {
  const bossNode = Object.entries(mapDef.nodes || {}).find(([, n]) => n.type === 'boss')?.[0] || null;
  if (!bossNode || !nodeIsPureSub(mapDef.nodes[bossNode])) return null;
  return bossRoutePureSubShare(mapDef, bossNode);
}

function detectMapCombatTraits(mapDef) {
  let hasBattleNode = false;
  let allPureSub = true;
  let bossHasSubs = false;
  let bossHasInstallation = false;
  let hasInstallation = false;
  let bossNode = null;
  for (const [nk, node] of Object.entries(mapDef.nodes || {})) {
    // Wave 62: the FIRST boss node (like analyzeMapFeatures / objectives.bossNodeOf); every map has exactly one since maps.js
    // checks it at load, but 7-2-1 used to also type 7-2's gauge-2 boss M 'boss' and the last one won here
    if (node.type === 'boss' && bossNode == null) bossNode = nk;
    if (!node.comps || !node.comps.length) continue;
    hasBattleNode = true;
    for (const comp of node.comps) {
      let subsInComp = 0;
      for (const id of comp.ships) {
        const en = ENEMIES[id];
        if (!en) continue;
        if (en.stype === STYPE.SS || en.stype === STYPE.SSV) subsInComp++;
        if (en.isInstallation) {
          hasInstallation = true;
          if (node.type === 'boss') bossHasInstallation = true;
        }
      }
      if (subsInComp > 0 && node.type === 'boss') bossHasSubs = true;
      if (subsInComp < comp.ships.length) allPureSub = false;
    }
  }
  const isPureASWMap = resolvePureASWMap(mapDef, hasBattleNode, allPureSub); // Wave 39 (boss routes)
  return { isPureASWMap, bossHasSubs, bossHasInstallation, hasInstallation, bossNode };
}

// Combat-readiness ranking so remodelled 3-slot/4-slot high-HP/armor ships beat un-remodelled low-HP ships
// Wave 39 (geminireview §28 RC2): OASW potential in anti-sub contexts. aswCtx (makeAswPotentialCtx(warehouse), optional) lets
// shipScore(s, true, aswCtx) add OASW_POTENTIAL_BONUS to a conditional ship (DE: 60 + sonar / 75; DD / CL / CLT / CT: 100 +
// sonar) that reaches the threshold with the best ASW items of the warehouse it can equip in its main slots (raw item ASW;
// contention between ships and visible bonuses ignored). Size: half of the unconditional +200 -- the same opening attack once
// geared, but the gear is contested (one 三式投射機 for the fleet) and it costs the slots -- so 松輪 Lv20 (148 -> 248) ranks above a
// non-OASW 吹雪改 Lv58 (~203) and stays far below an unconditional ship (Johnston改 ~420): unconditional ships are not starved.
const OASW_POTENTIAL_BONUS = 100;
// opts.hybrid (review): the 'hybrid' anti-sub profile (mixed sub + surface bosses) gives a 3+-slot conditional ship a main gun
// in its 3rd slot, so only slotCount - 1 slots count there (pure anti-sub maps: 'full', every main slot)
function makeAswPotentialCtx(warehouse, opts = {}) {
  const items = (warehouse || []).filter((e) => e && EA.isAswItem(e) && (e.asw || 0) > 0)
    .slice().sort((a, b) => (b.asw || 0) - (a.asw || 0));
  return { items, cache: new Map(), hybrid: !!opts.hybrid };
}
function oaswPotential(s, ctx) {
  const rule = EA.oaswRule(s);
  if (rule !== 'DE' && rule !== '100') return false;
  const key = `${s.rosterId || 0}|${s.masterId || 0}|${s.lv || 0}|${s.baseAsw || 0}|${s.slotCount || 0}`;
  if (ctx.cache.has(key)) return ctx.cache.get(key);
  const slots = Math.max(1, (s.slotCount || 2) - (ctx.hybrid && (s.slotCount || 2) >= 3 ? 1 : 0));
  const eq = ctx.items.filter((e) => canEquip(s, e)); // (sorted by ASW, descending)
  const base = s.baseAsw || 0;
  const sonar = eq.find(EA.isSonarItem);
  const topN = (list, k) => list.slice(0, k).reduce((a, e) => a + (e.asw || 0), 0);
  const withSonar = sonar ? (sonar.asw || 0) + topN(eq.filter((e) => e !== sonar), slots - 1) : -Infinity;
  const ok = rule === 'DE'
    ? (base + withSonar >= 60) || (base + topN(eq, slots) >= 75)
    : base + withSonar >= 100;
  ctx.cache.set(key, ok);
  return ok;
}
// opts.midgets (Wave 106, geminireview3 §89-1; the run's free midget subs, absent = none): a cruiser able to carry one fires the
// opening torpedo too -- her torpedo stat counts twice (opening + closing), as the role loadout gives her the midget
function shipScore(s, isPureASWMap = false, aswCtx = null, opts = null) {
  if (isPureASWMap) {
    // (Wave 79, geminireview2 §57: by master id too -- "Jervis 改" missed the name pattern and got neither bonus)
    const oasw = isUnconditionalOasw(s) ? 200 : (aswCtx && oaswPotential(s, aswCtx) ? OASW_POTENTIAL_BONUS : 0);
    return oasw + (s.baseAsw || 0) * 2.2 + (s.slotCount || 2) * 20 + (s.lv || 1) * 0.8;
  }
  const planeSum = (s.slotPlanes || []).reduce((a, b) => a + b, 0);
  const isCV = s.stype === STYPE.CV || s.stype === STYPE.CVL || s.stype === STYPE.CVB;
  const midgetTorp = opts && opts.midgets && opts.midgets.length && EA.DA_CRUISER_STYPES.has(s.stype) && (s.slotCount || 0) >= 3
    && opts.midgets.some((e) => canEquipMaster(s, e)) ? (s.baseTorp || 0) * 0.35 : 0;
  // §92 C: opts.aiCap (the pool's tanks / amphibious tanks ... on an installation-boss map, engine picker only): a destroyer /
  // cruiser able to carry one multiplies her firepower with it (AI.aiCapBonus: + baseFp x 0.45)
  const aiCap = opts && opts.aiCap && opts.aiCap.length ? AI.aiCapBonus(s, opts.aiCap) : 0;
  return (s.slotCount || 2) * 35
    + (s.maxHp || 15) * 1.6
    + (s.baseArmor || 10) * 1.1
    + (s.baseFp || 0) * 0.9
    + (s.baseTorp || 0) * 0.35
    + midgetTorp
    + aiCap
    + (isCV ? planeSum * 0.55 : 0)
    + (s.lv || 1) * 0.8;
}

// Wave 79 (geminireview2 §57): pool order on a boss-sub map that is not a pure anti-sub map (4-4 / 5-5 / 7-1 / 7-2-1 / 7-4): the
// general score (HP / armour / slots / firepower / planes) plus, for ships with own ASW, an anti-sub part (base ASW, +100 for
// unconditional opening ASW, +50 when the warehouse can bring it to the threshold). The pure anti-sub score ranked a Lv3 2-slot
// Fletcher (HP 18, armour 8) above 吹雪改二 Lv71 on 7-4 and every carrier / battleship by slots + level only.
function shipScoreHybrid(s, aswCtx = null, opts = null) {
  const g = shipScore(s, false, null, opts); // (Wave 107, geminireview3 §90-3: opts = the run's midget subs, as shipScore)
  if (!((s.baseAsw || 0) > 0)) return g;
  const oasw = isUnconditionalOasw(s) ? 100 : (aswCtx && oaswPotential(s, aswCtx) ? OASW_POTENTIAL_BONUS / 2 : 0);
  return g + oasw + (s.baseAsw || 0);
}

// Official KanColle equipment compatibility directly from data/api_start2.json (api_mst_stype + api_mst_equip_ship)
// slotIdx (Wave 51): 0-based main slot -> + the per-slot table (portLoader SLOT_RESTRICTIONS); absent = hull check only
function canEquip(ship, eq, slotIdx) {
  return typeof slotIdx === 'number' ? canEquipInSlot(ship, eq, slotIdx) : canEquipMaster(ship, eq);
}

// Estimate peak enemy air power along the actual nodes visited by this fleet's route
// Default gaugePhase='all' preserves conservative worst-case air sizing when called directly without phase context.
// Phase L (addendum A8): lbasFpScale = { node: avgEnemyFpAfter / avgEnemyFpBefore } from an LBAS evaluation (LP.fpScaleFromResult);
// the enemy fighter power of those nodes is scaled by it (LBAS shoots enemy planes down before the fleet's air battle).
// Passed only in LBAS runs (null / absent -> unchanged).
// Wave 33d: gaugeLeft (kills left, 'pre' phase) narrows the comp pools like the engine (comps absent at that level are skipped).
// Wave 80 (geminireview2 §63-§66): routeMaxEnemyAirPower = the peak itself (the carrier plane re-solve aims at its parity / AS
// lines); estimateRouteAirTarget = its AS (x 1.5) / AS+ (x 3) target with the margins, unchanged.
function estimateRouteAirTarget(baseShips, mapDef, hqLevel, aimASPlus, gaugePhase = 'all', assumeHqSub = false, routeChoices = undefined, lbasFpScale = null, gaugeLeft = null) {
  const maxEnemyFP = routeMaxEnemyAirPower(baseShips, mapDef, hqLevel, gaugePhase, assumeHqSub, routeChoices, lbasFpScale, gaugeLeft);
  if (maxEnemyFP === 0) return 0;
  const rawReq = Math.ceil(maxEnemyFP * (aimASPlus ? 3.0 : 1.5));
  return Math.ceil(rawReq * (aimASPlus ? 1.12 : 1.15));
}
// Wave 84: fighter targets below air superiority (autoEquipFleet profile.airLevel): parity = above 2/3 of the peak enemy air
// power, denial = above 1/3, with the AS target's 1.15 margin; none = 0
const AIR_LEVELS = ['parity', 'denial', 'none'];
function airLevelTarget(level, maxEnemyFP) {
  if (level === 'none' || !(maxEnemyFP > 0)) return 0;
  return Math.ceil((Math.floor((maxEnemyFP * (level === 'parity' ? 2 : 1)) / 3) + 1) * 1.15);
}
// The roster part of the key of every route estimate in this file (and of globalOptimizer seaCtxOfCand) = what the route rules can read
// of the ships (routeKit.fleetCounts on cloneShipForSortie's ships): type, hull, effective speed, and the gear they count (radars,
// drums, landing craft), the ex slot included. The speed comes from the function the clone uses, so a turbine in the ex slot or a ★7
// boiler counts without being listed here. (Wave 125 / geminireview3 §105: keys that left something out let two copies of a hull with
// other port gear share an entry, and each pool worker has its own caches: the value depended on the copy that worker had met first.)
function routeSignature(ships) {
  return ships.map((s) => {
    const gear = s.exEquip ? [...(s.equips || []), s.exEquip] : (s.equips || []);
    return `${s.stype}:${s.masterId || 0}:${calcEffectiveSpeed(s, gear)}:${gear.map((e) => (e ? `${e.id}/${e.type2}` : '')).join(',')}`;
  }).join('|');
}
// The memos of the route estimates: one Map per map definition OBJECT, not per id -- tests and library callers derive maps with the
// same id.
function perMapMemo() {
  const memos = new WeakMap();
  return (mapDef) => { let m = memos.get(mapDef); if (!m) memos.set(mapDef, (m = new Map())); return m; };
}
// (geminireview3 §100: memoised. The walk is seeded, so the peak is a function of routeSignature; Stage 3 asks for the same fleets
// again in every replay of an elite's search -- 13 s of a 75 s land-base run, 6-4 final.)
const maxEnemyApMemo = perMapMemo();
const MAX_ENEMY_AP_CACHE = 20000;
function routeMaxEnemyAirPower(baseShips, mapDef, hqLevel, gaugePhase = 'all', assumeHqSub = false, routeChoices = undefined, lbasFpScale = null, gaugeLeft = null) {
  const rc = mapDef.choices ? resolveRouteChoices(mapDef, routeChoices) : null;
  const memo = maxEnemyApMemo(mapDef);
  const key = `${hqLevel}|${gaugePhase}|${assumeHqSub ? 1 : 0}|${gaugeLeft ?? ''}|${rc ? JSON.stringify(rc) : ''}|${lbasFpScale ? JSON.stringify(lbasFpScale) : ''}|${routeSignature(baseShips)}`;
  const hit = memo.get(key);
  if (hit !== undefined) return hit;
  const v = routeMaxEnemyAirPowerWalk(baseShips, mapDef, hqLevel, gaugePhase, assumeHqSub, rc, lbasFpScale, gaugeLeft);
  if (memo.size >= MAX_ENEMY_AP_CACHE) memo.clear();
  memo.set(key, v);
  return v;
}
function routeMaxEnemyAirPowerWalk(baseShips, mapDef, hqLevel, gaugePhase, assumeHqSub, rc, lbasFpScale, gaugeLeft) {
  const dummyFleet = memoFleet(baseShips.map((s) => cloneShipForSortie(s, false)));
  const visitedNodes = new Set();
  // Assume LoS checks pass (Step 4 LoS top-up will equip radars/recons after fighter allocation)
  const optimisticLoS = () => 999;
  // seeded (review 2026-11-30): route() branches on Math.random, so rare nodes made the air target (and the whole
  // optimizer output) vary between identical runs
  withRng(mulberry32(0x41a7c0de), () => { for (let t = 0; t < 160; t++) {
    let cur = 'START';
    const walk = [];
    const ctx = makeRouteCtx(mapDef, walk, rc);
    for (let step = 0; step < 12; step++) {
      const nxt = mapDef.route(cur, dummyFleet, hqLevel, optimisticLoS, ctx);
      if (!nxt) break;
      walk.push(nxt);
      visitedNodes.add(nxt);
      const node = mapDef.nodes[nxt];
      if (!node || node.type === 'boss' || node.isDeadEnd || node.isGoal) break;
      cur = nxt;
    }
  } });
  let maxEnemyFP = 0;
  for (const nk of visitedNodes) {
    const node = mapDef.nodes[nk];
    if (!node || !node.comps || !node.comps.length) continue;
    if (node.type === 'night_start') continue; // Phase D (E5): a night-start node has no aerial combat
    const activeComps = filterNodeComps(node.comps, hqLevel, gaugePhase, gaugeLeft != null ? { assumeHqSub, gaugeLeft } : { assumeHqSub });
    for (const comp of activeComps) {
      const ef = comp.ships.map((id) => ENEMIES[id] ? cloneShipForSortie(ENEMIES[id], true) : null).filter(Boolean);
      const fp0 = calcFleetAirPower(ef);
      const fp = lbasFpScale && lbasFpScale[nk] != null ? Math.floor(fp0 * lbasFpScale[nk]) : fp0;
      if (fp > maxEnemyFP) maxEnemyFP = fp;
    }
  }
  return maxEnemyFP;
}

// Phase D review (per-route LoS target): with mapDef.losTarget === 'route' the LoS target is computed per fleet instead of the
// map-wide losReq (the strictest boss route). The fleet's routes are walked with a constant calcLoS stub L (seeded, common random
// numbers for every L, like estimateRouteAirTarget) over a coarse grid 0..150 step 5 plus the final 1-point refinement; the target
// is the smallest L whose boss (or goal) reach is within LOS_TARGET_TOL of the best reach over the grid. Examples: 5-4 BEHIJMP
// (M check, 45) vs the north route (L check, 60); 7-4 main route J (37) vs the M route (45). Fallback mapDef.losReq when the fleet
// never reaches the boss. Legacy maps have no losTarget field: their behaviour is unchanged.
const LOS_TARGET_WALKS = 200;
const LOS_TARGET_TOL = 0.02;
const LOS_TARGET_MAX = 150;
const losTargetMemo = perMapMemo();
// Wave 52 (geminireview §35 A): goalNodes (optional, objectives.losGoalNodesOf: the target nodes of a reach objective such as
// 7-4 O) = goal mode: "reach" is the mean number of visits to those nodes per walk instead of the boss / goal reach, on any map
// with a LoS check (losTarget 'route' or not), e.g. 7-4 M->O needs 47 while the boss route through M needs 45 / J 37. Without
// goalNodes (every pre-Wave-52 caller) nothing changes.
function routeLoSTarget(baseShips, mapDef, hqLevel, routeChoices = undefined, goalNodes = null) {
  const goal = Array.isArray(goalNodes) && goalNodes.length ? new Set(goalNodes) : null;
  if (!(mapDef && (mapDef.losTarget === 'route' || goal) && mapDef.losCn > 0 && mapDef.losReq > 0)) return mapDef ? mapDef.losReq : 0;
  const rc = mapDef.choices ? resolveRouteChoices(mapDef, routeChoices) : null;
  const memo = losTargetMemo(mapDef);
  const key = `${hqLevel}|${rc ? JSON.stringify(rc) : ''}|${routeSignature(baseShips)}${goal ? `|goal:${[...goal].sort().join(',')}` : ''}`;
  const hit = memo.get(key);
  if (hit !== undefined) return hit;
  const fleet = memoFleet(baseShips.map((s) => cloneShipForSortie(s, false)));
  const reachAt = (L) => {
    const stub = () => L;
    let reached = 0;
    withRng(mulberry32(0x105a7a6e), () => {
      for (let t = 0; t < LOS_TARGET_WALKS; t++) {
        let cur = 'START';
        const walk = [];
        const ctx = makeRouteCtx(mapDef, walk, rc);
        for (let step = 0; step < 16; step++) {
          const nxt = mapDef.route(cur, fleet, hqLevel, stub, ctx);
          if (!nxt) break;
          walk.push(nxt);
          const node = mapDef.nodes[nxt];
          if (!node) break;
          if (goal && goal.has(nxt)) reached++;
          if (node.type === 'boss' || node.isGoal) { if (!goal) reached++; break; }
          if (node.isDeadEnd) break;
          cur = nxt;
        }
      }
    });
    return reached / LOS_TARGET_WALKS;
  };
  const coarse = [];
  for (let L = 0; L <= LOS_TARGET_MAX; L += 5) coarse.push([L, reachAt(L)]);
  const best = Math.max(...coarse.map((x) => x[1]));
  let target = mapDef.losReq;
  if (best > 0) {
    const i = coarse.findIndex((x) => x[1] >= best - LOS_TARGET_TOL);
    target = coarse[i][0];
    if (i > 0) {
      for (let L = coarse[i - 1][0] + 1; L < coarse[i][0]; L++) {
        if (reachAt(L) >= best - LOS_TARGET_TOL) { target = L; break; }
      }
    }
  }
  if (memo.size >= 20000) memo.clear();
  memo.set(key, target);
  return target;
}

// Wave 42 (review): submarine exposure of a fleet's actual route for the seaplane value (EA.seaplaneValue, forced ASW of aviation
// hulls with an ASW-capable bomber). 200 seeded route walks (LoS optimistic, like estimateRouteAirTarget); every visited battle
// node contributes its comp weights (filterNodeComps at the HQ level with the run's gauge phase / kills left): mixed = weight share of comps with submarines
// AND surface ships, pure = share of submarine-only comps, air (Wave 45) = share of comps with enemy aircraft (EA.enemyHasAircraft).
// Returns { mixed, pure, air } as shares of the visited battles (0..1); mixedBoss (Wave 91) = the part of `mixed` that is the
// boss battle (boss S is decided there).
// Cached by map / HQ / route choices / roster (routeSignature). The walks see the gear the ships carry in the port, not the gear a plan
// gives them: gear-dependent rules such as radar / drum counts mostly shift which branch is taken, enough for this estimate.
const subShareMemo = perMapMemo();
function routeSubShares(baseShips, mapDef, hqLevel, routeChoices = undefined, gaugePhase = 'all', gaugeLeft = null, losStub = 999) {
  if (!mapDef || !mapDef.nodes || typeof mapDef.route !== 'function') return { mixed: 0, pure: 0 };
  const rc = mapDef.choices ? resolveRouteChoices(mapDef, routeChoices) : null;
  const memo = subShareMemo(mapDef);
  const key = `${hqLevel}|${gaugePhase}|${gaugeLeft != null ? gaugeLeft : ''}|${rc ? JSON.stringify(rc) : ''}|${routeSignature(baseShips)}${losStub !== 999 ? `|los${losStub}` : ''}`;
  const hit = memo.get(key);
  if (hit) return hit;
  const fleet = memoFleet(baseShips.map((s) => cloneShipForSortie(s, false)));
  const nodeShare = new Map();
  const shareOf = (nk) => {
    if (nodeShare.has(nk)) return nodeShare.get(nk);
    const node = mapDef.nodes[nk];
    let r = null;
    if (node && node.comps && node.comps.length) {
      const comps = filterNodeComps(node.comps, hqLevel, gaugePhase, gaugeLeft != null ? { gaugeLeft } : {}); // (comp pools of the run's phase / kills left)
      let tw = 0, mw = 0, pw = 0, aw = 0;
      for (const c of comps) {
        const w = c.weight != null ? Number(c.weight) || 0 : 1;
        let nSub = 0, nSurf = 0, air = false;
        for (const id of c.ships || []) {
          const en = ENEMIES[id];
          if (!en) continue;
          if (en.stype === STYPE.SS || en.stype === STYPE.SSV) nSub++; else nSurf++;
          if (!air && EA.enemyHasAircraft(en)) air = true;
        }
        tw += w;
        if (nSub && nSurf) mw += w; else if (nSub) pw += w;
        if (air) aw += w;
      }
      if (tw > 0) r = { mixed: mw / tw, pure: pw / tw, air: aw / tw };
    }
    nodeShare.set(nk, r);
    return r;
  };
  let battles = 0, mixed = 0, pure = 0, air = 0, airRounds = 0, mixedBoss = 0; // (Wave 91: mixedBoss = the boss battle's part of `mixed`)
  withRng(mulberry32(0x5ab5ea42), () => {
    for (let t = 0; t < 200; t++) {
      let cur = 'START';
      const walk = [];
      const ctx = makeRouteCtx(mapDef, walk, rc);
      for (let step = 0; step < 16; step++) {
        const nxt = mapDef.route(cur, fleet, hqLevel, () => losStub, ctx);
        if (!nxt) break;
        walk.push(nxt);
        const node = mapDef.nodes[nxt];
        if (!node) break;
        const sh = shareOf(nxt);
        if (sh) { battles++; mixed += sh.mixed; pure += sh.pure; air += sh.air; if (node.type === 'boss') mixedBoss += sh.mixed; if (node.type === 'aerial_battle' || node.type === 'air_raid') airRounds += sh.air * (node.type === 'aerial_battle' ? 2 : 1); }
        if (node.type === 'boss' || node.isGoal || node.isDeadEnd) break;
        cur = nxt;
      }
    }
  });
  // (Wave 59: airRounds = expected air-only rounds per sortie: air raids + two-round aerial battles (counted twice) met with planes)
  const out = battles > 0 ? { mixed: mixed / battles, pure: pure / battles, air: air / battles, airRounds: airRounds / 200, mixedBoss: mixedBoss / battles } : { mixed: 0, pure: 0, air: 0, airRounds: 0, mixedBoss: 0 };
  if (memo.size >= 20000) memo.clear();
  memo.set(key, out);
  return out;
}

// Wave 49 (geminireview §34-2): air-raid / aerial-battle nodes (type 'air_raid' / 'aerial_battle': air phases only, no shelling /
// torpedo / night phase) are fought in 輪形陣 by every candidate with >= 5 ships (the engine's ring rule; fewer ships: no entry) -- its
// fleet AA modifier is the best of all formations and nothing else of the formation matters there. A profile's own node formation
// wins (and Stage 3 'form' moves may still change it). Returns { node: 3 }.
// nightAir (objectives.nightAirNodesOf, §104): aerial battles this run follows with a night battle -- no air-only nodes: 輪形 costs 30% of the
// night accuracy there, so they get no entry (the candidate's own formation, as at any battle node) and Stage 3 searches theirs.
function airRaidNodeForms(mapDef, nShips, nightAir = null) {
  const out = {};
  if (!(nShips >= 5) || !mapDef || !mapDef.nodes) return out;
  for (const [nk, nd] of Object.entries(mapDef.nodes)) if (nd && (nd.type === 'air_raid' || (nd.type === 'aerial_battle' && !(nightAir && nightAir.includes(nk))))) out[nk] = 3;
  return out;
}

// Wave 46b: weight share of the boss comps (this HQ / gauge phase / kills left) led by an installation flagship -- above one half a
// 1-slot submarine takes an amphibious tank (EA.subLoadout bossInstallMain): torpedoes never target installations.
function bossInstallFlagShare(mapDef, hqLevel, gaugePhase = 'all', gaugeLeft = null) {
  const bossKey = Object.entries((mapDef && mapDef.nodes) || {}).find(([, n]) => n.type === 'boss');
  if (!bossKey || !bossKey[1].comps || !bossKey[1].comps.length) return 0;
  const comps = filterNodeComps(bossKey[1].comps, hqLevel, gaugePhase, gaugeLeft != null ? { gaugeLeft } : {});
  let tw = 0, iw = 0;
  for (const c of comps) {
    const w = c.weight != null ? Number(c.weight) || 0 : 1;
    tw += w;
    const fl = ENEMIES[(c.ships || [])[0]];
    if (fl && fl.isInstallation) iw += w;
  }
  return tw > 0 ? iw / tw : 0;
}

// Wave 52 (geminireview §35-B): does anti-air matter on this roster's route? = at least AACI_AIR_SHARE_MIN of the battles its
// seeded route walks visit (routeSubShares, LoS passing or failing every check: the larger share) hold comps with enemy aircraft
// (air raids / aerial battles count like any battle with planes). Gates the table-driven AACI kit search (profile.aaci variants,
// Stage 3 'AACI kit' moves): maps / routes without enemy aircraft never spend search on it.
const AACI_AIR_SHARE_MIN = 0.25;
// (does the map's routing read the fleet LoS at all: a map-wide LoS gate or calcLoS in the route body)
// Wave 61: upper bound of the TP_S a roster can reach with the items' TP gear (objective 'tp': TP ladder / Stage 1 slots): the ship TP
// (transport.shipTypeTp) + landing craft (8) into the main slots of ships that can carry them, then drums (5), then amphibious
// tanks (2), each limited by the count in `items` (pool / warehouse; per-slot tables / ex slots ignored)
function fleetTpPotential(ships, items) {
  const counts = { 24: 0, 30: 0, 46: 0 };
  for (const e of items || []) if (e && counts[e.type2] != null) counts[e.type2]++;
  const left = ships.map((s) => s.slotCount || 0);
  let tp = TR.shipTypeTp(ships);
  for (const [t2, id] of [[24, 68], [30, 75], [46, 167]]) {
    let n = counts[t2];
    ships.forEach((s, i) => {
      if (n <= 0 || left[i] <= 0 || !canEquipMaster(s, { id, type2: t2 })) return;
      const k = Math.min(n, left[i]);
      n -= k;
      left[i] -= k;
      tp += k * TR.TP_BY_EQUIP_TYPE[t2];
    });
  }
  return tp;
}
// Wave 61: does any node of the map hold PT imps (combat.js isPtBoat)? Transport gear choice prefers the anti-PT boats there.
const ptNodeCache = new WeakMap();
function mapHasPtNodes(mapDef) {
  if (!mapDef || !mapDef.nodes) return false;
  let v = ptNodeCache.get(mapDef);
  if (v === undefined) {
    v = Object.values(mapDef.nodes).some((n) => (n && n.comps ? n.comps : []).some((c) => (c.ships || []).some((id) => isPtBoat({ isEnemy: true, masterId: id }))));
    ptNodeCache.set(mapDef, v);
  }
  return v;
}
const mapChecksLoS = (mapDef) => !!mapDef && ((mapDef.losCn > 0 && mapDef.losReq > 0) || /calcLoS\s*\(/.test(String(mapDef.route)));
function aaciRouteRelevant(baseShips, mapDef, hqLevel, routeChoices = undefined, gaugePhase = 'all', gaugeLeft = null) {
  if (!mapDef || !EA.mapSeaCtx(mapDef, ENEMIES).air) return false;
  return [999, -999].some((los) => (routeSubShares(baseShips, mapDef, hqLevel, routeChoices, gaugePhase, gaugeLeft, los).air || 0) >= AACI_AIR_SHARE_MIN);
}
// Wave 59 (geminireview §40): heavy-air route = at least AACI_MULTI.rounds air-only rounds expected per sortie (air-raid nodes and
// two-round aerial battles -- counted twice -- whose comps carry planes; ordinary battles with enemy carriers do not count: 2-5 /
// 3-5 / 5-5 carrier routes stayed under it, 1-6 / 6-5 / 7-4 qualify). There one AACI kit per fleet is not enough: every
// round rolls its own AACI and the expected-value gain of a 3rd / 4th kit (aaciFleetValue +0.58 / +0.24) misses the cut of the
// "no AACI at all" tail (1-6, 12000 paired trials: 4x#7 + #9 vs 1x#7 reach N +2.0pp, z = 5.14). Such routes get kits on up to
// AACI_MULTI.maxShips ships while each next kit gains >= AACI_MULTI.minGain (template profile aaciMulti, global Stage 2 / 3); Monte
// Carlo judges them against the single-kit plans. In multi mode, on a route with submarines, a kit never costs a ship its opening
// ASW and gives up ASW items only as a last resort (antiSub cost), and equal gains go to the ship giving up the cheaper items.
const AACI_MULTI = Object.freeze({ rounds: 2, minGain: 0.1, maxShips: 4 });
function aaciMultiRoute(baseShips, mapDef, hqLevel, routeChoices = undefined, gaugePhase = 'all', gaugeLeft = null) {
  if (!mapDef || !EA.mapSeaCtx(mapDef, ENEMIES).air) return false;
  return [999, -999].some((los) => (routeSubShares(baseShips, mapDef, hqLevel, routeChoices, gaugePhase, gaugeLeft, los).airRounds || 0) >= AACI_MULTI.rounds);
}

// Wave 45 (geminireview §31): ex-slot map context of a fleet = can its route meet enemy aircraft / submarines at all ({ air, subs }).
// Quick test: routeSubShares weight shares > 0 over the seeded walks with LoS passing and failing every check -- any hit = true
// (the old score). Only when that finds none, the exhaustive check (routeReachNodes, Wave 45b) decides: every node reachable for
// any random branch, any LoS value and any radar / drum / landing-craft count or (raised) fleet speed the optimizer could give
// this roster; a node counts when its comp pool at this HQ / phase / kills left has an air (sub) comp with weight > 0. So only a
// fleet that can never meet planes / subs switches the AA (ASW) terms off.
function exRouteCtx(baseShips, mapDef, hqLevel, routeChoices = undefined, gaugePhase = 'all', gaugeLeft = null) {
  const m = EA.mapSeaCtx(mapDef, ENEMIES);
  if (!m.air && !m.subs) return { air: false, subs: false };
  const shares = [999, -999].map((los) => routeSubShares(baseShips, mapDef, hqLevel, routeChoices, gaugePhase, gaugeLeft, los));
  let air = !!m.air && shares.some((sh) => (sh.air || 0) > 0);
  let subs = !!m.subs && shares.some((sh) => (sh.mixed || 0) + (sh.pure || 0) > 0);
  if ((m.air && !air) || (m.subs && !subs)) {
    const reach = routeReachNodes(baseShips, mapDef, hqLevel, routeChoices);
    for (const nk of reach) {
      const node = mapDef.nodes[nk];
      if (!node || !node.comps || !node.comps.length) continue;
      const comps = filterNodeComps(node.comps, hqLevel, gaugePhase, gaugeLeft != null ? { gaugeLeft } : {});
      for (const c of comps) {
        if (c.weight != null && !(Number(c.weight) > 0)) continue;
        for (const id of c.ships || []) {
          const en = ENEMIES[id];
          if (!en) continue;
          if (m.air && !air && EA.enemyHasAircraft(en)) air = true;
          if (m.subs && !subs && (en.stype === STYPE.SS || en.stype === STYPE.SSV)) subs = true;
        }
      }
    }
  }
  return { air, subs };
}

// Wave 45b: exhaustive route reachability of a roster (a Set of node keys), for exRouteCtx. Breadth-first over walk prefixes
// (route rules may read ctx.visited); at each step the route call is probed once and, only when it read the RNG / the LoS stub,
// repeated over a grid: Math.random draws on a 0.001 grid (a second draw in the same call on a 0.02 grid), LoS values -999, 0..200,
// 999 (a call reading both: LoS grid at a mid draw, draw grids at LoS -999 / 999) -- every distinct next node is kept. Fleet variants: the roster as given, its minimum speed raised to 10 / 15 / 20 (speed
// gear only raises it), and for radar / drum / landing craft (the map's daihatsuWhitelist, else 68) the first k ships carrying a
// stub item (k = 1..n, one kind at a time, at each speed). Cached by map / HQ / route choices / roster (routeSignature).
const routeReachMemo = perMapMemo();
const REACH_RNG_GRID = Array.from({ length: 1000 }, (_, i) => (i + 0.5) / 1000);
const REACH_RNG_GRID2 = Array.from({ length: 50 }, (_, i) => (i + 0.5) / 50);
const REACH_LOS_GRID = [-999, ...Array.from({ length: 201 }, (_, i) => i), 999];
function routeReachNodes(baseShips, mapDef, hqLevel, routeChoices = undefined) {
  if (!mapDef || !mapDef.nodes || typeof mapDef.route !== 'function') return new Set();
  const rc = mapDef.choices ? resolveRouteChoices(mapDef, routeChoices) : null;
  const memo = routeReachMemo(mapDef);
  const key = `${hqLevel}|${rc ? JSON.stringify(rc) : ''}|${routeSignature(baseShips)}`;
  const hit = memo.get(key);
  if (hit) return hit;
  const base = baseShips.map((s) => cloneShipForSortie(s, false));
  const n = base.length;
  const daiId = Array.isArray(mapDef.daihatsuWhitelist) && mapDef.daihatsuWhitelist.length ? mapDef.daihatsuWhitelist[0] : 68;
  const STUBS = [
    { id: -1, type2: ETYPE.SMALL_RADAR, los: 0 },
    { id: -2, type2: ETYPE.DRUM },
    { id: daiId, type2: ETYPE.LANDING_CRAFT },
  ];
  const minSpeed = Math.min(...base.map((s) => s.speed || 0));
  const speeds = [null, ...[10, 15, 20].filter((v) => v > minSpeed)];
  const variants = [];
  for (const sp of speeds) {
    const withSpeed = base.map((s) => (sp != null && (s.speed || 0) < sp ? { ...s, speed: sp } : s));
    variants.push(memoFleet(withSpeed));
    for (const stub of STUBS) {
      for (let k = 1; k <= n; k++) variants.push(memoFleet(withSpeed.map((s, i) => (i < k ? { ...s, equips: [...(s.equips || []), stub] } : s))));
    }
  }
  const reach = new Set();
  const seen = new Set();
  const MAX_STATES = 20000;
  for (const fleet of variants) {
    const queue = [['START', []]];
    while (queue.length && seen.size < MAX_STATES) {
      const [cur, walk] = queue.shift();
      const nexts = new Set();
      const tryCall = (rngSeq, losVal) => {
        let draws = 0, losCalls = 0;
        const gen = () => { const v = rngSeq[Math.min(draws, rngSeq.length - 1)]; draws++; return v; };
        let nxt = null;
        try {
          nxt = withRng(gen, () => mapDef.route(cur, fleet, hqLevel, () => { losCalls++; return losVal; }, makeRouteCtx(mapDef, walk.slice(), rc)));
        } catch (_) { nxt = null; }
        if (nxt) nexts.add(nxt);
        return { draws, losCalls };
      };
      const probe = tryCall([0.5], 999);
      // (a call reading both: the LoS grid at a mid draw, the draw grids at LoS -999 / 999)
      if (probe.losCalls) for (const lv of REACH_LOS_GRID) tryCall([0.5], lv);
      if (probe.draws) {
        for (const lv of probe.losCalls ? [-999, 999] : [999]) {
          for (const v1 of REACH_RNG_GRID) {
            const r = tryCall([v1, 0.5], lv);
            if (r.draws > 1) for (const v2 of REACH_RNG_GRID2) tryCall([v1, v2], lv);
          }
        }
      }
      for (const nxt of nexts) {
        reach.add(nxt);
        const node = mapDef.nodes[nxt];
        if (!node || node.type === 'boss' || node.isGoal || node.isDeadEnd || walk.length >= 15) continue;
        const w2 = [...walk, nxt];
        const sk = w2.join('>');
        if (seen.has(sk)) continue;
        seen.add(sk);
        queue.push([nxt, w2]);
      }
    }
    seen.clear();
  }
  if (memo.size >= 5000) memo.clear();
  memo.set(key, reach);
  return reach;
}

// Check if this specific fleet actually hits a LoS gate on mapDef (e.g. 7-2-1 <=5 ships bypasses E->G LoS!)
function fleetNeedsLoSCheck(baseShips, mapDef, hqLevel, routeChoices = undefined, goalNodes = null) {
  if (!(mapDef.losCn > 0 && mapDef.losReq > 0)) return false;
  // per-route target: a fleet whose boss reach does not depend on LoS needs no top-up
  // (Wave 52: with goalNodes, whose target-node visits do not depend on LoS)
  const goalMode = Array.isArray(goalNodes) && goalNodes.length > 0;
  if ((mapDef.losTarget === 'route' || goalMode) && !(routeLoSTarget(baseShips, mapDef, hqLevel, routeChoices, goalMode ? goalNodes : null) > 0)) return false;
  const dummyFleet = baseShips.map((s) => cloneShipForSortie(s, false));
  let called = false;
  const spyLoS = () => { called = true; return 999; };
  const rc = mapDef.choices ? resolveRouteChoices(mapDef, routeChoices) : null;
  withRng(mulberry32(0x105c4ec6), () => { for (let t = 0; t < 60 && !called; t++) {
    let cur = 'START';
    const walk = [];
    const ctx = makeRouteCtx(mapDef, walk, rc);
    for (let step = 0; step < 12 && !called; step++) {
      const nxt = mapDef.route(cur, dummyFleet, hqLevel, spyLoS, ctx);
      if (!nxt) break;
      walk.push(nxt);
      const node = mapDef.nodes[nxt];
      if (!node || node.type === 'boss' || node.isDeadEnd || node.isGoal) break;
      cur = nxt;
    }
  } });
  return called;
}

// Wave 49 (geminireview §34): planes of one kind (EA.stage3SlotClass: fighters, torpedo / dive bombers ...; night planes, NOAP,
// Saiun, carrier recon apart; seaplanes left to the Wave 42 seaplane value) are re-permuted over the slots that hold them so the
// best plane sits in the biggest slot (EA.planePermutation: fighters by the engine's slot air power, bombers by stat x
// sqrt(planes)); the greedy filled fighter slots smallest first with the best fighter first, i.e. exactly inverted (7-2-2:
// 紫電改二 in the 10 / 12 slots, 九六式 in a 24 slot, air power 290 instead of 305). Only held items move (per-slot kind and per-ship
// counts unchanged); non-fighter kinds never lower the summed air power (fighter-bombers / AA torpedo bombers); with opts.subs
// an ASW plane only moves within its ship (opening ASW / ASW totals per ship). opts.roleOf (autoEquipFleet role map: moved
// items take the slot's role), opts.trace (array: { kind, permutation, gain, slots[] }). Returns the number of moved items.
function permuteFleetPlanes(fleet, opts = {}) {
  const ents = [];
  fleet.forEach((s, si) => {
    if (!s || !s.slotPlanes) return;
    s.equips.forEach((e, i) => {
      if (!e || !EA.PLANE_STAT.has(e.type2) || !((s.slotPlanes[i] || 0) > 0)) return;
      const cls = EA.stage3SlotClass(e);
      if (cls) ents.push({ s, i, e, cls, shipKey: si });
    });
  });
  let moved = 0;
  for (const [key, g] of [...EA.planeGroups(ents, opts).entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    const cls = g[0].cls;
    // (geminireview3 §102-3: the night term only on a carrier that attacks at night; opts.nightCv false = on every carrier, as before)
    const nightOf = (x) => (opts.nightCv === false ? {} : { night: EA.nightCapable(x.s, x.s.equips) });
    const flags = g.map(nightOf);
    const perm = EA.planePermutation(g.map((x, q) => ({ ship: x.s, slotIdx: x.i, item: x.e, ...flags[q],
      allowed: (y) => canEquip(x.s, y, x.i) && EA.stage3SlotClass(y) === cls })), (y) => y, EA.permutationOpts(key));
    if (!perm) continue;
    g.forEach((x, k) => { x.s.equips[x.i] = perm[k]; });
    moved += g.filter((x, k) => perm[k] !== x.e).length;
    if (opts.roleOf) g.forEach((x, k) => { const role = opts.roleOf.get(x.e); if (role && perm[k] !== x.e) opts.roleOf.set(perm[k], { ...role, ship: x.s }); });
    if (opts.trace) {
      const sl = g.map((x, k) => ({ ship: x.s.name, slot: x.i, from: x.e._uid, to: perm[k]._uid,
        predOk: (() => { const role = opts.roleOf && opts.roleOf.get(x.e); return role ? !!role.pred(perm[k]) : true; })(), canEquip: canEquip(x.s, perm[k], x.i),
        oldScore: (EA.permutationOpts(key).valueFn || EA.planeSlotValue)(x.s, x.i, x.e, flags[k]), newScore: (EA.permutationOpts(key).valueFn || EA.planeSlotValue)(x.s, x.i, perm[k], flags[k]) }));
      opts.trace.push({ kind: g[0].e.type2, permutation: true, gain: sl.reduce((a, y) => a + y.newScore - y.oldScore, 0), slots: sl });
    }
  }
  return moved;
}

// Equip a given 6-ship roster intelligently from the real warehouse under a strategy profile
// Wave 106 (geminireview3 §89-3): the fifth-slot filler (Wave 88 / 89) of the five-slot hulls of an equipped fleet AFTER the
// --require-equip repair (EA.fillEmptySlots: two main guns kept, a plane slot's seaplane, anti-sub gear only on an anti-sub
// loadout's hulls). Free items = the warehouse minus the fleet's items and the land bases' reserved ones; adding items never
// breaks a >= requirement (bans are out of the warehouse). Restricted cruisers / DDs had their own filler already.
function fillFifthAfterRepairEquipped(res, warehouse, mapDef, hqLevel, profile) {
  const used = new Set(profile.reservedUids || []);
  for (const s of res) for (const e of [...(s.equips || []), s.exEquip]) if (e && e._uid != null) used.add(e._uid);
  const traits = detectMapCombatTraits(mapDef);
  const antiSubReq = profile.antiSub || (traits.isPureASWMap ? 'full' : (traits.bossHasSubs ? 'hybrid' : null));
  const antiSub = !!antiSubReq && antiSubReq !== 'none' && antiSubReq !== 'light';
  const antiInstall = profile.antiInstall != null ? !!profile.antiInstall : traits.bossHasInstallation;
  const FILL = new Set([STYPE.DD, STYPE.DE, STYPE.CL, STYPE.CT, STYPE.CLT, STYPE.CA]);
  let seaCtx = null;
  for (const s of res) {
    if (!((s.slotCount || 0) >= 5 && EA.FIFTH_SLOT_STYPES.has(s.stype)) || (FILL.has(s.stype) && hasSlotRestrictions(s))) continue;
    if (!s.equips.some((e) => !e)) continue;
    const planeHull = s.stype === STYPE.BBV || s.stype === STYPE.CAV;
    if (planeHull && !seaCtx) {
      const seaMap = EA.mapSeaCtx(mapDef, ENEMIES);
      const air = estimateRouteAirTarget(res, mapDef, hqLevel, false, profile.gaugePhase || 'all', !!profile.assumeHqSub, profile.routeChoices, profile.lbasFpScale || null, profile.gaugeLeft != null ? profile.gaugeLeft : null) > 0;
      seaCtx = EA.fleetSeaCtx({ ...seaMap, air }, res, { mixed: 0, pure: 0 });
      seaCtx.contactCoverOf = EA.contactCoverFn(() => res.map((x) => ({ ship: x, equips: x.equips })));
    }
    const pick = (pred, sc) => {
      let best = -1, bestSc = -1e9;
      warehouse.forEach((e, i) => {
        if (used.has(i) || !canEquipMaster(s, e) || !pred(e)) return;
        const v = sc(e);
        if (Number.isFinite(v) && v > bestSc) { bestSc = v; best = i; }
      });
      if (best < 0) return null;
      used.add(best);
      return { fp: 0, torp: 0, aa: 0, asw: 0, bomb: 0, acc: 0, los: 0, eva: 0, armor: 0, lv: 0, alv: 0, ...warehouse[best], _uid: best, _used: true };
    };
    const arr = EA.fillEmptySlots(s, s.equips, (x) => x, pick, {
      antiSub: antiSub && EA.ASW_ROLE_STYPES.has(s.stype), antiInstall, exItem: s.exEquip || null, keepDoubleAttack: true,
      ...(planeHull ? { seaplane: { planes: (k) => (s.slotPlanes || [])[k] || 0, value: (k, e) => EA.seaplaneValue(s, k, e, seaCtx) } } : {}),
    });
    arr.forEach((t, k) => { s.equips[k] = t; });
  }
}

// Wave 117 (geminireview3 §98): a destroyer / escort of luck >= 40 with two or more slots -- the hull autoEquipFleet gives two or
// three torpedoes (its torpedo cut-in) unless profile.ddNoTCI; the high-luck DA / TCI choices of the search look at these hulls
const isHighLuckDD = (s) => !!s && (s.stype === STYPE.DD || s.stype === STYPE.DE) && (s.luck || 0) >= 40 && (s.slotCount || 0) >= 2;

// Wave 125: warehouse -> hull -> indices of the items she can equip, in warehouse order (autoEquipFleet's takeBest scanned every item
// for every pick). Which items are taken is not kept. A caller may change its array between two calls: ids and types are compared.
const warehouseLegality = new WeakMap();
function inventoryIndex(warehouse) {
  let index = warehouseLegality.get(warehouse);
  if (index && index.ids.length === warehouse.length &&
      warehouse.every((e, i) => index.ids[i] === e.id && index.types[i] === e.type2)) return index.byHull;
  index = { ids: warehouse.map(e => e.id), types: warehouse.map(e => e.type2), byHull: new Map() };
  warehouseLegality.set(warehouse, index);
  return index.byHull;
}

function autoEquipFleet(baseShips, mapDef, warehouse, hqLevel, profile = {}) {
  // Wave 28: profile.requireEquip (parsed --require-equip rules) -> equip as usual, then repair the required gear at the very
  // end (after the LoS fallback, which may return the legacy flow's result)
  if (profile.requireEquip && profile.requireEquip.length) {
    const { requireEquip, ...rest } = profile;
    // (Wave 88: with required gear a five-slot hull's fifth slot is not filled -- the repair below puts the required item into
    // an empty slot first; with the slot filled it would replace a later ship's item instead, a destroyer's third torpedo)
    const res = autoEquipFleet(baseShips, mapDef, warehouse, hqLevel, { ...rest, fifthSlot: false });
    ER.repairEquipped(res, warehouse, requireEquip, rest.reservedUids || null);
    // Wave 106 (geminireview3 §89-3): the slots of a five-slot hull still empty after the repair take the fifth-slot filler (as
    // without required gear); rest.fifthSlot false keeps them empty
    if (rest.fifthSlot !== false) fillFifthAfterRepairEquipped(res, warehouse, mapDef, hqLevel, rest);
    if (!rest.noEquipReassign) permuteFleetPlanes(res, { subs: !!(rest.antiSub || EA.mapSeaCtx(mapDef, ENEMIES).subs), ...(rest.nightCvFirst === false ? { nightCv: false } : {}) }); // (Wave 49 review 9: after the repair)
    return res;
  }
  const profileIn = { ...profile }; // the DD AACI step mutates profile.ddAACI; the LoS fallback below re-runs from this copy
  const aaciTraceStart = Array.isArray(profile._aaciTrace) ? profile._aaciTrace.length : 0; // (Wave 52)
  const pool = warehouse.map((e, i) => ({
    fp: 0, torp: 0, aa: 0, asw: 0, bomb: 0, acc: 0, los: 0, eva: 0, armor: 0, lv: 0, alv: 0,
    ...e,
    _uid: i,
    _used: false,
  }));
  // Phase L (design_lbas §5.2, addendum A7): warehouse indices held by the candidate's land-based squadrons are taken up front
  // (absent -> nothing reserved, unchanged)
  if (profile.reservedUids) for (const u of profile.reservedUids) if (pool[u]) pool[u]._used = true;
  // Wave 34: every item a takeBest hands out remembers its role (ship, pred, scoreFn) for the same-kind reassignment pass
  const roleOf = new Map();
  const legalByHull = inventoryIndex(warehouse);
  // Wave 51: slotIdx = the main slot the caller writes (the per-slot table decides); without it, a ship with per-slot restrictions
  // only takes an item its held items + it can still be arranged with (EA.slotsFitAdd while a slot is empty, else EA.slotsFitWith:
  // one held item replaced) -- legalizeShip arranges the slots after the role greedy and at the end
  const takeBest = (ship, pred, scoreFn, slotIdx) => {
    let best = null, bestScore = -1e9;
    const fitMemo = typeof slotIdx !== 'number' && hasSlotRestrictions(ship) ? new Map() : null;
    const held = fitMemo ? (ship.equips || []) : null;
    const hasEmpty = fitMemo ? held.some((x) => !x) : false;
    const fits = (e) => {
      if (!fitMemo) return true;
      const t = legalEquipType(e); // (what slotAllows reads of an item)
      let v = fitMemo.get(t);
      if (v === undefined) { v = hasEmpty ? EA.slotsFitAdd(ship, held, e) : EA.slotsFitWith(ship, held, e); fitMemo.set(t, v); }
      return v;
    };
    const hull = ship.masterId || 0;
    let legal = legalByHull.get(hull);
    if (!legal || legal.stype !== ship.stype) {
      legal = { stype: ship.stype, indices: [] };
      for (let i = 0; i < pool.length; i++) if (canEquipMaster(ship, pool[i])) legal.indices.push(i);
      legalByHull.set(hull, legal);
    }
    const checkSlot = typeof slotIdx === 'number' && hasSlotRestrictions(ship);
    for (const i of legal.indices) {
      const e = pool[i];
      if (e._used || (checkSlot && !slotAllows(ship, e, slotIdx)) || !pred(e) || !fits(e)) continue;
      const sc = scoreFn(e);
      if (Number.isFinite(sc) && sc > bestScore) { bestScore = sc; best = e; }
    }
    if (best) { best._used = true; roleOf.set(best, { ship, pred, scoreFn }); }
    return best;
  };
  // Wave 51 (audit20 H1): legal slot arrangement of a ship with per-slot restrictions (EA.legalizeSlots: fewest moves; an item
  // that fits nowhere goes back to the pool) and, with fill, its empty slots filled (EA.fillEmptySlots: ASW gear on anti-sub
  // maps, a radar, a torpedo, an AA gun, a plain item) -- for restricted DD / DE / CL / CT / CLT / CA hulls and for any 4-slot
  // DD / DE (the role greedy below fills 3 slots: 吹雪改三護 / 時雨改三 / 秋月改二 sortied with slot 4 empty)
  const FILL_STYPES = new Set([STYPE.DD, STYPE.DE, STYPE.CL, STYPE.CT, STYPE.CLT, STYPE.CA]);
  // Wave 89: the fifth-slot filler (Wave 88) of a hull. early = the radar she lacks and, in a plane slot of a BBV / CAV, the
  // seaplane worth most there; else every kind. Each item placed gets a role of its own kind (onFill), so the same-kind
  // reassignment pass counts the slot in.
  const fifthHull = (s) => profile.fifthSlot !== false && (s.slotCount || 0) >= 5 && EA.FIFTH_SLOT_STYPES.has(s.stype)
    && !(FILL_STYPES.has(s.stype) && hasSlotRestrictions(s)); // (a restricted cruiser has the old filler)
  const fifthFill = (s, early) => {
    if (!s.equips.some((e) => !e)) return;
    const planeHull = s.stype === STYPE.BBV || s.stype === STYPE.CAV;
    const arr = EA.fillEmptySlots(s, s.equips, (x) => x, (pred, sc) => takeBest(s, pred, sc), {
      antiSub: !!antiSubMode && EA.ASW_ROLE_STYPES.has(s.stype), antiInstall: !!antiInstallMode, exItem: s.exEquip || null, keepDoubleAttack: true,
      ...(early ? { only: 'early' } : {}),
      ...(planeHull ? { seaplane: { planes: (k) => (s.slotPlanes || [])[k] || 0, value: (k, e) => EA.seaplaneValue(s, k, e, seaCtx) } } : {}),
      onFill: (e, r) => roleOf.set(e, { ship: s, pred: r.pred, scoreFn: r.score }),
    });
    arr.forEach((t, k) => { s.equips[k] = t; });
  };
  // geminireview3 §101-1: a destroyer / escort whose filler slot waits for the AA gear (EA.keepDACtx, ctx.aaLater): asked again with the
  // rest of the fifth-slot filler, after the AACI kits and the leftover ex slots
  const ddLate = new Set();
  const ddLateAdd = (s) => { if ((s.stype === STYPE.DD || s.stype === STYPE.DE) && s.equips.some((e) => !e)) ddLate.add(s); };
  // (fifth false: the fifth-slot filler is left to the two calls of fifthFill below)
  const legalizeShip = (s, fill, fifth = true) => {
    const restricted = hasSlotRestrictions(s);
    if (restricted) {
      const r = EA.legalizeSlots(s, s.equips);
      if (r.changed) {
        r.arr.forEach((t, k) => { s.equips[k] = t; });
        for (const d of r.dropped) { d._used = false; roleOf.delete(d); }
      }
    }
    const fillIt = fill && FILL_STYPES.has(s.stype) && (restricted || ((s.stype === STYPE.DD || s.stype === STYPE.DE) && (s.slotCount || 0) >= 4));
    // Wave 88: a battleship / cruiser with five slots -- the role greedy names four, the fifth stayed empty (EA.FIFTH_SLOT_STYPES).
    // Anti-sub gear only for the hulls that get an anti-sub loadout (a battleship that may carry a sonar takes none).
    // The night double attack of a hull with two main guns is kept (no torpedo / gun as the filler). profile.fifthSlot: false
    // = as before (also whenever gear is required, profile.requireEquip).
    // Wave 89: not right after the role greedy any more -- the AACI kit step and the leftover ex slots come first, so that the
    // filler takes none of the AA gear they want and a kit may use the empty slot: the radar she lacks / a plane slot's
    // seaplane after the kits (before the LoS top-up, which then counts them), the rest after the ex slots' second phase
    // (before the same-kind pass); the final call here fills what is still empty.
    const fillFifth = fill && fifth && !fillIt && fifthHull(s);
    if (fillIt && s.equips.some((e) => !e)) {
      // (Wave 106, geminireview3 §89-2: a restricted cruiser with two main guns keeps its night double attack -- 夕張改二特 took a
      // torpedo into her third slot, 主主雷 instead of the double attack; EA.fillEmptySlots keepDoubleAttack, as the fifth slot)
      const arr = EA.fillEmptySlots(s, s.equips, (x) => x, (pred, sc) => takeBest(s, pred, sc), { antiSub: !!antiSubMode, antiInstall: !!antiInstallMode, exItem: s.exEquip || null,
        ...EA.keepDACtx(s, profile.ddFillKeepDA !== false), aaLater: !fifth }); // (§101-1: destroyers too)
      arr.forEach((t, k) => { s.equips[k] = t; });
      if (!fifth && profile.ddFillKeepDA !== false) ddLateAdd(s);
    } else if (fillFifth) fifthFill(s, false);
  };

  const result = baseShips.map((s) => ({
    ...s,
    equips: new Array(s.slotCount).fill(null),
  }));

  // Wave 35: joint main + ex-slot allocation (default). The port's ex item is no longer locked: every opened ex slot is
  // chosen below (after the map traits) from the free pool; profile.keepExSlot restores the pre-Wave-35 lock (bit-identical).
  const jointEx = !profile.keepExSlot;
  const portExOf = new Map(); // ship -> the port's ex item (joint mode: tie-break / exEquipAdded)
  if (jointEx) {
    for (const s of result) {
      const ex = s.exEquip;
      if (ex && ex.id) portExOf.set(s, ex);
      // an item the warehouse does not track (synthetic test ships) stays as it is, like materializeCandidate
      if (ex && ex.id && !pool.some((e) => e.id === ex.id)) continue;
      s.exEquip = null;
    }
  }
  // Reserve any pre-existing port exEquip from the warehouse pool so main slots can NEVER duplicate it (P1-9)!
  for (const s of result) {
    if (jointEx) break;
    if (!s.exEquip || !s.exEquip.id) continue;
    const ex = s.exEquip;
    let idx = pool.findIndex((e) => !e._used && e.id === ex.id && (e.lv || 0) === (ex.lv || 0) && (e.alv || 0) === (ex.alv || 0));
    if (idx < 0) idx = pool.findIndex((e) => !e._used && e.id === ex.id && (e.lv || 0) === (ex.lv || 0));
    if (idx < 0) idx = pool.findIndex((e) => !e._used && e.id === ex.id);
    if (idx >= 0) {
      pool[idx]._used = true;
      s.exEquip = pool[idx];
    } else if (pool.some((e) => e.id === ex.id)) {
      // Another ship in this fleet already claimed the only warehouse copy -> strip duplicate exEquip
      s.exEquip = null;
    }
  }

  const traits = detectMapCombatTraits(mapDef);
  const isPureASWMap = traits.isPureASWMap;
  // Wave 56 (geminireview §38): profile.antiSub 'none' = no anti-sub loadout even on a sub-boss map (the default there is 'hybrid');
  // 'light' = the surface loadout, except that a DD / DE / CL / CT that reaches opening ASW with one sonar (+ one DC projector on
  // a 4-slot hull) carries 2 main guns + that sonar (lightOaswKit below; e.g. Johnston: 2 guns + sonar, OASW and the night DA)
  const antiSubReq = profile.antiSub || (isPureASWMap ? 'full' : (traits.bossHasSubs ? 'hybrid' : null));
  const lightOasw = antiSubReq === 'light';
  const antiSubMode = antiSubReq === 'none' || lightOasw ? null : antiSubReq;
  const antiInstallMode = profile.antiInstall != null ? !!profile.antiInstall : traits.bossHasInstallation;
  const cvAntiInstall = profile.cvAntiInstall != null ? !!profile.cvAntiInstall : (traits.bossHasInstallation && antiInstallMode);
  // §92 C (geminireview3 §92-6): the engine's anti-installation picker (antiInstall.js) -- profile.antiInstallPicker 'engine' |
  // 'legacy' | absent = 'auto' (the engine picker when the warehouse holds an anti-installation item beyond the four basic kinds,
  // AI.pickerMode: never on the benchmark ports, whose loadouts below stay the legacy ones bit for bit). In engine mode a ship's
  // anti-installation slots are filled jointly with the multiset of the best engine value against the map's installations
  // (takeAiSlots; the slot counts stay the branch's: guns first, then the anti-installation slots; a slot whose best item adds
  // nothing gets the branch's other role), the picks get no role (the same-kind pass keeps them), the fleet pass after the role
  // greedy re-distributes them between the ships (AI.fleetAntiInstallAssign), profile.antiInstallFull = destroyers without a main
  // gun, and a submarine's amphibious tank is chosen by the same value.
  const aiTargets = antiInstallMode && AI.pickerMode(warehouse, profile) === 'engine'
    ? AI.installTargets(mapDef, { hqLevel, gaugePhase: profile.gaugePhase || 'all', gaugeLeft: profile.gaugeLeft != null ? profile.gaugeLeft : null }) : null;
  const aiEngine = !!(aiTargets && aiTargets.list.length);
  const aiForm = profile.bossFormation || profile.formation || 1;
  const aiSlotsOf = new Map(); // ship -> her slots holding an engine pick
  // fills the empty ones of `slots` (main-slot indices) of ship s from the free pool; returns the slots left empty
  const takeAiSlots = (s, slots) => {
    const open = slots.filter((k) => k < s.slotCount && !s.equips[k]);
    if (!open.length) return [];
    const cands = pool.filter((e) => !e._used && AI.isAiItem(e) && canEquip(s, e));
    const r = AI.pickAntiInstallCombo(s, s.equips, open, cands, aiTargets, { exItem: s.exEquip || null, form: aiForm });
    const left = [];
    open.forEach((k, j) => {
      const e = r ? r.picks[j] : null;
      if (e) { e._used = true; s.equips[k] = e; } else left.push(k);
    });
    const held = open.filter((k) => s.equips[k]);
    if (held.length) aiSlotsOf.set(s, [...(aiSlotsOf.get(s) || []), ...held]);
    return left;
  };
  // Wave 84: profile.airLevel = the air state the carriers' fighters aim at below air superiority -- 'parity' (above 2/3 of the
  // route's peak enemy air power), 'denial' (above 1/3) or 'none' (no fighter at all); the same 1.15 margin as the AS target.
  // Absent (and with aimASPlus / airScale / an explicit airTarget, which keep their meaning): the AS / AS+ target as before. The
  // air state is a step function of the air power, and the only targets were AS, AS x 0.72 and AS+: a fleet that cannot reach AS
  // filled every carrier slot but the largest with fighters (live 7-5-3: a 龍驤改 fleet scored 6.7% boss S in Stage 1 and was
  // cut; with no fighter and three dive bombers it reaches 47%).
  const airLevel = profile.airTarget == null && !profile.aimASPlus && profile.airScale == null && AIR_LEVELS.includes(profile.airLevel) ? profile.airLevel : null;
  const rawAirTarget = profile.airTarget != null
    ? profile.airTarget
    : airLevel
      ? airLevelTarget(airLevel, routeMaxEnemyAirPower(baseShips, mapDef, hqLevel, profile.gaugePhase || 'all', !!profile.assumeHqSub, profile.routeChoices, profile.lbasFpScale || null, profile.gaugeLeft != null ? profile.gaugeLeft : null))
      : estimateRouteAirTarget(baseShips, mapDef, hqLevel, !!profile.aimASPlus, profile.gaugePhase || 'all', !!profile.assumeHqSub, profile.routeChoices, profile.lbasFpScale || null, profile.gaugeLeft != null ? profile.gaugeLeft : null);
  const airTarget = (profile.airScale != null && profile.airTarget == null)
    ? Math.ceil(rawAirTarget * profile.airScale)
    : rawAirTarget;
  const noFighters = airLevel === 'none';
  const protectSmallSlots = profile.protectSmallSlots !== false; // avoid putting bombers in <=5-plane slots
  // Wave 42: seaplane value context (EA.seaplaneValue): the route needs air power (air target > 0), the map's submarines
  //    (submarines anywhere / in mixed fleets) and the fleet's carriers (contact weight of recon planes, EA.fleetSeaCtx)
  const seaMap = EA.mapSeaCtx(mapDef, ENEMIES);
  const seaCtx = EA.fleetSeaCtx({ ...seaMap, air: airTarget > 0 }, baseShips,
    seaMap.subs && baseShips.some((s) => EA.SPB_ASW_STYPES.has(s.stype)) ? routeSubShares(baseShips, mapDef, hqLevel, profile.routeChoices, profile.gaugePhase || 'all', profile.gaugeLeft != null ? profile.gaugeLeft : null) : { mixed: 0, pure: 0 });
  // (recon contact: the trigger sum already provided by the other ships' current recon planes, read when a score is computed)
  seaCtx.contactCoverOf = EA.contactCoverFn(() => result.map((x) => ({ ship: x, equips: x.equips })));
  if (profile.legacySubLoss) seaCtx.legacySubLoss = true; // (Wave 91: the linear charge for sub + surface battles, EA.seaplaneValue)
  if (profile.objective != null) seaCtx.objective = profile.objective; // (Wave 92: the boss-battle charge is for the boss S objectives only)
  // Wave 90: on a route with many sub + surface battles (EA.FORCED_ASW_MIXED) a five-slot BBV / CAV that flies no anti-sub
  // bomber is not given a first one -- neither by the fifth-slot filler nor by the same-kind pass after it (EA.seaplaneValue
  // reads this when it scores a bomber; the hull's loadout of the moment).
  if ((seaCtx.subMixed != null ? seaCtx.subMixed : (seaCtx.subsMixed ? 1 : 0)) >= EA.FORCED_ASW_MIXED) {
    // (Wave 91: aviation battleships only -- a cruiser loses little: 最上改 in the 7-4 fleet, 瑞雲 against a recon plane, is boss
    // S -0.65pp at a share of 0.60 and level at 0.41, and no cruiser has five slots)
    seaCtx.noFirstAswSpb = (ship) => ship.stype === STYPE.BBV && fifthHull(ship)
      && !(ship.equips || []).some((e, k) => e && e.type2 === ETYPE.SEAPLANE_BOMBER && (e.asw || 0) > 0 && ((ship.slotPlanes || [])[k] || 0) > 0);
  }

  // Wave 35: joint ex slots, two phases (review 7):
  //  phase 1 (before the main greedy) = kinds the main roles never use (AA gun, lookout, bulges, AAFD; a damecon only as the
  //    ship's own kept port damecon with allowDamcon, EA.pickExItem): the main greedy
  //    sees them, so one-per-fleet night aux already in an ex slot (lookout) is not placed in a main slot again (fleetHas counts
  //    exEquip) -> a main slot is freed for a gun / radar / torpedo. Ship order = fleet order, ships keeping their own port
  //    item first, then the night-aux lookout holder (Wave 34 choice: highest-luck DD/DE, then CL/CLT/CT), so the best lookout
  //    goes to the holder.
  //  phase 2 (after the main greedy, before the same-kind pass) = every opened ex slot still empty, from the leftovers, any
  //    kind (sonar / DC / gun / radar ...: the main ASW / gun roles had the first pick, e.g. OASW sonars are never taken by a
  //    front ship's ex slot).
  // Priority = EA.exSlotScore; the port's own item gets +EX_PORT_KEEP, another fleet ship's port item -EX_PORT_KEEP (no churn);
  // a ship with a port item keeps its kind (cross-kind changes: Monte Carlo judged Stage 3 ex moves).
  // Wave 45 (geminireview §31): + enemy aircraft / submarines on this fleet's route (exRouteCtx): the AA terms of the ex score and
  // the keep-kind rule follow them (EA.exSlotScore / EA.exItemInert)
  const exCtx = { allowDamcon: !!profile.allowDamcon, antiSub: !!antiSubMode, nightAux: !!profile.nightAux && !antiSubMode,
    ...(profile.legacyTorpSqd ? { legacyTorpSqd: true } : {}), // (§92-7: the old ex score of 412 on every hull, EA.exSlotScore)
    ...(profile.legacyLookoutDup ? { legacyLookoutDup: true } : {}), // (geminireview3 §96-1: constraints.exLookoutDup false)
    ...exRouteCtx(baseShips, mapDef, hqLevel, profile.routeChoices, profile.gaugePhase || 'all', profile.gaugeLeft != null ? profile.gaugeLeft : null) };
  let lookoutHolder = null;
  const exCtxOf = () => exCtx; // (every DD / CL / CLT / CT gets the night-aux lookout bonus; the holder picks first)
  const EX_FIRST_TYPES = new Set([ETYPE.AA_GUN, ETYPE.LOOKOUT, ETYPE.BULGE_M, ETYPE.BULGE_L, ETYPE.AAFD, ETYPE.DAMCON]);
  const exRoles = new Map(); // ship -> ex-slot role { pred, scoreFn } for the same-kind pass
  const portObjOf = new Map(); // ship -> the pool object of its own port ex item (resolved once, like the old reservation)
  const otherPortKeysOf = (s) => new Set([...portObjOf.entries()].filter(([sh]) => sh !== s).map(([, o]) => o));
  const pickEx = (s, typeOk) => {
    const portEx = portExOf.get(s);
    const portKey = portObjOf.get(s) || null;
    const cands = [];
    for (const e of pool) if (!e._used && typeOk(e)) cands.push({ item: e, key: e });
    // (geminireview3 §96-1: + her main-slot items -- in phase 2 a lookout they already give scores as stats only)
    const pick = EA.pickExItem(s, cands, { ...exCtxOf(s), mainItems: s.equips || [] }, portKey && !portKey._used ? portKey : null, portEx && portEx.type2 ? portEx.type2 : null, otherPortKeysOf(s));
    if (!pick) return;
    pick.item._used = true;
    s.exEquip = pick.item;
    const t2 = pick.item.type2;
    const others = otherPortKeysOf(s);
    const ctxS = exCtxOf(s);
    exRoles.set(s, {
      pred: (e) => e.type2 === t2 && EA.exItemAllowed(s, e, exCtx),
      scoreFn: (e) => EA.exPickScore(s, e, ctxS, e, portKey, others),
    });
  };
  // §92 A2 (geminireview3 §92-4): profile.touchGear (with profile.touch, the planned touch kind of touchProfilesFor; the ships in
  // its order) -- the gear the engine's touch reads, judged by the engine's own static value (touchGearGain: SA.touchValueOf with
  // the item minus without; no item tables): (1) the touch participants with an opened ex slot pick their ex item first, the
  // free ex-capable item of the largest gain (大和改二 the 15m二重改, then 武蔵改二 the 15m二重); (2) after the role greedy each
  // participant (touch order) takes up to two radars of the largest gain into an empty slot, a fifth slot, a radar slot, else
  // the seaplane slot's recon (a 4-slot battleship gives up its recon plane; never a main gun or the AP shell -- D3), and a
  // Kongou-class shooter a main gun of more touch value (the 35.6cm factor). Items placed so have no role (the same-kind pass
  // keeps them). No-op when the order does not allow profile.touch; absent / false = the loadout before §92.
  const touchKind = profile.touchGear === true && profile.touch ? profile.touch : null;
  const touchSetup = touchKind ? staticTouchSetups(result).find((st) => st.kind === touchKind) || null : null;
  const touchParts = touchSetup ? touchSetup.participants : [];
  const touchHeld = new Set(); // (the items the touch refit placed: the night recon step leaves them)
  // (touchBestG: the free item of pred with the largest gain in slot k ('ex') of result[p] -- { e (or null), g, base })
  const touchBestG = (p, k, pred, tieScore) => {
    const base = touchGearValue(result, touchKind);
    const memo = new Map();
    let best = null, bg = 0, bt = -Infinity;
    for (const e of pool) {
      if (e._used || !pred(e)) continue;
      let g = memo.get(e.id);
      if (g === undefined) { g = touchGearGain(result, p, k, e, touchKind, base); memo.set(e.id, g); }
      if (!(g > 1e-9)) continue;
      const t = tieScore(e);
      if (g > bg + 1e-12 || (Math.abs(g - bg) <= 1e-12 && t > bt)) { best = e; bg = g; bt = t; }
    }
    return { e: best, g: bg, base };
  };
  const touchBest = (p, k, pred, tieScore) => touchBestG(p, k, pred, tieScore).e; // (the free item, or null)
  // §95-1 (geminireview3 §95-1; profile.touchGearTake: false = none): the scarce touch radar (SG後期 456, 15m二重 460 / 142, 32号)
  // a teammate's role took before the refit came -- 吹雪's SG後期 left Colorado the 15m二重, 筑摩's only 32号 left 金剛丙 at 46% --
  // may be taken back: a radar in another ship's main slot moves to slot k of result[p] and that slot takes the best free item
  // of the item's role (her role's predicate / score), else of its kind (any radar, by EA.genericKindScore); the item result[p]
  // gives up counts as free. Taken only when the fleet's touch value (touchGearValue: the take and the back-fill together, so a
  // shooter's own loss counts) beats gFree, the best free item's gain, strictly. Radars only: guns / AP shells stay (the
  // teammate's day attack). null or { e, q, j, back, g }.
  const touchTakeOn = !!touchKind && profile.touchGearTake !== false;
  const touchBackfill = (t, j, e, old) => {
    const role = roleOf.get(e);
    const pick = (ok, sc) => {
      let b = null, bs = -Infinity;
      for (const x of pool) {
        if ((x._used && x !== old) || x === e || !canEquip(t, x, j) || !ok(x)) continue;
        const v = sc(x);
        if (Number.isFinite(v) && v > bs) { bs = v; b = x; }
      }
      return b;
    };
    return (role && role.ship === t ? pick(role.pred, role.scoreFn) : null) || pick((x) => TOUCH_RADAR_T2.has(x.type2), (x) => EA.genericKindScore(t, x));
  };
  const touchTake = (p, k, pred, gFree, base) => {
    const s = result[p];
    const old = s.equips[k] || null;
    let best = null;
    for (let q = 0; q < result.length; q++) {
      if (q === p) continue;
      const t = result[q];
      for (let j = 0; j < (t.equips || []).length; j++) {
        const e = t.equips[j];
        if (!e || !TOUCH_RADAR_T2.has(e.type2) || !pred(e)) continue;
        const back = touchBackfill(t, j, e, old);
        if (!back) continue;
        const order = result.slice();
        order[p] = { ...s, equips: s.equips.map((x, i) => (i === k ? e : x)) };
        order[q] = { ...t, equips: t.equips.map((x, i) => (i === j ? back : x)) };
        const g = touchGearValue(order, touchKind) - base;
        if (g > (best ? best.g : gFree) + 1e-9) best = { e, q, j, back, g };
      }
    }
    return best;
  };
  const exShips = jointEx ? result.filter((s) => !s.exEquip && EA.exSlotOpened({ ...s, exEquip: portExOf.get(s) || null })) : [];
  if (exShips.length) {
    for (const s of exShips) {
      const portEx = portExOf.get(s);
      if (!portEx) continue;
      const taken = new Set(portObjOf.values());
      const o = pool.find((e) => !e._used && !taken.has(e) && EA.samePortItem({ exEquip: portEx }, e));
      if (o) portObjOf.set(s, o);
    }
    for (const p of touchParts) { // §92 A2 (1): the touch participants' ex items first (no role: the same-kind pass keeps them)
      const s = result[p];
      if (!exShips.includes(s) || s.exEquip) continue;
      const e = touchBest(p, 'ex', (x) => EA.exItemAllowed(s, x, exCtx), (x) => EA.exSlotScore(s, x, exCtx));
      if (e) { e._used = true; s.exEquip = e; touchHeld.add(e); }
    }
    // night-aux lookout holder = the Wave 34 holder choice (DD/DE by luck, then CL/CLT/CT, fleet order); a ship whose own port
    // ex item is a lookout already holds one. The holder picks first, so the (best) lookout goes to it; further lookouts may
    // still fill other ships' ex slots (a lookout there costs no main slot and adds LoS / night bonuses).
    if (exCtx.nightAux && !exShips.some((s) => portExOf.get(s) && portExOf.get(s).type2 === ETYPE.LOOKOUT)) {
      const holderRank = (s) => ((s.stype === STYPE.DD || s.stype === STYPE.DE) ? 0 : [STYPE.CL, STYPE.CLT, STYPE.CT].includes(s.stype) ? 1 : 2);
      const cand = exShips.map((s, i) => ({ s, i })).filter((x) => holderRank(x.s) < 2 && !portExOf.get(x.s))
        .sort((a, b) => holderRank(a.s) - holderRank(b.s) || (b.s.luck || 0) - (a.s.luck || 0) || a.i - b.i);
      lookoutHolder = cand.length ? cand[0].s : null;
    }
    // §92-7 (geminireview3): a free 水雷戦隊 熟練見張員 (412) goes to a DD / CL / CLT ex slot first, outside the night-aux profile
    // too -- the only hulls the engine pays it on (combat.js calcNightLookoutBonus +8 on DD / CL / CLT; the destroyer cut-ins
    // 魚魚水 / 魚水桶, rollDDNightSpecialCI) --: a destroyer first, then a light / torpedo cruiser, by luck, then fleet order. Before,
    // the first opened ex slot in fleet order took it (a battleship #1 on 5-3 / 6-5). Only with a free 412 in the pool (no holder
    // otherwise: the ex picks stay as they were); profile.legacyTorpSqd (constraints.torpSqdLookoutFit: false) = none.
    if (!lookoutHolder && !antiSubMode && !profile.legacyTorpSqd) {
      const sq = pool.find((e) => !e._used && e.id === TORP_SQD_LOOKOUT_ID);
      if (sq) {
        const sqRank = (s) => (s.stype === STYPE.DD ? 0 : (s.stype === STYPE.CL || s.stype === STYPE.CLT) ? 1 : 2);
        const cand = exShips.map((s, i) => ({ s, i })).filter((x) => sqRank(x.s) < 2 && !portExOf.get(x.s) && EA.exItemAllowed(x.s, sq, exCtx))
          .sort((a, b) => sqRank(a.s) - sqRank(b.s) || (b.s.luck || 0) - (a.s.luck || 0) || a.i - b.i);
        lookoutHolder = cand.length ? cand[0].s : null;
      }
    }
    // ships keeping their own port item first, then the lookout holder, then fleet order
    const rankOf = (s) => (portExOf.get(s) ? 0 : s === lookoutHolder ? 1 : 2);
    const order = exShips.map((s, i) => ({ s, i })).sort((a, b) => rankOf(a.s) - rankOf(b.s) || a.i - b.i).map((x) => x.s);
    for (const s of order) {
      if (s.exEquip) continue; // (§92 A2: a touch participant's ex item, taken above)
      const portEx = portExOf.get(s);
      if (portEx && !EX_FIRST_TYPES.has(portEx.type2) && !(EA.isDamconItem(portEx))) continue; // (main-role kind: phase 2)
      pickEx(s, (e) => EX_FIRST_TYPES.has(e.type2));
    }
  }
  const exPhase2 = () => {
    for (const s of exShips) if (!s.exEquip) pickEx(s, () => true);
  };

  // 1. AV (Seaplane Tenders): 2 SPB + Midget Sub (or Recon)
  for (const s of result) {
    if (s.stype !== STYPE.AV) continue;
    for (let i = 0; i < s.slotCount; i++) {
      if (i === s.slotCount - 1 && !profile.avNoSub) {
        const sub = takeBest(s, (e) => e.type2 === ETYPE.MIDGET_SUB, (e) => e.torp);
        if (sub) { s.equips[i] = sub; continue; }
      }
      const spb = takeBest(s, (e) => e.type2 === ETYPE.SEAPLANE_BOMBER, (e) => e.bomb * 2 + e.aa * 3 + e.alv * 5);
      if (spb) { s.equips[i] = spb; continue; }
      const recon = takeBest(s, (e) => e.type2 === ETYPE.SEAPLANE_RECON, (e) => e.los * 4 + e.acc * 2 + e.alv);
      if (recon) s.equips[i] = recon;
    }
  }

  // 2. Carriers: allocate Fighters to reach airTarget
  // If map has a LoS requirement, reserve <=5-plane slots for Large Radars (21号电探) first and put fighters in 9~20-plane slots!
  const carrierSlots = [];
  for (const s of result) {
    if (s.stype !== STYPE.CV && s.stype !== STYPE.CVL && s.stype !== STYPE.CVB) continue;
    for (let i = 0; i < s.slotCount; i++) {
      carrierSlots.push({ ship: s, slotIdx: i, cap: s.slotPlanes[i] || 0 });
    }
  }
  // Wave 52: profile.losGoalNodes = target nodes of a reach objective (LoS target of the path to them; absent = boss route)
  const losGoal = Array.isArray(profile.losGoalNodes) && profile.losGoalNodes.length ? profile.losGoalNodes : null;
  const needsLoS = fleetNeedsLoSCheck(baseShips, mapDef, hqLevel, profile.routeChoices, losGoal);
  // LoS target (map-wide losReq, or per fleet route with mapDef.losTarget === 'route' / a reach objective's goal nodes)
  const losTarget = needsLoS ? routeLoSTarget(baseShips, mapDef, hqLevel, profile.routeChoices, losGoal) : mapDef.losReq;
  // geminireview §26 RC1 (2026-11-30): with a LoS gate the old flow pre-filled carrier tiny slots with Saiun / radar in Step 2
  // and topped LoS up on carriers first (Step 4 A0-A2), so carriers carried surplus radars instead of attack planes (2-5:
  // two carrier radars at Cn1 38.6 vs target 35.2, -8.5pp boss kill). Default now: surface ships first, carriers last, then
  // reclaim surplus carrier radars. profile.losCarrierFirst keeps the old order as a separate macro candidate (fleets whose
  // CL/CA 2nd gun is worth more than a small carrier slot).
  const legacyLoS = !!profile.losCarrierFirst;
  const newLoS = needsLoS && !legacyLoS;
  // Wave 80 (geminireview2 §66): the RC1 change above left this at needsLoS, so on every LoS-gated map the fighters skip
  // 龍驤改's [5, 5] slots for 赤城's big ones although the default LoS order puts no radar there. profile.tinyReserve: false = held
  // back only on the legacy carrier-first order. Opt-in (global: constraints.stage2TinyReserve: false): it changes the Stage 2
  // starts of every LoS-gated carrier fleet, and in the Wave 80 benchmark the changed search paths gave as many losses as gains;
  // the final polish's whole-fleet carrier re-solve moves the fighters into the small slots where that wins.
  const reserveTinyForRadar = needsLoS && (legacyLoS || profile.tinyReserve !== false);
  // geminireview3 §102-3 (profile.nightCvFirst, default; false = the old order): night planes are day planes everywhere but on a carrier that
  // attacks at night -- an intrinsic night carrier, or one with NOAP (the night-carrier profile: as many as there are free NOAP, in fleet
  // order). Their day stats are good, so the carrier with the largest slot took them first (加賀改二's 44 planes: TBM-3W+3S, Saratoga Mk.II
  // beside her 流星改; 5-2: S 13.4 against 17.3 the other way round). nightHomes = the fleet's carriers that can use them; while there is one,
  // no carrier picks a night plane by its day stats (nightHold) before step 3c has handed them out. Empty (all as before) without a free
  // night plane or without such a carrier. (On an anti-sub loadout a light carrier's planes are chosen by ASW: she is no home there.)
  const nightFirst = profile.nightCvFirst !== false;
  const nightHomes = [];
  const nightHold = new Set();
  if (nightFirst && !isPureASWMap && pool.some((e) => !e._used && isNightPlaneEq(e))) {
    let noapLeft = profile.nightCarrier ? pool.filter((e) => !e._used && isNoapEq(e)).length : 0;
    for (const s of result) {
      if (!isNightCarrierHull(s) || (antiSubMode && s.stype === STYPE.CVL && !profile.nightCarrier)) continue;
      if (INTRINSIC_NIGHT_CARRIER_IDS.has(s.masterId || 0)) nightHomes.push(s);
      else if (noapLeft > 0 && pool.some((e) => !e._used && isNoapEq(e) && canEquip(s, e))) { nightHomes.push(s); noapLeft--; }
    }
    if (nightHomes.length) for (const e of pool) if (isNightPlaneEq(e)) nightHold.add(e);
  }
  // (the role keeps the wrapped predicate: once nightHold is empty the same-kind pass may give a leftover night plane to any carrier)
  const takePlane = (s, pred, scoreFn) => takeBest(s, nightHold.size ? (e) => !nightHold.has(e) && pred(e) : pred, scoreFn);
  const fighterOrder = carrierSlots.slice().sort((a, b) => {
    if (reserveTinyForRadar) {
      const aTiny = a.cap <= 5 ? 1 : 0;
      const bTiny = b.cap <= 5 ? 1 : 0;
      if (aTiny !== bTiny) return aTiny - bTiny; // non-tiny (9,10,20) before tiny (5)
    }
    return a.cap - b.cap;
  });
  const calcCurrentAP = () => {
    let ap = 0;
    for (const s of result) {
      for (let i = 0; i < s.equips.length; i++) {
        if (s.equips[i]) ap += calcSlotAirPower(s.equips[i], s.slotPlanes[i] || 0, false);
      }
    }
    return ap;
  };

  // Wave 49 (geminireview §34): planes of one kind (EA.stage3SlotClass: fighters, torpedo / dive bombers, night planes apart) are
  // re-permuted over the slots that hold them so the best plane sits in the biggest slot (EA.planePermutation: fighters by the
  // engine's slot air power, bombers by stat x sqrt(planes)); the greedy fills fighter slots smallest first with the best fighter
  // first, i.e. exactly inverted (7-2-2: 紫電改二 in the 10 / 12 slots, 九六式 in a 24 slot, air power 290 instead of 305). Only held
  // items move (per-slot kind and per-ship counts unchanged); a bomber permutation that would drop the air power below the
  // target is undone. Called after every fighter placement (so the air-target check reads the real air power) and at the end.
  // (traced = the final call: its changes join profile._reassignTrace -- kind, slots from / to, scores = EA.planeSlotValue)
  // Review fixes: seaplanes excluded (Wave 42 value), ASW planes stay on their ship on anti-sub fleets, no air-power drop for
  // non-fighter kinds -- see permuteFleetPlanes
  const permutePlanes = (traced = false) => (
    permuteFleetPlanes(result, { subs: !!(antiSubMode || seaMap.subs), ...(nightFirst ? {} : { nightCv: false }), roleOf, trace: traced && Array.isArray(profile._reassignTrace) ? profile._reassignTrace : null }));

  // (again: the second fill of geminireview3 §102-3, around the night planes)
  const fillCarrierPlanes = (again = false) => {
    if (airTarget > 0) {
      for (const cs of fighterOrder) {
        if (calcCurrentAP() >= airTarget) break;
        if (again && cs.ship.equips[cs.slotIdx]) continue; // (the night planes stay)
        // Leave at least the largest slot on each carrier for a bomber so she can shell
        const maxCap = Math.max(...cs.ship.slotPlanes);
        const emptyCount = cs.ship.equips.filter((x) => !x).length;
        if (emptyCount <= 1 && cs.cap === maxCap) continue;
        const f = takePlane(cs.ship, (e) => e.type2 === ETYPE.FIGHTER, (e) => e.aa * 10 + e.alv * 6 + e.lv * 2);
        if (f) { cs.ship.equips[cs.slotIdx] = f; permutePlanes(); } // (Wave 49: the next AP check sees the best slot order)
      }
    }

    // Fill remaining carrier slots: bombers in slots > 5 (or largest slot); small <=5 slots get radar / extra fighter / secondary gun if protectSmallSlots
    const bomberOrder = carrierSlots.filter((cs) => !cs.ship.equips[cs.slotIdx]).sort((a, b) => b.cap - a.cap);
    for (const cs of bomberOrder) {
      const s = cs.ship;
      const isTiny = cs.cap <= 5;
      const hasBomberAlready = s.equips.some((e) => e && (e.type2 === ETYPE.DIVE_BOMBER || e.type2 === ETYPE.TORP_BOMBER));

      if (antiSubMode && s.stype === STYPE.CVL) {
        const hybPred = (e) => ((e.type2 === ETYPE.TORP_BOMBER || e.type2 === ETYPE.DIVE_BOMBER) && (e.asw || 0) >= 7) || e.type2 === ETYPE.ASW_PATROL || e.type2 === ETYPE.AUTOGYRO;
        const hybScore = (e) => (e.type2 === ETYPE.TORP_BOMBER ? 80 : 0) + (e.asw || 0) * 10 + (e.torp || 0) * 4 + (e.alv || 0) * 2;
        const fullPred = (e) => e.type2 === ETYPE.ASW_PATROL || e.type2 === ETYPE.AUTOGYRO || ((e.type2 === ETYPE.TORP_BOMBER || e.type2 === ETYPE.DIVE_BOMBER) && e.asw > 0);
        const fullScore = (e) => e.asw * 10 + e.alv * 2;
        const pred = antiSubMode === 'hybrid' ? hybPred : fullPred;
        const score = antiSubMode === 'hybrid' ? hybScore : fullScore;
        // Wave 42 (review): a CVL attacks submarines only with an active torpedo / dive bomber with ASW (combat.js hasCvlAswPlanes,
        // wikiwiki 対潜攻撃 軽空母行); rotorcraft / ASW patrol aircraft alone never satisfy it. So while the CVL holds no such
        // bomber, this slot (the largest still open) takes one when available; rotorcraft / patrol planes only fill the rest.
        // (review: the guarantee goes to the largest open slot -- bomberOrder visits slots largest first -- which is also where the
        //  attack plane does most: ASW damage and air power scale with the slot; kept as is)
        const isAtkAsw = (e) => !!e && (e.type2 === ETYPE.TORP_BOMBER || e.type2 === ETYPE.DIVE_BOMBER) && (e.asw || 0) > 0;
        // (§102-3: a night plane with ASW, TBM-3W+3S 13, only when no other plane qualifies)
        const aswP = (!s.equips.some(isAtkAsw) && (takePlane(s, (e) => pred(e) && isAtkAsw(e), score) || (nightHold.size ? takeBest(s, (e) => pred(e) && isAtkAsw(e), score) : null))) || takePlane(s, pred, score);
        if (aswP) { s.equips[cs.slotIdx] = aswP; continue; }
      }

      const hasRadar = s.equips.some(isRadarEq);
      const hasTB = s.equips.some((e) => e && e.type2 === ETYPE.TORP_BOMBER);
      const hasDB = s.equips.some((e) => e && e.type2 === ETYPE.DIVE_BOMBER);

      if (isTiny && protectSmallSlots && hasBomberAlready) {
        // Prefer Saiun (max 1 per fleet) in a non-zero tiny slot when available
        const fleetHasSaiun = result.some((sh) => sh.equips.some(isSaiunEq));
        if (!fleetHasSaiun && cs.cap > 0 && ((needsLoS && legacyLoS) || profile.preferSaiun)) {
          const saiun = takeBest(s, isSaiunEq, (e) => (e.los || 0) * 10);
          if (saiun) { s.equips[cs.slotIdx] = saiun; continue; }
        }
        // At most ONE radar per carrier in Step 2 (prevents e.g. Ryuujou Kai [9,24,5,5] getting double Type 21 Radar!)
        if (!hasRadar && ((needsLoS && legacyLoS) || profile.preferRadarOnTiny)) {
          const rad = takeBest(s, isRadarEq, (e) => e.los * 10 + e.acc * 5);
          if (rad) { s.equips[cs.slotIdx] = rad; continue; }
        }
        // Prefer completing DB+TB pair for CVCI (FBA/BA) instead of wasting a 2nd tiny slot on extra fighter/radar
        const needsCvciPartner = !cvAntiInstall && ((hasTB && !hasDB) || (hasDB && !hasTB));
        if (!needsCvciPartner) {
          // A tiny slot only takes an extra fighter / radar while the air target is unmet (audit 2026-11-30: with the target
          // already met an attack plane there is worth more, e.g. 2-4 / 3-4 Ryuujou 2nd 5-slot fighter -> torpedo bomber +2pp S;
          // 2-5 carrier radars -> attack planes +8pp). Bombers placed in the larger slots are already counted here.
          // no air target: still one fighter per carrier (FBA cut-in needs it; review P3-1)
          const airMet = noFighters || (airTarget <= 0 ? s.equips.some((e) => e && e.type2 === ETYPE.FIGHTER) : calcCurrentAP() >= airTarget); // (Wave 84: 'none' = no FBA fighter either)
          const extraF = (airMet && !profile.legacyTinySlots) ? null
            : takePlane(s, (e) => e.type2 === ETYPE.FIGHTER, (e) => e.aa * 10 + e.alv * 6 + e.lv * 2); // Wave 34 review: same formula as the air-target fighters
          if (extraF) { s.equips[cs.slotIdx] = extraF; continue; }
          if (!hasRadar && !newLoS && (!airMet || profile.legacyTinySlots)) {
            const rad2 = takeBest(s, isRadarEq, (e) => e.los * 10 + e.acc * 5);
            if (rad2) { s.equips[cs.slotIdx] = rad2; continue; }
          }
        }
      }

      // Prefer mix of DB and TB for CVCI (FBA/BBA/BA); on cvAntiInstall, ONLY allow anti-installation DBs or TBs!
      const dbAllowed = (e) => e.type2 === ETYPE.DIVE_BOMBER && (!cvAntiInstall || ANTI_INSTALL_DB_IDS.has(e.id));
      let plane = null;
      if (cvAntiInstall) {
        if (!hasDB) {
          plane = takePlane(s, dbAllowed, (e) => e.bomb * 12 + e.alv * 8 + e.aa * 4 + calcEquipFitScoreBonus(s, e));
        }
        if (!plane) {
          plane = takePlane(s, (e) => e.type2 === ETYPE.TORP_BOMBER || dbAllowed(e), (e) => (dbAllowed(e) ? 60 + e.bomb * 10 : e.torp * 10) + e.alv * 8 + e.aa * 4 + calcEquipFitScoreBonus(s, e));
        }
      } else {
        if (!hasTB) {
          plane = takePlane(s, (e) => e.type2 === ETYPE.TORP_BOMBER, (e) => e.torp * 10 + e.alv * 8 + e.aa * 4 + e.los * 2 + calcEquipFitScoreBonus(s, e));
        }
        if (!plane && !hasDB) {
          plane = takePlane(s, dbAllowed, (e) => e.bomb * 10 + e.alv * 8 + e.aa * 4 + e.los * 2 + calcEquipFitScoreBonus(s, e));
        }
        if (!plane) {
          plane = takePlane(s, (e) => e.type2 === ETYPE.TORP_BOMBER || dbAllowed(e), (e) => Math.max(e.torp, e.bomb) * 10 + e.alv * 8 + e.aa * 3 + calcEquipFitScoreBonus(s, e));
        }
      }
      if (plane) s.equips[cs.slotIdx] = plane;
    }
  };
  fillCarrierPlanes();
  // 2b. geminireview3 §102-3: the night planes, for the carriers that can use them (nightHomes, above). Rounds over them: a first night plane
  //     each -- two carriers with one each beat one carrier with both (5-2: S 21.9 / 20.4, 7-2-2: 52.0 / 46.5) --, then the cut-in's partner
  //     (NF + NTB, else a night dive bomber), then a second night fighter (+1.2 / +1.4 on the same maps). In a round the plane that adds
  //     most to its carrier's night attack goes first (EA.nightPlaneGain), so the torpedo bomber takes the largest slot. A night plane
  //     takes an empty slot or the largest one with a day plane of its type; the NOAP of a carrier that needs one the smallest slot.
  //     geminireview3 §103-1: with neither, the first two rounds take the slot of another day plane, a fighter the smallest, a bomber the
  //     largest (as nightCarrierTake of Stage 3) -- where the enemy has few planes the other carriers' smallest slots hold all the fighters
  //     and the crew sits on this one's only fighter, so no night fighter found a slot and no cut-in came about (翔鶴改二 + crew on 2-2 ... 5-1;
  //     every night carrier with airLevel 'none'). Not for a carrier that needs the crew when the night fighter would be her first plane:
  //     two slots for one plain night attack. 837 loadouts, 21 maps, 16000 sorties: boss S +1.9 on average (5-2 +11.6, 6-2 +7.8, 5-4 +4.7;
  //     no map below -0.3); the excluded case -0.9 (3-4 -5.7).
  if (nightHomes.length) equipNightHomes();
  function equipNightHomes() {
    const planesAt = (s, i) => s.slotPlanes[i] || 0;
    const kindsOf = (s) => { const c = { NF: 0, NTB: 0, NDB: 0 }; s.equips.forEach((e, i) => { if (isNightPlaneEq(e) && planesAt(s, i) > 0) c[nightPlaneKind(e)]++; }); return c; };
    const before = new Map(nightHomes.map((s) => [s, s.equips.slice()]));
    const noapSlot = new Map();
    const put = (s, i, item) => { const old = s.equips[i]; if (old) old._used = false; s.equips[i] = item; };
    const homes = nightHomes.filter((s) => {
      if (INTRINSIC_NIGHT_CARRIER_IDS.has(s.masterId || 0)) return true;
      let i = s.equips.findIndex(isNoapEq);
      if (i < 0) {
        const noap = takeBest(s, isNoapEq, (e) => (e.id === 259 ? 2 : 1));
        if (!noap) return false;
        i = s.equips.map((_, q) => q).sort((a, b) => planesAt(s, a) - planesAt(s, b))[0];
        put(s, i, noap);
      }
      noapSlot.set(s, i);
      return true;
    });
    const specOf = new Map(NIGHT_PLANE_SPECS.map((x) => [x.kind, x]));
    // (an anti-installation loadout keeps her dive bombers of that kind: another one aboard and she cannot attack the installation)
    const kindPred = (kind) => (e) => nightPlaneKind(e) === kind && (kind !== 'NDB' || !cvAntiInstall || ANTI_INSTALL_DB_IDS.has(e.id));
    const slotFor = (s, spec, anyDay) => {
      const open = (fit, sign) => s.equips.map((e, i) => ({ e, i })).filter(({ e, i }) => i !== noapSlot.get(s) && planesAt(s, i) > 0 && (!e || (!isNightPlaneEq(e) && fit(e))))
        .sort((a, b) => (a.e ? 1 : 0) - (b.e ? 1 : 0) || sign * (planesAt(s, b.i) - planesAt(s, a.i)));
      let c = open((e) => e.type2 === spec.replaces, 1);
      if (!c.length && anyDay) c = open((e) => NIGHT_PLANE_SPECS.some((x) => x.replaces === e.type2), spec.kind === 'NF' ? -1 : 1); // (§103-1)
      return c.length ? c[0].i : -1;
    };
    const rounds = [
      (c) => (c.NF + c.NTB + c.NDB === 0 ? ['NTB', 'NF', 'NDB'] : []),
      (c) => ((c.NF ? 1 : 0) + (c.NTB ? 1 : 0) + (c.NDB ? 1 : 0) === 1 ? ['NTB', 'NF', 'NDB'].filter((k) => !c[k]) : []),
      (c) => (c.NF === 1 ? ['NF'] : []),
    ];
    for (const [round, kindsFor] of rounds.entries()) {
      const todo = new Set(homes);
      while (todo.size) {
        let best = null;
        for (const s of todo) {
          for (const kind of kindsFor(kindsOf(s))) {
            const spec = specOf.get(kind);
            const i = slotFor(s, spec, round === 1 || (round === 0 && (kind !== 'NF' || !noapSlot.has(s))));
            if (i < 0) continue;
            const e = takeBest(s, kindPred(kind), spec.score, i);
            if (!e) continue;
            e._used = false; roleOf.delete(e); // (a look only)
            const v = EA.nightPlaneGain(s, i, e);
            if (!best || v > best.v + 1e-9) best = { v, s, i, kind, spec };
          }
        }
        if (!best) break;
        put(best.s, best.i, takeBest(best.s, kindPred(best.kind), best.spec.score, best.i));
        todo.delete(best.s);
      }
    }
    for (const s of homes) {
      const c = kindsOf(s);
      if (c.NF + c.NTB + c.NDB > 0 || !noapSlot.has(s)) continue;
      const old = before.get(s); // no night plane for her: the NOAP goes back
      s.equips.forEach((e, i) => { if (e && e !== old[i]) { e._used = false; roleOf.delete(e); } });
      for (const e of old) if (e) e._used = true;
      s.equips = old;
    }
    // the day planes once more around them, now with the leftover night planes by their day stats: the air target counts the night
    // fighters' lower AA, and a plane given up for a night plane (the one trained TBF of the port) goes to the slot worth most
    nightHold.clear();
    for (const { ship: s, slotIdx: i } of carrierSlots) {
      const e = s.equips[i];
      if (!e || isNightPlaneEq(e) || isNoapEq(e)) continue;
      e._used = false; roleOf.delete(e);
      s.equips[i] = null;
    }
    fillCarrierPlanes(true);
  }

  // 3. Surface ships (BB/BBV/CA/CAV/CL/DD/DE)
  const aswBranchShips = new Set(); // Wave 39: ships equipped by the anti-sub branch (their ASW slots join the OASW repair)
  const aswOpenSonar = new Map(); // Wave 39: ship -> sonar role of a sonar slot the greedy could not fill
  // Wave 56: 'light' kit of one ship -> true when equipped (2 main guns + sonar [+ DC projector / DC on a 4-slot hull], kept only if
  // the engine's canOASW holds with the sonar / projector alone), false = the ship takes the surface loadout below
  const lightOaswKit = (s) => {
    const rule = EA.oaswRule(s);
    if (!rule || s.slotCount < 3) return false;
    const release = (e) => { if (e) { e._used = false; roleOf.delete(e); } };
    const sonar = takeBest(s, (e) => e.type2 === ETYPE.SONAR || e.type2 === ETYPE.LARGE_SONAR, (e) => e.asw * 10 + e.lv * 3, 2);
    if (!sonar) return false;
    const dcp = s.slotCount >= 4
      ? (takeBest(s, (e) => ASW_SYNERGY_DCP_IDS.has(e.id), (e) => e.asw * 10 + e.lv * 3, 3) || takeBest(s, (e) => e.type2 === ETYPE.DEPTH_CHARGE, (e) => e.asw * 10 + e.lv * 3, 3))
      : null;
    if (rule !== 'uncond') {
      const probe = cloneShipForSortie({ ...s, equips: [null, null, sonar, ...(s.slotCount >= 4 ? [dcp] : [])] }, false);
      if (!canOASW(probe)) { release(sonar); release(dcp); return false; }
    }
    const gunType = (s.stype === STYPE.CL || s.stype === STYPE.CT) ? ETYPE.MEDIUM_GUN : ETYPE.SMALL_GUN;
    const gunScore = (e) => e.fp * 10 + e.acc * 4 + e.lv * 3 + calcEquipFitScoreBonus(s, e);
    s.equips[0] = takeBest(s, (e) => e.type2 === gunType, gunScore, 0) || takeBest(s, (e) => e.type2 === ETYPE.SMALL_GUN, gunScore, 0);
    s.equips[1] = takeBest(s, (e) => e.type2 === gunType, gunScore, 1) || takeBest(s, (e) => e.type2 === ETYPE.SMALL_GUN, gunScore, 1);
    s.equips[2] = sonar;
    if (s.slotCount >= 4) s.equips[3] = dcp;
    for (let k = 0; k < s.slotCount; k++) {
      if (s.equips[k]) continue;
      s.equips[k] = takeBest(s, (e) => e.type2 === ETYPE.SMALL_RADAR || e.type2 === ETYPE.LARGE_RADAR, (e) => e.los * 8 + e.acc * 5 + e.aa * 3, k)
        || takeBest(s, (e) => e.type2 === ETYPE.TORPEDO, (e) => e.torp * 10, k);
    }
    return true;
  };
  // Wave 106 (geminireview3 §89-1): a heavy / light cruiser able to carry a midget sub (最上改二特, 夕張改二特, 矢矧改二乙, 阿武隈改二 ...;
  // canEquip, no ship names) fires the opening torpedo with one (combat.js runTorpedoPhase) -- her role loadout takes it in the
  // radar / second-seaplane slot (two main guns + midget keep the night double attack: a midget is no torpedo there). Not on
  // anti-sub / anti-installation loadouts; profile.cruiserMidget false = the old loadout (its own profile beside this one).
  // A CLT later in the fleet keeps a midget for herself (the strongest: with CLTs pending the cruiser takes the weakest spare one).
  const midgetCruiser = (s) => profile.cruiserMidget !== false && !antiSubMode && !antiInstallMode && EA.DA_CRUISER_STYPES.has(s.stype)
    && (s.slotCount || 0) >= 3 && pool.some((e) => EA.isMidgetSub(e) && canEquip(s, e));
  // Wave 107 (geminireview3 §90-1): the cruiser takes the strongest midget after the cltLater strongest ones (the negative score
  // took the weakest of all and left a stronger spare idle), and her role scores a midget at half the CLT / AV weight (their
  // roles score torp x 1): the same-kind pass (sum of the role scores) then keeps the strongest midgets on the CLT / AV and still
  // moves an idle stronger one onto the cruiser -- with the old x 10 it handed a CLT's strongest midget to a cruiser behind her.
  const cruiserMidgetScore = (e) => (e.torp || 0) * 0.5 + (e.lv || 0) * 0.01;
  const takeCruiserMidget = (s, k) => {
    const cltLater = result.slice(result.indexOf(s) + 1).filter((x) => x.stype === STYPE.CLT).length;
    const free = pool.map((e, i) => ({ e, i })).filter((x) => !x.e._used && EA.isMidgetSub(x.e) && canEquip(s, x.e, k))
      .sort((a, b) => cruiserMidgetScore(b.e) - cruiserMidgetScore(a.e) || a.i - b.i);
    if (free.length <= cltLater) return null;
    const pick = free[cltLater].e;
    pick._used = true;
    roleOf.set(pick, { ship: s, pred: EA.isMidgetSub, scoreFn: cruiserMidgetScore });
    return pick;
  };
  for (const s of result) {
    if ([STYPE.CV, STYPE.CVL, STYPE.CVB, STYPE.AV].includes(s.stype)) continue;

    if (lightOasw && [STYPE.DE, STYPE.DD, STYPE.CL, STYPE.CT].includes(s.stype) && lightOaswKit(s)) continue;

    if (antiSubMode && [STYPE.DE, STYPE.DD, STYPE.CL, STYPE.CLT, STYPE.CT].includes(s.stype)) {
      // ASW 3-piece ('full') or 2-piece ASW + main gun ('hybrid' for mixed sub+surface bosses like 7-2-1 G)
      const sonarPred = (e) => e.type2 === ETYPE.SONAR || e.type2 === ETYPE.LARGE_SONAR;
      const sonarScore = (e) => e.asw * 10 + e.lv * 3;
      const sonar = takeBest(s, sonarPred, sonarScore);
      aswBranchShips.add(s); // Wave 39: OASW-aware repair below
      if (sonar) s.equips[0] = sonar;
      else aswOpenSonar.set(s, { pred: sonarPred, scoreFn: sonarScore }); // (sonar slot left without a sonar: scarce pool)
      if (s.slotCount >= 2) {
        const dcp = takeBest(s, (e) => ASW_SYNERGY_DCP_IDS.has(e.id), (e) => e.asw * 10 + e.lv * 3);
        const dc = !dcp ? takeBest(s, (e) => e.type2 === ETYPE.DEPTH_CHARGE, (e) => e.asw * 10 + e.lv * 3) : null;
        if (dcp || dc) s.equips[1] = dcp || dc;
      }
      if (s.slotCount >= 3) {
        if (antiSubMode === 'hybrid' && !isUnconditionalOasw(s)) {
          const mgType = (s.stype === STYPE.CL || s.stype === STYPE.CT || s.stype === STYPE.CLT) ? ETYPE.MEDIUM_GUN : ETYPE.SMALL_GUN;
          const mg = takeBest(s, (e) => e.type2 === mgType, (e) => e.fp * 10 + e.acc * 4 + e.lv * 3 + calcEquipFitScoreBonus(s, e));
          if (mg) s.equips[2] = mg;
        }
        if (!s.equips[2]) {
          const dc = takeBest(s, (e) => ASW_SYNERGY_DC_IDS.has(e.id), (e) => e.asw * 10 + e.lv * 3)
            || takeBest(s, (e) => PURE_DC_IDS.has(e.id), (e) => e.asw * 10 + e.lv * 3);
          const extraS = !dc ? takeBest(s, (e) => e.type2 === ETYPE.SONAR || e.type2 === ETYPE.DEPTH_CHARGE, (e) => e.asw * 10 + e.lv * 3) : null;
          if (dc || extraS) s.equips[2] = dc || extraS;
        }
      }
      // Fallback for any still-empty slots when ASW pool runs dry: fill with main gun / radar / torpedo instead of leaving bare
      const fallbackGunType = (s.stype === STYPE.CL || s.stype === STYPE.CT || s.stype === STYPE.CLT) ? ETYPE.MEDIUM_GUN : ETYPE.SMALL_GUN;
      for (let k = 0; k < s.slotCount; k++) {
        if (s.equips[k]) continue;
        s.equips[k] = takeBest(s, (e) => e.type2 === fallbackGunType, (e) => e.fp * 10 + e.acc * 4 + e.lv * 3 + calcEquipFitScoreBonus(s, e))
          || takeBest(s, (e) => e.type2 === ETYPE.SMALL_RADAR || e.type2 === ETYPE.LARGE_RADAR, (e) => e.los * 8 + e.acc * 5 + e.aa * 3)
          || takeBest(s, (e) => e.type2 === ETYPE.TORPEDO, (e) => e.torp * 10);
      }
      continue;
    }

    // Wave 49 (geminireview §34-3): BBV / CAV on a pure anti-sub map (isPureASWMap -- review 4: not every 'full' profile, which
    // Stage 2 also uses on mixed-boss maps): main guns do nothing against submarines. These
    // hulls attack a submarine only through a seaplane bomber / rotorcraft / flying boat with planes in its slot (combat.js
    // hasGroupAswPlane; flying boats enable but deal no ASW damage), the damage from the summed equipment ASW -> plane slots
    // (biggest first) take seaplane bombers / rotorcraft, by ASW; the other
    // slots a radar (LoS / accuracy / evasion), else a seaplane recon. Other stypes / modes: unchanged.
    if (isPureASWMap && (s.stype === STYPE.BBV || s.stype === STYPE.CAV)) {
      const planeIdx = [...Array(s.slotCount).keys()].filter((k) => (s.slotPlanes[k] || 0) > 0)
        .sort((a, b) => (s.slotPlanes[b] || 0) - (s.slotPlanes[a] || 0) || a - b);
      const aswAir = (e) => e.type2 === ETYPE.SEAPLANE_BOMBER || e.type2 === ETYPE.AUTOGYRO; // (review 8: a flying boat adds no ASW damage)
      let nAsw = 0;
      for (const k of planeIdx) {
        const a = takeBest(s, aswAir, (e) => (e.asw || 0) * 10 + (e.lv || 0) + 1);
        if (a) { s.equips[k] = a; nAsw++; }
      }
      // Wave 49b: no ASW-capable aircraft at all -> the ship cannot attack submarines either way: the usual (gun) loadout below
      // instead of a ship full of radars (it still fights the surface nodes / escorts it meets)
      if (nAsw > 0) {
        for (let k = 0; k < s.slotCount; k++) {
          if (s.equips[k]) continue;
          s.equips[k] = takeBest(s, (e) => e.type2 === ETYPE.SMALL_RADAR || e.type2 === ETYPE.LARGE_RADAR, (e) => (e.los || 0) * 6 + (e.acc || 0) * 6 + (e.eva || 0) * 3)
            || takeBest(s, (e) => e.type2 === ETYPE.SEAPLANE_RECON, (e) => (e.los || 0) * 8 + (e.acc || 0) * 3);
        }
        continue;
      }
    }
    if (s.stype === STYPE.BB || s.stype === STYPE.FBB || s.stype === STYPE.BBV) {
      for (let k = 0; k < Math.min(2, s.slotCount); k++) {
        s.equips[k] = takeBest(s, (e) => e.type2 === ETYPE.LARGE_GUN, (e) => e.fp * 10 + e.acc * 4 + e.lv * 3 + calcEquipFitScoreBonus(s, e));
      }
      // Wave 42 (geminireview §30.1): a BBV's recon-or-bomber slot values each kind by what it does there (EA.seaplaneValue:
      // LoS / spotting / contact; a bomber's air power, airstrike and ASW with the slot's planes) and goes into the larger of the
      // slots 3 / 4 (伊勢改 [11,11,11,14]: slot 4); the AP shell / radar role takes the other one. BB (recon only): unchanged.
      const seaIdx = EA.seaplaneSlotIdx(s);
      const sideIdx = seaIdx === 2 ? 3 : 2;
      if (s.slotCount >= 3) {
        s.equips[seaIdx] = s.stype === STYPE.BBV
          ? takeBest(s, (e) => e.type2 === ETYPE.SEAPLANE_RECON || e.type2 === ETYPE.SEAPLANE_BOMBER, (e) => EA.seaplaneValue(s, seaIdx, e, seaCtx))
          : takeBest(s, (e) => e.type2 === ETYPE.SEAPLANE_RECON, (e) => e.los * 8 + e.acc * 3 + e.alv * 2 + calcEquipFitScoreBonus(s, e));
      }
      if (s.slotCount >= 4) {
        s.equips[sideIdx] = (antiInstallMode && takeBest(s, (e) => e.type2 === ETYPE.TYPE3_SHELL, antiInstallGearScore))
          || takeBest(s, (e) => e.type2 === ETYPE.AP_SHELL || e.type2 === ETYPE.LARGE_RADAR || e.type2 === ETYPE.SMALL_RADAR, (e) => (e.type2 === ETYPE.AP_SHELL ? 200 : 0) + e.fp * 5 + e.acc * 5 + e.los * 4 + calcEquipFitScoreBonus(s, e));
      }
    } else if (s.stype === STYPE.CA || s.stype === STYPE.CAV) {
      for (let k = 0; k < Math.min(2, s.slotCount); k++) {
        s.equips[k] = takeBest(s, (e) => e.type2 === ETYPE.MEDIUM_GUN, (e) => e.fp * 10 + e.acc * 3 + e.lv * 3 + calcEquipFitScoreBonus(s, e));
      }
      const seaIdx = EA.seaplaneSlotIdx(s); // Wave 42: a CAV's seaplane goes into the larger of slots 3 / 4 (最上改 [5,6,5,11]: slot 4)
      const sideIdx = seaIdx === 2 ? 3 : 2;
      if (s.slotCount >= 3) {
        s.equips[seaIdx] = s.stype === STYPE.CAV // Wave 42: as the BBV slot above; CA (recon only) unchanged
          ? takeBest(s, (e) => e.type2 === ETYPE.SEAPLANE_RECON || e.type2 === ETYPE.SEAPLANE_BOMBER, (e) => EA.seaplaneValue(s, seaIdx, e, seaCtx))
          : takeBest(s, (e) => e.type2 === ETYPE.SEAPLANE_RECON, (e) => e.los * 8 + e.acc * 3 + e.alv * 2 + calcEquipFitScoreBonus(s, e));
      }
      if (s.slotCount >= 4) {
        if (aiEngine) takeAiSlots(s, [sideIdx]); // (§92 C: the engine pick; left empty -> the roles below)
        s.equips[sideIdx] = s.equips[sideIdx] || (antiInstallMode && !aiEngine && takeBest(s, isAntiInstallGear, antiInstallGearScore))
          || (midgetCruiser(s) && takeCruiserMidget(s, sideIdx)) // (Wave 106 §89-1: 最上改二特 two guns + seaplane + midget)
          || takeBest(s, (e) => e.type2 === ETYPE.LARGE_RADAR || e.type2 === ETYPE.SMALL_RADAR || e.type2 === ETYPE.MEDIUM_GUN, (e) => (e.type2 === ETYPE.LARGE_RADAR ? 100 : 0) + e.los * 6 + e.acc * 6 + e.fp * 3 + calcEquipFitScoreBonus(s, e));
      }
    } else if (aiEngine && (s.stype === STYPE.CL || s.stype === STYPE.CT)) {
      // §92 C: the legacy slots (slot 1 anti-installation on an installation boss with 3+ slots, slot 2 a main gun, slots 3 / 4
      // anti-installation) -- the gun first, then the anti-installation slots in one engine pick; a slot left empty takes the
      // legacy role of that slot (slot 1 a gun, slot 3 recon / radar, slot 4 recon / small radar). (No midget: anti-installation.)
      const aiFirst = traits.bossHasInstallation && s.slotCount >= 3;
      const gunScoreCL = (e) => e.fp * 10 + e.acc * 3 + e.lv * 3 + calcEquipFitScoreBonus(s, e);
      for (let k = aiFirst ? 1 : 0; k < Math.min(2, s.slotCount); k++) s.equips[k] = takeBest(s, (e) => e.type2 === ETYPE.MEDIUM_GUN, gunScoreCL);
      const left = takeAiSlots(s, [...(aiFirst ? [0] : []), 2, 3]);
      if (left.includes(0)) s.equips[0] = takeBest(s, (e) => e.type2 === ETYPE.MEDIUM_GUN, gunScoreCL);
      if (left.includes(2)) {
        s.equips[2] = takeBest(s, (e) => e.type2 === ETYPE.SEAPLANE_RECON, (e) => e.los * 10 + e.acc * 4 + e.alv * 2 + calcEquipFitScoreBonus(s, e))
          || takeBest(s, (e) => e.type2 === ETYPE.LARGE_RADAR || e.type2 === ETYPE.SMALL_RADAR, (e) => e.los * 8 + e.acc * 5 + calcEquipFitScoreBonus(s, e));
      }
      if (left.includes(3)) s.equips[3] = takeBest(s, (e) => e.type2 === ETYPE.SEAPLANE_RECON || e.type2 === ETYPE.SMALL_RADAR, (e) => e.los * 8 + e.acc * 5);
    } else if (s.stype === STYPE.CL || s.stype === STYPE.CT) {
      for (let k = 0; k < Math.min(2, s.slotCount); k++) {
        // anti-installation profiles: the 1st gun slot of a 3+-slot CL takes anti-installation gear (rocket / WG42 / daihatsu)
        // first (audit 2026-11-30, 4-3 神通改二 2 rockets + 20.3cm: +2.8pp S live port / +3.5pp fixture)
        if (k === 0 && antiInstallMode && traits.bossHasInstallation && s.slotCount >= 3) { // review P2-2: installation boss only
          const ai = takeBest(s, isAntiInstallGear, antiInstallGearScore);
          if (ai) { s.equips[k] = ai; continue; }
        }
        s.equips[k] = takeBest(s, (e) => e.type2 === ETYPE.MEDIUM_GUN, (e) => e.fp * 10 + e.acc * 3 + e.lv * 3 + calcEquipFitScoreBonus(s, e));
      }
      // (Wave 106 §89-1: a midget cruiser -- two guns + midget in slot 3; a 4+-slot hull's slot 4 takes the old slot-3 recon / radar)
      const midget = s.slotCount >= 3 && midgetCruiser(s) ? takeCruiserMidget(s, 2) : null;
      if (midget) {
        s.equips[2] = midget;
        if (s.slotCount >= 4) {
          s.equips[3] = takeBest(s, (e) => e.type2 === ETYPE.SEAPLANE_RECON, (e) => e.los * 10 + e.acc * 4 + e.alv * 2 + calcEquipFitScoreBonus(s, e), 3)
            || takeBest(s, (e) => e.type2 === ETYPE.LARGE_RADAR || e.type2 === ETYPE.SMALL_RADAR, (e) => e.los * 8 + e.acc * 5 + calcEquipFitScoreBonus(s, e), 3);
        }
      } else if (s.slotCount >= 3) {
        s.equips[2] = (antiInstallMode && takeBest(s, isAntiInstallGear, antiInstallGearScore))
          || takeBest(s, (e) => e.type2 === ETYPE.SEAPLANE_RECON, (e) => e.los * 10 + e.acc * 4 + e.alv * 2 + calcEquipFitScoreBonus(s, e))
          || takeBest(s, (e) => e.type2 === ETYPE.LARGE_RADAR || e.type2 === ETYPE.SMALL_RADAR, (e) => e.los * 8 + e.acc * 5 + calcEquipFitScoreBonus(s, e));
      }
      if (s.slotCount >= 4 && !midget) {
        s.equips[3] = (antiInstallMode && takeBest(s, isAntiInstallGear, antiInstallGearScore))
          || takeBest(s, (e) => e.type2 === ETYPE.SEAPLANE_RECON || e.type2 === ETYPE.SMALL_RADAR, (e) => e.los * 8 + e.acc * 5);
      }
    } else if (s.stype === STYPE.CLT) {
      // (Wave 46 review 1: no midget left -> a torpedo instead of an empty first slot)
      s.equips[0] = takeBest(s, (e) => e.type2 === ETYPE.MIDGET_SUB, (e) => e.torp)
        || takeBest(s, (e) => e.type2 === ETYPE.TORPEDO, (e) => (e.torp || 0) * 10 + (e.lv || 0) * 3 + calcEquipFitScoreBonus(s, e));
      // 2-slot CLT (e.g. Kitakami Kai) cannot Night DA with 1 gun + Midget Sub and suffers CL 20.3cm overweight penalty:
      // always prefer Torpedoes on 2-slot or high-luck CLT; on 3-slot normal-luck CLT prefer non-overweight light guns (15.2/15.5cm) or Torpedoes, never overweight 20.3cm over Torpedoes!
      const preferTorp = !antiInstallMode && (s.slotCount <= 2 || (s.luck || 0) >= 35);
      if (aiEngine) takeAiSlots(s, [...Array(s.slotCount).keys()].slice(1)); // (§92 C: one engine pick; the slots left -> the roles below)
      for (let k = 1; k < s.slotCount; k++) {
        if (aiEngine && s.equips[k]) continue;
        if (preferTorp) {
          s.equips[k] = takeBest(s, (e) => e.type2 === ETYPE.TORPEDO, (e) => (e.torp || 0) * 10 + (e.lv || 0) * 3 + calcEquipFitScoreBonus(s, e))
            || takeBest(s, (e) => e.type2 === ETYPE.MEDIUM_GUN && !CL_OVERWEIGHT_203_IDS.has(e.id), (e) => e.fp * 10 + e.acc * 3 + (e.lv || 0) * 3 + calcEquipFitScoreBonus(s, e))
            || takeBest(s, (e) => e.type2 === ETYPE.MEDIUM_GUN, (e) => e.fp * 10 + e.acc * 3 + calcEquipFitScoreBonus(s, e));
        } else {
          s.equips[k] = (antiInstallMode && !aiEngine && takeBest(s, isAntiInstallGear, antiInstallGearScore))
            || takeBest(s, (e) => e.type2 === ETYPE.MEDIUM_GUN && !CL_OVERWEIGHT_203_IDS.has(e.id), (e) => e.fp * 10 + e.acc * 3 + (e.lv || 0) * 3 + calcEquipFitScoreBonus(s, e))
            || takeBest(s, (e) => e.type2 === ETYPE.TORPEDO, (e) => (e.torp || 0) * 10 + (e.lv || 0) * 3 + calcEquipFitScoreBonus(s, e))
            || takeBest(s, (e) => e.type2 === ETYPE.MEDIUM_GUN, (e) => e.fp * 10 + e.acc * 3 + calcEquipFitScoreBonus(s, e));
        }
      }
    } else if (s.stype === STYPE.DD || s.stype === STYPE.DE) {
      const wantAACI = !!profile.ddAACI && s.slotCount >= 3;
      if (wantAACI) {
        const g1 = takeBest(s, (e) => e.type2 === ETYPE.SMALL_GUN && e.aa >= 6, (e) => e.aa * 10 + e.fp * 5);
        const g2 = takeBest(s, (e) => e.type2 === ETYPE.SMALL_GUN && e.aa >= 6, (e) => e.aa * 10 + e.fp * 5)
          || takeBest(s, (e) => e.type2 === ETYPE.SMALL_GUN, (e) => e.fp * 10 + e.aa * 4);
        // Wave 35: a fire director already in this ship's ex slot (joint mode) completes the kit (the engine counts exEquip for
        // AACI) -> no redundant main-slot AAFD, slot 3 takes its normal role (radar / torpedo). Keep mode: unchanged (Wave 34).
        const exAafd = jointEx && s.exEquip && s.exEquip.type2 === ETYPE.AAFD;
        const aafd = exAafd ? null : takeBest(s, (e) => e.type2 === ETYPE.AAFD, (e) => e.aa * 10);
        if (g1 && g2 && (aafd || exAafd)) {
          s.equips[0] = g1; s.equips[1] = g2;
          s.equips[2] = aafd || takeBest(s, (e) => e.type2 === ETYPE.SMALL_RADAR, (e) => e.los * 10 + e.acc * 5 + e.aa * 3)
            || takeBest(s, (e) => e.type2 === ETYPE.TORPEDO, (e) => e.torp * 10);
          profile.ddAACI = false; // 1 AACI DD per fleet is enough
          continue;
        }
        // rollback if incomplete
        if (g1) g1._used = false;
        if (g2) g2._used = false;
        if (aafd) aafd._used = false;
      }
      // On anti-installation profiles, avoid torpedoes (0 power vs installations) and prefer Main Guns + WG42/Rocket/Daihatsu/Mortar!
      if (aiEngine) {
        // §92 C: the guns as below (profile.antiInstallFull: none on a 3+-slot hull), the other slots one engine pick; a slot
        // left empty takes a gun, else a small radar
        const gunScoreDD = (e) => e.fp * 10 + e.aa * 4 + e.acc * 5 + e.lv * 3 + calcEquipFitScoreBonus(s, e);
        const gunSlots = s.slotCount >= 3 && profile.antiInstallFull ? 0 : (profile.antiInstallHeavy && s.slotCount >= 3) ? 1 : Math.min(2, s.slotCount);
        for (let k = 0; k < gunSlots; k++) s.equips[k] = takeBest(s, (e) => e.type2 === ETYPE.SMALL_GUN, gunScoreDD);
        for (const k of takeAiSlots(s, [...Array(s.slotCount).keys()].slice(gunSlots))) {
          s.equips[k] = takeBest(s, (e) => e.type2 === ETYPE.SMALL_GUN, (e) => e.fp * 10 + e.acc * 5 + e.lv * 3)
            || takeBest(s, (e) => e.type2 === ETYPE.SMALL_RADAR, (e) => e.los * 10 + e.acc * 5);
        }
        continue;
      }
      if (antiInstallMode) {
        const gunSlots = (profile.antiInstallHeavy && s.slotCount >= 3) ? 1 : Math.min(2, s.slotCount);
        for (let k = 0; k < gunSlots; k++) {
          s.equips[k] = takeBest(s, (e) => e.type2 === ETYPE.SMALL_GUN, (e) => e.fp * 10 + e.aa * 4 + e.acc * 5 + e.lv * 3 + calcEquipFitScoreBonus(s, e));
        }
        for (let k = gunSlots; k < s.slotCount; k++) {
          s.equips[k] = takeBest(s, isAntiInstallGear, antiInstallGearScore)
            || takeBest(s, (e) => e.type2 === ETYPE.SMALL_GUN, (e) => e.fp * 10 + e.acc * 5 + e.lv * 3)
            || takeBest(s, (e) => e.type2 === ETYPE.SMALL_RADAR, (e) => e.los * 10 + e.acc * 5);
        }
        continue;
      }
      // High-luck DDs (luck >= 40, e.g. Yukikaze Kai / Shigure K2) prefer Torpedo Cut-In (1.5x2);
      // 3-slot DDs under ddSpecialCI profile try 主魚電 (D-gun/Main + Torp + Surface Radar los>=5)
      // (true when the 主魚電 kit was placed; the items are handed back otherwise)
      const ddSpecialKit = () => {
        if (!(profile.ddSpecialCI && s.stype === STYPE.DD && s.slotCount >= 3)) return false;
        const mg = takeBest(s, (e) => e.type2 === ETYPE.SMALL_GUN, (e) => (e.id === GUN_D3_ID ? 500 : e.id === GUN_D2_ID ? 350 : 0) + (e.fp || 0) * 10 + (e.acc || 0) * 5 + (e.lv || 0) * 3);
        const tp = takeBest(s, (e) => e.type2 === ETYPE.TORPEDO, (e) => (e.torp || 0) * 10 + (e.lv || 0) * 3);
        const sr = takeBest(s, (e) => e.type2 === ETYPE.SMALL_RADAR && (e.los || 0) >= 5, (e) => (e.acc || 0) * 10 + (e.los || 0) * 6 + (e.fp || 0) * 5);
        if (mg && tp && sr) {
          s.equips[0] = mg; s.equips[1] = tp; s.equips[2] = sr;
          return true;
        }
        if (mg) mg._used = false;
        if (tp) tp._used = false;
        if (sr) sr._used = false;
        return false;
      };
      // Wave 117 (geminireview3 §98-2): the 主魚電 profile (ddSpecialCI) comes before the high-luck torpedo branch -- that branch
      // took every destroyer of luck >= 40 first, so the profile gave 雪風改二 / 時雨改二 / Jervis改 three torpedoes and was dead
      // for them. profile.ddSpecialFirst false (constraints.ddSpecialCIFirst: false, pre84) = the order before.
      const specialFirst = profile.ddSpecialFirst !== false;
      if (specialFirst && ddSpecialKit()) continue;
      if ((s.luck || 0) >= 40 && s.slotCount >= 2 && !profile.ddNoTCI) {
        for (let k = 0; k < Math.min(2, s.slotCount); k++) {
          s.equips[k] = takeBest(s, (e) => e.type2 === ETYPE.TORPEDO, (e) => e.torp * 10 + e.lv * 3);
        }
        if (s.slotCount >= 3) {
          s.equips[2] = takeBest(s, (e) => e.type2 === ETYPE.TORPEDO, (e) => e.torp * 10 + e.lv * 3)
            || takeBest(s, (e) => e.type2 === ETYPE.SMALL_RADAR, (e) => e.los * 10 + e.acc * 5);
        }
        continue;
      }
      if (!specialFirst && ddSpecialKit()) continue;
      for (let k = 0; k < Math.min(2, s.slotCount); k++) {
        s.equips[k] = takeBest(s, (e) => e.type2 === ETYPE.SMALL_GUN, (e) => e.fp * 10 + e.aa * 4 + e.acc * 5 + e.lv * 3 + calcEquipFitScoreBonus(s, e));
      }
      if (s.slotCount >= 3) {
        s.equips[2] = takeBest(s, (e) => e.type2 === ETYPE.SMALL_RADAR, (e) => e.los * 10 + e.acc * 5 + e.aa * 3)
          || (profile.ddFillKeepDA !== false ? null : takeBest(s, (e) => e.type2 === ETYPE.TORPEDO, (e) => e.torp * 10));
        // (geminireview3 §101-1: no small radar free -- a torpedo beside two guns ends the night double attack: a lookout, an AA gun ...)
        if (!s.equips[2] && profile.ddFillKeepDA !== false) {
          EA.fillEmptySlots(s, s.equips, (x) => x, (pred, sc) => takeBest(s, pred, sc), { antiSub: !!antiSubMode, antiInstall: !!antiInstallMode,
            exItem: s.exEquip || null, onlySlots: new Set([2]), ...EA.keepDACtx(s), aaLater: true }).forEach((t, k) => { s.equips[k] = t; });
          ddLateAdd(s);
        }
      }
    }
  }

  // 3b'. §92 C: the engine picks of the whole fleet re-distributed (each ship re-picks from her own + the free items in fleet order,
  //     then one-item exchanges between ships while the summed value rises; the slots stay anti-installation slots)
  if (aiEngine && aiSlotsOf.size) {
    const entries = result.filter((s) => aiSlotsOf.has(s)).map((s) => ({ ship: s, arr: s.equips.slice(), slots: aiSlotsOf.get(s), exItem: s.exEquip || null, form: aiForm }));
    const r = AI.fleetAntiInstallAssign(entries, pool.filter((e) => !e._used && AI.isAiItem(e)), aiTargets, { form: aiForm });
    if (r.changed) {
      entries.forEach((x) => { for (const k of x.slots) if (x.ship.equips[k]) x.ship.equips[k]._used = false; });
      entries.forEach((x, i) => { for (const k of x.slots) { x.ship.equips[k] = r.arrs[i][k]; if (r.arrs[i][k]) r.arrs[i][k]._used = true; } });
    }
  }
  // 3c'. Wave 51: per-slot restrictions -- arrange / fill the role greedy's surface ships (later steps place into fixed slots)
  for (const s of result) legalizeShip(s, true, false); // (Wave 89: the fifth-slot filler comes after the AACI kits)
  // §92 A2 (2): the touch refit of the participants (see touchKind above)
  // (refitRadar: the radar of the largest gain into slot k of result[p] -- free, or (§95-1) a teammate's with her back-fill when
  // that is strictly better; takeOnly: no free pick. true when placed)
  const refitRadar = (p, k, takeOnly = false) => {
    const s = result[p];
    const pred = (x) => TOUCH_RADAR_T2.has(x.type2) && canEquip(s, x, k);
    const fr = touchBestG(p, k, pred, (x) => EA.genericKindScore(s, x));
    const tk = touchTakeOn ? touchTake(p, k, pred, fr.e ? fr.g : 0, fr.base) : null; // (§95-1)
    const e = tk ? tk.e : takeOnly ? null : fr.e;
    if (!e) return false;
    const old = s.equips[k];
    if (old) { old._used = false; roleOf.delete(old); touchHeld.delete(old); }
    if (tk) { // (the teammate's slot takes the back-fill; it keeps her role when the role's predicate holds)
      const t = result[tk.q];
      const role = roleOf.get(e);
      roleOf.delete(e);
      touchHeld.delete(e);
      tk.back._used = true;
      t.equips[tk.j] = tk.back;
      if (role && role.ship === t && role.pred(tk.back)) roleOf.set(tk.back, role);
      legalizeShip(t, false, false);
    }
    e._used = true;
    s.equips[k] = e;
    touchHeld.add(e);
    return true;
  };
  for (const p of touchParts) {
    const s = result[p];
    const tried = new Set();
    for (let placed = 0; placed < 2;) {
      let done = false;
      for (const k of touchRefitSlots(s, s.equips)) {
        if (tried.has(k)) continue;
        tried.add(k);
        if (!refitRadar(p, k)) continue;
        placed++;
        done = true;
        break;
      }
      if (!done) break;
    }
    if (touchKind === 'kongouTouch' && p <= 1) { // (a Kongou-class shooter: the main gun of more touch value, slots 1-2)
      for (let k = 0; k < Math.min(2, s.slotCount); k++) {
        if (!s.equips[k] || s.equips[k].type2 !== ETYPE.LARGE_GUN) continue;
        const e = touchBest(p, k, (x) => x.type2 === ETYPE.LARGE_GUN && canEquip(s, x, k), (x) => (x.fp || 0) * 10 + (x.acc || 0) * 4 + (x.lv || 0) * 3);
        if (!e) continue;
        const old = s.equips[k];
        old._used = false;
        roleOf.delete(old);
        e._used = true;
        s.equips[k] = e;
        touchHeld.add(e);
      }
    }
    legalizeShip(s, false, false);
  }
  // §95-1: one more pass of takes only, over each shooter's radar slots -- a later shooter may hold the radar an earlier one found
  // no back-fill for (陸奥 took 吹雪's SG後期 with her 22号 as the back-fill a destroyer can carry; Colorado, whose 15m二重 吹雪
  // cannot, takes it from 陸奥 now)
  if (touchTakeOn) {
    for (const p of touchParts) {
      const s = result[p];
      let ch = false;
      for (let k = 0; k < s.equips.length; k++) if (s.equips[k] && TOUCH_RADAR_T2.has(s.equips[k].type2) && refitRadar(p, k, true)) ch = true;
      if (ch) legalizeShip(s, false, false);
    }
  }

  // 3d. Wave 46 (geminireview §32): submarines / submarine carriers (no branch before: they sortied with empty slots). EA.subLoadout
  //    'auto': SSV plane slots by the Wave 42 seaplane value, a midget below Lv 10 (opening torpedo; review 1: after the AV / CLT
  //    midget roles -- a midget there is worth as much and the CLT slot has no other use; Stage 3 'midget' mode may move one), an
  //    amp tank on installation bosses, the night CI kit (late torpedo + sub radar, the radar into an opened empty ex slot first:
  //    review 5), then the best torpedoes.
  // (Wave 46b: subs below Lv 10 first -- their opening midget before a Lv 10+ sub may take a leftover midget as a torpedo)
  const bossInstallMain = traits.bossHasInstallation && bossInstallFlagShare(mapDef, hqLevel, profile.gaugePhase || 'all', profile.gaugeLeft != null ? profile.gaugeLeft : null) >= 0.5;
  for (const s of result.filter((x) => EA.SUB_STYPES.has(x.stype)).sort((a, b) => ((a.lv || 0) < 10 ? 0 : 1) - ((b.lv || 0) < 10 ? 0 : 1))) {
    const exOk = jointEx && !s.exEquip && EA.exSlotOpened({ ...s, exEquip: portExOf.get(s) || null });
    const arr = EA.subLoadout(s, s.slotCount, (pred, sc) => takeBest(s, pred, sc), {
      mode: s.stype === STYPE.SSV && s.lv >= 10 && !traits.bossHasInstallation ? profile.ssvMode || 'auto' : 'auto',
      bossInstall: !!traits.bossHasInstallation, bossInstallMain,
      ...(aiEngine ? { ampScore: (e) => AI.aiValue(s, [e], null, aiTargets, aiForm) } : {}), // (§92 C: the amphibious tank by the engine's value)
      seaScore: (k, e) => EA.seaplaneValue(s, k, e, seaCtx),
      exPick: exOk ? (pred, sc) => {
        let best = null, bs = -Infinity;
        for (const e of pool) if (!e._used && pred(e) && EA.exItemAllowed(s, e, exCtx) && sc(e) > bs) { bs = sc(e); best = e; }
        if (best) best._used = true;
        return best;
      } : null,
    });
    for (let k = 0; k < s.slotCount; k++) if (arr[k]) s.equips[k] = arr[k];
    if (arr.ex) s.exEquip = arr.ex;
  }

  // 3b. Night Battle Auxiliaries (Night Recon, Star Shell, Searchlight, Skilled Lookout) when profile.nightAux is active (P1-9)
  if (profile.nightAux && !antiSubMode) {
    const fleetHas = (pred) => result.some((sh) => sh.equips.some(pred) || (sh.exEquip && pred(sh.exEquip)));
    // Max 1 Night Recon on a 3+/4-slot CL/CA/CAV/BB recon slot
    if (!fleetHas(isNightReconEq)) {
      for (const s of result) {
        if (![STYPE.CL, STYPE.CA, STYPE.CAV, STYPE.BB, STYPE.FBB, STYPE.BBV].includes(s.stype) || s.slotCount < 3) continue;
        if (touchHeld.has(s.equips[EA.seaplaneSlotIdx(s)])) continue; // (§92 A2: a touch radar stays)
        const nr = takeBest(s, isNightReconEq, (e) => (e.acc || 0) * 10 + (e.los || 0) * 5, EA.seaplaneSlotIdx(s));
        if (nr) {
          const ri = EA.seaplaneSlotIdx(s); // (Wave 42 review: the recon slot; BBV / CAV: the larger of slots 3 / 4)
          const old = s.equips[ri];
          if (old) old._used = false;
          s.equips[ri] = nr;
          break;
        }
      }
    }
    // Max 1 Star Shell on a 3+-slot DD/CL/CA last slot
    if (!fleetHas((e) => e && e.type2 === ETYPE.STAR_SHELL)) {
      for (let i = result.length - 1; i >= 0; i--) {
        const s = result[i];
        if (![STYPE.DD, STYPE.CL, STYPE.CA].includes(s.stype) || s.slotCount < 3) continue;
        if (s.equips[s.slotCount - 1] && isAntiInstallGear(s.equips[s.slotCount - 1])) continue;
        const ss = takeBest(s, (e) => e.type2 === ETYPE.STAR_SHELL, (e) => 100, s.slotCount - 1);
        if (ss) {
          const old = s.equips[s.slotCount - 1];
          if (old) old._used = false;
          s.equips[s.slotCount - 1] = ss;
          break;
        }
      }
    }
    // Max 1 Searchlight on a sturdy non-flagship 3+/4-slot CA/CL/BB/DD last slot (never flagship to avoid focus-fire!)
    if (!fleetHas(isSearchlightEq)) {
      const slCandidates = result
        .map((s, idx) => ({ s, idx }))
        .filter(({ s, idx }) => idx > 0 && s.slotCount >= 3 && [STYPE.CA, STYPE.CAV, STYPE.BB, STYPE.FBB, STYPE.CL, STYPE.DD].includes(s.stype))
        .sort((a, b) => (b.s.maxHp || 0) - (a.s.maxHp || 0));
      for (const { s } of slCandidates) {
        const li = EA.sideSlotIdx(s); // (Wave 42 review: CAV with the seaplane in slot 4 -> slot 3, the radar side slot)
        const last = s.equips[li];
        if (last && (last.type2 === ETYPE.STAR_SHELL || isNightReconEq(last) || isAntiInstallGear(last))) continue;
        const sl = takeBest(s, isSearchlightEq, (e) => (e.los || 0) * 5 + (e.type2 === ETYPE.LARGE_SEARCHLIGHT ? 50 : 20), li);
        if (sl) {
          if (last) last._used = false;
          s.equips[li] = sl;
          break;
        }
      }
    }
    // Skilled Lookout (129 / 412) on high-luck TCI DD (3rd slot -> 魚魚水 / TCI+Lookout) or 3-slot DD
    if (!fleetHas((e) => e && e.type2 === ETYPE.LOOKOUT)) {
      const ddOrder = result
        .filter((s) => s.stype === STYPE.DD && s.slotCount >= 3)
        .sort((a, b) => (b.luck || 0) - (a.luck || 0));
      for (const s of ddOrder) {
        const last = s.equips[2];
        if (last && (last.type2 === ETYPE.STAR_SHELL || isSearchlightEq(last) || isAntiInstallGear(last))) continue;
        const lk = takeBest(s, (e) => e.type2 === ETYPE.LOOKOUT, (e) => (e.id === TORP_SQD_LOOKOUT_ID ? 300 : 150) + (e.acc || 0) * 5 + (e.los || 0) * 5, 2);
        if (lk) {
          if (last) last._used = false;
          s.equips[2] = lk;
          break;
        }
      }
    }
  }

  // 3c. Night-carrier variant (profile.nightCarrier): NOAP in the smallest slot (intrinsic night carriers skip it) + up to 2 night planes
  //     replacing a day fighter / torp bomber / dive bomber. Rolled back per carrier when no night plane can be fitted.
  //     (nightCvFirst: done with the planes, step 2b)
  if (!nightFirst && profile.nightCarrier && !isPureASWMap) {
    for (const s of result) {
      if (!isNightCarrierHull(s)) continue;
      const before = s.equips.slice();
      const intrinsic = INTRINSIC_NIGHT_CARRIER_IDS.has(s.masterId || 0);
      const order = s.equips.map((_, i) => i).sort((a, b) => (s.slotPlanes[a] || 0) - (s.slotPlanes[b] || 0));
      const taken = [];
      const released = [];
      const put = (idx, item) => {
        const old = s.equips[idx];
        if (old) { old._used = false; released.push(old); }
        s.equips[idx] = item;
        taken.push(item);
      };
      let noapIdx = s.equips.findIndex(isNoapEq);
      if (!intrinsic && noapIdx < 0) {
        const noap = takeBest(s, isNoapEq, (e) => (e.id === 259 ? 2 : 1));
        if (!noap) continue;
        noapIdx = order[0];
        put(noapIdx, noap);
      }
      let placed = s.equips.filter((e, i) => isNightPlaneEq(e) && (s.slotPlanes[i] || 0) > 0).length;
      for (const spec of NIGHT_PLANE_SPECS) {
        if (placed >= 2) break;
        const slots = s.equips.map((e, i) => ({ e, i }))
          .filter(({ e, i }) => i !== noapIdx && (s.slotPlanes[i] || 0) > 0 && (!e || (e.type2 === spec.replaces && !isNightPlaneEq(e))))
          .sort((a, b) => (a.e ? 1 : 0) - (b.e ? 1 : 0) || (s.slotPlanes[b.i] || 0) - (s.slotPlanes[a.i] || 0));
        if (!slots.length) continue;
        const np = takeBest(s, (e) => nightPlaneKind(e) === spec.kind, spec.score);
        if (!np) continue;
        put(slots[0].i, np);
        placed++;
      }
      if (placed === 0) {
        for (const it of taken) it._used = false;
        for (const it of released) it._used = true;
        s.equips = before;
      }
    }
  }

  // 3e. Wave 52 (geminireview §35-B): table-driven AACI kit (profile.aaci; applyAaciKit below) -- after the role greedy and the
  //     night aux / night carrier kits (one-per-fleet gear is never given up), before the LoS top-up (which then tops up what
  //     the kit took, and never strips a kit item: aaciKitItems)
  const aaciKitItems = new Set();
  if (profile.aaci && exCtx.air && !isPureASWMap) applyAaciKit();
  for (const s of result) if (fifthHull(s)) fifthFill(s, true); // (Wave 89: the radar she lacks, a plane slot's seaplane)
  // 3f. §92 B (geminireview3 §92-5): fleet air of the non-carriers (applyFleetAir below) -- after the role greedy, the AACI kit and
  //     the early fifth-slot fill (the core is placed), before the LoS top-up (which then sees the fighters).
  if (profile.fleetAir !== false && airTarget > 0 && !noFighters && !isPureASWMap && antiSubReq !== 'full') applyFleetAir();

  // 4. LoS Safety Top-up (ONLY if this specific fleet actually hits a LoS check along its route!)
  let lookoutRadarSwap = null; // (new LoS flow only) re-run after the Wave 34 reassignment pass
  if (needsLoS) {
    const targetLoS = losTarget + 1.2;
    const curLoS = () => calcFleetLoS33(result.map((s) => cloneShipForSortie(s)), hqLevel, mapDef.losCn);
    const ddLookoutFirst = () => result.slice().sort((a, b) => hasLookout(b) - hasLookout(a));
    // New flow only: surface steps run BEFORE carriers, so they must not strip gear a profile placed on purpose
    // (review P2-b: AACI 高射装置, night-aux lookout / searchlight / star shell, ASW, anti-installation, torpedo cut-in).
    const isProtectedDDGear = (e) => !!e && (e.type2 === ETYPE.AAFD || e.type2 === ETYPE.LOOKOUT || e.type2 === ETYPE.SEARCHLIGHT
      || e.type2 === ETYPE.LARGE_SEARCHLIGHT || e.type2 === ETYPE.STAR_SHELL || e.type2 === ETYPE.SONAR || e.type2 === ETYPE.LARGE_SONAR
      || e.type2 === ETYPE.DEPTH_CHARGE || e.type2 === ETYPE.TORPEDO || isAntiInstallGear(e) || aaciKitItems.has(e)); // (Wave 52: AACI kit)
    // Effective small-radar LoS for comparisons (LoS33 counts 1.25 x sqrt(star) for small radars; review P1-a)
    const radarLos = (e) => (e ? (e.los || 0) + (e.type2 === ETYPE.SMALL_RADAR ? 1.25 * Math.sqrt(e.lv || 0) : 0) : -1);
    const stepA0 = () => {
      if (curLoS() < targetLoS) {
        // Step A0: Carrier Recon (Saiun / Type 2 Recon, max 1 per fleet) on smallest non-fighter slot
        if (!result.some((sh) => sh.equips.some(isCarrierReconEq))) {
          const reconSlots = carrierSlots
            .filter((cs) => cs.cap > 0)
            .slice()
            .sort((a, b) => a.cap - b.cap);
          for (const cs of reconSlots) {
            if (curLoS() >= targetLoS) break;
            const eq = cs.ship.equips[cs.slotIdx];
            // Never overwrite a fighter, an existing carrier recon, or the night-carrier kit (NOAP / night planes)
            if (eq && (eq.type2 === ETYPE.FIGHTER || isCarrierReconEq(eq) || isNoapEq(eq) || isNightPlaneEq(eq))) continue;
            // ...nor the carrier's last attack plane (a recon there would leave her unable to shell / airstrike)
            const isBomberSlot = (e) => e && (e.type2 === ETYPE.DIVE_BOMBER || e.type2 === ETYPE.TORP_BOMBER || e.type2 === ETYPE.JET_FIGHTER_BOMBER);
            if (isBomberSlot(eq) && cs.ship.equips.filter(isBomberSlot).length <= 1) continue;
            const rec = takeBest(cs.ship, isCarrierReconEq, (e) => (e.los || 0) * 10 + (e.acc || 0) * 2);
            if (rec) {
              if (eq) eq._used = false;
              cs.ship.equips[cs.slotIdx] = rec;
              break;
            }
          }
        }
      }
    };
    const stepA1 = () => {
      if (curLoS() < targetLoS) {
        // Step A1: put at most 1 Large/Small Radar on a small carrier slot (<=10 planes) of a carrier without radar
        for (const cs of carrierSlots.slice().sort((a, b) => a.cap - b.cap)) {
          if (curLoS() >= targetLoS) break;
          if (cs.cap > 10) continue;
          if (cs.ship.equips.some(isRadarEq)) continue;
          const eq = cs.ship.equips[cs.slotIdx];
          if (eq && (eq.type2 === ETYPE.FIGHTER || isRadarEq(eq) || isCarrierReconEq(eq) || isNoapEq(eq) || isNightPlaneEq(eq))) continue;
          const rad = takeBest(cs.ship, isRadarEq, (e) => e.los * 10 + e.acc * 3);
          if (rad) {
            if (eq) eq._used = false;
            cs.ship.equips[cs.slotIdx] = rad;
          }
        }
      }
    };
    const stepA2 = () => {
      if (curLoS() < targetLoS) {
        // Step A2: if still short, give a 1st radar to a carrier without radar that has a redundant bomber slot (>=3 bombers),
        // preferring a slot that preserves DB+TB CVCI and has the smallest plane count / lowest LoS / weakest stat
        const isBomber = (e) => e && (e.type2 === ETYPE.DIVE_BOMBER || e.type2 === ETYPE.TORP_BOMBER);
        const redundantSlots = carrierSlots
          .filter((cs) => {
            if (cs.ship.equips.some(isRadarEq)) return false;
            const eq = cs.ship.equips[cs.slotIdx];
            if (!isBomber(eq) || isNightPlaneEq(eq)) return false;
            return cs.ship.equips.filter(isBomber).length >= 3;
          })
          .sort((a, b) => {
            const ea = a.ship.equips[a.slotIdx];
            const eb = b.ship.equips[b.slotIdx];
            const keepCvciA = a.ship.equips.filter((e, i) => i !== a.slotIdx && e && e.type2 === ea.type2).length >= 1 ? 0 : 1;
            const keepCvciB = b.ship.equips.filter((e, i) => i !== b.slotIdx && e && e.type2 === eb.type2).length >= 1 ? 0 : 1;
            return (keepCvciA - keepCvciB)
              || (a.cap - b.cap)
              || ((ea.los || 0) - (eb.los || 0))
              || (Math.max(ea.bomb || 0, ea.torp || 0) - Math.max(eb.bomb || 0, eb.torp || 0));
          });
        for (const cs of redundantSlots) {
          if (curLoS() >= targetLoS) break;
          if (cs.ship.equips.some(isRadarEq)) continue;
          const eq = cs.ship.equips[cs.slotIdx];
          const rad = takeBest(cs.ship, isRadarEq, (e) => e.los * 10 + e.acc * 3);
          if (rad) {
            if (eq) eq._used = false;
            cs.ship.equips[cs.slotIdx] = rad;
          }
        }
      }
    };
    const stepB = () => {
      if (curLoS() < targetLoS) {
        // Step B: put Small Radar (13号电探) on 3-slot DD's 3rd slot (keeps 2 main guns for Night DA!)
        if (legacyLoS) {
          for (const s of result) {
            if (curLoS() >= targetLoS) break;
            if (s.stype !== STYPE.DD || s.slotCount < 3) continue;
            const cur3 = s.equips[2];
            if ((cur3 && cur3.type2 === ETYPE.SMALL_RADAR) || aaciKitItems.has(cur3)) continue; // (Wave 52: AACI kit item kept)
            const rad = takeBest(s, (e) => e.type2 === ETYPE.SMALL_RADAR, (e) => e.los * 10 + e.acc * 4, 2);
            if (rad) {
              if (cur3) cur3._used = false;
              s.equips[2] = rad;
            }
          }
          return;
        }
        for (const s of ddLookoutFirst()) {
          if (curLoS() >= targetLoS) break;
          if (s.stype !== STYPE.DD || s.slotCount < 3) continue;
          const cur3 = s.equips[2];
          if (isProtectedDDGear(cur3)) continue;
          // an existing small radar may be replaced by a higher-LoS one (old flow: a 13号 could never become a 22号改四)
          const curRadLos = cur3 && cur3.type2 === ETYPE.SMALL_RADAR ? radarLos(cur3) : -1;
          const before = curLoS();
          const rad = takeBest(s, (e) => e.type2 === ETYPE.SMALL_RADAR && radarLos(e) > curRadLos, (e) => radarLos(e) * 10 + e.acc * 4, 2);
          if (!rad) continue;
          s.equips[2] = rad;
          if (curLoS() > before) { if (cur3) cur3._used = false; } else { s.equips[2] = cur3; rad._used = false; }
        }
      }
    };
    const stepC = () => {
      if (curLoS() < targetLoS) {
        // Step C: only if still short, give CL/CA a 2nd Seaplane Recon
        for (const s of result) {
          if (curLoS() >= targetLoS) break;
          if (s.stype !== STYPE.CL && s.stype !== STYPE.CA && s.stype !== STYPE.CAV) continue;
          if (!legacyLoS && isProtectedDDGear(s.equips[1])) continue; // new flow: keep ASW / night-aux / AACI gear in slot 2
          const recon = takeBest(s, (e) => e.type2 === ETYPE.SEAPLANE_RECON, (e) => e.los * 10 + e.acc * 2, 1);
          if (recon && s.slotCount >= 2) {
            if (s.equips[1]) s.equips[1]._used = false;
            s.equips[1] = recon;
          }
        }
      }
    };
    const stepD = () => {
      if (curLoS() < targetLoS) {
        // Step D: put 13号电探 / 探照灯 on a 2-slot DD's 2nd slot if still short
        for (const s of result) {
          if (curLoS() >= targetLoS) break;
          if (s.stype !== STYPE.DD) continue;
          if (s.equips.some((e) => e && (e.type2 === ETYPE.SMALL_RADAR || e.type2 === ETYPE.SEARCHLIGHT))) continue;
          if (!legacyLoS && isProtectedDDGear(s.equips[s.slotCount - 1])) continue;
          const rad = takeBest(s, (e) => e.type2 === ETYPE.SMALL_RADAR || e.type2 === ETYPE.SEARCHLIGHT, (e) => e.los * 10, s.slotCount - 1);
          if (rad && s.slotCount >= 2) {
            if (s.equips[s.slotCount - 1]) s.equips[s.slotCount - 1]._used = false;
            s.equips[s.slotCount - 1] = rad;
          }
        }
      }
    };
    const stepE = () => {
      if (curLoS() < targetLoS) {
        // Step E (last resort): allow an extra radar on a small carrier slot ONLY if surface LoS still falls short
        // Prefer carriers without a radar first before ever placing a 2nd radar on a carrier
        const lastResortSlots = carrierSlots
          .filter((cs) => cs.cap <= 10)
          .sort((a, b) => {
            const hasA = a.ship.equips.some(isRadarEq) ? 1 : 0;
            const hasB = b.ship.equips.some(isRadarEq) ? 1 : 0;
            return (hasA - hasB) || (a.cap - b.cap);
          });
        for (const cs of lastResortSlots) {
          if (curLoS() >= targetLoS) break;
          const eq = cs.ship.equips[cs.slotIdx];
          if (eq && (eq.type2 === ETYPE.FIGHTER || isRadarEq(eq) || isCarrierReconEq(eq) || isNoapEq(eq) || isNightPlaneEq(eq))) continue;
          const rad = takeBest(cs.ship, isRadarEq, (e) => e.los * 10 + e.acc * 3);
          if (rad) {
            if (eq) eq._used = false;
            cs.ship.equips[cs.slotIdx] = rad;
          }
        }
      }
    
    };
    const stepS = () => {
      // Wave 46b: submarines (sub-only / sub-heavy fleets such as 6-1 had no LoS source at all): an SSV plane slot takes the best
      // seaplane recon, then a sub without a sub radar trades its weakest torpedo slot for one. Kept: the opening midget of a sub
      // below Lv 10, an amphibious tank, a late torpedo that is the ship's only one (its night CI needs it); a second late torpedo
      // may go (late torpedo + radar is a CI as well).
      if (curLoS() >= targetLoS) return;
      for (const s of result) {
        if (curLoS() >= targetLoS) break;
        if (s.stype !== STYPE.SSV) continue;
        for (let k = 0; k < s.slotCount; k++) {
          if (curLoS() >= targetLoS) break;
          if (!((s.slotPlanes || [])[k] > 0)) continue;
          const eq = s.equips[k];
          if (eq && eq.type2 === ETYPE.SEAPLANE_RECON) continue;
          if (eq && EA.isMidgetSub(eq) && (s.lv || 0) < 10) continue;
          const rec = takeBest(s, (e) => e.type2 === ETYPE.SEAPLANE_RECON, (e) => (e.los || 0) * 10 + (e.acc || 0) * 2);
          if (rec) { if (eq) eq._used = false; s.equips[k] = rec; }
        }
      }
      for (const s of result) {
        if (curLoS() >= targetLoS) break;
        if (!EA.SUB_STYPES.has(s.stype) || s.equips.some(EA.isSubRadar) || (s.exEquip && EA.isSubRadar(s.exEquip))) continue;
        const lateN = s.equips.filter(EA.isLateSubTorp).length;
        let worst = -1, worstSc = Infinity;
        s.equips.forEach((e, k) => {
          if (!e || ((s.slotPlanes || [])[k] > 0 && s.stype === STYPE.SSV && e.type2 === ETYPE.SEAPLANE_RECON)) return;
          if (EA.isAmpTank(e) || (EA.isMidgetSub(e) && (s.lv || 0) < 10) || (EA.isLateSubTorp(e) && lateN < 2)) return;
          if (!(e.type2 === ETYPE.TORPEDO || e.type2 === ETYPE.SS_TORP || EA.isMidgetSub(e))) return;
          const sc = (e.torp || 0) * 10 + (EA.isLateSubTorp(e) ? 1000 : 0);
          if (sc < worstSc) { worstSc = sc; worst = k; }
        });
        const k = worst >= 0 ? worst : s.equips.findIndex((e) => !e);
        if (k < 0) continue;
        const rad = takeBest(s, EA.isSubRadar, (e) => (e.los || 0) * 10 + (e.eva || 0));
        if (rad) { if (s.equips[k]) s.equips[k]._used = false; s.equips[k] = rad; }
      }
    };
    // Default: surface ships (DD radar, CL/CA 2nd recon, 2-slot DD radar) before carriers; legacy: carriers first.
    // (Wave 46b: subs after the surface ships, before the carriers -- a sub fleet has nothing else)
    const order = legacyLoS ? [stepA0, stepA1, stepA2, stepB, stepC, stepD, stepS, stepE] : [stepB, stepC, stepD, stepS, stepA0, stepA1, stepA2, stepE];
    for (const step of order) step();
    if (!legacyLoS) {
      // Surplus reclaim: give each carrier radar / carrier recon slot back to the best attack plane while Cn LoS stays >= target
      // (lowest-LoS item first). Never touches profile-requested tiny-slot radar / Saiun.
      const isReclaimable = (e) => e && !aaciKitItems.has(e) && ((isRadarEq(e) && !profile.preferRadarOnTiny)
        || (isCarrierReconEq(e) && !profile.preferSaiun && (e.aa || 0) < 3)); // fighter-recon (Fulmar etc.) keeps its air power
      const reclaim = carrierSlots
        .filter((cs) => cs.cap > 0 && isReclaimable(cs.ship.equips[cs.slotIdx]))
        .sort((a, b) => ((a.ship.equips[a.slotIdx].los || 0) - (b.ship.equips[b.slotIdx].los || 0)) || (a.cap - b.cap));
      for (const cs of reclaim) {
        const s = cs.ship;
        const old = s.equips[cs.slotIdx];
        const others = s.equips.filter((e, i) => i !== cs.slotIdx && e);
        const hasTB = others.some((e) => e.type2 === ETYPE.TORP_BOMBER);
        const hasDB = others.some((e) => e.type2 === ETYPE.DIVE_BOMBER);
        const dbOk = (e) => e.type2 === ETYPE.DIVE_BOMBER && (!cvAntiInstall || ANTI_INSTALL_DB_IDS.has(e.id));
        const tbOk = (e) => e.type2 === ETYPE.TORP_BOMBER;
        const score = (e) => Math.max(e.torp || 0, e.bomb || 0) * 10 + (e.alv || 0) * 8 + (e.aa || 0) * 3 + calcEquipFitScoreBonus(s, e);
        const aswOk = (e) => ((e.type2 === ETYPE.TORP_BOMBER || e.type2 === ETYPE.DIVE_BOMBER) && (e.asw || 0) >= 7) || e.type2 === ETYPE.ASW_PATROL || e.type2 === ETYPE.AUTOGYRO;
        // Candidate planes in preference order (ASW plane for an antiSub CVL, then the missing CVCI type, then any attack plane);
        // the first one that keeps Cn LoS >= target wins (live 2-5: the top-scored 0-LoS dive bomber failed the LoS check
        // while a LoS-1 torpedo bomber passed, so the carrier kept a surplus radar, -2.6pp boss kill).
        const tiers = [
          ...(antiSubMode && s.stype === STYPE.CVL ? [[aswOk, (e) => (e.asw || 0) * 10 + (e.torp || 0) * 4 + (e.alv || 0) * 2]] : []),
          ...(!hasTB && !cvAntiInstall ? [[tbOk, score]] : []),
          ...(!hasDB ? [[dbOk, score]] : []),
          [(e) => tbOk(e) || dbOk(e), score],
        ];
        let placed = false;
        for (const [pred, sc] of tiers) {
          const seenKey = new Set();
          const cands = pool.filter((e) => !e._used && canEquip(s, e) && pred(e))
            .sort((a, b) => sc(b) - sc(a))
            .filter((e) => { const k = `${e.id}:${e.lv || 0}:${e.alv || 0}`; if (seenKey.has(k)) return false; seenKey.add(k); return true; })
            .slice(0, 12);
          for (const plane of cands) {
            plane._used = true;
            s.equips[cs.slotIdx] = plane;
            if (curLoS() >= targetLoS) { old._used = false; placed = true; roleOf.set(plane, { ship: s, pred, scoreFn: sc }); break; }
            s.equips[cs.slotIdx] = old;
            plane._used = false;
          }
          if (placed) break;
        }
      }
      // Freed surface radars upgrade DD small radars (lookout-carrying DDs first: night evasion +10 needs radar LoS >= 5)
      for (const s of ddLookoutFirst()) {
        if (s.stype !== STYPE.DD || s.slotCount < 3) continue;
        const cur3 = s.equips[2];
        if (!cur3 || cur3.type2 !== ETYPE.SMALL_RADAR || aaciKitItems.has(cur3)) continue; // (Wave 52: AACI kit radar kept)
        const before = curLoS();
        const up = takeBest(s, (e) => e.type2 === ETYPE.SMALL_RADAR && radarLos(e) > radarLos(cur3), (e) => radarLos(e) * 10 + e.acc * 4, 2);
        if (!up) continue;
        s.equips[2] = up;
        if (curLoS() >= before) cur3._used = false; else { s.equips[2] = cur3; up._used = false; }
      }
      lookoutRadarSwap = () => {
        // Same items, better placement: a lookout-carrying DD swaps its lower-LoS small radar with another DD's (fleet LoS unchanged)
        const ddR = result.filter((s) => s.stype === STYPE.DD && s.slotCount >= 3 && s.equips[2] && s.equips[2].type2 === ETYPE.SMALL_RADAR
          && !aaciKitItems.has(s.equips[2])); // (Wave 52: an AACI kit radar stays)
        for (const a of ddR.filter((s) => hasLookout(s))) {
          const donor = ddR.filter((s) => !hasLookout(s) && radarLos(s.equips[2]) > radarLos(a.equips[2]) && canEquip(a, s.equips[2], 2) && canEquip(s, a.equips[2], 2))
            .sort((x, y) => radarLos(y.equips[2]) - radarLos(x.equips[2]))[0];
          if (!donor) continue;
          const before = curLoS();
          const t = a.equips[2]; a.equips[2] = donor.equips[2]; donor.equips[2] = t;
          if (curLoS() < before - 1e-9) { donor.equips[2] = a.equips[2]; a.equips[2] = t; } // visible / star bonuses differ: undo
        }
      };
      lookoutRadarSwap();
    }
  }

  const fleetLoSNow = () => calcFleetLoS33(result.map((x) => cloneShipForSortie(x)), hqLevel, mapDef.losCn);
  // 4b. Wave 61: transport gauge, objective 'tp' (profile.tpTarget = the fleet's static TP_S target, transport.js): TP gear goes
  //     into the slots cheapest to give up (EA.planTpPlacements). After the LoS top-up, so a placement that would push the route
  //     LoS below its target (or lower it further when already below) is refused; before the same-kind pass (TP items are never
  //     reassigned) and the auxiliary-ship fill (LHA / AO / AS slots still empty here take landing craft at no cost). Profiles
  //     without tpTarget (every run except --obj tp on a transport map): nothing runs.
  if (profile.tpTarget != null && TR.isTpGauge(mapDef)) applyTpTarget(Number(profile.tpTarget));
  // 5. Fighter trim (audit 2026-11-30): fighters are allocated BEFORE attack planes, so the air target is reached without the
  //     attack planes' own air power (proficiency / AA) and surplus fighters stay (7-2-2: 6 fighters + 2 attack planes; one
  //     fighter -> torpedo bomber +3.5pp S). Replace fighters (weakest contribution first) by the best attack plane while the
  //     air target still holds; each carrier keeps >= 1 fighter (FBA cut-in), night fighters / jets are never touched.
  //     Runs LAST (review P2-1): earlier, the LoS top-up could still swap an attack plane for a radar after a trim that left
  //     zero AP margin. On LoS-gated fleets a swap that would push Cn LoS below target is undone as well.
  if (airTarget > 0 && !antiSubMode && !profile.noFighterTrim) {
    const isFtr = (e) => e && e.type2 === ETYPE.FIGHTER && !isNightPlaneEq(e);
    const ftrSlots = carrierSlots
      .filter((cs) => isFtr(cs.ship.equips[cs.slotIdx]))
      .map((cs) => ({ cs, ap: calcSlotAirPower(cs.ship.equips[cs.slotIdx], cs.cap, false) }))
      .sort((a, b) => a.ap - b.ap || a.cs.cap - b.cs.cap);
    for (const { cs } of ftrSlots) {
      const s = cs.ship;
      if (s.equips.filter(isFtr).length <= 1) continue;
      if (cs.cap <= 0) continue;
      const old = s.equips[cs.slotIdx];
      const others = s.equips.filter((e, i) => i !== cs.slotIdx && e);
      const hasTB = others.some((e) => e.type2 === ETYPE.TORP_BOMBER);
      const hasDB = others.some((e) => e.type2 === ETYPE.DIVE_BOMBER);
      const dbOk = (e) => e.type2 === ETYPE.DIVE_BOMBER && (!cvAntiInstall || ANTI_INSTALL_DB_IDS.has(e.id));
      const tbOk = (e) => e.type2 === ETYPE.TORP_BOMBER;
      const score = (e) => Math.max(e.torp || 0, e.bomb || 0) * 10 + (e.alv || 0) * 8 + (e.aa || 0) * 3 + calcEquipFitScoreBonus(s, e);
      const los0 = needsLoS ? fleetLoSNow() : 0;
      s.equips[cs.slotIdx] = null;
      const plane = (!hasTB && !cvAntiInstall ? takeBest(s, tbOk, score) : null)
        || (!hasDB ? takeBest(s, dbOk, score) : null)
        || takeBest(s, (e) => tbOk(e) || dbOk(e), score);
      if (!plane) { s.equips[cs.slotIdx] = old; continue; }
      s.equips[cs.slotIdx] = plane;
      const losBad = needsLoS && (() => { const l1 = fleetLoSNow(); return l1 < los0 - 1e-9 && l1 < losTarget + 1.2; })();
      if (calcCurrentAP() >= airTarget && !losBad) {
        old._used = false;
      } else {
        s.equips[cs.slotIdx] = old;
        plane._used = false;
      }
    }
  }

  // Preserve exact slotCount length with null placeholders so carrier slotPlanes indices NEVER shift!
  for (const s of result) {
    while (s.equips.length < s.slotCount) s.equips.push(null);
    if (s.equips.length > s.slotCount) s.equips = s.equips.slice(0, s.slotCount);
  }

  // Canonicalize carrier slots: never leave a non-aircraft item (e.g. radar) in a larger plane slot than an aircraft!
  for (const s of result) {
    if (s.stype !== STYPE.CV && s.stype !== STYPE.CVL && s.stype !== STYPE.CVB) continue;
    const planes = s.slotPlanes || [];
    for (let a = 0; a < s.equips.length; a++) {
      const ea = s.equips[a];
      if (!ea || isAircraftEq(ea)) continue;
      let bestB = -1;
      for (let b = 0; b < s.equips.length; b++) {
        if (a === b) continue;
        const eb = s.equips[b];
        if (!eb || !isAircraftEq(eb)) continue;
        if ((planes[b] || 0) < (planes[a] || 0)) {
          if (bestB < 0 || (planes[b] || 0) < (planes[bestB] || 0)) bestB = b;
        }
      }
      if (bestB >= 0) {
        s.equips[a] = s.equips[bestB];
        s.equips[bestB] = ea;
      }
    }
  }
  // Wave 52 (geminireview §35-B): table-driven AACI kit (profile.aaci, step 3e above), any ship type, only when this fleet's
  // route can meet enemy aircraft (exCtx.air). EA.aaciKitsFor lists, per ship, the kits of every AACI kind it is eligible for
  // (engine table #1-#53) from the free items, keeping the ship's matching items and giving up its cheapest slots; the kit with
  // the largest gain of the fleet's expected AACI value (one AACI per stage: a second kit adds little) is applied -- one per
  // fleet. A kit that would break an air target the fleet met is skipped (next best; an unmet target is left to Monte Carlo).
  // profile.aaci === 'los' (LoS-gated route): kits never give up an item with LoS (aaciKitsFor protect) and a kit that still
  // lowers the fleet LoS below min(LoS before the kit, the LoS target) is skipped (the plain variant lets the LoS top-up below
  // make up for a lost seaplane / radar, which it cannot always do). Kit items take a role = their AACI
  // predicate (the same-kind pass can only trade them for items that still complete the kit) and join aaciKitItems (the LoS
  // top-up never strips them). Monte Carlo judges the profile against the others.
  // Wave 59 (§40): profile.aaciMulti -> kits on up to AACI_MULTI.maxShips ships (each next one gaining >= AACI_MULTI.minGain);
  // a single kit otherwise (the loop's first pass is the pre-Wave-59 search, unchanged)
  function applyAaciKit() {
    const done = new Set();
    for (let k = 0; k < (profile.aaciMulti ? AACI_MULTI.maxShips : 1); k++) {
      const s = applyOneAaciKit(done, k === 0 ? -Infinity : AACI_MULTI.minGain);
      if (!s) break;
      done.add(s);
    }
  }
  function applyOneAaciKit(done, minGain) {
    const multi = !!profile.aaciMulti;
    const subsRoute = multi && !!exCtx.subs;
    const reserved = new Set(profile.reservedUids || []);
    const free = pool.filter((e) => !e._used && !reserved.has(e._uid));
    const exOpenOf = (s) => jointEx && exShips.includes(s);
    const lists = result.map((s) => EA.aaciListOf(s, s.equips, s.exEquip || null));
    const losGuard = profile.aaci === 'los' && needsLoS;
    const oaswOf = (s) => canOASW(cloneShipForSortie(s, false));
    const all = [];
    result.forEach((s, si) => {
      if (done.has(s)) return;
      const kits = EA.aaciKitsFor(s, {
        held: s.equips, ex: s.exEquip || null, exOpen: exOpenOf(s), free, antiSub: !!antiSubMode || subsRoute,
        ...(losGuard ? { protect: (e) => (e.los || 0) > 0 } : {}), // ('los': items with LoS stay)
        others: lists.filter((_, j) => j !== si), selfPos: si,
        canSlot: (e, k) => (k === 'ex' ? EA.exItemAllowed(s, e, exCtx) : canEquip(s, e, k)),
      });
      for (const kit of kits.slice(0, 3)) if (kit.gain >= minGain) all.push({ s, si, kit, oasw: subsRoute && oaswOf(s) });
    });
    all.sort((a, b) => b.kit.gain - a.kit.gain || a.kit.cost - b.kit.cost || a.si - b.si);
    const ap0 = airTarget > 0 ? calcCurrentAP() : 0;
    const losNow = () => calcFleetLoS33(result.map((x) => cloneShipForSortie(x)), hqLevel, mapDef.losCn);
    const los0 = losGuard ? losNow() : 0;
    for (const { s, kit } of all.slice(0, 8)) {
      const prevMain = s.equips.slice();
      const prevEx = s.exEquip || null;
      for (const ch of kit.changes) { if (ch.from) ch.from._used = false; ch.to._used = true; }
      s.equips = kit.main.slice();
      if (kit.ex !== prevEx) s.exEquip = kit.ex;
      if ((airTarget > 0 && ap0 >= airTarget && calcCurrentAP() < airTarget) || (losGuard && losNow() < Math.min(los0, losTarget + 1.2) - 1e-9)
        || (all.find((x) => x.kit === kit).oasw && !oaswOf(s))) { // (Wave 59 multi mode, sub route: the ship keeps its opening ASW)
        for (const ch of kit.changes) { ch.to._used = false; if (ch.from) ch.from._used = true; }
        s.equips = prevMain;
        s.exEquip = prevEx;
        aaciStats.rejected++;
        continue;
      }
      for (const ch of kit.changes) if (ch.from) roleOf.delete(ch.from);
      for (const x of [...kit.kept, ...kit.placed]) {
        const pred = EA.aaciPred(x.pred);
        const scoreFn = (e) => EA.genericKindScore(s, e);
        const it = x.pos === 'ex' ? s.exEquip : s.equips[x.pos];
        if (it) aaciKitItems.add(it);
        if (x.pos === 'ex') {
          if (jointEx) exRoles.set(s, { pred: (e) => pred(e) && EA.exItemAllowed(s, e, exCtx), scoreFn });
        } else if (it) roleOf.set(it, { ship: s, pred, scoreFn });
      }
      aaciStats.applied++;
      if (Array.isArray(profile._aaciTrace)) {
        profile._aaciTrace.push({ ship: s.name, id: kit.id, gain: kit.gain,
          changes: kit.changes.map((ch) => ({ slot: ch.pos, from: ch.from ? ch.from.name || ch.from.id : null, to: ch.to.name || ch.to.id })) });
      }
      return s;
    }
    return null;
  }
  // §92 B (geminireview3 §92-5), step 3f: the spare plane rows of the non-carriers take fighters up to the highest air line the
  // fleet can reach (EA.fleetAirRows: core kept -- main guns, the spotting seaplane, AP / type 3 shell, midget, route / TP gear, the
  // AACI kit, night auxiliaries, radars where the route counts them, the 伊勢型改二 cut-in pair for an AS line --, core items moved
  // to the smallest plane slots; EA.fleetAirFill: rows by tier / cost / planes, each the free fighter with the most slot air power).
  // Lines: profile.airLevel -> that level only, as far as the rows go; else the air target (AS, or what aimASPlus / airScale /
  // airTarget make it), AS, parity, denial at or below it -- the first one reachable (one already met: nothing). The engine sums
  // every ship's fighters (combat.js calcFleetAirPower) and spotting / the Ise cut-ins fire at AS only; a 0-carrier fleet that
  // crosses a line this way gains a lot (synthetic 6-5 with two land bases: 伊勢改二 / 日向改二 one 烈風 each in the 22 / 12-plane
  // slot, the AP shell moved to the small slot, boss S 22.4 -> 32.8%). LoS-gated routes: a placement that takes the fleet LoS
  // below min(LoS before, target + 1.2) is undone. Each fighter gets the carrier fighter role (the same-kind pass and the plane
  // permutation treat carrier and battleship fighters as one kind); displaced items go back to the pool.
  // profile.fleetAir: absent = on when the fleet holds a hull able to carry a free day fighter (EA.fleetAirHull -- 伊勢改二 /
  // 日向改二 / a fighter-capable LHA; none on the benchmark ports or the fixture), day fighters only; true = every non-carrier plane
  // row, seaplane fighters too; false = off (the loadout before). profile._fleetAirTrace (array): what was placed.
  function applyFleetAir() {
    const spf = profile.fleetAir === true;
    const kindOk = (e) => EA.isFleetAirCarrierFighter(e) || (spf && e.type2 === ETYPE.SEAPLANE_FIGHTER); // (night fighters too: §92 KCNav follow-up)
    const free = pool.filter((e) => !e._used && kindOk(e));
    if (!free.length) return;
    const isCv = (s) => s.stype === STYPE.CV || s.stype === STYPE.CVL || s.stype === STYPE.CVB;
    const hulls = result.map((s, si) => ({ s, si })).filter(({ s }) => !isCv(s) && (s.slotPlanes || []).some((p) => p > 0));
    if (!spf && !hulls.some(({ s }) => EA.fleetAirHull(s, free))) return;
    const E = routeMaxEnemyAirPower(baseShips, mapDef, hqLevel, profile.gaugePhase || 'all', !!profile.assumeHqSub, profile.routeChoices, profile.lbasFpScale || null, profile.gaugeLeft != null ? profile.gaugeLeft : null);
    if (!(E > 0)) return;
    const asT = Math.ceil(Math.ceil(E * 1.5) * 1.15); // (estimateRouteAirTarget's AS target)
    const lines = airLevel ? [{ tag: airLevel, T: airTarget }]
      : [{ tag: 'target', T: airTarget }, { tag: 'as', T: asT }, { tag: 'parity', T: airLevelTarget('parity', E) }, { tag: 'denial', T: airLevelTarget('denial', E) }]
        .filter((l) => l.T > 0 && l.T <= airTarget).filter((l, i, a) => a.findIndex((x) => x.T === l.T) === i).sort((a, b) => b.T - a.T);
    const routeRadars = /\bradarShips\b/.test(String(mapDef && mapDef.route));
    const rowsFor = (iseKeep) => hulls.map(({ s, si }) => ({ si, ship: s, ...EA.fleetAirRows(s, s.equips, (x) => x, { routeRadars, antiSub: !!antiSubMode, kit: touchHeld.size ? new Set([...aaciKitItems, ...touchHeld]) : aaciKitItems, iseKeep }) })); // (merged-code review: + the touch refit's items)
    const allow = (ship, e, k) => kindOk(e) && canEquip(ship, e, k);
    const losNow = () => calcFleetLoS33(result.map((x) => cloneShipForSortie(x)), hqLevel, mapDef.losCn);
    const losNeed = needsLoS ? Math.min(losNow(), losTarget + 1.2) - 1e-9 : 0;
    const base = calcCurrentAP();
    for (const L of lines) {
      const ships = rowsFor(L.T >= asT);
      const withPlan = (pl, fn) => {
        const saved = new Map();
        for (const p of pl) {
          if (!saved.has(p.si)) { saved.set(p.si, result[p.si].equips); result[p.si].equips = ships.find((x) => x.si === p.si).arranged.slice(); }
          result[p.si].equips[p.k] = p.token;
        }
        try { return fn(); } finally { for (const [si, eq] of saved) result[si].equips = eq; }
      };
      const r = EA.fleetAirFill(ships, free, base, [L], (x) => x, { allow, bestEffort: !!airLevel, ...(needsLoS ? { losOk: (pl) => withPlan(pl, losNow) >= losNeed } : {}) });
      if (!r) continue;
      const touched = new Set();
      for (const p of r.placements) {
        const s = result[p.si];
        if (!touched.has(p.si)) { touched.add(p.si); s.equips = ships.find((x) => x.si === p.si).arranged.slice(); }
        const old = s.equips[p.k];
        if (old) { old._used = false; roleOf.delete(old); }
        s.equips[p.k] = p.token;
        p.token._used = true;
        roleOf.set(p.token, p.token.type2 === ETYPE.FIGHTER
          ? { ship: s, pred: (e) => e.type2 === ETYPE.FIGHTER, scoreFn: (e) => e.aa * 10 + e.alv * 6 + e.lv * 2 } // (Step 2's carrier fighter role)
          : { ship: s, pred: (e) => e.type2 === ETYPE.SEAPLANE_FIGHTER, scoreFn: (e) => (e.aa || 0) * 10 + (e.alv || 0) * 6 + (e.lv || 0) * 2 });
      }
      if (r.placements.length) permutePlanes();
      if (Array.isArray(profile._fleetAirTrace)) {
        profile._fleetAirTrace.push({ E, line: r.line, T: L.T, base, ap: calcCurrentAP(), short: !!r.short,
          placements: r.placements.map((p) => ({ ship: result[p.si].name, slot: p.k, item: p.token.name, from: p.cur ? p.cur.name : null })) });
      }
      return;
    }
  }
  // 6. Wave 34: same-kind reassignment pass (removes greedy-order losses, see equipAssign.js). Per kind (type2 of the held
  //    item): the slots holding it + the free items of that kind -> maximum-weight assignment, each slot scored by its own
  //    takeBest role (scoreFn; allowed only if its pred and canEquip hold). Strict improvements only (ties keep the greedy
  //    result); reserved (LBAS) / exEquip items never move; slots without a role on that very ship (direct placements, the
  //    cross-DD radar swap) stay fixed. A kind's change is undone if it would break an air / LoS target the greedy met.
  //    The legacy-LoS re-run below runs the same pass (recursive call); the requireEquip repair comes after it.
  //    (Wave 35: the still-empty opened ex slots are filled from the leftovers first, phase 2.)
  if (jointEx) exPhase2();
  for (const s of result) if (fifthHull(s)) fifthFill(s, false); // (Wave 89: the rest of the fifth-slot filler, before the same-kind pass)
  for (const s of ddLate) {
    EA.fillEmptySlots(s, s.equips, (x) => x, (pred, sc) => takeBest(s, pred, sc), { antiSub: !!antiSubMode, antiInstall: !!antiInstallMode, exItem: s.exEquip || null, ...EA.keepDACtx(s) })
      .forEach((t, k) => { s.equips[k] = t; });
  }
  //    profile.noEquipReassign (tests / diagnostics) keeps the plain greedy; profile._reassignTrace (array) records each applied kind.
  const traceStart = Array.isArray(profile._reassignTrace) ? profile._reassignTrace.length : 0;
  if (!profile.noEquipReassign) {
    const nChanged = reassignSameKind();
    reassignStats.calls++;
    if (nChanged > 0) {
      reassignStats.changed++;
      reassignStats.slots += nChanged;
      if (lookoutRadarSwap) lookoutRadarSwap();
    }
  }
  // 7. Wave 39 (geminireview §28 RC2): OASW-threshold-aware ASW allocation (EA.oaswAssignment), after the same-kind pass so that
  //    pass can never undo a threshold gain. Changes only on a strict gain in conditional OASW ships (engine-verified; an air /
  //    LoS target the fleet met is kept). profile.noOaswRepair (tests / A/B) skips it.
  if (antiSubMode && aswBranchShips.size && !profile.noOaswRepair) oaswRepair();
  // 8. Wave 41 (geminireview §29-2): auxiliary ships (AR / AS / AO / LHA) had no branch above and sortied bare. Their empty main
  //    slots are filled last, from leftovers only, with plain combat / defence items (EA.auxFallbackAllowed: no routing / one-per-
  //    fleet gear; radars only when the route does not count radar ships; ASW gear only on anti-sub maps). Fleets without an
  //    auxiliary ship are unchanged. profile.noAuxFallback (tests) skips it.
  //    Wave 42 (Part B): capability-aware loadouts (EA.auxLoadout: 明石 flagship -> repair facilities for anchorage repair, plane
  //    slots -> ASW aircraft / air power / recon by need, 0-plane slots -> recon only for a LoS shortfall, else plain items);
  //    still last and from leftovers only. profile.noRepairFacility: no facility on a flagship 明石.
  if (!profile.noAuxFallback && result.some((s) => EA.AUX_FALLBACK_STYPES.has(s.stype))) {
    const auxCtx = {
      antiSub: !!antiSubMode, subs: seaCtx.subs, radarsOk: !/\bradarShips\b/.test(String(mapDef && mapDef.route)), fleetSize: result.length,
      noRepairFacility: !!profile.noRepairFacility,
      airShort: () => airTarget > 0 && calcCurrentAP() < airTarget,
      losShort: () => needsLoS && calcFleetLoS33(result.map((x) => cloneShipForSortie(x)), hqLevel, mapDef.losCn) < losTarget + 1.2,
    };
    result.forEach((s, fi) => {
      if (!EA.AUX_FALLBACK_STYPES.has(s.stype)) return;
      EA.auxLoadout(s, { ...auxCtx, fleetIdx: fi }, (pred, score) => takeBest(s, pred, score), (i, it) => { s.equips[i] = it; });
    });
  }
  // Wave 61 (step 4b): TP gear up to the fleet's static TP_S target (see the step above); kept items: the AACI kit, the ASW gear of
  // anti-sub profiles (EA.planTpPlacements never displaces TP items, damecon, speed gear, facilities or a ship's last main gun)
  function applyTpTarget(target) {
    const need = target - TR.fleetTpStatic(result);
    if (!(need > 0)) return;
    const views = result.map((s) => ({ ship: s, slots: s.equips.slice(), ex: s.exEquip || null, exOpen: jointEx && EA.exSlotOpened(s) }));
    const free = pool.filter((e) => !e._used && TR.isTpItem(e));
    const losNeed = needsLoS ? Math.min(fleetLoSNow(), losTarget + 1.2) : null;
    const touched = new Set();
    EA.planTpPlacements(views, free, {
      need,
      ptRoute: mapHasPtNodes(mapDef),
      protect: (e) => aaciKitItems.has(e) || (!!antiSubMode && EA.isAswItem(e)),
      accept: (si, k, item) => {
        if (!needsLoS) return true;
        const s = result[si];
        const prev = k === 'ex' ? s.exEquip : s.equips[k];
        if (k === 'ex') s.exEquip = item; else s.equips[k] = item;
        const ok = fleetLoSNow() >= losNeed - 1e-9;
        if (k === 'ex') s.exEquip = prev; else s.equips[k] = prev;
        return ok;
      },
      onPlace: (p) => {
        const s = result[p.si];
        if (p.from) { p.from._used = false; roleOf.delete(p.from); }
        p.to._used = true;
        if (p.k === 'ex') s.exEquip = p.to; else s.equips[p.k] = p.to;
        touched.add(s);
      },
    });
    for (const s of touched) legalizeShip(s, false); // (per-slot tables)
  }
  function oaswRepair() {
    const recs = [];
    for (const s of result) {
      if (!aswBranchShips.has(s)) continue;
      const slots = [];
      for (let i = 0; i < s.equips.length; i++) {
        const e = s.equips[i];
        const role = e ? roleOf.get(e) : null;
        if (e && EA.isAswItem(e) && role && role.ship === s && role.pred(e)) {
          slots.push({ idx: i, cur: e, aswCur: true, role, allowed: (x) => canEquip(s, x, i) && !!role.pred(x), score: (x) => role.scoreFn(x) });
        } else if (i === 0 && aswOpenSonar.has(s) && !(e && EA.isAswItem(e))) {
          const r = aswOpenSonar.get(s);
          slots.push({ idx: 0, cur: e, aswCur: false, role: { ship: s, pred: r.pred, scoreFn: r.scoreFn }, allowed: (x) => canEquip(s, x, 0) && !!r.pred(x), score: (x) => r.scoreFn(x) });
        } else if (!(e && EA.isAswItem(e))) {
          // (review) a slot holding a non-ASW item (fallback gun, hybrid main gun) or nothing: may take any ASW item for a needer
          // (scarce pool: 松輪 [gun, gun] next to Johnston [sonar, projector, sonar]); otherwise it keeps its item
          const pred = EA.isAswItem;
          const scoreFn = (x) => (x.asw || 0) * 10 + (x.lv || 0) * 3;
          slots.push({ idx: i, cur: e, aswCur: false, role: { ship: s, pred, scoreFn }, allowed: (x) => canEquip(s, x, i) && pred(x), score: scoreFn });
        }
      }
      if (slots.length) recs.push({ ship: s, slots });
    }
    if (!recs.length) return;
    const free = pool.filter((e) => !e._used && EA.isAswItem(e));
    const buildShip = (i, items) => {
      const x = recs[i];
      const equips = x.ship.equips.slice();
      x.slots.forEach((sl, j) => { equips[sl.idx] = items[j] || (sl.aswCur ? null : sl.cur); });
      return { ...x.ship, equips };
    };
    const r = EA.oaswAssignment(recs, free, { buildShip });
    if (!r) return;
    const before = EA.oaswCount(recs.map((x) => x.ship));
    const ap0 = airTarget > 0 ? calcCurrentAP() : 0;
    const los0 = needsLoS ? calcFleetLoS33(result.map((x) => cloneShipForSortie(x)), hqLevel, mapDef.losCn) : 0;
    const undo = []; // [ship, slot index, previous item]
    const usedLog = []; // [item, previous _used]
    const setUsed = (e, v) => { usedLog.push([e, e._used]); e._used = v; };
    recs.forEach((x, i) => x.slots.forEach((sl, j) => {
      const it = r.assign[i][j];
      const prev = x.ship.equips[sl.idx];
      if (it === (sl.aswCur ? sl.cur : null)) return;
      undo.push([x.ship, sl.idx, prev]);
      if (prev && prev._uid != null) setUsed(prev, false);
      x.ship.equips[sl.idx] = it || null;
    }));
    recs.forEach((x, i) => x.slots.forEach((sl, j) => { const it = r.assign[i][j]; if (it) setUsed(it, true); }));
    // slots left without an ASW item: the fallback chain of the anti-sub branch (gun / radar / torpedo)
    const fallbackTaken = [];
    for (const x of recs) {
      const s = x.ship;
      for (const sl of x.slots) {
        if (s.equips[sl.idx]) continue;
        const gt = (s.stype === STYPE.CL || s.stype === STYPE.CT || s.stype === STYPE.CLT) ? ETYPE.MEDIUM_GUN : ETYPE.SMALL_GUN;
        const fb = takeBest(s, (e) => e.type2 === gt, (e) => e.fp * 10 + e.acc * 4 + e.lv * 3 + calcEquipFitScoreBonus(s, e), sl.idx)
          || takeBest(s, (e) => e.type2 === ETYPE.SMALL_RADAR || e.type2 === ETYPE.LARGE_RADAR, (e) => e.los * 8 + e.acc * 5 + e.aa * 3, sl.idx)
          || takeBest(s, (e) => e.type2 === ETYPE.TORPEDO, (e) => e.torp * 10, sl.idx);
        if (fb) { s.equips[sl.idx] = fb; fallbackTaken.push(fb); }
      }
    }
    const after = EA.oaswCount(recs.map((x) => x.ship));
    const apBad = airTarget > 0 && calcCurrentAP() < Math.min(ap0, airTarget);
    const losBad = needsLoS && calcFleetLoS33(result.map((x) => cloneShipForSortie(x)), hqLevel, mapDef.losCn) < Math.min(los0, losTarget + 1.2) - 1e-9;
    if (after <= before || apBad || losBad) {
      for (const fb of fallbackTaken) { fb._used = false; roleOf.delete(fb); }
      for (let k = usedLog.length - 1; k >= 0; k--) usedLog[k][0]._used = usedLog[k][1];
      for (let k = undo.length - 1; k >= 0; k--) undo[k][0].equips[undo[k][1]] = undo[k][2];
      oaswStats.rejected++;
      return;
    }
    recs.forEach((x, i) => x.slots.forEach((sl, j) => { const it = r.assign[i][j]; if (it) roleOf.set(it, sl.role); }));
    oaswStats.applied++;
    if (Array.isArray(profile._oaswTrace)) profile._oaswTrace.push({ before, after, ships: recs.map((x) => ({ name: x.ship.name, items: x.ship.equips.map((e) => (e ? e.name || e.id : null)) })) });
  }
  function reassignSameKind() {
    const reserved = new Set(profile.reservedUids || []);
    // keep mode: the locked port ex items are no slots; joint mode: each chosen ex item is a slot (i = 'ex', its ex role)
    const exItems = jointEx ? new Set() : new Set(result.map((s) => s.exEquip).filter(Boolean));
    // Wave 42 (geminireview §30.1): per role-compatible component instead of per type2 -- every filled main / ex slot with a role
    // on its ship is a node, edges go to the items its role accepts (pred + canEquip, same route class: EA.routeLockClass), and
    // each connected component is solved exactly (EA.solveAssignment). Single-kind roles give exactly the old type2 groups.
    const all = [];
    for (const s of result) {
      for (let i = 0; i < s.equips.length; i++) {
        const e = s.equips[i];
        if (!e || e._uid == null) continue;
        const role = roleOf.get(e);
        if (!role || role.ship !== s) continue;
        if (!canEquip(s, e, i) || !role.pred(e) || !Number.isFinite(role.scoreFn(e))) continue;
        all.push({ s, i, role, cur: e });
      }
      const xr = jointEx ? exRoles.get(s) : null;
      const ex = s.exEquip;
      if (xr && ex && ex._uid != null && xr.pred(ex)) all.push({ s, i: 'ex', ex: true, role: { ship: s, ...xr }, cur: ex });
    }
    if (!all.length) return 0;
    const freeAll = pool.filter((e) => !e._used && !reserved.has(e._uid) && !exItems.has(e));
    const allowedOf = (x) => {
      const lock = EA.routeLockClass(x.cur);
      return (e) => EA.routeLockClass(e) === lock && (x.ex ? true : canEquip(x.s, e, x.i)) && !!x.role.pred(e); // (ex role pred = EA.exItemAllowed)
    };
    const comps = EA.roleComponents(all.map((x) => ({ cur: x.cur, allowed: allowedOf(x) })), freeAll)
      .map((c) => ({ ...c, kind: Math.min(...c.slots.map((k) => all[k].cur.type2)) }))
      .sort((a, b) => a.kind - b.kind || a.slots[0] - b.slots[0]); // (old order: by kind)
    const apNow = () => (airTarget > 0 ? calcCurrentAP() : 0);
    const losNow = () => (needsLoS ? calcFleetLoS33(result.map((x) => cloneShipForSortie(x)), hqLevel, mapDef.losCn) : 0);
    let changedSlots = 0;
    const runComp = (comp) => {
      const g = comp.slots.map((k) => all[k]);
      const kind = comp.kind;
      const heldSet = new Set(g.map((x) => x.cur));
      const fr = comp.items.filter((e) => !heldSet.has(e));
      if (g.length < 2 && !fr.length) return false;
      const memo = (fn) => { const m = new Map(); return (e) => { let v = m.get(e); if (v === undefined) { v = fn(e); m.set(e, v); } return v; }; };
      const slots = g.map((x) => ({ cur: x.cur, allowed: memo(allowedOf(x)), score: memo((e) => x.role.scoreFn(e)) }));
      const canon = g.map((x) => memo((e) => EA.commonValue(x.s, x.i, e, seaCtx)));
      // (scale guard: canonical = the common value incl. the ship's fit bonus, comparable within an item family -- seaplanes:
      //  EA.seaplaneValue with the slot's planes; a component that changes a slot's family must be a Pareto improvement)
      // (aircraft: every change component must keep the slot-weighted airstrike / air-power aggregate, EA.planeSlotValue)
      const anyPlane = comp.items.some((e) => EA.PLANE_STAT.has(e.type2));
      const r = EA.solveAssignment(slots, comp.items, {
        canonical: (k, e) => canon[k](e),
        family: EA.equipFamily,
        ...(anyPlane ? { planeValue: (k, e) => EA.planeSlotValue(g[k].s, g[k].i, e) } : {}),
      });
      if (!r.changed) return false;
      const ap0 = apNow(), los0 = losNow();
      const getS = (x) => (x.ex ? x.s.exEquip : x.s.equips[x.i]);
      const setS = (x, it) => { if (x.ex) x.s.exEquip = it; else x.s.equips[x.i] = it; };
      const prev = g.map(getS);
      // (trace scores are read before the change: score functions that read fleet state -- seaplane recon contact cover --
      //  would otherwise score the old item against the new fleet and disagree with the solver's gain)
      const traceScores = Array.isArray(profile._reassignTrace)
        ? g.map((x, k) => ({ oldScore: slots[k].score(prev[k]), newScore: slots[k].score(r.assign[k]) })) : null;
      g.forEach((x, k) => setS(x, r.assign[k]));
      const apBad = airTarget > 0 && apNow() < Math.min(ap0, airTarget);
      const losBad = needsLoS && losNow() < Math.min(los0, losTarget + 1.2) - 1e-9;
      if (apBad || losBad) { g.forEach((x, k) => setS(x, prev[k])); return false; }
      for (const it of prev) it._used = false;
      g.forEach((x, k) => {
        const it = r.assign[k];
        it._used = true;
        roleOf.set(it, x.role);
        if (it !== prev[k]) changedSlots++;
      });
      if (Array.isArray(profile._reassignTrace)) {
        profile._reassignTrace.push({
          kind, gain: r.gain,
          slots: g.map((x, k) => ({ ship: x.s.name, slot: x.i, from: prev[k]._uid, to: r.assign[k]._uid,
            predOk: !!x.role.pred(r.assign[k]), canEquip: x.ex ? canEquipExSlotMaster(x.s, r.assign[k]) : canEquip(x.s, r.assign[k], x.i),
            ...traceScores[k] })),
        });
      }
      return true;
    };
    for (const comp of comps) {
      let applied = runComp(comp);
      // Wave 42 (review 4): recon contact values read the fleet's current contact cover, which a solve sees before its own change;
      // a changed component holding recon planes is re-solved from the new state (at most 2 more rounds, strict gains only)
      const contactComp = seaCtx.contactW > 0 && comp.items.some((e) => e.type2 === ETYPE.SEAPLANE_RECON);
      for (let round = 0; applied && contactComp && round < 2; round++) {
        for (const k of comp.slots) { const x = all[k]; x.cur = x.ex ? x.s.exEquip : x.s.equips[x.i]; }
        applied = runComp(comp);
      }
    }
    // (tests only: profile._roleDump receives every role slot after the pass -- local-optimality checks of verify_wave42_equip)
    if (Array.isArray(profile._roleDump)) {
      profile._roleDump.push({
        slots: all.map((x) => ({ ship: x.s.name, slot: x.i, item: x.ex ? x.s.exEquip : x.s.equips[x.i], allowed: allowedOf(x), score: x.role.scoreFn,
          canon: (e) => EA.commonValue(x.s, x.i, e, seaCtx), plane: (e) => EA.planeSlotValue(x.s, x.i, e) })),
        free: pool.filter((e) => !e._used && !reserved.has(e._uid) && !exItems.has(e)),
      });
    }
    return changedSlots;
  }
  // Wave 49: final slot order of every plane kind -- after every step that places planes (fighter trim, CVL ASW, night kit,
  // same-kind pass, OASW repair, aux loadouts; review 9). profile.noEquipReassign (tests: the plain greedy) skips it.
  // Wave 51: final per-slot arrangement (night aux / LoS / OASW / reassignment steps write fixed slots or move items across ships)
  for (const s of result) legalizeShip(s, true);
  if (!profile.noEquipReassign) permutePlanes(true);
  if (profile.carrierStrike) {
    const slots = result.map((ship) => ({ ship, equipIds: ship.equips.map((e) => e ? e._uid : null) }));
    const used = new Set(profile.reservedUids || []);
    for (const { ship, equipIds } of slots) {
      for (const id of equipIds) if (id != null) used.add(id);
      if (ship.exEquip) used.add(ship.exEquip._uid);
    }
    EA.carrierStrikePlan(slots, pool, used, { subs: !!seaMap.subs, install: !!traits.hasInstallation });
    for (const { ship, equipIds } of slots) if (isNightCarrierHull(ship)) ship.equips = equipIds.map((id) => pool[id] || null);
  }
  // Wave 35: exEquipAdded = the ex item is not the port's own (CLI / UI show 增设新增); keep mode leaves the field unset
  if (jointEx) {
    for (const s of result) s.exEquipAdded = !!(s.exEquip && !EA.samePortItem({ exEquip: portExOf.get(s) || null }, s.exEquip));
  }
  // New LoS flow guard (review P1-b): re-run the legacy flow and keep it when it meets the LoS target and the new flow does
  // not, reaches more LoS while both fall short, or keeps more carrier attack planes at the same target status.
  if (newLoS) {
    // (Wave 34 review: the legacy re-run records into its own trace; the caller's trace keeps the flow actually returned)
    const legacyTrace = Array.isArray(profile._reassignTrace) ? [] : undefined;
    const legacyAaci = Array.isArray(profile._aaciTrace) ? [] : undefined; // (Wave 52: same rule for the AACI kit trace)
    const legacy = autoEquipFleet(baseShips, mapDef, warehouse, hqLevel, { ...profileIn, losCarrierFirst: true, _reassignTrace: legacyTrace, _aaciTrace: legacyAaci });
    const target = losTarget + 1.2;
    const measure = (fleet) => ({
      los: calcFleetLoS33(fleet.map((s) => cloneShipForSortie(s)), hqLevel, mapDef.losCn),
      atk: fleet.filter((s) => s.stype === STYPE.CV || s.stype === STYPE.CVL || s.stype === STYPE.CVB)
        .reduce((a, s) => a + s.equips.filter((e) => e && (e.type2 === ETYPE.DIVE_BOMBER || e.type2 === ETYPE.TORP_BOMBER)).length, 0),
    });
    const n = measure(result), l = measure(legacy);
    const nOk = n.los >= target - 1e-9, lOk = l.los >= target - 1e-9;
    const useLegacy = (lOk && !nOk) || (!lOk && !nOk && l.los > n.los + 1e-9) || (lOk === nOk && nOk && l.atk > n.atk);
    if (useLegacy) {
      if (legacyTrace) profile._reassignTrace.splice(traceStart, profile._reassignTrace.length - traceStart, ...legacyTrace);
      if (legacyAaci) profile._aaciTrace.splice(aaciTraceStart, profile._aaciTrace.length - aaciTraceStart, ...legacyAaci);
      return legacy;
    }
  }
  return result;
}

// Wave 34: how often the same-kind reassignment pass changed a greedy result (diagnostics / A/B; never part of any output)
const reassignStats = { calls: 0, changed: 0, slots: 0 };
// Wave 39: OASW-aware ASW repair outcomes in autoEquipFleet (diagnostics / A/B; never part of any output)
const oaswStats = { applied: 0, rejected: 0 };
// Wave 52: table-driven AACI kits applied / rejected (air / LoS guard) by autoEquipFleet profile.aaci (diagnostics only)
const aaciStats = { applied: 0, rejected: 0 };

// --- Entry validation & "no feasible fleet" diagnostics (shared with globalOptimizer) ---
const VALID_GAUGE_PHASES = ['pre', 'final', 'post', 'all'];
const VALID_OBJECTIVES = OBJ.VALID_OBJECTIVES; // Wave 28: shared list (+ nodeS / kills)
function optimizerError(message, statusCode = 400, code = 'INVALID_OPTIMIZER_INPUT', details = undefined) {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  if (details !== undefined) err.details = details;
  return err;
}
// Strict decimal parse: numbers pass through, decimal strings are parsed, everything else (incl. '0x10', 'abc', NaN) -> NaN
function strictNum(v) {
  if (typeof v === 'number') return v;
  if (typeof v === 'string' && /^\s*[+-]?(\d+\.?\d*|\.\d+)\s*$/.test(v)) return Number(v);
  return NaN;
}
const isUnset = (v) => v === undefined || v === null || v === '';
// Lightweight validation for direct API calls (CLI/server validate on their own as well). Throws Error with statusCode 400 / 422.
function validateOptimizerConstraints(mapId, port, c = {}, mode = 'template') {
  if (!MAPS[mapId]) throw optimizerError(`Unknown map: ${mapId}（未知海域）`, 400, 'UNKNOWN_MAP');
  if (!port || !Array.isArray(port.ships)) throw optimizerError('港区数据无效：缺少 ships 列表', 400);
  const bad = (field, v, rule) => optimizerError(`参数 ${field} 非法: ${JSON.stringify(v)}（${rule}）`, 400);
  const checkRange = (field, lo, hi, intOnly = false) => {
    const v = c[field];
    if (isUnset(v)) return;
    const n = strictNum(v);
    if (!Number.isFinite(n) || n < lo || n > hi || (intOnly && !Number.isInteger(n))) {
      throw bad(field, v, `应为 ${lo}~${hi} 的${intOnly ? '整数' : '数值'}`);
    }
  };
  checkRange('hqLevel', 1, 120, true);
  checkRange('minLv', 0, 200);
  checkRange('finalTrials', 1, 200000, true);
  checkRange('screenTrials', 1, 200000, true);
  checkRange('minS', 0, 100);
  checkRange('strongMaelstromProb', 0, 1);
  checkRange('bucketCost', 0, 1e7);
  checkRange('repairMinuteCost', 0, 1e7);
  checkRange('workers', 0, 64, true);
  if (mode === 'global') {
    checkRange('budgetMs', 1, 3600000);
    checkRange('maxMovesPerElite', 0, 10000, true);
    checkRange('maxWallMs', 1, 3600000);
    checkRange('stage3ConfirmTrials', 1, 200000, true);
    checkRange('maxRawSkeletons', 1, 1e7, true);
    if (!isUnset(c.deadlineMs) && !Number.isFinite(strictNum(c.deadlineMs))) throw bad('deadlineMs', c.deadlineMs, '应为毫秒时间戳');
    if (!isUnset(c.stage3Mode) && !['greedy', 'race', 'both'].includes(c.stage3Mode)) throw bad('stage3Mode', c.stage3Mode, "应为 'greedy' / 'race' / 'both'");
    checkRange('stage3RaceSorties', 0, 1e9, true);
  }
  if (!isUnset(c.condOverride) && c.condOverride !== 'snapshot') {
    const n = strictNum(c.condOverride);
    if (!Number.isFinite(n) || n < 0 || n > 100) throw bad('condOverride', c.condOverride, "应为 0~100 的士气值或 'snapshot'");
  }
  if (!isUnset(c.seed) && c.seed !== false && !Number.isFinite(strictNum(c.seed))) throw bad('seed', c.seed, '应为整数种子（或 false 表示随机）');
  // Wave 35: keepExSlot (keep every port ex-slot item locked to its ship, pre-Wave-35 behaviour)
  if (!isUnset(c.keepExSlot) && typeof c.keepExSlot !== 'boolean') throw bad('keepExSlot', c.keepExSlot, '应为 true / false');
  if (!isUnset(c.gaugePhase) && !VALID_GAUGE_PHASES.includes(c.gaugePhase)) throw bad('gaugePhase', c.gaugePhase, `可选 ${VALID_GAUGE_PHASES.join('/')}`);
  // Wave 33d: gaugeLeft (kills left on the map's kill gauge): 1..gauge.kills, consistent with an explicit gaugePhase (400)
  if (!isUnset(c.gaugeLeft)) {
    try { resolveGaugeLeft(MAPS[mapId], c.gaugeLeft, isUnset(c.gaugePhase) ? null : c.gaugePhase); } catch (e) { throw optimizerError(e.message, 400); }
  }
  if (!isUnset(c.objective) && !VALID_OBJECTIVES.includes(c.objective)) throw bad('objective', c.objective, `可选 ${VALID_OBJECTIVES.join('/')}`);
  // Wave 61: tpLeft (TP left on a transport gauge: 1..gauge.tp, not with phase post / all) and the TP objective (transport maps
  // only, phase pre / final)
  if (!isUnset(c.tpLeft)) {
    try { resolveTpLeft(MAPS[mapId], c.tpLeft, isUnset(c.gaugePhase) ? null : c.gaugePhase); } catch (e) { throw optimizerError(e.message, 400); }
  }
  OBJ.checkTpObjective(c.objective, MAPS[mapId], isUnset(c.gaugePhase) ? 'pre' : c.gaugePhase);
  OBJ.checkMaxSorties(c.maxSorties, c.objective); // Wave 61b: clear-cost floor (costPerTpClear only)
  // Wave 28: count objectives need (valid) targets for this map; targets without a count objective are rejected
  // (Wave 31: also the cost-count objectives costPerNodeS / costPerKill; minRate only with them)
  if (OBJ.isCountTarget(c.objective)) OBJ.metricTargetsFor(MAPS[mapId], c);
  else if (!isUnset(c.targetNodes) || !isUnset(c.targetStype)) {
    throw optimizerError('targetNodes / targetStype 仅在 objective 为 nodeS / kills / costPerNodeS / costPerKill 时使用（CLI: --obj nodeS --target-nodes … / --obj kills --target-stype …）', 400);
  }
  OBJ.checkMinRate(c.minRate, c.objective);
  if (!isUnset(c.flagshipTypes)) {
    if (!Array.isArray(c.flagshipTypes) || c.flagshipTypes.some((t) => !Number.isInteger(strictNum(t)))) throw bad('flagshipTypes', c.flagshipTypes, '应为舰种编号数组');
  }
  if (!isUnset(c.mustInclude)) {
    if (!Array.isArray(c.mustInclude) || c.mustInclude.some((m) => typeof m !== 'string' || !m.trim())) throw bad('mustInclude', c.mustInclude, '应为舰名字符串数组');
    const missing = FC.mustIncludeResolver(port, c.mustInclude).missing; // (Wave 78 §51: identity; ambiguous -> 400)
    if (missing.length) {
      throw optimizerError(`mustInclude 指定的舰娘在港区中不存在：${missing.join('、')}（请检查舰名/改造形态）`, 400, 'MUST_INCLUDE_NOT_FOUND', { missing });
    }
  }
  // Wave 26 (Phase A): fixed roster / exclude / task constraints (both modes; throws 400 with a Chinese reason)
  FC.validateTaskAndRosterInputs(port, c);
  // Wave 28 (Phase C): --ban-equip / --require-equip syntax (400); nightNodes = en-route battle nodes (not the boss)
  ER.rulesFromConstraints(c);
  if (!isUnset(c.nightNodes)) {
    if (!Array.isArray(c.nightNodes)) throw bad('nightNodes', c.nightNodes, '应为道中战斗点数组');
    OBJ.checkNightNodes(c.nightNodes, MAPS[mapId], 'nightNodes');
  }
  // Phase D (E1): player branch choices ({ A: 'D' } or 'A=D,C=D'; 400 when the map has no such choice / option)
  if (!isUnset(c.routeChoices)) resolveRouteChoices(MAPS[mapId], c.routeChoices);
  // Wave 27 (Phase B): resourceWeights / autoResourceWeights / bucketMinMinutes / bucketCvChuuha / compareSparkle (+ pareto in global)
  CM.validateCostConstraints(c, mode);
  // Phase L (L45 contract): constraints.lbas (400 INVALID_LBAS; maps without mapDef.lbas accept only mode 'off')
  if (!isUnset(c.lbas)) LP.validateLbasConstraint(c.lbas, MAPS[mapId]);
  // Wave 104: constraints.support (400 INVALID_SUPPORT; maps without supportAllowed reject any support)
  if (!isUnset(c.support)) SPP.validateSupportConstraint(c.support, MAPS[mapId]);
  // Addendum A5: a map with a node the engine cannot simulate (fallback mapDef.nodes[x].unsupported) is not optimized
  const unsup = Object.entries(MAPS[mapId].nodes || {}).filter(([, n]) => n && n.unsupported).map(([k, n]) => `${k}(${n.unsupported})`);
  if (unsup.length) throw optimizerError(`${mapId} 含有引擎暂不支持的节点 ${unsup.join('、')}，无法寻优（仅可模拟）`, 422, 'UNSUPPORTED_MAP', { nodes: unsup });
}

// Wave 33d: the run's gauge phase and kills left from (validated) constraints: gaugeLeft null when unset (phase = gaugePhase || 'pre',
// unchanged); with gaugeLeft an unset phase follows it (1 -> final, >= 2 -> pre).
function gaugeOfConstraints(mapDef, c = {}) {
  const r = isUnset(c.gaugeLeft) ? null : resolveGaugeLeft(mapDef, c.gaugeLeft, isUnset(c.gaugePhase) ? null : c.gaugePhase);
  return r ? { gaugePhase: r.gaugePhase, gaugeLeft: r.gaugeLeft } : { gaugePhase: c.gaugePhase || 'pre', gaugeLeft: null };
}
// Wave 61: TP left of a (validated) transport-gauge run, null when unset (the engine then uses gauge.tp)
function tpLeftOfConstraints(mapDef, c = {}) {
  const r = isUnset(c.tpLeft) ? null : resolveTpLeft(mapDef, c.tpLeft, isUnset(c.gaugePhase) ? null : c.gaugePhase);
  return r ? r.tpLeft : null;
}

// Human-readable breakdown of why the port has (almost) no usable ships, for "no feasible fleet" errors
function describePortAvailability(port, constraints = {}) {
  const excludeExpedition = constraints.excludeExpedition !== false;
  const excludeDock = constraints.excludeDock !== false;
  const minLv = !isUnset(constraints.minLv) ? Number(constraints.minLv) : 10;
  let total = 0, exp = 0, dock = 0, lowLv = 0, unhealthy = 0, usable = 0;
  for (const s of port.ships || []) {
    total++;
    if (constraints.onlyHealthy && (s.inDock || s.inExpedition || s.hp / s.maxHp <= 0.5)) { unhealthy++; continue; }
    if (excludeExpedition && s.inExpedition) { exp++; continue; }
    if (excludeDock && s.inDock) { dock++; continue; }
    if (!(s.lv >= minLv)) { lowLv++; continue; }
    usable++;
  }
  const parts = [];
  if (exp) parts.push(`远征中 ${exp} 艘`);
  if (dock) parts.push(`入渠中 ${dock} 艘`);
  if (lowLv) parts.push(`低于 minLv=${minLv} 的 ${lowLv} 艘`);
  if (unhealthy) parts.push(`onlyHealthy 排除 ${unhealthy} 艘`);
  const text = `港区共 ${total} 艘，可用 ${usable} 艘${parts.length ? '（' + parts.join('、') + '）' : ''}`;
  const hints = [];
  if (exp) hints.push('允许远征舰 (CLI --include-exp / HTTP includeExpedition:true)');
  if (dock) hints.push('允许入渠舰 (CLI --include-dock / HTTP includeDock:true)');
  if (lowLv) hints.push('降低 minLv');
  // Wave 26: --exclude only adds a note (it never changes the counts above, so existing messages stay unchanged)
  const exclHit = FC.excludeMatcher(constraints, port);
  const excluded = exclHit ? (port.ships || []).filter(exclHit).length : 0;
  const textOut = excluded ? `${text}（--exclude 排除 ${excluded} 艘）` : text;
  if (excluded) hints.push('减少 --exclude');
  return { total, exp, dock, lowLv, unhealthy, usable, minLv, excluded, text: textOut, hints };
}

// Optimize fleet + equips for a map given optional constraints. (Block 9 B: sorties run on the native kernel in this thread; the
// template search needs no worker pool any more -- constraints.workers is accepted and has no effect here.)
function optimizeForMap(mapId, port, constraints = {}) {
  return optimizeForMapImpl(mapId, port, constraints);
}

function optimizeForMapImpl(mapId, port, constraints = {}) {
  validateOptimizerConstraints(mapId, port, constraints, 'template');
  // Wave 28 (Phase C): banned gear leaves the warehouse and the (cloned) ships' slots; idempotent, so the global optimizer's
  // already filtered port is returned unchanged (equipPoolUids stay aligned with its pool). No rules -> same port object.
  const equipRules = ER.rulesFromConstraints(constraints);
  port = ER.applyEquipRulesToPort(port, equipRules);
  if (equipRules && equipRules.ban && Array.isArray(constraints.fixedShips) && constraints.fixedShips.length) {
    constraints = { ...constraints, fixedShips: constraints.fixedShips.map((s) => ER.stripBannedFromShip(s, equipRules)) };
  }
  const reqRules = equipRules && equipRules.require ? equipRules.require : null;
  let equipRuleFailed = 0;
  const mapDef = MAPS[mapId];
  const hqLevel = constraints.hqLevel != null ? Number(constraints.hqLevel) : (port.admiral.level || 65);
  // Wave 35: ex-slot mode for every auto-equip profile (keepExSlot = pre-Wave-35 lock; damecon only with allowDamcon)
  const exProfT0 = { ...(constraints.keepExSlot ? { keepExSlot: true } : (constraints.allowDamcon ? { allowDamcon: true } : {})),
    ...(constraints.fleetAir === false ? { fleetAir: false } : {}) }; // (§92 B: no fleet air step on the non-carriers, as before)
  const exProfT1 = constraints.fifthSlot === false ? { ...exProfT0, fifthSlot: false } : exProfT0; // (Wave 88: a five-slot hull's fifth slot left empty, as before)
  const exProfT2 = constraints.legacySubLoss === true ? { ...exProfT1, legacySubLoss: true } : exProfT1; // (Wave 91: the linear sub-battle charge, as before)
  // (Wave 92: an objective not ranked by boss S rides along with every auto-equip profile -- the seaplane value then leaves the
  // boss-battle charge out; nothing is added for bossS / costPerS)
  const exProfT = EA.bossSubLossFor(constraints.objective || 'bossS') ? exProfT2 : { ...exProfT2, objective: constraints.objective };
  const exProfTD0 = { ...exProfT, ...(constraints.torpSqdLookoutFit === false ? { legacyTorpSqd: true } : {}), ...(constraints.exLookoutDup === false ? { legacyLookoutDup: true } : {}) }; // (§92-7: the old ex score of 412, autoEquipFleet; §96-1)
  const exProfTD1 = constraints.touchGearTake === false ? { ...exProfTD0, touchGearTake: false } : exProfTD0; // (§95-1: the touch refit takes no teammate's radar)
  const exProfTD2 = constraints.ddFillKeepDA === false ? { ...exProfTD1, ddFillKeepDA: false } : exProfTD1; // (§101-1: a destroyer's filler torpedo beside two guns, as before)
  const exProfTD3 = constraints.nightCvFirst === false ? { ...exProfTD2, nightCvFirst: false } : exProfTD2; // (§102-3: night planes by their day stats, as before)
  const exProfTD = constraints.ddSpecialCIFirst === false ? { ...exProfTD3, ddSpecialFirst: false } : exProfTD3; // (Wave 117 §98-2: 主魚電 after the high-luck torpedo branch, as before)
  // Wave 33d: gaugeLeft (kills left) -> every Monte Carlo run / auto-equip profile / LBAS context (glOpt empty when unset)
  const { gaugePhase, gaugeLeft } = gaugeOfConstraints(mapDef, constraints);
  const glOpt = gaugeLeft != null ? { gaugeLeft } : {};
  // bossS | bossA | bossFlagKill (| nodeS | kills, Wave 28). Wave 31: costPerNodeS / costPerKill rank by their count here
  // (template mode only serves as the global optimizer's baseline for them, like costPerS -> boss S)
  const objective = OBJ.templateObjectiveOf(constraints.objective || 'bossS');
  // Wave 28: count objectives (normally only reached as the global optimizer's template baseline)
  const metricTargets = OBJ.metricTargetsFor(mapDef, constraints);
  const isCount = OBJ.isCountObjective(objective);
  // Wave 61: objective 'tp' (transport gauge) -> the TP left rides along with every Monte Carlo run (only when set) and every
  // profile is screened at the archetype's TP rungs (profile.tpTarget, tpTemplateProfs below); nothing changes for other objectives
  const tpObjT = OBJ.isTpObjective(objective);
  const tpLeftT = tpLeftOfConstraints(mapDef, constraints);
  const tpOptT = tpLeftT != null ? { tpLeft: tpLeftT } : {};
  const nightNodes = Array.isArray(constraints.nightNodes) && constraints.nightNodes.length ? constraints.nightNodes.slice().sort() : null;
  const nightAir = OBJ.nightAirNodesOf(mapDef, nightNodes); // (§104)
  // Phase D (E1): user branch choices (validated above) ride along with every Monte Carlo run and the route walks
  const routeChoicesC = !isUnset(constraints.routeChoices) ? resolveRouteChoices(mapDef, constraints.routeChoices) : null;
  const mtOpt = { ...(metricTargets ? { metricTargets } : {}), ...(nightNodes ? { nightNodes } : {}), ...(routeChoicesC ? { routeChoices: routeChoicesC } : {}) };
  // Wave 52: reach objectives (e.g. 7-4 O) top LoS up for the path to the target nodes (null otherwise: profiles unchanged)
  const losGoalT = OBJ.losGoalNodesOf(metricTargets);
  const valueOf = (res) => (isCount ? OBJ.objectiveScalar(res, objective, constraints) : res.rates[OBJ.metricKeyOf(objective)]);
  const screenTrials = constraints.screenTrials || 350;
  const finalTrials = constraints.finalTrials || 2000;

  const traits = detectMapCombatTraits(mapDef);
  const isPureASWMap = traits.isPureASWMap;
  const isASWBossMap = isPureASWMap || traits.bossHasSubs;
  let aswCtxT = null; // Wave 39: OASW potential for shipScore (warehouse known below)
  // Default to standard sortie morale (49) so recommendations aren't distorted by momentarily sparkled/fatigued ships in the live snapshot.
  // Pass useSnapshotCond: true or condOverride: 'snapshot' to evaluate with snapshot conds.
  const condOverride = (constraints.useSnapshotCond || constraints.condOverride === 'snapshot')
    ? null
    : (constraints.condOverride != null ? Number(constraints.condOverride) : 49);
  // P1-6 & Audit #5 P1-5: Exclude expedition & repair-dock ships by default so recommendations can sortie immediately.
  // Explicit mustInclude overrides exclusion (preferring idle copies first, with warning if expedition/dock copy is used);
  // excludeExpedition=false uses full allWarehouse (recall mode).
  const excludeExpedition = constraints.excludeExpedition !== false;
  const excludeDock = constraints.excludeDock !== false;
  // Wave 26 (Phase A): fixed roster (--fix-fleet / --ships / fixedRosterIds), --exclude and task constraints.
  // Without them every value below is null / empty and the template flow is unchanged.
  const fixedR = FC.resolveFixedRoster(port, constraints);
  const compiled = FC.compileTaskConstraints(constraints, port);
  const flagTypesT = (constraints.flagshipTypes || []).map(Number);
  const flagPredT = compiled ? compiled.flagPred : FC.makeFlagPred(flagTypesT, [], port);
  const exclHit = FC.excludeMatcher(constraints, port);
  // Expedition ships of the fixed roster (or resolved mustInclude expedition ships) keep their own gear; must be the same
  // array as the global optimizer's pool (its template baseline is rebuilt through equipPoolUids indices)
  // Phase L (design_lbas §5.5): land-based air squadrons (null = off: everything below unchanged) and the map's sortie restrictions
  // (null without mapDef.fleetLimits). `release` appends the held planes to the warehouse (same array as the global pool).
  const lbasRun = LP.resolveLbasRun(constraints, port, mapDef);
  // Wave 104: support fleets (null = off). Fixed fleets leave the ship pool and take their gear along.
  const supportRunT = SPP.resolveSupportRun(constraints, port, mapDef);
  const supFixedPredT = SPP.fixedShipPred(supportRunT);
  if (fixedR) SPP.assertRosterFree(supportRunT, fixedR.ships);
  if (constraints.fixedShips && constraints.fixedShips.length) SPP.assertRosterFree(supportRunT, constraints.fixedShips.slice(0, 6)); // (Wave 105 §88-5.4)
  const fleetLimitPred = FC.mapFleetLimitPred(mapDef);
  const fleetLimitSkipped = [];
  // release (also with mode 'off'): ships may use the held planes (minus --ban-equip items)
  const lbasRelease = lbasRun ? lbasRun.release : LP.offRelease(constraints);
  const keepRosterIdsT = fixedR ? new Set(fixedR.rosterIds) : FC.mustIncludeKeepIds(port, constraints);
  const activeWarehouse = SPP.removeFixedGear(FC.buildActiveWarehouse(port, {
    excludeExpedition,
    keepRosterIds: keepRosterIdsT,
    ...(lbasRelease ? { includeLbasHeld: true, heldFilter: equipRules && equipRules.ban ? (e) => !ER.isBannedItem(equipRules, e) : null } : {}),
  }), supportRunT, { excludeExpedition, keepRosterIds: keepRosterIdsT }); // (Wave 104: minus the fixed support fleets' gear; Wave 106 §89-4: + a kept expedition copy's)
  // Template mode LBAS (§5.5): port / manual squadrons as given, auto = the best static Stage-0L default (no search, no Monte
  // Carlo); its planes in the warehouse are reserved for every template (autoEquip reservedUids).
  let lbasCtx = null;
  let lbasT = null;
  let lbasSim = null;
  if (lbasRun) {
    lbasCtx = LP.createLbasContext(lbasRun, port, mapDef, activeWarehouse.map((e, i) => ({ ...e, _poolId: i })),
      { hqLevel, gaugePhase, ...glOpt, assumeHqSub: !!constraints.assumeHqSub, rules: equipRules });
    lbasT = lbasCtx.fixed || ((LP.buildDefaultLoadouts(lbasCtx, new Set())[0] || {}).lb || null);
    if (!lbasT) throw optimizerError(`${mapId} 基地航空队 auto：港区（仓库 + 基地）中没有能到达目标的陆航机体`, 422, 'NO_FEASIBLE_LBAS');
    lbasSim = LP.toSimLbas(lbasCtx, lbasT);
  }
  const lbasProf = lbasT ? { reservedUids: lbasT.shipIds } : null;
  if (isASWBossMap) aswCtxT = makeAswPotentialCtx(activeWarehouse, { hybrid: !isPureASWMap });
  // Wave 106 (geminireview3 §89-1): the warehouse's midget subs -> a cruiser able to carry one scores her opening torpedo (shipScore)
  // §92 C: the anti-installation picker of the run (antiInstall.js pickerMode; 'auto' = the engine picker when the warehouse holds an
  // item beyond the four basic kinds) -- a forced mode that differs from what the warehouse decides goes into every profile
  // (aiProfT); engine mode adds the shipScore term of the tanks / amphibious tanks on an installation boss and one profile below
  const aiPickT = AI.pickerMode(activeWarehouse, constraints);
  const aiProfT = aiPickT !== AI.pickerMode(activeWarehouse, null) ? { antiInstallPicker: aiPickT } : {};
  const aiEngineT = aiPickT === 'engine' && traits.bossHasInstallation;
  const aiCapT = aiEngineT ? AI.aiCapItems(activeWarehouse) : [];
  const scoreOptsT = activeWarehouse.some((e) => EA.isMidgetSub(e)) || aiCapT.length
    ? { ...(activeWarehouse.some((e) => EA.isMidgetSub(e)) ? { midgets: activeWarehouse.filter((e) => EA.isMidgetSub(e)) } : {}), ...(aiCapT.length ? { aiCap: aiCapT } : {}) } : null;
  const lbasOpt = lbasSim ? { lbas: lbasSim } : null;
  // Wave 104: automatic support fleets from the ships / warehouse items a template fleet leaves free (warehouse index = _uid)
  const supportCtxT = supportRunT ? SPP.createSupportContext(supportRunT, port, activeWarehouse.map((e, i) => ({ ...e, _poolId: i })),
    { excludeExpedition, excludeDock, onlyHealthy: !!constraints.onlyHealthy, exclHit, targets: SPP.supportTargets(mapDef, ENEMIES),
      shellPool: constraints.supportShellPool !== false, shellCross: constraints.supportShellCross !== false }) : null; // (§93)
  // forms = { formation, nodeFormations } of the template item (Wave 105: the shelling loadouts follow the main fleet's formations)
  const supportPlanT = (equipped, mode = 'both', tier = 'full', order = 'node', forms = null) => {
    const used = new Set();
    for (const s of equipped) {
      for (const e of s.equips || []) if (e && e._uid != null) used.add(e._uid);
      if (s.exEquip && s.exEquip._uid != null) used.add(s.exEquip._uid);
    }
    return SPP.supportFor(supportCtxT, equipped, used, { mode, tier, order, ...(forms || {}) });
  };
  const supportOptT = (equipped, mode, tier, order, forms) => {
    if (!supportCtxT) return {};
    const sp = SPP.toSimSupport(supportCtxT, supportPlanT(equipped, mode, tier, order, forms));
    return sp ? { support: sp } : {};
  };
  const formsOfItem = (it) => ({ formation: (it.prof && it.prof.formation) || 1, nodeFormations: it.nodeFormations || null });
  const fleetLimitText = (ships) => FC.fleetLimitViolationText(mapDef, ships);

  // Candidate pool: top available (or all) ships per type, ranked by combat readiness
  // Wave 65 (geminireview §43 P2): ships named by --require-flag-ship / --require-group are exempt from minLv like --include
  const minLvT = constraints.minLv != null ? Number(constraints.minLv) : 10;
  const namedPredT = FC.namedShipPred(compiled, port);
  const mustR = FC.mustIncludeResolver(port, constraints.mustInclude); // (Wave 78 §51: identity, not substring)
  const isMustT = mustR.isMust;
  const usable = port.ships
    .filter((s) => {
      if (exclHit && exclHit(s)) return false; // --exclude removes hulls only (their gear stays in the pool)
      if (supFixedPredT && supFixedPredT(s)) return false; // Wave 104: a fixed support fleet's ship
      const isMust = isMustT(s);
      if (constraints.onlyHealthy && (s.inDock || s.inExpedition || s.hp / s.maxHp <= 0.5)) return false;
      if (excludeExpedition && s.inExpedition && !isMust) return false;
      if (excludeDock && s.inDock && !isMust) return false;
      return s.lv >= minLvT || isMust || !!(namedPredT && namedPredT(s));
    })
    .slice()
    .sort((a, b) => shipScore(b, isASWBossMap, aswCtxT, scoreOptsT) - shipScore(a, isASWBossMap, aswCtxT, scoreOptsT));
  // Wave 79 (geminireview2 §58): a must-include ship with no copy left (--healthy) is a 422, not a silent drop
  if ((constraints.mustInclude || []).length && !(constraints.fixedShips && constraints.fixedShips.length) && !fixedR) {
    SPP.assertMustIncludeFree(supportRunT, mustR, usable); // (Wave 105 §88-5.4: a fixed support ship -> 400, not --healthy)
    const miss = FC.mustIncludeShortfall(port, mustR, usable);
    if (miss.length) throw optimizerError(`无可行编成（${mapId}）：${miss.join('；')}。`, 422, 'NO_FEASIBLE_FLEET', { reasons: miss });
  }
  // (Wave 65: the note lines -- the template mode keeps every admitted copy in its pools, so the low-level named copies that are
  //  not on expedition / in dock and have no better-levelled copy of the same identity)
  const minLvExemptT = (constraints.fixedShips && constraints.fixedShips.length) || fixedR ? [] : FC.minLvExemptNotes(
    usable.filter((s) => !((excludeExpedition && s.inExpedition) || (excludeDock && s.inDock))
      && !usable.some((x) => x !== s && shipIdentityKey(x) === shipIdentityKey(s) && x.lv >= minLvT)),
    namedPredT, minLvT, isMustT);
  // Wave 65: "旗舰限制 [大鲸]：可用 0 艘（另有 大鲸 Lv1 远征中）" when no deployable ship meets the flagship limit ('' otherwise)
  let flagWhyMemo = null;
  const flagWhyT = () => {
    if (flagWhyMemo == null) {
      flagWhyMemo = '';
      if (compiled && compiled.flagPred) {
        const avail = usable.filter((s) => !((excludeExpedition && s.inExpedition) || (excludeDock && s.inDock)));
        if (!avail.some(compiled.flagPred)) flagWhyMemo = FC.explainFlagShortfall(port, compiled, avail, constraints, minLvT).text;
      }
    }
    return flagWhyMemo;
  };

  // Prefer immediately deployable (!inExpedition && !inDock) copy when resolving mustInclude duplicates (Audit #5 P3)
  const findMustShip = (list, reqName, usedKeys) => (
    list.find((s) => mustR.matches(s, reqName) && !usedKeys.has(shipIdentityKey(s)) && !s.inExpedition && !s.inDock)
    // Docked copy before expedition copy: a bucket makes it sortie-ready at once, while a recalled expedition still has to sail home
    || list.find((s) => mustR.matches(s, reqName) && !usedKeys.has(shipIdentityKey(s)) && !s.inExpedition)
    || list.find((s) => mustR.matches(s, reqName) && !usedKeys.has(shipIdentityKey(s)))
  );

  const byStype = {};
  for (const s of usable) {
    // Do not leak mustInclude-only expedition/docked copies into general type buckets
    if ((excludeExpedition && s.inExpedition) || (excludeDock && s.inDock)) continue;
    if (!byStype[s.stype]) byStype[s.stype] = [];
    // Deduplicate by remodel-chain root ID (prevents JP/ZH duplicates like 时雨 #709 vs 時雨改 #46!)
    const idKey = shipIdentityKey(s);
    if (!byStype[s.stype].some((x) => shipIdentityKey(x) === idKey)) {
      byStype[s.stype].push(s);
    }
  }
  for (const k of Object.keys(byStype)) byStype[k].sort((a, b) => shipScore(b, isASWBossMap, aswCtxT, scoreOptsT) - shipScore(a, isASWBossMap, aswCtxT, scoreOptsT));

  const pickTop = (stypes, count, excludeKeys) => {
    const cands = [];
    for (const st of stypes) {
      for (const s of (byStype[st] || [])) {
        if (!excludeKeys.has(shipIdentityKey(s))) cands.push(s);
      }
    }
    cands.sort((a, b) => shipScore(b, isASWBossMap, aswCtxT, scoreOptsT) - shipScore(a, isASWBossMap, aswCtxT, scoreOptsT));
    const picked = [];
    for (const s of cands) {
      const idKey = shipIdentityKey(s);
      if (excludeKeys.has(idKey)) continue;
      excludeKeys.add(idKey);
      picked.push(s);
      if (picked.length >= count) break;
    }
    return picked;
  };

  // Map-specific smart archetypes (plus custom user-locked fleet!)
  const archetypes = [];
  const templateFailures = [];
  // Wave 62 (audit62 O5): templates tried / skipped only for their ship count (--min-ships / --max-ships) -> when every
  // template is skipped that way the 422 says so (template mode cannot resize a template; the global mode searches by size)
  const tplCount = { tried: 0, sizeSkipped: 0, sizes: new Set() };
  // Wave 26 task constraints in template mode: pre-place what the counters need (groups: top-scoring members, stypes:
  // pickTop, requireFlagShip: the best matching ship), like mustInclude; the template spec then counts them via `already`.
  const prePlaceForConstraints = (ships, used) => {
    if (!compiled) return;
    const placeable = (s) => !used.has(shipIdentityKey(s)) && !((excludeExpedition && s.inExpedition) || (excludeDock && s.inDock));
    if (compiled.flagNames.length && !ships.some(flagPredT)) {
      const f = usable.find((s) => flagPredT(s) && placeable(s));
      if (f) { used.add(shipIdentityKey(f)); ships.push(f); }
    }
    for (const ct of compiled.counters) {
      if (ct.op === '<=') continue;
      let have = ships.filter(ct.match).length;
      if (have >= ct.n) continue;
      if (ct.kind === 'stype') {
        ships.push(...pickTop(ct.stypes, ct.n - have, used));
        continue;
      }
      for (const s of usable) { // usable is sorted by shipScore
        if (have >= ct.n) break;
        if (!ct.match(s) || !placeable(s)) continue;
        used.add(shipIdentityKey(s));
        ships.push(s);
        have++;
      }
    }
  };
  if (constraints.fixedShips && constraints.fixedShips.length > 0) {
    // Wave 80 (geminireview2 §69): the flagship rotated by the flagship limits first (as the fixed roster and the global mode's
    // legacy fixedShips), then the task constraints checked on the rotated roster -- a requireFlagShip ship in 4th place used to
    // fail on the unrotated flagship
    const lf = FC.applyFixedFlagship(constraints.fixedShips.slice(0, 6), flagPredT, false, flagTypesT, compiled ? compiled.flagNames : []);
    if (lf.error) throw optimizerError(`无可行编成（${mapId} 模板模式）：${lf.error}。`, 422, 'NO_FEASIBLE_FLEET', { reasons: [lf.error] });
    if (compiled) { // Wave 26: task constraints are checked up front on the legacy path too
      const chk = FC.fleetSatisfies(lf.ships, compiled);
      if (!chk.ok) {
        throw optimizerError(`无可行编成（${mapId} 模板模式）：指定阵容不满足任务约束：${chk.reasons.join('；')}。`, 422, 'NO_FEASIBLE_FLEET',
          { reasons: chk.reasons.map((r) => `指定阵容不满足任务约束：${r}`), taskConstraints: compiled.raw });
      }
    }
    if (fleetLimitPred && !fleetLimitPred(lf.ships)) {
      throw optimizerError(`${mapId} 出击限制：指定阵容 ${fleetLimitText(lf.ships)}`, 400, 'FLEET_LIMIT');
    }
    archetypes.push({ label: '指定阵容', ships: lf.ships.concat(constraints.fixedShips.slice(6)) });
  } else if (fixedR) {
    // Fixed roster: every profile runs on exactly these ships (flagship rotated by the flagship limits unless --lock-order)
    const fr = FC.applyFixedFlagship(fixedR.ships, flagPredT, fixedR.lockOrder, flagTypesT, compiled ? compiled.flagNames : []);
    if (fr.error) throw optimizerError(`无可行编成（${mapId} 模板模式）：${fr.error}。`, 422, 'NO_FEASIBLE_FLEET', { reasons: [fr.error] });
    const chk = FC.fleetSatisfies(fr.ships, compiled);
    if (!chk.ok) {
      throw optimizerError(`无可行编成（${mapId} 模板模式）：固定阵容不满足任务约束：${chk.reasons.join('；')}。`, 422, 'NO_FEASIBLE_FLEET',
        { reasons: chk.reasons.map((r) => `固定阵容不满足任务约束：${r}`), taskConstraints: compiled.raw });
    }
    if (fleetLimitPred && !fleetLimitPred(fr.ships)) throw optimizerError(`${mapId} 出击限制：固定阵容 ${fleetLimitText(fr.ships)}`, 400, 'FLEET_LIMIT');
    archetypes.push({ label: '固定阵容', ships: fr.ships });
  } else {
    const templatesByMap = {
      '1-4': [
        { label: '2空母+1潜母+3驱逐(上路固定)', spec: [[STYPE.CV, STYPE.CVL], 2, [STYPE.AS], 1, [STYPE.DD], 3] },
        { label: '2空母+4驱逐(常规全图)', spec: [[STYPE.CV, STYPE.CVL], 2, [STYPE.DD], 4] },
        { label: '2空母+1水母+3驱逐', spec: [[STYPE.CV, STYPE.CVL], 2, [STYPE.AV], 1, [STYPE.DD], 3] },
      ],
      '1-5': [
        { label: '1轻巡+3驱逐(4船ADFGJ)', spec: [[STYPE.CL], 1, [STYPE.DD, STYPE.DE], 3] },
        { label: '1轻母+3驱逐(4船ADFGJ)', spec: [[STYPE.CVL], 1, [STYPE.DD, STYPE.DE], 3] },
        { label: '4驱逐(ADFGJ低耗)', spec: [[STYPE.DD, STYPE.DE], 4] },
      ],
      '1-6': [
        { label: '1轻巡+5驱逐(北路AEGFB)', spec: [[STYPE.CL], 1, [STYPE.DD, STYPE.DE], 5] },
        { label: '1航战+1轻巡+4驱逐(南路CHKMJD)', spec: [[STYPE.BBV], 1, [STYPE.CL], 1, [STYPE.DD, STYPE.DE], 4] },
        { label: '1轻母+1轻巡+4驱逐(南路)', spec: [[STYPE.CVL], 1, [STYPE.CL], 1, [STYPE.DD, STYPE.DE], 4] },
      ],
      '2-2': [
        { label: '2空母+1水母+1轻巡+2驱逐(水母带路)', spec: [[STYPE.CV, STYPE.CVL], 2, [STYPE.AV], 1, [STYPE.CL], 1, [STYPE.DD], 2] },
        { label: '1轻母+1水母+1轻巡+3驱逐(水母低耗)', spec: [[STYPE.CVL], 1, [STYPE.AV], 1, [STYPE.CL], 1, [STYPE.DD], 3] },
      ],
      '2-3': [
        { label: '2空母+1轻巡+3驱逐', spec: [[STYPE.CV, STYPE.CVL], 2, [STYPE.CL], 1, [STYPE.DD], 3] },
        { label: '3空母+1轻巡+2驱逐', spec: [[STYPE.CV, STYPE.CVL], 3, [STYPE.CL], 1, [STYPE.DD], 2] },
      ],
      '2-4': [
        { label: '2正航+1轻母+1轻巡+2驱逐(3空母路线)', spec: [[STYPE.CV], 2, [STYPE.CVL], 1, [STYPE.CL], 1, [STYPE.DD], 2] },
        { label: '1正航+1轻母+2重巡+2驱逐(轻巡/重巡均衡)', spec: [[STYPE.CV], 1, [STYPE.CVL], 1, [STYPE.CA], 2, [STYPE.DD], 2] },
        { label: '1轻母+2重巡+1轻巡+2驱逐(中路轻量)', spec: [[STYPE.CVL], 1, [STYPE.CA], 2, [STYPE.CL], 1, [STYPE.DD], 2] },
        { label: '2正航+1轻母+2重巡+1驱逐(重火力)', spec: [[STYPE.CV], 2, [STYPE.CVL], 1, [STYPE.CA], 2, [STYPE.DD], 1] },
      ],
      '2-5': [
        { label: '1正航+1轻母+1轻巡+3驱逐(高速CEIO)', spec: [[STYPE.CV], 1, [STYPE.CVL], 1, [STYPE.CL], 1, [STYPE.DD], 3] },
        { label: '1正航+1轻母+1重巡+3驱逐', spec: [[STYPE.CV], 1, [STYPE.CVL], 1, [STYPE.CA], 1, [STYPE.DD], 3] },
        { label: '1轻巡+2重巡+3驱逐(无空母下路)', spec: [[STYPE.CL], 1, [STYPE.CA], 2, [STYPE.DD], 3] },
      ],
      '3-2': [
        { label: '1轻巡+5驱逐(高速水雷)', spec: [[STYPE.CL], 1, [STYPE.DD], 5] },
        { label: '6驱逐(全驱逐水雷)', spec: [[STYPE.DD], 6] },
        { label: '1轻巡+4驱逐+1补给(补给带路)', spec: [[STYPE.CL], 1, [STYPE.DD], 4, [STYPE.AO], 1] },
      ],
      '3-3': [
        { label: '1正航+1轻母+1轻巡+3驱逐(短道)', spec: [[STYPE.CV], 1, [STYPE.CVL], 1, [STYPE.CL], 1, [STYPE.DD], 3] },
        { label: '2战舰+1正航+1轻母+2驱逐(重编)', spec: [[STYPE.BB, STYPE.FBB, STYPE.BBV], 2, [STYPE.CV], 1, [STYPE.CVL], 1, [STYPE.DD], 2] },
      ],
      '3-4': [
        { label: '1轻巡+2正航+1轻母+1水母+1驱逐(ACEGJP无漩涡)', spec: [[STYPE.CL], 1, [STYPE.CV], 2, [STYPE.CVL], 1, [STYPE.AV], 1, [STYPE.DD], 1] },
        { label: '1轻巡+2正航+1轻母+1水母+1重巡(ACEGJP重巡)', spec: [[STYPE.CL], 1, [STYPE.CV], 2, [STYPE.CVL], 1, [STYPE.AV], 1, [STYPE.CA], 1] },
        { label: '1轻巡+2正航+1轻母+1水母+1雷巡(ACEGJP开幕雷)', spec: [[STYPE.CL], 1, [STYPE.CV], 2, [STYPE.CVL], 1, [STYPE.AV], 1, [STYPE.CLT], 1] },
        { label: '1轻巡+2正航+1轻母+2驱逐(ACFM/GJ)', spec: [[STYPE.CL], 1, [STYPE.CV], 2, [STYPE.CVL], 1, [STYPE.DD], 2] },
        { label: '1轻巡+2正航+1战舰+1水母+1驱逐(二轮炮击)', spec: [[STYPE.CL], 1, [STYPE.CV], 2, [STYPE.BB, STYPE.FBB, STYPE.BBV], 1, [STYPE.AV], 1, [STYPE.DD], 1] },
        { label: '1轻巡+2正航+1轻母+1战舰+1水母(双大炮+3航母)', spec: [[STYPE.CL], 1, [STYPE.CV], 2, [STYPE.CVL], 1, [STYPE.BB, STYPE.FBB, STYPE.BBV], 1, [STYPE.AV], 1] },
        { label: '1轻巡+2正航+2驱逐+1重巡(中路)', spec: [[STYPE.CL], 1, [STYPE.CV], 2, [STYPE.CA], 1, [STYPE.DD], 2] },
      ],
      '3-5': [
        { label: '1轻巡+5驱逐(下路水雷FGK)', spec: [[STYPE.CL], 1, [STYPE.DD], 5] },
        { label: '1水母+1轻巡+4驱逐(下路水雷)', spec: [[STYPE.AV], 1, [STYPE.CL], 1, [STYPE.DD], 4] },
        { label: '2正航+1轻母+1水母+1轻巡+1驱逐(上路BDHK)', spec: [[STYPE.CV], 2, [STYPE.CVL], 1, [STYPE.AV], 1, [STYPE.CL], 1, [STYPE.DD], 1] },
        { label: '2正航+1轻母+1水母+1轻巡+1重巡(上路BDHK重巡)', spec: [[STYPE.CV], 2, [STYPE.CVL], 1, [STYPE.AV], 1, [STYPE.CL], 1, [STYPE.CA], 1] },
      ],
      '4-3': [
        { label: '1轻巡+1战舰+2正航+2驱逐(CDHN对陆)', spec: [[STYPE.CL], 1, [STYPE.BB, STYPE.FBB, STYPE.BBV], 1, [STYPE.CV], 2, [STYPE.DD], 2] },
        { label: '1轻巡+1重巡+2正航+2驱逐(CDHN对陆低耗)', spec: [[STYPE.CL], 1, [STYPE.CA, STYPE.CAV], 1, [STYPE.CV], 2, [STYPE.DD], 2] },
        { label: '1轻巡+1战舰+1正航+1轻母+2驱逐(CDHN)', spec: [[STYPE.CL], 1, [STYPE.BB, STYPE.FBB, STYPE.BBV], 1, [STYPE.CV], 1, [STYPE.CVL], 1, [STYPE.DD], 2] },
        { label: '1轻巡+2战舰+1重巡+2驱逐(全炮击对陆)', spec: [[STYPE.CL], 1, [STYPE.BB, STYPE.FBB, STYPE.BBV], 2, [STYPE.CA, STYPE.CAV], 1, [STYPE.DD], 2] },
      ],
      '7-1': [
        { label: '1轻巡+4驱逐(5船DEGHK)', spec: [[STYPE.CL], 1, [STYPE.DD, STYPE.DE], 4] },
      ],
      '7-2-1': [
        { label: '1轻巡+3驱逐(4船CEG短道)', spec: [[STYPE.CL], 1, [STYPE.DD, STYPE.DE], 3] },
        { label: '4驱逐(4船CEG低耗)', spec: [[STYPE.DD, STYPE.DE], 4] },
        { label: '1轻母+4驱逐(5船BCEG)', spec: [[STYPE.CVL], 1, [STYPE.DD, STYPE.DE], 4] },
        { label: '1轻巡+4驱逐(5船BCEG)', spec: [[STYPE.CL], 1, [STYPE.DD, STYPE.DE], 4] },
      ],
      '7-2-2': [
        // 7-2-2 6-ship shortest route avoids A whirlpool via CVBig <= 1 (CVBig >= 2 routes START -> A whirlpool -> B -> C -> D -> I -> M)
        { label: '1战舰+1正航+1轻母+1轻巡+2驱逐(BCDIM)', spec: [[STYPE.FBB, STYPE.BB, STYPE.BBV], 1, [STYPE.CV], 1, [STYPE.CVL], 1, [STYPE.CL], 1, [STYPE.DD], 2] },
        { label: '1正航+2轻母+1轻巡+2驱逐(BCDIM)', spec: [[STYPE.CV], 1, [STYPE.CVL], 2, [STYPE.CL], 1, [STYPE.DD], 2] },
        { label: '1战舰+1正航+1重巡+1轻巡+2驱逐(BCDIM)', spec: [[STYPE.FBB, STYPE.BB, STYPE.BBV], 1, [STYPE.CV], 1, [STYPE.CA, STYPE.CAV], 1, [STYPE.CL], 1, [STYPE.DD], 2] },
        { label: '1正航+1轻母+1重巡+1轻巡+2驱逐(BCDIM)', spec: [[STYPE.CV], 1, [STYPE.CVL], 1, [STYPE.CA, STYPE.CAV], 1, [STYPE.CL], 1, [STYPE.DD], 2] },
      ],
      // Wave 33: the generic carrier templates go to B (6-1) or break the sortie restriction (6-3)
      '6-1': [
        { label: '6潜艇(ADFGHK)', spec: [[STYPE.SS, STYPE.SSV], 6] },
        { label: '1潜母+5潜艇(AFGHK)', spec: [[STYPE.AS], 1, [STYPE.SS, STYPE.SSV], 5] },
        { label: '1潜母+4潜艇+1轻巡(AFGHK)', spec: [[STYPE.AS], 1, [STYPE.SS, STYPE.SSV], 4, [STYPE.CL], 1] },
      ],
      '6-3': [
        { label: '1水母+1轻巡+4驱逐(E→G)', spec: [[STYPE.AV], 1, [STYPE.CL], 1, [STYPE.DD], 4] },
        { label: '1水母+1轻巡+1练巡+3驱逐(E→G)', spec: [[STYPE.AV], 1, [STYPE.CL], 1, [STYPE.CT], 1, [STYPE.DD], 3] },
        { label: '2水母+1轻巡+3驱逐(E→F)', spec: [[STYPE.AV], 2, [STYPE.CL], 1, [STYPE.DD], 3] },
        { label: '1水母+2轻巡+3驱逐', spec: [[STYPE.AV], 1, [STYPE.CL], 2, [STYPE.DD], 3] },
      ],
    };

    const list = templatesByMap[mapId] || [
      { label: '2正航+1轻母+1轻巡+2驱逐', spec: [[STYPE.CV], 2, [STYPE.CVL], 1, [STYPE.CL], 1, [STYPE.DD], 2] },
      { label: '1正航+1轻母+1轻巡+3驱逐', spec: [[STYPE.CV], 1, [STYPE.CVL], 1, [STYPE.CL], 1, [STYPE.DD], 3] },
    ];

    for (const tpl of list) {
      tplCount.tried++;
      if (compiled) {
        let tot = 0;
        for (let i = 0; i < tpl.spec.length; i += 2) tot += tpl.spec[i + 1];
        tot = Math.min(6, tot);
        tplCount.sizes.add(tot);
        if (compiled.maxShips != null && tot > compiled.maxShips) { tplCount.sizeSkipped++; templateFailures.push(`「${tpl.label}」舰数 ${tot} 超出 --max-ships ${compiled.maxShips}`); continue; }
        if (compiled.minShips != null && tot < compiled.minShips) { tplCount.sizeSkipped++; templateFailures.push(`「${tpl.label}」舰数 ${tot} 低于 --min-ships ${compiled.minShips}`); continue; }
      }
      const used = new Set();
      const ships = [];
      // Pre-place mustInclude ships first (preferring idle non-expedition/non-dock copies, deduplicating by remodel root ID)
      for (const reqName of (constraints.mustInclude || [])) {
        const found = findMustShip(usable, reqName, used);
        if (found) {
          used.add(shipIdentityKey(found));
          ships.push(found);
        }
      }
      prePlaceForConstraints(ships, used);
      // Fill remaining counts from template spec; skip template if required ship types are missing in port
      let expectedTotal = 0;
      let missingType = false;
      for (let i = 0; i < tpl.spec.length; i += 2) {
        const types = tpl.spec[i];
        const needTotal = tpl.spec[i + 1];
        expectedTotal += needTotal;
        const already = ships.filter((s) => types.includes(s.stype)).length;
        const rem = Math.max(0, needTotal - already);
        if (rem > 0) {
          const picked = pickTop(types, rem, used);
          if (picked.length < rem) { missingType = true; break; }
          ships.push(...picked);
        }
      }
      if (missingType || ships.length < Math.min(6, expectedTotal)) {
        templateFailures.push(`「${tpl.label}」可用舰数量不足（需要 ${tpl.spec.filter((_, i) => i % 2 === 0).map((ts, j) => `${ts.map((t) => STYPE_ZH[t] || t).join('/')}×${tpl.spec[j * 2 + 1]}`).join('、')}）`);
        continue;
      }
      // Enforce flagship type constraint (e.g. CL for 895, CV/CVL for 946)
      if (compiled) {
        // Wave 26: flagship by the combined predicate (flagshipTypes AND requireFlagShip), then the final constraint guard
        if (flagPredT) {
          const idx = ships.findIndex(flagPredT);
          if (idx < 0) {
            templateFailures.push(`「${tpl.label}」不含满足旗舰限制 ${FC.flagLimitText(compiled.flagTypes, compiled.flagNames)} 的舰`);
            const why = flagWhyT(); // (Wave 65: once -- which flagship candidates were filtered out, and why)
            if (why && !templateFailures.includes(why)) templateFailures.push(why);
            continue;
          }
          if (idx > 0) { const [fs] = ships.splice(idx, 1); ships.unshift(fs); }
        }
        const chk = FC.fleetSatisfies(ships.slice(0, 6), compiled);
        if (!chk.ok) {
          templateFailures.push(`「${tpl.label}」不满足任务约束：${chk.reasons.join('、')}`);
          continue;
        }
      } else if (constraints.flagshipTypes && constraints.flagshipTypes.length) {
        const idx = ships.findIndex((s) => constraints.flagshipTypes.includes(s.stype));
        if (idx < 0) {
          templateFailures.push(`「${tpl.label}」不含旗舰舰种限制 [${constraints.flagshipTypes.map((t) => STYPE_ZH[t] || t).join('/')}] 的舰`);
          continue;
        }
        if (idx > 0) { const [fs] = ships.splice(idx, 1); ships.unshift(fs); }
      }
      // Wave 26: when the constraint pre-placement changed the composition, say so in the label
      let tplLabel = tpl.label;
      if (compiled) {
        const fin = ships.slice(0, 6);
        let expTot = 0;
        let matchesSpec = true;
        for (let i = 0; i < tpl.spec.length; i += 2) {
          expTot += tpl.spec[i + 1];
          if (fin.filter((sh) => tpl.spec[i].includes(sh.stype)).length !== tpl.spec[i + 1]) matchesSpec = false;
        }
        if (!matchesSpec || fin.length !== Math.min(6, expTot)) tplLabel = `${tpl.label}（按约束调整）`;
      }
      // Phase L (addendum L4 P3): a template roster violating the map's sortie restrictions is skipped with a notice
      if (fleetLimitPred && !fleetLimitPred(ships.slice(0, 6))) {
        const msg = `「${tpl.label}」违反 ${mapId} 出击限制：${fleetLimitText(ships.slice(0, 6))}，已跳过`;
        templateFailures.push(msg);
        fleetLimitSkipped.push(msg);
        continue;
      }
      archetypes.push({ label: tplLabel, ships: ships.slice(0, 6) });
    }
  }

  if (!archetypes.length && compiled && tplCount.tried > 0 && tplCount.sizeSkipped === tplCount.tried) {
    // Wave 62 (audit62 O5): only the ship count failed -> no port-availability hints (more ships / lower minLv cannot help)
    const sizes = [...tplCount.sizes].sort((a, b) => a - b).join(' / ');
    const range = compiled.minShips != null && compiled.maxShips != null ? `--min-ships ${compiled.minShips} ~ --max-ships ${compiled.maxShips}`
      : (compiled.maxShips != null ? `--max-ships ${compiled.maxShips}` : `--min-ships ${compiled.minShips}`);
    throw optimizerError(
      `无可行编成（${mapId} 模板模式）：本图的预设模板均为 ${sizes} 艘编成，不满足 ${range}；模板模式不会增减模板的舰数，请改用全局寻优（CLI 加 --global，HTTP mode: "global"），它按舰数约束搜索编成。`,
      422, 'NO_FEASIBLE_FLEET', { templateFailures, templateShipCountOnly: true, taskConstraints: compiled.raw, reasons: templateFailures.slice() }
    );
  }
  if (!archetypes.length) {
    const avail = describePortAvailability(port, constraints);
    const why = templateFailures.length ? templateFailures.join('；') : '没有适用于该海域的预设模板';
    const relax = compiled ? '放宽任务约束、' : '';
    throw optimizerError(
      `无可行编成（${mapId} 模板模式）：${avail.text}；${why}。${avail.hints.length ? '可尝试：' + avail.hints.join('、') + '，' : ''}${relax ? '可' + relax : ''}或改用全局寻优 (--global)。`,
      422, 'NO_FEASIBLE_FLEET', { availability: avail, templateFailures, ...(compiled ? { taskConstraints: compiled.raw, reasons: templateFailures.slice() } : {}) }
    );
  }

  const hasDDSpecialCICandidate = archetypes.some((a) => a.ships.some((s) => s.stype === STYPE.DD && s.slotCount >= 3))
    && activeWarehouse.some((e) => e.type2 === ETYPE.SMALL_RADAR && (e.los || 0) >= 5);
  const hasNightAuxGear = activeWarehouse.some((e) => isSearchlightEq(e) || e.type2 === ETYPE.STAR_SHELL || e.type2 === ETYPE.LOOKOUT || isNightReconEq(e));
  const hasType3Shell = activeWarehouse.some((e) => e.type2 === ETYPE.TYPE3_SHELL);
  // 夜战空母 variants only when the warehouse can actually build one (NOAP or intrinsic night carrier + >= 1 NF/NTB/NDB)
  const hasNightCarrierKit = hasNightCarrierGear(activeWarehouse, port.ships)
    && archetypes.some((a) => a.ships.some(isNightCarrierHull));
  const profiles = isPureASWMap
    ? [
        { name: '单横反潜(全反潜装)', aimASPlus: false, ddAACI: false, antiSub: 'full', formation: 5 },
      ]
    : traits.bossHasSubs
      ? [
          { name: '单横反潜(全反潜装)', aimASPlus: false, ddAACI: false, antiSub: 'full', formation: 5 },
          { name: '单横混合反潜(反潜+主炮)', aimASPlus: false, ddAACI: false, antiSub: 'hybrid', formation: 5 },
          { name: '梯形混合反潜(反潜+主炮)', aimASPlus: false, ddAACI: false, antiSub: 'hybrid', formation: 4 },
          { name: '单横道中+梯形Boss(混合反潜)', aimASPlus: false, ddAACI: false, antiSub: 'hybrid', formation: 5, bossFormation: 4 },
          // Wave 56 (geminireview §38): a sub in some boss comp must not lock every start into 単横 / 梯形 anti-sub kits: the
          // surface plan (単縦; pure-sub nodes still switch to 単横 by themselves) and its light variant (OASW ships 2 guns + sonar)
          { name: '单纵水面火力', aimASPlus: false, ddAACI: false, antiSub: 'none', formation: 1 },
          { name: '单纵先制舰单声呐', aimASPlus: false, ddAACI: false, antiSub: 'light', formation: 1 },
          { name: '单纵先制舰单声呐(少战多攻)', aimASPlus: false, airScale: 0.72, ddAACI: false, antiSub: 'light', formation: 1 },
        ]
      : traits.bossHasInstallation
        ? [
            { name: '对陆强攻(空母打陆+三式弹/喷进炮)', aimASPlus: false, ddAACI: false, antiInstall: true, cvAntiInstall: true, formation: 1 },
            { name: '对陆清杂(空母清杂+炮舰对陆)', aimASPlus: false, ddAACI: false, antiInstall: true, cvAntiInstall: false, formation: 1 },
            { name: '对陆重配(双对陆装+空母打陆)', aimASPlus: false, ddAACI: false, antiInstall: true, antiInstallHeavy: true, cvAntiInstall: true, formation: 1 },
            { name: '空确对陆强攻(稳护航)', aimASPlus: true, ddAACI: false, antiInstall: true, cvAntiInstall: true, formation: 1 },
            { name: '复纵道中+单纵Boss(对陆强攻)', aimASPlus: false, ddAACI: false, antiInstall: true, cvAntiInstall: true, formation: 2, bossFormation: 1 },
            ...(hasNightAuxGear ? [{ name: '对陆+夜战辅助(探照灯/见张员)', aimASPlus: false, ddAACI: false, antiInstall: true, cvAntiInstall: true, nightAux: true, formation: 1 }] : []),
            ...(hasNightCarrierKit ? [{ name: '对陆+夜战空母(夜间作战航空要员)', aimASPlus: false, ddAACI: false, antiInstall: true, cvAntiInstall: true, nightCarrier: true, formation: 1 }] : []),
            // §92 C (engine picker only): destroyers without a main gun -- every slot the engine's best anti-installation items
            ...(aiEngineT ? [{ name: '对陆全装(驱逐三对陆)', aimASPlus: false, ddAACI: false, antiInstall: true, antiInstallHeavy: true, antiInstallFull: true, cvAntiInstall: true, formation: 1 }] : []),
          ]
        : [
            { name: '空优+全火力(单纵)', aimASPlus: false, ddAACI: false, formation: 1 },
            { name: '空确+稳护航(单纵)', aimASPlus: true,  ddAACI: false, formation: 1 },
            { name: '空优+对空CI(单纵)', aimASPlus: false, ddAACI: true,  formation: 1 },
            { name: '空确+对空CI(单纵)', aimASPlus: true,  ddAACI: true,  formation: 1 },
            { name: '空确+复纵道中(Boss单纵)', aimASPlus: true, ddAACI: true, formation: 2, bossFormation: 1 },
            { name: '空优+梯形道中(Boss单纵)', aimASPlus: false, ddAACI: false, formation: 4, bossFormation: 1 },
            ...(mapDef.losCn > 0 && mapDef.losReq > 0 ? [{ name: '空优+全火力(空母补索敌)', aimASPlus: false, ddAACI: false, losCarrierFirst: true, formation: 1 }] : []),
            ...(hasNightAuxGear ? [{ name: '空优+夜战辅助(探照灯/见张员)', aimASPlus: false, ddAACI: false, nightAux: true, formation: 1 }] : []),
            ...(traits.hasInstallation && hasType3Shell ? [{ name: '空优+道中对陆(三式弹)', aimASPlus: false, ddAACI: false, antiInstall: true, cvAntiInstall: false, formation: 1 }] : []),
            ...(hasDDSpecialCICandidate ? [{ name: '空优+主鱼电CI(单纵)', aimASPlus: false, ddAACI: false, ddSpecialCI: true, formation: 1 }] : []),
            ...(hasNightCarrierKit ? [
              { name: '空优+夜战空母(夜间作战航空要员)', aimASPlus: false, ddAACI: false, nightCarrier: true, formation: 1 },
              ...(hasNightAuxGear ? [{ name: '空优+夜战空母+夜战辅助', aimASPlus: false, ddAACI: false, nightCarrier: true, nightAux: true, formation: 1 }] : []),
            ] : []),
          ];

  // Wave 106 (geminireview3 §89-1): an archetype with a cruiser able to carry one of the warehouse's midget subs -> the first
  // profile also without the cruiser midgets (the loadout before; the midget one is every profile's default)
  const whMidgets = activeWarehouse.filter((e) => EA.isMidgetSub(e));
  if (whMidgets.length && !isPureASWMap && !traits.bossHasSubs && !traits.bossHasInstallation
    && archetypes.some((a) => a.ships.some((s) => EA.DA_CRUISER_STYPES.has(s.stype) && (s.slotCount || 0) >= 3 && whMidgets.some((e) => canEquip(s, e))))) {
    profiles.push({ ...profiles[0], name: `${profiles[0].name}+巡洋舰不带甲标`, cruiserMidget: false });
  }
  if (!isPureASWMap && archetypes.some((a) => a.ships.some(isNightCarrierHull))) {
    profiles.push({ ...profiles[0], name: '空母攻击机大格', carrierStrike: true });
  }
  if (!isPureASWMap && !traits.bossHasInstallation && archetypes.some((a) => a.ships.some((s) => s.stype === STYPE.SSV && s.lv >= 10))) {
    for (const [ssvMode, name] of Object.entries(EA.SSV_PROFILES)) profiles.push({ ...profiles[0], name, ssvMode });
  }
  // Wave 117 (geminireview3 §98-1): an archetype with a destroyer of luck >= 40 (isHighLuckDD) on a surface map -> the first
  // profile also with that destroyer on two guns + radar (profile.ddNoTCI; every profile's default is her torpedo cut-in), so
  // the simulation chooses between them. constraints.ddLuckProfiles: false = none.
  if (constraints.ddLuckProfiles !== false && !isPureASWMap && !traits.bossHasSubs && !traits.bossHasInstallation
    && archetypes.some((a) => a.ships.some(isHighLuckDD))) {
    profiles.push({ ...profiles[0], name: `${profiles[0].name}+高运驱双炮`, ddNoTCI: true });
  }
  // Wave 117 (§98-2): the 主魚電 profile's loadout before the fix (主魚電 on the other destroyers, the torpedo cut-in on the high-luck
  // ones) stays as a profile of its own beside it (globalOptimizer Stage 2 does the same). Off with ddSpecialCIFirst.
  if (constraints.ddSpecialCIFirst !== false && archetypes.some((a) => a.ships.some((s) => isHighLuckDD(s) && s.stype === STYPE.DD && (s.slotCount || 0) >= 3))) {
    const pS = profiles.find((p) => p.ddSpecialCI);
    if (pS) profiles.push({ ...pS, name: `${pS.name}+高运驱留鱼雷`, ddSpecialFirst: false });
  }
  // Wave 43: mixed sub + surface nodes of this run (the formation is chosen before the enemy is shown, so the engine no longer
  // switches to 単横 per drawn comp there) -> the first profile with 単横 on those nodes + a hybrid anti-sub variant. Anti-sub
  // maps already default to 単横; every map without mixed nodes keeps its profile list.
  const mixedNodesT = Object.keys(mixedSubNodes(mapDef, ENEMIES, { hqLevel, gaugePhase, assumeHqSub: !!constraints.assumeHqSub, gaugeLeft }));
  if (mixedNodesT.length && !isASWBossMap) {
    const nodeForms = Object.fromEntries(mixedNodesT.map((n) => [n, 5]));
    const p0 = profiles[0];
    profiles.push(
      { ...p0, name: `${p0.name}+混潜点单横`, nodeForms },
      { name: '混合反潜+混潜点单横', aimASPlus: false, ddAACI: false, antiSub: 'hybrid', formation: p0.formation || 1, ...(p0.bossFormation ? { bossFormation: p0.bossFormation } : {}), nodeForms },
    );
  }
  // Wave 52 (geminireview §35-B): an archetype route where anti-air matters (aaciRouteRelevant) -> the first profile + the
  // table-driven AACI kit (profile.aaci: best kit of any ship type, e.g. a battleship's #4 / #6), and on LoS-gated maps its
  // LoS-keeping variant (aaci 'los'); other maps unchanged. constraints.aaciKits === false (library / tests): none.
  if (constraints.aaciKits !== false && !isPureASWMap && archetypes.some((a) => aaciRouteRelevant(a.ships, mapDef, hqLevel, routeChoicesC || undefined, gaugePhase, gaugeLeft))) {
    // (Wave 56: on a sub-boss map the AACI kit goes on the light surface plan, not on the full anti-sub first profile)
    const p0 = (traits.bossHasSubs && profiles.find((p) => p.antiSub === 'light')) || profiles[0];
    profiles.push({ ...p0, name: `${p0.name}+对空CI(全舰种)`, aaci: true });
    if (mapChecksLoS(mapDef)) profiles.push({ ...p0, name: `${p0.name}+对空CI(全舰种,保索敌)`, aaci: 'los' });
    // Wave 59 (§40): heavy-air route -> + kits on several ships
    if (archetypes.some((a) => aaciMultiRoute(a.ships, mapDef, hqLevel, routeChoicesC || undefined, gaugePhase, gaugeLeft))) {
      profiles.push({ ...p0, name: `${p0.name}+对空CI(多舰)`, aaci: true, aaciMulti: true });
    }
  }

  // Ship special attacks: for every archetype holding a touch-capable flagship candidate, add ONE reordered copy (best touch,
  // smallest order change) with touch formation profiles. Pure-ASW maps have no surface target, so no touch there.
  // §92-1 / §92-3 (constraints.touchPlanV2: false = before §92): the arrangements ranked by the shooter-weighted value on the bare
  // ships (the first 3 + the legacy one when it differs: touchPicks), and en-route hotspot plans screened in a second phase below.
  const touchV2 = constraints.touchPlanV2 !== false;
  // §92 A2 (geminireview3 §92-4, constraints.touchGear: false = none): every touch profile also with the touch gear
  // (touchGearProfiles, beside the plain one -- one equal to a loadout built before is not screened)
  const touchGearOn = constraints.touchGear !== false;
  const touchArchs = [];
  if (!isPureASWMap) {
    for (const arch of archetypes) {
      // Wave 26: flagPred (requireFlagShip) and --lock-order (only the given order: formation-only touch profiles)
      const tOpts = {
        flagshipTypes: constraints.flagshipTypes,
        ...(compiled && compiled.flagPred ? { flagPred: compiled.flagPred } : {}),
        ...(fixedR && fixedR.lockOrder ? { lockOrder: true } : {}),
        ...(constraints.touchKongouByShip === false ? { kongouKey: 'pref' } : {}), // (§95-2: false = one Kongou-class entry per preference)
      };
      const arrs = findTouchArrangements(arch.ships, { ...tOpts, ...(touchV2 ? { ignoreEquips: true } : { legacyValue: true }) });
      if (!arrs.length) continue;
      const picks = touchV2 ? touchPicks(arrs, findTouchArrangements(arch.ships, { ...tOpts, legacyValue: true })[0]) : [arrs[0]];
      for (const a of picks) {
        // displacement 0 + unchanged formations = exactly a base profile run (review P3-5): skip those copies
        const tAll = touchProfilesFor(a, profiles, traits.bossNode);
        const tProfiles = tAll.filter((p) => a.displacement || p.touchFormationChanged);
        // (§92-1: an arrangement without a profile of its own still gets its hotspot plans in phase 2)
        if (!tProfiles.length && !touchV2 && !touchGearOn) continue;
        touchArchs.push({ label: a.displacement ? `${arch.label}·${a.label}排序` : arch.label, ships: a.ships, touch: a, profiles: touchGearOn ? [...tProfiles, ...touchGearProfiles(tAll)] : tProfiles, srcArch: arch });
      }
    }
  }
  const screenJobs = [...archetypes.map((arch) => ({ arch, profs: profiles })), ...touchArchs.map((t) => ({ arch: t, profs: t.profiles }))];

  // Deterministic default seed (matching globalOptimizer) so repeated template runs are reproducible; pass seed: false for random
  const seed = constraints.seed === false ? null : ((constraints.seed != null ? Number(constraints.seed) : 20261128) >>> 0);
  const assumeHqSub = !!constraints.assumeHqSub;
  const useEmpirical = constraints.useEmpirical !== false;
  // Wave 20: resolve the empirical comp table once (live / seed / compAsOf) so every candidate is scored on the same data
  const compTbl = useEmpirical
    ? (resolveCompTableForOptions({ empiricalCompWeights: constraints.empiricalCompWeights, compAsOf: constraints.compAsOf, compSource: constraints.compSource }) || NO_COMP_TABLE)
    : undefined;
  // audit19 P2-1 / P3-6: resolve (and validate: invalid -> 400) the comp model once; candidates get the resolved object
  const compModelResolved = resolveCompModel(compModelOptsFrom({ compModel: constraints.compModel }), useEmpirical ? compTbl : null);
  const compModel = useEmpirical ? compModelResolved : (constraints.compModel || undefined);
  // Wave 37: '' = unset under the time rule (same as costModel.resolveTimeRule, the key suffix and the engine); the legacy
  // rule keeps the pre-Wave-37 Number('') = 0
  const costNum = (v) => (v != null && (constraints.bucketRule === 'legacy' || v !== '') ? Number(v) : undefined);
  const bucketCost = costNum(constraints.bucketCost);
  const repairMinuteCost = costNum(constraints.repairMinuteCost);
  // Wave 27: resource weights / bucket rule (templates rank by rate, so they only change the reported costs).
  // Wave 37: time rule by default (extra.bucketMinutes, info always set); bucketRule 'legacy' = pre-Wave-37 options / info.
  const costOpts = CM.resolveCostOptions(constraints, port);
  // Block 9 B: every batch runs on the native kernel -- one compiled batch + kernel call per group of runs (report mode: template
  // runs are small and their results are shown as they are). The worker pool (constraints._mcPool) no longer simulates.
  const runOne = (equipped, opts) => KS.runMonteCarloKernel(equipped, mapDef, ENEMIES, opts);
  const runMany = (items) => (items.length ? KS.runManyKernel(items, mapDef, ENEMIES) : []);
  const screenItems = [];
  const screened = [];
  // Wave 61 (objective 'tp'): the first 3 profiles x the archetype's TP rungs (transport.tpLadder), every further profile at the middle
  // rung (same expansion as the global optimizer's Stage 2)
  const tpTemplateProfs = (ships, profs) => {
    const H = tpLeftT != null ? tpLeftT : mapDef.gauge.tp;
    const rungs = TR.tpLadder(H, TR.shipTypeTp(ships), fleetTpPotential(ships, activeWarehouse));
    if (!rungs.length) return profs;
    const mid = rungs[Math.floor((rungs.length - 1) / 2)];
    const out = [];
    for (const p of profs.slice(0, 3)) for (const r of rungs) out.push({ ...p, name: `${p.name}+运输TP≥${r.tp}(${r.runs})`, tpTarget: r.tp });
    for (const p of profs.slice(3)) out.push({ ...p, name: `${p.name}+运输TP≥${mid.tp}`, tpTarget: mid.tp });
    return out;
  };
  // One screen item of archetype `arch` with profile `prof` (null: skipped / the required gear does not fit); also used by the
  // §92-1 hotspot phase below
  const buildScreenItem = (arch, prof) => {
    {
      if (prof.nightCarrier && !arch.ships.some(isNightCarrierHull)) return null;
      const equipped = autoEquipFleet(arch.ships, mapDef, activeWarehouse, hqLevel, { ...prof, gaugePhase, ...glOpt, assumeHqSub, ...(reqRules ? { requireEquip: reqRules } : {}), ...(routeChoicesC ? { routeChoices: routeChoicesC } : {}), ...(lbasProf || {}), ...exProfTD, ...aiProfT, ...(losGoalT ? { losGoalNodes: losGoalT } : {}) });
      if (reqRules) { // Wave 28: a template that cannot carry the required gear fails (templateFailures)
        const chk = ER.countReq(equipped, reqRules);
        if (!chk.ok) {
          equipRuleFailed++;
          const msg = `「${arch.label}」装备约束无法满足：${chk.deficits.map((d) => `${d.text} 只有 ${d.have} 件${d.needShips > 1 ? `/${d.ships} 艘` : ''}`).join('、')}`;
          if (!templateFailures.includes(msg)) templateFailures.push(msg);
          return null;
        }
      }
      const bossNode = traits.bossNode;
      const nodeFormations = { ...airRaidNodeForms(mapDef, equipped.length, nightAir) }; // (Wave 49: 輪形 on air-raid nodes)
      if (prof.bossFormation && bossNode && !isPureASWMap) nodeFormations[bossNode] = prof.bossFormation;
      if (prof.nodeForms) for (const [n, f] of Object.entries(prof.nodeForms)) if (n !== bossNode) nodeFormations[n] = f; // Wave 43
      return { arch, prof, equipped, nodeFormations, opts: {
        trials: screenTrials,
        hqLevel,
        gaugePhase,
        ...glOpt,
        ...tpOptT, // (Wave 61)
        ...(constraints.battleDetection === false ? { battleDetection: false } : {}), // (Wave 59)
        assumeHqSub,
        useEmpirical,
        empiricalCompWeights: compTbl,
        compModel,
        bucketCost,
        repairMinuteCost,
        formation: prof.formation,
        nodeFormations,
        nightOnBoss: !isPureASWMap,
        fullHpStart: true,
        condOverride,
        strongMaelstromProb: constraints.strongMaelstromProb,
        seed: seed != null ? ((seed ^ 0x13579bdf) >>> 0) : null,
        ...costOpts.extra,
        ...mtOpt,
        ...(lbasOpt || {}),
        ...supportOptT(equipped, undefined, undefined, undefined, { formation: prof.formation || 1, nodeFormations }), // Wave 104
      } };
    }
  };
  // (§92 A2: a touch-gear item whose loadout and formations equal an item built before is left out)
  const itemSigs = touchArchs.length ? new Set() : null;
  const itemSig = (it) => `${it.equipped.map((x) => `${x.rosterId}[${x.equips.map((e) => (e ? e._uid : '_')).join(',')}]${x.exEquip ? x.exEquip._uid : ''}`).join('|')}@${it.prof.formation || 1}${JSON.stringify(it.nodeFormations)}`;
  for (const { arch, profs } of screenJobs) {
    for (const prof of (tpObjT ? tpTemplateProfs(arch.ships, profs) : profs)) {
      if (prof.carrierStrike && !arch.ships.some(isNightCarrierHull)) continue;
      if (prof.ssvMode && !arch.ships.some((s) => s.stype === STYPE.SSV && s.lv >= 10)) continue;
      const it = buildScreenItem(arch, prof);
      if (it && itemSigs) {
        const sg = itemSig(it);
        if (prof.touchGear && itemSigs.has(sg)) continue;
        itemSigs.add(sg);
      }
      if (it) screenItems.push(it);
    }
  }
  if (reqRules && !screenItems.length) {
    throw optimizerError(`无可行编成（${mapId} 模板模式）：${templateFailures.join('；') || ER.infeasibleText(reqRules, activeWarehouse)}。`, 422, 'NO_FEASIBLE_FLEET',
      { reasons: templateFailures.slice(), equipRules: equipRules.text });
  }
  const pushScreened = (items, resList) => {
    for (let si = 0; si < items.length; si++) {
      const { arch, prof, equipped, nodeFormations } = items[si];
      const res = resList[si];
      // (Wave 61: rates[metricKeyOf] = the former bossA / bossFlagKill / bossS choice for every other objective; tp -> tpScore)
      const score = isCount ? OBJ.objectiveScalar(res, objective, constraints) : res.rates[OBJ.metricKeyOf(objective)];
      screened.push({ label: `${arch.label} | ${prof.name}`, archLabel: arch.label, profName: prof.name, equipped, prof, nodeFormations, score, res });
    }
  };
  const screenRes = runMany(screenItems);
  pushScreened(screenItems, screenRes);
  // §92-1 (touchPlanV2): phase 2 -- for every touch arrangement (not Kongou-class) the en-route hotspot plans
  // (touchHotspotProfilesFor: the touch formation at one taiha-retreat node, touchHotspotNodes of the source archetype's first
  // screened profile), built and screened like phase 1 on the same seed (phase 1 numbers unchanged); none without a touch
  // arrangement -> nothing runs, the template is unchanged.
  if (touchV2 && touchArchs.length) {
    const hsItems = [];
    for (const t of touchArchs) {
      if (t.touch.kind === 'kongouTouch') continue;
      const si0 = screenItems.findIndex((x) => x.arch === t.srcArch);
      if (si0 < 0) continue;
      const hs = touchHotspotNodes(mapDef, ENEMIES, screenRes[si0], { exclude: [traits.bossNode], nightAir });
      const hsProfs = touchHotspotProfilesFor(t.touch, profiles, hs);
      for (const prof of (tpObjT ? tpTemplateProfs(t.ships, hsProfs) : hsProfs)) {
        const it = buildScreenItem(t, prof);
        if (it) hsItems.push(it);
      }
    }
    if (hsItems.length) pushScreened(hsItems, runMany(hsItems));
  }

  const breakTie = (a, b) => objective === 'bossS' && a.bossS > 0
    ? b.bossReach - a.bossReach || b.bossDayS - a.bossDayS || b.bossA - a.bossA
    : b.bossA - a.bossA || b.bossReach - a.bossReach;
  screened.sort((a, b) => b.score - a.score || breakTie(a.res.rates, b.res.rates));

  // Deduplicate top candidates by exact ship+equip signature
  const deduped = [];
  const seen = new Set();
  for (const item of screened) {
    const sig = item.equipped.map((s) => `${s.name}:${s.equips.map((e) => (e ? e.id : '_')).join(',')}{${s.exEquip ? s.exEquip.id : ''}}`).join('|')
      + '@' + item.prof.formation + '/' + (item.nodeFormations && traits.bossNode ? (item.nodeFormations[traits.bossNode] || '') : '')
      + (item.prof.nodeForms ? `/${JSON.stringify(item.prof.nodeForms)}` : ''); // Wave 43 (only on the mixed-sub profiles)
    if (seen.has(sig)) continue;
    seen.add(sig);
    deduped.push(item);
    if (deduped.length >= 6) break;
  }

  // Two-pass decoupled evaluation (eliminates Winner's Curse in template mode, Audit #5 P2):
  // Pass A (rankSeed): rank deduped TOP candidates without peeking at Pass B draws;
  // Pass B (reportSeed): report unbiased rates, CIs, and paired vsTop1 on a brand-new independent CRN seed without re-sorting!
  const metricKey = OBJ.metricKeyOf(objective);
  const lowValOf = (res) => (isCount ? valueOf(res) : res.rates.bossReach);
  const rankSeed = seed != null ? ((seed ^ 0x2468ace0) >>> 0) : null;
  const reportSeed = seed != null ? ((seed ^ 0x3579bdf1) >>> 0) : null;
  const tiebreakSeed = seed != null ? ((seed ^ 0x5bd1e995) >>> 0) : null;
  const simOpts = (item, trials, sd, collect = false) => ({
    trials,
    hqLevel,
    gaugePhase,
    ...glOpt,
    ...tpOptT, // (Wave 61)
    ...(constraints.battleDetection === false ? { battleDetection: false } : {}), // (Wave 59: tests / attribution only)
    assumeHqSub,
    useEmpirical,
    empiricalCompWeights: compTbl,
    compModel,
    bucketCost,
    repairMinuteCost,
    formation: item.prof.formation,
    nodeFormations: item.nodeFormations,
    nightOnBoss: !isPureASWMap,
    fullHpStart: true,
    condOverride,
    strongMaelstromProb: constraints.strongMaelstromProb,
    seed: sd,
    collectTrials: collect,
    ...costOpts.extra,
    ...mtOpt,
    ...(lbasOpt || {}),
    ...supportOptT(item.equipped, item.supportMode, item.supportTier, undefined, formsOfItem(item)), // Wave 104
  });
  const stats = { candidates: screened.length, filteredLowReach: 0, filteredLowReachPassA: 0, filteredLowReachPassB: 0, reorderedByTiebreak: null };
  // Wave 26 (only present when used)
  if (fixedR) stats.fixedRoster = { source: fixedR.source, fleetNo: fixedR.fleetNo, rosterIds: archetypes[0].ships.map((s) => s.rosterId), lockOrder: fixedR.lockOrder, exemptions: fixedR.exemptions.slice() };
  if (compiled) stats.taskConstraints = { raw: compiled.raw, text: compiled.text, warnings: compiled.warnings.slice(), ...(minLvExemptT.length ? { minLvExempt: minLvExemptT } : {}), archetypes: archetypes.length, templateFailures: templateFailures.slice() };
  if (costOpts.info) stats.costModel = costOpts.info; // Wave 27 (only when used)
  if (equipRules) stats.equipRules = { text: equipRules.text, ban: equipRules.banLabels, require: (reqRules || []).map((r) => r.text), banInfo: port.equipBanInfo || null, templateProfilesFailed: equipRuleFailed }; // Wave 28
  if (metricTargets) stats.metricTargets = metricTargets; // Wave 28
  if (fleetLimitPred) stats.fleetLimits = { skipped: fleetLimitSkipped.slice() }; // Phase L (only on maps with sortie restrictions)
  if (lbasRelease && !lbasRun) stats.lbasRelease = true; // Phase L: lbas off + release
  if (lbasRun) { // Phase L (only with constraints.lbas)
    stats.lbasMode = lbasRun.mode;
    stats.lbas = { mode: lbasRun.mode, release: lbasRun.release, staticDefault: lbasRun.mode === 'auto', warnings: lbasCtx.warnings.slice(), plan: LP.describe(lbasCtx, lbasT, null) };
  }
  // TOP filler filter (P3): never pad the list with a plan that cannot reach the boss or reaches it < 30% as often as #1
  const lowReach = (reach, top1Reach) => reach === 0 || reach < top1Reach * 0.3;
  // Pass A uses the full finalTrials budget: at 600 trials the paired SE (~2.4pp) let 3~4pp real gaps flip in ~16% of seeds (Wave 18 review).
  const rankTrials = Math.min(finalTrials, 3000);
  let passA = null;
  if (deduped.length > 1) {
    const rks = runMany(deduped.map((item) => ({ equipped: item.equipped, opts: simOpts(item, rankTrials, rankSeed) })));
    const ranked = deduped.map((item, i) => ({ item, rk: rks[i] }));
    ranked.sort((a, b) => (
      valueOf(b.rk) - valueOf(a.rk)
      || breakTie(a.rk.rates, b.rk.rates)
    ));
    const top1ReachA = lowValOf(ranked[0].rk);
    const kept = ranked.filter((x, i) => i === 0 || !lowReach(lowValOf(x.rk), top1ReachA));
    stats.filteredLowReachPassA = ranked.length - kept.length;
    passA = new Map(kept.map((x) => [x.item, x.rk]));
    deduped.splice(0, deduped.length, ...kept.map((x) => x.item));
  }

  const toOutput = (item, res, collected) => {
    const warnings = [];
    if (isCount && OBJ.countMean(res, objective) === 0) {
      warnings.push(`目标期望为 0：当前模板编成到不了 ${OBJ.targetSpecText(metricTargets, mapDef)} 或无法取得要求评价/击沉。`);
    } else if (isCount) {
      // count objective: boss reach is not the target
    } else if (res.rates.bossReach === 0) {
      warnings.push('Boss 到达率为 0%：当前模板编成无法满足该海域带路或索敌条件，请改用全局寻优 (--global) 或调整约束。');
    } else if (res.rates.bossReach < 20) {
      warnings.push(`Boss 到达率偏低 (${res.rates.bossReach}%)，请检查航速/索敌/舰种带路条件。`);
    }
    const expNames = item.equipped.filter((s) => s.inExpedition).map((s) => s.name);
    if (expNames.length) {
      warnings.push(`舰队包含远征中舰娘（${expNames.join('、')}），出击前需先召回/等远征结束。`);
    }
    const dockNames = item.equipped.filter((s) => s.inDock).map((s) => s.name);
    if (dockNames.length) {
      warnings.push(`舰队包含入渠修理中舰娘（${dockNames.join('、')}），出击前需先完成入渠或使用修复桶。`);
    }
    // Wave 26: fixed-roster exemptions (expedition / dock already have their own lines above)
    if (fixedR) for (const ex of fixedR.exemptions) if (!/远征中|入渠中/.test(ex)) warnings.push(ex);
    // HQ-window fallback to wiki equal weights (or empirical table out of date) changes the enemy mix. It is NOT pushed into
    // `warnings` (audit18 P3-1): result.empiricalCompNotice is already shown on its own by cli.js printResult (⚠️ 权重提示)
    // and public/index.html renderResultBlock (compNoticeHtml), so adding it here displayed the same notice twice.
    const cleanResult = { ...res };
    delete cleanResult.trialMetrics;
    return {
      label: item.label,
      archLabel: item.archLabel,
      profName: item.profName,
      prof: { ...item.prof },
      formation: item.prof.formation,
      nodeFormations: { ...item.nodeFormations },
      bossFormation: item.prof.bossFormation || item.prof.formation,
      specialAttack: touchPlanInfo(item.equipped, item.prof.formation, item.nodeFormations, traits.bossNode),
      condUsed: condOverride == null ? 'snapshot' : condOverride,
      warnings,
      equipPoolUids: item.equipped.map((s) => s.equips.map((e) => (e && e._uid != null ? e._uid : null))),
      exEquipPoolUids: item.equipped.map((s) => (s.exEquip && s.exEquip._uid != null ? s.exEquip._uid : null)),
      ships: item.equipped.map((s, idx) => ({
        slot: idx + 1,
        rosterId: s.rosterId,
        name: s.name,
        typeName: s.typeName,
        lv: s.lv,
        inExpedition: !!s.inExpedition,
        inDock: !!s.inDock,
        equips: s.equips.map((e) => (e ? `${e.name}${e.lv ? ' ★' + e.lv : ''}${e.alv ? ' 熟练' + e.alv : ''}` : '(空)')),
        equipItems: s.equips.map((e) => (e ? { id: e.id, name: e.name, lv: e.lv || 0, alv: e.alv || 0 } : null)),
        exEquip: s.exEquip ? `${s.exEquip.name}${s.exEquip.lv ? ' ★' + s.exEquip.lv : ''}` : null,
        exEquipItem: s.exEquip ? { id: s.exEquip.id, name: s.exEquip.name, lv: s.exEquip.lv || 0, alv: s.exEquip.alv || 0 } : null,
        ...(s.exEquipAdded ? { exEquipAdded: true } : {}), // Wave 35: joint ex-slot choice differs from the port's ex item
      })),
      ...(EA.anchorageRepairNote(item.equipped) ? { auxNote: EA.anchorageRepairNote(item.equipped) } : {}), // Wave 42: 工作艦 note
      result: cleanResult,
      ...(lbasT ? { lbas: LP.describe(lbasCtx, lbasT, res.lbas) } : {}), // Phase L (L45 contract; only with LBAS)
      ...(supportCtxT ? { support: SPP.describe(supportCtxT, supportPlanT(item.equipped, undefined, undefined, undefined, formsOfItem(item)), res.support) } : {}), // Wave 104
      _item: item,
      _trialMetrics: collected ? res.trialMetrics : null,
    };
  };

  // Internal fast path for globalOptimizer's template baseline: return the Pass A ranking (no Pass B), since the
  // caller re-evaluates #1 on its own independent reportSeed anyway.
  if (constraints._passAOnly) {
    const outA = deduped.map((item) => {
      const res = (passA && passA.get(item)) || runOne(item.equipped, simOpts(item, rankTrials, rankSeed));
      const o = toOutput(item, res, false);
      delete o._item; delete o._trialMetrics;
      return o;
    });
    outA.stats = { ...stats, passAOnly: true, rankTrials };
    return outA;
  }

  const collectTrials = deduped.length > 1 && finalTrials >= 1000;
  const passBT0 = Date.now(); // Wave 27: wall time per sortie of Pass B (time check of --compare-sparkle)
  const passBRes = runMany(deduped.map((item) => ({ equipped: item.equipped, opts: simOpts(item, finalTrials, reportSeed, collectTrials) })));
  const passBMsPerSortie = (Date.now() - passBT0) / Math.max(1, deduped.length * finalTrials);
  let top = deduped.map((item, i) => toOutput(item, passBRes[i], collectTrials));

  // Pass B filler filter (same 0% / < 30%-of-#1 reach rule on the unbiased report sample)
  if (top.length > 1) {
    const r1 = lowValOf(top[0].result);
    const keptB = top.filter((t, i) => i === 0 || !lowReach(lowValOf(t.result), r1));
    stats.filteredLowReachPassB = top.length - keptB.length;
    top = keptB;
  }
  stats.filteredLowReach = stats.filteredLowReachPassA + stats.filteredLowReachPassB;

  // Preserve Pass A ranking order (do NOT re-sort on reportSeed, eliminating Winner's Curse!)
  // Compare #2..#6 vs #1 on Pass B CRN draws to flag statistically tied alternatives.
  const fillVsTop1 = () => {
    if (top.length <= 1) return;
    if (collectTrials && top[0]._trialMetrics) {
      const top1Metrics = top[0]._trialMetrics;
      for (let i = 1; i < top.length; i++) {
        const cmp = pairedCompare(top1Metrics[metricKey], top[i]._trialMetrics[metricKey], true);
        top[i].vsTop1 = buildVsTop1(metricKey, cmp, OBJ.objectiveKind(objective));
        if (tpObjT) { top[i].vsTop1.expectedSorties = OBJ.expectedSortiesOf(top[i].result); top[i].vsTop1.top1ExpectedSorties = OBJ.expectedSortiesOf(top[0].result); } // (Wave 61)
      }
    } else {
      for (let i = 1; i < top.length; i++) top[i].vsTop1 = null;
    }
  };
  fillVsTop1();

  // Pass B significant reversal (P3): a candidate significantly ahead of #1 on the report sample gets a third, independent
  // tie-break sample; the tie-break winner becomes #1 (recorded in reorderedByTiebreak so the reorder stays auditable).
  if (collectTrials && top.length > 1) {
    let chal = -1;
    for (let i = 1; i < top.length; i++) {
      if (top[i].vsTop1 && top[i].vsTop1.better && (chal < 0 || top[i].vsTop1.z > top[chal].vsTop1.z)) chal = i;
    }
    if (chal > 0) {
      const [tA, tB] = runMany([top[0]._item, top[chal]._item].map((it) => ({ equipped: it.equipped, opts: simOpts(it, finalTrials, tiebreakSeed, true) })));
      const tcmp = pairedCompare(tA.trialMetrics[metricKey], tB.trialMetrics[metricKey], true);
      const info = {
        challengerRank: chal + 1,
        challengerLabel: top[chal].label,
        previousTop1Label: top[0].label,
        tiebreakSeed,
        tiebreakTrials: finalTrials,
        metric: metricKey,
        deltaPct: isCount ? null : Number((tcmp.meanDiff * 100).toFixed(1)),
        ci95Pct: isCount ? null : Number((tcmp.ci95 * 100).toFixed(1)),
        ...(isCount ? { kind: 'count', delta: Number(tcmp.meanDiff.toFixed(3)), ci95: Number(tcmp.ci95.toFixed(3)) } : {}),
        z: Number(tcmp.z.toFixed(2)),
        // Promotion rule = global mode (globalOptimizer: promoted = scB > scA on the same tie-break sample; for the rate
        // objectives used here that is the same direction test). audit18 P3-3: the entry gate is already a significant
        // Pass B reversal (vsTop1.better, z >= 1.96 on an independent sample); the tie-break is a third, selection-free
        // sample that only settles the direction, so the point estimate decides. Demanding z >= 1.96 again would keep a
        // Pass A #1 that an independent sample already shows to be significantly worse whenever the true gap is moderate.
        promoted: tcmp.meanDiff > 0,
      };
      if (info.promoted) {
        // audit18 P3-3: the challenger was selected BECAUSE it looked significantly better on Pass B, so its Pass B numbers
        // carry selection bias -> rebuild both compared entries (new #1 and demoted old #1) from the independent tie-break
        // sample and flag them reportedFromTiebreak (CLI / UI show「已按加赛样本重排」). vsTop1 of the demoted entry is then
        // CRN-paired on the tie-break seed; #3+ keep Pass B, so their vsTop1 compares two independent samples (the
        // paired-difference variance equals var(A)+var(B) there: still valid, only less powerful).
        const winner = toOutput(top[chal]._item, tB, true);
        const demoted = toOutput(top[0]._item, tA, true);
        winner.reorderedByTiebreak = info;
        winner.reportedFromTiebreak = true;
        demoted.reportedFromTiebreak = true;
        top.splice(chal, 1);
        top[0] = demoted;
        top.unshift(winner);
        fillVsTop1();
      }
      stats.reorderedByTiebreak = info;
    }
  }
  // Wave 27 --compare-sparkle: TOP N re-run at the other morale (>= 50 -> 49, else 85) with the report sample's seed and trials
  // (the main-morale run repeats the report run: collecting trial arrays only records, so its numbers equal the report).
  // seed: false (random report sample, no seed to pair with) and a too-tight deadline skip it with a notice (stats).
  const sparkleN = CM.compareSparkleCount(constraints.compareSparkle);
  if (sparkleN > 0 && top.length && condOverride != null) {
    const altCond = condOverride >= 50 ? 49 : 85;
    const nCmp = Math.min(sparkleN, top.length);
    const needMs = 2 * nCmp * finalTrials * passBMsPerSortie * 1.15;
    if (reportSeed == null) {
      stats.sparkleCompareSkipped = '随机种子模式（seed: false）的报告样本没有固定种子，无法做同种子对照';
    } else if (constraints.deadlineMs != null && Date.now() + needMs >= Number(constraints.deadlineMs)) {
      stats.sparkleCompareSkipped = '剩余时间预算不足';
    } else {
      const jobs = [];
      const meta = [];
      for (let i = 0; i < nCmp; i++) {
        const it = top[i]._item;
        const sd = top[i].reportedFromTiebreak ? tiebreakSeed : reportSeed;
        meta.push(sd);
        jobs.push({ equipped: it.equipped, opts: simOpts(it, finalTrials, sd, true) });
        jobs.push({ equipped: it.equipped, opts: { ...simOpts(it, finalTrials, sd, true), condOverride: altCond } });
      }
      const outs = runMany(jobs);
      for (let i = 0; i < nCmp; i++) top[i].sparkleCompare = CM.buildSparkleCompare(outs[2 * i], outs[2 * i + 1], condOverride, altCond, finalTrials, meta[i]);
    }
  }
  // Wave 104 (--support auto): the #1 fleet with no support / en-route / boss / both (+ light fleets for cost ratios), paired on
  // its report sample; recommendation = best objective scalar (no re-ranking)
  if (supportCtxT && supportRunT.compare && top.length && reportSeed != null) {
    // (the user's objective: the template ranking stands in a count for the cost ratios, the support choice must see the cost)
    const supObj = constraints.objective || 'bossS';
    const variants = SPP.compareVariants(supportRunT, OBJ.isRatioObjective(supObj));
    const needMs = variants.length * finalTrials * passBMsPerSortie * 1.15;
    if (constraints.deadlineMs != null && Date.now() + needMs >= Number(constraints.deadlineMs)) {
      stats.supportCompareSkipped = '剩余时间预算不足';
    } else {
      const it = top[0]._item;
      const sd = top[0].reportedFromTiebreak ? tiebreakSeed : reportSeed;
      const outs = runMany(variants.map((v) => ({ equipped: it.equipped, opts: { ...simOpts(it, finalTrials, sd, true), ...supportOptT(it.equipped, v.mode, v.tier, v.order, formsOfItem(it)), ...(v.mode === 'none' ? { support: undefined } : {}) } })));
      const evals = variants.map((v, i) => ({ v, res: outs[i], value: OBJ.objectiveScalar(outs[i], supObj, constraints), metric: OBJ.metricValue(outs[i], supObj) }));
      const sum = SPP.summarizeVariants(evals, metricKey, pairedCompare);
      top[0].supportCompare = { metric: metricKey, trials: finalTrials, seed: sd, rows: sum.rows, recommended: { mode: sum.best.mode, tier: sum.best.tier, ...(sum.best.order ? { order: sum.best.order } : {}), label: sum.best.label } };
    }
  }
  if (supportRunT) stats.support = { kinds: Object.fromEntries(Object.entries(supportRunT.kinds).map(([k, v]) => [k, v.mode === 'fixed' ? `fixed:${v.label}` : 'auto'])), compare: supportRunT.compare, type: supportRunT.typePref };
  top.forEach((x) => { delete x._trialMetrics; delete x._item; });
  // Array-level stats (non-enumerable for JSON.stringify of the array, still readable as top.stats)
  Object.defineProperty(top, 'stats', { value: stats, enumerable: false, writable: true, configurable: true });
  return top;
}

// §92 A2 (geminireview3 §92-4): the gain of item e in slot k (0-based main slot, or 'ex') of ships[pos] for touch `kind` -- the
// engine's static touch value of the order with the item minus without (SA.touchValueOf: AP shell / surface radar / 二重 / SG後期
// multipliers, the Kongou / Colorado / 大和 rate terms, the 35.6cm factor, the shooter's power). ships: planned ships (equips /
// exEquip = item objects). base: touchGearValue(ships, kind) when known. The shooters weigh their own power only (opts.gearOnly):
// the gain is the touch's gear terms, not an item's firepower.
const touchGearValue = (ships, kind) => touchValueOf(ships, kind, { gearOnly: true });
const TOUCH_RADAR_T2 = new Set([ETYPE.SMALL_RADAR, ETYPE.LARGE_RADAR, ETYPE.LARGE_RADAR_2]);
function touchGearGain(ships, pos, k, e, kind, base = null) {
  const s = ships[pos];
  const b = base != null ? base : touchGearValue(ships, kind);
  const t = k === 'ex' ? { ...s, exEquip: e } : { ...s, equips: (s.equips || []).map((x, j) => (j === k ? e : x)) };
  const order = ships.slice();
  order[pos] = t;
  return touchGearValue(order, kind) - b;
}
// §92 A2 (D3): the main slots a touch refit may use, in this order: empty slots, a slot from the fifth on holding no main gun, a
// slot holding a radar, the seaplane slot holding a recon plane (a 4-slot battleship's sacrifice); never a main gun or an AP
// shell (the AP shell is part of the touch multiplier / the day 主徹). equips: item objects (null = empty).
const TOUCH_KEEP_T2 = new Set([ETYPE.SMALL_GUN, ETYPE.MEDIUM_GUN, ETYPE.LARGE_GUN, ETYPE.AP_SHELL]);
function touchRefitSlots(ship, equips) {
  const n = equips.length;
  const ks = [...Array(n).keys()];
  const sea = EA.seaplaneSlotIdx(ship);
  const out = [];
  const add = (k) => { if (!out.includes(k)) out.push(k); };
  ks.filter((k) => !equips[k]).forEach(add);
  ks.filter((k) => k >= 4 && equips[k] && !TOUCH_KEEP_T2.has(equips[k].type2)).forEach(add);
  ks.filter((k) => equips[k] && TOUCH_RADAR_T2.has(equips[k].type2)).forEach(add);
  if (sea < n && equips[sea] && equips[sea].type2 === ETYPE.SEAPLANE_RECON) add(sea);
  return out;
}

// Ship special attacks (特殊攻撃): formation plans for a fleet already reordered by findTouchArrangements (audit18 spec §5:
// Nelson / Richelieu 复纵, 長門 / Colorado / QE / 大和 梯形, 金剛 单纵 or 梯形). The Big7 / Yamato / French / QE touch fires
// at most once per sortie and is rolled at every eligible node, so the primary plan keeps the en-route formation of the base
// profile and switches only the boss node; one whole-route variant is kept for maps where that is still better (the simulation
// decides). Kongou-class (night, 3 per sortie) already works in 单纵: the reordered fleet just reuses the base profiles.
function touchProfilesFor(arr, baseProfiles, bossNode, n = 2) {
  if (!arr || !baseProfiles || !baseProfiles.length) return [];
  const tag = arr.label;
  const base = baseProfiles.slice(0, n);
  if (arr.kind === 'kongouTouch') {
    // 单纵 / 梯形 bosses already allow it; any other boss formation (e.g. 单横 vs a sub boss) -> Boss 梯形 (review P3-4)
    return base.map((p) => (arr.formations.includes(p.bossFormation || p.formation || 1) || !bossNode
      ? { ...p, name: `${p.name}+${tag}排序`, touch: arr.kind, touchFormationChanged: false }
      : { ...p, name: `${p.name}+Boss梯形阵(${tag})`, bossFormation: 4, touch: arr.kind, touchFormationChanged: true }));
  }
  const f = arr.formations[0];
  const fname = FORMATIONS[f] ? FORMATIONS[f].name : String(f);
  const out = [];
  if (bossNode) {
    for (const p of base) {
      const bossNow = p.bossFormation || p.formation || 1;
      if (arr.formations.includes(bossNow)) out.push({ ...p, name: `${p.name}+${tag}排序`, touch: arr.kind, touchFormationChanged: false });
      else out.push({ ...p, name: `${p.name}+Boss${fname}(${tag})`, bossFormation: f, touch: arr.kind, touchFormationChanged: true });
    }
  }
  const p0 = base[0];
  const whole = { ...p0, name: `${fname}全程(${tag})`, formation: f, touch: arr.kind, touchFormationChanged: (p0.formation || 1) !== f || !!p0.bossFormation };
  delete whole.bossFormation;
  out.push(whole);
  return out;
}

// §92-1 (geminireview3 §92-1): battle nodes where a once-per-sortie flagship touch can be planned instead of the boss -- the
// route's taiha-retreat nodes of a runMonteCarlo result `ev` (retreatByNode: % of all sorties, sorted desc; sortie.js), most
// dangerous first, no map cases. Left out: the boss and opts.exclude, nodes without a shelling turn (air raid / aerial battle:
// combat.js runBattle skips the shelling there), pure-submarine pools (no surface target: specialAttacks.js rollFlagshipTouch
// enemyHasSurface) and PT-only pools (rollFlagshipTouch isPtImp). opts: { limit = 2, minRetreat = 1.5 (%, as the Stage 3 form
// op's hotspots), exclude = [], nightAir = null: aerial battles followed by a night battle, where a touch can fire at night (§104) }. Pure: reads `ev` only ([] without a retreat). Used by the Stage 2 / template hotspot plans
// (touchHotspotProfilesFor) and the Stage 3 touch moves (globalOptimizer touchPlanMoves).
const TOUCH_HOTSPOT_NODE_TYPES = new Set(['battle', 'night_start']);
function touchHotspotNodes(mapDef, enemies, ev, opts = {}) {
  const limit = opts.limit != null ? opts.limit : 2;
  const minRate = opts.minRetreat != null ? opts.minRetreat : 1.5;
  const exclude = new Set((opts.exclude || []).filter(Boolean));
  const en = enemies || ENEMIES;
  const isSub = (id) => !!en[id] && (en[id].stype === STYPE.SS || en[id].stype === STYPE.SSV);
  const isPt = (id) => isPtImp({ masterId: Number(id), name: (en[id] && en[id].name) || '' });
  const out = [];
  for (const x of (ev && ev.retreatByNode) || []) {
    if (out.length >= limit || !(x.rate >= minRate)) break; // (sorted by rate, desc)
    const nd = mapDef && mapDef.nodes && mapDef.nodes[x.node];
    if (!nd || exclude.has(x.node) || !(TOUCH_HOTSPOT_NODE_TYPES.has(nd.type) || (opts.nightAir && opts.nightAir.includes(x.node)))) continue;
    const comps = nd.comps || [];
    if (!comps.length) continue;
    if (comps.every((c) => (c.ships || []).every(isSub))) continue;
    if (comps.every((c) => (c.ships || []).every(isPt))) continue;
    out.push(x.node);
  }
  return out;
}

// §92-1: the touch formation at ONE en-route hotspot (touchHotspotNodes), every other node keeps the base profile's formation,
// so the touch is not spent at the first battle -- the plan for a route whose danger is a node before the boss (5-1 G: a
// boss-only touch arrives too late, the whole-route one fires at the first battle). One profile per hotspot (at most 2) x the
// first n base profiles. Kongou-class (night, 3 per sortie, fires in 単縦 already) -> none; a base profile whose default formation
// already allows the touch is skipped (= the whole-route plan); a touch-capable boss formation of the base (梯形 vs a sub boss)
// is kept ("the hotspot, else the boss"). touchNodes: the hotspot (a later per-node override must keep it).
function touchHotspotProfilesFor(arr, baseProfiles, hotspots, n = 1) {
  if (!arr || arr.kind === 'kongouTouch' || !baseProfiles || !baseProfiles.length || !hotspots || !hotspots.length) return [];
  const tag = arr.label;
  const f = arr.formations[0];
  const fname = FORMATIONS[f] ? FORMATIONS[f].name : String(f);
  const out = [];
  for (const h of hotspots.slice(0, 2)) {
    for (const p of baseProfiles.slice(0, n)) {
      if (arr.formations.includes(p.formation || 1)) continue;
      out.push({ ...p, name: `${p.name}+${h}点${fname}(${tag})`, nodeForms: { ...(p.nodeForms || {}), [h]: f }, touch: arr.kind, touchFormationChanged: true, touchNodes: [h] });
    }
  }
  return out;
}

// §92-1: the per-node formations a later override (e.g. 単横 on the mixed sub nodes) must keep: the profile's touch nodes
function touchNodeFormsOf(prof) {
  if (!prof || !prof.touchNodes || !prof.nodeForms) return {};
  return Object.fromEntries(prof.touchNodes.filter((n) => prof.nodeForms[n] != null).map((n) => [n, prof.nodeForms[n]]));
}

// §92-3: the arrangements a Stage 2 skeleton / template archetype is tried with: the first 3 of findTouchArrangements (the
// shooter-weighted value on the bare ships: opts.ignoreEquips) and, when its order differs from all of them, `legacy0` (the
// legacy value on the port's gear: the arrangement used before §92 -- a changed value model adds its proposals beside the old
// one). Two or more Kongou-class picks are named after their flagship (labels of macros / TOP stay apart).
function touchPicks(arrs, legacy0) {
  const picks = (arrs || []).slice(0, 3);
  if (legacy0 && !picks.some((a) => a.order.join(',') === legacy0.order.join(','))) picks.push(legacy0);
  if (picks.filter((a) => a.kind === 'kongouTouch').length >= 2) {
    return picks.map((a) => (a.kind === 'kongouTouch' ? { ...a, label: `${a.label}(${a.ships[0].name}旗舰)` } : a));
  }
  return picks;
}

// §92 A2 (geminireview3 §92-4): the touch-gear twins of touch profiles (profile.touchGear: autoEquipFleet fits the gear the
// planned touch reads) -- emitted beside the plain profiles, never in their place (Stage 2 / the template / Stage 1 TU_S1).
function touchGearProfiles(profs) {
  return (profs || []).filter((p) => p && p.touch).map((p) => ({ ...p, touchGear: true, name: `${p.name}+特攻配装` }));
}

// Touch description of a planned fleet (ships in turn order, with the planned gear) for result output; null = none.
function touchPlanInfo(ships, defaultFormation, nodeFormations, bossNode) {
  return describeTouchPlan(ships, { defaultFormation, nodeFormations, bossNode });
}

// Wave 125: autoEquipFleet as warehouse indices (what a pool worker sends back, mcPool.equipBatch): per ship { equips: index or
// undefined per slot, ex: index or undefined, exEquipAdded: an ex item other than the port's own }
function autoEquipIds(ships, map, inventory, hqLevel, profile) {
  return autoEquipFleet(ships, map, inventory, hqLevel, { ...profile }).map(s => ({
    equips: s.equips.map(e => e?._uid),
    ex: s.exEquip?._uid,
    exEquipAdded: !!s.exEquipAdded,
  }));
}

module.exports = {
  autoEquipIds,
  touchProfilesFor,
  touchHotspotNodes, touchHotspotProfilesFor, touchNodeFormsOf, touchPicks, // §92-1 / §92-3 (A1)
  touchGearGain, touchGearValue, touchRefitSlots, touchGearProfiles, // §92 A2
  touchPlanInfo,
  canEquip,
  validateOptimizerConstraints,
  gaugeOfConstraints, // Wave 33d
  tpLeftOfConstraints, mapHasPtNodes, fleetTpPotential, // Wave 61
  describePortAvailability,
  optimizerError,
  hasNightCarrierGear,
  isNightReconEq,
  isCarrierReconEq,
  isAircraftEq,
  isNoapEq,
  isNightPlaneEq,
  NOAP_IDS,
  INTRINSIC_NIGHT_CARRIER_IDS,
  NIGHT_PLANE_SPECS,
  shipScore,
  shipScoreHybrid, // Wave 79 (geminireview2 §57)
  isAntiInstallGear,
  antiInstallGearScore,
  detectMapCombatTraits,
  resolvePureASWMap, pureASWCensusOf, makeAswPotentialCtx, oaswPotential, OASW_POTENTIAL_BONUS, // Wave 39
  estimateRouteAirTarget,
  routeMaxEnemyAirPower, // Wave 80
  AIR_LEVELS, airLevelTarget, // Wave 84
  routeLoSTarget,
  routeSubShares, // Wave 42
  routeSignature, perMapMemo, // Wave 125 / geminireview3 §105
  exRouteCtx, // Wave 45
  aaciRouteRelevant, AACI_AIR_SHARE_MIN, mapChecksLoS, // Wave 52
  aaciMultiRoute, AACI_MULTI, // Wave 59
  bossInstallFlagShare, // Wave 46b
  airRaidNodeForms, permuteFleetPlanes, // Wave 49
  routeReachNodes, // Wave 45b
  fleetNeedsLoSCheck,
  autoEquipFleet,
  isHighLuckDD, // Wave 117
  optimizeForMap,
  reassignStats, // Wave 34
  oaswStats, // Wave 39
  aaciStats, // Wave 52
};
