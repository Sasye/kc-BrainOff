'use strict';
// Wave 61: transport (TP) gauges (5-6 P1: TP 280, landing node E, boss G). Rules (research notes 2026-12-06, wikiwiki
// イベント海域テンプレート/輸送資源量の計算_2019秋 + 南方海域/5-6, en.kancollewiki Transport_Operation (oldid 217866), zh.kcwiki 运输作战):
//   TP_S   = sum over the ships that count of ( TP(ship type) + sum TP(equipment, reinforcement slot included) + ship bonus )
//   S / SS -> TP_S, A -> floor(0.7 x TP_S) (one floor on the fleet total: ww 「計算の最後に小数点以下切り捨て」, en formula), B or worse -> 0
//   A ship counts when, on arrival at the landing node (gauge.tpNode; else the boss node), it is still in the fleet and not 大破
//   (ww: a ship 大破 at the landing node contributes nothing, gear included; damage after the landing node does not matter).
//   The gauge only drops when the fleet passed the landing node AND scored A or better at the boss.
// Ship TP by api stype: DD 5, CL 2, CAV 4, BBV 7, SSV 1, AV 9, LHA 12, AS 7, CT 6, AO 15, every other type 0 (ww / zh / en agree;
// en's CL A-rank 1.2 is a typo of 1.4). Equipment TP by api_type[2] (engine type2): 24 landing craft 8 (all 14 大発 variants),
// 30 drum 5, 46 amphibious tank 2, 43 rations 1; 52 陸戦部隊 / everything else 0. Improvement has no effect. 鬼怒改二 (487): +8
// (innate 大発; once per fleet). Every function here is pure (no RNG).
const { isTaiha } = require('./combat');

const TP_BY_STYPE = Object.freeze({ 2: 5, 3: 2, 6: 4, 10: 7, 14: 1, 16: 9, 17: 12, 20: 7, 21: 6, 22: 15 });
const TP_BY_EQUIP_TYPE = Object.freeze({ 24: 8, 30: 5, 46: 2, 43: 1 });
const TP_SHIP_BONUS = Object.freeze({ 487: 8 }); // 鬼怒改二: innate 大発動艇 (ww: 1隻目限定 -- once per fleet)
const A_RANK_NUM = 7; // A rank = floor(TP_S x 7 / 10) (integer arithmetic: no float artefacts)
const A_RANK_DEN = 10;

const isTpGauge = (mapDef) => !!(mapDef && mapDef.gauge && Number.isInteger(mapDef.gauge.tp) && mapDef.gauge.tp >= 1);
const tpOfItem = (e) => (e ? TP_BY_EQUIP_TYPE[e.type2] || 0 : 0);
const isTpItem = (e) => tpOfItem(e) > 0;
const tpOfStype = (stype) => TP_BY_STYPE[stype] || 0;

// Equipment TP of one ship: a sortie clone (combat.js cloneShipForSortie merges the ex item into `equips` with isExSlot: true and
// keeps no exEquip field) or a ship def / materialized candidate ship (main `equips` + `exEquip`)
function shipGearTp(s) {
  let t = 0;
  let exInMain = false;
  for (const e of (s && s.equips) || []) {
    if (!e) continue;
    if (e.isExSlot) exInMain = true;
    t += tpOfItem(e);
  }
  if (s && s.exEquip && !exInMain) t += tpOfItem(s.exEquip);
  return t;
}
// S-rank TP of one ship (type + gear [+ bonus])
const shipTp = (s, withBonus = true) => (s ? tpOfStype(s.stype) + shipGearTp(s) + (withBonus ? TP_SHIP_BONUS[s.masterId] || 0 : 0) : 0);

// S-rank TP of a fleet; counted(s) decides which ships count (default: every ship). A bonus ship id counts once per fleet.
function fleetTpOf(fleet, counted = null) {
  let tp = 0;
  const bonusUsed = new Set();
  for (const s of fleet || []) {
    if (!s || (counted && !counted(s))) continue;
    tp += shipTp(s, false);
    const b = TP_SHIP_BONUS[s.masterId] || 0;
    if (b && !bonusUsed.has(s.masterId)) { bonusUsed.add(s.masterId); tp += b; }
  }
  return tp;
}
// TP_S at the landing node: ships still in the fleet (hp > 0) and not 大破
const fleetTransportPoints = (fleet) => fleetTpOf(fleet, (s) => s.hp > 0 && !isTaiha(s));
// Static TP_S of a planned fleet (every ship counts; optimizer / display)
const fleetTpStatic = (ships) => fleetTpOf(ships, null);

// TP delivered by one sortie for the boss rank (null / unsupported -> 0)
function deliveredTp(tpS, rank) {
  if (!(tpS > 0)) return 0;
  if (rank === 'SS' || rank === 'S') return tpS;
  if (rank === 'A') return Math.floor((tpS * A_RANK_NUM) / A_RANK_DEN);
  return 0;
}
const aRankTp = (tpS) => Math.floor((tpS * A_RANK_NUM) / A_RANK_DEN);

// ---- clear statistics of an i.i.d. sequence of sorties ----------------------------------------------------------------------
// dist = [[x, p], ...] (delivered TP per sortie and its probability, p summing to 1), H = TP left.
// Expected sorties N(h), N(h <= 0) = 0 (the last sortie only needs the remainder):
//   N(h) = (1 + sum_{x>0} p(x) N(max(0, h - x))) / (1 - p(0)),  h = 1..H   (Infinity when p(0) = 1)
function normDist(dist) {
  const m = new Map();
  for (const [x, p] of dist) if (p > 0) m.set(x, (m.get(x) || 0) + p);
  return [...m.entries()].sort((a, b) => a[0] - b[0]);
}
function expectedSortiesTable(dist, H) {
  const d = normDist(dist);
  const p0 = d.reduce((a, [x, p]) => a + (x <= 0 ? p : 0), 0);
  const pos = d.filter(([x]) => x > 0);
  if (!pos.length || !(1 - p0 > 1e-12) || !(H >= 1)) return null;
  const N = new Float64Array(H + 1);
  const q = 1 - p0;
  for (let h = 1; h <= H; h++) {
    let s = 1;
    for (const [x, p] of pos) if (h - x > 0) s += p * N[h - x];
    N[h] = s / q;
  }
  return N;
}
const expectedSorties = (dist, H) => { const N = expectedSortiesTable(dist, H); return N ? N[H] : Infinity; };

// P(N <= k) for k = 1..kMax (forward DP over the TP left)
function clearCdf(dist, H, kMax = 10) {
  const d = normDist(dist);
  let cur = new Float64Array(H + 1);
  cur[H] = 1;
  let done = 0;
  const out = [];
  for (let k = 1; k <= kMax; k++) {
    const nxt = new Float64Array(H + 1);
    for (let h = 1; h <= H; h++) {
      const m = cur[h];
      if (!m) continue;
      for (const [x, p] of d) {
        const r = h - x;
        if (r <= 0) done += m * p;
        else nxt[r] += m * p;
      }
    }
    cur = nxt;
    out.push(Math.min(1, done));
  }
  return out;
}

// Influence function of E[N] = f(p): D_y(h) = dN(h)/dp(y) (unconstrained) by the same recursion,
//   D_y(h) = ( [y > 0] N(max(0, h - y)) + [y = 0] N(h) + sum_{x>0} p(x) D_y(max(0, h - x)) ) / (1 - p(0)),
// IF(x) = D_x(H) - sum_y p(y) D_y(H) (sum_x p(x) IF(x) = 0). Returns Map x -> IF(x) over the support (null when E[N] is infinite).
function sortiesInfluence(dist, H) {
  const d = normDist(dist);
  const N = expectedSortiesTable(d, H);
  if (!N) return null;
  const p0 = d.reduce((a, [x, p]) => a + (x <= 0 ? p : 0), 0);
  const q = 1 - p0;
  const pos = d.filter(([x]) => x > 0);
  const D = new Map();
  for (const [y] of d) {
    const Dy = new Float64Array(H + 1);
    for (let h = 1; h <= H; h++) {
      let s = y > 0 ? (h - y > 0 ? N[h - y] : 0) : N[h];
      for (const [x, p] of pos) if (h - x > 0) s += p * Dy[h - x];
      Dy[h] = s / q;
    }
    D.set(y, Dy[H]);
  }
  let mean = 0;
  for (const [y, p] of d) mean += p * D.get(y);
  const IF = new Map();
  for (const [y] of d) IF.set(y, D.get(y) - mean);
  return IF;
}

// Breakpoints of TP_S for a gauge with H TP left: for every a + b <= kMax (a S runs, b A runs) the smallest T with
// a x T + b x floor(0.7 T) >= H. Sorted [{ tp, runs: 'aS+bA', n }] (one entry per T: fewest runs, then most S).
function tpBreakpoints(H, kMax = 6) {
  const byTp = new Map();
  for (let n = 1; n <= kMax; n++) {
    for (let a = n; a >= 0; a--) {
      const b = n - a;
      // smallest T: lower bound H / (a + 0.7 b), then step up (floor of the A term)
      let t = Math.max(1, Math.floor(H / (a + 0.7 * b)) - 2);
      while (a * t + b * aRankTp(t) < H) t++;
      const prev = byTp.get(t);
      if (!prev || n < prev.n || (n === prev.n && a > prev.a)) byTp.set(t, { tp: t, n, a, b, runs: b ? (a ? `${a}S+${b}A` : `${b}A`) : `${a}S` });
    }
  }
  return [...byTp.values()].sort((x, y) => x.tp - y.tp).map(({ tp, n, runs }) => ({ tp, n, runs }));
}

// TP of the ship types alone (+ ship bonus): the part of TP_S no equipment choice changes
const shipTypeTp = (ships) => fleetTpOf((ships || []).map((s) => ({ stype: s.stype, masterId: s.masterId })));
// Optimizer TP rungs of a roster (objective 'tp'): breakpoints of the TP left H between the roster's ship TP T0 (exclusive) and its
// gear potential P: the S-only rung of the fewest runs reachable (nMin), its one-A-safe rung (nMin S + 1 A), and the S-only rungs of
// nMin + 1 / nMin + 2 runs; ascending. A TP_S between two breakpoints changes no sortie count, so only rungs are proposed.
function tpLadder(H, T0, P) {
  const bps = tpBreakpoints(H).filter((b) => b.tp <= H);
  const sOnly = (n) => bps.find((b) => b.runs === `${n}S`) || null;
  let nMin = null;
  for (let n = 1; n <= 6; n++) { const b = sOnly(n); if (b && b.tp <= P) { nMin = n; break; } }
  const want = nMin == null ? [] : [sOnly(nMin), bps.find((b) => b.runs === `${nMin}S+1A`) || null, sOnly(nMin + 1), sOnly(nMin + 2)];
  // Wave 61 (live 5-6-1, HQ 84 port): weak fleets reach no rung of <= 6 runs and win only A ranks at the boss. Add the reachable
  // rung of the fewest A-only runs (n x floor(0.7 T) >= H) and, when no <= 6-run S rung is reachable, the S-only rung of the fewest
  // runs beyond 6 -- e.g. T0 34 / P 44 at H 280: 40 TP = 10 A runs instead of 13 (or 7 S instead of 9); before, no rung at all.
  const fewestRuns = (rungOf) => {
    for (let n = 1; n <= RUNG_N_MAX; n++) { const t = rungOf(n); if (t <= P) return t > T0 ? { tp: t, n } : null; }
    return null;
  };
  const a = fewestRuns((n) => { let t = Math.max(1, Math.floor(H / (0.7 * n)) - 2); while (n * aRankTp(t) < H) t++; return t; });
  if (a) want.push({ tp: a.tp, runs: `${a.n}A` });
  if (nMin == null) { const s = fewestRuns((n) => Math.ceil(H / n)); if (s) want.push({ tp: s.tp, runs: `${s.n}S` }); }
  const out = [];
  for (const b of want) if (b && b.tp > T0 && b.tp <= P && !out.some((x) => x.tp === b.tp)) out.push({ tp: b.tp, runs: b.runs });
  return out.sort((x, y) => x.tp - y.tp);
}
const RUNG_N_MAX = 60;
// Stage 1 start of a roster: the 3-run S rung when it lies in the ladder (5-6: 94 TP = 3 S runs, zh 5-6), else the S rung of the
// fewest runs >= 3 in the ladder, else its largest rung; null when the ship TP already reaches every rung
function tpStage1Target(H, T0, P) {
  const lad = tpLadder(H, T0, P);
  if (!lad.length) return null;
  const nOf = (b) => (/^\d+S$/.test(b.runs) ? Number(b.runs.slice(0, -1)) : null);
  const s = lad.filter((b) => nOf(b) != null);
  const ge3 = s.filter((b) => nOf(b) >= 3).sort((a, b) => nOf(a) - nOf(b));
  if (ge3.length) return ge3[0].tp;
  return lad[lad.length - 1].tp;
}

// Summary of a run's delivered-TP histogram. hist: Map x -> trials, n = trials, H = TP left.
//   expectedSorties (Infinity -> null), seSorties (delta method), clearWithin [P(N <= k)], tpScore = 100 / E[N] (gauge clears per
//   100 sorties, 0 when nothing was delivered) and its se, pseudo-value per support value (y(x) = 1/N - IF(x) / N^2: the paired
//   per-trial metric of the TP objective; mean over the trials = 1/N exactly).
function tpClearSummary(hist, n, H, kMax = 10) {
  const dist = [...hist.entries()].map(([x, c]) => [x, c / n]);
  const N = expectedSorties(dist, H);
  if (!Number.isFinite(N)) {
    return { expectedSorties: null, seSorties: null, clearWithin: new Array(kMax).fill(0), tpScore: 0, seScore: 0, yOf: null };
  }
  const IF = sortiesInfluence(dist, H);
  let v = 0;
  for (const [x, p] of normDist(dist)) v += p * IF.get(x) * IF.get(x);
  const seN = Math.sqrt(v / n);
  const yOf = new Map();
  for (const [x] of normDist(dist)) yOf.set(x, 1 / N - IF.get(x) / (N * N));
  return { expectedSorties: N, seSorties: seN, clearWithin: clearCdf(dist, H, kMax), tpScore: 100 / N, seScore: (100 * seN) / (N * N), yOf };
}
// Per-trial pseudo-values of 1 / E[N] (Float64Array) from per-trial delivered TP and the run's summary
function tpPseudoValues(trialTp, yOf) {
  const out = new Float64Array(trialTp.length);
  if (!yOf) return out;
  for (let i = 0; i < trialTp.length; i++) out[i] = yOf.get(trialTp[i]) || 0;
  return out;
}

module.exports = {
  TP_BY_STYPE,
  TP_BY_EQUIP_TYPE,
  TP_SHIP_BONUS,
  isTpGauge,
  tpOfItem,
  isTpItem,
  tpOfStype,
  shipGearTp,
  shipTp,
  fleetTpOf,
  fleetTransportPoints,
  fleetTpStatic,
  deliveredTp,
  aRankTp,
  expectedSorties,
  expectedSortiesTable,
  clearCdf,
  sortiesInfluence,
  tpBreakpoints,
  tpClearSummary,
  tpPseudoValues,
  shipTypeTp,
  tpLadder,
  tpStage1Target,
};
