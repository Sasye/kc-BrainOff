'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const { Worker } = require('worker_threads');
const { FORMATIONS } = require('./rules/constants');
const { cloneShipForSortie, calcFleetAirPower, calcFleetLoS33 } = require('./rules/combat');
const { speedLabel, DEFAULT_BUCKET_COST, DEFAULT_REPAIR_MINUTE_COST, describeCompModel, resolveCompModel, resolveGaugeLeft, resolveTpLeft } = require('./sim/sortie');
const EC = require('./data/empiricalComps');
const { loadPort, canEquipMaster, canEquipExSlotMaster, shipIdentityKey, matchesShipQuery, slotRestrictionWarnings, checkEquipInventory } = require('./data/portLoader');
const { MAPS, ENEMIES } = require('./data/maps');
const { autoEquipFleet, detectMapCombatTraits } = require('./optimizer/optimizer');
const { describeTruncation, searchIncompleteOf, optionalCutText, templateBaselineCutText, SAFETY_MAX_MS: GO_SAFETY_MAX_MS, UNION: GO_UNION } = require('./optimizer/globalOptimizer'); // Wave 36: truncation texts for the UI (Wave 72: safety cap; Wave 75: union branches)
// Wave 26: shared stype codes + fixed roster / exclusion / task-constraint validation (same messages as the CLI)
const FC = require('./optimizer/fleetConstraints');
const CM = require('./sim/costModel');

const WORKER_SCRIPT = path.join(__dirname, 'computeWorker.js');
const MAX_CONCURRENT_WORKERS = 2; // optimize lane (CPU-heavy)
const SIM_FAST_LANE_WORKERS = 1;  // one extra slot reserved for /api/sim so a single sim never waits behind optimizations
const MAX_QUEUED_JOBS = 8;        // per lane (sim / optimize)
// Global optimize jobs whose remaining wall budget after queueing falls below max(5s, 30% of the request budget)
// are rejected with 503 instead of returning a route-census-truncated "TOP" as a normal 200.
const GLOBAL_MIN_REMAINING_MS = 5000;
const GLOBAL_MIN_REMAINING_FRAC = 0.3;

const DEFAULT_PORT = 3456;
// Wave 62: one listen-port resolver for `brainoff server [port]` and `node src/server.js [port]`: explicit argument >
// BRAINOFF_PORT > PORT > 3456 (the poi plugin starts this file with PORT = its BRAINOFF_PORT / KC_SIM_PORT); an integer
// 1..65535, otherwise an Error with a Chinese message.
function resolveListenPort(arg, env = process.env) {
  const pick = [[arg, '端口参数'], [env.BRAINOFF_PORT, '环境变量 BRAINOFF_PORT'], [env.PORT, '环境变量 PORT']]
    .find(([v]) => v != null && String(v).trim() !== '');
  if (!pick) return DEFAULT_PORT;
  const s = String(pick[0]).trim();
  const n = /^\d+$/.test(s) ? Number(s) : NaN;
  if (!Number.isInteger(n) || n < 1 || n > 65535) throw new Error(`无效的${pick[1]} "${s}"（需为 1~65535 的整数）`);
  return n;
}
// Listen on 127.0.0.1 and print the port actually bound; a bind failure (port in use ...) exits with a Chinese message.
function listenLocal(server, port) {
  server.on('error', (err) => {
    const why = err && err.code === 'EADDRINUSE' ? '端口已被占用' : (err && err.code === 'EACCES' ? '没有权限使用该端口' : String(err && err.message));
    console.error(`错误: 无法在 127.0.0.1 的 ${port} 端口启动 Web UI（${why}）`);
    process.exit(1);
  });
  server.listen(port, '127.0.0.1', () => {
    console.log(`关闭大脑 (BrainOff) Web UI listening at http://127.0.0.1:${server.address().port}`);
  });
  return server;
}
const PUBLIC_DIR = path.join(__dirname, '../public');
// Wave 28 (Phase C): shared objectives (+ nodeS / kills), equipment rules, event presets
const OBJ = require('./optimizer/objectives');
const ER = require('./optimizer/equipRules');
const PRESETS = require('./optimizer/presets');
const VALID_OBJECTIVES = new Set(OBJ.VALID_OBJECTIVES);
const PVP = require('./sim/pvp'); // Wave 28 (C5b)
const RK = require('./data/routeKit'); // Phase D (E1): routeChoices validation
// Phase L (LBAS, wave L5; design §6.2): body.lbas parsing / plane resolution / joint inventory check (src/lbasIo.js);
// effectiveMapWarnings drops the "LBAS not configured" caveat when a request configures LBAS
const LIO = require('./lbasIo');
const SIO = require('./supportIo'); // Wave 104: support expedition fleets
const SPP = require('./optimizer/supportPlanner'); // Wave 104 M2: constraints.support of /api/optimize
const { effectiveMapWarnings } = require('./data/maps');
const PB = require('./planBridge');
const { getI18nNamesPayload } = require('./i18nNames');
const GPU = require('./sim/gpuConfig');
const KS = require('./sim/kernelSim');

const qualBuildState = { building: false, lastBuild: null, lastError: null };

// Wave 28: Phase C request fields (strict; 400 on bad input). kind 'sim' -> { metricTargets, nightNodes, preset info };
// kind 'optimize' -> constraint fields (objective may be filled by the preset).
const isGiven = (v) => v !== undefined && v !== null && v !== '' && !(Array.isArray(v) && !v.length);
function parsePhaseCFields(body, mapDef, kind, objectiveIn) {
  try {
    const out = {};
    const str = (k) => {
      const v = body[k];
      if (!isGiven(v)) return undefined;
      if (typeof v !== 'string' && !Array.isArray(v)) throw new Error(`${k} 必须为字符串或数组`);
      return v;
    };
    if (body.sanmaARank !== undefined && body.sanmaARank !== null && !['wiki', 'zh'].includes(body.sanmaARank)) throw new Error('sanmaARank 可选 wiki / zh');
    for (const k of ['allowDc']) if (body[k] !== undefined && body[k] !== null && typeof body[k] !== 'boolean') throw new Error(`${k} 必须为布尔值`);
    let preset = null;
    let presetNodes = null;
    if (isGiven(body.preset)) {
      if (typeof body.preset !== 'string') throw new Error('preset 必须为字符串（如 "sanma" / "sanma:2026"）');
      preset = PRESETS.resolvePreset(body.preset);
      presetNodes = PRESETS.presetTargetNodes(preset, mapDef.id, body.sanmaARank || 'wiki');
      if (!presetNodes) throw new Error(`${preset.name}:${preset.year} 预设：${mapDef.id} 不是渔点海域（渔点海域: ${PRESETS.presetMaps(preset).join(', ')}）`);
    }
    if (isGiven(body.nightNodes)) {
      const list = Array.isArray(body.nightNodes) ? body.nightNodes : String(body.nightNodes).split(/[,，\s]+/).filter(Boolean);
      out.nightNodes = OBJ.checkNightNodes(list, mapDef, 'nightNodes');
    }
    // Phase D (E1): player branch choices { "A": "D" } or "A=D,C=D" (400 when the map has no such choice / option)
    if (body.routeChoices !== undefined && body.routeChoices !== null && body.routeChoices !== '') {
      const rc = RK.explicitRouteChoices(mapDef, body.routeChoices);
      if (rc && Object.keys(rc).length) out.routeChoices = rc;
    }
    if (kind === 'sim') {
      if (isGiven(body.killScope) && !isGiven(body.targetStype)) throw new Error('killScope 需要配合 targetStype 使用');
      const mt = OBJ.metricTargetsFromInputs(mapDef, { targetNodes: str('targetNodes') || presetNodes || undefined, targetStype: str('targetStype'), killScope: body.killScope });
      if (mt) out.metricTargets = mt;
      return { ok: true, opts: out, preset, presetNodes };
    }
    const c = { objective: objectiveIn };
    let info = null;
    if (preset) {
      info = PRESETS.applyPresetToConstraints(body.preset, mapDef.id, c, {
        objective: isGiven(body.objective) ? body.objective : undefined, targetNodes: str('targetNodes'), banEquip: str('banEquip'), requireEquip: str('requireEquip'),
        allowDc: body.allowDc === true, fishGear: isGiven(body.fishGear) ? String(body.fishGear) : undefined, aRank: body.sanmaARank || 'wiki',
      });
      if (str('targetNodes') && OBJ.countBaseOf(c.objective) === 'nodeS') c.targetNodes = str('targetNodes');
    } else {
      if (str('banEquip')) c.banEquip = str('banEquip');
      const req = [];
      if (str('requireEquip')) req.push(Array.isArray(body.requireEquip) ? body.requireEquip.join(',') : body.requireEquip);
      const fg = PRESETS.fishGearRequire(isGiven(body.fishGear) ? String(body.fishGear) : undefined);
      if (fg) req.push(fg);
      if (req.length) c.requireEquip = req.join(',');
      if (str('targetNodes')) c.targetNodes = str('targetNodes');
    }
    if (str('targetStype')) c.targetStype = str('targetStype');
    if (isGiven(body.killScope)) c.killScope = body.killScope;
    // Wave 31: the cost-count objectives costPerNodeS / costPerKill take the targets of nodeS / kills
    if (c.targetNodes && OBJ.countBaseOf(c.objective) !== 'nodeS') throw new Error('targetNodes 仅在 objective 为 nodeS / costPerNodeS 时使用');
    if (c.targetStype && OBJ.countBaseOf(c.objective) !== 'kills') throw new Error('targetStype 仅在 objective 为 kills / costPerKill 时使用');
    OBJ.metricTargetsFor(mapDef, c);
    ER.rulesFromConstraints(c);
    const opts = { ...out };
    for (const k of ['objective', 'targetNodes', 'targetStype', 'killScope', 'banEquip', 'requireEquip', 'fishGearCats']) if (c[k] !== undefined) opts[k] = c[k];
    return { ok: true, opts, preset: info ? info.preset : null, presetNotes: info ? info.notes : [], presetNodes: info ? info.nodes : null };
  } catch (err) {
    return { ok: false, error: err && err.message ? err.message : String(err) };
  }
}
const VALID_GAUGE_PHASES = new Set(['pre', 'final', 'post', 'all']);
const VALID_COMP_MODELS = new Set(['smooth', 'window']);
// Wave 20: live empirical comp data is re-checked at most this often (directory mtime + file count signature first)
const COMP_REFRESH_MIN_INTERVAL_MS = 30000;

// Wave 20: parse compAsOf / compSource / compModel of a request body and resolve the empirical comp table for it.
// The live log store is refreshed asynchronously (throttled) before resolving; running workers keep the table they got.
async function resolveRequestCompData(body, useEmpirical) {
  const asOfRes = EC.parseAsOf(body.compAsOf);
  if (!asOfRes.ok) return { ok: false, error: asOfRes.error };
  const srcRes = EC.parseSource(body.compSource);
  if (!srcRes.ok) return { ok: false, error: srcRes.error };
  let compModel;
  if (body.compModel !== undefined && body.compModel !== null && body.compModel !== '') {
    if (typeof body.compModel !== 'string' || !VALID_COMP_MODELS.has(body.compModel)) {
      return { ok: false, error: `不支持的经验编成模型: ${String(body.compModel)} (可选: smooth, window)` };
    }
    compModel = body.compModel;
  }
  if (!useEmpirical) return { ok: true, table: null, compModel, fingerprint: null, notice: null };
  const env = EC.envDefaults(); // invalid KC_COMP_ASOF / KC_COMP_SOURCE: ignored, warned once
  const asOf = asOfRes.value != null ? asOfRes.value : env.asOf;
  const source = srcRes.value !== 'auto' ? srcRes.value : env.source;
  if (source !== 'seed') {
    await EC.refreshLiveThrottled({ minIntervalMs: COMP_REFRESH_MIN_INTERVAL_MS });
  } else if (process.env.KC_COMP_NO_LIVE_COUNT !== '1') {
    // audit19 P3-4: seed mode only needs the live store for the "另有 N 场未纳入" count -> refresh it in the background
    // (async, throttled, shared with the start-up warm-up) instead of a synchronous main-thread scan; until the store is
    // loaded the notice says「统计中」, later requests pick up the refreshed count (describeCompData memo follows the store).
    EC.refreshLiveThrottled({ minIntervalMs: COMP_REFRESH_MIN_INTERVAL_MS }).catch(() => {});
  }
  const table = EC.getCompTable({ asOf: asOf != null ? asOf : undefined, source });
  const desc = EC.describeCompData(table, { checkLive: true, sync: false });
  const fp = table && table.fingerprint ? { ...table.fingerprint } : null;
  if (fp) fp.model = describeCompModel(resolveCompModel(compModel ? { model: compModel } : null, table));
  return { ok: true, table, compModel, fingerprint: fp, notice: desc.notice };
}

const VALID_MODES = new Set(['global', 'template']);

const { STYPE_BY_CODE } = FC;

// Wave 26 (Phase A): parse the fixed roster / exclusion / task-constraint fields of an /api/optimize body.
// Returns { ok, opts } (only the fields that were given) or { ok: false, error } (HTTP 400).
function parsePhaseAOptimizeFields(body, port) {
  const opts = {};
  const isSet = (v) => v !== undefined && v !== null && v !== '';
  // empty arrays mean "unset" (same as mustInclude: [])
  const isSetArr = (v) => isSet(v) && !(Array.isArray(v) && v.length === 0);
  const strArr = (field, min, max) => {
    const v = body[field];
    if (!Array.isArray(v) || v.some((x) => typeof x !== 'string' || !x.trim())) return { ok: false, error: `${field} 必须为舰名字符串数组` };
    const out = v.map((x) => x.trim());
    if (out.length < min || out.length > max) return { ok: false, error: `${field} 应包含 ${min}~${max} 项 (收到 ${out.length} 项)` };
    return { ok: true, value: out };
  };
  if (isSetArr(body.exclude)) {
    const r = strArr('exclude', 1, 200);
    if (!r.ok) return r;
    opts.mustExclude = r.value;
  }
  if (isSet(body.fixFleet)) {
    const nFleets = Array.isArray(port.fleets) ? port.fleets.length : 0;
    if (!nFleets) return { ok: false, error: '港区快照中没有舰队 (fleets) 信息，无法固定阵容。请在 poi 中返回母港刷新快照。' };
    const r = parseStrictInt(body.fixFleet, 'fixFleet', 1, nFleets);
    if (!r.ok) return { ok: false, error: `无效舰队编号 ${String(body.fixFleet)}（当前港区可用舰队: 1~${nFleets}）` };
    opts.fixFleet = r.value;
  }
  if (isSetArr(body.fixedShipNames)) {
    const r = strArr('fixedShipNames', 1, 6);
    if (!r.ok) return r;
    opts.fixedShipNames = r.value;
  }
  if (isSetArr(body.fixedRosterIds)) {
    if (!Array.isArray(body.fixedRosterIds) || body.fixedRosterIds.length < 1 || body.fixedRosterIds.length > 6) {
      return { ok: false, error: 'fixedRosterIds 必须为 1~6 个 rosterId 的数组' };
    }
    const ids = [];
    for (const raw of body.fixedRosterIds) {
      const c = parseStrictInt(raw, 'rosterId', 1, 1e9);
      if (!c.ok) return { ok: false, error: c.error };
      ids.push(c.value);
    }
    opts.fixedRosterIds = ids;
  }
  if (isSet(body.lockOrder)) {
    const r = parseStrictBool(body.lockOrder, 'lockOrder', false);
    if (!r.ok) return r;
    if (r.value) opts.lockOrder = true;
  }
  for (const k of ['minShips', 'maxShips']) {
    if (!isSet(body[k])) continue;
    const r = parseStrictInt(body[k], k, 1, 6);
    if (!r.ok) return r;
    opts[k] = r.value;
  }
  if (isSet(body.requireStype) && !(Array.isArray(body.requireStype) && !body.requireStype.length)) {
    if (typeof body.requireStype !== 'string' && !Array.isArray(body.requireStype)) return { ok: false, error: 'requireStype 必须为字符串（如 "DD>=4,BBV=2"）或条件数组' };
    opts.requireStype = body.requireStype;
  }
  if (isSet(body.requireGroups)) {
    if (!Array.isArray(body.requireGroups)) return { ok: false, error: 'requireGroups 必须为数组（如 ["阳炎|不知火>=2"]）' };
    if (body.requireGroups.length) opts.requireGroups = body.requireGroups;
  }
  if (isSetArr(body.requireFlagShip)) {
    const r = strArr('requireFlagShip', 1, 50);
    if (!r.ok) return r;
    opts.requireFlagShip = r.value;
  }
  return { ok: true, opts };
}

// Wave 27 (Phase B): resourceWeights / autoResourceWeights / bucketMinMinutes / bucketCvChuuha of /api/sim and /api/optimize.
// Auto weights are derived HERE from the already loaded port and handed to the worker as explicit resourceWeights, so the echoed
// weights are exactly the ones used even if the snapshot is refreshed meanwhile. Error -> { ok: false, status, error, code }.
// Wave 37: nums = { bucketCost (parsed), repairMinuteCost (parsed, only when given) }; returns { ok, extra, info, repairMinuteCost
// (the value for the engine / optimizer: undefined under the time rule unless given), costWeights (echo), hint? }.
const isSetVal = (v) => v !== undefined && v !== null && v !== '';
function parseCostBody(body, port, nums = {}) {
  const isSet = (v) => v !== undefined && v !== null && v !== '';
  const bad = (error, status = 400, code) => ({ ok: false, status, error, ...(code ? { code } : {}) });
  let manual;
  if (isSet(body.resourceWeights)) {
    const rw = body.resourceWeights;
    if (typeof rw !== 'object' || Array.isArray(rw)) return bad('参数 resourceWeights 必须为对象 {fuel, ammo, steel, bauxite}');
    const unknown = Object.keys(rw).filter((k) => !CM.RW_KEYS.includes(k));
    if (unknown.length) return bad(`参数 resourceWeights 包含未知字段: ${unknown.join(', ')} (可选: ${CM.RW_KEYS.join(', ')})`);
    manual = {};
    for (const k of CM.RW_KEYS) {
      const r = parseStrictNumber(rw[k], `resourceWeights.${k}`, 0, 100, CM.DEFAULT_RESOURCE_WEIGHTS[k]);
      if (!r.ok) return bad(r.error);
      manual[k] = r.value;
    }
    if (CM.RW_KEYS.every((k) => manual[k] === 0)) return bad('四资权重不能全为 0');
  }
  const autoRes = parseStrictBool(body.autoResourceWeights, 'autoResourceWeights', false);
  if (!autoRes.ok) return bad(autoRes.error);
  if (autoRes.value && manual) return bad('冲突参数: autoResourceWeights 与 resourceWeights 不能同时指定');
  // Wave 37: bucketRule ('time' default / 'legacy'), bucketMinutes (time rule), legacy-only bucketMinMinutes / bucketCvChuuha
  let bucketRule;
  if (isSet(body.bucketRule)) {
    const r = typeof body.bucketRule === 'string' ? body.bucketRule.trim().toLowerCase() : null;
    if (!CM.BUCKET_RULES.includes(r)) return bad(`参数 bucketRule 非法: ${JSON.stringify(body.bucketRule)}（可选: time = 按修理时间计桶（默认）, legacy = 旧规则：中破/大破计桶）`);
    bucketRule = r;
  }
  let bucketMinutes;
  if (isSet(body.bucketMinutes)) {
    const r = parseStrictNumber(body.bucketMinutes, 'bucketMinutes', 0, CM.BUCKET_MINUTES_MAX);
    if (!r.ok) return bad(r.error);
    bucketMinutes = r.value;
  }
  // Wave 96b: bucketCurve (time rule): natural repair in bucket fractions given at T/6, T/2, 5T/6 ([a, b, c] or "a,b,c";
  // 'linear' = the straight line)
  let bucketCurve;
  if (isSet(body.bucketCurve)) {
    const r = CM.parseBucketCurve(body.bucketCurve);
    if (r.error) return bad(r.error);
    bucketCurve = r.value;
  }
  let bucketMinMinutes;
  if (isSet(body.bucketMinMinutes)) {
    const r = parseStrictNumber(body.bucketMinMinutes, 'bucketMinMinutes', 0, CM.BUCKET_MIN_MINUTES_MAX);
    if (!r.ok) return bad(r.error);
    bucketMinMinutes = r.value;
  }
  const cvRes = parseStrictBool(body.bucketCvChuuha, 'bucketCvChuuha', false);
  if (!cvRes.ok) return bad(cvRes.error);
  // explicit repairMinuteCost only (the time rule derives bucketCost / T when it is not given)
  const bucketCost = nums.bucketCost != null ? nums.bucketCost : DEFAULT_BUCKET_COST;
  const rmcExplicit = nums.repairMinuteCost;
  let co;
  try {
    co = CM.resolveCostOptions({
      resourceWeights: manual,
      autoResourceWeights: autoRes.value,
      ...(bucketRule ? { bucketRule } : {}),
      ...(bucketMinutes != null ? { bucketMinutes } : {}),
      ...(bucketCurve != null ? { bucketCurve } : {}),
      ...(bucketMinMinutes != null ? { bucketMinMinutes } : {}),
      ...(cvRes.value ? { bucketCvChuuha: true } : {}),
      bucketCost,
      ...(rmcExplicit != null ? { repairMinuteCost: rmcExplicit } : {}),
    }, port);
  } catch (err) {
    return bad(err.message, err.statusCode || 400, err.code);
  }
  const rwEcho = co.resourceWeights ? { resourceWeights: { ...co.resourceWeights } } : {};
  let repairMinuteCost;
  let costWeights;
  if (co.rule === 'time') {
    repairMinuteCost = rmcExplicit; // undefined -> the engine uses bucketCost / T
    costWeights = { bucketCost, repairMinuteCost: co.timeRule.perMinuteOut, ...rwEcho, bucketRule: 'time', bucketMinutes: co.bucketMinutes, repairMinuteCostAuto: co.timeRule.perMinuteAuto,
      ...(co.timeRule.curve ? { bucketCurve: co.timeRule.curvePoints.slice() } : {}) }; // (Wave 96b)
  } else {
    // legacy: value and echo exactly as before Wave 37 (like result.avgCost.costWeights, no bucketRule key = legacy rule)
    repairMinuteCost = rmcExplicit != null ? rmcExplicit : DEFAULT_REPAIR_MINUTE_COST;
    costWeights = {
      bucketCost,
      repairMinuteCost,
      ...rwEcho,
      ...(co.bucketMinMinutes > 0 ? { bucketMinMinutes: co.bucketMinMinutes, bucketCvChuuha: co.bucketCvChuuha } : {}),
    };
  }
  return { ok: true, rule: co.rule, extra: { ...co.extra }, info: co.info, repairMinuteCost, costWeights, ...(co.hint ? { hint: co.hint } : {}) };
}

// Wave 27: compareSparkle = boolean (true = TOP 3) or an integer 0~6; returns { ok, value: count } or { ok: false, error }
function parseCompareSparkle(val) {
  if (val === undefined || val === null || val === '') return { ok: true, value: 0 };
  if (typeof val === 'boolean') return { ok: true, value: val ? 3 : 0 };
  if (typeof val === 'string' && /^(true|false|yes|no|on|off)$/i.test(val.trim())) {
    const r = parseStrictBool(val, 'compareSparkle', false);
    return { ok: true, value: r.value ? 3 : 0 };
  }
  const r = parseStrictInt(val, 'compareSparkle', 0, 6);
  if (!r.ok) return { ok: false, error: '参数 compareSparkle 必须为布尔值或 0~6 的整数' };
  return { ok: true, value: r.value };
}

// Phase D3: map-level caveats (mapDef.mapWarnings) echoed by /api/maps, /api/sim and /api/optimize (only when declared)
// Phase L: requests that configure LBAS get effectiveMapWarnings(mapDef, { lbasConfigured: true }) (same list otherwise)
// review: raidOff (lbas.raid 'off') keeps 6-5's "raid losses not counted" caveat (maps.effectiveMapWarnings, L3)
function mapWarningsField(mapId, lbasConfigured = false, raidOff = false) {
  const m = getMapDef(mapId);
  const list = m ? (lbasConfigured ? LIO.effectiveWarnings(m, { lbasConfigured, raidOff }) : effectiveMapWarnings(m, { lbasConfigured })) : null;
  return list && list.length ? { mapWarnings: list } : {};
}

// Wave 33d: body.gaugeLeft (kills left; integer or digit string) -> { ok, gaugeLeft (null when absent), gaugePhase } or
// { ok: false, error }. An explicit body.gaugePhase must agree with it (1 = final, >= 2 = pre); without it the phase follows.
function parseGaugeLeftBody(body, mapDef) {
  const v = body ? body.gaugeLeft : undefined;
  if (v === undefined || v === null || v === '') return { ok: true, gaugeLeft: null };
  if (typeof v !== 'number' && typeof v !== 'string') return { ok: false, error: `参数 gaugeLeft 必须为整数 (收到: ${JSON.stringify(v)})` };
  if (!mapDef) return { ok: false, error: `Unknown map: ${String(body.mapId)}` };
  const ph = body.gaugePhase === undefined || body.gaugePhase === null || body.gaugePhase === '' ? null : body.gaugePhase;
  try {
    const r = resolveGaugeLeft(mapDef, v, ph);
    return { ok: true, gaugeLeft: r.gaugeLeft, gaugePhase: r.gaugePhase };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}
// Wave 61: body.tpLeft (TP left on a transport gauge; integer or digit string) -> { ok, tpLeft (null when absent) } or { ok: false,
// error } (maps without a transport gauge, outside 1..gauge.tp, phase post / all). It never changes the phase.
function parseTpLeftBody(body, mapDef, gaugePhase) {
  const v = body ? body.tpLeft : undefined;
  if (v === undefined || v === null || v === '') return { ok: true, tpLeft: null };
  if (typeof v !== 'number' && typeof v !== 'string') return { ok: false, error: `参数 tpLeft 必须为整数 (收到: ${JSON.stringify(v)})` };
  if (!mapDef) return { ok: false, error: `Unknown map: ${String(body.mapId)}` };
  try {
    return { ok: true, tpLeft: resolveTpLeft(mapDef, v, gaugePhase || null).tpLeft };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

// Phase L (design §6.2): body.lbas -> { req, on, joint } or { error }; req null when absent. `joint` = the fleet must be
// checked together with the LBAS planes (LBAS on, or release with LBAS off).
function parseLbasBody(body, kind) {
  try {
    const req = LIO.requestFromBody(body.lbas, kind);
    const on = !!(req && req.mode !== 'off');
    return { ok: true, req, on, joint: !!(req && (on || req.release)) };
  } catch (err) {
    return { ok: false, status: err.statusCode || 400, error: err.message, code: err.code || 'INVALID_LBAS' };
  }
}
const lbasErrorBody = (err) => ({ error: err && err.message ? err.message : String(err), code: (err && err.code) || 'INVALID_LBAS' });

function getMapDef(mapId) {
  if (typeof mapId !== 'string' || !Object.prototype.hasOwnProperty.call(MAPS, mapId)) return null;
  return MAPS[mapId];
}

// Wave 62 (/api/plan): every map named by a plan must be a map id or a base map id (5-6 for 5-6-1..3, 7-2 for 7-2-1/2). A plan
// may name several maps ("1-1,1-2"; split as plugin/sortie-matcher.js extractMapRule does) or none (fleet / gear filter only).
const PLAN_MAP_IDS = new Set([...Object.keys(MAPS), ...Object.values(MAPS).map((m) => m.baseMapId).filter(Boolean)]);
// Wave 63 (geminireview §41-1): a practice (演习) plan (fleet / gear filter for PvP) is also accepted; event maps and
// expeditions are still rejected until they are supported. Case-insensitive.
const PLAN_PRACTICE_RE = /^(?:演习|演習|pvp|practice)$/i;
function checkPlanMaps(body) {
  const plans = body && Array.isArray(body.plans) ? body.plans : [body];
  for (let i = 0; i < plans.length; i++) {
    const p = plans[i];
    if (!p || typeof p !== 'object') continue; // normalizePlanBundle reports it
    const raw = p.map != null && p.map !== '' ? p.map : p.mapId;
    if (raw == null || raw === '') continue;
    const where = plans.length > 1 ? `plans[${i}].map` : 'map';
    if (typeof raw !== 'string') return `${where} 必须为海域字符串（如 "2-5"）`;
    for (const tok of raw.split(/[,/、\s]+/).filter(Boolean)) {
      if (!PLAN_MAP_IDS.has(tok) && !PLAN_PRACTICE_RE.test(tok)) {
        return `${where} 含未知海域 "${tok}"（支持: ${[...PLAN_MAP_IDS].sort().join(', ')}，以及演习: 演习 / 演習 / pvp / practice）`;
      }
    }
  }
  return null;
}

const INT_STR_RE = /^-?\d+$/;
const DEC_STR_RE = /^-?(?:\d+(?:\.\d*)?|\.\d+)$/;

function parseStrictInt(val, name, min, max, defaultVal = null) {
  if (val === undefined || val === null || val === '') {
    if (defaultVal !== null) return { ok: true, value: defaultVal };
    return { ok: false, error: `参数 ${name} 不能为空` };
  }
  if (typeof val === 'boolean' || typeof val === 'object') {
    return { ok: false, error: `参数 ${name} 必须为整数` };
  }
  // Strings must be plain decimal digits (rejects ' ', '0x10', '1e3', '+5', '10 ') BEFORE Number() coercion
  if (typeof val === 'string' && !INT_STR_RE.test(val)) {
    return { ok: false, error: `参数 ${name} 必须为有效整数 (收到: ${String(val)})` };
  }
  const num = Number(val);
  if (!Number.isFinite(num) || !Number.isInteger(num)) {
    return { ok: false, error: `参数 ${name} 必须为有效整数 (收到: ${String(val)})` };
  }
  if (num < min || num > max) {
    return { ok: false, error: `参数 ${name} 超出允许范围 [${min}, ${max}] (收到: ${num})` };
  }
  return { ok: true, value: num };
}

function parseStrictNumber(val, name, min, max, defaultVal = null) {
  if (val === undefined || val === null || val === '') {
    if (defaultVal !== null) return { ok: true, value: defaultVal };
    return { ok: false, error: `参数 ${name} 不能为空` };
  }
  if (typeof val === 'boolean' || typeof val === 'object') {
    return { ok: false, error: `参数 ${name} 必须为数值` };
  }
  if (typeof val === 'string' && !DEC_STR_RE.test(val)) {
    return { ok: false, error: `参数 ${name} 必须为有效数值 (收到: ${String(val)})` };
  }
  const num = Number(val);
  if (!Number.isFinite(num)) {
    return { ok: false, error: `参数 ${name} 必须为有效数值 (收到: ${String(val)})` };
  }
  if (num < min || num > max) {
    return { ok: false, error: `参数 ${name} 超出允许范围 [${min}, ${max}] (收到: ${num})` };
  }
  return { ok: true, value: num };
}

function parseStrictBool(val, name, defaultVal = false) {
  if (val === undefined || val === null || val === '') return { ok: true, value: defaultVal };
  if (typeof val === 'boolean') return { ok: true, value: val };
  if (val === 0 || val === 1) return { ok: true, value: val === 1 };
  if (typeof val === 'string') {
    const s = val.trim().toLowerCase();
    if (s === 'false' || s === '0' || s === 'no' || s === 'off') return { ok: true, value: false };
    if (s === 'true' || s === '1' || s === 'yes' || s === 'on') return { ok: true, value: true };
  }
  return { ok: false, error: `参数 ${name} 必须为布尔值 (收到非法类型/值)` };
}

function parseBoolFlag(val, defaultVal = false) {
  const r = parseStrictBool(val, 'flag', defaultVal);
  return r.ok ? r.value : defaultVal;
}

function sendJson(res, status, obj, extraHeaders = {}) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    req.on('data', (c) => {
      if (settled) return;
      size += c.length;
      if (size > 2 * 1024 * 1024) {
        settled = true;
        chunks.length = 0;
        // Pause instead of destroying the socket immediately so HTTP 413 JSON flushes cleanly (Audit #5 P3)
        req.pause();
        const err = new Error('请求体过大 (上限 2MB)');
        err.statusCode = 413;
        reject(err);
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        if (!raw) return resolve({});
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          const err = new Error('请求体必须为 JSON 对象');
          err.statusCode = 400;
          return reject(err);
        }
        resolve(parsed);
      } catch (e) {
        const err = new Error(`无效的 JSON 请求体: ${e.message}`);
        err.statusCode = 400;
        reject(err);
      }
    });
    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

function summarizeWarehouse(warehouse) {
  const map = new Map();
  for (const e of warehouse) {
    const key = `${e.id}:${e.lv || 0}:${e.alv || 0}`;
    if (!map.has(key)) {
      map.set(key, {
        key,
        id: e.id,
        name: e.name,
        type2: e.type2,
        icon: e.icon,
        fp: e.fp, torp: e.torp, bomb: e.bomb, aa: e.aa, asw: e.asw, los: e.los, acc: e.acc, eva: e.eva, range: e.range,
        lv: e.lv || 0,
        alv: e.alv || 0,
        count: 0,
      });
    }
    map.get(key).count++;
  }
  return [...map.values()].sort((a, b) => a.type2 - b.type2 || b.aa - a.aa || b.fp - a.fp || b.torp - a.torp || b.bomb - a.bomb || b.los - a.los || b.alv - a.alv || b.lv - a.lv);
}

function validateAndBuildFleet(port, fleetPayload, opts = {}) {
  if (!Array.isArray(fleetPayload)) {
    return { ok: false, error: 'fleet 必须为数组' };
  }
  if (fleetPayload.length < 1 || fleetPayload.length > 6) {
    return { ok: false, error: `舰队数量必须为 1~6 艘 (收到: ${fleetPayload.length})` };
  }
  const ships = [];
  const seenRoster = new Set();
  const seenIdentity = new Set();

  for (let i = 0; i < fleetPayload.length; i++) {
    const item = fleetPayload[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return { ok: false, error: `第 ${i + 1} 艘舰配置格式无效` };
    }
    const ridCheck = parseStrictInt(item.rosterId, `fleet[${i}].rosterId`, 1, 1e9);
    if (!ridCheck.ok) return ridCheck;
    const base = port.shipByRosterId.get(ridCheck.value);
    if (!base) {
      return { ok: false, error: `未找到 rosterId=${ridCheck.value} 的舰娘` };
    }
    if (seenRoster.has(base.rosterId)) {
      return { ok: false, error: `舰队包含重复舰娘: ${base.name} (rosterId=${base.rosterId})` };
    }
    const idKey = shipIdentityKey(base);
    if (seenIdentity.has(idKey)) {
      return { ok: false, error: `舰队包含同改造链重复舰娘: ${base.name}` };
    }
    seenRoster.add(base.rosterId);
    seenIdentity.add(idKey);

    let equips;
    if (item.equips !== undefined) {
      if (!Array.isArray(item.equips)) {
        return { ok: false, error: `${base.name} 的 equips 必须为数组` };
      }
      if (item.equips.length > base.slotCount) {
        return { ok: false, error: `${base.name} 装备数 (${item.equips.length}) 超过可用装备格数 (${base.slotCount})` };
      }
      equips = [];
      for (let k = 0; k < item.equips.length; k++) {
        const eqReq = item.equips[k];
        if (eqReq === null || eqReq === undefined) {
          equips.push(null);
          continue;
        }
        if (typeof eqReq !== 'object' || Array.isArray(eqReq)) {
          return { ok: false, error: `${base.name} 第 ${k + 1} 格装备格式无效` };
        }
        const eqIdCheck = parseStrictInt(eqReq.id, `fleet[${i}].equips[${k}].id`, 1, 1e6);
        if (!eqIdCheck.ok) return eqIdCheck;
        const lvCheck = parseStrictInt(eqReq.lv, `fleet[${i}].equips[${k}].lv`, 0, 10, 0);
        if (!lvCheck.ok) return lvCheck;
        const alvCheck = parseStrictInt(eqReq.alv, `fleet[${i}].equips[${k}].alv`, 0, 7, 0);
        if (!alvCheck.ok) return alvCheck;
        const master = port.wctf.byId.get(eqIdCheck.value);
        if (!master) {
          return { ok: false, error: `${base.name} 第 ${k + 1} 格存在未知装备 ID: ${eqIdCheck.value}` };
        }
        const eqObj = { ...master, lv: lvCheck.value, alv: alvCheck.value };
        if (!canEquipMaster(base, eqObj)) {
          return { ok: false, error: `${base.name} 不能装备 ${master.name} (id=${master.id})` };
        }
        equips.push(eqObj);
      }
    } else {
      equips = base.equips;
    }

    let exEquip = base.exEquip;
    if (item.exEquip !== undefined) {
      if (item.exEquip === null) {
        exEquip = null;
      } else {
        if (!base.exSlotOpened) {
          return { ok: false, error: `${base.name} 尚未开启补强增设栏` };
        }
        if (typeof item.exEquip !== 'object' || Array.isArray(item.exEquip)) {
          return { ok: false, error: `${base.name} 的 exEquip 格式无效` };
        }
        const exIdCheck = parseStrictInt(item.exEquip.id, `fleet[${i}].exEquip.id`, 1, 1e6);
        if (!exIdCheck.ok) return exIdCheck;
        const exLvCheck = parseStrictInt(item.exEquip.lv, `fleet[${i}].exEquip.lv`, 0, 10, 0);
        if (!exLvCheck.ok) return exLvCheck;
        const exAlvCheck = parseStrictInt(item.exEquip.alv, `fleet[${i}].exEquip.alv`, 0, 7, 0);
        if (!exAlvCheck.ok) return exAlvCheck;
        const exMaster = port.wctf.byId.get(exIdCheck.value);
        if (!exMaster) {
          return { ok: false, error: `${base.name} 补强增设存在未知装备 ID: ${exIdCheck.value}` };
        }
        const exObj = { ...exMaster, lv: exLvCheck.value, alv: exAlvCheck.value };
        if (!canEquipExSlotMaster(base, exObj)) {
          return { ok: false, error: `${base.name} 补强增设栏不能装备 ${exMaster.name} (id=${exMaster.id})` };
        }
        exEquip = exObj;
      }
    }

    ships.push({ ...base, equips, exEquip });
  }

  // Validate total equipped items (main slots + exEquip) against port.allWarehouse inventory: count, ★ AND 熟练.
  // Each requested item (★r, 熟练a) must be matched to a DISTINCT owned item with ★ >= r and 熟练 >= a
  // (maximum bipartite matching, so mixed ★/熟练 requests can never "borrow" proficiency from a different item).
  // Phase L: with body.lbas the caller checks ships + LBAS planes jointly (LIO.checkInventoryWithLbas) instead.
  if (!opts.skipInventory) {
    const inv = checkEquipInventory(ships, port.allWarehouse || port.warehouse || []);
    if (!inv.ok) {
      // planes sitting in a land base are not in allWarehouse (portLoader L0b): say so instead of a bare shortage
      const held = inv.id != null ? (port.lbasItems || []).filter((x) => x && x.id === inv.id) : [];
      return held.length
        ? { ok: false, error: `${inv.error}（另有 ${held.length} 件在基地航空队 ${[...new Set(held.map((x) => (x.lbasHeld ? x.lbasHeld.key : '?')))].join('、')} 中，舰娘不能使用；如需改用请在 lbas 中设置 release）` }
        : { ok: false, error: inv.error };
    }
  }

  return { ok: true, ships };
}

// (Wave 108, geminireview3 §91-3: moved to portLoader.checkEquipInventory -- the CLI sim checks the support fleets with it too)

function createWorkerRunner() {
  let activeCount = 0;
  let activeOptimize = 0;
  const activeWorkers = new Set();
  const queue = [];
  const laneOf = (entry) => (entry.payload && (entry.payload.type === 'sim' || entry.payload.type === 'pvp' || entry.payload.type === 'gpu_probe') ? 'sim' : 'optimize');
  // Sims may use any free slot incl. the reserved fast lane; optimizations only use the shared slots.
  const canStart = (lane) => (lane === 'sim'
    ? activeCount < MAX_CONCURRENT_WORKERS + SIM_FAST_LANE_WORKERS
    : (activeOptimize < MAX_CONCURRENT_WORKERS && activeCount < MAX_CONCURRENT_WORKERS));
  const nextRunnableIndex = () => {
    // Priority: queued sims first (FIFO among sims), then optimizations (FIFO)
    for (let i = 0; i < queue.length; i++) if (laneOf(queue[i]) === 'sim' && canStart('sim')) return i;
    for (let i = 0; i < queue.length; i++) if (laneOf(queue[i]) === 'optimize' && canStart('optimize')) return i;
    return -1;
  };

  const formatTimeoutSec = (ms) => (ms % 1000 === 0 ? `${ms / 1000}s` : `${Number((ms / 1000).toFixed(1))}s`);

  const pump = () => {
    for (;;) {
      const qi = nextRunnableIndex();
      if (qi < 0) break;
      const entry = queue.splice(qi, 1)[0];
      const lane = laneOf(entry);
      if (entry.queueTimer) { clearTimeout(entry.queueTimer); entry.queueTimer = null; }
      if (entry.aborted) continue;
      // Count queue wait time toward the total request timeout budget & report queueWaitMs / totalElapsedMs (Audit #5 P2)
      const startedAt = Date.now();
      const queueWaitMs = Math.max(0, startedAt - entry.enqueuedAt);
      const remainingMs = entry.timeoutMs - queueWaitMs;
      if (remainingMs <= 0) {
        entry.aborted = true;
        const err = new Error(`计算超时 (${formatTimeoutSec(entry.timeoutMs)}，排队等待耗尽配额)`);
        err.statusCode = 504;
        entry.reject(err);
        continue;
      }
      if (lane === 'optimize' && entry.payload.mode === 'global') {
        const minRemain = Math.max(GLOBAL_MIN_REMAINING_MS, Math.round(GLOBAL_MIN_REMAINING_FRAC * entry.timeoutMs));
        if (remainingMs < minRemain) {
          entry.aborted = true;
          const err = new Error(`排队过久，请稍后重试（已排队 ${formatTimeoutSec(queueWaitMs)}，剩余配额 ${formatTimeoutSec(Math.max(0, remainingMs))} 不足以完成全局寻优）`);
          err.statusCode = 503;
          err.retryAfterSec = 10;
          entry.reject(err);
          continue;
        }
      }
      activeCount++;
      if (lane === 'optimize') activeOptimize++;
      // Pass absolute wall deadline computed from enqueuedAt + timeoutMs minus IPC/serialization buffer,
      // so queue wait + worker startup + loadPort() are ALL deducted before optimizer stages run!
      const deadlineBufferMs = Math.min(3500, Math.max(1200, Math.floor(remainingMs * 0.10)));
      const deadlineEpochMs = entry.enqueuedAt + entry.timeoutMs - deadlineBufferMs;
      const workerEnv = entry.payload && entry.payload._workerEnv
        ? entry.payload._workerEnv
        : GPU.applyGpuConfigToEnv(GPU.loadGpuConfig().config, process.env);
      const workerPayload = { ...entry.payload, _deadlineEpochMs: deadlineEpochMs };
      delete workerPayload._workerEnv;
      const worker = new Worker(WORKER_SCRIPT, { workerData: workerPayload, env: workerEnv });
      activeWorkers.add(worker);
      entry.worker = worker;
      let settled = false;
      let released = false;
      const releaseSlot = () => {
        if (released) return;
        released = true;
        activeWorkers.delete(worker);
        activeCount = Math.max(0, activeCount - 1);
        if (lane === 'optimize') activeOptimize = Math.max(0, activeOptimize - 1);
        pump();
      };
      const finish = (err, data, waitTerminate = false) => {
        if (settled) return;
        settled = true;
        if (entry.timer) { clearTimeout(entry.timer); entry.timer = null; }
        if (waitTerminate) {
          worker.terminate().catch(() => {}).finally(releaseSlot);
        } else {
          releaseSlot();
        }
        if (err) entry.reject(err);
        else entry.resolve({
          ...data,
          queueWaitMs,
          totalElapsedMs: Math.max(0, Date.now() - entry.enqueuedAt),
        });
      };
      entry.timer = setTimeout(() => {
        const err = new Error(`计算超时 (${formatTimeoutSec(entry.timeoutMs)})，已中止任务`);
        err.statusCode = 504;
        finish(err, null, true);
      }, remainingMs);

      worker.on('message', (msg) => {
        if (msg && msg.ok) finish(null, msg);
        else {
          const err = new Error((msg && msg.error) || '计算线程返回错误');
          // Keep worker-side 4xx (e.g. optimizer 422「无可用舰 / 无可行编成」); anything else is a 500
          const sc = Number(msg && msg.statusCode);
          err.statusCode = (Number.isInteger(sc) && sc >= 400 && sc < 600) ? sc : 500;
          if (msg && msg.code) err.code = msg.code;
          if (msg && msg.details !== undefined) err.details = msg.details;
          finish(err);
        }
      });
      worker.on('error', (e) => {
        e.statusCode = e.statusCode || 500;
        finish(e);
      });
      worker.on('exit', (code) => {
        if (!settled) {
          const err = new Error(entry.aborted ? '请求已取消' : `计算线程异常退出 (code=${code})`);
          err.statusCode = entry.aborted ? 499 : 500;
          finish(err);
        }
      });
    }
  };

  const run = (payload, timeoutMs = 45000, onAbortRegister = null) => new Promise((resolve, reject) => {
    const lane = laneOf({ payload }); // Wave 62: pvp runs in the sim lane, so its queue limit is the sim lane's too
    if (queue.filter((q) => laneOf(q) === lane).length >= MAX_QUEUED_JOBS) {
      const err = new Error('服务器计算队列已满，请稍后重试');
      err.statusCode = 503;
      return reject(err);
    }
    const entry = { payload, timeoutMs, enqueuedAt: Date.now(), resolve, reject, aborted: false, worker: null, timer: null, queueTimer: null };
    const isGlobalOpt = lane === 'optimize' && payload && payload.mode === 'global';
    const globalMinRemain = Math.max(GLOBAL_MIN_REMAINING_MS, Math.round(GLOBAL_MIN_REMAINING_FRAC * timeoutMs));
    const queueLimitMs = isGlobalOpt ? Math.max(0, timeoutMs - globalMinRemain) : timeoutMs;
    entry.queueTimer = setTimeout(() => {
      if (entry.aborted || entry.worker) return;
      entry.aborted = true;
      const qi = queue.indexOf(entry);
      if (qi >= 0) queue.splice(qi, 1);
      const err = isGlobalOpt
        ? new Error(`排队过久，请稍后重试（已排队 ${formatTimeoutSec(queueLimitMs)}，剩余配额不足以完成全局寻优）`)
        : new Error(`计算超时 (${formatTimeoutSec(timeoutMs)}，排队等待超时)`);
      err.statusCode = isGlobalOpt ? 503 : 504;
      if (isGlobalOpt) err.retryAfterSec = 10;
      reject(err);
    }, queueLimitMs);
    if (typeof onAbortRegister === 'function') {
      onAbortRegister(() => {
        if (entry.aborted) return;
        entry.aborted = true;
        if (entry.queueTimer) { clearTimeout(entry.queueTimer); entry.queueTimer = null; }
        if (entry.worker) {
          entry.worker.terminate().catch(() => {});
        } else {
          const qi = queue.indexOf(entry);
          if (qi >= 0) queue.splice(qi, 1);
          const err = new Error('客户端已断开连接');
          err.statusCode = 499;
          reject(err);
        }
      });
    }
    queue.push(entry);
    pump();
  });

  const shutdown = () => {
    while (queue.length) {
      const e = queue.shift();
      e.aborted = true;
      if (e.queueTimer) { clearTimeout(e.queueTimer); e.queueTimer = null; }
      const err = new Error('服务已关闭');
      err.statusCode = 503;
      e.reject(err);
    }
    for (const w of activeWorkers) w.terminate().catch(() => {});
  };

  return { run, shutdown };
}

// Allowed: Host = 127.0.0.1 / localhost / [::1] with the listening port; Origin (if sent) must be the same local origin;
// POST bodies must be declared as application/json (blocks HTML-form / text/plain cross-site posts).
function checkLocalRequest(req, listenPort) {
  const p = String(listenPort);
  const allowedHosts = new Set([`127.0.0.1:${p}`, `localhost:${p}`, `[::1]:${p}`]);
  if (p === '80') { allowedHosts.add('127.0.0.1'); allowedHosts.add('localhost'); allowedHosts.add('[::1]'); }
  const host = String(req.headers.host || '').trim().toLowerCase();
  if (!host || !allowedHosts.has(host)) {
    return { ok: false, status: 403, error: `拒绝访问：仅允许本机地址 http://127.0.0.1:${p} 或 http://localhost:${p}（收到 Host: ${host || '(空)'}）` };
  }
  const origin = req.headers.origin;
  if (origin != null && origin !== '') {
    const o = String(origin).trim().toLowerCase();
    const okOrigin = [...allowedHosts].some((h) => o === `http://${h}`);
    if (!okOrigin) return { ok: false, status: 403, error: `拒绝跨站请求 (Origin: ${String(origin)})` };
  }
  if (req.method === 'POST') {
    const ct = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    const hasBody = Number(req.headers['content-length'] || 0) > 0 || req.headers['transfer-encoding'] != null;
    if ((ct || hasBody) && ct !== 'application/json') {
      return { ok: false, status: 415, error: 'POST 请求必须使用 Content-Type: application/json' };
    }
  }
  return { ok: true };
}

function createAppServer() {
  const workerRunner = createWorkerRunner();
  let lastEngine = null;
  let lastEngineSig = null;
  const recordEngine = (info, cfgSig) => {
    if (!info || typeof info !== 'object') return;
    lastEngine = { ...info, updatedAt: new Date().toISOString() };
    lastEngineSig = cfgSig || null;
  };
  const gpuStatusPayload = () => GPU.inspectGpuStatus({ lastEngine, lastEngineSig, qualBuildState });
  const server = http.createServer(async (req, res) => {
  try {
    // Local-only service: reject foreign Host (DNS rebinding) / cross-site Origin (CSRF) before touching anything
    const listenPort = server.address() && typeof server.address() === 'object' ? server.address().port : DEFAULT_PORT;
    const guard = checkLocalRequest(req, listenPort);
    if (!guard.ok) return sendJson(res, guard.status, { error: guard.error }, { Connection: 'close' });

    let urlObj;
    try {
      urlObj = new URL(req.url, 'http://127.0.0.1');
    } catch (_) {
      return sendJson(res, 400, { error: '无效的请求 URL' });
    }
    const pathname = urlObj.pathname;

    if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
      const html = fs.readFileSync(path.join(PUBLIC_DIR, 'index.html'), 'utf8');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
      res.end(html);
      return;
    }

    if (req.method === 'GET' && /^\/[A-Za-z0-9._-]+\.(?:css|js|svg)$/.test(pathname)) {
      const filePath = path.join(PUBLIC_DIR, pathname.slice(1));
      if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
        const ext = path.extname(filePath).toLowerCase();
        const mime = ext === '.css' ? 'text/css; charset=utf-8'
          : ext === '.js' ? 'application/javascript; charset=utf-8'
          : 'image/svg+xml';
        res.writeHead(200, { 'Content-Type': mime, 'Cache-Control': 'no-cache' });
        res.end(fs.readFileSync(filePath, 'utf8'));
        return;
      }
    }

    // Wave 62: a corrupt plan.json -> 409 { code: 'PLAN_CORRUPT' } with a Chinese message (was a raw JSON.parse 500); append /
    // select / remove never touch it, a replacing POST backs it up first (response backupPath)
    const planErr = (err, fallback) => sendJson(res, (err && err.statusCode) || fallback, {
      error: err && err.message ? err.message : String(err), ...(err && err.code ? { code: err.code } : {}),
    });
    if (req.method === 'GET' && pathname === '/api/plan') {
      try {
        return sendJson(res, 200, PB.readPoiPlan());
      } catch (err) {
        return planErr(err, 500);
      }
    }

    if (req.method === 'POST' && pathname === '/api/plan') {
      const body = await readJsonBody(req);
      if (body && body.action === 'select') {
        try {
          const r = PB.selectPoiPlan(body.activeIndex);
          return sendJson(res, 200, { ok: true, ...r });
        } catch (err) {
          return planErr(err, 400);
        }
      }
      if (body && body.action === 'remove') {
        try {
          const r = PB.removePoiPlan(body.index);
          return sendJson(res, 200, { ok: true, ...r });
        } catch (err) {
          return planErr(err, 400);
        }
      }
      const appendRes = parseStrictBool(body && body.append, 'append', false); // Wave 62: "false" used to mean append
      if (!appendRes.ok) return sendJson(res, 400, { error: appendRes.error });
      const mapErr = checkPlanMaps(body);
      if (mapErr) return sendJson(res, 400, { error: mapErr });
      let port = null;
      try { port = loadPort(); } catch (_) {}
      let normalized;
      try {
        normalized = PB.normalizePlanBundle(body, port);
      } catch (err) {
        // (Wave 104 M3: + code, e.g. SUPPORT_SLOT_CONFLICT for a group whose fleets collide)
        return sendJson(res, 400, { error: err && err.message ? err.message : String(err), ...(err && err.code ? { code: err.code } : {}) });
      }
      try {
        const written = PB.writePoiPlan(normalized, null, { append: appendRes.value });
        return sendJson(res, 200, { ok: true, ...written });
      } catch (err) {
        return planErr(err, 500);
      }
    }

    if (req.method === 'DELETE' && pathname === '/api/plan') {
      return sendJson(res, 200, { ok: true, ...PB.clearPoiPlan() });
    }

    if (req.method === 'GET' && pathname === '/api/i18n/names') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'max-age=3600' });
      res.end(JSON.stringify(getI18nNamesPayload()));
      return;
    }

    if (req.method === 'GET' && pathname === '/api/gpu') {
      return sendJson(res, 200, gpuStatusPayload());
    }

    if (req.method === 'POST' && pathname === '/api/gpu/config') {
      const body = await readJsonBody(req);
      if (body && body.reset === true) {
        GPU.resetGpuConfig();
        return sendJson(res, 200, { ok: true, ...gpuStatusPayload() });
      }
      const saved = GPU.saveGpuConfig(body);
      if (!saved.ok) return sendJson(res, 400, { error: saved.error });
      return sendJson(res, 200, { ok: true, ...gpuStatusPayload() });
    }

    if (req.method === 'POST' && pathname === '/api/gpu/probe') {
      const body = await readJsonBody(req);
      const savedCfg = GPU.loadGpuConfig().config;
      let targetCfg = savedCfg;
      if (body && body.config !== undefined && body.config !== null) {
        const v = GPU.validateGpuConfig(body.config, savedCfg);
        if (!v.ok) return sendJson(res, 400, { error: v.error });
        targetCfg = v.config;
      }
      const targetSig = GPU.configSignature(targetCfg);
      const wRes = await workerRunner.run(
        { type: 'gpu_probe', _workerEnv: GPU.applyGpuConfigToEnv(targetCfg, process.env) },
        180000,
        (abort) => { res.on('close', () => { if (!res.writableEnded) abort(); }); }
      );
      if (res.writableEnded || res.destroyed) return;
      if (targetSig === GPU.configSignature(GPU.loadGpuConfig().config) && wRes.probe) {
        recordEngine(wRes.probe, targetSig);
      }
      return sendJson(res, 200, { ok: true, elapsedMs: wRes.elapsedMs, probe: wRes.probe, status: gpuStatusPayload() });
    }

    if (req.method === 'POST' && pathname === '/api/gpu/qual-reset') {
      if (qualBuildState.building) {
        return sendJson(res, 409, { error: '显卡核对集正在生成中，请稍候完成后重试', code: 'QUAL_BUILDING' });
      }
      let port;
      try {
        port = loadPort();
      } catch (err) {
        return sendJson(res, 400, { error: `无法读取港区快照以生成核对集: ${(err && err.message) || err}` });
      }
      qualBuildState.building = true;
      qualBuildState.lastError = null;
      try {
        KS.resetQualSet();
        const r = await KS.ensureQualSetAsync(port);
        qualBuildState.lastBuild = { ...r, builtAt: new Date().toISOString() };
        qualBuildState.building = false;
        if (res.writableEnded || res.destroyed) return;
        return sendJson(res, 200, { ok: true, result: r, status: gpuStatusPayload() });
      } catch (err) {
        qualBuildState.lastError = (err && err.message) || String(err);
        qualBuildState.building = false;
        if (res.writableEnded || res.destroyed) return;
        return sendJson(res, 500, { error: `生成核对集失败: ${qualBuildState.lastError}`, status: gpuStatusPayload() });
      }
    }

    if (req.method === 'POST' && pathname === '/api/gpu/qual-cache-clear') {
      try {
        const r = GPU.clearQualCache();
        if (!r.ok) return sendJson(res, 400, { error: r.error });
        return sendJson(res, 200, { ok: true, removed: r.removed, status: gpuStatusPayload() });
      } catch (err) {
        return sendJson(res, 500, { error: `清空核对缓存失败: ${(err && err.message) || err}` });
      }
    }

    if (req.method === 'GET' && pathname === '/api/port') {
      const port = loadPort();
      const warehouseSummary = summarizeWarehouse(port.warehouse);
      const ships = port.ships.map((s) => ({
        rosterId: s.rosterId,
        masterId: s.masterId || 0,
        name: s.name,
        typeName: s.typeName,
        stype: s.stype,
        lv: s.lv,
        hp: s.hp,
        maxHp: s.maxHp,
        cond: s.cond,
        speed: s.speed,
        range: s.range,
        slotCount: s.slotCount,
        slotPlanes: s.slotPlanes,
        baseFp: s.baseFp,
        baseTorp: s.baseTorp,
        baseAa: s.baseAa,
        baseArmor: s.baseArmor,
        baseEva: s.baseEva,
        baseAsw: s.baseAsw,
        baseLos: s.baseLos,
        luck: s.luck,
        inDock: s.inDock,
        inExpedition: s.inExpedition,
        equips: s.equips.map((e) => (e ? { id: e.id, name: e.name, lv: e.lv || 0, alv: e.alv || 0 } : null)),
        exEquip: s.exEquip ? { id: s.exEquip.id, name: s.exEquip.name, lv: s.exEquip.lv || 0, alv: s.exEquip.alv || 0 } : null,
      }));
      // Wave 20: live comp data never goes "stale" (refreshed incrementally); only the seed table / an env cut-off is reported
      const compRes = await resolveRequestCompData({}, true);
      const compTbl = compRes.table;
      const empCompStatus = {
        source: compRes.fingerprint ? compRes.fingerprint.source : null,
        live: !!(compRes.fingerprint && compRes.fingerprint.source === 'live'),
        stale: false,
        hqRange: compTbl && Array.isArray(compTbl.hqRange) ? compTbl.hqRange : null,
        hqExceedsMax: !!(compTbl && Array.isArray(compTbl.hqRange) && port.admiral?.level && port.admiral.level > compTbl.hqRange[1]),
        nBattles: compRes.fingerprint ? compRes.fingerprint.nBattles : 0,
        dataMaxTs: compTbl ? compTbl.scannedMaxTs || null : null,
        fingerprint: compRes.fingerprint,
        notice: compRes.notice,
        warnings: compRes.notice ? [compRes.notice] : [],
      };
      const portWarnings = [...(port.warnings || []), ...(empCompStatus.warnings || [])];
      sendJson(res, 200, {
        meta: port.meta,
        admiral: port.admiral,
        resources: port.resources,
        fleets: port.fleets,
        ships,
        warehouse: warehouseSummary,
        snapshotStale: !!port.snapshotStale,
        snapshotAgeHours: port.snapshotAgeHours != null ? port.snapshotAgeHours : null,
        empiricalCompStatus: empCompStatus,
        warnings: portWarnings,
        // Phase L (design §6.2): land bases (computed radius / FP next to the game values) + held planes, only when present
        ...((port.airbase || []).length ? {
          airbase: port.airbase.map(LIO.summarizeBase),
          lbasItems: LIO.summarizePlanes({ warehouse: [], lbasItems: port.lbasItems || [] }),
        } : {}),
      });
      return;
    }

    // Phase L (design §6.2): LBAS-eligible owned planes (free warehouse + held in bases) for the UI plane pickers;
    // ?mapId= adds the map's area bases, ?virtual=1 the deployable master list (virtual planes)
    if (req.method === 'GET' && pathname === '/api/lbas/planes') {
      const port = loadPort();
      const mapId = urlObj.searchParams.get('mapId');
      const mapDef = mapId ? getMapDef(mapId) : null;
      if (mapId && !mapDef) return sendJson(res, 400, { error: `Unknown map: ${String(mapId)}` });
      if (mapDef && !mapDef.lbas) return sendJson(res, 400, { error: `${mapId} 不能使用基地航空队`, code: 'INVALID_LBAS' });
      sendJson(res, 200, {
        mapId: mapDef ? mapDef.id : null,
        area: mapDef ? mapDef.lbas.area : null,
        planes: LIO.summarizePlanes(port, mapDef),
        bases: (mapDef ? LIO.portBasesOfArea(port, mapDef.lbas.area) : (port.airbase || [])).map(LIO.summarizeBase),
        hint: mapDef ? LIO.lbasHintText(mapDef, port, 'opt') : null,
        ...(urlObj.searchParams.get('virtual') === '1' ? { masters: LIO.masterList() } : {}),
      });
      return;
    }

    // Phase L (design §6.2): radius / fighter power / reachable nodes of an LBAS spec (same resolution as /api/sim).
    // Parse / resolution errors -> 400; map-rule errors (radius < target, ...) come back as `error` in a 200 so the UI
    // can still show the radius.
    if (req.method === 'POST' && pathname === '/api/lbas/preview') {
      const body = await readJsonBody(req);
      const port = loadPort();
      const mapDef = getMapDef(body.mapId);
      if (!mapDef) return sendJson(res, 400, { error: `Unknown map: ${String(body.mapId)}` });
      const kind = body.kind === 'opt' ? 'opt' : 'sim';
      const pl = parseLbasBody(body, 'sim');
      if (!pl.ok) return sendJson(res, pl.status, { error: pl.error, code: pl.code });
      if (!pl.on) return sendJson(res, 200, { mapId: mapDef.id, mode: 'off', squadrons: [], defense: [], warnings: [] });
      let fleetShips = [];
      if (Array.isArray(body.fleet) && body.fleet.length) {
        const fr = validateAndBuildFleet(port, body.fleet, { skipInventory: true });
        if (fr.ok) fleetShips = fr.ships;
      }
      let gaugePhase = typeof body.gaugePhase === 'string' && VALID_GAUGE_PHASES.has(body.gaugePhase) ? body.gaugePhase : 'pre';
      const glChk = parseGaugeLeftBody(body, mapDef); // Wave 33d: kills left -> raid probability of the check
      if (!glChk.ok) return sendJson(res, 400, { error: glChk.error });
      if (glChk.gaugeLeft != null) gaugePhase = glChk.gaugePhase;
      let r;
      try {
        r = LIO.resolveRequest(pl.req, { port, mapDef, kind: 'sim', fleetShips, gaugePhase });
      } catch (err) {
        return sendJson(res, 400, lbasErrorBody(err));
      }
      let prep = null;
      let prepError = null;
      try { prep = LIO.prepareForSim(mapDef, r.lbas, gaugePhase, glChk.gaugeLeft); } catch (err) { prepError = err.message; }
      const LD = require('./data/lbasData');
      const LBE = require('./rules/lbas');
      const squadrons = (r.lbas.squadrons || []).map((sq, i) => {
        const planes = sq.planes.map((p) => (p ? LD.makeLbasPlane(p.id, { lv: p.lv, alv: p.alv, count: p.count, max: p.max, state: p.state, cond: p.cond }) : null));
        const counts = planes.map((p) => (p && Number(p.state) !== LD.SLOT_STATE.RELOCATING ? (pl.req.countPolicy === 'full' ? p.max : p.count) : 0));
        const rad = LD.calcLbasRadius(planes, counts);
        const ids = planes.filter((p, j) => p && counts[j] > 0).map((p) => p.id);
        return {
          name: sq.name || `第${i + 1}航空队`, key: sq.key || null,
          planes: planes.map((p, j) => (p ? `${p.name}${p.lv ? ` ★${p.lv}` : ''}${p.alv ? ` 熟练${p.alv}` : ''} ${counts[j]}` : '空')),
          radius: rad.radius, rMin: rad.rMin, bonus: rad.bonus, rotorBlocked: rad.rotorBlocked,
          fpSortie: planes.some(Boolean) ? LBE.lbasSortieFP(planes, counts) : 0,
          targets: sq.targets || null,
          nodes: LIO.reachableNodes(mapDef, rad.radius, ids),
        };
      });
      sendJson(res, 200, {
        mapId: mapDef.id, mode: r.mode, kind, lines: r.lines, warnings: [...r.warnings, ...(prep ? prep.warnings : [])],
        squadrons,
        defense: (prep ? prep.defense : []).map((b) => ({ name: b.name, key: b.key || null, dfp: b.dfp })),
        raid: prep && prep.raidSpec ? { probability: prep.raidSpec.p, phase: prep.raidSpec.phase } : null,
        ...(prepError ? { error: prepError } : {}),
      });
      return;
    }

    if (req.method === 'GET' && pathname === '/api/maps') {
      const list = Object.values(MAPS).map((m) => {
        const nodes = {};
        for (const [k, n] of Object.entries(m.nodes)) {
          nodes[k] = {
            type: n.type,
            isDeadEnd: !!n.isDeadEnd,
            isGoal: !!n.isGoal,
            ...(n.activeBranch ? { activeBranch: n.activeBranch } : {}), // Phase D (E1)
            resource: n.resource || null,
            comps: (n.comps || []).map((c) => ({
              formations: c.formations || [c.formation || 1],
              minHq: c.minHq != null ? c.minHq : null,
              maxHq: c.maxHq != null ? c.maxHq : null,
              phaseHq: c.phaseHq || null,
              optionalMinHq: c.optionalMinHq != null ? c.optionalMinHq : null,
              // Phase D3 (only when declared, so the pre-Phase-D maps' payload is unchanged)
              ...(c.optionalMaxHq != null ? { optionalMaxHq: c.optionalMaxHq } : {}),
              ...(c.formationWeights ? { formationWeights: c.formationWeights } : {}),
              ...(c.formationWeightsByHq ? { formationWeightsByHq: c.formationWeightsByHq } : {}),
              ...(c.formationWeightsByPhase ? { formationWeightsByPhase: c.formationWeightsByPhase } : {}),
              ...(c.optionalPhaseHq ? { optionalPhaseHq: c.optionalPhaseHq } : {}),
              ...(c.weightByPhase ? { weight: c.weight != null ? c.weight : 1, weightByPhase: c.weightByPhase } : {}),
              ...(c.weightByHq ? { weight: c.weight != null ? c.weight : 1, weightByHq: c.weightByHq } : {}),
              ...(c.weightByGaugeLeft ? { weight: c.weight != null ? c.weight : 1, weightByGaugeLeft: c.weightByGaugeLeft } : {}), // Wave 33d
              phases: Array.isArray(c.phases) ? c.phases : null,
              source: c.source || null,
              ships: c.ships.map((eid) => {
                const e = ENEMIES[eid];
                return e
                  ? {
                      id: eid,
                      name: e.name,
                      stype: e.stype,
                      hp: e.maxHp,
                      fp: e.baseFp + e.equips.reduce((a, b) => a + (b.fp || 0), 0),
                      torp: e.baseTorp + e.equips.reduce((a, b) => a + (b.torp || 0), 0),
                      aa: e.baseAa + e.equips.reduce((a, b) => a + (b.aa || 0), 0),
                      armor: e.baseArmor + e.equips.reduce((a, b) => a + (b.armor || 0), 0),
                      eva: e.baseEva,
                      equips: e.equips.map((x) => x.name),
                    }
                  : { id: eid, name: `Enemy#${eid}` };
              }),
            })),
          };
        }
        let sanmaNodes = null; // Wave 28
        try { sanmaNodes = PRESETS.presetTargetNodes(PRESETS.resolvePreset('sanma'), m.id, 'wiki'); } catch (_) { sanmaNodes = null; }
        return {
          id: m.id,
          name: m.name,
          battleNodes: OBJ.battleNodesOf(m),
          reachNodes: OBJ.reachNodesOf(m), // Wave 52: reachable non-battle nodes (targetNodes reach targets, e.g. 7-4 O)
          bossNode: OBJ.bossNodeOf(m),
          // Wave 62: the boss is always all-submarine (1-5 ...) -> the engine never enters its night battle; pushed plans say so
          pureSubBoss: !!detectMapCombatTraits(m).isPureASWMap,
          sanmaNodes,
          targetAirAS: m.targetAirAS,
          targetAirASPlus: m.targetAirASPlus,
          losCn: m.losCn,
          losReq: m.losReq,
          // Phase D (E8 / E1 / E10): map metadata; choices / gauge / minFleetSize only when declared
          baseMapId: m.baseMapId || m.id,
          isEO: !!m.isEO,
          hasPhases: !!m.hasPhases,
          ...(m.gauge ? { gauge: m.gauge } : {}),
          ...(m.minFleetSize != null ? { minFleetSize: m.minFleetSize } : {}),
          ...(m.choices ? { choices: m.choices } : {}),
          ...mapWarningsField(m.id),
          ...(m.losTarget ? { losTarget: m.losTarget } : {}),
          // Phase L (design §6.2): only for maps that declare them (legacy maps keep the old payload)
          ...LIO.mapLbasField(m),
          ...(m.supportAllowed === true ? { supportAllowed: true } : {}), // Wave 104: support expeditions allowed (world 5)
          ...(Array.isArray(m.fleetLimits) && m.fleetLimits.length ? { fleetLimits: m.fleetLimits.map((l) => ({ key: l.key, ...(l.max != null ? { max: l.max } : {}), ...(l.min != null ? { min: l.min } : {}), label: l.label || l.key })) } : {}),
          nodes,
        };
      });
      sendJson(res, 200, { maps: list });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/auto-equip') {
      const body = await readJsonBody(req);
      const port = loadPort();
      const mapDef = getMapDef(body.mapId);
      if (!mapDef) return sendJson(res, 400, { error: `Unknown map: ${String(body.mapId)}` });
      if (!Array.isArray(body.rosterIds) || body.rosterIds.length < 1 || body.rosterIds.length > 6) {
        return sendJson(res, 400, { error: 'rosterIds 必须为 1~6 艘舰娘的数组' });
      }
      const baseShips = [];
      const seenRid = new Set();
      const seenKey = new Set();
      for (const rawId of body.rosterIds) {
        const c = parseStrictInt(rawId, 'rosterId', 1, 1e9);
        if (!c.ok) return sendJson(res, 400, { error: c.error });
        const sh = port.shipByRosterId.get(c.value);
        if (!sh) return sendJson(res, 400, { error: `未找到 rosterId=${c.value} 的舰娘` });
        if (seenRid.has(sh.rosterId) || seenKey.has(shipIdentityKey(sh))) {
          return sendJson(res, 400, { error: `舰队包含重复舰娘: ${sh.name}` });
        }
        seenRid.add(sh.rosterId);
        seenKey.add(shipIdentityKey(sh));
        baseShips.push(sh);
      }
      const hqRes = parseStrictInt(body.hqLevel, 'hqLevel', 1, 120, port.admiral?.level || 65);
      if (!hqRes.ok) return sendJson(res, 400, { error: hqRes.error });
      let gaugePhase = body.gaugePhase || 'pre';
      if (typeof gaugePhase !== 'string' || !VALID_GAUGE_PHASES.has(gaugePhase)) {
        return sendJson(res, 400, { error: `不支持的血条阶段: ${String(gaugePhase)} (可选: pre, final, post, all)` });
      }
      // Wave 33d (review P3): kills left -> the air target uses that level's comp pools
      const glAuto = parseGaugeLeftBody(body, mapDef);
      if (!glAuto.ok) return sendJson(res, 400, { error: glAuto.error });
      if (glAuto.gaugeLeft != null) gaugePhase = glAuto.gaugePhase;
      const aimASPlusRes = parseStrictBool(body.aimASPlus, 'aimASPlus', false);
      if (!aimASPlusRes.ok) return sendJson(res, 400, { error: aimASPlusRes.error });
      const ddAACIRes = parseStrictBool(body.ddAACI, 'ddAACI', false);
      if (!ddAACIRes.ok) return sendJson(res, 400, { error: ddAACIRes.error });
      const assumeHqSubAutoRes = parseStrictBool(body.assumeHqSub, 'assumeHqSub', false);
      if (!assumeHqSubAutoRes.ok) return sendJson(res, 400, { error: assumeHqSubAutoRes.error });
      const keepExAutoRes = parseStrictBool(body.keepExSlot, 'keepExSlot', false); // Wave 35
      if (!keepExAutoRes.ok) return sendJson(res, 400, { error: keepExAutoRes.error });
      const equipped = autoEquipFleet(baseShips, mapDef, port.warehouse, hqRes.value, {
        ...(keepExAutoRes.value ? { keepExSlot: true } : {}),
        aimASPlus: aimASPlusRes.value,
        ddAACI: ddAACIRes.value,
        gaugePhase,
        ...(glAuto.gaugeLeft != null ? { gaugeLeft: glAuto.gaugeLeft } : {}),
        assumeHqSub: assumeHqSubAutoRes.value,
      });
      const preview = equipped.map((s) => cloneShipForSortie(s, false));
      const hq = hqRes.value;
      sendJson(res, 200, {
        airPower: calcFleetAirPower(preview),
        speed: speedLabel(Math.min(...preview.map((s) => s.speed))),
        los: {
          cn1: Number(calcFleetLoS33(preview, hq, 1).toFixed(2)),
          cn4: Number(calcFleetLoS33(preview, hq, 4).toFixed(2)),
        },
        fleet: equipped.map((s) => ({
          rosterId: s.rosterId,
          equips: s.equips.map((e) => (e ? { id: e.id, name: e.name, lv: e.lv || 0, alv: e.alv || 0 } : null)),
          // Wave 35: the joint ex-slot choice (null = empty / unopened); exEquipAdded = not the port's own ex item
          exEquip: s.exEquip ? { id: s.exEquip.id, name: s.exEquip.name, lv: s.exEquip.lv || 0, alv: s.exEquip.alv || 0 } : null,
          exEquipAdded: !!s.exEquipAdded,
        })),
      });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/sim') {
      const body = await readJsonBody(req);
      const port = loadPort();
      const mapDef = getMapDef(body.mapId);
      if (!mapDef) return sendJson(res, 400, { error: `Unknown map: ${String(body.mapId)}` });
      const lbasBody = parseLbasBody(body, 'sim'); // Phase L
      if (!lbasBody.ok) return sendJson(res, lbasBody.status, { error: lbasBody.error, code: lbasBody.code });
      const fleetRes = validateAndBuildFleet(port, body.fleet, lbasBody.joint ? { skipInventory: true } : undefined);
      if (!fleetRes.ok) return sendJson(res, 400, { error: fleetRes.error });

      const trialsRes = parseStrictInt(body.trials, 'trials', 100, 10000, 2000);
      if (!trialsRes.ok) return sendJson(res, 400, { error: trialsRes.error });
      const formRes = parseStrictInt(body.formation, 'formation', 1, 6, 1);
      if (!formRes.ok || !FORMATIONS[formRes.value]) return sendJson(res, 400, { error: formRes.error || '无效阵型' });

      const nodeFormations = {};
      if (body.nodeFormations !== undefined && body.nodeFormations !== null) {
        if (typeof body.nodeFormations !== 'object' || Array.isArray(body.nodeFormations)) {
          return sendJson(res, 400, { error: 'nodeFormations 必须为对象' });
        }
        for (const [nodeId, rawFm] of Object.entries(body.nodeFormations)) {
          if (!Object.prototype.hasOwnProperty.call(mapDef.nodes, nodeId)) {
            return sendJson(res, 400, { error: `nodeFormations 包含无效节点: ${nodeId}` });
          }
          const nfRes = parseStrictInt(rawFm, `nodeFormations.${nodeId}`, 1, 6);
          if (!nfRes.ok) return sendJson(res, 400, { error: nfRes.error });
          nodeFormations[nodeId] = nfRes.value;
        }
      }

      const bossNode = Object.entries(mapDef.nodes).find(([, n]) => n.type === 'boss')?.[0];
      if (body.bossFormation !== undefined && body.bossFormation !== null && body.bossFormation !== '') {
        const bfRes = parseStrictInt(body.bossFormation, 'bossFormation', 1, 6);
        if (!bfRes.ok) return sendJson(res, 400, { error: bfRes.error });
        if (bossNode) nodeFormations[bossNode] = bfRes.value;
      }

      let condOverride = null;
      if (body.condOverride !== undefined && body.condOverride !== null && body.condOverride !== '' && body.condOverride !== 'snapshot') {
        const condRes = parseStrictInt(body.condOverride, 'condOverride', 0, 100);
        if (!condRes.ok) return sendJson(res, 400, { error: condRes.error });
        condOverride = condRes.value;
      }

      let seed = null;
      if (body.seed !== undefined && body.seed !== null && body.seed !== '') {
        const seedRes = parseStrictInt(body.seed, 'seed', 0, 4294967295);
        if (!seedRes.ok) return sendJson(res, 400, { error: seedRes.error });
        seed = seedRes.value;
      }
      let strongMaelstromProb = undefined;
      if (body.strongMaelstromProb !== undefined && body.strongMaelstromProb !== null && body.strongMaelstromProb !== '') {
        const smpRes = parseStrictNumber(body.strongMaelstromProb, 'strongMaelstromProb', 0, 1);
        if (!smpRes.ok) return sendJson(res, 400, { error: smpRes.error });
        strongMaelstromProb = smpRes.value;
      }
      // Wave 51: 潜水艦補給物資 stock for the submarine fleet attack (integer 0..99; absent / 0 = off). One is consumed per
      // battle in which the attack fires (zh 舰娘特殊攻击 §潜水舰队攻击).
      let subFleetSupplies = 0;
      if (body.subFleetSupplies !== undefined && body.subFleetSupplies !== null && body.subFleetSupplies !== '') {
        const sfsRes = parseStrictInt(body.subFleetSupplies, 'subFleetSupplies', 0, 99);
        if (!sfsRes.ok) return sendJson(res, 400, { error: sfsRes.error });
        subFleetSupplies = sfsRes.value;
      }
      const hqRes = parseStrictInt(body.hqLevel, 'hqLevel', 1, 120, port.admiral?.level || 65);
      if (!hqRes.ok) return sendJson(res, 400, { error: hqRes.error });
      let gaugePhase = body.gaugePhase || 'pre';
      if (typeof gaugePhase !== 'string' || !VALID_GAUGE_PHASES.has(gaugePhase)) {
        return sendJson(res, 400, { error: `不支持的血条阶段: ${String(gaugePhase)} (可选: pre, final, post, all)` });
      }
      // Wave 33d: gaugeLeft (kills left) -> 400 on bad values / maps without a kill gauge / a contradicting explicit gaugePhase
      const glRes = parseGaugeLeftBody(body, getMapDef(body.mapId));
      if (!glRes.ok) return sendJson(res, 400, { error: glRes.error });
      const gaugeLeft = glRes.gaugeLeft;
      if (gaugeLeft != null) gaugePhase = glRes.gaugePhase;
      // Wave 61: tpLeft (TP left on a transport gauge) -> 400 on bad values / maps without a transport gauge / phase post / all
      const tlRes = parseTpLeftBody(body, getMapDef(body.mapId), gaugePhase);
      if (!tlRes.ok) return sendJson(res, 400, { error: tlRes.error });
      const tpLeft = tlRes.tpLeft;
      const bucketCostRes = parseStrictNumber(body.bucketCost, 'bucketCost', 0, 10000, DEFAULT_BUCKET_COST);
      if (!bucketCostRes.ok) return sendJson(res, 400, { error: bucketCostRes.error });
      const repairMinCostRes = parseStrictNumber(body.repairMinuteCost, 'repairMinuteCost', 0, 100, DEFAULT_REPAIR_MINUTE_COST);
      if (!repairMinCostRes.ok) return sendJson(res, 400, { error: repairMinCostRes.error });
      // Wave 27 / 37: cost model + bucket rule (repairMinuteCost only when given: the time rule derives bucketCost / T)
      const costRes = parseCostBody(body, port, { bucketCost: bucketCostRes.value, repairMinuteCost: isSetVal(body.repairMinuteCost) ? repairMinCostRes.value : undefined });
      if (!costRes.ok) return sendJson(res, costRes.status, { error: costRes.error, ...(costRes.code ? { code: costRes.code } : {}) });

      const assumeHqSubRes = parseStrictBool(body.assumeHqSub, 'assumeHqSub', false);
      if (!assumeHqSubRes.ok) return sendJson(res, 400, { error: assumeHqSubRes.error });
      const noEmpRes = parseStrictBool(body.noEmpirical, 'noEmpirical', false);
      if (!noEmpRes.ok) return sendJson(res, 400, { error: noEmpRes.error });
      const useEmpRes = parseStrictBool(body.useEmpirical, 'useEmpirical', true);
      if (!useEmpRes.ok) return sendJson(res, 400, { error: useEmpRes.error });
      const nightOnBossRes = parseStrictBool(body.nightOnBoss, 'nightOnBoss', true);
      if (!nightOnBossRes.ok) return sendJson(res, 400, { error: nightOnBossRes.error });
      const retreatRes = parseStrictBool(body.retreatOnTaiha, 'retreatOnTaiha', true);
      if (!retreatRes.ok) return sendJson(res, 400, { error: retreatRes.error });
      const fullHpRes = parseStrictBool(body.fullHpStart, 'fullHpStart', true);
      if (!fullHpRes.ok) return sendJson(res, 400, { error: fullHpRes.error });
      const assumeHqSub = assumeHqSubRes.value;
      const useEmpirical = noEmpRes.value ? false : useEmpRes.value;
      const compRes = await resolveRequestCompData(body, useEmpirical);
      if (!compRes.ok) return sendJson(res, 400, { error: compRes.error });
      const pcRes = parsePhaseCFields(body, mapDef, 'sim'); // Wave 28: targetNodes / targetStype / killScope / preset / nightNodes
      if (!pcRes.ok) return sendJson(res, 400, { error: pcRes.error });
      // Phase L (design §6.2): resolve body.lbas against the port (planes not on this fleet), validate it like the engine
      // (radius / targets / counts -> 400 INVALID_LBAS) and check ships + LBAS planes jointly against the inventory
      // (ships may use base planes only with lbas.release).
      let simLbas = null;
      let lbasEcho = null;
      if (lbasBody.joint) {
        let lr;
        try {
          lr = LIO.resolveRequest(lbasBody.req, { port, mapDef, kind: 'sim', fleetShips: fleetRes.ships, gaugePhase });
          if (lr.lbas && LIO.prepareForSim(mapDef, lr.lbas, gaugePhase, gaugeLeft)) simLbas = lr.lbas;
        } catch (err) {
          return sendJson(res, 400, lbasErrorBody(err));
        }
        const inv = LIO.checkInventoryWithLbas(fleetRes.ships, port, { lbasPlanes: lr.lbasPlanes, release: lbasBody.req.release });
        if (!inv.ok) return sendJson(res, 400, { error: inv.error, code: 'INVALID_LBAS' });
        lbasEcho = { mode: lr.mode, release: lbasBody.req.release, lines: lr.lines, warnings: lr.warnings };
      }
      // Wave 104: body.support { node?, boss?, cond?, nodeCond?, bossCond? } (world 5 only; 400 INVALID_SUPPORT on bad input,
      // maps without support, < 2 DD, a ship in two fleets, or main + support items exceeding the port's inventory)
      let simSupport = null;
      let supportEcho = null;
      if (body.support !== undefined && body.support !== null) {
        let sres;
        try {
          const sreq = SIO.requestFromBody(body.support);
          sres = sreq ? SIO.resolveRequest(sreq, { port, mapDef, mainShips: fleetRes.ships }) : null;
        } catch (err) {
          return sendJson(res, err.statusCode || 400, { error: err.message, code: err.code || 'INVALID_SUPPORT' });
        }
        if (sres && sres.support) {
          const inv = SIO.checkJointInventory(fleetRes.ships, sres, port, checkEquipInventory);
          if (!inv.ok) return sendJson(res, 400, { error: `本队 + 支援舰队: ${inv.error}`, code: 'INVALID_SUPPORT' });
          simSupport = sres.support;
          supportEcho = { lines: sres.lines, warnings: sres.warnings, fleets: sres.fleets.map((f) => ({ kind: f.kind, label: f.label, fleet: f.fleet, cond: f.cond, type: f.info.type, typeLabel: f.info.typeLabel, arrivalRate: f.info.arrivalRate, ships: f.ships.map((s) => ({ rosterId: s.rosterId, name: s.name, lv: s.lv })) })) };
        }
      }
      const simOpts = {
        trials: trialsRes.value,
        hqLevel: hqRes.value,
        gaugePhase,
        ...(gaugeLeft != null ? { gaugeLeft } : {}), ...(tpLeft != null ? { tpLeft } : {}), // (Wave 61)
        assumeHqSub,
        useEmpirical,
        bucketCost: bucketCostRes.value,
        repairMinuteCost: costRes.repairMinuteCost,
        formation: formRes.value,
        nodeFormations,
        nightOnBoss: nightOnBossRes.value,
        retreatOnTaiha: retreatRes.value,
        fullHpStart: fullHpRes.value,
        condOverride,
        strongMaelstromProb,
        seed,
        ...(subFleetSupplies ? { subFleetSupplies } : {}), // Wave 51
        ...costRes.extra,
        ...pcRes.opts,
        ...(simLbas ? { lbas: simLbas } : {}),
        ...(simSupport ? { support: simSupport } : {}), // Wave 104
      };
      const simCfgSig = GPU.configSignature(GPU.loadGpuConfig().config);
      const wRes = await workerRunner.run(
        { type: 'sim', mapId: body.mapId, ships: fleetRes.ships, simOpts: { ...simOpts, ...(compRes.compModel ? { compModel: compRes.compModel } : {}) }, compTable: compRes.table },
        45000,
        (abort) => { res.on('close', () => { if (!res.writableEnded) abort(); }); }
      );
      if (res.writableEnded || res.destroyed) return;
      if (wRes.engineInfo) recordEngine(wRes.engineInfo, simCfgSig);
      if (simLbas && wRes.result && wRes.result.lbas) LIO.annotateDeploy(wRes.result.lbas, simLbas, port, mapDef); // 配置铝: moved planes only
      sendJson(res, 200, {
        elapsedMs: wRes.elapsedMs,
        queueWaitMs: wRes.queueWaitMs ?? 0,
        totalElapsedMs: wRes.totalElapsedMs ?? wRes.elapsedMs,
        ...(wRes.engineInfo ? { engineInfo: wRes.engineInfo } : {}),
        hqLevel: hqRes.value,
        gaugePhase,
        ...(gaugeLeft != null ? { gaugeLeft } : {}), ...(tpLeft != null ? { tpLeft } : {}), // (Wave 61)
        assumeHqSub,
        useEmpirical,
        compWeightMode: wRes.result?.compWeightMode || (useEmpirical ? 'empirical' : 'wiki-equal'),
        compData: wRes.result?.compData ?? compRes.fingerprint,
        compDataNotice: wRes.result?.compDataNotice ?? compRes.notice ?? null,
        bucketRule: costRes.rule, // Wave 37: 'time' (default) | 'legacy'
        costWeights: costRes.costWeights,
        ...(costRes.info ? { costModel: costRes.info } : {}),
        ...(costRes.hint ? { costHint: costRes.hint } : {}), // Wave 37
        ...(pcRes.preset ? { preset: { name: pcRes.preset.name, year: pcRes.preset.year, nodes: pcRes.presetNodes, notice: pcRes.preset.notice, notes: PRESETS.presetNotes(pcRes.preset), info: PRESETS.SANMA_INFO } } : {}),
        ...mapWarningsField(body.mapId, !!simLbas, !!(simLbas && simLbas.raid === 'off')),
        // Phase L: request echo (resolved planes / warnings) and the D30 hint (map supports LBAS + port has a base, LBAS off)
        ...(lbasEcho ? { lbasRequest: lbasEcho } : {}),
        ...(supportEcho ? { supportRequest: supportEcho } : {}), // Wave 104
        ...(!simLbas && LIO.lbasHintText(mapDef, port, 'sim') ? { lbasHint: LIO.lbasHintText(mapDef, port, 'sim') } : {}),
        // Wave 51 (audit20 H1): an item in a slot the game does not allow it in (per-slot table) -- simulated as given
        ...(slotRestrictionWarnings(fleetRes.ships).length ? { warnings: slotRestrictionWarnings(fleetRes.ships) } : {}),
        result: wRes.result,
      });
      return;
    }

    // Wave 28 (Phase C, C5b): single practice battle. GET ?preview=1 -> opponents of the latest poi practice log.
    if (req.method === 'GET' && pathname === '/api/pvp') {
      try {
        const lg = PVP.loadPracticeLog('latest');
        sendJson(res, 200, { file: lg.file, time: lg.time, formation: lg.formation, opponents: lg.defs.map((d) => ({ name: d.name, lv: d.lv, maxHp: d.maxHp, equips: d.equips.filter(Boolean).map((e) => e.name) })) });
      } catch (err) {
        sendJson(res, err.statusCode || 500, { error: err.message || String(err) });
      }
      return;
    }
    if (req.method === 'POST' && pathname === '/api/pvp') {
      const body = await readJsonBody(req);
      const port = loadPort();
      let ships;
      if (body.fleet !== undefined && body.fleet !== null) {
        const fleetRes = validateAndBuildFleet(port, body.fleet);
        if (!fleetRes.ok) return sendJson(res, 400, { error: fleetRes.error });
        ships = fleetRes.ships;
      } else {
        const fnRes = parseStrictInt(body.fleetNo, 'fleetNo', 1, Math.max(1, port.fleets.length), 1);
        if (!fnRes.ok) return sendJson(res, 400, { error: fnRes.error });
        ships = ((port.fleets[fnRes.value - 1] || {}).shipRosterIds || []).map((id) => port.shipByRosterId.get(id)).filter(Boolean);
        if (!ships.length) return sendJson(res, 400, { error: `第 ${fnRes.value} 舰队为空` });
      }
      const trialsRes = parseStrictInt(body.trials, 'trials', 100, 20000, 5000);
      if (!trialsRes.ok) return sendJson(res, 400, { error: trialsRes.error });
      const formRes = parseStrictInt(body.formation, 'formation', 1, 6, 1);
      if (!formRes.ok) return sendJson(res, 400, { error: formRes.error });
      let enemyFormation = 'auto';
      if (body.enemyFormation !== undefined && body.enemyFormation !== null && body.enemyFormation !== '' && body.enemyFormation !== 'auto') {
        const efRes = parseStrictInt(body.enemyFormation, 'enemyFormation', 1, 6);
        if (!efRes.ok) return sendJson(res, 400, { error: efRes.error });
        enemyFormation = efRes.value;
      }
      const night = body.night || 'both';
      if (!['on', 'off', 'both'].includes(night)) return sendJson(res, 400, { error: `night 无效: ${String(night)}（可选 on / off / both）` });
      const fullHpRes = parseStrictBool(body.fullHp, 'fullHp', false);
      if (!fullHpRes.ok) return sendJson(res, 400, { error: fullHpRes.error });
      let cond = null;
      if (body.cond !== undefined && body.cond !== null && body.cond !== '' && body.cond !== 'snapshot') {
        const cRes = parseStrictInt(body.cond, 'cond', 0, 100);
        if (!cRes.ok) return sendJson(res, 400, { error: cRes.error });
        cond = cRes.value;
      }
      let seed = null;
      if (body.seed !== undefined && body.seed !== null && body.seed !== '') {
        const seedRes = parseStrictInt(body.seed, 'seed', 0, 4294967295);
        if (!seedRes.ok) return sendJson(res, 400, { error: seedRes.error });
        seed = seedRes.value;
      }
      const srcN = ['enemy', 'enemyJson', 'enemyLog'].filter((k) => body[k] !== undefined && body[k] !== null && body[k] !== '').length;
      if (srcN !== 1) return sendJson(res, 400, { error: '需要且只能指定一个对手来源: enemy (文本) / enemyJson (数组) / enemyLog ("latest" 或文件名)' });
      if (body.enemy !== undefined && body.enemy !== null && body.enemy !== '' && (typeof body.enemy !== 'string' || !body.enemy.trim())) {
        return sendJson(res, 400, { error: `enemy 必须为非空字符串（如 "鈴谷改二@146[20.3cm(3号)連装砲]"，收到 ${JSON.stringify(body.enemy)}）` });
      }
      if (body.enemyJson !== undefined && body.enemyJson !== null && body.enemyJson !== '' && !Array.isArray(body.enemyJson)) {
        return sendJson(res, 400, { error: `enemyJson 必须为数组（收到 ${JSON.stringify(body.enemyJson)}）` });
      }
      if (body.enemyLog !== undefined && body.enemyLog !== null && body.enemyLog !== '' && typeof body.enemyLog !== 'string') {
        return sendJson(res, 400, { error: `enemyLog 必须为 "latest" 或文件名（收到 ${JSON.stringify(body.enemyLog)}）` });
      }
      let enemy;
      const warnings = [];
      let source;
      try {
        if (body.enemy) {
          if (typeof body.enemy !== 'string') throw Object.assign(new Error('enemy 必须为字符串'), { statusCode: 400 });
          enemy = PVP.parseEnemySpec(body.enemy);
          source = 'text';
        } else if (body.enemyJson) {
          if (!Array.isArray(body.enemyJson)) throw Object.assign(new Error('enemyJson 必须为数组'), { statusCode: 400 });
          const tmp = require('path').join(require('os').tmpdir(), `kc-pvp-${process.pid}-${Date.now()}.json`);
          require('fs').writeFileSync(tmp, JSON.stringify(body.enemyJson));
          try { enemy = PVP.parseEnemyJson(tmp); } finally { try { require('fs').unlinkSync(tmp); } catch (_) { /* ignore */ } }
          source = 'json';
        } else {
          const lg = PVP.loadPracticeLog(String(body.enemyLog));
          enemy = { defs: lg.defs, warnings: [] };
          source = `log:${lg.file}`;
          warnings.push('对手装备取自演习日志（日志没有改修值/增设/运，按★0、无增设、运=初始值计）');
        }
      } catch (err) {
        return sendJson(res, err.statusCode || 400, { error: err.message || String(err) });
      }
      warnings.push(...enemy.warnings);
      const pvpCfgSig = GPU.configSignature(GPU.loadGpuConfig().config);
      const wRes = await workerRunner.run(
        { type: 'pvp', allyDefs: ships, enemyDefs: enemy.defs, pvpOpts: { trials: trialsRes.value, seed, formation: formRes.value, enemyFormation, night, fullHp: fullHpRes.value, cond } },
        45000,
        (abort) => { res.on('close', () => { if (!res.writableEnded) abort(); }); }
      );
      if (res.writableEnded || res.destroyed) return;
      if (wRes.engineInfo) recordEngine(wRes.engineInfo, pvpCfgSig);
      sendJson(res, 200, { elapsedMs: wRes.elapsedMs, ...(wRes.engineInfo ? { engineInfo: wRes.engineInfo } : {}), source, warnings, result: wRes.result });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/optimize') {
      const body = await readJsonBody(req);
      const port = loadPort();
      if (!getMapDef(body.mapId)) return sendJson(res, 400, { error: `Unknown map: ${String(body.mapId)}` });

      let objective = body.objective || 'bossS';
      if (typeof objective !== 'string' || !VALID_OBJECTIVES.has(objective)) {
        return sendJson(res, 400, { error: `不支持的优化目标: ${String(objective)}` });
      }
      // Wave 28: targets / equipment rules / preset (may set objective nodeS) / nightNodes
      const pcOpt = parsePhaseCFields(body, getMapDef(body.mapId), 'optimize', body.objective ? objective : undefined);
      if (!pcOpt.ok) return sendJson(res, 400, { error: pcOpt.error });
      if (pcOpt.opts.objective) objective = pcOpt.opts.objective;
      // Wave 31 (C2b): perCost: true -> cost-ratio version of the (preset-filled) objective; minRate (count per sortie) only
      // for costPerNodeS / costPerKill
      const perCostRes = parseStrictBool(body.perCost, 'perCost', false);
      if (!perCostRes.ok) return sendJson(res, 400, { error: perCostRes.error });
      let minRate = null;
      let maxSorties = null; // Wave 61b: clear-cost floor of costPerTpClear (expected sorties <= maxSorties)
      try {
        if (perCostRes.value) objective = OBJ.perCostObjectiveOf(objective);
        minRate = OBJ.checkMinRate(body.minRate, objective);
        maxSorties = OBJ.checkMaxSorties(body.maxSorties, objective);
      } catch (err) {
        return sendJson(res, 400, { error: err.message });
      }
      // Wave 61: tp only on transport-gauge maps (phase pre / final); other objectives on a transport map get a tpNotice
      try { OBJ.checkTpObjective(objective, getMapDef(body.mapId), typeof body.gaugePhase === 'string' && body.gaugePhase ? body.gaugePhase : 'pre'); } catch (err) {
        return sendJson(res, 400, { error: err.message });
      }
      const tpNotice = OBJ.tpObjectiveHint(objective, getMapDef(body.mapId));
      // (review P3-4) minS is the boss S floor of costPerS only
      if (OBJ.isCostCountObjective(objective) && isGiven(body.minS)) {
        return sendJson(res, 400, { error: 'minS 是 costPerS 的最低 Boss S 胜率门槛，对 costPerNodeS / costPerKill 无效；请改用 minRate（最低目标速率，次或艘/出击，默认 0.1）' });
      }
      if (OBJ.isTpCostObjective(objective) && isGiven(body.minS)) {
        return sendJson(res, 400, { error: 'minS 是 costPerS 的最低 Boss S 胜率门槛，对 costPerTpClear 无效；可用 maxSorties（期望清空出击次数上限）' });
      }
      if (body.flagshipCodes !== undefined && !Array.isArray(body.flagshipCodes)) {
        return sendJson(res, 400, { error: 'flagshipCodes 必须为数组' });
      }
      if (body.mustInclude !== undefined && !Array.isArray(body.mustInclude)) {
        return sendJson(res, 400, { error: 'mustInclude 必须为数组' });
      }
      if (body.mode !== undefined && body.mode !== null && body.mode !== '') {
        if (typeof body.mode !== 'string' || !VALID_MODES.has(body.mode)) {
          return sendJson(res, 400, { error: `不支持的寻优模式: ${String(body.mode)} (可选: global, template)` });
        }
      }
      const mode = body.mode === 'global' || objective === 'costPerS' || OBJ.isCountTarget(objective) || OBJ.isTpObjective(objective) ? 'global' : 'template'; // (Wave 61: tp)
      // budgetMs / allowVanguard / allowDamcon / maxWallMs / multiStart only affect the global optimizer
      const templateIgnored = mode === 'template'
        ? ['budgetMs', 'allowVanguard', 'allowDamcon', 'maxWallMs', 'pareto', 'paretoGapPct', 'stage3Mode', 'sGuard', 'multiStart'].filter((k) => body[k] !== undefined && body[k] !== null && body[k] !== '' && body[k] !== false && !(k === 'multiStart' && body[k] === 'auto'))
        : [];
      const minSRes = parseStrictNumber(body.minS, 'minS', 0, 100, 80);
      if (!minSRes.ok) return sendJson(res, 400, { error: minSRes.error });
      const finalTrialsRes = parseStrictInt(body.finalTrials, 'finalTrials', 100, 6000, mode === 'global' ? 3000 : 2000);
      if (!finalTrialsRes.ok) return sendJson(res, 400, { error: finalTrialsRes.error });
      const budgetRes = parseStrictNumber(body.budgetMs, 'budgetMs', 200, 60000, 6500);
      if (!budgetRes.ok) return sendJson(res, 400, { error: budgetRes.error });

      const useSnapCondRes = parseStrictBool(body.useSnapshotCond, 'useSnapshotCond', false);
      if (!useSnapCondRes.ok) return sendJson(res, 400, { error: useSnapCondRes.error });
      const useSnapshotCond = useSnapCondRes.value;
      let condOverride = undefined;
      if (useSnapshotCond || body.condOverride === 'snapshot') {
        condOverride = 'snapshot';
      } else if (body.condOverride !== undefined && body.condOverride !== null && body.condOverride !== '') {
        const condRes = parseStrictInt(body.condOverride, 'condOverride', 0, 100);
        if (!condRes.ok) return sendJson(res, 400, { error: condRes.error });
        condOverride = condRes.value;
      }
      let seed = undefined;
      if (body.seed !== undefined && body.seed !== null && body.seed !== '') {
        const seedRes = parseStrictInt(body.seed, 'seed', 0, 4294967295);
        if (!seedRes.ok) return sendJson(res, 400, { error: seedRes.error });
        seed = seedRes.value;
      }
      let strongMaelstromProb = undefined;
      if (body.strongMaelstromProb !== undefined && body.strongMaelstromProb !== null && body.strongMaelstromProb !== '') {
        const smpRes = parseStrictNumber(body.strongMaelstromProb, 'strongMaelstromProb', 0, 1);
        if (!smpRes.ok) return sendJson(res, 400, { error: smpRes.error });
        strongMaelstromProb = smpRes.value;
      }
      const hqRes = parseStrictInt(body.hqLevel, 'hqLevel', 1, 120, port.admiral?.level || 65);
      if (!hqRes.ok) return sendJson(res, 400, { error: hqRes.error });
      let gaugePhase = body.gaugePhase || 'pre';
      if (typeof gaugePhase !== 'string' || !VALID_GAUGE_PHASES.has(gaugePhase)) {
        return sendJson(res, 400, { error: `不支持的血条阶段: ${String(gaugePhase)} (可选: pre, final, post, all)` });
      }
      // Wave 33d: gaugeLeft (kills left) -> 400 on bad values / maps without a kill gauge / a contradicting explicit gaugePhase
      const glRes = parseGaugeLeftBody(body, getMapDef(body.mapId));
      if (!glRes.ok) return sendJson(res, 400, { error: glRes.error });
      const gaugeLeft = glRes.gaugeLeft;
      if (gaugeLeft != null) gaugePhase = glRes.gaugePhase;
      // Wave 61: tpLeft (TP left on a transport gauge) -> 400 on bad values / maps without a transport gauge / phase post / all
      const tlRes = parseTpLeftBody(body, getMapDef(body.mapId), gaugePhase);
      if (!tlRes.ok) return sendJson(res, 400, { error: tlRes.error });
      const tpLeft = tlRes.tpLeft;
      const bucketCostRes = parseStrictNumber(body.bucketCost, 'bucketCost', 0, 10000, DEFAULT_BUCKET_COST);
      if (!bucketCostRes.ok) return sendJson(res, 400, { error: bucketCostRes.error });
      const repairMinCostRes = parseStrictNumber(body.repairMinuteCost, 'repairMinuteCost', 0, 100, DEFAULT_REPAIR_MINUTE_COST);
      if (!repairMinCostRes.ok) return sendJson(res, 400, { error: repairMinCostRes.error });
      // Wave 27 (Phase B): cost model, --compare-sparkle, --pareto, stage3Mode
      const costRes = parseCostBody(body, port, { bucketCost: bucketCostRes.value, repairMinuteCost: isSetVal(body.repairMinuteCost) ? repairMinCostRes.value : undefined }); // Wave 37
      if (!costRes.ok) return sendJson(res, costRes.status, { error: costRes.error, ...(costRes.code ? { code: costRes.code } : {}) });
      const sparkleRes = parseCompareSparkle(body.compareSparkle);
      if (!sparkleRes.ok) return sendJson(res, 400, { error: sparkleRes.error });
      if (sparkleRes.value > 0 && (useSnapshotCond || condOverride === 'snapshot')) {
        return sendJson(res, 400, { error: '冲突参数: compareSparkle 需要统一士气（condOverride 为 0~100 的数值，默认 49），不能与 useSnapshotCond / condOverride: "snapshot" 同时使用' });
      }
      const paretoRes = parseStrictBool(body.pareto, 'pareto', false);
      if (!paretoRes.ok) return sendJson(res, 400, { error: paretoRes.error });
      let paretoGapPct;
      // template mode: paretoGapPct is only listed in ignoredOptions (not validated)
      if (mode === 'global' && body.paretoGapPct !== undefined && body.paretoGapPct !== null && body.paretoGapPct !== '') {
        const pgRes = parseStrictNumber(body.paretoGapPct, 'paretoGapPct', 0.5, 30);
        if (!pgRes.ok) return sendJson(res, 400, { error: pgRes.error });
        paretoGapPct = pgRes.value;
      }
      // Wave 57b: sGuard (bossA only, global mode): boss S non-inferiority guard on accepted steps
      const sGuardRes = parseStrictBool(body.sGuard, 'sGuard', false);
      if (!sGuardRes.ok) return sendJson(res, 400, { error: sGuardRes.error });
      if (mode === 'global' && sGuardRes.value && objective !== 'bossA') return sendJson(res, 400, { error: 'sGuard 仅在 objective 为 bossA 时使用（S 胜率非劣约束）' });
      let stage3Mode;
      if (body.stage3Mode !== undefined && body.stage3Mode !== null && body.stage3Mode !== '') {
        if (typeof body.stage3Mode !== 'string' || !['greedy', 'race', 'both'].includes(body.stage3Mode)) {
          return sendJson(res, 400, { error: `不支持的 stage3Mode: ${String(body.stage3Mode)} (可选: greedy, race, both)` });
        }
        stage3Mode = body.stage3Mode;
      }

      const flagshipTypes = [];
      for (const rawCode of (body.flagshipCodes || [])) {
        const code = String(rawCode || '').trim().toUpperCase();
        if (!code) continue;
        const st = STYPE_BY_CODE[code];
        if (!st) {
          return sendJson(res, 400, { error: `无效的旗舰舰种代码: ${String(rawCode)}` });
        }
        flagshipTypes.push(st);
      }
      const mustInclude = (body.mustInclude || []).map((x) => String(x).trim()).filter(Boolean);
      for (const reqName of mustInclude) {
        // (Wave 78 geminireview2 §51: the ship identity, as the optimizers resolve it; a query naming several ships is a 400)
        let mr;
        try { mr = FC.mustIncludeResolver(port, [reqName]); } catch (e) { return sendJson(res, 400, { error: e.message, ...(e.code ? { code: e.code } : {}), ...(e.details ? { details: e.details } : {}) }); }
        if (mr.missing.length) {
          return sendJson(res, 400, { error: `未在港区中找到必带舰娘: ${reqName}` });
        }
      }
      const minLvRes = parseStrictInt(body.minLv, 'minLv', 0, 185, 10);
      if (!minLvRes.ok) return sendJson(res, 400, { error: minLvRes.error });
      const incExpRes = parseStrictBool(body.includeExpedition, 'includeExpedition', false);
      if (!incExpRes.ok) return sendJson(res, 400, { error: incExpRes.error });
      const excExpRes = parseStrictBool(body.excludeExpedition, 'excludeExpedition', true);
      if (!excExpRes.ok) return sendJson(res, 400, { error: excExpRes.error });
      if (body.includeExpedition !== undefined && incExpRes.value && body.excludeExpedition !== undefined && excExpRes.value) {
        return sendJson(res, 400, { error: '冲突参数: includeExpedition 与 excludeExpedition 不能同时为 true' });
      }
      const incDockRes = parseStrictBool(body.includeDock, 'includeDock', false);
      if (!incDockRes.ok) return sendJson(res, 400, { error: incDockRes.error });
      const excDockRes = parseStrictBool(body.excludeDock, 'excludeDock', true);
      if (!excDockRes.ok) return sendJson(res, 400, { error: excDockRes.error });
      if (body.includeDock !== undefined && incDockRes.value && body.excludeDock !== undefined && excDockRes.value) {
        return sendJson(res, 400, { error: '冲突参数: includeDock 与 excludeDock 不能同时为 true' });
      }
      const onlyHealthyRes = parseStrictBool(body.onlyHealthy, 'onlyHealthy', false);
      if (!onlyHealthyRes.ok) return sendJson(res, 400, { error: onlyHealthyRes.error });
      // Same conflict rule as CLI (--healthy vs --include-exp / --include-dock)
      if (onlyHealthyRes.value && (incDockRes.value || incExpRes.value)) {
        return sendJson(res, 400, { error: '冲突参数: onlyHealthy（仅可用舰，已排除入渠/远征/中大破）与 includeDock / includeExpedition 不能同时为 true' });
      }
      const assumeHqSubRes = parseStrictBool(body.assumeHqSub, 'assumeHqSub', false);
      if (!assumeHqSubRes.ok) return sendJson(res, 400, { error: assumeHqSubRes.error });
      const noEmpRes = parseStrictBool(body.noEmpirical, 'noEmpirical', false);
      if (!noEmpRes.ok) return sendJson(res, 400, { error: noEmpRes.error });
      const useEmpRes = parseStrictBool(body.useEmpirical, 'useEmpirical', true);
      if (!useEmpRes.ok) return sendJson(res, 400, { error: useEmpRes.error });
      const allowVanguardRes = parseStrictBool(body.allowVanguard, 'allowVanguard', false);
      if (!allowVanguardRes.ok) return sendJson(res, 400, { error: allowVanguardRes.error });
      const allowDamconRes = parseStrictBool(body.allowDamcon, 'allowDamcon', false);
      if (!allowDamconRes.ok) return sendJson(res, 400, { error: allowDamconRes.error });
      // Wave 35: keep the port's ex-slot items locked (default false = joint main + ex-slot allocation)
      const keepExSlotRes = parseStrictBool(body.keepExSlot, 'keepExSlot', false);
      if (!keepExSlotRes.ok) return sendJson(res, 400, { error: keepExSlotRes.error });

      const excludeExpedition = incExpRes.value ? false : excExpRes.value;
      const excludeDock = incDockRes.value ? false : excDockRes.value;
      const assumeHqSub = assumeHqSubRes.value;
      const useEmpirical = noEmpRes.value ? false : useEmpRes.value;
      const compRes = await resolveRequestCompData(body, useEmpirical);
      if (!compRes.ok) return sendJson(res, 400, { error: compRes.error });
      let maxWallMs = undefined;
      if (body.maxWallMs !== undefined && body.maxWallMs !== null && body.maxWallMs !== '') {
        const mwRes = parseStrictInt(body.maxWallMs, 'maxWallMs', 2000, 115000);
        if (!mwRes.ok) return sendJson(res, 400, { error: mwRes.error });
        maxWallMs = mwRes.value;
      }
      let multiStart = undefined;
      if (body.multiStart !== undefined && body.multiStart !== null && body.multiStart !== '' && body.multiStart !== 'auto') {
        const msRes = parseStrictInt(body.multiStart, 'multiStart', 1, 4);
        if (!msRes.ok) return sendJson(res, 400, { error: msRes.error });
        multiStart = msRes.value;
      }
      // Wave 26 (Phase A): fixed roster / exclusion / task constraints -> 400 on bad input or conflicting options
      const phaseARes = parsePhaseAOptimizeFields(body, port);
      if (!phaseARes.ok) return sendJson(res, 400, { error: phaseARes.error });
      const phaseAOpts = phaseARes.opts;
      try {
        FC.validateTaskAndRosterInputs(port, {
          ...phaseAOpts, mustInclude, minLv: minLvRes.value, excludeExpedition, excludeDock, onlyHealthy: onlyHealthyRes.value,
        });
      } catch (err) {
        return sendJson(res, 400, { error: err.message, ...(err.code ? { code: err.code } : {}) });
      }
      // Phase L (L45 contract): body.lbas -> constraints.lbas { mode, squadrons?, targets?, raid, condPolicy, countPolicy,
      // release }; maps without LBAS + mode != off -> 400; the optimizer validates the rest (L4)
      const lbasOptBody = parseLbasBody(body, 'opt');
      if (!lbasOptBody.ok) return sendJson(res, lbasOptBody.status, { error: lbasOptBody.error, code: lbasOptBody.code });
      let optLbas = null;
      // review (release gaps): { mode: 'off', release: true } -> constraints.lbas { mode: 'off', release: true }
      const optLbasOn = lbasOptBody.on;
      if (lbasOptBody.on || (lbasOptBody.req && lbasOptBody.req.release)) {
        try {
          optLbas = LIO.resolveRequest(lbasOptBody.req, { port, mapDef: getMapDef(body.mapId), kind: 'opt', fleetShips: [], gaugePhase });
        } catch (err) {
          return sendJson(res, 400, lbasErrorBody(err));
        }
      }
      const lbasOptEcho = optLbas ? { lbasRequest: { mode: optLbas.mode, release: lbasOptBody.req.release, lines: optLbas.lines, warnings: optLbas.warnings, constraint: optLbas.constraint } } : {};
      const lbasOptHint = !optLbasOn && LIO.lbasHintText(getMapDef(body.mapId), port, 'opt') ? { lbasHint: LIO.lbasHintText(getMapDef(body.mapId), port, 'opt') } : {};
      const optRaidOff = !!(optLbasOn && optLbas && optLbas.constraint && optLbas.constraint.raid === 'off');
      // Wave 104 M2: body.support -> constraints.support (shape / map checked here: 400 INVALID_SUPPORT; fixed fleets resolved and
      // checked by the optimizer, whose 400s the worker forwards)
      let optSupport = null;
      if (body.support !== undefined && body.support !== null && body.support !== '' && body.support !== 'off' && body.support !== false) {
        try {
          if (SPP.validateSupportConstraint(body.support, getMapDef(body.mapId))) optSupport = body.support;
        } catch (err) {
          return sendJson(res, err.statusCode || 400, { error: err.message, code: err.code || 'INVALID_SUPPORT' });
        }
      }
      const annotateItemDeploy = (item) => {
        if (item && item.result && item.result.lbas && item.lbas && item.lbas.options) LIO.annotateDeploy(item.result.lbas, item.lbas.options, port, getMapDef(body.mapId));
      };
      // Wave 72: a default global run searches to convergence under a safety cap (globalOptimizer SAFETY_REF_MS, widened on
      // slower machines up to SAFETY_MAX_MS, both x max(1, budget / 6.5)): the request timeout allows the largest such cap plus
      // a margin; an explicit maxWallMs keeps the old timeout (a real-time limit). Wave 75: x (1 + union branches), as the cap
      const timeoutMs = mode === 'global' && maxWallMs == null
        ? Math.round(GO_SAFETY_MAX_MS * Math.max(1, budgetRes.value / 6500) * (1 + GO_UNION.branches.length)) + 60000
        : Math.min(120000, Math.max(60000, Math.round(budgetRes.value) * 6 + 20000));
      const commonOpts = {
        objective,
        hqLevel: hqRes.value,
        gaugePhase,
        ...(gaugeLeft != null ? { gaugeLeft } : {}), ...(tpLeft != null ? { tpLeft } : {}), // (Wave 61)
        assumeHqSub,
        useEmpirical,
        bucketCost: bucketCostRes.value,
        repairMinuteCost: costRes.repairMinuteCost,
        minS: minSRes.value,
        ...(maxSorties != null ? { maxSorties } : {}), // (Wave 61b)
        minLv: minLvRes.value,
        flagshipTypes,
        mustInclude,
        onlyHealthy: onlyHealthyRes.value,
        excludeExpedition,
        excludeDock,
        useSnapshotCond,
        condOverride,
        strongMaelstromProb,
        allowVanguard: allowVanguardRes.value,
        allowDamcon: allowDamconRes.value,
        ...(keepExSlotRes.value ? { keepExSlot: true } : {}),
        seed,
        // Parallel MC workers per optimization: share the cores between the optimize lane's concurrent jobs
        // (env KC_WORKERS, as for the CLI, caps it -- the test runner sets it; results do not depend on the worker count)
        workers: Math.max(0, Math.min(12, Math.floor((require('os').cpus().length - 2) / MAX_CONCURRENT_WORKERS), /^\d+$/.test(process.env.KC_WORKERS || '') ? Number(process.env.KC_WORKERS) : Infinity)),
        budgetMs: budgetRes.value,
        ...(maxWallMs != null ? { maxWallMs } : {}),
        finalTrials: finalTrialsRes.value,
        ...(compRes.compModel ? { compModel: compRes.compModel } : {}),
        ...phaseAOpts,
        ...costRes.extra,
        ...(sparkleRes.value > 0 ? { compareSparkle: sparkleRes.value } : {}),
        ...(mode === 'global' && paretoRes.value ? { pareto: true, ...(paretoGapPct != null ? { paretoGapPct } : {}) } : {}),
        ...(mode === 'global' && stage3Mode ? { stage3Mode } : {}),
        ...(mode === 'global' && sGuardRes.value ? { sGuard: true } : {}), // (Wave 57b)
        ...(mode === 'global' && multiStart != null ? { multiStart } : {}), // (Block 9 B)
        ...pcOpt.opts,
        objective,
        ...(minRate != null ? { minRate } : {}),
        ...(optLbas ? { lbas: optLbas.constraint } : {}),
        ...(optSupport ? { support: optSupport } : {}), // Wave 104 M2
      };
      const optCfgSig = GPU.configSignature(GPU.loadGpuConfig().config);
      const wRes = await workerRunner.run(
        { type: 'optimize', mode, mapId: body.mapId, commonOpts, compTable: compRes.table },
        timeoutMs,
        (abort) => { res.on('close', () => { if (!res.writableEnded) abort(); }); }
      );
      if (res.writableEnded || res.destroyed) return;
      if (wRes.engineInfo) recordEngine(wRes.engineInfo, optCfgSig);
      // Wave 62: both optimizers simulate nightOnBoss = !isPureASWMap (pure-sub boss maps such as 1-5); echoed so a pushed plan
      // recommends what was simulated (an output-only field: the optimizer results themselves are unchanged)
      const optNightOnBoss = !detectMapCombatTraits(getMapDef(body.mapId)).isPureASWMap;
      if (mode === 'global') {
        const gRes = wRes.gRes;
        const severelyTruncated = !!(gRes.truncatedByWallClock && (gRes.stats?.effectiveFinalTrials || 0) < 1000);
        // Wave 36: Chinese stage names of the recorded cuts; truncationMild = only optional searches were cut (only when truncated)
        const truncDesc = gRes.truncatedByWallClock ? describeTruncation(gRes.stats?.truncatedStages) : null;
        sendJson(res, 200, {
          elapsedMs: gRes.elapsedMs,
          queueWaitMs: wRes.queueWaitMs ?? 0,
          totalElapsedMs: wRes.totalElapsedMs ?? gRes.elapsedMs,
          ...(wRes.engineInfo ? { engineInfo: wRes.engineInfo } : {}),
          truncatedByWallClock: !!gRes.truncatedByWallClock,
          // Route census / short simulation (stage1) cut short => the candidate pool itself is incomplete, not just less precise
          // (Wave 102: not the optional Stage 1 steps -- searchIncompleteOf)
          searchIncomplete: searchIncompleteOf(gRes.stats?.truncatedStages),
          severelyTruncated,
          ...(truncDesc ? { truncatedStageNames: truncDesc.names, truncationMild: truncDesc.optionalOnly, ...(truncDesc.optionalOnly ? { truncationMildEffect: optionalCutText(gRes.stats?.truncatedStages) } : {}) } : {}), // (Wave 103: what the optional cut costs)
          ...(gRes.stats?.templateBaselineCut ? { templateBaselineNotice: templateBaselineCutText(gRes.stats.templateBaselineCut) } : {}),
          ...(gRes.speedScale ? { speedScale: gRes.speedScale } : {}), // (Wave 71)
          mode: 'global',
          mapId: body.mapId,
          hqLevel: hqRes.value,
          gaugePhase,
          nightOnBoss: optNightOnBoss, // Wave 62: the boss night setting the TOP was simulated with (POI plan push)
          ...(gaugeLeft != null ? { gaugeLeft } : {}), ...(tpLeft != null ? { tpLeft } : {}), // (Wave 61)
          ...(tpNotice ? { tpNotice } : {}), // (Wave 61: transport map optimised with another objective)
          ...(maxSorties != null ? { maxSorties } : {}), // (Wave 61b)
          ...(OBJ.isTpObjective(objective) ? { objective } : {}), // (Wave 61b: tp / costPerTpClear echoed)
          minLv: minLvRes.value,
          assumeHqSub,
          useEmpirical,
          condUsed: gRes.condUsed ?? (useSnapshotCond ? 'snapshot' : (condOverride ?? 49)),
          compWeightMode: gRes.top?.[0]?.result?.compWeightMode || (useEmpirical ? 'empirical' : 'wiki-equal'),
          ...(gRes.top?.[0]?.result?.compPrior ? { compPrior: gRes.top[0].result.compPrior } : {}), // Wave 33b (rates maps only)
          compData: gRes.top?.[0]?.result?.compData ?? compRes.fingerprint,
          compDataNotice: gRes.top?.[0]?.result?.compDataNotice ?? compRes.notice ?? null,
          excludeExpedition,
          excludeDock,
          bucketRule: costRes.rule, // Wave 37: 'time' (default) | 'legacy'
          costWeights: costRes.costWeights,
          ...(costRes.info ? { costModel: costRes.info } : {}),
          ...(costRes.hint ? { costHint: costRes.hint } : {}), // Wave 37
          ...(gRes.paretoAlt !== undefined ? { paretoAlt: gRes.paretoAlt } : {}),
          ...(gRes.costTieHint ? { costTieHint: gRes.costTieHint } : {}), // Wave 65 (#2 tied with #1, >= 10 % cheaper per objective unit)
          ...(gRes.skeletonSpace ? { skeletonSpace: gRes.skeletonSpace } : {}), // Wave 66 (Stage 1 skeleton space above the cap: per-stratum ways / enumerated)
          ...(gRes.sparkleCompareSkipped ? { sparkleCompareSkipped: gRes.sparkleCompareSkipped } : {}),
          ...(gRes.supportCompareSkipped ? { supportCompareSkipped: gRes.supportCompareSkipped } : {}), // Wave 104 M3
          seed: gRes.seed,
          stats: gRes.stats,
          baseline: gRes.baseline,
          // Wave 26: echoed for the UI (null when not used)
          fixedRoster: gRes.stats?.fixedRoster ?? null,
          taskConstraints: gRes.stats?.taskConstraints ?? null,
          // Wave 28 (only when used)
          ...(pcOpt.preset ? { preset: { name: pcOpt.preset.name, year: pcOpt.preset.year, nodes: pcOpt.presetNodes, notes: pcOpt.presetNotes, info: PRESETS.SANMA_INFO } } : {}),
          ...(gRes.metricTargets ? { metricTargets: gRes.metricTargets, metricTargetsText: gRes.metricTargetsText } : {}),
          // Wave 31 (only with target counts): the objective actually optimised (perCost / preset may change it) + minRate
          ...(gRes.metricTargets ? { objective: gRes.objective, ...(OBJ.isCostCountObjective(gRes.objective) ? { minRate: OBJ.minRateOf({ minRate }) } : {}) } : {}),
          ...mapWarningsField(body.mapId, optLbasOn, optRaidOff),
          ...lbasOptEcho,
          ...(optLbasOn ? { lbasMode: gRes.lbasMode != null ? gRes.lbasMode : null } : {}),
          ...lbasOptHint,
          top: optLbas ? (gRes.top || []).map((t) => { annotateItemDeploy(t); return t; }) : gRes.top,
        });
      } else {
        sendJson(res, 200, {
          elapsedMs: wRes.elapsedMs,
          queueWaitMs: wRes.queueWaitMs ?? 0,
          totalElapsedMs: wRes.totalElapsedMs ?? wRes.elapsedMs,
          ...(wRes.engineInfo ? { engineInfo: wRes.engineInfo } : {}),
          mode: 'template',
          ignoredOptions: templateIgnored,
          mapId: body.mapId,
          hqLevel: hqRes.value,
          gaugePhase,
          nightOnBoss: optNightOnBoss, // Wave 62 (see the global response)
          ...(gaugeLeft != null ? { gaugeLeft } : {}), ...(tpLeft != null ? { tpLeft } : {}), // (Wave 61)
          ...(tpNotice ? { tpNotice } : {}), // (Wave 61: transport map optimised with another objective)
          ...(maxSorties != null ? { maxSorties } : {}), // (Wave 61b)
          ...(OBJ.isTpObjective(objective) ? { objective } : {}), // (Wave 61b: tp / costPerTpClear echoed)
          minLv: minLvRes.value,
          assumeHqSub,
          useEmpirical,
          condUsed: wRes.top?.[0]?.condUsed ?? (useSnapshotCond ? 'snapshot' : (condOverride ?? 49)),
          compWeightMode: wRes.top?.[0]?.result?.compWeightMode || (useEmpirical ? 'empirical' : 'wiki-equal'),
          ...(wRes.top?.[0]?.result?.compPrior ? { compPrior: wRes.top[0].result.compPrior } : {}), // Wave 33b (rates maps only)
          compData: wRes.top?.[0]?.result?.compData ?? compRes.fingerprint,
          compDataNotice: wRes.top?.[0]?.result?.compDataNotice ?? compRes.notice ?? null,
          excludeExpedition,
          excludeDock,
          bucketRule: costRes.rule, // Wave 37: 'time' (default) | 'legacy'
          costWeights: costRes.costWeights,
          ...(costRes.info ? { costModel: costRes.info } : {}),
          ...(costRes.hint ? { costHint: costRes.hint } : {}), // Wave 37
          // Template-mode array stats (candidates / filteredLowReach / reorderedByTiebreak), forwarded separately by the worker
          templateStats: wRes.topStats ?? null,
          ...(wRes.topStats?.finalTrialsReduced ? { finalTrialsReduced: wRes.topStats.finalTrialsReduced } : {}), // Wave 36
          // Wave 26: echoed for the UI (null when not used)
          fixedRoster: wRes.topStats?.fixedRoster ?? null,
          taskConstraints: wRes.topStats?.taskConstraints ?? null,
          ...mapWarningsField(body.mapId, optLbasOn, optRaidOff),
          ...lbasOptEcho,
          ...(optLbasOn ? { lbasMode: wRes.topStats?.lbasMode ?? wRes.top?.lbasMode ?? null } : {}),
          ...lbasOptHint,
          top: optLbas && Array.isArray(wRes.top) ? wRes.top.map((t) => { annotateItemDeploy(t); return t; }) : wRes.top,
        });
      }
      return;
    }

    sendJson(res, 404, { error: 'Not Found' });
  } catch (err) {
    if (res.writableEnded || res.destroyed) return;
    const status = err && err.statusCode ? err.statusCode : 500;
    // Log full stack only on unexpected 500 errors; expected 503/504 (queue full / timeout) log a concise warning (Audit #5 P3)
    if (status === 500) console.error(err);
    else if (status > 500) console.warn(`[server] HTTP ${status}: ${err.message || String(err)}`);
    const extra = status === 413 ? { Connection: 'close' } : {};
    if (err && err.retryAfterSec) extra['Retry-After'] = String(err.retryAfterSec);
    sendJson(res, status, {
      error: err.message || String(err),
      ...(err && err.code ? { code: err.code } : {}),
      ...(err && err.details !== undefined && status < 500 ? { details: err.details } : {}),
    }, extra);
  }
  });
  server.on('close', () => workerRunner.shutdown());
  return server;
}

if (require.main === module) {
  let listenPort;
  try {
    listenPort = resolveListenPort(process.argv[2]); // Wave 62: `node src/server.js [port]`
  } catch (err) {
    console.error(`错误: ${err.message}`);
    process.exit(1);
  }
  listenLocal(createAppServer(), listenPort);
  // Block 9 B: the GPU qualification set, built once per kernel version from the user's port (kernelSim.ensureQualSetAsync; the
  // expected values are computed in the native thread pool, the server keeps answering meanwhile)
  if (KS.autoQualSetAllowed()) setImmediate(() => {
    let port = null;
    try { port = loadPort(); } catch (_) { return; }
    qualBuildState.building = true;
    qualBuildState.lastError = null;
    KS.ensureQualSetAsync(port).then((r) => {
      qualBuildState.building = false;
      qualBuildState.lastBuild = { ...r, builtAt: new Date().toISOString() };
      if (r.status === 'built') console.log(`[kcsim] 已用港区舰队生成显卡核对集: ${r.batches} 批 / ${r.loadouts} 个配装 (${r.ms}ms)`);
    }).catch((e) => {
      qualBuildState.building = false;
      qualBuildState.lastError = (e && e.message) || String(e);
      console.log(`[kcsim] 显卡核对集生成失败（显卡照自检结果使用，核显不用）: ${e && e.message}`);
    });
  });
  // Wave 20: warm the live empirical comp store in the background (first full scan; later requests refresh incrementally).
  // Skipped entirely in the test configuration KC_COMP_SOURCE=seed + KC_COMP_NO_LIVE_COUNT=1 (audit19 P3-8).
  const noLiveScan = EC.envDefaults().source === 'seed' && process.env.KC_COMP_NO_LIVE_COUNT === '1';
  if (!noLiveScan) EC.refreshLiveThrottled({ minIntervalMs: 0 }).then((r) => {
    if (r && r.stats) console.log(`[comp] 经验编成实时数据: ${r.stats.observations} 场出击 (${r.stats.files} 个日志, 解析 ${r.stats.parsed}, 复用缓存 ${r.stats.reused}, ${r.stats.elapsedMs}ms)`);
  }).catch(() => {});
}

module.exports = {
  createAppServer,
  resolveListenPort,
  listenLocal,
  resolveRequestCompData,
  getMapDef,
  validateAndBuildFleet,
  checkEquipInventory,
  parseLbasBody,
  checkLocalRequest,
  createWorkerRunner,
  parseStrictInt,
  parseStrictNumber,
  parseStrictBool,
  parseBoolFlag,
  parsePhaseAOptimizeFields,
  parseCostBody,
  parseCompareSparkle,
};
