'use strict';
// Wave 28 (Phase C): equipment rules --ban-equip / --require-equip (design_C §3).
// - ban: filtered out of the warehouse at the optimizer entry points (applyEquipRulesToPort), and stripped from the
//   (cloned) ships' own slots / reinforcement slot, so no operator can ever pick a banned item. No ban -> same port object.
// - require "<cat>[+<cat>…]>=N[@spread]": repaired into candidates (repairCandidate / repairEquipped) and enforced by a gate
//   in Stage 3 (tryMove / race candValid) and before Stage 4. Counting = main slots + reinforcement slot (aircraft count
//   even with 0 planes in the slot: an assumption, wiki pages do not state a plane-count requirement for event gear).
const {
  STYPE, ETYPE, ASW_SYNERGY_DC_IDS, ASW_SYNERGY_DCP_IDS, PASSIVE_SONAR_IDS, STYPE_ZH,
} = require('../rules/constants');
const { canEquipMaster, canEquipExSlotMaster, loadWctfItems, normName, slotAllows } = require('../data/portLoader');

const NOAP_IDS = new Set([258, 259]);
const SWORDFISH_IDS = new Set([242, 243, 244]);
const SINGLE_SEAT_RECON_IDS = new Set([118, 521]); // 紫雲 / 紫雲(熟練): single-seat, no Sanma effect (zh / wikiwiki 2026)
const TORP_SQD_LOOKOUT = 412;
const MAIN_GUN_TYPES = new Set([1, 2, 3, 38]);

// Category predicates (item = warehouse entry { id, type2, ... })
const CATS = {
  DC: { label: '爆雷(含投射机/迫击炮)', pred: (e) => e.type2 === ETYPE.DEPTH_CHARGE },
  DCP: { label: '爆雷投射机', pred: (e) => ASW_SYNERGY_DCP_IDS.has(e.id) },
  PUREDC: { label: '爆雷(非投射机)', pred: (e) => ASW_SYNERGY_DC_IDS.has(e.id) },
  SONAR: { label: '声呐', pred: (e) => e.type2 === ETYPE.SONAR || e.type2 === ETYPE.LARGE_SONAR },
  ASONAR: { label: '声呐(主动)', pred: (e) => (e.type2 === ETYPE.SONAR || e.type2 === ETYPE.LARGE_SONAR) && !PASSIVE_SONAR_IDS.has(e.id) },
  LIGHT: { label: '探照灯/夜间要员', pred: (e) => e.type2 === ETYPE.SEARCHLIGHT || e.type2 === ETYPE.LARGE_SEARCHLIGHT || NOAP_IDS.has(e.id) },
  LOOKOUT: { label: '见张员', pred: (e) => e.type2 === ETYPE.LOOKOUT },
  RECON2: { label: '水侦(复座)', pred: (e) => e.type2 === ETYPE.SEAPLANE_RECON && !SINGLE_SEAT_RECON_IDS.has(e.id) },
  SPB: { label: '水爆', pred: (e) => e.type2 === ETYPE.SEAPLANE_BOMBER },
  SWORDFISH: { label: 'Swordfish', pred: (e) => SWORDFISH_IDS.has(e.id) },
  AUTOGYRO: { label: '旋翼机', pred: (e) => e.type2 === ETYPE.AUTOGYRO },
  PATROL: { label: '哨戒机', pred: (e) => e.type2 === ETYPE.ASW_PATROL },
  FLYINGBOAT: { label: '大艇', pred: (e) => e.type2 === ETYPE.FLYING_BOAT },
  RATION: { label: '战斗粮食', pred: (e) => e.type2 === ETYPE.RATION },
};
// FISH = union of the Sanma gear categories (default = 2026 rules; a preset year may override the list)
const FISH_DEFAULT = ['LIGHT', 'ASONAR', 'LOOKOUT', 'RECON2', 'SPB', 'SWORDFISH', 'AUTOGYRO', 'PATROL', 'FLYINGBOAT', 'RATION'];
const CAT_NAMES = [...Object.keys(CATS), 'FISH'];

function badInput(msg, code = 'INVALID_OPTIMIZER_INPUT') {
  const err = new Error(msg);
  err.statusCode = 400;
  err.code = code;
  return err;
}
function catDef(name, fishList) {
  if (name === 'FISH') {
    const list = (fishList && fishList.length ? fishList : FISH_DEFAULT).filter((c) => CATS[c]);
    const preds = list.map((c) => CATS[c].pred);
    return { label: '渔具', pred: (e) => preds.some((p) => p(e)), members: list };
  }
  return CATS[name] ? { ...CATS[name], members: [name] } : null;
}
// One token -> { key, label, pred }: category alias / t<type2> / #<id> / exact equipment name (start2 / wctf, normName)
function parseToken(tok, fishList, flag) {
  const t = String(tok).trim();
  const up = t.toUpperCase();
  const cd = catDef(up, fishList);
  if (cd) return { key: up, label: cd.label, pred: cd.pred };
  let m = /^T(\d+)$/i.exec(t);
  if (m) { const ty = Number(m[1]); return { key: `t${ty}`, label: `类型${ty}`, pred: (e) => e.type2 === ty }; }
  m = /^#(\d+)$/.exec(t);
  if (m) {
    const id = Number(m[1]);
    const it = loadWctfItems().byId.get(id);
    return { key: `#${id}`, label: it ? it.name : `#${id}`, pred: (e) => e.id === id };
  }
  const it = loadWctfItems().byNorm.get(normName(t));
  if (it) return { key: `#${it.id}`, label: it.name, pred: (e) => e.id === it.id };
  throw badInput(`${flag} 无法识别 "${t}"（可用: ${CAT_NAMES.join(', ')} / t<类型> / #<id> / 装备名）`);
}
const splitList = (raw) => (Array.isArray(raw) ? raw : String(raw).split(/[,，]+/)).map((x) => String(x).trim()).filter(Boolean);

// { ban, require, fish } (strings or arrays) -> null (no rule) | { ban, banTokens, require, sig, text }
function parseEquipRules(input = {}) {
  const fishList = input.fish || null;
  let ban = null;
  const banTokens = [];
  if (input.ban != null && input.ban !== '' && !(Array.isArray(input.ban) && !input.ban.length)) {
    const toks = splitList(input.ban);
    if (!toks.length) throw badInput('--ban-equip 不能为空');
    for (const tk of toks) banTokens.push(parseToken(tk, fishList, '--ban-equip'));
    const preds = banTokens.map((x) => x.pred);
    ban = (e) => !!e && preds.some((p) => p(e));
  }
  let require = null;
  if (input.require != null && input.require !== '' && !(Array.isArray(input.require) && !input.require.length)) {
    require = [];
    for (const raw of splitList(input.require)) {
      const m = /^(.+?)\s*(>=|≥|＞＝)\s*(\d+)\s*(@spread)?$/i.exec(raw);
      if (!m) throw badInput(`--require-equip 无法解析 "${raw}"（格式: 类别[+类别]>=N[@spread]，如 LIGHT>=2,ASONAR>=2,FISH>=6@spread）`);
      const n = Number(m[3]);
      if (!(n >= 1 && n <= 30)) throw badInput(`--require-equip "${raw}" 的数量需为 1~30`);
      const parts = m[1].split('+').map((x) => x.trim()).filter(Boolean).map((x) => parseToken(x, fishList, '--require-equip'));
      const preds = parts.map((x) => x.pred);
      require.push({
        keys: parts.map((x) => x.key),
        label: parts.map((x) => x.label).join('+'),
        pred: (e) => !!e && preds.some((p) => p(e)),
        n,
        spread: !!m[4],
        text: `${parts.map((x) => x.label).join('+')}≥${n}${m[4] ? '(分散)' : ''}`,
      });
    }
    if (!require.length) require = null;
  }
  if (!ban && !require) return null;
  const sig = `b:${banTokens.map((x) => x.key).join(',')}|r:${(require || []).map((r) => `${r.keys.join('+')}>=${r.n}${r.spread ? '@s' : ''}`).join(',')}|f:${(fishList || FISH_DEFAULT).join('+')}`;
  return { ban, banTokens, banLabels: banTokens.map((x) => x.label), require, sig, text: describeRules({ banTokens, require }) };
}
function describeRules(r) {
  const parts = [];
  if (r.banTokens && r.banTokens.length) parts.push(`禁用 [${r.banTokens.map((x) => x.label).join(', ')}]`);
  if (r.require && r.require.length) parts.push(`必带 ${r.require.map((x) => x.text).join(', ')}`);
  return parts.join(' | ');
}
// Rules from optimizer constraints (banEquip / requireEquip / fishGearCats); null when absent
function rulesFromConstraints(c = {}) {
  return parseEquipRules({ ban: c.banEquip, require: c.requireEquip, fish: c.fishGearCats || null });
}

// Ban: filtered copy of the port (warehouse / allWarehouse; cloned ships lose banned items in main and reinforcement slots,
// so materializeCandidate / autoEquipFleet can never re-insert a banned exEquip). Idempotent: an already filtered port is
// returned as is; no ban -> the same object.
function applyEquipRulesToPort(port, rules) {
  if (!rules || !rules.ban || !port) return port;
  if (port._equipBanSig === rules.sig) return port;
  const ban = rules.ban;
  const keep = (e) => !ban(e);
  const warehouse = (port.warehouse || []).filter(keep);
  const allWarehouse = port.allWarehouse ? port.allWarehouse.filter(keep) : port.allWarehouse;
  let stripped = 0;
  const ships = (port.ships || []).map((s) => {
    const out = stripBannedFromShip(s, rules);
    if (out !== s) stripped++;
    return out;
  });
  const removed = (port.allWarehouse || port.warehouse || []).filter((e) => ban(e));
  const out = {
    ...port,
    warehouse,
    allWarehouse,
    ships,
    shipByRosterId: new Map(ships.map((x) => [x.rosterId, x])),
    _equipBanSig: rules.sig,
    equipBanInfo: { removedItems: removed.length, removedKinds: new Set(removed.map((e) => e.id)).size, strippedShips: stripped },
  };
  return out;
}

// One ship without its banned items (same object when nothing is banned on it). A reinforcement slot freed by the ban is
// marked '已开未装' so the Stage 3 free exSlot fill can use it.
function stripBannedFromShip(s, rules) {
  if (!s || !rules || !rules.ban) return s;
  const ban = rules.ban;
  const hitEx = !!(s.exEquip && ban(s.exEquip));
  const hit = (s.equips || []).some((e) => e && ban(e)) || hitEx;
  if (!hit) return s;
  return {
    ...s,
    equips: (s.equips || []).map((e) => (e && ban(e) ? null : e)),
    exEquip: hitEx ? null : s.exEquip,
    ...(hitEx ? { rawExSlot: '已开未装', exSlotOpened: true } : {}),
  };
}

// --- counting ---
const isCarrierStype = (st) => st === STYPE.CV || st === STYPE.CVL || st === STYPE.CVB;
// ships = [{ stype, equips: [item|null], exEquip: item|null }] -> { ok, results: [{ text, have, need, ships, ok }] }
function countReq(ships, req) {
  const results = [];
  let ok = true;
  for (const r of req || []) {
    let have = 0;
    let withShips = 0;
    for (const s of ships) {
      let c = 0;
      for (const e of s.equips || []) if (e && r.pred(e)) c++;
      if (s.exEquip && r.pred(s.exEquip)) c++;
      have += c;
      if (c > 0) withShips++;
    }
    const needShips = r.spread ? Math.min(r.n, ships.length) : 0;
    const okR = have >= r.n && withShips >= needShips;
    if (!okR) ok = false;
    results.push({ text: r.text, have, need: r.n, ships: withShips, needShips, ok: okR });
  }
  return { ok, results, deficits: results.filter((x) => !x.ok) };
}

// Item score inside a category (higher = preferred)
function itemScore(e, ship) {
  let sc = 0;
  if (e.type2 === ETYPE.LARGE_SEARCHLIGHT) sc = 300;
  else if (e.type2 === ETYPE.SEARCHLIGHT) sc = 250;
  else if (NOAP_IDS.has(e.id)) sc = 150;
  else if (e.type2 === ETYPE.SONAR || e.type2 === ETYPE.LARGE_SONAR) sc = 200 + (e.asw || 0) * 5;
  else if (e.type2 === ETYPE.LOOKOUT) sc = 180 + (e.id === TORP_SQD_LOOKOUT && [STYPE.DD, STYPE.CL, STYPE.CLT, STYPE.CT].includes(ship.stype) ? 20 : 0);
  else sc = 100 + (e.los || 0) * 5 + (e.asw || 0) * 2;
  return sc + (e.lv || 0);
}
const canTake = (ship, e) => {
  // 水雷戦隊 熟練見張員 only on DD / CL / CLT / CT (design_C §3.1)
  if (e.id === TORP_SQD_LOOKOUT && ![STYPE.DD, STYPE.CL, STYPE.CLT, STYPE.CT].includes(ship.stype)) return false;
  return canEquipMaster(ship, e);
};

// Core repair on a pool-index view. view.ships = [{ ship, eq: [pid|null], ex: pid|null }]; pool[pid] = item; used = Set(pid).
// Deterministic. Returns { ok, changed, deficits }.
function repairView(view, pool, used, req) {
  if (!req || !req.length) return { ok: true, changed: false, deficits: [] };
  const locked = new Set();
  let changed = false;
  // v.exFixed: a reinforcement item that is not a pool item (kept by the ship itself): counted, never replaced or overwritten
  const asShips = () => view.ships.map((v) => ({ stype: v.ship.stype, equips: v.eq.map((p) => (p != null ? pool[p] : null)), exEquip: v.ex != null ? pool[v.ex] : (v.exFixed || null) }));
  for (const r of req) {
    // items already satisfying this requirement stay where they are (later requirements cannot evict them)
    for (const v of view.ships) {
      for (const p of v.eq) if (p != null && r.pred(pool[p])) locked.add(p);
      if (v.ex != null && r.pred(pool[v.ex])) locked.add(v.ex);
    }
    for (let guard = 0; guard < 40; guard++) {
      const cnt = countReq(asShips(), [r]).results[0];
      if (cnt.ok) break;
      const shipHas = view.ships.map((v) => v.eq.some((p) => p != null && r.pred(pool[p])) || (v.ex != null && r.pred(pool[v.ex])) || (!!v.exFixed && r.pred(v.exFixed)));
      const needSpread = r.spread && cnt.ships < cnt.needShips;
      const emptyCount = (v) => v.eq.filter((p) => p == null).length;
      const order = view.ships.map((v, i) => i).sort((a, b) => {
        if (needSpread && shipHas[a] !== shipHas[b]) return shipHas[a] ? 1 : -1;
        const ea = emptyCount(view.ships[a]) > 0 ? 1 : 0;
        const eb = emptyCount(view.ships[b]) > 0 ? 1 : 0;
        if (ea !== eb) return eb - ea;
        return b - a; // later ships first (flagship last)
      });
      let placed = false;
      for (const si of order) {
        if (needSpread && shipHas[si]) continue;
        const v = view.ships[si];
        const ship = v.ship;
        // best free item this ship can carry
        let best = -1;
        let bestSc = -Infinity;
        for (let pid = 0; pid < pool.length; pid++) {
          if (used.has(pid)) continue;
          const e = pool[pid];
          if (!r.pred(e) || !canTake(ship, e)) continue;
          const sc = itemScore(e, ship);
          if (sc > bestSc) { bestSc = sc; best = pid; }
        }
        let bestEx = -1;
        let bestExSc = -Infinity;
        if (ship.exSlotOpened && !v.exFixed) {
          for (let pid = 0; pid < pool.length; pid++) {
            if (used.has(pid)) continue;
            const e = pool[pid];
            if (!r.pred(e) || !canEquipExSlotMaster(ship, e)) continue;
            if (e.id === TORP_SQD_LOOKOUT && ![STYPE.DD, STYPE.CL, STYPE.CLT, STYPE.CT].includes(ship.stype)) continue;
            const sc = itemScore(e, ship);
            if (sc > bestExSc) { bestExSc = sc; bestEx = pid; }
          }
        }
        // 1) empty main slot (Wave 51: one the per-slot table allows; else an empty slot when the held items can be re-arranged
        //    around it -- EA.legalizeSlots moves them, nothing is dropped since slotsFitAdd holds)
        if (best >= 0) {
          const EA = require('./equipAssign');
          let k = v.eq.findIndex((p, j) => p == null && slotAllows(ship, pool[best], j));
          if (k < 0 && EA.slotsFitAdd(ship, v.eq, pool[best], (p) => pool[p])) k = v.eq.findIndex((p) => p == null);
          if (k >= 0) {
            v.eq[k] = best;
            const lg = EA.legalizeSlots(ship, v.eq, (p) => pool[p], { protect: locked });
            if (lg.changed) { lg.arr.forEach((p, j) => { v.eq[j] = p; }); for (const d of lg.dropped) used.delete(d); }
            used.add(best); locked.add(best); placed = true; changed = true; break;
          }
        }
        // 2) empty reinforcement slot
        if (bestEx >= 0 && v.ex == null) { v.ex = bestEx; used.add(bestEx); locked.add(bestEx); placed = true; changed = true; break; }
        // 3) replace a non-locked main slot (never slot 0, never the ship's only main gun / torpedo); carriers: smallest plane slot
        if (best >= 0) {
          const mainGuns = v.eq.filter((p) => p != null && MAIN_GUN_TYPES.has(pool[p].type2)).length;
          const torps = v.eq.filter((p) => p != null && pool[p].type2 === ETYPE.TORPEDO).length;
          // (Wave 42 review: a BBV / CAV seaplane in the larger slot 4 is replaced after the side slot 3, as before the move)
          let idxs = require('./equipAssign').trailingSlotOrder(ship, v.eq.length).filter((k) => k >= 1);
          if (isCarrierStype(ship.stype)) {
            const planes = ship.slotPlanes || [];
            idxs = v.eq.map((_, k) => k).filter((k) => k >= 1).sort((a, b) => (planes[a] || 0) - (planes[b] || 0) || b - a);
          }
          let slot = -1;
          for (const k of idxs) {
            const p = v.eq[k];
            if (p == null || locked.has(p)) continue;
            const cur = pool[p];
            if (!slotAllows(ship, pool[best], k)) continue; // (Wave 51: per-slot table)
            if (MAIN_GUN_TYPES.has(cur.type2) && mainGuns <= 1) continue;
            if (cur.type2 === ETYPE.TORPEDO && torps <= 1) continue;
            slot = k;
            break;
          }
          if (slot >= 0) {
            used.delete(v.eq[slot]);
            v.eq[slot] = best;
            used.add(best);
            locked.add(best);
            placed = true;
            changed = true;
            break;
          }
        }
        // 4) replace a non-locked reinforcement item
        if (bestEx >= 0 && v.ex != null && !locked.has(v.ex)) {
          used.delete(v.ex);
          v.ex = bestEx;
          used.add(bestEx);
          locked.add(bestEx);
          placed = true;
          changed = true;
          break;
        }
      }
      if (!placed) break;
    }
  }
  const fin = countReq(asShips(), req);
  return { ok: fin.ok, changed, deficits: fin.deficits };
}

// Global candidate (slots / equipIds / exEquipPoolId over `pool`), repaired in place
// (Phase L: planes the candidate's land-based squadrons hold in the ship pool, cand.lbas.shipIds, are never taken)
function repairCandidate(cand, pool, req) {
  if (!req || !req.length) return { ok: true, changed: false, deficits: [] };
  const used = new Set();
  if (cand.lbas && cand.lbas.shipIds) for (const p of cand.lbas.shipIds) used.add(p);
  for (const sl of cand.slots) {
    for (const p of sl.equipIds) if (p != null) used.add(p);
    if (sl.exEquipPoolId != null) used.add(sl.exEquipPoolId);
  }
  const view = { ships: cand.slots.map((sl) => ({
    ship: sl.ship,
    eq: sl.equipIds.slice(),
    ex: sl.exEquipPoolId != null ? sl.exEquipPoolId : null,
    // materializeCandidate keeps a ship's own exEquip when that item id is not tracked in the pool
    exFixed: sl.exEquipPoolId == null && sl.ship.exEquip && !pool.some((e) => e.id === sl.ship.exEquip.id) ? sl.ship.exEquip : null,
    sl,
  })) };
  const out = repairView(view, pool, used, req);
  if (out.changed) {
    for (const v of view.ships) {
      v.sl.equipIds = v.eq;
      if ((v.sl.exEquipPoolId != null ? v.sl.exEquipPoolId : null) !== v.ex) {
        v.sl.exEquipPoolId = v.ex;
        v.sl.exEquipAdded = v.ex != null && !(v.sl.ship.exEquip && v.sl.ship.exEquip.id === pool[v.ex].id);
      }
    }
  }
  return out;
}
// autoEquipFleet result (items carry _uid = warehouse index), repaired in place; new items get the autoEquip pool shape
// (Phase L: `reserved` = warehouse indices held by land-based squadrons, autoEquipFleet profile.reservedUids; absent -> none)
function repairEquipped(result, warehouse, req, reserved = null) {
  if (!req || !req.length) return { ok: true, changed: false, deficits: [] };
  const used = new Set(reserved || []);
  const uidOf = (e) => (e && e._uid != null ? e._uid : null);
  for (const s of result) {
    for (const e of s.equips) if (uidOf(e) != null) used.add(e._uid);
    if (uidOf(s.exEquip) != null) used.add(s.exEquip._uid);
  }
  const view = { ships: result.map((s) => ({ ship: s, eq: s.equips.map(uidOf), ex: uidOf(s.exEquip), exFixed: s.exEquip && uidOf(s.exEquip) == null ? s.exEquip : null, s })) };
  const before = view.ships.map((v) => ({ eq: v.eq.slice(), ex: v.ex }));
  const out = repairView(view, warehouse, used, req);
  if (out.changed) {
    const mk = (i) => ({ fp: 0, torp: 0, aa: 0, asw: 0, bomb: 0, acc: 0, los: 0, eva: 0, armor: 0, lv: 0, alv: 0, ...warehouse[i], _uid: i, _used: true });
    view.ships.forEach((v, si) => {
      v.eq.forEach((p, k) => { if (p !== before[si].eq[k]) v.s.equips[k] = p != null ? mk(p) : null; });
      if (v.ex !== before[si].ex) v.s.exEquip = v.ex != null ? mk(v.ex) : null;
    });
  }
  return out;
}

// Phase L (design_lbas §5.2): one item under the run's --ban-equip rules (the LBAS planner filters its pool with it;
// --require-equip keeps counting ship slots only)
function isBannedItem(rules, item) {
  return !!(rules && rules.ban && item && rules.ban(item));
}

// Stage 1 skeleton feasibility (greedy, optimistic): each requirement needs N matching free items that at least one fleet
// ship can carry, and with @spread min(N, fleet size) capable ships. Cached per (requirement, ship master).
function makeSkeletonChecker(pool, req) {
  if (!req || !req.length) return null;
  const perReq = req.map((r) => {
    const items = pool.filter((e) => r.pred(e));
    const kinds = [];
    const seen = new Set();
    for (const e of items) { const k = `${e.id}|${e.lv || 0}`; if (!seen.has(k)) { seen.add(k); kinds.push(e); } } // (★: the ex slot takes some items only improved)
    return { r, items, kinds, cache: new Map() };
  });
  const capable = (pr, ship) => {
    const key = `${ship.masterId}|${ship.stype}|${ship.exSlotOpened ? 1 : 0}`;
    if (pr.cache.has(key)) return pr.cache.get(key);
    const v = pr.kinds.some((e) => canTake(ship, e) || (ship.exSlotOpened && canEquipExSlotMaster(ship, e)));
    pr.cache.set(key, v);
    return v;
  };
  return (ships) => {
    const reasons = [];
    for (const pr of perReq) {
      const cap = ships.filter((s) => capable(pr, s));
      const usable = pr.items.filter((e) => cap.some((s) => canTake(s, e) || (s.exSlotOpened && canEquipExSlotMaster(s, e)))).length;
      const needShips = pr.r.spread ? Math.min(pr.r.n, ships.length) : 1;
      if (usable < pr.r.n || cap.length < needShips) {
        reasons.push({ text: pr.r.text, available: usable, poolTotal: pr.items.length, capableShips: cap.length, needShips });
      }
    }
    return { ok: !reasons.length, reasons };
  };
}
// 422 message when no skeleton / template can satisfy the requirements
function infeasibleText(req, pool) {
  const parts = (req || []).map((r) => {
    const items = pool.filter((e) => r.pred(e));
    const master = loadWctfItems();
    void master;
    return `${r.text}（仓库可用 ${items.length} 件）`;
  });
  return `装备约束无法满足：${parts.join('；')}`;
}

// Gear summary of one plan for display: counts per category (only the categories asked for)
function gearCounts(ships, cats, fishList) {
  const out = {};
  for (const c of cats) {
    const d = catDef(c, fishList);
    if (!d) continue;
    let n = 0;
    for (const s of ships) {
      for (const e of s.equips || []) if (e && d.pred(e)) n++;
      if (s.exEquip && d.pred(s.exEquip)) n++;
    }
    out[c] = { label: d.label, n };
  }
  return out;
}
// TOP entry ships (equipItems / exEquipItem ids) -> item views with type2 for gearCounts
function shipsFromOutput(shipsOut) {
  const byId = loadWctfItems().byId;
  const it = (x) => (x ? { ...(byId.get(x.id) || {}), id: x.id, lv: x.lv || 0 } : null);
  return (shipsOut || []).map((s) => ({ equips: (s.equipItems || []).map(it), exEquip: it(s.exEquipItem) }));
}
const stypeNames = (stypes) => stypes.map((t) => STYPE_ZH[t] || t).join('/');

module.exports = {
  isBannedItem,
  CATS,
  CAT_NAMES,
  FISH_DEFAULT,
  catDef,
  parseEquipRules,
  rulesFromConstraints,
  describeRules,
  applyEquipRulesToPort,
  stripBannedFromShip,
  countReq,
  repairView,
  repairCandidate,
  repairEquipped,
  makeSkeletonChecker,
  infeasibleText,
  gearCounts,
  shipsFromOutput,
  stypeNames,
};
