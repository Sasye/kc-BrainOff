'use strict';

// KCNav (tsunkit.net, Tsun KanColle Navigator) helpers for the Phase D map modules. NOT a map module: the loader
// (maps.js loadMapModules) skips files starting with '_'.
// Data: KCNav routing API, fetched 2026-12-01 (cached responses + summaries: data/kcnav/<baseMapId>.json):
//   /api/routing/maps/<map>/nodes/<node>/enemycomps?start=..&end=..[&cleared=0|1][&minGauge=g&maxGauge=g][&min/maxHqLevel=..]
// Policy (README「数据取舍约定」): no wiki publishes appearance rates for these nodes (except where noted per map), so the
// KCNav shares are used as comp weights, each rule citing window and sample size.
//
// withKcnav(rules, table) merges a KCNav table into one map variant's compRules (node -> rule list):
//   table = { <node>: { n, win, w: { idx: share% }, fw?: { idx: [..] }, wp?: { idx: { pre?, final?, post? } },
//                       hq?: { idx: { minHq?, maxHq? } }, note? } }
//   w   -> rule.weight (share in %, KCNav)
//   fw  -> rule.formationWeights (parallel to the comp's formations after the other rules; % of KCNav battles)
//   wp  -> rule.weightByPhase
//   hq  -> rule.minHq / rule.maxHq (hard HQ bounds; only where KCNav HQ-filtered queries show a comp is absent)
//   fwp -> rule.formationWeightsByPhase: { idx: { pre?: [..], final?: [..], post?: [..] } } (Wave 33c; per-phase formation shares,
//          parallel to the comp's formations; win over fwh / fw in that phase)
//   fwh -> rule.formationWeightsByHq: { idx: [[maxHq, [w, ...]], ...] } -> [{ maxHq, formationWeights }, ...] (Wave 33b; per-HQ-band
//          formation shares, parallel to the comp's formations; overrides fw in the engine)
//   wh  -> rule.weightByHq: { idx: [[maxHq, share%, { phase: share% }?], ...] } -> [{ maxHq, weight, weightByPhase? }, ...]
//          (HQ-banded KCNav shares, n >= 100 per band unless noted; bands / phases where the comp is excluded by its HQ bounds
//          or phases repeat a neighbouring value, they are never drawn)
//   wg  -> rule.weightByGaugeLeft: { idx: [[min, max, share%], ...] } -> [{ min, max, weight }, ...] (Wave 33d; per kills-left range of
//          the gauge-reduction phase, used only when a run sets gaugeLeft; share 0 = absent at those levels; never with wh)
// An existing non-drop rule for the same idx gets the fields and a「；KCNav …」suffix on its source (its wiki text is kept);
// otherwise a new { idx, …, source } rule is appended. The input objects are not modified.
const KC_SRC = 'KCNav(tsunkit.net enemycomps)';

function kcNote(t, idx) {
  const parts = [`${KC_SRC} ${t.win} n=${t.n}`];
  if (t.w && t.w[idx] != null) parts.push(`出现率 ${t.w[idx]}%`);
  if (t.wp && t.wp[idx]) parts.push(`分阶段 ${Object.entries(t.wp[idx]).map(([p, w]) => `${p} ${w}%`).join(' / ')}`);
  if (t.fw && t.fw[idx]) parts.push(`阵型比 ${t.fw[idx].join(':')}`);
  if (t.hq && t.hq[idx]) parts.push(`HQ ${t.hq[idx].minHq != null ? t.hq[idx].minHq : 1}~${t.hq[idx].maxHq != null ? t.hq[idx].maxHq : 120}`);
  if (t.wh && t.wh[idx]) parts.push(`按 HQ 分段 ${t.wh[idx].map(([h, w, p]) => `≤${h} ${w}%${p ? `(${Object.entries(p).map(([k, v]) => `${k} ${v}%`).join(',')})` : ''}`).join(' / ')}`);
  if (t.fwp && t.fwp[idx]) parts.push(`阵型分阶段 ${Object.entries(t.fwp[idx]).map(([p, w]) => `${p} ${w.join(':')}`).join(' / ')}`);
  if (t.fwh && t.fwh[idx]) parts.push(`阵型按 HQ 分段 ${t.fwh[idx].map(([h, w]) => `≤${h} ${w.join(':')}`).join(' / ')}`);
  if (t.wg && t.wg[idx]) parts.push(`按剩余击沉数 ${t.wg[idx].slice().reverse().map(([lo, hi, w]) => `${lo === hi ? lo : `${hi}~${lo}`} ${w}%`).join(' / ')}`);
  if (t.note) parts.push(t.note);
  return parts.join('，');
}

function withKcnav(rules, table) {
  const out = {};
  for (const [node, list] of Object.entries(rules || {})) out[node] = list.map((r) => ({ ...r }));
  for (const [node, t] of Object.entries(table || {})) {
    const list = out[node] || (out[node] = []);
    const idxs = new Set([...Object.keys(t.w || {}), ...Object.keys(t.fw || {}), ...Object.keys(t.wp || {}), ...Object.keys(t.hq || {}), ...Object.keys(t.wh || {}), ...Object.keys(t.fwh || {}), ...Object.keys(t.fwp || {}), ...Object.keys(t.wg || {})].map(Number));
    for (const idx of [...idxs].sort((a, b) => a - b)) {
      const add = {};
      if (t.w && t.w[idx] != null) add.weight = t.w[idx];
      if (t.fw && t.fw[idx]) add.formationWeights = t.fw[idx].slice();
      if (t.wp && t.wp[idx]) add.weightByPhase = { ...t.wp[idx] };
      if (t.hq && t.hq[idx]) Object.assign(add, t.hq[idx]);
      if (t.fwp && t.fwp[idx]) add.formationWeightsByPhase = Object.fromEntries(Object.entries(t.fwp[idx]).map(([p, w]) => [p, w.slice()]));
      if (t.fwh && t.fwh[idx]) add.formationWeightsByHq = t.fwh[idx].map(([maxHq, w]) => ({ maxHq, formationWeights: w.slice() }));
      if (t.wh && t.wh[idx]) add.weightByHq = t.wh[idx].map(([maxHq, weight, byPhase]) => (byPhase ? { maxHq, weight, weightByPhase: { ...byPhase } } : { maxHq, weight }));
      if (t.wg && t.wg[idx]) add.weightByGaugeLeft = t.wg[idx].map(([min, max, weight]) => ({ min, max, weight }));
      const note = kcNote(t, idx);
      const ex = list.find((r) => r.idx === idx && !r.drop);
      if (ex) {
        Object.assign(ex, add);
        ex.source = ex.source ? `${ex.source}；${note}` : note;
      } else {
        list.push({ idx, ...add, source: note });
      }
    }
  }
  return out;
}

module.exports = { withKcnav, KC_SRC };
