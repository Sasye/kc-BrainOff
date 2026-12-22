'use strict';

// Land-based air squadrons in the optimizer (Phase L, wave L4; design_lbas.md §5.1-§5.6, addendum A7 / A8 / L4 P3,
// %TEMP%\kcw\lbas\L45_CONTRACT.md `constraints.lbas`).
//
// Run level:  validateLbasConstraint (400 on bad input) -> resolveLbasRun -> createLbasContext (extended pool, fixed squadrons).
// Candidate:  cand.lbas = { squadrons: [{ planeIds: [poolId|null x4], counts: [n|null x4], targets: [a, b] }], shipIds, sig }
//   - planeIds index the LBAS pool = the ship pool (same indices, A7) + port.lbasItems (held planes; appended unless `release`,
//     in which case FC.buildActiveWarehouse already appended them to the ship pool) + virtual planes (manual mode only);
//   - shipIds = the plane ids inside the ship pool range (they are reserved: getUsedPoolIds / autoEquip reservedUids);
//   - sig = the signature suffix (candidateSignature appends `{lb:sig}` only when cand.lbas exists).
// Search:     buildDefaultLoadouts (Stage 0L static variants), retargetVariants, proposeMoves (Stage 3 swap / retarget / recon).
// Results:    toSimLbas (options.lbas for runMonteCarlo, plain JSON), describe (top[i].lbas, readable + cross-area notes).
//
// Every function here is reached only when constraints.lbas asks for LBAS (mode port / manual / auto): runs without it never
// load a plane, never draw a random number here and never change a key (pins unchanged).
// The static scores below are RANKING HEURISTICS only (which variants / moves to try); every decision that matters is taken
// by the Monte Carlo evaluation of the optimizer (paired tests), never by these numbers.

const LB = require('../rules/lbas');
const LD = require('../data/lbasData');
const { AIR_STATES } = require('../rules/constants');
const { cloneShipForSortie } = require('../rules/combat');
const { filterNodeComps } = require('../sim/sortie');
const { ENEMIES } = require('../data/maps');
const ER = require('./equipRules');

const MODES = ['off', 'port', 'manual', 'auto'];
const RAID_MODES = ['auto', 'on', 'off'];
const COND_POLICIES = ['fresh', 'asIs'];
const COUNT_POLICIES = ['full', 'asIs'];
// Stage 0L candidate types from the ship pool (design §5.4): LBAS-only types 47 陸攻 / 48 局戦・陸戦 / 49 陸偵 / 53 大型陸上機
// and 41 大型飛行艇. Shared carrier types (6 / 7 / 8 / 9 / 10 / 11 / 45 / 56 / 57 ...) from the warehouse only in Stage 3 swaps
// (fewer conflicts with the ships in Stage 1); held planes (port.lbasItems) of any type are always candidates.
const STAGE0_TYPES = new Set([41, 47, 48, 49, 53]);
const BATTLE_TYPES = new Set(['battle', 'boss', 'air_raid', 'aerial_battle']);

function lbasError(msg, statusCode = 400, code = 'INVALID_LBAS') {
  const err = new Error(msg);
  err.statusCode = statusCode;
  err.code = code;
  return err;
}
const isUnset = (v) => v === undefined || v === null || v === '';
const bossNodeOf = (mapDef) => Object.keys(mapDef.nodes || {}).find((k) => mapDef.nodes[k] && mapDef.nodes[k].type === 'boss') || null;
const sqName = (i) => `第${i + 1}航空队`;

// --- constraints.lbas validation (L45_CONTRACT; 400 on bad input) ---------------------------------------------------------
// Returns the normalized spec or null (= LBAS off: absent, false, mode 'off'). Map / port dependent checks included.
function normTargets(raw, mapDef, where) {
  if (isUnset(raw)) return null;
  const one = (t, w) => {
    let arr = typeof t === 'string' ? t.split(/[,，]/).map((x) => x.trim()).filter(Boolean) : t;
    if (!Array.isArray(arr) || arr.length < 1 || arr.length > 2) throw lbasError(`${w}: targets 需要 1 或 2 个节点（1 个 = 集中），收到 ${JSON.stringify(t)}`);
    arr = arr.map(String);
    for (const n of arr) {
      const nd = mapDef.nodes && mapDef.nodes[n];
      if (!nd) throw lbasError(`${w}: 未知目标节点 ${n}（${mapDef.id}）`);
      if (!(mapDef.lbas.distances && mapDef.lbas.distances[n] != null)) throw lbasError(`${w}: ${mapDef.id} 节点 ${n} 没有基地航空队距离数据`);
    }
    return arr.length === 1 ? [arr[0], arr[0]] : arr;
  };
  if (Array.isArray(raw) && raw.length && Array.isArray(raw[0])) return raw.map((t, i) => one(t, `${where}[${i}]`));
  return [one(raw, where)];
}
function normManualPlane(raw, where) {
  if (raw == null || raw === false) return null;
  if (typeof raw !== 'object') throw lbasError(`${where}: 机体格式无效（需要 { id, lv, alv, count } 或 null）`);
  const ref = raw.id != null ? raw.id : (raw.masterId != null ? raw.masterId : raw.name);
  const m = typeof ref === 'number' || /^#?\d+$/.test(String(ref)) ? LD.getLbasMaster(Number(String(ref).replace('#', ''))) : LD.findLbasMasterByName(ref);
  if (!m) throw lbasError(`${where}: 未知机体 ${JSON.stringify(ref)}`);
  if (!m.deployable) throw lbasError(`${where}: ${m.name} 不能配置到基地航空队（无战斗行动半径）`);
  const int = (v, lo, hi, name) => {
    if (isUnset(v)) return null;
    const n = Number(v);
    if (!Number.isInteger(n) || n < lo || n > hi) throw lbasError(`${where}: ${m.name} ${name} ${JSON.stringify(v)} 无效（${lo}~${hi}）`);
    return n;
  };
  if (!isUnset(raw.virtual) && typeof raw.virtual !== 'boolean') throw lbasError(`${where}: virtual 必须是 true / false`);
  // lv / alv null = not given (the best copy in the port); count (1..slot size) is authoritative (count = max, review P2-2)
  return { id: m.id, lv: int(raw.lv, 0, 10, '改修'), alv: int(raw.alv, 0, 7, '熟练度'), count: int(raw.count, 1, m.slotSize, '机数'), virtual: raw.virtual === true };
}
function validateLbasConstraint(raw, mapDef) {
  if (raw == null || raw === false) return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) throw lbasError('lbas 参数必须是对象 { mode: off|port|manual|auto, squadrons?, targets?, raid?, condPolicy?, countPolicy?, release? }');
  const mode = isUnset(raw.mode) ? (Array.isArray(raw.squadrons) && raw.squadrons.length ? 'manual' : null) : raw.mode;
  if (!MODES.includes(mode)) throw lbasError(`lbas.mode 无效: ${JSON.stringify(raw.mode)}（可选 off / port / manual / auto）`);
  if (!isUnset(raw.release) && typeof raw.release !== 'boolean') throw lbasError(`lbas.release 必须是 true / false（收到 ${JSON.stringify(raw.release)}）`);
  if (!isUnset(raw.virtual) && typeof raw.virtual !== 'boolean') throw lbasError(`lbas.virtual 必须是 true / false（收到 ${JSON.stringify(raw.virtual)}）`);
  if (mode === 'off') return null; // (release with mode 'off': offRelease)
  if (!mapDef || !mapDef.lbas) throw lbasError(`该海域不能使用基地航空队（${mapDef && mapDef.id}），lbas.mode 只能为 off`);
  const raid = isUnset(raw.raid) ? 'auto' : raw.raid;
  if (!RAID_MODES.includes(raid)) throw lbasError(`lbas.raid 无效: ${JSON.stringify(raw.raid)}（可选 auto / on / off）`);
  const condPolicy = isUnset(raw.condPolicy) ? 'fresh' : raw.condPolicy;
  if (!COND_POLICIES.includes(condPolicy)) throw lbasError(`lbas.condPolicy 无效: ${JSON.stringify(raw.condPolicy)}（可选 fresh / asIs）`);
  const countPolicy = isUnset(raw.countPolicy) ? 'full' : raw.countPolicy;
  if (!COUNT_POLICIES.includes(countPolicy)) throw lbasError(`lbas.countPolicy 无效: ${JSON.stringify(raw.countPolicy)}（可选 full / asIs）`);
  const maxSq = mapDef.lbas.sortieSquadrons != null ? Number(mapDef.lbas.sortieSquadrons) : 1;
  const targets = normTargets(raw.targets, mapDef, 'lbas.targets');
  if (targets && targets.length > maxSq) throw lbasError(`lbas.targets 给出 ${targets.length} 组目标，${mapDef.id} 最多出击 ${maxSq} 个基地航空队`);
  let squadrons = null;
  if (mode === 'manual') {
    if (!Array.isArray(raw.squadrons) || !raw.squadrons.length) throw lbasError('lbas.mode=manual 需要 squadrons 数组（每队 planes ≤4 + targets）');
    if (raw.squadrons.length > maxSq) throw lbasError(`${mapDef.id} 最多出击 ${maxSq} 个基地航空队（收到 ${raw.squadrons.length}）`);
    squadrons = raw.squadrons.map((sq, i) => {
      const where = `lbas.squadrons[${i}]`;
      if (!sq || typeof sq !== 'object' || !Array.isArray(sq.planes)) throw lbasError(`${where}: 需要 { planes: [...≤4], targets? }`);
      if (sq.planes.length > 4) throw lbasError(`${where}: 每个航空队最多 4 个中队（收到 ${sq.planes.length}）`);
      const planes = [0, 1, 2, 3].map((k) => normManualPlane(sq.planes[k], `${where}.planes[${k}]`));
      if (!planes.some(Boolean)) throw lbasError(`${where}: 没有机体`);
      if (sq.key != null) {
        const a = Number(String(sq.key).split('-')[0]);
        if (a !== Number(mapDef.lbas.area)) throw lbasError(`${where}.key ${sq.key} 属于 ${a} 区，${mapDef.id} 只能使用 ${mapDef.lbas.area} 区的基地航空队`);
      }
      const tg = normTargets(sq.targets, mapDef, `${where}.targets`);
      return { key: sq.key != null ? String(sq.key) : null, name: sq.name ? String(sq.name) : null, planes, targets: tg ? tg[0] : null };
    });
  } else if (raw.squadrons != null) {
    throw lbasError(`lbas.squadrons 只能与 mode=manual 一起使用（当前 mode=${mode}）`);
  }
  for (const k of ['defense', 'otherBases']) if (raw[k] != null && !Array.isArray(raw[k])) throw lbasError(`lbas.${k} 必须是数组`);
  if (raw.defense != null || raw.otherBases != null) {
    // shape check through the engine normalizer (400 INVALID_LBAS on bad planes)
    LB.normalizeLbasOptions({ squadrons: [], defense: raw.defense || [], otherBases: raw.otherBases || [] });
  }
  return { mode, raid, condPolicy, countPolicy, release: raw.release === true, virtual: raw.virtual === true, targets, squadrons, defense: raw.defense || null, otherBases: raw.otherBases || null };
}
// { mode: 'off', release: true } (CLI --lbas off --lbas-release / HTTP): no squadrons, but the ships may use the held planes
// (review P3). Validated by validateLbasConstraint.
function offRelease(constraints) {
  const l = constraints && constraints.lbas;
  return !!(l && typeof l === 'object' && !Array.isArray(l) && l.mode === 'off' && l.release === true);
}

// --- run resolution (§5.1) ---------------------------------------------------------------------------------------------
// resolveLbasRun(constraints, port, mapDef) -> null | run. Throws 400 on bad input or when the port has nothing to sortie.
function resolveLbasRun(constraints, port, mapDef) {
  const v = validateLbasConstraint(constraints && constraints.lbas, mapDef);
  if (!v) return null;
  const spec = mapDef.lbas;
  const area = Number(spec.area);
  const nSqMax = spec.sortieSquadrons != null ? Number(spec.sortieSquadrons) : 1;
  const warnings = [];
  const run = {
    mode: v.mode, release: v.release, virtual: v.virtual, raid: v.raid, condPolicy: v.condPolicy, countPolicy: v.countPolicy, area, nSq: nSqMax,
    targetsFixed: null, keys: [], names: [], portSquadrons: null, manual: null, defense: [], otherBases: [], warnings,
    hasRaid: !!spec.raid,
  };
  const portOut = (port && Array.isArray(port.airbase)) ? LB.lbasOptionsFromPort(port, mapDef, { targets: v.targets || undefined, raid: v.raid, condPolicy: v.condPolicy, countPolicy: v.countPolicy }) : null;
  if (v.mode === 'port') {
    if (!portOut || !(portOut.lbas.squadrons.length || portOut.lbas.defense.length)) {
      throw lbasError(`lbas.mode=port：港区快照中没有 ${area} 区处于出击 / 防空状态的基地航空队（需要 poi 插件 v0.3.0 导出 airbase）`);
    }
    warnings.push(...portOut.warnings);
    run.nSq = portOut.lbas.squadrons.length;
    run.portSquadrons = portOut.lbas.squadrons;
    run.keys = portOut.lbas.squadrons.map((s) => s.key);
    run.names = portOut.lbas.squadrons.map((s) => s.name || null);
    run.defense = portOut.lbas.defense;
    run.otherBases = portOut.lbas.otherBases;
    run.targetsFixed = v.targets ? portOut.lbas.squadrons.map((s) => s.targets.slice()) : null;
  } else if (v.mode === 'manual') {
    run.nSq = v.squadrons.length;
    run.manual = v.squadrons;
    run.keys = v.squadrons.map((s, i) => s.key || `${area}-${i + 1}`);
    run.names = v.squadrons.map((s) => s.name || null);
    const allGiven = v.squadrons.every((s) => s.targets);
    if (allGiven) run.targetsFixed = v.squadrons.map((s) => s.targets.slice());
    else if (v.targets) run.targetsFixed = v.squadrons.map((s, i) => (s.targets || v.targets[Math.min(i, v.targets.length - 1)]).slice());
    if (v.defense) run.defense = v.defense;
    if (v.otherBases) run.otherBases = v.otherBases;
  } else {
    // auto: as many squadrons as the map allows; the port's 防空 bases of this area stay as they are on raid maps (their planes
    // are excluded from the auto pool), other bases are not simulated (unknown after the reorganisation)
    run.keys = Array.from({ length: nSqMax }, (_, i) => `${area}-${i + 1}`);
    run.names = run.keys.map(() => null);
    if (v.targets) run.targetsFixed = Array.from({ length: nSqMax }, (_, i) => v.targets[Math.min(i, v.targets.length - 1)].slice());
    if (v.defense) run.defense = v.defense;
    else if (spec.raid && portOut) run.defense = portOut.lbas.defense;
    if (v.otherBases) run.otherBases = v.otherBases;
  }
  if (v.mode !== 'port' && v.targets && v.targets.length > run.nSq) throw lbasError(`lbas.targets 给出 ${v.targets.length} 组目标，但只有 ${run.nSq} 个航空队`);
  if (!spec.raid && run.raid === 'on') warnings.push(`${mapDef.id} 没有基地空袭，lbas.raid=on 被忽略`);
  return run;
}

// --- context: LBAS pool + fixed squadrons -----------------------------------------------------------------------------
// shipPool = the optimizer's pool (activeWarehouse items with _poolId). opts: { hqLevel, gaugePhase, gaugeLeft?, assumeHqSub, rules }
// (gaugeLeft, Wave 33d: kills left; narrows the node comp pools of the scoring heuristics like the engine).
// Pool ids of held planes (port.lbasItems uid): with `release`, FC.buildActiveWarehouse(includeLbasHeld) appended the
// (ban-filtered) held planes to the ship pool tagged _lbasUid; every other held plane (no release, or banned under release) is
// appended after the ship pool (squadrons only), so uid <-> pid goes through maps (review P2-1).
// Plane matching (review P1-2; the same rule as src/lbasIo.js, L5): a requested { id, lv?, alv? } takes the exact ★ / 熟練 copy
// when one is free, else the smallest copy with ★ >= lv and 熟練 >= alv (unspecified lv / alv: the best copy); held copies before
// warehouse copies on ties; never a relocating (配置転換中, state 2) copy, never a --ban-equip item; the simulation uses the
// copy's ACTUAL values. A plane the port cannot supply is a 400 unless the plane or lbas.virtual says `virtual: true`.
// Planes of the simulated defense / other bases are resolved the same way and reserved too (review P1-3): squadrons never use
// them, and the ship-pool ones are in every cand.lbas.shipIds (ships never take them).
function createLbasContext(run, port, mapDef, shipPool, opts = {}) {
  const items = (port && port.lbasItems) || [];
  const shipLen = shipPool.length;
  const pool = shipPool.slice();
  const pidOfUid = new Map();
  const uidOfPid = new Map();
  for (let pid = 0; pid < shipLen; pid++) {
    const e = pool[pid];
    if (e && e._lbasHeld && e._lbasUid != null) { pidOfUid.set(e._lbasUid, pid); uidOfPid.set(pid, e._lbasUid); }
  }
  items.forEach((e, uid) => {
    if (pidOfUid.has(uid)) return;
    const pid = pool.length;
    pool.push({ ...e, _poolId: pid, _lbasHeld: true, _lbasUid: uid });
    pidOfUid.set(uid, pid);
    uidOfPid.set(pid, uid);
  });
  // held plane state (count / max / cond / state / base) by uid, from port.airbase
  const heldInfo = new Map();
  for (const b of (port && port.airbase) || []) {
    for (const p of b.planes || []) {
      if (p && p.uid != null) heldInfo.set(p.uid, { count: p.count, max: p.max, cond: p.cond || 1, state: p.state != null ? p.state : 1, key: b.key || `${b.area}-${b.rid}`, area: Number(b.area), baseName: b.name || null, action: b.action });
    }
  }
  const ctx = {
    run, mapDef, spec: mapDef.lbas, area: run.area, pool, shipLen, heldCount: items.length, heldInfo,
    excluded: new Set(), baseShipIds: [], baseSim: { defense: [], otherBases: [] }, rules: opts.rules || null,
    hqLevel: opts.hqLevel != null ? opts.hqLevel : 120,
    gaugePhase: opts.gaugePhase || 'pre', gaugeLeft: opts.gaugeLeft != null ? opts.gaugeLeft : null, assumeHqSub: !!opts.assumeHqSub, bossNode: bossNodeOf(mapDef),
    profCache: new Map(), planeCache: new Map(), simCache: new Map(), fixed: null, warnings: run.warnings,
  };
  ctx.uidOfPid = (pid) => (uidOfPid.has(pid) ? uidOfPid.get(pid) : null);
  ctx.pidOfUid = (uid) => (pidOfUid.has(uid) ? pidOfUid.get(uid) : null);
  const claimed = new Set();
  const usableCopy = (pid) => {
    const e = pool[pid];
    if (!e || e._lbasVirtual) return false;
    const h = heldOf(ctx, pid);
    if (h && Number(h.state) === LD.SLOT_STATE.RELOCATING) return false;
    return !ER.isBannedItem(ctx.rules, e);
  };
  const matchPlane = (pl) => {
    let best = -1;
    let bk = null;
    for (let pid = 0; pid < pool.length; pid++) {
      const e = pool[pid];
      if (!e || e.id !== pl.id || claimed.has(pid) || !usableCopy(pid)) continue;
      const lv = e.lv || 0;
      const alv = e.alv || 0;
      if ((pl.lv != null && lv < pl.lv) || (pl.alv != null && alv < pl.alv)) continue;
      const k = [(pl.lv != null ? lv - pl.lv : 0) + (pl.alv != null ? alv - pl.alv : 0), pl.alv == null ? -alv : 0, pl.lv == null ? -lv : 0, heldOf(ctx, pid) ? 0 : 1, pid];
      let less = !bk;
      for (let i = 0; !less && i < k.length; i++) { if (k[i] !== bk[i]) { less = k[i] < bk[i]; break; } }
      if (less) { best = pid; bk = k; }
    }
    return best;
  };
  const tag = (lv, alv) => `${lv ? ` ★${lv}` : ''}${alv ? ` 熟练${alv}` : ''}`;
  const reqTag = (pl) => `${pl.lv != null ? ` ★${pl.lv}` : ''}${pl.alv != null ? ` 熟练${pl.alv}` : ''}`;
  // -> pid of the copy (claimed) or of a new virtual plane; 400 when missing and virtual is not allowed
  const resolvePlane = (pl, where) => {
    const m = LD.getLbasMaster(pl.id);
    let pid = pl.virtual ? -1 : matchPlane(pl);
    if (pid < 0) {
      if (!pl.virtual && !run.virtual) {
        const copies = pool.filter((e) => e && e.id === pl.id && !e._lbasVirtual);
        throw lbasError(`${where} ${m.name}${reqTag(pl)}：港区（仓库 ${copies.filter((e) => !e._lbasHeld).length} / 基地 ${copies.filter((e) => e._lbasHeld).length}）没有可用的个体（已排除配置转换中 / 禁用 / 已被其他中队使用的个体）；测试未持有的机体请设 virtual: true`);
      }
      pid = pool.length;
      pool.push({ ...m, lv: pl.lv || 0, alv: pl.alv || 0, _poolId: pid, _lbasVirtual: true });
      ctx.warnings.push(`${where} ${m.name}${tag(pl.lv, pl.alv)} 为虚拟机体（港区中不存在），结果仅供假设测试`);
    } else {
      const e = pool[pid];
      if ((pl.lv != null && (e.lv || 0) !== pl.lv) || (pl.alv != null && (e.alv || 0) !== pl.alv)) ctx.warnings.push(`${where} ${e.name}：港区中没有${reqTag(pl)} 的个体，使用${tag(e.lv || 0, e.alv || 0) || ' ★0 熟练0'}`);
    }
    claimed.add(pid);
    return pid;
  };
  // 1) fixed held planes (port squadrons / port bases carry uids)
  const uidPid = (p, where) => {
    const pid = ctx.pidOfUid(p.uid);
    if (pid == null || !pool[pid] || pool[pid].id !== Number(p.id)) throw lbasError(`${where}: 基地机体 uid ${p.uid} 与港区快照不一致`);
    claimed.add(pid);
    return pid;
  };
  let portSq = null;
  if (run.mode === 'port') {
    portSq = run.portSquadrons.map((s, si) => [0, 1, 2, 3].map((k) => { const p = (s.planes || [])[k]; return p && p.uid != null ? uidPid(p, `${sqName(si)} 第${k + 1}中队`) : null; }));
  }
  const baseHeld = (list) => (list || []).map((b) => (b.planes || []).map((p) => (p && p.uid != null ? uidPid(p, `基地 ${b.key || ''}`) : null)));
  const defHeld = baseHeld(run.defense);
  const othHeld = baseHeld(run.otherBases);
  // 2) manual squadrons
  if (run.mode === 'port') {
    ctx.fixedSquadrons = run.portSquadrons.map((s, si) => ({ planeIds: portSq[si], counts: [null, null, null, null], targets: s.targets.slice() }));
  } else if (run.mode === 'manual') {
    ctx.fixedSquadrons = run.manual.map((sq, si) => {
      const planeIds = sq.planes.map((pl, k) => (pl ? resolvePlane(pl, `${sqName(si)} 第${k + 1}中队`) : null));
      return {
        planeIds,
        counts: sq.planes.map((pl) => (pl && pl.count != null ? pl.count : null)),
        targets: sq.targets ? sq.targets.slice() : defaultTargetsFor(ctx, planeIds.map((pid) => (pid != null ? planeObj(ctx, pool[pid]) : null))),
      };
    });
  }
  // 3) defense / other bases: planes without uid resolved to copies (actual values simulated), all of them reserved
  const baseIds = [];
  const resolveBases = (list, held, kind) => (list || []).map((b, bi) => ({
    ...b,
    planes: (b.planes || []).map((p, k) => {
      if (!p) return null;
      let pid = held[bi][k];
      if (pid == null) pid = resolvePlane({ id: Number(p.id), lv: p.lv != null ? Number(p.lv) : null, alv: p.alv != null ? Number(p.alv) : null, virtual: !!p.virtual }, `${kind}基地 ${bi + 1} 第${k + 1}中队`);
      baseIds.push(pid);
      const e = pool[pid];
      const h = heldOf(ctx, pid);
      const out = { ...p, id: e.id, name: p.name || e.name, lv: e.lv || 0, alv: e.alv || 0 };
      if (h) out.uid = h.uid; else delete out.uid;
      if (e._lbasVirtual) out.virtual = true;
      return out;
    }),
  }));
  ctx.baseSim.defense = resolveBases(run.defense, defHeld, '防空');
  ctx.baseSim.otherBases = resolveBases(run.otherBases, othHeld, '其他');
  for (const pid of baseIds) ctx.excluded.add(pid);
  ctx.baseShipIds = [...new Set(baseIds.filter((pid) => pid < shipLen))].sort((x, y) => x - y);
  if (ctx.fixedSquadrons) ctx.fixed = makeLbas(ctx, ctx.fixedSquadrons);
  return ctx;
}

// --- plane / squadron helpers ------------------------------------------------------------------------------------------
// Full plane object (lbasData.makeLbasPlane: master stats + lv / alv), cached per id / lv / alv.
function planeObj(ctx, e) {
  const key = `${e.id}.${e.lv || 0}.${e.alv || 0}`;
  let p = ctx.planeCache.get(key);
  if (p === undefined) {
    p = LD.makeLbasPlane({ id: e.id, name: e.name, lv: e.lv || 0, alv: e.alv || 0 }) || null;
    ctx.planeCache.set(key, p);
  }
  return p;
}
function heldOf(ctx, pid) {
  const uid = ctx.uidOfPid(pid);
  return uid != null ? { uid, ...(ctx.heldInfo.get(uid) || {}) } : null;
}
// Count / max / cond / state of a pool plane in a squadron (held planes keep the port's values; others: a full new slot)
function slotInfo(ctx, pid, countOverride) {
  const e = ctx.pool[pid];
  const m = LD.getLbasMaster(e.id);
  const h = heldOf(ctx, pid);
  // an explicit manual count is authoritative under every countPolicy (count = max, review P2-2)
  const max = countOverride != null ? countOverride : (h && h.max != null ? h.max : m.slotSize);
  const count = countOverride != null ? countOverride : (h && h.count != null ? h.count : max);
  return { e, m, h, max, count, cond: h ? (h.cond || 1) : 1, state: h && h.state != null ? h.state : 1 };
}
const effCount = (ctx, si) => (Number(si.state) === LD.SLOT_STATE.RELOCATING ? 0 : (ctx.run.countPolicy === 'full' ? si.max : si.count));

// Required radius of a node for a squadron holding these master ids (mapDef.lbas.distanceOverrides, e.g. 6-4 jets at N)
function needOf(ctx, node, ids) {
  const spec = ctx.spec;
  let need = spec.distances && spec.distances[node] != null ? Number(spec.distances[node]) : null;
  if (need == null) return null;
  for (const ov of (spec.distanceOverrides || [])) {
    if (ov && ov.node === node && Array.isArray(ov.ifAnyPlaneIds) && ov.ifAnyPlaneIds.some((x) => ids.includes(Number(x)))) need = Math.min(need, Number(ov.radius));
  }
  return need;
}
// Squadron planes (objects or null) + counts -> { radius, ok(targets) }
function squadronRadius(planes, counts) {
  return LD.calcLbasRadius(planes, counts);
}
function reaches(ctx, planes, counts, targets) {
  const live = planes.filter((p, i) => p && counts[i] > 0);
  if (!live.length) return false;
  const r = squadronRadius(planes, counts).radius;
  const ids = live.map((p) => Number(p.id));
  return targets.every((n) => { const need = needOf(ctx, n, ids); return need != null && r >= need; });
}
// default targets: the boss twice when reachable, else the farthest reachable battle node (like LB.lbasOptionsFromPort)
function defaultTargetsFor(ctx, planes) {
  const counts = planes.map((p) => (p ? p.max || p.slotSize || 1 : 0));
  const r = squadronRadius(planes, counts).radius;
  const ids = planes.filter(Boolean).map((p) => Number(p.id));
  const b = ctx.bossNode;
  if (b && needOf(ctx, b, ids) != null && needOf(ctx, b, ids) <= r) return [b, b];
  let best = null;
  for (const [k, nd] of Object.entries(ctx.mapDef.nodes || {})) {
    if (!nd || !BATTLE_TYPES.has(nd.type)) continue;
    const need = needOf(ctx, k, ids);
    if (need != null && need <= r && (!best || need > best.need || (need === best.need && k > best.k))) best = { k, need };
  }
  return best ? [best.k, best.k] : (b ? [b, b] : []);
}

// cand.lbas object (frozen shape; never mutated after creation: moves build a new one)
function makeLbas(ctx, squadrons) {
  const sq = squadrons.map((s) => ({ planeIds: s.planeIds.slice(0, 4), counts: (s.counts || [null, null, null, null]).slice(0, 4), targets: s.targets.slice(0, 2) }));
  const shipIds = [];
  // ship-pool range (with `release` the held planes are inside it too and get reserved the same way)
  for (const s of sq) for (const pid of s.planeIds) if (pid != null && pid < ctx.shipLen) shipIds.push(pid);
  // + the ship-pool planes of the simulated defense / other bases (review P1-3)
  for (const pid of ctx.baseShipIds || []) if (!shipIds.includes(pid)) shipIds.push(pid);
  shipIds.sort((a, b) => a - b);
  const asIsCond = ctx.run.condPolicy === 'asIs';
  const sig = sq.map((s) => s.planeIds.map((pid, k) => {
    if (pid == null) return '_';
    const si = slotInfo(ctx, pid, s.counts[k]);
    const n = effCount(ctx, si);
    return `${si.e.id}.${si.e.lv || 0}.${si.e.alv || 0}x${n}${asIsCond ? `c${si.cond}` : ''}${si.e._lbasVirtual ? 'v' : ''}`;
  }).join(',') + '@' + s.targets.join(',')).join('/');
  return { squadrons: sq, shipIds, sig };
}
function cloneLbas(lb) {
  return lb ? { squadrons: lb.squadrons.map((s) => ({ planeIds: s.planeIds.slice(), counts: s.counts.slice(), targets: s.targets.slice() })), shipIds: lb.shipIds.slice(), sig: lb.sig } : lb;
}
const allPlaneIds = (lb) => (lb ? lb.squadrons.flatMap((s) => s.planeIds.filter((x) => x != null)) : []);

// options.lbas (plain JSON, structured-clone safe) for runMonteCarlo; cached per signature + planes (two equal planes share a signature;
// the plan shows which one)
function toSimLbas(ctx, lb) {
  const key = `${lb.sig}|${lb.squadrons.map((q) => q.planeIds.join('.')).join('/')}`;
  const hit = ctx.simCache.get(key);
  if (hit) return hit;
  const out = {
    squadrons: lb.squadrons.map((s, i) => ({
      key: ctx.run.keys[i] || `${ctx.area}-${i + 1}`,
      ...(ctx.run.names[i] ? { name: ctx.run.names[i] } : {}),
      planes: s.planeIds.map((pid, k) => {
        if (pid == null) return null;
        const si = slotInfo(ctx, pid, s.counts[k]);
        const o = { id: si.e.id, name: si.e.name, lv: si.e.lv || 0, alv: si.e.alv || 0, count: si.count, max: si.max, cond: si.cond, state: si.state };
        if (si.h) o.uid = si.h.uid;
        if (si.e._lbasVirtual) o.virtual = true;
        return o;
      }),
      targets: s.targets.slice(),
    })),
    defense: ctx.baseSim.defense,
    otherBases: ctx.baseSim.otherBases,
    raid: ctx.run.raid,
    condPolicy: ctx.run.condPolicy,
    countPolicy: ctx.run.countPolicy,
  };
  if (ctx.simCache.size > 5000) ctx.simCache.clear();
  ctx.simCache.set(key, out);
  return out;
}

// Resolve `lb` against the ship ids of a candidate (exclusivity): a plane a ship already uses is replaced by an unused copy
// of the same id (closest lv / alv), else dropped. Returns `lb` itself when nothing collides.
function attachLbas(ctx, lb, shipUsed) {
  if (!lb) return lb;
  if (!lb.shipIds.some((pid) => shipUsed.has(pid))) return lb;
  const taken = new Set([...shipUsed, ...allPlaneIds(lb)]);
  const squadrons = lb.squadrons.map((s) => ({
    ...s,
    planeIds: s.planeIds.map((pid) => {
      if (pid == null || !shipUsed.has(pid)) return pid;
      const e = ctx.pool[pid];
      let best = -1, bd = Infinity;
      for (let q = 0; q < ctx.pool.length; q++) {
        if (taken.has(q) || ctx.pool[q].id !== e.id || !eligible(ctx, q, false)) continue;
        const d = Math.abs((ctx.pool[q].lv || 0) - (e.lv || 0)) * 8 + Math.abs((ctx.pool[q].alv || 0) - (e.alv || 0));
        if (d < bd) { bd = d; best = q; }
      }
      if (best >= 0) { taken.add(best); return best; }
      return null;
    }),
  }));
  return makeLbas(ctx, squadrons);
}
// Every squadron holds a plane and reaches its targets (prepareLbas would accept it)
function lbasValid(ctx, lb) {
  return !!lb && lb.squadrons.every((s) => s.planeIds.some((pid) => pid != null) && squadronValueOf(ctx, s) > -Infinity);
}

// --- static scoring (ranking heuristics only; see header) ------------------------------------------------------------
const expOf = (spec) => (spec ? spec[0] * spec[2] + spec[1] * (1 - spec[2]) : 1);
// Enemy profile of a node: comp-weighted targets (category, armor, HP, boss / installation multipliers at expectation, design
// §5.4 "boss / installation multipliers at expectation") and the enemy fighter power vs LBAS (LB.enemyFleetFP, M§4.1; main +
// escort fleets of an enemy combined fleet).
function nodeProfile(ctx, node) {
  if (ctx.profCache.has(node)) return ctx.profCache.get(node);
  const nd = ctx.mapDef.nodes[node];
  let prof = null;
  if (nd && BATTLE_TYPES.has(nd.type) && nd.comps && nd.comps.length) {
    const comps = filterNodeComps(nd.comps, ctx.hqLevel, ctx.gaugePhase, ctx.gaugeLeft != null ? { assumeHqSub: ctx.assumeHqSub, gaugeLeft: ctx.gaugeLeft } : { assumeHqSub: ctx.assumeHqSub });
    const totW = comps.reduce((a, c) => a + (c.weight != null ? c.weight : 1), 0) || 1;
    const targets = [];
    let efpAvg = 0, efpMax = 0;
    for (const c of comps) {
      const w = (c.weight != null ? c.weight : 1) / totW;
      const ships = [...(c.ships || []), ...(c.escort || [])].map((id) => (ENEMIES[id] ? cloneShipForSortie(ENEMIES[id], true) : null)).filter(Boolean);
      if (!ships.length) continue;
      const efp = LB.enemyFleetFP(ships);
      efpAvg += w * efp;
      if (efp > efpMax) efpMax = efp;
      for (const s of ships) {
        const cat = LB.targetCat(s);
        targets.push({ w: w / ships.length, cat, sub: cat === 'SUB', inst: cat === 'INST', armor: s.armor || 0, hp: s.maxHp || 1, bossMod: expOf(LB.bossModSpec(s)), instMod: expOf(LB.instModSpec(s)) });
      }
    }
    prof = { node, type: nd.type, efpAvg, efpMax, targets };
  }
  ctx.profCache.set(node, prof);
  return prof;
}
// Expected damage of one slot (n planes) vs a node profile: target-category mix x LB power formulas (EN-LB, M§4.5-§4.8)
// minus armor, capped by the target's HP; ASW-capable planes vs subs (M§4.2 roleOf), non-attackers 0.
function slotStrikeValue(p, n, prof) {
  if (!p || !(n > 0) || !prof) return 0;
  let v = 0;
  for (const t of prof.targets) {
    let pw = 0;
    if (t.sub) {
      if (!p.isAswCapable) continue;
      const r = LB.modAswRange(p);
      pw = LB.aswPower(p, n, { modAsw: (r[0] + r[1]) / 2 }).post;
    } else if (!p.isAttacker) {
      continue;
    } else if (t.inst) {
      pw = LB.installationPower(p, n, { instMod: t.instMod }).post;
    } else {
      pw = LB.antiShipPower(p, n, t.cat, { bossMod: t.bossMod }).post;
    }
    v += t.w * Math.min(t.hp, Math.max(0, pw - t.armor));
  }
  return v;
}
// Stage-1 survival at an air state: 1 − E[own loss] = 1 − (C/6 + C/4)/10 (LB.ownStage1Loss expectation, M§4.1, AIR_STATES C)
const survivalOf = (state) => 1 - ((AIR_STATES[state].C * 5) / 12) / 10;
// Squadron value over its two waves: Σ slot strike × survival at the air state vs the node's comp-weighted enemy FP.
function squadronValue(ctx, planes, counts, targets) {
  if (!reaches(ctx, planes, counts, targets)) return -Infinity;
  const fp = LB.lbasSortieFP(planes, counts);
  let v = 0;
  for (const node of targets) {
    const prof = nodeProfile(ctx, node);
    if (!prof) continue;
    const surv = survivalOf(LB.calcAirState(fp, prof.efpAvg));
    for (let i = 0; i < planes.length; i++) v += slotStrikeValue(planes[i], counts[i], prof) * surv;
  }
  return v + fp * 1e-3; // tiny fighter-power tie-break
}
function squadronValueOf(ctx, s) {
  const planes = s.planeIds.map((pid) => (pid != null ? planeObj(ctx, ctx.pool[pid]) : null));
  const counts = s.planeIds.map((pid, k) => (pid != null ? effCount(ctx, slotInfo(ctx, pid, s.counts[k])) : 0));
  return squadronValue(ctx, planes, counts, s.targets);
}

// Eligible pool ids for sortie squadrons: deployable, not relocating, not banned, not reserved for defense / other bases.
// stage0: ship-pool items only of STAGE0_TYPES (held planes of any type always).
function eligible(ctx, pid, stage0) {
  if (ctx.excluded.has(pid)) return false;
  const e = ctx.pool[pid];
  if (!e || e._lbasVirtual) return false;
  const m = LD.getLbasMaster(e.id);
  if (!m || !m.deployable) return false;
  const h = heldOf(ctx, pid);
  if (h && Number(h.state) === LD.SLOT_STATE.RELOCATING) return false;
  if (ER.isBannedItem(ctx.rules, e)) return false; // --ban-equip also bans the item from the squadrons (design §5.2)
  if (stage0 && !h && !STAGE0_TYPES.has(m.type2)) return false;
  return true;
}

// Greedy squadron: nF fighters (best sortie FP), attackers by static value, optional range extender (recon, M§2) in the last
// slot. Returns { planeIds, counts, targets } or null when the targets cannot be reached.
// `forced` (optional pid): a plane that is always taken first (e.g. a jet that lowers the boss distance, distanceOverrides);
// the other planes then only need the radius that applies with it in the squadron.
function buildSquadron(ctx, avail, targets, nF, withRecon, forced = null) {
  const objs = new Map(avail.map((pid) => [pid, planeObj(ctx, ctx.pool[pid])]));
  const slotN = (pid) => effCount(ctx, slotInfo(ctx, pid, null));
  const profs = targets.map((n) => nodeProfile(ctx, n)).filter(Boolean);
  const strike = (pid) => profs.reduce((a, pr) => a + slotStrikeValue(objs.get(pid), slotN(pid), pr), 0);
  const baseNeed = Math.max(...targets.map((n) => needOf(ctx, n, []) || 0));
  let recon = null;
  if (withRecon) {
    const recs = avail.filter((pid) => { const p = objs.get(pid); return p && p.isRangeExtender && !p.isRotorNoExtend; });
    recs.sort((a, b) => {
      const pa = objs.get(a), pb = objs.get(b);
      return (pb.type2 === 49) - (pa.type2 === 49) || pb.radius - pa.radius || (pb.los || 0) - (pa.los || 0) || a - b;
    });
    recon = recs.length ? recs[0] : null;
    if (recon == null) return null;
  }
  const rR = recon != null ? objs.get(recon).radius : null;
  const effR = (r) => (rR != null && rR > r ? r + Math.min(LD.RANGE_EXT_CAP, LD.roundHalfUp(Math.sqrt(rR - r))) : r);
  const okRange = (pid) => {
    const p = objs.get(pid);
    if (!p || (recon != null && p.isRotorNoExtend)) return false;
    const ids = forced != null ? [Number(p.id), Number(ctx.pool[forced].id)] : [Number(p.id)];
    const need = Math.max(...targets.map((n) => needOf(ctx, n, ids) || 0));
    return effR(p.radius) >= Math.min(need, forced != null ? need : baseNeed);
  };
  const taken = new Set(recon != null ? [recon] : []);
  const chosen = [];
  if (forced != null) {
    if (!okRange(forced) || taken.has(forced)) return null;
    taken.add(forced);
    chosen.push(forced);
  }
  const fighters = avail.filter((pid) => { const p = objs.get(pid); return p && p.isFighterType && !p.isAttacker && okRange(pid); })
    .map((pid) => ({ pid, fp: LD.lbasSortieSlotFP(objs.get(pid), slotN(pid)) }))
    .sort((a, b) => b.fp - a.fp || a.pid - b.pid);
  for (const f of fighters) {
    if (chosen.length >= nF + (forced != null ? 1 : 0)) break;
    if (!taken.has(f.pid)) { taken.add(f.pid); chosen.push(f.pid); }
  }
  const slots = 4 - (recon != null ? 1 : 0);
  const attackers = avail.filter((pid) => !taken.has(pid) && okRange(pid))
    .map((pid) => ({ pid, v: strike(pid) })).filter((x) => x.v > 0)
    .sort((a, b) => b.v - a.v || a.pid - b.pid);
  for (const a of attackers) {
    if (chosen.length >= slots) break;
    if (!taken.has(a.pid)) { taken.add(a.pid); chosen.push(a.pid); }
  }
  if (!chosen.length) return null;
  const planeIds = [...chosen, ...(recon != null ? [recon] : [])];
  while (planeIds.length < 4) planeIds.push(null);
  const s = { planeIds, counts: [null, null, null, null], targets: targets.slice() };
  if (!(squadronValueOf(ctx, s) > -Infinity)) return null;
  return s;
}

// Stage 0L (§5.4): <= 6 static variants (fighters 0 / 1 / 2 x without / with a range extender), squadrons built in order from
// the eligible pool minus `shipUsed` (ids used by the base candidate's ships). Targets: fixed, else boss x2 (or the farthest
// reachable battle node). Sorted by static value; the caller evaluates them (Monte Carlo) and keeps the best.
function buildDefaultLoadouts(ctx, shipUsed, maxVariants = 6) {
  const run = ctx.run;
  if (run.mode !== 'auto') return ctx.fixed ? [{ lb: ctx.fixed, desc: run.mode === 'port' ? '陆航(港区配置)' : '陆航(指定配置)' }] : [];
  const out = [];
  const seen = new Set();
  const avail0 = [];
  for (let pid = 0; pid < ctx.pool.length; pid++) if (!shipUsed.has(pid) && eligible(ctx, pid, true)) avail0.push(pid);
  // distanceOverrides (6-4: 橘花改 / 噴式景雲改 -> boss radius 2): variants built around the best such plane
  const ovIds = new Set();
  for (const ov of ctx.spec.distanceOverrides || []) for (const x of ov.ifAnyPlaneIds || []) ovIds.add(Number(x));
  const jets = avail0.filter((pid) => ovIds.has(Number(ctx.pool[pid].id)));
  const jet = jets.length ? jets.sort((x, y) => planeObj(ctx, ctx.pool[y]).bomb - planeObj(ctx, ctx.pool[x]).bomb || x - y)[0] : null;
  const combos = [];
  for (const nF of [1, 0, 2]) for (const withRecon of [false, true]) combos.push({ nF, withRecon, forced: null });
  if (jet != null) for (const nF of [1, 0]) combos.push({ nF, withRecon: false, forced: jet });
  for (const { nF, withRecon, forced } of combos) {
    {
      const used = new Set();
      const squadrons = [];
      for (let si = 0; si < run.nSq; si++) {
        const avail = avail0.filter((pid) => !used.has(pid));
        let targets = run.targetsFixed ? run.targetsFixed[Math.min(si, run.targetsFixed.length - 1)] : null;
        if (!targets) {
          const b = ctx.bossNode;
          targets = b ? [b, b] : [];
        }
        let s = targets.length ? buildSquadron(ctx, avail, targets, nF, withRecon, si === 0 && forced != null && avail.includes(forced) ? forced : null) : null;
        if (forced != null && si === 0 && !s) break;
        if (!s && !run.targetsFixed) {
          // boss out of reach for every candidate: the farthest reachable battle node (like lbasOptionsFromPort)
          const objs = avail.map((pid) => planeObj(ctx, ctx.pool[pid]));
          const tg = defaultTargetsFor(ctx, objs.slice(0, 1).concat(objs.filter((p) => p && p.isRangeExtender).slice(0, 1)));
          if (tg.length && tg[0] !== ctx.bossNode) s = buildSquadron(ctx, avail, tg, nF, withRecon);
        }
        if (!s) break;
        s.planeIds.forEach((pid) => { if (pid != null) used.add(pid); });
        squadrons.push(s);
      }
      if (!squadrons.length) continue;
      const lb = makeLbas(ctx, squadrons);
      if (seen.has(lb.sig)) continue;
      seen.add(lb.sig);
      out.push({ lb, v: squadrons.reduce((a, s) => a + squadronValueOf(ctx, s), 0), desc: `陆航默认(战斗机${nF}${withRecon ? '+侦察' : ''}${forced != null ? `+${ctx.pool[forced].name}` : ''})`, jet: forced != null });
    }
  }
  out.sort((a, b) => b.v - a.v);
  // the best jet variant always gets a slot (the static score cannot see the shorter-range planes it enables)
  const kept = out.slice(0, maxVariants);
  const bestJet = out.find((x) => x.jet);
  if (bestJet && !kept.includes(bestJet)) kept[kept.length - 1] = bestJet;
  return kept.map((x) => ({ lb: x.lb, desc: x.desc }));
}

// Battle nodes of the candidate's route worth a wave (reach >= 15% of sorties, not the boss), most dangerous first
// (retreat rate at the node, then enemy fighter power vs LBAS). `ev` = a runMonteCarlo result of the candidate.
function routeTargetNodes(ctx, ev, limit = 2) {
  if (!ev || !ev.nodeStats) return [];
  const retreat = new Map((ev.retreatByNode || []).map((x) => [x.node, x.rate]));
  const list = [];
  for (const [k, st] of Object.entries(ev.nodeStats)) {
    const nd = ctx.mapDef.nodes[k];
    if (!nd || nd.type === 'boss' || !BATTLE_TYPES.has(nd.type) || !(st.reach >= 15)) continue;
    if (needOf(ctx, k, []) == null && !(ctx.spec.distanceOverrides || []).some((o) => o && o.node === k)) continue;
    const prof = nodeProfile(ctx, k);
    list.push({ k, danger: (retreat.get(k) || 0) + (prof ? prof.efpAvg / 100 : 0) });
  }
  list.sort((a, b) => b.danger - a.danger || (a.k < b.k ? -1 : 1));
  return list.slice(0, limit).map((x) => x.k);
}
// Target variants of `lb` (targets not fixed): per squadron {boss x2, boss + X, X x2} for the route's dangerous nodes X
// within the squadron's radius (design §5.4 lbasRetarget).
function retargetVariants(ctx, lb, ev, limit = 4) {
  if (ctx.run.targetsFixed || !lb) return [];
  const xs = routeTargetNodes(ctx, ev, 2);
  const b = ctx.bossNode;
  const out = [];
  const seen = new Set([lb.sig]);
  lb.squadrons.forEach((s, si) => {
    const opts = [];
    if (b) opts.push([b, b]);
    for (const x of xs) { if (b) opts.push([b, x]); opts.push([x, x]); }
    for (const tg of opts) {
      if (tg.join(',') === s.targets.join(',')) continue;
      const ns = { ...s, targets: tg };
      if (!(squadronValueOf(ctx, ns) > -Infinity)) continue; // unreachable
      const squadrons = lb.squadrons.map((q, qi) => (qi === si ? ns : q));
      const nl = makeLbas(ctx, squadrons);
      if (seen.has(nl.sig)) continue;
      seen.add(nl.sig);
      out.push({ lb: nl, desc: `陆航${sqName(si)}目标→${tg[0] === tg[1] ? `${tg[0]}集中` : tg.join('/')}`, kind: 'retarget' });
    }
  });
  return out.slice(0, limit);
}

// Stage 3 neighbourhood (§5.4): swap (auto), retarget (targets not fixed), recon for range (auto). `shipUsed` = pool ids used by
// the candidate's ships. Deterministic order; at most `limit` proposals.
function proposeMoves(ctx, lb, shipUsed, ev, limit = 8) {
  if (!lb) return [];
  const out = [];
  const auto = ctx.run.mode === 'auto';
  const retargets = retargetVariants(ctx, lb, ev, 3);
  const swaps = [];
  const recons = [];
  if (auto) {
    const inLbas = new Set(allPlaneIds(lb));
    const free = [];
    for (let pid = 0; pid < ctx.pool.length; pid++) if (!shipUsed.has(pid) && !inLbas.has(pid) && eligible(ctx, pid, false)) free.push(pid);
    // dedupe equivalent items (same id / lv / alv / held state) so the scan stays small
    const uniq = [];
    const seenK = new Set();
    for (const pid of free) {
      const si = slotInfo(ctx, pid, null);
      const k = `${si.e.id}.${si.e.lv || 0}.${si.e.alv || 0}.${effCount(ctx, si)}`;
      if (seenK.has(k)) continue;
      seenK.add(k);
      uniq.push(pid);
    }
    lb.squadrons.forEach((s, si) => {
      const base = squadronValueOf(ctx, s);
      for (let k = 0; k < 4; k++) {
        let best = null;
        for (const pid of uniq) {
          const ns = { ...s, planeIds: s.planeIds.map((x, i) => (i === k ? pid : x)), counts: s.counts.map((x, i) => (i === k ? null : x)) };
          const v = squadronValueOf(ctx, ns);
          if (v > base * 1.0001 + 1e-6 && (!best || v > best.v)) best = { pid, v, ns };
        }
        if (best) {
          const squadrons = lb.squadrons.map((q, qi) => (qi === si ? best.ns : q));
          const cur = s.planeIds[k] != null ? ctx.pool[s.planeIds[k]].name : '空';
          swaps.push({ lb: makeLbas(ctx, squadrons), desc: `陆航${sqName(si)}格${k + 1}:${cur}→${ctx.pool[best.pid].name}`, kind: 'swap', gain: best.v - base });
        }
      }
      // recon for range: the best out-of-range attacker + the best range extender replace the two weakest slots
      const hasExt = s.planeIds.some((pid) => pid != null && planeObj(ctx, ctx.pool[pid]).isRangeExtender);
      if (!hasExt) {
        const profs = s.targets.map((n) => nodeProfile(ctx, n)).filter(Boolean);
        const strikeOf = (pid) => { const p = planeObj(ctx, ctx.pool[pid]); const n = effCount(ctx, slotInfo(ctx, pid, null)); return profs.reduce((a, pr) => a + slotStrikeValue(p, n, pr), 0); };
        const ext = uniq.filter((pid) => { const p = planeObj(ctx, ctx.pool[pid]); return p.isRangeExtender && !p.isRotorNoExtend; })
          .sort((a, b) => planeObj(ctx, ctx.pool[b]).radius - planeObj(ctx, ctx.pool[a]).radius || a - b)[0];
        const far = uniq.filter((pid) => pid !== ext && strikeOf(pid) > 0)
          .filter((pid) => { const p = planeObj(ctx, ctx.pool[pid]); return !reaches(ctx, [p], [effCount(ctx, slotInfo(ctx, pid, null))], s.targets); })
          .sort((a, b) => strikeOf(b) - strikeOf(a) || a - b)[0];
        if (ext != null && far != null) {
          const order = [0, 1, 2, 3].sort((a, b) => {
            const va = s.planeIds[a] == null ? -1 : strikeOf(s.planeIds[a]);
            const vb = s.planeIds[b] == null ? -1 : strikeOf(s.planeIds[b]);
            return va - vb || a - b;
          });
          const ids = s.planeIds.slice();
          ids[order[0]] = far;
          ids[order[1]] = ext;
          const ns = { ...s, planeIds: ids, counts: s.counts.map((x, i) => (i === order[0] || i === order[1] ? null : x)) };
          const v = squadronValueOf(ctx, ns);
          if (v > squadronValueOf(ctx, s)) {
            const squadrons = lb.squadrons.map((q, qi) => (qi === si ? ns : q));
            recons.push({ lb: makeLbas(ctx, squadrons), desc: `陆航${sqName(si)}+${ctx.pool[ext].name}延程带${ctx.pool[far].name}`, kind: 'recon' });
          }
        }
      }
    });
    swaps.sort((a, b) => b.gain - a.gain);
  }
  // interleave: swap, retarget, recon, swap, ...
  const lists = [swaps, retargets, recons];
  const seen = new Set([lb.sig]);
  for (let i = 0; out.length < limit && lists.some((l) => i < l.length); i++) {
    for (const l of lists) {
      if (i < l.length && out.length < limit && !seen.has(l[i].lb.sig)) { seen.add(l[i].lb.sig); out.push(l[i]); }
    }
  }
  return out;
}

// --- enemy fighter power after LBAS (addendum A8) -----------------------------------------------------------------------
// node -> avgEnemyFpAfter / avgEnemyFpBefore from the engine's result.lbas.nodes (only nodes LBAS actually lowered).
// estimateRouteAirTarget scales the enemy FP of those nodes by it (gated: only passed in LBAS runs).
function fpScaleFromResult(res) {
  const nodes = res && res.lbas && res.lbas.nodes;
  if (!nodes) return null;
  const out = {};
  for (const [k, x] of Object.entries(nodes)) {
    if (x && x.avgEnemyFpBefore > 0 && x.avgEnemyFpAfter != null && x.avgEnemyFpAfter < x.avgEnemyFpBefore) {
      out[k] = Math.max(0, Math.min(1, x.avgEnemyFpAfter / x.avgEnemyFpBefore));
    }
  }
  return Object.keys(out).length ? out : null;
}

// --- result description (top[i].lbas; L45 contract) --------------------------------------------------------------------
// Readable planes (name ★ 熟练 count), targets, radius / FP, the origin of every plane (in place / other base / other area /
// warehouse / virtual) and the one-time deployment bauxite (api_cost x slot size, M§1.4) of planes not already in that base.
// Cross-area use (L4 P3): a plane held by a base of another area must be removed there and redeployed in this area
// (配置転換 time before it can sortie, "?" duration not modelled).
function describe(ctx, lb, lbasRes) {
  if (!lb) return null;
  const notes = [];
  let deployBauxite = 0;
  const sim = toSimLbas(ctx, lb);
  const squadrons = lb.squadrons.map((s, si) => {
    const key = sim.squadrons[si].key;
    const planes = [];
    const origins = [];
    const pobjs = [];
    const counts = [];
    s.planeIds.forEach((pid, k) => {
      if (pid == null) { planes.push('(空)'); origins.push(null); pobjs.push(null); counts.push(0); return; }
      const si2 = slotInfo(ctx, pid, s.counts[k]);
      const n = effCount(ctx, si2);
      const e = si2.e;
      planes.push(`${e.name}${e.lv ? ` ★${e.lv}` : ''}${e.alv ? ` 熟练${e.alv}` : ''} ×${n}`);
      pobjs.push(planeObj(ctx, e));
      counts.push(n);
      const h = si2.h;
      const bx = LD.deployBauxiteOf(e.id);
      let origin;
      if (e._lbasVirtual) {
        origin = '虚拟（港区中不存在）';
      } else if (h && h.key === key) {
        origin = `原基地 ${h.key}`;
      } else if (h && h.area === ctx.area) {
        origin = `调自 ${h.key}（同海域换基地，需重新部署，部署铝 ${bx}）`;
        deployBauxite += bx;
      } else if (h) {
        origin = `跨海域调自 ${h.key}（${h.area} 区基地：需先解除配置再在 ${ctx.area} 区部署，配置转换期间不能出击，部署铝 ${bx}）`;
        deployBauxite += bx;
        notes.push(`${sqName(si)} ${e.name} 来自 ${h.area} 区基地 ${h.key}（跨海域调用）`);
      } else {
        origin = `仓库（部署铝 ${bx}）`;
        deployBauxite += bx;
      }
      origins.push(origin);
    });
    const rad = squadronRadius(pobjs, counts);
    return {
      key, name: sim.squadrons[si].name || sqName(si), targets: s.targets.slice(), focus: s.targets[0] === s.targets[1],
      planes, origins, radius: rad.radius, radiusBonus: rad.bonus, fpSortie: LB.lbasSortieFP(pobjs, counts),
    };
  });
  if (deployBauxite > 0) notes.push(`新部署 / 调动机体的一次性部署铝合计 ${deployBauxite}（不计入每次出击成本）`);
  if (ctx.run.mode === 'port' && ctx.run.release) notes.push('release：未出击的基地机体可分配给舰娘');
  return {
    mode: ctx.run.mode,
    squadrons,
    defense: (ctx.baseSim.defense || []).map((b) => ({ key: b.key, planes: (b.planes || []).map((p) => (p ? `${p.name || LD.getLbasMaster(p.id).name} ×${p.count != null ? p.count : ''}` : '(空)')) })),
    raid: ctx.run.raid, condPolicy: ctx.run.condPolicy, countPolicy: ctx.run.countPolicy,
    deployBauxite,
    cost: lbasRes && lbasRes.cost ? lbasRes.cost : null,
    notes,
    warnings: lbasRes && Array.isArray(lbasRes.warnings) ? lbasRes.warnings.slice() : [],
    options: sim,
  };
}

module.exports = {
  MODES,
  validateLbasConstraint,
  offRelease,
  lbasValid,
  resolveLbasRun,
  createLbasContext,
  makeLbas,
  cloneLbas,
  allPlaneIds,
  toSimLbas,
  attachLbas,
  nodeProfile,
  squadronValueOf,
  buildDefaultLoadouts,
  routeTargetNodes,
  retargetVariants,
  proposeMoves,
  fpScaleFromResult,
  describe,
  _internal: { needOf, reaches, slotStrikeValue, survivalOf, eligible, buildSquadron, defaultTargetsFor, planeObj, slotInfo },
};
