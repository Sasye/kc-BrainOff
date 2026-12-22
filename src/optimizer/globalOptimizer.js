'use strict';
const fs = require('fs');

const {
  STYPE, STYPE_ZH, ETYPE, PURE_DC_IDS, ASW_SYNERGY_DC_IDS, ASW_SYNERGY_DCP_IDS,
  LOS_WEIGHT, ANTI_INSTALL_DB_IDS,
  GUN_D2_ID, GUN_D3_ID, TURBINE_ID, ENH_BOILER_ID, NEW_BOILER_ID,
  TORP_SQD_LOOKOUT_ID, DAMCON_IDS, FORMATIONS,
  WG42_ID, TYPE4_ROCKET_ID, TYPE4_ROCKET_CONC_ID, MORTAR_ID, MORTAR_CONC_ID, AMP_TANK_IDS, // (Wave 116: conc families)
} = require('../rules/constants');
const {
  cloneShipForSortie,
  calcEffectiveSpeed,
  planSpeedUpgradeForShip,
  calcFleetAirPower,
  calcFleetLoS33,
  nightPlaneKind,
  canOASW,
  calcShipRange, // Wave 65b
  isAnyPlane, // Wave 68
  classifyNightAttack, // Wave 116 (surplus fill)
  calcSlotAirPower, // Wave 80
} = require('../rules/combat');
const { runMonteCarlo, resolveCompTableForOptions, resolveCompModel, compModelOptsFrom, NO_COMP_TABLE, calcRepairSeconds, mixedSubNodes } = require('../sim/sortie');
const { mulberry32, withRng, pairedCompare, buildVsTop1, buildVsTop1CostPerS } = require('../rules/rng');
const { MAPS, ENEMIES } = require('../data/maps');
// Phase D (D0): route context / branch choices / named-ship groups / landing-craft whitelists
const RK = require('../data/routeKit');
const RC = require('./routeCensus'); // Wave 67: Stage 1 pure-route census (in-thread and on the worker pool)
const { canEquipMaster, canEquipExSlotMaster, canEquipInSlot, hasSlotRestrictions, slotAllows, legalEquipType, shipIdentityKey, matchesShipQuery } = require('../data/portLoader');
const { calcEquipFitScoreBonus, CL_LIGHT_TWIN_IDS, CL_OVERWEIGHT_203_IDS } = require('../data/equipBonuses');
const {
  shipScore, shipScoreHybrid, isAntiInstallGear, antiInstallGearScore,
  autoEquipIds, estimateRouteAirTarget, routeMaxEnemyAirPower, AIR_LEVELS, airLevelTarget, optimizeForMap, routeLoSTarget, routeSubShares, routeSignature, perMapMemo, exRouteCtx, bossInstallFlagShare, airRaidNodeForms,
  aaciRouteRelevant, // Wave 52
  aaciMultiRoute, AACI_MULTI, // Wave 59
  validateOptimizerConstraints, describePortAvailability, optimizerError, gaugeOfConstraints,
  tpLeftOfConstraints, mapHasPtNodes, fleetNeedsLoSCheck, fleetTpPotential, // Wave 61 (transport gauges)
  hasNightCarrierGear, isNightReconEq, isAircraftEq, isNoapEq, isNightPlaneEq, isCarrierReconEq,
  INTRINSIC_NIGHT_CARRIER_IDS, NIGHT_PLANE_SPECS, touchProfilesFor,
  touchHotspotNodes, touchHotspotProfilesFor, touchNodeFormsOf, touchPicks, // §92-1 / §92-3 (A1)
  touchGearGain, touchGearValue, touchRefitSlots, touchGearProfiles, // §92 A2
  resolvePureASWMap, makeAswPotentialCtx,
  isHighLuckDD, // Wave 117 (§98)
} = require('./optimizer');
const { findTouchArrangements, describeTouchPlan } = require('../rules/specialAttacks');
const SA = require('../rules/specialAttacks'); // (§92 A2: isTouchFlagship / staticTouchSetups / touchValueOf)
const TOUCH_RADAR_T2 = new Set([ETYPE.SMALL_RADAR, ETYPE.LARGE_RADAR, ETYPE.LARGE_RADAR_2]); // (§92 A2: the radars of the touch refit, optimizer.js)
const { createMcPool, defaultWorkerCount } = require('./mcPool');
const KS = require('../sim/kernelSim'); // Block 9 B: every sortie runs on the native kernel
// Wave 61: transport (TP) gauges -- TP tables / clear statistics (objective 'tp' only)
const TR = require('../rules/transport');
const FC = require('./fleetConstraints');
// Wave 27 (Phase B): resource weights / bucket threshold / --compare-sparkle (defaults leave every key and number unchanged)
const CM = require('../sim/costModel');
// Wave 28 (Phase C): objectives (metric keys of the old objectives unchanged; nodeS / kills count objectives)
const OBJ = require('./objectives');
// Wave 28 (Phase C): --ban-equip / --require-equip (no rules -> every path below is skipped)
const ER = require('./equipRules');
// Phase L (design_lbas §5): land-based air squadrons; every use is gated on a resolved LBAS run (constraints.lbas) / cand.lbas
const LP = require('./lbasPlanner');
// Wave 104 (geminireview3 §87 M2): support expedition fleets; every use is gated on a resolved support run (constraints.support)
const SPP = require('./supportPlanner');
// Wave 34: same-kind equipment reassignment (Stage 3 'reassign' move + ship-swap re-equip)
const EA = require('./equipAssign');
// Wave 40: fold same-fleet variants in the TOP
const TF = require('./topFold');
const SS = require('./speedScale'); // Wave 71: machine speed (default wall budget stretch; engine-independent kernel, Wave 71b)
const AI = require('./antiInstall'); // §92 C: anti-installation gear by the engine's value
// Candidate ships in turn order carrying the candidate's planned gear (for touch rate / description only)
const candShipsWithGear = (cand, pool, exJoint = false) => cand.slots.map((sl) => ({
  ...sl.ship,
  equips: sl.equipIds.map((pid) => (pid != null ? pool[pid] : null)),
  exEquip: candExItem(sl, pool, exJoint),
}));
// The ex item a candidate slot carries: its pool item; else (keep mode, as before) the ship's own port ex item; joint mode
// (Wave 35 review 4): the port item only when the pool does not track it (same rule as materializeCandidate) -- an empty
// joint ex slot is empty.
function candExItem(sl, pool, exJoint) {
  if (sl.exEquipPoolId != null) return pool[sl.exEquipPoolId];
  const ex = sl.ship.exEquip || null;
  if (!exJoint || !ex) return ex;
  return ex.id && !pool.some((e) => e.id === ex.id) ? ex : null;
}

const AUX_STYPES = new Set([STYPE.LHA, STYPE.AR, STYPE.AS, STYPE.CT, STYPE.AO]);
const isRadar = (e) => e && (e.type2 === ETYPE.SMALL_RADAR || e.type2 === ETYPE.LARGE_RADAR || e.type2 === ETYPE.LARGE_RADAR_2);
// Wave 65b (review): a radar ship exactly as the router counts it -- RK.fleetCounts().radarShips over the battle clone's equips,
// which hold the main slots AND the ex slot (cloneShipForSortie), on a pool-id candidate slot (ex item as materializeCandidate)
const slotIsRadarShip = (sl, pool) => RK.fleetCounts([{ stype: sl.ship.stype, speed: 10, equips: [...sl.equipIds.map((p) => (p != null ? pool[p] : null)), candExItem(sl, pool, true)] }]).radarShips > 0;
// isAircraftEq (incl. carrier recon 9/94 and jets 56/57) is shared with optimizer.js
const isDamcon = (e) => e && (e.type2 === ETYPE.DAMCON || e.id === DAMCON_IDS.TEAM || e.id === DAMCON_IDS.GODDESS);
const isSaiun = (e) => e && (e.id === 54 || /彩云|彩雲/.test(e.name || ''));
// Night recon: api icon 50 (7 kinds) with 102/469 id fallback, shared with optimizer.js
const isNightRecon = isNightReconEq;
const isCarrier = (s) => s.stype === STYPE.CV || s.stype === STYPE.CVL || s.stype === STYPE.CVB;
const isBB = (s) => s.stype === STYPE.BB || s.stype === STYPE.FBB || s.stype === STYPE.BBV || s.stype === STYPE.XBB;
const baseShipName = (name) => String(name || '').replace(/改二|改三|改|甲|乙|丁|戊/g, '');

// Phase D3: strip // and /* */ comments from a function source before the feature regexes run (comments inside route()
// used to switch on aux ship types / speed features). String, template and regex literals are copied verbatim, so a
// 'https://...' inside a string is not mistaken for a comment. Comments become a single space (line comments keep their
// newline) so tokens on both sides never merge.
// Phase D review: a '/' after one of the keywords below also starts a regex literal; and as a safety net, when the stripped
// source no longer parses (e.g. a regex right after `if (x)`, which this lexer cannot tell from a division), the caller gets
// the UNSTRIPPED source back (stripJsCommentsSafe).
const REGEX_PREFIX_KEYWORDS = new Set(['return', 'typeof', 'case', 'do', 'else', 'in', 'of', 'new', 'delete', 'void', 'throw', 'instanceof', 'yield', 'await']);
function parsesAsFunctionSource(s) {
  // route sources come as `function f(..) {}`, `(..) => ..` or method shorthand `route(..) {}`
  try { new Function(`return (${s});`); return true; } catch (_) { /* try the method form */ }
  try { new Function(`return ({ ${s} });`); return true; } catch (_) { return false; }
}
function stripJsCommentsSafe(src) {
  const out = stripJsComments(src);
  if (out === src) return out;
  if (!parsesAsFunctionSource(src)) return out; // cannot verify (not a function source): keep the stripped text
  return parsesAsFunctionSource(out) ? out : src;
}
function stripJsComments(src) {
  let out = '';
  let i = 0;
  const n = src.length;
  let lastSig = ''; // last significant (non-space) char outside comments: decides whether '/' starts a regex literal
  while (i < n) {
    const ch = src[i];
    const nx = src[i + 1];
    if (ch === '/' && nx === '/') {
      while (i < n && src[i] !== '\n') i++;
      out += ' ';
      continue;
    }
    if (ch === '/' && nx === '*') {
      const end = src.indexOf('*/', i + 2);
      i = end < 0 ? n : end + 2;
      out += ' ';
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      let j = i + 1;
      while (j < n && src[j] !== ch) j += src[j] === '\\' ? 2 : 1;
      out += src.slice(i, j + 1);
      i = j + 1;
      lastSig = ch;
      continue;
    }
    const afterKeyword = /[A-Za-z_$]/.test(lastSig) && (() => {
      const m = /([A-Za-z_$][\w$]*)\s*$/.exec(out);
      return !!m && REGEX_PREFIX_KEYWORDS.has(m[1]) && !/[\w$.]$/.test(out.slice(0, m.index));
    })();
    if (ch === '/' && (lastSig === '' || '(,=:[!&|?{};+-*%<>~^'.includes(lastSig) || afterKeyword)) {
      // regex literal: copy up to the closing unescaped '/' outside a character class
      let j = i + 1;
      let inClass = false;
      while (j < n && src[j] !== '\n') {
        const c = src[j];
        if (c === '\\') { j += 2; continue; }
        if (c === '[') inClass = true;
        else if (c === ']') inClass = false;
        else if (c === '/' && !inClass) break;
        j++;
      }
      out += src.slice(i, j + 1);
      i = j + 1;
      lastSig = '/';
      continue;
    }
    out += ch;
    if (!/\s/.test(ch)) lastSig = ch;
    i++;
  }
  return out;
}

// Source of the route body without its parameter list (so a `calcLoS` PARAMETER NAME alone does not count as a LoS check)
function stripParamList(src) {
  const open = src.indexOf('(');
  if (open < 0) return src;
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    if (src[i] === '(') depth++;
    else if (src[i] === ')' && --depth === 0) return src.slice(0, open) + '()' + src.slice(i + 1);
  }
  return src;
}

// Inspect mapDef.route source & nodes to detect routing-relevant features automatically
function analyzeMapFeatures(mapDef) {
  const src = stripJsCommentsSafe(mapDef.route.toString());
  const checksSpeed = /\b(fast|fastPlus|fastest|minSpeed)\b/.test(src);
  const checksFastPlus = /\b(fastPlus|fastest)\b/.test(src);
  const checksDrums = /\b(drumShips|drumDaihatsuSum)\b/.test(src);
  const checksRadars = /\bradarShips\b/.test(src);
  const checksFleetSize = /c\.n\b/.test(src);
  // LoS check = calcLoS referenced in the body (called, or handed to a helper), not merely declared as a parameter
  const checksLoS = (mapDef.losCn > 0 && mapDef.losReq > 0) || /\bcalcLoS\b/.test(stripParamList(src));
  // Phase D (E3): named-ship groups read by the route (c.has / c.count / c.flagshipIs with literal keys) plus the map's
  // declared routeShips (rules in helper functions are invisible to route.toString()); unknown literals are ignored.
  const routeShipKeys = [];
  {
    const re = /\.(?:has|count|flagshipIs)\(\s*(\[[^\]]*\]|'[^']*'|"[^"]*")/g;
    let m;
    while ((m = re.exec(src)) !== null) {
      for (const q of m[1].match(/'[^']*'|"[^"]*"/g) || []) {
        const k = q.slice(1, -1);
        if (RK.hasRouteShipGroup(k) && !routeShipKeys.includes(k)) routeShipKeys.push(k);
      }
    }
    for (const k of mapDef.routeShips || []) if (RK.hasRouteShipGroup(k) && !routeShipKeys.includes(k)) routeShipKeys.push(k);
  }
  // Phase D (E4): landing-craft rules (daihatsuShips / drumDaihatsuSum, or a declared mapDef.daihatsuWhitelist)
  const checksDaihatsu = /\b(daihatsuShips|drumDaihatsuSum)\b/.test(src) || Array.isArray(mapDef.daihatsuWhitelist);
  const daihatsuIds = checksDaihatsu ? new Set(mapDef.daihatsuWhitelist || RK.DAIHATSU_ROUTE_IDS_BASIC) : null;
  // Phase D (E1 v2): player branch choices the optimizer may flip (optimize: true)
  const choiceNodes = mapDef.choices ? Object.keys(mapDef.choices).filter((k) => mapDef.choices[k].optimize) : [];

  const auxMentioned = new Set();
  if (/\bLHA\b/.test(src)) auxMentioned.add(STYPE.LHA);
  if (/\bAS\b/.test(src)) auxMentioned.add(STYPE.AS);
  if (/\bAR\b/.test(src)) auxMentioned.add(STYPE.AR);
  if (/\bCT\b/.test(src)) auxMentioned.add(STYPE.CT);
  if (/\bAO\b/.test(src)) auxMentioned.add(STYPE.AO);

  let hasEnemySubs = false;
  let bossHasSubs = false;
  let allPureSub = true;
  let hasBattleNode = false;
  let hasInstallation = false;
  let bossHasInstallation = false;
  const bossNode = Object.entries(mapDef.nodes).find(([, n]) => n.type === 'boss')?.[0] || null;
  for (const node of Object.values(mapDef.nodes)) {
    if (!node.comps || !node.comps.length) continue;
    hasBattleNode = true;
    for (const comp of node.comps) {
      const subs = comp.ships.filter((id) => ENEMIES[id] && (ENEMIES[id].stype === STYPE.SS || ENEMIES[id].stype === STYPE.SSV));
      if (subs.length > 0) {
        hasEnemySubs = true;
        if (node.type === 'boss') bossHasSubs = true;
      }
      if (subs.length < comp.ships.length) allPureSub = false;
      if (comp.ships.some((id) => ENEMIES[id] && ENEMIES[id].isInstallation)) {
        hasInstallation = true;
        if (node.type === 'boss') bossHasInstallation = true;
      }
    }
  }
  // Wave 39 (geminireview §28 RC1): decided from the boss routes (shared with optimizer.detectMapCombatTraits); 1-5 -> true
  const isPureASWMap = resolvePureASWMap(mapDef, hasBattleNode, allPureSub);
  const features = {
    checksSpeed, checksFastPlus, checksDrums, checksRadars, checksFleetSize, checksLoS,
    auxMentioned, hasEnemySubs, bossHasSubs, isPureASWMap, hasInstallation, bossHasInstallation, bossNode,
    routeShipKeys, checksDaihatsu, daihatsuIds, choiceNodes,
  };
  // Wave 62 (audit62 O4): routes reading c.fastest (最速統一: 3-2 C, 4-5 M, 5-1, 5-2 J, 5-5 E / H / P, 7-3, 7-5 D / F / P ...)
  // -> Stage 1 「最速」 variants and the Stage 3 「全队提速至最速」 move. Non-enumerable: the feature key set stays the one
  // pinned by verify_wave30_lint's analyzeMapFeatures golden (every reader uses features.checksFastest directly).
  Object.defineProperty(features, 'checksFastest', { value: /\bfastest\b/.test(src), enumerable: false });
  return features;
}

// Wave 53: boss-type features of a reach run whose targets leave the boss out, taken from the battle nodes on the target
// paths (Stage 1 pure-route paths, e.g. 7-4 C-D-F-J-K-M-O): subs = a sub on any of them (every battle can force a retreat),
// installation = installations at half of them or more (the anti-installation profile list replaces the normal one)
function targetPathFeatures(mapDef, paths) {
  const nodes = [];
  for (const p of paths) {
    for (const n of String(p || '').split('-')) {
      const nd = mapDef.nodes[n];
      if (nd && nd.comps && nd.comps.length && !nodes.includes(n)) nodes.push(n);
    }
  }
  let subs = false;
  let instNodes = 0;
  for (const n of nodes) {
    const comps = mapDef.nodes[n].comps;
    if (comps.some((c) => c.ships.some((id) => ENEMIES[id] && (ENEMIES[id].stype === STYPE.SS || ENEMIES[id].stype === STYPE.SSV)))) subs = true;
    if (comps.some((c) => c.ships.some((id) => ENEMIES[id] && ENEMIES[id].isInstallation))) instNodes++;
  }
  return { nodes: nodes.sort(), subs, installation: nodes.length > 0 && instNodes * 2 >= nodes.length };
}

// --- Candidate representation with strict warehouse poolId uniqueness (fixed slotCount length, null = empty slot!) ---
// Wave 66: true when one warehouse item sits in two places (two slots, a slot and an ex slot, a slot and a land-based squadron) --
// such a candidate cannot be materialized (materializeCandidate throws)
// Wave 68 (geminireview2 §45): may Stage 3 'slotswap' exchange the items of main slots a and b of one ship? null = yes, else
// the reason it may not. The plane rules used to hold on carriers only (a BBV 伊勢改 [11, 11, 11, 14] could get a gun in the
// 14-plane slot and its 瑞雲 in an 11-plane one). On every hull:
//   samePlanes / sameItem: nothing would change;
//   noPlane: neither item uses the slot's plane count (isAnyPlane = the engine's plane set; every slot-indexed engine rule is
//     about planes, so moving two non-plane items between slots changes nothing);
//   planeToSmaller: swapped with a non-plane item, a plane only ever moves to a larger slot;
//   cvBigSlot (carriers): a non-plane item never goes into a slot of more than 12 planes;
//   slotRule: an item would break the ship's per-slot restrictions (canEquipInSlot, as xswap).
// Plane <-> plane swaps (both use the plane count) stay allowed on every hull. legacy = the pre-68 rules (carriers only,
// isAircraftEq, no slot-table check; constraints.stage3SlotSwapAllHulls: false, for the identity tests of older waves).
// Wave 80 (geminireview2 §65): equal plane counts still differ when one of the slots is slot 1 and a plane is involved -- the
// leader slot: an attack plane / seaplane bomber / flying boat / ASW 隼 there gets the larger proficiency crit bonus (combat.js
// calcCarrierProfBonuses: +20% vs +10% damage, 0.8 vs 0.6 rate), and a cut-in's leader bonus needs slot 1's plane in the cut-in (a
// fighter in FBA). 翔鶴改 [24, 24, 24, 14] with a fighter in slot 1 never tried its attack plane there. leader = false: the
// pre-80 rule. Stage 3 passes constraints.stage3SlotSwapLeader === true (opt-in: more slot swaps change the search paths, see
// the carrier re-solve note in optimizeGlobalForMap).
function slotSwapBlock(ship, eqA, eqB, a, b, legacy = false, leader = true) {
  const planes = (ship && ship.slotPlanes) || [];
  const pA = planes[a] || 0;
  const pB = planes[b] || 0;
  if (pA === pB && (legacy || !leader || !(pA > 0 && (a === 0 || b === 0) && (isAnyPlane(eqA) || isAnyPlane(eqB))))) return 'samePlanes';
  // (Wave 81, geminireview2 §72: with the leader rule and slot 1 involved, the same master with another proficiency / improvement is
  // a different item -- slot 1's leader bonus reads its own plane's proficiency. Elsewhere such a swap changes nothing that matters
  // (a fighter's proficiency air power does not depend on the slot size) and stays blocked, as before.)
  const leaderSlot = !legacy && leader && (a === 0 || b === 0);
  const itemSig = (e) => (e ? (leaderSlot ? `${e.id}.${e.lv || 0}.${e.alv || 0}` : e.id) : null);
  if (itemSig(eqA) === itemSig(eqB)) return 'sameItem';
  if (legacy) {
    if (!isCarrier(ship)) return null;
    const la = isAircraftEq(eqA);
    const lb = isAircraftEq(eqB);
    if (!la && !lb) return 'noPlane';
    if ((!la && pB > pA) || (!lb && pA > pB)) return 'planeToSmaller';
    if ((!la && pB > 12) || (!lb && pA > 12)) return 'cvBigSlot';
    return null;
  }
  const airA = isAnyPlane(eqA);
  const airB = isAnyPlane(eqB);
  if (!airA && !airB) return 'noPlane';
  if ((!airA && pB > pA) || (!airB && pA > pB)) return 'planeToSmaller';
  if (isCarrier(ship) && ((!airA && pB > 12) || (!airB && pA > 12))) return 'cvBigSlot';
  if ((eqB && !canEquipInSlot(ship, eqB, a)) || (eqA && !canEquipInSlot(ship, eqA, b))) return 'slotRule';
  return null;
}

function candHasDuplicatePoolIds(cand) {
  const seen = new Set();
  const add = (pid) => { if (pid == null) return false; if (seen.has(pid)) return true; seen.add(pid); return false; };
  for (const sl of cand.slots) {
    for (const pid of sl.equipIds) if (add(pid)) return true;
    if (add(sl.exEquipPoolId)) return true;
  }
  if (cand.lbas) for (const pid of cand.lbas.shipIds) if (add(pid)) return true;
  return false;
}

function getUsedPoolIds(cand) {
  const used = new Set();
  for (const sl of cand.slots) {
    for (const pid of sl.equipIds) {
      if (pid != null) used.add(pid);
    }
    if (sl.exEquipPoolId != null) used.add(sl.exEquipPoolId);
  }
  // Phase L (design §5.2 / addendum A7): ship-pool planes held by the candidate's land-based squadrons are taken
  if (cand.lbas) for (const pid of cand.lbas.shipIds) used.add(pid);
  return used;
}

// Benchmark only (constraints._exportCands / _evalCands): plain-JSON form of a candidate (ships by rosterId, gear by pool id)
// and a signature of the pool those ids point into.
// Wave 99: a plan with land-based squadrons carries them (plane ids of the run's land-base context, counts, targets, and the
// squadrons' signature) -- before, only the mark lbas: true, and such a plan could not be evaluated again.
function serializeCandidate(cand) {
  return {
    slots: cand.slots.map((sl) => ({ rosterId: sl.ship.rosterId, equipIds: sl.equipIds.slice(), exEquipPoolId: sl.exEquipPoolId != null ? sl.exEquipPoolId : null, exEquipAdded: !!sl.exEquipAdded })),
    defaultFormation: cand.defaultFormation,
    nodeFormations: { ...(cand.nodeFormations || {}) },
    label: cand.label,
    moves: (cand.moves || []).slice(),
    ...(cand.routeChoices ? { routeChoices: { ...cand.routeChoices } } : {}),
    ...(cand.lbas ? { lbas: { squadrons: cand.lbas.squadrons.map((q) => ({ planeIds: q.planeIds.slice(), counts: q.counts.slice(), targets: q.targets.slice() })), sig: cand.lbas.sig } } : {}),
    // Wave 104: a support variant (the plan itself is re-derived from the candidate in the importing run: same pool, same run)
    ...(cand.supportMode ? { supportMode: cand.supportMode } : {}),
    ...(cand.supportTier ? { supportTier: cand.supportTier } : {}),
    ...(cand.supportOrder ? { supportOrder: cand.supportOrder } : {}),
  };
}
function poolSigOf(pool) {
  return require('crypto').createHash('md5').update(pool.map((e) => `${e.id}.${e.lv || 0}.${e.alv || 0}`).join(',')).digest('hex');
}

function cloneCandidate(cand) {
  return {
    slots: cand.slots.map((sl) => ({
      ship: sl.ship,
      equipIds: sl.equipIds.slice(),
      exEquipPoolId: sl.exEquipPoolId != null ? sl.exEquipPoolId : null,
      exEquipAdded: !!sl.exEquipAdded,
    })),
    defaultFormation: cand.defaultFormation,
    nodeFormations: { ...cand.nodeFormations },
    label: cand.label,
    moves: (cand.moves || []).slice(),
    ...(cand.routeChoices ? { routeChoices: { ...cand.routeChoices } } : {}),
    ...(cand.lbas ? { lbas: cand.lbas } : {}), // Phase L (immutable: LP moves build new objects)
    ...(cand.supportMode ? { supportMode: cand.supportMode } : {}), // Wave 104
    ...(cand.supportTier ? { supportTier: cand.supportTier } : {}),
    ...(cand.supportOrder ? { supportOrder: cand.supportOrder } : {}),
  };
}

// Wave 35: best free ex-slot item for an opened ex slot (EA.pickExItem; the port's own item wins ties); null = none / unopened
// otherShips (review): the other fleet ships -- copies of their own port ex items get the -EX_PORT_KEEP penalty (no churn)
// (geminireview3 §96-1: main = the ship's main-slot pool ids -- a lookout her main slots already give is scored as stats only,
// EA.exSlotScore ctx.mainItems)
function pickExPid(ship, pool, used, ctx = {}, otherShips = [], main = null) {
  if (!EA.exSlotOpened(ship)) return null;
  if (main) ctx = { ...ctx, mainItems: main.map((p) => (p != null ? pool[p] : null)) };
  const cands = [];
  let portKey = null;
  const others = new Set();
  const otherPorts = otherShips.filter((o) => o && o !== ship && o.exEquip && o.exEquip.id);
  const legal = EA.legalPoolIds(pool, ship, true);
  for (let i = 0; i < (legal || pool).length; i++) {
    const pid = legal ? legal[i] : i;
    if (used.has(pid)) continue;
    cands.push({ item: pool[pid], key: pid });
    if (portKey == null && EA.samePortItem(ship, pool[pid])) portKey = pid;
    else if (otherPorts.some((o) => EA.samePortItem(o, pool[pid]))) others.add(pid);
  }
  const pick = EA.pickExItem(ship, cands, ctx, portKey, ship.exEquip && ship.exEquip.type2 ? ship.exEquip.type2 : null, others); // (port kind kept)
  return pick ? pick.key : null;
}
const otherShipsOf = (cand, si) => cand.slots.filter((_, i) => i !== si).map((sl) => sl.ship);

function reservePortExEquip(ship, pool, used) {
  if (!ship || !ship.exEquip || !ship.exEquip.id) return null;
  const ex = ship.exEquip;
  let pid = pool.findIndex((e, i) => !used.has(i) && e.id === ex.id && (e.lv || 0) === (ex.lv || 0) && (e.alv || 0) === (ex.alv || 0));
  if (pid < 0) pid = pool.findIndex((e, i) => !used.has(i) && e.id === ex.id && (e.lv || 0) === (ex.lv || 0));
  if (pid < 0) pid = pool.findIndex((e, i) => !used.has(i) && e.id === ex.id);
  if (pid >= 0) {
    used.add(pid);
    return pid;
  }
  return null;
}

function materializeCandidate(cand, pool) {
  const seen = new Set();
  const out = cand.slots.map((sl) => {
    const equips = [];
    for (let i = 0; i < sl.equipIds.length; i++) {
      const pid = sl.equipIds[i];
      if (pid == null || pid < 0 || pid >= pool.length) {
        equips.push(null); // Preserve physical slot index so slotPlanes[i] never shifts!
        continue;
      }
      if (seen.has(pid)) throw new Error(`Duplicate warehouse poolId ${pid} in candidate`);
      seen.add(pid);
      equips.push(pool[pid]);
    }
    let exEquip = null;
    if (sl.exEquipPoolId != null) {
      if (seen.has(sl.exEquipPoolId)) throw new Error(`Duplicate exEquip poolId ${sl.exEquipPoolId}`);
      seen.add(sl.exEquipPoolId);
      exEquip = pool[sl.exEquipPoolId];
    } else if (sl.ship.exEquip && !pool.some((e) => e.id === sl.ship.exEquip.id)) {
      // Allow synthetic unit-test exEquip only when that item ID is not tracked in warehouse pool
      exEquip = sl.ship.exEquip;
    }
    return { ...sl.ship, equips, exEquip };
  });
  // Phase L (design §5.2): a plane can sit on a ship or in a land-based squadron, never both
  if (cand.lbas) for (const pid of cand.lbas.shipIds) if (seen.has(pid)) throw new Error(`LBAS plane poolId ${pid} is also equipped on a ship`);
  return out;
}

// Wave 51 (audit20 H1): legal slot arrangement of one candidate ship with per-slot restrictions (portLoader SLOT_RESTRICTIONS;
// EA.legalizeSlots: fewest moved items; an item that fits nowhere is dropped, never one in opts.protect). Dropped pool ids
// leave opts.used. Returns the dropped ids ([] for unrestricted ships / legal slots).
function legalizeCandSlot(sl, pool, opts = {}) {
  if (!sl || !hasSlotRestrictions(sl.ship)) return [];
  while (sl.equipIds.length < (sl.ship.slotCount || 0)) sl.equipIds.push(null);
  const r = EA.legalizeSlots(sl.ship, sl.equipIds, (pid) => pool[pid], opts.protect ? { protect: opts.protect } : {});
  if (!r.changed) return [];
  r.arr.forEach((pid, k) => { sl.equipIds[k] = pid; });
  if (opts.used) for (const d of r.dropped) opts.used.delete(d);
  return r.dropped;
}
// every ship of a candidate re-arranged; false when an item would have to be dropped (the candidate is then not legal as built)
function legalizeCandidateSlots(cand, pool) {
  let ok = true;
  for (const sl of cand.slots) if (legalizeCandSlot(sl, pool).length) ok = false;
  return ok;
}

// The branch choices a candidate sails with, for the route estimates (peak enemy air, LoS target, submarine / enemy air exposure): its
// own on top of the run's (features.runRc: the user's fixed ones + the map defaults; null on maps without choices). (geminireview3
// §105: the estimates read cand.routeChoices only, which holds just the branches the search picked -- a branch fixed by the user was
// estimated as the map default, e.g. 5-5 F->J with the LoS target of F->D, 5-6-2 I->O with the enemy air of I->J. The simulation
// always got the right one.)
const rcOfCand = (cand, features) => (features && features.runRc ? { ...features.runRc, ...(cand.routeChoices || {}) } : cand.routeChoices || undefined);

// normRc (Phase D review): the run's resolved branch choices (user-fixed + map defaults). When given, a candidate without
// routeChoices is signed with them, so template-baseline / current-loadout candidates and Stage 1 candidates with the same
// effective choices share one signature / evalKey. Maps without choices pass null -> the legacy signature, unchanged.
function candidateSignature(cand, pool, normRc = null) {
  const shipsSig = cand.slots.map((sl) => {
    const eqSig = sl.equipIds.map((pid) => {
      const e = pid != null ? pool[pid] : null;
      return e ? `${e.id}.${e.lv || 0}.${e.alv || 0}` : '_';
    }).join(',');
    const ex = sl.exEquipPoolId != null ? pool[sl.exEquipPoolId] : null;
    const exSig = ex ? `${ex.id}.${ex.lv || 0}` : '';
    return `${sl.ship.rosterId}[${eqSig}]{${exSig}}`;
  }).join('|');
  const nf = Object.entries(cand.nodeFormations || {})
    .filter(([, f]) => f && f !== cand.defaultFormation)
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([k, v]) => `${k}:${v}`).join(',');
  // Phase D (E1 v2): optimised branch choices are part of the candidate (suffix only when present)
  const rcObj = normRc ? { ...normRc, ...(cand.routeChoices || {}) } : cand.routeChoices;
  const rc = rcObj ? Object.keys(rcObj).sort().map((k) => `${k}>${rcObj[k]}`).join(',') : '';
  // Phase L (design §5.3): land-based squadrons (planes id.lv.alv x count @ targets) as a suffix only when present
  return `${shipsSig}@${cand.defaultFormation}(${nf})${rc ? `{rc:${rc}}` : ''}${cand.lbas ? `{lb:${cand.lbas.sig}}` : ''}`;
}

// Build Candidate from autoEquipFleet (preserving exact slotCount length & reserving port exEquip pool IDs!)
// afterRepair (Wave 106): called with the candidate after the --require-equip repair (the run's fifth-slot fill)
function buildCandidateFromAutoEquip(baseShips, mapDef, pool, hqLevel, profile = {}, label = '', rules = null, afterRepair = null, picked = null) {
  const equipped = picked || autoEquipIds(baseShips, mapDef, pool, hqLevel, profile);
  const used = new Set();
  // First claim any reserved exEquips from autoEquipFleet so main slots never clash
  const exIds = equipped.map((s) => {
    if (s.ex != null && !used.has(s.ex)) {
      used.add(s.ex);
      return s.ex;
    }
    return null;
  });
  const slots = equipped.map((s, idx) => {
    const slotCount = baseShips[idx].slotCount || s.equips.length;
    const equipIds = new Array(slotCount).fill(null);
    for (let k = 0; k < Math.min(slotCount, s.equips.length); k++) {
      const e = s.equips[k];
      if (e != null && !used.has(e)) {
        used.add(e);
        equipIds[k] = e;
      }
    }
    return {
      ship: baseShips[idx],
      equipIds,
      exEquipPoolId: exIds[idx],
      exEquipAdded: exIds[idx] != null && !!s.exEquipAdded, // Wave 35: joint ex choice differs from the port's ex item
    };
  });
  const nodeFormations = { ...airRaidNodeForms(mapDef, slots.length, profile.nightAir) }; // (Wave 49: 輪形 on air-raid nodes, >= 5 ships; §104)
  const bossNode = Object.entries(mapDef.nodes).find(([, n]) => n.type === 'boss')?.[0];
  if (profile.bossFormation && bossNode) nodeFormations[bossNode] = profile.bossFormation;
  // Wave 43: per-node formations of a profile (e.g. 単横 on the mixed sub + surface nodes); never on the boss node
  if (profile.nodeForms) for (const [n, f] of Object.entries(profile.nodeForms)) if (n !== bossNode) nodeFormations[n] = f;
  const cand = {
    slots,
    defaultFormation: profile.formation || 1,
    nodeFormations,
    label: label || profile.name || '全局候选',
    moves: [],
  };
  // Phase L: the squadrons whose ship-pool planes autoEquipFleet reserved (profile.reservedUids)
  if (profile.lbasAttach) cand.lbas = profile.lbasAttach;

  // Optional routing equipment injection (2-5 drums, 3-2 radars, Fast+ boilers)
  if (profile.minDrumShips > 0) injectRoutingEquip(cand, pool, ETYPE.DRUM, profile.minDrumShips);
  // Phase D (E4): whitelisted landing craft (e.g. 5-3 K / 5-4 / 5-5 start), E1 v2 branch choice of the skeleton
  if (profile.minDaihatsuShips > 0) {
    const wl = new Set(mapDef.daihatsuWhitelist || RK.DAIHATSU_ROUTE_IDS_BASIC);
    injectRoutingByPred(cand, pool, (e) => !!e && wl.has(e.id), profile.minDaihatsuShips);
  }
  if (profile.candRouteChoices) cand.routeChoices = { ...profile.candRouteChoices };
  if (profile.minRadarShips > 0) injectRoutingRadar(cand, pool, profile.minRadarShips);
  const speedKeep = profile.speedKeepGear !== false; // (geminireview3 §102)
  const spedUp = profile.aimFastest ? tryUpgradeFleetToSpeed(cand, pool, 20, !profile.keepExSlot, speedKeep) // (Wave 62: 最速 variant)
    : profile.aimFastPlus ? tryUpgradeFleetToFastPlus(cand, pool, !profile.keepExSlot, speedKeep)
      : profile.aimFast ? tryUpgradeFleetToSpeed(cand, pool, 10, !profile.keepExSlot, speedKeep) : false;
  if (spedUp && speedKeep && profile.minRadarShips > 0) topUpRouteRadars(cand, pool, profile.minRadarShips);
  // Wave 28: --require-equip repair AFTER drums / radars / boilers (their injection overwrites last slots)
  if (rules && rules.require) {
    ER.repairCandidate(cand, pool, rules.require);
    if (afterRepair) afterRepair(cand);
  }
  return cand;
}

// Wave 26: the fixed roster's current loadout (snapshot gear mapped onto unused pool ids with the same id / lv / alv cascade as
// reservePortExEquip; items the pool cannot supply stay empty and are counted in `missing`).
function buildCurrentLoadoutCand(ships, pool, formation, mapDef = null, nightAir = null) {
  const used = new Set();
  let missing = 0;
  const slots = ships.map((ship) => {
    const eqs = ship.equips || [];
    const slotCount = ship.slotCount || eqs.length;
    const equipIds = new Array(slotCount).fill(null);
    for (let k = 0; k < Math.min(slotCount, eqs.length); k++) {
      const e = eqs[k];
      if (!e || !e.id) continue;
      let pid = pool.findIndex((w, i) => !used.has(i) && w.id === e.id && (w.lv || 0) === (e.lv || 0) && (w.alv || 0) === (e.alv || 0));
      if (pid < 0) pid = pool.findIndex((w, i) => !used.has(i) && w.id === e.id && (w.lv || 0) === (e.lv || 0));
      if (pid < 0) pid = pool.findIndex((w, i) => !used.has(i) && w.id === e.id);
      if (pid >= 0) { used.add(pid); equipIds[k] = pid; } else missing++;
    }
    return { ship, equipIds, exEquipPoolId: null, exEquipAdded: false };
  });
  for (const sl of slots) {
    if (!sl.ship.exEquip || !sl.ship.exEquip.id) continue;
    const pid = reservePortExEquip(sl.ship, pool, used);
    if (pid == null) missing++; // (absent from the pool, or all copies taken)
    sl.exEquipPoolId = pid;
  }
  return { cand: { slots, defaultFormation: formation, nodeFormations: { ...airRaidNodeForms(mapDef, slots.length, nightAir) }, label: '当前配装', moves: [] }, missing }; // (Wave 49 review 6: 輪形 at air raids, as every candidate)
}

function injectRoutingEquip(cand, pool, targetType2, targetShips) {
  const used = getUsedPoolIds(cand);
  let cur = cand.slots.filter((sl) => sl.equipIds.some((pid) => pid != null && pool[pid]?.type2 === targetType2)).length;
  for (let i = cand.slots.length - 1; i >= 0 && cur < targetShips; i--) {
    const sl = cand.slots[i];
    if (sl.equipIds.some((pid) => pid != null && pool[pid]?.type2 === targetType2)) continue;
    const freeIdx = pool.findIndex((e, pid) => !used.has(pid) && e.type2 === targetType2 && canEquipMaster(sl.ship, e)
      && EA.slotsFitWith(sl.ship, sl.equipIds, e, (p) => pool[p], sl.ship.slotCount || sl.equipIds.length)); // (Wave 51: per-slot table)
    if (freeIdx < 0) break;
    // Prefer trailing empty slot first, otherwise overwrite last slot (preserving main guns on 0..1)
    const emptyIdx = sl.equipIds.lastIndexOf(null);
    if (emptyIdx >= 0) {
      sl.equipIds[emptyIdx] = freeIdx;
    } else if (sl.equipIds.length < sl.ship.slotCount) {
      sl.equipIds.push(freeIdx);
    } else if (sl.equipIds.length >= 1) {
      const li = EA.sideSlotIdx(sl.ship, sl.equipIds.length); // (Wave 42 review: BBV / CAV keep the seaplane in slot 4)
      if (sl.equipIds[li] != null) used.delete(sl.equipIds[li]);
      sl.equipIds[li] = freeIdx;
    } else continue;
    used.add(freeIdx);
    legalizeCandSlot(sl, pool, { used, protect: new Set([freeIdx]) }); // (Wave 51: per-slot table)
    cur++;
  }
}

// Phase D (E4): same as injectRoutingEquip with an item predicate (landing-craft whitelist) instead of one type2
function injectRoutingByPred(cand, pool, pred, targetShips) {
  const used = getUsedPoolIds(cand);
  let cur = cand.slots.filter((sl) => sl.equipIds.some((pid) => pid != null && pred(pool[pid]))).length;
  for (let i = cand.slots.length - 1; i >= 0 && cur < targetShips; i--) {
    const sl = cand.slots[i];
    if (sl.equipIds.some((pid) => pid != null && pred(pool[pid]))) continue;
    const freeIdx = pool.findIndex((e, pid) => !used.has(pid) && pred(e) && canEquipMaster(sl.ship, e)
      && EA.slotsFitWith(sl.ship, sl.equipIds, e, (p) => pool[p], sl.ship.slotCount || sl.equipIds.length)); // (Wave 51: per-slot table)
    if (freeIdx < 0) continue;
    const emptyIdx = sl.equipIds.lastIndexOf(null);
    if (emptyIdx >= 0) {
      sl.equipIds[emptyIdx] = freeIdx;
    } else if (sl.equipIds.length < sl.ship.slotCount) {
      sl.equipIds.push(freeIdx);
    } else if (sl.equipIds.length >= 1) {
      const li = EA.sideSlotIdx(sl.ship, sl.equipIds.length); // (Wave 42 review: BBV / CAV keep the seaplane in slot 4)
      if (sl.equipIds[li] != null) used.delete(sl.equipIds[li]);
      sl.equipIds[li] = freeIdx;
    } else continue;
    used.add(freeIdx);
    legalizeCandSlot(sl, pool, { used, protect: new Set([freeIdx]) }); // (Wave 51: per-slot table)
    cur++;
  }
}

// ---- Wave 61: transport gauges (objective 'tp'; every helper below is used only when the run's objective is 'tp') ------------
// Static TP_S of a pool-id candidate (ship types + equipped TP gear incl. the ex slot + 鬼怒改二 bonus; transport.js)
const candTpStatic = (cand, pool) => TR.fleetTpStatic(materializeCandidate(cand, pool));
// Route LoS guard of a TP placement on a pool-id candidate: ctx.losNeed (null = no LoS check on the route) at Cn ctx.losCn
const candLoS = (cand, pool, hqLevel, cn) => calcFleetLoS33(materializeCandidate(cand, pool).map((s) => cloneShipForSortie(s)), hqLevel, cn);
// Add TP gear to a pool-id candidate up to static TP_S >= targetTp (EA.planTpPlacements; in place). ctx: { hqLevel, losCn, losNeed,
// exJoint, ptRoute, antiSub }. Returns the TP added.
function injectTpGear(cand, pool, targetTp, ctx = {}) {
  const need = targetTp - candTpStatic(cand, pool);
  if (!(need > 0)) return 0;
  const used = getUsedPoolIds(cand);
  const free = [];
  const pidOf = new Map();
  for (let pid = 0; pid < pool.length; pid++) {
    if (used.has(pid) || !TR.isTpItem(pool[pid])) continue;
    free.push(pool[pid]);
    pidOf.set(pool[pid], pid);
  }
  if (!free.length) return 0;
  const views = cand.slots.map((sl) => ({
    ship: sl.ship,
    slots: sl.equipIds.map((pid) => (pid != null ? pool[pid] : null)),
    ex: sl.exEquipPoolId != null ? pool[sl.exEquipPoolId] : null,
    exOpen: !!ctx.exJoint && EA.exSlotOpened(sl.ship),
  }));
  const touched = new Map(); // si -> placed pids
  const setSlot = (si, k, pid) => {
    const sl = cand.slots[si];
    if (k === 'ex') { sl.exEquipPoolId = pid; sl.exEquipAdded = pid != null && !EA.samePortItem(sl.ship, pool[pid]); } else sl.equipIds[k] = pid;
  };
  const getSlot = (si, k) => (k === 'ex' ? cand.slots[si].exEquipPoolId : cand.slots[si].equipIds[k]);
  const res = EA.planTpPlacements(views, free, {
    need,
    ptRoute: !!ctx.ptRoute,
    protect: (e) => !!ctx.antiSub && EA.isAswItem(e),
    accept: (si, k, item) => {
      if (ctx.losNeed == null) return true;
      const prev = getSlot(si, k);
      setSlot(si, k, pidOf.get(item));
      const ok = candLoS(cand, pool, ctx.hqLevel, ctx.losCn) >= ctx.losNeed - 1e-9;
      setSlot(si, k, prev);
      return ok;
    },
    onPlace: (p) => {
      const pid = pidOf.get(p.to);
      setSlot(p.si, p.k, pid);
      if (!touched.has(p.si)) touched.set(p.si, new Set());
      touched.get(p.si).add(pid);
    },
  });
  const usedNow = getUsedPoolIds(cand);
  for (const [si, pids] of touched) legalizeCandSlot(cand.slots[si], pool, { used: usedNow, protect: pids }); // (per-slot tables)
  return res.added;
}
// Remove TP gear from a pool-id candidate down to static TP_S >= targetTp (largest items first that keep the target), refilling the
// freed main slots with combat items (EA.fillEmptySlots: ASW gear on anti-sub runs, a radar, a torpedo, an AA gun, a plain item).
// Items the route counts (drums / landing craft when the router reads them: ctx.keepKinds) are never removed. Returns the TP removed.
function removeTpGear(cand, pool, targetTp, ctx = {}) {
  let surplus = candTpStatic(cand, pool) - targetTp;
  if (!(surplus > 0)) return 0;
  const keep = ctx.keepKinds || new Set();
  const items = [];
  cand.slots.forEach((sl, si) => {
    sl.equipIds.forEach((pid, k) => { if (pid != null && TR.isTpItem(pool[pid]) && !keep.has(pool[pid].type2)) items.push({ si, k, pid, tp: TR.tpOfItem(pool[pid]) }); });
    if (sl.exEquipPoolId != null && TR.isTpItem(pool[sl.exEquipPoolId]) && !keep.has(pool[sl.exEquipPoolId].type2)) items.push({ si, k: 'ex', pid: sl.exEquipPoolId, tp: TR.tpOfItem(pool[sl.exEquipPoolId]) });
  });
  items.sort((a, b) => b.tp - a.tp || b.si - a.si || (b.k === 'ex' ? 99 : b.k) - (a.k === 'ex' ? 99 : a.k));
  let removed = 0;
  const freed = new Set();
  for (const it of items) {
    if (it.tp > surplus) continue;
    if (it.k === 'ex') { cand.slots[it.si].exEquipPoolId = null; cand.slots[it.si].exEquipAdded = false; } else cand.slots[it.si].equipIds[it.k] = null;
    surplus -= it.tp;
    removed += it.tp;
    freed.add(it.si);
  }
  for (const si of freed) {
    const sl = cand.slots[si];
    const used = getUsedPoolIds(cand);
    const pick = (pred, score) => { const p = findBestUnused(pool, used, sl.ship, (e) => !TR.isTpItem(e) && pred(e), score, undefined, sl.equipIds); if (p >= 0) used.add(p); return p >= 0 ? p : null; };
    const arr = EA.fillEmptySlots(sl.ship, sl.equipIds, (p) => pool[p], pick, { antiSub: !!ctx.antiSub, antiInstall: !!ctx.antiInstall, exItem: sl.exEquipPoolId != null ? pool[sl.exEquipPoolId] : null,
      ...(ctx.keepDA ? EA.keepDACtx(sl.ship) : {}) }); // (§101-1: no torpedo beside two guns)
    arr.forEach((p, k) => { sl.equipIds[k] = p; });
  }
  return removed;
}

// Wave 65 (geminireview §43): three passes -- the non-aux ships first (back to front, the pre-Wave-65 order: identical for fleets
// without an auxiliary ship), then the auxiliary ships (AS / AR / AO / LHA) with a range-neutral radar only, and only when the
// requirement is still unmet, the auxiliary ships with any radar (a range-raising radar lifts a low-firepower aux ship ahead of
// the fleet in the shelling order: 2-3 大鯨 + SG -9 pp boss S).
function injectRoutingRadar(cand, pool, targetShips) {
  const used = getUsedPoolIds(cand);
  let cur = cand.slots.filter((sl) => slotIsRadarShip(sl, pool)).length; // (Wave 65b review: an ex-slot radar counts, as in routing)
  for (let pass = 0; pass < 3 && cur < targetShips; pass++) {
    for (let i = cand.slots.length - 1; i >= 0 && cur < targetShips; i--) {
      const sl = cand.slots[i];
      if (EA.AUX_FALLBACK_STYPES.has(sl.ship.stype) !== (pass > 0)) continue;
      if (slotIsRadarShip(sl, pool)) continue;
      let bestPid = -1, bestSc = -1e9;
      const neutral = pass === 1
        ? EA.rangeGuard(sl.ship, sl.equipIds.map((p) => (p != null ? pool[p] : null)), sl.exEquipPoolId != null ? pool[sl.exEquipPoolId] : null) : null;
      for (let pid = 0; pid < pool.length; pid++) {
        const e = pool[pid];
        if (used.has(pid) || !isRadar(e) || !canEquipMaster(sl.ship, e)) continue;
        if (neutral && !neutral(e)) continue;
        if (!EA.slotsFitWith(sl.ship, sl.equipIds, e, (p) => pool[p], sl.ship.slotCount || sl.equipIds.length)) continue; // (Wave 51)
        const sc = (e.acc || 0) * 10 + (e.los || 0) * 6 + (e.aa || 0) * 3;
        if (sc > bestSc) { bestSc = sc; bestPid = pid; }
      }
      if (bestPid < 0) { if (pass === 0) break; continue; } // (pass 0: the pre-Wave-65 stop)
      const emptyIdx = sl.equipIds.lastIndexOf(null);
      if (emptyIdx >= 0) {
        sl.equipIds[emptyIdx] = bestPid;
      } else if (sl.equipIds.length < sl.ship.slotCount) {
        sl.equipIds.push(bestPid);
      } else if (sl.equipIds.length >= 1) {
        const li = EA.sideSlotIdx(sl.ship, sl.equipIds.length); // (Wave 42 review: BBV / CAV keep the seaplane in slot 4)
        if (sl.equipIds[li] != null) used.delete(sl.equipIds[li]);
        sl.equipIds[li] = bestPid;
      } else continue;
      used.add(bestPid);
      legalizeCandSlot(sl, pool, { used, protect: new Set([bestPid]) }); // (Wave 51: per-slot table)
      cur++;
    }
  }
}

// Wave 73 (geminireview2 §46 P2): bring the radar-ship count of a candidate back up to targetShips after a Stage 3 ship swap.
// The swapped-in ship si first, then the others back to front; carriers, submarines and auxiliary ships take none (their slots
// are planes / torpedoes / support gear). The radar goes to an empty slot, else the side slot (EA.sideSlotIdx, as
// injectRoutingRadar), never over a radar, routing / TP gear, damecon, speed gear or a facility (RADAR_MOVE_PROTECT_T2); best
// free radar the ship can hold there (accuracy, LoS, AA as injectRoutingRadar) that does not raise her range (a range-raising
// radar moves a destroyer ahead in the shelling order: 2-4 曙改 + SG -2.1pp boss S, about what the maelstrom cut gains); no
// neutral radar -> that ship takes none. Returns the number of radar ships added.
function restoreRadarShips(cand, pool, si, targetShips) {
  const used = getUsedPoolIds(cand);
  const n0 = cand.slots.filter((sl) => slotIsRadarShip(sl, pool)).length;
  let cur = n0;
  const order = [si, ...cand.slots.map((_, k) => cand.slots.length - 1 - k).filter((k) => k !== si)];
  for (const i of order) {
    if (cur >= targetShips) break;
    const sl = cand.slots[i];
    const s = sl.ship;
    if (isCarrier(s) || s.stype === STYPE.SS || s.stype === STYPE.SSV || EA.AUX_FALLBACK_STYPES.has(s.stype) || slotIsRadarShip(sl, pool)) continue;
    const count = s.slotCount || sl.equipIds.length;
    if (!(count > 0)) continue;
    let idx = sl.equipIds.indexOf(null);
    if (idx < 0 && sl.equipIds.length < count) idx = sl.equipIds.length;
    if (idx < 0) idx = EA.sideSlotIdx(s, sl.equipIds.length);
    const displacedPid = idx < sl.equipIds.length ? sl.equipIds[idx] : null;
    const displaced = displacedPid != null ? pool[displacedPid] : null;
    if (displaced && (isRadar(displaced) || TR.isTpItem(displaced) || RADAR_MOVE_PROTECT_T2.has(displaced.type2))) continue;
    const rest = Array.from({ length: count }, (_, k) => (k === idx ? null : (sl.equipIds[k] != null ? sl.equipIds[k] : null)));
    const exIt = sl.exEquipPoolId != null ? pool[sl.exEquipPoolId] : null;
    const items = (ids) => [...ids.map((p) => (p != null ? pool[p] : null)), exIt].filter(Boolean);
    const range0 = calcShipRange(s, items(sl.equipIds));
    let bestPid = -1, bestSc = -1e9;
    for (let pid = 0; pid < pool.length; pid++) {
      const e = pool[pid];
      if (used.has(pid) || !isRadar(e) || !canEquipMaster(s, e)) continue;
      if (!EA.slotsFitWith(s, rest, e, (p) => pool[p], count)) continue;
      if (calcShipRange(s, [...items(rest), e]) > range0) continue;
      const sc = (e.acc || 0) * 10 + (e.los || 0) * 6 + (e.aa || 0) * 3;
      if (sc > bestSc) { bestSc = sc; bestPid = pid; }
    }
    if (bestPid < 0) continue;
    if (displacedPid != null) used.delete(displacedPid);
    while (sl.equipIds.length <= idx) sl.equipIds.push(null);
    sl.equipIds[idx] = bestPid;
    used.add(bestPid);
    legalizeCandSlot(sl, pool, { used, protect: new Set([bestPid]) });
    if (slotIsRadarShip(sl, pool)) cur++;
  }
  return cur - n0;
}

// Wave 74 (geminireview2 §46 P3): a same-bucket Stage 3 swap that keeps the outgoing ship's items -- the new hull alt takes her
// main items slot for slot (the other ships unchanged), and the ex slot of the re-equipped swap `fresh` unless that item is held
// elsewhere. null when an item would not fit (fewer slots, a hull / per-slot restriction) or the result equals fresh. A swap
// re-equips only the new ship (equipSingleShipFromPool), so a fleet-level item of the outgoing one (AA kit, radar, ...) could
// leave with her and a better hull be rejected for it.
// Wave 75 / 78: the confirmed candidate a union promotion takes (conf sorted by gain, largest first): the first one, when its gain
// is > 0 and its paired z >= zAccept (else none). geminireview2 §54: with --s-guard, blocked(x) true (boss S not non-inferior on
// the confirmation sample) skips it for the next one, under the same gate (the Stage 3 race's rule). null = no promotion.
// Wave 79 (geminireview2 §62): once the guard skipped one, the rest are judged like the race's finalists (the first passing
// the gate), so a noisy runner-up below the gate no longer ends the search before a significant candidate behind it.
function unionAccept(conf, zAccept, blocked = null, anyPassing = false) {
  let skipped = anyPassing;
  for (const x of conf) {
    if (!(x.d > 0 && x.zC >= zAccept)) { if (skipped) continue; return null; }
    if (blocked && blocked(x)) { skipped = true; continue; }
    return x;
  }
  return null;
}
// Wave 87: the plans the runner-up roster is named from. The duel's screen holds the challengers only (each measured against
// the incumbent, the default search's #1), so when the duel promoted a challenger of another roster the incumbent's roster was
// never a candidate: its plan went unpolished however close it was. It joins the list then, at d = 0 (it is the screen's
// reference). Not when the promoted plan has the incumbent's roster -- the winner's polish covers that roster, and after a
// hull swap of that polish the incumbent would count as another roster and be polished once more. (An incumbent the polish
// leaves as it is never replaces the winner: it lost the duel to that plan on the confirmation sample.)
function secondRosterPool(screen, incumbent, promoted, rosterOf) {
  const list = (screen || []).slice();
  if (promoted && rosterOf(promoted) !== rosterOf(incumbent)) list.push({ cand: incumbent, src: 'default', z: 0, d: 0 });
  return list;
}
// Wave 95 (geminireview2 §81): the runner-up roster of that pool -- the best screen difference (within margin of the incumbent)
// among the plans whose roster is not in skip (the rosters the winner's polish started from, passed through and ended on).
function secondRosterPick(list, skip, rosterOf, margin) {
  return (list || []).filter((x) => !skip.has(rosterOf(x.cand)) && x.d >= -margin).sort((a, b) => b.d - a.d)[0] || null;
}
// Wave 78 (geminireview2 §53): the final polish's equipment step after a hull swap. released = pool ids the swap freed (held by
// the old plan, by no ship now); each one goes onto every slot of cand that holds an item of its family (any radar tier for a
// radar, any seaplane role for a seaplane, else the same equipment type) and can carry it there, one move per variant (an
// identical item -- same master, improvement, proficiency -- is skipped). Returns [{ cand, desc, si, k, pid }].
// Wave 79 (geminireview2 §60): also an empty main slot that can carry it, and (joint ex slot, opts.exJoint) the ex slot when it
// holds an item of the family or is open and empty; k = 'ex' there.
const releasedFamily = (e) => (isRadar(e) ? 'radar' : EA.SEAPLANE_TYPES.has(e.type2) ? 'sea' : `t${e.type2}`);
const sameItem = (a, b) => a.id === b.id && (a.lv || 0) === (b.lv || 0) && (a.alv || 0) === (b.alv || 0);
function releasedItemMoves(cand, released, pool, opts = {}) {
  const out = [];
  const used = getUsedPoolIds(cand);
  for (const pid of released || []) {
    const r = pool[pid];
    if (!r || used.has(pid)) continue;
    cand.slots.forEach((sl, si) => {
      sl.equipIds.forEach((cur, k) => {
        const e = cur != null ? pool[cur] : null;
        if (e ? (releasedFamily(e) !== releasedFamily(r) || sameItem(e, r)) : false) return;
        if (!canEquipInSlot(sl.ship, r, k)) return;
        const c = cloneCandidate(cand);
        c.slots[si].equipIds[k] = pid;
        out.push({ cand: c, desc: `终选补装:${sl.ship.name}格${k + 1}→${r.name}`, si, k, pid });
      });
      if (opts.exJoint && EA.exSlotOpened(sl.ship) && canEquipExSlotMaster(sl.ship, r)) {
        const e = sl.exEquipPoolId != null ? pool[sl.exEquipPoolId] : null;
        if (e ? (releasedFamily(e) !== releasedFamily(r) || sameItem(e, r)) : false) return;
        const c = cloneCandidate(cand);
        c.slots[si].exEquipPoolId = pid;
        c.slots[si].exEquipAdded = !EA.samePortItem(sl.ship, r);
        out.push({ cand: c, desc: `终选补装:${sl.ship.name}补强增设→${r.name}`, si, k: 'ex', pid });
      }
    });
  }
  return out;
}
// Wave 79 (geminireview2 §60): the warehouse items no ship holds that a slot of the final plan could take instead of its item of
// the same family with a higher generic per-kind score (EA.commonValue), at most perSlot per slot (best first) -- items left
// idle by Stage 3 / the branch plan get one look on the polish's large samples. Not for carrier plane slots (their value depends
// on the slot size; Stage 3 has its own plane moves), nor for items outside the Stage 3 classes (kits, routing / TP gear,
// facilities, ...). Returns [{ cand, desc, si, k, pid }].
// Wave 80 (geminireview2 §70): an equal score is enough (SK 雷达 and SG 雷达 (初期型) both score 129 -- an AA radar and a surface
// radar the one linear score cannot order; the polish's samples decide), and with the joint ex slot (opts.exJoint) the ex slot's
// item too (also a lookout there: 熟练瞭望员 -> 水雷战队熟练见张员), k = 'ex'.
const idleExClass = (e) => !!e && (EA.stage3SlotClass(e) || e.type2 === ETYPE.LOOKOUT);
function idleUpgradeMoves(cand, pool, opts = {}) {
  const perSlot = opts.perSlot != null ? opts.perSlot : 2;
  const used = getUsedPoolIds(cand);
  for (const pid of EA.lbasReservedIds(cand)) used.add(pid);
  const free = [];
  for (let pid = 0; pid < pool.length; pid++) if (!used.has(pid) && idleExClass(pool[pid])) free.push(pid);
  const out = [];
  const better = (sl, k, e, fits) => {
    const fam = releasedFamily(e);
    const v0 = EA.commonValue(sl.ship, k === 'ex' ? -1 : k, e, opts.ctx || {});
    const list = [];
    for (const pid of free) {
      const r = pool[pid];
      if (releasedFamily(r) !== fam || sameItem(e, r) || !fits(r)) continue;
      const v = EA.commonValue(sl.ship, k === 'ex' ? -1 : k, r, opts.ctx || {});
      // (Wave 84, opts.any: the best perSlot idle items of the family whatever the score says -- the one linear score misorders
      // some pairs, and Stage 3 only ever tries the item it ranks first: live 2-5 Johnston 改 kept a 5inch Mk.30 (54) over the
      // idle 12.7cm C 型改二 ★3 (47), boss S -0.33pp, z 8 on 30000 trials)
      if (opts.any || v >= v0) list.push({ pid, v });
    }
    // (Wave 81, geminireview2 §73: identical items -- same master, improvement, proficiency -- take one place, so two free SK
    // radars no longer fill perSlot and push out the SG radar)
    const seenSig = new Set();
    return list.sort((x, y) => y.v - x.v || x.pid - y.pid).filter((x) => {
      const r = pool[x.pid];
      const sg = `${r.id}.${r.lv || 0}.${r.alv || 0}`;
      if (seenSig.has(sg)) return false;
      seenSig.add(sg);
      return true;
    }).slice(0, perSlot);
  };
  cand.slots.forEach((sl, si) => {
    sl.equipIds.forEach((cur, k) => {
      const e = cur != null ? pool[cur] : null;
      if (!e || !EA.stage3SlotClass(e) || TR.isTpItem(e)) return;
      if (isCarrier(sl.ship) && ((sl.ship.slotPlanes || [])[k] || 0) > 0) return;
      for (const { pid } of better(sl, k, e, (r) => !!EA.stage3SlotClass(r) && canEquipInSlot(sl.ship, r, k))) {
        const c = cloneCandidate(cand);
        c.slots[si].equipIds[k] = pid;
        out.push({ cand: c, desc: `终选补装:${sl.ship.name}格${k + 1}→${pool[pid].name}`, si, k, pid });
      }
    });
    if (opts.exJoint && sl.exEquipPoolId != null) {
      const e = pool[sl.exEquipPoolId];
      if (!e || !idleExClass(e) || TR.isTpItem(e)) return;
      for (const { pid } of better(sl, 'ex', e, (r) => canEquipExSlotMaster(sl.ship, r))) {
        const c = cloneCandidate(cand);
        c.slots[si].exEquipPoolId = pid;
        c.slots[si].exEquipAdded = !EA.samePortItem(sl.ship, pool[pid]);
        out.push({ cand: c, desc: `终选补装:${sl.ship.name}补强增设→${pool[pid].name}`, si, k: 'ex', pid });
      }
    }
  });
  return out;
}
// Wave 85: the night-battle auxiliaries anywhere. Stage 3 (Op 5) tries each kind -- night recon, star shell, searchlight,
// lookout -- on one ship only: the first hull of a hand-picked type list in fleet order (flagship last for the searchlight), at
// its side slot, and only while the fleet carries none. Which ship that is depends on the order the search happened to reach,
// and the lists are narrower than the game's (no searchlight on a BBV / CAV / AV, no star shell on a battleship, no lookout
// on a cruiser or battleship): live 7-4, the searchlight was only ever tried on Johnston 改 (it breaks her anti-sub kit) while
// on 日向改's third slot it is +2pp boss S; live 7-5-3, one seed never tried it on 妙高改 (+1.26pp, z 9 on 30000 trials); a lookout
// on a cruiser counts against PT boats. nightAuxMoves lists
//  - every free item of a kind (the best copy of each master, at most NIGHT_AUX_PER_SHIP masters per ship, best first) on
//    every ship that can equip it and holds none of the kind, at every slot (slots holding the same item once; not a carrier's
//    plane slot, not over transport / routing / damage-control gear, an aircraft only into a slot with planes) -- for the
//    searchlight only while the fleet carries none (the engine lights one; another holder only pays the evasion penalty), for
//    the other kinds also as a second one (each star shell and each night recon rolls on its own, a lookout works per ship);
//  - the item of a kind exactly one ship carries in a main slot, exchanged with every slot of every other ship that may hold it
//    (the displaced item, if any, legal in the old slot).
// Returns [{ cand, desc, si, k, pid }].
const NIGHT_AUX_KINDS = [
  { tag: '夜侦', pred: (e) => isNightRecon(e), single: false },
  { tag: '照明弹', pred: (e) => e.type2 === ETYPE.STAR_SHELL, single: false },
  { tag: '探照灯', pred: (e) => e.type2 === ETYPE.SEARCHLIGHT || e.type2 === ETYPE.LARGE_SEARCHLIGHT, single: true },
  { tag: '见张员', pred: (e) => e.type2 === ETYPE.LOOKOUT, single: false },
];
const NIGHT_AUX_PER_SHIP = 2;
function nightAuxMoves(cand, pool) {
  const out = [];
  const used = getUsedPoolIds(cand);
  for (const pid of EA.lbasReservedIds(cand)) used.add(pid);
  const planes = (sl, k) => (sl.ship.slotPlanes || [])[k] || 0;
  const sigAt = (sl, k) => { const p = sl.equipIds[k]; return p == null ? 'x' : `${pool[p].id}.${pool[p].lv || 0}.${pool[p].alv || 0}${isAircraftEq(pool[p]) ? `@${planes(sl, k)}` : ''}`; };
  const kept = (e) => TR.isTpItem(e) || RADAR_MOVE_PROTECT_T2.has(e.type2);
  // may `it` go into slot k of sl (in place of what is there)?
  const fits = (sl, k, it) => canEquipInSlot(sl.ship, it, k) && !(isCarrier(sl.ship) && planes(sl, k) > 0) && !(isAircraftEq(it) && planes(sl, k) <= 0)
    && !(sl.equipIds[k] != null && kept(pool[sl.equipIds[k]]));
  const score = (e) => (e.id === TORP_SQD_LOOKOUT_ID ? 300 : 0) + (e.acc || 0) * 10 + (e.los || 0) * 5; // (Op 5's order)
  for (const aux of NIGHT_AUX_KINDS) {
    const held = [];
    const holders = new Set();
    cand.slots.forEach((sl, si) => {
      sl.equipIds.forEach((pid, k) => { if (pid != null && aux.pred(pool[pid])) { held.push({ si, k, pid }); holders.add(si); } });
      if (sl.exEquipPoolId != null && aux.pred(pool[sl.exEquipPoolId])) { held.push({ si, k: 'ex', pid: sl.exEquipPoolId }); holders.add(si); }
    });
    const best = new Map(); // master id -> its best free copy
    for (let pid = 0; pid < pool.length; pid++) {
      const e = pool[pid];
      if (used.has(pid) || !aux.pred(e)) continue;
      const cur = best.get(e.id);
      if (cur == null || (e.lv || 0) > (pool[cur].lv || 0)) best.set(e.id, pid);
    }
    const free = [...best.values()].sort((a, b) => score(pool[b]) - score(pool[a]) || a - b);
    if (free.length && !(aux.single && held.length)) cand.slots.forEach((sl, si) => {
      if (holders.has(si)) return;
      let n = 0;
      for (const pid of free) {
        if (n >= NIGHT_AUX_PER_SHIP) break;
        const seen = new Set();
        sl.equipIds.forEach((cur, k) => {
          if (!fits(sl, k, pool[pid])) return;
          const sg = sigAt(sl, k);
          if (seen.has(sg)) return;
          seen.add(sg);
          const c = cloneCandidate(cand);
          c.slots[si].equipIds[k] = pid;
          out.push({ cand: c, desc: `终选夜战辅助:${sl.ship.name}格${k + 1}→${pool[pid].name}`, si: `na${si}`, k, pid });
        });
        if (seen.size) n++;
      }
    });
    if (held.length === 1 && held[0].k !== 'ex') {
      const h = held[0];
      const A = cand.slots[h.si];
      cand.slots.forEach((sl, si) => {
        if (si === h.si) return;
        const seen = new Set();
        sl.equipIds.forEach((cur, k) => {
          if (!fits(sl, k, pool[h.pid])) return;
          if (cur != null && (!canEquipInSlot(A.ship, pool[cur], h.k) || (isAircraftEq(pool[cur]) && planes(A, h.k) <= 0))) return;
          const sg = sigAt(sl, k);
          if (seen.has(sg)) return;
          seen.add(sg);
          const c = cloneCandidate(cand);
          c.slots[si].equipIds[k] = h.pid;
          c.slots[h.si].equipIds[h.k] = cur;
          out.push({ cand: c, desc: `终选夜战辅助:${pool[h.pid].name} ${A.ship.name}格${h.k + 1}⇄${sl.ship.name}格${k + 1}`, si: `nx${si}`, k, pid: h.pid });
        });
      });
    }
  }
  return out;
}
// Wave 86: one ship's loadout decided again. Stage 3 changes the loadout of a battleship / cruiser / seaplane tender one slot at
// a time, from the third slot on, and an anti-air cut-in kit comes as one move (aaciKitProposals) -- nothing takes it off again:
// live 7-4, 摩耶改's kit against two main guns + radar + searchlight is -1.65 / -1.50 / -0.06pp boss S slot by slot, -1.03 /
// -0.41 / +0.28 in pairs and +1.20 as a whole. The other hulls have whole-ship modes (destroyers, torpedo cruisers, submarines,
// auxiliaries: hasShipModes) or their own re-solve (carriers). shipRedoMoves lists, for every other ship that holds no
// transport / routing / damage-control gear in a main slot, her main slots equipped anew from her own and the free items
// (equipSingleShipFromPoolCore: the loadout a ship swapped in gets; her teammates and her ex slot stay as they are) when at
// least SHIP_REDO_MIN_DIFF items differ (a slot the re-equip leaves empty: once keeping its item, once filled anew -- Wave 87),
// and each such loadout with every night auxiliary nightAuxMoves places on her or exchanges onto her (ctx.aux false: without
// those). ctx = { mapDef, hqLevel, features, gaugePhase, gaugeLeft, aux, fill }. Returns [{ cand, desc, si, k, pid }].
const SHIP_REDO_MIN_DIFF = 2;
const hasShipModes = (s) => s.stype === STYPE.DD || s.stype === STYPE.DE || s.stype === STYPE.CLT || s.stype === STYPE.SS || s.stype === STYPE.SSV
  || EA.AUX_FALLBACK_STYPES.has(s.stype);
function shipRedoMoves(cand, pool, ctx) {
  const out = [];
  const sg = (pid) => `${pool[pid].id}.${pool[pid].lv || 0}.${pool[pid].alv || 0}`;
  const kept = (e) => TR.isTpItem(e) || RADAR_MOVE_PROTECT_T2.has(e.type2);
  cand.slots.forEach((sl, si) => {
    const s = sl.ship;
    if (isCarrier(s) || hasShipModes(s) || sl.equipIds.some((pid) => pid != null && kept(pool[pid]))) return;
    const c = cloneCandidate(cand);
    // (Wave 88: the re-equip itself now fills a five-slot hull's fifth slot; here it is asked not to -- the two loadouts below
    // are the kept item and that same filler)
    // (Wave 90: with a field of its own -- features.fifthSlot stays the run's, the anti-sub bomber guard of seaCtxOfCand reads it)
    equipSingleShipFromPoolCore(c, si, pool, ctx.mapDef, ctx.hqLevel, { ...(ctx.features || {}), _noFifthFill: true }, ctx.gaugePhase, ctx.gaugeLeft);
    const n = c.slots[si];
    if ((n.exEquipPoolId ?? null) !== (sl.exEquipPoolId ?? null)) { // (the re-equip picks the ex slot again: put back)
      if (sl.exEquipPoolId != null && n.equipIds.includes(sl.exEquipPoolId)) return;
      n.exEquipPoolId = sl.exEquipPoolId ?? null;
      n.exEquipAdded = !!sl.exEquipAdded;
    }
    // The re-equip fills the role slots only -- a fifth slot, a seaplane slot with no seaplane free, a tender's last slot without
    // a midget submarine stay empty. Two loadouts come of it: such a slot keeps the item it held (first, as in Wave 86), and
    // (Wave 87, ctx.fill false: not this one) such a slot is filled anew from the free items and her own -- the filler every
    // empty slot gets elsewhere (EA.fillEmptySlots: anti-sub gear for an anti-sub hull on anti-sub maps, a radar when she has
    // none, an AA gun, a plain item; desc ...(空格另配)) -- when that gives another loadout. Before that a five-slot hull kept
    // whatever sat in her fifth slot, a piece of the kit included.
    const holes = n.equipIds.some((p) => p == null);
    let loads = [c];
    const feats = ctx.features || {};
    // (Wave 89: a five-slot hull the re-equip itself fills -- not with the run's switch off, not a restricted cruiser the old
    // filler covers; her filler here is the re-equip's own)
    const fifthRedo = feats.fifthSlot !== false && (s.slotCount || 0) >= 5 && EA.FIFTH_SLOT_STYPES.has(s.stype)
      && !((s.stype === STYPE.CL || s.stype === STYPE.CT || s.stype === STYPE.CA) && hasSlotRestrictions(s));
    if (holes && ctx.fill !== false) {
      const b = cloneCandidate(c);
      const nb = b.slots[si];
      const used = getUsedPoolIds(b);
      for (const pid of EA.lbasReservedIds(b)) used.add(pid);
      const filled = EA.fillEmptySlots(s, nb.equipIds, (p) => pool[p], (pred, sc) => {
        const p = findBestUnused(pool, used, s, pred, sc);
        if (p < 0) return null;
        used.add(p);
        return p;
      }, { antiSub: !!(feats.isPureASWMap || feats.bossHasSubs) && EA.ASW_ROLE_STYPES.has(s.stype), // (the hulls the re-equip gives anti-sub gear)
        antiInstall: !!feats.bossHasInstallation, exItem: nb.exEquipPoolId != null ? pool[nb.exEquipPoolId] : null,
        // (Wave 89: a five-slot hull's filler is the re-equip's own -- the double attack kept, a plane slot's seaplane)
        ...(fifthRedo ? { keepDoubleAttack: true, ...fifthSeaplaneCtx(b, s, pool, ctx.mapDef, ctx.hqLevel, ctx.gaugePhase, ctx.gaugeLeft, feats) } : {}) });
      filled.forEach((p, k) => { nb.equipIds[k] = p; });
      // (a slot the filler finds nothing for keeps its item too)
      sl.equipIds.forEach((p, k) => { if (p != null && nb.equipIds[k] == null && !nb.equipIds.includes(p)) nb.equipIds[k] = p; });
      loads.push(b);
    }
    sl.equipIds.forEach((p, k) => { if (p != null && n.equipIds[k] == null && !n.equipIds.includes(p)) n.equipIds[k] = p; });
    // (Wave 89 / 90: the item of a slot the re-equip leaves empty may be the very one it took into a role slot -- the slot then
    // stays empty in the kept-item loadout. When the filled loadout holds every item of it and what it adds is no main gun,
    // secondary gun or torpedo (on a hull of four slots the filler does not keep the night double attack), the filled one
    // dominates it: the kept-item loadout is not offered. Wave 89: five-slot hulls; Wave 90: every hull)
    if (loads.length > 1 && sl.equipIds.some((p, k) => p != null && n.equipIds[k] == null)) {
      const fb = loads[1].slots[si].equipIds.filter((p) => p != null);
      const kept = n.equipIds.filter((p) => p != null);
      const extra = fb.filter((p) => !kept.includes(p));
      const daBreak = (e) => e.type2 === ETYPE.SMALL_GUN || e.type2 === ETYPE.MEDIUM_GUN || e.type2 === ETYPE.LARGE_GUN || e.type2 === ETYPE.SECONDARY_GUN || e.type2 === ETYPE.TORPEDO;
      if (kept.every((p) => fb.includes(p)) && !extra.some((p) => daBreak(pool[p]))) loads = loads.slice(1);
    }
    const names = (x) => x.slots[si].equipIds.map((p) => (p != null ? pool[p].name : '空')).join('/');
    const seen = new Set();
    loads.forEach((x) => {
      const ids = x.slots[si].equipIds;
      const key = ids.map((p) => (p != null ? sg(p) : '')).sort().join('|');
      if (seen.has(key)) return;
      seen.add(key);
      const left = sl.equipIds.filter((p) => p != null).map(sg); // (items of the old loadout the new one does not hold)
      let added = 0;
      for (const p of ids) {
        if (p == null) continue;
        const i = left.indexOf(sg(p));
        if (i >= 0) left.splice(i, 1); else added++;
      }
      if (Math.max(added, left.length) < SHIP_REDO_MIN_DIFF) return;
      const tag = `rd${si}${x !== c ? '.f' : ''}`;
      const mark = x !== c ? '(空格另配)' : '';
      out.push({ cand: x, desc: `终选重配:${s.name}→${names(x)}${mark}`, si: tag, k: 0, pid: -1 });
      if (ctx.aux !== false) nightAuxMoves(x, pool).forEach((mv, i) => {
        if (mv.si === `na${si}`) out.push({ cand: mv.cand, desc: `终选重配:${s.name}→${names(mv.cand)}${mark}`, si: tag, k: i + 1, pid: mv.pid });
        else if (mv.si === `nx${si}`) out.push({ cand: mv.cand, desc: `终选重配:${s.name}→${names(mv.cand)}${mark}(${mv.desc.replace('终选夜战辅助:', '')})`, si: tag, k: i + 1, pid: mv.pid });
      });
    });
  });
  return out;
}
// Wave 98 (geminireview3 §85): the night cut-in loadouts of a battleship / cruiser. These hulls start with two main guns, a
// seaplane and a shell / radar (optimizer.js), Stage 3 changes their slots from the third on among seaplanes, AP shell, radar
// and secondary gun (equipMovesForShip), the re-equip gives the starting loadout again (shipRedoMoves) and an idle item only
// replaces one of its own family (idleUpgradeMoves): a third main gun was never a candidate, so every plan stopped at the
// double attack (x1.2, two hits) or two main guns + secondary gun (x1.75). Live 7-4 last dance at objective bossFlagKill
// (boss armor 201; no carrier, so no day spotting either): 伊勢改 41cm x2 + radar + secondary gun 8.1% -> x3 + radar 10.4% ->
// x4 12.1% (the review's 10000 paired sorties). nightGunMoves lists, for every BB / FBB / BBV / CA / CAV / CL / CT (Wave 99:
// light and training cruisers too), the loadouts with
//  - the main-gun cut-in (three main guns, x2.0): every choice of slots from the third on -- not one holding a main gun or
//    transport / routing / damage-control gear -- that brings her to three .. NIGHT_GUN_MAX main guns takes main guns of
//    her class (large for battleships, medium for cruisers): once the guns of the highest firepower (firepower and
//    improvement only -- at night an overweight gun costs accuracy, not power), once the ones the generic score prefers
//    (EA.genericKindScore: accuracy and the fit bonus counted), when those differ;
//  - a cruiser's torpedo cut-in (two torpedoes, x1.5 twice, where her guns left give no higher cut-in): every choice of
//    slots from the second on (Wave 99; a three-slot light cruiser has only one slot behind her guns) -- not one holding a
//    torpedo or transport / routing / damage-control gear -- that brings her to two torpedoes takes the best ones.
// The items are the free ones (none reserved for the land bases), and (Wave 99) once more the best of the free ones and the
// teammates' main-slot items together when that is another loadout: a teammate who gives an item up takes the best free item
// of the same class in that slot (EA.stage3SlotClass -- her own attack type stays; no such item free: her item is not taken),
// so the fleet's strongest guns can go to the ship that fires them at x2.0 (desc ...(调自<ship>)). Her ex slot stays, and
// every ship the loadout does not name. A failed cut-in is a single attack, so whether one beats the double attack depends on
// the enemy armor, her luck and what the slots held: the polish's samples decide. Returns [{ cand, desc, si, k, pid, ship (slot
// index), kind ('gun' | 'torp'), guns (her main guns in the loadout), mates (a teammate's item taken) }].
// opts: { ship: only this slot index, freeOnly: no loadout with a teammate's item, donor: (slot index) => may this teammate
// give an item, exJoint (default true): the run's ex-slot mode (candExItem) }.
// Wave 102 (geminireview3 §86-3): the item in her ex slot counts as the engine counts it (cloneShipForSortie puts it among her
// equips): a cruiser with a secondary gun there and two main guns fires two guns + secondary gun (x1.75), never the torpedo
// cut-in -- that loadout was offered, and the torpedo profiles of Stage 1 picked it (most main guns). An ex-slot torpedo or
// main gun counts toward the two torpedoes / the guns left.
const NIGHT_GUN_MAX = 4;
function nightGunMoves(cand, pool, opts = {}) {
  const out = [];
  const used0 = getUsedPoolIds(cand);
  for (const pid of EA.lbasReservedIds(cand)) used0.add(pid);
  const kept = (e) => TR.isTpItem(e) || RADAR_MOVE_PROTECT_T2.has(e.type2);
  const isGun = (e) => RADAR_MOVE_GUN_T2.has(e.type2); // (the engine's main guns: small / medium / large)
  const isTorp = (e) => e.type2 === ETYPE.TORPEDO;
  const sg = (pid) => `${pool[pid].id}.${pool[pid].lv || 0}.${pool[pid].alv || 0}`;
  cand.slots.forEach((sl, si) => {
    const s = sl.ship;
    const cruiser = s.stype === STYPE.CA || s.stype === STYPE.CAV || s.stype === STYPE.CL || s.stype === STYPE.CT;
    if ((!cruiser && !isBB(s)) || (opts.ship != null && opts.ship !== si)) return;
    const items = sl.equipIds.map((p) => (p != null ? pool[p] : null));
    const exIt = candExItem(sl, pool, opts.exJoint !== false);
    const exs = exIt ? [exIt] : [];
    const subsetsOf = (open) => {
      const list = [];
      for (let m = 1; m < (1 << open.length); m++) list.push(open.filter((_, i) => m & (1 << i)));
      return list.sort((a, b) => a.length - b.length || (a.join(',') < b.join(',') ? -1 : 1)); // (fewest slots first; no locale in the order)
    };
    const mates = new Map(); // pool id -> the teammate main slot that holds it
    cand.slots.forEach((t, sj) => { if (sj !== si) t.equipIds.forEach((p, kk) => { if (p != null) mates.set(p, { sj, kk }); }); });
    const seen = new Set();
    const names = (ids) => ids.map((p) => (p != null ? pool[p].name : '空')).join('/');
    // the slots of `sub` take the best items of pred by score -- free ones, with fleet also a teammate's (who takes the best free
    // item of its class instead; a free item wins an equal score); null when a slot finds none or the loadout was made before
    const build = (sub, pred, score, fleet = false) => {
      const used = new Set(used0);
      const ids = sl.equipIds.slice();
      const swaps = [];
      for (const k of sub) {
        let pid = -1, swap = null;
        if (!fleet) pid = findBestUnused(pool, used, s, pred, score, k);
        else {
          let bsc = -1e9;
          for (let q = 0; q < pool.length; q++) {
            const e = pool[q];
            const m = mates.get(q);
            if ((used.has(q) && !m) || ids.includes(q) || !pred(e) || !canEquipInSlot(s, e, k) || (m && opts.donor && !opts.donor(m.sj))) continue;
            const sc = score(e);
            if (!(sc > bsc || (sc === bsc && swap && !m))) continue;
            let rep = -1;
            if (m) {
              const mate = cand.slots[m.sj].ship, cls = EA.stage3SlotClass(e);
              rep = findBestUnused(pool, used, mate, (r) => EA.stage3SlotClass(r) === cls, (r) => EA.genericKindScore(mate, r), m.kk);
              if (rep < 0) continue;
            }
            bsc = sc; pid = q; swap = m ? { sj: m.sj, kk: m.kk, rep } : null;
          }
        }
        if (pid < 0) return null;
        ids[k] = pid;
        used.add(pid);
        if (swap) { used.add(swap.rep); swaps.push(swap); }
      }
      if (fleet && !swaps.length) return null; // (nothing a teammate holds was better: the free loadout)
      // (the same items in another slot order are one loadout; an aircraft counts with its slot)
      const key = `${ids.map((p, k) => (p != null && isAircraftEq(pool[p]) ? sg(p) : '')).join('|')}#${ids.filter((p) => p != null && !isAircraftEq(pool[p])).map(sg).sort().join('|')}`;
      if (seen.has(key)) return null;
      seen.add(key);
      return { ids, swaps };
    };
    let n = 0;
    const push = (b, tag) => {
      if (!b) return;
      const nGuns = b.ids.filter((p) => p != null && isGun(pool[p])).length;
      const c = cloneCandidate(cand);
      c.slots[si].equipIds = b.ids;
      for (const w of b.swaps) c.slots[w.sj].equipIds[w.kk] = w.rep;
      const from = [...new Set(b.swaps.map((w) => cand.slots[w.sj].ship.name))];
      out.push({ cand: c, desc: `终选${tag}:${s.name}→${names(b.ids)}${from.length ? `(调自${from.join('、')})` : ''}`, si: `ng${si}`, k: n++, pid: -1,
        ship: si, kind: tag === '主炮CI' ? 'gun' : 'torp', guns: nGuns, mates: b.swaps.length > 0 });
    };
    const guns = items.filter((e) => e && isGun(e)).length;
    const gunT2 = isBB(s) ? ETYPE.LARGE_GUN : ETYPE.MEDIUM_GUN;
    const isClassGun = (e) => e.type2 === gunT2;
    const byPower = (e) => (e.fp || 0) * 10 + (e.lv || 0) * 3 + (e.acc || 0);
    const byFit = (e) => EA.genericKindScore(s, e);
    const openG = [];
    for (let k = 2; k < items.length; k++) if (!items[k] || (!isGun(items[k]) && !kept(items[k]))) openG.push(k);
    for (const sub of subsetsOf(openG)) {
      if (guns + sub.length < 3 || guns + sub.length > NIGHT_GUN_MAX) continue;
      push(build(sub, isClassGun, byPower), '主炮CI');
      push(build(sub, isClassGun, byFit), '主炮CI');
      if (!opts.freeOnly) push(build(sub, isClassGun, byPower, true), '主炮CI');
    }
    if (cruiser && [...items, ...exs].filter((e) => e && isTorp(e)).length < 2) {
      const openT = [];
      for (let k = 1; k < items.length; k++) if (!items[k] || (!isTorp(items[k]) && !kept(items[k]))) openT.push(k);
      for (const sub of subsetsOf(openT)) {
        const left = [...items.filter((e, k) => e && !sub.includes(k)), ...exs];
        if (left.filter(isTorp).length + sub.length !== 2) continue;
        // (three main guns, or two + a secondary gun, left outside the chosen slots are the higher cut-in: the torpedoes would do nothing)
        const g = left.filter(isGun).length;
        if (g >= 3 || (g >= 2 && left.some((e) => e.type2 === ETYPE.SECONDARY_GUN))) continue;
        push(build(sub, isTorp, byFit), '鱼雷CI');
        if (!opts.freeOnly) push(build(sub, isTorp, byFit, true), '鱼雷CI');
      }
    }
  });
  return out;
}
// Wave 99: a plan with a night cut-in on its battleships / cruisers -- ship by ship in fleet order, each her nightGunMoves
// loadout of free items that keeps the most main guns (the strongest items first). The roster choice's view of what these
// hulls can do at night (Stage 1, optimizeGlobalForMapImpl). mode (NIGHT_GUN_PROFILES): 'bb' = the main-gun cut-in on every
// battleship, 'all' = on every cruiser too; Wave 100: 'torp' = the torpedo cut-in on every cruiser (the battleships as they
// are), 'bbTorp' = the battleships' main guns + the cruisers' torpedoes. null when no ship changes.
const NIGHT_GUN_START = '夜战CI配装'; // (the move a Stage 1 night cut-in start carries: NG_S1)
const NIGHT_GUN_PROFILES = Object.freeze([['bb', '战舰主炮'], ['all', '战舰+巡洋舰主炮'], ['torp', '巡洋舰鱼雷'], ['bbTorp', '战舰主炮+巡洋舰鱼雷']]);
const TOUCH_UNIT_START = '特攻单元起点'; // (§92 A2: the move a Stage 1 touch-unit start carries: TU_S1)
// (§92 A2: a plan grown from either kind of extra Stage 1 start -- the night cut-in loadouts of NG_S1 or a touch unit of TU_S1:
// the Wave 99 extra-start rules (no race-share rank, the base leader polished first, z >= zAccept to replace it) hold for both)
const isNightGunPlan = (c) => (c.moves || []).some((m) => typeof m === 'string' && (m.startsWith(NIGHT_GUN_START) || m.startsWith(TOUCH_UNIT_START)));
const isTouchUnitPlan = (c) => (c.moves || []).some((m) => typeof m === 'string' && m.startsWith(TOUCH_UNIT_START));
// withMates (Wave 101, measured and left off -- see NG_S1): a ship may also take a teammate's better item (nightGunMoves'
// exchange; not from a ship this profile has already equipped, so the best items gather on the first ships); among her
// loadouts with the most main guns the one whose guns / torpedoes are strongest.
function nightGunProfile(cand, pool, mode = 'bb', withMates = false, exJoint = true) {
  let c = cand;
  const done = new Set();
  const strength = (mv, si, kind) => mv.cand.slots[si].equipIds.reduce((t, p) => {
    const e = p != null ? pool[p] : null;
    if (!e) return t;
    if (kind === 'gun') return RADAR_MOVE_GUN_T2.has(e.type2) ? t + (e.fp || 0) * 10 + (e.lv || 0) * 3 + (e.acc || 0) : t;
    return e.type2 === ETYPE.TORPEDO ? t + (e.torp || 0) * 10 + (e.lv || 0) * 3 + (e.acc || 0) * 2 : t;
  }, 0);
  for (let si = 0; si < cand.slots.length; si++) {
    const bb = isBB(cand.slots[si].ship);
    const kind = bb ? (mode === 'torp' ? null : 'gun') : (mode === 'all' ? 'gun' : mode === 'torp' || mode === 'bbTorp' ? 'torp' : null);
    if (!kind) continue;
    let best = null;
    for (const mv of nightGunMoves(c, pool, { ship: si, freeOnly: !withMates, donor: (sj) => !done.has(sj), exJoint })) {
      if (mv.kind !== kind) continue;
      if (!best || mv.guns > best.guns) best = mv;
      else if (withMates && mv.guns === best.guns && strength(mv, si, kind) > strength(best, si, kind)) best = mv;
    }
    if (best) { c = best.cand; done.add(si); }
  }
  return c === cand ? null : c;
}
// Wave 84: a kit move completed. The pieces a kit pushes off its ship (a surface radar, a seaplane, a gun) went back to the
// warehouse and the move was judged with them idle, although a teammate would use them: live 7-2-2, the anti-air cut-in kit of
// 日向改 alone is boss S -1.6pp (reach +5.2pp) and was never taken; with her surface radar and seaplane bomber passed on to 摩耶改
// and 伊勢改 the same kit is +4.0pp. Whether a run got there depended on which ship happened to hold which item when the kit came
// up. settleReleased places every item the move released (held by base, by no ship of next) on the teammate slot -- not one
// the move changed, not a carrier plane slot -- that holds an item of its family (releasedFamily) and scores higher with it
// (EA.commonValue), largest gain first; the item pushed out there is placed in turn, each slot once, at most maxSteps
// placements. Returns { cand, steps: [{ si, k, pid, out }] } or null when nothing moves.
function settleReleased(base, next, pool, opts = {}) {
  const usedN = getUsedPoolIds(next);
  const ok = (e) => !!e && !!EA.stage3SlotClass(e) && !TR.isTpItem(e);
  const queue = [...getUsedPoolIds(base)].filter((pid) => !usedN.has(pid) && ok(pool[pid]));
  if (!queue.length) return null;
  const touched = new Set();
  next.slots.forEach((sl, si) => {
    const b = base.slots[si];
    sl.equipIds.forEach((pid, k) => { if (!b || b.ship.rosterId !== sl.ship.rosterId || b.equipIds[k] !== pid) touched.add(`${si}:${k}`); });
  });
  const c = cloneCandidate(next);
  const steps = [];
  const maxSteps = opts.maxSteps != null ? opts.maxSteps : 4;
  while (queue.length && steps.length < maxSteps) {
    let best = null;
    for (const pid of queue) {
      const r = pool[pid];
      const fam = releasedFamily(r);
      c.slots.forEach((sl, si) => {
        sl.equipIds.forEach((cur, k) => {
          if (cur == null || touched.has(`${si}:${k}`)) return;
          const e = pool[cur];
          if (!ok(e) || releasedFamily(e) !== fam || sameItem(e, r)) return;
          if (isCarrier(sl.ship) && ((sl.ship.slotPlanes || [])[k] || 0) > 0) return;
          if (!canEquipInSlot(sl.ship, r, k)) return;
          const gain = EA.commonValue(sl.ship, k, r, opts.ctx || {}) - EA.commonValue(sl.ship, k, e, opts.ctx || {});
          if (gain > 0 && (!best || gain > best.gain)) best = { pid, si, k, gain, out: cur };
        });
      });
    }
    if (!best) break;
    c.slots[best.si].equipIds[best.k] = best.pid;
    touched.add(`${best.si}:${best.k}`);
    queue.splice(queue.indexOf(best.pid), 1);
    queue.push(best.out);
    steps.push({ si: best.si, k: best.k, pid: best.pid, out: best.out });
  }
  return steps.length ? { cand: c, steps } : null;
}
function transplantSwap(src, si, alt, pool, fresh) {
  const ids = src.slots[si].equipIds;
  const n = alt.slotCount || 0;
  for (let k = n; k < ids.length; k++) if (ids[k] != null) return null;
  const c = cloneCandidate(src);
  const sl = c.slots[si];
  sl.ship = alt;
  sl.equipIds = Array.from({ length: n }, (_, k) => (ids[k] != null ? ids[k] : null));
  for (let k = 0; k < n; k++) { const p = sl.equipIds[k]; if (p != null && !canEquipInSlot(alt, pool[p], k)) return null; }
  sl.exEquipPoolId = null;
  sl.exEquipAdded = false;
  const fx = fresh.slots[si].exEquipPoolId;
  if (fx != null && !getUsedPoolIds(c).has(fx)) { sl.exEquipPoolId = fx; sl.exEquipAdded = !!fresh.slots[si].exEquipAdded; }
  const key = (x) => JSON.stringify(x.slots.map((t) => [t.ship.rosterId, t.equipIds, t.exEquipPoolId]));
  return key(c) === key(fresh) ? null : c;
}

// Wave 65b: route-radar placement as a search. injectRoutingRadar is a fixed rule (the default / first placement); this lists the
// alternatives Stage 3 compares by simulation (equipMovesForShip, maps whose route counts radar ships). Each variant moves one
// radar from a radar ship (donor) to a ship without one (recipient), so the radar-ship count never drops (the routing requirement
// the current placement meets stays met):
//  - recipient slot: an empty slot, else the slot whose item is worth least (EA.genericKindScore), never routing / TP gear,
//    damecon, speed gear, facilities, the ship's only main gun or (anti-sub runs) ASW gear; carriers / submarines are no
//    recipients (their slots are planes / torpedoes);
//  - the recipient takes the donor's radar; an auxiliary recipient only a range-neutral one (the donor's when it is neutral for
//    her, else the best free neutral radar) -- the range-raising aux placement stays injectRoutingRadar's last resort;
//  - the donor's freed slot takes the recipient's displaced item when she can carry it there, else a combat filler
//    (EA.fillEmptySlots without radars / TP gear).
// Radar ships are counted as the router counts them (slotIsRadarShip: main + ex slot): a ship with an ex-slot radar is no
// recipient, and a variant that would drop the count is never returned. Per donor (a ship with a main-slot radar) the recipients
// come in this order: the non-aux ship giving up the least, the aux ship giving up the least, then the rest by what they give up
// (Stage 3 tries RADAR_MOVES_PER_TURN of them per turn). opts: { donor (index, else every donor), max, antiSub }. Returns
// [{ cand, desc, donor, recipient, slot, displaced }] (distinct, deterministic).
const RADAR_MOVES_PER_TURN = 2;
const RADAR_MOVE_PROTECT_T2 = new Set([ETYPE.DRUM, ETYPE.LANDING_CRAFT, ETYPE.AMP_TANK, ETYPE.DAMCON, ETYPE.TURBINE, ETYPE.REPAIR_FACILITY, ETYPE.COMMAND_FACILITY]);
const RADAR_MOVE_GUN_T2 = new Set([ETYPE.SMALL_GUN, ETYPE.MEDIUM_GUN, ETYPE.LARGE_GUN]);
function routeRadarVariants(cand, pool, opts = {}) {
  const hasRadar = (sl) => slotIsRadarShip(sl, pool); // (review: the routing count, ex slot included)
  const mainRadar = (sl) => sl.equipIds.some((p) => p != null && isRadar(pool[p])); // (a donor moves a main-slot radar)
  const count0 = cand.slots.filter(hasRadar).length;
  const exOf = (sl) => (sl.exEquipPoolId != null ? pool[sl.exEquipPoolId] : null);
  const recipientSlot = (sl) => {
    const ek = sl.equipIds.lastIndexOf(null);
    if (ek >= 0) return { k: ek, value: 0 };
    const guns = sl.equipIds.filter((p) => p != null && RADAR_MOVE_GUN_T2.has(pool[p].type2)).length;
    let best = null;
    sl.equipIds.forEach((p, k) => {
      const e = p != null ? pool[p] : null;
      if (!e || isRadar(e) || TR.isTpItem(e) || RADAR_MOVE_PROTECT_T2.has(e.type2) || isDamcon(e)
        || (opts.antiSub && EA.isAswItem(e)) || (RADAR_MOVE_GUN_T2.has(e.type2) && guns <= 1)) return;
      const v = EA.genericKindScore(sl.ship, e);
      if (!best || v < best.value) best = { k, value: v };
    });
    return best;
  };
  const out = [];
  const seen = new Set([candidateSignature(cand, pool)]);
  const donors = cand.slots.map((sl, i) => i).filter((i) => (opts.donor == null || i === opts.donor) && mainRadar(cand.slots[i]));
  for (const di of donors) {
    const dsl = cand.slots[di];
    const dk = dsl.equipIds.findIndex((p) => p != null && isRadar(pool[p]));
    const rpid = dsl.equipIds[dk];
    const rows = [];
    cand.slots.forEach((rsl, ri) => {
      const s = rsl.ship;
      if (ri === di || hasRadar(rsl) || isCarrier(s) || s.stype === STYPE.SS || s.stype === STYPE.SSV) return;
      const slot = recipientSlot(rsl);
      if (!slot) return;
      const aux = EA.AUX_FALLBACK_STYPES.has(s.stype);
      const held = rsl.equipIds.map((p, k) => (k !== slot.k && p != null ? pool[p] : null));
      const neutral = aux ? EA.rangeGuard(s, held, exOf(rsl)) : null;
      const fits = (pid) => canEquipInSlot(s, pool[pid], slot.k) && (!neutral || neutral(pool[pid]))
        && EA.slotsFitWith(s, rsl.equipIds, pool[pid], (p) => pool[p], s.slotCount || rsl.equipIds.length);
      let radar = fits(rpid) ? rpid : -1;
      if (radar < 0) {
        const used = getUsedPoolIds(cand);
        let bsc = -1e9;
        for (let pid = 0; pid < pool.length; pid++) {
          if (used.has(pid) || !isRadar(pool[pid]) || !fits(pid)) continue;
          const e = pool[pid];
          const sc = (e.acc || 0) * 10 + (e.los || 0) * 6 + (e.aa || 0) * 3;
          if (sc > bsc) { bsc = sc; radar = pid; }
        }
      }
      if (radar < 0) return;
      rows.push({ ri, aux, slot, radar });
    });
    // order: the non-aux ship giving up least, the aux ship giving up least, then the others by what they give up
    const byCost = (a, b) => a.slot.value - b.slot.value || b.ri - a.ri;
    const na = rows.filter((r) => !r.aux).sort(byCost);
    const ax = rows.filter((r) => r.aux).sort(byCost);
    const ordered = [...na.slice(0, 1), ...ax.slice(0, 1), ...[...na.slice(1), ...ax.slice(1)].sort(byCost)];
    for (const r of ordered) {
      const next = cloneCandidate(cand);
      const nd = next.slots[di];
      const nr = next.slots[r.ri];
      const displaced = nr.equipIds[r.slot.k];
      nr.equipIds[r.slot.k] = r.radar;
      nd.equipIds[dk] = null;
      const used = getUsedPoolIds(next);
      if (displaced != null && !used.has(displaced) && canEquipInSlot(nd.ship, pool[displaced], dk)
        && EA.slotsFitWith(nd.ship, nd.equipIds, pool[displaced], (p) => pool[p], nd.ship.slotCount || nd.equipIds.length)) {
        nd.equipIds[dk] = displaced;
        used.add(displaced);
      } else {
        const pick = (pred, score) => {
          const pid = findBestUnused(pool, used, nd.ship, (e) => !isRadar(e) && !TR.isTpItem(e) && pred(e), score, undefined, nd.equipIds);
          if (pid < 0) return null;
          used.add(pid);
          return pid;
        };
        const arr = EA.fillEmptySlots(nd.ship, nd.equipIds, (p) => pool[p], pick, { antiSub: !!opts.antiSub, exItem: exOf(nd), onlySlots: new Set([dk]), // (only the vacated slot)
          ...(opts.keepDA ? EA.keepDACtx(nd.ship) : {}) }); // (§101-1: a donor with two guns takes no torpedo for her radar)
        arr.forEach((p, k) => { nd.equipIds[k] = p; });
      }
      legalizeCandSlot(nd, pool, { used: getUsedPoolIds(next) });
      legalizeCandSlot(nr, pool, { used: getUsedPoolIds(next), protect: new Set([r.radar]) });
      if (next.slots.filter(hasRadar).length < count0) continue;
      const sig = candidateSignature(next, pool);
      if (seen.has(sig)) continue;
      seen.add(sig);
      out.push({ cand: next, desc: `电探移舰:${dsl.ship.name}→${nr.ship.name}`, donor: di, recipient: r.ri, slot: r.slot.k, donorSlot: dk, displaced });
      if (opts.max != null && out.length >= opts.max) return out;
    }
  }
  return out;
}

// Attempt to upgrade every ship with speed < 15 to Fast+ (15) using SPEED_GROUP_RULES lookup table
function tryUpgradeFleetToFastPlus(cand, pool, exJoint = false, keepGear = true) {
  return tryUpgradeFleetToSpeed(cand, pool, 15, exJoint, keepGear);
}
// Wave 35: in joint ex mode every opened ex slot may take the speed plan's turbine (the engine's planner only uses an empty
// '已开未装' slot, so it sees an opened slot as empty; the item there is released when the plan uses the slot)
const exSpeedView = (ship, exJoint) => (exJoint && EA.exSlotOpened(ship) && ship.rawExSlot !== '已开未装' ? { ...ship, rawExSlot: '已开未装' } : ship);

// Upgrade every ship below targetSpeed (10 = 高速 / 15 = 高速+ / 20 = 最速, Wave 62) via planSpeedUpgradeForShip; all-or-nothing
// (restores cand on failure). The plan's ex item (plan.exTurbPid) is a turbine or, where api_start2 allows it, a boiler.
// geminireview3 §102 (keepGear; constraints.speedKeepGear false / pre84 = the plain order): the speed items go over an empty slot, then
// over speed gear the plan replaces, then from the back over ordinary items, and only then over what the ship is there for (SPEED_KEEP_T2,
// night crew) -- the plain order took 阿武隈改二's midget submarine first, and drums / landing craft the route counts. 3-2 with
// 阿武隈改二 + 5DD at 高速+ (40000 sorties): boss S 88.2% with the midget lost, 93.3% with a gun lost instead (without open ex slots 81.7 / 89.5).
const SPEED_KEEP_T2 = new Set([ETYPE.MIDGET_SUB, ETYPE.DRUM, ETYPE.LANDING_CRAFT, ETYPE.AMP_TANK, ETYPE.DAMCON, ETYPE.REPAIR_FACILITY, ETYPE.COMMAND_FACILITY]);
const speedKeepItem = (e) => !!e && (SPEED_KEEP_T2.has(e.type2) || EA.NOAP_IDS.has(e.id));
function speedSlotOrder(sl, pool, order) {
  const rank = (k) => {
    const e = sl.equipIds[k] != null ? pool[sl.equipIds[k]] : null;
    return !e ? 0 : e.type2 === ETYPE.TURBINE ? 1 : speedKeepItem(e) ? 3 : 2;
  };
  return order.map((k, i) => ({ k, i, r: rank(k) })).sort((a, b) => a.r - b.r || a.i - b.i).map((x) => x.k);
}
// geminireview3 §102-1: the radar ships a routing variant asks for (3-2: injectRoutingRadar put them in the slots the speed gear
// takes; without one, C never goes to E and G turns to the night node H -- S 40.5% instead of 88.2% on that fleet). Radars
// go back onto ships without one, each into the slot that costs least: empty, an item that is no weapon, one of several weapons, the only
// weapon; never over speed gear or the kept items above. Ships by that cost, then from the rear; auxiliary ships last, with a
// range-neutral radar when there is one (injectRoutingRadar); no carriers / submarines. Returns the radar-ship count reached.
// (The destroyers take an SG although it raises their range -- geminireview3 §103-2, measured on 3-2, the one map that counts radar ships,
// 60000 sorties, only the destroyers' four radars exchanged: CL + 5 DD, 6 DD, AO + CL + 4 DD at 高速 / 高速+ / 最速, 26 cases, boss S with
// SG初期型 0.9 ~ 3.8 above 13号改 and -0.1 ~ +1.1 against 22号改四. No heavier ship is there to be overtaken in the shelling order; the
// accuracy decides. Unlike 2-4, restoreRadarShips.)
const ROUTE_RADAR_SHIPS = 4;
const RADAR_COST_WEAPON_T2 = new Set([ETYPE.SMALL_GUN, ETYPE.MEDIUM_GUN, ETYPE.LARGE_GUN, ETYPE.TORPEDO]);
function topUpRouteRadars(cand, pool, target) {
  const used = getUsedPoolIds(cand);
  let cur = cand.slots.filter((sl) => slotIsRadarShip(sl, pool)).length;
  const rows = [];
  cand.slots.forEach((sl, si) => {
    const s = sl.ship;
    if (cur >= target || slotIsRadarShip(sl, pool) || isCarrier(s) || s.stype === STYPE.SS || s.stype === STYPE.SSV) return;
    const itemAt = (k) => (sl.equipIds[k] != null ? pool[sl.equipIds[k]] : null);
    const weapon = (e) => !!e && RADAR_COST_WEAPON_T2.has(e.type2);
    const weapons = sl.equipIds.filter((_, k) => weapon(itemAt(k))).length;
    let best = null;
    for (const k of EA.trailingSlotOrder(s, s.slotCount || sl.equipIds.length)) {
      const e = itemAt(k);
      if (e && (e.type2 === ETYPE.TURBINE || speedKeepItem(e))) continue;
      const cost = !e ? 0 : !weapon(e) ? 1 : weapons > 1 ? 2 : 3;
      if (!best || cost < best.cost) best = { k, cost };
    }
    if (best) rows.push({ si, ...best, aux: EA.AUX_FALLBACK_STYPES.has(s.stype) ? 1 : 0 });
  });
  rows.sort((a, b) => a.aux - b.aux || a.cost - b.cost || b.si - a.si);
  for (const r of rows) {
    if (cur >= target) break;
    const sl = cand.slots[r.si];
    const s = sl.ship;
    const count = s.slotCount || sl.equipIds.length;
    const rest = Array.from({ length: count }, (_, k) => (k === r.k || sl.equipIds[k] == null ? null : sl.equipIds[k]));
    const neutral = r.aux ? EA.rangeGuard(s, rest.map((p) => (p != null ? pool[p] : null)), sl.exEquipPoolId != null ? pool[sl.exEquipPoolId] : null) : null;
    let bestPid = -1, bestSc = -Infinity;
    for (let pid = 0; pid < pool.length; pid++) {
      const e = pool[pid];
      if (used.has(pid) || !isRadar(e) || !canEquipMaster(s, e) || !EA.slotsFitWith(s, rest, e, (p) => pool[p], count)) continue;
      const sc = (e.acc || 0) * 10 + (e.los || 0) * 6 + (e.aa || 0) * 3 - (neutral && !neutral(e) ? 1000 : 0);
      if (sc > bestSc) { bestSc = sc; bestPid = pid; }
    }
    if (bestPid < 0) continue;
    if (sl.equipIds[r.k] != null) used.delete(sl.equipIds[r.k]);
    sl.equipIds = rest;
    sl.equipIds[r.k] = bestPid;
    used.add(bestPid);
    legalizeCandSlot(sl, pool, { used, protect: new Set([bestPid]) });
    if (slotIsRadarShip(sl, pool)) cur++;
  }
  return cur;
}
// Stage 3 Op 6: a copy of cand with every ship at `target` or null. Where the route counts radar ships (opts.checksRadars) the fleet keeps its
// count, up to the four a rule asks for; at 最速 it gets all four (geminireview3 §103-3: 3-2 C goes to E past the maelstrom G only at 最速 with
// four -- with fewer the move just costs a slot per ship; boss S +0.4 ~ +2.3 over the count kept in 24 cases, none lower).
function speedUpgradeCand(cand, pool, target, opts = {}) {
  const keep = opts.keepGear !== false;
  const next = cloneCandidate(cand);
  if (!tryUpgradeFleetToSpeed(next, pool, target, !!opts.exJoint, keep)) return null;
  if (keep && opts.checksRadars) topUpRouteRadars(next, pool, target >= 20 ? ROUTE_RADAR_SHIPS : Math.min(ROUTE_RADAR_SHIPS, cand.slots.filter((sl) => slotIsRadarShip(sl, pool)).length));
  return next;
}
function tryUpgradeFleetToSpeed(cand, pool, targetSpeed = 15, exJoint = false, keepGear = true) {
  const backup = cloneCandidate(cand);
  const used = getUsedPoolIds(cand);
  // Allocate harder/slower ships first so scarce New Boilers go where required
  const order = cand.slots.map((_, idx) => idx).sort((a, b) => (cand.slots[a].ship.baseSpeed || 10) - (cand.slots[b].ship.baseSpeed || 10));
  for (const si of order) {
    const sl = cand.slots[si];
    const curEquips = sl.equipIds.map((id) => (id != null ? pool[id] : null));
    const ex = candExItem(sl, pool, exJoint);
    if (calcEffectiveSpeed(sl.ship, ex ? [...curEquips, ex] : curEquips) >= targetSpeed) continue;
    if (keepGear) { // (geminireview3 §103-3: the speed gear she holds is hers to plan with -- 高速+ to 最速 asked the stock for a second full set)
      sl.equipIds.forEach((pid, k) => { if (pid != null && pool[pid].type2 === ETYPE.TURBINE) { used.delete(pid); sl.equipIds[k] = null; } });
      const xp = sl.exEquipPoolId;
      if (xp != null && pool[xp].type2 === ETYPE.TURBINE && (exJoint ? EA.exSlotOpened(sl.ship) : sl.exEquipAdded && sl.ship.rawExSlot === '已开未装')) { used.delete(xp); sl.exEquipPoolId = null; sl.exEquipAdded = false; }
    }

    const plan = planSpeedUpgradeForShip(exSpeedView(sl.ship, exJoint), targetSpeed, pool, used, canEquipMaster, canEquipExSlotMaster, {
      allowFreeExSlot: true,
      exEquipPoolId: exJoint && EA.exSlotOpened(sl.ship) ? null : sl.exEquipPoolId,
    });
    if (!plan.ok) { Object.assign(cand, backup); return false; }

    if (plan.exTurbPid != null) {
      if (sl.exEquipPoolId != null) used.delete(sl.exEquipPoolId); // (joint mode: the replaced ex item goes back to the pool)
      sl.exEquipPoolId = plan.exTurbPid;
      sl.exEquipAdded = true;
      used.add(plan.exTurbPid);
    }
    const itemsForMain = plan.mainPids;
    if (sl.ship.slotCount < itemsForMain.length) { Object.assign(cand, backup); return false; }

    // Replace trailing slots (or smallest plane slots on carriers)
    let replaceOrder = EA.trailingSlotOrder(sl.ship, sl.ship.slotCount); // (Wave 42 review: BBV / CAV seaplane slot last)
    if (isCarrier(sl.ship)) {
      replaceOrder.sort((a, b) => (sl.ship.slotPlanes[a] || 0) - (sl.ship.slotPlanes[b] || 0));
    }
    if (keepGear) replaceOrder = speedSlotOrder(sl, pool, replaceOrder); // (§102)
    for (let m = 0; m < itemsForMain.length; m++) {
      const idx = replaceOrder[m];
      while (sl.equipIds.length <= idx) sl.equipIds.push(null);
      if (sl.equipIds[idx] != null) used.delete(sl.equipIds[idx]);
      sl.equipIds[idx] = itemsForMain[m];
      used.add(itemsForMain[m]);
    }
    legalizeCandSlot(sl, pool, { used, protect: new Set(itemsForMain) }); // (Wave 51: speed gear into slots the table allows)
    const newEq = sl.equipIds.map((id) => (id != null ? pool[id] : null));
    const newEx = candExItem(sl, pool, exJoint);
    if (calcEffectiveSpeed(sl.ship, newEx ? [...newEq, newEx] : newEq) < targetSpeed) {
      Object.assign(cand, backup);
      return false;
    }
  }
  return true;
}

// --- Stage 1: Equipment-Aware Routing Upper Bounds ---
// Wave 66 (geminireview §44): per-pool data of computeRoutingUpperBounds, built once per pool array (the Stage 1 census calls
// it for every skeleton). losCands = the LoS items (contribution > 0) by contribution desc, pool index asc: the first unused
// item a ship can equip is exactly the item the full pool scan picked (largest contribution, lowest index on ties), so
// maxLoS is unchanged bit for bit.
const routingBoundsPoolCache = new WeakMap();
function routingBoundsPoolData(pool, features) {
  let d = routingBoundsPoolCache.get(pool);
  if (d && d.len === pool.length && d.daiIds === features.daihatsuIds) return d;
  const losCands = [];
  for (let pid = 0; pid < pool.length; pid++) {
    const e = pool[pid];
    if ((e.los || 0) <= 0) continue;
    const w = LOS_WEIGHT[e.type2] || { cl: 0.6, cm: 0 };
    const c = w.cl * ((e.los || 0) + w.cm * Math.sqrt(e.lv || 0));
    if (c > 0) losCands.push({ pid, e, c });
  }
  losCands.sort((a, b) => b.c - a.c || a.pid - b.pid);
  let daiItems = 0;
  const daiKinds = [];
  if (features.daihatsuIds) {
    for (const e of pool) {
      if (!features.daihatsuIds.has(e.id)) continue;
      daiItems++;
      if (!daiKinds.some((k) => k.id === e.id)) daiKinds.push(e);
    }
  }
  d = {
    len: pool.length, daiIds: features.daihatsuIds, losCands,
    drumCount: pool.filter((e) => e.type2 === ETYPE.DRUM).length, radCount: pool.filter(isRadar).length, daiItems, daiKinds,
    hulls: new Map(), // Wave 67: per hull (masterId | stype) equippability, see boundsHull
  };
  routingBoundsPoolCache.set(pool, d);
  return d;
}
// Wave 67: canEquipMaster(ship, item) depends on the ship only through masterId (api_mst_equip_ship override) and stype (stype
// table), so the census caches per hull: los = the losCands it can equip (same order -> the greedy pick below is unchanged),
// drum / radar / dai = the capability tests of the bounds. Computed on first use.
function boundsHull(pd, s) {
  const key = `${s.masterId}|${s.stype}`;
  let h = pd.hulls.get(key);
  if (!h) {
    h = { los: null, drum: undefined, radar: undefined, dai: undefined };
    pd.hulls.set(key, h);
  }
  return h;
}

function computeRoutingUpperBounds(ships, pool, mapDef, hqLevel, features) {
  const pd = routingBoundsPoolData(pool, features);
  let maxLoS = 999;
  if (features.checksLoS && mapDef.losCn > 0) {
    const used = new Set();
    let shipTerm = 0;
    let equipTerm = 0;
    for (const s of ships) {
      shipTerm += Math.sqrt(Math.max(0, s.baseLos || 0));
      const h = boundsHull(pd, s);
      if (!h.los) h.los = pd.losCands.filter((x) => canEquipMaster(s, x.e));
      for (let k = 0; k < (s.slotCount || 2); k++) {
        for (const x of h.los) {
          if (used.has(x.pid)) continue;
          used.add(x.pid);
          equipTerm += x.c;
          break;
        }
      }
    }
    maxLoS = shipTerm + mapDef.losCn * equipTerm - Math.ceil(0.4 * hqLevel) + 2 * (6 - ships.length);
  }

  let maxDrumShips = 0;
  if (features.checksDrums) {
    const drumCount = pd.drumCount;
    const capShips = ships.filter((s) => {
      const h = boundsHull(pd, s);
      if (h.drum === undefined) h.drum = canEquipMaster(s, { id: 75, type2: ETYPE.DRUM });
      return h.drum;
    }).length;
    maxDrumShips = Math.min(drumCount, capShips);
  }

  // Phase D (E4): ships that can carry a whitelisted landing craft present in the warehouse (upper bound, like drums)
  let maxDaihatsuShips = 0;
  if (features.checksDaihatsu) {
    const kinds = pd.daiKinds;
    const capShips = ships.filter((s) => {
      const h = boundsHull(pd, s);
      if (h.dai === undefined) h.dai = kinds.some((e) => canEquipMaster(s, e));
      return h.dai;
    }).length;
    maxDaihatsuShips = Math.min(pd.daiItems, capShips);
  }

  let maxRadarShips = 0;
  if (features.checksRadars) {
    const radCount = pd.radCount;
    const capShips = ships.filter((s) => {
      const h = boundsHull(pd, s);
      if (h.radar === undefined) h.radar = canEquipMaster(s, { id: 27, type2: ETYPE.SMALL_RADAR }) || canEquipMaster(s, { id: 30, type2: ETYPE.LARGE_RADAR });
      return h.radar;
    }).length;
    maxRadarShips = Math.min(radCount, capShips);
  }

  const canFleetReach = (target) => {
    const usedSpd = new Set();
    const sortedShips = ships.slice().sort((a, b) => (a.baseSpeed || 10) - (b.baseSpeed || 10));
    for (const s of sortedShips) {
      if ((s.baseSpeed || 10) >= target) continue;
      const plan = planSpeedUpgradeForShip(exSpeedView(s, features.exJoint), target, pool, usedSpd, canEquipMaster, canEquipExSlotMaster, {
        allowFreeExSlot: true,
        exEquipPoolId: null,
      });
      if (!plan.ok) return false;
      if (plan.exTurbPid != null) usedSpd.add(plan.exTurbPid);
      for (const pid of plan.mainPids) usedSpd.add(pid);
    }
    return true;
  };
  const canFastPlus = features.checksFastPlus ? canFleetReach(15) : false;
  // 全队高速 (10) variant: only meaningful when a slow ship (< 10) is present on a speed-checking map (P3)
  const hasSlow = ships.some((s) => (s.baseSpeed || 10) < 10);
  const canFast = (features.checksSpeed && hasSlow) ? canFleetReach(10) : false;
  // Wave 62 (audit62 O4): 最速 (20) upper bound on maps whose routes read c.fastest (key present only there, like maxDaihatsuShips)
  const canFastest = features.checksFastest ? canFleetReach(20) : false;

  return {
    maxLoS, maxDrumShips, maxRadarShips, canFastPlus, canFast,
    ...(features.checksFastest ? { canFastest } : {}), ...(features.checksDaihatsu ? { maxDaihatsuShips } : {}),
  };
}

// Run N pure route() walks with optional upper-bound proxy equips (Wave 67: moved to routeCensus.js, shared with the workers)
const { evalPureRouting } = RC;

// --- Objective scoring & Paired Acceptance ---
function objectiveScalar(res, objective, constraints) {
  return OBJ.objectiveScalar(res, objective, constraints);
}

// Exact 1-DoF paired multivariate Delta-method test for costPerBossS reduction:
//   H0: R_b = R_c  vs  H1: R_b > R_c,  where R = E[C] / E[S].
// Influence function: psi_i = (C_{b,i} - R_b * S_{b,i}) / muSb - (C_{c,i} - R_c * S_{c,i}) / muSc (exact mean 0).
// Properly scales baseline variance by 1/muSb instead of 1/muSc so Type I error stays nominal even when S_b != S_c (Audit #5 P3).
function pairedLinearizedCostPerS(baseCostArr, baseSArr, challCostArr, challSArr, _cBase) {
  const n = Math.min(baseCostArr.length, baseSArr.length, challCostArr.length, challSArr.length);
  if (n <= 1) return { meanSurplus: 0, diffRatio: 0, z: 0, se: 0 };
  let sumCb = 0, sumSb = 0, sumCc = 0, sumSc = 0;
  for (let i = 0; i < n; i++) {
    sumCb += baseCostArr[i];
    sumSb += baseSArr[i];
    sumCc += challCostArr[i];
    sumSc += challSArr[i];
  }
  const muCb = sumCb / n;
  const muSb = sumSb / n;
  const muCc = sumCc / n;
  const muSc = sumSc / n;
  if (muSb <= 0 || muSc <= 0) return { meanSurplus: 0, diffRatio: 0, z: 0, se: 0 };

  const rBase = muCb / muSb;
  const rChall = muCc / muSc;
  const diffRatio = rBase - rChall; // positive <=> challenger has lower costPerS
  let sq = 0;
  for (let i = 0; i < n; i++) {
    const psi = (baseCostArr[i] - rBase * baseSArr[i]) / muSb
      - (challCostArr[i] - rChall * challSArr[i]) / muSc;
    sq += psi * psi;
  }
  const se = Math.sqrt(sq / (n - 1)) / Math.sqrt(n);
  const z = se > 1e-12 ? diffRatio / se : (diffRatio > 0 ? 10 : diffRatio < 0 ? -10 : 0);
  return { meanSurplus: diffRatio * muSc, diffRatio, z, se, rBase, rChall };
}
// Wave 31 (C2b): the same 1-DoF delta-method test for any cost ratio E[C] / E[N] (N = boss S 0/1, target-node wins or target
// kills per sortie): psi_i only needs E[N] > 0, not N in {0, 1}, so the function is used unchanged for the count ratios.
const pairedLinearizedCostRatio = pairedLinearizedCostPerS;
// Wave 31 (review P3-7): z of a paired comparison for the cost-count outputs, null when the paired differences have zero
// variance (e.g. a template baseline with 0 target units on every sortie: pairedCompare would report z = +-99)
const zOrNull = (c) => (c && c.se > 1e-12 ? Number(c.z.toFixed(2)) : null);
// linearized ratio test: identical samples (diffRatio 0, se 0) -> 0; zero variance with a difference -> null
const zLinOrNull = (lin) => (lin.se > 1e-12 ? Number(lin.z.toFixed(2)) : (lin.diffRatio === 0 ? 0 : null));

// Wave 27 (Phase B): continuous race score for the costPerS objective (Stage 3 race passes A and B).
// Returns { regime, d, z } (d > 0 = challenger better) or null (challenger violates minS: eliminated). The regime is decided by
// the BASE sample only, so every challenger of one batch is scored on the same scale:
// - base infeasible (S < minS) or fewer than RACE_COST_MIN_HITS boss S hits: climb S first (both S = 0: climb bossA), like the
//   infeasible branch of classifyPairedImprovement;
// - otherwise d = relative cost-per-S reduction (rBase - rChall) / rBase with the paired 1-DoF linearized z.
const RACE_COST_MIN_HITS = 15; // same as the bossS >= 15 requirement of costPerBossSCI95
// Confirmation threshold (pass C) of the costPerS race. scripts/calibrate_race_costpers.js (bootstrap, 2000 passes per cell):
// zC = 2.0 kept null moves at <= 2.8% per pass but accepted all-harmful +2% cost moves in up to 0.45% of passes at low S
// (S 12~26%, criterion <= 0.1%), so per design_B §3.4 step 4 the costPerS race confirms at z >= 2.33.
const RACE_COST_ZC = 2.33;
// Wave 31 (C2b): confirmation threshold of the cost-count race (costPerNodeS / costPerKill with an explicit --stage3 race|both).
// scripts/calibrate_costcount.js (same bootstrap race pass as calibrate_race_costpers.js, 11 target-count populations with
// means 0.06~6.7 per sortie + 6 costPerS reference populations, 2000 passes per cell): at zC 2.33 the worst harmful cell
// (+2% cost or -2% target units, regular grid) was 0.25% per pass (costPerS reference on the same harness 0.35%), stress cells
// (boundary within ~1 SE / population below the default minRate) up to 0.7%; zC 2.6: harmful <= 0.10% (stress <= 0.30%),
// null <= 0.60% per pass, power unchanged (one -5% cost move among 119 nulls: 74% / 70% / 10.5% per pass on 1-4 / 1-5 / 2-2
// vs 74% / 70% / 11.8% at 2.33), so the count race confirms at z >= 2.6.
const RACE_COSTCOUNT_ZC = 2.6;
// Wave 54: extra Stage 1 short-sim slots for skeletons below the reach cutoff that out-power every viable skeleton
const SHORTSIM_RESCUE_MAX = 6;
// Wave 73 (geminireview2 §46 P1): extra Stage 1 short-sim slots for viable skeletons ranked by reach x static power
const SHORTSIM_REACH_POWER_MAX = 8;
// Wave 74 (geminireview2 §46 P3): hull probe. Every skeleton fields the first hulls of its buckets (shipScore order: a
// hand-weighted sum of slots, HP, armour, firepower, ... never calibrated by simulation, one formula for every map), and a
// Stage 3 swap tries only the next 2. 2-4 [298]: 曙改 (HP 30, armour 20 of 49) outscored 胧 / 潮 (HP 15) by 77 points whatever
// her armour, while the simulator puts her ~2pp behind them at armour <= 10 (each armour point ~0.4pp there). After the Stage 1
// short sim, for each bucket in the kept skeletons, every hull of the bucket (up to maxHulls, shipScore order) is put in each of
// the bucket's positions of up to `probes` best kept skeletons, the fleet auto-equipped exactly as in Stage 1, one CRN seed per
// position: screening `rounds` (trials, survivors; mean score difference to the other hulls at the same positions), then per
// position the survivors against the hull the skeleton fields there (`confirmTrials`, per-trial metric OBJ.metricKeyOf, paired
// z). A survivor with z >= zPromote over it makes a variant skeleton (that one position changed) that joins the Stage 1
// survivors (at most maxVariants, strongest first), so Stage 2 weighs it against the original under its full profiles. Nothing
// is replaced: the bucket order, the original survivors and Stage 3 stay as they were, and a run without such evidence is the
// Wave 73 run. (A first version reordered the buckets by the probe and restarted the run: the Stage 1 auto-equip context misjudged
// hulls whose strength needs the later stages -- 7-3-2 put 吹雪改 before Johnston改, -3.85pp --, and every restart moved the search
// path; live 42 maps -0.01pp with 15 significant losses.) Objectives whose per-trial metric is the objective (bossS / bossA /
// bossFlagKill / nodeS / kills / tp); not the cost ratios or reach runs.
// Opt-in only (constraints.hullProbe: true): this additive form, on the frozen 3 x 42-map benchmark against Wave 73 (paired,
// 50000 trials), changed 12 / 11 / 1 maps for a mean of +0.05 / +0.08 / -0.01pp (live / minLv 1 / fixture; 4 / 3 / 0
// significantly better -- 7-5-3 +4.86 -- and 5 / 3 / 0 worse, down to -1.74) at +16~29% sorties: the hulls it finds are better
// under the Stage 1 auto-equip, but what reaches the TOP is decided by the later stages, and a changed Stage 2 field moves the
// search path (about 1pp either way per changed map, Wave 70).
const HULL_PROBE = { probes: 3, maxHulls: 64, rounds: [{ trials: 300, keep: 8 }, { trials: 1200, keep: 3 }], confirmTrials: 4000, zPromote: 2.0, maxVariants: 12 };
const HULL_PROBE_OBJECTIVES = new Set(['bossS', 'bossA', 'bossFlagKill', 'nodeS', 'kills', 'tp']);
// Wave 75: union search with a precise final selection. Every change of the search path moves a map's result by about 1pp either
// way (Wave 70 / 73 / 74), so a change that only alters the path averages out; and the final choice among plans 1~2pp apart rests
// on ~3000 trials. The union keeps the default search exactly as it is -- its #1 is the incumbent -- and adds:
//  - branches: independent full searches (other seeds, with the hull probe: measured hull variants, Wave 74) whose TOP plans
//    challenge the incumbent together with its own #2..#6;
//  - a precise duel: every challenger and the incumbent on one fresh CRN sample (`screenTrials`), the `confirmKeep` best (paired
//    z > 0) on a second fresh sample (`confirmTrials`); the best one replaces the incumbent only with a paired z >= `zAccept`;
//  - a final hull polish of the winner: every same-bucket hull at every position (re-equipped, and keeping the outgoing ship's
//    items where they fit), successive halving on fresh samples, the same z >= zAccept gate; repeated while it improves.
// A plan is replaced only on strong evidence from samples independent of the ones that picked it, so on any map the result is
// the default search's #1 or a plan significantly better than it. Default runs only (off with an explicit maxMovesPerElite, as
// the Stage 4 polish; constraints.union true / false forces it), objectives whose per-trial metric is the objective
// (HULL_PROBE_OBJECTIVES), not reach runs; land-based air runs since geminireview3 §100 (constraints.unionLbas). The default safety
// cap grows with the branch count.
const ZERO_S_RANK_PCT = 0.5; // Wave 79: below this boss S (%) on every Pass A plan, Stage 4 ranks bossS runs by boss A
const MIXED_SUB_POOL_SCORE = 'hybrid'; // Wave 79 (geminireview2 §57): pool order of a boss-sub, non-pure anti-sub map ('asw' | 'hybrid')
const TOP_MAX = 6; // TOP entries shown (Stage 4 selectTop; the union promotion keeps the cap, geminireview2 §50)
const POLISH_SCALE = 4; // (Block 9 B: default constraints.polishScale, see polishScaleK)
const UNION = {
  branches: [{ name: 'b1', seedXor: 0x13579bdf }], // (one branch: the user accepts at most 2~3x the time of a default run)
  perBranch: 3, screenTrials: 4000, confirmKeep: 4, confirmTrials: 30000, zAccept: 2.5, mixedPoolFlip: true, mixedFlipSameSeed: false,
  polish: { rounds: [{ trials: 600, keep: 12 }, { trials: 4000, keep: 3 }], maxHulls: 64, maxPasses: 3, releasedPasses: 2, idlePerSlot: 2, // (Wave 79 §60: released / idle items)
    nbCap: 200, nbRounds: [{ trials: 600, keep: 40 }, { trials: 2400, keep: 12 }, { trials: 9600, keep: 4 }], secMargin: 0.005, zMerge: 1.0, zKeep: 1.0,
    gunKeep: [4, 2, 1], // (Wave 98: the night cut-in candidates' own places in the halving rounds)
    sideConfirmZ: 1.0 }, // (§92: a candidate of a newer side group reaches the confirmation sample only with z >= this in its last halving round)
  ngSalt: 0x6e67a11c, // (Wave 99: the polish / confirmation sample of the plan a night cut-in start's winner is checked against)
  second: { margin: 0.03, reach: 0.01, salt: 0x5a17c0de, // (Wave 84: the runner-up roster's polish)
    auxSpan: 0.03, auxRounds: [{ trials: 600, keep: 12 }, { trials: 2400, keep: 1 }] }, // (Wave 86, unionSecondAux: a runner-up up to auxSpan past the margin, with its night auxiliary)
  // (Wave 84: the polish of the winner and of the runner-up together starts no new pass beyond polishBudget x the Stage 3 race
  // budget in sorties -- 3.0M at the default budget; a pass is about 0.45M. live 7-4 took seven passes, 5.0M, uncapped)
  polishBudget: 2.5, // (Wave 84: the winner's whole Stage 3 neighbourhood)
};
// Wave 111b (§94 root-cause study, proposal 1; constraints.polishPlateauJoint): the plateau joint of a union polish pass that accepted
// nothing. The gate takes a single step at z >= zAccept on 30000 paired trials -- some 0.8pp boss S on a 40% plan -- and joins
// steps only with z >= zMerge on the 9600-trial round, so a plan with several +0.1~0.5pp steps left stops where it stands, and
// which side of such a plateau a run ends on depends on whether a large step happened to carry the small ones. live 5-4 (Wave 111):
// the last pass held the searchlight on Johnston 改 and two order swaps at z 0.18~0.48 (9600 trials); joined they are +0.76pp
// (z 2.85, 50000 paired trials), the reference run's end point +0.68. So when a neighbourhood pass accepts nothing, every
// candidate of its last halving round with z > 0 -- the main list's and the side groups' -- that does not touch another's slots /
// formations / positions is joined (two parts at least, not the pass's own joint step again), and the joint is confirmed on a
// fresh sample: `trials`, extended to `extTrials` (the same seed: the first trials are the same) when zExtend <= z < zAccept;
// it is taken at d > 0, z >= zAccept (--s-guard as everywhere), and the polish goes on with one more neighbourhood pass. At most
// maxPerPolish per polished plan.
const PLATEAU_JOINT = Object.freeze({ trials: 30000, extTrials: 90000, zExtend: 0.5, maxPerPolish: 2, salt: 0x2f6b3a91,
  // (constraints.plateauThirdLook: a third look at thirdTrials, the same seed, when zThird <= z < zAccept after extTrials -- live 5-4
  //  (Wave 111b): the predicted joint measured +0.36pp, z 1.81 on 90000 paired trials, +0.76 / z 2.85 on another 50000)
  thirdTrials: 180000, zThird: 1.5 });
// Wave 111b (constraints.polishPassExtend): a polish -- the winner's or the runner-up's -- whose last neighbourhood pass accepted a step
// goes on with one more such pass, until a pass accepts nothing, up to maxHullPasses neighbourhood passes in all (inside the polish
// budget and the time guard, as every pass). Wave 111 / 111b: of the polishes measured on live 5-6-2 / 5-3 / 7-5-2 / 5-1, big
// 7-3-1 and fixture 7-5-2, eight (four winners, four runner-ups) accepted all three passes and stopped at the cap with steps still being found -- a lineage that
// starts further from its optimum (the reference run's 5-4 one) was cut short where the other was not.
const PASS_EXTEND = Object.freeze({ maxHullPasses: 6 });
// geminireview3 §96-2: rotations of the Pass A leader when it is not the Stage 3 #1 (the flagship sweep's count, ~5 x 1800 trials)
const FLAG_SWEEP_LEADER = Object.freeze({ max: 5 });
// Wave 114 (stability study, Track 2; constraints.passANearTie / constraints.polishCutBand): two cuts that were decided on a sample
// too small for the gaps they separate get a second, larger look -- on the same seed, so with segment evaluation (Wave 113) only
// the added trials are simulated.
//  - PASS_A_TIE: Stage 4's Pass A ranks its plans on effRankTrials (1800 at most). The plans not significantly behind the leader
//    (paired z > -zBand on the ranking metric, `max` at most) and the leader are measured again on mult x the sample and
//    re-ranked among themselves, inside the positions they held (the flagship-sweep rule -- a rotation needs z >= 1.0 over its
//    source -- is applied again, on the larger sample where both have it). big 5-6-1: 1 / 4 / 3 / 3 near-ties over four seeds, the lead changed on two.
//  - CUT_BAND: at each halving cut of the union polish but the last (main list and side groups), the candidates with
//    |z - cut z| < d (`max` at most) are measured again with the plan on mult x the round's sample before the cut. A real +1.7pp
//    step of a 52% boss S plan has z ~0.85 on 600 trials: the first cut kept it about half the time.
// Measured as a pair on live 7-5-2 / 5-1 / 5-3 and big 5-6-1 x 4 seeds (paired with the same seeds, boss S on 50000 common trials):
// +0.24 / +0.03 / -0.01 / +0.53pp, mean +0.20; simulated sorties x1.01 / 0.96 / 0.99 / 1.02. PASS_A_TIE alone: +0.03 / +0.03 on
// 7-5-2 / 5-6-1 (single seeds -1.29 .. +1.41). Neither narrows the seed spread (that is on the Stage 2 / 3 side).
const PASS_A_TIE = Object.freeze({ zBand: 1.0, mult: 4, max: 4 });
const CUT_BAND = Object.freeze({ d: 0.75, mult: 2, max: 24 });
// Wave 115 (constraints.polishSwapKit: false = none; side group 'swapKit', swapKitGen in optimizeGlobalForMapImpl): the hulls a
// swap-in candidate is built for -- per position the first sameBucket free hulls of the ship's own bucket, of every other bucket
// of its role class the first perBucket by ship score and the first perNight by night value; maxPairs pairs; flag: also as
// flagship; torpType: also with the best free torpedo type by total stats. Role classes: escorts / heavy cruisers / battleships /
// carriers / submarines, any other ship type on its own.
const SWAP_KIT = Object.freeze({ sameBucket: 2, perBucket: 0, perNight: 1, maxPairs: 64, flag: true, torpType: true });
const SWAP_CLASS = Object.freeze({ 1: 'esc', 2: 'esc', 3: 'esc', 4: 'esc', 21: 'esc', 5: 'ca', 6: 'ca', 8: 'bb', 9: 'bb', 10: 'bb', 12: 'bb', 7: 'cv', 11: 'cv', 18: 'cv', 13: 'ss', 14: 'ss' });
const swapClass = (st) => SWAP_CLASS[st] || `t${st}`;
// night value of a surface hull: (firepower + torpedo) x the engine's night cut-in base term (luck, level -- combat.js ciBase)
const swapNightValue = (h) => { const L = h.luck || 0, lv = h.lv || 1; const ci = L < 50 ? 15 + L + Math.floor(0.75 * Math.sqrt(lv)) : 65 + Math.floor(Math.sqrt(L - 50)) + Math.floor(0.8 * Math.sqrt(lv)); return ((h.baseFp || 0) + (h.baseTorp || 0)) * ci; };
// Wave 111b (proposal 3; constraints.polishCrossover): the crossover check after the runner-up roster's polish (seed salt)
const CROSS_SALT = 0x6c8e9cf5;

// ---- §92 (geminireview3 §92): the side groups of the final polish (POLISH_SIDE_GROUPS) ----
// A side group is a kind of polish candidate that, as ordinary candidates, would take places in the halving rounds from the
// others on every map (the Wave 98 night cut-in loadouts were the first). In the union final polish (runPolish) each group's
// candidates pass the checks of the other extra candidates (addExtra: extraGate -- legal slots, no item twice, the equipment
// rules, the run's constraints incl. --lock-order -- and the extraKey dedupe against the neighbourhood, the night auxiliaries,
// the ship redos and the groups listed before it), then go through the pass's halving rounds on the same samples with places
// of their own (keep[r], the last value repeating; z > 0 in every round). Their sorties are counted apart, outside polishCap
// ('guns': polishGunSpent / stats.union.gunSorties as in Wave 98; the others: polishSideSpent / stats.union.sideSorties
// { key: n }). A finalist of a group with no `zFloor: false` reaches the 30000-trial confirmation only with a last-round
// z >= UNION.polish.sideConfirmZ. One joins the confirmed steps only when it passes the gate itself (d > 0, z >= UNION.zAccept),
// listed after the main group's (stable sort; the groups in registry order) -- never the joint step; a passing step can join
// the "combined" step through moveDiff like any other. A pass in which no group has a candidate runs exactly as before.
// In the Stage 4 polish of a run where the union is wanted and cannot follow (land-based air runs, reach runs: the Wave 98 rule,
// not union: false / maxMovesPerElite runs; constraints._polishSideS4: true = whatever follows, for tests) every group without
// `ownStage4` offers its moves to the race through ropt.extraMoves2 (after the night cut-in ones of ropt.extraMoves): there they
// compete like the neighbourhood's moves (screen, re-test, confirmation; op 'equip').
// Entry: { key: the field name in polishLog / stats.union.sideSorties (trace: key, key + 'Rounds', key + 'Confirm'),
//   label, keep: places per halving round, on(constraints, ctx) -> bool (pure: no RNG, no state change),
//   gen(cand, ctx) -> [{ cand, desc, si, k, pid, ... }] as nightGunMoves returns them (cand: a new candidate, never the given
//   one changed; desc: the move's text -- the polish sets cand.moves; si / k / pid free-form), zFloor: false = no sideConfirmZ
//   floor (guns), ownStage4: true = not in the Stage 4 extraMoves2 list (guns: its own extraMoves line) }.
// ctx (polishSideCtx in optimizeGlobalForMapImpl; one per union pass / Stage 4 race pass; read-only for the groups):
//   stage: 'union' | 'stage4'; pool (pool[pid] = item, ._poolId = pid); features (analyzeMapFeatures + the run's fields: exJoint,
//   isPureASWMap, hasInstallation, bossHasSubs, legacySubLoss, ...); mapDef; ENEMIES; hqLevel; gaugePhase; gaugeLeft;
//   constraints (the run's, pre84 merged); objective; lockOrder (--lock-order); isFixedRoster; lockedIds (Set of the rosterIds
//   that must stay); usable (the run's usable ships, after minLv / exclusions); equipRules; rulesGate ((c) => bool, or null);
//   exJoint (!!features.exJoint: the run's ex-slot mode, as candExItem / exSlotMoveList take it); curEval (the evaluation of
//   cand -- union: evaluate(winner, RACE.nA, .., collect) of the pass; Stage 4: the race pass's curA; .rates / .trialMetrics;
//   null when unknown); memo (one object per run, shared by both polishes: cache run-level facts there, e.g. pool scans);
//   trace (constraints._trace or null); helpers: fleetOk(ships) (task rules, locked / fixed ships, map fleet limits -- the
//   union's addExtra checks these and --lock-order itself, the Stage 4 race does not: a gen that changes hulls or the order
//   checks them there), exCtx(cand) (exCtxOfCand), seaCtx(cand) (seaCtxOfCand), reequip(cand, slotIndex)
//   (equipSingleShipFromPool on that slot, in place), subViews(fn) (Wave 91: fn(false), then fn(true) with the boss-battle
//   seaplane charge where the views differ -- union only, Stage 4: fn(false); give fn a parameter, ctx.subViews((v) => ...):
//   verify_wave91 counts the subViews calls with a no-parameter arrow and expects 3).
// Each §92 agent fills only its own block below (stub body, and `on` / `keep` of its own entry if needed).

const POLISH_SIDE_GUNS = { // (Wave 98: the night cut-in loadouts of the battleships / heavy cruisers -- nightGunMoves)
  key: 'guns', label: '夜战主炮CI', keep: UNION.polish.gunKeep, zFloor: false, ownStage4: true, traceRounds: 'gunRounds', traceConfirm: 'gunConfirm',
  on: (constraints, ctx) => constraints.polishNightGuns !== false && !ctx.features.isPureASWMap,
  gen: (cand, ctx) => nightGunMoves(cand, ctx.pool, { exJoint: ctx.exJoint }),
};

// -- §92 A2: side group 'touch' (constraints.polishTouch: false = none) --
const POLISH_SIDE_TOUCH = {
  key: 'touch', label: '特殊攻击', keep: [3, 2, 1],
  on: (constraints, ctx) => constraints.polishTouch !== false && !ctx.features.isPureASWMap,
  gen: (cand, ctx) => polishTouchMoves(cand, ctx),
};
function polishTouchMoves(cand, ctx) { // §92 A2 (geminireview3 §92-2 / §92-4)
  // The touch group of the final polish: (i) touch units (touchUnitMoves: a free battleship -- or two -- that brings a touch, in
  // the touch order with its formation, re-equipped, and with the touch gear), not with a fixed roster / --lock-order;
  // (ii) re-lead (touchReleadMoves: the active touch led by another of its shooters -- 比叡丙 -> 金剛丙 with the radar), not under
  // --lock-order; (iii) the touch refit of each shooter (touchRefitCand on the current loadout, and after a re-equip). Dormant: a
  // fleet without a touch flagship on a port without one gives nothing (no RNG, no state).
  const { pool, features } = ctx;
  if (features.isPureASWMap) return [];
  const memo = ctx.memo || {};
  if (memo.touchPoolHas === undefined) memo.touchPoolHas = (ctx.usable || []).some(SA.isTouchFlagship);
  const fleetHas = cand.slots.some((sl) => SA.isTouchFlagship(sl.ship));
  if (!fleetHas && !memo.touchPoolHas) return [];
  const exJoint = !!ctx.exJoint;
  const tctx = touchCtxOf(ctx);
  const out = [];
  const keyOf = (c) => `${c.slots.map((sl) => `${sl.ship.rosterId}:${sl.equipIds.join(',')}:${sl.exEquipPoolId ?? ''}`).join('|')}@${c.defaultFormation}${JSON.stringify(c.nodeFormations)}`;
  const seen = new Set([keyOf(cand)]); // (a move that gives the plan back is none)
  const push = (c, desc, tag) => {
    const k = keyOf(c);
    if (seen.has(k)) return;
    seen.add(k);
    out.push({ cand: c, desc: `终选${desc}`, si: `tu${tag}`, k: out.length, pid: -1 });
  };
  if (!ctx.isFixedRoster && !ctx.lockOrder) for (const mv of touchUnitMoves(cand, tctx)) push(mv.cand, mv.desc, 'u');
  const t = fleetHas ? activeTouchOf(cand, pool, features) : null;
  if (!t) return out;
  if (!ctx.lockOrder) for (const mv of touchReleadMoves(cand, t, tctx)) push(mv.cand, mv.desc, 'l');
  for (const p of t.participants) {
    const c = cloneCandidate(cand);
    if (touchRefitCand(c, p, pool, t.kind, exJoint, ctx.exCtx(c)) > 0) push(c, `特攻配装:${cand.slots[p].ship.name}(${t.label})`, 'r');
    // (§95-1, tctx.refitTake: the refit that takes a teammate's radar, beside the free one -- only when it does take one)
    const ct = tctx.refitTake ? touchRefitTakeVariant(cand, p, t, tctx) : null;
    if (ct) push(ct, `特攻配装(换取):${cand.slots[p].ship.name}(${t.label})`, 'r');
    const c2 = cloneCandidate(cand);
    ctx.reequip(c2, p);
    const c3 = tctx.refitTake ? cloneCandidate(c2) : null;
    touchRefitCand(c2, p, pool, t.kind, exJoint, ctx.exCtx(c2));
    push(c2, `特攻配装(重配):${cand.slots[p].ship.name}(${t.label})`, 'r');
    const ct3 = c3 ? touchRefitTakeVariant(c3, p, t, tctx) : null;
    if (ct3) push(ct3, `特攻配装(重配+换取):${cand.slots[p].ship.name}(${t.label})`, 'r');
  }
  return out;
}
// §95-1: a clone of c with shooter p's touch refit that takes a teammate's radar (touchRefitCand opts.take); null when it takes none
function touchRefitTakeVariant(c, p, t, tctx) {
  const g = cloneCandidate(c);
  const st = { takes: 0 };
  touchRefitCand(g, p, tctx.pool, t.kind, tctx.exJoint, tctx.exCtx ? tctx.exCtx(g) : {}, { take: true, stats: st });
  return st.takes ? g : null;
}

// ---- §92 A2 (geminireview3 §92-2 / §92-4): touch units and touch gear ----
// The context the touch-unit / re-lead moves read (one shape for the polish side group, Stage 3 and Stage 1): pool, features,
// mapDef, ENEMIES, usable (the run's usable ships), lockedIds, flagshipTypes, flagPred (null in the polish: fleetOk checks the
// flagship), fleetOk(ships), reequip(cand, j) (in place), exJoint, exCtx(cand), curEval, tv2, checksSpeed, kongouByShip (§95-2,
// constraints.touchKongouByShip), refitTake (§95-1, constraints.touchRefitTake: the refit may take a teammate's touch gear).
function touchCtxOf(ctx) {
  const c = ctx.constraints || {};
  return {
    pool: ctx.pool, features: ctx.features, mapDef: ctx.mapDef, ENEMIES: ctx.ENEMIES, usable: ctx.usable || [], lockedIds: ctx.lockedIds || new Set(),
    flagshipTypes: (c.flagshipTypes || []).map(Number), flagPred: null, fleetOk: ctx.fleetOk, reequip: ctx.reequip, exJoint: !!ctx.exJoint,
    exCtx: ctx.exCtx, curEval: ctx.curEval || null, tv2: c.touchPlanV2 !== false, checksSpeed: !!(ctx.features && ctx.features.checksSpeed),
    kongouByShip: c.touchKongouByShip !== false, refitTake: c.touchRefitTake !== false,
  };
}

// The touch a candidate plans and fires (null = none): describeTouchPlan on its ships with the planned gear; active = the boss
// formation allows it, or the default formation, or an en-route node's (Kongou-class: 単縦 / 梯形 at the boss or by default).
// { kind, label, formations, participants (positions, staticTouchSetups), ships (with gear), plan }.
function activeTouchOf(cand, pool, features) {
  const ships = candShipsWithGear(cand, pool, features.exJoint);
  const plan = describeTouchPlan(ships, { defaultFormation: cand.defaultFormation, nodeFormations: cand.nodeFormations, bossNode: features.bossNode || null });
  if (!plan || !(plan.bossOk === true || plan.defaultOk || (plan.activeNodes || []).length)) return null;
  const st = SA.staticTouchSetups(ships).find((x) => x.kind === plan.kind);
  if (!st) return null;
  return { kind: plan.kind, label: plan.label, formations: plan.formations, participants: st.participants, ships, plan };
}

// §92-2: rosters that bring a touch unit into the ships `skShips` (a Stage 1 skeleton, a plan's ships): free battleship-family
// hulls (partners are battleships in every touch of the engine: specialAttacks.js KONGOU_PARTNERS / YAMATO2 partners / pairs,
// 長門 / Colorado "any BB") replace battleship slots -- one (a touch flagship, or a partner for a flagship already aboard), or
// two (a flagship + a partner: 金剛丙 + 比叡丙, 長門 + 陸奥, Warspite + Valiant ...) -- and the engine's matchers decide
// (findTouchArrangements on the bare ships). Kept: a roster whose best arrangement with every new hull among its shooters is
// another kind than the ships' own touch, or worth more. Legal: locked ships stay, the speed class does not drop (speed-checking
// maps), opts.fleetOk(ships in the touch order). Per (kind, flagship) the best by value, then static power; at most perParent.
// §95-2 (geminireview3, opts.kongouByShip; constraints.touchKongouByShip): the arrangements keep one Kongou-class entry per
// flagship (findTouchArrangements) and a roster's Kongou-class arrangements all compete for their (kind, flagship) entry -- 金剛丙
// and 榛名乙 leading the same two ships; before, the roster's first arrangement using the new hulls was the only one (false).
// opts: { flagshipTypes, flagPred, lockedIds (Set of rosterIds), checksSpeed, fleetOk, power(ships), perParent = 3, onlySlot,
// kongouByShip }. Returns [{ ships (touch order), add, drop, kind, label, formations, value, arr }].
function touchUnitRosters(skShips, free, opts = {}) {
  const perParent = opts.perParent || 3;
  const kongouAll = opts.kongouByShip !== false;
  const locked = opts.lockedIds || new Set();
  const bbSlots = skShips.map((_, i) => i).filter((i) => isBB(skShips[i]) && !locked.has(skShips[i].rosterId) && (opts.onlySlot == null || i === opts.onlySlot));
  if (!bbSlots.length) return [];
  const inSk = new Set(skShips.map((s) => shipIdentityKey(s)));
  const seenK = new Set();
  const cands = [];
  for (const h of free) {
    const k = shipIdentityKey(h);
    if (!isBB(h) || inSk.has(k) || seenK.has(k)) continue;
    seenK.add(k);
    cands.push(h);
  }
  if (!cands.length || (!cands.some(SA.isTouchFlagship) && !skShips.some(SA.isTouchFlagship))) return [];
  const aOpts = { ignoreEquips: true, flagshipTypes: opts.flagshipTypes || [], ...(opts.flagPred ? { flagPred: opts.flagPred } : {}), ...(kongouAll ? {} : { kongouKey: 'pref' }) };
  const memo = new Map();
  const arrOf = (R) => {
    const key = R.map((s) => s.rosterId).sort((a, b) => a - b).join(',');
    let v = memo.get(key);
    if (!v) { v = findTouchArrangements(R, aOpts); memo.set(key, v); }
    return v;
  };
  const spd = (ships) => { const m = Math.min(...ships.map((s) => s.baseSpeed || 10)); return m >= 20 ? 3 : m >= 15 ? 2 : m >= 10 ? 1 : 0; };
  const cls0 = spd(skShips);
  const a0 = arrOf(skShips)[0] || null;
  const k0 = a0 ? a0.kind : null, v0 = a0 ? a0.value : 0;
  const best = new Map();
  const consider = (R, added, dropped) => {
    if (!R.some(SA.isTouchFlagship)) return;
    if (opts.checksSpeed && spd(R) < cls0) return;
    let kongouOnly = false; // (§95-2: after a Kongou-class match only the roster's other Kongou-class flagships)
    for (const a of arrOf(R)) {
      if (kongouOnly && a.kind !== 'kongouTouch') continue;
      const shooters = (a.participants || []).map((p) => a.ships[p]);
      if (!added.every((h) => shooters.includes(h))) continue;
      if (a.kind === k0 && !(a.value > v0 + 1e-9)) continue;
      if (opts.fleetOk && !opts.fleetOk(a.ships)) continue;
      const key = `${a.kind}|${a.ships[0].masterId}`;
      const pw = opts.power ? opts.power(a.ships) : 0;
      const cur = best.get(key);
      if (!cur || a.value > cur.value + 1e-9 || (Math.abs(a.value - cur.value) <= 1e-9 && pw > cur.pw)) best.set(key, { a, R, added, dropped, value: a.value, pw });
      if (kongouAll && a.kind === 'kongouTouch') { kongouOnly = true; continue; }
      return; // (the best arrangement of this roster that uses the new hulls)
    }
  };
  for (const j of bbSlots) for (const h of cands) {
    const R = skShips.slice();
    R[j] = h;
    consider(R, [h], [skShips[j]]);
  }
  const bbAll = skShips.map((_, i) => i).filter((i) => isBB(skShips[i]) && !locked.has(skShips[i].rosterId));
  for (const j1 of bbSlots) for (const j2 of bbAll) {
    if (j2 === j1 || (opts.onlySlot == null && j2 < j1)) continue;
    for (const F of cands) {
      if (!SA.isTouchFlagship(F)) continue;
      for (const P of cands) {
        if (P === F) continue;
        const R = skShips.slice();
        R[j1] = F;
        R[j2] = P;
        // (a cheap check first: the bare order F, P, ... -- or F, another battleship, P -- allows a touch led by F)
        const rest = R.filter((s) => s !== F && s !== P);
        const restBB = rest.filter(isBB), restO = rest.filter((s) => !isBB(s));
        const pre = SA.staticTouchSetups([F, P, ...restBB, ...restO], { ignoreEquips: true }).length
          || (restBB.length && SA.staticTouchSetups([F, restBB[0], P, ...restBB.slice(1), ...restO], { ignoreEquips: true }).length);
        if (!pre) continue;
        consider(R, [F, P], [skShips[j1], skShips[j2]]);
      }
    }
  }
  return [...best.values()].sort((x, y) => y.value - x.value || y.pw - x.pw).slice(0, perParent)
    .map((x) => ({ ships: x.a.ships, add: x.added, drop: x.dropped, kind: x.a.kind, label: x.a.label, formations: x.a.formations, value: x.a.value, arr: x.a }));
}

// §92-4: the touch refit of ship si of candidate c, in place (pool ids): the free item of the largest touch gain (the engine's
// static value: touchGearGain) into its ex slot (joint ex mode, an opened slot), up to two radars into the refit slots
// (touchRefitSlots: empty > fifth on > a radar slot > the recon slot; never a main gun / AP shell -- D3), and for a Kongou-class
// shooter a main gun of more touch value in slots 1-2 (the 35.6cm factor). Returns the number of items placed.
// §95-1 (geminireview3 §95-1; opts.take, constraints.touchRefitTake): the ex slot and the radar refit slots may also take a radar
// another ship holds in a main slot (touchTakeProposal: with that slot's back-fill, only when the fleet's touch value beats the
// best free item's strictly); opts.stats.takes counts them.
function touchRefitCand(c, si, pool, kind, exJoint, exCtx = {}, opts = {}) {
  const sl = c.slots[si];
  const s = sl.ship;
  const ships = candShipsWithGear(c, pool, exJoint);
  const used = getUsedPoolIds(c);
  const take = !!opts.take;
  const legal = new Set();
  let n = 0;
  const bestPid = (k, pred, tie, canTake = false) => { // { pid (-1 = none), from: null | the take (touchTakeProposal) }
    const base = touchGearValue(ships, kind);
    const memo = new Map();
    let b = -1, bg = 0, bt = -Infinity;
    for (let pid = 0; pid < pool.length; pid++) {
      if (used.has(pid)) continue;
      const e = pool[pid];
      if (!pred(e)) continue;
      let g = memo.get(e.id);
      if (g === undefined) { g = touchGearGain(ships, si, k, e, kind, base); memo.set(e.id, g); }
      if (!(g > 1e-9)) continue;
      const t = tie(e);
      if (g > bg + 1e-12 || (Math.abs(g - bg) <= 1e-12 && t > bt)) { b = pid; bg = g; bt = t; }
    }
    if (take && canTake) {
      const old = k === 'ex' ? sl.exEquipPoolId : sl.equipIds[k];
      const tk = touchTakeProposal(c, ships, si, k, pool, used, kind, base, pred, b >= 0 ? bg : 0, old, exJoint ? { exCtx } : null); // (§97-3: + teammates' ex slots)
      if (tk) return { pid: tk.pid, from: tk };
    }
    return { pid: b, from: null };
  };
  const place = (k, pid, from = null) => {
    if (k === 'ex') {
      if (sl.exEquipPoolId != null) used.delete(sl.exEquipPoolId);
      sl.exEquipPoolId = pid;
      sl.exEquipAdded = !EA.samePortItem(s, pool[pid]);
      ships[si] = { ...ships[si], exEquip: pool[pid] };
    } else {
      if (sl.equipIds[k] != null) used.delete(sl.equipIds[k]);
      sl.equipIds[k] = pid;
      ships[si] = { ...ships[si], equips: ships[si].equips.map((x, j) => (j === k ? pool[pid] : x)) };
    }
    if (from && from.l === 'ex') { // (§97-3: a teammate's ex slot gave it -- its back-fill, possibly none)
      const B = c.slots[from.j];
      B.exEquipPoolId = from.back;
      B.exEquipAdded = from.back != null && !EA.samePortItem(B.ship, pool[from.back]);
      if (from.back != null) used.add(from.back);
      ships[from.j] = { ...ships[from.j], exEquip: from.back != null ? pool[from.back] : null };
      legal.add(B);
      if (opts.stats) opts.stats.takes = (opts.stats.takes || 0) + 1;
    } else if (from) { // (the teammate's slot takes its back-fill)
      const B = c.slots[from.j];
      B.equipIds[from.l] = from.back;
      used.add(from.back);
      ships[from.j] = { ...ships[from.j], equips: ships[from.j].equips.map((x, q) => (q === from.l ? pool[from.back] : x)) };
      legal.add(B);
      if (opts.stats) opts.stats.takes = (opts.stats.takes || 0) + 1;
    }
    used.add(pid);
    n++;
  };
  if (exJoint && EA.exSlotOpened(s) && !(s.exEquip && s.exEquip.id && !pool.some((e) => e.id === s.exEquip.id))) {
    const r = bestPid('ex', (e) => EA.exItemAllowed(s, e, exCtx) && !EA.isDamconItem(e), (e) => EA.exSlotScore(s, e, exCtx), true);
    if (r.pid >= 0) place('ex', r.pid, r.from);
  }
  const tried = new Set();
  for (let placed = 0; placed < 2;) {
    let done = false;
    for (const k of touchRefitSlots(s, ships[si].equips)) {
      if (tried.has(k)) continue;
      tried.add(k);
      const r = bestPid(k, (e) => TOUCH_RADAR_T2.has(e.type2) && canEquipInSlot(s, e, k), (e) => EA.genericKindScore(s, e), true);
      if (r.pid < 0) continue;
      place(k, r.pid, r.from);
      placed++;
      done = true;
      break;
    }
    if (!done) break;
  }
  if (kind === 'kongouTouch' && si <= 1) {
    for (let k = 0; k < Math.min(2, sl.equipIds.length); k++) {
      const cur = sl.equipIds[k] != null ? pool[sl.equipIds[k]] : null;
      if (!cur || cur.type2 !== ETYPE.LARGE_GUN) continue;
      const r = bestPid(k, (e) => e.type2 === ETYPE.LARGE_GUN && canEquipInSlot(s, e, k), (e) => EA.genericKindScore(s, e));
      if (r.pid >= 0) place(k, r.pid);
    }
  }
  if (n) legalizeCandSlot(sl, pool);
  for (const B of legal) legalizeCandSlot(B, pool);
  return n;
}

// §95-1 (geminireview3 §95-1): the scarce touch radar (SG後期 456, 15m二重 460 / 142, 32号) a teammate holds -- a destroyer's or a
// cruiser's role took it before the touch refit came (吹雪's SG後期 left Colorado the 15m二重; 筑摩's only 32号 left 金剛丙 at
// 46%, not 76%), and as two single-slot moves (free it, give it) each step alone is no better. The best radar in another ship's
// main slot for slot k ('ex') of ship si, pred as the free pick: that slot takes its back-fill (touchBackfillPid: the best free
// radar it can hold, si's displaced item counted as free), and the take counts only when the fleet's touch value with both
// changes (touchGearValue: a shooter's own loss included) beats gFree, the best free item's gain, strictly. Radars only: guns /
// AP shells stay (the teammate's day attack). ships = candShipsWithGear(c), used = c's used pool ids, base = touchGearValue(ships).
// null or { pid, j, l, back, gain }.
// geminireview3 §97-3 (exOpts = { exCtx }: the joint ex mode -- touchRefitCand passes it): also the radar in a teammate's ex slot
// (Johnston改's only SG後期 456 for Colorado改, neither ex slot taking the other's radar, so no cross-ship trade could move it);
// the teammate's ex slot takes the best free ex item (pickExPid, the taker's displaced item counted as free; may stay empty) --
// l = 'ex', back = that item or null.
function touchTakeProposal(c, ships, si, k, pool, used, kind, base, pred, gFree, oldPid, exOpts = null) {
  let best = null;
  for (let j = 0; j < c.slots.length; j++) {
    if (j === si) continue;
    const B = c.slots[j];
    if (exOpts && B.exEquipPoolId != null) {
      const pid = B.exEquipPoolId;
      const e = pool[pid];
      if (TOUCH_RADAR_T2.has(e.type2) && pred(e)) {
        const used2 = new Set(used);
        if (oldPid != null) used2.delete(oldPid);
        const back = pickExPid(B.ship, pool, used2, exOpts.exCtx || {}, otherShipsOf(c, j), B.equipIds);
        const order = ships.slice();
        order[si] = k === 'ex' ? { ...ships[si], exEquip: e } : { ...ships[si], equips: ships[si].equips.map((x, q) => (q === k ? e : x)) };
        order[j] = { ...ships[j], exEquip: back != null ? pool[back] : null };
        const g = touchGearValue(order, kind) - base;
        if (g > (best ? best.gain : gFree) + 1e-9) best = { pid, j, l: 'ex', back: back != null ? back : null, gain: g };
      }
    }
    for (let l = 0; l < B.equipIds.length; l++) {
      const pid = B.equipIds[l];
      if (pid == null) continue;
      const e = pool[pid];
      if (!TOUCH_RADAR_T2.has(e.type2) || !pred(e)) continue;
      const back = touchBackfillPid(B.ship, l, pid, pool, used, oldPid);
      if (back == null) continue;
      const order = ships.slice();
      order[si] = k === 'ex' ? { ...ships[si], exEquip: e } : { ...ships[si], equips: ships[si].equips.map((x, q) => (q === k ? e : x)) };
      order[j] = { ...ships[j], equips: ships[j].equips.map((x, q) => (q === l ? pool[back] : x)) };
      const g = touchGearValue(order, kind) - base;
      if (g > (best ? best.gain : gFree) + 1e-9) best = { pid, j, l, back, gain: g };
    }
  }
  return best;
}
// (the back-fill of slot l of `ship` giving up radar pool[takenPid]: the free radar of the best EA.genericKindScore it can hold
// there, oldPid -- the item the taker gives up -- counted as free; null = none)
function touchBackfillPid(ship, l, takenPid, pool, used, oldPid) {
  let b = null, bs = -Infinity;
  for (let pid = 0; pid < pool.length; pid++) {
    if (pid === takenPid || (used.has(pid) && pid !== oldPid)) continue;
    const x = pool[pid];
    if (!TOUCH_RADAR_T2.has(x.type2) || !canEquipInSlot(ship, x, l)) continue;
    const v = EA.genericKindScore(ship, x);
    if (v > bs) { bs = v; b = pid; }
  }
  return b;
}

// §92-4 (Stage 3, constraints.stage3TouchGear): single-slot touch-gear proposals for shooter si of the active touch t
// (activeTouchOf): per main slot from the third on (startK) the free radar / AP shell of the largest touch gain > 0, for a
// Kongou-class shooter also slots 1-2 with a large gun (the 35.6cm factor) -- [{ k, pid, gain }], gain descending.
// §95-1 (opts.take, constraints.touchRefitTake): per slot also the radar another ship holds whose take (touchTakeProposal: with
// that slot's back-fill) beats the free pick strictly -- { k, pid, gain, take: { j, l, back } }, beside the free proposal.
// geminireview3 §101-3 (opts.exOpts = { exCtx }, the joint ex mode): the takes look at the teammates' ex slots too, as the refit of the
// polish does since §97-3 (l = 'ex'; back null = her ex slot stays empty) -- a run without the union search never moved such a radar.
function touchGearProposals(cand, si, pool, t, opts = {}) {
  if (!t || !t.participants.includes(si)) return [];
  const s = cand.slots[si].ship;
  const n = cand.slots[si].equipIds.length;
  const used = getUsedPoolIds(cand);
  const base = touchGearValue(t.ships, t.kind);
  const out = [];
  const slotBest = (k, pred, canTake = false) => {
    const memo = new Map();
    let b = -1, bg = 0, bt = -Infinity;
    for (let pid = 0; pid < pool.length; pid++) {
      if (used.has(pid)) continue;
      const e = pool[pid];
      if (!pred(e) || !canEquipInSlot(s, e, k)) continue;
      let g = memo.get(e.id);
      if (g === undefined) { g = touchGearGain(t.ships, si, k, e, t.kind, base); memo.set(e.id, g); }
      if (!(g > 1e-9)) continue;
      const tt = EA.genericKindScore(s, e);
      if (g > bg + 1e-12 || (Math.abs(g - bg) <= 1e-12 && tt > bt)) { b = pid; bg = g; bt = tt; }
    }
    if (b >= 0) out.push({ k, pid: b, gain: bg });
    if (canTake && opts.take) {
      const tk = touchTakeProposal(cand, t.ships, si, k, pool, used, t.kind, base, (e) => pred(e) && canEquipInSlot(s, e, k), b >= 0 ? bg : 0, cand.slots[si].equipIds[k], opts.exOpts || null);
      if (tk) out.push({ k, pid: tk.pid, gain: tk.gain, take: { j: tk.j, l: tk.l, back: tk.back } });
    }
  };
  const startK = Math.min(2, n - 1);
  for (let k = Math.max(0, startK); k < n; k++) slotBest(k, (e) => TOUCH_RADAR_T2.has(e.type2) || e.type2 === ETYPE.AP_SHELL, true);
  if (t.kind === 'kongouTouch' && si <= 1) for (let k = 0; k < Math.min(2, n); k++) slotBest(k, (e) => e.type2 === ETYPE.LARGE_GUN);
  return out.sort((a, b) => b.gain - a.gain || a.k - b.k);
}

// Such a proposal applied to the live candidate: re-validated first (the item still free / still where the take found it, the back-fill
// still free or the taker's own displaced item), null when it no longer holds.
function applyTouchGearProposal(cand, si, pool, p) {
  if (cand.slots[si].equipIds[p.k] === p.pid) return null;
  const used = getUsedPoolIds(cand);
  if (p.take) {
    const { j, l, back } = p.take;
    const B = cand.slots[j];
    if (!B || (l === 'ex' ? (B.exEquipPoolId ?? null) : B.equipIds[l]) !== p.pid) return null;
    if (back != null && used.has(back) && cand.slots[si].equipIds[p.k] !== back) return null;
  } else if (used.has(p.pid)) return null;
  const next = cloneCandidate(cand);
  next.slots[si].equipIds[p.k] = p.pid;
  if (p.take) {
    const nb = next.slots[p.take.j];
    if (p.take.l === 'ex') { // (§101-3)
      nb.exEquipPoolId = p.take.back;
      nb.exEquipAdded = p.take.back != null && !EA.samePortItem(nb.ship, pool[p.take.back]);
    } else nb.equipIds[p.take.l] = p.take.back;
    legalizeCandSlot(nb, pool);
  }
  return next;
}

// §92-4 (Stage 3 Op 5, constraints.stage3TouchGear): a Kongou-class touch's flagship searchlight -- the free searchlight of the
// largest touch gain (rate term B of the engine's kongouRate: 96式150cm on the flagship) in a slot from the third on that holds
// no main gun / AP shell; null when none gains. { k, pid }.
function touchSearchlightProposal(cand, pool, t) {
  if (!t || t.kind !== 'kongouTouch') return null;
  const s = cand.slots[0].ship;
  const eqs = t.ships[0].equips;
  const used = getUsedPoolIds(cand);
  const base = touchGearValue(t.ships, t.kind);
  let best = null, bg = 0;
  for (let k = Math.min(2, eqs.length - 1); k < eqs.length; k++) {
    if (eqs[k] && TOUCH_KEEP_SL_T2.has(eqs[k].type2)) continue;
    const memo = new Map();
    for (let pid = 0; pid < pool.length; pid++) {
      if (used.has(pid)) continue;
      const e = pool[pid];
      if ((e.type2 !== ETYPE.SEARCHLIGHT && e.type2 !== ETYPE.LARGE_SEARCHLIGHT) || !canEquipInSlot(s, e, k)) continue;
      let g = memo.get(e.id);
      if (g === undefined) { g = touchGearGain(t.ships, 0, k, e, t.kind, base); memo.set(e.id, g); }
      if (g > bg + 1e-9) { bg = g; best = { k, pid }; }
    }
  }
  return best;
}
const TOUCH_KEEP_SL_T2 = new Set([ETYPE.SMALL_GUN, ETYPE.MEDIUM_GUN, ETYPE.LARGE_GUN, ETYPE.AP_SHELL]);

// §92-2: the touch-unit moves of candidate cand (polish group 'touch' (i); Stage 3 swaps with constraints.stage3TouchSwap):
// each roster of touchUnitRosters (the plan's ships, the free usable battleships; ctx.onlySlot: rosters replacing that slot)
// is built -- the new hulls re-equipped (ctx.reequip), the ships in the touch order --, then activated (touchPlanMoves: the
// touch formation at the boss / a hotspot when the plan's formations do not allow it; the plan as it is when they do), each
// also with the touch refit of the shooters. [{ cand, desc }], at most perRoster (2) activations per roster.
function touchUnitMoves(cand, ctx, opts = {}) {
  const { pool, features } = ctx;
  const ships = cand.slots.map((sl) => sl.ship);
  const fleetIds = new Set(ships.map((s) => shipIdentityKey(s)));
  const free = (ctx.usable || []).filter((h) => isBB(h) && !fleetIds.has(shipIdentityKey(h)));
  if (!free.length) return [];
  const rosters = touchUnitRosters(ships, free, { flagshipTypes: ctx.flagshipTypes, flagPred: ctx.flagPred, lockedIds: ctx.lockedIds, checksSpeed: ctx.checksSpeed, fleetOk: ctx.fleetOk, perParent: opts.perParent || 3, onlySlot: opts.onlySlot, kongouByShip: ctx.kongouByShip !== false });
  const out = [];
  for (const r of rosters) {
    const c = cloneCandidate(cand);
    r.drop.forEach((d, i) => {
      const j = ships.indexOf(d);
      const h = r.add[i];
      c.slots[j] = { ship: h, equipIds: new Array(h.slotCount || 0).fill(null), exEquipPoolId: null, exEquipAdded: false };
    });
    for (const d of r.drop) ctx.reequip(c, ships.indexOf(d));
    const byShip = new Map(c.slots.map((sl) => [sl.ship, sl]));
    c.slots = r.ships.map((sh) => byShip.get(sh));
    const swapTxt = `${r.drop.map((x) => x.name).join('+')}→${r.add.map((x) => x.name).join('+')}`;
    const t0 = activeTouchOf(c, pool, features);
    const acts = t0 ? [{ next: c, desc: '' }] : touchPlanMoves(c, { pool, features, mapDef: ctx.mapDef, ENEMIES: ctx.ENEMIES, curEval: ctx.curEval, flagshipTypes: ctx.flagshipTypes, flagPred: ctx.flagPred, lockOrder: true, tv2: ctx.tv2 }).slice(0, 2);
    for (const { next, desc } of acts) {
      const label = `特攻换人:${swapTxt}(启用${r.label}${desc ? `,${desc}` : ''})`;
      out.push({ cand: next, desc: label, roster: r });
      const t = activeTouchOf(next, pool, features);
      if (!t) continue;
      const g = cloneCandidate(next);
      let nFit = 0;
      for (const p of t.participants) nFit += touchRefitCand(g, p, pool, t.kind, ctx.exJoint, ctx.exCtx ? ctx.exCtx(g) : {});
      if (nFit) out.push({ cand: g, desc: `${label}+特攻配装`, roster: r });
      if (ctx.refitTake) { // (§95-1: the refit taking a teammate's radar, beside -- only when one is taken)
        const gt = cloneCandidate(next);
        const st = { takes: 0 };
        for (const p of t.participants) touchRefitCand(gt, p, pool, t.kind, ctx.exJoint, ctx.exCtx ? ctx.exCtx(gt) : {}, { take: true, stats: st });
        if (st.takes) out.push({ cand: gt, desc: `${label}+特攻配装(换取)`, roster: r });
      }
    }
  }
  return out;
}

// §92-4: re-lead -- the active touch t led by another of its shooters (the same kind; KONGOU_PARTNERS asymmetry and every other
// pairing rule are the engine's matchers): the reordered plan, the same with the two leaders' loadouts exchanged (where each
// can carry the other's), and with the new flagship's touch refit (比叡丙 flagship -> 金剛丙 flagship with the LoS>=8 radar).
function touchReleadMoves(cand, t, ctx) {
  const { pool, features } = ctx;
  const shooters = new Set(t.participants.map((p) => t.ships[p].rosterId));
  // (§95-2: one Kongou-class arrangement per flagship -- 榛名乙 -> 金剛丙 leads too; ctx.kongouByShip false = per preference)
  const arrs = findTouchArrangements(t.ships, { flagshipTypes: ctx.flagshipTypes || [], ...(ctx.flagPred ? { flagPred: ctx.flagPred } : {}), ...(ctx.kongouByShip === false ? { kongouKey: 'pref' } : {}) })
    .filter((a) => a.kind === t.kind && a.ships[0].rosterId !== t.ships[0].rosterId && shooters.has(a.ships[0].rosterId));
  const out = [];
  for (const a of arrs.slice(0, 2)) {
    const c = cloneCandidate(cand);
    c.slots = a.order.map((i) => c.slots[i]);
    if (ctx.fleetOk && !ctx.fleetOk(c.slots.map((sl) => sl.ship))) continue;
    const desc = `特攻换旗舰:${t.ships[0].name}→${a.ships[0].name}(${a.label})`;
    out.push({ cand: c, desc });
    const oldPos = c.slots.findIndex((sl) => sl.ship.rosterId === t.ships[0].rosterId);
    const x = cloneCandidate(c);
    const A = x.slots[0], B = x.slots[oldPos];
    if (oldPos > 0 && A.equipIds.length === B.equipIds.length
      && B.equipIds.every((pid, k) => pid == null || canEquipInSlot(A.ship, pool[pid], k)) && A.equipIds.every((pid, k) => pid == null || canEquipInSlot(B.ship, pool[pid], k))
      && (B.exEquipPoolId == null || canEquipExSlotMaster(A.ship, pool[B.exEquipPoolId])) && (A.exEquipPoolId == null || canEquipExSlotMaster(B.ship, pool[A.exEquipPoolId]))
      && (B.exEquipPoolId == null || EA.exSlotOpened(A.ship)) && (A.exEquipPoolId == null || EA.exSlotOpened(B.ship))) {
      [A.equipIds, B.equipIds] = [B.equipIds, A.equipIds];
      [A.exEquipPoolId, B.exEquipPoolId] = [B.exEquipPoolId, A.exEquipPoolId];
      A.exEquipAdded = A.exEquipPoolId != null && !EA.samePortItem(A.ship, pool[A.exEquipPoolId]);
      B.exEquipAdded = B.exEquipPoolId != null && !EA.samePortItem(B.ship, pool[B.exEquipPoolId]);
      out.push({ cand: x, desc: `${desc}+换装`, lead: true });
    }
    const t2 = activeTouchOf(c, pool, features);
    if (t2) {
      const g = cloneCandidate(c);
      if (touchRefitCand(g, 0, pool, t2.kind, ctx.exJoint, ctx.exCtx ? ctx.exCtx(g) : {}) > 0) out.push({ cand: g, desc: `${desc}+特攻配装` });
      const gt = ctx.refitTake ? touchRefitTakeVariant(c, 0, t2, ctx) : null; // (§95-1)
      if (gt) out.push({ cand: gt, desc: `${desc}+特攻配装(换取)` });
    }
  }
  return out;
}

// §92-1 (A1, geminireview3 §92-1): the ship special-attack ("touch") proposals of Stage 3 Op 3 for candidate `cand`, in the
// order they are tried: [{ next (a fresh clone of cand), desc }]. Stage 3 tries at most 2 per pass (each distinct one once per
// elite); the race / Stage 4 / union polish neighbourhoods gather them through runElite's collect mode, so every polish sees
// them. Also the "activate / move the touch" step for §92-2 / §92-4 (A2: after a hull swap or a gear change).
// ctx: { pool, features (bossNode, bossHasSubs, isPureASWMap, mixedSubNodes, exJoint), mapDef, ENEMIES, curEval (the evaluation
// of cand: its taiha-retreat nodes give the hotspot -- touchHotspotNodes), flagshipTypes, flagPred, lockOrder,
// tv2 (constraints.touchPlanV2 !== false) }.
// tv2 false: exactly the operator before §92 (boss maps only): the order allows a touch but the boss formation does not -> the
// touch formation at the boss; no touch order -> the best reorder (+ the boss formation).
// tv2 (maps without a boss too: every boss proposal needs one), a non-Kongou plan by its state (describeTouchPlan's defaultOk /
// activeNodes / bossOk; h = touchHotspotNodes(curEval, limit 1)[0], computed only when needed; f = the touch formation):
//   no node in the touch formation (S0): Boss切f, h点切f       | boss only (SB): 特攻迁移Boss→h点f
//   en-route only (SH): Boss切f, 特攻迁移(nodes)→Boss         | en-route + boss (SHB): Boss还原, 道中特攻还原
//   whole route (SW): Boss切f (boss overridden), 特攻全程→h点f (default 単縦, 単横 on a sub-boss map)
//   no touch order (not --lock-order): 排序启用+Boss f, 排序启用+h点f
// Kongou-class (night, 3 per sortie, 単縦 / 梯形): the two moves before §92 only. restore(n): a Wave 43 mixed sub + surface node
// back to 単横 (default not 単横), any other node back to the default formation. Engine: one shared once-per-sortie counter,
// rolled at every flagship shelling turn of a node whose formation matches (specialAttacks.js rollFlagshipTouch; combat.js).
function touchPlanMoves(cand, ctx) {
  const { pool, features, mapDef } = ctx;
  const enemies = ctx.ENEMIES || ENEMIES;
  const bn = features.bossNode || null;
  if (features.isPureASWMap || (!ctx.tv2 && !bn)) return [];
  const ships = candShipsWithGear(cand, pool, features.exJoint);
  const touchForm = (forms) => (features.bossHasSubs && forms.includes(4) ? 4 : forms[0]); // Kongou vs a sub boss: 梯形
  const fName = (f) => FORMATIONS[f].name;
  const plan = describeTouchPlan(ships, { defaultFormation: cand.defaultFormation, nodeFormations: cand.nodeFormations, bossNode: bn });
  const aOpts = { flagshipTypes: ctx.flagshipTypes || [], ...(ctx.flagPred ? { flagPred: ctx.flagPred } : {}) };
  const aOptsV2 = ctx.kongouByShip === false ? { ...aOpts, kongouKey: 'pref' } : aOpts; // (§95-2)
  const out = [];
  const push = (fn, desc) => { const next = cloneCandidate(cand); fn(next); out.push({ next, desc }); };
  const reorderBoss = (a) => { // (the move before §92: the touch order + the touch formation at the boss when needed)
    const bossNow = cand.nodeFormations[bn] || cand.defaultFormation;
    const fm = a.formations.includes(bossNow) ? null : touchForm(a.formations);
    push((c) => { c.slots = a.order.map((i) => c.slots[i]); if (fm) c.nodeFormations[bn] = fm; }, `排序启用${a.label}${fm ? `+Boss${fName(fm)}` : ''}`);
  };
  if (!ctx.tv2) {
    if (plan && !plan.bossOk) {
      const fm = touchForm(plan.formations);
      push((c) => { c.nodeFormations[bn] = fm; }, `Boss(${bn})切${fName(fm)}(${plan.label})`);
    } else if (!plan && !ctx.lockOrder) { // Wave 26: no touch reorder under --lock-order
      const a = findTouchArrangements(ships, { ...aOpts, legacyValue: true })[0];
      if (a) reorderBoss(a);
    }
    return out;
  }
  let hs0;
  const hotspot = () => {
    if (hs0 === undefined) hs0 = touchHotspotNodes(mapDef, enemies, ctx.curEval, { exclude: bn ? [bn] : [], limit: 1, nightAir: features.nightAir })[0] || null;
    return hs0;
  };
  const mixed = features.mixedSubNodes || {};
  const restore = (c, n) => { if (mixed[n] != null && c.defaultFormation !== 5) c.nodeFormations[n] = 5; else delete c.nodeFormations[n]; };
  if (plan) {
    if (bn && plan.bossOk === false) {
      const fm = touchForm(plan.formations);
      push((c) => { c.nodeFormations[bn] = fm; }, `Boss(${bn})切${fName(fm)}(${plan.label})`);
    }
    if (plan.kind === 'kongouTouch') return out;
    const f = plan.formations[0];
    const act = plan.activeNodes || [];
    if (plan.defaultOk) { // SW: the whole route -> the hotspot only
      const h = hotspot();
      const def = features.bossHasSubs ? 5 : 1;
      if (h) push((c) => { c.defaultFormation = def; c.nodeFormations[h] = f; }, `特攻全程→${h}点${fName(f)}(${plan.label})`);
    } else if (!act.length) {
      const h = hotspot();
      if (h && plan.bossOk === true) push((c) => { c.nodeFormations[h] = f; restore(c, bn); }, `特攻迁移Boss(${bn})→${h}点${fName(f)}(${plan.label})`); // SB
      else if (h) push((c) => { c.nodeFormations[h] = f; }, `${h}点切${fName(f)}(${plan.label})`); // S0
    } else if (plan.bossOk === true) { // SHB
      push((c) => { restore(c, bn); }, `Boss(${bn})还原(${plan.label})`);
      push((c) => { for (const n of act) restore(c, n); }, `道中特攻还原(${act.join('/')})`);
    } else if (bn) { // SH
      const fm = touchForm(plan.formations);
      push((c) => { for (const n of act) restore(c, n); c.nodeFormations[bn] = fm; }, `特攻迁移${act.join('/')}→Boss(${bn})${fName(fm)}(${plan.label})`);
    }
    return out;
  }
  if (ctx.lockOrder) return out; // Wave 26: no touch reorder under --lock-order
  const a = findTouchArrangements(ships, aOptsV2)[0];
  if (!a) return out;
  const defOk = a.formations.includes(cand.defaultFormation);
  if (bn) reorderBoss(a);
  else if (defOk) push((c) => { c.slots = a.order.map((i) => c.slots[i]); }, `排序启用${a.label}`);
  if (a.kind !== 'kongouTouch' && !defOk) {
    const h = hotspot();
    const f = a.formations[0];
    if (h) push((c) => { c.slots = a.order.map((i) => c.slots[i]); c.nodeFormations[h] = f; }, `排序启用${a.label}+${h}点${fName(f)}`);
  }
  return out;
}

// -- §92 B: side group 'fleetAir' (constraints.polishFleetAir: false = none) --
const POLISH_SIDE_FLEET_AIR = {
  key: 'fleetAir', label: '舰队制空', keep: [3, 2, 1],
  on: (constraints, ctx) => constraints.polishFleetAir !== false,
  gen: (cand, ctx) => polishFleetAirMoves(cand, ctx),
};
// §92 B (geminireview3 §92-5): the fleet air of the non-carriers in the final polish -- fleetAirVariants below: the cheapest spare
// plane rows (EA.fleetAirRows: core kept; tier 0 = empty / filler / radar / a second seaplane, 'deep' = + the AP / type 3 shell,
// the midget sub, a tender's seaplanes) that carry the fleet across each line above its air power (denial, parity, parity +10%, AS,
// AS +10% of the route's peak enemy air power, land bases' scale included), solved with the carriers' planes (carrierAirVariants
// extraRows), and every single seaplane fighter a spare row may take. Not on a pure anti-sub map. They are candidates of their own
// group (the confirmation gate decides; seaplaneValue, which values a seaplane fighter linearly, is left as it is). Gated on the
// items: a fleet whose non-carriers can carry no free fighter / seaplane fighter gets none (the benchmark ports; the live port's
// one 二式水戦改 is offered).
function polishFleetAirMoves(cand, ctx) {
  if (ctx.features.isPureASWMap) return [];
  const vs = fleetAirVariants(cand, ctx.pool, { mapDef: ctx.mapDef, hqLevel: ctx.hqLevel, gaugePhase: ctx.gaugePhase, gaugeLeft: ctx.gaugeLeft, features: ctx.features, memo: ctx.memo,
    fewSlots: ctx.constraints.unionCvFewSlots !== false });
  return vs.map((v, i) => ({ cand: v.cand, desc: v.desc, si: 'fleetAir', k: i, pid: v.T != null ? v.T : v.pid }));
}
const SA92 = require('../rules/specialAttacks'); // (§92 B: the engine's 伊勢型改二 cut-in lists -- ISE_K2_IDS / ZUIUN_IDS / SUISEI634_IDS)
const FLEET_AIR_POLISH = Object.freeze({ spfMax: 4, max: 12 });
// env: { mapDef, hqLevel, gaugePhase, gaugeLeft, features, memo (object, per run), fewSlots } -> [{ cand, desc, T?, pid? }] (fresh
// clones, distinct loadouts; line variants first, then the seaplane fighters)
function fleetAirVariants(cand, pool, env) {
  const { mapDef, hqLevel, gaugePhase, gaugeLeft, features } = env;
  const memo = env.memo || {};
  // (run memo: per ship, may it carry any fighter / seaplane fighter of the pool outside a carrier)
  const capable = memo.faCapable || (memo.faCapable = new Map());
  const canAny = (s) => {
    let v = capable.get(s.rosterId);
    if (v === undefined) { v = !isCarrier(s) && (s.slotPlanes || []).some((p) => p > 0) && pool.some((e) => EA.isFleetAirFighter(e) && canEquipMaster(s, e)); capable.set(s.rosterId, v); }
    return v;
  };
  const hulls = cand.slots.map((sl, si) => ({ sl, si })).filter(({ sl }) => canAny(sl.ship));
  if (!hulls.length) return [];
  const reserved = EA.lbasReservedIds(cand);
  const used = getUsedPoolIds(cand);
  const free = [];
  for (let pid = 0; pid < pool.length; pid++) if (!used.has(pid) && !reserved.has(pid) && EA.isFleetAirFighter(pool[pid])) free.push(pid);
  if (!free.length) return [];
  const antiSub = !!(features.isPureASWMap || features.bossHasSubs);
  const rowsOf = (deep, iseKeep) => hulls.map(({ sl, si }) => ({ si, ship: sl.ship, ...EA.fleetAirRows(sl.ship, sl.equipIds, (p) => pool[p], { deep, routeRadars: !!features.checksRadars, antiSub, iseKeep }) }));
  const fits = (ship, k) => free.some((pid) => canEquipInSlot(ship, pool[pid], k));
  const deepRows = rowsOf(true, false);
  if (!deepRows.some((x) => x.rows.some((r) => !r.ftr && fits(x.ship, r.k)))) return [];
  // the route's peak enemy air power (land bases' scale) with the gear of this plan (memoised there; §105: a second memo here left the
  // plan's gear out of its key)
  const ships = materializeCandidate(cand, pool);
  const E = routeMaxEnemyAirPower(ships, mapDef, hqLevel, gaugePhase, false, rcOfCand(cand, features), features.lbasFpScale || null, gaugeLeft);
  if (!(E > 0)) return [];
  const curAP = candAirPower(cand, pool);
  if (curAP >= 3 * E) return []; // (AS+ already: no line above)
  const den = Math.floor(E / 3) + 1, par = Math.floor((2 * E) / 3) + 1, as = Math.ceil(1.5 * E);
  const lines = [[den, '压制线'], [par, '均势线'], [Math.ceil(par * 1.1), '均势线+10%'], [as, '空优线'], [Math.ceil(as * 1.1), '空优线+10%']]
    .filter(([T]) => T > curAP).map(([T, tag]) => ({ T, tag }));
  const hasCv = cand.slots.some((sl) => isCarrier(sl.ship));
  const targets = [...(hasCv ? [{ T: curAP, tag: '' }] : []), ...lines].filter((t, i, a) => a.findIndex((x) => x.T === t.T) === i);
  const out = [];
  const seen = new Set([cand.slots.map((sl) => sl.equipIds.join('.')).join('|')]);
  const push = (c, desc, extra) => {
    const k = c.slots.map((sl) => sl.equipIds.join('.')).join('|');
    if (seen.has(k) || candHasDuplicatePoolIds(c)) return;
    seen.add(k);
    out.push({ cand: c, desc, ...extra });
  };
  // line variants: tier 0 rows (the 伊勢型改二 cut-in pair kept), then + the deep rows
  for (const [deep, set] of [[false, rowsOf(false, true)], [true, deepRows]]) {
    const extraRows = [];
    for (const x of set) for (const r of x.rows) if (!r.ftr) extraRows.push({ si: x.si, k: r.k, ship: x.ship, n: r.n, cur: r.cur, cost: r.cost, arranged: x.arranged });
    if (!extraRows.length || !targets.length) continue;
    for (const v of carrierAirVariants(cand, pool, { extraRows, targets, subs: !!features.hasEnemySubs, install: !!features.bossHasInstallation, fleetAP: curAP, fewSlots: env.fewSlots !== false })) {
      if (!v.extraRows) continue; // (the carriers' own re-solves: cvAirFor)
      push(v.cand, `${v.desc}${deep ? '(含弃彻甲弹/甲标)' : ''}`, { T: v.T });
    }
  }
  // every single seaplane fighter a spare row may take (its arranged ship): each ship's rows by tier 0 first, then deep, the most
  // planes first; the ships take turns (each one's best row first)
  const spf = free.filter((pid) => pool[pid].type2 === ETYPE.SEAPLANE_FIGHTER);
  if (spf.length) {
    const per = deepRows.map((x) => x.rows.filter((r) => !r.ftr && spf.some((pid) => canEquipInSlot(x.ship, pool[pid], r.k)))
      .sort((a, b) => a.tier - b.tier || a.cost - b.cost || b.n - a.n || a.k - b.k).map((r) => ({ x, r })));
    const rs = [];
    for (let i = 0; per.some((l) => l.length > i); i++) for (const l of per) if (l[i]) rs.push(l[i]);
    let nS = 0;
    for (const { x, r } of rs) {
      if (nS >= FLEET_AIR_POLISH.spfMax) break;
      let best = -1, bv = -1;
      for (const pid of spf) {
        if (!canEquipInSlot(x.ship, pool[pid], r.k)) continue;
        const v = calcSlotAirPower(pool[pid], r.n, false);
        if (v > bv) { bv = v; best = pid; }
      }
      if (best < 0 || !(bv > (r.cur != null ? calcSlotAirPower(pool[r.cur], r.n, false) : 0))) continue;
      const c = cloneCandidate(cand);
      c.slots[x.si].equipIds = x.arranged.slice();
      c.slots[x.si].equipIds[r.k] = best;
      const n0 = out.length;
      push(c, `${x.ship.name}格${r.k + 1}→${pool[best].name}(水战${r.cur != null ? `,替${pool[r.cur].name}` : ''})`, { pid: best });
      if (out.length > n0) nS++;
    }
  }
  return out.slice(0, FLEET_AIR_POLISH.max);
}
// §92 B: the 伊勢型改二 day cut-in pair in one move (Stage 3, hulls of fahOf only): two 彗星(六三四空) (海空立体攻撃, no seaplane
// needed) or two Zuiun-type (瑞雲立体攻撃) with planes, a main gun kept (specialAttacks getIseDayCISetup); the held planes of the kind
// stay, the others take the cheapest spare rows (EA.fleetAirRows) -- tier 0, then with the AP shell's row, then also the spotting
// plane's slot. Single-slot moves cannot cross the valley of a two-piece kit. -> [{ cand, desc }]
function iseCiKitVariants(cand, si, pool, features) {
  const sl = cand.slots[si];
  const s = sl.ship;
  if (!SA92.ISE_K2_IDS.has(s.masterId || 0)) return [];
  const n = (k) => ((s.slotPlanes || [])[k] || 0);
  const used = getUsedPoolIds(cand);
  const reserved = EA.lbasReservedIds(cand);
  const antiSub = !!(features.isPureASWMap || features.bossHasSubs);
  const out = [];
  const seen = new Set([sl.equipIds.join(',')]);
  for (const [kind, ids, tag] of [['suisei', SA92.SUISEI634_IDS, '海空立体攻击'], ['zuiun', SA92.ZUIUN_IDS, '瑞云立体攻击']]) {
    const isKind = (p) => p != null && ids.has(pool[p].id);
    if (sl.equipIds.filter((p, k) => isKind(p) && n(k) > 0).length >= 2) continue;
    const free = [];
    for (let pid = 0; pid < pool.length; pid++) if (!used.has(pid) && !reserved.has(pid) && ids.has(pool[pid].id) && canEquipMaster(s, pool[pid])) free.push(pid);
    if (!free.length) continue;
    const rank = (p) => (pool[p].bomb || 0) * 10 + (pool[p].alv || 0) * 6 + (pool[p].lv || 0);
    free.sort((a, b) => rank(b) - rank(a) || a - b);
    for (const mode of ['free', 'deep', 'spot']) {
      const fr = EA.fleetAirRows(s, sl.equipIds, (p) => pool[p], { deep: mode !== 'free', routeRadars: !!features.checksRadars, antiSub });
      const arr = fr.arranged.slice();
      const rows = fr.rows.filter((r) => !isKind(arr[r.k])).map((r) => ({ k: r.k, n: r.n, cost: r.ftr ? 5 : r.cost }));
      if (mode === 'spot') {
        // (the spotting seaplane's slot too: the largest plane slot holding a seaplane that is not of the kind)
        let ks = -1;
        arr.forEach((p, k) => { if (p != null && !isKind(p) && EA.SEAPLANE_TYPES.has(pool[p].type2) && n(k) > 0 && !rows.some((r) => r.k === k) && (ks < 0 || n(k) > n(ks))) ks = k; });
        if (ks < 0) continue;
        rows.push({ k: ks, n: n(ks), cost: 30 });
      }
      rows.sort((a, b) => a.cost - b.cost || b.n - a.n || a.k - b.k);
      let need = 2 - arr.filter((p, k) => isKind(p) && n(k) > 0).length;
      const take = free.slice();
      for (const r of rows) {
        if (need <= 0) break;
        const i = take.findIndex((p) => canEquipInSlot(s, pool[p], r.k));
        if (i < 0) continue;
        arr[r.k] = take[i];
        take.splice(i, 1);
        need--;
      }
      if (need > 0) continue;
      const st = SA92.getIseDayCISetup({ masterId: s.masterId, planes: (s.slotPlanes || []).slice(), equips: arr.map((p) => (p != null ? pool[p] : null)) });
      if (!st || !st[kind] || !arr.some((p) => p != null && [ETYPE.SMALL_GUN, ETYPE.MEDIUM_GUN, ETYPE.LARGE_GUN].includes(pool[p].type2))) continue;
      const key = arr.join(',');
      if (seen.has(key)) continue;
      seen.add(key);
      const c = cloneCandidate(cand);
      c.slots[si].equipIds = arr;
      out.push({ cand: c, desc: `${s.name}${tag}(${arr.map((p, k) => (p !== sl.equipIds[k] ? `格${k + 1}→${p != null ? pool[p].name : '空'}` : null)).filter(Boolean).join(',')})` });
    }
  }
  return out;
}

// -- §92 C: side group 'antiInstall' (constraints.polishAntiInstall: false = none) --
// The anti-installation loadouts by the engine's value (antiInstall.js; geminireview3 §92-6), proposed on every port -- also with
// the legacy picker, whose Stage 1~3 loadouts they challenge -- on maps with installations on the route (not pure anti-sub maps,
// not the TP objective):
//  - per ship holding an anti-installation item (no carrier / submarine / auxiliary): her anti-installation slots -- a slot with
//    三式弾 too (Wave 114b, constraints.polishAntiInstallShell: false = not those: §92 C left the shell's slots out, so a shell
//    never moved between ships here and a ship holding only the shell got no variant; the engine values the shell against
//    installations like the other items -- applyAntiInstallPreCap) --
//    re-picked from her own + the free items ('对陆重配', the multiset of the highest engine value), with one more slot ('对陆+1':
//    the slot whose item is no night-attack gun of a cruiser, seaplane in a plane slot, routing / transport gear, damage control
//    or routing radar, chosen by the engine value of the joint pick -- a destroyer's gun too: 1 gun + 2 items, 0 guns + 3 items),
//    with one fewer when she holds two or more ('对陆-1': the item adding least -> the best free main gun of her class, else a radar);
//  - the fleet's anti-installation items re-distributed between the ships ('对陆舰队重配', AI.fleetAntiInstallAssign);
//  the free items exclude the land bases' planes; on maps whose router counts landing craft (checksDaihatsu) landing craft /
//  amphibious tanks never move. Each a fresh candidate; the polish's samples and the z >= 2.5 confirmation decide (only-better).
const POLISH_SIDE_ANTI_INSTALL = {
  key: 'antiInstall', label: '对陆装备', keep: [3, 2, 1],
  on: (constraints, ctx) => constraints.polishAntiInstall !== false && !!ctx.features.hasInstallation && !ctx.features.isPureASWMap && ctx.objective !== 'tp',
  gen: (cand, ctx) => polishAntiInstallMoves(cand, ctx),
};
function polishAntiInstallMoves(cand, ctx) {
  const f = ctx.features || {};
  if (!f.hasInstallation || f.isPureASWMap || ctx.objective === 'tp') return [];
  const memo = ctx.memo || {};
  if (!memo.aiTargets) memo.aiTargets = f.aiTargets || AI.installTargets(ctx.mapDef, { hqLevel: ctx.hqLevel, gaugePhase: ctx.gaugePhase, gaugeLeft: ctx.gaugeLeft, ...(f.aiTargetNodes ? { nodes: f.aiTargetNodes } : {}) });
  const targets = memo.aiTargets;
  if (!targets.list.length) return [];
  const pool = ctx.pool;
  const used = getUsedPoolIds(cand);
  for (const pid of EA.lbasReservedIds(cand)) used.add(pid);
  const vctx = { targets, exJoint: ctx.exJoint, used, noLC: !!f.checksDaihatsu, checksRadars: !!f.checksRadars, minRe: 1,
    shell: (ctx.constraints || {}).polishAntiInstallShell !== false }; // (Wave 114b: 三式弾 slots take part)
  const out = [];
  const seen = new Set([candidateSignature(cand, pool)]);
  const names = (ids) => ids.map((p) => (p != null ? pool[p].name : '空')).join('/');
  let n = 0;
  const push = (c, desc, si) => {
    const sig = candidateSignature(c, pool);
    if (seen.has(sig)) return;
    seen.add(sig);
    out.push({ cand: c, desc, si, k: n++, pid: -1 });
  };
  cand.slots.forEach((sl, si) => {
    for (const v of aiShipVariants(cand, si, pool, { ...vctx, kinds: ['re', 'plus', 'minus'] })) {
      push(v.cand, `终选${v.tag}:${sl.ship.name}→${names(v.cand.slots[si].equipIds)}`, `ai${si}`);
    }
  });
  const fl = aiFleetVariant(cand, pool, vctx);
  if (fl) push(fl.cand, `终选对陆舰队重配:${fl.ships.join('、')}`, 'aiF');
  return out;
}
// §92 C: the per-slot category of Stage 3 (engine picker) and its score: the item's engine value in slot k of ship si beside her other items
const AI_COMBO_SLOT_TAG = '对陆组合格';
function aiSlotScore(cand, si, k, pool, features) {
  const sl = cand.slots[si];
  const items = sl.equipIds.map((p) => (p != null ? pool[p] : null));
  const ex = candExItem(sl, pool, !!features.exJoint);
  return (e) => {
    const a = items.slice();
    a[k] = e;
    return AI.aiValue(sl.ship, a, ex, features.aiTargets);
  };
}
// §92 C: ship si's anti-installation variants (fresh candidates) -- kinds 're' (her anti-installation slots re-picked; at least minRe
// of them), 'plus' (one more slot), 'minus' (one fewer: two or more held) -- returned only when the loadout differs. opts: { targets,
// exJoint, used (pool ids not available; default the candidate's), noLC (landing craft / amphibious tanks stay), checksRadars,
// minRe }. Returns [{ cand, tag, kind }].
const AI_KEEP_T2 = new Set([ETYPE.DRUM, ETYPE.DAMCON, ETYPE.TURBINE, ETYPE.REPAIR_FACILITY, ETYPE.COMMAND_FACILITY]);
function aiShipVariants(cand, si, pool, opts) {
  const sl = cand.slots[si];
  const s = sl.ship;
  const out = [];
  if (!s || isCarrier(s) || EA.SUB_STYPES.has(s.stype) || EA.AUX_FALLBACK_STYPES.has(s.stype)) return out;
  const targets = opts.targets;
  if (!targets || !targets.list || !targets.list.length) return out;
  const kinds = opts.kinds || ['re'];
  const aiOk = (e) => !!e && AI.isAiItem(e) && !(opts.noLC && (e.type2 === ETYPE.LANDING_CRAFT || e.type2 === ETYPE.AMP_TANK));
  const items = sl.equipIds.map((p) => (p != null ? pool[p] : null));
  const exItem = candExItem(sl, pool, opts.exJoint !== false);
  const aiSlots = [];
  items.forEach((e, k) => { if (aiOk(e) && (opts.shell || e.type2 !== ETYPE.TYPE3_SHELL)) aiSlots.push(k); });
  if (!aiSlots.length) return out;
  const used = opts.used || getUsedPoolIds(cand);
  const pidOf = new Map();
  const free = [];
  for (let pid = 0; pid < pool.length; pid++) {
    const e = pool[pid];
    if (used.has(pid) || !aiOk(e) || !canEquipMaster(s, e)) continue;
    pidOf.set(e, pid);
    free.push(e);
  }
  const own = aiSlots.map((k) => { pidOf.set(items[k], sl.equipIds[k]); return items[k]; });
  const pick = (slots, arr = items) => AI.pickAntiInstallCombo(s, arr, slots, [...own, ...free], targets, { exItem, minGain: -Infinity });
  const msKey = (ids) => ids.filter((p) => p != null).map((p) => `${pool[p].id}.${pool[p].lv || 0}`).sort().join(',');
  const make = (ids, tag, kind) => {
    if (msKey(ids) === msKey(sl.equipIds) && ids.every((p, k) => (p != null) === (sl.equipIds[k] != null))) return;
    const c = cloneCandidate(cand);
    c.slots[si].equipIds = ids;
    out.push({ cand: c, tag, kind });
  };
  const withPicks = (slots, r) => {
    const ids = sl.equipIds.slice();
    slots.forEach((k, j) => { ids[k] = r.picks[j] ? pidOf.get(r.picks[j]) : null; });
    return ids;
  };
  if (kinds.includes('re') && aiSlots.length >= (opts.minRe || 1)) {
    const r = pick(aiSlots);
    if (r && r.picks.every(Boolean)) make(withPicks(aiSlots, r), '对陆重配', 're');
  }
  if (kinds.includes('plus')) {
    const gunsNow = items.filter((e) => e && RADAR_MOVE_GUN_T2.has(e.type2)).length;
    let best = null;
    items.forEach((e, k) => {
      if (aiSlots.includes(k) || (e && (aiOk(e) || TR.isTpItem(e) || AI_KEEP_T2.has(e.type2) || isDamcon(e) || e.type2 === ETYPE.LANDING_CRAFT || e.type2 === ETYPE.AMP_TANK))) return;
      if (e && ((s.slotPlanes || [])[k] || 0) > 0 && isAnyPlane(e)) return; // (a plane in a plane slot)
      if (e && opts.checksRadars && isRadar(e)) return; // (routing radar)
      if (e && RADAR_MOVE_GUN_T2.has(e.type2) && s.stype !== STYPE.DD && s.stype !== STYPE.DE && gunsNow <= 2) return; // (a cruiser's night-attack guns)
      const r = pick([...aiSlots, k]);
      if (!r || !r.picks.every(Boolean)) return;
      const lo = e ? EA.genericKindScore(s, e) : -1e9;
      if (!best || r.v > best.r.v + 1e-9 || (Math.abs(r.v - best.r.v) <= 1e-9 && lo < best.lo)) best = { k, r, lo };
    });
    if (best) make(withPicks([...aiSlots, best.k], best.r), '对陆+1', 'plus');
  }
  if (kinds.includes('minus') && aiSlots.length >= 2) {
    let worst = null;
    for (const k of aiSlots) {
      const a = items.slice();
      a[k] = null;
      const v = AI.aiValue(s, a, exItem, targets);
      if (!worst || v > worst.v + 1e-9) worst = { k, v };
    }
    const k = worst.k;
    const usedM = new Set(used);
    sl.equipIds.forEach((p, kk) => { if (p != null && kk !== k) usedM.add(p); });
    const gunT2 = isBB(s) ? ETYPE.LARGE_GUN : (s.stype === STYPE.DD || s.stype === STYPE.DE) ? ETYPE.SMALL_GUN : ETYPE.MEDIUM_GUN;
    let rep = findBestUnused(pool, usedM, s, (e) => e.type2 === gunT2, (e) => EA.genericKindScore(s, e), k);
    if (rep < 0) rep = findBestUnused(pool, usedM, s, isRadar, (e) => EA.genericKindScore(s, e), k);
    if (rep >= 0) {
      const ids = sl.equipIds.slice();
      ids[k] = rep;
      make(ids, '对陆-1', 'minus');
    }
  }
  return out;
}
// §92 C: the fleet's anti-installation items re-distributed (AI.fleetAntiInstallAssign over the ships' anti-installation slots; 三式弾
// slots only with opts.shell -- Wave 114b, the final polish; opts.extraSlots: Map si -> [k] of further slots, empty ones included --
// Wave 115) -> { cand, ships } or null when nothing changes
function aiFleetVariant(cand, pool, opts) {
  const targets = opts.targets;
  const aiOk = (e) => !!e && AI.isAiItem(e) && !(opts.noLC && (e.type2 === ETYPE.LANDING_CRAFT || e.type2 === ETYPE.AMP_TANK));
  const used = opts.used || getUsedPoolIds(cand);
  const pidOf = new Map();
  const entries = [];
  cand.slots.forEach((sl, si) => {
    const s = sl.ship;
    if (isCarrier(s) || EA.SUB_STYPES.has(s.stype) || EA.AUX_FALLBACK_STYPES.has(s.stype)) return;
    const arr = sl.equipIds.map((p) => (p != null ? pool[p] : null));
    const slots = [];
    arr.forEach((e, k) => { if (aiOk(e) && (opts.shell || e.type2 !== ETYPE.TYPE3_SHELL)) { slots.push(k); pidOf.set(e, sl.equipIds[k]); } });
    if (opts.extraSlots && opts.extraSlots.has(si)) for (const k of opts.extraSlots.get(si)) if (!slots.includes(k)) slots.push(k); // (Wave 115: slots a swap-in hull emptied)
    if (slots.length) entries.push({ si, ship: s, arr, slots, exItem: candExItem(sl, pool, opts.exJoint !== false) });
  });
  if (entries.length < 2) return null;
  const free = [];
  for (let pid = 0; pid < pool.length; pid++) if (!used.has(pid) && aiOk(pool[pid])) { pidOf.set(pool[pid], pid); free.push(pool[pid]); }
  const r = AI.fleetAntiInstallAssign(entries, free, targets, { minGain: -Infinity });
  if (!r.changed || !(r.v > r.v0 + 1e-9)) return null;
  const c = cloneCandidate(cand);
  const ships = [];
  entries.forEach((x, i) => {
    const ids = c.slots[x.si].equipIds;
    let ch = false;
    for (const k of x.slots) {
      const p = r.arrs[i][k] ? pidOf.get(r.arrs[i][k]) : null;
      if (p !== ids[k]) { ids[k] = p; ch = true; }
    }
    if (ch) ships.push(x.ship.name);
  });
  return ships.length ? { cand: c, ships } : null;
}

// -- §92 D: side group 'xfer' (cross-ship item transfers; constraints.polishCrossSwap: false = none) --
const POLISH_SIDE_XFER = {
  key: 'xfer', label: '跨舰装备互换', keep: [3, 2, 1],
  on: (constraints, ctx) => constraints.polishCrossSwap !== false,
  gen: (cand, ctx) => polishXferMoves(cand, ctx),
};
function polishXferMoves(cand, ctx) { // (§92 D)
  return crossSwapMoves(cand, ctx.pool, { exJoint: ctx.exJoint, exCtx: ctx.exCtx(cand), touch: xferTouchOf(cand, ctx), ...((ctx.constraints || {}).nightCvFirst === false ? { nightCv: false } : {}) });
}
// §95-1 (geminireview3 §95-1; constraints.xferTouch: false = none): the touch term of the cross-ship transfers -- the plan's
// active touch (activeTouchOf) when a touch flagship is aboard, else null (the benchmark ports: no touch flagship, no change)
function xferTouchOf(cand, ctx) {
  if ((ctx.constraints || {}).xferTouch === false || !cand.slots.some((sl) => SA.isTouchFlagship(sl.ship))) return null;
  const t = activeTouchOf(cand, ctx.pool, ctx.features);
  return t ? { kind: t.kind, ships: t.ships } : null;
}
// §92-7 / §92-8 item 2 (geminireview3): one item handed from a ship to another, two slots changing at once -- the same item is
// worth more on another hull, and as two moves (free the item, give it to the other ship) each step alone is judged neutral or
// worse. Stage 3's cross-ship swap (op 'xswap', main slots only) is opt-in (stage3CrossSwap) and no move touched two ex slots:
// a 412 a battleship's ex slot took (5-3 / 6-5) stayed there. xferProposals lists:
//  - main <-> main: two ships' items of one class (xswapClass: as Stage 3's xswap) trade places (canEquipInSlot both ways,
//    plane slots for planes); kept only when the trade is ship-dependent -- dFit (the visible / fit bonuses of the items on the two
//    hulls: calcEquipFitScoreBonus) or dEff (XFER_EFFECTS: the hull-dependent engine effects) is non-zero; a pure stat / star
//    difference stays with the opt-in xswap;
//  - ex <-> ex (joint ex mode, both ex slots opened and tracked): the two ex items trade places (EA.exItemAllowed both ways); one
//    side may be empty -- the item moves and the emptied ex slot takes the best free item (pickExPid);
//  - ex <-> main: a ship's ex item and another ship's main-slot item of the same class trade places.
// Priority = dEx (EA.exSlotScore of the ex slots, new - old) + dFit + 100 dEff, only > 0; sorted (ties: ship / slot order).
// §95-1 (geminireview3 §95-1; opts.touch = { kind, ships }: the plan's active touch, xferTouchOf): + XFER_TOUCH_W dT, dT = the
// change of the engine's static touch value (touchGearValue, gearOnly) the two slots' trade makes, and a trade with dT != 0 is
// ship-dependent -- 金剛丙 <-> 筑摩 (32号: Kongou rate term A), 大和 <-> 伊勢 (460 / 142: the 二重 x1.1, main or ex slot), Colorado
// <-> 吹雪 (SG後期) become one cross-ship trade. Without opts.touch (no touch flagship aboard / no active touch) nothing changes.
// Each proposal: { kind: 'mm' | 'xx' | 'xm', i, j, k, l (ex = -1), edits: [[si, k | 'ex', pid]], base: [[si, slot signature]],
// prio, desc } -- applyXfer re-validates it against a candidate (both slots unchanged, the refill still free).
// opts: { exJoint, exCtx (the ex-slot context: exCtxOfCand), legs: 'ex' = the ex legs only, si: only the legs through ship si's ex
// slot (an ex <-> ex pair under its lower ship), only: (e) => bool -- a pair qualifies when one of its items passes, touch }.
const XFER_POLISH_MAX = 12;
const XFER_TOUCH_W = 100; // (one unit of static touch value ~ the 金剛丙 flagship's radar term: rate +30% x ~5 shot power, 1.5)
// (Wave 26 / 42 xswap classes, Stage 3 op 'xswap' too: same type2, radars pooled, every seaplane kind one class, sonar + large
// sonar one; speed gear / NOAP / damecon never move -- routing counts and speed stay)
function xswapClass(e) {
  if (!e || isNoapEq(e) || isDamcon(e) || e.type2 === ETYPE.TURBINE) return null;
  if (isRadar(e)) return 'radar';
  if (EA.SEAPLANE_TYPES.has(e.type2)) return 'sea';
  if (e.type2 === ETYPE.SONAR || e.type2 === ETYPE.LARGE_SONAR) return 'sonar';
  return `t${e.type2}`;
}
const xswapSig = (e) => `${e.id}.${e.lv || 0}.${e.alv || 0}`;
const xswapStat = (e) => (e.fp || 0) * 10 + (e.torp || 0) * 10 + (e.bomb || 0) * 10 + (e.aa || 0) * (e.type2 === ETYPE.FIGHTER ? 10 : 3)
  + (e.asw || 0) * 6 + (e.los || 0) * 5 + (e.acc || 0) * 5 + (e.lv || 0) * 3 + (e.alv || 0) * 6;
// Engine effects an item has on some hulls only (one point each; the touch gear is the dT term below, §95-1):
const XFER_EFFECTS = [
  // 水雷戦隊 熟練見張員: night cut-in term +8 on DD / CL / CLT only (combat.js calcNightLookoutBonus); DD 魚魚水 / 魚水桶
  // (rollDDNightSpecialCI)
  { tag: 'torpSqdLookout', on: (s, e) => e.id === TORP_SQD_LOOKOUT_ID && EA.TORP_SQD_STYPES.has(s.stype) },
  // a surface radar (LoS >= 5) on a destroyer: 主魚電 / 魚見電 (rollDDNightSpecialCI), night evasion +10 with a lookout
  // (combat.js night evasion: DD with lookout + surface radar)
  { tag: 'ddSurfRadar', on: (s, e) => s.stype === STYPE.DD && isRadar(e) && (e.los || 0) >= 5 },
  // any lookout on a destroyer: 魚見電, the night evasion +10 with a surface radar
  { tag: 'ddLookout', on: (s, e) => s.stype === STYPE.DD && e.type2 === ETYPE.LOOKOUT },
  // (geminireview3 §102-3) a night plane on a carrier that attacks at night with it (night = EA.nightCapable of the ship with her gear):
  // 加賀改二's TBM-3W+3S <-> Saratoga Mk.II's 流星改
  { tag: 'nightPlane', on: (s, e, night) => !!night && isNightPlaneEq(e) },
];
function xferEff(ship, e, night = false) {
  if (!ship || !e) return 0;
  let n = 0;
  for (const x of XFER_EFFECTS) if (x.on(ship, e, night)) n++;
  return n;
}
const xferFit = (ship, e) => (ship && e ? calcEquipFitScoreBonus(ship, e) : 0);
const xferSlotSig = (sl) => `${sl.equipIds.join(',')}|${sl.exEquipPoolId ?? ''}`;
function xferProposals(cand, pool, opts = {}) {
  const exJoint = !!opts.exJoint;
  const exCtx = opts.exCtx || {};
  const onlyEx = opts.legs === 'ex';
  const siOnly = opts.si != null ? opts.si : null;
  const only = typeof opts.only === 'function' ? opts.only : null;
  const n = cand.slots.length;
  const props = [];
  const seen = new Set();
  const planes = (sl, k) => (sl.ship.slotPlanes || [])[k] || 0;
  const nm = (e) => (e ? e.name : '空');
  const touch = opts.touch && opts.touch.kind ? opts.touch : null; // (§95-1)
  const tBase = touch ? touchGearValue(touch.ships, touch.kind) : 0;
  const touchDelta = (edits) => {
    const order = touch.ships.slice();
    for (const [si, k, pid] of edits) {
      const e = pid != null ? pool[pid] : null;
      order[si] = k === 'ex' ? { ...order[si], exEquip: e } : { ...order[si], equips: order[si].equips.map((y, q) => (q === k ? e : y)) };
    }
    return touchGearValue(order, touch.kind) - tBase;
  };
  // (dFit, dEff, dEx of changes [ship, old item, new item, ex slot?, the ship's main slots (ex changes)]; dT of the edits. geminireview3
  // §101-5: the ex score sees the main slots -- a lookout her main slots already give is worth its stats only, as in every ex pick, §96-1)
  const nightOf = new Map(opts.nightCv === false ? [] : cand.slots.map((sl) => [sl.ship, isCarrier(sl.ship) && EA.nightCapable(sl.ship, sl.equipIds.map((p) => (p != null ? pool[p] : null)))])); // (§102-3; NOAP never moves here)
  const push = (p, chg, items) => {
    if (only && !items.some((e) => e && only(e))) return;
    let f = 0, x = 0, ex = 0;
    for (const [s, a, b, isEx, mainIds] of chg) {
      f += xferFit(s, b) - xferFit(s, a);
      x += xferEff(s, b, nightOf.get(s)) - xferEff(s, a, nightOf.get(s));
      if (!isEx) continue;
      const xCtx = { ...exCtx, mainItems: mainIds.map((p) => (p != null ? pool[p] : null)) };
      ex += (b ? EA.exSlotScore(s, b, xCtx) : 0) - (a ? EA.exSlotScore(s, a, xCtx) : 0);
    }
    const dT = touch ? touchDelta(p.edits) : 0;
    if (Math.abs(f) < 1e-9 && x === 0 && !(Math.abs(dT) > 1e-9)) return; // (not ship-dependent)
    const prio = ex + f + 100 * x + XFER_TOUCH_W * dT;
    if (!(prio > 1e-9)) return;
    props.push({ ...p, prio });
  };
  if (!onlyEx && siOnly == null) {
    for (let i = 0; i < n; i++) {
      for (let j = i + 1; j < n; j++) {
        const A = cand.slots[i], B = cand.slots[j];
        for (let k = 0; k < A.equipIds.length; k++) {
          for (let l = 0; l < B.equipIds.length; l++) {
            const pa = A.equipIds[k], pb = B.equipIds[l];
            if (pa == null || pb == null) continue;
            const ea = pool[pa], eb = pool[pb];
            const ca = xswapClass(ea);
            if (!ca || ca !== xswapClass(eb) || xswapSig(ea) === xswapSig(eb)) continue;
            if (!canEquipInSlot(A.ship, eb, k) || !canEquipInSlot(B.ship, ea, l)) continue;
            if (isAircraftEq(ea) && (planes(A, k) === 0 || planes(B, l) === 0)) continue;
            const key = `${A.ship.rosterId}:${xswapSig(ea)}|${B.ship.rosterId}:${xswapSig(eb)}${isAircraftEq(ea) ? `@${k},${l}` : ''}`;
            if (seen.has(key)) continue;
            seen.add(key);
            push({ kind: 'mm', i, j, k, l, edits: [[i, k, pb], [j, l, pa]], base: [[i, xferSlotSig(A)], [j, xferSlotSig(B)]],
              desc: `${A.ship.name}格${k + 1}⇄${B.ship.name}格${l + 1}(${ea.name}↔${eb.name})` }, [[A.ship, ea, eb, false], [B.ship, eb, ea, false]], [ea, eb]);
          }
        }
      }
    }
  }
  if (exJoint) {
    const exOk = cand.slots.map((sl) => EA.exSlotOpened(sl.ship) && !(sl.ship.exEquip && sl.ship.exEquip.id && !pool.some((e) => e.id === sl.ship.exEquip.id)));
    let used = null;
    const usedOf = () => {
      if (!used) { used = getUsedPoolIds(cand); for (const pid of EA.lbasReservedIds(cand)) used.add(pid); }
      return used;
    };
    // ex <-> ex
    for (let i = 0; i < n; i++) {
      for (let j = i + 1; j < n; j++) {
        if (!exOk[i] || !exOk[j] || (siOnly != null && siOnly !== i)) continue;
        const A = cand.slots[i], B = cand.slots[j];
        const xa = A.exEquipPoolId, xb = B.exEquipPoolId;
        if (xa == null && xb == null) continue;
        const ea = xa != null ? pool[xa] : null, eb = xb != null ? pool[xb] : null;
        if ((ea && !xswapClass(ea)) || (eb && !xswapClass(eb)) || (ea && eb && xswapSig(ea) === xswapSig(eb))) continue;
        if ((ea && !EA.exItemAllowed(B.ship, ea, exCtx)) || (eb && !EA.exItemAllowed(A.ship, eb, exCtx))) continue;
        // (an emptied ex slot takes the best free item, as an empty one would)
        const na = xb != null ? xb : pickExPid(A.ship, pool, usedOf(), exCtx, otherShipsOf(cand, i), A.equipIds);
        const nb = xa != null ? xa : pickExPid(B.ship, pool, usedOf(), exCtx, otherShipsOf(cand, j), B.equipIds);
        const ena = na != null ? pool[na] : null, enb = nb != null ? pool[nb] : null;
        const key = `xx:${A.ship.rosterId}:${ea ? xswapSig(ea) : '-'}>${ena ? xswapSig(ena) : '-'}|${B.ship.rosterId}:${eb ? xswapSig(eb) : '-'}>${enb ? xswapSig(enb) : '-'}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const refill = (xb == null && ena) ? `, ${A.ship.name}补强→${ena.name}` : (xa == null && enb) ? `, ${B.ship.name}补强→${enb.name}` : '';
        push({ kind: 'xx', i, j, k: -1, l: -1, edits: [[i, 'ex', na], [j, 'ex', nb]], base: [[i, xferSlotSig(A)], [j, xferSlotSig(B)]],
          desc: `${A.ship.name}补强⇄${B.ship.name}补强(${nm(ea)}↔${nm(eb)})${refill}` }, [[A.ship, ea, ena, true, A.equipIds], [B.ship, eb, enb, true, B.equipIds]], [ea, eb, ena, enb]);
      }
    }
    // ex (ship i) <-> main (ship j)
    for (let i = 0; i < n; i++) {
      const A = cand.slots[i];
      const xa = A.exEquipPoolId;
      if (!exOk[i] || xa == null || (siOnly != null && siOnly !== i)) continue;
      const ea = pool[xa];
      const ca = xswapClass(ea);
      if (!ca || isAircraftEq(ea)) continue;
      for (let j = 0; j < n; j++) {
        if (j === i) continue;
        const B = cand.slots[j];
        for (let l = 0; l < B.equipIds.length; l++) {
          const pb = B.equipIds[l];
          if (pb == null) continue;
          const eb = pool[pb];
          if (xswapClass(eb) !== ca || xswapSig(ea) === xswapSig(eb)) continue;
          if (!EA.exItemAllowed(A.ship, eb, exCtx) || !canEquipInSlot(B.ship, ea, l) || (isCarrier(B.ship) && planes(B, l) > 0)) continue;
          const key = `xm:${A.ship.rosterId}:${xswapSig(ea)}|${B.ship.rosterId}:${xswapSig(eb)}`;
          if (seen.has(key)) continue;
          seen.add(key);
          push({ kind: 'xm', i, j, k: -1, l, edits: [[i, 'ex', pb], [j, l, xa]], base: [[i, xferSlotSig(A)], [j, xferSlotSig(B)]],
            desc: `${A.ship.name}补强⇄${B.ship.name}格${l + 1}(${ea.name}↔${eb.name})` }, [[A.ship, ea, eb, true, A.equipIds], [B.ship, eb, ea, false]], [ea, eb]);
        }
      }
    }
  }
  props.sort((x, y) => y.prio - x.prio || x.i - y.i || x.j - y.j || x.k - y.k || x.l - y.l);
  return props;
}
// Apply proposal p to a clone of cand (null when one of its two slots changed since p was made or its refill is taken)
function applyXfer(cand, pool, p) {
  const own = new Set();
  for (const [si, sig] of p.base) {
    const sl = cand.slots[si];
    if (!sl || xferSlotSig(sl) !== sig) return null;
    for (const q of sl.equipIds) if (q != null) own.add(q);
    if (sl.exEquipPoolId != null) own.add(sl.exEquipPoolId);
  }
  const used = getUsedPoolIds(cand);
  for (const [, , pid] of p.edits) if (pid != null && used.has(pid) && !own.has(pid)) return null;
  const next = cloneCandidate(cand);
  for (const [si, k, pid] of p.edits) {
    const sl = next.slots[si];
    if (k === 'ex') {
      sl.exEquipPoolId = pid != null ? pid : null;
      sl.exEquipAdded = pid != null && !EA.samePortItem(sl.ship, pool[pid]);
    } else sl.equipIds[k] = pid;
  }
  return next;
}
// The polish's cross-ship transfers (side group 'xfer'): the first opts.max (XFER_POLISH_MAX) proposals as candidates
function crossSwapMoves(cand, pool, opts = {}) {
  const max = opts.max != null ? opts.max : XFER_POLISH_MAX;
  const out = [];
  for (const p of xferProposals(cand, pool, opts)) {
    if (out.length >= max) break;
    const c = applyXfer(cand, pool, p);
    if (!c) continue;
    out.push({ cand: c, desc: `终选跨舰:${p.desc}`, si: `xf${p.kind}${p.i}.${p.j}`, k: p.l, pid: 0, prio: p.prio });
  }
  return out;
}
// Stage 3 (§92-7): the ex legs through ship si's ex slot, for the items whose engine value depends on the hull and that an ex slot
// holds (XFER_HULL_EX_IDS: 412) -- [] on a fleet without one. constraints.stage3ExTransfer: false = none.
const XFER_HULL_EX_IDS = new Set([TORP_SQD_LOOKOUT_ID]);
function exTransferList(cand, si, pool, exCtx) {
  const hull = (e) => !!e && XFER_HULL_EX_IDS.has(e.id);
  if (!cand.slots.some((sl) => hull(sl.exEquipPoolId != null ? pool[sl.exEquipPoolId] : null) || sl.equipIds.some((q) => q != null && hull(pool[q])))) return [];
  return xferProposals(cand, pool, { exJoint: true, exCtx, legs: 'ex', si, only: hull }).slice(0, XFER_POLISH_MAX);
}

// -- §92 D: side group 'order' (same-type order swaps; constraints.polishOrderAll: false or --lock-order = none) --
const POLISH_SIDE_ORDER = {
  key: 'order', label: '同舰种顺位', keep: [2, 1, 1],
  on: (constraints, ctx) => constraints.polishOrderAll !== false && !ctx.lockOrder,
  gen: (cand, ctx) => polishOrderMoves(cand, ctx),
};
function polishOrderMoves(cand, ctx) { // (§92 D)
  if (ctx.lockOrder) return [];
  return orderSideMoves(cand).filter((mv) => ctx.fleetOk(mv.cand.slots.map((sl) => sl.ship)));
}
// §92-8 item 1 (geminireview3): Stage 3's turn-order operator (op 'order') skips two ships of one type in the middle places --
// the pairs a < b of places 2 .. n-1 (0-based 1 .. n-2) with the same ship type (only the last place is tried for them). Their order
// still matters: the touches fire from given places (Nelson Touch #1 / #3 / #5: specialAttacks matchNelson; 長門 / 陸奥 #2, Colorado
// #2 / #3, 大和 #2 (/ #3)), shelling and night battle go by place, 警戒陣 splits the fleet. orderSideMoves lists exactly those
// pairs, one candidate each (the polish's side group 'order'; Stage 3 tries them itself on a touch fleet: orderTouchFleet).
function orderSideMoves(cand) {
  const out = [];
  const n = cand.slots.length;
  for (let a = 1; a < n - 1; a++) {
    for (let b = a + 1; b <= n - 2; b++) {
      if (cand.slots[a].ship.stype !== cand.slots[b].ship.stype) continue;
      const c = cloneCandidate(cand);
      const t = c.slots[a]; c.slots[a] = c.slots[b]; c.slots[b] = t;
      out.push({ cand: c, desc: `终选顺位:${c.slots[a].ship.name}↔${c.slots[b].ship.name}`, si: `or${a}.${b}`, k: 0, pid: 0 });
    }
  }
  return out;
}
// (does the plan's order allow a flagship touch statically? specialAttacks.staticTouchSetups: [] unless #1 is a touch flagship)
function orderTouchFleet(cand, pool, exJoint) {
  return require('../rules/specialAttacks').staticTouchSetups(candShipsWithGear(cand, pool, exJoint)).length > 0;
}

// -- Wave 111b (§94 root-cause study, proposal 2): side group 'cxfer' (coupled transfers with a back-fill; constraints.polishCoupledXfer:
// false = none) --
// A night auxiliary (lookout, searchlight, star shell, night recon) one ship holds can be worth more on another ship, and the slot
// it leaves worth more with an item of another kind than with a second copy of it. live 5-6-2 (Wave 111 root-cause study, the
// frozen 2026-12-08 port): the lookout in 吹雪改's ex slot given to Johnston 改's lookout + torpedo kit, 91 式高射装置 in the ex
// slot, is +0.64pp boss S (z 5.4, 30000 paired trials) -- the kit with a spare lookout is +0.16 (reach -3.3) and the ex-slot change
// alone breaks the LoS route; fixture 7-5-2 (the runner-up roster): the lookout 雪風改 -> 吹雪改 with a searchlight in 雪風改's slot,
// +0.83pp (z 15). Each half alone is neutral or worse, so no single move reaches them. coupledXferMoves lists
//  (i) takes: a candidate of the pass's main list (ctx.mainVars: Stage 3's neighbourhood, the night auxiliaries, the redos) that
//      gives a ship a free night auxiliary while a teammate holds one of that kind in a slot the move leaves alone -- the teammate's
//      copy goes to the ship instead and the teammate's slot takes its refill (below); at most COUPLED_XFER.takeMax;
//  (ii) moves: a held night auxiliary to another ship that holds none of its kind -- into that ship's least-worth main slot
//      (EA.genericKindScore, an empty slot first; nightAuxMoves' fits) or its ex slot (joint ex mode, EA.exItemAllowed) --, the
//      vacated slot refilled with the best free legal item of another kind (main: EA.genericKindScore, ex: pickExPid), the best free
//      night auxiliary of another kind, or the item the receiving slot gave up -- each where legal and different;
// COUPLED_XFER.max in all, takes first. Routing / TP gear never moves (nightAuxMoves' kept). Union polish only (ownStage4).
const COUPLED_XFER = Object.freeze({ max: 24, takeMax: 12 });
const POLISH_SIDE_CXFER = {
  key: 'cxfer', label: '跨舰转移补位', keep: [3, 2, 1], ownStage4: true,
  on: (constraints) => constraints.polishCoupledXfer !== false,
  gen: (cand, ctx) => coupledXferMoves(cand, ctx.pool, { exJoint: ctx.exJoint, exCtx: ctx.exCtx(cand), mainVars: ctx.mainVars || [] }),
};
function coupledXferMoves(cand, pool, opts = {}) {
  const out = [];
  const exJoint = !!opts.exJoint;
  const exCtx = opts.exCtx || {};
  const max = opts.max != null ? opts.max : COUPLED_XFER.max;
  const takeMax = opts.takeMax != null ? opts.takeMax : COUPLED_XFER.takeMax;
  const planes = (sl, k) => (sl.ship.slotPlanes || [])[k] || 0;
  const kept = (e) => TR.isTpItem(e) || RADAR_MOVE_PROTECT_T2.has(e.type2);
  const fits = (sl, k, it) => canEquipInSlot(sl.ship, it, k) && !(isCarrier(sl.ship) && planes(sl, k) > 0) && !(isAircraftEq(it) && planes(sl, k) <= 0);
  const auxScore = (e) => (e.id === TORP_SQD_LOOKOUT_ID ? 300 : 0) + (e.acc || 0) * 10 + (e.los || 0) * 5; // (Op 5's order)
  const kindOf = (e) => (e ? NIGHT_AUX_KINDS.find((a) => a.pred(e)) || null : null);
  const pidAt = (sl, k) => (k === 'ex' ? sl.exEquipPoolId : sl.equipIds[k]);
  const setAt = (sl, k, pid) => {
    if (k === 'ex') { sl.exEquipPoolId = pid != null ? pid : null; sl.exEquipAdded = pid != null && !EA.samePortItem(sl.ship, pool[pid]); } else sl.equipIds[k] = pid;
  };
  const exLegal = (sl, e) => exJoint && EA.exSlotOpened(sl.ship) && !!e && EA.exItemAllowed(sl.ship, e, exCtx);
  const usedOf = (c) => { const u = getUsedPoolIds(c); for (const pid of EA.lbasReservedIds(c)) u.add(pid); return u; };
  const nm = (p) => (p != null ? pool[p].name : '空');
  const slotTxt = (sl, k) => `${sl.ship.name}${k === 'ex' ? '补强' : `格${k + 1}`}`;
  // the refills of slot k of ship si in c (that slot already cleared): pids, best first, legal, of another kind than aux
  const refillsOf = (c, si, k, aux, gaveUp) => {
    const sl = c.slots[si];
    const used = usedOf(c);
    const res = [];
    if (k === 'ex') {
      if (!exJoint || !EA.exSlotOpened(sl.ship)) return res;
      const u2 = new Set(used);
      for (let pid = 0; pid < pool.length; pid++) if (!used.has(pid) && aux.pred(pool[pid])) u2.add(pid);
      const p = pickExPid(sl.ship, pool, u2, exCtx, otherShipsOf(c, si), sl.equipIds);
      if (p != null) res.push(p);
      let q = -1, qs = -1e9;
      for (let pid = 0; pid < pool.length; pid++) {
        const e = pool[pid], a2 = kindOf(e);
        if (used.has(pid) || !a2 || a2 === aux || !exLegal(sl, e)) continue;
        if (auxScore(e) > qs) { qs = auxScore(e); q = pid; }
      }
      if (q >= 0 && !res.includes(q)) res.push(q);
      if (gaveUp != null && !used.has(gaveUp) && !aux.pred(pool[gaveUp]) && exLegal(sl, pool[gaveUp]) && !res.includes(gaveUp)) res.push(gaveUp);
      return res;
    }
    const okIt = (e) => !aux.pred(e) && !kept(e) && !isNoapEq(e) && !isDamcon(e) && fits(sl, k, e);
    const p = findBestUnused(pool, used, sl.ship, okIt, (e) => EA.genericKindScore(sl.ship, e), k);
    if (p >= 0) res.push(p);
    const q = findBestUnused(pool, used, sl.ship, (e) => { const a2 = kindOf(e); return !!a2 && a2 !== aux && fits(sl, k, e); }, auxScore, k);
    if (q >= 0 && !res.includes(q)) res.push(q);
    if (gaveUp != null && !used.has(gaveUp) && okIt(pool[gaveUp]) && !res.includes(gaveUp)) res.push(gaveUp);
    return res;
  };
  const seen = new Set();
  const keyOf = (c) => c.slots.map((sl) => `${sl.ship.rosterId}[${sl.equipIds.map((p) => (p == null ? 'x' : `${pool[p].id}.${pool[p].lv || 0}`)).join(',')}|${sl.exEquipPoolId == null ? '' : `${pool[sl.exEquipPoolId].id}.${pool[sl.exEquipPoolId].lv || 0}`}]`).join(';');
  seen.add(keyOf(cand));
  const push = (c, desc, si, k, pid) => {
    const key = keyOf(c);
    if (seen.has(key)) return false;
    seen.add(key);
    out.push({ cand: c, desc, si, k, pid });
    return true;
  };
  // (i) takes from the main list
  const usedW = usedOf(cand);
  const byRid = new Map(cand.slots.map((sl, si) => [sl.ship.rosterId, si]));
  let nTake = 0;
  for (const v of opts.mainVars || []) {
    if (nTake >= takeMax || out.length >= max) break;
    const c = v.cand;
    if (!c || c.slots.length !== cand.slots.length) continue;
    for (let j = 0; j < c.slots.length && nTake < takeMax; j++) {
      const slJ = c.slots[j];
      const wj = byRid.get(slJ.ship.rosterId);
      if (wj == null) continue;
      const slots = [...slJ.equipIds.map((_, k) => k), 'ex'];
      for (const t of slots) {
        const p = pidAt(slJ, t);
        if (p == null || p === pidAt(cand.slots[wj], t) || usedW.has(p)) continue; // (a free item the move gave this ship)
        const aux = kindOf(pool[p]);
        if (!aux) continue;
        for (let i = 0; i < c.slots.length && nTake < takeMax; i++) {
          if (i === j) continue;
          const slI = c.slots[i];
          const wi = byRid.get(slI.ship.rosterId);
          if (wi == null) continue;
          for (const s of [...slI.equipIds.map((_, k) => k), 'ex']) {
            const q = pidAt(slI, s);
            if (q == null || q !== pidAt(cand.slots[wi], s) || !aux.pred(pool[q])) continue; // (the teammate's copy, a slot the move left alone)
            if (t === 'ex' ? !exLegal(slJ, pool[q]) : !fits(slJ, t, pool[q])) continue;
            const n = cloneCandidate(c);
            setAt(n.slots[j], t, q);
            setAt(n.slots[i], s, null);
            const rf = refillsOf(n, i, s, aux, null)[0];
            if (rf == null) continue;
            setAt(n.slots[i], s, rf);
            if (push(n, `${(c.moves || [])[(c.moves || []).length - 1] || ''}(取${slotTxt(slI, s)}${pool[q].name},补${nm(rf)})`, `ct${i}.${j}`, t, q)) nTake++;
          }
        }
      }
    }
  }
  // (ii) moves of the held night auxiliaries
  for (const aux of [NIGHT_AUX_KINDS[3], NIGHT_AUX_KINDS[2], NIGHT_AUX_KINDS[1], NIGHT_AUX_KINDS[0]]) {
    const held = [];
    cand.slots.forEach((sl, si) => {
      sl.equipIds.forEach((pid, k) => { if (pid != null && aux.pred(pool[pid])) held.push({ si, k, pid }); });
      if (sl.exEquipPoolId != null && aux.pred(pool[sl.exEquipPoolId])) held.push({ si, k: 'ex', pid: sl.exEquipPoolId });
    });
    const holders = new Set(held.map((h) => h.si));
    for (const h of held) {
      const A = cand.slots[h.si];
      if (h.k !== 'ex' && isCarrier(A.ship) && planes(A, h.k) > 0) continue;
      const X = pool[h.pid];
      for (let j = 0; j < cand.slots.length; j++) {
        if (j === h.si || holders.has(j)) continue;
        const B = cand.slots[j];
        const targets = [];
        let bestK = -1, bestV = Infinity;
        B.equipIds.forEach((cur, k) => {
          if (!fits(B, k, X) || (cur != null && kept(pool[cur]))) return;
          const v = cur == null ? -Infinity : EA.genericKindScore(B.ship, pool[cur]);
          if (v < bestV) { bestV = v; bestK = k; }
        });
        if (bestK >= 0) targets.push(bestK);
        if (exLegal(B, X) && !(B.exEquipPoolId != null && kept(pool[B.exEquipPoolId]))) targets.push('ex');
        for (const t of targets) {
          const gaveUp = pidAt(B, t);
          const base = cloneCandidate(cand);
          setAt(base.slots[j], t, h.pid);
          setAt(base.slots[h.si], h.k, null);
          for (const rf of refillsOf(base, h.si, h.k, aux, gaveUp)) {
            if (out.length >= max) return out;
            const n = cloneCandidate(base);
            setAt(n.slots[h.si], h.k, rf);
            push(n, `终选转移补位:${X.name} ${slotTxt(A, h.k)}→${slotTxt(B, t)}, ${slotTxt(A, h.k)}←${nm(rf)}`, `cm${h.si}.${j}`, t, h.pid);
          }
        }
      }
    }
  }
  return out;
}

// -- Wave 111b (proposal 3): side group 'cross' (constraints.polishCrossover: false = none) --
// A ship of another plan transplanted with its loadout. big 7-3-1 (Wave 111 root-cause study): the winner with 妙高改 -> 最上改 and
// the 最上改 loadout of the run's own TOP #3 is +0.27pp boss S (z 2.8, 30000 paired trials; with the reference run's 最上改 loadout
// +0.47, z 5.0) -- better than both runs' #1 -- while the polish's hull swaps are same-bucket hulls, re-equipped or keeping the
// outgoing ship's items, and never offered 最上改 for 妙高改. crossoverMoves: every donor plan (ctx.crossDonors: the TOP plans and
// the duel's challengers, in the union polish) whose roster differs from the plan's by one or two ships (paired by ship type, then
// fleet order) gives one candidate per differing ship: that ship takes the outgoing ship's place with the donor's loadout (an item
// the rest of the fleet holds: a free identical copy, else no candidate) -- cross-bucket hulls included, as long as a TOP plan holds
// them. Union polish only (ownStage4).
const POLISH_SIDE_CROSS = {
  key: 'cross', label: '跨方案移植', keep: [2, 1, 1], ownStage4: true,
  on: (constraints, ctx) => constraints.polishCrossover !== false && Array.isArray(ctx.crossDonors) && ctx.crossDonors.length > 0,
  gen: (cand, ctx) => crossoverMoves(cand, ctx.pool, ctx.crossDonors).filter((mv) => ctx.fleetOk(mv.cand.slots.map((sl) => sl.ship))),
};
function crossoverMoves(cand, pool, donors, opts = {}) {
  const out = [];
  const maxDiff = opts.maxDiff != null ? opts.maxDiff : 2;
  const sig = (p) => `${pool[p].id}.${pool[p].lv || 0}.${pool[p].alv || 0}`;
  const ids = cand.slots.map((sl) => sl.ship.rosterId);
  const seen = new Set();
  for (const d of donors || []) {
    if (!d || !Array.isArray(d.slots) || d.slots.length !== cand.slots.length || d.slots.some((sl) => !sl.ship)) continue;
    const dIds = d.slots.map((sl) => sl.ship.rosterId);
    const outI = ids.map((r, i) => (dIds.includes(r) ? -1 : i)).filter((i) => i >= 0);
    const inS = d.slots.filter((sl) => !ids.includes(sl.ship.rosterId));
    if (!outI.length || outI.length > maxDiff || inS.length !== outI.length) continue;
    // pairs: the same ship type first, then fleet order
    const left = inS.slice();
    const pairs = outI.map((i) => {
      let k = left.findIndex((sl) => sl.ship.stype === cand.slots[i].ship.stype);
      if (k < 0) k = 0;
      return [i, left.splice(k, 1)[0]];
    });
    for (const [si, dsl] of pairs) {
      const c = cloneCandidate(cand);
      const used = new Set();
      c.slots.forEach((sl, i) => {
        if (i === si) return;
        for (const p of sl.equipIds) if (p != null) used.add(p);
        if (sl.exEquipPoolId != null) used.add(sl.exEquipPoolId);
      });
      for (const pid of EA.lbasReservedIds(c)) used.add(pid);
      let ok = true;
      const fix = (p) => {
        if (p == null) return null;
        if (!used.has(p)) { used.add(p); return p; }
        const q = pool.findIndex((e, i) => !used.has(i) && sig(i) === sig(p));
        if (q < 0) { ok = false; return p; }
        used.add(q);
        return q;
      };
      const eq = dsl.equipIds.map(fix);
      const ex = fix(dsl.exEquipPoolId != null ? dsl.exEquipPoolId : null);
      if (!ok) continue;
      c.slots[si] = { ship: dsl.ship, equipIds: eq, exEquipPoolId: ex, exEquipAdded: ex != null && !EA.samePortItem(dsl.ship, pool[ex]) };
      const key = `${si}:${dsl.ship.rosterId}:${eq.map((p) => (p == null ? 'x' : sig(p))).join(',')}|${ex == null ? '' : sig(ex)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ cand: c, desc: `终选移植:${cand.slots[si].ship.name}→${dsl.ship.name}(${eq.map((p) => (p != null ? pool[p].name : '空')).join('/')}${ex != null ? `|${pool[ex].name}` : ''})`, si: `cx${si}`, k: 0, pid: 0 });
    }
  }
  return out;
}

// (registry order = dedupe order and the order of the confirmed steps: the night cut-in group first, as in Wave 98)
// Wave 115 (constraints.polishSwapKit: false = none): a hull swapped in with its own kit, teammates back-filled (swapKitGen, the
// comment there). Union polish only (the context carries the generator there). Few, structural candidates: wide places in the
// halving rounds. Generated once per roster (ctx.memo.swapKitDone), and once more on a later pass when the last try ended its
// halving rounds with a finalist that was not taken (memo.swapKitRetry, set by the polish): live 5-1 seed 47 generated its 46
// candidates once, accepted none, and the 雪風改 + lookout + 533mm step (+1.43pp, z 4.75 on 30000 trials; rank 3 at 600 trials,
// rank 1 at 2400) was never offered again.
const POLISH_SIDE_SWAP_KIT = {
  key: 'swapKit', label: '换船配装', keep: [8, 3, 2], ownStage4: true,
  on: (constraints, ctx) => constraints.polishSwapKit !== false && ctx.stage === 'union' && typeof ctx.swapKitGen === 'function',
  gen: (cand, ctx) => {
    const memo = ctx.memo || {};
    const rk = cand.slots.map((sl) => sl.ship.rosterId).slice().sort((a, b) => a - b).join(',');
    if (!memo.swapKitDone) { memo.swapKitDone = new Set(); memo.swapKitRetry = memo.swapKitRetry || new Set(); memo.swapKitRetried = new Set(); }
    if (memo.swapKitDone.has(rk)) {
      if (!memo.swapKitRetry.has(rk) || memo.swapKitRetried.has(rk)) return [];
      memo.swapKitRetried.add(rk);
    }
    memo.swapKitDone.add(rk);
    memo.swapKitRetry.delete(rk);
    return ctx.swapKitGen(cand).map((x) => ({ cand: x.cand, desc: x.desc }));
  },
};
// Wave 116: four union-polish side groups and the Pass A jump (stability study, Track 6 Part C / D). On live 7-5-2 the best plans
// (2 battleship-carriers + light cruiser + 3 destroyers, boss S 13-14 %) were one cross-type hull swap away from a roster every
// seed held in its Pass A list, but no generator offered the swap (Stage 3 tries the first four buckets by generic hull score,
// the polish only the ship's own bucket), and the rocket layout that makes it pay sat on one ship only by path history.
// The generators live in optimizeGlobalForMapImpl (crossBucketGen, kitExchangeGen, surplusFillGen, aiConcGen); the union's side
// context carries them.
// constraints.polishCrossBucket (false = none): at each position the first free hull of EVERY other bucket (CROSS_BUCKET.perBucket),
// re-equipped as the Stage 3 cross-type operator does (equipSingleShipFromPool, TP gear, the radar-kept variant on whirlpool
// routes, swapKitLegal), without its reach pre-filter. Once per roster.
const CROSS_BUCKET = Object.freeze({ perBucket: 1 });
const POLISH_SIDE_CROSS_BUCKET = {
  key: 'xbucket', label: '跨舰种换船', keep: [8, 3, 2], ownStage4: true,
  on: (constraints, ctx) => constraints.polishCrossBucket !== false && ctx.stage === 'union' && typeof ctx.crossBucketGen === 'function',
  gen: (cand, ctx) => {
    const memo = ctx.memo || {};
    if (!memo.crossBucketDone) memo.crossBucketDone = new Set();
    const rk = cand.slots.map((sl) => sl.ship.rosterId).slice().sort((a, b) => a - b).join(',');
    if (memo.crossBucketDone.has(rk)) return [];
    memo.crossBucketDone.add(rk);
    return ctx.crossBucketGen(cand, ctx.curEval).map((x) => ({ cand: x.cand, desc: x.desc }));
  },
};
// constraints.polishKitExchange (false = none): two teammates of one swap class (carriers excluded) trade loadouts -- the whole
// main loadout, the weapons (KIT_EXCHANGE.weaponT2) k-th for k-th whatever their slots, or the positions (each loadout stays where
// it is). At most KIT_EXCHANGE.maxPerPlan; a pair is offered again only when one of its two ships' loadout changed since
// (memo.kitExchangeSeen). Live 7-5-3 seed 44: 吹雪改 / Johnston 改 guns <-> torpedoes, +1.53pp after the surplus lookout.
const WEAPON_T2 = Object.freeze([ETYPE.SMALL_GUN, ETYPE.MEDIUM_GUN, ETYPE.LARGE_GUN, ETYPE.SECONDARY_GUN, ETYPE.TORPEDO, ETYPE.SS_TORP]);
const KIT_EXCHANGE = Object.freeze({ maxPerPlan: 21, weaponT2: WEAPON_T2 });
const POLISH_SIDE_KIT_EXCHANGE = {
  key: 'xchg', label: '整套换装', keep: [6, 3, 2], ownStage4: true,
  on: (constraints, ctx) => constraints.polishKitExchange !== false && ctx.stage === 'union' && typeof ctx.kitExchangeGen === 'function',
  gen: (cand, ctx) => {
    const memo = ctx.memo || {};
    if (!memo.kitExchangeSeen) memo.kitExchangeSeen = new Set();
    return ctx.kitExchangeGen(cand, memo.kitExchangeSeen).map((x) => ({ cand: x.cand, desc: x.desc }));
  },
};
// constraints.polishSurplusFill (false = none): a surplus slot -- a weapon (SURPLUS_FILL.weaponT2) or an empty slot, or the only
// item of its anti-installation family on that ship, whose removal changes none of the ship's attack types (classifyNightAttack,
// the destroyer night cut-in conditions, the day spotting types with a spotter aboard) -- is offered the best free item
// (EA.commonValue) of each auxiliary family (releasedFamily of the Stage 3 classes + lookouts). Live 7-5-3: a second lookout in
// 吹雪改's third torpedo slot, +0.94 / +1.13pp (accuracy / evasion stats; no generator offered it: idleUpgradeMoves keeps the
// family, nightAuxMoves skips a ship that already holds a lookout).
const SURPLUS_FILL = Object.freeze({ weaponT2: WEAPON_T2 });
const POLISH_SIDE_SURPLUS = {
  key: 'surplus', label: '空余格', keep: [4, 2, 1], ownStage4: true,
  on: (constraints, ctx) => constraints.polishSurplusFill !== false && ctx.stage === 'union' && typeof ctx.surplusFillGen === 'function',
  gen: (cand, ctx) => ctx.surplusFillGen(cand).map((x) => ({ cand: x.cand, desc: x.desc })),
};
// constraints.polishAiConcentrate (false = none; maps with installation targets, not objective tp): one anti-installation family
// with a multi-copy bonus in the engine (AI_CONC_FAMILIES: WG42, Type 4 rockets, mortars, landing craft, amphibious tanks)
// concentrated on one ship -- n >= AI_CONCENTRATE.minCopies copies, free ones first, then from the teammate holding the fewest;
// the receiver gives up its cheapest other slots (EA.genericKindScore, AI_CONCENTRATE.receiverChoices choices); each donor slot is
// back-filled as swapKit does it (a displaced item of the receiver, the best free item of the family, the role refill). Once per
// roster. Live 7-5-2: two rockets on one battleship-carrier, +3.4pp from the 8.81 plan.
const AI_CONCENTRATE = Object.freeze({ minCopies: 2, receiverChoices: 2 });
const AI_CONC_FAMILIES = Object.freeze([
  Object.freeze({ key: 'wg42', p: (e) => e.id === WG42_ID }),
  Object.freeze({ key: 'rocket4', p: (e) => e.id === TYPE4_ROCKET_ID || e.id === TYPE4_ROCKET_CONC_ID }),
  Object.freeze({ key: 'mortar', p: (e) => e.id === MORTAR_ID || e.id === MORTAR_CONC_ID }),
  Object.freeze({ key: 'landing', p: (e) => e.type2 === ETYPE.LANDING_CRAFT }),
  Object.freeze({ key: 'amp', p: (e) => e.type2 === ETYPE.AMP_TANK || AMP_TANK_IDS.has(e.id) }),
]);
const POLISH_SIDE_AI_CONC = {
  key: 'conc', label: '对陆集中', keep: [6, 3, 2], ownStage4: true,
  on: (constraints, ctx) => constraints.polishAiConcentrate !== false && ctx.stage === 'union' && typeof ctx.aiConcGen === 'function',
  gen: (cand, ctx) => {
    const memo = ctx.memo || {};
    if (!memo.aiConcDone) memo.aiConcDone = new Set();
    const rk = cand.slots.map((sl) => sl.ship.rosterId).slice().sort((a, b) => a - b).join(',');
    if (memo.aiConcDone.has(rk)) return [];
    memo.aiConcDone.add(rk);
    return ctx.aiConcGen(cand).map((x) => ({ cand: x.cand, desc: x.desc }));
  },
};
// constraints.passAJump (false = none; union runs of the HULL_PROBE_OBJECTIVES; a generator whose own switch -- polishAiConcentrate /
// polishCrossBucket -- is off is not used here either): right after the Pass A ranking, the best-ranked
// plan of each of the top PASS_A_JUMP.rosters distinct rosters gets the big jumps in both orders -- (A) conc (its own kit kept as a
// candidate), the best per roster; (B) xbucket on those; (C) conc on the best concTop of (B) -- all on one common sample
// (firstTrials), then halving (rounds) on the Pass A score (objectiveScalar; boss A when Pass A ranks a zero-S run by boss A), reach
// next (tieReach). The best `insert` plans not yet in the list are scored on the Pass A sample and become ordinary Pass A entries
// (leadOnly, off: only when one of them leads):
// the near-tie re-measure, Pass B, the Stage 4 polish and the union polish follow unchanged. A roster's value otherwise depends on
// the loadout history its copy carries (7-5-2: 3.4 -> 12.2 with two rockets on a battleship-carrier, 0.1 -> 0.6 with them spread);
// unpolished jumped plans are compared with the unpolished Pass A plans (like with like).
const PASS_A_JUMP = Object.freeze({ rosters: 6, firstTrials: 400, rounds: Object.freeze([Object.freeze({ trials: 1600, keep: 24 }), Object.freeze({ trials: 6400, keep: 6 })]),
  insert: 3, concTop: 4, salt: 0x2f6b1d37, tieReach: true, leadOnly: false });
// Block 9 B (seed sensitivity, user 「那就一起搞」 2026-12-21; constraints.polishRoleRedo: false = none): one ship's loadout
// decided anew AND the items she gives up handed on to her teammates, as one candidate (roleRedoGen in optimizeGlobalForMapImpl).
// constraints.polishRoleRedo: false = none. Alone it took the step below on big 3-5 in every seed and then stopped short of a coupled
// two-carrier plane rearrangement (mean 37.66 -> 37.29 with three starts); with 'cvShape' (that step) and polishPassExtendSec (the
// pass it needed) big 3-5 37.66 -> 38.08 (worst seed 36.61 -> 37.03), 2-4 / fixture 7-5-1 unchanged, fixture 5-6-2 3.13 -> 3.18.
// Big 3-5, seeds 47 / 49 (same roster, boss S 35.4 vs 38.3): the gap is 伊勢改 two guns + AP shell + SG radar -> two guns + two
// 瑞雲 with the AP shell going to 妙高改 (for her 21号 radar) and the SG radar to 摩耶改 (for her SK) -- +1.53pp (z 9.5) as one
// step, while each of its three pieces alone is -0.8 .. -3.4pp: no single-slot or single-ship move (shipRedoMoves keeps the
// teammates as they are) crosses it. Kits per ship (not carriers / submarines / the whole-ship-mode hulls): the role re-equip from
// her own + the free items (as shipRedoMoves), the role re-equip with the fleet's items free (swapKitEquip: teammates back-filled),
// and for an aviation battleship / cruiser the aviation kit (her two best main guns, seaplane bombers in the other plane slots).
// Each kit with: no hand-on, and up to ROLE_REDO.handOnSets combinations of handing the released items on (each item: kept free or
// one of its first ROLE_REDO.recipients teammates, each at her best slot -- roleRecipients), the fullest first, then by the sum of
// the recipients' ranks; the lists of all (ship, kit) pairs are taken round-robin up to ROLE_REDO.maxPerPlan. Once per plan signature (memo.roleRedoSeen).
// Fillers (AA fire director, AA gun, searchlights) are released, not handed on. Cross-family hand-on only among the auxiliary kinds (AP shell, type 3 shell, radars, AA fire director, AA gun, searchlights): an AP shell may
// take a radar's slot, never a gun's. Kits in order: the aviation kit, the own-items re-equip, the fleet-items one (maxPerPlan cut).
const ROLE_REDO = Object.freeze({ maxPerPlan: 32, recipients: 3, handOnSets: 12 });
const ROLE_FILLER_T2 = new Set([ETYPE.AAFD, ETYPE.AA_GUN, ETYPE.SEARCHLIGHT, ETYPE.LARGE_SEARCHLIGHT]); // (released, not handed on)
const ROLE_AUX_T2 = new Set([ETYPE.AP_SHELL, ETYPE.TYPE3_SHELL, ETYPE.SMALL_RADAR, ETYPE.LARGE_RADAR, ETYPE.LARGE_RADAR_2, ETYPE.AAFD, ETYPE.AA_GUN, ETYPE.SEARCHLIGHT, ETYPE.LARGE_SEARCHLIGHT]);
const POLISH_SIDE_ROLE_REDO = {
  key: 'roleRedo', label: '联动重配', keep: [8, 3, 2], ownStage4: true,
  on: (constraints, ctx) => constraints.polishRoleRedo !== false && ctx.stage === 'union' && typeof ctx.roleRedoGen === 'function',
  gen: (cand, ctx) => {
    const memo = ctx.memo || {};
    if (!memo.roleRedoSeen) memo.roleRedoSeen = new Set();
    const sg = candidateSignature(cand, ctx.pool);
    if (memo.roleRedoSeen.has(sg)) return [];
    memo.roleRedoSeen.add(sg);
    return ctx.roleRedoGen(cand).map((x) => ({ cand: x.cand, desc: x.desc }));
  },
};
// Block 9 B (seed sensitivity; constraints.polishCvShape: false = none; default on by the user's decision 2026-12-22 -- 8 seeds x 5
// maps with three starts: big 3-5 mean +0.05, fixture 7-5-1 -0.03 from a path change, the rest bit-identical): the carriers' division of labour -- which carrier holds
// the fighters in which of her slots -- chosen anew as one candidate (cvShapeGen in optimizeGlobalForMapImpl). Big 3-5: at the same
// fleet air power (220 / 224) 赤城改 [彗星, 紫電改二, TBF, 紫電改二] + 翔鶴改 [TBF, 彗星, 彗星, 零戦52] is 1.1pp boss S below 赤城改
// [FM-2, 紫電改二, 紫電改二(32), TBF(10)] + 翔鶴改 all attack planes (z 8.2); between them lie three changes that are each -0.65 ..
// -1.15pp, and the Wave 80 re-solve (attack value per air power, a static proxy) ranks every such shape below the current one.
// Shapes: per carrier, the fighters in her f largest or f smallest movable plane slots (f = 0 .. all); every combination over the
// carriers; the fighter slots (largest first) take the AA planes -- the carriers' day fighters and fighter-bombers with free ones --
// with the most air power there, the attack slots (largest first) the attack planes by strike rank (two orders: torpedo bombers
// first, dive bombers first); each also with the fighter slots, smallest first, taking a fighter-bomber (FM-2: it strikes too) while
// the fleet keeps CV_SHAPE.apLo of its air power -- the better big 3-5 shape has FM-2 where the most air power would put 零戦52;
// and each with the attack planes the carriers hold only (no free ones), and with those kept in place where a slot stays an attack
// slot. Kept: fleet air power within CV_SHAPE.apLo .. apHi of the current; the fewest changed slots first, then the closest air
// power (the simulation
// picks); at most CV_SHAPE.max. Once per plan signature.
const CV_SHAPE = Object.freeze({ max: 40, apLo: 0.97, apHi: 1.25, maxCombos: 400, freeAA: 6, freeAtk: 6 });
const POLISH_SIDE_CV_SHAPE = {
  key: 'cvShape', label: '空母分工', keep: [6, 3, 2], ownStage4: true,
  on: (constraints, ctx) => constraints.polishCvShape !== false && ctx.stage === 'union' && typeof ctx.cvShapeGen === 'function',
  gen: (cand, ctx) => {
    const memo = ctx.memo || {};
    if (!memo.cvShapeSeen) memo.cvShapeSeen = new Set();
    const sg = candidateSignature(cand, ctx.pool);
    if (memo.cvShapeSeen.has(sg)) return [];
    memo.cvShapeSeen.add(sg);
    return ctx.cvShapeGen(cand).map((x) => ({ cand: x.cand, desc: x.desc }));
  },
};
const POLISH_SIDE_GROUPS = Object.freeze([POLISH_SIDE_GUNS, POLISH_SIDE_TOUCH, POLISH_SIDE_FLEET_AIR, POLISH_SIDE_ANTI_INSTALL, POLISH_SIDE_XFER, POLISH_SIDE_ORDER,
  POLISH_SIDE_CXFER, POLISH_SIDE_CROSS, POLISH_SIDE_SWAP_KIT, POLISH_SIDE_CROSS_BUCKET, POLISH_SIDE_KIT_EXCHANGE, POLISH_SIDE_SURPLUS,
  POLISH_SIDE_AI_CONC, POLISH_SIDE_ROLE_REDO, POLISH_SIDE_CV_SHAPE]); // (Wave 111b; Wave 115: swapKit; Wave 116: xbucket / xchg / surplus / conc; 9 B: roleRedo)

// Wave 74 (benchmark only, _wide.swapV2): same-bucket alternatives a Stage 3 swap tries per slot (default 2) and the swap that
// keeps the outgoing ship's items (transplantSwap)
const HULL_SWAP_ALTS = 3;
// Wave 66 (geminireview §44): default Stage 1 skeleton cap (constraints.maxRawSkeletons overrides; was 15000). Below it every
// combination is enumerated; above it the strata are water-filled (globalOptimizer fillStrata).
const DEFAULT_MAX_RAW_SKELETONS = 60000;
const SKELETON_TRY_FACTOR = 20; // (fillStrata: at most 20 x the cap combinations tried when the space exceeds the cap)
// Water-filling: split `budget` over strata with capacities caps[i] -> targets t[i] <= caps[i], sum = min(budget, sum caps).
// Smallest capacity first, each gets min(cap, equal share of what is left): the last (largest) stratum absorbs the floor
// remainders, so the final loop is only a safety net (it never runs while a stratum has room). Deterministic.
function skeletonWaterFill(budget, caps) {
  const order = caps.map((_, i) => i).sort((a, b) => caps[a] - caps[b] || a - b);
  const t = new Array(caps.length).fill(0);
  let left = Math.max(0, Math.floor(budget));
  let n = order.length;
  for (const i of order) {
    t[i] = Math.min(caps[i], Math.floor(left / n));
    left -= t[i];
    n--;
  }
  for (let i = 0; i < caps.length && left > 0; i++) if (t[i] < caps[i]) { t[i]++; left--; }
  return t;
}
// Ranks 0..W-1 in bit-reversal (van der Corput) order: 0, W/2, W/4, 3W/4, ... -- every prefix is spread evenly over the ranks,
// and the order can be continued (no rank twice). Returns next() -> rank, or -1 when exhausted.
function skeletonSpreadOrder(W) {
  let bits = 0;
  while (2 ** bits < W) bits++;
  const N = 2 ** bits;
  let i = 0;
  return () => {
    while (i < N) {
      let x = i++;
      let r = 0;
      for (let b = 0; b < bits; b++) { r = r * 2 + (x % 2); x = Math.floor(x / 2); }
      if (r < W) return r;
    }
    return -1;
  };
}
// Wave 54 (geminireview §36 A): routed skeletons below the reach cutoff but within 40pp of the best reach (and >= 5%) whose
// static power beats every viable skeleton, strongest first (then reach, then enumeration order), at most max
function rescueBelowCutoff(routed, viable, reachOf, powerOf, reachCutoff, maxReach, max = SHORTSIM_RESCUE_MAX) {
  if (!viable.length) return [];
  const bestViablePower = viable.reduce((m, x) => Math.max(m, powerOf(x)), -Infinity);
  return routed
    .filter((x) => reachOf(x) < reachCutoff && reachOf(x) >= Math.max(5, maxReach - 40))
    .map((x) => ({ x, p: powerOf(x) }))
    .filter((r) => r.p > bestViablePower)
    .sort((a, b) => b.p - a.p || reachOf(b.x) - reachOf(a.x) || (a.x._enumIdx || 0) - (b.x._enumIdx || 0))
    .slice(0, max)
    .map((r) => r.x);
}
// Wave 73 (geminireview2 §46 P1): the viable skeletons not yet short-listed with the highest reach x static power (reach in %,
// then power, then enumeration order), at most max. The 56-slot list and the power channel rank reach in 3pp tiers first
// (Math.round(reach / 3); the power channel merges only the band within 8pp of the best reach), so a strong hull just below a
// tier edge (2-4 quest [298]: 2CV + CVL + CA + 2DD at 87.1% reach, power 2165, the strongest viable hull not listed) stayed
// behind dozens of weaker ones at 88.8~91.3% (power 1966~2095) and was never simulated.
function reachPowerExtra(viable, inShort, reachOf, powerOf, max = SHORTSIM_REACH_POWER_MAX) {
  if (!(max > 0)) return [];
  return viable
    .filter((x) => !inShort.has(x))
    .map((x) => ({ x, p: powerOf(x), v: reachOf(x) * powerOf(x) }))
    .sort((a, b) => b.v - a.v || b.p - a.p || (a.x._enumIdx || 0) - (b.x._enumIdx || 0))
    .slice(0, max)
    .map((r) => r.x);
}
// costPerS description used when the caller passes no ratio spec (Phase B call sites / calibrate_race_costpers.js)
const COST_PER_S_SPEC = OBJ.ratioSpecOf('costPerS', null);
// rs (Wave 31): ratio spec of the objective (OBJ.ratioSpecOf); default costPerS. Count ratios: the regime "N" climbs the target
// count (paired z) while the base is infeasible (< minRate) or has < RACE_COST_MIN_HITS target units; no boss-A fallback.
function costRaceScore(evBase, evChall, minS, rs = null) {
  const spec = rs || COST_PER_S_SPEC;
  const key = spec.key;
  const sB = spec.rateOf(evBase);
  let hitsB = 0;
  const sArr = evBase.trialMetrics[key];
  for (let i = 0; i < sArr.length; i++) hitsB += sArr[i];
  if (sB < minS || hitsB < RACE_COST_MIN_HITS) {
    // base without any boss S: every challenger of the batch is ranked on bossA (one scale per batch)
    if (sB === 0 && spec.aFallback) {
      const a = pairedCompare(evBase.trialMetrics.bossA, evChall.trialMetrics.bossA, true);
      return { regime: 'A', d: a.meanDiff, z: a.z };
    }
    const c = pairedCompare(evBase.trialMetrics[key], evChall.trialMetrics[key], true);
    return { regime: spec.count ? 'N' : 'S', d: c.meanDiff, z: c.z };
  }
  if (spec.rateOf(evChall) < minS) return null; // minS is a hard constraint (point estimate, like greedy / Stage 4)
  const lin = pairedLinearizedCostPerS(costArrOf(evBase), evBase.trialMetrics[key], costArrOf(evChall), evChall.trialMetrics[key]);
  if (!(lin.se > 0) || !(lin.rBase > 0)) return null;
  return { regime: 'cost', d: lin.diffRatio / lin.rBase, z: lin.z };
}
// Trace record of an accepted costPerS race confirmation (passLog): which branch of classifyPairedImprovement accepted it and
// its effect size (cost: relative cost-per-S reduction from the reported averages, the quantity of the 2.5% gate; S / A: rate
// difference) with the z that passed the gate.
function raceCostConfirmLog(evBase, evChall, kind, minS, rs = null) {
  if (kind === 'bossATieBreak') {
    const a = pairedCompare(evBase.trialMetrics.bossA, evChall.trialMetrics.bossA, true);
    return { metric: 'bossA', dC: a.meanDiff, zC: a.meanDiff > 0 ? Math.max(a.z, a.mcnemarZ) : a.z };
  }
  const spec = rs || COST_PER_S_SPEC; // Wave 31: metric = the ratio objective (feasible) or its count key (infeasible climb)
  const key = spec.key;
  const sB = spec.rateOf(evBase) || 0;
  const sC = spec.rateOf(evChall) || 0;
  if (sB >= minS && sC >= minS && sB > 0 && sC > 0) {
    const cB = spec.costPerOf(evBase);
    const cC = spec.costPerOf(evChall);
    const lin = pairedLinearizedCostPerS(costArrOf(evBase), evBase.trialMetrics[key], costArrOf(evChall), evChall.trialMetrics[key]);
    return { metric: spec.objective, dC: (cB - cC) / cB, zC: lin.z };
  }
  const c = pairedCompare(evBase.trialMetrics[key], evChall.trialMetrics[key], true);
  return { metric: key, dC: c.meanDiff, zC: c.meanDiff > 0 && spec.allowMcNemar ? Math.max(c.z, c.mcnemarZ) : c.z };
}

// One-sided 95% non-inferiority confirmation for costTieBreak (Wave 14 P2-2):
// Requires (a) one-sided 95% lower confidence bound of primary win-rate difference >= -nonInferiorityMargin (-1pp default):
//     meanDiff - 1.64485 * se >= -0.01
// AND (b) confirmed composite cost drop (confCost.z >= zConfirmEff).
// Replaces loose z >= -0.5 tolerance (which accepted -2pp S-rate drops ~2.3%/move at n=1200, q=0.35),
// cutting -1pp to ~0.60%/move (<=5% conditional) and -2pp to ~0.17%/move (MC-verified).
const COST_TIE_NI_Z95 = 1.6448536269514722;
// Wave 79 (geminireview2 §57): the cost tie-break with no signal left -- the decision metric is 0 on every trial of both samples
// (bossS / bossFlagKill / costPerS's boss S at 0%, bossA at 0%) -- accepted any cheaper plan, and the cheapest plan is the one
// that retreats first: 7-4 bossFlagKill elites at 0% went to 0% boss reach. Then the secondary boss metrics (A win, reach) must
// not regress: screen paired z >= -1, confirmation one-sided 95% lower bound >= -1pp (the primary's own margin).
const ZERO_TIE_SECONDARY = Object.freeze({ bossS: ['bossA', 'bossReach'], bossFlagKill: ['bossA', 'bossReach'], bossA: ['bossReach'], costPerS: ['bossReach'] });
// Wave 80 (geminireview2 §68): not only at exactly 0 -- with the metric at most ZERO_TIE_LOW_RATE (the 1pp non-inferiority
// margin) on both samples the margin cannot tell a tie from a plan that lost it all (5 / 1200 boss flagship kills vs 0 / 1200 with
// reach 45% -> 0% passed the confirmation, 1 / 400 vs 1 / 400 with reach 45% -> 2% the screen), so the guard holds there too.
const ZERO_TIE_LOW_RATE = 0.01;
// (constraints.stage3ZeroTieLowSignal: false -> lowRate 0 = exactly 0 on every trial, the Wave 79 rule)
const lowSignalTrials = (arr, lowRate) => { if (!arr || !arr.length) return false; let s = 0; for (let i = 0; i < arr.length; i++) s += arr[i]; return s / arr.length <= lowRate; };
const zeroTieLowRate = (constraints) => (constraints && constraints.stage3ZeroTieLowSignal === false ? 0 : ZERO_TIE_LOW_RATE);
function zeroTieGuardKeys(evalBase, evalChall, objective, primaryKey, lowRate = ZERO_TIE_LOW_RATE) {
  const keys = ZERO_TIE_SECONDARY[objective];
  if (!keys || !evalBase.trialMetrics || !evalChall.trialMetrics) return [];
  if (!lowSignalTrials(evalBase.trialMetrics[primaryKey], lowRate) || !lowSignalTrials(evalChall.trialMetrics[primaryKey], lowRate)) return [];
  return keys.filter((k) => k !== primaryKey && evalBase.trialMetrics[k] && evalChall.trialMetrics[k]);
}
function zeroTieRegresses(evalBase, evalChall, keys, confirm, margin = 0.01) {
  for (const k of keys) {
    const c = pairedCompare(evalBase.trialMetrics[k], evalChall.trialMetrics[k], true);
    if (confirm ? c.meanDiff - COST_TIE_NI_Z95 * c.se < -margin : c.z < -1) return true;
  }
  return false;
}
function confirmCostTieBreak(evalBase, evalChall, primaryKey, zConfirmEff, nonInferiorityMargin = 0.01, guardKeys = null) {
  const confPrimary = pairedCompare(evalBase.trialMetrics[primaryKey], evalChall.trialMetrics[primaryKey], true);
  const lower95 = confPrimary.meanDiff - COST_TIE_NI_Z95 * confPrimary.se;
  if (lower95 < -nonInferiorityMargin) return false;
  if (guardKeys && guardKeys.length && zeroTieRegresses(evalBase, evalChall, guardKeys, true, nonInferiorityMargin)) return false; // (Wave 79 §57)
  const costBase = evalBase.trialMetrics.compositeCost || evalBase.trialMetrics.resourceCost;
  const costNext = evalChall.trialMetrics.compositeCost || evalChall.trialMetrics.resourceCost;
  const confCost = pairedCompare(costBase, costNext, false);
  return confCost.z >= zConfirmEff;
}

// Wave 31 (C2b): paired acceptance of the ratio objectives (costPerS and the cost-count objectives costPerNodeS /
// costPerKill), generalised from the Phase B costPerS branch: rs.key = the denominator's trialMetrics key, rs.rateOf /
// rs.minRate = the feasibility rate (costPerS: boss S % >= minS; counts: target count per sortie >= minRate), rs.costPerOf =
// the reported ratio. With the costPerS spec every expression evaluates exactly as before (bit-identical): McNemar stays on
// for the 0/1 boss S, the boss-A climb at S = 0 stays. Counts use the paired z only and, with both counts at 0 (only
// possible with minRate 0), the pure cost tie-break.
function classifyRatioImprovement(evalBase, evalChall, rs, zThreshold, constraints = null) {
  const zeroTieOn = !(constraints && constraints.stage3ZeroTie === false); // (Wave 79 §57)
  const key = rs.key;
  const mcOk = rs.allowMcNemar;
  const minS = rs.minRate;
  const baseOk = rs.rateOf(evalBase) >= minS;
  const challOk = rs.rateOf(evalChall) >= minS;
  if (!baseOk && challOk) {
    // Crossing minS boundary must still pass paired z-threshold so boundary noise cannot bypass confirmation
    const cmpS = pairedCompare(evalBase.trialMetrics[key], evalChall.trialMetrics[key], true);
    return (cmpS.meanDiff > 0 && (cmpS.z >= zThreshold || (mcOk && cmpS.mcnemarZ >= zThreshold))) ? 'primary' : null;
  }
  if (baseOk && !challOk) return null;
  if (!baseOk && !challOk) {
    const cmpS = pairedCompare(evalBase.trialMetrics[key], evalChall.trialMetrics[key], true);
    if (cmpS.z >= zThreshold || (mcOk && cmpS.meanDiff > 0 && cmpS.mcnemarZ >= zThreshold)) return 'primary';
    if (rs.aFallback && (rs.rateOf(evalBase) || 0) === 0 && (rs.rateOf(evalChall) || 0) === 0) {
      const cmpA = pairedCompare(evalBase.trialMetrics.bossA, evalChall.trialMetrics.bossA, true);
      if (cmpA.z >= zThreshold || (cmpA.meanDiff > 0 && cmpA.mcnemarZ >= zThreshold)) return 'bossATieBreak';
    }
    return null;
  }
  // Edge guard when minS === 0 and bossS === 0 (costPerBossS is null/Infinity -> avoid bogus 99999 ratio!)
  const baseS = rs.rateOf(evalBase) || 0;
  const challS = rs.rateOf(evalChall) || 0;
  if (baseS <= 0 || challS <= 0) {
    if (baseS <= 0 && challS > 0) {
      const cmpS = pairedCompare(evalBase.trialMetrics[key], evalChall.trialMetrics[key], true);
      return (cmpS.meanDiff > 0 && (cmpS.z >= zThreshold || (mcOk && cmpS.mcnemarZ >= zThreshold))) ? 'primary' : null;
    }
    if (baseS > 0 && challS <= 0) return null;
    // Both bossS === 0: climb via bossA first (consistent with bossS objective),
    // only falling back to compositeCost tie-break when bossA is also statistically tied (non-regressing)!
    // (count ratios: both counts 0 -> the count is tied at 0 by construction, only the cost tie-break remains)
    let tiedNonRegressing = true;
    if (rs.aFallback) {
      const cmpA = pairedCompare(evalBase.trialMetrics.bossA, evalChall.trialMetrics.bossA, true);
      if (cmpA.z >= zThreshold || (cmpA.meanDiff > 0 && cmpA.mcnemarZ >= zThreshold)) return 'bossATieBreak';
      tiedNonRegressing = Math.abs(cmpA.z) < 0.25 && cmpA.meanDiff >= 0;
    }
    // (Wave 79 §57: boss A at 0% too -> not by reaching the boss less)
    if (tiedNonRegressing && rs.aFallback && zeroTieOn && zeroTieRegresses(evalBase, evalChall, zeroTieGuardKeys(evalBase, evalChall, rs.objective, 'bossA', zeroTieLowRate(constraints)), false)) tiedNonRegressing = false;
    if (tiedNonRegressing) {
      const costArrBase = evalBase.trialMetrics.compositeCost || evalBase.trialMetrics.resourceCost;
      const costArrChall = evalChall.trialMetrics.compositeCost || evalChall.trialMetrics.resourceCost;
      const cmpCost = pairedCompare(costArrBase, costArrChall, false);
      if (cmpCost.z >= Math.max(2.0, zThreshold)) return 'costTieBreak';
    }
    return null;
  }
  // Both feasible with positive S-rate: require >= 2.5% lower costPerBossS AND single 1-DoF linearized paired surplus z >= zThreshold
  const cBase = rs.costPerOf(evalBase);
  const cChall = rs.costPerOf(evalChall);
  if (!Number.isFinite(cBase) || !Number.isFinite(cChall) || cBase <= 0) return null;
  if (cChall >= cBase || (cBase - cChall) / cBase < 0.025) return null;
  const costArrBase = evalBase.trialMetrics.compositeCost || evalBase.trialMetrics.resourceCost;
  const costArrChall = evalChall.trialMetrics.compositeCost || evalChall.trialMetrics.resourceCost;
  const lin = pairedLinearizedCostPerS(costArrBase, evalBase.trialMetrics[key], costArrChall, evalChall.trialMetrics[key], cBase);
  return (lin.meanSurplus > 0 && lin.z >= zThreshold) ? 'primary' : null;
}

// Wave 56b: Stage 3 two-look group-sequential design (see the comment at its use in optimizeGlobalForMap; screen base 400 trials,
// confirmation base 1200 trials)
// Wave 57 (A): Stage 3 local search to convergence (default when maxMovesPerElite is not given): the greedy runs passes (each with
// the budget's step count split over the operators; untried moves first via the move de-duplication) until a pass accepts nothing
// and finds no untried move -- no per-elite step budget --, the race runs passes until one accepts nothing; safetyMoves / maxPasses only stop runaway searches; in 'both' the greedy may use greedyShareBoth of the Stage 3
// time, the rest is the race's. A frozen test clock (KC_RUN_CLOCK=virtual: time never passes, so no deadline) bounds a greedy
// elite at frozenMoveFactor x the budget's step count instead (deterministic; 1 = the legacy step count, so the tests' HTTP / CLI
// runs -- whose server timeout is real time -- keep their legacy size; a 2x cap made two 2-3 HTTP runs exceed 60 s under load).
const STAGE3_CONVERGE = Object.freeze({ safetyMoves: 400, maxPasses: 40, raceMaxPasses: 8, greedyShareBoth: 0.6, frozenMoveFactor: 1 });
const STAGE3_SEQ = Object.freeze({ screenExtTrials: 1200, screenZone: 0.8, screenExtDrop: 0.1, confirmExtTrials: 3600, confirmLift: 0.33, confirmZone: 1.5 });

function classifyPairedImprovement(evalBase, evalChall, objective, constraints, zThreshold = 1.0) {
  const rs = OBJ.ratioSpecOf(objective, constraints); // Wave 31: costPerS / costPerNodeS / costPerKill
  if (rs) return classifyRatioImprovement(evalBase, evalChall, rs, zThreshold, constraints);

  const key = OBJ.metricKeyOf(objective);
  // Wave 28: the McNemar sign test is only valid for 0/1 metrics; count objectives (nodeS / kills) use the paired z only
  const mcOk = OBJ.allowMcNemar(objective);
  const cmp = pairedCompare(evalBase.trialMetrics[key], evalChall.trialMetrics[key], true);
  if (cmp.z >= zThreshold || (mcOk && cmp.meanDiff > 0 && cmp.mcnemarZ >= zThreshold)) return 'primary';
  // Tie-breaker when Boss S is tied at 0% (e.g. mixed ASW / hard maps): climb via Boss A!
  // (Wave 79, geminireview2 §57: boss flagship kills tied at 0% too -- they had no gradient at all)
  const zeroTieOn = !(constraints && constraints.stage3ZeroTie === false); // (constraints.stage3ZeroTie: false = pre-Wave-79)
  if ((key === 'bossS' || (key === 'bossFlagKill' && zeroTieOn)) && evalBase.rates[key] === 0 && evalChall.rates[key] === 0) {
    const cmpA = pairedCompare(evalBase.trialMetrics.bossA, evalChall.trialMetrics.bossA, true);
    if (cmpA.z >= zThreshold || (cmpA.meanDiff > 0 && cmpA.mcnemarZ >= zThreshold)) return 'bossATieBreak';
  }
  // Wave 54 (geminireview §36 B): bossA objective -> boss S is the secondary target. A step that keeps boss A (screen: paired
  // z > -0.5) and raises boss S (an S win is also an A win) is a dominance improvement; Stage 3 confirms it with boss A
  // non-inferiority (one-sided 95%, -1pp) and a confirmed S gain. Before the cost tie-break: S first, then cost.
  if (key === 'bossA' && cmp.z > -0.5) {
    const cmpS = pairedCompare(evalBase.trialMetrics.bossS, evalChall.trialMetrics.bossS, true);
    if (cmpS.meanDiff > 0 && (cmpS.z >= zThreshold || cmpS.mcnemarZ >= zThreshold)) return 'bossSTieBreak';
  }
  // Tie-breaker: practically identical win rate (|z| < 0.25, non-regressing) with significantly lower composite cost
  if (Math.abs(cmp.z) < 0.25 && cmp.meanDiff >= 0) {
    // (Wave 79 §57: with the metric at 0% on both, not by reaching the boss less)
    if (zeroTieOn && zeroTieRegresses(evalBase, evalChall, zeroTieGuardKeys(evalBase, evalChall, objective, key, zeroTieLowRate(constraints)), false)) return null;
    const costArrBase = evalBase.trialMetrics.compositeCost || evalBase.trialMetrics.resourceCost;
    const costArrChall = evalChall.trialMetrics.compositeCost || evalChall.trialMetrics.resourceCost;
    const cmpCost = pairedCompare(costArrBase, costArrChall, false);
    if (cmpCost.z >= Math.max(2.0, zThreshold)) return 'costTieBreak';
  }
  return null;
}

// Wave 54: confirmation of a bossA-objective S tie-break on a fresh sample: boss A non-inferior (one-sided 95% lower bound of the
// paired A difference >= -margin, 1pp) AND boss S higher with paired z >= zConfirmEff
function confirmBossSTieBreak(evalBase, evalChall, zConfirmEff, nonInferiorityMargin = 0.01) {
  const a = pairedCompare(evalBase.trialMetrics.bossA, evalChall.trialMetrics.bossA, true);
  if (a.meanDiff - COST_TIE_NI_Z95 * a.se < -nonInferiorityMargin) return false;
  const sc = pairedCompare(evalBase.trialMetrics.bossS, evalChall.trialMetrics.bossS, true);
  return sc.meanDiff > 0 && sc.z >= zConfirmEff;
}

// Wave 111c (constraints.tieKeepStrict, default on): the user's order of the metrics -- under an objective its own metric first;
// the next one (boss A under bossS, boss S under bossA) only between plans that tie on it. The final selection's acceptances on
// a secondary metric -- the union polish's S-kept / A-raised step (bossS), the bossA objective's S-dominance order in Stage 4
// (Pass A order, the Stage 4 polish's lead) and the TOP's S-dominance promotion -- took a primary metric that might drop within
// a tolerance (one-sided 95% bound >= -0.5pp, or z > -1 and >= -1pp): live 5-3 (Wave 111b) accepted an S-kept / A-raised step of
// -0.12pp boss S, z -3.92 on its own confirmation sample. Strict: the paired primary difference is not negative (point estimate
// >= 0) and not significantly negative (z >= TIE_STRICT_Z) on the sample the step is taken on. Stage 2 / Stage 3 (the search's
// own path: the fleet-assign replacement, the cost / boss-S tie-break steps) keep their rules -- made strict there, they moved
// the search path (live 7-5-2: boss S -0.23pp, z -3.3, against the plan of the same code without it; live 5-3 -0.12, z -1.2).
const TIE_STRICT_Z = -1;
function tieKeepsPrimary(evalBase, evalChall, key) {
  const c = pairedCompare(evalBase.trialMetrics[key], evalChall.trialMetrics[key], true);
  return c.meanDiff >= 0 && !(c.z < TIE_STRICT_Z);
}
// Wave 54: boss A of two different fleets "tied" for the S-dominance order / Stage 4 challenger: paired z > -1 and point
// difference >= -1pp (a one-sided 95% non-inferiority bound needs a far larger sample between different fleets: se ~1.4pp
// at 1800 trials). Each plan is compared directly with every plan it passes, so no drift accumulates.
// (Wave 111c, strict -- constraints.tieKeepStrict: the tie needs the challenger's boss A not lower: tieKeepsPrimary)
function bossATied(evalBase, evalChall, strict = false) {
  if (strict) return tieKeepsPrimary(evalBase, evalChall, 'bossA');
  const a = pairedCompare(evalBase.trialMetrics.bossA, evalChall.trialMetrics.bossA, true);
  return a.z > -1.0 && a.meanDiff >= -0.01;
}
function bossSDominates(evalBase, evalChall, strict = false) {
  if (!bossATied(evalBase, evalChall, strict)) return false;
  const sc = pairedCompare(evalBase.trialMetrics.bossS, evalChall.trialMetrics.bossS, true);
  return sc.meanDiff > 0 && sc.z >= 1.96;
}

// Wave 57b (user option, default off): boss-S non-inferiority guard of the bossA objective. With constraints.sGuard a step is
// only accepted when its boss S is non-inferior to the current plan's: one-sided 95% lower bound of the paired S difference
// >= -SGUARD_MARGIN (2pp). Applied where a step is accepted (greedy confirmation, race confirmation, the whole-fleet start
// replacement), not on the 400-trial screens. bossA alone accepts an A gain at any S cost (fixture 4-3: A 77.1 -> 79.0 with
// S 65.0 -> 50.8).
const SGUARD_MARGIN = 0.02;
function sGuardBlocks(evalBase, evalChall, objective, constraints) {
  if (!constraints || constraints.sGuard !== true || objective !== 'bossA') return false;
  const s = pairedCompare(evalBase.trialMetrics.bossS, evalChall.trialMetrics.bossS, true);
  return s.meanDiff - COST_TIE_NI_Z95 * s.se < -SGUARD_MARGIN;
}

function isPairedImprovement(evalBase, evalChall, objective, constraints, zThreshold = 1.0) {
  return classifyPairedImprovement(evalBase, evalChall, objective, constraints, zThreshold) !== null;
}

// Wave 42: seaplane value context of a pool-id candidate (EA.seaplaneValue): map traits (enemy air, submarines), the fleet's
// carriers (recon contact weight) and its route's submarine exposure (optimizer.routeSubShares, cached by roster).
const seaAirMemo = perMapMemo();
function seaCtxOfCand(cand, mapDef, hqLevel, pool, gaugePhase = 'all', gaugeLeft = null, features = null) {
  const ships = cand.slots.map((sl) => sl.ship);
  const m = EA.mapSeaCtx(mapDef, ENEMIES), rc = rcOfCand(cand, features);
  const sh = m.subs && ships.some((x) => EA.SPB_ASW_STYPES.has(x.stype)) ? routeSubShares(ships, mapDef, hqLevel, rc, gaugePhase, gaugeLeft) : { mixed: 0, pure: 0 };
  // (review 5: enemy air from the fleet's route, as autoEquipFleet's airTarget > 0 -- estimateRouteAirTarget with the run's gauge
  //  phase / kills left, like the Stage 1 profiles -- instead of anywhere on the map; cached per roster + phase + kills left)
  const airMemo = seaAirMemo(mapDef);
  const ak = `${hqLevel}|${gaugePhase}|${gaugeLeft != null ? gaugeLeft : ''}|${rc ? JSON.stringify(rc) : ''}|${routeSignature(ships)}`;
  let air = airMemo.get(ak);
  if (air === undefined) {
    air = m.air && estimateRouteAirTarget(ships, mapDef, hqLevel, false, gaugePhase, false, rc, null, gaugeLeft) > 0;
    if (airMemo.size > 20000) airMemo.clear();
    airMemo.set(ak, air);
  }
  const c = EA.fleetSeaCtx({ ...m, air }, ships, sh);
  // (recon contact cover by the other ships, snapshot of this candidate)
  const eqOf = cand.slots.map((sl) => ({ ship: sl.ship, equips: sl.equipIds.map((pid) => (pid != null && pool ? pool[pid] : null)) }));
  c.contactCoverOf = EA.contactCoverFn(() => eqOf);
  if (features && features.legacySubLoss) c.legacySubLoss = true; // (Wave 91: the linear charge for sub + surface battles)
  if (features && features.nightCvFirst === false) c.nightCv = false; // (§102-3: the plane permutation of the same-kind pass)
  if (features && features.subObjective) c.objective = features.subObjective; // (Wave 92: set for an objective not ranked by boss S)
  // Wave 90: a five-slot BBV of this candidate that flies no anti-sub bomber is not given a first one on a route with many
  // sub + surface battles (EA.FORCED_ASW_MIXED; EA.seaplaneValue reads it). Only with the run's features (the fifth-slot switch on).
  // Wave 95 (geminireview2 §83): not in the polish's second view (features._noAswGuard, set by withBossCharge) -- there the
  // charged value alone decides, so one of the two views lets the bomber compete. The search and the first view keep the
  // guard under every objective: its evidence is 7-4, where the first bomber loses boss S and boss A alike.
  if (features && features.fifthSlot !== false && !features._noAswGuard && (sh.mixed || 0) >= EA.FORCED_ASW_MIXED && pool) {
    const flagged = new Set();
    for (const sl of cand.slots) {
      const s = sl.ship;
      if (s.stype !== STYPE.BBV || (s.slotCount || 0) < 5) continue; // (Wave 91: aviation battleships only)
      if (!sl.equipIds.some((pid, k) => pid != null && pool[pid].type2 === ETYPE.SEAPLANE_BOMBER && (pool[pid].asw || 0) > 0 && ((s.slotPlanes || [])[k] || 0) > 0)) flagged.add(s.rosterId);
    }
    if (flagged.size) c.noFirstAswSpb = (ship) => flagged.has(ship.rosterId);
  }
  return c;
}

// Wave 45 (geminireview §31): ex-slot context of a candidate = the run's (features.exCtx) + whether its fleet's route meets enemy
// aircraft / submarines (optimizer.exRouteCtx, cached by roster in routeSubShares), as autoEquipFleet's exCtx
function exCtxOfCand(cand, features, mapDef, hqLevel, gaugePhase = 'all', gaugeLeft = null) {
  return { ...(features.exCtx || {}), ...exRouteCtx(cand.slots.map((sl) => sl.ship), mapDef, hqLevel, rcOfCand(cand, features), gaugePhase, gaugeLeft) };
}

// Wave 42 (review 3): a 工作艦's anchorage-repair facilities depend on its fleet position (only a flagship AR repairs). Moves that
// reorder the fleet (Op 1 flagship, touch reorders, turn-order polish, the Stage 4 flagship sweep) keep the old loadout, so a
// candidate whose AR no longer matches its position (facilities off the flagship, or a flagship AR without facilities while one is
// free) has that AR re-equipped with the same logic as the single-ship re-equip (EA.auxLoadout). Returns true when it changed.
function refreshArLoadout(cand, pool, mapDef, hqLevel, features, gaugePhase = 'pre', gaugeLeft = null) {
  let changed = false;
  cand.slots.forEach((sl, si) => {
    if (sl.ship.stype !== STYPE.AR) return;
    const fac = sl.equipIds.filter((pid) => pid != null && pool[pid] && pool[pid].type2 === ETYPE.REPAIR_FACILITY).length;
    let stale = si > 0 && fac > 0;
    if (si === 0 && !features.noRepairFacility) {
      const want = Math.max(0, Math.min(6, cand.slots.length) - EA.innateRepairFacilities(sl.ship));
      if (fac < Math.min(want, sl.equipIds.length)) {
        const used = getUsedPoolIds(cand);
        if (pool.some((e, pid) => !used.has(pid) && e.type2 === ETYPE.REPAIR_FACILITY && canEquipMaster(sl.ship, e))) stale = true;
      }
    }
    if (!stale) return;
    equipSingleShipFromPoolCore(cand, si, pool, mapDef, hqLevel, features, gaugePhase, gaugeLeft);
    changed = true;
  });
  return changed;
}

// Re-equip a single newly swapped-in ship (Wave 28: then repair the --require-equip rules over the whole candidate)
// (Wave 33d: gaugeLeft = kills left of the run, null when unset; only narrows the comp pools of the air target)
// Wave 34: the swapped-in ship only gets unused items (core), so items held by the other ships were never considered -> then
// re-solve the kinds the new ship holds over the whole candidate (exact same-kind assignment, equipAssign.js; strict
// improvements of the generic per-kind score only, kits / routing gear keep their class).
// Wave 78 (geminireview2 §53, opt-in features.releasedKinds = constraints.stage3ReleasedKinds: true): + the kinds the outgoing
// loadout held (the slot's items before the re-equip, main + ex), so an item the old ship releases goes to a teammate holding a
// worse item of its kind. Off by default: the 3 x 42-map benchmark (live) was -0.064pp with 5 maps significantly worse and 2
// better -- the re-solve by the generic per-kind score overrides placements Stage 3 tuned by simulation and turns the search
// elsewhere (live 1-5: 98.1 -> 97.7% S); Stage 3's own equipment moves pick released items up after a swap anyway. The final
// union polish, which has no equipment step after it, tries the released items by simulation instead (releasedItemMoves).
function equipSingleShipFromPool(cand, slotIdx, pool, mapDef, hqLevel, features, gaugePhase = 'pre', rules = null, gaugeLeft = null) {
  const sl0 = cand.slots[slotIdx];
  const prevKinds = [...sl0.equipIds, sl0.exEquipPoolId].map((pid) => (pid != null && pool[pid] ? EA.stage3MergeClass(pool[pid]) : null)).filter(Boolean);
  equipSingleShipFromPoolCore(cand, slotIdx, pool, mapDef, hqLevel, features, gaugePhase, gaugeLeft);
  // (Wave 42: role-compatible classes, EA.stage3MergeClass -- e.g. one seaplane class for recon / bomber / fighter)
  const kinds = new Set(cand.slots[slotIdx].equipIds.map((pid) => (pid != null ? EA.stage3MergeClass(pool[pid]) : null)).filter(Boolean));
  if (features.releasedKinds === true) for (const k of prevKinds) kinds.add(k);
  if (kinds.size) EA.reassignCandidateByKind(cand, pool, getUsedPoolIds(cand), { kinds, ctx: seaCtxOfCand(cand, mapDef, hqLevel, pool, gaugePhase, gaugeLeft, features) });
  // geminireview3 §102-3: an intrinsic night carrier swapped in flies her night planes at once (the free ones and a day carrier's), not only
  // after a Stage 3 move of its own -- the swap is measured with them
  const inShip = cand.slots[slotIdx].ship;
  if (features.nightCvFirst && isCarrier(inShip) && EA.nightCapable(inShip, []) && !features.isPureASWMap && !(features.bossHasSubs && inShip.stype === STYPE.CVL)) {
    applyNightCarrierConfig(cand, slotIdx, pool, { antiInstall: !!features.bossHasInstallation });
  }
  // Wave 39 (geminireview §28 RC2): the swapped-in ship (e.g. 松輪 for a DD) may reach OASW only with an item another ship holds
  if (features.isPureASWMap || features.bossHasSubs) oaswRepairCandidate(cand, pool, !!features.exJoint);
  if (rules && rules.require) {
    ER.repairCandidate(cand, pool, rules.require);
    if (features.fifthAfterRepair) fillFifthAfterRepair(cand, pool, mapDef, hqLevel, features, gaugePhase, gaugeLeft); // (Wave 106 §89-3)
  }
}

// Wave 39 (geminireview §28 RC2): OASW-threshold-aware re-solve of the ASW items of a pool-id candidate (EA.oaswAssignment).
// ASW slots = the slots of DE / DD / CL / CLT / CT ships holding a sonar or a depth charge; an item only replaces one of the
// same class (sonar / DC projector / synergy DC / pure DC, EA.stage3SlotClass), so the ASW kits keep their structure. LBAS-held
// ids never move. Kept only on an engine-verified strict gain in conditional OASW ships. Returns the number of changed slots.
const aswSlotClass = (e) => (EA.isSonarItem(e) ? 'sonar' : (e && e.type2 === ETYPE.DEPTH_CHARGE ? EA.stage3SlotClass(e) : null));
function oaswRepairCandidate(cand, pool, exJoint = false) {
  const reserved = EA.lbasReservedIds(cand);
  const recs = [];
  cand.slots.forEach((sl, si) => {
    if (!EA.ASW_ROLE_STYPES.has(sl.ship.stype)) return;
    const slots = [];
    const ship = sl.ship;
    sl.equipIds.forEach((pid, k) => {
      if (pid != null && reserved.has(pid)) return;
      const cls = pid != null ? aswSlotClass(pool[pid]) : null;
      if (cls) {
        slots.push({ k, cur: pool[pid], aswCur: true, allowed: (x) => aswSlotClass(x) === cls && canEquipInSlot(ship, x, k), score: (x) => EA.genericKindScore(ship, x) });
      } else {
        // (review) a slot holding a non-ASW item or nothing may take any ASW item for a needer; otherwise it keeps its item
        slots.push({ k, cur: pid != null ? pool[pid] : null, aswCur: false, allowed: (x) => !!aswSlotClass(x) && canEquipInSlot(ship, x, k), score: (x) => EA.genericKindScore(ship, x) });
      }
    });
    if (slots.length) recs.push({ si, ship: sl.ship, slots });
  });
  if (!recs.some((x) => { const r = EA.oaswRule(x.ship); return r === 'DE' || r === '100'; })) return 0;
  const used = getUsedPoolIds(cand);
  const free = [];
  for (let pid = 0; pid < pool.length; pid++) if (!used.has(pid) && !reserved.has(pid) && aswSlotClass(pool[pid])) free.push(pool[pid]);
  const shipOf = (x, items) => {
    const sl = cand.slots[x.si];
    const equips = sl.equipIds.map((pid) => (pid != null ? pool[pid] : null));
    x.slots.forEach((s, j) => { equips[s.k] = items ? (items[j] || (s.aswCur ? null : s.cur)) : s.cur; });
    return { ...sl.ship, equips, exEquip: candExItem(sl, pool, exJoint) };
  };
  const r = EA.oaswAssignment(recs, free, { buildShip: (i, items) => shipOf(recs[i], items) });
  if (!r) return 0;
  const before = EA.oaswCount(recs.map((x) => shipOf(x, null)));
  const after = EA.oaswCount(recs.map((x, i) => shipOf(x, r.assign[i])));
  if (after <= before) return 0;
  const pidOf = new Map();
  for (let pid = 0; pid < pool.length; pid++) pidOf.set(pool[pid], pid);
  let changed = 0;
  const emptied = [];
  recs.forEach((x, i) => x.slots.forEach((s, j) => {
    const it = r.assign[i][j];
    if (!it && !s.aswCur) return; // (keeps its non-ASW item)
    const pid = it ? pidOf.get(it) : null;
    if (pid !== cand.slots[x.si].equipIds[s.k]) changed++;
    cand.slots[x.si].equipIds[s.k] = pid;
    if (pid == null) emptied.push([x.si, s.k]);
  }));
  // (review) a donor slot left without an item: the anti-sub fallback (gun / radar / torpedo, as in autoEquipFleet)
  if (emptied.length) {
    const usedNow = getUsedPoolIds(cand);
    for (const pid of reserved) usedNow.add(pid);
    for (const [si, k] of emptied) {
      const ship = cand.slots[si].ship;
      const gt = (ship.stype === STYPE.CL || ship.stype === STYPE.CT || ship.stype === STYPE.CLT) ? ETYPE.MEDIUM_GUN : ETYPE.SMALL_GUN;
      let pid = findBestUnused(pool, usedNow, ship, (e) => e.type2 === gt, (e) => (e.fp || 0) * 10 + (e.acc || 0) * 4 + (e.lv || 0) * 3 + calcEquipFitScoreBonus(ship, e), k);
      if (pid < 0) pid = findBestUnused(pool, usedNow, ship, (e) => e.type2 === ETYPE.SMALL_RADAR || e.type2 === ETYPE.LARGE_RADAR, (e) => (e.los || 0) * 8 + (e.acc || 0) * 5 + (e.aa || 0) * 3, k);
      if (pid < 0) pid = findBestUnused(pool, usedNow, ship, (e) => e.type2 === ETYPE.TORPEDO, (e) => (e.torp || 0) * 10, k);
      if (pid >= 0) { cand.slots[si].equipIds[k] = pid; usedNow.add(pid); }
    }
  }
  return changed;
}

// Is the candidate's fleet LoS (formula 33) below the route LoS target + 1.2? false on maps without a LoS check. (The aux
// re-equip's losShort; Wave 65: also the Stage 3 aux modes' LoS keep rule.)
function candLoSShort(cand, pool, mapDef, hqLevel, features) {
  if (!(mapDef.losCn > 0 && mapDef.losReq > 0)) return false;
  const curFleet = materializeCandidate(cand, pool);
  const tgt = (mapDef.losTarget === 'route' || features.losGoalNodes) ? routeLoSTarget(curFleet, mapDef, hqLevel, rcOfCand(cand, features), features.losGoalNodes || null) : mapDef.losReq;
  return tgt > 0 && calcFleetLoS33(curFleet.map((x) => cloneShipForSortie(x, false)), hqLevel, mapDef.losCn) < tgt + 1.2;
}

// Wave 89: the fifth-slot filler's seaplane option (EA.fillEmptySlots ctx.seaplane) for a BBV / CAV -- an empty slot with planes
// takes the seaplane worth most there (EA.seaplaneValue on the candidate's fleet); {} for the other hulls.
function fifthSeaplaneCtx(cand, s, pool, mapDef, hqLevel, gaugePhase, gaugeLeft, features) {
  if (s.stype !== STYPE.BBV && s.stype !== STYPE.CAV) return {};
  const seaCtx = seaCtxOfCand(cand, mapDef, hqLevel, pool, gaugePhase, gaugeLeft, features);
  return { seaplane: { planes: (k) => (s.slotPlanes || [])[k] || 0, value: (k, e) => EA.seaplaneValue(s, k, e, seaCtx) } };
}
// Wave 106 (geminireview3 §89-3): a run with required gear leaves the fifth-slot filler (Wave 88) out of the role loadouts -- the
// repair puts a required item into an empty slot first (with the slot filled it would replace another ship's item). After the
// repair the five-slot hulls' slots that are still empty take the same filler (two main guns kept, the plane slot's seaplane);
// adding items never breaks a >= requirement (bans are out of the pool). Restricted cruisers / DDs had their own filler already.
function fillFifthAfterRepair(cand, pool, mapDef, hqLevel, features, gaugePhase, gaugeLeft) {
  const used = getUsedPoolIds(cand);
  cand.slots.forEach((sl) => {
    const s = sl.ship;
    const count = s.slotCount || sl.equipIds.length;
    if (!(count >= 5 && EA.FIFTH_SLOT_STYPES.has(s.stype)) || !sl.equipIds.some((p) => p == null)) return;
    if ([STYPE.CL, STYPE.CT, STYPE.CA].includes(s.stype) && hasSlotRestrictions(s)) return;
    const pick = (pred, sc) => {
      const p = findBestUnused(pool, used, s, pred, sc, undefined, hasSlotRestrictions(s) ? sl.equipIds : undefined);
      if (p < 0) return null;
      used.add(p);
      return p;
    };
    const out = EA.fillEmptySlots(s, sl.equipIds, (p) => pool[p], pick, {
      antiSub: !!(features.isPureASWMap || features.bossHasSubs) && EA.ASW_ROLE_STYPES.has(s.stype), antiInstall: !!features.bossHasInstallation,
      exItem: sl.exEquipPoolId != null ? pool[sl.exEquipPoolId] : null, keepDoubleAttack: true,
      ...fifthSeaplaneCtx(cand, s, pool, mapDef, hqLevel, gaugePhase, gaugeLeft, features),
    });
    out.forEach((p, k) => { sl.equipIds[k] = p; });
  });
}
// §92 C: is the engine's anti-installation picker on for this run / these features (installation boss, targets known)?
const aiEngineOn = (features) => !!(features && features.aiPicker === 'engine' && features.bossHasInstallation && features.aiTargets && features.aiTargets.list.length);
// §92 C: the slots `slots` of arr (pool ids) of ship s take the engine's best multiset of the free anti-installation items (AI.
// pickAntiInstallCombo; used: the taken pool ids, the picks are added); returns the slots left empty (the caller's other role)
function aiPickSlotIds(s, arr, slots, pool, used, features, exItem = null, form = 1) {
  const open = slots.filter((k) => k < arr.length && arr[k] == null);
  if (!open.length) return [];
  const pidOf = new Map();
  const cands = [];
  for (let pid = 0; pid < pool.length; pid++) {
    const e = pool[pid];
    if (used.has(pid) || !AI.isAiItem(e) || !canEquipMaster(s, e)) continue;
    pidOf.set(e, pid);
    cands.push(e);
  }
  const r = AI.pickAntiInstallCombo(s, arr.map((p) => (p != null ? pool[p] : null)), open, cands, features.aiTargets, { exItem, form });
  const left = [];
  open.forEach((k, j) => {
    const e = r ? r.picks[j] : null;
    if (e) { arr[k] = pidOf.get(e); used.add(arr[k]); } else left.push(k);
  });
  return left;
}
// Re-equip a single newly swapped-in ship using unused pool items cleanly (preserving fixed slotCount length & reserving port exEquip)
// §92 C: with the engine picker (aiEngineOn) a cruiser's anti-installation slots (CL / CT: the seaplane slot and the side slot;
// CA / CAV: the side slot) are one engine pick, a destroyer's third slot the engine's best item, a submarine's amphibious tank
// by the engine's value; a slot left empty takes its legacy role. Legacy mode: unchanged.
function equipSingleShipFromPoolCore(cand, slotIdx, pool, mapDef, hqLevel, features, gaugePhase = 'pre', gaugeLeft = null) {
  const sl = cand.slots[slotIdx];
  const s = sl.ship;
  const used = getUsedPoolIds(cand);
  for (const pid of sl.equipIds) { if (pid != null) used.delete(pid); }
  if (sl.exEquipPoolId != null) { used.delete(sl.exEquipPoolId); sl.exEquipPoolId = null; sl.exEquipAdded = false; }
  if (features.exJoint) {
    // Wave 35: joint ex slot (same heuristic as autoEquipFleet: EA.exSlotScore, chosen before the main slots)
    sl.exEquipPoolId = pickExPid(s, pool, used, exCtxOfCand(cand, features, mapDef, hqLevel, gaugePhase, gaugeLeft), otherShipsOf(cand, slotIdx));
    if (sl.exEquipPoolId != null) {
      used.add(sl.exEquipPoolId);
      sl.exEquipAdded = !EA.samePortItem(s, pool[sl.exEquipPoolId]);
    }
  } else sl.exEquipPoolId = reservePortExEquip(s, pool, used);
  const count = s.slotCount || 2;
  const arr = new Array(count).fill(null);
  sl.equipIds = arr;
  const aiEng = aiEngineOn(features); // (§92 C)

  // (Wave 51: a ship with per-slot restrictions only takes an item its picks so far + it can still be arranged with)
  const takeBest = (pred, scoreFn) => {
    const bestPid = findBestUnused(pool, used, s, pred, scoreFn, undefined, hasSlotRestrictions(s) ? arr : undefined);
    if (bestPid >= 0) used.add(bestPid);
    return bestPid;
  };
  // Wave 51 (audit20 H1): after the role picks -- legal arrangement + the empty slots of restricted DD / DE / CL / CT / CLT / CA
  // hulls and of 4-slot DD / DE filled (as autoEquipFleet's legalizeShip)
  const finishSlots = () => {
    legalizeCandSlot(sl, pool, { used });
    const FILL = [STYPE.DD, STYPE.DE, STYPE.CL, STYPE.CT, STYPE.CLT, STYPE.CA];
    const fillIt = FILL.includes(s.stype) && (hasSlotRestrictions(s) || ((s.stype === STYPE.DD || s.stype === STYPE.DE) && count >= 4));
    // Wave 88: a battleship / cruiser with five slots -- the role picks below name four, the fifth stayed empty (as in
    // autoEquipFleet; EA.FIFTH_SLOT_STYPES). Anti-sub gear only for the hulls that get an anti-sub loadout; the night double
    // attack of a hull with two main guns is kept. features.fifthSlot false (constraints.fifthSlotFill: false, or a run with
    // required gear) = as before.
    const fillFifth = !fillIt && features.fifthSlot !== false && !features._noFifthFill && count >= 5 && EA.FIFTH_SLOT_STYPES.has(s.stype);
    if (!(fillIt || fillFifth) || !sl.equipIds.some((p) => p == null)) return;
    const antiSub = !!(features.isPureASWMap || features.bossHasSubs) && (fillIt || EA.ASW_ROLE_STYPES.has(s.stype));
    // (Wave 106 §89-2: a restricted cruiser -- 夕張改二特 -- keeps her night double attack like the fifth slot: no torpedo filler)
    const out = EA.fillEmptySlots(s, sl.equipIds, (p) => pool[p], (pred, sc) => { const p = takeBest(pred, sc); return p >= 0 ? p : null; },
      { antiSub, antiInstall: !!features.bossHasInstallation, exItem: sl.exEquipPoolId != null ? pool[sl.exEquipPoolId] : null,
        ...(fillIt ? EA.keepDACtx(s, features.ddFillKeepDA !== false) : { keepDoubleAttack: true, ...fifthSeaplaneCtx(cand, s, pool, mapDef, hqLevel, gaugePhase, gaugeLeft, features) }) });
    out.forEach((p, k) => { sl.equipIds[k] = p; });
  };

  if (isCarrier(s)) {
    const curShips = materializeCandidate(cand, pool);
    const curAP = calcFleetAirPower(curShips.map((x) => cloneShipForSortie(x, false)));
    // Phase L (addendum A8): LBAS-reduced enemy fighter power (features.lbasFpScale only in LBAS runs)
    const targetAP = estimateRouteAirTarget(curShips, mapDef, hqLevel, false, gaugePhase, false, rcOfCand(cand, features), features.lbasFpScale || null, gaugeLeft);
    const slotOrder = Array.from({ length: count }, (_, i) => i).sort((a, b) => (s.slotPlanes[a] || 0) - (s.slotPlanes[b] || 0));
    // Wave 84: an air superiority this carrier cannot give the fleet is not chased -- a dry run of the fill below tells what air
    // power is within reach; short of the AS target the fighters aim at the highest line reached (parity, denial; none: no
    // fighter). The fill used to put a fighter in every slot but the largest whenever AS was out of reach, so a carrier swapped
    // into a fleet on such a route looked far worse than she is (the same loadout that cut the 龍驤改 skeleton of live 7-5-3 in
    // Stage 1). features.airFallback false (constraints.stage3AirFallback: false) = the pre-84 fill.
    let fillTarget = targetAP;
    // Wave 95 (geminireview2 §79): a fighter's air power in a slot is the engine's (calcSlotAirPower, what curAP is made of). It
    // was sqrt(planes) x AA + 15 -- 10 short for a fighter at full proficiency (+25), 15 over for one without: 赤城改 on 4-3
    // (target 179) with three full-proficiency 紫電改二 reaches 183, the dry run said 153, fell back to parity and she got two
    // fighters (124). features.airExact false (constraints.stage3AirExact: false; always with airFallback off) = the old sum.
    const exactAP = features.airFallback !== false && features.airExact !== false;
    const slotAP = (pid, idx) => (exactAP ? calcSlotAirPower(pool[pid], s.slotPlanes[idx] || 0, false) : Math.floor(Math.sqrt(s.slotPlanes[idx] || 0) * (pool[pid].aa || 0) + 15));
    if (features.airFallback !== false && targetAP > 0) {
      // (the air level most of the run's kept carrier skeletons scored best with in Stage 1, when below air superiority)
      // Wave 95 (§79): of the skeletons with as many carriers as this fleet (features.mapAirLevelByCv) -- one vote over all of
      // them gave a two-carrier fleet the 'none' that single light carriers scored best with (4-5: 赤城改 + 翔鶴改 reach 330
      // against a target of 290; swapped in, 赤城改 got no fighter). No kept skeleton with that many carriers: no cap.
      const lvCap = features.mapAirLevelByCv ? features.mapAirLevelByCv[cand.slots.filter((x) => isCarrier(x.ship)).length] : features.mapAirLevel;
      if (lvCap && lvCap !== 'as') fillTarget = Math.min(targetAP, airLevelTarget(lvCap, routeMaxEnemyAirPower(curShips, mapDef, hqLevel, gaugePhase, false, rcOfCand(cand, features), features.lbasFpScale || null, gaugeLeft)));
      const dry = new Set(used);
      let apMax = curAP;
      for (const idx of slotOrder) {
        if (apMax >= fillTarget || idx === slotOrder[slotOrder.length - 1]) continue;
        const f = findBestUnused(pool, dry, s, (e) => e.type2 === ETYPE.FIGHTER, (e) => (e.aa || 0) * 10 + (e.alv || 0) * 6, undefined, hasSlotRestrictions(s) ? arr : undefined);
        if (f >= 0) { dry.add(f); apMax += slotAP(f, idx); }
      }
      if (apMax < fillTarget) {
        const maxE = routeMaxEnemyAirPower(curShips, mapDef, hqLevel, gaugePhase, false, rcOfCand(cand, features), features.lbasFpScale || null, gaugeLeft);
        fillTarget = ['parity', 'denial'].map((lv) => airLevelTarget(lv, maxE)).find((t) => t <= apMax) || 0;
      }
    }
    let ap = curAP;
    for (const idx of slotOrder) {
      if (ap < fillTarget && idx !== slotOrder[slotOrder.length - 1]) {
        const f = takeBest((e) => e.type2 === ETYPE.FIGHTER, (e) => (e.aa || 0) * 10 + (e.alv || 0) * 6);
        if (f >= 0) { arr[idx] = f; ap += slotAP(f, idx); }
      }
    }
    // Wave 65 (geminireview §43 P3a): the remaining slots biggest first (as autoEquipFleet's bomberOrder), so the best attack
    // plane takes the largest slot (was slot order: 1-2 赤城改 [20,20,32,10] got its only TBF in the 20-plane slot 1)
    const fillOrder = Array.from({ length: count }, (_, i) => i).sort((a, b) => (s.slotPlanes[b] || 0) - (s.slotPlanes[a] || 0) || a - b);
    for (const i of fillOrder) {
      if (arr[i] != null) continue;
      const hasRadarAlready = arr.some((x) => x != null && isRadar(pool[x]));
      // Ship-swap equip: a tiny-slot carrier radar only while the fleet is actually short of the LoS target (geminireview §26)
      const losShort = !(mapDef.losCn > 0 && mapDef.losReq > 0)
        || (() => {
          const curFleet = materializeCandidate(cand, pool);
          // per-route LoS target on maps with losTarget 'route' (legacy maps: losReq, unchanged); Wave 52: reach-objective goal nodes
          const tgt = (mapDef.losTarget === 'route' || features.losGoalNodes) ? routeLoSTarget(curFleet, mapDef, hqLevel, rcOfCand(cand, features), features.losGoalNodes || null) : mapDef.losReq;
          return calcFleetLoS33(curFleet.map((x) => cloneShipForSortie(x, false)), hqLevel, mapDef.losCn) < tgt + 1.2;
        })();
      if ((s.slotPlanes[i] || 0) <= 5 && arr.some((x) => x != null) && !hasRadarAlready && features.checksLoS && losShort) {
        const r = takeBest(isRadar, (e) => (e.los || 0) * 10 + (e.acc || 0) * 5);
        if (r >= 0) { arr[i] = r; continue; }
      }
      const p = features.bossHasInstallation
        ? takeBest((e) => e.type2 === ETYPE.TORP_BOMBER || (e.type2 === ETYPE.DIVE_BOMBER && ANTI_INSTALL_DB_IDS.has(e.id)), (e) => (ANTI_INSTALL_DB_IDS.has(e.id) ? 60 + (e.bomb || 0) * 10 : (e.torp || 0) * 10) + (e.alv || 0) * 8 + calcEquipFitScoreBonus(s, e))
        : takeBest((e) => e.type2 === ETYPE.TORP_BOMBER || e.type2 === ETYPE.DIVE_BOMBER, (e) => Math.max(e.torp || 0, e.bomb || 0) * 10 + (e.alv || 0) * 8 + calcEquipFitScoreBonus(s, e));
      if (p >= 0) arr[i] = p;
    }
  } else if ((features.isPureASWMap || features.bossHasSubs) && [STYPE.DE, STYPE.DD, STYPE.CL, STYPE.CLT, STYPE.CT].includes(s.stype)) {
    const p1 = takeBest((e) => e.type2 === ETYPE.SONAR || e.type2 === ETYPE.LARGE_SONAR, (e) => (e.asw || 0) * 10 + (e.lv || 0) * 3);
    if (p1 >= 0) arr[0] = p1;
    if (count >= 2) {
      let p2 = takeBest((e) => ASW_SYNERGY_DCP_IDS.has(e.id), (e) => (e.asw || 0) * 10 + (e.lv || 0) * 3);
      if (p2 < 0) p2 = takeBest((e) => e.type2 === ETYPE.DEPTH_CHARGE, (e) => (e.asw || 0) * 10);
      if (p2 >= 0) arr[1] = p2;
    }
    if (count >= 3) {
      if (!features.isPureASWMap && s.stype === STYPE.CL) {
        const mg = takeBest((e) => e.type2 === ETYPE.MEDIUM_GUN, (e) => (e.fp || 0) * 10 + (e.acc || 0) * 4);
        if (mg >= 0) arr[2] = mg;
      }
      if (arr[2] == null) {
        let p3 = takeBest((e) => ASW_SYNERGY_DC_IDS.has(e.id), (e) => (e.asw || 0) * 10 + (e.lv || 0) * 3);
        if (p3 < 0) p3 = takeBest((e) => PURE_DC_IDS.has(e.id), (e) => (e.asw || 0) * 10);
        if (p3 >= 0) arr[2] = p3;
      }
    }
    const fallbackGun = (s.stype === STYPE.CL || s.stype === STYPE.CT || s.stype === STYPE.CLT) ? ETYPE.MEDIUM_GUN : ETYPE.SMALL_GUN;
    for (let k = 0; k < count; k++) {
      if (arr[k] != null) continue;
      let fb = takeBest((e) => e.type2 === fallbackGun, (e) => (e.fp || 0) * 10 + (e.acc || 0) * 4 + (e.lv || 0) * 3 + calcEquipFitScoreBonus(s, e));
      if (fb < 0) fb = takeBest(isRadar, (e) => (e.los || 0) * 8 + (e.acc || 0) * 5);
      if (fb < 0) fb = takeBest((e) => e.type2 === ETYPE.TORPEDO, (e) => (e.torp || 0) * 10);
      if (fb >= 0) arr[k] = fb;
    }
  } else if (features.isPureASWMap && (s.stype === STYPE.BBV || s.stype === STYPE.CAV)
    && pool.some((e, pid) => !used.has(pid) && (e.type2 === ETYPE.SEAPLANE_BOMBER || e.type2 === ETYPE.AUTOGYRO) && canEquipMaster(s, e))) {
    // (Wave 49b: only when an ASW-capable aircraft is free for this ship -- otherwise the usual branch below, as autoEquipFleet)
    // Wave 49 (geminireview §34-3): as autoEquipFleet's 'full' anti-sub BBV / CAV (plane slots -> ASW-capable seaplane bomber /
    // rotorcraft by ASW, other slots -> radar, else seaplane recon); no main guns against submarines
    const planes = (k) => ((s.slotPlanes || [])[k] || 0);
    const planeIdx = [...Array(count).keys()].filter((k) => planes(k) > 0).sort((a, b) => planes(b) - planes(a) || a - b);
    for (const k of planeIdx) {
      const a = takeBest((e) => e.type2 === ETYPE.SEAPLANE_BOMBER || e.type2 === ETYPE.AUTOGYRO, (e) => (e.asw || 0) * 10 + (e.lv || 0) + 1);
      if (a >= 0) arr[k] = a;
    }
    for (let k = 0; k < count; k++) {
      if (arr[k] != null) continue;
      let r = takeBest((e) => e.type2 === ETYPE.SMALL_RADAR || e.type2 === ETYPE.LARGE_RADAR, (e) => (e.los || 0) * 6 + (e.acc || 0) * 6 + (e.eva || 0) * 3);
      if (r < 0) r = takeBest((e) => e.type2 === ETYPE.SEAPLANE_RECON, (e) => (e.los || 0) * 8 + (e.acc || 0) * 3);
      if (r >= 0) arr[k] = r;
    }
  } else if (s.stype === STYPE.AV) {
    for (let k = 0; k < count; k++) {
      const p = (k === count - 1)
        ? takeBest((e) => e.type2 === ETYPE.MIDGET_SUB, (e) => e.torp || 0)
        : takeBest((e) => e.type2 === ETYPE.SEAPLANE_BOMBER || e.type2 === ETYPE.SEAPLANE_FIGHTER, (e) => (e.bomb || 0) * 2 + (e.aa || 0) * 4 + (e.alv || 0) * 5 + calcEquipFitScoreBonus(s, e));
      if (p >= 0) arr[k] = p;
    }
  } else if (isBB(s)) {
    for (let k = 0; k < Math.min(2, count); k++) {
      const g = takeBest((e) => e.type2 === ETYPE.LARGE_GUN, (e) => (e.fp || 0) * 10 + (e.acc || 0) * 4 + (e.lv || 0) * 3 + calcEquipFitScoreBonus(s, e));
      if (g >= 0) arr[k] = g;
    }
    if (count >= 3) {
      // Wave 42 (geminireview §30.1): BBV recon-or-bomber slot valued per kind (EA.seaplaneValue, as autoEquipFleet)
      const seaCtx = seaCtxOfCand(cand, mapDef, hqLevel, pool, gaugePhase, gaugeLeft, features);
      const r = s.stype === STYPE.BBV
        ? takeBest((e) => e.type2 === ETYPE.SEAPLANE_RECON || e.type2 === ETYPE.SEAPLANE_BOMBER, (e) => EA.seaplaneValue(s, EA.seaplaneSlotIdx(s), e, seaCtx))
        : takeBest((e) => e.type2 === ETYPE.SEAPLANE_RECON, (e) => (e.los || 0) * 8 + (e.acc || 0) * 3 + calcEquipFitScoreBonus(s, e));
      if (r >= 0) arr[EA.seaplaneSlotIdx(s)] = r; // (Wave 42: the larger of slots 3 / 4)
    }
    if (count >= 4) {
      const t3 = features.bossHasInstallation ? takeBest((e) => e.type2 === ETYPE.TYPE3_SHELL, antiInstallGearScore) : -1;
      const ap = t3 >= 0 ? t3 : takeBest((e) => e.type2 === ETYPE.AP_SHELL || isRadar(e), (e) => (e.type2 === ETYPE.AP_SHELL ? 200 : 0) + (e.fp || 0) * 5 + (e.acc || 0) * 5 + calcEquipFitScoreBonus(s, e));
      if (ap >= 0) arr[EA.seaplaneSlotIdx(s) === 3 ? 2 : 3] = ap;
    }
  } else if (s.stype === STYPE.CA || s.stype === STYPE.CAV || s.stype === STYPE.CL || s.stype === STYPE.CT) {
    for (let k = 0; k < Math.min(2, count); k++) {
      const g = takeBest((e) => e.type2 === ETYPE.MEDIUM_GUN, (e) => (e.fp || 0) * 10 + (e.acc || 0) * 3 + (e.lv || 0) * 3 + calcEquipFitScoreBonus(s, e));
      if (g >= 0) arr[k] = g;
    }
    // Wave 106 (geminireview3 §89-1): a cruiser able to carry a midget sub (canEquip; not on installation-boss maps, as the
    // anti-installation loadouts) takes one as autoEquipFleet: a CL / CT in slot 3 (her slot 4 then the recon / radar), a CA / CAV
    // with 4+ slots in the radar slot beside the seaplane. features.cruiserMidget false = the old loadout.
    const midgetOk = features.cruiserMidget !== false && !features.bossHasInstallation && count >= 3
      && pool.some((e) => EA.isMidgetSub(e) && canEquipMaster(s, e));
    const isCLc = s.stype === STYPE.CL || s.stype === STYPE.CT;
    const midSlot = !midgetOk ? -1 : isCLc ? 2 : (count >= 4 ? (EA.seaplaneSlotIdx(s) === 3 ? 2 : 3) : -1);
    const midPid = midSlot >= 0 ? findBestUnused(pool, used, s, EA.isMidgetSub, (e) => (e.torp || 0) * 10 + (e.lv || 0), midSlot) : -1;
    if (midPid >= 0) {
      used.add(midPid);
      arr[midSlot] = midPid;
      if (isCLc && count >= 4) {
        const r = takeBest((e) => e.type2 === ETYPE.SEAPLANE_RECON || isRadar(e), (e) => (e.type2 === ETYPE.SEAPLANE_RECON ? 100 : 0) + (e.los || 0) * 8 + (e.acc || 0) * 4);
        if (r >= 0) arr[3] = r;
      } else if (!isCLc) {
        // (the seaplane slot as below)
        const seaCtx = s.stype === STYPE.CAV ? seaCtxOfCand(cand, mapDef, hqLevel, pool, gaugePhase, gaugeLeft, features) : null;
        const r = seaCtx
          ? takeBest((e) => e.type2 === ETYPE.SEAPLANE_RECON || e.type2 === ETYPE.SEAPLANE_BOMBER || isRadar(e), (e) => (EA.SEAPLANE_TYPES.has(e.type2) ? 100 + 0.8 * EA.seaplaneValue(s, EA.seaplaneSlotIdx(s), e, seaCtx) : (e.los || 0) * 8 + (e.acc || 0) * 4))
          : takeBest((e) => e.type2 === ETYPE.SEAPLANE_RECON || isRadar(e), (e) => (e.type2 === ETYPE.SEAPLANE_RECON ? 100 : 0) + (e.los || 0) * 8 + (e.acc || 0) * 4);
        if (r >= 0) arr[EA.seaplaneSlotIdx(s)] = r;
      }
    } else if (count >= 3) {
      if (aiEng) aiPickSlotIds(s, arr, [...(isCLc ? [EA.seaplaneSlotIdx(s)] : []), ...(count >= 4 ? [EA.seaplaneSlotIdx(s) === 3 ? 2 : 3] : [])], pool, used, features, sl.exEquipPoolId != null ? pool[sl.exEquipPoolId] : null); // (§92 C)
      const ai3 = (features.bossHasInstallation && !aiEng && (s.stype === STYPE.CL || s.stype === STYPE.CT)) ? takeBest(isAntiInstallGear, antiInstallGearScore) : -1;
      // Wave 42: a CAV's seaplane slot also takes seaplane bombers, valued per kind (EA.seaplaneValue, 0.8 x: the recon scale here)
      const seaCtx = s.stype === STYPE.CAV ? seaCtxOfCand(cand, mapDef, hqLevel, pool, gaugePhase, gaugeLeft, features) : null;
      const r = arr[EA.seaplaneSlotIdx(s)] != null ? -1 : ai3 >= 0 ? ai3 : (seaCtx
        ? takeBest((e) => e.type2 === ETYPE.SEAPLANE_RECON || e.type2 === ETYPE.SEAPLANE_BOMBER || isRadar(e), (e) => (EA.SEAPLANE_TYPES.has(e.type2) ? 100 + 0.8 * EA.seaplaneValue(s, EA.seaplaneSlotIdx(s), e, seaCtx) : (e.los || 0) * 8 + (e.acc || 0) * 4))
        : takeBest((e) => e.type2 === ETYPE.SEAPLANE_RECON || isRadar(e), (e) => (e.type2 === ETYPE.SEAPLANE_RECON ? 100 : 0) + (e.los || 0) * 8 + (e.acc || 0) * 4));
      if (r >= 0) arr[EA.seaplaneSlotIdx(s)] = r; // (Wave 42: CAV seaplane in the larger of slots 3 / 4)
    }
    if (count >= 4 && midPid < 0) {
      const ai4 = features.bossHasInstallation && !aiEng ? takeBest(isAntiInstallGear, antiInstallGearScore) : -1;
      const r4 = arr[EA.seaplaneSlotIdx(s) === 3 ? 2 : 3] != null ? -1 : ai4 >= 0 ? ai4 : takeBest(isRadar, (e) => (e.los || 0) * 6 + (e.acc || 0) * 6);
      if (r4 >= 0) arr[EA.seaplaneSlotIdx(s) === 3 ? 2 : 3] = r4;
    }
  } else if (s.stype === STYPE.CLT) {
    let ms = takeBest((e) => e.type2 === ETYPE.MIDGET_SUB, (e) => e.torp || 0);
    if (ms < 0) ms = takeBest((e) => e.type2 === ETYPE.TORPEDO, (e) => (e.torp || 0) * 10 + (e.lv || 0) * 3 + calcEquipFitScoreBonus(s, e)); // (Wave 46 review 1: no empty first slot)
    if (ms >= 0) arr[0] = ms;
    const preferTorp = !features.bossHasInstallation && (count <= 2 || (s.luck || 0) >= 35);
    for (let k = 1; k < count; k++) {
      let g = -1;
      if (preferTorp) {
        g = takeBest((e) => e.type2 === ETYPE.TORPEDO, (e) => (e.torp || 0) * 10 + (e.lv || 0) * 3 + calcEquipFitScoreBonus(s, e));
        if (g < 0) g = takeBest((e) => e.type2 === ETYPE.MEDIUM_GUN && !CL_OVERWEIGHT_203_IDS.has(e.id), (e) => (e.fp || 0) * 10 + (e.acc || 0) * 3 + calcEquipFitScoreBonus(s, e));
        if (g < 0) g = takeBest((e) => e.type2 === ETYPE.MEDIUM_GUN, (e) => (e.fp || 0) * 10 + (e.acc || 0) * 3 + calcEquipFitScoreBonus(s, e));
      } else {
        g = takeBest((e) => e.type2 === ETYPE.MEDIUM_GUN && !CL_OVERWEIGHT_203_IDS.has(e.id), (e) => (e.fp || 0) * 10 + (e.acc || 0) * 3 + (e.lv || 0) * 3 + calcEquipFitScoreBonus(s, e));
        if (g < 0) g = takeBest((e) => e.type2 === ETYPE.TORPEDO, (e) => (e.torp || 0) * 10 + (e.lv || 0) * 3 + calcEquipFitScoreBonus(s, e));
        if (g < 0) g = takeBest((e) => e.type2 === ETYPE.MEDIUM_GUN, (e) => (e.fp || 0) * 10 + (e.acc || 0) * 3 + calcEquipFitScoreBonus(s, e));
      }
      if (g >= 0) arr[k] = g;
    }
  } else if (s.stype === STYPE.DD || s.stype === STYPE.DE) {
    // (Wave 117 §98: features.ddLuckDA -- the run's Stage 1 chose two guns + radar for most high-luck destroyers it measured, or
    //  measured none -- a swapped-in high-luck destroyer gets the gun loadout below; Stage 3's DD modes try TCI on her)
    if (!features.bossHasInstallation && (s.luck || 0) >= 40 && count >= 2 && !features.ddLuckDA) {
      for (let k = 0; k < count; k++) {
        const tp = takeBest((e) => e.type2 === ETYPE.TORPEDO, (e) => (e.torp || 0) * 10 + (e.lv || 0) * 3);
        if (tp >= 0) arr[k] = tp;
      }
    } else {
      // (Wave 117: a high-luck destroyer given the gun loadout by features.ddLuckDA takes it as autoEquipFleet's -- the fit-aware
      //  gun score, a torpedo when no small radar is free -- §101-1: a lookout / an AA gun, EA.keepDACtx; every other destroyer as before)
      const hlDA = !!features.ddLuckDA && !features.bossHasInstallation && (s.luck || 0) >= 40 && count >= 2;
      for (let k = 0; k < Math.min(2, count); k++) {
        const g = takeBest((e) => e.type2 === ETYPE.SMALL_GUN, (e) => (e.fp || 0) * 10 + (e.aa || 0) * 4 + (e.acc || 0) * 5 + (hlDA ? (e.lv || 0) * 3 + calcEquipFitScoreBonus(s, e) : 0));
        if (g >= 0) arr[k] = g;
      }
      if (count >= 3) {
        if (aiEng) aiPickSlotIds(s, arr, [2], pool, used, features, sl.exEquipPoolId != null ? pool[sl.exEquipPoolId] : null); // (§92 C)
        const ai3 = features.bossHasInstallation && !aiEng ? takeBest(isAntiInstallGear, antiInstallGearScore) : -1;
        let r = arr[2] != null ? -1 : ai3 >= 0 ? ai3 : takeBest((e) => e.type2 === ETYPE.SMALL_RADAR, (e) => (e.los || 0) * 10 + (e.acc || 0) * 5 + (hlDA ? (e.aa || 0) * 3 : 0));
        if (r < 0 && hlDA && arr[2] == null) {
          if (features.ddFillKeepDA === false) r = takeBest((e) => e.type2 === ETYPE.TORPEDO, (e) => (e.torp || 0) * 10);
          else {
            EA.fillEmptySlots(s, arr, (p) => pool[p], (pred, sc) => { const p = takeBest(pred, sc); return p >= 0 ? p : null; },
              { antiSub: !!(features.isPureASWMap || features.bossHasSubs), exItem: sl.exEquipPoolId != null ? pool[sl.exEquipPoolId] : null, onlySlots: new Set([2]), ...EA.keepDACtx(s) })
              .forEach((p, k) => { arr[k] = p; });
          }
        }
        if (r >= 0) arr[2] = r;
      }
    }
  } else if (s.stype === STYPE.SS || s.stype === STYPE.SSV) {
    // Wave 46 (geminireview §32): the same loadout as autoEquipFleet (EA.subLoadout 'auto': opening midget below Lv 10, amp tank on
    // installation bosses, night CI kit, torpedoes; SSV plane slots by the seaplane value) instead of torpedoes only
    const seaCtx = s.stype === STYPE.SSV ? seaCtxOfCand(cand, mapDef, hqLevel, pool, gaugePhase, gaugeLeft, features) : null;
    const sub = EA.subLoadout(s, count, (pred, sc) => { const r = takeBest(pred, sc); return r >= 0 ? r : null; }, {
      mode: 'auto', bossInstall: !!features.bossHasInstallation, bossInstallMain: !!features.bossInstallMain,
      ...(aiEng ? { ampScore: (e) => AI.aiValue(s, [e], null, features.aiTargets) } : {}), // (§92 C)
      seaScore: seaCtx ? (k, e) => EA.seaplaneValue(s, k, e, seaCtx) : null,
    });
    for (let k = 0; k < count; k++) if (sub[k] != null) arr[k] = sub[k];
  } else if (EA.AUX_FALLBACK_STYPES.has(s.stype)) {
    // Wave 41 (geminireview §29-2): auxiliary ships (AR / AS / AO / LHA) swapped in by Stage 3 -- same leftovers-only fallback as
    // autoEquipFleet step 8 (EA.auxFallbackAllowed / auxFallbackScore)
    // Wave 42 (Part B): the same capability-aware loadout as autoEquipFleet step 8 (EA.auxLoadout)
    const auxCtx = {
      antiSub: !!(features.isPureASWMap || features.bossHasSubs), subs: !!features.hasEnemySubs, radarsOk: !features.checksRadars,
      fleetIdx: slotIdx, fleetSize: cand.slots.length, noRepairFacility: !!features.noRepairFacility,
      airShort: () => {
        if (!(s.slotPlanes || []).some((p) => p > 0)) return false;
        const curShips = materializeCandidate(cand, pool);
        const tgt = estimateRouteAirTarget(curShips, mapDef, hqLevel, false, gaugePhase, false, rcOfCand(cand, features), features.lbasFpScale || null, gaugeLeft);
        return tgt > 0 && calcFleetAirPower(curShips.map((x) => cloneShipForSortie(x, false))) < tgt;
      },
      losShort: () => candLoSShort(cand, pool, mapDef, hqLevel, features),
      // Wave 65: range guard on pool ids, with the candidate's ex item
      itemOf: (pid) => pool[pid], exItem: sl.exEquipPoolId != null ? pool[sl.exEquipPoolId] : null,
    };
    const shipNow = { ...s, equips: arr.map(() => null) };
    EA.auxLoadout(shipNow, auxCtx, (pred, score) => { const pid = takeBest(pred, score); return pid >= 0 ? pid : null; }, (k, pid) => { arr[k] = pid; });
  }
  finishSlots();
  fleetAirReequip(cand, slotIdx, pool, mapDef, hqLevel, features, gaugePhase, gaugeLeft); // (§92 B)
}

// §92 B (geminireview3 §92-5): the single-ship re-equip of a non-carrier able to carry a free day fighter (EA.fleetAirHull: 伊勢改二 /
// 日向改二 / a fighter-capable LHA -- none on the benchmark ports; features.fleetAirSpf, constraints.stage3FleetAir: true = seaplane
// fighters on any non-carrier too): after her role loadout, her spare plane rows take fighters up to the highest line the
// candidate reaches -- AS, parity, denial of the route's peak enemy air power (features.lbasFpScale in land-base runs), the first
// one reachable, a line already met: nothing -- as autoEquipFleet's step 3f (EA.fleetAirRows / EA.fleetAirFill). Covers the Stage
// 3 ship swaps, the union's hull pass and the ship redos (equipSingleShipFromPoolCore). LoS-gated maps: a placement that takes the
// fleet LoS below min(LoS before, target + 1.2) is undone. features.fleetAir false (constraints.fleetAir: false, pre84) = none.
function fleetAirReequip(cand, si, pool, mapDef, hqLevel, features, gaugePhase = 'pre', gaugeLeft = null) {
  if (features.fleetAir === false || features.isPureASWMap) return;
  const sl = cand.slots[si];
  const s = sl.ship;
  if (isCarrier(s) || !(s.slotPlanes || []).some((p) => p > 0)) return;
  const spf = !!features.fleetAirSpf;
  const kindOk = (e) => EA.isFleetAirCarrierFighter(e) || (spf && e.type2 === ETYPE.SEAPLANE_FIGHTER); // (night fighters too: §92 KCNav follow-up)
  const used = getUsedPoolIds(cand);
  const free = [];
  for (let pid = 0; pid < pool.length; pid++) if (!used.has(pid) && kindOk(pool[pid]) && canEquipMaster(s, pool[pid])) free.push(pid);
  if (!free.length || (!spf && !EA.fleetAirHull(s, free.map((p) => pool[p])))) return;
  const ships = materializeCandidate(cand, pool);
  const E = routeMaxEnemyAirPower(ships, mapDef, hqLevel, gaugePhase, false, rcOfCand(cand, features), features.lbasFpScale || null, gaugeLeft);
  if (!(E > 0)) return;
  const asT = Math.ceil(Math.ceil(E * 1.5) * 1.15);
  const lines = [{ tag: 'as', T: asT }, { tag: 'parity', T: airLevelTarget('parity', E) }, { tag: 'denial', T: airLevelTarget('denial', E) }];
  const base = candAirPower(cand, pool);
  let losOk = null;
  if (mapDef.losCn > 0 && mapDef.losReq > 0) {
    const tgt = (mapDef.losTarget === 'route' || features.losGoalNodes) ? routeLoSTarget(ships, mapDef, hqLevel, rcOfCand(cand, features), features.losGoalNodes || null) : mapDef.losReq;
    const losOf = (fleet) => calcFleetLoS33(fleet.map((x) => cloneShipForSortie(x, false)), hqLevel, mapDef.losCn);
    const need = Math.min(losOf(ships), tgt + 1.2) - 1e-9;
    losOk = (arranged) => (pl) => {
      const ids = arranged.slice();
      for (const p of pl) ids[p.k] = p.token;
      const fleet = ships.slice();
      fleet[si] = { ...ships[si], equips: ids.map((p) => (p != null ? pool[p] : null)) };
      return losOf(fleet) >= need;
    };
  }
  for (const L of lines) {
    const fr = EA.fleetAirRows(s, sl.equipIds, (p) => pool[p], { routeRadars: !!features.checksRadars, antiSub: !!(features.isPureASWMap || features.bossHasSubs), iseKeep: L.T >= asT });
    const r = EA.fleetAirFill([{ si, ship: s, ...fr }], free, base, [L], (p) => pool[p], { allow: (ship, e, k) => kindOk(e) && canEquipInSlot(ship, e, k), ...(losOk ? { losOk: losOk(fr.arranged) } : {}) });
    if (!r) continue;
    if (r.placements.length) {
      sl.equipIds = fr.arranged.slice();
      for (const p of r.placements) sl.equipIds[p.k] = p.token;
    }
    return;
  }
}

// Wave 36: the run's clock. Every elapsed / remaining-time decision of the global optimizer reads clock.now(), so the only way
// the wall clock can change a result is through a recorded truncation (markTruncated). Default: Date.now.
// Test-only hook (not a user option, never set by the CLI / HTTP layers): constraints._clock =
//   { timeScale: k }   -> real clock running k times faster (= a machine k times slower; still real-time dependent)
//   { msPerSortie: m } -> deterministic virtual clock: time advances only by the simulated sorties (m ms per sortie, pure-route
//                         walks at 1/10, parallel batches divided by the worker count, template baseline as a fixed tier cost)
//   'real'             -> Date.now (overrides the test default below)
// Wave 48: env KC_RUN_CLOCK=virtual (set by tests/run_all_tests.js) makes the default (no _clock) a frozen virtual clock (no
// time passes): a run is never cut by real time, so every test result is the same on any machine / under any load; deadlines
// still apply when they are already past at the start (tests that check cuts pass an explicit { msPerSortie }).
// KC_RUN_CLOCK=virtual:<m> = the { msPerSortie: m } virtual clock (tests driving the CLI / HTTP layers, which take no _clock).
function makeRunClock(spec) {
  const envClock = process.env.KC_RUN_CLOCK || '';
  if (spec === undefined && envClock === 'virtual') spec = { msPerSortie: 0, frozen: true };
  else if (spec === undefined && /^virtual:\d+(\.\d+)?$/.test(envClock) && Number(envClock.slice(8)) > 0) spec = { msPerSortie: Number(envClock.slice(8)) };
  if (spec && typeof spec === 'object' && spec.frozen) {
    const t0 = Date.now();
    return { now: () => t0, charge: () => {}, virtual: true, frozen: true };
  }
  if (spec === 'real') return { now: Date.now, charge: () => {}, virtual: false };
  if (spec && typeof spec === 'object' && Number(spec.msPerSortie) > 0) {
    const t0 = Date.now();
    const m = Number(spec.msPerSortie);
    let v = 0;
    // (routeScale, benchmark only: scale of the pure-route census charges; default 1 = unchanged)
    return { now: () => t0 + v, charge: (sorties) => { v += Math.max(0, Number(sorties) || 0) * m; }, virtual: true, routeScale: spec.routeScale != null ? Number(spec.routeScale) : 1 };
  }
  if (spec && typeof spec === 'object' && Number(spec.timeScale) > 0 && Number(spec.timeScale) !== 1) {
    const t0 = Date.now();
    const k = Number(spec.timeScale);
    return { now: () => t0 + (Date.now() - t0) * k, charge: () => {}, virtual: false };
  }
  return { now: Date.now, charge: () => {}, virtual: false };
}
// Wave 36: human-readable names of the truncation tags (stats.truncatedStages). OPTIONAL_TRUNCATION_STAGES are cuts of an
// optional / comparison search (the main Stage 1-4 search and its final re-check are complete): a mild note, not a warning.
// stage3_race (the 'both' extra race) is NOT in the set: cutting it cost up to 9pp boss S under load (Wave 36 real-load check).
// template_baseline is NOT in the set either: the baseline seeds the Stage 1 macro list, has a guaranteed Stage 2B elite slot,
// is always in the Stage 4 pool, is the LBAS Stage 0L base and the vsBaseline reference -> a cut can change the #1 plan.
const TRUNCATION_STAGE_ZH = {
  stage1_route: '第 1 阶段路线普查',
  stage1_sim: '第 1 阶段短模拟',
  stage1_race: '第 1 阶段裁剪前加样', // (Wave 84: raceCut -- the larger sample of the contenders before a cut)
  stage2a_race: '第 2 阶段初筛裁剪前加样',
  stage2b_race: '第 2 阶段复筛裁剪前加样',
  template_baseline: '模板基线',
  stage2a: '第 2 阶段初筛',
  stage2b: '第 2 阶段复筛',
  stage2fa: '第 2 阶段整队装备分配起点', // (Wave 57 B)
  stage3: '第 3 阶段局部搜索',
  stage3_race: '第 3 阶段附加赛跑',
  stage4: '第 4 阶段最终复验',
  stage4_polish: '收尾精修', // (Wave 70)
  stage1_night_guns: '第 1 阶段夜战 CI 配装评估', // (Wave 102, geminireview3 §86-1: the Stage 1 night cut-in measurement, NG_S1)
  stage1_touch_units: '第 1 阶段特攻单元评估', // (§92 A2, geminireview3 §92-2: the Stage 1 touch-unit measurement, TU_S1)
  stage2_elite_band: '第 2 阶段临界起点复测', // (Wave 117b: ELITE_BAND)
  union_branch: '并集附加搜索', // (Wave 75)
  union_polish: '终局打磨', // (Wave 84: a polish pass not started for lack of time -- the plan is the one before that pass)
  sparkle_compare: '刷闪对照',
  pareto: '省资源备选 (--pareto)',
  support_compare: '有无支援对比', // (Wave 104: --support auto's final comparison of the #1 fleet)
  multi_start_pick: '多起点最终比较', // (geminireview3 §101-5: the starts' #1 plans on one common sample)
};
// (Wave 70: the polish only adds a look at the finished ranking; without it the run is the Wave 69 result)
// (Wave 84: a cut made on the base sample is the pre-84 cut)
// (Wave 102: without the night cut-in measurement the run is the search without its extra starts -- the Wave 98 search)
const OPTIONAL_TRUNCATION_STAGES = new Set(['sparkle_compare', 'pareto', 'stage4_polish', 'union_branch', 'union_polish', 'stage1_race', 'stage2a_race', 'stage2b_race', 'stage1_night_guns', 'stage1_touch_units', 'stage2_elite_band', 'multi_start_pick', 'support_compare']);
const TPL_TIER_ZH = { full: '完整', mid: '中等', light: '轻量' };
// Wave 36: text of a template-baseline cut (stats.templateBaselineCut = { configured, used }; used null = skipped)
function templateBaselineCutText(cut) {
  if (!cut) return null;
  const cfg = `${TPL_TIER_ZH[cut.configured] || cut.configured}档`;
  const what = cut.used ? `由${cfg}降为${TPL_TIER_ZH[cut.used] || cut.used}档` : `被跳过（配置为${cfg}）`;
  return `模板基线因时间预算${what}：第 1 / 2 阶段的搜索起点、第 4 阶段候选与 vsBaseline 对比都可能因此不同，#1 方案也可能改变（命令行可用 --max-wall 0 取消墙钟上限，或在机器空闲时重试）。`;
}
// Wave 102 (geminireview3 §86, review): the Stage 1 cuts that leave the candidate pool incomplete -- the route census and the
// short simulation, not the optional Stage 1 steps (the larger sample before the cut, the night cut-in measurement), which the
// UI / CLI reported as "route census cut" as well (startsWith('stage1'))
const searchIncompleteOf = (stages) => (Array.isArray(stages) ? stages : []).some((st) => String(st).startsWith('stage1') && !OPTIONAL_TRUNCATION_STAGES.has(st));
// Wave 103: what an optional cut costs, for the mild note of the UI / CLI. It said "the TOP and the final re-check are not
// touched" for every optional cut but the Stage 4 polish -- true for the comparison searches (sparkle / pareto) only: a
// union polish pass not run leaves the plan before it, a skipped night cut-in measurement leaves no extra starts, a cut made
// without its larger sample is the base sample's (pre-84) cut, a cut union branch gives fewer challengers -- each can change
// the TOP. Returns the sentence after "可选附加步骤……未完整执行（…），".
const OPTIONAL_CUT_EFFECT = [
  ['stage4_polish', '#1 少做了最后一轮邻域复查（收尾精修）'],
  ['union_polish', '终局打磨少做了一轮（#1 是那一轮之前的方案）'],
  ['stage1_night_guns', '没有按夜战 CI 配装另选起点'],
  ['stage1_touch_units', '没有按特攻单元另选起点'],
  ['stage2_elite_band', '没有给第 2 阶段临界落选的编成另开起点'],
  ['union_branch', '少了并集附加搜索的候选'],
  ['multi_start_pick', '各起点的 #1 没有做完整的共同样本比较'],
];
function optionalCutText(stages) {
  const list = Array.isArray(stages) ? stages : [];
  const parts = OPTIONAL_CUT_EFFECT.filter(([t]) => list.includes(t)).map(([, zh]) => zh);
  if (list.some((t) => /^stage(1|2a|2b)_race$/.test(t))) parts.push('有的裁剪没做加样（按基础样本裁剪）');
  return parts.length ? `${parts.join('，')}，其余搜索与最终复验完整` : '不影响 TOP 方案与最终复验';
}
// { names: Chinese stage names, optionalOnly: every recorded cut is an optional search } (null for no truncation)
function describeTruncation(stages) {
  const list = Array.isArray(stages) ? stages : [];
  if (!list.length) return null;
  return {
    names: list.map((s) => TRUNCATION_STAGE_ZH[s] || String(s)),
    optionalOnly: list.every((s) => OPTIONAL_TRUNCATION_STAGES.has(s)),
  };
}

// geminireview3 §99: the --pareto extra Stage 3 start (comment at its use). minSPct: the least boss S (%) of a 2B plan (400 trials:
// >= 20 S runs) whose cost per boss S is compared at all.
const PARETO_ELITE = Object.freeze({ minSPct: 5 });
// geminireview3 §99: the carrier plane re-layout of the --pareto alternative (comment at its use). shape = cvShapeGen's options:
// no air power window (0 .. Infinity), equal-size fighter slots from either end, attack placement torpedo / dive first x held only /
// finalTrials / minGainPct: the last round (the finalists and the plan itself on one sample of the Pass A seed) and the least gain
// in cost per boss S that replaces the plan there (live 4-5 [965]: at 6000 trials a gun re-assignment of #1 'won' by 0.01%, and a
// real -1.2% step measured -0.2%). shape: cvShapeGen's options: no air power window (0 .. Infinity), equal-size fighter slots
// from either end, attack placement torpedo / dive first x held only /
// with free planes (freeAtk of them) x 'keep' (the polish's three modes + the free-plane ones, those also with pure attack slots), at
// most max shapes; anyPlane: the anti-sub / anti-installation planes are movable too (live 4-5: Ranger's FM-2, an anti-installation
// fighter-bomber, stayed in every layout; the review's cheaper one has a 九七式艦攻 there).
// geminireview3 §99: the surface + carrier step of the --pareto alternative (comment at its use): maxCombos = fleetAssignVariants'
// combinations per base plan, reshape = the surface variants that get their own carrier layouts.
const PARETO_SURF = Object.freeze({ maxCombos: 40, reshape: 2 });
const PARETO_CV = Object.freeze({ screenTrials: 600, keep: 8, screenSlackPp: 2, finalKeep: 3, finalTrials: 20000, minGainPct: 0.5,
  shape: Object.freeze({ apLo: 0, apHi: Infinity, max: 400, maxCombos: 400, tieLast: true, freeAtk: 10, freeFB: 3, anyPlane: true,
    modes: [[true, true, false], [false, true, false], [true, true, true], [true, false, false], [false, false, false], [true, false, true],
      [true, false, false, true], [false, false, false, true], [true, false, true, true]] }) });

// --- Main 4-Stage Global Optimizer ---
// Worker-pool wrapper (2026-11-30): Monte Carlo evaluations run in parallel batches (src/optimizer/mcPool.js) with results
// bit-identical to the sequential algorithm (same seed + same inputs -> same output); constraints.workers (0/1 = off).
// Wave 84: constraints.pre84 true = every Wave 84 change of the search off (the pre-84 search, bit for bit: the legacy pins and
// the benchmark's attribution runs); a switch given explicitly still wins.
const PRE84 = Object.freeze({ crnNodeStreams: false, stage1AirLevels: false, stageRaceCut: false, stage3AirFallback: false, stage3KitSettle: false,
  unionNeighbourhood: false, unionSecondary: false, unionPlaneSwap: false, unionCvFewSlots: false, unionIdleAny: false, unionBranch: true,
  unionNightAux: false, unionAcceptPassing: false, unionShipRedo: false, unionSecondAux: false, unionSecondIncumbent: false, fifthSlotFill: false, subLossV2: false, polishNightGuns: false,
  touchPlanV2: false, stage1TouchUnits: false, touchGear: false, stage3TouchGear: false, polishTouch: false, // (§92: A1 / A2)
  fleetAir: false, polishFleetAir: false, // (§92: B)
  antiInstallPicker: 'legacy', polishAntiInstall: false, // (§92: C)
  torpSqdLookoutFit: false, stage3ExRefillPlus: false, stage3ExTransfer: false, stage3OrderSameType: false, polishCrossSwap: false, polishOrderAll: false,
  stage3TrainingCruiser: false, ddExRadarKit: false, // (§92: D; the last two from the merged-code review)
  supportShellPool: false, supportShellCross: false, // (§93: shelling-support loadouts, supportPlanner)
  stage3NightAuxMulti: false, stage3LookoutSlots: false, // (§94)
  touchGearTake: false, touchRefitTake: false, xferTouch: false, touchKongouByShip: false, // (§95: the scarce touch radar, the Kongou flagships)
  polishPlateauJoint: false, polishCoupledXfer: false, polishCrossover: false, unionSecondBudget: false, unionLineageDuel: false,
  polishPassExtend: false, plateauThirdLook: false, tieKeepStrict: false, // (Wave 111b / 111c)
  passANearTie: false, polishCutBand: false, polishAntiInstallShell: false, // (Wave 114 / 114b)
  polishSwapKit: false, // (Wave 115)
  ddSpecialCIFirst: false, ddModeDAFit: false, ddLuckStage1: false, ddLuckProfiles: false, ddLuckFleetAssign: false, // (Wave 117, §98)
  stage2EliteBand: false, unionSecondFair: false, // (Wave 117b / 117c)
  polishCrossBucket: false, polishKitExchange: false, polishSurplusFill: false, polishAiConcentrate: false, passAJump: false, // (Wave 116)
  polishRoleRedo: false, polishCvShape: false, polishPassExtendSec: false, // (Block 9 B)
  exLookoutDup: false, flagSweepLeader: false, // (geminireview3 §96-1 / §96-2)
  unionLbas: false, // (geminireview3 §100)
  ddFillKeepDA: false, // (geminireview3 §101-1)
  speedKeepGear: false, nightCvFirst: false, // (geminireview3 §102)
  paretoElite: false, paretoCvAir: false, paretoSurface: false, // (geminireview3 §99)
  polishScale: 1, multiStart: 1 }); // (Block 9 B: the union polish samples x1, one start)
// Block 9 B (seed sensitivity, user decision 2026-12-21): multi-start. On the kernel the remaining spread between seeds is not
// sample noise any more (polish samples x8 left it as it was at x4) but different end points: big 3-5 seed 47 vs 49 share the roster
// and differ in 11 coupled steps (a role change of the aviation battleship, the AP shell, the default formation) that are each
// <= +0.13pp alone and +2.9pp together; live 7-5-2 seed 48 / fixture 7-5-1 end on other rosters (7-5-2: 8.3% against 12~14%).
// So n complete searches (multiStartCount: the machine's CPUs, below) run at once -- this process and n - 1 child processes (multiStartWorker.js), seeds seed,
// seed ^ salt, seed ^ 2 salt ... -- and the #1 plans of all of them are measured on one common sample (trials, evalSalt), the run
// with the best objective score (objectiveScalar) is returned (stats.multiStart: seeds, scores, the pick). The search is
// main-thread bound (the kernel is ~3% of it), so the starts cost CPU, not much wall time. One start: pre84, constraints.multiStart
// 1, runs that fix the moves per elite (maxMovesPerElite, as for the union search), test / trace hooks.
// n by the machine (each start takes its main thread + its worker pool): >= 16 logical CPUs 3 starts, >= 8 two, else one. Measured
// (8 seeds x 5 maps, the #1 plans on one 50k sample): two starts lifted every map's worst seed (live 7-5-2 8.3 -> 13.0% boss S,
// big 3-5 35.4 -> 36.6) and mean (+0.1 ~ +2.5pp); three added 0 ~ +0.3pp; big 4-5 solo 79-85 s single, 99 s two, 101 s three.
// pickReserveMs / pickReserveFrac (geminireview3 §101-5): a run with an explicit time limit (the server's deadline, --max-wall /
// maxWallMs) stops its starts this much earlier (the smaller of the two), so the common sample still fits (0.6 s for three plans on
// the reference machine); it takes fewer trials when the time left holds only those (pickSetupMs = its fixed cost), none under
// pickMinTrials -- the starts' own final measurements decide then.
// The wall cap a caller gives, ms: the CLI's --max-wall opt-in (_cliWallCapMs; Infinity = none), else maxWallMs within 2 ~ 115 s; null = neither
const WALL_CAP_MIN_MS = 2000;
function givenWallCapMs(c) {
  const cli = c._cliWallCapMs != null ? Number(c._cliWallCapMs) : null;
  if (cli != null && (cli === Infinity || Number.isFinite(cli))) return Math.max(WALL_CAP_MIN_MS, cli);
  return c.maxWallMs != null ? Math.min(115000, Math.max(WALL_CAP_MIN_MS, Number(c.maxWallMs))) : null;
}
const MULTI_START = Object.freeze({ cpusFor3: 16, cpusFor2: 8, salt: 0x6d756c31, trials: 50000, evalSalt: 0x7069636b, pickReserveMs: 2500, pickReserveFrac: 0.25, pickSetupMs: 400, pickMinTrials: 5000, minSearchMs: 2500 });
const MULTI_START_HOOKS = ['_trace', '_clock', '_evalCands', '_polishGenProbe', '_swapKitProbe', '_unionBranch', '_exportOnly'];
function multiStartCount(c) {
  if (c.multiStart != null) return Math.max(1, Math.min(4, Math.floor(Number(c.multiStart)) || 1));
  if (c.maxMovesPerElite != null) return 1;
  if (MULTI_START_HOOKS.some((k) => c[k] != null)) return 1;
  // KC_MULTI_START = 1 ~ 4: this machine's default instead of the CPU rule (every start is a process of its own, ~1.2 GB; the test runner sets 1)
  const env = Number(process.env.KC_MULTI_START);
  if (Number.isInteger(env) && env >= 1 && env <= 4) return env;
  const cpus = require('os').cpus().length;
  return cpus >= MULTI_START.cpusFor3 ? 3 : cpus >= MULTI_START.cpusFor2 ? 2 : 1;
}
// The extra starts in child processes (multiStartWorker.js; inputs / results through v8-serialised temp files); this process runs
// start 0. Returns null when the children cannot be started (an unserialisable port / constraints): the caller then runs the
// single search as before.
// Which start's #1 to take (geminireview3 §101-5). rows = [{ i, scalar, rates }] in start order, all of one kind (the common sample, or --
// when it did not fit the time limit -- each start's own final measurement). As Stage 4 ranks its plans: the objective, and for bossS
// boss A when no plan reaches ZERO_S_RANK_PCT boss S (a map the port cannot win); ties by boss A, then boss reach, then the first start.
function pickStart(rows, objective, constraints = {}) {
  const zeroS = objective === 'bossS' && constraints.stage4ZeroSRank !== false && rows.every((r) => r.rates.bossS < ZERO_S_RANK_PCT);
  const keys = (r) => [zeroS ? r.rates.bossA : r.scalar, r.rates.bossA, r.rates.bossReach];
  let best = rows[0];
  for (const r of rows.slice(1)) {
    const a = keys(r), b = keys(best);
    const k = a.findIndex((v, q) => v !== b[q]);
    if (k >= 0 && a[k] > b[k]) best = r;
  }
  return best.i;
}
function runMultiStart(mapId, port, constraints, n) {
  const os = require('os'), pathM = require('path'), v8 = require('v8'), { spawn } = require('child_process');
  const seed0 = (constraints.seed != null ? Number(constraints.seed) : 20261128) >>> 0;
  const seeds = Array.from({ length: n }, (_, i) => (i === 0 ? seed0 : (seed0 ^ Math.imul(i, MULTI_START.salt)) >>> 0));
  // hooks that only make sense in this process (benchmark probes, logs) stay here: the children get plain constraints
  const plain = {};
  for (const [k, v] of Object.entries(constraints)) if (k !== '_rdProbe' && k !== '_t2Log' && k !== '_mcPool' && typeof v !== 'function') plain[k] = v;
  // (geminireview3 §101-5) limitMs = the time the caller gives the whole run (wall cap / deadline; Infinity = none): every start ends its
  // search _wallReserveMs earlier by its own clock, which leaves time for the final common sample -- but no start gets less than
  // minSearchMs (with a total under ~2.1 s the Stage 1 deadlines lie before the start: cut on any machine, Wave 50)
  const tRun0 = Date.now(), clock = makeRunClock(constraints._clock), wallCap = givenWallCapMs(constraints);
  const limitMs = Math.min(wallCap != null ? wallCap : Infinity, constraints.deadlineMs != null ? Number(constraints.deadlineMs) - tRun0 : Infinity);
  const limit = Number.isFinite(limitMs)
    ? { _wallReserveMs: Math.max(0, Math.min(MULTI_START.pickReserveMs, limitMs * MULTI_START.pickReserveFrac, limitMs - MULTI_START.minSearchMs)) } : {};
  let dir = null;
  const kids = [];
  try {
    dir = fs.mkdtempSync(pathM.join(os.tmpdir(), 'kc-multistart-'));
    for (let i = 1; i < n; i++) {
      const inF = pathM.join(dir, `in${i}.bin`), outF = pathM.join(dir, `out${i}.bin`);
      fs.writeFileSync(inF, v8.serialize({ mapId, port, constraints: { ...plain, ...limit, seed: seeds[i], multiStart: 1, _exportCands: true } }));
      const child = spawn(process.execPath, [pathM.join(__dirname, 'multiStartWorker.js'), inF, outF], { stdio: 'ignore', windowsHide: true, env: process.env });
      child.on('error', () => {});
      kids.push({ child, outF, res: null, done: false });
    }
  } catch (_) {
    for (const k of kids) { try { k.child.kill(); } catch (__) { /* ignore */ } }
    if (dir) { try { fs.rmSync(dir, { recursive: true, force: true }); } catch (__) { /* ignore */ } }
    return null;
  }
  // start 0 in this process (with its own worker pool, as a single search)
  const t0 = Date.now();
  let res0;
  try {
    res0 = optimizeGlobalForMap(mapId, port, { ...constraints, ...limit, seed: seeds[0], multiStart: 1, _exportCands: true });
  } catch (e) {
    for (const k of kids) { try { k.child.kill(); } catch (__) { /* ignore */ } }
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (__) { /* ignore */ }
    throw e;
  }
  // wait for the others (this process is blocked: a child is seen by its result file, or as dead by its pid). Each search has its
  // own deadline; after max(10 min, 4 x this process's search) a child still running is killed and its start dropped.
  const giveUpAt = Date.now() + Math.max(600000, 4 * (Date.now() - t0));
  const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e && e.code === 'EPERM'; } };
  const sleepCell = new Int32Array(new SharedArrayBuffer(4));
  for (;;) {
    for (const k of kids) {
      if (k.done) continue;
      if (fs.existsSync(k.outF)) {
        k.done = true;
        try { k.res = v8.deserialize(fs.readFileSync(k.outF)); } catch (e) { k.res = { ok: false, error: `multi-start result unreadable: ${e.message}` }; }
      } else if (!alive(k.child.pid)) {
        Atomics.wait(sleepCell, 0, 0, 300); // (the rename may land just after the exit)
        if (fs.existsSync(k.outF)) continue;
        k.done = true; k.res = { ok: false, error: 'multi-start child exited without a result' };
      }
    }
    if (kids.every((k) => k.done)) break;
    if (Date.now() > giveUpAt) {
      for (const k of kids) if (!k.done) { k.done = true; k.res = { ok: false, error: 'multi-start child gave no result in time' }; try { k.child.kill(); } catch (_) { /* ignore */ } }
      break;
    }
    Atomics.wait(sleepCell, 0, 0, 200);
  }
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) { /* ignore */ }
  const runs = [{ seed: seeds[0], res: res0 }, ...kids.map((k, i) => ({ seed: seeds[i + 1], res: k.res && k.res.ok ? k.res.res : null, error: k.res && !k.res.ok ? (k.res.message || k.res.error) : null }))];
  // the #1 plans on one common sample, scored by the run's objective
  const ok = runs.map((r, i) => (r.res && r.res.top && r.res.top.length && r.res._export && r.res._export.top && r.res._export.top[0] ? i : -1)).filter((i) => i >= 0);
  let pick = 0, scores = runs.map(() => null), sampleTrials = MULTI_START.trials;
  if (ok.length > 1) {
    const objective = constraints.objective || 'bossS';
    // (§101-5: as many trials as fit before the run's time limit, by this process's own time per simulated sortie; before, a
    // deadline that had just passed made the evaluation throw and the finished searches were lost)
    // (by the run's clock: a frozen test clock leaves the sample whole, a virtual one counts start 0's own time)
    if (Number.isFinite(limitMs) && !clock.frozen) {
      const spentMs = clock.virtual ? (res0._export.runMs || 0) : Date.now() - tRun0;
      const fit = (limitMs - spentMs - MULTI_START.pickSetupMs) / (1.1 * Math.max(1e-4, res0._export.simMsPerSortie || 0) * ok.length);
      sampleTrials = fit >= MULTI_START.pickMinTrials ? Math.min(MULTI_START.trials, Math.floor(fit)) : 0;
    }
    const ev = !sampleTrials ? null : optimizeGlobalForMap(mapId, port, { ...plain, multiStart: 1,
      _evalCands: { cands: ok.map((i) => runs[i].res._export.top[0]), trials: sampleTrials, seed: (seed0 ^ MULTI_START.evalSalt) >>> 0, poolSig: runs[ok[0]].res._export.poolSig, mainRecord: true } });
    const rows = ok.map((i, j) => (ev ? { i, scalar: ev.results[j].scalar, rates: ev.results[j].rates }
      : { i, scalar: objectiveScalar(runs[i].res.top[0].result, objective, constraints), rates: runs[i].res.top[0].result.rates }));
    for (const r of rows) scores[r.i] = r.scalar;
    pick = pickStart(rows, objective, constraints);
  }
  const out = runs[pick].res || res0;
  if (!constraints._exportCands) delete out._export;
  out.stats = out.stats || {};
  out.stats.multiStart = { n, seeds, scores: scores.map((x) => (x == null ? null : Number(x.toFixed(3)))), picked: pick,
    ...(runs.some((r) => r.error) ? { errors: runs.map((r) => r.error || null) } : {}), sampleTrials };
  if (sampleTrials < MULTI_START.trials) { // (a cut that can change #1: recorded as every other one)
    out.truncatedByWallClock = true;
    out.stats.truncatedByWallClock = true;
    out.stats.truncatedStages = [...(out.stats.truncatedStages || []), 'multi_start_pick'];
  }
  return out;
}
function optimizeGlobalForMap(mapId, port, constraints0 = {}) {
  const constraints = constraints0.pre84 === true ? { ...PRE84, ...constraints0 } : constraints0;
  if (constraints._mcPool !== undefined) return optimizeGlobalForMapImpl(mapId, port, constraints);
  validateOptimizerConstraints(mapId, port, constraints, 'global');
  const nStart = multiStartCount(constraints);
  if (nStart > 1) {
    const r = runMultiStart(mapId, port, constraints, nStart);
    if (r) return r;
  }
  // the kernel before the workers: loading it initialises the GPU drivers, which must happen before the workers' heaps fill the low
  // address space (kernelSim.load)
  try { KS.load(); } catch (_) { /* no kernel: the first compile reports it */ }
  const pool = createMcPool(constraints.workers != null && constraints.workers !== '' ? Number(constraints.workers) : defaultWorkerCount());
  try {
    return optimizeGlobalForMapImpl(mapId, port, { ...constraints, _mcPool: pool });
  } finally {
    if (pool) pool.close();
  }
}

// Wave 72: a default global run (no explicit wall cap) searches to convergence -- its amount of search is set by counts only
// (skeleton cap, short-sim / 2A / 2B / Stage 4 trials, elites, the converging greedy (a pass without improvement ends it, at most
// STAGE3_CONVERGE.safetyMoves per elite), the race / polish sortie budgets) -- and the wall clock is only a safety cap: a slower
// machine or a costlier engine waits longer instead of searching less, and a run that stays inside the cap gives the same
// result on any machine. The cap is SAFETY_REF_MS of real time on the reference machine (x max(1, budget / 6.5); the slowest
// live map converged in 163 s, mean 55 s), divided by the machine's speed factor k (Wave 71b, src/optimizer/speedScale.js:
// the same safety in units of the reference machine's work), never above SAFETY_MAX_MS (x the same budget factor). Before
// Wave 72 the default cap was min(115 s, max(50 s, 7.5 x budget)), which cut Stage 3 on 24 of the 42 live maps.
// resolveRunSpeed: null = no measurement (an explicit wall cap -- --max-wall / maxWallMs, a real-time limit --, a test clock
// (_clock / KC_RUN_CLOCK), constraints.speedScale === false); a number forces k (tests).
const SAFETY_REF_MS = 600000;
const SAFETY_MAX_MS = 1800000;
function resolveRunSpeed(constraints) {
  if (constraints.speedScale === false || constraints.maxWallMs != null || constraints._cliWallCapMs != null) return null;
  const forcedK = typeof constraints.speedScale === 'number' && constraints.speedScale > 0 ? Math.min(1, Number(constraints.speedScale)) : null;
  if (forcedK != null) return { k: forcedK, ratio: forcedK, forced: true };
  if (constraints._clock !== undefined || process.env.KC_RUN_CLOCK) return null;
  const m = SS.measureThroughput(constraints._mcPool || null);
  const f = SS.speedFactor(m.opsPerMs);
  return { k: f.k, ratio: Number(f.ratio.toFixed(3)), opsPerMs: Number(m.opsPerMs.toFixed(1)), refOpsPerMs: SS.REF_OPS_PER_MS, workers: m.workers, calibMs: m.calibMs };
}

function optimizeGlobalForMapImpl(mapId, port, constraints = {}) {
  const runSpeed = resolveRunSpeed(constraints); // (Wave 72: only widens the default safety cap of a slower machine)
  const speedK = runSpeed && runSpeed.k < 1 ? runSpeed.k : 1;
  const clock = makeRunClock(constraints._clock); // Wave 36 (Date.now unless the test-only hook is set)
  const nowMs = clock.now;
  const tStart = nowMs();
  // Lightweight entry validation for direct API callers (throws statusCode 400 / 422 with a Chinese reason)
  validateOptimizerConstraints(mapId, port, constraints, 'global');
  // Wave 28 (Phase C): equipment rules. A ban filters the warehouse and the ships' own slots once (derived port, also handed to
  // the template baseline); without rules equipRules is null and `port` is the caller's object.
  const equipRules = ER.rulesFromConstraints(constraints);
  const portIn = port; // (unfiltered: the fixed roster's real current loadout, P3-b)
  port = ER.applyEquipRulesToPort(port, equipRules);
  if (equipRules && equipRules.ban && Array.isArray(constraints.fixedShips) && constraints.fixedShips.length) {
    constraints = { ...constraints, fixedShips: constraints.fixedShips.map((s) => ER.stripBannedFromShip(s, equipRules)) };
  }
  const reqRules = equipRules && equipRules.require ? equipRules.require : null;
  const equipRuleStats = reqRules ? { pruned: 0, stage1Dropped: 0, macroDropped: 0, gateRejected: 0, violationsDropped: 0, templateBaselineDropped: false } : null;
  const mapDef = MAPS[mapId];
  const hqLevel = constraints.hqLevel != null ? Number(constraints.hqLevel) : (port.admiral.level || 65);
  // Wave 33d: kills left (gaugeLeft) -> every runMonteCarlo call (mcOptions, worker jobs), evalKey, auto-equip profiles, LBAS context
  // and the template baseline; glOpt / glKeySfx empty when unset (keys / options / results unchanged)
  const { gaugePhase, gaugeLeft } = gaugeOfConstraints(mapDef, constraints);
  const glOpt = gaugeLeft != null ? { gaugeLeft } : {};
  const glKeySfx = gaugeLeft != null ? `|gl:${gaugeLeft}` : '';
  // Wave 61: transport gauges -- tpLeft (TP left: engine option + evalKey suffix only when set, so every other run keeps its keys)
  const tpLeft = tpLeftOfConstraints(mapDef, constraints);
  const tpOpt = tpLeft != null ? { tpLeft } : {};
  const tpKeySfx = tpLeft != null ? `|tp:${tpLeft}` : '';
  const objective = constraints.objective || 'bossS'; // bossS | bossA | bossFlagKill | costPerS | nodeS | kills | costPerNodeS | costPerKill | tp
  const tpObj = OBJ.isTpObjective(objective); // Wave 61: transport gauge objective (fewest expected sorties to clear the TP left)
  // Wave 28 (Phase C): count objectives carry engine metric targets (undefined for every other objective)
  const metricTargets = OBJ.metricTargetsFor(mapDef, constraints);
  const isCount = OBJ.isCountObjective(objective); // nodeS / kills (pure counts)
  // Wave 31 (C2b): isCountT = the objective's metric is a target count (nodeS / kills / costPerNodeS / costPerKill: target
  // routing, sub profiles, z-only tests); rs = ratio spec of costPerS / costPerNodeS / costPerKill (null otherwise)
  const isCountT = OBJ.isCountTarget(objective);
  const rs = OBJ.ratioSpecOf(objective, constraints);
  const tieStrict = constraints.tieKeepStrict !== false; // (Wave 111c: tieKeepsPrimary)
  const isCostCount = !!(rs && rs.count);
  // Wave 61b: count-like report fields (kind costCount / count, per-sortie deltas): the target-count objectives and every cost-count
  // ratio, which adds the transport clear cost (costPerTpClear: count = gauge clears per sortie); = isCountT for every other objective
  const isCountLike = isCountT || isCostCount;
  // Wave 54: secondary sort key of the stage lists (exact score ties): boss A, or boss S under the bossA objective (A was a no-op)
  const secRate = objective === 'bossA' ? (r) => r.rates.bossS : (r) => r.rates.bossA;
  // Wave 28 (C2a): extra en-route night-battle nodes (null = original behaviour; key suffix only when used)
  const nightNodes = Array.isArray(constraints.nightNodes) && constraints.nightNodes.length ? constraints.nightNodes.slice().sort() : null;
  const mtSuffix = (metricTargets ? `|mt:${OBJ.metricTargetsSig(metricTargets)}` : '') + (nightNodes ? `|nn:${nightNodes.join(',')}` : '');
  const bossNodeId = OBJ.bossNodeOf(mapDef);
  const targetExcludesBoss = isCountT && (OBJ.countBaseOf(objective) === 'nodeS'
    ? !metricTargets.nodes.some((t) => t.node === '*' || t.node === bossNodeId)
    : metricTargets.scope === 'route');
  const seed =(constraints.seed != null ? Number(constraints.seed) : 20261128) >>> 0;
  const finalTrials = Math.min(6000, Math.max(100, Number(constraints.finalTrials || 3000)));
  const budgetMs = Math.max(1500, Number(constraints.budgetMs || 6500));
  // Benchmark only (never set by the CLI / HTTP layers): constraints._wide widens the fixed funnel widths of Stages 1 / 2 / 4
  // for an exhaustive reference run (scripts outside the repo compare it with the default search). Absent = every width below
  // is its default (results unchanged). Keys: shortSimAll (every routed skeleton gets the Stage 1 short sim, highest reach
  // first, stopping once reach < best short-sim rate - boundMarginPp on rate objectives), shortSimTrials, stage1Keep,
  // stage1PerPath, stage1Ties, s2aTrials, s2aKeep, s2aPrimary, s2aTies, s2bTrials, elites, elitesPrimary, s2bTies, s4PoolCap.
  const WIDE = constraints._wide && typeof constraints._wide === 'object' ? constraints._wide : null;
  const wv = (k, d) => (WIDE && WIDE[k] != null ? Number(WIDE[k]) : d);
  const wideStats = WIDE ? { shortSimCandidates: 0, shortSimRun: 0, boundStopAt: null } : null;
  const allowVanguard = !!constraints.allowVanguard;
  const allowDamcon = !!constraints.allowDamcon;
  // Default to standard sortie morale (49) so recommendations are fair across ships rather than biased toward momentarily sparkled/fatigued ships in the live snapshot.
  // Pass useSnapshotCond: true or condOverride: 'snapshot' to evaluate with snapshot conds.
  const condOverride = (constraints.useSnapshotCond || constraints.condOverride === 'snapshot')
    ? null
    : (constraints.condOverride != null ? Number(constraints.condOverride) : 49);
  const strongMaelstromProb = constraints.strongMaelstromProb != null ? constraints.strongMaelstromProb : undefined;
  const assumeHqSub = !!constraints.assumeHqSub;
  const useEmpirical = constraints.useEmpirical !== false;
  // Wave 20: one empirical comp table (live / seed / compAsOf) for the whole search, also handed to the template baseline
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
  // Wave 27 (Phase B): resource weights (manual / auto from the snapshot stock) and the bucket threshold rule.
  // Wave 37: default = time bucket rule (extra.bucketMinutes, keySuffix '|cm:..|br:time/T/r/..' -> evalKey never shared with
  // legacy runs or another T / r); bucketRule 'legacy' keeps the pre-Wave-37 extra (+ bucketRule) / keySuffix ('' by default).
  const costOpts = CM.resolveCostOptions(constraints, port);
  // Wave 39 (geminireview §28 RC3): cost objectives under the time bucket rule -> Op 7 also tries up to 2 "cheap repair"
  // representatives (the bucket order is shipScore, which favours high levels: 0-bucket low-level ships such as 雪風改 Lv25 /
  // Jervis Lv10 in a 31-ship DD bucket were never reached by the 2 same-bucket alternatives). null for every other objective
  // and for the legacy bucket rule: Op 7 unchanged.
  // (constraints._noCheapRepairAlts: tests only, the pre-Wave-39 Op 7)
  const cheapRepair = (!constraints._noCheapRepairAlts && OBJ.isRatioObjective(objective) && costOpts.rule === 'time' && costOpts.timeRule && costOpts.timeRule.thresholdMinutes > 0)
    ? makeCheapRepairPicker(costOpts.timeRule) : null;
  const compareSparkleN = CM.compareSparkleCount(constraints.compareSparkle);
  const paretoOn = constraints.pareto === true;
  const paretoGapPct = constraints.paretoGapPct != null ? Number(constraints.paretoGapPct) : 5;
  const flagshipTypes = (constraints.flagshipTypes || []).map(Number);
  const mustInclude = constraints.mustInclude || [];
  // Wave 26 (Phase A): fixed roster (--fix-fleet / --ships / fixedRosterIds), --exclude, task constraints, --lock-order.
  // Every new behaviour is gated: without these options fixedR / compiled / flagPred / exclHit are null and lockOrder false.
  const fixedR = FC.resolveFixedRoster(port, constraints);
  const legacyFixed = !!(constraints.fixedShips && constraints.fixedShips.length);
  const compiled = FC.compileTaskConstraints(constraints, port);
  const flagPred = compiled ? compiled.flagPred : null; // operator-level flagship predicate (flagshipTypes AND requireFlagShip)
  const exclHit = FC.excludeMatcher(constraints, port);
  const lockOrder = !!(fixedR && fixedR.lockOrder);
  // §92-1 / §92-3 (A1): en-route hotspot touch plans + the shooter-weighted touch arrangements (Stage 2 macros, Stage 3 Op 3,
  // the template baseline); false (pre84) = the touch plans before §92. Dormant without a touch-capable flagship.
  const touchV2 = constraints.touchPlanV2 !== false;
  // §92 A2 (geminireview3 §92-2 / §92-4): the touch-gear profiles (Stage 2 / template / TU_S1), the Stage 3 touch-gear moves
  // (default on, dormant without an active touch) and the opt-in Stage 3 touch-unit swaps (D1)
  const touchGearOn = constraints.touchGear !== false;
  const stage3TouchGearOn = constraints.stage3TouchGear !== false;
  const stage3TouchSwapOn = constraints.stage3TouchSwap === true;
  // §95 (geminireview3 §95-1 / §95-2; default on, pre84 off, dormant without a touch flagship): the Stage 3 touch-gear proposals
  // may take a teammate's touch radar (touchRefitTake; the polish refit reads it through touchCtxOf), one Kongou-class
  // arrangement per flagship (touchKongouByShip: Stage 2, Op 3, the touch-unit rosters, the re-lead)
  const touchRefitTakeOn = constraints.touchRefitTake !== false;
  const kongouByShipOn = constraints.touchKongouByShip !== false;
  // geminireview3 §99: with --pareto, one extra Stage 3 start for the cheapest boss S plan of Stage 2 (paretoElite; see
  // PARETO_ELITE) and the carrier plane re-solve of the boss-S Pareto alternative (paretoCvAir, PARETO_CV) -- default on,
  // pre84 off. (Tried and removed: installation-boss Stage 2 combination starts -- double anti-installation gear + carriers
  // clearing + one-sonar OASW kit at every air level; on live 4-5 [965] they moved the search to another #1, boss S -1.6pp on a
  // 30000-trial paired sample, and did not lift the short-route 2CV + CL + 3DD plan, whose Stage 3 finds the rockets / sonar.)
  const paretoEliteOn = constraints.paretoElite !== false;
  const paretoCvAirOn = constraints.paretoCvAir !== false;
  const paretoSurfOn = constraints.paretoSurface !== false;

  const features = analyzeMapFeatures(mapDef);
  // Wave 43: mixed sub + surface battle nodes of this run's pools (node -> pure-sub share). The engine no longer switches to
  // 単横 per drawn comp there, so the formation at these nodes is a real per-node choice (Stage 2 profiles / Stage 3 'form').
  features.mixedSubNodes = mixedSubNodes(mapDef, ENEMIES, { hqLevel, gaugePhase, assumeHqSub, gaugeLeft });
  features.nightAir = OBJ.nightAirNodesOf(mapDef, nightNodes); // (§104: aerial battles followed by a night battle; null = none)
  // Wave 35: joint main + ex-slot allocation unless constraints.keepExSlot (pre-Wave-35: port ex items locked to their ship)
  features.exJoint = !constraints.keepExSlot;
  if (constraints.stage3AirFallback === false) features.airFallback = false; // (Wave 84: single-carrier re-equip chases an unreachable AS target, pre-84)
  if (constraints.stage3AirExact === false) features.airExact = false; // (Wave 95, §79: the old sqrt(planes) x AA + 15)
  // Wave 88: constraints.fifthSlotFill false = a five-slot battleship / cruiser keeps an empty fifth slot, as before -- in every
  // auto-equip profile of the run (exProf0), the template baseline and the single-ship re-equip. Also in a run with required
  // gear (--require-equip): the repair puts a required item into an empty slot first, and with the fifth slot filled it would
  // replace a later ship's item instead.
  const fifthOff = constraints.fifthSlotFill === false || !!reqRules;
  if (fifthOff) features.fifthSlot = false;
  // Wave 106 (geminireview3 §89-3): with required gear the fifth slots are filled after the repair (fillFifthAfterRepair) instead
  // of staying empty; fifthSlotFill false (and pre84) keeps them empty
  if (reqRules && constraints.fifthSlotFill !== false) features.fifthAfterRepair = true;
  // Wave 91: the seaplane value's extra charge for a boss fleet of submarines and surface ships (EA.seaplaneValue,
  // BOSS_SUB_LOSS: aviation battleships / cruisers). The whole search keeps the value without it (features.legacySubLoss:
  // every auto-equip profile, the template baseline, every candidate's value context); the union's polish makes its
  // candidates a second time with the charge and adds the ones that differ (subViews in runPolish), on maps whose boss
  // fleets hold submarines. Two things were tried first, with the charge instead of the old value:
  //  - in Stages 1~4: the Stage 1 / 2 loadouts of the rosters with an aviation hull change and with them the search path --
  //    live 7-2-1 ended on another loadout of the same six ships (none of them an aviation hull), boss S -0.82±0.28pp;
  //  - in the polish only: live 5-5 (boss S 0.4%, where the bomber is level on S and +0.5pp on reach) lost the hull swap its
  //    polish used to confirm (the swapped-in fleet got a recon plane) and ended boss reach -1.34±0.33pp, S level.
  // Offered side by side nothing the old value proposes is lost, and each step passes the confirmation gate.
  // constraints.subLossV2 false = the old value only (pre84).
  // Wave 92: the charge is calibrated on boss S (EA.bossSubLossFor) -- with any other objective (bossA, bossFlagKill, node /
  // kill counts and reach targets, TP) every value context names the objective and the value stays the old one.
  // Wave 94: the polish's second view is made under every objective (it had none for the others in Wave 92). Which seaplane
  // is better depends on the rest of the fleet, which the value does not see -- on 7-2-1 an aviation cruiser's bomber is
  // +0.2~0.3pp boss A beside three destroyers with anti-sub gear and -0.3~-1.1pp beside two; the old value was right in two
  // of those four fleets. The second view is the value with the charge, whatever the objective: one more candidate per
  // differing loadout, judged by the simulation like every other.
  const subLossOld = constraints.subLossV2 === false;
  if (!EA.bossSubLossFor(objective)) features.subObjective = objective;
  features.legacySubLoss = true;
  features.exCtx = { allowDamcon, antiSub: !!(features.isPureASWMap || features.bossHasSubs) }; // (+ route air / subs: exCtxOfCand)
  // §92-7: constraints.torpSqdLookoutFit false (pre84) = the old ex score of 412 on every hull (EA.exSlotScore, every ex pick of the
  // run: the auto-equip profiles below, the single-ship re-equip, Stage 3's ex moves)
  const legacyTorpSqd = constraints.torpSqdLookoutFit === false;
  if (legacyTorpSqd) features.exCtx.legacyTorpSqd = true;
  // geminireview3 §96-1: constraints.exLookoutDup false (pre84) = an ex lookout scores its lookout terms even when her main slots
  // already give them (EA.exSlotScore ctx.mainItems; every ex pick of the run)
  const legacyLookoutDup = constraints.exLookoutDup === false;
  if (legacyLookoutDup) features.exCtx.legacyLookoutDup = true;
  // Wave 46b: installations lead most boss comps -> a 1-slot sub takes an amphibious tank (EA.subLoadout bossInstallMain)
  features.bossInstallMain = !!features.bossHasInstallation && bossInstallFlagShare(mapDef, hqLevel, gaugePhase, gaugeLeft) >= 0.5;
  // §92 B: constraints.fleetAir false (pre84) = no fleet air step on the non-carriers in any auto-equip profile (autoEquipFleet
  // profile.fleetAir), the single-ship re-equip, Stages 1~3 (features.fleetAir)
  const exProf00 = { ...(constraints.keepExSlot ? { keepExSlot: true } : (allowDamcon ? { allowDamcon: true } : {})), ...(constraints.fleetAir === false ? { fleetAir: false } : {}) };
  if (constraints.fleetAir === false) features.fleetAir = false;
  if (constraints.stage3FleetAir === true) features.fleetAirSpf = true; // (§92 B opt-in: seaplane fighters in the single-ship re-equip and the Stage 3 whole-fleet move)
  const exProf0 = { ...exProf00, ...(fifthOff ? { fifthSlot: false } : {}), legacySubLoss: true }; // (Wave 88 / 91: Stages 1~2 keep the linear sub-battle charge)
  const exProf0d = { ...exProf0, ...(legacyTorpSqd ? { legacyTorpSqd: true } : {}), ...(legacyLookoutDup ? { legacyLookoutDup: true } : {}) }; // (§92-7: the old ex score of 412 in every auto-equip profile; §96-1)
  // Wave 42 (Part B): constraints.noRepairFacility (API opt-out) -> no anchorage-repair facility on a flagship 明石
  features.noRepairFacility = !!constraints.noRepairFacility;
  // Wave 78 (geminireview2 §53): opt-in -- a single-ship re-equip also re-solves the kinds the outgoing loadout released (benchmark:
  // worse on average, see equipSingleShipFromPool)
  features.releasedKinds = constraints.stage3ReleasedKinds === true;
  // §95-1: constraints.touchGearTake false (pre84) = the touch-gear profiles' refit takes no teammate's touch radar (autoEquipFleet
  // profile.touchGearTake, every auto-equip profile; inert without profile.touchGear)
  // geminireview3 §101-1: constraints.ddFillKeepDA false (pre84) = a destroyer with two guns may get a torpedo as the filler of her third /
  // fourth slot (EA.keepDACtx; profile.ddFillKeepDA in every auto-equip profile, features.ddFillKeepDA in the single-ship re-equip)
  features.ddFillKeepDA = constraints.ddFillKeepDA !== false;
  const exProf0e = features.ddFillKeepDA ? exProf0d : { ...exProf0d, ddFillKeepDA: false };
  // geminireview3 §102: constraints.speedKeepGear false (pre84) = a speed upgrade writes over the last slots whatever they hold, and the
  // radar ships of the routing variant are not restored (buildCandidateFromAutoEquip; Stage 3 op 6 reads the constraint itself)
  const exProf0f = constraints.speedKeepGear === false ? { ...exProf0e, speedKeepGear: false } : exProf0e;
  // geminireview3 §102-3: constraints.nightCvFirst false (pre84) = night planes go out by their day stats, a day carrier's larger slot first
  // (profile.nightCvFirst in every auto-equip profile; features.nightCvFirst: the single-ship re-equip, the plane permutations, Stage 3's
  // night-carrier move and the polish's cross-ship transfers)
  features.nightCvFirst = constraints.nightCvFirst !== false;
  const exProf0g = features.nightCvFirst ? exProf0f : { ...exProf0f, nightCvFirst: false };
  const exProf0t0 = constraints.touchGearTake === false ? { ...exProf0g, touchGearTake: false } : exProf0g;
  // Wave 117 (§98-2): constraints.ddSpecialCIFirst false (pre84) = the 主魚電 profile after the high-luck torpedo branch, as before
  // (autoEquipFleet profile.ddSpecialFirst, every auto-equip profile)
  const exProf0t = constraints.ddSpecialCIFirst === false ? { ...exProf0t0, ddSpecialFirst: false } : exProf0t0;
  const exProf1 = features.noRepairFacility ? { ...exProf0t, noRepairFacility: true } : exProf0t;
  // Wave 52 (geminireview §35 A): reach objectives (target nodes with :到达, e.g. 7-4 O) aim the LoS top-up at the path to the
  // target nodes (routeLoSTarget goal mode) in every auto-equip profile (via lbx) and the single-ship re-equips; null otherwise
  features.losGoalNodes = OBJ.losGoalNodesOf(metricTargets);
  const exProf = features.losGoalNodes ? { ...exProf1, losGoalNodes: features.losGoalNodes } : exProf1;
  // Wave 53: reach runs (reach targets in the spec) and reach runs whose targets leave the boss out (e.g. 7-4 O). Gated here:
  // the pool order of a sub-boss map ranks hulls without own ASW by the general score, Stage 1 ranks skeletons by the battles
  // before the target (not the boss-battle count, 99 for every non-boss route), and reachNoBoss takes the boss-type features
  // (subs / installations / boss node) from the battles on the target paths
  const reachRun = !!features.losGoalNodes;
  const reachNoBoss = reachRun && targetExcludesBoss;
  // Phase D (E1): branch choices of this run (user routeChoices > defaults; validated, 400 on bad input). Nodes the user
  // fixed are never flipped; the other optimize:true nodes are searched (Stage 1 walks every combination, Stage 3 flips).
  const runRc = (mapDef.choices || constraints.routeChoices != null) ? RK.resolveRouteChoices(mapDef, constraints.routeChoices) : null;
  const userRc = runRc && constraints.routeChoices != null ? RK.explicitRouteChoices(mapDef, constraints.routeChoices) : null;
  features.runRc = runRc; // (read by rcOfCand)
  const optChoiceNodes = runRc ? features.choiceNodes.filter((k) => !(userRc && userRc[k] != null)) : [];
  const effRc = (cand) => (cand && cand.routeChoices ? { ...runRc, ...cand.routeChoices } : runRc);
  // Wave 61: objective 'tp' -- TP gear placement context (horizon H = TP left; LoS guard per candidate: a placement may not push the
  // route LoS below its target (+1.2, as the auto-equip top-up), or lower it further when already below; ASW gear kept on anti-sub
  // runs; anti-PT boats preferred on PT routes; drums / landing craft the router counts are never removed). null otherwise.
  const tpCtx = tpObj ? {
    H: tpLeft != null ? tpLeft : mapDef.gauge.tp,
    hqLevel,
    losCn: mapDef.losCn,
    exJoint: !!features.exJoint,
    ptRoute: mapHasPtNodes(mapDef),
    antiSub: !!(features.isPureASWMap || features.bossHasSubs),
    antiInstall: !!features.bossHasInstallation,
    keepKinds: new Set([...(features.checksDrums ? [ETYPE.DRUM] : []), ...(features.checksDaihatsu ? [ETYPE.LANDING_CRAFT, ETYPE.AMP_TANK] : [])]),
  } : null;
  const tpCtxFor = (cand) => {
    const ships = cand.slots.map((sl) => sl.ship);
    const rc = effRc(cand) || undefined;
    if (!fleetNeedsLoSCheck(ships, mapDef, hqLevel, rc)) return { ...tpCtx, losNeed: null };
    return { ...tpCtx, losNeed: Math.min(candLoS(cand, pool, hqLevel, mapDef.losCn), routeLoSTarget(ships, mapDef, hqLevel, rc) + 1.2) };
  };
  // TP profile fields of a roster (auto-equip profile.tpTarget): Stage 1 start rung / Stage 2 ladder
  const tpT0P = (ships) => ({ T0: TR.shipTypeTp(ships), P: fleetTpPotential(ships, pool) });
  // P1-6 & Audit #5 P1-5: Exclude expedition & repair-dock ships by default; explicit mustInclude overrides with warning
  // (preferring idle non-expedition/non-dock copies first when duplicates exist).
  // When excludeExpedition=false (--include-exp / recall mode), use port.allWarehouse so recalled ships keep access to their gear.
  // Wave 26: expedition ships of a fixed roster (and mustInclude expedition ships) keep their own gear (buildActiveWarehouse;
  // identical array in the template optimizer, whose baseline is rebuilt through pool indices). Empty keep-set = port.warehouse.
  const excludeExpedition = constraints.excludeExpedition !== false;
  const excludeDock = constraints.excludeDock !== false;
  // Phase L (design §5.1 / §5.5): land-based air squadrons (null = off) and the map's sortie restrictions (null without
  // mapDef.fleetLimits). Both null -> every LBAS / fleet-limit path below is skipped (results unchanged).
  const lbasRun = LP.resolveLbasRun(constraints, port, mapDef);
  // Wave 104: support fleets (null = off: no support code path runs). Fixed fleets leave the main pool and take their gear along.
  const supportRun = SPP.resolveSupportRun(constraints, port, mapDef);
  const supFixedPred = SPP.fixedShipPred(supportRun);
  const fleetLimitPred = FC.mapFleetLimitPred(mapDef);
  let fleetLimitRejected = 0;
  // release (also with mode 'off', review P3): ships may use the held planes (minus --ban-equip items, review P2-1)
  const lbasRelease = lbasRun ? lbasRun.release : LP.offRelease(constraints);
  const keepRosterIds = fixedR ? new Set(fixedR.rosterIds) : FC.mustIncludeKeepIds(port, constraints);
  const activeWarehouse = SPP.removeFixedGear(FC.buildActiveWarehouse(port, {
    excludeExpedition,
    keepRosterIds,
    ...(lbasRelease ? { includeLbasHeld: true, heldFilter: equipRules && equipRules.ban ? (e) => !ER.isBannedItem(equipRules, e) : null } : {}),
  }), supportRun, { excludeExpedition, keepRosterIds }); // (Wave 104: minus the fixed support fleets' gear; identity without them. Wave 106 §89-4: + a kept expedition copy's)
  const pool = activeWarehouse.map((e, idx) => ({ ...e, _poolId: idx }));
  EA.indexSearchPool(pool);
  // §92 C (geminireview3 §92-6): the run's anti-installation picker (AI.pickerMode: constraints.antiInstallPicker 'engine' | 'legacy',
  // default 'auto' = the engine picker when the pool holds an anti-installation item beyond the four basic kinds -- none of the
  // benchmark ports does; pre84 'legacy') and the map's installation targets of the engine picks (features.aiTargets, engine
  // mode only; a reachNoBoss run narrows them to the target paths below). Read by the single-ship re-equip, the Stage 2 profile
  // list, the Stage 3 moves and the pool score; the auto-equip profiles decide the same from the pool (a forced mode that differs
  // from that is put into every profile by lbx).
  features.aiPicker = AI.pickerMode(pool, constraints);
  features.aiTargets = features.aiPicker === 'engine' ? AI.installTargets(mapDef, { hqLevel, gaugePhase, gaugeLeft }) : null;
  const aiProfKey = features.aiPicker !== AI.pickerMode(pool, null) ? features.aiPicker : null;
  // §92 B: a ship of the run able to carry a day fighter of the pool outside the carriers (EA.fleetAirHull: 伊勢改二 / 日向改二 / a
  // fighter-capable LHA -- none on the benchmark ports); every fleet-air path of Stages 1~3 is gated on it (constraints.fleetAir
  // false: none)
  const fahMemo = new Map();
  const faMemo = {}; // (fleetAirVariants' run memo in Stage 3)
  const fahOf = (s) => {
    if (features.fleetAir === false || !s) return false;
    let v = fahMemo.get(s.rosterId);
    if (v === undefined) { v = EA.fleetAirHull(s, pool); fahMemo.set(s.rosterId, v); }
    return v;
  };
  // Phase L: LBAS pool = ship pool (same indices, addendum A7) + held planes (+ manual virtual planes), fixed squadrons
  const lbasCtx = lbasRun ? LP.createLbasContext(lbasRun, port, mapDef, pool, { hqLevel, gaugePhase, ...glOpt, assumeHqSub, rules: equipRules }) : null;
  // Wave 104: automatic support fleets come from the ships / pool items a candidate leaves free (same expedition / dock / healthy /
  // --exclude filters as the main pool). supportPlanOf(cand) is a pure function of the candidate (cached in the context); a
  // candidate may carry supportMode / supportTier (the final none / en-route / boss / both comparison) or a supportPlan (exports).
  const supportCtx = supportRun ? SPP.createSupportContext(supportRun, port, pool, { excludeExpedition, excludeDock, onlyHealthy: !!constraints.onlyHealthy, exclHit,
    targets: SPP.supportTargets(mapDef, ENEMIES), // (Wave 105 §88-4: the map's enemies value the shelling loadouts)
    shellPool: constraints.supportShellPool !== false, shellCross: constraints.supportShellCross !== false }) : null; // (§93)
  const supportPlanOf = (cand) => (supportCtx
    ? (cand.supportPlan || SPP.supportFor(supportCtx, cand.slots.map((sl) => sl.ship), getUsedPoolIds(cand), { mode: cand.supportMode || 'both', tier: cand.supportTier || 'full', order: cand.supportOrder || 'node',
      formation: cand.defaultFormation || 1, nodeFormations: cand.nodeFormations || null })) // (Wave 105: loadouts by the candidate's formations)
    : null);
  let defaultLbas = null; // Stage 0L result, carried by every Stage 1 / 2 candidate
  // addendum A8: node -> enemy FP after / before LBAS (air target), measured once on the Stage-0L default; it is NOT recomputed
  // when a Stage 3 move retargets / swaps a squadron (ships keep their gear; a known approximation, review P3)
  let lbasFpScale = null;
  let lbasStage0 = null;
  // Wave 106 (geminireview3 §89-3): the fifth-slot fill after the --require-equip repair of a built candidate (null without required gear)
  const fifthAfterFn = features.fifthAfterRepair ? (c) => fillFifthAfterRepair(c, pool, mapDef, hqLevel, features, gaugePhase, gaugeLeft) : null;
  // profile for buildCandidateFromAutoEquip: reserve the squadrons' ship-pool planes and attach them (identity without LBAS)
  const lbx = (prof0, lb = defaultLbas) => {
    let prof = Object.keys(exProf).length ? { ...prof0, ...exProf } : prof0; // Wave 35: ex-slot mode on every auto-equip profile
    if (aiProfKey) prof = { ...prof, antiInstallPicker: aiProfKey }; // (§92 C: a forced anti-installation picker)
    if (features.nightAir) prof = { ...prof, nightAir: features.nightAir }; // (§104)
    // Wave 53: the boss is not a target of a reachNoBoss run -> no boss formation (its profiles collapse onto the plain ones)
    if (reachNoBoss && prof.bossFormation != null) { prof = { ...prof }; delete prof.bossFormation; }
    return lb ? { ...prof, reservedUids: lb.shipIds, lbasAttach: lb, ...(lbasFpScale ? { lbasFpScale } : {}) } : prof;
  };
  // Put squadrons `lb` on candidate `c` (exclusivity, review P1-1). A ship-pool plane that a ship of `c` already holds:
  // auto mode first tries another copy (LP.attachLbas) and keeps it when every squadron stays valid; otherwise (and always
  // for the given port / manual squadrons) the ship gives the plane up — the current loadout keeps the slot empty (noted),
  // any other candidate re-equips that ship from the pool without it. Returns the notes (never throws).
  const fitLbas = (c, lb, keepShipGear = false) => {
    const shipUsed = getUsedPoolIds({ slots: c.slots });
    if (!lb.shipIds.some((pid) => shipUsed.has(pid))) { c.lbas = lb; return []; }
    if (lbasRun.mode === 'auto') {
      const alt = LP.attachLbas(lbasCtx, lb, shipUsed);
      if (LP.lbasValid(lbasCtx, alt)) { c.lbas = alt; return []; }
    }
    c.lbas = lb;
    const lbSet = new Set(lb.shipIds);
    const notes = [];
    // Wave 34 review (P1): strip the squadrons' planes from EVERY ship first, then re-equip the ships that lost one (a
    // re-equip -- now with the whole-candidate kind re-solve -- must never see a squadron plane still sitting on a later ship)
    const hitShips = [];
    c.slots.forEach((sl, si) => {
      let hit = false;
      sl.equipIds = sl.equipIds.map((pid) => {
        if (pid == null || !lbSet.has(pid)) return pid;
        hit = true;
        notes.push(`${sl.ship.name} 的 ${pool[pid].name} 已让给基地航空队`);
        return null;
      });
      if (sl.exEquipPoolId != null && lbSet.has(sl.exEquipPoolId)) {
        hit = true;
        notes.push(`${sl.ship.name} 的 ${pool[sl.exEquipPoolId].name} 已让给基地航空队`);
        sl.exEquipPoolId = null;
        sl.exEquipAdded = false;
      }
      if (hit) hitShips.push(si);
    });
    if (!keepShipGear) for (const si of hitShips) equipSingleShipFromPool(c, si, pool, mapDef, hqLevel, features, gaugePhase, equipRules, gaugeLeft);
    // invariant: no pool id both on a ship and in a squadron (materializeCandidate would throw on it later)
    for (const sl of c.slots) {
      if (sl.equipIds.some((pid) => pid != null && lbSet.has(pid)) || (sl.exEquipPoolId != null && lbSet.has(sl.exEquipPoolId))) {
        throw new Error(`fitLbas: squadron plane still equipped on ${sl.ship.name}`);
      }
    }
    return notes;
  };
  let currentLbasNotes = [];

  const minLv = constraints.minLv != null ? Number(constraints.minLv) : 10;
  // Wave 65 (geminireview §43 P2): ships named by --require-flag-ship / --require-group are exempt from minLv like --include
  const namedPred = FC.namedShipPred(compiled, port);
  // Build deduplicated usable ship pool (keeping mustInclude ships first!)
  const mustR = FC.mustIncludeResolver(port, mustInclude); // (Wave 78 geminireview2 §51: identity, not substring)
  const filtered = port.ships.filter((s) => {
    if (exclHit && exclHit(s)) return false; // --exclude removes hulls only (their gear stays in the pool)
    if (supFixedPred && supFixedPred(s)) return false; // Wave 104: a fixed support fleet's ship
    const isMust = mustR.isMust(s);
    if (constraints.onlyHealthy && (s.inDock || s.inExpedition || s.hp / s.maxHp <= 0.5)) return false;
    if (excludeExpedition && s.inExpedition && !isMust) return false;
    if (excludeDock && s.inDock && !isMust) return false;
    return s.lv >= minLv || isMust || !!(namedPred && namedPred(s));
  });
  // Wave 79 (geminireview2 §58): a must-include ship with no copy left (--healthy) is a 422, not a silent drop
  if (mustInclude.length && !legacyFixed && !fixedR) {
    SPP.assertMustIncludeFree(supportRun, mustR, filtered); // (Wave 105 §88-5.4: a fixed support ship -> 400, not --healthy)
    const miss = FC.mustIncludeShortfall(port, mustR, filtered);
    if (miss.length) throw optimizerError(`无可行编成（${mapId} 全局寻优）：${miss.join('；')}。`, 422, 'NO_FEASIBLE_FLEET', { reasons: miss });
  }
  const isASWBossMap = features.isPureASWMap || features.bossHasSubs;
  // Wave 39: OASW potential (conditional ships that reach the threshold with this warehouse) in the anti-sub ship score
  features.aswCtx = isASWBossMap ? makeAswPotentialCtx(pool, { hybrid: !features.isPureASWMap }) : null;
  // Wave 106 (geminireview3 §89-1): the pool's midget subs -> a cruiser able to carry one scores her opening torpedo (shipScore)
  // §92 C: + on an installation-boss map with the engine picker, the pool's tanks / amphibious tanks (AI_CAP_IDS) -> a destroyer /
  // cruiser able to carry one scores the firepower they multiply (shipScore opts.aiCap; none on the benchmark ports)
  const aiCapS = features.aiPicker === 'engine' && features.bossHasInstallation ? AI.aiCapItems(pool) : [];
  features.scoreOpts = pool.some((e) => EA.isMidgetSub(e)) || aiCapS.length
    ? { ...(pool.some((e) => EA.isMidgetSub(e)) ? { midgets: pool.filter((e) => EA.isMidgetSub(e)) } : {}), ...(aiCapS.length ? { aiCap: aiCapS } : {}) } : null;
  // Wave 53: reach runs on a sub-boss map rank the hulls without own ASW (carriers, battleships, ...) by the general score
  // (HP / armour / slots / firepower / planes) instead of the anti-sub score, which is only slots + level for them: on 7-4 O
  // Ranger Lv50 (HP 48, armour 39) was fielded before 翔鶴改 Lv43 (75 / 72) and the 2CV hull lost 13pp of arrivals
  // Wave 79 (geminireview2 §57): constraints.mixedSubPoolScore 'hybrid' -> shipScoreHybrid on a boss-sub map that is not a pure
  // anti-sub map (any run); 'asw' -> the order before (anti-sub score; reach runs: the Wave 53 split)
  const mixedPoolMode = constraints.mixedSubPoolScore || MIXED_SUB_POOL_SCORE;
  const poolScore = (isASWBossMap && !features.isPureASWMap && mixedPoolMode === 'hybrid')
    ? (s) => shipScoreHybrid(s, features.aswCtx, features.scoreOpts) // (Wave 107 §90-3: + the cruiser midget term)
    : (reachRun && isASWBossMap && !features.isPureASWMap)
      ? (s) => shipScore(s, (s.baseAsw || 0) > 0, features.aswCtx, features.scoreOpts)
      : (s) => shipScore(s, isASWBossMap, features.aswCtx, features.scoreOpts);
  filtered.sort((a, b) => poolScore(b) - poolScore(a));

  const findMustShip = (list, reqName, seenKeys) => (
    list.find((s) => mustR.matches(s, reqName) && !seenKeys.has(shipIdentityKey(s)) && !s.inExpedition && !s.inDock)
    // Docked copy before expedition copy: a bucket makes it sortie-ready at once, while a recalled expedition still has to sail home
    || list.find((s) => mustR.matches(s, reqName) && !seenKeys.has(shipIdentityKey(s)) && !s.inExpedition)
    || list.find((s) => mustR.matches(s, reqName) && !seenKeys.has(shipIdentityKey(s)))
  );

  const usable = [];
  const seenIdentity = new Set();
  for (const reqName of mustInclude) {
    const f = findMustShip(filtered, reqName, seenIdentity);
    if (f) { usable.push(f); seenIdentity.add(shipIdentityKey(f)); }
  }
  for (const s of filtered) {
    // Do not leak mustInclude-bypassed expedition/dock copies into general non-locked pool
    if ((excludeExpedition && s.inExpedition) || (excludeDock && s.inDock)) continue;
    const ik = shipIdentityKey(s);
    if (!seenIdentity.has(ik)) { usable.push(s); seenIdentity.add(ik); }
  }
  // Wave 26 fixed roster: the usable pool IS the roster (exempt from minLv / expedition / dock / healthy filters, reported as
  // exemptions); flagship rotated to the first ship satisfying the flagship limits, or checked under --lock-order.
  let fixedShipsR = null;
  let legacyFixedShips = null; // (Wave 79 §59: the legacy fixedShips, flagship rotated)
  if (fixedR) {
    // Wave 104: the fixed main roster cannot share a ship with a fixed support fleet
    SPP.assertRosterFree(supportRun, fixedR.ships);
    const fixedFlagPred = flagPred || FC.makeFlagPred(flagshipTypes, []);
    const fr = FC.applyFixedFlagship(fixedR.ships, fixedFlagPred, fixedR.lockOrder, flagshipTypes, compiled ? compiled.flagNames : []);
    if (fr.error) throw optimizerError(`无可行编成（${mapId} 全局寻优）：${fr.error}。`, 422, 'NO_FEASIBLE_FLEET', { reasons: [fr.error] });
    const chk = FC.fleetSatisfies(fr.ships, compiled);
    if (!chk.ok) {
      throw optimizerError(`无可行编成（${mapId} 全局寻优）：固定阵容不满足任务约束：${chk.reasons.join('；')}。`, 422, 'NO_FEASIBLE_FLEET',
        { reasons: chk.reasons.map((r) => `固定阵容不满足任务约束：${r}`), taskConstraints: compiled.raw });
    }
    fixedShipsR = fr.ships;
    usable.length = 0;
    usable.push(...fixedShipsR);
  } else if (legacyFixed) {
    // Wave 79 (geminireview2 §59): the library's legacy constraints.fixedShips is a fixed roster too -- the usable pool IS the
    // roster (exempt from minLv / expedition / dock / healthy; minLv 99 or flagshipTypes [DD] with a low-level DD answered 422),
    // the flagship rotated to the first ship meeting the flagship limits (as the Wave 26 roster)
    SPP.assertRosterFree(supportRun, constraints.fixedShips.slice(0, 6)); // (Wave 105 §88-5.4: as the --fleet roster)
    const lf = FC.applyFixedFlagship(constraints.fixedShips.slice(0, 6), flagPred || FC.makeFlagPred(flagshipTypes, []), false, flagshipTypes, compiled ? compiled.flagNames : []);
    if (lf.error) throw optimizerError(`无可行编成（${mapId} 全局寻优）：${lf.error}。`, 422, 'NO_FEASIBLE_FLEET', { reasons: [lf.error] });
    // (Wave 80, geminireview2 §69: the task constraints are checked on the rotated roster, as fixedRosterIds -- a requireFlagShip
    // ship in 4th place used to fail on the unrotated flagship)
    const chk = compiled ? FC.fleetSatisfies(lf.ships, compiled) : { ok: true };
    if (!chk.ok) {
      throw optimizerError(`无可行编成（${mapId} 全局寻优）：指定阵容不满足任务约束：${chk.reasons.join('；')}。`, 422, 'NO_FEASIBLE_FLEET',
        { reasons: chk.reasons.map((r) => `指定阵容不满足任务约束：${r}`), taskConstraints: compiled.raw });
    }
    legacyFixedShips = lf.ships;
    usable.length = 0;
    usable.push(...lf.ships);
  }
  // Wave 65: one note line per source when a named ship below minLv was admitted (not with a fixed roster: its own exemptions)
  const minLvExempt = fixedShipsR || legacyFixed ? [] : FC.minLvExemptNotes(usable, namedPred, minLv, mustR.isMust);
  // Phase L (design §5.5): a fixed roster violating the map's sortie restrictions is a 400 (like runMonteCarlo's assert)
  if (fleetLimitPred) {
    const fs = fixedShipsR || legacyFixedShips;
    if (fs && !fleetLimitPred(fs)) throw optimizerError(`${mapId} 出击限制：固定阵容 ${FC.fleetLimitViolationText(mapDef, fs)}`, 400, 'FLEET_LIMIT');
  }

  // No usable ship at all (all on expedition / in dock / below minLv): never return a 0-ship "plan" (P2-24)
  if (!usable.length) {
    const avail = describePortAvailability(port, { ...constraints, minLv });
    throw optimizerError(
      `无可行编成（${mapId} 全局寻优）：${avail.text}，没有可出击的舰娘。${avail.hints.length ? '可尝试：' + avail.hints.join('、') + '。' : ''}`,
      422, 'NO_FEASIBLE_FLEET', { availability: avail }
    );
  }
  if (flagshipTypes.length && !usable.some((s) => flagshipTypes.includes(s.stype))) {
    const avail = describePortAvailability(port, { ...constraints, minLv });
    throw optimizerError(
      `无可行编成（${mapId} 全局寻优）：旗舰舰种限制 [${flagshipTypes.map((t) => STYPE_ZH[t] || t).join('/')}] 无解，可用舰中没有该舰种（${avail.text}）。`,
      422, 'NO_FEASIBLE_FLEET', { availability: avail, flagshipTypes }
    );
  }

  // End-to-end wall clock budget covering Stages 1, 2, 3, and 4 (respecting explicit maxWallMs & server deadlineMs; server
  // deadlineMs deducts queue wait + worker startup + loadPort() automatically).
  // Wave 72: the default cap is a safety cap only (see SAFETY_REF_MS): the search converges well inside it (was min(115 s,
  // max(50 s, 7.5 x budgetMs)), a time budget that cut half of the live maps)
  const budgetScale = Math.max(1, budgetMs / 6500);
  // (Wave 75: x (1 + union branches) when the union may run)
  const unionCapFactor = constraints.union !== false && (constraints.union === true || constraints.maxMovesPerElite == null) && !constraints._unionBranch
    ? 1 + UNION.branches.length : 1;
  const defaultWallCapMs = Math.round(Math.min(SAFETY_MAX_MS, SAFETY_REF_MS / speedK) * budgetScale * unionCapFactor);
  // Wave 36: _cliWallCapMs = the CLI's --max-wall opt-in (seconds above the 115 s server cap, or 0 = Infinity = no wall cap);
  // set only by src/cli.js (the HTTP layer builds its options explicitly and keeps the 115 s cap)
  const givenCapMs = givenWallCapMs(constraints);
  const maxWallCapMs = givenCapMs != null ? givenCapMs : defaultWallCapMs;
  // (_wallReserveMs, geminireview3 §101-5: set by runMultiStart only -- the time this start leaves for the common sample of the pick)
  const hardDeadlineMs = (constraints.deadlineMs != null
    ? Math.min(tStart + maxWallCapMs, Number(constraints.deadlineMs))
    : (tStart + maxWallCapMs)) - (constraints._wallReserveMs || 0);
  // A deadline that has already passed (e.g. request queued past its server deadline) is an error, not a silently truncated result (P3)
  if (hardDeadlineMs - tStart <= 0) {
    throw optimizerError(
      `全局寻优截止时间已过（超出 ${tStart - hardDeadlineMs}ms），未执行搜索；请稍后重试或增大时间预算。`,
      503, 'DEADLINE_EXCEEDED'
    );
  }
  const totalWallBudgetMs = hardDeadlineMs - tStart;
  let truncatedByWallClock = false;
  const truncatedStages = [];
  const markTruncated = (stage) => {
    truncatedByWallClock = true;
    if (!truncatedStages.includes(stage)) truncatedStages.push(stage);
  };

  // Evaluation memoization cache + live per-sortie wall-time telemetry for Stage 4 time reservation
  const evalCache = new Map();
  let totalSimSorties = 0;
  let totalSimWallMs = 0;
  // Parallel evaluation (2026-11-30). Results are bit-identical to the sequential algorithm:
  // - batch stages (1E / 2A / 2B / Stage 4) prefetch their candidate evaluations on the pool, then run unchanged;
  // - Stage 3 replays each elite's greedy search with memoised evaluations (speculative replay, see below);
  // - statistics count only evaluations the sequential algorithm would use (`consumed`), so stats are unchanged too;
  // - any pool failure falls back to in-thread evaluation (same numbers).
  // (Block 9 B: the workers no longer simulate -- route census / speed calibration only -- so no comp-table context is sent)
  let mcPool = constraints._mcPool || null;
  const parStats = { batches: 0, jobs: 0, jobSorties: 0, batchWallMs: 0, replays: 0, rounds: 0, fallback: false };
  let telSorties = 0; // sorties behind totalSimWallMs (effective wall per sortie for the time reservations)
  const consumed = new Set();
  let specCtx = null;
  const SPEC_ABORT = { specAbort: true };
  // condOv (Wave 27, --compare-sparkle): optional morale override; undefined = the run's condOverride (key and options unchanged)
  // Phase L (design §5.3): LBAS run settings as a key suffix only in LBAS runs (the squadrons are in the candidate signature)
  const lbKeySfx = lbasRun ? `|lb:${lbasRun.raid}/${lbasRun.condPolicy}/${lbasRun.countPolicy}` : '';
  // (candidateSignature leaves out a node formation equal to the fleet's. On an all-submarine node that is not the same: 梯形 written
  // there is kept, nothing written there sails 単横 -- §105; no operator of the search writes one)
  const subNodes = Object.keys(mapDef.nodes || {}).filter((nk) => ((mapDef.nodes[nk] || {}).comps || []).some((c) => c.ships.every((id) => ENEMIES[id] && (ENEMIES[id].stype === STYPE.SS || ENEMIES[id].stype === STYPE.SSV))));
  const subFormKey = (cand) => (cand.defaultFormation === 4 && cand.nodeFormations ? subNodes.filter((nk) => cand.nodeFormations[nk] === 4).map((nk) => `|4${nk}`).join('') : '');
  const evalKey = (cand, trials, seedBase, collectTrials, condOv) => `${candidateSignature(cand, pool, runRc)}${subFormKey(cand)}|${trials}|${seedBase}|${collectTrials ? 1 : 0}|${hqLevel}|${gaugePhase}|${assumeHqSub ? 1 : 0}|${useEmpirical ? 1 : 0}|${condOverride ?? 'snap'}|${bucketCost ?? ''}|${repairMinuteCost ?? ''}|${strongMaelstromProb ?? ''}${costOpts.keySuffix}${condOv !== undefined ? `|c:${condOv}` : ''}${mtSuffix}${lbKeySfx}${glKeySfx}${tpKeySfx}${supportCtx ? `|sp:${supportPlanOf(cand).sig}` : ''}`;
  // Wave 113 (segment evaluation): a trial's sortie depends only on the seed and its index, so an evaluation of N trials whose
  // first M trials of the same seed are already in the cache (same plan, options, collect flag) only simulates trials M..N-1:
  // runMonteCarlo continues the cached result's accumulated state (_seg) in trial order -- the result is the full run's bit for
  // bit, and every count the search keeps (totalSimSorties, the race / polish budgets) stays the nominal one, so decisions do not
  // change; stats.parallel.simulatedSorties counts what was really simulated. (Block 9 B: the pool split of one evaluation into
  // chunks is gone -- the kernel runs a whole trial range in one call; constraints.evalSplit is accepted and has no effect.)
  // (geminireview3 §100: plans with land-based squadrons or support fleets too, on the main record; a report-mode evaluation is
  // always simulated whole.)
  const segOffT = constraints._noSegEval === true; // (tests: the pre-Wave-113 evaluation, every sample simulated whole)
  const segIndex = new Map(); // base key (trials '*') -> cached trial counts that carry a segment state
  parStats.simulatedSorties = 0;
  parStats.segExtended = 0;
  parStats.segReusedSorties = 0;
  parStats.segSplitJobs = 0;
  const segBase = (cand, seedBase, collect, condOv) => evalKey(cand, '*', seedBase, collect, condOv);
  const segNote = (cand, trials, seedBase, collect, condOv, res) => {
    if (!res || !res._seg) return;
    const bk = segBase(cand, seedBase, collect, condOv);
    let st = segIndex.get(bk);
    if (!st) segIndex.set(bk, (st = new Set()));
    st.add(trials);
  };
  const segPrefix = (cand, trials, seedBase, collect, condOv) => {
    if (segOffT) return null;
    const st = segIndex.get(segBase(cand, seedBase, collect, condOv));
    if (!st) return null;
    let m = 0;
    for (const t of st) if (t < trials && t > m) m = t;
    return m ? evalCache.get(evalKey(cand, m, seedBase, collect, condOv)) || null : null;
  };
  // Wave 84: every evaluation of the search draws its battles from keyed combat streams (rng.createKeyedCombatRng: a stream per
  // acting unit of every battle), so two plans compared on one seed differ only where the change matters -- the paired sd of a
  // one-item / order / formation step falls to 0.18~0.33 from 0.56~0.63 (fixture 4-3, boss S), 3~11 times the sample for the same
  // trials. The rates are the same in distribution, not draw by draw. constraints.crnNodeStreams: false = the pre-84 single combat
  // stream per trial; true = a stream per battle only.
  const crnOpt = constraints.crnNodeStreams === false ? {} : { nodeStreams: constraints.crnNodeStreams === true ? true : 'keyed' };
  // Block 9 B: sorties from the native kernel (batched: prefetch compiles a group of candidates into one kernel call)
  const KERNEL_BATCH = 64;
  // Report mode (kcsim 9g: the complete result -- every battle, LBAS / support reports) for the evaluations whose whole result is
  // used: the results shown to the user -- the Pass B reports (reportSeed) and the tie-break sample (a promoted challenger and the
  // demoted #1 are shown from it) -- and Stage 0L (the land-base planner reads how far LBAS lowers the enemy's fighter power); the
  // bulk of the search runs on the main record. A report-mode evaluation is always simulated whole (no segment
  // continuation: a main-record prefix lacks the report's fields).
  // (geminireview3 §100: before, EVERY evaluation of such a run was in report mode -- decoding each sortie's land-base record took
  // about 20 s per million sorties, against 2~3 -- although nothing in the search reads it: LP.retargetVariants / proposeMoves look at
  // the node statistics, the support planner at the paired metrics. The main record is the report's first words, so every rate and cost
  // is the same number.) _evalCands keeps the full record for such plans (the benchmark reads the support report) unless spec.mainRecord.
  const kernelReportSeed = (seed ^ 0x9e3779b9) >>> 0; // (= reportSeed of Pass B, below)
  // (2026-12-22: the tie-break sample was on the main record -- a promoted #1 was shown with no formations by node and 0 sunk ships.)
  const kernelReportSeedTie = (seed ^ 0x6a09e667) >>> 0; // (= tiebreakSeed, below)
  const kernelReportSeedL0 = (seed ^ 0x66666666) >>> 0; // (= Stage 0L's s0Seed, below)
  const evalCandsReport = !!constraints._evalCands && constraints._evalCands.mainRecord !== true;
  // Block 9 B (user decision 2026-12-21): the union polish's halving-round trials and its sortie budget x POLISH_SCALE by default
  // (constraints.polishScale overrides; pre84: 1). On the kernel, a +0.3~0.6pp single step was dropped in the 600-trial first round
  // about half the time (big 3-5 seed 43: a swap +0.57pp z 7.2 and a node formation +0.42pp left behind); x4 lifted the 22 x 3
  // set from 7 significant drops against the Wave 111b search to 3 single-seed ones whose four-seed means are >= 0.
  const polishScaleK = typeof constraints.polishScale === 'number' && constraints.polishScale >= 1 ? constraints.polishScale : POLISH_SCALE;
  const kernelReport = (cand, seedBase) => (seedBase >>> 0) === kernelReportSeed || (seedBase >>> 0) === kernelReportSeedTie
    || (!!(cand.lbas || supportCtx) && (evalCandsReport || (seedBase >>> 0) === kernelReportSeedL0));
  const mcOptions = (cand, trials, seedBase, collectTrials, condOv) => ({
    trials,
    hqLevel,
    gaugePhase,
    ...glOpt, // Wave 33d (plain number: crosses the worker message as is)
    ...tpOpt, // Wave 61 (plain number)
    ...(constraints.battleDetection === false ? { battleDetection: false } : {}), // (Wave 59: tests / attribution only)
    ...crnOpt, // Wave 84 (keyed combat streams)
    assumeHqSub,
    useEmpirical,
    empiricalCompWeights: compTbl,
    compModel,
    bucketCost,
    repairMinuteCost,
    formation: cand.defaultFormation,
    nodeFormations: cand.nodeFormations,
    nightOnBoss: !features.isPureASWMap,
    fullHpStart: true,
    condOverride: condOv !== undefined ? condOv : condOverride,
    strongMaelstromProb,
    seed: seedBase,
    collectTrials,
    ...costOpts.extra,
    ...(metricTargets ? { metricTargets } : {}),
    ...(nightNodes ? { nightNodes } : {}),
    ...(runRc ? { routeChoices: effRc(cand) } : {}),
    ...(cand.lbas ? { lbas: LP.toSimLbas(lbasCtx, cand.lbas) } : {}), // Phase L (plain JSON, worker safe)
    ...(supportCtx ? supportSimOpt(cand) : {}), // Wave 104 (plain JSON ship definitions, worker safe)
  });
  const supportSimOpt = (cand) => {
    const sp = SPP.toSimSupport(supportCtx, supportPlanOf(cand));
    return sp ? { support: sp } : {};
  };
  const consume = (key, trials) => {
    if (consumed.has(key)) return;
    consumed.add(key);
    totalSimSorties += trials;
  };
  // Wave 37 (tests only): _trace.evalKeys === true -> log [evalKey, compositeCost] of the first in-thread evaluations
  const evalKeyLog = constraints._trace && typeof constraints._trace === 'object' && constraints._trace.evalKeys === true
    ? (constraints._trace.evalKeyLog = []) : null;
  const evaluate = (cand, trials, seedBase, collectTrials = false, condOv = undefined) => {
    legalizeCandidateSlots(cand, pool); // (Wave 51: last guard -- every builder above already keeps the per-slot table)
    const key = evalKey(cand, trials, seedBase, collectTrials, condOv);
    if (evalCache.has(key)) {
      if (specCtx) specCtx.hits.push([key, trials]);
      else consume(key, trials);
      return evalCache.get(key);
    }
    if (specCtx) {
      if (!specCtx.missKeys.has(key)) { specCtx.missKeys.add(key); specCtx.misses.push({ cand, trials, seed: seedBase, collect: collectTrials, cond: condOv }); }
      return null;
    }
    const shipDefs = materializeCandidate(cand, pool);
    const te0 = nowMs();
    const rep = kernelReport(cand, seedBase);
    const pre = rep ? null : segPrefix(cand, trials, seedBase, collectTrials, condOv); // (Wave 113)
    const mco = { ...mcOptions(cand, trials, seedBase, collectTrials, condOv), segKeep: true, ...(pre ? { segFrom: pre.trials, segInit: pre._seg } : {}) };
    const res = KS.runMonteCarloKernel(shipDefs, mapDef, ENEMIES, mco, { report: rep });
    parStats.simulatedSorties += trials - (pre ? pre.trials : 0);
    if (pre) { parStats.segExtended++; parStats.segReusedSorties += pre.trials; }
    segNote(cand, trials, seedBase, collectTrials, condOv, res);
    clock.charge(trials);
    totalSimWallMs += Math.max(0, nowMs() - te0);
    telSorties += trials;
    consume(key, trials);
    evalCache.set(key, res);
    if (evalKeyLog && evalKeyLog.length < 200) evalKeyLog.push([key, res.avgCost.compositeCost]);
    return res;
  };
  // Batch-evaluate requests [{cand, trials, seed, collect}] on the pool into evalCache (no-op without a pool; on a pool
  // failure the pool is dropped and the callers evaluate in-thread as before).
  // Block 9 B: the kernel version of prefetch. Requests sharing (seed, first new trial, trials, run options) go into one compiled
  // batch and one kernel call; each candidate's records are then aggregated by runMonteCarlo (options._trialSource), continuing a
  // cached segment state like the in-thread evaluation. Per-candidate loadout fields: formation, node formations, LBAS, support,
  // branch choices and the morale override (kcsim 9e).
  const prefetchKernel = (reqs) => {
    const groups = new Map();
    const seenK = new Set();
    for (const r of reqs) {
      const key = evalKey(r.cand, r.trials, r.seed, r.collect, r.cond);
      if (evalCache.has(key) || seenK.has(key)) continue;
      let ships;
      try { ships = materializeCandidate(r.cand, pool); } catch (_) { continue; }
      seenK.add(key);
      const rep = kernelReport(r.cand, r.seed);
      const pre = rep ? null : segPrefix(r.cand, r.trials, r.seed, r.collect, r.cond);
      const m0 = pre ? pre.trials : 0;
      const o = mcOptions(r.cand, r.trials, r.seed, r.collect, r.cond);
      const shared = {};
      for (const [k, v] of Object.entries(o)) if (!['formation', 'nodeFormations', 'lbas', 'support', 'routeChoices', 'condOverride', 'collectTrials', 'empiricalCompWeights', 'compModel'].includes(k)) shared[k] = v;
      const gk = `${rep ? 'R' : 'M'}|${m0}|${JSON.stringify(shared)}`;
      let g = groups.get(gk);
      if (!g) groups.set(gk, (g = { rep, seed: r.seed, m0, trials: r.trials, shared: { ...shared, empiricalCompWeights: o.empiricalCompWeights, compModel: o.compModel }, items: [] }));
      g.items.push({ key, r, ships, o, pre });
    }
    for (const g of groups.values()) {
      for (let i0 = 0; i0 < g.items.length; i0 += KERNEL_BATCH) {
        const items = g.items.slice(i0, i0 + KERNEL_BATCH);
        const t0 = nowMs();
        const batch = KS.compile(mapDef, items.map((it) => ({ ships: it.ships, formation: it.o.formation || 1, nodeFormations: it.o.nodeFormations || {}, lbas: it.o.lbas || null, support: it.o.support || null,
          ...(it.o.routeChoices !== undefined ? { routeChoices: it.o.routeChoices } : {}), ...(it.o.condOverride !== undefined ? { condOverride: it.o.condOverride } : {}) })), g.shared);
        const n = g.trials - g.m0;
        const rec = n > 0 ? KS.records(batch, g.seed, n, g.m0, g.rep) : new Uint32Array(0);
        items.forEach((it, li) => {
          const src = KS.trialSource(rec, batch, li, n, g.m0, it.ships, mapDef, it.o, g.rep);
          const res = runMonteCarlo(it.ships, mapDef, ENEMIES, { ...it.o, segKeep: true, ...(it.pre ? { segFrom: it.pre.trials, segInit: it.pre._seg } : {}), _trialSource: src, ...(g.rep ? {} : { _mainRecord: true }) });
          evalCache.set(it.key, res);
          segNote(it.r.cand, it.r.trials, it.r.seed, it.r.collect, it.r.cond, res);
          if (evalKeyLog && evalKeyLog.length < 200) evalKeyLog.push([it.key, res.avgCost.compositeCost]);
          telSorties += it.r.trials;
          parStats.simulatedSorties += n;
          parStats.jobSorties += n;
          if (it.pre) { parStats.segExtended++; parStats.segReusedSorties += it.pre.trials; }
          clock.charge(it.r.trials);
        });
        const dt = nowMs() - t0;
        parStats.batches++;
        parStats.jobs += items.length;
        parStats.batchWallMs += dt;
        totalSimWallMs += dt;
      }
    }
  };
  // Batch-evaluate requests [{cand, trials, seed, collect}] into evalCache (Block 9 B: compiled batches on the kernel)
  const prefetch = (reqs) => { if (reqs.length) prefetchKernel(reqs); };
  // (Wave 125: the short screens -- up to 400 trials, no wall cap -- fill a whole kernel batch; the speculative width of Stage 3 and
  // runs under a wall cap, whose deadline is read between batches, keep the half)
  const prefetchChunk = (trials) => trials <= 400 && (givenCapMs == null || givenCapMs === Infinity) &&
    constraints.deadlineMs == null ? KERNEL_BATCH : KERNEL_BATCH / 2;
  // Benchmark only: constraints._evalCands = { cands, trials, seed, poolSig } evaluates exported candidates (result._export of a
  // run with constraints._exportCands) with this run's settings on one CRN seed and returns { mode: 'evalCands', results } (rates,
  // average cost, per-trial boss reach / S / A). poolSig must equal this run's pool (same port + same pool-shaping options).
  // Wave 99: plans with land-based squadrons too -- the run needs the same constraints.lbas as the run that exported them (its
  // land-base context gives the plane ids their meaning; the squadrons' signature is checked), and the per-trial flagship
  // kills are returned as well (objective bossFlagKill).
  if (constraints._evalCands) {
    const spec = constraints._evalCands;
    const sigNow = poolSigOf(pool);
    if (spec.poolSig && spec.poolSig !== sigNow) throw new Error(`_evalCands: pool signature ${spec.poolSig} != ${sigNow}`);
    const byId = new Map(port.ships.map((s) => [s.rosterId, s]));
    const cands = spec.cands.map((c) => {
      let lb = null;
      if (c.lbas) {
        if (!lbasCtx) throw new Error('_evalCands: a plan with land-based squadrons needs the constraints.lbas of the run that exported it');
        if (!Array.isArray(c.lbas.squadrons)) throw new Error('_evalCands: this export holds no squadrons (made before Wave 99)');
        lb = LP.makeLbas(lbasCtx, c.lbas.squadrons);
        if (c.lbas.sig != null && lb.sig !== c.lbas.sig) throw new Error(`_evalCands: land-based squadrons ${lb.sig} != ${c.lbas.sig}`);
        if (!LP.lbasValid(lbasCtx, lb)) throw new Error('_evalCands: the land-based squadrons are not valid in this run');
      }
      return {
        slots: c.slots.map((sl) => {
          const ship = byId.get(sl.rosterId);
          if (!ship) throw new Error(`_evalCands: ship ${sl.rosterId} not in the port`);
          return { ship, equipIds: sl.equipIds.slice(), exEquipPoolId: sl.exEquipPoolId != null ? sl.exEquipPoolId : null, exEquipAdded: !!sl.exEquipAdded };
        }),
        defaultFormation: c.defaultFormation,
        nodeFormations: { ...(c.nodeFormations || {}) },
        label: c.label,
        moves: (c.moves || []).slice(),
        ...(c.routeChoices ? { routeChoices: { ...c.routeChoices } } : {}),
        ...(lb ? { lbas: lb } : {}),
        ...(c.supportMode ? { supportMode: c.supportMode } : {}), // Wave 104 (the support plan re-derives from the candidate)
        ...(c.supportTier ? { supportTier: c.supportTier } : {}),
        ...(c.supportOrder ? { supportOrder: c.supportOrder } : {}),
      };
    });
    const trials = Number(spec.trials);
    const sd = Number(spec.seed) >>> 0;
    prefetch(cands.map((cand) => ({ cand, trials, seed: sd, collect: true })));
    const results = cands.map((cand) => {
      const r = evaluate(cand, trials, sd, true);
      const tm = r.trialMetrics;
      return {
        sig: candidateSignature(cand, pool, runRc),
        rates: r.rates,
        avgCost: r.avgCost,
        scalar: objectiveScalar(r, objective, constraints), // (Block 9 B: the multi-start pick)
        trials: { bossReach: Array.from(tm.bossReach), bossS: Array.from(tm.bossS), bossA: Array.from(tm.bossA), ...(tm.bossFlagKill ? { bossFlagKill: Array.from(tm.bossFlagKill) } : {}) },
        ...(supportCtx ? { support: SPP.describe(supportCtx, supportPlanOf(cand), r.support || null) } : {}), // (Wave 110: the support plan and its stats)
      };
    });
    return { mode: 'evalCands', mapId, poolSig: sigNow, trials, seed: sd, results };
  }

  const routeEvalC = (ships, md, hq, bounds, trials, sd, opts) => {
    const r = evalPureRouting(ships, md, hq, bounds, trials, sd, opts);
    clock.charge(trials * 0.1 * (clock.routeScale != null ? clock.routeScale : 1));
    return r;
  };
  const estMsPerSortie = () => (telSorties >= 200
    ? Math.max(0.015 / (mcPool ? 8 : 1), totalSimWallMs / telSorties)
    : 0.16);
  const estStage4NeededMs = (nRank = 7, nReport = 6, hasBase = true, fTrials = finalTrials) => {
    const rTrials = Math.min(fTrials, 1800);
    const s4Sorties = nRank * rTrials + (nReport + (hasBase ? 1 : 0)) * fTrials;
    return s4Sorties * estMsPerSortie() * 1.30 + 350;
  };
  let templateBaselineCand = null;
  // Stage 4 Pass A pool: up to 12 distinct candidates (was 7) so near-tied elites / 2B runners-up / exSlot siblings are all
  // ranked on the shared 1800-trial CRN sample instead of being cut by noisier earlier stages (P2-26).
  // 'both' Stage 3 mode hands greedy AND race results to Stage 4, so its pool is larger
  // default 'both' (2026-11-30): all-map evaluation +1.13pp S on average vs greedy, no significant regression
  // Wave 27: costPerS still defaults to greedy (bit-identical); an explicit stage3Mode 'race' / 'both' runs the race with the
  // cost-aware score (costRaceScore for passes A/B, classifyPairedImprovement for the confirmation C)
  // Wave 31: the cost-count objectives follow costPerS (default greedy; race / both on request, zC = RACE_COSTCOUNT_ZC)
  const stage3Mode = constraints.stage3Mode || (objective === 'costPerS' || isCostCount ? 'greedy' : 'both');
  // Wave 57: a converging greedy in 'both' mode stops at greedyShareBoth of the Stage 3 time so the race keeps its share
  const greedyDeadlineMs = () => (convergeOn && stage3Mode === 'both' // (called from Stage 3 on: stage3StartMs is set)
    ? stage3StartMs + STAGE3_CONVERGE.greedyShareBoth * (stage3DeadlineMs() - stage3StartMs)
    : stage3DeadlineMs());
  const S4_POOL_CAP = wv('s4PoolCap', stage3Mode === 'both' ? 18 : 12);
  // Wave 70 (exhaustive-vs-default benchmark, 2026-12-08 port): Stage 4 polish of the final leader -- race passes (independent
  // seeds, the Stage 3 race tests) on the Pass A #1 before Pass B. A real +2.3pp single step of live 2-5 (伊勢改 slot 3 -> 瑞雲)
  // was offered 94 times in the wide search and never confirmed (greedy confirms a real +3pp step only ~49% of the time); the
  // leader is the plan users get, so its neighbourhood gets one more look. Default runs: on; an explicit maxMovesPerElite (tests
  // / library calls, as Wave 57) turns it off; constraints.stage4Polish forces it. It only uses time left after Stage 3:
  // reserving its budget cut Stage 3 short on wall-limited maps and lost more than it found (live 7-2-1 -1.7pp, 5-2 -0.6pp);
  // constraints._polishReserve = true (benchmark only) reserves it. (A Pass A playoff of the near-tied leaders -- +6000 trials,
  // pooled re-order -- was measured too: net 0.0pp over the 42 live maps, 5 better / 5 worse; not kept.)
  const polishOn = (constraints.stage4Polish != null ? constraints.stage4Polish === true : constraints.maxMovesPerElite == null) && stage3Mode !== 'greedy';
  // (Wave 98 / 99) the run asks for the union search (the full default search; not with maxMovesPerElite / union: false)
  const unionWanted = constraints.union != null ? constraints.union === true : constraints.maxMovesPerElite == null;
  // geminireview3 §100 (constraints.unionLbas: false = as before, pre84 off): runs with land-based air squadrons get the Pass A jump and
  // the union search (duel + polish with all its side groups) like every other run. They were left out in Wave 75 because a branch's
  // exported plans carried no squadrons (they do since Wave 99); by then nine side groups and the jump lived there only, and the
  // review's 6-4 final run with --lbas auto ended at 6.3% flag kill where the same port has a 13.8% plan under the same squadrons.
  const unionLbasOk = !lbasRun || constraints.unionLbas !== false;
  const POLISH = { maxPasses: 4, sortieBudget: Math.round((budgetMs / 6500) * 250000) };
  const stage4ExtraSorties = () => (polishOn && constraints._polishReserve === true ? POLISH.sortieBudget : 0);
  const stage4ReserveMs = () => {
    const est = estStage4NeededMs(S4_POOL_CAP, 6, !!templateBaselineCand, finalTrials);
    return Math.min(totalWallBudgetMs * 0.42, Math.max(1200, Math.min(16000, est)) + stage4ExtraSorties() * estMsPerSortie() * 1.15);
  };
  const stage3DeadlineMs = () => hardDeadlineMs - stage4ReserveMs();

  const stageMs = {};
  let tMark = nowMs();
  const lap = (name) => { const now = nowMs(); stageMs[name] = (stageMs[name] || 0) + (now - tMark); tMark = now; };
  // --- STAGE 1: Exhaustive/Pruned Routing Skeleton Discovery ---
  const lockedShips = [];
  for (const reqName of mustInclude) {
    const f = usable.find((s) => mustR.matches(s, reqName) && !lockedShips.includes(s));
    if (f) lockedShips.push(f);
  }
  const lockedIds = new Set(lockedShips.map((s) => s.rosterId));
  // (geminireview2 §48) a fleet holds every must-include ship
  const holdsLocked = (ships) => { if (!lockedIds.size) return true; const ids = new Set(ships.map((s) => s.rosterId)); for (const id of lockedIds) if (!ids.has(id)) return false; return true; };
  // (geminireview2 §52) the library's legacy constraints.fixedShips: every plan fields exactly these ships (any order), like a
  // Wave 26 fixed roster (fixedShipsR, which stays null for them)
  const isFixedRoster = !!(fixedShipsR || legacyFixed);
  const rosterKeyOf = (ships) => ships.map((s) => s.rosterId).sort((a, b) => a - b).join(',');
  const legacyFixedKey = legacyFixed ? rosterKeyOf(constraints.fixedShips.slice(0, 6)) : null;
  const holdsFixed = (ships) => !legacyFixedKey || rosterKeyOf(ships) === legacyFixedKey;
  const lockedIdentityKeys = new Set(lockedShips.map((s) => shipIdentityKey(s)));
  // Phase L (review P3): must-include ships that already break the map's sortie restrictions -> 422 naming the limit
  if (fleetLimitPred && lockedShips.length && !fleetLimitPred(lockedShips, true)) {
    const why = `必带舰违反 ${mapId} 出击限制：${FC.fleetLimitViolationText(mapDef, lockedShips, true)}`;
    throw optimizerError(`无可行编成（${mapId} 全局寻优）：${why}。`, 422, 'NO_FEASIBLE_FLEET', { reasons: [why] });
  }

  // Bucket remaining ships by (stype, speedGroup)
  // Wave 26: with task constraints the key also carries a mask (one bit per --require-group counter the ship matches, plus a
  // flagship bit for --require-flag-ship), so named ships get their own buckets and every counter is uniform per bucket.
  // Without group / flag constraints the mask is 0 and the key is unchanged.
  const groupCounters = compiled ? compiled.counters.filter((ct) => ct.kind === 'group') : [];
  const flagBit = !!(compiled && compiled.flagNames.length);
  const maskCache = new Map();
  const shipMask = (s) => {
    if (maskCache.has(s.rosterId)) return maskCache.get(s.rosterId);
    let m = 0;
    groupCounters.forEach((ct, i) => { if (ct.match(s)) m |= (1 << i); });
    if (flagBit && compiled.flagPred(s)) m |= (1 << groupCounters.length);
    maskCache.set(s.rosterId, m);
    return m;
  };
  const bucketKeyBase = (s) => `${s.stype}_${features.checksSpeed ? ((s.baseSpeed || s.speed || 10) >= 10 ? 'F' : 'S') : 'A'}`;
  const bucketKeyTask = (groupCounters.length || flagBit)
    ? (s) => { const m = shipMask(s); return m ? `${bucketKeyBase(s)}_g${m}` : bucketKeyBase(s); }
    : bucketKeyBase;
  // Phase D (E3): ships of a named-ship group the route reads (羽黒 / 祥鳳 / 大鷹型 ...) get their own buckets (suffix _r<mask>)
  // so the skeleton enumeration can field them (else the best-scored hull of the stype bucket always wins). No route
  // groups -> key unchanged.
  const routeKeys = features.routeShipKeys;
  const routeMaskCache = new Map();
  const routeMask = (s) => {
    if (routeMaskCache.has(s.rosterId)) return routeMaskCache.get(s.rosterId);
    let m = 0;
    routeKeys.forEach((k, i) => { if (RK.shipInRouteGroups(s, [k])) m |= (1 << i); });
    routeMaskCache.set(s.rosterId, m);
    return m;
  };
  const bucketKey = routeKeys.length
    ? (s) => { const m = routeMask(s); return m ? `${bucketKeyTask(s)}_r${m}` : bucketKeyTask(s); }
    : bucketKeyTask;
  // Wave 26: AUX stypes named by a --require-stype counter or held by a group / flag-ship member are kept (else AO>=1 /
  // AS>=1 quests could never be satisfied)
  const auxKeep = new Set();
  if (compiled) {
    for (const ct of compiled.counters) if (ct.kind === 'stype') ct.stypes.forEach((st) => auxKeep.add(st));
    for (const s of usable) if (groupCounters.some((ct) => ct.match(s)) || (flagBit && compiled.flagPred(s))) auxKeep.add(s.stype);
  }
  const bucketMap = new Map();
  for (const s of usable) {
    if (lockedIds.has(s.rosterId) || lockedIdentityKeys.has(shipIdentityKey(s))) continue;
    // Wave 33 (review P3): a ship that alone breaks a sortie maximum (6-3: every type but AV / CL / CT / DD) can never be in a
    // legal fleet -> keep it out of the buckets (no-op on maps without limits and on 6-4, where one ship never breaks <= 2)
    if (fleetLimitPred && !fleetLimitPred([s], true)) continue;
    // Skip rare aux stypes unless map route explicitly references them or flagship constraint requires them
    if (AUX_STYPES.has(s.stype) && !features.auxMentioned.has(s.stype) && !flagshipTypes.includes(s.stype) && !auxKeep.has(s.stype)
      && !(routeKeys.length && routeMask(s))) continue; // (Phase D: a named route ship such as あきつ丸 is always kept)
    const bk = bucketKey(s);
    if (!bucketMap.has(bk)) bucketMap.set(bk, { key: bk, stype: s.stype, fast: (s.baseSpeed || 10) >= 10, ships: [] });
    bucketMap.get(bk).ships.push(s);
  }
  const buckets = [...bucketMap.values()].sort((a, b) => shipScore(b.ships[0], features.isPureASWMap, features.aswCtx, features.scoreOpts) - shipScore(a.ships[0], features.isPureASWMap, features.aswCtx, features.scoreOpts));

  // Determine fleet sizes to search (automatically include 4..6 when map checks fleet size c.n)
  // Wave 26: --max-ships caps the size (with no --min-ships a non-c.n map then searches exactly maxShips ships);
  // an explicit --min-ships overrides the c.n heuristic.
  let maxFleetSize = Math.min(6, usable.length);
  if (compiled && compiled.maxShips != null) maxFleetSize = Math.min(maxFleetSize, compiled.maxShips);
  let minFleetSize = maxFleetSize;
  if (features.checksFleetSize) minFleetSize = Math.min(maxFleetSize, Math.max(4, lockedShips.length));
  // Phase D (E10): map-declared smallest fleet (1-1 / 1-2: 3; 7-3: 3)
  if (mapDef.minFleetSize != null) minFleetSize = Math.min(maxFleetSize, Math.max(mapDef.minFleetSize, lockedShips.length));
  if (features.isPureASWMap) minFleetSize = Math.min(maxFleetSize, Math.max(4, lockedShips.length));
  if (compiled && compiled.minShips != null) minFleetSize = Math.max(compiled.minShips, lockedShips.length);

  // Wave 26 task constraints (not with a fixed roster, which was checked above): conflicts with mustInclude, per-counter
  // availability (with the reasons why ships were filtered out) and the constraint-aware DP setup.
  const taskActive = !!(compiled && !fixedShipsR && !legacyFixed);
  let dpActive = false;
  let dpFallback = false;
  let dpCounters = null;
  let dpC0 = null;
  let dpStates = 1;
  const throwTaskInfeasible = (reasons, lowLvHint = false) => {
    const avail = describePortAvailability(port, { ...constraints, minLv });
    const hints = avail.hints.slice();
    if (lowLvHint && !hints.some((h) => /minLv|min-lv/.test(h))) hints.push('降低 --min-lv');
    throw optimizerError(
      `无可行编成（${mapId} 全局寻优）：任务约束无解 —— ${reasons.join('；')}。${hints.length ? '可尝试：' + hints.join('、') + '。' : ''}`,
      422, 'NO_FEASIBLE_FLEET', { availability: avail, taskConstraints: compiled.raw, reasons }
    );
  };
  if (taskActive) {
    const lockConf = [];
    for (const ct of compiled.counters) {
      const v = lockedShips.filter(ct.match).length;
      if (ct.op !== '>=' && v > ct.n) lockConf.push(`${ct.label}（必带舰已有 ${v} 艘）`);
    }
    if (compiled.maxShips != null && lockedShips.length > compiled.maxShips) lockConf.push(`必带舰 ${lockedShips.length} 艘超出 --max-ships ${compiled.maxShips}`);
    if (lockConf.length) {
      throw optimizerError(`无可行编成（${mapId} 全局寻优）：必带舰与任务约束冲突：${lockConf.join('；')}。`, 422, 'NO_FEASIBLE_FLEET',
        { taskConstraints: compiled.raw, reasons: lockConf.map((r) => `必带舰与任务约束冲突：${r}`) });
    }
    const reasons = [];
    let lowLvHint = false;
    if (compiled.minShips != null && usable.length < compiled.minShips) reasons.push(`舰数 ≥${compiled.minShips}：可用舰只有 ${usable.length} 艘`);
    else if (minFleetSize > maxFleetSize) reasons.push(`舰数 ${minFleetSize}~${maxFleetSize} 无解`);
    const poolShips = [...lockedShips, ...buckets.flatMap((bk) => bk.ships)];
    for (const ct of compiled.counters) {
      if (ct.op === '<=') continue;
      const have = poolShips.filter(ct.match).length;
      if (have >= ct.n) continue;
      const r = FC.explainCounterShortfall(port, ct, have, poolShips, constraints, minLv);
      reasons.push(r.text);
      if (r.minLvFiltered) lowLvHint = true;
    }
    if (flagPred && !poolShips.some(flagPred)) { // (Wave 65: names the flagship candidates that were filtered out, and why)
      const r = FC.explainFlagShortfall(port, compiled, poolShips, constraints, minLv);
      reasons.push(r.text);
      if (r.minLvFiltered) lowLvHint = true;
    }
    if (reasons.length) throwTaskInfeasible(reasons, lowLvHint);
    dpCounters = compiled.counters.map((ct) => ({ op: ct.op, n: ct.n, match: ct.match }));
    if (flagPred) dpCounters.push({ op: '>=', n: 1, match: flagPred }); // flagshipTypes folded into the DP only here
    dpC0 = dpCounters.map((ct) => lockedShips.filter(ct.match).length);
    for (const ct of dpCounters) dpStates *= ct.n + 1;
    dpActive = dpStates <= FC.DP_STATE_CAP;
    dpFallback = !dpActive;
    for (const bk of buckets) bk.match = dpCounters.map((ct) => !!ct.match(bk.ships[0]));
  }
  const feasibleBySize = {};

  const rawSkeletons = [];
  const rawSkeletonKeys = new Set();
  // Wave 66 (geminireview §44): cap 15000 -> DEFAULT_MAX_RAW_SKELETONS (60000) and a new truncation scheme (below). The pre-66
  // scheme split the cap evenly over the fleet sizes (smallest first), filled k = 1, 2, ... in order and broke off when the
  // quota ran out, and withheld a light-fleet reserve it could not use: live 7-4 (14 buckets) stopped at 13000 of 15000 and
  // never enumerated a 6-ship skeleton with 6 distinct buckets (and missed 1DE + 1BBV + 1CA + 1CVL + 2DD among the k = 5 ones).
  const MAX_RAW_SKELETONS = constraints.maxRawSkeletons != null ? Math.max(100, Number(constraints.maxRawSkeletons)) : DEFAULT_MAX_RAW_SKELETONS;
  let truncatedSkeletons = false;
  let skeletonSpace = null; // (Wave 66: set only when the space exceeds the cap; a top-level result key, outside stats)
  const rawSkeletonStratum = []; // (Wave 66: "size_k" of each raw skeleton, for the census order)

  const pushSkeleton = (ships, stratum = null) => {
    // Enforce flagshipTypes constraint
    const out = ships.slice();
    if (taskActive) {
      // Wave 26: flagship = first ship satisfying flagshipTypes AND requireFlagShip; final constraint guard (never fails while
      // the constraint-aware DP is active; it is the filter of the S > DP_STATE_CAP fallback)
      if (flagPred) {
        const fIdx = out.findIndex(flagPred);
        if (fIdx < 0) return false;
        if (fIdx > 0) { const [fs] = out.splice(fIdx, 1); out.unshift(fs); }
      }
      if (!FC.fleetSatisfies(out, compiled).ok) return false;
    } else if (flagshipTypes.length > 0) {
      const fIdx = out.findIndex((s) => flagshipTypes.includes(s.stype));
      if (fIdx < 0) return false;
      if (fIdx > 0) { const [fs] = out.splice(fIdx, 1); out.unshift(fs); }
    }
    // Phase L (addendum L4 P3): the map's sortie restrictions (6-4 BB / CV <= 2); null on every other map
    if (fleetLimitPred && !fleetLimitPred(out)) { fleetLimitRejected++; return false; }
    const key = out.map((s) => s.rosterId).join(',');
    if (rawSkeletonKeys.has(key)) return false;
    rawSkeletonKeys.add(key);
    rawSkeletons.push({ ships: out, label: summarizeCompLabel(out) });
    rawSkeletonStratum.push(stratum ? `${stratum.sz}_${stratum.k}` : '');
    return true;
  };

  // Exact DP combo counter & deterministic unranker stratified by distinct bucket count k = 1..rem (P0-2 + P2-9).
  // Wave 66: one call per (bucket list, ships to add) returns the per-k counts (ways[k]) and unrankK(rank, k); the quota logic
  // moved to the caller. Wave 26: constraint-aware variant (dp[b][r][k][c], c = mixed-radix counter state, see fleetConstraints
  // createConstrainedEnumerator) while dpActive: counts, strata and sampling only ever see feasible combinations.
  const makeStrata = (bkList, rem) => {
    if (rem === 0) { // only the must-include ships
      const ok = !dpActive || (FC.fleetSatisfies(lockedShips, compiled, { checkFlag: false }).ok && (!flagPred || lockedShips.some(flagPred)));
      return { maxK: 0, ways: [ok ? 1 : 0], unrankK: () => lockedShips.slice() };
    }
    const B = bkList.length;
    if (B === 0) return { maxK: 0, ways: [0], unrankK: null };
    if (dpActive) {
      const en = FC.createConstrainedEnumerator(bkList.map((bk) => bk.ships.length), bkList.map((bk) => bk.match), rem, dpCounters, dpC0);
      const ways = [0];
      for (let k = 1; k <= en.maxK; k++) ways.push(en.total(k));
      const unrankK = (rank, k) => {
        const takes = en.unrank(rank, k);
        const ships = lockedShips.slice();
        takes.forEach((t, b) => { for (let i = 0; i < t; i++) ships.push(bkList[b].ships[i]); });
        return ships;
      };
      return { maxK: en.maxK, ways, unrankK };
    }
    const maxK = Math.min(B, rem);
    // dp[b][r][k] = number of combinations picking r ships from bkList[b..B-1] using EXACTLY k distinct buckets
    const dp = Array.from({ length: B + 1 }, () => Array.from({ length: rem + 1 }, () => new Array(maxK + 1).fill(0)));
    dp[B][0][0] = 1;
    for (let b = B - 1; b >= 0; b--) {
      const cap = Math.min(rem, bkList[b].ships.length);
      for (let r = 0; r <= rem; r++) {
        for (let k = 0; k <= maxK; k++) {
          let ways = dp[b + 1][r][k]; // take = 0
          if (k > 0) {
            const maxTake = Math.min(cap, r);
            for (let take = 1; take <= maxTake; take++) {
              ways += dp[b + 1][r - take][k - 1];
              if (ways > 1e12) { ways = 1e12; break; }
            }
          }
          dp[b][r][k] = ways;
        }
      }
    }
    const unrankK = (rank, targetK) => {
      let idx = rank;
      let r = rem;
      let kRem = targetK;
      const ships = lockedShips.slice();
      for (let b = 0; b < B && r > 0; b++) {
        const w0 = dp[b + 1][r][kRem];
        if (idx < w0) continue;
        idx -= w0;
        const maxTake = Math.min(r, bkList[b].ships.length);
        for (let take = 1; take <= maxTake; take++) {
          const w = kRem > 0 ? dp[b + 1][r - take][kRem - 1] : 0;
          if (idx < w) {
            for (let t = 0; t < take; t++) ships.push(bkList[b].ships[t]);
            r -= take;
            kRem -= 1;
            break;
          }
          idx -= w;
        }
      }
      return ships;
    };
    const ways = [0];
    for (let k = 1; k <= maxK; k++) ways.push(dp[0][rem][k]);
    return { maxK, ways, unrankK };
  };

  // Wave 66: fill `budget` skeletons from the strata (one stratum = fleet size x distinct-bucket count k). Each round water-fills
  // the remaining budget over the strata that still have untried combinations (small strata completely, the rest equal
  // shares; skeletonWaterFill), then takes every stratum's share in spread order (skeletonSpreadOrder: each prefix is spread
  // evenly over the stratum's ranks). Duplicates and rejected combinations (flagship / sortie limits) do not count, so their
  // share returns to the next round: no quota is lost, and no stratum is starved while the cap allows one per stratum.
  // Tries are capped at SKELETON_TRY_FACTOR x the cap: in the filter-only modes (task-constraint DP fallback, 6-4 sortie
  // limits) most combinations can be rejected, and a huge space must not be walked to the end (untried > 0 -> truncated).
  const fillStrata = (strata, budget) => {
    const live = strata.map((s) => ({ s, next: skeletonSpreadOrder(s.W), left: s.W }));
    let added = 0;
    let tries = 0;
    const maxTries = SKELETON_TRY_FACTOR * MAX_RAW_SKELETONS;
    while (budget - added > 0 && tries < maxTries) {
      const open = live.filter((x) => x.left > 0);
      if (!open.length) break;
      const share = skeletonWaterFill(budget - added, open.map((x) => x.left));
      open.forEach((x, i) => {
        let need = share[i];
        while (need > 0 && x.left > 0 && tries < maxTries) {
          const r = x.next();
          x.left--;
          tries++;
          if (r < 0) { x.left = 0; break; }
          if (pushSkeleton(x.s.st.unrankK(r, x.s.k), x.s)) { need--; added++; }
        }
      });
    }
    return { added, untried: live.reduce((a, x) => a + x.left, 0) };
  };

  if (constraints.fixedShips && constraints.fixedShips.length > 0) {
    rawSkeletons.push({ ships: (legacyFixedShips || constraints.fixedShips).slice(0, 6), label: '指定阵容' });
    rawSkeletonStratum.push('');
  } else if (fixedShipsR) {
    // Wave 26 fixed roster: one skeleton; the route census below still runs (routing-gear variant + bossReach for Stage 1E/2)
    rawSkeletons.push({ ships: fixedShipsR.slice(), label: '固定阵容' });
    rawSkeletonStratum.push('');
  } else {
    const sizeList = [];
    for (let sz = minFleetSize; sz <= maxFleetSize; sz++) {
      if (sz >= lockedShips.length) sizeList.push(sz);
    }
    const strataOf = (bkList) => {
      const out = [];
      for (const sz of sizeList) {
        const st = makeStrata(bkList, sz - lockedShips.length);
        for (let k = 0; k <= st.maxK; k++) if (st.ways[k] > 0) out.push({ sz, k, W: st.ways[k], st });
      }
      return out;
    };
    const mainStrata = strataOf(buckets);
    if (dpActive) {
      for (const sz of sizeList) feasibleBySize[sz] = 0;
      for (const s of mainStrata) feasibleBySize[s.sz] += s.W;
    }
    const totalWays = mainStrata.reduce((a, s) => a + s.W, 0);
    if (totalWays <= MAX_RAW_SKELETONS) {
      // the whole space, fleet size ascending, then k ascending, then rank (the order of an untruncated pre-66 run)
      for (const s of mainStrata) for (let r = 0; r < s.W; r++) pushSkeleton(s.st.unrankK(r, s.k), s);
    } else {
      // Light-fleet reserve first (all-light combinations, at most a quarter of the cap; usually a few hundred, all of them),
      // then the rest of the cap over every stratum. The light skeletons are found again there as duplicates and not counted.
      const LIGHT_STYPES = new Set([STYPE.DE, STYPE.DD, STYPE.CL, STYPE.CLT, STYPE.CT, STYPE.CVL, STYPE.AV, STYPE.SS, STYPE.SSV]);
      const lightBuckets = buckets.filter((bk) => LIGHT_STYPES.has(bk.stype));
      let lightAdded = 0;
      if (lightBuckets.length > 0 && lightBuckets.length < buckets.length) {
        lightAdded = fillStrata(strataOf(lightBuckets), Math.floor(MAX_RAW_SKELETONS / 4)).added;
      }
      const f = fillStrata(mainStrata, MAX_RAW_SKELETONS - lightAdded);
      truncatedSkeletons = f.untried > 0;
      const per = {};
      rawSkeletonStratum.forEach((t) => { per[t] = (per[t] || 0) + 1; });
      skeletonSpace = {
        cap: MAX_RAW_SKELETONS, ways: totalWays, enumerated: rawSkeletons.length, lightReserve: lightAdded,
        strata: mainStrata.map((s) => ({ size: s.sz, k: s.k, ways: s.W, enumerated: per[`${s.sz}_${s.k}`] || 0 })),
      };
    }
    if (taskActive && !rawSkeletons.length) {
      const feasible = Object.values(feasibleBySize).reduce((a, b) => a + b, 0);
      if (dpFallback && truncatedSkeletons) {
        // filter-only fallback over a truncated sample: no proof that the constraints are impossible
        throw optimizerError(
          `无可行编成（${mapId} 全局寻优）：约束过多导致枚举截断，未找到可行骨架；可放宽约束或增大 maxRawSkeletons（任务约束: ${compiled.text}）。`,
          422, 'NO_FEASIBLE_FLEET', { taskConstraints: compiled.raw, reasons: ['约束过多导致枚举截断，未找到可行骨架'], dpFallback: true }
        );
      }
      if (!dpActive || feasible === 0) {
        throwTaskInfeasible([`可用舰在 ${minFleetSize}~${maxFleetSize} 艘范围内组不出同时满足 ${compiled.text} 的编成（各项单独可满足，组合后无解）`]);
      }
    }
  }

  // Wave 28: --require-equip feasibility of each skeleton (optimistic greedy check); nothing left -> 422
  const rulesGate = reqRules ? (c) => {
    let shipsM;
    try { shipsM = materializeCandidate(c, pool); } catch (_) { return false; }
    return ER.countReq(shipsM, reqRules).ok;
  } : null;
  if (reqRules && rawSkeletons.length) {
    const chk = ER.makeSkeletonChecker(pool, reqRules);
    let lastReasons = null;
    for (let i = rawSkeletons.length - 1; i >= 0; i--) {
      const r = chk(rawSkeletons[i].ships);
      if (!r.ok) { lastReasons = r.reasons; rawSkeletons.splice(i, 1); rawSkeletonStratum.splice(i, 1); equipRuleStats.pruned++; }
    }
    if (!rawSkeletons.length) {
      const why = (lastReasons || []).map((x) => `${x.text}（仓库可用 ${x.available}/${x.poolTotal} 件，可装备的舰 ${x.capableShips} 艘${x.needShips > 1 ? `，需分散到 ${x.needShips} 艘` : ''}）`).join('；');
      throw optimizerError(`无可行编成（${mapId} 全局寻优）：装备约束无法满足 —— ${why || ER.infeasibleText(reqRules, pool)}${isFixedRoster ? '。固定阵容可改用较小的 --fish-gear / --require-equip 数量' : ''}。`, 422, 'NO_FEASIBLE_FLEET',
        { reasons: (lastReasons || []).map((x) => x.text), equipRules: equipRules.text });
    }
  }

  // ---- Wave 115 (constraints.polishSwapKit; side group 'swapKit' of the union polish): a hull swapped in with its own kit ----
  // The polish's hull swaps keep the outgoing ship's items or re-equip the new hull from the free items only, and the crossover
  // candidates need a TOP plan that already holds the hull. A step such as 摩耶改 -> 妙高改 with 20.3cm(3号) / 20.3cm / OS2U / 三式弾
  // where the 三式弾 comes from 伊勢改, which takes 龍田改's rocket, which takes a free mortar (live 7-5-2, +1.81pp boss S; as flagship
  // +2.81) is none of these: whether a run found it depended on the seed (boss S 4.6 .. 8.8 over eight seeds).
  // swapKitGen(W): for a hull h replacing ship s at position j, h is equipped by the single-ship role re-equip
  // (equipSingleShipFromPool) as if every item of the fleet were free -- it takes what its role wants, teammates' items included.
  // A teammate that loses an item gets the emptied slot back-filled: on an installation map first by the fleet's
  // anti-installation re-distribution over the anti-installation slots + the emptied slots (aiFleetVariant with 三式弾, then up to
  // two relay steps: an emptied slot takes a teammate's anti-installation item, the teammate refills from the free items), then
  // any slot still empty with the best free item of the taken item's family (else of any kind, EA.genericKindScore).
  // Hulls (SWAP_KIT): per position, the first `sameBucket` free hulls of the ship's own bucket and, of every bucket of the same
  // role class (SWAP_CLASS), the first `perBucket` by the map's ship score plus the first `perNight` by night value (firepower +
  // torpedo x the night cut-in base term; not carriers / submarines); the first `maxPairs` pairs, own bucket first, then by ship
  // score gain. Variants per pair: h in s's place; with >= 2 torpedoes also h with its night auxiliary (nightAuxMoves: lookout /
  // searchlight) and each of these with the free torpedo type that is best by torpedo + firepower + armour + evasion + accuracy
  // (live 5-1, 龍田改 -> 雪風改: 533mm quintuple x2 + lookout +1.73pp against +1.01 with the role kit's oxygen torpedoes -- the
  // armour / evasion buy survival to the boss, reach 62.6 -> 63.4); and h as flagship when it has more HP than the flagship.
  let swapKitAiTargets;
  const swapKitTargets = () => {
    if (swapKitAiTargets !== undefined) return swapKitAiTargets;
    swapKitAiTargets = features.hasInstallation && !features.isPureASWMap ? (features.aiTargets || AI.installTargets(mapDef, { hqLevel, gaugePhase, gaugeLeft, ...(features.aiTargetNodes ? { nodes: features.aiTargetNodes } : {}) })) : null;
    if (swapKitAiTargets && !swapKitAiTargets.list.length) swapKitAiTargets = null;
    return swapKitAiTargets;
  };
  const swapKitScoreOf = (sh) => shipScore(sh, features.isPureASWMap, features.aswCtx, features.scoreOpts);
  const swapKitEquip = (c0, j) => {
    const blank = cloneCandidate(c0);
    blank.slots.forEach((sl) => { sl.equipIds = sl.equipIds.map(() => null); sl.exEquipPoolId = null; sl.exEquipAdded = false; });
    equipSingleShipFromPool(blank, j, pool, mapDef, hqLevel, features, gaugePhase, equipRules, gaugeLeft);
    const kit = blank.slots[j];
    const c = cloneCandidate(c0);
    c.slots[j].equipIds = kit.equipIds.slice();
    c.slots[j].exEquipPoolId = kit.exEquipPoolId != null ? kit.exEquipPoolId : null;
    c.slots[j].exEquipAdded = !!kit.exEquipAdded;
    const taken = new Set([...kit.equipIds, kit.exEquipPoolId].filter((p) => p != null));
    const emptied = new Map(); // si -> [k]
    const famOf = new Map(); // 'si:k' -> family of the taken item
    c.slots.forEach((sl, i) => {
      if (i === j) return;
      sl.equipIds.forEach((p, k) => { if (p != null && taken.has(p)) { (emptied.get(i) || emptied.set(i, []).get(i)).push(k); famOf.set(`${i}:${k}`, releasedFamily(pool[p])); sl.equipIds[k] = null; } });
      if (sl.exEquipPoolId != null && taken.has(sl.exEquipPoolId)) { sl.exEquipPoolId = null; sl.exEquipAdded = false; }
    });
    if (!emptied.size) return { cand: c, robbed: 0 };
    const tg = swapKitTargets();
    if (tg) {
      const fl = aiFleetVariant(c, pool, { targets: tg, exJoint: !!features.exJoint, noLC: !!features.checksDaihatsu, shell: true, extraSlots: emptied });
      if (fl) for (let i = 0; i < c.slots.length; i++) c.slots[i].equipIds = fl.cand.slots[i].equipIds.slice();
      // relay: an emptied slot takes a teammate's anti-installation item; the teammate refills from the free items (best by value)
      const aiOk = (e) => !!e && AI.isAiItem(e) && !(features.checksDaihatsu && (e.type2 === ETYPE.LANDING_CRAFT || e.type2 === ETYPE.AMP_TANK));
      const valOf = (i) => { const sl = c.slots[i]; if (isCarrier(sl.ship) || EA.SUB_STYPES.has(sl.ship.stype)) return 0; return AI.aiValue(sl.ship, sl.equipIds.map((p) => (p != null ? pool[p] : null)), candExItem(sl, pool, !!features.exJoint), tg); };
      for (let round = 0; round < 2; round++) {
        let best = null;
        const used0 = getUsedPoolIds(c);
        for (const [i, ks] of emptied) for (const k of ks) {
          if (c.slots[i].equipIds[k] != null) continue;
          const shI = c.slots[i].ship;
          for (let a = 0; a < c.slots.length; a++) {
            if (a === i || a === j) continue;
            const slA = c.slots[a];
            slA.equipIds.forEach((pa, q) => {
              const e = pa != null ? pool[pa] : null;
              if (!aiOk(e) || !canEquipInSlot(shI, e, k)) return;
              const v0 = valOf(i) + valOf(a);
              c.slots[i].equipIds[k] = pa;
              slA.equipIds[q] = null;
              const usedM = new Set(used0);
              let refill = -1, rv = -Infinity;
              for (let p = 0; p < pool.length; p++) {
                if (usedM.has(p) || !aiOk(pool[p]) || !canEquipInSlot(slA.ship, pool[p], q)) continue;
                slA.equipIds[q] = p;
                const v = valOf(a);
                if (v > rv) { rv = v; refill = p; }
              }
              slA.equipIds[q] = refill >= 0 ? refill : null;
              const v1 = valOf(i) + valOf(a);
              if (v1 > v0 + 1e-9 && (!best || v1 - v0 > best.gain)) best = { i, k, a, q, pa, refill, gain: v1 - v0 };
              slA.equipIds[q] = pa;
              c.slots[i].equipIds[k] = null;
            });
          }
        }
        if (!best) break;
        c.slots[best.i].equipIds[best.k] = best.pa;
        c.slots[best.a].equipIds[best.q] = best.refill >= 0 ? best.refill : null;
        if (best.refill < 0) { (emptied.get(best.a) || emptied.set(best.a, []).get(best.a)).push(best.q); famOf.set(`${best.a}:${best.q}`, releasedFamily(pool[best.pa])); }
      }
    }
    const used = getUsedPoolIds(c);
    for (const [i, ks] of emptied) {
      const sh = c.slots[i].ship;
      for (const k of ks) {
        if (c.slots[i].equipIds[k] != null) continue;
        const fam = famOf.get(`${i}:${k}`);
        let p = findBestUnused(pool, used, sh, (e) => releasedFamily(e) === fam, (e) => EA.genericKindScore(sh, e), k);
        if (p < 0) p = findBestUnused(pool, used, sh, () => true, (e) => EA.genericKindScore(sh, e), k);
        if (p >= 0) { c.slots[i].equipIds[k] = p; used.add(p); }
      }
    }
    return { cand: c, robbed: [...emptied.values()].reduce((t, a) => t + a.length, 0) };
  };
  const swapKitLegal = (c) => {
    if (!legalizeCandidateSlots(c, pool) || candHasDuplicatePoolIds(c)) return false;
    // (every item allowed in its slot: legalizeCandidateSlots checks only the hulls with per-slot restrictions -- kitExchangeGen moved
    // 神通改二's 20.3cm(3号) / 15.2cm onto 雪風改, a destroyer, found by the §98 benchmark on live 3-2; and the ex item allowed there)
    for (const sl of c.slots) {
      if (sl.equipIds.some((p, k) => p != null && !canEquipInSlot(sl.ship, pool[p], k))) return false;
      if (sl.exEquipPoolId != null && sl.exEquipAdded && !EA.exItemAllowed(sl.ship, pool[sl.exEquipPoolId], features.exCtx || {})) return false;
    }
    const sh = c.slots.map((sl) => sl.ship);
    if (new Set(sh.map(shipIdentityKey)).size !== sh.length) return false;
    return (!compiled || FC.fleetSatisfies(sh, compiled).ok) && holdsLocked(sh) && holdsFixed(sh) && (!fleetLimitPred || fleetLimitPred(sh)) && (!rulesGate || rulesGate(c));
  };
  const swapKitGen = (W, opts = {}) => {
    const P = { ...SWAP_KIT, ...opts };
    const inFleet = new Set(W.slots.map((sl) => shipIdentityKey(sl.ship)));
    const pairs = [];
    W.slots.forEach((sl, j) => {
      if (lockedIds.has(sl.ship.rosterId)) return;
      const s0 = swapKitScoreOf(sl.ship);
      for (const bk of buckets) {
        const same = bk.key === bucketKey(sl.ship);
        if (!same && swapClass(bk.stype) !== swapClass(sl.ship.stype)) continue;
        if (j === 0 && flagshipTypes.length > 0 && !flagshipTypes.includes(bk.stype)) continue;
        const free = bk.ships.filter((h) => !inFleet.has(shipIdentityKey(h)));
        const pick = free.slice(0, same ? P.sameBucket : P.perBucket);
        if (P.perNight && !['cv', 'ss'].includes(swapClass(bk.stype))) for (const h of free.slice().sort((a, b) => swapNightValue(b) - swapNightValue(a)).slice(0, P.perNight)) if (!pick.includes(h)) pick.push(h);
        const byShipScore = new Set(free.slice(0, same ? P.sameBucket : P.perBucket));
        for (const h of pick) pairs.push({ j, h, gain: swapKitScoreOf(h) - s0, same, byNight: !byShipScore.has(h) });
      }
    });
    pairs.sort((a, b) => (b.same - a.same) || b.gain - a.gain);
    const out = [];
    for (const pr of pairs.slice(0, P.maxPairs)) {
      const c0 = cloneCandidate(W);
      const sOut = c0.slots[pr.j].ship;
      c0.slots[pr.j].ship = pr.h;
      const r = swapKitEquip(c0, pr.j);
      const desc = `终选换船配装:${sOut.name}→${pr.h.name}`;
      if (swapKitLegal(r.cand)) out.push({ cand: r.cand, desc, pair: pr, robbed: r.robbed });
      // a torpedo cut-in kit (>= 2 torpedoes) also with its night auxiliary (nightAuxMoves on the swap-in hull: lookout / searchlight)
      const nTorp = r.cand.slots[pr.j].equipIds.filter((p) => p != null && (pool[p].type2 === ETYPE.TORPEDO || pool[p].type2 === ETYPE.SS_TORP)).length;
      if (nTorp >= 2) {
        const kits = [{ cand: r.cand, desc }];
        let m = 0;
        for (const mv of nightAuxMoves(r.cand, pool)) { if (mv.si !== `na${pr.j}` || m >= 2) continue; if (swapKitLegal(mv.cand)) { const x = { cand: mv.cand, desc: `${desc}+${mv.desc.replace(/^终选/, '')}` }; out.push({ ...x, pair: pr, robbed: r.robbed }); kits.push(x); m++; } }
        // the same kits with the torpedoes of the free type that is best by total combat stats
        if (P.torpType) {
          const isT = (e) => e && (e.type2 === ETYPE.TORPEDO || e.type2 === ETYPE.SS_TORP);
          const tot = (e) => (e.torp || 0) + (e.fp || 0) + (e.armor || 0) + (e.eva || 0) + (e.acc || 0);
          for (const k0 of kits) {
            const sl = k0.cand.slots[pr.j];
            const tk = sl.equipIds.map((p, k) => (p != null && isT(pool[p]) ? k : -1)).filter((k) => k >= 0);
            if (tk.length < 2) continue;
            const used = getUsedPoolIds(k0.cand);
            for (const k of tk) used.delete(sl.equipIds[k]);
            const byType = new Map();
            for (let p = 0; p < pool.length; p++) if (!used.has(p) && isT(pool[p]) && tk.every((k) => canEquipInSlot(pr.h, pool[p], k))) (byType.get(pool[p].id) || byType.set(pool[p].id, []).get(pool[p].id)).push(p);
            const types = [...byType.entries()].filter(([, ps]) => ps.length >= tk.length).sort((a, b) => tot(pool[b[1][0]]) - tot(pool[a[1][0]]) || (pool[b[1][0]].torp || 0) - (pool[a[1][0]].torp || 0));
            if (!types.length) continue;
            const [tid, ps] = types[0];
            if (tk.every((k) => pool[sl.equipIds[k]].id === tid)) continue;
            const c2 = cloneCandidate(k0.cand);
            tk.forEach((k, i) => { c2.slots[pr.j].equipIds[k] = ps[i]; });
            if (swapKitLegal(c2)) out.push({ cand: c2, desc: `${k0.desc}+鱼雷:${pool[ps[0]].name}`, pair: pr, robbed: r.robbed });
          }
        }
      }
      const canFlag = P.flag && pr.j !== 0 && !lockOrder && (!flagshipTypes.length || flagshipTypes.includes(pr.h.stype)) && (pr.h.maxHp || pr.h.hp || 0) > (W.slots[0].ship.maxHp || W.slots[0].ship.hp || 0);
      if (canFlag) {
        const c1 = cloneCandidate(r.cand);
        const [m] = c1.slots.splice(pr.j, 1);
        c1.slots.unshift(m);
        refreshArLoadout(c1, pool, mapDef, hqLevel, features, gaugePhase, gaugeLeft);
        if (swapKitLegal(c1)) out.push({ cand: c1, desc: `${desc}(旗舰)`, pair: pr, robbed: r.robbed, flag: true });
      }
    }
    return out;
  };
  // ---- Wave 116 generators (comments at CROSS_BUCKET / KIT_EXCHANGE / SURPLUS_FILL / AI_CONCENTRATE) ----
  const crossBucketWhirl = new Set(Object.entries(mapDef.nodes || {}).filter(([, v]) => v && v.type === 'whirlpool').map(([k]) => k));
  const crossBucketGen = (W, curEval = null) => {
    const out = [];
    const inFleet = new Set(W.slots.map((sl) => shipIdentityKey(sl.ship)));
    W.slots.forEach((sl, j) => {
      if (lockedIds.has(sl.ship.rosterId)) return;
      const own = bucketKey(sl.ship);
      for (const bk of buckets) {
        if (bk.key === own) continue;
        if (j === 0 && flagshipTypes.length > 0 && !flagshipTypes.includes(bk.stype)) continue;
        for (const h of bk.ships.filter((x) => !inFleet.has(shipIdentityKey(x))).slice(0, CROSS_BUCKET.perBucket)) {
          const c = cloneCandidate(W);
          c.slots[j].ship = h;
          equipSingleShipFromPool(c, j, pool, mapDef, hqLevel, features, gaugePhase, equipRules, gaugeLeft);
          if (tpCtx) injectTpGear(c, pool, candTpStatic(W, pool), tpCtxFor(c));
          const vs = [c];
          if (crossBucketWhirl.size && constraints.stage3KeepRadar !== false && curEval) { // (Stage 3's radar-kept variant on whirlpool routes)
            let share = 0;
            for (const p of curEval.topPaths || []) if (String(p.path).split('-').some((nd) => crossBucketWhirl.has(nd))) share += p.rate;
            const before = W.slots.filter((x) => slotIsRadarShip(x, pool)).length;
            if (share >= 20 && c.slots.filter((x) => slotIsRadarShip(x, pool)).length < before) {
              const alt = cloneCandidate(c);
              if (restoreRadarShips(alt, pool, j, before)) { if (equipRules && equipRules.require) ER.repairCandidate(alt, pool, equipRules.require); vs.unshift(alt); }
            }
          }
          for (const v of vs) if (swapKitLegal(v)) out.push({ cand: v, desc: `终选跨舰种:${sl.ship.name}→${h.name}${v !== c ? '(保留电探)' : ''}` });
        }
      }
    });
    return out;
  };
  const kitExchangeGen = (W, seenPairs = null) => {
    const out = [];
    const seen = new Set([candidateSignature(W, pool)]);
    const isW = (p) => p != null && KIT_EXCHANGE.weaponT2.includes(pool[p].type2);
    const loadSig = (sl) => `${sl.ship.rosterId}:${sl.equipIds.map((p) => (p != null ? `${pool[p].id}.${pool[p].lv || 0}` : '_')).join(',')}`;
    const max = KIT_EXCHANGE.maxPerPlan;
    for (let a = 0; a < W.slots.length && out.length < max; a++) for (let b = a + 1; b < W.slots.length && out.length < max; b++) {
      const A = W.slots[a], B = W.slots[b];
      if (lockedIds.has(A.ship.rosterId) || lockedIds.has(B.ship.rosterId)) continue;
      if (swapClass(A.ship.stype) !== swapClass(B.ship.stype) || swapClass(A.ship.stype) === 'cv') continue;
      if (seenPairs) { const pk = [loadSig(A), loadSig(B)].sort().join('|'); if (seenPairs.has(pk)) continue; seenPairs.add(pk); }
      const mk = (fn, tag) => {
        const c = cloneCandidate(W);
        fn(c.slots[a], c.slots[b]);
        const sg = candidateSignature(c, pool);
        if (seen.has(sg) || !swapKitLegal(c)) return;
        seen.add(sg);
        out.push({ cand: c, desc: `终选${tag}:${A.ship.name}⇄${B.ship.name}` });
      };
      mk((x, y) => { // whole main loadout
        const ex = x.equipIds.slice(), ey = y.equipIds.slice();
        x.equipIds = ey.slice(0, x.equipIds.length); y.equipIds = ex.slice(0, y.equipIds.length);
        while (x.equipIds.length < ex.length) x.equipIds.push(null);
        while (y.equipIds.length < ey.length) y.equipIds.push(null);
      }, '整套换装');
      mk((x, y) => { // the weapons, k-th for k-th
        const ix = x.equipIds.map((p, k) => (isW(p) ? k : -1)).filter((k) => k >= 0), iy = y.equipIds.map((p, k) => (isW(p) ? k : -1)).filter((k) => k >= 0);
        for (let j = 0; j < Math.min(ix.length, iy.length); j++) [x.equipIds[ix[j]], y.equipIds[iy[j]]] = [y.equipIds[iy[j]], x.equipIds[ix[j]]];
      }, '武装换装');
      if (!lockOrder && (a !== 0 || !flagshipTypes.length || flagshipTypes.includes(B.ship.stype))) { // (never under --lock-order; a new flagship keeps flagshipTypes)
        mk((x, y) => { const t = x.ship; x.ship = y.ship; y.ship = t; }, '换位换装'); // (positions trade, the loadouts stay)
      }
    }
    return out.slice(0, max);
  };
  const aiConcTargets = () => (features.hasInstallation && !features.isPureASWMap && objective !== 'tp'
    ? (features.aiTargets || AI.installTargets(mapDef, { hqLevel, gaugePhase, gaugeLeft, ...(features.aiTargetNodes ? { nodes: features.aiTargetNodes } : {}) })) : null);
  const aiConcExcluded = (sh) => isCarrier(sh) || EA.SUB_STYPES.has(sh.stype) || EA.AUX_FALLBACK_STYPES.has(sh.stype);
  const surplusSig = (sh, items) => { // (the ship's attack types; a slot is surplus when emptying it leaves them as they are)
    const n = (p) => items.filter((e) => e && p(e)).length;
    const main = n((e) => e.type2 === ETYPE.SMALL_GUN || e.type2 === ETYPE.MEDIUM_GUN || e.type2 === ETYPE.LARGE_GUN);
    const sec = n((e) => e.type2 === ETYPE.SECONDARY_GUN), torp = n((e) => e.type2 === ETYPE.TORPEDO || e.type2 === ETYPE.SS_TORP);
    const surf = n((e) => isRadar(e) && (e.los || 0) >= 5), look = n((e) => e.type2 === ETYPE.LOOKOUT), tsl = n((e) => e.id === TORP_SQD_LOOKOUT_ID), drum = n((e) => e.type2 === ETYPE.DRUM);
    const spot = items.some((e) => e && (e.type2 === ETYPE.SEAPLANE_RECON || e.type2 === ETYPE.SEAPLANE_BOMBER));
    const dd = sh.stype === STYPE.DD ? [main >= 1 && torp >= 1 && surf >= 1, torp >= 1 && look >= 1 && surf >= 1, torp >= 2 && tsl >= 1, torp >= 1 && tsl >= 1 && drum >= 1].map(Number).join('') : '';
    const day = spot ? [main >= 2, main >= 1 && sec >= 1, main >= 1 && sec >= 1 && n(isRadar) >= 1, main >= 1 && n((e) => e.type2 === ETYPE.AP_SHELL) >= 1].map(Number).join('') : '';
    return `${classifyNightAttack(main, sec, torp)}|${dd}|${day}`;
  };
  const surplusFillGen = (W) => {
    const out = [];
    const used = getUsedPoolIds(W);
    const free = [];
    for (let pid = 0; pid < pool.length; pid++) {
      if (used.has(pid)) continue;
      const e = pool[pid];
      if (!e || AI.isAiItem(e) || TR.isTpItem(e) || isAnyPlane(e) || SURPLUS_FILL.weaponT2.includes(e.type2)) continue;
      if (!(EA.stage3SlotClass(e) || e.type2 === ETYPE.LOOKOUT)) continue;
      free.push(pid);
    }
    W.slots.forEach((sl, si) => {
      const sh = sl.ship;
      if (isCarrier(sh)) return;
      const items = sl.equipIds.map((p) => (p != null ? pool[p] : null));
      const sig0 = surplusSig(sh, items);
      sl.equipIds.forEach((p, k) => {
        const e = p != null ? pool[p] : null;
        const loneAi = !!e && AI.isAiItem(e) && !TR.isTpItem(e) && (() => { const F = AI_CONC_FAMILIES.find((x) => x.p(e)); return !!F && items.filter((y) => y && F.p(y)).length === 1; })();
        if (e && !SURPLUS_FILL.weaponT2.includes(e.type2) && !loneAi) return;
        const it2 = items.slice();
        it2[k] = null;
        if (surplusSig(sh, it2) !== sig0) return;
        const byFam = new Map();
        for (const pid of free) {
          const r = pool[pid];
          if (!canEquipInSlot(sh, r, k)) continue;
          const fam = releasedFamily(r);
          const v = EA.commonValue(sh, k, r, {});
          const cur = byFam.get(fam);
          if (!cur || v > cur.v) byFam.set(fam, { pid, v });
        }
        for (const { pid } of byFam.values()) {
          const c = cloneCandidate(W);
          c.slots[si].equipIds[k] = pid;
          if (!swapKitLegal(c)) continue;
          out.push({ cand: c, desc: `终选空余格:${sh.name}格${k + 1}→${pool[pid].name}` });
        }
      });
    });
    return out;
  };
  const aiConcRoleFill = (sh, k, usedC, planeSlot) => { // (the role refill: best free item of the Stage 3 classes + lookouts)
    let bp = -1, bv = -Infinity;
    for (let pid = 0; pid < pool.length; pid++) {
      if (usedC.has(pid)) continue;
      const e = pool[pid];
      if (!e || AI.isAiItem(e) || TR.isTpItem(e) || !(EA.stage3SlotClass(e) || e.type2 === ETYPE.LOOKOUT)) continue;
      if (isAnyPlane(e) && !planeSlot) continue;
      if (!canEquipInSlot(sh, e, k)) continue;
      const v = EA.genericKindScore(sh, e);
      if (v > bv) { bv = v; bp = pid; }
    }
    return bp;
  };
  const aiConcGen = (W) => {
    const tg = aiConcTargets();
    if (!tg || !tg.list.length) return [];
    const out = [];
    const seenK = new Set([candidateSignature(W, pool)]);
    const used0 = getUsedPoolIds(W);
    for (const F of AI_CONC_FAMILIES) {
      const free = [];
      const held = [];
      for (let pid = 0; pid < pool.length; pid++) if (!used0.has(pid) && pool[pid] && F.p(pool[pid])) free.push(pid);
      W.slots.forEach((sl, si) => sl.equipIds.forEach((p, k) => { if (p != null && F.p(pool[p])) held.push({ si, k, pid: p }); }));
      const total = free.length + held.length;
      if (total < AI_CONCENTRATE.minCopies) continue;
      W.slots.forEach((sl, r) => {
        const sh = sl.ship;
        if (aiConcExcluded(sh)) return;
        const anyF = [...free, ...held.map((h) => h.pid)].map((p) => pool[p]);
        const legal = sl.equipIds.map((_, k) => k).filter((k) => anyF.some((e) => canEquipInSlot(sh, e, k)));
        const own = legal.filter((k) => sl.equipIds[k] != null && F.p(pool[sl.equipIds[k]]));
        const others = legal.filter((k) => !own.includes(k)).sort((a, b) => {
          const va = sl.equipIds[a] != null ? EA.genericKindScore(sh, pool[sl.equipIds[a]]) : -1e9, vb = sl.equipIds[b] != null ? EA.genericKindScore(sh, pool[sl.equipIds[b]]) : -1e9;
          return va - vb || a - b;
        });
        for (let n = Math.max(AI_CONCENTRATE.minCopies, own.length + 1); n <= Math.min(total, legal.length); n++) {
          const need = n - own.length;
          if (need > others.length) break;
          const choices = [others.slice(0, need)];
          for (let x = 1; x < AI_CONCENTRATE.receiverChoices && others.length > need - 1 + x; x++) choices.push([...others.slice(0, need - 1), others[need - 1 + x]]);
          for (const slotsR of choices) {
            const c = cloneCandidate(W);
            const usedC = getUsedPoolIds(c);
            const displaced = slotsR.map((k) => c.slots[r].equipIds[k]).filter((p) => p != null);
            for (const k of slotsR) { const p = c.slots[r].equipIds[k]; if (p != null) usedC.delete(p); c.slots[r].equipIds[k] = null; }
            const freeNow = free.filter((p) => !usedC.has(p)).sort((a, b) => EA.genericKindScore(sh, pool[b]) - EA.genericKindScore(sh, pool[a]) || a - b);
            const cnt = new Map();
            held.forEach((h) => { if (h.si !== r) cnt.set(h.si, (cnt.get(h.si) || 0) + 1); });
            const donors = held.filter((h) => h.si !== r).sort((a, b) => cnt.get(a.si) - cnt.get(b.si) || a.si - b.si || a.k - b.k);
            const emptied = [];
            let ok = true;
            for (const k of slotsR) {
              let pid = freeNow.find((p) => !usedC.has(p) && canEquipInSlot(sh, pool[p], k));
              if (pid == null) {
                const d = donors.find((h) => c.slots[h.si].equipIds[h.k] === h.pid && canEquipInSlot(sh, pool[h.pid], k));
                if (!d) { ok = false; break; }
                pid = d.pid;
                c.slots[d.si].equipIds[d.k] = null;
                emptied.push({ si: d.si, k: d.k });
              }
              c.slots[r].equipIds[k] = pid;
              usedC.add(pid);
            }
            if (!ok) continue;
            for (const em of emptied) { // (donor back-fill: a displaced item of the receiver, the family, the role)
              const dsh = c.slots[em.si].ship;
              const planeSlot = ((dsh.slotPlanes || [])[em.k] || 0) > 0;
              let bp = -1, bv = 0;
              for (const p of displaced) {
                if (usedC.has(p) || !canEquipInSlot(dsh, pool[p], em.k) || (isAnyPlane(pool[p]) && !planeSlot)) continue;
                const v = EA.genericKindScore(dsh, pool[p]);
                if (v > bv) { bv = v; bp = p; }
              }
              if (bp < 0) for (let p = 0; p < pool.length; p++) { if (usedC.has(p) || !pool[p] || !F.p(pool[p]) || !canEquipInSlot(dsh, pool[p], em.k)) continue; bp = p; break; }
              if (bp < 0) bp = aiConcRoleFill(dsh, em.k, usedC, planeSlot);
              if (bp >= 0) { c.slots[em.si].equipIds[em.k] = bp; usedC.add(bp); }
            }
            if (!swapKitLegal(c)) continue;
            const sg = candidateSignature(c, pool);
            if (seenK.has(sg)) continue;
            seenK.add(sg);
            out.push({ cand: c, desc: `终选对陆集中:${sh.name}×${n} ${F.key}(格${slotsR.map((k) => k + 1).join('/')})` });
          }
        }
      });
    }
    return out;
  };
  // ---- Block 9 B: roleRedoGen (side group 'roleRedo', POLISH_SIDE_ROLE_REDO: the comment there) ----
  const roleSeaplaneScore = (e) => (e.bomb || 0) * 2 + (e.aa || 0) * 4 + (e.alv || 0) * 5 + (e.lv || 0) * 0.5;
  const roleAviationKit = (W, si) => { // (aviation battleship / cruiser: her two best main guns, seaplane bombers in the other plane slots)
    const sl = W.slots[si], sh = sl.ship;
    if (sh.stype !== STYPE.BBV && sh.stype !== STYPE.CAV) return null;
    const planeK = sl.equipIds.map((_, k) => k).filter((k) => ((sh.slotPlanes || [])[k] || 0) > 0);
    if (planeK.length < 3) return null;
    const gunT2 = sh.stype === STYPE.BBV ? ETYPE.LARGE_GUN : ETYPE.MEDIUM_GUN;
    const c = cloneCandidate(W);
    const ids = c.slots[si].equipIds;
    const used = getUsedPoolIds(c);
    for (const p of ids) if (p != null) used.delete(p);
    const own = ids.filter((p) => p != null);
    const guns = [...own, ...[...Array(pool.length).keys()].filter((p) => !used.has(p) && !own.includes(p))]
      .filter((p) => pool[p] && pool[p].type2 === gunT2).sort((a, b) => EA.genericKindScore(sh, pool[b]) - EA.genericKindScore(sh, pool[a]) || a - b);
    const gunK = planeK.slice(0, 2);
    const seaK = planeK.slice(2);
    const take = new Set();
    const next = ids.slice().map(() => null);
    for (const k of gunK) { const p = guns.find((q) => !take.has(q) && canEquipInSlot(sh, pool[q], k)); if (p == null) return null; next[k] = p; take.add(p); }
    const bombers = [...own, ...[...Array(pool.length).keys()].filter((p) => !used.has(p) && !own.includes(p))]
      .filter((p) => pool[p] && pool[p].type2 === ETYPE.SEAPLANE_BOMBER).sort((a, b) => roleSeaplaneScore(pool[b]) - roleSeaplaneScore(pool[a]) || a - b);
    let nb = 0;
    for (const k of seaK) { const p = bombers.find((q) => !take.has(q) && canEquipInSlot(sh, pool[q], k)); if (p != null) { next[k] = p; take.add(p); nb++; } }
    if (nb < 2) return null;
    ids.forEach((p, k) => { if (next[k] == null && p != null && !take.has(p) && !planeK.includes(k)) { next[k] = p; take.add(p); } }); // (non-plane slots keep theirs)
    c.slots[si].equipIds = next;
    return c;
  };
  // the teammate slots a released item may go to, by EA.genericKindScore gain: a slot of the same family (another copy excluded),
  // then (when the teammate holds none of its family) an auxiliary item's slot -- whatever the static gain: it ranks 21号 above the
  // type 3 shell on 妙高改 and SK above SG on 摩耶改, the simulation the other way round (big 3-5)
  const roleRecipients = (c, si, p) => {
    const e = pool[p], fam = releasedFamily(e);
    const same = [], cross = [];
    c.slots.forEach((t, ti) => {
      if (ti === si || isCarrier(t.ship) || EA.SUB_STYPES.has(t.ship.stype)) return;
      const hasFam = t.equipIds.some((q) => q != null && releasedFamily(pool[q]) === fam);
      t.equipIds.forEach((q, k) => {
        if (!canEquipInSlot(t.ship, e, k) || (isAnyPlane(e) && !(((t.ship.slotPlanes || [])[k] || 0) > 0))) return;
        const cur = q != null ? pool[q] : null;
        if (cur && (TR.isTpItem(cur) || RADAR_MOVE_PROTECT_T2.has(cur.type2) || AI.isAiItem(cur))) return;
        const gain = EA.genericKindScore(t.ship, e) - (cur ? EA.genericKindScore(t.ship, cur) : 0);
        if (!cur || releasedFamily(cur) === fam) { if (!cur || !sameItem(cur, e)) same.push({ ti, k, gain }); }
        else if (!hasFam && ROLE_AUX_T2.has(cur.type2) && ROLE_AUX_T2.has(e.type2)) cross.push({ ti, k, gain });
      });
    });
    const by = (x, y) => y.gain - x.gain || x.ti - y.ti || x.k - y.k;
    const ships = new Set();
    return [...same.sort(by), ...cross.sort(by)].filter((r) => !ships.has(r.ti) && ships.add(r.ti)).slice(0, ROLE_REDO.recipients); // (one slot per teammate)
  };
  // every combination of (each released item: kept free or one of its recipients), at most ROLE_REDO.handOnSets, the fullest first
  const roleHandOns = (c, si, released) => {
    const opts = released.map((p) => [null, ...roleRecipients(c, si, p)]);
    let sets = [[]];
    released.forEach((p, i) => { const nx = []; for (const st of sets) opts[i].forEach((r, ri) => nx.push([...st, r ? { p, ...r, ri } : null])); sets = nx; });
    sets = sets.map((st) => st.filter(Boolean)).filter((st) => st.length && new Set(st.map((x) => `${x.ti}:${x.k}`)).size === st.length);
    const rank = (st) => st.reduce((t, x) => t + x.ri, 0);
    sets.sort((x, y) => y.length - x.length || rank(x) - rank(y));
    return sets.slice(0, ROLE_REDO.handOnSets).map((st) => {
      const x = cloneCandidate(c);
      for (const h of st) x.slots[h.ti].equipIds[h.k] = h.p;
      return { cand: x, got: st.map((h) => `${pool[h.p].name}→${x.slots[h.ti].ship.name}`) };
    });
  };
  const roleRedoGen = (W) => {
    const lists = []; // one per (ship, kit): the kit alone, then its hand-on sets; taken round-robin up to maxPerPlan
    let cur = null;
    const push = (c, desc) => { cur.push({ cand: c, desc }); };
    const names = (c, si) => c.slots[si].equipIds.map((p) => (p != null ? pool[p].name : '空')).join('/');
    W.slots.forEach((sl, si) => {
      const sh = sl.ship;
      if (isCarrier(sh) || EA.SUB_STYPES.has(sh.stype) || hasShipModes(sh)) return;
      if (sl.equipIds.some((p) => p != null && (TR.isTpItem(pool[p]) || RADAR_MOVE_PROTECT_T2.has(pool[p].type2)))) return;
      const kits = [];
      const av = roleAviationKit(W, si);
      if (av) kits.push({ c: av, tag: '(航空)' });
      const own = cloneCandidate(W);
      equipSingleShipFromPoolCore(own, si, pool, mapDef, hqLevel, { ...features, _noFifthFill: true }, gaugePhase, gaugeLeft);
      own.slots[si].equipIds.forEach((p, k) => { if (p == null && sl.equipIds[k] != null && !own.slots[si].equipIds.includes(sl.equipIds[k]) && !getUsedPoolIds(own).has(sl.equipIds[k])) own.slots[si].equipIds[k] = sl.equipIds[k]; });
      own.slots[si].exEquipPoolId = sl.exEquipPoolId ?? null; own.slots[si].exEquipAdded = !!sl.exEquipAdded;
      kits.push({ c: own, tag: '' });
      kits.push({ c: swapKitEquip(W, si).cand, tag: '(含队友装备)' });
      for (const { c, tag } of kits) {
        if (c.slots[si].equipIds.every((p, k) => p === sl.equipIds[k])) continue;
        const usedC = getUsedPoolIds(c);
        const released = [...sl.equipIds, sl.exEquipPoolId].filter((p) => p != null && !usedC.has(p));
        const head = `终选联动重配${tag}:${sh.name}→${names(c, si)}`;
        cur = [];
        lists.push(cur);
        push(c, head);
        for (const h of roleHandOns(c, si, released.filter((p) => !ROLE_FILLER_T2.has(pool[p].type2)))) push(h.cand, `${head}，${h.got.join('，')}`);
      }
    });
    const out = [];
    const seen = new Set([candidateSignature(W, pool)]);
    for (let i = 0; out.length < ROLE_REDO.maxPerPlan && lists.some((l) => l.length > i); i++) {
      for (const l of lists) {
        if (out.length >= ROLE_REDO.maxPerPlan) break;
        const x = l[i];
        if (!x || !swapKitLegal(x.cand)) continue;
        const sg = candidateSignature(x.cand, pool);
        if (seen.has(sg)) continue;
        seen.add(sg);
        out.push(x);
      }
    }
    return out;
  };
  // ---- Block 9 B: cvShapeGen (side group 'cvShape', POLISH_SIDE_CV_SHAPE: the comment there) ----
  // (§99: opt = PARETO_CV.shape for the --pareto alternative -- the AP window, the attack-plane modes, the equal-size fighter slots
  //  taken from either end, the cap; null = the polish group's shapes, unchanged)
  const cvShapeGen = (W, opt = null) => {
    // (opt.anyPlane: the anti-sub / anti-installation planes move too -- the polish keeps them in place on such maps)
    const mv = opt && opt.anyPlane ? { subs: false, install: false } : { subs: !!features.hasEnemySubs, install: !!features.bossHasInstallation };
    const reserved = EA.lbasReservedIds(W);
    const cvs = [];
    W.slots.forEach((sl, si) => {
      if (!isCarrier(sl.ship)) return;
      const rows = [];
      sl.equipIds.forEach((pid, k) => {
        const n = ((sl.ship.slotPlanes || [])[k]) || 0;
        if (n <= 0 || (pid != null && (reserved.has(pid) || !cvAirMovable(pool[pid], mv)))) return;
        rows.push({ si, k, n, cur: pid });
      });
      if (rows.length) cvs.push({ si, ship: sl.ship, rows: rows.sort((a, b) => b.n - a.n || a.k - b.k), ...(opt && opt.tieLast ? { rowsT: rows.slice().sort((a, b) => b.n - a.n || b.k - a.k) } : {}) });
    });
    if (!cvs.length || cvs.reduce((t, c) => t + c.rows.length, 0) < 2) return [];
    const isAA = (e) => isDayFighterEq(e) || (isAttackPlaneEq(e) && (e.aa || 0) >= 4);
    const held = cvs.flatMap((c) => c.rows.map((r) => r.cur)).filter((p) => p != null);
    const used = getUsedPoolIds(W);
    for (const p of reserved) used.add(p);
    const free = [];
    for (let p = 0; p < pool.length; p++) if (!used.has(p) && cvAirMovable(pool[p], mv) && cvs.some((c) => c.rows.some((r) => canEquipInSlot(c.ship, pool[p], r.k)))) free.push(p);
    const apRank = (p) => calcSlotAirPower(pool[p], 18, false);
    const atkRank = (p, torpFirst) => { const e = pool[p]; const t = (e.torp || 0) * CV_AIR.tbMult, b = e.bomb || 0; return (torpFirst ? t * 1.5 + b : t + b * 1.5) + 0.2 * (e.lv || 0) + (e.alv || 0) * 0.3; };
    const aaItems = [...held.filter((p) => isAA(pool[p])), ...free.filter((p) => isAA(pool[p])).sort((a, b) => apRank(b) - apRank(a) || a - b).slice(0, CV_SHAPE.freeAA)];
    const atkItems = [...held.filter((p) => isAttackPlaneEq(pool[p])), ...free.filter((p) => isAttackPlaneEq(pool[p]) && !isAA(pool[p])).sort((a, b) => atkRank(b, true) - atkRank(a, true) || a - b).slice(0, opt && opt.freeAtk ? opt.freeAtk : CV_SHAPE.freeAtk)];
    // per carrier: the fighter-slot sets (her f largest / f smallest movable slots)
    const patterns = cvs.map((c) => {
      const m = c.rows.length, seen = new Set(), out = [];
      for (let f = 0; f <= m; f++) for (const pick of (c.rowsT ? [c.rows.slice(0, f), c.rowsT.slice(0, f)] : [c.rows.slice(0, f)])) {
        const key = pick.map((r) => r.k).sort().join(',');
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(new Set(pick.map((r) => r.k)));
      }
      return out;
    });
    let combos = [[]];
    for (const pats of patterns) { const nx = []; for (const cb of combos) for (const p of pats) { nx.push([...cb, p]); if (nx.length >= (opt ? opt.maxCombos : CV_SHAPE.maxCombos)) break; } combos = nx; }
    const curAP = candAirPower(W, pool);
    const out = [];
    const seen = new Set([candidateSignature(W, pool)]);
    const isFB = (e) => isAttackPlaneEq(e) && (e.aa || 0) >= 4;
    // (geminireview3 §101-2, opt.freeFB: the best free fighter-bombers whatever their air power rank -- a trained 零式艦戦21型 outranks an
    // FM-2, so the CV_SHAPE.freeAA best free planes hardly ever hold one -- and one layout per number of fighter slots they take)
    const fbItems = opt && opt.freeFB ? [...aaItems.filter((p) => isFB(pool[p])), ...free.filter((p) => isFB(pool[p]) && !aaItems.includes(p)).sort((a, b) => apRank(b) - apRank(a) || atkRank(b, false) - atkRank(a, false) || a - b).slice(0, opt.freeFB)] : aaItems.filter((p) => isFB(pool[p]));
    const fbSteps = opt && opt.freeFB ? [0, ...fbItems.map((_, i) => i + 1)] : [0, Infinity];
    // attack placement: by rank over all / over the held planes (torpedo or dive first), or 'keep' -- a slot that stays an attack
    // slot keeps its plane, the emptied ones take the rest of the held planes by rank (big 3-5 seed 48: only 赤城改 changes)
    const modes = opt && opt.modes ? opt.modes : [[true, true, false], [false, true, false], [true, true, true]];
    // (§99, opt modes only: a 4th flag 'pure' = attack slots take no fighter-bomber -- the FM-2 an attack slot would keep goes)
    for (const cb of combos) for (const [torpFirst, heldOnly, keep, pure] of modes) for (const fb of fbSteps) {
      const c = cloneCandidate(W);
      const fRows = [], aRows = [];
      cvs.forEach((cv, i) => cv.rows.forEach((r) => (cb[i].has(r.k) ? fRows : aRows).push({ ...r, ship: cv.ship })));
      fRows.sort((a, b) => b.n - a.n || a.si - b.si || a.k - b.k);
      aRows.sort((a, b) => b.n - a.n || a.si - b.si || a.k - b.k);
      const take = new Set();
      let ok = true;
      for (const r of fRows) {
        let bp = -1, bv = -1;
        for (const p of aaItems) { if (take.has(p) || !canEquipInSlot(r.ship, pool[p], r.k)) continue; const v = calcSlotAirPower(pool[p], r.n, false); if (v > bv) { bv = v; bp = p; } }
        if (bp < 0) { ok = false; break; }
        take.add(bp); c.slots[r.si].equipIds[r.k] = bp;
      }
      if (!ok) continue;
      const atkOrder = atkItems.filter((p) => (!heldOnly || held.includes(p)) && (!pure || !isAA(pool[p]))).sort((a, b) => atkRank(b, torpFirst) - atkRank(a, torpFirst) || a - b);
      if (keep) for (const r of aRows) { const p = r.cur; if (p != null && isAttackPlaneEq(pool[p]) && (!pure || !isAA(pool[p])) && !take.has(p)) { take.add(p); c.slots[r.si].equipIds[r.k] = p; r.kept = true; } }
      for (const r of aRows) {
        if (r.kept) continue;
        const p = atkOrder.find((q) => !take.has(q) && canEquipInSlot(r.ship, pool[q], r.k));
        if (p == null) { ok = false; break; }
        take.add(p); c.slots[r.si].equipIds[r.k] = p;
      }
      if (!ok) continue;
      let nFB = 0;
      if (fb) { // fighter slots, smallest first, take a fighter-bomber (it strikes too) while the fleet keeps CV_SHAPE.apLo of its air power
        for (const r of fRows.slice().sort((a, b) => a.n - b.n || a.si - b.si || a.k - b.k)) { // (equal sizes: slot 1 first -- an attack plane there leads)
          if (nFB >= fb) break;
          const old = c.slots[r.si].equipIds[r.k];
          if (isFB(pool[old])) continue;
          let bp = -1, bv = -1;
          for (const p of fbItems) { if (take.has(p) || !canEquipInSlot(r.ship, pool[p], r.k)) continue; const v = calcSlotAirPower(pool[p], r.n, false); if (v > bv) { bv = v; bp = p; } }
          if (bp < 0) continue;
          c.slots[r.si].equipIds[r.k] = bp;
          if (candAirPower(c, pool) < curAP * (opt ? opt.apLo : CV_SHAPE.apLo)) { c.slots[r.si].equipIds[r.k] = old; continue; } // (§101-2: the caller's own floor -- --pareto's is 0)
          take.delete(old); take.add(bp); nFB++;
        }
        if (!nFB || (Number.isFinite(fb) && nFB < fb)) continue; // (a step short of its count is the step before)
        // (same-size fighter slots of one carrier: the fighter-bomber to the lowest slot -- the same air power, and slot 1 leads)
        const groups = new Map();
        for (const r of fRows) { const key = `${r.si}:${r.n}`; if (!groups.has(key)) groups.set(key, []); groups.get(key).push(r); }
        for (const g of groups.values()) {
          if (g.length < 2) continue;
          const ks = g.map((r) => r.k).sort((a, b) => a - b);
          const items = ks.map((k) => c.slots[g[0].si].equipIds[k]).sort((a, b) => (isFB(pool[b]) ? 1 : 0) - (isFB(pool[a]) ? 1 : 0));
          if (ks.every((k, i) => canEquipInSlot(g[0].ship, pool[items[i]], k))) ks.forEach((k, i) => { c.slots[g[0].si].equipIds[k] = items[i]; });
        }
      }
      const ap = candAirPower(c, pool);
      if (ap < curAP * (opt ? opt.apLo : CV_SHAPE.apLo) || ap > curAP * (opt ? opt.apHi : CV_SHAPE.apHi)) continue;
      const sg = candidateSignature(c, pool);
      if (seen.has(sg) || !swapKitLegal(c)) continue;
      seen.add(sg);
      const desc = `终选空母分工:${cvs.map((cv, i) => `${cv.ship.name}${cb[i].size ? `战${[...cb[i]].map((k) => k + 1).sort().join('')}` : '全攻'}`).join(' ')}${keep ? '(攻击机原位)' : torpFirst ? '' : '(爆优先)'}${pure ? '(纯攻击机)' : ''}${nFB ? `(战爆${nFB})` : ''}${heldOnly && !keep ? '(原攻击机)' : ''}(制空${ap})`;
      const moved = cvs.reduce((t, cv) => t + cv.rows.filter((r) => c.slots[r.si].equipIds[r.k] !== r.cur).length, 0);
      out.push({ cand: c, desc, ap, moved });
    }
    out.sort((a, b) => a.moved - b.moved || Math.abs(a.ap - curAP) - Math.abs(b.ap - curAP) || a.ap - b.ap);
    return out.slice(0, opt ? opt.max : CV_SHAPE.max);
  };
  // Tests / static checks only: constraints._polishGenProbe = { cand (the _exportCands form), group ('xbucket' | 'xchg' | 'surplus' |
  // 'conc' | 'roleRedo' | 'cvAir'), trials, seed } -> that generator's candidates around the plan; with trials > 0 each measured on one common sample.
  if (constraints._polishGenProbe) {
    const spec = constraints._polishGenProbe;
    const byId = new Map(port.ships.map((sh) => [sh.rosterId, sh]));
    const W = { slots: spec.cand.slots.map((sl) => ({ ship: byId.get(sl.rosterId), equipIds: sl.equipIds.slice(), exEquipPoolId: sl.exEquipPoolId != null ? sl.exEquipPoolId : null, exEquipAdded: !!sl.exEquipAdded })),
      defaultFormation: spec.cand.defaultFormation, nodeFormations: { ...(spec.cand.nodeFormations || {}) }, label: spec.cand.label, moves: [], ...(spec.cand.routeChoices ? { routeChoices: { ...spec.cand.routeChoices } } : {}) };
    // (cvAir: the Wave 80 whole-fleet carrier plane re-solve around the plan, as the union polish's cvAirFor builds it)
    const cvAirProbe = (c) => {
      const curAP = candAirPower(c, pool);
      const maxE = routeMaxEnemyAirPower(materializeCandidate(c, pool), mapDef, hqLevel, gaugePhase, false, effRc(c) || undefined, features.lbasFpScale || null, gaugeLeft);
      return carrierAirVariants(c, pool, { subs: !!features.hasEnemySubs, install: !!features.bossHasInstallation, fleetAP: curAP, targets: carrierAirTargets(curAP, maxE), fewSlots: constraints.unionCvFewSlots !== false });
    };
    const gens = { xbucket: (c) => crossBucketGen(c, null), xchg: (c) => kitExchangeGen(c), surplus: surplusFillGen, conc: aiConcGen, roleRedo: roleRedoGen, cvAir: cvAirProbe, cvShape: cvShapeGen,
      paretoCvShape: (c) => cvShapeGen(c, PARETO_CV.shape) }; // (§99: the --pareto alternative's carrier layouts)
    if (!gens[spec.group]) throw new Error(`_polishGenProbe: unknown group ${spec.group}`);
    const list = gens[spec.group](W);
    const slotsText = (c) => c.slots.map((sl) => `${sl.ship.name}[${sl.equipIds.map((p) => (p != null ? pool[p].name : '-')).join('/')}]`).join(' ');
    const trials = Number(spec.trials || 0), sd = Number(spec.seed || 0x0d15ea5) >>> 0;
    if (!(trials > 0)) return { mode: 'polishGenProbe', results: list.map((x) => ({ desc: x.desc, slots: slotsText(x.cand), cand: serializeCandidate(x.cand) })) };
    prefetch([W, ...list.map((x) => x.cand)].map((cand) => ({ cand, trials, seed: sd, collect: true })));
    const b = evaluate(W, trials, sd, true);
    return { mode: 'polishGenProbe', base: { S: b.rates.bossS, A: b.rates.bossA, R: b.rates.bossReach }, results: list.map((x) => {
      const e = evaluate(x.cand, trials, sd, true);
      const c = pairedCompare(b.trialMetrics.bossS, e.trialMetrics.bossS, true);
      return { desc: x.desc, S: e.rates.bossS, A: e.rates.bossA, R: e.rates.bossReach, dS: Number((100 * c.meanDiff).toFixed(2)), zS: Number(c.z.toFixed(2)), slots: slotsText(x.cand), cand: serializeCandidate(x.cand) };
    }) };
  }
  // Tests / static checks only: constraints._swapKitProbe = { cand (the _exportCands form), opts, trials, seed, prefixes } -> the
  // generator's candidates around that plan; with trials > 0 each measured against the plan on one common sample.
  if (constraints._swapKitProbe) {
    const spec = constraints._swapKitProbe;
    const byId = new Map(port.ships.map((sh) => [sh.rosterId, sh]));
    const W = { slots: spec.cand.slots.map((sl) => ({ ship: byId.get(sl.rosterId), equipIds: sl.equipIds.slice(), exEquipPoolId: sl.exEquipPoolId != null ? sl.exEquipPoolId : null, exEquipAdded: !!sl.exEquipAdded })),
      defaultFormation: spec.cand.defaultFormation, nodeFormations: { ...(spec.cand.nodeFormations || {}) }, label: spec.cand.label, moves: [], ...(spec.cand.routeChoices ? { routeChoices: { ...spec.cand.routeChoices } } : {}) };
    const list = swapKitGen(W, spec.opts || {});
    const slotsText = (c) => c.slots.map((sl) => `${sl.ship.name}[${sl.equipIds.map((p) => (p != null ? pool[p].name : '-')).join('/')}]`).join(' ');
    const rule = (x) => (x.pair ? (x.pair.same ? 'same' : 'class') + (x.pair.byNight ? '+night' : '') : null);
    const trials = Number(spec.trials || 0), sd = Number(spec.seed || 0x0d15ea5) >>> 0;
    if (!(trials > 0)) return { mode: 'swapKitProbe', results: list.map((x) => ({ rule: rule(x), desc: x.desc, robbed: x.robbed || 0, flag: !!x.flag, slots: slotsText(x.cand), cand: serializeCandidate(x.cand) })) };
    const all = [{ cand: W, desc: 'base' }, ...list];
    prefetch(all.map((x) => ({ cand: x.cand, trials, seed: sd, collect: true })));
    const b = evaluate(W, trials, sd, true);
    return { mode: 'swapKitProbe', results: all.map((x) => {
      const e = evaluate(x.cand, trials, sd, true);
      const c = pairedCompare(b.trialMetrics.bossS, e.trialMetrics.bossS, true);
      const a = pairedCompare(b.trialMetrics.bossA, e.trialMetrics.bossA, true);
      const zAt = (spec.prefixes || []).map((n) => Number(pairedCompare(b.trialMetrics.bossS.subarray(0, n), e.trialMetrics.bossS.subarray(0, n), true).z.toFixed(2)));
      return { zAt, rule: rule(x), desc: x.desc, robbed: x.robbed || 0, flag: !!x.flag, S: e.rates.bossS, A: e.rates.bossA, R: e.rates.bossReach, dS: Number((100 * c.meanDiff).toFixed(2)), zS: Number(c.z.toFixed(2)), dA: Number((100 * a.meanDiff).toFixed(2)), slots: slotsText(x.cand) };
    }) };
  }

  // Step 1D: Equipment-aware pure-route pre-screening (wall-clock guarded)
  const routedSkeletons = [];
  const stage1RouteSeed = (seed ^ 0x11111111) >>> 0;
  // (Stage 2 gets 1.5 s before the Stage 3 deadline; Wave 50: at most half of the window before it -- with a cap <= ~2.6 s the
  //  fixed 1.5 s put this deadline before the start, so Stage 1 was always cut after 16 skeletons on any machine)
  const s3Window = stage3DeadlineMs() - tStart;
  const stage1RouteDeadlineMs = Math.min(stage3DeadlineMs() - Math.min(1500, Math.max(0, s3Window) * 0.5), tStart + Math.round(totalWallBudgetMs * 0.35));
  // Interleave the census across fleet sizes (6,5,4,6,5,4,...) so a wall-clock cut never starves the 6-ship skeletons that are
  // enumerated last (P3); routedSkeletons is re-sorted by enumeration index afterwards so untruncated runs stay bit-identical.
  // Wave 66 (geminireview §44): interleaved over the enumeration strata instead (fleet size desc, then distinct-bucket count k
  // asc; one skeleton per stratum per round), each stratum walked in spread order: a cut keeps an even sample of every size AND
  // every k (the size-only interleave walked each size k-ascending, so a cut starved the 5- / 6-type skeletons).
  const routeCensusBySize = {};
  let fixedRouteBest = null;
  const routeOrder = (() => {
    const byStratum = new Map();
    rawSkeletons.forEach((sk, idx) => {
      const tag = rawSkeletonStratum[idx] || '';
      const g = `${sk.ships.length}|${tag}`;
      if (!byStratum.has(g)) byStratum.set(g, { n: sk.ships.length, k: tag ? Number(tag.split('_')[1]) : -1, idx: [] });
      byStratum.get(g).idx.push(idx);
    });
    const groups = [...byStratum.values()].sort((a, b) => b.n - a.n || a.k - b.k).map((g) => {
      const next = skeletonSpreadOrder(g.idx.length);
      const out = [];
      for (let r = next(); r >= 0; r = next()) out.push(g.idx[r]);
      return out;
    });
    const order = [];
    for (let r = 0; order.length < rawSkeletons.length; r++) {
      for (const g of groups) if (r < g.length) order.push(g[r]);
    }
    return order;
  })();
  // Wave 28: count objectives rank skeletons by target exposure (target nodes visited / target ships met), not boss reach
  const targetWeights = isCountT ? OBJ.targetWeightsFor(mapDef, metricTargets, ENEMIES) : null;
  const reachOf = targetWeights ? (x) => x.targetReach : (x) => x.bossReach;
  // Wave 53: reach runs -> battles fought up to the target (avgTargetBattles); otherwise the boss-battle count as before
  const battlesOf = reachRun ? (x) => x.avgTargetBattles : (x) => x.avgBossBattles;
  const routeOpts = (v) => {
    const o = targetWeights ? { ...v, targetWeights, ...(reachRun ? { targetBattles: true } : {}) } : v;
    return runRc && !o.routeChoices ? { ...o, routeChoices: runRc } : o; // Phase D (E1): run choices (null on legacy maps)
  };
  const candRouteOpt = (cand) => (runRc ? { routeChoices: effRc(cand) } : {});
  // Phase D (E1 v2): every combination of the optimisable choices (run choices first, so ties keep them; capped at 16)
  const choiceCombos = (() => {
    if (!optChoiceNodes.length) return null;
    let combos = [{}];
    for (const k of optChoiceNodes) {
      const opts = [runRc[k], ...mapDef.choices[k].options.filter((o) => o !== runRc[k])];
      const next = [];
      for (const c of combos) for (const o of opts) next.push({ ...c, [k]: o });
      combos = next.slice(0, 16);
    }
    return combos;
  })();
  // Wave 67: the census of one skeleton (variants, branch-choice combinations, 240 walks each) is routeCensus.censusSkeleton,
  // shared with the worker pool. Runs with a pool send it in chunks (bounds computed here, the walks on the workers) and consume
  // the results in census order with the run-clock charges of the sequential census (one per logical evaluation, memo hits
  // included); every result is the sequential one, bit for bit; a pool failure falls back to in-thread evaluation.
  // Cut checks: a virtual run clock (tests) keeps the sequential checks (every 16 skeletons, inside a batch too), so the cut
  // point is the sequential one; on the real clock a batch that has been computed is kept whole and the deadline is checked
  // before each batch (review: checking inside the batch threw away up to a whole batch on a slow machine). The first batch is
  // one chunk per worker (cold workers), later ones four.
  const censusSpecR = RC.censusSpec(mapId, hqLevel, stage1RouteSeed, features, targetWeights, reachRun, runRc, choiceCombos, constraints.censusShare !== false);
  const censusCtxR = RC.censusContext(mapDef, censusSpecR);
  const censusTrialCharge = censusSpecR.trials * 0.1 * (clock.routeScale != null ? clock.routeScale : 1);
  const consumeCensus = (i, sk, bounds, out) => {
    routeCensusBySize[sk.ships.length] = (routeCensusBySize[sk.ships.length] || 0) + 1;
    for (let e = 0; e < out.evals; e++) clock.charge(censusTrialCharge);
    const bestV = out.best;
    if (bestV && reachOf(bestV) > 0) {
      routedSkeletons.push({ ...sk, bounds, ...bestV, _enumIdx: i });
    }
    if (isFixedRoster) fixedRouteBest = bestV; // (Wave 79 §59: + legacy fixedShips)
  };
  const censusCut = (oi) => oi >= 16 && (oi & 15) === 0 && nowMs() >= stage1RouteDeadlineMs;
  // Pool use: constraints.parallelCensus true = from the start, a number N = from skeleton N on (tests), false = never; default =
  // start in-thread and move to the
  // pool once the in-thread pace projects more than PAR_CENSUS_SWITCH_MS for the rest (cheap censuses never wait for the cold
  // workers, which used to warm up while Stage 1 ran in-thread). The pace is read on the run clock (real time in normal runs,
  // deterministic under the tests' virtual clocks); it decides only where the walks run, never a number.
  const parAllowed = !!mcPool && routeOrder.length >= RC.PAR_CENSUS_MIN && constraints.parallelCensus !== false;
  let parCensus = parAllowed && constraints.parallelCensus === true;
  const parFrom = parAllowed && typeof constraints.parallelCensus === 'number' ? Math.max(0, Math.ceil(constraints.parallelCensus / 16) * 16) : null;
  if (parFrom === 0) parCensus = true;
  const seqT0 = nowMs();
  let censusJobs = 0;
  let censusBatches = 0;
  censusLoop:
  for (let oi = 0; oi < routeOrder.length;) {
    if (censusCut(oi)) {
      markTruncated('stage1_route');
      break;
    }
    if (parCensus && mcPool) {
      const end = Math.min(routeOrder.length, oi + RC.PAR_CENSUS_CHUNK * (censusBatches ? 4 : 1) * mcPool.size);
      const boundsB = [];
      const jobs = [];
      for (let j = oi; j < end; j++) {
        const sk = rawSkeletons[routeOrder[j]];
        boundsB.push(computeRoutingUpperBounds(sk.ships, pool, mapDef, hqLevel, features));
      }
      for (let j0 = oi; j0 < end; j0 += RC.PAR_CENSUS_CHUNK) {
        const items = [];
        for (let j = j0; j < Math.min(end, j0 + RC.PAR_CENSUS_CHUNK); j++) items.push({ ships: RC.censusShips(rawSkeletons[routeOrder[j]].ships), bounds: boundsB[j - oi] });
        jobs.push({ type: 'route', spec: censusSpecR, items, opts: { trials: 0 } });
      }
      let outs;
      try {
        outs = mcPool.runBatch(jobs).flat();
      } catch (_) {
        mcPool = null; // (as in prefetch: the rest of the run evaluates in-thread, same numbers)
        parStats.fallback = true;
        continue;
      }
      censusJobs += jobs.length;
      censusBatches++;
      for (let j = oi; j < end; j++) {
        if (clock.virtual && j > oi && censusCut(j)) {
          markTruncated('stage1_route');
          break censusLoop;
        }
        const i = routeOrder[j];
        consumeCensus(i, rawSkeletons[i], boundsB[j - oi], outs[j - oi]);
      }
      oi = end;
      continue;
    }
    const i = routeOrder[oi];
    const sk = rawSkeletons[i];
    const bounds = computeRoutingUpperBounds(sk.ships, pool, mapDef, hqLevel, features);
    consumeCensus(i, sk, bounds, RC.censusSkeleton(sk.ships, bounds, censusCtxR));
    oi++;
    if (parAllowed && !parCensus) {
      if (parFrom !== null) parCensus = oi >= parFrom;
      else if (oi >= 128 && (oi & 63) === 0 && ((nowMs() - seqT0) / oi) * (routeOrder.length - oi) > RC.PAR_CENSUS_SWITCH_MS) parCensus = true;
    }
  }
  if (censusBatches) { parStats.censusBatches = censusBatches; parStats.censusJobs = censusJobs; }
  routedSkeletons.sort((a, b) => a._enumIdx - b._enumIdx);
  if (isFixedRoster && !routedSkeletons.length && targetWeights) {
    throw optimizerError(
      `无可行编成（${mapId}）：固定阵容无法到达目标（纯路由 240 次目标节点/舰种接触 0，主路线 ${(fixedRouteBest && fixedRouteBest.dominantPath) || '-'}）。`,
      422, 'NO_FEASIBLE_FLEET', { reasons: ['固定阵容无法到达目标节点'], dominantPath: fixedRouteBest ? fixedRouteBest.dominantPath : null }
    );
  }
  if (isFixedRoster && !routedSkeletons.length) {
    throw optimizerError(
      `无可行编成（${mapId}）：固定阵容无法到达 Boss（纯路由 240 次到达 0%，主路线 ${(fixedRouteBest && fixedRouteBest.dominantPath) || '-'}；带路/索敌/航速条件不满足）。`,
      422, 'NO_FEASIBLE_FLEET', { reasons: ['固定阵容无法到达 Boss'], dominantPath: fixedRouteBest ? fixedRouteBest.dominantPath : null }
    );
  }

  const maxBossReach = routedSkeletons.reduce((m, x) => Math.max(m, reachOf(x)), 0);
  // (count objectives: keep skeletons with >= 60% of the best target exposure; exposure is not a percentage)
  const reachCutoff = targetWeights ? maxBossReach * 0.6 : Math.max(5, maxBossReach - 25);
  // Bucket reach to 3pp and battles to 0.5 before static power tie-break so 1-2pp pure-route jitter never evicts top combat skeletons!
  const viableSkeletons = routedSkeletons
    .filter((x) => reachOf(x) >= reachCutoff)
    .sort((a, b) => (
      Math.round(reachOf(b) / 3) - Math.round(reachOf(a) / 3)
      || Math.round(battlesOf(a) * 2) - Math.round(battlesOf(b) * 2)
      || fleetStaticPower(b.ships, features.isPureASWMap, features.aswCtx, features.scoreOpts) - fleetStaticPower(a.ships, features.isPureASWMap, features.aswCtx, features.scoreOpts)
      || reachOf(b) - reachOf(a)
    ));

  // Keep diverse top skeletons up to 56 (preserving >=3 per distinct dominantPath)
  // (benchmark _wide.shortSimAll: every routed skeleton with reach > 0, highest reach first; the extra channels below then add
  // nothing new and are skipped)
  const wideAll = !!(WIDE && WIDE.shortSimAll);
  let shortSimSkeletons;
  if (wideAll) {
    const pw = new Map(routedSkeletons.map((x) => [x, fleetStaticPower(x.ships, features.isPureASWMap, features.aswCtx, features.scoreOpts)]));
    shortSimSkeletons = routedSkeletons.filter((x) => reachOf(x) > 0)
      .sort((a, b) => reachOf(b) - reachOf(a) || pw.get(b) - pw.get(a) || a._enumIdx - b._enumIdx);
    wideStats.shortSimCandidates = shortSimSkeletons.length;
  } else shortSimSkeletons = selectDiverseByKey(viableSkeletons, (x) => x.dominantPath, 56, 3);
  // Seed robustness (P2-26): pure-route reach is a 240-walk estimate (about +-1.5pp) and 3pp reach buckets rank first, so a strong
  // 92~96%-reach hull could fall behind dozens of weak 100%-reach skeletons and never be simulated (2-3 seed 2 lost the
  // 2DD+2CV+CL+AV skeleton at viable rank #122). Second-opinion channel: re-rank with every skeleton within 8pp of the best reach
  // sharing one tier (then battles, static power) and give its top entries up to 16 extra short-sim slots. The original 56-slot
  // shortlist is kept unchanged, so light high-reach skeletons are never crowded out by heavy ones.
  let shortSimPowerExtra = 0;
  if (!wideAll) {
    const inShort = new Set(shortSimSkeletons);
    const reachTier = (r) => (r >= maxBossReach - 8 ? 1e6 : Math.round(r / 3));
    const second = viableSkeletons
      .filter((x) => !inShort.has(x))
      .map((x) => ({ x, p: fleetStaticPower(x.ships, features.isPureASWMap, features.aswCtx, features.scoreOpts) }))
      .sort((a, b) => (
        reachTier(reachOf(b.x)) - reachTier(reachOf(a.x))
        || Math.round(battlesOf(a.x) * 2) - Math.round(battlesOf(b.x) * 2)
        || b.p - a.p
        || reachOf(b.x) - reachOf(a.x)
      ));
    for (const { x } of second) {
      if (shortSimPowerExtra >= 16) break;
      shortSimSkeletons.push(x);
      shortSimPowerExtra++;
    }
  }
  // Wave 54 (geminireview §36 A): strong-hull rescue below the reach cutoff. The cutoff (best reach - 25pp) is a pure-route
  // cliff: 4-2 with CA>=3, DD>=1 put every viable skeleton at 100% reach (cutoff 75%) and dropped 3CA + CV + 2DD at 74.1%,
  // whose air power gives +7.6pp boss A / +13.5pp boss S. Rate objectives only: skeletons within 40pp of the best reach whose
  // static power beats every viable skeleton get up to SHORTSIM_RESCUE_MAX extra short-sim slots (strongest first). Where the
  // viable list already holds the strongest hulls (the usual case) nothing is added.
  let shortSimRescued = 0;
  if (!wideAll && !targetWeights && viableSkeletons.length) {
    const rescue = rescueBelowCutoff(routedSkeletons, viableSkeletons, reachOf, (x) => fleetStaticPower(x.ships, features.isPureASWMap, features.aswCtx, features.scoreOpts), reachCutoff, maxBossReach);
    for (const x of rescue) shortSimSkeletons.push(x);
    shortSimRescued = rescue.length;
  }
  // Wave 73 (geminireview2 §46 P1): reach x power channel over the whole viable band (same objectives as the rescue). The lists
  // above are unchanged; this only adds up to SHORTSIM_REACH_POWER_MAX slots (benchmark _wide.s1ReachPower overrides the count;
  // constraints.stage1ReachPower: false = none, for the identity tests of older waves).
  let shortSimReachPower = 0;
  if (!wideAll && !targetWeights && viableSkeletons.length && constraints.stage1ReachPower !== false) {
    const inShort = new Set(shortSimSkeletons);
    const extra = reachPowerExtra(viableSkeletons, inShort, reachOf, (x) => fleetStaticPower(x.ships, features.isPureASWMap, features.aswCtx, features.scoreOpts), wv('s1ReachPower', SHORTSIM_REACH_POWER_MAX));
    for (const x of extra) shortSimSkeletons.push(x);
    shortSimReachPower = extra.length;
  }
  // Wave 61: objective 'tp' -> up to 6 extra short-sim slots for viable skeletons with the highest TP potential (ship TP + TP gear
  // the pool can put on them): hulls such as AV / LHA / AO with landing-craft carriers must not be cut by static firepower alone
  let shortSimTpExtra = 0;
  if (!wideAll && tpObj && viableSkeletons.length) {
    const inShort = new Set(shortSimSkeletons);
    const byTp = viableSkeletons.filter((x) => !inShort.has(x)).map((x) => ({ x, p: fleetTpPotential(x.ships, pool) }))
      .sort((a, b) => b.p - a.p || (a.x._enumIdx || 0) - (b.x._enumIdx || 0));
    for (const { x } of byTp.slice(0, 6)) { shortSimSkeletons.push(x); shortSimTpExtra++; }
  }
  // Wave 53: reachNoBoss -> the boss-type features follow the target paths of the short-sim skeletons from here on (Stage 1
  // short-sim profile, Stage 2 profile lists, Stage 3 moves, auto-equip); no boss node (boss formation moves / touch plans).
  // The pool order and the skeleton list above still used the map's boss features.
  let targetPathInfo = null;
  if (reachNoBoss && shortSimSkeletons.length) {
    const tp = targetPathFeatures(mapDef, [...new Set(shortSimSkeletons.map((x) => x.dominantPath))]);
    targetPathInfo = { nodes: tp.nodes, subs: tp.subs, installation: tp.installation, boss: { subs: features.bossHasSubs, installation: features.bossHasInstallation } };
    features.bossHasSubs = tp.subs;
    features.bossHasInstallation = tp.installation;
    features.bossInstallMain = false;
    features.bossNode = null;
    features.exCtx = { ...features.exCtx, antiSub: !!(features.isPureASWMap || tp.subs) };
    if (!features.aswCtx && tp.subs) features.aswCtx = makeAswPotentialCtx(pool, { hybrid: !features.isPureASWMap });
    if (features.aiTargets) features.aiTargets = AI.installTargets(mapDef, { hqLevel, gaugePhase, gaugeLeft, nodes: tp.nodes }); // (§92 C)
    features.aiTargetNodes = tp.nodes; // (§92 C, merged-code review: the polish group's targets in the legacy picker mode too)
  }

  lap('stage1Route');
  if (constraints._stage1Only === true) { // (diagnostics / tests: Stage 1 enumeration + route census only, no simulation; 'sim' = after the Stage 1 short-sim, 'elites' = the Stage 3 starts)
    return {
      mode: 'stage1', mapId, buckets: buckets.map((bk) => ({ key: bk.key, stype: bk.stype, n: bk.ships.length })),
      rawSkeletons: rawSkeletons.map((sk) => sk.ships.map((s) => s.rosterId)), truncatedSkeletons, skeletonSpace, truncatedStages: truncatedStages.slice(),
      censusOrder: routeOrder.slice(), rawStratum: rawSkeletonStratum.slice(), feasibleBySize: { ...feasibleBySize },
      routed: routedSkeletons.map((x) => ({ ids: x.ships.map((s) => s.rosterId), reach: reachOf(x), path: x.dominantPath, battles: battlesOf(x), variant: x.variant, bounds: x.bounds, rc: x.routeChoice || null })),
      viable: viableSkeletons.length, shortSim: shortSimSkeletons.map((x) => x.ships.map((s) => s.rosterId)), routeCensusBySize, stageMs: { ...stageMs },
      censusStats: { ...censusCtxR.stats, steps: censusCtxR.env.steps, share: censusCtxR.share, shareOff: censusCtxR.shareOff, shareBroken: censusCtxR.shareBroken, parallelBatches: censusBatches }, // (Wave 67: in-thread evaluations only)
    };
  }
  // Template baseline = #1 of the NORMAL template flow (same seed, default 350 screen / 2000 Pass A trials, P2-25):
  // the old 120/150-trial fast screen often picked a non-#1 template and inflated vsBaseline by 1~4pp. Only tight wall budgets
  // fall back to smaller (still >= 1000-trial Pass A when >= 10s) tiers. Pass B is skipped (we re-evaluate on reportSeed below).
  let templateBaselineLabel = null;
  let templateBaselineInfo = null;
  // Wave 36: the tier follows the CONFIGURED wall cap (full >= 30 s, mid >= 10 s, else light; was: the time left after Stage 1,
  // so a slow Stage 1 silently changed the baseline). Only when the time actually left is below the tier's floor (full 15 s /
  // mid 5 s / light 1.5 s; Stage 1 stops at 35% of the cap, so an unloaded run never gets there) the tier is lowered or the
  // baseline skipped, recorded as truncation 'template_baseline'.
  const TPL_FLOOR_MS = { full: 15000, mid: 5000, light: 1500 };
  const tplCfgTier = maxWallCapMs >= 30000 ? 'full' : maxWallCapMs >= 10000 ? 'mid' : 'light';
  let tplTier = null;
  let templateBaselineCut = null; // Wave 36 (only when cut)
  if (!constraints.fixedShips || !constraints.fixedShips.length) {
    const tplRemainMs = hardDeadlineMs - nowMs();
    tplTier = tplCfgTier;
    while (tplTier && tplRemainMs < TPL_FLOOR_MS[tplTier]) tplTier = tplTier === 'full' ? 'mid' : (tplTier === 'mid' ? 'light' : null);
    if (tplTier !== tplCfgTier) markTruncated('template_baseline');
    if (tplTier !== tplCfgTier) templateBaselineCut = { configured: tplCfgTier, used: tplTier };
  }
  if (tplTier) {
    const tplTrialOpts = tplTier === 'full' ? {} : (tplTier === 'mid' ? { screenTrials: 200, finalTrials: 1000 } : { screenTrials: 120, finalTrials: 300 });
    // Wave 26: the template run enforces the same exclusion / task constraints; with a fixed roster it evaluates every profile
    // on that roster (baseline = best profile of the same ships, so vsBaseline = the Stage 2-4 gain).
    const phaseAOpts = {};
    for (const k of ['minShips', 'maxShips', 'requireStype', 'requireGroups', 'requireFlagShip']) {
      if (constraints[k] !== undefined && constraints[k] !== null && constraints[k] !== '') phaseAOpts[k] = constraints[k];
    }
    if (fixedShipsR) {
      phaseAOpts.fixedRosterIds = fixedShipsR.map((s) => s.rosterId);
      if (lockOrder) phaseAOpts.lockOrder = true;
    } else if (constraints.mustExclude && constraints.mustExclude.length) {
      phaseAOpts.mustExclude = constraints.mustExclude;
    }
    try {
      const tplTop = optimizeForMap(mapId, port, {
        objective: objective === 'costPerS' ? 'bossS' : OBJ.templateObjectiveOf(objective), // Wave 31: costPerNodeS -> nodeS ...
        ...(constraints.keepExSlot ? { keepExSlot: true } : {}), // Wave 35: same ex-slot mode as the run
        ...(constraints.aaciKits === false ? { aaciKits: false } : {}), // Wave 52: no AACI kit profiles in the baseline either
        ...(constraints.battleDetection === false ? { battleDetection: false } : {}), // Wave 59: same battle detection switch
        ...(equipRules ? { banEquip: constraints.banEquip, requireEquip: constraints.requireEquip, fishGearCats: constraints.fishGearCats } : {}),
        ...(nightNodes ? { nightNodes } : {}),
        ...(metricTargets ? { targetNodes: metricTargets.nodes.length ? metricTargets.nodes : undefined, targetStype: metricTargets.stypes.length ? metricTargets.stypes : undefined, killScope: metricTargets.scope } : {}),
        hqLevel,
        gaugePhase,
        ...glOpt,
        ...tpOpt, // Wave 61
        assumeHqSub,
        useEmpirical,
        empiricalCompWeights: compTbl,
        compModel,
        bucketCost,
        repairMinuteCost,
        ...costOpts.extra,
        flagshipTypes,
        mustInclude,
        minLv,
        onlyHealthy: !!constraints.onlyHealthy,
        excludeExpedition,
        excludeDock,
        useSnapshotCond: condOverride == null,
        condOverride: condOverride == null ? 'snapshot' : condOverride,
        strongMaelstromProb,
        ...tplTrialOpts,
        ...phaseAOpts,
        // (Wave 88: the template baseline follows the run's switch; Wave 107, geminireview3 §90-2: with required gear too -- the
        //  template fills the fifth slot after its repair, so its Pass A ranks the baseline as the run's starts are built)
        ...(constraints.fifthSlotFill === false ? { fifthSlot: false } : {}),
        ...(touchV2 ? {} : { touchPlanV2: false }), // (§92 A1: the template's touch plans follow the run's switch)
        ...(touchGearOn ? {} : { touchGear: false }), // (§92 A2: and its touch-gear profiles)
        ...(constraints.touchGearTake === false ? { touchGearTake: false } : {}), // (§95-1: their take of a teammate's touch radar)
        ...(constraints.touchKongouByShip === false ? { touchKongouByShip: false } : {}), // (§95-2: one Kongou-class pick per flagship)
        ...(constraints.fleetAir === false ? { fleetAir: false } : {}), // (§92 B)
        legacySubLoss: true, // (Wave 91: Stages 1~4 keep the linear sub-battle charge)
        ...(aiProfKey ? { antiInstallPicker: aiProfKey } : {}), // (§92 C: a forced anti-installation picker, as the run's own profiles)
        ...(constraints.torpSqdLookoutFit === false ? { torpSqdLookoutFit: false } : {}), // (§92-7: the template's ex picks follow the run's switch)
        ...(constraints.ddSpecialCIFirst === false ? { ddSpecialCIFirst: false } : {}), // (Wave 117 §98: the template's 主魚電 order and
        ...(constraints.ddLuckProfiles === false ? { ddLuckProfiles: false } : {}), //  its high-luck destroyer twin follow the run's switches)
        ...(constraints.ddFillKeepDA === false ? { ddFillKeepDA: false } : {}), // (§101-1)
        ...(constraints.nightCvFirst === false ? { nightCvFirst: false } : {}), // (§102-3)
        ...(constraints.supportShellPool === false ? { supportShellPool: false } : {}), // (§93: and its support loadouts)
        ...(constraints.supportShellCross === false ? { supportShellCross: false } : {}),
        seed,
        _passAOnly: true,
        _mcPool: mcPool,
        ...(lbasRun || lbasRelease ? { lbas: constraints.lbas } : {}), // Phase L: same squadrons / reservations / release (pool indices aligned)
        // Wave 105 (geminireview3 §88-1): the same support fleets -- the fixed ones leave the template's ship pool and take their
        // gear out of its warehouse (equipPoolUids index the same array as `pool`), the automatic ones make the template choice
        // support-aware (_passAOnly skips the template's own support comparison)
        ...(supportRun ? { support: constraints.support } : {}),
      });
      if (clock.virtual) clock.charge((tplTier === 'full' ? 60000 : tplTier === 'mid' ? 30000 : 10000) / Math.max(1, mcPool ? mcPool.size : 1));
      if (tplTop && tplTop.length > 0) {
        const bestTpl = tplTop[0];
        templateBaselineInfo = { tier: tplTier, seed, rankTrials: tplTop.stats ? tplTop.stats.rankTrials : null, passARates: bestTpl.result.rates };
        const tplShips = bestTpl.ships.map((s) => port.shipByRosterId.get(s.rosterId)).filter(Boolean);
        // (Wave 105: a fixed support ship never enters the baseline -- the template run excludes them; kept as a guard)
        if (tplShips.length === bestTpl.ships.length && tplShips.length > 0 && !(supFixedPred && tplShips.some(supFixedPred))) {
          // Wave 105 (geminireview3 §88-1): the uids index the template run's warehouse, which must be this run's `pool`; a uid whose
          // item is not the one the template reported (a warehouse built differently) never enters the rebuild -- the profile rebuild
          // below is used instead (tests: constraints._trace.templateBaseline)
          let misaligned = 0;
          if (Array.isArray(bestTpl.equipPoolUids)) {
            bestTpl.equipPoolUids.forEach((uids, i) => (uids || []).forEach((uid, k) => {
              const want = bestTpl.ships[i] && bestTpl.ships[i].equipItems ? bestTpl.ships[i].equipItems[k] : null;
              if (uid == null) return;
              if (!(uid >= 0 && uid < pool.length) || !want || pool[uid].id !== want.id) misaligned++;
            }));
          }
          if (constraints._trace && typeof constraints._trace === 'object') constraints._trace.templateBaseline = { misaligned, poolLen: pool.length };
          // Exact candidate reconstruction from optimizeForMap's actual pool UIDs & formations (incl. reserved exEquip!)
          if (Array.isArray(bestTpl.equipPoolUids) && bestTpl.equipPoolUids.length === tplShips.length && misaligned === 0) {
            const slots = rebuildTemplateSlots(bestTpl, tplShips, pool, features.exJoint);
            templateBaselineCand = {
              slots,
              defaultFormation: bestTpl.formation || 1,
              nodeFormations: { ...(bestTpl.nodeFormations || {}) },
              label: bestTpl.label,
              moves: [],
            };
          } else {
            templateBaselineCand = buildCandidateFromAutoEquip(
              tplShips, mapDef, pool, hqLevel,
              // Wave 35 review 3: through lbx (exProf: keepExSlot / allowDamcon) like every other auto-equip profile
              lbx(bestTpl.prof || { formation: bestTpl.formation || 1, bossFormation: bestTpl.bossFormation || bestTpl.formation || 1 }, null),
              bestTpl.label,
              equipRules
            );
          }
          templateBaselineLabel = bestTpl.label;
          // Wave 28: the exact rebuild keeps the template's gear; re-check / repair the required gear on the global pool
          if (reqRules && templateBaselineCand) {
            ER.repairCandidate(templateBaselineCand, pool, reqRules);
            if (fifthAfterFn) fifthAfterFn(templateBaselineCand); // (Wave 106 §89-3)
            if (!rulesGate(templateBaselineCand)) {
              templateBaselineCand = null;
              templateBaselineLabel = null;
              equipRuleStats.templateBaselineDropped = true;
            }
          }
        }
      }
    } catch (_) { /* ignore if no preset template matches strict constraints */ }
  }

  lap('templateBaseline');
  // Wave 26: with a fixed roster / task constraints, fleets of <= 3 ships skip the Stage 3 formation operator (the engine forces
  // 単縦 for them, so those moves can never change anything)
  const skipSmallForm = !!(isFixedRoster || compiled); // (Wave 79 §59: + legacy fixedShips)
  // Wave 26: the fixed roster's current loadout competes in Stage 2 and Stage 4 and is reported (fixedRoster.current)
  let currentCand = null;
  let currentMissing = 0;
  let currentReportOnly = false;
  const currentBanned = []; // Wave 28: banned items on the fixed roster's real loadout
  let currentRuleViolation = false;
  let currentRotated = false;
  if (fixedShipsR) {
    // the actual fleet order (fixedR.ships); if the flagship limits rotated the roster, the current order is not a legal
    // candidate: it is only evaluated for the report and never enters Stage 2 / Stage 4
    const cur = buildCurrentLoadoutCand(fixedR.ships, pool, (features.isPureASWMap || features.bossHasSubs) ? 5 : 1, mapDef, features.nightAir);
    currentCand = cur.cand;
    currentMissing = cur.missing;
    currentReportOnly = fixedR.ships.some((sh, i) => sh.rosterId !== fixedShipsR[i].rosterId);
    currentRotated = currentReportOnly;
    if (rulesGate && !rulesGate(currentCand)) { currentReportOnly = true; currentRuleViolation = true; } // Wave 28: report only
    // Wave 28 (P3-b): the ban strips banned items from the fixed ships; the real current loadout then is not a legal plan and the
    // evaluated "current" is the loadout WITHOUT those items -> report only, with the stripped items listed
    if (equipRules && equipRules.ban) {
      for (const sh of fixedR.ships) {
        const orig = portIn.shipByRosterId ? portIn.shipByRosterId.get(sh.rosterId) : null;
        for (const e of orig ? [...(orig.equips || []), orig.exEquip] : []) if (e && equipRules.ban(e)) currentBanned.push(`${orig.name}:${e.name}`);
      }
      if (currentBanned.length) currentReportOnly = true;
    }
  }
  const widenStats = { stage1: 0, stage2a: 0, stage2b: 0, shortSimPower: shortSimPowerExtra, ...(shortSimRescued ? { shortSimRescued } : {}), ...(shortSimReachPower ? { shortSimReachPower } : {}), ...(shortSimTpExtra ? { shortSimTp: shortSimTpExtra } : {}) };
  // Step 1E: Short real simulation (150 CRN trials) on surviving skeletons + route diversity grouping (wall-clock guarded)
  const stage1SimSeed = (seed ^ 0x22222222) >>> 0;
  // Phase D: profile fields of a skeleton's routing variant (landing craft / drum count / branch choice); {} on legacy maps
  const skeletonPhaseDProfile = (sk) => {
    const v = sk.variant || {};
    const o = {};
    if (v.useDaihatsu) o.minDaihatsuShips = v.daihatsuN;
    if (v.useDrums && v.drumN != null) o.minDrumShips = v.drumN;
    if (runRc) {
      o.routeChoices = sk.routeChoice ? { ...runRc, ...sk.routeChoice } : runRc;
      if (sk.routeChoice) o.candRouteChoices = sk.routeChoice;
    }
    return o;
  };
  // Wave 66 (geminireview §44 follow-up): route key of the route-diversity slots of Stage 1 / 2A / 2B (one reserved slot per
  // route, then one per hull, then rank). Was res.topPaths[0] = the most frequent visited sequence of the candidate's short
  // simulation, which for a weak fleet is where it usually retreats ('A-B-E', 'A-B-E-J'): every retreat stop got a reserved
  // slot as if it were a route. Live 7-4 (bossFlagKill): weak fleets on four retreat stops took 4 of the 6 Stage 3 starts and
  // 1DE + 1BBV + 1CA + 1CVL + 2DD (2B #4, the same boss route as #1) got none. Fixture bossS: 22 of 43 maps had such keys.
  // Now the key is the skeleton's pure-route boss route (Stage 1 census: the most frequent boss path of its 240 seeded proxy
  // walks, sk.dominantPath; set by the routing rules, not by battle noise -- the most frequent boss path of the short
  // simulation was tried first and split 4-5 into sampling-noise routes). Candidates without a census skeleton (template
  // baseline / current fleet) take the census route of the same roster when Stage 1 routed it, else the most frequent boss
  // path of their simulation, 'OFF' if none of its top paths reaches the boss; whole-fleet-assignment variants keep their
  // elite's key. Count / reach objectives (target nodes) keep the old key.
  // constraints.stage2BossRouteKey === false restores the pre-66 key everywhere.
  const bossNodeIds = new Set(Object.keys(mapDef.nodes || {}).filter((k) => mapDef.nodes[k] && (mapDef.nodes[k].type === 'boss' || mapDef.nodes[k].isGoal)));
  const bossRouteKeyOn = !targetWeights && !reachNoBoss && constraints.stage2BossRouteKey !== false;
  // census route by roster (a roster is one skeleton: the enumeration yields each combination once; every macro candidate is
  // built from a skeleton's ships). The template baseline / current fleet (simKeyed) keep the key of their own simulation even
  // when Stage 1 routed the same roster: the second review suggested the census route for them too (one roster, one key), but on
  // the fixture the template then shared its route with its skeleton's macros and lost its Stage 3 start more often -- 3-4 bossS
  // seeds 1 / 2 / 3: -1.4 / 0.0 / -3.5 pp, 2-4 +1.6 -> 0.0 -- so the strong independent start keeps a route of its own.
  const censusRouteByRoster = bossRouteKeyOn ? new Map(routedSkeletons.map((x) => [rosterKey(x.ships), x.dominantPath])) : null;
  const simKeyed = new WeakSet();
  const censusKeyOf = (cand) => (bossRouteKeyOn && !simKeyed.has(cand) ? (censusRouteByRoster.get(rosterKey(cand.slots.map((sl) => sl.ship))) || null) : null);
  const routeKeyOf = (res, legacyFallback, skRoute = null) => {
    const tp = (res && res.topPaths) || [];
    if (!bossRouteKeyOn) return tp[0]?.path || legacyFallback;
    if (skRoute) return skRoute;
    for (const p of tp) if (bossNodeIds.has(p.path.slice(p.path.lastIndexOf('-') + 1))) return p.path;
    return 'OFF';
  };
  // Wave 84: sample size before a cut. Stage 1 / 2A / 2B each rank their candidates on one fixed sample (150 / 160 / 400 trials) and
  // cut by rank; where the objective is rare the ranks are noise (fixture 4-5, boss S 3~5%: the roster that ends best scored 1.0%
  // in 2B -- 4 wins -- and was no elite; only the union branch found it). So before the cut the contenders are re-run on a
  // larger sample of the same CRN seed (a trial's stream depends on the seed and its index, so the larger sample extends the
  // smaller one): a contender is a candidate not significantly below the keepN-th best (paired z > -zCut on the objective's
  // per-trial metric); x mult trials per round up to capN, until the contenders are the keepN best or the cap is reached.
  // Only `score` (and rr, the larger result) change: `res` stays the base sample that later pairings use. Rate / count
  // objectives whose per-trial metric is the objective (HULL_PROBE_OBJECTIVES), not reach runs. constraints.stageRaceCut: false =
  // the fixed samples (pre-84).
  const RACE_CUT = { zCut: 1.5, mult: 4 };
  const RACE_ZERO_KEYS = { bossS: ['bossA', 'bossReach'], bossFlagKill: ['bossA', 'bossReach'], bossA: ['bossReach'] }; // (Wave 95, §78)
  const raceCutOn = constraints.stageRaceCut !== false && HULL_PROBE_OBJECTIVES.has(objective) && !reachRun;
  const raceCutStats = {};
  const raceCutDiag = {}; // (Wave 95: + the pool size / the candidates the zero-score rule dropped; diagnostics hooks only)
  const cutMetricKey = OBJ.metricKeyOf(objective);
  const cutRes = (x) => x.rr || x.res;
  const raceCut = (tag, items, keepN, n0, capN, sd) => {
    if (!raceCutOn || items.length <= keepN) return;
    const st = { rounds: 0, reruns: 0, trials: n0 };
    const dg = { pool: items.length, zeroDropped: 0 }; // (Wave 95: diagnostics, not in the run's stats)
    const order = (a, b) => b.score - a.score || secRate(cutRes(b)) - secRate(cutRes(a)) || cutRes(b).rates.bossReach - cutRes(a).rates.bossReach;
    let field = items.filter((x) => x.res && x.res.trialMetrics && x.res.trialMetrics[cutMetricKey]);
    let n = n0;
    // Wave 95 (geminireview2 §78): a candidate that has not scored once in its sample is "not significantly below" a keepN-th
    // best with 0, 1 or 2 scores (z = 0, -1, -1.41 > -zCut), so on a hard map the whole pool was re-run -- fixture 5-5: all 343
    // of Stage 2A at 640 trials, a quarter of them never reaching the boss; with a wall cap the round's cost then stops the race
    // for everyone. For the boss objectives such a candidate is now a contender only when
    //  - it reached the boss at all (when the keepN-th best did), and
    //  - on the next keys of the order -- boss A (boss S / flagship-kill runs), then boss reach -- it is not significantly
    //    below the keepN-th best; a key on which it is significantly above settles it (the order is lexicographic: a route
    //    that arrives less often and wins more when it does stays in).
    // Candidates with a score are judged as before. When the rule leaves no challenger (or the keepN-th best never reached
    // the boss, so nothing behind it did), the kept candidates that reached the boss still get the cap's sample -- they had it
    // while the whole pool was re-run, and the order among them (which six start Stage 3) is noise on the base sample of a map
    // where the objective is that rare. constraints.stageRaceZero: false = the objective alone, as before.
    const zeroKeys = constraints.stageRaceZero !== false && RACE_ZERO_KEYS[cutMetricKey] ? RACE_ZERO_KEYS[cutMetricKey] : null;
    const anyHit = (arr) => { for (let i = 0; i < arr.length; i++) if (arr[i]) return true; return false; };
    while (n < capN && field.length > keepN) {
      field.sort(order);
      const kthM = cutRes(field[keepN - 1]).trialMetrics;
      const kth = kthM[cutMetricKey];
      let dropped = 0;
      let cont;
      if (zeroKeys && !anyHit(kth) && !zeroKeys.some((k) => anyHit(kthM[k]))) { cont = field.slice(0, keepN); dropped = field.length - keepN; } // (nothing behind it reached the boss)
      else cont = field.filter((x, i) => {
        if (i < keepN) return true;
        const xm = cutRes(x).trialMetrics;
        if (!(pairedCompare(kth, xm[cutMetricKey], true).z > -RACE_CUT.zCut)) return false;
        if (zeroKeys && !anyHit(xm[cutMetricKey])) {
          if (anyHit(kthM.bossReach) && !anyHit(xm.bossReach)) { dropped++; return false; }
          for (const k of zeroKeys) {
            const z = pairedCompare(kthM[k], xm[k], true).z;
            if (!(z > -RACE_CUT.zCut)) { dropped++; return false; }
            if (z >= RACE_CUT.zCut) break;
          }
        }
        return true;
      });
      dg.zeroDropped += dropped;
      const topOnly = cont.length <= keepN;
      if (topOnly && !dropped) break;
      const run = topOnly ? cont.filter((x) => anyHit(cutRes(x).trialMetrics.bossReach)) : cont;
      if (!run.length) break;
      // (time: the round's estimated cost must fit before the Stage 3 deadline; with no time passed since the start -- a frozen
      // test clock, a cap of a few seconds -- nothing is cut, as in Stage 1 / 2 themselves)
      const nNext = topOnly ? capN : Math.min(capN, n * RACE_CUT.mult);
      if (nowMs() > tStart && nowMs() + run.length * nNext * estMsPerSortie() * 1.10 > stage3DeadlineMs()) { markTruncated(`${tag}_race`); break; }
      n = nNext;
      const pfc = prefetchChunk(n);
      for (let i = 0; pfc && i < run.length; i += pfc) prefetch(run.slice(i, i + pfc).map((x) => ({ cand: x.cand, trials: n, seed: sd, collect: true })));
      for (const x of run) {
        x.rr = evaluate(x.cand, n, sd, true);
        x.score = objectiveScalar(x.rr, objective, constraints);
      }
      st.rounds++;
      st.reruns += run.length;
      st.trials = n;
      if (topOnly) { dg.topOnly = true; break; }
      field = cont;
    }
    if (st.rounds) raceCutStats[tag] = st;
    if (st.rounds || dg.zeroDropped) raceCutDiag[tag] = { ...st, ...dg };
  };
  const stage1Scored = [];
  const s1Built = new Array(shortSimSkeletons.length);
  // (Wave 74: ships = a roster of the skeleton's buckets in place of its own -- the hull probe; same profile and routing variant)
  // Wave 84: airLevel = the carriers' fighter target below air superiority (optimizer AIR_LEVELS; null = the AS target), by
  // default the level Stage 1 measured best for the skeleton (sk.airLevel)
  // §92 B: fleetAir = false: the skeleton's loadout without the fleet air step of the non-carriers (sk.fleetAir: Stage 1's choice)
  // (§92 A2: extra = profile fields merged last -- TU_S1's touch formations / touch / touchGear)
  const finishBuild = (r, picked) => buildCandidateFromAutoEquip(
    r.ships, mapDef, pool, hqLevel, r.profile, r.label, equipRules, fifthAfterFn, picked);
  // Wave 125 (from a user's fork of 1.1.0, as the other Wave 125 blocks): auto-equip runs of independent candidates on the worker pool
  // (mcPool.equipBatch: a worker returns pool ids only). The candidates are finished here, in the order of the requests -- unique
  // ids, required gear, fifth slot -- so the result is the in-thread one; constraints.parallelEquip: false = in-thread.
  const buildGroup = (requests) => {
    let picks;
    if (requests.length >= 4 && mcPool?.equipBatch && constraints.parallelEquip !== false) {
      try {
        picks = mcPool.equipBatch(mapId, hqLevel, pool, requests.map(({ ships, profile }) => ({ ships, profile })));
        parStats.equipJobs = (parStats.equipJobs || 0) + requests.length;
      } catch (_) {
        // a failed job can leave other replies queued: the whole group again in-thread, the pool is not used any more (as the census)
        mcPool = null;
        parStats.fallback = true;
      }
    }
    return requests.map((r, i) => finishBuild(r, picks && picks[i]));
  };
  const planS1 = (sk, ships = sk.ships, airLevel = sk.airLevel || null, fleetAir = sk.fleetAir, extra = null) => {
    const baseProf = {
      name: '默认配装',
      ...(airLevel ? { airLevel } : {}),
      ...(fleetAir === false ? { fleetAir: false } : {}),
      formation: (features.isPureASWMap || features.bossHasSubs) ? 5 : 1,
      antiSub: features.isPureASWMap ? 'full' : (features.bossHasSubs ? 'hybrid' : null),
      antiInstall: features.bossHasInstallation,
      cvAntiInstall: features.bossHasInstallation,
      aimASPlus: false,
      ddAACI: false,
      gaugePhase,
      ...glOpt,
      ...(constraints.stage2TinyReserve === false ? { tinyReserve: false } : {}), // (Wave 80 §66: no tiny-slot reservation on the default LoS order, opt-in)
      assumeHqSub,
      minDrumShips: sk.variant.useDrums ? 2 : 0,
      minRadarShips: sk.variant.useRadars ? 4 : 0,
      aimFastPlus: !!sk.variant.useFastPlus,
      aimFast: !!sk.variant.useFast,
      ...(sk.variant.useFastest ? { aimFastest: true } : {}), // (Wave 62: key absent otherwise)
      ...skeletonPhaseDProfile(sk),
      ...(sk.ddNoTCI ? { ddNoTCI: true } : {}), // (Wave 117 §98: Stage 1 chose two guns + radar for the high-luck destroyers)
      ...(extra || {}),
    };
    // Wave 61: objective 'tp' -> the roster starts with TP gear at its Stage 1 rung (3 S runs when reachable)
    if (tpObj) {
      const { T0, P } = tpT0P(ships);
      const t = TR.tpStage1Target(tpCtx.H, T0, P);
      if (t != null) baseProf.tpTarget = t;
    }
    return { ships, profile: lbx(baseProf), label: ships === sk.ships ? sk.label : summarizeCompLabel(ships) };
  };
  const buildS1Sk = (...args) => finishBuild(planS1(...args));
  const buildS1 = (i) => buildS1Sk(shortSimSkeletons[i], shortSimSkeletons[i].ships, null);
  // --- STAGE 0L (Phase L, design §5.4): the run's default land-based air squadrons ------------------------------------------
  // auto: <= 6 static variants (LP.buildDefaultLoadouts: fighters 0 / 1 / 2 x range extender), port / manual: the given squadrons;
  // then, when the targets are not fixed, <= 4 target variants {boss x2, boss + X, X x2} of the best (X = dangerous route nodes).
  // Each is evaluated on the template-baseline candidate (else the fixed roster's current loadout, else the first short-sim
  // skeleton) with 300 CRN trials (seed ^ 0x66666666); the best becomes defaultLbas, carried by every Stage 1 / 2 candidate
  // (autoEquip reservedUids). Its result gives the LBAS-reduced enemy fighter power for the air target (addendum A8).
  if (lbasRun) {
    const s0Seed = (seed ^ 0x66666666) >>> 0;
    const s0Trials = 600; // (review P3: 300 left many ties)
    const base0 = templateBaselineCand || currentCand || (shortSimSkeletons.length ? buildS1(0) : null);
    const shipUsed0 = new Set();
    for (const c of [templateBaselineCand, currentCand, base0]) if (c) for (const pid of getUsedPoolIds({ slots: c.slots })) shipUsed0.add(pid);
    const variants = LP.buildDefaultLoadouts(lbasCtx, shipUsed0);
    if (!variants.length) throw optimizerError(`${mapId} 基地航空队 auto：港区（仓库 + 基地）中没有能到达目标的陆航机体`, 422, 'NO_FEASIBLE_LBAS');
    const tried = [];
    let best = null;
    const tryVariants = (vs) => {
      if (!base0 || !vs.length) return;
      const cs = vs.map((v) => {
        const c = cloneCandidate(base0);
        fitLbas(c, v.lb, base0 === currentCand);
        return { v, c };
      });
      prefetch(cs.map((x) => ({ cand: x.c, trials: s0Trials, seed: s0Seed, collect: true })));
      for (const x of cs) {
        const res = evaluate(x.c, s0Trials, s0Seed, true);
        const score = objectiveScalar(res, objective, constraints);
        tried.push({ desc: x.v.desc, sig: x.c.lbas.sig, score: Number(score.toFixed(4)), bossS: res.rates.bossS, bossReach: res.rates.bossReach });
        if (!best || score > best.score || (score === best.score && res.rates.bossA > best.res.rates.bossA)) best = { lb: x.c.lbas, desc: x.v.desc, res, score };
      }
    };
    tryVariants(variants);
    if (best && !lbasRun.targetsFixed) tryVariants(LP.retargetVariants(lbasCtx, best.lb, best.res, 4));
    defaultLbas = best ? best.lb : variants[0].lb;
    lbasFpScale = best ? LP.fpScaleFromResult(best.res) : null;
    if (lbasFpScale) features.lbasFpScale = lbasFpScale;
    if (templateBaselineCand) fitLbas(templateBaselineCand, defaultLbas);
    if (currentCand) currentLbasNotes = fitLbas(currentCand, defaultLbas, true);
    lbasStage0 = { base: base0 ? base0.label : null, trials: s0Trials, seed: s0Seed, variants: tried, chosen: best ? best.desc : variants[0].desc, fpScale: lbasFpScale };
    lap('stage0L');
  }
  const s1Trials = wv('shortSimTrials', 150);
  // (benchmark _wide.shortSimAll on rate objectives: a skeleton's boss rate cannot exceed its pure-route reach, so once the
  // reach falls below the best short-sim rate - boundMarginPp the rest (lower reach) is skipped)
  const wideBound = wideAll && !targetWeights && (objective === 'bossS' || objective === 'bossA' || objective === 'bossFlagKill');
  let wideBest = -Infinity;
  // Wave 84: a skeleton with carriers is short-simmed at every air level (AS target, parity, denial, no fighters; identical
  // loadouts once) and scored by its best one, which its Stage 2 profiles inherit (sk.airLevel). Every cut ranked skeletons on
  // one loadout, and a carrier loadout aimed at an air superiority the fleet cannot reach is all fighters: live 7-5-3, the
  // 龍驤改 skeleton scored 6.7% and was cut here; without fighters it is the best of the map (47% after Stage 3 vs 38%).
  // constraints.stage1AirLevels: false = one loadout per skeleton (pre-84).
  const s1AirOn = constraints.stage1AirLevels !== false && !features.isPureASWMap;
  // (Wave 117 §98: the high-luck destroyer twins -- surface maps only: on anti-sub / installation-boss maps the destroyers get
  //  their anti-sub / anti-installation loadouts, the torpedo branch is never reached)
  const ddLuckS1On = constraints.ddLuckStage1 !== false && !features.isPureASWMap && !features.bossHasSubs && !features.bossHasInstallation;
  const ddLuckS1 = { skeletons: 0, sims: 0, tci: 0, da: 0 };
  // The short-sim loadouts of the skeletons first .. end - 1 (s1Built), built in two groups (Wave 125: buildGroup): the default and the
  // air levels, then the destroyer twins of what is left of them. A skeleton keeps the first of equal loadouts, over both groups.
  // (§92 B: a skeleton with a hull able to carry a fighter outside the carriers -- fahOf, none on the benchmark ports -- is
  // short-simmed at every air level too, and once more without the fleet air step: the loadout before)
  // Wave 117 (geminireview3 §98-1): a skeleton with a destroyer of luck >= 40 (isHighLuckDD) on a surface map is short-simmed
  // once more per loadout above with those destroyers on two guns + radar (dd: profile.ddNoTCI) -- the default gives them
  // their torpedo cut-in, which costs 4~17pp boss S on 3-2 / 3-5 / 3-3 / 7-3-2 and wins 7~20pp on 5-3 / 7-5-3 (review data);
  // the pick below decides per skeleton. constraints.ddLuckStage1: false = none.
  const prepareS1 = (first, end) => {
    const seen = new Map();
    const queue = [];
    const plan = (i, level, fleetAir, dd) => {
      const sk = shortSimSkeletons[i];
      const request = planS1(sk, sk.ships, level, fleetAir === false ? false : null, dd ? { ddNoTCI: true } : null);
      queue.push({ ...request, i, level, fleetAir, dd });
    };
    const flush = () => {
      const results = buildGroup(queue);
      queue.forEach(({ i, level, fleetAir, dd }, k) => {
        const cand = results[k], key = candidateSignature(cand, pool, runRc);
        if (seen.get(i).has(key)) return;
        seen.get(i).add(key);
        s1Built[i].push({ level, ...(fleetAir === false ? { fleetAir } : {}), ...(dd ? { dd } : {}), cand });
      });
      queue.length = 0;
    };
    for (let i = first; i < end; i++) {
      const { ships } = shortSimSkeletons[i];
      seen.set(i, new Set());
      s1Built[i] = [];
      plan(i, null);
      const skFah = ships.some(fahOf);
      if (s1AirOn && (ships.some(isCarrier) || skFah)) {
        for (const level of AIR_LEVELS) plan(i, level);
        if (skFah) plan(i, null, false);
      }
    }
    flush();
    if (ddLuckS1On) {
      for (let i = first; i < end; i++) {
        if (!shortSimSkeletons[i].ships.some(isHighLuckDD)) continue;
        for (const v of s1Built[i]) plan(i, v.level, v.fleetAir, true);
      }
      flush();
    }
  };
  let s1AirSims = 0;
  for (let i = 0; i < shortSimSkeletons.length; i++) {
    if (wideBound && reachOf(shortSimSkeletons[i]) < wideBest - wv('boundMarginPp', 10)) { wideStats.boundStopAt = i; break; }
    if (i >= 6 && nowMs() >= stage3DeadlineMs() - 1200) {
      markTruncated('stage1_sim');
      break;
    }
    const pfc = prefetchChunk(s1Trials);
    if (pfc && i % pfc === 0) {
      const reqs = [];
      const end = Math.min(shortSimSkeletons.length, i + pfc);
      prepareS1(i, end);
      for (let j = i; j < end; j++) {
        for (const v of s1Built[j]) {
          if (rulesGate && !rulesGate(v.cand)) continue; // Wave 28 (never with no rules)
          reqs.push({ cand: v.cand, trials: s1Trials, seed: stage1SimSeed, collect: true });
        }
      }
      prefetch(reqs);
    }
    const sk = shortSimSkeletons[i];
    const vars = s1Built[i].filter((v) => !(rulesGate && !rulesGate(v.cand)));
    if (!vars.length) { equipRuleStats.stage1Dropped++; continue; } // Wave 28: repair could not satisfy
    let pick = null;
    let pickDD = null; // (Wave 117: the best of the high-luck destroyer twins, apart)
    for (const v of vars) {
      const res = evaluate(v.cand, s1Trials, stage1SimSeed, true);
      const score = objectiveScalar(res, objective, constraints);
      if (v.dd) ddLuckS1.sims++;
      else if (v.level || v.fleetAir === false) s1AirSims++;
      const better = (p) => !p || score > p.score || (score === p.score && (secRate(res) > secRate(p.res) || (secRate(res) === secRate(p.res) && res.rates.bossReach > p.res.rates.bossReach)));
      if (v.dd) { if (better(pickDD)) pickDD = { ...v, res, score }; } else if (better(pick)) pick = { ...v, res, score };
    }
    // Wave 117 (§98-1): two guns + radar unless the torpedo cut-in is better on the paired sample (classifyPairedImprovement at
    // DD_LUCK.zTci: the objective -- or its cost tie-break -- clearly ahead): the gun loadout is the general one and the cheaper
    // one, and on a level map (1-4: 93.1 vs 93.2%) a torpedo start was kept to the end -- one destroyer's step back to guns was
    // too small for Stage 3's gate. The choice rides on the skeleton (sk.ddNoTCI: Stage 2 profiles, the other Stage 1 builds).
    if (pickDD) {
      ddLuckS1.skeletons++;
      const tci = !!pick && classifyPairedImprovement(pickDD.res, pick.res, objective, constraints, DD_LUCK.zTci) !== null;
      if (tci) ddLuckS1.tci++; else { ddLuckS1.da++; pick = pickDD; }
      sk.ddLuck = tci ? 'TCI' : 'DA';
      if (!tci) sk.ddNoTCI = true;
    }
    const { cand, res } = pick;
    sk.airLevel = pick.level;
    if (pick.fleetAir === false) sk.fleetAir = false; // (§92 B: Stage 2 inherits it)
    if (wideStats) wideStats.shortSimRun++;
    if (wideBound) wideBest = Math.max(wideBest, pick.score);
    if (wideAll) s1Built[i] = null; // (thousands of skeletons: keep only the scored copy)
    const domPath = routeKeyOf(res, sk.dominantPath, sk.dominantPath);
    stage1Scored.push({ sk, cand, res, score: pick.score, domPath });
  }
  raceCut('stage1', stage1Scored, wv('stage1Keep', 16) + wv('stage1Ties', 6), s1Trials, wv('s1RaceCap', 600), stage1SimSeed); // (Wave 84)
  stage1Scored.sort((a, b) => b.score - a.score || secRate(cutRes(b)) - secRate(cutRes(a)) || cutRes(b).rates.bossReach - cutRes(a).rates.bossReach);
  // Route-diversity reservation only for competitive skeletons (score floor 20pp below the best, as in 2A/2B): without the floor,
  // weak skeletons on rare routes could take reserved slots and push a rank-6 skeleton out (3-3 seed 1, P2-26).
  const floor1 = calcDiversityFloor(stage1Scored[0]?.score, objective, 20, 2500);
  const topSkeletons = selectDiverseByKey(stage1Scored, (x) => x.domPath, wv('stage1Keep', 16), wv('stage1PerPath', 2), floor1);
  // Seed robustness (P2-26): additionally keep skeletons that are statistically indistinguishable from the stage best
  // (paired z > -1.0 on the shared 150-trial CRN sample) instead of cutting purely by rank.
  const tieKey = OBJ.metricKeyOf(objective);
  widenStats.stage1 = addStatisticalTies(stage1Scored, topSkeletons, tieKey, wv('stage1Ties', 6), -1.0, (x) => rosterKey(x.sk.ships));
  // Wave 84: the map's air level for single-carrier re-equips (Stage 3 ship swaps, final hull polish): the level most kept carrier
  // skeletons scored best with, when that is below air superiority (ties: the higher level)
  if (s1AirOn && constraints.stage3AirFallback !== false) {
    const cnt = new Map();
    for (const x of topSkeletons) if (x.sk.ships.some(isCarrier)) cnt.set(x.sk.airLevel || 'as', (cnt.get(x.sk.airLevel || 'as') || 0) + 1);
    const lvBest = ['as', ...AIR_LEVELS].reduce((b, lv) => ((cnt.get(lv) || 0) > (cnt.get(b) || 0) ? lv : b), 'as');
    if (lvBest !== 'as') features.mapAirLevel = lvBest;
    // Wave 95 (geminireview2 §79): the same vote among the skeletons of each carrier count ({ count: level }; ties: the higher
    // level). A count with a single kept skeleton has no entry (no cap): one 150-trial comparison is no vote.
    // constraints.stage3AirByCarriers: false = the one vote above for every fleet.
    if (constraints.stage3AirByCarriers !== false) {
      const byN = new Map();
      for (const x of topSkeletons) {
        const nCv = x.sk.ships.filter(isCarrier).length;
        if (!nCv) continue;
        const m = byN.get(nCv) || new Map();
        m.set(x.sk.airLevel || 'as', (m.get(x.sk.airLevel || 'as') || 0) + 1);
        byN.set(nCv, m);
      }
      features.mapAirLevelByCv = {};
      for (const [nCv, m] of byN) {
        if ([...m.values()].reduce((x, y) => x + y, 0) < 2) continue;
        features.mapAirLevelByCv[nCv] = ['as', ...AIR_LEVELS].reduce((b, lv) => ((m.get(lv) || 0) > (m.get(b) || 0) ? lv : b), 'as');
      }
    }
  }
  // Wave 117 (§98): the loadout of a high-luck destroyer swapped in by the single-ship re-equip (Stage 3 hull swaps, the final
  // polish: equipSingleShipFromPoolCore) -- her torpedo cut-in only when most kept skeletons measured with one chose it (ties and
  // no measured skeleton: two guns + radar; Stage 3's DD modes still try TCI / TTL / MTR on her). Off: always the torpedoes.
  if (ddLuckS1On) {
    const votes = topSkeletons.filter((x) => x.sk.ddLuck);
    features.ddLuckDA = !(votes.filter((x) => x.sk.ddLuck === 'TCI').length * 2 > votes.length);
  }
  // Optional diagnostics (constraints._trace = {}): stage survivor lists, for seed-stability analysis only
  const trace = constraints._trace && typeof constraints._trace === 'object' ? constraints._trace : null;
  const trItem = (cand, res, extra = {}) => ({ sk: canonicalCompKey(cand.slots.map((sl) => sl.ship)), label: cand.label, S: res.rates.bossS, reach: res.rates.bossReach, ...extra });
  const trN = (x) => (x.rr ? { S: x.rr.rates.bossS, n: x.rr.trials || undefined, S0: x.res.rates.bossS } : {}); // (Wave 84: the raced sample)
  if (trace) {
    trace.viable = viableSkeletons.slice(0, 300).map((x, i) => ({ sk: canonicalCompKey(x.ships), label: x.label, reach: x.bossReach, battles: battlesOf(x), ...(reachRun ? { targetReach: x.targetReach } : {}), path: x.dominantPath, power: Math.round(fleetStaticPower(x.ships, features.isPureASWMap, features.aswCtx, features.scoreOpts)), shortSim: shortSimSkeletons.includes(x), rank: i + 1 }));
    trace.stage1 = stage1Scored.map((x) => trItem(x.cand, x.res, { kept: topSkeletons.includes(x), ...(x.sk.airLevel ? { air: x.sk.airLevel } : {}), ...(reachRun ? { score: x.score } : {}), ...trN(x) }));
    if (taskActive) trace.rawSkeletonRosters = rawSkeletons.map((sk) => sk.ships.map((s) => s.rosterId)); // Wave 26 diagnostics
    // Phase D diagnostics: rosters / branch choices of the viable skeletons (named-ship buckets, E1 v2 Stage 1 combos)
    trace.viableRosters = viableSkeletons.slice(0, 300).map((x) => ({ ids: x.ships.map((s) => s.rosterId), routeChoice: x.routeChoice || null, variant: x.variant }));
    trace.pool = pool.map((e) => ({ id: e.id, lv: e.lv || 0, t2: e.type2, name: e.name })); // (§94: the pool ids of trace.stage3 slots)
  }

  // ---- Wave 99 (geminireview3 §85, follow-up): the night main-gun cut-in in the roster choice ----
  // Every cut ranked a skeleton on its starting loadout -- two main guns on a battleship --, so a roster that is only good with
  // the cut-in (one more battleship against a high-armor boss) lost here, and the final polish never saw it. Each short-simmed
  // skeleton is measured once more with the cut-in loadouts (nightGunProfile: the main guns of every battleship; of every
  // cruiser too; Wave 100: the torpedoes of every cruiser -- two torpedoes fire x1.5 twice and trigger more often than three
  // main guns --, alone and beside the battleships' main guns) on the same sample, beside the search: the scores, the cuts
  // and the kept skeletons above are not touched.
  // The loadouts that beat their skeleton's own result there (paired z >= zScreen; one per skeleton, the best keep) are
  // measured again on a larger fresh sample; those confirmed (z >= zConfirm) are remembered, and after Stage 2 the best
  // maxElites of them join the elites as extra Stage 3 starts -- as the rescued skeletons do: after the base elites, on a race
  // budget of their own -- when they score no lower than the median base elite on the 2B sample. A map where the cut-in
  // does not pay has none, and its search is the one it was (the sorties are counted apart: stats.stage1NightGuns).
  // Only in the full default search (as the polish candidates: not with maxMovesPerElite / union: false, nor in a union
  // branch's own search), for the rate / count objectives, not with a fixed roster (nothing to choose).
  // constraints.stage1NightGuns: false = none; polishNightGuns: false / pre84 turn it off as well.
  // (zConfirm 3.0: up to keep loadouts are confirmed on every map -- at 2.5 the two benchmark ports had five marginal passes on
  // 86 maps (z 2.51 ~ 2.72, +0.8 ~ +1.5pp), about what chance gives; the real cases are z 3.2 ~ 7. The median: a start has to
  // be worth a Stage 3 run of its own -- fixture 1-4, 91.0 against starts of 93 ~ 97, is not)
  const NG_S1 = { zScreen: 0.5, keep: 8, confirmTrials: 1200, zConfirm: 3.0, maxElites: 2 };
  const ngS1On = constraints.stage1NightGuns !== false && constraints.polishNightGuns !== false && unionWanted && !constraints._unionBranch
    && !features.isPureASWMap && HULL_PROBE_OBJECTIVES.has(objective) && !reachRun && !isFixedRoster && !wideAll;
  const ngS1 = { tried: 0, screened: 0, confirmed: [], sorties: 0 };
  // Wave 101: should the profiles also take a teammate's better item, as the polish candidates do? Measured, and left off:
  // with every profile made a second time that way (constraints.stage1NightGunMates: true) the live port gets other loadouts
  // on 29 of 43 maps (533 more in all; the fixture port none -- its free guns are as good as the ships'), and on all 86 maps
  // of the two ports the confirmed skeletons, their gains and the extra starts are the same, to the digit. A profile equips
  // every battleship / cruiser of the fleet, so moving a gun from one of them to another moves the same firepower around;
  // what the exchange is good for -- one ship firing the fleet's best guns -- is the polish's business, where it is offered
  // for the plan that is left (nightGunMoves).
  const ngProfiles = constraints.stage1NightGunMates === true ? [...NIGHT_GUN_PROFILES, ...NIGHT_GUN_PROFILES.map(([m, zh]) => [m, `${zh}·调队友`, true])] : NIGHT_GUN_PROFILES;
  // Wave 102 (geminireview3 §86-1): the time checks of every other step. It was started only with 5 s left before the Stage 3
  // deadline and skipped silently otherwise -- a run on a slower clock lost the extra starts (and their plan) without a
  // truncation mark; with a cap of a few seconds it was skipped even on a frozen clock. Now each part -- the screen of all
  // profiles, then the confirmation -- starts when its estimated sorties fit before the deadline (with no time passed since the
  // start nothing is cut, as everywhere); a part that does not fit is not run and marks the optional stage
  // 'stage1_night_guns' (the search then runs without extra starts, as before Wave 99).
  const ngFits = (sorties) => !(nowMs() > tStart && nowMs() + sorties * estMsPerSortie() * 1.10 > stage3DeadlineMs());
  if (ngS1On) {
    const mKey = OBJ.metricKeyOf(objective);
    const pairOf = (a, b) => pairedCompare(a.trialMetrics[mKey], b.trialMetrics[mKey], true);
    const list = [];
    for (const x of stage1Scored) {
      const seenP = new Set();
      for (const [mode, zh, mates] of ngProfiles) {
        const c = nightGunProfile(x.cand, pool, mode, !!mates, !!features.exJoint);
        if (!c) continue;
        refreshArLoadout(c, pool, mapDef, hqLevel, features, gaugePhase, gaugeLeft);
        if (!legalizeCandidateSlots(c, pool) || candHasDuplicatePoolIds(c) || (rulesGate && !rulesGate(c))) continue;
        const sg = candidateSignature(c, pool, runRc);
        if (seenP.has(sg)) continue;
        seenP.add(sg);
        c.moves = [...(x.cand.moves || []), `${NIGHT_GUN_START}(${zh})`];
        list.push({ x, c });
      }
    }
    ngS1.tried = list.length;
    if (list.length && !ngFits(list.length * s1Trials + Math.min(NG_S1.keep, list.length) * 2 * NG_S1.confirmTrials)) {
      markTruncated('stage1_night_guns');
      ngS1.stopped = 'time';
      list.length = 0;
    }
    prefetch(list.map((q) => ({ cand: q.c, trials: s1Trials, seed: stage1SimSeed, collect: true })));
    for (const q of list) {
      const cmp = pairOf(evaluate(q.x.cand, s1Trials, stage1SimSeed, true), evaluate(q.c, s1Trials, stage1SimSeed, true));
      q.z = cmp.z;
      q.d = cmp.meanDiff;
    }
    ngS1.sorties += list.length * s1Trials;
    const bySk = new Map();
    for (const q of list) if (q.d > 0 && q.z >= NG_S1.zScreen && (!bySk.has(q.x) || q.z > bySk.get(q.x).z)) bySk.set(q.x, q);
    const scr = [...bySk.values()].sort((a, b) => b.z - a.z).slice(0, NG_S1.keep);
    ngS1.screened = scr.length;
    let scrRun = scr;
    if (scr.length && !ngFits(scr.length * 2 * NG_S1.confirmTrials)) {
      markTruncated('stage1_night_guns');
      ngS1.stopped = 'time';
      scrRun = [];
    }
    const sC = (stage1SimSeed ^ 0x6e677331) >>> 0;
    prefetch(scrRun.flatMap((q) => [q.x.cand, q.c]).map((cand) => ({ cand, trials: NG_S1.confirmTrials, seed: sC, collect: true })));
    for (const q of scrRun) {
      const res = evaluate(q.c, NG_S1.confirmTrials, sC, true);
      const cmp = pairOf(evaluate(q.x.cand, NG_S1.confirmTrials, sC, true), res);
      ngS1.sorties += 2 * NG_S1.confirmTrials;
      if (cmp.meanDiff > 0 && cmp.z >= NG_S1.zConfirm) ngS1.confirmed.push({ cand: q.c, score: objectiveScalar(res, objective, constraints), z: cmp.z, d: cmp.meanDiff });
    }
    if (trace) trace.stage1NightGuns = { tried: ngS1.tried, ...(ngS1.stopped ? { stopped: ngS1.stopped } : {}), screened: scr.map((q) => ({ label: q.c.label, move: q.c.moves[q.c.moves.length - 1], z: Number(q.z.toFixed(2)) })),
      confirmed: ngS1.confirmed.map((q) => ({ label: q.cand.label, move: q.cand.moves[q.cand.moves.length - 1], z: Number(q.z.toFixed(2)), d: Number((100 * q.d).toFixed(2)) })) };
  }

  // ---- §92 A2 (geminireview3 §92-2): touch units in the roster choice (TU_S1) ----
  // A skeleton takes the first hulls of each bucket (pool order: shipScore, no touch term), so a touch unit ranked lower --
  // Nelson behind 武蔵 / 長門, 金剛丙 + 比叡丙 behind Iowa + Bismarck, Colorado, the QE / Richelieu pairs -- never reached a
  // Stage 1 roster, Stage 2 only reorders the ships a skeleton holds, and a one-ship swap without the touch order / formation
  // (Stage 3, the final hull polish) is worse than the plan it would complete: a two-step valley (synthetic 5-3: 金剛丙 / 比叡丙
  // in 0 of 252 viable skeletons; on the top skeleton they give boss S 25.9 -> 34.0%, with the flagship's radar 39.8%).
  // Built like the night cut-in measurement (NG_S1), beside the search -- the scores, cuts and kept skeletons above stay: for
  // the best parents kept skeletons with a battleship slot, the rosters of touchUnitRosters (free battleship hulls replacing
  // one / two battleship slots so that the engine's matchers give a touch, on the bare ships) are built in the touch order
  // with the touch formations of touchProfilesFor (boss / whole route; Kongou-class unchanged) and the hotspot plans of
  // touchHotspotProfilesFor (the parent's taiha nodes), each plain and with the touch gear (touchGear), short-simmed paired
  // against the parent; the best per roster passing zScreen is confirmed on a fresh larger sample (zConfirm), and after Stage 2
  // the best maxElites join the elites as extra Stage 3 starts (no race-share rank; a winner grown from one must beat the
  // polished base leader with z >= zAccept: the Wave 99 rules, isNightGunPlan). Dormant on a port without a touch-capable
  // flagship (the gate below); not in union branches, not with a fixed roster (D5: the NG_S1 thresholds and scope).
  // constraints.stage1TouchUnits: false (pre84) = none; a cut for time marks the optional stage 'stage1_touch_units'.
  const TU_S1 = { parents: 6, perParent: 3, maxVariants: 12, zScreen: 0.5, keep: 8, confirmTrials: 1200, zConfirm: 3.0, maxElites: 2 };
  const tuS1On = constraints.stage1TouchUnits !== false && unionWanted && !constraints._unionBranch
    && !features.isPureASWMap && HULL_PROBE_OBJECTIVES.has(objective) && !reachRun && !isFixedRoster && !wideAll
    && usable.some(SA.isTouchFlagship);
  const tuS1 = { parents: 0, rosters: 0, tried: 0, screened: 0, confirmed: [], sorties: 0 };
  // (the fleet rules a touch roster keeps: task constraints, locked ships, the map's fleet limits)
  const touchFleetOk = (ships) => (!compiled || FC.fleetSatisfies(ships, compiled).ok) && holdsLocked(ships) && holdsFixed(ships) && (!fleetLimitPred || fleetLimitPred(ships));
  if (tuS1On) {
    const mKey = OBJ.metricKeyOf(objective);
    const pairOf = (a, b) => pairedCompare(a.trialMetrics[mKey], b.trialMetrics[mKey], true);
    const baseForm = features.bossHasSubs ? 5 : 1;
    const parents = topSkeletons.slice().sort((a, b) => b.score - a.score).filter((x) => x.sk.ships.some(isBB)).slice(0, TU_S1.parents);
    const list = [];
    for (const x of parents) {
      const inSk = new Set(x.sk.ships.map((sh) => shipIdentityKey(sh)));
      const free = usable.filter((h) => isBB(h) && !inSk.has(shipIdentityKey(h)));
      const rosters = touchUnitRosters(x.sk.ships, free, { flagshipTypes, flagPred, lockedIds, checksSpeed: !!features.checksSpeed, fleetOk: touchFleetOk,
        power: (ships) => fleetStaticPower(ships, features.isPureASWMap, features.aswCtx, features.scoreOpts), perParent: TU_S1.perParent, kongouByShip: kongouByShipOn });
      if (!rosters.length) continue;
      tuS1.parents++;
      tuS1.rosters += rosters.length;
      const hs = touchV2 ? touchHotspotNodes(mapDef, ENEMIES, cutRes(x), { exclude: [features.bossNode], nightAir: features.nightAir }) : [];
      const base = [{ name: '默认配装', formation: baseForm }];
      const seenP = new Set();
      let nV = 0;
      for (const r of rosters) {
        for (const p of [...touchProfilesFor(r.arr, base, features.bossNode, 1), ...touchHotspotProfilesFor(r.arr, base, hs)]) {
          for (const gear of (touchGearOn ? [false, true] : [false])) {
            if (nV >= TU_S1.maxVariants) break;
            const c = buildS1Sk(x.sk, r.ships, x.sk.airLevel || null, undefined, { formation: p.formation || baseForm, ...(p.bossFormation ? { bossFormation: p.bossFormation } : {}),
              ...(p.nodeForms ? { nodeForms: p.nodeForms } : {}), touch: r.kind, ...(gear ? { touchGear: true } : {}) });
            if (!legalizeCandidateSlots(c, pool) || candHasDuplicatePoolIds(c) || (rulesGate && !rulesGate(c))) continue;
            const sg = candidateSignature(c, pool, runRc);
            if (seenP.has(sg)) continue;
            seenP.add(sg);
            nV++;
            c.label = `${c.label} | ${p.name}${gear ? '+特攻配装' : ''}`;
            c.moves = [...(x.cand.moves || []), `${TOUCH_UNIT_START}(${r.label}:${r.drop.map((sh) => sh.name).join('+')}→${r.add.map((sh) => sh.name).join('+')})`];
            list.push({ x, r, c });
          }
        }
      }
    }
    tuS1.tried = list.length;
    const tuFits = (sorties) => !(nowMs() > tStart && nowMs() + sorties * estMsPerSortie() * 1.10 > stage3DeadlineMs());
    if (list.length && !tuFits(list.length * s1Trials + Math.min(TU_S1.keep, list.length) * 2 * TU_S1.confirmTrials)) {
      markTruncated('stage1_touch_units');
      tuS1.stopped = 'time';
      list.length = 0;
    }
    prefetch(list.map((q) => ({ cand: q.c, trials: s1Trials, seed: stage1SimSeed, collect: true })));
    for (const q of list) {
      const cmp = pairOf(evaluate(q.x.cand, s1Trials, stage1SimSeed, true), evaluate(q.c, s1Trials, stage1SimSeed, true));
      q.z = cmp.z;
      q.d = cmp.meanDiff;
    }
    tuS1.sorties += list.length * s1Trials;
    const byRoster = new Map(); // (the best variant per parent and roster)
    for (const q of list) if (q.d > 0 && q.z >= TU_S1.zScreen && (!byRoster.has(q.r) || q.z > byRoster.get(q.r).z)) byRoster.set(q.r, q);
    const scr = [...byRoster.values()].sort((a, b) => b.z - a.z).slice(0, TU_S1.keep);
    tuS1.screened = scr.length;
    let scrRun = scr;
    if (scr.length && !tuFits(scr.length * 2 * TU_S1.confirmTrials)) {
      markTruncated('stage1_touch_units');
      tuS1.stopped = 'time';
      scrRun = [];
    }
    const sC = (stage1SimSeed ^ 0x74750001) >>> 0;
    prefetch(scrRun.flatMap((q) => [q.x.cand, q.c]).map((cand) => ({ cand, trials: TU_S1.confirmTrials, seed: sC, collect: true })));
    for (const q of scrRun) {
      const res = evaluate(q.c, TU_S1.confirmTrials, sC, true);
      const cmp = pairOf(evaluate(q.x.cand, TU_S1.confirmTrials, sC, true), res);
      tuS1.sorties += 2 * TU_S1.confirmTrials;
      if (cmp.meanDiff > 0 && cmp.z >= TU_S1.zConfirm) tuS1.confirmed.push({ cand: q.c, score: objectiveScalar(res, objective, constraints), z: cmp.z, d: cmp.meanDiff });
    }
    if (trace) trace.stage1TouchUnits = { parents: tuS1.parents, rosters: tuS1.rosters, tried: tuS1.tried, ...(tuS1.stopped ? { stopped: tuS1.stopped } : {}),
      screened: scr.map((q) => ({ label: q.c.label, move: q.c.moves[q.c.moves.length - 1], z: Number(q.z.toFixed(2)) })),
      confirmed: tuS1.confirmed.map((q) => ({ label: q.cand.label, move: q.cand.moves[q.cand.moves.length - 1], z: Number(q.z.toFixed(2)), d: Number((100 * q.d).toFixed(2)) })) };
  }

  lap('stage1Sim');
  if (constraints._stage1Only === 'sim') { // (diagnostics: Stage 1 short-sim scores, survivors)
    return {
      mode: 'stage1sim', mapId, shortSim: shortSimSkeletons.length,
      scored: stage1Scored.map((x) => ({ ids: x.cand.slots.map((sl) => sl.ship.rosterId), label: x.cand.label, score: x.score, rates: x.res.rates, path: x.domPath, kept: topSkeletons.includes(x),
        raced: !!x.rr, air: x.sk.airLevel || null, carriers: x.sk.ships.filter(isCarrier).length, // (Wave 95: re-run before the cut / the skeleton's air level / its carriers)
        ...(x.sk.ddLuck ? { ddLuck: x.sk.ddLuck } : {}) })), // (Wave 117: the high-luck destroyer choice)
      ...(ddLuckS1.skeletons ? { ddLuckStage1: { ...ddLuckS1 } } : {}),
      stageRaceCut: raceCutDiag, airLevel: features.mapAirLevel || null, airLevelByCv: features.mapAirLevelByCv || null, // (Wave 95)
    };
  }
  // --- STAGE 1H (Wave 74): hull probe (see HULL_PROBE) ---
  // Opt-in (constraints.hullProbe === true): the 3 x 42-map benchmark found no average gain (see HULL_PROBE). Not with a fixed
  // roster or the diagnostics modes.
  let hullProbeStats = null;
  if (constraints.hullProbe === true && !isFixedRoster && !constraints._stage1Only && topSkeletons.length
    && HULL_PROBE_OBJECTIVES.has(objective) && !reachRun) {
    const tP0 = nowMs();
    const sP0 = totalSimSorties;
    const probeSeed = (seed ^ 0x5a5a5a5a) >>> 0;
    const tieKeyH = OBJ.metricKeyOf(objective);
    const kept = topSkeletons.slice().sort((a, b) => b.score - a.score);
    const bucketsOut = [];
    const found = [];
    for (const bk of buckets) {
      if (bk.ships.length < 2) continue;
      // (geminireview2 §48: a must-include ship shares its bucket key with the free hulls of its stype but is no bucket member --
      // never a probe position, else the probe swapped it out and Stage 3 then moved the free hull across stypes)
      const freeOf = (sh) => bucketKey(sh) === bk.key && !lockedIds.has(sh.rosterId);
      const probes = kept.filter((x) => x.sk.ships.some(freeOf)).slice(0, HULL_PROBE.probes);
      if (!probes.length) continue;
      const pairs = [];
      for (const x of probes) x.sk.ships.forEach((sh, j) => { if (freeOf(sh)) pairs.push({ x, j }); });
      // (hullsAt(pi) -> the hulls to evaluate at position pi; a hull holding another position of that skeleton is skipped)
      const jobsFor = (hullsAt, trials, collect) => {
        const jobs = [];
        pairs.forEach((pr, pi) => {
          const others = new Set(pr.x.sk.ships.filter((_, k) => k !== pr.j).map(shipIdentityKey));
          for (const h of hullsAt(pi)) {
            if (others.has(shipIdentityKey(h))) continue;
            const ships = pr.x.sk.ships.slice();
            ships[pr.j] = h;
            const cand = buildS1Sk(pr.x.sk, ships);
            if (rulesGate && !rulesGate(cand)) continue;
            jobs.push({ pi, h, cand, seed: (probeSeed + pi * 7919) >>> 0 });
          }
        });
        prefetch(jobs.map((jb) => ({ cand: jb.cand, trials, seed: jb.seed, collect })));
        for (const jb of jobs) jb.res = evaluate(jb.cand, trials, jb.seed, collect);
        return jobs;
      };
      // screening over all positions (mean score difference to the other hulls at the same position)
      let alive = bk.ships.slice(0, HULL_PROBE.maxHulls);
      for (const { trials, keep } of HULL_PROBE.rounds) {
        if (alive.length <= 1) break;
        const byPair = new Map();
        for (const jb of jobsFor(() => alive, trials, false)) {
          if (!byPair.has(jb.pi)) byPair.set(jb.pi, []);
          byPair.get(jb.pi).push({ h: jb.h, sc: objectiveScalar(jb.res, objective, constraints) });
        }
        const acc = new Map();
        for (const list of byPair.values()) {
          if (list.length < 2) continue;
          const mean = list.reduce((q, r) => q + r.sc, 0) / list.length;
          for (const { h, sc } of list) { const t = acc.get(h) || { s: 0, n: 0 }; t.s += sc - mean; t.n++; acc.set(h, t); }
        }
        alive = alive.filter((h) => acc.has(h)).map((h, i) => ({ h, i, v: acc.get(h).s / acc.get(h).n }))
          .sort((p1, p2) => p2.v - p1.v || p1.i - p2.i).slice(0, keep).map((t) => t.h);
      }
      // confirmation per position: the survivors against the hull the skeleton fields there, paired per trial
      const occ = (pi) => pairs[pi].x.sk.ships[pairs[pi].j];
      const per = new Map(); // `${pi}|${rosterId}` -> per-trial metric
      for (const jb of jobsFor((pi) => [occ(pi), ...alive.filter((h) => h !== occ(pi))], HULL_PROBE.confirmTrials, true)) {
        const arr = jb.res && jb.res.trialMetrics && jb.res.trialMetrics[tieKeyH];
        if (arr) per.set(`${jb.pi}|${jb.h.rosterId}`, arr);
      }
      const bFound = [];
      pairs.forEach((pr, pi) => {
        const base = per.get(`${pi}|${occ(pi).rosterId}`);
        if (!base) return;
        let best = null;
        for (const h of alive) {
          if (h === occ(pi)) continue;
          const arr = per.get(`${pi}|${h.rosterId}`);
          if (!arr) continue;
          const c = pairedCompare(base, arr, true);
          if (c.z >= HULL_PROBE.zPromote && (!best || c.z > best.z)) best = { x: pr.x, j: pr.j, h, z: c.z, d: c.meanDiff };
        }
        if (best) { found.push(best); bFound.push(best); }
      });
      bucketsOut.push({ key: bk.key, probes: probes.length, positions: pairs.length, hulls: Math.min(bk.ships.length, HULL_PROBE.maxHulls),
        confirmed: alive.map((h) => h.name),
        found: bFound.map((f) => ({ skeleton: f.x.sk.label, from: f.x.sk.ships[f.j].name, to: f.h.name, z: Number(f.z.toFixed(2)), d: Number((100 * f.d).toFixed(2)) })) });
    }
    // the variants join the Stage 1 survivors (strongest evidence first, at most maxVariants; a roster already short-simulated
    // rejoins with its Stage 1 entry); scored on the Stage 1 sample like every survivor
    const added = [];
    const keptKeys = new Set(topSkeletons.map((x) => rosterKey(x.sk.ships)));
    const scoredBy = new Map(stage1Scored.map((x) => [rosterKey(x.sk.ships), x]));
    for (const f of found.sort((p1, p2) => p2.z - p1.z)) {
      if (added.length >= HULL_PROBE.maxVariants) break;
      const ships = f.x.sk.ships.slice();
      ships[f.j] = f.h;
      const key = rosterKey(ships);
      if (keptKeys.has(key)) continue;
      keptKeys.add(key);
      let item = scoredBy.get(key);
      if (!item) {
        const skN = { ...f.x.sk, ships, label: summarizeCompLabel(ships) };
        const cand = buildS1Sk(skN);
        if (rulesGate && !rulesGate(cand)) continue;
        const res = evaluate(cand, s1Trials, stage1SimSeed, true);
        item = { sk: skN, cand, res, score: objectiveScalar(res, objective, constraints), domPath: routeKeyOf(res, skN.dominantPath, skN.dominantPath) };
        stage1Scored.push(item);
      }
      topSkeletons.push(item);
      added.push({ skeleton: f.x.sk.label, from: f.x.sk.ships[f.j].name, to: f.h.name, z: Number(f.z.toFixed(2)), d: Number((100 * f.d).toFixed(2)) });
    }
    hullProbeStats = { buckets: bucketsOut, variants: added, sorties: totalSimSorties - sP0, ms: Math.round(nowMs() - tP0) };
    lap('stage1Hull');
  }
  // --- STAGE 2: Macro Policy Sweep + Successive Halving ---
  const hasNightCarrierKit = !features.isPureASWMap && !features.bossHasSubs && hasNightCarrierGear(pool, usable);
  const hasSurfRadar = pool.some((e) => e.type2 === ETYPE.SMALL_RADAR && (e.los || 0) >= 5);
  const hasNightAuxGear = pool.some((e) => e.type2 === ETYPE.SEARCHLIGHT || e.type2 === ETYPE.LARGE_SEARCHLIGHT || e.type2 === ETYPE.STAR_SHELL || e.type2 === ETYPE.LOOKOUT || isNightRecon(e));
  const hasType3Shell = pool.some((e) => e.type2 === ETYPE.TYPE3_SHELL);
  // Wave 106 (§89-1): a cruiser that can carry one of the pool's midget subs (null without a midget in the pool)
  const poolMidgets = pool.filter((e) => EA.isMidgetSub(e));
  const midgetCruiserPred = poolMidgets.length
    ? (s) => EA.DA_CRUISER_STYPES.has(s.stype) && (s.slotCount || 0) >= 3 && poolMidgets.some((e) => canEquipMaster(s, e))
    : null;
  const stage2SeedA = (seed ^ 0x33333333) >>> 0;
  const stage2SeedB = (seed ^ 0x44444444) >>> 0;
  const macroCandidates = [];
  const seenMacroSig = new Set();
  // Wave 52: constraints.aaciKits (library / tests): false = no table-driven AACI kits (Stage 2 profiles, Stage 3 moves),
  // 'stage3' = Stage 3 kit moves only; default = both
  const aaciKitMode = constraints.aaciKits === false ? 'off' : constraints.aaciKits === 'stage3' ? 'stage3' : 'all';
  const targetHasSubs = isCountT && OBJ.targetInvolvesSubs(mapDef, metricTargets, ENEMIES);
  // Wave 43: profiles with 単横 (and 警戒 when allowed) on the mixed sub + surface nodes ([] on every other map)
  const mixedNodeIds = Object.keys(features.mixedSubNodes || {});
  const nodeFormsAt = (f) => Object.fromEntries(mixedNodeIds.map((n) => [n, f]));
  const mixedSubProfiles = (p0, baseExtra) => [
    { ...p0, name: `${p0.name}+混潜点单横`, nodeForms: nodeFormsAt(5) },
    { name: '混合反潜+混潜点单横', formation: p0.formation || 1, ...(p0.bossFormation ? { bossFormation: p0.bossFormation } : {}), aimASPlus: false, ddAACI: false, antiSub: 'hybrid', nodeForms: nodeFormsAt(5), ...baseExtra },
    ...(allowVanguard ? [{ ...p0, name: `${p0.name}+混潜点警戒`, nodeForms: nodeFormsAt(6) }] : []),
  ];

  // (Wave 57, tests / evaluation only, never set by the CLI / HTTP layers: constraints._dropProfiles = regex source of Stage 2
  // profile names left out, e.g. '少战多攻' to check that a search finds that plan without the start that builds it)
  const dropProfRe = constraints._dropProfiles ? new RegExp(constraints._dropProfiles) : null;
  const pushMacro = (cand) => {
    if (rulesGate && !rulesGate(cand)) { equipRuleStats.macroDropped++; return; } // Wave 28 (never with no rules)
    const sig = candidateSignature(cand, pool, runRc);
    if (seenMacroSig.has(sig)) return;
    seenMacroSig.add(sig);
    macroCandidates.push(cand);
  };
  if (templateBaselineCand) { const c = cloneCandidate(templateBaselineCand); simKeyed.add(c); pushMacro(c); }
  if (currentCand && !currentReportOnly) { const c = cloneCandidate(currentCand); simKeyed.add(c); pushMacro(c); }

  for (const item of topSkeletons) {
    const sk = item.sk;
    const baseExtra = {
      gaugePhase,
      ...glOpt,
      ...(constraints.stage2TinyReserve === false ? { tinyReserve: false } : {}), // (Wave 80 §66: no tiny-slot reservation on the default LoS order, opt-in)
      ...(sk.airLevel ? { airLevel: sk.airLevel } : {}), // (Wave 84: the skeleton's best air level of Stage 1; AS+ / 少战多攻 profiles keep their own target)
      ...(sk.fleetAir === false ? { fleetAir: false } : {}), // (§92 B: Stage 1 chose the loadout without the non-carriers' fleet air)
      ...(sk.ddNoTCI ? { ddNoTCI: true } : {}), // (Wave 117 §98: Stage 1 chose two guns + radar for the high-luck destroyers)
      assumeHqSub,
      minDrumShips: sk.variant.useDrums ? 2 : 0,
      minRadarShips: sk.variant.useRadars ? 4 : 0,
      aimFastPlus: !!sk.variant.useFastPlus,
      aimFast: !!sk.variant.useFast,
      ...(sk.variant.useFastest ? { aimFastest: true } : {}), // (Wave 62: key absent otherwise)
      ...skeletonPhaseDProfile(sk),
    };
    const skHasCarrier = sk.ships.some(isCarrier);
    const profList = features.isPureASWMap
      ? [
          { name: '单横反潜', formation: 5, antiSub: 'full', ...baseExtra },
          { name: '梯形反潜', formation: 4, antiSub: 'full', ...baseExtra },
        ]
      : features.bossHasSubs
        ? [
            { name: '单横全反潜', formation: 5, antiSub: 'full', ...baseExtra },
            { name: '单横混合反潜', formation: 5, antiSub: 'hybrid', ...baseExtra },
            { name: '梯形混合反潜', formation: 4, antiSub: 'hybrid', ...baseExtra },
            { name: '道中单横Boss梯形', formation: 5, bossFormation: 4, antiSub: 'hybrid', ...baseExtra },
            // Wave 56 (geminireview §38): one sub in a boss comp (4-4 K, 7-2-1 G ...) must not lock every start into 単横 / 梯形
            // anti-sub kits: the surface plan (単縦; pure-sub nodes switch to 単横 by themselves) and its light variant (ships that
            // reach OASW with one sonar: 2 guns + sonar), both also with the flagship-protection copy
            { name: '单纵水面火力', formation: 1, aimASPlus: false, ddAACI: false, antiSub: 'none', fsProtect: true, ...baseExtra },
            { name: '单纵先制舰单声呐', formation: 1, aimASPlus: false, ddAACI: false, antiSub: 'light', fsProtect: true, ...baseExtra },
            { name: '单纵先制舰单声呐(少战多攻)', formation: 1, aimASPlus: false, airScale: 0.72, ddAACI: false, antiSub: 'light', fsProtect: true, ...baseExtra },
          ]
        : features.bossHasInstallation
          ? [
              { name: '对陆强攻(空母打陆)', formation: 1, aimASPlus: false, ddAACI: false, antiInstall: true, cvAntiInstall: true, ...baseExtra },
              { name: '对陆清杂(空母清杂)', formation: 1, aimASPlus: false, ddAACI: false, antiInstall: true, cvAntiInstall: false, ...baseExtra },
              { name: '对陆清杂(少战多攻)', formation: 1, aimASPlus: false, airScale: 0.72, ddAACI: false, antiInstall: true, cvAntiInstall: false, ...baseExtra },
              { name: '对陆重配(双对陆装)', formation: 1, aimASPlus: false, ddAACI: false, antiInstall: true, antiInstallHeavy: true, cvAntiInstall: true, ...baseExtra },
              { name: '空确对陆强攻', formation: 1, aimASPlus: true, ddAACI: false, antiInstall: true, cvAntiInstall: true, ...baseExtra },
              { name: '复纵道中对陆', formation: 2, bossFormation: 1, aimASPlus: false, ddAACI: false, antiInstall: true, cvAntiInstall: true, ...baseExtra },
              ...(hasNightAuxGear ? [{ name: '对陆夜战辅助', formation: 1, aimASPlus: false, ddAACI: false, antiInstall: true, cvAntiInstall: true, nightAux: true, ...baseExtra }] : []),
              ...(hasNightCarrierKit && skHasCarrier ? [{ name: '对陆夜战空母', formation: 1, aimASPlus: false, ddAACI: false, antiInstall: true, cvAntiInstall: true, nightCarrier: true, ...baseExtra }] : []),
              // §92 C (engine picker only): destroyers without a main gun, every slot the engine's best anti-installation items
              ...(aiEngineOn(features) && sk.ships.some((s) => s.stype === STYPE.DD && (s.slotCount || 0) >= 3) ? [{ name: '对陆全装', formation: 1, aimASPlus: false, ddAACI: false, antiInstall: true, antiInstallHeavy: true, antiInstallFull: true, cvAntiInstall: true, ...baseExtra }] : []),
            ]
          : [
              { name: '空优全火力', formation: 1, aimASPlus: false, ddAACI: false, ...baseExtra },
              { name: '空优偏攻(少战多攻)', formation: 1, aimASPlus: false, airScale: 0.72, ddAACI: false, ...baseExtra },
              { name: '空确稳护航', formation: 1, aimASPlus: true,  ddAACI: false, ...baseExtra },
              { name: '空优对空CI', formation: 1, aimASPlus: false, ddAACI: true,  ...baseExtra },
              { name: '空优复纵道中', formation: 2, bossFormation: 1, aimASPlus: false, ddAACI: false, ...baseExtra },
              // geminireview §26 RC3: en-route echelon (2-5 C/E: reach +1.0~1.5pp significant, kill n.s.)
              { name: '空优梯形道中', formation: 4, bossFormation: 1, aimASPlus: false, ddAACI: false, ...baseExtra },
              // LoS-gated maps: legacy "carrier radar first" LoS top-up as its own macro (fleets whose CL/CA 2nd gun matters more)
              ...(features.checksLoS ? [{ name: '空优全火力(空母补索敌)', formation: 1, aimASPlus: false, ddAACI: false, losCarrierFirst: true, ...baseExtra }] : []),
              ...(hasNightAuxGear ? [{ name: '空优夜战辅助', formation: 1, aimASPlus: false, ddAACI: false, nightAux: true, ...baseExtra }] : []),
              ...(features.hasInstallation && hasType3Shell ? [{ name: '空优道中三式弹', formation: 1, aimASPlus: false, ddAACI: false, antiInstall: true, cvAntiInstall: false, ...baseExtra }] : []),
              ...(hasSurfRadar && sk.ships.some((s) => s.stype === STYPE.DD && s.slotCount >= 3)
                ? [{ name: '空优主鱼电', formation: 1, aimASPlus: false, ddAACI: false, ddSpecialCI: true, ...baseExtra }]
                : []),
              ...(allowVanguard
                ? [{ name: '空优警戒道中', formation: 6, bossFormation: 1, aimASPlus: false, ddAACI: false, ...baseExtra }]
                : []),
              ...(hasNightCarrierKit && skHasCarrier ? [{ name: '空优夜战空母', formation: 1, aimASPlus: false, ddAACI: false, nightCarrier: true, ...baseExtra }] : []),
            ];
    // Wave 106 (geminireview3 §89-1): a skeleton with a cruiser able to carry a midget sub -> the first profile also without the
    // cruiser midgets (the loadout before; the midget one is the default of every profile)
    if (midgetCruiserPred && !features.isPureASWMap && !features.bossHasSubs && !features.bossHasInstallation && sk.ships.some(midgetCruiserPred)) {
      profList.push({ ...profList[0], name: `${profList[0].name}(巡洋舰不带甲标)`, cruiserMidget: false });
    }
    // Wave 117 (geminireview3 §98-1): a skeleton with a destroyer of luck >= 40 (isHighLuckDD) on a surface map -> the first
    // profile also with the other high-luck choice: the torpedo cut-in when Stage 1 chose two guns + radar (sk.ddNoTCI, every
    // profile above inherits it), else two guns + radar -- Stage 2's samples decide between them once more.
    // constraints.ddLuckProfiles: false = none.
    if (constraints.ddLuckProfiles !== false && !features.isPureASWMap && !features.bossHasSubs && !features.bossHasInstallation && sk.ships.some(isHighLuckDD)) {
      const { ddNoTCI: _dd, ...p0r } = profList[0];
      profList.push(sk.ddNoTCI ? { ...p0r, name: `${p0r.name}(高运驱鱼雷CI)` } : { ...p0r, name: `${p0r.name}(高运驱双炮)`, ddNoTCI: true });
    }
    // Wave 117 (§98-2): the 主魚電 profile gives its kit to the high-luck destroyers too now (ddSpecialFirst); the loadout it built
    // before -- 主魚電 on the others, the torpedo cut-in on the high-luck ones, a real mixed plan -- stays as a profile of its own
    // (the fix adds a loadout, it does not take the old one away). Off with ddSpecialCIFirst.
    if (constraints.ddSpecialCIFirst !== false && sk.ships.some((s) => isHighLuckDD(s) && s.stype === STYPE.DD && (s.slotCount || 0) >= 3)) {
      const pS = profList.find((p) => p.ddSpecialCI);
      if (pS) profList.push({ ...pS, name: `${pS.name}(高运驱留鱼雷)`, ddNoTCI: false, ddSpecialFirst: false });
    }
    // Wave 43: mixed sub + surface nodes (formation chosen before the enemy is shown) -> 単横 there on the first profile, a
    // hybrid anti-sub variant, and 警戒 when allowed (anti-sub maps already default to 単横: no extra profile)
    if (mixedNodeIds.length && !features.isPureASWMap && !features.bossHasSubs) profList.push(...mixedSubProfiles(profList[0], baseExtra));
    // Wave 28: count objective whose target nodes / ship types involve submarines -> two anti-sub profiles as well
    if (targetHasSubs && !features.isPureASWMap && !features.bossHasSubs) {
      profList.push(
        { name: '目标点混合反潜', formation: 1, antiSub: 'hybrid', ...baseExtra },
        { name: '目标点单横反潜', formation: 5, antiSub: 'full', ...baseExtra },
      );
    }
    // Wave 52 (geminireview §35-B): a skeleton route where anti-air matters (aaciRouteRelevant) -> the first profile + the
    // table-driven AACI kit of any ship type (autoEquipFleet profile.aaci, e.g. a battleship's #4 / #6) and, on LoS-gated maps,
    // its LoS-keeping variant (aaci 'los'); other skeletons unchanged
    if (aaciKitMode === 'all' && !features.isPureASWMap && aaciRouteRelevant(sk.ships, mapDef, hqLevel, baseExtra.routeChoices, gaugePhase, gaugeLeft)) {
      // (Wave 56: on a sub-boss map the AACI kit goes on the light surface plan, not on the full anti-sub first profile)
      const p0 = (features.bossHasSubs && profList.find((p) => p.antiSub === 'light')) || profList[0];
      profList.push({ ...p0, name: `${p0.name}+对空CI(全舰种)`, aaci: true });
      if (features.checksLoS) profList.push({ ...p0, name: `${p0.name}+对空CI(全舰种,保索敌)`, aaci: 'los' });
      // Wave 59 (§40): heavy-air route -> + kits on several ships at once (a 3rd / 4th kit is rarely confirmed one step at a time)
      if (aaciMultiRoute(sk.ships, mapDef, hqLevel, baseExtra.routeChoices, gaugePhase, gaugeLeft)) profList.push({ ...p0, name: `${p0.name}+对空CI(多舰)`, aaci: true, aaciMulti: true });
    }
    // Wave 61: objective 'tp' -> the first 3 profiles x the roster's TP rungs (tpLadder: fewest-runs S rung, its one-A-safe rung, the
    // next two S rungs), every further profile at the middle rung; a roster whose ship TP already reaches every rung keeps its list
    if (tpObj) {
      const { T0, P } = tpT0P(sk.ships);
      const rungs = TR.tpLadder(tpCtx.H, T0, P);
      if (rungs.length) {
        const mid = rungs[Math.floor((rungs.length - 1) / 2)];
        const tpList = [];
        for (const p of profList.slice(0, 3)) for (const r of rungs) tpList.push({ ...p, name: `${p.name}+运输TP≥${r.tp}(${r.runs})`, tpTarget: r.tp });
        for (const p of profList.slice(3)) tpList.push({ ...p, name: `${p.name}+运输TP≥${mid.tp}`, tpTarget: mid.tp });
        profList.splice(0, profList.length, ...tpList);
      }
    }
    // Wave 84: the first profile of a carrier skeleton also at every other air level (Stage 1 chose the level on 150 trials), and
    // the profiles that follow the skeleton's level are named after it
    // §92 B: also a skeleton with a hull able to carry a fighter outside the carriers (fahOf; none on the benchmark ports), whose
    // first profile also starts with the other choice of the fleet air step (with it / without it -- the loadout before)
    const skFah = sk.ships.some(fahOf);
    if (s1AirOn && (skHasCarrier || skFah)) {
      const follows = (p) => !p.aimASPlus && p.airScale == null;
      const p0 = profList.find(follows);
      if (p0) for (const lv of [null, ...AIR_LEVELS]) if (lv !== (sk.airLevel || null)) profList.push({ ...p0, airLevel: lv, name: airLevelName(p0.name, lv), fsProtect: false });
      for (const p of profList) if (follows(p) && p.airLevel === sk.airLevel && sk.airLevel) p.name = airLevelName(p.name, sk.airLevel);
      if (p0 && skFah) {
        const { fleetAir: _fa, ...p0r } = p0;
        profList.push(sk.fleetAir === false ? { ...p0r, name: `${p0.name}(舰队舰战)`, fsProtect: false } : { ...p0r, fleetAir: false, name: `${p0.name}(不配舰队舰战)`, fsProtect: false });
      }
    }
    // §92 B, opt-in (constraints.stage2FleetAir: true): a copy of the first profile with the fleet air step on every non-carrier
    // plane row, seaplane fighters too (autoEquipFleet profile.fleetAir true) -- for skeletons with a hull able to carry a free
    // seaplane fighter; by default seaplane fighters come from the final polish only (the live port holds one)
    if (constraints.stage2FleetAir === true && features.fleetAir !== false && !features.isPureASWMap && sk.ships.some((x) => !isCarrier(x) && pool.some((e) => e.type2 === ETYPE.SEAPLANE_FIGHTER && canEquipMaster(x, e)))) {
      profList.push({ ...profList[0], name: `${profList[0].name}+全队制空`, fleetAir: true });
    }
    // Identify most fragile eligible ship for flagship-protection macro variant (avoids relying on noisy Stage 3 confirmation for a +2..+6pp structural gain)
    let fragileIdx = -1;
    let minDef = Infinity;
    for (let si = 1; si < sk.ships.length; si++) {
      const sh = sk.ships[si];
      if (flagshipTypes.length > 0 && !flagshipTypes.includes(sh.stype)) continue;
      if (flagPred && !flagPred(sh)) continue;
      const def = (sh.maxHp || 30) + (sh.baseArmor || 20);
      if (def < minDef) { minDef = def; fragileIdx = si; }
    }
    // (Wave 125: the skeleton's macros are collected, equipped as one group -- buildGroup -- and pushed in this order)
    const macros = [];
    const queueMacro = (ships, prof, protect = false) =>
      macros.push({ ships, profile: lbx(prof), label: sk.label + ' | ' + prof.name, protect });
    for (let pi = 0; pi < profList.length; pi++) {
      const prof = profList[pi];
      if (dropProfRe && dropProfRe.test(prof.name)) continue;
      // protect: also a flagship-protected variant for the top 2-3 primary combat profiles (fast & zero extra skeleton explosion!)
      // (Wave 26: never under --lock-order)
      const protect = !lockOrder && fragileIdx > 0 && (pi < (features.bossHasInstallation ? 3 : 2) || prof.fsProtect) && !features.isPureASWMap;
      queueMacro(sk.ships, prof, protect);
    }
    // Ship special attacks: one reordered copy of the skeleton (best touch, smallest order change) with touch formations
    // §92-1 / §92-3 (constraints.touchPlanV2: false = before §92): the arrangements ranked by the shooter-weighted value on the
    // bare ships (the port's snapshot gear is not the planned gear), the first 3 + the legacy one when it differs (touchPicks),
    // each also with the touch formation at one en-route hotspot (touchHotspotNodes of the skeleton's Stage 1 sample: its
    // taiha-retreat nodes) -- appended after the boss / whole-route macros. Dormant without a touch-capable flagship (the
    // arrangement search returns [] first).
    if (!features.isPureASWMap) {
      // Wave 26: --lock-order evaluates only the given order (formation-only touch profiles); flagPred = requireFlagShip
      const tOpts = { flagshipTypes, ...(flagPred ? { flagPred } : {}), ...(lockOrder ? { lockOrder: true } : {}), ...(kongouByShipOn ? {} : { kongouKey: 'pref' }) }; // (§95-2)
      const arrs = findTouchArrangements(sk.ships, { ...tOpts, ...(touchV2 ? { ignoreEquips: true } : { legacyValue: true }) });
      if (arrs.length) {
        const picks = touchV2 ? touchPicks(arrs, findTouchArrangements(sk.ships, { ...tOpts, legacyValue: true })[0]) : [arrs[0]];
        const hs = touchV2 ? touchHotspotNodes(mapDef, ENEMIES, cutRes(item), { exclude: [features.bossNode], nightAir: features.nightAir }) : [];
        // (§92 A2, constraints.touchGear: every touch profile also with the touch gear -- touchGearProfiles, after the plain ones
        //  of its arrangement; also for an order / formation unchanged, the gear differs -- pushMacro drops an equal loadout)
        for (const a of picks) for (const prof of ((ps) => [...ps, ...(touchGearOn ? touchGearProfiles(ps) : [])])([...touchProfilesFor(a, profList, features.bossNode), ...touchHotspotProfilesFor(a, profList, hs)])) {
          if (!a.displacement && !prof.touchFormationChanged && !prof.touchGear) continue; // same order + same formations = a base macro
          if (dropProfRe && prof.touchNodes && dropProfRe.test(prof.name)) continue; // (§92 tests: the hotspot macros left out)
          queueMacro(a.ships, prof);
          // Wave 43: the same touch plan with 単横 on the mixed sub + surface nodes (the touch formation would be fought there)
          // (§92-1: a hotspot plan keeps its touch node)
          if (mixedNodeIds.length && !features.bossHasSubs && (prof.formation || 1) !== 5 && !prof.touchGear) {
            const tw = { ...prof, name: `${prof.name}+混潜点单横`, nodeForms: { ...nodeFormsAt(5), ...touchNodeFormsOf(prof) } };
            queueMacro(a.ships, tw);
          }
        }
      }
    }
    buildGroup(macros).forEach((base, i) => {
      pushMacro(base);
      if (!macros[i].protect) return;
      const prot = cloneCandidate(base);
      const [frag] = prot.slots.splice(fragileIdx, 1);
      prot.slots.unshift(frag);
      prot.label = macros[i].label + '(旗舰保护)';
      pushMacro(prot);
    });
  }

  // Round 2A: 160 CRN trials -> up to 16 survivors diversified by BOTH domPath AND ship-type skeleton (skKey) so policy variants of 1 skeleton never crowd out distinct hulls (Audit #5 P1-6)
  const r2a = [];
  const s2aTrials = wv('s2aTrials', 160);
  for (let i = 0; i < macroCandidates.length; i++) {
    if (i >= 6 && nowMs() >= stage3DeadlineMs() - 800) {
      markTruncated('stage2a');
      break;
    }
    const pfc = prefetchChunk(s2aTrials);
    if (pfc && i % pfc === 0) prefetch(macroCandidates.slice(i, i + pfc).map((c) => ({ cand: c, trials: s2aTrials, seed: stage2SeedA, collect: true })));
    const cand = macroCandidates[i];
    const res = evaluate(cand, s2aTrials, stage2SeedA, true);
    const skKey = canonicalCompKey(cand.slots.map((s) => s.ship));
    r2a.push({ cand, res, score: objectiveScalar(res, objective, constraints), domPath: routeKeyOf(res, 'P', censusKeyOf(cand)), skKey });
  }
  raceCut('stage2a', r2a, wv('s2aKeep', 22) + wv('s2aTies', 6), s2aTrials, wv('s2aRaceCap', 640), stage2SeedA); // (Wave 84)
  r2a.sort((a, b) => b.score - a.score || secRate(cutRes(b)) - secRate(cutRes(a)) || cutRes(b).rates.bossReach - cutRes(a).rates.bossReach);
  const floor2a = calcDiversityFloor(r2a[0]?.score, objective, 20, 2500);
  // Keep up to 14 distinct skeletons (1 each) + 8 runner-up policy slots (e.g. flagship-protected vs default) so 160-trial noise never kills a top skeleton's best policy!
  const survivors2a = selectDiverseTwoLevel(r2a, (x) => x.domPath, (x) => x.skKey, wv('s2aKeep', 22), 1, 1, floor2a, wv('s2aPrimary', 14));
  // + up to 6 statistically tied (z > -1.0 vs 2A best) candidates of rosters not yet represented (P2-26)
  widenStats.stage2a = addStatisticalTies(r2a, survivors2a, tieKey, wv('s2aTies', 6), -1.0, (x) => rosterKey(x.cand.slots.map((sl) => sl.ship)));
  if (trace) trace.stage2a = r2a.map((x) => trItem(x.cand, x.res, { kept: survivors2a.includes(x), ...(reachRun ? { score: x.score } : {}), ...trN(x) }));

  // Round 2B: 400 CRN trials -> Top 6 Elites diversified by domPath + distinct ship-type skeleton (always guarantee templateBaseline enters Stage 3)
  const r2b = [];
  const s2bTrials = wv('s2bTrials', 400);
  for (let i = 0; i < survivors2a.length; i++) {
    if (i >= 2 && nowMs() >= stage3DeadlineMs() - 400) {
      markTruncated('stage2b');
      break;
    }
    const pfc = prefetchChunk(s2bTrials);
    if (pfc && i % pfc === 0) {
      const reqs = survivors2a.slice(i, i + pfc).map((x) => ({ cand: x.cand, trials: s2bTrials, seed: stage2SeedB, collect: true }));
      if (templateBaselineCand && i + pfc >= survivors2a.length) reqs.push({ cand: templateBaselineCand, trials: s2bTrials, seed: stage2SeedB, collect: true });
      prefetch(reqs);
    }
    const item = survivors2a[i];
    const res = evaluate(item.cand, s2bTrials, stage2SeedB, true);
    r2b.push({ cand: item.cand, res, score: objectiveScalar(res, objective, constraints), domPath: routeKeyOf(res, 'P', censusKeyOf(item.cand)), skKey: item.skKey });
  }
  if (templateBaselineCand) {
    const tplSig = candidateSignature(templateBaselineCand, pool, runRc);
    if (!r2b.some((x) => candidateSignature(x.cand, pool, runRc) === tplSig)) {
      const res = evaluate(templateBaselineCand, s2bTrials, stage2SeedB, true);
      const skKey = canonicalCompKey(templateBaselineCand.slots.map((s) => s.ship));
      const tplC = cloneCandidate(templateBaselineCand);
      simKeyed.add(tplC);
      r2b.push({ cand: tplC, res, score: objectiveScalar(res, objective, constraints), domPath: routeKeyOf(res, 'P'), skKey });
    }
  }
  raceCut('stage2b', r2b, wv('elites', 6) + wv('s2bTies', 1), s2bTrials, wv('s2bRaceCap', 3200), stage2SeedB); // (Wave 84)
  r2b.sort((a, b) => b.score - a.score || secRate(cutRes(b)) - secRate(cutRes(a)) || cutRes(b).rates.bossReach - cutRes(a).rates.bossReach);
  const floor2b = calcDiversityFloor(r2b[0]?.score, objective, 15, 1500);
  // Reserve 5 distinct skeleton slots + 1 top runner-up policy slot (e.g. flagship-protected vs default of #1 skeleton)
  let elites = selectDiverseTwoLevel(r2b, (x) => x.domPath, (x) => x.skKey, wv('elites', 6), 1, 1, floor2b, wv('elitesPrimary', 5));
  // Wave 57 (B): whole-fleet equipment assignment starts of every elite (fleetAssignVariants): screened at 160 CRN trials (2A
  // seed), the best FLEET_ASSIGN.topK per elite re-run at 400 (2B seed, paired with the elite's own 2B run); the best paired
  // improvement at z >= FLEET_ASSIGN.zReplace replaces its elite as the Stage 3 start. Tried and not kept: re-selecting the
  // elites from the 2B field + variants (400-trial noise replaced 5 of 6 starts, worse on the fixture); adding the 2 largest
  // gains as extra elites next to their parents (benchmark equal to replacing -- bossS +0.12pp, bossA +0.04pp -- but on the live
  // 4-4 [914] bossA the parent's line, statistically tied, won the Stage 4 ranking sample over the better variant: A 50.7 / S
  // 37.0 instead of 52.2 / 40.6). Default on with the converging Stage 3 (no explicit maxMovesPerElite);
  // constraints.stage2FleetAssign true / false forces it.
  // Wave 80 (geminireview2 §63-§66): whole-fleet carrier plane re-solve (carrierAirVariants) of a candidate: targets = its air
  // power and the parity / AS lines of the peak enemy air on its route. Default: in the union's final polish only (large samples,
  // the 30000-trial z >= 2.5 gate, the default #1 replaced only when better; constraints.unionCvAir: false = off). Opt-in (true):
  // constraints.stage2CvAir (Stage 2FA variants), stage3CvAir (Stage 3 slotswap operator, so also the race / Stage 4 polish),
  // stage2FighterUpgrade (§64, the 2FA fighter upgrade). Measured with all three on (+ the slot-1 swaps and the tiny-slot rule,
  // 3 ports x 42 maps): they change the search paths of most carrier maps, and the changed paths gave as many significant losses
  // as gains (live 3-5 / 5-2 / 5-6-1, fixture 3-1 / 4-5 / 6-2 / 6-3 / 7-2-2 worse); the polish alone found more on 3-5 (+2.7 /
  // +2.3pp vs +1.7 / +1.6pp) and never replaces a better #1.
  const cvAirMemo = new Map(); // (gear key -> the variants' slot changes; Stage 3 replays ask for the same plans again)
  const cvAirFor = (cand) => {
    if (!cand.slots.some((sl) => isCarrier(sl.ship))) return [];
    const gk = `${cand.slots.map((sl) => `${sl.ship.rosterId}:${sl.equipIds.join('.')}:${sl.exEquipPoolId}`).join('|')}|${JSON.stringify(effRc(cand) || null)}|${cand.lbas ? [...EA.lbasReservedIds(cand)].join('.') : ''}`;
    const hit = cvAirMemo.get(gk);
    if (hit) return hit.map((v) => { const c = cloneCandidate(cand); for (const [si, k, pid] of v.changes) c.slots[si].equipIds[k] = pid; return { ...v, cand: c }; });
    const rc = effRc(cand) || undefined;
    const ships = materializeCandidate(cand, pool);
    const maxE = routeMaxEnemyAirPower(ships, mapDef, hqLevel, gaugePhase, false, rc, features.lbasFpScale || null, gaugeLeft);
    const curAP = candAirPower(cand, pool);
    const vs = carrierAirVariants(cand, pool, { subs: !!features.hasEnemySubs, install: !!features.bossHasInstallation, fleetAP: curAP, targets: carrierAirTargets(curAP, maxE),
      fewSlots: constraints.unionCvFewSlots !== false });
    if (cvAirMemo.size > 20000) cvAirMemo.clear();
    cvAirMemo.set(gk, vs.map(({ cand: _c, ...rest }) => rest));
    return vs;
  };
  const faOn = constraints.stage2FleetAssign != null ? constraints.stage2FleetAssign === true : constraints.maxMovesPerElite == null;
  const faStats = { elites: 0, variants: 0, confirmed: 0, chosen: 0 };
  // (Wave 117 §98: the high-luck destroyer plans of the whole-fleet starts -- surface maps; constraints.ddLuckFleetAssign: false = none)
  const ddLuckFaOn = constraints.ddLuckFleetAssign !== false && !features.isPureASWMap && !features.bossHasSubs && !features.bossHasInstallation;
  const sGuardOn = constraints.sGuard === true && objective === 'bossA'; // (Wave 57b)
  const sGuardStats = { blocked: 0, keys: new Set() }; // (greedy blocks: distinct steps in keys)
  if (faOn) {
    const faItems = [];
    for (let ei = 0; ei < elites.length; ei++) {
      const el = elites[ei];
      if (nowMs() >= stage3DeadlineMs() - 400) { markTruncated('stage2fa'); break; }
      const vars = fleetAssignVariants(el.cand, pool, { subs: !!features.hasEnemySubs, pureASW: !!features.isPureASWMap && constraints.stage2PureAswModes !== true, exJoint: features.exJoint, rulesGate, runRc,
        daFit: constraints.ddModeDAFit !== false, keepDA: constraints.ddFillKeepDA !== false, nightCv: features.nightCvFirst, highLuck: ddLuckFaOn, // (Wave 117 §98; §101-1)
        cvAir: constraints.stage2CvAir === true ? cvAirFor : null, fighterUpgrade: constraints.stage2FighterUpgrade === true });
      // Wave 61 (objective 'tp'): the variants rebuild the gear from role plans (DD modes, fleet-wide gun assignment) and drop the
      // transport gear -> restore the parent's TP rung, as Stage 3 does after a hull swap (live 5-6-1: a variant without any TP
      // gear replaced every geared start)
      if (tpCtx) for (const v of vars) injectTpGear(v.cand, pool, candTpStatic(el.cand, pool), tpCtxFor(v.cand));
      faStats.elites++;
      faStats.variants += vars.length;
      if (!vars.length) continue;
      const pfc = prefetchChunk(FLEET_ASSIGN.screenTrials);
      for (let i = 0; pfc && i < vars.length; i += pfc) prefetch(vars.slice(i, i + pfc).map((v) => ({ cand: v.cand, trials: FLEET_ASSIGN.screenTrials, seed: stage2SeedA, collect: true })));
      const scr = vars.map((v) => {
        const res = evaluate(v.cand, FLEET_ASSIGN.screenTrials, stage2SeedA, true);
        return { v, res, score: objectiveScalar(res, objective, constraints) };
      });
      scr.sort((a, b) => b.score - a.score || secRate(b.res) - secRate(a.res) || b.res.rates.bossReach - a.res.rates.bossReach);
      const top = scr.slice(0, FLEET_ASSIGN.topK);
      if (pfc) prefetch(top.map((x) => ({ cand: x.v.cand, trials: s2bTrials, seed: stage2SeedB, collect: true })));
      let best = null;
      for (const x of top) {
        const res = evaluate(x.v.cand, s2bTrials, stage2SeedB, true); // (= FLEET_ASSIGN.confirmTrials by default: paired with the 2B run)
        const item = { cand: x.v.cand, res, score: objectiveScalar(res, objective, constraints), domPath: routeKeyOf(res, 'P', bossRouteKeyOn ? el.domPath : null), skKey: el.skKey, fa: x.v.desc };
        faItems.push(item);
        if (isPairedImprovement(el.res, res, objective, constraints, FLEET_ASSIGN.zReplace) && (!best || item.score > best.score)) {
          if (sGuardBlocks(el.res, res, objective, constraints)) sGuardStats.blocked++; // (Wave 57b)
          else best = item;
        }
      }
      if (best) {
        elites[ei] = best;
        r2b.push(best);
        faStats.chosen++;
      }
    }
    faStats.confirmed = faItems.length;
    if (trace) trace.stage2fa = faItems.map((x) => trItem(x.cand, x.res, { kept: elites.includes(x), fa: x.fa }));
  }
  // + 1 extra elite slot for a 2B candidate statistically tied with the best (z > -1.0 on 400 CRN trials) of a new roster (P2-26)
  widenStats.stage2b = addStatisticalTies(r2b, elites, tieKey, wv('s2bTies', 1), -1.0, (x) => rosterKey(x.cand.slots.map((sl) => sl.ship)));
  // geminireview2 §47: the template baseline / current fleet (simKeyed) keeps a route key of its own simulation so it gets an
  // independent Stage 3 start (Wave 66: else 3-4 bossS -1.4 / 0.0 / -3.5pp) -- but that slot also takes its skeleton key, and the
  // diversity selection then dropped a higher-scored macro of the same skeleton (2-4 [298] seed 42: 2CV + CA + CVL + 2DD
  // 空优偏攻 19.0% out, the template's 16.5% in). Such a macro (the best of that skeleton when no non-template elite holds it,
  // scoring above the template and the floor) joins as an extra elite at the end; the other elites, their Stage 3 runs and
  // their race shares stay as they were (the extra ones race afterwards on a budget of their own). constraints.stage2SkeletonRescue
  // false = none (identity tests of older waves).
  const nBaseElites = elites.length;
  if (constraints.stage2SkeletonRescue !== false) elites.push(...skeletonRescueElites(elites, r2b, (x) => simKeyed.has(x.cand), floor2b));
  const skeletonRescued = elites.length - nBaseElites;
  // Wave 99: the night cut-in loadouts Stage 1 confirmed (NG_S1) -- extra elites after the rescued ones, each when it is no
  // elite yet and scores no lower than the median base elite (the upper one of an even count; and the floor) on the 2B sample
  let nightGunElites = 0;
  if (ngS1.confirmed.length) {
    const baseScores = elites.slice(0, nBaseElites).map((e) => e.score).sort((a, b) => b - a);
    const need = baseScores[Math.floor((baseScores.length - 1) / 2)];
    const sigs = new Set(elites.map((e) => candidateSignature(e.cand, pool, runRc)));
    for (const q of ngS1.confirmed.slice().sort((a, b) => b.score - a.score).slice(0, NG_S1.maxElites)) {
      const sg = candidateSignature(q.cand, pool, runRc);
      if (sigs.has(sg)) continue;
      const res = evaluate(q.cand, s2bTrials, stage2SeedB, true);
      ngS1.sorties += s2bTrials;
      const score = objectiveScalar(res, objective, constraints);
      if (!(score >= need && score >= floor2b)) continue;
      sigs.add(sg);
      elites.push({ cand: q.cand, res, score, domPath: routeKeyOf(res, 'P', censusKeyOf(q.cand)), skKey: canonicalCompKey(q.cand.slots.map((sl) => sl.ship)), ng: true });
      nightGunElites++;
    }
  }
  // §92 A2: the touch units Stage 1 confirmed (TU_S1) -- extra elites after those, by the same rule (no elite yet, no lower than
  // the median base elite and the floor on the 2B sample)
  let touchUnitElites = 0;
  if (tuS1.confirmed.length) {
    const baseScores = elites.slice(0, nBaseElites).map((e) => e.score).sort((a, b) => b - a);
    const need = baseScores[Math.floor((baseScores.length - 1) / 2)];
    const sigs = new Set(elites.map((e) => candidateSignature(e.cand, pool, runRc)));
    for (const q of tuS1.confirmed.slice().sort((a, b) => b.score - a.score).slice(0, TU_S1.maxElites)) {
      const sg = candidateSignature(q.cand, pool, runRc);
      if (sigs.has(sg)) continue;
      const res = evaluate(q.cand, s2bTrials, stage2SeedB, true);
      tuS1.sorties += s2bTrials;
      const score = objectiveScalar(res, objective, constraints);
      if (!(score >= need && score >= floor2b)) continue;
      sigs.add(sg);
      elites.push({ cand: q.cand, res, score, domPath: routeKeyOf(res, 'P', censusKeyOf(q.cand)), skKey: canonicalCompKey(q.cand.slots.map((sl) => sl.ship)), tu: true });
      touchUnitElites++;
    }
  }
  // Wave 117b (ELITE_BAND; constraints.stage2EliteBand: true = on, OFF by default since 2026-12-22): measured on live 3-5 over 8 seeds
  // (three starts, #1s on one 50000 sample) it changed two seeds, both down (-1.20 / -0.40pp; mean 46.29 -> 46.09), and its synthetic
  // 7-5-3 gain shows only with one start (three starts recover that plan without it). (The -1.20 seed: the runner-up promotion's
  // single 30000 sample drew low; samples of different seeds are independent and the paired z calibrated -- 40 seeds, sd ratio 0.97.)
  // A Stage 2B plan of a roster no elite holds, scoring at or below
  // the cut -- the weakest base elite -- and not separable from it on the 2B sample (paired z > -zBand) and again on a larger fresh
  // sample (reTrials, same rule), gets an extra Stage 3 start: at most `max`, best 2B score first, one per roster, above the floor.
  // 400 trials cannot order plans 0.5pp apart, and the order decided which roster Stage 3 ever saw: on the synthetic high-luck
  // 7-5-3 the fixed 主魚電 start (29.1) took the sixth place from 1航战+1重巡+1轻巡+3驱逐 (28.5), the roster of the best plan
  // (47.3% flag kill; without that start the run ended at 45.8%). The extra starts race after all others on a budget of their own
  // (the mean base share, as the rescued ones), outside the base elites' shares (order: !nb), so the base runs are unchanged.
  // The default converging search only (no maxMovesPerElite), rate / count objectives (per-trial metrics).
  let eliteBand = null;
  const convergeOnS2 = constraints.stage3Converge != null ? constraints.stage3Converge === true : constraints.maxMovesPerElite == null; // (= convergeOn below)
  const eliteBandOn = constraints.stage2EliteBand === true && convergeOnS2 && !OBJ.ratioSpecOf(objective, constraints) && !reachRun;
  if (eliteBandOn && nBaseElites > 0) {
    const mKey = OBJ.metricKeyOf(objective);
    const base = elites.slice(0, nBaseElites);
    const cut = base.reduce((w, e) => (!w || e.score < w.score ? e : w), null);
    const held = new Set(elites.map((e) => rosterKey(e.cand.slots.map((sl) => sl.ship))));
    const sigs = new Set(elites.map((e) => candidateSignature(e.cand, pool, runRc)));
    const tm = (x) => x.res && x.res.trialMetrics && x.res.trialMetrics[mKey];
    const band = [];
    if (cut && tm(cut)) {
      for (const x of r2b.slice().sort((a, b) => b.score - a.score)) {
        if (band.length >= ELITE_BAND.max) break;
        // (below the cut only -- a plan scoring above the weakest elite was left out by the diversity rules, on purpose -- and with
        //  a score: a plan at 0 on the objective is no start, e.g. a map no fleet of the port clears)
        if (elites.includes(x) || !(x.score >= floor2b) || !(x.score <= cut.score) || !(x.score > 0) || !tm(x)) continue;
        const rk = rosterKey(x.cand.slots.map((sl) => sl.ship));
        if (held.has(rk) || sigs.has(candidateSignature(x.cand, pool, runRc))) continue;
        const z = pairedCompare(tm(cut), tm(x), true).z;
        if (!(z > -ELITE_BAND.zBand)) continue;
        held.add(rk);
        band.push({ x, z });
      }
    }
    eliteBand = { tried: band.length, admitted: [], sorties: 0 };
    if (band.length && ngFits(2 * band.length * ELITE_BAND.reTrials)) {
      const sB = (stage2SeedB ^ ELITE_BAND.salt) >>> 0;
      prefetch([cut, ...band.map((q) => q.x)].map((q) => ({ cand: q.cand, trials: ELITE_BAND.reTrials, seed: sB, collect: true })));
      const cutRes2 = evaluate(cut.cand, ELITE_BAND.reTrials, sB, true);
      eliteBand.sorties += ELITE_BAND.reTrials;
      for (const q of band) {
        const r2 = evaluate(q.x.cand, ELITE_BAND.reTrials, sB, true);
        eliteBand.sorties += ELITE_BAND.reTrials;
        const z2 = pairedCompare(cutRes2.trialMetrics[mKey], r2.trialMetrics[mKey], true).z;
        if (!(z2 > -ELITE_BAND.zBand)) continue;
        q.x.nb = true;
        elites.push(q.x);
        eliteBand.admitted.push({ label: q.x.cand.label, score: q.x.score, z: Number(q.z.toFixed(2)), z2: Number(z2.toFixed(2)) });
      }
    } else if (band.length) {
      markTruncated('stage2_elite_band');
      eliteBand.stopped = 'time';
    }
    if (!eliteBand.tried) eliteBand = null;
  }
  // geminireview3 §99 (PARETO_ELITE; constraints.paretoElite: false = none): with --pareto (boss-S objectives) the Stage 2B plan
  // with the lowest cost per boss S among those of a roster no elite holds, above the diversity floor, and cheaper per boss S
  // than every elite, gets a Stage 3 start of its own after all the others (own race budget, no share of the base elites'): the
  // Pareto choice reads the Pass A pool, and a cheap short-route roster that lost its route's single elite place to a stronger
  // one (live 4-5 [965]: 2CV + CL + 3DD behind a 松輪改 roster on A-D-H-T) was never there. Runs without --pareto unchanged.
  let paretoElites = 0;
  if (paretoOn && paretoEliteOn && objective !== 'costPerS' && !isCountLike && !tpObj && elites.length) {
    const cpsOf = (x) => (x.res && x.res.avgCost && x.res.avgCost.costPerBossS != null && x.res.rates.bossS >= PARETO_ELITE.minSPct ? x.res.avgCost.costPerBossS : null);
    const eliteCps = elites.map(cpsOf).filter((c) => c != null);
    const capCps = eliteCps.length ? Math.min(...eliteCps) : Infinity;
    const held = new Set(elites.map((e) => rosterKey(e.cand.slots.map((sl) => sl.ship))));
    const sigs = new Set(elites.map((e) => candidateSignature(e.cand, pool, runRc)));
    let best = null;
    for (const x of r2b) {
      if (elites.includes(x) || !(x.score >= floor2b)) continue;
      const c = cpsOf(x);
      if (c == null || !(c < capCps) || (best && !(c < cpsOf(best)))) continue;
      if (held.has(rosterKey(x.cand.slots.map((sl) => sl.ship))) || sigs.has(candidateSignature(x.cand, pool, runRc))) continue;
      best = x;
    }
    if (best) {
      best.pe = true;
      elites.push(best);
      paretoElites++;
    }
  }
  if (trace) trace.stage2b = r2b.map((x) => trItem(x.cand, x.res, { kept: elites.includes(x), ...(reachRun ? { score: x.score } : {}), ...trN(x) }));
  if (constraints._stage1Only === 'elites') { // (diagnostics: the Stage 3 starts)
    return { mode: 'elites', mapId, elites: elites.map((x, i) => ({ sk: x.skKey, label: x.cand.label, domPath: x.domPath, score: x.score, sig: candidateSignature(x.cand, pool, runRc), ids: x.cand.slots.map((sl) => sl.ship.rosterId), simKeyed: simKeyed.has(x.cand), ...(i >= nBaseElites ? (x.pe ? { paretoElite: true } : x.nb ? { nearCut: true } : x.tu ? { touchUnit: true } : x.ng ? { nightGuns: true } : { rescued: true }) : {}) })), stageRaceCut: raceCutDiag, ...(eliteBand ? { eliteBand } : {}) }; // (Wave 95: + the race-cut counts; Wave 117b: + the near-cut starts)
  }

  lap('stage2');
  const stage3StartMs = nowMs(); // (Wave 57)
  // --- STAGE 3: Deterministic Budget Local Search with High-Power Two-Stage CRN Confirmation ---
  const stage3Seed = (seed ^ 0x55555555) >>> 0;
  const stage3Trials = 400;
  // Confirmation only triggers on ~13% of moves that pass screen; running 1200 CRN trials shrinks SE by ~1.7x,
  // restoring high power on real +3..+5pp gains while keeping per-elite null FWER ~4-6% and -2pp regression < 1e-5!
  const stage3ConfirmTrials = constraints.stage3ConfirmTrials != null
    ? Math.max(300, Number(constraints.stage3ConfirmTrials))
    : 1200;
  // Deterministic move-evaluation cap per elite scaled for 6 diverse elites so total Stage 3 budget stays balanced & reproducible!
  const maxMovesPerElite = constraints.maxMovesPerElite != null
    ? Number(constraints.maxMovesPerElite)
    : Math.max(24, Math.min(64, Math.round((budgetMs / 6500) * 40)));
  const stage3ScreenZ = 1.10;
  // (M = the multiplicity the confirmation threshold is calibrated for: maxMovesPerElite, or in a converging search the number
  // of moves tried so far when that is larger -- the threshold keeps rising with the moves actually tested)
  const stage3ConfirmZ = (zConfirmMin = 1.80, M = maxMovesPerElite) => Math.max(zConfirmMin, 1.80) + 0.28 * Math.sqrt(Math.log(Math.max(2, M)));
  const convergeOn = constraints.stage3Converge != null ? constraints.stage3Converge === true : constraints.maxMovesPerElite == null;
  const convergeMoveCap = clock.frozen ? STAGE3_CONVERGE.frozenMoveFactor * maxMovesPerElite : STAGE3_CONVERGE.safetyMoves; // (Wave 57)
  // Wave 56b (two-look group-sequential tests; the extra trials of a look reuse the earlier ones: same seed = prefix):
  //  - screen: 400 trials z >= zMin passes; z in [zMin - 0.8, zMin) -> both at 1200 trials, z >= zMin - 0.1 passes
  //  - confirm: 1200 fresh trials z >= zc + 0.33 accepts; z in [zc - 1.17, zc + 0.33) -> both at 3600, z >= zc + 0.33 accepts
  //    (zc = stage3ConfirmZ). The per-move null acceptance rate stays at or below the single-look design's (exact bivariate-
  //    normal computation: ratio 0.99 / 0.91 / 0.89 at 2 / 24 / 64 moves per elite), while the power on a real +3pp boss-rate
  //    gain (paired per-trial sd ~0.54) rises from ~18% to ~49% (+5pp: 63% -> 91%) for ~40% more simulated sorties per move.
  const SEQ = STAGE3_SEQ;
  // (Wave 56b switches, default on; false = the pre-56b behaviour, for attribution / tests)
  const seqOn = constraints.stage3SeqTests !== false;
  const dedupOn = constraints.stage3MoveDedup !== false;
  const optimizedElites = [];
  // Per-operator quotas (P1-3): previously Op1 (flagship) + Op2 (per-slot equipment) used up all 40 moves on every elite, so
  // node formations / plane-slot swaps / night aux / speed / ship swaps / turn order never ran. Each pass now splits its remaining
  // move budget by these weights (>= 1 move each), unused quota rolls forward to the next operator, and multi-ship operators
  // rotate round-robin across ships. Free exSlot fills cost no move (screen-only, then Stage 4 Pass A judges them vs a sibling).
  // Wave 26: operators are gated per mode (OP_KINDS = enabled ones, so small-budget windows never spend moves on disabled
  // operators): fixed roster -> no hull swap; --lock-order -> no flagship / turn-order operators; 'xswap' (cross-ship same-type
  // gear swap) only with stage3CrossSwap (default on only for a fixed roster). Default runs: list and weights unchanged.
  const crossSwap = constraints.stage3CrossSwap != null ? constraints.stage3CrossSwap === true : isFixedRoster; // (Wave 79 §59: + legacy fixedShips)
  // Phase D (E1 v2): 'route' (flip one optimisable branch choice) exists only on maps with optimize:true choices
  const opEnabled = { flag: !lockOrder, equip: true, form: true, slotswap: true, xswap: crossSwap, nightAux: true, speed: true, swap: !isFixedRoster, order: !lockOrder, route: optChoiceNodes.length > 0 };
  // Phase L (design §5.4): 'lbas' operator (swap / retarget / recon) only in LBAS runs: auto -> all moves (~25% of the moves),
  // port / manual -> retarget only and only when the targets are not fixed (~7%); absent from OP_BASE otherwise (unchanged)
  if (lbasRun && (lbasRun.mode === 'auto' || !lbasRun.targetsFixed)) opEnabled.lbas = true;
  const OP_BASE = ['flag', 'equip', 'form', 'slotswap', 'xswap', 'nightAux', 'speed', 'route', 'swap', 'order', ...(opEnabled.lbas ? ['lbas'] : [])];
  const OP_KINDS = OP_BASE.filter((k) => opEnabled[k]);
  const STAT_KINDS = OP_BASE.filter((k) => (k !== 'xswap' || opEnabled.xswap) && (k !== 'route' || opEnabled.route));
  const NON_FLAG_OPS = OP_KINDS.filter((k) => k !== 'flag');
  const OP_WEIGHTS = lockOrder
    ? { flag: 0, equip: 0.40, form: 0.16, slotswap: 0.14, xswap: 0.16, nightAux: 0.10, speed: 0.04, swap: 0, order: 0 }
    : isFixedRoster
      ? { flag: 0.10, equip: 0.34, form: 0.12, slotswap: 0.12, xswap: 0.12, nightAux: 0.08, speed: 0.04, swap: 0, order: 0.08 }
      : crossSwap
        ? { flag: 0.10, equip: 0.30, form: 0.10, slotswap: 0.10, xswap: 0.06, nightAux: 0.08, speed: 0.04, swap: 0.14, order: 0.08 }
        : { flag: 0.10, equip: 0.34, form: 0.10, slotswap: 0.10, nightAux: 0.08, speed: 0.04, swap: 0.16, order: 0.08 };
  if (opEnabled.route) OP_WEIGHTS.route = 0.05; // (renormalised below together with the others)
  if (opEnabled.lbas) OP_WEIGHTS.lbas = lbasRun.mode === 'auto' ? 1 / 3 : 0.08; // Phase L (renormalised below: ~25% / ~7%)
  {
    // renormalise over the enabled operators only when they do not already sum to 1 (e.g. fixed roster with xswap forced off)
    const sumW = OP_KINDS.reduce((a, k) => a + (OP_WEIGHTS[k] || 0), 0);
    if (sumW > 0 && Math.abs(sumW - 1) > 1e-9) for (const k of OP_KINDS) OP_WEIGHTS[k] = (OP_WEIGHTS[k] || 0) / sumW;
  }
  const XSWAP_MAX = 12;
  const opStats = {};
  for (const k of [...STAT_KINDS, 'exslot']) opStats[k] = { tried: 0, screenPassed: 0, accepted: 0 };
  if (rulesGate) opStats.equipGate = { tried: 0, screenPassed: 0, accepted: 0 }; // Wave 28: moves rejected by --require-equip
  const exslotSiblings = [];
  const s3Key = OBJ.metricKeyOf(objective);
  // Round-robin driver: each generator performs exactly one tryMove per next() (or finishes)
  const runRoundRobin = (gens, budgetLeftFn) => {
    let active = gens.slice();
    while (active.length && budgetLeftFn()) {
      const nextActive = [];
      for (const g of active) {
        if (!budgetLeftFn()) break;
        if (!g.next().done) nextActive.push(g);
      }
      active = nextActive;
    }
  };

  // Each elite's greedy search runs as runElite(eIdx). Sequential mode runs it once. With a pool it is replayed from the
  // start with memoised evaluations: an unknown screen is assumed rejected (a rejected move has no side effects: movesTried /
  // opUsed / confirm seeds advance identically), unknown evaluations of all elites are batch-evaluated, and an elite is
  // committed by the first replay that needs no unknown evaluation = exactly the sequential trajectory. Wall-clock checks are
  // latched per decision point so every replay sees the same deadline decisions.
  const outerOpStats = opStats;
  const stage3Seq = { screenExt: 0, screenExtPassed: 0, confirmExt: 0, confirmExtAccepted: 0, dupSkipped: 0 }; // Wave 56b
  const deadlineLatch = elites.map(() => new Map());
  // Wave 52 (geminireview §35-B): whole-kit AACI moves (aaciKitMovesForShip) -- per-run memo of the kit proposals (by candidate
  // gear) and of the route relevance (by roster + branch choices); deterministic, so speculative replays see the same moves
  const aaciMemo = { props: new Map(), relevant: new Map() };
  const aaciAntiSub = !!(features.isPureASWMap || features.bossHasSubs);
  const aaciLosCtx = features.checksLoS ? { hqLevel, cn: mapDef.losCn } : null; // (LoS-gated map: + a LoS-keeping kit, see below)
  // Wave 59 (§40): heavy-air routes -> multi-ship kit proposals (aaciKitProposals multi options), per roster + branch choices
  const aaciMultiFor = (cand) => {
    const rc = runRc || cand.routeChoices ? { ...(runRc || {}), ...(cand.routeChoices || {}) } : undefined;
    const key = `m|${cand.slots.map((sl) => sl.ship.rosterId).join(',')}|${rc ? JSON.stringify(rc) : ''}`;
    let v = aaciMemo.relevant.get(key);
    if (v === undefined) {
      const ships = cand.slots.map((sl) => sl.ship);
      v = aaciMultiRoute(ships, mapDef, hqLevel, rc, gaugePhase, gaugeLeft)
        ? { subs: [999, -999].some((los) => { const sh = routeSubShares(ships, mapDef, hqLevel, rc, gaugePhase, gaugeLeft, los); return (sh.mixed || 0) + (sh.pure || 0) > 0; }) }
        : null;
      aaciMemo.relevant.set(key, v);
    }
    return v;
  };
  const aaciOnFor = (cand) => {
    if (features.isPureASWMap || aaciKitMode === 'off') return false;
    const rc = runRc || cand.routeChoices ? { ...(runRc || {}), ...(cand.routeChoices || {}) } : undefined;
    const key = `${cand.slots.map((sl) => sl.ship.rosterId).join(',')}|${rc ? JSON.stringify(rc) : ''}`;
    let v = aaciMemo.relevant.get(key);
    if (v === undefined) { v = aaciRouteRelevant(cand.slots.map((sl) => sl.ship), mapDef, hqLevel, rc, gaugePhase, gaugeLeft); aaciMemo.relevant.set(key, v); }
    return v;
  };
  // collectOpts = { cand, eval, cap, moves }: race mode's neighbourhood collector — the operators run once against `cand`,
  // every proposed move is recorded (and treated as rejected, so generators enumerate their whole list), nothing is evaluated.
  // Wave 73 (geminireview2 §46 P2): the map's maelstrom nodes (Op 7 keeps the radar-ship count on routes through them)
  const whirlNodes = new Set(Object.entries(mapDef.nodes || {}).filter(([, v]) => v && v.type === 'whirlpool').map(([k]) => k));
  // §94 (geminireview3 §94): a map where a lookout (night cut-in +5 on any hull, combat.js calcNightLookoutBonus; an anti-PT
  // item) is worth Stage 3 tries beyond one per fleet -- a night-start battle or PT imps on the map, or a boss with enemy fighter
  // power the fleet's own leaves it air incapability against (制空丧失, own <= 1/3 of the boss's: no day spotting, the boss is
  // left to the night more often; a fleet that only falls short of superiority -- parity / denial -- does not count, so the
  // ordinary day maps 2-5 / 4-4 / 5-2 with carriers stay as before). Not on a pure anti-sub map. lookoutValued(cand) gates the
  // Op 5 change (stage3NightAuxMulti) and the lookout category of equipMovesForShip (stage3LookoutSlots); elsewhere both stay
  // as before.
  const lookoutNightMap = !features.isPureASWMap && (mapHasPtNodes(mapDef)
    || Object.values(mapDef.nodes || {}).some((n) => n && n.type === 'night_start' && n.comps && n.comps.length));
  const lookoutBossFP = features.isPureASWMap ? 0 : Math.max(0, ...Object.values(mapDef.nodes || {}).filter((n) => n && n.type === 'boss' && n.comps)
    .flatMap((n) => n.comps.map((c) => calcFleetAirPower(c.ships.map((id) => (ENEMIES[id] ? cloneShipForSortie(ENEMIES[id], true) : null)).filter(Boolean)))));
  const lookoutValued = (cand) => lookoutNightMap || (lookoutBossFP > 0
    && 3 * cand.slots.reduce((t, sl) => t + sl.equipIds.reduce((u, pid, k) => u + (pid != null ? calcSlotAirPower(pool[pid], (sl.ship.slotPlanes || [])[k] || 0, false) : 0), 0), 0) <= lookoutBossFP);
  // (Op 5's item order, the 412 lookout's +300 only on the hulls it pays on -- EA.TORP_SQD_STYPES, §92-7 -- else last at equal stats)
  const lookoutScoreFor = (ship) => {
    const sqdPays = constraints.torpSqdLookoutFit === false || EA.TORP_SQD_STYPES.has(ship.stype);
    return (e) => (e.id === TORP_SQD_LOOKOUT_ID ? (sqdPays ? 300 : -1) : 0) + (e.acc || 0) * 10 + (e.los || 0) * 5;
  };
  let eliteRuns = 0; // (Wave 65b tests: one id per runElite invocation, for _trace.evaluated tags)
  // (geminireview3 §100: the swap move's single-ship re-equip, memoised. Stage 3 replays an elite's search from the start after every
  // evaluated batch, so the same swaps are built again each time -- half of a land-base run's time. equipSingleShipFromPool reads
  // the slots, the land-base planes, the branch choices and the run's features (of which only the three the polish's second view
  // switches -- withBossCharge -- change after Stage 3 has begun) and writes the slots only: the key is all of that.)
  const reequipMemo = new Map();
  const reequipSwap = (cand, si) => {
    const key = `${si}|${features.legacySubLoss ? 1 : 0}${features._noAswGuard ? 1 : 0}|${features.subObjective || ''}|${cand.lbas ? cand.lbas.shipIds.join('.') : ''}|${cand.routeChoices ? JSON.stringify(cand.routeChoices) : ''}|${
      cand.slots.map((sl) => `${sl.ship.rosterId}:${sl.equipIds.map((p) => (p == null ? '' : p)).join('.')}:${sl.exEquipPoolId == null ? '' : sl.exEquipPoolId}:${sl.exEquipAdded ? 1 : 0}`).join(',')}`;
    let r = reequipMemo.get(key);
    if (!r) {
      equipSingleShipFromPool(cand, si, pool, mapDef, hqLevel, features, gaugePhase, equipRules, gaugeLeft);
      r = cand.slots.map((sl) => [sl.equipIds.slice(), sl.exEquipPoolId, sl.exEquipAdded]);
      if (reequipMemo.size >= 20000) reequipMemo.clear();
      reequipMemo.set(key, r);
      return;
    }
    cand.slots.forEach((sl, i) => { sl.equipIds = r[i][0].slice(); sl.exEquipPoolId = r[i][1]; sl.exEquipAdded = r[i][2]; });
  };
  // Wave 125: a replay of an elite starts after its last complete pass (one without a missing evaluation: every decision in it is
  // final) instead of repeating all of them. eIdx -> { next: pass number, hits: the evaluations used so far, state: passState() }.
  // Not for traced runs, the replay after the deadline, a collected neighbourhood, or a test clock that advances with the sorties (it
  // counts the repeated passes too); constraints.resumePasses: false = always from the start (the same result).
  const completedPasses = new Map();
  const runElite = (eIdx, collectOpts = null) => {
    const canResume = specCtx && !specCtx.final && !collectOpts && !trace &&
      (!clock.virtual || clock.frozen) && constraints.resumePasses !== false;
    const resumed = (canResume && completedPasses.get(eIdx)) || null;
    const prior = resumed && resumed.state;
    if (resumed) {
      specCtx.hits = resumed.hits.slice();
      parStats.reusedPasses = (parStats.reusedPasses || 0) + resumed.next;
    }
    const eliteRun = ++eliteRuns;
    let moveTag = null; // (Wave 65b tests: set by a caller of tryMove, recorded with the evaluated move)
    const opStats = {};
    for (const k of [...STAT_KINDS, 'exslot']) opStats[k] = { tried: 0, screenPassed: 0, accepted: 0 };
    if (rulesGate) opStats.equipGate = { tried: 0, screenPassed: 0, accepted: 0 };
    if (prior) for (const k of Object.keys(opStats)) Object.assign(opStats[k], prior.opStats[k]);
    let curCand = cloneCandidate(prior ? prior.curCand : collectOpts ? collectOpts.cand : elites[eIdx].cand);
    // Wave 34 'reassign' move bookkeeping (gear allocation only: ship order / formations do not matter)
    const gearSig = (c) => c.slots.map((sl) => `${sl.ship.rosterId}[${sl.equipIds.join(',')}]`).sort().join('|');
    const eliteGearSig = gearSig(elites[eIdx].cand);
    let lastReassignSig = prior ? prior.lastReassignSig : null;
    const localSeed = (stage3Seed + eIdx * 997) >>> 0;
    const confirmSeed = (localSeed ^ 0xabcdef01) >>> 0;
    let curEval = prior ? prior.curEval : collectOpts ? collectOpts.eval : evaluate(curCand, stage3Trials, localSeed, true);
    if (!curEval) throw SPEC_ABORT;
    let movesTried = prior ? prior.movesTried : 0;
    let opKind = null;
    let opCap = Infinity;
    let opUsed = 0;
    let carry = 0;
    let passNo = resumed ? resumed.next - 1 : 0;
    const freeExFilled = new Map(prior ? prior.freeExFilled : undefined); // rosterId -> poolId of zero-step exSlot fills (to build the Stage 4 sibling)
    const latch = deadlineLatch[eIdx];
    const timeUp = (kind, marginMs) => {
      const k = `${kind}:${movesTried}`;
      if (latch.has(k)) return latch.get(k);
      const v = nowMs() + marginMs >= greedyDeadlineMs();
      latch.set(k, v);
      return v;
    };

    let stopFlag = null; // (Wave 57: why a converging elite stopped -- 'cap' | 'deadline'; else 'converged' / 'maxPasses')
    const budgetLeft = () => {
      if (collectOpts) return movesTried < collectOpts.cap;
      if (movesTried >= (convergeOn ? convergeMoveCap : maxMovesPerElite)) { stopFlag = stopFlag || 'cap'; return false; }
      if (specCtx && specCtx.stopped) return false;
      if (opUsed >= opCap) return false;
      if (timeUp('budget', 0)) {
        markTruncated('stage3');
        stopFlag = stopFlag || 'deadline';
        return false;
      }
      return true;
    };
    // When a pass has fewer moves than operator classes, a window of `passBudget` operators (rotating with elite index and
    // pass) gets 1 move each, so across the elites every operator class is still attempted.
    // minCap lets the flagship operator finish its full sweep (<= 5 hulls) in pass 0, as before the quota change.
    // Non-flag operators share what the flagship sweep left (weights renormalised over the 7 non-flag classes).
    const beginOp = (kind, budget, minCap = 0) => {
      opKind = kind;
      const list = kind === 'flag' ? OP_KINDS : NON_FLAG_OPS;
      let base;
      if (budget < 2 * list.length) {
        // Small budget: 1 move per operator inside a window of `budget` operators rotating with elite index / pass
        const n = list.length;
        const start = (eIdx + passNo) % n;
        base = ((list.indexOf(kind) - start + n) % n) < budget ? 1 : 0;
        if (minCap > 0) base = Math.max(base, Math.min(minCap, Math.floor(budget / 2)));
      } else {
        const w = kind === 'flag' ? OP_WEIGHTS.flag : OP_WEIGHTS[kind] / (1 - OP_WEIGHTS.flag);
        base = Math.max(1, minCap, Math.floor(w * budget));
      }
      opCap = collectOpts ? Infinity : base + carry;
      opUsed = 0;
    };
    const endOp = () => {
      carry = Number.isFinite(opCap) ? Math.max(0, opCap - opUsed) : 0;
      opKind = null;
      opCap = Infinity;
      opUsed = 0;
    };

    const touchTriedSigs = new Set(prior ? prior.touchTriedSigs : undefined); // don't repeat a rejected touch
    // Wave 56b: a move whose result was already tried against this same current candidate is not tried again (it would
    // repeat the same screen and only draw a fresh confirmation, and it used up the operator quota: a ship's later slots were
    // never reached); it costs no move. Cleared implicitly when a move is accepted (the current candidate changes).
    const triedFromCur = new Set(prior ? prior.triedFromCur : undefined);
    const seqStats = { screenExt: 0, screenExtPassed: 0, confirmExt: 0, confirmExtAccepted: 0, dupSkipped: 0 };
    if (prior) Object.assign(seqStats, prior.seqStats);
    // Everything one pass leaves for the next (evaluations are immutable). A new variable of runElite that outlives a pass belongs in
    // here and in its declaration above; tests/verify_wave125_fork.js compares this list with the declarations.
    const passState = () => ({
      curCand: cloneCandidate(curCand), curEval, movesTried, lastReassignSig,
      freeExFilled: new Map(freeExFilled), touchTriedSigs: new Set(touchTriedSigs), triedFromCur: new Set(triedFromCur),
      seqStats: { ...seqStats }, opStats: Object.fromEntries(Object.entries(opStats).map(([k, v]) => [k, { ...v }])),
    });
    // Wave 64 (tests only, via _trace.seqAccepted): each move accepted at the 3600-trial look, with its paired comparisons there
    // (primary metric and boss S). Not part of stats / results.
    const seqAccepted = [];
    const tryMove = (nextCand, moveDesc, zMin = stage3ScreenZ, zConfirmMin = 1.80) => {
      if (!budgetLeft()) return false;
      if (trace && trace.triedDescs instanceof Set && !collectOpts) trace.triedDescs.add(moveDesc); // (Wave 57 tests: greedy moves offered)
      refreshArLoadout(nextCand, pool, mapDef, hqLevel, features, gaugePhase, gaugeLeft); // (Wave 42 review 3: AR position)
      // Wave 51 (audit20 H1): per-slot restrictions -- the move's ships are re-arranged legally; a move that would leave an item
      // in no allowed slot is not tried (deterministic, like the rules gate below)
      if (!legalizeCandidateSlots(nextCand, pool)) return false;
      // Wave 66: a move whose candidate holds one warehouse item twice is not tried (it cannot be simulated: sequentially the
      // evaluation threw and ended the run; in a speculative replay the pool skipped it and the replay waited for it forever --
      // live 7-4, a stale AACI kit). Deterministic, like the gates below.
      if (candHasDuplicatePoolIds(nextCand)) return false;
      // Wave 28 gate: a move violating --require-equip is not counted (movesTried / opUsed) and never enters the race
      // neighbourhood. Deterministic predicate, so speculative replays see the same decisions; null without rules.
      if (rulesGate !== null && !rulesGate(nextCand)) {
        if (collectOpts) collectOpts.gateRejected = (collectOpts.gateRejected || 0) + 1; // race neighbourhood (P3-a)
        else opStats.equipGate.tried++;
        return false;
      }
      // Wave 65b (tests, _trace.evaluated = []): moves that really get evaluated -- the race neighbourhood (screened as a whole)
      // or the greedy screen below; tag = the caller's moveTag (run | pass | ship | kind)
      const noteEval = () => { if (trace && Array.isArray(trace.evaluated) && trace.evaluated.length < 4000) trace.evaluated.push({ desc: moveDesc, tag: moveTag }); };
      if (collectOpts) {
        movesTried++;
        collectOpts.moves.push({ cand: nextCand, desc: moveDesc, op: opKind });
        noteEval();
        return false;
      }
      if (dedupOn) {
        const dupKey = `${candidateSignature(curCand, pool)}>>${candidateSignature(nextCand, pool)}`;
        if (triedFromCur.has(dupKey)) { seqStats.dupSkipped++; return false; }
        triedFromCur.add(dupKey);
      }
      movesTried++;
      opUsed++;
      const st = opKind ? opStats[opKind] : null;
      if (st) st.tried++;
      noteEval();
      const nextEval = evaluate(nextCand, stage3Trials, localSeed, true);
      if (!nextEval) {
        // final replay after the deadline: stop the search here, like a sequential run that ran out of time
        if (specCtx.final) { specCtx.stopped = true; markTruncated('stage3'); return false; }
        // speculative replay: unknown screen -> assume rejected; stop once K screens are pending
        if (++specCtx.screenMisses >= specCtx.K) throw SPEC_ABORT;
        return false;
      }
      let screenKind = classifyPairedImprovement(curEval, nextEval, objective, constraints, zMin);
      if (seqOn && !screenKind && classifyPairedImprovement(curEval, nextEval, objective, constraints, zMin - SEQ.screenZone)) {
        // Wave 56b: borderline screen -> second look at 1200 trials (the 400 are its prefix)
        if (timeUp('screenExt', 2 * (SEQ.screenExtTrials - stage3Trials) * estMsPerSortie() * 1.10)) { markTruncated('stage3'); return false; }
        seqStats.screenExt++;
        const curX = evaluate(curCand, SEQ.screenExtTrials, localSeed, true);
        const nextX = evaluate(nextCand, SEQ.screenExtTrials, localSeed, true);
        if (!curX || !nextX) { // speculative replay: pending -> assume rejected (final replay: stop)
          if (specCtx && specCtx.final) { specCtx.stopped = true; markTruncated('stage3'); }
          return false;
        }
        screenKind = classifyPairedImprovement(curX, nextX, objective, constraints, zMin - SEQ.screenExtDrop);
        if (screenKind) seqStats.screenExtPassed++;
      }
      if (!screenKind) return false;
      if (st) st.screenPassed++;

      // Guard against launching a 2x1200 confirmation that would overshoot Stage 3's deadline into Stage 4's reserve!
      const estConfirmMs = 2 * stage3ConfirmTrials * estMsPerSortie() * 1.10;
      if (timeUp('confirm', estConfirmMs)) {
        markTruncated('stage3');
        return false;
      }

      // High-power independent fresh-seed CRN confirmation (1200 trials default) calibrated to maxMovesPerElite:
      // Exact analytical null rates (M=52): 0.127%/move -> 6.4% per elite -> ~28% across 5 elites (avg 0.33 moves/run);
      // primary path -2pp regression ~1e-5; +5pp real power 46.3% (q=0.35) / 83% (q=0.15).
      const moveConfirmSeed = (confirmSeed ^ Math.imul(movesTried + 1, 0x9e3779b1)) >>> 0;
      const zConfirmEff = stage3ConfirmZ(zConfirmMin, convergeOn ? Math.max(maxMovesPerElite, movesTried) : maxMovesPerElite);
      // decision of the screen's kind on a confirmation sample at threshold z (unchanged rules; only z varies by look)
      const confirmPass = (curConf, nextConf, z) => {
        if (screenKind === 'costTieBreak') {
          // One-sided 95% non-inferiority confirmation (-1pp margin) on primary win rate + confirmed compositeCost drop
          const mKey = OBJ.tieBreakKeyOf(objective);
          // ratio objectives (Wave 31: also cost-count): the ratio's rate (boss S / target count) must not drop
          if (rs && (rs.rateOf(nextConf) || 0) < (rs.rateOf(curConf) || 0)) return false;
          // Wave 28: non-inferiority margin in the metric's unit (proportion 0.01 = 1pp; count objectives 0.02 per sortie)
          // (Wave 79 §57: with the decision metric at 0% on both samples the boss A win / reach must be non-inferior too)
          const gk = constraints.stage3ZeroTie !== false ? zeroTieGuardKeys(curConf, nextConf, objective, rs ? 'bossA' : mKey, zeroTieLowRate(constraints)) : null;
          return confirmCostTieBreak(curConf, nextConf, mKey, z, isCountT ? 0.02 : 0.01, gk);
        }
        if (screenKind === 'bossATieBreak') {
          if ((nextConf.rates.bossS || 0) < (curConf.rates.bossS || 0)) return false;
          if (objective === 'bossFlagKill' && (nextConf.rates.bossFlagKill || 0) < (curConf.rates.bossFlagKill || 0)) return false; // (Wave 79 §57)
          const confCmp = pairedCompare(curConf.trialMetrics.bossA, nextConf.trialMetrics.bossA, true);
          return confCmp.meanDiff > 0 && confCmp.z >= z;
        }
        // Wave 54: boss A non-inferior (one-sided 95% lower bound >= -1pp, as the cost tie-break) + confirmed boss S gain
        if (screenKind === 'bossSTieBreak') return confirmBossSTieBreak(curConf, nextConf, z);
        if (rs) return !!classifyPairedImprovement(curConf, nextConf, objective, constraints, z);
        const mKey = OBJ.metricKeyOf(objective);
        const confCmp = pairedCompare(curConf.trialMetrics[mKey], nextConf.trialMetrics[mKey], true);
        return confCmp.meanDiff > 0 && confCmp.z >= z;
      };
      const pendingConf = () => { // speculative replay: confirmation pending -> assume rejected (final replay: stop)
        if (specCtx && specCtx.final) { specCtx.stopped = true; markTruncated('stage3'); }
        return false;
      };
      const curConf = evaluate(curCand, stage3ConfirmTrials, moveConfirmSeed, true);
      const nextConf = evaluate(nextCand, stage3ConfirmTrials, moveConfirmSeed, true);
      if (!curConf || !nextConf) return pendingConf();
      // Wave 56b: two-look confirmation (see SEQ); the 3600-trial look shares the seed, so its first 1200 trials are these
      const zLook = zConfirmEff + (seqOn ? SEQ.confirmLift : 0);
      // (Wave 57b: with sGuard a step that passes the confirmation but not the S guard at 1200 trials is judged again at 3600)
      // (blocked steps counted once: speculative replays re-run the same confirmations)
      const guardHit = (c, n) => { const b = sGuardBlocks(c, n, objective, constraints); if (b) sGuardStats.keys.add(`${eIdx}:${candidateSignature(curCand, pool)}>>${candidateSignature(nextCand, pool)}`); return b; };
      if (!confirmPass(curConf, nextConf, zLook) || guardHit(curConf, nextConf)) {
        if (!seqOn || !confirmPass(curConf, nextConf, zLook - SEQ.confirmZone)) return false;
        if (timeUp('confirmExt', 2 * (SEQ.confirmExtTrials - stage3ConfirmTrials) * estMsPerSortie() * 1.10)) { markTruncated('stage3'); return false; }
        seqStats.confirmExt++;
        const curC2 = evaluate(curCand, SEQ.confirmExtTrials, moveConfirmSeed, true);
        const nextC2 = evaluate(nextCand, SEQ.confirmExtTrials, moveConfirmSeed, true);
        if (!curC2 || !nextC2) return pendingConf();
        if (!confirmPass(curC2, nextC2, zLook) || guardHit(curC2, nextC2)) return false;
        seqStats.confirmExtAccepted++;
        if (trace) {
          const mKey = OBJ.metricKeyOf(objective);
          const pc = (k) => { const c = pairedCompare(curC2.trialMetrics[k], nextC2.trialMetrics[k], true); return { diff: c.meanDiff, z: c.z }; };
          seqAccepted.push({ move: moveDesc, kind: screenKind || null, zLook, metric: mKey, primary: pc(mKey), bossS: pc('bossS') });
        }
      }

      curCand = nextCand;
      curCand.moves.push(moveDesc);
      curEval = nextEval;
      if (st) st.accepted++;
      return true;
    };

    // Zero-step free exSlot fill (ONLY ships with rawExSlot === '已开未装'): screened for non-inferiority on the 400-trial sample
    // (z > -1.0) without spending a move or a 2x1200 confirmation; the un-filled sibling is handed to Stage 4 Pass A as the real gate.
    const tryFreeExSlots = () => {
      const next = cloneCandidate(curCand);
      const descs = [];
      const fills = [];
      for (let si = 0; si < next.slots.length; si++) {
        const sl = next.slots[si];
        if (features.exJoint) {
          // Wave 35: every opened ex slot left empty (usually: no allowed ex item was free when the candidate was built)
          if (!EA.exSlotOpened(sl.ship) || sl.exEquipPoolId != null) continue;
          if (sl.ship.exEquip && sl.ship.exEquip.id && !pool.some((e) => e.id === sl.ship.exEquip.id)) continue; // (untracked item)
          const pid = pickExPid(sl.ship, pool, getUsedPoolIds(next), exCtxOfCand(next, features, mapDef, hqLevel, gaugePhase, gaugeLeft), otherShipsOf(next, si), sl.equipIds);
          if (pid == null) continue;
          sl.exEquipPoolId = pid;
          sl.exEquipAdded = !EA.samePortItem(sl.ship, pool[pid]);
          fills.push([sl.ship.rosterId, pid]);
          descs.push(`${sl.ship.name}空增设+${pool[pid].name}`);
          continue;
        }
        if (sl.ship.rawExSlot !== '已开未装' || sl.exEquipPoolId != null) continue;
        const used = getUsedPoolIds(next);
        const airW = exCtxOfCand(next, features, mapDef, hqLevel, gaugePhase, gaugeLeft).air === false ? 0 : 1; // Wave 45: no AA value without enemy aircraft on the route
        let exPid = -1, exBestSc = -1e9;
        for (let pid = 0; pid < pool.length; pid++) {
          if (used.has(pid)) continue;
          const e = pool[pid];
          if (!allowDamcon && isDamcon(e)) continue;
          if (e.type2 === ETYPE.RATION) continue;
          if (!canEquipExSlotMaster(sl.ship, e)) continue;
          // (§92-7: the 412 terms only on the hulls the engine pays it on, as EA.exSlotScore; torpSqdLookoutFit false = every hull)
          const sqdPays = e.id !== TORP_SQD_LOOKOUT_ID || constraints.torpSqdLookoutFit === false || EA.TORP_SQD_STYPES.has(sl.ship.stype);
          const sc = (e.id === TORP_SQD_LOOKOUT_ID && sqdPays ? 300 : 0)
            + (e.type2 === ETYPE.AA_GUN ? (120 + (e.aa || 0) * 10) * airW : 0)
            + (e.type2 === ETYPE.LOOKOUT && sqdPays ? 100 : 0)
            + (e.fp || 0) * 8 + (e.aa || 0) * 6 * airW + (e.eva || 0) * 4 + (e.armor || 0) * 5;
          if (sc > exBestSc) { exBestSc = sc; exPid = pid; }
        }
        if (exPid < 0) continue;
        sl.exEquipPoolId = exPid;
        sl.exEquipAdded = true;
        fills.push([sl.ship.rosterId, exPid]);
        descs.push(`${sl.ship.name}空增设+${pool[exPid].name}`);
      }
      if (!descs.length) return;
      if (collectOpts) { collectOpts.moves.push({ cand: next, desc: descs.join(' + '), op: 'exslot' }); return; }
      if (timeUp('exslot', 0)) { markTruncated('stage3'); return; }
      opStats.exslot.tried++;
      const nextEval = evaluate(next, stage3Trials, localSeed, true);
      if (!nextEval) { // barrier: the free fill is usually kept (z > -1); final replay: skip the fill
        if (specCtx && specCtx.final) return;
        throw SPEC_ABORT;
      }
      const cmp = pairedCompare(curEval.trialMetrics[s3Key], nextEval.trialMetrics[s3Key], true);
      if (cmp.z <= -1.0) return;
      opStats.exslot.screenPassed++;
      opStats.exslot.accepted++;
      for (const [rid, pid] of fills) freeExFilled.set(rid, pid);
      next.moves.push(...descs);
      curCand = next;
      curEval = nextEval;
    };

    for (let pass = resumed ? resumed.next : 0; pass < (collectOpts ? 1 : (convergeOn ? STAGE3_CONVERGE.maxPasses : 2)); pass++) {
      if (!budgetLeft()) break;
      let improvedAny = false;
      // Wave 57: converging search -> every pass gets the budget's step count, split over the operators by their quotas as the
      // first legacy pass (so a deadline never starves the later operators); a move already tried against the unchanged current
      // candidate is skipped without quota (move de-duplication), so the next pass reaches further down every operator's list.
      // Converged = a pass that accepted nothing and found no untried move (the whole neighbourhood is tested).
      const passBudget = convergeOn && !collectOpts ? maxMovesPerElite : Math.max(0, maxMovesPerElite - movesTried);
      const triedAtPassStart = movesTried;
      carry = 0;
      passNo = pass;
      tryFreeExSlots();

      // Impact-ordered Stage 3 operators (Audit #5 P1-6), each bounded by its per-pass quota (P1-3):
      // 1) Flagship protection FIRST (ordered by highest taihaRate so fragile retreat-culprit ships are always tested first!)
      // 2) Semantic equipment fine-tuning SECOND (round-robin across ships)
      // 3) Hotspot per-node formations & carrier plane slot swaps THIRD
      // 4) Night aux / night carrier, speed (高速 / 高速+), ship swaps, and escort turn-order swaps LAST.

      // Op 1 (High Impact): Flagship selection ordered by descending taihaRate (+flagship protection & +15 CI/Obs)
      const flagOrder = [];
      for (let si = 1; si < curCand.slots.length && opEnabled.flag; si++) {
        const s = curCand.slots[si].ship;
        if (flagshipTypes.length > 0 && !flagshipTypes.includes(s.stype)) continue;
        if (flagPred && !flagPred(s)) continue;
        flagOrder.push({
          rosterId: s.rosterId,
          taiha: curEval.fleetSummary.ships[si]?.taihaRate || 0,
          hpArmor: (s.maxHp || 30) + (s.baseArmor || 20),
        });
      }
      flagOrder.sort((a, b) => (b.taiha - a.taiha) || (a.hpArmor - b.hpArmor));
      const movesBeforeFlag = movesTried;
      if (opEnabled.flag) { // Wave 26: off under --lock-order (restBudget = passBudget)
        beginOp('flag', passBudget, pass === 0 ? flagOrder.length : 0);
        for (const fo of flagOrder) {
          if (!budgetLeft()) break;
          const si = curCand.slots.findIndex((sl) => sl.ship.rosterId === fo.rosterId);
          if (si <= 0) continue;
          const s = curCand.slots[si].ship;
          const next = cloneCandidate(curCand);
          const [moved] = next.slots.splice(si, 1);
          next.slots.unshift(moved);
          if (tryMove(next, `旗舰改为${s.name}`)) improvedAny = true;
        }
        endOp();
      }
      carry = 0;
      // Remaining operators share the moves the flagship sweep left (rotating 1-move window when fewer moves than operators)
      const restBudget = Math.max(0, passBudget - (movesTried - movesBeforeFlag));

      // Op 2 (High Impact): Per-slot semantic equipment fine-tuning, one generator per ship driven round-robin
      // (state such as `used` / current item is re-read right before every attempt, so interleaving never double-books a pool item)
      beginOp('equip', restBudget);
      // Wave 34: 'reassign' -- re-solve every equipment kind of the current candidate in one move (exact same-kind assignment,
      // generic per-kind score + canEquip, kits / routing gear keep their class; equipAssign.reassignCandidateByKind). Stage 1
      // candidates already went through autoEquipFleet's role-scored pass, so it is proposed only once the gear has drifted
      // (ship swaps / single-slot moves since the elite's start) and never twice for the same gear.
      {
        const gs = gearSig(curCand);
        if (gs !== eliteGearSig && gs !== lastReassignSig) {
          lastReassignSig = gs;
          const next = cloneCandidate(curCand);
          const nRe = EA.reassignCandidateByKind(next, pool, getUsedPoolIds(next), { ctx: seaCtxOfCand(next, mapDef, hqLevel, pool, gaugePhase, gaugeLeft, features) }); // (Wave 42: merged classes)
          if (nRe > 0 && tryMove(next, `同类装备重分配(${nRe}格)`)) improvedAny = true;
        }
      }
      // Wave 52 (geminireview §35-B): a whole AACI kit in one move (any ship type: battleship #4 / #6, generic #7 / #8, ship-specific
      // kits ...; aaciKitProposals) -- single-slot moves cannot cross the valley of a 2-3 piece kit. First move of the ship's
      // turn, only for the (<= 2) ships whose kit matters for the fleet and only on routes where anti-air matters.
      // Wave 84: a kit move is tried completed first (settleReleased: the pieces it pushes off the ship go to the teammates that
      // gain from them), then as it is. constraints.stage3KitSettle: false = the kit alone (pre-84).
      const tryKitMove = (next, desc) => {
        if (constraints.stage3KitSettle !== false) {
          const st = settleReleased(curCand, next, pool, { ctx: seaCtxOfCand(next, mapDef, hqLevel, pool, gaugePhase, gaugeLeft, features) });
          if (st && !candHasDuplicatePoolIds(st.cand)
            && tryMove(st.cand, `${desc}+补位(${st.steps.map((x) => `${st.cand.slots[x.si].ship.name}格${x.k + 1}→${pool[x.pid].name}`).join(',')})`)) return true;
        }
        return tryMove(next, desc);
      };
      function* aaciKitMovesForShip(si) {
        if (!aaciOnFor(curCand)) return;
        const multi = aaciMultiFor(curCand);
        const props = aaciKitProposals(curCand, pool, !!features.exJoint, aaciAntiSub, aaciMemo.props, aaciLosCtx, multi ? { multi: true, subs: multi.subs } : null).filter((x) => x.si === si);
        const nm = (t) => (t == null ? '空' : t === 'X' ? '增设' : pool[t].name);
        for (const p of props) {
          const next = applyAaciKitToCand(curCand, si, p.kit, pool);
          // Wave 66: the proposals come from the ship's turn start; a move accepted between two yields can have taken a kit item
          // (live 7-4: 吹雪改切DA took the 91式 the 伊勢改 kit wanted) -> that kit is skipped (tryMove would refuse it as well)
          if (candHasDuplicatePoolIds(next)) continue;
          const desc = `${curCand.slots[si].ship.name}对空CI#${p.kit.id}(${p.kit.changes.map((c) => `${c.pos === 'ex' ? '增设' : `格${c.pos + 1}`}→${nm(c.to)}`).join(',')})`;
          const ok = tryKitMove(next, desc);
          if (ok) improvedAny = true;
          // (diagnostics, constraints._trace: kit moves offered by the greedy pass; speculative replays may repeat entries)
          if (trace && !collectOpts) (trace.aaciKitMoves = trace.aaciKitMoves || []).push({ elite: eIdx, desc, accepted: ok });
          yield;
          if (ok) break;
        }
      }
      // Wave 61: objective 'tp' -- transport gear moves (part of the equip operator's quota; nothing without tpObj). On the first
      // ship's turn the fleet-level rung moves: up to the next TP breakpoint above the current static TP_S (injectTpGear), down to
      // the breakpoint the TP_S already reaches (trim surplus TP that changes no sortie count) and to the breakpoint below it
      // (removeTpGear + combat refill). On every ship's turn: drum -> free landing craft in the same slot (+3 TP) and, on PT
      // routes, a plain landing craft -> a free anti-PT boat (409 / 408, same TP).
      function* tpMovesForShip(si) {
        if (!tpCtx) return;
        if (si === 0) {
          const cur = candTpStatic(curCand, pool);
          const bps = TR.tpBreakpoints(tpCtx.H).filter((b) => b.tp <= tpCtx.H);
          const T0 = TR.shipTypeTp(curCand.slots.map((sl) => sl.ship));
          const up = bps.find((b) => b.tp > cur);
          const at = bps.filter((b) => b.tp <= cur).pop();
          const below = at ? bps.filter((b) => b.tp < at.tp && b.tp >= T0).pop() : null;
          const moves = [];
          if (up) moves.push({ target: up, dir: 1 });
          if (at && at.tp < cur && at.tp >= T0) moves.push({ target: at, dir: -1 });
          if (below) moves.push({ target: below, dir: -1 });
          for (const m of moves) {
            const next = cloneCandidate(curCand);
            const ctx = tpCtxFor(next);
            const d = m.dir > 0 ? injectTpGear(next, pool, m.target.tp, ctx) : removeTpGear(next, pool, m.target.tp, { ...ctx, keepDA: features.ddFillKeepDA !== false });
            if (!(d > 0)) continue;
            const after = candTpStatic(next, pool);
            const ok = tryMove(next, `运输TP ${cur}→${after}(${m.target.runs}档${m.target.tp})`);
            if (ok) improvedAny = true;
            yield;
            if (ok) return;
          }
        }
        const sl0 = curCand.slots[si];
        const s0 = sl0.ship;
        const used0 = getUsedPoolIds(curCand);
        for (let k = 0; k < sl0.equipIds.length; k++) {
          const pid = sl0.equipIds[k];
          const e = pid != null ? pool[pid] : null;
          if (!e || !TR.isTpItem(e) || tpCtx.keepKinds.has(e.type2)) continue;
          let to = -1;
          if (e.type2 === ETYPE.DRUM) to = findBestUnused(pool, used0, s0, (x) => x.type2 === ETYPE.LANDING_CRAFT, (x) => -EA.tpPrefRank(x, tpCtx.ptRoute), k);
          else if (tpCtx.ptRoute && e.type2 === ETYPE.LANDING_CRAFT && EA.tpPrefRank(e, true) >= 10) to = findBestUnused(pool, used0, s0, (x) => x.type2 === ETYPE.LANDING_CRAFT && EA.tpPrefRank(x, true) < 10, (x) => -EA.tpPrefRank(x, true), k);
          if (to < 0) continue;
          const next = cloneCandidate(curCand);
          next.slots[si].equipIds[k] = to;
          const ok = tryMove(next, `${s0.name}格${k + 1}${e.name}→${pool[to].name}`);
          if (ok) improvedAny = true;
          yield;
          if (ok) return;
        }
      }
      // §92 B: the 伊勢型改二 cut-in pair as one kit move (iseCiKitVariants), hulls of fahOf only (none on the benchmark ports)
      function* iseCiKitMovesForShip(si) {
        if (features.isPureASWMap || !fahOf(curCand.slots[si].ship) || !SA92.ISE_K2_IDS.has(curCand.slots[si].ship.masterId || 0)) return;
        for (const v of iseCiKitVariants(curCand, si, pool, features)) {
          if (candHasDuplicatePoolIds(v.cand)) continue;
          const ok = tryKitMove(v.cand, v.desc);
          if (ok) improvedAny = true;
          yield;
          if (ok) break;
        }
      }
      function* equipMovesForShip(si) {
        const s = curCand.slots[si].ship;
        const aiEngS3 = features.aiPicker === 'engine' && !!(features.aiTargets && features.aiTargets.list.length); // (§92 C)
        yield* aaciKitMovesForShip(si); // (Wave 52)
        yield* iseCiKitMovesForShip(si); // (§92 B)
        if (tpCtx) yield* tpMovesForShip(si); // (Wave 61)
        if (isCarrier(s)) {
          const cats = [
            { tag: '舰战', pred: (e) => e.type2 === ETYPE.FIGHTER, score: (e) => (e.aa || 0) * 10 + (e.alv || 0) * 6 + (e.lv || 0) * 2 },
            { tag: '舰攻', pred: (e) => e.type2 === ETYPE.TORP_BOMBER, score: (e) => (e.torp || 0) * 10 + (e.alv || 0) * 8 + (e.aa || 0) * 4 },
            { tag: '舰爆', pred: (e) => e.type2 === ETYPE.DIVE_BOMBER, score: (e) => (e.bomb || 0) * 10 + (e.alv || 0) * 8 + (e.aa || 0) * 4 },
            { tag: '彩云', pred: (e) => isSaiun(e), score: (e) => (e.los || 0) * 10 },
            { tag: '电探', pred: (e) => isRadar(e), score: (e) => (e.los || 0) * 10 + (e.acc || 0) * 5 },
          ];
          if (features.hasInstallation) {
            cats.push({ tag: '对地舰爆', pred: (e) => e.type2 === ETYPE.DIVE_BOMBER && ANTI_INSTALL_DB_IDS.has(e.id), score: (e) => (e.bomb || 0) * 12 + (e.alv || 0) * 8 });
          }
          if (features.hasEnemySubs && s.stype === STYPE.CVL) {
            cats.push({ tag: '反潜机', pred: (e) => (e.asw || 0) >= 7 && (e.type2 === ETYPE.TORP_BOMBER || e.type2 === ETYPE.ASW_PATROL || e.type2 === ETYPE.AUTOGYRO), score: (e) => (e.asw || 0) * 10 });
          }
          // geminireview §26 RC5 (2026-11-30): the equip quota (~3-4 moves per ship) never reached the slots holding a radar /
          // carrier recon (canonicalised into the last, smallest slots), so "carrier radar -> attack plane" (+8pp kill on 2-5)
          // was never proposed. Visit non-attack-plane slots first (radar / recon, then fighters), and on a radar / recon slot
          // try attack planes first.
          const slotRank = (pid) => {
            const e = pid != null ? pool[pid] : null;
            if (!e) return 0;
            if (isRadar(e) || isCarrierReconEq(e)) return 1;
            if (e.type2 === ETYPE.FIGHTER) return 2;
            return 3;
          };
          const slotOrder = curCand.slots[si].equipIds.map((pid, k) => ({ k, r: slotRank(pid) })).sort((a, b) => a.r - b.r || a.k - b.k).map((x) => x.k);
          const attackFirst = [...cats.filter((c) => c.tag === '舰攻' || c.tag === '舰爆' || c.tag === '对地舰爆'), ...cats.filter((c) => c.tag !== '舰攻' && c.tag !== '舰爆' && c.tag !== '对地舰爆')];
          for (const k of slotOrder) {
            const slotCats = slotRank(curCand.slots[si].equipIds[k]) === 1 ? attackFirst : cats;
            for (const cat of slotCats) {
              const curPid = curCand.slots[si].equipIds[k];
              const curEq = curPid != null ? pool[curPid] : null;
              // Never break up the night-carrier kit (NOAP) via day-plane fine-tuning
              if (isNoapEq(curEq)) break;
              if (cat.tag === '电探' && curEq && curEq.type2 === ETYPE.FIGHTER) continue; // radar into a fighter slot: wasted move
              const carrierHasRadar = curCand.slots[si].equipIds.some((pid) => pid != null && isRadar(pool[pid]));
              if (cat.tag === '彩云' && (s.slotPlanes[k] || 0) <= 0) continue;
              if (cat.tag === '电探' && ((s.slotPlanes[k] || 0) > 12 || (carrierHasRadar && !features.checksLoS))) continue;
              // Wave 34: a slot already holding the category still gets the best unused item of it when that scores higher
              const bestPid = proposeCategoryPid(pool, getUsedPoolIds(curCand), s, cat, curEq, k);
              if (bestPid < 0) continue;
              const next = cloneCandidate(curCand);
              next.slots[si].equipIds[k] = bestPid;
              // Wave 49 (review 5): the planes of the fleet re-take their best slots after the change (a new fighter / bomber
              // into a small slot must not leave the kind inverted), as autoEquipFleet does
              EA.permuteCandidatePlanes(next, pool, { subs: !!features.hasEnemySubs, ...(features.nightCvFirst === false ? { nightCv: false } : {}) });
              const ok = tryMove(next, `${s.name}格${k + 1}→${pool[bestPid].name}`);
              if (ok) improvedAny = true;
              yield;
              if (ok) break;
            }
          }
        } else if (s.stype === STYPE.AV || s.stype === STYPE.CAV || s.stype === STYPE.BBV || isBB(s) || s.stype === STYPE.CA || s.stype === STYPE.CL
          || (s.stype === STYPE.CT && constraints.stage3TrainingCruiser !== false)) { // (§92-8: + training cruisers -- no other branch took them, the CT checks below were dead; constraints.stage3TrainingCruiser false / pre84: none, as before)
          const cats = [
            { tag: '水侦', pred: (e) => e.type2 === ETYPE.SEAPLANE_RECON, score: (e) => (e.los || 0) * 10 + (e.acc || 0) * 4 },
            { tag: '水爆', pred: (e) => e.type2 === ETYPE.SEAPLANE_BOMBER, score: (e) => (e.bomb || 0) * 4 + (e.aa || 0) * 4 + (e.alv || 0) * 5 },
            { tag: '水战', pred: (e) => e.type2 === ETYPE.SEAPLANE_FIGHTER, score: (e) => (e.aa || 0) * 10 + (e.alv || 0) * 6 },
            { tag: '甲标', pred: (e) => e.type2 === ETYPE.MIDGET_SUB, score: (e) => (e.torp || 0) * 10 },
            { tag: '彻甲弹', pred: (e) => e.type2 === ETYPE.AP_SHELL, score: (e) => (e.fp || 0) * 10 + (e.acc || 0) * 5 },
            { tag: '电探', pred: (e) => isRadar(e), score: (e) => (e.acc || 0) * 10 + (e.los || 0) * 6 },
            { tag: '副炮', pred: (e) => e.type2 === ETYPE.SECONDARY_GUN, score: (e) => (e.fp || 0) * 10 + (e.acc || 0) * 5 },
          ];
          if (features.hasInstallation) {
            cats.unshift(
              { tag: '三式弹', pred: (e) => e.type2 === ETYPE.TYPE3_SHELL, score: antiInstallGearScore },
              { tag: '对陆装备', pred: isAntiInstallGear, score: antiInstallGearScore }
            );
          }
          if (features.hasEnemySubs && (s.stype === STYPE.CL || s.stype === STYPE.CT)) {
            cats.push({ tag: '声呐', pred: (e) => e.type2 === ETYPE.SONAR, score: (e) => (e.asw || 0) * 10 });
          }
          // §92 B (geminireview3 §92-5): a hull able to carry a day fighter (fahOf: 伊勢改二 / 日向改二; none on the benchmark ports) --
          // a day fighter where the route meets enemy air (by its air power in the hull's largest plane slot), and the 彗星(六三四空)
          // of the 伊勢型改二 sea-air cut-in (specialAttacks getIseDayCISetup: two of them with planes, a main gun, AS)
          if (fahOf(s)) {
            const nMax = Math.max(0, ...(s.slotPlanes || []));
            if (seaCtxOfCand(curCand, mapDef, hqLevel, pool, gaugePhase, gaugeLeft, features).air) cats.push({ tag: '舰战', pred: isDayFighterEq, score: (e) => calcSlotAirPower(e, nMax, false) + (e.lv || 0) * 0.01 });
            if (SA92.ISE_K2_IDS.has(s.masterId || 0)) cats.push({ tag: '六三四舰爆', pred: (e) => SA92.SUISEI634_IDS.has(e.id), score: (e) => (e.bomb || 0) * 10 + (e.alv || 0) * 6 + (e.lv || 0) });
          }
          // Wave 98 (geminireview3 §85), opt-in (constraints.stage3MainGunSlots: true): a main gun of the hull's class from the
          // third slot on, the slot's last category (the night main-gun cut-in). By default these loadouts come from the final
          // polish only (nightGunMoves), which leaves the search path of every map as it was.
          if (constraints.stage3MainGunSlots === true && (isBB(s) || s.stype === STYPE.CA || s.stype === STYPE.CAV || s.stype === STYPE.CL || s.stype === STYPE.CT)) { // (Wave 99: + light cruisers)
            const gunT2 = isBB(s) ? ETYPE.LARGE_GUN : ETYPE.MEDIUM_GUN;
            cats.push({ tag: '主炮', pred: (e) => e.type2 === gunT2, score: (e) => EA.genericKindScore(s, e) });
          }
          // §94 (geminireview3 §94-3.1, constraints.stage3LookoutSlots): on a lookout map (lookoutValued) a cruiser / training
          // cruiser that holds no lookout (main or ex slot) gets the lookout category in her slots from the third on, right after
          // the seaplane ones (5-3: 妙高改 / 羽黒改 / 神通改二 had only the seaplane and the radar there, +1.3~2.1pp boss flagship
          // kill each -- review table; as the last category the equip quota never reached it). The check in the slot loop
          // drops it once one of her slots took one.
          const lookoutHeld = () => { const sl = curCand.slots[si]; return sl.equipIds.some((p) => p != null && pool[p].type2 === ETYPE.LOOKOUT) || (sl.exEquipPoolId != null && pool[sl.exEquipPoolId].type2 === ETYPE.LOOKOUT); };
          if (constraints.stage3LookoutSlots !== false && [STYPE.CA, STYPE.CAV, STYPE.CL, STYPE.CT].includes(s.stype) && !lookoutHeld() && lookoutValued(curCand)) {
            cats.splice(cats.findIndex((c) => c.tag === '水战') + 1, 0, { tag: '见张员', pred: (e) => e.type2 === ETYPE.LOOKOUT, score: lookoutScoreFor(s) });
          }
          // Installation boss: anti-installation gear may also take main-gun slots 1..2 of CL/CA (audit 2026-11-30: the generic
          // categories start at slot 3, so 4-3 神通改二 2nd rocket in slot 1, +2.8pp S, was never proposed)
          if (features.bossHasInstallation && [STYPE.CL, STYPE.CT, STYPE.CA, STYPE.CAV].includes(s.stype)) {
            for (let k = 0; k < Math.min(2, curCand.slots[si].equipIds.length); k++) {
              const curPid = curCand.slots[si].equipIds[k];
              const curEq = curPid != null ? pool[curPid] : null;
              // (§92 C, engine picker: the item's engine value in this slot beside her other items, the same strictly-higher rule)
              const aiSc = aiEngS3 ? aiSlotScore(curCand, si, k, pool, features) : antiInstallGearScore;
              const bestPid = findBestUnused(pool, getUsedPoolIds(curCand), s, isAntiInstallGear, aiSc, k);
              if (bestPid < 0) break;
              if (curEq && isAntiInstallGear(curEq) && !(aiSc(pool[bestPid]) > aiSc(curEq))) continue; // Wave 34
              const next = cloneCandidate(curCand);
              next.slots[si].equipIds[k] = bestPid;
              const ok = tryMove(next, `${s.name}格${k + 1}→${pool[bestPid].name}`);
              if (ok) improvedAny = true;
              yield;
              if (ok) break;
            }
          }
          // CL main-gun caliber trade-off on slots 0..1 (15.2cm fit vs 15.5cm neutral vs 20.3cm high-FP/night!)
          if (s.stype === STYPE.CL || s.stype === STYPE.CT) {
            const gunCats = [
              { tag: '轻巡适重炮', pred: (e) => CL_LIGHT_TWIN_IDS.has(e.id), score: (e) => (e.fp || 0) * 10 + (e.acc || 0) * 5 + (e.lv || 0) * 3 + calcEquipFitScoreBonus(s, e) },
              { tag: '15.5cm炮', pred: (e) => e.id === 5 || e.id === 235, score: (e) => (e.fp || 0) * 10 + (e.acc || 0) * 5 + (e.lv || 0) * 3 + calcEquipFitScoreBonus(s, e) },
              { tag: '20.3cm重巡炮', pred: (e) => CL_OVERWEIGHT_203_IDS.has(e.id), score: (e) => (e.fp || 0) * 10 + (e.acc || 0) * 5 + (e.lv || 0) * 3 },
            ];
            for (let k = 0; k < Math.min(2, curCand.slots[si].equipIds.length); k++) {
              for (const gc of gunCats) {
                const curPid = curCand.slots[si].equipIds[k];
                const curEq = curPid != null ? pool[curPid] : null;
                const bestPid = proposeCategoryPid(pool, getUsedPoolIds(curCand), s, gc, curEq, k); // Wave 34: + same-kind upgrade
                if (bestPid < 0) continue;
                const next = cloneCandidate(curCand);
                next.slots[si].equipIds[k] = bestPid;
                const ok = tryMove(next, `${s.name}主炮${k + 1}→${pool[bestPid].name}`);
                if (ok) improvedAny = true;
                yield;
                if (ok) break;
              }
            }
          }
          const startK = s.stype === STYPE.AV ? 0 : Math.min(2, curCand.slots[si].equipIds.length - 1);
          // Wave 42 (geminireview §30.1): ships that take more than one seaplane kind (BBV / CAV / AV) get ONE seaplane category
          // per slot instead of 水侦 / 水爆 / 水战: the best seaplane of any kind by its value in that very slot (EA.seaplaneValue:
          // planes, air power, contact, LoS, forced ASW ...), proposed when it beats the slot's current one by that value -- a
          // recon <-> bomber change is proposed as such, and the move quota is not spent on extra seaplane proposals (review: the
          // first version added the category on top of the three and starved the later operators, e.g. 7-4 night aux).
          const seaCross = s.stype === STYPE.BBV || s.stype === STYPE.CAV || s.stype === STYPE.AV;
          // §92 B: + a seaplane fighter category after the seaplane one (its slot air power) where the route meets enemy air, in a
          // fleet with a hull able to carry a day fighter (fahOf) or with constraints.stage3SeaplaneFighter: true (opt-in: by default
          // seaplane fighters come from the final polish only -- the live port holds one)
          const spfCat = seaCross && (constraints.stage3SeaplaneFighter === true || curCand.slots.some((x) => fahOf(x.ship)))
            && seaCtxOfCand(curCand, mapDef, hqLevel, pool, gaugePhase, gaugeLeft, features).air;
          for (let k = Math.max(0, startK); k < curCand.slots[si].equipIds.length; k++) {
            const triedK = new Set();
            const slotCats0 = seaCross
              ? [{ tag: '水上机', pred: (e) => EA.SEAPLANE_TYPES.has(e.type2) && !isNightRecon(e), score: (e) => EA.seaplaneValue(s, k, e, seaCtxOfCand(curCand, mapDef, hqLevel, pool, gaugePhase, gaugeLeft, features)) }, ...cats.filter((c) => !['水侦', '水爆', '水战'].includes(c.tag)),
                ...(spfCat && ((s.slotPlanes || [])[k] || 0) > 0 ? [{ tag: '水战', pred: (e) => e.type2 === ETYPE.SEAPLANE_FIGHTER, score: (e) => calcSlotAirPower(e, (s.slotPlanes || [])[k] || 0, false) + (e.lv || 0) * 0.01 }] : [])]
              : cats;
            // §92 C (engine picker): + '对陆组合格' right after '对陆装备' -- the anti-installation item of the highest engine value in
            // this slot beside her other items (a slot holding one: only a strictly higher value); the two never propose one item twice
            const aiCatK = aiEngS3 && features.hasInstallation;
            const slotCats = aiCatK ? slotCats0.flatMap((c) => (c.tag === '对陆装备' ? [c, { tag: AI_COMBO_SLOT_TAG, pred: isAntiInstallGear, score: aiSlotScore(curCand, si, k, pool, features) }] : [c])) : slotCats0;
            for (const cat of slotCats) {
              if (cat.tag === '见张员' && lookoutHeld()) continue; // (§94: one lookout per ship)
              const curPid = curCand.slots[si].equipIds[k];
              const curEq = curPid != null ? pool[curPid] : null;
              const bestPid = proposeCategoryPid(pool, getUsedPoolIds(curCand), s, cat, curEq, k); // Wave 34: + same-kind upgrade
              if (bestPid < 0) continue;
              if (seaCross || (aiCatK && (cat.tag === '对陆装备' || cat.tag === AI_COMBO_SLOT_TAG))) { if (triedK.has(bestPid)) continue; triedK.add(bestPid); }
              const next = cloneCandidate(curCand);
              next.slots[si].equipIds[k] = bestPid;
              // Wave 42 (§30.1 suggestion 2): a seaplane freed by the move moves on to the slot where it is worth most (exact
              // re-solve of the seaplane class, EA.reassignCandidateByKind), e.g. 伊勢 OS2U -> 瑞雲 hands the OS2U to 摩耶's recon slot
              let casc = 0;
              if (curEq && EA.stage3MergeClass(curEq) === 'sea') casc = EA.reassignCandidateByKind(next, pool, getUsedPoolIds(next), { kinds: new Set(['sea']), ctx: seaCtxOfCand(next, mapDef, hqLevel, pool, gaugePhase, gaugeLeft, features), reserved: [bestPid] });
              const ok = tryMove(next, `${s.name}格${k + 1}→${pool[bestPid].name}${casc > 0 ? '(+水上机顺延)' : ''}`);
              if (ok) improvedAny = true;
              yield;
              if (ok) break;
            }
          }
          // §92 C (engine picker): her anti-installation slots re-picked together (2+ of them), and with one more slot (her weakest
          // item that is no gun of the night attack, seaplane in a plane slot, routing / transport gear or damage control) --
          // whole-ship kit moves (MC-judged like the CLT / sub modes)
          if (aiEngS3 && features.hasInstallation && !isBB(s)) {
            for (const kind of ['re', 'plus']) {
              const v = aiShipVariants(curCand, si, pool, { targets: features.aiTargets, exJoint: features.exJoint, kinds: [kind], minRe: 2, checksRadars: !!features.checksRadars, noLC: !!features.checksDaihatsu })[0];
              if (!v) continue;
              if (tryKitMove(v.cand, `${s.name}对陆组合${kind === 'plus' ? '+1' : ''}`)) improvedAny = true;
              yield;
            }
          }
          // §92 A2 (geminireview3 §92-4, constraints.stage3TouchGear; dormant without an active touch -- activeTouchOf): a
          // shooter of the plan's touch gets the free radar / AP shell of the largest gain of the engine's static touch value per
          // slot (a Kongou-class shooter also a main gun in slots 1-2: the 35.6cm factor), after the generic categories (the
          // generic 电探 one stays: SG後期 on Colorado, 32号改 by accuracy, both proposed)
          // (§95-1, touchRefitTake: also a teammate's radar with her slot's back-fill -- a take proposal, re-validated here)
          if (stage3TouchGearOn && isBB(s)) {
            const t = activeTouchOf(curCand, pool, features);
            const exOptsT = features.exJoint ? { exCtx: exCtxOfCand(curCand, features, mapDef, hqLevel, gaugePhase, gaugeLeft) } : null; // (§101-3: + teammates' ex slots)
            for (const p of (t ? touchGearProposals(curCand, si, pool, t, { take: touchRefitTakeOn, exOpts: exOptsT }) : [])) {
              const next = applyTouchGearProposal(curCand, si, pool, p);
              if (!next) continue;
              const ok = tryMove(next, `${s.name}格${p.k + 1}→${pool[p.pid].name}(特攻装备${p.take ? `,取自${curCand.slots[p.take.j].ship.name}${p.take.l === 'ex' ? '增设' : `格${p.take.l + 1}`}` : ''})`);
              if (ok) improvedAny = true;
              yield;
              if (ok) break;
            }
          }
        } else if (s.stype === STYPE.CLT) {
          // Semantic CLT modes: TORP (甲标 + Torps) vs DA (甲标 + 2x fit non-20.3cm Medium Guns, 3-slot CLT only)
          const cltCount = curCand.slots[si].equipIds.length;
          const cltModes = cltCount >= 3 ? ['TORP', 'DA'] : ['TORP'];
          for (const cMode of cltModes) {
            const next = cloneCandidate(curCand);
            const slC = next.slots[si];
            const usedC = getUsedPoolIds(next);
            for (const pid of slC.equipIds) { if (pid != null) usedC.delete(pid); }
            const arrC = new Array(cltCount).fill(null);
            const ms = findBestUnused(pool, usedC, s, (e) => e.type2 === ETYPE.MIDGET_SUB, (e) => e.torp || 0, undefined, arrC);
            if (ms >= 0) { arrC[0] = ms; usedC.add(ms); }
            let ok = true;
            for (let k = 1; k < cltCount; k++) {
              const pp = cMode === 'TORP'
                ? findBestUnused(pool, usedC, s, (e) => e.type2 === ETYPE.TORPEDO, (e) => (e.torp || 0) * 10 + (e.lv || 0) * 3, undefined, arrC)
                : findBestUnused(pool, usedC, s, (e) => e.type2 === ETYPE.MEDIUM_GUN && !CL_OVERWEIGHT_203_IDS.has(e.id), (e) => (e.fp || 0) * 10 + (e.acc || 0) * 3 + calcEquipFitScoreBonus(s, e), undefined, arrC);
              if (pp < 0) { if (hasSlotRestrictions(s) && k > 1) break; ok = false; break; } // (Wave 51: a restricted slot stays empty)
              arrC[k] = pp; usedC.add(pp);
            }
            if (!ok) continue;
            if (arrC.every((v, idx) => v === curCand.slots[si].equipIds[idx])) continue;
            slC.equipIds = arrC;
            if (tryKitMove(next, `${s.name}切${cMode === 'TORP' ? '开幕雷鱼雷' : '适重炮夜战连击'}`)) improvedAny = true;
            yield;
          }
        } else if (s.stype === STYPE.SS || s.stype === STYPE.SSV) {
          // Wave 46 (geminireview §32): whole-ship sub loadouts (EA.subLoadout modes: auto / torpedoes only / midget first / CI by
          // two late torpedoes / amp tank first on installation maps), MC-judged like the CLT modes; SSV plane slots keep the
          // seaplane value of this candidate
          const nS = curCand.slots[si].equipIds.length;
          const seaCtxS = s.stype === STYPE.SSV ? seaCtxOfCand(curCand, mapDef, hqLevel, pool, gaugePhase, gaugeLeft, features) : null;
          const MODE_ZH = { auto: '潜艇标准', torp: '全鱼雷', midget: '甲标开幕', ci2: '双后期雷CI', install: '内火艇' };
          const seenS = new Set([curCand.slots[si].equipIds.join(',')]); // (modes that build the same loadout are tried once)
          for (const mode of EA.SUB_MODES) {
            if (mode === 'install' && !features.hasInstallation) continue;
            const next = cloneCandidate(curCand);
            const usedS = getUsedPoolIds(next);
            for (const pid of next.slots[si].equipIds) if (pid != null) usedS.delete(pid);
            // review 1: 'midget' with no free midget takes one from another fleet ship that does not need it for its own opening
            // torpedo (not a sub below Lv 10); that slot gets the best free torpedo it can carry (else stays empty) -- the AV / CLT vs
            // sub midget choice is MC-judged here
            let donorDesc = '';
            if (mode === 'midget' && findBestUnused(pool, usedS, s, EA.isMidgetSub, (e) => e.torp || 0) < 0) {
              let donor = null;
              next.slots.forEach((sl, sj) => {
                if (donor || sj === si || (EA.SUB_STYPES.has(sl.ship.stype) && (sl.ship.lv || 0) < 10)) return;
                sl.equipIds.forEach((pid, k) => { if (!donor && pid != null && EA.isMidgetSub(pool[pid]) && canEquipMaster(s, pool[pid])) donor = { sj, k, pid }; });
              });
              if (!donor) continue;
              usedS.delete(donor.pid);
              const dShip = next.slots[donor.sj].ship;
              const rep = findBestUnused(pool, new Set([...usedS, donor.pid]), dShip, (e) => e.type2 === ETYPE.TORPEDO, (e) => (e.torp || 0) * 10 + (e.lv || 0) * 3, donor.k);
              next.slots[donor.sj].equipIds[donor.k] = rep >= 0 ? rep : null;
              if (rep >= 0) usedS.add(rep);
              donorDesc = `(取自${dShip.name})`;
            }
            const arrS = EA.subLoadout(s, nS, (pred, sc) => {
              const r = findBestUnused(pool, usedS, s, pred, sc);
              if (r < 0) return null;
              usedS.add(r);
              return r;
            }, { mode, bossInstall: !!features.bossHasInstallation, bossInstallMain: !!features.bossInstallMain, seaScore: seaCtxS ? (k, e) => EA.seaplaneValue(s, k, e, seaCtxS) : null,
              ...(aiEngS3 && features.hasInstallation ? { ampScore: (e) => AI.aiValue(s, [e], null, features.aiTargets) } : {}) }); // (§92 C: the amphibious tank by the engine value)
            if (seenS.has(arrS.join(','))) continue;
            seenS.add(arrS.join(','));
            next.slots[si].equipIds = arrS;
            if (tryKitMove(next, `${s.name}切${MODE_ZH[mode]}${donorDesc}`)) improvedAny = true;
            yield;
          }
        } else if (s.stype === STYPE.DD || s.stype === STYPE.DE) {
          const ddKeepDA = constraints.ddFillKeepDA !== false; // (§101-1)
          const modes = ['DA', 'TCI', 'MTR', ...(ddKeepDA && (s.slotCount || 0) >= 4 ? ['MMTR'] : []), 'TLR', 'TTL', 'TCI_LOOKOUT', 'AACI'];
          if (features.hasEnemySubs) modes.push('ASW', 'ASW_HYBRID', 'DA_SONAR');
          if (features.hasInstallation) modes.push('ANTI_INSTALL', 'ANTI_INSTALL_2');
          // §92 C (engine picker only): 2 / 1 / 0 main guns + the engine's best anti-installation items in the other slots; a mode
          // building a loadout tried before in this turn is skipped
          const aiDD = features.hasInstallation && aiEngS3;
          if (aiDD) modes.push('AI_COMBO_1', 'AI_COMBO_2', 'AI_COMBO_3');
          const seenDD = aiDD ? new Set([curCand.slots[si].equipIds.join(',')]) : null;
          for (const mode of modes) {
            const next = cloneCandidate(curCand);
            if (!applyDDMode(next, si, pool, mode, features.exJoint, aiDD ? features.aiTargets : null, constraints.ddExRadarKit !== false, constraints.ddModeDAFit !== false, ddKeepDA)) continue;
            if (seenDD) {
              const sigDD = next.slots[si].equipIds.join(',');
              if (mode.startsWith('AI_COMBO') && seenDD.has(sigDD)) continue;
              seenDD.add(sigDD);
            }
            // Wave 56: 2 guns + sonar is only worth a trial when it gives opening ASW (engine canOASW on the new loadout)
            if (mode === 'DA_SONAR') {
              const nsl = next.slots[si];
              const probe = cloneShipForSortie({ ...s, equips: nsl.equipIds.map((p) => (p != null ? pool[p] : null)), exEquip: candExItem(nsl, pool, features.exJoint) }, false);
              if (!canOASW(probe)) continue;
            }
            if (tryKitMove(next, `${s.name}切${mode === 'DA_SONAR' ? '双炮单声呐' : mode}`)) improvedAny = true;
            yield;
          }
        } else if (EA.AUX_FALLBACK_STYPES.has(s.stype)) {
          // Wave 65 (geminireview §43): whole-ship aux modes (bulges / guns + seaplane recon / guns / AA; hard-requirement items
          // kept, never a range raise: auxModeCandidate), MC-judged like the SS / DD modes; each mode is built from the live
          // candidate when its turn comes, modes that build the same loadout are tried once
          // Wave 65b: + the range-raising variants (EA.AUX_RANGE_MODES, only when they really lift the range), after the range-safe
          // modes: 'fill' when the ship has an empty slot (the default leaves a slot empty rather than raise the range), gunsR / bestR
          // last (auxStage3Modes)
          const seenA = new Set([curCand.slots[si].equipIds.join(',')]);
          const rangeOn = constraints.stage3AuxRangeModes !== false; // (Wave 65b switch, default on; false = Wave 65 behaviour)
          const auxModes = auxStage3Modes(curCand.slots[si].equipIds.some((p) => p == null), rangeOn);
          for (const mode of auxModes) {
            const next = auxModeCandidate(curCand, si, pool, mode, { features, mapDef, hqLevel, tpOn: !!tpCtx });
            if (!next) continue;
            const sig = next.slots[si].equipIds.join(',');
            if (seenA.has(sig)) continue;
            seenA.add(sig);
            if (trace && Array.isArray(trace.auxModes) && trace.auxModes.length < 400) trace.auxModes.push(`${s.name}:${mode}:${next.slots[si].equipIds.map((p) => (p != null ? pool[p].name : '-')).join('/')}`); // (Wave 65 tests: _trace.auxModes = [])
            moveTag = `${eliteRun}|${passNo}|${si}|aux:${mode}`; // (Wave 65b tests: _trace.evaluated)
            const okA = tryMove(next, `${s.name}切${AUX_MODE_ZH[mode]}`);
            moveTag = null;
            if (okA) improvedAny = true;
            yield;
          }
        }

        // Wave 65b: route-radar placement search (maps whose route counts radar ships): this ship's radar moves to the ship giving
        // up the least (and to an auxiliary ship with a range-neutral radar), the radar-ship count kept (routeRadarVariants);
        // late in the ship's turn, rebuilt from the live candidate for each try
        if (features.checksRadars && constraints.stage3RouteRadarMoves !== false) {
          const triedR = new Set();
          for (let n = 0; n < RADAR_MOVES_PER_TURN; n++) {
            if (!curCand.slots[si].equipIds.some((p) => p != null && isRadar(pool[p]))) break; // (a main-slot radar to move)
            const v = routeRadarVariants(curCand, pool, { donor: si, antiSub: !!(features.isPureASWMap || features.bossHasSubs), keepDA: features.ddFillKeepDA !== false }).find((x) => !triedR.has(x.desc));
            if (!v) break;
            triedR.add(v.desc);
            if (trace && Array.isArray(trace.radarMoves) && trace.radarMoves.length < 400) trace.radarMoves.push(v.desc); // (Wave 65b tests: proposed)
            moveTag = `${eliteRun}|${passNo}|${si}|radar`;
            const ok = tryMove(v.cand, v.desc);
            moveTag = null;
            if (ok) improvedAny = true;
            yield;
            if (ok) break;
          }
        }

        // Optional Damcon placement on a high-taiha ship ONLY when --allow-damcon is explicitly set (Wave 62 audit62 S1: the flagship
        // too -- a Taiha flagship carrying damecon may advance like an escort; the MC judges the move as before)
        if (allowDamcon && (curEval.fleetSummary.ships[si]?.taihaRate || 0) >= 15) {
          const slNow = curCand.slots[si];
          const used = getUsedPoolIds(curCand);
          const alreadyDC = slNow.equipIds.some((pid) => pid != null && isDamcon(pool[pid]))
            || (features.exJoint && slNow.exEquipPoolId != null && isDamcon(pool[slNow.exEquipPoolId])); // Wave 35: an ex-slot damecon counts
          if (!alreadyDC) {
            const dcPid = findBestUnused(pool, used, s, isDamcon, (e) => (e.id === DAMCON_IDS.GODDESS ? 200 : 100));
            if (dcPid >= 0 && slNow.equipIds.length >= 1) {
              const next = cloneCandidate(curCand);
              next.slots[si].equipIds[EA.sideSlotIdx(s, next.slots[si].equipIds.length)] = dcPid; // (Wave 42 review: side slot)
              if (tryMove(next, `${s.name}携${pool[dcPid].name}`)) improvedAny = true;
              yield;
            }
          }
        }
        // Wave 35: ex-slot moves of this ship (joint mode, opened ex slot), MC-judged like every equip move
        if (features.exJoint && EA.exSlotOpened(s) && !(s.exEquip && s.exEquip.id && !pool.some((e) => e.id === s.exEquip.id))) {
          yield* exSlotMovesForShip(si);
        }
      }
      // Wave 35: ex-slot moves of ship si = EX_MOVE proposals (exSlotMoveList: replace / main -> ex + refill / ex <-> main),
      // computed from the live candidate when the ship's turn comes; each is re-validated against curCand right before it is
      // tried (slot si unchanged, its new items still free: round-robin safe), counted against the equip quota; after an
      // accepted move the rest of that phase is skipped (the ship changed).
      function* exSlotMovesForShip(si) {
        const dcOk = allowDamcon && (curEval.fleetSummary.ships[si]?.taihaRate || 0) >= 15; // (flagship included since Wave 62)
        // (§92 A2, stage3TouchGear: a shooter of the active touch also gets the free ex item of the largest touch gain -- kind 'touch')
        const tEx = stage3TouchGearOn && isBB(curCand.slots[si].ship) ? activeTouchOf(curCand, pool, features) : null;
        const exCtxT = exCtxOfCand(curCand, features, mapDef, hqLevel, gaugePhase, gaugeLeft);
        if (tEx && tEx.participants.includes(si)) {
          const tBase = touchGearValue(tEx.ships, tEx.kind), tMemo = new Map();
          exCtxT.touchGain = (e) => { let g = tMemo.get(e.id); if (g === undefined) { g = touchGearGain(tEx.ships, si, 'ex', e, tEx.kind, tBase); tMemo.set(e.id, g); } return g; };
        }
        const props = exSlotMoveList(curCand, si, pool, exCtxT, dcOk,
          constraints.stage3ExRefillPlus !== false ? features : null); // (§92-8 (3): the appended refill kinds)
        const doneKinds = new Set();
        for (const p of props) {
          if (doneKinds.has(p.kind)) continue;
          const next = applyExSlotMove(curCand, si, pool, p);
          if (!next) continue;
          const ok = tryMove(next, p.desc);
          if (ok) { improvedAny = true; doneKinds.add(p.kind); }
          yield;
        }
        // §92-7 / §92-8 (2): this ship's ex item handed to / taken from another ship's ex or main slot (xferProposals' ex legs), for
        // the items whose engine value depends on the hull (exTransferList: 412 -- none on a fleet without one), built from the
        // live plan, re-validated before the try (applyXfer); stops after an accepted one. constraints.stage3ExTransfer: false = none.
        if (constraints.stage3ExTransfer !== false) {
          for (const p of exTransferList(curCand, si, pool, exCtxOfCand(curCand, features, mapDef, hqLevel, gaugePhase, gaugeLeft))) {
            const next = applyXfer(curCand, pool, p);
            if (!next) continue;
            const ok = tryMove(next, `跨舰补强:${p.desc}`);
            if (ok) improvedAny = true;
            yield;
            if (ok) break;
          }
        }
      }
      runRoundRobin(curCand.slots.map((_, si) => equipMovesForShip(si)), budgetLeft);
      endOp();

      // Op 3: Per-node formation fine-tuning on top 2 highest-retreat non-boss nodes (+ boss node if mixed subs)
      // Ship special attacks FIRST (review P2: placed last, the form quota was always spent by the hotspot / sub-boss loops):
      // order allows a touch but the boss formation does not -> try the touch formation at the boss; the order allows none
      // (e.g. after a ship swap / flagship move) -> try the best touch reorder. Each distinct move is tried once per elite.
      // §92-1 (touchPlanV2): the proposals of touchPlanMoves (en-route hotspot plans, moving the touch between a hotspot and the
      // boss; maps without a boss too), at most 2 tries per pass; touchPlanV2 false = the single move before §92 (boss maps).
      if (!features.isPureASWMap && (features.bossNode || touchV2)) {
        const props = touchPlanMoves(curCand, { pool, features, mapDef, ENEMIES, curEval, flagshipTypes, flagPred, lockOrder, tv2: touchV2, kongouByShip: kongouByShipOn });
        let nTouch = 0;
        for (const { next, desc } of props) {
          if (nTouch >= 2) break;
          const sig = candidateSignature(next, pool, runRc) + JSON.stringify(next.nodeFormations);
          if (touchTriedSigs.has(sig)) continue;
          touchTriedSigs.add(sig);
          nTouch++;
          if (tryMove(next, desc)) { improvedAny = true; break; } // (the current candidate changed: the rest were built from the old one)
        }
      }
      beginOp('form', restBudget);
      const hotspots = (skipSmallForm && curCand.slots.length <= 3) ? [] : (curEval.retreatByNode || []).slice(0, 2).filter((x) => x.rate >= 1.5);
      // 轮型 needs >= 5 ships (zh.kcwiki 阵形选择); audit 2026-11-30: 4-1 D 轮型 +2.4pp S was never proposed
      const ringOk = curCand.slots.length >= 5;
      const allowedForms = [1, 2, 4, ...(ringOk ? [3] : []), ...(allowVanguard ? [6] : [])];
      // Round-robin across hotspots, most promising formation first (audit 2026-11-30: with ~6 form moves, a node-major loop
      // spent the quota on the 1st hotspot and never reached e.g. 4-1 D 轮型 +2.4pp S): 轮型 first vs enemy carriers.
      const nodeHasCarrier = (nd) => (nd.comps || []).some((c) => c.ships.some((id) => ENEMIES[id] && [STYPE.CV, STYPE.CVL, STYPE.CVB].includes(ENEMIES[id].stype)));
      const formQueues = [];
      // Wave 43: mixed sub + surface nodes the elite visits: 単横 / 警戒 (when allowed) first, then back to the default / 梯形
      // (the engine no longer switches to 単横 per drawn comp there); hotspot mixed nodes keep their usual list after these
      const mixedQ = (features.mixedSubNodes && !(skipSmallForm && curCand.slots.length <= 3)) ? features.mixedSubNodes : {};
      const mixedPref = [5, ...(allowVanguard ? [6] : [])];
      for (const n of Object.keys(mixedQ)) {
        const nodeDef = mapDef.nodes[n];
        if (!nodeDef || nodeDef.type === 'boss') continue;
        const ns = curEval.nodeStats && curEval.nodeStats[n];
        if (!ns || !(ns.reach >= 1)) continue;
        const hot = hotspots.some((hs) => hs.node === n);
        if (hot) continue; // handled below (mixedPref + the hotspot list)
        const forms = [...mixedPref, curCand.defaultFormation, 4].filter((f, i, a) => a.indexOf(f) === i && (f !== 3 || ringOk));
        formQueues.push({ node: n, forms });
      }
      // §104: an aerial battle followed by a night battle: the formation weighs the night accuracy (単縦 1.0, 輪形 0.7) against the fleet AA of
      // the two air rounds -- searched wherever the elite fights there, a retreat hotspot or not
      if (features.nightAir && !(skipSmallForm && curCand.slots.length <= 3)) {
        for (const n of features.nightAir) {
          const ns = curEval.nodeStats && curEval.nodeStats[n];
          if (ns && ns.reach >= 1) formQueues.push({ node: n, forms: [1, 3, 2, 4, 6].filter((f) => allowedForms.includes(f)) });
        }
      }
      for (const hs of hotspots) {
        const nodeDef = mapDef.nodes[hs.node];
        if (!nodeDef || nodeDef.type === 'boss' || (features.nightAir && features.nightAir.includes(hs.node))) continue;
        // Wave 49 (review 6): air-raid / aerial-battle nodes are fought in 輪形 (best fleet AA, no other phase): no other formation
        if (ringOk && (nodeDef.type === 'air_raid' || nodeDef.type === 'aerial_battle') && (curCand.nodeFormations[hs.node] || curCand.defaultFormation) === 3) continue;
        const pureSubNode = (nodeDef.comps || []).every((c) => c.ships.every((id) => ENEMIES[id] && (ENEMIES[id].stype === STYPE.SS || ENEMIES[id].stype === STYPE.SSV)));
        if (pureSubNode) continue;
        // 单纵 first (the usual alternative when the default is 单横 / 梯形, e.g. 7-1 G), then the node-type preference
        const pref = nodeHasCarrier(nodeDef) ? [1, 3, 4, 2, 6] : [1, 4, 2, 3, 6];
        const lead = mixedQ[hs.node] != null ? mixedPref : [];
        formQueues.push({ node: hs.node, forms: [...lead, ...pref.filter((f) => allowedForms.includes(f) && !lead.includes(f))] });
      }
      while (budgetLeft() && formQueues.some((q) => q.forms.length)) {
        for (const q of formQueues) {
          if (!budgetLeft()) break;
          const fm = q.forms.shift();
          if (fm == null) continue;
          if (fm === (curCand.nodeFormations[q.node] || curCand.defaultFormation)) continue;
          if (trace && trace.formMoves !== undefined && trace.formMoves.length < 400) trace.formMoves.push(`${q.node}:${fm}`); // Wave 43 (tests: _trace.formMoves = [])
          const next = cloneCandidate(curCand);
          next.nodeFormations[q.node] = fm;
          if (tryMove(next, `${q.node}点切${FORMATIONS[fm].name}`)) improvedAny = true;
        }
      }
      if (features.bossHasSubs && !features.isPureASWMap && features.bossNode && !(skipSmallForm && curCand.slots.length <= 3)) {
        const curBossForm = curCand.nodeFormations[features.bossNode] || curCand.defaultFormation;
        for (const fm of [5, 4, 2, 1]) {
          if (fm === curBossForm) continue;
          const next = cloneCandidate(curCand);
          next.nodeFormations[features.bossNode] = fm;
          if (tryMove(next, `Boss(${features.bossNode})切${FORMATIONS[fm].name}`)) improvedAny = true;
        }
      }
      endOp();

      // Op 4: Intra-ship plane slot swaps (zero warehouse conflict!), round-robin across ships.
      // Never swap a non-aircraft item (e.g. radar) into a larger plane slot while pushing an aircraft into a smaller slot!
      // Wave 68 (geminireview2 §45): the rules (slotSwapBlock) hold on every hull now, not only on carriers (live 4-3: a noisy
      // screen accepted 伊勢改 41cm gun into the 14-plane slot, 瑞雲 into an 11-plane one, air power 32 -> 31).
      beginOp('slotswap', restBudget);
      const ssTrace = trace && trace.slotSwap && typeof trace.slotSwap === 'object' ? trace.slotSwap : null; // (tests)
      const ssLegacy = constraints.stage3SlotSwapAllHulls === false;
      function* slotSwapMovesForShip(si) {
        const len = curCand.slots[si].equipIds.length;
        if (len < 2) return;
        for (let a = 0; a < len; a++) {
          for (let b = a + 1; b < len; b++) {
            const slNow = curCand.slots[si];
            const eqA = slNow.equipIds[a] != null ? pool[slNow.equipIds[a]] : null;
            const eqB = slNow.equipIds[b] != null ? pool[slNow.equipIds[b]] : null;
            const why = slotSwapBlock(slNow.ship, eqA, eqB, a, b, ssLegacy, constraints.stage3SlotSwapLeader === true);
            const ssRow = ssTrace ? { ship: slNow.ship.name, stype: slNow.ship.stype, a, b, why, idA: eqA ? eqA.id : null, idB: eqB ? eqB.id : null, typeA: eqA ? eqA.type2 : null, typeB: eqB ? eqB.type2 : null, planes: (slNow.ship.slotPlanes || []).slice() } : null;
            if (why) {
              if (ssRow) (ssTrace.skipped || (ssTrace.skipped = [])).push(ssRow);
              continue;
            }
            if (ssRow) (ssTrace.offered || (ssTrace.offered = [])).push(ssRow); // (moves actually tried)
            const next = cloneCandidate(curCand);
            const tmp = next.slots[si].equipIds[a];
            next.slots[si].equipIds[a] = next.slots[si].equipIds[b];
            next.slots[si].equipIds[b] = tmp;
            if (tryMove(next, `${slNow.ship.name}格${a + 1}↔格${b + 1}`)) improvedAny = true;
            yield;
          }
        }
      }
      // Wave 80 (geminireview2 §63-§66): the whole-fleet carrier plane re-solves of the current plan, one move each, first
      // (re-built from the live plan before every move: an accepted move changes the plan the others were built from)
      function* cvAirMoves() {
        if (constraints.stage3CvAir !== true) return;
        for (let i = 0; i < 5; i++) {
          const v = cvAirFor(curCand)[i];
          if (!v) return;
          if (tryMove(v.cand, v.desc)) improvedAny = true;
          yield;
        }
      }
      // §92 B: the fleet air re-solves of the non-carriers' spare rows (fleetAirVariants, the final polish's group), one move each,
      // in a fleet with a hull able to carry a fighter outside the carriers (fahOf; none on the benchmark ports) or with
      // constraints.stage3FleetAir: true (opt-in: any non-carrier row, seaplane fighters too); in the list only then, so every
      // other fleet's round robin is as it was
      function* fleetAirMoves3() {
        for (let i = 0; i < 5; i++) {
          const v = fleetAirVariants(curCand, pool, { mapDef, hqLevel, gaugePhase, gaugeLeft, features, memo: faMemo, fewSlots: constraints.unionCvFewSlots !== false })[i];
          if (!v) return;
          if (tryMove(v.cand, v.desc)) improvedAny = true;
          yield;
        }
      }
      const fa3On = features.fleetAir !== false && !features.isPureASWMap && (constraints.stage3FleetAir === true || curCand.slots.some((x) => fahOf(x.ship)));
      runRoundRobin([cvAirMoves(), ...(fa3On ? [fleetAirMoves3()] : []), ...curCand.slots.map((_, si) => slotSwapMovesForShip(si))], budgetLeft);
      endOp();

      // Op 9 'xswap' (Wave 26, gated by stage3CrossSwap): cross-ship same-type gear swap. findBestUnused only proposes unused
      // pool items, so "give 摩耶's better gun to 羽黑 and 羽黑's gun to 摩耶" (both in use) was never a single move. Same class =
      // same type2 (radars pooled); speed gear / NOAP / damcon never move, so routing counts (drum / radar ships, speed) are
      // preserved. The priority only orders the screening; acceptance is the usual paired screen + confirmation (or race A/B/C).
      // Deterministic, re-reads curCand before every tryMove (speculative replay stays bit-identical).
      if (opEnabled.xswap) {
        beginOp('xswap', restBudget);
        // Wave 42 (geminireview §30.1): role-compatible classes -- every seaplane kind (recon / bomber / fighter) is one class
        // and sonar + large sonar another (canEquipMaster still decides per ship: a CA never takes a bomber), so "伊勢 OS2U <->
        // 神通 瑞雲" style trades are single moves; cross-kind pairs are ordered by the seaplane value gain (EA.seaplaneValue).
        // (§92-8: the classes / signature / stat score live at module level -- xswapClass / xswapSig / xswapStat -- shared with the
        // polish's cross-ship transfers, xferProposals)
        const swapClass = xswapClass, eqSig = xswapSig, xsStat = xswapStat;
        // role weight: flagship +0.5, ships that are rarely 大破 matter more (curEval is deterministic)
        const roleW = (i) => (i === 0 ? 0.5 : 0) + 1 - ((curEval.fleetSummary.ships[i] && curEval.fleetSummary.ships[i].taihaRate) || 0) / 100;
        const xswapPriority = (i, j, k, l, ea, eb) => {
          const A = curCand.slots[i].ship, Bs = curCand.slots[j].ship;
          if (ea.type2 !== eb.type2 && EA.SEAPLANE_TYPES.has(ea.type2)) {
            const seaCtxC = seaCtxOfCand(curCand, mapDef, hqLevel, pool, gaugePhase, gaugeLeft, features);
            return EA.seaplaneValue(A, k, eb, seaCtxC) + EA.seaplaneValue(Bs, l, ea, seaCtxC) - EA.seaplaneValue(A, k, ea, seaCtxC) - EA.seaplaneValue(Bs, l, eb, seaCtxC);
          }
          const dFit = calcEquipFitScoreBonus(A, eb) + calcEquipFitScoreBonus(Bs, ea) - calcEquipFitScoreBonus(A, ea) - calcEquipFitScoreBonus(Bs, eb);
          const dStat = (xsStat(eb) - xsStat(ea)) * (roleW(i) - roleW(j));
          const dAir = isAircraftEq(ea) ? (((A.slotPlanes || [])[k] || 0) - ((Bs.slotPlanes || [])[l] || 0)) * (xsStat(eb) - xsStat(ea)) / 10 : 0;
          return dFit + dStat + dAir;
        };
        function* xswapMoves() {
          const props = [];
          const seen = new Set();
          const n = curCand.slots.length;
          for (let i = 0; i < n; i++) {
            for (let j = i + 1; j < n; j++) {
              const A = curCand.slots[i], B = curCand.slots[j];
              for (let k = 0; k < A.equipIds.length; k++) {
                for (let l = 0; l < B.equipIds.length; l++) {
                  const pa = A.equipIds[k], pb = B.equipIds[l];
                  if (pa == null || pb == null) continue;
                  const ea = pool[pa], eb = pool[pb];
                  const ca = swapClass(ea);
                  if (!ca || ca !== swapClass(eb) || eqSig(ea) === eqSig(eb)) continue;
                  if (!canEquipInSlot(A.ship, eb, k) || !canEquipInSlot(B.ship, ea, l)) continue; // (Wave 51: + per-slot table)
                  if (isAircraftEq(ea) && (((A.ship.slotPlanes || [])[k] || 0) === 0 || ((B.ship.slotPlanes || [])[l] || 0) === 0)) continue;
                  // identical items in other slots = same move, except aircraft (the slot's plane count matters)
                  const key = `${A.ship.rosterId}:${eqSig(ea)}|${B.ship.rosterId}:${eqSig(eb)}${isAircraftEq(ea) ? `@${k},${l}` : ''}`;
                  if (seen.has(key)) continue;
                  seen.add(key);
                  props.push({ i, j, k, l, pa, pb, prio: xswapPriority(i, j, k, l, ea, eb) });
                }
              }
            }
          }
          props.sort((x, y) => y.prio - x.prio || x.i - y.i || x.j - y.j || x.k - y.k || x.l - y.l);
          for (const p of props.slice(0, XSWAP_MAX)) {
            const A = curCand.slots[p.i], B = curCand.slots[p.j];
            if (A.equipIds[p.k] !== p.pa || B.equipIds[p.l] !== p.pb) continue; // re-validate against the live candidate
            const next = cloneCandidate(curCand);
            next.slots[p.i].equipIds[p.k] = p.pb;
            next.slots[p.j].equipIds[p.l] = p.pa;
            if (tryMove(next, `互换:${A.ship.name}格${p.k + 1}⇄${B.ship.name}格${p.l + 1}(${pool[p.pa].name}↔${pool[p.pb].name})`)) improvedAny = true;
            yield;
          }
        }
        runRoundRobin([xswapMoves()], budgetLeft);
        endOp();
      }

      // Op 5: Fleet-level unique Night Auxiliaries (max 1 Night Recon / Star Shell / Searchlight / Skilled Lookout per fleet)
      // + night-carrier conversion (NOAP in the smallest slot + night planes) for each carrier, paired-tested like any move
      beginOp('nightAux', restBudget);
      if (!features.isPureASWMap) {
        const nightAuxSpecs = [
          { tag: '夜侦', pred: isNightRecon, shipPred: (s) => [STYPE.CL, STYPE.CA, STYPE.CAV, STYPE.BB, STYPE.FBB, STYPE.BBV, STYPE.AV].includes(s.stype), avoidFlagship: false },
          { tag: '照明弹', pred: (e) => e.type2 === ETYPE.STAR_SHELL, shipPred: (s) => [STYPE.DD, STYPE.CL, STYPE.CA].includes(s.stype), avoidFlagship: false },
          { tag: '探照灯', pred: (e) => e.type2 === ETYPE.SEARCHLIGHT || e.type2 === ETYPE.LARGE_SEARCHLIGHT, shipPred: (s) => [STYPE.CL, STYPE.CA, STYPE.BB, STYPE.FBB, STYPE.DD].includes(s.stype), avoidFlagship: true, single: true },
          { tag: '见张员', pred: (e) => e.type2 === ETYPE.LOOKOUT, shipPred: (s) => [STYPE.DD, STYPE.CL, STYPE.CLT].includes(s.stype), avoidFlagship: false, anyHull: true },
        ];
        // §94 (geminireview3 §94-3.1, constraints.stage3NightAuxMulti; on a lookout map only -- lookoutValued): the kinds that
        // work per holder (night recon, star shell: each rolls on its own; lookout: per ship, nightAuxMoves single: false) are
        // tried on a ship that holds none in a main or the ex slot, also when another ship holds one (a lookout in 摩耶改's ex
        // slot ended every lookout try of the fleet); the lookout on every hull that may carry it (anyHull: the type list first,
        // then the others in fleet order; canEquipMaster decides). Per kind and pass: tries until one is rejected (a try the
        // dedup or a gate skips does not count, so the next pass goes on with the next ship), an accepted one goes on to the next.
        const auxMulti = constraints.stage3NightAuxMulti !== false && lookoutValued(curCand);
        for (const aux of nightAuxSpecs) {
          if (!budgetLeft()) break;
          if (auxMulti && !aux.single) {
            const holds = (sl) => sl.equipIds.some((p) => p != null && aux.pred(pool[p])) || (sl.exEquipPoolId != null && aux.pred(pool[sl.exEquipPoolId]));
            const order = curCand.slots.map((_, idx) => idx).filter((idx) => aux.shipPred(curCand.slots[idx].ship));
            if (aux.anyHull) curCand.slots.forEach((_, idx) => { if (!order.includes(idx)) order.push(idx); });
            for (const si of order) {
              if (!budgetLeft()) break;
              const sl = curCand.slots[si];
              if (sl.equipIds.length < 3 || holds(sl)) continue;
              const pid = findBestUnused(pool, getUsedPoolIds(curCand), sl.ship, aux.pred, lookoutScoreFor(sl.ship));
              if (pid < 0) continue;
              const next = cloneCandidate(curCand);
              const len = next.slots[si].equipIds.length;
              const seaHull = sl.ship.stype === STYPE.BBV || sl.ship.stype === STYPE.CAV;
              next.slots[si].equipIds[seaHull && aux.tag === '夜侦' ? EA.seaplaneSlotIdx(sl.ship) : EA.sideSlotIdx(sl.ship, len)] = pid;
              const tried0 = movesTried;
              if (tryMove(next, `全队夜战辅助:${sl.ship.name}带${pool[pid].name}`)) { improvedAny = true; continue; }
              if (movesTried > tried0) break;
            }
            continue;
          }
          const used = getUsedPoolIds(curCand);
          const usedShip = curCand.lbas ? getUsedPoolIds({ slots: curCand.slots }) : used; // Phase L: ships only
          if ([...usedShip].some((id) => aux.pred(pool[id]))) continue;
          const order = curCand.slots.map((_, idx) => idx);
          if (aux.avoidFlagship) order.sort((a, b) => (a === 0 ? 1 : 0) - (b === 0 ? 1 : 0));
          for (const si of order) {
            const sl = curCand.slots[si];
            if (!aux.shipPred(sl.ship) || sl.equipIds.length < 3) continue;
            const pid = findBestUnused(pool, used, sl.ship, aux.pred, (e) => (e.id === TORP_SQD_LOOKOUT_ID ? 300 : 0) + (e.acc || 0) * 10 + (e.los || 0) * 5);
            if (pid < 0) continue;
            const next = cloneCandidate(curCand);
            // (Wave 42 review: on a BBV / CAV a night recon replaces the day seaplane -- the larger of slots 3 / 4 -- and the other
            //  night aux the side slot (AP shell / radar role), as before the seaplane moved to slot 4; other hulls: the last slot)
            const len = next.slots[si].equipIds.length;
            const seaHull = sl.ship.stype === STYPE.BBV || sl.ship.stype === STYPE.CAV;
            const ni = seaHull && aux.tag === '夜侦' ? EA.seaplaneSlotIdx(sl.ship) : EA.sideSlotIdx(sl.ship, len);
            next.slots[si].equipIds[ni] = pid;
            if (tryMove(next, `全队夜战辅助:${sl.ship.name}带${pool[pid].name}`)) {
              improvedAny = true;
              break;
            }
            break; // one attempt per aux kind per pass (best-placed ship), leaving quota for the other kinds
          }
        }
        // §92 A2 (geminireview3 §92-4, stage3TouchGear): a Kongou-class touch -- the flagship's searchlight (rate term B of the
        // engine's kongouRate; the 探照灯 attempt above avoids the flagship) when the static touch value gains: one attempt per
        // pass, the MC decides (the searchlight draws the enemy's night fire: combat.js pickActiveSL)
        if (stage3TouchGearOn && budgetLeft()) {
          const tK = activeTouchOf(curCand, pool, features);
          const pS = tK && tK.kind === 'kongouTouch' ? touchSearchlightProposal(curCand, pool, tK) : null;
          if (pS) {
            const next = cloneCandidate(curCand);
            next.slots[0].equipIds[pS.k] = pS.pid;
            if (tryMove(next, `全队夜战辅助:旗舰${curCand.slots[0].ship.name}带${pool[pS.pid].name}(金刚突击)`)) improvedAny = true;
          }
        }
        // (geminireview3 §103-1: the way back -- the night crew's slot to the best free torpedo / dive bomber or fighter. No other move
        // took the crew off, so a start that flew one kept it: 4-5 翔鶴改二 + 加賀改二, the three final plans of eight seeds with a crew
        // were 1.4 ~ 2.4pp of boss S short of the same plan without hers.)
        if (features.nightCvFirst) {
          for (let si = 0; si < curCand.slots.length; si++) {
            for (const dp of nightCrewOffMoves(curCand, si, pool, { subs: !!features.hasEnemySubs, antiInstall: !!features.bossHasInstallation })) {
              if (!budgetLeft()) break;
              if (tryMove(dp.cand, dp.desc)) { improvedAny = true; break; }
            }
          }
        }
        if (!features.bossHasSubs) {
          for (let si = 0; si < curCand.slots.length; si++) {
            if (!budgetLeft()) break;
            const shipNow = curCand.slots[si].ship;
            if (!isCarrier(shipNow)) continue;
            const next = cloneCandidate(curCand);
            if (!applyNightCarrierConfig(next, si, pool, { first: features.nightCvFirst, antiInstall: !!features.bossHasInstallation })) continue;
            if (tryMove(next, `夜战空母:${shipNow.name}换装夜间作战航空要员/夜战机`)) improvedAny = true;
          }
        }
      }
      endOp();

      // Op 6: speed — 全队高速 (10) on speed-checking maps and 高速+ (15) on Fast+-checking maps
      // (geminireview3 §102: speedUpgradeCand keeps the gear the ships are there for and the radar ships the route counts)
      beginOp('speed', restBudget);
      const speedUp = (target) => speedUpgradeCand(curCand, pool, target, { exJoint: features.exJoint, keepGear: constraints.speedKeepGear !== false, checksRadars: features.checksRadars });
      if (features.checksSpeed && (curEval.fleetSummary.minSpeed || 10) < 10 && budgetLeft()) {
        const next = speedUp(10);
        if (next) {
          if (tryMove(next, '全队提速至高速')) improvedAny = true;
        }
      }
      if (features.checksFastPlus && curEval.fleetSummary.minSpeed < 15 && budgetLeft()) {
        const next = speedUp(15);
        if (next) {
          if (tryMove(next, '全队提速至高速+')) improvedAny = true;
        }
      }
      // Wave 62 (audit62 O4): 全队最速 (20) on maps whose routes read c.fastest
      if (features.checksFastest && curEval.fleetSummary.minSpeed < 20 && budgetLeft()) {
        const next = speedUp(20);
        if (next) {
          if (tryMove(next, '全队提速至最速')) improvedAny = true;
        }
      }
      endOp();

      // Op 6b (Phase D, E1 v2): flip one optimisable branch choice (4-5 A/C/I, 5-5 F ...); user-fixed choices never move
      if (opEnabled.route) {
        beginOp('route', restBudget);
        for (const k of optChoiceNodes) {
          const curOpt = effRc(curCand)[k];
          for (const o of mapDef.choices[k].options) {
            if (o === curOpt || !budgetLeft()) continue;
            const next = cloneCandidate(curCand);
            next.routeChoices = { ...(next.routeChoices || {}), [k]: o };
            if (tryMove(next, `分歧${k}改走${o}`)) { improvedAny = true; continue; }
            // Phase D review: the flipped route can meet other nodes (air target / LoS gate), so also try the same hulls
            // re-equipped for the new route (like the ship-swap re-equip; formations and turn order kept)
            if (!budgetLeft()) continue;
            const rcNew = { ...effRc(curCand), [k]: o };
            const re = buildCandidateFromAutoEquip(curCand.slots.map((sl) => sl.ship), mapDef, pool, hqLevel,
              lbx({ routeChoices: rcNew, candRouteChoices: next.routeChoices, gaugePhase, ...glOpt, assumeHqSub, formation: curCand.defaultFormation, ...(features.ddLuckDA ? { ddNoTCI: true } : {}) }, curCand.lbas || null), // (Wave 117: the run's high-luck destroyer choice)
              curCand.label, equipRules, fifthAfterFn);
            re.nodeFormations = { ...(curCand.nodeFormations || {}) };
            re.moves = (curCand.moves || []).slice();
            if (candidateSignature(re, pool, runRc) !== candidateSignature(next, pool, runRc) && tryMove(re, `分歧${k}改走${o}(重配装)`)) improvedAny = true;
          }
        }
        endOp();
      }

      // Op 6c (Phase L, design §5.4): land-based air squadrons — lbasSwap / lbasRetarget / lbasRecon (LP.proposeMoves: static
      // ranking, deterministic); acceptance = the usual paired screen + confirmation. Only in LBAS runs (opEnabled.lbas).
      if (opEnabled.lbas && curCand.lbas) {
        beginOp('lbas', restBudget);
        const props = LP.proposeMoves(lbasCtx, curCand.lbas, getUsedPoolIds({ slots: curCand.slots }), curEval, 8);
        for (const mv of props) {
          if (!budgetLeft()) break;
          const next = cloneCandidate(curCand);
          next.lbas = mv.lb;
          if (tryMove(next, mv.desc)) { improvedAny = true; break; } // proposals are relative to the old candidate
        }
        endOp();
      }

      // Op 7: Same-stype & route-guarded Cross-stype Ship Swap (round-robin across fleet slots)
      // (Wave 26: off for a fixed roster; same-bucket alternatives keep stype + group/flag mask, cross-stype ones must pass
      // the task constraints)
      if (opEnabled.swap) beginOp('swap', restBudget);
      if (opEnabled.swap && (!constraints.fixedShips || !constraints.fixedShips.length)) {
        // Wave 73 (geminireview2 §46 P2): a swap re-equips only the new ship, so a radar the outgoing ship carried leaves the
        // fleet. On a route through a maelstrom node (radar ships cut its fuel / ammo loss; 2-4 C fuel -> evasion: the radar
        // reduction is worth +2.4~4.1pp boss S there) such a swap is tried first with the radar-ship count restored
        // (restoreRadarShips), then as is. Route = the current candidate's sim paths, >= 20% through a maelstrom node.
        // (constraints.stage3KeepRadar: false = the plain swap only, for the identity tests of older waves)
        const swapVariants = (next, si) => {
          if (!whirlNodes.size || constraints.stage3KeepRadar === false) return [next]; // ([alt, next] = radar kept first)
          let share = 0;
          for (const p of (curEval && curEval.topPaths) || []) if (String(p.path).split('-').some((nd) => whirlNodes.has(nd))) share += p.rate;
          if (share < 20) return [next];
          const before = curCand.slots.filter((sl) => slotIsRadarShip(sl, pool)).length;
          if (next.slots.filter((sl) => slotIsRadarShip(sl, pool)).length >= before) return [next];
          const alt = cloneCandidate(next);
          if (!restoreRadarShips(alt, pool, si, before)) return [next];
          if (equipRules && equipRules.require) ER.repairCandidate(alt, pool, equipRules.require);
          return [alt, next];
        };
        // Wave 57 (A3): after a hull swap at slot si is accepted, revisit the decisions that depended on the old hull: the
        // flagship (every other ship when si is the flagship slot, else the new ship) and the new ship's escort neighbours
        function* relookAfterSwap(si) {
          if (opEnabled.flag) {
            const rids = (si === 0 ? curCand.slots.slice(1) : [curCand.slots[si]]).map((sl) => sl.ship.rosterId);
            for (const rid of rids) {
              const k = curCand.slots.findIndex((sl) => sl.ship.rosterId === rid);
              if (k <= 0) continue;
              const s = curCand.slots[k].ship;
              if (flagshipTypes.length > 0 && !flagshipTypes.includes(s.stype)) continue;
              if (flagPred && !flagPred(s)) continue;
              const next = cloneCandidate(curCand);
              const [moved] = next.slots.splice(k, 1);
              next.slots.unshift(moved);
              const ok = tryMove(next, `旗舰改为${s.name}(换船后回看)`);
              if (ok) improvedAny = true;
              yield;
              if (ok) return;
            }
          }
          if (opEnabled.order && si > 0) {
            for (const b of [si - 1, si + 1]) {
              if (b < 1 || b >= curCand.slots.length) continue;
              const next = cloneCandidate(curCand);
              const tmp = next.slots[si]; next.slots[si] = next.slots[b]; next.slots[b] = tmp;
              const ok = tryMove(next, `顺位${next.slots[Math.min(si, b)].ship.name}↔${next.slots[Math.max(si, b)].ship.name}(换船后回看)`);
              if (ok) improvedAny = true;
              yield;
              if (ok) return;
            }
          }
        }
        function* swapMovesForSlot(si) {
          const curShip = curCand.slots[si].ship;
          if (lockedIds.has(curShip.rosterId)) return;
          const mustKeepFlagType = si === 0 && flagshipTypes.length > 0;
          const curShipKeys = new Set(curCand.slots.map((sl) => shipIdentityKey(sl.ship)));
          const sameBk = bucketMap.get(bucketKey(curShip));
          const sameAlts0 = sameBk
            ? sameBk.ships.filter((s) => !curShipKeys.has(shipIdentityKey(s))).slice(0, wv('swapV2', 0) ? HULL_SWAP_ALTS : 2)
            : [];
          // Wave 39 (cost objectives): + up to 2 cheaper-to-repair hulls of the bucket (taiha-free, then chuuha-free)
          const sameAlts = cheapRepair && sameBk
            ? [...sameAlts0, ...cheapRepair(sameBk.ships, curShip, new Set([...curShipKeys, ...sameAlts0.map(shipIdentityKey)]))]
            : sameAlts0;
          if (trace && sameAlts.length > sameAlts0.length) trace.op7CheapAlts = (trace.op7CheapAlts || 0) + sameAlts.length - sameAlts0.length; // (diagnostics)
          for (const alt of sameAlts) {
            if (curCand.slots.some((sl) => shipIdentityKey(sl.ship) === shipIdentityKey(alt))) continue;
            if (fleetLimitPred && !fleetLimitPred(curCand.slots.map((sl, i) => (i === si ? alt : sl.ship)))) continue; // Phase L
            const next0 = cloneCandidate(curCand);
            next0.slots[si].ship = alt;
            reequipSwap(next0, si);
            let ok = false;
            // (Wave 74, benchmark _wide.swapV2: first the swap that keeps the outgoing ship's items -- transplantSwap; Wave 73: the
            // radar-kept variant on maelstrom routes, then the plain one)
            const tps = wv('swapV2', 0) ? transplantSwap(curCand, si, alt, pool, next0) : null;
            if (tps && equipRules && equipRules.require) ER.repairCandidate(tps, pool, equipRules.require);
            const vars = [...(tps ? [tps] : []), ...swapVariants(next0, si)];
            for (const next of vars) {
              if (tpCtx) injectTpGear(next, pool, candTpStatic(curCand, pool), tpCtxFor(next)); // (Wave 61: keep the fleet's TP rung)
              ok = tryMove(next, `换人:${curShip.name}→${alt.name}${next === tps ? '(沿用装备)' : next !== next0 ? '(保留电探)' : ''}`);
              if (ok) improvedAny = true;
              yield;
              if (ok) break;
            }
            if (ok && convergeOn) yield* relookAfterSwap(si); // (Wave 57 A3)
            if (ok) break;
          }
          // §92 A2 (geminireview3 §92-2), opt-in (constraints.stage3TouchSwap: true; D1): a free battleship -- or two, with slot si --
          // that brings a touch unit (touchUnitMoves: re-equipped, in the touch order, activated, + the touch refit), at most 2
          // rosters per pass; by default these moves come from the Stage 1 starts (TU_S1) and the final polish only
          if (stage3TouchSwapOn && !lockOrder && isBB(curShip) && curCand.slots[si].ship === curShip) {
            let nT = 0;
            const tMoves = touchUnitMoves(curCand, { pool, features, mapDef, ENEMIES, usable, lockedIds, flagshipTypes, flagPred, fleetOk: touchFleetOk, exJoint: !!features.exJoint,
              reequip: (c, j) => equipSingleShipFromPool(c, j, pool, mapDef, hqLevel, features, gaugePhase, equipRules, gaugeLeft),
              exCtx: (c) => exCtxOfCand(c, features, mapDef, hqLevel, gaugePhase, gaugeLeft), curEval, tv2: touchV2, checksSpeed: !!features.checksSpeed,
              kongouByShip: kongouByShipOn, refitTake: touchRefitTakeOn }, { onlySlot: si, perParent: 2 });
            let lastR = null, okT = false;
            for (const mv of tMoves) {
              if (curCand.slots[si].ship !== curShip) break;
              if (mv.roster !== lastR) { if (okT || nT >= 2) break; lastR = mv.roster; nT++; }
              if (candHasDuplicatePoolIds(mv.cand)) continue;
              okT = tryMove(mv.cand, mv.desc);
              if (okT) improvedAny = true;
              yield;
              if (okT) break;
            }
            if (okT) return;
          }
          if (pass !== 0 && !convergeOn) return;
          const curShipAfter = curCand.slots[si].ship;
          const curKeysNow = new Set(curCand.slots.map((sl) => shipIdentityKey(sl.ship)));
          const curShipsNow = curCand.slots.map((sl) => sl.ship);
          const curBounds = computeRoutingUpperBounds(curShipsNow, pool, mapDef, hqLevel, features);
          const curRouteRes = routeEvalC(curShipsNow, mapDef, hqLevel, curBounds, 150, stage1RouteSeed + si, routeOpts(candRouteOpt(curCand)));
          const crossAlts = [];
          for (const bk of buckets) {
            if (bk.key === bucketKey(curShipAfter)) continue;
            if (mustKeepFlagType && !flagshipTypes.includes(bk.stype)) continue;
            const candShip = bk.ships.find((s) => !curKeysNow.has(shipIdentityKey(s)));
            // Phase L: never propose a hull that breaks the map's sortie restrictions (null on maps without them)
            if (candShip && fleetLimitPred && !fleetLimitPred(curShipsNow.map((x, i) => (i === si ? candShip : x)))) continue;
            if (candShip) crossAlts.push(candShip);
            if (crossAlts.length >= 4) break;
          }
          if (cheapRepair) {
            // Wave 39 (cost objectives): + up to 2 hulls of other buckets that are cheaper to repair than the current ship
            // (each bucket offers its best-scored taiha-free / chuuha-free one; the 4 alternatives above are its top hulls)
            let extra = 0;
            for (const bk of buckets) {
              if (extra >= 2) break;
              if (bk.key === bucketKey(curShipAfter)) continue;
              if (mustKeepFlagType && !flagshipTypes.includes(bk.stype)) continue;
              const [c] = cheapRepair(bk.ships, curShipAfter, new Set([...curKeysNow, ...crossAlts.map(shipIdentityKey)]), 1);
              if (!c) continue;
              if (fleetLimitPred && !fleetLimitPred(curShipsNow.map((x, i) => (i === si ? c : x)))) continue;
              crossAlts.push(c);
              extra++;
              if (trace) trace.op7CheapAlts = (trace.op7CheapAlts || 0) + 1; // (diagnostics)
            }
          }
          for (const alt of crossAlts) {
            // Re-check against the live fleet (another slot may have swapped this hull in meanwhile)
            if (curCand.slots.some((sl) => shipIdentityKey(sl.ship) === shipIdentityKey(alt))) continue;
            if (curCand.slots[si].ship !== curShipAfter) return;
            const nextShips = curCand.slots.map((sl) => sl.ship);
            nextShips[si] = alt;
            if (taskActive && !FC.fleetSatisfies(nextShips, compiled).ok) continue;
            if (fleetLimitPred && !fleetLimitPred(nextShips)) continue; // Phase L
            const nBounds = computeRoutingUpperBounds(nextShips, pool, mapDef, hqLevel, features);
            const nRouteRes = routeEvalC(nextShips, mapDef, hqLevel, nBounds, 150, stage1RouteSeed + si, routeOpts(candRouteOpt(curCand)));
            if (reachOf(nRouteRes) < reachOf(curRouteRes) - 8) continue; // Wave 28: target exposure for count objectives
            const next0 = cloneCandidate(curCand);
            next0.slots[si].ship = alt;
            reequipSwap(next0, si);
            let ok = false;
            const vars = swapVariants(next0, si); // (Wave 73: radar-kept variant first on maelstrom routes)
            for (const next of vars) {
              if (tpCtx) injectTpGear(next, pool, candTpStatic(curCand, pool), tpCtxFor(next)); // (Wave 61: keep the fleet's TP rung)
              ok = tryMove(next, `跨舰种:${curShipAfter.name}→${alt.name}${next !== next0 ? '(保留电探)' : ''}`);
              if (ok) improvedAny = true;
              yield;
              if (ok) break;
            }
            if (ok && convergeOn) yield* relookAfterSwap(si); // (Wave 57 A3)
            if (ok) break;
          }
        }
        runRoundRobin(curCand.slots.map((_, si) => swapMovesForSlot(si)), budgetLeft);
      }
      if (opEnabled.swap) endOp();

      // Op 8: Escort turn-order polish (Wave 26: off under --lock-order)
      if (opEnabled.order) {
        beginOp('order', restBudget);
        // §92-8 (1): two ships of one type in the middle places were skipped (only the last place was tried for them) -- on a
        // touch fleet (orderTouchFleet: a touch flagship whose order allows a touch; none on a port without one) every pair is
        // tried; constraints.stage3OrderSameType: true = on every fleet (opt-in: it changes the search path), false = never.
        // Elsewhere the polish offers the skipped pairs (side group 'order', orderSideMoves).
        const sameTypeAll = constraints.stage3OrderSameType === true
          || (constraints.stage3OrderSameType !== false && orderTouchFleet(curCand, pool, features.exJoint));
        for (let a = 1; a < curCand.slots.length - 1; a++) {
          for (let b = a + 1; b < curCand.slots.length; b++) {
            if (!budgetLeft()) break;
            if (!sameTypeAll && curCand.slots[a].ship.stype === curCand.slots[b].ship.stype && b !== curCand.slots.length - 1) continue;
            const next = cloneCandidate(curCand);
            const tmp = next.slots[a]; next.slots[a] = next.slots[b]; next.slots[b] = tmp;
            if (tryMove(next, `顺位${next.slots[a].ship.name}↔${next.slots[b].ship.name}`)) improvedAny = true;
          }
        }
        endOp();
      }

      if (!improvedAny && (!convergeOn || collectOpts || movesTried === triedAtPassStart || !dedupOn)) { if (convergeOn && !stopFlag) stopFlag = 'converged'; break; }
      if (canResume && !specCtx.misses.length && !stopFlag) completedPasses.set(eIdx, { next: pass + 1, hits: specCtx.hits.slice(), state: passState() });
    }

    if (collectOpts) return collectOpts.moves;
    let sib = null;
    // Stage 4 sibling without the zero-step exSlot fills, so Pass A decides whether the free fills really help
    if (freeExFilled.size) {
      sib = cloneCandidate(curCand);
      for (const sl of sib.slots) {
        if (freeExFilled.has(sl.ship.rosterId) && sl.exEquipPoolId === freeExFilled.get(sl.ship.rosterId)) {
          sl.exEquipPoolId = features.exJoint ? null : reservePortExEquip(sl.ship, pool, getUsedPoolIds(sib)); // (joint: unfilled = empty)
          sl.exEquipAdded = false;
        }
      }
      sib.moves = sib.moves.filter((m) => !m.includes('空增设'));
    }
    return { item: { cand: curCand, res: curEval }, sib, opStats, seqStats, ...(seqAccepted.length ? { seqAccepted } : {}), ...(convergeOn ? { converge: { passes: passNo + 1, moves: movesTried, stopped: stopFlag || 'maxPasses' } } : {}) };
  };
  // ---- Stage 3 race mode (2026-11-30, constraints.stage3Mode = 'race') -----------------------------------------------
  // Per pass and elite: (A) screen the whole single-move neighbourhood at RACE.nA trials (shared CRN seed), (B) re-test the
  // top RACE.k on an independent seed at RACE.nB trials, (C) merge the B-significant, non-conflicting moves into one combined
  // candidate and confirm {combined, best single} against the current candidate on a third, fresh seed at RACE.nC trials
  // (accept the first with z >= RACE.zC; <= 2 tests per pass). Small real gains no longer need to pass a confirmation one by
  // one: several +1~2pp moves confirm together. Stage 4 Pass A/B (independent seeds, pre-Stage-3 elites in the pool) stays
  // the final guard. Budgets are counted in sorties (deterministic), not wall time.
  const RACE = {
    // zMerge (review P2): a B survivor joins the combined candidate only at z >= 1.64 (z >= 1.0 let null / slightly harmful
    // "hitchhiker" moves ride along with a strong move); the best single still needs only zB
    nA: 400, nB: 1600, nC: 4000, k: 12, zA: 0.5, zB: 1.0, zMerge: 1.64, zC: 2.0,
    maxPasses: 3, collectCap: 200,
    // total Stage 3 sortie budget, scaled with --budget (6.5 -> 1.2M, 12 -> 2.2M sorties)
    sortieBudget: constraints.stage3RaceSorties != null ? Number(constraints.stage3RaceSorties) : Math.round((budgetMs / 6500) * 1200000),
  };
  // Pass A / B score: the rate metric (unchanged numbers) or, for costPerS, the cost-aware costRaceScore (null -> eliminated)
  // Wave 31: every ratio objective (rs.minRate = minS for costPerS, minRate for the cost-count objectives)
  const raceMinS = rs ? rs.minRate : (constraints.minS != null ? Number(constraints.minS) : 80);
  const raceIsCost = !!rs;
  const raceZC = isCostCount ? RACE_COSTCOUNT_ZC : RACE_COST_ZC;
  const raceScore = raceIsCost
    ? (b, c) => costRaceScore(b, c, raceMinS, rs)
    : (b, c) => { const r = pairedCompare(b.trialMetrics[s3Key], c.trialMetrics[s3Key], true); return { regime: 'rate', d: r.meanDiff, z: r.z }; };
  const raceKey = (c) => `${candidateSignature(c, pool, runRc)}#${JSON.stringify(c.nodeFormations || {})}`;
  // Which parts of `base` a move changes: null = whole fleet (turn order / flagship), else slot indices + formation keys
  const moveDiff = (base, next) => {
    const bIds = base.slots.map((sl) => sl.ship.rosterId);
    const nIds = next.slots.map((sl) => sl.ship.rosterId);
    if (bIds.length !== nIds.length || nIds.some((id, i) => id !== bIds[i] && bIds.includes(id))) return null;
    const keys = [];
    next.slots.forEach((sl, i) => {
      const b = base.slots[i];
      if (sl.ship.rosterId !== b.ship.rosterId || (sl.exEquipPoolId ?? null) !== (b.exEquipPoolId ?? null) || sl.equipIds.join(',') !== b.equipIds.join(',')) keys.push(`s${i}`);
    });
    if (next.defaultFormation !== base.defaultFormation) keys.push('fdef');
    const nb = base.nodeFormations || {}, nn = next.nodeFormations || {};
    for (const n of new Set([...Object.keys(nb), ...Object.keys(nn)])) if (nb[n] !== nn[n]) keys.push(`f:${n}`);
    if ((base.lbas || next.lbas) && (base.lbas ? base.lbas.sig : '') !== (next.lbas ? next.lbas.sig : '')) keys.push('lb'); // Phase L
    return keys;
  };
  const conflicts = (taken, keys) => keys.some((k) => taken.has(k)
    || (k === 'fdef' && [...taken].some((t) => t.startsWith('f:')))
    || (k.startsWith('f:') && taken.has('fdef')));
  const candValid = (c) => {
    const seenP = new Set(), seenS = new Set();
    for (const sl of c.slots) {
      const ik = shipIdentityKey(sl.ship);
      if (seenS.has(ik)) return false;
      seenS.add(ik);
      for (const pid of [...sl.equipIds, sl.exEquipPoolId]) {
        if (pid == null) continue;
        if (seenP.has(pid)) return false;
        seenP.add(pid);
      }
    }
    // Phase L: merged moves must keep plane exclusivity (ships vs land-based squadrons) and the map's sortie restrictions
    if (c.lbas) for (const pid of c.lbas.shipIds) if (seenP.has(pid)) return false;
    if (fleetLimitPred && !fleetLimitPred(c.slots.map((sl) => sl.ship))) return false;
    // Wave 28: merged race moves may violate --require-equip even when each single move complied
    if (rulesGate === null) return true;
    if (rulesGate(c)) return true;
    raceGateRejected++;
    return false;
  };
  let raceGateRejected = 0; // Wave 28: race candidates (neighbourhood / merges) rejected by --require-equip
  const applyMove = (comb, next, keys) => {
    const c = cloneCandidate(comb);
    for (const k of keys) {
      if (k.startsWith('s')) {
        const i = Number(k.slice(1));
        const sl = next.slots[i];
        c.slots[i] = { ship: sl.ship, equipIds: sl.equipIds.slice(), exEquipPoolId: sl.exEquipPoolId ?? null, exEquipAdded: !!sl.exEquipAdded };
      } else if (k === 'fdef') {
        c.defaultFormation = next.defaultFormation;
      } else if (k === 'lb') { // Phase L
        if (next.lbas) c.lbas = next.lbas; else delete c.lbas;
      } else {
        const n = k.slice(2);
        if (next.nodeFormations[n] == null) delete c.nodeFormations[n]; else c.nodeFormations[n] = next.nodeFormations[n];
      }
    }
    return candValid(c) ? c : null;
  };
  let raceSorties = 0;
  const raceEval = (reqs) => { // reqs: [{cand, trials, seed}] -> evaluations (batched on the pool)
    // Wave 50: count against `consumed` (= the evaluations the sequential algorithm has used), not evalCache: with a pool the
    // cache also holds speculative Stage 3 prefetches, so the sortie count -- which gates race passes -- depended on the
    // worker count (1-5: 126000 vs 126400 sequential) and could break bit-identity near a budget edge
    for (const r of reqs) if (!consumed.has(evalKey(r.cand, r.trials, r.seed, true))) raceSorties += r.trials;
    prefetch(reqs.map((r) => ({ cand: r.cand, trials: r.trials, seed: r.seed, collect: true })));
    return reqs.map((r) => evaluate(r.cand, r.trials, r.seed, true));
  };
  // Expected sorties of one race pass (neighbourhood size from the previous pass, else a typical 120 moves)
  const racePassCost = (nMoves) => (nMoves || 120) * RACE.nA + (RACE.k + 1) * RACE.nB + 3 * RACE.nC;
  // eliteBudget: this elite's share of the race sortie budget (review P2: one shared budget starved the later elites).
  // optional: in 'both' the race is an extra search; a wall-clock cut of it is recorded as 'stage3_race' (Wave 36: was silent).
  // Wave 57 (A1): resume = the state a converging race stopped in for lack of budget (runRacePhase hands it the leftover);
  // stopped = 'converged' (a pass accepted nothing) | 'budget' | 'deadline' | 'maxPasses'
  // ropt (Wave 70, Stage 4 polish): { ownBudget: only eliteBudget limits the passes, maxPasses, deadline: () => ms, cutTag, traceKey }
  // ropt.extraMoves (Wave 98): (cand) => [{ cand, desc }] screened with the pass's neighbourhood, after it and outside its cap --
  // each passes the checks a Stage 3 move passes before it is tried (tryMove: legal slots, no item twice, the equipment rules)
  // ropt.extraMoves2 (§92): (cand, curEval) => the same kind of list (the polish side groups, POLISH_SIDE_GROUPS), after
  // extraMoves' moves under the same checks
  const raceElite = (eIdx, eliteBudget = Infinity, optional = false, resume = null, ropt = null) => {
    const rsm = resume || {};
    const st = rsm.st || {};
    if (!rsm.st) {
      for (const k of [...STAT_KINDS, 'exslot']) st[k] = { tried: 0, screenPassed: 0, accepted: 0 };
      if (rulesGate) st.equipGate = { tried: 0, screenPassed: 0, accepted: 0 };
    }
    let cur = rsm.cur || cloneCandidate(elites[eIdx].cand);
    const base = (stage3Seed + eIdx * 997) >>> 0;
    const passLog = rsm.passLog || [];
    const startSorties = raceSorties;
    let lastMoves = rsm.lastMoves || 0;
    const raceOpCounts = rsm.raceOpCounts || {};
    const raceXswapDescs = rsm.raceXswapDescs || [];
    let raceMaxMoves = rsm.raceMaxMoves || 0;
    const maxP = ropt && ropt.maxPasses != null ? ropt.maxPasses : (convergeOn ? STAGE3_CONVERGE.raceMaxPasses : RACE.maxPasses);
    let stopped = 'maxPasses';
    let pNext = rsm.p || 0;
    for (let p = rsm.p || 0; p < maxP; p++) {
      pNext = p;
      const cost = racePassCost(lastMoves);
      // planned sortie caps (like maxMovesPerElite), not wall-clock cuts (Wave 57, converging: this elite's own share only)
      if ((convergeOn || (ropt && ropt.ownBudget)) ? raceSorties - startSorties + cost > eliteBudget
        : (raceSorties >= RACE.sortieBudget || raceSorties - startSorties + cost > eliteBudget * 1.25)) { stopped = 'budget'; break; }
      // review P1: start a pass only if it fits before the Stage 3 deadline (a pass can exceed the whole Stage 4 reserve)
      if (nowMs() + cost * estMsPerSortie() * 1.15 >= (ropt && ropt.deadline ? ropt.deadline() : stage3DeadlineMs())) { markTruncated(ropt && ropt.cutTag ? ropt.cutTag : (optional ? 'stage3_race' : 'stage3')); stopped = 'deadline'; break; }
      stopped = 'converged'; // (every other exit of this pass: nothing accepted)
      const sA = (base ^ Math.imul(p + 1, 0x01000193)) >>> 0;
      const sB = (sA ^ 0x7f4a7c15) >>> 0;
      const sC = (sA ^ 0x2545f491) >>> 0;
      const [curA] = raceEval([{ cand: cur, trials: RACE.nA, seed: sA }]);
      const collectReq = { cand: cur, eval: curA, cap: RACE.collectCap, moves: [] };
      const raw = runElite(eIdx, collectReq);
      if (st.equipGate) st.equipGate.tried += collectReq.gateRejected || 0;
      const extra = [];
      const extraIn = ropt ? [ropt.extraMoves ? ropt.extraMoves(cur) : null, ropt.extraMoves2 ? ropt.extraMoves2(cur, curA) : null] : [];
      for (const list of extraIn) if (list) for (const mv of list) {
        refreshArLoadout(mv.cand, pool, mapDef, hqLevel, features, gaugePhase, gaugeLeft);
        if (!legalizeCandidateSlots(mv.cand, pool) || candHasDuplicatePoolIds(mv.cand)) continue;
        if (rulesGate !== null && !rulesGate(mv.cand)) { if (st.equipGate) st.equipGate.tried++; continue; }
        extra.push({ cand: mv.cand, desc: mv.desc, op: 'equip', extra: true });
      }
      const seenK = new Set([raceKey(cur)]);
      const moves = [];
      for (const m of (extra.length ? raw.concat(extra) : raw)) {
        const k = raceKey(m.cand);
        if (seenK.has(k) || !candValid(m.cand)) continue;
        seenK.add(k);
        moves.push(m);
      }
      if (raw.length >= RACE.collectCap && trace) (trace.raceCollectCapped = trace.raceCollectCapped || []).push({ eIdx, pass: p });
      lastMoves = moves.length;
      if (trace) { // Wave 26 diagnostics: neighbourhood composition by operator
        for (const m of moves) raceOpCounts[m.op || 'touch'] = (raceOpCounts[m.op || 'touch'] || 0) + 1;
        for (const m of moves) if (m.op === 'xswap' && raceXswapDescs.length < 60) raceXswapDescs.push(m.desc);
        raceMaxMoves = Math.max(raceMaxMoves, moves.length);
      }
      if (!moves.length) break;
      // (A) screen
      const evA = raceEval(moves.map((m) => ({ cand: m.cand, trials: RACE.nA, seed: sA })));
      const posA = moves.map((m, i) => {
        if (st[m.op]) st[m.op].tried++;
        const sc = raceScore(curA, evA[i]);
        return { m, d: sc ? sc.d : -Infinity, z: sc ? sc.z : -Infinity };
      }).filter((x) => x.d > 0 && x.z >= RACE.zA).sort((a, b) => b.z - a.z || b.d - a.d);
      // (Wave 98: an extra move goes on when it ranks among the first k of all, and never takes one of the k places from the
      // neighbourhood's own moves)
      const scoredA = extra.length ? (() => {
        const own = new Set(posA.filter((x) => !x.m.extra).slice(0, RACE.k)), top = new Set(posA.slice(0, RACE.k));
        return posA.filter((x) => own.has(x) || (x.m.extra && top.has(x)));
      })() : posA.slice(0, RACE.k);
      if (!scoredA.length) break;
      // (B) independent re-test
      const evB = raceEval([{ cand: cur, trials: RACE.nB, seed: sB }, ...scoredA.map((x) => ({ cand: x.m.cand, trials: RACE.nB, seed: sB }))]);
      const scoredB = scoredA.map((x, i) => {
        const sc = raceScore(evB[0], evB[i + 1]);
        return { ...x, dB: sc ? sc.d : -Infinity, zB: sc ? sc.z : -Infinity };
      }).filter((x) => x.dB > 0 && x.zB >= RACE.zB).sort((a, b) => b.dB - a.dB);
      for (const x of scoredB) if (st[x.m.op]) st[x.m.op].screenPassed++;
      if (!scoredB.length) break;
      // (C) combine the non-conflicting B survivors, confirm {combined, best single} on a fresh seed
      let comb = cloneCandidate(cur);
      const taken = new Set();
      const used = [];
      for (const x of scoredB) {
        if (x.zB < RACE.zMerge) continue;
        const keys = moveDiff(cur, x.m.cand);
        if (keys === null) continue; // whole-fleet move (turn order / flagship): only ever tested as the best single
        if (!keys.length || conflicts(taken, keys)) continue;
        const nextComb = applyMove(comb, x.m.cand, keys);
        if (!nextComb) continue;
        comb = nextComb;
        keys.forEach((k) => taken.add(k));
        used.push(x);
      }
      const finalists = [];
      if (used.length >= 2) finalists.push({ cand: comb, parts: used });
      finalists.push({ cand: scoredB[0].m.cand, parts: [scoredB[0]] });
      const evC = raceEval([{ cand: cur, trials: RACE.nC, seed: sC }, ...finalists.map((f) => ({ cand: f.cand, trials: RACE.nC, seed: sC }))]);
      // The combined candidate is taken whenever it passes, even if the best single scores a little higher on the C sample:
      // measured on 7-2-2, taking the larger single broke a path where the combined step enabled a +10.7pp follow-up pass
      // (final #1 18.5% vs 31.1% S). Hitchhikers are limited by zMerge instead.
      let accepted = null;
      for (let i = 0; i < finalists.length; i++) {
        if (raceIsCost) {
          // costPerS confirmation = the greedy acceptance rule on the fresh C sample: feasible -> S >= minS, >= 2.5% lower cost
          // per S and paired linearized z >= RACE_COST_ZC; infeasible -> paired S z >= RACE_COST_ZC. costTieBreak (pure saving at S = 0 on both)
          // is not accepted here (greedy confirms it with a non-inferiority test).
          const kind = classifyPairedImprovement(evC[0], evC[i + 1], objective, constraints, raceZC);
          const ok = kind === 'primary' || (kind === 'bossATieBreak' && evC[i + 1].rates.bossS >= evC[0].rates.bossS);
          if (ok) { accepted = { ...finalists[i], ...raceCostConfirmLog(evC[0], evC[i + 1], kind, raceMinS, rs) }; break; }
          continue;
        }
        const c = pairedCompare(evC[0].trialMetrics[s3Key], evC[i + 1].trialMetrics[s3Key], true);
        if (c.meanDiff > 0 && c.z >= RACE.zC) {
          if (sGuardBlocks(evC[0], evC[i + 1], objective, constraints)) { sGuardStats.blocked++; continue; } // (Wave 57b)
          accepted = { ...finalists[i], dC: c.meanDiff, zC: c.z };
          break;
        }
      }
      if (!accepted) break;
      const nextCur = cloneCandidate(accepted.cand);
      nextCur.label = cur.label;
      nextCur.moves = cur.moves.concat(accepted.parts.map((x) => x.m.desc));
      for (const x of accepted.parts) if (st[x.m.op]) st[x.m.op].accepted++;
      // dC: count difference per sortie (count metric) or x100 (rate pp / relative cost reduction %)
      const dCount = raceIsCost ? !!(rs.count && accepted.metric === rs.key) : isCount;
      passLog.push({ pass: p, moves: accepted.parts.length, dC: Number((accepted.dC * (dCount ? 1 : 100)).toFixed(dCount ? 3 : 2)), zC: Number(accepted.zC.toFixed(2)), ...(raceIsCost ? { metric: accepted.metric } : {}) });
      cur = nextCur;
      pNext = p + 1;
      stopped = 'maxPasses';
    }
    const [res] = raceEval([{ cand: cur, trials: stage3Trials, seed: base }]);
    if (trace) {
      const trKey = ropt && ropt.traceKey ? ropt.traceKey : 'race'; // (Wave 70: the Stage 4 polish logs to trace.polishRace)
      const tr = (trace[trKey] = trace[trKey] || []);
      const entry = { eIdx, passes: passLog, opCounts: raceOpCounts, maxMoves: raceMaxMoves, xswapMoves: raceXswapDescs, ...(convergeOn ? { stopped, share0: rsm.share0 != null ? rsm.share0 : eliteBudget, budget: (resume && resume.budget ? resume.budget : 0) + eliteBudget, sorties: (resume && resume.sorties ? resume.sorties : 0) + raceSorties - startSorties } : {}) };
      const at = resume ? tr.findIndex((x) => x.eIdx === eIdx) : -1;
      if (at >= 0) tr[at] = entry; else tr.push(entry);
    }
    return {
      item: { cand: cur, res }, sib: null, opStats: st, improved: passLog.length > 0, stopped,
      resume: { st, cur, passLog, lastMoves, raceOpCounts, raceXswapDescs, raceMaxMoves, p: pNext, share0: rsm.share0 != null ? rsm.share0 : eliteBudget, budget: (rsm.budget || 0) + eliteBudget, sorties: (rsm.sorties || 0) + raceSorties - startSorties },
    };
  };
  // Wave 57 (A1): race sortie budget of a Stage 3 race phase. Converging search: fixed shares decided before the phase (stage-2
  // rank weights 1.5 .. 1.0), each elite races inside its own share; the budget the converged elites left over then goes, in
  // stage-2 order, to the elites stopped by their share (up to 3 rounds). Otherwise the pre-Wave-57 sequential hand-out
  // (remaining budget / remaining elites, +25%).
  const runRacePhase = (optional) => {
    const n = nBaseElites; // (§47: the rescued extra elites race afterwards, below)
    const out = new Array(elites.length).fill(null);
    const cutAt = (eIdx) => { markTruncated(optional ? 'stage3_race' : 'stage3'); return eIdx; };
    if (!convergeOn) {
      for (let eIdx = 0; eIdx < n; eIdx++) {
        if (nowMs() >= stage3DeadlineMs()) { cutAt(eIdx); break; }
        out[eIdx] = raceElite(eIdx, (RACE.sortieBudget - raceSorties) / (n - eIdx), optional);
      }
      return out;
    }
    const phase0 = raceSorties;
    // (Wave 99: the night cut-in extra elites have no rank here -- with them in the order the base elites' shares moved, and
    // those are to race exactly as without them. The rescued extra elites keep the rank they always had in it.)
    const order = elites.map((_, i) => i).filter((i) => !elites[i].ng && !elites[i].tu && !elites[i].pe && !elites[i].nb).sort((a, b) => (elites[b].score ?? 0) - (elites[a].score ?? 0) || a - b);
    const w = new Array(n);
    order.forEach((eIdx, r) => { w[eIdx] = 1 + 0.5 * (n - 1 - r) / Math.max(1, n - 1); });
    const W = w.reduce((a, b) => a + b, 0);
    for (let eIdx = 0; eIdx < n; eIdx++) {
      if (nowMs() >= stage3DeadlineMs()) { cutAt(eIdx); break; }
      out[eIdx] = raceElite(eIdx, (RACE.sortieBudget * w[eIdx]) / W, optional);
    }
    for (let round = 0; round < 3; round++) {
      const left = RACE.sortieBudget - (raceSorties - phase0);
      const conts = order.filter((i) => out[i] && out[i].stopped === 'budget');
      if (!conts.length || left <= 0) break;
      let ran = false;
      for (const i of conts) {
        if (nowMs() >= stage3DeadlineMs()) { cutAt(i); break; }
        const share = (RACE.sortieBudget - (raceSorties - phase0)) / Math.max(1, conts.length - conts.indexOf(i));
        if (share < racePassCost(out[i].resume.lastMoves)) continue;
        out[i] = raceElite(i, share, optional, out[i].resume);
        ran = true;
      }
      if (!ran) break;
    }
    // (§47) each rescued extra elite: the mean base share, outside the base budget (the base elites raced exactly as without it)
    for (let eIdx = n; eIdx < elites.length; eIdx++) {
      if (nowMs() >= stage3DeadlineMs()) { cutAt(eIdx); break; }
      out[eIdx] = raceElite(eIdx, RACE.sortieBudget / Math.max(1, n), optional, null, { ownBudget: true });
    }
    return out;
  };

  const eliteOut = new Array(elites.length).fill(null);
  const commitElite = (eIdx, r) => {
    completedPasses.delete(eIdx);
    eliteOut[eIdx] = r;
    for (const k of Object.keys(r.opStats)) for (const f of ['tried', 'screenPassed', 'accepted']) outerOpStats[k][f] += r.opStats[k][f];
    if (r.seqStats) for (const k of Object.keys(stage3Seq)) stage3Seq[k] += r.seqStats[k];
    if (trace && r.converge) (trace.stage3Greedy = trace.stage3Greedy || [])[eIdx] = r.converge; // (Wave 57)
    if (trace && r.seqAccepted) (trace.seqAccepted = trace.seqAccepted || []).push(...r.seqAccepted.map((x) => ({ eIdx, ...x }))); // (Wave 64)
  };
  const raceMode = stage3Mode === 'race';
  let pend = [];
  const raceOut = raceMode ? runRacePhase(false) : null;
  for (let eIdx = 0; eIdx < elites.length; eIdx++) {
    if (raceMode) {
      if (!raceOut[eIdx]) eliteOut[eIdx] = { item: { cand: cloneCandidate(elites[eIdx].cand), res: elites[eIdx].res }, sib: null, opStats: {} };
      else commitElite(eIdx, raceOut[eIdx]);
      continue;
    }
    if (nowMs() >= greedyDeadlineMs()) {
      markTruncated('stage3');
      eliteOut[eIdx] = { item: { cand: cloneCandidate(elites[eIdx].cand), res: elites[eIdx].res }, sib: null, opStats: {} };
      continue;
    }
    pend.push(eIdx);
  }
  // initial evaluations of all pending elites in one batch (otherwise round 1 only discovers them)
  if (pend.length) prefetch(pend.map((eIdx) => ({ cand: elites[eIdx].cand, trials: stage3Trials, seed: (stage3Seed + eIdx * 997) >>> 0, collect: true })));
  while (pend.length) {
    if (nowMs() >= greedyDeadlineMs()) {
      // Deadline passed (truncated regime only): no more speculative rounds. Each pending elite replays once along its
      // known evaluations and stops at the first unknown one (= a sequential search cut off by the clock).
      markTruncated('stage3');
      for (const eIdx of pend) {
        const ctx = { K: Infinity, screenMisses: 0, misses: [], missKeys: new Set(), hits: [], final: true, stopped: false };
        specCtx = ctx;
        let r = null;
        try { r = runElite(eIdx); } catch (e) { if (e !== SPEC_ABORT) throw e; } finally { specCtx = null; }
        if (!r) r = { item: { cand: cloneCandidate(elites[eIdx].cand), res: elites[eIdx].res }, sib: null, opStats: {} };
        else for (const [k, t] of ctx.hits) consume(k, t);
        commitElite(eIdx, r);
      }
      break;
    }
    parStats.rounds++;
    const K = Math.max(4, Math.ceil((2 * prefetchChunk()) / pend.length));
    const reqs = [];
    const still = [];
    for (const eIdx of pend) {
      const ctx = { K, screenMisses: 0, misses: [], missKeys: new Set(), hits: [] };
      specCtx = ctx;
      let r = null;
      parStats.replays++;
      try {
        r = runElite(eIdx);
      } catch (e) {
        if (e !== SPEC_ABORT) throw e;
      } finally {
        specCtx = null;
      }
      if (r && !ctx.misses.length) {
        for (const [k, t] of ctx.hits) consume(k, t);
        commitElite(eIdx, r);
      } else {
        still.push(eIdx);
        reqs.push(...ctx.misses);
      }
    }
    // Wave 66: progress guard -- a round whose misses add nothing to the cache (a request that cannot be simulated) would repeat
    // forever; the remaining elites then finish sequentially (identical numbers, and any error surfaces instead of a hang; Wave 125:
    // without a worker pool too -- a failed auto-equip job drops it)
    const cacheBefore = evalCache.size;
    prefetch(reqs);
    pend = still;
    if (pend.length && reqs.length && evalCache.size === cacheBefore) {
      parStats.stalledRounds = (parStats.stalledRounds || 0) + 1;
      for (const eIdx of pend) commitElite(eIdx, runElite(eIdx));
      pend = [];
    }
  }
  for (const r of eliteOut) {
    optimizedElites.push(r.item);
    if (r.sib) exslotSiblings.push(r.sib);
  }
  // 'both': additionally race every elite from its pre-Stage-3 state; the race results compete in Stage 4 Pass A with the
  // greedy results (independent sample decides; greedy and race find different improvements)
  const raceExtras = [];
  if (stage3Mode === 'both') {
    // (Wave 36: a cut of this optional extra search is recorded as 'stage3_race')
    for (const r of runRacePhase(true)) if (r && r.improved) raceExtras.push(r.item.cand); // (an unimproved elite would only add a noise competitor to Pass A)
  }

  lap('stage3');
  // --- STAGE 4: Independent Unbiased Deep Verification ---
  // Sort optimizedElites by post-Stage-3 objective score so all top diverse elites enter Pass A ranking (Audit #5 P1-6)
  optimizedElites.sort((a, b) => (
    objectiveScalar(b.res, objective, constraints) - objectiveScalar(a.res, objective, constraints)
    || secRate(b.res) - secRate(a.res)
    || b.res.rates.bossReach - a.res.rates.bossReach
  ));
  const finalSeed = (seed ^ 0x55aa55aa) >>> 0;
  const finalPool = [];
  const seenFinalSig = new Set();
  for (const item of optimizedElites) {
    const sig = candidateSignature(item.cand, pool, runRc);
    if (!seenFinalSig.has(sig)) { seenFinalSig.add(sig); finalPool.push(item.cand); }
  }
  for (const cand of raceExtras) {
    const sig = candidateSignature(cand, pool, runRc);
    if (!seenFinalSig.has(sig)) { seenFinalSig.add(sig); finalPool.push(cand); }
  }
  // Always include templateBaselineCand in Stage 4 final pool (zero extra cost since we evaluate it anyway!)
  if (templateBaselineCand) {
    const tplSig = candidateSignature(templateBaselineCand, pool, runRc);
    if (!seenFinalSig.has(tplSig)) { seenFinalSig.add(tplSig); finalPool.push(cloneCandidate(templateBaselineCand)); }
  }
  if (currentCand && !currentReportOnly) { // Wave 26: the fixed roster's current loadout
    const curSig = candidateSignature(currentCand, pool, runRc);
    if (!seenFinalSig.has(curSig)) { seenFinalSig.add(curSig); finalPool.push(cloneCandidate(currentCand)); }
  }
  // Flagship sweep of the Stage 3 #1 elite (P2-26): the flagship choice is worth ~1.5~2.5pp on e.g. 3-3 (龍驤改 / 神通改二 vs 吹雪改
  // flagship), but a single Stage 3 confirmation draw accepted or rejected it depending on the seed. Every legal flagship rotation
  // of the best elite is ranked on the shared Pass A sample instead (deterministic, ~5 x 1800 extra trials).
  let flagSweepAdded = 0;
  const flagSweepSet = new Set();
  let flagSweepDemoted = 0;
  let passATieStat = null; // (Wave 114: PASS_A_TIE)
  if (optimizedElites.length && !features.isPureASWMap && !lockOrder) { // Wave 26: no flag sweep under --lock-order
    const bestElite = optimizedElites[0].cand;
    for (let si = 1; si < bestElite.slots.length; si++) {
      if (finalPool.length >= S4_POOL_CAP) break;
      const sh = bestElite.slots[si].ship;
      if (flagshipTypes.length > 0 && !flagshipTypes.includes(sh.stype)) continue;
      if (flagPred && !flagPred(sh)) continue;
      const v = cloneCandidate(bestElite);
      const [mv] = v.slots.splice(si, 1);
      v.slots.unshift(mv);
      v.moves.push(`旗舰改为${sh.name}(第4阶段旗舰轮换)`);
      refreshArLoadout(v, pool, mapDef, hqLevel, features, gaugePhase, gaugeLeft); // (Wave 42 review 3: AR position)
      const sig = candidateSignature(v, pool, runRc);
      if (!seenFinalSig.has(sig)) { seenFinalSig.add(sig); finalPool.push(v); flagSweepSet.add(v); flagSweepAdded++; }
    }
  }
  // Zero-step exSlot fills are judged here: the un-filled sibling competes in Pass A on the same CRN sample
  for (const sib of exslotSiblings) {
    if (finalPool.length >= S4_POOL_CAP) break;
    const sig = candidateSignature(sib, pool, runRc);
    if (!seenFinalSig.has(sig)) { seenFinalSig.add(sig); finalPool.push(sib); }
  }
  // Fill up to S4_POOL_CAP distinct candidates from Stage 2B if Stage 3 converged several elites to same solution
  for (const item of r2b) {
    if (finalPool.length >= S4_POOL_CAP) break;
    const sig = candidateSignature(item.cand, pool, runRc);
    if (!seenFinalSig.has(sig)) { seenFinalSig.add(sig); finalPool.push(item.cand); }
  }
  // Wave 26 defense in depth: every Stage 4 candidate (race extras, 2B fillers, template baseline, ...) must satisfy the task
  // constraints, and under --lock-order keep the input order. geminireview2 §48: and hold every must-include ship (expected 0 drops)
  let droppedAtStage4 = 0;
  if (compiled || lockOrder || lockedIds.size || legacyFixedKey) { // (§52: + the legacy fixedShips roster)
    const lockKey = lockOrder ? fixedShipsR.map((s) => s.rosterId).join(',') : null;
    for (let i = finalPool.length - 1; i >= 0; i--) {
      const shipsI = finalPool[i].slots.map((sl) => sl.ship);
      const okC = !compiled || FC.fleetSatisfies(shipsI, compiled).ok;
      const okL = !lockKey || shipsI.map((s) => s.rosterId).join(',') === lockKey;
      if (!okC || !okL || !holdsLocked(shipsI) || !holdsFixed(shipsI)) { finalPool.splice(i, 1); droppedAtStage4++; }
    }
  }
  // Phase L defense in depth: every Stage 4 candidate respects the map's sortie restrictions (expected 0 drops)
  if (fleetLimitPred) {
    for (let i = finalPool.length - 1; i >= 0; i--) if (!fleetLimitPred(finalPool[i].slots.map((sl) => sl.ship))) { finalPool.splice(i, 1); droppedAtStage4++; }
  }
  // Wave 28: every Stage 4 candidate must carry the required gear (expected 0 drops; counted in stats.equipRules)
  if (rulesGate) {
    for (let i = finalPool.length - 1; i >= 0; i--) {
      if (!rulesGate(finalPool[i])) { finalPool.splice(i, 1); equipRuleStats.violationsDropped++; }
    }
    if (!finalPool.length) {
      throw optimizerError(`无可行编成（${mapId} 全局寻优）：${ER.infeasibleText(reqRules, pool)}。`, 422, 'NO_FEASIBLE_FLEET', { equipRules: equipRules.text });
    }
  }
  if (!finalPool.length) {
    const avail = describePortAvailability(port, { ...constraints, minLv });
    const why = rawSkeletons.length === 0
      ? `可用舰无法组成任何合法骨架（舰数/旗舰舰种/必带舰限制无解${fleetLimitRejected ? `；${fleetLimitRejected} 个骨架违反 ${mapId} 出击限制` : ''}）`
      : `枚举 ${rawSkeletons.length} 个骨架，没有任何编成能到达 Boss（带路/索敌/航速条件无解${truncatedStages.length ? '，且部分阶段因时间预算被截断' : ''}）${compiled ? `（任务约束: ${compiled.text}）` : ''}`;
    throw optimizerError(`无可行编成（${mapId} 全局寻优）：${avail.text}；${why}。`, 422, 'NO_FEASIBLE_FLEET',
      { availability: avail, rawSkeletons: rawSkeletons.length, routedSkeletons: routedSkeletons.length, truncatedStages: truncatedStages.slice(), ...(compiled ? { taskConstraints: compiled.raw } : {}) });
  }

  // Stage 4 Two-Pass Decoupled Evaluation (eliminates Winner's Curse, P2-12) with wall-clock scaling:
  // Pass A (rankingSeed): rank up to S4_POOL_CAP (12) finalPool candidates on shared CRN finalSeed (up to 1800 trials), drop low-reach fillers, then select top 6 for Pass B!
  // Pass B (reportSeed): re-evaluate ranked TOP 6 + templateBaseline on a brand-new independent seed & report unbiased rates/CIs/vsBaseline!
  let s4Cands = finalPool.slice(0, S4_POOL_CAP);
  let effFinalTrials = finalTrials;
  let effRankTrials = Math.min(finalTrials, 1800);
  const baseExtra = (templateBaselineCand ? 1 : 0) + (currentCand ? 1 : 0); // Wave 26: + current loadout (fixed roster)
  {
    const s4RemainMs = hardDeadlineMs - nowMs() - 250;
    const msPerS = estMsPerSortie();
    const nReportInit = Math.min(6, s4Cands.length);
    const plannedSorties = s4Cands.length * effRankTrials + (nReportInit + baseExtra) * effFinalTrials;
    if (s4RemainMs < plannedSorties * msPerS * 1.20) {
      markTruncated('stage4');
      const budgetSorties = Math.max(100, Math.floor(Math.max(200, s4RemainMs) / (msPerS * 1.20)));
      const minSortiesFor = (nC) => nC * 100 + (Math.min(6, nC) + baseExtra) * 100;
      while (s4Cands.length > 2 && minSortiesFor(s4Cands.length) > budgetSorties) {
        s4Cands = s4Cands.slice(0, s4Cands.length - 1);
      }
      const nRep = Math.min(6, s4Cands.length);
      const denom = s4Cands.length * 0.55 + (nRep + baseExtra);
      const scaledFinal = Math.floor((budgetSorties / denom) / 50) * 50;
      effFinalTrials = Math.max(100, Math.min(finalTrials, scaledFinal));
      const scaledRank = Math.floor((effFinalTrials * 0.55) / 50) * 50;
      effRankTrials = Math.max(100, Math.min(effFinalTrials, Math.min(1800, scaledRank || 100)));
    }
  }
  const reportSeed = (seed ^ 0x9e3779b9) >>> 0;
  // (Wave 54: the bossA objective also collects the per-trial metrics, for the S-dominance order below)
  const passATieOn = constraints.passANearTie !== false && !rs && HULL_PROBE_OBJECTIVES.has(objective); // (Wave 114: PASS_A_TIE needs the per-trial metrics)
  const collectRank = flagSweepSet.size > 0 || objective === 'bossA' || passATieOn;
  prefetch(s4Cands.map((cand) => ({ cand, trials: effRankTrials, seed: finalSeed, collect: collectRank })));
  // Wave 31 (review P3-5c): cost-count objectives never drop a feasible plan (count >= minRate, > 0) as a low-count filler:
  // a cheap plan with a third of #1's count is a legitimate answer there. Feasible -> LOW_FEASIBLE (above any count value),
  // infeasible -> 100 x count (so with a feasible #1 every infeasible plan is filtered; with an infeasible #1 the nodeS rule).
  const lowValOfEval = (ev) => {
    if (isCostCount) return costCountLowVal(ev, rs);
    return isCountT ? 100 * OBJ.countMean(ev, objective) : ev.rates.bossReach;
  };
  const rankedAll = s4Cands.map((cand) => {
    const rkEval = evaluate(cand, effRankTrials, finalSeed, collectRank);
    // lowVal (TOP filler filter): target exposure 100 x count mean for target-count objectives (= the nodeS / kills scalar), else boss reach
    return { cand, rkEval, rankScore: objectiveScalar(rkEval, objective, constraints), rankReach: rkEval.rates.bossReach, lowVal: lowValOfEval(rkEval) };
  });
  // Wave 79 (geminireview2 §57 follow-up): bossS with no plan reaching ZERO_S_RANK_PCT boss S on the ranking sample (a map the
  // port cannot win) -> rank by boss A, then reach, as Stage 3 climbs via boss A at 0% S; the S point estimate of 0~2 wins in 1800
  // trials picked #1 by noise (fixture 5-3: A -4.6pp, reach -6.4pp after an unrelated change of the elites)
  let zeroSRank = false;
  if (objective === 'bossS' && constraints.stage4ZeroSRank !== false && rankedAll.length > 1 && rankedAll.every((x) => x.rkEval.rates.bossS < ZERO_S_RANK_PCT)) {
    zeroSRank = true;
    for (const x of rankedAll) x.rankScore = x.rkEval.rates.bossA;
  }
  // A flagship-sweep rotation must beat its source elite on the paired Pass A sample (z >= 1.0) to rank above it; otherwise it is
  // placed just below the source, so near-ties do not flip the flagship on noise (4-3: a BB-flagship rotation with -10pp reach).
  const sweepDemoted = new Set();
  const demoteSweeps = () => {
    if (!collectRank || !flagSweepSet.size) return;
    const src = rankedAll.find((x) => x.cand === optimizedElites[0].cand);
    if (src && src.rkEval.trialMetrics) {
      const key = zeroSRank ? 'bossA' : OBJ.metricKeyOf(objective); // (Wave 80, geminireview2 §68: the ranking's own metric)
      for (const x of rankedAll) {
        if (!flagSweepSet.has(x.cand) || !x.rkEval.trialMetrics) continue;
        const z = rs
          ? pairedLinearizedCostPerS(costArrOf(src.rkEval), src.rkEval.trialMetrics[rs.key], costArrOf(x.rkEval), x.rkEval.trialMetrics[rs.key]).z
          : pairedCompare(src.rkEval.trialMetrics[key], x.rkEval.trialMetrics[key], true).z;
        if (!(z >= 1.0) && x.rankScore >= src.rankScore) {
          x.rankScore = src.rankScore - 1e-6;
          if (!sweepDemoted.has(x.cand)) { sweepDemoted.add(x.cand); flagSweepDemoted++; }
        }
      }
    }
  };
  demoteSweeps();
  rankedAll.sort((a, b) => b.rankScore - a.rankScore || b.rankReach - a.rankReach);
  // geminireview3 §96-2 (constraints.flagSweepLeader: false = none, pre84 off): the flagship sweep above rotates the Stage 3 #1
  // only; when another plan leads Pass A (live 5-4: the Stage 3 #1 2DD+2BBV+2CA had four rotations, the plan that overtook it none
  // -- what the union polish re-collects, the runs without it (--lbas, --obj reach, --no-union) never see), that leader's legal
  // rotations are added the same way: on the Pass A sample, a rotation ranks above its source only with z >= 1.0 (else right
  // below it). Up to FLAG_SWEEP_LEADER.max rotations, inside S4_POOL_CAP extra places; needs the per-trial metrics (collectRank).
  let flagSweepLeaderStat = null;
  if (constraints.flagSweepLeader !== false && collectRank && rankedAll.length > 1 && !features.isPureASWMap && !lockOrder
    && rankedAll[0].cand !== (optimizedElites[0] && optimizedElites[0].cand) && !flagSweepSet.has(rankedAll[0].cand) && rankedAll[0].rkEval.trialMetrics) {
    const lead = rankedAll[0];
    const L = lead.cand;
    const inList = new Set(rankedAll.map((x) => candidateSignature(x.cand, pool, runRc)));
    const vs = [];
    for (let si = 1; si < L.slots.length && vs.length < FLAG_SWEEP_LEADER.max; si++) {
      const sh = L.slots[si].ship;
      if (flagshipTypes.length > 0 && !flagshipTypes.includes(sh.stype)) continue;
      if (flagPred && !flagPred(sh)) continue;
      const v = cloneCandidate(L);
      const [mv] = v.slots.splice(si, 1);
      v.slots.unshift(mv);
      v.moves = [...(v.moves || []), `旗舰改为${sh.name}(第4阶段领先方案旗舰轮换)`];
      refreshArLoadout(v, pool, mapDef, hqLevel, features, gaugePhase, gaugeLeft);
      const shipsV = v.slots.map((x) => x.ship);
      if ((compiled && !FC.fleetSatisfies(shipsV, compiled).ok) || !holdsLocked(shipsV) || !holdsFixed(shipsV) || (fleetLimitPred && !fleetLimitPred(shipsV)) || (rulesGate && !rulesGate(v))) continue;
      const sig = candidateSignature(v, pool, runRc);
      if (inList.has(sig)) continue;
      inList.add(sig);
      vs.push(v);
    }
    flagSweepLeaderStat = { rotations: vs.length, above: 0 };
    if (vs.length) {
      prefetch(vs.map((cand) => ({ cand, trials: effRankTrials, seed: finalSeed, collect: true })));
      const key = zeroSRank ? 'bossA' : OBJ.metricKeyOf(objective);
      for (const v of vs) {
        const rkEval = evaluate(v, effRankTrials, finalSeed, true);
        const x = { cand: v, rkEval, rankScore: zeroSRank ? rkEval.rates.bossA : objectiveScalar(rkEval, objective, constraints), rankReach: rkEval.rates.bossReach, lowVal: lowValOfEval(rkEval) };
        const z = rs
          ? pairedLinearizedCostPerS(costArrOf(lead.rkEval), lead.rkEval.trialMetrics[rs.key], costArrOf(rkEval), rkEval.trialMetrics[rs.key]).z
          : pairedCompare(lead.rkEval.trialMetrics[key], rkEval.trialMetrics[key], true).z;
        if (!(z >= 1.0) && x.rankScore >= lead.rankScore) x.rankScore = lead.rankScore - 1e-6;
        else if (z >= 1.0 && x.rankScore > lead.rankScore) flagSweepLeaderStat.above++;
        rankedAll.push(x);
      }
      rankedAll.sort((a, b) => b.rankScore - a.rankScore || b.rankReach - a.rankReach);
    }
  }
  // Wave 116 (PASS_A_JUMP; constraints.passAJump: false = none): jumped plans join the Pass A list (comment at PASS_A_JUMP)
  let passAJumpStat = null;
  const jumpConcOn = constraints.polishAiConcentrate !== false, jumpCrossOn = constraints.polishCrossBucket !== false; // (a generator switched off is off here too)
  if (constraints.passAJump !== false && (jumpConcOn || jumpCrossOn) && unionWanted && HULL_PROBE_OBJECTIVES.has(objective) && !reachRun && unionLbasOk && rankedAll.length > 1) {
    const J = PASS_A_JUMP;
    const s0J = totalSimSorties;
    const sdJ = (seed ^ J.salt) >>> 0;
    const rosterOf = (c) => c.slots.map((sl) => sl.ship.rosterId).slice().sort((a, b) => a - b).join(',');
    const bases = [];
    const seenR = new Set();
    for (const x of rankedAll) { const k = rosterOf(x.cand); if (seenR.has(k)) continue; seenR.add(k); bases.push(x.cand); if (bases.length >= J.rosters) break; }
    const scoreOf = (ev) => (zeroSRank ? ev.rates.bossA : objectiveScalar(ev, objective, constraints));
    const measure = (list, trials) => {
      prefetch(list.map((c) => ({ cand: c.cand, trials, seed: sdJ, collect: false })));
      return list.map((c) => { const ev = evaluate(c.cand, trials, sdJ, false); return { ...c, score: scoreOf(ev), reach: ev.rates.bossReach }; });
    };
    const byScore = (p, q) => q.score - p.score || (J.tieReach ? q.reach - p.reach : 0);
    passAJumpStat = { bases: bases.length, conc: 0, cross: 0, conc2: 0 };
    const bestA = [];
    for (const b of bases) { // (A)
      const list = [{ cand: b, desc: 'own', base: rosterOf(b) }, ...(jumpConcOn ? aiConcGen(b) : []).map((x) => ({ cand: x.cand, desc: x.desc.replace('终选', ''), base: rosterOf(b) }))];
      passAJumpStat.conc += list.length;
      bestA.push(measure(list, J.firstTrials).sort(byScore)[0]);
    }
    const listB = []; // (B)
    for (const a of bestA) for (const x of (jumpCrossOn ? crossBucketGen(a.cand, null) : [])) listB.push({ cand: x.cand, desc: (a.desc === 'own' ? '' : `${a.desc.replace('终选', '')} + `) + x.desc.replace('终选', ''), base: a.base });
    passAJumpStat.cross = listB.length;
    const scB = measure(listB, J.firstTrials).sort(byScore);
    const listC = []; // (C)
    for (const b of scB.slice(0, J.concTop)) for (const x of (jumpConcOn ? aiConcGen(b.cand) : [])) listC.push({ cand: x.cand, desc: `${b.desc} + ${x.desc.replace('终选', '')}`, base: b.base });
    passAJumpStat.conc2 = listC.length;
    let alive = [...bestA, ...scB, ...measure(listC, J.firstTrials)].sort(byScore);
    const seenJ = new Set();
    alive = alive.filter((x) => { const k = raceKey(x.cand); if (seenJ.has(k)) return false; seenJ.add(k); return true; });
    for (const r of J.rounds) alive = measure(alive.slice(0, r.keep), r.trials).sort(byScore);
    const inList = new Set(rankedAll.map((x) => raceKey(x.cand)));
    const inserted = [];
    for (const x of alive.filter((y) => !inList.has(raceKey(y.cand))).slice(0, J.insert)) {
      const rk = evaluate(x.cand, effRankTrials, finalSeed, collectRank);
      x.cand.moves = [...(x.cand.moves || []), `预选跳跃:${x.desc}`];
      const entry = { cand: x.cand, rkEval: rk, rankScore: zeroSRank ? rk.rates.bossA : objectiveScalar(rk, objective, constraints), rankReach: rk.rates.bossReach, lowVal: lowValOfEval(rk), jumped: true };
      rankedAll.push(entry);
      inserted.push({ entry, desc: x.desc, base: x.base, score: Number(x.score.toFixed(3)) });
    }
    rankedAll.sort((a, b) => b.rankScore - a.rankScore || b.rankReach - a.rankReach);
    passAJumpStat.inserted = inserted.map((o) => ({ desc: o.desc, base: o.base, score: o.score, rankScore: Number(o.entry.rankScore.toFixed(3)), rank: rankedAll.indexOf(o.entry) + 1 }));
    // leadOnly (off): take the inserted plans out again unless one of them leads. Tried because a jumped plan below the lead pushes
    // a plan out of the TOP the duel's challengers and the runner-up roster come from (live 5-1 seed 48: two jumped plans at ranks
    // 5 / 6 displaced the roster whose polish had given the final plan, -1.03pp). Measured on 6 maps x 8 seeds it recovered that seed
    // and lost three others where a jumped plan below the lead had helped (live 7-5-3 seed 45 -1.64, big 5-6-1 seed 44 -1.00, live
    // 5-3 seed 47 -0.24): the inserted plans stay.
    passAJumpStat.led = !!rankedAll[0].jumped;
    if (J.leadOnly && !passAJumpStat.led) for (const o of inserted) rankedAll.splice(rankedAll.indexOf(o.entry), 1);
    passAJumpStat.sorties = totalSimSorties - s0J;
  }
  // Wave 114 (PASS_A_TIE; constraints.passANearTie: false = none): the near-ties for the Pass A lead, measured again with the leader
  // on mult x the sample (the same seed: the first trials are the ranking sample's) and re-ranked AMONG THEMSELVES -- they change
  // places only inside the positions the set held. A plan outside the set keeps its place: it was ranked against them on the
  // common ranking sample, and a 4x score is not comparable with a 1x one (a plan measured again regresses to its mean, the
  // others keep their luck: with one mixed sort a fixed-roster 5-1 run lost its #5, the en-route touch plan, from the TOP --
  // verify_wave109a_touch test 9). The flagship-sweep rule holds after it: a rotation that came out above its source without
  // z >= 1.0 (on the larger sample when both have it) goes right below the source.
  if (passATieOn && rankedAll.length > 1 && rankedAll[0].rkEval.trialMetrics) {
    const key = zeroSRank ? 'bossA' : OBJ.metricKeyOf(objective);
    const lead = rankedAll[0];
    const tie = rankedAll.slice(1).filter((x) => x.rkEval.trialMetrics && pairedCompare(lead.rkEval.trialMetrics[key], x.rkEval.trialMetrics[key], true).z > -PASS_A_TIE.zBand).slice(0, PASS_A_TIE.max);
    passATieStat = { tied: tie.length };
    if (tie.length) {
      const n2 = effRankTrials * PASS_A_TIE.mult;
      const set = [lead, ...tie];
      prefetch(set.map((x) => ({ cand: x.cand, trials: n2, seed: finalSeed, collect: true })));
      for (const x of set) {
        const ev = evaluate(x.cand, n2, finalSeed, true);
        x.tieEval = ev;
        x.rankScore = zeroSRank ? ev.rates.bossA : objectiveScalar(ev, objective, constraints);
        x.rankReach = ev.rates.bossReach;
      }
      const pos = set.map((x) => rankedAll.indexOf(x)).sort((a, b) => a - b);
      const ord = set.slice().sort((a, b) => b.rankScore - a.rankScore || b.rankReach - a.rankReach);
      pos.forEach((p, i) => { rankedAll[p] = ord[i]; });
      const src = flagSweepSet.size ? rankedAll.find((x) => x.cand === optimizedElites[0].cand) : null;
      if (src && src.rkEval.trialMetrics) {
        for (const x of ord) {
          if (x === src || !flagSweepSet.has(x.cand) || rankedAll.indexOf(x) > rankedAll.indexOf(src)) continue;
          const z = src.tieEval && x.tieEval ? pairedCompare(src.tieEval.trialMetrics[key], x.tieEval.trialMetrics[key], true).z
            : pairedCompare(src.rkEval.trialMetrics[key], x.rkEval.trialMetrics[key], true).z;
          if (z >= 1.0) continue;
          rankedAll.splice(rankedAll.indexOf(x), 1);
          rankedAll.splice(rankedAll.indexOf(src) + 1, 0, x);
          if (!sweepDemoted.has(x.cand)) { sweepDemoted.add(x.cand); flagSweepDemoted++; }
        }
      }
      passATieStat.trials = n2;
      passATieStat.leadChanged = rankedAll[0] !== lead;
    }
  }
  // Wave 54 (geminireview §36 B): bossA objective -> a plan right below another one moves up when, on the paired ranking
  // sample, its boss A is tied (bossATied) and its boss S is higher with z >= 1.96 (an
  // A-tied but S-dominated plan, e.g. one keeping a useless AACI loadout, no longer ranks above it). Adjacent swaps, repeated
  // until stable (at most n passes).
  let sDominanceSwaps = 0;
  if (objective === 'bossA' && rankedAll.every((x) => x.rkEval.trialMetrics)) {
    for (let pass = 0; pass < rankedAll.length; pass++) {
      let swapped = false;
      for (let i = 0; i + 1 < rankedAll.length; i++) {
        if (bossSDominates(rankedAll[i].rkEval, rankedAll[i + 1].rkEval, tieStrict)) {
          [rankedAll[i], rankedAll[i + 1]] = [rankedAll[i + 1], rankedAll[i]];
          swapped = true;
          sDominanceSwaps++;
        }
      }
      if (!swapped) break;
    }
  }
  // ---- Wave 70: Stage 4 polish of the Pass A leader (POLISH, see stage4ReserveMs) ----
  // (stops short of the time Pass B needs; a cut is an optional-stage truncation: the ranking above stands)
  const passBNeedMs = () => (Math.min(6, rankedAll.length) + 1 + baseExtra) * effFinalTrials * estMsPerSortie() * 1.3 + 350;
  let stage4Polish = null;
  // Wave 98 (geminireview3 §85): the night cut-in loadouts of the battleships / heavy cruisers (nightGunMoves) join this polish
  // in the runs that want the union search but cannot have it -- reach runs, land-based air runs with unionLbas off (§100; every
  // such run before it: live 7-4 with --lbas auto, the review's case, ended here). Where the union runs they are candidates of its polish instead (larger samples) and this
  // polish stays as it was; so it does in a run that asks for no union (constraints.union: false, maxMovesPerElite -- the
  // search before the union, as the tests and the benchmark compare it) and in a union branch's own search.
  // constraints.polishNightGuns: false = neither polish; 'stage4' = this polish whatever follows (tests).
  const unionPlanned = unionWanted && HULL_PROBE_OBJECTIVES.has(objective) && !reachRun && unionLbasOk;
  const polishGunsS4 = !features.isPureASWMap && !constraints._unionBranch
    && (constraints.polishNightGuns === 'stage4' || (constraints.polishNightGuns !== false && unionWanted && !unionPlanned));
  // §92: the polish side groups' context (POLISH_SIDE_GROUPS: the contract) -- one per union pass / Stage 4 race pass
  const sideMemo = {};
  const polishSideCtx = (extra = {}) => ({
    stage: 'stage4', pool, features, mapDef, ENEMIES, hqLevel, gaugePhase, gaugeLeft, constraints, objective, lockOrder, isFixedRoster, lockedIds,
    usable, equipRules, rulesGate, exJoint: !!features.exJoint, curEval: null, memo: sideMemo, trace,
    fleetOk: (ships) => (!compiled || FC.fleetSatisfies(ships, compiled).ok) && holdsLocked(ships) && holdsFixed(ships) && (!fleetLimitPred || fleetLimitPred(ships)),
    exCtx: (cand) => exCtxOfCand(cand, features, mapDef, hqLevel, gaugePhase, gaugeLeft),
    seaCtx: (cand) => seaCtxOfCand(cand, mapDef, hqLevel, pool, gaugePhase, gaugeLeft, features),
    reequip: (cand, j) => equipSingleShipFromPool(cand, j, pool, mapDef, hqLevel, features, gaugePhase, equipRules, gaugeLeft),
    subViews: (fn) => fn(false),
    ...extra,
  });
  // §92: the other side groups join this polish where the night cut-in loadouts do by default -- the union is wanted and cannot
  // follow (constraints._polishSideS4: true = whatever follows, tests); each group's own switch (on) decides as in the union
  const polishSideS4 = !constraints._unionBranch && (constraints._polishSideS4 === true || (unionWanted && !unionPlanned));
  const polishSideMovesS4 = (c, curEval) => {
    const ctx = polishSideCtx({ curEval: curEval || null });
    const out = [];
    for (const g of POLISH_SIDE_GROUPS) if (!g.ownStage4 && g.on(constraints, ctx)) for (const mv of g.gen(c, ctx)) out.push(mv);
    return out;
  };
  // (one plan polished: its race from a temporary extra elite; returns the stats and, when a pass was accepted and the result
  // is legal, the polished plan's ranking entry)
  const stage4PolishOf = (lead) => {
    const pIdx = elites.length; // (a temporary extra elite: its own race seeds, never used in Stage 3)
    elites.push({ cand: cloneCandidate(lead.cand), res: lead.rkEval, score: lead.rankScore });
    deadlineLatch.push(new Map());
    const sortiesBefore = raceSorties;
    let r;
    try {
      r = raceElite(pIdx, POLISH.sortieBudget, true, null, { ownBudget: true, maxPasses: POLISH.maxPasses, deadline: () => hardDeadlineMs - passBNeedMs(), cutTag: 'stage4_polish', traceKey: 'polishRace',
        extraMoves: polishGunsS4 ? (c) => nightGunMoves(c, pool, { exJoint: !!features.exJoint }) : null,
        extraMoves2: polishSideS4 ? polishSideMovesS4 : null });
    } finally {
      elites.pop();
      deadlineLatch.pop();
    }
    const polishSorties = raceSorties - sortiesBefore;
    raceSorties = sortiesBefore; // (stats.stage3Race keeps counting the Stage 3 race only)
    const st = { passes: r.resume.passLog.length, stopped: r.stopped, sorties: polishSorties, accepted: false };
    let entry = null;
    if (r.improved) {
      const pc = r.item.cand;
      const shipsP = pc.slots.map((sl) => sl.ship);
      const legal = (!compiled || FC.fleetSatisfies(shipsP, compiled).ok) && holdsLocked(shipsP) && holdsFixed(shipsP) // (§48, §52)
        && (!lockOrder || shipsP.map((x) => x.rosterId).join(',') === lead.cand.slots.map((sl) => sl.ship.rosterId).join(','))
        && (!fleetLimitPred || fleetLimitPred(shipsP))
        && (!rulesGate || rulesGate(pc));
      if (legal) {
        const rk = evaluate(pc, effRankTrials, finalSeed, collectRank);
        entry = { cand: pc, rkEval: rk, rankScore: zeroSRank ? rk.rates.bossA : objectiveScalar(rk, objective, constraints), rankReach: rk.rates.bossReach, lowVal: lowValOfEval(rk) };
        st.accepted = true;
        st.moves = pc.moves.slice(lead.cand.moves.length);
        st.log = r.resume.passLog;
      } else st.illegal = true;
    }
    return { st, entry };
  };
  if (polishOn && rankedAll.length) {
    const lead = rankedAll[0];
    const a = stage4PolishOf(lead);
    stage4Polish = a.st;
    if (a.entry) rankedAll.unshift(a.entry);
    // Wave 99: the leader grew from a Stage 1 night cut-in start (NG_S1) and no union follows (there the union compares the
    // two polished plans itself). Such a start holds the cut-in from the beginning and so ranks ahead of the plans that
    // would get it from this polish -- which then only the leader had. The best plan of the other starts is polished too
    // and listed right behind the leader, ahead of it when it ranks no lower on the ranking sample.
    // Wave 102 (geminireview3 §86-5): "no lower" in the ranking's own order -- the score, then the reach (an exact tie of both
    // goes to the other starts' plan: the extra start has to pay for itself), and for objective bossA the S-dominance rule
    // (a plan whose boss S is dominated at a tied boss A does not go ahead; one that dominates does). The other starts' plan is
    // the first that is not of low reach (the TOP filter's rule against the leader), else the first.
    if (!unionPlanned && isNightGunPlan(lead.cand)) {
      const lowR = (x) => x.lowVal === 0 || x.lowVal < rankedAll[0].lowVal * 0.3;
      const base = rankedAll.find((x) => !isNightGunPlan(x.cand) && !lowR(x)) || rankedAll.find((x) => !isNightGunPlan(x.cand));
      if (base) {
        const b = stage4PolishOf(base);
        stage4Polish.base = { label: base.cand.label, ...b.st };
        const alt = b.entry || base;
        if (b.entry) rankedAll.splice(1, 0, b.entry);
        const lead0 = rankedAll[0];
        const sDomOk = objective === 'bossA' && !!(alt.rkEval.trialMetrics && lead0.rkEval.trialMetrics);
        const ahead = sDomOk && bossSDominates(lead0.rkEval, alt.rkEval, tieStrict) ? true
          : sDomOk && bossSDominates(alt.rkEval, lead0.rkEval, tieStrict) ? false
            : alt.rankScore > lead0.rankScore || (alt.rankScore === lead0.rankScore && alt.rankReach >= lead0.rankReach);
        if (alt !== lead0 && ahead) {
          rankedAll.splice(rankedAll.indexOf(alt), 1);
          rankedAll.unshift(alt);
          stage4Polish.base.leads = true;
        }
      }
    }
  }
  // TOP filler filter (P3): drop candidates that never reach the boss or reach it < 30% as often as Pass A #1
  const lowReach = (reach, top1Reach) => reach === 0 || reach < top1Reach * 0.3;
  const top1ReachA = rankedAll.length ? rankedAll[0].lowVal : 0;
  const rankedKept = rankedAll.filter((x, i) => i === 0 || !lowReach(x.lowVal, top1ReachA));
  if (trace) {
    trace.stage3 = optimizedElites.map((x) => trItem(x.cand, x.res, { moves: x.cand.moves.slice(), slots: x.cand.slots.map((sl) => ({ r: sl.ship.rosterId, eq: sl.equipIds.slice(), ex: sl.exEquipPoolId })), kill: x.res.rates.bossFlagKill }));
    trace.passA = rankedAll.map((x) => ({ sk: canonicalCompKey(x.cand.slots.map((sl) => sl.ship)), label: x.cand.label, score: x.rankScore, reach: x.rankReach, moves: x.cand.moves.slice() }));
  }
  const filteredLowReachPassA = rankedAll.length - rankedKept.length;
  // At most 2 turn-order/flagship rotations of the same loadout (same ships + same gear per ship) in the TOP 6, so the Stage 4
  // flagship sweep never floods the list with near-duplicates (better-ranked rotation always kept).
  const loadoutKey = (cand) => cand.slots.map((sl) => `${sl.ship.rosterId}[${sl.equipIds.join(',')}]{${sl.exEquipPoolId ?? ''}}`).sort().join('|')
    + `@${cand.defaultFormation}` + (cand.lbas ? `{lb:${cand.lbas.sig}}` : '');
  // Wave 40: one TOP entry per fleet. Unless the roster is fixed (--fix-fleet / --ships / fixedRosterIds / fixedShips: there
  // the TOP is all variants of one fleet by design), a Pass A candidate with the same flagship and the same set of other ships
  // as a better-ranked TOP entry (any order / gear / ex slot / formation / route choices / squadrons) is folded into that
  // entry's `variants` summary instead of taking a TOP slot; the next distinct Pass A candidates refill the list (Pass B still
  // re-evaluates at most 6 plans: no extra evaluation). A ship set gets at most 2 entries (flagship cap, see topFold.js).
  // (constraints._noTopFold: tests only, the pre-Wave-40 TOP)
  const foldTop = !fixedShipsR && !legacyFixed && !constraints._noTopFold;
  const { selected: rankedCands, groups: foldGroups } = TF.selectTop(rankedKept, {
    fold: foldTop,
    foldKeyOf: (x) => TF.foldKey(x.cand.slots.map((sl) => sl.ship.rosterId)),
    // flagship cap: at most 2 entries per ship set (best-ranked + best-ranked other flagship), further rotations fold
    setKeyOf: (x) => TF.setKey(x.cand.slots.map((sl) => sl.ship.rosterId)),
    loadoutKeyOf: (x) => loadoutKey(x.cand),
    max: TOP_MAX,
  });
  if (trace) { // test-only (_trace): the Pass A list the fold was decided on
    trace.topFold = rankedKept.map((x) => ({ ids: x.cand.slots.map((sl) => sl.ship.rosterId), lk: loadoutKey(x.cand), rates: x.rkEval.rates, costPerBossS: x.rkEval.avgCost.costPerBossS }));
  }
  // cand -> variants summary (Pass A ranking sample, the sample the fold was decided on)
  const variantsByCand = new Map();
  if (foldTop) {
    const lowerBetter = !!rs || tpObj; // (Wave 61: tp variants are summarised by their expected sorties to clear)
    const valOf = (ev) => {
      if (rs) return rs.costPerOf(ev);
      if (tpObj) return OBJ.expectedSortiesOf(ev);
      if (isCountT) return OBJ.countMean(ev, objective);
      return ev.rates[OBJ.metricKeyOf(objective)];
    };
    const metric = rs ? rs.objective : OBJ.metricKeyOf(objective);
    // ratio objectives: a variant below the hard target (costPerS minS / cost-count minRate) stays out of the shown range
    const feasibleOf = rs ? (ev) => rs.rateOf(ev) >= rs.minRate && rs.rateOf(ev) > 0 && rs.costPerOf(ev) != null : null;
    const belowMinText = rs ? (rs.belowMinText || (rs.count ? `最低目标速率 ${rs.minRate}` : `S 下限 ${rs.minRate}%`)) : null; // (Wave 61b: tp clear-cost text)
    const viewOf = (c) => TF.planView({
      ships: c.slots.map((sl) => ({
        rosterId: sl.ship.rosterId,
        items: sl.equipIds.map((pid) => (pid != null ? pool[pid] : null)),
        ex: sl.exEquipPoolId != null ? pool[sl.exEquipPoolId] : (sl.ship.exEquip || null),
      })),
      formation: c.defaultFormation,
      nodeFormations: c.nodeFormations,
      routeChoices: runRc ? effRc(c) : null,
      lbasSig: c.lbas ? c.lbas.sig : '',
    });
    for (const { head, variants } of foldGroups) {
      if (!variants.length) continue;
      variantsByCand.set(head.cand, TF.summarize({ view: viewOf(head.cand), ev: head.rkEval }, variants.map((v) => ({ view: viewOf(v.cand), ev: v.rkEval })),
        { valOf, lowerBetter, metric, kind: tpObj && !rs ? 'count' : OBJ.objectiveKind(objective), sample: 'passA', trials: effRankTrials, feasibleOf, belowMinText,
          ...(tpObj ? { metricLabel: rs ? '清空期望综合成本' : '期望清空出击次数' } : {}), // (Wave 61 / 61b)
          showBossS: !targetExcludesBoss,
          // Wave 52: reach targets -> "目标到达" / "每次目标到达综合" (absent otherwise: text unchanged)
          ...(OBJ.hasReachTargets(metricTargets) ? { metricLabel: OBJ.isCostCountObjective(objective) ? `${OBJ.costPerLabelOf(objective, metricTargets)}综合` : `目标${OBJ.nodeTargetNoun(metricTargets)}` } : {}) }));
    }
  }

  // Re-check remaining wall budget ONCE before Pass B so baselineEval and ALL top candidates share identical effFinalTrials!
  {
    const passBRemainMs = hardDeadlineMs - nowMs() - 200;
    const msPerS = estMsPerSortie();
    const passBCount = rankedCands.length + baseExtra;
    const neededPassBMs = passBCount * effFinalTrials * msPerS * 1.15;
    if (passBRemainMs < neededPassBMs) {
      markTruncated('stage4');
      const affordable = Math.floor((Math.max(150, passBRemainMs) / (passBCount * msPerS * 1.15)) / 50) * 50;
      effFinalTrials = Math.max(100, Math.min(effFinalTrials, affordable));
    }
  }

  prefetch([...(templateBaselineCand ? [templateBaselineCand] : []), ...(currentCand ? [currentCand] : []), ...rankedCands.map((x) => x.cand)].map((cand) => ({ cand, trials: effFinalTrials, seed: reportSeed, collect: true })));
  // Evaluate template baseline on the EXACT SAME independent reportSeed for paired Δ ± CI!
  const baselineEval = templateBaselineCand
    ? evaluate(templateBaselineCand, effFinalTrials, reportSeed, true)
    : null;
  const currentEval = currentCand ? evaluate(currentCand, effFinalTrials, reportSeed, true) : null;

  let passBList = rankedCands.map(({ cand }) => ({ cand, deep: evaluate(cand, effFinalTrials, reportSeed, true) }));
  let filteredLowReachPassB = 0;
  if (passBList.length > 1) {
    const lowValOf = lowValOfEval;
    const r1 = lowValOf(passBList[0].deep);
    const keptB = passBList.filter((x, i) => i === 0 || !lowReach(lowValOf(x.deep), r1));
    filteredLowReachPassB = passBList.length - keptB.length;
    passBList = keptB;
  }
  const costArr = (ev) => ev.trialMetrics.compositeCost || ev.trialMetrics.resourceCost;
  // Builds one TOP entry from (cand, evaluation sample). `baseEv` = template baseline evaluated on the SAME seed as `deep`
  // (paired vsBaseline). Re-used after a tie-break promotion to rebuild the two compared entries from the tie-break sample.
  // seed (Wave 27): the sample seed behind the entry's numbers (Pass B report seed or tie-break seed), kept as _seed for
  // --compare-sparkle / --pareto and deleted before returning.
  const buildTopEntry = ({ cand, deep, seed: entrySeed }, baseEv = baselineEval) => {
    const warnings = [];
    const truncDesc = describeTruncation(truncatedStages);
    if (truncatedByWallClock && truncDesc && truncDesc.optionalOnly) {
      // Wave 36: only an optional search was cut (main search and final re-check complete)
      warnings.push(`可选附加搜索因时间预算未完整执行（${truncDesc.names.join('、')}），主搜索与最终复验完整；同一 seed 在更空闲的机器上结果可能略有不同。`);
    } else if (truncatedByWallClock) {
      if (effFinalTrials < 1000) {
        const halfW = Math.round(98 / Math.sqrt(Math.max(1, effFinalTrials)));
        warnings.push(`受时间预算上限提前收敛（实际复验 ${effFinalTrials} 次，95% 区间半宽约 ±${halfW}pp，TOP 方案间排序差异不可靠），如需完整精搜请适当增大预算或错峰并发（结果依赖机器负载：命令行可用 --max-wall 0 取消墙钟上限，或在机器空闲时重试）。`);
      } else {
        warnings.push(`受时间预算上限提前收敛（实际复验 ${effFinalTrials} 次），如需完整精搜可适当增大预算或错峰并发（结果依赖机器负载：命令行可用 --max-wall 0 取消墙钟上限，或在机器空闲时重试）。`);
      }
      if (templateBaselineCut) warnings.push(templateBaselineCutText(templateBaselineCut)); // Wave 36
    }
    const usesVanguard = cand.defaultFormation === 6 || Object.values(cand.nodeFormations || {}).includes(6);
    if (usesVanguard) {
      warnings.push('使用了警戒阵：日常图非活动期游戏内不可选（仅限时活动期间可用）。');
    }
    if (mapDef.hasPhases) { // Phase D (E8): was the literal list 1-5 / 1-6 / 3-5 / 7-2-1 / 7-2-2
      const phaseZh = ({ pre: '磨血(pre)', final: '斩杀(final)', post: '斩杀后(post)', all: '全部编成(all)' }[gaugePhase] || gaugePhase)
        + (gaugeLeft != null ? `（剩余击沉 ${gaugeLeft}）` : ''); // Wave 33d
      // Phase D3: EO maps keep the original text; other maps with gauge phases (7-2, 4-5 is EO, 5-4, 7-3, 7-4 ...) get a neutral one
      // Wave 62: phaseOnlyGains (1-6): the phase sets only the goal's resource reward, not the enemy pools
      warnings.push(mapDef.phaseOnlyGains
        ? `${mapDef.isEO ? 'EO 图' : '本海域'}当前按 ${phaseZh} 阶段计算终点资源收益（敌方编成只按司令部 Lv${hqLevel} 筛选，与阶段无关），可按需切换阶段模拟。`
        : mapDef.isEO
          ? `EO 图当前按 ${phaseZh} 阶段 & 司令部 Lv${hqLevel} 筛选敌方编成，可按需切换阶段模拟。`
          : `本海域有血条阶段，当前按 ${phaseZh} 阶段 & 司令部 Lv${hqLevel} 筛选敌方编成，可按需切换阶段模拟。`);
    }
    if (isCountT && OBJ.countMean(deep, objective) === 0) {
      warnings.push(`目标期望为 0：当前方案到不了 ${OBJ.targetSpecText(metricTargets, mapDef)} 或无法取得要求评价/击沉。`);
    }
    // Wave 61b: transport objectives -- a plan that never delivers TP cannot empty the gauge (infinite sorties / cost; ranked last)
    if (tpObj && OBJ.expectedSortiesOf(deep) == null) warnings.push('该方案从未运输成功（未到达揚陆点或 Boss 未取得 A 胜以上），无法清空运输血条（期望出击次数 / 清空成本为无穷）。');
    if (targetExcludesBoss) {
      // (count objective without the boss node: boss reach says nothing about the target)
    } else if (deep.rates.bossReach === 0) {
      warnings.push('Boss 到达率为 0%：当前方案无法满足该海域带路或索敌条件。');
    } else if (deep.rates.bossReach < 20) {
      warnings.push(`Boss 到达率偏低 (${deep.rates.bossReach}%)，请检查带路/索敌条件。`);
    }
    const expShipNames = cand.slots.map((sl) => sl.ship).filter((s) => s.inExpedition).map((s) => s.name);
    if (expShipNames.length) {
      warnings.push(`舰队包含远征中舰娘（${expShipNames.join('、')}），出击前需先召回/等远征结束。`);
    }
    const dockShipNames = cand.slots.map((sl) => sl.ship).filter((s) => s.inDock).map((s) => s.name);
    if (dockShipNames.length) {
      warnings.push(`舰队包含入渠修理中舰娘（${dockShipNames.join('、')}），出击前需先完成入渠或使用修复桶。`);
    }
    // Wave 26: fixed-roster exemptions (expedition / dock already have their own lines above)
    if (fixedR) for (const ex of fixedR.exemptions) if (!/远征中|入渠中/.test(ex)) warnings.push(ex);
    // ratio objectives: below the feasibility rate (costPerS: minS %; Wave 31 cost-count: minRate per sortie)
    const minSThreshold = rs ? rs.minRate : null;
    const belowMinS = minSThreshold != null && rs.rateOf(deep) < minSThreshold;
    if (belowMinS) {
      warnings.push(rs.belowMinWarning ? rs.belowMinWarning(deep) : rs.count // (Wave 61b: clear-cost floor maxSorties)
        ? `未达到最低目标速率门槛 (${OBJ.fmtCount(rs.rateOf(deep))} < ${minSThreshold} ${OBJ.COUNT_UNIT[objective]}，--min-rate)，成本对比仅供参考。`
        : `未达到最低 S 胜率门槛 (${deep.rates.bossS}% < ${minSThreshold}%)，成本对比仅供参考。`);
    }
    // HQ-window fallback to wiki equal weights changes the simulated enemy mix. Not pushed into `warnings` (audit18 P3-1):
    // result.empiricalCompNotice (cleanResult below) is already displayed separately by cli.js printResult and
    // public/index.html renderResultBlock (compNoticeHtml); pushing it here showed the same notice twice.
    let vsBaseline = null;
    if (baseEv && isCostCount) {
      // Wave 31: cost-count objective -> metric / delta / CI / z describe cost per target unit (paired 1-DoF linearized test,
      // z > 0 = candidate cheaper per unit); the count difference is delta / ci95 / zCount, the boss S difference deltaSPct.
      const cmpN = pairedCompare(baseEv.trialMetrics[rs.key], deep.trialMetrics[rs.key], true);
      const cmpS = pairedCompare(baseEv.trialMetrics.bossS, deep.trialMetrics.bossS, true);
      const costCmp = pairedCompare(baseEv.trialMetrics.compositeCost, deep.trialMetrics.compositeCost, false);
      const baseCP = rs.costPerOf(baseEv);
      const curCP = rs.costPerOf(deep);
      const lin = pairedLinearizedCostRatio(costArr(baseEv), baseEv.trialMetrics[rs.key], costArr(deep), deep.trialMetrics[rs.key]);
      // (identical samples, e.g. the baseline plan itself: se = 0 -> delta 0 / z 0 instead of undefined)
      const linOk = lin.rBase != null && baseCP != null && curCP != null;
      vsBaseline = {
        metric: objective,
        kind: 'costCount',
        baselineLabel: templateBaselineLabel,
        baselineRate: null,
        baselineValue: OBJ.countMean(baseEv, objective),
        baselineUnreachable: false,
        baselineZero: OBJ.countMean(baseEv, objective) === 0,
        deltaPct: null,
        ci95Pct: null,
        // z > 0 = candidate cheaper per target unit; null = undefined (baseline without target units / zero variance)
        z: linOk ? zLinOrNull(lin) : null,
        baselineCostPer: baseCP,
        costPer: curCP,
        deltaCostPer: linOk ? Number((-lin.diffRatio).toFixed(1)) : null,
        ci95CostPer: linOk ? Number((1.96 * lin.se).toFixed(1)) : null,
        costPerZ: linOk ? zLinOrNull(lin) : null,
        delta: Number(cmpN.meanDiff.toFixed(3)),
        ci95: Number(cmpN.ci95.toFixed(3)),
        // a baseline without any target unit makes the paired count z meaningless (z in the hundreds): n.a. (null)
        zCount: OBJ.countMean(baseEv, objective) === 0 ? null : zOrNull(cmpN),
        deltaSPct: Number((cmpS.meanDiff * 100).toFixed(1)),
        ci95SPct: Number((cmpS.ci95 * 100).toFixed(1)),
        zS: zOrNull(cmpS),
        sortieCostSaving: Number(costCmp.meanDiff.toFixed(1)),
        sortieCostDelta: Number((-costCmp.meanDiff).toFixed(1)),
        sortieCostCi95: Number(costCmp.ci95.toFixed(1)),
        sortieCostZ: zOrNull(costCmp),
        sortieCostDeltaZ: zOrNull(costCmp) != null ? Number((-costCmp.z).toFixed(2)) : null,
      };
    } else if (baseEv && isCount) {
      // Wave 28: count objective -> paired difference in count per sortie (deltaPct / ci95Pct null on purpose)
      const mKey = OBJ.metricKeyOf(objective);
      const cmp = pairedCompare(baseEv.trialMetrics[mKey], deep.trialMetrics[mKey], true);
      const cmpS = pairedCompare(baseEv.trialMetrics.bossS, deep.trialMetrics.bossS, true);
      vsBaseline = {
        metric: mKey,
        kind: 'count',
        baselineLabel: templateBaselineLabel,
        baselineRate: null,
        baselineValue: OBJ.countMean(baseEv, objective),
        baselineUnreachable: false,
        baselineZero: OBJ.countMean(baseEv, objective) === 0,
        delta: Number(cmp.meanDiff.toFixed(3)),
        ci95: Number(cmp.ci95.toFixed(3)),
        deltaPct: null,
        ci95Pct: null,
        z: Number(cmp.z.toFixed(2)),
        deltaSPct: Number((cmpS.meanDiff * 100).toFixed(1)),
        ci95SPct: Number((cmpS.ci95 * 100).toFixed(1)),
        zS: Number(cmpS.z.toFixed(2)),
      };
    } else if (baseEv) {
      const mKey = OBJ.metricKeyOf(objective);
      const cmp = pairedCompare(baseEv.trialMetrics[mKey], deep.trialMetrics[mKey], true);
      const baselineUnreachable = baseEv.rates.bossReach === 0;
      if (baselineUnreachable) {
        warnings.push('注：预设模板基线在本图 Boss 到达率为 0%，相对基线提升仅供参考。');
      }
      const costCmp = objective === 'costPerS'
        ? pairedCompare(baseEv.trialMetrics.compositeCost, deep.trialMetrics.compositeCost, false)
        : null;
      const baseCostPerS = baseEv.avgCost.costPerBossS;
      const curCostPerS = deep.avgCost.costPerBossS;
      // costPerS objective (P2-25): metric / delta / CI / z all describe cost-per-S (paired 1-DoF linearized test, z > 0 = candidate
      // cheaper); the S-rate difference moves to deltaSPct / ci95SPct / zS. Other objectives keep deltaPct = metric difference.
      const isCost = objective === 'costPerS';
      const lin = isCost ? pairedLinearizedCostPerS(costArr(baseEv), baseEv.trialMetrics.bossS, costArr(deep), deep.trialMetrics.bossS) : null;
      const linOk = !!lin && lin.se > 0 && baseCostPerS != null && curCostPerS != null;
      vsBaseline = {
        metric: isCost ? 'costPerS' : mKey,
        baselineLabel: templateBaselineLabel,
        baselineRate: baseEv.rates[mKey],
        baselineUnreachable,
        deltaPct: isCost ? null : Number((cmp.meanDiff * 100).toFixed(1)),
        ci95Pct: isCost ? null : Number((cmp.ci95 * 100).toFixed(1)),
        z: isCost ? (linOk ? Number(lin.z.toFixed(2)) : null) : Number(cmp.z.toFixed(2)),
        deltaSPct: Number((cmp.meanDiff * 100).toFixed(1)),
        ci95SPct: Number((cmp.ci95 * 100).toFixed(1)),
        zS: Number(cmp.z.toFixed(2)),
        baselineCostPerS: baseCostPerS,
        costPerS: curCostPerS,
        deltaCostPerS: (baseCostPerS != null && curCostPerS != null) ? (curCostPerS - baseCostPerS) : null,
        ci95CostPerS: linOk ? Math.round(1.96 * lin.se) : null,
        costPerSZ: linOk ? Number(lin.z.toFixed(2)) : null,
        // Paired per-sortie composite cost comparison (aligned signs!):
        // sortieCostSaving > 0 & sortieCostZ > 0 BOTH mean candidate is cheaper than baseline;
        // sortieCostDelta = -sortieCostSaving (negative = cheaper, matches sortieCostDeltaZ = -sortieCostZ).
        sortieCostSaving: costCmp ? Number(costCmp.meanDiff.toFixed(1)) : null,
        sortieCostDelta: costCmp ? Number((-costCmp.meanDiff).toFixed(1)) : null,
        sortieCostCi95: costCmp ? Number(costCmp.ci95.toFixed(1)) : null,
        sortieCostZ: costCmp ? Number(costCmp.z.toFixed(2)) : null,
        sortieCostDeltaZ: costCmp ? Number((-costCmp.z).toFixed(2)) : null,
      };
    }

    // Wave 61: objective 'tp' -> the expected sorties behind the tpScore difference (the rate is gauge clears per 100 sorties)
    if (tpObj && vsBaseline) { vsBaseline.expectedSorties = OBJ.expectedSortiesOf(deep); vsBaseline.baselineExpectedSorties = OBJ.expectedSortiesOf(baseEv); }
    // Strip heavy typed arrays before returning JSON-friendly object
    const cleanResult = { ...deep };
    delete cleanResult.trialMetrics;

    const shipsOut = cand.slots.map((sl, idx) => {
      const eqs = sl.equipIds.map((pid) => (pid != null ? pool[pid] : null));
      const ex = sl.exEquipPoolId != null
        ? pool[sl.exEquipPoolId]
        : (sl.ship.exEquip && !pool.some((e) => e.id === sl.ship.exEquip.id) ? sl.ship.exEquip : null);
      return {
        slot: idx + 1,
        rosterId: sl.ship.rosterId,
        name: sl.ship.name,
        typeName: sl.ship.typeName,
        lv: sl.ship.lv,
        inExpedition: !!sl.ship.inExpedition,
        inDock: !!sl.ship.inDock,
        equips: eqs.map((e) => (e ? `${e.name}${e.lv ? ' ★' + e.lv : ''}${e.alv ? ' 熟练' + e.alv : ''}` : '(空)')),
        equipItems: eqs.map((e) => (e ? { id: e.id, name: e.name, lv: e.lv || 0, alv: e.alv || 0 } : null)),
        exEquip: ex ? `${ex.name}${ex.lv ? ' ★' + ex.lv : ''}` : null,
        exEquipItem: ex ? { id: ex.id, name: ex.name, lv: ex.lv || 0, alv: ex.alv || 0 } : null,
        exEquipAdded: !!sl.exEquipAdded,
      };
    });

    const nodeFormsText = Object.entries(cand.nodeFormations || {})
      .filter(([, f]) => f && f !== cand.defaultFormation)
      .map(([n, f]) => `${n}:${FORMATIONS[f]?.name || f}`);

    return {
      label: `${summarizeCompLabel(cand.slots.map((s) => s.ship))}${nodeFormsText.length ? ' [' + nodeFormsText.join(' ') + ']' : ''}`,
      archLabel: summarizeCompLabel(cand.slots.map((s) => s.ship)),
      profName: cand.moves.length ? `全局寻优(${cand.moves.length}步微调)` : '全局寻优',
      formation: cand.defaultFormation,
      nodeFormations: cand.nodeFormations,
      ...(runRc ? { routeChoices: effRc(cand) } : {}), // Phase D (E1): branch choices of this plan
      bossFormation: (features.bossNode && cand.nodeFormations[features.bossNode]) || cand.defaultFormation,
      specialAttack: describeTouchPlan(candShipsWithGear(cand, pool, features.exJoint), { defaultFormation: cand.defaultFormation, nodeFormations: cand.nodeFormations, bossNode: features.bossNode }),
      moves: cand.moves,
      belowMinS,
      warnings,
      vsBaseline,
      ships: shipsOut,
      ...(() => { // Wave 42 (Part B): 工作艦 anchorage-repair note (fleets with an AR only)
        const note = EA.anchorageRepairNote(cand.slots.map((sl) => ({ stype: sl.ship.stype, masterId: sl.ship.masterId, rootId: sl.ship.rootId, name: sl.ship.name, equips: sl.equipIds.map((pid) => (pid != null ? pool[pid] : null)) })));
        return note ? { auxNote: note } : {};
      })(),
      result: cleanResult,
      ...(cand.lbas ? { lbas: LP.describe(lbasCtx, cand.lbas, deep.lbas) } : {}), // Phase L (L45 contract)
      ...(supportCtx ? { support: SPP.describe(supportCtx, supportPlanOf(cand), deep.support) } : {}), // Wave 104
      _trialMetrics: deep.trialMetrics,
      _deep: deep,
      _cand: cand,
      _seed: entrySeed,
    };
  };
  const top = passBList.map((x) => buildTopEntry({ ...x, seed: reportSeed }));

  // Preserve rankingSeed order (do NOT re-sort on reportSeed, preventing Winner's Curse!)
  // Compare #2..#6 against #1 on the independent reportSeed CRN sample to flag statistically indistinguishable tiers.
  // Omit vsTop1 when effFinalTrials < 1000 (95% CI half-width is ±4-10pp, making pairwise TOP ordering conclusions noisy).
  const vsKey = OBJ.metricKeyOf(objective);
  const fillVsTop1 = () => {
    if (top.length <= 1) return;
    if (effFinalTrials >= 1000) {
      for (let i = 1; i < top.length; i++) {
        const di = top[i]._deep;
        // (geminireview2 §50) a union-promoted #1 was chosen on samples of its own (never the report or tie-break seed), so an
        // entry reported from another sample (the tie-break seed) is compared with #1 re-evaluated on that seed: paired CRN
        // instead of two independent samples. (A tie-break winner #1 keeps the independent comparison: its report-seed numbers
        // carry the selection that promoted it.)
        const t1 = top[0].unionPromoted && top[i]._seed !== top[0]._seed ? evaluate(top[0]._cand, effFinalTrials, top[i]._seed, true) : top[0]._deep;
        const cmp = pairedCompare(t1.trialMetrics[vsKey], di.trialMetrics[vsKey], true);
        if (isCostCount) {
          // Wave 31: cost per target unit vs #1 (delta = candidate - #1, exact ratio difference of the delta-method test)
          const lin = pairedLinearizedCostRatio(costArr(t1), t1.trialMetrics[rs.key], costArr(di), di.trialMetrics[rs.key]);
          const ok = lin.se > 0 && rs.costPerOf(t1) != null && rs.costPerOf(di) != null;
          top[i].vsTop1 = OBJ.buildVsTop1CostCount(objective, ok ? { delta: -lin.diffRatio, se: lin.se, z: lin.z } : null, cmp,
            { feasible: rs.rateOf(di) >= rs.minRate && rs.rateOf(di) > 0 });
          if (tpObj) { top[i].vsTop1.expectedSorties = OBJ.expectedSortiesOf(di); top[i].vsTop1.top1ExpectedSorties = OBJ.expectedSortiesOf(t1); } // (Wave 61b)
        } else if (objective === 'costPerS') {
          const lin = pairedLinearizedCostPerS(costArr(t1), t1.trialMetrics.bossS, costArr(di), di.trialMetrics.bossS);
          const ok = lin.se > 0 && t1.avgCost.costPerBossS != null && di.avgCost.costPerBossS != null;
          top[i].vsTop1 = buildVsTop1CostPerS(ok ? { delta: di.avgCost.costPerBossS - t1.avgCost.costPerBossS, se: lin.se, z: lin.z } : null, cmp);
        } else {
          top[i].vsTop1 = buildVsTop1(vsKey, cmp, OBJ.objectiveKind(objective));
          if (tpObj) { top[i].vsTop1.expectedSorties = OBJ.expectedSortiesOf(di); top[i].vsTop1.top1ExpectedSorties = OBJ.expectedSortiesOf(t1); } // (Wave 61)
        }
      }
    } else {
      for (let i = 1; i < top.length; i++) top[i].vsTop1 = null;
    }
  };
  fillVsTop1();

  // Pass B significant reversal (P3): when a candidate is significantly better than #1 on the report sample, run a third
  // independent tie-break sample (same trials) for both; the tie-break winner (by objective) becomes #1 and is recorded.
  // Wave 54: promotion of an S-dominance challenger on the tie-break sample (see below)
  const sTiePromoted = (tA, tB) => tB.rates.bossS > tA.rates.bossS && bossATied(tA, tB, tieStrict);
  let reorderedByTiebreak = null;
  let tiebreakCands = null; // Wave 27 --pareto: candidates whose report sample took part in the tie-break decision
  if (top.length > 1 && effFinalTrials >= 1000) {
    let chal = -1;
    for (let i = 1; i < top.length; i++) {
      if (top[i].vsTop1 && top[i].vsTop1.better && (chal < 0 || top[i].vsTop1.z > top[chal].vsTop1.z)) chal = i;
    }
    // Wave 54 (geminireview §36 B): bossA objective without a significantly better challenger -> an S-dominance challenger:
    // boss A tied with #1 on the report sample (bossATied) and boss S higher with z >= 1.96 (largest z first). The tie-break
    // sample then settles it: promoted when S is higher there and boss A is still tied.
    let sTie = false;
    if (chal < 0 && objective === 'bossA') {
      let bestZ = -Infinity;
      const t1 = top[0]._deep;
      for (let i = 1; i < top.length; i++) {
        const di = top[i]._deep;
        if (!bossSDominates(t1, di, tieStrict)) continue;
        const sc = pairedCompare(t1.trialMetrics.bossS, di.trialMetrics.bossS, true);
        if (sc.z > bestZ) { bestZ = sc.z; chal = i; }
      }
      sTie = chal > 0;
    }
    if (chal > 0) {
      const tiebreakSeed = (seed ^ 0x6a09e667) >>> 0;
      tiebreakCands = [top[0]._cand, top[chal]._cand];
      prefetch([top[0]._cand, top[chal]._cand, ...(baselineEval ? [templateBaselineCand] : [])].map((cand) => ({ cand, trials: effFinalTrials, seed: tiebreakSeed, collect: true })));
      const tA = evaluate(top[0]._cand, effFinalTrials, tiebreakSeed, true);
      const tB = evaluate(top[chal]._cand, effFinalTrials, tiebreakSeed, true);
      const tcmp = pairedCompare(tA.trialMetrics[vsKey], tB.trialMetrics[vsKey], true);
      const scA = objectiveScalar(tA, objective, constraints);
      const scB = objectiveScalar(tB, objective, constraints);
      reorderedByTiebreak = {
        challengerRank: chal + 1,
        challengerLabel: top[chal].label,
        previousTop1Label: top[0].label,
        tiebreakSeed,
        tiebreakTrials: effFinalTrials,
        metric: rs ? rs.objective : vsKey, // ratio objectives: the objective name (costPerS as before)
        top1Score: Number(scA.toFixed(2)),
        challengerScore: Number(scB.toFixed(2)),
        deltaPct: isCountLike ? null : Number((tcmp.meanDiff * 100).toFixed(1)),
        ci95Pct: isCountLike ? null : Number((tcmp.ci95 * 100).toFixed(1)),
        ...(isCountLike ? { kind: isCostCount ? 'costCount' : 'count', delta: Number(tcmp.meanDiff.toFixed(3)), ci95: Number(tcmp.ci95.toFixed(3)) } : {}),
        z: Number(tcmp.z.toFixed(2)),
        // Wave 31: cost-count -> the tie-break sample's cost per target unit (challenger - #1; z > 0 = challenger cheaper)
        ...(isCostCount ? (() => {
          const lin = pairedLinearizedCostRatio(costArr(tA), tA.trialMetrics[rs.key], costArr(tB), tB.trialMetrics[rs.key]);
          const ok = lin.se > 0 && rs.costPerOf(tA) != null && rs.costPerOf(tB) != null;
          return { deltaCostPer: ok ? Number((-lin.diffRatio).toFixed(1)) : null, ci95CostPer: ok ? Number((1.96 * lin.se).toFixed(1)) : null, costPerZ: ok ? zLinOrNull(lin) : null, zCount: zOrNull(tcmp) };
        })() : {}),
        // Promotion rule (shared with template mode, audit18 P3-3): the entry gate is already a significant Pass B reversal
        // (vsTop1.better: z >= 1.96 on an independent sample); the tie-break is a third, selection-free sample used only to
        // settle the direction, so the point estimate decides. Requiring z >= 1.96 a second time would keep a Pass A #1
        // that one independent sample already shows to be significantly worse whenever the true gap is moderate.
        // Wave 54: an S-dominance challenger (bossA objective) -> boss S higher on the tie-break sample and boss A still tied
        promoted: sTie ? sTiePromoted(tA, tB) : scB > scA,
        ...(sTie ? { kind: 'bossSTieBreak', bossS: { top1: tA.rates.bossS, challenger: tB.rates.bossS } } : {}),
      };
      if (reorderedByTiebreak.promoted) {
        // audit18 P3-3: the challenger was picked BECAUSE it looked significantly better on Pass B, so its Pass B numbers
        // carry selection bias. After promotion both compared entries (new #1 and the demoted old #1) are rebuilt from the
        // independent tie-break sample (rates / cost / warnings / vsBaseline, with the baseline re-evaluated on the same
        // tie-break seed so vsBaseline stays CRN-paired) and flagged reportedFromTiebreak. vsTop1 of the demoted entry is
        // then paired on the tie-break seed; #3+ keep their Pass B sample, so their vsTop1 compares two independent
        // samples (the paired-difference variance then equals var(A)+var(B): still valid, only less powerful).
        const baseT = baselineEval ? evaluate(templateBaselineCand, effFinalTrials, tiebreakSeed, true) : null;
        const winner = buildTopEntry({ cand: top[chal]._cand, deep: tB, seed: tiebreakSeed }, baseT);
        const demoted = buildTopEntry({ cand: top[0]._cand, deep: tA, seed: tiebreakSeed }, baseT);
        winner.reorderedByTiebreak = reorderedByTiebreak;
        winner.reportedFromTiebreak = true;
        demoted.reportedFromTiebreak = true;
        top.splice(chal, 1);
        top[0] = demoted;
        top.unshift(winner);
        fillVsTop1();
      }
    }
  }
  // ---- Wave 75: union search + precise final selection (UNION) ----
  let unionStats = null;
  const unionOn = unionPlanned && !constraints._unionBranch && top.length > 0 && effFinalTrials >= 1000;
  if (unionOn) {
    const tU0 = nowMs();
    const sU0 = totalSimSorties;
    const metricKey = OBJ.metricKeyOf(objective);
    const sigOf = (c) => candidateSignature(c, pool, runRc);
    const byIdU = new Map(port.ships.map((s) => [s.rosterId, s]));
    const deser = (c) => ({
      slots: c.slots.map((sl) => ({ ship: byIdU.get(sl.rosterId), equipIds: sl.equipIds.slice(), exEquipPoolId: sl.exEquipPoolId != null ? sl.exEquipPoolId : null, exEquipAdded: !!sl.exEquipAdded })),
      defaultFormation: c.defaultFormation,
      nodeFormations: { ...(c.nodeFormations || {}) },
      label: c.label,
      moves: (c.moves || []).slice(),
      ...(c.routeChoices ? { routeChoices: { ...c.routeChoices } } : {}),
      ...(c.lbas && lbasCtx && Array.isArray(c.lbas.squadrons) ? { lbas: LP.makeLbas(lbasCtx, c.lbas.squadrons) } : {}), // (§100)
      ...(c.supportMode ? { supportMode: c.supportMode } : {}), ...(c.supportTier ? { supportTier: c.supportTier } : {}), ...(c.supportOrder ? { supportOrder: c.supportOrder } : {}),
    });
    const branchesOut = [];
    let unionDropped = 0;
    const challengers = []; // { cand, src }
    const seenSig = new Set([sigOf(top[0]._cand)]);
    const addChallenger = (cand, src) => {
      if (!cand || cand.slots.some((sl) => !sl.ship)) return;
      if (rulesGate && !rulesGate(cand)) return;
      const shipsC = cand.slots.map((sl) => sl.ship); // (§48: the Stage 4 gates -- task constraints, must-include ships, sortie limits)
      if ((compiled && !FC.fleetSatisfies(shipsC, compiled).ok) || !holdsLocked(shipsC) || !holdsFixed(shipsC) || (fleetLimitPred && !fleetLimitPred(shipsC))) { unionDropped++; return; } // (§52: + legacy fixedShips)
      const k = sigOf(cand);
      if (seenSig.has(k)) return;
      seenSig.add(k);
      challengers.push({ cand, src });
    };
    for (let i = 1; i < top.length; i++) addChallenger(top[i]._cand, 'top');
    // Wave 111b (§94 root-cause study, proposal 4; constraints.unionLineageDuel: false = none): the best Pass A plan of the #1's ship
    // set with another loadout (not a flagship / order rotation of #1's loadout) within second.margin of the Pass A leader joins
    // the duel. The TOP fold keeps one entry per fleet, so another Stage 3 start's plan of the same six ships never met the
    // incumbent -- live 5-4 (Wave 111): two starts tied at 41.3 in Pass A and only one of them went on. Duel only: it replaces the
    // incumbent through the same screen and gate as every challenger.
    if (constraints.unionLineageDuel !== false && rankedKept.length > 1 && ['bossS', 'bossA', 'bossFlagKill', 'nodeS'].includes(objective)) { // (rate objectives: rankScore in %)
      const set0 = TF.setKey(top[0]._cand.slots.map((sl) => sl.ship.rosterId));
      const lk0 = loadoutKey(top[0]._cand).replace(/@.*$/, '');
      const lead = rankedKept[0].rankScore;
      const lin = rankedKept.find((x) => x.cand !== top[0]._cand && TF.setKey(x.cand.slots.map((sl) => sl.ship.rosterId)) === set0
        && loadoutKey(x.cand).replace(/@.*$/, '') !== lk0 && Number.isFinite(x.rankScore) && x.rankScore >= lead - 100 * UNION.second.margin);
      if (lin) addChallenger(lin.cand, 'lineage');
    }
    // branches: independent full searches, each with at most the time this search took (else skipped)
    const sigNow = poolSigOf(pool);
    const mainMs = nowMs() - tStart;
    // (Wave 79: on a boss-sub, non-pure anti-sub map with the flipped pool order the branch keeps the main seed -- it is then the
    // other pool order's search, so the duel keeps the old order's plan when that one is significantly better)
    const mixedFlip = UNION.mixedPoolFlip && constraints.unionMixedFlip !== false && isASWBossMap && !features.isPureASWMap;
    // Wave 84: the branch -- a second full search on another seed -- is no longer run by default. It was the cover for the
    // search's own instability (the two searches ended 1~4pp apart and the duel kept the better one); with keyed combat streams,
    // the air levels, the larger samples before the cuts and the neighbourhood polish the main search won every duel of the
    // fixture's unstable maps, at half the sorties. That includes the flipped pool order of a boss-sub, non-pure anti-sub map
    // (Wave 79; another configuration rather than another draw): with the polish on top a run there took 1.7~2x the sorties of
    // the pre-84 default (live 7-4 8.0M vs 4.6M), past the time the user accepts, and without it the four live maps of that kind
    // are level with or above the pre-84 default (7-4 +0.09, 5-5 +0.34, 7-1 -0.10, 7-2-1 +0.85pp) at its cost; with it 7-4 is
    // +1.82. constraints.unionBranch: true = the second search on every map as before, 'mixed' = on those maps only.
    // Wave 85: that +1.82 was not the other pool order's ships -- both searches fielded the same six ships in the same order
    // with the same formations; the second one happened to reach a searchlight before an anti-air cut-in kit took the slots.
    // The polish's night-auxiliary candidates (nightAuxMoves) give the single search more than the branch did, at +7% sorties
    // instead of +100% (live, paired with the pre-84 default: 7-4 +2.73, 4-4 +2.09, 7-2-1 +1.04, 7-1 -0.02, 5-5 +0.34pp boss
    // S), so the branch stays off on every map.
    const branchOn = constraints.unionBranch === true || (constraints.unionBranch === 'mixed' && mixedFlip);
    for (const br of (branchOn ? UNION.branches : [])) {
      if (hardDeadlineMs - nowMs() < 1.2 * mainMs + 5000) { branchesOut.push({ name: br.name, skipped: 'time' }); markTruncated('union_branch'); continue; }
      const brSeed = mixedFlip && UNION.mixedFlipSameSeed && constraints.unionMixedSameSeed !== false ? seed : (seed ^ br.seedXor) >>> 0;
      const tB0 = nowMs();
      let sub = null;
      try {
        sub = optimizeGlobalForMapImpl(mapId, port, {
          ...constraints, seed: brSeed, hullProbe: true, union: false, _unionBranch: true, _exportCands: true,
          // (Wave 79, geminireview2 §57: on a boss-sub, non-pure anti-sub map the branch ranks the hulls the other way -- the
          // precise duel then keeps whichever pool order gives the significantly better plan)
          ...(mixedFlip ? { mixedSubPoolScore: mixedPoolMode === 'hybrid' ? 'asw' : 'hybrid' } : {}),
          // (geminireview2 §49: no wall cap -> hardDeadlineMs = Infinity, which the constraint check rejects; the branch then
          // inherits _cliWallCapMs: Infinity and runs without a cap too)
          deadlineMs: Number.isFinite(hardDeadlineMs) ? hardDeadlineMs : undefined, speedScale: false, _trace: null, _evalCands: undefined,
        });
      } catch (e) { branchesOut.push({ name: br.name, error: String(e && e.message || e).slice(0, 120) }); continue; }
      if (!sub || !sub._export || sub._export.poolSig !== sigNow) { branchesOut.push({ name: br.name, error: 'pool' }); continue; }
      for (const c of sub._export.top.slice(0, UNION.perBranch)) addChallenger(deser(c), br.name);
      totalSimSorties += sub.stats.totalSimSorties || 0;
      branchesOut.push({ name: br.name, seed: brSeed, ...(mixedFlip ? { mixedSubPoolScore: mixedPoolMode === 'hybrid' ? 'asw' : 'hybrid' } : {}), ms: Math.round(nowMs() - tB0), sorties: sub.stats.totalSimSorties || 0,
        top1: sub.top[0] ? sub.top[0].label : null, truncated: (sub.stats.truncatedStages || []).slice(), ...(sub.stats.hullProbe ? { hullVariants: sub.stats.hullProbe.variants.length } : {}) });
    }
    // precise duel: screen every challenger with the incumbent on one fresh sample, confirm the best on a second one
    const seedS = (seed ^ 0x51ed270b) >>> 0;
    const seedC = (seed ^ 0x2545f491) >>> 0;
    const metricOf = (cand, trials, sd) => evaluate(cand, trials, sd, true).trialMetrics[metricKey];
    // (geminireview2 §54) --s-guard (bossA): a promotion is a step like Stage 3's -> the confirmation sample's boss S must be
    // non-inferior (sGuardBlocks); a blocked candidate is skipped for the next confirmed one (the race's rule)
    let unionGuardBlocked = 0;
    const pickAccepted = (inc, conf, sd, anyPassing = false) => unionAccept(conf, UNION.zAccept, sGuardOn ? (x) => {
      const b = sGuardBlocks(evaluate(inc, UNION.confirmTrials, sd, true), evaluate(x.cand, UNION.confirmTrials, sd, true), objective, constraints);
      if (b) { sGuardStats.blocked++; unionGuardBlocked++; }
      return b;
    } : null, anyPassing);
    const duel = (inc, list, sdS, sdC, screenTrials, keep) => {
      prefetch([inc, ...list.map((x) => x.cand)].map((cand) => ({ cand, trials: screenTrials, seed: sdS, collect: true })));
      const base = metricOf(inc, screenTrials, sdS);
      const screen = list.map((x) => { const c = pairedCompare(base, metricOf(x.cand, screenTrials, sdS), true); return { ...x, z: c.z, d: c.meanDiff }; });
      const scr = screen.filter((x) => x.z > 0).sort((a, b) => b.z - a.z).slice(0, keep);
      if (!scr.length) return { screened: list.length, confirmed: [], screen };
      prefetch([inc, ...scr.map((x) => x.cand)].map((cand) => ({ cand, trials: UNION.confirmTrials, seed: sdC, collect: true })));
      const baseC = metricOf(inc, UNION.confirmTrials, sdC);
      const conf = scr.map((x) => { const c = pairedCompare(baseC, metricOf(x.cand, UNION.confirmTrials, sdC), true); return { ...x, zC: c.z, d: c.meanDiff }; })
        .sort((a, b) => b.d - a.d);
      return { screened: list.length, confirmed: conf, screen };
    };
    let winner = top[0]._cand;
    let winnerSrc = 'default';
    const dz = duel(winner, challengers, seedS, seedC, UNION.screenTrials, UNION.confirmKeep);
    const duelOut = { challengers: challengers.length, bySrc: challengers.reduce((m, x) => { m[x.src] = (m[x.src] || 0) + 1; return m; }, {}),
      confirmed: dz.confirmed.map((x) => ({ src: x.src, label: x.cand.label, z: Number(x.zC.toFixed(2)), d: Number((100 * x.d).toFixed(2)) })) };
    const best = pickAccepted(winner, dz.confirmed, seedC);
    if (best) { winner = best.cand; winnerSrc = best.src; duelOut.promoted = { src: best.src, z: Number(best.zC.toFixed(2)), d: Number((100 * best.d).toFixed(2)) }; }
    const duelWinner = best ? best.cand : null; // (Wave 87: the plan the duel promoted, before its polish)
    // Wave 111b (polishCrossover): the donors of the polish's side group 'cross' -- the TOP plans and the duel's challengers
    const crossDonors = [];
    if (constraints.polishCrossover !== false) {
      const seenD = new Set();
      for (const c of [...top.map((t) => t._cand), ...challengers.map((x) => x.cand)]) {
        const k = sigOf(c);
        if (!seenD.has(k)) { seenD.add(k); crossDonors.push(c); }
      }
    }
    // final hull polish of the winner (same-bucket hulls at every position; fresh re-equip and transplanted items)
    const polishOut = [];
    // (Wave 84: runPolish polishes `winner` in place -- log: its pass records, salt: 0 for the winner, another value for a second plan)
    let polishSpent = 0; // (sorties the polish asked for: candidates x trials of every round -- a count, not the clock)
    const cutBandOn = constraints.polishCutBand !== false; // (Wave 114: CUT_BAND)
    const cutBandStat = { cuts: 0, extended: 0, changed: 0 };
    let polishGunSpent = 0; // (Wave 98: the same for the night cut-in candidates, kept apart -- they do not use up the polish budget)
    const polishSideSpent = {}; // (§92: the same for the other side groups, by group key)
    let sideAtPassStart = 0; // (§92: the side groups' sorties when the current pass started -- the pass-time estimate)
    const sideSpend = (g, n) => { if (g.key === 'guns') polishGunSpent += n; else polishSideSpent[g.key] = (polishSideSpent[g.key] || 0) + n; };
    const polishCap = UNION.polishBudget * RACE.sortieBudget * polishScaleK;
    // (a neighbourhood move keeps the run's constraints: task rules, must-include / fixed ships, locked order, map limits)
    const unionLegal = (c, ref) => {
      const sh = c.slots.map((sl) => sl.ship);
      return (!compiled || FC.fleetSatisfies(sh, compiled).ok) && holdsLocked(sh) && holdsFixed(sh)
        && (!lockOrder || sh.map((x) => x.rosterId).join(',') === ref.slots.map((sl) => sl.ship.rosterId).join(','))
        && (!fleetLimitPred || fleetLimitPred(sh)) && (!rulesGate || rulesGate(c));
    };
    // Wave 85 / 86: a candidate built outside Stage 3's operators (night auxiliaries, a ship's loadout decided again) passes the
    // checks a Stage 3 move passes before it is tried -- legal slots, no item twice, the equipment rules, the run's constraints
    // (extraGate, from base); extraKey: a loadout another candidate has in another slot order of a ship without plane slots is
    // the same candidate.
    const extraKey = (c) => {
      const n = cloneCandidate(c);
      const sg = (q) => (q == null ? '' : `${pool[q].id}.${pool[q].lv || 0}.${pool[q].alv || 0}`);
      for (const sl of n.slots) if (!(sl.ship.slotPlanes || []).some((x) => x > 0)) sl.equipIds.sort((a, b) => (sg(a) < sg(b) ? -1 : sg(a) > sg(b) ? 1 : 0));
      return raceKey(n);
    };
    const extraGate = (c, base) => {
      refreshArLoadout(c, pool, mapDef, hqLevel, features, gaugePhase, gaugeLeft);
      if (!legalizeCandidateSlots(c, pool) || candHasDuplicatePoolIds(c)) return false;
      if (tpCtx) injectTpGear(c, pool, candTpStatic(base, pool), tpCtxFor(c));
      if (rulesGate && !rulesGate(c)) return false;
      return candValid(c) && unionLegal(c, base);
    };
    const runPolish = (polishLog, polishSalt, polishStop = null, onAccept = null) => { // (Wave 81, geminireview2 §72: a fixed roster runs the polish too, without hull swaps -- §52 / §59 keep the roster; the
      // equipment moves -- released / idle items, carrier re-solve -- were skipped with the swaps)
      // Wave 78 (geminireview2 §53): the items the last accepted polish step released (held by the old winner, by no ship now).
      // A Stage 3 swap is followed by its equipment moves, the final polish had none: 2-4 曙改 -> 胧 left the SG radar in the
      // warehouse while 摩耶改 kept an SK radar (+0.69pp boss S, z 2.31 / 10000 trials, when moved). The next pass (one more
      // than maxPasses when the last one accepted) also tries each released item on every teammate slot holding an item of its
      // family (any radar tier for a radar, any seaplane role for a seaplane, else the same type), one variant per move, under
      // the same halving + confirmation gate. (constraints.unionReleasedItems: false = none, the Wave 75 polish)
      // Wave 79 (geminireview2 §60): released items accumulate over the passes (a later swap no longer drops the ones not placed
      // yet), up to releasedPasses more passes place them, the ex slot / empty slots count (releasedItemMoves), and every hull
      // pass also tries the idle warehouse items a slot would score higher with (idleUpgradeMoves; constraints.unionIdleItems:
      // false = none).
      let released = [];
      const idleOn = constraints.unionIdleItems !== false;
      // Wave 114 (CUT_BAND; constraints.polishCutBand: false = none): the candidates near a halving cut, measured again with the
      // plan on mult x the round's sample (the same seed) before the cut; the sorties count as the list's own (`spend`)
      const cutBandExtend = (scored, keep, zMin, trials, sd, spend) => {
        if (scored.length <= keep) return scored;
        const cutZ = Math.max(zMin, scored[keep - 1].z);
        const band = scored.filter((x) => Math.abs(x.z - cutZ) < CUT_BAND.d).slice(0, CUT_BAND.max);
        if (!band.length) return scored;
        const n2 = trials * CUT_BAND.mult;
        prefetch([winner, ...band.map((x) => x.cand)].map((cand) => ({ cand, trials: n2, seed: sd, collect: true })));
        spend((band.length + 1) * (n2 - trials));
        const b2 = metricOf(winner, n2, sd);
        const bs = new Set(band);
        const out = scored.map((x) => (bs.has(x) ? { ...x, z: pairedCompare(b2, metricOf(x.cand, n2, sd), true).z } : x)).sort((a, b) => b.z - a.z);
        cutBandStat.cuts++; cutBandStat.extended += band.length;
        const k0 = new Set(scored.slice(0, keep).filter((x) => x.z > zMin).map((x) => x.cand));
        if (out.slice(0, keep).filter((x) => x.z > zMin).some((x) => !k0.has(x.cand))) cutBandStat.changed++;
        return out;
      };
      let nbStat = 0;
      let nbAux = 0, nbRedo = 0; // (Wave 85 / 86: night-auxiliary / ship-redo candidates of the pass)
      let sides = []; // (Wave 98 / §92: the pass's side groups -- { g: POLISH_SIDE_GROUPS entry, vars, n: candidates, alive, fin: finalists })
      // (the pass's neighbourhood counts in its polishLog record: the side groups' under their keys, those with candidates)
      const nbLog = () => {
        const o = { neighbours: nbStat, ...(nbAux ? { aux: nbAux } : {}), ...(nbRedo ? { redo: nbRedo } : {}) };
        for (const sg of sides) if (sg.n) o[sg.g.key] = sg.n;
        return o;
      };
      const sideTr = (g, what) => (what === 'Rounds' ? g.traceRounds : g.traceConfirm) || `${g.key}${what}`; // (trace field names: guns -> gunRounds / gunConfirm)
      // Wave 91: the candidates that depend on the seaplane value are made twice where the two values can differ (a boss fleet
      // with submarines): first as before, then with the boss-battle charge (features.legacySubLoss off for that call only);
      // the makers' own keys drop what both give.
      // Wave 94: for that call the objective is not named either (features.subObjective of an objective not ranked by boss S),
      // so the second view is the charged value under every objective.
      const dualSub = !subLossOld && !!features.bossHasSubs;
      const withBossCharge = (fn) => {
        const so = features.subObjective;
        features.legacySubLoss = false;
        features._noAswGuard = true; // (Wave 95, §83)
        if (so !== undefined) features.subObjective = null;
        try { return fn(); } finally { features.legacySubLoss = true; delete features._noAswGuard; if (so !== undefined) features.subObjective = so; }
      };
      const subViews = (fn) => {
        fn(false);
        if (dualSub) withBossCharge(() => fn(true));
      };
      // what a polish candidate changes: slot / formation keys (moveDiff), or -- the same ships and loadouts in another order -- the
      // positions whose ship changes ('o<i>'); null = anything else (not combinable)
      const unionMoveKeys = (base, c) => {
        const ks = moveDiff(base, c);
        if (ks) return [...ks, ...c.slots.map((sl, i) => (sl.ship.rosterId !== base.slots[i].ship.rosterId ? `o${i}` : null)).filter(Boolean)];
        const bIds = base.slots.map((sl) => sl.ship.rosterId), nIds = c.slots.map((sl) => sl.ship.rosterId);
        if (bIds.length !== nIds.length || bIds.slice().sort((x, y) => x - y).join(',') !== nIds.slice().sort((x, y) => x - y).join(',')) return null;
        for (const sl of c.slots) {
          const o = base.slots.find((x) => x.ship.rosterId === sl.ship.rosterId);
          if (o.equipIds.join(',') !== sl.equipIds.join(',') || (o.exEquipPoolId ?? null) !== (sl.exEquipPoolId ?? null)) return null;
        }
        if (c.defaultFormation !== base.defaultFormation || JSON.stringify(c.nodeFormations || {}) !== JSON.stringify(base.nodeFormations || {})) return null;
        if ((base.lbas ? base.lbas.sig : '') !== (c.lbas ? c.lbas.sig : '')) return null;
        return bIds.map((id, i) => (id !== nIds[i] ? `o${i}` : null)).filter(Boolean);
      };
      // slot / formation parts first (by slot index of the base order), then the position changes (each ship keeps its loadout)
      const unionCombine = (base, parts) => {
        let comb = cloneCandidate(base);
        for (const p of parts) {
          const sk = p.keys.filter((k) => k[0] !== 'o');
          if (!sk.length) continue;
          comb = applyMove(comb, p.cand, sk);
          if (!comb) return null;
        }
        const ord = parts.filter((p) => p.keys.every((k) => k[0] === 'o'));
        if (ord.length) {
          const bySlot = new Map(comb.slots.map((sl) => [sl.ship.rosterId, sl]));
          const ids = comb.slots.map((sl) => sl.ship.rosterId);
          for (const p of ord) for (const k of p.keys) { const i = Number(k.slice(1)); ids[i] = p.cand.slots[i].ship.rosterId; }
          if (new Set(ids).size !== ids.length || ids.some((id) => !bySlot.has(id))) return null;
          comb.slots = ids.map((id) => bySlot.get(id));
        }
        return comb;
      };
      // Wave 111b (PLATEAU_JOINT; constraints.polishPlateauJoint: false = none; not with unionJoint: false): the plateau joint of a
      // neighbourhood pass that accepted nothing. rec = the pass's polishLog record (gets .plateau, and .accepted when taken);
      // returns true when the joint was taken (the winner changed: the caller goes on with the next pass).
      const plateauOn = constraints.polishPlateauJoint !== false && constraints.unionJoint !== false;
      const plateau3On = constraints.plateauThirdLook !== false; // (Wave 111b: the third look, PLATEAU_JOINT.thirdTrials)
      const passExtendOn = constraints.polishPassExtend !== false; // (Wave 111b: PASS_EXTEND)
      let plateauN = 0;
      let extraHull = 0; // (neighbourhood passes added by a taken plateau joint)
      let secExtPass = -1; // (Block 9 B: the pass added after an S-kept / A-raised step -- boss S steps only)
      const plateauStep = (rec, pass, scored, sides, pSeed, joint, trP) => {
        if (!plateauOn || plateauN >= PLATEAU_JOINT.maxPerPolish) return false;
        const cands = [...scored.filter((x) => x.z > 0), ...sides.flatMap((sg) => (sg.alive || []).filter((x) => x.z > 0))].sort((a, b) => b.z - a.z);
        const parts = [];
        const taken = new Set();
        for (const x of cands) {
          const ks = unionMoveKeys(winner, x.cand);
          if (!ks || !ks.length || ks.some((k) => taken.has(k)) || conflicts(taken, ks.filter((k) => k[0] !== 'o'))) continue;
          const part = { cand: x.cand, keys: ks, desc: x.cand.moves[x.cand.moves.length - 1] };
          const tryC = unionCombine(winner, [...parts, part]);
          if (!tryC || !candValid(tryC) || !unionLegal(tryC, winner)) continue;
          ks.forEach((k) => taken.add(k));
          parts.push(part);
        }
        if (parts.length < 2) return false;
        const c = unionCombine(winner, parts);
        if (!c || !candValid(c) || !unionLegal(c, winner) || (joint && raceKey(joint.cand) === raceKey(c))) return false;
        c.moves = [...(winner.moves || []), ...parts.map((p) => p.desc)];
        const sdP = (pSeed ^ PLATEAU_JOINT.salt) >>> 0;
        const wholeLooks = segOffT || kernelReport(winner, sdP); // (every look simulates its whole sample, not only the added trials)
        const maxLook = plateau3On ? PLATEAU_JOINT.thirdTrials : PLATEAU_JOINT.extTrials;
        const maxTrials = maxLook + (wholeLooks ? PLATEAU_JOINT.trials + (plateau3On ? PLATEAU_JOINT.extTrials : 0) : 0); // (§101-5)
        if (nowMs() > tStart && nowMs() + 2 * maxTrials * estMsPerSortie() * 1.10 > hardDeadlineMs) { markTruncated('union_polish'); rec.plateau = { parts: parts.length, stopped: 'time' }; return false; }
        plateauN++;
        let n = PLATEAU_JOINT.trials;
        prefetch([winner, c].map((cand) => ({ cand, trials: n, seed: sdP, collect: true })));
        polishSpent += 2 * n;
        let cp = pairedCompare(metricOf(winner, n, sdP), metricOf(c, n, sdP), true);
        // (geminireview3 §97-2: the larger looks are charged what they simulate -- the added trials when the evaluation continues the
        // same-seed sample (Wave 113), the whole sample when it cannot: a report-mode evaluation, _noSegEval)
        const lookCost = (nNew, nOld) => (wholeLooks ? nNew : nNew - nOld);
        if (cp.z >= PLATEAU_JOINT.zExtend && cp.z < UNION.zAccept) {
          polishSpent += 2 * lookCost(PLATEAU_JOINT.extTrials, n);
          n = PLATEAU_JOINT.extTrials;
          prefetch([winner, c].map((cand) => ({ cand, trials: n, seed: sdP, collect: true })));
          cp = pairedCompare(metricOf(winner, n, sdP), metricOf(c, n, sdP), true);
          if (plateau3On && cp.z >= PLATEAU_JOINT.zThird && cp.z < UNION.zAccept) { // (Wave 111b: the third look)
            polishSpent += 2 * lookCost(PLATEAU_JOINT.thirdTrials, n);
            n = PLATEAU_JOINT.thirdTrials;
            prefetch([winner, c].map((cand) => ({ cand, trials: n, seed: sdP, collect: true })));
            cp = pairedCompare(metricOf(winner, n, sdP), metricOf(c, n, sdP), true);
          }
        }
        const pass0 = cp.meanDiff > 0 && cp.z >= UNION.zAccept;
        const blocked = pass0 && sGuardOn && sGuardBlocks(evaluate(winner, n, sdP, true), evaluate(c, n, sdP, true), objective, constraints);
        if (blocked) { sGuardStats.blocked++; unionGuardBlocked++; }
        rec.plateau = { parts: parts.length, trials: n, z: Number(cp.z.toFixed(2)), d: Number((100 * cp.meanDiff).toFixed(2)), ...(blocked ? { sGuardBlocked: true } : {}) };
        if (trP) trP.plateau = { moves: parts.map((p) => p.desc), ...rec.plateau };
        if (!pass0 || blocked) return false;
        rec.accepted = { move: parts.map((p) => p.desc).join(' + '), z: rec.plateau.z, d: rec.plateau.d, plateau: parts.length, trials: n };
        if (constraints.unionReleasedItems !== false) {
          const usedW0 = getUsedPoolIds(winner), usedB = getUsedPoolIds(c);
          released = [...new Set([...released, ...usedW0])].filter((p) => !usedB.has(p));
        }
        winner = c;
        if (onAccept) onAccept(winner);
        winnerSrc = winnerSrc === 'default' ? 'polish' : `${winnerSrc}+polish`;
        extraHull = Math.max(extraHull, pass + 2 - UNION.polish.maxPasses); // (one more neighbourhood pass)
        return !(polishStop && polishStop(winner, sdP));
      };
      for (let pass = 0; pass < UNION.polish.maxPasses + extraHull + (released.length ? UNION.polish.releasedPasses : 0); pass++) {
        if (polishSpent >= polishCap) { polishLog.push({ pass, stopped: 'budget' }); break; }
        // (time: a pass -- some 0.45M sorties -- is not started when it cannot finish before the run's deadline; with no time
        // passed since the start nothing is cut, as everywhere)
        // (§92, merged-code review: + the other side groups' sorties of the previous pass -- 0 when they offered nothing, so a run
        //  without side candidates keeps the old estimate)
        const sideNow = Object.values(polishSideSpent).reduce((x, y) => x + y, 0);
        const sideLastPass = sideNow - sideAtPassStart;
        sideAtPassStart = sideNow;
        if (nowMs() > tStart && nowMs() + (450000 + sideLastPass) * estMsPerSortie() * 1.10 > hardDeadlineMs) { markTruncated('union_polish'); polishLog.push({ pass, stopped: 'time' }); break; }
        const vars = [];
        const hullPass = pass < UNION.polish.maxPasses + extraHull;
        const keysIn = new Set(winner.slots.map((sl) => shipIdentityKey(sl.ship)));
        if (hullPass && !isFixedRoster) winner.slots.forEach((sl, j) => {
          if (lockedIds.has(sl.ship.rosterId)) return;
          const bk = bucketMap.get(bucketKey(sl.ship));
          if (!bk) return;
          for (const h of bk.ships.slice(0, UNION.polish.maxHulls)) {
            if (keysIn.has(shipIdentityKey(h))) continue;
            const fresh = cloneCandidate(winner);
            fresh.slots[j].ship = h;
            equipSingleShipFromPool(fresh, j, pool, mapDef, hqLevel, features, gaugePhase, equipRules, gaugeLeft);
            const tps = transplantSwap(winner, j, h, pool, fresh);
            let fresh2 = null; // (Wave 91: the same swap equipped with the boss-battle charge, when that is another loadout)
            if (dualSub) {
              fresh2 = cloneCandidate(winner);
              fresh2.slots[j].ship = h;
              withBossCharge(() => equipSingleShipFromPool(fresh2, j, pool, mapDef, hqLevel, features, gaugePhase, equipRules, gaugeLeft));
              if (raceKey(fresh2) === raceKey(fresh)) fresh2 = null;
            }
            for (const c of [...(tps ? [tps] : []), fresh, ...(fresh2 ? [fresh2] : [])]) {
              if (tpCtx) injectTpGear(c, pool, candTpStatic(winner, pool), tpCtxFor(c));
              c.moves = [...(winner.moves || []), `终选换船:${sl.ship.name}→${h.name}${c === tps ? '(沿用装备)' : c === fresh2 ? '(Boss混编估值)' : ''}`];
              if (rulesGate && !rulesGate(c)) continue;
              vars.push({ cand: c, src: 'polish' });
            }
          }
        });
        const usedW = getUsedPoolIds(winner);
        const seenMv = new Set();
        const addMv = (mv) => {
          const key = `${mv.si}:${mv.k}:${mv.pid}`;
          if (seenMv.has(key)) return;
          seenMv.add(key);
          const c = mv.cand;
          if (tpCtx) injectTpGear(c, pool, candTpStatic(winner, pool), tpCtxFor(c));
          c.moves = [...(winner.moves || []), mv.desc];
          if (rulesGate && !rulesGate(c)) return;
          vars.push({ cand: c, src: 'polish' });
        };
        for (const mv of releasedItemMoves(winner, released, pool, { exJoint: features.exJoint })) addMv(mv);
        if (hullPass && idleOn) subViews(() => { for (const mv of idleUpgradeMoves(winner, pool, { perSlot: UNION.polish.idlePerSlot, exJoint: features.exJoint, ctx: seaCtxOfCand(winner, mapDef, hqLevel, pool, gaugePhase, gaugeLeft, features),
          any: constraints.unionNeighbourhood !== false && constraints.unionIdleAny !== false })) addMv(mv); });
        // Wave 80 (geminireview2 §63-§66): the winner's whole-fleet carrier plane re-solves (its air power, the route's parity / AS lines)
        if (hullPass && constraints.unionCvAir !== false) cvAirFor(winner).forEach((v, i) => addMv({ ...v, si: 'cvair', k: i, pid: v.T }));
        // Wave 84: every transposition of two plane slots of different carriers (different items, each allowed in the other's
        // slot). Stage 3 swaps two slots of one ship and two items of one type across ships; which carrier holds a fighter and
        // which an attack plane in which slot size was only moved by the fighter-count variants and the re-solve's proxy, so two
        // runs kept different allocations 1~2pp apart (fixture 7-2-2: 翔鶴改's 24-plane fighter slot <-> 龍驤改's 5-plane 彗星,
        // +1.6pp; all twelve re-solve variants there are -10pp or worse). constraints.unionPlaneSwap: false = none.
        if (hullPass && constraints.unionPlaneSwap !== false && constraints.unionNeighbourhood !== false) {
          const ps = [];
          winner.slots.forEach((sl, si) => {
            if (!isCarrier(sl.ship)) return;
            sl.equipIds.forEach((pid, k) => { if (pid != null && ((sl.ship.slotPlanes || [])[k] || 0) > 0) ps.push({ si, k, pid }); });
          });
          for (let i = 0; i < ps.length; i++) for (let j = i + 1; j < ps.length; j++) {
            const x = ps[i], y = ps[j];
            if (x.si === y.si || sameItem(pool[x.pid], pool[y.pid])) continue;
            const sx = winner.slots[x.si].ship, sy = winner.slots[y.si].ship;
            if (!canEquipInSlot(sx, pool[y.pid], x.k) || !canEquipInSlot(sy, pool[x.pid], y.k)) continue;
            const c = cloneCandidate(winner);
            c.slots[x.si].equipIds[x.k] = y.pid;
            c.slots[y.si].equipIds[y.k] = x.pid;
            addMv({ cand: c, desc: `舰载机互换:${sx.name}格${x.k + 1}⇄${sy.name}格${y.k + 1}(${pool[x.pid].name}↔${pool[y.pid].name})`, si: `ps${x.si}.${x.k}`, k: `${y.si}.${y.k}`, pid: 0 });
          }
        }
        // Wave 84: every single move Stage 3 can make from the winner (its operators in collect mode, as a race pass gathers its
        // neighbourhood): equipment, slot swaps, formations, flagship / order, night gear, ship swaps ... A real +1pp step needs
        // some 4000~8000 paired trials to show (paired sd 0.3~0.55); Stage 3 screens on 400 and confirms on 1200, so each run finds
        // a random part of the +0.5~1.5pp steps its plan has left and two runs end 1~4pp apart on the same roster (fixture 4-3: the
        // plan of another search path had three such steps -- F 梯形 +1.2, a rocket launcher +1.2, a slot swap +0.5 -- each offered
        // here too). The polish's large samples take them: wider, deeper halving rounds (nbRounds), every confirmed step that does
        // not touch what another one changed is combined (as a race pass does) and the combination kept when it is no worse than
        // the best single one. constraints.unionNeighbourhood: false = the pre-84 polish.
        const nbOn = hullPass && constraints.unionNeighbourhood !== false;
        sides = POLISH_SIDE_GROUPS.map((g) => ({ g, vars: [], n: 0, alive: [], fin: [] })); // (Wave 98 / §92: the side groups' candidates of the pass)
        if (nbOn) {
          const pIdxN = elites.length;
          elites.push({ cand: cloneCandidate(winner), res: null, score: 0 });
          deadlineLatch.push(new Map());
          let raw = [];
          let nbEval = null;
          try {
            nbEval = evaluate(winner, RACE.nA, (seed ^ 0x51ed270b ^ polishSalt ^ Math.imul(pass + 1, 0x9e3779b1)) >>> 0, true);
            subViews(() => { // (Wave 91: the second view's moves follow the first's; raceKey below drops the ones both give)
              const req = { cand: winner, eval: nbEval, cap: UNION.polish.nbCap, moves: [] };
              runElite(pIdxN, req);
              raw = raw.concat(req.moves);
            });
          } finally {
            elites.pop();
            deadlineLatch.pop();
          }
          const seenK = new Set([raceKey(winner), ...vars.map((v) => raceKey(v.cand))]);
          let nNb = 0;
          for (const m of raw) {
            const k = raceKey(m.cand);
            if (seenK.has(k) || !candValid(m.cand) || !unionLegal(m.cand, winner)) continue;
            seenK.add(k);
            m.cand.moves = [...(winner.moves || []), m.desc];
            vars.push({ cand: m.cand, src: 'polish', nb: true });
            nNb++;
          }
          nbStat = nNb;
          // Wave 85: the night-battle auxiliaries on every ship and slot (nightAuxMoves; Stage 3 tries one ship of a short type
          // list per kind), judged like every other candidate: the halving rounds, then the confirmation sample against the
          // winner. Each passes the checks a Stage 3 move passes before it is tried (legal slots, no item twice, the equipment
          // rules, the run's constraints); a loadout another candidate already has in another slot order of a ship without
          // plane slots is not tried twice. constraints.unionNightAux: false = none.
          // Wave 86: a ship's loadout decided again (shipRedoMoves: battleships, cruisers, seaplane tenders -- the hulls Stage 3
          // has no whole-ship move for, so a kit once taken stays), after the night auxiliaries, under the same checks.
          // constraints.unionShipRedo: false = none.
          // Wave 98 (geminireview3 §85): the night cut-in loadouts of the battleships / heavy cruisers (nightGunMoves: a third
          // and fourth main gun, a cruiser's two torpedoes -- no Stage 3 move, no re-equip and no idle-item move offers them),
          // under the same checks. Not on a pure anti-sub map. constraints.polishNightGuns: false = none. They are a group of
          // their own (side group 'guns'): nearly every plan holds such a hull, and as ordinary candidates they would take places in the
          // halving rounds from the others on every map. They go through the same rounds on the same samples with places of
          // their own (UNION.polish.gunKeep, z > 0 in every round), their sorties are counted apart (polishGunSpent), and one
          // joins the confirmed steps only when it passes the confirmation gate itself -- a pass in which none does ends exactly
          // as it did without them.
          // §92: the night cut-in group is the first of the side groups (POLISH_SIDE_GROUPS, the contract there); each group on
          // offers its candidates after the ones before it, under the same checks, into its own list.
          nbAux = 0;
          nbRedo = 0;
          const auxOn = constraints.unionNightAux !== false, redoOn = constraints.unionShipRedo !== false;
          const sideCtx = polishSideCtx({ stage: 'union', curEval: nbEval, subViews, mainVars: vars, crossDonors, swapKitGen, crossBucketGen, kitExchangeGen, surplusFillGen, aiConcGen, roleRedoGen, cvShapeGen }); // (Wave 116: + the four generators; 9 B: roleRedo, cvShape) // (Wave 111b: + the main list for 'cxfer', the donors for 'cross'; Wave 115: the generator for 'swapKit')
          const sidesOn = sides.filter((sg) => sg.g.on(constraints, sideCtx));
          if (auxOn || redoOn || sidesOn.length) {
            const seenL = new Set([extraKey(winner), ...vars.map((v) => extraKey(v.cand))]);
            const addExtra = (mv, into = vars) => {
              const c = mv.cand;
              if (!extraGate(c, winner)) return false;
              const k = extraKey(c);
              if (seenL.has(k)) return false;
              seenL.add(k);
              c.moves = [...(winner.moves || []), mv.desc];
              into.push({ cand: c, src: 'polish', nb: true });
              return true;
            };
            if (auxOn) for (const mv of nightAuxMoves(winner, pool)) if (addExtra(mv)) nbAux++;
            if (redoOn) subViews(() => { for (const mv of shipRedoMoves(winner, pool, { mapDef, hqLevel, features, gaugePhase, gaugeLeft, aux: auxOn, fill: constraints.unionRedoFill !== false })) if (addExtra(mv)) nbRedo++; });
            for (const sg of sidesOn) for (const mv of sg.g.gen(winner, sideCtx)) if (addExtra(mv, sg.vars)) sg.n++;
          }
        }
        if (!vars.length && !sides.some((sg) => sg.vars.length)) break;
        // successive halving on fresh samples (pass-specific seeds), then the confirmation sample
        let alive = vars;
        const pSeed = (seed ^ 0x7f4a7c15 ^ polishSalt ^ Math.imul(pass + 1, 0x9e3779b1)) >>> 0;
        let lastScored = [];
        // (diagnostics, constraints._trace.unionPolish = []: the pass's candidates and the survivors of every halving round)
        const lastMove = (c) => c.moves[c.moves.length - 1];
        const trP = trace && Array.isArray(trace.unionPolish) ? { pass, vars: vars.map((v) => lastMove(v.cand)), rounds: [] } : null;
        if (trP) for (const sg of sides) if (sg.vars.length) { trP[sg.g.key] = sg.vars.map((v) => lastMove(v.cand)); trP[sideTr(sg.g, 'Rounds')] = []; } // (guns / gunRounds, <key> / <key>Rounds)
        if (trP) trace.unionPolish.push(trP);
        const rounds0 = nbOn ? UNION.polish.nbRounds : UNION.polish.rounds;
        const rounds = polishScaleK === 1 ? rounds0 : rounds0.map((x) => ({ ...x, trials: Math.round(x.trials * polishScaleK) }));
        if (vars.length) rounds.forEach(({ trials, keep }, r) => {
          const sd = (pSeed + r * 104729) >>> 0;
          prefetch([winner, ...alive.map((x) => x.cand)].map((cand) => ({ cand, trials, seed: sd, collect: true })));
          polishSpent += (alive.length + 1) * trials;
          const base = metricOf(winner, trials, sd);
          // (Wave 84: before the last round a candidate is dropped only when it looks worse by more than one standard error --
          // z > -zKeep, the best `keep` go on: a real +1pp step of a 6% boss S plan has z <= 0 on 600 trials one time in eight;
          // fixture 6-2 lost its second fighter slot, +1.1pp S / +4.5pp reach, that way. The last round and the pre-84 polish: z > 0)
          const zMin = nbOn && r < rounds.length - 1 ? -UNION.polish.zKeep : 0;
          let allS = alive.map((x) => ({ ...x, z: pairedCompare(base, metricOf(x.cand, trials, sd), true).z })).sort((a, b) => b.z - a.z);
          if (cutBandOn && nbOn && r < rounds.length - 1) allS = cutBandExtend(allS, keep, zMin, trials, sd, (n) => { polishSpent += n; });
          lastScored = allS.filter((x) => x.z > zMin);
          alive = lastScored.slice(0, keep);
          if (trP) trP.rounds.push({ trials, positive: lastScored.length, kept: alive.map((x) => ({ m: lastMove(x.cand), z: Number(x.z.toFixed(2)) })) });
        });
        // Wave 98 / §92: the side groups' rounds (the same samples; the winner's evaluation of a round is shared with the rounds
        // above and counted once -- by the main group when it has candidates, else by the first side group of that round)
        const paidR = rounds.map(() => vars.length > 0);
        for (const sg of sides) {
          sg.alive = sg.vars;
          rounds.forEach(({ trials }, r) => {
            if (!sg.alive.length) return;
            const sd = (pSeed + r * 104729) >>> 0;
            prefetch([winner, ...sg.alive.map((x) => x.cand)].map((cand) => ({ cand, trials, seed: sd, collect: true })));
            sideSpend(sg.g, (sg.alive.length + (paidR[r] ? 0 : 1)) * trials);
            paidR[r] = true;
            const base = metricOf(winner, trials, sd);
            let scA = sg.alive.map((x) => ({ ...x, z: pairedCompare(base, metricOf(x.cand, trials, sd), true).z })).sort((a, b) => b.z - a.z);
            if (cutBandOn && nbOn && r < rounds.length - 1) scA = cutBandExtend(scA, sg.g.keep[Math.min(r, sg.g.keep.length - 1)], 0, trials, sd, (n) => sideSpend(sg.g, n));
            const sc = scA.filter((x) => x.z > 0);
            sg.alive = sc.slice(0, sg.g.keep[Math.min(r, sg.g.keep.length - 1)]);
            if (trP) trP[sideTr(sg.g, 'Rounds')].push({ trials, positive: sc.length, kept: sg.alive.map((x) => ({ m: lastMove(x.cand), z: Number(x.z.toFixed(2)) })) });
          });
          // (§92: a newer group's finalist goes on to the 30000-trial confirmation only with z >= sideConfirmZ in its last round)
          sg.fin = sg.g.zFloor === false ? sg.alive : sg.alive.filter((x) => x.z >= UNION.polish.sideConfirmZ);
          // (Wave 115: a swap-in finalist of the halving rounds -> the group is generated once more for this roster unless a swap is taken)
          if (sg.g.key === 'swapKit' && sg.alive.length) (sideMemo.swapKitRetry || (sideMemo.swapKitRetry = new Set())).add(rosterKeyOf(winner.slots.map((sl) => sl.ship)));
        }
        // Wave 84: the joint step. A real +0.7pp step shows z ~1.9 on the 30000-trial confirmation and fails z >= 2.5 alone, and a
        // plan usually has several such steps left; together they pass easily. So the steps of the last halving round with
        // z >= zMerge that do not touch each other's slots / formations / positions are combined into one candidate, which is
        // confirmed as a whole on the fresh sample like any single step (its parts were chosen on the halving samples only).
        let joint = null;
        if (nbOn && constraints.unionJoint !== false) {
          const parts = [];
          const taken = new Set();
          for (const x of lastScored) {
            if (x.z < UNION.polish.zMerge) break;
            const ks = unionMoveKeys(winner, x.cand);
            if (!ks || !ks.length || ks.some((k) => taken.has(k)) || conflicts(taken, ks.filter((k) => k[0] !== 'o'))) continue;
            const part = { cand: x.cand, keys: ks, desc: x.cand.moves[x.cand.moves.length - 1] };
            const tryC = unionCombine(winner, [...parts, part]); // (two parts taking the same idle item, a broken rule ...: skipped)
            if (!tryC || !candValid(tryC) || !unionLegal(tryC, winner)) continue;
            ks.forEach((k) => taken.add(k));
            parts.push(part);
          }
          if (parts.length >= 2) {
            const c = unionCombine(winner, parts);
            if (c && candValid(c) && unionLegal(c, winner) && !alive.some((a) => raceKey(a.cand) === raceKey(c))) {
              c.moves = [...(winner.moves || []), ...parts.map((x) => x.desc)];
              joint = { cand: c, src: 'polish', nb: true, parts: parts.length };
            }
          }
        }
        if (!alive.length && !sides.some((sg) => sg.fin.length)) {
          const rec = { pass, variants: vars.length, ...(nbOn ? nbLog() : {}), accepted: null };
          polishLog.push(rec);
          if (nbOn && plateauStep(rec, pass, lastScored, sides, pSeed, joint, trP)) continue; // (Wave 111b)
          break;
        }
        const sdC = (pSeed ^ 0x3c6ef372) >>> 0;
        prefetch([winner, ...alive.map((x) => x.cand), ...sides.flatMap((sg) => sg.fin.map((x) => x.cand)), ...(joint ? [joint.cand] : [])].map((cand) => ({ cand, trials: UNION.confirmTrials, seed: sdC, collect: true })));
        if (alive.length) polishSpent += (alive.length + 1 + (joint ? 1 : 0)) * UNION.confirmTrials;
        let paidC = alive.length > 0; // (the winner's confirmation evaluation: counted once, as in the rounds)
        for (const sg of sides) if (sg.fin.length) { sideSpend(sg.g, (sg.fin.length + (paidC ? 0 : 1)) * UNION.confirmTrials); paidC = true; }
        const baseC = metricOf(winner, UNION.confirmTrials, sdC);
        const confOf = (x) => { const c = pairedCompare(baseC, metricOf(x.cand, UNION.confirmTrials, sdC), true); return { ...x, zC: c.z, d: c.meanDiff }; };
        // (Wave 98 / §92: a side group's candidate is listed with the others only when it passes the gate itself; listed after
        // them -- the groups in registry order --, so an equal difference keeps the order the others had)
        const sideConf = [];
        for (const sg of sides) {
          if (!sg.fin.length) continue;
          const cf = sg.fin.map(confOf);
          if (trP) trP[sideTr(sg.g, 'Confirm')] = cf.map((x) => ({ m: lastMove(x.cand), z: Number(x.zC.toFixed(2)), d: Number((100 * x.d).toFixed(2)) }));
          sideConf.push(...cf.filter((x) => x.d > 0 && x.zC >= UNION.zAccept));
        }
        const conf = [...alive.map(confOf), ...sideConf].sort((a, b) => b.d - a.d);
        if (!conf.length) {
          const rec = { pass, variants: vars.length, ...(nbOn ? nbLog() : {}), accepted: null };
          polishLog.push(rec);
          if (nbOn && plateauStep(rec, pass, lastScored, sides, pSeed, joint, trP)) continue; // (Wave 111b)
          break;
        }
        let b = pickAccepted(winner, conf, sdC, nbOn && constraints.unionAcceptPassing !== false);
        let jointAcc = 0;
        if (joint) {
          const cj = pairedCompare(baseC, metricOf(joint.cand, UNION.confirmTrials, sdC), true);
          const blocked = sGuardOn && sGuardBlocks(evaluate(winner, UNION.confirmTrials, sdC, true), evaluate(joint.cand, UNION.confirmTrials, sdC, true), objective, constraints);
          const jointOk = cj.meanDiff > 0 && cj.z >= UNION.zAccept && (!b || cj.meanDiff >= b.d);
          if (jointOk && blocked) { sGuardStats.blocked++; unionGuardBlocked++; } // (Wave 95, geminireview2 §80: counted like a single step)
          if (jointOk && !blocked) { b = { ...joint, zC: cj.z, d: cj.meanDiff }; jointAcc = joint.parts; }
        }
        // (Wave 84) the other confirmed steps that change other parts of the plan join the accepted one
        let combined = 0;
        if (b && nbOn && !jointAcc) {
          const keys0 = moveDiff(winner, b.cand);
          if (keys0 && keys0.length) {
            const taken = new Set(keys0);
            let comb = b.cand;
            const descs = [b.cand.moves[b.cand.moves.length - 1]];
            for (const o of conf) {
              if (o === b || !(o.d > 0 && o.zC >= UNION.zAccept)) continue;
              if (sGuardOn && sGuardBlocks(evaluate(winner, UNION.confirmTrials, sdC, true), evaluate(o.cand, UNION.confirmTrials, sdC, true), objective, constraints)) continue;
              const ks = moveDiff(winner, o.cand);
              if (!ks || !ks.length || conflicts(taken, ks)) continue;
              const nx = applyMove(comb, o.cand, ks);
              if (!nx || !candValid(nx) || !unionLegal(nx, winner)) continue;
              comb = nx;
              ks.forEach((k) => taken.add(k));
              descs.push(o.cand.moves[o.cand.moves.length - 1]);
            }
            if (descs.length > 1) {
              comb.moves = [...(winner.moves || []), ...descs];
              polishSpent += UNION.confirmTrials; // (Wave 95, §80: the combination's own confirmation sample was not counted)
              const cc = pairedCompare(baseC, metricOf(comb, UNION.confirmTrials, sdC), true);
              // Wave 95 (geminireview2 §80): the combination passes the S guard itself -- each step did on its own, two steps of
              // -1.1pp boss S each are -2.2pp together (--s-guard: at most 2pp); blocked = the best single step stays
              const combOk = cc.meanDiff >= b.d - 1e-12 && cc.z >= UNION.zAccept;
              const blockedComb = combOk && sGuardOn && sGuardBlocks(evaluate(winner, UNION.confirmTrials, sdC, true), evaluate(comb, UNION.confirmTrials, sdC, true), objective, constraints);
              if (blockedComb) { sGuardStats.blocked++; unionGuardBlocked++; }
              if (combOk && !blockedComb) { b = { ...b, cand: comb, zC: cc.z, d: cc.meanDiff }; combined = descs.length; }
            }
          }
        }
        // (Wave 84) bossS: with no step raising boss S, the step that keeps it (one-sided 95% lower bound of the paired S difference
        // >= -secMargin on the confirmation sample) and raises the boss A win rate with z >= zAccept -- the order every ranking
        // uses (S, then A). live 7-2-2: an AACI kit on 日向改 is S -0.07pp, reach +5.35pp, and the firepower steps found after it
        // add up to +3.9pp S. constraints.unionSecondary: false = off.
        let secKind = null;
        if (!b && nbOn && objective === 'bossS' && constraints.unionSecondary !== false && pass !== secExtPass) { // (Block 9 B: not in a pass added after such a step)
          const wA = evaluate(winner, UNION.confirmTrials, sdC, true).trialMetrics.bossA;
          let bestSec = null;
          for (const o of conf) {
            const cS = pairedCompare(baseC, metricOf(o.cand, UNION.confirmTrials, sdC), true);
            if (tieStrict ? !(cS.meanDiff >= 0 && !(cS.z < TIE_STRICT_Z)) : cS.meanDiff - COST_TIE_NI_Z95 * cS.se < -UNION.polish.secMargin) continue; // (Wave 111c: strict)
            const cA = pairedCompare(wA, evaluate(o.cand, UNION.confirmTrials, sdC, true).trialMetrics.bossA, true);
            if (cA.meanDiff > 0 && cA.z >= UNION.zAccept && (!bestSec || cA.meanDiff > bestSec.dA)) bestSec = { ...o, dA: cA.meanDiff, zA: cA.z };
          }
          if (bestSec) { b = bestSec; secKind = 'bossA'; }
        }
        if (!b) {
          const rec = { pass, variants: vars.length, ...(nbOn ? nbLog() : {}), accepted: null, best: { move: conf[0].cand.moves[conf[0].cand.moves.length - 1], z: Number(conf[0].zC.toFixed(2)) } };
          polishLog.push(rec);
          if (nbOn && plateauStep(rec, pass, lastScored, sides, pSeed, joint, trP)) continue; // (Wave 111b)
          break;
        }
        const recA = { pass, variants: vars.length, ...(nbOn ? nbLog() : {}), accepted: { move: b.cand.moves.slice((winner.moves || []).length).join(' + '), z: Number(b.zC.toFixed(2)), d: Number((100 * b.d).toFixed(2)), ...(combined ? { combined } : {}), ...(jointAcc ? { joint: jointAcc } : {}), ...(secKind ? { kind: secKind, dA: Number((100 * b.dA).toFixed(2)), zA: Number(b.zA.toFixed(2)) } : {}) } };
        polishLog.push(recA);
        // (Wave 111b, polishPassExtend: a step taken in the last neighbourhood pass -> one more, up to PASS_EXTEND.maxHullPasses; not
        // after the S-kept / A-raised step (secKind): live 5-3 took three of those in a row in the passes it added, boss S -0.06pp, z
        // -1.67 on 50000 paired trials -- one of them -0.12pp, z -3.92 on its own confirmation sample, inside the step's S margin)
        // Block 9 B (constraints.polishPassExtendSec: false = the Wave 111b rule): after such a step too, but the added pass takes only
        // a step that raises boss S (secExtPass) -- big 3-5 with roleRedo + cvShape: the third pass took 赤城改格3→TBF by boss A, the
        // polish stopped at the cap, and the carrier division step it left (+0.63pp, z 4.3 on 30000) was never offered
        const extSec = secKind && constraints.polishPassExtendSec !== false;
        if (passExtendOn && (!secKind || extSec) && hullPass && pass === UNION.polish.maxPasses + extraHull - 1 && UNION.polish.maxPasses + extraHull < PASS_EXTEND.maxHullPasses) { extraHull++; recA.extend = secKind ? 'S' : true; if (secKind) secExtPass = pass + 1; }
        if (constraints.unionReleasedItems !== false) {
          const usedB = getUsedPoolIds(b.cand);
          released = [...new Set([...released, ...usedW])].filter((p) => !usedB.has(p)); // (still idle + newly released)
        }
        winner = b.cand;
        if (onAccept) onAccept(winner);
        winnerSrc = winnerSrc === 'default' ? 'polish' : `${winnerSrc}+polish`;
        if (polishStop && polishStop(winner, sdC)) break; // (the second plan: no further pass once it is out of reach)
      }
    };
    const polishRosters = new Set([rosterKey(winner.slots.map((sl) => sl.ship))]); // (Wave 95, §81: where the winner's polish starts ...)
    // (Wave 117c: the winner's polish path -- the plan it started from, then every accepted step -- for the runner-up's margin)
    let w1Path = [winner];
    const noteRoster = (c) => polishRosters.add(rosterKey(c.slots.map((sl) => sl.ship))); // (... and every roster it accepts)
    // Wave 99: the plan to polish grew from a Stage 1 night cut-in start (NG_S1). Such a start holds the cut-in from the
    // beginning, so before the polish it ranks ahead of plans that get it -- and more -- from the polish: live 7-4, the start's
    // plan led at boss S 16.1 and polishes to 20.2, while the search's own leader (12.1) polishes to 21.8. So the leader of the
    // other starts (the first plan of the Pass A ranking that is no cut-in start's) is polished first, exactly as a run without
    // the extra starts polishes it (same samples), and is the incumbent: the cut-in start's plan is measured against it on a
    // confirmation sample -- more than second.margin behind: dropped as it is; else polished too (a budget of its own, ended
    // once it falls more than second.reach behind, as the runner-up roster's polish) -- and replaces it only when it is better
    // there with z >= zAccept. The extra starts have to pay for themselves; the loser is listed right behind the winner.
    // Wave 102 (geminireview3 §86-4): the incumbent is the first such plan that passed the TOP filter's low-reach rule (else the
    // first of the whole ranking); a duel promotion the check overturns is not reported on the plan that wins instead.
    let ngCheck = null, ngUsed = null, ngDisplaced = null, ngDropDuel = false;
    const ngInc = isNightGunPlan(winner) && constraints.unionNeighbourhood !== false
      ? (rankedKept.find((x) => !isNightGunPlan(x.cand)) || rankedAll.find((x) => !isNightGunPlan(x.cand)) || null) : null;
    if (ngInc) {
      const b0 = winner, b0Src = winnerSrc;
      winner = ngInc.cand;
      winnerSrc = winner === top[0]._cand ? 'default' : 'top';
      noteRoster(winner);
      const pathA = [winner];
      runPolish(polishOut, 0, null, (c) => { noteRoster(c); pathA.push(c); });
      const wA = winner, wASrc = winnerSrc, spentA = polishSpent;
      const sdN = (seedC ^ UNION.ngSalt) >>> 0;
      const gapOf = (cand, sd) => {
        prefetch([wA, cand].map((c) => ({ cand: c, trials: UNION.confirmTrials, seed: sd, collect: true })));
        return pairedCompare(metricOf(wA, UNION.confirmTrials, sd), metricOf(cand, UNION.confirmTrials, sd), true);
      };
      const g0 = gapOf(b0, sdN);
      ngCheck = { start: b0.label, base: ngInc.cand.label, gap: Number((100 * g0.meanDiff).toFixed(2)), polish: [], kept: false };
      if (isTouchUnitPlan(b0)) ngCheck.kind = 'touchUnit'; // (§92 A2: the start was a Stage 1 touch unit, TU_S1)
      let wB = b0, wBSrc = b0Src;
      const pathB = [b0];
      if (g0.meanDiff < -UNION.second.margin) ngCheck.stopped = 'margin';
      else {
        let outOfReach = false;
        winner = b0;
        winnerSrc = b0Src;
        polishSpent = 0;
        runPolish(ngCheck.polish, UNION.ngSalt, (cand, sd) => { outOfReach = gapOf(cand, sd).meanDiff < -UNION.second.reach; return outOfReach; }, (c) => { noteRoster(c); pathB.push(c); });
        polishSpent += spentA;
        wB = winner;
        wBSrc = winnerSrc;
        if (outOfReach) ngCheck.stopped = 'reach';
        else {
          const cmp = gapOf(wB, sdN);
          ngCheck.z = Number(cmp.z.toFixed(2));
          ngCheck.d = Number((100 * cmp.meanDiff).toFixed(2));
          // (Wave 102, geminireview3 §86-2: --s-guard as for every other promotion -- the cut-in start's plan does not replace
          // the incumbent at a boss S below its non-inferiority bound)
          const pass = cmp.meanDiff > 0 && cmp.z >= UNION.zAccept;
          const blocked = pass && sGuardOn && sGuardBlocks(evaluate(wA, UNION.confirmTrials, sdN, true), evaluate(wB, UNION.confirmTrials, sdN, true), objective, constraints);
          if (blocked) { ngCheck.sGuardBlocked = true; sGuardStats.blocked++; unionGuardBlocked++; }
          ngCheck.kept = pass && !blocked;
        }
      }
      w1Path = ngCheck.kept ? pathB : pathA;
      if (ngCheck.kept) { winner = wB; winnerSrc = wBSrc; ngUsed = ngCheck.polish; ngDisplaced = { cand: wA, src: wASrc }; }
      else { winner = wA; winnerSrc = wASrc; ngDisplaced = { cand: wB, src: wBSrc }; ngDropDuel = duelWinner != null && b0 === duelWinner; }
    } else runPolish(polishOut, 0, null, (c) => { polishRosters.add(rosterKey(c.slots.map((sl) => sl.ship))); w1Path.push(c); });
    // Wave 84: the runner-up roster gets the same polish. The polish is the search's sharpest tool (the whole neighbourhood on large
    // samples, joint steps, the S-kept / A-raised step) and only the winner had it, so a roster a step or two short of its best
    // lost to one that was merely further along: live 7-2-2, one seed ended on 3 CA + BC + 2 CV (S 75.6), the other on CA + 3 CV +
    // 2 BBV (S 76.9) -- which the first run held as its #3 at S 73.4, an anti-air cut-in kit away (+3.1pp). The duel's screen
    // (4000 paired trials) names the best challenger of another roster within second.margin of the winner; it is polished like the
    // winner and replaces it only through the confirmation gate (30000 paired trials, z >= zAccept; --s-guard as everywhere).
    // Its cost is kept to what can still matter: the 4000-trial screen is off by a point either way, so the gap is measured
    // again on the confirmation sample before the polish starts (further than second.margin behind: no polish), and after every
    // accepted pass on that pass's confirmation sample -- more than second.reach behind the winner ends it (a pass gains
    // 0.4~1pp; most challengers stop after one). constraints.unionSecondPolish: false = the winner only.
    let polishUsed = ngUsed || polishOut;
    let secondPair = null; // (Wave 111b: the two polished plans when the runner-up roster was polished -- the crossover check)
    let secondOut = null;
    let displaced = ngDisplaced; // (the polished winner a polished runner-up replaced: listed right behind it; Wave 99: the loser of the night cut-in check)
    if (constraints.unionSecondPolish !== false && constraints.unionNeighbourhood !== false) {
      const rk = (c) => rosterKey(c.slots.map((sl) => sl.ship));
      const w1 = winner, w1Src = winnerSrc, rk1 = rk(winner);
      // Wave 95 (geminireview2 §81): not the roster the winner's polish started from, nor one it passed through. Only the
      // polished roster was left out: after an accepted hull swap the plan the polish started from (the duel's winner, or
      // another loadout of the incumbent's roster) came back as the "runner-up roster" and its polish was run a second time
      // in place of a really different roster's. constraints.unionSecondSkipPath: false = the polished roster alone.
      const skipRk = constraints.unionSecondSkipPath !== false ? new Set([...polishRosters, rk1]) : new Set([rk1]);
      // (Wave 87: + the duel's incumbent when the duel promoted a plan of another roster -- secondRosterPool;
      // constraints.unionSecondIncumbent: false = the challengers only)
      const pool2 = constraints.unionSecondIncumbent !== false ? secondRosterPool(dz.screen, top[0]._cand, duelWinner, rk) : (dz.screen || []);
      const ch0 = secondRosterPick(pool2, skipRk, rk, UNION.second.margin);
      if (ch0) {
        let ch = ch0;
        const sd2 = (seedC ^ UNION.second.salt) >>> 0;
        const gapOf = (cand, sd) => {
          prefetch([w1, cand].map((c) => ({ cand: c, trials: UNION.confirmTrials, seed: sd, collect: true })));
          return pairedCompare(metricOf(w1, UNION.confirmTrials, sd), metricOf(cand, UNION.confirmTrials, sd), true);
        };
        let g0 = gapOf(ch.cand, sd2);
        secondOut = { src: ch.src, label: ch.cand.label, screenD: Number((100 * ch.d).toFixed(2)), gap: Number((100 * g0.meanDiff).toFixed(2)), polish: [], promoted: false };
        // Wave 86 (opt-in, constraints.unionSecondAux: true): a runner-up stopped at the margin is measured again with its night
        // auxiliary placed. Stage 3 tries a night auxiliary on one ship of a short type list (Wave 85), so a plan that never
        // reached the polish may lack the one worth 1~2.5pp to it, while the winner has had it since its first pass: the margin
        // then compares a polished plan with one that is a searchlight short (the 17 runs of the Wave 85 benchmark: six runner-up
        // rosters were 0.2~2.7pp behind on the duel's screen and 3.5~6.3pp behind the polished winner -- never polished). When
        // the gap is past second.margin by at most second.auxSpan, the runner-up's night-auxiliary candidates (nightAuxMoves, the
        // polish's checks) go through two halving rounds against it (auxRounds: z > -zKeep, then z >= zMerge); the survivor's gap
        // is measured on the same confirmation sample -- independent of the rounds that picked it -- and it stands for the roster
        // when it is closer. The margin, the polish and the final gate are as before; a run whose runner-up passes the margin as
        // it is, or has none, is not touched, the winner never is.
        // Off by default: on the ten runs of the Wave 86 benchmark it came up five times and let three runner-up rosters into
        // the polish (live 7-2-1, 5-6-1 at both seeds) -- polished, none came out ahead of the winner (-0.87pp, -0.24pp, stopped
        // more than second.reach behind), at 1.11~1.38x the sorties of those runs. No roster had been turned away wrongly there.
        if (g0.meanDiff < -UNION.second.margin && g0.meanDiff >= -(UNION.second.margin + UNION.second.auxSpan)
          && constraints.unionSecondAux === true && constraints.unionNightAux !== false && polishSpent < polishCap) {
          const rounds = UNION.second.auxRounds;
          const seenL = new Set([extraKey(ch.cand)]);
          let alive = [];
          for (const mv of nightAuxMoves(ch.cand, pool)) {
            const c = mv.cand;
            if (!extraGate(c, ch.cand)) continue;
            const k = extraKey(c);
            if (seenL.has(k)) continue;
            seenL.add(k);
            c.moves = [...(ch.cand.moves || []), mv.desc];
            alive.push({ cand: c });
          }
          const auxOut = { tried: alive.length };
          secondOut.aux = auxOut;
          const need = rounds.reduce((n, r, i) => n + ((i ? rounds[i - 1].keep : alive.length) + 1) * r.trials, UNION.confirmTrials);
          if (alive.length && nowMs() > tStart && nowMs() + need * estMsPerSortie() * 1.10 > hardDeadlineMs) { markTruncated('union_polish'); auxOut.stopped = 'time'; alive = []; }
          rounds.forEach(({ trials, keep }, r) => {
            if (!alive.length) return;
            const sd = (seed ^ 0x6a09e667 ^ Math.imul(r + 1, 0x9e3779b1)) >>> 0;
            prefetch([ch.cand, ...alive.map((x) => x.cand)].map((cand) => ({ cand, trials, seed: sd, collect: true })));
            polishSpent += (alive.length + 1) * trials;
            const base = metricOf(ch.cand, trials, sd);
            const last = r === rounds.length - 1;
            alive = alive.map((x) => ({ ...x, z: pairedCompare(base, metricOf(x.cand, trials, sd), true).z }))
              .filter((x) => (last ? x.z >= UNION.polish.zMerge : x.z > -UNION.polish.zKeep)).sort((p, q) => q.z - p.z).slice(0, keep);
          });
          if (alive.length) {
            polishSpent += UNION.confirmTrials;
            const g1 = gapOf(alive[0].cand, sd2);
            auxOut.move = alive[0].cand.moves[alive[0].cand.moves.length - 1];
            auxOut.gap = Number((100 * g1.meanDiff).toFixed(2));
            if (g1.meanDiff > g0.meanDiff) { ch = { ...ch, cand: alive[0].cand }; g0 = g1; auxOut.taken = true; }
          }
        }
        // Wave 117c (geminireview3 §94-2 / 3.2; constraints.unionSecondFair: false = the polished winner only): the margin compared a
        // fully polished winner with an unpolished runner-up, so a winner that got stronger before the check -- one more good
        // start upstream, another polish step -- turned a runner-up away that it used to take (live 3-5 with the near-cut Stage 2
        // starts: -2.68 -> -3.24pp past the 3pp margin; that runner-up, polished, was the 47.3% #1 of the run without them). A
        // runner-up past the margin is measured once more, on the same confirmation sample, against the plan the winner's polish
        // started from -- both unpolished -- and within the margin of it, it gets its polish (the reach stop and the final gate as
        // before). A winner without an accepted polish step: nothing new.
        let fairPass = false;
        if (g0.meanDiff < -UNION.second.margin && constraints.unionSecondFair !== false && w1Path.length > 1 && w1Path[0] !== ch.cand) {
          prefetch([w1Path[0], ch.cand].map((c) => ({ cand: c, trials: UNION.confirmTrials, seed: sd2, collect: true })));
          const gP = pairedCompare(metricOf(w1Path[0], UNION.confirmTrials, sd2), metricOf(ch.cand, UNION.confirmTrials, sd2), true);
          secondOut.gapPre = Number((100 * gP.meanDiff).toFixed(2));
          fairPass = gP.meanDiff >= -UNION.second.margin;
          if (fairPass) secondOut.fair = true;
        }
        if (g0.meanDiff >= -UNION.second.margin || fairPass) {
          const log2 = secondOut.polish;
          let outOfReach = false;
          winner = ch.cand;
          winnerSrc = ch.src;
          // Wave 111b (constraints.unionSecondBudget: false = shared): the runner-up's polish has a budget of its own, as the night
          // cut-in check's second polish -- with the winner's sorties counted against it, big 7-3-1 (Wave 111) stopped it after
          // three passes ('budget') on the roster the reference run won with.
          const spentW = polishSpent;
          const ownBudget2 = constraints.unionSecondBudget !== false;
          if (ownBudget2) polishSpent = 0;
          // (Wave 117c, unionSecondFair, a runner-up let in by the fair margin only: the stop after its k-th accepted step measures it against the winner's plan
          //  after as many accepted steps -- w1Path[k], the polished winner once the path is used up -- with the entry margin, the
          //  rule it was let in by, not against the fully polished winner with second.reach: on live 3-5 the runner-up that
          //  polishes to the 47.3% #1 (+4.3pp over its start, most of it in its later passes) was stopped after its first pass)
          let k2 = 0;
          const fairReach = fairPass; // (only a runner-up the fair margin let in; one inside the old margin keeps the old stop)
          runPolish(log2, UNION.second.salt, (cand, sd) => {
            k2++;
            const ref = fairReach ? w1Path[Math.min(k2, w1Path.length - 1)] : w1;
            if (ref === w1) outOfReach = gapOf(cand, sd).meanDiff < -(fairReach ? UNION.second.margin : UNION.second.reach);
            else {
              prefetch([ref, cand].map((c) => ({ cand: c, trials: UNION.confirmTrials, seed: sd, collect: true })));
              outOfReach = pairedCompare(metricOf(ref, UNION.confirmTrials, sd), metricOf(cand, UNION.confirmTrials, sd), true).meanDiff < -UNION.second.margin;
            }
            return outOfReach;
          });
          if (ownBudget2) polishSpent += spentW;
          const w2 = winner, w2Src = winnerSrc;
          secondPair = { w1, w2 };
          if (outOfReach) secondOut.stopped = 'reach';
          else {
            const cmp = gapOf(w2, sd2);
            const blocked = sGuardOn && sGuardBlocks(evaluate(w1, UNION.confirmTrials, sd2, true), evaluate(w2, UNION.confirmTrials, sd2, true), objective, constraints);
            secondOut.z = Number(cmp.z.toFixed(2));
            secondOut.d = Number((100 * cmp.meanDiff).toFixed(2));
            // (Wave 87: w2 === top[0]._cand = the duel's incumbent with no polish step accepted -- it lost the duel to the
            // promoted plan with z >= zAccept, so a gap in its favour here is noise; it also is no new #1 to list)
            secondOut.promoted = cmp.meanDiff > 0 && cmp.z >= UNION.zAccept && !blocked && w2 !== top[0]._cand;
            if (blocked && cmp.meanDiff > 0 && cmp.z >= UNION.zAccept && w2 !== top[0]._cand) { sGuardStats.blocked++; unionGuardBlocked++; } // (Wave 95, §80)
          }
          if (secondOut.promoted) {
            polishUsed = log2;
            winnerSrc = w2Src === ch.src ? `${ch.src}+second` : `${w2Src}+second`;
            if (w1 !== top[0]._cand) displaced = { cand: w1, src: w1Src };
          } else { winner = w1; winnerSrc = w1Src; }
        } else secondOut.stopped = 'margin';
      }
    }
    // Wave 111b (proposal 3; constraints.polishCrossover: false = none): the crossover check. When the runner-up roster was polished,
    // the plan that did not win gives the winner each of its ships the winner lacks (crossoverMoves: one or two ships apart, the
    // ship with its polished loadout in the outgoing ship's place), checked like any polish step: the polish's checks (extraGate),
    // one fresh confirmation sample, d > 0 and z >= zAccept, --s-guard. big 7-3-1 (Wave 111): the two plans differed in one heavy
    // cruiser (妙高改 / 最上改) and the winner with the other's 最上改 was better than both.
    let crossOut = null;
    if (constraints.polishCrossover !== false && secondPair) {
      const other = winner === secondPair.w2 ? secondPair.w1 : secondPair.w2;
      const list = [];
      const seenX = new Set([extraKey(winner)]);
      if (other && other !== winner) {
        for (const mv of crossoverMoves(winner, pool, [other])) {
          const c = mv.cand;
          if (!extraGate(c, winner)) continue;
          const k = extraKey(c);
          if (seenX.has(k)) continue;
          seenX.add(k);
          c.moves = [...(winner.moves || []), mv.desc];
          list.push(c);
        }
      }
      if (list.length) {
        crossOut = { tried: list.length };
        if (nowMs() > tStart && nowMs() + (list.length + 1) * UNION.confirmTrials * estMsPerSortie() * 1.10 > hardDeadlineMs) { markTruncated('union_polish'); crossOut.stopped = 'time'; }
        else {
          const sdX = (seedC ^ CROSS_SALT) >>> 0;
          prefetch([winner, ...list].map((cand) => ({ cand, trials: UNION.confirmTrials, seed: sdX, collect: true })));
          polishSpent += (list.length + 1) * UNION.confirmTrials;
          const baseX = metricOf(winner, UNION.confirmTrials, sdX);
          const confX = list.map((c) => { const cp = pairedCompare(baseX, metricOf(c, UNION.confirmTrials, sdX), true); return { cand: c, src: 'cross', zC: cp.z, d: cp.meanDiff }; })
            .sort((a, b) => b.d - a.d);
          crossOut.best = { move: confX[0].cand.moves[confX[0].cand.moves.length - 1], z: Number(confX[0].zC.toFixed(2)), d: Number((100 * confX[0].d).toFixed(2)) };
          const bx = pickAccepted(winner, confX, sdX, true);
          if (bx) {
            crossOut.accepted = { move: bx.cand.moves[bx.cand.moves.length - 1], z: Number(bx.zC.toFixed(2)), d: Number((100 * bx.d).toFixed(2)) };
            winner = bx.cand;
            winnerSrc = `${winnerSrc}+cross`;
          }
        }
      }
    }
    // the winner becomes #1 (report-seed numbers like every TOP entry); the old #1 stays right behind it
    if (winner !== top[0]._cand) {
      const wSig = sigOf(winner);
      const deep = evaluate(winner, effFinalTrials, reportSeed, true);
      const entry = buildTopEntry({ cand: winner, deep, seed: reportSeed });
      entry.unionPromoted = { src: winnerSrc, ...(duelOut.promoted && !ngDropDuel ? { duel: duelOut.promoted } : {}), ...(polishUsed.some((x) => x.accepted) ? { polish: polishUsed.filter((x) => x.accepted).map((x) => x.accepted) } : {}), ...(secondOut && secondOut.promoted ? { second: { src: secondOut.src, z: secondOut.z, d: secondOut.d } } : {}), ...(crossOut && crossOut.accepted ? { cross: crossOut.accepted } : {}) };
      const at = top.findIndex((t) => sigOf(t._cand) === wSig);
      if (at >= 0) top.splice(at, 1);
      top.unshift(entry);
      if (displaced && !top.some((t) => sigOf(t._cand) === sigOf(displaced.cand))) {
        const e2 = buildTopEntry({ cand: displaced.cand, deep: evaluate(displaced.cand, effFinalTrials, reportSeed, true), seed: reportSeed });
        e2.unionPromoted = { src: displaced.src };
        top.splice(1, 0, e2);
      }
      if (top.length > TOP_MAX) top.length = TOP_MAX; // (geminireview2 §50: a new plan pushes out the last entry)
      fillVsTop1();
    } else if (displaced && !top.some((t) => sigOf(t._cand) === sigOf(displaced.cand))) {
      // (Wave 102, geminireview3 §86-4: the night cut-in check's loser is listed right behind the winner also when the winner is
      // the #1 as it was -- only that check sets displaced with an unchanged #1)
      const e2 = buildTopEntry({ cand: displaced.cand, deep: evaluate(displaced.cand, effFinalTrials, reportSeed, true), seed: reportSeed });
      e2.unionPromoted = { src: displaced.src };
      top.splice(1, 0, e2);
      if (top.length > TOP_MAX) top.length = TOP_MAX;
      fillVsTop1();
    }
    unionStats = { branches: branchesOut, duel: duelOut, polish: polishOut, ...(polishGunSpent ? { gunSorties: polishGunSpent } : {}), ...(Object.keys(polishSideSpent).length ? { sideSorties: polishSideSpent } : {}), ...(cutBandStat.cuts ? { cutBand: cutBandStat } : {}), ...(secondOut ? { second: secondOut } : {}), ...(crossOut ? { cross: crossOut } : {}), ...(ngCheck ? { nightGunCheck: ngCheck } : {}), promoted: top[0].unionPromoted ? winnerSrc : null, ...(unionDropped ? { dropped: unionDropped } : {}),
      ...(unionGuardBlocked ? { sGuardBlocked: unionGuardBlocked } : {}),
      sorties: totalSimSorties - sU0, ms: Math.round(nowMs() - tU0) };
    // (geminireview2 §49: a branch that failed is no longer silent -- a note on #1; the result stands on the other challengers)
    const brErr = branchesOut.filter((b) => b.error);
    if (brErr.length && top[0]) top[0].warnings.push(`并集附加搜索的分支未能运行（${brErr.map((b) => `${b.name}：${b.error}`).join('；')}），本次结果来自默认搜索、它自己的前几名与终局换船。`);
  }
  // Wave 26: current loadout of the fixed roster vs #1, paired on the Pass B report seed (top1's report-seed evaluation is cached)
  let currentInfo = null;
  if (currentCand && currentEval && top.length) {
    const t1Deep = evaluate(top[0]._cand, effFinalTrials, reportSeed, true);
    const cmp = pairedCompare(currentEval.trialMetrics[vsKey], t1Deep.trialMetrics[vsKey], true);
    currentInfo = {
      label: '当前配装',
      seed: reportSeed,
      trials: effFinalTrials,
      rates: currentEval.rates,
      ci95: currentEval.ci95,
      ci95Bounds: currentEval.ci95Bounds,
      avgCost: currentEval.avgCost,
      metric: vsKey,
      top1DeltaPct: isCountLike ? null : Number((cmp.meanDiff * 100).toFixed(1)),
      ci95Pct: isCountLike ? null : Number((cmp.ci95 * 100).toFixed(1)),
      ...(isCountLike ? { kind: isCostCount ? 'costCount' : 'count', value: OBJ.countMean(currentEval, objective), top1Delta: Number(cmp.meanDiff.toFixed(3)), ci95: Number(cmp.ci95.toFixed(3)) } : {}),
      z: Number(cmp.z.toFixed(2)),
      // Wave 31: cost-count -> cost per target unit of the current loadout and #1 (top1DeltaCostPer = #1 - current,
      // negative = #1 cheaper; costPerZ > 0 = #1 cheaper per unit, paired 1-DoF linearized test on the report seed)
      ...(isCostCount ? (() => {
        const lin = pairedLinearizedCostRatio(costArr(currentEval), currentEval.trialMetrics[rs.key], costArr(t1Deep), t1Deep.trialMetrics[rs.key]);
        const ok = lin.rBase != null && rs.costPerOf(currentEval) != null && rs.costPerOf(t1Deep) != null;
        return { costPer: rs.costPerOf(currentEval), top1CostPer: rs.costPerOf(t1Deep), top1DeltaCostPer: ok ? Number((-lin.diffRatio).toFixed(1)) : null, ci95CostPer: ok ? Number((1.96 * lin.se).toFixed(1)) : null, costPerZ: ok ? zLinOrNull(lin) : null, z: zOrNull(cmp) };
      })() : {}),
      missingItems: currentMissing,
      reportOnly: currentReportOnly,
      notice: [
        currentMissing ? `当前配装中 ${currentMissing} 件装备不在可用仓库，已留空` : null,
        currentBanned.length ? `当前配装含禁用装备 ${currentBanned.length} 件（${currentBanned.slice(0, 6).join('、')}${currentBanned.length > 6 ? ' 等' : ''}），以上为去掉这些装备后的数值，仅作对照` : null,
        currentRotated ? '当前配装按舰队原站位评估（其旗舰不满足旗舰限制，仅作对照，不参与排名）' : null,
        currentRuleViolation ? '当前配装不满足必带装备约束（仅作对照，不参与排名）' : null,
        currentLbasNotes.length ? `基地航空队占用了当前配装的机体：${currentLbasNotes.join('、')}（该格留空评估）` : null,
      ].filter(Boolean).join('；') || null,
      ...(currentLbasNotes.length ? { lbasConflicts: currentLbasNotes.slice() } : {}),
    };
  }
  // Wave 27 (Phase B) --compare-sparkle: the TOP N plans unchanged, re-run at the other morale (>= 50 -> 49, else 85) on the
  // SAME sample seed and trials as their report numbers (the main-morale side is a cache hit, so it equals the report exactly).
  let sparkleCompareSkipped = null;
  if (compareSparkleN > 0 && top.length && condOverride != null) {
    const altCond = condOverride >= 50 ? 49 : 85;
    const nCmp = Math.min(compareSparkleN, top.length);
    if (nowMs() + nCmp * effFinalTrials * estMsPerSortie() * 1.15 >= hardDeadlineMs) {
      sparkleCompareSkipped = '剩余时间预算不足';
      markTruncated('sparkle_compare'); // Wave 36
    } else {
      prefetch(top.slice(0, nCmp).map((e) => ({ cand: e._cand, trials: effFinalTrials, seed: e._seed, collect: true, cond: altCond })));
      for (let i = 0; i < nCmp; i++) {
        const e = top[i];
        const mainEv = evaluate(e._cand, effFinalTrials, e._seed, true);
        const altEv = evaluate(e._cand, effFinalTrials, e._seed, true, altCond);
        e.sparkleCompare = CM.buildSparkleCompare(mainEv, altEv, condOverride, altCond, effFinalTrials, e._seed);
      }
    }
  }
  // Wave 27 (Phase B) --pareto: among the Stage 4 Pass A pool (selection sample), the plan with the lowest cost per S whose
  // S rate is within paretoGapPct of #1's; reported on #1's report seed (independent of the selection -> no winner's curse).
  // Wave 31 (C2b): --pareto of the count objectives (nodeS / kills): cost per target unit instead of cost per boss S.
  // Gap = relative: count >= #1's count x (1 - paretoGapPct / 100) on the Pass A sample. cheaper / cheaperSignificant compare
  // the cost per target unit with #1 on #1's report seed (paired 1-DoF linearized test, z >= 1.64 one-sided).
  let paretoCand = null; // Wave 40: the plan behind a full paretoAlt entry (linked to a TOP entry it was folded into)
  // (geminireview2 §50) the Pass A row of #1. A union-promoted #1 never took part in the Pass A ranking: its row is evaluated
  // here on the Pass A sample (same seed and trials as every row) and it joins the scan like the Pass A plans.
  const paretoRows = () => {
    const t1Cand = top[0]._cand;
    const hit = rankedAll.find((x) => x.cand === t1Cand);
    if (hit) return { t1Rank: hit, rows: rankedKept };
    const t1Rank = { cand: t1Cand, rkEval: evaluate(t1Cand, effRankTrials, finalSeed, true) };
    return { t1Rank, rows: [t1Rank, ...rankedKept] };
  };
  // the pareto re-check sample is #1's report sample: selection-free unless the tie-break chose #1 on it
  const t1FromTiebreak = () => !!(top[0] && top[0].reorderedByTiebreak && top[0].reorderedByTiebreak.promoted);
  const buildCountParetoAlt = () => {
    const pk = OBJ.metricKeyOf(objective);
    const t1Cand = top[0]._cand;
    const { t1Rank, rows } = paretoRows();
    let best = null;
    if (t1Rank) {
      const floorN = OBJ.countMean(t1Rank.rkEval, objective) * (1 - paretoGapPct / 100);
      for (const x of rows) {
        const c = OBJ.costPerTargetOf(x.rkEval, objective);
        if (c == null || OBJ.countMean(x.rkEval, objective) < floorN) continue;
        if (!best || c < OBJ.costPerTargetOf(best.rkEval, objective)) best = x;
      }
    }
    if (!best) return { kind: 'count', skipped: '排序样本中没有目标计数 > 0 的候选', gapPct: paretoGapPct };
    if (best.cand === t1Cand) return { kind: 'count', sameAsTop1: true, gapPct: paretoGapPct };
    const seedP = top[0]._seed;
    const nEval = 1 + (baselineEval ? 1 : 0);
    if (nowMs() + nEval * effFinalTrials * estMsPerSortie() * 1.15 >= hardDeadlineMs) {
      markTruncated('pareto'); // Wave 36
      return { kind: 'count', skipped: '剩余时间预算不足', gapPct: paretoGapPct };
    }
    prefetch([best.cand, ...(baselineEval ? [templateBaselineCand] : [])].map((cand) => ({ cand, trials: effFinalTrials, seed: seedP, collect: true })));
    const deep = evaluate(best.cand, effFinalTrials, seedP, true);
    const baseP = baselineEval ? evaluate(templateBaselineCand, effFinalTrials, seedP, true) : null;
    const t1Deep = evaluate(t1Cand, effFinalTrials, seedP, true);
    const entry = buildTopEntry({ cand: best.cand, deep, seed: seedP }, baseP);
    paretoCand = best.cand; // Wave 40
    delete entry._trialMetrics; delete entry._deep; delete entry._cand; delete entry._seed;
    const cmpN = pairedCompare(t1Deep.trialMetrics[pk], deep.trialMetrics[pk], true);
    const cmpS = pairedCompare(t1Deep.trialMetrics.bossS, deep.trialMetrics.bossS, true);
    const lin = pairedLinearizedCostRatio(costArr(t1Deep), t1Deep.trialMetrics[pk], costArr(deep), deep.trialMetrics[pk]);
    const c1 = OBJ.costPerTargetOf(t1Deep, objective);
    const c2 = OBJ.costPerTargetOf(deep, objective);
    const linOk = lin.se > 0 && c1 != null && c2 != null;
    const bk = pairedCompare(t1Deep.trialMetrics.buckets, deep.trialMetrics.buckets, true);
    const deltaCostPer = linOk ? Number((-lin.diffRatio).toFixed(1)) : null;
    const n1 = OBJ.countMean(t1Deep, objective);
    const deltaRelPct = n1 > 0 ? Number(((cmpN.meanDiff / n1) * 100).toFixed(1)) : null;
    const promoted = t1FromTiebreak();
    const selectionNote = promoted
      ? '#1 由加赛升位，复验使用的加赛样本参与了 #1 的选择，对比并非完全无选择偏差'
      : (tiebreakCands && tiebreakCands.includes(best.cand) ? '该方案的报告样本曾触发加赛（显著领先 #1），复验样本参与了选择，对比并非完全无选择偏差' : null);
    return {
      ...entry,
      kind: 'count',
      metric: pk,
      gapPct: paretoGapPct,
      seed: seedP,
      trials: effFinalTrials,
      passARates: best.rkEval.rates,
      passACostPer: OBJ.costPerTargetOf(best.rkEval, objective),
      top1PassACostPer: OBJ.costPerTargetOf(t1Rank.rkEval, objective),
      top1CostPer: c1,
      costPer: c2,
      delta: Number(cmpN.meanDiff.toFixed(3)),
      ci95: Number(cmpN.ci95.toFixed(3)),
      zCount: zOrNull(cmpN),
      deltaRelPct,
      deltaSPct: Number((cmpS.meanDiff * 100).toFixed(1)),
      ci95SPct: Number((cmpS.ci95 * 100).toFixed(1)),
      zS: Number(cmpS.z.toFixed(2)),
      deltaCostPer,
      // cheaper: lower cost per target unit than #1 on the independent re-check (point estimate); cheaperSignificant: z >= 1.64
      cheaper: deltaCostPer != null && deltaCostPer < 0,
      cheaperSignificant: deltaCostPer != null && deltaCostPer < 0 && linOk && lin.z >= 1.64,
      ci95CostPer: linOk ? Number((1.96 * lin.se).toFixed(1)) : null,
      costPerZ: linOk ? zLinOrNull(lin) : null, // > 0 = cheaper per target unit than #1
      deltaBuckets: Number(bk.meanDiff.toFixed(2)),
      withinGap: deltaRelPct == null || deltaRelPct >= -paretoGapPct,
      selectionNote,
    };
  };
  let paretoAlt;
  if (paretoOn) {
    if (objective === 'costPerS') {
      paretoAlt = { skipped: 'costPerS 目标本身就是最省方案，--pareto 不适用' };
    } else if (isCostCount) {
      paretoAlt = { skipped: `${objective} 目标本身就是最省方案，--pareto 不适用` };
    } else if (tpObj) {
      paretoAlt = { skipped: 'tp 目标的省资源版本请用 --obj tp --per-cost（costPerTpClear：清空期望综合成本最低）' }; // (Wave 61b)
    } else if (isCount && top.length) {
      // Wave 31 (C2b): count objectives -> among the Pass A pool, the plan with the lowest cost per target unit whose target
      // count is within paretoGapPct % (relative) of #1's; re-checked on #1's report seed like the boss-S version.
      paretoAlt = buildCountParetoAlt();
    } else if (!top.length) {
      paretoAlt = { skipped: '没有可比较的方案' };
    } else {
      const t1Cand = top[0]._cand;
      const { t1Rank, rows } = paretoRows();
      let best = null;
      if (t1Rank) {
        const s1 = t1Rank.rkEval.rates.bossS;
        for (const x of rows) {
          const c = x.rkEval.avgCost.costPerBossS;
          if (c == null || x.rkEval.rates.bossS < s1 - paretoGapPct) continue;
          if (!best || c < best.rkEval.avgCost.costPerBossS) best = x;
        }
      }
      // geminireview3 §99 (PARETO_CV; constraints.paretoCvAir: false = none): the search ranks by boss S, so a carrier plan whose
      // plane layout changes the cost but hardly the S keeps whatever layout its start had (live 4-5 [965]: the short-route
      // 2CV + CL + 3DD plan ended with 1 FM-2 in Ranger's small slot, 制空 62, 6689 per S; the review's layout -- Ranger all
      // attack planes, 翔鶴 one 紫電改二 in a big slot -- 5936 per S at +1.1pp S). The cheapest plan is offered again with its
      // carrier planes laid out anew, the simulation deciding by cost per boss S: the Wave 80 re-solve (carrierAirVariants: attack
      // value per air power at its own air power, the parity / AS lines of its route's peak enemy air, +10% each, no window) and
      // the carriers' division of labour (cvShapeGen with PARETO_CV.shape: every fighter-slot count per carrier from none to all,
      // equal-size slots from either end, attack planes held only / with free ones, fighter-bombers, no air power window).
      // Screened on PARETO_CV.screenTrials of the Pass A seed (inside the gap + screenSlackPp), the PARETO_CV.keep cheapest per
      // boss S measured on the Pass A sample, the finalKeep cheapest inside the gap there and the plan itself on finalTrials of the
      // Pass A seed: the cheapest still inside the gap and cheaper than the plan replaces it (its Pass A figures are then those of
      // the finalTrials sample; re-checked on #1's report sample like any alternative).
      const paretoBase0 = best; // (§99: the plan before the carrier step -- the surface step starts from both)
      let paretoCvAirInfo = null;
      if (best && paretoCvAirOn && best.cand.slots.some((sl) => isCarrier(sl.ship))) {
        const s1 = t1Rank.rkEval.rates.bossS;
        const rc = effRc(best.cand) || undefined;
        const shipsB = materializeCandidate(best.cand, pool);
        const maxE = routeMaxEnemyAirPower(shipsB, mapDef, hqLevel, gaugePhase, false, rc, features.lbasFpScale || null, gaugeLeft);
        const curAP = candAirPower(best.cand, pool);
        const targets = [{ T: curAP, tag: '' }];
        if (maxE > 0) {
          const par = Math.floor((2 * maxE) / 3) + 1, as = Math.ceil(1.5 * maxE);
          for (const [T, tag] of [[par, '均势线'], [Math.ceil(par * 1.1), '均势线+10%'], [as, '空优线'], [Math.ceil(as * 1.1), '空优线+10%']]) if (!targets.some((q) => q.T === T)) targets.push({ T, tag });
        }
        const airVs = carrierAirVariants(best.cand, pool, { subs: !!features.hasEnemySubs, install: !!features.bossHasInstallation, fleetAP: curAP, targets, fewSlots: constraints.unionCvFewSlots !== false });
        const shapeVs = cvShapeGen(best.cand, PARETO_CV.shape).map((x) => ({ cand: x.cand, desc: x.desc.replace(/^终选/, '') }));
        const seenV = new Set([candidateSignature(best.cand, pool, runRc)]);
        const vs = [];
        for (const v of [...airVs, ...shapeVs]) {
          if (rulesGate && !rulesGate(v.cand)) continue;
          const sg = candidateSignature(v.cand, pool, runRc);
          if (seenV.has(sg)) continue;
          seenV.add(sg);
          vs.push(v);
        }
        const nKeep = Math.min(PARETO_CV.keep, vs.length);
        if (vs.length && nowMs() + (vs.length * PARETO_CV.screenTrials + nKeep * effRankTrials + (PARETO_CV.finalKeep + 1) * PARETO_CV.finalTrials) * estMsPerSortie() * 1.15 < hardDeadlineMs) {
          prefetch(vs.map((v) => ({ cand: v.cand, trials: PARETO_CV.screenTrials, seed: finalSeed, collect: false })));
          const scr = vs.map((v) => ({ v, ev: evaluate(v.cand, PARETO_CV.screenTrials, finalSeed, false) }))
            .filter((x) => x.ev.avgCost.costPerBossS != null && x.ev.rates.bossS >= s1 - paretoGapPct - PARETO_CV.screenSlackPp)
            .sort((a, b) => a.ev.avgCost.costPerBossS - b.ev.avgCost.costPerBossS)
            .slice(0, nKeep);
          prefetch(scr.map((x) => ({ cand: x.v.cand, trials: effRankTrials, seed: finalSeed, collect: collectRank })));
          // (the layouts inside the gap on the Pass A sample, cheapest first; the PARETO_CV.finalKeep cheapest and the plan itself
          //  measured once more on PARETO_CV.finalTrials of the Pass A seed: ~4% per-S differences are noise at 1800 trials)
          const fin = scr.map((x) => ({ v: x.v, ev: evaluate(x.v.cand, effRankTrials, finalSeed, collectRank) }))
            .filter((x) => x.ev.avgCost.costPerBossS != null && x.ev.rates.bossS >= s1 - paretoGapPct)
            .sort((p, q) => p.ev.avgCost.costPerBossS - q.ev.avgCost.costPerBossS)
            .slice(0, PARETO_CV.finalKeep);
          let pick = null, base = null;
          const nF = Math.max(PARETO_CV.finalTrials, effRankTrials);
          if (fin.length) {
            prefetch([best.cand, ...fin.map((x) => x.v.cand)].map((cand) => ({ cand, trials: nF, seed: finalSeed, collect: collectRank })));
            base = evaluate(best.cand, nF, finalSeed, collectRank);
            for (const x of fin) {
              const ev = evaluate(x.v.cand, nF, finalSeed, collectRank);
              const c = ev.avgCost.costPerBossS;
              if (c == null || ev.rates.bossS < s1 - paretoGapPct || !(c < (pick ? pick.rkEval.avgCost.costPerBossS : base.avgCost.costPerBossS != null ? base.avgCost.costPerBossS * (1 - PARETO_CV.minGainPct / 100) : Infinity))) continue;
              pick = { v: x.v, rkEval: ev };
            }
          }
          paretoCvAirInfo = { tried: vs.length, airVariants: airVs.length, shapes: shapeVs.length, measured: scr.length, final: fin.length,
            ...(pick ? { move: pick.v.desc, fromCostPerBossS: base.avgCost.costPerBossS, fromRates: base.rates, trials: nF } : {}) };
          if (pick) {
            const c = cloneCandidate(pick.v.cand);
            c.moves = [...(best.cand.moves || []), `省资备选:${pick.v.desc}`];
            best = { cand: c, rkEval: pick.rkEval };
          }
        } else if (vs.length) {
          paretoCvAirInfo = { tried: vs.length, skipped: 'time' };
          markTruncated('pareto');
        }
      }
      // geminireview3 §99 (PARETO_SURF; constraints.paretoSurface: false = none): the surface ships of the alternative too, jointly
      // with the carriers (live 4-5 [965], 30000 paired trials: the carrier layout alone 6689 -> 6089 per S; the review's plan 5936
      // has Johnston's single-sonar kit as well, and its carriers are the cheaper ones only with that kit -- an interaction). Surface
      // variants of the plan before and after the carrier step: the Stage 2FA whole-fleet assignment (fleetAssignVariants: DD modes
      // -- two guns + radar / two guns + single sonar / sonar + depth charge + gun --, one or two ships at a time, the fleet-wide gun
      // re-assignment, the OASW repair) and the anti-installation concentration (aiConcGen); screened / measured like the carrier
      // layouts (600 trials, the PARETO_CV.keep cheapest on the Pass A sample); the PARETO_SURF.reshape cheapest inside the gap get
      // their own carrier layouts (as above), measured the same way; the PARETO_CV.finalKeep cheapest of everything and the current
      // alternative on PARETO_CV.finalTrials: the cheapest inside the gap and cheaper than it replaces it.
      let paretoSurfInfo = null;
      if (best && paretoSurfOn) {
        const s1 = t1Rank.rkEval.rates.bossS;
        const sigOf = (c) => candidateSignature(c, pool, runRc);
        const seenS = new Set([sigOf(best.cand)]);
        const addTo = (arr, base, c, desc) => {
          if (rulesGate && !rulesGate(c)) return;
          const sg = sigOf(c);
          if (seenS.has(sg)) return;
          seenS.add(sg);
          const x = cloneCandidate(c);
          x.label = base.label;
          x.moves = [...(base.moves || []), `省资备选:${desc}`];
          arr.push({ cand: x, desc });
        };
        const surfOf = (base) => {
          const out = [];
          for (const v of fleetAssignVariants(base, pool, { subs: !!features.hasEnemySubs, pureASW: !!features.isPureASWMap && constraints.stage2PureAswModes !== true, exJoint: features.exJoint, rulesGate, runRc,
            daFit: constraints.ddModeDAFit !== false, keepDA: constraints.ddFillKeepDA !== false, nightCv: features.nightCvFirst, highLuck: ddLuckFaOn, maxCombos: PARETO_SURF.maxCombos })) addTo(out, base, v.cand, v.desc.replace(/^整队分配\(|\)$/g, ''));
          for (const v of aiConcGen(base)) addTo(out, base, v.cand, v.desc);
          return out;
        };
        const cvOf = (base) => {
          if (!base.slots.some((sl) => isCarrier(sl.ship))) return [];
          const out = [];
          for (const v of cvShapeGen(base, PARETO_CV.shape)) addTo(out, base, v.cand, v.desc.replace(/^终选/, ''));
          return out;
        };
        // (screen on PARETO_CV.screenTrials, the PARETO_CV.keep cheapest on the Pass A sample; returns those inside the gap, cheapest first)
        const rounds = (vs) => {
          if (!vs.length) return [];
          prefetch(vs.map((v) => ({ cand: v.cand, trials: PARETO_CV.screenTrials, seed: finalSeed, collect: false })));
          const scr = vs.map((v) => ({ v, ev: evaluate(v.cand, PARETO_CV.screenTrials, finalSeed, false) }))
            .filter((x) => x.ev.avgCost.costPerBossS != null && x.ev.rates.bossS >= s1 - paretoGapPct - PARETO_CV.screenSlackPp)
            .sort((a, b) => a.ev.avgCost.costPerBossS - b.ev.avgCost.costPerBossS)
            .slice(0, PARETO_CV.keep);
          prefetch(scr.map((x) => ({ cand: x.v.cand, trials: effRankTrials, seed: finalSeed, collect: collectRank })));
          return scr.map((x) => ({ v: x.v, ev: evaluate(x.v.cand, effRankTrials, finalSeed, collectRank) }))
            .filter((x) => x.ev.avgCost.costPerBossS != null && x.ev.rates.bossS >= s1 - paretoGapPct)
            .sort((a, b) => a.ev.avgCost.costPerBossS - b.ev.avgCost.costPerBossS);
        };
        const bases = paretoBase0 && paretoBase0.cand !== best.cand ? [best.cand, paretoBase0.cand] : [best.cand];
        const surf = bases.flatMap(surfOf);
        const nF = Math.max(PARETO_CV.finalTrials, effRankTrials);
        const estS = (surf.length * PARETO_CV.screenTrials + 2 * PARETO_CV.keep * effRankTrials + PARETO_SURF.reshape * PARETO_CV.shape.max * PARETO_CV.screenTrials + (PARETO_CV.finalKeep + 1) * nF);
        if (surf.length && nowMs() + estS * estMsPerSortie() * 1.15 < hardDeadlineMs) {
          const r1 = rounds(surf);
          const joint = r1.slice(0, PARETO_SURF.reshape).flatMap((x) => cvOf(x.v.cand));
          const r2 = rounds(joint);
          const fin = [...r1, ...r2].sort((a, b) => a.ev.avgCost.costPerBossS - b.ev.avgCost.costPerBossS).slice(0, PARETO_CV.finalKeep);
          let pick = null, base = null;
          if (fin.length) {
            prefetch([best.cand, ...fin.map((x) => x.v.cand)].map((cand) => ({ cand, trials: nF, seed: finalSeed, collect: collectRank })));
            base = evaluate(best.cand, nF, finalSeed, collectRank);
            for (const x of fin) {
              const ev = evaluate(x.v.cand, nF, finalSeed, collectRank);
              const c = ev.avgCost.costPerBossS;
              if (c == null || ev.rates.bossS < s1 - paretoGapPct || !(c < (pick ? pick.rkEval.avgCost.costPerBossS : base.avgCost.costPerBossS != null ? base.avgCost.costPerBossS * (1 - PARETO_CV.minGainPct / 100) : Infinity))) continue;
              pick = { v: x.v, rkEval: ev };
            }
          }
          paretoSurfInfo = { surface: surf.length, joint: joint.length, measured: r1.length + r2.length, final: fin.length,
            ...(pick ? { move: pick.v.cand.moves.slice(((paretoBase0 || best).cand.moves || []).length).join(' → ') || pick.v.desc, fromCostPerBossS: base.avgCost.costPerBossS, fromRates: base.rates, trials: nF } : {}) };
          if (pick) best = { cand: pick.v.cand, rkEval: pick.rkEval };
        } else if (surf.length) {
          paretoSurfInfo = { surface: surf.length, skipped: 'time' };
          markTruncated('pareto');
        }
      }
      if (!best) {
        paretoAlt = { skipped: '排序样本中没有 S 胜率 > 0 的候选', gapPct: paretoGapPct };
      } else if (best.cand === t1Cand) {
        paretoAlt = { sameAsTop1: true, gapPct: paretoGapPct, ...(paretoCvAirInfo ? { cvAir: paretoCvAirInfo } : {}), ...(paretoSurfInfo ? { surface: paretoSurfInfo } : {}) };
      } else {
        const seedP = top[0]._seed;
        const nEval = 1 + (baselineEval ? 1 : 0);
        if (nowMs() + nEval * effFinalTrials * estMsPerSortie() * 1.15 >= hardDeadlineMs) {
          paretoAlt = { skipped: '剩余时间预算不足', gapPct: paretoGapPct };
          markTruncated('pareto'); // Wave 36
        } else {
          prefetch([best.cand, ...(baselineEval ? [templateBaselineCand] : [])].map((cand) => ({ cand, trials: effFinalTrials, seed: seedP, collect: true })));
          const deep = evaluate(best.cand, effFinalTrials, seedP, true);
          const baseP = baselineEval ? evaluate(templateBaselineCand, effFinalTrials, seedP, true) : null;
          const t1Deep = evaluate(t1Cand, effFinalTrials, seedP, true);
          const entry = buildTopEntry({ cand: best.cand, deep, seed: seedP }, baseP);
          paretoCand = best.cand; // Wave 40
          delete entry._trialMetrics; delete entry._deep; delete entry._cand; delete entry._seed;
          const cmpS = pairedCompare(t1Deep.trialMetrics.bossS, deep.trialMetrics.bossS, true);
          const lin = pairedLinearizedCostPerS(costArr(t1Deep), t1Deep.trialMetrics.bossS, costArr(deep), deep.trialMetrics.bossS);
          const linOk = lin.se > 0 && t1Deep.avgCost.costPerBossS != null && deep.avgCost.costPerBossS != null;
          const bk = pairedCompare(t1Deep.trialMetrics.buckets, deep.trialMetrics.buckets, true);
          const deltaSPct = Number((cmpS.meanDiff * 100).toFixed(1));
          const deltaCostPerS = linOk ? deep.avgCost.costPerBossS - t1Deep.avgCost.costPerBossS : null;
          // the re-check sample is independent of the Pass A selection, except when a tie-break used it: #1 promoted on the
          // tie-break seed, or the alternative is the challenger whose report sample triggered the tie-break
          const promoted = t1FromTiebreak();
          const selectionNote = promoted
            ? '#1 由加赛升位，复验使用的加赛样本参与了 #1 的选择，对比并非完全无选择偏差'
            : (tiebreakCands && tiebreakCands.includes(best.cand) ? '该方案的报告样本曾触发加赛（显著领先 #1），复验样本参与了选择，对比并非完全无选择偏差' : null);
          paretoAlt = {
            ...entry,
            gapPct: paretoGapPct,
            seed: seedP,
            trials: effFinalTrials,
            passARates: best.rkEval.rates,
            passACostPerBossS: best.rkEval.avgCost.costPerBossS,
            top1PassACostPerBossS: t1Rank.rkEval.avgCost.costPerBossS,
            deltaSPct,
            ci95SPct: Number((cmpS.ci95 * 100).toFixed(1)),
            zS: Number(cmpS.z.toFixed(2)),
            deltaCostPerS,
            // cheaper: lower cost per S than #1 on the independent re-check (point estimate); cheaperSignificant: z >= 1.64
            cheaper: deltaCostPerS != null && deltaCostPerS < 0,
            cheaperSignificant: deltaCostPerS != null && deltaCostPerS < 0 && linOk && lin.z >= 1.64,
            ci95CostPerS: linOk ? Math.round(1.96 * lin.se) : null,
            costPerSZ: linOk ? Number(lin.z.toFixed(2)) : null, // > 0 = cheaper per S than #1
            deltaBuckets: Number(bk.meanDiff.toFixed(2)),
            withinGap: deltaSPct >= -paretoGapPct,
            selectionNote,
            ...(paretoCvAirInfo ? { cvAir: paretoCvAirInfo } : {}), // (§99: the carrier air re-solve of the alternative)
            ...(paretoSurfInfo ? { surface: paretoSurfInfo } : {}), // (§99: the surface + carrier step)
          };
        }
      }
    }
  }
  // Wave 104 (geminireview3 §87 M2, --support auto): the #1 fleet with no support / en-route only / boss only / both (+ the light
  // automatic fleets for cost-ratio objectives) on its own report sample, paired; the recommendation is the best objective
  // scalar. The TOP itself is the search under both supports (no re-ranking). Optional stage: cut when the time is short.
  let supportCompareSkipped = null;
  if (supportCtx && supportRun.compare && top.length) {
    const e0 = top[0];
    const variants = SPP.compareVariants(supportRun, OBJ.isRatioObjective(objective));
    if (nowMs() + variants.length * effFinalTrials * estMsPerSortie() * 1.15 >= hardDeadlineMs) {
      supportCompareSkipped = '剩余时间预算不足';
      markTruncated('support_compare');
    } else {
      const vc = variants.map((v) => {
        const c = cloneCandidate(e0._cand);
        delete c.supportMode; delete c.supportTier; delete c.supportOrder;
        if (v.order) c.supportOrder = v.order;
        if (v.mode !== 'both') c.supportMode = v.mode;
        if (v.tier !== 'full') c.supportTier = v.tier;
        return { v, c };
      });
      prefetch(vc.map((x) => ({ cand: x.c, trials: effFinalTrials, seed: e0._seed, collect: true })));
      const evals = vc.map((x) => {
        const res = evaluate(x.c, effFinalTrials, e0._seed, true);
        return { v: x.v, res, value: OBJ.objectiveScalar(res, objective, constraints), metric: OBJ.metricValue(res, objective) };
      });
      const sum = SPP.summarizeVariants(evals, vsKey, pairedCompare);
      e0.supportCompare = { metric: vsKey, trials: effFinalTrials, seed: e0._seed, rows: sum.rows, recommended: { mode: sum.best.mode, tier: sum.best.tier, ...(sum.best.order ? { order: sum.best.order } : {}), label: sum.best.label } };
    }
  }
  // Wave 36: --compare-sparkle / --pareto are cut after the TOP entries were built -> add the mild note to every entry so the
  // per-plan warnings match truncatedStages (no-op without such a cut)
  const lateCut = truncatedStages.filter((t) => t === 'sparkle_compare' || t === 'pareto' || t === 'support_compare');
  if (lateCut.length) {
    const note = `可选附加对比因时间预算未完整执行（${lateCut.map((t) => TRUNCATION_STAGE_ZH[t]).join('、')}），不影响 TOP 方案与最终复验。`;
    for (const x of top) if (Array.isArray(x.warnings) && !x.warnings.includes(note)) x.warnings.push(note);
  }
  // Wave 40: variants summary of the folded same-fleet candidates (also after a tie-break promotion rebuilt the entries)
  for (const x of top) { const v = variantsByCand.get(x._cand); if (v) x.variants = v; }
  // --pareto picks from the whole Pass A pool: when its plan is a folded variant of a shown entry, link the two
  if (paretoCand && paretoAlt && foldTop) {
    const g = foldGroups.find((gr) => gr.variants.some((v) => v.cand === paretoCand));
    const rank = g ? top.findIndex((x) => x._cand === g.head.cand) : -1;
    if (rank >= 0 && top[rank].variants) {
      paretoAlt.variantOfRank = rank + 1;
      top[rank].variants = { ...top[rank].variants, paretoAlt: true };
      top[rank].variants.text = TF.variantsText(top[rank].variants);
    }
  }
  // shown entries only (Pass B low-reach drops and their variants are not counted)
  const topFoldStats = foldTop ? { folded: top.reduce((a, x) => a + (x.variants ? x.variants.count : 0), 0), fleets: top.length } : null;
  // Wave 65 (geminireview §43 P3b): #2 statistically tied with #1 on the objective (vsTop1.tied: |z| < 1.96 on the paired report
  // sample, the "≈ 与 #1 统计上无显著差异" line) and >= COST_TIE_HINT_PCT % cheaper per objective unit (composite cost / metric;
  // bossS: the shown 每S综合) -> one hint. No ranking change (Stage 4 ranks by the objective only); a top-level result key,
  // outside top / stats (the pinned hashes cover those). Not for the cost objectives themselves.
  // (Wave 79, geminireview2 §62: a union #1 next to an entry reported from the tie-break sample -> #1 on that sample, as vsTop1)
  const costTieTop = (top.length >= 2 && top[0].unionPromoted && top[1]._seed !== top[0]._seed)
    ? (() => { const ev = evaluate(top[0]._cand, effFinalTrials, top[1]._seed, true); return [{ ...top[0], result: { ...top[0].result, avgCost: ev.avgCost }, _deep: ev }, ...top.slice(1)]; })()
    : top;
  const costTieHint = (top.length >= 2 && !isCostCount && objective !== 'costPerS' && !tpObj) ? costTieHintOf(costTieTop, vsKey, paretoOn) : null;
  // Benchmark only: constraints._exportCands -> result._export = the shown TOP and the Pass A pool (rank order) as plain JSON
  const exportOut = constraints._exportCands
    ? { poolSig: poolSigOf(pool), simMsPerSortie: estMsPerSortie(), runMs: nowMs() - tStart, top: top.map((x) => serializeCandidate(x._cand)), ranked: rankedAll.map((x) => ({ cand: serializeCandidate(x.cand), rankScore: x.rankScore })), ...(wideStats ? { wide: wideStats } : {}) }
    : null;
  top.forEach((x) => { delete x._trialMetrics; delete x._deep; delete x._cand; delete x._seed; });

  return {
    ...(exportOut ? { _export: exportOut } : {}),
    mode: 'global',
    mapId,
    seed,
    objective,
    condUsed: condOverride == null ? 'snapshot' : condOverride,
    ...(gaugeLeft != null ? { gaugePhase, gaugeLeft } : {}), // Wave 33d (only when the run set gaugeLeft)
    elapsedMs: nowMs() - tStart,
    // Wave 72: machine speed (top-level, outside stats): k < 1 = the default safety cap was widened by 1 / k (capMs)
    ...(runSpeed ? { speedScale: { ...runSpeed, widened: speedK < 1, capMs: Number.isFinite(maxWallCapMs) ? maxWallCapMs : null } } : {}),
    truncatedByWallClock,
    stats: {
      rawSkeletons: rawSkeletons.length,
      ...(hullProbeStats ? { hullProbe: hullProbeStats } : {}), // Wave 74
      ...(unionStats ? { union: unionStats } : {}), // Wave 75
      truncatedSkeletons,
      truncatedByWallClock,
      truncatedStages,
      wallCapMs: totalWallBudgetMs,
      effectiveRankTrials: effRankTrials,
      effectiveFinalTrials: effFinalTrials,
      viableSkeletons: viableSkeletons.length,
      routeCensusBySize,
      evaluatedConfigs: consumed.size,
      stage3Mode,
      stage3Race: stage3Mode === 'greedy' ? undefined : { sorties: raceSorties, budget: RACE.sortieBudget },
      parallel: mcPool || parStats.fallback ? { workers: mcPool ? mcPool.size : 0, ...parStats, speculativeExtraEvals: evalCache.size - consumed.size } : undefined,
      stage3OpAttempts: opStats,
      stage3Seq,
      ...(faOn ? { stage2FleetAssign: faStats } : {}), // (Wave 57 B)
      ...(sGuardOn ? { sGuard: { margin: SGUARD_MARGIN, blocked: sGuardStats.blocked + sGuardStats.keys.size } } : {}), // (Wave 57b)
      stageMs: (lap('stage4'), stageMs),
      maxMovesPerElite,
      elites: elites.length,
      ...(skeletonRescued ? { skeletonRescued } : {}), // (geminireview2 §47: extra elites)
      ...(eliteBand ? { stage2EliteBand: eliteBand } : {}), // (Wave 117b: near-cut rosters measured again / admitted as extra starts)
      ...(paretoElites ? { paretoElites } : {}), // (geminireview3 §99: the --pareto extra start)
      ...(ngS1.tried ? { stage1NightGuns: { tried: ngS1.tried, screened: ngS1.screened, confirmed: ngS1.confirmed.length, elites: nightGunElites, sorties: ngS1.sorties, ...(ngS1.stopped ? { stopped: ngS1.stopped } : {}) } } : {}), // (Wave 99 / 102)
      ...(tuS1.parents ? { stage1TouchUnits: { parents: tuS1.parents, rosters: tuS1.rosters, tried: tuS1.tried, screened: tuS1.screened, confirmed: tuS1.confirmed.length, elites: touchUnitElites, sorties: tuS1.sorties, ...(tuS1.stopped ? { stopped: tuS1.stopped } : {}) } } : {}), // (§92 A2)
      widenedByStatTies: widenStats,
      stage4PoolSize: s4Cands.length,
      ...(stage4Polish ? { stage4Polish } : {}), // (Wave 70)
      ...(zeroSRank ? { zeroSRank: true } : {}), // (Wave 79: Stage 4 ranked by boss A, no plan reaching ZERO_S_RANK_PCT boss S)
      ...(Object.keys(raceCutStats).length ? { stageRaceCut: raceCutStats } : {}), // (Wave 84: contenders re-run on a larger sample before the Stage 1 / 2A / 2B cuts)
      ...(s1AirSims ? { stage1AirLevels: { sims: s1AirSims, chosen: topSkeletons.filter((x) => x.sk.airLevel).length } } : {}), // (Wave 84: extra Stage 1 short sims at air levels below AS; kept skeletons whose best level is one of them)
      ...(ddLuckS1.skeletons ? { ddLuckStage1: { ...ddLuckS1, keptTci: topSkeletons.filter((x) => x.sk.ddLuck === 'TCI').length, keptDa: topSkeletons.filter((x) => x.sk.ddLuck === 'DA').length, reequip: features.ddLuckDA ? 'DA' : 'TCI' } } : {}), // (Wave 117 §98: high-luck destroyer twins of Stage 1)
      stage4FlagSweep: flagSweepAdded,
      stage4FlagSweepDemoted: flagSweepDemoted,
      ...(flagSweepLeaderStat ? { stage4FlagSweepLeader: flagSweepLeaderStat } : {}), // (geminireview3 §96-2)
      ...(passATieStat ? { stage4PassATie: passATieStat } : {}), // (Wave 114)
      ...(passAJumpStat ? { passAJump: passAJumpStat } : {}), // (Wave 116)
      exslotSiblings: exslotSiblings.length,
      filteredLowReach: filteredLowReachPassA + filteredLowReachPassB,
      filteredLowReachPassA,
      filteredLowReachPassB,
      ...(topFoldStats ? { topFold: topFoldStats } : {}), // Wave 40 (absent with a fixed roster): shown entries / their folded variants
      // Wave 53 (reach runs whose targets leave the boss out): the battle nodes of the target paths and the features taken from them
      ...(targetPathInfo ? { reachTargetPath: targetPathInfo } : {}),
      reorderedByTiebreak,
      ...(sDominanceSwaps ? { sDominanceSwaps } : {}), // Wave 54 (bossA objective only)
      templateBaseline: templateBaselineInfo,
      ...(templateBaselineCut ? { templateBaselineCut } : {}), // Wave 36 (only when the baseline was lowered / skipped)
      totalSimSorties,
      rankingSeed: finalSeed,
      reportSeed,
      // Wave 26 (undefined = not used, so default results keep their shape)
      fixedRoster: fixedShipsR ? {
        source: fixedR.source,
        fleetNo: fixedR.fleetNo,
        rosterIds: fixedShipsR.map((s) => s.rosterId),
        lockOrder,
        exemptions: fixedR.exemptions.slice(),
        current: currentInfo,
      } : undefined,
      taskConstraints: compiled ? {
        raw: compiled.raw,
        text: compiled.text,
        warnings: compiled.warnings.slice(),
        ...(minLvExempt.length ? { minLvExempt } : {}), // Wave 65 (only when a named ship below minLv was admitted)
        fixed: !!fixedShipsR,
        dp: dpActive,
        dpFallback,
        dpStates: taskActive ? dpStates : undefined,
        feasibleBySize: taskActive ? feasibleBySize : undefined,
        droppedAtStage4,
      } : undefined,
      excluded: exclHit && !fixedShipsR ? port.ships.filter(exclHit).map((s) => s.name) : undefined,
      // Wave 28 (undefined without equipment rules)
      equipRules: equipRules ? {
        text: equipRules.text,
        ban: equipRules.banLabels,
        require: (reqRules || []).map((r) => r.text),
        banInfo: port.equipBanInfo || null,
        ...(equipRuleStats ? { ...equipRuleStats, gateRejected: (opStats.equipGate ? opStats.equipGate.tried : 0) + raceGateRejected } : {}),
      } : undefined,
      // Phase L (only on maps with sortie restrictions / in LBAS runs)
      ...(fleetLimitPred ? { fleetLimits: { skeletonsRejected: fleetLimitRejected } } : {}),
      ...(lbasRun ? { lbas: { mode: lbasRun.mode, release: lbasRun.release, stage0: lbasStage0, warnings: lbasCtx.warnings.slice() } } : {}),
      ...(lbasRelease && !lbasRun ? { lbasRelease: true } : {}),
      // Wave 104 (only in support runs): kinds, builder statistics
      ...(supportRun ? { support: { kinds: Object.fromEntries(Object.entries(supportRun.kinds).map(([k, v]) => [k, v.mode === 'fixed' ? `fixed:${v.label}` : 'auto'])),
        compare: supportRun.compare, type: supportRun.typePref, builds: supportCtx.stats.builds, cacheHits: supportCtx.stats.cacheHits, unbuildable: supportCtx.stats.empty } } : {}),
    },
    reorderedByTiebreak,
    ...(supportCompareSkipped ? { supportCompareSkipped } : {}), // Wave 104
    // Phase L (L45 contract; only in LBAS runs): the mode and the Stage-0L default squadrons
    ...(lbasRun ? { lbasMode: lbasRun.mode, lbas: { mode: lbasRun.mode, release: lbasRun.release, default: LP.describe(lbasCtx, defaultLbas, null), warnings: lbasCtx.warnings.slice() } } : {}),
    // Wave 27 (only present when used)
    ...(costOpts.info ? { costModel: costOpts.info } : {}),
    // Wave 28 (only present for count objectives)
    ...(metricTargets ? { metricTargets, metricTargetsText: OBJ.targetSpecText(metricTargets, mapDef) } : {}),
    ...(sparkleCompareSkipped ? { sparkleCompareSkipped } : {}),
    ...(paretoAlt !== undefined ? { paretoAlt } : {}),
    ...(costTieHint ? { costTieHint } : {}), // Wave 65 (only when #2 is tied with #1 and >= 10 % cheaper per objective unit)
    ...(skeletonSpace ? { skeletonSpace } : {}), // Wave 66 (only when the skeleton space exceeded the cap: per-stratum ways / enumerated)
    baseline: baselineEval ? {
      label: templateBaselineLabel,
      seed: reportSeed,
      rates: baselineEval.rates,
      ci95: baselineEval.ci95,
      ci95Bounds: baselineEval.ci95Bounds,
      avgCost: baselineEval.avgCost,
    } : null,
    top,
  };
}

// --- Helpers ---
const costArrOf = (ev) => ev.trialMetrics.compositeCost || ev.trialMetrics.resourceCost;
const COST_TIE_HINT_PCT = 10; // Wave 65 (P3b): the cost-per-objective-unit saving of a tied #2 that triggers the hint
// Wave 65 (geminireview §43 P3b): the cost hint of a statistically tied #2 (see the call site). top: TOP entries with vsTop1 and
// result.avgCost (bossS) or _deep (trialMetrics[vsKey] + compositeCost); null when #2 is not tied or not >= COST_TIE_HINT_PCT %
// cheaper per objective unit.
function costTieHintOf(top, vsKey, paretoOn = false) {
  const vt = top[1] && top[1].vsTop1;
  if (!vt || !vt.tied) return null;
  const unitCost = (x) => {
    if (vsKey === 'bossS' && x.result && x.result.avgCost && x.result.avgCost.costPerBossS != null) return x.result.avgCost.costPerBossS;
    const d = x._deep;
    const m = d && d.trialMetrics && d.trialMetrics[vsKey];
    const c = d && d.trialMetrics && costArrOf(d);
    if (!m || !c || !m.length) return null;
    let sm = 0, sc = 0;
    for (let i = 0; i < m.length; i++) { sm += m[i]; sc += c[i]; }
    return sm > 0 ? sc / sm : null;
  };
  const c1 = unitCost(top[0]);
  const c2 = unitCost(top[1]);
  if (!(c1 > 0) || c2 == null || !(c2 <= c1 * (1 - COST_TIE_HINT_PCT / 100))) return null;
  const savingPct = Math.round((1 - c2 / c1) * 100);
  const unit = { bossS: '每S', bossA: '每A胜', bossReach: '每次Boss到达', bossFlagKill: '每次Boss旗舰击沉' }[vsKey] || '每单位目标';
  const fmt = (v) => (v >= 100 ? String(Math.round(v)) : v.toFixed(1));
  return {
    rank: 2, z: vt.z, metric: vsKey, top1CostPer: Number(c1.toFixed(1)), costPer: Number(c2.toFixed(1)), savingPct,
    text: `#2 与 #1 目标统计打平（配对 z=${vt.z >= 0 ? '+' : ''}${vt.z}），但${unit}综合成本低 ${savingPct}%（${fmt(c2)} vs ${fmt(c1)}）；排名只按目标值，不因成本改动。想要更省的方案可用 --push-rank 2 推送 #2${paretoOn ? '' : '，或加 --pareto 让寻优器给出省资备选'}`,
  };
}
// Wave 31 (review P3-5c): TOP low-count filler value of a cost-count evaluation: feasible (count >= minRate, > 0, cost per unit
// defined) -> LOW_FEASIBLE (above any count value: never filtered while #1 is feasible), else 100 x count (the nodeS / kills rule)
const LOW_FEASIBLE = 1e9;
function costCountLowVal(ev, rs) {
  const m = rs.rateOf(ev);
  return m >= rs.minRate && m > 0 && rs.costPerOf(ev) != null ? LOW_FEASIBLE : 100 * m;
}
// Order-insensitive roster identity (used to widen stage survivors by statistically tied, not-yet-selected rosters)
function rosterKey(ships) {
  return ships.map((s) => s.rosterId).sort((a, b) => a - b).join(',');
}

// Append to `selected` (in place) up to maxExtra items of `sortedItems` (best first, each with res.trialMetrics on the SAME CRN
// sample) whose paired z vs the best item exceeds zFloor, skipping keys already represented. Returns how many were added.
function addStatisticalTies(sortedItems, selected, metricKey, maxExtra, zFloor, keyFn) {
  if (!sortedItems.length || maxExtra <= 0) return 0;
  const best = sortedItems[0];
  if (!best.res || !best.res.trialMetrics || !best.res.trialMetrics[metricKey]) return 0;
  const chosen = new Set(selected);
  const keys = new Set(selected.map(keyFn));
  let added = 0;
  for (const it of sortedItems) {
    if (added >= maxExtra) break;
    if (chosen.has(it) || !it.res || !it.res.trialMetrics) continue;
    const k = keyFn(it);
    if (keys.has(k)) continue;
    const cmp = pairedCompare(best.res.trialMetrics[metricKey], it.res.trialMetrics[metricKey], true);
    if (cmp.z > zFloor) {
      selected.push(it);
      chosen.add(it);
      keys.add(k);
      added++;
    }
  }
  return added;
}

// Convert carrier slot si into a night carrier (pool-id representation): NOAP (258/259) in the smallest slot unless the hull is an
// intrinsic night carrier, plus up to 2 night planes (NF -> replaces a fighter, NTB -> torp bomber, NDB -> dive bomber; empty
// plane slots first, then the largest slot). Returns false (cand untouched) when no night plane can be fitted.
// geminireview3 §102-3 (opts.first, default; constraints.nightCvFirst false = the version below, free items only): one plane of each kind of
// the cut-in (NF + NTB, else NDB), then a second NF, each the best of the free ones and of those a day carrier of the fleet holds --
// her slot takes the plane this carrier gives up or the best free day plane of its type (cand's two ships change). opts.antiInstall:
// only a dive bomber that can attack installations.
function applyNightCarrierConfig(cand, si, pool, opts = {}) {
  const sl = cand.slots[si];
  const s = sl.ship;
  if (!isCarrier(s)) return false;
  if (opts.first !== false) return nightCarrierTake(cand, si, pool, opts);
  const planes = s.slotPlanes || [];
  const used = getUsedPoolIds(cand);
  const arr = sl.equipIds.slice();
  const eqAt = (i) => (arr[i] != null ? pool[arr[i]] : null);
  const put = (i, pid) => {
    if (arr[i] != null) used.delete(arr[i]);
    arr[i] = pid;
    used.add(pid);
  };
  const intrinsic = INTRINSIC_NIGHT_CARRIER_IDS.has(s.masterId || 0);
  let noapIdx = arr.findIndex((pid) => pid != null && isNoapEq(pool[pid]));
  if (!intrinsic && noapIdx < 0) {
    const np = findBestUnused(pool, used, s, isNoapEq, (e) => (e.id === 259 ? 2 : 1));
    if (np < 0) return false;
    noapIdx = arr.map((_, i) => i).sort((a, b) => (planes[a] || 0) - (planes[b] || 0))[0];
    put(noapIdx, np);
  }
  let placed = arr.filter((pid, i) => pid != null && isNightPlaneEq(pool[pid]) && (planes[i] || 0) > 0).length;
  for (const spec of NIGHT_PLANE_SPECS) {
    if (placed >= 2) break;
    const slots = arr.map((_, i) => ({ e: eqAt(i), i }))
      .filter(({ e, i }) => i !== noapIdx && (planes[i] || 0) > 0 && (!e || (e.type2 === spec.replaces && !isNightPlaneEq(e))))
      .sort((a, b) => (a.e ? 1 : 0) - (b.e ? 1 : 0) || (planes[b.i] || 0) - (planes[a.i] || 0));
    if (!slots.length) continue;
    const np = findBestUnused(pool, used, s, (e) => nightPlaneKind(e) === spec.kind, spec.score);
    if (np < 0) continue;
    put(slots[0].i, np);
    placed++;
  }
  if (placed === 0) return false;
  if (arr.every((v, i) => v === sl.equipIds[i])) return false;
  sl.equipIds = arr;
  return true;
}

// geminireview3 §103-1: the other direction -- [{ cand, desc }], the night crew of carrier si replaced by the best free day plane of each type
// (on an installation boss also the best dive bomber that can attack it), the fleet's planes in their best slots again. Her night
// planes stay: they fly by day too, and the single-slot moves exchange them when a day plane is better.
function nightCrewOffMoves(cand, si, pool, opts = {}) {
  const s = cand.slots[si].ship;
  if (!isCarrier(s)) return [];
  const k = cand.slots[si].equipIds.findIndex((pid) => pid != null && isNoapEq(pool[pid]));
  if (k < 0 || !(((s.slotPlanes || [])[k] || 0) > 0)) return [];
  const used = getUsedPoolIds(cand);
  for (const pid of EA.lbasReservedIds(cand)) used.add(pid);
  const day = (t2) => (e) => e.type2 === t2 && !isNightPlaneEq(e);
  const kinds = [...(opts.antiInstall ? [(e) => day(ETYPE.DIVE_BOMBER)(e) && ANTI_INSTALL_DB_IDS.has(e.id)] : []), day(ETYPE.TORP_BOMBER), day(ETYPE.DIVE_BOMBER), day(ETYPE.FIGHTER)];
  const out = [];
  for (const pred of kinds) {
    const pid = findBestUnused(pool, used, s, pred, (e) => EA.genericKindScore(s, e), k);
    if (pid < 0 || out.some((x) => x.pid === pid)) continue;
    const next = cloneCandidate(cand);
    next.slots[si].equipIds[k] = pid;
    EA.permuteCandidatePlanes(next, pool, { subs: !!opts.subs });
    out.push({ cand: next, pid, desc: `昼战空母:${s.name}夜间作战航空要员→${pool[pid].name}` });
  }
  return out;
}

function nightCarrierTake(cand, si, pool, opts) {
  const s = cand.slots[si].ship;
  const at = (ids, i) => (ids[i] != null ? pool[ids[i]] : null);
  const planesAt = (ship, i) => (ship.slotPlanes || [])[i] || 0;
  const ids = cand.slots.map((x) => x.equipIds.slice());
  const arr = ids[si];
  const used = getUsedPoolIds(cand);
  const reserved = EA.lbasReservedIds(cand);
  for (const pid of reserved) used.add(pid);
  const mates = cand.slots.map((x, j) => ({ ship: x.ship, j })).filter(({ ship, j }) => j !== si && isCarrier(ship) && !EA.nightCapable(ship, ids[j].map((p) => (p != null ? pool[p] : null))));
  let noapIdx = arr.findIndex((pid) => pid != null && isNoapEq(pool[pid]));
  if (!INTRINSIC_NIGHT_CARRIER_IDS.has(s.masterId || 0) && noapIdx < 0) {
    // (the smallest slot, but not over speed gear and what a speed upgrade keeps: in a 高速+ fleet that slot holds the boiler, and the
    // crew over it cost the fleet its speed and its route -- the move was never accepted there)
    const kept = (i) => { const e = at(arr, i); return e && (e.type2 === ETYPE.TURBINE || speedKeepItem(e)) ? 1 : 0; };
    noapIdx = arr.map((_, i) => i).sort((a, b) => kept(a) - kept(b) || planesAt(s, a) - planesAt(s, b))[0];
    const np = findBestUnused(pool, used, s, isNoapEq, (e) => (e.id === 259 ? 2 : 1), noapIdx);
    if (np < 0) return false;
    if (arr[noapIdx] != null) used.delete(arr[noapIdx]);
    arr[noapIdx] = np;
    used.add(np);
  }
  const count = (kind) => arr.filter((pid, i) => pid != null && nightPlaneKind(pool[pid]) === kind && planesAt(s, i) > 0).length;
  // (need = the cut-in still lacks this kind: without an empty slot or a day plane of its type -- a carrier with bombers only -- it takes
  // the slot of another day plane, a fighter the smallest one, a bomber the largest; the MC decides like on the rest)
  const place = (kind, need = true) => {
    const spec = NIGHT_PLANE_SPECS.find((x) => x.kind === kind);
    const ok = (e) => nightPlaneKind(e) === kind && (kind !== 'NDB' || !opts.antiInstall || ANTI_INSTALL_DB_IDS.has(e.id));
    const slotsOf = (fit, sign) => arr.map((_, i) => ({ e: at(arr, i), i }))
      .filter(({ e, i }) => i !== noapIdx && planesAt(s, i) > 0 && (!e || (!isNightPlaneEq(e) && fit(e))))
      .sort((a, b) => (a.e ? 1 : 0) - (b.e ? 1 : 0) || sign * (planesAt(s, b.i) - planesAt(s, a.i)));
    let slots = slotsOf((e) => e.type2 === spec.replaces, 1);
    if (!slots.length && need) slots = slotsOf((e) => NIGHT_PLANE_SPECS.some((x) => x.replaces === e.type2), kind === 'NF' ? -1 : 1);
    if (!slots.length) return;
    const k = slots[0].i;
    const own = arr[k];
    const freePid = findBestUnused(pool, used, s, ok, spec.score, k);
    let best = freePid >= 0 ? { pid: freePid, sc: spec.score(pool[freePid]), j: -1 } : null;
    for (const { ship, j } of mates) {
      ids[j].forEach((pid, q) => {
        const e = pid != null ? pool[pid] : null;
        if (!e || reserved.has(pid) || !ok(e) || !canEquipInSlot(s, e, k)) return;
        const sc = spec.score(e);
        if (best && sc <= best.sc + 1e-9) return; // (a free one of the same worth first)
        const fits = (y) => y.type2 === e.type2 && !isNightPlaneEq(y) && (e.type2 !== ETYPE.DIVE_BOMBER || !opts.antiInstall || ANTI_INSTALL_DB_IDS.has(y.id));
        let back = findBestUnused(pool, used, ship, fits, (y) => EA.genericKindScore(ship, y), q);
        if (own != null && fits(pool[own]) && canEquipInSlot(ship, pool[own], q)
          && (back < 0 || EA.genericKindScore(ship, pool[own]) >= EA.genericKindScore(ship, pool[back]))) back = own;
        if (back < 0) return;
        best = { pid, sc, j, q, back };
      });
    }
    if (!best) return;
    if (own != null) used.delete(own);
    arr[k] = best.pid;
    used.add(best.pid);
    if (best.j >= 0) { ids[best.j][best.q] = best.back; used.add(best.back); }
  };
  if (!count('NF')) place('NF');
  if (!count('NTB')) place('NTB');
  if (!count('NDB') && !(count('NF') && count('NTB'))) place('NDB');
  if (count('NF') === 1) place('NF', false);
  if (count('NF') + count('NTB') + count('NDB') === 0) return false;
  if (ids.every((row, j) => row.every((v, i) => v === cand.slots[j].equipIds[i]))) return false;
  ids.forEach((row, j) => { cand.slots[j].equipIds = row; });
  return true;
}

// Wave 35: Stage 3 ex-slot move proposals for ship si of `cand` (joint ex mode, opened ex slot). Pure (tests): returns
// [{ kind, desc, baseSig, exPid, edits: [[k, pid]] }] in a deterministic order (pool index / slot order):
//  (i) 'replace': the best free allowed item of each other kind / a strictly better one of the current kind (EA.exSlotScore;
//      damecon only when dcOk), top 3 kinds; (ii) 'toEx': an ex-capable main item moves to the ex slot, its main slot is
//      refilled with the best free item of the slot's usual kinds (refillKindsFor, up to 2 per slot); (iii) 'swap': ex <-> main
//      item (or ex item -> an empty main slot, the ex slot refilled by pickExPid) on the same ship.
// plus (§92-8 (3), Stage 3: the run's features unless constraints.stage3ExRefillPlus is false; null = none): after (ii)'s refills of
// a slot, up to 2 more of the kinds refillKindsFor lacks (refillKindsPlus: the moved item's role -- ASW, anti-installation --, plane
// slots, a third main gun, midget subs), same kind tag `toEx<k>` (Stage 3 still stops after one accepted toEx of the slot).
function exSlotMoveList(cand, si, pool, ctx = {}, dcOk = false, plus = null) {
  const plusOut = []; // (§92-8 (3): the appended refill proposals)
  const sl = cand.slots[si];
  const s = sl.ship;
  if (!EA.exSlotOpened(s) || (s.exEquip && s.exEquip.id && !pool.some((e) => e.id === s.exEquip.id))) return [];
  const baseSig = `${sl.equipIds.join(',')}|${sl.exEquipPoolId ?? ''}`;
  const out = [];
  const used0 = getUsedPoolIds(cand);
  const exPid = sl.exEquipPoolId;
  const cur = exPid != null ? pool[exPid] : null;
  // (i) (geminireview3 §96-1: scored with her main-slot items -- a second copy of a lookout her main slots hold is stats only, so
  // the 'toEx' move of that main lookout is no longer beaten by a duplicate in the ex slot)
  const ctxM = { ...ctx, mainItems: sl.equipIds.map((p) => (p != null ? pool[p] : null)) };
  const curSc = cur ? EA.exSlotScore(s, cur, ctxM) : -Infinity;
  const bestByType = new Map();
  for (let pid = 0; pid < pool.length; pid++) {
    if (used0.has(pid)) continue;
    const e = pool[pid];
    if (!EA.exItemAllowed(s, e, ctx)) continue;
    // (§96-1: a lookout her main slots already give is not offered at all -- as the only 'replace' kind it came first and, taken
    // on its stats, closed the slot before 'toEx' of the main lookout was tried)
    if (!ctx.legacyLookoutDup && EA.lookoutDuplicate(s, e, ctxM.mainItems)) continue;
    const dc = EA.isDamconItem(e);
    if (dc && !dcOk) continue;
    const sc = dc ? (e.id === DAMCON_IDS.GODDESS ? 2 : 1) : EA.exSlotScore(s, e, ctxM);
    if (!dc && !(sc > 0)) continue;
    const b = bestByType.get(e.type2);
    if (!b || sc > b.sc) bestByType.set(e.type2, { pid, sc });
  }
  [...bestByType.entries()]
    .filter(([t2, b]) => !(cur && cur.type2 === t2 && !(b.sc > curSc)))
    .sort((a, b) => b[1].sc - a[1].sc || a[1].pid - b[1].pid).slice(0, 3)
    .forEach(([, b]) => out.push({ kind: 'replace', desc: `${s.name}补强→${pool[b.pid].name}`, baseSig, exPid: b.pid, edits: [] }));
  // (ii)
  for (let k = 0; k < sl.equipIds.length; k++) {
    const xPid = sl.equipIds[k];
    if (xPid == null) continue;
    const x = pool[xPid];
    if (!EA.exItemAllowed(s, x, ctx) || (EA.isDamconItem(x) && !dcOk)) continue;
    const used = new Set(used0);
    if (exPid != null) used.delete(exPid);
    let made = 0;
    for (const kind of refillKindsFor(s, k)) {
      if (made >= 2) break;
      const rPid = findBestUnused(pool, used, s, (e) => e.type2 === kind, (e) => EA.genericKindScore(s, e), k);
      if (rPid < 0) continue;
      made++;
      out.push({ kind: `toEx${k}`, desc: `${s.name}格${k + 1}${x.name}→补强, 格${k + 1}→${pool[rPid].name}`, baseSig, exPid: xPid, edits: [[k, rPid]] });
    }
    if (plus) { // (§92-8 (3): collected apart and appended after every old proposal ((i)~(iii)), own cap -- the old proposals keep their order)
      let made2 = 0;
      for (const kind of refillKindsPlus(s, k, x, plus)) {
        if (made2 >= 2) break;
        const rPid = findBestUnused(pool, used, s, (e) => e.type2 === kind, (e) => EA.genericKindScore(s, e), k);
        if (rPid < 0) continue;
        made2++;
        plusOut.push({ kind: `toEx${k}`, desc: `${s.name}格${k + 1}${x.name}→补强, 格${k + 1}→${pool[rPid].name}`, baseSig, exPid: xPid, edits: [[k, rPid]] });
      }
    }
  }
  // (iii)
  if (cur && canEquipMaster(s, cur)) {
    for (let k = 0; k < sl.equipIds.length; k++) {
      if (isCarrier(s) && (s.slotPlanes[k] || 0) > 0) continue; // (ex items are no planes: plane slots stay)
      if (!canEquipInSlot(s, cur, k)) continue; // (Wave 51: per-slot table)
      const mPid = sl.equipIds[k];
      if (mPid != null) {
        if (!EA.exItemAllowed(s, pool[mPid], ctx) || (EA.isDamconItem(pool[mPid]) && !dcOk)) continue;
        out.push({ kind: 'swap', desc: `${s.name}补强↔格${k + 1}(${cur.name}↔${pool[mPid].name})`, baseSig, exPid: mPid, edits: [[k, exPid]] });
      } else {
        const nPid = pickExPid(s, pool, used0, ctx, otherShipsOf(cand, si), sl.equipIds.map((p, i) => (i === k ? exPid : p)));
        out.push({ kind: 'swap', desc: `${s.name}补强${cur.name}→格${k + 1}${nPid != null ? `, 补强→${pool[nPid].name}` : ''}`, baseSig, exPid: nPid, edits: [[k, exPid]] });
      }
    }
  }
  out.push(...plusOut); // (§92-8 (3): after the old proposals -- merged-code review: they were interleaved per slot before)
  // (iv) §92 A2 (geminireview3 §92-4): ctx.touchGain(e) (Stage 3, a shooter of the active touch: the engine's static touch value
  // with e in the ex slot minus without) -> one proposal 'touch', the free ex item of the largest gain > 0 (大和改二: 15m二重改),
  // unless a 'replace' proposal above takes it already. Without ctx.touchGain the list is unchanged.
  if (typeof ctx.touchGain === 'function') {
    let bPid = -1, bg = 1e-9;
    for (let pid = 0; pid < pool.length; pid++) {
      if (used0.has(pid) || pid === exPid) continue;
      const e = pool[pid];
      if (!EA.exItemAllowed(s, e, ctx) || EA.isDamconItem(e)) continue;
      const g = ctx.touchGain(e);
      if (g > bg) { bg = g; bPid = pid; }
    }
    if (bPid >= 0 && !out.some((p) => p.kind === 'replace' && p.exPid === bPid)) out.push({ kind: 'touch', desc: `${s.name}补强→${pool[bPid].name}(特攻装备)`, baseSig, exPid: bPid, edits: [] });
  }
  return out;
}
// Apply proposal p to a clone of cand (null when slot si changed since p was made or one of its new items is taken)
function applyExSlotMove(cand, si, pool, p) {
  const sl = cand.slots[si];
  if (`${sl.equipIds.join(',')}|${sl.exEquipPoolId ?? ''}` !== p.baseSig) return null;
  const own = new Set([...sl.equipIds.filter((x) => x != null), ...(sl.exEquipPoolId != null ? [sl.exEquipPoolId] : [])]);
  const used = getUsedPoolIds(cand);
  for (const pid of [p.exPid, ...p.edits.map((e) => e[1])]) if (pid != null && used.has(pid) && !own.has(pid)) return null;
  const next = cloneCandidate(cand);
  const ns = next.slots[si];
  ns.exEquipPoolId = p.exPid;
  ns.exEquipAdded = p.exPid != null && !EA.samePortItem(ns.ship, pool[p.exPid]);
  for (const [k, pid] of p.edits) ns.equipIds[k] = pid;
  return next;
}

// Exact template-baseline reconstruction from optimizeForMap's pool uids (incl. its ex uid); Wave 35 review 2: in joint ex mode
// the ex slot never takes a uid the template put in a main slot and the port item is never re-reserved (empty stays empty).
function rebuildTemplateSlots(bestTpl, tplShips, pool, exJoint) {
  const usedTpl = new Set();
  const exUids = Array.isArray(bestTpl.exEquipPoolUids) ? bestTpl.exEquipPoolUids : [];
  // Wave 35 review 2: joint mode never gives the ex slot a pool id the template put in a main slot and never re-reserves
  // the port item (it may be a dropped damecon / ration / turbine or sit in a main slot): the template's ex uid or empty
  const mainUids = new Set();
  if (exJoint) {
    bestTpl.equipPoolUids.forEach((raw) => (raw || []).forEach((uid) => { if (uid != null) mainUids.add(uid); }));
  }
  const exIds = tplShips.map((ship, idx) => {
    const uid = exUids[idx];
    if (uid != null && uid >= 0 && uid < pool.length && !usedTpl.has(uid) && !mainUids.has(uid)) {
      usedTpl.add(uid);
      return uid;
    }
    return exJoint ? null : reservePortExEquip(ship, pool, usedTpl);
  });
  const slots = tplShips.map((ship, idx) => {
    const slotCount = ship.slotCount || bestTpl.equipPoolUids[idx].length;
    const rawUids = bestTpl.equipPoolUids[idx] || [];
    const equipIds = new Array(slotCount).fill(null);
    for (let k = 0; k < Math.min(slotCount, rawUids.length); k++) {
      const uid = rawUids[k];
      if (uid != null && uid >= 0 && uid < pool.length && !usedTpl.has(uid)) {
        usedTpl.add(uid);
        equipIds[k] = uid;
      }
    }
    const exPid = exIds[idx];
    return { ship, equipIds, exEquipPoolId: exPid, exEquipAdded: exJoint && exPid != null && !EA.samePortItem(ship, pool[exPid]) };
  });
  return slots;
}

// Wave 35: kinds that usually fill main slot k of a ship (the ship-swap re-equip's order), for the main -> ex refill
function refillKindsFor(ship, k) {
  const st = ship.stype;
  if (st === STYPE.DD || st === STYPE.DE) return k < 2 ? [ETYPE.SMALL_GUN, ETYPE.TORPEDO] : [ETYPE.SMALL_RADAR, ETYPE.TORPEDO, ETYPE.SMALL_GUN];
  if (st === STYPE.CLT) return [ETYPE.TORPEDO, ETYPE.MEDIUM_GUN];
  if (st === STYPE.CL || st === STYPE.CT || st === STYPE.CA || st === STYPE.CAV) {
    return k < 2 ? [ETYPE.MEDIUM_GUN] : [ETYPE.SEAPLANE_RECON, ETYPE.SMALL_RADAR, ETYPE.LARGE_RADAR, ETYPE.MEDIUM_GUN];
  }
  if (isBB(ship)) return k < 2 ? [ETYPE.LARGE_GUN] : [ETYPE.SEAPLANE_RECON, ETYPE.AP_SHELL, ETYPE.LARGE_RADAR, ETYPE.SMALL_RADAR, ETYPE.SECONDARY_GUN];
  if (st === STYPE.AV) return [ETYPE.SEAPLANE_BOMBER, ETYPE.SEAPLANE_RECON];
  if (st === STYPE.SS || st === STYPE.SSV) return [ETYPE.TORPEDO, ETYPE.SS_TORP];
  return [ETYPE.SMALL_RADAR, ETYPE.LARGE_RADAR];
}
// §92-8 (3) (geminireview3): the refill kinds refillKindsFor lacks for main slot k of a ship whose item `moved` goes to the ex slot
// (exSlotMoveList (ii)), in this order: the moved item's own role (sonar / depth charge after an ASW item -- the opening-ASW kit,
// combat.js OASW --; anti-installation kinds after an anti-installation item on a map with installations), the plane kinds of a
// plane slot (a carrier's attack planes / fighters, a seaplane hull's bombers / fighters: the old list put a radar there), a third
// main gun from slot 3 on (night 主主主 cut-in, classifyNightAttack), a midget sub on the hulls that carry one, sonar / depth
// charge on an escort when the map has submarines, and the moved kind itself. f = { hasInstallation, hasEnemySubs } (features).
// None after a kind the main roles never use (AA gun, lookout, bulge, AA fire director, damecon -- autoEquipFleet's ex-first
// kinds): such an item in a main slot is a filler, and the slot's usual kinds (refillKindsFor) are its refills -- this also keeps
// the benchmark ports' only opened ex slot (live 吹雪改: no other kind is ex-capable for her) as it was.
const REFILL_ANTI_INSTALL_T2 = [ETYPE.TYPE3_SHELL, ETYPE.ANTI_GROUND_ROCKET, ETYPE.LANDING_CRAFT, ETYPE.AMP_TANK];
const REFILL_PLUS_FILLER_T2 = new Set([ETYPE.AA_GUN, ETYPE.LOOKOUT, ETYPE.BULGE_M, ETYPE.BULGE_L, ETYPE.AAFD, ETYPE.DAMCON]);
function refillKindsPlus(ship, k, moved, f = {}) {
  if (!moved || REFILL_PLUS_FILLER_T2.has(moved.type2) || EA.isDamconItem(moved)) return [];
  const old = new Set(refillKindsFor(ship, k));
  const out = [];
  const add = (t) => { if (t != null && !old.has(t) && !out.includes(t)) out.push(t); };
  const st = ship.stype;
  if (EA.isAswItem(moved)) [ETYPE.SONAR, ETYPE.LARGE_SONAR, ETYPE.DEPTH_CHARGE].forEach(add);
  if (f.hasInstallation && isAntiInstallGear(moved)) REFILL_ANTI_INSTALL_T2.forEach(add);
  if (((ship.slotPlanes || [])[k] || 0) > 0) (isCarrier(ship) ? [ETYPE.FIGHTER, ETYPE.TORP_BOMBER, ETYPE.DIVE_BOMBER] : [ETYPE.SEAPLANE_BOMBER, ETYPE.SEAPLANE_FIGHTER]).forEach(add);
  if (k >= 2 && (isBB(ship) || st === STYPE.CA || st === STYPE.CAV || st === STYPE.CL || st === STYPE.CT)) add(isBB(ship) ? ETYPE.LARGE_GUN : ETYPE.MEDIUM_GUN);
  if ([STYPE.CLT, STYPE.AV, STYPE.CL, STYPE.CA, STYPE.CAV].includes(st)) add(ETYPE.MIDGET_SUB);
  if (f.hasEnemySubs && [STYPE.DD, STYPE.DE, STYPE.CL, STYPE.CT].includes(st)) [ETYPE.SONAR, ETYPE.DEPTH_CHARGE].forEach(add);
  add(moved.type2);
  return out;
}

// Wave 34: Stage 3 'equip' proposal for one slot and category = the best unused item of the category the ship can equip; a
// slot already holding the category gets it only when it scores strictly higher (same-kind upgrade; before Wave 34 such a
// slot was skipped, so "same kind, better unused item" was never tried). -1 = no move.
// slotK (Wave 51): the 0-based main slot the item goes to (per-slot table); absent = hull check only
function proposeCategoryPid(pool, usedSet, ship, cat, curEq, slotK) {
  const bestPid = findBestUnused(pool, usedSet, ship, cat.pred, cat.score, slotK);
  if (bestPid < 0) return -1;
  if (curEq && cat.pred(curEq) && !(cat.score(pool[bestPid]) > cat.score(curEq))) return -1;
  return bestPid;
}

// slotK (Wave 51): the 0-based main slot the item goes to -> + the per-slot table; fitIds: the ship's held pool ids (an item is
// only taken when they + it can still be arranged legally, EA.slotsFitAdd; used by the whole-ship builders)
function findBestUnused(pool, usedSet, ship, pred, scoreFn, slotK, fitIds) {
  let bestPid = -1, bestSc = -1e9;
  const fitMemo = Array.isArray(fitIds) && hasSlotRestrictions(ship) ? new Map() : null;
  const legal = EA.legalPoolIds(pool, ship);
  const checkSlot = typeof slotK === 'number' && hasSlotRestrictions(ship);
  for (let i = 0; i < (legal || pool).length; i++) {
    const pid = legal ? legal[i] : i;
    if (usedSet.has(pid)) continue;
    const e = pool[pid];
    if (legal ? checkSlot && !slotAllows(ship, e, slotK) : !canEquipInSlot(ship, e, slotK)) continue;
    if (!pred(e)) continue;
    if (fitMemo) {
      const t = legalEquipType(e); // (what slotAllows reads of an item)
      let v = fitMemo.get(t);
      if (v === undefined) { v = EA.slotsFitAdd(ship, fitIds, e, (p) => pool[p]); fitMemo.set(t, v); }
      if (!v) continue;
    }
    const sc = scoreFn(e);
    if (sc > bestSc) { bestSc = sc; bestPid = pid; }
  }
  return bestPid;
}

// Wave 52 (geminireview §35-B): table-driven AACI kits for Stage 3 (equipAssign.aaciKitsFor on pool ids: free items + the ship's
// own items, which stay where they already match; the ex slot only in joint mode). Proposals = per ship its best kit, kept when it
// gains >= AACI_KIT_MIN_GAIN of the fleet's expected AACI value (EA.aaciFleetValue: one AACI per stage, so a kit next to an
// existing strong one gains little) and >= half of the fleet's best gain; at most AACI_KIT_MAX_SHIPS ships, gain descending.
// losCtx ({ hqLevel, cn }, LoS-gated maps): when a ship's best kit lowers the fleet LoS (formula 33 at cn), its best kit that
// keeps the LoS is proposed after it (same gain gates). memo: Map (per run) keyed by the candidate gear.
const AACI_KIT_MIN_GAIN = 1.0;
const AACI_KIT_MAX_SHIPS = 2;
// Wave 59 (§40) multi = { multi: true, subs } (heavy-air route, optimizer.aaciMultiRoute): kits gaining >= AACI_MULTI.minGain on up to
// AACI_MULTI.maxShips ships (no relative cut); on a sub route ASW items are costly to give up and a kit may not cost a ship its
// opening ASW; equal gains -> the ship giving up the cheaper items first. null = the pre-Wave-59 proposals.
function aaciKitProposals(cand, pool, exJoint, antiSub, memo = null, losCtx = null, multi = null) {
  const key = `${cand.slots.map((sl) => `${sl.ship.rosterId}[${sl.equipIds.join(',')}]{${sl.exEquipPoolId != null ? sl.exEquipPoolId : ''}}`).join('|')}|${cand.lbas ? cand.lbas.sig : ''}${multi ? `|m${multi.subs ? 's' : ''}` : ''}`;
  if (memo && memo.has(key)) return memo.get(key);
  const used = getUsedPoolIds(cand);
  const free = [];
  for (let pid = 0; pid < pool.length; pid++) if (!used.has(pid)) free.push(pid);
  const exObjs = cand.slots.map((sl) => candExItem(sl, pool, exJoint));
  const lists = cand.slots.map((sl, i) => EA.aaciListOf(sl.ship, sl.equipIds.map((pid) => (pid != null ? pool[pid] : null)), exObjs[i]));
  const best = [];
  cand.slots.forEach((sl, si) => {
    const s = sl.ship;
    // ex token: the pool id; 'X' = an item the pool does not track (keep mode / synthetic) -- counted, never replaced
    const exTok = sl.exEquipPoolId != null ? sl.exEquipPoolId : (exObjs[si] ? 'X' : null);
    const itemOf = (t) => (t === 'X' ? exObjs[si] : pool[t]);
    const kitOpts = {
      held: sl.equipIds, ex: exTok, exOpen: !!exJoint && EA.exSlotOpened(s) && exTok !== 'X', free, itemOf, antiSub: antiSub || !!(multi && multi.subs),
      others: lists.filter((_, j) => j !== si), selfPos: si,
      canSlot: (e, k) => (k === 'ex' ? EA.exItemAllowed(s, e, {}) : canEquipInSlot(s, e, k)),
    };
    let kits = EA.aaciKitsFor(s, kitOpts);
    if (multi && multi.subs) { // (a kit never costs the ship its opening ASW on a sub route)
      const oasw = (c) => { const x = candShipsWithGear(c, pool, exJoint)[si]; return canOASW(cloneShipForSortie(x, false)); };
      if (oasw(cand)) kits = kits.filter((k) => oasw(applyAaciKitToCand(cand, si, k, pool)));
    }
    if (!kits.length) return;
    let safe = null;
    if (losCtx) { // best kit lowers the fleet LoS -> + the best kit that gives up no item with LoS and keeps the fleet LoS
      const losOf = (c) => calcFleetLoS33(candShipsWithGear(c, pool, exJoint).map((x) => cloneShipForSortie(x, false)), losCtx.hqLevel, losCtx.cn);
      const los0 = losOf(cand);
      const dropOf = (kit) => losOf(applyAaciKitToCand(cand, si, kit, pool)) < los0 - 1e-9;
      if (dropOf(kits[0])) safe = EA.aaciKitsFor(s, { ...kitOpts, protect: (e) => (e.los || 0) > 0 }).slice(0, 4).find((k) => !dropOf(k)) || null;
    }
    best.push({ si, kit: kits[0], safe });
  });
  const g = best.reduce((m, x) => Math.max(m, x.kit.gain), 0);
  const ok = multi
    ? (kit) => !!kit && kit.gain >= AACI_MULTI.minGain
    : (kit) => !!kit && kit.gain >= AACI_KIT_MIN_GAIN && kit.gain >= 0.5 * g;
  const out = [];
  const order = multi ? (a, b) => b.kit.gain - a.kit.gain || a.kit.cost - b.kit.cost || a.si - b.si : (a, b) => b.kit.gain - a.kit.gain || a.si - b.si;
  for (const x of best.filter((y) => ok(y.kit)).sort(order).slice(0, multi ? AACI_MULTI.maxShips : AACI_KIT_MAX_SHIPS)) {
    out.push({ si: x.si, kit: x.kit });
    if (ok(x.safe)) out.push({ si: x.si, kit: x.safe, losSafe: true });
  }
  if (memo) { if (memo.size >= 5000) memo.clear(); memo.set(key, out); }
  return out;
}
function applyAaciKitToCand(cand, si, kit, pool) {
  const next = cloneCandidate(cand);
  const sl = next.slots[si];
  sl.equipIds = kit.main.slice();
  const curEx = sl.exEquipPoolId != null ? sl.exEquipPoolId : null;
  if (kit.ex !== 'X' && kit.ex !== curEx) {
    sl.exEquipPoolId = kit.ex;
    sl.exEquipAdded = kit.ex != null && !EA.samePortItem(sl.ship, pool[kit.ex]);
  }
  return next;
}

// exJoint (Wave 35): a kit piece already in this ship's ex slot (AAFD for AACI, a lookout for TLR / TCI_LOOKOUT, the 412 lookout
// for TTL) is not duplicated in a main slot; that slot takes its normal role instead (radar, else torpedo). Keep mode unchanged.
// Wave 65 (geminireview §43): Stage 3 whole-ship modes of an auxiliary ship (AS / AR / AO / LHA; EA.auxModeLoadout: def = bulges,
// sea = guns + a seaplane recon in the largest plane slot, guns, aa). The generic moves never reached these hulls (the same-kind
// reassignment and the fleet gun assignment only move items of the kind a slot already holds, a hull swap re-equips through
// auxLoadout), so 2-3 大鯨 kept a medium-range SG radar (-9 pp boss S) and 2-1 never tried 3 bulges (+1.5 pp).
// auxKeepSlots: the hard-requirement items the modes keep in place (pool ids per slot, null = free): repair facilities, damecon,
// speed gear (type2 17), TP gear with a transport objective (opts.tpOn), drums / landing craft / amphibious tanks the route counts
// (features.checksDrums / checksDaihatsu, as tpCtx.keepKinds), ASW gear on anti-sub runs, radars on routes that count
// radar ships, and the ship's LoS items (seaplane recon / radar with LoS) when the fleet would fall below the route LoS target
// (+1.2, candLoSShort) without them. opts: { features, mapDef, hqLevel, tpOn }.
// Wave 65b: the Stage 3 aux mode order -- the Wave 65 range-safe modes first, then (switch on) 'fill' when the ship has an empty
// slot, then gunsR / bestR (the range-raising variants are the likely losers on fleets like 2-3: tried last)
function auxStage3Modes(hasEmpty, rangeOn = true) {
  return [...EA.AUX_MODES, ...(rangeOn && hasEmpty ? ['fill'] : []), ...(rangeOn ? ['gunsR', 'bestR'] : [])];
}
const AUX_MODE_ZH = { def: '全鼓包', sea: '双炮+水侦', guns: '全主炮', aa: '全对空', fill: '补空格(抬射程)', gunsR: '最强主炮(抬射程)', bestR: '最强装备(抬射程)' };
function auxKeepSlots(cand, si, pool, opts) {
  const sl = cand.slots[si];
  const f = opts.features || {};
  const antiSub = !!(f.isPureASWMap || f.bossHasSubs);
  const keep = sl.equipIds.map((pid) => {
    if (pid == null) return null;
    const e = pool[pid];
    if (e.type2 === ETYPE.REPAIR_FACILITY || isDamcon(e) || e.type2 === ETYPE.TURBINE) return pid;
    if (opts.tpOn && TR.isTpItem(e)) return pid;
    // route-counted routing gear (as tpCtx.keepKinds: drums with checksDrums, landing craft / amphibious tanks with checksDaihatsu)
    if ((f.checksDrums && e.type2 === ETYPE.DRUM) || (f.checksDaihatsu && (e.type2 === ETYPE.LANDING_CRAFT || e.type2 === ETYPE.AMP_TANK))) return pid;
    if (antiSub && (EA.isAswItem(e) || EA.auxAswPlaneOk(sl.ship, e))) return pid;
    if (f.checksRadars && isRadar(e)) return pid;
    return null;
  });
  const losIdx = [];
  sl.equipIds.forEach((pid, k) => {
    const e = pid != null ? pool[pid] : null;
    if (e && keep[k] == null && (e.los || 0) > 0 && (isRadar(e) || EA.SEAPLANE_TYPES.has(e.type2))) losIdx.push(k);
  });
  if (losIdx.length && f.checksLoS) {
    const probe = cloneCandidate(cand);
    for (const k of losIdx) probe.slots[si].equipIds[k] = null;
    if (candLoSShort(probe, pool, opts.mapDef, opts.hqLevel, f)) for (const k of losIdx) keep[k] = sl.equipIds[k];
  }
  return keep;
}
// The candidate with ship si re-equipped in aux mode `mode` (kept items stay, the others are released first; every new item is
// range-neutral, see EA.auxModeLoadout), or null when the mode does not apply / changes nothing.
// Wave 65b: the range-raising modes (EA.AUX_RANGE_MODES: fill = the empty slots only, every held item kept; gunsR / bestR = the
// free slots of auxKeepSlots) are returned only when the result really lifts the ship's range above what the kept items give
// (otherwise a range-safe mode covers the loadout), so they cost no move where no range-raising item is free.
function auxModeCandidate(cand, si, pool, mode, opts) {
  const next = cloneCandidate(cand);
  const sl = next.slots[si];
  const s = sl.ship;
  const rangeMode = EA.AUX_RANGE_MODES.includes(mode);
  const keep = mode === 'fill' ? sl.equipIds.slice() : auxKeepSlots(cand, si, pool, opts);
  const used = getUsedPoolIds(next);
  sl.equipIds.forEach((pid, k) => { if (pid != null && keep[k] == null) used.delete(pid); });
  const f = opts.features || {};
  const exItem = sl.exEquipPoolId != null ? pool[sl.exEquipPoolId] : null;
  const arr = EA.auxModeLoadout(s, mode, keep, (pred, score, k) => {
    const pid = findBestUnused(pool, used, s, pred, score, k);
    if (pid < 0) return null;
    used.add(pid);
    return pid;
  }, { itemOf: (p) => pool[p], exItem, radarsOk: !f.checksRadars, antiSub: !!(f.isPureASWMap || f.bossHasSubs) });
  if (!arr || arr.every((p, k) => p === cand.slots[si].equipIds[k])) return null;
  if (rangeMode) {
    const items = (ids) => [...ids.map((p) => (p != null ? pool[p] : null)), exItem];
    if (!(calcShipRange(s, items(arr)) > calcShipRange(s, items(keep)))) return null;
  }
  sl.equipIds = arr;
  return next;
}

// §92 C: aiTargets (AI.installTargets, engine picker only) enables the modes AI_COMBO_1 / 2 / 3: 2 / 1 / 0 main guns, the other
// slots the engine's best multiset of the free anti-installation items + her own (AI.pickAntiInstallCombo; a slot no item fits
// takes a gun, else a small radar); false when no anti-installation item fits. ANTI_INSTALL / ANTI_INSTALL_2 unchanged.
// exRadarKit (§92-8 (4)): MTR / TLR count a surface radar in the ex slot as the kit's radar (false: as before, constraints.ddExRadarKit)
// daFit (Wave 117, geminireview3 §98-2; constraints.ddModeDAFit, false under pre84): 'DA' scores the guns as autoEquipFleet does
// (+ improvement and calcEquipFitScoreBonus: the fit / visible bonuses -- they were left out) and fills slot 3 with a torpedo when
// no small radar is free (it stayed empty), so the gun mode competes with TCI at its real strength
// keepDA (geminireview3 §101-1; constraints.ddFillKeepDA, false under pre84): a hull with two guns takes no torpedo as a filler (slot 3
// without a free small radar, the fourth slot: EA.keepDACtx -- a lookout, else an AA gun ...), so 'DA' stays a double attack; the mode
// 'MMTR' is the 主主魚電 that torpedo made of a 4-slot destroyer (two guns, D guns first, + torpedo + surface radar)
function applyDDMode(cand, slotIdx, pool, mode, exJoint = false, aiTargets = null, exRadarKit = true, daFit = true, keepDA = true) {
  const sl = cand.slots[slotIdx];
  const s = sl.ship;
  const count = s.slotCount || 2;
  const used = getUsedPoolIds(cand);
  for (const pid of sl.equipIds) { if (pid != null) used.delete(pid); }
  const picked = [];
  // (Wave 51: a ship with per-slot restrictions only takes an item its picks + it can still be arranged with)
  const restricted = hasSlotRestrictions(s);
  const take = (pred, scoreFn) => {
    const fitIds = restricted ? [...picked, ...new Array(Math.max(0, count - picked.length)).fill(null)] : undefined;
    const pid = findBestUnused(pool, used, s, pred, scoreFn, undefined, fitIds);
    if (pid >= 0) { used.add(pid); picked.push(pid); }
    return pid;
  };
  const exItem = exJoint && sl.exEquipPoolId != null ? pool[sl.exEquipPoolId] : null;
  const exHas = (pred) => !!exItem && pred(exItem);
  // stand-in for a kit piece the ex slot already holds: >= 0 = satisfied, the slot itself is filled after the mode's picks
  let exFill = 0;
  const takeOrEx = (exPred, pred, scoreFn) => (exHas(exPred) ? (exFill++, 0) : take(pred, scoreFn));
  // §92-8 (4): a surface radar in the ex slot (the engine's 主魚電 / 魚見電 radar: isRadar, LoS >= 5, anywhere incl. the ex slot --
  // combat.js rollDDNightSpecialCI) is the kit's radar; the freed main slot takes a torpedo first (the generic torpedo cut-in after
  // a failed DD cut-in, 魚魚水 with a 412), else a gun -- before, MTR / TLR put a second radar into a main slot
  const surfRadar = (e) => isRadar(e) && (e.los || 0) >= 5;
  let exFillT = 0;
  const takeOrExR = (pred, scoreFn) => (exRadarKit && exHas(surfRadar) ? (exFillT++, 0) : take(pred, scoreFn));

  if (mode === 'DA') {
    for (let k = 0; k < Math.min(2, count); k++) take((e) => e.type2 === ETYPE.SMALL_GUN, (e) => (e.fp || 0) * 10 + (e.aa || 0) * 4 + (e.acc || 0) * 5 + (e.lv || 0) * 3 + (daFit ? calcEquipFitScoreBonus(s, e) : 0));
    if (count >= 3 && take((e) => e.type2 === ETYPE.SMALL_RADAR, (e) => (e.los || 0) * 10 + (e.acc || 0) * 5 + (e.aa || 0) * 3) < 0 && daFit && !keepDA) {
      take((e) => e.type2 === ETYPE.TORPEDO, (e) => (e.torp || 0) * 10 + (e.lv || 0) * 3);
    } // (keepDA: the slot is filled below)
  } else if (mode === 'TCI') {
    if (count < 2) return false;
    for (let k = 0; k < count; k++) take((e) => e.type2 === ETYPE.TORPEDO, (e) => (e.torp || 0) * 10 + (e.lv || 0) * 3);
    if (picked.length < 2) return false;
  } else if (mode === 'MTR') {
    if (count < 3) return false;
    const g = take((e) => e.type2 === ETYPE.SMALL_GUN, (e) => (e.id === GUN_D3_ID ? 500 : e.id === GUN_D2_ID ? 350 : 0) + (e.fp || 0) * 10 + (e.acc || 0) * 5);
    const t = take((e) => e.type2 === ETYPE.TORPEDO, (e) => (e.torp || 0) * 10 + (e.lv || 0) * 3);
    const r = takeOrExR((e) => e.type2 === ETYPE.SMALL_RADAR && (e.los || 0) >= 5, (e) => (e.acc || 0) * 10 + (e.los || 0) * 6);
    if (g < 0 || t < 0 || r < 0) return false;
  } else if (mode === 'MMTR') {
    if (count < 4) return false;
    const gunSc = (e) => (e.id === GUN_D3_ID ? 500 : e.id === GUN_D2_ID ? 350 : 0) + (e.fp || 0) * 10 + (e.acc || 0) * 5 + (e.lv || 0) * 3 + calcEquipFitScoreBonus(s, e);
    const g1 = take((e) => e.type2 === ETYPE.SMALL_GUN, gunSc);
    const g2 = take((e) => e.type2 === ETYPE.SMALL_GUN, gunSc);
    const t = take((e) => e.type2 === ETYPE.TORPEDO, (e) => (e.torp || 0) * 10 + (e.lv || 0) * 3);
    const r = takeOrExR((e) => e.type2 === ETYPE.SMALL_RADAR && (e.los || 0) >= 5, (e) => (e.acc || 0) * 10 + (e.los || 0) * 6);
    if (g1 < 0 || g2 < 0 || t < 0 || r < 0) return false;
  } else if (mode === 'TLR') {
    // 魚見電 (Torp + Lookout + Surface Radar los>=5)
    if (count < 3) return false;
    const t = take((e) => e.type2 === ETYPE.TORPEDO, (e) => (e.torp || 0) * 10 + (e.lv || 0) * 3);
    const l = takeOrEx((e) => e.type2 === ETYPE.LOOKOUT, (e) => e.type2 === ETYPE.LOOKOUT, (e) => (e.id === TORP_SQD_LOOKOUT_ID ? 300 : 150) + (e.acc || 0) * 5);
    const r = takeOrExR((e) => e.type2 === ETYPE.SMALL_RADAR && (e.los || 0) >= 5, (e) => (e.acc || 0) * 10 + (e.los || 0) * 6);
    if (t < 0 || l < 0 || r < 0) return false;
  } else if (mode === 'TTL') {
    // 魚魚水 (2x Torp + Torpedo Squadron Skilled Lookout 412)
    if (count < 3) return false;
    const t1 = take((e) => e.type2 === ETYPE.TORPEDO, (e) => (e.torp || 0) * 10 + (e.lv || 0) * 3);
    const t2 = take((e) => e.type2 === ETYPE.TORPEDO, (e) => (e.torp || 0) * 10 + (e.lv || 0) * 3);
    const l = takeOrEx((e) => e.id === TORP_SQD_LOOKOUT_ID, (e) => e.id === TORP_SQD_LOOKOUT_ID, () => 300);
    if (t1 < 0 || t2 < 0 || l < 0) return false;
  } else if (mode === 'TCI_LOOKOUT') {
    // 2x Torp + Skilled Lookout (+5/+8 CI rate!)
    if (count < 3) return false;
    const t1 = take((e) => e.type2 === ETYPE.TORPEDO, (e) => (e.torp || 0) * 10 + (e.lv || 0) * 3);
    const t2 = take((e) => e.type2 === ETYPE.TORPEDO, (e) => (e.torp || 0) * 10 + (e.lv || 0) * 3);
    const l = takeOrEx((e) => e.type2 === ETYPE.LOOKOUT, (e) => e.type2 === ETYPE.LOOKOUT, (e) => (e.id === TORP_SQD_LOOKOUT_ID ? 300 : 150) + (e.acc || 0) * 5);
    if (t1 < 0 || t2 < 0 || l < 0) return false;
  } else if (mode === 'AACI') {
    if (count < 3) return false;
    const g1 = take((e) => e.type2 === ETYPE.SMALL_GUN && (e.aa || 0) >= 6, (e) => (e.aa || 0) * 10 + (e.fp || 0) * 5);
    const g2 = take((e) => e.type2 === ETYPE.SMALL_GUN && (e.aa || 0) >= 6, (e) => (e.aa || 0) * 10 + (e.fp || 0) * 5);
    const af = takeOrEx((e) => e.type2 === ETYPE.AAFD, (e) => e.type2 === ETYPE.AAFD, (e) => (e.aa || 0) * 10);
    if (g1 < 0 || g2 < 0 || af < 0) return false;
  } else if (mode === 'ASW') {
    const so = take((e) => e.type2 === ETYPE.SONAR || e.type2 === ETYPE.LARGE_SONAR, (e) => (e.asw || 0) * 10 + (e.lv || 0) * 3);
    if (so < 0) return false;
    if (count >= 2) {
      const p2 = take((e) => ASW_SYNERGY_DCP_IDS.has(e.id), (e) => (e.asw || 0) * 10 + (e.lv || 0) * 3);
      if (p2 < 0) take((e) => e.type2 === ETYPE.DEPTH_CHARGE, (e) => (e.asw || 0) * 10);
    }
    if (count >= 3) {
      const p3 = take((e) => ASW_SYNERGY_DC_IDS.has(e.id), (e) => (e.asw || 0) * 10 + (e.lv || 0) * 3);
      if (p3 < 0) take((e) => PURE_DC_IDS.has(e.id), (e) => (e.asw || 0) * 10);
    }
  } else if (mode === 'DA_SONAR') {
    // Wave 56 (geminireview §38): 2 main guns (night DA) + 1 sonar (opening ASW of an unconditional / 1-sonar OASW destroyer);
    // a 4-slot hull adds a DC projector (else a DC). The caller keeps it only when the result has opening ASW.
    if (count < 3) return false;
    const g1 = take((e) => e.type2 === ETYPE.SMALL_GUN, (e) => (e.fp || 0) * 10 + (e.acc || 0) * 5 + (e.lv || 0) * 3);
    const g2 = take((e) => e.type2 === ETYPE.SMALL_GUN, (e) => (e.fp || 0) * 10 + (e.acc || 0) * 5 + (e.lv || 0) * 3);
    const so = take((e) => e.type2 === ETYPE.SONAR || e.type2 === ETYPE.LARGE_SONAR, (e) => (e.asw || 0) * 10 + (e.lv || 0) * 3);
    if (g1 < 0 || g2 < 0 || so < 0) return false;
    if (count >= 4) {
      const p4 = take((e) => ASW_SYNERGY_DCP_IDS.has(e.id), (e) => (e.asw || 0) * 10 + (e.lv || 0) * 3);
      if (p4 < 0) take((e) => e.type2 === ETYPE.DEPTH_CHARGE, (e) => (e.asw || 0) * 10);
    }
  } else if (mode === 'ASW_HYBRID') {
    const so = take((e) => e.type2 === ETYPE.SONAR || e.type2 === ETYPE.LARGE_SONAR, (e) => (e.asw || 0) * 10 + (e.lv || 0) * 3);
    if (so < 0) return false;
    if (count >= 2) take((e) => e.type2 === ETYPE.DEPTH_CHARGE, (e) => (e.asw || 0) * 10 + (e.lv || 0) * 3);
    if (count >= 3) take((e) => e.type2 === ETYPE.SMALL_GUN, (e) => (e.fp || 0) * 10 + (e.acc || 0) * 5 + (e.lv || 0) * 3);
  } else if (mode === 'ANTI_INSTALL') {
    for (let k = 0; k < Math.min(2, count); k++) take((e) => e.type2 === ETYPE.SMALL_GUN, (e) => (e.fp || 0) * 10 + (e.acc || 0) * 5 + (e.lv || 0) * 3);
    if (count >= 3) {
      const ai = take(isAntiInstallGear, antiInstallGearScore);
      if (ai < 0) return false;
    }
  } else if (mode === 'ANTI_INSTALL_2') {
    if (count < 2) return false;
    take((e) => e.type2 === ETYPE.SMALL_GUN, (e) => (e.fp || 0) * 10 + (e.acc || 0) * 5 + (e.lv || 0) * 3);
    let aiCount = 0;
    for (let k = 1; k < count; k++) {
      if (take(isAntiInstallGear, antiInstallGearScore) >= 0) aiCount++;
    }
    if (aiCount === 0) return false;
  } else if (mode === 'AI_COMBO_1' || mode === 'AI_COMBO_2' || mode === 'AI_COMBO_3') {
    const guns = mode === 'AI_COMBO_1' ? 2 : mode === 'AI_COMBO_2' ? 1 : 0;
    if (!aiTargets || !aiTargets.list || !aiTargets.list.length || count - guns < 1 || (guns === 0 && count < 3)) return false;
    for (let k = 0; k < guns; k++) take((e) => e.type2 === ETYPE.SMALL_GUN, (e) => (e.fp || 0) * 10 + (e.acc || 0) * 5 + (e.lv || 0) * 3);
    const n0 = picked.length;
    const slots = [];
    for (let k = n0; k < count; k++) slots.push(k);
    const pidOf = new Map();
    const cands = [];
    for (let pid = 0; pid < pool.length; pid++) {
      if (used.has(pid) || !isAntiInstallGear(pool[pid]) || !canEquipMaster(s, pool[pid])) continue;
      pidOf.set(pool[pid], pid);
      cands.push(pool[pid]);
    }
    const items = [...picked.map((p) => pool[p]), ...new Array(count - n0).fill(null)];
    const r = AI.pickAntiInstallCombo(s, items, slots, cands, aiTargets, { exItem: exJoint && sl.exEquipPoolId != null ? pool[sl.exEquipPoolId] : null, minGain: -Infinity });
    if (!r || !r.picks.some(Boolean)) return false;
    const ids = [...picked, ...r.picks.map((e) => (e ? pidOf.get(e) : null))];
    for (const p of ids) if (p != null) used.add(p);
    for (let k = n0; k < count; k++) {
      if (ids[k] != null) continue;
      let f = findBestUnused(pool, used, s, (e) => e.type2 === ETYPE.SMALL_GUN, (e) => (e.fp || 0) * 10 + (e.acc || 0) * 5 + (e.lv || 0) * 3, k);
      if (f < 0) f = findBestUnused(pool, used, s, (e) => e.type2 === ETYPE.SMALL_RADAR, (e) => (e.los || 0) * 10 + (e.acc || 0) * 5, k);
      if (f >= 0) { ids[k] = f; used.add(f); }
    }
    picked.length = 0;
    for (const p of ids) picked.push(p);
  }
  // (§92-8 (4): the slot an ex-held surface radar freed: a torpedo, else a main gun)
  for (let i = 0; i < exFillT && picked.length < count; i++) {
    if (take((e) => e.type2 === ETYPE.TORPEDO, (e) => (e.torp || 0) * 10 + (e.lv || 0) * 3) < 0) take((e) => e.type2 === ETYPE.SMALL_GUN, (e) => (e.fp || 0) * 10 + (e.acc || 0) * 5 + (e.lv || 0) * 3);
  }
  // (exJoint: slots freed by an ex-held kit piece take the normal DD role: small radar, else torpedo)
  for (let i = 0; i < exFill && picked.length < count; i++) {
    const f = take((e) => e.type2 === ETYPE.SMALL_RADAR, (e) => (e.los || 0) * 10 + (e.acc || 0) * 5 + (e.aa || 0) * 3);
    if (f < 0) take((e) => e.type2 === ETYPE.TORPEDO, (e) => (e.torp || 0) * 10 + (e.lv || 0) * 3);
  }
  if (!picked.length) return false;
  while (picked.length < count) picked.push(null);
  sl.equipIds = picked.slice(0, count);
  // Wave 51 (audit20 H1): legal arrangement; restricted / 4-slot DD: the empty slots filled (radar, torpedo, AA gun ...)
  // (§101-1: and, with keepDA, slot 3 of the 'DA' mode when no small radar was free)
  legalizeCandSlot(sl, pool, { used });
  if ((restricted || count >= 4 || (keepDA && daFit && mode === 'DA')) && sl.equipIds.some((p) => p == null)) {
    const out = EA.fillEmptySlots(s, sl.equipIds, (p) => pool[p], (pred, sc) => {
      const fitIds = restricted ? sl.equipIds : undefined;
      const pid = findBestUnused(pool, used, s, pred, sc, undefined, fitIds);
      if (pid >= 0) used.add(pid);
      return pid >= 0 ? pid : null;
    }, { antiSub: mode === 'ASW' || mode === 'ASW_HYBRID' || mode === 'DA_SONAR', antiInstall: mode === 'ANTI_INSTALL' || mode === 'ANTI_INSTALL_2' || mode.startsWith('AI_COMBO'), exItem: sl.exEquipPoolId != null ? pool[sl.exEquipPoolId] : null, ...EA.keepDACtx(s, keepDA) });
    out.forEach((p, k) => { sl.equipIds[k] = p; });
  }
  return true;
}

// ---- Wave 57 (B): whole-fleet equipment assignment starts ------------------------------------------------------------------
// Stage 3 changes one ship (or one slot) per move, and every move must pass a paired test on its own; a gain that needs two
// coordinated changes (Johnston 双炮单声呐 AND the 5inch Mk.30 改 its fit bonus favours handed over by 吹雪 AND one fighter of
// 赤城 less) is found only when some Stage 2 profile happens to build it (4-4 bossA: only the (少战多攻) start did). For each
// Stage 2 elite (roster + order + formations fixed) this builds start candidates of the whole fleet's equipment:
//  1. role plans per ship: 'keep'; DD / DE (map with submarines): 2 guns + radar / 2 guns + sonar (kept only when it gives
//     opening ASW) / sonar + DC + gun; carriers: one fighter less / more (the swapped plane = the best free attack plane /
//     fighter; planes re-take their best slots, EA.permuteCandidatePlanes)
//  2. per combination (at most FLEET_ASSIGN.maxDeviate ships off 'keep'): the main guns of the whole fleet are re-assigned by a
//     maximum-weight assignment (Hungarian, EA.optimalAssignment) of every held + free gun of the type over every slot holding
//     one -- approximate score = the fit-aware item value EA.genericKindScore (firepower / accuracy / AA / improvement + visible
//     and fit-gun bonuses), so the HA / non-HA classes of the Stage 3 'reassign' move do not split the guns; D guns and the
//     guns of a ship with an active AACI stay; then the OASW re-solve (oaswRepairCandidate)
//  3. the caller screens the combinations by simulation (160 CRN trials), re-runs the best FLEET_ASSIGN.topK at 400 and
//     replaces the elite's start by its best paired-significant improvement; Stage 3 refines it.
const FLEET_ASSIGN = Object.freeze({ maxDeviate: 2, maxCombos: 40, topK: 2, screenTrials: 160, confirmTrials: 400, zReplace: 1.0 });
// Wave 117 (geminireview3 §98): the high-luck destroyer choice of Stage 1 -- the torpedo twin replaces the two-gun one at paired
// z >= zTci on the skeleton's short-sim sample (classifyPairedImprovement; the Stage 2 whole-fleet start's zReplace)
const DD_LUCK = Object.freeze({ zTci: 1.0 });
// Wave 117b: the near-cut Stage 2B starts (ELITE_BAND, see its use): paired z band against the weakest base elite on the 2B sample
// and on a fresh reTrials sample (seed 2B ^ salt), at most max extra starts
const ELITE_BAND = Object.freeze({ zBand: 1.0, max: 2, reTrials: 1600, salt: 0x656c6264 });
const FA_GUN_T2 = [ETYPE.SMALL_GUN, ETYPE.MEDIUM_GUN, ETYPE.LARGE_GUN];
// Wave 84: profile name at an air level below air superiority ('空优全火力' -> '均势全火力'; other names get a suffix)
const AIR_LEVEL_ZH = { parity: '均势', denial: '劣势', none: '无舰战' };
const airLevelName = (name, lv) => (!lv ? name : /^空优/.test(name) ? name.replace(/^空优/, AIR_LEVEL_ZH[lv]) : `${name}·${AIR_LEVEL_ZH[lv]}`);
const isAttackPlaneEq = (e) => !!e && (e.type2 === ETYPE.TORP_BOMBER || e.type2 === ETYPE.DIVE_BOMBER) && !isNoapEq(e) && !isNightPlaneEq(e);
const isDayFighterEq = (e) => !!e && e.type2 === ETYPE.FIGHTER && !isNightPlaneEq(e);
// carrier: one fighter less (delta -1: the weakest fighter -> the best free attack plane) or more (+1: the weakest attack plane
// -> the best free fighter; at least one attack plane stays). false = no such change.
function shiftCarrierFighters(cand, si, pool, delta, subs = false, nightCv = true) { // (nightCv false: permuteCandidatePlanes as before §102-3)
  const sl = cand.slots[si];
  const s = sl.ship;
  const planes = (k) => ((s.slotPlanes || [])[k] || 0);
  const held = sl.equipIds.map((pid, k) => ({ pid, k, e: pid != null ? pool[pid] : null })).filter((x) => x.e && planes(x.k) > 0);
  const ftr = held.filter((x) => isDayFighterEq(x.e));
  const atk = held.filter((x) => isAttackPlaneEq(x.e));
  const used = getUsedPoolIds(cand);
  for (const pid of EA.lbasReservedIds(cand)) used.add(pid);
  const weakest = (list) => list.slice().sort((a, b) => EA.planeSlotValue(s, a.k, a.e) - EA.planeSlotValue(s, b.k, b.e) || b.k - a.k)[0];
  let out, pick;
  if (delta < 0) {
    if (!ftr.length) return false;
    out = weakest(ftr);
    pick = findBestUnused(pool, used, s, isAttackPlaneEq, (e) => EA.genericKindScore(s, e), out.k);
  } else {
    if (atk.length < 2) return false;
    out = weakest(atk);
    pick = findBestUnused(pool, used, s, isDayFighterEq, (e) => EA.genericKindScore(s, e), out.k);
  }
  if (pick < 0) return false;
  sl.equipIds[out.k] = pick;
  EA.permuteCandidatePlanes(cand, pool, { subs: !!subs, ...(nightCv ? {} : { nightCv: false }) });
  return true;
}
// whole-fleet main-gun assignment (per gun type2, HA / non-HA merged); returns the number of changed slots
function fleetGunAssignment(cand, pool, exJoint = false) {
  const reserved = EA.lbasReservedIds(cand);
  const fixedShip = cand.slots.map((sl) => EA.aaciListOf(sl.ship, sl.equipIds.map((p) => (p != null ? pool[p] : null)), candExItem(sl, pool, exJoint)).length > 0);
  const isDGun = (e) => e.id === GUN_D2_ID || e.id === GUN_D3_ID;
  let changed = 0;
  for (const t2 of FA_GUN_T2) {
    const g = [];
    cand.slots.forEach((sl, si) => {
      if (fixedShip[si]) return;
      sl.equipIds.forEach((pid, k) => {
        if (pid == null || reserved.has(pid)) return;
        const e = pool[pid];
        if (e.type2 === t2 && !isDGun(e) && canEquipInSlot(sl.ship, e, k)) g.push({ si, k, pid });
      });
    });
    if (!g.length) continue;
    const used = getUsedPoolIds(cand);
    const free = [];
    for (let pid = 0; pid < pool.length; pid++) if (!used.has(pid) && !reserved.has(pid) && pool[pid].type2 === t2 && !isDGun(pool[pid])) free.push(pid);
    if (g.length < 2 && !free.length) continue;
    const slots = g.map((x) => {
      const ship = cand.slots[x.si].ship;
      const rg = EA.auxSlotRangeGuardOf(cand, x.si, x.k, pool); // (Wave 65: no range-raising gun onto an aux ship)
      return { cur: x.pid, allowed: (pid) => canEquipInSlot(ship, pool[pid], x.k) && (!rg || pid === x.pid || rg(pool[pid])), score: (pid) => EA.genericKindScore(ship, pool[pid]) };
    });
    const r = EA.optimalAssignment(slots, [...g.map((x) => x.pid), ...free]);
    if (!r.changed) continue;
    g.forEach((x, i) => {
      if (r.assign[i] !== x.pid) changed++;
      cand.slots[x.si].equipIds[x.k] = r.assign[i];
    });
  }
  return changed;
}
// ---- Wave 80 (geminireview2 §63-§66): whole-fleet carrier plane re-solve ----------------------------------------------------
// Fighters and attack planes of every carrier plane slot are re-assigned together, with the free warehouse planes of those kinds:
// the most attack value whose air power reaches a target air power. Stage 3 changes one slot or one item pair per move, each move
// paired-tested alone, and moving the fighters out of the big slots takes coordinated changes (fighters into small slots, the
// spare air power into attack planes -- either half alone drops below the line or wastes it): live 3-5 final [cond 49] 龍驤改
// [9,24,5,5] [零戦32, 紫電改二, FM-2, TBF] -> [零戦32, TBF, 紫電改二, 紫電改二 (idle)] S +1.26pp (z 3.98); [cond 85] 赤城改's 紫電改二
// and the idle second one into 龍驤改's 5-plane slots, the spare air power (192 -> 174, H parity line 170) into an SBD-5 for
// 翔鶴改's F4F-4: S +1.77pp (z 4.11). Lagrangian: per lambda a maximum-weight assignment (EA.hungarianMin) of
// attack(item, slot) + lambda x airPower(item, slot); air power grows with lambda, so bisection gives the smallest lambda reaching
// the target -- the most attack at that air power on the convex frontier.
//   attack = (bomb / torp x sqrt(planes left), visible bonus and improvement incl. -- EA.planeSlotValue -- + strikeConst) x tbMult
//   for torpedo bombers (the 0.8 / 1.5 airstrike multiplier's mean) + shellW x (torp + 1.3 bomb) (carrier shelling, slot-blind),
//   x leaderMult in slot 1 with proficiency (the leader's crit bonus); fighters 0. planes left = planes - L, for each L of
//   CV_AIR.attritions: losses before the strikes that matter cost a small slot's attack plane most of its damage, while a fighter
//   keeps its proficiency air power (+25) while one plane is left -- the same 3-5 starts, simulated (20000 trials): [cond 85] L 0
//   +1.0pp, L 3 +2.2pp, L 6 +2.3pp; [cond 49] L 0 +2.7pp, L 3 +1.5pp. So every L is offered (duplicates dropped) and the
//   simulation picks.
// Moved: day fighters and dive / torpedo bombers (fighter-bombers included) -- not night planes, NOAP, recon / Saiun, jets,
// LBAS-held planes, nor ASW-class bombers on maps with submarines (opts.subs) or anti-installation dive bombers on installation
// maps (opts.install). A carrier holding an attack plane keeps one. targets: [{ T, tag }] (fleet air power, calcSlotAirPower
// sums). Returns [{ cand, desc, T, L, ap }] (per L, in target order), distinct from the parent and from each other.
// §92 B (geminireview3 §92-5): opts.extraRows = spare plane rows of non-carriers ([{ si, k, ship, n, cur, cost, arranged }]: a row of
// EA.fleetAirRows -- cur its item, kept unless a fighter takes the row; arranged: the ship's equipIds with her core items in the
// small slots, applied when one of her rows takes a fighter). Such a row takes a day fighter or a seaplane fighter it may carry
// (no attack plane) at an attack value of -cost and an air power of ap(fighter) - ap(cur) -- cur stays in the fixed air power --,
// or keeps cur (its empty column); so one Lagrangian path serves 0-carrier fleets (the cheapest rows reaching a line) and mixed
// ones (a battleship row that holds the line lets a carrier trade a fighter for an attack plane). A row no free fighter fits is
// dropped; with none left the function is the one above, unchanged.
const CV_AIR = Object.freeze({ attritions: [0, 3, 6], slotBonus: 1000, tbMult: 1.15, strikeConst: 10, shellW: 1.5, leaderMult: 1.02, profMult: 0.05, freeFtr: 8, freeAtk: 14, freeFB: 4, iters: 24, lamMax: 1e4 });
function cvAirMovable(e, opts = {}) {
  if (!e || !(isDayFighterEq(e) || isAttackPlaneEq(e))) return false;
  const cls = EA.stage3SlotClass(e);
  if (!cls) return false;
  if (opts.subs && /asw/.test(cls)) return false;
  if (opts.install && /:ai/.test(cls)) return false;
  return true;
}
const cvStrikes = (e) => isAttackPlaneEq(e) && ((e.torp || 0) > 0 || (e.bomb || 0) > 0);
function cvAttackValue(ship, k, e, attrition = 0) {
  if (!isAttackPlaneEq(e)) return 0;
  const n = ((ship.slotPlanes || [])[k]) || 0;
  if (!(n > 0)) return 0;
  const left = Math.max(0, n - attrition);
  const strike = left > 0 ? (EA.planeSlotValue(ship, k, e) * Math.sqrt(left / n) + CV_AIR.strikeConst) * (e.type2 === ETYPE.TORP_BOMBER ? CV_AIR.tbMult : 1) * (1 + CV_AIR.profMult * (e.alv || 0) / 7) : 0;
  return strike * (k === 0 && (e.alv || 0) > 0 ? CV_AIR.leaderMult : 1) + CV_AIR.shellW * ((e.torp || 0) + 1.3 * (e.bomb || 0));
}
function carrierAirVariants(cand, pool, opts = {}) {
  const targets = (opts.targets || []).filter((t) => t && Number.isFinite(t.T));
  if (!targets.length) return [];
  const mv = { subs: !!opts.subs, install: !!opts.install };
  const reserved = EA.lbasReservedIds(cand);
  const rows = [];
  cand.slots.forEach((sl, si) => {
    if (!isCarrier(sl.ship)) return;
    sl.equipIds.forEach((pid, k) => {
      const n = ((sl.ship.slotPlanes || [])[k]) || 0;
      if (n <= 0 || (pid != null && (reserved.has(pid) || !cvAirMovable(pool[pid], mv)))) return;
      rows.push({ si, k, ship: sl.ship, n, cur: pid });
    });
  });
  const used = getUsedPoolIds(cand);
  for (const pid of reserved) used.add(pid);
  // (§92 B: the non-carrier rows a free day fighter / seaplane fighter -- or a carrier's movable fighter -- fits)
  const xrows = !(opts.extraRows && opts.extraRows.length) ? [] : opts.extraRows.filter((r) => {
    for (let pid = 0; pid < pool.length; pid++) {
      if ((used.has(pid) && !rows.some((x) => x.cur === pid)) || reserved.has(pid) || !EA.isFleetAirFighter(pool[pid])) continue;
      if (canEquipInSlot(r.ship, pool[pid], r.k)) return true;
    }
    return false;
  });
  if (!xrows.length && rows.length < 2) return [];
  const sig = (e) => `${e.id}.${e.lv || 0}.${e.alv || 0}`;
  const freeF = [], freeA = [];
  for (let pid = 0; pid < pool.length; pid++) {
    if (used.has(pid) || !cvAirMovable(pool[pid], mv)) continue;
    if (!rows.some((r) => canEquipInSlot(r.ship, pool[pid], r.k)) && !(xrows.length && isDayFighterEq(pool[pid]) && xrows.some((r) => canEquipInSlot(r.ship, pool[pid], r.k)))) continue;
    (isDayFighterEq(pool[pid]) ? freeF : freeA).push(pid);
  }
  const topFree = (list, val, cap, perSig = rows.length) => {
    const cnt = new Map();
    const out = [];
    for (const pid of list.map((p) => ({ p, v: val(pool[p]) })).sort((a, b) => b.v - a.v || a.p - b.p).map((x) => x.p)) {
      const sg = sig(pool[pid]);
      const c = cnt.get(sg) || 0;
      if (c >= perSig) continue;
      cnt.set(sg, c + 1);
      out.push(pid);
      if (out.length >= cap) break;
    }
    return out;
  };
  const atkRank = (e) => ((e.type2 === ETYPE.TORP_BOMBER ? (e.torp || 0) * CV_AIR.tbMult : (e.bomb || 0)) + 0.2 * (e.lv || 0)) * Math.sqrt(18) * (1 + CV_AIR.profMult * (e.alv || 0) / 7)
    + CV_AIR.shellW * ((e.torp || 0) + 1.3 * (e.bomb || 0));
  // (Wave 81, geminireview2 §71: attack planes with AA -- fighter-bombers such as FM-2, aa 6 / bomb 2 -- rank low on attack alone and
  // were cut by the 14 best free attack planes; up to freeFB more of them. Wave 82, §75: ranked by small-slot air power first (attack
  // only breaks ties: 4 SBD-5, aa 2 / bomb 7, outranked FM-2 on air power + 0.5 x attack) and one copy per item, so identical
  // planes no longer fill every place)
  const topA = topFree(freeA, atkRank, CV_AIR.freeAtk);
  // (Wave 83, §76: places left after the one-copy round take further copies in the same order -- two identical FM-2 and nothing
  // else with AA: both are needed to reach a line one of them misses)
  const fbRank = (e) => calcSlotAirPower(e, 12, false) * 1000 + atkRank(e);
  const fbList = freeA.filter((pid) => (pool[pid].aa || 0) > 0 && !topA.includes(pid));
  const topFB = topFree(fbList, fbRank, CV_AIR.freeFB, 1);
  if (topFB.length < CV_AIR.freeFB) topFB.push(...topFree(fbList.filter((pid) => !topFB.includes(pid)), fbRank, CV_AIR.freeFB - topFB.length, Math.max(1, rows.length - 1)));
  // (§92 B: + the free seaplane fighters an extra row may carry, by air power)
  const freeS = [];
  if (xrows.length) for (let pid = 0; pid < pool.length; pid++) if (!used.has(pid) && pool[pid].type2 === ETYPE.SEAPLANE_FIGHTER && xrows.some((r) => canEquipInSlot(r.ship, pool[pid], r.k))) freeS.push(pid);
  const items = [...rows.map((r) => r.cur).filter((p) => p != null),
    ...topFree(freeF, (e) => calcSlotAirPower(e, 18, false), CV_AIR.freeFtr, xrows.length ? rows.length + xrows.length : undefined), ...topA, ...topFB,
    ...(freeS.length ? topFree(freeS, (e) => calcSlotAirPower(e, 6, false), 4, rows.length + xrows.length) : [])];
  const nCv = rows.length; // (carrier rows first, then the extra rows)
  const allRows = xrows.length ? [...rows, ...xrows] : rows;
  const m = items.length + allRows.length; // (+ one empty column per row; an extra row's keeps its item)
  // Wave 84: + one solve per target with the fewest fighter slots ('slots': slotBonus per slot holding a striking attack plane,
  // far above any attack value, so the number of attack slots comes first and the attack value orders the rest). The attack
  // value alone trades planes for planes and keeps two fighters in the small slots where one in the largest slot holds the
  // line and frees a slot: fixture 6-2 赤城改 [20,20,32,10], parity line 69 -- [彗星, 零戦52, TBF, 零戦52] (air power 107) vs
  // [TBF, 彗星, 零戦52, 彗星] (76), boss S +0.9pp for the second, which no L offered. opts.fewSlots: false = the L solves only.
  const Ls = opts.attrition != null ? [opts.attrition] : [...(opts.attritions || CV_AIR.attritions), ...(opts.fewSlots === false || opts.attritions ? [] : ['slots'])];
  const pruneOn = opts.repairPrune !== false; // (false: the pre-83 search step by step -- no cuts, every bisection solved; for the tests)
  const ap = allRows.map((r, i) => items.map((pid) => calcSlotAirPower(pool[pid], r.n, false) - (i >= nCv && r.cur != null ? calcSlotAirPower(pool[r.cur], r.n, false) : 0)));
  const curMovAP = rows.reduce((a, r) => a + (r.cur != null ? calcSlotAirPower(pool[r.cur], r.n, false) : 0), 0);
  const fixedAP = (opts.fleetAP != null ? opts.fleetAP : candAirPower(cand, pool)) - curMovAP;
  const atkShips = new Set(cand.slots.map((sl, si) => (isCarrier(sl.ship) && sl.equipIds.some((p) => p != null && cvStrikes(pool[p])) ? si : -1)).filter((si) => si >= 0));
  const seen = new Set([allRows.map((r, i) => (i < nCv ? r.cur : null)).join(',')]);
  const out = [];
  for (const L of Ls) {
    const atk = allRows.map((r, i) => items.map((pid) => (i >= nCv ? (EA.isFleetAirFighter(pool[pid]) && canEquipInSlot(r.ship, pool[pid], r.k) ? -r.cost : NaN)
      : canEquipInSlot(r.ship, pool[pid], r.k) && pool[pid].type2 !== ETYPE.SEAPLANE_FIGHTER
      ? (L === 'slots' ? cvAttackValue(r.ship, r.k, pool[pid], 0) + (cvStrikes(pool[pid]) ? CV_AIR.slotBonus : 0) : cvAttackValue(r.ship, r.k, pool[pid], L)) : NaN)));
    // forced: rows that must take a striking attack plane (a carrier that had one keeps one, below)
    const solve = (lam, forced) => {
      if (opts.stats) opts.stats.solves = (opts.stats.solves || 0) + 1;
      const asg = EA.hungarianMin(allRows.length, m, (i, j) => {
        if (forced.has(i) && (j >= items.length || !cvStrikes(pool[items[j]]))) return 1e12;
        if (j >= items.length) return 0; // empty
        const a = atk[i][j];
        if (!Number.isFinite(a)) return 1e12;
        return -(a + (lam + 1e-6) * ap[i][j]);
      });
      let A = 0, P = 0, bad = false;
      const out = asg.map((j, i) => {
        if (j < 0 || j >= items.length) { if (forced.has(i)) bad = true; return null; }
        if (forced.has(i) && !cvStrikes(pool[items[j]])) bad = true;
        A += atk[i][j];
        P += ap[i][j];
        return items[j];
      });
      return bad ? null : { assign: out, atk: A, ap: P };
    };
    // the most air power with the forced rows (air power alone; null: the forced rows cannot all take a striking plane)
    const maxAp = (forced) => {
      if (opts.stats) opts.stats.solves = (opts.stats.solves || 0) + 1;
      const asg = EA.hungarianMin(allRows.length, m, (i, j) => {
        if (forced.has(i) && (j >= items.length || !cvStrikes(pool[items[j]]))) return 1e12;
        if (j >= items.length) return 0;
        return Number.isFinite(atk[i][j]) ? -ap[i][j] : 1e12;
      });
      let P = 0;
      for (let i = 0; i < asg.length; i++) {
        const j = asg[i];
        if (j < 0 || j >= items.length || (forced.has(i) && !cvStrikes(pool[items[j]]))) { if (forced.has(i)) return null; continue; }
        P += ap[i][j];
      }
      return P;
    };
    // the most attack value reaching need (null: unreachable) and ub, an upper bound of the attack value of every assignment
    // with these forced rows (and more) that reaches need: the Lagrangian dual value attack + lambda x (air power - need) of a
    // maximiser (weak duality -- exact, whatever the duality gap).
    // The search is the pre-83 one -- the first power of 4 whose maximiser reaches need, then CV_AIR.iters bisections, the plan of
    // the last multiplier that reached need -- but its steps are no longer solved one by one (fitBisect, ~33 assignments): the
    // maximiser's air power only grows with the multiplier, so one critical multiplier lc separates the two outcomes. lc is the
    // kink of the upper envelope of attack + lambda x air power between a plan under need (A) and one reaching it (B): solve at the
    // crossing of the two lines, replace A or B by a better plan found there, repeat (a few assignments). Every step's outcome is
    // then lambda > lc (solved for real only within 2e-9 of lc), and the last multiplier is solved once: the same plan as before.
    const dualOf = (r, lam, need) => r.atk + (lam + 1e-6) * (r.ap - need);
    const fitBisect = (need, forced, hi, lo0) => {
      let ub = Math.min(dualOf(hi, CV_AIR.lamMax, need), lo0 ? dualOf(lo0, 0, need) : Infinity);
      const note = (r, lam) => { if (r) ub = Math.min(ub, dualOf(r, lam, need)); return r; };
      let lo = 0, up = 1;
      for (;;) { const r = note(solve(up, forced), up); if ((r && r.ap >= need) || up >= CV_AIR.lamMax) break; up *= 4; }
      let best = note(solve(up, forced), up) || hi;
      for (let it = 0; it < CV_AIR.iters; it++) {
        const mid = (lo + up) / 2;
        const r = note(solve(mid, forced), mid);
        if (r && r.ap >= need) { up = mid; best = r; } else lo = mid;
      }
      return { res: best, ub };
    };
    const fit = (need, forced) => {
      const hi = solve(CV_AIR.lamMax, forced);
      if (!hi || hi.ap < need) return null;
      const lo0 = solve(0, forced);
      if (lo0 && lo0.ap >= need) return { res: lo0, ub: Math.min(dualOf(hi, CV_AIR.lamMax, need), dualOf(lo0, 0, need)) };
      if (!pruneOn || !lo0) return fitBisect(need, forced, hi, lo0);
      let A = lo0, B = hi, lc = null, ub = Infinity;
      for (let it = 0; it < 64 && lc == null; it++) {
        const x = (A.atk - B.atk) / (B.ap - A.ap); // (in lambda + 1e-6 units) both lines meet here
        if (!(x >= 1e-6)) break;
        const C = solve(x - 1e-6, forced);
        if (!C) break;
        if (!(C.atk + x * C.ap > A.atk + x * A.ap + 1e-9)) { lc = x; ub = C.atk + x * (C.ap - need); } else if (C.ap >= need) B = C; else A = C;
      }
      if (lc == null) return fitBisect(need, forced, hi, lo0);
      const reaches = (lam) => {
        const d = lam + 1e-6 - lc;
        if (Math.abs(d) <= 2e-9 * Math.max(1, lc)) { const r = solve(lam, forced); return !!(r && r.ap >= need); }
        return d > 0;
      };
      let lo = 0, up = 1;
      while (!reaches(up) && up < CV_AIR.lamMax) up *= 4;
      for (let it = 0; it < CV_AIR.iters; it++) {
        const mid = (lo + up) / 2;
        if (reaches(mid)) up = mid; else lo = mid;
      }
      return { res: solve(up, forced) || hi, ub: Math.min(ub, dualOf(hi, CV_AIR.lamMax, need), dualOf(lo0, 0, need)) };
    };
    const strikeless = (assign) => [...atkShips].filter((si) => !cand.slots[si].equipIds.some((p, k) => {
      const i = rows.findIndex((r) => r.si === si && r.k === k);
      const q = i >= 0 ? assign[i] : p;
      return q != null && cvStrikes(pool[q]);
    }));
    // per carrier that must keep a striking plane: its movable rows, whether a slot outside them already holds one (fixed), whether
    // every row takes every item (open), its smallest row and the most air power a plan loses when the striking plane z of another
    // row j trades places with the non-striking item y of the smallest row m: ap(z, j) + ap(y, m) - ap(z, m) - ap(y, j) (delta >= 0;
    // an empty m counts as y only when there are fewer items than rows -- otherwise a free item fills it first)
    const cvInfo = [...atkShips].map((si) => {
      const rowIdx = rows.map((r, i) => (r.si === si ? i : -1)).filter((i) => i >= 0);
      const fixed = cand.slots[si].equipIds.some((p, k) => p != null && cvStrikes(pool[p]) && !rows.some((r) => r.si === si && r.k === k));
      const open = rowIdx.every((i) => items.every((_, j) => Number.isFinite(atk[i][j])));
      const minIdx = rowIdx.slice().sort((x, y) => rows[x].n - rows[y].n || rows[y].k - rows[x].k)[0];
      let delta = 0;
      if (!fixed && open) {
        const strikers = items.map((pid, j) => j).filter((j) => cvStrikes(pool[items[j]]));
        const others = items.map((pid, j) => j).filter((j) => !cvStrikes(pool[items[j]]));
        for (const jr of rowIdx) {
          if (jr === minIdx) continue;
          for (const z of strikers) {
            const dz = ap[jr][z] - ap[minIdx][z];
            if (items.length < rows.length && dz > delta) delta = dz;
            for (const y of others) { const v = dz + ap[minIdx][y] - ap[jr][y]; if (v > delta) delta = v; }
          }
        }
      }
      return { si, rowIdx, fixed, open, minIdx, delta };
    });
    for (const t of targets) {
      const need = t.T - fixedAP;
      // Wave 81 (geminireview2 §71): a carrier left without an attack plane gets a movable slot forced to one and the target
      // re-solved (was: the variant dropped -- with L 6, 鳳翔改 [10, 10, 6] took every fighter and L 6 vanished). Wave 82 (§75): every
      // slot of that carrier is tried, largest first (a forced big slot can leave the line out of reach while a small one keeps it:
      // cv2 [36, 4] must carry the fighter in the 36 slot, its attack plane in the 4 slot), carrier by carrier; the most attack
      // value among the repairs that leave no carrier without an attack plane is kept. Memoised per forced set.
      // Wave 83 (§76): the search kept exactly, without its exponential cases (6 carriers, a line every all-fighter plan reaches but
      // no plan with an attack plane per carrier: 4^6 leaves, 3.4 s per target). One incumbent over the whole tree (first found wins
      // ties, as before) and two exact cuts:
      //  - air power: a node whose plans cannot reach need with a striking plane on every carrier is dropped -- the most air power
      //    with each uncovered carrier's smallest slot forced (apBound), plus the most a swap of a carrier's forced slot with its
      //    smallest one could cost (cvInfo.delta: floors and attack planes with AA make the smallest slot not always the best);
      //    only for carriers whose slots take every item;
      //  - attack value: a node whose dual bound (fit's ub) does not exceed the incumbent has no better plan below it.
      // opts.repairPrune false = no cuts and fitBisect (the same search, for the tests).
      const apBound = (forced) => {
        const un = cvInfo.filter((x) => !x.fixed && !x.rowIdx.some((i) => forced.has(i)));
        if (!un.length || un.some((x) => !x.open)) return Infinity;
        const f2 = new Set(forced);
        let slack = 0;
        for (const x of un) { f2.add(x.minIdx); slack += x.delta; }
        const p = maxAp(f2);
        return p == null ? -Infinity : p + slack;
      };
      const visited = new Set();
      let best = null;
      const visit = (forced, depth) => {
        const key = [...forced].sort((x, y) => x - y).join(',');
        if (visited.has(key)) return;
        visited.add(key);
        if (opts.stats) opts.stats.nodes = (opts.stats.nodes || 0) + 1;
        if (pruneOn && apBound(forced) < need - 1e-9) return;
        const f = fit(need, forced);
        if (!f) return;
        const lack = strikeless(f.res.assign);
        if (!lack.length) { if (!best || f.res.atk > best.atk + 1e-9) best = f.res; return; }
        if (depth >= atkShips.size) return;
        if (pruneOn && best && f.ub <= best.atk + 5e-10) return;
        const si = lack[0];
        const cands = rows.map((r, i) => ({ r, i })).filter((x) => x.r.si === si && !forced.has(x.i)).sort((x, y) => y.r.n - x.r.n || x.r.k - y.r.k);
        for (const x of cands) visit(new Set([...forced, x.i]), depth + 1);
      };
      visit(new Set(), 0);
      if (!best || strikeless(best.assign).length) continue;
      const key = best.assign.join(',');
      if (seen.has(key)) continue;
      seen.add(key);
      const c = cloneCandidate(cand);
      rows.forEach((r, i) => { c.slots[r.si].equipIds[r.k] = best.assign[i]; });
      if (xrows.length) {
        // (§92 B: an extra row that took a fighter -- its ship's arranged slots first; a row left empty keeps its item)
        const arranged = new Set();
        xrows.forEach((r, x) => {
          const pid = best.assign[nCv + x];
          if (pid == null) return;
          if (!arranged.has(r.si)) { arranged.add(r.si); if (r.arranged) c.slots[r.si].equipIds = r.arranged.slice(); }
          c.slots[r.si].equipIds[r.k] = pid;
        });
        const changes = [];
        c.slots.forEach((sl, si) => sl.equipIds.forEach((pid, k) => { if (cand.slots[si].equipIds[k] !== pid) changes.push([si, k, pid]); }));
        const nx = xrows.filter((r, x) => best.assign[nCv + x] != null).length;
        out.push({ cand: c, changes, desc: `${nx ? '舰队制空重排' : '舰载机整队重排'}(${t.tag}制空≥${Math.round(t.T)}${L === 'slots' ? '/少占格' : L ? `/小格损${L}` : ''})`, T: t.T, L, ap: Math.round(fixedAP + best.ap), extraRows: nx });
        continue;
      }
      const changes = rows.map((r, i) => [r.si, r.k, best.assign[i]]).filter(([si, k, pid]) => cand.slots[si].equipIds[k] !== pid);
      out.push({ cand: c, changes, desc: `舰载机整队重排(${t.tag}制空≥${Math.round(t.T)}${L === 'slots' ? '/少占格' : L ? `/小格损${L}` : ''})`, T: t.T, L, ap: Math.round(fixedAP + best.ap) });
    }
  }
  return out;
}
// the candidate's fleet air power (sum of calcSlotAirPower over every main slot with planes, as carrierAirVariants counts it)
function candAirPower(cand, pool) {
  let ap = 0;
  for (const sl of cand.slots) sl.equipIds.forEach((pid, k) => { if (pid != null) ap += calcSlotAirPower(pool[pid], ((sl.ship.slotPlanes || [])[k]) || 0, false); });
  return ap;
}
// targets of carrierAirVariants: the current air power and, with enemy air on the route (peak E, optimizer.routeMaxEnemyAirPower),
// its parity line (2E/3 + 1) and AS line (1.5E), each also +10% (planes are shot down on the way), within 0.5~1.6x the current
function carrierAirTargets(curAP, maxE) {
  const out = [{ T: curAP, tag: '' }];
  if (maxE > 0) {
    const par = Math.floor((2 * maxE) / 3) + 1;
    const as = Math.ceil(1.5 * maxE);
    for (const [T, tag] of [[par, '均势线'], [Math.ceil(par * 1.1), '均势线+10%'], [as, '空优线'], [Math.ceil(as * 1.1), '空优线+10%']]) {
      if (T >= curAP * 0.5 && T <= curAP * 1.6 && !out.some((x) => x.T === T)) out.push({ T, tag });
    }
  }
  return out;
}
// Wave 80 (geminireview2 §64): day fighters of every carrier re-assigned with the free ones by slot air power (a 紫電改二 freed by
// 舰战-1 replaces another carrier's 零戦52 instead of idling in the warehouse); only a strict air power gain changes anything
function carrierFighterUpgrade(cand, pool) {
  const reserved = EA.lbasReservedIds(cand);
  const g = [];
  cand.slots.forEach((sl, si) => {
    if (!isCarrier(sl.ship)) return;
    sl.equipIds.forEach((pid, k) => {
      const n = ((sl.ship.slotPlanes || [])[k]) || 0;
      if (pid != null && n > 0 && !reserved.has(pid) && isDayFighterEq(pool[pid])) g.push({ si, k, pid, ship: sl.ship, n });
    });
  });
  if (!g.length) return 0;
  const used = getUsedPoolIds(cand);
  const free = [];
  for (let pid = 0; pid < pool.length; pid++) if (!used.has(pid) && !reserved.has(pid) && isDayFighterEq(pool[pid])) free.push(pid);
  const slots = g.map((x) => ({ cur: x.pid, allowed: (pid) => canEquipInSlot(x.ship, pool[pid], x.k), score: (pid) => calcSlotAirPower(pool[pid], x.n, false) }));
  const r = EA.optimalAssignment(slots, [...g.map((x) => x.pid), ...free]);
  if (!r.changed) return 0;
  let changed = 0;
  g.forEach((x, i) => { if (r.assign[i] !== x.pid) { changed++; cand.slots[x.si].equipIds[x.k] = r.assign[i]; } });
  return changed;
}
// opts: { subs (map has enemy submarines), exJoint, rulesGate(cand), runRc, maxCombos, maxDeviate, daFit / highLuck (Wave 117) }
// -> [{ cand, desc }] (signatures distinct from the parent and from each other)
function fleetAssignVariants(parent, pool, opts = {}) {
  const exJoint = !!opts.exJoint;
  const subs = !!opts.subs;
  const pureASW = !!opts.pureASW; // (Wave 78, geminireview2 §55)
  const daFit = opts.daFit !== false; // (Wave 117: applyDDMode daFit, constraints.ddModeDAFit)
  const keepDA = opts.keepDA !== false; // (§101-1: applyDDMode keepDA, constraints.ddFillKeepDA)
  const maxDeviate = opts.maxDeviate != null ? opts.maxDeviate : FLEET_ASSIGN.maxDeviate;
  const maxCombos = opts.maxCombos != null ? opts.maxCombos : FLEET_ASSIGN.maxCombos;
  const oaswOf = (c, si) => {
    const sl = c.slots[si];
    return canOASW(cloneShipForSortie({ ...sl.ship, equips: sl.equipIds.map((p) => (p != null ? pool[p] : null)), exEquip: candExItem(sl, pool, exJoint) }, false));
  };
  const plans = parent.slots.map((sl, si) => {
    const s = sl.ship;
    const list = [];
    if (s.stype === STYPE.DD || s.stype === STYPE.DE) {
      // Wave 78 (geminireview2 §55): not on a pure anti-sub map -- guns do nothing against submarines there, and the anti-sub
      // repair below put the ASW kit back, so the variant was only a reshuffle of ASW items named after a gun loadout
      if (subs && !pureASW) {
        list.push({ desc: `${s.name}双炮电探`, gun: true, apply: (c) => applyDDMode(c, si, pool, 'DA', exJoint, null, true, daFit, keepDA) });
        list.push({ desc: `${s.name}双炮单声呐`, gun: true, needOasw: true, apply: (c) => applyDDMode(c, si, pool, 'DA_SONAR', exJoint, null, true, true, keepDA) });
        list.push({ desc: `${s.name}声呐爆雷炮`, gun: true, apply: (c) => applyDDMode(c, si, pool, 'ASW_HYBRID', exJoint, null, true, true, keepDA) });
      }
      // Wave 117 (geminireview3 §98-1, opts.highLuck: constraints.ddLuckFleetAssign, surface maps): a destroyer of luck >= 40 also
      // with two guns + radar and with her torpedo cut-in -- two of them in one combination give the mixed plans (one TCI, one DA)
      if (opts.highLuck && !pureASW && isHighLuckDD(s)) {
        if (!(subs && !pureASW)) list.push({ desc: `${s.name}双炮电探`, gun: true, apply: (c) => applyDDMode(c, si, pool, 'DA', exJoint, null, true, daFit, keepDA) });
        list.push({ desc: `${s.name}鱼雷CI`, apply: (c) => applyDDMode(c, si, pool, 'TCI', exJoint, null, true, true, keepDA) });
      }
    } else if (isCarrier(s)) {
      list.push({ desc: `${s.name}舰战-1`, apply: (c) => shiftCarrierFighters(c, si, pool, -1, subs, opts.nightCv !== false) });
      // (Wave 79, geminireview2 §61: not on a pure anti-sub map -- no enemy aircraft there; 舰战-1 stays: it trades a fighter for
      // an attack plane, which can strike submarines)
      if (!pureASW) list.push({ desc: `${s.name}舰战+1`, apply: (c) => shiftCarrierFighters(c, si, pool, +1, subs, opts.nightCv !== false) });
    }
    return list.map((p) => ({ ...p, si }));
  });
  // combinations: every ship 'keep' first, then one ship off 'keep', then two (by the plans' rank within their ships, then ship
  // order: every pair of ships gets its first plans before any ship pair its later ones), at most maxCombos distinct results
  const combos = [[]];
  const dev = [];
  plans.forEach((list) => list.forEach((p, r) => dev.push({ ...p, r })));
  for (const p of dev) combos.push([p]);
  if (maxDeviate >= 2) {
    const pairs = [];
    for (let a = 0; a < dev.length; a++) for (let b = a + 1; b < dev.length; b++) if (dev[a].si !== dev[b].si) pairs.push([dev[a], dev[b]]);
    pairs.sort((x, y) => (x[0].r + x[1].r) - (y[0].r + y[1].r) || Math.max(x[0].r, x[1].r) - Math.max(y[0].r, y[1].r));
    combos.push(...pairs);
  }
  const seen = new Set([candidateSignature(parent, pool, opts.runRc)]);
  const out = [];
  // Wave 80 (geminireview2 §63-§66): the whole-fleet carrier plane re-solves of the parent (opts.cvAir(cand) -> carrierAirVariants)
  if (opts.cvAir) {
    for (const v of opts.cvAir(parent)) {
      const c = v.cand;
      if (!legalizeCandidateSlots(c, pool)) continue;
      if (opts.rulesGate && !opts.rulesGate(c)) continue;
      const sig = candidateSignature(c, pool, opts.runRc);
      if (seen.has(sig)) continue;
      seen.add(sig);
      c.label = `${parent.label} | 整队分配(${v.desc})`;
      c.moves.push(`整队分配(${v.desc})`);
      out.push({ cand: c, desc: v.desc });
    }
  }
  const nAir = out.length;
  for (const combo of combos) {
    if (out.length - nAir >= maxCombos) break;
    const c = cloneCandidate(parent);
    if (!combo.every((p) => p.apply(c))) continue;
    const nFtr = opts.fighterUpgrade ? carrierFighterUpgrade(c, pool) : 0; // (Wave 80 §64)
    const nGun = fleetGunAssignment(c, pool, exJoint);
    if (subs) oaswRepairCandidate(c, pool, exJoint);
    if (!legalizeCandidateSlots(c, pool)) continue;
    if (combo.some((p) => p.needOasw && !oaswOf(c, p.si))) continue;
    if (opts.rulesGate && !opts.rulesGate(c)) continue;
    const sig = candidateSignature(c, pool, opts.runRc);
    if (seen.has(sig)) continue;
    seen.add(sig);
    // (§55) a gun mode the anti-sub repair took every gun from again is named by what the ship holds now
    const gunless = (si) => !c.slots[si].equipIds.some((pid) => pid != null && pool[pid] && pool[pid].type2 === ETYPE.SMALL_GUN);
    const descOf = (p) => (p.gun && gunless(p.si) ? `${c.slots[p.si].ship.name}对潜装备重排` : p.desc);
    const desc = [...combo.map(descOf), ...(nFtr ? ['舰战整队升级'] : []), ...(nGun ? ['主炮整队重分配'] : [])].join(',') || '整队重分配';
    c.label = `${parent.label} | 整队分配(${desc})`;
    c.moves.push(`整队分配(${desc})`); // (shown with the plan's fine-tuning steps)
    out.push({ cand: c, desc });
  }
  return out;
}

function concatTyped(a, b) {
  const out = new Float64Array(a.length + b.length);
  for (let i = 0; i < a.length; i++) out[i] = a[i];
  for (let i = 0; i < b.length; i++) out[a.length + i] = b[i];
  return out;
}

function summarizeCompLabel(ships) {
  const counts = {};
  for (const s of ships) {
    const zh = STYPE_ZH[s.stype] || '舰';
    counts[zh] = (counts[zh] || 0) + 1;
  }
  return Object.entries(counts).map(([k, v]) => `${v}${k}`).join('+');
}

function canonicalCompKey(ships) {
  return ships.map((s) => s.stype).sort((a, b) => a - b).join(',');
}

// Wave 39 (geminireview §28 RC3): docking time of a full-HP ship after chuuha (hp = 50 %) / taiha (hp = 25 %) damage
// (sortie.calcRepairSeconds) and its repair cost under the time rule (t > T minutes: one bucket B, else t x r)
// (Wave 96: under the natural-repair curve t >= T: one bucket, else the bucket fraction CM.naturalBucketFraction(t) x B)
function repairProfile(s, tr) {
  const maxHp = s.maxHp || 15;
  const mins = (hp) => calcRepairSeconds({ ...s, maxHp, hp }) / 60;
  const tC = mins(Math.floor(maxHp * 0.5));
  const tT = mins(Math.floor(maxHp * 0.25));
  const T = tr.thresholdMinutes;
  const free = (t) => (tr.curve ? t < T : t <= T);
  const cost = (t) => (!free(t) ? tr.bucketCost : tr.curve ? CM.naturalBucketFraction(t, tr) * tr.bucketCost : t * tr.perMinute);
  return { tC, tT, proxy: cost(tC) + cost(tT), chuuhaFree: free(tC), taihaFree: free(tT) };
}
// picker(ships, cur, excludeKeys, n = 2): up to n ships of `ships` (bucket order), not excluded, strictly cheaper to repair
// than `cur` (chuuha + taiha cost): the best-scored taiha-free one (never a bucket), then the best-scored chuuha-free one
function makeCheapRepairPicker(tr) {
  const cache = new Map();
  const prof = (s) => {
    const k = s.rosterId != null ? s.rosterId : shipIdentityKey(s);
    if (!cache.has(k)) cache.set(k, repairProfile(s, tr));
    return cache.get(k);
  };
  return (ships, cur, excludeKeys, n = 2) => {
    const pc = prof(cur).proxy;
    const cands = ships.filter((s) => !excludeKeys.has(shipIdentityKey(s)) && prof(s).proxy < pc - 1e-9);
    const out = [];
    const a = cands.find((s) => prof(s).taihaFree);
    if (a) out.push(a);
    const b = cands.find((s) => prof(s).chuuhaFree && !out.includes(s));
    if (b && out.length < n) out.push(b);
    return out.slice(0, n);
  };
}

function fleetStaticPower(ships, isPureASWMap, aswCtx = null, scoreOpts = null) {
  return ships.reduce((sum, s) => sum + shipScore(s, isPureASWMap, aswCtx, scoreOpts), 0);
}

function calcDiversityFloor(bestScore, objective, rateMargin = 15, costMargin = 1500) {
  if (bestScore == null || !Number.isFinite(bestScore)) return -Infinity;
  if (objective === 'costPerS') {
    return bestScore >= 0 ? Math.max(0, bestScore - costMargin) : bestScore - rateMargin * 1000;
  }
  if (OBJ.isCostCountObjective(objective) || OBJ.isTpCostObjective(objective)) { // (Wave 61b: + the transport clear cost)
    // Wave 31: the cost per target unit has no fixed scale (a kill can cost 50, a node S 2000): relative margin
    // (costMargin 2500 -> up to 2x the best cost per unit, 1500 -> 1.6x); infeasible: rateMargin / 100 per sortie
    // (20 -> 0.2 target units per sortie, the nodeS / kills scalar margin) on the -1e6 + rate x 1000 scale
    // (feasible scalars lie in [OBJ.COST_COUNT_SCORE_FLOOR, 1e5), infeasible ones below -9e5)
    const fl = OBJ.COST_COUNT_SCORE_FLOOR;
    return bestScore >= fl ? Math.max(fl, bestScore - (1e5 - bestScore) * (costMargin / 2500)) : bestScore - rateMargin * 10;
  }
  return bestScore - rateMargin;
}

function selectDiverseByKey(sortedItems, keyFn, maxTotal, minPerGroup, minScoreFloor = -Infinity) {
  const selected = [];
  const chosenIdx = new Set();
  const groupCount = new Map();

  // Pass 1: guarantee minPerGroup per distinct route group ONLY for candidates above minScoreFloor
  for (let i = 0; i < sortedItems.length && selected.length < maxTotal; i++) {
    const item = sortedItems[i];
    if (minScoreFloor > -Infinity && item.score != null && item.score < minScoreFloor) continue;
    const k = keyFn(item);
    const c = groupCount.get(k) || 0;
    if (c < minPerGroup) {
      selected.push(item);
      chosenIdx.add(i);
      groupCount.set(k, c + 1);
    }
  }
  // Pass 2: fill remaining slots strictly by rank
  for (let i = 0; i < sortedItems.length && selected.length < maxTotal; i++) {
    if (chosenIdx.has(i)) continue;
    selected.push(sortedItems[i]);
    chosenIdx.add(i);
  }
  return selected;
}

// Two-level diversity selection: guarantees minPrimary per primaryKey (e.g. domPath),
// then minSecondary per secondaryKey (e.g. ship-type skeleton, capped by maxSecondaryPass so top skeletons keep runner-up policy slots), then fills by rank (Audit #5 P1-6).
// geminireview2 §47: the extra elites for skeletons a simKeyed elite (template baseline / current fleet) holds alone -- for each
// such elite, the best non-simKeyed candidate of the same skeleton key in r2b (sorted by score) when it is no elite yet and
// scores above that elite and the floor. Returns the items to append (the elites themselves are left untouched).
function skeletonRescueElites(elites, r2b, isSimKeyed, floor = -Infinity) {
  const out = [];
  for (const e of elites) {
    if (!isSimKeyed(e)) continue;
    if (elites.some((x) => x !== e && !isSimKeyed(x) && x.skKey === e.skKey) || out.some((x) => x.skKey === e.skKey)) continue;
    const best = r2b.find((x) => !isSimKeyed(x) && x.skKey === e.skKey && !elites.includes(x));
    if (best && best.score > e.score && best.score >= floor) out.push(best);
  }
  return out;
}

function selectDiverseTwoLevel(sortedItems, primaryKeyFn, secondaryKeyFn, maxTotal, minPrimary = 1, minSecondary = 1, minScoreFloor = -Infinity, maxSecondaryPass = maxTotal) {
  const selected = [];
  const chosenIdx = new Set();
  const primaryCount = new Map();
  const secondaryCount = new Map();

  const pick = (i) => {
    const item = sortedItems[i];
    selected.push(item);
    chosenIdx.add(i);
    const pk = primaryKeyFn(item);
    const sk = secondaryKeyFn(item);
    primaryCount.set(pk, (primaryCount.get(pk) || 0) + 1);
    secondaryCount.set(sk, (secondaryCount.get(sk) || 0) + 1);
  };

  for (let i = 0; i < sortedItems.length && selected.length < maxTotal; i++) {
    const item = sortedItems[i];
    if (minScoreFloor > -Infinity && item.score != null && item.score < minScoreFloor) continue;
    const pk = primaryKeyFn(item);
    if ((primaryCount.get(pk) || 0) < minPrimary) pick(i);
  }
  const secCap = Math.min(maxTotal, maxSecondaryPass);
  for (let i = 0; i < sortedItems.length && selected.length < secCap; i++) {
    if (chosenIdx.has(i)) continue;
    const item = sortedItems[i];
    if (minScoreFloor > -Infinity && item.score != null && item.score < minScoreFloor) continue;
    const sk = secondaryKeyFn(item);
    if ((secondaryCount.get(sk) || 0) < minSecondary) pick(i);
  }
  for (let i = 0; i < sortedItems.length && selected.length < maxTotal; i++) {
    if (chosenIdx.has(i)) continue;
    pick(i);
  }
  return selected;
}

function getStage3ConfirmParams(maxMovesPerElite = 52) {
  return {
    screenTrials: 400,
    confirmTrials: 1200,
    zScreen: 1.10,
    zConfirm: 1.80 + 0.28 * Math.sqrt(Math.log(Math.max(2, maxMovesPerElite))),
  };
}

module.exports = {
  optimizeGlobalForMap,
  DEFAULT_MAX_RAW_SKELETONS, skeletonWaterFill, skeletonSpreadOrder, candHasDuplicatePoolIds, // Wave 66
  slotSwapBlock, // Wave 68
  resolveRunSpeed, SAFETY_REF_MS, SAFETY_MAX_MS, // Wave 71 / 72
  aaciKitProposals, applyAaciKitToCand, AACI_KIT_MIN_GAIN, settleReleased, // Wave 52 (settleReleased: Wave 84)
  describeTruncation, // Wave 36
  templateBaselineCutText,
  TRUNCATION_STAGE_ZH,
  OPTIONAL_TRUNCATION_STAGES, searchIncompleteOf, optionalCutText, // (Wave 102 / 103)
  applyNightCarrierConfig, nightCrewOffMoves, // (§103-1)
  addStatisticalTies,
  tryUpgradeFleetToSpeed, topUpRouteRadars, speedSlotOrder, speedUpgradeCand, // (§102, §103)
  analyzeMapFeatures,
  targetPathFeatures, // Wave 53
  rescueBelowCutoff, SHORTSIM_RESCUE_MAX, bossATied, bossSDominates, confirmBossSTieBreak, // Wave 54
  reachPowerExtra, SHORTSIM_REACH_POWER_MAX, restoreRadarShips, // Wave 73
  HULL_PROBE, HULL_SWAP_ALTS, transplantSwap, // Wave 74
  skeletonRescueElites, selectDiverseTwoLevel, // Wave 76 (geminireview2 §47)
  UNION, // Wave 75
  releasedItemMoves, TOP_MAX, unionAccept, // Wave 78 (geminireview2 §53 / §50 / §54)
  idleUpgradeMoves, zeroTieGuardKeys, zeroTieRegresses, // Wave 79 (geminireview2 §60 / §57)
  nightAuxMoves, NIGHT_AUX_KINDS, NIGHT_AUX_PER_SHIP, // Wave 85
  shipRedoMoves, hasShipModes, SHIP_REDO_MIN_DIFF, // Wave 86
  nightGunMoves, NIGHT_GUN_MAX, nightGunProfile, NIGHT_GUN_PROFILES, // Wave 98 / 99 / 100
  POLISH_SIDE_GROUPS, // §92: the polish side groups (shared plumbing)
  // §92 A1 / A2 exports:
  polishTouchMoves,
  touchPlanMoves, // §92-1 (A1): the Stage 3 Op 3 touch proposals (for A2: activate / move the touch)
  touchUnitRosters, touchUnitMoves, touchReleadMoves, touchRefitCand, touchGearProposals, touchSearchlightProposal, activeTouchOf, TOUCH_UNIT_START, // §92 A2
  // §92 B exports:
  polishFleetAirMoves, fleetAirVariants, iseCiKitVariants, fleetAirReequip, FLEET_AIR_POLISH,
  // §92 C exports:
  polishAntiInstallMoves, aiShipVariants, aiFleetVariant, aiSlotScore, aiEngineOn, AI_COMBO_SLOT_TAG,
  // §92 D exports:
  polishXferMoves, polishOrderMoves, crossSwapMoves, xferProposals, applyXfer, exTransferList, XFER_EFFECTS, xferEff, XFER_POLISH_MAX, orderSideMoves, orderTouchFleet, refillKindsPlus,
  // (end of the §92 exports)
  touchTakeProposal, touchBackfillPid, touchRefitTakeVariant, xferTouchOf, XFER_TOUCH_W, // §95-1 (geminireview3 §95)
  coupledXferMoves, COUPLED_XFER, crossoverMoves, PLATEAU_JOINT, CROSS_SALT, PASS_EXTEND, tieKeepsPrimary, TIE_STRICT_Z, // Wave 111b / 111c (§94 root-cause study)
  PASS_A_TIE, CUT_BAND, // Wave 114 (near-ties measured again)
  SWAP_KIT, SWAP_CLASS, // Wave 115 (swap-in hull with its own kit)
  MULTI_START, ROLE_REDO, CV_SHAPE, _test: { multiStartCount, pickStart, PRE84 }, // Block 9 B (seed sensitivity)
  FLAG_SWEEP_LEADER, // geminireview3 §96-2
  CROSS_BUCKET, KIT_EXCHANGE, SURPLUS_FILL, AI_CONCENTRATE, AI_CONC_FAMILIES, PASS_A_JUMP, // Wave 116
  secondRosterPool, secondRosterPick, // Wave 87 / 95
  seaCtxOfCand, // Wave 91 (calibration tooling: the seaplane value context of a candidate)
  carrierAirVariants, carrierAirTargets, carrierFighterUpgrade, candAirPower, _cvAttackValue: cvAttackValue, // Wave 80 (geminireview2 §63-§66)
  oaswRepairCandidate, repairProfile, makeCheapRepairPicker, // Wave 39
  refreshArLoadout, // Wave 42 (review 3)
  stripJsComments,
  stripJsCommentsSafe,
  candidateSignature,
  computeRoutingUpperBounds,
  selectDiverseByKey,
  selectDiverseTwoLevel,
  calcDiversityFloor,
  classifyPairedImprovement,
  evalPureRouting,
  confirmCostTieBreak,
  pairedLinearizedCostPerS,
  pairedLinearizedCostRatio,
  classifyRatioImprovement,
  costRaceScore,
  raceCostConfirmLog,
  RACE_COST_MIN_HITS,
  RACE_COST_ZC,
  RACE_COSTCOUNT_ZC,
  costCountLowVal,
  getStage3ConfirmParams,
  applyDDMode, // Wave 35 (tests)
  STAGE3_SEQ, // Wave 56b (tests)
  STAGE3_CONVERGE, // Wave 57 (tests)
  FLEET_ASSIGN, fleetAssignVariants, fleetGunAssignment, shiftCarrierFighters, buildCandidateFromAutoEquip, // Wave 57 B (tests)
  DD_LUCK, ELITE_BAND, // Wave 117 / 117b (tests)
  sGuardBlocks, SGUARD_MARGIN, // Wave 57b
  proposeCategoryPid, // Wave 34
  applyTouchGearProposal, // (§101-3)
  exSlotMoveList, applyExSlotMove, refillKindsFor, pickExPid, candExItem, exCtxOfCand, rebuildTemplateSlots, // Wave 35 (tests)
  equipSingleShipFromPool, // Wave 34 (tests)
  legalizeCandSlot, legalizeCandidateSlots, // Wave 51 (tests)
  candTpStatic, injectTpGear, removeTpGear, // Wave 61 (tests)
  auxKeepSlots, auxModeCandidate, candLoSShort, equipSingleShipFromPoolCore, costTieHintOf, COST_TIE_HINT_PCT, injectRoutingRadar, // Wave 65 (tests)
  routeRadarVariants, auxStage3Modes, slotIsRadarShip, RADAR_MOVES_PER_TURN, // Wave 65b (tests)
};
