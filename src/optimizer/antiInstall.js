'use strict';

// §92 C (geminireview3 §92-6): anti-installation gear by the engine's own value.
//
// The legacy picker (optimizer.js isAntiInstallGear / antiInstallGearScore) ranks items by one static score (T3 520, 89式 450,
// WG42 430, 四式 370, 特二式 360 ...) and hands them out one slot at a time: a ship with three free slots takes three copies of the
// best-scored kind (夕張改二特 89式 x3), Ka-Mi is never taken while a tank / WG42 / rocket is free, and no destroyer loadout without
// a main gun exists. The engine (combat.js applyAntiInstallPreCap 2436-2643, calcDepotPostCapMult 2647-2700) keeps every family
// apart -- WG42 / 四式 / 迫撃砲 each with its own pair factor and flat B1, the landing-craft groups a / b / c1 / c1* / c2 / c3 / d / e,
// Ka-Mi f, the per-item A2 chain, the A3 synergy, the depot post-cap table C -- so the marginal worth of an item depends on what
// the ship already holds and on the target's subtype. This module values a ship + loadout with those very functions (no table of
// its own) against the installations of the map and picks the best multiset for a ship's anti-installation slots.
//
// Value of a ship + loadout (aiValue): per installation target t (installTargets: every node's installation enemies, engine clones
// -- installType / armor / HP from cloneShipForSortie(enemy, true), combat.js 667-689; weight = comp share x (boss node: flagship
// 2, escort 1; other nodes 0.5)):
//   day   = sum over the engagements (constants ENGAGEMENTS) p_e x E_D[max(0, floor(floor(applyCap(pre x form x mod_e, 220)) x C) - D)]
//           pre = applyAntiInstallPreCap(baseFp + eqFp + improvement + 5, atk, t, false) (combat.js 2883-2884, non-carrier day
//           shelling), C = calcDepotPostCapMult(atk) against a depot (combat.js 3009 / 3041), D = 0.7A + 0.6k, k = 0..A-1 (the
//           engine's defense roll, applyDamage 1329), exact mean over k;
//   night = hits x E_D[max(0, floor(floor(applyCap(preN x mult, 360)) x C) - D)] on boss nodes only, preN = applyAntiInstallPreCap
//           (baseFp + eqFp + improvement, atk, t, true) (combat.js 3621; torpedo stat added only vs 'northern'), (mult, hits) from
//           classifyNightAttack(main guns, secondary guns, 0) -- torpedoes count as absent against installations (combat.js 3581);
//           DA 1.2 x 2, single 1.0 x 1, a cut-in its NIGHT_GENERIC_ATTACKS multiplier (its trigger rate ignored);
//   v += w_t / hp_t x (day + night).
// Approximations (documented, the same for every loadout of one ship): the night improvement uses the day improvement
// (calcShellingImprovFp), no fit bonus, no night contact, no hit / crit rates, no scratch damage (a scratch never sinks an
// installation: a modelling choice, not an engine claim).
//
// Gating (pickerMode): constraints / profile .antiInstallPicker 'engine' | 'legacy' | 'auto' (default). 'auto' = the engine picker
// when the pool holds an anti-installation item beyond the four basic kinds every benchmark port holds (大発動艇 68, 四式20cm対地噴進砲
// 348, 二式12cm迫撃砲改 346, 三式弾 type2 18): on those ports the legacy order was tuned and the main search path stays bit for bit.
// pre84 sets 'legacy'.

const { STYPE, ETYPE, ENGAGEMENTS, FORMATIONS, CAPS, DAIHATSU_TANK_IDS, DAIHATSU_C1_EXTRA_IDS, DAIHATSU_C2_IDS, DAIHATSU_C3_IDS,
  DAIHATSU_D_IDS, DAIHATSU_11TH_REG_ID, DAIHATSU_AB_BOAT_ID, DAIHATSU_ARMED_ID, AMP_TANK_IDS } = require('../rules/constants');
const C = require('../rules/combat');
const { filterNodeComps } = require('../sim/sortie');
const { ENEMIES } = require('../data/maps');
const { canEquipInSlot, canEquipMaster } = require('../data/portLoader');

// (lazy: optimizer.js requires this module; its predicate / static score are read at the first call, after every module is loaded)
let legacyMod = null;
const legacy = () => legacyMod || (legacyMod = require('./optimizer'));
const isAiItem = (e) => !!e && legacy().isAntiInstallGear(e);
const legacyScore = (e) => legacy().antiInstallGearScore(e);

// ---- the gate ----
const AI_BASIC_IDS = new Set([68, 348, 346]); // (+ any 三式弾, type2 18: the kinds the legacy score was tuned on)
const isEngineTriggerItem = (e) => isAiItem(e) && e.type2 !== ETYPE.TYPE3_SHELL && !AI_BASIC_IDS.has(e.id);
// groups c / d / e / f + the A2 items (not 68 / 193): the scarce multiplicative items (tie-break, shipScore term)
const AI_CAP_IDS = new Set([...DAIHATSU_TANK_IDS, ...DAIHATSU_C1_EXTRA_IDS, ...DAIHATSU_C2_IDS, ...DAIHATSU_C3_IDS, ...DAIHATSU_D_IDS,
  DAIHATSU_11TH_REG_ID, DAIHATSU_AB_BOAT_ID, DAIHATSU_ARMED_ID, ...AMP_TANK_IDS]);
const isAiCapItem = (e) => !!e && AI_CAP_IDS.has(e.id);
const triggerMemo = new WeakMap(); // pool array -> { n, v }
function poolHasTrigger(pool) {
  if (!Array.isArray(pool)) return false;
  const m = triggerMemo.get(pool);
  if (m && m.n === pool.length) return m.v;
  const v = pool.some((e) => e && isEngineTriggerItem(e));
  triggerMemo.set(pool, { n: pool.length, v });
  return v;
}
// 'engine' | 'legacy'
function pickerMode(pool, opts) {
  const m = opts && opts.antiInstallPicker;
  if (m === 'engine' || m === 'legacy') return m;
  return poolHasTrigger(pool) ? 'engine' : 'legacy';
}

// ---- targets ----
const targetMemo = new WeakMap(); // mapDef -> Map(key -> { list, sig })
// The installation enemies of the map (nodes: only these node keys, e.g. a reach run's target paths). Returns { list: [{ type,
// armor, hp, w, boss }], sig } -- list empty when the map has none.
function installTargets(mapDef, opts = {}) {
  const hq = opts.hqLevel != null ? opts.hqLevel : 120;
  const phase = opts.gaugePhase || 'all';
  const left = opts.gaugeLeft != null ? opts.gaugeLeft : null;
  const nodes = Array.isArray(opts.nodes) && opts.nodes.length ? opts.nodes.slice().sort() : null;
  const key = `${hq}|${phase}|${left}|${nodes ? nodes.join(',') : '*'}`;
  let byKey = targetMemo.get(mapDef);
  if (!byKey) { byKey = new Map(); targetMemo.set(mapDef, byKey); }
  if (byKey.has(key)) return byKey.get(key);
  const raw = [];
  for (const [nk, node] of Object.entries((mapDef && mapDef.nodes) || {})) {
    if (!node || !node.comps || !node.comps.length || (nodes && !nodes.includes(nk))) continue;
    const boss = node.type === 'boss';
    const comps = filterNodeComps(node.comps, hq, phase, left != null ? { gaugeLeft: left } : {});
    let tw = 0;
    for (const c of comps) tw += c.weight != null ? Number(c.weight) || 0 : 1;
    if (!(tw > 0)) continue;
    for (const c of comps) {
      const cw = (c.weight != null ? Number(c.weight) || 0 : 1) / tw;
      if (!(cw > 0)) continue;
      (c.ships || []).forEach((id, i) => {
        const en = ENEMIES[id];
        if (!en || !en.isInstallation) return;
        const cl = C.cloneShipForSortie({ ...en, masterId: +id }, true);
        // heavy: the AP shell's passive post-cap bonus applies (combat.js AP_HEAVY_TARGET_STYPES; §92 KCNav follow-up: confirmed on
        // installations, LR 1658~6805)
        raw.push({ type: cl.installType || 'soft', armor: cl.armor, hp: cl.maxHp, w: cw * (boss ? (i === 0 ? 2 : 1) : 0.5), boss, heavy: C.AP_HEAVY_TARGET_STYPES.has(cl.stype) });
      });
    }
  }
  const merged = new Map();
  for (const t of raw) {
    const k = `${t.type}|${t.armor}|${t.hp}|${t.boss ? 1 : 0}|${t.heavy ? 1 : 0}`;
    if (merged.has(k)) merged.get(k).w += t.w; else merged.set(k, { ...t });
  }
  const list = [...merged.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)).map(([, t]) => t);
  const res = { list, sig: list.map((t) => `${t.type}/${t.armor}/${t.hp}/${t.boss ? 'B' : ''}${t.heavy ? 'H' : ''}/${t.w.toFixed(6)}`).join(';') };
  byKey.set(key, res);
  return res;
}

// ---- value ----
// E over the engine's defense roll (applyDamage: D = 0.7A + 0.6 randInt(0, A-1)) of max(0, floor(P - D))
function expPen(P, A) {
  const a = Math.max(1, Math.floor(A));
  const d0 = 0.7 * a;
  let s = 0;
  for (let k = 0; k < a; k++) {
    const x = Math.floor(P - (d0 + 0.6 * k));
    if (x <= 0) break; // (decreasing in k)
    s += x;
  }
  return s / a;
}
const isMainGun = (e) => e.type2 === ETYPE.SMALL_GUN || e.type2 === ETYPE.MEDIUM_GUN || e.type2 === ETYPE.LARGE_GUN;
const itemKey = (e) => (e ? `${e.id}.${e.lv || 0}` : '_');
const shipKey = (s) => `${s.rosterId || 0}.${s.masterId || 0}.${s.baseFp != null ? s.baseFp : ''}.${s.baseTorp != null ? s.baseTorp : ''}.${s.stype || 0}`;
const valueMemo = new Map();
const VALUE_MEMO_MAX = 200000;
let valueCalls = 0;
// mainItems: the ship's main-slot items (null = empty); exItem: her ex-slot item (or null); form: formation id (shell modifier)
function aiValue(ship, mainItems, exItem, targets, form = 1) {
  const list = targets && targets.list ? targets.list : [];
  if (!list.length) return 0;
  // (the items' order does not matter, except that a dive bomber counts only in a slot with planes: combat.js applyAntiInstallPreCap)
  const bombers = mainItems.reduce((n, e, i) => n + (e && e.type2 === ETYPE.DIVE_BOMBER && (ship.slotPlanes || [])[i] > 0 ? 1 : 0), 0);
  const key = `${shipKey(ship)}|${mainItems.map(itemKey).filter((k) => k !== '_').sort().join(',')}|${bombers}|${itemKey(exItem)}|${targets.sig}|${form}`;
  const hit = valueMemo.get(key);
  if (hit !== undefined) return hit;
  valueCalls++;
  const atk = C.cloneShipForSortie({ ...ship, equips: mainItems.slice(), exEquip: exItem || null }, false);
  const imp = C.calcShellingImprovFp(atk);
  const impN = C.calcNightImprovFp(atk, true); // (§92 KCNav follow-up: the night term's own improvement -- it used the day one)
  const fm = (FORMATIONS[form] || FORMATIONS[1]).shell;
  const mainCnt = atk.equips.filter(isMainGun).length;
  const secCnt = atk.equips.filter((e) => e.type2 === ETYPE.SECONDARY_GUN).length;
  const apCnt = atk.equips.filter((e) => e.type2 === ETYPE.AP_SHELL).length;
  const radarCnt = atk.equips.filter((e) => e.type2 === ETYPE.SMALL_RADAR || e.type2 === ETYPE.LARGE_RADAR || e.type2 === ETYPE.LARGE_RADAR_2).length;
  const na = C.classifyNightAttack(mainCnt, secCnt, 0); // (torpedoes count as absent against installations, combat.js 3581)
  const nightSpec = na === 'SINGLE' ? { mult: 1, hits: 1 } : C.NIGHT_GENERIC_ATTACKS[na] || { mult: 1, hits: 1 };
  const isSubShip = atk.stype === STYPE.SS || atk.stype === STYPE.SSV;
  let v = 0;
  for (const t of list) {
    const tgt = { isInstallation: true, installType: t.type };
    const post = t.type === 'depot' ? C.calcDepotPostCapMult(atk) : 1;
    const pre = C.applyAntiInstallPreCap(atk.baseFp + atk.eqFp + imp + 5, atk, tgt, false);
    // day: floor(cap) x the AP shell's passive bonus on heavy targets x depot post-cap, floored on heavy targets -- the engine's order
    // (combat.js day shelling; §92 KCNav follow-up: the AP bonus was left out)
    const apPow = C.apShellMods(!!t.heavy, mainCnt, secCnt, apCnt, radarCnt).pow;
    let day = 0;
    for (const e of ENGAGEMENTS) {
      let P = Math.floor(C.applyCap(pre * fm * e.mod, CAPS.DAY_SHELL)) * apPow * post;
      if (t.heavy) P = Math.floor(P);
      day += e.prob * expPen(P, t.armor);
    }
    let night = 0;
    if (t.boss && !isSubShip) {
      let preN = C.applyAntiInstallPreCap(atk.baseFp + atk.eqFp + impN, atk, tgt, true);
      if (t.type === 'northern') preN += (atk.baseTorp || 0) + (atk.eqTorp || 0);
      night = (nightSpec.hits || 1) * expPen(Math.floor(Math.floor(C.applyCap(preN * (nightSpec.mult || 1), CAPS.NIGHT)) * post), t.armor);
    }
    v += (t.w / Math.max(1, t.hp)) * (day + night);
  }
  if (valueMemo.size > VALUE_MEMO_MAX) valueMemo.clear();
  valueMemo.set(key, v);
  return v;
}

// ---- the picker ----
const PICK_MAX_KINDS = 10;
const PICK_EPS = 1e-9;
// Best multiset of anti-installation items for the slots `slots` of `ship`. arr: her main-slot items (the other slots already
// placed; whatever sits in `slots` is ignored); cands: the items she may take (free ones + her own), item objects; opts:
// { exItem, form, minGain (default 1e-3: a slot whose item adds less is returned empty -- the caller's non-anti-installation role
// fills it) }. Items of one (id, improvement) are one kind (at most |slots| copies each); the kinds are cut to the PICK_MAX_KINDS
// best by their value alone; every multiset is placed over the slots (canEquipInSlot) and valued (aiValue). Ties: fewer scarce
// items (AI_CAP_IDS -- left to the teammates), then the higher legacy static score sum, then the enumeration order (deterministic).
// Returns { picks: [item | null per slot of `slots`], v, base } or null when no candidate fits any slot.
function pickAntiInstallCombo(ship, arr, slots, cands, targets, opts = {}) {
  if (!slots.length || !targets || !targets.list || !targets.list.length) return null;
  const exItem = opts.exItem || null;
  const form = opts.form || 1;
  const minGain = opts.minGain != null ? opts.minGain : 1e-3;
  const baseArr = arr.slice();
  for (const k of slots) baseArr[k] = null;
  const val = (a) => aiValue(ship, a, exItem, targets, form);
  const base = val(baseArr);
  // kinds
  const byKey = new Map();
  for (const e of cands) {
    if (!e || !isAiItem(e)) continue;
    const k = itemKey(e);
    let g = byKey.get(k);
    if (!g) { g = { key: k, items: [], ok: slots.map((s) => canEquipInSlot(ship, e, s)) }; byKey.set(k, g); }
    if (g.items.length < slots.length && !g.items.includes(e)) g.items.push(e);
  }
  let kinds = [...byKey.values()].filter((g) => g.ok.some(Boolean));
  if (!kinds.length) return null;
  for (const g of kinds) {
    const j = g.ok.indexOf(true);
    const a = baseArr.slice();
    a[slots[j]] = g.items[0];
    g.single = val(a) - base;
  }
  kinds.sort((a, b) => b.single - a.single || legacyScore(b.items[0]) - legacyScore(a.items[0]) || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  kinds = kinds.slice(0, PICK_MAX_KINDS);
  const m = slots.length;
  // place a multiset (kind indices) over the slots: first permutation that fits (slot order)
  const place = (ms) => {
    const out = new Array(m).fill(-1);
    const usedSlot = new Array(m).fill(false);
    const rec = (i) => {
      if (i === ms.length) return true;
      const g = kinds[ms[i]];
      for (let j = 0; j < m; j++) {
        if (usedSlot[j] || !g.ok[j]) continue;
        usedSlot[j] = true; out[j] = i;
        if (rec(i + 1)) return true;
        usedSlot[j] = false; out[j] = -1;
      }
      return false;
    };
    return rec(0) ? out : null;
  };
  let best = null;
  const consider = (ms) => {
    const pos = place(ms);
    if (!pos) return;
    const cnt = new Map();
    const picks = pos.map((i) => {
      if (i < 0) return null;
      const g = ms[i];
      const c = cnt.get(g) || 0;
      cnt.set(g, c + 1);
      return kinds[g].items[c];
    });
    const a = baseArr.slice();
    slots.forEach((s, j) => { a[s] = picks[j]; });
    const v = val(a);
    const cap = picks.filter(isAiCapItem).length;
    const ls = picks.reduce((t, e) => t + (e ? legacyScore(e) : 0), 0);
    if (!best || v > best.v + PICK_EPS || (Math.abs(v - best.v) <= PICK_EPS && (cap < best.cap || (cap === best.cap && ls > best.ls)))) best = { v, picks, cap, ls };
  };
  // multisets of size min(m, available copies), non-decreasing kind index
  const total = kinds.reduce((t, g) => t + g.items.length, 0);
  const size = Math.min(m, total);
  const rec = (start, acc) => {
    if (acc.length === size) { consider(acc.slice()); return; }
    for (let i = start; i < kinds.length; i++) {
      const used = acc.filter((x) => x === i).length;
      if (used >= kinds[i].items.length) continue;
      acc.push(i); rec(i, acc); acc.pop();
    }
  };
  rec(0, []);
  // (no full multiset fits -- e.g. two slots, one hull-legal kind with one copy: smaller sizes)
  for (let sz = size - 1; !best && sz >= 1; sz--) {
    const rec2 = (start, acc) => {
      if (acc.length === sz) { consider(acc.slice()); return; }
      for (let i = start; i < kinds.length; i++) {
        const used = acc.filter((x) => x === i).length;
        if (used >= kinds[i].items.length) continue;
        acc.push(i); rec2(i, acc); acc.pop();
      }
    };
    rec2(0, []);
  }
  if (!best) return null;
  // minGain: drop the weakest item while it adds less than minGain
  const picks = best.picks.slice();
  for (;;) {
    const a = baseArr.slice();
    slots.forEach((s, j) => { a[s] = picks[j]; });
    const vAll = val(a);
    let worst = -1, wg = Infinity;
    picks.forEach((e, j) => {
      if (!e) return;
      const b = a.slice();
      b[slots[j]] = null;
      const g = vAll - val(b);
      if (g < wg) { wg = g; worst = j; }
    });
    if (worst < 0 || wg >= minGain) break;
    picks[worst] = null;
  }
  const a = baseArr.slice();
  slots.forEach((s, j) => { a[s] = picks[j]; });
  return { picks, v: val(a), base };
}

// Fleet re-distribution of the anti-installation items. entries: [{ ship, arr (main-slot items), slots (her anti-installation
// slot indices), exItem, form }] in fleet order; free: the free anti-installation items. (1) in fleet order each ship re-picks her
// slots from her own + the free items (what she gives up is free again); (2) one item exchanged between two ships while the
// fleet's summed value rises (at most 3 rounds, deterministic order). Returns { arrs: [new arr per entry], changed, v0, v }.
function fleetAntiInstallAssign(entries, free, targets, opts = {}) {
  const arrs = entries.map((x) => x.arr.slice());
  const val = (i) => aiValue(entries[i].ship, arrs[i], entries[i].exItem || null, targets, entries[i].form || opts.form || 1);
  const v0 = entries.reduce((t, _, i) => t + val(i), 0);
  let pool = free.slice();
  entries.forEach((x, i) => {
    if (!x.slots.length) return;
    const own = x.slots.map((k) => arrs[i][k]).filter(Boolean);
    const r = pickAntiInstallCombo(x.ship, arrs[i], x.slots, [...own, ...pool], targets, { exItem: x.exItem || null, form: x.form || opts.form || 1, minGain: opts.minGain != null ? opts.minGain : -Infinity });
    if (!r) return;
    const cur = val(i);
    if (!(r.v > cur + PICK_EPS)) return;
    const picked = new Set(r.picks.filter(Boolean));
    pool = [...pool.filter((e) => !picked.has(e)), ...own.filter((e) => !picked.has(e))];
    x.slots.forEach((k, j) => { arrs[i][k] = r.picks[j]; });
  });
  for (let round = 0; round < 3; round++) {
    let moved = false;
    for (let i = 0; i < entries.length; i++) {
      for (let j = i + 1; j < entries.length; j++) {
        const A = entries[i], B = entries[j];
        for (const a of A.slots) {
          for (const b of B.slots) {
            const ea = arrs[i][a], eb = arrs[j][b];
            if (!ea || !eb || itemKey(ea) === itemKey(eb)) continue;
            if (!canEquipInSlot(A.ship, eb, a) || !canEquipInSlot(B.ship, ea, b)) continue;
            const before = val(i) + val(j);
            arrs[i][a] = eb; arrs[j][b] = ea;
            if (val(i) + val(j) > before + PICK_EPS) { moved = true; continue; }
            arrs[i][a] = ea; arrs[j][b] = eb;
          }
        }
      }
    }
    if (!moved) break;
  }
  const v = entries.reduce((t, _, i) => t + val(i), 0);
  const changed = arrs.some((a, i) => a.some((e, k) => e !== entries[i].arr[k]));
  return { arrs, changed, v0, v };
}

// ---- Stage 1 ship score term (shipScore opts.aiCap) ----
// A destroyer / cruiser able to carry one of the pool's scarce multiplicative items (AI_CAP_IDS: tanks, amphibious tanks, ...)
// multiplies her firepower against the installation boss with it: + baseFp x AI_CAP_COEF (same form as the Wave 106 midget term).
const AI_CAP_COEF = 0.45;
const AI_CAP_STYPES = new Set([STYPE.DD, STYPE.CL, STYPE.CT, STYPE.CA, STYPE.CAV]);
const capMemo = new WeakMap(); // capItems array -> Map(masterId|stype -> bool)
function aiCapBonus(ship, capItems) {
  if (!ship || !AI_CAP_STYPES.has(ship.stype) || !Array.isArray(capItems) || !capItems.length) return 0;
  let m = capMemo.get(capItems);
  if (!m) { m = new Map(); capMemo.set(capItems, m); }
  const k = `${ship.masterId || 0}|${ship.stype}`;
  let ok = m.get(k);
  if (ok === undefined) { ok = capItems.some((e) => canEquipMaster(ship, e)); m.set(k, ok); }
  return ok ? (ship.baseFp || 0) * AI_CAP_COEF : 0;
}
const aiCapItems = (pool) => (Array.isArray(pool) ? pool.filter(isAiCapItem) : []);

// (diagnostics / tests)
const aiStats = () => ({ valueCalls, memo: valueMemo.size });

module.exports = {
  AI_BASIC_IDS, AI_CAP_IDS, AI_CAP_COEF, PICK_MAX_KINDS,
  isAiItem, isEngineTriggerItem, isAiCapItem, poolHasTrigger, pickerMode,
  installTargets, aiValue, expPen, pickAntiInstallCombo, fleetAntiInstallAssign,
  aiCapBonus, aiCapItems, aiStats,
};
