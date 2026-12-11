'use strict';
// Wave 67 (geminireview2 §44 follow-up): the Stage 1 pure-route census of one skeleton, shared by globalOptimizer
// (in-thread) and the mcPool workers (parallel census, src/engine/mcWorker.js job type 'route').
//
// Every function here is a pure function of its arguments plus the map modules (MAPS[mapId].route / nodes / choices), which
// the workers load from the same files: a skeleton gives the same numbers in either thread, so the parallel census is bit for
// bit the sequential one. The speedups below are exact as well (same walks, same RNG draws, same sums in the same order):
//   * one frozen proxy fleet (and so one fleetCounts memo) per skeleton variant, shared by its branch-choice combinations;
//   * per-skeleton memo of the 240-walk evaluations keyed by the branch choices the walks actually consulted: the walks read
//     the route choices only through ctx.choice(node), so an evaluation whose walks consulted nodes N gives the same result for
//     every combination that agrees on N (4-5: with C = D the walks never reach I, so I = G / J are one evaluation; the gear
//     variants re-run the chosen combination);
//   * no per-step array literal / per-walk path string (node flags cached per run, path keys interned in a trie);
//   * cross-skeleton sharing (below): an evaluation whose walks would read the same answers as a recorded one is that one.
// Measured (live port, 4-5, 9012 skeletons, one thread): 11.1 s -> 1.2 s; 27758 skeletons (min level 1): cut at 13648 by the
// default wall clock before, 2.9 s now (2.0 s with the default worker pool).
const { ETYPE } = require('../engine/constants');
const { mulberry32, withRng } = require('../engine/rng');
const RK = require('../data/routeKit');

const ROUTE_BATTLE_TYPES = new Set(['battle', 'boss', 'air_raid', 'aerial_battle', 'night_start']);
const CENSUS_TRIALS = 240;
// Parallel census: skeletons per worker job, and the smallest census that goes to the pool (below it the per-batch message
// overhead is not worth it; the results are identical either way)
const PAR_CENSUS_CHUNK = 48;
const PAR_CENSUS_MIN = 256;
const PAR_CENSUS_SWITCH_MS = 1500; // move to the pool when the in-thread census projects more than this for the rest

// Walk environment of one map: node flags looked up once per node id (null = unknown node, the walk stops there)
function walkEnv(mapDef) {
  const nodes = mapDef.nodes || {};
  const info = new Map();
  return {
    mapDef,
    steps: 0, // route() calls made through this environment (the census's cost meter)
    node(id) {
      let x = info.get(id);
      if (x === undefined) {
        const node = nodes[id];
        x = node ? { battle: ROUTE_BATTLE_TYPES.has(node.type), goal: node.type === 'boss' || !!node.isGoal, dead: !!node.isDeadEnd } : null;
        info.set(id, x);
      }
      return x;
    },
  };
}

// Proxy fleet of a skeleton under the routing-gear variant in opts (upper-bound equips; frozen, tagged for the fleetCounts memo)
function buildRouteProxy(ships, mapDef, bounds, opts) {
  const useDrums = !!opts.useDrums;
  const useRadars = !!opts.useRadars;
  const useFastPlus = !!opts.useFastPlus;
  const useFast = !!opts.useFast;
  const useFastest = !!opts.useFastest; // Wave 62: proxy fleet at 最速 (20)
  // Phase D: drumN / daihatsuN = proxy gear counts of the new variants (absent: drums on maxDrumShips ships as before)
  const drumN = opts.drumN != null ? opts.drumN : bounds.maxDrumShips;
  const daiN = opts.useDaihatsu ? (opts.daihatsuN != null ? opts.daihatsuN : (bounds.maxDaihatsuShips || 0)) : 0;
  const daiProxyId = daiN > 0 ? [...(new Set(mapDef.daihatsuWhitelist || RK.DAIHATSU_ROUTE_IDS_BASIC))][0] : 0;
  const proxy = ships.map((s, idx) => {
    const eq = [];
    if (useDrums && idx < drumN) eq.push({ type2: ETYPE.DRUM });
    if (idx < daiN) eq.push({ id: daiProxyId, type2: ETYPE.LANDING_CRAFT });
    if (useRadars && idx < bounds.maxRadarShips) eq.push({ type2: ETYPE.SMALL_RADAR });
    return {
      masterId: s.masterId, // Phase D (E3): named-ship rules match by masterId
      stype: s.stype,
      speed: useFastest ? 20 : useFastPlus ? 15 : (useFast ? Math.max(10, s.baseSpeed || s.speed || 10) : (s.baseSpeed || s.speed || 10)),
      baseLos: s.baseLos || 0,
      equips: eq,
      planes: [],
      hp: s.maxHp || 30,
      maxHp: s.maxHp || 30,
    };
  });
  // Wave 66 (geminireview §44): the proxy never changes during the walks -> tag it for the fleetCounts memo, then freeze it
  // (a route rule that tried to modify the fleet would throw instead of silently reading a stale memo)
  proxy[RK.ROUTE_COUNTS_MEMO] = new Map();
  for (const p of proxy) { Object.freeze(p.equips); Object.freeze(p.planes); Object.freeze(p); }
  Object.freeze(proxy);
  return proxy;
}

// ---- Cross-skeleton sharing (read recording) -------------------------------------------------------------------------
// The 240 walks of an evaluation are a deterministic program (fixed seed, hq, trials, target weights) whose only other inputs
// are what the route rules read: fleetCounts fields / has / count / flagshipIs (recorded by routeKit's views), the fleet's
// elements (recorded: such an evaluation is never shared), fleet.length (part of the tree key), the LoS value and the branch
// choices. Record the FIRST read of each in order; an evaluation whose answers to those reads, asked in that order, are the
// same as a recorded one IS that evaluation (by induction over the reads), whatever the skeleton or gear variant. The recorded
// evaluations form a decision tree per fleet size: node = the next first read, edge = its answer, leaf = the result.
// LoS answer: the exact value, or 'lo' / 'hi' for maps declaring routeLosSaturation { below, atLeast } (every LoS < below routes
// the same, every LoS >= atLeast routes the same; verified by scripts/verify_wave67_census.js).
const LOS_Q = Object.freeze({ id: 'los', kind: 'los' });
function losAnswer(mapDef, L) {
  const sat = mapDef.routeLosSaturation;
  if (!sat) return L;
  if (L >= sat.atLeast) return 'hi';
  if (L < sat.below) return 'lo';
  return L;
}
function makeRecorder() {
  const mkIds = new Map();
  const mkId = (mk) => { let id = mkIds.get(mk); if (id === undefined) { id = mkIds.size; mkIds.set(mk, id); } return id; };
  const rec = {
    on: false, order: [], answers: [], fleetRead: false, losRead: false,
    begin() { rec.on = true; rec.order = []; rec.answers = []; rec.fleetRead = false; rec.losRead = false; },
    push(q, a) { if (rec.on) { rec.order.push(q); rec.answers.push(a); } },
    readField(mk, name, a) { if (rec.on) rec.push({ id: `f|${mkId(mk)}|${name}`, kind: 'f', mk, name }, a); },
    readCall(mk, fn, keys, cid, a) { if (rec.on) rec.push({ id: `c|${mkId(mk)}|${cid}`, kind: 'c', mk, fn, keys }, a); },
  };
  return rec;
}
// The fleet the routes see during a recorded evaluation: same length, elements behind recording accessors, memo-tagged with
// raw (what fleetCounts counts) and rec (-> recording views)
function recordingFleet(raw, rec) {
  const n = raw.length;
  const rf = new Array(n);
  for (let i = 0; i < n; i++) Object.defineProperty(rf, i, { get() { if (rec.on) rec.fleetRead = true; return raw[i]; }, enumerable: true });
  const memo = new Map();
  memo.raw = raw;
  memo.rec = rec;
  rf[RK.ROUTE_COUNTS_MEMO] = memo;
  return Object.freeze(rf);
}
function treeLookup(cc, fleet, rc, losAns) {
  let node = cc.tree.get(fleet.length);
  let cMk;
  let cPlain = null;
  const countsFor = (mk) => {
    if (cPlain === null || cMk !== mk) { cPlain = RK.plainCounts(fleet, mk); cMk = mk; }
    return cPlain;
  };
  while (node) {
    const q = node.q;
    if (q === null) return node.leaf;
    if (q === undefined) return null;
    let a;
    switch (q.kind) {
      case 'f': a = countsFor(q.mk)[q.name]; break;
      case 'c': a = countsFor(q.mk)[q.fn](q.keys); break;
      case 'los': a = losAns; break;
      default: a = choiceAnswer(rc, cc.decl, q.node);
    }
    node = node.kids.get(a);
  }
  return null;
}
function treeInsert(cc, n, order, answers, leaf) {
  const fresh = () => ({ q: undefined, kids: new Map(), leaf: null });
  let node = cc.tree.get(n);
  if (!node) { node = fresh(); cc.tree.set(n, node); }
  for (let k = 0; k < order.length; k++) {
    if (node.q === undefined) node.q = order[k];
    else if (node.q === null || node.q.id !== order[k].id) { cc.shareBroken = true; return; } // (cannot happen for a pure route)
    let ch = node.kids.get(answers[k]);
    if (!ch) { ch = fresh(); node.kids.set(answers[k], ch); }
    node = ch;
  }
  if (node.q === undefined) { node.q = null; node.leaf = leaf; } else if (node.q !== null) cc.shareBroken = true;
}

// N pure route() walks of a proxy fleet. choiceLog (optional Map): receives node -> choice for every ctx.choice(node) the walks
// made (the evaluation depends on opts.routeChoices only through these answers). rec (optional): census read recorder (the
// LoS read and the first read of each choice node are recorded; losAns = the recorded LoS answer).
function walkPureRouting(proxy, env, hqLevel, maxLoS, trials, seed, opts, choiceLog, rec = null, losAns = maxLoS) {
  const mapDef = env.mapDef;
  const rng = mulberry32(seed);
  const tw = opts.targetWeights || null; // Wave 28: node -> weight per visit (count objectives); null = original behaviour
  const rc = opts.routeChoices || null; // Phase D: resolved branch choices (absent: the map's defaults)
  // Wave 53: reach objectives -> also the mean number of battles fought up to the last target node of a walk (the boss-battle
  // count of a walk that never meets the boss is 99 for every skeleton, so it cannot break ties); off = original return object
  const tbOn = tw !== null && !!opts.targetBattles;
  let tbSum = 0;
  let tbHits = 0;
  let tv = 0;
  let losSeen = false;
  const losFn = rec ? () => { if (!losSeen) { losSeen = true; rec.losRead = true; rec.push(LOS_Q, losAns); } return maxLoS; } : () => maxLoS;
  let bossHits = 0;
  let totalBattlesOnBoss = 0;
  const pathCounts = {};
  const targetPathCounts = {};
  let draws = 0;
  const rngCounted = () => { draws++; return rng(); };
  // A fresh ctx and path per walk, as before and as in the engine (review: a map keeping per-sortie state on ctx would otherwise
  // carry it from walk to walk). With choiceLog, every walk's ctx.choice is one logging wrapper of the (stateless) choice lookup.
  let choiceFn = null;
  if (choiceLog) {
    const choice = RK.makeRouteCtx(mapDef, [], rc).choice;
    choiceFn = (node) => {
      const v = choice(node);
      if (!choiceLog.has(node)) {
        choiceLog.set(node, v);
        if (rec) rec.push({ id: `ch|${node}`, kind: 'ch', node }, v);
      }
      return v;
    };
  }
  // Interned path keys: trie node of a path prefix -> its '-'-joined key (= path.slice(0, len).join('-'))
  const root = { key: '', kids: new Map() };
  const wAdds = []; // target weights added by the current walk (replayed with it)

  withRng(rngCounted, () => {
    for (let t = 0; t < trials; t++) {
      const d0 = draws;
      let cur = 'START';
      let battles = 0;
      const path = [];
      const ctx = RK.makeRouteCtx(mapDef, path, rc); // Phase D (E1 / E2)
      if (choiceFn) ctx.choice = choiceFn;
      let tn = root;
      let tNode = null; // Wave 28: trie node of the last target node of this walk (count objectives only)
      let tBattles = 0; // Wave 53: battles up to (and including) the last target node
      let boss = false;
      let bossBattles = 0;
      let pk = null;
      wAdds.length = 0;
      for (let step = 0; step < 14; step++) {
        const nxt = mapDef.route(cur, proxy, hqLevel, losFn, ctx);
        env.steps++;
        if (!nxt) break;
        path.push(nxt);
        let ch = tn.kids.get(nxt);
        if (!ch) { ch = { key: tn === root ? `${nxt}` : `${tn.key}-${nxt}`, kids: new Map() }; tn.kids.set(nxt, ch); }
        tn = ch;
        const node = env.node(nxt);
        if (!node) break;
        if (node.battle) battles++;
        if (tw !== null && tw[nxt]) { tv += tw[nxt]; wAdds.push(tw[nxt]); tNode = tn; tBattles = battles; }
        if (node.goal) {
          boss = true;
          bossBattles = battles;
          pk = tn.key;
          break;
        }
        if (node.dead) break;
        cur = nxt;
      }
      const tk = tNode ? tNode.key : null;
      const applyRest = () => {
        if (boss) {
          bossHits++;
          totalBattlesOnBoss += bossBattles;
          pathCounts[pk] = (pathCounts[pk] || 0) + 1;
        }
        if (tk !== null) {
          targetPathCounts[tk] = (targetPathCounts[tk] || 0) + 1;
          if (tbOn) { tbSum += tBattles; tbHits++; }
        }
      };
      applyRest();
      // Wave 66: a walk that drew no random number is a pure function of the (frozen) proxy, so every later walk repeats it
      // with the same RNG state -> replay its contributions instead of walking again (identical sums, counts and paths)
      if (draws === d0) {
        for (let r = t + 1; r < trials; r++) {
          for (const x of wAdds) tv += x;
          applyRest();
        }
        break;
      }
    }
  });

  const bossReach = (bossHits / trials) * 100;
  const avgBossBattles = bossHits > 0 ? totalBattlesOnBoss / bossHits : 99;
  const dominantPath = Object.entries(pathCounts).sort((a, b) => b[1] - a[1])[0]?.[0] || 'OFF';
  if (tw !== null) {
    // count objectives: route diversity groups by the path to the deepest target node (boss reach may be 0 by design)
    const targetPath = Object.entries(targetPathCounts).sort((a, b) => b[1] - a[1])[0]?.[0] || 'OFF';
    const out = { bossReach, avgBossBattles, dominantPath: targetPath, targetReach: (tv / trials) * 100 };
    if (tbOn) out.avgTargetBattles = tbHits > 0 ? tbSum / tbHits : 99;
    return out;
  }
  return { bossReach, avgBossBattles, dominantPath };
}

// Run N pure route() walks with optional upper-bound proxy equips
function evalPureRouting(ships, mapDef, hqLevel, bounds, trials = 120, seed = 1001, opts = {}) {
  const proxy = buildRouteProxy(ships, mapDef, bounds, opts);
  return walkPureRouting(proxy, walkEnv(mapDef), hqLevel, bounds.maxLoS, trials, seed, opts, null);
}

// The routing-gear variants of a skeleton (base route first; order matters: an earlier variant keeps the skeleton on ties)
function censusVariants(bounds, features) {
  const variants = [{ useDrums: false, useRadars: false, useFastPlus: false }];
  if (features.checksDrums && bounds.maxDrumShips >= 2) variants.push({ useDrums: true, useRadars: false, useFastPlus: false });
  if (features.checksRadars && bounds.maxRadarShips >= 4) variants.push({ useDrums: false, useRadars: true, useFastPlus: false });
  if (features.checksFastPlus && bounds.canFastPlus) {
    variants.push({ useDrums: false, useRadars: false, useFastPlus: true });
    if (features.checksRadars && bounds.maxRadarShips >= 4) variants.push({ useDrums: false, useRadars: true, useFastPlus: true });
  }
  // 全队高速 (10) via turbine/boilers for slow hulls (P3: previously only 高速+ was ever attempted)
  if (features.checksSpeed && bounds.canFast) {
    variants.push({ useDrums: false, useRadars: false, useFastPlus: false, useFast: true });
    if (features.checksRadars && bounds.maxRadarShips >= 4) variants.push({ useDrums: false, useRadars: true, useFastPlus: false, useFast: true });
  }
  // Phase D (E4): landing-craft variants (2 / 4 / all capable ships; with drums too where the route counts both)
  if (features.checksDaihatsu && bounds.maxDaihatsuShips >= 1) {
    const ns = [...new Set([2, 4, bounds.maxDaihatsuShips].map((x) => Math.min(x, bounds.maxDaihatsuShips)))];
    for (const dn of ns) {
      variants.push({ useDrums: false, useRadars: false, useFastPlus: false, useDaihatsu: true, daihatsuN: dn });
      if (features.checksDrums && bounds.maxDrumShips >= 1) variants.push({ useDrums: true, drumN: bounds.maxDrumShips, useRadars: false, useFastPlus: false, useDaihatsu: true, daihatsuN: dn });
    }
  }
  // Wave 62 (audit62 O4): 全队最速 (20) via turbine / boilers on maps whose routes read c.fastest (appended last: an earlier
  // variant keeps the skeleton unless 最速 reaches the target more often or in fewer battles)
  if (features.checksFastest && bounds.canFastest) {
    variants.push({ useDrums: false, useRadars: false, useFastPlus: false, useFastest: true });
    if (features.checksRadars && bounds.maxRadarShips >= 4) variants.push({ useDrums: false, useRadars: true, useFastPlus: false, useFastest: true });
  }
  return variants;
}

// Census spec of a run: plain data (crosses the worker message as is). features = the map's routing feature flags.
function censusSpec(mapId, hqLevel, seed, features, targetWeights, reachRun, runRc, choiceCombos, share = true) {
  const f = {};
  for (const k of ['checksDrums', 'checksRadars', 'checksFastPlus', 'checksSpeed', 'checksDaihatsu', 'checksFastest']) f[k] = !!features[k];
  return {
    mapId, hqLevel, seed, trials: CENSUS_TRIALS, features: f, targetWeights: targetWeights || null, reachRun: !!reachRun, runRc: runRc || null,
    choiceCombos: choiceCombos || null, share: share !== false,
  };
}

// Spec + the map module -> census context (the per-run node-flag cache, read recorder and decision trees live here).
// spec.share === false: no cross-skeleton sharing (tests / A-B; same numbers).
function censusContext(mapDef, spec) {
  return {
    ...spec, mapDef, env: walkEnv(mapDef), decl: mapDef.choices || null,
    share: spec.share !== false, rec: makeRecorder(), tree: new Map(), shareBroken: false, shareOff: null,
    stats: { evals: 0, walked: 0, skeletonMemo: 0, treeHits: 0, sharedWalked: 0, exactLos: 0, unshareable: 0 },
  };
}
// Sharing pays when evaluations are expensive (random branches: ~1000 route() calls per evaluation) and can be found again.
// Recording costs ~1.5x per walked evaluation plus a fixed cost per skeleton, so after SHARE_WARMUP_WALKED recorded evaluations
// the census stops sharing (for the rest of the run; never changes a number) when the walked evaluations average
// < SHARE_MIN_STEPS route() calls (deterministic routes: the Wave 66 replay already walks once), or, after
// SHARE_LOS_WARMUP_LOOKUPS lookups, when most lookups end in a walk that read an exact LoS value (a map without
// routeLosSaturation, or skeletons inside its LoS bands: the upper-bound LoS differs per skeleton, so such an evaluation is
// practically never met again) AND the tree answers < SHARE_LOS_MIN_HIT_RATE of them. (Review: the exact-LoS share of the
// misses alone switched a 20000-skeleton 4-5 census running at ~80% hits off late, 2.3 s -> 10.9 s; the hit rate alone is no
// early signal either: fixture 4-5 hits 0% of its first 256 lookups and 73% overall, so both conditions are required.)
const SHARE_MIN_STEPS = 200;
const SHARE_MAX_EXACT_LOS = 0.5;
const SHARE_LOS_MIN_HIT_RATE = 0.25;
const SHARE_LOS_WARMUP_LOOKUPS = 256;
const SHARE_WARMUP_WALKED = 64;
function shareCheck(cc) {
  const st = cc.stats;
  if (st.sharedWalked < SHARE_WARMUP_WALKED || cc.sharePolicy === false) return; // (sharePolicy false: tests keep sharing on)
  if (cc.env.steps < SHARE_MIN_STEPS * st.walked) { cc.share = false; cc.shareOff = 'cheap'; return; }
  const look = st.treeHits + st.sharedWalked;
  if (look >= SHARE_LOS_WARMUP_LOOKUPS && st.exactLos > SHARE_MAX_EXACT_LOS * look && st.treeHits < SHARE_LOS_MIN_HIT_RATE * look) {
    cc.share = false;
    cc.shareOff = 'los';
  }
}

// The answer ctx.choice(node) gives under routeChoices rc (makeRouteCtx semantics); NO_ANSWER where it would throw
const NO_ANSWER = Symbol('noChoice');
function choiceAnswer(rc, decl, node) {
  if (rc && rc[node] != null) return rc[node];
  if (decl && decl[node]) return decl[node].default;
  return NO_ANSWER;
}

// Census of one skeleton: { best: the chosen variant's result (+ variant, routeChoice) or null, evals: logical 240-walk
// evaluations (the sequential census's count, memo hits included: the run clock is charged per logical evaluation) }
function censusSkeleton(ships, bounds, cc) {
  const variants = censusVariants(bounds, cc.features);
  const reachOf = cc.targetWeights ? (x) => x.targetReach : (x) => x.bossReach;
  // Wave 53: reach runs -> battles fought up to the target (avgTargetBattles); otherwise the boss-battle count as before
  const battlesOf = cc.reachRun ? (x) => x.avgTargetBattles : (x) => x.avgBossBattles;
  const runRc = cc.runRc;
  const routeOpts = (v) => {
    const o = cc.targetWeights ? { ...v, targetWeights: cc.targetWeights, ...(cc.reachRun ? { targetBattles: true } : {}) } : v;
    return runRc && !o.routeChoices ? { ...o, routeChoices: runRc } : o; // Phase D (E1): run choices (null on legacy maps)
  };
  let evals = 0;
  const proxies = [];
  const memo = []; // per variant index: [{ log: Map(node -> answer), rr }]
  const losAns = losAnswer(cc.mapDef, bounds.maxLoS);
  const st = cc.stats;
  const evalVariant = (vi, opts) => {
    evals++;
    st.evals++;
    const rc = opts.routeChoices || null;
    const list = memo[vi] || (memo[vi] = []);
    for (const e of list) {
      let same = true;
      for (const [node, ans] of e.log) if (choiceAnswer(rc, cc.decl, node) !== ans) { same = false; break; }
      if (same) { st.skeletonMemo++; return e.rr; }
    }
    let px = proxies[vi];
    if (!px) {
      const raw = buildRouteProxy(ships, cc.mapDef, bounds, opts);
      px = proxies[vi] = { raw, rf: cc.share ? recordingFleet(raw, cc.rec) : null };
    }
    const share = cc.share && !cc.shareBroken;
    if (share) {
      const hit = treeLookup(cc, px.rf, rc, losAns);
      if (hit) { st.treeHits++; list.push(hit); return hit.rr; }
    }
    const log = new Map();
    let rr;
    st.walked++;
    if (share) {
      const rec = cc.rec;
      RK.resetCountsViews(px.rf);
      rec.begin();
      try {
        rr = walkPureRouting(px.rf, cc.env, cc.hqLevel, bounds.maxLoS, cc.trials, cc.seed, opts, log, rec, losAns);
      } finally { rec.on = false; }
      st.sharedWalked++;
      if (rec.losRead && typeof losAns === 'number') st.exactLos++;
      if (rec.fleetRead) st.unshareable++;
      else treeInsert(cc, px.rf.length, rec.order, rec.answers, { log, rr });
      shareCheck(cc);
    } else {
      rr = walkPureRouting(px.raw, cc.env, cc.hqLevel, bounds.maxLoS, cc.trials, cc.seed, opts, log);
    }
    list.push({ log, rr });
    return rr;
  };
  const better = (rr, cur) => reachOf(rr) > reachOf(cur) + 1 || (Math.abs(reachOf(rr) - reachOf(cur)) <= 1 && battlesOf(rr) < battlesOf(cur));
  // Phase D (E1 v2): pick the branch-choice combination on the plain variant, then test the gear variants with it
  let skChoice = null;
  if (cc.choiceCombos) {
    let bestC = null;
    for (const combo of cc.choiceCombos) {
      const rr = evalVariant(0, routeOpts({ ...variants[0], routeChoices: { ...runRc, ...combo } }));
      if (!bestC || better(rr, bestC.rr)) bestC = { rr, combo };
    }
    skChoice = bestC.combo;
  }
  let bestV = null;
  for (let vi = 0; vi < variants.length; vi++) {
    const v = variants[vi];
    // Shared CRN seed across skeletons + 240 pure-route trials so identical-route skeletons never suffer independent jitter (Audit #5 P1-6)
    const rr = evalVariant(vi, routeOpts(skChoice ? { ...v, routeChoices: { ...runRc, ...skChoice } } : v));
    if (!bestV || better(rr, bestV)) bestV = { ...rr, variant: v };
  }
  if (bestV && skChoice) bestV.routeChoice = skChoice;
  return { best: bestV, evals };
}

// The ship fields the proxy fleet reads (what a worker job carries per ship)
function censusShips(ships) {
  return ships.map((s) => ({ masterId: s.masterId, stype: s.stype, baseSpeed: s.baseSpeed, speed: s.speed, baseLos: s.baseLos, maxHp: s.maxHp }));
}

// Worker side of a 'route' job: items = [{ ships (censusShips), bounds }] -> [{ best, evals }]
const workerCtxCache = { spec: null, cc: null };
function censusChunk(mapDef, spec, items) {
  let cc = workerCtxCache.cc;
  if (!cc || workerCtxCache.spec !== JSON.stringify(spec)) {
    cc = censusContext(mapDef, spec);
    workerCtxCache.spec = JSON.stringify(spec);
    workerCtxCache.cc = cc;
  }
  return items.map((it) => censusSkeleton(it.ships, it.bounds, cc));
}

module.exports = {
  CENSUS_TRIALS, PAR_CENSUS_CHUNK, PAR_CENSUS_MIN, PAR_CENSUS_SWITCH_MS,
  walkEnv, buildRouteProxy, walkPureRouting, evalPureRouting,
  censusVariants, censusSpec, censusContext, censusSkeleton, censusShips, censusChunk,
  losAnswer, // (tests)
};
