'use strict';
// Wave 28 (Phase C): optimisation objectives shared by both optimizers, cli.js and server.js.
// Old objectives keep their exact expressions (metricKeyOf / tieBreakKeyOf / objectiveScalar return what the scattered
// ternaries returned before), so default runs are bit-identical. New "count" objectives:
//   nodeS  - number of target battle nodes won at the required rank per sortie (trialMetrics.nodeWins)
//   kills  - number of sunk enemies of the target ship types per sortie (trialMetrics.kills)
// Wave 52 (geminireview §35 A): a nodeS target may also be a reachable non-battle node (resource / empty / whirlpool / dead end,
// e.g. 7-4 O) or a battle node with the pseudo-rank 'reach' ("J:到达"): such a target counts arrivals instead of wins
// (minRank REACH_RANK; costPerNodeS then is the cost per arrival). Specs without reach targets are unchanged.
// Count objectives use the paired z test only (pairedCompare.mcnemarZ is a sign test and misjudges counts, design_C §2.3).
// Wave 31 (C2b): cost-ratio versions of the count objectives (resources per target unit, like costPerS = resources per boss S):
//   costPerNodeS - E[compositeCost] / E[nodeWins]  (same targets as nodeS: --target-nodes)
//   costPerKill  - E[compositeCost] / E[kills]     (same targets as kills: --target-stype / --kill-scope)
// Minimum target rate minRate (count per sortie, default DEFAULT_MIN_RATE) plays the role of costPerS's minS. ratioSpecOf()
// describes all three ratio objectives (costPerS included) for the optimizer's generic ratio code paths.
const { STYPE, STYPE_ZH } = require('../rules/constants');

// Wave 61: 'tp' = transport gauge (mapDef.gauge.tp): fewest expected sorties to deplete the TP left. Scalar / rates key
// 'tpScore' = 100 / E[N] (gauge clears per 100 sorties, higher = better; engine runMonteCarlo), paired per-trial metric =
// trialMetrics.tpScore (pseudo-values of 1 / E[N], delta method: a 'rate'-kind objective with the z test only, no McNemar).
// Composite cost is its tie-break through the generic costTieBreak (equal E[N], e.g. two plans that both clear in 3 S runs).
// Wave 61b: 'costPerTpClear' (= tp + --per-cost) = lowest expected composite cost to empty the TP left, E[N] x E[cost per sortie]
// (Wald; engine transport.costToClear). A ratio objective on the cost-count code paths (ratioSpecOf: count: true) whose denominator
// is the per-trial pseudo-value of 1 / E[N] (trialMetrics.tpScore): mean(cost) / mean(y) = E[cost] x E[N], so the generic paired
// linearized test (pairedLinearizedCostRatio) tests the clear cost itself. Its 'count' is gauge clears per sortie (1 / E[N]);
// optional floor maxSorties (E[N] <= K). A plan that never delivers TP has no clear cost: infeasible, ranked last.
const VALID_OBJECTIVES = ['bossS', 'bossA', 'bossFlagKill', 'costPerS', 'nodeS', 'kills', 'costPerNodeS', 'costPerKill', 'tp', 'costPerTpClear'];
const TP_OBJECTIVES = new Set(['tp', 'costPerTpClear']);
const isTpObjective = (o) => TP_OBJECTIVES.has(o);
const isTpCostObjective = (o) => o === 'costPerTpClear';
// gauge clears per sortie (1 / E[N]; 0 = never delivers) from a run's transport block (expectedSorties: 3 decimals)
const tpClearsPerSortie = (res) => { const n = res && res.transport ? res.transport.expectedSorties : null; return n > 0 ? 1 / n : 0; };
const MAX_SORTIES_MAX = 1000;
const maxSortiesOf = (c) => (c && c.maxSorties != null && c.maxSorties !== '' ? Number(c.maxSorties) : null);
const COUNT_OBJECTIVES = new Set(['nodeS', 'kills']);
// Wave 31 (C2b): cost-per-target objective -> its count objective (null-prototype map: no inherited keys)
const COST_COUNT_OBJECTIVES = Object.freeze(Object.assign(Object.create(null), { costPerNodeS: 'nodeS', costPerKill: 'kills' }));
const RATIO_OBJECTIVES = new Set(['costPerS', 'costPerNodeS', 'costPerKill', 'costPerTpClear']);
const DEFAULT_MIN_RATE = 0.1; // target units per sortie (10 per 100 sorties); 120 units at the 1200-trial confirmation
const MIN_RATE_MAX = 100;
// Scalar range of feasible cost-count plans: [COST_COUNT_SCORE_FLOOR, 1e5); infeasible plans score -1e6 + rate x 1000 <= -9e5,
// so an absurdly expensive feasible plan (cost per unit > 9e5) still ranks above every infeasible one
const COST_COUNT_SCORE_FLOOR = -8e5;
const BATTLE_NODE_TYPES = new Set(['battle', 'boss', 'air_raid', 'aerial_battle', 'night_start']);
const RANKS = ['S', 'A', 'B'];
// Wave 52: pseudo-rank of a reach target (canonical spelling in specs / engine; shown as 到达). Input aliases: reach / R / 到达.
const REACH_RANK = 'reach';
const REACH_ALIASES = new Set(['REACH', 'R', '到达', '到達']);
const KILL_SCOPES = ['all', 'route', 'boss'];
// Target ship-type aliases (enemy stype codes, same grouping as the engine's KILL_GROUPS)
const STYPE_ALIASES = {
  AP: [15], SS: [13, 14], SUB: [13, 14], CV: [7, 11, 18], CVALL: [7, 11, 18],
  DE: [1], DD: [2], CL: [3], CLT: [4], CA: [5], CAV: [6], CVL: [7], FBB: [8], BB: [9, 12], BBV: [10], CVN: [11], CVB: [18], AV: [16], SSV: [14],
};
const STYPE_GROUP_LABEL = { AP: '补给AP', SS: '潜艇', SUB: '潜艇', CV: '空母', CVALL: '空母' };

const objectiveKind = (o) => (RATIO_OBJECTIVES.has(o) ? 'ratio' : COUNT_OBJECTIVES.has(o) ? 'count' : 'rate');
const isCountObjective = (o) => COUNT_OBJECTIVES.has(o);
// Wave 31: count objective behind a (cost-)count objective: nodeS / kills / costPerNodeS -> 'nodeS' / costPerKill -> 'kills'
const countBaseOf = (o) => (COUNT_OBJECTIVES.has(o) ? o : (typeof o === 'string' && COST_COUNT_OBJECTIVES[o]) || null);
// Objective whose metric is a target count (needs metricTargets, target routing, z-only tests)
const isCountTarget = (o) => countBaseOf(o) != null;
const isCostCountObjective = (o) => typeof o === 'string' && COST_COUNT_OBJECTIVES[o] != null;
const isRatioObjective = (o) => RATIO_OBJECTIVES.has(o);
// Objective the template optimizer ranks by (its baseline role): the cost-count objectives rank by their count there
// (costPerS keeps its own name; the template optimizer always treated it as boss S)
const templateObjectiveOf = (o) => (isCostCountObjective(o) ? COST_COUNT_OBJECTIVES[o] : isTpCostObjective(o) ? 'tp' : o); // (Wave 61b)
// trialMetrics / rates key of the objective (costPerS -> 'bossS', as before; costPerNodeS -> 'nodeWins', costPerKill -> 'kills')
function metricKeyOf(o) {
  if (TP_OBJECTIVES.has(o)) return 'tpScore'; // Wave 61
  if (o === 'bossA') return 'bossA';
  if (o === 'bossFlagKill') return 'bossFlagKill';
  if (o === 'nodeS') return 'nodeWins';
  if (o === 'kills') return 'kills';
  const base = isCostCountObjective(o) ? COST_COUNT_OBJECTIVES[o] : null;
  if (base) return base === 'kills' ? 'kills' : 'nodeWins';
  return 'bossS';
}
// costTieBreak primary key (bossA / costPerS -> 'bossA', the old special case of Stage 3 confirmation)
function tieBreakKeyOf(o) {
  if (o === 'bossA' || o === 'costPerS') return 'bossA';
  return metricKeyOf(o);
}
// McNemar (sign test) only for 0/1 metrics: never for target counts (nodeS / kills and their cost versions)
const allowMcNemar = (o) => !isCountTarget(o) && !TP_OBJECTIVES.has(o); // (Wave 61: TP pseudo-values are not 0/1 either)
// Mean per sortie of a count objective (0 when the evaluation carries no target metrics)
function countMean(res, o) {
  if (TP_OBJECTIVES.has(o)) return tpClearsPerSortie(res); // (Wave 61b: gauge clears per sortie)
  const tm = res && res.targetMetrics;
  const x = tm && ((countBaseOf(o) || o) === 'kills' ? tm.kills : tm.nodeWins);
  return x ? x.mean : 0;
}
// Wave 31: engine cost per target unit (targetMetrics.<nodeWins|kills>.costPer; null when the count is 0 / no targets)
function costPerTargetOf(res, o) {
  if (TP_OBJECTIVES.has(o)) return res && res.transport && res.transport.costToClear != null ? res.transport.costToClear : null; // (Wave 61b)
  const tm = res && res.targetMetrics;
  const x = tm && ((countBaseOf(o) || o) === 'kills' ? tm.kills : tm.nodeWins);
  return x && x.costPer != null ? x.costPer : null;
}
function costPerTargetCIOf(res, o) {
  if (TP_OBJECTIVES.has(o)) return res && res.transport && Array.isArray(res.transport.costToClearCI95) ? res.transport.costToClearCI95 : null; // (Wave 61b)
  const tm = res && res.targetMetrics;
  const x = tm && ((countBaseOf(o) || o) === 'kills' ? tm.kills : tm.nodeWins);
  return x && Array.isArray(x.costPerCI95) ? x.costPerCI95 : null;
}
// Minimum target rate of the cost-count objectives (count per sortie)
function minRateOf(c) {
  return c && c.minRate != null && c.minRate !== '' ? Number(c.minRate) : DEFAULT_MIN_RATE;
}
// Wave 31: one description of a ratio objective for the optimizer's generic cost-ratio code paths (null otherwise).
//   key       trialMetrics key of the denominator ('bossS' | 'nodeWins' | 'kills')
//   minRate   feasibility threshold on rateOf (costPerS: minS in %, default 80; count: minRate per sortie, default 0.1)
//   rateOf    feasibility / display rate (costPerS: rates.bossS in %; count: mean per sortie)
//   costPerOf reported ratio (costPerS: avgCost.costPerBossS; count: targetMetrics.<key>.costPer)
//   allowMcNemar / aFallback: costPerS keeps its McNemar branch and the boss-A climb at S = 0; counts use the paired z only
function ratioSpecOf(o, c) {
  if (o === 'costPerS') {
    return {
      objective: o, base: 'bossS', key: 'bossS', count: false, allowMcNemar: true, aFallback: true,
      minRate: c && c.minS != null ? Number(c.minS) : 80,
      rateOf: (ev) => ev.rates.bossS,
      costPerOf: (ev) => ev.avgCost.costPerBossS,
      costPerCIOf: (ev) => ev.avgCost.costPerBossSCI95 || null,
    };
  }
  if (isTpCostObjective(o)) {
    // Wave 61b: clear cost of a transport gauge (count: true -> the cost-count code paths); minRate = 1 / maxSorties (E[N] <= K)
    const ms = maxSortiesOf(c);
    return {
      objective: o, base: 'tp', key: 'tpScore', count: true, allowMcNemar: false, aFallback: false,
      minRate: ms ? 1 / ms - 1e-9 : 0,
      rateOf: tpClearsPerSortie,
      costPerOf: (ev) => costPerTargetOf(ev, o),
      costPerCIOf: (ev) => costPerTargetCIOf(ev, o),
      belowMinText: ms ? `期望清空出击上限 ${ms} 次` : null,
      belowMinWarning: (ev) => `期望清空出击 ${ev && ev.transport && ev.transport.expectedSorties != null ? ev.transport.expectedSorties : '∞'} 次超过上限 ${ms} 次（--max-sorties），成本对比仅供参考。`,
    };
  }
  if (!isCostCountObjective(o)) return null;
  const base = COST_COUNT_OBJECTIVES[o];
  return {
    objective: o, base, key: base === 'kills' ? 'kills' : 'nodeWins', count: true, allowMcNemar: false, aFallback: false,
    minRate: minRateOf(c),
    rateOf: (ev) => countMean(ev, base),
    costPerOf: (ev) => costPerTargetOf(ev, base),
    costPerCIOf: (ev) => costPerTargetCIOf(ev, base),
  };
}
// Scalar used for sorting / diversity floors. rate / ratio branches are the original expressions; count = 100 x mean
// ("per hundred sorties", the same scale as percentage points).
function objectiveScalar(res, o, c) {
  if (o === 'costPerS') {
    const minS = c && c.minS != null ? Number(c.minS) : 80;
    // Wave 62 (audit62 O6): a plan without any boss S has no cost per S -- infeasible even with --min-s 0 (it used to score
    // 1e5 - 99999 = 1 and rank above real plans costing > 99999 per S), as in the cost-count branch below; clear costs whose
    // 1e5 - cost would fall under the floor keep their order on a log scale above every infeasible plan (= the TP branch).
    const s = res.rates.bossS;
    const cp = res.avgCost.costPerBossS;
    if (s < minS || !(s > 0) || cp == null) return -1e6 + s * 1000;
    return 1e5 - cp >= COST_COUNT_SCORE_FLOOR ? 1e5 - cp : COST_COUNT_SCORE_FLOOR - Math.log10(cp);
  }
  if (o === 'bossA') return res.rates.bossA;
  if (o === 'bossFlagKill') return res.rates.bossFlagKill;
  if (o === 'tp') return (res.rates && res.rates.tpScore) || 0; // Wave 61 (100 / E[N]; 0 = never delivers)
  if (isTpCostObjective(o)) {
    // Wave 61b: costPerS / cost-count shape (infeasible: never delivers or E[N] above maxSorties -> -1e6 + clears x 1000, ranked last);
    // clear costs above 9e5 (hopeless plans) keep their order below the feasible floor on a log scale (still above every infeasible plan)
    const rs = ratioSpecOf(o, c);
    const m = rs.rateOf(res);
    const cp = rs.costPerOf(res);
    if (m < rs.minRate || !(m > 0) || cp == null) return -1e6 + m * 1000;
    return 1e5 - cp >= COST_COUNT_SCORE_FLOOR ? 1e5 - cp : COST_COUNT_SCORE_FLOOR - Math.log10(cp);
  }
  if (COUNT_OBJECTIVES.has(o)) return 100 * countMean(res, o);
  if (isCostCountObjective(o)) {
    // Wave 31: same shape as costPerS (infeasible below minRate: -1e6 + rate x 1000, rate <= MIN_RATE_MAX keeps it < -9e5).
    // A plan without any target unit is infeasible even with minRate 0 (its cost per unit is undefined, review P3-5a).
    const m = countMean(res, o);
    const cp = costPerTargetOf(res, o);
    if (m < minRateOf(c) || !(m > 0) || cp == null) return -1e6 + m * 1000;
    return Math.max(COST_COUNT_SCORE_FLOOR, 1e5 - cp);
  }
  return res.rates.bossS;
}
// Display value on the percentage scale (rates) or per-sortie count (count objectives)
function metricValue(res, o) {
  if (isCountTarget(o)) return countMean(res, o);
  return res.rates[metricKeyOf(o)];
}
// Wave 61: expected sorties to clear the TP left (null without a transport block / when nothing is ever delivered)
const expectedSortiesOf = (res) => (res && res.transport && res.transport.expectedSorties != null ? res.transport.expectedSorties : null);
// Wave 61: a TP objective needs a map with a transport gauge (400 otherwise) and a phase where the gauge still stands
function checkTpObjective(objective, mapDef, gaugePhase) {
  const g = mapDef && mapDef.gauge;
  // (Wave 61b) a transport gauge is not depleted by sinking the boss flagship: the kill rate is no target there
  if (objective === 'bossFlagKill' && g && Number.isInteger(g.tp)) throw badInput(`${mapDef.id} 为运输血条（TP ${g.tp}），按 TP 运输削减、不按击沉 Boss 旗舰计，目标 bossFlagKill（斩杀率）无意义；请用 --obj tp（或 --obj tp --per-cost）`);
  if (!TP_OBJECTIVES.has(objective)) return;
  if (!(g && Number.isInteger(g.tp))) throw badInput(`目标 ${objective} 只用于运输血条（TP）海域（${mapDef ? mapDef.id : '?'} 没有运输血条）`);
  if (gaugePhase === 'post' || gaugePhase === 'all') throw badInput(`目标 ${objective} 需要运输血条未破坏的阶段（pre / final），当前 phase=${gaugePhase}`);
}
// Wave 61: one-line hint on a transport map optimised with another objective (CLI line / HTTP notice field); null otherwise
function tpObjectiveHint(objective, mapDef) {
  const g = mapDef && mapDef.gauge;
  if (TP_OBJECTIVES.has(objective) || !(g && Number.isInteger(g.tp))) return null;
  return `${mapDef.id} 为运输血条（TP ${g.tp}），当前目标 ${objective || 'bossS'} 不考虑运输量；按期望出击次数配运输装备请用 --obj tp（HTTP objective: "tp"）`;
}

function badInput(msg) {
  const err = new Error(msg);
  err.statusCode = 400;
  err.code = 'INVALID_OPTIMIZER_INPUT';
  return err;
}
const battleNodesOf = (mapDef) => Object.entries((mapDef && mapDef.nodes) || {}).filter(([, n]) => n && BATTLE_NODE_TYPES.has(n.type)).map(([k]) => k).sort();
// Wave 52: node ids the map's route() can return = string literals of its source plus the declared choice options (every map
// module writes its destinations as literals; phase-split maps such as 7-2-1 / 7-3-1 list nodes of the other phase in `nodes`
// that their route never returns). Cached per mapDef. Empty set (a route without literals) = unknown -> no reachability check.
const routeDestCache = new WeakMap();
function routeDestNodesOf(mapDef) {
  if (!mapDef || typeof mapDef.route !== 'function') return new Set();
  const hit = routeDestCache.get(mapDef);
  if (hit) return hit;
  const out = new Set();
  const nodes = mapDef.nodes || {};
  for (const m of String(mapDef.route).matchAll(/['"`]([A-Z][A-Z0-9]?\d*)['"`]/g)) if (nodes[m[1]] && m[1] !== 'START') out.add(m[1]);
  for (const c of Object.values(mapDef.choices || {})) for (const o of (c && c.options) || []) if (nodes[o]) out.add(o);
  routeDestCache.set(mapDef, out);
  return out;
}
// Wave 52: reachable non-battle nodes (valid reach targets of --target-nodes), sorted
function reachNodesOf(mapDef) {
  const dest = routeDestNodesOf(mapDef);
  return Object.entries((mapDef && mapDef.nodes) || {})
    .filter(([k, n]) => k !== 'START' && n && !BATTLE_NODE_TYPES.has(n.type) && (!dest.size || dest.has(k)))
    .map(([k]) => k).sort();
}
const isReachRank = (r) => r === REACH_RANK;
// Wave 52: does a metricTargets spec hold a reach target (non-battle node or explicit :到达)?
const hasReachTargets = (mt) => !!(mt && (mt.nodes || []).some((t) => t && isReachRank(t.minRank)));
// Wave 52: target nodes the optimizer's LoS top-up aims at (routeLoSTarget goal mode): every target node when the spec holds a
// reach target, else null (boss-route target, the pre-Wave-52 behaviour of nodeS / kills runs)
function losGoalNodesOf(mt) {
  if (!hasReachTargets(mt)) return null;
  return [...new Set(mt.nodes.map((t) => t.node).filter((n) => n !== '*'))].sort();
}
const rankText = (r) => (isReachRank(r) ? '到达' : (r || 'S'));
// Wave 52: noun of a node-target count: 胜 (rank targets only) / 到达 (reach only) / 胜或到达 (mixed)
function nodeTargetNoun(mt) {
  const ns = (mt && mt.nodes) || [];
  const r = ns.filter((t) => isReachRank(t.minRank)).length;
  return !r ? '胜' : r === ns.length ? '到达' : '胜或到达';
}
// Wave 28 (P3-i): en-route nodes where an extra night battle is possible: plain battles and two-round aerial battles (航空戦, 1-6 D / F / L,
// 5-2 I: the night choice comes after the 2nd air round when an enemy is left, wikiwiki「戦闘について」; geminireview3 §104). Air raids
// (長距離空襲戦) have no night phase, night_start nodes already are night battles.
const NIGHT_ELIGIBLE_TYPES = new Set(['battle', 'aerial_battle']);
const nightEligibleNodesOf = (mapDef) => Object.entries((mapDef && mapDef.nodes) || {}).filter(([, n]) => n && NIGHT_ELIGIBLE_TYPES.has(n.type)).map(([k]) => k).sort();
// §104: the aerial-battle nodes among `nightNodes` (null: none). Only there is a formation a choice between night accuracy and fleet AA;
// an aerial battle without a night battle is air phases only, like an air raid (optimizer.airRaidNodeForms).
function nightAirNodesOf(mapDef, nightNodes) {
  const out = (Array.isArray(nightNodes) ? nightNodes : []).filter((n) => { const nd = mapDef && mapDef.nodes && mapDef.nodes[n]; return !!nd && nd.type === 'aerial_battle'; });
  return out.length ? [...new Set(out)].sort() : null;
}
function checkNightNodes(list, mapDef, label = '--night-nodes') {
  const ok = nightEligibleNodesOf(mapDef);
  const battle = battleNodesOf(mapDef);
  for (const n of list) {
    if (typeof n !== 'string' || !ok.includes(n)) {
      const t = mapDef && mapDef.nodes && typeof n === 'string' && mapDef.nodes[n] ? mapDef.nodes[n].type : null;
      const why = t === 'boss' ? '是 Boss 点（Boss 夜战由 --no-night / nightOnBoss 控制）'
        : t === 'air_raid' ? '是空袭点（没有夜战阶段）'
          : t === 'night_start' ? '是夜战点（本来就是夜战）'
            : battle.includes(n) ? '不能追加夜战' : '不是战斗点';
      throw badInput(`${label}: ${mapDef.id} 的 ${JSON.stringify(n)} ${why}（可用道中战斗点: ${ok.join(', ') || '无'}）`);
    }
  }
  return [...new Set(list)].sort();
}
const bossNodeOf = (mapDef) => (Object.entries((mapDef && mapDef.nodes) || {}).find(([, n]) => n && n.type === 'boss') || [])[0] || null;

// "H,I,J:A,L" | "*" | "*:A" | "3-3:G:A" (map prefix must match) | ["H", "I:A"] | [{node, minRank}] -> [{node, minRank}]
function parseTargetNodes(raw, mapDef) {
  if (raw == null || raw === '') return null;
  let items;
  if (Array.isArray(raw)) items = raw;
  else if (typeof raw === 'string') items = raw.split(/[,，\s]+/).map((x) => x.trim()).filter(Boolean);
  else throw badInput(`--target-nodes 无效: ${JSON.stringify(raw)}（例: H,I,J:A,L 或 *）`);
  if (!items.length) throw badInput('--target-nodes 不能为空（例: H,I,J:A,L 或 *）');
  const battle = mapDef ? battleNodesOf(mapDef) : null;
  const reachable = mapDef ? reachNodesOf(mapDef) : null; // Wave 52: reach targets (non-battle nodes)
  const out = [];
  const seen = new Set();
  for (const it of items) {
    let node, rank;
    let rankGiven = false;
    if (it && typeof it === 'object') {
      node = String(it.node || '').trim();
      rankGiven = it.minRank != null && it.minRank !== '';
      rank = rankGiven ? String(it.minRank).toUpperCase() : 'S';
    } else if (typeof it === 'string') {
      const parts = it.split(':').map((x) => x.trim());
      // leading map id: "3-3:G:A" / "3-3:G" (P3-j) — node names are letters, map ids look like 3-3 / 7-2-2
      if ((parts.length === 3 || parts.length === 2) && /^\d+-\d+(-\d+)?$/.test(parts[0])) {
        if (mapDef && parts[0] !== mapDef.id) throw badInput(`--target-nodes "${it}" 的海域 ${parts[0]} 与目标海域 ${mapDef.id} 不一致`);
        parts.shift();
      }
      if (parts.length > 2) throw badInput(`--target-nodes 无法识别 "${it}"（格式: 节点[:评价]，如 H 或 J:A）`);
      node = parts[0];
      rankGiven = parts[1] != null && parts[1] !== '';
      rank = rankGiven ? parts[1].toUpperCase() : 'S';
    } else {
      throw badInput(`--target-nodes 无法识别 ${JSON.stringify(it)}`);
    }
    if (!node) throw badInput('--target-nodes 存在空节点名');
    if (node !== '*') node = node.toUpperCase();
    if (REACH_ALIASES.has(rank)) rank = REACH_RANK;
    if (rank !== REACH_RANK && !RANKS.includes(rank)) throw badInput(`--target-nodes "${node}" 的评价 "${rank}" 无效（可选 S / A / B / 到达）`);
    if (node === '*' && rank === REACH_RANK) throw badInput('--target-nodes 的 * 表示全部战斗点的胜场，不能用 :到达（请逐个列出节点）');
    if (battle && node !== '*' && !battle.includes(node)) {
      // Wave 52: a reachable non-battle node is a reach target (arrival counts; no rank)
      if (reachable.includes(node)) {
        if (rankGiven && rank !== REACH_RANK) throw badInput(`--target-nodes: ${mapDef.id} 的 "${node}" 不是战斗点，只计到达，不能要求评价 ${rank}（写 ${node} 或 ${node}:到达）`);
        rank = REACH_RANK;
      } else {
        const nd = mapDef.nodes && mapDef.nodes[node];
        const why = nd && node !== 'START' ? `${node} 是当前海域路线不会经过的非战斗点；` : '';
        throw badInput(`--target-nodes: ${mapDef.id} 没有战斗点 "${node}"（${why}可用战斗点: ${battle.join(', ')}${reachable.length ? `；可到达的非战斗点（计到达）: ${reachable.join(', ')}` : ''}）`);
      }
    }
    if (seen.has(node)) throw badInput(`--target-nodes 重复的节点 "${node}"`);
    seen.add(node);
    out.push({ node, minRank: rank });
  }
  if (seen.has('*') && out.length > 1) throw badInput('--target-nodes 的 * 表示全部战斗点，不能与具体节点同时使用');
  // (minRank REACH_RANK only where needed: rank-only specs keep their exact pre-Wave-52 objects)
  return out;
}

// "AP" | "SS,CV" | "15,13" | [15] -> sorted unique enemy stype list
function parseTargetStype(raw) {
  if (raw == null || raw === '') return null;
  const items = Array.isArray(raw) ? raw : String(raw).split(/[,，+/\s]+/).map((x) => x.trim()).filter(Boolean);
  if (!items.length) throw badInput('--target-stype 不能为空（例: AP / SS / CV / 15）');
  const set = new Set();
  for (const it of items) {
    if (typeof it === 'number' || /^\d+$/.test(String(it))) {
      const n = Number(it);
      if (!Number.isInteger(n) || n < 1 || n > 22) throw badInput(`--target-stype 舰种编号 ${it} 无效（1~22）`);
      set.add(n);
      continue;
    }
    const k = String(it).toUpperCase();
    if (!STYPE_ALIASES[k]) throw badInput(`--target-stype 无法识别 "${it}"（可用: AP, SS, CV, ${Object.keys(STYPE_ALIASES).filter((x) => !['AP', 'SS', 'CV', 'SUB', 'CVALL'].includes(x)).join(', ')} 或舰种编号）`);
    for (const st of STYPE_ALIASES[k]) set.add(st);
  }
  return [...set].sort((a, b) => a - b);
}
function parseKillScope(raw) {
  if (raw == null || raw === '') return 'all';
  if (!KILL_SCOPES.includes(raw)) throw badInput(`--kill-scope 无效: ${JSON.stringify(raw)}（可选 all / route / boss）`);
  return raw;
}

// Engine metricTargets for an objective (only nodeS / kills; undefined otherwise). Validates (400) against the map.
// c.targetNodes / c.targetStype / c.killScope are the raw library inputs (strings or arrays).
function metricTargetsFor(mapDef, c = {}) {
  const o = c.objective;
  const base = countBaseOf(o); // Wave 31: costPerNodeS / costPerKill use the targets of nodeS / kills
  if (!base) return undefined;
  if (base === 'nodeS') {
    const nodes = parseTargetNodes(c.targetNodes, mapDef);
    if (!nodes) throw badInput(`目标 ${o} 需要指定目标节点（CLI --target-nodes / HTTP targetNodes，例: H,I,J,L；* = 全部战斗点；非战斗点如 7-4 O 计到达）`);
    return { nodes, stypes: [], scope: 'all' };
  }
  const stypes = parseTargetStype(c.targetStype);
  if (!stypes) throw badInput(`目标 ${o} 需要指定目标舰种（CLI --target-stype / HTTP targetStype，例: AP / SS / CV）`);
  return { nodes: [], stypes, scope: parseKillScope(c.killScope) };
}
// Wave 31: minRate (count per sortie) of the cost-count objectives. undefined -> null (default applies); invalid -> 400.
// Rejected for every other objective (its unit would be meaningless there).
function checkMinRate(raw, objective) {
  if (raw === undefined || raw === null || raw === '') return null;
  const n = typeof raw === 'number' ? raw : (typeof raw === 'string' && /^\s*(\d+\.?\d*|\.\d+)\s*$/.test(raw) ? Number(raw) : NaN);
  if (!Number.isFinite(n) || n < 0 || n > MIN_RATE_MAX) throw badInput(`参数 minRate 非法: ${JSON.stringify(raw)}（应为 0~${MIN_RATE_MAX} 的数值，单位: 次或艘/出击）`);
  if (!isCostCountObjective(objective)) throw badInput('minRate（CLI --min-rate）仅在 objective 为 costPerNodeS / costPerKill 时使用（costPerS 用 minS / --min-s）');
  return n;
}
// Wave 61b: maxSorties (expected sorties to empty the TP left, upper bound) of costPerTpClear. undefined -> null (no bound); invalid /
// another objective -> 400.
function checkMaxSorties(raw, objective) {
  if (raw === undefined || raw === null || raw === '') return null;
  const n = typeof raw === 'number' ? raw : (typeof raw === 'string' && /^\s*(\d+\.?\d*|\.\d+)\s*$/.test(raw) ? Number(raw) : NaN);
  if (!Number.isFinite(n) || n < 1 || n > MAX_SORTIES_MAX) throw badInput(`参数 maxSorties 非法: ${JSON.stringify(raw)}（应为 1~${MAX_SORTIES_MAX} 的数值，单位: 次出击）`);
  if (!isTpCostObjective(objective)) throw badInput('maxSorties（CLI --max-sorties，期望清空出击次数上限）仅在 objective 为 costPerTpClear（--obj tp --per-cost）时使用');
  return n;
}
// Wave 31: --per-cost / perCost: the cost-ratio version of an objective (bossS -> costPerS, nodeS -> costPerNodeS,
// kills -> costPerKill; already a ratio objective -> unchanged); bossA / bossFlagKill have none -> 400
function perCostObjectiveOf(o) {
  const x = o || 'bossS';
  if (RATIO_OBJECTIVES.has(x)) return x;
  if (x === 'bossS') return 'costPerS';
  if (x === 'nodeS') return 'costPerNodeS';
  if (x === 'kills') return 'costPerKill';
  if (x === 'tp') return 'costPerTpClear'; // (Wave 61b)
  throw badInput(`--per-cost / perCost 不适用于目标 ${x}（可用于 bossS / nodeS / kills / tp，分别对应 costPerS / costPerNodeS / costPerKill / costPerTpClear）`);
}
// Wave 31: vsTop1 of the cost-count objectives (shape of rng.buildVsTop1CostPerS, generic field names).
// costCmp = { delta: candidate - #1 cost per target unit (negative = cheaper), se, z (> 0 = candidate cheaper) } | null
// (cost per unit undefined); cntCmp = pairedCompare(#1 count, candidate count); opts.feasible = candidate count >= minRate.
// Review P3-5b: tied = neither the cost per unit nor the count differs significantly; better = significantly cheaper per
// unit AND feasible AND no significant count drop (an infeasible or much-lower-count challenger is never "better").
function buildVsTop1CostCount(objective, costCmp, cntCmp, opts = {}) {
  const z = costCmp ? costCmp.z : 0;
  const zCount = cntCmp.se > 1e-12 ? Number(cntCmp.z.toFixed(2)) : null;
  const countSignificant = zCount != null ? Math.abs(cntCmp.z) >= 1.96 : cntCmp.meanDiff !== 0;
  const countDrop = countSignificant && cntCmp.meanDiff < 0;
  const feasible = opts.feasible !== false;
  return {
    metric: objective,
    kind: 'costCount',
    deltaPct: null,
    ci95Pct: null,
    deltaCostPer: costCmp ? Number(costCmp.delta.toFixed(1)) : null,
    ci95CostPer: costCmp ? Number((1.96 * costCmp.se).toFixed(1)) : null,
    z: costCmp ? (costCmp.se > 1e-12 ? Number(z.toFixed(2)) : (costCmp.delta === 0 ? 0 : null)) : null,
    tied: costCmp ? Math.abs(z) < 1.96 && !countSignificant : false,
    better: costCmp ? z >= 1.96 && feasible && !countDrop : false,
    costPerUndefined: !costCmp,
    feasible,
    countSignificant,
    delta: Number(cntCmp.meanDiff.toFixed(3)),
    ci95: Number(cntCmp.ci95.toFixed(3)),
    zCount,
  };
}
// Display / statistics metric targets (sim, or opt display): both lists optional, no objective needed
function metricTargetsFromInputs(mapDef, c = {}) {
  const nodes = parseTargetNodes(c.targetNodes, mapDef);
  const stypes = parseTargetStype(c.targetStype);
  if (!nodes && !stypes) return undefined;
  return { nodes: nodes || [], stypes: stypes || [], scope: parseKillScope(c.killScope) };
}
// Stable signature for evalKey (appended only when metric targets exist)
function metricTargetsSig(mt) {
  if (!mt) return '';
  const n = (mt.nodes || []).map((t) => `${t.node}:${t.minRank || 'S'}`).sort().join(',');
  const s = (mt.stypes || []).slice().sort((a, b) => a - b).join(',');
  return `${n}/${s}/${mt.scope || 'all'}`;
}
function stypeListText(stypes) {
  const s = (stypes || []).slice().sort((a, b) => a - b);
  const key = s.join(',');
  for (const [g, ids] of Object.entries({ AP: [15], SS: [13, 14], CV: [7, 11, 18] })) if (ids.join(',') === key) return STYPE_GROUP_LABEL[g];
  return s.map((st) => (st === 15 ? '补给AP' : STYPE_ZH[st] || `#${st}`)).join('/');
}
function targetSpecText(mt, mapDef) {
  if (!mt) return '';
  const parts = [];
  if (mt.nodes && mt.nodes.length) {
    const boss = bossNodeOf(mapDef);
    parts.push(`节点 [${mt.nodes.map((t) => `${t.node === '*' ? '全部战斗点' : t.node + (t.node === boss ? '★' : '')}:${rankText(t.minRank)}`).join(', ')}]`);
  }
  if (mt.stypes && mt.stypes.length) parts.push(`击沉 ${stypeListText(mt.stypes)}${mt.scope && mt.scope !== 'all' ? `（${mt.scope === 'route' ? '仅道中' : '仅 Boss'}）` : ''}`);
  return parts.join(' + ');
}

// Does the objective's target involve submarines (target nodes with sub-containing comps, or SS / SSV kill targets)?
function targetInvolvesSubs(mapDef, mt, enemyMaster) {
  if (!mt) return false;
  if ((mt.stypes || []).some((st) => st === STYPE.SS || st === STYPE.SSV)) return true;
  const nodes = (mt.nodes || []).some((t) => t.node === '*') ? battleNodesOf(mapDef) : (mt.nodes || []).map((t) => t.node);
  for (const n of nodes) {
    const nd = mapDef.nodes[n];
    for (const comp of (nd && nd.comps) || []) {
      if ((comp.ships || []).some((id) => enemyMaster[id] && (enemyMaster[id].stype === STYPE.SS || enemyMaster[id].stype === STYPE.SSV))) return true;
    }
  }
  return false;
}
// Stage 1 routing proxy weights: node -> weight added per visit (nodeS: 1 per target node; kills: mean number of target-type
// ships over the node's wiki comps, equal weights, no empirical data — a routing proxy only).
function targetWeightsFor(mapDef, mt, enemyMaster) {
  if (!mt) return null;
  const w = {};
  if (mt.nodes && mt.nodes.length) {
    const all = mt.nodes.some((t) => t.node === '*');
    for (const n of all ? battleNodesOf(mapDef) : mt.nodes.map((t) => t.node)) w[n] = (w[n] || 0) + 1;
  }
  if (mt.stypes && mt.stypes.length) {
    const set = new Set(mt.stypes);
    for (const n of battleNodesOf(mapDef)) {
      const nd = mapDef.nodes[n];
      if (mt.scope === 'route' && nd.type === 'boss') continue;
      if (mt.scope === 'boss' && nd.type !== 'boss') continue;
      const comps = nd.comps || [];
      if (!comps.length) continue;
      let tot = 0;
      for (const comp of comps) tot += (comp.ships || []).filter((id) => enemyMaster[id] && set.has(enemyMaster[id].stype)).length;
      if (tot > 0) w[n] = (w[n] || 0) + tot / comps.length;
    }
  }
  return w;
}
// Compact count formatting ("0.83", "1.37", "0.004")
function fmtCount(x) {
  if (x == null || !Number.isFinite(x)) return '-';
  const a = Math.abs(x);
  if (a >= 10) return x.toFixed(1);
  if (a >= 0.1 || a === 0) return x.toFixed(2);
  return x.toFixed(3);
}
const COUNT_UNIT = { nodeS: '次/出击', kills: '艘/出击', costPerNodeS: '次/出击', costPerKill: '艘/出击', costPerTpClear: '次清空/出击' };
// Wave 31: "cost per <target unit>" label of the cost-count objectives (CLI / UI)
const COST_PER_LABEL = { nodeS: '每次目标胜', kills: '每艘目标击沉', costPerNodeS: '每次目标胜', costPerKill: '每艘目标击沉', costPerTpClear: '清空期望' };
// Short Chinese objective names (CLI / UI headers)
const OBJECTIVE_ZH = {
  bossS: 'Boss S胜率', bossA: 'Boss A胜+率', bossFlagKill: 'Boss 斩杀率', costPerS: '每次Boss S胜资源成本',
  nodeS: '指定节点胜场均次数', kills: '指定舰种场均击沉', costPerNodeS: '每次目标节点胜资源成本', costPerKill: '每艘目标击沉资源成本',
  tp: '运输条期望出击次数', // Wave 61
  costPerTpClear: '运输条清空期望综合成本', // Wave 61b
};
// Wave 52: COST_PER_LABEL for a concrete spec (nodeS family with reach targets: 每次目标到达 / 每次目标胜或到达)
function costPerLabelOf(o, mt) {
  if (countBaseOf(o) === 'nodeS' && hasReachTargets(mt)) return `每次目标${nodeTargetNoun(mt)}`;
  return COST_PER_LABEL[o] || '每单位';
}
// Compact cost-per-unit formatting (0.1 resolution below 1000)
function fmtCostPer(x) {
  if (x == null || !Number.isFinite(x)) return '-';
  return Math.abs(x) >= 1000 ? String(Math.round(x)) : x.toFixed(1);
}

module.exports = {
  TP_OBJECTIVES,      // Wave 61
  isTpObjective,      // Wave 61
  isTpCostObjective, checkMaxSorties, maxSortiesOf, tpClearsPerSortie, MAX_SORTIES_MAX, // Wave 61b
  expectedSortiesOf,  // Wave 61
  checkTpObjective,   // Wave 61
  tpObjectiveHint,    // Wave 61
  REACH_RANK,
  isReachRank,
  hasReachTargets,
  losGoalNodesOf,
  reachNodesOf,
  routeDestNodesOf,
  rankText,
  nodeTargetNoun,
  costPerLabelOf,
  VALID_OBJECTIVES,
  COUNT_OBJECTIVES,
  COST_COUNT_OBJECTIVES,
  RATIO_OBJECTIVES,
  DEFAULT_MIN_RATE,
  MIN_RATE_MAX,
  COST_COUNT_SCORE_FLOOR,
  BATTLE_NODE_TYPES,
  STYPE_ALIASES,
  COUNT_UNIT,
  COST_PER_LABEL,
  OBJECTIVE_ZH,
  objectiveKind,
  isCountObjective,
  countBaseOf,
  isCountTarget,
  isCostCountObjective,
  isRatioObjective,
  templateObjectiveOf,
  ratioSpecOf,
  minRateOf,
  checkMinRate,
  perCostObjectiveOf,
  costPerTargetOf,
  costPerTargetCIOf,
  buildVsTop1CostCount,
  fmtCostPer,
  metricKeyOf,
  tieBreakKeyOf,
  allowMcNemar,
  objectiveScalar,
  metricValue,
  countMean,
  parseTargetNodes,
  parseTargetStype,
  parseKillScope,
  metricTargetsFor,
  metricTargetsFromInputs,
  metricTargetsSig,
  targetSpecText,
  stypeListText,
  targetInvolvesSubs,
  targetWeightsFor,
  battleNodesOf,
  bossNodeOf,
  nightEligibleNodesOf, nightAirNodesOf,
  checkNightNodes,
  fmtCount,
};
