'use strict';
// Wave 40: fold same-fleet variants in the global optimizer's TOP list.
//
// Two plans are variants of one fleet when they have the same flagship and the same set of other ships (rosterIds), whatever
// the order of the non-flagship ships, the gear, the ex slot, the formation(s), the route choices or the LBAS squadrons. A
// different flagship is NOT folded: the flagship is protected, some maps route on the flagship type and flagship-only special
// attacks change, so a flagship rotation is a real alternative (the global Stage 4 flagship sweep offers them on purpose;
// measured on 44 saved 1-5 / 2-2 ... 7-4 TOP lists: same-flagship pairs differ by 0.9pp boss S on average, flagship
// rotations by 2.1pp). They are capped though: a ship set gets at most 2 TOP entries (its best-ranked one and the best-ranked
// one with another flagship); further rotations fold into the set's best-ranked entry (differs: 'flagship').
//
// The kept entry is always the better-ranked one; the folded ones are summarised on the sample the fold was decided on (the
// Stage 4 Pass A ranking sample), next to the kept entry's value on that sample.
// The template optimizer (optimizeForMap) is not folded: its same-fleet entries are the named preset gear / formation
// profiles of one template (the mode's comparison axis, shown in the label), not order / same-item swap reshuffles.

// null (never folded) when a ship has no rosterId (hand-built test fleets): distinct ships must never share a key
const foldKey = (ids) => (ids.some((x) => x == null) ? null : `${ids[0]}|${ids.slice(1).map(Number).sort((a, b) => a - b).join(',')}`);

const itemKey = (e) => (e ? `${e.id}:${e.lv || 0}:${e.alv || 0}` : '_');

// Comparable view of one plan. ships: [{ rosterId, items: [item objects or null], ex: item or null }] in fleet order.
function planView({ ships, formation, nodeFormations, routeChoices, lbasSig }) {
  const nf = Object.entries(nodeFormations || {}).filter(([, f]) => f && f !== formation).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return {
    ids: ships.map((s) => s.rosterId),
    gear: ships.map((s) => `${s.rosterId}:${s.items.map(itemKey).join(',')}+${itemKey(s.ex)}`).sort().join('|'),
    formation: `${formation}|${JSON.stringify(nf)}`,
    // key-order independent (canonical sorted entries)
    route: routeChoices ? JSON.stringify(Object.entries(routeChoices).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : 'null',
    lbas: lbasSig || '',
  };
}

const DIFF_ORDER = ['flagship', 'order', 'gear', 'formation', 'route', 'lbas'];
const DIFF_ZH = { flagship: '旗舰', order: '站位', gear: '配装', formation: '阵型', route: '路线', lbas: '基地航空队' };
const METRIC_ZH = {
  bossS: 'S', bossA: 'A胜', bossFlagKill: '旗舰击沉', nodeWins: '目标胜', kills: '目标击沉',
  costPerS: '每S综合', costPerNodeS: '每次目标胜综合', costPerKill: '每艘目标击沉综合',
};
const SAMPLE_ZH = { passA: '排序样本' };

function diffsOf(head, v) {
  const out = [];
  if (head.ids[0] !== v.ids[0]) out.push('flagship');
  // order of the other ships (both flagships removed, so a pure flagship rotation is not also an order change)
  const rest = (ids) => ids.filter((x) => x !== head.ids[0] && x !== v.ids[0]).join(',');
  if (rest(head.ids) !== rest(v.ids)) out.push('order');
  if (head.gear !== v.gear) out.push('gear');
  if (head.formation !== v.formation) out.push('formation');
  if (head.route !== v.route) out.push('route');
  if (head.lbas !== v.lbas) out.push('lbas');
  return out;
}

const roundFor = (kind) => (x) => (x == null || !Number.isFinite(x) ? null : (kind === 'count' ? Number(x.toFixed(3)) : Number(x.toFixed(1))));

// head / variants: { view: planView(...), ev: evaluation with rates }. opts: { valOf(ev), lowerBetter, metric, kind
// ('rate' | 'count' | 'ratio'), sample ('passA'), trials, feasibleOf(ev) (optional hard target: costPerS minS / cost-count
// minRate), belowMinText (its Chinese name), showBossS (false: count targets without the boss node) }.
// best / worst cover the feasible variants only when the kept entry is feasible (an infeasible plan can be "cheaper per S"):
// the others are counted in belowMin. beatsKept: the best variant is better than the kept entry on the displayed metric (the
// ranking score differs from it, or a flagship rotation needed z >= 1 to rank first): said in the text.
// Returns the JSON summary with a ready-made text.
function summarize(head, variants, opts) {
  const { valOf, lowerBetter, metric, kind, sample, trials, feasibleOf = null, belowMinText = null, showBossS = true, metricLabel = null } = opts;
  const rnd = roundFor(kind);
  const headFeasible = !feasibleOf || feasibleOf(head.ev);
  const inRange = headFeasible && feasibleOf ? variants.filter((v) => feasibleOf(v.ev)) : variants;
  const belowMin = variants.length - inRange.length;
  const vals = inRange.map((v) => valOf(v.ev)).filter((x) => x != null && Number.isFinite(x));
  const best = vals.length ? (lowerBetter ? Math.min(...vals) : Math.max(...vals)) : null;
  const worst = vals.length ? (lowerBetter ? Math.max(...vals) : Math.min(...vals)) : null;
  const diffSet = new Set();
  for (const v of variants) for (const d of diffsOf(head.view, v.view)) diffSet.add(d);
  const differs = DIFF_ORDER.filter((d) => diffSet.has(d));
  const sVals = variants.map((v) => v.ev.rates.bossS);
  const kept = rnd(valOf(head.ev));
  const bestR = rnd(best);
  const out = {
    count: variants.length,
    metric,
    kind,
    best: bestR,
    worst: rnd(worst),
    kept,
    ...(belowMin ? { belowMin, belowMinText } : {}),
    ...(bestR != null && kept != null && (lowerBetter ? bestR < kept : bestR > kept) ? { beatsKept: true } : {}),
    ...(metric !== 'bossS' && showBossS ? { bossSRange: [Math.min(...sVals), Math.max(...sVals)] } : {}),
    differs,
    sample,
    trials,
    ...(metricLabel ? { metricLabel } : {}), // Wave 52: label override (reach targets: 目标到达 / 每次目标到达综合)
  };
  out.text = variantsText(out);
  return out;
}

function variantsText(v) {
  const what = (v.differs.length ? v.differs : ['order', 'gear', 'formation']).map((d) => DIFF_ZH[d]).join('/');
  const unit = v.kind === 'rate' ? '%' : '';
  const label = v.metricLabel || METRIC_ZH[v.metric] || v.metric;
  const lo = v.best == null ? null : Math.min(v.best, v.worst);
  const hi = v.best == null ? null : Math.max(v.best, v.worst);
  const range = lo == null ? '-' : (lo === hi ? `${lo}${unit}` : `${lo}~${hi}${unit}`);
  const sRange = v.bossSRange ? (v.bossSRange[0] === v.bossSRange[1] ? `，S ${v.bossSRange[0]}%` : `，S ${v.bossSRange[0]}~${v.bossSRange[1]}%`) : '';
  const below = v.belowMin ? `，其中 ${v.belowMin} 个未达${v.belowMinText || '下限'}、不计入范围` : '';
  const beats = v.beatsKept ? '；最优变体同样本数值更好但未显著领先，按排序规则保留本方案（差异在误差内）' : '';
  const pareto = v.paretoAlt ? '；其中一个即下方省资备选' : '';
  return `同阵容另有 ${v.count} 个${what}变体（${SAMPLE_ZH[v.sample] || v.sample} ${v.trials} 场：${label} ${range}${sRange}${below}；本方案同样本 ${v.kept ?? '-'}${unit}${beats}${pareto}）`;
}

// Global Stage 4 TOP selection over the Pass A ranked list (best first). Without folding (fold false) this is exactly the
// pre-Wave-40 loop: at most `max` entries, at most 2 entries per loadout key (flagship / turn-order rotations of one loadout).
// With folding, an item whose fold key is already in the list becomes a variant of that entry and takes no slot. Once the list
// is full the rest of the (already ranked) list is still scanned, only to attach the remaining variants of the shown entries
// (no cost: every item already has its ranking evaluation). Returns { selected, groups } where groups lists { head, variants }
// in selection order.
// Flagship cap (with folding): one ship set (order-insensitive, setKeyOf) gets at most 2 entries, the best-ranked one and the
// best-ranked one with another flagship; a further flagship rotation folds into the set's best-ranked entry.
function selectTop(items, { fold, foldKeyOf, setKeyOf, loadoutKeyOf, max = 6 }) {
  const selected = [];
  const loadoutCount = new Map();
  const groups = new Map();
  const setHeads = new Map(); // set key -> fold keys of its entries (best-ranked first)
  for (const x of items) {
    const full = selected.length >= max;
    if (full && !fold) break;
    const fk = fold ? foldKeyOf(x) : null;
    if (fk != null && groups.has(fk)) { groups.get(fk).variants.push(x); continue; }
    const sk = fk != null ? setKeyOf(x) : null;
    const heads = sk != null ? (setHeads.get(sk) || []) : null;
    if (heads && heads.length >= 2) { groups.get(heads[0]).variants.push(x); continue; }
    if (full) continue; // another fleet (or a not-yet-capped flagship rotation) that no longer fits
    const k = loadoutKeyOf(x);
    const c = loadoutCount.get(k) || 0;
    if (c >= 2) continue;
    loadoutCount.set(k, c + 1);
    selected.push(x);
    if (fk != null) {
      groups.set(fk, { head: x, variants: [] });
      setHeads.set(sk, [...heads, fk]);
    }
  }
  return { selected, groups: [...groups.values()] };
}
// Order-insensitive ship set (null when a ship has no rosterId)
const setKey = (ids) => (ids.some((x) => x == null) ? null : ids.map(Number).sort((a, b) => a - b).join(','));

module.exports = { foldKey, setKey, planView, summarize, variantsText, selectTop, DIFF_ZH };
