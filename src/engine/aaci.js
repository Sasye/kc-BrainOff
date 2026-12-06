'use strict';
// Anti-Air Cut-in (対空カットイン / AACI) table #1-#53 and matching logic.
// Source: audit18 spec (aaci_spec.md / aaci_table.json) compiled from en.kancollewiki.net Template:AACI + Aerial_Combat,
// wikiwiki.jp「対空砲火」and zh.kcwiki「航空战#对空Cut-In」(2026-11-29).
// - prio: global roll order (en Priority Order; #37 = 36 per zh, en lists 35 = duplicate of #28).
// - total: guaranteed shootdown A+B when the AACI fires (project semantics: fixed = total - 1, see resolveStage2).
// - K: variable modifier on the fixed shootdown. K / total: majority of the three sites, en preferred when only two give a value.
// - rate: single-roll trigger rate (en %); #47-#53 are unconfirmed on all three sites (en「?」, zh「50%?」/ #47「70?/75?」):
//   0.50 (#47 0.70) is a placeholder — 三站未给出确定值，推断.
// - ships: ids = masterId whitelist, ctype = api_ctype whitelist, any = every ship (enemy ships only ever use `any` rows).
//   Site-specific extra ships follow the spec's adopted column (en): 時雨改三 961 is included for #15/#16/#24 (en/zh),
//   not for #21 (zh only); 大和改/武蔵改 are not in #26 (en only); 涼波改二/補 are not in #49-#52 (jp only);
//   #50 uses 秋月型改/改二 (en), #52 excludes 秋月型 (en/jp).
// - equip: OR-list of plans; each plan is an AND-list of predicates and EVERY predicate must be met by a DIFFERENT
//   equipment piece (bipartite matching by backtracking, max 6 items x 4 predicates). Reinforcement-slot items count.
// All thresholds use the equipment's raw api_tyku (e.aa); improvement / fit / visible bonuses never count.

const RADAR_TYPE2 = new Set([12, 13, 93]); // small / large radar (+ large radar II). Submarine radar (51) does not count (jp).

const PRED = {
  HA: (e) => e.icon === 16,                                    // 高角砲 icon (main-gun or secondary-gun HA mounts)
  HA8: (e) => e.icon === 16 && (e.aa || 0) >= 8,               // 特殊高角砲 (built-in fire director)
  HA9: (e) => e.icon === 16 && (e.aa || 0) >= 9,
  HA7MAX: (e) => e.icon === 16 && (e.aa || 0) <= 7,
  AAG: (e) => e.type2 === 21,                                  // 対空機銃 (incl. rocket launchers 51/274/301)
  AAG3: (e) => e.type2 === 21 && (e.aa || 0) >= 3,
  AAG3_8: (e) => e.type2 === 21 && (e.aa || 0) >= 3 && (e.aa || 0) <= 8,
  AAG4: (e) => e.type2 === 21 && (e.aa || 0) >= 4,
  AAG5: (e) => e.type2 === 21 && (e.aa || 0) >= 5,
  AAG6: (e) => e.type2 === 21 && (e.aa || 0) >= 6,
  AAG9: (e) => e.type2 === 21 && (e.aa || 0) >= 9,             // 特殊機銃 (131, 173, 191, 575)
  AAFD: (e) => e.type2 === 36,                                 // 高射装置 (built-in HA fire directors do NOT count, jp *50)
  RADAR: (e) => RADAR_TYPE2.has(e.type2),
  AIR_RADAR: (e) => RADAR_TYPE2.has(e.type2) && (e.aa || 0) >= 2,
  AIR_RADAR4: (e) => RADAR_TYPE2.has(e.type2) && (e.aa || 0) >= 4,
  LARGE_GUN: (e) => e.type2 === 3,
  T3_SHELL: (e) => e.type2 === 18,
};

const AACI_TABLE = [
  { id: 1, prio: 12, A: 3, B: 5, total: 8, K: 1.7, rate: 0.643, ships: {ctype: [54]}, equip: [['HA', 'HA', 'RADAR']] },
  { id: 2, prio: 17, A: 3, B: 4, total: 7, K: 1.7, rate: 0.574, ships: {ctype: [54], ids: [1040]}, equip: [['HA8', 'AIR_RADAR']] },
  { id: 3, prio: 32, A: 2, B: 3, total: 5, K: 1.6, rate: 0.495, ships: {ctype: [54]}, equip: [['HA', 'HA']] },
  { id: 4, prio: 16, A: 5, B: 2, total: 7, K: 1.5, rate: 0.514, ships: {any: true}, equip: [['LARGE_GUN', 'T3_SHELL', 'AAFD', 'AIR_RADAR']] },
  { id: 5, prio: 33, A: 2, B: 3, total: 5, K: 1.5, rate: 0.544, ships: {any: true, excludeCtype: [54]}, equip: [['HA8', 'HA8', 'AIR_RADAR']] },
  { id: 6, prio: 34, A: 4, B: 1, total: 5, K: 1.45, rate: 0.396, ships: {any: true}, equip: [['LARGE_GUN', 'T3_SHELL', 'AAFD']] },
  { id: 7, prio: 42, A: 2, B: 2, total: 4, K: 1.35, rate: 0.445, ships: {any: true, excludeCtype: [54]}, equip: [['HA', 'AAFD', 'AIR_RADAR']] },
  { id: 8, prio: 39, A: 2, B: 3, total: 5, K: 1.4, rate: 0.495, ships: {any: true, excludeCtype: [54]}, equip: [['HA8', 'AIR_RADAR']] },
  { id: 9, prio: 52, A: 1, B: 2, total: 3, K: 1.3, rate: 0.396, ships: {any: true}, equip: [['HA', 'AAFD']] },
  { id: 10, prio: 6, A: 3, B: 6, total: 9, K: 1.65, rate: 0.594, ships: {ids: [428, 1031, 1071]}, equip: [['HA', 'AAG9', 'AIR_RADAR']] },
  { id: 11, prio: 9, A: 2, B: 5, total: 7, K: 1.5, rate: 0.544, ships: {ids: [428, 1031]}, equip: [['HA', 'AAG9']] },
  { id: 12, prio: 46, A: 1, B: 3, total: 4, K: 1.25, rate: 0.445, ships: {any: true}, equip: [['AAG9', 'AAG3', 'AIR_RADAR']] },
  { id: 13, prio: 40, A: 1, B: 4, total: 5, K: 1.35, rate: 0.346, ships: {any: true, excludeIds: [428]}, equip: [['HA8', 'AAG9', 'AIR_RADAR']] },
  { id: 14, prio: 31, total: 5, K: 1.45, rate: 0.623, ships: {ids: [141, 1071]}, equip: [['HA', 'AAG', 'AIR_RADAR']] },
  { id: 15, prio: 41, total: 4, K: 1.3, rate: 0.534, ships: {ids: [141, 1035, 961]}, equip: [['HA', 'AAG']] },
  { id: 16, prio: 30, total: 5, K: 1.4, rate: 0.613, ships: {ids: [470, 1035, 622, 961]}, equip: [['HA', 'AAG', 'AIR_RADAR']] },
  { id: 17, prio: 49, total: 3, K: 1.25, rate: 0.564, ships: {ids: [470, 979]}, equip: [['HA', 'AAG']] },
  { id: 18, prio: 50, total: 3, K: 1.2, rate: 0.584, ships: {ids: [418, 979]}, equip: [['AAG9']] },
  { id: 19, prio: 26, total: 6, K: 1.45, rate: 0.564, ships: {ids: [487]}, equip: [['HA7MAX', 'AAG9']] },
  { id: 20, prio: 43, total: 4, K: 1.25, rate: 0.643, ships: {ids: [487]}, equip: [['AAG9']] },
  { id: 21, prio: 27, total: 6, K: 1.45, rate: 0.6, ships: {ids: [488, 1071, 1035, 1040]}, equip: [['HA', 'AIR_RADAR']] },
  { id: 22, prio: 51, total: 3, K: 1.2, rate: 0.643, ships: {ids: [548]}, equip: [['AAG9']] },
  { id: 23, prio: 53, total: 2, K: 1.05, rate: 0.792, ships: {ids: [539, 530]}, equip: [['AAG3_8']] },
  { id: 24, prio: 44, total: 4, K: 1.25, rate: 0.613, ships: {ids: [477, 478, 1035, 961]}, equip: [['HA', 'AAG3_8']] },
  { id: 25, prio: 10, total: 8, K: 1.55, rate: 0.594, ships: {ids: [82, 88, 553, 554]}, equip: [['ID:274', 'AIR_RADAR', 'T3_SHELL']] },
  { id: 26, prio: 15, total: 7, K: 1.4, rate: 0.554, ships: {ids: [911, 916, 546]}, equip: [['ID:275', 'AIR_RADAR']] },
  { id: 27, prio: 20, total: 7, K: 1.55, rate: 0.519, ships: {ids: [321, 1031]}, equip: [['ID:71|220|275', 'ID:274', 'AIR_RADAR']] },
  { id: 28, prio: 35, total: 5, K: 1.4, rate: 0.554, ships: {ids: [82, 88, 553, 554, 148, 546]}, equip: [['ID:274', 'AIR_RADAR']] },
  { id: 29, prio: 28, total: 6, K: 1.55, rate: 0.594, ships: {ids: [557, 558]}, equip: [['HA', 'AIR_RADAR']] },
  { id: 30, prio: 38, total: 4, K: 1.3, rate: 0.495, ships: {ids: [477, 579, 630]}, equip: [['HA', 'HA', 'HA']] },
  { id: 31, prio: 47, total: 3, K: 1.25, rate: 0.495, ships: {ids: [477, 979]}, equip: [['HA', 'HA']] },
  { id: 32, prio: 45, total: 4, K: 1.2, rate: 0.594, ships: {ctype: [67, 78, 82, 88, 108, 112, 134, 135], ids: [149, 150, 151, 152, 591, 592, 593, 954, 694]}, equip: [['ID:300', 'ID:191'], ['ID:301', 'ID:191'], ['ID:301', 'ID:301']] },
  { id: 33, prio: 37, total: 4, K: 1.35, rate: 0.415, ships: {ids: [579, 630]}, equip: [['HA', 'AAG4']] },
  { id: 34, prio: 13, total: 8, K: 1.6, rate: 0.594, ships: {ctype: [91], ids: [1040]}, equip: [['ID:308', 'ID:308']] },
  { id: 35, prio: 18, total: 7, K: 1.55, rate: 0.544, ships: {ctype: [91], ids: [1040]}, equip: [['ID:308', 'ID:284|313']] },
  { id: 36, prio: 19, total: 7, K: 1.55, rate: 0.495, ships: {ctype: [91], ids: [1040]}, equip: [['ID:284|313', 'ID:284|313', 'ID:307']] },
  { id: 37, prio: 36, total: 5, K: 1.45, rate: 0.396, ships: {ctype: [91]}, equip: [['ID:313', 'ID:313']] },
  { id: 38, prio: 1, total: 11, K: 1.85, rate: 0.594, ships: {ctype: [99]}, equip: [['ID:363', 'ID:363']] },
  { id: 39, prio: 2, total: 11, K: 1.7, rate: 0.55, ships: {ctype: [99]}, equip: [['ID:363', 'ID:362']] },
  { id: 40, prio: 3, total: 11, K: 1.7, rate: 0.55, ships: {ctype: [99]}, equip: [['ID:362|363', 'ID:362|363', 'ID:307']] },
  { id: 41, prio: 5, total: 10, K: 1.65, rate: 0.595, ships: {ctype: [99]}, equip: [['ID:362|363', 'ID:362|363']] },
  { id: 42, prio: 4, total: 11, K: 1.7, rate: 0.643, ships: {ids: [911, 916, 546]}, equip: [['ID:464', 'ID:464', 'ID:142|460', 'AAG6']] },
  { id: 43, prio: 7, total: 9, K: 1.65, rate: 0.594, ships: {ids: [911, 916, 546]}, equip: [['ID:464', 'ID:464', 'ID:142|460']] },
  { id: 44, prio: 14, total: 7, K: 1.65, rate: 0.544, ships: {ids: [911, 916, 546]}, equip: [['ID:464', 'ID:142|460', 'AAG6']] },
  { id: 45, prio: 21, total: 7, K: 1.55, rate: 0.495, ships: {ids: [911, 916, 546]}, equip: [['ID:464', 'ID:142|460']] },
  { id: 46, prio: 8, total: 9, K: 1.55, rate: 0.495, ships: {ids: [593]}, equip: [['ID:502|503', 'AAG9', 'AIR_RADAR']] },
  { id: 47, prio: 48, total: 3, K: 1.3, rate: 0.7, ships: {ids: [497, 145, 961, 498, 975]}, equip: [['ID:529', 'ID:529'], ['ID:529', 'ID:505'], ['ID:529', 'AIR_RADAR4']] },
  { id: 48, prio: 11, total: 9, K: 1.75, rate: 0.643, ships: {ids: [330, 963, 346, 357, 968, 537, 538, 1046, 1040]}, equip: [['ID:533', 'ID:533', 'AIR_RADAR4']] },
  { id: 49, prio: 23, total: 7, K: 1.5, rate: 0.5, ships: {ids: [426, 1035, 1040, 986, 987, 981, 1033, 982, 983, 1071]}, equip: [['HA8', 'HA8', 'AIR_RADAR4']] },
  { id: 50, prio: 22, total: 8, K: 1.5, rate: 0.5, ships: {ids: [426, 1035, 1040, 986, 987, 981, 1033, 982, 983, 330, 963, 346, 357, 968, 537, 538, 1046]}, equip: [['ID:533|553', 'ID:533|553', 'ID:121', 'AIR_RADAR4']] },
  { id: 51, prio: 24, total: 6, K: 1.4, rate: 0.5, ships: {ids: [426, 1035, 1040, 986, 987, 981, 1033, 982, 983]}, equip: [['ID:553|533', 'AAG5', 'AIR_RADAR4']] },
  { id: 52, prio: 25, total: 6, K: 1.4, rate: 0.5, ships: {ids: [426, 1035, 1040, 986, 987, 981, 1033, 982, 983]}, equip: [['ID:553', 'ID:553', 'ID:121']] },
  { id: 53, prio: 29, total: 5, K: 1.6, rate: 0.6, ships: {ids: [1031, 1071]}, equip: [['HA9', 'AIR_RADAR4']] },
];

const predCache = new Map();
function getPred(tok) {
  let f = predCache.get(tok);
  if (f) return f;
  if (tok.startsWith('ID:')) {
    const ids = new Set(tok.slice(3).split('|').map(Number));
    f = (e) => ids.has(e.id);
  } else {
    f = PRED[tok];
    if (!f) throw new Error(`[aaci] unknown predicate ${tok}`);
  }
  predCache.set(tok, f);
  return f;
}

// Each predicate of `plan` must be satisfied by a distinct item (backtracking bipartite match).
// `fs` = compiled predicate functions of one plan (see PLAN_FNS).
function matchCompiled(equips, fs) {
  const n = equips.length;
  if (fs.length > n) return false;
  let used = 0; // bitmask: a ship carries at most 6 + 1 (reinforcement) items
  const rec = (k) => {
    if (k === fs.length) return true;
    const f = fs[k];
    for (let i = 0; i < n; i++) {
      const bit = 1 << i;
      if (!(used & bit) && f(equips[i])) {
        used |= bit;
        if (rec(k + 1)) return true;
        used &= ~bit;
      }
    }
    return false;
  };
  return rec(0);
}

function matchPlan(equips, plan) {
  if (equips.length > 30) { // bitmask guard (never hit by real ships); fall back to an explicit `used` array
    const fs = plan.map(getPred);
    const used = new Array(equips.length).fill(false);
    const rec = (k) => {
      if (k === fs.length) return true;
      for (let i = 0; i < equips.length; i++) {
        if (!used[i] && fs[k](equips[i])) {
          used[i] = true;
          if (rec(k + 1)) return true;
          used[i] = false;
        }
      }
      return false;
    };
    return rec(0);
  }
  return matchCompiled(equips, plan.map(getPred));
}

// Wave 28 (C5a): abyssal ships use the enemy rows; practice opponents (isPlayerShip) use the player rows (their AACI fires)
const isAbyssalShip = (s) => !!s.isEnemy && !s.isPlayerShip;
function isShipEligible(s, row) {
  const sh = row.ships;
  if (isAbyssalShip(s)) return !!sh.any;
  if (sh.excludeCtype && sh.excludeCtype.includes(s.ctype || 0)) return false;
  if (sh.excludeIds && sh.excludeIds.includes(s.masterId || 0)) return false;
  if (sh.any) return true;
  return (!!sh.ids && sh.ids.includes(s.masterId || 0)) || (!!sh.ctype && sh.ctype.includes(s.ctype || 0));
}

// ---- Performance layer (audit18 P2-A). Behaviour is identical to the plain "scan all 53 rows, match, sort by prio" loop:
// * prios are 53 distinct values (verify_wave19_special asserts it), so walking the rows pre-sorted by prio yields exactly
//   the old `out.sort((a, b) => a.prio - b.prio)` order;
// * ship eligibility depends only on (isEnemy, masterId, ctype) -> rows are pre-filtered per key and memoised;
// * the candidate list depends only on those three fields plus the non-consumed equipment (id / icon / type2 / raw aa).
//   Per spec (aaci_spec.md §1.2/§1.3/§2) nothing else matters: rates are fixed ("unaffected by anything"), predicates read
//   raw api_tyku only (no improvement / fit / visible bonus), and no AACI depends on on-slot aircraft counts, HP state,
//   morale, formation or air state. HP > 0 (participation) is checked per roll in rollAACI, never cached.
// Cache validity: an entry is reused only when (isEnemy, masterId, ctype) and the id / icon / type2 / raw aa of every
// non-consumed item (in slot order) are identical, i.e. exactly the inputs of the matching above. Damage-control
// consumption (`_consumed`, the only in-battle equipment change) therefore changes the key automatically. Ships are
// re-cloned per sortie (allies) / per battle (enemies), so the key is content-based rather than object-based.
const ROWS_BY_PRIO = AACI_TABLE.slice().sort((a, b) => a.prio - b.prio);
const PLAN_FNS = new Map(AACI_TABLE.map((r) => [r, r.equip.map((plan) => plan.map(getPred))]));
const ENEMY_ROWS = ROWS_BY_PRIO.filter((r) => isShipEligible({ isEnemy: true }, r));
const allyRowsMemo = new Map();
function eligibleRows(isEnemy, masterId, ctype) {
  if (isEnemy) return ENEMY_ROWS;
  const key = `${masterId}|${ctype}`;
  let rows = allyRowsMemo.get(key);
  if (!rows) {
    const probe = { isEnemy: false, masterId, ctype };
    rows = ROWS_BY_PRIO.filter((r) => isShipEligible(probe, r));
    allyRowsMemo.set(key, rows);
  }
  return rows;
}

const EMPTY = Object.freeze([]);
function computeAACIs(eqs, rows) {
  if (!eqs.length) return EMPTY;
  const out = [];
  for (const r of rows) {
    const plans = PLAN_FNS.get(r);
    let ok = false;
    for (let p = 0; p < plans.length; p++) {
      if (plans[p].length <= eqs.length && matchCompiled(eqs, plans[p])) { ok = true; break; }
    }
    if (!ok) continue;
    out.push({ id: r.id, prio: r.prio, fixed: r.total - 1, total: r.total, A: r.A != null ? r.A : null, B: r.B != null ? r.B : null, K: r.K, prob: r.rate });
  }
  return out.length ? out : EMPTY;
}

// Content-keyed cache: bucket by (side, masterId); each entry stores ctype + the flat [id, icon, type2, aa] signature of
// the non-consumed items, so a hit needs no allocation and stays correct even if an equips array or item were mutated.
const allyBuckets = new Map();
const enemyBuckets = new Map();
const BUCKET_MAX = 64;
let cacheEntries = 0;
const CACHE_MAX_ENTRIES = 20000;

// Internal: cached candidate list (prio ascending). Callers must not mutate it.
function cachedShipAACIs(s) {
  const equips = s.equips;
  const n = equips ? equips.length : 0;
  const isEnemy = isAbyssalShip(s);
  const masterId = s.masterId || 0;
  const ctype = s.ctype || 0;
  const buckets = isEnemy ? enemyBuckets : allyBuckets;
  let bucket = buckets.get(masterId);
  if (bucket) {
    for (let b = 0; b < bucket.length; b++) {
      const ent = bucket[b];
      if (ent.ctype !== ctype) continue;
      const sig = ent.sig;
      let j = 0;
      let ok = true;
      for (let i = 0; i < n; i++) {
        const e = equips[i];
        if (!e || e._consumed) continue;
        if (j >= sig.length || sig[j] !== e.id || sig[j + 1] !== e.icon || sig[j + 2] !== e.type2 || sig[j + 3] !== e.aa) { ok = false; break; }
        j += 4;
      }
      if (ok && j === sig.length) return ent.list;
    }
  }
  const eqs = [];
  const sig = [];
  for (let i = 0; i < n; i++) {
    const e = equips[i];
    if (e && !e._consumed) { eqs.push(e); sig.push(e.id, e.icon, e.type2, e.aa); }
  }
  const list = computeAACIs(eqs, eligibleRows(isEnemy, masterId, ctype));
  if (cacheEntries >= CACHE_MAX_ENTRIES) { allyBuckets.clear(); enemyBuckets.clear(); cacheEntries = 0; bucket = null; }
  if (!bucket) { bucket = []; buckets.set(masterId, bucket); }
  if (bucket.length >= BUCKET_MAX) { cacheEntries -= bucket.length; bucket.length = 0; }
  bucket.push({ ctype, sig, list });
  cacheEntries++;
  return list;
}

// All AACIs a ship qualifies for: [{ id, prio, fixed, total, A, B, K, prob }] (prio ascending).
// `equips` of a battle ship already include the reinforcement slot (cloneShipForSortie, isExSlot).
// Public API returns fresh objects (callers may mutate them); the simulator uses the cached list directly.
function getShipAACIs(s) {
  return cachedShipAACIs(s).map((c) => ({ ...c }));
}

// Fleet roll (2023-05-26+ rule, all three sites): every (ship, AACI) candidate in the fleet is rolled with an independent
// random number in ascending prio, ties broken by fleet position; the first success is the fleet's AACI for this stage.
// Implementation: k-way merge of the per-ship (already prio-sorted) lists. Picking the strictly smallest (prio, slotPos)
// head and, on a full tie, the earliest ship in `fleet` reproduces the former stable `all.sort(prio || slotPos)` order
// exactly, so Math.random() is consumed in the same order and the same number of times.
const mergeLists = [];
const mergePos = [];
const mergePtr = [];
function rollAACI(fleet) {
  let n = 0;
  for (let idx = 0; idx < fleet.length; idx++) {
    const s = fleet[idx];
    if (!s || !(s.hp > 0)) continue;
    const list = cachedShipAACIs(s);
    if (!list.length) continue;
    mergeLists[n] = list;
    mergePos[n] = s.slotPos != null ? s.slotPos : idx;
    mergePtr[n] = 0;
    n++;
  }
  let hit = null;
  if (n === 1) {
    const list = mergeLists[0];
    for (let i = 0; i < list.length; i++) {
      if (Math.random() < list[i].prob) { hit = { ...list[i], slotPos: mergePos[0] }; break; }
    }
  } else if (n > 1) {
    for (;;) {
      let best = -1;
      let bPrio = 0;
      let bPos = 0;
      for (let k = 0; k < n; k++) {
        const L = mergeLists[k];
        const p = mergePtr[k];
        if (p >= L.length) continue;
        const cp = L[p].prio;
        if (best < 0 || cp < bPrio || (cp === bPrio && mergePos[k] < bPos)) { best = k; bPrio = cp; bPos = mergePos[k]; }
      }
      if (best < 0) break;
      const c = mergeLists[best][mergePtr[best]++];
      if (Math.random() < c.prob) { hit = { ...c, slotPos: mergePos[best] }; break; }
    }
  }
  for (let k = 0; k < n; k++) mergeLists[k] = null;
  return hit;
}

module.exports = { AACI_TABLE, AACI_PREDICATES: PRED, matchPlan, isAaciShipEligible: isShipEligible, getShipAACIs, rollAACI };
