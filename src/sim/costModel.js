'use strict';

// Wave 27 (Phase B): sortie cost model shared by the engine, both optimizers, the CLI and the HTTP server.
// - Resource weights: resourceCost = wF*(sortie fuel + repair fuel) + wA*ammo + wS*repair steel + wB*bauxite (5/plane).
//   Default 1/1/1/3 = the inverse natural regeneration speed (fuel/ammo/steel +3 per 3 min, bauxite +1). Every default value is
//   normalised to `undefined`, so the engine keeps its original expression (bit-identical results and JSON shape).
// - Auto weights: weight = base * sqrt(softCap / stock), multiplier clamped to [0.25, 4], the four multipliers rescaled to a
//   geometric mean of 1 (only redistributes value between the four resources, so --bucket-cost / --repair-min-cost keep
//   their meaning), rounded to 0.01 (the printed value is the value used). The clamp applies BEFORE the normalisation, so
//   the final multipliers can reach about [0.125, 8] (e.g. steel 300 vs 300k of the others -> steel x8 / others x0.5).
// - Bucket rule: taiha always uses a bucket; chuuha with a docking time < bucketMinMinutes is repaired naturally (its time is
//   priced at repairMinuteCost like light damage); bucketCvChuuha: CV / CVL at chuuha always use a bucket (they cannot launch
//   aircraft; armoured carriers CVB still attack at chuuha, same rule as combat.js). Only active when bucketMinMinutes > 0.
//   Wave 37: the rule above is now the 'legacy' bucket rule (bucketRule: 'legacy', CLI --bucket-rule legacy; bit-identical to
//   the pre-Wave-37 results). The default is the 'time' rule:
// - Time rule (default): every SURVIVING damaged ship (any damage state) with docking time t > T minutes (bucketMinutes,
//   default 60) uses one bucket (cost bucketCost B); t <= T is repaired naturally at r per minute, r = B / T unless
//   repairMinuteCost is set explicitly -> cost = min(B, t * B / T), continuous at T. T = 0: every damaged ship uses a bucket.
//   Sunk ships cost no repair; repair fuel / steel are unchanged (a bucket does not refund them).
//   Wave 96 (user request): by default a natural repair costs a fraction f(t) of a bucket that rises with the docking time and
//   reaches one bucket at T (cost f(t) * B); a docking time t >= T uses a bucket. Wave 96b (user request, the first version
//   doubled every 10 minutes: 10 min 0.016, 50 min 0.49 -- too cheap early, too steep from 50 to 60): f is the broken line
//   through the bucket fractions given at T/6, T/2 and 5T/6 (bucketCurve, default 0.05 / 0.3 / 0.8 -> T 60: 10 min 0.05 bucket,
//   30 min 0.3, 50 min 0.8), from 0 at t = 0 to 1 at t = T. bucketCurve 'linear', or an explicit repairMinuteCost (a price per
//   minute), = the straight line above, unchanged (t > T uses a bucket there).
// - Wave 51: sunk ships (no-retreat runs) cost no sortie fuel / ammo / bauxite either (ja 補給: a sunk ship is never resupplied);
//   fuel / ammo replenished by 洋上補給 (item 146) before the boss is drawn from the home port and charged as sortie fuel / ammo.

const { STYPE } = require('../rules/constants');
const { isTaiha, isChuuhaOrWorse } = require('../rules/combat');
const { pairedCompare } = require('../rules/rng');

const DEFAULT_RESOURCE_WEIGHTS = Object.freeze({ fuel: 1, ammo: 1, steel: 1, bauxite: 3 });
const RW_KEYS = Object.freeze(['fuel', 'ammo', 'steel', 'bauxite']);
const RW_LABEL = Object.freeze({ fuel: '油', ammo: '弹', steel: '钢', bauxite: '铝' });
const RW_MAX = 100;
const AUTO_MULT_MIN = 0.25;
const AUTO_MULT_MAX = 4;
const BUCKET_MIN_MINUTES_MAX = 1440;
// Wave 37: bucket rules (the composite-cost defaults live here; sortie.js re-exports them)
const DEFAULT_BUCKET_COST = 300;        // Standard expedition opportunity cost per bucket (~300 composite resources)
const DEFAULT_REPAIR_MINUTE_COST = 1.5; // legacy rule: dock-time opportunity cost per unbucketed light-damage repair minute
const BUCKET_RULES = Object.freeze(['time', 'legacy']);
const DEFAULT_BUCKET_RULE = 'time';
const DEFAULT_BUCKET_MINUTES = 60;
const BUCKET_MINUTES_MAX = 1440;
// Wave 96b: bucket fractions of a natural repair at T/6, T/2, 5T/6 (broken line from 0 at t = 0 to 1 at t = T; 'linear' = the
// straight line t / T priced per minute)
const DEFAULT_BUCKET_CURVE = Object.freeze([0.05, 0.3, 0.8]);
const BUCKET_CURVE_LINEAR = 'linear';
// explicit repairMinuteCost r under the time rule: hint when r * T is outside [B * 2/3, B * 1.5] (cost jumps at T)
const PER_MINUTE_HINT_LO = 2 / 3;
const PER_MINUTE_HINT_HI = 1.5;

function costError(msg, statusCode = 400, code) {
  const err = new Error(msg);
  err.statusCode = statusCode;
  if (code) err.code = code;
  return err;
}

const round2 = (x) => Math.round(x * 100) / 100;
const isUnset = (v) => v === undefined || v === null || v === '';

function isDefaultResourceWeights(w) {
  return !!w && RW_KEYS.every((k) => w[k] === DEFAULT_RESOURCE_WEIGHTS[k]);
}

// null when valid, else a Chinese error message. Missing keys take the default; values must be finite numbers 0~100.
function validateResourceWeights(w) {
  if (w === undefined || w === null) return null;
  if (typeof w !== 'object' || Array.isArray(w)) return '参数 resourceWeights 必须为对象 {fuel, ammo, steel, bauxite}';
  const unknown = Object.keys(w).filter((k) => !RW_KEYS.includes(k));
  if (unknown.length) return `参数 resourceWeights 包含未知字段: ${unknown.join(', ')} (可选: ${RW_KEYS.join(', ')})`;
  for (const k of RW_KEYS) {
    const v = w[k];
    if (v === undefined || v === null) continue;
    if (typeof v !== 'number' || !Number.isFinite(v)) return `参数 resourceWeights.${k} 必须为数值 (收到: ${String(v)})`;
    if (v < 0 || v > RW_MAX) return `参数 resourceWeights.${k} 超出允许范围 [0, ${RW_MAX}] (收到: ${v})`;
  }
  const full = fillResourceWeights(w);
  if (RW_KEYS.every((k) => full[k] === 0)) return '四资权重不能全为 0';
  return null;
}

function fillResourceWeights(w) {
  const out = {};
  for (const k of RW_KEYS) out[k] = w && w[k] != null ? w[k] : DEFAULT_RESOURCE_WEIGHTS[k];
  return out;
}

// -> undefined (unset or exactly the default) or a frozen {fuel, ammo, steel, bauxite}; invalid -> throws statusCode 400
function normalizeResourceWeights(w) {
  if (w === undefined || w === null) return undefined;
  const err = validateResourceWeights(w);
  if (err) throw costError(err, 400, 'BAD_RESOURCE_WEIGHTS');
  const full = fillResourceWeights(w);
  if (isDefaultResourceWeights(full)) return undefined;
  return Object.freeze(full);
}

// Snapshot resource value: finite number or a plain decimal numeric string (e.g. "18250"), else NaN
function resourceNum(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? v : NaN;
  if (typeof v === 'string' && /^\s*\d+(?:\.\d+)?\s*$/.test(v)) return Number(v);
  return NaN;
}
function hasAutoResources(port) {
  const r = (port && port.resources) || {};
  return RW_KEYS.every((k) => Number.isFinite(resourceNum(r[k])));
}

// Auto weights from the port snapshot's stock relative to the natural regeneration soft cap.
// Soft cap = resources.naturalRegenCap (snapshot), else 750 + 250 * snapshot HQ level (NOT --hq, which only filters enemy comps).
function deriveAutoResourceWeights(port) {
  const rRaw = (port && port.resources) || {};
  const r = {};
  for (const k of [...RW_KEYS, 'naturalRegenCap']) r[k] = resourceNum(rRaw[k]);
  const missing = RW_KEYS.filter((k) => !Number.isFinite(r[k]));
  if (missing.length) {
    throw costError('港区快照缺少资源数据 (resources.fuel/ammo/steel/bauxite)，无法使用自动资源权重；请在 poi 中返回母港刷新快照，或手动指定资源权重',
      422, 'RESOURCES_UNAVAILABLE');
  }
  const hq = Number((port && port.admiral && port.admiral.level) || 0);
  let cap;
  let capSource;
  if (Number.isFinite(r.naturalRegenCap) && r.naturalRegenCap > 0) {
    cap = r.naturalRegenCap;
    capSource = 'snapshot';
  } else {
    cap = 750 + 250 * (hq > 0 ? hq : 1);
    capSource = 'hq';
  }
  const stock = {};
  const ratio = {};
  const mult = {};
  for (const k of RW_KEYS) {
    const s = Math.max(1, r[k]);
    stock[k] = r[k];
    ratio[k] = r[k] / cap;
    mult[k] = Math.min(AUTO_MULT_MAX, Math.max(AUTO_MULT_MIN, Math.sqrt(cap / s)));
  }
  const gm = Math.exp(RW_KEYS.reduce((a, k) => a + Math.log(mult[k]), 0) / RW_KEYS.length);
  const weights = {};
  const multipliers = {};
  for (const k of RW_KEYS) {
    multipliers[k] = Number((mult[k] / gm).toFixed(4));
    weights[k] = round2(DEFAULT_RESOURCE_WEIGHTS[k] * mult[k] / gm);
  }
  const ratioOut = {};
  for (const k of RW_KEYS) ratioOut[k] = Number(ratio[k].toFixed(4));
  return { weights, cap, capSource, hqLevel: hq || null, stock, ratio: ratioOut, multipliers };
}

function validateBucketMinMinutes(v) {
  if (isUnset(v)) return null;
  if (typeof v !== 'number' || !Number.isFinite(v)) return `参数 bucketMinMinutes 必须为数值 (收到: ${String(v)})`;
  if (v < 0 || v > BUCKET_MIN_MINUTES_MAX) return `参数 bucketMinMinutes 超出允许范围 [0, ${BUCKET_MIN_MINUTES_MAX}] (收到: ${v})`;
  return null;
}

// Wave 37: bucket rule fields. Each returns null when valid, else a Chinese error message.
function validateBucketRule(v) {
  if (isUnset(v)) return null;
  if (!BUCKET_RULES.includes(v)) return `参数 bucketRule 非法: ${JSON.stringify(v)}（可选: ${BUCKET_RULES.join(' / ')}；默认 time = 按修理时间计桶）`;
  return null;
}
function validateBucketMinutes(v) {
  if (isUnset(v)) return null;
  if (typeof v !== 'number' || !Number.isFinite(v)) return `参数 bucketMinutes 必须为数值 (收到: ${String(v)})`;
  if (v < 0 || v > BUCKET_MINUTES_MAX) return `参数 bucketMinutes 超出允许范围 [0, ${BUCKET_MINUTES_MAX}] (收到: ${v})`;
  return null;
}
// Wave 96b: the natural-repair curve -> { value } (undefined = unset, 'linear', or [a, b, c] = bucket fractions at T/6, T/2,
// 5T/6) or { error }. Accepts 'linear' / '直线', an array of three numbers, or a string of three numbers ('0.05,0.3,0.8';
// commas -- also full-width -- or spaces). Each fraction in [0, 1], not decreasing.
function parseBucketCurve(v) {
  if (isUnset(v)) return { value: undefined };
  const bad = (why) => ({ error: `参数 bucketCurve 非法: ${JSON.stringify(v)}（${why}；应为 'linear'（按分钟直线计价）或三个 0~1 的折合桶数，依次为阈值的 1/6、1/2、5/6 处，不递减，默认 ${DEFAULT_BUCKET_CURVE.join(',')}）` });
  let nums;
  if (typeof v === 'string') {
    const s = v.trim();
    if (s.toLowerCase() === BUCKET_CURVE_LINEAR || s === '直线') return { value: BUCKET_CURVE_LINEAR };
    const parts = s.split(/[\s,，]+/).filter((x) => x !== '');
    if (parts.length !== 3) return bad('需要正好三个数');
    if (!parts.every((x) => /^(\d+(\.\d*)?|\.\d+)$/.test(x))) return bad('含非数字');
    nums = parts.map(Number);
  } else if (Array.isArray(v)) {
    if (v.length !== 3) return bad('需要正好三个数');
    if (!v.every((x) => typeof x === 'number' && Number.isFinite(x))) return bad('含非数值');
    nums = v.slice();
  } else return bad('类型错误');
  if (!nums.every((x) => x >= 0 && x <= 1)) return bad('每个数需在 0~1 之间');
  if (!(nums[0] <= nums[1] && nums[1] <= nums[2])) return bad('需不递减');
  return { value: nums };
}
function validateBucketCurve(v) {
  const r = parseBucketCurve(v);
  return r.error || null;
}
const isLinearCurve = (v) => parseBucketCurve(v).value === BUCKET_CURVE_LINEAR;
// Cross-field rule: bucketMinMinutes / bucketCvChuuha belong to the legacy rule, bucketMinutes to the time rule.
// (bucketCvChuuha: false and bucketMinMinutes: 0 -- the pre-Wave-37 defaults -- are "off" and accepted under either rule.)
function bucketRuleConflict(c = {}) {
  const legacy = c.bucketRule === 'legacy';
  const bmmOn = !isUnset(c.bucketMinMinutes) && c.bucketMinMinutes !== 0;
  if (!legacy && (bmmOn || c.bucketCvChuuha === true)) {
    const which = [bmmOn ? 'bucketMinMinutes' : null, c.bucketCvChuuha === true ? 'bucketCvChuuha' : null].filter(Boolean).join(' / ');
    return `参数 ${which} 只用于旧桶规则（中破/大破计桶），默认的按时间计桶规则不使用它；如需旧规则请同时指定 bucketRule: 'legacy'（CLI: --bucket-rule legacy），否则请改用 bucketMinutes（CLI: --bucket-minutes）`;
  }
  if (legacy && !isUnset(c.bucketMinutes)) {
    return "参数 bucketMinutes 只用于按时间计桶规则（bucketRule: 'time'，默认），不能与 bucketRule: 'legacy' 同时使用（旧规则请用 bucketMinMinutes / bucketCvChuuha）";
  }
  // Wave 96(b): the curve belongs to the time rule, and prices natural repair itself (no price per minute beside it)
  if (legacy && !isUnset(c.bucketCurve)) {
    return "参数 bucketCurve 只用于按时间计桶规则（bucketRule: 'time'，默认），不能与 bucketRule: 'legacy' 同时使用";
  }
  if (!legacy && !isUnset(c.repairMinuteCost) && !isUnset(c.bucketCurve) && !validateBucketCurve(c.bucketCurve) && !isLinearCurve(c.bucketCurve)) {
    return "冲突参数: repairMinuteCost（按分钟直线计价）与 bucketCurve（折合桶数曲线）不能同时指定；指定 repairMinuteCost 时自然入渠按分钟计价（bucketCurve: 'linear' 可以）";
  }
  return null;
}
function bucketRuleError(c = {}) {
  return validateBucketRule(c.bucketRule) || bucketRuleConflict(c) || validateBucketMinutes(c.bucketMinutes) || validateBucketCurve(c.bucketCurve);
}

// Time rule parameters from (normalised) options / constraints: T, the bucket price B and the natural-repair price per minute
// r (explicit repairMinuteCost, else B / T; T = 0 -> r unused: 0 for the arithmetic, perMinute null in the JSON).
// Wave 96b: curvePoints (explicit bucketCurve; else none with an explicit repairMinuteCost; else 0.05 / 0.3 / 0.8; 'linear' ->
// none); curve = points and T > 0 -> natural repair priced by naturalBucketFraction (perMinuteOut null: no price per minute).
function resolveTimeRule(o = {}) {
  const T = !isUnset(o.bucketMinutes) ? Number(o.bucketMinutes) : DEFAULT_BUCKET_MINUTES;
  const B = !isUnset(o.bucketCost) ? Number(o.bucketCost) : DEFAULT_BUCKET_COST;
  const explicit = !isUnset(o.repairMinuteCost);
  const r = explicit ? Number(o.repairMinuteCost) : (T > 0 ? B / T : 0);
  const pc = parseBucketCurve(o.bucketCurve);
  if (pc.error) throw costError(pc.error, 400);
  const pts = pc.value === undefined ? (explicit ? null : DEFAULT_BUCKET_CURVE) : (pc.value === BUCKET_CURVE_LINEAR ? null : pc.value);
  const curve = !!pts && T > 0;
  return { thresholdMinutes: T, bucketCost: B, perMinute: r, perMinuteAuto: !explicit, perMinuteOut: curve ? null : (explicit || T > 0 ? r : null), curvePoints: curve ? pts : null, curve };
}
// Wave 96b: the bucket fraction of a natural repair of t minutes: the broken line through (0, 0), (T/6, a), (T/2, b),
// (5T/6, c), (T, 1) with [a, b, c] = tr.curvePoints (tr = resolveTimeRule(...) with curve true); clamped to [0, 1].
const CURVE_X = Object.freeze([0, 1, 3, 5, 6]); // knots in sixths of T
function naturalBucketFraction(minutes, tr) {
  const T = tr.thresholdMinutes;
  const p = tr.curvePoints;
  const x = (6 * Math.min(Math.max(0, minutes), T)) / T;
  const Y = [0, p[0], p[1], p[2], 1];
  let i = 0;
  while (i < 3 && x > CURVE_X[i + 1]) i++;
  const f = Y[i] + ((Y[i + 1] - Y[i]) * (x - CURVE_X[i])) / (CURVE_X[i + 1] - CURVE_X[i]);
  return f < 0 ? 0 : f > 1 ? 1 : f;
}

// Hint text when an explicit r makes the cost jump at T (r * T far from B); null otherwise
// (Wave 97, geminireview2 §84-1: without --repair-min-cost the default is the curve, the automatic B / T needs --bucket-curve linear)
function perMinuteHint(tr) {
  if (!tr || tr.perMinuteAuto || !(tr.thresholdMinutes > 0)) return null;
  const at = tr.perMinute * tr.thresholdMinutes;
  if (at >= tr.bucketCost * PER_MINUTE_HINT_LO && at <= tr.bucketCost * PER_MINUTE_HINT_HI) return null;
  const x = Math.round(at * 100) / 100;
  return `自然入渠单价 ${tr.perMinute}/分 × 阈值 ${tr.thresholdMinutes} 分 = ${x}，与桶价 ${tr.bucketCost} 相差较大：成本在阈值处跳变（${x > tr.bucketCost ? '阈值前泡澡比用桶还贵' : '阈值前泡澡几乎不计成本'}）。不指定 --repair-min-cost 时默认按入渠曲线折合桶数（到阈值正好 1 桶，成本连续）；要按分钟直线计价又不自定单价，可用 --bucket-curve linear，单价自动取 桶价/阈值 = ${Math.round((tr.bucketCost / tr.thresholdMinutes) * 100) / 100}/分（成本连续）。`;
}

// Library-level validation of the Phase B constraint fields (both optimizer modes). Throws statusCode 400.
function validateCostConstraints(c = {}, mode = 'template') {
  const bad = (msg) => costError(msg, 400);
  const er = bucketRuleError(c); // Wave 37
  if (er) throw bad(er);
  if (!isUnset(c.resourceWeights)) {
    const e = validateResourceWeights(c.resourceWeights);
    if (e) throw bad(e);
  }
  if (!isUnset(c.autoResourceWeights) && typeof c.autoResourceWeights !== 'boolean') throw bad(`参数 autoResourceWeights 必须为布尔值 (收到: ${JSON.stringify(c.autoResourceWeights)})`);
  if (c.autoResourceWeights === true && !isUnset(c.resourceWeights)) throw bad('冲突参数: autoResourceWeights 与 resourceWeights 不能同时指定');
  const eb = validateBucketMinMinutes(c.bucketMinMinutes);
  if (eb) throw bad(eb);
  if (!isUnset(c.bucketCvChuuha) && typeof c.bucketCvChuuha !== 'boolean') throw bad(`参数 bucketCvChuuha 必须为布尔值 (收到: ${JSON.stringify(c.bucketCvChuuha)})`);
  if (!isUnset(c.compareSparkle)) {
    const v = c.compareSparkle;
    if (!(v === true || v === false || (Number.isInteger(v) && v >= 0 && v <= 6))) throw bad(`参数 compareSparkle 非法: ${JSON.stringify(v)}（应为布尔值或 0~6 的整数）`);
    if (compareSparkleCount(v) > 0 && (c.useSnapshotCond || c.condOverride === 'snapshot')) {
      throw bad('冲突参数: compareSparkle（CLI --compare-sparkle）需要统一士气（condOverride 为 0~100 的数值，默认 49），不能与 useSnapshotCond / condOverride: \'snapshot\'（CLI --use-snapshot-cond）同时使用');
    }
  }
  if (mode === 'global') {
    if (!isUnset(c.pareto) && typeof c.pareto !== 'boolean') throw bad(`参数 pareto 必须为布尔值 (收到: ${JSON.stringify(c.pareto)})`);
    if (!isUnset(c.paretoGapPct)) {
      const v = c.paretoGapPct;
      if (typeof v !== 'number' || !Number.isFinite(v) || v < 0.5 || v > 30) throw bad(`参数 paretoGapPct 非法: ${JSON.stringify(v)}（应为 0.5~30 的百分点）`);
    }
  }
}

const compareSparkleCount = (v) => (v === true ? 3 : (Number.isInteger(v) && v > 0 ? Math.min(6, v) : 0));

// One place that turns the constraint fields into the engine options:
// -> { rule, bucketMinutes, timeRule, resourceWeights, bucketMinMinutes, bucketCvChuuha, extra, keySuffix, info, hint }
//    extra = the engine options (spread into runMonteCarlo options); keySuffix = evaluation-cache key part (evalKey);
//    info = JSON-friendly description (costModel in results). Wave 37: the time rule (default) always has extra.bucketMinutes,
//    a '|cm:..|br:time/T/r/a|x' key suffix and an info object; constraints.bucketCost / repairMinuteCost are read for r.
//    The legacy rule keeps the pre-Wave-37 suffix / info (null for the default) and adds extra.bucketRule = 'legacy'.
function resolveCostOptions(constraints = {}, port = null) {
  const c = constraints || {};
  const hasManual = !isUnset(c.resourceWeights);
  const auto = c.autoResourceWeights === true;
  if (hasManual && auto) throw costError('冲突参数: autoResourceWeights 与 resourceWeights 不能同时指定', 400);
  let resourceWeights;
  let autoInfo = null;
  if (auto) {
    autoInfo = deriveAutoResourceWeights(port);
    resourceWeights = normalizeResourceWeights(autoInfo.weights);
  } else if (hasManual) {
    resourceWeights = normalizeResourceWeights(c.resourceWeights);
  }
  // Wave 37: bucket rule ('time' default / 'legacy'); invalid values and cross-rule fields -> 400
  const er = bucketRuleError(c);
  if (er) throw costError(er, 400);
  const rule = c.bucketRule === 'legacy' ? 'legacy' : DEFAULT_BUCKET_RULE;
  const rwInfo = () => ({
    resourceWeights: resourceWeights ? { ...resourceWeights } : { ...DEFAULT_RESOURCE_WEIGHTS },
    resourceWeightsDefault: !resourceWeights,
    auto,
    ...(autoInfo ? { softCap: autoInfo.cap, capSource: autoInfo.capSource, hqLevel: autoInfo.hqLevel, stock: autoInfo.stock, stockRatio: autoInfo.ratio, multipliers: autoInfo.multipliers } : {}),
  });
  if (rule === 'time') {
    // engine options: the rule is the engine default, T always passed explicitly (crosses worker messages as a plain number)
    const tr = resolveTimeRule(c);
    const extra = {};
    if (resourceWeights) extra.resourceWeights = resourceWeights;
    extra.bucketMinutes = tr.thresholdMinutes;
    // (Wave 96b: the curve always passed, like T -- the three fractions, or 'linear' for the straight line)
    extra.bucketCurve = tr.curve ? tr.curvePoints.slice() : BUCKET_CURVE_LINEAR;
    // cache keys: rule + T + r (+ explicit / auto) are part of every evaluation key (never shared with legacy runs: '' / |cm:)
    // (Wave 96b: + '/c<a>,<b>,<c>' under the curve; the straight line keeps its key)
    const keySuffix = `|cm:${resourceWeights ? RW_KEYS.map((k) => resourceWeights[k]).join(',') : 'd'}|br:time/${tr.thresholdMinutes}/${tr.perMinute}/${tr.perMinuteAuto ? 'a' : 'x'}${tr.curve ? `/c${tr.curvePoints.join(',')}` : ''}`;
    const hint = perMinuteHint(tr);
    const info = {
      ...rwInfo(),
      bucketRule: 'time',
      bucketMinutes: tr.thresholdMinutes,
      bucketCost: tr.bucketCost,
      perMinute: tr.perMinuteOut,
      perMinuteAuto: tr.perMinuteAuto,
      ...(tr.curve ? { curvePoints: tr.curvePoints.slice() } : {}), // (Wave 96b)
      ...(hint ? { hint } : {}),
    };
    return { rule, bucketMinutes: tr.thresholdMinutes, timeRule: tr, resourceWeights, bucketMinMinutes: 0, bucketCvChuuha: false, extra, keySuffix, info, hint };
  }
  // legacy (Wave 27 rule): engine options / key suffix / info exactly as before Wave 37, plus bucketRule: 'legacy' in the options
  const eb = validateBucketMinMinutes(c.bucketMinMinutes);
  if (eb) throw costError(eb, 400);
  const bucketMinMinutes = !isUnset(c.bucketMinMinutes) ? Number(c.bucketMinMinutes) : 0;
  // with a 0-minute threshold every chuuha already uses a bucket: the carrier rule changes nothing -> normalised away
  const bucketCvChuuha = c.bucketCvChuuha === true && bucketMinMinutes > 0;
  const extra = {};
  if (resourceWeights) extra.resourceWeights = resourceWeights;
  if (bucketMinMinutes > 0) extra.bucketMinMinutes = bucketMinMinutes;
  if (bucketCvChuuha) extra.bucketCvChuuha = true;
  const keySuffix = Object.keys(extra).length
    ? `|cm:${resourceWeights ? RW_KEYS.map((k) => resourceWeights[k]).join(',') : 'd'}/${bucketMinMinutes}/${bucketCvChuuha ? 1 : 0}`
    : '';
  extra.bucketRule = 'legacy';
  let info = null;
  if (resourceWeights || autoInfo || bucketMinMinutes > 0) {
    info = {
      ...rwInfo(),
      bucketMinMinutes,
      bucketCvChuuha,
    };
  }
  return { rule, bucketMinutes: null, timeRule: null, resourceWeights, bucketMinMinutes, bucketCvChuuha, extra, keySuffix, info, hint: null };
}

const fmtW = (v) => String(round2(v));
function formatWeightsShort(w, sep = ' ') {
  return RW_KEYS.map((k) => `${RW_LABEL[k]}${fmtW(w[k])}`).join(sep);
}

// CLI / UI description line(s) of a costModel info object (null info -> [])
function describeCostModel(info, opts = {}) {
  if (!info) return [];
  const lines = [];
  if (info.auto) {
    const ratio = info.stockRatio || {};
    const pct = RW_KEYS.map((k) => `${RW_LABEL[k]}${Math.round((ratio[k] || 0) * 100)}%`).join(' ');
    const capTag = info.capSource === 'snapshot' ? `软上限${info.softCap}` : `软上限${info.softCap}(750+250×HQ${info.hqLevel ?? '?'})`;
    lines.push(`⚖️ 资源权重(自动): ${formatWeightsShort(info.resourceWeights)}${info.resourceWeightsDefault ? '（恰为默认值）' : ''} | 库存/${capTag}: ${pct} | 规则: 基础1/1/1/3 × √(软上限/库存)，单项倍率先限制在0.25~4倍再几何平均归一（归一后最终倍率约0.125~8倍）`);
  } else if (!info.resourceWeightsDefault) {
    lines.push(`⚖️ 资源权重(手动): ${formatWeightsShort(info.resourceWeights)}`);
  }
  if (info.bucketRule === 'time') {
    lines.push(describeTimeRule(info));
  } else if (info.bucketMinMinutes > 0) {
    const rmc = opts.repairMinuteCost != null ? opts.repairMinuteCost : 1.5;
    lines.push(`🪣 桶规则: 大破必用桶；中破修理 <${info.bucketMinMinutes} 分不计桶（计入未用桶修理时间，${rmc}/分）${info.bucketCvChuuha ? '；空母(正规/轻)中破必用桶' : ''}`);
  }
  return lines;
}
const fmtNum = (v) => String(Math.round(v * 100) / 100);
// Wave 96b: '10分 0.05 桶、30分 0.3 桶、50分 0.8 桶' (T = 60) -- the curve's three points
// (Wave 97, geminireview2 §84-2: the fractions as given, like the CLI / UI cost tags; only the minutes are rounded)
function curvePointsText(T, pts) {
  return [T / 6, T / 2, (T * 5) / 6].map((t, i) => `${fmtNum(t)}分 ${String(pts[i])} 桶`).join('、');
}
// Wave 37: one-line description of the time rule (info: costModel info of the time rule)
function describeTimeRule(info) {
  const T = info.bucketMinutes;
  if (!(T > 0)) return `🪣 桶规则(按时间): 阈值 0 分 → 所有受损(存活)舰都用桶，每桶 ${fmtNum(info.bucketCost)}`;
  if (info.curvePoints) { // Wave 96b
    return `🪣 桶规则(按时间): 修理 ≥${fmtNum(T)} 分用 1 桶（每桶 ${fmtNum(info.bucketCost)}）；<${fmtNum(T)} 分自然入渠，折合桶数 ${curvePointsText(T, info.curvePoints)}，其间按直线插值、到 ${fmtNum(T)} 分正好 1 桶；小破/中破/大破同规则`;
  }
  const r = info.perMinute;
  const rTxt = info.perMinuteAuto ? `${fmtNum(r)}/分（=桶价/阈值，成本 min(桶价, 分钟×桶价/阈值) 连续）` : `${fmtNum(r)}/分（手动 --repair-min-cost）`;
  return `🪣 桶规则(按时间): 修理 >${fmtNum(T)} 分用桶（每桶 ${fmtNum(info.bucketCost)}）；≤${fmtNum(T)} 分自然入渠，按 ${rTxt}；小破/中破/大破同规则`;
}
// Wave 37: one-line description of the legacy rule (CLI banner when --bucket-rule legacy)
function describeLegacyRule(co, opts = {}) {
  const rmc = opts.repairMinuteCost != null ? opts.repairMinuteCost : DEFAULT_REPAIR_MINUTE_COST;
  return `🪣 桶规则: 旧规则 (--bucket-rule legacy)：存活的中破/大破各计 1 桶（不论修理时间${co && co.bucketMinMinutes > 0 ? `；中破 <${co.bucketMinMinutes} 分除外` : ''}），小破修理时间按 ${rmc}/分 计价`;
}

// Repair classification of one SURVIVING ship (pure, for unit tests):
// 'none' (no damage / sunk) | 'natural' (light damage) | 'naturalChuuha' (chuuha below the threshold) | 'bucketTaiha' | 'bucketChuuha'
function classifyRepair(ship, sec, opts = {}) {
  if (!ship || !(ship.hp > 0) || !(sec > 0)) return 'none';
  if (!isChuuhaOrWorse(ship)) return 'natural';
  if (isTaiha(ship)) return 'bucketTaiha';
  if (opts.cvChuuha && (ship.stype === STYPE.CV || ship.stype === STYPE.CVL)) return 'bucketChuuha';
  const minMin = Number(opts.minMinutes) || 0;
  if (minMin > 0 && sec < minMin * 60) return 'naturalChuuha';
  return 'bucketChuuha';
}

// Wave 37: time-rule classification of one SURVIVING ship (pure): 'none' (no damage / sunk) | 'natural' (t <= T) | 'bucket'
// (t > T minutes; T = 0 -> every damaged ship). The damage state does not matter.
// Wave 96: inclusive (the natural-repair curve) -> t >= T uses a bucket.
function classifyRepairTime(ship, sec, thresholdMinutes = DEFAULT_BUCKET_MINUTES, inclusive = false) {
  if (!ship || !(ship.hp > 0) || !(sec > 0)) return 'none';
  const lim = Number(thresholdMinutes) * 60;
  return (inclusive ? sec >= lim : sec > lim) ? 'bucket' : 'natural';
}

// Wave 27 --compare-sparkle entry: same plan, same seed / trials, two morale values; deltas are high - low (= the sparkle gain)
// and paired over the shared trial seeds (morale changes the RNG consumption, so pairing is weaker than ordinary CRN).
function buildSparkleCompare(mainEv, altEv, mainCond, altCond, trials, seed) {
  const lowIsMain = mainCond < altCond;
  const lo = lowIsMain ? mainEv : altEv;
  const hi = lowIsMain ? altEv : mainEv;
  const rate = (key) => {
    const c = pairedCompare(lo.trialMetrics[key], hi.trialMetrics[key], true);
    return { low: lo.rates[key], high: hi.rates[key], deltaPct: Number((c.meanDiff * 100).toFixed(1)), ci95Pct: Number((c.ci95 * 100).toFixed(1)), z: Number(c.z.toFixed(2)) };
  };
  const bk = pairedCompare(lo.trialMetrics.buckets, hi.trialMetrics.buckets, true);
  const cLo = lo.avgCost.costPerBossS;
  const cHi = hi.avgCost.costPerBossS;
  return {
    condLow: Math.min(mainCond, altCond),
    condHigh: Math.max(mainCond, altCond),
    optimizedCond: mainCond,
    trials,
    seed,
    bossS: rate('bossS'),
    bossFlagKill: rate('bossFlagKill'),
    bossReach: rate('bossReach'),
    retreat: lo.trialMetrics.retreat && hi.trialMetrics.retreat
      ? rate('retreat')
      : { low: lo.rates.retreat, high: hi.rates.retreat, deltaPct: Number((hi.rates.retreat - lo.rates.retreat).toFixed(1)) },
    buckets: { low: lo.avgCost.buckets, high: hi.avgCost.buckets, delta: Number(bk.meanDiff.toFixed(2)), ci95: Number(bk.ci95.toFixed(2)) },
    costPerBossS: { low: cLo, high: cHi, delta: cLo != null && cHi != null ? cHi - cLo : null },
    // Wave 31 (C2b, only with metric targets): target count per sortie (paired) and composite cost per target unit
    ...sparkleTargetBlocks(lo, hi),
  };
}
function sparkleTargetBlocks(lo, hi) {
  const out = {};
  const tl = lo.targetMetrics;
  const th = hi.targetMetrics;
  if (!tl || !th) return out;
  for (const key of ['nodeWins', 'kills']) {
    if (!tl[key] || !th[key] || !lo.trialMetrics[key] || !hi.trialMetrics[key]) continue;
    const c = pairedCompare(lo.trialMetrics[key], hi.trialMetrics[key], true);
    const pl = tl[key].costPer != null ? tl[key].costPer : null;
    const ph = th[key].costPer != null ? th[key].costPer : null;
    out[key === 'kills' ? 'targetKills' : 'targetNodeWins'] = {
      low: tl[key].mean,
      high: th[key].mean,
      delta: Number(c.meanDiff.toFixed(3)),
      ci95: Number(c.ci95.toFixed(3)),
      z: Number(c.z.toFixed(2)),
      costPerLow: pl,
      costPerHigh: ph,
      costPerDelta: pl != null && ph != null ? Number((ph - pl).toFixed(1)) : null,
    };
  }
  return out;
}


module.exports = {
  buildSparkleCompare,
  DEFAULT_RESOURCE_WEIGHTS,
  RW_KEYS,
  RW_LABEL,
  AUTO_MULT_MIN,
  AUTO_MULT_MAX,
  BUCKET_MIN_MINUTES_MAX,
  isDefaultResourceWeights,
  validateResourceWeights,
  fillResourceWeights,
  normalizeResourceWeights,
  deriveAutoResourceWeights,
  hasAutoResources,
  resourceNum,
  validateBucketMinMinutes,
  validateCostConstraints,
  compareSparkleCount,
  resolveCostOptions,
  formatWeightsShort,
  describeCostModel,
  classifyRepair,
  // Wave 37: bucket rules
  DEFAULT_BUCKET_COST,
  DEFAULT_REPAIR_MINUTE_COST,
  BUCKET_RULES,
  DEFAULT_BUCKET_RULE,
  DEFAULT_BUCKET_MINUTES,
  BUCKET_MINUTES_MAX,
  validateBucketRule,
  validateBucketMinutes,
  bucketRuleConflict,
  bucketRuleError,
  resolveTimeRule,
  // Wave 96(b): the natural-repair curve
  DEFAULT_BUCKET_CURVE,
  BUCKET_CURVE_LINEAR,
  parseBucketCurve,
  validateBucketCurve,
  naturalBucketFraction,
  curvePointsText,
  perMinuteHint,
  describeTimeRule,
  describeLegacyRule,
  classifyRepairTime,
};
