#!/usr/bin/env node
'use strict';

const { FORMATIONS, STYPE_ZH } = require('./rules/constants');
const { runMonteCarlo, DEFAULT_BUCKET_COST, DEFAULT_REPAIR_MINUTE_COST, describeCompModel, resolveCompModel, resolveGaugeLeft, resolveTpLeft } = require('./sim/sortie');
const EC = require('./data/empiricalComps');
const { loadPort, matchesShipQuery, slotRestrictionWarnings, checkEquipInventory } = require('./data/portLoader');
const { MAPS, ENEMIES } = require('./data/maps');
// Phase D (E1): player branch choices (--route-choice A=D,C=D)
const RK = require('./data/routeKit');
const { optimizeForMap, detectMapCombatTraits } = require('./optimizer/optimizer');
const { optimizeGlobalForMap, describeTruncation, searchIncompleteOf, optionalCutText, templateBaselineCutText } = require('./optimizer/globalOptimizer');
// Wave 26: STYPE_BY_CODE moved to the shared fleetConstraints module (also used by server.js)
const FC = require('./optimizer/fleetConstraints');
// Wave 27 (Phase B): resource weights / bucket threshold (shared cost model)
const CM = require('./sim/costModel');
// Wave 28 (Phase C): objectives (nodeS / kills) and target parsing, equipment rules, event presets
const OBJ = require('./optimizer/objectives');
const ER = require('./optimizer/equipRules');
const PRESETS = require('./optimizer/presets');
// Wave 28 (Phase C, C5b): single practice battle
const PVP = require('./sim/pvp');
// Phase L (LBAS, wave L5): --lbas request parsing / plane resolution / LBAS output block (src/lbasIo.js); effective map
// warnings drop the "LBAS not configured" caveat when LBAS is on (maps.effectiveMapWarnings, L3)
const LIO = require('./lbasIo');
// Wave 104: support expedition fleets (--support-node / --support-boss / --support-file)
const SIO = require('./supportIo');
const { effectiveMapWarnings } = require('./data/maps');
const PB = require('./planBridge');

const { STYPE_BY_CODE } = FC;

const VALID_PHASES = new Set(['pre', 'final', 'post', 'all']);

const SIM_VALUE_FLAGS = new Set([
  '--hq', '--phase', '--gauge-left', '--tp-left', '--form', '--boss-form', '--cond',
  '--bucket-cost', '--repair-min-cost', '--seed', '--strong-maelstrom-prob',
  '--comp-asof', '--comp-source', '--comp-model',
  // Wave 27 (Phase B): resource weights / bucket threshold
  '--fuel-w', '--ammo-w', '--steel-w', '--baux-w', '--bucket-min-minutes',
  // Wave 37: bucket rule (time / legacy) and the time-rule threshold (Wave 96b: + the natural-repair curve)
  '--bucket-rule', '--bucket-minutes', '--bucket-curve',
  // Wave 28 (Phase C): target statistics, saury preset, extra night-battle nodes
  '--target-nodes', '--target-stype', '--kill-scope', '--preset', '--sanma-a-rank', '--night-nodes',
  // Phase D (E1): player branch choices
  '--route-choice',
  // Phase L (LBAS): land-based air squadrons (off by default, D30)
  '--lbas', '--lbas-file', '--lbas-targets', '--lbas-raid', '--lbas-cond', '--lbas-count', '--lbas-defense',
  // Wave 51: 潜水艦補給物資 stock for the submarine fleet attack (default 0 = off)
  '--sub-supplies',
  // POI 一键筛选方案推送目标舰队 (1~4) / 方案标题 (Wave 62); Wave 104 M3: support fleets' slots (2~4 | auto)
  '--push-fleet', '--plan-title', '--push-node-fleet', '--push-boss-fleet',
  // Wave 62: per-node formations (HTTP nodeFormations), e.g. "C=4,D=3"; --boss-form still wins at the boss node
  '--node-form',
  // Wave 104: support expedition fleets (world 5; off by default)
  '--support-node', '--support-boss', '--support-file', '--support-cond', '--support-node-cond', '--support-boss-cond',
]);
const SIM_BOOL_FLAGS = new Set([
  '--no-night', '--no-retreat', '--current-hp', '--assume-hq-sub', '--no-empirical',
  '--auto-resource-weights', '--bucket-cv-chuuha',
  '--lbas-virtual',
  '--push-plan', '--append-plan',
]);

const OPT_VALUE_FLAGS = new Set([
  '--hq', '--phase', '--gauge-left', '--tp-left', '--max-sorties', '--flag', '--include', '--obj', '--min-s', '--trials',
  '--seed', '--budget', '--cond', '--min-lv',
  '--bucket-cost', '--repair-min-cost', '--strong-maelstrom-prob',
  '--comp-asof', '--comp-source', '--comp-model', '--workers', '--stage3',
  // Wave 36: wall-clock cap of the global optimizer (seconds; 0 = none, CLI only)
  '--max-wall',
  // Wave 26 (Phase A): exclusion, fixed roster, task constraints
  '--exclude', '--fix-fleet', '--ships', '--min-ships', '--max-ships', '--require-stype', '--require-group', '--require-flag-ship',
  // Wave 27 (Phase B): resource weights / bucket threshold / --pareto gap
  '--fuel-w', '--ammo-w', '--steel-w', '--baux-w', '--bucket-min-minutes', '--pareto-gap',
  // Wave 37: bucket rule (time / legacy) and the time-rule threshold (Wave 96b: + the natural-repair curve)
  '--bucket-rule', '--bucket-minutes', '--bucket-curve',
  // Wave 28 (Phase C): nodeS / kills targets, equipment rules, saury preset, extra night-battle nodes
  '--target-nodes', '--target-stype', '--kill-scope', '--ban-equip', '--require-equip', '--fish-gear', '--preset', '--sanma-a-rank', '--night-nodes',
  // Phase D (E1): player branch choices
  '--route-choice',
  // Wave 31 (C2b): minimum target rate of costPerNodeS / costPerKill
  '--min-rate',
  // Phase L (LBAS): constraints.lbas (L45 contract)
  '--lbas', '--lbas-file', '--lbas-targets', '--lbas-raid', '--lbas-cond', '--lbas-count', '--lbas-defense',
  // Wave 104 M2: support fleets (constraints.support)
  '--support', '--support-node', '--support-boss', '--support-type', '--support-cond', '--support-node-cond', '--support-boss-cond', '--support-file',
  // POI 一键筛选方案推送选项 (Wave 104 M3: + the support fleets' slots)
  '--push-rank', '--push-fleet', '--plan-title', '--push-node-fleet', '--push-boss-fleet',
]);
const OPT_BOOL_FLAGS = new Set([
  '--global', '--healthy', '--no-exp', '--include-exp', '--no-dock', '--include-dock', '--no-empirical',
  '--sparkle', '--use-snapshot-cond', '--allow-vanguard', '--allow-damcon', '--assume-hq-sub', '--keep-ex-slot',
  '--lock-order',
  '--auto-resource-weights', '--bucket-cv-chuuha', '--compare-sparkle', '--pareto',
  '--allow-dc',
  '--per-cost', // Wave 31: bossS -> costPerS, nodeS -> costPerNodeS, kills -> costPerKill
  '--s-guard', // Wave 57b: bossA -- boss S non-inferiority guard on accepted steps
  '--lbas-virtual', '--lbas-release', // Phase L
  '--push-plan', '--append-plan',
]);
// Wave 28: pvp subcommand
const PVP_VALUE_FLAGS = new Set(['--enemy', '--enemy-json', '--enemy-log', '--form', '--enemy-form', '--night', '--cond', '--seed']);
const PVP_BOOL_FLAGS = new Set(['--full-hp']);
// Flags that may be given several times (collected into an array); every other flag keeps last-wins
const REPEATABLE_FLAGS = new Set(['--require-group', '--route-choice', '--lbas']);
// --route-choice may be repeated (--route-choice A=B --route-choice C=F): merged; the same node twice is an error (routeKit)
const routeChoiceArg = (v) => (Array.isArray(v) ? v.join(',') : v);

function formatWilsonCI(res, key) {
  const b = res.ci95Bounds && res.ci95Bounds[key];
  if (Array.isArray(b) && b.length === 2) return `[95%CI ${b[0]}–${b[1]}%]`;
  const hw = res.ci95 && res.ci95[key];
  return `(95%CI ±${hw ?? 0}%)`;
}

// Wave 61: transport gauge line (result key `transport`, only on maps that declare gauge.tp); null otherwise
function formatTransportLines(res) {
  const t = res && res.transport;
  if (!t) return [];
  const lines = [];
  const load = t.load ? `揚陆时TP S=${t.load.s}/A=${t.load.a}${t.load.min !== t.load.max ? `（${t.load.min}~${t.load.max}）` : ''}` : '揚陆时TP -';
  const dr = t.deliverRates;
  lines.push(`🚚 运输(TP ${t.gauge}${t.tpLeft !== t.gauge ? `，剩余 ${t.tpLeft}` : ''}，揚陆点 ${t.tpNode}): ${load} (到达揚陆点 ${t.landRate}%) | 场均运输 ${t.avgTp} TP ±${t.avgTpCI95} | S运输 ${dr.S}% · A运输 ${dr.A}% · 未运输 ${dr.none}%`);
  if (t.notice) {
    lines.push(`⚠️ 运输: ${t.notice}`);
  } else if (t.expectedSorties != null) {
    const cw = t.clearWithin || {};
    const ks = Object.keys(cw).map(Number).filter((k) => cw[k] > 0 && cw[k] < 100).slice(0, 4);
    const within = ks.length ? ` (${ks.map((k) => `≤${k}次 ${cw[k]}%`).join(' · ')})` : '';
    const ci = Array.isArray(t.expectedSortiesCI95) ? ` [95%CI ${t.expectedSortiesCI95[0]}–${t.expectedSortiesCI95[1]}]` : '';
    const rung = t.rung ? ` | 当前档 ${t.rung.runs}(≥${t.rung.tp})` : '';
    const nxt = t.nextBreakpoints && t.nextBreakpoints.length ? ` | 下一档 ${t.nextBreakpoints.slice(0, 2).map((b) => `TP≥${b.tp}(${b.runs})`).join(' / ')}` : '';
    lines.push(`   清空期望 ${t.expectedSorties} 次出击${ci}${within} | 清空期望综合成本 ${t.costToClear}${Array.isArray(t.costToClearCI95) ? ` [${t.costToClearCI95[0]}–${t.costToClearCI95[1]}]` : ''} (桶 ${t.bucketsToClear})${rung}${nxt}`);
  }
  return lines;
}

function formatBossAirText(res) {
  if (res.bossPureSub) return '无航空战(纯潜艇)';
  const air = res.bossAirStates;
  if (!air) return '-';
  return `确${air.ASPlus}% / 优${air.AS}% / 均${air.AP}% / 劣${air.AD}% / 丧${air.AI ?? 0}%`;
}

function formatCompWeightTag(res) {
  const emp = (res.empiricalCompNodes || []).join(',');
  const fb = (res.fallbackCompNodes || []).join(',');
  if (res.compModel === 'smooth') {
    // Wave 20 smooth model: [mainly empirical nodes] / [nodes with few effective samples -> mainly wiki equal weights]
    // Wave 33b: on maps whose comps carry measured rates (res.compPrior 'rates') the prior is those rates, not equal weights
    const pri = res.compPrior === 'rates' ? 'Wiki/KCNav出现率' : 'Wiki等权';
    if (res.compWeightMode === 'empirical') return fb ? `经验平滑[${emp}] / 主要${res.compPrior === 'rates' ? '先验' : '等权'}[${fb}]` : `经验平滑[${emp}]`;
    return fb ? `${pri}(样本少[${fb}])` : pri;
  }
  const pri = res.compPrior === 'rates' ? 'Wiki/KCNav出现率' : 'Wiki等权';
  if (res.compWeightMode === 'empirical') {
    return fb ? `经验HQ权重[${emp}] / 回退${res.compPrior === 'rates' ? '先验' : '等权'}[${fb}]` : `经验HQ权重[${emp}]`;
  }
  return fb ? `${pri}(回退[${fb}])` : pri;
}

// Wave 20: --comp-asof / --comp-source / --comp-model (shared by sim and opt)
const VALID_COMP_MODELS = new Set(['smooth', 'window']);
function parseCompFlags(flags) {
  const out = { asOf: undefined, source: undefined, model: undefined };
  if (flags['--comp-asof'] != null) {
    const r = EC.parseAsOf(flags['--comp-asof']);
    if (!r.ok || r.value == null) fail(`无效 --comp-asof 值 "${flags['--comp-asof']}"：${r.error || '不能为空'}`);
    out.asOf = r.value;
  }
  if (flags['--comp-source'] != null) {
    const r = EC.parseSource(flags['--comp-source']);
    if (!r.ok) fail(`无效 --comp-source 值 "${flags['--comp-source']}" (可选: auto, live, seed)`);
    out.source = r.value;
  }
  if (flags['--comp-model'] != null) {
    if (!VALID_COMP_MODELS.has(flags['--comp-model'])) fail(`无效 --comp-model 值 "${flags['--comp-model']}" (可选: smooth, window)`);
    out.model = flags['--comp-model'];
  }
  return out;
}

// Resolve (and incrementally refresh) the empirical comp table once per CLI run; print the data fingerprint line.
function resolveCliCompTable(comp) {
  const tbl = EC.getCompTable({ asOf: comp.asOf, source: comp.source, refresh: true });
  const desc = EC.describeCompData(tbl, { checkLive: true });
  const fp = tbl && tbl.fingerprint ? { ...tbl.fingerprint, model: describeCompModel(resolveCompModel(comp.model ? { model: comp.model } : null, tbl)) } : null;
  console.log(`📊 经验编成数据: ${fp ? EC.formatFingerprint(fp) : '无（Wiki 等权）'}`);
  if (desc.notice) console.log(`ℹ️ 数据提示: ${desc.notice}`);
  return tbl;
}

// Wave 27 (Phase B): --fuel-w/--ammo-w/--steel-w/--baux-w, --auto-resource-weights, --bucket-min-minutes, --bucket-cv-chuuha
// (shared by sim and opt). Returns only the given fields; the cost model normalises exact defaults away (bit-identical output).
const RW_FLAGS = [['--fuel-w', 'fuel'], ['--ammo-w', 'ammo'], ['--steel-w', 'steel'], ['--baux-w', 'bauxite']];
function parseCostFlags(flags, port) {
  const out = {};
  const manual = {};
  let anyManual = false;
  for (const [flag, key] of RW_FLAGS) {
    if (flags[flag] == null) continue;
    const v = toDec(flags[flag]);
    if (!Number.isFinite(v) || v < 0 || v > 100) fail(`无效 ${flag} 值 "${flags[flag]}" (需为 0~100 的数值)`);
    manual[key] = v;
    anyManual = true;
  }
  if (flags['--auto-resource-weights'] && anyManual) fail('冲突选项: --auto-resource-weights 与 --fuel-w/--ammo-w/--steel-w/--baux-w 不能同时使用');
  if (anyManual) {
    const full = CM.fillResourceWeights(manual);
    if (CM.RW_KEYS.every((k) => full[k] === 0)) fail('无效资源权重：--fuel-w/--ammo-w/--steel-w/--baux-w 不能全为 0');
    out.resourceWeights = full;
  }
  if (flags['--auto-resource-weights']) {
    if (!CM.hasAutoResources(port)) {
      fail('港区快照缺少资源数据 (resources.fuel/ammo/steel/bauxite)，无法使用 --auto-resource-weights；请在 poi 中返回母港刷新快照，或手动指定 --fuel-w 等权重');
    }
    out.autoResourceWeights = true;
  }
  // Wave 37: --bucket-rule time|legacy (default time), --bucket-minutes T (time rule); --bucket-min-minutes / --bucket-cv-chuuha
  // belong to the legacy rule and are rejected without --bucket-rule legacy
  if (flags['--bucket-rule'] != null) {
    const r = String(flags['--bucket-rule']).trim().toLowerCase();
    if (!CM.BUCKET_RULES.includes(r)) fail(`无效 --bucket-rule 值 "${flags['--bucket-rule']}" (可选: time = 按修理时间计桶（默认）, legacy = 旧规则：中破/大破计桶)`);
    out.bucketRule = r;
  }
  const legacy = out.bucketRule === 'legacy';
  // --bucket-min-minutes 0 (the old default = off) is accepted under the time rule and ignored
  const bmmOn = flags['--bucket-min-minutes'] != null && toDec(flags['--bucket-min-minutes']) !== 0;
  if (!legacy && (bmmOn || flags['--bucket-cv-chuuha'])) {
    const which = [bmmOn ? '--bucket-min-minutes' : null, flags['--bucket-cv-chuuha'] ? '--bucket-cv-chuuha' : null].filter(Boolean).join(' / ');
    fail(`${which} 只用于旧桶规则（中破/大破计桶）。默认已改为按修理时间计桶（修理 ≥${CM.DEFAULT_BUCKET_MINUTES} 分用桶，不到的折合几分之一桶，可用 --bucket-minutes / --bucket-curve 调整）；如需旧规则请加上 --bucket-rule legacy`);
  }
  if (flags['--bucket-minutes'] != null) {
    if (legacy) fail('--bucket-minutes 只用于按时间计桶规则（默认），不能与 --bucket-rule legacy 同时使用（旧规则请用 --bucket-min-minutes）');
    const v = toDec(flags['--bucket-minutes']);
    if (!Number.isFinite(v) || v < 0 || v > CM.BUCKET_MINUTES_MAX) fail(`无效 --bucket-minutes 值 "${flags['--bucket-minutes']}" (需为 0~${CM.BUCKET_MINUTES_MAX} 的分钟数；0 = 所有受损舰都用桶)`);
    out.bucketMinutes = v;
  }
  // Wave 96b: --bucket-curve a,b,c -- a natural repair (< T minutes) costs a bucket fraction, a / b / c at T/6, T/2, 5T/6
  // (default 0.05,0.3,0.8), straight between; linear = the straight line, as with --repair-min-cost
  if (flags['--bucket-curve'] != null) {
    if (legacy) fail('--bucket-curve 只用于按时间计桶规则（默认），不能与 --bucket-rule legacy 同时使用');
    const pc = CM.parseBucketCurve(String(flags['--bucket-curve']));
    if (pc.error || pc.value === undefined) fail(`无效 --bucket-curve 值 "${flags['--bucket-curve']}" (应为 linear（按分钟直线计价）或三个 0~1 的折合桶数，依次为阈值的 1/6、1/2、5/6 处，不递减，如默认 ${CM.DEFAULT_BUCKET_CURVE.join(',')})`);
    out.bucketCurve = pc.value;
  }
  if (Array.isArray(out.bucketCurve) && flags['--repair-min-cost'] != null) fail('--repair-min-cost（按分钟直线计价）与 --bucket-curve（折合桶数曲线）不能同时指定；给了 --repair-min-cost 时自然入渠按分钟计价（--bucket-curve linear 可以）');
  if (flags['--bucket-min-minutes'] != null) {
    const v = toDec(flags['--bucket-min-minutes']);
    if (!Number.isFinite(v) || v < 0 || v > 1440) fail(`无效 --bucket-min-minutes 值 "${flags['--bucket-min-minutes']}" (需为 0~1440 的分钟数)`);
    out.bucketMinMinutes = v;
  }
  if (flags['--bucket-cv-chuuha']) out.bucketCvChuuha = true;
  return out;
}

// Print the cost-model lines (nothing for the default model) + rule hints; returns the resolved cost options.
function printCostModel(costFields, port, bucketCost, repairMinuteCost) {
  let co;
  try {
    // Wave 37: bucketCost / repairMinuteCost decide the time rule's price per natural-repair minute
    co = CM.resolveCostOptions({ ...costFields, ...(bucketCost != null ? { bucketCost } : {}), ...(repairMinuteCost != null ? { repairMinuteCost } : {}) }, port);
  } catch (err) {
    fail(err && err.message ? err.message : String(err));
  }
  const bc = bucketCost != null ? bucketCost : DEFAULT_BUCKET_COST;
  const rmc = repairMinuteCost != null ? repairMinuteCost : DEFAULT_REPAIR_MINUTE_COST;
  for (const line of CM.describeCostModel(co.info, { repairMinuteCost: rmc })) console.log(line);
  if (co.rule === 'time') {
    if (co.hint) console.log(`⚠️ 提示: ${co.hint}`);
    return co;
  }
  if (!(co.bucketMinMinutes > 0)) console.log(CM.describeLegacyRule(co, { repairMinuteCost: rmc })); // Wave 37: legacy rule banner
  if (costFields.bucketCvChuuha && !(co.bucketMinMinutes > 0)) {
    console.log('⚠️ 提示: --bucket-cv-chuuha 仅在 --bucket-min-minutes > 0 时有意义（阈值为 0 时所有中破都计桶），本次无影响。');
  }
  if (co.bucketMinMinutes > 0 && co.bucketMinMinutes * rmc > bc) {
    const x = Math.round(co.bucketMinMinutes * rmc * 100) / 100;
    console.log(`⚠️ 提示: 中破自然入渠上限 ${co.bucketMinMinutes} 分 × ${rmc}/分 = ${x} > 桶价 ${bc}，长时间泡澡在成本里比用桶还贵，建议降低阈值或调整 --repair-min-cost。`);
  }
  return co;
}

const sgn = (x) => ((x ?? 0) >= 0 ? '+' : '');
// --compare-sparkle line of one TOP entry (Wave 27)
// (Wave 61b: noKill = transport map -> the kill-rate part is left out)
function formatSparkleLine(idx, sc, noKill = false) {
  const r = (k, label) => {
    const o = sc[k];
    if (!o) return null;
    const ci = o.ci95Pct != null ? ` ±${o.ci95Pct}` : '';
    const z = o.z != null && k === 'bossS' ? `, z=${o.z}` : '';
    return `${label} ${o.low}%→${o.high}% (${sgn(o.deltaPct)}${o.deltaPct}pp${ci}${z})`;
  };
  const parts = [r('bossS', 'Boss S'), noKill ? null : r('bossFlagKill', '斩杀'), r('retreat', '劝退')].filter(Boolean);
  if (sc.buckets) parts.push(`场均桶 ${sc.buckets.low}→${sc.buckets.high} (${sgn(sc.buckets.delta)}${sc.buckets.delta})`);
  if (sc.costPerBossS) parts.push(`每S综合 ${sc.costPerBossS.low ?? '-'}→${sc.costPerBossS.high ?? '-'}${sc.costPerBossS.delta != null ? ` (${sgn(sc.costPerBossS.delta)}${sc.costPerBossS.delta})` : ''}`);
  // Wave 31: target count + cost per target unit (only with metric targets)
  for (const [k, label, unit, cpl] of [['targetNodeWins', `目标节点${cliNodeNoun}`, '次', `每次${cliNodeNoun}`], ['targetKills', '目标击沉', '艘', '每艘']]) {
    const t = sc[k];
    if (!t) continue;
    parts.push(`${label} ${OBJ.fmtCount(t.low)}→${OBJ.fmtCount(t.high)} ${unit} (${sgn(t.delta)}${OBJ.fmtCount(t.delta)} ±${OBJ.fmtCount(t.ci95)}, z=${t.z}) | ${cpl}综合 ${OBJ.fmtCostPer(t.costPerLow)}→${OBJ.fmtCostPer(t.costPerHigh)}`);
  }
  const fromC = sc.optimizedCond;
  const toC = sc.optimizedCond === sc.condLow ? sc.condHigh : sc.condLow;
  return `✨ 刷闪对照 #${idx}（同一种子 ${sc.trials} 场，方案不变，士气 ${fromC}→${toC}；本次寻优士气=${sc.optimizedCond}）: ${parts.join(' | ')}`;
}

const formName = (f) => (FORMATIONS[f] ? FORMATIONS[f].name : String(f));
// Ship special attack line: the optimizer's plan (extra.specialAttack) and/or the simulated trigger statistics
// (res.specialAttacks); nothing is printed for fleets without a touch-capable order.
function formatSpecialAttackLine(res, extra = {}) {
  const plan = extra.specialAttack || null;
  const st = res.specialAttacks || null;
  if (!plan && !st) return null;
  const parts = [];
  if (plan) {
    const need = plan.formations.map(formName).join('或');
    if (plan.bossOk == null) {
      parts.push(`${plan.label}（需${need}；本图没有 Boss 战，${plan.routeOk ? '道中阵形满足，会在道中发动' : '道中阵形不满足，不会发动'}）`);
    } else if (plan.bossOk) {
      parts.push(`${plan.label}（需${need}；Boss ${formName(plan.bossFormation)}已满足，单回合发动率约 ${plan.rate}%${plan.routeOk ? '；道中阵形也满足，可能在道中提前用掉' : ''}）`);
    } else if (plan.enRouteOnly) { // §92-1: a planned en-route touch (the hotspot plan), not a warning
      parts.push(`「${plan.label}」计划在道中 ${plan.activeNodes.join('/')} 点（${need}）发动，单回合发动率约 ${plan.rate}%；Boss ${formName(plan.bossFormation)}`);
    } else {
      parts.push(`排序满足 ${plan.label}，但 Boss 阵形为${formName(plan.bossFormation)}（需${need}）${plan.routeOk ? '，只会在道中发动' : '，不会发动'}`);
    }
  }
  if (st) {
    const sim = [];
    if (st.touchRate > 0) sim.push(`每次出击发动 ${st.touchRate}%（Boss 处 ${st.touchAtBossRate}%，道中 ${st.touchBeforeBossRate}%）`);
    if (st.kongouPerSortie > 0) sim.push(`金刚型夜战突击 场均 ${st.kongouPerSortie} 次（Boss 处 ${st.kongouAtBossPerSortie} 次）`);
    if (st.subSuppliesPerSortie > 0) sim.push(`潜水艦隊攻撃 发动出击 ${st.subFleetRate}%，场均消耗潜水艦補給物資 ${st.subSuppliesPerSortie} 个`);
    if (sim.length) parts.push(`模拟: ${sim.join('；')}`);
  }
  return `⚔️ 特殊攻击: ${parts.join(' | ')}`;
}

// Wave 28 (Phase C): per-node line and mean-kill line (C1). Nodes sorted by letter, boss marked ★, nodes reached in < 0.5%
// of the sorties folded into "其他 n 点"; the kill line lists the stypes that were sunk plus the fixed AP / SS / CV groups.
const fmtPct = (x) => (x >= 10 ? String(Math.round(x)) : x >= 1 ? String(Number(x.toFixed(1))) : String(Number(x.toFixed(2))));
function formatNodeStatsLine(res) {
  const ns = res.nodeStats;
  if (!ns || !Object.keys(ns).length) return null;
  const shown = [];
  let other = 0;
  for (const [n, v] of Object.entries(ns)) {
    if (v.reach < 0.5) { other++; continue; }
    // Wave 52: non-battle reach targets (e.g. 7-4 O) have no rank: "O 65/-/-"
    shown.push(v.nonBattle ? `${n} ${fmtPct(v.reach)}/-/-` : `${n}${v.boss ? '★' : ''} ${fmtPct(v.reach)}/${fmtPct(v.s)}/${fmtPct(v.a)}`);
  }
  if (!shown.length && !other) return null;
  return `节点(到达/S/A+%): ${shown.join(' · ')}${other ? `${shown.length ? ' · ' : ''}其他 ${other} 点` : ''}`;
}
const KILL_GROUP_STYPES = new Set([15, 13, 14, 7, 11, 18]);
function formatKillView(v) {
  const parts = [];
  for (const [st, x] of Object.entries(v.byStype || {})) {
    if (KILL_GROUP_STYPES.has(Number(st)) || !(x > 0)) continue;
    parts.push(`${STYPE_ZH[st] || '#' + st}${x.toFixed(2)}`);
  }
  parts.push(`补给${v.AP ? v.AP.toFixed(2) : '0'}`, `潜艇${v.SS ? v.SS.toFixed(2) : '0'}`, `空母${v.CV ? v.CV.toFixed(2) : '0'}`);
  return parts.join(' ');
}
function formatKillsLine(res) {
  const k = res.kills;
  if (!k || !(k.all.total > 0)) return null;
  const segs = [`道中 ${formatKillView(k.route)}`];
  if (k.boss.total > 0) segs.push(`Boss ${formatKillView(k.boss)}`);
  return `场均击沉: ${segs.join(' | ')}`;
}
// Target lines (only with metric targets): node wins and/or target kills per sortie
function formatTargetLines(res, bossNode) {
  const tm = res.targetMetrics;
  if (!tm) return [];
  const lines = [];
  if (tm.nodeWins) {
    // Wave 52: reach targets (minRank 'reach', shown 到达): "目标节点到达(O): 场均 0.65 次/出击" (rank-only specs unchanged)
    const noun = OBJ.nodeTargetNoun(tm.spec);
    const spec = tm.spec.nodes.map((t) => `${t.node}${t.minRank !== 'S' && noun !== '到达' ? ':' + OBJ.rankText(t.minRank) : ''}`).join(',');
    const rk = [...new Set(tm.spec.nodes.map((t) => t.minRank))].join('/');
    const per = Object.entries(tm.nodeWins.byNode || {}).map(([n, x]) => `${n}${n === bossNode ? '★' : ''} ${OBJ.fmtCount(x)}`).join(' · ');
    const head = noun === '胜' ? `目标节点胜(${spec} ${rk}胜)` : `目标节点${noun}(${spec})`;
    lines.push(`${head}: 场均 ${OBJ.fmtCount(tm.nodeWins.mean)} 次/出击 ±${OBJ.fmtCount(tm.nodeWins.ci95)}${per ? ` (${per})` : ''}${costPerTag(tm.nodeWins, `每次${noun}`)}`);
  }
  if (tm.kills) {
    lines.push(`目标击沉(${OBJ.stypeListText(tm.spec.stypes)}${tm.spec.scope !== 'all' ? (tm.spec.scope === 'route' ? '·仅道中' : '·仅Boss') : ''}): 场均 ${OBJ.fmtCount(tm.kills.mean)} 艘/出击 ±${OBJ.fmtCount(tm.kills.ci95)} (道中 ${OBJ.fmtCount(tm.kills.route)} · Boss ${OBJ.fmtCount(tm.kills.boss)})${costPerTag(tm.kills, '每艘')}`);
  }
  return lines;
}
// Wave 31: " | 每次胜综合 812.4 [95%CI 790.1–835.0]" (composite cost per target unit; omitted when undefined)
// Wave 61b: costPerTpClear comparisons show the expected sorties to clear instead of the count (gauge clears per sortie)
const tpCountPart = (v, z) => `期望清空出击 #1 ${v.top1ExpectedSorties ?? '∞'} → 本方案 ${v.expectedSorties ?? '∞'} 次 (z=${z ?? '-'})`;
function costPerTag(x, label) {
  if (!x || x.costPer == null) return '';
  const ci = Array.isArray(x.costPerCI95) ? ` [95%CI ${OBJ.fmtCostPer(x.costPerCI95[0])}–${OBJ.fmtCostPer(x.costPerCI95[1])}]` : '';
  return ` | ${label}综合 ${OBJ.fmtCostPer(x.costPer)}${ci}`;
}
// Wave 31: count delta text ("+0.12 次 ± 0.05")
function countDeltaText(delta, ci95, objective) {
  const u = OBJ.countBaseOf(objective) === 'kills' || objective === 'kills' ? '艘' : '次';
  return `${(delta ?? 0) >= 0 ? '+' : ''}${OBJ.fmtCount(delta)} ${u} ± ${OBJ.fmtCount(ci95)}`;
}
// Wave 52: noun of this run's node targets (胜 / 到达 / 胜或到达; set by opt from its metric targets) and the cost-per label
let cliNodeNoun = '胜';
const cpLabel = (o) => (cliNodeNoun !== '胜' && OBJ.countBaseOf(o) === 'nodeS' ? `每次目标${cliNodeNoun}` : (OBJ.COST_PER_LABEL[o] || '每单位'));
// Wave 31: cost-per-target-unit delta text ("每次目标胜 -12.3 ± 4.0 (z=2.1)")
function costPerDeltaText(objective, delta, ci95, z) {
  return `${cpLabel(objective)}综合 ${delta != null ? `${delta >= 0 ? '+' : ''}${OBJ.fmtCostPer(delta)}` : '-'}${ci95 != null ? ` ± ${OBJ.fmtCostPer(ci95)}` : ''} (z=${z ?? '-'})`;
}

function printResult(title, res, extra = {}) {
  console.log(`\n==================== ${title} ====================`);
  const weightTag = formatCompWeightTag(res);
  console.log(`制空: ${res.fleetSummary.airPower} | 航速: ${res.fleetSummary.speed} | 33式索敌(Cn1/4): ${res.fleetSummary.los.cn1} / ${res.fleetSummary.los.cn4} | Boss制空: ${formatBossAirText(res)} | 敌编成: ${weightTag}`);
  if (res.empiricalCompNotice) {
    console.log(`⚠️ 权重提示: ${res.empiricalCompNotice}`);
  }
  if (res.formationNotice) console.log(`⚠️ 阵形提示: ${res.formationNotice}`);
  if (res.effectiveFormations && res.effectiveFormations.text) {
    // Wave 42: formations the engine actually fought with on the visited nodes (pure-sub auto 单横, fleet-size rules, overrides)
    console.log(`阵形: ${res.effectiveFormations.text}`);
  } else if (extra.formation != null) {
    const nf =Object.entries(extra.nodeFormations || {}).filter(([, f]) => f && f !== extra.formation).map(([n, f]) => `${n}:${formName(f)}`);
    console.log(`阵形: 默认${formName(extra.formation)}${nf.length ? ' | ' + nf.join(' ') : ''}`);
  }
  if (res.routeChoices) console.log(`能動分岐(选路): ${Object.entries(res.routeChoices).map(([n, o]) => `${n}→${o}`).join(' ')}`);
  const saLine = formatSpecialAttackLine(res, extra);
  if (saLine) console.log(saLine);
  // Wave 51: 洋上補給 used before the boss (only when some trial used it)
  if (res.underwayReplenishment) console.log(`⛽ 洋上補給: ${res.underwayReplenishment.rate}% 的出击在 Boss 前使用，场均消耗 ${res.underwayReplenishment.itemsPerSortie} 个（补给量计入油弹消耗）`);
  if (res.unsupportedBoss) {
    // Phase L (addendum A5 / design §3.6): boss battle not simulated -> rank rates are null
    console.log(`Boss到达率: ${res.rates.bossReach}% ${formatWilsonCI(res, 'bossReach')} | Boss S/A胜率${res.transport ? '' : '、斩杀率'}: 不可用`);
    if (res.unsupportedWarning) console.log(`⚠️ ${res.unsupportedWarning}`);
  } else {
    // (Wave 61b: a transport gauge is not depleted by sinking the boss flagship -> no kill rate on transport maps)
    console.log(`Boss到达率: ${res.rates.bossReach}% ${formatWilsonCI(res, 'bossReach')} | Boss S胜率: ${res.rates.bossS}% ${formatWilsonCI(res, 'bossS')} (进Boss后S: ${res.rates.bossSGivenReach}%)${res.rates.bossDayS == null ? '' : ` | 昼战S（每次出击） ${res.rates.bossDayS}%`} | A胜+: ${res.rates.bossA}% ${formatWilsonCI(res, 'bossA')}${res.transport ? '' : ` | 斩杀率: ${res.rates.bossFlagKill}% ${formatWilsonCI(res, 'bossFlagKill')}`}`);
  }
  for (const l of formatTransportLines(res)) console.log(l); // Wave 61 (transport gauge only)
  const w = res.avgCost.costWeights || { bucketCost: DEFAULT_BUCKET_COST, repairMinuteCost: DEFAULT_REPAIR_MINUTE_COST };
  const cCi = Array.isArray(res.avgCost.costPerBossSCI95) ? ` [95%CI ${res.avgCost.costPerBossSCI95[0]}–${res.avgCost.costPerBossSCI95[1]}]` : '';
  // Wave 27: non-default resource weights are always shown next to the cost (cost per S is not comparable across weights)
  const rwTag = w.resourceWeights ? `,权=${CM.formatWeightsShort(w.resourceWeights, '/')}` : '';
  // Wave 37: time rule (costWeights.bucketRule 'time') shows the threshold; results without the key use the legacy rule
  // (tag unchanged; the legacy rule is named in the cost-model banner)
  // (Wave 96b: the natural-repair curve -- natural repair in bucket fractions, given at T/6, T/2, 5T/6)
  const curveTag = (T, p) => `${[T / 6, T / 2, (T * 5) / 6].map((t) => Math.round(t * 100) / 100).join('/')}分=${p.join('/')}桶`;
  const wTag = w.bucketRule === 'time'
    ? (Array.isArray(w.bucketCurve)
      ? `桶=${w.bucketCost}(修理≥${w.bucketMinutes}分),修=折合桶(${curveTag(w.bucketMinutes, w.bucketCurve)})`
      : `桶=${w.bucketCost}(修理>${w.bucketMinutes}分),修=${w.repairMinuteCost != null ? `${Math.round(w.repairMinuteCost * 100) / 100}/分(≤${w.bucketMinutes}分)` : '-'}`)
    : `桶=${w.bucketCost},修=${w.repairMinuteCost}/分`;
  console.log(`劝退率: ${res.rates.retreat}% | 沟率: ${res.rates.offRoute}% | 场均资源: 油${res.avgCost.fuel} 弹${res.avgCost.ammo} 钢${res.avgCost.steel} 铝${res.avgCost.bauxite} (资源${res.avgCost.resourceCost} / 综合含桶${res.avgCost.compositeCost ?? res.avgCost.resourceCost} [${wTag}${rwTag}] / 每S综合${res.avgCost.costPerBossS ?? '-'}${cCi})`);
  if (res.avgCost.resourceGain && res.avgCost.resourceGain.totalValue > 0) {
    const g = res.avgCost.resourceGain;
    console.log(`资源点收益: 油+${g.fuel} 弹+${g.ammo} 钢+${g.steel} 铝+${g.bauxite} (折合${g.totalValue}) | 净综合成本: ${res.avgCost.netCompositeCost}`);
  }
  const bb = res.avgCost.bucketBreakdown;
  if (bb && bb.rule === 'time') {
    // Wave 37: time rule breakdown (buckets by damage state; natural repair <= T minutes priced per minute)
    // (Wave 96(b): the natural-repair curve -- bucket fractions of the natural repairs, and buckets + fractions)
    const cv = Array.isArray(bb.curvePoints);
    const perMin = cv ? `折合 ${bb.naturalBuckets} 桶 = ${bb.naturalCost}`
      : bb.perMinute != null ? `×${Math.round(bb.perMinute * 100) / 100}/分 = ${bb.naturalCost}` : '';
    const cmp = cv ? '≥' : '>';
    const natCmp = cv ? '<' : '≤';
    if (cv) console.log(`场均折合桶: ${bb.bucketsEquiv} (用桶 ${res.avgCost.buckets} + 自然入渠折合 ${bb.naturalBuckets}；${CM.curvePointsText(bb.thresholdMinutes, bb.curvePoints)}，其间直线插值，修理 ${bb.thresholdMinutes} 分及以上算 1 桶)`);
    console.log(`场均桶耗: ${res.avgCost.buckets} (修理${cmp}${bb.thresholdMinutes}分用桶：大破 ${bb.taiha} + 中破 ${bb.chuuha} + 小破 ${bb.shouhai}；每BossS桶耗: ${res.avgCost.bucketsPerBossS ?? '-'}) | 自然入渠(${natCmp}${bb.thresholdMinutes}分): 场均 ${bb.naturalShips} 艘 / ${bb.naturalMinutes}分${perMin ? ` (${perMin})` : ''} | 用桶省下修理: ${bb.bucketedMinutes}分 | 场均修理: ${res.avgCost.repairMinutes}分`);
  } else if (bb) {
    console.log(`场均桶耗: ${res.avgCost.buckets} (大破 ${bb.taiha} + 中破≥${bb.thresholdMinutes}分${bb.cvChuuha ? '/空母中破' : ''} ${bb.chuuha}；每BossS桶耗: ${res.avgCost.bucketsPerBossS ?? '-'}) | 中破自然入渠: 场均 ${bb.naturalChuuha} 艘 / ${bb.naturalChuuhaMinutes}分 | 未用桶修理合计: ${bb.unbucketedRepairMinutes}分 | 场均修理: ${res.avgCost.repairMinutes}分`);
  } else {
    console.log(`场均桶耗: ${res.avgCost.buckets} (每BossS桶耗: ${res.avgCost.bucketsPerBossS ?? '-'}) | 场均修理: ${res.avgCost.repairMinutes}分`);
  }
  // Wave 28 (Phase C): target lines (only with metric targets), node line, kill line
  for (const line of formatTargetLines(res, extra.bossNode)) console.log(line);
  const nodeLine = formatNodeStatsLine(res);
  if (nodeLine) console.log(nodeLine);
  const killLine = formatKillsLine(res);
  if (killLine) console.log(killLine);
  if (res.rates.anySunk > 0) {
    console.log(`⚠️ 轰沉率: ${res.rates.anySunk}% (场均沉船 ${res.rates.avgSunkShips} 艘) | 各舰沉船率: ${res.fleetSummary.ships.filter((s) => s.sunkRate > 0).map((s) => `${s.slot}.${s.name}(${s.sunkRate}%)`).join(' | ')}`);
  }
  if (extra.reportedFromTiebreak) {
    // audit18 P3-3: Pass B reversal -> third-seed tie-break; both compared entries are reported from the tie-break sample
    const tb = extra.reorderedByTiebreak;
    console.log(tb && tb.kind === 'bossSTieBreak' // Wave 54: S-dominance challenger of the bossA objective
      ? `🔁 已按加赛样本重排：原 #${tb.challengerRank} 的 A胜与原 #1 持平（非劣），S胜在独立复验中显著更高；加赛（第三种子 ${tb.tiebreakTrials} 场）S胜 ${tb.bossS.top1}% → ${tb.bossS.challenger}%，A胜 Δ=${tb.deltaPct >= 0 ? '+' : ''}${tb.deltaPct}% ± ${tb.ci95Pct}% 后升为 #1；本方案数值来自加赛样本`
      : tb
      ? `🔁 已按加赛样本重排：原 #${tb.challengerRank} 在独立复验中显著领先原 #1，加赛（第三种子 ${tb.tiebreakTrials} 场）Δ=${tb.kind === 'costCount' ? `${costPerDeltaText(tb.metric, tb.deltaCostPer, tb.ci95CostPer, tb.costPerZ)} | 计数 ${countDeltaText(tb.delta, tb.ci95, tb.metric)} (目标数 z=${tb.zCount ?? '-'})` : tb.kind === 'count' ? `${tb.delta >= 0 ? '+' : ''}${OBJ.fmtCount(tb.delta)} 次 ± ${OBJ.fmtCount(tb.ci95)}` : `${tb.deltaPct >= 0 ? '+' : ''}${tb.deltaPct}% ± ${tb.ci95Pct}%`}${tb.kind === 'costCount' ? '' : ` (z=${tb.z})`} 后升为 #1；本方案数值来自加赛样本`
      : '🔁 已按加赛样本重排：本方案为被加赛胜者取代的原 #1，数值来自加赛（第三种子）样本');
  }
  if (extra.vsTop1 && extra.vsTop1.kind === 'costCount' && !extra.vsTop1.tied && !extra.vsTop1.better) {
    // Wave 31 (review P3-5b): neither tied nor better (count differs significantly / infeasible / costlier): show both numbers
    const vt = extra.vsTop1;
    console.log(`ℹ️ 与 #1 对比: ${costPerDeltaText(vt.metric, vt.deltaCostPer, vt.ci95CostPer, vt.z)} | ${vt.metric === 'costPerTpClear' ? tpCountPart(vt, vt.zCount) : `计数 ${countDeltaText(vt.delta, vt.ci95, vt.metric)} (z=${vt.zCount ?? '-'})`}${vt.feasible === false ? (vt.metric === 'costPerTpClear' ? '（超过期望清空出击上限或从未运输成功）' : '（低于最低目标速率）') : ''}`);
  }
  if (extra.vsTop1 && (extra.vsTop1.tied || extra.vsTop1.better)) {
    const vt = extra.vsTop1;
    const sg = (x) => ((x ?? 0) >= 0 ? '+' : '');
    // costPerS (Wave 19 P2-25): delta/CI/z describe cost per S (z > 0 = cheaper than #1); S-rate diff lives in deltaSPct/ci95SPct/zS
    const diffText = vt.metric === 'costPerS'
      ? `每S ${vt.deltaCostPerS != null ? sg(vt.deltaCostPerS) + vt.deltaCostPerS : '-'} ± ${vt.ci95CostPerS ?? '-'} 95%CI, z=${vt.z ?? '-'} | S率 ${sg(vt.deltaSPct)}${vt.deltaSPct}% ± ${vt.ci95SPct}%`
      : vt.kind === 'costCount' // Wave 31: cost per target unit (z > 0 = cheaper than #1); count diff delta / ci95
        ? `${costPerDeltaText(vt.metric, vt.deltaCostPer, vt.ci95CostPer, vt.z)} | ${vt.metric === 'costPerTpClear' ? tpCountPart(vt, vt.zCount) : `计数 ${countDeltaText(vt.delta, vt.ci95, vt.metric)} (z=${vt.zCount ?? '-'})`}`
      : vt.kind === 'count'
        ? `${sg(vt.delta)}${OBJ.fmtCount(vt.delta)} ${vt.metric === 'kills' ? '艘' : '次'} ± ${OBJ.fmtCount(vt.ci95)} 95%CI, z=${vt.z}`
      : vt.metric === 'tpScore' // Wave 61: transport objective -> expected sorties to clear (the rate is clears per 100 sorties)
        ? `期望清空出击 #1 ${vt.top1ExpectedSorties ?? '-'} → 本方案 ${vt.expectedSorties ?? '-'} 次 (每百次出击清空次数 ${sg(vt.deltaPct)}${vt.deltaPct} ± ${vt.ci95Pct}, z=${vt.z})`
        : `${sg(vt.deltaPct)}${vt.deltaPct}% ± ${vt.ci95Pct}% 95%CI, z=${vt.z}`;
    if (vt.tied) {
      console.log(`≈ 与 #1 统计上无显著差异 (${diffText})，可按资源/练度自选`);
    } else {
      console.log(`⬆️ 独立复验中显著优于 #1 (${diffText})：排名沿用排序样本以避免赢家诅咒，实际可能比 #1 更好，可考虑选用`);
    }
  }
  if (extra.vsBaseline) {
    const vb = extra.vsBaseline;
    const unreachTag = vb.baselineUnreachable ? ' [基线0%到达]' : '';
    if (vb.kind === 'costCount' && vb.metric === 'costPerTpClear') {
      // Wave 61b: clear cost of the transport gauge vs the template baseline (paired 1-DoF linearized z > 0 = cheaper to clear)
      const sv = vb.sortieCostSaving;
      console.log(`相对模板基线成本 (${vb.baselineLabel}, 清空期望综合成本=${OBJ.fmtCostPer(vb.baselineCostPer)}${unreachTag}): ${costPerDeltaText(vb.metric, vb.deltaCostPer, vb.ci95CostPer, vb.z)} | 期望清空出击 基线 ${vb.baselineExpectedSorties ?? '∞'} → 本方案 ${vb.expectedSorties ?? '∞'} 次 | 单次节省 ${sv != null ? sgn(sv) + sv + ' ± ' + vb.sortieCostCi95 : '-'} (配对 z=${vb.sortieCostZ ?? '-'}) | Boss S率 ${sgn(vb.deltaSPct)}${vb.deltaSPct}%`);
    } else if (vb.kind === 'costCount') {
      // Wave 31: cost-count objective vs the template baseline (cost per target unit, paired 1-DoF linearized z > 0 = cheaper)
      const unit = OBJ.COUNT_UNIT[vb.metric] || '次/出击';
      const sv = vb.sortieCostSaving;
      console.log(`相对模板基线成本 (${vb.baselineLabel}, ${cpLabel(vb.metric)}=${OBJ.fmtCostPer(vb.baselineCostPer)}): ${costPerDeltaText(vb.metric, vb.deltaCostPer, vb.ci95CostPer, vb.z)} | 单次节省 ${sv != null ? sgn(sv) + sv + ' ± ' + vb.sortieCostCi95 : '-'} (配对 z=${vb.sortieCostZ ?? '-'}) | 计数 ${countDeltaText(vb.delta, vb.ci95, vb.metric)} (基线 ${OBJ.fmtCount(vb.baselineValue)} ${unit}, z=${vb.zCount ?? '-'}) | Boss S率 ${sgn(vb.deltaSPct)}${vb.deltaSPct}%`);
    } else if (vb.kind === 'count') {
      const unit = vb.metric === 'kills' ? '艘/出击' : '次/出击';
      console.log(`相对模板基线 (${vb.baselineLabel}, ${OBJ.fmtCount(vb.baselineValue)} ${unit}): ${(vb.delta ?? 0) >= 0 ? '+' : ''}${OBJ.fmtCount(vb.delta)} ${unit} ± ${OBJ.fmtCount(vb.ci95)} (配对 z=${vb.z}) | Boss S率 ${(vb.deltaSPct ?? 0) >= 0 ? '+' : ''}${vb.deltaSPct}%`);
    } else if (vb.metric === 'costPerS') {
      const cSign = (vb.deltaCostPerS ?? 0) >= 0 ? '+' : '';
      const sv = vb.sortieCostSaving != null ? vb.sortieCostSaving : (vb.sortieCostDelta != null ? -vb.sortieCostDelta : null);
      const svSign = (sv ?? 0) >= 0 ? '+' : '';
      const zSign = (vb.sortieCostZ ?? 0) >= 0 ? '+' : '';
      console.log(`相对模板基线成本 (${vb.baselineLabel}, 每S=${vb.baselineCostPerS ?? '-'}${unreachTag}): 每S ${vb.deltaCostPerS != null ? cSign + vb.deltaCostPerS : '-'}${vb.ci95CostPerS != null ? ' ± ' + vb.ci95CostPerS : ''} (z=${vb.z ?? '-'}) | 单次节省 ${sv != null ? svSign + sv + ' ± ' + vb.sortieCostCi95 : '-'} (配对 z=${vb.sortieCostZ != null ? zSign + vb.sortieCostZ : '-'}) | S率 ${(vb.deltaSPct ?? 0) >= 0 ? '+' : ''}${vb.deltaSPct}% ± ${vb.ci95SPct}% (z=${vb.zS})`);
    } else if (vb.metric === 'tpScore') {
      // Wave 61: transport objective -> expected sorties to clear the TP left (the paired z is on 1 / E[N])
      console.log(`相对模板基线 (${vb.baselineLabel}, 期望清空出击 ${vb.baselineExpectedSorties ?? '∞'} 次${unreachTag}): 本方案 ${vb.expectedSorties ?? '∞'} 次 (每百次出击清空次数 ${vb.deltaPct >= 0 ? '+' : ''}${vb.deltaPct} ± ${vb.ci95Pct}, 配对 z=${vb.z})`);
    } else {
      console.log(`相对模板基线 (${vb.baselineLabel}, ${vb.baselineRate}%${unreachTag}): ${vb.deltaPct >= 0 ? '+' : ''}${vb.deltaPct}% ± ${vb.ci95Pct}% 95%CI (配对 z=${vb.z})`);
    }
  }
  if (extra.moves && extra.moves.length) {
    console.log(`局部微调: ${extra.moves.join(' → ')}`);
  }
  if (extra.warnings && extra.warnings.length) {
    for (const warn of extra.warnings) console.log(`⚠️ 提示: ${warn}`);
  }
  if (res.retreatByNode.length) {
    console.log('劝退点分布:', res.retreatByNode.map((x) => `${x.node}:${x.rate}%`).join(' | '));
  }
  console.log('大破率(各舰):', res.fleetSummary.ships.map((s) => `${s.slot}.${s.name}(${s.taihaRate}%)`).join(' | '));
  console.log('主要路线:', res.topPaths.slice(0, 4).map((p) => `${p.path}(${p.rate}%)`).join(' | '));
  // Phase L (design §6.1): LBAS block, only when the result carries `lbas` (LBAS on)
  if (res.lbas) for (const line of LIO.formatLbasLines(res.lbas)) console.log(line);
}

// Strict numeric parsing: plain decimal digits only (rejects ' ', '0x10', '1e3', '+5', '') BEFORE Number() coercion
function toInt(raw) {
  const str = String(raw == null ? '' : raw);
  return /^\d+$/.test(str) ? Number(str) : NaN;
}
function toDec(raw) {
  const str = String(raw == null ? '' : raw);
  return /^(?:\d+(?:\.\d*)?|\.\d+)$/.test(str) ? Number(str) : NaN;
}

// Wave 26: fixed roster / task constraint summary lines of an optimizer result (global stats or template top.stats)
function printPhaseAStats(stats, rawSkeletons) {
  const fr = stats && stats.fixedRoster;
  if (fr) {
    const src = fr.source === 'fleet' ? `第${fr.fleetNo}舰队` : '指定舰名';
    console.log(`🔒 固定阵容(${src}${fr.lockOrder ? '，锁定站位' : ''})：跳过选船，只寻优配装/空母格位/${fr.lockOrder ? '' : '站位/'}分点阵型`);
    const c = fr.current;
    if (c) {
      if (c.kind === 'costCount') {
        // Wave 31: #1 - current loadout, cost per target unit (negative = #1 cheaper; z > 0 = #1 cheaper) and the count
        console.log(`相对当前配装: 成本 ${OBJ.fmtCostPer(c.costPer)}→${OBJ.fmtCostPer(c.top1CostPer)} (${c.top1DeltaCostPer != null ? sgn(c.top1DeltaCostPer) + OBJ.fmtCostPer(c.top1DeltaCostPer) : '-'}${c.ci95CostPer != null ? ' ± ' + OBJ.fmtCostPer(c.ci95CostPer) : ''}, z=${c.costPerZ ?? '-'}) | 计数 ${c.top1Delta >= 0 ? '+' : ''}${OBJ.fmtCount(c.top1Delta)} ± ${OBJ.fmtCount(c.ci95)} (配对 z=${c.z})｜当前配装 ${c.metric} ${OBJ.fmtCount(c.value)}/出击（${c.trials} 场，报告种子）`);
      } else if (c.kind === 'count') {
        console.log(`相对当前配装: ${c.top1Delta >= 0 ? '+' : ''}${OBJ.fmtCount(c.top1Delta)} ± ${OBJ.fmtCount(c.ci95)} 95%CI (配对 z=${c.z})｜当前配装 ${c.metric} ${OBJ.fmtCount(c.value)}/出击（${c.trials} 场，报告种子）`);
      } else {
        const sg = c.top1DeltaPct >= 0 ? '+' : '';
        console.log(`相对当前配装: ${sg}${c.top1DeltaPct}% ± ${c.ci95Pct}% 95%CI (配对 z=${c.z})｜当前配装 ${c.metric} ${c.rates[c.metric]}%（${c.trials} 场，报告种子）`);
      }
      if (c.notice) console.log(`⚠️ 提示: ${c.notice}`);
    }
  }
  const tc = stats && stats.taskConstraints;
  if (tc) {
    const raw = rawSkeletons != null && !tc.fixed ? `  可行骨架 ${rawSkeletons}` : '';
    console.log(`📋 任务约束: ${tc.text}${raw}${tc.dpFallback ? '（约束状态过多，已回退为逐个过滤：骨架截断时可能漏掉可行编成）' : ''}${tc.droppedAtStage4 ? `（第 4 阶段剔除 ${tc.droppedAtStage4} 个不满足约束的候选）` : ''}`);
    for (const l of tc.minLvExempt || []) console.log(`ℹ️ ${l}`); // Wave 65: named ships admitted below minLv
  }
}

function fail(msg) {
  console.error(`错误: ${msg}`);
  process.exit(1);
}

// Wave 28: --night-nodes H,I -> validated en-route battle nodes (the boss already follows --no-night)
function parseNightNodes(raw, mapDef) {
  const list = String(raw).split(/[,，\s]+/).map((x) => x.trim().toUpperCase()).filter(Boolean);
  if (!list.length) throw new Error('--night-nodes 不能为空（例: H,I）');
  return OBJ.checkNightNodes(list, mapDef);
}
// Wave 28: gear line of one plan ("渔具: 探照灯×2 声呐(主动)×2 … | 爆雷×0"), only with equipment rules or a preset
function formatGearLine(shipsOut, rules, presetInfo) {
  if (!rules && !presetInfo) return null;
  const fish = presetInfo ? PRESETS.fishGearCats(presetInfo.preset) : null;
  const ships = ER.shipsFromOutput(shipsOut);
  const cats = (fish || ER.FISH_DEFAULT).filter((c) => ER.CATS[c]);
  const counts = ER.gearCounts(ships, [...cats, 'DC'], fish);
  const fishParts = cats.filter((c) => counts[c] && counts[c].n > 0).map((c) => `${counts[c].label}×${counts[c].n}`);
  const fishTotal = ER.gearCounts(ships, ['FISH'], fish).FISH.n;
  return `${presetInfo ? '渔具' : '装备类别'}: ${fishParts.length ? fishParts.join(' ') : '无'}（合计 ${fishTotal}）| 爆雷×${counts.DC.n}`;
}

// Wave 27: closing note of --compare-sparkle (or the skip reason)
function printSparkleFooter(top, skipped) {
  if (skipped) console.log(`⚠️ 刷闪对照已跳过：${skipped}${skipped === '剩余时间预算不足' ? '（可增大 --budget 或减少 --trials）' : ''}`);
  else if ((top || []).some((x) => x.sparkleCompare)) console.log('ℹ️ 刷闪对照只换士气、不重新寻优；按另一士气重新寻优的方案可能更好。');
}

function printUsage() {
  console.log('Usage:（全局安装后可用 brainoff 代替 node src/cli.js）');
  console.log('  node src/cli.js sim <mapId> [fleetNum=1] [trials=3000 (1~100000；HTTP /api/sim 为 100~10000)]');
  console.log('      [--hq <1..120>] [--phase pre|final|post|all] [--gauge-left N] [--tp-left N] [--assume-hq-sub]');
  console.log('      [--form 1..6] [--boss-form 1..6] [--node-form C=4,D=3] [--no-night] [--no-retreat]');
  console.log('      [--no-empirical] [--cond 0..100] [--current-hp]');
  console.log('      [--bucket-cost 300] [--repair-min-cost 每分价(改为按分钟直线计价)] [--seed 123] [--strong-maelstrom-prob 0.25]');
  console.log('      [--comp-asof <ISO时间(无时区按UTC)|毫秒时间戳>] [--comp-source auto|live|seed] [--comp-model smooth|window]');
  console.log('      [--fuel-w 1] [--ammo-w 1] [--steel-w 1] [--baux-w 3] [--auto-resource-weights]');
  console.log('      [--bucket-minutes 60] [--bucket-curve 0.05,0.3,0.8|linear] [--bucket-rule time|legacy] [--bucket-min-minutes 0 --bucket-cv-chuuha (仅 legacy)]');
  console.log('      [--route-choice A=D,C=D (能動分岐/玩家选路点；缺省按海域默认路线)]');
  console.log('      [--sub-supplies 0..99 (潜水艦補給物資库存；>0 时潜水母舰旗舰+潜艇编成可发动潜水艦隊攻撃，每发动一战消耗 1 个；缺省 0=不发动)]');
  console.log('  node src/cli.js opt <mapId> [--global] [--hq <1..120>] [--phase pre|final|post|all] [--gauge-left N] [--tp-left N]');
  console.log('      [--flag CL,DD] [--include Ranger] [--obj bossS|bossA|bossFlagKill|costPerS|nodeS|kills|costPerNodeS|costPerKill|tp|costPerTpClear] [--min-s 80]');
  console.log('      [--per-cost] [--min-rate 0.1] [--max-sorties K (仅 costPerTpClear)]');
  console.log('  sim 与 opt 的参数不完全相同：--form / --boss-form / --node-form / --no-night / --no-retreat / --current-hp / --sub-supplies 仅 sim；');
  console.log('    --trials 仅 opt（sim 的场次是第 3 个位置参数）；opt 的阵形与夜战由寻优器决定。');
  console.log('  --node-form C=4,D=3 （sim）指定节点阵形（1~6，同 HTTP nodeFormations）；--boss-form 在 Boss 点优先');
  console.log('      [--min-lv 10] [--trials 100..6000 (全局默认3000/模板默认2000)] [--seed 42]');
  console.log('      [--cond 49] [--sparkle] [--use-snapshot-cond] [--healthy]');
  console.log('      [--no-exp | --include-exp] [--no-dock | --include-dock]');
  console.log('      [--no-empirical] [--assume-hq-sub]');
  console.log('      [--bucket-cost 300] [--repair-min-cost 每分价(改为按分钟直线计价)] [--strong-maelstrom-prob 0.25]');
  console.log('      [--comp-asof <ISO时间(无时区按UTC)|毫秒时间戳>] [--comp-source auto|live|seed] [--comp-model smooth|window]');
  console.log('      [--fuel-w 1] [--ammo-w 1] [--steel-w 1] [--baux-w 3] [--auto-resource-weights]');
  console.log('      [--bucket-minutes 60] [--bucket-curve 0.05,0.3,0.8|linear] [--bucket-rule time|legacy] [--bucket-min-minutes 0 --bucket-cv-chuuha (仅 legacy)]');
  console.log('      [--compare-sparkle] [--pareto] [--pareto-gap 5]');
  console.log('      [--route-choice A=D,C=D (固定能動分岐；全局模式会搜索未固定且可优化的分岐)]');
  console.log('  --gauge-left N 剩余击沉数（sim / opt；有击沉血条的海域，1~血条次数）：1 = 最终形态(final)，≥2 = 磨血(pre)；未给 --phase 时自动设定阶段，');
  console.log('    给了则须一致。有按剩余次数实测编成的海域（6-5）按该次数的编成与基地空袭模拟，其余海域只决定阶段。');
  console.log('  --tp-left N 剩余运输量 TP（sim / opt；运输血条海域，1~TP 总量，如 5-6 第一段 280）：只决定「期望清空出击次数 / 清空成本」的起点，');
  console.log('    不改变敌编成与阶段（不可与 --phase post / all 同用）。--obj tp = 运输条期望出击次数最少（按揚陆点 TP 与 Boss S / A 胜运输，');
  console.log('    自动给运输装备：大发 8 / 桶 5 / 内火艇 2 / 粮食 1；综合成本为并列时的次级比较），仅运输血条海域可用，自动使用全局寻优。');
  console.log('  经验编成权重默认实时读取本地 poi 战斗记录 (增量缓存)；--comp-asof 只纳入该时间(含)之前的出击以复现结果；');
  console.log('    --comp-asof 时间按 UTC 解释：2026-11-20 = 该日 23:59:59.999 UTC，2026-11-20T12:00 = 12:00 UTC；');
  console.log('    也可写带时区的 ISO (如 2026-11-20T21:00+09:00) 或毫秒时间戳 (≥1e11；8 位日期数字 / 秒时间戳会被拒绝)；');
  console.log('  --comp-source seed 强制使用内置种子表；环境变量 KC_COMP_ASOF / KC_COMP_SOURCE / KC_COMP_MODEL / KC_CACHE_DIR 可设默认值。');
  console.log('    仅全局模式 (--global 或 --obj costPerS) 生效，模板模式会忽略并提示:');
  console.log('      [--budget 0.2..60 (搜索强度, 默认6.5; 全局寻优默认按 CPU 核数同时做 1~3 遍独立搜索, 各自收敛并精确终选, 取最好的; 有独立显卡时约 20 秒~2 分钟, 只用 CPU 时约 30 秒~5 分钟)] [--allow-vanguard] [--allow-damcon]');
  console.log('      [--max-wall 秒 (墙钟上限；不给时做到收敛，只设安全上限 600 秒 × max(1, budget/6.5)，较慢的电脑按实测速度放宽、最多 1800 秒 × 同一倍数；2~3600，0 = 不设上限；超过 115 秒或 0 仅命令行可用)]');
  console.log('    --healthy 仅用未入渠/未远征/非中大破舰，与 --include-exp / --include-dock 互斥');
  console.log('  --keep-ex-slot 保留港区补强增设现有装备（不参与联合分配；默认：已开的补强增设与主格一起分配，现有增设装备可被替换/挪用）');
  console.log('  --workers 0..64 全局寻优的工作线程数（路线普查、自动配装；默认 min(12, CPU核数-2)；0/1 = 单线程；只影响速度）。模拟由内核计算：环境变量 KCSIM_BACKEND=cpu 强制用 CPU，KCSIM_THREADS=N 设 CPU 线程数，KC_MULTI_START=1~4 设同时搜索的遍数');
  console.log('  --s-guard 【仅全局模式, --obj bossA】S 胜率非劣约束：每一步被接受时，配对 S 胜差的单侧 95% 下界须 ≥ -2pp（默认关闭：bossA 只看 A 胜，S 只在 A 打平时比较）');
  console.log('    模板模式忽略并提示（与 HTTP sGuard 列入 ignoredOptions 一致）；全局模式下目标不是 bossA 时报错');
  console.log('  --stage3 greedy|race|both 全局寻优第 3 阶段微调方式（默认 both：贪心与赛跑+组合确认都跑，第 4 阶段择优；costPerS 缺省 greedy，可用 --stage3 race/both 显式启用）');
  console.log('  资源成本口径（sim 与 opt 均可用）:');
  console.log('    --fuel-w/--ammo-w/--steel-w/--baux-w 四资单位价值（默认 1/1/1/3 = 自然回复速度的倒数；只给部分时其余取默认）');
  console.log('    --auto-resource-weights 按快照库存相对软上限 (750+250×HQ) 自动定权：基础1/1/1/3 × √(软上限/库存)，单项倍率先限制在0.25~4倍再几何平均归一（归一后最终倍率约0.125~8倍）');
  console.log('    桶规则（默认 time）：每艘存活受损舰修理时间 ≥T 分（--bucket-minutes，默认 60，0~1440；0 = 受损都用桶）用 1 桶（--bucket-cost）；');
  console.log('      <T 分自然入渠，折合几分之一桶：--bucket-curve a,b,c 为阈值 1/6、1/2、5/6 处的折合桶数（0~1，不递减），');
  console.log('      其间直线插值、到 T 分正好 1 桶；默认 0.05,0.3,0.8 = 10 分 0.05 桶、30 分 0.3 桶、50 分 0.8 桶；小破/中破/大破同规则');
  console.log('      --bucket-curve linear 或指定 --repair-min-cost：改为按分钟直线计价（修理 >T 分用桶，≤T 分每分 --repair-min-cost，默认 桶价/T）');
  console.log('    --bucket-rule legacy 旧规则：存活中破/大破各 1 桶，小破修理按 --repair-min-cost（默认 1.5/分）计价；');
  console.log('      仅旧规则可用 --bucket-min-minutes N（中破且修理 < N 分不计桶）与 --bucket-cv-chuuha（正规/轻空母中破总计桶）');
  console.log('    --compare-sparkle 寻优后用同一种子把 TOP3 按另一士气(49↔85)复跑，打印刷闪收益');
  console.log('    --pareto 【仅全局】在第4阶段候选中找 S 率不低于 #1 −5pp（--pareto-gap）且每S综合成本最低的方案');
  console.log('  固定阵容 / 排除 / 任务约束（模板与全局模式均可用）:');
  console.log('      [--fix-fleet 1..4 | --ships 名1,名2,...] [--lock-order] [--exclude 名1,名2]');
  console.log('      [--min-ships 1..6] [--max-ships 1..6] [--require-stype "DD>=4,BBV=2,CV/CVL<=1"]');
  console.log('      [--require-group "阳炎|不知火|黑潮>=2" (可重复)] [--require-flag-ship 名1,名2]');
  console.log('  --fix-fleet / --ships 固定出击阵容，只寻优配装/空母格位/站位/分点阵型；固定舰豁免 --min-lv/远征/入渠/--healthy 过滤（会提示）');
  console.log('  --lock-order 锁定旗舰与站位顺序（需配合 --fix-fleet / --ships）');
  console.log('  --exclude 从候选中排除舰娘（排除该舰的所有副本；只排除舰娘，其装备仍可被其他舰使用）');
  console.log('  舰名解析（--ships / --exclude / --require-group / --require-flag-ship）：按舰娘身份（改造链）匹配，先精确匹配当前名与改造链各名称');
  console.log('    （如 响 = Верный、雪风 = 丹阳、大鲸 = 龙凤），无精确匹配才按名称包含匹配；匹配到多艘不同舰娘时报错，请写全名');
  console.log('  --require-stype 舰种代码: DE DD CL CLT CA CAV CVL BB FBB BBV CV CVB SS SSV AV LHA AR AS CT AO，别名 CVALL(CV+CVL+CVB) CVBIG(CV+CVB) BBALL(FBB+BB+BBV) DDE(DD+DE)；');
  console.log('    "/" 与 "+" 表示合计（如 DD+DE>=4、CV/CVL<=1）；--require-group 含 | 与 >，需加引号');
  console.log('  节点 / 击沉目标与装备规则（Wave 28）:');
  console.log('    --obj nodeS --target-nodes H,I,J:A,L   指定节点达到评价（缺省 S；:A = A 胜也计；* = 全部战斗点）的场均次数');
  console.log('      非战斗点（资源/空白/停靠点，如 7-4 O）计到达次数；战斗点写 J:到达（或 J:reach）= 只要到达就计（任务「到达 X 点」）');
  console.log('    --obj kills --target-stype AP|SS|CV|<舰种编号,...> [--kill-scope all|route|boss]   场均击沉指定舰种数');
  console.log('      nodeS / kills 自动使用全局模式（模板仅作基线）；sim 也接受 --target-nodes / --target-stype 打印目标行');
  console.log('    --obj costPerNodeS | costPerKill（或 nodeS / kills 加 --per-cost）   每次目标节点胜 / 每艘目标击沉的综合资源成本最低');
  console.log('      [--min-rate 0.1]  最低目标速率（次或艘/出击，默认 0.1；低于它先提高目标计数，相当于 costPerS 的 --min-s）');
  console.log('      --per-cost: bossS→costPerS、nodeS→costPerNodeS、kills→costPerKill、tp→costPerTpClear（--preset sanma --per-cost = 每次渔点胜成本）');
  console.log('    --obj costPerTpClear（= --obj tp --per-cost；仅运输血条海域，自动全局）   清空剩余 TP 的期望综合成本（期望出击次数 × 场均综合成本）最低');
  console.log('      [--max-sorties K]  期望清空出击次数上限（超过视为不可行；不可与 --min-s / --min-rate 同用）');
  console.log('    --ban-equip DC,#226,t15,装备名   禁用装备（类别: ' + ER.CAT_NAMES.join(' ') + '）');
  console.log('    --require-equip "LIGHT>=2,ASONAR>=2,FISH>=6@spread"   必带装备（@spread = 至少 min(N,舰数) 艘各带 1 件）');
  console.log('    --preset sanma[:2026] [--fish-gear N[@spread]] [--allow-dc] [--sanma-a-rank wiki|zh]   秋刀鱼预设（sim / opt）：');
  console.log('      目标 = 本图渔点 S 胜次数（A 胜可掉的点按 A），默认禁用爆雷（不违规，但加速渔场衰竭），--fish-gear N = --require-equip FISH>=N');
  console.log('    --night-nodes H,I   这些道中节点也进夜战（sim / opt；渔点追 S 用；1-6 的 D / F / L、5-2 的 I 这类航空战点也可以，空袭点没有夜战）');
  console.log('  node src/cli.js pvp [fleetNum=1] [trials=5000] (--enemy "名@Lv[装备,...],..." | --enemy-json 文件 | --enemy-log latest|文件名)');
  console.log('      [--form 1..6] [--enemy-form auto|1..6] [--night on|off|both] [--full-hp] [--cond 49|snapshot] [--seed N]');
  console.log('    单场演习：不会真正沉没、对手满血/熟练度0/士气49、不发动损管、敌阵型按演习规则自动决定');
  console.log('  基地航空队（sim / opt；仅 6-4 / 6-5 / 7-4 等声明了陆航的海域；默认关闭）:');
  console.log('    --lbas port   使用港区快照中该海域的基地航空队（按基地顺序取「出撃」基地；防空基地只用于 6-5 基地空袭）');
  console.log('    --lbas "<机体>[,<机体>...] [@ 节点[,节点]]"   手动指定一个航空队（可重复 --lbas，或用 ; 分隔，按出击顺序）；');
  console.log('      机体 = 日文/中文全名（唯一的部分匹配也可）或 #装备id，后缀 ★n（改修）、熟练n / 熟練n / alvN（熟练度 0~7）、*n（机数）；');
  console.log('      「空」= 空中队；1 个目标 = 两波集中同一节点；缺省目标 = Boss（够不到时取半径内最远的战斗点）；');
  console.log('      机体从仓库 + 基地中挑选（不含出击舰队的装备；未写 ★/熟练 时取最好的一件），数量不足报错');
  console.log('      例: --lbas "一式戦 隼II型(64戦隊), 一式陸攻(野中隊), 銀河★4, 二式陸上偵察機 @ N"');
  console.log('    --lbas auto   【仅 opt】寻优器用仓库 + 基地机体自动编成并选择目标；--lbas off = 关闭');
  console.log('    --lbas-file spec.json（HTTP lbas 对象格式）  --lbas-targets N,M[;J,K]（各队目标，一组 = 所有队）');
  console.log('    --lbas-raid auto|on|off（6-5 基地空袭）  --lbas-cond fresh|asIs（陆航士气: 满状态 / 按快照）');
  console.log('    --lbas-count full|asIs（机数: 满编 / 按快照；--current-hp 时缺省 asIs）  --lbas-defense port|none|"<机体,...>"（手动模式防空基地）');
  console.log('    --lbas-virtual 允许港区没有的虚拟机体（缺省 熟练7，结果标注虚拟）  --lbas-release 【仅 opt】允许舰娘使用当前在基地中的机体');
  console.log('  node src/cli.js lbas [mapId]   显示快照中的基地航空队：半径（计算值 vs 游戏值）、出击 / 防空制空、该海域可达节点');
  console.log('  支援舰队（sim；仅第 5 海域 5-1～5-6；默认关闭）:');
  console.log('    --support-node fleet:N | ships:<rosterId 或舰名,...> | off   道中（前卫）支援：非 Boss 的战斗点（开幕夜战点只来炮击 / 雷击支援，航空战点只来航空支援，空袭点不来）；N = 2~4（第 1 舰队不能派远征）');
  console.log('    --support-boss fleet:N | ships:... | off   决战支援：只在 Boss 点；舰队按港区现状（远征 / 入渠中的舰只提示），需至少 2 艘驱逐');
  console.log('    --support-cond none|flag|all|snapshot   刷闪假设（缺省 道中 all = 全闪 91%，决战 flag = 旗舰闪 100%）；');
  console.log('      --support-node-cond / --support-boss-cond 分别覆盖；snapshot = 按快照实时士气');
  console.log('    --support-file spec.json   HTTP support 对象格式（手动编成与配装: { node: { ships: [{ rosterId, equips }] }, boss: { fleet: 4 } }）');
  console.log('  支援舰队寻优（opt；第 5 海域）: --support auto|node|boss|both   自动用本队用剩的舰船与装备编成支援（每个候选方案都随之重配，不撞船不撞装备）；');
  console.log('      auto = 道中 + 决战都自动编成，最后对 #1 比较 无 / 仅道中 / 仅决战 / 双支援（成本目标另比轻量支援）并给出推荐');
  console.log('    --support-node / --support-boss auto|fleet:N|ships:...|off   分路指定（如 --support-node auto --support-boss fleet:4）；--support-type auto|shelling|aerial|asw');
  console.log('    --support-cond / --support-node-cond / --support-boss-cond none|flag|all|snapshot   刷闪假设（缺省 道中全闪、决战旗舰闪）；--support-file spec.json');
  console.log('  POI 一键筛选与快捷工具:');
  console.log('    --push-plan | --append-plan [--push-rank N（仅 opt）] [--push-fleet 1..4] [--plan-title 标题]   推送（替换或追加）方案到 POI 一键筛选与出击阵型提示');
  console.log('      [--push-node-fleet 2..4|auto] [--push-boss-fleet 2..4|auto]   方案带支援舰队时，本队与支援作为同一组方案一起推送：fleet:N 的支援默认回到第 N 舰队，其余默认选本队以外、优先不在远征的空闲舰队；三者须在不同舰队');
  console.log('      方案带上寻优/模拟实际使用的阵形（默认 + 各点）、分歧与 Boss 夜战设定；追加时同一海域同一舰队（按舰娘）更新原方案，');
  console.log('      不同舰队追加为新方案；给了 --plan-title 则按「标题 + 海域」识别同一方案');
  console.log('    node src/cli.js plan [show|use N|remove N|clear]                  查看、切换、删除或清空当前 POI 方案集');
  console.log('    node src/cli.js server [port]                启动本地 Web UI 模拟器 (http://127.0.0.1:port)；端口: 参数 > BRAINOFF_PORT > PORT > 3456');
  console.log('    node src/cli.js install-skill [claude|gemini|codex|all] [--dir <path>]   安装/更新 AI Skill (SKILL.md)');
  console.log('    node src/cli.js qual-reset                   删掉本机的显卡核对集，并用现在的港区舰队重新生成（平时每个内核版本只自动生成一次）');
}

const GLOBAL_ONLY_FLAGS = ['--budget', '--allow-vanguard', '--allow-damcon', '--stage3', '--pareto', '--pareto-gap', '--max-wall', '--s-guard'];

// Wave 62: POI push options are checked BEFORE the simulation / search (the --push-rank upper bound needs the TOP and is still
// checked after the run); push options without --push-plan / --append-plan get a hint instead of being ignored silently, and
// --append-plan onto an unreadable plan.json stops here instead of after a long run.
function parsePushFlags(flags) {
  const push = !!(flags['--push-plan'] || flags['--append-plan']);
  const append = !!flags['--append-plan'];
  let rank = null;
  let fleet = null;
  if (flags['--push-rank'] != null) {
    rank = toInt(flags['--push-rank']);
    if (!Number.isInteger(rank) || rank < 1) fail(`无效 --push-rank 值 "${flags['--push-rank']}" (需为 ≥1 的整数，上限为寻优返回的方案数)`);
  }
  if (flags['--push-fleet'] != null) {
    fleet = toInt(flags['--push-fleet']);
    if (!Number.isInteger(fleet) || fleet < 1 || fleet > 4) fail(`无效 --push-fleet 值 "${flags['--push-fleet']}" (需为 1~4)`);
  }
  // Wave 104 M3: fleet slots of the pushed support plans (2..4 or auto; default: a fleet:N support goes back to N, the others to
  // a free fleet -- planBridge.pickSupportFleetSlots)
  const slots = {};
  for (const [k, flag] of [['node', '--push-node-fleet'], ['boss', '--push-boss-fleet']]) {
    if (flags[flag] == null) continue;
    try {
      const v = PB.parseFleetSlot(flags[flag], flag);
      slots[k] = v && v.n != null ? v.n : 'auto';
    } catch (err) {
      fail(err.message || String(err));
    }
  }
  let title = null;
  if (flags['--plan-title'] != null) {
    title = String(flags['--plan-title']).trim();
    if (!title) fail('无效 --plan-title 值（不能为空）');
  }
  if (!push) {
    const given = ['--push-rank', '--push-fleet', '--plan-title', '--push-node-fleet', '--push-boss-fleet'].filter((k) => flags[k] != null);
    if (given.length) console.log(`⚠️ 提示: ${given.join(' / ')} 只在 --push-plan / --append-plan 时有意义，本次不会推送方案。`);
  } else if (append) {
    try { PB.readPoiPlan(); } catch (err) { fail(err.message || String(err)); }
  }
  return { push, append, rank, fleet, title, slots };
}
// Wave 104 M3: the main plan alone, or the main plan + its supports as one group (planBridge.buildSupportBundle)
function writePlanWithSupports(planObj, supports, port, push, what) {
  const has = supports && (supports.node || supports.boss);
  if (!has && Object.keys(push.slots || {}).length) console.log('⚠️ 提示: --push-node-fleet / --push-boss-fleet 只在方案带支援舰队时有意义，本次只推送本队。');
  let bundle = { plans: [planObj], activeIndex: 0, notes: [] };
  if (has) {
    try {
      bundle = PB.buildSupportBundle(planObj, supports, port, push.slots || {});
    } catch (err) {
      fail(err.message || String(err));
    }
  }
  const written = PB.writePoiPlan(bundle.plans.length > 1 ? bundle : planObj, null, { append: push.append });
  printPlanWritten(written, what);
  for (const l of SIO.pushedGroupLines(bundle)) console.log(l);
}
function printPlanWritten(written, what) {
  console.log(`\n已${what} POI 一键筛选 (当前共 ${written.plans.length} 套，激活 #${written.activeIndex + 1}): ${written.path}`);
  if (written.backupPath) console.log(`⚠️ 原方案文件已损坏（不是有效的 JSON），已备份至 ${written.backupPath} 后覆盖写入`);
}
// opt --push-plan / --append-plan (template and global). The plan's boss night = what both optimizers simulated
// (nightOnBoss = !isPureASWMap, e.g. false on 1-5; Wave 62: it used to default to true); formations = item.formation /
// item.nodeFormations overlaid with the per-node effective formations (PB.extractOptFormations).
function pushOptTop(mapId, mapDef, top, optPush, constraints, port) {
  const pr = optPush.rank != null ? optPush.rank : 1;
  if (pr > top.length) fail(`无效 --push-rank 值 "${pr}" (当前可选: 1~${top.length})`);
  const planObj = PB.buildPlanFromOptItem(mapId, top[pr - 1], {
    fleetIndex: optPush.fleet != null ? optPush.fleet : 1,
    title: optPush.title,
    nightNodes: constraints.nightNodes,
    bossNode: OBJ.bossNodeOf(mapDef),
    nightOnBoss: !detectMapCombatTraits(mapDef).isPureASWMap,
  });
  const item = top[pr - 1];
  writePlanWithSupports(planObj, SIO.pushSupportsFromOptItem(item), port, optPush, `${optPush.append ? '追加' : '推送'}方案 #${pr} 到`);
  const rec = top[0] && top[0].supportCompare && top[0].supportCompare.recommended;
  if (pr === 1 && rec && item.support && SIO.recommendDiffersFromItem(item, rec)) {
    console.log(`ℹ️ 有无支援对比推荐「${rec.label}」；推送的是本方案寻优时的支援（${item.support.fleets.map((x) => x.kindLabel).join(' + ')}），按推荐只出部分支援时可在 POI 方案列表删去多余的支援方案。`);
  }
}

// Wave 62: sim --node-form "C=4,D=3" (HTTP nodeFormations): node letters of this map, formations 1..6
function parseNodeFormFlag(raw, mapDef) {
  const out = {};
  const parts = String(raw).split(/[,，]+/).map((x) => x.trim()).filter(Boolean);
  if (!parts.length) fail('无效 --node-form 参数：不能为空（格式: C=4,D=3）');
  for (const part of parts) {
    const m = /^([A-Za-z][A-Za-z0-9]*)\s*[=:]\s*(\d+)$/.exec(part);
    if (!m) fail(`无效 --node-form 项 "${part}"（格式: 节点=阵形编号，如 C=4,D=3）`);
    const node = m[1].toUpperCase();
    const f = Number(m[2]);
    if (!Object.prototype.hasOwnProperty.call(mapDef.nodes, node)) fail(`--node-form: ${mapDef.id} 没有节点 ${node}`);
    if (!Number.isInteger(f) || f < 1 || f > 6) fail(`--node-form: ${node} 的阵形编号 "${m[2]}" 无效 (需为 1~6)`);
    if (Object.prototype.hasOwnProperty.call(out, node)) fail(`--node-form: 节点 ${node} 重复`);
    out[node] = f;
  }
  return out;
}

// Phase D3: map-level caveats declared by a map module (mapDef.mapWarnings, e.g. 7-4: no LBAS / no map damage bonuses)
// Phase L: effectiveMapWarnings drops the "LBAS not configured" caveat when LBAS is on (same list as before otherwise)
function printMapWarnings(mapDef, opts = {}) {
  for (const w of ((opts.lbasConfigured ? LIO.effectiveWarnings(mapDef, opts) : effectiveMapWarnings(mapDef, opts)) || [])) console.log(`⚠️ 海域提示: ${w}`);
}
// Phase L (D30 / addendum P3): LBAS hint only when the map supports LBAS, the port has a base in its area and LBAS is off
function printLbasHint(mapDef, port, kind, lbasOn) {
  if (lbasOn) return;
  const h = LIO.lbasHintText(mapDef, port, kind);
  if (h) console.log(`ℹ️ ${h}`);
}

function getValidMap(mapId) {
  if (typeof mapId !== 'string' || !Object.prototype.hasOwnProperty.call(MAPS, mapId)) {
    fail(`未知海域 "${mapId}"。支持的海域: ${Object.keys(MAPS).join(', ')}`);
  }
  return MAPS[mapId];
}

// Strict tokenizer: consumes --flag value pairs before collecting positionals, and rejects unknown flags cleanly (P1-4 + P2)
function parseCliTokens(tokens, valueFlags, boolFlags, cmdName) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok.startsWith('-')) {
      const eqIdx = tok.indexOf('=');
      const name = eqIdx >= 0 ? tok.slice(0, eqIdx) : tok;
      const hasInlineVal = eqIdx >= 0;
      const inlineVal = hasInlineVal ? tok.slice(eqIdx + 1) : null;

      if (valueFlags.has(name)) {
        if (hasInlineVal) {
          if (inlineVal === '') fail(`选项 ${name} 缺少参数值`);
          flags[name] = REPEATABLE_FLAGS.has(name) ? [...(flags[name] || []), inlineVal] : inlineVal;
        } else {
          if (i + 1 >= tokens.length || tokens[i + 1].startsWith('--')) {
            fail(`选项 ${name} 缺少参数值`);
          }
          const val = tokens[++i];
          flags[name] = REPEATABLE_FLAGS.has(name) ? [...(flags[name] || []), val] : val;
        }
      } else if (boolFlags.has(name)) {
        if (hasInlineVal) fail(`开关选项 ${name} 不接受参数值`);
        flags[name] = true;
      } else {
        fail(`${cmdName} 不支持选项 "${name}"。请运行 brainoff --help（或 node src/cli.js --help）查看可用参数。`);
      }
    } else {
      positionals.push(tok);
    }
  }
  return { positionals, flags };
}

// Wave 28 (Phase C, C5b): node src/cli.js pvp [fleetNum=1] [trials=5000] (--enemy … | --enemy-json f | --enemy-log latest|file)
// Block 9 B: the GPU qualification set, built once per kernel version from the user's port before the first simulation
function ensureQualSetCli(port) {
  const KS = require('./sim/kernelSim');
  if (!KS.autoQualSetAllowed()) return;
  try {
    const r = KS.ensureQualSet(port);
    if (r.status === 'built') console.error(`[kcsim] 已用港区舰队生成显卡核对集: ${r.batches} 批 / ${r.loadouts} 个配装 (${r.ms}ms，每个内核版本只生成一次)`);
  } catch (e) {
    console.error(`[kcsim] 显卡核对集生成失败（显卡照自检结果使用，核显不用）: ${e && e.message}`);
  }
}

function runPvpCli(tokens) {
  const { positionals, flags } = parseCliTokens(tokens, PVP_VALUE_FLAGS, PVP_BOOL_FLAGS, 'pvp');
  if (positionals.length > 2) fail(`pvp 存在多余的位置参数: ${positionals.slice(2).join(' ')} (格式: pvp [fleetNum=1] [trials=5000])`);
  let port;
  try { port = loadPort(); } catch (err) { fail(err.message || String(err)); }
  ensureQualSetCli(port);
  const fleetNum = toInt(positionals[0] != null ? positionals[0] : '1');
  if (!port.fleets.length) fail('港区快照中没有舰队 (fleets) 信息。请在 poi 中返回母港刷新快照。');
  if (!Number.isInteger(fleetNum) || fleetNum < 1 || fleetNum > port.fleets.length) fail(`无效舰队编号 "${positionals[0]}" (当前港区可用舰队: 1~${port.fleets.length})`);
  const trials = toInt(positionals[1] != null ? positionals[1] : '5000');
  if (!Number.isInteger(trials) || trials < 1 || trials > 100000) fail(`无效模拟场次 "${positionals[1]}" (需为 1~100000 的整数)`);
  const srcN = ['--enemy', '--enemy-json', '--enemy-log'].filter((k) => flags[k] != null).length;
  if (srcN !== 1) fail('pvp 需要且只能指定一个对手来源: --enemy "名@Lv[装备,...],..." / --enemy-json 文件 / --enemy-log latest|文件名');
  let seed = null;
  if (flags['--seed'] != null) {
    seed = toInt(flags['--seed']);
    if (!Number.isInteger(seed) || seed < 0 || seed > 4294967295) fail(`无效随机种子 "${flags['--seed']}" (需为 0~4294967295 的整数)`);
  }
  let formation = 1;
  if (flags['--form'] != null) {
    formation = toInt(flags['--form']);
    if (!Number.isInteger(formation) || formation < 1 || formation > 6) fail(`无效 --form 值 "${flags['--form']}" (需为 1~6)`);
  }
  let enemyFormation = 'auto';
  if (flags['--enemy-form'] != null && flags['--enemy-form'] !== 'auto') {
    enemyFormation = toInt(flags['--enemy-form']);
    if (!Number.isInteger(enemyFormation) || enemyFormation < 1 || enemyFormation > 6) fail(`无效 --enemy-form 值 "${flags['--enemy-form']}" (auto 或 1~6)`);
  }
  const night = flags['--night'] != null ? flags['--night'] : 'both';
  if (!['on', 'off', 'both'].includes(night)) fail(`无效 --night 值 "${night}" (可选: on, off, both)`);
  let cond = null;
  if (flags['--cond'] != null && flags['--cond'] !== 'snapshot') {
    cond = toInt(flags['--cond']);
    if (!Number.isInteger(cond) || cond < 0 || cond > 100) fail(`无效 --cond 值 "${flags['--cond']}" (0~100 或 snapshot)`);
  }
  let enemy;
  let srcText;
  let logFormation = null;
  const warnings = [];
  try {
    if (flags['--enemy'] != null) {
      enemy = PVP.parseEnemySpec(flags['--enemy']);
      srcText = '命令行指定';
    } else if (flags['--enemy-json'] != null) {
      enemy = PVP.parseEnemyJson(flags['--enemy-json']);
      srcText = `JSON ${flags['--enemy-json']}`;
    } else {
      const lg = PVP.loadPracticeLog(flags['--enemy-log']);
      enemy = { defs: lg.defs, warnings: [] };
      logFormation = lg.formation;
      srcText = `poi 演习记录 ${lg.file}（${new Date(lg.time).toISOString().slice(0, 16).replace('T', ' ')} UTC）`;
      warnings.push('对手装备取自演习日志（日志没有改修值/增设/运，按★0、无增设、运=初始值计）');
    }
  } catch (err) { fail(err.message); }
  warnings.push(...enemy.warnings);
  const ships = (port.fleets[fleetNum - 1].shipRosterIds || []).map((id) => port.shipByRosterId.get(id)).filter(Boolean);
  if (!ships.length) fail(`第 ${fleetNum} 舰队为空，无法演习`);
  let r;
  try {
    r = PVP.runPvp(ships, enemy.defs, { trials, seed, formation, enemyFormation, night, fullHp: !!flags['--full-hp'], cond }); // (Block 9 B: on the native kernel)
  } catch (err) { fail(err.message); }
  const fName = (f) => (FORMATIONS[f] ? FORMATIONS[f].name : String(f));
  const oppText = r.opponents.map((o) => `${o.name} Lv${o.lv}`).join(' / ');
  console.log(`对手来源: ${srcText}`);
  for (const o of r.opponents) console.log(`  对手 ${o.name} Lv${o.lv} HP${o.maxHp}: [${o.equips.join(', ') || '无装备'}]`);
  console.log(`\n==================== 演习模拟: 第${fleetNum}舰队 vs ${oppText} (${r.trials}场, seed=${r.seed}, 我方${fName(r.allyFormation)} / 敌${fName(r.enemyFormation)}(${r.enemyFormationRule})) ====================`);
  if (logFormation) console.log(`演习记录中的阵型: 我方${fName(logFormation[0])} / 敌${fName(logFormation[1])}${logFormation[1] === r.enemyFormation ? '（与自动判定一致）' : '（与自动判定不同）'}`);
  if (r.formationNotice) console.log(`⚠️ 阵形提示: ${r.formationNotice}`);
  const rankLine = (x) => `S ${x.ranks.S}% [${x.sCi95[0]},${x.sCi95[1]}] | A ${x.ranks.A}% | B ${x.ranks.B}% | C ${x.ranks.C}% | D/E ${Number((x.ranks.D + x.ranks.E).toFixed(1))}% | 胜利(B+) ${x.winRate}%`;
  const main = r.withNight || r.dayOnly;
  if (r.dayOnly) console.log(`评价分布(不进夜战): ${rankLine(r.dayOnly)}`);
  if (r.withNight) console.log(`评价分布(进夜战): ${rankLine(r.withNight)}`);
  if (r.nightCompare) {
    console.log(`进夜战: S ${r.withNight.ranks.S}% (${r.nightCompare.deltaSPct >= 0 ? '+' : ''}${r.nightCompare.deltaSPct}pp ±${r.nightCompare.ci95SPct}, 配对 z=${r.nightCompare.z}；实际进入夜战 ${r.withNight.nightRate}%) | 不进夜战: S ${r.dayOnly.ranks.S}%（不进夜战的 S 胜 = 全员(未疲劳)闪）`);
  }
  console.log(`敌旗舰击沉判定率: ${main.enemyFlagSunk}% | 我方新增大破(含击沉判定)率: ${main.allyTaihaOrSunkJudged}%（开战前已大破的舰不计；演习不沉、不消耗损管: 损管发动 ${main.damconConsumed} 次）| 油弹消耗: 油${r.supplyCost.fuelPct}% 弹${r.supplyCost.ammoPctDay}%（进夜战弹 ${r.supplyCost.ammoPctNight}%）`);
  for (const w of warnings) console.log(`⚠️ ${w}`);
  console.log(`ℹ️ 假设: ${r.assumptions.join('；')}`);
  console.log(`ℹ️ 未模拟: ${r.notModelled.join('；')}`);
}

// Phase L (design §6.1 / §7.4 step 1): node src/cli.js lbas [mapId] -> parsed port bases (radius computed vs game value,
// sortie / defense fighter power) and, with a map id, the reachable nodes per base. First validation tool after the user
// unlocks LBAS (poi plugin claude-bridge v0.3.0 must be reloaded in poi to export planeInfo / distanceDetail).
function runLbasCli(tokens) {
  const { positionals } = parseCliTokens(tokens, new Set(), new Set(), 'lbas');
  if (positionals.length > 1) fail(`lbas 存在多余的位置参数: ${positionals.slice(1).join(' ')} (格式: lbas [mapId])`);
  const mapId = positionals[0];
  const mapDef = mapId != null ? getValidMap(mapId) : null;
  if (mapDef && !mapDef.lbas) fail(`${mapId} 不能使用基地航空队（可用海域: ${Object.keys(MAPS).filter((k) => MAPS[k].lbas).join(', ')}）`);
  let port;
  try { port = loadPort(); } catch (err) { fail(err.message || String(err)); }
  const all = port.airbase || [];
  if (!all.length) {
    // the plugin version is in the snapshot meta: only suggest updating/reloading it when the snapshot comes from < 0.3.0
    const pv = /(?:brainoff|claude-bridge)\s+(\d+)\.(\d+)/.exec(String((port.meta && port.meta.plugin) || ''));
    const pluginOk = !!pv && (Number(pv[1]) > 0 || Number(pv[2]) >= 3);
    console.log(pluginOk
      ? `港区快照中没有基地航空队数据（插件 ${port.meta.plugin} 已支持导出）：尚未解锁基地航空队，或解锁后还没在游戏中打开过基地航空队画面。`
      : '港区快照中没有基地航空队数据：需要「关闭大脑」(poi-plugin-brainoff) 插件并在游戏中打开一次基地航空队画面；或尚未解锁基地航空队。');
    return;
  }
  const bases = mapDef ? LIO.portBasesOfArea(port, mapDef.lbas.area) : all;
  const fmtV = [...new Set(all.map((b) => b.formatVersion).filter(Boolean))].join('/');
  console.log(`基地航空队（快照 ${(port.meta && port.meta.exportedAt) || '-'}${fmtV ? `，插件格式 ${fmtV}` : ''}）${mapDef ? ` · ${mapDef.id}（${mapDef.lbas.area} 区，可出击 ${mapDef.lbas.sortieSquadrons != null ? mapDef.lbas.sortieSquadrons : 1} 队${mapDef.lbas.raid ? '，有基地空袭' : ''}）` : ''}`);
  if (!bases.length) console.log(`⚠️ 港区快照中没有 ${mapDef.lbas.area} 区的基地航空队`);
  let sortieSeen = 0;
  for (const b of bases) {
    const s = LIO.summarizeBase(b);
    const d = s.distance || {};
    const game = d.total != null ? `${d.total}${d.base != null ? ` (${d.base}+${d.bonus})` : ''}` : '-';
    const ok = s.radiusMatchesGame == null ? '' : (s.radiusMatchesGame ? ' ✓' : ' ✗ 不一致（引擎或地图特殊规则问题，请反馈）');
    let role = '';
    if (mapDef) {
      if (Number(b.action) === 1) role = ++sortieSeen <= (mapDef.lbas.sortieSquadrons != null ? mapDef.lbas.sortieSquadrons : 1) ? ' → 出击' : ' → 超出可出击数（不出击）';
      else if (Number(b.action) === 2) role = mapDef.lbas.raid ? ' → 防空' : ' → 防空（本图无空袭）';
    }
    console.log(`\n${s.key} ${s.name} [${s.actionName || s.action}]${role} | 半径 计算 ${s.radius}${s.bonus ? ` (${s.rMin}+${s.bonus})` : ''}${s.rotorBlocked ? ' [旋翼机: 无延伸]' : ''} / 游戏 ${game}${ok} | 出击制空 ${s.fpSortie} | 防空制空 ${s.fpDefense}`);
    s.planes.forEach((p, i) => {
      if (!p) { console.log(`  ${i + 1}. 空`); return; }
      console.log(`  ${i + 1}. ${p.name}${p.lv ? ` ★${p.lv}` : ''}${p.alv ? ` 熟练${p.alv}` : ''} ${p.count}/${p.max} 半径${p.radius}${p.cond && p.cond !== 1 ? ` [${p.condName || p.cond}]` : ''}${Number(p.state) === 2 ? ' [配置转换中: 视为空]' : ''}`);
    });
    if (mapDef) {
      const ids = s.planes.filter((p) => p && p.count > 0 && Number(p.state) !== 2).map((p) => p.id);
      const nodes = LIO.reachableNodes(mapDef, s.radius, ids);
      const fmtN = (n) => `${n.node}(${n.need}${n.attackable ? '' : ' 非战斗'})`;
      console.log(`  ${mapDef.id} 可达: ${nodes.filter((n) => n.reachable).map(fmtN).join(' ') || '无'} | 不可达: ${nodes.filter((n) => !n.reachable).map(fmtN).join(' ') || '无'}`);
    }
  }
  for (const w of (port.warnings || []).filter((x) => x.includes('基地航空队'))) console.log(`⚠️ ${w}`);
}

function main() {
  const args = process.argv.slice(2);
  const cmd = args[0];

  if (!cmd || args.includes('-h') || args.includes('--help')) {
    printUsage();
    return;
  }
  if (cmd !== 'sim' && cmd !== 'opt' && cmd !== 'pvp' && cmd !== 'lbas' && cmd !== 'plan' && cmd !== 'server' && cmd !== 'install-skill' && cmd !== 'qual-reset') {
    fail(`未知命令 "${cmd}" (支持: sim, opt, pvp, lbas, plan, server, install-skill, qual-reset)。请运行 brainoff --help 查看用法。`);
  }
  if (cmd === 'qual-reset') {
    if (args.length > 1) fail(`qual-reset 不接受参数: ${args.slice(1).join(' ')}`);
    const KS = require('./sim/kernelSim');
    let port;
    try { port = loadPort(); } catch (err) { fail(err.message || String(err)); }
    const rm = KS.resetQualSet();
    console.log(rm.removed ? `已删除显卡核对集: ${rm.removed}` : '本机还没有当前内核版本的显卡核对集');
    const r = KS.ensureQualSet(port);
    if (r.status === 'built') console.log(`已用港区舰队重新生成: ${r.batches} 批 / ${r.loadouts} 个配装 / ${r.sorties} 场 (${r.ms}ms) → ${r.file}`);
    else console.log(`没有可用来生成的舰队（第 1~4 舰队都是空的或超过 6 艘），未生成。显卡照自检结果使用，核显不用。`);
    return;
  }
  if (cmd === 'install-skill') {
    const SI = require('./skillInstaller');
    const subArgs = args.slice(1);
    const dirIdx = subArgs.indexOf('--dir');
    if (dirIdx >= 0) {
      const customDir = subArgs[dirIdx + 1];
      if (!customDir || customDir.startsWith('-')) fail('选项 --dir 缺少目录路径');
      const targetFile = customDir.endsWith('.md') ? customDir : require('path').join(customDir, 'SKILL.md');
      const r = SI.installSkillToPath(targetFile);
      console.log(`已安装关闭大脑 (brainoff) Skill (v${r.version}) → ${r.filePath}${r.backedUpPath ? ` (原文件已备份至 ${r.backedUpPath})` : ''}`);
      return;
    }
    const target = subArgs[0] || 'status';
    if (target === 'status') {
      const list = SI.listSkillStatuses();
      console.log(`=== 关闭大脑 (brainoff) AI Skill 安装状态 (当前版本 v${SI.getPackageInfo().version}) ===`);
      for (const item of list) {
        const st = item.exists
          ? (item.managed
            ? (item.needsUpdate ? `已安装 v${item.installedVersion} (可更新${item.contentDiffers && item.installedVersion === item.currentVersion ? '：内容与当前路径/模板不一致' : ''})` : `已是最新 v${item.installedVersion}`)
            : (item.managedBy ? `由其他包 ${item.managedBy} 管理（安装时会先备份为 .bak）` : '存在自定义版本（安装时会先备份为 .bak）'))
          : (item.agentDetected ? '未安装 (已检测到目录)' : '未安装');
        console.log(`  [${item.id}] ${item.label}: ${st} → ${item.filePath}`);
      }
      console.log('用法: brainoff install-skill claude | gemini | codex | all | --dir <目标目录>');
      return;
    }
    const ids = target === 'all' ? ['claude', 'gemini', 'codex'] : [target];
    for (const id of ids) {
      const r = SI.installSkillForAgent(id);
      console.log(`已安装 ${r.label} Skill (v${r.version}) → ${r.filePath}${r.backedUpPath ? ` (原文件已备份至 ${r.backedUpPath})` : ''}`);
    }
    return;
  }
  if (cmd === 'plan') {
    const sub = args[1] || 'show';
    if (sub === 'show') {
      const { path: pPath, plan, plans, activeIndex } = PB.readPoiPlan();
      if (!plan) {
        console.log(`当前无已推送的 POI 方案 (${pPath})`);
        return;
      }
      console.log(`=== POI 方案集 (${pPath}，共 ${plans.length} 套，当前 #${activeIndex + 1}) ===`);
      plans.forEach((p, pi) => {
        const mark = pi === activeIndex ? '★' : ' ';
        console.log(`${mark} [${pi + 1}] ${p.title || '-'} | 海域: ${p.map || '-'} | 舰队: #${p.fleetIndex || 1}`);
      });
      console.log(`\n--- 当前激活方案 #${activeIndex + 1}: ${plan.title || '-'} ---`);
      if (plan.note) console.log(`说明: ${plan.note}`);
      const fmtSlot = (x) => {
        if (!x) return '(空)';
        const reqLv = Math.max(0, Number(x.minLv) || 0, Number(x.lv) || 0);
        const reqAlv = Math.max(0, Number(x.minAlv) || 0, Number(x.alv) || 0);
        let s = x.name || `#${x.masterId || '?'}`;
        if (reqLv >= 10) s += `★${reqLv}`;
        else if (reqLv > 0) s += `★≥${reqLv}`;
        if (reqAlv >= 7) s += ` 熟${reqAlv}`;
        else if (reqAlv > 0) s += ` 熟≥${reqAlv}`;
        return s;
      };
      (plan.ships || []).forEach((s, i) => {
        const sl = (s.slots || []).map(fmtSlot).join(', ');
        const ex = s.exSlot ? ` + [增设: ${fmtSlot(s.exSlot)}]` : '';
        console.log(`  ${i + 1}. [#${s.rosterId || '?'}] ${s.name}: [${sl}]${ex}`);
      });
      return;
    }
    if (sub === 'use') {
      const n = toInt(args[2]);
      if (!Number.isInteger(n) || n < 1) fail('请指定要切换的方案编号（从 1 开始），例如: brainoff plan use 2');
      const r = PB.selectPoiPlan(n - 1);
      console.log(`已切换激活方案 → #${r.activeIndex + 1} ${r.plan.title} (${r.path})`);
      return;
    }
    if (sub === 'remove') {
      const n = toInt(args[2]);
      if (!Number.isInteger(n) || n < 1) fail('请指定要删除的方案编号（从 1 开始），例如: brainoff plan remove 2');
      // no plans -> removePoiPlan throws 「当前没有方案，无需删除」 (exit 1; Wave 62: used to print 「已清空全部方案」)
      const r = PB.removePoiPlan(n - 1);
      console.log(r.cleared ? `已删除方案 #${n}，方案集已清空 (${r.path})` : `已删除方案 #${n}，当前剩余 ${r.plans.length} 套，激活 #${r.activeIndex + 1} ${r.plan.title}`);
      return;
    }
    if (sub === 'clear') {
      const r = PB.clearPoiPlan();
      console.log(r.cleared ? `已清空 POI 方案: ${r.path}` : `当前无已推送的 POI 方案 (${r.path})`);
      return;
    }
    fail(`未知 plan 子命令 "${sub}" (支持: show, use, remove, clear)`);
  }
  if (cmd === 'server') {
    // Wave 62: shared resolver (argument > BRAINOFF_PORT > PORT > 3456, 1..65535) and the actually bound port is printed
    const { createAppServer, resolveListenPort, listenLocal } = require('./server');
    if (args.length > 2) fail(`server 只接受一个端口参数（收到: ${args.slice(1).join(' ')}）`);
    let portNum;
    try { portNum = resolveListenPort(args[1]); } catch (err) { fail(err.message); }
    listenLocal(createAppServer(), portNum);
    return;
  }
  if (cmd === 'pvp') {
    runPvpCli(args.slice(1));
    return;
  }
  if (cmd === 'lbas') {
    runLbasCli(args.slice(1));
    return;
  }

  const mapId = args[1];
  if (!mapId || mapId.startsWith('-')) {
    fail(`请显式指定目标海域 <mapId>（例如: brainoff ${cmd} 2-2，或 node src/cli.js ${cmd} 2-2）。支持的海域: ${Object.keys(MAPS).join(', ')}`);
  }

  const mapDef = getValidMap(mapId);
  let port;
  try {
    port = loadPort();
  } catch (err) {
    fail(err.message || String(err));
  }
  ensureQualSetCli(port);

  if (cmd === 'sim') {
    const { positionals, flags } = parseCliTokens(args.slice(2), SIM_VALUE_FLAGS, SIM_BOOL_FLAGS, 'sim');
    if (positionals.length > 2) {
      fail(`sim 存在多余的位置参数: ${positionals.slice(2).join(' ')} (格式: sim <mapId> [fleetNum=1] [trials=3000])`);
    }
    const rawFleetNum = positionals[0] != null ? positionals[0] : '1';
    const rawTrials = positionals[1] != null ? positionals[1] : '3000';
    const fleetNum = toInt(rawFleetNum);
    if (!port.fleets.length) {
      fail('港区快照中没有舰队 (fleets) 信息，无法模拟现有编队。请在 poi 中返回母港刷新快照。');
    }
    if (!Number.isInteger(fleetNum) || fleetNum < 1 || fleetNum > port.fleets.length) {
      fail(`无效舰队编号 "${rawFleetNum}" (当前港区可用舰队: 1~${port.fleets.length})`);
    }
    const fleetIdx = fleetNum - 1;
    const trials = toInt(rawTrials);
    if (!Number.isInteger(trials) || trials < 1 || trials > 100000) {
      fail(`无效模拟场次 "${rawTrials}" (需为 1~100000 的整数)`);
    }
    const simPush = parsePushFlags(flags); // Wave 62: validated before the run
    let seed = null;
    if (flags['--seed'] != null) {
      seed = toInt(flags['--seed']);
      if (!Number.isInteger(seed) || seed < 0 || seed > 4294967295) {
        fail(`无效随机种子 "${flags['--seed']}" (需为 0~4294967295 的整数)`);
      }
    }
    let strongMaelstromProb;
    if (flags['--strong-maelstrom-prob'] != null) {
      strongMaelstromProb = toDec(flags['--strong-maelstrom-prob']);
      if (!Number.isFinite(strongMaelstromProb) || strongMaelstromProb < 0 || strongMaelstromProb > 1) {
        fail(`无效 --strong-maelstrom-prob 值 "${flags['--strong-maelstrom-prob']}" (需为 0~1 的数值)`);
      }
    }
    // Wave 51: 潜水艦補給物資 stock (zh 舰娘特殊攻击 §潜水舰队攻击: one consumed per battle in which the attack fires)
    let subFleetSupplies = null;
    if (flags['--sub-supplies'] != null) {
      subFleetSupplies = toInt(flags['--sub-supplies']);
      if (!Number.isInteger(subFleetSupplies) || subFleetSupplies > 99) fail(`无效 --sub-supplies 值 "${flags['--sub-supplies']}" (需为 0~99 的整数)`);
    }
    let hqLevel = port.admiral?.level || 65;
    if (flags['--hq'] != null) {
      hqLevel = toInt(flags['--hq']);
      if (!Number.isInteger(hqLevel) || hqLevel < 1 || hqLevel > 120) fail(`无效 --hq 值 "${flags['--hq']}" (需为 1~120 的整数)`);
    }
    let gaugePhase = 'pre';
    if (flags['--phase'] != null) {
      if (!VALID_PHASES.has(flags['--phase'])) fail(`无效 --phase 值 "${flags['--phase']}" (可选: pre, final, post, all)`);
      gaugePhase = flags['--phase'];
    }
    // Wave 33d: --gauge-left N (kills left) sets the phase (1 -> final, >= 2 -> pre) unless --phase is given (then it must agree)
    let gaugeLeft = null;
    if (flags['--gauge-left'] != null) {
      try {
        const r = resolveGaugeLeft(mapDef, flags['--gauge-left'], flags['--phase'] != null ? flags['--phase'] : null);
        gaugeLeft = r.gaugeLeft;
        gaugePhase = r.gaugePhase;
      } catch (err) {
        fail(`--gauge-left: ${err.message}`);
      }
    }
    // Wave 61: --tp-left N (TP left on a transport gauge; only the horizon of the clear statistics)
    let tpLeft = null;
    if (flags['--tp-left'] != null) {
      try {
        tpLeft = resolveTpLeft(mapDef, flags['--tp-left'], flags['--phase'] != null ? flags['--phase'] : null).tpLeft;
      } catch (err) {
        fail(`--tp-left: ${err.message}`);
      }
    }
    let formation = 1;
    if (flags['--form'] != null) {
      formation = toInt(flags['--form']);
      if (!Number.isInteger(formation) || formation < 1 || formation > 6) fail(`无效 --form 值 "${flags['--form']}" (需为 1~6)`);
    }
    // Wave 62: --node-form C=4,D=3 (HTTP nodeFormations); --boss-form below still wins at the boss node (same order as /api/sim)
    const nodeFormations = flags['--node-form'] != null ? parseNodeFormFlag(flags['--node-form'], mapDef) : {};
    if (flags['--boss-form'] != null) {
      const bf = toInt(flags['--boss-form']);
      if (!Number.isInteger(bf) || bf < 1 || bf > 6) fail(`无效 --boss-form 值 "${flags['--boss-form']}" (需为 1~6)`);
      const bossNode = Object.entries(mapDef.nodes).find(([, n]) => n.type === 'boss')?.[0];
      if (bossNode) nodeFormations[bossNode] = bf;
    }
    let condOverride = null;
    if (flags['--cond'] != null) {
      condOverride = toInt(flags['--cond']);
      if (!Number.isInteger(condOverride) || condOverride < 0 || condOverride > 100) fail(`无效 --cond 值 "${flags['--cond']}" (需为 0~100)`);
    }
    const nightOnBoss = !flags['--no-night'];
    const retreatOnTaiha = !flags['--no-retreat'];
    const fullHpStart = !flags['--current-hp'];
    const assumeHqSub = !!flags['--assume-hq-sub'];
    const useEmpirical = !flags['--no-empirical'];
    const compFlags = parseCompFlags(flags);
    let bucketCost;
    if (flags['--bucket-cost'] != null) {
      bucketCost = toDec(flags['--bucket-cost']);
      if (!Number.isFinite(bucketCost) || bucketCost < 0 || bucketCost > 10000) fail(`无效 --bucket-cost 值 "${flags['--bucket-cost']}" (需为 0~10000)`);
    }
    let repairMinuteCost;
    if (flags['--repair-min-cost'] != null) {
      repairMinuteCost = toDec(flags['--repair-min-cost']);
      if (!Number.isFinite(repairMinuteCost) || repairMinuteCost < 0 || repairMinuteCost > 100) fail(`无效 --repair-min-cost 值 "${flags['--repair-min-cost']}" (需为 0~100)`);
    }
    const costFields = parseCostFlags(flags, port);
    // Wave 28: --target-nodes / --target-stype / --kill-scope (statistics only in sim); --preset sanma fills the fishing nodes
    let simPreset = null;
    let simPresetNodes = null;
    if (flags['--sanma-a-rank'] != null && !['wiki', 'zh'].includes(flags['--sanma-a-rank'])) fail(`无效 --sanma-a-rank 值 "${flags['--sanma-a-rank']}" (可选: wiki, zh)`);
    if (flags['--preset'] != null) {
      try { simPreset = PRESETS.resolvePreset(flags['--preset']); } catch (err) { fail(err.message); }
      simPresetNodes = PRESETS.presetTargetNodes(simPreset, mapId, flags['--sanma-a-rank']);
      if (!simPresetNodes) fail(`${simPreset.name}:${simPreset.year} 预设：${mapId} 不是渔点海域（渔点海域: ${PRESETS.presetMaps(simPreset).join(', ')}）`);
    } else if (flags['--sanma-a-rank'] != null) {
      console.log('⚠️ 提示: --sanma-a-rank 只在 --preset sanma 时有意义，本次无影响。'); // Wave 62: same hint as opt
    }
    let simTargets;
    try {
      simTargets = OBJ.metricTargetsFromInputs(mapDef, {
        targetNodes: flags['--target-nodes'] != null ? flags['--target-nodes'] : (simPresetNodes || undefined),
        targetStype: flags['--target-stype'],
        killScope: flags['--kill-scope'],
      });
    } catch (err) {
      fail(err.message);
    }
    if (flags['--kill-scope'] != null && !(simTargets && simTargets.stypes.length)) fail('--kill-scope 需要配合 --target-stype 使用');
    let simNightNodes = null;
    if (flags['--night-nodes'] != null) {
      try { simNightNodes = parseNightNodes(flags['--night-nodes'], mapDef); } catch (err) { fail(err.message); }
    }
    let simRouteChoices = null;
    if (flags['--route-choice'] != null) {
      try { simRouteChoices = RK.explicitRouteChoices(mapDef, routeChoiceArg(flags['--route-choice'])); } catch (err) { fail(err.message); }
    }

    const fleet = port.fleets[fleetIdx];
    const ships = (fleet?.shipRosterIds || []).map((id) => port.shipByRosterId.get(id)).filter(Boolean);
    if (!ships.length) {
      fail(`第 ${fleetNum} 舰队为空，无法出击模拟`);
    }
    // Phase L (design §6.1): --lbas port | "<planes>@<targets>" (repeatable) | --lbas-file; off by default (D30). Planes are
    // resolved against warehouse + base planes minus this fleet's gear; radius / target / count errors exit 1 before the run.
    let simLbas = null;
    let simLbasRes = null;
    try {
      const lreq = LIO.requestFromCliFlags(flags, 'sim', { currentHp: !fullHpStart });
      if (lreq) {
        simLbasRes = LIO.resolveRequest(lreq, { port, mapDef, kind: 'sim', fleetShips: ships, gaugePhase });
        if (simLbasRes.lbas && LIO.prepareForSim(mapDef, simLbasRes.lbas, gaugePhase, gaugeLeft)) simLbas = simLbasRes.lbas;
      }
    } catch (err) {
      fail(err && err.message ? err.message : String(err));
    }
    // Wave 104: --support-node / --support-boss fleet:N | ships:... / --support-file (world 5 only; off by default). The fleets
    // are simulated as they are in the port (expedition / dock members only warned about); no ship in two fleets.
    let simSupportRes = null;
    try {
      const sreq = SIO.requestFromCliFlags(flags);
      if (sreq) simSupportRes = SIO.resolveRequest(sreq, { port, mapDef, mainShips: ships, mainFleetIndex: fleetIdx });
    } catch (err) {
      fail(err && err.message ? err.message : String(err));
    }
    // (Wave 108, geminireview3 §91-3: the main fleet + the support fleets against the port's inventory, as HTTP /api/sim -- a
    //  --support-file loadout cannot carry items the port does not hold)
    if (simSupportRes && simSupportRes.support) {
      const inv = SIO.checkJointInventory(ships, simSupportRes, port, checkEquipInventory);
      if (!inv.ok) fail(`本队 + 支援舰队: ${inv.error}`);
    }
    const simOpts = {
      trials, hqLevel, gaugePhase, assumeHqSub, useEmpirical, formation, nodeFormations,
      nightOnBoss, retreatOnTaiha, fullHpStart, condOverride, seed,
    };
    if (simLbas) simOpts.lbas = simLbas;
    if (simSupportRes && simSupportRes.support) simOpts.support = simSupportRes.support;
    if (gaugeLeft != null) simOpts.gaugeLeft = gaugeLeft;
    if (tpLeft != null) simOpts.tpLeft = tpLeft; // Wave 61
    if (bucketCost != null) simOpts.bucketCost = bucketCost;
    if (repairMinuteCost != null) simOpts.repairMinuteCost = repairMinuteCost;
    if (strongMaelstromProb != null) simOpts.strongMaelstromProb = strongMaelstromProb;
    if (subFleetSupplies) simOpts.subFleetSupplies = subFleetSupplies;
    if (simTargets) simOpts.metricTargets = simTargets;
    if (simNightNodes) simOpts.nightNodes = simNightNodes;
    if (simRouteChoices) simOpts.routeChoices = simRouteChoices;
    if (simPreset) {
      console.log(`🐟 预设 ${simPreset.name}:${simPreset.year}：${mapId} 渔点 ${simPresetNodes.map((t) => `${t.node}(${t.minRank})`).join(' ')}`);
      if (simPreset.notice) console.log(`⚠️ 提示: ${simPreset.notice}`);
      for (const n of PRESETS.presetNotes(simPreset)) console.log(`ℹ️ ${n}`);
      const fishCats = PRESETS.fishGearCats(simPreset);
      const cnt = ER.gearCounts(ships, ['FISH', 'DC'], fishCats);
      const per = (fishCats || ER.FISH_DEFAULT).map((c) => [c, ER.gearCounts(ships, [c], fishCats)[c]]).filter(([, v]) => v && v.n > 0).map(([, v]) => `${v.label}×${v.n}`);
      console.log(`渔具: ${per.length ? per.join(' ') : '无'}（合计 ${cnt.FISH.n}）| 爆雷×${cnt.DC.n}`);
      const banDefault = (simPreset.def.defaults && simPreset.def.defaults.ban) || [];
      if (banDefault.includes('DC') && cnt.DC.n > 0) console.log(`⚠️ 第${fleetNum}舰队携带爆雷×${cnt.DC.n}（秋刀鱼预设默认禁用：不违规，但会加速渔场衰竭）`);
      console.log(PRESETS.SANMA_INFO);
    }
    if (simNightNodes) console.log(`🌙 额外夜战节点: ${simNightNodes.join(', ')}`);
    if (simLbasRes) {
      for (const l of simLbasRes.lines) console.log(l);
      for (const w of simLbasRes.warnings) console.log(`⚠️ 陆航提示: ${w}`);
    }
    if (simSupportRes) {
      for (const l of simSupportRes.lines) console.log(l);
      for (const w of simSupportRes.warnings) console.log(`⚠️ 支援提示: ${w}`);
    }
    // Wave 20: live incremental comp data (or seed / --comp-asof); no more "rerun build_comp_weights.js" staleness warning
    if (useEmpirical) {
      simOpts.empiricalCompWeights = resolveCliCompTable(compFlags);
      if (compFlags.model) simOpts.compModel = compFlags.model;
    }
    // Wave 27: the engine gets explicit weights (auto weights derived here from the snapshot); nothing added by default
    Object.assign(simOpts, printCostModel(costFields, port, bucketCost, repairMinuteCost).extra);
    let res;
    try {
      res = runMonteCarlo(ships, mapDef, ENEMIES, simOpts); // (Block 9 B: on the native kernel)
    } catch (err) {
      fail(err && err.message ? err.message : String(err));
    }
    if (simLbas && res.lbas) LIO.annotateDeploy(res.lbas, simLbas, port, mapDef); // review: 配置铝 only for moved planes
    const condDesc = condOverride != null ? `士气=${condOverride}` : '快照实时士气';
    printResult(`当前第${fleetIdx + 1}舰队模拟 ${mapId} (${trials}场, HQ Lv${hqLevel}, phase=${gaugePhase}${gaugeLeft != null ? `（剩余击沉 ${gaugeLeft}）` : ''}${tpLeft != null ? `（剩余TP ${tpLeft}）` : ''}, ${condDesc})`, res, { bossNode: OBJ.bossNodeOf(mapDef) });
    for (const l of SIO.formatResultLines(res.support, res.avgCost)) console.log(l); // Wave 104 (only with support)
    for (const w of slotRestrictionWarnings(ships)) console.log(`⚠️ 提示: ${w}`); // Wave 51: per-slot equipment table
    // review: raidOff keeps the "raid losses not counted" caveat when --lbas-raid off (maps.effectiveMapWarnings, L3)
    printMapWarnings(mapDef, { lbasConfigured: !!simLbas, raidOff: !!(simLbas && simLbas.raid === 'off') });
    printLbasHint(mapDef, port, 'sim', !!simLbas);
    if (simPush.push) {
      // Wave 62: requested formations (--form / --node-form / --boss-form) overlaid with what the engine fought per node
      // (res.effectiveFormations node entries are { reach, forms }, not formation ids -- they used to be dropped)
      const simItem = { result: res, formation, nodeFormations, routeChoices: simRouteChoices };
      const planObj = PB.buildPlanFromSimShips(mapId, ships, {
        fleetIndex: simPush.fleet != null ? simPush.fleet : Math.min(4, fleetIdx + 1),
        title: simPush.title,
        formations: PB.extractOptFormations(simItem),
        note: PB.formatFormationNote(simItem),
        routeChoices: simRouteChoices,
        nightNodes: simNightNodes,
        // Wave 62: on pure-sub boss maps the engine skips the boss night whatever --no-night says -> the HUD must say 不进夜战
        nightOnBoss: nightOnBoss && !detectMapCombatTraits(mapDef).isPureASWMap,
        bossNode: OBJ.bossNodeOf(mapDef),
      });
      writePlanWithSupports(planObj, SIO.pushSupportsFromSim(simSupportRes), port, simPush, `${simPush.append ? '追加' : '推送'}模拟编队到`); // (Wave 104 M3)
    }
  } else if (cmd === 'opt') {
    const { positionals, flags } = parseCliTokens(args.slice(2), OPT_VALUE_FLAGS, OPT_BOOL_FLAGS, 'opt');
    if (positionals.length > 0) {
      fail(`opt 不接受额外位置参数: ${positionals.join(' ')}`);
    }
    const optPush = parsePushFlags(flags); // Wave 62: validated before the search
    const useGlobal = !!flags['--global'];
    const constraints = { mustInclude: [], flagshipTypes: [], finalTrials: 2000 };
    const validObjs = new Set(OBJ.VALID_OBJECTIVES);

    if (flags['--hq'] != null) {
      const v = toInt(flags['--hq']);
      if (!Number.isInteger(v) || v < 1 || v > 120) fail(`无效 --hq 值 "${flags['--hq']}" (需为 1~120 的整数)`);
      constraints.hqLevel = v;
    }
    if (flags['--phase'] != null) {
      if (!VALID_PHASES.has(flags['--phase'])) fail(`无效 --phase 值 "${flags['--phase']}" (可选: pre, final, post, all)`);
      constraints.gaugePhase = flags['--phase'];
    }
    // Wave 33d: --gauge-left N -> constraints.gaugeLeft (+ the phase it implies when --phase is absent; must agree otherwise)
    if (flags['--gauge-left'] != null) {
      try {
        const r = resolveGaugeLeft(mapDef, flags['--gauge-left'], flags['--phase'] != null ? flags['--phase'] : null);
        constraints.gaugeLeft = r.gaugeLeft;
        constraints.gaugePhase = r.gaugePhase;
      } catch (err) {
        fail(`--gauge-left: ${err.message}`);
      }
    }
    // Wave 61: --tp-left N -> constraints.tpLeft (TP left on a transport gauge)
    if (flags['--tp-left'] != null) {
      try {
        constraints.tpLeft = resolveTpLeft(mapDef, flags['--tp-left'], flags['--phase'] != null ? flags['--phase'] : null).tpLeft;
      } catch (err) {
        fail(`--tp-left: ${err.message}`);
      }
    }
    if (flags['--flag'] != null) {
      const codes = flags['--flag'].split(',').map((c) => c.trim()).filter(Boolean);
      if (!codes.length) fail('无效 --flag 参数：不能为空');
      for (const code of codes) {
        const st = STYPE_BY_CODE[code.toUpperCase()];
        if (!st) fail(`无效的旗舰舰种代码 "${code}" (支持: ${Object.keys(STYPE_BY_CODE).join(', ')})`);
        constraints.flagshipTypes.push(st);
      }
    }
    if (flags['--include'] != null) {
      const names = flags['--include'].split(/[,，]+/).map((x) => x.trim()).filter(Boolean);
      if (!names.length) fail('无效 --include 参数：不能为空');
      for (const reqName of names) {
        // (Wave 78 geminireview2 §51: the ship identity, as the optimizers resolve it; a query naming several ships is an error)
        let mr;
        try { mr = FC.mustIncludeResolver(port, [reqName]); } catch (e) { fail(e.message); }
        if (mr.missing.length) {
          fail(`未在港区中找到必带舰娘 "${reqName}"`);
        }
        constraints.mustInclude.push(reqName);
      }
    }
    // Wave 26 (Phase A): --exclude / --fix-fleet / --ships / --lock-order / task constraints (cross-option conflicts are checked
    // below by the same helper the library uses, so CLI and HTTP messages are identical)
    const splitNames = (raw) => String(raw).split(/[,，]+/).map((x) => x.trim()).filter(Boolean);
    if (flags['--exclude'] != null) {
      const names = splitNames(flags['--exclude']);
      if (!names.length) fail('无效 --exclude 参数：不能为空');
      constraints.mustExclude = names;
    }
    if (flags['--fix-fleet'] != null) {
      const v = toInt(flags['--fix-fleet']);
      if (!Number.isInteger(v)) fail(`无效舰队编号 ${flags['--fix-fleet']}（当前港区可用舰队: 1~${port.fleets.length || 0}）`);
      constraints.fixFleet = v;
    }
    if (flags['--ships'] != null) {
      const names = splitNames(flags['--ships']);
      if (!names.length) fail('无效 --ships 参数：不能为空');
      constraints.fixedShipNames = names;
    }
    if (flags['--lock-order']) constraints.lockOrder = true;
    for (const [flag, key] of [['--min-ships', 'minShips'], ['--max-ships', 'maxShips']]) {
      if (flags[flag] == null) continue;
      const v = toInt(flags[flag]);
      if (!Number.isInteger(v) || v < 1 || v > 6) fail(`无效 ${flag} 值 "${flags[flag]}" (需为 1~6 的整数)`);
      constraints[key] = v;
    }
    if (flags['--require-stype'] != null) {
      try { FC.parseStypeExpr(flags['--require-stype']); } catch (err) { fail(err.message); }
      constraints.requireStype = flags['--require-stype'];
    }
    if (flags['--require-group'] != null) {
      const groups = [].concat(flags['--require-group']);
      for (const g of groups) {
        try { FC.parseGroupExpr(g); } catch (err) { fail(err.message); }
      }
      constraints.requireGroups = groups;
    }
    if (flags['--require-flag-ship'] != null) {
      const names = splitNames(flags['--require-flag-ship']);
      if (!names.length) fail('无效 --require-flag-ship 参数：不能为空');
      constraints.requireFlagShip = names;
    }
    if (flags['--obj'] != null) {
      if (!validObjs.has(flags['--obj'])) fail(`不支持的优化目标 "${flags['--obj']}" (可选: ${[...validObjs].join(', ')})`);
      constraints.objective = flags['--obj'];
      // Wave 61: tp only on transport-gauge maps (phase pre / final)
      try { OBJ.checkTpObjective(constraints.objective, mapDef, constraints.gaugePhase || 'pre'); } catch (err) { fail(err.message); }
    }
    // Wave 28 (Phase C): targets / equipment rules / saury preset / extra night nodes
    let presetInfo = null;
    if (flags['--sanma-a-rank'] != null && !['wiki', 'zh'].includes(flags['--sanma-a-rank'])) fail(`无效 --sanma-a-rank 值 "${flags['--sanma-a-rank']}" (可选: wiki, zh)`);
    if (flags['--preset'] != null) {
      try {
        presetInfo = PRESETS.applyPresetToConstraints(flags['--preset'], mapId, constraints, {
          objective: flags['--obj'], targetNodes: flags['--target-nodes'], banEquip: flags['--ban-equip'], requireEquip: flags['--require-equip'],
          allowDc: !!flags['--allow-dc'], fishGear: flags['--fish-gear'], aRank: flags['--sanma-a-rank'],
        });
      } catch (err) { fail(err.message); }
      if (flags['--target-nodes'] != null && OBJ.countBaseOf(constraints.objective) === 'nodeS') constraints.targetNodes = flags['--target-nodes'];
    } else {
      if (flags['--allow-dc']) console.log('⚠️ 提示: --allow-dc 只在 --preset sanma 时有意义（预设默认禁用爆雷），本次无影响。');
      if (flags['--sanma-a-rank'] != null) console.log('⚠️ 提示: --sanma-a-rank 只在 --preset sanma 时有意义，本次无影响。');
      if (flags['--ban-equip'] != null) constraints.banEquip = flags['--ban-equip'];
      const req = [];
      if (flags['--require-equip'] != null) req.push(flags['--require-equip']);
      try { const fg = PRESETS.fishGearRequire(flags['--fish-gear']); if (fg) req.push(fg); } catch (err) { fail(err.message); }
      if (req.length) constraints.requireEquip = req.join(',');
      if (flags['--target-nodes'] != null) constraints.targetNodes = flags['--target-nodes'];
    }
    // Wave 31 (C2b): --per-cost turns the objective (after a preset filled it) into its cost-ratio version
    if (flags['--per-cost']) {
      try { constraints.objective = OBJ.perCostObjectiveOf(constraints.objective); } catch (err) { fail(err.message); }
    }
    if (flags['--target-stype'] != null) constraints.targetStype = flags['--target-stype'];
    if (flags['--kill-scope'] != null) constraints.killScope = flags['--kill-scope'];
    const objBase = OBJ.countBaseOf(constraints.objective); // nodeS / kills (also for costPerNodeS / costPerKill)
    if ((flags['--target-nodes'] != null || (constraints.targetNodes && !presetInfo)) && objBase !== 'nodeS') fail('--target-nodes 仅在 --obj nodeS / costPerNodeS 中使用（sim 可单独使用 --target-nodes 打印目标行）');
    if (flags['--target-stype'] != null && objBase !== 'kills') fail('--target-stype 仅在 --obj kills / costPerKill 中使用（sim 可单独使用 --target-stype 打印目标行）');
    if (flags['--kill-scope'] != null && objBase !== 'kills') fail('--kill-scope 仅在 --obj kills / costPerKill 中使用');
    if (objBase === 'nodeS' && presetInfo && !constraints.targetNodes) constraints.targetNodes = presetInfo.nodes;
    if (flags['--min-rate'] != null) {
      const v = toDec(flags['--min-rate']);
      if (!Number.isFinite(v) || v < 0 || v > OBJ.MIN_RATE_MAX) fail(`无效 --min-rate 值 "${flags['--min-rate']}" (需为 0~${OBJ.MIN_RATE_MAX}，单位: 次或艘/出击)`);
      if (!OBJ.isCostCountObjective(constraints.objective)) fail('--min-rate 仅在 --obj costPerNodeS / costPerKill（或 nodeS / kills 加 --per-cost）中使用；costPerS 用 --min-s');
      constraints.minRate = v;
    }
    // Wave 57b: --s-guard (bossA only): an accepted step must keep boss S non-inferior (one-sided 95% bound >= -2pp).
    // Wave 62: checked once the mode is known (below, after isGlobalOpt) -- template mode lists it as ignored like HTTP sGuard.
    // Wave 31 (review P3-4): --min-s is the boss S floor of costPerS only
    if (flags['--min-s'] != null && OBJ.isCostCountObjective(constraints.objective)) {
      fail('--min-s 是 costPerS 的最低 Boss S 胜率门槛，对 costPerNodeS / costPerKill 无效；请改用 --min-rate（最低目标速率，次或艘/出击，默认 0.1）');
    }
    // Wave 61b: --max-sorties K = clear-cost floor of costPerTpClear (expected sorties to empty the TP left <= K); --min-s does not apply
    if (flags['--min-s'] != null && OBJ.isTpCostObjective(constraints.objective)) fail('--min-s 是 costPerS 的最低 Boss S 胜率门槛，对 costPerTpClear 无效；可用 --max-sorties（期望清空出击次数上限）');
    if (flags['--max-sorties'] != null) {
      try { constraints.maxSorties = OBJ.checkMaxSorties(flags['--max-sorties'], constraints.objective); } catch (err) { fail(err.message); }
    }
    let optTargets;
    try {
      optTargets = OBJ.metricTargetsFor(mapDef, constraints);
      if (optTargets && optTargets.nodes.length) cliNodeNoun = OBJ.nodeTargetNoun(optTargets); // Wave 52
      ER.rulesFromConstraints(constraints);
    } catch (err) { fail(err.message); }
    if (flags['--night-nodes'] != null) {
      try { constraints.nightNodes = parseNightNodes(flags['--night-nodes'], mapDef); } catch (err) { fail(err.message); }
    }
    if (flags['--route-choice'] != null) {
      try { constraints.routeChoices = RK.explicitRouteChoices(mapDef, routeChoiceArg(flags['--route-choice'])); } catch (err) { fail(err.message); }
    }
    if (flags['--min-s'] != null) {
      const v = toDec(flags['--min-s']);
      if (!Number.isFinite(v) || v < 0 || v > 100) fail(`无效 --min-s 值 "${flags['--min-s']}" (需为 0~100)`);
      constraints.minS = v;
    }
    if (flags['--min-lv'] != null) {
      const v = toInt(flags['--min-lv']);
      if (!Number.isInteger(v) || v < 0 || v > 185) fail(`无效 --min-lv 值 "${flags['--min-lv']}" (需为 0~185 的整数)`);
      constraints.minLv = v;
    }
    if (flags['--no-exp'] && flags['--include-exp']) {
      fail('冲突选项: --no-exp 与 --include-exp 不能同时使用');
    }
    if (flags['--no-dock'] && flags['--include-dock']) {
      fail('冲突选项: --no-dock 与 --include-dock 不能同时使用');
    }
    if (flags['--healthy'] && (flags['--include-exp'] || flags['--include-dock'])) {
      fail('冲突选项: --healthy 与 --include-exp / --include-dock 不能同时使用');
    }
    const condFlagCount = [!!flags['--use-snapshot-cond'], !!flags['--sparkle'], flags['--cond'] != null].filter(Boolean).length;
    if (condFlagCount > 1) {
      fail('冲突选项: --cond、--sparkle 与 --use-snapshot-cond 互斥，请仅指定其一');
    }
    // Wave 28: count objectives (nodeS / kills) also force the global mode (templates are designed for the boss)
    // Wave 31: the cost-count objectives (costPerNodeS / costPerKill) too
    // Wave 61: the transport objective tp too (templates are screened at the TP rungs but only serve as the baseline)
    const isGlobalOpt = useGlobal || constraints.objective === 'costPerS' || OBJ.isCountTarget(constraints.objective) || OBJ.isTpObjective(constraints.objective);
    // --s-guard: global mode + bossA only (exit 1 for another objective, before any search; same as HTTP 400); template mode
    // ignores it with the GLOBAL_ONLY_FLAGS hint (same as HTTP ignoredOptions)
    if (flags['--s-guard'] && isGlobalOpt) {
      if (constraints.objective !== 'bossA') fail('--s-guard 仅在 --obj bossA 中使用（S 胜率非劣约束）');
      constraints.sGuard = true;
    }
    if (flags['--trials'] != null) {
      const v = toInt(flags['--trials']);
      // Same range as HTTP /api/optimize finalTrials (100~6000) for both global and template mode
      if (!Number.isInteger(v) || v < 100 || v > 6000) {
        fail(`无效 --trials 值 "${flags['--trials']}" (需为 100~6000 的整数)`);
      }
      constraints.finalTrials = v;
    }
    if (flags['--seed'] != null) {
      const v = toInt(flags['--seed']);
      if (!Number.isInteger(v) || v < 0 || v > 4294967295) {
        fail(`无效 --seed 值 "${flags['--seed']}" (需为 0~4294967295 的整数)`);
      }
      constraints.seed = v;
    }
    if (flags['--budget'] != null) {
      const v = toDec(flags['--budget']);
      // Same range as HTTP /api/optimize budgetMs (200~60000 ms)
      if (!Number.isFinite(v) || v < 0.2 || v > 60) fail(`无效 --budget 值 "${flags['--budget']}" (搜索强度需在 0.2~60 之间，实际墙钟耗时约 1~4 倍)`);
      constraints.budgetMs = v * 1000;
    }
    if (flags['--max-wall'] != null) {
      // Wave 36: wall-clock cap in seconds. <= 115 s = the HTTP maxWallMs; above that or 0 (= no cap) is a CLI-only opt-in for
      // long runs that must not depend on machine speed (a run without recorded truncation is reproducible anyway)
      const v = toDec(flags['--max-wall']);
      if (!Number.isFinite(v) || (v !== 0 && (v < 2 || v > 3600))) fail(`无效 --max-wall 值 "${flags['--max-wall']}" (墙钟上限秒数需为 2~3600，或 0 = 不设上限)`);
      if (v === 0) constraints._cliWallCapMs = Infinity;
      else if (v > 115) constraints._cliWallCapMs = Math.round(v * 1000);
      else constraints.maxWallMs = Math.round(v * 1000);
    }
    if (flags['--workers'] != null) {
      const v = toInt(flags['--workers']);
      if (!Number.isInteger(v) || v < 0 || v > 64) fail(`无效 --workers 值 "${flags['--workers']}" (并行线程数需为 0~64 的整数，0/1 = 单线程)`);
      constraints.workers = v;
    }
    if (flags['--stage3'] != null) {
      if (!['greedy', 'race', 'both'].includes(flags['--stage3'])) fail(`无效 --stage3 值 "${flags['--stage3']}" (需为 greedy / race / both)`);
      constraints.stage3Mode = flags['--stage3'];
    }
    if (flags['--healthy']) constraints.onlyHealthy = true;
    if (flags['--no-exp']) constraints.excludeExpedition = true;
    if (flags['--include-exp']) constraints.excludeExpedition = false;
    if (flags['--no-dock']) constraints.excludeDock = true;
    if (flags['--include-dock']) constraints.excludeDock = false;
    if (flags['--no-empirical']) constraints.useEmpirical = false;
    const compFlags = parseCompFlags(flags);
    if (flags['--use-snapshot-cond']) {
      constraints.useSnapshotCond = true;
      constraints.condOverride = 'snapshot';
    } else if (flags['--sparkle']) {
      constraints.condOverride = 85;
    } else if (flags['--cond'] != null) {
      const v = toInt(flags['--cond']);
      if (!Number.isInteger(v) || v < 0 || v > 100) fail(`无效 --cond 值 "${flags['--cond']}" (需为 0~100)`);
      constraints.condOverride = v;
    }
    if (flags['--allow-vanguard']) constraints.allowVanguard = true;
    if (flags['--allow-damcon']) constraints.allowDamcon = true;
    if (flags['--keep-ex-slot']) constraints.keepExSlot = true; // Wave 35: keep port ex-slot items locked (no joint ex allocation)
    if (flags['--assume-hq-sub']) constraints.assumeHqSub = true;
    if (flags['--bucket-cost'] != null) {
      const v = toDec(flags['--bucket-cost']);
      if (!Number.isFinite(v) || v < 0 || v > 10000) fail(`无效 --bucket-cost 值 "${flags['--bucket-cost']}" (需为 0~10000)`);
      constraints.bucketCost = v;
    }
    if (flags['--repair-min-cost'] != null) {
      const v = toDec(flags['--repair-min-cost']);
      if (!Number.isFinite(v) || v < 0 || v > 100) fail(`无效 --repair-min-cost 值 "${flags['--repair-min-cost']}" (需为 0~100)`);
      constraints.repairMinuteCost = v;
    }
    if (flags['--strong-maelstrom-prob'] != null) {
      const v = toDec(flags['--strong-maelstrom-prob']);
      if (!Number.isFinite(v) || v < 0 || v > 1) fail(`无效 --strong-maelstrom-prob 值 "${flags['--strong-maelstrom-prob']}" (需为 0~1 的数值)`);
      constraints.strongMaelstromProb = v;
    }
    // Wave 27 (Phase B): cost model, --compare-sparkle, --pareto
    const costFields = parseCostFlags(flags, port);
    Object.assign(constraints, costFields);
    if (flags['--compare-sparkle']) {
      if (flags['--use-snapshot-cond']) fail('冲突选项: --compare-sparkle 需要统一士气（默认 49 / --cond / --sparkle），不能与 --use-snapshot-cond 同时使用');
      constraints.compareSparkle = 3;
    }
    let paretoGap;
    if (isGlobalOpt && flags['--pareto-gap'] != null) { // template mode: listed as ignored (GLOBAL_ONLY_FLAGS), not validated
      paretoGap = toDec(flags['--pareto-gap']);
      if (!Number.isFinite(paretoGap) || paretoGap < 0.5 || paretoGap > 30) fail(`无效 --pareto-gap 值 "${flags['--pareto-gap']}" (需为 0.5~30 的百分点)`);
    }
    if (isGlobalOpt && flags['--pareto']) {
      constraints.pareto = true;
      if (paretoGap != null) constraints.paretoGapPct = paretoGap;
    } else if (isGlobalOpt && paretoGap != null) {
      console.log('⚠️ 提示: --pareto-gap 仅在指定 --pareto 时生效，本次已忽略。');
    }

    // Phase L (L45 contract): --lbas off|port|auto|"<planes>@<targets>" -> constraints.lbas (the optimizer validates the
    // rest and owns exclusivity / targets); --lbas off or no --lbas leaves constraints.lbas absent (bit-identical runs)
    let optLbas = null;
    try {
      const lreq = LIO.requestFromCliFlags(flags, 'opt', {});
      // review (release gaps): --lbas off --lbas-release -> constraints.lbas { mode: 'off', release: true }
      if (lreq && (lreq.mode !== 'off' || lreq.release)) {
        optLbas = LIO.resolveRequest(lreq, { port, mapDef, kind: 'opt', fleetShips: [], gaugePhase: constraints.gaugePhase || 'pre' });
        constraints.lbas = optLbas.constraint;
      }
    } catch (err) {
      fail(err && err.message ? err.message : String(err));
    }
    // Wave 104 M2: --support auto|node|boss|both / --support-node / --support-boss -> constraints.support (validated by the optimizer)
    try {
      const sc = SIO.constraintFromCliFlags(flags);
      if (sc) constraints.support = sc;
    } catch (err) {
      fail(err && err.message ? err.message : String(err));
    }
    // Wave 26: validate fixed roster / exclusion / task constraints once (400-class errors -> exit 1) and print what applies
    let fixedInfo = null;
    let compiledCli = null;
    try {
      fixedInfo = FC.validateTaskAndRosterInputs(port, constraints).fixed;
      compiledCli = FC.compileTaskConstraints(constraints, port);
    } catch (err) {
      fail(err && err.message ? err.message : String(err));
    }
    if (fixedInfo) {
      const src = fixedInfo.source === 'fleet' ? `第${fixedInfo.fleetNo}舰队` : '指定舰名';
      console.log(`🔒 固定阵容(${src}${fixedInfo.lockOrder ? '，锁定站位' : ''}): ${fixedInfo.ships.map((s) => `${s.name} Lv${s.lv}`).join(' / ')}`);
      for (const ex of fixedInfo.exemptions) console.log(`⚠️ ${ex}`);
      if (constraints.mustExclude) console.log('⚠️ 提示: 固定阵容模式下 --exclude 无效果');
    } else if (constraints.mustExclude) {
      const hit = port.ships.filter(FC.excludeMatcher(constraints, port));
      console.log(`🚫 排除 ${hit.length} 艘：${hit.slice(0, 12).map((s) => s.name).join('、')}${hit.length > 12 ? ' 等' : ''}`);
    }
    if (compiledCli) {
      console.log(`📋 任务约束: ${compiledCli.text}`);
      for (const w of compiledCli.warnings) console.log(`⚠️ 提示: ${w}`);
    }

    const dispHq = constraints.hqLevel != null ? constraints.hqLevel : (port.admiral?.level || 65);
    const dispPhase = (constraints.gaugePhase || 'pre') + (constraints.gaugeLeft != null ? `（剩余击沉 ${constraints.gaugeLeft}）` : '')
      + (constraints.tpLeft != null ? `（剩余TP ${constraints.tpLeft}）` : ''); // (Wave 61)
    if (constraints.useEmpirical !== false) {
      constraints.empiricalCompWeights = resolveCliCompTable(compFlags);
      if (compFlags.model) constraints.compModel = compFlags.model;
    }
    printCostModel(costFields, port, constraints.bucketCost, constraints.repairMinuteCost);
    // Wave 28 header lines: target, equipment rules, preset notes
    if (optTargets && OBJ.isCostCountObjective(constraints.objective)) {
      // Wave 31: cost per target unit
      const o = constraints.objective;
      console.log(`🎯 目标: ${cpLabel(o)}综合资源成本最低 (${o}) ${OBJ.targetSpecText(optTargets, mapDef)} | 最低目标速率 ${OBJ.minRateOf(constraints)} ${OBJ.COUNT_UNIT[o]}${constraints.minRate == null ? '（默认，--min-rate）' : ''}${OBJ.countBaseOf(o) === 'nodeS' && cliNodeNoun !== '到达' ? '（不含掉率，掉率另受装备/渔场衰竭影响）' : ''}`);
      if (!useGlobal) console.log('ℹ️ costPerNodeS / costPerKill 目标自动使用全局寻优（模板只作基线，按目标计数排序）。');
    } else if (optTargets) {
      const unitTxt = constraints.objective === 'kills' ? '场均击沉数' : '场均次数';
      console.log(`🎯 目标: ${constraints.objective === 'kills' ? '指定舰种击沉' : `指定节点${cliNodeNoun}`} ${OBJ.targetSpecText(optTargets, mapDef)} ${unitTxt}${constraints.objective === 'nodeS' && cliNodeNoun !== '到达' ? '（不含掉率，掉率另受装备/渔场衰竭影响）' : ''}`);
      if (!useGlobal) console.log('ℹ️ nodeS / kills 目标自动使用全局寻优（模板只作基线）。');
    }
    // Wave 61: transport gauge -- objective banner (tp) or a one-line hint on a transport map optimised with another objective
    if (OBJ.isTpCostObjective(constraints.objective)) {
      // Wave 61b: clear cost = E[N] x E[composite cost per sortie]
      console.log(`🎯 目标: 运输条清空期望综合成本最低 (costPerTpClear = 期望出击次数 × 场均综合成本) | ${mapId} 运输血条 TP ${mapDef.gauge.tp}${constraints.tpLeft != null ? `，剩余 ${constraints.tpLeft}` : ''}（揚陆点 ${mapDef.gauge.tpNode || OBJ.bossNodeOf(mapDef)}）${constraints.maxSorties != null ? ` | 期望清空出击上限 ${constraints.maxSorties} 次（--max-sorties）` : ''}`);
      if (!useGlobal) console.log('ℹ️ costPerTpClear 目标自动使用全局寻优（模板按运输档位与期望出击次数筛选，只作基线）。');
    } else if (OBJ.isTpObjective(constraints.objective)) {
      console.log(`🎯 目标: 运输条期望出击次数最少 (tp) | ${mapId} 运输血条 TP ${mapDef.gauge.tp}${constraints.tpLeft != null ? `，剩余 ${constraints.tpLeft}` : ''}（揚陆点 ${mapDef.gauge.tpNode || OBJ.bossNodeOf(mapDef)}；综合成本为并列时的次级比较）`);
      if (!useGlobal) console.log('ℹ️ tp 目标自动使用全局寻优（模板按运输档位筛选，只作基线）。');
    } else {
      const tpHint = OBJ.tpObjectiveHint(constraints.objective, mapDef);
      if (tpHint) console.log(`ℹ️ ${tpHint}`);
    }
    const cliRules = ER.rulesFromConstraints(constraints);
    if (cliRules) {
      const banN = cliRules.ban ? (port.allWarehouse || port.warehouse).filter(cliRules.ban).length : 0;
      console.log(`🧰 装备规则: ${cliRules.banTokens.length ? `禁用 [${cliRules.banLabels.join(', ')}]→仓库 ${banN} 件已排除` : ''}${cliRules.banTokens.length && cliRules.require ? ' | ' : ''}${cliRules.require ? `必带 ${cliRules.require.map((r) => r.text).join(', ')}` : ''}`);
    }
    if (presetInfo) {
      console.log(`🐟 预设 ${presetInfo.preset.name}:${presetInfo.preset.year}：${mapId} 渔点 ${presetInfo.nodes.map((t) => `${t.node}(${t.minRank})`).join(' ')}${flags['--allow-dc'] ? '，允许爆雷' : '，默认禁用爆雷（不违规，但会加速渔场衰竭；--allow-dc 解除）'}`);
      for (const n of presetInfo.notes) console.log(`ℹ️ ${n}`);
      if (presetInfo.unsupported.length) console.log(`ℹ️ 预设中的 ${presetInfo.unsupported.join(' / ')} 未收录于本工具海域，仅作信息展示。`);
      console.log(PRESETS.SANMA_INFO);
    }
    if (constraints.nightNodes) console.log(`🌙 额外夜战节点: ${constraints.nightNodes.join(', ')}`);
    if (optLbas) {
      for (const l of optLbas.lines) console.log(l);
      for (const w of optLbas.warnings) console.log(`⚠️ 陆航提示: ${w}`);
    }
    // Phase L: the optimizer reports result.lbasMode (L45 contract); without it the run ignored constraints.lbas
    const optLbasOn = !!(optLbas && optLbas.mode !== 'off');
    const optMapWarnOpts = { lbasConfigured: optLbasOn, raidOff: !!(optLbasOn && optLbas.constraint && optLbas.constraint.raid === 'off') };
    // review: 配置铝 only for planes moved into a squadron (item.lbas.options = the evaluated options.lbas, L4)
    const annotateItemDeploy = (item) => {
      if (item && item.result && item.result.lbas && item.lbas && item.lbas.options) LIO.annotateDeploy(item.result.lbas, item.lbas.options, port, mapDef);
    };
    const printOptLbasMode = (resObj, firstItem) => {
      if (!optLbasOn) return;
      const lm = resObj && resObj.lbasMode;
      if (lm) console.log(`🛩 陆航模式: ${lm}`);
      else if (!(firstItem && (firstItem.lbas || (firstItem.result && firstItem.result.lbas)))) console.log('⚠️ 提示: 寻优器未返回基地航空队结果（该版本寻优器尚未支持 constraints.lbas），以下方案未计入陆航');
    };
    const printItemLbas = (item, idx = 0) => {
      for (const l of LIO.formatOptLbas(item && item.lbas)) console.log(l);
      for (const l of SIO.formatOptSupportLines(item, idx === 0)) console.log(l); // Wave 104 M2
    };
    const gearLineFor = (item) => formatGearLine(item.ships, cliRules, presetInfo);
    if (!isGlobalOpt) {
      const ignored = GLOBAL_ONLY_FLAGS.filter((k) => flags[k] != null);
      if (ignored.length) {
        console.log(`⚠️ 提示: ${ignored.join(' / ')} 仅在全局模式 (--global 或 --obj costPerS) 生效，本次模板寻优已忽略。`);
      }
    }
    if (isGlobalOpt) {
      if (flags['--trials'] == null) constraints.finalTrials = 3000;
      let gRes;
      try {
        gRes = optimizeGlobalForMap(mapId, port, constraints);
      } catch (err) {
        fail(err && err.message ? err.message : String(err));
      }
      const condTag = gRes.condUsed === 'snapshot' ? '快照实时士气' : `士气=${gRes.condUsed}`;
      console.log(`\n🌐 ${mapId} 全局深度寻优 TOP ${gRes.top.length} (Lv${dispHq}, phase=${dispPhase}, ${condTag}, 耗时 ${(gRes.elapsedMs / 1000).toFixed(2)}s, seed=${gRes.seed})`);
      printMapWarnings(mapDef, optMapWarnOpts);
      // Wave 72: a slower machine than the reference widens the default safety cap (the search itself converges, same amount)
      if (gRes.speedScale && gRes.speedScale.widened) {
        const sp = gRes.speedScale;
        console.log(`ℹ️ 本机速度约为参考机的 ${Math.round(sp.ratio * 100)}%（${sp.workers} 线程）：全局寻优照常做到收敛，只是耗时更长；安全上限已放宽到约 ${Math.round((sp.capMs || 0) / 60000)} 分钟（--max-wall N 可改为固定的真实时间上限）。`);
      }
      printLbasHint(mapDef, port, 'opt', optLbasOn);
      printOptLbasMode(gRes, gRes.top[0]);
      gRes.top.forEach(annotateItemDeploy);
      if (gRes.paretoAlt) annotateItemDeploy(gRes.paretoAlt);
      const truncSt = (gRes.stats && gRes.stats.truncatedStages) || [];
      const truncDesc = describeTruncation(truncSt); // Wave 36: Chinese stage names; optional-only cuts are a mild note
      const truncNames = truncDesc ? truncDesc.names.join('、') : '-';
      if (searchIncompleteOf(truncSt)) { // (Wave 102: not the optional Stage 1 steps)
        console.log(`⚠️ 搜索未完成: 路线普查阶段被墙钟截断 (截断阶段: ${truncNames})，TOP 方案可能遗漏更优编成，建议增大 --budget 或稍后重试。`);
      } else if (gRes.truncatedByWallClock && truncDesc && truncDesc.optionalOnly) {
        // (Wave 70: a cut Stage 4 polish means #1 missed its last neighbourhood look; pareto / sparkle cuts do not touch the TOP)
        // (Wave 102 / 103: what each optional cut costs -- optionalCutText)
        console.log(`ℹ️ 提示: 可选附加步骤因时间上限未完整执行 (${truncNames})，${optionalCutText(truncSt)}；可用更大的 --max-wall 或在机器空闲时重跑以补全。`);
      } else if (gRes.truncatedByWallClock) {
        console.log(`⚠️ 提示: 寻优触及时间上限提前收敛 (截断阶段: ${truncNames})；结果依赖机器速度/负载，可用 --max-wall 0 取消墙钟上限，或在机器空闲时重跑。`);
      }
      if (gRes.stats && gRes.stats.templateBaselineCut) console.log(`⚠️ ${templateBaselineCutText(gRes.stats.templateBaselineCut)}`); // Wave 36
      console.log(`搜索统计: 合法骨架 ${gRes.stats.rawSkeletons}${gRes.skeletonSpace ? `/${gRes.skeletonSpace.ways.toLocaleString()}` : ''}${gRes.stats.truncatedSkeletons ? '(已截断，分层抽样)' : ''} → 通过路由 ${gRes.stats.viableSkeletons} → 评估配置 ${gRes.stats.evaluatedConfigs} (总模拟 ${gRes.stats.totalSimSorties.toLocaleString()} 场)`);
      printPhaseAStats(gRes.stats, gRes.stats.rawSkeletons);
      const printGlobalShips = (item) => {
        for (const s of item.ships) {
          const exTag = s.exEquip ? (s.exEquipAdded ? ` + [增设新增: ${s.exEquip}]` : ` + [增设: ${s.exEquip}]`) : '';
          const expTag = s.inExpedition ? ' [远征中]' : '';
          const dockTag = s.inDock ? ' [入渠中]' : '';
          console.log(`  ${s.slot}. ${s.name} Lv${s.lv}${expTag}${dockTag}: [${s.equips.join(', ')}]${exTag}`);
        }
        if (item.auxNote) console.log(`🔧 ${item.auxNote}`); // Wave 42: 工作艦 anchorage repair
      };
      const er = gRes.stats.equipRules;
      if (gRes.stats.sGuard) console.log(`🛡️ S 胜率非劣约束 (--s-guard): 每步接受须配对 S 差单侧 95% 下界 ≥ -${(gRes.stats.sGuard.margin * 100).toFixed(0)}pp；因 S 下降被拒 ${gRes.stats.sGuard.blocked} 步`);
      if (er) console.log(`🧰 装备规则统计: 骨架剪枝 ${er.pruned ?? 0} | 第3阶段闸门拒绝 ${er.gateRejected ?? 0} | 第4阶段剔除 ${er.violationsDropped ?? 0}${er.templateBaselineDropped ? ' | 模板基线不满足装备约束已弃用' : ''}`);
      const bossNodeId = OBJ.bossNodeOf(mapDef);
      gRes.top.forEach((item, idx) => {
        printResult(`#${idx + 1} ${item.label} | ${item.profName}`, item.result, { ...item, bossNode: bossNodeId });
        printGlobalShips(item);
        printItemLbas(item, idx);
        const gl = gearLineFor(item);
        if (gl) console.log(gl);
        if (item.variants) console.log(`🔀 ${item.variants.text}`); // Wave 40: folded same-fleet variants
        if (item.sparkleCompare) console.log(formatSparkleLine(idx + 1, item.sparkleCompare, !!(item.result && item.result.transport)));
      });
      printSparkleFooter(gRes.top, gRes.sparkleCompareSkipped);
      if (gRes.supportCompareSkipped) console.log(`ℹ️ 有无支援对比已跳过: ${gRes.supportCompareSkipped}`); // Wave 104
      if (gRes.costTieHint) console.log(`
💡 ${gRes.costTieHint.text}`); // Wave 65 (P3b)
      if (optPush.push && gRes.top.length) pushOptTop(mapId, mapDef, gRes.top, optPush, constraints, port);
      const pa = gRes.paretoAlt;
      if (pa && pa.kind === 'count') {
        // Wave 31: --pareto of the count objectives (cost per target unit; gap relative to #1's count)
        const o = gRes.objective;
        const cpl = cpLabel(o);
        if (pa.sameAsTop1) {
          console.log(`\n💰 省资备选: #1 已是目标计数不低于 #1 −${pa.gapPct}% 的方案中${cpl}综合成本最低的方案`);
        } else if (pa.skipped) {
          console.log(`\nℹ️ 省资备选 (--pareto) 已跳过: ${pa.skipped}`);
        } else {
          const paDiff = `计数 ${countDeltaText(pa.delta, pa.ci95, o)} (${pa.deltaRelPct != null ? sgn(pa.deltaRelPct) + pa.deltaRelPct + '%, ' : ''}z=${pa.zCount ?? '-'}) | ${costPerDeltaText(o, pa.deltaCostPer, pa.ci95CostPer, pa.costPerZ)} | S率 ${sgn(pa.deltaSPct)}${pa.deltaSPct}% | 场均桶 ${sgn(pa.deltaBuckets)}${pa.deltaBuckets}`;
          if (!pa.cheaper) {
            console.log(`\n⚠️ 省资备选：排序样本中最省的方案（${pa.label}）在复核样本上并不更省，可能是排序样本的偶然，本次不推荐省资备选（复验与 #1 同种子 ${pa.trials} 场: ${paDiff}）`);
          } else {
            console.log(`\n💰 省资备选（目标计数不低于 #1 −${pa.gapPct}%、${cpl}综合成本最低；复验与 #1 同种子 ${pa.trials} 场）: ${paDiff}${pa.cheaperSignificant ? '' : '（复验中节省不显著）'}`);
            if (!pa.withinGap) console.log(`⚠️ 复验中目标计数差距 ${pa.deltaRelPct}% 超出 ${pa.gapPct}% 门槛（排序样本内在门槛内），仅供参考`);
            if (pa.selectionNote) console.log(`ℹ️ ${pa.selectionNote}`);
            if (pa.variantOfRank) console.log(`ℹ️ 省资备选即 #${pa.variantOfRank} 的同阵容变体（已折叠进 #${pa.variantOfRank} 的变体统计）`); // Wave 40
            printResult(`省资备选 ${pa.label} | ${pa.profName}`, pa.result, { ...pa, vsTop1: null, bossNode: bossNodeId });
            printGlobalShips(pa);
            printItemLbas(pa);
          }
        }
      } else if (pa) {
        if (pa.sameAsTop1) {
          console.log(`\n💰 省资备选: #1 已是 S 率 ${pa.gapPct}pp 以内每S综合成本最低的方案`);
        } else if (pa.skipped) {
          console.log(`\nℹ️ 省资备选 (--pareto) 已跳过: ${pa.skipped}`);
        } else {
          const paDiff = `S率 ${sgn(pa.deltaSPct)}${pa.deltaSPct}% ± ${pa.ci95SPct}% (z=${pa.zS}) | 每S综合 ${pa.deltaCostPerS != null ? sgn(pa.deltaCostPerS) + pa.deltaCostPerS : '-'}${pa.ci95CostPerS != null ? ' ± ' + pa.ci95CostPerS : ''} (z=${pa.costPerSZ ?? '-'}) | 场均桶 ${sgn(pa.deltaBuckets)}${pa.deltaBuckets}`;
          if (!pa.cheaper) {
            // P2 (review): the independent re-check does not confirm the saving -> no "cheaper alternative" is shown
            console.log(`\n⚠️ 省资备选：排序样本中最省的方案（${pa.label}）在复核样本上并不更省，可能是排序样本的偶然，本次不推荐省资备选（复验与 #1 同种子 ${pa.trials} 场: ${paDiff}）`);
          } else {
            console.log(`\n💰 省资备选（S 率不低于 #1 −${pa.gapPct}pp、每S综合成本最低；复验与 #1 同种子 ${pa.trials} 场）: ${paDiff}${pa.cheaperSignificant ? '' : '（复验中节省不显著）'}`);
            if (!pa.withinGap) console.log(`⚠️ 复验中 S 率差距 ${pa.deltaSPct}pp 超出 ${pa.gapPct}pp 门槛（排序样本内在门槛内），仅供参考`);
            if (pa.selectionNote) console.log(`ℹ️ ${pa.selectionNote}`);
            if (pa.variantOfRank) console.log(`ℹ️ 省资备选即 #${pa.variantOfRank} 的同阵容变体（已折叠进 #${pa.variantOfRank} 的变体统计）`); // Wave 40
            printResult(`省资备选 ${pa.label} | ${pa.profName}`, pa.result, pa);
            printGlobalShips(pa);
            printItemLbas(pa);
          }
        }
      }
    } else {
      let top;
      try {
        top = optimizeForMap(mapId, port, constraints);
      } catch (err) {
        fail(err && err.message ? err.message : String(err));
      }
      if (!top || !top.length) {
        fail('没有找到满足当前约束条件的阵容，请放宽限制条件（如 --min-lv、--flag、--include、--exclude、任务约束、--healthy）后重试。');
      }
      const condUsed = top[0]?.condUsed ?? (constraints.useSnapshotCond ? 'snapshot' : (constraints.condOverride ?? 49));
      const condTag = condUsed === 'snapshot' ? '快照实时士气' : `士气=${condUsed}`;
      console.log(`\n🏆 ${mapId} 预设模板寻优 TOP ${top.length} (司令部 Lv${dispHq}, phase=${dispPhase}, ${condTag}):`);
      printMapWarnings(mapDef, optMapWarnOpts);
      printLbasHint(mapDef, port, 'opt', optLbasOn);
      printOptLbasMode(top.stats && top.stats.lbasMode ? top.stats : top, top[0]);
      top.forEach(annotateItemDeploy);
      if (top.stats) printPhaseAStats(top.stats, null);
      top.forEach((item, idx) => {
        printResult(`#${idx + 1} ${item.label}`, item.result, { ...item, bossNode: OBJ.bossNodeOf(mapDef) });
        for (const s of item.ships) {
          const exTag = s.exEquip ? ` + [增设: ${s.exEquip}]` : '';
          const expTag = s.inExpedition ? ' [远征中]' : '';
          const dockTag = s.inDock ? ' [入渠中]' : '';
          console.log(`  ${s.slot}. ${s.name} Lv${s.lv}${expTag}${dockTag}: [${s.equips.join(', ')}]${exTag}`);
        }
        if (item.auxNote) console.log(`🔧 ${item.auxNote}`); // Wave 42: 工作艦 anchorage repair
        printItemLbas(item, idx);
        const gl = gearLineFor(item);
        if (gl) console.log(gl);
        if (item.sparkleCompare) console.log(formatSparkleLine(idx + 1, item.sparkleCompare, !!(item.result && item.result.transport)));
      });
      printSparkleFooter(top, top.stats && top.stats.sparkleCompareSkipped);
      if (top.stats && top.stats.supportCompareSkipped) console.log(`ℹ️ 有无支援对比已跳过: ${top.stats.supportCompareSkipped}`); // Wave 104
      if (optPush.push && top.length) pushOptTop(mapId, mapDef, top, optPush, constraints, port);
    }
  }
}

try {
  main();
} catch (err) {
  // Last-resort guard: print a Chinese reason instead of a JS stack trace
  console.error(`错误: ${err && err.message ? err.message : String(err)}`);
  process.exit(1);
}
