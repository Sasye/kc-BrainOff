'use strict';

// Wave 104 (geminireview3 §87, M2): support expedition fleets in the optimizers (global + template).
//
// constraints.support (CLI --support / --support-node / --support-boss / --support-type / --support-*-cond / --support-file,
// HTTP constraints.support):
//   'auto'                       -> both kinds built automatically, the final #1 compared as none / en-route / boss / both
//   'node' | 'boss' | 'both'     -> those kinds built automatically
//   { node?, boss?, compare?, type?, cond?, nodeCond?, bossCond? }
//     node / boss = 'auto' | 'off' | 'fleet:N' | { fleet: N } | { ships: [rosterId | name | { rosterId, equips?, exEquip? }] }
//     type = 'auto' | 'shelling' | 'aerial' | 'asw' (what the automatic builder makes; auto = shelling when two battleships /
//     enough heavy ships are free, else aerial)
// Absent / 'off' -> null: no code path below runs and every result stays bit-identical.
//
// A support plan is a pure function of the main candidate (its ships and the pool items it uses) and the run: the automatic
// fleets take the ships the main fleet does not use (expedition / dock / healthy / --exclude filters as the main pool) and the
// items it leaves in the pool, so the main fleet and the supports never share a ship or an item, and a main-fleet change (a
// swap that frees a battleship, a gun moved onto the main fleet) re-derives the supports. Fixed fleets (fleet:N / manual) keep
// their ships and port gear: those ships leave the main pool and their gear leaves the warehouse pool before the search.

const SP = require('../rules/support');
const SIO = require('../supportIo');
const PL = require('../data/portLoader');
const { STYPE, ETYPE, FORMATIONS } = require('../rules/constants');

// The en-route support picks its ships first (opts.order 'boss': the boss support first -- a comparison row). Measured on the live
// port (global #1, 3000 paired trials): 5-4 both supports S 71.2% en-route first vs 69.1% boss first, 5-1 79.7% vs 78.9%; the
// en-route support alone gave +16.5pp / +7.0pp S there, the boss support alone +3.8pp / +2.1pp.
const KINDS_BUILD = ['node', 'boss'];
const KINDS_BOSS_FIRST = ['boss', 'node'];
const TYPE_PREFS = ['auto', 'shelling', 'aerial', 'asw'];
const MODES = ['both', 'node', 'boss', 'none'];

function supportError(msg) {
  const err = new Error(msg);
  err.statusCode = 400;
  err.code = 'INVALID_SUPPORT';
  return err;
}
const isUnset = (v) => v === undefined || v === null || v === '' || v === false;

// raw constraints.support -> { node, boss, compare, type, nodeCond, bossCond } (node / boss: 'auto' | fleetSpec | null) or null
function normalizeSupportConstraint(raw) {
  if (isUnset(raw) || raw === 'off') return null;
  let r;
  if (typeof raw === 'string') {
    const w = raw.trim().toLowerCase();
    if (w === 'auto') r = { node: 'auto', boss: 'auto', compare: true };
    else if (w === 'both') r = { node: 'auto', boss: 'auto' };
    else if (w === 'node') r = { node: 'auto' };
    else if (w === 'boss') r = { boss: 'auto' };
    else throw supportError(`support 无效: ${JSON.stringify(raw)}（可选 auto / node / boss / both / off，或对象 { node, boss, type, cond }）`);
  } else if (typeof raw === 'object' && !Array.isArray(raw)) {
    const known = new Set(['node', 'boss', 'compare', 'type', 'cond', 'nodeCond', 'bossCond']);
    const unknown = Object.keys(raw).filter((k) => !known.has(k));
    if (unknown.length) throw supportError(`support 包含未知字段: ${unknown.join(', ')}（可用: ${[...known].join(', ')}）`);
    r = { ...raw };
  } else {
    throw supportError('support 必须为 auto / node / boss / both / off 或对象 { node, boss, type, cond }');
  }
  const kindOf = (v, where) => {
    if (isUnset(v) || v === 'off') return null;
    if (typeof v === 'string' && v.trim().toLowerCase() === 'auto') return 'auto';
    return SIO.fleetSpecFromBody(v, where);
  };
  const out = {
    node: kindOf(r.node, 'support.node'),
    boss: kindOf(r.boss, 'support.boss'),
    compare: r.compare === true,
    type: r.type == null || r.type === '' ? 'auto' : String(r.type).toLowerCase(),
    nodeCond: SIO.normCond((r.node && r.node.cond) || r.nodeCond || r.cond, 'support.nodeCond') || 'all',
    bossCond: SIO.normCond((r.boss && r.boss.cond) || r.bossCond || r.cond, 'support.bossCond') || 'flag',
  };
  if (r.compare != null && typeof r.compare !== 'boolean') throw supportError('support.compare 必须为布尔值');
  if (!TYPE_PREFS.includes(out.type)) throw supportError(`support.type 无效: ${JSON.stringify(r.type)}（可选 ${TYPE_PREFS.join(' / ')}）`);
  for (const k of ['node', 'boss']) if (out[k] && out[k] !== 'auto') delete out[k].cond;
  if (!out.node && !out.boss) return null;
  if (out.compare && !(out.node === 'auto' || out.boss === 'auto')) throw supportError('support.compare（有无支援对比）需要至少一支自动编成的支援（auto）');
  return out;
}

// 400 checks of the constraint (optimizer.validateConstraints): shape + map
function validateSupportConstraint(raw, mapDef) {
  const n = normalizeSupportConstraint(raw);
  if (n && (!mapDef || mapDef.supportAllowed !== true)) throw supportError(`${mapDef ? mapDef.id : '该海域'} 不能派出支援舰队（目前只有第 5 海域 5-1～5-6 可派前卫 / 决战支援）`);
  return n;
}

// constraints -> run | null. Fixed fleets resolved against the port (fleet:N as is / manual ships) and validated (2 DD, type).
function resolveSupportRun(constraints, port, mapDef) {
  const n = validateSupportConstraint(constraints && constraints.support, mapDef);
  if (!n) return null;
  const kinds = {};
  const fixedShips = [];
  const fixedKeys = new Set();
  for (const kind of ['node', 'boss']) {
    const spec = n[kind];
    if (!spec) continue;
    const cond = kind === 'node' ? n.nodeCond : n.bossCond;
    if (spec === 'auto') { kinds[kind] = { mode: 'auto', cond }; continue; }
    const where = SP.KIND_LABEL[kind];
    const { ships, label, fleet } = SIO.shipsOfSpec(port, spec, where);
    SIO.assertNoSameChainInside(ships, `${where}（${label}）`); // (Wave 105 §88-5.3: as sim)
    const info = SP.describeFleet(ships, cond, kind);
    if (info.error) throw supportError(`${where}（${label}）: ${info.error}`);
    // the same ship cannot sail in two fleets; another copy of it can (the game forbids same-name ships inside one fleet only)
    for (const s of ships) {
      const k = `rid:${s.rosterId}`;
      if (fixedKeys.has(k)) throw supportError(`${s.name} 同时出现在道中支援和决战支援中`);
      fixedKeys.add(k);
      fixedShips.push(s);
    }
    kinds[kind] = { mode: 'fixed', cond, ships, label, fleet, type: info.type };
  }
  // portShipOf: the port's own ship (its gear before a manual loadout; removeFixedGear)
  return { kinds, compare: n.compare, typePref: n.type, fixedShips, fixedKeys, raw: n, portShipOf: (s) => port.shipByRosterId.get(s.rosterId) };
}

// The warehouse minus the gear the fixed support fleets sail with (same matching as the expedition lock).
// opts.excludeExpedition (default true, the optimizers' --include-exp off): the port gear of a ship on an expedition is already out
// of port.warehouse, so only the items a manual loadout (--support-file equips / exEquip) puts on it beyond its own gear are taken
// (Wave 105, geminireview3 §88-2: they come from the warehouse); with --include-exp (allWarehouse) all of its gear is taken.
const itemSame = (a, b) => a.id === b.id && (a.lv || 0) === (b.lv || 0) && (a.alv || 0) === (b.alv || 0);
const lockedOf = (s) => (s.exEquip ? [...(s.equips || []), s.exEquip] : (s.equips || [])).filter((e) => e && e.id);
function removeFixedGear(warehouse, run, opts = {}) {
  if (!run || !run.fixedShips.length) return warehouse;
  const w = warehouse.slice();
  for (const s of run.fixedShips) {
    let locked = lockedOf(s);
    // (Wave 106, geminireview3 §89-4: an expedition ship the warehouse kept -- opts.keepRosterIds, an --include copy -- has her gear
    // in it, so all of it is taken as with --include-exp)
    const kept = !!(opts.keepRosterIds && opts.keepRosterIds.has(s.rosterId));
    if (s.inExpedition && opts.excludeExpedition !== false && !kept) {
      const own = lockedOf((run.portShipOf && run.portShipOf(s)) || s).slice();
      locked = locked.filter((eq) => {
        const k = own.findIndex((x) => itemSame(x, eq));
        if (k < 0) return true;
        own.splice(k, 1);
        return false;
      });
    }
    for (const eq of locked) {
      let idx = w.findIndex((x) => itemSame(x, eq));
      if (idx < 0) idx = w.findIndex((x) => x.id === eq.id && (x.lv || 0) === (eq.lv || 0));
      if (idx < 0) idx = w.findIndex((x) => x.id === eq.id);
      if (idx >= 0) w.splice(idx, 1);
    }
  }
  return w;
}
// main-pool predicate: a fixed support ship is not a main-fleet candidate (another copy of it still is)
const fixedShipPred = (run) => (run && run.fixedKeys.size ? (s) => run.fixedKeys.has(`rid:${s.rosterId}`) : null);
// Wave 105 (geminireview3 §88-5.4): an --include ship whose every usable copy sails in a fixed support fleet is a 400 conflict
// (before FC.mustIncludeShortfall, which would blame --healthy). kept = the main pool after the filters.
function assertMustIncludeFree(run, mustR, kept) {
  if (!run || !run.fixedShips.length || !mustR || !mustR.keyOf) return;
  const keptKeys = new Set(kept.map((s) => PL.shipIdentityKey(s)));
  for (const [q, key] of mustR.keyOf) {
    if (key == null || keptKeys.has(key)) continue;
    const held = run.fixedShips.filter((s) => PL.shipIdentityKey(s) === key);
    if (held.length) {
      throw supportError(`必带舰「${q}」（${held.map((s) => `${s.name} Lv${s.lv} #${s.rosterId}`).join('、')}）已编入固定支援舰队，不能同时出击本队（从 --include 或支援舰队中去掉它）`);
    }
  }
}
// the same for a fixed main roster (--fleet / fixedRosterIds / the library's fixedShips): 400 when it shares a ship
function assertRosterFree(run, ships) {
  const pred = fixedShipPred(run);
  const both = pred ? (ships || []).filter((s) => s && pred(s)) : [];
  if (both.length) throw supportError(`${both.map((x) => x.name).join('、')} 同时出现在出击本队和支援舰队中`);
}

// ---------------------------------------------------------------------------------------------------------------------
// Automatic builder
// ---------------------------------------------------------------------------------------------------------------------
const isBattleship = (s) => s.stype === STYPE.BB || s.stype === STYPE.FBB || s.stype === STYPE.XBB || s.stype === STYPE.BBV;
const isCarrierT = (s) => s.stype === STYPE.CV || s.stype === STYPE.CVB || s.stype === STYPE.CVL;
const isCruiser = (s) => s.stype === STYPE.CA || s.stype === STYPE.CAV;
const isDD = (s) => s.stype === STYPE.DD;
const isGunAnchor = (s) => (isBattleship(s) && s.stype !== STYPE.BBV) || s.stype === STYPE.CA;
const GUN_TYPES = new Set([ETYPE.SMALL_GUN, ETYPE.MEDIUM_GUN, ETYPE.LARGE_GUN, ETYPE.SECONDARY_GUN]);
const RADAR_TYPES = new Set([ETYPE.SMALL_RADAR, ETYPE.LARGE_RADAR, ETYPE.LARGE_RADAR_2]);
const BOMBER_TYPES = new Set([ETYPE.DIVE_BOMBER, ETYPE.TORP_BOMBER]);
const ASW_PLANE_TYPES = new Set([ETYPE.TORP_BOMBER, ETYPE.DIVE_BOMBER, ETYPE.SEAPLANE_RECON, ETYPE.SEAPLANE_FIGHTER, ETYPE.SEAPLANE_BOMBER,
  ETYPE.AUTOGYRO, ETYPE.ASW_PATROL, ETYPE.FLYING_BOAT]);
// support ignores ★ (ww / en / kancolle-replay): among equal items the lowest ★ / proficiency copy goes to the support, the
// better copies stay for the main fleet
const byKeyThenWhite = (key) => (a, b) => (key(b) - key(a)) || ((a.lv || 0) - (b.lv || 0)) || ((a.alv || 0) - (b.alv || 0)) || (a._poolId - b._poolId);
const planeSlotCount = (s) => (s.slotPlanes || []).filter((p) => p > 0).length;
const hasPlaneSlot = (s) => planeSlotCount(s) > 0;

// ---------------------------------------------------------------------------------------------------------------------
// Shelling-support value of one ship's loadout (Wave 105, geminireview3 §88-4): the engine's own formulas (support.js
// runGunSupport) -- power FP + 4 (carriers: floor((FP + TP + floor(1.3 DB) - 1) x 1.5) + 55, needs a bomber in a plane slot) x
// engagement under the 170 cap, accuracy floor((52 + 2 sqrt(Lv) + 1.5 sqrt(luck) + the items' accuracy) x morale), Hit% =
// floor(min(max(acc - eva, 10), 96)) + 1, Crit% = floor(sqrt(capped hit)) + 1 (x1.5), the armour roll 0.7 a + 0.6 U[0, a - 1],
// scratch 0.06 HP + 0.08 U[0, HP - 1] below it, overkill cut at the target's HP -- averaged over the enemy surface ships of the
// nodes the support attacks (supportTargets) and the engagement odds (同航 45 / 反航 30 / T有利 15 / T不利 10 %, no 彩雲), the
// sortie fleet's formation taken as 単縦 (1.0 / 1.0). The old rule (guns until FP 170, then radars) left 80~99 FP battleships,
// every CA and DD with no radar: 3000-trial engine runs at 5-3 gave +19~33 % support damage with 1~2 radars (§88-4).
// ---------------------------------------------------------------------------------------------------------------------
const ENGAGEMENTS = [[1.0, 0.45], [0.8, 0.30], [1.2, 0.15], [0.6, 0.10]];
const NO_ENGAGEMENT = [[1.0, 1.0]]; // night-start nodes (support.js: no engagement modifier)
const GUN_EVA_FORM = { 1: 1.0, 2: 1.0, 3: 1.1, 4: 1.2, 5: 1.3 }; // support.js (the defender's formation factor)
const ARMOR_Q = [1 / 6, 0.5, 5 / 6];
// fallback target mix without a map (library callers of createSupportContext; both optimizers pass the map's own)
const GENERIC_TARGETS = [{ id: null, w: 1, night: false, buckets: [{ eva: 30, armor: 30, hp: 35, w: 0.35 }, { eva: 40, armor: 65, hp: 60, w: 0.4 }, { eva: 45, armor: 110, hp: 100, w: 0.25 }] }];
// the sortie fleet's formation modifiers of the shelling support at a node (support.js gunFormMods: power x shell, accuracy x
// shellAcc; 警戒陣 0.5 / 0.8; combined-fleet formations 1.0 / 1.0). forms = { formation, nodeFormations } of the main candidate.
function formModsAt(forms, nodeId) {
  const f = (forms && forms.nodeFormations && nodeId != null && forms.nodeFormations[nodeId]) || (forms && forms.formation) || 1;
  if (f >= 11) return { pow: 1.0, acc: 1.0 };
  const d = FORMATIONS[f] || FORMATIONS[1];
  if (d.isVanguard) return { pow: 0.5, acc: 0.8 };
  return { pow: d.shell != null ? d.shell : 1.0, acc: d.shellAcc != null ? d.shellAcc : 1.0 };
}
const moraleAccOf = (cond) => (cond >= 50 ? 1.2 : cond >= 30 ? 1.0 : cond >= 20 ? 0.8 : 0.5);
// the support's sparkle policy -> accuracy morale of the idx-th ship (support.js condOfPolicy: sparkled = 53, plain = 49)
const moraleOfPolicy = (policy, ship, idx) => (policy === 'all' ? 1.2 : policy === 'flag' ? (idx === 0 ? 1.2 : 1.0)
  : policy === 'snapshot' ? moraleAccOf(ship.cond != null ? ship.cond : 49) : 1.0);
const capPow = (x) => Math.floor(x > SP.SUPPORT_CAP ? SP.SUPPORT_CAP + Math.sqrt(x - SP.SUPPORT_CAP) : x);
function shotDamage(p, t) {
  let s = 0;
  for (const u of ARMOR_Q) {
    const d = Math.floor(p - (t.armor * 0.7 + Math.floor(u * t.armor) * 0.6));
    s += d > 0 ? Math.min(d, t.hp) : 0.1 * t.hp;
  }
  return s / ARMOR_Q.length;
}
// groups: supportTargets(...)[kind] (per node: { id, w, night, buckets }); forms: the main candidate's formations (null = 単縦)
function gunShotValue(ship, eqs, morale, groups, forms = null) {
  let fp = ship.baseFp || 0;
  let tp = ship.baseTorp || 0;
  let db = 0;
  let acc = 0;
  let bomber = false;
  eqs.forEach((e, i) => {
    if (!e) return;
    fp += e.fp || 0; tp += e.torp || 0; db += e.bomb || 0; acc += e.acc || 0;
    if (BOMBER_TYPES.has(e.type2) && ((ship.slotPlanes || [])[i] || 0) > 0) bomber = true;
  });
  const base = shellBaseOf(ship, fp, tp, db, bomber);
  return base == null ? 0 : shellValueAt(ship, base, acc, morale, groups, forms);
}
// support.js gunBase from the summed stats (fp / tp: ship + items); null = a carrier without a bomber in a plane slot
const shellBaseOf = (ship, fp, tp, db, bomber) => (isCarrierT(ship) ? (bomber ? Math.floor((fp + tp + Math.floor(1.3 * db) - 1) * 1.5) + 55 : null) : fp + 4);
// the value of one ship's support shot from its power base and its items' accuracy
function shellValueAt(ship, base, acc, morale, groups, forms) {
  const acc0 = SP.SUPPORT_ACC_BASE + 2 * Math.sqrt(ship.lv || 1) + 1.5 * Math.sqrt(ship.luck || 0) + acc;
  let v = 0;
  for (const g of groups) {
    const fm = formModsAt(forms, g.id);
    const a = Math.floor(acc0 * fm.acc * morale);
    for (const [eng, pe] of (g.night ? NO_ENGAGEMENT : ENGAGEMENTS)) {
      const pow = capPow(base * eng * fm.pow);
      const powC = Math.floor(pow * 1.5);
      for (const t of g.buckets) {
        const hc = Math.min(Math.max(a - t.eva, 10), 96);
        const ph = (Math.floor(hc) + 1) / 100;
        const pc = (Math.floor(Math.sqrt(hc)) + 1) / 100;
        v += g.w * pe * t.w * ((ph - pc) * shotDamage(pow, t) + pc * shotDamage(powC, t));
      }
    }
  }
  return v;
}

// The enemy surface ships a shelling support meets: kind 'node' = the battle / night-start nodes (support.js kindAt; aerial-battle
// nodes take aerial support only), 'boss' = the boss node; every node of the kind weighs the same, its comps by their weights
// (formations by formationWeights), the comp's surface ships alike (uniform targeting). Per node { id, w, night, buckets: [{ eva
// (evasion term with the formation factor), armor, hp, w }] } (the sortie fleet's formation there sets the support's modifiers)
// -> { node: [...], boss: [...] } (null without a map / enemy table).
function supportTargets(mapDef, enemies) {
  if (!mapDef || !mapDef.nodes || !enemies) return null;
  const C = require('../rules/combat');
  const nodes = { node: 0, boss: 0 };
  const perNode = [];
  for (const [id, n] of Object.entries(mapDef.nodes)) {
    const kind = n.type === 'boss' ? 'boss' : (n.type === 'battle' || n.type === 'night_start') ? 'node' : null;
    if (!kind || !Array.isArray(n.comps) || !n.comps.length) continue;
    const m = new Map();
    const tw = n.comps.reduce((a, c) => a + (c.weight != null ? c.weight : 1), 0) || 1;
    for (const c of n.comps) {
      const surf = (c.ships || []).map((id) => enemies[id]).filter((e) => e && !C.isSub(e));
      if (!surf.length) continue;
      const fs = Array.isArray(c.formations) && Array.isArray(c.formationWeights) && c.formations.length === c.formationWeights.length
        ? c.formations.map((f, i) => [f, c.formationWeights[i]]) : [[c.formation || 1, 1]];
      const fw = fs.reduce((a, x) => a + x[1], 0) || 1;
      for (const e of surf) {
        const t = C.cloneShipForSortie(e, true);
        for (const [f, w] of fs) {
          const eva = C.calcEvasionTerm(t, GUN_EVA_FORM[f] || 1.0, {});
          const k = `${eva}|${t.armor}|${t.maxHp}`;
          const x = m.get(k) || { eva, armor: t.armor, hp: t.maxHp, w: 0 };
          x.w += ((c.weight != null ? c.weight : 1) / tw) * (w / fw) / surf.length;
          m.set(k, x);
        }
      }
    }
    if (!m.size) continue;
    nodes[kind]++;
    perNode.push({ kind, id, night: n.type === 'night_start', m });
  }
  const out = { node: [], boss: [] };
  for (const { kind, id, night, m } of perNode) {
    out[kind].push({ id, w: 1 / nodes[kind], night, buckets: [...m.values()].sort((a, b) => b.w - a.w) });
  }
  for (const kind of ['node', 'boss']) if (!out[kind].length) out[kind] = null;
  return out;
}

// ctx: candidate ships for the automatic fleets and the pool sorted per role (built once per run)
// opts = { excludeExpedition, excludeDock, onlyHealthy, exclHit, targets (supportTargets of the map) }
function createSupportContext(run, port, pool, opts = {}) {
  if (!run) return null;
  const fixedPred = fixedShipPred(run);
  const ships = port.ships.filter((s) => {
    if (fixedPred && fixedPred(s)) return false;
    if (opts.exclHit && opts.exclHit(s)) return false;
    if (opts.onlyHealthy && (s.inDock || s.inExpedition || s.hp / s.maxHp <= 0.5)) return false;
    if (opts.excludeExpedition !== false && s.inExpedition) return false;
    if (opts.excludeDock !== false && s.inDock) return false;
    return true;
  });
  // expected support damage ~ power x (accuracy - typical evasion): the support accuracy carries 2 sqrt(lv) + 1.5 sqrt(luck)
  // (support.js), worth up to ~18 points between Lv1 and Lv99 against a base of 52 -- a low-level battleship hits far less
  const accW = (s) => 17 + 2 * Math.sqrt(s.lv || 1) + 1.5 * Math.sqrt(s.luck || 0);
  const gunV = (s) => ((s.baseFp || 0) + 30) * accW(s);
  const cap = (s) => (s.slotPlanes || []).reduce((a, b) => a + (b || 0), 0);
  const byV = (v) => (a, b) => v(b) - v(a) || b.lv - a.lv || a.rosterId - b.rosterId;
  const cvV = (s) => ((s.baseFp || 0) + cap(s) / 2 + 30) * accW(s);
  // ASW patrol: one attack per slot with an ASW plane (support.js runAirSupport) -> plane slots first, then planes
  const byAswSlots = (a, b) => planeSlotCount(b) - planeSlotCount(a) || cap(b) - cap(a) || b.lv - a.lv || a.rosterId - b.rosterId;
  const roster = {
    battleships: ships.filter(isBattleship).sort(byV(gunV)),
    carriers: ships.filter(isCarrierT).sort(byV(cvV)),
    // aerial support (Wave 105 §88-3): fleet carriers first -- two CVLs with ASW-capable bombers make it an ASW patrol
    cvs: ships.filter((s) => s.stype === STYPE.CV || s.stype === STYPE.CVB).sort(byV(cvV)),
    cvls: ships.filter((s) => s.stype === STYPE.CVL).sort(byV(cvV)),
    cruisers: ships.filter(isCruiser).sort(byV(gunV)),
    dds: ships.filter(isDD).sort(byV(gunV)),
    // ASW patrol ships (support.js classifyType: a CVL with an ASW plane + a CVL / AV / CL / CT / AO / LHA with one): only hulls
    // with a plane slot can carry one (Wave 105 §88-3: a 0-slot CL used to be picked by level and the fleet read as aerial)
    aswShips: ships.filter((s) => [STYPE.CVL, STYPE.CL, STYPE.CT, STYPE.AV, STYPE.AO, STYPE.LHA].includes(s.stype) && hasPlaneSlot(s)).sort(byAswSlots),
  };
  const items = pool.map((e, i) => ({ ...e, _poolId: e._poolId != null ? e._poolId : i }));
  const sorted = {
    large: items.filter((e) => e.type2 === ETYPE.LARGE_GUN).sort(byKeyThenWhite((e) => (e.fp || 0) + (e.acc || 0) / 2)),
    medium: items.filter((e) => e.type2 === ETYPE.MEDIUM_GUN).sort(byKeyThenWhite((e) => (e.fp || 0) + (e.acc || 0) / 2)),
    small: items.filter((e) => e.type2 === ETYPE.SMALL_GUN).sort(byKeyThenWhite((e) => (e.fp || 0) + (e.acc || 0) / 2)),
    secondary: items.filter((e) => e.type2 === ETYPE.SECONDARY_GUN).sort(byKeyThenWhite((e) => (e.fp || 0) + (e.acc || 0) / 2)),
    radar: items.filter((e) => RADAR_TYPES.has(e.type2) && (e.acc || 0) > 0).sort(byKeyThenWhite((e) => (e.acc || 0) * 2 + (e.fp || 0))),
    bomberShell: items.filter((e) => BOMBER_TYPES.has(e.type2)).sort(byKeyThenWhite((e) => (e.torp || 0) + 1.3 * (e.bomb || 0))),
    bomberAir: items.filter((e) => BOMBER_TYPES.has(e.type2) || e.type2 === ETYPE.JET_FIGHTER_BOMBER).sort(byKeyThenWhite((e) => Math.max(e.torp || 0, e.bomb || 0))),
    aswPlane: items.filter((e) => ASW_PLANE_TYPES.has(e.type2) && (e.asw || 0) >= 1).sort(byKeyThenWhite((e) => e.asw || 0)),
  };
  // (Wave 110 §93-1: the bombers by the engine's carrier power FP + TP + 1.3 DB and their accuracy -- the start loadout of the
  //  pool picker below; the Wave 105 rule keeps bomberShell)
  const shellPool = opts.shellPool !== false;
  if (shellPool) sorted.bomberShellFp = items.filter((e) => BOMBER_TYPES.has(e.type2)).sort(byKeyThenWhite((e) => (e.fp || 0) + (e.torp || 0) + 1.3 * (e.bomb || 0) + (e.acc || 0) / 2));
  const targets = opts.targets || null;
  // the nodes whose formation sets a shelling support's modifiers (the cache key carries the candidate's formation there)
  const formNodes = targets ? [...(targets.node || []), ...(targets.boss || [])].map((g) => g.id) : [null];
  return { run, port, pool, items, roster, sorted, targets, formNodes, cache: new Map(), stats: { builds: 0, cacheHits: 0, empty: 0 },
    shellPool, shellCross: shellPool && opts.shellCross !== false, shellKinds: new Map(), shellMemo: new Map() };
}

// first unused item of `list` that `ship` can carry in slot `si`
function takeItem(ship, list, si, usedPool) {
  for (const e of list) {
    if (usedPool.has(e._poolId)) continue;
    if (!PL.canEquipMaster(ship, e)) continue;
    if (PL.canEquipInSlot && !PL.canEquipInSlot(ship, e, si)) continue;
    usedPool.add(e._poolId);
    return e._poolId;
  }
  return null;
}

// equip one support ship for `type`; returns pool ids per slot.
// opt = { kind: 'node' | 'boss' (the targets of the shelling value), morale (accuracy morale of the ship's sparkle policy),
//         forms (the main candidate's { formation, nodeFormations }: the support's formation modifiers per node) }
function equipShip(ctx, ship, type, usedPool, opt = {}) {
  const n = ship.slotCount || (ship.slotPlanes || []).length || 0;
  const ids = new Array(n).fill(null);
  const S = ctx.sorted;
  const planes = (i) => (ship.slotPlanes || [])[i] || 0;
  if (isCarrierT(ship) && type !== 'shelling') {
    // aerial / ASW: the biggest slots take the strongest attack planes (ASW planes for an ASW fleet's CVL)
    const order = [...Array(n).keys()].sort((a, b) => planes(b) - planes(a) || a - b);
    for (const i of order) if (planes(i) > 0) ids[i] = takeItem(ship, type === 'asw' ? S.aswPlane : S.bomberAir, i, usedPool);
    return ids;
  }
  if (type === 'asw' && hasPlaneSlot(ship)) {
    for (let i = 0; i < n; i++) if (planes(i) > 0) ids[i] = takeItem(ship, S.aswPlane, i, usedPool);
    return ids;
  }
  const best = legacyShellIds(ctx, ship, usedPool, opt, S.bomberShell);
  if (!best) return ids;
  for (const p of best) if (p != null) usedPool.add(p);
  return best;
}
// shelling support (Wave 105 §88-4): every radar count r = 0..(slots) is tried -- carriers: bombers in the biggest plane slots,
// radars in the r smallest ones and in the plane-less slots (at least one bomber); gun ships: guns in the first slots, radars in
// the last r (a slot that cannot take its kind takes the other) -- and the loadout with the highest gunShotValue is kept (ties:
// fewer radars). Items stay the highest key / lowest ★ first (byKeyThenWhite). -> pool ids per slot (usedPool untouched) | null
function legacyShellIds(ctx, ship, usedPool, opt, bomberList) {
  const n = ship.slotCount || (ship.slotPlanes || []).length || 0;
  const S = ctx.sorted;
  const planes = (i) => (ship.slotPlanes || [])[i] || 0;
  const targets = (ctx.targets && ctx.targets[opt.kind]) || GENERIC_TARGETS;
  const morale = opt.morale || 1.0;
  const gunList = isCarrierT(ship) ? [bomberList] : isBattleship(ship) ? [S.large, S.medium, S.secondary] : isCruiser(ship) ? [S.medium, S.secondary, S.small] : [S.small, S.secondary];
  const takeMain = (i, used) => { for (const L of gunList) { const p = takeItem(ship, L, i, used); if (p != null) return p; } return null; };
  const takeRadar = (i, used) => takeItem(ship, S.radar, i, used);
  let order;
  let rMax;
  if (isCarrierT(ship)) {
    const ps = [...Array(n).keys()].filter((i) => planes(i) > 0).sort((a, b) => planes(b) - planes(a) || a - b);
    order = ps.concat([...Array(n).keys()].filter((i) => !(planes(i) > 0)));
    rMax = Math.max(0, ps.length - 1) + (n - ps.length);
  } else {
    order = [...Array(n).keys()];
    rMax = n;
  }
  let best = null;
  for (let r = 0; r <= rMax; r++) {
    const used = new Set(usedPool);
    const cur = new Array(n).fill(null);
    order.forEach((i, k) => {
      const wantRadar = k >= order.length - r;
      const carrierPlain = isCarrierT(ship) && !(planes(i) > 0); // a carrier's plane-less slot: radar or nothing
      let p = wantRadar || carrierPlain ? takeRadar(i, used) : takeMain(i, used);
      if (p == null && !carrierPlain) p = wantRadar ? takeMain(i, used) : takeRadar(i, used);
      cur[i] = p;
    });
    const v = gunShotValue(ship, cur.map((p) => (p != null ? ctx.pool[p] : null)), morale, targets, opt.forms || null);
    if (!best || v > best.v + 1e-9) best = { v, ids: cur };
  }
  return best ? best.ids : null;
}

// ---------------------------------------------------------------------------------------------------------------------
// Wave 110 (geminireview3 §93): shelling-support loadouts from the whole legal pool. The rule above takes one gun list (carriers:
// bombers ranked without their FP and accuracy) and radars in the last slots, so a 15.5cm 三連装副砲 (FP 7, acc 2), an SBD-5 /
// FM-2 / TBF, 熟練艦載機整備員, an 8cm 高角砲 or a 5inch Mk.30 never competed with a 13号 (acc 1) once the main fleet had taken
// the good radars (live 5-3: 赤城改 彗星 + 13号 x3). Now:
//   - candidates: every item the ship can carry with FP / accuracy > 0 (carriers also TP / DB), one kind per master id (its copies
//     lowest ★ / proficiency first: support ignores ★), planes only in slots with planes; a kind that n others at least as strong
//     in power (gun ships FP, carriers FP + TP + 1.3 DB) and accuracy dominate (legal in the same slots, a bomber only by a
//     bomber) is dropped;
//   - per ship a hill climb on gunShotValue (add / replace one item, slot legality checked by matching) from the Wave 105 loadout
//     (bombers by bomberShellFp) and from the empty ship, the better kept (ties: the Wave 105 start); a carrier without a bomber
//     in a plane slot is worth 0, so one stays (none to be had: the carrier gets no items);
//   - fleet: items swap / move between two ships when Σ gunShotValue strictly rises (an accuracy item is worth more on a low-level
//     ship or a plain one beside the sparkled flagship), then the changed ships climb again; copies are handed out in fleet order
//     lowest ★ first.
// constraints.supportShellPool false (pre84) = the Wave 105 rule; supportShellCross false (pre84) = no fleet step.
// ---------------------------------------------------------------------------------------------------------------------
const PLANE_TYPES = new Set([ETYPE.FIGHTER, ETYPE.DIVE_BOMBER, ETYPE.TORP_BOMBER, ETYPE.CARRIER_RECON, ETYPE.SEAPLANE_RECON, ETYPE.SEAPLANE_BOMBER,
  ETYPE.AUTOGYRO, ETYPE.ASW_PATROL, ETYPE.FLYING_BOAT, ETYPE.SEAPLANE_FIGHTER, ETYPE.JET_FIGHTER, ETYPE.JET_FIGHTER_BOMBER, ETYPE.CARRIER_RECON_2]);
const SHELL_GUN_RANK = { [ETYPE.LARGE_GUN]: 0, [ETYPE.MEDIUM_GUN]: 0, [ETYPE.SMALL_GUN]: 0, [ETYPE.DIVE_BOMBER]: 0, [ETYPE.TORP_BOMBER]: 0, [ETYPE.SECONDARY_GUN]: 1 };
const nSlotsOf = (ship) => ship.slotCount || (ship.slotPlanes || []).length || 0;
const popcount = (m) => { let c = 0; for (let x = m; x; x &= x - 1) c++; return c; };

// a ship's candidate kinds (static per run, by roster id): { id, type2, copies, fp, tp, db, acc, x, mask, plane, bomber, ord }
function shellKindsOf(ctx, ship) {
  let ks = ctx.shellKinds.get(ship.rosterId);
  if (ks) return ks;
  if (!ctx.itemsById) {
    const m = new Map();
    for (const e of ctx.items) { const a = m.get(e.id); if (a) a.push(e); else m.set(e.id, [e]); }
    for (const a of m.values()) a.sort((p, q) => ((p.lv || 0) - (q.lv || 0)) || ((p.alv || 0) - (q.alv || 0)) || (p._poolId - q._poolId));
    ctx.itemsById = m;
  }
  const cv = isCarrierT(ship);
  const n = nSlotsOf(ship);
  ks = [];
  for (const copies of ctx.itemsById.values()) {
    const e = copies[0];
    const fp = e.fp || 0;
    const tp = cv ? e.torp || 0 : 0;
    const db = cv ? e.bomb || 0 : 0;
    const acc = e.acc || 0;
    if (!(fp > 0 || tp > 0 || db > 0 || acc > 0) || !PL.canEquipMaster(ship, e)) continue;
    const plane = PLANE_TYPES.has(e.type2);
    let mask = 0;
    for (let i = 0; i < n; i++) if ((!plane || ((ship.slotPlanes || [])[i] || 0) > 0) && (!PL.canEquipInSlot || PL.canEquipInSlot(ship, e, i))) mask |= 1 << i;
    if (mask) ks.push({ id: e.id, type2: e.type2, copies, fp, tp, db, acc, x: fp + tp + 1.3 * db, mask, plane, bomber: cv && BOMBER_TYPES.has(e.type2) });
  }
  ks.sort((a, b) => (b.x - a.x) || (b.acc - a.acc) || (a.id - b.id));
  ks.forEach((k, i) => { k.ord = i; });
  ks.byId = new Map(ks.map((k) => [k.id, k]));
  ctx.shellKinds.set(ship.rosterId, ks);
  return ks;
}

// value of a kind multiset on a ship (memo by power base and accuracy: per level / luck / morale / targets / formations)
function shellValuer(ctx, ship, morale, kind, forms) {
  const groups = (ctx.targets && ctx.targets[kind]) || GENERIC_TARGETS;
  const formSig = forms ? ctx.formNodes.map((id) => (forms.nodeFormations && forms.nodeFormations[id]) || forms.formation).join('.') : '';
  const key = `${ship.lv || 1}|${ship.luck || 0}|${morale}|${groups === GENERIC_TARGETS ? '-' : kind}|${formSig}`;
  let memo = ctx.shellMemo.get(key);
  if (!memo) { memo = new Map(); ctx.shellMemo.set(key, memo); }
  return (st) => {
    let fp = ship.baseFp || 0;
    let tp = ship.baseTorp || 0;
    let db = 0;
    let acc = 0;
    let bomber = false;
    for (const k of st) { fp += k.fp; tp += k.tp; db += k.db; acc += k.acc; if (k.bomber) bomber = true; }
    const base = shellBaseOf(ship, fp, tp, db, bomber);
    if (base == null) return 0;
    const mk = `${base}|${acc}`;
    let v = memo.get(mk);
    if (v === undefined) { v = shellValueAt(ship, base, acc, morale, groups, forms); memo.set(mk, v); }
    return v;
  };
}

// slots for a kind multiset (each kind in a slot of its mask, one item per slot): slot per element | null. prefs(k) = the slot
// order to try for kind k.
function fitShellSlots(st, n, prefs) {
  const idx = st.map((_, i) => i).sort((a, b) => popcount(st[a].mask) - popcount(st[b].mask) || a - b);
  const at = new Array(st.length);
  let taken = 0;
  const rec = (t) => {
    if (t === idx.length) return true;
    const k = st[idx[t]];
    for (const i of prefs(k)) {
      const bit = 1 << i;
      if ((taken & bit) || !(k.mask & bit)) continue;
      taken |= bit;
      at[idx[t]] = i;
      if (rec(t + 1)) return true;
      taken &= ~bit;
    }
    return false;
  };
  return st.length <= n && rec(0) ? at : null;
}

// hill climb of one ship: best add / replace move while gunShotValue strictly rises. avail(k) = copies the ship may hold.
function climbShell(st0, cands, avail, n, val) {
  const asc = [...Array(n).keys()];
  const fits = (st) => !!fitShellSlots(st, n, () => asc);
  let cur = st0.slice();
  let curV = val(cur);
  for (let it = 0; it < 3 * n + 6; it++) {
    const cnt = new Map();
    for (const k of cur) cnt.set(k.id, (cnt.get(k.id) || 0) + 1);
    let best = null;
    let bestV = curV + 1e-9;
    const consider = (st) => { const v = val(st); if (v > bestV && fits(st)) { best = st; bestV = v; } };
    for (const k of cands) {
      if ((cnt.get(k.id) || 0) >= avail(k)) continue;
      if (cur.length < n) consider([...cur, k]);
      for (let j = 0; j < cur.length; j++) if (cur[j].id !== k.id) consider(cur.map((x, q) => (q === j ? k : x)));
    }
    if (!best) break;
    cur = best;
    curV = bestV;
  }
  return { st: cur, v: curV };
}

// kinds worth trying: the available ones not dominated by n copies of others
function shellCands(ks, avail, n) {
  const av = ks.filter((k) => avail(k) > 0);
  return av.filter((a) => {
    let c = 0;
    for (const b of av) {
      if (b === a || b.x < a.x || b.acc < a.acc || (b.mask & a.mask) !== a.mask || (a.bomber && !b.bomber)) continue;
      if (b.x === a.x && b.acc === a.acc && b.mask === a.mask && b.bomber === a.bomber && b.ord > a.ord) continue;
      c += avail(b);
      if (c >= n) return false;
    }
    return true;
  });
}

// shelling loadouts of a whole support fleet (Wave 110). ships in fleet order; morales per ship; usedPool gets the items.
function equipShellFleet(ctx, ships, usedPool, kind, morales, forms) {
  const used0 = new Set(usedPool);
  const freeOf = new Map(); // master id -> copies not taken before this fleet
  const free = (id) => {
    let c = freeOf.get(id);
    if (c === undefined) { c = 0; for (const e of ctx.itemsById.get(id) || []) if (!used0.has(e._poolId)) c++; freeOf.set(id, c); }
    return c;
  };
  const fleetCnt = new Map(); // master id -> copies the fleet holds
  const bump = (st, d) => { for (const k of st) fleetCnt.set(k.id, (fleetCnt.get(k.id) || 0) + d); };
  const E = ships.map((ship, i) => ({ ship, n: nSlotsOf(ship), ks: shellKindsOf(ctx, ship), val: shellValuer(ctx, ship, morales[i], kind, forms), st: [], v: 0 }));
  // availability of one ship (its own copies count as available)
  const availFor = (x) => (k) => free(k.id) - (fleetCnt.get(k.id) || 0) + x.st.filter((y) => y.id === k.id).length;
  const usedW = new Set(used0); // tentative copies for the Wave 105 starts
  E.forEach((x, i) => {
    if (!x.ks.length || !x.n) return;
    const avail = availFor(x);
    const cands = shellCands(x.ks, avail, x.n);
    // start 1: the Wave 105 loadout (bombers by FP + TP + 1.3 DB, accuracy); kinds outside the candidates stay (replaceable)
    const seedIds = legacyShellIds(ctx, x.ship, usedW, { kind, morale: morales[i], forms }, ctx.sorted.bomberShellFp) || [];
    let seed = [];
    for (const p of seedIds) {
      if (p == null) continue;
      const k = x.ks.byId.get(ctx.pool[p].id);
      if (k) seed.push(k);
    }
    if (!fitShellSlots(seed, x.n, () => [...Array(x.n).keys()])) seed = [];
    const a = climbShell(seed, cands, avail, x.n, x.val);
    const b = seed.length ? climbShell([], cands, avail, x.n, x.val) : null;
    const r = b && b.v > a.v + 1e-9 ? b : a;
    x.st = r.v > 0 ? r.st : []; // (a carrier without a bomber does not attack: no items)
    x.v = r.v;
    bump(x.st, 1);
    // tentative copies (the next ship's Wave 105 start sees them taken)
    const need = new Map();
    for (const k of x.st) need.set(k.id, (need.get(k.id) || 0) + 1);
    for (const [id, c] of need) {
      let left = c;
      for (const e of ctx.itemsById.get(id)) { if (!left) break; if (!usedW.has(e._poolId)) { usedW.add(e._poolId); left--; } }
    }
  });
  if (ctx.shellCross) crossShell(E, availFor, bump);
  // copies in fleet order, lowest ★ first; slots: guns / bombers first (bombers in the biggest plane slots), then the rest
  const out = [];
  const usedF = new Set(used0);
  for (const x of E) {
    const ids = new Array(x.n).fill(null);
    const planes = (i) => (x.ship.slotPlanes || [])[i] || 0;
    const big = [...Array(x.n).keys()].sort((p, q) => planes(q) - planes(p) || p - q);
    const small = [...Array(x.n).keys()].sort((p, q) => (planes(p) > 0) - (planes(q) > 0) || planes(p) - planes(q) || p - q);
    const asc = [...Array(x.n).keys()];
    const cv = isCarrierT(x.ship);
    const st = x.st.slice().sort((p, q) => (SHELL_GUN_RANK[p.type2] ?? 2) - (SHELL_GUN_RANK[q.type2] ?? 2) || p.ord - q.ord);
    const at = fitShellSlots(st, x.n, (k) => (!cv ? asc : k.plane ? big : small)) || [];
    st.forEach((k, j) => {
      const e = k.copies.find((c) => !usedF.has(c._poolId));
      if (!e || at[j] == null) return;
      usedF.add(e._poolId);
      ids[at[j]] = e._poolId;
    });
    out.push(ids);
  }
  for (const ids of out) for (const p of ids) if (p != null) usedPool.add(p);
  return out;
}

// fleet step: the best swap / move of one item between two ships while Σ value strictly rises, then the changed ships climb again
function crossShell(E, availFor, bump) {
  const changed = new Set();
  for (let round = 0; round < 12; round++) {
    let best = null;
    let bestD = 1e-9;
    for (let i = 0; i < E.length; i++) {
      for (let j = i + 1; j < E.length; j++) {
        const A = E[i];
        const B = E[j];
        if (!A.n || !B.n) continue;
        const asA = A.st.map((k, q) => q).concat(A.st.length < A.n ? [-1] : []);
        const asB = B.st.map((k, q) => q).concat(B.st.length < B.n ? [-1] : []);
        for (const qa of asA) {
          for (const qb of asB) {
            const ka = qa >= 0 ? A.st[qa] : null;
            const kb = qb >= 0 ? B.st[qb] : null;
            if (!ka && !kb) continue;
            if (ka && kb && ka.id === kb.id) continue;
            const kaB = ka ? B.ks.byId.get(ka.id) : null;
            const kbA = kb ? A.ks.byId.get(kb.id) : null;
            if ((ka && !kaB) || (kb && !kbA)) continue;
            const nA = A.st.filter((_, q) => q !== qa).concat(kbA ? [kbA] : []);
            const nB = B.st.filter((_, q) => q !== qb).concat(kaB ? [kaB] : []);
            const vA = A.val(nA);
            const vB = B.val(nB);
            const d = vA + vB - A.v - B.v;
            if (d > bestD && fitShellSlots(nA, A.n, () => [...Array(A.n).keys()]) && fitShellSlots(nB, B.n, () => [...Array(B.n).keys()])) {
              best = { A, B, nA, nB, vA, vB };
              bestD = d;
            }
          }
        }
      }
    }
    if (!best) break;
    best.A.st = best.nA; best.A.v = best.vA;
    best.B.st = best.nB; best.B.v = best.vB;
    changed.add(best.A);
    changed.add(best.B);
  }
  // geminireview3 §97-1: a ship the trades left without any shot (v <= 0: a carrier that gave its only bomber away) holds no gear --
  // her items go back to the pool first, so the teammates' climb below can take them
  let freed = false;
  for (const x of E) {
    if (!changed.has(x) || x.v > 0 || !x.st.length) continue;
    bump(x.st, -1);
    x.st = [];
    x.v = 0;
    freed = true;
  }
  // a ship that gave an item away may take a pool item now; when an emptied ship returned her items the rest of the fleet may too
  // (geminireview3 §101-5: a radar she held could raise a ship that took no part in the trades)
  for (const x of [...E.filter((y) => changed.has(y)), ...(freed ? E.filter((y) => !changed.has(y) && y.n) : [])]) {
    const avail = availFor(x);
    const before = x.st;
    const r = climbShell(x.st, shellCands(x.ks, avail, x.n), avail, x.n, x.val);
    x.st = r.st;
    x.v = r.v;
    bump(before, -1);
    bump(x.st, 1);
  }
}

// one automatic support fleet of `type` / `tier` from the free ships; null when the port cannot field it.
// kind / cond: the support kind and its sparkle policy (the shelling loadout's targets and accuracy morale)
function buildFleet(ctx, type, tier, freeShip, usedPool, kind = 'node', cond = 'none', forms = null) {
  const R = ctx.roster;
  // inside one support fleet no two ships of the same remodel chain (the game's same-name rule)
  const fleetKeys = new Set();
  const take = (list, k, pred = () => true) => {
    const out = [];
    for (const s of list) {
      if (out.length >= k) break;
      const ik = PL.shipIdentityKey(s);
      if (freeShip(s) && pred(s) && !fleetKeys.has(ik)) { out.push(s); fleetKeys.add(ik); }
    }
    return out;
  };
  const dds = take(R.dds, 2);
  if (dds.length < 2) return null;
  const mark = (arr) => arr.forEach((s) => freeShip.take(s));
  dds.forEach((s) => freeShip.take(s));
  let heavy = [];
  let t = type;
  if (t === 'shelling') {
    const bbs = take(R.battleships, tier === 'light' ? 2 : 3);
    mark(bbs);
    heavy = bbs.slice();
    if (tier !== 'light') {
      if (bbs.length >= 2) {
        // 3 battleships + 1 carrier (the usual shelling support; one carrier keeps it a shelling support) or a 4th heavy ship
        // (a cruiser only when no battleship is left: Wave 105 §88-5.5, the unused cruiser no longer blocks its remodel chain)
        const cv = take(R.carriers, 1);
        if (cv.length) { mark(cv); heavy.push(cv[0]); } else { const x = take(R.battleships, 1)[0] || take(R.cruisers, 1)[0]; if (x) { freeShip.take(x); heavy.push(x); } }
      } else {
        const cas = take(R.cruisers, 4 - bbs.length);
        mark(cas);
        heavy = heavy.concat(cas);
      }
    }
    // a shelling support needs a battleship that is no aviation battleship, or a heavy cruiser: without one, BBV + CAV + AO >= 2
    // reads as an aerial support (support.js classifyType, aerial is decided first) -- a BBV with guns and no bombers then
    // arrives and does nothing (live 5-1: 伊勢改 + 日向改 + 2 DD). Swap the last BBV for the next battleship; else a CA joins
    // (a free sixth place) or replaces the last BBV (a full fleet, e.g. 3 BBV + 1 CV + 2 DD -> 2 BBV + CV + CA: two battleships
    // keep it a shelling support; Wave 105 §88-5.5).
    if (heavy.length && !heavy.some(isGunAnchor)) {
      // (the last BBV, else the last CAV: 4 CAV + 2 DD is an aerial support too -> 3 CAV + CA)
      let iv = heavy.map((x) => x.stype === STYPE.BBV).lastIndexOf(true);
      if (iv < 0) iv = heavy.map((x) => x.stype === STYPE.CAV).lastIndexOf(true);
      const swapIn = (x) => {
        const drop = heavy[iv];
        freeShip.release(drop);
        fleetKeys.delete(PL.shipIdentityKey(drop));
        freeShip.take(x);
        heavy[iv] = x;
      };
      const bb = iv >= 0 ? take(R.battleships, 1, (x) => x.stype !== STYPE.BBV)[0] : null;
      if (bb) swapIn(bb);
      else {
        const ca = take(R.cruisers, 1, (x) => x.stype === STYPE.CA)[0];
        if (ca && heavy.length + dds.length < 6) { freeShip.take(ca); heavy.push(ca); } else if (ca && iv >= 0) swapIn(ca); else if (ca) fleetKeys.delete(PL.shipIdentityKey(ca));
      }
    }
    if (heavy.length < 2) { heavy.forEach((s) => freeShip.release(s)); dds.forEach((s) => freeShip.release(s)); return null; }
  } else if (t === 'aerial') {
    // fleet carriers first, at most one CVL beside them (two CVLs with ASW-capable bombers read as an ASW patrol, support.js
    // classifyType); with no fleet carrier the CVLs alone -- an ASW patrol that attacks surface ships as an aerial support
    // (support.js runSupport), accepted by supportFor (Wave 105 §88-3)
    const k = tier === 'light' ? 2 : 4;
    const cvs = take(R.cvs, k);
    const cvls = take(R.cvls, cvs.length ? Math.min(1, k - cvs.length) : k);
    heavy = cvs.concat(cvls);
    mark(heavy);
    if (!heavy.length) { dds.forEach((s) => freeShip.release(s)); return null; }
  } else { // asw: a CVL + up to 3 (light: 1) more hulls with plane slots (Wave 105 §88-3; the old 1 CVL + 1 CL / AV ...)
    const cvl = take(R.aswShips, 1, (x) => x.stype === STYPE.CVL);
    const rest = cvl.length ? take(R.aswShips, (tier === 'light' ? 2 : 4) - 1) : [];
    if (!cvl.length || !rest.length) { dds.forEach((s) => freeShip.release(s)); return null; }
    heavy = cvl.concat(rest);
    mark(heavy);
  }
  const ships = heavy.concat(dds);
  const slotsOf = (s) => s.slotCount || (s.slotPlanes || []).length || 0;
  let equipped;
  if (t === 'shelling' && ctx.shellPool) {
    const ids = equipShellFleet(ctx, ships, usedPool, kind, ships.map((s, i) => moraleOfPolicy(cond, s, i)), forms);
    equipped = ships.map((s, i) => ({ ship: s, equipIds: ids[i] }));
  } else if (t === 'shelling') {
    equipped = ships.map((s, i) => ({ ship: s, equipIds: equipShip(ctx, s, t, usedPool, { kind, morale: moraleOfPolicy(cond, s, i), forms }) }));
  } else {
    // aerial / ASW: the destroyers do not attack (their gear stays in the pool). ASW: ASW planes only, every plane ship's biggest
    // slot first (all ships), then the other slots by size -- a short ASW-plane stock still gives the CVL a partner (the patrol
    // needs two ASW-plane ships)
    const ids = new Map(ships.map((s) => [s, new Array(slotsOf(s)).fill(null)]));
    if (t === 'asw') {
      const bySize = (s) => [...Array(slotsOf(s)).keys()].filter((i) => ((s.slotPlanes || [])[i] || 0) > 0)
        .sort((a, b) => s.slotPlanes[b] - s.slotPlanes[a] || a - b);
      const order = heavy.map(bySize);
      const depth = Math.max(0, ...order.map((o) => o.length));
      for (let d = 0; d < depth; d++) {
        heavy.forEach((s, k) => { const i = order[k][d]; if (i != null) ids.get(s)[i] = takeItem(s, ctx.sorted.aswPlane, i, usedPool); });
      }
    } else {
      for (const s of heavy) ids.set(s, equipShip(ctx, s, t, usedPool));
    }
    equipped = ships.map((s) => ({ ship: s, equipIds: ids.get(s) }));
  }
  return { ships: equipped, type: t };
}

// materialised ship definition of an automatic support ship (pool items by slot, no ex item)
function shipDefOf(ctx, x) {
  return { ...x.ship, equips: x.equipIds.map((pid) => (pid != null ? ctx.pool[pid] : null)), exEquip: null };
}

// Support plan of a main candidate. mainShips: the main fleet's port ships; usedPool: pool ids the main fleet holds.
// opts.mode = 'both' | 'node' | 'boss' | 'none' (default both = every configured kind); opts.tier = 'full' | 'light'.
function supportFor(ctx, mainShips, usedPool, opts = {}) {
  if (!ctx) return null;
  const mode = opts.mode || 'both';
  const tier = opts.tier || 'full';
  const order = opts.order === 'boss' ? KINDS_BOSS_FIRST : KINDS_BUILD;
  const mainIds = new Set(mainShips.map((s) => s.rosterId));
  // (Wave 105: the shelling loadouts follow the main candidate's formation at the support nodes -> part of the key)
  const forms = opts.formation != null || opts.nodeFormations ? { formation: opts.formation || 1, nodeFormations: opts.nodeFormations || null } : null;
  const formSig = forms ? ctx.formNodes.map((id) => (forms.nodeFormations && forms.nodeFormations[id]) || forms.formation).join('.') : '';
  const key = `${mode}|${tier}|${order[0]}|${mainShips.map((s) => s.rosterId).sort((a, b) => a - b).join(',')}|${[...usedPool].sort((a, b) => a - b).join(',')}|${formSig}`;
  const hit = ctx.cache.get(key);
  if (hit) { ctx.stats.cacheHits++; return hit; }
  ctx.stats.builds++;
  // a ship sails in one fleet only (roster id); copies of a main-fleet ship stay available for the supports
  const taken = new Set();
  const freeShip = (s) => !mainIds.has(s.rosterId) && !taken.has(s.rosterId);
  freeShip.take = (s) => taken.add(s.rosterId);
  freeShip.release = (s) => taken.delete(s.rosterId);
  const used = new Set(usedPool);
  const plan = { mode, tier, fleets: {} };
  const R = ctx.run;
  for (const kind of order) {
    const k = R.kinds[kind];
    if (!k) continue;
    if (mode !== 'both' && mode !== kind) continue;
    if (k.mode === 'fixed') { plan.fleets[kind] = { fixed: true, label: k.label, fleet: k.fleet, cond: k.cond, type: k.type, ships: k.ships }; continue; }
    const types = R.typePref === 'auto' ? ['shelling', 'aerial'] : [R.typePref];
    // the engine's type rule decides: a fleet the builder meant as one type that reads as another (BBV + CAV >= 2 without a
    // battleship / CA = aerial; two CVLs with torpedo bombers = ASW patrol) is dropped -- its ships and items go back -- and the
    // next type is tried
    let got = null;
    for (const t of types) {
      const f = buildFleet(ctx, t, tier, freeShip, used, kind, k.cond, forms);
      if (!f) continue;
      const defs = f.ships.map((x) => shipDefOf(ctx, x));
      const info = SP.describeFleet(defs, k.cond, kind);
      // (an aerial fleet of CVLs that reads as an ASW patrol attacks surface ships as an aerial support: kept, Wave 105 §88-3)
      if (!info.error && (info.type === t || (t === 'aerial' && info.type === 'asw'))) { got = { f, defs, type: info.type }; break; }
      for (const x of f.ships) {
        freeShip.release(x.ship);
        for (const p of x.equipIds) if (p != null) used.delete(p);
      }
      ctx.stats.mismatch = (ctx.stats.mismatch || 0) + 1;
    }
    if (!got) { ctx.stats.empty++; continue; }
    plan.fleets[kind] = { fixed: false, label: tier === 'light' ? '自动编成（轻量）' : '自动编成', cond: k.cond, type: got.type, ships: got.f.ships, defs: got.defs };
  }
  plan.sig = KINDS_BUILD.filter((k) => plan.fleets[k]).map((k) => {
    const f = plan.fleets[k];
    return `${k[0]}:${f.fixed ? `F${f.ships.map((s) => s.rosterId).join('.')}` : f.ships.map((x) => `${x.ship.rosterId}[${x.equipIds.map((p) => (p == null ? '_' : p)).join(',')}]`).join('.')}/${f.cond}`;
  }).join('|') || 'none';
  ctx.cache.set(key, plan);
  return plan;
}

// engine option (plain JSON, worker safe) or null when the plan has no fleet
function toSimSupport(ctx, plan) {
  if (!plan) return null;
  const out = {};
  for (const kind of ['node', 'boss']) {
    const f = plan.fleets[kind];
    if (!f) continue;
    out[kind] = { ships: f.fixed ? f.ships : f.defs, cond: f.cond, label: f.fixed ? f.label : f.label };
  }
  return Object.keys(out).length ? out : null;
}

// result-side description (fleets with ships / items) for the TOP entries
function describe(ctx, plan, resSupport = null) {
  if (!plan) return null;
  const fleets = [];
  for (const kind of ['node', 'boss']) {
    const f = plan.fleets[kind];
    if (!f) continue;
    const defs = f.fixed ? f.ships : f.defs;
    const st = resSupport && Array.isArray(resSupport.fleets) ? resSupport.fleets.find((x) => x.kind === kind) : null;
    fleets.push({
      kind, kindLabel: SP.KIND_LABEL[kind], label: f.label, fixed: !!f.fixed, ...(f.fleet != null ? { fleet: f.fleet } : {}),
      type: f.type, typeLabel: SP.TYPE_LABEL[f.type], cond: f.cond, condLabel: SP.COND_LABEL[f.cond],
      ships: defs.map((d) => ({
        rosterId: d.rosterId, name: d.name, lv: d.lv, inExpedition: !!d.inExpedition, inDock: !!d.inDock,
        equips: (d.equips || []).map((e) => (e ? `${e.name}${e.lv ? ' ★' + e.lv : ''}${e.alv ? ' 熟练' + e.alv : ''}` : '(空)')),
        equipItems: (d.equips || []).map((e) => (e ? { id: e.id, name: e.name, lv: e.lv || 0, alv: e.alv || 0 } : null)),
        exEquip: d.exEquip ? d.exEquip.name : null,
        // (Wave 105 §88-5.1: the item itself, so a pushed fixed fleet keeps its ex-slot item)
        exEquipItem: d.exEquip ? { id: d.exEquip.id, name: d.exEquip.name, lv: d.exEquip.lv || 0, alv: d.exEquip.alv || 0 } : null,
      })),
      ...(st ? { arrivalRate: st.arrivalRate, measuredArrivalPct: st.measuredArrivalPct, damagePerSortie: st.damagePerSortie, killsPerSortie: st.killsPerSortie,
        flagKillPct: st.flagKillPct, hitRatePct: st.hitRatePct, cost: st.cost, notes: st.notes } : {}),
    });
  }
  return { mode: plan.mode, tier: plan.tier, sig: plan.sig, fleets };
}

// plain-JSON plan (exports) and back (pool ids of the same pool; fixed fleets by roster id)
function serializePlan(plan) {
  if (!plan) return null;
  const fleets = {};
  for (const kind of ['node', 'boss']) {
    const f = plan.fleets[kind];
    if (!f) continue;
    fleets[kind] = f.fixed ? { fixed: true } : { ships: f.ships.map((x) => ({ rosterId: x.ship.rosterId, equipIds: x.equipIds.slice() })) };
  }
  return { mode: plan.mode, tier: plan.tier, sig: plan.sig, fleets };
}
function planFromSerialized(ctx, raw) {
  if (!ctx || !raw) return null;
  const byId = new Map(ctx.port.ships.map((s) => [s.rosterId, s]));
  const plan = { mode: raw.mode || 'both', tier: raw.tier || 'full', fleets: {} };
  for (const kind of ['node', 'boss']) {
    const r = raw.fleets && raw.fleets[kind];
    const k = ctx.run.kinds[kind];
    if (!r || !k) continue;
    if (r.fixed) { plan.fleets[kind] = { fixed: true, label: k.label, fleet: k.fleet, cond: k.cond, type: k.type, ships: k.ships }; continue; }
    const ships = r.ships.map((x) => ({ ship: byId.get(x.rosterId), equipIds: x.equipIds.slice() }));
    if (ships.some((x) => !x.ship)) throw supportError('support plan: a ship is not in the port');
    const defs = ships.map((x) => shipDefOf(ctx, x));
    const info = SP.describeFleet(defs, k.cond, kind);
    plan.fleets[kind] = { fixed: false, label: '自动编成', cond: k.cond, type: info.type, ships, defs };
  }
  plan.sig = raw.sig;
  return plan;
}

// ---------------------------------------------------------------------------------------------------------------------
// Final comparison (support.compare / --support auto): the same main fleet with no support, en-route only, boss only and
// both (and, for cost-ratio objectives, the light automatic fleets: 2 battleships + 2 DD), paired on one CRN sample.
// ---------------------------------------------------------------------------------------------------------------------
const VARIANT_LABEL = { none: '无支援', node: '仅道中支援', boss: '仅决战支援', both: '道中 + 决战支援' };
function compareVariants(run, costObjective) {
  const out = [{ mode: 'none', tier: 'full' }];
  const has = (k) => !!run.kinds[k];
  const anyAuto = (ks) => ks.some((k) => run.kinds[k] && run.kinds[k].mode === 'auto');
  for (const m of ['node', 'boss', 'both']) {
    const ks = m === 'both' ? ['node', 'boss'] : [m];
    if (!ks.every(has)) continue;
    if (m === 'both' && !(has('node') && has('boss'))) continue;
    out.push({ mode: m, tier: 'full' });
    // both automatic: the same two fleets with the boss support picking its ships first (the builder lets the en-route support
    // pick first; where the boss battle decides more, the other split can be better)
    if (m === 'both' && run.kinds.node.mode === 'auto' && run.kinds.boss.mode === 'auto') out.push({ mode: m, tier: 'full', order: 'boss' });
    if (costObjective && anyAuto(ks)) out.push({ mode: m, tier: 'light' });
  }
  return out.map((v) => ({ ...v, label: `${VARIANT_LABEL[v.mode]}${v.order === 'boss' ? '（决战先挑船）' : ''}${v.tier === 'light' ? '（轻量：2 战舰 + 2 驱逐）' : ''}` }));
}
// rows from [{ v, res, value (objective scalar), metric (display value) }] + paired z of the metric vs no support (rate
// objectives with per-trial arrays) -> { rows, best }
function summarizeVariants(evals, metricKey, pairedCompare) {
  const none = evals.find((x) => x.v.mode === 'none');
  let best = null;
  const rows = evals.map((x) => {
    const r = x.res;
    let vsNone = null;
    if (none && x !== none && metricKey && r.trialMetrics && none.res.trialMetrics && r.trialMetrics[metricKey] && none.res.trialMetrics[metricKey]) {
      const c = pairedCompare(Array.from(none.res.trialMetrics[metricKey]), Array.from(r.trialMetrics[metricKey]), true);
      vsNone = { deltaPct: Number((c.meanDiff * 100).toFixed(1)), z: Number(c.z.toFixed(2)) };
    }
    const row = {
      mode: x.v.mode, tier: x.v.tier, ...(x.v.order ? { order: x.v.order } : {}), label: x.v.label, value: x.value, metric: x.metric,
      bossReach: r.rates.bossReach, bossS: r.rates.bossS, bossA: r.rates.bossA, ...(r.rates.tpScore != null ? { tpScore: r.rates.tpScore } : {}),
      compositeCost: r.avgCost.compositeCost, costPerBossS: r.avgCost.costPerBossS,
      supportCost: r.avgCost.supportCost ? { fuel: r.avgCost.supportCost.fuel, ammo: r.avgCost.supportCost.ammo, bauxite: r.avgCost.supportCost.bauxite } : null,
      ...(vsNone ? { vsNone } : {}),
    };
    if (!best || x.value > best.value) best = row;
    return row;
  });
  return { rows, best };
}

module.exports = {
  MODES, TYPE_PREFS, supportErrorOf: supportError, VARIANT_LABEL, compareVariants, summarizeVariants,
  normalizeSupportConstraint, validateSupportConstraint, resolveSupportRun, removeFixedGear, fixedShipPred, assertMustIncludeFree, assertRosterFree,
  createSupportContext, supportFor, toSimSupport, describe, serializePlan, planFromSerialized, supportTargets,
  _internal: { buildFleet, equipShip, KINDS_BUILD, gunShotValue, GENERIC_TARGETS, equipShellFleet, PLANE_TYPES },
};
