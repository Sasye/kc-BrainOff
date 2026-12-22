'use strict';

// Fast deterministic 32-bit PRNG (Mulberry32)
function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Synchronous scoped Math.random override (guaranteed restore via try/finally)
function withRng(rngFn, fn) {
  if (!rngFn) return fn();
  const prev = Math.random;
  Math.random = rngFn;
  try {
    return fn();
  } finally {
    Math.random = prev;
  }
}

// Create independent per-trial Environment RNG and Combat RNG streams for 2-Stream CRN
function createTrialRngs(baseSeed, trialIndex) {
  const s1 = (Math.imul(baseSeed ^ 0x9e3779b9, 2654435761) + Math.imul(trialIndex + 1, 2246822519)) >>> 0;
  const s2 = (Math.imul(baseSeed ^ 0x85ebca6b, 3266489917) + Math.imul(trialIndex + 1, 668265263)) >>> 0;
  return {
    envRng: mulberry32(s1),
    combatRng: mulberry32(s2),
  };
}

// Phase L (LBAS, design_lbas sec. 2.2): dedicated per-trial RNG stream for the land-based air squadrons (waves, jet assault,
// base air raid). Created only when LBAS is configured (normalized options.lbas present), so runs without LBAS
// never call it and their envRng / combatRng sequences are unchanged; with LBAS the fleet battle still draws from the same
// combatRng sequence it would see if the LBAS hook consumed nothing (the hook runs inside withRng(lbasRng, ...)).
// Mulberry32 seeded like createTrialRngs but with its own constants, so the stream is independent of envRng / combatRng.
function createLbasRng(baseSeed, trialIndex) {
  const s3 = (Math.imul(baseSeed ^ 0x27d4eb2f, 0x165667b1) + Math.imul(trialIndex + 1, 0x2545f491)) >>> 0;
  return mulberry32(s3);
}
// Wave 59 (geminireview §39): dedicated per-trial stream of the player's battle detection roll (one draw per battle in which the
// fleet launches planes), so envRng / combatRng sequences stay unchanged and a run only differs where detection fails.
// Wave 84: combat stream of one battle, keyed by the trial and the node (and the visit count of a node entered twice). One
// combat stream per trial is consumed in order by every battle, and the number of draws depends on the fleet's state, so any
// change in an early battle shifts every later draw of the trial -- the boss battle included -- and two plans compared on the same
// seed decorrelate (a formation change at a mid-route node: paired correlation of the boss S win 0.34). With a stream per battle
// the later battles keep their draws. (Was the JS engine's opt-in options.nodeStreams; Block 9 B: the kernel keys its streams
// always and ignores the option -- only tests/verify_wave84_stability.js still calls this function.)
function createNodeCombatRng(baseSeed, trialIndex, nodeId, visit = 1) {
  let h = 0x811c9dc5;
  const id = String(nodeId);
  for (let i = 0; i < id.length; i++) h = Math.imul(h ^ id.charCodeAt(i), 0x01000193);
  const s = (Math.imul(baseSeed ^ 0x3c6ef372, 0x9e3779b1) + Math.imul(trialIndex + 1, 0x85ebca77) + Math.imul((h ^ Math.imul(visit, 0x632be5ab)) >>> 0, 0xc2b2ae3d)) >>> 0;
  return mulberry32(s);
}
// Wave 84: keyed combat streams of one battle. Inside a battle the draws still come in one sequence, and how many an action takes
// depends on the state (a plane slot shot empty rolls no strike, a sunk ship takes no turn, a cut-in kit adds its trigger roll),
// so the first difference between two plans shifts every later draw of the battle: the boss battle of two plans that differ by
// one item is two nearly independent samples and the paired difference is as noisy as an unpaired one. Here every acting unit of
// a phase -- a ship (by roster id; an enemy by position), a plane slot -- draws from its own stream, chosen by combat.js with
// rng.use(phase, ship, slot): what one ship does no longer moves the dice of the others, an order swap keeps each ship's dice,
// and the same roll decides the same question in both plans. A stream is created on first use and continues where it stopped
// when its key comes up again. Distribution: every draw is still an independent uniform (Mulberry32 seeded through fmix32 of the
// battle root and the key). Was the JS engine's options.nodeStreams 'keyed'; the kernel compile layer's JS reference run uses it.
function fmix32(h) {
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return h >>> 0;
}
function createKeyedCombatRng(baseSeed, trialIndex, nodeId, visit = 1) {
  let h = 0x811c9dc5;
  const id = String(nodeId);
  for (let i = 0; i < id.length; i++) h = Math.imul(h ^ id.charCodeAt(i), 0x01000193);
  const root = fmix32((Math.imul(baseSeed ^ 0x1b873593, 0x9e3779b1) + Math.imul(trialIndex + 1, 0x85ebca77) + Math.imul((h ^ Math.imul(visit, 0x632be5ab)) >>> 0, 0xc2b2ae3d)) >>> 0);
  const streams = new Map();
  let cur = mulberry32(fmix32(root ^ 0x2f6b0d1b));
  const rng = () => cur();
  rng.use = (phase, ship, slot) => {
    const k = (phase * 16 + slot) * 16777216 + ship;
    let st = streams.get(k);
    if (st === undefined) {
      st = mulberry32(fmix32(fmix32(root ^ Math.imul(ship + 1, 0x9e3779b1)) ^ Math.imul(phase * 16 + slot + 1, 0x85ebca77)));
      streams.set(k, st);
    }
    cur = st;
  };
  return rng;
}
// Wave 104: dedicated per-trial stream of the support expedition fleets (arrival rolls, targets, hits, damage, plane losses).
// Created only when a support fleet is configured, so runs without support keep their envRng / combatRng / LBAS sequences; with
// support the fleet battle draws the combat stream it would see if the support phase consumed nothing (the support phase runs
// inside withRng(supportRng, ...)). Each support fleet (en-route / boss) gets its own salt.
function createSupportRng(baseSeed, trialIndex) {
  const s = (Math.imul(baseSeed ^ 0x6a09e667, 0x3c6ef373) + Math.imul(trialIndex + 1, 0x510e527f)) >>> 0;
  return mulberry32(s);
}
const DETECT_SEED_SALT = 0x5d0e7ec7;
function createDetectRng(baseSeed, trialIndex) {
  const s = (Math.imul(baseSeed ^ DETECT_SEED_SALT, 0x2c1b3c6d) + Math.imul(trialIndex + 1, 0x297a2d39)) >>> 0;
  return mulberry32(s);
}

// Paired comparison between Candidate A (baseline) and Candidate B (challenger) on identical CRN trials.
// valuesA / valuesB are arrays of per-trial numeric scores (e.g. 0/1 for win, or continuous cost).
// Higher is better when maximize=true; lower is better when maximize=false.
function pairedCompare(valuesA, valuesB, maximize = true) {
  const n = Math.min(valuesA.length, valuesB.length);
  if (n === 0) return { n: 0, meanDiff: 0, se: 0, z: 0, ci95: 0, improved: 0, regressed: 0, mcnemarZ: 0 };
  const sign = maximize ? 1 : -1;
  let sumD = 0;
  let sumD2 = 0;
  let improved = 0; // A=0, B=1 (or B better)
  let regressed = 0; // A=1, B=0 (or A better)
  for (let i = 0; i < n; i++) {
    const d = sign * (valuesB[i] - valuesA[i]);
    sumD += d;
    sumD2 += d * d;
    if (d > 0) improved++;
    else if (d < 0) regressed++;
  }
  const meanDiff = sumD / n;
  const variance = n > 1 ? Math.max(0, (sumD2 - (sumD * sumD) / n) / (n - 1)) : 0;
  const se = Math.sqrt(variance / n);
  const z = se > 1e-12 ? meanDiff / se : (meanDiff > 0 ? 99 : meanDiff < 0 ? -99 : 0);
  const ci95 = 1.96 * se;
  const disc = improved + regressed;
  const mcnemarZ = disc > 0 ? (improved - regressed) / Math.sqrt(disc) : 0;
  return { n, meanDiff, se, z, ci95, improved, regressed, mcnemarZ };
}

// Wilson 95% score interval [lowPct, highPct] for a binomial proportion (in percentage points, 0..100).
// Unlike Wald (which collapses to [0,0]/[100,100]), Wilson stays asymmetric and well-calibrated at boundary rates.
function binomialCI95BoundsPct(successes, trials) {
  if (!trials) return [0, 0];
  const z = 1.96;
  const z2 = z * z;
  const p = successes / trials;
  const denom = 1 + z2 / trials;
  const center = (p + z2 / (2 * trials)) / denom;
  const halfWidth = (z * Math.sqrt((p * (1 - p)) / trials + z2 / (4 * trials * trials))) / denom;
  const low = Math.max(0, center - halfWidth);
  const high = Math.min(1, center + halfWidth);
  return [Number((low * 100).toFixed(1)), Number((high * 100).toFixed(1))];
}

// Wilson 95% score interval half-width (kept for backward-compatible numeric fields; prefer binomialCI95BoundsPct for display).
function binomialCI95Pct(successes, trials) {
  if (!trials) return 0;
  const z = 1.96;
  const z2 = z * z;
  const p = successes / trials;
  const denom = 1 + z2 / trials;
  const halfWidth = (z * Math.sqrt((p * (1 - p)) / trials + z2 / (4 * trials * trials))) / denom;
  return Number((halfWidth * 100).toFixed(1));
}

// Build the vsTop1 summary for candidate #k vs #1 from a pairedCompare(top1, candidate) result (d = candidate - top1).
// tied: |z| < 1.96; better: candidate significantly ahead of #1 (z >= 1.96), surfaced to users because ranking keeps Pass A order.
// Wave 28: kind 'count' (nodeS / kills) reports the difference in counts per sortie (delta / ci95; deltaPct / ci95Pct null);
// the default 'rate' object is unchanged.
function buildVsTop1(metric, cmp, kind = 'rate') {
  if (kind === 'count') {
    return {
      metric,
      kind: 'count',
      delta: Number(cmp.meanDiff.toFixed(3)),
      ci95: Number(cmp.ci95.toFixed(3)),
      deltaPct: null,
      ci95Pct: null,
      z: Number(cmp.z.toFixed(2)),
      tied: Math.abs(cmp.z) < 1.96,
      better: cmp.z >= 1.96 && cmp.meanDiff > 0,
    };
  }
  return {
    metric,
    deltaPct: Number((cmp.meanDiff * 100).toFixed(1)),
    ci95Pct: Number((cmp.ci95 * 100).toFixed(1)),
    z: Number(cmp.z.toFixed(2)),
    tied: Math.abs(cmp.z) < 1.96,
    better: cmp.z >= 1.96 && cmp.meanDiff > 0,
  };
}

// costPerS flavour of vsTop1 (Wave 19 P2-25): metric / delta / CI / z all describe cost per boss S.
// costCmp = { delta: candidate - #1 cost per S (negative = cheaper), se, z } from the paired 1-DoF linearized test (z > 0 = candidate
// cheaper = better), or null when cost per S is undefined (S = 0). sCmp = pairedCompare(#1 S, candidate S) -> deltaSPct / ci95SPct / zS.
// deltaPct / ci95Pct are null here on purpose (they always mean "metric difference in pp" for the rate objectives).
function buildVsTop1CostPerS(costCmp, sCmp) {
  const z = costCmp ? costCmp.z : 0;
  return {
    metric: 'costPerS',
    deltaPct: null,
    ci95Pct: null,
    deltaCostPerS: costCmp ? Math.round(costCmp.delta) : null,
    ci95CostPerS: costCmp ? Math.round(1.96 * costCmp.se) : null,
    z: costCmp ? Number(z.toFixed(2)) : null,
    tied: costCmp ? Math.abs(z) < 1.96 : false,
    better: costCmp ? z >= 1.96 : false,
    costPerSUndefined: !costCmp,
    deltaSPct: Number((sCmp.meanDiff * 100).toFixed(1)),
    ci95SPct: Number((sCmp.ci95 * 100).toFixed(1)),
    zS: Number(sCmp.z.toFixed(2)),
  };
}

module.exports = {
  buildVsTop1CostPerS,
  mulberry32,
  withRng,
  createTrialRngs,
  createLbasRng,
  createSupportRng, // Wave 104
  createDetectRng, createNodeCombatRng, createKeyedCombatRng, DETECT_SEED_SALT, // Wave 59
  pairedCompare,
  buildVsTop1,
  binomialCI95Pct,
  binomialCI95BoundsPct,
};
