'use strict';

// Phase D (D0): routing toolkit shared by src/data/maps.js and the map modules in src/data/maps_phaseD/<baseMapId>.js.
// fleetCounts / prob were moved here verbatim from maps.js (maps.js re-exports fleetCounts); everything else is new:
//   * E3 named-ship groups (ROUTE_SHIP_GROUPS, by masterId over the api_start2 api_aftershipid remodel chain, never by name),
//     exposed on fleetCounts() as c.has(key) / c.count(keys) / c.flagshipIs(key);
//   * E4 landing-craft counts (c.daihatsuShips with a per-map whitelist, c.drumDaihatsuSum);
//   * E1 / E2 route context (routeCtx fallback, makeRouteCtx, resolveRouteChoices validation of player-chosen branches).
// None of this touches Math.random: adding / extracting it does not change the RNG draw order of any existing map.

const fs = require('fs');
const path = require('path');
const { STYPE, ETYPE } = require('../engine/constants');

const DATA_DIR = path.join(__dirname, '../../data');

// ---- E4: landing craft (大発系) whitelists -------------------------------------------------------------------------
// Default = the wikiwiki 5-4 list: 大発動艇 (68), 大発動艇(八九式中戦車&陸戦隊) (166), 特二式内火艇 (167), 特大発動艇 (193).
// Maps pass their own list via fleetCounts(fleet, { daihatsuWhitelist }) and declare the same list as mapDef.daihatsuWhitelist
// (the optimizer reads that field for its routing upper bound / proxy fleet / gear injection).
const DAIHATSU_ROUTE_IDS_BASIC = Object.freeze([68, 166, 167, 193]);
// Every api_start2 item of type2 24 (上陸用舟艇) or 46 (特型内火艇) as of 2026-11 (for map modules building their whitelist).
const DAIHATSU_ROUTE_IDS_ALL = Object.freeze([68, 166, 167, 193, 230, 355, 408, 409, 436, 449, 482, 494, 495, 514, 525, 526, 576]);
const DEFAULT_DAIHATSU_SET = new Set(DAIHATSU_ROUTE_IDS_BASIC);
// Phase D3: landing craft that raise special resource-node yields (en.kancollewiki World 7/7-4 「Special Resource Nodes Gain
// Modifiers / Type 1」 group A: 大発 68, 八九式 166, 特二式内火艇 167, 特大発 193, 装甲艇(AB艇) 408, 武装大発 409, II号 436,
// 一式砲戦車 449, 特四式 525 / 改 526, R35 576; group C = 11連隊 230, M4A1 DD 355, III号 482 / J型 514, チハ 494 / 改 495 give 0).
// ww only spells out the 11連隊 (and for 7-4 the M4A1 DD) exclusion, consistent with this list.
const LANDING_CRAFT_RESOURCE_IDS = Object.freeze([68, 166, 167, 193, 408, 409, 436, 449, 525, 526, 576]);
const whitelistCache = new WeakMap();
function toIdSet(list) {
  if (!list) return DEFAULT_DAIHATSU_SET;
  if (list instanceof Set) return list;
  let s = whitelistCache.get(list);
  if (!s) { s = new Set(list.map(Number)); whitelistCache.set(list, s); }
  return s;
}

// ---- E3: named-ship / ship-class route groups ---------------------------------------------------------------------
// spec fields (any combination, union): starts = master ids whose forward remodel closure (api_aftershipid, cycles included)
// forms the group; ids = explicit master ids, matched EXACTLY (no remodel closure: a key with only `ids` is a remodel-exact
// group such as 長門改二 = 541 alone, not 長門 / 長門改); ctypes = api_ctype values. Keys are the names used by the map rules
// (c.has('羽黒')); matching is always by masterId.
//   大鷹型 starts at 大鷹 / 雲鷹 / 神鷹 (526 / 884 / 534): their pre-remodels 春日丸 (521) / 八幡丸 (522) are 春日丸級 (ctype 75),
//   not 大鷹型 (ctype 76), and are deliberately excluded (a map module can re-register the group if a wiki says otherwise).
//   翔鶴 / 瑞鶴 include 改二甲 (CVB 466 / 467), which loop back to 改二 in api_aftershipid.
const ROUTE_SHIP_GROUP_SPECS = {
  '羽黒': { starts: [65] },
  '足柄': { starts: [64] },
  '妙高': { starts: [62] },
  '高雄': { starts: [66] },
  '神風': { starts: [471] },           // the single ship 神風, not 神風型
  '祥鳳': { starts: [74] },
  '夕張': { starts: [115] },
  '翔鶴': { starts: [110] },
  '瑞鶴': { starts: [111] },
  '大鷹型': { starts: [526, 884, 534] }, // 大鷹 / 雲鷹 / 神鷹 (+ 改 / 改二)
  'あきつ丸': { starts: [161] },
  // Phase L (6-4, ww 中部海域/6-4 ルート分岐 2019/10/16; design_lbas §4.3):
  '秋津洲': { starts: [445] },          // 秋津洲 445 -> 秋津洲改 450 (any remodel; A / E rules)
  '如月': { starts: [2] },              // 如月 2 -> 改 255 -> 改二 435 (any remodel; E rule)
  '長門改二': { ids: [541] },           // remodel-exact: START pair exception 「長門改二と陸奥改二のペアを除く」 (not 長門 80 / 改 275)
  '陸奥改二': { ids: [573] },           // remodel-exact (not 陸奥 81 / 改 276)
};
const groupSetCache = new Map(); // key -> Set<masterId>

let shipMasterCache = null;
function loadShipMasterForGroups() {
  if (shipMasterCache) return shipMasterCache;
  const byId = new Map();
  const p = path.join(DATA_DIR, 'api_start2.json');
  if (fs.existsSync(p)) {
    const s2 = JSON.parse(fs.readFileSync(p, 'utf8'));
    for (const sh of s2.api_mst_ship || []) {
      if (!(sh.api_id < 1500)) continue;
      byId.set(sh.api_id, { after: Number(sh.api_aftershipid || 0), ctype: sh.api_ctype || 0 });
    }
  }
  shipMasterCache = byId;
  return byId;
}

function buildGroupSet(spec) {
  const out = new Set();
  const master = loadShipMasterForGroups();
  for (const id of spec.ids || []) out.add(Number(id));
  for (const start of spec.starts || []) {
    let cur = Number(start);
    while (cur > 0 && cur < 1500 && !out.has(cur)) {
      out.add(cur);
      const m = master.get(cur);
      cur = m ? m.after : 0;
    }
  }
  if (spec.ctypes && spec.ctypes.length) {
    const ct = new Set(spec.ctypes.map(Number));
    for (const [id, m] of master) if (ct.has(m.ctype)) out.add(id);
  }
  return out;
}

function routeShipGroupKeys() { return Object.keys(ROUTE_SHIP_GROUP_SPECS); }
function hasRouteShipGroup(key) { return Object.prototype.hasOwnProperty.call(ROUTE_SHIP_GROUP_SPECS, key); }

// Register (or idempotently re-register) a group; a different spec under an existing key is an error.
function registerRouteShipGroup(key, spec) {
  if (typeof key !== 'string' || !key) throw new Error('registerRouteShipGroup: key must be a non-empty string');
  if (!spec || typeof spec !== 'object' || !(spec.starts || spec.ids || spec.ctypes)) throw new Error(`registerRouteShipGroup(${key}): spec needs starts / ids / ctypes`);
  const norm = { ...(spec.starts ? { starts: spec.starts.map(Number) } : {}), ...(spec.ids ? { ids: spec.ids.map(Number) } : {}), ...(spec.ctypes ? { ctypes: spec.ctypes.map(Number) } : {}) };
  if (hasRouteShipGroup(key)) {
    if (JSON.stringify(ROUTE_SHIP_GROUP_SPECS[key]) === JSON.stringify(norm)) return;
    throw new Error(`registerRouteShipGroup: group "${key}" already registered with a different spec`);
  }
  ROUTE_SHIP_GROUP_SPECS[key] = norm;
  groupSetCache.delete(key);
}

function routeShipGroupIds(key) {
  if (!hasRouteShipGroup(key)) throw new Error(`unknown route ship group "${key}" (known: ${routeShipGroupKeys().join(', ')})`);
  let s = groupSetCache.get(key);
  if (!s) { s = buildGroupSet(ROUTE_SHIP_GROUP_SPECS[key]); groupSetCache.set(key, s); }
  return s;
}

function shipInRouteGroups(ship, keys) {
  const id = ship && ship.masterId;
  let hit = false;
  for (const k of keys) if (routeShipGroupIds(k).has(id)) hit = true; // (every key validated, even for id-less proxies)
  return !!id && hit;
}
const asKeys = (keys) => (Array.isArray(keys) ? keys : [keys]);

// ---- fleetCounts (moved verbatim from maps.js; opts / named-ship / landing-craft fields added) ------------------------
// Wave 66 (geminireview §44): the optimizer's pure-route census walks the same frozen proxy fleet 240 times per variant and
// every map rule recomputes fleetCounts on each step. A fleet array carrying ROUTE_COUNTS_MEMO (a Map, set by
// globalOptimizer evalPureRouting before it freezes the proxy) gets one frozen counts object per landing-craft whitelist,
// with count / has / flagshipIs memoised per key list. Same values as a fresh count (the fleet cannot change: frozen);
// fleets without the tag (battle simulation, every other caller) are counted as before.
const ROUTE_COUNTS_MEMO = Symbol('routeCountsMemo');
// Wave 67: the memo Map may carry `raw` (the plain ship array to count: the census hands the routes a recording fleet whose
// elements are accessors) and `rec` (a census read recorder: the memo then holds recording views, see makeCountsView).
function fleetCounts(fleet, opts) {
  const memo = fleet && fleet[ROUTE_COUNTS_MEMO];
  if (!memo) return fleetCountsImpl(fleet, opts, false);
  const mk = (opts && opts.daihatsuWhitelist) || null;
  let c = memo.get(mk);
  if (!c) {
    c = Object.freeze(fleetCountsImpl(memo.raw || fleet, opts, true));
    if (memo.rec) c = makeCountsView(c, memo.rec, mk);
    memo.set(mk, c);
  }
  return c;
}
function fleetCountsImpl(fleet, opts, memoKeys) {
  let n = fleet.length;
  let DE = 0, DD = 0, CL = 0, CLT = 0, CT = 0, CA = 0, CAV = 0;
  let CVL = 0, FBB = 0, BB = 0, BBV = 0, CV = 0, CVB = 0;
  let SS = 0, SSV = 0, AV = 0, LHA = 0, AR = 0, AS = 0, AO = 0;
  let minSpeed = 99;
  let radarShips = 0, drumShips = 0;
  let daihatsuShips = 0;
  const daiSet = toIdSet(opts && opts.daihatsuWhitelist);

  for (const s of fleet) {
    if (s.speed < minSpeed) minSpeed = s.speed;
    if ((s.equips || []).some((e) => e && (e.type2 === ETYPE.SMALL_RADAR || e.type2 === ETYPE.LARGE_RADAR || e.type2 === ETYPE.LARGE_RADAR_2))) radarShips++;
    if ((s.equips || []).some((e) => e && e.type2 === ETYPE.DRUM)) drumShips++;
    if ((s.equips || []).some((e) => e && daiSet.has(e.id))) daihatsuShips++;
    switch (s.stype) {
      case STYPE.DE: DE++; break;
      case STYPE.DD: DD++; break;
      case STYPE.CL: CL++; break;
      case STYPE.CLT: CLT++; break;
      case STYPE.CT: CT++; break;
      case STYPE.CA: CA++; break;
      case STYPE.CAV: CAV++; break;
      case STYPE.CVL: CVL++; break;
      case STYPE.FBB: FBB++; break;
      case STYPE.BB: case STYPE.XBB: BB++; break;
      case STYPE.BBV: BBV++; break;
      case STYPE.CV: CV++; break;
      case STYPE.CVB: CVB++; break;
      case STYPE.SS: SS++; break;
      case STYPE.SSV: SSV++; break;
      case STYPE.AV: AV++; break;
      case STYPE.LHA: LHA++; break;
      case STYPE.AR: AR++; break;
      case STYPE.AS: AS++; break;
      case STYPE.AO: AO++; break;
    }
  }
  const BBAll = BB + FBB + BBV;
  // NGA 梦美 Phase 2 routing convention: 「CV系」 = CV + CVB + CVL (CVAll), 「CV+CVB」 = CVBig
  const CVAll = CV + CVB + CVL;
  const CVBig = CV + CVB;
  const CAAll = CA + CAV;
  const CLAll = CL + CLT + CT;
  const CLCT = CL + CT; // Wave 33 (6-3 sortie limit 「軽巡+練巡」: 雷巡 excluded)
  const SSAll = SS + SSV;
  const fast = minSpeed >= 10;
  const fastPlus = minSpeed >= 15;
  const fastest = minSpeed >= 20;
  // E3: named ships by masterId (keys of ROUTE_SHIP_GROUPS; an unknown key throws so typos never silently route)
  const countRaw = (keys) => { const ks = asKeys(keys); let k = 0; for (const s of fleet) if (shipInRouteGroups(s, ks)) k++; return k; };
  const flagRaw = (keys) => fleet.length > 0 && shipInRouteGroups(fleet[0], asKeys(keys));
  let count = countRaw;
  let flagshipIs = flagRaw;
  if (memoKeys) { // (Wave 66: frozen census proxies only; an unknown key still throws on its first use)
    const cm = new Map();
    const fm = new Map();
    const keyOf = (keys) => asKeys(keys).join('\u0001');
    count = (keys) => { const k = keyOf(keys); let v = cm.get(k); if (v === undefined) { v = countRaw(keys); cm.set(k, v); } return v; };
    flagshipIs = (keys) => { const k = keyOf(keys); let v = fm.get(k); if (v === undefined) { v = flagRaw(keys); fm.set(k, v); } return v; };
  }
  const has = (keys) => count(keys) > 0;
  return {
    n, DE, DD, CL, CLT, CT, CA, CAV, CVL, FBB, BB, BBV, CV, CVB, SS, SSV, AV, LHA, AR, AS, AO,
    BBAll, CVAll, CVBig, CAAll, CLAll, CLCT, SSAll,
    fast, fastPlus, fastest, minSpeed, radarShips, drumShips,
    // E4: ships carrying a whitelisted landing craft; drums + landing craft with a ship carrying both counted twice (5-4)
    daihatsuShips, drumDaihatsuSum: drumShips + daihatsuShips,
    has, count, flagshipIs,
  };
}

// ---- Wave 67: read recording for the optimizer's route census (src/optimizer/routeCensus.js) -------------------------
// A recording view looks exactly like the frozen counts object (same own enumerable keys in the same order, same values, same
// has / count / flagshipIs) but reports the FIRST read of every field / call in an evaluation to its recorder:
// rec.readField(mk, name, value) / rec.readCall(mk, fn, keys, callId, value) (mk = the landing-craft whitelist of the counts).
// The census uses the reads to share one 240-walk evaluation between skeletons whose routes see the same answers.
const COUNT_FIELDS = Object.freeze(Object.entries(fleetCountsImpl([], null, false)).filter(([, v]) => typeof v !== 'function').map(([k]) => k));
const VIEW = Symbol('countsView'); // non-enumerable: { c (plain counts), rec, mk, f (first-read flags), calls (Set of call ids) }
function firstFieldRead(s, i) {
  s.f[i] = 1;
  s.rec.readField(s.mk, COUNT_FIELDS[i], s.c[COUNT_FIELDS[i]]);
}
// One getter per field with a named load of the field (the census routes read several fields per step: a computed-key load
// cost about as much as the walk itself). Built on the first view, not at load time: the POI plugin loads the maps in its
// renderer, where code generation may be disallowed -> closure getters there (same values, slower).
let fieldDescriptors = null;
function viewFieldDescriptors() {
  if (fieldDescriptors) return fieldDescriptors;
  let getters;
  try {
    getters = COUNT_FIELDS.map((k, i) => {
      if (!/^[A-Za-z_$][\w$]*$/.test(k)) throw new Error(`routeKit: count field ${k} is not an identifier`);
      // eslint-disable-next-line no-new-func
      return new Function('VIEW', 'first', `return function ${k}Getter() { const s = this[VIEW]; if (s.f[${i}] === 0) first(s, ${i}); return s.c.${k}; };`)(VIEW, firstFieldRead);
    });
  } catch (_) {
    getters = COUNT_FIELDS.map((k, i) => function getField() { const s = this[VIEW]; if (s.f[i] === 0) firstFieldRead(s, i); return s.c[k]; });
  }
  fieldDescriptors = {};
  COUNT_FIELDS.forEach((k, i) => { fieldDescriptors[k] = { get: getters[i], enumerable: true }; });
  return fieldDescriptors;
}
function viewCall(v, fn, keys) {
  const s = v[VIEW];
  const r = s.c[fn](keys);
  const ks = asKeys(keys);
  const id = `${fn}\u0002${ks.join('\u0001')}`;
  if (!s.calls.has(id)) { s.calls.add(id); s.rec.readCall(s.mk, fn, ks.slice(), id, r); }
  return r;
}
const COUNT_FNS = ['has', 'count', 'flagshipIs'];
const VIEW_KEYS = COUNT_FIELDS.concat(COUNT_FNS).join(',');
function makeCountsView(c, rec, mk) {
  // the view must expose exactly the counts' keys (a field fleetCounts gains later must be added here, not silently missed)
  if (Object.keys(c).join(',') !== VIEW_KEYS) throw new Error(`routeKit.makeCountsView: counts keys ${Object.keys(c).join(',')} != ${VIEW_KEYS}`);
  const v = {};
  Object.defineProperty(v, VIEW, { value: { c, rec, mk, f: new Uint8Array(COUNT_FIELDS.length), calls: new Set() } });
  Object.defineProperties(v, viewFieldDescriptors());
  v.has = (keys) => viewCall(v, 'has', keys);
  v.count = (keys) => viewCall(v, 'count', keys);
  v.flagshipIs = (keys) => viewCall(v, 'flagshipIs', keys);
  return Object.freeze(v);
}
// Start of an evaluation: forget the first-read flags of every view of a fleet
function resetCountsViews(fleet) {
  const memo = fleet && fleet[ROUTE_COUNTS_MEMO];
  if (!memo) return;
  for (const v of memo.values()) {
    const s = v && v[VIEW];
    if (s) { s.f.fill(0); s.calls.clear(); }
  }
}
// The plain (non-recording) counts of a memo-tagged fleet for whitelist mk (for answering recorded reads on another fleet)
function plainCounts(fleet, mk) {
  const c = fleetCounts(fleet, mk ? { daihatsuWhitelist: mk } : undefined);
  return (c && c[VIEW] && c[VIEW].c) || c;
}

const prob = (p, a, b) => (Math.random() < p ? a : b);

// ---- Phase L: sortie restrictions (mapDef.fleetLimits, design_lbas §4.2 / §4.3) ------------------------------------------
// fleetLimits = [{ key, max, label?, source }], key = a numeric fleetCounts field (6-4: BBAll <= 2 = 戦艦級 BB+FBB+BBV, CVAll <= 2
// = 空母系 CV+CVB+CVL; ww 「戦艦3隻以上、空母3隻以上は出撃不可」). No Math.random. Maps without fleetLimits: always [].
// Wave 33: an entry may give `min` as well (6-3: 水上機母艦 / 軽巡級 / 駆逐 >= 1). `partial` = the fleet is not complete yet (e.g.
// the optimizer's must-include ships): only the maxima are checked then. A violation carries either `max` or `min`.
const FLEET_LIMIT_LABELS = { BBAll: '戦艦級', CVAll: '空母系', CVBig: '正規空母', CAAll: '重巡級', SSAll: '潜水艦' };
function checkFleetLimits(mapDef, fleet, opts, partial) {
  const limits = mapDef && Array.isArray(mapDef.fleetLimits) ? mapDef.fleetLimits : null;
  if (!limits || !limits.length) return [];
  const c = fleetCounts((fleet || []).filter(Boolean), opts);
  const out = [];
  for (const l of limits) {
    const actual = c[l.key];
    if (typeof actual !== 'number') continue;
    const label = l.label || FLEET_LIMIT_LABELS[l.key] || l.key;
    if (l.max != null && actual > l.max) out.push({ key: l.key, max: l.max, actual, label });
    else if (!partial && l.min != null && actual < l.min) out.push({ key: l.key, min: l.min, actual, label });
  }
  return out;
}
// 「戦艦級 ≤ 2（当前 3）」 / 「水上機母艦 ≥ 1（当前 0）」
const fleetLimitText = (bad) => bad.map((b) => (b.max != null ? `${b.label} ≤ ${b.max}（当前 ${b.actual}）` : `${b.label} ≥ ${b.min}（当前 ${b.actual}）`)).join('；');
// Throws a 400 (code FLEET_LIMIT) naming every violated limit, e.g. 「6-4 出击限制：戦艦級 ≤ 2（当前 3）」.
function assertFleetLimits(mapDef, fleet, opts) {
  const bad = checkFleetLimits(mapDef, fleet, opts);
  if (!bad.length) return;
  const err = new Error(`${(mapDef && mapDef.id) || '?'} 出击限制：${fleetLimitText(bad)}`);
  err.statusCode = 400;
  err.code = 'FLEET_LIMIT';
  err.violations = bad;
  throw err;
}

// ---- E1 / E2: route context -------------------------------------------------------------------------------------
function optionError(msg) {
  const err = new Error(msg);
  err.statusCode = 400;
  err.code = 'INVALID_ROUTE_CHOICE';
  return err;
}

// Validate the player's branch choices for a map. input: undefined/null/'' | { A: 'D', ... } | 'A=D,C=D' (also 'A:D').
// Returns the full resolved map { node: option } for EVERY declared choice node (user value or default), or null when the
// map declares no choices and nothing was given. Throws a 400 error on any invalid input.
function resolveRouteChoices(mapDef, input) {
  const explicit = explicitRouteChoices(mapDef, input);
  if (explicit === null) return null;
  const out = {};
  for (const [node, c] of Object.entries(mapDef.choices)) out[node] = explicit[node] != null ? explicit[node] : c.default;
  return out;
}

// Only the choices the caller gave (validated exactly like resolveRouteChoices): {} when nothing was given, null when the map
// declares no choices and nothing was given.
function explicitRouteChoices(mapDef, input) {
  const decl = mapDef && mapDef.choices;
  const given = input !== undefined && input !== null && input !== '' && !(typeof input === 'object' && !Array.isArray(input) && !Object.keys(input).length);
  const mapId = mapDef && mapDef.id;
  if (!decl || !Object.keys(decl).length) {
    if (given) throw optionError(`${mapId} 没有能動分岐（玩家选路点），不能指定 routeChoices / --route-choice`);
    return null;
  }
  const pairs = [];
  if (given) {
    if (typeof input === 'string') {
      for (const part of input.split(/[,，\s]+/).map((x) => x.trim()).filter(Boolean)) {
        const m = /^([A-Za-z0-9]+)\s*[=:]\s*([A-Za-z0-9]+)$/.exec(part);
        if (!m) throw optionError(`--route-choice 格式错误: "${part}"（例: A=D,C=D）`);
        pairs.push([m[1].toUpperCase(), m[2].toUpperCase()]);
      }
      if (!pairs.length) throw optionError('--route-choice 不能为空（例: A=D,C=D）');
    } else if (typeof input === 'object' && !Array.isArray(input)) {
      for (const [k, v] of Object.entries(input)) {
        if (typeof v !== 'string' || !v) throw optionError(`routeChoices.${k} 必须为节点字母字符串（收到: ${JSON.stringify(v)}）`);
        pairs.push([String(k).toUpperCase(), v.toUpperCase()]);
      }
    } else {
      throw optionError(`routeChoices 必须为对象（如 {"A":"D"}）或字符串 "A=D,C=D"（收到: ${JSON.stringify(input)}）`);
    }
  }
  const out = {};
  for (const [node, opt] of pairs) {
    const c = Object.prototype.hasOwnProperty.call(decl, node) ? decl[node] : null;
    if (!c) throw optionError(`${mapId} 的 ${node} 不是能動分岐点（可选分岐点: ${Object.keys(decl).join(', ')}）`);
    if (out[node] != null) throw optionError(`能動分岐 ${node} 重复指定`);
    if (!c.options.includes(opt)) throw optionError(`${mapId} 能動分岐 ${node} 只能选 ${c.options.join(' / ')}（收到: ${opt}）`);
    out[node] = opt;
  }
  return out;
}

const NO_VISITED = Object.freeze([]);
// Engine-side ctx for route(cur, fleet, hq, calcLoS, ctx): visited = nodes entered so far, cur included (live array owned by
// the caller: maps must not mutate it); choice(node) = resolved player choice (validated map from resolveRouteChoices).
// Wave 61: gaugePhase = the run's gauge phase when the caller knows it (the engine passes it; the optimizer's route scans do not ->
// null). Read only by maps whose node graph differs inside one def by phase (5-6-1: C is a dead end before gauge 1 breaks).
function makeRouteCtx(mapDef, visited, resolvedChoices, gaugePhase = null) {
  const decl = (mapDef && mapDef.choices) || null;
  const rc = resolvedChoices || null;
  return {
    visited: visited || [],
    gaugePhase: gaugePhase || null,
    choice(node) {
      if (rc && rc[node] != null) return rc[node];
      if (decl && decl[node]) return decl[node].default;
      throw new Error(`route ctx.choice("${node}"): ${mapDef && mapDef.id} declares no choice node ${node}`);
    },
  };
}

// Map-side fallback: const v = routeCtx(ctx, CHOICES). Old callers without ctx get visited = [] and choice = declared default.
function routeCtx(ctx, choicesDecl) {
  if (ctx && typeof ctx.choice === 'function') return { visited: ctx.visited || NO_VISITED, choice: ctx.choice };
  return {
    visited: (ctx && ctx.visited) || NO_VISITED,
    choice(node) {
      if (choicesDecl && choicesDecl[node]) return choicesDecl[node].default;
      throw new Error(`routeCtx fallback: no default declared for choice node ${node}`);
    },
  };
}

module.exports = {
  fleetCounts,
  ROUTE_COUNTS_MEMO,
  COUNT_FIELDS, makeCountsView, resetCountsViews, plainCounts, // Wave 67 (route census)
  prob,
  checkFleetLimits,
  assertFleetLimits,
  fleetLimitText,
  routeCtx,
  makeRouteCtx,
  resolveRouteChoices,
  explicitRouteChoices,
  ROUTE_SHIP_GROUP_SPECS,
  ROUTE_SHIP_GROUPS: ROUTE_SHIP_GROUP_SPECS,
  registerRouteShipGroup,
  routeShipGroupIds,
  routeShipGroupKeys,
  hasRouteShipGroup,
  shipInRouteGroups,
  DAIHATSU_ROUTE_IDS_BASIC,
  DAIHATSU_ROUTE_IDS_ALL,
  LANDING_CRAFT_RESOURCE_IDS,
};
