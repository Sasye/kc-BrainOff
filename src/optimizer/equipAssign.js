'use strict';

// Wave 34: exact same-kind equipment (re)assignment.
// autoEquipFleet is a greedy (ship type / fleet order, each takeBest takes the best unused item the ship can equip), so a
// front ship that can equip A > B > C takes A even when a back ship can only equip A / C (back gets C, B stays unused; the
// optimum is front B, back A). This module solves, per equipment kind, the maximum-weight assignment of items to the slots
// that hold that kind (every slot stays filled, weight = the slot's own score, forbidden pairs excluded) with the Hungarian
// method. Sizes are tiny (a kind has <= ~12 slots; candidate items are pruned to each slot's top-n, which provably keeps an
// optimum: if a slot's item were not among its n best feasible items, one of those n is free -- the other n-1 slots hold at
// most n-1 of them -- and swapping it in does not lower the total).
// Used by autoEquipFleet (pass after the greedy, slot roles = the takeBest pred / scoreFn) and by the global optimizer's
// Stage 3 (candidate representation: pool ids; generic per-kind score, see reassignCandidateByKind).

const {
  ETYPE, STYPE, LOS_WEIGHT, TORP_SQD_LOOKOUT_ID, MORTAR_ID, MORTAR_CONC_ID, WG42_ID, TYPE4_ROCKET_ID, TYPE4_ROCKET_CONC_ID, FIGHTER_BOMBER_IDS, AIR_IMPROV_FB_IDS, PURE_DC_IDS, ASW_SYNERGY_DC_IDS, ASW_SYNERGY_DCP_IDS, GUN_D2_ID, GUN_D3_ID, ANTI_INSTALL_DB_IDS, AMP_TANK_IDS,
  LATE_SUB_TORP_IDS, UNCONDITIONAL_OASW_IDS, UNCONDITIONAL_OASW_NAME_RE,
} = require('../rules/constants');
const { nightPlaneKind, calcSlotAirPower, cloneShipForSortie, canOASW, calcShipRange } = require('../rules/combat');
const { canEquipExSlotMaster, canEquipInSlot, slotAllows, hasSlotRestrictions } = require('../data/portLoader');
const { calcEquipFitScoreBonus, calcVisibleEquipBonus, CL_OVERWEIGHT_203_IDS } = require('../data/equipBonuses');
const AACI = require('../rules/aaci'); // Wave 52: AACI table (read-only)
const TR = require('../rules/transport'); // Wave 61: TP tables (transport gauges)

const FORBIDDEN = 1e12;
const IMPROVE_EPS = 1e-6;
// tie preference: an item stays in its current slot unless moving it is strictly better (raw totals decide acceptance)
const KEEP_BONUS = 1e-7;

// Review (Wave 34, LOW-3): role / generic scores are slot-size blind, so a fit-bonus chain could move the stronger attack plane
// from a large slot to a small one (one slot worse, the common score up). For aircraft kinds every accepted change component
// must keep the slot-weighted airstrike / air-power aggregate: sum of stat x sqrt(slot planes) (the airstrike base and the
// fighter-power formula both scale with sqrt(planes) x the plane's bomb / torp / aa, visible fit bonus included for bombers; air power uses raw AA -- Wave 51).
const PLANE_STAT = new Map([
  [ETYPE.FIGHTER, 'aa'], [ETYPE.SEAPLANE_FIGHTER, 'aa'], [ETYPE.JET_FIGHTER, 'aa'],
  [ETYPE.DIVE_BOMBER, 'bomb'], [ETYPE.JET_FIGHTER_BOMBER, 'bomb'], [ETYPE.SEAPLANE_BOMBER, 'bomb'],
  [ETYPE.TORP_BOMBER, 'torp'],
]);
// Fighter kinds (stat 'aa'): the engine's own slot air power (aa + improvement, sqrt(planes), proficiency bonus; raw AA, no
// visible AA bonus -- Wave 51) -- review 2: a fighter with less aa but full proficiency is a real upgrade. Bomber kinds: airstrike stat
// (bomb / torp + visible bonus + the engine's 0.2 x improvement for DB / SPB / TB, fighter-bombers excluded) x sqrt(planes);
// proficiency only changes crits there, so it is not weighed.
function planeSlotValue(ship, slotIdx, e) {
  const key = e ? PLANE_STAT.get(e.type2) : null;
  if (!key) return 0;
  const cap = ((ship && ship.slotPlanes) || [])[slotIdx] || 0;
  if (cap <= 0) return 0;
  const vb = calcVisibleEquipBonus(ship, [e]);
  const bonus = (vb && vb[key]) || 0;
  // Wave 51 (audit20 B-F4): fighter power uses the plane's raw AA -- visible fit bonuses are not part of air power (en Fighter
  // Power; wikiwiki 艦載機熟練度; zh 航空战), same as the engine's calcSlotAirPower
  if (key === 'aa') return calcSlotAirPower(e, cap, false);
  const improv = (e.lv || 0) > 0 && (e.type2 === ETYPE.TORP_BOMBER || e.type2 === ETYPE.SEAPLANE_BOMBER
    || (e.type2 === ETYPE.DIVE_BOMBER && (!FIGHTER_BOMBER_IDS.has(e.id) || AIR_IMPROV_FB_IDS.has(e.id)))) ? 0.2 * e.lv : 0;
  return ((e[key] || 0) + bonus + improv) * Math.sqrt(cap);
}
// Wave 49 (geminireview §34): slot-aware permutation of planes. The role scores that drive every assignment are slot-blind
// (fighter aa x 10 + alv x 6 ...), so any permutation of the same fighters scores the same and the greedy order (fighters fill
// the SMALLEST carrier slots first, best fighter first) stayed: 紫電改二 in the 10 / 12 slots, 九六式艦戦 in a 24 slot -- 15 air
// power lost on 7-2-2. entries: [{ ship, slotIdx, item, allowed(item) }] of ONE kind (the caller groups them: fighters, torpedo
// bombers, dive bombers ...). The held items are re-assigned to maximise the summed planeSlotValue (fighters: the engine's slot
// air power; bombers: airstrike stat x sqrt(planes)) -- rearrangement: the best plane goes to the biggest slot of that kind.
// Only the held items move (no free item enters, per-slot kinds and per-ship counts unchanged). itemOf(token) -> equipment
// (pool ids in Stage 3). Returns the new token per entry, or null when no strict gain exists.
// opts.apGuard (review 3: every non-fighter kind): the summed slot air power must not drop -- a dive bomber with AA (fighter-
// bomber, 岩井隊) or a torpedo bomber with AA also adds air power, which the airstrike value does not see.
// opts.valueFn(ship, slotIdx, item, entry): the slot value (default planeSlotValue; night planes: planeValueOf, which reads entry.night).
function planePermutation(entries, itemOf = (x) => x, opts = {}) {
  if (!entries || entries.length < 2) return null;
  const vf = opts.valueFn || planeSlotValue;
  const slots = entries.map((x) => ({ cur: x.item, allowed: x.allowed, score: (t) => vf(x.ship, x.slotIdx, itemOf(t), x) }));
  const r = optimalAssignment(slots, entries.map((x) => x.item));
  if (!r.changed) return null;
  if (opts.apGuard) {
    const ap = (asg) => entries.reduce((a, x, k) => a + calcSlotAirPower(itemOf(asg[k]), ((x.ship.slotPlanes || [])[x.slotIdx]) || 0, false), 0);
    if (ap(r.assign) < ap(entries.map((x) => x.item)) - 1e-9) {
      // the planes without AA have a slot-independent air power (proficiency only): permute those, the AA ones stay
      const free = entries.map((x, k) => k).filter((k) => !((itemOf(entries[k].item).aa || 0) > 0));
      if (free.length < 2 || free.length === entries.length) return null;
      const sub = planePermutation(free.map((k) => entries[k]), itemOf, { valueFn: opts.valueFn });
      if (!sub) return null;
      const out = entries.map((x) => x.item);
      free.forEach((k, j) => { out[k] = sub[j]; });
      return out;
    }
  }
  return r.assign;
}
// Wave 49: grouping of the held planes for planePermutation (autoEquipFleet and Stage 3 share it). Key = EA.stage3SlotClass
// (fighters / torpedo bombers / dive bombers ... ; night planes, NOAP, Saiun, carrier recon apart); seaplanes are left to the
// Wave 42 seaplane value (review 2); with submarines on the map (opts.subs) a plane with ASW only moves within its own ship
// (review 1: the ship's equipment ASW decides OASW / ASW attacks -- e.g. a CVL's opening ASW). planeEntries: [{ ship, slotIdx,
// item, allowed, cls, shipKey }]. Returns Map(key -> entries).
const PLANE_FTR_CLS = /^(6|45|56):/;
// Wave 49b: night planes (stage3SlotClass ':n...') -- the slot-dependent part of the carrier night attack (combat.js
// calcCarrierNightAirPower): B x (fp + torp + bomb + asw) x sqrt(planes), B = 0.45 for NF / NTB / NDB, 0.3 otherwise (the 3 x planes
// term is the same for any permutation of one kind); added to the day value (air power / airstrike), and air power must not drop.
function nightPlaneSlotValue(ship, slotIdx, e) {
  const kind = e ? nightPlaneKind(e) : null;
  const n = ((ship && ship.slotPlanes) || [])[slotIdx] || 0;
  if (!kind || n <= 0) return 0;
  const B = kind === 'NF' || kind === 'NTB' || kind === 'NDB' ? 0.45 : 0.3;
  return B * ((e.fp || 0) + (e.torp || 0) + (e.bomb || 0) + (e.asw || 0)) * Math.sqrt(n);
}
// geminireview3 §102-3: only a night-capable carrier (nightCapable below) attacks with her night planes at night; on any other carrier they
// are day planes. What one adds to the night attack of a carrier that can use it (combat.js calcCarrierNightAirPower: 3 x planes + the
// plane's stats -- TBM-3W+3S without its bombing -- + the slot term above); 0 = no night plane / no planes in the slot.
const TBM_3W3S_ID = 389;
function nightPlaneGain(ship, slotIdx, e) {
  const n = ((ship && ship.slotPlanes) || [])[slotIdx] || 0;
  if (!e || n <= 0 || !['NF', 'NTB', 'NDB'].includes(nightPlaneKind(e))) return 0;
  return 3 * n + (e.fp || 0) + (e.torp || 0) + (e.id === TBM_3W3S_ID ? 0 : (e.bomb || 0)) + nightPlaneSlotValue(ship, slotIdx, e);
}
// the permutation's value / air-power guard for a group key (planeGroups): night classes day + night value, guarded; fighters
// unguarded (their value IS the air power); every other kind guarded
const isNightCls = (key) => /:n/.test(String(key));
// (geminireview3 §102-3: entry.night === false = the ship cannot attack at night with it, the day value only; without the flag the old sum)
const planeValueOf = (ship, slotIdx, e, entry) => planeSlotValue(ship, slotIdx, e) + (entry && entry.night === false ? 0 : nightPlaneSlotValue(ship, slotIdx, e));

// One alternative for the simulator. Keep the fighter count, recon, FBA types
// and night kit of each carrier. First move held planes across roles on that
// hull, then match ordinary bombers against the fleet's held AND spare copies.
function carrierStrikePlan(slots, pool, used, { subs = false, install = false, torpOnly = false } = {}) {
  const rows = [];
  const choices = [];
  const bomber = (e) => e && (e.type2 === ETYPE.TORP_BOMBER || e.type2 === ETYPE.DIVE_BOMBER);
  const ordinary = (e) => bomber(e) && (!torpOnly || e.type2 === ETYPE.TORP_BOMBER) && !nightPlaneKind(e) && !NOAP_IDS.has(e.id);
  const value = (ship, k, e) => {
    if (!bomber(e)) return 0;
    const strike = planeSlotValue(ship, k, e) * (e.type2 === ETYPE.TORP_BOMBER ? 1.15 : 1);
    return strike * (1 + 0.05 * (e.alv || 0) / 7) + (e.acc || 0) + (e.alv || 0) * 0.5;
  };
  const role = (e) => (subs || install) ? stage3SlotClass(e) : e.type2;
  for (const { ship, equipIds } of slots) {
    if (![STYPE.CV, STYPE.CVB, STYPE.CVL].includes(ship.stype)) continue;
    const night = nightCapable(ship, equipIds.map((p) => pool[p]));
    const local = [];
    equipIds.forEach((cur, k) => {
      const e = pool[cur];
      if (!e || !(ship.slotPlanes?.[k] > 0) || NOAP_IDS.has(e.id) || (torpOnly && !ordinary(e))) return;
      if (!bomber(e) && e.type2 !== ETYPE.CARRIER_RECON && e.type2 !== ETYPE.CARRIER_RECON_2) return;
      local.push({ k, cur, allowed: (p) => canEquipInSlot(ship, pool[p], k),
        score: (p) => value(ship, k, pool[p]) + (night ? nightPlaneGain(ship, k, pool[p]) : 0) });
    });
    const order = optimalAssignment(local, local.map((r) => r.cur));
    local.forEach(({ k }, i) => {
      const cur = order.assign[i];
      equipIds[k] = cur;
      if (!ordinary(pool[cur])) return;
      const cls = role(pool[cur]);
      rows.push({ equipIds, k, cur, allowed: (p) => role(pool[p]) === cls && canEquipInSlot(ship, pool[p], k),
        score: (p) => value(ship, k, pool[p]) });
      choices.push(cur);
    });
  }
  if (!rows.length) return;
  pool.forEach((e, p) => { if (!used.has(p) && ordinary(e)) choices.push(p); });
  const pick = optimalAssignment(rows, choices);
  rows.forEach(({ equipIds, k }, i) => { equipIds[k] = pick.assign[i]; });
}
function permutationOpts(key) {
  return isNightCls(key) ? { valueFn: planeValueOf, apGuard: true } : { apGuard: !PLANE_FTR_CLS.test(key) };
}
function planeGroups(planeEntries, opts = {}) {
  const groups = new Map();
  for (const x of planeEntries) {
    if (!x.cls || SEAPLANE_TYPES.has(x.e.type2)) continue;
    const key = `${x.cls}${opts.subs && (x.e.asw || 0) > 0 ? `|${x.shipKey}` : ''}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(x);
  }
  return groups;
}
// Stage 3 candidates (pool ids): re-permute the held planes of every class (opts.classes: only these stage3MergeClass keys).
// LBAS-reserved items stay. opts.nightCv === false = the night term on every carrier, as before geminireview3 §102-3. Returns the number of
// changed slots.
function permuteCandidatePlanes(cand, pool, opts = {}) {
  const reserved = lbasReservedIds(cand);
  const nightOf = opts.nightCv === false ? null : cand.slots.map((sl) => nightCapable(sl.ship, sl.equipIds.map((p) => (p != null ? pool[p] : null))));
  const ents = [];
  cand.slots.forEach((sl, si) => sl.equipIds.forEach((pid, k) => {
    if (pid == null || reserved.has(pid)) return;
    const e = pool[pid];
    if (!e || !PLANE_STAT.has(e.type2) || !(((sl.ship.slotPlanes || [])[k] || 0) > 0)) return;
    const cls = stage3SlotClass(e);
    if (!cls || (opts.classes && !opts.classes.has(stage3MergeClass(e)))) return;
    ents.push({ si, k, e, cls, shipKey: si, ship: sl.ship, slotIdx: k, item: pid });
  }));
  let changed = 0;
  for (const [key, g] of [...planeGroups(ents, opts).entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    const cls = g[0].cls;
    const perm = planePermutation(g.map((x) => ({ ship: x.ship, slotIdx: x.slotIdx, item: x.item, ...(nightOf ? { night: nightOf[x.si] } : {}),
      allowed: (pid) => canEquipInSlot(x.ship, pool[pid], x.slotIdx) && stage3SlotClass(pool[pid]) === cls })), (pid) => pool[pid], permutationOpts(key)); // (Wave 51: + per-slot table)
    if (!perm) continue;
    g.forEach((x, i) => { if (perm[i] !== x.item) { changed++; cand.slots[x.si].equipIds[x.k] = perm[i]; } });
  }
  return changed;
}
// componentOk factory: slotRef(i) -> { ship, slotIdx }, itemOf(x) -> equipment object
function planeAggregateGuard(slots, slotRef, itemOf) {
  return (idx, assign) => {
    let d = 0;
    for (const i of idx) {
      const { ship, slotIdx } = slotRef(i);
      d += planeSlotValue(ship, slotIdx, itemOf(assign[i])) - planeSlotValue(ship, slotIdx, itemOf(slots[i].cur));
    }
    return d >= -1e-9;
  };
}

// Hungarian method (min cost, rows <= cols), cost(i, j) for i < n, j < m; returns col index per row.
function hungarianMin(n, m, cost) {
  const INF = Infinity;
  const u = new Float64Array(n + 1);
  const v = new Float64Array(m + 1);
  const p = new Int32Array(m + 1);
  const way = new Int32Array(m + 1);
  for (let i = 1; i <= n; i++) {
    p[0] = i;
    let j0 = 0;
    const minv = new Float64Array(m + 1).fill(INF);
    const used = new Uint8Array(m + 1);
    do {
      used[j0] = 1;
      const i0 = p[j0];
      let delta = INF, j1 = 0;
      for (let j = 1; j <= m; j++) {
        if (used[j]) continue;
        const cur = cost(i0 - 1, j - 1) - u[i0] - v[j];
        if (cur < minv[j]) { minv[j] = cur; way[j] = j0; }
        if (minv[j] < delta) { delta = minv[j]; j1 = j; }
      }
      for (let j = 0; j <= m; j++) {
        if (used[j]) { u[p[j]] += delta; v[j] -= delta; } else minv[j] -= delta;
      }
      j0 = j1;
    } while (p[j0] !== 0);
    do { const j1 = way[j0]; p[j0] = p[j1]; j0 = j1; } while (j0);
  }
  const res = new Array(n).fill(-1);
  for (let j = 1; j <= m; j++) if (p[j] > 0) res[p[j] - 1] = j - 1;
  return res;
}

// slots: [{ cur, allowed(item) -> bool, score(item) -> number }] (cur must be allowed with a finite score);
// items: distinct candidate items (the slots' current items + free items of the kind).
// Returns { changed, assign (item per slot), gain } -- changed only on a strict improvement of the summed slot scores.
// opts.canonical(slotIdx, item): common per-kind score for the scale guard below (absent = all slots share one formula).
// opts.componentOk(slotIdxs, assign): extra veto per independent change component (review: aircraft slot-size guard).
function optimalAssignment(slots, items, opts = {}) {
  const n = slots.length;
  const none = { changed: false, assign: slots.map((s) => s.cur), gain: 0 };
  if (!n) return none;
  // weights + pruning: each slot keeps its n best feasible items (plus its current one)
  const w = slots.map(() => new Map());
  const keep = new Set();
  for (let si = 0; si < n; si++) {
    const sl = slots[si];
    const feas = [];
    for (let k = 0; k < items.length; k++) {
      const it = items[k];
      if (it === sl.cur) continue;
      if (!sl.allowed(it)) continue;
      const sc = sl.score(it);
      if (!Number.isFinite(sc)) continue;
      feas.push([k, sc]);
    }
    feas.sort((a, b) => b[1] - a[1] || a[0] - b[0]);
    for (const [k, sc] of feas.slice(0, n)) { w[si].set(k, sc); keep.add(k); }
    const ck = items.indexOf(sl.cur);
    w[si].set(ck, sl.score(sl.cur));
    keep.add(ck);
  }
  const cols = [...keep].sort((a, b) => a - b);
  if (cols.length < n) return none;
  const curTotal = slots.reduce((a, sl) => a + sl.score(sl.cur), 0);
  const asg = hungarianMin(n, cols.length, (i, j) => {
    const k = cols[j];
    const sc = w[i].get(k);
    if (sc === undefined) return FORBIDDEN;
    return -(sc + (items[k] === slots[i].cur ? KEEP_BONUS : 0));
  });
  let total = 0;
  const assign = [];
  for (let i = 0; i < n; i++) {
    const k = cols[asg[i]];
    const sc = w[i].get(k);
    if (asg[i] < 0 || sc === undefined) return none; // (cannot happen: the current assignment is feasible)
    total += sc;
    assign.push(items[k]);
  }
  if (!(total > curTotal + IMPROVE_EPS)) return none;
  if (assign.every((it, i) => it === slots[i].cur)) return none;
  if (!opts.canonical && !opts.componentOk) return { changed: true, assign, gain: total - curTotal };
  // Scale guard: slots of one kind may use differently scaled role formulas (e.g. CA recon los*8 vs CL recon los*10), so a
  // permutation of the same items can raise the summed role scores without any real gain. The change is split into its
  // independent components (item-flow chains / cycles); a component is kept only when it is a Pareto improvement of the
  // slots' own scores (no slot worse) or it also raises the common per-kind score opts.canonical(slotIdx, item) (a better
  // free item enters, a ship-specific fit bonus, an item only some ships can carry).
  const parent = slots.map((_, i) => i);
  const find = (i) => { while (parent[i] !== i) { parent[i] = parent[parent[i]]; i = parent[i]; } return i; };
  const holder = new Map(slots.map((sl, i) => [sl.cur, i]));
  for (let i = 0; i < n; i++) {
    if (assign[i] === slots[i].cur) continue;
    const j = holder.get(assign[i]);
    if (j !== undefined) parent[find(i)] = find(j);
  }
  const comps = new Map();
  for (let i = 0; i < n; i++) {
    if (assign[i] === slots[i].cur) continue;
    const r = find(i);
    if (!comps.has(r)) comps.set(r, []);
    comps.get(r).push(i);
  }
  const out = slots.map((sl) => sl.cur);
  let gain = 0, rejected = 0;
  for (const idx of comps.values()) {
    if (!changeAccepted(slots, idx, (i) => slots[i].cur, (i) => assign[i], opts)) { rejected++; continue; }
    if (opts.componentOk && !opts.componentOk(idx, assign)) { rejected++; continue; }
    let dRole = 0;
    for (const i of idx) {
      out[i] = assign[i];
      dRole += slots[i].score(assign[i]) - slots[i].score(slots[i].cur);
    }
    gain += dRole;
  }
  if (!(gain > IMPROVE_EPS)) return { ...none, rejected };
  return { changed: true, assign: out, gain, rejected };
}
// Acceptance of one change component (slot indices idx, item before / after per slot): a strict gain of the summed role scores
// and, when a slot gets worse, a strict gain of the common value opts.canonical -- Wave 42: only when no slot changes its item
// family (opts.family; values of different families are not comparable, so such a component must be a Pareto improvement of the
// slots' own role scores).
function changeAccepted(slots, idx, before, after, opts) {
  let dRole = 0, dCanon = 0, worse = false, famChange = false;
  for (const i of idx) {
    const b = before(i), a = after(i);
    const d = slots[i].score(a) - slots[i].score(b);
    dRole += d;
    if (d < -IMPROVE_EPS) worse = true;
    if (opts.canonical) dCanon += opts.canonical(i, a) - opts.canonical(i, b);
    if (opts.family && opts.family(a) !== opts.family(b)) famChange = true;
  }
  if (!(dRole > IMPROVE_EPS)) return false;
  if (opts.canonical && worse && (famChange || !(dCanon > IMPROVE_EPS))) return false;
  if (opts.planeValue) {
    let dp = 0;
    for (const i of idx) dp += opts.planeValue(i, after(i)) - opts.planeValue(i, before(i));
    if (dp < -1e-9) return false;
  }
  return true;
}

// ---- Wave 42: role-compatible components (cross-kind reassignment) ------------------------------------------------------
// The Wave 34 pass grouped slots by the type2 of the held item, so items of different kinds never traded even when a slot's
// role accepts both (geminireview §30.1: BBV / CAV seaplane slot = recon OR bomber; 伊勢改 took the only OS2U, 神通改二 -- recon
// only -- was left with a 零式水偵). Now the slots and items form a bipartite graph (edge = the slot's role accepts the item and
// the ship can equip it); every connected component is solved exactly (Hungarian, optimalAssignment) and, where the scale guard
// rejected part of the optimum, polished by single swaps / replacements under the same acceptance rule (polishAssignment), so
// the result is never improvable by one swap between two slots or one free item.
// slots: [{ cur, allowed(item) }]; free: candidate free items. Returns [{ slots: [slot index], items: [item] }] (items = the
// component's held + free items), sorted by the first slot index; items reachable from no slot are dropped.
// Speed (lossless): free copies of one item identity (id + improvement + proficiency + type2: same stats, same pred / canEquip
// result) are tested once per slot, and at most n copies (n = slots) are kept -- an assignment never uses more, and the kept ones
// are the first in pool order, which are also the ones optimalAssignment's tie-break (lowest index) would pick.
const itemSig = (e) => (e && typeof e === 'object' ? `${e.id}|${e.lv || 0}|${e.alv || 0}|${e.type2}` : String(e));
function roleComponents(slots, free) {
  const n = slots.length;
  const items = [];
  const idxOf = new Map();
  const add = (it) => { let k = idxOf.get(it); if (k === undefined) { k = items.length; idxOf.set(it, k); items.push(it); } return k; };
  for (const sl of slots) add(sl.cur);
  const copies = new Map();
  for (const it of free) {
    if (idxOf.has(it)) continue;
    const sg = itemSig(it);
    const c = copies.get(sg) || 0;
    if (c >= n) continue;
    copies.set(sg, c + 1);
    add(it);
  }
  // signature groups (test allowed() once per slot and group)
  const sigGroups = new Map();
  items.forEach((it, k) => { const sg = itemSig(it); if (!sigGroups.has(sg)) sigGroups.set(sg, []); sigGroups.get(sg).push(k); });
  const groups = [...sigGroups.values()];
  const parent = new Int32Array(n + items.length);
  for (let i = 0; i < parent.length; i++) parent[i] = i;
  const find = (i) => { while (parent[i] !== i) { parent[i] = parent[parent[i]]; i = parent[i]; } return i; };
  const union = (a, b) => { const ra = find(a), rb = find(b); if (ra !== rb) parent[Math.max(ra, rb)] = Math.min(ra, rb); };
  const linked = new Uint8Array(items.length);
  for (let si = 0; si < n; si++) {
    const sl = slots[si];
    const ck = idxOf.get(sl.cur);
    union(si, n + ck);
    linked[ck] = 1;
    for (const grp of groups) {
      if (!sl.allowed(items[grp[0]])) continue;
      for (const k of grp) { union(si, n + k); linked[k] = 1; }
    }
  }
  const comps = new Map();
  for (let si = 0; si < n; si++) {
    const r = find(si);
    if (!comps.has(r)) comps.set(r, { slots: [], items: [] });
    comps.get(r).slots.push(si);
  }
  for (let k = 0; k < items.length; k++) {
    if (!linked[k]) continue;
    const c = comps.get(find(n + k));
    if (c) c.items.push(items[k]);
  }
  return [...comps.values()].sort((a, b) => a.slots[0] - b.slots[0]);
}
// Single-swap / single-replacement polish of an assignment (assign: item per slot), each move accepted by changeAccepted against
// the current state; first acceptable move in a fixed order, repeated (every move raises the role sum, so it terminates; capped).
const POLISH_MAX_MOVES = 200;
function polishAssignment(slots, items, assign, opts = {}) {
  const n = slots.length;
  const cur = assign.slice();
  let moves = 0;
  const held = new Set(cur);
  const tryMove = (idx, nw) => {
    const m = new Map(idx.map((i, t) => [i, nw[t]]));
    if (!changeAccepted(slots, idx, (i) => cur[i], (i) => m.get(i), opts)) return false;
    for (const [i, it] of m) cur[i] = it;
    return true;
  };
  outer: while (moves < POLISH_MAX_MOVES) {
    for (let a = 0; a < n; a++) {
      for (let b = a + 1; b < n; b++) {
        if (cur[a] === cur[b] || !slots[a].allowed(cur[b]) || !slots[b].allowed(cur[a])) continue;
        if (tryMove([a, b], [cur[b], cur[a]])) { moves++; continue outer; }
      }
    }
    for (let a = 0; a < n; a++) {
      for (const it of items) {
        if (held.has(it) || !slots[a].allowed(it)) continue;
        const old = cur[a];
        if (tryMove([a], [it])) { held.delete(old); held.add(it); moves++; continue outer; }
      }
    }
    break;
  }
  return cur;
}
// optimalAssignment + polish (only needed when the guard rejected part of the optimum: otherwise the result is the maximum of the
// summed role scores and no single swap can raise it). opts.planeValue(slotIdx, item): slot-weighted plane value whose sum must
// not drop (planeAggregateGuard). Returns { changed, assign, gain }.
function solveAssignment(slots, items, opts = {}) {
  const o = { ...opts };
  if (opts.planeValue && !opts.componentOk) {
    o.componentOk = (idx, asg) => {
      let d = 0;
      for (const i of idx) d += opts.planeValue(i, asg[i]) - opts.planeValue(i, slots[i].cur);
      return d >= -1e-9;
    };
  }
  delete o.planeValue;
  const r = optimalAssignment(slots, items, o);
  if (!r.rejected) return r;
  const start = r.changed ? r.assign : slots.map((s) => s.cur);
  const fin = polishAssignment(slots, items, start, opts);
  if (fin.every((it, i) => it === slots[i].cur)) return { changed: false, assign: fin, gain: 0 };
  const gain = fin.reduce((a, it, i) => a + slots[i].score(it) - slots[i].score(slots[i].cur), 0);
  if (!(gain > IMPROVE_EPS)) return { changed: false, assign: slots.map((s) => s.cur), gain: 0 };
  return { changed: true, assign: fin, gain };
}

// Common per-item value families (Wave 42): within one family the common value (opts.canonical) is comparable across kinds;
// seaplanes (recon / bomber / fighter) share seaplaneValue, which weighs the slot's planes.
const SEAPLANE_TYPES = new Set([ETYPE.SEAPLANE_RECON, ETYPE.SEAPLANE_BOMBER, ETYPE.SEAPLANE_FIGHTER]);
const FAMILY_OF_TYPE = new Map([
  ...[ETYPE.SMALL_GUN, ETYPE.MEDIUM_GUN, ETYPE.LARGE_GUN, ETYPE.SECONDARY_GUN].map((t) => [t, 'gun']),
  ...[ETYPE.TORPEDO, ETYPE.SS_TORP, ETYPE.MIDGET_SUB].map((t) => [t, 'torp']),
  ...[ETYPE.FIGHTER, ETYPE.JET_FIGHTER].map((t) => [t, 'ftr']),
  ...[ETYPE.DIVE_BOMBER, ETYPE.JET_FIGHTER_BOMBER, ETYPE.TORP_BOMBER].map((t) => [t, 'atk']),
  ...[ETYPE.CARRIER_RECON, ETYPE.CARRIER_RECON_2, ETYPE.FLYING_BOAT].map((t) => [t, 'crecon']),
  ...[...SEAPLANE_TYPES].map((t) => [t, 'sea']),
  ...[ETYPE.SMALL_RADAR, ETYPE.LARGE_RADAR, ETYPE.LARGE_RADAR_2].map((t) => [t, 'radar']),
  ...[ETYPE.SONAR, ETYPE.LARGE_SONAR, ETYPE.DEPTH_CHARGE, ETYPE.ASW_PATROL, ETYPE.AUTOGYRO].map((t) => [t, 'asw']),
  ...[ETYPE.AAFD, ETYPE.AA_GUN].map((t) => [t, 'aa']),
  ...[ETYPE.BULGE_M, ETYPE.BULGE_L].map((t) => [t, 'bulge']),
]);
const equipFamily = (e) => (e ? FAMILY_OF_TYPE.get(e.type2) || `t${e.type2}` : '');
// Route-relevant gear classes (fleetCounts: radarShips / drumShips / daihatsuShips, speed): a slot never changes its class in a
// reassignment, so every routing count is preserved (the Wave 34 same-kind pass kept them by construction).
function routeLockClass(e) {
  if (!e) return '';
  switch (e.type2) {
    case ETYPE.SMALL_RADAR: case ETYPE.LARGE_RADAR: case ETYPE.LARGE_RADAR_2: return 'radar';
    case ETYPE.DRUM: return 'drum';
    case ETYPE.LANDING_CRAFT: case ETYPE.AMP_TANK: return 'lc';
    case ETYPE.TURBINE: return 'speed';
    default: return '';
  }
}
// Seaplane value of item e in slot slotIdx of ship ('ex' / no planes = 0-plane slot), in the recon units of genericKindScore
// (LoS point = 10). What each kind does there in this engine (combat.js):
//  - LoS (formula 33, every slot incl. 0-plane ones): recon 1.2, bomber 1.1 (LOS_WEIGHT) -> bomber / fighter LoS scaled by w / 1.2;
//    accuracy counts for the ship's shelling; recon proficiency kept as in the recon formulas;
//  - planes > 0, both recon and bomber: artillery spotting (equal, not weighed);
//  - recon only: contact (rollContact: trigger += floor(sqrt(planes) x LoS) per recon slot, ~certain at 24; contact multiplies the
//    opening airstrike) -> ctx.contactW x min(24, floor(sqrt(planes) x LoS)); contactW comes from the fleet's airstrike carriers
//    minus what the fleet's other recon planes already trigger (ctx.contactCoverOf, read when scored: a 2nd big recon adds
//    little); contactW from the fleet's carriers (fleetSeaCtx: CV / CVB 1.0, CVL 0.5, at most 2.0; 0 without carriers -> recon = genericKindScore exactly; review: on the
//    live 3-4 roster with two CV the big-slot OS2U on the BBV beat 瑞雲 + OS2U on the CA by +1.5pp S, z 3.6 -- the trigger sum
//    saturates per fleet, so a big-slot recon is worth more than the per-slot sum suggests);
//  - bomber / fighter: fighter power (calcSlotAirPower: raw AA + the proficiency bonus, Wave 51) x 1 when the route
//    has enemy air power (ctx.air), x 0.25 otherwise; bomber: opening airstrike 0.5 x (bomb + visible bonus) x sqrt(planes);
//    submarines: an aviation hull with an ASW-capable bomber is FORCED to attack submarines in day shelling whenever one is
//    alive (combat.js: canAttackSub -> doASWAttack, no surface shot that turn). Modelled on the fleet's actual route
//    (optimizer.routeSubShares: weight shares of the visited battles whose comps are submarine-only = pure / sub + surface =
//    mixed): + SUB_PURE_W x ASW x pure (ASW damage where the hull would otherwise idle) - SHELL_LOSS[hull] x mixed (its day
//    shelling against the surface ships is lost there) - BOSS_SUB_LOSS[hull] x the boss battle's part of mixed (Wave 91). Without route shares (ctx.subMixed / subPure absent) the map flags are
//    used as a fallback (mixed comps anywhere: - SHELL_LOSS / 2, pure only: + 2 x ASW).
// Examples (1-6 with one CVL: pure-sub nodes only): 伊勢改 slot 3 (11 planes): OS2U >>7 85.7, 瑞雲 >>7 ~100+, 零式水偵 >>7 ~71;
// with two CV (contactW 2.0) the OS2U (contact 19-22) is worth ~120 and stays on the BBV; 7-4 (mixed sub fleets on the route):
// the bomber's forced ASW costs ~SHELL_LOSS x mixed and a recon wins.
const SPB_ASW_STYPES = new Set([STYPE.CAV, STYPE.BBV, STYPE.AV, STYPE.LHA, STYPE.AS, STYPE.AR]);
// lost day-shelling value of a hull forced into ASW at a mixed sub + surface battle (recon units): a BBV's 2 big-gun rounds incl.
// spotting > a CAV's > a tender / auxiliary; pure-sub battles: ASW damage per ASW point
const SHELL_LOSS = { [STYPE.BBV]: 60, [STYPE.CAV]: 40 };
// Wave 90: the route share of sub + surface battles from which a five-slot aviation battleship that flies no anti-sub bomber is not
// given a first one (ctx.noFirstAswSpb). With a second plane slot the comparison is bomber + recon against two recon planes,
// and the SHELL_LOSS charge is too small for it: simulated on plans of the live port (50000 paired trials, a five-slot
// 伊勢改二 in place of 伊勢改), 瑞雲 against a second recon plane in that slot is boss S +2.1pp at a share of 0.20 (4-1), +1.7pp at
// 0.11 (5-6-1), level at 0.10 (4-4), boss A -1.6pp at 0.41 and boss S -3.5pp at 0.60 (7-4: +0.6pp for an AA gun there). On
// the real 伊勢改 of the 7-4 plan a first 瑞雲 is -3.7pp, a second recon -0.7pp. Between 0.20 and 0.41 there is no sample; a line
// through the six gives a break-even near 0.32. The guard ranks the bomber last (-1e6) rather than forbidding it: a hull
// with no other seaplane free still takes it (and keeps her artillery spotting).
const FORCED_ASW_MIXED = 0.3;
const SUB_PURE_W = 8;
// Wave 91: an extra charge for the boss battle's part of that share (ctx.subMixedBoss: the weight of the boss comps that hold
// submarines and surface ships, as a share of the route's battles). Boss S is decided at the boss: simulated on the live
// port's plans (the real 伊勢改 / 日向改 / 最上改, 瑞雲 against the recon plane this value prefers, 50000 paired trials), the bomber
// loses or is level in all seven cases with a mixed boss fleet (7-4, 7-2-1, 4-4, 5-5) and gains in four of the five where only
// fleets on the way are mixed (4-1, 4-2, 5-6-1; the fifth is a contact plane under two carriers) -- the table is in DEV_README,
// Wave 91. The linear SHELL_LOSS x mixed stays; BOSS_SUB_LOSS x the boss part comes on top: 130 turns 7-2-1 and 4-4 to the
// recon plane, 90 the cruiser at 7-4's share 0.60 while her 0.41 case (level) keeps the bomber. Per item, as before: a second
// bomber on the same hull is charged again. ctx.legacySubLoss (constraints.subLossV2: false, pre84) = without the boss term.
// (Wave 92: the cruiser swapped into two 7-2-1 plans and the 4-4 plan loses with the bomber too -- boss S -0.81 / -0.42 /
// -0.77pp -- and the value with the charge takes the recon plane in all three.)
// (Wave 93: the second figure and the cruiser's 0.41 case above were first simulated with the battleship guns of the hull she
// replaced; with a legal loadout the 0.41 case is boss S -0.18pp, not level -- turning it would take a factor above 125. And
// the sign depends on the rest of the fleet, which this value does not see: on 7-2-1 the cruiser's bomber costs boss S 0.8~3.0pp
// beside three destroyers with anti-sub gear and gains 0.4pp beside two and a carrier; boss A moves the other way.)
const BOSS_SUB_LOSS = { [STYPE.BBV]: 130, [STYPE.CAV]: 90 };
// Wave 92: that charge is calibrated on boss S -- what the bomber costs there it pays back in boss A and reach (7-2-1: the
// recon plane +0.9~1.1pp boss S, -1.4~1.5pp boss A, -1.6~1.8pp reach; 5-5, where S is out of reach: the bomber +0.3~0.5pp
// reach). So it applies to the objectives ranked by boss S only (ctx.objective: none = boss S); every other objective
// (bossA, bossFlagKill, the node / kill counts and reach targets, TP) keeps the value without it.
const BOSS_SUB_LOSS_OBJECTIVES = new Set(['bossS', 'costPerS']);
const bossSubLossFor = (objective) => objective == null || BOSS_SUB_LOSS_OBJECTIVES.has(objective);
// visible bonus of one item alone on a hull (hull identity + item id / improvement), memoised
const vbOneCache = new Map();
function visibleBonusOne(ship, e) {
  const k = `${ship.masterId || 0}|${ship.ctype || 0}|${ship.rootId || 0}|${ship.stype}|${ship.name || ''}|${e.id}|${e.lv || 0}`;
  let v = vbOneCache.get(k);
  if (v === undefined) {
    v = calcVisibleEquipBonus(ship, [e]) || {};
    if (vbOneCache.size > 50000) vbOneCache.clear();
    vbOneCache.set(k, v);
  }
  return v;
}
function seaplaneValue(ship, slotIdx, e, ctx = {}) {
  if (!e) return 0;
  const g = (k) => e[k] || 0;
  const fit = calcEquipFitScoreBonus(ship, e);
  const p = (typeof slotIdx === 'number' && ship && ship.slotPlanes && ship.slotPlanes[slotIdx]) || 0;
  if (e.type2 === ETYPE.SEAPLANE_RECON) {
    const base = g('los') * 10 + g('acc') * 3 + g('alv') * 2 + fit;
    if (!(p > 0 && ctx.contactW > 0)) return base;
    // contact trigger sum saturates per fleet (~24): only the part not already covered by the other ships' recon planes counts
    const cover = typeof ctx.contactCoverOf === 'function' ? ctx.contactCoverOf(ship, slotIdx) : 0;
    return base + ctx.contactW * Math.max(0, Math.min(24 - cover, Math.floor(Math.sqrt(p) * g('los'))));
  }
  const w = (LOS_WEIGHT[e.type2] || { cl: 0.6 }).cl;
  let v = g('los') * 10 * w / 1.2 + g('acc') * 3 + fit;
  if (p <= 0) return v;
  const vb = visibleBonusOne(ship, e);
  v += g('alv') * 2 + (ctx.air ? 1 : 0.25) * calcSlotAirPower(e, p, false); // (Wave 51: raw AA -- no visible bonus in air power)
  if (e.type2 === ETYPE.SEAPLANE_BOMBER) {
    v += 0.5 * (g('bomb') + (vb.bomb || 0)) * Math.sqrt(p);
    if (ship && SPB_ASW_STYPES.has(ship.stype) && g('asw') > 0) {
      if (typeof ctx.noFirstAswSpb === 'function' && ctx.noFirstAswSpb(ship)) return -1e6; // (Wave 90: FORCED_ASW_MIXED)
      const loss = SHELL_LOSS[ship.stype] || 15;
      if (ctx.subMixed != null || ctx.subPure != null) {
        const boss = ctx.legacySubLoss || !bossSubLossFor(ctx.objective) ? 0 : (BOSS_SUB_LOSS[ship.stype] || 0) * (ctx.subMixedBoss || 0); // (Wave 91 / 92)
        v += SUB_PURE_W * g('asw') * (ctx.subPure || 0) - loss * (ctx.subMixed || 0) - boss;
      }
      else if (ctx.subsMixed) v -= loss / 2;
      else if (ctx.subs) v += 2 * g('asw');
    }
  }
  return v;
}
// Wave 42 (review): the seaplane slot of a BBV / CAV = the larger of slots 3 / 4 (index 2 / 3; ties and other hulls: index 2)
function seaplaneSlotIdx(ship) {
  if (!ship || (ship.stype !== STYPE.BBV && ship.stype !== STYPE.CAV) || (ship.slotCount || 0) < 4) return 2;
  const p = ship.slotPlanes || [];
  return (p[3] || 0) > (p[2] || 0) ? 3 : 2;
}
// Wave 42 (review 1): the "last" slot that generic steps overwrite (night aux, routing gear injection, speed gear, damecon) used
// to hold a BBV / CAV's AP shell / radar role; with the seaplane in the larger slot 4 that role is in slot 3. sideSlotIdx gives
// the slot such a step should use (len = the ship's slot count), trailingSlotOrder the overwrite order from the back.
function sideSlotIdx(ship, len) {
  const n = len != null ? len : (ship && ship.slotCount) || 0;
  return seaplaneSlotIdx(ship) === n - 1 && n >= 4 ? n - 2 : n - 1;
}
function trailingSlotOrder(ship, len) {
  const n = len != null ? len : (ship && ship.slotCount) || 0;
  const out = [];
  for (let k = n - 1; k >= 0; k--) out.push(k);
  if (seaplaneSlotIdx(ship) === n - 1 && n >= 4) { out[0] = n - 2; out[1] = n - 1; }
  return out;
}
// Common value of item e in a slot (canonical of the scale guard; Stage 3 reassignment score): seaplaneValue for seaplanes,
// genericKindScore (slot-blind, its formulas are shared within each family) otherwise.
function commonValue(ship, slotIdx, e, ctx = {}) {
  return SEAPLANE_TYPES.has(e.type2) ? seaplaneValue(ship, slotIdx, e, ctx) : genericKindScore(ship, e);
}
// Map traits for the seaplane value: enemy air power anywhere on the map (a comp ship with an air-combat plane in a > 0 slot),
// submarines anywhere (subs) and in a mixed sub + surface fleet (subsMixed). Cached per map definition.
const seaCtxCache = new WeakMap();
const AIR_COMBAT_T2 = new Set([ETYPE.FIGHTER, ETYPE.DIVE_BOMBER, ETYPE.TORP_BOMBER, ETYPE.SEAPLANE_BOMBER, ETYPE.SEAPLANE_FIGHTER,
  ETYPE.JET_FIGHTER, ETYPE.JET_FIGHTER_BOMBER]);
// an enemy ship def with an air-combat plane in a slot with planes (mapSeaCtx / optimizer.routeSubShares air share)
const enemyHasAircraft = (en) => !!en && (en.equips || []).some((e, i) => e && AIR_COMBAT_T2.has(e.type2) && ((en.slotPlanes || [])[i] || 0) > 0);
function mapSeaCtx(mapDef, enemies) {
  if (!mapDef || typeof mapDef !== 'object') return { air: false, subs: false, subsMixed: false };
  let c = seaCtxCache.get(mapDef);
  if (c) return c;
  let air = false, subs = false, subsMixed = false;
  for (const node of Object.values(mapDef.nodes || {})) {
    for (const comp of node.comps || []) {
      let nSub = 0, nSurf = 0;
      for (const id of comp.ships || []) {
        const en = enemies && enemies[id];
        if (!en) continue;
        if (en.stype === STYPE.SS || en.stype === STYPE.SSV) nSub++; else nSurf++;
        if (enemyHasAircraft(en)) air = true;
      }
      if (nSub) subs = true;
      if (nSub && nSurf) subsMixed = true;
    }
  }
  c = { air, subs, subsMixed };
  seaCtxCache.set(mapDef, c);
  return c;
}
// Contact trigger contribution of a ship's recon planes (combat.js rollContact: floor(sqrt(planes) x LoS) per carrier recon /
// seaplane recon / flying boat slot with planes > 0)
const CONTACT_T2 = new Set([ETYPE.CARRIER_RECON, ETYPE.CARRIER_RECON_2, ETYPE.SEAPLANE_RECON, ETYPE.FLYING_BOAT]);
function contactTrigOf(ship, equips) {
  let t = 0;
  (equips || []).forEach((e, i) => {
    const p = ((ship && ship.slotPlanes) || [])[i] || 0;
    if (e && p > 0 && CONTACT_T2.has(e.type2)) t += Math.floor(Math.sqrt(p) * (e.los || 0));
  });
  return t;
}
// contactCoverOf(ship, slotIdx) for a fleet given as [{ ship, equips }] (read when called): the trigger sum of every other ship
// plus the ship's own other slots (review 4: an AV / a CAV with two recon slots must not count its own second recon as free)
function contactCoverFn(fleetOf) {
  return (ship, slotIdx) => {
    let t = 0;
    for (const x of fleetOf()) {
      const same = x.ship === ship || (x.ship.rosterId != null && x.ship.rosterId === ship.rosterId);
      if (!same) { t += contactTrigOf(x.ship, x.equips); continue; }
      t += contactTrigOf(x.ship, (x.equips || []).map((e, i) => (i === slotIdx ? null : e)));
    }
    return t;
  };
}
// Fleet part of the seaplane context: the contact weight of recon planes = the fleet's airstrike carriers (CV / CVB 1.0, CVL 0.5,
// at most 2.0). ships: ship defs (stype); shares: optimizer.routeSubShares of the fleet ({ mixed, pure }) or null (map flags).
function fleetSeaCtx(base, ships, shares = null) {
  let cw = 0;
  for (const s of ships || []) {
    if (!s) continue;
    if (s.stype === STYPE.CV || s.stype === STYPE.CVB) cw += 1.0;
    else if (s.stype === STYPE.CVL) cw += 0.5;
  }
  const out = { ...(base || {}), contactW: Math.min(2.0, cw) };
  if (shares) { out.subMixed = shares.mixed || 0; out.subPure = shares.pure || 0; out.subMixedBoss = shares.mixedBoss || 0; } // (Wave 91: + the boss battle's part)
  return out;
}

// ---- Stage 3 (pool-id candidates): generic per-kind score and slot class ------------------------------------------------
// Kinds never reassigned in Stage 3: speed gear, damecon, rations, drums, landing craft / tanks (routing whitelists by id),
// one-per-fleet night aux (star shell, searchlights, lookouts), facilities.
const S3_SKIP_TYPES = new Set([
  ETYPE.TURBINE, ETYPE.DAMCON, ETYPE.RATION, ETYPE.DRUM, ETYPE.LANDING_CRAFT, ETYPE.AMP_TANK, ETYPE.STAR_SHELL,
  ETYPE.SEARCHLIGHT, ETYPE.LARGE_SEARCHLIGHT, ETYPE.LOOKOUT, ETYPE.COMMAND_FACILITY, ETYPE.REPAIR_FACILITY,
]);
const NOAP_IDS = new Set([258, 259]);
// Intrinsic night carriers (Saratoga Mk.II / 赤城改二戊 / 加賀改二戊 / 龍鳳改二戊 / Independence改 / しまね丸改, same list as combat.js): no NOAP needed.
// nightCapable (geminireview3 §102-3): the carrier attacks at night when a night plane flies from her -- intrinsic, or NOAP among items
const INTRINSIC_NIGHT_CARRIER_IDS = new Set([545, 599, 610, 883, 1036, 1008]);
const nightCapable = (ship, items) => !!ship && (INTRINSIC_NIGHT_CARRIER_IDS.has(ship.masterId || 0) || (items || []).some((e) => !!e && NOAP_IDS.has(e.id)));
// Night recon (icon 50 / 102 / 469, same detection as optimizer isNightReconEq) is one-per-fleet night aux: never moved.
const isNightRecon = (e) => !!e && (e.icon === 50 || e.id === 102 || e.id === 469 || /夜侦|夜偵/.test(e.name || ''));
const isSaiun = (e) => !!e && (e.id === 54 || /彩云|彩雲/.test(e.name || ''));
// AACI thresholds (rules/aaci.js PRED: HA icon 16 with aa >= 8 / >= 9 / <= 7, air radar aa >= 2 / >= 4, AA gun aa 3..9)
const haTier = (e) => (e.icon === 16 ? `ha${(e.aa || 0) >= 9 ? 9 : (e.aa || 0) >= 8 ? 8 : 7}` : '');
const radarTier = (e) => `${(e.los || 0) >= 5 ? 'r5' : ''}${(e.aa || 0) >= 4 ? 'a4' : (e.aa || 0) >= 2 ? 'a2' : ''}`;
// Items whose identity matters (kits, synergies, routing, AACI / cut-in conditions) only trade places with items of the same
// class; null = never moved by the Stage 3 reassignment.
function stage3SlotClass(e) {
  if (!e) return null;
  if (S3_SKIP_TYPES.has(e.type2) || NOAP_IDS.has(e.id) || AMP_TANK_IDS.has(e.id) || isNightRecon(e)) return null;
  const nk = nightPlaneKind(e);
  if (nk) return `${e.type2}:n${nk}`; // NF / NTB / NDB / PHOTO / OTHER (Swordfish-type night attack planes)
  switch (e.type2) {
    case ETYPE.SMALL_GUN:
      if (e.id === GUN_D2_ID || e.id === GUN_D3_ID) return `${e.type2}:D`;
      return `${e.type2}:${haTier(e)}${(e.aa || 0) >= 6 ? 'aa6' : ''}`;
    case ETYPE.MEDIUM_GUN: return `${e.type2}:${haTier(e)}${CL_OVERWEIGHT_203_IDS.has(e.id) ? 'ow' : ''}`;
    case ETYPE.SECONDARY_GUN: return `${e.type2}:${haTier(e)}`;
    case ETYPE.AA_GUN: return `${e.type2}:aa${[9, 6, 5, 4, 3].find((t) => (e.aa || 0) >= t) || 0}`;
    case ETYPE.DEPTH_CHARGE:
      return `${e.type2}:${ASW_SYNERGY_DCP_IDS.has(e.id) ? 'dcp' : ASW_SYNERGY_DC_IDS.has(e.id) ? 'dc' : PURE_DC_IDS.has(e.id) ? 'pdc' : ''}`;
    case ETYPE.SMALL_RADAR: case ETYPE.LARGE_RADAR: case ETYPE.LARGE_RADAR_2: return `${e.type2}:${radarTier(e)}`;
    case ETYPE.CARRIER_RECON: case ETYPE.CARRIER_RECON_2:
      return `${e.type2}:${isSaiun(e) ? 'saiun' : ''}${(e.aa || 0) >= 3 ? 'ftr' : ''}`;
    case ETYPE.DIVE_BOMBER: return `${e.type2}:${ANTI_INSTALL_DB_IDS.has(e.id) ? 'ai' : ''}${(e.asw || 0) >= 7 ? 'asw' : ''}`;
    case ETYPE.TORP_BOMBER: return `${e.type2}:${(e.asw || 0) >= 7 ? 'asw' : ''}`;
    case ETYPE.TYPE3_SHELL: case ETYPE.ANTI_GROUND_ROCKET: return `${e.type2}:id${e.id}`;
    // Wave 46 review 3: late-model sub torpedoes (night CI with a sub radar / a second late torpedo) never trade with plain sub
    // torpedoes by torpedo value alone
    case ETYPE.SS_TORP: return `${e.type2}:${LATE_SUB_TORP_IDS.has(e.id) ? 'late' : ''}`;
    default: return `${e.type2}:`;
  }
}
function genericKindScore(ship, e) {
  const g = (k) => e[k] || 0;
  let base;
  switch (e.type2) {
    case ETYPE.SMALL_GUN: case ETYPE.MEDIUM_GUN: case ETYPE.LARGE_GUN: case ETYPE.SECONDARY_GUN:
      base = g('fp') * 10 + g('acc') * 4 + g('aa') * 2 + g('lv') * 3; break;
    case ETYPE.TORPEDO: case ETYPE.SS_TORP: case ETYPE.MIDGET_SUB:
      base = g('torp') * 10 + g('acc') * 2 + g('lv') * 3; break;
    case ETYPE.FIGHTER: case ETYPE.SEAPLANE_FIGHTER: case ETYPE.JET_FIGHTER:
      base = g('aa') * 10 + g('alv') * 6 + g('lv') * 2; break;
    case ETYPE.DIVE_BOMBER: case ETYPE.JET_FIGHTER_BOMBER:
      base = g('bomb') * 10 + g('alv') * 8 + g('aa') * 4 + g('lv') * 2; break;
    case ETYPE.TORP_BOMBER:
      base = g('torp') * 10 + g('alv') * 8 + g('aa') * 4 + g('asw') + g('lv') * 2; break;
    case ETYPE.CARRIER_RECON: case ETYPE.SEAPLANE_RECON: case ETYPE.FLYING_BOAT:
      base = g('los') * 10 + g('acc') * 3 + g('alv') * 2; break;
    case ETYPE.SEAPLANE_BOMBER:
      base = g('bomb') * 4 + g('aa') * 4 + g('alv') * 5 + g('los') * 2; break;
    case ETYPE.SMALL_RADAR: case ETYPE.LARGE_RADAR: case ETYPE.LARGE_RADAR_2:
      base = g('los') * 10 + g('acc') * 5 + g('aa') * 3 + g('lv') * 2; break;
    case ETYPE.SONAR: case ETYPE.LARGE_SONAR: case ETYPE.DEPTH_CHARGE: case ETYPE.ASW_PATROL: case ETYPE.AUTOGYRO:
      base = g('asw') * 10 + g('lv') * 3; break;
    case ETYPE.AAFD: case ETYPE.AA_GUN:
      base = g('aa') * 10 + g('lv') * 2; break;
    case ETYPE.AP_SHELL:
      base = g('fp') * 10 + g('acc') * 5 + g('lv') * 2; break;
    case ETYPE.BULGE_M: case ETYPE.BULGE_L:
      base = g('armor') * 10 + g('lv') * 2; break;
    default:
      base = g('fp') * 10 + g('torp') * 10 + g('bomb') * 8 + g('aa') * 5 + g('asw') * 6 + g('los') * 5 + g('acc') * 5 + g('armor') * 5 + g('lv') * 3;
  }
  return base + calcEquipFitScoreBonus(ship, e);
}

// Re-solve every kind of a pool-id candidate (in place). opts.kinds: Set of slot classes to consider (all when absent);
// usedIds: pool ids taken by the candidate (incl. exEquip / LBAS) -- free items = the rest. Returns the number of slots changed.
// Review (Wave 34, P1): pool ids held by the candidate's land-based squadrons (cand.lbas shipIds / squadron planes) or in
// opts.reserved are never grouped, moved or brought in -- a slot that (still) holds one is fixed (fitLbas strips them).
function lbasReservedIds(cand) {
  const out = new Set();
  if (cand && cand.lbas) {
    for (const pid of cand.lbas.shipIds || []) out.add(pid);
    for (const sq of cand.lbas.squadrons || []) for (const pid of sq.planeIds || []) if (pid != null) out.add(pid);
  }
  return out;
}
// Wave 42: role-compatible Stage 3 classes -- kinds that do the same job in a slot trade places across type2 (the slot's ship must
// still be able to equip the item): every non-night seaplane (recon / bomber / fighter: 'sea', scored by seaplaneValue with the
// slot's planes), small + large radars of the same AACI / LoS tier, sonar + large sonar. Every other class is stage3SlotClass.
function stage3MergeClass(e) {
  const cls = stage3SlotClass(e);
  if (!cls) return null;
  if (SEAPLANE_TYPES.has(e.type2) && cls === `${e.type2}:`) return 'sea';
  if (e.type2 === ETYPE.SMALL_RADAR || e.type2 === ETYPE.LARGE_RADAR || e.type2 === ETYPE.LARGE_RADAR_2) return `radar:${radarTier(e)}`;
  if (e.type2 === ETYPE.SONAR || e.type2 === ETYPE.LARGE_SONAR) return 'sonar:';
  return cls;
}
// Wave 125: item index of a search's own pool (globalOptimizer: built once, never changed while it runs) -- the pool ids per merge class
// and, per hull, those she can equip (main slots / ex slot). Any other pool (tests, library callers), and one that has grown since, is
// scanned as before; which items are taken is never kept here.
const searchPools = new WeakMap();
const searchIndexOf = (pool) => { const x = searchPools.get(pool); return x && x.n === pool.length ? x : null; };
function indexSearchPool(pool) {
  const byClass = new Map();
  pool.forEach((item, pid) => {
    const cls = stage3MergeClass(item);
    if (!cls) return;
    if (!byClass.has(cls)) byClass.set(cls, []);
    byClass.get(cls).push(pid);
  });
  searchPools.set(pool, { n: pool.length, byClass, main: new Map(), expansion: new Map() });
}
// Ascending pool ids the hull can equip (expansion: in the ex slot), or null for a pool without an index. Per-slot restrictions
// (slotAllows) are the caller's.
function legalPoolIds(pool, ship, expansion = false) {
  const index = searchIndexOf(pool);
  if (!index || !ship) return null;
  const cache = expansion ? index.expansion : index.main;
  const hit = cache.get(ship.masterId);
  if (hit && hit.stype === ship.stype && hit.ctype === ship.ctype) return hit.ids;
  const ids = [];
  for (let i = 0; i < pool.length; i++) {
    if (expansion ? canEquipExSlotMaster(ship, pool[i]) : canEquipInSlot(ship, pool[i])) ids.push(i);
  }
  cache.set(ship.masterId, { stype: ship.stype, ctype: ship.ctype, ids });
  return ids;
}

// opts.kinds: Set of classes (stage3MergeClass, or the plain stage3SlotClass of an item -- mapped to its merge class);
// opts.ctx: seaplane value context ({ air, subs }, mapSeaCtx).
function reassignCandidateByKind(cand, pool, usedIds, opts = {}) {
  const reserved = lbasReservedIds(cand);
  if (opts.reserved) for (const pid of opts.reserved) reserved.add(pid);
  const ctx = opts.ctx && opts.ctx.contactW != null ? opts.ctx : fleetSeaCtx(opts.ctx || {}, cand.slots.map((sl) => sl.ship));
  const kinds = opts.kinds ? new Set([...opts.kinds].map((k) => {
    const t2 = Number(String(k).split(':')[0]);
    if (SEAPLANE_TYPES.has(t2) && k === `${t2}:`) return 'sea';
    if (t2 === ETYPE.SMALL_RADAR || t2 === ETYPE.LARGE_RADAR || t2 === ETYPE.LARGE_RADAR_2) return `radar:${String(k).split(':')[1] || ''}`;
    if (t2 === ETYPE.SONAR || t2 === ETYPE.LARGE_SONAR) return 'sonar:';
    return k;
  })) : null;
  const groups = new Map();
  cand.slots.forEach((sl, si) => {
    sl.equipIds.forEach((pid, k) => {
      if (pid == null || reserved.has(pid)) return;
      const e = pool[pid];
      const cls = stage3MergeClass(e);
      if (!cls || (kinds && !kinds.has(cls))) return;
      if (!canEquipInSlot(sl.ship, e, k)) return; // (Wave 51: + per-slot table)
      if (!groups.has(cls)) groups.set(cls, []);
      groups.get(cls).push({ si, k, pid });
    });
  });
  if (!groups.size) return 0;
  const free = new Map();
  const indexed = searchIndexOf(pool);
  if (indexed) {
    for (const cls of groups.keys()) {
      const ids = indexed.byClass.get(cls) || [];
      free.set(cls, ids.filter(pid => !usedIds.has(pid) && !reserved.has(pid)));
    }
  } else {
    for (let pid = 0; pid < pool.length; pid++) {
      if (usedIds.has(pid) || reserved.has(pid)) continue;
      const cls = stage3MergeClass(pool[pid]);
      if (!cls || !groups.has(cls)) continue;
      if (!free.has(cls)) free.set(cls, []);
      free.get(cls).push(pid);
    }
  }
  let changedSlots = 0;
  for (const cls of [...groups.keys()].sort()) {
    const g = groups.get(cls);
    const fr = free.get(cls) || [];
    if (g.length < 2 && !fr.length) continue;
    const items = [...g.map((x) => x.pid), ...fr];
    const slots = g.map((x) => {
      const ship = cand.slots[x.si].ship;
      const rg = auxSlotRangeGuardOf(cand, x.si, x.k, pool); // (Wave 65: an aux ship never receives a range-raising item here)
      return { cur: x.pid, allowed: (pid) => canEquipInSlot(ship, pool[pid], x.k) && (!rg || pid === x.pid || rg(pool[pid])), score: (pid) => commonValue(ship, x.k, pool[pid], ctx) };
    });
    const plane = cls === 'sea' || PLANE_STAT.has(pool[g[0].pid].type2);
    const r = cls === 'sea'
      ? solveAssignment(slots, items, { planeValue: (i, pid) => planeSlotValue(cand.slots[g[i].si].ship, g[i].k, pool[pid]) })
      : optimalAssignment(slots, items, plane
        ? { componentOk: planeAggregateGuard(slots, (i) => ({ ship: cand.slots[g[i].si].ship, slotIdx: g[i].k }), (pid) => pool[pid]) }
        : {});
    if (r.changed) {
      g.forEach((x, i) => {
        if (r.assign[i] !== x.pid) changedSlots++;
        cand.slots[x.si].equipIds[x.k] = r.assign[i];
      });
    }
  }
  // Wave 49: the planes of the classes handled here end in their best slots (fighters / bombers; seaplanes: their own value)
  changedSlots += permuteCandidatePlanes(cand, pool, { classes: new Set(groups.keys()), subs: !!ctx.subs, ...(ctx.nightCv === false ? { nightCv: false } : {}) });
  return changedSlots;
}

// ---- Wave 35: reinforcement-expansion (ex) slot -------------------------------------------------------------------------
// An opened ex slot (portLoader exSlotOpened: '已开未装' or holding an item) is a free slot to optimise unless keepExSlot. The
// engine treats the ex item like any other equip (cloneShipForSortie appends it with isExSlot: AACI, OASW, LoS, fit / visible
// bonuses, night CI, lookout effects all count it), so an item keeps its effect there.
const exSlotOpened = (s) => !!s && !!(s.exSlotOpened || (s.exEquip && s.exEquip.id));
const isDamconItem = (e) => !!e && (e.type2 === ETYPE.DAMCON || e.id === 42 || e.id === 43);
// Never chosen by the ex heuristics: rations / supplies (consumables), speed gear (only the speed plans put a turbine there),
// damecon unless allowed (--allow-damcon, as in the free exSlot fill).
const EX_NEVER_TYPES = new Set([ETYPE.RATION, 44, ETYPE.TURBINE]);
function exItemAllowed(ship, e, ctx = {}) {
  if (!e || !e.type2 || EX_NEVER_TYPES.has(e.type2)) return false;
  if (isDamconItem(e) && !ctx.allowDamcon) return false;
  return canEquipExSlotMaster(ship, e);
}
// Ex-slot priority (cross-kind choices cannot be compared by role scores; Monte Carlo arbitrates in Stage 3): the free
// exSlot fill's heuristic (412 torpedo-squadron lookout 300, AA gun 120 + aa x 10, lookout 100, fp / aa / eva / armor) plus
// ASW items on anti-sub fleets, lookouts on night-aux profiles and a small torp / LoS / accuracy / improvement term.
// Review 1: a damecon (only reachable with --allow-damcon, exItemAllowed) scores 5 / goddess 6 so the ship's own port damecon is
// kept as the same-kind pick; pickExItem never offers a damecon otherwise (no damecon in an empty ex slot from auto-equip).
// Wave 45 (geminireview §31): map context. ctx.air === false (no enemy aircraft anywhere on the map, mapSeaCtx: ship AA then only
// meets planes that never come -- no shootdown, no AACI) drops the AA terms (AA gun base 120 + aa x 10, aa x 6), so on 7-1 / 1-5 /
// 3-2 an AA gun or fire director no longer outranks a lookout on its AA alone; ctx.air undefined / true = the old score.
// Wave 45b: without enemy aircraft the improvement term follows the engine's non-AA effects of stars instead of the flat lv x 0.5
// (combat.js): day shelling firepower +sqrt(star) for AA guns / fire directors / lookouts / small and medium guns (< 13 FP) /
// searchlights (x 8, the FP weight), and an AA gun's torpedo power +1.2 sqrt(star) and torpedo accuracy +2 sqrt(star) on a ship
// that torpedoes (x 8 / x 3). With aircraft the Wave 35 term is kept (no change on such routes).
const EX_SHELL_IMPROV_T2 = new Set([ETYPE.AA_GUN, ETYPE.AAFD, ETYPE.LOOKOUT, ETYPE.SMALL_GUN, ETYPE.MEDIUM_GUN, ETYPE.SEARCHLIGHT,
  ETYPE.LARGE_SEARCHLIGHT].filter((x) => x != null));
function exStarValue(ship, e) {
  const lv = e.lv || 0;
  if (lv <= 0) return 0;
  const r = Math.sqrt(lv);
  let v = 0;
  if (EX_SHELL_IMPROV_T2.has(e.type2)) {
    const gun = e.type2 === ETYPE.SMALL_GUN || e.type2 === ETYPE.MEDIUM_GUN;
    v += (gun && e.icon !== 16 && (e.fp || 0) >= 13 ? 1.5 : 1.0) * r * 8; // (combat.js: FP >= 13 non-HA guns 1.5 sqrt(star))
  }
  if (e.type2 === ETYPE.AA_GUN && ship && (ship.baseTorp || 0) > 0) v += 1.2 * r * 8 + 2 * r * 3;
  return v;
}
// §92-7 (geminireview3): the hulls the engine pays 水雷戦隊 熟練見張員 (412) on -- the night cut-in term +8 (combat.js
// calcNightLookoutBonus: DD / CL / CLT, 0 on every other hull, CT included) and the destroyer cut-ins 魚魚水 / 魚水桶
// (rollDDNightSpecialCI). On another hull (a battleship #1 took it: the first opened ex slot in fleet order) it keeps its stats
// only -- no +300 and no lookout term (the +100 stands for the cut-in term 熟練見張員 129 pays on any hull). ctx.legacyTorpSqd
// (constraints.torpSqdLookoutFit: false, pre84) = the old score on every hull.
const TORP_SQD_STYPES = new Set([STYPE.DD, STYPE.CL, STYPE.CLT]);
// geminireview3 §96-1 (ctx.mainItems: the ship's main-slot items; absent = as before): a lookout whose effects the main slots already
// give -- the same lookout there, or on a hull other than DD / CL / CLT any lookout -- scores its stats only (the engine's lookout
// terms are per-ship booleans: combat.js calcNightLookoutBonus, night evasion / accuracy, the PT terms); on DD / CL / CLT
// 熟練見張員 129 + 水雷戦隊 熟練見張員 412 still add up (+5 / +8 night cut-in terms) and keep their scores. ctx.legacyLookoutDup
// (constraints.exLookoutDup: false, pre84) = as before.
function lookoutDuplicate(ship, e, mainItems) {
  if (!e || e.type2 !== ETYPE.LOOKOUT || !Array.isArray(mainItems)) return false;
  const pairs = !!ship && TORP_SQD_STYPES.has(ship.stype);
  return mainItems.some((m) => m && m.type2 === ETYPE.LOOKOUT && (m.id === e.id || !pairs));
}
function exSlotScore(ship, e, ctx = {}) {
  if (isDamconItem(e)) return e.id === 43 ? 6 : 5;
  const g = (k) => e[k] || 0;
  const aswShip = ship && [STYPE.DE, STYPE.DD, STYPE.CL, STYPE.CLT, STYPE.CT].includes(ship.stype);
  const lookoutShip = ship && [STYPE.DD, STYPE.CL, STYPE.CLT, STYPE.CT].includes(ship.stype);
  const airW = ctx.air === false ? 0 : 1;
  const sqd = e.id === TORP_SQD_LOOKOUT_ID;
  const sqdPays = (!sqd || !ship || !!ctx.legacyTorpSqd || TORP_SQD_STYPES.has(ship.stype)) && !(!ctx.legacyLookoutDup && lookoutDuplicate(ship, e, ctx.mainItems));
  return (sqd && sqdPays ? 300 : 0)
    + (e.type2 === ETYPE.AA_GUN ? (120 + g('aa') * 10) * airW : 0)
    + (e.type2 === ETYPE.LOOKOUT && sqdPays ? 100 + (ctx.nightAux && lookoutShip ? 200 : 0) : 0)
    + (ctx.antiSub && aswShip && g('asw') > 0 ? 150 + g('asw') * 10 : 0)
    + g('fp') * 8 + g('aa') * 6 * airW + g('eva') * 4 + g('armor') * 5 + g('torp') * 8 + g('los') * 3 + g('acc') * 3 + g('lv') * 0.5
    + (airW ? 0 : exStarValue(ship, e));
}
// Wave 45: has ex item e lost its point on this route? It has when the route context switches off what it is good for: its value
// under ctx falls below EX_LIVE_MIN, or (Wave 45b) below EX_KEEP_FRAC of its value with aircraft and submarines present -- e.g. an
// AA gun / fire director without enemy aircraft even when an eva / armor stat (Bofors, 噴進砲改二, FlaK) or its stars (torpedo /
// shelling bonus) leave some value; a sonar / depth charge without submarines (ASW counts only when ctx.subs !== false). Kinds that
// are weak everywhere (below EX_LIVE_MIN in the full context) never count -- their keep-kind rule is unchanged. Such an item no
// longer holds its kind (pickExItem: plain priority by the route score, where it still competes with its remaining value).
// Review 1: anti-installation gear (mortars, WG42, type 4 rockets: engine post-cap installation multipliers) never counts.
const EX_LIVE_MIN = 10; // ~ fp +2 / armor +2 / eva +3 (an AA gun's eva +1 alone, a fire director's eva +1 alone: inert)
const EX_KEEP_FRAC = 0.5; // keeps its kind only while it keeps at least half of its full-context value
const EX_ANTI_INSTALL_IDS = new Set([MORTAR_ID, MORTAR_CONC_ID, WG42_ID, TYPE4_ROCKET_ID, TYPE4_ROCKET_CONC_ID].filter((x) => x != null));
function exLiveValue(ship, e, ctx) {
  if (isDamconItem(e) || EX_ANTI_INSTALL_IDS.has(e.id)) return Infinity;
  const v = exSlotScore(ship, e, ctx) - (e.lv || 0) * 0.5; // (stars: exStarValue under a no-air ctx, nothing with air)
  return v + (ctx.subs !== false && (e.asw || 0) > 0 ? 10 + (e.asw || 0) : 0);
}
function exItemInert(ship, e, ctx = {}) {
  if (!e || (ctx.air !== false && ctx.subs !== false)) return false;
  const full = { ...ctx, air: true, subs: true };
  const vFull = exLiveValue(ship, e, full);
  if (!(vFull >= EX_LIVE_MIN) || vFull === Infinity) return false;
  const v = exLiveValue(ship, e, ctx);
  return v < EX_LIVE_MIN || v < EX_KEEP_FRAC * vFull;
}
// The best allowed ex item among `cands` ([{ item, key }], key = pool object or pool id); `portKey` (the ship's own port ex
// item, if still free) gets +EX_PORT_KEEP (review 6: no churn of near-equal port items between ships), `otherPortKeys` (other
// fleet ships' own port ex items) -EX_PORT_KEEP. Returns null when nothing scores > 0.
// keepKind (type2 of the port's ex item): the player's chosen kind is kept -- only an item of that kind (the port item, or a
// better one) is picked as long as one is allowed; a cross-kind change (AA gun <-> lookout ...) is left to the Monte Carlo
// judged Stage 3 ex moves. No allowed item of that kind (e.g. a damecon without --allow-damcon) -> the plain priority.
// Wave 45: nor when the kept-kind pick is inert on this map (exItemInert: 91式高射装置 / an AA gun on a map without enemy
// aircraft, a sonar on a map without submarines) -- the player's kind choice was made for other maps, so the plain priority.
const EX_PORT_KEEP = 15; // ~1.5 AA / 2 FP / 30 stars of the ex score: a port item moves only for a clearly better one
function exPickScore(ship, e, ctx, key, portKey, otherPortKeys) {
  return exSlotScore(ship, e, ctx) + (portKey != null && key === portKey ? EX_PORT_KEEP : 0)
    - (otherPortKeys && otherPortKeys.has(key) ? EX_PORT_KEEP : 0);
}
function pickExItem(ship, cands, ctx = {}, portKey = null, keepKind = null, otherPortKeys = null) {
  if (keepKind != null) {
    const same = pickExItem(ship, cands.filter((c) => c.item && c.item.type2 === keepKind), ctx, portKey, null, otherPortKeys);
    if (same && !exItemInert(ship, same.item, ctx)) return same;
  }
  let best = null, bestSc = -Infinity, bestRaw = 0;
  for (const c of cands) {
    if (!exItemAllowed(ship, c.item, ctx)) continue;
    // review: a damecon is only ever the keep-kind pick of the ship's own port damecon; an empty ex slot never gets one here
    // (Stage 3 damecon / ex moves decide that, with their si > 0 / taiha checks)
    if (isDamconItem(c.item) && !(portKey != null && c.key === portKey)) continue;
    const sc = exPickScore(ship, c.item, ctx, c.key, portKey, otherPortKeys);
    if (sc > bestSc + 1e-9 || (Math.abs(sc - bestSc) <= 1e-9 && portKey != null && c.key === portKey && (!best || best.key !== portKey))) {
      best = c; bestSc = sc; bestRaw = exSlotScore(ship, c.item, ctx);
    }
  }
  // Wave 45: the ship's own port item is kept even at a zero score when it is merely inert on this route (an AA gun without enemy
  // aircraft: removing it gains nothing -- no churn); review 2: only then -- a port item scoring 0 in the full context is still
  // replaced as before; any other zero-score item is never picked
  const keepInert = !!best && portKey != null && best.key === portKey && exItemInert(ship, best.item, ctx);
  return best && (bestRaw > 0 || keepInert) ? { ...best, score: bestSc } : null;
}
// Port ex item identity (id / lv / alv), as reservePortExEquip / autoEquipFleet's reservation match it
const samePortItem = (ship, e) => !!(ship && ship.exEquip && e && e.id === ship.exEquip.id && (e.lv || 0) === (ship.exEquip.lv || 0)
  && (e.alv || 0) === (ship.exEquip.alv || 0));

// ---- Wave 46 (geminireview §32): submarine / submarine-carrier loadout ----------------------------------------------------------
// autoEquipFleet, the Stage 3 single-ship re-equip and the Stage 3 sub modes share this. Engine rules it follows (combat.js):
//  - opening torpedo: an ally sub fires it at Lv >= 10, or at any level with a midget sub (甲標的) equipped;
//  - night: 後期型艦首魚雷 (LATE_SUB_TORP_IDS) + 潜水艦搭載電探 = 1.75x 2-hit CI, two late torpedoes = 1.60x 2-hit CI;
//  - installations: subs shell installations with an amphibious tank (特二式内火艇);
//  - SSV plane slots: seaplanes (airstrike / contact / LoS: EA.seaplaneValue, the Wave 42 slot-aware value).
// pick(pred, score) -> token | null takes the best unused allowed item (the caller's pool bookkeeping and canEquip); n = main slot
// count. opts.mode: 'auto' (opening midget below Lv 10, amp tank on installation bosses, night CI when two slots are left, then the
// best torpedoes) | 'torp' (torpedoes only, also in SSV plane slots) | 'midget' (midget first at any level) | 'ci2' (CI by two late
// torpedoes, no radar) | 'install' (amp tank first); opts.bossInstall; opts.seaScore(k, e) (plane slots; <= 0 = no seaplane there);
// opts.exPick(pred, score) (review 5: the ship's opened, still empty ex slot -- the CI radar goes there first, so the main slots
// keep torpedoes; the returned array then carries .ex). Items are only taken when a slot is free (review 2 / 9: nothing is taken
// and lost). Returns the slot array (tokens / null).
const SUB_STYPES = new Set([STYPE.SS, STYPE.SSV]);
const isMidgetSub = (e) => !!e && e.type2 === ETYPE.MIDGET_SUB;
const isLateSubTorp = (e) => !!e && LATE_SUB_TORP_IDS.has(e.id);
const isSubTorp = (e) => !!e && (e.type2 === ETYPE.TORPEDO || e.type2 === ETYPE.SS_TORP);
const isSubRadar = (e) => !!e && e.type2 === ETYPE.SUB_RADAR;
const isAmpTank = (e) => !!e && (e.type2 === ETYPE.AMP_TANK || AMP_TANK_IDS.has(e.id));
const subTorpScore = (e) => (e.torp || 0) * 10 + (e.acc || 0) * 2 + (e.lv || 0) * 3;
const SUB_MODES = ['auto', 'torp', 'midget', 'ci2', 'install'];
// Whole-fleet SSV alternatives. A scout's contact value can mask the benefit of
// multiple simultaneous strikes when the local search changes one boat at a time.
const SSV_PROFILES = { bomb: '潜母水爆', mixed: '潜母水爆+鱼雷', torp: '潜母鱼雷' };
function subLoadout(ship, n, pick, opts = {}) {
  const mode = opts.mode || 'auto';
  const out = new Array(n).fill(null);
  const free = [];
  const strike = mode === 'bomb' || mode === 'mixed';
  const caps = ship && ship.slotPlanes || [];
  const large = mode === 'mixed' ? caps.indexOf(Math.max(0, ...caps)) : -1;
  for (let k = 0; k < n; k++) {
    const planes = ship && ship.stype === STYPE.SSV ? ((ship.slotPlanes || [])[k] || 0) : 0;
    if (planes > 0 && strike && (mode === 'bomb' || k === large)) {
      const tok = pick((e) => e.type2 === ETYPE.SEAPLANE_BOMBER && canEquipInSlot(ship, e, k),
        (e) => planeSlotValue(ship, k, e) + (e.alv || 0) * 0.5 + (e.acc || 0) * 0.3);
      if (tok != null) { out[k] = tok; continue; }
    } else if (!strike && planes > 0 && opts.seaScore && mode !== 'torp') {
      const tok = pick((e) => SEAPLANE_TYPES.has(e.type2) && opts.seaScore(k, e) > 0, (e) => opts.seaScore(k, e));
      if (tok != null) { out[k] = tok; continue; }
    }
    free.push(k);
  }
  const put = (tok) => { if (tok == null || !free.length) return false; out[free.shift()] = tok; return true; };
  const take = (pred, sc) => (free.length ? pick(pred, sc) : null); // (only with a free slot: nothing taken and lost)
  const radarSc = (e) => (e.los || 0) * 5 + (e.eva || 0) * 3 + (e.lv || 0);
  let hasRadar = false;
  if (mode === 'midget' || (mode === 'auto' && (ship.lv || 0) < 10)) put(take(isMidgetSub, (e) => (e.torp || 0) * 10 + (e.lv || 0)));
  // amp tank: with 2+ free slots on an installation boss; Wave 46b: also a 1-slot sub when installations lead most boss comps
  // (opts.bossInstallMain: without it the sub cannot hit the installation flagship at all -- torpedoes never target installations)
  // (§92 C: opts.ampScore -- the engine's anti-installation value of the tank on this sub, engine picker only)
  if (mode === 'install' || (mode === 'auto' && opts.bossInstall && (free.length >= 2 || opts.bossInstallMain))) put(take(isAmpTank, opts.ampScore || ((e) => (e.fp || 0) * 10 + (e.lv || 0) * 3)));
  if (mode !== 'torp') {
    // night CI: late torpedo + sub radar (radar into the empty ex slot first), else two late torpedoes
    const exR = mode !== 'ci2' && opts.exPick && free.length >= 1 ? opts.exPick(isSubRadar, radarSc) : null;
    if (exR != null) { out.ex = exR; hasRadar = true; }
    if (free.length >= (hasRadar ? 1 : 2)) {
      const lt = take(isLateSubTorp, subTorpScore);
      if (lt != null) {
        put(lt);
        if (!hasRadar) {
          const r = mode === 'ci2' ? null : take(isSubRadar, radarSc);
          if (r != null) { put(r); hasRadar = true; } else put(take(isLateSubTorp, subTorpScore));
        }
      }
    }
  }
  // For the explicit SSV alternatives, compare actual torpedoes before
  // falling back to spare midgets. The standard kit still compares both.
  if (strike || (mode === 'torp' && ship.stype === STYPE.SSV)) {
    while (free.length && put(take(isSubTorp, subTorpScore))) { /* actual torpedoes */ }
  }
  // best torpedoes; Wave 46b: a midget sub left over (after the AV / CLT roles and the low-level subs) counts as a torpedo by its
  // torpedo value (甲標的 甲型 torp 12 > 61cm 四連装(酸素) 10)
  while (free.length && put(take((e) => isSubTorp(e) || isMidgetSub(e), subTorpScore))) { /* best torpedoes */ }
  if (!hasRadar) while (free.length && put(take(isSubRadar, radarSc))) { /* leftovers: sub radar (LoS / eva) */ }
  return out;
}

// ---- Wave 39 (geminireview §28 RC2): OASW-threshold-aware ASW allocation ---------------------------------------------------
// The greedy (and the same-kind pass, whose ASW score asw x 10 + lv x 3 is the same on every ship) hands the best sonar / DC
// projector to whichever ship comes first, e.g. Johnston (unconditional OASW) takes the only 三式爆雷投射機 and 松輪 (DE, naked ASW
// 42) ends at 42 + 10 + 5 = 57 < 60: no opening ASW. oaswAssignment re-solves the ASW items of the candidate slots of the fleet
// (+ the free ones) so that the number of conditional ships reaching the engine's OASW rule (canOASW: DE 60 + sonar or 75 +
// raw equipment ASW >= 4, DD / CL / CLT / CT / AO 100 + sonar; unconditional ships never need gear) is maximal; then the
// fewest slots change; then the summed slot scores. Only a strict gain in that number changes anything (otherwise null: the
// input assignment stays untouched, so fleets without a threshold case are bit-identical).
// Reach depends only on a ship's ASW total (item ASW + the item's own visible bonus on that hull, additive estimate), its raw
// item ASW sum (DE 75 rule) and sonar presence. The search (Wave 39 review: bounded):
//  1. items of the same id + improvement = one type; types that are indistinguishable for every slot of the fleet (same sonar
//     flag, raw ASW, value on every conditional ship, allowed in the same slots) = one class with the summed count (lossless:
//     a pure relabelling; the concrete item is chosen at the end, the slot's current item first, then by the slot's score);
//  2. per needer slot (needer = conditional ship that can reach OASW at all) only the classes not dominated by >= S items of
//     classes that are at least as good for that slot (allowed there, same sonar flag, value >= and raw ASW >=) are options,
//     S = the number of needer slots (lossless: in any assignment such an item can be swapped for a free dominating one);
//  3. per needer the reaching option tuples (open slot = 0), ordered by changed slots then total value; a DFS over the needers
//     (a tuple or "leftovers") with the class counts, pruned by an upper bound on the reachable count (remaining needers + the
//     skipped needers that still have a feasible tuple) and, at equal count, by the changed slots; then every other slot keeps
//     its class if still available (a slot that held an ASW item and lost it takes the best remaining class by its score).
// The count is exact (on the additive estimate) when the search ran to completion: at most OASW_TUPLE_BUDGET reaching tuples
// per needer and OASW_NODE_BUDGET DFS nodes (result.exhaustive = false when a budget cut it; the best found is used). The
// caller verifies the result with the engine (canOASW on cloneShipForSortie) and keeps it only on a real gain.
const isAswItem = (e) => !!e && (e.type2 === ETYPE.SONAR || e.type2 === ETYPE.LARGE_SONAR || e.type2 === ETYPE.DEPTH_CHARGE);
const isSonarItem = (e) => !!e && (e.type2 === ETYPE.SONAR || e.type2 === ETYPE.LARGE_SONAR);
const OASW_100_STYPES = new Set([STYPE.DD, STYPE.CL, STYPE.CLT, STYPE.CT, STYPE.AO]); // (combat.js OASW_SURFACE_100_STYPES)
const ASW_ROLE_STYPES = new Set([STYPE.DE, STYPE.DD, STYPE.CL, STYPE.CLT, STYPE.CT]);
// engine rule family (combat.js canOASW branches 1-3): 'uncond' | 'DE' | '100' | null (other rules: carriers, BBV ... not handled)
function oaswRule(ship) {
  if (!ship) return null;
  if (UNCONDITIONAL_OASW_IDS.has(ship.masterId || 0) || UNCONDITIONAL_OASW_NAME_RE.test(ship.name || '')) return 'uncond';
  if (ship.stype === STYPE.DE) return 'DE';
  if (OASW_100_STYPES.has(ship.stype)) return '100';
  return null;
}
const OASW_TUPLE_BUDGET = 600;
const OASW_NODE_BUDGET = 1200;
// visible ASW bonus of one item alone on a hull (depends on the hull identity and the item id / improvement only)
const aswBonusCache = new Map();
function itemAswBonus(ship, e) {
  const k = `${ship.masterId || 0}|${ship.ctype || 0}|${ship.rootId || 0}|${ship.stype}|${ship.nakedStats ? 1 : 0}|${e.id}|${e.lv || 0}`;
  let v = aswBonusCache.get(k);
  if (v === undefined) {
    v = (cloneShipForSortie({ ...ship, equips: [e], exEquip: null }).eqAsw || 0) - (e.asw || 0);
    if (aswBonusCache.size > 50000) aswBonusCache.clear();
    aswBonusCache.set(k, v);
  }
  return v;
}
// ships[i] = { ship, slots: [{ cur, aswCur, allowed(item), score(item) }] } -- slots = the candidate slots (aswCur: cur is an ASW
//   item; false = the slot holds a non-ASW item or nothing: it only takes an ASW item for a needer and otherwise keeps cur);
// free = unused ASW items; opts.buildShip(i, slotItems) -> ship def with every item (slotItems aligned with ships[i].slots, null
//   = no ASW item: the slot's non-ASW content). Returns null or { assign: [[item | null per slot] per ship], before, after, exhaustive }.
function oaswAssignment(ships, free, opts = {}) {
  const n = ships.length;
  if (!n || typeof opts.buildShip !== 'function') return null;
  const rules = ships.map((x) => oaswRule(x.ship));
  const cond = [];
  for (let i = 0; i < n; i++) if ((rules[i] === 'DE' || rules[i] === '100') && ships[i].slots.length) cond.push(i);
  if (!cond.length) return null;
  const exact = (i, items) => canOASW(cloneShipForSortie(opts.buildShip(i, items)));
  const curItems = ships.map((x) => x.slots.map((sl) => (sl.aswCur ? sl.cur : null)));
  // fast path: every conditional ship already has OASW
  const curExact = cond.map((i) => exact(i, curItems[i]));
  if (curExact.every(Boolean)) return null;
  // types (id + improvement)
  const types = [];
  const typeOf = new Map();
  const addItem = (e) => {
    if (!isAswItem(e)) return;
    const k = `${e.id}|${e.lv || 0}`;
    let t = typeOf.get(k);
    if (!t) { t = { k, rep: e, items: [], sonar: isSonarItem(e), asw: e.asw || 0 }; typeOf.set(k, t); types.push(t); }
    if (!t.items.includes(e)) t.items.push(e);
  };
  for (const x of ships) for (const sl of x.slots) if (sl.aswCur) addItem(sl.cur);
  for (const e of free || []) addItem(e);
  if (!types.length) return null;
  // per ship: naked ASW + fixed items (eqAsw incl. their visible bonus, raw ASW, sonar presence)
  const st = ships.map((x, i) => {
    const c = cloneShipForSortie(opts.buildShip(i, x.slots.map(() => null)));
    const fixedRaw = c.equips.reduce((a, e) => a + (e.asw || 0), 0);
    return { base: c.baseAsw || 0, fixed: c.eqAsw || 0, fixedRaw, fixedSonar: c.equips.some(isSonarItem) };
  });
  const thr = (i) => (rules[i] === 'DE' ? 60 : 100);
  // optimistic bound (each slot its best allowed type + 4 for a bonus, counts ignored) -> conditional ships that can never reach
  const canEver = (i) => {
    const s = st[i];
    let tot = s.base + s.fixed, sonar = s.fixedSonar;
    ships[i].slots.forEach((sl) => {
      let best = 0;
      for (const t of types) if (sl.allowed(t.rep)) { best = Math.max(best, t.asw + 4); if (t.sonar) sonar = true; }
      tot += best;
    });
    return rules[i] === 'DE' ? (sonar && tot >= 60) || tot >= 75 : sonar && tot >= 100;
  };
  const condPos = new Map(cond.map((i, k) => [i, k]));
  const needIdx = cond.filter((i) => canEver(i));
  if (!needIdx.some((i) => !curExact[condPos.get(i)])) return null;
  // 1. classes: types indistinguishable for every slot of the fleet and every needer's value
  const slotRefs = [];
  ships.forEach((x, i) => x.slots.forEach((sl, j) => slotRefs.push([i, j])));
  const classOf = new Map();
  const classes = [];
  for (const t of types) {
    const mask = slotRefs.map(([i, j]) => (ships[i].slots[j].allowed(t.rep) ? 1 : 0)).join('');
    if (!mask.includes('1')) continue; // (no slot can take it)
    const vals = needIdx.map((i) => (ships[i].slots.some((sl) => sl.allowed(t.rep)) ? t.asw + itemAswBonus(ships[i].ship, t.rep) : 0));
    const key = `${t.sonar ? 1 : 0}|${t.asw}|${vals.join(',')}|${mask}`;
    let c = classOf.get(key);
    if (!c) {
      c = { idx: classes.length, sonar: t.sonar, raw: t.asw, val: new Map(needIdx.map((i, k) => [i, vals[k]])), mask, types: [], count: 0 };
      classOf.set(key, c);
      classes.push(c);
    }
    c.types.push(t);
    c.count += t.items.length;
    t.cls = c;
  }
  if (!classes.length) return null;
  const refPos = new Map(slotRefs.map(([i, j], p) => [`${i}:${j}`, p]));
  const allowedAt = (i, j, c) => c.mask[refPos.get(`${i}:${j}`)] === '1';
  // the class of a slot's current ASW item (null for a non-ASW / empty slot)
  const curCls = ships.map((x) => x.slots.map((sl) => (sl.aswCur ? typeOf.get(`${sl.cur.id}|${sl.cur.lv || 0}`).cls || null : null)));
  // slot score of a class = the best score among its types for that slot (secondary objective only)
  const scoreCache = new Map();
  const slotScore = (i, j, c) => {
    const k = `${i}:${j}:${c.idx}`;
    if (!scoreCache.has(k)) {
      let b = -Infinity;
      for (const t of c.types) { const s = ships[i].slots[j].score(t.rep); if (Number.isFinite(s) && s > b) b = s; }
      scoreCache.set(k, b);
    }
    return scoreCache.get(k);
  };
  const reachVal = (i, list) => { // list: classes (null = open)
    const s = st[i];
    let tot = s.base + s.fixed, raw = s.fixedRaw, sonar = s.fixedSonar;
    for (const c of list) { if (!c) continue; tot += c.val.get(i) || 0; raw += c.raw; if (c.sonar) sonar = true; }
    if (rules[i] === 'DE') return (sonar && tot >= 60) || (tot >= 75 && raw >= 4);
    return sonar && tot >= 100;
  };
  // 2. per needer slot: options not dominated by >= S items of better classes (lossless)
  const S = needIdx.reduce((a, i) => a + ships[i].slots.length, 0);
  let exhaustive = true;
  const needers = needIdx.map((i) => {
    const m = ships[i].slots.length;
    const opt = ships[i].slots.map((_, j) => {
      const al = classes.filter((c) => allowedAt(i, j, c));
      const keep = al.filter((c) => {
        let dom = 0;
        for (const d of al) {
          if (d === c || d.sonar !== c.sonar) continue;
          const dv = d.val.get(i), cv = c.val.get(i);
          if (dv >= cv && d.raw >= c.raw && (dv > cv || d.raw > c.raw || d.idx < c.idx)) dom += d.count;
        }
        return dom < S;
      });
      keep.sort((a, b) => (b.val.get(i) - a.val.get(i)) || (b.raw - a.raw) || (a.idx - b.idx));
      return keep;
    });
    // 3. reaching tuples (DFS with a max-remaining bound), at most OASW_TUPLE_BUDGET
    const maxRest = new Array(m + 1).fill(0);
    for (let j = m - 1; j >= 0; j--) maxRest[j] = maxRest[j + 1] + Math.max(0, ...opt[j].map((c) => c.val.get(i)));
    const base = st[i].base + st[i].fixed;
    const tuples = [];
    const tl = new Array(m).fill(null);
    const use = new Map();
    const rec = (j, sum) => {
      if (tuples.length >= OASW_TUPLE_BUDGET) { exhaustive = false; return; }
      if (base + sum + maxRest[j] < 60 || (rules[i] === '100' && base + sum + maxRest[j] < 100)) return;
      if (j === m) { if (reachVal(i, tl)) tuples.push(tl.slice()); return; }
      for (const c of [null, ...opt[j]]) {
        if (c) {
          const u = use.get(c) || 0;
          if (u >= c.count) continue;
          use.set(c, u + 1);
        }
        tl[j] = c;
        rec(j + 1, sum + (c ? c.val.get(i) || 0 : 0));
        if (c) use.set(c, use.get(c) - 1);
        if (tuples.length >= OASW_TUPLE_BUDGET) break;
      }
      tl[j] = null;
    };
    rec(0, 0);
    const cur = curCls[i];
    const churnOf = (a) => a.reduce((x, c, j) => x + (c !== cur[j] ? 1 : 0), 0);
    const sumOf = (a) => a.reduce((x, c) => x + (c ? c.val.get(i) || 0 : 0), 0);
    const needOf = (a) => {
      const m2 = new Map();
      for (const c of a) if (c) m2.set(c.idx, (m2.get(c.idx) || 0) + 1);
      return [...m2]; // [[class index, count]]
    };
    const rows = tuples.map((a) => ({ a, churn: churnOf(a), sum: sumOf(a), need: needOf(a) }));
    rows.sort((x, y) => x.churn - y.churn || x.sum - y.sum);
    return { i, tuples: rows };
  }).filter((x) => x.tuples.length);
  if (!needers.length) return null;
  needers.sort((a, b) => a.tuples.length - b.tuples.length || a.i - b.i);
  const cnt0 = classes.map((c) => c.count);
  const feasible = (row, cnt) => {
    const nd = row.need;
    for (let q = 0; q < nd.length; q++) if (cnt[nd[q][0]] < nd[q][1]) return false;
    return true;
  };
  // leaf: needers' tuples fixed; every other ASW slot keeps its class if left, else (it held an ASW item) the best remaining
  const evalLeaf = (chosen, cnt) => {
    const c = cnt.slice();
    const asg = ships.map((x) => x.slots.map(() => undefined));
    for (const [i, a] of chosen) asg[i] = a.map((x) => x || undefined);
    for (let i = 0; i < n; i++) {
      ships[i].slots.forEach((sl, j) => {
        if (asg[i][j] !== undefined) return;
        const k = curCls[i][j];
        if (k && c[k.idx] > 0) { asg[i][j] = k; c[k.idx]--; }
      });
    }
    for (let i = 0; i < n; i++) {
      ships[i].slots.forEach((sl, j) => {
        if (asg[i][j] !== undefined) return;
        if (!sl.aswCur) { asg[i][j] = null; return; } // (a non-ASW slot keeps its item)
        let best = null, bs = -Infinity;
        for (const k of classes) {
          if (c[k.idx] <= 0 || !allowedAt(i, j, k)) continue;
          const sc = slotScore(i, j, k);
          if (sc > bs) { bs = sc; best = k; }
        }
        asg[i][j] = best;
        if (best) c[best.idx]--;
      });
    }
    let count = 0, churn = 0, score = 0;
    for (const i of cond) if (reachVal(i, asg[i])) count++;
    for (let i = 0; i < n; i++) {
      ships[i].slots.forEach((sl, j) => {
        const k = asg[i][j];
        if (k !== curCls[i][j]) churn++;
        if (k) score += slotScore(i, j, k);
      });
    }
    return { asg, count, churn, score };
  };
  const curEval = evalLeaf([], cnt0);
  const better = (a, b) => !b || a.count > b.count || (a.count === b.count && (a.churn < b.churn || (a.churn === b.churn && a.score > b.score + 1e-9)));
  let best = curEval;
  let nodes = 0;
  const cnt = cnt0.slice();
  const chosen = [];
  const skipped = [];
  const dfs = (k, reached, churn) => {
    if (nodes >= OASW_NODE_BUDGET) { exhaustive = false; return; }
    nodes++;
    // upper bound: chosen + every remaining needer + the skipped needers that still have a feasible tuple (leftovers)
    let ub = reached + (needers.length - k);
    if (ub + skipped.length < best.count) return;
    for (const x of skipped) if (x.tuples.some((r) => feasible(r, cnt))) ub++;
    if (ub < best.count || (ub === best.count && churn >= best.churn)) return;
    if (k === needers.length) {
      const r = evalLeaf(chosen, cnt);
      if (better(r, best)) best = r;
      return;
    }
    const nd = needers[k];
    for (const row of nd.tuples) {
      if (nodes >= OASW_NODE_BUDGET) { exhaustive = false; break; }
      if (!feasible(row, cnt)) continue;
      for (const c of row.a) if (c) cnt[c.idx]--;
      chosen.push([nd.i, row.a]);
      dfs(k + 1, reached + 1, churn + row.churn);
      chosen.pop();
      for (const c of row.a) if (c) cnt[c.idx]++;
    }
    skipped.push(nd);
    dfs(k + 1, reached, churn);
    skipped.pop();
  };
  dfs(0, 0, 0);
  if (best.count <= curEval.count) return null;
  // materialise: a slot assigned the class of its current item keeps it; the rest take the unclaimed item of the class with
  // the best score for that slot
  const taken = new Set();
  const assign = ships.map((x) => x.slots.map(() => null));
  for (let i = 0; i < n; i++) {
    ships[i].slots.forEach((sl, j) => {
      const c = best.asg[i][j];
      if (c && sl.aswCur && c === curCls[i][j] && !taken.has(sl.cur)) { assign[i][j] = sl.cur; taken.add(sl.cur); }
    });
  }
  for (let i = 0; i < n; i++) {
    ships[i].slots.forEach((sl, j) => {
      const c = best.asg[i][j];
      if (!c || assign[i][j]) return;
      let it = null, bs = -Infinity;
      for (const t of c.types) for (const e of t.items) {
        if (taken.has(e)) continue;
        const s = sl.score(e);
        if (!it || s > bs) { it = e; bs = s; }
      }
      if (!it) throw new Error('oaswAssignment: class count mismatch'); // (cannot happen: counts are tracked)
      assign[i][j] = it;
      taken.add(it);
    });
  }
  // countExact: the reachable count is proven maximal (search completed, or every needer reaches)
  return { assign, before: curEval.count, after: best.count, exhaustive, countExact: exhaustive || best.count === needers.length, nodes };
}
// Exact OASW count of a fleet (engine rule) over the conditional ships of the given defs
function oaswCount(shipDefs) {
  let c = 0;
  for (const s of shipDefs) {
    const r = oaswRule(s);
    if ((r === 'DE' || r === '100') && canOASW(cloneShipForSortie(s))) c++;
  }
  return c;
}

// Wave 41 (geminireview §29-2): auxiliary ships (工作艦 AR / 潜水母艦 AS / 補給艦 AO / 揚陸艦 LHA) had no autoEquip branch and sortied
// with every slot empty. Their empty main slots are filled LAST, from leftovers only (no main-fleet gear is taken), with plain
// combat / defence items. Items with routing or one-per-fleet roles are never used here: drums, landing craft, amphibious tanks,
// speed gear, damecon, rations, searchlights, star shells, lookouts, repair / command facilities, night-carrier gear, midget subs;
// radars only when the route does not count radar ships; ASW gear (sonar / DC / autogyro / ASW patrol) only on anti-sub maps.
const AUX_FALLBACK_STYPES = new Set([STYPE.AR, STYPE.AS, STYPE.AO, STYPE.LHA]);
const AUX_FALLBACK_TYPES = new Set([ETYPE.SMALL_GUN, ETYPE.MEDIUM_GUN, ETYPE.SECONDARY_GUN, ETYPE.AA_GUN, ETYPE.AAFD,
  ETYPE.BULGE_M, ETYPE.BULGE_L, ETYPE.SEAPLANE_RECON, ETYPE.SEAPLANE_BOMBER, ETYPE.SEAPLANE_FIGHTER]);
const AUX_RADAR_TYPES = new Set([ETYPE.SMALL_RADAR, ETYPE.LARGE_RADAR, ETYPE.LARGE_RADAR_2]);
const AUX_ASW_TYPES = new Set([ETYPE.SONAR, ETYPE.LARGE_SONAR, ETYPE.DEPTH_CHARGE, ETYPE.AUTOGYRO, ETYPE.ASW_PATROL]);
// ctx: { antiSub: bool, radarsOk: bool }
function auxFallbackAllowed(e, ctx = {}) {
  if (!e) return false;
  if (AUX_FALLBACK_TYPES.has(e.type2)) return true;
  if (AUX_RADAR_TYPES.has(e.type2)) return !!ctx.radarsOk;
  if (AUX_ASW_TYPES.has(e.type2)) return !!ctx.antiSub;
  return false;
}
function auxFallbackScore(e, ctx = {}) {
  return (e.aa || 0) * 3 + (e.fp || 0) * 2 + (e.armor || 0) * 2 + (e.los || 0) * 2 + (e.acc || 0) + (e.eva || 0)
    + (ctx.antiSub ? (e.asw || 0) * 3 : 0) + (e.lv || 0) * 0.5;
}

// ---- Wave 65 (geminireview §43): range-aware equipment for weak / support ships --------------------------------------------
// The shelling order follows range (engine: ship range = max(base range, every item's range) + visible bonus range,
// combat.calcShipRange). A filler item that lifts a low-firepower ship from short to medium range (SG レーダー(初期型) api_leng 2,
// medium-range secondary guns) moves it ahead of the fleet's carriers / cruisers in the first shelling round: measured on 2-3
// (大鯨 + 赤城改 + 翔鶴改 + 神通改二 + 伊19 + Salmon, 10,000 CRN trials) boss S -9.0 pp / retreats +10.6 pp, purely through range.
// rangeGuard(ship, held, exItem) -> ok(e): true when the held items (main, nulls ignored) + exItem + e give no higher range than
// the held items + exItem alone, i.e. e never lifts the ship above max(base range, what the held items already give). Memoised
// per item (id / improvement / range: the visible-bonus table depends on nothing else) for one held set.
// Wave 65: the range guard of slot k of an aux ship (AUX_FALLBACK_STYPES) of a pool-id candidate, for the whole-fleet
// re-assignments (same-kind reassignment, the fleet gun assignment): an item may enter only when it does not lift the ship's
// range above what its other items (+ ex item) give. null for other ships (no rule).
function auxSlotRangeGuardOf(cand, si, k, pool) {
  const sl = cand.slots[si];
  if (!sl || !AUX_FALLBACK_STYPES.has(sl.ship.stype)) return null;
  return rangeGuard(sl.ship, sl.equipIds.map((p, j) => (j !== k && p != null ? pool[p] : null)), sl.exEquipPoolId != null ? pool[sl.exEquipPoolId] : null);
}
function rangeGuard(ship, held, exItem = null) {
  const base = [...(held || []), exItem].filter(Boolean);
  const cap = calcShipRange(ship, base);
  const memo = new Map();
  return (e) => {
    if (!e) return true;
    const key = `${e.id}:${e.lv || 0}:${e.range || 0}`;
    let v = memo.get(key);
    if (v === undefined) { v = calcShipRange(ship, [...base, e]) <= cap; memo.set(key, v); }
    return v;
  };
}

// ---- Wave 42 (Part B): capability-aware auxiliary-ship loadouts ------------------------------------------------------------
// Replaces the Wave 41 per-slot generic pick where the ship's real capabilities matter (canEquip decides what each hull takes;
// the caller's pick() checks it). Still last and from leftovers only (no main-fleet item is taken), order of the slots:
//  1. 工作艦 (AR) as FLAGSHIP: 艦艇修理施設 (type2 31) x min(free, empty slots, min(6, fleet size) - innate facilities). It has no battle effect in this
//     engine; its use is 泊地修理 (anchorage repair). Rule (en.kancollewiki.net/Repairs, section "Anchorage Repairs", oldid 218004;
//     en.kancollewiki.net/Akashi "Special Mechanics"): "The AR must be the flagship"; it repairs ships "Shouha Lightly Damaged
//     (小破) or better" -- 中破 / 大破 ships are not repaired, and the AR itself must be no worse than 小破; ships in docks or on
//     expedition are skipped; the first repair needs 20 min since the last fleet change / main-menu reset. Reach: fleet positions
//     1..N with N = the AR's facilities incl. innate ones (Repairs "Repair Reach" table, 1 AR: N ships, max 6). Only Akashi /
//     Akashi Kai have innate ones ("Akashi/Kai ... act as she has 2 innate Ship Repair Facility", Repairs "Repair Reach";
//     en.kancollewiki.net/Akashi "Special Mechanics"): flagship + next 1 with nothing equipped, +1 ship per facility. Any other
//     AR (朝日改: en.kancollewiki.net/Asahi "Gameplay Notes", repairs "when equipped with Ship Repair Facility") has none: N =
//     equipped facilities, nothing without one ("An AR needs to equip Ship Repair Facility to start Anchorage Repairs").
//     Not flagship (or ctx.noRepairFacility): none.
//  2. slots with planes > 0 (largest first): ASW aircraft the hull can attack with on maps with submarines (ctx.antiSub or
//     ctx.subs = submarines anywhere on the map;
//     combat.js rules: seaplane bomber / autogyro / ASW-capable dive bomber for AV / LHA / AS / AR, ASW patrol only for 熊野丸,
//     AO only for the aviation oilers 速吸改 etc. with any ASW aircraft incl. torpedo bombers); air-combat planes by fighter
//     power while the fleet is short of its air target (ctx.airShort()); a seaplane recon while the route's LoS check is not
//     met (ctx.losShort()); otherwise the plain items below.
//  3. 0-plane slots: a seaplane recon only for LoS (formula 33 counts an equipped recon whatever the slot size:
//     combat.js calcFleetLoS33 has no plane check; spotting / contact need planes) while ctx.losShort(); otherwise the plain
//     Wave 41 items (guns / AA / AAFD / bulges, radar when the route does not count radar ships, ASW gear on anti-sub maps),
//     aircraft excluded (no effect without planes, or no use when not needed).
//  Never: drums / landing craft / 洋上補給 (type2 44: no effect in the engine, no route rule uses it; the routing gear is placed
//  by the candidate-level route injection), damecon, rations, night / one-per-fleet gear.
//  Wave 65 (geminireview §43): range-aware (rangeGuard). The plain items of step 2 / 3 never lift the ship's range above its
//  base range (or what its held items already give): a slot stays empty rather than take a range-raising filler. The need-driven
//  picks (ASW aircraft, air power, LoS recon) take a range-neutral item first and a range-raising one only when no neutral item
//  meets the need. ctx.itemOf(handle) -> item (default identity; Stage 3 passes pool ids), ctx.exItem = the ship's ex-slot item
//  (default ship.exEquip).
// Innate Ship Repair Facilities of an AR for anchorage repair: Akashi (182) / Akashi Kai (187) 2, every other AR 0 (see auxLoadout)
const AKASHI_IDS = new Set([182, 187]);
function innateRepairFacilities(ship) {
  if (!ship || ship.stype !== STYPE.AR) return 0;
  return AKASHI_IDS.has(ship.masterId || 0) || AKASHI_IDS.has(ship.rootId || 0) ? 2 : 0;
}
// One-line result note (CLI / UI) for a fleet with a 工作艦: ships = [{ stype, name, equips: [item objects] }] in fleet order.
// Rule and source: see auxLoadout step 1 (en.kancollewiki.net/Repairs "Anchorage Repairs": AR flagship; ships at 小破 or better
// only; reach = 2 innate + equipped facilities, max 6, positions 1..N).
function anchorageRepairNote(ships) {
  const i = (ships || []).findIndex((s) => s && s.stype === STYPE.AR);
  if (i < 0) return null;
  const s = ships[i];
  if (i > 0) return `${s.name}非旗舰：泊地修理需工作舰为旗舰，故未装艦艇修理施設`;
  const f = (s.equips || []).filter((e) => e && e.type2 === ETYPE.REPAIR_FACILITY).length;
  const innate = innateRepairFacilities(s);
  const k = Math.min(6, innate + f, ships.length);
  if (k <= 0) return `${s.name}未装艦艇修理施設：无法泊地修理（只有明石/明石改自带 2 件）`;
  const reach = k === 1 ? '只修旗舰自身' : `旗舰 + 其后 ${k - 1} 艘`;
  const per = innate ? `自带 ${innate} 件 + 每件施設 +1 艘` : '每件施設 +1 艘，无自带';
  return `泊地修理: 旗舰${s.name}带艦艇修理施設×${f} → 回港后可修前 ${k} 艘（${reach}；${per}）；只修小破及以下的舰（中破/大破不修，${s.name}自身须不超过小破），编成不变 20 分钟后生效；修理施設在战斗中无效果，本模拟不计修理收益`;
}
const KUMANO_MARU_IDS = new Set([943, 948]);
const AO_AIR_ASW_IDS = new Set([352, 900, 717, 1003, 1008]); // (combat.js: 速吸改 / しまね丸(改) / 山汐丸(改))
const AUX_AIR_TYPES = new Set([ETYPE.SEAPLANE_BOMBER, ETYPE.SEAPLANE_FIGHTER, ETYPE.FIGHTER, ETYPE.DIVE_BOMBER, ETYPE.TORP_BOMBER]);
function auxAswPlaneOk(ship, e) {
  if (!e || (e.asw || 0) <= 0) return false;
  if (ship.stype === STYPE.AO) {
    return AO_AIR_ASW_IDS.has(ship.masterId || 0) && [ETYPE.TORP_BOMBER, ETYPE.DIVE_BOMBER, ETYPE.SEAPLANE_BOMBER, ETYPE.AUTOGYRO, ETYPE.ASW_PATROL].includes(e.type2);
  }
  if (e.type2 === ETYPE.SEAPLANE_BOMBER || e.type2 === ETYPE.AUTOGYRO || e.type2 === ETYPE.DIVE_BOMBER) return true;
  if (e.type2 === ETYPE.ASW_PATROL) return KUMANO_MARU_IDS.has(ship.masterId || 0);
  return false;
}
const isAuxAircraft = (e) => !!e && (AUX_AIR_TYPES.has(e.type2) || SEAPLANE_TYPES.has(e.type2) || e.type2 === ETYPE.AUTOGYRO
  || e.type2 === ETYPE.ASW_PATROL || e.type2 === ETYPE.FLYING_BOAT || e.type2 === ETYPE.CARRIER_RECON);
// ship: the aux ship (equips = its current items, null = empty); ctx: { antiSub, subs, radarsOk, fleetIdx, fleetSize,
// noRepairFacility, airShort(), losShort() }; pick(pred, score) -> handle | null (takes the best leftover the ship can equip);
// put(slotIdx, handle, role). Returns the list of [slotIdx, role] filled.
function auxLoadout(ship, ctx, pick, put) {
  const n = (ship.equips || []).length;
  const planes = ship.slotPlanes || [];
  const empty = [];
  for (let i = 0; i < n; i++) if (!ship.equips[i]) empty.push(i);
  const out = [];
  // Wave 65: held items (current + placed) for the range guard (rebuilt after every placement)
  const itemOf = ctx.itemOf || ((x) => x);
  const held = (ship.equips || []).filter(Boolean);
  const exItem = ctx.exItem !== undefined ? ctx.exItem : (ship.exEquip || null);
  let guard = null;
  const rangeOk = (e) => { if (!guard) guard = rangeGuard(ship, held, exItem); return guard(e); };
  const fill = (i, h, role) => { put(i, h, role); out.push([i, role]); held.push(itemOf(h)); guard = null; };
  // range-neutral items first; a need-driven pick (hard) falls back to any item, a plain filler never does
  const pickSafe = (pred, score, hard) => {
    const h = pick((e) => pred(e) && rangeOk(e), score);
    return h != null || !hard ? h : pick(pred, score);
  };
  // 1. anchorage repair facilities (0-plane slots first, then the smallest)
  if (ship.stype === STYPE.AR && ctx.fleetIdx === 0 && !ctx.noRepairFacility) {
    let want = Math.max(0, Math.min(6, ctx.fleetSize || 1) - innateRepairFacilities(ship));
    const order = empty.slice().sort((a, b) => (planes[a] || 0) - (planes[b] || 0) || a - b);
    for (const i of order) {
      if (want <= 0) break;
      const h = pick((e) => e.type2 === ETYPE.REPAIR_FACILITY, (e) => 10 - (e.lv || 0) * 0.01);
      if (h == null) break;
      fill(i, h, 'facility');
      empty.splice(empty.indexOf(i), 1);
      want--;
    }
  }
  const plain = (e) => auxFallbackAllowed(e, ctx) && !isAuxAircraft(e);
  const reconScore = (e) => (e.los || 0) * 10 + (e.acc || 0) * 3 + (e.lv || 0) * 0.5;
  // 2. plane slots, largest first; 3. 0-plane slots
  const ordered = empty.filter((i) => (planes[i] || 0) > 0).sort((a, b) => (planes[b] || 0) - (planes[a] || 0) || a - b)
    .concat(empty.filter((i) => !((planes[i] || 0) > 0)));
  for (const i of ordered) {
    const p = planes[i] || 0;
    let h = null, role = '';
    if (p > 0) {
      if (ctx.antiSub || ctx.subs) { h = pickSafe((e) => auxAswPlaneOk(ship, e), (e) => (e.asw || 0) * 10 + (e.lv || 0) * 0.5 + (e.alv || 0) * 0.1, true); role = 'aswPlane'; }
      if (h == null && ctx.airShort && ctx.airShort()) {
        h = pickSafe((e) => AUX_AIR_TYPES.has(e.type2), (e) => calcSlotAirPower(e, p, false) + (e.bomb || 0) * 0.1 + (e.torp || 0) * 0.1, true);
        role = 'airPlane';
      }
    }
    if (h == null && ctx.losShort && ctx.losShort()) { h = pickSafe((e) => e.type2 === ETYPE.SEAPLANE_RECON && !isNightRecon(e), reconScore, true); role = 'recon'; }
    if (h == null) { h = pickSafe(plain, (e) => auxFallbackScore(e, ctx), false); role = 'plain'; }
    if (h == null) continue;
    fill(i, h, role);
  }
  return out;
}

// Wave 65 (geminireview §43): whole-ship modes of an auxiliary ship for Stage 3 (globalOptimizer equipMovesForShip, as
// EA.subLoadout for submarines; MC-judged by the usual screen / confirmation). The static auxLoadout weights can never reach
// some measured gains of a low-firepower aux flagship (2-1 大鯨: 3 x 増設バルジ(中型艦) boss S +1.5 pp / retreats -2.1 pp; 2-3:
// 2 guns + 零式水偵 +1.1 pp), so the modes are offered instead of guessed per map:
//   def   bulges / armour in every free slot (then guns, AA)
//   sea   the largest free plane slot -> the best seaplane recon (contact / spotting need planes; the mode is skipped without a
//         plane slot or a free recon), the other free slots guns (then AA, bulges)
//   guns  guns in every free slot (small / medium / secondary; then AA, bulges)
//   aa    AA guns / AA fire directors in every free slot (then guns, bulges)
// keep: per main slot the kept token (the caller's hard requirements: repair facility, damecon, speed gear, route radar / LoS
// item, TP gear, ASW gear on anti-sub runs) or null = free. Every item is range-neutral (rangeGuard over the items so far +
// opts.exItem): a mode never lifts the ship's range above what its kept items already give; a free slot with no neutral item
// stays empty. pick(pred, score, slotIdx) -> token | null (takes it); opts.itemOf(token) -> item. Returns the token array or
// null (mode not applicable).
// Wave 65b (range-raising searchable): AUX_RANGE_MODES ignore the range guard -- the default stays range-safe (measured right
// on 2-3 / 2-1), but where range costs little (no stronger short-range ship to overtake) a stronger range-raising item can win:
//   fill   keep every held item, fill only the empty slots (left empty by the default's range rule) with the best plain item
//          (auxFallbackAllowed with opts.radarsOk / opts.antiSub, by auxFallbackScore -- the pre-Wave-65 static pick)
//   gunsR  guns in every free slot by the gun score, range-raising ones included (e.g. 5inch Mk.30改+GFCS Mk.37, api_leng 2)
//   bestR  every free slot by the pre-Wave-65 static pick (e.g. 2-3 大鯨: Mk.30 / SG レーダー(初期型) / Mk.30改)
// The caller proposes them only when the result really lifts the range (else a range-safe mode already covers it).
const AUX_MODES = ['def', 'sea', 'guns', 'aa'];
const AUX_RANGE_MODES = ['fill', 'gunsR', 'bestR'];
const AUX_GUN_T2 = new Set([ETYPE.SMALL_GUN, ETYPE.MEDIUM_GUN, ETYPE.SECONDARY_GUN]);
const AUX_MODE_KINDS = {
  gun: [(e) => AUX_GUN_T2.has(e.type2), (e) => (e.fp || 0) * 10 + (e.acc || 0) * 3 + (e.aa || 0) + (e.lv || 0) * 0.5],
  bulge: [(e) => e.type2 === ETYPE.BULGE_M || e.type2 === ETYPE.BULGE_L, (e) => (e.armor || 0) * 10 + (e.eva || 0) + (e.lv || 0) * 0.5],
  aa: [(e) => e.type2 === ETYPE.AA_GUN || e.type2 === ETYPE.AAFD, (e) => (e.aa || 0) * 10 + (e.fp || 0) + (e.lv || 0) * 0.5],
};
const AUX_MODE_ORDER = { def: ['bulge', 'gun', 'aa'], sea: ['gun', 'aa', 'bulge'], guns: ['gun', 'aa', 'bulge'], aa: ['aa', 'gun', 'bulge'],
  fill: ['plain'], gunsR: ['gun', 'aa', 'bulge'], bestR: ['plain'] };
function auxModeLoadout(ship, mode, keep, pick, opts = {}) {
  const order = AUX_MODE_ORDER[mode];
  if (!order) return null;
  const itemOf = opts.itemOf || ((x) => x);
  const arr = keep.slice();
  const planes = ship.slotPlanes || [];
  const anyRange = AUX_RANGE_MODES.includes(mode);
  const kinds = { ...AUX_MODE_KINDS,
    plain: [(e) => auxFallbackAllowed(e, { radarsOk: !!opts.radarsOk, antiSub: !!opts.antiSub }) && !isAuxAircraft(e), (e) => auxFallbackScore(e, { antiSub: !!opts.antiSub })] };
  const take = (k, pred, score) => {
    if (anyRange) return pick(pred, score, k);
    const ok = rangeGuard(ship, arr.map((t) => (t != null ? itemOf(t) : null)), opts.exItem || null);
    return pick((e) => pred(e) && ok(e), score, k);
  };
  const free = [];
  arr.forEach((t, k) => { if (t == null) free.push(k); });
  if (mode === 'sea') {
    const ps = free.filter((k) => (planes[k] || 0) > 0).sort((a, b) => (planes[b] || 0) - (planes[a] || 0) || a - b);
    if (!ps.length) return null;
    const r = take(ps[0], (e) => e.type2 === ETYPE.SEAPLANE_RECON && !isNightRecon(e), (e) => (e.los || 0) * 10 + (e.acc || 0) * 3 + (e.lv || 0) * 0.5);
    if (r == null) return null;
    arr[ps[0]] = r;
  }
  for (const k of free) {
    if (arr[k] != null) continue;
    for (const kind of order) {
      const t = take(k, ...kinds[kind]);
      if (t != null) { arr[k] = t; break; }
    }
  }
  return arr;
}

// ---- Wave 51 (audit20 H1): per-slot equipment restrictions (portLoader SLOT_RESTRICTIONS) ------------------------------
// The role greedies pick items per ship and write them to a fixed slot index; for the few ships whose slots differ (夕張改二,
// 伊勢改二, 時雨改三, 秋月改二, 改二補 / 改二偵 forms ...) an item is only taken when the ship's held items plus it can still be
// arranged legally (slotsFitWith), and the ship's slots are then arranged (legalizeSlots: fewest moves; an item that fits
// nowhere is dropped, lowest value first). Ships without restrictions are never touched. tokens = per-slot entries (items or
// pool ids, null = empty), itemOf(token) -> equipment.
// slotMatchOk: can the items be placed into the slots (except excludeSlot) so that every slot allows its item? (Kuhn matching)
function slotMatchOk(ship, items, n, excludeSlot = -1) {
  if (items.length > n - (excludeSlot >= 0 ? 1 : 0)) return false;
  const owner = new Array(n).fill(-1);
  const tryItem = (i, seen) => {
    for (let k = 0; k < n; k++) {
      if (k === excludeSlot || seen[k] || !slotAllows(ship, items[i], k)) continue;
      seen[k] = 1;
      if (owner[k] < 0 || tryItem(owner[k], seen)) { owner[k] = i; return true; }
    }
    return false;
  };
  for (let i = 0; i < items.length; i++) if (!tryItem(i, new Array(n).fill(0))) return false;
  return true;
}
// May item e join a restricted ship that holds tokens (one of its slots j takes e; the item there, if any, is the one replaced)
// with every other held item still placeable? true for unrestricted ships. n = slot count (default tokens.length).
function slotsFitWith(ship, tokens, e, itemOf = (x) => x, n = null) {
  if (!e || !hasSlotRestrictions(ship)) return true;
  const len = n != null ? n : tokens.length;
  const held = [];
  for (let k = 0; k < len; k++) held.push(tokens[k] != null ? itemOf(tokens[k]) : null);
  for (let j = 0; j < len; j++) {
    if (!slotAllows(ship, e, j)) continue;
    const others = held.filter((x, k) => x && k !== j);
    if (slotMatchOk(ship, others, len, j)) return true;
  }
  return false;
}
// May item e be added to the held tokens (an empty slot is left) with all of them still placeable? (unrestricted: a free slot)
function slotsFitAdd(ship, tokens, e, itemOf = (x) => x) {
  const held = tokens.filter((t) => t != null).map(itemOf);
  if (held.length >= tokens.length) return false;
  if (!e || !hasSlotRestrictions(ship)) return true;
  return slotMatchOk(ship, [...held, e], tokens.length);
}
// Legal arrangement of a restricted ship's main slots. Returns { arr, dropped, changed }: arr = tokens re-arranged (fewest
// moved items; aircraft prefer the larger plane slots among the legal moves), dropped = tokens that fit nowhere (removed, the
// lowest opts.keep(token) first -- default genericKindScore; opts.protect: Set of tokens never dropped while another can go).
function legalizeSlots(ship, tokens, itemOf = (x) => x, opts = {}) {
  const arr = tokens.slice();
  const none = { arr, dropped: [], changed: false };
  if (!hasSlotRestrictions(ship)) return none;
  const n = arr.length;
  if (arr.every((t, k) => t == null || slotAllows(ship, itemOf(t), k))) return none;
  const rows = [];
  arr.forEach((t, k) => { if (t != null) rows.push({ t, k, e: itemOf(t) }); });
  const planes = ship.slotPlanes || [];
  const isAir = (e) => PLANE_STAT.has(e.type2) || SEAPLANE_TYPES.has(e.type2) || e.type2 === ETYPE.AUTOGYRO;
  const keepOf = (r) => {
    if (opts.protect && opts.protect.has(r.t)) return 1e7;
    const v = opts.keep ? opts.keep(r.t) : genericKindScore(ship, r.e);
    return Math.max(0, Math.min(1e6, Number.isFinite(v) ? v : 0));
  };
  const keeps = rows.map(keepOf);
  const m = n + rows.length;
  const cost = (i, j) => {
    const r = rows[i];
    if (j >= n) return 1e8 + keeps[i]; // drop (only when no legal place is left), lowest keep value first
    if (!slotAllows(ship, r.e, j)) return 1e12;
    return (j === r.k ? 0 : 1) - (isAir(r.e) ? 0.01 * Math.sqrt(planes[j] || 0) : 0);
  };
  const res = hungarianMin(rows.length, m, cost);
  const out = new Array(n).fill(null);
  const dropped = [];
  rows.forEach((r, i) => { if (res[i] >= 0 && res[i] < n) out[res[i]] = r.t; else dropped.push(r.t); });
  return { arr: out, dropped, changed: true };
}
// Fill the empty main slots of a ship (restricted ship, or a 4-slot DD whose role greedy fills 3 slots) with a sensible item
// each: ASW gear on anti-sub maps, a radar when the ship has none, a torpedo (DD / DE / CL / CT / CLT, not on anti-installation
// runs), an AA gun, then a plain item (auxFallbackAllowed). pick(pred, score) -> token | null takes the best free item the ship
// can equip (the pred here adds slotsFitAdd); returns the arranged tokens (legalizeSlots).
// Wave 65 (geminireview §43): range-neutral first -- the kinds are tried with items that do not lift the ship's range
// (rangeGuard over the held items + ctx.exItem: a 4-slot DD never turns medium-range through an SG radar filler while any
// neutral radar / torpedo / AA gun / plain item fits), then once more in the same order without the range check -- except on
// an auxiliary ship (AUX_FALLBACK_STYPES), whose slot then stays empty (e.g. the TP-gear removal refill of 大鯨).
const TORP_FILL_STYPES = new Set([STYPE.DD, STYPE.DE, STYPE.CL, STYPE.CT, STYPE.CLT]);
// Wave 88: the hulls whose role loadout names four slots (autoEquipFleet and the single-ship re-equip: two main guns, the
// seaplane slot, the shell / radar slot) -- battleships, heavy / light / training cruisers. With five slots their fifth stayed
// empty in every plan the search started from; their empty slots now get this filler, like a four-slot destroyer's fourth.
// ctx.keepDoubleAttack (those fifth slots only): a hull holding two main guns takes no torpedo, main gun or secondary gun as
// the filler -- any of them turns her night double attack (99%, 2 x 1.2) into a cut-in that fires on luck (main + torpedo,
// main-main-secondary, three main guns: some 30~37% at luck 20), and a ship swapped in has no later move to undo it.
const FIFTH_SLOT_STYPES = new Set([STYPE.BB, STYPE.FBB, STYPE.BBV, STYPE.CA, STYPE.CAV, STYPE.CL, STYPE.CT]);
// Wave 106 (geminireview3 §89-2): the cruisers whose empty-slot filler (restricted hulls, e.g. 夕張改二特) keeps their night double
// attack the same way (a torpedo there gave 主主雷)
const DA_CRUISER_STYPES = new Set([STYPE.CA, STYPE.CAV, STYPE.CL, STYPE.CT]);
// geminireview3 §101-1: the filler context of a hull whose night double attack is to be kept -- those cruisers, and (dd) the destroyers /
// escorts, which Wave 106 left out: a four-slot destroyer with two guns + radar got a torpedo as her fourth item (時雨改三 / 秋月改二 /
// Ташкент改 ...), the double attack gone for a cut-in that fires on luck. Measured on 3-2 / 5-1 (40000 sorties, luck 14~55): two guns +
// radar + a lookout beats the torpedo filler by 0.4~1.3pp boss S on every hull, an AA gun by 0.1~0.7; three slots without a radar
// likewise (lookout 0.6~2.2, AA gun 0.3~1.3). So lookoutFill: a lookout comes before the AA gun. An AA fire director is never the
// filler (it is worth what an AA gun is, and an AACI kit of a teammate may need it), and ctx.aaLater leaves the slot empty instead
// of taking an AA gun: autoEquipFleet asks again once the AACI kits and the ex slots had their pick, as for the fifth slot (an empty
// slot is no worse than the torpedo: 5-1, luck 15 / 35 / 55: torpedo 56.1 / 58.8 / 61.3, empty 58.9 / 60.1 / 61.5). (With two D guns 主主魚電 gains 0.2~0.3
// on 5-1 at luck >= 39 and loses 0.3~0.5 elsewhere: applyDDMode 'MMTR' offers it as a mode of its own.)
function keepDACtx(ship, dd = true) {
  if (DA_CRUISER_STYPES.has(ship.stype)) return { keepDoubleAttack: true };
  if (dd && (ship.stype === STYPE.DD || ship.stype === STYPE.DE)) return { keepDoubleAttack: true, lookoutFill: true };
  return {};
}
const MAIN_GUN_T2 = new Set([ETYPE.SMALL_GUN, ETYPE.MEDIUM_GUN, ETYPE.LARGE_GUN]);
// Wave 89 (those fifth slots only):
//  - ctx.seaplane = { planes(k), value(k, e) }: an empty slot with planes of a hull that flies seaplane bombers /
//    fighters (BBV / CAV: 伊勢改二's fifth slot holds 9 planes) takes the seaplane worth most there (value > 0; no night recon),
//    after the radar she lacks and before the AA gun -- the filler put a radar or a machine gun into a plane slot.
//    It then trades places with the item (no aircraft, no main gun; from the third slot on) that sits in the largest plane slot
//    bigger than its own, both legal where they land: the shell / radar role holds a 22-plane slot of 伊勢改二 and the filler's
//    seaplane would fly from the 9-plane one. (The value is the caller's: EA.seaplaneValue already charges an anti-sub bomber
//    the day shelling a hull loses to submarines on a route with sub + surface fleets; no extra rule here -- the same-kind
//    pass that follows decides by that value over both of her plane slots anyway.)
//  - ctx.only 'early' = the radar she lacks and that seaplane only (autoEquipFleet fills these before its LoS top-up and the
//    rest after the AACI kits and the leftover ex slots had their pick of the AA gear);
//  - ctx.onFill(token, { pred, score, slot }): every item placed, with the kind's own predicate and score -- the caller gives
//    the item a role with them, so the same-kind reassignment pass treats the slot like any role slot (the role takeBest
//    registers carries the fit check of the moment and never holds again once the ship is full).
const RADAR_T2 = new Set([ETYPE.SMALL_RADAR, ETYPE.LARGE_RADAR, ETYPE.LARGE_RADAR_2]);
function fillEmptySlots(ship, tokens, itemOf, pick, ctx = {}) {
  let arr = tokens.slice();
  const n = arr.length;
  // (Wave 65b: ctx.onlySlots = Set of slot indices -- only those empty slots are filled, e.g. a route-radar donor's vacated slot)
  const only = ctx.onlySlots instanceof Set ? ctx.onlySlots : null;
  const fillable = (t, k) => t == null && (!only || only.has(k));
  for (let guard = 0; guard < n && arr.some(fillable); guard++) {
    const held = () => arr.filter((t) => t != null).map(itemOf);
    const kinds = []; // [pred, score, slot?] (slot: the slot the kind is for)
    const early = ctx.only === 'early'; // (Wave 89)
    if (ctx.antiSub && !early) kinds.push([(e) => isAswItem(e), (e) => (e.asw || 0) * 10 + (e.lv || 0) * 3]);
    if (!held().some((e) => RADAR_T2.has(e.type2))) kinds.push([(e) => RADAR_T2.has(e.type2), (e) => (e.los || 0) * 10 + (e.acc || 0) * 5 + (e.aa || 0) * 3]);
    if (ctx.seaplane) { // (Wave 89: the empty slot with the most planes)
      let ks = -1;
      arr.forEach((t, k) => { if (fillable(t, k) && ctx.seaplane.planes(k) > 0 && (ks < 0 || ctx.seaplane.planes(k) > ctx.seaplane.planes(ks))) ks = k; });
      if (ks >= 0) kinds.push([(e) => SEAPLANE_TYPES.has(e.type2) && !isNightRecon(e) && slotAllows(ship, e, ks) && ctx.seaplane.value(ks, e) > 0, (e) => ctx.seaplane.value(ks, e), ks]);
    }
    const keepDA = !!ctx.keepDoubleAttack && held().filter((e) => MAIN_GUN_T2.has(e.type2)).length >= 2; // (Wave 88)
    const ddDA = keepDA && !!ctx.lookoutFill; // (§101-1: a destroyer / escort)
    const noAa = ddDA && !!ctx.aaLater;
    if (TORP_FILL_STYPES.has(ship.stype) && !ctx.antiInstall && !keepDA && !early) kinds.push([(e) => e.type2 === ETYPE.TORPEDO, (e) => (e.torp || 0) * 10 + (e.lv || 0) * 3]);
    if (ddDA && !early && !held().some((e) => e.type2 === ETYPE.LOOKOUT)) kinds.push([(e) => e.type2 === ETYPE.LOOKOUT, (e) => genericKindScore(ship, e)]); // (§101-1)
    if (!early && !noAa) kinds.push([(e) => e.type2 === ETYPE.AA_GUN, (e) => (e.aa || 0) * 10 + (e.lv || 0) * 2]);
    if (!early && !noAa) kinds.push([(e) => auxFallbackAllowed(e, { radarsOk: true, antiSub: !!ctx.antiSub }) && !(ddDA && e.type2 === ETYPE.AAFD) && !isAuxAircraft(e) && !(keepDA && (MAIN_GUN_T2.has(e.type2) || e.type2 === ETYPE.SECONDARY_GUN)), (e) => auxFallbackScore(e, ctx)]);
    const rangeOk = rangeGuard(ship, held(), ctx.exItem || null);
    let got = null;
    let gotKind = null;
    // (an auxiliary ship never takes the range-raising fallback: its slot stays empty, as in auxLoadout)
    for (const neutral of AUX_FALLBACK_STYPES.has(ship.stype) ? [true] : [true, false]) {
      for (const [pred, score, slot] of kinds) {
        const own = (e) => pred(e) && (!neutral || rangeOk(e));
        got = pick((e) => own(e) && slotsFitAdd(ship, arr, e, itemOf), score);
        if (got != null) { gotKind = { pred: own, score, slot, neutral }; break; }
      }
      if (got != null) break;
    }
    if (got == null) break;
    // place it in a legal empty slot when there is one, else in the first empty slot (legalizeSlots arranges)
    const e = itemOf(got);
    let at = gotKind.slot != null ? gotKind.slot : arr.findIndex((t, k) => fillable(t, k) && slotAllows(ship, e, k));
    if (at < 0) at = arr.findIndex(fillable);
    arr[at] = got;
    let scoreOf = gotKind.score;
    let predOf = gotKind.pred;
    if (gotKind.slot != null && ctx.seaplane) { // (Wave 89: the seaplane takes the larger plane slot a non-aircraft item holds)
      let j = -1;
      arr.forEach((t, k) => {
        if (k < 2 || k === at || t == null) return;
        const o = itemOf(t);
        if (isAuxAircraft(o) || MAIN_GUN_T2.has(o.type2) || !(ctx.seaplane.planes(k) > ctx.seaplane.planes(at))) return;
        if (!slotAllows(ship, e, k) || !slotAllows(ship, o, at)) return;
        if (j < 0 || ctx.seaplane.planes(k) > ctx.seaplane.planes(j)) j = k;
      });
      if (j >= 0) {
        arr[at] = arr[j]; arr[j] = got; at = j; scoreOf = (x) => ctx.seaplane.value(j, x);
        // Wave 95 (geminireview2 §82): the predicate too is the new slot's (it stayed bound to the small empty slot: 伊勢改二's
        // 瑞雲 is worth > 0 in the 22-plane slot and <= 0 in the 9-plane one, so the same-kind pass could not give it the big slot)
        const neutralFill = gotKind.neutral;
        predOf = (x) => SEAPLANE_TYPES.has(x.type2) && !isNightRecon(x) && slotAllows(ship, x, j) && ctx.seaplane.value(j, x) > 0 && (!neutralFill || rangeOk(x));
      }
    }
    if (ctx.onFill) ctx.onFill(got, { pred: predOf, score: scoreOf, slot: at }); // (Wave 89)
    arr = legalizeSlots(ship, arr, itemOf, { protect: new Set([got]) }).arr;
  }
  return arr;
}

// ---- Wave 61: transport (TP) gear placement (objective 'tp' on transport gauges) -----------------------------------------
// Greedy: repeatedly puts one TP item (landing craft 8 > drum 5 > amphibious tank 2 > rations 1, transport.js) into the slot whose
// current item is cheapest to give up (empty slot = 0, else genericKindScore), maximising (TP added) / (1 + loss / TP_LOSS_SCALE),
// until opts.need TP were added. Item choice for a slot: the smallest TP item that covers the remaining need, else the largest;
// among equal TP the anti-PT boats first on PT routes (ctx.ptRoute: 409 / 408 / Ka-Tsu count against PT imps), otherwise the
// item with the least other use (plain 大発 before the tank / armed variants, which are anti-installation / anti-PT gear).
// Never displaced: TP items, damecon, speed gear, facilities, the ship's last main gun, opts.protect(item, si, k) -> true.
// Input (item objects; the caller maps its tokens):
//   ships: [{ ship, slots: [item|null, ...], ex: item|null, exOpen: bool }]   (mutated: slots / ex take the placed items)
//   free:  [item, ...] free items (only the TP items are used; consumed as placed)
//   opts:  { need, ptRoute, protect(item, si, k), accept(si, k, item, ships) -> false = placement rejected (e.g. LoS guard; the
//            caller's fleet already holds the earlier placements when onPlace applies them), onPlace({ si, k, from, to }) }
// k = main slot index or 'ex'. Returns { placements: [{ si, k, from, to }], added, shortfall }. Pure (no RNG); deterministic order.
const TP_LOSS_SCALE = 50;
const TP_NEVER_DISPLACE_T2 = new Set([ETYPE.DAMCON, ETYPE.TURBINE, ETYPE.COMMAND_FACILITY, ETYPE.REPAIR_FACILITY]);
const TP_GUN_T2 = new Set([ETYPE.SMALL_GUN, ETYPE.MEDIUM_GUN, ETYPE.LARGE_GUN]);
// preference among items with the same TP (lower = taken first); anti-PT boats first on PT routes, last otherwise
const TP_LC_PLAIN_ORDER = [68, 193, 166, 436, 449, 576, 482, 514, 494, 495, 230, 355, 525, 526, 167];
const TP_ANTI_PT_IDS = [409, 408, 526, 525];
function tpPrefRank(e, ptRoute) {
  if (ptRoute) {
    const a = TP_ANTI_PT_IDS.indexOf(e.id);
    if (a >= 0) return a;
  }
  const p = TP_LC_PLAIN_ORDER.indexOf(e.id);
  if (p >= 0) return 10 + p;
  return TP_ANTI_PT_IDS.includes(e.id) ? 60 + TP_ANTI_PT_IDS.indexOf(e.id) : 40;
}
function planTpPlacements(ships, free, opts = {}) {
  let need = Number(opts.need) || 0;
  const placements = [];
  if (!(need > 0)) return { placements, added: 0, shortfall: 0 };
  const ptRoute = !!opts.ptRoute;
  const pool = (free || []).filter((e) => e && TR.isTpItem(e));
  const protect = typeof opts.protect === 'function' ? opts.protect : () => false;
  const accept = typeof opts.accept === 'function' ? opts.accept : () => true;
  const gunCount = (v) => v.slots.filter((e) => e && TP_GUN_T2.has(e.type2)).length;
  const fixed = (v, cur, si, k) => !!cur && (TR.isTpItem(cur) || TP_NEVER_DISPLACE_T2.has(cur.type2) || protect(cur, si, k)
    || (TP_GUN_T2.has(cur.type2) && k !== 'ex' && gunCount(v) <= 1));
  const rejected = new Set(); // `${si}:${k}:${item index}` placements an accept() refused (never retried)
  const taken = new Set();
  const uidOf = new Map(pool.map((e, i) => [e, i]));
  let added = 0;
  for (let guard = 0; need > 0 && guard < 64; guard++) {
    let best = null;
    ships.forEach((v, si) => {
      const ship = v.ship;
      const keys = v.slots.map((_, k) => k);
      if (v.exOpen) keys.push('ex');
      for (const k of keys) {
        const cur = k === 'ex' ? v.ex : v.slots[k];
        if (fixed(v, cur, si, k)) continue;
        const loss = cur ? Math.max(0, genericKindScore(ship, cur)) : 0;
        // candidate items for this slot (equippable), then the item choice rule
        const ok = pool.filter((e) => !taken.has(e) && (k === 'ex' ? canEquipExSlotMaster(ship, e) : canEquipInSlot(ship, e, k)));
        if (!ok.length) continue;
        const tps = [...new Set(ok.map((e) => TR.tpOfItem(e)))].sort((a, b) => a - b);
        const cover = tps.find((t) => t >= need);
        const tWant = cover != null ? cover : tps[tps.length - 1];
        const items = ok.filter((e) => TR.tpOfItem(e) === tWant).sort((a, b) => tpPrefRank(a, ptRoute) - tpPrefRank(b, ptRoute) || (a.lv || 0) - (b.lv || 0));
        const item = items.find((e) => !rejected.has(`${si}:${k}:${uidOf.get(e)}`));
        if (!item) continue;
        const gain = Math.min(tWant, need);
        // (ex slot: a free / reinforcement slot gives nothing else up; slot 0 and the flagship come last on ties)
        const score = gain / (1 + loss / TP_LOSS_SCALE) - (k === 0 ? 1e-3 : 0) - (si === 0 ? 5e-4 : 0) + (typeof k === 'number' ? k * 1e-6 : 2e-5);
        if (!best || score > best.score + 1e-12) best = { si, k, item, cur, score, t: tWant };
      }
    });
    if (!best) break;
    const v = ships[best.si];
    if (!accept(best.si, best.k, best.item, ships)) { rejected.add(`${best.si}:${best.k}:${uidOf.get(best.item)}`); continue; }
    if (best.k === 'ex') v.ex = best.item; else v.slots[best.k] = best.item;
    taken.add(best.item);
    const pl = { si: best.si, k: best.k, from: best.cur || null, to: best.item };
    placements.push(pl);
    if (typeof opts.onPlace === 'function') opts.onPlace(pl);
    need -= best.t;
    added += best.t;
  }
  return { placements, added, shortfall: Math.max(0, need) };
}

// ---- Wave 52 (geminireview §35-B): table-driven AACI kits ----------------------------------------------------------------
// The engine's AACI table (rules/aaci.js #1-#53: ship eligibility, AND-plans of equipment predicates, fixed shootdown, K,
// single-roll rate) is the only source. aaciKitsFor(ship, opts) lists, for every AACI kind the ship is eligible for, the
// smallest-change set of free items that completes one of the kind's plans: items the ship already holds that meet a
// predicate stay where they are (no cost); every other predicate takes the best free item that meets it into the position
// whose current item is cheapest to give up (aaciReplaceCost: empty < plain items < seaplanes / torpedoes / ASW gear on an
// anti-sub run < 2nd main gun < 1st main gun; routing / one-per-fleet gear -- stage3SlotClass null -- is never replaced; a gun
// ship keeps at least one main gun of its family).
// Positions = the main slots (opts.canSlot(item, k): hull + per-slot table) and, with opts.exOpen, the ex slot ('ex').
// Kits are ranked by the gain of the fleet's expected AACI value (aaciFleetValue: the engine's multi-roll -- every candidate
// of every ship rolls in prio order and the first success is the fleet's only AACI -- so a second kit in a fleet adds little).
const aaciPredCache = new Map();
function aaciPred(tok) {
  let f = aaciPredCache.get(tok);
  if (f) return f;
  if (tok.startsWith('ID:')) {
    const ids = new Set(tok.slice(3).split('|').map(Number));
    f = (e) => !!e && ids.has(e.id);
  } else {
    const p = AACI.AACI_PREDICATES[tok];
    if (!p) throw new Error(`[aaciKitsFor] unknown predicate ${tok}`);
    f = (e) => !!e && p(e);
  }
  aaciPredCache.set(tok, f);
  return f;
}
// candidate list of a ship carrying main items + ex item (the engine's own matching; prio ascending)
function aaciListOf(ship, mainItems, exItem = null) {
  const equips = (mainItems || []).filter(Boolean);
  if (exItem) equips.push(exItem);
  return AACI.getShipAACIs({ isEnemy: false, masterId: ship.masterId || 0, ctype: ship.ctype || 0, equips });
}
// Expected AACI value of a fleet per Stage 2 roll: lists[i] = candidate list of fleet ship i (aaciListOf). The engine rolls
// every candidate in ascending prio (ties: fleet position) and stops at the first success; a fired AACI adds `fixed` guaranteed
// shootdowns and scales the fixed shootdown by K (baseFixed ~ the fixed shootdown without AACI, (adjusted + fleet AA) / 10).
const AACI_BASE_FIXED = 10;
function aaciFleetValue(lists, baseFixed = AACI_BASE_FIXED) {
  const all = [];
  (lists || []).forEach((L, pos) => { for (const c of L || []) all.push({ c, pos }); });
  all.sort((a, b) => a.c.prio - b.c.prio || a.pos - b.pos);
  let none = 1, v = 0;
  for (const { c } of all) {
    v += none * c.prob * ((c.fixed || 0) + ((c.K || 1) - 1) * baseFixed);
    none *= 1 - c.prob;
  }
  return v;
}
const AACI_MAIN_GUN = (stype) => ([STYPE.BB, STYPE.FBB, STYPE.BBV, STYPE.XBB].includes(stype) ? ETYPE.LARGE_GUN
  : [STYPE.CA, STYPE.CAV, STYPE.CL, STYPE.CT, STYPE.CLT].includes(stype) ? ETYPE.MEDIUM_GUN
    : [STYPE.DD, STYPE.DE].includes(stype) ? ETYPE.SMALL_GUN : null);
// Cost of giving up item e at position p (tiers; the fraction orders items of a tier by their generic value). mainRank: Map
// item -> 0 / 1 for the ship's best / second main gun of its main-gun family.
function aaciReplaceCost(ship, e, p, mainRank, opts = {}) {
  if (!e) return 0;
  if (stage3SlotClass(e) == null) return Infinity;
  const frac = Math.max(0, Math.min(0.99, genericKindScore(ship, e) / 2000));
  const r = mainRank.get(e);
  if (r === 0) return 5 + frac;
  if (r === 1) return 4 + frac;
  const isAir = PLANE_STAT.has(e.type2) || SEAPLANE_TYPES.has(e.type2) || e.type2 === ETYPE.AUTOGYRO;
  if (isAir && p !== 'ex' && ((ship.slotPlanes || [])[p] || 0) > 0) return ([STYPE.CV, STYPE.CVL, STYPE.CVB].includes(ship.stype) ? 6 : 3) + frac;
  if (e.type2 === ETYPE.TORPEDO && [STYPE.DD, STYPE.DE, STYPE.CL, STYPE.CT, STYPE.CLT].includes(ship.stype)) return 3 + frac;
  if (opts.antiSub && isAswItem(e)) return 4 + frac;
  if (e.type2 === ETYPE.MIDGET_SUB) return 3 + frac;
  return 1 + frac;
}
// opts: held (main-slot tokens, null = empty), ex (ex token or null), exOpen (the ex slot may take a kit piece), free (free
// tokens), itemOf (token -> item; default identity), canSlot(item, k | 'ex'), others (candidate lists of the other fleet ships,
// in fleet order, with this ship at opts.selfPos -- default: appended last), antiSub, baseFixed, maxCands (per predicate, 6),
// protect(item, pos) (true = never given up, e.g. LoS items on a LoS-gated route; it may still be kept as a kit piece).
// Returns [{ id, prio, gain, value, cost, main, ex, changes: [{ pos, from, to }], kept: [{ pos, pred }], placed: [{ pos, pred }] }]
// (main / ex = the ship's tokens with the kit applied), gain descending (ties: lower cost, lower kind id); gain <= 0 dropped.
function aaciKitsFor(ship, opts = {}) {
  const itemOf = opts.itemOf || ((x) => x);
  const held = (opts.held || []).slice();
  const exTok = opts.ex != null ? opts.ex : null;
  const canSlot = opts.canSlot || (() => true);
  const free = opts.free || [];
  const maxC = opts.maxCands || 6;
  const others = opts.others || [];
  const selfPos = opts.selfPos != null ? opts.selfPos : others.length;
  const base = opts.baseFixed != null ? opts.baseFixed : AACI_BASE_FIXED;
  const fleetVal = (L) => { const lists = others.slice(); lists.splice(selfPos, 0, L); return aaciFleetValue(lists, base); };
  const heldItems = held.map((t) => (t != null ? itemOf(t) : null));
  const exItem = exTok != null ? itemOf(exTok) : null;
  const v0 = fleetVal(aaciListOf(ship, heldItems, exItem));
  const positions = held.map((_, k) => k);
  if (opts.exOpen) positions.push('ex');
  const curOf = (p) => (p === 'ex' ? exTok : held[p]);
  const mainT = AACI_MAIN_GUN(ship.stype);
  const mainRank = new Map();
  if (mainT != null) {
    heldItems.map((e, k) => ({ e, k })).filter((x) => x.e && x.e.type2 === mainT)
      .sort((a, b) => genericKindScore(ship, b.e) - genericKindScore(ship, a.e) || a.k - b.k)
      .slice(0, 2).forEach((x, r) => mainRank.set(x.e, r));
  }
  const cost = new Map(positions.map((p) => {
    const e = curOf(p) != null ? itemOf(curOf(p)) : null;
    return [p, e && opts.protect && opts.protect(e, p) ? Infinity : aaciReplaceCost(ship, e, p, mainRank, opts)];
  }));
  const restricted = hasSlotRestrictions(ship);
  const objKeys = new Map();
  const tokKey = (t) => (t == null ? '_' : typeof t !== 'object' ? String(t)
    : (objKeys.has(t) ? objKeys.get(t) : (objKeys.set(t, `o${objKeys.size}`), objKeys.get(t))));
  const posKey = (p) => (p === 'ex' ? 'ex' : restricted ? `m${p}` : 'm');
  const probe = { isEnemy: false, masterId: ship.masterId || 0, ctype: ship.ctype || 0 };
  const out = [];
  const seen = new Set();
  for (const row of AACI.AACI_TABLE) {
    if (!AACI.isAaciShipEligible(probe, row)) continue;
    for (const plan of row.equip) {
      const fs = plan.map(aaciPred);
      if (fs.length > positions.length) continue;
      // free candidates per predicate (best generic value first; identical items -- same id / star level -- at most as many
      // as the plan has predicates)
      const cands = fs.map((f) => {
        const seenSig = new Map();
        return free.filter((t) => f(itemOf(t))).map((t) => ({ t, e: itemOf(t), v: genericKindScore(ship, itemOf(t)) }))
          .sort((a, b) => b.v - a.v)
          .filter((x) => { const k = `${x.e.id}|${x.e.lv || 0}|${x.e.alv || 0}`; const n = seenSig.get(k) || 0; seenSig.set(k, n + 1); return n < fs.length; })
          .slice(0, maxC);
      });
      let best = null;
      const usedPos = new Set();
      const keepAt = []; // [k, p]
      const repAt = []; // [k, p]
      // leaf: distinct free items for the replaced predicates (max total generic value)
      const fillLeaf = () => {
        let bestV = -Infinity, bestPick = null;
        const pick = [];
        const taken = new Set();
        const rec = (i, v) => {
          if (i === repAt.length) { if (v > bestV) { bestV = v; bestPick = pick.slice(); } return; }
          const [k, p] = repAt[i];
          for (const c of cands[k]) {
            if (taken.has(c.t) || !canSlot(c.e, p)) continue;
            taken.add(c.t); pick.push(c);
            rec(i + 1, v + c.v);
            taken.delete(c.t); pick.pop();
          }
        };
        rec(0, 0);
        return bestPick ? { pick: bestPick, v: bestV } : null;
      };
      const rec = (k, c) => {
        if (best && c > best.cost + 1e-9) return;
        if (k === fs.length) {
          const leaf = fillLeaf();
          if (!leaf) return;
          if (!best || c < best.cost - 1e-9 || leaf.v > best.v) best = { cost: c, v: leaf.v, keep: keepAt.slice(), rep: repAt.map(([kk, p], i) => [kk, p, leaf.pick[i]]) };
          return;
        }
        for (const p of positions) {
          if (usedPos.has(p)) continue;
          const t = curOf(p);
          if (t != null && fs[k](itemOf(t))) {
            usedPos.add(p); keepAt.push([k, p]);
            rec(k + 1, c);
            usedPos.delete(p); keepAt.pop();
          }
        }
        const triedKeys = new Set();
        for (const p of positions) {
          if (usedPos.has(p)) continue;
          const cp = cost.get(p);
          if (!Number.isFinite(cp)) continue;
          const t = curOf(p);
          const key = `${posKey(p)}|${tokKey(t)}`;
          if (t == null && triedKeys.has(key)) continue; // (empty positions of one kind are interchangeable)
          triedKeys.add(key);
          if (!cands[k].some((x) => canSlot(x.e, p))) continue;
          usedPos.add(p); repAt.push([k, p]);
          rec(k + 1, c + cp + 1e-6);
          usedPos.delete(p); repAt.pop();
        }
      };
      rec(0, 0);
      if (!best || !best.rep.length) continue; // (nothing to add: the ship already has this kind)
      const main = held.slice();
      let ex = exTok;
      const changes = [];
      for (const [, p, x] of best.rep) {
        changes.push({ pos: p, from: curOf(p), to: x.t });
        if (p === 'ex') ex = x.t; else main[p] = x.t;
      }
      // the ship keeps its role: a kit never leaves a gun ship without a main gun of its family (a battleship with #7 / #8 in
      // place of both 35.6cm; a destroyer's high-angle guns are main guns of its family and count)
      if (mainRank.size && !main.some((t) => t != null && itemOf(t).type2 === mainT)) continue;
      const sig = `${main.map(tokKey).join(',')}|${tokKey(ex)}`;
      if (seen.has(sig)) continue;
      seen.add(sig);
      const list = aaciListOf(ship, main.map((t) => (t != null ? itemOf(t) : null)), ex != null ? itemOf(ex) : null);
      if (!list.some((x) => x.id === row.id)) continue; // (defensive: the engine's matching must agree)
      const value = fleetVal(list);
      const gain = value - v0;
      if (!(gain > 1e-9)) continue;
      out.push({ id: row.id, prio: row.prio, gain, value, cost: best.cost, main, ex, changes,
        kept: best.keep.map(([kk, p]) => ({ pos: p, pred: plan[kk] })), placed: best.rep.map(([kk, p]) => ({ pos: p, pred: plan[kk] })) });
    }
  }
  out.sort((a, b) => b.gain - a.gain || a.cost - b.cost || a.id - b.id);
  return out;
}

// ---- §92 B (geminireview3 §92-5): fleet air of the non-carriers ----------------------------------------------------------------
// The engine counts every ship's fighters, seaplane fighters and bombers in the air battle (combat.js calcFleetAirPower sums
// calcSlotAirPower over every ship and slot; isFighter includes SEAPLANE_FIGHTER), and the air state is a step function of that
// sum (AS+ >= 3E, AS >= 1.5E, AP > 2/3 E, AD > 1/3 E -- combat.js getAirState); artillery spotting and the 伊勢型改二 cut-ins
// fire at AS / AS+ only (combat.js doDayShellAttack). A spare plane slot of a non-carrier never took a fighter (the role greedy
// gives a BBV / CAV seaplanes, the fifth-slot filler seaplanes, no Stage 3 category a day fighter) and a seaplane fighter lost
// every per-slot comparison (seaplaneValue values it at its slot air power -- linear, so a line it carries the fleet across is
// invisible). These helpers fill the fleet's spare plane rows up to a line instead; seaplaneValue is left as it is.
const FA_NIGHT_AUX_T2 = new Set([ETYPE.SEARCHLIGHT, ETYPE.LARGE_SEARCHLIGHT, ETYPE.STAR_SHELL, ETYPE.LOOKOUT]);
const FA_DEEP_T2 = new Set([ETYPE.AP_SHELL, ETYPE.TYPE3_SHELL, ETYPE.MIDGET_SUB]);
const FA_CARRIER_STYPES = new Set([STYPE.CV, STYPE.CVL, STYPE.CVB]);
const FA_COST = Object.freeze({ empty: 0, filler: 2, radar: 6, plane: 10, deep: 60 }); // (polish solve: cvAttackValue units)
const isFleetAirDayFighter = (e) => !!e && e.type2 === ETYPE.FIGHTER && !['NF', 'NTB', 'NDB'].includes(nightPlaneKind(e));
// Night fighters (§92 KCNav follow-up, 2026-12-17): they count fully for day air power (KCNav fleet air battles) and players put
// them in these slots (3.2 % of the non-carrier fighter slots) -> candidates too, taken only where no day fighter / seaplane
// fighter raises the slot (fleetAirFill), so a night carrier's spare night fighters stay last in line.
const isFleetAirNightFighter = (e) => !!e && e.type2 === ETYPE.FIGHTER && nightPlaneKind(e) === 'NF';
const isFleetAirCarrierFighter = (e) => isFleetAirDayFighter(e) || isFleetAirNightFighter(e);
const isFleetAirFighter = (e) => isFleetAirCarrierFighter(e) || (!!e && e.type2 === ETYPE.SEAPLANE_FIGHTER);
// a non-carrier able to carry a day fighter (伊勢改二 / 日向改二 / a fighter-capable LHA; real hulls only -- a synthetic stype-only test
// ship without masterId stays out) from items (any of them)
function fleetAirHull(ship, items) {
  if (!ship || FA_CARRIER_STYPES.has(ship.stype) || !ship.masterId || !(ship.slotPlanes || []).some((p) => p > 0)) return false;
  for (const e of items || []) if (isFleetAirCarrierFighter(e) && canEquipInSlot(ship, e)) return true;
  return false;
}
// The spare plane rows of a non-carrier: tokens = its main slots (itemOf(token) -> item). Core (never displaced): main guns, the
// spotting seaplane (the recon / seaplane bomber in the largest plane slot of a hull holding a main gun), AP / type 3 shell and
// midget sub (opts.deep: rows of tier 1), route / TP / damage-control gear, radars when opts.routeRadars, anti-sub gear with
// opts.antiSub, night auxiliaries, opts.kit (Set of tokens: an AACI kit), the 伊勢型改二 cut-in pair with opts.iseKeep (it fires at
// AS only), jets / night planes / carrier recon. Core non-aircraft items in plane slots move to the smallest plane slot they
// are legal in that holds no core item (canEquipInSlot both ways; the item there moves up) -- 伊勢改二 [g, g, 瑞雲(22), AP(22),
// 32号(9)] -> [g, g, 瑞雲, 32号(22), AP(9)]. Returns { arranged (tokens), rows: [{ k, n, cur (token | null), tier, cost, ftr }] }
// (ftr: the row already holds a fighter / seaplane fighter).
function fleetAirRows(ship, tokens, itemOf = (x) => x, opts = {}) {
  const n = (k) => ((ship.slotPlanes || [])[k] || 0);
  const arr = tokens.slice();
  const it = (k) => (arr[k] != null ? itemOf(arr[k]) : null);
  const canSlot = opts.canSlot || ((e, k) => canEquipInSlot(ship, e, k));
  const hasGun = arr.some((t, k) => { const e = it(k); return !!e && MAIN_GUN_T2.has(e.type2); });
  let iseSet = null;
  if (opts.iseKeep) {
    const SA = require('../rules/specialAttacks');
    const st = SA.getIseDayCISetup({ masterId: ship.masterId, planes: (ship.slotPlanes || []).slice(), equips: arr.map((t) => (t != null ? itemOf(t) : null)) });
    if (st) iseSet = new Set([...(st.zuiun ? SA.ZUIUN_IDS : []), ...(st.suisei ? SA.SUISEI634_IDS : [])]);
  }
  let spotK = -1;
  if (hasGun) arr.forEach((t, k) => { const e = it(k); if (e && (e.type2 === ETYPE.SEAPLANE_RECON || e.type2 === ETYPE.SEAPLANE_BOMBER) && !isNightRecon(e) && n(k) > 0 && (spotK < 0 || n(k) > n(spotK))) spotK = k; });
  // class of a slot's item: 'core' | 'deep' | 'ftr' | 'plane' | 'radar' | 'filler' | 'empty'
  const classOf = (k) => {
    const e = it(k);
    if (!e) return 'empty';
    if (opts.kit && opts.kit.has(arr[k])) return 'core';
    if (MAIN_GUN_T2.has(e.type2)) return 'core';
    if (isFleetAirFighter(e)) return 'ftr';
    if (iseSet && iseSet.has(e.id) && n(k) > 0) return 'core';
    if (e.type2 === ETYPE.SEAPLANE_RECON || e.type2 === ETYPE.SEAPLANE_BOMBER) {
      if (isNightRecon(e)) return 'core';
      if (k === spotK) return 'core';
      return hasGun ? 'plane' : 'deep'; // (a tender's seaplanes are her attack / LoS, not a spare row)
    }
    if (e.type2 === ETYPE.DIVE_BOMBER || e.type2 === ETYPE.TORP_BOMBER) return ['NF', 'NTB', 'NDB'].includes(nightPlaneKind(e)) ? 'core' : 'plane';
    if (FA_DEEP_T2.has(e.type2)) return 'deep';
    if (RADAR_T2.has(e.type2)) return opts.routeRadars ? 'core' : 'radar';
    if (routeLockClass(e) || TR.isTpItem(e) || isDamconItem(e)) return 'core';
    if (FA_NIGHT_AUX_T2.has(e.type2)) return 'core';
    if (isAswItem(e) || e.type2 === ETYPE.AUTOGYRO || e.type2 === ETYPE.ASW_PATROL) return opts.antiSub ? 'core' : 'filler';
    if (e.type2 === ETYPE.AA_GUN || e.type2 === ETYPE.AAFD || e.type2 === ETYPE.SECONDARY_GUN || e.type2 === ETYPE.BULGE_M || e.type2 === ETYPE.BULGE_L) return 'filler';
    if (isAuxAircraft(e) || e.type2 === ETYPE.CARRIER_RECON || e.type2 === ETYPE.CARRIER_RECON_2 || e.type2 === ETYPE.JET_FIGHTER || e.type2 === ETYPE.JET_FIGHTER_BOMBER) return 'core';
    return 'filler';
  };
  const fixedCls = (c) => c === 'core' || c === 'deep';
  // canonical arrangement: the core / deep non-aircraft items of plane slots, largest slot first, into the smallest plane slot
  // (fewer planes) holding nothing core
  const movers = arr.map((t, k) => k).filter((k) => { const e = it(k); return e && n(k) > 0 && fixedCls(classOf(k)) && !MAIN_GUN_T2.has(e.type2) && !isAuxAircraft(e) && !PLANE_STAT.has(e.type2); })
    .sort((a, b) => n(b) - n(a) || a - b);
  for (const k of movers) {
    const e = it(k);
    let j = -1;
    for (let i = 0; i < arr.length; i++) {
      if (i === k || n(i) >= n(k) || fixedCls(classOf(i)) || classOf(i) === 'ftr' || (it(i) && MAIN_GUN_T2.has(it(i).type2))) continue;
      if (!canSlot(e, i) || (it(i) && !canSlot(it(i), k))) continue;
      if (j < 0 || n(i) < n(j)) j = i;
    }
    if (j >= 0) { const t = arr[k]; arr[k] = arr[j]; arr[j] = t; }
  }
  const rows = [];
  arr.forEach((t, k) => {
    if (!(n(k) > 0)) return;
    const c = classOf(k);
    if (c === 'core') return;
    if (c === 'deep' && !opts.deep) return;
    const tier = c === 'deep' ? 1 : 0;
    const cost = c === 'empty' || c === 'ftr' ? FA_COST.empty : c === 'filler' ? FA_COST.filler : c === 'radar' ? FA_COST.radar : c === 'plane' ? FA_COST.plane : FA_COST.deep;
    rows.push({ k, n: n(k), cur: t != null ? t : null, tier, cost, ftr: c === 'ftr' });
  });
  return { arranged: arr, rows };
}
// Greedy fleet air fill (autoEquipFleet / the single-ship re-equip / the polish): ships = [{ si, ship, arranged, rows }] (rows of
// fleetAirRows; ftr rows are skipped), free = tokens of free fighters, base = the fleet's air power now (calcSlotAirPower sums),
// lines = [{ tag, T }] top-down: the first line reachable wins (a line already met: no placement). Rows: tier, then cost, then the
// most planes; each takes the free fighter with the most slot air power it may carry (opts.allow(ship, e, k)), when that adds air
// power; opts.losOk(placements) false undoes a placement (the row is skipped). opts.bestEffort: the (single) line filled as far as
// the rows go. Returns { line, ap, placements: [{ si, k, token, cur }] } or null (no line reachable).
function fleetAirFill(ships, free, base, lines, itemOf = (x) => x, opts = {}) {
  const val = (e, n) => (e ? calcSlotAirPower(e, n, false) : 0);
  const order = [];
  for (const sh of ships) for (const r of sh.rows) if (!r.ftr) order.push({ sh, r });
  order.sort((a, b) => a.r.tier - b.r.tier || a.r.cost - b.r.cost || b.r.n - a.r.n || a.sh.si - b.sh.si || a.r.k - b.r.k);
  const allow = opts.allow || ((ship, e, k) => canEquipInSlot(ship, e, k));
  const tryLine = (T) => {
    const taken = new Set();
    const placements = [];
    let ap = base;
    for (const { sh, r } of order) {
      if (ap >= T) break;
      const curV = r.cur != null ? val(itemOf(r.cur), r.n) : 0;
      let best = -1, bestV = -1;
      // day fighters / seaplane fighters first; a night fighter only where none of them raises the slot
      for (const nightPass of [false, true]) {
        if (best >= 0 && bestV > curV) break;
        best = -1; bestV = -1;
        free.forEach((t, i) => {
          if (taken.has(i)) return;
          const e = itemOf(t);
          if (!isFleetAirFighter(e) || isFleetAirNightFighter(e) !== nightPass || !allow(sh.ship, e, r.k)) return;
          const v = val(e, r.n);
          if (v > bestV) { bestV = v; best = i; }
        });
      }
      if (best < 0 || !(bestV > curV)) continue;
      placements.push({ si: sh.si, k: r.k, token: free[best], cur: r.cur });
      if (opts.losOk && !opts.losOk(placements)) { placements.pop(); continue; }
      taken.add(best);
      ap += bestV - curV;
    }
    return { ap, placements };
  };
  for (const L of lines) {
    if (!(L.T > 0)) continue;
    if (base >= L.T) return { line: L.tag, ap: base, placements: [] };
    const got = tryLine(L.T);
    if (got.ap >= L.T || opts.bestEffort) return { line: L.tag, ap: got.ap, placements: got.placements, short: got.ap < L.T };
  }
  return null;
}

module.exports = {
  indexSearchPool, legalPoolIds,
  lookoutDuplicate, // geminireview3 §96-1
  aaciKitsFor, aaciFleetValue, aaciListOf, aaciPred, AACI_BASE_FIXED, // Wave 52
  hungarianMin, optimalAssignment, stage3SlotClass, genericKindScore, reassignCandidateByKind,
  roleComponents, polishAssignment, solveAssignment, changeAccepted, equipFamily, routeLockClass, seaplaneValue, commonValue, // Wave 42
  mapSeaCtx, fleetSeaCtx, seaplaneSlotIdx, sideSlotIdx, trailingSlotOrder, contactTrigOf, contactCoverFn, stage3MergeClass, SEAPLANE_TYPES, SPB_ASW_STYPES, // Wave 42
  AUX_FALLBACK_STYPES, auxFallbackAllowed, auxFallbackScore, // Wave 41
  auxLoadout, auxAswPlaneOk, anchorageRepairNote, innateRepairFacilities, // Wave 42
  rangeGuard, auxSlotRangeGuardOf, auxModeLoadout, AUX_MODES, AUX_RANGE_MODES, // Wave 65 (65b: AUX_RANGE_MODES)
  oaswRule, oaswAssignment, oaswCount, isAswItem, isSonarItem, ASW_ROLE_STYPES, OASW_NODE_BUDGET, OASW_TUPLE_BUDGET, // Wave 39 (budgets: Wave 48 tests)
  PLANE_STAT, planeSlotValue, planeAggregateGuard, lbasReservedIds, carrierStrikePlan,
  SUB_STYPES, SUB_MODES, SSV_PROFILES, subLoadout, isMidgetSub, isLateSubTorp, isSubRadar, isAmpTank, // Wave 46
  planePermutation, planeGroups, permuteCandidatePlanes, PLANE_FTR_CLS, nightPlaneSlotValue, planeValueOf, permutationOpts, // Wave 49
  slotMatchOk, slotsFitWith, slotsFitAdd, legalizeSlots, fillEmptySlots, // Wave 51
  FIFTH_SLOT_STYPES, // Wave 88
  DA_CRUISER_STYPES, // Wave 106
  keepDACtx, // (§101-1)
  NOAP_IDS, INTRINSIC_NIGHT_CARRIER_IDS, nightCapable, nightPlaneGain, // (geminireview3 §102-3)
  FORCED_ASW_MIXED, // Wave 90
  BOSS_SUB_LOSS, // Wave 91
  BOSS_SUB_LOSS_OBJECTIVES, bossSubLossFor, // Wave 92
  exSlotOpened, isDamconItem, exItemAllowed, exSlotScore, exItemInert, enemyHasAircraft, EX_LIVE_MIN, EX_KEEP_FRAC, exStarValue, pickExItem, samePortItem, exPickScore, EX_PORT_KEEP, // Wave 35
  TORP_SQD_STYPES, // §92-7
  planTpPlacements, tpPrefRank, // Wave 61 (transport gauges)
  fleetAirHull, fleetAirRows, fleetAirFill, isFleetAirFighter, isFleetAirDayFighter, isFleetAirNightFighter, isFleetAirCarrierFighter, FA_COST, // §92 B (fleet air of the non-carriers)
};
