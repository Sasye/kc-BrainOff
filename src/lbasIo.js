'use strict';

// Phase L (LBAS), wave L5: request parsing, plane resolution, inventory and output helpers shared by src/cli.js and
// src/server.js (design_lbas.md §6.1 / §6.2, addendum P3 L5, %TEMP%\kcw\lbas\L45_CONTRACT.md).
//
// Nothing here runs unless a request carries an LBAS spec (CLI --lbas / --lbas-file, HTTP body.lbas): the default sim / opt
// paths never call into this module, so their output stays bit-identical (pins).
//
// Request shape (normalized; CLI flags and HTTP bodies both become this):
//   { mode: 'off' | 'port' | 'manual' | 'auto',
//     squadrons: [ { planes: [ token | null ] (<= 4), targets: [node] | [node, node] | null } ],      // manual
//     targets: [[node(, node)], ...] | null,     // port / auto: fixed targets (one list = every squadron); manual: fallback
//     defense: 'port' | 'none' | [ { planes: [token | null] } ],   // manual mode only (port mode takes the port's bases)
//     raid: 'auto' | 'on' | 'off', condPolicy: 'fresh' | 'asIs', countPolicy: 'full' | 'asIs', virtual: bool, release: bool }
//   token = { id, name, lv?, alv?, count? } (lv / alv / count only when given explicitly)
//
// CLI squadron grammar (one --lbas per squadron in wave order, or several squadrons separated by ';'):
//   "<plane>[, <plane> ...] [@ <target>[,<target>]]"
//   plane  = name (ja / zh, exact; a unique partial match is accepted) | #id | 空 (empty slot), followed by optional
//            ★n / ☆n (improvement), 熟练n / 熟練n / alvN (proficiency 0-7), *n / ×n (planes in the slot, default = slot size);
//   target = node letters; one target = focus (both waves on that node). Plane separators: , ， 、 |
//   e.g.  --lbas "一式戦 隼II型(64戦隊) 熟練7, 一式陸攻(野中隊), 銀河★4, 二式陸上偵察機 @ N"
//         --lbas "#225,#170,#187,#311@N,N;#170*15,#168,#187,#138@M"

const LD = require('./data/lbasData');
const LB = require('./engine/lbas');
const PL = require('./data/portLoader');

const MODES = ['off', 'port', 'manual', 'auto'];
const RAID_MODES = ['auto', 'on', 'off'];
const COND_ALIASES = { fresh: 'fresh', asis: 'asIs', port: 'asIs', snapshot: 'asIs' };
const COUNT_ALIASES = { full: 'full', asis: 'asIs', port: 'asIs', current: 'asIs' };
// Default proficiency of a virtual plane without an explicit 熟练 (hypothetical testing, design §6.1 --lbas-virtual)
const VIRTUAL_DEFAULT_ALV = 7;

function ioError(msg) {
  const err = new Error(msg);
  err.statusCode = 400;
  err.code = 'INVALID_LBAS';
  return err;
}

const normName = (s) => PL.normName(String(s || ''));

// ---------------------------------------------------------------------------------------------------------------------
// Plane / squadron tokens
// ---------------------------------------------------------------------------------------------------------------------
let deployableCache = null;
function deployableMasters() {
  if (deployableCache) return deployableCache;
  const out = [];
  for (let id = 1; id < 1500; id++) {
    const m = LD.getLbasMaster(id);
    if (m && m.deployable) out.push(m);
  }
  deployableCache = out;
  return out;
}

// Name / #id -> LBAS master (exact via lbasData, else a unique partial match over deployable planes)
function resolveMaster(query, where) {
  const q = String(query == null ? '' : query).trim();
  if (!q) throw ioError(`${where}: 机体名为空`);
  let m = LD.findLbasMasterByName(q);
  if (!m) {
    const nq = normName(q);
    const hits = nq ? deployableMasters().filter((x) => normName(x.name).includes(nq) || normName(x.jaName).includes(nq)) : [];
    if (hits.length === 1) [m] = hits;
    else if (hits.length > 1) {
      const exact = hits.filter((x) => normName(x.name) === nq || normName(x.jaName) === nq);
      if (exact.length === 1) [m] = exact;
      else throw ioError(`${where}: 机体 "${q}" 匹配到多个（${hits.slice(0, 8).map((x) => `${x.name} #${x.id}`).join('、')}${hits.length > 8 ? ' 等' : ''}），请写全名或用 #id`);
    }
  }
  if (!m) throw ioError(`${where}: 未知机体 "${q}"（可写日文 / 中文全名或 #装备id）`);
  if (!m.deployable) throw ioError(`${where}: ${m.name} (#${m.id}) 不能配置到基地航空队（无战斗行动半径）`);
  return m;
}

const intIn = (v, lo, hi, what, where) => {
  const n = typeof v === 'number' ? v : (/^\d+$/.test(String(v).trim()) ? Number(String(v).trim()) : NaN);
  if (!Number.isInteger(n) || n < lo || n > hi) throw ioError(`${where}: ${what} ${JSON.stringify(v)} 无效（需为 ${lo}~${hi} 的整数）`);
  return n;
};

// "銀河★4 熟練7 *15" / "#187" / "空" -> token | null
function parsePlaneToken(raw, where) {
  let s = String(raw == null ? '' : raw).trim();
  if (!s) throw ioError(`${where}: 机体为空（空中队请写「空」）`);
  if (/^(空|-|empty|none|null)$/i.test(s)) return null;
  const out = {};
  for (let guard = 0; guard < 8; guard++) {
    let m = s.match(/\s*[★☆]\s*(\d+)\s*$/);
    if (m) { if (out.lv != null) throw ioError(`${where}: ★ 重复`); out.lv = intIn(m[1], 0, 10, '改修 ★', where); s = s.slice(0, m.index).trim(); continue; }
    m = s.match(/\s*(?:熟练|熟練|alv)\s*(\d+)\s*$/i);
    if (m) { if (out.alv != null) throw ioError(`${where}: 熟练 重复`); out.alv = intIn(m[1], 0, 7, '熟练', where); s = s.slice(0, m.index).trim(); continue; }
    m = s.match(/\s*[*×]\s*(\d+)\s*$/);
    if (m) { if (out.count != null) throw ioError(`${where}: 机数重复`); out.count = intIn(m[1], 1, 18, '机数', where); s = s.slice(0, m.index).trim(); continue; }
    break;
  }
  const mst = resolveMaster(s, where);
  if (out.count != null && out.count > mst.slotSize) throw ioError(`${where}: ${mst.name} 每中队最多 ${mst.slotSize} 架（收到 *${out.count}）`);
  return { id: mst.id, name: mst.name, ...out };
}

// Plane object from an HTTP body: { id | name, lv?, alv?, count? } | "token string" | null
function planeFromObject(raw, where) {
  if (raw == null || raw === false || raw === '') return null;
  if (typeof raw === 'string') return parsePlaneToken(raw, where);
  if (typeof raw !== 'object' || Array.isArray(raw)) throw ioError(`${where}: 机体格式无效（需要 { id | name, lv?, alv?, count? }、字符串或 null）`);
  const q = raw.id != null && raw.id !== '' ? `#${String(raw.id).replace(/^#/, '')}` : raw.name;
  if (q == null || q === '') throw ioError(`${where}: 机体需要 id 或 name`);
  const mst = resolveMaster(q, where);
  const tok = { id: mst.id, name: mst.name };
  if (raw.lv != null && raw.lv !== '') tok.lv = intIn(raw.lv, 0, 10, '改修 ★', where);
  if (raw.alv != null && raw.alv !== '') tok.alv = intIn(raw.alv, 0, 7, '熟练', where);
  if (raw.count != null && raw.count !== '') {
    tok.count = intIn(raw.count, 1, 18, '机数', where);
    if (tok.count > mst.slotSize) throw ioError(`${where}: ${mst.name} 每中队最多 ${mst.slotSize} 架（收到 ${tok.count}）`);
  }
  return tok;
}

// "N,M" / "N M" / ["N","M"] -> ['N', 'M'] (1-2 nodes, uppercase)
function parseTargetList(raw, where) {
  if (raw == null || raw === '') return null;
  const list = (Array.isArray(raw) ? raw : String(raw).split(/[,，\s]+/)).map((x) => String(x).trim().toUpperCase()).filter(Boolean);
  if (!list.length) return null;
  if (list.length > 2) throw ioError(`${where}: 目标最多 2 个节点（第1波,第2波；1 个 = 集中），收到 ${list.join(',')}`);
  for (const n of list) if (!/^[A-Z][A-Z0-9]*$/.test(n)) throw ioError(`${where}: 目标节点 "${n}" 无效`);
  return list;
}
// "N,M;J" / [['N','M'],['J']] / ['N','M'] -> [['N','M'], ['J']]
function parseTargetsArg(raw, where = 'lbas targets') {
  if (raw == null || raw === '') return null;
  if (Array.isArray(raw)) {
    if (!raw.length) return null;
    if (raw.every((x) => Array.isArray(x))) return raw.map((x, i) => parseTargetList(x, `${where}[${i}]`) || (() => { throw ioError(`${where}[${i}]: 目标为空`); })());
    return [parseTargetList(raw, where)];
  }
  return String(raw).split(/[;；]/).map((x) => x.trim()).filter(Boolean).map((x, i) => parseTargetList(x, `${where} 第${i + 1}组`));
}

// "<planes> @ <targets>" -> { planes, targets }
function parseSquadronSpec(str, where) {
  const s = String(str == null ? '' : str).trim();
  if (!s) throw ioError(`${where}: 航空队配置为空`);
  const parts = s.split(/[@＠]/);
  if (parts.length > 2) throw ioError(`${where}: "@" 只能出现一次（机体 @ 目标）`);
  const tokens = parts[0].split(/[,，、|]/).map((x) => x.trim());
  while (tokens.length && tokens[tokens.length - 1] === '') tokens.pop();
  if (!tokens.length || tokens.every((x) => x === '')) throw ioError(`${where}: 没有机体`);
  if (tokens.length > 4) throw ioError(`${where}: 每个航空队最多 4 个中队（收到 ${tokens.length}）`);
  const planes = tokens.map((t, i) => parsePlaneToken(t, `${where} 第${i + 1}中队`));
  if (!planes.some(Boolean)) throw ioError(`${where}: 没有机体`);
  const targets = parts.length === 2 ? parseTargetList(parts[1], `${where} 目标`) : null;
  if (parts.length === 2 && !targets) throw ioError(`${where}: "@" 后缺少目标节点`);
  return { planes, targets };
}

function normCond(v, where) {
  if (v == null || v === '') return 'fresh';
  const k = COND_ALIASES[String(v).toLowerCase()];
  if (!k) throw ioError(`${where} 无效: ${JSON.stringify(v)}（可选 fresh / asIs）`);
  return k;
}
function normCount(v, where) {
  if (v == null || v === '') return 'full';
  const k = COUNT_ALIASES[String(v).toLowerCase()];
  if (!k) throw ioError(`${where} 无效: ${JSON.stringify(v)}（可选 full / asIs）`);
  return k;
}
function normRaid(v, where) {
  if (v == null || v === '') return 'auto';
  if (!RAID_MODES.includes(String(v))) throw ioError(`${where} 无效: ${JSON.stringify(v)}（可选 auto / on / off）`);
  return String(v);
}

// ---------------------------------------------------------------------------------------------------------------------
// Request builders
// ---------------------------------------------------------------------------------------------------------------------
const LBAS_SUB_FLAGS = ['--lbas-targets', '--lbas-raid', '--lbas-cond', '--lbas-count', '--lbas-defense', '--lbas-virtual', '--lbas-release'];

// CLI flags -> request | null (no --lbas / --lbas-file). `kind` 'sim' | 'opt'.
function requestFromCliFlags(flags, kind, extra = {}) {
  const specs = flags['--lbas'] == null ? [] : [].concat(flags['--lbas']);
  const file = flags['--lbas-file'];
  if (!specs.length && file == null) {
    const stray = LBAS_SUB_FLAGS.filter((k) => flags[k] != null);
    if (stray.length) throw ioError(`${stray.join(' / ')} 需要配合 --lbas port|${kind === 'opt' ? 'auto|' : ''}"<机体,...>@<节点>" 或 --lbas-file 使用`);
    return null;
  }
  let req;
  if (file != null) {
    if (specs.length) throw ioError('--lbas 与 --lbas-file 不能同时使用');
    let obj;
    try {
      obj = JSON.parse(require('fs').readFileSync(String(file), 'utf8'));
    } catch (err) {
      throw ioError(`无法读取 --lbas-file ${file}: ${err.message}`);
    }
    req = requestFromBody(obj, kind);
  } else {
    const lower = specs.map((s) => String(s).trim());
    const modeWord = lower.length === 1 && MODES.includes(lower[0].toLowerCase()) ? lower[0].toLowerCase() : null;
    if (!modeWord && lower.some((s) => MODES.includes(s.toLowerCase()))) throw ioError('--lbas port|auto|off 不能与手动航空队配置混用');
    req = { mode: modeWord || 'manual', squadrons: [], targets: null, defense: 'none', raid: 'auto', condPolicy: 'fresh', countPolicy: 'full', virtual: false, release: false };
    if (!modeWord) {
      let n = 0;
      for (const spec of lower) {
        for (const one of spec.split(/[;；]/).map((x) => x.trim()).filter(Boolean)) {
          req.squadrons.push(parseSquadronSpec(one, `第${++n}航空队`));
        }
      }
      if (!req.squadrons.length) throw ioError('--lbas 没有航空队配置');
    }
  }
  if (flags['--lbas-targets'] != null) req.targets = parseTargetsArg(flags['--lbas-targets'], '--lbas-targets');
  if (flags['--lbas-raid'] != null) req.raid = normRaid(flags['--lbas-raid'], '--lbas-raid');
  if (flags['--lbas-cond'] != null) req.condPolicy = normCond(flags['--lbas-cond'], '--lbas-cond');
  if (flags['--lbas-count'] != null) req.countPolicy = normCount(flags['--lbas-count'], '--lbas-count');
  else if (extra.currentHp && file == null) req.countPolicy = 'asIs'; // design §6.1: --current-hp also means the current plane counts
  if (flags['--lbas-defense'] != null) {
    const d = String(flags['--lbas-defense']).trim();
    if (d === 'port' || d === 'none') req.defense = d;
    else req.defense = d.split(/[;；]/).map((x) => x.trim()).filter(Boolean).map((x, i) => ({ planes: parseSquadronSpec(x, `防空基地 ${i + 1}`).planes }));
  }
  if (flags['--lbas-virtual']) req.virtual = true;
  if (flags['--lbas-release']) req.release = true;
  return finishRequest(req, kind);
}

// HTTP body.lbas -> request | null ('off' / absent -> null)
function requestFromBody(raw, kind) {
  if (raw === undefined || raw === null || raw === false || raw === '') return null;
  let req;
  if (typeof raw === 'string') {
    const w = raw.trim();
    if (MODES.includes(w.toLowerCase())) req = { mode: w.toLowerCase() };
    else req = { mode: 'manual', squadrons: w.split(/[;；]/).map((x) => x.trim()).filter(Boolean).map((x, i) => parseSquadronSpec(x, `第${i + 1}航空队`)) };
    req.targets = null;
  } else if (typeof raw === 'object' && !Array.isArray(raw)) {
    const known = new Set(['mode', 'squadrons', 'targets', 'defense', 'raid', 'cond', 'condPolicy', 'count', 'countPolicy', 'virtual', 'release']);
    const unknown = Object.keys(raw).filter((k) => !known.has(k));
    if (unknown.length) throw ioError(`lbas 包含未知字段: ${unknown.join(', ')}（可用: ${[...known].join(', ')}）`);
    let mode = raw.mode != null && raw.mode !== '' ? String(raw.mode).toLowerCase() : (raw.squadrons != null ? 'manual' : null);
    if (!mode) throw ioError('lbas 需要 mode（off / port / manual / auto）或 squadrons');
    if (!MODES.includes(mode)) throw ioError(`lbas.mode 无效: ${JSON.stringify(raw.mode)}（可选 off / port / manual / auto）`);
    req = { mode, squadrons: [] };
    if (mode === 'manual') {
      if (!Array.isArray(raw.squadrons) || !raw.squadrons.length) throw ioError('lbas.mode=manual 需要非空 squadrons 数组');
      req.squadrons = raw.squadrons.map((sq, i) => {
        const where = `第${i + 1}航空队`;
        if (typeof sq === 'string') return parseSquadronSpec(sq, where);
        if (!sq || typeof sq !== 'object' || Array.isArray(sq)) throw ioError(`${where}: 格式无效（需要 { planes, targets } 或字符串）`);
        if (!Array.isArray(sq.planes) || !sq.planes.length) throw ioError(`${where}: 缺少 planes 数组`);
        if (sq.planes.length > 4) throw ioError(`${where}: 每个航空队最多 4 个中队（收到 ${sq.planes.length}）`);
        const planes = sq.planes.map((p, j) => planeFromObject(p, `${where} 第${j + 1}中队`));
        if (!planes.some(Boolean)) throw ioError(`${where}: 没有机体`);
        return { planes, targets: parseTargetList(sq.targets, `${where} targets`) };
      });
    } else if (raw.squadrons != null && !(Array.isArray(raw.squadrons) && !raw.squadrons.length)) {
      throw ioError(`lbas.squadrons 只用于 mode=manual（当前 ${mode}）`);
    }
    req.targets = parseTargetsArg(raw.targets, 'lbas.targets');
    if (raw.defense != null && raw.defense !== '') {
      if (raw.defense === 'port' || raw.defense === 'none') req.defense = raw.defense;
      else if (Array.isArray(raw.defense)) {
        req.defense = raw.defense.map((b, i) => {
          const where = `防空基地 ${i + 1}`;
          if (typeof b === 'string') return { planes: parseSquadronSpec(b, where).planes };
          if (!b || !Array.isArray(b.planes)) throw ioError(`${where}: 缺少 planes 数组`);
          if (b.planes.length > 4) throw ioError(`${where}: 每个基地最多 4 个中队`);
          return { planes: b.planes.map((p, j) => planeFromObject(p, `${where} 第${j + 1}中队`)) };
        });
      } else throw ioError('lbas.defense 需要 "port" / "none" / 基地数组');
    }
    req.raid = normRaid(raw.raid, 'lbas.raid');
    req.condPolicy = normCond(raw.condPolicy != null ? raw.condPolicy : raw.cond, 'lbas.condPolicy');
    req.countPolicy = normCount(raw.countPolicy != null ? raw.countPolicy : raw.count, 'lbas.countPolicy');
    for (const k of ['virtual', 'release']) {
      if (raw[k] != null && typeof raw[k] !== 'boolean') throw ioError(`lbas.${k} 必须为布尔值`);
      req[k] = raw[k] === true;
    }
  } else {
    throw ioError('lbas 必须为 "off" / "port" / "auto" / 航空队字符串或对象 { mode, squadrons, targets, ... }');
  }
  return finishRequest(req, kind);
}

function finishRequest(req, kind) {
  const r = {
    mode: req.mode,
    squadrons: req.squadrons || [],
    targets: req.targets || null,
    defense: req.defense || 'none',
    raid: req.raid || 'auto',
    condPolicy: req.condPolicy || 'fresh',
    countPolicy: req.countPolicy || 'full',
    virtual: !!req.virtual,
    release: !!req.release,
  };
  if (r.mode === 'auto' && kind === 'sim') throw ioError('lbas auto（自动编成基地航空队）只用于寻优 (opt / /api/optimize)；模拟请用 port 或手动指定机体');
  if (r.mode !== 'manual' && r.defense !== 'none') throw ioError('lbas defense 只用于手动模式（港区模式自动读取港区防空基地）');
  // mode off + release: no LBAS, but the fleet may use planes currently sitting in bases ("what if I take them off")
  if (r.mode === 'off' && (r.targets || r.virtual)) throw ioError('lbas off 时不能指定目标 / 虚拟机体');
  if (r.mode !== 'manual' && r.virtual) throw ioError('lbas virtual（虚拟机体）只用于手动模式');
  return r;
}

// ---------------------------------------------------------------------------------------------------------------------
// Map helpers
// ---------------------------------------------------------------------------------------------------------------------
const bossNodeOf = (mapDef) => Object.keys(mapDef.nodes || {}).find((k) => mapDef.nodes[k] && mapDef.nodes[k].type === 'boss') || null;
const ATTACKABLE = new Set(['battle', 'boss', 'air_raid', 'aerial_battle']);

// Radius needed for a node (distanceOverrides apply when any listed plane id is in the base)
function needOf(spec, node, ids) {
  let need = spec && spec.distances && spec.distances[node] != null ? Number(spec.distances[node]) : null;
  if (need == null) return null;
  for (const ov of (spec.distanceOverrides || [])) {
    if (ov && ov.node === node && Array.isArray(ov.ifAnyPlaneIds) && ov.ifAnyPlaneIds.some((x) => ids.includes(Number(x)))) need = Math.min(need, Number(ov.radius));
  }
  return need;
}

// Nodes of the map's distance table with their requirement and whether `radius` reaches them
function reachableNodes(mapDef, radius, ids = []) {
  const spec = mapDef.lbas;
  if (!spec || !spec.distances) return [];
  return Object.keys(spec.distances).sort().map((node) => {
    const need = needOf(spec, node, ids);
    const nd = mapDef.nodes[node] || {};
    return { node, need, type: nd.type || null, attackable: ATTACKABLE.has(nd.type), reachable: need != null && radius >= need };
  });
}

// Default targets of one base: the boss twice if in range, else the farthest attackable node in range (same rule as
// lbas.lbasOptionsFromPort) -> { targets, warning }
function defaultTargets(mapDef, radius, ids, label) {
  const boss = bossNodeOf(mapDef);
  const spec = mapDef.lbas;
  const bn = boss ? needOf(spec, boss, ids) : null;
  if (boss && bn != null && bn <= radius) return { targets: [boss, boss], warning: null };
  let best = null;
  for (const r of reachableNodes(mapDef, radius, ids)) {
    if (!r.attackable || !r.reachable) continue;
    if (!best || r.need > best.need || (r.need === best.need && r.node > best.node)) best = r;
  }
  if (best) return { targets: [best.node, best.node], warning: `${label} 半径 ${radius} 够不到 Boss ${boss || ''}（需 ${bn}），默认目标改为 ${best.node}` };
  return { targets: boss ? [boss, boss] : [], warning: null };
}

function portBasesOfArea(port, area) {
  return ((port && port.airbase) || []).filter((b) => b && Number(b.area) === Number(area)).sort((a, b) => Number(a.rid) - Number(b.rid));
}
const portHasAreaBase = (port, mapDef) => !!(mapDef && mapDef.lbas && portBasesOfArea(port, mapDef.lbas.area).length);

// ---------------------------------------------------------------------------------------------------------------------
// Plane resolution against the port (manual mode)
// ---------------------------------------------------------------------------------------------------------------------
const eqOfShip = (s) => (s ? [...(s.equips || []), s.exEquip || null].filter((e) => e && e.id) : []);

// Base slot state / cond of each held item (port.airbase planes carry uid = index into port.lbasItems)
function heldSlotInfo(port) {
  const info = new Map();
  for (const b of ((port && port.airbase) || [])) {
    for (const p of (b.planes || [])) if (p && p.uid != null) info.set(p.uid, { state: Number(p.state), cond: Number(p.cond) || 1 });
  }
  return info;
}

// Pool of owned LBAS-eligible items not on the given ships: free warehouse items + port.lbasItems (held, with base key).
// Review P1-2 (common plane-matching rule, same as the optimizer's planner): copies in a relocating slot (配置転換中,
// state 2) are never picked.
function buildPlanePool(port, fleetShips = []) {
  const pool = [];
  const info = heldSlotInfo(port);
  for (const w of (port.warehouse || [])) {
    if (w && w.id && LD.isLbasEligible(w.id)) pool.push({ id: w.id, name: w.name, lv: w.lv || 0, alv: w.alv || 0, held: null, uid: null, taken: false, relocating: false, cond: 1 });
  }
  (port.lbasItems || []).forEach((it, uid) => {
    if (!(it && it.id && LD.isLbasEligible(it.id))) return;
    const si = info.get(uid) || { state: 1, cond: 1 };
    pool.push({ id: it.id, name: it.name, lv: it.lv || 0, alv: it.alv || 0, held: it.lbasHeld || { key: '?', slot: 0 }, uid, taken: false, relocating: si.state === LD.SLOT_STATE.RELOCATING, cond: si.cond });
  });
  // items equipped on the simulated fleet are not available (exact pair first, else the same id)
  for (const s of fleetShips) {
    for (const e of eqOfShip(s)) {
      if (!LD.isLbasEligible(e.id)) continue;
      let i = pool.findIndex((p) => !p.taken && !p.held && p.id === e.id && p.lv === (e.lv || 0) && p.alv === (e.alv || 0));
      if (i < 0) i = pool.findIndex((p) => !p.taken && !p.held && p.id === e.id);
      if (i >= 0) pool[i].taken = true;
    }
  }
  return pool;
}

// Common plane-matching rule (review P1-2; L4's planner implements the same): an exact ★ / 熟練 copy if available, else the
// smallest copy with ★ / 熟練 >= the request; a dimension not given picks the best copy; held copies before free ones on
// ties; never a relocating copy. The ACTUAL copy's ★ / 熟練 are simulated (resolveToken).
function pickFromPool(pool, tok) {
  const cand = pool.filter((p) => !p.taken && !p.relocating && p.id === tok.id
    && (tok.lv == null || p.lv >= tok.lv) && (tok.alv == null || p.alv >= tok.alv));
  if (!cand.length) return null;
  const ex = (p) => (tok.lv != null ? p.lv - tok.lv : 0) + (tok.alv != null ? p.alv - tok.alv : 0);
  cand.sort((a, b) => ex(a) - ex(b)
    || (tok.alv == null ? b.alv - a.alv : 0) || (tok.lv == null ? b.lv - a.lv : 0)
    || (a.held ? 0 : 1) - (b.held ? 0 : 1));
  cand[0].taken = true;
  return cand[0];
}

const tagOf = (lv, alv) => `${lv ? ` ★${lv}` : ''}${alv ? ` 熟练${alv}` : ''}`;

// token -> plain plane { id, name, lv, alv, count?, max?, uid?, virtual? } + source text
function resolveToken(tok, pool, opts, where) {
  if (!tok) return { plane: null, src: null };
  const m = LD.getLbasMaster(tok.id);
  const it = pickFromPool(pool, tok);
  let plane;
  let src;
  if (it) {
    // the actual copy's ★ / 熟練 (not the requested minimum) are simulated; a held copy keeps its morale code (condPolicy asIs)
    plane = { id: tok.id, name: m.name, lv: it.lv, alv: it.alv };
    if (it.uid != null) { plane.uid = it.uid; plane.cond = it.cond || 1; }
    const diff = (tok.lv != null && tok.lv !== it.lv) || (tok.alv != null && tok.alv !== it.alv) ? '，无完全一致的机体，用更高的一件' : '';
    src = `${it.held ? `基地 ${it.held.key} 第${it.held.slot}中队` : '仓库'}${diff}`;
  } else if (opts.virtual) {
    plane = { id: tok.id, name: m.name, lv: tok.lv != null ? tok.lv : 0, alv: tok.alv != null ? tok.alv : VIRTUAL_DEFAULT_ALV, virtual: true };
    src = '虚拟';
  } else {
    const all = pool.filter((p) => p.id === tok.id);
    const reloc = all.filter((p) => p.relocating).length;
    const free = all.filter((p) => !p.held).length;
    const held = all.length - free - reloc;
    const need = tok.lv != null || tok.alv != null ? `，需要${tok.lv != null ? ` ★${tok.lv}+` : ''}${tok.alv != null ? ` 熟练${tok.alv}+` : ''}` : '';
    throw ioError(`${where} ${m.name}: 港区可用数量不足（仓库 ${free} / 基地 ${held}${reloc ? ` / 配置转换中 ${reloc}（不可用）` : ''}，已扣除出击舰队装备与前面的中队${need}）；测试未持有的机体请加 --lbas-virtual / lbas.virtual`);
  }
  // explicit plane count (*n): count = max = n in both sim and opt (review P2-2; the optimizer treats it as authoritative)
  if (tok.count != null) { plane.count = tok.count; plane.max = tok.count; }
  return { plane, src };
}

// ---------------------------------------------------------------------------------------------------------------------
// Resolution: request -> sim options.lbas / opt constraints.lbas
// ---------------------------------------------------------------------------------------------------------------------
// resolveRequest(req, { port, mapDef, kind: 'sim'|'opt', fleetShips, gaugePhase })
//   -> { mode, lbas (sim options.lbas | null), constraint (opt constraints.lbas | null), lines, warnings, lbasPlanes }
function resolveRequest(req, ctx) {
  const { port, mapDef, kind } = ctx;
  const out = { mode: req ? req.mode : 'off', lbas: null, constraint: null, lines: [], warnings: [], lbasPlanes: [], release: !!(req && req.release) };
  if (!req || req.mode === 'off') {
    // review P2 (release gaps): LBAS off + release = the optimizer may give planes sitting in bases to ships
    if (req && req.release) {
      if (kind === 'opt') out.constraint = { mode: 'off', release: true };
      out.lines.push('🛩 基地航空队: 关闭（release：允许舰娘使用当前在基地中的机体）');
    }
    return out;
  }
  const spec = mapDef && mapDef.lbas;
  if (!spec) throw ioError(`${mapDef && mapDef.id} 不能使用基地航空队（只有 6-4 / 6-5 / 7-4 等声明了陆航的海域可用）`);
  const area = Number(spec.area);
  const maxSq = spec.sortieSquadrons != null ? Number(spec.sortieSquadrons) : 1;
  const common = { raid: req.raid, condPolicy: req.condPolicy, countPolicy: req.countPolicy };
  // fixed targets must be nodes of the distance table
  const checkNodes = (list, where) => {
    for (const n of list) {
      if (!mapDef.nodes[n]) throw ioError(`${where}: ${mapDef.id} 没有节点 ${n}`);
      if (!spec.distances || spec.distances[n] == null) throw ioError(`${where}: ${mapDef.id} 节点 ${n} 没有基地航空队距离数据（可选: ${Object.keys(spec.distances || {}).sort().join(' ')}）`);
    }
  };
  if (req.targets) {
    if (req.targets.length > maxSq) throw ioError(`lbas targets 给了 ${req.targets.length} 组，但 ${mapDef.id} 最多出击 ${maxSq} 个航空队`);
    req.targets.forEach((t, i) => checkNodes(t, `lbas targets 第${i + 1}组`));
  }
  const portBases = portBasesOfArea(port, area);

  if (req.mode === 'port' || req.mode === 'auto') {
    if (req.mode === 'port') {
      const sortieN = portBases.filter((b) => Number(b.action) === 1).length;
      const defN = portBases.filter((b) => Number(b.action) === 2).length;
      if (!portBases.length) throw ioError(`港区快照中没有 ${area} 区（${LD.SIM_LBAS_AREAS[area] || area}）的基地航空队：--lbas port 不可用（需要「关闭大脑」poi 插件并打开过基地航空队画面；或改用手动指定机体）`);
      if (!sortieN && !(defN && spec.raid)) throw ioError(`港区 ${area} 区没有处于「出撃」状态的基地航空队${defN ? '（防空基地只在有基地空袭的海域有用）' : ''}：请在游戏中把基地设为出撃，或改用手动指定机体`);
    }
    if (kind === 'sim') {
      const targets = req.targets ? (req.targets.length === 1 ? req.targets[0] : req.targets) : undefined;
      const fp = LB.lbasOptionsFromPort(port, mapDef, { targets, ...common });
      out.lbas = fp.lbas;
      out.warnings.push(...fp.warnings);
      out.lines.push(`🛩 基地航空队（港区 ${area} 区）: 出击 ${fp.lbas.squadrons.length} 队${fp.lbas.defense.length ? ` | 防空 ${fp.lbas.defense.length}` : ''}${fp.lbas.otherBases.length ? ` | 其他 ${fp.lbas.otherBases.length}` : ''} | 士气 ${req.condPolicy} | 机数 ${req.countPolicy} | 空袭 ${req.raid}`);
      // planes of the sortie / defense bases are in use; with release the planes of the other bases (待機 / 退避 / 休息, or
      // sortie bases beyond the map's limit) may go to ships (their raid ground losses are still simulated from the snapshot)
      for (const b of [...fp.lbas.squadrons, ...fp.lbas.defense, ...(req.release ? [] : fp.lbas.otherBases)]) {
        for (const p of b.planes) if (p && p.uid != null) out.lbasPlanes.push({ id: p.id, name: p.name, lv: p.lv || 0, alv: p.alv || 0, held: true });
      }
      if (req.release && fp.lbas.otherBases.some((b) => b.planes.some(Boolean))) {
        out.warnings.push(`release：非出击 / 防空基地（${fp.lbas.otherBases.map((b) => b.key).join('、')}）的机体可给舰娘使用；基地空袭的地上击破仍按快照中的基地计算`);
      }
    } else {
      out.constraint = { mode: req.mode, ...(req.targets ? { targets: req.targets.length === 1 ? req.targets[0] : req.targets } : {}), ...common, release: req.release };
      out.lines.push(`🛩 基地航空队: ${req.mode === 'port' ? `港区 ${area} 区（机体固定）` : `自动编成（仓库 + 基地机体，${req.release ? '允许舰娘使用基地机体' : '基地机体保留给陆航'}）`}${req.targets ? ` | 目标 ${req.targets.map((t) => t.join(',')).join(' ; ')}` : ' | 目标由寻优决定'} | 士气 ${req.condPolicy} | 机数 ${req.countPolicy} | 空袭 ${req.raid}`);
      if (req.mode === 'auto' && !portBases.length) out.warnings.push(`港区快照中没有 ${area} 区的基地航空队（自动编成只用仓库机体，配置会消耗铝）`);
    }
    return out;
  }

  // manual
  if (req.squadrons.length > maxSq) throw ioError(`${mapDef.id} 最多出击 ${maxSq} 个基地航空队（收到 ${req.squadrons.length}）`);
  const pool = buildPlanePool(port, ctx.fleetShips || []);
  let defense = [];
  if (req.defense === 'port') {
    if (!spec.raid) out.warnings.push(`${mapDef.id} 没有基地空袭，防空基地不起作用`);
    const fp = LB.lbasOptionsFromPort(port, mapDef, {});
    defense = fp.lbas.defense;
    for (const b of defense) for (const p of b.planes) {
      if (!p) continue;
      const it = pool.find((x) => x.uid === p.uid);
      if (it) it.taken = true;
      out.lbasPlanes.push({ id: p.id, name: p.name, lv: p.lv || 0, alv: p.alv || 0, held: true });
    }
  }
  const resolveBase = (b, label) => b.planes.map((tok, i) => {
    const r = resolveToken(tok, pool, req, `${label} 第${i + 1}中队`);
    if (r.plane && !r.plane.virtual) out.lbasPlanes.push({ id: r.plane.id, name: r.plane.name, lv: r.plane.lv, alv: r.plane.alv, held: r.src !== '仓库' });
    return r;
  });
  const sqs = req.squadrons.map((b, si) => {
    const label = `第${si + 1}航空队`;
    const rs = resolveBase(b, label);
    const planes = rs.map((r) => r.plane);
    return { label, planes, srcs: rs.map((r) => r.src), targets: b.targets };
  });
  if (Array.isArray(req.defense)) {
    defense = req.defense.map((b, i) => {
      const rs = resolveBase(b, `防空基地 ${i + 1}`);
      return { name: `防空基地 ${i + 1}`, planes: rs.map((r) => r.plane) };
    });
  }
  // targets: own @ > --lbas-targets (per squadron / one list for all) > default (boss focus or farthest reachable)
  for (const [si, sq] of sqs.entries()) {
    let tg = sq.targets || (req.targets ? (req.targets[si] || req.targets[req.targets.length - 1]) : null);
    if (tg) checkNodes(tg, sq.label);
    sq.explicitTargets = !!tg;
    if (!tg && kind === 'sim') {
      const live = sq.planes.map((p) => (p ? { ...LD.makeLbasPlane(p.id, { count: p.count, max: p.max }) } : null));
      const rad = LD.calcLbasRadius(live, null).radius;
      const d = defaultTargets(mapDef, rad, sq.planes.filter(Boolean).map((p) => p.id), sq.label);
      tg = d.targets;
      if (d.warning) out.warnings.push(d.warning);
    }
    sq.targetsFinal = tg ? (tg.length === 1 ? [tg[0], tg[0]] : tg.slice(0, 2)) : null;
  }
  const describe = (sq) => sq.planes.map((p, i) => (p ? `${p.name}${tagOf(p.lv, p.alv)}${p.count != null ? ` ×${p.count}` : ''}（${sq.srcs[i]}）` : '空')).join(' | ');
  out.lines.push(`🛩 基地航空队（手动）: ${sqs.length} 队 | 士气 ${req.condPolicy} | 机数 ${req.countPolicy} | 空袭 ${req.raid}${req.virtual ? ' | 允许虚拟机体' : ''}`);
  for (const sq of sqs) out.lines.push(`   ${sq.label}: ${describe(sq)}${sq.targetsFinal ? ` @ ${sq.targetsFinal[0] === sq.targetsFinal[1] ? `${sq.targetsFinal[0]} 集中` : sq.targetsFinal.join(',')}` : ' @ 目标由寻优决定'}`);
  for (const d of defense) out.lines.push(`   防空 ${d.name}: ${d.planes.map((p) => (p ? `${p.name}${tagOf(p.lv, p.alv)}` : '空')).join(' | ')}`);
  if (sqs.some((sq) => sq.planes.some((p) => p && p.virtual))) out.warnings.push('包含虚拟机体（港区中不存在），结果仅供假设测试');
  if (kind === 'sim') {
    out.lbas = {
      squadrons: sqs.map((sq) => ({ name: sq.label, planes: sq.planes, targets: sq.targetsFinal })),
      defense, otherBases: [], ...common,
    };
  } else {
    const plain = (p) => (p ? { id: p.id, lv: p.lv, alv: p.alv, ...(p.count != null ? { count: p.count, max: p.count } : {}), ...(p.uid != null ? { uid: p.uid } : {}), ...(p.virtual ? { virtual: true } : {}) } : null);
    out.constraint = {
      mode: 'manual',
      squadrons: sqs.map((sq) => ({ planes: sq.planes.map(plain), ...(sq.explicitTargets ? { targets: sq.targetsFinal } : {}) })),
      ...(req.targets && sqs.every((sq) => !sq.targets) ? { targets: req.targets.length === 1 ? req.targets[0] : req.targets } : {}),
      ...(defense.length ? { defense } : {}),
      ...common, release: req.release,
    };
    // shape check now (400) — the optimizer validates the rest (L4)
    LB.normalizeLbasOptions({ squadrons: sqs.map((sq) => ({ planes: sq.planes })) });
  }
  return out;
}

// Review P2 (配置铝): one-time deployment bauxite only for planes that actually move into the squadron (from the warehouse,
// another base or another area). A squadron's home base = its key (port mode) or the area's i-th 出撃 base (manual mode).
function movedDeployBauxite(lbas, port, mapDef) {
  const area = mapDef && mapDef.lbas ? Number(mapDef.lbas.area) : null;
  const sortieKeys = portBasesOfArea(port, area).filter((b) => Number(b.action) === 1).map((b) => b.key);
  return ((lbas && lbas.squadrons) || []).map((sq, i) => {
    const home = sq.key || sortieKeys[i] || null;
    let sum = 0;
    for (const p of (sq.planes || [])) {
      if (!p) continue;
      const it = p.uid != null ? (port.lbasItems || [])[p.uid] : null;
      const from = it && it.lbasHeld ? it.lbasHeld.key : null;
      if (from && home && from === home) continue;
      sum += LD.deployBauxiteOf(p.id);
    }
    return sum;
  });
}
// result.lbas.config[i].deployBauxiteMoved (display only; the engine's deployBauxite = all planes stays as is)
function annotateDeploy(resLbas, lbas, port, mapDef) {
  if (!resLbas || !Array.isArray(resLbas.config)) return resLbas;
  const mv = movedDeployBauxite(lbas, port, mapDef);
  resLbas.config.forEach((c, i) => { if (mv[i] != null) c.deployBauxiteMoved = mv[i]; });
  return resLbas;
}

// Full sim validation (radius, targets, counts, map rules) on the main thread -> prepared object (throws 400)
// (Wave 33d: gaugeLeft = kills left, already validated; only changes the raid probability)
function prepareForSim(mapDef, lbas, gaugePhase, gaugeLeft = null) {
  return LB.prepareLbas(mapDef, lbas, { gaugePhase: gaugePhase || 'pre', ...(gaugeLeft != null ? { gaugeLeft } : {}) });
}

// ---------------------------------------------------------------------------------------------------------------------
// Inventory: ships + LBAS planes against allWarehouse (free + ship items) ∪ lbasItems (held)
// ---------------------------------------------------------------------------------------------------------------------
// Ship items may use held planes only with `release`; LBAS planes may use any owned item. Per-id maximum bipartite
// matching with ★ >= and 熟练 >= (same rule as portLoader.checkEquipInventory).
function checkInventoryWithLbas(ships, port, { lbasPlanes = [], release = false } = {}) {
  const avail = new Map();
  const push = (w, held) => {
    if (!w || !w.id) return;
    if (!avail.has(w.id)) avail.set(w.id, []);
    avail.get(w.id).push({ lv: w.lv || 0, alv: w.alv || 0, held });
  };
  for (const w of (port.allWarehouse || port.warehouse || [])) push(w, null);
  for (const it of (port.lbasItems || [])) push(it, it.lbasHeld || { key: '?', slot: 0 });
  const reqs = new Map();
  const add = (e, who) => {
    if (!e || !e.id) return;
    if (!reqs.has(e.id)) reqs.set(e.id, { name: e.name, list: [] });
    reqs.get(e.id).list.push({ lv: e.lv || 0, alv: e.alv || 0, who });
  };
  for (const s of ships) for (const e of eqOfShip(s)) add(e, 'ship');
  for (const p of lbasPlanes) if (p && !p.virtual) add(p, 'lbas');
  for (const [id, info] of reqs.entries()) {
    const av = avail.get(id) || [];
    const need = info.list;
    const ok = (ri, ai) => av[ai].lv >= need[ri].lv && av[ai].alv >= need[ri].alv && (need[ri].who === 'lbas' || release || !av[ai].held);
    const matchOf = new Array(av.length).fill(-1);
    const tryAssign = (ri, seen) => {
      for (let ai = 0; ai < av.length; ai++) {
        if (seen[ai] || !ok(ri, ai)) continue;
        seen[ai] = true;
        if (matchOf[ai] < 0 || tryAssign(matchOf[ai], seen)) { matchOf[ai] = ri; return true; }
      }
      return false;
    };
    for (let ri = 0; ri < need.length; ri++) {
      if (tryAssign(ri, new Array(av.length).fill(false))) continue;
      const r = need[ri];
      const heldFit = av.filter((a) => a.held && a.lv >= r.lv && a.alv >= r.alv);
      if (r.who === 'ship' && !release && heldFit.length) {
        return { ok: false, error: `装备 ${info.name} (id=${id}) ★${r.lv}${r.alv ? ` 熟练${r.alv}` : ''}：满足条件的机体在基地航空队中（${heldFit.map((a) => `${a.held.key} 第${a.held.slot}中队`).join('、')}），舰娘不能同时使用；寻优可设 release（--lbas-release）允许` };
      }
      const usedByLbas = need.filter((x) => x.who === 'lbas').length;
      const heldN = av.filter((a) => a.held).length;
      const fit = av.filter((a) => a.lv >= r.lv && a.alv >= r.alv);
      const fitHeld = fit.filter((a) => a.held);
      const where = fitHeld.length ? `；满足条件的 ${fit.length} 件中 ${fitHeld.length} 件在基地（${fitHeld.map((a) => `${a.held.key}#${a.held.slot}`).join('、')}）` : '';
      return { ok: false, error: `装备 ${info.name} (id=${id})：舰娘 ${need.length - usedByLbas} 件 + 陆航 ${usedByLbas} 件，港区共 ${av.length} 件（仓库 / 舰娘身上 ${av.length - heldN}，基地 ${heldN}${where}），一件机体不能同时用于两处，缺少满足 ★${r.lv}+${r.alv ? ` 熟练${r.alv}+` : ''} 的一件${release ? '' : '（舰娘使用基地机体需 release）'}` };
    }
  }
  return { ok: true };
}

// ---------------------------------------------------------------------------------------------------------------------
// Summaries (/api/port, /api/lbas/planes, cli lbas)
// ---------------------------------------------------------------------------------------------------------------------
function summarizeBase(b) {
  const planes = b.planes || [];
  const counts = planes.map((p) => (p ? p.count : 0));
  const live = planes.map((p) => (p && Number(p.state) !== LD.SLOT_STATE.RELOCATING ? p : null));
  const rad = LD.calcLbasRadius(planes, counts);
  const fpSortie = live.some(Boolean) ? LB.lbasSortieFP(live, live.map((p) => (p ? p.count : 0))) : 0;
  const fpDefense = live.some(Boolean) ? LB.lbasDefenseFP(live, live.map((p) => (p ? p.count : 0))) : 0;
  return {
    key: b.key, area: b.area, rid: b.rid, name: b.name, action: b.action, actionName: b.actionName,
    distance: b.distance || null, radius: rad.radius, rMin: rad.rMin, bonus: rad.bonus, rotorBlocked: rad.rotorBlocked,
    radiusMatchesGame: b.distance && b.distance.total != null ? Number(b.distance.total) === rad.radius : null,
    fpSortie, fpDefense,
    planes: planes.map((p) => (p ? {
      id: p.id, name: p.name, type2: p.type2, lv: p.lv || 0, alv: p.alv || 0, count: p.count, max: p.max,
      cond: p.cond, condName: LD.COND_NAMES[p.cond] || null, state: p.state, radius: p.radius, uid: p.uid,
    } : null)),
  };
}

// Owned LBAS-eligible planes grouped by id / ★ / 熟练: free (warehouse) and held (bases)
function summarizePlanes(port, mapDef = null) {
  const by = new Map();
  const info = heldSlotInfo(port);
  const add = (w, held, reloc = false) => {
    if (!w || !w.id || !LD.isLbasEligible(w.id)) return;
    const key = `${w.id}:${w.lv || 0}:${w.alv || 0}`;
    if (!by.has(key)) {
      const m = LD.getLbasMaster(w.id);
      by.set(key, { key, id: w.id, name: m.name, jaName: m.jaName, type2: m.type2, category: m.category, radius: m.radius, slotSize: m.slotSize, lv: w.lv || 0, alv: w.alv || 0, free: 0, held: 0, heldBy: [], relocating: 0 });
    }
    const g = by.get(key);
    // relocating copies (配置転換中) are listed but never picked (review P1-2)
    if (held && reloc) g.relocating++;
    else if (held) { g.held++; g.heldBy.push(`${held.key}#${held.slot}`); } else g.free++;
  };
  for (const w of (port.warehouse || [])) add(w, null);
  (port.lbasItems || []).forEach((it, uid) => add(it, (it && it.lbasHeld) || { key: '?', slot: 0 }, !!(info.get(uid) && info.get(uid).state === LD.SLOT_STATE.RELOCATING)));
  const area = mapDef && mapDef.lbas ? Number(mapDef.lbas.area) : null;
  return [...by.values()]
    .map((g) => ({ ...g, heldInArea: area != null ? g.heldBy.filter((h) => Number(String(h).split('-')[0]) === area).length : null }))
    .sort((a, b) => a.type2 - b.type2 || a.id - b.id || b.alv - a.alv || b.lv - a.lv);
}

function masterList() {
  return deployableMasters().map((m) => ({ id: m.id, name: m.name, jaName: m.jaName, type2: m.type2, category: m.category, radius: m.radius, slotSize: m.slotSize }));
}

function mapLbasField(m) {
  if (!m || !m.lbas) return {};
  const s = m.lbas;
  return {
    lbas: {
      area: s.area, sortieSquadrons: s.sortieSquadrons != null ? s.sortieSquadrons : 1, maxBases: s.maxBases != null ? s.maxBases : null,
      distances: { ...(s.distances || {}) },
      distanceOverrides: (s.distanceOverrides || []).map((o) => ({ node: o.node, radius: o.radius, ifAnyPlaneIds: (o.ifAnyPlaneIds || []).slice() })),
      raid: s.raid ? { phases: { ...(s.raid.phases || {}) }, trigger: s.raid.trigger || 'bossMove', comps: (s.raid.comps || []).length } : null,
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Text output (CLI): LBAS block of a runMonteCarlo result (result.lbas, design §2.9 / §6.1)
// ---------------------------------------------------------------------------------------------------------------------
const stateText = (a) => (a ? `AS+ ${a.ASPlus}%/AS ${a.AS}%/AP ${a.AP}%/AD ${a.AD}%/AI ${a.AI}%` : '-');
function formatLbasLines(lb) {
  if (!lb) return [];
  const out = [];
  for (const c of (lb.config || [])) {
    const r = c.radius || {};
    const tg = c.focus ? `${c.targets[0]} 集中` : (c.targets || []).join(',');
    out.push(`基地航空队 ${c.name}${c.key ? `(${c.key})` : ''}: [${(c.planes || []).join(' | ')}] 半径 ${r.radius}${r.bonus ? ` (${r.rMin}+${r.bonus})` : ''}${r.rotorBlocked ? ' [含旋翼机: 无半径延伸]' : ''} | 出击制空 ${c.fpSortie} → ${tg}${(c.deployBauxiteMoved != null ? c.deployBauxiteMoved : c.deployBauxite) ? ` | 配置铝 ${c.deployBauxiteMoved != null ? c.deployBauxiteMoved : c.deployBauxite}（调入的机体，一次性，不计入每次）` : ''}`);
  }
  for (const d of (lb.defense || [])) out.push(`防空基地 ${d.name}${d.key ? `(${d.key})` : ''}: [${(d.planes || []).join(' | ')}] 防空制空 ${d.dfp}`);
  for (const w of (lb.waves || [])) {
    const nr = [];
    if (w.stoppedRate) nr.push(`敌全灭停止 ${w.stoppedRate}%`);
    if (w.pureSubSkipRate) nr.push(`纯潜跳过 ${w.pureSubSkipRate}%`);
    if (w.wastedRate) nr.push(`浪费 ${w.wastedRate}%`);
    const tail = nr.length ? ` | 未执行: ${nr.join(' ')}` : '';
    if (w.executedRate > 0) {
      out.push(`陆航 第${w.squadron}队 第${w.wave}波 → ${w.node}：执行率 ${w.executedRate}% 制空 ${stateText(w.airStates)} 出击制空 ${w.avgFp} 敌制空(前→后) ${w.avgEnemyFpBefore}→${w.avgEnemyFpAfter} 损失(击坠/对空) ${w.avgLost.stage1}/${w.avgLost.stage2} 伤害 ${w.avgDamage} 击沉 ${w.avgKills} (旗舰 ${w.flagKillRate}%) 触接 ${w.contactRate}%${tail}`);
    } else {
      out.push(`陆航 第${w.squadron}队 第${w.wave}波 → ${w.node}：未执行（执行率 0%${tail}）`);
    }
  }
  for (const [node, j] of Object.entries(lb.jetAssault || {})) out.push(`喷气强袭 → ${node}：执行率 ${j.executedRate}% 伤害 ${j.avgDamage} 击沉 ${j.avgKills} 损失 ${j.avgLost}`);
  const nodes = Object.entries(lb.nodes || {});
  if (nodes.length) out.push(`陆航节点: ${nodes.map(([n, x]) => `${n} 到达${x.reachRate}% 敌制空 ${x.avgEnemyFpBefore}→${x.avgEnemyFpAfter} 伤害 ${x.avgDamage} 击沉 ${x.avgKills}`).join(' | ')}`);
  if (Array.isArray(lb.returnPlanes) && lb.returnPlanes.length) {
    out.push(`陆航返航机数: ${lb.returnPlanes.map((cs, i) => `第${i + 1}队 [${cs.join(', ')}]${(lb.slotWipeRate && lb.slotWipeRate[i] || []).some((x) => x > 0) ? ` 中队全灭率 [${lb.slotWipeRate[i].map((x) => `${x}%`).join(', ')}]` : ''}`).join(' | ')}`);
  }
  if (lb.raid) {
    const r = lb.raid;
    out.push(`基地空袭(近似)：发生率 ${r.rate}%（设定概率 ${Math.round(r.probability * 1000) / 10}%）${r.rate > 0 ? ` 防空 ${stateText(r.airStates)} 地上击破 ${r.avgGroundLost} 基地损伤 ${r.avgDamage} 防空损失 ${r.avgDefenseLost} 资源损失 油${r.avgFuelLoss} 铝${r.avgBauxLoss}（每次空袭）` : ''}`);
  }
  if (lb.cost) out.push(`陆航消耗 燃料 ${lb.cost.fuel} 弹药 ${lb.cost.ammo} 钢 ${lb.cost.steel} 铝 ${lb.cost.bauxite} /次（已计入资源成本 / 每S综合；场均资源一行只含舰队）`);
  if (Array.isArray(lb.moralePerSortie) && lb.moralePerSortie.length) {
    out.push(`陆航疲劳: 每次出击 ${lb.moralePerSortie.map((x, i) => `第${i + 1}队 ${x}`).join(' / ')}（集中 -6 / 分散 -8）；模拟按 condPolicy=${lb.condPolicy}、countPolicy=${lb.countPolicy}`);
  }
  for (const w of (lb.warnings || [])) out.push(`⚠️ 陆航提示: ${w}`);
  return out;
}

// Optimizer entry `lbas` (L4, human-readable; shape defensive) -> lines
function formatOptLbas(x) {
  if (x == null) return [];
  if (typeof x === 'string') return [`🛩 陆航: ${x}`];
  if (Array.isArray(x)) return x.map((l) => `🛩 陆航: ${typeof l === 'string' ? l : JSON.stringify(l)}`);
  if (typeof x !== 'object') return [];
  const out = [];
  if (typeof x.text === 'string') out.push(`🛩 陆航: ${x.text}`);
  if (Array.isArray(x.lines)) for (const l of x.lines) out.push(`🛩 陆航: ${l}`);
  if (!out.length && Array.isArray(x.squadrons)) {
    x.squadrons.forEach((sq, i) => {
      const planes = (sq.planes || []).map((p) => (p == null ? '空' : typeof p === 'string' ? p : `${p.name || `#${p.id}`}${tagOf(p.lv, p.alv)}${p.count != null ? ` ×${p.count}` : ''}`)).join(' | ');
      const tg = Array.isArray(sq.targets) ? sq.targets.join(',') : (sq.targets || '-');
      const org = Array.isArray(sq.origins) ? [...new Set(sq.origins.filter(Boolean))] : [];
      out.push(`🛩 陆航 ${sq.name || `第${i + 1}航空队`}${sq.key ? `(${sq.key})` : ''}: [${planes}] → ${tg}${sq.radius != null ? ` 半径 ${sq.radius}` : ''}${sq.fpSortie != null ? ` 出击制空 ${sq.fpSortie}` : ''}${org.length ? ` | 来源 ${org.join('/')}` : ''}`);
    });
    if (x.deployBauxite) out.push(`🛩 陆航配置铝（一次性）${x.deployBauxite}`);
  }
  for (const k of ['notes', 'warnings', 'crossArea']) {
    for (const n of (Array.isArray(x[k]) ? x[k] : [])) out.push(`ℹ️ 陆航: ${typeof n === 'string' ? n : JSON.stringify(n)}`);
  }
  return out;
}

// Effective map warnings for a run (review item 6): maps.effectiveMapWarnings(mapDef, { lbasConfigured, raidOff }); L3 keeps the
// "raid losses not counted" caveat when raidOff. Guard for a maps.js without raidOff support: if passing raidOff changes
// nothing on a raid map, a local note says the raid losses are not counted.
const RAID_OFF_NOTE = (id) => `${id} 基地空袭已关闭（lbas raid off）：第 2 次击破起即使基地为空也会发生的空袭资源损失未计入。`;
function effectiveWarnings(mapDef, opts = {}) {
  const MP = require('./data/maps');
  const lbasConfigured = !!opts.lbasConfigured;
  const raidOff = !!(lbasConfigured && opts.raidOff);
  const list = MP.effectiveMapWarnings(mapDef, raidOff ? { lbasConfigured, raidOff } : { lbasConfigured });
  if (!raidOff || !(mapDef && mapDef.lbas && mapDef.lbas.raid)) return list;
  const plain = MP.effectiveMapWarnings(mapDef, { lbasConfigured });
  const same = JSON.stringify(list) === JSON.stringify(plain);
  return same ? [...(list || []), RAID_OFF_NOTE(mapDef.id)] : list;
}

// D30 / addendum P3 (L5): hint only when the map supports LBAS AND the port has a base in that area and LBAS is off
function lbasHintText(mapDef, port, kind) {
  if (!mapDef || !mapDef.lbas || !portHasAreaBase(port, mapDef)) return null;
  const n = portBasesOfArea(port, mapDef.lbas.area).length;
  return `本图可用基地航空队（港区 ${mapDef.lbas.area} 区有 ${n} 个基地）：--lbas port|${kind === 'opt' ? 'auto|' : ''}"<机体,...>@<节点>"`;
}

module.exports = {
  MODES,
  VIRTUAL_DEFAULT_ALV,
  ioError,
  resolveMaster,
  parsePlaneToken,
  parseSquadronSpec,
  parseTargetList,
  parseTargetsArg,
  requestFromCliFlags,
  requestFromBody,
  resolveRequest,
  prepareForSim,
  movedDeployBauxite,
  annotateDeploy,
  checkInventoryWithLbas,
  needOf,
  reachableNodes,
  defaultTargets,
  portBasesOfArea,
  portHasAreaBase,
  summarizeBase,
  summarizePlanes,
  masterList,
  mapLbasField,
  formatLbasLines,
  formatOptLbas,
  lbasHintText,
  effectiveWarnings,
  bossNodeOf,
};
