'use strict';

const {
  STYPE, STYPE_ZH, ETYPE, PURE_DC_IDS, ASW_SYNERGY_DC_IDS, ASW_SYNERGY_DCP_IDS,
  LOS_WEIGHT, ANTI_INSTALL_DB_IDS,
  GUN_D2_ID, GUN_D3_ID, TURBINE_ID, ENH_BOILER_ID, NEW_BOILER_ID,
  TORP_SQD_LOOKOUT_ID, DAMCON_IDS, FORMATIONS,
} = require('../engine/constants');
const {
  cloneShipForSortie,
  calcEffectiveSpeed,
  planSpeedUpgradeForShip,
  calcFleetAirPower,
  calcFleetLoS33,
  nightPlaneKind,
  canOASW,
  calcShipRange, // Wave 65b
} = require('../engine/combat');
const { runMonteCarlo, resolveCompTableForOptions, resolveCompModel, compModelOptsFrom, NO_COMP_TABLE, calcRepairSeconds, mixedSubNodes } = require('../engine/sortie');
const { mulberry32, withRng, pairedCompare, buildVsTop1, buildVsTop1CostPerS } = require('../engine/rng');
const { MAPS, ENEMIES } = require('../data/maps');
// Phase D (D0): route context / branch choices / named-ship groups / landing-craft whitelists
const RK = require('../data/routeKit');
const { canEquipMaster, canEquipExSlotMaster, canEquipInSlot, hasSlotRestrictions, shipIdentityKey, matchesShipQuery } = require('../data/portLoader');
const { calcEquipFitScoreBonus, CL_LIGHT_TWIN_IDS, CL_OVERWEIGHT_203_IDS } = require('../data/equipBonuses');
const {
  shipScore, isAntiInstallGear, antiInstallGearScore,
  autoEquipFleet, estimateRouteAirTarget, optimizeForMap, routeLoSTarget, routeSubShares, exRouteCtx, bossInstallFlagShare, airRaidNodeForms,
  aaciRouteRelevant, // Wave 52
  aaciMultiRoute, AACI_MULTI, // Wave 59
  validateOptimizerConstraints, describePortAvailability, optimizerError, gaugeOfConstraints,
  tpLeftOfConstraints, mapHasPtNodes, fleetNeedsLoSCheck, fleetTpPotential, // Wave 61 (transport gauges)
  hasNightCarrierGear, isNightReconEq, isAircraftEq, isNoapEq, isNightPlaneEq, isCarrierReconEq,
  INTRINSIC_NIGHT_CARRIER_IDS, NIGHT_PLANE_SPECS, touchProfilesFor,
  resolvePureASWMap, makeAswPotentialCtx,
} = require('./optimizer');
const { findTouchArrangements, describeTouchPlan } = require('../engine/specialAttacks');
const { createMcPool, defaultWorkerCount } = require('../engine/mcPool');
// Wave 61: transport (TP) gauges -- TP tables / clear statistics (objective 'tp' only)
const TR = require('../engine/transport');
const FC = require('./fleetConstraints');
// Wave 27 (Phase B): resource weights / bucket threshold / --compare-sparkle (defaults leave every key and number unchanged)
const CM = require('../engine/costModel');
// Wave 28 (Phase C): objectives (metric keys of the old objectives unchanged; nodeS / kills count objectives)
const OBJ = require('./objectives');
// Wave 28 (Phase C): --ban-equip / --require-equip (no rules -> every path below is skipped)
const ER = require('./equipRules');
// Phase L (design_lbas §5): land-based air squadrons; every use is gated on a resolved LBAS run (constraints.lbas) / cand.lbas
const LP = require('./lbasPlanner');
// Wave 34: same-kind equipment reassignment (Stage 3 'reassign' move + ship-swap re-equip)
const EA = require('./equipAssign');
// Wave 40: fold same-fleet variants in the TOP
const TF = require('./topFold');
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
  };
}

// Wave 35: best free ex-slot item for an opened ex slot (EA.pickExItem; the port's own item wins ties); null = none / unopened
// otherShips (review): the other fleet ships -- copies of their own port ex items get the -EX_PORT_KEEP penalty (no churn)
function pickExPid(ship, pool, used, ctx = {}, otherShips = []) {
  if (!EA.exSlotOpened(ship)) return null;
  const cands = [];
  let portKey = null;
  const others = new Set();
  const otherPorts = otherShips.filter((o) => o && o !== ship && o.exEquip && o.exEquip.id);
  for (let pid = 0; pid < pool.length; pid++) {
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
function buildCandidateFromAutoEquip(baseShips, mapDef, pool, hqLevel, profile = {}, label = '', rules = null) {
  const equipped = autoEquipFleet(baseShips, mapDef, pool, hqLevel, { ...profile });
  const used = new Set();
  // First claim any reserved exEquips from autoEquipFleet so main slots never clash
  const exIds = equipped.map((s) => {
    if (s.exEquip && s.exEquip._uid != null && !used.has(s.exEquip._uid)) {
      used.add(s.exEquip._uid);
      return s.exEquip._uid;
    }
    return null;
  });
  const slots = equipped.map((s, idx) => {
    const slotCount = baseShips[idx].slotCount || s.equips.length;
    const equipIds = new Array(slotCount).fill(null);
    for (let k = 0; k < Math.min(slotCount, s.equips.length); k++) {
      const e = s.equips[k];
      if (e && e._uid != null && !used.has(e._uid)) {
        used.add(e._uid);
        equipIds[k] = e._uid;
      }
    }
    return {
      ship: baseShips[idx],
      equipIds,
      exEquipPoolId: exIds[idx],
      exEquipAdded: exIds[idx] != null && !!s.exEquipAdded, // Wave 35: joint ex choice differs from the port's ex item
    };
  });
  const nodeFormations = { ...airRaidNodeForms(mapDef, slots.length) }; // (Wave 49: 輪形 on air-raid nodes, >= 5 ships)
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
  if (profile.aimFastest) tryUpgradeFleetToSpeed(cand, pool, 20, !profile.keepExSlot); // (Wave 62: 最速 variant)
  else if (profile.aimFastPlus) tryUpgradeFleetToFastPlus(cand, pool, !profile.keepExSlot);
  else if (profile.aimFast) tryUpgradeFleetToSpeed(cand, pool, 10, !profile.keepExSlot);
  // Wave 28: --require-equip repair AFTER drums / radars / boilers (their injection overwrites last slots)
  if (rules && rules.require) ER.repairCandidate(cand, pool, rules.require);
  return cand;
}

// Wave 26: the fixed roster's current loadout (snapshot gear mapped onto unused pool ids with the same id / lv / alv cascade as
// reservePortExEquip; items the pool cannot supply stay empty and are counted in `missing`).
function buildCurrentLoadoutCand(ships, pool, formation, mapDef = null) {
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
  return { cand: { slots, defaultFormation: formation, nodeFormations: { ...airRaidNodeForms(mapDef, slots.length) }, label: '当前配装', moves: [] }, missing }; // (Wave 49 review 6: 輪形 at air raids, as every candidate)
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
    const arr = EA.fillEmptySlots(sl.ship, sl.equipIds, (p) => pool[p], pick, { antiSub: !!ctx.antiSub, antiInstall: !!ctx.antiInstall, exItem: sl.exEquipPoolId != null ? pool[sl.exEquipPoolId] : null });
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
        const arr = EA.fillEmptySlots(nd.ship, nd.equipIds, (p) => pool[p], pick, { antiSub: !!opts.antiSub, exItem: exOf(nd), onlySlots: new Set([dk]) }); // (only the vacated slot)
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
function tryUpgradeFleetToFastPlus(cand, pool, exJoint = false) {
  return tryUpgradeFleetToSpeed(cand, pool, 15, exJoint);
}
// Wave 35: in joint ex mode every opened ex slot may take the speed plan's turbine (the engine's planner only uses an empty
// '已开未装' slot, so it sees an opened slot as empty; the item there is released when the plan uses the slot)
const exSpeedView = (ship, exJoint) => (exJoint && EA.exSlotOpened(ship) && ship.rawExSlot !== '已开未装' ? { ...ship, rawExSlot: '已开未装' } : ship);

// Upgrade every ship below targetSpeed (10 = 高速 / 15 = 高速+ / 20 = 最速, Wave 62) via planSpeedUpgradeForShip; all-or-nothing
// (restores cand on failure). The plan's ex item (plan.exTurbPid) is a turbine or, where api_start2 allows it, a boiler.
function tryUpgradeFleetToSpeed(cand, pool, targetSpeed = 15, exJoint = false) {
  const backup = cloneCandidate(cand);
  const used = getUsedPoolIds(cand);
  // Allocate harder/slower ships first so scarce New Boilers go where required
  const order = cand.slots.map((_, idx) => idx).sort((a, b) => (cand.slots[a].ship.baseSpeed || 10) - (cand.slots[b].ship.baseSpeed || 10));
  for (const si of order) {
    const sl = cand.slots[si];
    const curEquips = sl.equipIds.map((id) => (id != null ? pool[id] : null));
    const ex = candExItem(sl, pool, exJoint);
    if (calcEffectiveSpeed(sl.ship, ex ? [...curEquips, ex] : curEquips) >= targetSpeed) continue;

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
    const replaceOrder = EA.trailingSlotOrder(sl.ship, sl.ship.slotCount); // (Wave 42 review: BBV / CAV seaplane slot last)
    if (isCarrier(sl.ship)) {
      replaceOrder.sort((a, b) => (sl.ship.slotPlanes[a] || 0) - (sl.ship.slotPlanes[b] || 0));
    }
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
function computeRoutingUpperBounds(ships, pool, mapDef, hqLevel, features) {
  let maxLoS = 999;
  if (features.checksLoS && mapDef.losCn > 0) {
    const used = new Set();
    let shipTerm = 0;
    let equipTerm = 0;
    for (const s of ships) {
      shipTerm += Math.sqrt(Math.max(0, s.baseLos || 0));
      for (let k = 0; k < (s.slotCount || 2); k++) {
        let bestPid = -1, bestContrib = 0;
        for (let pid = 0; pid < pool.length; pid++) {
          if (used.has(pid)) continue;
          const e = pool[pid];
          if ((e.los || 0) <= 0 || !canEquipMaster(s, e)) continue;
          const w = LOS_WEIGHT[e.type2] || { cl: 0.6, cm: 0 };
          const c = w.cl * ((e.los || 0) + w.cm * Math.sqrt(e.lv || 0));
          if (c > bestContrib) { bestContrib = c; bestPid = pid; }
        }
        if (bestPid >= 0) { used.add(bestPid); equipTerm += bestContrib; }
      }
    }
    maxLoS = shipTerm + mapDef.losCn * equipTerm - Math.ceil(0.4 * hqLevel) + 2 * (6 - ships.length);
  }

  let maxDrumShips = 0;
  if (features.checksDrums) {
    const drumCount = pool.filter((e) => e.type2 === ETYPE.DRUM).length;
    const capShips = ships.filter((s) => canEquipMaster(s, { id: 75, type2: ETYPE.DRUM })).length;
    maxDrumShips = Math.min(drumCount, capShips);
  }

  // Phase D (E4): ships that can carry a whitelisted landing craft present in the warehouse (upper bound, like drums)
  let maxDaihatsuShips = 0;
  if (features.checksDaihatsu) {
    const items = pool.filter((e) => features.daihatsuIds.has(e.id));
    const kinds = [];
    for (const e of items) if (!kinds.some((k) => k.id === e.id)) kinds.push(e);
    const capShips = ships.filter((s) => kinds.some((e) => canEquipMaster(s, e))).length;
    maxDaihatsuShips = Math.min(items.length, capShips);
  }

  let maxRadarShips = 0;
  if (features.checksRadars) {
    const radCount = pool.filter(isRadar).length;
    const capShips = ships.filter((s) => canEquipMaster(s, { id: 27, type2: ETYPE.SMALL_RADAR }) || canEquipMaster(s, { id: 30, type2: ETYPE.LARGE_RADAR })).length;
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

// Run N pure route() walks with optional upper-bound proxy equips
function evalPureRouting(ships, mapDef, hqLevel, bounds, trials = 120, seed = 1001, opts = {}) {
  const rng = mulberry32(seed);
  const useDrums = !!opts.useDrums;
  const useRadars = !!opts.useRadars;
  const useFastPlus = !!opts.useFastPlus;
  const useFast = !!opts.useFast;
  const useFastest = !!opts.useFastest; // Wave 62: proxy fleet at 最速 (20)
  const tw = opts.targetWeights || null; // Wave 28: node -> weight per visit (count objectives); null = original behaviour
  // Phase D: drumN / daihatsuN = proxy gear counts of the new variants (absent: drums on maxDrumShips ships as before);
  // routeChoices = resolved branch choices (absent: the map's defaults)
  const drumN = opts.drumN != null ? opts.drumN : bounds.maxDrumShips;
  const daiN = opts.useDaihatsu ? (opts.daihatsuN != null ? opts.daihatsuN : (bounds.maxDaihatsuShips || 0)) : 0;
  const daiProxyId = daiN > 0 ? [...(new Set(mapDef.daihatsuWhitelist || RK.DAIHATSU_ROUTE_IDS_BASIC))][0] : 0;
  const rc = opts.routeChoices || null;
  // Wave 53: reach objectives -> also the mean number of battles fought up to the last target node of a walk (the boss-battle
  // count of a walk that never meets the boss is 99 for every skeleton, so it cannot break ties); off = original return object
  const tbOn = tw !== null && !!opts.targetBattles;
  let tbSum = 0;
  let tbHits = 0;
  let tv = 0;

  const proxy = ships.map((s, idx) => {
    const eq = [];
    if (useDrums && idx < drumN) eq.push({ type2: ETYPE.DRUM });
    if (idx < daiN) eq.push({ id: daiProxyId, type2: ETYPE.LANDING_CRAFT });
    if (useRadars && idx < bounds.maxRadarShips) eq.push({ type2: ETYPE.SMALL_RADAR });
    return {
      masterId: s.masterId, // Phase D (E3): named-ship rules match by masterId
      stype: s.stype,
      speed: useFastest ? 20 : useFastPlus ? 15 : (useFast ? Math.max(10, s.baseSpeed || s.speed || 10) : (s.baseSpeed || s.speed || 10)),
      baseLos: s.baseLos || 0,
      equips: eq,
      planes: [],
      hp: s.maxHp || 30,
      maxHp: s.maxHp || 30,
    };
  });
  const losFn = () => bounds.maxLoS;
  let bossHits = 0;
  let totalBattlesOnBoss = 0;
  const pathCounts = {};
  const targetPathCounts = {};

  withRng(rng, () => {
    for (let t = 0; t < trials; t++) {
      let cur = 'START';
      let battles = 0;
      const path = [];
      let tLast = -1; // Wave 28: index of the last target node of this walk (count objectives only)
      let tBattles = 0; // Wave 53: battles up to (and including) the last target node
      const ctx = RK.makeRouteCtx(mapDef, path, rc); // Phase D (E1 / E2)
      for (let step = 0; step < 14; step++) {
        const nxt = mapDef.route(cur, proxy, hqLevel, losFn, ctx);
        if (!nxt) break;
        path.push(nxt);
        const node = mapDef.nodes[nxt];
        if (!node) break;
        if (['battle', 'boss', 'air_raid', 'aerial_battle', 'night_start'].includes(node.type)) battles++;
        if (tw !== null && tw[nxt]) { tv += tw[nxt]; tLast = path.length - 1; tBattles = battles; }
        if (node.type === 'boss' || node.isGoal) {
          bossHits++;
          totalBattlesOnBoss += battles;
          const pk = path.join('-');
          pathCounts[pk] = (pathCounts[pk] || 0) + 1;
          break;
        }
        if (node.isDeadEnd) break;
        cur = nxt;
      }
      if (tw !== null && tLast >= 0) {
        const tk = path.slice(0, tLast + 1).join('-');
        targetPathCounts[tk] = (targetPathCounts[tk] || 0) + 1;
        if (tbOn) { tbSum += tBattles; tbHits++; }
      }
    }
  });

  const bossReach = (bossHits / trials) * 100;
  const avgBossBattles = bossHits > 0 ? totalBattlesOnBoss / bossHits : 99;
  const dominantPath = Object.entries(pathCounts).sort((a, b) => b[1] - a[1])[0]?.[0] || 'OFF';
  if (tw !== null) {
    // count objectives: route diversity groups by the path to the deepest target node (boss reach may be 0 by design)
    const targetPath = Object.entries(targetPathCounts).sort((a, b) => b[1] - a[1])[0]?.[0] || 'OFF';
    const out = { bossReach, avgBossBattles, dominantPath: targetPath, targetReach: (tv / trials) * 100 };
    if (tbOn) out.avgTargetBattles = tbHits > 0 ? tbSum / tbHits : 99;
    return out;
  }
  return { bossReach, avgBossBattles, dominantPath };
}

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
function confirmCostTieBreak(evalBase, evalChall, primaryKey, zConfirmEff, nonInferiorityMargin = 0.01) {
  const confPrimary = pairedCompare(evalBase.trialMetrics[primaryKey], evalChall.trialMetrics[primaryKey], true);
  const lower95 = confPrimary.meanDiff - COST_TIE_NI_Z95 * confPrimary.se;
  if (lower95 < -nonInferiorityMargin) return false;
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
function classifyRatioImprovement(evalBase, evalChall, rs, zThreshold) {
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
  if (rs) return classifyRatioImprovement(evalBase, evalChall, rs, zThreshold);

  const key = OBJ.metricKeyOf(objective);
  // Wave 28: the McNemar sign test is only valid for 0/1 metrics; count objectives (nodeS / kills) use the paired z only
  const mcOk = OBJ.allowMcNemar(objective);
  const cmp = pairedCompare(evalBase.trialMetrics[key], evalChall.trialMetrics[key], true);
  if (cmp.z >= zThreshold || (mcOk && cmp.meanDiff > 0 && cmp.mcnemarZ >= zThreshold)) return 'primary';
  // Tie-breaker when Boss S is tied at 0% (e.g. mixed ASW / hard maps): climb via Boss A!
  if (key === 'bossS' && evalBase.rates.bossS === 0 && evalChall.rates.bossS === 0) {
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

// Wave 54: boss A of two different fleets "tied" for the S-dominance order / Stage 4 challenger: paired z > -1 and point
// difference >= -1pp (a one-sided 95% non-inferiority bound needs a far larger sample between different fleets: se ~1.4pp
// at 1800 trials). Each plan is compared directly with every plan it passes, so no drift accumulates.
function bossATied(evalBase, evalChall) {
  const a = pairedCompare(evalBase.trialMetrics.bossA, evalChall.trialMetrics.bossA, true);
  return a.z > -1.0 && a.meanDiff >= -0.01;
}
function bossSDominates(evalBase, evalChall) {
  if (!bossATied(evalBase, evalChall)) return false;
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
const seaAirCache = new Map();
function seaCtxOfCand(cand, mapDef, hqLevel, pool, gaugePhase = 'all', gaugeLeft = null) {
  const ships = cand.slots.map((sl) => sl.ship);
  const m = EA.mapSeaCtx(mapDef, ENEMIES);
  const sh = m.subs && ships.some((x) => EA.SPB_ASW_STYPES.has(x.stype)) ? routeSubShares(ships, mapDef, hqLevel, cand.routeChoices, gaugePhase, gaugeLeft) : { mixed: 0, pure: 0 };
  // (review 5: enemy air from the fleet's route, as autoEquipFleet's airTarget > 0 -- estimateRouteAirTarget with the run's gauge
  //  phase / kills left, like the Stage 1 profiles -- instead of anywhere on the map; cached per roster + phase + kills left)
  const ak = `${mapDef.id}|${hqLevel}|${gaugePhase}|${gaugeLeft != null ? gaugeLeft : ''}|${cand.routeChoices ? JSON.stringify(cand.routeChoices) : ''}|${ships.map((x) => `${x.stype}:${x.speed}:${x.masterId || 0}`).join(',')}`;
  let air = seaAirCache.get(ak);
  if (air === undefined) {
    air = m.air && estimateRouteAirTarget(ships, mapDef, hqLevel, false, gaugePhase, false, cand.routeChoices, null, gaugeLeft) > 0;
    if (seaAirCache.size > 20000) seaAirCache.clear();
    seaAirCache.set(ak, air);
  }
  const c = EA.fleetSeaCtx({ ...m, air }, ships, sh);
  // (recon contact cover by the other ships, snapshot of this candidate)
  const eqOf = cand.slots.map((sl) => ({ ship: sl.ship, equips: sl.equipIds.map((pid) => (pid != null && pool ? pool[pid] : null)) }));
  c.contactCoverOf = EA.contactCoverFn(() => eqOf);
  return c;
}

// Wave 45 (geminireview §31): ex-slot context of a candidate = the run's (features.exCtx) + whether its fleet's route meets enemy
// aircraft / submarines (optimizer.exRouteCtx, cached by roster in routeSubShares), as autoEquipFleet's exCtx
function exCtxOfCand(cand, features, mapDef, hqLevel, gaugePhase = 'all', gaugeLeft = null) {
  return { ...(features.exCtx || {}), ...exRouteCtx(cand.slots.map((sl) => sl.ship), mapDef, hqLevel, cand.routeChoices, gaugePhase, gaugeLeft) };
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
function equipSingleShipFromPool(cand, slotIdx, pool, mapDef, hqLevel, features, gaugePhase = 'pre', rules = null, gaugeLeft = null) {
  equipSingleShipFromPoolCore(cand, slotIdx, pool, mapDef, hqLevel, features, gaugePhase, gaugeLeft);
  // (Wave 42: role-compatible classes, EA.stage3MergeClass -- e.g. one seaplane class for recon / bomber / fighter)
  const kinds = new Set(cand.slots[slotIdx].equipIds.map((pid) => (pid != null ? EA.stage3MergeClass(pool[pid]) : null)).filter(Boolean));
  if (kinds.size) EA.reassignCandidateByKind(cand, pool, getUsedPoolIds(cand), { kinds, ctx: seaCtxOfCand(cand, mapDef, hqLevel, pool, gaugePhase, gaugeLeft) });
  // Wave 39 (geminireview §28 RC2): the swapped-in ship (e.g. 松輪 for a DD) may reach OASW only with an item another ship holds
  if (features.isPureASWMap || features.bossHasSubs) oaswRepairCandidate(cand, pool, !!features.exJoint);
  if (rules && rules.require) ER.repairCandidate(cand, pool, rules.require);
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
  const tgt = (mapDef.losTarget === 'route' || features.losGoalNodes) ? routeLoSTarget(curFleet, mapDef, hqLevel, cand.routeChoices, features.losGoalNodes || null) : mapDef.losReq;
  return tgt > 0 && calcFleetLoS33(curFleet.map((x) => cloneShipForSortie(x, false)), hqLevel, mapDef.losCn) < tgt + 1.2;
}

// Re-equip a single newly swapped-in ship using unused pool items cleanly (preserving fixed slotCount length & reserving port exEquip)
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
    if (!fillIt || !sl.equipIds.some((p) => p == null)) return;
    const out = EA.fillEmptySlots(s, sl.equipIds, (p) => pool[p], (pred, sc) => { const p = takeBest(pred, sc); return p >= 0 ? p : null; },
      { antiSub: !!(features.isPureASWMap || features.bossHasSubs), antiInstall: !!features.bossHasInstallation, exItem: sl.exEquipPoolId != null ? pool[sl.exEquipPoolId] : null });
    out.forEach((p, k) => { sl.equipIds[k] = p; });
  };

  if (isCarrier(s)) {
    const curShips = materializeCandidate(cand, pool);
    const curAP = calcFleetAirPower(curShips.map((x) => cloneShipForSortie(x, false)));
    // Phase L (addendum A8): LBAS-reduced enemy fighter power (features.lbasFpScale only in LBAS runs)
    const targetAP = features.lbasFpScale
      ? estimateRouteAirTarget(curShips, mapDef, hqLevel, false, gaugePhase, false, undefined, features.lbasFpScale, gaugeLeft)
      : (gaugeLeft != null ? estimateRouteAirTarget(curShips, mapDef, hqLevel, false, gaugePhase, false, undefined, null, gaugeLeft) : estimateRouteAirTarget(curShips, mapDef, hqLevel, false, gaugePhase));
    const slotOrder = Array.from({ length: count }, (_, i) => i).sort((a, b) => (s.slotPlanes[a] || 0) - (s.slotPlanes[b] || 0));
    let ap = curAP;
    for (const idx of slotOrder) {
      if (ap < targetAP && idx !== slotOrder[slotOrder.length - 1]) {
        const f = takeBest((e) => e.type2 === ETYPE.FIGHTER, (e) => (e.aa || 0) * 10 + (e.alv || 0) * 6);
        if (f >= 0) { arr[idx] = f; ap += Math.floor(Math.sqrt(s.slotPlanes[idx] || 0) * (pool[f].aa || 0) + 15); }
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
          const tgt = (mapDef.losTarget === 'route' || features.losGoalNodes) ? routeLoSTarget(curFleet, mapDef, hqLevel, cand.routeChoices, features.losGoalNodes || null) : mapDef.losReq;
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
      const seaCtx = seaCtxOfCand(cand, mapDef, hqLevel, pool, gaugePhase, gaugeLeft);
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
    if (count >= 3) {
      const ai3 = (features.bossHasInstallation && (s.stype === STYPE.CL || s.stype === STYPE.CT)) ? takeBest(isAntiInstallGear, antiInstallGearScore) : -1;
      // Wave 42: a CAV's seaplane slot also takes seaplane bombers, valued per kind (EA.seaplaneValue, 0.8 x: the recon scale here)
      const seaCtx = s.stype === STYPE.CAV ? seaCtxOfCand(cand, mapDef, hqLevel, pool, gaugePhase, gaugeLeft) : null;
      const r = ai3 >= 0 ? ai3 : (seaCtx
        ? takeBest((e) => e.type2 === ETYPE.SEAPLANE_RECON || e.type2 === ETYPE.SEAPLANE_BOMBER || isRadar(e), (e) => (EA.SEAPLANE_TYPES.has(e.type2) ? 100 + 0.8 * EA.seaplaneValue(s, EA.seaplaneSlotIdx(s), e, seaCtx) : (e.los || 0) * 8 + (e.acc || 0) * 4))
        : takeBest((e) => e.type2 === ETYPE.SEAPLANE_RECON || isRadar(e), (e) => (e.type2 === ETYPE.SEAPLANE_RECON ? 100 : 0) + (e.los || 0) * 8 + (e.acc || 0) * 4));
      if (r >= 0) arr[EA.seaplaneSlotIdx(s)] = r; // (Wave 42: CAV seaplane in the larger of slots 3 / 4)
    }
    if (count >= 4) {
      const ai4 = features.bossHasInstallation ? takeBest(isAntiInstallGear, antiInstallGearScore) : -1;
      const r4 = ai4 >= 0 ? ai4 : takeBest(isRadar, (e) => (e.los || 0) * 6 + (e.acc || 0) * 6);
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
    if (!features.bossHasInstallation && (s.luck || 0) >= 40 && count >= 2) {
      for (let k = 0; k < count; k++) {
        const tp = takeBest((e) => e.type2 === ETYPE.TORPEDO, (e) => (e.torp || 0) * 10 + (e.lv || 0) * 3);
        if (tp >= 0) arr[k] = tp;
      }
    } else {
      for (let k = 0; k < Math.min(2, count); k++) {
        const g = takeBest((e) => e.type2 === ETYPE.SMALL_GUN, (e) => (e.fp || 0) * 10 + (e.aa || 0) * 4 + (e.acc || 0) * 5);
        if (g >= 0) arr[k] = g;
      }
      if (count >= 3) {
        const ai3 = features.bossHasInstallation ? takeBest(isAntiInstallGear, antiInstallGearScore) : -1;
        const r = ai3 >= 0 ? ai3 : takeBest((e) => e.type2 === ETYPE.SMALL_RADAR, (e) => (e.los || 0) * 10 + (e.acc || 0) * 5);
        if (r >= 0) arr[2] = r;
      }
    }
  } else if (s.stype === STYPE.SS || s.stype === STYPE.SSV) {
    // Wave 46 (geminireview §32): the same loadout as autoEquipFleet (EA.subLoadout 'auto': opening midget below Lv 10, amp tank on
    // installation bosses, night CI kit, torpedoes; SSV plane slots by the seaplane value) instead of torpedoes only
    const seaCtx = s.stype === STYPE.SSV ? seaCtxOfCand(cand, mapDef, hqLevel, pool, gaugePhase, gaugeLeft) : null;
    const sub = EA.subLoadout(s, count, (pred, sc) => { const r = takeBest(pred, sc); return r >= 0 ? r : null; }, {
      mode: 'auto', bossInstall: !!features.bossHasInstallation, bossInstallMain: !!features.bossInstallMain,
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
        const tgt = estimateRouteAirTarget(curShips, mapDef, hqLevel, false, gaugePhase, false, undefined, features.lbasFpScale || null, gaugeLeft);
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
}

// Wave 36: the run's clock. Every elapsed / remaining-time decision of the global optimizer reads clock.now(), so the only way
// the wall clock can change a result is through a recorded truncation (markTruncated). Default: Date.now.
// Test-only hook (not a user option, never set by the CLI / HTTP layers): constraints._clock =
//   { timeScale: k }   -> real clock running k times faster (= a machine k times slower; still real-time dependent)
//   { msPerSortie: m } -> deterministic virtual clock: time advances only by the simulated sorties (m ms per sortie, pure-route
//                         walks at 1/10, parallel batches divided by the worker count, template baseline as a fixed tier cost)
//   'real'             -> Date.now (overrides the test default below)
// Wave 48: env KC_RUN_CLOCK=virtual (set by scripts/run_all_tests.js) makes the default (no _clock) a frozen virtual clock (no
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
    return { now: () => t0 + v, charge: (sorties) => { v += Math.max(0, Number(sorties) || 0) * m; }, virtual: true };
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
  template_baseline: '模板基线',
  stage2a: '第 2 阶段初筛',
  stage2b: '第 2 阶段复筛',
  stage2fa: '第 2 阶段整队装备分配起点', // (Wave 57 B)
  stage3: '第 3 阶段局部搜索',
  stage3_race: '第 3 阶段附加赛跑',
  stage4: '第 4 阶段最终复验',
  sparkle_compare: '刷闪对照',
  pareto: '省资源备选 (--pareto)',
};
const OPTIONAL_TRUNCATION_STAGES = new Set(['sparkle_compare', 'pareto']);
const TPL_TIER_ZH = { full: '完整', mid: '中等', light: '轻量' };
// Wave 36: text of a template-baseline cut (stats.templateBaselineCut = { configured, used }; used null = skipped)
function templateBaselineCutText(cut) {
  if (!cut) return null;
  const cfg = `${TPL_TIER_ZH[cut.configured] || cut.configured}档`;
  const what = cut.used ? `由${cfg}降为${TPL_TIER_ZH[cut.used] || cut.used}档` : `被跳过（配置为${cfg}）`;
  return `模板基线因时间预算${what}：第 1 / 2 阶段的搜索起点、第 4 阶段候选与 vsBaseline 对比都可能因此不同，#1 方案也可能改变（命令行可用 --max-wall 0 取消墙钟上限，或在机器空闲时重试）。`;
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

// --- Main 4-Stage Global Optimizer ---
// Worker-pool wrapper (2026-11-30): Monte Carlo evaluations run in parallel batches (src/engine/mcPool.js) with results
// bit-identical to the sequential algorithm (same seed + same inputs -> same output); constraints.workers (0/1 = off).
function optimizeGlobalForMap(mapId, port, constraints = {}) {
  if (constraints._mcPool !== undefined) return optimizeGlobalForMapImpl(mapId, port, constraints);
  validateOptimizerConstraints(mapId, port, constraints, 'global');
  const pool = createMcPool(constraints.workers != null && constraints.workers !== '' ? Number(constraints.workers) : defaultWorkerCount());
  try {
    return optimizeGlobalForMapImpl(mapId, port, { ...constraints, _mcPool: pool });
  } finally {
    if (pool) pool.close();
  }
}

function optimizeGlobalForMapImpl(mapId, port, constraints = {}) {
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

  const features = analyzeMapFeatures(mapDef);
  // Wave 43: mixed sub + surface battle nodes of this run's pools (node -> pure-sub share). The engine no longer switches to
  // 単横 per drawn comp there, so the formation at these nodes is a real per-node choice (Stage 2 profiles / Stage 3 'form').
  features.mixedSubNodes = mixedSubNodes(mapDef, ENEMIES, { hqLevel, gaugePhase, assumeHqSub, gaugeLeft });
  // Wave 35: joint main + ex-slot allocation unless constraints.keepExSlot (pre-Wave-35: port ex items locked to their ship)
  features.exJoint = !constraints.keepExSlot;
  features.exCtx = { allowDamcon, antiSub: !!(features.isPureASWMap || features.bossHasSubs) }; // (+ route air / subs: exCtxOfCand)
  // Wave 46b: installations lead most boss comps -> a 1-slot sub takes an amphibious tank (EA.subLoadout bossInstallMain)
  features.bossInstallMain = !!features.bossHasInstallation && bossInstallFlagShare(mapDef, hqLevel, gaugePhase, gaugeLeft) >= 0.5;
  const exProf0 = constraints.keepExSlot ? { keepExSlot: true } : (allowDamcon ? { allowDamcon: true } : {});
  // Wave 42 (Part B): constraints.noRepairFacility (API opt-out) -> no anchorage-repair facility on a flagship 明石
  features.noRepairFacility = !!constraints.noRepairFacility;
  const exProf1 = features.noRepairFacility ? { ...exProf0, noRepairFacility: true } : exProf0;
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
  const fleetLimitPred = FC.mapFleetLimitPred(mapDef);
  let fleetLimitRejected = 0;
  // release (also with mode 'off', review P3): ships may use the held planes (minus --ban-equip items, review P2-1)
  const lbasRelease = lbasRun ? lbasRun.release : LP.offRelease(constraints);
  const activeWarehouse = FC.buildActiveWarehouse(port, {
    excludeExpedition,
    keepRosterIds: fixedR ? new Set(fixedR.rosterIds) : FC.mustIncludeKeepIds(port, constraints),
    ...(lbasRelease ? { includeLbasHeld: true, heldFilter: equipRules && equipRules.ban ? (e) => !ER.isBannedItem(equipRules, e) : null } : {}),
  });
  const pool = activeWarehouse.map((e, idx) => ({ ...e, _poolId: idx }));
  // Phase L: LBAS pool = ship pool (same indices, addendum A7) + held planes (+ manual virtual planes), fixed squadrons
  const lbasCtx = lbasRun ? LP.createLbasContext(lbasRun, port, mapDef, pool, { hqLevel, gaugePhase, ...glOpt, assumeHqSub, rules: equipRules }) : null;
  let defaultLbas = null; // Stage 0L result, carried by every Stage 1 / 2 candidate
  // addendum A8: node -> enemy FP after / before LBAS (air target), measured once on the Stage-0L default; it is NOT recomputed
  // when a Stage 3 move retargets / swaps a squadron (ships keep their gear; a known approximation, review P3)
  let lbasFpScale = null;
  let lbasStage0 = null;
  // profile for buildCandidateFromAutoEquip: reserve the squadrons' ship-pool planes and attach them (identity without LBAS)
  const lbx = (prof0, lb = defaultLbas) => {
    let prof = Object.keys(exProf).length ? { ...prof0, ...exProf } : prof0; // Wave 35: ex-slot mode on every auto-equip profile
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
  const filtered = port.ships.filter((s) => {
    if (exclHit && exclHit(s)) return false; // --exclude removes hulls only (their gear stays in the pool)
    const isMust = mustInclude.some((m) => matchesShipQuery(s, m));
    if (constraints.onlyHealthy && (s.inDock || s.inExpedition || s.hp / s.maxHp <= 0.5)) return false;
    if (excludeExpedition && s.inExpedition && !isMust) return false;
    if (excludeDock && s.inDock && !isMust) return false;
    return s.lv >= minLv || isMust || !!(namedPred && namedPred(s));
  });
  const isASWBossMap = features.isPureASWMap || features.bossHasSubs;
  // Wave 39: OASW potential (conditional ships that reach the threshold with this warehouse) in the anti-sub ship score
  features.aswCtx = isASWBossMap ? makeAswPotentialCtx(pool, { hybrid: !features.isPureASWMap }) : null;
  // Wave 53: reach runs on a sub-boss map rank the hulls without own ASW (carriers, battleships, ...) by the general score
  // (HP / armour / slots / firepower / planes) instead of the anti-sub score, which is only slots + level for them: on 7-4 O
  // Ranger Lv50 (HP 48, armour 39) was fielded before 翔鶴改 Lv43 (75 / 72) and the 2CV hull lost 13pp of arrivals
  const poolScore = (reachRun && isASWBossMap && !features.isPureASWMap)
    ? (s) => shipScore(s, (s.baseAsw || 0) > 0, features.aswCtx)
    : (s) => shipScore(s, isASWBossMap, features.aswCtx);
  filtered.sort((a, b) => poolScore(b) - poolScore(a));

  const findMustShip = (list, reqName, seenKeys) => (
    list.find((s) => matchesShipQuery(s, reqName) && !seenKeys.has(shipIdentityKey(s)) && !s.inExpedition && !s.inDock)
    // Docked copy before expedition copy: a bucket makes it sortie-ready at once, while a recalled expedition still has to sail home
    || list.find((s) => matchesShipQuery(s, reqName) && !seenKeys.has(shipIdentityKey(s)) && !s.inExpedition)
    || list.find((s) => matchesShipQuery(s, reqName) && !seenKeys.has(shipIdentityKey(s)))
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
  if (legacyFixed && compiled) {
    const chk = FC.fleetSatisfies(constraints.fixedShips.slice(0, 6), compiled);
    if (!chk.ok) {
      throw optimizerError(`无可行编成（${mapId} 全局寻优）：指定阵容不满足任务约束：${chk.reasons.join('；')}。`, 422, 'NO_FEASIBLE_FLEET',
        { reasons: chk.reasons.map((r) => `指定阵容不满足任务约束：${r}`), taskConstraints: compiled.raw });
    }
  }
  if (fixedR) {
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
  }
  // Wave 65: one note line per source when a named ship below minLv was admitted (not with a fixed roster: its own exemptions)
  const minLvExempt = fixedShipsR || legacyFixed ? [] : FC.minLvExemptNotes(usable, namedPred, minLv, (s) => mustInclude.some((m) => matchesShipQuery(s, m)));
  // Phase L (design §5.5): a fixed roster violating the map's sortie restrictions is a 400 (like runMonteCarlo's assert)
  if (fleetLimitPred) {
    const fs = fixedShipsR || (legacyFixed ? constraints.fixedShips.slice(0, 6) : null);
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

  // End-to-end wall clock budget covering Stages 1, 2, 3, and 4 (respecting explicit maxWallMs & server deadlineMs):
  // Default cap is min(115s, max(50s, 7.5*budgetMs)) so default 4-3 (~42s total) has clean headroom without truncating,
  // while server deadlineMs deducts queue wait + worker startup + loadPort() automatically.
  const defaultWallCapMs = Math.min(115000, Math.max(50000, Math.round(budgetMs * 7.5)));
  // Wave 36: _cliWallCapMs = the CLI's --max-wall opt-in (seconds above the 115 s server cap, or 0 = Infinity = no wall cap);
  // set only by src/cli.js (the HTTP layer builds its options explicitly and keeps the 115 s cap)
  const cliWallCap = constraints._cliWallCapMs != null ? Number(constraints._cliWallCapMs) : null;
  const maxWallCapMs = cliWallCap != null && (cliWallCap === Infinity || Number.isFinite(cliWallCap))
    ? (cliWallCap === Infinity ? Infinity : Math.max(2000, cliWallCap))
    : constraints.maxWallMs != null
      ? Math.min(115000, Math.max(2000, Number(constraints.maxWallMs)))
      : defaultWallCapMs;
  const hardDeadlineMs = constraints.deadlineMs != null
    ? Math.min(tStart + maxWallCapMs, Number(constraints.deadlineMs))
    : (tStart + maxWallCapMs);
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
  let mcPool = constraints._mcPool || null;
  let poolFailed = false;
  if (mcPool) {
    try { mcPool.setContext({ compTbl: useEmpirical ? compTbl : null, compModel: useEmpirical ? compModel : null }); } catch (_) { mcPool = null; poolFailed = true; }
  }
  const parStats = { batches: 0, jobs: 0, jobSorties: 0, batchWallMs: 0, replays: 0, rounds: 0, fallback: poolFailed };
  let telSorties = 0; // sorties behind totalSimWallMs (effective wall per sortie for the time reservations)
  const consumed = new Set();
  let specCtx = null;
  const SPEC_ABORT = { specAbort: true };
  // condOv (Wave 27, --compare-sparkle): optional morale override; undefined = the run's condOverride (key and options unchanged)
  // Phase L (design §5.3): LBAS run settings as a key suffix only in LBAS runs (the squadrons are in the candidate signature)
  const lbKeySfx = lbasRun ? `|lb:${lbasRun.raid}/${lbasRun.condPolicy}/${lbasRun.countPolicy}` : '';
  const evalKey = (cand, trials, seedBase, collectTrials, condOv) => `${candidateSignature(cand, pool, runRc)}|${trials}|${seedBase}|${collectTrials ? 1 : 0}|${hqLevel}|${gaugePhase}|${assumeHqSub ? 1 : 0}|${useEmpirical ? 1 : 0}|${condOverride ?? 'snap'}|${bucketCost ?? ''}|${repairMinuteCost ?? ''}|${strongMaelstromProb ?? ''}${costOpts.keySuffix}${condOv !== undefined ? `|c:${condOv}` : ''}${mtSuffix}${lbKeySfx}${glKeySfx}${tpKeySfx}`;
  const mcOptions = (cand, trials, seedBase, collectTrials, condOv) => ({
    trials,
    hqLevel,
    gaugePhase,
    ...glOpt, // Wave 33d (plain number: crosses the worker message as is)
    ...tpOpt, // Wave 61 (plain number)
    ...(constraints.battleDetection === false ? { battleDetection: false } : {}), // (Wave 59: tests / attribution only)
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
  });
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
      if (!specCtx.missKeys.has(key)) { specCtx.missKeys.add(key); specCtx.misses.push({ cand, trials, seed: seedBase, collect: collectTrials }); }
      return null;
    }
    const shipDefs = materializeCandidate(cand, pool);
    const te0 = nowMs();
    const res = runMonteCarlo(shipDefs, mapDef, ENEMIES, mcOptions(cand, trials, seedBase, collectTrials, condOv));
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
  const prefetch = (reqs) => {
    if (!mcPool || !reqs.length) return;
    const jobs = [];
    const keys = [];
    const seenK = new Set();
    for (const r of reqs) {
      const key = evalKey(r.cand, r.trials, r.seed, r.collect, r.cond);
      if (evalCache.has(key) || seenK.has(key)) continue;
      let ships;
      try { ships = materializeCandidate(r.cand, pool); } catch (_) { continue; }
      seenK.add(key);
      keys.push([key, r.trials]);
      const o = mcOptions(r.cand, r.trials, r.seed, r.collect, r.cond);
      if (useEmpirical) { delete o.empiricalCompWeights; delete o.compModel; }
      jobs.push({ mapId, ships, opts: o, useCtxComp: useEmpirical });
    }
    if (!jobs.length) return;
    const t0 = nowMs();
    let out;
    try {
      out = mcPool.runBatch(jobs);
    } catch (_) {
      mcPool = null;
      parStats.fallback = true;
      return;
    }
    clock.charge(keys.reduce((s, k) => s + k[1], 0) / Math.max(1, mcPool.size));
    const dt = nowMs() - t0;
    parStats.batches++;
    parStats.jobs += jobs.length;
    parStats.batchWallMs += dt;
    for (let i = 0; i < out.length; i++) {
      evalCache.set(keys[i][0], out[i]);
      parStats.jobSorties += keys[i][1];
      telSorties += keys[i][1];
    }
    totalSimWallMs += dt;
  };
  const prefetchChunk = () => (mcPool ? Math.max(8, 2 * mcPool.size) : 0);

  const routeEvalC = (ships, md, hq, bounds, trials, sd, opts) => {
    const r = evalPureRouting(ships, md, hq, bounds, trials, sd, opts);
    clock.charge(trials * 0.1);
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
  const S4_POOL_CAP = stage3Mode === 'both' ? 18 : 12;
  const stage4ReserveMs = () => {
    const est = estStage4NeededMs(S4_POOL_CAP, 6, !!templateBaselineCand, finalTrials);
    return Math.min(totalWallBudgetMs * 0.42, Math.max(1200, Math.min(16000, est)));
  };
  const stage3DeadlineMs = () => hardDeadlineMs - stage4ReserveMs();

  const stageMs = {};
  let tMark = nowMs();
  const lap = (name) => { const now = nowMs(); stageMs[name] = (stageMs[name] || 0) + (now - tMark); tMark = now; };
  // --- STAGE 1: Exhaustive/Pruned Routing Skeleton Discovery ---
  const lockedShips = [];
  for (const reqName of mustInclude) {
    const f = usable.find((s) => matchesShipQuery(s, reqName) && !lockedShips.includes(s));
    if (f) lockedShips.push(f);
  }
  const lockedIds = new Set(lockedShips.map((s) => s.rosterId));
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
  const buckets = [...bucketMap.values()].sort((a, b) => shipScore(b.ships[0], features.isPureASWMap, features.aswCtx) - shipScore(a.ships[0], features.isPureASWMap, features.aswCtx));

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
  // Raise cap to 15000 so full 4-6 ship enumeration on large ports (e.g. 142 ships -> ~9507 skeletons) runs without truncation;
  // if a mega-port still exceeds the cap, stratify by ascending distinct ship-type count inside the exact cap so mainstream 2-3 type comps are never starved.
  const MAX_RAW_SKELETONS = constraints.maxRawSkeletons != null ? Math.max(100, Number(constraints.maxRawSkeletons)) : 15000;
  let truncatedSkeletons = false;

  const pushSkeleton = (ships) => {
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
    return true;
  };

  // Exact DP combo counter & deterministic unranker stratified by distinct bucket count k = 1..rem (P0-2 + P2-9)
  // reserveOnTruncate is ONLY withheld when totalWays > quota, so exhaustive enumeration inside sizeQuota is never prematurely truncated!
  // Wave 26: constraint-aware variant (dp[b][r][k][c], c = mixed-radix counter state, see fleetConstraints
  // createConstrainedEnumerator): quotas, k-stratification and truncation sampling only ever see feasible combinations.
  const enumerateConstrained = (bkList, rem, quota, reserveOnTruncate = 0) => {
    if (rem === 0) {
      const ok = FC.fleetSatisfies(lockedShips, compiled, { checkFlag: false }).ok && (!flagPred || lockedShips.some(flagPred));
      return { added: ok && pushSkeleton(lockedShips) ? 1 : 0, truncated: false, totalWays: ok ? 1 : 0 };
    }
    const B = bkList.length;
    if (B === 0) return { added: 0, truncated: false, totalWays: 0 };
    const en = FC.createConstrainedEnumerator(bkList.map((bk) => bk.ships.length), bkList.map((bk) => bk.match), rem, dpCounters, dpC0);
    const totalWays = en.totalAll;
    if (totalWays === 0 || quota <= 0) return { added: 0, truncated: false, totalWays };
    const unrankK = (rank, k) => {
      const takes = en.unrank(rank, k);
      const ships = lockedShips.slice();
      takes.forEach((t, b) => { for (let i = 0; i < t; i++) ships.push(bkList[b].ships[i]); });
      return ships;
    };
    let added = 0;
    const willTruncate = totalWays > quota;
    let remQuota = willTruncate ? Math.max(1, quota - reserveOnTruncate) : quota;
    let truncated = false;
    for (let k = 1; k <= en.maxK; k++) {
      const waysK = en.total(k);
      if (waysK === 0) continue;
      if (remQuota <= 0) { truncated = true; break; }
      if (waysK <= remQuota) {
        for (let r = 0; r < waysK; r++) {
          if (pushSkeleton(unrankK(r, k))) { added++; remQuota--; }
        }
      } else {
        truncated = true;
        const step = waysK / remQuota;
        const takeN = remQuota;
        for (let i = 0; i < takeN; i++) {
          const rank = Math.min(waysK - 1, Math.floor(i * step));
          if (pushSkeleton(unrankK(rank, k))) { added++; remQuota--; }
        }
      }
    }
    return { added, truncated, totalWays };
  };
  const enumerateFromBuckets = (bkList, rem, quota, reserveOnTruncate = 0) => {
    if (dpActive) return enumerateConstrained(bkList, rem, quota, reserveOnTruncate);
    if (rem === 0) {
      return { added: pushSkeleton(lockedShips) ? 1 : 0, truncated: false, totalWays: 1 };
    }
    const B = bkList.length;
    if (B === 0 || quota <= 0) return { added: 0, truncated: false, totalWays: 0 };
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
    let totalWays = 0;
    for (let k = 1; k <= maxK; k++) totalWays += dp[0][rem][k];
    if (totalWays === 0) return { added: 0, truncated: false, totalWays: 0 };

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

    let added = 0;
    // Only reserve light-fleet budget if full enumeration actually exceeds `quota`!
    const willTruncate = totalWays > quota;
    let remQuota = willTruncate ? Math.max(1, quota - reserveOnTruncate) : quota;
    let truncated = false;
    // Enumerate fewest distinct ship types FIRST (k = 1, 2, 3...) so mainstream focused fleets (CL+BB+2CV+2DD etc.) are never crowded out by 5-type mixes!
    for (let k = 1; k <= maxK; k++) {
      const waysK = dp[0][rem][k];
      if (waysK === 0) continue;
      if (remQuota <= 0) { truncated = true; break; }
      if (waysK <= remQuota) {
        for (let r = 0; r < waysK; r++) {
          if (pushSkeleton(unrankK(r, k))) { added++; remQuota--; }
        }
      } else {
        truncated = true;
        const step = waysK / remQuota;
        const takeN = remQuota;
        for (let i = 0; i < takeN; i++) {
          const rank = Math.min(waysK - 1, Math.floor(i * step));
          if (pushSkeleton(unrankK(rank, k))) { added++; remQuota--; }
        }
      }
    }
    return { added, truncated, totalWays };
  };

  if (constraints.fixedShips && constraints.fixedShips.length > 0) {
    rawSkeletons.push({ ships: constraints.fixedShips.slice(0, 6), label: '指定阵容' });
  } else if (fixedShipsR) {
    // Wave 26 fixed roster: one skeleton; the route census below still runs (routing-gear variant + bossReach for Stage 1E/2)
    rawSkeletons.push({ ships: fixedShipsR.slice(), label: '固定阵容' });
  } else {
    // Enumerate SMALLEST fleet sizes FIRST with per-size guaranteed quotas + rollover; light-fleet reserve is ONLY withheld when totalWays > sizeQuota!
    const sizeList = [];
    for (let sz = minFleetSize; sz <= maxFleetSize; sz++) {
      if (sz >= lockedShips.length) sizeList.push(sz);
    }
    const LIGHT_STYPES = new Set([STYPE.DE, STYPE.DD, STYPE.CL, STYPE.CLT, STYPE.CT, STYPE.CVL, STYPE.AV, STYPE.SS, STYPE.SSV]);
    const lightBuckets = buckets.filter((bk) => LIGHT_STYPES.has(bk.stype));
    let remainingBudget = MAX_RAW_SKELETONS;

    for (let si = 0; si < sizeList.length; si++) {
      const sz = sizeList[si];
      const rem = sz - lockedShips.length;
      const sizesLeft = sizeList.length - si;
      const sizeQuota = Math.max(1, Math.floor(remainingBudget / sizesLeft));
      const beforeCount = rawSkeletons.length;

      const hasLightReserve = lightBuckets.length > 0 && lightBuckets.length < buckets.length;
      const lightQuota = hasLightReserve ? Math.floor(sizeQuota / 4) : 0;
      const probe = enumerateFromBuckets(buckets, rem, sizeQuota, lightQuota);
      if (dpActive) feasibleBySize[sz] = probe.totalWays;
      if (probe.truncated) {
        truncatedSkeletons = true;
        const usedMain = rawSkeletons.length - beforeCount;
        const availLight = Math.max(0, sizeQuota - usedMain);
        if (availLight > 0 && hasLightReserve) {
          enumerateFromBuckets(lightBuckets, rem, availLight, 0);
        }
      }
      const used = rawSkeletons.length - beforeCount;
      remainingBudget = Math.max(0, remainingBudget - used);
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
      if (!r.ok) { lastReasons = r.reasons; rawSkeletons.splice(i, 1); equipRuleStats.pruned++; }
    }
    if (!rawSkeletons.length) {
      const why = (lastReasons || []).map((x) => `${x.text}（仓库可用 ${x.available}/${x.poolTotal} 件，可装备的舰 ${x.capableShips} 艘${x.needShips > 1 ? `，需分散到 ${x.needShips} 艘` : ''}）`).join('；');
      throw optimizerError(`无可行编成（${mapId} 全局寻优）：装备约束无法满足 —— ${why || ER.infeasibleText(reqRules, pool)}${fixedShipsR ? '。固定阵容可改用较小的 --fish-gear / --require-equip 数量' : ''}。`, 422, 'NO_FEASIBLE_FLEET',
        { reasons: (lastReasons || []).map((x) => x.text), equipRules: equipRules.text });
    }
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
  const routeCensusBySize = {};
  let fixedRouteBest = null;
  const routeOrder = (() => {
    const bySize = new Map();
    rawSkeletons.forEach((sk, idx) => {
      const n = sk.ships.length;
      if (!bySize.has(n)) bySize.set(n, []);
      bySize.get(n).push(idx);
    });
    const groups = [...bySize.entries()].sort((a, b) => b[0] - a[0]).map(([, v]) => v);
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
  for (let oi = 0; oi < routeOrder.length; oi++) {
    if (oi >= 16 && (oi & 15) === 0 && nowMs() >= stage1RouteDeadlineMs) {
      markTruncated('stage1_route');
      break;
    }
    const i = routeOrder[oi];
    const sk = rawSkeletons[i];
    routeCensusBySize[sk.ships.length] = (routeCensusBySize[sk.ships.length] || 0) + 1;
    const bounds = computeRoutingUpperBounds(sk.ships, pool, mapDef, hqLevel, features);
    // Test base route AND optional routing-equip variants (drums / radars / fast+)
    const variants = [{ useDrums: false, useRadars: false, useFastPlus: false }];
    if (features.checksDrums && bounds.maxDrumShips >= 2) variants.push({ useDrums: true, useRadars: false, useFastPlus: false });
    if (features.checksRadars && bounds.maxRadarShips >= 4) variants.push({ useDrums: false, useRadars: true, useFastPlus: false });
    if (features.checksFastPlus && bounds.canFastPlus) {
      variants.push({ useDrums: false, useRadars: false, useFastPlus: true });
      if (features.checksRadars && bounds.maxRadarShips >= 4) variants.push({ useDrums: false, useRadars: true, useFastPlus: true });
    }
    // 全队高速 (10) via turbine/boilers for slow hulls (P3: previously only 高速+ was ever attempted)
    if (features.checksSpeed && bounds.canFast) {
      variants.push({ useDrums: false, useRadars: false, useFastPlus: false, useFast: true });
      if (features.checksRadars && bounds.maxRadarShips >= 4) variants.push({ useDrums: false, useRadars: true, useFastPlus: false, useFast: true });
    }
    // Phase D (E4): landing-craft variants (2 / 4 / all capable ships; with drums too where the route counts both)
    if (features.checksDaihatsu && bounds.maxDaihatsuShips >= 1) {
      const ns = [...new Set([2, 4, bounds.maxDaihatsuShips].map((x) => Math.min(x, bounds.maxDaihatsuShips)))];
      for (const dn of ns) {
        variants.push({ useDrums: false, useRadars: false, useFastPlus: false, useDaihatsu: true, daihatsuN: dn });
        if (features.checksDrums && bounds.maxDrumShips >= 1) variants.push({ useDrums: true, drumN: bounds.maxDrumShips, useRadars: false, useFastPlus: false, useDaihatsu: true, daihatsuN: dn });
      }
    }
    // Wave 62 (audit62 O4): 全队最速 (20) via turbine / boilers on maps whose routes read c.fastest (appended last: an earlier
    // variant keeps the skeleton unless 最速 reaches the target more often or in fewer battles)
    if (features.checksFastest && bounds.canFastest) {
      variants.push({ useDrums: false, useRadars: false, useFastPlus: false, useFastest: true });
      if (features.checksRadars && bounds.maxRadarShips >= 4) variants.push({ useDrums: false, useRadars: true, useFastPlus: false, useFastest: true });
    }
    // Phase D (E1 v2): pick the branch-choice combination on the plain variant, then test the gear variants with it
    let skChoice = null;
    if (choiceCombos) {
      let bestC = null;
      for (const combo of choiceCombos) {
        const rr = routeEvalC(sk.ships, mapDef, hqLevel, bounds, 240, stage1RouteSeed, routeOpts({ ...variants[0], routeChoices: { ...runRc, ...combo } }));
        if (!bestC || reachOf(rr) > reachOf(bestC.rr) + 1 || (Math.abs(reachOf(rr) - reachOf(bestC.rr)) <= 1 && battlesOf(rr) < battlesOf(bestC.rr))) bestC = { rr, combo };
      }
      skChoice = bestC.combo;
    }
    let bestV = null;
    for (const v of variants) {
      // Shared CRN seed across skeletons + 240 pure-route trials so identical-route skeletons never suffer independent jitter (Audit #5 P1-6)
      const rr = routeEvalC(sk.ships, mapDef, hqLevel, bounds, 240, stage1RouteSeed, routeOpts(skChoice ? { ...v, routeChoices: { ...runRc, ...skChoice } } : v));
      if (!bestV || reachOf(rr) > reachOf(bestV) + 1 || (Math.abs(reachOf(rr) - reachOf(bestV)) <= 1 && battlesOf(rr) < battlesOf(bestV))) {
        bestV = { ...rr, variant: v };
      }
    }
    if (bestV && skChoice) bestV.routeChoice = skChoice;
    if (bestV && reachOf(bestV) > 0) {
      routedSkeletons.push({ ...sk, bounds, ...bestV, _enumIdx: i });
    }
    if (fixedShipsR) fixedRouteBest = bestV;
  }
  routedSkeletons.sort((a, b) => a._enumIdx - b._enumIdx);
  if (fixedShipsR && !routedSkeletons.length && targetWeights) {
    throw optimizerError(
      `无可行编成（${mapId}）：固定阵容无法到达目标（纯路由 240 次目标节点/舰种接触 0，主路线 ${(fixedRouteBest && fixedRouteBest.dominantPath) || '-'}）。`,
      422, 'NO_FEASIBLE_FLEET', { reasons: ['固定阵容无法到达目标节点'], dominantPath: fixedRouteBest ? fixedRouteBest.dominantPath : null }
    );
  }
  if (fixedShipsR && !routedSkeletons.length) {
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
      || fleetStaticPower(b.ships, features.isPureASWMap, features.aswCtx) - fleetStaticPower(a.ships, features.isPureASWMap, features.aswCtx)
      || reachOf(b) - reachOf(a)
    ));

  // Keep diverse top skeletons up to 56 (preserving >=3 per distinct dominantPath)
  const shortSimSkeletons = selectDiverseByKey(viableSkeletons, (x) => x.dominantPath, 56, 3);
  // Seed robustness (P2-26): pure-route reach is a 240-walk estimate (about +-1.5pp) and 3pp reach buckets rank first, so a strong
  // 92~96%-reach hull could fall behind dozens of weak 100%-reach skeletons and never be simulated (2-3 seed 2 lost the
  // 2DD+2CV+CL+AV skeleton at viable rank #122). Second-opinion channel: re-rank with every skeleton within 8pp of the best reach
  // sharing one tier (then battles, static power) and give its top entries up to 16 extra short-sim slots. The original 56-slot
  // shortlist is kept unchanged, so light high-reach skeletons are never crowded out by heavy ones.
  let shortSimPowerExtra = 0;
  {
    const inShort = new Set(shortSimSkeletons);
    const reachTier = (r) => (r >= maxBossReach - 8 ? 1e6 : Math.round(r / 3));
    const second = viableSkeletons
      .filter((x) => !inShort.has(x))
      .map((x) => ({ x, p: fleetStaticPower(x.ships, features.isPureASWMap, features.aswCtx) }))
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
  if (!targetWeights && viableSkeletons.length) {
    const rescue = rescueBelowCutoff(routedSkeletons, viableSkeletons, reachOf, (x) => fleetStaticPower(x.ships, features.isPureASWMap, features.aswCtx), reachCutoff, maxBossReach);
    for (const x of rescue) shortSimSkeletons.push(x);
    shortSimRescued = rescue.length;
  }
  // Wave 61: objective 'tp' -> up to 6 extra short-sim slots for viable skeletons with the highest TP potential (ship TP + TP gear
  // the pool can put on them): hulls such as AV / LHA / AO with landing-craft carriers must not be cut by static firepower alone
  let shortSimTpExtra = 0;
  if (tpObj && viableSkeletons.length) {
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
  }

  lap('stage1Route');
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
        seed,
        _passAOnly: true,
        _mcPool: mcPool,
        ...(lbasRun || lbasRelease ? { lbas: constraints.lbas } : {}), // Phase L: same squadrons / reservations / release (pool indices aligned)
      });
      if (clock.virtual) clock.charge((tplTier === 'full' ? 60000 : tplTier === 'mid' ? 30000 : 10000) / Math.max(1, mcPool ? mcPool.size : 1));
      if (tplTop && tplTop.length > 0) {
        const bestTpl = tplTop[0];
        templateBaselineInfo = { tier: tplTier, seed, rankTrials: tplTop.stats ? tplTop.stats.rankTrials : null, passARates: bestTpl.result.rates };
        const tplShips = bestTpl.ships.map((s) => port.shipByRosterId.get(s.rosterId)).filter(Boolean);
        if (tplShips.length === bestTpl.ships.length && tplShips.length > 0) {
          // Exact candidate reconstruction from optimizeForMap's actual pool UIDs & formations (incl. reserved exEquip!)
          if (Array.isArray(bestTpl.equipPoolUids) && bestTpl.equipPoolUids.length === tplShips.length) {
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
  const skipSmallForm = !!(fixedShipsR || compiled);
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
    const cur = buildCurrentLoadoutCand(fixedR.ships, pool, (features.isPureASWMap || features.bossHasSubs) ? 5 : 1, mapDef);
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
  const widenStats = { stage1: 0, stage2a: 0, stage2b: 0, shortSimPower: shortSimPowerExtra, ...(shortSimRescued ? { shortSimRescued } : {}), ...(shortSimTpExtra ? { shortSimTp: shortSimTpExtra } : {}) };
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
  const stage1Scored = [];
  const s1Built = new Array(shortSimSkeletons.length);
  const buildS1 = (i) => {
    const sk = shortSimSkeletons[i];
    const baseProf = {
      name: '默认配装',
      formation: (features.isPureASWMap || features.bossHasSubs) ? 5 : 1,
      antiSub: features.isPureASWMap ? 'full' : (features.bossHasSubs ? 'hybrid' : null),
      antiInstall: features.bossHasInstallation,
      cvAntiInstall: features.bossHasInstallation,
      aimASPlus: false,
      ddAACI: false,
      gaugePhase,
      ...glOpt,
      assumeHqSub,
      minDrumShips: sk.variant.useDrums ? 2 : 0,
      minRadarShips: sk.variant.useRadars ? 4 : 0,
      aimFastPlus: !!sk.variant.useFastPlus,
      aimFast: !!sk.variant.useFast,
      ...(sk.variant.useFastest ? { aimFastest: true } : {}), // (Wave 62: key absent otherwise)
      ...skeletonPhaseDProfile(sk),
    };
    // Wave 61: objective 'tp' -> the roster starts with TP gear at its Stage 1 rung (3 S runs when reachable)
    if (tpObj) {
      const { T0, P } = tpT0P(sk.ships);
      const t = TR.tpStage1Target(tpCtx.H, T0, P);
      if (t != null) baseProf.tpTarget = t;
    }
    return buildCandidateFromAutoEquip(sk.ships, mapDef, pool, hqLevel, lbx(baseProf), sk.label, equipRules);
  };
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
  for (let i = 0; i < shortSimSkeletons.length; i++) {
    if (i >= 6 && nowMs() >= stage3DeadlineMs() - 1200) {
      markTruncated('stage1_sim');
      break;
    }
    const pfc = prefetchChunk();
    if (pfc && i % pfc === 0) {
      const reqs = [];
      for (let j = i; j < Math.min(shortSimSkeletons.length, i + pfc); j++) {
        s1Built[j] = s1Built[j] || buildS1(j);
        if (rulesGate && !rulesGate(s1Built[j])) continue; // Wave 28 (never with no rules)
        reqs.push({ cand: s1Built[j], trials: 150, seed: stage1SimSeed, collect: true });
      }
      prefetch(reqs);
    }
    const sk = shortSimSkeletons[i];
    const cand = s1Built[i] || buildS1(i);
    if (rulesGate && !rulesGate(cand)) { equipRuleStats.stage1Dropped++; continue; } // Wave 28: repair could not satisfy
    const res = evaluate(cand, 150, stage1SimSeed, true);
    const domPath = res.topPaths[0]?.path || sk.dominantPath;
    stage1Scored.push({ sk, cand, res, score: objectiveScalar(res, objective, constraints), domPath });
  }
  stage1Scored.sort((a, b) => b.score - a.score || secRate(b.res) - secRate(a.res) || b.res.rates.bossReach - a.res.rates.bossReach);
  // Route-diversity reservation only for competitive skeletons (score floor 20pp below the best, as in 2A/2B): without the floor,
  // weak skeletons on rare routes could take reserved slots and push a rank-6 skeleton out (3-3 seed 1, P2-26).
  const floor1 = calcDiversityFloor(stage1Scored[0]?.score, objective, 20, 2500);
  const topSkeletons = selectDiverseByKey(stage1Scored, (x) => x.domPath, 16, 2, floor1);
  // Seed robustness (P2-26): additionally keep skeletons that are statistically indistinguishable from the stage best
  // (paired z > -1.0 on the shared 150-trial CRN sample) instead of cutting purely by rank.
  const tieKey = OBJ.metricKeyOf(objective);
  widenStats.stage1 = addStatisticalTies(stage1Scored, topSkeletons, tieKey, 6, -1.0, (x) => rosterKey(x.sk.ships));
  // Optional diagnostics (constraints._trace = {}): stage survivor lists, for seed-stability analysis only
  const trace = constraints._trace && typeof constraints._trace === 'object' ? constraints._trace : null;
  const trItem = (cand, res, extra = {}) => ({ sk: canonicalCompKey(cand.slots.map((sl) => sl.ship)), label: cand.label, S: res.rates.bossS, reach: res.rates.bossReach, ...extra });
  if (trace) {
    trace.viable = viableSkeletons.slice(0, 300).map((x, i) => ({ sk: canonicalCompKey(x.ships), label: x.label, reach: x.bossReach, battles: battlesOf(x), ...(reachRun ? { targetReach: x.targetReach } : {}), path: x.dominantPath, power: Math.round(fleetStaticPower(x.ships, features.isPureASWMap, features.aswCtx)), shortSim: shortSimSkeletons.includes(x), rank: i + 1 }));
    trace.stage1 = stage1Scored.map((x) => trItem(x.cand, x.res, { kept: topSkeletons.includes(x), ...(reachRun ? { score: x.score } : {}) }));
    if (taskActive) trace.rawSkeletonRosters = rawSkeletons.map((sk) => sk.ships.map((s) => s.rosterId)); // Wave 26 diagnostics
    // Phase D diagnostics: rosters / branch choices of the viable skeletons (named-ship buckets, E1 v2 Stage 1 combos)
    trace.viableRosters = viableSkeletons.slice(0, 300).map((x) => ({ ids: x.ships.map((s) => s.rosterId), routeChoice: x.routeChoice || null, variant: x.variant }));
  }

  lap('stage1Sim');
  // --- STAGE 2: Macro Policy Sweep + Successive Halving ---
  const hasNightCarrierKit = !features.isPureASWMap && !features.bossHasSubs && hasNightCarrierGear(pool, usable);
  const hasSurfRadar = pool.some((e) => e.type2 === ETYPE.SMALL_RADAR && (e.los || 0) >= 5);
  const hasNightAuxGear = pool.some((e) => e.type2 === ETYPE.SEARCHLIGHT || e.type2 === ETYPE.LARGE_SEARCHLIGHT || e.type2 === ETYPE.STAR_SHELL || e.type2 === ETYPE.LOOKOUT || isNightRecon(e));
  const hasType3Shell = pool.some((e) => e.type2 === ETYPE.TYPE3_SHELL);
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
  if (templateBaselineCand) pushMacro(cloneCandidate(templateBaselineCand));
  if (currentCand && !currentReportOnly) pushMacro(cloneCandidate(currentCand));

  for (const item of topSkeletons) {
    const sk = item.sk;
    const baseExtra = {
      gaugePhase,
      ...glOpt,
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
    for (let pi = 0; pi < profList.length; pi++) {
      const prof = profList[pi];
      if (dropProfRe && dropProfRe.test(prof.name)) continue;
      const baseCand = buildCandidateFromAutoEquip(sk.ships, mapDef, pool, hqLevel, lbx(prof), `${sk.label} | ${prof.name}`, equipRules);
      pushMacro(baseCand);
      // Add flagship-protected variant for the top 2-3 primary combat profiles (fast & zero extra skeleton explosion!)
      // (Wave 26: never under --lock-order)
      if (!lockOrder && fragileIdx > 0 && (pi < (features.bossHasInstallation ? 3 : 2) || prof.fsProtect) && !features.isPureASWMap) {
        const prot = cloneCandidate(baseCand);
        const [frag] = prot.slots.splice(fragileIdx, 1);
        prot.slots.unshift(frag);
        prot.label = `${sk.label} | ${prof.name}(旗舰保护)`;
        pushMacro(prot);
      }
    }
    // Ship special attacks: one reordered copy of the skeleton (best touch, smallest order change) with touch formations
    if (!features.isPureASWMap) {
      // Wave 26: --lock-order evaluates only the given order (formation-only touch profiles); flagPred = requireFlagShip
      const arrs = findTouchArrangements(sk.ships, { flagshipTypes, ...(flagPred ? { flagPred } : {}), ...(lockOrder ? { lockOrder: true } : {}) });
      if (arrs.length) {
        const a = arrs[0];
        for (const prof of touchProfilesFor(a, profList, features.bossNode)) {
          if (!a.displacement && !prof.touchFormationChanged) continue; // same order + same formations = a base macro
          pushMacro(buildCandidateFromAutoEquip(a.ships, mapDef, pool, hqLevel, lbx(prof), `${sk.label} | ${prof.name}`, equipRules));
          // Wave 43: the same touch plan with 単横 on the mixed sub + surface nodes (the touch formation would be fought there)
          if (mixedNodeIds.length && !features.bossHasSubs && (prof.formation || 1) !== 5) {
            const tw = { ...prof, name: `${prof.name}+混潜点单横`, nodeForms: nodeFormsAt(5) };
            pushMacro(buildCandidateFromAutoEquip(a.ships, mapDef, pool, hqLevel, lbx(tw), `${sk.label} | ${tw.name}`, equipRules));
          }
        }
      }
    }
  }

  // Round 2A: 160 CRN trials -> up to 16 survivors diversified by BOTH domPath AND ship-type skeleton (skKey) so policy variants of 1 skeleton never crowd out distinct hulls (Audit #5 P1-6)
  const r2a = [];
  for (let i = 0; i < macroCandidates.length; i++) {
    if (i >= 6 && nowMs() >= stage3DeadlineMs() - 800) {
      markTruncated('stage2a');
      break;
    }
    const pfc = prefetchChunk();
    if (pfc && i % pfc === 0) prefetch(macroCandidates.slice(i, i + pfc).map((c) => ({ cand: c, trials: 160, seed: stage2SeedA, collect: true })));
    const cand = macroCandidates[i];
    const res = evaluate(cand, 160, stage2SeedA, true);
    const skKey = canonicalCompKey(cand.slots.map((s) => s.ship));
    r2a.push({ cand, res, score: objectiveScalar(res, objective, constraints), domPath: res.topPaths[0]?.path || 'P', skKey });
  }
  r2a.sort((a, b) => b.score - a.score || secRate(b.res) - secRate(a.res) || b.res.rates.bossReach - a.res.rates.bossReach);
  const floor2a = calcDiversityFloor(r2a[0]?.score, objective, 20, 2500);
  // Keep up to 14 distinct skeletons (1 each) + 8 runner-up policy slots (e.g. flagship-protected vs default) so 160-trial noise never kills a top skeleton's best policy!
  const survivors2a = selectDiverseTwoLevel(r2a, (x) => x.domPath, (x) => x.skKey, 22, 1, 1, floor2a, 14);
  // + up to 6 statistically tied (z > -1.0 vs 2A best) candidates of rosters not yet represented (P2-26)
  widenStats.stage2a = addStatisticalTies(r2a, survivors2a, tieKey, 6, -1.0, (x) => rosterKey(x.cand.slots.map((sl) => sl.ship)));
  if (trace) trace.stage2a = r2a.map((x) => trItem(x.cand, x.res, { kept: survivors2a.includes(x), ...(reachRun ? { score: x.score } : {}) }));

  // Round 2B: 400 CRN trials -> Top 6 Elites diversified by domPath + distinct ship-type skeleton (always guarantee templateBaseline enters Stage 3)
  const r2b = [];
  for (let i = 0; i < survivors2a.length; i++) {
    if (i >= 2 && nowMs() >= stage3DeadlineMs() - 400) {
      markTruncated('stage2b');
      break;
    }
    const pfc = prefetchChunk();
    if (pfc && i % pfc === 0) {
      const reqs = survivors2a.slice(i, i + pfc).map((x) => ({ cand: x.cand, trials: 400, seed: stage2SeedB, collect: true }));
      if (templateBaselineCand && i + pfc >= survivors2a.length) reqs.push({ cand: templateBaselineCand, trials: 400, seed: stage2SeedB, collect: true });
      prefetch(reqs);
    }
    const item = survivors2a[i];
    const res = evaluate(item.cand, 400, stage2SeedB, true);
    r2b.push({ cand: item.cand, res, score: objectiveScalar(res, objective, constraints), domPath: res.topPaths[0]?.path || 'P', skKey: item.skKey });
  }
  if (templateBaselineCand) {
    const tplSig = candidateSignature(templateBaselineCand, pool, runRc);
    if (!r2b.some((x) => candidateSignature(x.cand, pool, runRc) === tplSig)) {
      const res = evaluate(templateBaselineCand, 400, stage2SeedB, true);
      const skKey = canonicalCompKey(templateBaselineCand.slots.map((s) => s.ship));
      r2b.push({ cand: cloneCandidate(templateBaselineCand), res, score: objectiveScalar(res, objective, constraints), domPath: res.topPaths[0]?.path || 'P', skKey });
    }
  }
  r2b.sort((a, b) => b.score - a.score || secRate(b.res) - secRate(a.res) || b.res.rates.bossReach - a.res.rates.bossReach);
  const floor2b = calcDiversityFloor(r2b[0]?.score, objective, 15, 1500);
  // Reserve 5 distinct skeleton slots + 1 top runner-up policy slot (e.g. flagship-protected vs default of #1 skeleton)
  let elites = selectDiverseTwoLevel(r2b, (x) => x.domPath, (x) => x.skKey, 6, 1, 1, floor2b, 5);
  // Wave 57 (B): whole-fleet equipment assignment starts of every elite (fleetAssignVariants): screened at 160 CRN trials (2A
  // seed), the best FLEET_ASSIGN.topK per elite re-run at 400 (2B seed, paired with the elite's own 2B run); the best paired
  // improvement at z >= FLEET_ASSIGN.zReplace replaces its elite as the Stage 3 start. Tried and not kept: re-selecting the
  // elites from the 2B field + variants (400-trial noise replaced 5 of 6 starts, worse on the fixture); adding the 2 largest
  // gains as extra elites next to their parents (benchmark equal to replacing -- bossS +0.12pp, bossA +0.04pp -- but on the live
  // 4-4 [914] bossA the parent's line, statistically tied, won the Stage 4 ranking sample over the better variant: A 50.7 / S
  // 37.0 instead of 52.2 / 40.6). Default on with the converging Stage 3 (no explicit maxMovesPerElite);
  // constraints.stage2FleetAssign true / false forces it.
  const faOn = constraints.stage2FleetAssign != null ? constraints.stage2FleetAssign === true : constraints.maxMovesPerElite == null;
  const faStats = { elites: 0, variants: 0, confirmed: 0, chosen: 0 };
  const sGuardOn = constraints.sGuard === true && objective === 'bossA'; // (Wave 57b)
  const sGuardStats = { blocked: 0, keys: new Set() }; // (greedy blocks: distinct steps in keys)
  if (faOn) {
    const faItems = [];
    for (let ei = 0; ei < elites.length; ei++) {
      const el = elites[ei];
      if (nowMs() >= stage3DeadlineMs() - 400) { markTruncated('stage2fa'); break; }
      const vars = fleetAssignVariants(el.cand, pool, { subs: !!features.hasEnemySubs, exJoint: features.exJoint, rulesGate, runRc });
      // Wave 61 (objective 'tp'): the variants rebuild the gear from role plans (DD modes, fleet-wide gun assignment) and drop the
      // transport gear -> restore the parent's TP rung, as Stage 3 does after a hull swap (live 5-6-1: a variant without any TP
      // gear replaced every geared start)
      if (tpCtx) for (const v of vars) injectTpGear(v.cand, pool, candTpStatic(el.cand, pool), tpCtxFor(v.cand));
      faStats.elites++;
      faStats.variants += vars.length;
      if (!vars.length) continue;
      const pfc = prefetchChunk();
      for (let i = 0; pfc && i < vars.length; i += pfc) prefetch(vars.slice(i, i + pfc).map((v) => ({ cand: v.cand, trials: FLEET_ASSIGN.screenTrials, seed: stage2SeedA, collect: true })));
      const scr = vars.map((v) => {
        const res = evaluate(v.cand, FLEET_ASSIGN.screenTrials, stage2SeedA, true);
        return { v, res, score: objectiveScalar(res, objective, constraints) };
      });
      scr.sort((a, b) => b.score - a.score || secRate(b.res) - secRate(a.res) || b.res.rates.bossReach - a.res.rates.bossReach);
      const top = scr.slice(0, FLEET_ASSIGN.topK);
      if (pfc) prefetch(top.map((x) => ({ cand: x.v.cand, trials: FLEET_ASSIGN.confirmTrials, seed: stage2SeedB, collect: true })));
      let best = null;
      for (const x of top) {
        const res = evaluate(x.v.cand, FLEET_ASSIGN.confirmTrials, stage2SeedB, true);
        const item = { cand: x.v.cand, res, score: objectiveScalar(res, objective, constraints), domPath: res.topPaths[0]?.path || 'P', skKey: el.skKey, fa: x.v.desc };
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
  widenStats.stage2b = addStatisticalTies(r2b, elites, tieKey, 1, -1.0, (x) => rosterKey(x.cand.slots.map((sl) => sl.ship)));
  if (trace) trace.stage2b = r2b.map((x) => trItem(x.cand, x.res, { kept: elites.includes(x), ...(reachRun ? { score: x.score } : {}) }));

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
  const crossSwap = constraints.stage3CrossSwap != null ? constraints.stage3CrossSwap === true : !!fixedShipsR;
  // Phase D (E1 v2): 'route' (flip one optimisable branch choice) exists only on maps with optimize:true choices
  const opEnabled = { flag: !lockOrder, equip: true, form: true, slotswap: true, xswap: crossSwap, nightAux: true, speed: true, swap: !fixedShipsR, order: !lockOrder, route: optChoiceNodes.length > 0 };
  // Phase L (design §5.4): 'lbas' operator (swap / retarget / recon) only in LBAS runs: auto -> all moves (~25% of the moves),
  // port / manual -> retarget only and only when the targets are not fixed (~7%); absent from OP_BASE otherwise (unchanged)
  if (lbasRun && (lbasRun.mode === 'auto' || !lbasRun.targetsFixed)) opEnabled.lbas = true;
  const OP_BASE = ['flag', 'equip', 'form', 'slotswap', 'xswap', 'nightAux', 'speed', 'route', 'swap', 'order', ...(opEnabled.lbas ? ['lbas'] : [])];
  const OP_KINDS = OP_BASE.filter((k) => opEnabled[k]);
  const STAT_KINDS = OP_BASE.filter((k) => (k !== 'xswap' || opEnabled.xswap) && (k !== 'route' || opEnabled.route));
  const NON_FLAG_OPS = OP_KINDS.filter((k) => k !== 'flag');
  const OP_WEIGHTS = lockOrder
    ? { flag: 0, equip: 0.40, form: 0.16, slotswap: 0.14, xswap: 0.16, nightAux: 0.10, speed: 0.04, swap: 0, order: 0 }
    : fixedShipsR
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
  let eliteRuns = 0; // (Wave 65b tests: one id per runElite invocation, for _trace.evaluated tags)
  const runElite = (eIdx, collectOpts = null) => {
    const eliteRun = ++eliteRuns;
    let moveTag = null; // (Wave 65b tests: set by a caller of tryMove, recorded with the evaluated move)
    const opStats = {};
    for (const k of [...STAT_KINDS, 'exslot']) opStats[k] = { tried: 0, screenPassed: 0, accepted: 0 };
    if (rulesGate) opStats.equipGate = { tried: 0, screenPassed: 0, accepted: 0 };
    let curCand = cloneCandidate(collectOpts ? collectOpts.cand : elites[eIdx].cand);
    // Wave 34 'reassign' move bookkeeping (gear allocation only: ship order / formations do not matter)
    const gearSig = (c) => c.slots.map((sl) => `${sl.ship.rosterId}[${sl.equipIds.join(',')}]`).sort().join('|');
    const eliteGearSig = gearSig(elites[eIdx].cand);
    let lastReassignSig = null;
    const localSeed = (stage3Seed + eIdx * 997) >>> 0;
    const confirmSeed = (localSeed ^ 0xabcdef01) >>> 0;
    let curEval = collectOpts ? collectOpts.eval : evaluate(curCand, stage3Trials, localSeed, true);
    if (!curEval) throw SPEC_ABORT;
    let movesTried = 0;
    let opKind = null;
    let opCap = Infinity;
    let opUsed = 0;
    let carry = 0;
    let passNo = 0;
    const freeExFilled = new Map(); // rosterId -> poolId of zero-step exSlot fills (to build the Stage 4 sibling)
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

    const touchTriedSigs = new Set(); // special-attack moves already tried on this elite (never re-run a rejected one)
    // Wave 56b: a move whose result was already tried against this same current candidate is not tried again (it would
    // repeat the same screen and only draw a fresh confirmation, and it used up the operator quota: a ship's later slots were
    // never reached); it costs no move. Cleared implicitly when a move is accepted (the current candidate changes).
    const triedFromCur = new Set();
    const seqStats = { screenExt: 0, screenExtPassed: 0, confirmExt: 0, confirmExtAccepted: 0, dupSkipped: 0 };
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
          return confirmCostTieBreak(curConf, nextConf, mKey, z, isCountT ? 0.02 : 0.01);
        }
        if (screenKind === 'bossATieBreak') {
          if ((nextConf.rates.bossS || 0) < (curConf.rates.bossS || 0)) return false;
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
          const pid = pickExPid(sl.ship, pool, getUsedPoolIds(next), exCtxOfCand(next, features, mapDef, hqLevel, gaugePhase, gaugeLeft), otherShipsOf(next, si));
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
          const sc = (e.id === TORP_SQD_LOOKOUT_ID ? 300 : 0)
            + (e.type2 === ETYPE.AA_GUN ? (120 + (e.aa || 0) * 10) * airW : 0)
            + (e.type2 === ETYPE.LOOKOUT ? 100 : 0)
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

    for (let pass = 0; pass < (collectOpts ? 1 : (convergeOn ? STAGE3_CONVERGE.maxPasses : 2)); pass++) {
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
          const nRe = EA.reassignCandidateByKind(next, pool, getUsedPoolIds(next), { ctx: seaCtxOfCand(next, mapDef, hqLevel, pool, gaugePhase, gaugeLeft) }); // (Wave 42: merged classes)
          if (nRe > 0 && tryMove(next, `同类装备重分配(${nRe}格)`)) improvedAny = true;
        }
      }
      // Wave 52 (geminireview §35-B): a whole AACI kit in one move (any ship type: battleship #4 / #6, generic #7 / #8, ship-specific
      // kits ...; aaciKitProposals) -- single-slot moves cannot cross the valley of a 2-3 piece kit. First move of the ship's
      // turn, only for the (<= 2) ships whose kit matters for the fleet and only on routes where anti-air matters.
      function* aaciKitMovesForShip(si) {
        if (!aaciOnFor(curCand)) return;
        const multi = aaciMultiFor(curCand);
        const props = aaciKitProposals(curCand, pool, !!features.exJoint, aaciAntiSub, aaciMemo.props, aaciLosCtx, multi ? { multi: true, subs: multi.subs } : null).filter((x) => x.si === si);
        const nm = (t) => (t == null ? '空' : t === 'X' ? '增设' : pool[t].name);
        for (const p of props) {
          const next = applyAaciKitToCand(curCand, si, p.kit, pool);
          const desc = `${curCand.slots[si].ship.name}对空CI#${p.kit.id}(${p.kit.changes.map((c) => `${c.pos === 'ex' ? '增设' : `格${c.pos + 1}`}→${nm(c.to)}`).join(',')})`;
          const ok = tryMove(next, desc);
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
            const d = m.dir > 0 ? injectTpGear(next, pool, m.target.tp, ctx) : removeTpGear(next, pool, m.target.tp, ctx);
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
      function* equipMovesForShip(si) {
        const s = curCand.slots[si].ship;
        yield* aaciKitMovesForShip(si); // (Wave 52)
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
              EA.permuteCandidatePlanes(next, pool, { subs: !!features.hasEnemySubs });
              const ok = tryMove(next, `${s.name}格${k + 1}→${pool[bestPid].name}`);
              if (ok) improvedAny = true;
              yield;
              if (ok) break;
            }
          }
        } else if (s.stype === STYPE.AV || s.stype === STYPE.CAV || s.stype === STYPE.BBV || isBB(s) || s.stype === STYPE.CA || s.stype === STYPE.CL) {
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
          if (features.hasEnemySubs && s.stype === STYPE.CL) {
            cats.push({ tag: '声呐', pred: (e) => e.type2 === ETYPE.SONAR, score: (e) => (e.asw || 0) * 10 });
          }
          // Installation boss: anti-installation gear may also take main-gun slots 1..2 of CL/CA (audit 2026-11-30: the generic
          // categories start at slot 3, so 4-3 神通改二 2nd rocket in slot 1, +2.8pp S, was never proposed)
          if (features.bossHasInstallation && [STYPE.CL, STYPE.CT, STYPE.CA, STYPE.CAV].includes(s.stype)) {
            for (let k = 0; k < Math.min(2, curCand.slots[si].equipIds.length); k++) {
              const curPid = curCand.slots[si].equipIds[k];
              const curEq = curPid != null ? pool[curPid] : null;
              const bestPid = findBestUnused(pool, getUsedPoolIds(curCand), s, isAntiInstallGear, antiInstallGearScore, k);
              if (bestPid < 0) break;
              if (curEq && isAntiInstallGear(curEq) && !(antiInstallGearScore(pool[bestPid]) > antiInstallGearScore(curEq))) continue; // Wave 34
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
          for (let k = Math.max(0, startK); k < curCand.slots[si].equipIds.length; k++) {
            const triedK = new Set();
            const slotCats = seaCross
              ? [{ tag: '水上机', pred: (e) => EA.SEAPLANE_TYPES.has(e.type2) && !isNightRecon(e), score: (e) => EA.seaplaneValue(s, k, e, seaCtxOfCand(curCand, mapDef, hqLevel, pool, gaugePhase, gaugeLeft)) }, ...cats.filter((c) => !['水侦', '水爆', '水战'].includes(c.tag))]
              : cats;
            for (const cat of slotCats) {
              const curPid = curCand.slots[si].equipIds[k];
              const curEq = curPid != null ? pool[curPid] : null;
              const bestPid = proposeCategoryPid(pool, getUsedPoolIds(curCand), s, cat, curEq, k); // Wave 34: + same-kind upgrade
              if (bestPid < 0) continue;
              if (seaCross) { if (triedK.has(bestPid)) continue; triedK.add(bestPid); }
              const next = cloneCandidate(curCand);
              next.slots[si].equipIds[k] = bestPid;
              // Wave 42 (§30.1 suggestion 2): a seaplane freed by the move moves on to the slot where it is worth most (exact
              // re-solve of the seaplane class, EA.reassignCandidateByKind), e.g. 伊勢 OS2U -> 瑞雲 hands the OS2U to 摩耶's recon slot
              let casc = 0;
              if (curEq && EA.stage3MergeClass(curEq) === 'sea') casc = EA.reassignCandidateByKind(next, pool, getUsedPoolIds(next), { kinds: new Set(['sea']), ctx: seaCtxOfCand(next, mapDef, hqLevel, pool, gaugePhase, gaugeLeft), reserved: [bestPid] });
              const ok = tryMove(next, `${s.name}格${k + 1}→${pool[bestPid].name}${casc > 0 ? '(+水上机顺延)' : ''}`);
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
            if (tryMove(next, `${s.name}切${cMode === 'TORP' ? '开幕雷鱼雷' : '适重炮夜战连击'}`)) improvedAny = true;
            yield;
          }
        } else if (s.stype === STYPE.SS || s.stype === STYPE.SSV) {
          // Wave 46 (geminireview §32): whole-ship sub loadouts (EA.subLoadout modes: auto / torpedoes only / midget first / CI by
          // two late torpedoes / amp tank first on installation maps), MC-judged like the CLT modes; SSV plane slots keep the
          // seaplane value of this candidate
          const nS = curCand.slots[si].equipIds.length;
          const seaCtxS = s.stype === STYPE.SSV ? seaCtxOfCand(curCand, mapDef, hqLevel, pool, gaugePhase, gaugeLeft) : null;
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
            }, { mode, bossInstall: !!features.bossHasInstallation, bossInstallMain: !!features.bossInstallMain, seaScore: seaCtxS ? (k, e) => EA.seaplaneValue(s, k, e, seaCtxS) : null });
            if (seenS.has(arrS.join(','))) continue;
            seenS.add(arrS.join(','));
            next.slots[si].equipIds = arrS;
            if (tryMove(next, `${s.name}切${MODE_ZH[mode]}${donorDesc}`)) improvedAny = true;
            yield;
          }
        } else if (s.stype === STYPE.DD || s.stype === STYPE.DE) {
          const modes = ['DA', 'TCI', 'MTR', 'TLR', 'TTL', 'TCI_LOOKOUT', 'AACI'];
          if (features.hasEnemySubs) modes.push('ASW', 'ASW_HYBRID', 'DA_SONAR');
          if (features.hasInstallation) modes.push('ANTI_INSTALL', 'ANTI_INSTALL_2');
          for (const mode of modes) {
            const next = cloneCandidate(curCand);
            if (!applyDDMode(next, si, pool, mode, features.exJoint)) continue;
            // Wave 56: 2 guns + sonar is only worth a trial when it gives opening ASW (engine canOASW on the new loadout)
            if (mode === 'DA_SONAR') {
              const nsl = next.slots[si];
              const probe = cloneShipForSortie({ ...s, equips: nsl.equipIds.map((p) => (p != null ? pool[p] : null)), exEquip: candExItem(nsl, pool, features.exJoint) }, false);
              if (!canOASW(probe)) continue;
            }
            if (tryMove(next, `${s.name}切${mode === 'DA_SONAR' ? '双炮单声呐' : mode}`)) improvedAny = true;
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
            const v = routeRadarVariants(curCand, pool, { donor: si, antiSub: !!(features.isPureASWMap || features.bossHasSubs) }).find((x) => !triedR.has(x.desc));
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
        const props = exSlotMoveList(curCand, si, pool, exCtxOfCand(curCand, features, mapDef, hqLevel, gaugePhase, gaugeLeft), dcOk);
        const doneKinds = new Set();
        for (const p of props) {
          if (doneKinds.has(p.kind)) continue;
          const next = applyExSlotMove(curCand, si, pool, p);
          if (!next) continue;
          const ok = tryMove(next, p.desc);
          if (ok) { improvedAny = true; doneKinds.add(p.kind); }
          yield;
        }
      }
      runRoundRobin(curCand.slots.map((_, si) => equipMovesForShip(si)), budgetLeft);
      endOp();

      // Op 3: Per-node formation fine-tuning on top 2 highest-retreat non-boss nodes (+ boss node if mixed subs)
      // Ship special attacks FIRST (review P2: placed last, the form quota was always spent by the hotspot / sub-boss loops):
      // order allows a touch but the boss formation does not -> try the touch formation at the boss; the order allows none
      // (e.g. after a ship swap / flagship move) -> try the best touch reorder. Each distinct move is tried once per elite.
      if (!features.isPureASWMap && features.bossNode) {
        const bn = features.bossNode;
        const touchForm = (forms) => (features.bossHasSubs && forms.includes(4) ? 4 : forms[0]); // Kongou vs a sub boss: 梯形
        const plan = describeTouchPlan(candShipsWithGear(curCand, pool, features.exJoint), { defaultFormation: curCand.defaultFormation, nodeFormations: curCand.nodeFormations, bossNode: bn });
        let next = null, desc = '';
        if (plan && !plan.bossOk) {
          const fm = touchForm(plan.formations);
          next = cloneCandidate(curCand);
          next.nodeFormations[bn] = fm;
          desc = `Boss(${bn})切${FORMATIONS[fm].name}(${plan.label})`;
        } else if (!plan && !lockOrder) { // Wave 26: no touch reorder under --lock-order
          const a = findTouchArrangements(candShipsWithGear(curCand, pool, features.exJoint), { flagshipTypes, ...(flagPred ? { flagPred } : {}) })[0];
          if (a) {
            next = cloneCandidate(curCand);
            next.slots = a.order.map((i) => next.slots[i]);
            const bossNow = next.nodeFormations[bn] || next.defaultFormation;
            const fm = a.formations.includes(bossNow) ? null : touchForm(a.formations);
            if (fm) next.nodeFormations[bn] = fm;
            desc = `排序启用${a.label}${fm ? `+Boss${FORMATIONS[fm].name}` : ''}`;
          }
        }
        if (next) {
          const sig = candidateSignature(next, pool, runRc) + JSON.stringify(next.nodeFormations);
          if (!touchTriedSigs.has(sig)) {
            touchTriedSigs.add(sig);
            if (tryMove(next, desc)) improvedAny = true;
          }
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
      for (const hs of hotspots) {
        const nodeDef = mapDef.nodes[hs.node];
        if (!nodeDef || nodeDef.type === 'boss') continue;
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
      beginOp('slotswap', restBudget);
      function* slotSwapMovesForShip(si) {
        const len = curCand.slots[si].equipIds.length;
        if (len < 2) return;
        const planes = curCand.slots[si].ship.slotPlanes || [];
        const shipIsCV = isCarrier(curCand.slots[si].ship);
        for (let a = 0; a < len; a++) {
          for (let b = a + 1; b < len; b++) {
            const slNow = curCand.slots[si];
            const pA = planes[a] || 0;
            const pB = planes[b] || 0;
            if (pA === pB) continue;
            const eqA = slNow.equipIds[a] != null ? pool[slNow.equipIds[a]] : null;
            const eqB = slNow.equipIds[b] != null ? pool[slNow.equipIds[b]] : null;
            const idA = eqA ? eqA.id : null;
            const idB = eqB ? eqB.id : null;
            if (idA === idB) continue;
            if (shipIsCV) {
              const airA = isAircraftEq(eqA);
              const airB = isAircraftEq(eqB);
              if (!airA && !airB) continue;
              if (!airA && pB > pA) continue;
              if (!airB && pA > pB) continue;
              if (!airA && pB > 12) continue;
              if (!airB && pA > 12) continue;
            }
            const next = cloneCandidate(curCand);
            const tmp = next.slots[si].equipIds[a];
            next.slots[si].equipIds[a] = next.slots[si].equipIds[b];
            next.slots[si].equipIds[b] = tmp;
            if (tryMove(next, `${slNow.ship.name}格${a + 1}↔格${b + 1}`)) improvedAny = true;
            yield;
          }
        }
      }
      runRoundRobin(curCand.slots.map((_, si) => slotSwapMovesForShip(si)), budgetLeft);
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
        const swapClass = (e) => {
          if (!e || isNoapEq(e) || isDamcon(e) || e.type2 === ETYPE.TURBINE) return null;
          if (isRadar(e)) return 'radar';
          if (EA.SEAPLANE_TYPES.has(e.type2)) return 'sea';
          if (e.type2 === ETYPE.SONAR || e.type2 === ETYPE.LARGE_SONAR) return 'sonar';
          return `t${e.type2}`;
        };
        const eqSig = (e) => `${e.id}.${e.lv || 0}.${e.alv || 0}`;
        const xsStat = (e) => (e.fp || 0) * 10 + (e.torp || 0) * 10 + (e.bomb || 0) * 10 + (e.aa || 0) * (e.type2 === ETYPE.FIGHTER ? 10 : 3)
          + (e.asw || 0) * 6 + (e.los || 0) * 5 + (e.acc || 0) * 5 + (e.lv || 0) * 3 + (e.alv || 0) * 6;
        // role weight: flagship +0.5, ships that are rarely 大破 matter more (curEval is deterministic)
        const roleW = (i) => (i === 0 ? 0.5 : 0) + 1 - ((curEval.fleetSummary.ships[i] && curEval.fleetSummary.ships[i].taihaRate) || 0) / 100;
        const xswapPriority = (i, j, k, l, ea, eb) => {
          const A = curCand.slots[i].ship, Bs = curCand.slots[j].ship;
          if (ea.type2 !== eb.type2 && EA.SEAPLANE_TYPES.has(ea.type2)) {
            const seaCtxC = seaCtxOfCand(curCand, mapDef, hqLevel, pool, gaugePhase, gaugeLeft);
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
          { tag: '探照灯', pred: (e) => e.type2 === ETYPE.SEARCHLIGHT || e.type2 === ETYPE.LARGE_SEARCHLIGHT, shipPred: (s) => [STYPE.CL, STYPE.CA, STYPE.BB, STYPE.FBB, STYPE.DD].includes(s.stype), avoidFlagship: true },
          { tag: '见张员', pred: (e) => e.type2 === ETYPE.LOOKOUT, shipPred: (s) => [STYPE.DD, STYPE.CL, STYPE.CLT].includes(s.stype), avoidFlagship: false },
        ];
        for (const aux of nightAuxSpecs) {
          if (!budgetLeft()) break;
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
        if (!features.bossHasSubs) {
          for (let si = 0; si < curCand.slots.length; si++) {
            if (!budgetLeft()) break;
            const shipNow = curCand.slots[si].ship;
            if (!isCarrier(shipNow)) continue;
            const next = cloneCandidate(curCand);
            if (!applyNightCarrierConfig(next, si, pool)) continue;
            if (tryMove(next, `夜战空母:${shipNow.name}换装夜间作战航空要员/夜战机`)) improvedAny = true;
          }
        }
      }
      endOp();

      // Op 6: speed — 全队高速 (10) on speed-checking maps and 高速+ (15) on Fast+-checking maps
      beginOp('speed', restBudget);
      if (features.checksSpeed && (curEval.fleetSummary.minSpeed || 10) < 10 && budgetLeft()) {
        const next = cloneCandidate(curCand);
        if (tryUpgradeFleetToSpeed(next, pool, 10, features.exJoint)) {
          if (tryMove(next, '全队提速至高速')) improvedAny = true;
        }
      }
      if (features.checksFastPlus && curEval.fleetSummary.minSpeed < 15 && budgetLeft()) {
        const next = cloneCandidate(curCand);
        if (tryUpgradeFleetToFastPlus(next, pool, features.exJoint)) {
          if (tryMove(next, '全队提速至高速+')) improvedAny = true;
        }
      }
      // Wave 62 (audit62 O4): 全队最速 (20) on maps whose routes read c.fastest
      if (features.checksFastest && curEval.fleetSummary.minSpeed < 20 && budgetLeft()) {
        const next = cloneCandidate(curCand);
        if (tryUpgradeFleetToSpeed(next, pool, 20, features.exJoint)) {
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
              lbx({ routeChoices: rcNew, candRouteChoices: next.routeChoices, gaugePhase, ...glOpt, assumeHqSub, formation: curCand.defaultFormation }, curCand.lbas || null),
              curCand.label, equipRules);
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
            ? sameBk.ships.filter((s) => !curShipKeys.has(shipIdentityKey(s))).slice(0, 2)
            : [];
          // Wave 39 (cost objectives): + up to 2 cheaper-to-repair hulls of the bucket (taiha-free, then chuuha-free)
          const sameAlts = cheapRepair && sameBk
            ? [...sameAlts0, ...cheapRepair(sameBk.ships, curShip, new Set([...curShipKeys, ...sameAlts0.map(shipIdentityKey)]))]
            : sameAlts0;
          if (trace && sameAlts.length > sameAlts0.length) trace.op7CheapAlts = (trace.op7CheapAlts || 0) + sameAlts.length - sameAlts0.length; // (diagnostics)
          for (const alt of sameAlts) {
            if (curCand.slots.some((sl) => shipIdentityKey(sl.ship) === shipIdentityKey(alt))) continue;
            if (fleetLimitPred && !fleetLimitPred(curCand.slots.map((sl, i) => (i === si ? alt : sl.ship)))) continue; // Phase L
            const next = cloneCandidate(curCand);
            next.slots[si].ship = alt;
            equipSingleShipFromPool(next, si, pool, mapDef, hqLevel, features, gaugePhase, equipRules, gaugeLeft);
            if (tpCtx) injectTpGear(next, pool, candTpStatic(curCand, pool), tpCtxFor(next)); // (Wave 61: keep the fleet's TP rung)
            const ok = tryMove(next, `换人:${curShip.name}→${alt.name}`);
            if (ok) improvedAny = true;
            yield;
            if (ok && convergeOn) yield* relookAfterSwap(si); // (Wave 57 A3)
            if (ok) break;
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
            const next = cloneCandidate(curCand);
            next.slots[si].ship = alt;
            equipSingleShipFromPool(next, si, pool, mapDef, hqLevel, features, gaugePhase, equipRules, gaugeLeft);
            if (tpCtx) injectTpGear(next, pool, candTpStatic(curCand, pool), tpCtxFor(next)); // (Wave 61: keep the fleet's TP rung)
            const ok = tryMove(next, `跨舰种:${curShipAfter.name}→${alt.name}`);
            if (ok) improvedAny = true;
            yield;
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
        for (let a = 1; a < curCand.slots.length - 1; a++) {
          for (let b = a + 1; b < curCand.slots.length; b++) {
            if (!budgetLeft()) break;
            if (curCand.slots[a].ship.stype === curCand.slots[b].ship.stype && b !== curCand.slots.length - 1) continue;
            const next = cloneCandidate(curCand);
            const tmp = next.slots[a]; next.slots[a] = next.slots[b]; next.slots[b] = tmp;
            if (tryMove(next, `顺位${next.slots[a].ship.name}↔${next.slots[b].ship.name}`)) improvedAny = true;
          }
        }
        endOp();
      }

      if (!improvedAny && (!convergeOn || collectOpts || movesTried === triedAtPassStart || !dedupOn)) { if (convergeOn && !stopFlag) stopFlag = 'converged'; break; }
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
  const raceElite = (eIdx, eliteBudget = Infinity, optional = false, resume = null) => {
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
    const maxP = convergeOn ? STAGE3_CONVERGE.raceMaxPasses : RACE.maxPasses;
    let stopped = 'maxPasses';
    let pNext = rsm.p || 0;
    for (let p = rsm.p || 0; p < maxP; p++) {
      pNext = p;
      const cost = racePassCost(lastMoves);
      // planned sortie caps (like maxMovesPerElite), not wall-clock cuts (Wave 57, converging: this elite's own share only)
      if (convergeOn ? raceSorties - startSorties + cost > eliteBudget
        : (raceSorties >= RACE.sortieBudget || raceSorties - startSorties + cost > eliteBudget * 1.25)) { stopped = 'budget'; break; }
      // review P1: start a pass only if it fits before the Stage 3 deadline (a pass can exceed the whole Stage 4 reserve)
      if (nowMs() + cost * estMsPerSortie() * 1.15 >= stage3DeadlineMs()) { markTruncated(optional ? 'stage3_race' : 'stage3'); stopped = 'deadline'; break; }
      stopped = 'converged'; // (every other exit of this pass: nothing accepted)
      const sA = (base ^ Math.imul(p + 1, 0x01000193)) >>> 0;
      const sB = (sA ^ 0x7f4a7c15) >>> 0;
      const sC = (sA ^ 0x2545f491) >>> 0;
      const [curA] = raceEval([{ cand: cur, trials: RACE.nA, seed: sA }]);
      const collectReq = { cand: cur, eval: curA, cap: RACE.collectCap, moves: [] };
      const raw = runElite(eIdx, collectReq);
      if (st.equipGate) st.equipGate.tried += collectReq.gateRejected || 0;
      const seenK = new Set([raceKey(cur)]);
      const moves = [];
      for (const m of raw) {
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
      const scoredA = moves.map((m, i) => {
        if (st[m.op]) st[m.op].tried++;
        const sc = raceScore(curA, evA[i]);
        return { m, d: sc ? sc.d : -Infinity, z: sc ? sc.z : -Infinity };
      }).filter((x) => x.d > 0 && x.z >= RACE.zA).sort((a, b) => b.z - a.z || b.d - a.d).slice(0, RACE.k);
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
      const tr = (trace.race = trace.race || []);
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
    const n = elites.length;
    const out = new Array(n).fill(null);
    const cutAt = (eIdx) => { markTruncated(optional ? 'stage3_race' : 'stage3'); return eIdx; };
    if (!convergeOn) {
      for (let eIdx = 0; eIdx < n; eIdx++) {
        if (nowMs() >= stage3DeadlineMs()) { cutAt(eIdx); break; }
        out[eIdx] = raceElite(eIdx, (RACE.sortieBudget - raceSorties) / (n - eIdx), optional);
      }
      return out;
    }
    const phase0 = raceSorties;
    const order = elites.map((_, i) => i).sort((a, b) => (elites[b].score ?? 0) - (elites[a].score ?? 0) || a - b);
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
    return out;
  };

  const eliteOut = new Array(elites.length).fill(null);
  const commitElite = (eIdx, r) => {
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
    if (!mcPool) commitElite(eIdx, runElite(eIdx));
    else pend.push(eIdx);
  }
  // initial evaluations of all pending elites in one batch (otherwise round 1 only discovers them)
  if (pend.length) prefetch(pend.map((eIdx) => ({ cand: elites[eIdx].cand, trials: stage3Trials, seed: (stage3Seed + eIdx * 997) >>> 0, collect: true })));
  while (pend.length) {
    if (!mcPool) { // pool dropped mid-way: finish the remaining elites sequentially (identical results)
      for (const eIdx of pend) commitElite(eIdx, runElite(eIdx));
      break;
    }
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
    prefetch(reqs);
    pend = still;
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
  // constraints, and under --lock-order keep the input order
  let droppedAtStage4 = 0;
  if (compiled || lockOrder) {
    const lockKey = lockOrder ? fixedShipsR.map((s) => s.rosterId).join(',') : null;
    for (let i = finalPool.length - 1; i >= 0; i--) {
      const shipsI = finalPool[i].slots.map((sl) => sl.ship);
      const okC = !compiled || FC.fleetSatisfies(shipsI, compiled).ok;
      const okL = !lockKey || shipsI.map((s) => s.rosterId).join(',') === lockKey;
      if (!okC || !okL) { finalPool.splice(i, 1); droppedAtStage4++; }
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
  const collectRank = flagSweepSet.size > 0 || objective === 'bossA';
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
  // A flagship-sweep rotation must beat its source elite on the paired Pass A sample (z >= 1.0) to rank above it; otherwise it is
  // placed just below the source, so near-ties do not flip the flagship on noise (4-3: a BB-flagship rotation with -10pp reach).
  if (collectRank) {
    const src = rankedAll.find((x) => x.cand === optimizedElites[0].cand);
    if (src && src.rkEval.trialMetrics) {
      const key = OBJ.metricKeyOf(objective);
      for (const x of rankedAll) {
        if (!flagSweepSet.has(x.cand) || !x.rkEval.trialMetrics) continue;
        const z = rs
          ? pairedLinearizedCostPerS(costArrOf(src.rkEval), src.rkEval.trialMetrics[rs.key], costArrOf(x.rkEval), x.rkEval.trialMetrics[rs.key]).z
          : pairedCompare(src.rkEval.trialMetrics[key], x.rkEval.trialMetrics[key], true).z;
        if (!(z >= 1.0) && x.rankScore >= src.rankScore) {
          x.rankScore = src.rankScore - 1e-6;
          flagSweepDemoted++;
        }
      }
    }
  }
  rankedAll.sort((a, b) => b.rankScore - a.rankScore || b.rankReach - a.rankReach);
  // Wave 54 (geminireview §36 B): bossA objective -> a plan right below another one moves up when, on the paired ranking
  // sample, its boss A is tied (bossATied) and its boss S is higher with z >= 1.96 (an
  // A-tied but S-dominated plan, e.g. one keeping a useless AACI loadout, no longer ranks above it). Adjacent swaps, repeated
  // until stable (at most n passes).
  let sDominanceSwaps = 0;
  if (objective === 'bossA' && rankedAll.every((x) => x.rkEval.trialMetrics)) {
    for (let pass = 0; pass < rankedAll.length; pass++) {
      let swapped = false;
      for (let i = 0; i + 1 < rankedAll.length; i++) {
        if (bossSDominates(rankedAll[i].rkEval, rankedAll[i + 1].rkEval)) {
          [rankedAll[i], rankedAll[i + 1]] = [rankedAll[i + 1], rankedAll[i]];
          swapped = true;
          sDominanceSwaps++;
        }
      }
      if (!swapped) break;
    }
  }
  // TOP filler filter (P3): drop candidates that never reach the boss or reach it < 30% as often as Pass A #1
  const lowReach = (reach, top1Reach) => reach === 0 || reach < top1Reach * 0.3;
  const top1ReachA = rankedAll.length ? rankedAll[0].lowVal : 0;
  const rankedKept = rankedAll.filter((x, i) => i === 0 || !lowReach(x.lowVal, top1ReachA));
  if (trace) {
    trace.stage3 = optimizedElites.map((x) => trItem(x.cand, x.res, { moves: x.cand.moves.slice() }));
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
    max: 6,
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
      const t1 = top[0]._deep;
      for (let i = 1; i < top.length; i++) {
        const di = top[i]._deep;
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
  const sTiePromoted = (tA, tB) => tB.rates.bossS > tA.rates.bossS && bossATied(tA, tB);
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
        if (!bossSDominates(t1, di)) continue;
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
  const buildCountParetoAlt = () => {
    const pk = OBJ.metricKeyOf(objective);
    const t1Cand = top[0]._cand;
    const t1Rank = rankedAll.find((x) => x.cand === t1Cand);
    let best = null;
    if (t1Rank) {
      const floorN = OBJ.countMean(t1Rank.rkEval, objective) * (1 - paretoGapPct / 100);
      for (const x of rankedKept) {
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
    const promoted = !!(reorderedByTiebreak && reorderedByTiebreak.promoted);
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
      const t1Rank = rankedAll.find((x) => x.cand === t1Cand);
      let best = null;
      if (t1Rank) {
        const s1 = t1Rank.rkEval.rates.bossS;
        for (const x of rankedKept) {
          const c = x.rkEval.avgCost.costPerBossS;
          if (c == null || x.rkEval.rates.bossS < s1 - paretoGapPct) continue;
          if (!best || c < best.rkEval.avgCost.costPerBossS) best = x;
        }
      }
      if (!best) {
        paretoAlt = { skipped: '排序样本中没有 S 胜率 > 0 的候选', gapPct: paretoGapPct };
      } else if (best.cand === t1Cand) {
        paretoAlt = { sameAsTop1: true, gapPct: paretoGapPct };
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
          const promoted = !!(reorderedByTiebreak && reorderedByTiebreak.promoted);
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
          };
        }
      }
    }
  }
  // Wave 36: --compare-sparkle / --pareto are cut after the TOP entries were built -> add the mild note to every entry so the
  // per-plan warnings match truncatedStages (no-op without such a cut)
  const lateCut = truncatedStages.filter((t) => t === 'sparkle_compare' || t === 'pareto');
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
  const costTieHint = (top.length >= 2 && !isCostCount && objective !== 'costPerS' && !tpObj) ? costTieHintOf(top, vsKey, paretoOn) : null;
  top.forEach((x) => { delete x._trialMetrics; delete x._deep; delete x._cand; delete x._seed; });

  return {
    mode: 'global',
    mapId,
    seed,
    objective,
    condUsed: condOverride == null ? 'snapshot' : condOverride,
    ...(gaugeLeft != null ? { gaugePhase, gaugeLeft } : {}), // Wave 33d (only when the run set gaugeLeft)
    elapsedMs: nowMs() - tStart,
    truncatedByWallClock,
    stats: {
      rawSkeletons: rawSkeletons.length,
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
      widenedByStatTies: widenStats,
      stage4PoolSize: s4Cands.length,
      stage4FlagSweep: flagSweepAdded,
      stage4FlagSweepDemoted: flagSweepDemoted,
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
    },
    reorderedByTiebreak,
    // Phase L (L45 contract; only in LBAS runs): the mode and the Stage-0L default squadrons
    ...(lbasRun ? { lbasMode: lbasRun.mode, lbas: { mode: lbasRun.mode, release: lbasRun.release, default: LP.describe(lbasCtx, defaultLbas, null), warnings: lbasCtx.warnings.slice() } } : {}),
    // Wave 27 (only present when used)
    ...(costOpts.info ? { costModel: costOpts.info } : {}),
    // Wave 28 (only present for count objectives)
    ...(metricTargets ? { metricTargets, metricTargetsText: OBJ.targetSpecText(metricTargets, mapDef) } : {}),
    ...(sparkleCompareSkipped ? { sparkleCompareSkipped } : {}),
    ...(paretoAlt !== undefined ? { paretoAlt } : {}),
    ...(costTieHint ? { costTieHint } : {}), // Wave 65 (only when #2 is tied with #1 and >= 10 % cheaper per objective unit)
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
function applyNightCarrierConfig(cand, si, pool) {
  const sl = cand.slots[si];
  const s = sl.ship;
  if (!isCarrier(s)) return false;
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

// Wave 35: Stage 3 ex-slot move proposals for ship si of `cand` (joint ex mode, opened ex slot). Pure (tests): returns
// [{ kind, desc, baseSig, exPid, edits: [[k, pid]] }] in a deterministic order (pool index / slot order):
//  (i) 'replace': the best free allowed item of each other kind / a strictly better one of the current kind (EA.exSlotScore;
//      damecon only when dcOk), top 3 kinds; (ii) 'toEx': an ex-capable main item moves to the ex slot, its main slot is
//      refilled with the best free item of the slot's usual kinds (refillKindsFor, up to 2 per slot); (iii) 'swap': ex <-> main
//      item (or ex item -> an empty main slot, the ex slot refilled by pickExPid) on the same ship.
function exSlotMoveList(cand, si, pool, ctx = {}, dcOk = false) {
  const sl = cand.slots[si];
  const s = sl.ship;
  if (!EA.exSlotOpened(s) || (s.exEquip && s.exEquip.id && !pool.some((e) => e.id === s.exEquip.id))) return [];
  const baseSig = `${sl.equipIds.join(',')}|${sl.exEquipPoolId ?? ''}`;
  const out = [];
  const used0 = getUsedPoolIds(cand);
  const exPid = sl.exEquipPoolId;
  const cur = exPid != null ? pool[exPid] : null;
  // (i)
  const curSc = cur ? EA.exSlotScore(s, cur, ctx) : -Infinity;
  const bestByType = new Map();
  for (let pid = 0; pid < pool.length; pid++) {
    if (used0.has(pid)) continue;
    const e = pool[pid];
    if (!EA.exItemAllowed(s, e, ctx)) continue;
    const dc = EA.isDamconItem(e);
    if (dc && !dcOk) continue;
    const sc = dc ? (e.id === DAMCON_IDS.GODDESS ? 2 : 1) : EA.exSlotScore(s, e, ctx);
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
        const nPid = pickExPid(s, pool, used0, ctx, otherShipsOf(cand, si));
        out.push({ kind: 'swap', desc: `${s.name}补强${cur.name}→格${k + 1}${nPid != null ? `, 补强→${pool[nPid].name}` : ''}`, baseSig, exPid: nPid, edits: [[k, exPid]] });
      }
    }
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
  for (let pid = 0; pid < pool.length; pid++) {
    if (usedSet.has(pid)) continue;
    const e = pool[pid];
    if (!canEquipInSlot(ship, e, slotK) || !pred(e)) continue;
    if (fitMemo) {
      let v = fitMemo.get(e.type2);
      if (v === undefined) { v = EA.slotsFitAdd(ship, fitIds, e, (p) => pool[p]); fitMemo.set(e.type2, v); }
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

function applyDDMode(cand, slotIdx, pool, mode, exJoint = false) {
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

  if (mode === 'DA') {
    for (let k = 0; k < Math.min(2, count); k++) take((e) => e.type2 === ETYPE.SMALL_GUN, (e) => (e.fp || 0) * 10 + (e.aa || 0) * 4 + (e.acc || 0) * 5 + (e.lv || 0) * 3);
    if (count >= 3) take((e) => e.type2 === ETYPE.SMALL_RADAR, (e) => (e.los || 0) * 10 + (e.acc || 0) * 5 + (e.aa || 0) * 3);
  } else if (mode === 'TCI') {
    if (count < 2) return false;
    for (let k = 0; k < count; k++) take((e) => e.type2 === ETYPE.TORPEDO, (e) => (e.torp || 0) * 10 + (e.lv || 0) * 3);
    if (picked.length < 2) return false;
  } else if (mode === 'MTR') {
    if (count < 3) return false;
    const g = take((e) => e.type2 === ETYPE.SMALL_GUN, (e) => (e.id === GUN_D3_ID ? 500 : e.id === GUN_D2_ID ? 350 : 0) + (e.fp || 0) * 10 + (e.acc || 0) * 5);
    const t = take((e) => e.type2 === ETYPE.TORPEDO, (e) => (e.torp || 0) * 10 + (e.lv || 0) * 3);
    const r = take((e) => e.type2 === ETYPE.SMALL_RADAR && (e.los || 0) >= 5, (e) => (e.acc || 0) * 10 + (e.los || 0) * 6);
    if (g < 0 || t < 0 || r < 0) return false;
  } else if (mode === 'TLR') {
    // 魚見電 (Torp + Lookout + Surface Radar los>=5)
    if (count < 3) return false;
    const t = take((e) => e.type2 === ETYPE.TORPEDO, (e) => (e.torp || 0) * 10 + (e.lv || 0) * 3);
    const l = takeOrEx((e) => e.type2 === ETYPE.LOOKOUT, (e) => e.type2 === ETYPE.LOOKOUT, (e) => (e.id === TORP_SQD_LOOKOUT_ID ? 300 : 150) + (e.acc || 0) * 5);
    const r = take((e) => e.type2 === ETYPE.SMALL_RADAR && (e.los || 0) >= 5, (e) => (e.acc || 0) * 10 + (e.los || 0) * 6);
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
  legalizeCandSlot(sl, pool, { used });
  if ((restricted || count >= 4) && sl.equipIds.some((p) => p == null)) {
    const out = EA.fillEmptySlots(s, sl.equipIds, (p) => pool[p], (pred, sc) => {
      const fitIds = restricted ? sl.equipIds : undefined;
      const pid = findBestUnused(pool, used, s, pred, sc, undefined, fitIds);
      if (pid >= 0) used.add(pid);
      return pid >= 0 ? pid : null;
    }, { antiSub: mode === 'ASW' || mode === 'ASW_HYBRID' || mode === 'DA_SONAR', antiInstall: mode === 'ANTI_INSTALL' || mode === 'ANTI_INSTALL_2', exItem: sl.exEquipPoolId != null ? pool[sl.exEquipPoolId] : null });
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
const FA_GUN_T2 = [ETYPE.SMALL_GUN, ETYPE.MEDIUM_GUN, ETYPE.LARGE_GUN];
const isAttackPlaneEq = (e) => !!e && (e.type2 === ETYPE.TORP_BOMBER || e.type2 === ETYPE.DIVE_BOMBER) && !isNoapEq(e) && !isNightPlaneEq(e);
const isDayFighterEq = (e) => !!e && e.type2 === ETYPE.FIGHTER && !isNightPlaneEq(e);
// carrier: one fighter less (delta -1: the weakest fighter -> the best free attack plane) or more (+1: the weakest attack plane
// -> the best free fighter; at least one attack plane stays). false = no such change.
function shiftCarrierFighters(cand, si, pool, delta, subs = false) {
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
  EA.permuteCandidatePlanes(cand, pool, { subs: !!subs });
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
// opts: { subs (map has enemy submarines), exJoint, rulesGate(cand), runRc, maxCombos, maxDeviate }
// -> [{ cand, desc }] (signatures distinct from the parent and from each other)
function fleetAssignVariants(parent, pool, opts = {}) {
  const exJoint = !!opts.exJoint;
  const subs = !!opts.subs;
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
      if (subs) {
        list.push({ desc: `${s.name}双炮电探`, apply: (c) => applyDDMode(c, si, pool, 'DA', exJoint) });
        list.push({ desc: `${s.name}双炮单声呐`, needOasw: true, apply: (c) => applyDDMode(c, si, pool, 'DA_SONAR', exJoint) });
        list.push({ desc: `${s.name}声呐爆雷炮`, apply: (c) => applyDDMode(c, si, pool, 'ASW_HYBRID', exJoint) });
      }
    } else if (isCarrier(s)) {
      list.push({ desc: `${s.name}舰战-1`, apply: (c) => shiftCarrierFighters(c, si, pool, -1, subs) });
      list.push({ desc: `${s.name}舰战+1`, apply: (c) => shiftCarrierFighters(c, si, pool, +1, subs) });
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
  for (const combo of combos) {
    if (out.length >= maxCombos) break;
    const c = cloneCandidate(parent);
    if (!combo.every((p) => p.apply(c))) continue;
    const nGun = fleetGunAssignment(c, pool, exJoint);
    if (subs) oaswRepairCandidate(c, pool, exJoint);
    if (!legalizeCandidateSlots(c, pool)) continue;
    if (combo.some((p) => p.needOasw && !oaswOf(c, p.si))) continue;
    if (opts.rulesGate && !opts.rulesGate(c)) continue;
    const sig = candidateSignature(c, pool, opts.runRc);
    if (seen.has(sig)) continue;
    seen.add(sig);
    const desc = [...combo.map((p) => p.desc), ...(nGun ? ['主炮整队重分配'] : [])].join(',') || '整队重分配';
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
function repairProfile(s, tr) {
  const maxHp = s.maxHp || 15;
  const mins = (hp) => calcRepairSeconds({ ...s, maxHp, hp }) / 60;
  const tC = mins(Math.floor(maxHp * 0.5));
  const tT = mins(Math.floor(maxHp * 0.25));
  const T = tr.thresholdMinutes;
  const cost = (t) => (t > T ? tr.bucketCost : t * tr.perMinute);
  return { tC, tT, proxy: cost(tC) + cost(tT), chuuhaFree: tC <= T, taihaFree: tT <= T };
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

function fleetStaticPower(ships, isPureASWMap, aswCtx = null) {
  return ships.reduce((sum, s) => sum + shipScore(s, isPureASWMap, aswCtx), 0);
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
  aaciKitProposals, applyAaciKitToCand, AACI_KIT_MIN_GAIN, // Wave 52
  describeTruncation, // Wave 36
  templateBaselineCutText,
  TRUNCATION_STAGE_ZH,
  OPTIONAL_TRUNCATION_STAGES,
  applyNightCarrierConfig,
  addStatisticalTies,
  tryUpgradeFleetToSpeed,
  analyzeMapFeatures,
  targetPathFeatures, // Wave 53
  rescueBelowCutoff, SHORTSIM_RESCUE_MAX, bossATied, bossSDominates, confirmBossSTieBreak, // Wave 54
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
  sGuardBlocks, SGUARD_MARGIN, // Wave 57b
  proposeCategoryPid, // Wave 34
  exSlotMoveList, applyExSlotMove, refillKindsFor, pickExPid, candExItem, exCtxOfCand, rebuildTemplateSlots, // Wave 35 (tests)
  equipSingleShipFromPool, // Wave 34 (tests)
  legalizeCandSlot, legalizeCandidateSlots, // Wave 51 (tests)
  candTpStatic, injectTpGear, removeTpGear, // Wave 61 (tests)
  auxKeepSlots, auxModeCandidate, candLoSShort, equipSingleShipFromPoolCore, costTieHintOf, COST_TIE_HINT_PCT, injectRoutingRadar, // Wave 65 (tests)
  routeRadarVariants, auxStage3Modes, slotIsRadarShip, RADAR_MOVES_PER_TURN, // Wave 65b (tests)
};
