'use strict';

const fs = require('fs');
const { ETYPE, STYPE, FORMATIONS } = require('./constants');
const { withRng, createTrialRngs, createLbasRng, createSupportRng, createDetectRng, createNodeCombatRng, createKeyedCombatRng, DETECT_SEED_SALT, mulberry32, binomialCI95Pct, binomialCI95BoundsPct } = require('./rng');
const {
  cloneShipForSortie,
  calcFleetAirPower,
  calcFleetLoS33,
  simulateBattle,
  isTaiha,
  isChuuhaOrWorse,
  hasDamcon,
  applyFlagshipDamecon,
} = require('./combat');
const { createSortieSpecialState } = require('./specialAttacks');
// Phase D (E1 / E2): route context (visited nodes + validated player branch choices)
const RK = require('../data/routeKit');
const { makeRouteCtx, resolveRouteChoices } = RK;
// Wave 61: transport (TP) gauges -- every TP code path below is gated on mapDef.gauge.tp (TR.isTpGauge): no RNG draw, no new
// result key on any other map
const TR = require('./transport');
// Phase L (LBAS, design_lbas §2.3): land-based air squadrons. Every LBAS code path below is gated on options.lbas != null
// (and a non-null prepared object), so runs without LBAS take the original code path (no RNG draw, no new result key).
const LB = require('./lbas');
// Raid sub-stream salt (addendum P3: base air raids draw from their own stream so raid on / off comparisons stay paired).
// Direct simulateOneSortie callers without options.lbasRaidRng draw raids from the ambient Math.random (lbas.js maybeRaid).
const LBAS_RAID_SEED_SALT = 0x52414944; // 'RAID'
const isLbasBattleType = (t) => t === 'battle' || t === 'boss' || t === 'air_raid' || t === 'aerial_battle' || t === 'night_start';
// Wave 104: support expedition fleets (前衛支援 / 艦隊決戦支援). Every support code path is gated on options.support != null and a
// non-null prepared object: runs without support draw no extra random number and get no new result key. Streams per trial: one
// arrival stream and one attack stream per support fleet (createSupportRng with these salts), so the arrival rolls of two plans
// with the same arrival rate stay paired whatever their support fleets do.
const SP = require('./support');
const SUPPORT_SEED_SALT = { nodeArrive: 0x53504e41, nodeAttack: 0x53504e42, bossArrive: 0x53504241, bossAttack: 0x53504242 };
// Wave 27 (Phase B): resource weights / bucket threshold (default = undefined -> original expressions, bit-identical)
// Wave 37: bucket rule 'time' (default) / 'legacy' (= the Wave 27 rule, bit-identical); see costModel.js
const { normalizeResourceWeights, validateBucketMinMinutes, classifyRepair, fillResourceWeights, bucketRuleError, resolveTimeRule,
  naturalBucketFraction, DEFAULT_BUCKET_COST, DEFAULT_REPAIR_MINUTE_COST, DEFAULT_BUCKET_MINUTES } = require('./costModel');
// DEFAULT_BUCKET_COST = 300 (opportunity cost per bucket); DEFAULT_REPAIR_MINUTE_COST = 1.5 (legacy rule: per unbucketed light-damage
// repair minute; the time rule prices natural repair at bucketCost / bucketMinutes unless repairMinuteCost is set)

// Load optional local HQ-stratified empirical enemy composition weights (NOT wiki; gated under useEmpirical)
// Warn explicitly on parse/read failure instead of silently swallowing errors (Audit #4 P2).
// Wave 20: EMPIRICAL_COMP_WEIGHTS is now the bundled SEED table (used when no poi log directory is readable or with
// --comp-source seed / KC_COMP_SOURCE=seed). The table actually used by a run is resolved by src/data/empiricalComps.js
// getCompTable(): live incremental aggregation of the local poi battle-detail logs (optionally cut off at compAsOf).
const { countNewerSortieLogs } = require('../data/battleLogs');
const EC = require('../data/empiricalComps');
const EMPIRICAL_COMP_WEIGHTS_PATH = EC.SEED_PATH;
function loadEmpiricalCompWeights(filePath = EMPIRICAL_COMP_WEIGHTS_PATH) {
  return EC.loadSeedTable(filePath);
}
const EMPIRICAL_COMP_WEIGHTS = loadEmpiricalCompWeights();

function badOption(msg) {
  const err = new Error(msg);
  err.statusCode = 400;
  return err;
}

// Resolve the comp table for a run: explicit options.empiricalCompWeights (custom table) > options.compAsOf / compSource
// > the process default (table installed by computeWorker, else KC_COMP_ASOF / KC_COMP_SOURCE, else live-or-seed).
function resolveCompTableForOptions(options = {}) {
  if (options.empiricalCompWeights !== undefined && options.empiricalCompWeights !== null) return options.empiricalCompWeights;
  const hasAsOf = options.compAsOf !== undefined && options.compAsOf !== null && options.compAsOf !== '';
  const hasSrc = options.compSource !== undefined && options.compSource !== null && options.compSource !== '' && options.compSource !== 'auto';
  let asOf;
  if (hasAsOf) {
    const a = EC.parseAsOf(options.compAsOf);
    if (!a.ok) throw badOption(a.error);
    asOf = a.value;
  }
  let source;
  if (hasSrc) {
    const sv = EC.parseSource(options.compSource);
    if (!sv.ok) throw badOption(sv.error);
    source = sv.value;
  }
  return EC.getCompTable({ asOf, source });
}

// Check whether local poi battle-detail logs contain newer battles than empirical_comp_weights.json (scannedMaxTs / scannedMaxDate / dateRange[1]),
// or whether current HQ level exceeds empirical_comp_weights.json hqRange[1]. Non-throwing (graceful when poi dir unavailable).
// Wave 20: only meaningful for a STATIC table (the seed). The CLI / server no longer call it — live data is refreshed
// incrementally and never stale; seed / cut-off information comes from empiricalComps.describeCompData() instead.
function checkEmpiricalCompStaleness(hqLevel = null, tbl = EMPIRICAL_COMP_WEIGHTS, battleDetailDir = null) {
  const hqRange = (tbl && Array.isArray(tbl.hqRange) && tbl.hqRange.length >= 2) ? tbl.hqRange : null;
  const dataMaxTs = (tbl && Number.isFinite(Number(tbl.scannedMaxTs)) && Number(tbl.scannedMaxTs) > 0)
    ? Number(tbl.scannedMaxTs)
    : null;
  const dataDateMax = (tbl && typeof tbl.scannedMaxDate === 'string' && tbl.scannedMaxDate)
    ? tbl.scannedMaxDate
    : ((tbl && Array.isArray(tbl.dateRange) && tbl.dateRange.length >= 2) ? tbl.dateRange[1] : null);
  const hqExceedsMax = !!(hqLevel != null && hqRange && Number(hqLevel) > Number(hqRange[1]));

  let latestBattleDate = null;
  let latestBattleTs = null;
  let newerFiles = 0;
  let dateStale = false;
  if (dataMaxTs || dataDateMax) {
    // Wave 62: the shared battle-log resolver (POI_BATTLE_DIR > POI_DATA_DIR/battle-detail > platform poi folder)
    const dir = battleDetailDir || EC.resolvePoiBattleDir();
    if (dir) {
      try {
        if (fs.existsSync(dir)) {
          const cutoffMs = dataMaxTs || Date.parse(`${dataDateMax}T23:59:59.999Z`);
          if (Number.isFinite(cutoffMs)) {
            // Wave 19 (第六次复审 P3): count only NEW real sortie battles (演習 / practice logs and corrupt files excluded),
            // i.e. effective battles rather than raw .json.gz files. audit18 P3-5: helper lives in src/data/battleLogs.js
            // (no runtime require of scripts/) and caches by directory mtime + per-file mtime/size (no gunzip per /api/port).
            const nw = countNewerSortieLogs(dir, cutoffMs);
            newerFiles = nw.newerSortieFiles;
            if (newerFiles > 0 && nw.latestSortieTs) {
              latestBattleTs = nw.latestSortieTs;
              latestBattleDate = new Date(latestBattleTs).toISOString().slice(0, 10);
              dateStale = true;
            }
          }
        }
      } catch (_) {
        // Ignore permission/read errors (e.g. sandboxed environments)
      }
    }
  }

  const warnings = [];
  if (hqExceedsMax) {
    warnings.push(`当前司令部 Lv${hqLevel} 已超出本地经验编成表上限 (Lv${hqRange[1]})，超出窗口的节点将回退 Wiki 等权（胜率可能偏悲观），可用 node scripts/build_comp_weights.js 重新导出种子表。`);
  }
  if (dateStale) {
    const fmtTs = (ts) => new Date(ts).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
    const tblDate = dataDateMax || new Date(dataMaxTs).toISOString().slice(0, 10);
    // Same calendar date (table cut mid-day): "已更新至 X … 仅含至 X" read as a contradiction -> state the exact cut-off instead
    const sameDay = latestBattleDate === tblDate;
    const tblCut = sameDay && dataMaxTs ? fmtTs(dataMaxTs) : tblDate;
    const latestTxt = sameDay ? fmtTs(latestBattleTs) : latestBattleDate;
    warnings.push(`本地 poi 战斗记录已更新至 ${latestTxt}（经验编成表截止 ${tblCut} 之后新增 ${newerFiles} 场出击战斗，不含演习），可用 node scripts/build_comp_weights.js 重新导出种子表（实时模式会自动纳入）。`);
  }
  return {
    stale: hqExceedsMax || dateStale,
    hqExceedsMax,
    dateStale,
    hqRange,
    dataDateMax,
    dataMaxTs,
    latestBattleDate,
    latestBattleTs,
    newerFiles,
    warnings,
    warning: warnings.length ? warnings.join(' ') : null,
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Empirical comp weight models (Wave 20).
//
// 'smooth' (empirical-Bayes / Dirichlet shrinkage toward the wiki pool):
//   for target HQ h every observation at HQ h_obs contributes a kernel weight k(|h_obs - h|) (bandwidth b);
//   per distinct composition key K (ships CSV) the effective count is m_K = sum k; the key weight is
//   W_K = m_K + tau * p_K with p_K = (#pool entries with key K) / (#pool entries) = the wiki equal-weight prior over the
//   (phase / HQ-bracket filtered) pool; W_K is split equally among the duplicated entries of key K (Wave 19 P2-12 semantics),
//   i.e. entry weight = m_K / dup_K + tau / N. No hard threshold: 0 samples -> exactly the wiki pool, many samples ->
//   empirical frequencies, continuous in h and in the sample counts. Observations far from h (e.g. HQ beyond the logged
//   range) fade out through the kernel instead of a hard "HQ exceeds table" switch.
//   Per node: effective sample size effN = sum k, prior share tau / (effN + tau).
//
// 'window' (pre-Wave-20 legacy; compModel: 'window' / KC_COMP_MODEL=window / table.model = 'window'):
//   W_K = n_K + alpha (alpha=0.5) pooled over the HQ window [hq-10, hq+5] -> doubled window -> all HQ (only while
//   hq <= table hqRange[1]); nodes with < minSamples (10) at every level fall back to wiki equal weights.
// ---------------------------------------------------------------------------------------------------------------------
const EMPIRICAL_WINDOW_LEVELS = ['hq', 'hqWide', 'allHq'];
const COMP_MODELS = new Set(['smooth', 'window']);
// Parameter selection (Wave 20, local poi logs 2026-11-15..29, 1067 sortie battles / 1066 multi-comp node events, read-only):
// grid kernel {gauss, exp, tri} x b {3..70, inf} x tau {0.25..16}; criterion = predictive log-likelihood of the observed
// composition at each node (natural log, higher = better), compared on the same events with the legacy window model:
//   * prequential (train = all battles strictly before each event): window -1462.9, wiki -1676.5, gauss b=16 tau=6 -1425.9
//     (paired dLL = +37.0, SE 9.5) — b16/tau6 was chosen after seeing all events, so this is NOT an out-of-sample estimate;
//   * honest rolling-origin nested check (select b x tau only on the events before the split, score the selected model after
//     it; audit19 oos_indep.js), dLL vs window at splits 0.3/0.4/0.5/0.6/0.7/0.8: +9.8±7.2 / +13.6±7.5 / +10.1±8.3 /
//     +3.0±7.2 / -0.2±6.5 / -1.3±6.2 -> smooth is never clearly worse than window; the gain is concentrated in the early
//     small-sample period (where window fell back to wiki), later the two are about tied. (The "+8.7 nested" quoted before
//     audit19 was the fixed b16/tau6 on the last 35%; selecting on the first 65% alone picks b=inf tau=4, dLL ~ -0.1.)
//   * static 70/30 time split: dLL = -3.5 (SE 4.2) — a statistical tie with the window model;
//   * downstream whole-sortie boss-S out of sample (train before the 35% / 50% / 70% file, replay later sorties):
//     sum z^2 over maps window 99.0 / 25.9 / 20.6 vs smooth 39.6 / 21.1 / 16.2 vs wiki 62.3 / 23.3 / 13.9 (the 70% split,
//     where wiki equal weights win, is dominated by 1-5 and noisy; 1-5 at the 50% split: real 52%, window 71.4%,
//     smooth 64.9%, wiki 34.5%).
// tau 4..8 and b 12..30 are all within ~1 SE of each other; b=16, tau=6 is a balanced pick, not a significantly better one.
// The data cannot distinguish b=16 from b=inf (one account: HQ and time are strongly confounded). Scripts / reports:
// data/DATA_SOURCES.md「经验编成平滑模型选参」.
//
// Wave 38 (two refinements of the smooth model; both are no-ops on legacy equal-weight pools without HQ structure):
// (1) No cross-HQ-band smoothing (hqBand, default on). When the node's comp list has explicit HQ structure for the drawn gauge phase
//     (minHq / maxHq / phaseHq / weightByHq bands, the optional* bounds under assumeHqSub), the HQ axis 1..120 is cut into bands =
//     maximal runs of consecutive HQ levels on which filterNodeComps gives the same draw distribution (same comps, same weights;
//     formation-only differences ignored -- the local records are counted per composition). A local record counts only when its HQ
//     lies in the target HQ's band; records of other bands get weight 0 (reported as bandExcluded). Rationale: across a band edge the
//     game draws from a different pool, so low-HQ records say nothing about the high-HQ mix (1-5 HQ 19..65 boss logs pulled the HQ 73
//     weights). Inside the band the Gaussian kernel still applies: b = 16 was selected on these logs, published / measured band edges
//     may hide finer HQ dependence, and the kernel only down-weights (never adds) evidence. Nodes whose pool is the same at every HQ
//     (one band 1..120) are bit-identical to the Wave 20 model. Needs the node's comps (nodeDrawPool passes ctx; direct callers of
//     applyEmpiricalCompWeights without ctx keep the unbanded model).
// (2) Prior strength of measured rates (tauRates, default 'auto'). A pool whose prior is a measurement (non-uniform draw weights --
//     KCNav / wiki rates -- or any comp / the node carrying rateN) is shrunk with tau_r = max(tau, n*C / (n + C)) instead of tau:
//     n = the measured battles behind the pool's weights at this HQ band / phase (rateN, see poolRateN; maps without it: n =
//     rateNDefault 200), C = tauRatesCap 100. Enemy comps given HQ / phase / gauge are game-random and independent of the player's
//     fleet, so a KCNav band with n battles is worth ~n local records (Dirichlet prior of strength n = pooling the two samples);
//     C caps it for systematic error (6-month window drift, approximate band edges, phase / HQ mix inside a band): a prior error
//     of ~+-4.5 pp at p ~ 0.3 is p(1-p) / (C + 1) with C ~ 100, and the two error sources add (1/tau_r = 1/n + 1/C). So ~70..100 local
//     in-band records halve a large KCNav prior (was 6); local data still dominate when numerous, and nodes without measured rates
//     keep tau. Equal-weight pools without rateN (every legacy wiki pool) keep tau = 6 exactly.
// User overrides (library options.compSmooth / table.smooth, resolveCompModel): tau, bandwidth, kernel as before; tauRates
// ('auto' | number >= 0: a fixed prior strength for measured pools), tauRatesCap (> 0, Infinity = tau_r = n), rateNDefault (> 0),
// hqBand (false = smooth across bands as before). An explicit tau WITHOUT tauRates also fixes tauRates = tau (pre-Wave-38 behaviour:
// one tau for every pool). --comp-model window ignores both refinements (legacy model).
const COMP_SMOOTH_DEFAULTS = Object.freeze({ kernel: 'gauss', bandwidth: 16, tau: 6, tauRates: 'auto', tauRatesCap: 100, rateNDefault: 200, hqBand: true });
const COMP_MODEL_DEFAULT = 'smooth';

function compKernel(kind, d, b) {
  if (!(b > 0) || !Number.isFinite(b)) return 1; // b = Infinity (or <= 0) -> HQ-agnostic pooling
  if (kind === 'tri') return Math.max(0, 1 - d / b);
  if (kind === 'exp') return Math.exp(-d / b);
  return Math.exp(-0.5 * (d / b) * (d / b));
}

// Sentinel for "comp table already resolved for this run, and there is none" (no live data, no seed): lets runMonteCarlo /
// the optimizers hand one resolution to every trial instead of re-calling getCompTable() per trial / node (audit19 P3-7).
const NO_COMP_TABLE = Object.freeze({ noCompTable: true });
const isNoCompTable = (t) => t === NO_COMP_TABLE;

// Resolved model objects (returned by resolveCompModel) -> memo key. A resolved model passed back in as modelOpts /
// options.compModel is used as-is, so KC_COMP_MODEL is read once per run (runMonteCarlo / optimizer entry), never per node
// (audit19 P2-1).
const resolvedCompModels = new WeakMap();
const COMP_KERNELS = new Set(['gauss', 'exp', 'tri']);
let warnedEnvCompModel = null;
function isResolvedCompModel(m) { return !!m && typeof m === 'object' && resolvedCompModels.has(m); }

function readEnvCompModel() {
  const raw = process.env.KC_COMP_MODEL;
  if (!raw) return null;
  const v = String(raw).trim().toLowerCase();
  if (COMP_MODELS.has(v)) return v;
  if (warnedEnvCompModel !== raw) {
    warnedEnvCompModel = raw;
    console.warn(`[sortie] 忽略无效环境变量 KC_COMP_MODEL="${raw}"（可选: smooth, window），使用默认 ${COMP_MODEL_DEFAULT}`);
  }
  return null;
}

// modelOpts: { model: 'smooth'|'window', bandwidth, tau, kernel } (any subset). Precedence: modelOpts > table.model >
// KC_COMP_MODEL env > COMP_MODEL_DEFAULT; smoothing parameters: modelOpts > table.smooth > COMP_SMOOTH_DEFAULTS.
// Invalid explicit options (library / HTTP callers) throw a 400 error instead of silently falling back (audit19 P3-6);
// an invalid KC_COMP_MODEL env value is ignored with a one-time warning; an invalid table.model falls back to the default.
function resolveCompModel(modelOpts, tbl) {
  if (isResolvedCompModel(modelOpts)) return modelOpts;
  if (isNoCompTable(tbl)) tbl = null;
  const mo = modelOpts || null;
  if (mo && mo.model != null && mo.model !== '' && !(typeof mo.model === 'string' && COMP_MODELS.has(mo.model))) {
    throw badOption(`不支持的经验编成模型: ${String(mo.model)} (可选: smooth, window)`);
  }
  if (mo && mo.kernel != null && !COMP_KERNELS.has(mo.kernel)) throw badOption(`不支持的经验编成核函数: ${String(mo.kernel)} (可选: gauss, exp, tri)`);
  if (mo && mo.bandwidth != null && !(Number(mo.bandwidth) >= 0)) throw badOption(`无效经验编成带宽 bandwidth: ${String(mo.bandwidth)}（需为 ≥0 的数或 Infinity）`);
  if (mo && mo.tau != null && !(Number(mo.tau) >= 0 && Number.isFinite(Number(mo.tau)))) throw badOption(`无效经验编成先验强度 tau: ${String(mo.tau)}（需为 ≥0 的有限数）`);
  // Wave 38 options (see COMP_SMOOTH_DEFAULTS)
  if (mo && mo.tauRates != null && mo.tauRates !== 'auto' && !(typeof mo.tauRates !== 'boolean' && Number(mo.tauRates) >= 0 && Number.isFinite(Number(mo.tauRates)))) {
    throw badOption(`无效实测出现率先验强度 tauRates: ${String(mo.tauRates)}（需为 'auto' 或 ≥0 的有限数）`);
  }
  if (mo && mo.tauRatesCap != null && !(typeof mo.tauRatesCap !== 'boolean' && Number(mo.tauRatesCap) > 0)) throw badOption(`无效实测先验强度上限 tauRatesCap: ${String(mo.tauRatesCap)}（需为 >0 的数或 Infinity）`);
  if (mo && mo.rateNDefault != null && !(typeof mo.rateNDefault !== 'boolean' && Number(mo.rateNDefault) > 0 && Number.isFinite(Number(mo.rateNDefault)))) throw badOption(`无效默认实测样本数 rateNDefault: ${String(mo.rateNDefault)}（需为 >0 的有限数）`);
  if (mo && mo.hqBand != null && typeof mo.hqBand !== 'boolean') throw badOption(`无效 hqBand: ${String(mo.hqBand)}（需为 true / false）`);
  const envModel = readEnvCompModel();
  const tblModel = tbl && typeof tbl.model === 'string' && COMP_MODELS.has(tbl.model) ? tbl.model : null;
  const name = (mo && mo.model) || tblModel || envModel || COMP_MODEL_DEFAULT;
  const ts = (tbl && tbl.smooth) || {};
  const has = (k) => (mo && mo[k] != null) || ts[k] != null;
  const pick = (k) => (mo && mo[k] != null ? mo[k] : (ts[k] != null ? ts[k] : COMP_SMOOTH_DEFAULTS[k]));
  const out = { model: name, kernel: pick('kernel'), bandwidth: Number(pick('bandwidth')), tau: Number(pick('tau')) };
  // Wave 38: an explicit tau without tauRates = one tau for every pool (the pre-Wave-38 model)
  const tr = has('tauRates') ? pick('tauRates') : (has('tau') ? out.tau : COMP_SMOOTH_DEFAULTS.tauRates);
  out.tauRates = tr === 'auto' ? 'auto' : Number(tr);
  out.tauRatesCap = Number(pick('tauRatesCap'));
  out.rateNDefault = Number(pick('rateNDefault'));
  out.hqBand = pick('hqBand') !== false;
  resolvedCompModels.set(out, `${out.model}|${out.kernel}|${out.bandwidth}|${out.tau}|${out.tauRates}|${out.tauRatesCap}|${out.rateNDefault}|${out.hqBand ? 1 : 0}`);
  return out;
}

function compModelOptsFrom(options = {}) {
  if (isResolvedCompModel(options.compModel)) return options.compModel;
  if (!options.compModel && !options.compSmooth) return null;
  return { ...(options.compSmooth || {}), ...(options.compModel ? { model: options.compModel } : {}) };
}

function describeCompModel(m) {
  if (!m) return null;
  if (m.model === 'window') return 'window(HQ[-10,+5]→×2→不分HQ, n≥10, α=0.5)';
  // Wave 38: the default rate-prior / band settings are implied (string unchanged); non-default ones are appended
  const D = COMP_SMOOTH_DEFAULTS;
  const extra = [];
  if (m.tauRates != null && m.tauRates !== D.tauRates) extra.push(`τ实测=${m.tauRates}`);
  else if ((m.tauRatesCap != null && m.tauRatesCap !== D.tauRatesCap) || (m.rateNDefault != null && m.rateNDefault !== D.rateNDefault)) {
    extra.push(`τ实测=auto(上限${m.tauRatesCap != null ? m.tauRatesCap : D.tauRatesCap}, 缺省n=${m.rateNDefault != null ? m.rateNDefault : D.rateNDefault})`);
  }
  if (m.hqBand === false) extra.push('跨HQ分段平滑');
  return `smooth(${m.kernel}, b=${m.bandwidth}, τ=${m.tau}${extra.length ? `, ${extra.join(', ')}` : ''})`;
}

// ---- memo (audit19 P2-1). The weights of a node are a pure function of (node record, table-level window parameters, HQ,
// resolved model, pool entries); the Monte Carlo loop asks for the same handful of combinations thousands of times.
// Cached in a WeakMap keyed by the node record object tbl.maps[mapId][nodeId] (every live / asOf / seed table version is
// aggregated into fresh objects, so versions never mix; replacing tbl.maps or a node record — as tests do on the seed —
// also invalidates naturally) under `${hq}|${modelKey}|${windowParams}|${poolIds}`. Pool entries are identified by object
// identity (per-object integer id), not by ships CSV, so two filtered pools whose duplicate-key entries differ in formation /
// phase data never share a result. Node records are treated as immutable once used (counts are never edited in place).
const compObjIds = new WeakMap();
let compObjIdSeq = 0;
const compKeyCache = new WeakMap();
const compWeightMemo = new WeakMap(); // node record -> Map(key -> result template)
const COMP_MEMO_MAX = 4096;           // per node record; cleared when exceeded (defensive bound)
function compObjId(c) {
  let id = compObjIds.get(c);
  if (id === undefined) { id = ++compObjIdSeq; compObjIds.set(c, id); }
  return id;
}
function compKeyOf(c) {
  let k = compKeyCache.get(c);
  // Phase L (addendum P3): an enemy combined-fleet comp is keyed by main + escort ('|' separator); single-fleet keys unchanged
  if (k === undefined) { k = c.escort ? `${c.ships.join(',')}|${c.escort.join(',')}` : c.ships.join(','); compKeyCache.set(c, k); }
  return k;
}

// ---- Wave 38 (1): HQ bands of a node's comp list. Band ids per HQ level 1..120 for (comps, gauge phase, assumeHqSub): a new band
// starts wherever filterNodeComps(comps, h, phase) gives a different draw distribution than at h - 1 (comp keys + weights; formation
// weights ignored). null = the pool is the same at every HQ (no HQ structure: the unbanded Wave 20 model applies). Cached per comps
// array (map node comp lists are immutable once registered).
const HQ_LEVEL_MAX = 120;
const compHqBandCache = new WeakMap(); // node comps array -> Map(`${phase}|${assumeHqSub}` -> Int16Array | null)
function compHqBandIds(comps, phase, assumeHqSub) {
  if (!Array.isArray(comps) || comps.length < 2) return null;
  let per = compHqBandCache.get(comps);
  if (!per) { per = new Map(); compHqBandCache.set(comps, per); }
  const key = `${phase}|${assumeHqSub ? 1 : 0}`;
  if (per.has(key)) return per.get(key);
  const hqFields = comps.some((c) => c && (c.minHq != null || c.maxHq != null || c.phaseHq || c.weightByHq
    || (assumeHqSub && (c.optionalMinHq != null || c.optionalMaxHq != null || c.optionalPhaseHq))));
  let ids = null;
  if (hqFields) {
    ids = new Int16Array(HQ_LEVEL_MAX + 1);
    let prev = null;
    let id = 0;
    for (let h = 1; h <= HQ_LEVEL_MAX; h++) {
      const sig = filterNodeComps(comps, h, phase, { assumeHqSub }).map((c) => `${compKeyOf(c)}:${c.weight != null ? c.weight : 1}`).join(';');
      if (prev !== null && sig !== prev) id++;
      ids[h] = id;
      prev = sig;
    }
    ids[0] = ids[1];
    if (id === 0) ids = null;
  }
  per.set(key, ids);
  return ids;
}
const clampHq = (h) => Math.min(HQ_LEVEL_MAX, Math.max(1, Math.floor(Number(h)) || 1));
// [lo, hi] (inclusive) of the band holding hqLevel; lo = -Infinity / hi = Infinity at the ends of the HQ axis (records are integers)
const compHqBandSpans = new WeakMap(); // band ids -> [h] -> [lo, hi] (shared, frozen)
function compHqBandOf(ids, hqLevel) {
  if (!ids) return null;
  const h = clampHq(hqLevel);
  let spans = compHqBandSpans.get(ids);
  if (!spans) { spans = []; compHqBandSpans.set(ids, spans); }
  if (spans[h]) return spans[h];
  const id = ids[h];
  let lo = h;
  let hi = h;
  while (lo > 1 && ids[lo - 1] === id) lo--;
  while (hi < HQ_LEVEL_MAX && ids[hi + 1] === id) hi++;
  return (spans[h] = Object.freeze([lo === 1 ? -Infinity : lo, hi === HQ_LEVEL_MAX ? Infinity : hi]));
}

// ---- Wave 38 (2): measured sample size behind a pool's draw weights (optional map data fields, no validation in maps.js needed):
//   comp.rateN = n             KCNav battles of the node behind this comp's draw weight (every HQ / phase), or
//   comp.rateN = [{ maxHq, n, nByPhase?: { pre?, final?, post? } }, ...]
//                              per HQ band like weightByHq (ascending maxHq, the last 120; first band with hq <= maxHq;
//                              nByPhase[phase] wins in that phase, phase 'all' uses n)
//   node.rateN = same shapes, for every comp of the node (comp-level values win)
// The pool's n = the smallest value among the drawn comps that carry one (they normally agree: n counts the node's battles in that
// band / phase), else the node's, else null (-> model.rateNDefault). n = 0 = no measured sample in that band / phase (e.g. wiki
// weights there): tau_r = max(tau, 0) = tau, reported as not measured. Non-numeric / negative / non-finite values are ignored.
function rateNOf(spec, hqLevel, phase) {
  if (spec == null) return null;
  let v = spec;
  if (Array.isArray(spec)) {
    if (!spec.length) return null;
    const b = spec[hqBandIndex(spec, hqLevel)];
    if (!b || typeof b !== 'object') return null;
    v = (phase && phase !== 'all' && b.nByPhase && b.nByPhase[phase] != null) ? b.nByPhase[phase] : b.n;
  }
  return typeof v === 'number' && v >= 0 && Number.isFinite(v) ? v : null;
}
function poolRateN(pool, hqLevel, phase, nodeDef) {
  let n = null;
  for (const c of pool) {
    const v = rateNOf(c.rateN, hqLevel, phase);
    if (v != null && (n == null || v < n)) n = v;
  }
  if (n == null && nodeDef) n = rateNOf(nodeDef.rateN, hqLevel, phase);
  return n;
}
// Per-call extension of the smooth model: { band: [lo, hi] | null, tau, measured, rateN, key }
function compSmoothExt(pool, hqLevel, model, ctx) {
  const phase = ctx && ctx.gaugePhase ? ctx.gaugePhase : 'pre';
  const band = ctx && model.hqBand !== false ? compHqBandOf(compHqBandIds(ctx.comps, phase, !!ctx.assumeHqSub), hqLevel) : null;
  const rateN = poolRateN(pool, hqLevel, phase, ctx && ctx.node);
  const w0 = pool[0].weight != null ? pool[0].weight : 1;
  // rateN 0 = explicitly unmeasured (tau); otherwise rateN or non-uniform weights mark a measured prior
  const measured = rateN === 0 ? false : (rateN != null || !pool.every((c) => (c.weight != null ? c.weight : 1) === w0));
  let tau = model.tau;
  if (measured) {
    if (model.tauRates == null) tau = model.tau;
    else if (model.tauRates !== 'auto') tau = model.tauRates;
    else {
      const n = rateN != null ? rateN : model.rateNDefault;
      const C = model.tauRatesCap;
      tau = Math.max(model.tau, Number.isFinite(C) ? (n * C) / (n + C) : n);
    }
  }
  return { band, tau, measured, rateN, key: `${band ? `${band[0]}~${band[1]}` : ''}|${tau}|${rateN}` };
}

// ctx (Wave 38, optional; nodeDrawPool passes it): { comps: the node's full comp list, gaugePhase, assumeHqSub, node: the node def }
// -> HQ bands (no cross-band smoothing) and the node-level rateN. Without ctx the smooth model is unbanded (pool-level rate prior
// strength still applies: non-uniform pool weights / comp rateN).
function applyEmpiricalCompWeights(mapId, nodeId, pool, hqLevel = 65, useEmpirical = true, customTable = null, modelOpts = null, ctx = null) {
  if (!useEmpirical || !pool || pool.length <= 1) {
    return { pool, usedEmpirical: false, sampleN: 0, windowLevel: null, effN: 0, priorShare: 1 };
  }
  let tbl = customTable !== undefined && customTable !== null ? customTable : EC.getCompTable();
  if (isNoCompTable(tbl)) tbl = null;
  const model = resolveCompModel(modelOpts, tbl);
  const nodeRec = tbl && tbl.maps && tbl.maps[mapId] ? tbl.maps[mapId][nodeId] : null;
  // no node record -> immediate "none" result (nothing to cache)
  if (!nodeRec || typeof nodeRec !== 'object') return computeEmpiricalCompWeights(mapId, nodeId, pool, hqLevel, tbl, model, null);
  const ext = model.model === 'smooth' ? compSmoothExt(pool, hqLevel, model, ctx) : null;
  let memo = compWeightMemo.get(nodeRec);
  if (!memo) { memo = new Map(); compWeightMemo.set(nodeRec, memo); }
  let poolIds = '';
  for (let i = 0; i < pool.length; i++) poolIds += (i ? ',' : '') + compObjId(pool[i]);
  const winKey = model.model === 'window' ? `${tbl.hqWindow}|${tbl.minSamples}|${tbl.alpha}|${Array.isArray(tbl.hqRange) ? tbl.hqRange[1] : ''}` : '';
  const key = `${hqLevel}|${resolvedCompModels.get(model)}|${winKey}|${poolIds}${ext ? `|${ext.key}` : ''}`;
  let r = memo.get(key);
  if (r === undefined) {
    r = computeEmpiricalCompWeights(mapId, nodeId, pool, hqLevel, tbl, model, ext);
    // Unweighted results return the caller's own pool array: store a template and re-attach the current pool on each hit
    if (r.pool === pool) r = { ...r, pool: null, samePool: true };
    if (memo.size >= COMP_MEMO_MAX) memo.clear();
    memo.set(key, r);
  }
  const out = { pool: r.samePool ? pool : r.pool, usedEmpirical: r.usedEmpirical, sampleN: r.sampleN, windowLevel: r.windowLevel, effN: r.effN, priorShare: r.priorShare };
  // Wave 38 diagnostics (smooth model with a node record): prior strength used, measured-prior flag / n, HQ band, excluded records
  // bandExcluded = every local record of the node outside the HQ band (any comp); bandExcludedInPool = those of comps in this pool
  if (ext) Object.assign(out, { tau: r.tau, measuredPrior: ext.measured, rateN: ext.rateN, hqBand: ext.band, bandExcluded: r.bandExcluded || 0, bandExcludedInPool: r.bandExcludedInPool || 0 });
  return out;
}

// Uncached computation (model already resolved). Weighted pools are shared by memo hits: callers must not mutate them.
// ext = compSmoothExt(...) (smooth model; null = Wave 20 defaults: no band, tau = model.tau)
function computeEmpiricalCompWeights(mapId, nodeId, pool, hqLevel, tbl, model, ext = null) {
  const none = (sampleN = 0, priorShare = 1) => ({ pool, usedEmpirical: false, sampleN, windowLevel: null, effN: 0, priorShare });
  // prior share is only defined for the smooth model (null under the legacy window model)
  if (!tbl || !tbl.maps || !tbl.maps[mapId] || !tbl.maps[mapId][nodeId]) return none(0, model.model === 'smooth' ? 1 : null);
  const nodeRec = tbl.maps[mapId][nodeId];
  const byHq = nodeRec.byHq || {};
  const keyOf = compKeyOf;
  const allowedKeys = new Set(pool.map(keyOf));
  const dupCount = new Map();
  for (const c of pool) dupCount.set(keyOf(c), (dupCount.get(keyOf(c)) || 0) + 1);

  if (model.model === 'smooth') {
    const m = new Map();
    let effN = 0;
    let sampleN = 0;
    let bandExcluded = 0;       // every out-of-band record of the node (any comp)
    let bandExcludedInPool = 0; // ... of comps in the current pool
    const band = ext && ext.band;
    const tau = ext ? ext.tau : model.tau;
    for (const [hqStr, compMap] of Object.entries(byHq)) {
      const hqObs = Number(hqStr);
      // Wave 38: records of another HQ band of this node's pool carry no weight (counted in bandExcluded)
      const inBand = !band || (hqObs >= band[0] && hqObs <= band[1]);
      const k = inBand ? compKernel(model.kernel, Math.abs(hqObs - hqLevel), model.bandwidth) : 0;
      for (const [csv, cnt] of Object.entries(compMap)) {
        if (!inBand) bandExcluded += cnt;
        if (!allowedKeys.has(csv)) continue;
        sampleN += cnt;
        if (!inBand) { bandExcludedInPool += cnt; continue; }
        if (!(k > 0)) continue;
        m.set(csv, (m.get(csv) || 0) + cnt * k);
        effN += cnt * k;
      }
    }
    // No (kernel-weighted) evidence at all -> the wiki pool itself (bit-identical draws)
    if (!(effN > 0)) return { ...none(sampleN), tau, bandExcluded, bandExcludedInPool };
    const n = pool.length;
    // Prior = the pool's own draw weights (KCNav calibration 2026-12): p_i = w_i / sum w (after phase / HQ re-weighting), so
    // published or KCNav rates survive as the prior once local poi data exist. A pool whose weights are all equal (every
    // legacy pool: all weight 1) keeps the exact uniform tau / n term (bit-identical to the Wave 20 model).
    const w0 = pool[0].weight != null ? pool[0].weight : 1;
    const uniform = pool.every((c) => (c.weight != null ? c.weight : 1) === w0);
    const wSum = uniform ? 0 : pool.reduce((a, c) => a + (c.weight != null ? c.weight : 1), 0);
    const weighted = pool.map((c) => {
      const key = keyOf(c);
      const prior = uniform ? tau / n : tau * (c.weight != null ? c.weight : 1) / wSum;
      return { ...c, weight: (m.get(key) || 0) / dupCount.get(key) + prior };
    });
    const priorShare = tau > 0 ? tau / (effN + tau) : 0;
    // usedEmpirical = weights mainly empirical (data share >= 50%); otherwise the node is reported as mainly wiki
    // (still blended: the few kernel-weighted samples shift the weights a little, without a hard switch)
    return { pool: weighted, usedEmpirical: priorShare < 0.5, sampleN, windowLevel: 'smooth', effN, priorShare, tau, bandExcluded, bandExcludedInPool };
  }

  // ---- legacy 'window' model (unchanged pre-Wave-20 semantics)
  const winLo = Array.isArray(tbl.hqWindow) ? Number(tbl.hqWindow[0]) : -10;
  const winHi = Array.isArray(tbl.hqWindow) ? Number(tbl.hqWindow[1]) : 5;
  const minSamples = tbl.minSamples != null ? Number(tbl.minSamples) : 10;
  const alpha = tbl.alpha != null ? Number(tbl.alpha) : 0.5;
  const tblHqMax = (Array.isArray(tbl.hqRange) && tbl.hqRange.length >= 2) ? Number(tbl.hqRange[1]) : Infinity;
  const tally = (lo, hi) => {
    const counts = new Map();
    let totalN = 0;
    for (const [hqStr, compMap] of Object.entries(byHq)) {
      const hq = Number(hqStr);
      if (hq < lo || hq > hi) continue;
      for (const [csv, cnt] of Object.entries(compMap)) {
        if (!allowedKeys.has(csv)) continue;
        counts.set(csv, (counts.get(csv) || 0) + cnt);
        totalN += cnt;
      }
    }
    return { counts, totalN };
  };
  const ladder = [
    { level: 'hq', lo: hqLevel + winLo, hi: hqLevel + winHi },
    { level: 'hqWide', lo: hqLevel + 2 * winLo, hi: hqLevel + 2 * winHi },
  ];
  if (hqLevel <= tblHqMax) ladder.push({ level: 'allHq', lo: -Infinity, hi: Infinity });

  let lastN = 0;
  for (const step of ladder) {
    const { counts, totalN } = tally(step.lo, step.hi);
    lastN = totalN;
    if (totalN < minSamples) continue;
    const weighted = pool.map((c) => {
      const k = keyOf(c);
      return { ...c, weight: ((counts.get(k) || 0) + alpha) / dupCount.get(k) };
    });
    return { pool: weighted, usedEmpirical: true, sampleN: totalN, windowLevel: step.level, effN: totalN, priorShare: null };
  }
  return none(lastN, null);
}

// Expected yields of regular map resource nodes (fuel/ammo/steel/bauxite; excludes furniture boxes / devmats / buckets: the engine
// has no income path for consumables -- e.g. 2-4 A 高速修復材+1 and 2-4 G 開発資材 are not modelled).
// Wave 19: each base value = (min+max)/2 of the wikiwiki 敵編成表「アイテム獲得」range (5-step uniform => same mean), e.g. 3-1 A
// 「弾薬+35～140」-> 87.5. Fixed amounts are used as-is (1-6 G 弾薬20 / M 燃料40 base without 大発, 2-5 M「燃料+70:?」, 3-5 J 弾薬+50).
// Added the previously missing reachable resource nodes 1-4 G, 1-6 G/M, and the newly wired edges 2-4 E->D, 4-2 F->J, 7-2-2 J->K.
// Values may be fractional (expected value per visit).
// Wave 62: every non-EO legacy resource node carries wikiwiki's per-item bonus「:ドラム缶(+2) 大発系(+3)」(ボーキサイト: ドラム缶 +1.5,
// 大発系 +2; the fleet total is floored, ww footnote「端数切捨て」/ 2-2「1編成合計値の小数点以下切り捨て」) -> LB(res, base) entries for
// resourceNodeYield. 大発系 = the explicit ww list (2-2 / 資材: 大発動艇, 八九式, 特大発, 装甲艇(AB艇), 武装大発, II号, 一式砲戦車, 特二式 /
// 特四式 / 改, R35 = routeKit LANDING_CRAFT_RESOURCE_IDS; ww footnote「特大発動艇＋戦車第11連隊は対象外」, also M4A1 DD / III号 / チハ:
// 0), so the routing whitelist default (routeKit DAIHATSU_ROUTE_IDS_BASIC / mapDef.daihatsuWhitelist) never applies here.
// Checked against every ww page (1-2 B, 1-3 D G, 1-4 C E G, 2-1 B, 2-2 A F, 2-3 D G H I, 2-4 D N, 3-1 A, 3-2 B, 3-4 E, 4-1 B,
// 4-2 J K, 4-3 B J, 7-1 E I, 7-2 K: all list the bonus). EO nodes: 1-6 G / M (ww「大発動艇搭載数x5 / x10」, item list unclear) and
// 2-5 M / N (ww「:?」) stay plain; 3-5 J gets its drum bonus (ww「弾薬+50:ドラム缶(+10)（上限値??）」, zh「50+运输桶×10？」, en cap 150).
// 1-6 N = the goal (byPhase, below).
const ITEM_RES = (res, base) => ({
  [res]: base,
  perDrum: { [res]: res === 'bauxite' ? 1.5 : 2 },
  perDaihatsu: { [res]: res === 'bauxite' ? 2 : 3 },
  daihatsuIds: RK.LANDING_CRAFT_RESOURCE_IDS,
});
// Wave 62: 1-6 N (goal) reward by gauge phase (byPhase; the sortie's gaugePhase picks one, 'all' = pre). ww 1-6「ゴール時点の入手資源
// 一覧」: one of 燃料 / 弾薬 / 鋼材 / ボーキ, ゲージあり 燃料 300/500/700/1000, 弾薬 300/500, 鋼材 100/300, ボーキ 100/200; ゲージなし
// 燃料 / 弾薬 / 鋼材 50/70/100, ボーキ 50;「海域クリア時(ゲージ消滅時)にもらえる資源は燃料1000で固定」(zh「每个月第7次N点的资源必然是x1000」).
// No wiki gives the odds (ww「資材の量は完全ランダム」): each resource 1/4 and each listed amount equally likely ("?" assumption).
// pre = 625/4 fuel, 400/4 ammo, 200/4 steel, 150/4 bauxite; final = the clearing sortie, 燃料 1000; post = (220/3)/4 fuel / ammo /
// steel, 50/4 bauxite (en lists post-clear fuel 30/50/70/100; zh lists 鋼材 500 too: not used).
const N16_POST = 220 / 3 / 4;
const RESOURCE_NODE_GAINS = {
  '1-2': { B: ITEM_RES('ammo', 15) },                                           // 弾薬+10～20
  '1-3': { D: ITEM_RES('fuel', 15), G: ITEM_RES('fuel', 20) },                    // 燃料+10～20 / +10～30
  '1-4': { C: ITEM_RES('steel', 15), E: ITEM_RES('ammo', 15), G: ITEM_RES('bauxite', 15) }, // 鋼材+10～20 / 弾薬+10～20 / ボーキ+10～20
  '1-6': {
    G: { ammo: 20 },                                                          // 弾薬20+(大発x5, cap 40: not modelled)
    M: { fuel: 40 },                                                          // 燃料40+(大発x10, cap 80: not modelled)
    N: { byPhase: {
      pre: { fuel: 625 / 4, ammo: 400 / 4, steel: 200 / 4, bauxite: 150 / 4 },
      final: { fuel: 1000 },
      post: { fuel: N16_POST, ammo: N16_POST, steel: N16_POST, bauxite: 50 / 4 },
    } },
  },
  '2-1': { B: ITEM_RES('steel', 20) },                                          // 鋼材+10～30
  '2-2': { A: ITEM_RES('bauxite', 15), F: ITEM_RES('bauxite', 25) },              // ボーキ+10～20 / +15～35
  '2-3': { D: ITEM_RES('fuel', 30), G: ITEM_RES('ammo', 30), H: ITEM_RES('ammo', 37.5), I: ITEM_RES('fuel', 30) }, // +15～45 / +15～45 / +35,40 / +15～45
  '2-4': { D: ITEM_RES('fuel', 42.5), N: ITEM_RES('ammo', 40) },                  // 燃料+25?～60? / 弾薬+20～60
  '2-5': { M: { fuel: 70 }, N: { steel: 55 } },                               // 燃料+70:? / 鋼材+50～60:? (EO, bonus unknown)
  '3-1': { A: ITEM_RES('ammo', 87.5) },                                         // 弾薬+35～140
  '3-2': { B: ITEM_RES('ammo', 100) },                                          // 弾薬+50～150
  '3-4': { E: ITEM_RES('bauxite', 87.5) },                                      // ボーキ+25～150
  '3-5': { J: { ammo: 50, perDrum: { ammo: 10 }, cap: { ammo: 150 } } },       // 弾薬+50:ドラム缶(+10) (EO; cap en 150)
  '4-1': { B: ITEM_RES('fuel', 80) },                                           // 燃料+40～120
  '4-2': { J: ITEM_RES('bauxite', 50), K: ITEM_RES('steel', 50) },                // ボーキ+40～60 / 鋼材+20～80
  '4-3': { B: ITEM_RES('fuel', 60), J: ITEM_RES('bauxite', 75) },                 // 燃料+30～90 / ボーキ+50～100
  '7-1': { E: ITEM_RES('fuel', 15), I: ITEM_RES('fuel', 40) },                    // 燃料+10～20 / +30～50
  '7-2-1': { K: ITEM_RES('fuel', 32.5) },                                       // 燃料+25～40 (unreachable in P1, kept for completeness)
  '7-2-2': { K: ITEM_RES('fuel', 32.5) },                                       // 燃料+25～40 (via J->K)
};

// Phase D3 (E9): per-phase draw weights. A comp may carry weightByPhase { pre?, final?, post? } (positive numbers); in that
// phase it is drawn with that weight instead of c.weight (phase 'all' keeps c.weight). The re-weighted copies are cached per
// comp object, so the pool members stay stable objects across draws (empirical memo keys / identity checks keep working).
// Node comp lists without any weightByPhase (every pre-Phase-D map) are returned untouched.
const hasPhaseWeightsCache = new WeakMap(); // node comps array -> boolean
const phaseWeightCopies = new WeakMap();    // comp -> { [phase]: re-weighted copy }
function applyPhaseWeights(comps, list, phase) {
  if (phase === 'all') return list;
  let has = hasPhaseWeightsCache.get(comps);
  if (has === undefined) { has = comps.some((c) => c && c.weightByPhase); hasPhaseWeightsCache.set(comps, has); }
  if (!has) return list;
  return list.map((c) => {
    const w = c.weightByPhase ? c.weightByPhase[phase] : null;
    if (w == null) return c;
    let per = phaseWeightCopies.get(c);
    if (!per) { per = {}; phaseWeightCopies.set(c, per); }
    if (!per[phase]) per[phase] = { ...c, weight: w };
    return per[phase];
  });
}

// KCNav calibration (2026-12): per-HQ (x per-phase) draw weights. A comp may carry
//   weightByHq = [{ maxHq, weight, weightByPhase?: { pre?, final?, post? } }, ...]
// (bands in ascending maxHq, the last one 120; validated in maps.js registerMapModule): the first band with hqLevel <= maxHq
// gives the draw weight -- its weightByPhase[phase] when present (phase 'all' never uses it), else its weight. It replaces
// c.weight in every gauge phase; a comp never carries both the comp-level weightByPhase and weightByHq (phase x HQ weights
// live in the bands). The copies are cached per comp, band and (overridden) phase like the weightByPhase copies (stable pool
// members across draws and HQ levels of one band). Node comp lists without any weightByHq (every legacy map) are untouched.
const hasHqWeightsCache = new WeakMap(); // node comps array -> boolean
const hqWeightCopies = new WeakMap();    // comp -> [band index] re-weighted copy
function hqBandIndex(bands, hqLevel) {
  for (let i = 0; i < bands.length; i++) if (hqLevel <= bands[i].maxHq) return i;
  return bands.length - 1;
}
function applyHqWeights(comps, list, hqLevel, phase) {
  let has = hasHqWeightsCache.get(comps);
  if (has === undefined) { has = comps.some((c) => c && c.weightByHq); hasHqWeightsCache.set(comps, has); }
  if (!has) return list;
  return list.map((c) => {
    if (!c.weightByHq) return c;
    const i = hqBandIndex(c.weightByHq, hqLevel);
    const band = c.weightByHq[i];
    const ph = (phase !== 'all' && band.weightByPhase && band.weightByPhase[phase] != null) ? phase : '*';
    let per = hqWeightCopies.get(c);
    if (!per) { per = []; hqWeightCopies.set(c, per); }
    const slot = per[i] || (per[i] = {});
    if (!slot[ph]) slot[ph] = { ...c, weight: ph === '*' ? band.weight : band.weightByPhase[ph] };
    return slot[ph];
  });
}

// Wave 33d: per-gauge-level draw weights in the gauge-reduction phase. A comp may carry
//   weightByGaugeLeft = [{ min, max, weight }, ...]
// (integer kills-LEFT ranges, inclusive, min >= 2, ascending, non-overlapping; weight >= 0; validated in maps.js; never on a comp
// with weightByHq). Only when the run sets options.gaugeLeft (= kills left, 2..gauge.kills in the 'pre' phase) and the level falls in
// one of the comp's ranges: that weight replaces the comp's (pre) weight; weight 0 = the comp is absent at that level and leaves
// the pool. Comps without the field (or without a range for the level) keep their weight; if every comp would leave, the
// unweighted pool is kept. Copies are cached per list member and range (stable objects, like applyPhaseWeights). Without
// gaugeLeft (every default run) the list is returned untouched.
const hasGaugeLeftCache = new WeakMap(); // node comps array -> boolean
const gaugeLeftCopies = new WeakMap();   // pool member -> [range index] re-weighted copy
function gaugeLeftRangeIndex(ranges, gaugeLeft) {
  for (let i = 0; i < ranges.length; i++) if (gaugeLeft >= ranges[i].min && gaugeLeft <= ranges[i].max) return i;
  return -1;
}
function applyGaugeLeftWeights(comps, list, phase, gaugeLeft) {
  if (gaugeLeft == null || phase !== 'pre') return list;
  let has = hasGaugeLeftCache.get(comps);
  if (has === undefined) { has = comps.some((c) => c && c.weightByGaugeLeft); hasGaugeLeftCache.set(comps, has); }
  if (!has) return list;
  const out = [];
  for (const c of list) {
    const ranges = c.weightByGaugeLeft;
    const i = ranges ? gaugeLeftRangeIndex(ranges, gaugeLeft) : -1;
    if (i < 0) { out.push(c); continue; }
    const w = ranges[i].weight;
    if (!(w > 0)) continue;
    let per = gaugeLeftCopies.get(c);
    if (!per) { per = []; gaugeLeftCopies.set(c, per); }
    out.push(per[i] || (per[i] = { ...c, weight: w }));
  }
  return out.length ? out : list;
}

// Wave 33d: validate / resolve the gaugeLeft option (kills left on the map's kill gauge) against the map and an explicit phase.
// Returns null when unset, else { gaugeLeft, gaugePhase } (1 = final form, >= 2 = gauge-reduction phase 'pre'). Throws 400:
// maps without a modelled kill gauge (mapDef.gauge.kills >= 2, no clearRank), a value outside 1..kills, or a contradicting explicit phase (incl. post / all).
function resolveGaugeLeft(mapDef, raw, explicitPhase = null) {
  if (raw === undefined || raw === null || raw === '') return null;
  const mapId = mapDef && mapDef.id;
  // (review P3) only maps whose module models a kill gauge of >= 2 kills: not the legacy maps (gauges exist in game but are not
  // modelled) nor 5-1 / 6-1 (gauge { kills: 1, clearRank: 'B' } = one B-rank clear)
  const g = mapDef && mapDef.gauge;
  const kills = g && Number.isInteger(g.kills) && g.kills >= 2 && !g.clearRank ? g.kills : null;
  // (Wave 61: a transport gauge counts TP, not kills -> hint at tpLeft; the message of every other map is unchanged)
  if (!kills) throw badOption(`${mapId} 未建模多次击沉血条（模拟器中该海域没有按击沉次数计的血条），不能指定剩余击沉数 gaugeLeft（收到: ${JSON.stringify(raw)}）${TR.isTpGauge(mapDef) ? `；${mapId} 为运输血条（TP ${g.tp}），请用 --tp-left / tpLeft 指定剩余 TP` : ''}`);
  const n = typeof raw === 'number' ? raw : (typeof raw === 'string' && /^\s*\d+\s*$/.test(raw) ? Number(raw) : NaN);
  if (!Number.isInteger(n) || n < 1 || n > kills) throw badOption(`无效剩余击沉数 gaugeLeft ${JSON.stringify(raw)}（${mapId} 血条共 ${kills} 次，需为 1~${kills} 的整数；1 = 最终形态）`);
  const phase = n === 1 ? 'final' : 'pre';
  const ex = explicitPhase === undefined || explicitPhase === null || explicitPhase === '' ? null : explicitPhase;
  if (ex != null && ex !== phase) throw badOption(`剩余击沉数 ${n} 对应 ${phase} 阶段（${n === 1 ? '最终形态' : '磨血阶段'}），与 phase=${ex} 矛盾`);
  return { gaugeLeft: n, gaugePhase: phase };
}

// Wave 61: validate / resolve the tpLeft option (TP left on a transport gauge, mapDef.gauge.tp). Returns null when unset, else
// { tpLeft } (integer 1..gauge.tp). It only sets the horizon of the clear statistics (expected sorties / clear cost): no enemy
// pool depends on the TP left, so the phase is never changed. Throws 400 on maps without a transport gauge, a value outside
// 1..tp, or an explicit phase post / all (the gauge is gone / mixed pools).
function resolveTpLeft(mapDef, raw, explicitPhase = null) {
  if (raw === undefined || raw === null || raw === '') return null;
  const mapId = mapDef && mapDef.id;
  if (!TR.isTpGauge(mapDef)) throw badOption(`${mapId} 不是运输血条（TP）海域，不能指定剩余 TP tpLeft（收到: ${JSON.stringify(raw)}）`);
  const tp = mapDef.gauge.tp;
  const n = typeof raw === 'number' ? raw : (typeof raw === 'string' && /^\s*\d+\s*$/.test(raw) ? Number(raw) : NaN);
  if (!Number.isInteger(n) || n < 1 || n > tp) throw badOption(`无效剩余 TP tpLeft ${JSON.stringify(raw)}（${mapId} 运输血条共 ${tp} TP，需为 1~${tp} 的整数）`);
  const ex = explicitPhase === undefined || explicitPhase === null || explicitPhase === '' ? null : explicitPhase;
  if (ex === 'post' || ex === 'all') throw badOption(`剩余 TP tpLeft 只用于运输血条未破坏的阶段（pre / final），与 phase=${ex} 矛盾`);
  return { tpLeft: n };
}

// Wave 33b: the enemy formation weights of a comp at an admiral level and gauge phase, first match wins:
//   formationWeightsByPhase[phase] (Wave 33c, 6-5 D / I / J: the mix differs before / after the clear; phase 'all' never uses it)
//   -> formationWeightsByHq band (first band with hq <= maxHq) -> formationWeights -> undefined (uniform pick)
function compFormationWeights(comp, hqLevel, phase) {
  if (!comp) return undefined;
  const fwp = comp.formationWeightsByPhase;
  if (fwp && phase && phase !== 'all' && fwp[phase]) return fwp[phase];
  const fwh = comp.formationWeightsByHq;
  return fwh ? fwh[hqBandIndex(fwh, hqLevel)].formationWeights : comp.formationWeights;
}

function pickFormationWeighted(forms, weights, u) {
  let total = 0;
  for (const w of weights) total += w;
  let r = u * total;
  for (let i = 0; i < forms.length; i++) {
    r -= weights[i];
    if (r < 0) return forms[i];
  }
  // float leftovers (u close to 1): the last formation with a positive weight (Wave 33b: bands may give 0 to a formation)
  for (let i = forms.length - 1; i >= 0; i--) if (weights[i] > 0) return forms[i];
  return forms[forms.length - 1];
}

// Phase D3: resource node yield with optional per-item / per-ship-type bonuses (wikiwiki 「アイテム獲得」 rows such as
// 5-4 I 「弾薬+60:ドラム缶(+10) 大発動艇系(+15) (上限値180)」). Entry fields (all optional except the base amounts):
//   fuel / ammo / steel / bauxite      base amount (expected value)
//   perDrum: { res: n }                per ドラム缶(輸送用) item carried by a ship still afloat (type2 DRUM)
//   perDaihatsu: { res: n }            per landing-craft item whose id is in daihatsuIds (default: mapDef.daihatsuWhitelist,
//                                      else the basic 大発 list 68 / 166 / 167 / 193)
//   perStype: { [stype]: { res: n } }  per ship of that type still afloat (7-4 O: 航戦 / 軽空母 / 水母 / 潜母 / 揚陸 / 補給)
//   cap: number | { res: n }           upper bound of the TOTAL amount (base + bonus) per resource
// The bonus sum per resource is floored (ww 「1編成合計値の小数点以下切り捨て」 / en "only the rounded-down value is applied";
// matters for the +1.5 bauxite drum bonus); the base keeps its expected value.
const RESOURCE_KEYS = ['fuel', 'ammo', 'steel', 'bauxite'];
const resDaihatsuSetCache = new WeakMap();
function resourceDaihatsuSet(g, mapDef) {
  const list = g.daihatsuIds || (mapDef && mapDef.daihatsuWhitelist) || [68, 166, 167, 193];
  let s = resDaihatsuSetCache.get(list);
  if (!s) { s = new Set(list.map(Number)); resDaihatsuSetCache.set(list, s); }
  return s;
}
function resourceNodeYield(g, fleet, mapDef) {
  const out = { fuel: g.fuel || 0, ammo: g.ammo || 0, steel: g.steel || 0, bauxite: g.bauxite || 0 };
  if (!(g.perDrum || g.perDaihatsu || g.perStype)) return out;
  const daiSet = resourceDaihatsuSet(g, mapDef);
  let drums = 0;
  let dais = 0;
  const stypeN = new Map();
  for (const s of fleet || []) {
    if (!s || !(s.hp > 0)) continue;
    stypeN.set(s.stype, (stypeN.get(s.stype) || 0) + 1);
    for (const e of s.equips || []) {
      if (!e) continue;
      if (e.type2 === ETYPE.DRUM) drums++;
      else if (daiSet.has(Number(e.id))) dais++;
    }
  }
  for (const r of RESOURCE_KEYS) {
    let bonus = 0;
    if (g.perDrum && g.perDrum[r]) bonus += drums * g.perDrum[r];
    if (g.perDaihatsu && g.perDaihatsu[r]) bonus += dais * g.perDaihatsu[r];
    if (g.perStype) {
      for (const [st, add] of Object.entries(g.perStype)) {
        const k = stypeN.get(Number(st)) || 0;
        if (k && add && add[r]) bonus += k * add[r];
      }
    }
    let v = out[r] + Math.floor(bonus + 1e-9);
    const cap = typeof g.cap === 'number' ? g.cap : (g.cap ? g.cap[r] : null);
    if (cap != null && v > cap && v > out[r]) v = Math.max(cap, out[r]);
    out[r] = v;
  }
  return out;
}

// Filter enemy compositions by gaugePhase ('pre' | 'final' | 'post' | 'all') and HQ level bracket
// Supports per-phase HQ rules (c.phaseHq[phase]) and optional opt-in HQ rules when options.assumeHqSub=true:
//   c.optionalMinHq / c.optionalMaxHq (tighten the comp's lower / upper HQ bound) and
//   c.optionalPhaseHq[phase] = { minHq?, maxHq? } (same, only in that gauge phase; ignored under phase 'all').
// Without assumeHqSub these optional fields are inert (HQ dividing lines that no wiki publishes; design_D risk 6).
// Precedence: (phase + HQ) -> (phase only, closest HQ) -> (HQ only) -> full pool
// Wave 33d: options.gaugeLeft (kills left, 'pre' phase only) re-weights / drops comps with weightByGaugeLeft (applyGaugeLeftWeights)
function filterNodeComps(comps, hqLevel = 65, gaugePhase = 'pre', options = {}) {
  if (!comps || !comps.length) return [];
  const phase = gaugePhase || 'pre';
  if (options.gaugeLeft != null && phase === 'pre') {
    const { gaugeLeft, ...rest } = options;
    return applyGaugeLeftWeights(comps, filterNodeComps(comps, hqLevel, phase, rest), phase, gaugeLeft);
  }
  const assumeHqSub = !!options.assumeHqSub;
  const effectiveBounds = (c) => {
    const pBound = (phase !== 'all' && c.phaseHq && c.phaseHq[phase]) ? c.phaseHq[phase] : null;
    let minHq = pBound ? pBound.minHq : c.minHq;
    let maxHq = pBound ? pBound.maxHq : c.maxHq;
    if (assumeHqSub) {
      if (c.optionalMinHq != null) {
        minHq = minHq != null ? Math.max(minHq, c.optionalMinHq) : c.optionalMinHq;
      }
      if (c.optionalMaxHq != null) {
        maxHq = maxHq != null ? Math.min(maxHq, c.optionalMaxHq) : c.optionalMaxHq;
      }
      const oBound = (phase !== 'all' && c.optionalPhaseHq && c.optionalPhaseHq[phase]) ? c.optionalPhaseHq[phase] : null;
      if (oBound) {
        if (oBound.minHq != null) minHq = minHq != null ? Math.max(minHq, oBound.minHq) : oBound.minHq;
        if (oBound.maxHq != null) maxHq = maxHq != null ? Math.min(maxHq, oBound.maxHq) : oBound.maxHq;
      }
    }
    return { minHq, maxHq };
  };
  const hqDist = (c) => {
    const { minHq, maxHq } = effectiveBounds(c);
    if (minHq != null && hqLevel < minHq) return minHq - hqLevel;
    if (maxHq != null && hqLevel > maxHq) return hqLevel - maxHq;
    return 0;
  };
  const matchHq = (c) => hqDist(c) === 0;
  const matchPhase = (c) => phase === 'all' || !Array.isArray(c.phases) || !c.phases.length || c.phases.includes(phase);

  const phasePool = comps.filter(matchPhase);
  const both = phasePool.filter(matchHq);
  if (both.length) return applyHqWeights(comps, applyPhaseWeights(comps, both, phase), hqLevel, phase);
  if (phasePool.length) {
    let bestDist = Infinity;
    for (const c of phasePool) {
      const dist = hqDist(c);
      if (dist < bestDist) bestDist = dist;
    }
    return applyHqWeights(comps, applyPhaseWeights(comps, phasePool.filter((c) => hqDist(c) === bestDist), phase), hqLevel, phase);
  }
  const hqOnly = comps.filter(matchHq);
  return applyHqWeights(comps, applyPhaseWeights(comps, hqOnly.length ? hqOnly : comps, phase), hqLevel, phase);
}

function pickWeighted(list, rng = Math.random) {
  if (!list || !list.length) return null;
  if (list.length === 1) return list[0];
  let total = 0;
  for (const x of list) total += (x.weight != null ? x.weight : 1);
  let r = rng() * total;
  for (const x of list) {
    r -= (x.weight != null ? x.weight : 1);
    if (r <= 0) return x;
  }
  return list[list.length - 1];
}

function buildEnemyFleet(comp, enemyMaster) {
  const ships = [];
  for (const id of comp.ships) {
    const m = enemyMaster[id];
    if (!m) {
      ships.push(cloneShipForSortie({ masterId: id, name: `Enemy#${id}`, stype: STYPE.DD, maxHp: 20, armor: 10, baseFp: 15, baseTorp: 15, baseEva: 15, equips: [] }, true));
    } else {
      ships.push(cloneShipForSortie(m, true));
    }
  }
  return ships;
}

// Radar-equipped ships for the maelstrom loss reduction. en Maelstrom: "Any radar counts towards reducing maelstrom losses"
// -> submarine radars (type2 51) count too (Wave 51). Ships sunk earlier in the sortie (hp <= 0, no-retreat runs) have left the
// fleet and no longer count (en Line_of_Sight: sunk ships leave the fleet mid-sortie).
function countRadars(fleet) {
  let count = 0;
  for (const s of fleet) {
    if (s.hp <= 0) continue;
    if ((s.equips || []).some((e) => e && (e.type2 === ETYPE.SMALL_RADAR || e.type2 === ETYPE.LARGE_RADAR || e.type2 === ETYPE.LARGE_RADAR_2
      || e.type2 === ETYPE.SUB_RADAR))) {
      count++;
    }
  }
  return count;
}

// Phase 2 Whirlpool (Maelstrom) loss model
// Source: KC3Kai fud_weekly.json#maelstromLoss (MIT), wikiwiki「資材」「北方海域」, en wiki「Maelstrom」
// Per-ship loss = min(curAbs, cap > 0 ? cap : curAbs, floor(curAbs * baseRate * radarMult[radars]))
// Strong maelstrom nodes (1-3 H, 2-5 G, 3-3 F, 3-4 F): strongRate=1.50 triggers with probability `strongMaelstromProb`
// (default 0.25 per en wiki; wikiwiki estimates ~0.10 — UNCERTAIN, overridable via options.strongMaelstromProb).
const WHIRLPOOL_RADAR_MULT = [1.0, 0.75, 0.60, 0.50, 0.45, 0.42, 0.40];
const DEFAULT_STRONG_MAELSTROM_PROB = 0.25;

function calcWhirlpoolShipLoss(curAbs, radarShipCount, rate = 0.30, cap = 0) {
  const idx = Math.max(0, Math.min(6, radarShipCount || 0));
  const raw = Math.floor(Math.max(0, curAbs) * rate * WHIRLPOOL_RADAR_MULT[idx]);
  const capped = cap > 0 ? Math.min(raw, cap) : raw;
  return Math.min(Math.max(0, curAbs), capped);
}

function applyWhirlpoolToFleet(allyFleet, node, rng = Math.random, options = {}) {
  const radars = countRadars(allyFleet);
  const baseRate = node.maelstromRate != null ? node.maelstromRate : 0.30;
  const strongRate = node.maelstromStrongRate != null ? node.maelstromStrongRate : baseRate;
  const cap = node.maelstromCap != null ? node.maelstromCap : 0;
  const strongProb = options.strongMaelstromProb != null ? options.strongMaelstromProb : DEFAULT_STRONG_MAELSTROM_PROB;
  const isStrong = strongRate > baseRate && (rng || Math.random)() < strongProb;
  const effRate = isStrong ? strongRate : baseRate;
  const isAmmo = node.resource === 'ammo';

  for (const s of allyFleet) {
    const maxAbs = isAmmo ? (s.ammoMax || 25) : (s.fuelMax || 25);
    const curPct = isAmmo ? s.ammoPct : s.fuelPct;
    const curAbs = Math.round((maxAbs * curPct) / 100);
    const lossAbs = calcWhirlpoolShipLoss(curAbs, radars, effRate, cap);
    const nextPct = maxAbs > 0 ? Math.max(0, ((curAbs - lossAbs) / maxAbs) * 100) : 0;
    if (isAmmo) s.ammoPct = nextPct;
    else s.fuelPct = nextPct;
  }
  return { isStrong, effRate, cap, radars };
}

// Wave 51: 洋上補給 (underway replenishment, item 146; only 補給艦 can equip it). zh 洋上补给 §装备效果 / wikiwiki 洋上補給:
// offered before the boss battle's formation select; every carried item (max 3; a 4th, e.g. in the reinforcement slot, is
// kept) is consumed at once and every ship of a single fleet gets +25% / +36% / +47% (1 / 2 / 3 items) of its max fuel and
// ammo (capped at full). The home-port fuel / ammo drawn equals the amount replenished (charged in the cost loop through
// s._urFuel / s._urAmmo). Modelled: used at the boss only, by a surviving carrier, when a surviving ship is below full (the
// player would otherwise keep it - "?"); the non-boss trigger on low fuel / ammo (wikiwiki) and the partial supply on a short
// home port are not modelled. Per-ship amount = floor(max x rate) on the rounded current amount ("?": rounding not documented).
const UNDERWAY_REPLENISHMENT_ID = 146;
const UNDERWAY_REPLENISHMENT_RATE = [0, 0.25, 0.36, 0.47];

function applyUnderwayReplenishment(allyFleet) {
  let n = 0;
  for (const s of allyFleet) {
    if (!(s.hp > 0)) continue;
    for (const e of (s.equips || [])) if (e && e.id === UNDERWAY_REPLENISHMENT_ID) n++;
  }
  n = Math.min(3, n);
  if (!n) return 0;
  if (!allyFleet.some((s) => s.hp > 0 && (s.fuelPct < 100 || s.ammoPct < 100))) return 0;
  const rate = UNDERWAY_REPLENISHMENT_RATE[n];
  for (const s of allyFleet) {
    if (!(s.hp > 0)) continue;
    for (const kind of ['fuel', 'ammo']) {
      const maxAbs = (kind === 'fuel' ? s.fuelMax : s.ammoMax) || 25;
      const pctKey = kind === 'fuel' ? 'fuelPct' : 'ammoPct';
      const curAbs = Math.round((maxAbs * s[pctKey]) / 100);
      const add = Math.max(0, Math.min(maxAbs - curAbs, Math.floor(maxAbs * rate)));
      if (!add) continue;
      s[pctKey] = ((curAbs + add) / maxAbs) * 100;
      if (kind === 'fuel') s._urFuel = (s._urFuel || 0) + add;
      else s._urAmmo = (s._urAmmo || 0) + add;
    }
  }
  return n;
}

function speedLabel(minSpeed) {
  if (minSpeed >= 20) return '最速';
  if (minSpeed >= 15) return '高速+';
  if (minSpeed >= 10) return '高速';
  return '低速';
}

// Docking repair time ship-type factor (en.kancollewiki.net/Repairs & wikiwiki「入渠」):
// 2.0: BB/BBV/XBB/CV/CVB/AR; 1.5: CA/CAV/FBB/CVL/AS (+ Gangut class 511/512/513 ctype=73!); 1.0: DD/CL/CLT/CT/AV/LHA/SSV/AO; 0.5: DE/SS
const GANGUT_MASTER_IDS = new Set([511, 512, 513]);

// Wave 28 (Phase C): per-node / kill statistics. Rank values (S / SS = 5, A = 4, ...) and the kill groups of the poi quest
// plugin convention (enemy stype codes: AP = 15 輸送ワ級 (STYPE_CODE[15] prints 'AO', so the output uses the group names),
// SS = 13/14, CV = 7/11/18). Statistics only: never touch the RNG streams or the fleets.
const RANK_VALUE = Object.freeze({ SS: 5, S: 5, A: 4, B: 3, C: 2, D: 1, E: 0 });
const KILL_GROUPS = Object.freeze({ AP: Object.freeze([15]), SS: Object.freeze([13, 14]), CV: Object.freeze([7, 11, 18]) });
const KILL_SCOPES = ['all', 'route', 'boss'];
// options.metricTargets -> { nodes: { node: minRankValue }, any: minRankValue|null ('*' = every battle node), stypes: Set, scope }
// Wave 52 (geminireview §35 A): reach targets -> reach: { node: true } (minRank 'reach', or any target on a non-battle node of
// mapDef): counted once per arrival from the sortie's visited list (no rank), added to nodeWins like a win. Without reach
// targets the compiled object is the pre-Wave-52 one (hasReach false).
const REACH_RANK = 'reach';
const METRIC_BATTLE_TYPES = new Set(['battle', 'boss', 'air_raid', 'aerial_battle', 'night_start']);
function compileMetricTargets(mt, mapDef = null) {
  if (!mt || typeof mt !== 'object') return null;
  const nodes = {};
  const reach = {};
  let any = null;
  let hasReach = false;
  for (const t of (Array.isArray(mt.nodes) ? mt.nodes : [])) {
    if (!t || typeof t.node !== 'string') continue;
    const nd = mapDef && mapDef.nodes && t.node !== '*' ? mapDef.nodes[t.node] : null;
    if (t.minRank === REACH_RANK || (nd && !METRIC_BATTLE_TYPES.has(nd.type))) {
      if (t.node === '*') throw Object.assign(new Error('metricTargets.nodes: * 不能用 reach（到达）'), { statusCode: 400 });
      reach[t.node] = true;
      hasReach = true;
      continue;
    }
    const rv = RANK_VALUE[t.minRank || 'S'];
    if (rv == null) throw Object.assign(new Error(`metricTargets.nodes: 无效评价 ${JSON.stringify(t.minRank)}（可选 S/A/B）`), { statusCode: 400 });
    if (t.node === '*') any = rv;
    else nodes[t.node] = rv;
  }
  const stypes = new Set((Array.isArray(mt.stypes) ? mt.stypes : []).map(Number).filter(Number.isInteger));
  const scope = mt.scope || 'all';
  if (!KILL_SCOPES.includes(scope)) throw Object.assign(new Error(`metricTargets.scope 无效: ${JSON.stringify(scope)}（可选 all/route/boss）`), { statusCode: 400 });
  const hasNodes = any != null || Object.keys(nodes).length > 0 || hasReach;
  if (!hasNodes && !stypes.size) return null;
  return { nodes, any, hasNodes, stypes, hasKills: stypes.size > 0, scope, reach, hasReach };
}
function repairStypeFactor(stype, ship = null) {
  if (ship && (ship.ctype === 73 || GANGUT_MASTER_IDS.has(ship.masterId))) return 1.5;
  if (stype === STYPE.BB || stype === STYPE.BBV || stype === STYPE.XBB || stype === STYPE.CV || stype === STYPE.CVB || stype === STYPE.AR) return 2.0;
  if (stype === STYPE.CA || stype === STYPE.CAV || stype === STYPE.FBB || stype === STYPE.CVL || stype === STYPE.AS) return 1.5;
  if (stype === STYPE.DE || stype === STYPE.SS) return 0.5;
  return 1.0;
}

// Docking repair time (seconds): en.kancollewiki.net/Repairs & wikiwiki「入渠」
// Note: 2x Repair Ship (Akashi+Asahi) x0.85 applies ONLY to Anchorage Repair, NOT to Docking repair!
function calcRepairSeconds(ship) {
  const dmg = Math.max(0, (ship.maxHp || 0) - Math.max(0, ship.hp || 0));
  if (dmg <= 0) return 0;
  const lv = ship.lv || 1;
  const lvTerm = lv <= 11 ? lv * 10 : lv * 5 + Math.floor(Math.sqrt(lv - 11)) * 10 + 50;
  return Math.floor(dmg * lvTerm * repairStypeFactor(ship.stype, ship)) + 30;
}

// Simulate a single sortie through a map graph (supports 2-Stream CRN via options.envRng & options.combatRng)
// The pool a battle node draws its enemy comp from: filterNodeComps (phase / HQ / gaugeLeft) then the empirical blend.
// Wave 33d (review P2): with gaugeLeft, a node whose pool carries per-level KCNav weights (weightByGaugeLeft) is drawn from that level
// pool as is (glNode) -- the local poi records are not split by kills left, so the empirical blend would pull the level shares back
// towards the all-level mix. Such nodes count as neither empirical nor fallback (own list + notice in runMonteCarlo).
// Wave 38: passes the node's comp list / phase / assumeHqSub / node def to the blend (HQ bands, node-level rateN).
function nodeDrawPool(mapId, nodeId, comps, hqLevel, gaugePhase, options, useEmpirical, customCompWeights, compModelOpts, nodeDef = null) {
  const filteredPool = filterNodeComps(comps, hqLevel, gaugePhase, { assumeHqSub: !!options.assumeHqSub, gaugeLeft: options.gaugeLeft });
  const glNode = options.gaugeLeft != null && gaugePhase === 'pre' && useEmpirical && filteredPool.length > 1 && filteredPool.some((c) => c.weightByGaugeLeft);
  if (glNode) return { filteredPool, glNode, pool: filteredPool, usedEmpirical: false };
  const ctx = { comps, gaugePhase: gaugePhase || 'pre', assumeHqSub: !!options.assumeHqSub, node: nodeDef };
  return { filteredPool, glNode, ...applyEmpiricalCompWeights(mapId, nodeId, filteredPool, hqLevel, useEmpirical, customCompWeights, compModelOpts, ctx) };
}

// Wave 43: is a comp a pure-submarine fleet (main fleet and escort all SS / SSV; same test as the drawn-fleet isPureSub: an id
// missing from the enemy master is built as a DD -> surface)? Cached per comp object and enemy master.
const pureSubCompCache = new WeakMap(); // comp -> { em, v }
function isPureSubComp(comp, enemyMaster) {
  const hit = pureSubCompCache.get(comp);
  if (hit && hit.em === enemyMaster) return hit.v;
  const sub = (id) => { const m = enemyMaster[id]; return !!m && (m.stype === STYPE.SS || m.stype === STYPE.SSV); };
  const v = (comp.ships || []).every(sub) && (!comp.escort || comp.escort.every(sub));
  pureSubCompCache.set(comp, { em: enemyMaster, v });
  return v;
}
// Wave 43: sub classification of a node's drawable pool (comps with weight > 0; weight absent = 1). null when nothing is
// drawable (callers fall back to the drawn comp). share = pure-sub share of the draw weight; allSub / mixed (some pure-sub and
// some surface comps) are decided on the comp sets, not on the float share.
function poolSubClass(pool, enemyMaster) {
  let tot = 0, sub = 0, nPos = 0, nSub = 0;
  for (const c of pool || []) {
    if (!c) continue;
    const w = c.weight != null ? c.weight : 1;
    if (!(w > 0)) continue;
    nPos++;
    tot += w;
    if (isPureSubComp(c, enemyMaster)) { nSub++; sub += w; }
  }
  if (!nPos) return null;
  return { allSub: nSub === nPos, mixed: nSub > 0 && nSub < nPos, share: sub / tot, nSub, n: nPos };
}
// Wave 43: the same classification on the node's wiki / KCNav pool for a run (filterNodeComps: HQ / phase / assumeHqSub /
// gaugeLeft; the empirical blend only re-weights these comps). For the optimizer's formation moves and the inventory.
// opts = { hqLevel, gaugePhase, assumeHqSub, gaugeLeft }; null for a node without comps.
function nodeSubClass(mapDef, nodeId, enemyMaster, opts = {}) {
  const node = mapDef && mapDef.nodes ? mapDef.nodes[nodeId] : null;
  if (!node || !node.comps || !node.comps.length) return null;
  const pool = filterNodeComps(node.comps, opts.hqLevel || 65, opts.gaugePhase || 'pre', { assumeHqSub: !!opts.assumeHqSub, gaugeLeft: opts.gaugeLeft });
  return poolSubClass(pool, enemyMaster);
}
// Wave 43: { node: pure-sub share } of the map's mixed sub + surface battle nodes for a run ({} when none)
function mixedSubNodes(mapDef, enemyMaster, opts = {}) {
  const out = {};
  for (const nodeId of Object.keys((mapDef && mapDef.nodes) || {})) {
    const c = nodeSubClass(mapDef, nodeId, enemyMaster, opts);
    if (c && c.mixed) out[nodeId] = c.share;
  }
  return out;
}

function simulateOneSortie(shipDefs, mapDef, enemyMaster, options = {}) {
  const hqLevel = options.hqLevel || 65;
  const gaugePhase = options.gaugePhase || 'pre';
  const nightOnBoss = options.nightOnBoss !== false;
  const retreatOnTaiha = options.retreatOnTaiha !== false;
  const fullHpStart = options.fullHpStart !== false;
  const defaultFormation = options.formation || 1;
  const nodeFormations = options.nodeFormations || {};
  const envRng = options.envRng || null;
  const combatRng = options.combatRng || null;
  // Wave 84: options.nodeCombatRng(nodeId, visit) -> the combat stream of that battle (rng.createNodeCombatRng; absent: combatRng)
  const nodeCombatRng = typeof options.nodeCombatRng === 'function' ? options.nodeCombatRng : null;
  const nodeVisitCount = nodeCombatRng ? new Map() : null;
  // Wave 59 (geminireview §39): battle detection roll of the fleet (combat.js rollDetectionFail) on its own stream: runMonteCarlo's
  // per-trial detectRng; seeded direct callers without one get a fixed stream (their env / combat sequences stay unchanged);
  // unseeded runs draw from Math.random. options.battleDetection === false: no roll (pre-Wave-59 battles).
  const detection = options.battleDetection === false ? null
    : { rng: options.detectRng || (envRng || combatRng ? mulberry32(DETECT_SEED_SALT) : null) };
  const isNorthernMap = typeof mapDef.id === 'string' && mapDef.id.startsWith('3-');

  const allyFleet = shipDefs.map((d) => {
    const c = cloneShipForSortie(d, false);
    if (fullHpStart) {
      c.hp = c.maxHp;
      c.fuelPct = 100;
      c.ammoPct = 100;
    } else {
      if (d.fuelPct != null) c.fuelPct = d.fuelPct;
      if (d.ammoPct != null) c.ammoPct = d.ammoPct;
    }
    if (options.condOverride != null) c.cond = options.condOverride;
    return c;
  });

  const startPlanes = allyFleet.map((s) => s.planes.slice());
  let current = 'START';
  const visited = [];
  let reachedBoss = false;
  let offRoute = false;
  let retreatedAt = null;
  let taihaShipIdx = -1;
  let bossResult = null;
  // Wave 61: transport gauge -> TP_S of the fleet on arrival at the landing node (gauge.tpNode; else the boss / goal node)
  const tpSpec = TR.isTpGauge(mapDef) ? mapDef.gauge : null;
  let tpLoad = null;
  const nodeAirStates = {};
  const empiricalCompNodes = [];
  const gaugeLeftCompNodes = []; // Wave 33d: nodes drawn from the per-level KCNav pool without the empirical blend
  const fallbackCompNodes = [];
  const empiricalCompLevels = {};
  const empiricalCompEffN = {};
  const empiricalCompPriorShare = {};
  let empiricalCompTau = null;          // Wave 38 (created on first use: absent from legacy results)
  let empiricalCompBandExcluded = null; // Wave 38
  let battleCount = 0;
  const gain = { fuel: 0, ammo: 0, steel: 0, bauxite: 0 };
  const useEmpirical = options.useEmpirical !== false;
  // Wave 20: resolved once per run by runMonteCarlo (options.empiricalCompWeights); direct callers resolve here
  // (NO_COMP_TABLE = resolved, none available). The model is resolved once per sortie here (runMonteCarlo passes an
  // already resolved model, so KC_COMP_MODEL is read once per run).
  const customCompWeights = useEmpirical ? resolveCompTableForOptions(options) : null;
  const compModelOpts = useEmpirical ? resolveCompModel(compModelOptsFrom(options), customCompWeights) : null;
  // Sortie-level special-attack counters: Big7/Yamato/French/QE touch once per sortie, Kongou-class night touch 3 per sortie,
  // 潜水艦補給物資 stock (options.subFleetSupplies; default 0 = submarine-fleet attack off).
  const sortieSpecialState = createSortieSpecialState({ subFleetSupplies: options.subFleetSupplies });
  let touchFired = null;   // { kind, node, atBoss }: first Big7 / Yamato / French / QE touch of this sortie (statistics only)
  let kongouTouches = 0;
  let kongouAtBoss = 0;
  let subSuppliesUsed = 0; // Wave 51: 潜水艦補給物資 spent (battles where the submarine fleet attack fired)
  let urUsed = 0;          // Wave 51: 洋上補給 items consumed (before the boss battle)
  let flagDcPending = false; // Wave 62 (audit62 S1): a Taiha flagship advanced with damage control (used at the next battle start)
  let jetSteel = 0;        // Wave 51: carrier jet assault steel (combat.js runFleetJetAssault, en Aerial_Combat Jet Steel Cost)
  // Wave 28: one record per fought node { node, rank, boss, sunk: [enemy stypes] } (read-only statistics)
  const battleLog = [];
  // Wave 28 (C2a, optional): extra en-route nodes that enter the night battle (absent = original behaviour)
  const nightNodeSet = Array.isArray(options.nightNodes) && options.nightNodes.length ? new Set(options.nightNodes) : null;
  // Phase D (E1 / E2): route(cur, fleet, hq, calcLoS, ctx). ctx.visited = the live list of nodes entered so far (cur included);
  // ctx.choice(node) = player branch choice (options.routeChoices, validated) or the map's declared default. Maps without
  // choices ignore the 5th argument, so the RNG draw order of existing maps is unchanged.
  // (runMonteCarlo resolves once and marks the options: no per-sortie re-validation; no RNG involved either way)
  const routeChoicesRes = options._routeChoicesResolved ? options.routeChoices
    : ((mapDef.choices || options.routeChoices != null) ? resolveRouteChoices(mapDef, options.routeChoices) : null);
  const routeCtxObj = makeRouteCtx(mapDef, visited, routeChoicesRes, gaugePhase); // Wave 61: phase for 5-6-1's C (no RNG)
  // Phase L (design §2.3): LBAS state only when options.lbas is given and prepares to a non-null object. runMonteCarlo prepares
  // once per run (options._lbasPrep, may be null); direct callers prepare here. lbasRng / lbasRaidRng come from runMonteCarlo
  // (seeded runs); without them the waves draw from the Math.random in effect when the sortie started (addendum P3).
  const lbasPrep = options.lbas != null
    ? (options._lbasPrep !== undefined ? options._lbasPrep : LB.prepareLbas(mapDef, options.lbas, { gaugePhase, gaugeLeft: options.gaugeLeft }))
    : null;
  const lbasState = lbasPrep ? LB.createSortieState(lbasPrep, options.lbasRng || Math.random, options.lbasRaidRng || null) : null;
  // Wave 104: support fleets, prepared once per run by runMonteCarlo (options._supportPrep, may be null); direct callers prepare
  // here. options.supportRngs = { nodeArrive, nodeAttack, bossArrive, bossAttack } from runMonteCarlo (seeded runs); without them
  // the support draws come from the Math.random in effect when the sortie started.
  const supportPrep = options.support != null
    ? (options._supportPrep !== undefined ? options._supportPrep : SP.prepareSupport(mapDef, options.support))
    : null;
  const supportState = supportPrep ? SP.createSortieState(supportPrep, options.supportRngs || null) : null;
  let unsupportedBoss = null;

  for (let step = 0; step < 14; step++) {
    // Wave 51: ships sunk earlier in the sortie (hp <= 0, only with retreatOnTaiha=false) have left the fleet: routing (fleetCounts
    // speed / composition / radars) and the LoS formula (2 x (6 - ships), equipment terms) see the survivors only (en
    // Line_of_Sight: "M can increase mid-sortie if a ship is sunk"). Same array (no copy) while nobody is sunk.
    const routeFleet = allyFleet.some((s) => s.hp <= 0) ? allyFleet.filter((s) => s.hp > 0) : allyFleet;
    const nextNode = withRng(envRng, () => mapDef.route(current, routeFleet, hqLevel, calcFleetLoS33, routeCtxObj));
    if (!nextNode) {
      offRoute = true;
      break;
    }
    visited.push(nextNode);
    const node = mapDef.nodes[nextNode];
    if (!node) {
      offRoute = true;
      break;
    }
    // Wave 61: TP counted on arrival (before the node is handled): ships still in the fleet and not 大破 (ww / zh); damage taken
    // later does not change it. Without tpNode: on arrival at the boss / goal node.
    if (tpSpec && tpLoad === null && (tpSpec.tpNode ? nextNode === tpSpec.tpNode : (node.type === 'boss' || node.isGoal))) {
      tpLoad = TR.fleetTransportPoints(allyFleet);
    }

    // Phase L: an LBAS wave aimed at a non-battle node (whirlpool / resource / empty / any other type) is spent (review P3-9)
    if (lbasState && !isLbasBattleType(node.type) && LB.hasPendingWaves(lbasState, lbasPrep, nextNode)) LB.markWasted(lbasState, lbasPrep, nextNode);

    if (node.type === 'whirlpool') {
      applyWhirlpoolToFleet(allyFleet, node, envRng || Math.random, options);
      if (node.isDeadEnd) {
        offRoute = true;
        break;
      }
      current = nextNode;
      continue;
    }

    if (node.type === 'resource' || node.type === 'empty') {
      if (node.type === 'resource') {
        // Phase D: map-level resourceGains (map modules) first, then the legacy table
        let g = (mapDef.resourceGains && mapDef.resourceGains[nextNode]) || RESOURCE_NODE_GAINS[mapDef.id]?.[nextNode];
        // Wave 62: gauge-phase rewards (1-6 goal N): byPhase[pre / final / post], phase 'all' -> pre
        if (g && g.byPhase) g = g.byPhase[gaugePhase] || g.byPhase.pre;
        if (g && (g.perDrum || g.perDaihatsu || g.perStype)) {
          // Phase D3: per-item / per-ship-type bonus (5-4 I, 5-5 E, 7-3 H/O, 7-4 O); plain entries keep the original path
          const y = resourceNodeYield(g, allyFleet, mapDef);
          gain.fuel += y.fuel;
          gain.ammo += y.ammo;
          gain.steel += y.steel;
          gain.bauxite += y.bauxite;
        } else if (g) {
          if (g.fuel) gain.fuel += g.fuel;
          if (g.ammo) gain.ammo += g.ammo;
          if (g.steel) gain.steel += g.steel;
          if (g.bauxite) gain.bauxite += g.bauxite;
        }
      }
      if (node.isGoal) {
        reachedBoss = true;
        // Goal node (e.g. 1-6 N) has no boss combat: do not fabricate enemyFlagSunk or airState stats!
        bossResult = { rank: 'S', enemyFlagSunk: false, airState: null, isGoalReach: true };
        break;
      }
      if (node.isDeadEnd) {
        offRoute = true;
        break;
      }
      current = nextNode;
      continue;
    }

    if (node.type === 'battle' || node.type === 'boss' || node.type === 'air_raid' || node.type === 'aerial_battle' || node.type === 'night_start') {
      battleCount++;
      const { filteredPool, glNode, pool, usedEmpirical, windowLevel, effN, priorShare, tau: compTau, bandExcluded } = nodeDrawPool(mapDef.id, nextNode, node.comps || [], hqLevel, gaugePhase,
        options, useEmpirical, customCompWeights, compModelOpts, node);
      if (glNode) {
        if (!gaugeLeftCompNodes.includes(nextNode)) gaugeLeftCompNodes.push(nextNode);
      } else if (usedEmpirical) {
        if (!empiricalCompNodes.includes(nextNode)) empiricalCompNodes.push(nextNode);
        empiricalCompLevels[nextNode] = windowLevel;
      } else if (useEmpirical && filteredPool.length > 1) {
        if (!fallbackCompNodes.includes(nextNode)) fallbackCompNodes.push(nextNode);
      }
      if (useEmpirical && filteredPool.length > 1 && !glNode) {
        empiricalCompEffN[nextNode] = effN || 0;
        if (priorShare != null) empiricalCompPriorShare[nextNode] = priorShare;
        // Wave 38: prior strength when it differs from the model's tau (measured-rate pools) / local records excluded by the HQ band
        // (tau is reported only when local records were actually blended: effN > 0)
        if (compTau != null && compTau !== compModelOpts.tau && effN > 0) (empiricalCompTau || (empiricalCompTau = {}))[nextNode] = compTau;
        if (bandExcluded > 0) (empiricalCompBandExcluded || (empiricalCompBandExcluded = {}))[nextNode] = bandExcluded;
      }
      const comp = pickWeighted(pool, envRng || Math.random);
      const enemyFleet = buildEnemyFleet(comp, enemyMaster);
      // Phase L (design §2.3 / §3.2): enemy combined fleet -> escort built from comp.escort and passed as options.enemyEscort
      const enemyEscort = comp.escort ? buildEnemyFleet({ ships: comp.escort }, enemyMaster) : null;

      // Drawn comp is a pure-submarine fleet: used only where the player has seen the enemy (night-battle decision below)
      const isPureSub = enemyFleet.every((e) => e.stype === STYPE.SS || e.stype === STYPE.SSV)
        && (!enemyEscort || enemyEscort.every((e) => e.stype === STYPE.SS || e.stype === STYPE.SSV));
      // Wave 43: the formation is chosen on arrival, BEFORE the enemy fleet is shown -> the automatic Line Abreast (5) is decided
      // per NODE from this run's drawable pool (weight > 0, escorts included): every drawable comp pure-sub -> auto 単横 unless
      // explicitly overridden with 4/5 (an explicit 1/2/3 there is still replaced, as before); a mixed sub + surface node ->
      // the requested formation (override, else default) whatever comp is drawn. No RNG: all-sub / all-surface nodes keep the
      // pre-Wave-43 formation bit for bit (isPureSub of the drawn comp equals nodeSub.allSub there).
      const nodeSub = poolSubClass(pool, enemyMaster);
      const nodeAllSub = nodeSub ? nodeSub.allSub : isPureSub;
      const nodeFormOverride = nodeFormations[nextNode];
      const wantedForm = nodeAllSub
        ? ((nodeFormOverride === 4 || nodeFormOverride === 5) ? nodeFormOverride : 5)
        : (nodeFormOverride || defaultFormation);
      // Formation legality (zh.kcwiki 战斗「阵形选择」/ en Combat): with <= 3 ships there is no formation prompt (单纵 forced);
      // 轮型 needs >= 5 ships, the other formations >= 4. Counted on ships still in the fleet (sunk ones leave it).
      const shipsInFleet = allyFleet.filter((s) => s.hp > 0).length;
      const allyForm = shipsInFleet <= 3 ? 1 : (wantedForm === 3 && shipsInFleet < 5 ? 1 : wantedForm);
      // Wave 42: why this formation (statistics only, no RNG; runMonteCarlo aggregates it into effectiveFormations)
      const formWhy = allyForm !== wantedForm ? (shipsInFleet <= 3 ? FORM_WHY.fewShips : FORM_WHY.noRing)
        : (nodeAllSub && nodeFormOverride !== 4 && nodeFormOverride !== 5) ? FORM_WHY.autoSub
          : nodeFormOverride ? FORM_WHY.override : FORM_WHY.default;
      const forms = comp.formations && comp.formations.length ? comp.formations : [comp.formation || 1];
      // Phase D3: optional comp.formationWeights (parallel to formations, e.g. 5-5 S P1 複縦 41 / 輪形 59 from KCNav); one draw
      // either way, so comps without it (every pre-Phase-D map) keep the uniform pick and the same random stream
      // Wave 33b: comp.formationWeightsByHq = [{ maxHq, formationWeights }] (ascending, last 120) overrides it per HQ band (KCNav
      // 6-2 F / 6-3 E: the enemy formation mix depends on the admiral level); same single draw
      const fw = compFormationWeights(comp, hqLevel, gaugePhase);
      const enemyForm = (fw && fw.length === forms.length)
        ? pickFormationWeighted(forms, fw, (envRng || Math.random)())
        : forms[Math.floor((envRng || Math.random)() * forms.length)];
      const isBoss = node.type === 'boss';

      // Single-fleet night battle vs pure-sub enemies deals only 1-HP scratch while wasting ammo/morale & risking enemy sub torps (P1-5)
      const enterNightForNode = isBoss ? (nightOnBoss && !isPureSub) : (!!node.enterNight || (nightNodeSet !== null && nightNodeSet.has(nextNode) && !isPureSub));
      const touchUsedBefore = sortieSpecialState.touchUsed;
      const kongouBefore = sortieSpecialState.kongouUses;

      // Phase L (design §2.7, D23): base air raid on the move into the boss node (raid sub-stream; before the battle, so ground
      // losses reduce the boss waves)
      // (route ctx visited list without the boss node itself = the nodes visited before the trigger, for raid routeFactors)
      if (lbasState && isBoss && lbasPrep.raidSpec) LB.maybeRaid(lbasState, lbasPrep, enemyMaster, gaugePhase, visited.slice(0, -1));
      // Phase L (design §2.3): pre-air hook only when an LBAS wave targets this node and has not fired yet
      const lbasHook = lbasState && LB.hasPendingWaves(lbasState, lbasPrep, nextNode)
        ? (em, info) => withRng(lbasState.rng, () => LB.runNodeLbas(lbasState, lbasPrep, nextNode, node, em, { ...info, enemyFormId: enemyForm }))
        : null;

      // Addendum A5 (design §3.6 fallback): a node the engine cannot simulate (nodes[x].unsupported, e.g. 'combined') -> the fleet
      // battle is skipped (LBAS still attacks so its statistics stay available); at the boss the S / A rates become null.
      if (node.unsupported) {
        if (lbasHook) {
          // same tagging as combat.js simulateBattleVsCombined (main[0] the only flagship, escort slotPos 6..11)
          enemyFleet.forEach((s, i) => { s.slotPos = i; s.isFlagship = i === 0; if (enemyEscort) s._cfRole = 'main'; });
          if (enemyEscort) enemyEscort.forEach((s, i) => { s.slotPos = 6 + i; s.isFlagship = false; s._cfRole = 'escort'; });
          // formation from the drawn formation id (review P3-8): combined -> ENEMY_CF_FORMATIONS entry (combat.js mapping),
          // single -> FORMATIONS[id]
          const cfEntry = enemyEscort ? LB.cfFormationOf(enemyForm) : null;
          lbasHook(enemyFleet, {
            enemyEscort, enemyForm: cfEntry ? cfEntry.main : (FORMATIONS[enemyForm] || FORMATIONS[1]), ...(cfEntry ? { enemyCF: cfEntry } : {}),
            isAirRaid: node.type === 'air_raid', isAerialBattle: node.type === 'aerial_battle', ev: null,
          });
        }
        if (isBoss) {
          reachedBoss = true;
          unsupportedBoss = nextNode;
          bossResult = { rank: null, enemyFlagSunk: false, airState: null, unsupported: node.unsupported };
          break;
        }
        current = nextNode;
        continue;
      }

      // Wave 51: 洋上補給 (item 146) carried by a surviving ship -> used before the boss formation select (no RNG)
      if (isBoss && options.underwayReplenishment !== false) {
        const urN = applyUnderwayReplenishment(allyFleet);
        if (urN) urUsed += urN;
      }

      // Wave 62 (audit62 S1): a Taiha flagship that advanced with damage control uses it at the start of this battle (before every
      // phase; ww 応急修理要員 / ww 7-1「次マスで戦闘開始した瞬間発動扱い」); non-battle nodes passed on the way never get here
      if (flagDcPending) {
        flagDcPending = false;
        applyFlagshipDamecon(allyFleet[0]);
      }
      // Wave 62 (audit62 S6): fuel / ammo each ship holds when this battle starts (refunded if it sinks in it)
      const preBattleSupply = allyFleet.map((s) => (s.hp > 0 ? [s.fuelPct, s.ammoPct] : null));

      // Wave 104: support fleet at this battle -- en-route support at a non-boss battle / night-start node, boss support at the
      // boss; never at air-raid / aerial-battle nodes. Arrival rolled here (support arrival stream); the hook runs the support
      // attacks inside simulateBattle on the support attack stream. null = no support here / it did not arrive.
      const supportHook = supportState ? SP.battleHook(supportState, supportPrep, nextNode, node.type) : null;

      let battleRng = combatRng;
      if (nodeCombatRng) {
        const nv = (nodeVisitCount.get(nextNode) || 0) + 1;
        nodeVisitCount.set(nextNode, nv);
        battleRng = nodeCombatRng(nextNode, nv);
      }
      const res = withRng(battleRng, () => simulateBattle(allyFleet, enemyFleet, {
        allyFormation: allyForm,
        enemyFormation: enemyForm,
        isAirRaid: node.type === 'air_raid',
        airRaidFuelCost: node.heavyAirRaid ? 4 : node.fuelCost,
        airRaidAmmoCost: node.heavyAirRaid ? 8 : node.ammoCost,
        isAerialBattle: node.type === 'aerial_battle',
        isNightStart: node.type === 'night_start',
        isNorthernMap,
        normalCost: !!node.normalCost || isBoss,
        ...(node.subCost && !isBoss ? { subCost: true } : {}), // Wave 33 (6-3 B): ASW-node cost for any comp
        enterNight: enterNightForNode,
        useEmpirical: options.useEmpirical !== false,
        envRng,
        ...(detection ? { detection } : {}), // (Wave 59)
        sortieState: sortieSpecialState,
        ...(enemyEscort ? { enemyEscort } : {}),
        ...(lbasHook ? { preAirHook: lbasHook } : {}),
        ...(supportHook ? { supportHook } : {}), // Wave 104
        // Wave 51: map historical (史実) damage bonus of this node (7-4 / 7-5 defs: mapDef.historicalBonus[node])
        ...(mapDef.historicalBonus && mapDef.historicalBonus[nextNode] ? { historicalBonus: mapDef.historicalBonus[nextNode] } : {}),
      }));
      // LBAS waves aimed at a night-start node are spent without an attack (M§3.2; simulateBattle never calls the hook there)
      if (lbasHook && node.type === 'night_start') LB.markWasted(lbasState, lbasPrep, nextNode);
      // Wave 62 (audit62 S6; ww「補給」/「資材」, en Resources): a ship sunk in this battle returns the fuel / ammo it held when the
      // battle started (whole units) to the stockpile
      for (let i = 0; i < allyFleet.length; i++) {
        const s = allyFleet[i];
        if (preBattleSupply[i] && !(s.hp > 0)) {
          s._sunkRefundFuel = Math.floor(((s.fuelMax || 25) * preBattleSupply[i][0]) / 100 + 1e-6);
          s._sunkRefundAmmo = Math.floor(((s.ammoMax || 25) * preBattleSupply[i][1]) / 100 + 1e-6);
        }
      }
      nodeAirStates[nextNode] = res.airState;
      {
        const sunk = [];
        for (const e of enemyFleet) if (e.hp <= 0) sunk.push(e.stype);
        if (enemyEscort) for (const e of enemyEscort) if (e.hp <= 0) sunk.push(e.stype);
        // Wave 43: formSub = pure-sub draw share of a MIXED node's pool (absent on all-sub / all-surface nodes)
        battleLog.push({ node: nextNode, rank: res.rank, boss: isBoss, sunk, form: allyForm, formWhy, formReq: nodeFormOverride || defaultFormation,
          ...(nodeSub && nodeSub.mixed ? { formSub: nodeSub.share } : {}), ...(res.detectFail ? { detectFail: true } : {}) });
      }
      // Wave 51: one 潜水艦補給物資 per battle in which the submarine fleet attack fired (zh 舰娘特殊攻击 §潜水舰队攻击;
      // combat.js executeSpecialPlan decrements the stock once per battle)
      if (Array.isArray(res.specialAttacks) && res.specialAttacks.some((t) => t.kind === 'subFleetAttack')) subSuppliesUsed++;
      if (res.jetSteel > 0) jetSteel += res.jetSteel; // Wave 51: carrier jet assault steel (consumed on return, en)
      if (!touchUsedBefore && sortieSpecialState.touchUsed) touchFired = { kind: sortieSpecialState.touchKind, node: nextNode, atBoss: isBoss };
      if (sortieSpecialState.kongouUses > kongouBefore) {
        kongouTouches += sortieSpecialState.kongouUses - kongouBefore;
        if (isBoss) kongouAtBoss += sortieSpecialState.kongouUses - kongouBefore;
      }

      if (isBoss) {
        reachedBoss = true;
        bossResult = res;
        break;
      }

      if (node.isDeadEnd) {
        offRoute = true;
        break;
      }

      // Retreat check (KanColle single-fleet rules):
      // - Flagship Taiha (or sunk) forces an immediate retreat (neither 1-6 beforeGoal nor retreatOnTaiha=false can bypass it) UNLESS
      //   the flagship carries an unused damage-control item: then the game offers a dedicated advance / retreat screen (Wave 62
      //   audit62 S1: ww 応急修理要員 §旗艦装備時の効果, en Emergency_Repair_Personnel, KC3 SortieManager isDameconDecision; the former
      //   "damecon cannot bypass it" rule, review P1-6, had no source). Modelled like the escorts' damecon: advance; the item is
      //   used at the start of the next battle (above), a goal / route reached without another battle keeps it.
      // - On 1-6 B/D (directly preceding goal N), escorts can safely advance when Taiha
      // - On normal nodes, retreat if any Taiha escort lacks a Damcon (42/43)
      const flag = allyFleet[0];
      const flagTaiha = !!(flag && (isTaiha(flag) || flag.hp <= 0));
      const flagDcAdvance = flagTaiha && flag.hp > 0 && hasDamcon(flag);
      const isBeforeSafeGoal = !!node.beforeGoal;
      const mustRetreat = (flagTaiha && !flagDcAdvance) || (!isBeforeSafeGoal && retreatOnTaiha && res.anyUnprotectedTaiha);

      if (mustRetreat) {
        retreatedAt = nextNode;
        taihaShipIdx = flagTaiha && !flagDcAdvance ? 0 : allyFleet.findIndex((s) => (isTaiha(s) || s.hp <= 0) && !hasDamcon(s));
        break;
      }
      if (flagDcAdvance) flagDcPending = true;
    }

    current = nextNode;
  }

  // Real resource costs: fuel, ammo, bauxite (5/plane), repair fuel/steel/time, buckets (chuuha/taiha), damcons
  let planesLost = 0;
  let fuelCost = 0;
  let ammoCost = 0;
  let repairFuel = 0;
  let repairSteel = 0;
  let repairSec = 0;
  let unbucketedRepairSec = 0;
  // Wave 37: time rule (default) unless options.bucketRule === 'legacy'
  const legacyRule = options.bucketRule === 'legacy';
  const timeT = legacyRule ? 0 : (options.bucketMinutes != null && options.bucketMinutes !== '' ? Number(options.bucketMinutes) : DEFAULT_BUCKET_MINUTES);
  let bucketsShouhai = 0, naturalShips = 0, bucketedSec = 0;
  // Wave 96(b): the natural-repair curve (default) -- a natural repair costs naturalBucketFraction(t) buckets, t >= T uses a bucket
  const timeCost = legacyRule ? null : (options._timeRule || resolveTimeRule(options)); // (Wave 97: runMonteCarlo passes it)
  const curve = !!(timeCost && timeCost.curve);
  let naturalBuckets = 0;
  // Wave 27: bucket threshold rule (legacy rule, only when bucketMinMinutes > 0; runMonteCarlo normalises the options)
  const bucketRule = legacyRule && options.bucketMinMinutes > 0 ? { minMinutes: Number(options.bucketMinMinutes), cvChuuha: !!options.bucketCvChuuha } : null;
  let bucketsTaiha = 0, bucketsChuuha = 0, naturalChuuha = 0, naturalChuuhaSec = 0;
  let sunkRefundFuel = 0, sunkRefundAmmo = 0; // Wave 62 (audit62 S6)
  for (let i = 0; i < allyFleet.length; i++) {
    const s = allyFleet[i];
    // Wave 51: 洋上補給 draws the replenished fuel / ammo from the home port at the time it is used (wikiwiki 洋上補給「補給した分
    // だけ母港の燃料弾薬が消費される」; the marriage 15% reduction is not applied to it) -> charged as is, sunk ships included.
    const urFuel = s._urFuel || 0;
    const urAmmo = s._urAmmo || 0;
    // A sunk ship (hp <= 0: retreatOnTaiha=false, or a ship that entered a battle already Taiha without damecon) is never
    // resupplied and costs no bauxite / repair / buckets. Wave 62 (audit62 S6; ww「補給」「例外として、艦が轟沈すると…燃料弾薬が回収
    // される」, ww「資材」「轟沈艦が戦闘開始前に保有していた燃料および弾薬が返却される」, en Resources): the fuel / ammo it held when the
    // battle in which it sank started go back to the stockpile -> its cost is 洋上補給 - refund (may be negative); the refund is
    // also reported on its own (sunkRefund). (Wave 51 had read ja 補給 as "lost with it".)
    if (!(s.hp > 0)) {
      const rf = s._sunkRefundFuel || 0;
      const ra = s._sunkRefundAmmo || 0;
      sunkRefundFuel += rf;
      sunkRefundAmmo += ra;
      fuelCost += urFuel - rf;
      ammoCost += urAmmo - ra;
      continue;
    }
    for (let j = 0; j < startPlanes[i].length; j++) {
      planesLost += Math.max(0, startPlanes[i][j] - (s.planes[j] || 0));
    }
    const fMax = s.fuelMax || 25;
    const aMax = s.ammoMax || 25;
    const startFuelPct = (!fullHpStart && shipDefs[i]?.fuelPct != null) ? shipDefs[i].fuelPct : 100;
    const startAmmoPct = (!fullHpStart && shipDefs[i]?.ammoPct != null) ? shipDefs[i].ammoPct : 100;
    // Wave 62 (audit62 S5): the amounts lost are whole units (per-battle consumption, combat.js finishBattle; maelstrom / special
    // attack extras keep their own rounding and are floored here with them); a married ship pays floor(0.85 L) when L > 1, else L
    // (KC3 Ship.calcResupplyCost: the 85 % applies to the resupply amount and never goes below 1). 洋上補給 is added as is.
    const married = (s.lv || 1) >= 100;
    const resupplyOf = (lost) => (married && lost > 1 ? Math.floor((lost * 85) / 100) : lost);
    // The cost is what it takes to bring the ship back to its starting fuel / ammo, i.e. what the sortie burned. With --current-hp
    // (partial start) and 洋上補給, the ship can come back with MORE than it left with: lostFuel < 0. That surplus was bought by
    // urFuel and is still in the ship (the next resupply is that much smaller), so it is netted against urFuel on purpose:
    // cost = urFuel + start - end = burned (e.g. start 40, burn 20, 洋上補給 +47, burn 20 -> end 47: cost 40, not 47). A full
    // start can never end above 100 %, so lostFuel >= 0 there. (Wave 63: geminireview §41-3.3 proposed clamping lost at 0 ->
    // not applied, it would charge the surplus left in the ship.)
    const lostFuel = Math.floor((fMax * (startFuelPct - s.fuelPct)) / 100 + 1e-6);
    const lostAmmo = Math.floor((aMax * (startAmmoPct - s.ammoPct)) / 100 + 1e-6);
    fuelCost += Math.max(0, resupplyOf(lostFuel) + urFuel);
    ammoCost += Math.max(0, resupplyOf(lostAmmo) + urAmmo);
    // Sunk ships (hp <= 0 under --no-retreat) are lost permanently and do NOT incur docking repair or bucket cost!
    if (s.hp > 0) {
      const dmg = Math.max(0, s.maxHp - s.hp);
      if (dmg > 0) {
        repairFuel += Math.floor(dmg * fMax * 0.032);
        repairSteel += Math.floor(dmg * fMax * 0.06);
        const sec = calcRepairSeconds(s);
        repairSec += sec;
        if (!legacyRule) {
          // Wave 37 time rule: t > T minutes -> bucket (any damage state), else natural repair priced per minute
          // (Wave 96: under the natural-repair curve t >= T -> bucket, else a fraction of a bucket)
          if (curve ? sec >= timeT * 60 : sec > timeT * 60) {
            bucketedSec += sec;
            if (isTaiha(s)) bucketsTaiha++;
            else if (isChuuhaOrWorse(s)) bucketsChuuha++;
            else bucketsShouhai++;
          } else {
            unbucketedRepairSec += sec;
            naturalShips++;
            if (curve) naturalBuckets += naturalBucketFraction(sec / 60, timeCost);
            if (isChuuhaOrWorse(s)) { naturalChuuha++; naturalChuuhaSec += sec; } // chuuha or taiha repaired naturally
          }
        } else if (bucketRule) {
          const kind = classifyRepair(s, sec, bucketRule);
          if (kind === 'bucketTaiha') bucketsTaiha++;
          else if (kind === 'bucketChuuha') bucketsChuuha++;
          else {
            unbucketedRepairSec += sec;
            if (kind === 'naturalChuuha') { naturalChuuha++; naturalChuuhaSec += sec; }
          }
        } else if (!isChuuhaOrWorse(s)) unbucketedRepairSec += sec;
      }
    }
  }
  const bauxCost = planesLost * 5;
  // Separate surviving Taiha ships from Sunk ships (hp <= 0) cleanly!
  const sunkShips = allyFleet.map((s, i) => (s.hp <= 0 ? i : -1)).filter((i) => i >= 0);
  const taihaShips = allyFleet.map((s, i) => (s.hp > 0 && isTaiha(s) ? i : -1)).filter((i) => i >= 0);
  const bucketsUsed = !legacyRule ? bucketsTaiha + bucketsChuuha + bucketsShouhai
    : bucketRule ? bucketsTaiha + bucketsChuuha : allyFleet.filter((s) => s.hp > 0 && isChuuhaOrWorse(s)).length;
  const damconUsed = allyFleet.reduce((sum, s) => sum + (s.damconConsumed || 0), 0);
  // Raw resource cost: Fuel + Ammo + RepairFuel + RepairSteel + 3 * Bauxite (default weights 1/1/1/3 keep the original expression)
  // runMonteCarlo passes normalised (complete) weights; direct callers may pass a partial object -> missing keys = default
  const rwIn = options.resourceWeights;
  const rw = rwIn && (rwIn.fuel == null || rwIn.ammo == null || rwIn.steel == null || rwIn.bauxite == null) ? fillResourceWeights(rwIn) : rwIn;
  let resourceCost = rw
    ? rw.fuel * (fuelCost + repairFuel) + rw.ammo * ammoCost + rw.steel * (repairSteel + jetSteel) + rw.bauxite * bauxCost
    : fuelCost + ammoCost + repairFuel + repairSteel + jetSteel + bauxCost * 3;
  // Phase L (design §2.6): LBAS sortie cost + resupply + jet steel + raid resource loss, only when LBAS is on
  // (default weights 1 / 1 / 1 / 3 like the fleet expression; deployment bauxite is informational only)
  const lbasRec = lbasState ? LB.finishSortie(lbasState, lbasPrep) : null;
  if (lbasRec) {
    const lc = lbasRec.cost;
    resourceCost += rw
      ? rw.fuel * lc.fuel + rw.ammo * lc.ammo + rw.steel * lc.steel + rw.bauxite * lc.bauxite
      : lc.fuel + lc.ammo + lc.steel + lc.bauxite * 3;
  }
  // Wave 104: support expedition cost (fuel 50 % / ammo 80 % of a full load every sortie, arrived or not (wiki; support.js
  // finishSortie), bauxite for planes shot down), weighted like
  // the fleet's resources (default 1 / 1 / 1 / 3), only when support is on
  const supportRec = supportState ? SP.finishSortie(supportState, supportPrep) : null;
  if (supportRec) {
    const sc = supportRec.cost;
    resourceCost += rw
      ? rw.fuel * sc.fuel + rw.ammo * sc.ammo + rw.bauxite * sc.bauxite
      : sc.fuel + sc.ammo + sc.bauxite * 3;
  }
  const resourceGainValue = rw
    ? rw.fuel * gain.fuel + rw.ammo * gain.ammo + rw.steel * gain.steel + rw.bauxite * gain.bauxite
    : gain.fuel + gain.ammo + gain.steel + gain.bauxite * 3;
  // Composite sortie cost (P1-9): prices buckets (default 300/bucket) & unbucketed dock time (default 1.5/min)
  // Wave 37: time rule -> B / r from resolveTimeRule ('' = unset like everywhere else; natural repair minute = explicit
  // repairMinuteCost, else bucketCost / T, T = 0: no natural repair). Legacy: the pre-Wave-37 expressions ('' -> Number('') = 0).
  const bucketWeight = timeCost ? timeCost.bucketCost : (options.bucketCost != null ? Number(options.bucketCost) : DEFAULT_BUCKET_COST);
  const repairMinWeight = timeCost ? timeCost.perMinute
    : (options.repairMinuteCost != null ? Number(options.repairMinuteCost) : DEFAULT_REPAIR_MINUTE_COST);
  // (Wave 96: the natural-repair curve prices natural repair in buckets; the straight line keeps its per-minute expression)
  const compositeCost = curve ? resourceCost + (bucketsUsed + naturalBuckets) * bucketWeight
    : resourceCost + bucketsUsed * bucketWeight + (unbucketedRepairSec / 60) * repairMinWeight;

  return {
    visited,
    battleCount,
    reachedBoss,
    offRoute,
    retreatedAt,
    taihaShipIdx,
    taihaShips,
    sunkShips,
    bossResult,
    fuelCost,
    ammoCost,
    // Wave 62 (audit62 S6): fuel / ammo returned by ships sunk in this sortie (already netted into fuelCost / ammoCost; key only
    // when a ship sank)
    ...(sunkRefundFuel || sunkRefundAmmo ? { sunkRefund: { fuel: sunkRefundFuel, ammo: sunkRefundAmmo } } : {}),
    repairFuel,
    repairSteel,
    ...(jetSteel ? { jetSteel } : {}), // Wave 51: carrier jet assault steel (only when jets attacked)
    repairMinutes: repairSec / 60,
    unbucketedRepairMinutes: unbucketedRepairSec / 60,
    bauxCost,
    resourceCost,
    resourceGain: gain,
    resourceGainValue,
    compositeCost,
    bucketsUsed,
    bucketsTaiha,
    bucketsChuuha,
    naturalChuuha,
    naturalChuuhaMinutes: naturalChuuhaSec / 60,
    // Wave 37 (time rule only): small-damage buckets, ships repaired naturally, docking time avoided by buckets
    ...(!legacyRule ? { bucketsShouhai, naturalShips, bucketedMinutes: bucketedSec / 60 } : {}),
    ...(curve ? { naturalBuckets } : {}), // Wave 96: bucket fractions of the natural repairs (natural-repair curve)
    damconUsed,
    nodeAirStates,
    empiricalCompNodes,
    fallbackCompNodes,
    ...(options.gaugeLeft != null ? { gaugeLeftCompNodes } : {}), // Wave 33d (only with gaugeLeft)
    empiricalCompLevels,
    empiricalCompEffN,
    empiricalCompPriorShare,
    ...(empiricalCompTau ? { empiricalCompTau } : {}),                   // Wave 38 (only when used)
    ...(empiricalCompBandExcluded ? { empiricalCompBandExcluded } : {}), // Wave 38 (only when used)
    touchFired,
    kongouTouches,
    kongouAtBoss,
    ...(subSuppliesUsed ? { subSuppliesUsed } : {}),          // Wave 51 (only when the submarine fleet attack fired)
    ...(urUsed ? { underwayReplenishmentUsed: urUsed } : {}), // Wave 51 (only when 洋上補給 was used)
    battleLog,
    ...(lbasRec ? { lbas: lbasRec, lbasCost: lbasRec.cost } : {}),
    ...(supportRec ? { support: supportRec, supportCost: supportRec.cost } : {}), // Wave 104
    ...(unsupportedBoss ? { unsupportedBoss } : {}),
    // Wave 61 (transport gauge only): TP_S at the landing node (null = never landed) and the TP delivered by this sortie
    // (boss S / SS: TP_S, A: floor(0.7 TP_S), else 0; unsupported boss: rank null -> 0)
    ...(tpSpec ? { tpLoad, tpDelivered: reachedBoss && bossResult && tpLoad != null ? TR.deliveredTp(tpLoad, bossResult.rank) : 0 } : {}),
  };
}

// Requested formations the fleet size does not allow (simulateOneSortie silently fights them in 单纵; review P3-4).
function describeFormationLegality(nShips, formation, nodeFormations) {
  const req = [formation, ...Object.values(nodeFormations || {})].filter((f) => f != null);
  if (nShips <= 3 && req.some((f) => f !== 1)) return `舰队只有 ${nShips} 艘，无法选择阵形，全程按单纵阵计算。`;
  if (nShips === 4 && req.includes(3)) return '轮型阵需要至少 5 艘舰，4 艘时选轮型的节点按单纵阵计算。';
  return null;
}

// Wave 42 (review 三十.2): the formation the engine actually fought each battle node with, and why. simulateOneSortie tags every
// battleLog entry ({ form, formWhy, formReq = the formation asked for at the node: override, else default }); runMonteCarlo
// aggregates them per node (counts only, no RNG) into effectiveFormations.
const FORM_WHY = { default: 0, override: 1, autoSub: 2, fewShips: 3, noRing: 4 };
const FORM_WHY_NAMES = ['default', 'override', 'autoSub', 'fewShips', 'noRing'];
const EFF_FORM_MIN_REACH = 0.5;   // % of sorties: rarer nodes are left out of the text (same fold as the CLI node line)
const EFF_FORM_MARK_REACH = 30;   // % of sorties: nodes reached less often carry their reach (side branches)
const shortFormName = (f) => (FORMATIONS[f] ? FORMATIONS[f].name.replace(/阵$/, '') : String(f));
const pct1 = (x) => (x >= 10 ? String(Math.round(x)) : String(Number(x.toFixed(1))));
// formAgg: node -> { n, pos (sum of battle indices, for route order), c: { (requested * 8 + form) * 8 + why: count } }
function buildEffectiveFormations(formAgg, trials, defaultFormation) {
  const order = Object.keys(formAgg).sort((a, b) => (formAgg[a].pos / formAgg[a].n) - (formAgg[b].pos / formAgg[b].n) || (a < b ? -1 : a > b ? 1 : 0));
  const nodes = {};
  for (const node of order) {
    const ag = formAgg[node];
    const forms = Object.entries(ag.c)
      .map(([k, c]) => ({ formation: Math.floor(k / 8) % 8, reason: FORM_WHY_NAMES[k % 8], requested: Math.floor(k / 64), share: Number(((c / ag.n) * 100).toFixed(1)), _c: c }))
      .sort((x, y) => y._c - x._c || x.formation - y.formation);
    for (const f of forms) delete f._c;
    nodes[node] = { reach: Number(((ag.n / trials) * 100).toFixed(2)), forms };
    // Wave 43: mixed sub + surface node -> pure-sub share of its draw pool (%); absent on all-sub / all-surface nodes
    if (ag.sub != null) nodes[node].subShare = Number((ag.sub * 100).toFixed(1));
  }
  const eff = { default: defaultFormation, nodes };
  eff.text = formatEffectiveFormations(eff);
  return eff;
}
// Display tag per reason (override / default: none). An explicit request (an override that is not the default) the engine could
// not honour is named: 「C:单横(纯潜自动·要求复纵)」, 「F:单纵(要求轮型·不足5艘)」, 「C:单纵(≤3艘强制)」.
function formWhyTag(f, def) {
  const asked = f.requested != null && f.requested !== def && f.requested !== f.formation ? `·要求${shortFormName(f.requested)}` : '';
  if (f.reason === 'autoSub') return `纯潜自动${asked}`;
  if (f.reason === 'fewShips') return `≤3艘强制${asked}`;
  if (f.reason === 'noRing') return '要求轮型·不足5艘';
  return '';
}
// "默认复纵 | E:单横(纯潜自动) F:轮型 B:轮型": visited nodes in route order whose effective formation differs from the default, or
// where the engine did not fight the requested formation (fleet-size rules, pure-sub auto 单横 over an explicit 1/2/3 override) even
// if that equals the default; a node fought in several formations lists each such entry with its share of the node's battles.
// Wave 43: a mixed sub + surface node (v.subShare) fought in a formation other than 单横 / 警戒 is listed even at the default and
// carries the node's pure-sub share once: 「C:复纵(含潜艇编成35%)」 (the formation is picked before the enemy is shown).
const subShareTxt = (x) => (x < 0.1 ? '<0.1' : x > 99 && x < 100 ? '>99' : pct1(x));
function formatEffectiveFormations(eff, { minReach = EFF_FORM_MIN_REACH, markReach = EFF_FORM_MARK_REACH } = {}) {
  if (!eff || !eff.nodes) return '';
  const parts = [];
  for (const [node, v] of Object.entries(eff.nodes)) {
    if (!(v.reach >= minReach)) continue;
    const mixedSub = v.subShare != null;
    const subHint = (f) => mixedSub && f.formation !== 5 && f.formation !== 6;
    const odd = v.forms.filter((f) => f.formation !== eff.default || f.reason === 'fewShips' || f.reason === 'noRing'
      || (f.requested != null && f.requested !== f.formation) || subHint(f));
    if (!odd.length) continue;
    const reachTxt = pct1(v.reach); // round first, compare the shown value (29.96 -> "30" is not marked)
    const reachTag = Number(reachTxt) < markReach ? `到达${reachTxt}%` : '';
    const hintAt = odd.findIndex(subHint);
    parts.push(`${node}:${odd.map((f, i) => {
      const tags = [formWhyTag(f, eff.default), i === hintAt ? `含潜艇编成${subShareTxt(v.subShare)}%` : '',
        f.share < 99.5 ? `本点${pct1(f.share)}%` : '', i === odd.length - 1 ? reachTag : ''].filter(Boolean);
      return `${shortFormName(f.formation)}${tags.length ? `(${tags.join('·')})` : ''}`;
    }).join('/')}`);
  }
  return `默认${shortFormName(eff.default)}${parts.length ? ` | ${parts.join(' ')}` : ''}`;
}

// Run N Monte Carlo trials and aggregate rich statistics (supports options.seed for 2-Stream CRN & options.collectTrials)
// Wave 33b: does any comp of the map carry non-uniform draw weights (KCNav / wiki rates)? Cached per mapDef.
const compRatesCache = new WeakMap();
function mapHasCompRates(mapDef) {
  if (!mapDef || typeof mapDef !== 'object') return false;
  let v = compRatesCache.get(mapDef);
  if (v === undefined) {
    // a node whose comps do not all share one draw weight, or any per-HQ / per-phase weights (review P3: an explicit but uniform
    // weight such as 50 on every comp is still an equal-weight prior)
    v = Object.values(mapDef.nodes || {}).some((n) => {
      const comps = n && n.comps ? n.comps : [];
      if (comps.some((c) => !!c.weightByHq || !!c.weightByPhase || !!c.weightByGaugeLeft)) return true;
      const ws = new Set(comps.map((c) => (c.weight != null ? c.weight : 1)));
      return ws.size > 1;
    });
    compRatesCache.set(mapDef, v);
  }
  return v;
}
function runMonteCarlo(shipDefs, mapDef, enemyMaster, options = {}) {
  // Wave 27: normalise the cost-model options once per run (library callers get a 400 on bad input). Default values are
  // removed so trials take the original code path; without any of these keys `options` is used untouched.
  // Wave 37: bucketRule ('time' default / 'legacy'), bucketMinutes (time rule) and the legacy-only bucketMinMinutes /
  // bucketCvChuuha are checked first (400 on bad values or fields of the other rule).
  const ruleErr = bucketRuleError(options);
  if (ruleErr) throw badOption(ruleErr);
  if (options.resourceWeights !== undefined || options.bucketMinMinutes !== undefined || options.bucketCvChuuha !== undefined) {
    const rwN = normalizeResourceWeights(options.resourceWeights);
    const bErr = validateBucketMinMinutes(options.bucketMinMinutes);
    if (bErr) throw badOption(bErr);
    if (options.bucketCvChuuha != null && typeof options.bucketCvChuuha !== 'boolean') throw badOption(`参数 bucketCvChuuha 必须为布尔值 (收到: ${JSON.stringify(options.bucketCvChuuha)})`);
    const bMin = options.bucketMinMinutes != null && options.bucketMinMinutes !== '' ? Number(options.bucketMinMinutes) : 0;
    const cvRule = options.bucketCvChuuha === true;
    options = { ...options };
    delete options.resourceWeights;
    delete options.bucketMinMinutes;
    delete options.bucketCvChuuha;
    if (rwN) options.resourceWeights = rwN;
    if (bMin > 0) {
      options.bucketMinMinutes = bMin;
      if (cvRule) options.bucketCvChuuha = true;
    }
  }
  // Wave 33d: gaugeLeft (kills left) validated once per run (400); an unset phase follows it (1 -> final, >= 2 -> pre), an explicit
  // phase must agree. Absent -> options untouched (default runs unchanged).
  const glRun = options.gaugeLeft != null && options.gaugeLeft !== '' ? resolveGaugeLeft(mapDef, options.gaugeLeft, options.gaugePhase) : null;
  if (glRun) options = { ...options, gaugeLeft: glRun.gaugeLeft, gaugePhase: glRun.gaugePhase };
  else if (options.gaugeLeft != null) { options = { ...options }; delete options.gaugeLeft; }
  // Wave 61: transport gauge (mapDef.gauge.tp) -> per-run TP aggregation; tpLeft (TP left, 400 on bad values / maps without a TP
  // gauge) only sets the horizon of the clear statistics. Absent on every other map (no key, no work).
  const tpRun = options.tpLeft != null && options.tpLeft !== '' ? resolveTpLeft(mapDef, options.tpLeft, options.gaugePhase) : null;
  const tpSpec = TR.isTpGauge(mapDef) ? mapDef.gauge : null;
  const tpAgg = tpSpec ? {
    H: tpRun ? tpRun.tpLeft : tpSpec.tp,
    hist: new Map(),     // delivered TP -> trials
    costBy: new Map(),   // delivered TP -> sum of compositeCost (cost-to-clear CI)
    loadHist: new Map(), // TP_S at the landing node -> landed trials
    landed: 0, sRuns: 0, aRuns: 0, sum: 0, sum2: 0,
  } : null;
  const legacyRuleRun = options.bucketRule === 'legacy';
  const bucketRuleRun = legacyRuleRun && options.bucketMinMinutes > 0 ? { thresholdMinutes: options.bucketMinMinutes, cvChuuha: !!options.bucketCvChuuha } : null;
  // Wave 37: time rule parameters of the run (null under the legacy rule)
  const timeRuleRun = legacyRuleRun ? null : resolveTimeRule(options);
  // Phase D (E1): player branch choices validated once per run (400 on bad input); null for maps without choices
  const rcRun = (mapDef.choices || options.routeChoices != null) ? resolveRouteChoices(mapDef, options.routeChoices) : null;
  // Phase L (design §2.3): sortie restrictions (6-4: BB / CV <= 2; routeKit, L3) -> 400; maps without fleetLimits skip it
  if (mapDef.fleetLimits && typeof RK.assertFleetLimits === 'function') RK.assertFleetLimits(mapDef, shipDefs);
  // Phase L: LBAS prepared once per run (400 on bad input); null = LBAS off (e.g. lbas: { squadrons: [] })
  const lbasPrepRun = options.lbas != null ? LB.prepareLbas(mapDef, options.lbas, { gaugePhase: options.gaugePhase || 'pre', ...(glRun ? { gaugeLeft: glRun.gaugeLeft } : {}) }) : null;
  const lbasAgg = lbasPrepRun ? LB.createAggregator(lbasPrepRun) : null;
  // Wave 104: support fleets prepared once per run (400 on bad input / maps without supportAllowed); null = support off
  const supportPrepRun = options.support != null ? SP.prepareSupport(mapDef, options.support) : null;
  SP.assertNoMainOverlap(supportPrepRun, shipDefs);
  const supportAgg = supportPrepRun ? SP.createAggregator(supportPrepRun) : null;
  let totalSupportFuel = 0, totalSupportAmmo = 0, totalSupportBaux = 0;
  let unsupportedBossTrials = 0;
  let unsupportedBossNode = null;
  const trials = options.trials || 2000;
  const hqLevel = options.hqLevel || 65;
  const hasSeed = options.seed != null;
  const baseSeed = hasSeed ? (options.seed >>> 0) : 0;
  const collectTrials = !!options.collectTrials;
  const mtC = compileMetricTargets(options.metricTargets, mapDef); // Wave 28 (null without options.metricTargets); Wave 52: + mapDef (reach targets)

  const previewFleet = shipDefs.map((d) => cloneShipForSortie(d, false));
  const airPower = calcFleetAirPower(previewFleet);
  const losCn1 = Number(calcFleetLoS33(previewFleet, hqLevel, 1).toFixed(2));
  const losCn2 = Number(calcFleetLoS33(previewFleet, hqLevel, 2).toFixed(2));
  const losCn3 = Number(calcFleetLoS33(previewFleet, hqLevel, 3).toFixed(2));
  const losCn4 = Number(calcFleetLoS33(previewFleet, hqLevel, 4).toFixed(2));
  const minSpeed = Math.min(...previewFleet.map((s) => s.speed));

  let bossReached = 0;
  let bossAirBattles = 0;
  let offRoutes = 0;
  let retreats = 0;
  let bossS = 0, bossA = 0, bossB = 0, bossFlagKill = 0;
  let sunkSorties = 0, totalSunkShips = 0;
  let totalFuel = 0, totalAmmo = 0, totalRepFuel = 0, totalRepSteel = 0, totalRepMin = 0, totalJetSteel = 0;
  let totalBaux = 0, totalResCost = 0, totalCompositeCost = 0, totalBuckets = 0, totalDamcon = 0;
  let totalSunkRefundFuel = 0, totalSunkRefundAmmo = 0; // Wave 62 (audit62 S6)
  let totalGainFuel = 0, totalGainAmmo = 0, totalGainSteel = 0, totalGainBaux = 0, totalGainVal = 0;
  let sumCompCostSq = 0, sumCompCostS = 0;
  let totalBucketsTaiha = 0, totalBucketsChuuha = 0, totalNaturalChuuha = 0, totalNaturalChuuhaMin = 0, totalUnbucketedMin = 0;
  let totalBucketsShouhai = 0, totalNaturalShips = 0, totalBucketedMin = 0; // Wave 37 (time rule)
  let totalNaturalBuckets = 0; // Wave 96 (natural-repair curve)
  const retreatByNode = {};
  const taihaByShip = new Array(shipDefs.length).fill(0);
  const sunkByShip = new Array(shipDefs.length).fill(0);
  const pathCounts = {};
  const bossAirStates = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
  const empiricalNodesSet = new Set();
  const fallbackNodesSet = new Set();
  const gaugeLeftNodesSet = new Set(); // Wave 33d
  const empiricalLevelByNode = {}; // node -> widest window level used in any trial ('hq' < 'hqWide' < 'allHq')
  const effNByNode = {};          // Wave 20: node -> effective sample size (smooth: sum of kernel weights; window: n)
  const priorShareByNode = {};    // Wave 20: node -> prior share tau / (effN + tau) (smooth model only)
  const tauByNode = {};           // Wave 38: node -> prior strength used when != model tau (measured-rate pools)
  const bandExclByNode = {};      // Wave 38: node -> local records excluded by the HQ band rule
  // Ship special attacks (statistics only): sorties whose once-per-sortie touch fired / fired at the boss, per kind;
  // Kongou-class night touches (up to 3 per sortie) counted per use.
  let touchSorties = 0, touchBossSorties = 0, kongouUsesTotal = 0, kongouBossUses = 0, kongouBossSorties = 0;
  // Wave 51: 潜水艦補給物資 spent (submarine fleet attack battles) / 洋上補給 items consumed, summed over the trials
  let subSuppliesTotal = 0, subFleetSorties = 0, urUsedTotal = 0, urSorties = 0;
  const touchByKind = {};
  // Wave 28: node / kill statistics (read from each sortie's battleLog; no RNG use)
  const nodeAgg = {};   // node -> { n, s, a, boss }
  const formAgg = {};   // Wave 42: node -> { n, pos, c: { form * 8 + why: count } } (effective formations)
  const killRoute = {}; // enemy stype -> sunk count (en-route battles)
  const killBoss = {};  // enemy stype -> sunk count (boss battle)
  let sumNW = 0, sumNW2 = 0, sumNK = 0, sumNK2 = 0, sumNKRoute = 0, sumNKBoss = 0;
  // Wave 31 (C2b): cross sums sum(compositeCost x count) for the delta-method CI of cost per target unit (read-only, no RNG)
  let sumCNW = 0, sumCNK = 0;
  const nwByNode = {};
  const reachAgg = {}; // Wave 52: non-battle reach target -> arrivals (nodeStats rows of those targets)
  // Wave 20: resolve the empirical comp table ONCE per run (live / seed / asOf) so every trial uses the same version
  // (audit19 P3-7: "resolved, but no table" is carried as the NO_COMP_TABLE sentinel so trials never re-resolve) and resolve
  // the comp model (KC_COMP_MODEL env included) once; trials receive the resolved model object (audit19 P2-1).
  const useEmpiricalRun = options.useEmpirical !== false;
  const runCompRaw = useEmpiricalRun ? resolveCompTableForOptions(options) : null;
  const runCompTbl = isNoCompTable(runCompRaw) ? null : runCompRaw;
  const runModel = useEmpiricalRun ? resolveCompModel(compModelOptsFrom(options), runCompTbl) : null;
  if (!useEmpiricalRun && options.compModel != null && !isResolvedCompModel(options.compModel)) resolveCompModel(compModelOptsFrom(options), null); // validate only
  let baseSimOpts = useEmpiricalRun ? { ...options, empiricalCompWeights: runCompTbl || NO_COMP_TABLE, compModel: runModel } : options;
  if (rcRun) baseSimOpts = { ...baseSimOpts, routeChoices: rcRun, _routeChoicesResolved: true };
  if (options.lbas != null) baseSimOpts = { ...baseSimOpts, _lbasPrep: lbasPrepRun };
  if (options.support != null) baseSimOpts = { ...baseSimOpts, _supportPrep: supportPrepRun }; // Wave 104
  // Wave 97 (geminireview2 §84-3): the time rule resolved once per run (resolveTimeRule is pure: the same object every trial
  // would rebuild from these options)
  if (timeRuleRun) baseSimOpts = { ...baseSimOpts, _timeRule: timeRuleRun };

  const trialMetrics = collectTrials
    ? {
        bossReach: new Uint8Array(trials),
        bossS: new Uint8Array(trials),
        bossA: new Uint8Array(trials),
        bossFlagKill: new Uint8Array(trials),
        resourceCost: new Float32Array(trials),
        compositeCost: new Float32Array(trials),
        buckets: new Uint8Array(trials),
        retreat: new Uint8Array(trials), // Wave 27: per-trial retreat flag (record only; paired retreat CI of --compare-sparkle)
      }
    : null;
  // Wave 28: per-trial target counts only when metricTargets are given (counts <= 6 x battles < 255)
  if (trialMetrics && mtC) {
    if (mtC.hasNodes) trialMetrics.nodeWins = new Uint8Array(trials);
    if (mtC.hasKills) trialMetrics.kills = new Uint8Array(trials);
  }
  // Wave 61: per-trial delivered TP (a sortie can exceed 255 TP) on transport maps only
  if (trialMetrics && tpAgg) trialMetrics.tp = new Uint16Array(trials);

  for (let t = 0; t < trials; t++) {
    let simOpts = baseSimOpts;
    if (hasSeed) {
      const { envRng, combatRng } = createTrialRngs(baseSeed, t);
      simOpts = { ...baseSimOpts, envRng, combatRng };
      if (baseSimOpts.battleDetection !== false) simOpts.detectRng = createDetectRng(baseSeed, t); // (Wave 59)
      if (options.nodeStreams) simOpts.nodeCombatRng = options.nodeStreams === 'keyed' ? (nodeId, visit) => createKeyedCombatRng(baseSeed, t, nodeId, visit) : (nodeId, visit) => createNodeCombatRng(baseSeed, t, nodeId, visit); // (Wave 84)
      // Phase L: dedicated LBAS stream (+ raid sub-stream) per trial, only when LBAS is prepared (addendum P3)
      if (lbasPrepRun) {
        simOpts.lbasRng = createLbasRng(baseSeed, t);
        if (lbasPrepRun.raidSpec) simOpts.lbasRaidRng = createLbasRng((baseSeed ^ LBAS_RAID_SEED_SALT) >>> 0, t);
      }
      // Wave 104: support arrival / attack streams per fleet, only when support is prepared
      if (supportPrepRun) {
        simOpts.supportRngs = {
          nodeArrive: createSupportRng((baseSeed ^ SUPPORT_SEED_SALT.nodeArrive) >>> 0, t),
          nodeAttack: createSupportRng((baseSeed ^ SUPPORT_SEED_SALT.nodeAttack) >>> 0, t),
          bossArrive: createSupportRng((baseSeed ^ SUPPORT_SEED_SALT.bossArrive) >>> 0, t),
          bossAttack: createSupportRng((baseSeed ^ SUPPORT_SEED_SALT.bossAttack) >>> 0, t),
        };
      }
    }
    const r = simulateOneSortie(shipDefs, mapDef, enemyMaster, simOpts);
    if (lbasAgg) lbasAgg.add(r.lbas);
    if (supportAgg) {
      supportAgg.add(r.support);
      totalSupportFuel += r.supportCost.fuel;
      totalSupportAmmo += r.supportCost.ammo;
      totalSupportBaux += r.supportCost.bauxite;
    }
    if (r.unsupportedBoss) { unsupportedBossTrials++; unsupportedBossNode = r.unsupportedBoss; }
    totalFuel += r.fuelCost;
    totalAmmo += r.ammoCost;
    if (r.sunkRefund) { totalSunkRefundFuel += r.sunkRefund.fuel; totalSunkRefundAmmo += r.sunkRefund.ammo; }
    totalRepFuel += r.repairFuel;
    totalRepSteel += r.repairSteel;
    totalJetSteel += r.jetSteel || 0;
    totalRepMin += r.repairMinutes;
    totalBaux += r.bauxCost;
    totalResCost += r.resourceCost;
    totalCompositeCost += r.compositeCost;
    totalBuckets += r.bucketsUsed;
    totalDamcon += r.damconUsed;
    if (bucketRuleRun || timeRuleRun) {
      totalBucketsTaiha += r.bucketsTaiha;
      totalBucketsChuuha += r.bucketsChuuha;
      totalNaturalChuuha += r.naturalChuuha;
      totalNaturalChuuhaMin += r.naturalChuuhaMinutes;
      totalUnbucketedMin += r.unbucketedRepairMinutes;
      if (timeRuleRun) { // Wave 37
        totalBucketsShouhai += r.bucketsShouhai;
        totalNaturalShips += r.naturalShips;
        totalBucketedMin += r.bucketedMinutes;
        totalNaturalBuckets += r.naturalBuckets || 0;
      }
    }
    if (r.resourceGain) {
      totalGainFuel += r.resourceGain.fuel;
      totalGainAmmo += r.resourceGain.ammo;
      totalGainSteel += r.resourceGain.steel;
      totalGainBaux += r.resourceGain.bauxite;
      totalGainVal += r.resourceGainValue || 0;
    }
    if (r.empiricalCompNodes) {
      for (const nl of r.empiricalCompNodes) empiricalNodesSet.add(nl);
    }
    if (r.fallbackCompNodes) {
      for (const nl of r.fallbackCompNodes) fallbackNodesSet.add(nl);
    }
    if (r.gaugeLeftCompNodes) for (const nl of r.gaugeLeftCompNodes) gaugeLeftNodesSet.add(nl);
    if (r.empiricalCompLevels) {
      for (const [nl, lv] of Object.entries(r.empiricalCompLevels)) {
        const prev = empiricalLevelByNode[nl];
        if (!prev || EMPIRICAL_WINDOW_LEVELS.indexOf(lv) > EMPIRICAL_WINDOW_LEVELS.indexOf(prev)) empiricalLevelByNode[nl] = lv;
      }
    }
    if (r.empiricalCompEffN) {
      for (const [nl, v] of Object.entries(r.empiricalCompEffN)) if (!(nl in effNByNode)) effNByNode[nl] = v;
    }
    if (r.empiricalCompPriorShare) {
      for (const [nl, v] of Object.entries(r.empiricalCompPriorShare)) if (!(nl in priorShareByNode)) priorShareByNode[nl] = v;
    }
    if (r.empiricalCompTau) {
      for (const [nl, v] of Object.entries(r.empiricalCompTau)) if (!(nl in tauByNode)) tauByNode[nl] = v;
    }
    if (r.empiricalCompBandExcluded) {
      for (const [nl, v] of Object.entries(r.empiricalCompBandExcluded)) if (!(nl in bandExclByNode)) bandExclByNode[nl] = v;
    }
    if (r.touchFired) {
      touchSorties++;
      if (r.touchFired.atBoss) touchBossSorties++;
      const tk = touchByKind[r.touchFired.kind] || (touchByKind[r.touchFired.kind] = { sorties: 0, boss: 0, nodes: {} });
      tk.sorties++;
      if (r.touchFired.atBoss) tk.boss++;
      tk.nodes[r.touchFired.node] = (tk.nodes[r.touchFired.node] || 0) + 1;
    }
    if (r.subSuppliesUsed) { subSuppliesTotal += r.subSuppliesUsed; subFleetSorties++; }
    if (r.underwayReplenishmentUsed) { urUsedTotal += r.underwayReplenishmentUsed; urSorties++; }
    if (r.kongouTouches) {
      kongouUsesTotal += r.kongouTouches;
      kongouBossUses += r.kongouAtBoss || 0;
      if (r.kongouAtBoss) kongouBossSorties++;
    }
    {
      let nW = 0, nK = 0, nKR = 0, bi = 0;
      for (const b of r.battleLog) {
        const rv = RANK_VALUE[b.rank] != null ? RANK_VALUE[b.rank] : 0;
        const ag = nodeAgg[b.node] || (nodeAgg[b.node] = { n: 0, s: 0, a: 0, boss: b.boss });
        ag.n++;
        if (b.detectFail) ag.df = (ag.df || 0) + 1; // (Wave 59)
        if (b.form != null) {
          const fa = formAgg[b.node] || (formAgg[b.node] = { n: 0, pos: 0, c: {} });
          const fk = ((b.formReq || b.form) * 8 + b.form) * 8 + b.formWhy;
          fa.n++; fa.pos += bi; fa.c[fk] = (fa.c[fk] || 0) + 1;
          if (b.formSub != null) fa.sub = b.formSub; // Wave 43: mixed sub + surface node (one pool per run)
        }
        bi++;
        if (rv >= 5) ag.s++;
        if (rv >= 4) ag.a++;
        const kt = b.boss ? killBoss : killRoute;
        for (const st of b.sunk) kt[st] = (kt[st] || 0) + 1;
        if (mtC) {
          if (mtC.hasNodes) {
            const req = mtC.nodes[b.node] != null ? mtC.nodes[b.node] : (mtC.hasReach && mtC.reach[b.node] ? null : mtC.any);
            if (req != null && rv >= req) { nW++; nwByNode[b.node] = (nwByNode[b.node] || 0) + 1; }
          }
          if (mtC.hasKills && (mtC.scope === 'all' || (mtC.scope === 'boss') === !!b.boss)) {
            for (const st of b.sunk) if (mtC.stypes.has(st)) { nK++; if (!b.boss) nKR++; }
          }
        }
      }
      // Wave 52: reach targets count every arrival (visited list; battle or not, whatever the result)
      if (mtC && mtC.hasReach) {
        for (const v of r.visited) {
          if (!mtC.reach[v]) continue;
          nW++;
          nwByNode[v] = (nwByNode[v] || 0) + 1;
          if (!nodeAgg[v]) reachAgg[v] = (reachAgg[v] || 0) + 1;
        }
      }
      if (mtC) {
        sumNW += nW; sumNW2 += nW * nW; sumNK += nK; sumNK2 += nK * nK; sumNKRoute += nKR; sumNKBoss += nK - nKR;
        sumCNW += r.compositeCost * nW; sumCNK += r.compositeCost * nK;
        if (trialMetrics) {
          if (trialMetrics.nodeWins) trialMetrics.nodeWins[t] = nW;
          if (trialMetrics.kills) trialMetrics.kills[t] = nK;
        }
      }
    }
    const pKey = r.visited.join('-');
    pathCounts[pKey] = (pathCounts[pKey] || 0) + 1;
    for (const idx of r.taihaShips) taihaByShip[idx]++;
    if (r.sunkShips && r.sunkShips.length > 0) {
      sunkSorties++;
      totalSunkShips += r.sunkShips.length;
      for (const idx of r.sunkShips) sunkByShip[idx]++;
    }

    let isS = 0, isA = 0, isKill = 0;
    if (r.reachedBoss) {
      bossReached++;
      if (r.bossResult) {
        const rk = r.bossResult.rank;
        if (rk === 'SS' || rk === 'S') { bossS++; isS = 1; }
        if (rk === 'SS' || rk === 'S' || rk === 'A') { bossA++; isA = 1; }
        if (rk === 'SS' || rk === 'S' || rk === 'A' || rk === 'B') bossB++;
        if (r.bossResult.enemyFlagSunk) { bossFlagKill++; isKill = 1; }
        if (r.bossResult.airState != null) { bossAirBattles++; bossAirStates[r.bossResult.airState]++; }
      }
    } else if (r.retreatedAt) {
      retreats++;
      retreatByNode[r.retreatedAt] = (retreatByNode[r.retreatedAt] || 0) + 1;
    } else if (r.offRoute) {
      offRoutes++;
    }
    sumCompCostSq += r.compositeCost * r.compositeCost;
    if (isS) sumCompCostS += r.compositeCost;
    if (tpAgg) { // Wave 61 (transport gauge only)
      const d = r.tpDelivered || 0;
      tpAgg.hist.set(d, (tpAgg.hist.get(d) || 0) + 1);
      tpAgg.costBy.set(d, (tpAgg.costBy.get(d) || 0) + r.compositeCost);
      tpAgg.sum += d;
      tpAgg.sum2 += d * d;
      if (r.tpLoad != null) { tpAgg.landed++; tpAgg.loadHist.set(r.tpLoad, (tpAgg.loadHist.get(r.tpLoad) || 0) + 1); }
      if (d > 0) { if (isS) tpAgg.sRuns++; else tpAgg.aRuns++; }
      if (trialMetrics) trialMetrics.tp[t] = Math.min(65535, d);
    }

    if (trialMetrics) {
      trialMetrics.bossReach[t] = r.reachedBoss ? 1 : 0;
      trialMetrics.bossS[t] = isS;
      trialMetrics.bossA[t] = isA;
      trialMetrics.bossFlagKill[t] = isKill;
      trialMetrics.resourceCost[t] = r.resourceCost;
      trialMetrics.compositeCost[t] = r.compositeCost;
      trialMetrics.buckets[t] = r.bucketsUsed;
      trialMetrics.retreat[t] = !r.reachedBoss && r.retreatedAt ? 1 : 0;
    }
  }

  const pct = (x) => Number(((x / trials) * 100).toFixed(1));
  // Wave 37: time rule -> bucket price / effective natural-repair price per minute from resolveTimeRule ('' = unset; r null
  // when T = 0 and not set explicitly); legacy: the pre-Wave-37 expressions
  const bucketWeight = timeRuleRun ? timeRuleRun.bucketCost : (options.bucketCost != null ? Number(options.bucketCost) : DEFAULT_BUCKET_COST);
  const repairMinWeight = timeRuleRun ? timeRuleRun.perMinuteOut
    : (options.repairMinuteCost != null ? Number(options.repairMinuteCost) : DEFAULT_REPAIR_MINUTE_COST);
  const topPaths = Object.entries(pathCounts)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 6)
    .map(([p, c]) => ({ path: p, rate: pct(c) }));

  // Delta-method 95% CI for ratio costPerBossS = E[compositeCost] / E[S]
  // Require bossS >= 15 so Delta-method coverage stays accurate (Audit #5 P3)
  let costPerBossSCI95 = null;
  if (bossS >= 15) {
    const muC = totalCompositeCost / trials;
    const muS = bossS / trials;
    const ratio = muC / muS;
    const varC = Math.max(0, sumCompCostSq / trials - muC * muC);
    const varS = muS * (1 - muS);
    const covCS = (sumCompCostS / trials) - muC * muS;
    const varRatio = Math.max(0, (varC - 2 * ratio * covCS + ratio * ratio * varS) / (muS * muS * trials));
    const hw = 1.96 * Math.sqrt(varRatio);
    costPerBossSCI95 = [Math.max(0, Math.round(ratio - hw)), Math.round(ratio + hw)];
  }
  const empiricalCompNodes = [...empiricalNodesSet].sort();
  const fallbackCompNodes = [...fallbackNodesSet].filter((n) => !empiricalNodesSet.has(n)).sort();
  const useEmpirical = useEmpiricalRun;
  const compWeightMode = (useEmpirical && empiricalCompNodes.length > 0) ? 'empirical' : 'wiki-equal';
  // --no-empirical never resolves (or scans for) a comp table; only an explicitly passed table is described
  const activeCompTbl = useEmpirical ? runCompTbl : (options.empiricalCompWeights !== undefined && options.empiricalCompWeights !== null && !isNoCompTable(options.empiricalCompWeights) ? options.empiricalCompWeights : null);
  const empiricalHqMax = (activeCompTbl && Array.isArray(activeCompTbl.hqRange) && activeCompTbl.hqRange.length >= 2)
    ? Number(activeCompTbl.hqRange[1])
    : null;
  const hqExceedsEmpiricalMax = !!(useEmpirical && empiricalHqMax != null && hqLevel > empiricalHqMax);
  const isSmooth = !!(runModel && runModel.model === 'smooth');
  // Wave 19: nodes whose empirical weights came from a widened HQ window (not the default hqWindow) — window model only
  const empiricalCompWindowLevels = {};
  for (const n of empiricalCompNodes) empiricalCompWindowLevels[n] = empiricalLevelByNode[n] || (isSmooth ? 'smooth' : 'hq');
  // Wave 20: per-node effective sample size / prior share (all multi-comp battle nodes visited in any trial)
  const empiricalCompEffN = {};
  const empiricalCompPriorShare = {};
  for (const n of Object.keys(effNByNode).sort()) {
    empiricalCompEffN[n] = Number(effNByNode[n].toFixed(2));
    if (n in priorShareByNode) empiricalCompPriorShare[n] = Number(priorShareByNode[n].toFixed(3));
  }
  // Wave 38: per-node prior strength of measured-rate pools / records excluded by the HQ band rule (keys absent when unused)
  const tauNodes = Object.keys(tauByNode).sort();
  const bandExclNodes = Object.keys(bandExclByNode).sort();
  const empiricalCompTau = {};
  for (const n of tauNodes) empiricalCompTau[n] = Number(tauByNode[n].toFixed(1));
  const empiricalCompBandExcluded = {};
  for (const n of bandExclNodes) empiricalCompBandExcluded[n] = bandExclByNode[n];
  // Wave 33b: the prior the smooth model shrinks towards = the comps' draw weights; on maps whose comps carry measured rates
  // (KCNav / wiki: weight / weightByPhase / weightByHq) the text says so instead of 「Wiki 等权」 (maps with equal weights -- every
  // pre-Phase-D map -- keep the old wording and result keys)
  const compRatePrior = mapHasCompRates(mapDef);
  const priorLabel = compRatePrior ? 'Wiki/KCNav 出现率' : 'Wiki 等权';
  let empiricalCompNotice = null;
  if (useEmpirical && isSmooth) {
    const parts = [];
    if (fallbackCompNodes.length > 0) {
      const lst = fallbackCompNodes.map((n) => `${n}(Σk=${empiricalCompEffN[n] != null ? empiricalCompEffN[n] : 0})`).join(',');
      parts.push(`节点 [${lst}] 有效样本少（先验占比≥50%），主要依据 ${priorLabel}${empiricalCompNodes.length === 0 && !compRatePrior ? '（胜率可能偏悲观）' : ''}。`);
    }
    if (hqExceedsEmpiricalMax) {
      parts.push(`司令部 Lv${hqLevel} 高于经验数据 HQ 上限 (Lv${empiricalHqMax})，经验权重随 HQ 距离按核函数衰减、逐步趋向 ${priorLabel}。`);
    }
    // Wave 38 notes (only when the band rule excluded records / a measured-rate prior used its own strength)
    if (bandExclNodes.length) {
      parts.push(`节点 [${bandExclNodes.map((n) => `${n}:${bandExclByNode[n]}场`).join(',')}] 的编成随司令部等级分段变化，其他 HQ 分段的本地记录不参与平滑（仅用 Lv${hqLevel} 所在分段的记录）。`);
    }
    if (tauNodes.length) {
      parts.push(`节点 [${tauNodes.map((n) => `${n}(τ=${empiricalCompTau[n]})`).join(',')}] 的先验为实测出现率，先验强度按实测样本量取 τ（约 τ 场同分段本地记录才与先验各占一半）。`);
    }
    empiricalCompNotice = parts.length ? parts.join(' ') : null;
  } else if (useEmpirical) {
    const widenedNodes = empiricalCompNodes.filter((n) => empiricalCompWindowLevels[n] !== 'hq');
    const widenedNote = widenedNodes.length
      ? `节点 [${widenedNodes.map((n) => `${n}:${empiricalCompWindowLevels[n] === 'hqWide' ? 'HQ±窗口加倍' : '不分HQ'}`).join(',')}] 因默认 HQ 窗口样本不足(<10)，已放宽窗口后使用经验权重。`
      : null;
    // Wave 20: live mode refreshes the logs automatically -> no "rerun build_comp_weights.js" advice any more.
    // audit19 P3-6: ...unless the run is pinned (forced seed / explicit cut-off / custom table): say how to include new logs.
    const fpRun = runCompTbl && runCompTbl.fingerprint;
    const moreDataHint = !runCompTbl ? '继续出击积累记录后会自动纳入'
      : !fpRun ? '更新该自定义编成表后可纳入更多记录'
      : (fpRun.source === 'seed' && fpRun.reason === 'forced') ? '当前强制使用内置种子表，改用 --comp-source auto/live（或去掉 KC_COMP_SOURCE=seed）后会纳入本地新记录'
        : (fpRun.asOf != null && fpRun.asOf !== fpRun.seedAsOf) ? '当前按截止时间复现，去掉截止时间后会纳入其后的出击记录'
          : '继续出击积累记录后会自动纳入';
    if (hqExceedsEmpiricalMax && fallbackCompNodes.length > 0) {
      empiricalCompNotice = `司令部 Lv${hqLevel} 超出经验编成数据上限 (Lv${empiricalHqMax})，节点 [${fallbackCompNodes.join(',')}] 已回退 ${priorLabel}${compRatePrior ? '' : '（胜率可能偏悲观）'}；${moreDataHint}。`;
    } else if (hqExceedsEmpiricalMax) {
      empiricalCompNotice = `司令部 Lv${hqLevel} 已超出经验编成数据上限 (Lv${empiricalHqMax})，等级继续提升后部分节点将回退 ${priorLabel}；${moreDataHint}。`;
    } else if (fallbackCompNodes.length > 0 && empiricalCompNodes.length > 0) {
      // hqExceedsEmpiricalMax is false here, so every window level (default -> doubled -> 不分HQ) was tried before falling back (audit18 P3-2)
      empiricalCompNotice = `节点 [${fallbackCompNodes.join(',')}] 在各级经验窗口（默认 HQ 窗口 / 窗口加倍 / 不分HQ）样本均不足(<10)，已回退 ${priorLabel}。`;
    } else if (fallbackCompNodes.length > 0 && empiricalCompNodes.length === 0) {
      empiricalCompNotice = `节点 [${fallbackCompNodes.join(',')}] 在各级经验窗口（默认 HQ 窗口 / 窗口加倍 / 不分HQ）样本均不足(<10)，已全部回退 ${priorLabel}${compRatePrior ? '' : '（胜率可能偏悲观）'}，${moreDataHint}。`;
    }
    if (widenedNote) empiricalCompNotice = empiricalCompNotice ? `${empiricalCompNotice} ${widenedNote}` : widenedNote;
  }
  // Wave 33d (review P2): nodes drawn from the per-level KCNav pool without the empirical blend (only with gaugeLeft)
  const gaugeLeftCompNodes = [...gaugeLeftNodesSet].sort();
  if (useEmpirical && gaugeLeftCompNodes.length) {
    const glNote = `节点 [${gaugeLeftCompNodes.join(',')}] 按剩余击沉数使用 KCNav 分级出现率（本地记录不分击沉数，未混合）。`;
    empiricalCompNotice = empiricalCompNotice ? `${empiricalCompNotice} ${glNote}` : glNote;
  }
  // Wave 20: data fingerprint of the table actually used { source: live|seed|custom, nBattles, asOf, scannedMaxTs, hash, model }
  let compData = null;
  let compDataNotice = null;
  if (useEmpirical) {
    const fp = runCompTbl && runCompTbl.fingerprint;
    compData = fp
      ? { source: fp.source, nBattles: fp.nBattles, asOf: fp.asOf, asOfIso: fp.asOfIso || null, seedAsOf: fp.seedAsOf != null ? fp.seedAsOf : null, scannedMaxTs: fp.scannedMaxTs, hash: fp.hash, model: describeCompModel(runModel) }
      : { source: runCompTbl ? 'custom' : 'none', nBattles: runCompTbl && runCompTbl.nBattles != null ? runCompTbl.nBattles : 0, asOf: null, asOfIso: null, seedAsOf: null, scannedMaxTs: runCompTbl && runCompTbl.scannedMaxTs != null ? runCompTbl.scannedMaxTs : null, hash: null, model: describeCompModel(runModel) };
    compDataNotice = fp ? EC.describeCompData(runCompTbl, { checkLive: false }).notice : null;
  }
  const bossNodeDef = Object.values(mapDef.nodes || {}).find((n) => n && n.type === 'boss');
  const bossPureSub = !!(bossNodeDef && Array.isArray(bossNodeDef.comps) && bossNodeDef.comps.length > 0
    && bossNodeDef.comps.every((c) => c.ships && c.ships.length > 0 && c.ships.every((id) => {
      const en = enemyMaster[id];
      return en && (en.stype === STYPE.SS || en.stype === STYPE.SSV);
    })));

  const out = {
    mapId: mapDef.id,
    trials,
    seed: hasSeed ? baseSeed : null,
    compWeightMode,
    empiricalCompNodes,
    fallbackCompNodes,
    empiricalCompWindowLevels,
    empiricalCompEffN,
    empiricalCompPriorShare,
    ...(tauNodes.length ? { empiricalCompTau } : {}),                   // Wave 38 (only when used)
    ...(bandExclNodes.length ? { empiricalCompBandExcluded } : {}),     // Wave 38 (only when used)
    compModel: runModel ? runModel.model : null,
    compModelDesc: describeCompModel(runModel),
    empiricalHqMax,
    hqExceedsEmpiricalMax,
    empiricalCompNotice,
    ...(compRatePrior ? { compPrior: 'rates' } : {}), // Wave 33b (absent on equal-weight maps)
    compData,
    compDataNotice,
    bossPureSub,
    formationNotice: describeFormationLegality(shipDefs.length, options.formation || 1, options.nodeFormations || {}),
    // Phase D (E1): the branch choices actually used (only on maps that declare choices)
    ...(rcRun ? { routeChoices: rcRun } : {}),
    // Wave 33d: kills left on the gauge (only when the run set it)
    ...(glRun ? { gaugeLeft: glRun.gaugeLeft, gaugeLeftCompNodes } : {}),
    // null when no ship special attack fired in any trial (keeps ordinary results unchanged)
    specialAttacks: (touchSorties || kongouUsesTotal || subSuppliesTotal) ? {
      touchRate: pct(touchSorties),
      touchAtBossRate: pct(touchBossSorties),
      touchBeforeBossRate: pct(touchSorties - touchBossSorties),
      byKind: Object.fromEntries(Object.entries(touchByKind).map(([k, v]) => [k, {
        rate: pct(v.sorties),
        atBossRate: pct(v.boss),
        byNode: Object.fromEntries(Object.entries(v.nodes).sort((a, b) => b[1] - a[1]).map(([n, c]) => [n, pct(c)])),
      }])),
      kongouPerSortie: Number((kongouUsesTotal / trials).toFixed(3)),
      kongouAtBossPerSortie: Number((kongouBossUses / trials).toFixed(3)),
      kongouAtBossRate: pct(kongouBossSorties),
      // Wave 51 (only when options.subFleetSupplies > 0 and the attack fired): sorties with a submarine fleet attack and the
      // 潜水艦補給物資 spent per sortie (one per battle in which it fired)
      ...(subSuppliesTotal ? { subFleetRate: pct(subFleetSorties), subSuppliesPerSortie: Number((subSuppliesTotal / trials).toFixed(3)) } : {}),
    } : null,
    // Wave 51: 洋上補給 used before the boss (only when some trial used it): share of sorties and items consumed per sortie
    ...(urUsedTotal ? { underwayReplenishment: { rate: pct(urSorties), itemsPerSortie: Number((urUsedTotal / trials).toFixed(3)) } } : {}),
    fleetSummary: {
      airPower,
      speed: speedLabel(minSpeed),
      minSpeed,
      los: { cn1: losCn1, cn2: losCn2, cn3: losCn3, cn4: losCn4 },
      ships: shipDefs.map((s, i) => ({
        slot: i + 1,
        name: s.name,
        lv: s.lv,
        taihaRate: pct(taihaByShip[i]),
        sunkRate: pct(sunkByShip[i]),
      })),
    },
    rates: {
      bossReach: pct(bossReached),
      bossS: pct(bossS),
      bossA: pct(bossA),
      bossB: pct(bossB),
      bossFlagKill: pct(bossFlagKill),
      retreat: pct(retreats),
      offRoute: pct(offRoutes),
      anySunk: pct(sunkSorties),
      avgSunkShips: Number((totalSunkShips / trials).toFixed(3)),
      bossSGivenReach: bossReached ? Number(((bossS / bossReached) * 100).toFixed(1)) : 0,
    },
    ci95: {
      bossReach: binomialCI95Pct(bossReached, trials),
      bossS: binomialCI95Pct(bossS, trials),
      bossA: binomialCI95Pct(bossA, trials),
      bossFlagKill: binomialCI95Pct(bossFlagKill, trials),
    },
    ci95Bounds: {
      bossReach: binomialCI95BoundsPct(bossReached, trials),
      bossS: binomialCI95BoundsPct(bossS, trials),
      bossA: binomialCI95BoundsPct(bossA, trials),
      bossFlagKill: binomialCI95BoundsPct(bossFlagKill, trials),
    },
    avgCost: {
      fuel: Math.round((totalFuel + totalRepFuel) / trials),
      sortieFuel: Math.round(totalFuel / trials),
      repairFuel: Math.round(totalRepFuel / trials),
      ammo: Math.round(totalAmmo / trials),
      // Wave 62 (audit62 S6): average fuel / ammo returned by sunk ships (already netted into fuel / sortieFuel / ammo and the
      // resource totals; key only when a ship sank in some trial)
      ...(totalSunkRefundFuel || totalSunkRefundAmmo ? {
        sunkRefund: { fuel: Number((totalSunkRefundFuel / trials).toFixed(2)), ammo: Number((totalSunkRefundAmmo / trials).toFixed(2)) },
      } : {}),
      steel: Math.round((totalRepSteel + totalJetSteel) / trials), // repair steel + carrier jet assault steel (Wave 51)
      ...(totalJetSteel > 0 ? { jetSteel: Math.round(totalJetSteel / trials) } : {}),
      bauxite: Math.round(totalBaux / trials),
      repairMinutes: Math.round(totalRepMin / trials),
      resourceCost: Math.round(totalResCost / trials),
      resourceGain: {
        fuel: Math.round(totalGainFuel / trials),
        ammo: Math.round(totalGainAmmo / trials),
        steel: Math.round(totalGainSteel / trials),
        bauxite: Math.round(totalGainBaux / trials),
        totalValue: Math.round(totalGainVal / trials),
      },
      netResourceCost: Math.round((totalResCost - totalGainVal) / trials),
      compositeCost: Math.round(totalCompositeCost / trials),
      netCompositeCost: Math.round((totalCompositeCost - totalGainVal) / trials),
      buckets: Number((totalBuckets / trials).toFixed(2)),
      damcons: Number((totalDamcon / trials).toFixed(3)),
      bucketsPerBossS: bossS ? Number((totalBuckets / bossS).toFixed(2)) : null,
      resourceCostPerBossS: bossS ? Math.round(totalResCost / bossS) : null,
      costPerBossS: bossS ? Math.round(totalCompositeCost / bossS) : null,
      costPerBossSCI95,
      sortiesPerBossS: bossS ? Number((trials / bossS).toFixed(2)) : null,
      costWeights: {
        bucketCost: bucketWeight,
        repairMinuteCost: repairMinWeight,
        // Wave 27: only present when non-default (default JSON keeps exactly the two keys above)
        ...(options.resourceWeights ? { resourceWeights: { ...options.resourceWeights } } : {}),
        ...(bucketRuleRun ? { bucketMinMinutes: bucketRuleRun.thresholdMinutes, bucketCvChuuha: bucketRuleRun.cvChuuha } : {}),
        // Wave 37: time rule (default) -> rule, threshold and whether repairMinuteCost is the automatic bucketCost / T
        ...(timeRuleRun ? { bucketRule: 'time', bucketMinutes: timeRuleRun.thresholdMinutes, repairMinuteCostAuto: timeRuleRun.perMinuteAuto } : {}),
        ...(timeRuleRun && timeRuleRun.curve ? { bucketCurve: timeRuleRun.curvePoints.slice() } : {}), // Wave 96b (repairMinuteCost null)
      },
      ...(timeRuleRun ? {
        // Wave 37 time rule: buckets = ships whose docking time > T (by damage state); natural = t <= T, priced per minute
        // Wave 96: under the natural-repair curve buckets = t >= T, natural repair priced in bucket fractions (naturalBuckets,
        // naturalCost = naturalBuckets x bucket price; bucketsEquiv = buckets + naturalBuckets; Wave 96b: curvePoints)
        bucketBreakdown: {
          rule: 'time',
          thresholdMinutes: timeRuleRun.thresholdMinutes,
          perMinute: timeRuleRun.perMinuteOut,
          perMinuteAuto: timeRuleRun.perMinuteAuto,
          ...(timeRuleRun.curve ? {
            curvePoints: timeRuleRun.curvePoints.slice(),
            naturalBuckets: Number((totalNaturalBuckets / trials).toFixed(3)),
            bucketsEquiv: Number(((totalBuckets + totalNaturalBuckets) / trials).toFixed(2)),
          } : {}),
          buckets: Number((totalBuckets / trials).toFixed(2)),
          taiha: Number((totalBucketsTaiha / trials).toFixed(2)),
          chuuha: Number((totalBucketsChuuha / trials).toFixed(2)),
          shouhai: Number((totalBucketsShouhai / trials).toFixed(2)),
          naturalShips: Number((totalNaturalShips / trials).toFixed(2)),
          naturalMinutes: Math.round(totalUnbucketedMin / trials),
          naturalCost: timeRuleRun.curve ? Math.round((totalNaturalBuckets / trials) * timeRuleRun.bucketCost) : Math.round((totalUnbucketedMin / trials) * timeRuleRun.perMinute),
          bucketedMinutes: Math.round(totalBucketedMin / trials),
          naturalChuuha: Number((totalNaturalChuuha / trials).toFixed(2)),
          naturalChuuhaMinutes: Math.round(totalNaturalChuuhaMin / trials),
          unbucketedRepairMinutes: Math.round(totalUnbucketedMin / trials),
        },
      } : {}),
      ...(bucketRuleRun ? {
        bucketBreakdown: {
          taiha: Number((totalBucketsTaiha / trials).toFixed(2)),
          chuuha: Number((totalBucketsChuuha / trials).toFixed(2)),
          naturalChuuha: Number((totalNaturalChuuha / trials).toFixed(2)),
          naturalChuuhaMinutes: Math.round(totalNaturalChuuhaMin / trials),
          unbucketedRepairMinutes: Math.round(totalUnbucketedMin / trials),
          thresholdMinutes: bucketRuleRun.thresholdMinutes,
          cvChuuha: bucketRuleRun.cvChuuha,
        },
      } : {}),
    },
    retreatByNode: Object.entries(retreatByNode)
      .sort((a, b) => b[1] - a[1])
      .map(([node, c]) => ({ node, rate: pct(c) })),
    bossAirStates: bossAirBattles
      ? {
          ASPlus: Number(((bossAirStates[1] / bossAirBattles) * 100).toFixed(1)),
          AS: Number(((bossAirStates[2] / bossAirBattles) * 100).toFixed(1)),
          AP: Number(((bossAirStates[3] / bossAirBattles) * 100).toFixed(1)),
          AD: Number(((bossAirStates[4] / bossAirBattles) * 100).toFixed(1)),
          AI: Number(((bossAirStates[5] / bossAirBattles) * 100).toFixed(1)),
        }
      : null,
    topPaths,
    // Wave 28 (new keys only): per battle node reach / S / A+ (% of sorties) and mean sunk enemies per sortie
    nodeStats: buildNodeStats(nodeAgg, trials, reachAgg),
    // Wave 42 (new key): formation actually fought per visited battle node (+ reason / share) and the display text
    effectiveFormations: buildEffectiveFormations(formAgg, trials, options.formation || 1),
    kills: buildKillStats(killRoute, killBoss, trials),
    targetMetrics: mtC ? buildTargetMetrics(mtC, options.metricTargets, trials, sumNW, sumNW2, sumNK, sumNK2, sumNKRoute, sumNKBoss, nwByNode,
      { totalC: totalCompositeCost, sumC2: sumCompCostSq, sumCNW, sumCNK }) : null,
  };
  // Phase L (design §2.9): result key `lbas` only when LBAS is on
  if (lbasAgg) out.lbas = lbasAgg.finalize(trials);
  // Wave 104: result key `support` and avgCost.supportCost only when support is on (the support cost is already part of
  // resourceCost / compositeCost and every cost ratio; avgCost.fuel / ammo / bauxite stay the main fleet's own, like LBAS)
  if (supportAgg) {
    out.support = supportAgg.finalize(trials);
    const rwRun = options.resourceWeights; // (normalised above; absent = default weights 1 / 1 / 1 / 3)
    const scTotal = rwRun ? rwRun.fuel * totalSupportFuel + rwRun.ammo * totalSupportAmmo + rwRun.bauxite * totalSupportBaux
      : totalSupportFuel + totalSupportAmmo + 3 * totalSupportBaux;
    const scRes = Number((scTotal / trials).toFixed(1));
    out.avgCost.supportCost = {
      fuel: Number((totalSupportFuel / trials).toFixed(1)),
      ammo: Number((totalSupportAmmo / trials).toFixed(1)),
      bauxite: Number((totalSupportBaux / trials).toFixed(1)),
      // the weighted resource value (default fuel + ammo + 3 x bauxite) and its share of the average composite cost
      resourceValue: scRes,
      shareOfComposite: totalCompositeCost > 0 ? Number((scTotal / totalCompositeCost).toFixed(3)) : null,
    };
  }
  // Addendum A5 / design §3.6: boss node not simulated (enemy combined fleet without engine support) -> boss rank rates null
  if (unsupportedBossTrials) {
    for (const k of ['bossS', 'bossA', 'bossB', 'bossFlagKill', 'bossSGivenReach']) out.rates[k] = null;
    for (const k of ['bossS', 'bossA', 'bossFlagKill']) { out.ci95[k] = null; out.ci95Bounds[k] = null; }
    out.unsupportedBoss = { node: unsupportedBossNode, reachRate: pct(unsupportedBossTrials) };
    out.unsupportedWarning = `${mapDef.id} Boss ${unsupportedBossNode} 为敌联合舰队，引擎尚未支持，S/A 胜率不可用（仅统计路线、到达率与基地航空队）`;
  }
  // Wave 61: transport gauge statistics (result key `transport`, rates / ci95 / ci95Bounds .tpScore and trialMetrics.tpScore only
  // on maps that declare gauge.tp; the clear statistics only in the phases where the gauge still stands: pre / final)
  if (tpAgg) {
    const phaseRun = options.gaugePhase || 'pre';
    const tb = buildTransportStats(tpAgg, {
      trials, phase: phaseRun, gauge: tpSpec, bossNode: Object.keys(mapDef.nodes || {}).find((k) => mapDef.nodes[k] && mapDef.nodes[k].type === 'boss') || null,
      meanCost: totalCompositeCost / trials, sumCost2: sumCompCostSq,
      perSortie: {
        fuel: (totalFuel + totalRepFuel) / trials, ammo: totalAmmo / trials, steel: (totalRepSteel + totalJetSteel) / trials,
        bauxite: totalBaux / trials, resourceCost: totalResCost / trials, buckets: totalBuckets / trials,
      },
    });
    out.transport = tb.transport;
    if (tb.score) {
      out.rates.tpScore = tb.score.value;
      out.ci95.tpScore = tb.score.ci95;
      out.ci95Bounds.tpScore = tb.score.bounds;
      if (trialMetrics) trialMetrics.tpScore = TR.tpPseudoValues(trialMetrics.tp, tb.yOf);
    }
  }
  if (trialMetrics) out.trialMetrics = trialMetrics;
  return out;
}

// Wave 61: transport block of runMonteCarlo. Sorties are i.i.d. (each starts at full HP / supply), so with X = TP delivered by one
// sortie (empirical distribution of the run) and H = TP left (tpLeft, else gauge.tp):
//   expectedSorties E[N] = transport.expectedSorties DP (transport.js; the last sortie only needs the remainder), clearWithin[k] =
//   P(N <= k), costToClear = E[N] x E[compositeCost] (Wald's identity: N is a stopping time of the i.i.d. sortie sequence), the
//   same for buckets / resources. CIs: delta method (influence function of E[N]; cost ratio mean(C) / mean(y) with the per-trial
//   pseudo-values y of 1 / E[N], whose mean is exactly 1 / E[N]). rates.tpScore = 100 / E[N] (gauge clears per 100 sorties).
const TP_CLEAR_KMAX = 10;
function buildTransportStats(agg, ctx) {
  const { trials, phase, gauge } = ctx;
  const pctT = (x) => Number(((x / trials) * 100).toFixed(1));
  const loads = [...agg.loadHist.entries()].sort((a, b) => b[1] - a[1] || b[0] - a[0]);
  let loadSum = 0, loadMin = Infinity, loadMax = -Infinity;
  for (const [x, c] of agg.loadHist) { loadSum += x * c; if (x < loadMin) loadMin = x; if (x > loadMax) loadMax = x; }
  const mode = loads.length ? loads[0][0] : null;
  const avg = agg.sum / trials;
  const varX = Math.max(0, agg.sum2 / trials - avg * avg);
  const transport = {
    gauge: gauge.tp,
    tpLeft: agg.H,
    tpNode: gauge.tpNode || ctx.bossNode,
    phase,
    landRate: pctT(agg.landed),
    load: agg.landed ? { mean: Number((loadSum / agg.landed).toFixed(1)), min: loadMin, max: loadMax, s: mode, a: TR.aRankTp(mode) } : null,
    deliverRates: { S: pctT(agg.sRuns), A: pctT(agg.aRuns), none: pctT(trials - agg.sRuns - agg.aRuns) },
    avgTp: Number(avg.toFixed(2)),
    avgTpCI95: Number((1.96 * Math.sqrt(varX / trials)).toFixed(2)),
    dist: [...agg.hist.entries()].sort((a, b) => b[0] - a[0]).map(([tp, c]) => ({ tp, rate: pctT(c) })),
  };
  if (phase === 'post' || phase === 'all') {
    transport.notice = phase === 'post'
      ? '阶段 post = 运输血条已破坏（Boss 为破坏后编成），不计算清空统计'
      : '阶段 all = 混合各阶段编成，不计算清空统计';
    return { transport, score: null, yOf: null };
  }
  const H = agg.H;
  const sm = TR.tpClearSummary(agg.hist, trials, H, TP_CLEAR_KMAX);
  const r2 = (x) => Number(x.toFixed(2));
  const clearWithin = {};
  sm.clearWithin.forEach((p, i) => { clearWithin[i + 1] = Number((p * 100).toFixed(1)); });
  const bps = TR.tpBreakpoints(H).filter((b) => b.tp <= H);
  const rung = mode != null ? bps.filter((b) => b.tp <= mode).pop() || null : null;
  const next = mode != null ? bps.filter((b) => b.tp > mode).slice(0, 3) : bps.slice(0, 3);
  Object.assign(transport, {
    expectedSorties: sm.expectedSorties != null ? Number(sm.expectedSorties.toFixed(3)) : null,
    expectedSortiesCI95: sm.expectedSorties != null ? [r2(Math.max(1, sm.expectedSorties - 1.96 * sm.seSorties)), r2(sm.expectedSorties + 1.96 * sm.seSorties)] : null,
    clearWithin,
    rung,
    nextBreakpoints: next,
  });
  if (sm.expectedSorties == null) {
    transport.notice = '没有任何一次出击运输成功（未到达揚陆点或 Boss 未取得 A 胜以上），无法清空运输血条';
    return { transport, score: { value: 0, ci95: 0, bounds: [0, 0] }, yOf: null };
  }
  const N = sm.expectedSorties;
  const ps = ctx.perSortie;
  // cost to clear R = mean(C) / mean(y) = E[C] x E[N]; psi_i = (C_i - R y_i) / mean(y) -> var = (E[C^2] - 2R E[Cy] + R^2 E[y^2]) / ybar^2
  const R = ctx.meanCost * N;
  const ybar = 1 / N;
  let eCy = 0, eY2 = 0;
  for (const [x, c] of agg.hist) {
    const y = sm.yOf.get(x);
    eCy += (agg.costBy.get(x) || 0) * y;
    eY2 += c * y * y;
  }
  eCy /= trials;
  eY2 /= trials;
  const varPsi = Math.max(0, (ctx.sumCost2 / trials - 2 * R * eCy + R * R * eY2) / (ybar * ybar));
  const hwCost = 1.96 * Math.sqrt(varPsi / trials);
  Object.assign(transport, {
    costToClear: Math.round(R),
    costToClearCI95: [Math.max(0, Math.round(R - hwCost)), Math.round(R + hwCost)],
    resourceToClear: { fuel: Math.round(ps.fuel * N), ammo: Math.round(ps.ammo * N), steel: Math.round(ps.steel * N), bauxite: Math.round(ps.bauxite * N), resourceCost: Math.round(ps.resourceCost * N) },
    bucketsToClear: r2(ps.buckets * N),
  });
  const g = sm.tpScore;
  const hw = 1.96 * sm.seScore;
  return { transport, score: { value: r2(g), ci95: r2(hw), bounds: [r2(Math.max(0, g - hw)), r2(Math.min(100, g + hw))] }, yOf: sm.yOf };
}

// --- Wave 28 (Phase C) aggregation helpers ---
const r2 = (x) => Number(x.toFixed(2));
const r3 = (x) => Number(x.toFixed(3));
// Wave 52: reachAgg = arrivals at non-battle reach targets -> rows { reach, nonBattle: true, boss: false } (no rank fields);
// battle rows unchanged, empty reachAgg = the pre-Wave-52 output
function buildNodeStats(nodeAgg, trials, reachAgg = null) {
  const out = {};
  const keys = reachAgg ? [...new Set([...Object.keys(nodeAgg), ...Object.keys(reachAgg)])].sort() : Object.keys(nodeAgg).sort();
  for (const node of keys) {
    const ag = nodeAgg[node];
    if (!ag) {
      out[node] = { reach: r2((reachAgg[node] / trials) * 100), nonBattle: true, boss: false };
      continue;
    }
    out[node] = {
      reach: r2((ag.n / trials) * 100),
      s: r2((ag.s / trials) * 100),
      a: r2((ag.a / trials) * 100),
      sGivenReach: ag.n ? Number(((ag.s / ag.n) * 100).toFixed(1)) : 0,
      boss: !!ag.boss,
      ...(ag.df ? { detectFail: Number(((ag.df / ag.n) * 100).toFixed(1)) } : {}), // (Wave 59: % of the node's battles)
    };
  }
  return out;
}
function killGroupView(counts, trials) {
  const byStype = {};
  let total = 0;
  for (const k of Object.keys(counts).sort((a, b) => Number(a) - Number(b))) {
    byStype[k] = r3(counts[k] / trials);
    total += counts[k];
  }
  const grp = (ids) => r3(ids.reduce((a, id) => a + (counts[id] || 0), 0) / trials);
  return { byStype, AP: grp(KILL_GROUPS.AP), SS: grp(KILL_GROUPS.SS), CV: grp(KILL_GROUPS.CV), total: r3(total / trials) };
}
function buildKillStats(killRoute, killBoss, trials) {
  const all = { ...killRoute };
  for (const [k, v] of Object.entries(killBoss)) all[k] = (all[k] || 0) + v;
  return { route: killGroupView(killRoute, trials), boss: killGroupView(killBoss, trials), all: killGroupView(all, trials) };
}
function meanCi(sum, sum2, n) {
  const mean = sum / n;
  const v = n > 1 ? Math.max(0, (sum2 - (sum * sum) / n) / (n - 1)) : 0;
  return { mean: Number(mean.toFixed(4)), ci95: Number((1.96 * Math.sqrt(v / n)).toFixed(4)) };
}
// Wave 31 (C2b): cost per target unit = E[compositeCost] / E[count] (= total cost / total count) with a delta-method 95% CI
// (same formula as costPerBossSCI95 with the count variance in place of p(1-p); needs >= 15 target units, like bossS >= 15).
// New keys costPer / costPerCI95 only (rounded to 0.1: a kill can cost well under 100).
const COST_PER_MIN_UNITS = 15;
function costPerUnit(costAgg, sumN, sumN2, sumCN, n) {
  if (!costAgg || !(sumN > 0)) return { costPer: null, costPerCI95: null };
  const ratio = costAgg.totalC / sumN;
  let ci = null;
  if (sumN >= COST_PER_MIN_UNITS) {
    const muC = costAgg.totalC / n;
    const muN = sumN / n;
    const varC = Math.max(0, costAgg.sumC2 / n - muC * muC);
    const varN = Math.max(0, sumN2 / n - muN * muN);
    const cov = sumCN / n - muC * muN;
    const varR = Math.max(0, (varC - 2 * ratio * cov + ratio * ratio * varN) / (muN * muN * n));
    const hw = 1.96 * Math.sqrt(varR);
    ci = [Number(Math.max(0, ratio - hw).toFixed(1)), Number((ratio + hw).toFixed(1))];
  }
  return { costPer: Number(ratio.toFixed(1)), costPerCI95: ci };
}
function buildTargetMetrics(mtC, spec, trials, sumNW, sumNW2, sumNK, sumNK2, sumNKRoute, sumNKBoss, nwByNode, costAgg = null) {
  const out = { spec: { nodes: (spec.nodes || []).map((t) => ({ node: t.node, minRank: mtC.hasReach && mtC.reach[t.node] ? REACH_RANK : (t.minRank || 'S') })), stypes: [...mtC.stypes], scope: mtC.scope } };
  if (mtC.hasNodes) {
    const byNode = {};
    for (const n of Object.keys(nwByNode).sort()) byNode[n] = Number((nwByNode[n] / trials).toFixed(4));
    out.nodeWins = { ...meanCi(sumNW, sumNW2, trials), byNode, ...costPerUnit(costAgg, sumNW, sumNW2, costAgg && costAgg.sumCNW, trials) };
  }
  if (mtC.hasKills) {
    out.kills = { ...meanCi(sumNK, sumNK2, trials), route: Number((sumNKRoute / trials).toFixed(4)), boss: Number((sumNKBoss / trials).toFixed(4)), ...costPerUnit(costAgg, sumNK, sumNK2, costAgg && costAgg.sumCNK, trials) };
  }
  return out;
}

module.exports = {
  RANK_VALUE,
  compFormationWeights, // Wave 33b (tests)
  KILL_GROUPS,
  compileMetricTargets,
  costPerUnit,
  COST_PER_MIN_UNITS,
  filterNodeComps,
  resolveGaugeLeft, // Wave 33d (CLI / HTTP / optimizer validation)
  resolveTpLeft,    // Wave 61 (transport gauge: TP left; CLI / HTTP / optimizer validation)
  nodeDrawPool, // Wave 33d (tests)
  applyEmpiricalCompWeights,
  compHqBandIds, // Wave 38 (tests / diagnostics)
  compHqBandOf,  // Wave 38
  poolRateN,     // Wave 38
  loadEmpiricalCompWeights,
  checkEmpiricalCompStaleness,
  EMPIRICAL_COMP_WEIGHTS,
  simulateOneSortie,
  runMonteCarlo,
  formatEffectiveFormations, // Wave 42 (CLI / tests)
  FORM_WHY,                  // Wave 42
  isPureSubComp,             // Wave 43
  poolSubClass,              // Wave 43
  nodeSubClass,              // Wave 43
  mixedSubNodes,             // Wave 43
  speedLabel,
  repairStypeFactor,
  calcRepairSeconds,
  calcWhirlpoolShipLoss,
  applyWhirlpoolToFleet,
  countRadars,                // Wave 51 (tests)
  applyUnderwayReplenishment, // Wave 51 (tests)
  DEFAULT_STRONG_MAELSTROM_PROB,
  DEFAULT_BUCKET_COST,
  DEFAULT_REPAIR_MINUTE_COST,
  RESOURCE_NODE_GAINS,
  resourceNodeYield,
  pickFormationWeighted,
  EMPIRICAL_WINDOW_LEVELS,
  COMP_SMOOTH_DEFAULTS,
  COMP_MODEL_DEFAULT,
  resolveCompModel,
  resolveCompTableForOptions,
  compModelOptsFrom,
  isResolvedCompModel,
  NO_COMP_TABLE,
  isNoCompTable,
  describeCompModel,
  compKernel,
};
