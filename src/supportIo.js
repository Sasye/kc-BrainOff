'use strict';

// Wave 104 (geminireview3 §87, M1): support expedition fleets (前衛支援 / 艦隊決戦支援) -- request parsing, port resolution,
// conflict / inventory checks and output helpers shared by src/cli.js and src/server.js. Nothing here runs unless a request
// carries a support spec (CLI --support-node / --support-boss / --support-file, HTTP body.support), so default runs stay
// bit-identical (pins).
//
// Request shape (normalized; CLI flags and HTTP bodies both become this):
//   { node: fleetSpec | null, boss: fleetSpec | null, nodeCond, bossCond }
//   fleetSpec = { mode: 'fleet', fleet: 2..4 } | { mode: 'manual', ships: [ { rosterId | name, equips?, exEquip? } ] }
//   cond = 'none' (cond 49) | 'flag' (flagship sparkled) | 'all' (every ship sparkled) | 'snapshot' (the port's current cond)
//   defaults: en-route 'all', boss 'flag' (the usual practice: 90 % / 100 % arrival)
//
// The engine option built from it (sortie.js / support.js): { node: { ships: [shipDef], cond, label }, boss: { ... } }.

const SP = require('./engine/support');
const PL = require('./data/portLoader');

const COND_POLICIES = ['none', 'flag', 'all', 'snapshot'];
const COND_ALIASES = { none: 'none', off: 'none', '0': 'none', flag: 'flag', flagship: 'flag', all: 'all', full: 'all', snapshot: 'snapshot', asis: 'snapshot', port: 'snapshot', current: 'snapshot' };
const DEFAULT_COND = { node: 'all', boss: 'flag' };
const KIND_LABEL = { node: '道中支援', boss: '决战支援' };

function ioError(msg) {
  const err = new Error(msg);
  err.statusCode = 400;
  err.code = 'INVALID_SUPPORT';
  return err;
}

function normCond(v, where) {
  if (v == null || v === '') return null;
  const k = COND_ALIASES[String(v).trim().toLowerCase()];
  if (!k) throw ioError(`${where} 无效: ${JSON.stringify(v)}（可选 none / flag / all / snapshot）`);
  return k;
}

// "fleet:3" / "3" / "off" / "ships:<rosterId|name>,<...>" -> fleetSpec | null
function parseFleetArg(raw, where) {
  if (raw == null || raw === false) return null;
  if (typeof raw === 'number') return fleetSpecOf(raw, where);
  const s = String(raw).trim();
  if (!s || /^(off|none|无|no)$/i.test(s)) return null;
  let m = /^(?:fleet[:：]?)?\s*(\d+)$/i.exec(s);
  if (m) return fleetSpecOf(Number(m[1]), where);
  m = /^ships?[:：]\s*(.+)$/i.exec(s);
  if (m) {
    const toks = m[1].split(/[,，、|]/).map((x) => x.trim()).filter(Boolean);
    if (!toks.length) throw ioError(`${where}: ships: 后没有舰娘`);
    return { mode: 'manual', ships: toks.map((t) => (/^#?\d+$/.test(t) ? { rosterId: Number(t.replace('#', '')) } : { name: t })) };
  }
  throw ioError(`${where} 无效: ${JSON.stringify(raw)}（可选 fleet:<2~4> / ships:<rosterId 或舰名,...> / off；手动配装用 --support-file）`);
}
// (Wave 105, geminireview3 §88-5.2: 2~4 -- the 1st fleet cannot go on an expedition, so it never sails as a support fleet)
function fleetSpecOf(n, where) {
  if (!(Number.isInteger(n) && n >= 2 && n <= 4)) throw ioError(`${where}: 舰队编号需为 2~4（第 1 舰队不能派远征；收到 ${n}）`);
  return { mode: 'fleet', fleet: n };
}

function fleetSpecFromBody(raw, where) {
  if (raw === undefined || raw === null || raw === false || raw === '') return null;
  if (typeof raw === 'string' || typeof raw === 'number') return parseFleetArg(raw, where);
  if (typeof raw !== 'object' || Array.isArray(raw)) throw ioError(`${where} 必须为 { fleet } / { ships } / "fleet:N" / "off"`);
  const known = new Set(['fleet', 'ships', 'cond']);
  const unknown = Object.keys(raw).filter((k) => !known.has(k));
  if (unknown.length) throw ioError(`${where} 包含未知字段: ${unknown.join(', ')}（可用: fleet, ships, cond）`);
  if (raw.fleet != null && raw.ships != null) throw ioError(`${where}: fleet 与 ships 只能二选一`);
  if (raw.fleet != null) return { ...fleetSpecOf(Number(raw.fleet), `${where}.fleet`), ...(raw.cond != null ? { cond: normCond(raw.cond, `${where}.cond`) } : {}) };
  if (!Array.isArray(raw.ships) || !raw.ships.length) throw ioError(`${where} 需要 fleet（舰队编号）或非空 ships 数组`);
  if (raw.ships.length > 6) throw ioError(`${where}.ships 最多 6 艘（收到 ${raw.ships.length}）`);
  const ships = raw.ships.map((x, i) => {
    const w = `${where}.ships[${i}]`;
    if (typeof x === 'number' || (typeof x === 'string' && /^#?\d+$/.test(x.trim()))) return { rosterId: Number(String(x).replace('#', '')) };
    if (typeof x === 'string') return { name: x.trim() };
    if (!x || typeof x !== 'object' || Array.isArray(x)) throw ioError(`${w} 格式无效（需要 rosterId / 舰名 / { rosterId, equips?, exEquip? }）`);
    const k2 = Object.keys(x).filter((k) => !['rosterId', 'name', 'equips', 'exEquip'].includes(k));
    if (k2.length) throw ioError(`${w} 包含未知字段: ${k2.join(', ')}`);
    if (x.rosterId == null && !x.name) throw ioError(`${w} 需要 rosterId 或 name`);
    return { ...(x.rosterId != null ? { rosterId: Number(x.rosterId) } : { name: String(x.name) }), ...(x.equips !== undefined ? { equips: x.equips } : {}), ...(x.exEquip !== undefined ? { exEquip: x.exEquip } : {}) };
  });
  return { mode: 'manual', ships, ...(raw.cond != null ? { cond: normCond(raw.cond, `${where}.cond`) } : {}) };
}

function finishRequest(r) {
  const req = {
    node: r.node || null,
    boss: r.boss || null,
    nodeCond: (r.node && r.node.cond) || r.nodeCond || r.cond || DEFAULT_COND.node,
    bossCond: (r.boss && r.boss.cond) || r.bossCond || r.cond || DEFAULT_COND.boss,
  };
  if (req.node) delete req.node.cond;
  if (req.boss) delete req.boss.cond;
  if (!req.node && !req.boss) return null;
  return req;
}

const SUPPORT_SUB_FLAGS = ['--support-cond', '--support-node-cond', '--support-boss-cond'];

// CLI flags -> request | null (no support flag)
function requestFromCliFlags(flags) {
  const file = flags['--support-file'];
  const nodeArg = flags['--support-node'];
  const bossArg = flags['--support-boss'];
  if (file == null && nodeArg == null && bossArg == null) {
    const stray = SUPPORT_SUB_FLAGS.filter((k) => flags[k] != null);
    if (stray.length) throw ioError(`${stray.join(' / ')} 需要配合 --support-node / --support-boss / --support-file 使用`);
    return null;
  }
  let r = {};
  if (file != null) {
    let obj;
    try {
      obj = JSON.parse(require('fs').readFileSync(String(file), 'utf8'));
    } catch (err) {
      throw ioError(`无法读取 --support-file ${file}: ${err.message}`);
    }
    const fr = requestFromBodyRaw(obj);
    r = { node: fr.node, boss: fr.boss, nodeCond: fr.nodeCond, bossCond: fr.bossCond, cond: fr.cond };
  }
  if (nodeArg != null) {
    if (r.node) throw ioError('--support-node 与 --support-file 中的 node 重复');
    r.node = parseFleetArg(nodeArg, '--support-node');
  }
  if (bossArg != null) {
    if (r.boss) throw ioError('--support-boss 与 --support-file 中的 boss 重复');
    r.boss = parseFleetArg(bossArg, '--support-boss');
  }
  const c = normCond(flags['--support-cond'], '--support-cond');
  if (c) r.cond = c;
  const nc = normCond(flags['--support-node-cond'], '--support-node-cond');
  if (nc) r.nodeCond = nc;
  const bc = normCond(flags['--support-boss-cond'], '--support-boss-cond');
  if (bc) r.bossCond = bc;
  return finishRequest(r);
}

function requestFromBodyRaw(raw) {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw ioError('support 必须为对象 { node?, boss?, cond?, nodeCond?, bossCond? }');
  const known = new Set(['node', 'boss', 'cond', 'nodeCond', 'bossCond']);
  const unknown = Object.keys(raw).filter((k) => !known.has(k));
  if (unknown.length) throw ioError(`support 包含未知字段: ${unknown.join(', ')}（可用: ${[...known].join(', ')}）`);
  return {
    node: fleetSpecFromBody(raw.node, 'support.node'),
    boss: fleetSpecFromBody(raw.boss, 'support.boss'),
    cond: normCond(raw.cond, 'support.cond'),
    nodeCond: normCond(raw.nodeCond, 'support.nodeCond'),
    bossCond: normCond(raw.bossCond, 'support.bossCond'),
  };
}

// HTTP body.support -> request | null (absent / null / 'off' / both fleets off)
function requestFromBody(raw) {
  if (raw === undefined || raw === null || raw === false || raw === '' || raw === 'off') return null;
  return finishRequest(requestFromBodyRaw(raw));
}

// ---------------------------------------------------------------------------------------------------------------------
// Resolution against the port
// ---------------------------------------------------------------------------------------------------------------------
function findShip(port, tok, where) {
  if (tok.rosterId != null) {
    const s = port.shipByRosterId.get(Number(tok.rosterId));
    if (!s) throw ioError(`${where}: 未找到 rosterId=${tok.rosterId} 的舰娘`);
    return s;
  }
  const q = String(tok.name || '').trim();
  const exact = port.ships.filter((s) => PL.normName(s.name) === PL.normName(q));
  const cands = exact.length ? exact : port.ships.filter((s) => PL.matchesShipQuery(s, q));
  if (!cands.length) throw ioError(`${where}: 港区没有名为「${q}」的舰娘`);
  if (cands.length > 1) {
    const byLv = cands.slice().sort((a, b) => b.lv - a.lv);
    if (exact.length !== 1) throw ioError(`${where}: 「${q}」匹配到多艘舰娘（${byLv.slice(0, 5).map((s) => `${s.name} Lv${s.lv} #${s.rosterId}`).join('、')}），请改用 rosterId`);
  }
  return cands[0];
}

function equipFromReq(port, base, raw, where, isEx) {
  if (raw === null) return null;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw ioError(`${where} 格式无效`);
  const id = Number(raw.id);
  const master = Number.isInteger(id) ? port.wctf.byId.get(id) : null;
  if (!master) throw ioError(`${where}: 未知装备 ID ${raw.id}`);
  const lv = raw.lv == null ? 0 : Number(raw.lv);
  const alv = raw.alv == null ? 0 : Number(raw.alv);
  if (!(Number.isInteger(lv) && lv >= 0 && lv <= 10)) throw ioError(`${where}.lv 需为 0~10`);
  if (!(Number.isInteger(alv) && alv >= 0 && alv <= 7)) throw ioError(`${where}.alv 需为 0~7`);
  const eq = { ...master, lv, alv };
  const ok = isEx ? PL.canEquipExSlotMaster(base, eq) : PL.canEquipMaster(base, eq);
  if (!ok) throw ioError(`${where}: ${base.name} 不能装备 ${master.name}`);
  return eq;
}

function shipsOfSpec(port, spec, where) {
  if (spec.mode === 'fleet') {
    const f = port.fleets[spec.fleet - 1];
    if (!f) throw ioError(`${where}: 港区没有第 ${spec.fleet} 舰队（可用 1~${port.fleets.length}）`);
    const ships = (f.shipRosterIds || []).map((id) => port.shipByRosterId.get(id)).filter(Boolean);
    if (!ships.length) throw ioError(`${where}: 第 ${spec.fleet} 舰队为空`);
    return { ships, label: `第${spec.fleet}舰队`, fleet: spec.fleet };
  }
  const ships = spec.ships.map((tok, i) => {
    const base = findShip(port, tok, `${where} 第${i + 1}艘`);
    let equips = base.equips;
    let exEquip = base.exEquip;
    if (tok.equips !== undefined) {
      if (!Array.isArray(tok.equips)) throw ioError(`${where} ${base.name}: equips 必须为数组`);
      if (tok.equips.length > base.slotCount) throw ioError(`${where} ${base.name}: 装备数 (${tok.equips.length}) 超过装备格数 (${base.slotCount})`);
      equips = tok.equips.map((e, k) => (e == null ? null : equipFromReq(port, base, e, `${where} ${base.name} 第${k + 1}格`, false)));
    }
    if (tok.exEquip !== undefined) {
      if (tok.exEquip !== null && !base.exSlotOpened) throw ioError(`${where} ${base.name}: 尚未开启补强增设栏`);
      exEquip = tok.exEquip === null ? null : equipFromReq(port, base, tok.exEquip, `${where} ${base.name} 补强增设`, true);
    }
    return { ...base, equips, exEquip };
  });
  return { ships, label: '手动编成', fleet: null };
}

// the game's same-name rule: no two ships of one remodel chain inside one fleet (400; sim and the optimizers' fixed fleets)
function assertNoSameChainInside(ships, where) {
  const seen = new Map();
  for (const s of ships) {
    const k = PL.shipIdentityKey(s);
    if (seen.has(k)) throw ioError(`${where}: ${seen.get(k)} 与 ${s.name} 是同名舰（同一改造链），不能编在同一支舰队`);
    seen.set(k, s.name);
  }
}

// req -> { support (engine option) | null, fleets: [{ kind, label, fleet, ships }], lines, warnings }
// ctx = { port, mapDef, mainShips, mainFleetIndex? (0-based, CLI sim) }. Errors -> 400 INVALID_SUPPORT.
function resolveRequest(req, ctx) {
  const { port, mapDef, mainShips = [] } = ctx;
  if (!req) return { support: null, fleets: [], lines: [], warnings: [] };
  if (!mapDef || mapDef.supportAllowed !== true) throw ioError(`${mapDef ? mapDef.id : '该海域'} 不能派出支援舰队（目前只有第 5 海域 5-1～5-6 可派前卫 / 决战支援）`);
  const warnings = [];
  const lines = [];
  const fleets = [];
  // A ship sails in one fleet only (roster id). Same-name ships (one remodel chain) are forbidden inside one fleet only: another
  // copy of a main-fleet ship may sail in a support fleet.
  const used = new Map(); // roster id -> where
  const mark = (s, where) => {
    if (used.has(s.rosterId)) throw ioError(`${s.name} 同时出现在${used.get(s.rosterId)}和${where}（同一艘舰只能在一支舰队里）`);
    used.set(s.rosterId, where);
  };
  const sameChainInside = assertNoSameChainInside;
  for (const s of mainShips) mark(s, '本队');
  const out = {};
  for (const kind of ['node', 'boss']) {
    const spec = req[kind];
    if (!spec) continue;
    const where = KIND_LABEL[kind];
    if (spec.mode === 'fleet' && ctx.mainFleetIndex != null && spec.fleet === ctx.mainFleetIndex + 1) {
      throw ioError(`${where}不能用第 ${spec.fleet} 舰队：它是出击本队`);
    }
    if (spec.mode === 'fleet') fleetSpecOf(spec.fleet, where); // (library callers' spec objects: 2~4 as the parsers)
    const { ships, label, fleet } = shipsOfSpec(port, spec, where);
    if (ships.length > 6) throw ioError(`${where}: 最多 6 艘`);
    sameChainInside(ships, `${where}（${label}）`);
    for (const s of ships) mark(s, where);
    const cond = kind === 'node' ? req.nodeCond : req.bossCond;
    // composition / type check by the engine's own rules (2 DD etc.)
    const info = SP.describeFleet(ships, cond, kind);
    if (info.error) throw ioError(`${where}（${label}）: ${info.error}`);
    const exp = ships.filter((s) => s.inExpedition).map((s) => s.name);
    const dock = ships.filter((s) => s.inDock).map((s) => s.name);
    if (exp.length) warnings.push(`${where}（${label}）中 ${exp.join('、')} 正在远征，实际派不出；已按现状模拟`);
    if (dock.length) warnings.push(`${where}（${label}）中 ${dock.join('、')} 正在入渠，实际派不出；已按现状模拟`);
    fleets.push({ kind, label, fleet, ships, cond, info });
    out[kind] = { ships, cond, label };
    lines.push(`🛟 ${where}: ${label}（${info.typeLabel}，${info.condLabel}，理论到场率 ${Math.round(info.arrivalRate * 100)}%）: ${ships.map((s) => `${s.name} Lv${s.lv}`).join('、')}`);
  }
  // equipment over-commit: main fleet + support fleets jointly against the port's inventory (only matters when some ship carries
  // items it does not hold in the port: manual equips / a re-equipped main fleet)
  return { support: Object.keys(out).length ? out : null, fleets, lines, warnings };
}

// Inventory check of the main fleet + the support fleets together (ships carrying items that are not theirs in the port).
// checkFn = portLoader.checkEquipInventory(ships, pool) -> { ok, error } (HTTP /api/sim and CLI sim).
function checkJointInventory(mainShips, resolved, port, checkFn) {
  if (!resolved || !resolved.fleets.length) return { ok: true };
  const all = mainShips.concat(...resolved.fleets.map((f) => f.ships));
  return checkFn(all, port.allWarehouse || port.warehouse || []);
}

// ---------------------------------------------------------------------------------------------------------------------
// Output
// ---------------------------------------------------------------------------------------------------------------------
const pctTxt = (x) => (x == null ? '—' : `${Number(x).toFixed(1)}%`);
// CLI lines for out.support (runMonteCarlo) + avgCost.supportCost
function formatResultLines(supportOut, avgCost) {
  if (!supportOut) return [];
  const lines = ['【支援舰队】'];
  for (const f of supportOut.fleets) {
    lines.push(`  ${f.kindLabel}（${f.label}）: ${f.typeLabel} | ${f.condLabel} | 到场率 理论 ${pctTxt(f.arrivalRate * 100)} / 实测 ${pctTxt(f.measuredArrivalPct)}（${f.attemptsPerSortie.toFixed(2)} 次判定/场）`);
    lines.push(`    每场: 支援伤害 ${f.damagePerSortie.toFixed(1)}，击沉 ${f.killsPerSortie.toFixed(2)}${f.kind === 'boss' ? `，击沉 Boss 旗舰 ${pctTxt(f.flagKillPct)}` : ''}${f.hitRatePct != null ? `，命中率 ${pctTxt(f.hitRatePct)}` : ''}${f.planesLostPerSortie > 0 ? `，被击坠 ${f.planesLostPerSortie.toFixed(1)} 机` : ''}`);
    lines.push(`    消耗/场: 油 ${f.cost.fuel.toFixed(1)}  弹 ${f.cost.ammo.toFixed(1)}${f.cost.bauxite > 0 ? `  铝 ${f.cost.bauxite.toFixed(1)}` : ''}`);
    const nodes = Object.entries(f.byNode || {});
    if (nodes.length) lines.push(`    各点（判定% / 到场% / 伤害 / 击沉）: ${nodes.map(([n, v]) => `${n} ${v.attemptsPct}/${v.arrivedPct}/${v.damage}/${v.kills}`).join('  ')}`);
    for (const n of f.notes || []) lines.push(`    ${n}`);
  }
  if (avgCost && avgCost.supportCost) {
    const c = avgCost.supportCost;
    lines.push(`  支援消耗合计/场: 油 ${c.fuel} 弹 ${c.ammo} 铝 ${c.bauxite}（资源值 ${c.resourceValue}，占综合成本 ${c.shareOfComposite != null ? (c.shareOfComposite * 100).toFixed(1) + '%' : '—'}；已计入综合成本与各成本比率）`);
  }
  return lines;
}

// ---------------------------------------------------------------------------------------------------------------------
// Wave 104 M2: optimizer side (constraints.support from CLI flags; TOP-entry lines)
// ---------------------------------------------------------------------------------------------------------------------
const OPT_SUPPORT_SUB_FLAGS = ['--support-type', '--support-cond', '--support-node-cond', '--support-boss-cond'];
// CLI flags of `opt` -> constraints.support (the optimizer validates it: supportPlanner.normalizeSupportConstraint) or null
function constraintFromCliFlags(flags) {
  const file = flags['--support-file'];
  const sh = flags['--support'];
  const node = flags['--support-node'];
  const boss = flags['--support-boss'];
  if (file == null && sh == null && node == null && boss == null) {
    const stray = OPT_SUPPORT_SUB_FLAGS.filter((k) => flags[k] != null);
    if (stray.length) throw ioError(`${stray.join(' / ')} 需要配合 --support auto|node|boss|both、--support-node / --support-boss 或 --support-file 使用`);
    return null;
  }
  let out = {};
  if (file != null) {
    try {
      out = JSON.parse(require('fs').readFileSync(String(file), 'utf8'));
    } catch (err) {
      throw ioError(`无法读取 --support-file ${file}: ${err.message}`);
    }
    if (!out || typeof out !== 'object' || Array.isArray(out)) throw ioError('--support-file 需要 JSON 对象 { node, boss, type, cond }');
  }
  if (sh != null) {
    const w = String(sh).trim().toLowerCase();
    if (w === 'auto') { out.node = out.node != null ? out.node : 'auto'; out.boss = out.boss != null ? out.boss : 'auto'; out.compare = true; }
    else if (w === 'both') { out.node = out.node != null ? out.node : 'auto'; out.boss = out.boss != null ? out.boss : 'auto'; }
    else if (w === 'node') out.node = out.node != null ? out.node : 'auto';
    else if (w === 'boss') out.boss = out.boss != null ? out.boss : 'auto';
    else if (w !== 'off') throw ioError(`--support 无效: ${JSON.stringify(sh)}（可选 auto / node / boss / both / off）`);
  }
  if (node != null) out.node = String(node);
  if (boss != null) out.boss = String(boss);
  if (flags['--support-type'] != null) out.type = String(flags['--support-type']);
  if (flags['--support-cond'] != null) out.cond = String(flags['--support-cond']);
  if (flags['--support-node-cond'] != null) out.nodeCond = String(flags['--support-node-cond']);
  if (flags['--support-boss-cond'] != null) out.bossCond = String(flags['--support-boss-cond']);
  const offish = (v) => v == null || v === 'off' || v === false;
  if (offish(out.node) && offish(out.boss)) return null;
  return out;
}

// lines of one optimizer TOP entry (item.support from supportPlanner.describe, item.supportCompare on #1, the support cost share
// from item.result.avgCost.supportCost)
const CMP_METRIC = { bossS: ['S 胜率', 'pp'], bossA: ['A 胜以上', 'pp'], bossFlagKill: ['Boss 旗舰击沉', 'pp'], nodeWins: ['目标点胜利', ' 次/百场'],
  kills: ['目标击沉', ' 艘/百场'], tpScore: ['运输得分', ''] };
function formatOptSupportLines(item, detailed = true) {
  const sp = item && item.support;
  if (!sp || !Array.isArray(sp.fleets)) return [];
  const lines = [];
  if (!sp.fleets.length) lines.push('🛟 支援: 港区剩余舰船组不出支援舰队（缺 2 艘驱逐或缺战舰 / 空母）');
  for (const f of sp.fleets) {
    const arr = f.measuredArrivalPct != null ? ` | 到场率 理论 ${pctTxt(f.arrivalRate * 100)} / 实测 ${pctTxt(f.measuredArrivalPct)}` : '';
    const dmg = f.damagePerSortie != null ? ` | 每场支援伤害 ${f.damagePerSortie.toFixed(1)}、击沉 ${f.killsPerSortie.toFixed(2)}${f.hitRatePct != null ? `、命中率 ${pctTxt(f.hitRatePct)}` : ''}` : '';
    const cost = f.cost ? ` | 消耗/场 油 ${f.cost.fuel.toFixed(1)} 弹 ${f.cost.ammo.toFixed(1)}${f.cost.bauxite > 0 ? ` 铝 ${f.cost.bauxite.toFixed(1)}` : ''}` : '';
    lines.push(`🛟 ${f.kindLabel}（${f.label}）: ${f.typeLabel} | ${f.condLabel}${arr}${dmg}${cost}`);
    if (detailed) {
      for (const s of f.ships) lines.push(`     ${s.name} Lv${s.lv}${s.inExpedition ? ' [远征中]' : ''}${s.inDock ? ' [入渠中]' : ''}: [${s.equips.join(', ')}]`);
      for (const n of f.notes || []) lines.push(`     ${n}`);
    } else {
      lines.push(`     ${f.ships.map((s) => `${s.name} Lv${s.lv}`).join('、')}`);
    }
  }
  const c = item.result && item.result.avgCost && item.result.avgCost.supportCost;
  if (detailed && c) lines.push(`🛟 支援消耗合计/场: 油 ${c.fuel} 弹 ${c.ammo} 铝 ${c.bauxite}（资源值 ${c.resourceValue}，占综合成本 ${c.shareOfComposite != null ? (c.shareOfComposite * 100).toFixed(1) + '%' : '—'}；已计入综合成本与各成本比率）`);
  const cmp = item.supportCompare;
  if (cmp && Array.isArray(cmp.rows)) {
    const [mName, mUnit] = CMP_METRIC[cmp.metric] || [cmp.metric || '目标', ''];
    lines.push(`🛟 有无支援对比（本方案本队不变，同种子 ${cmp.trials} 场；括号内为${mName}比无支援的配对差）:`);
    for (const r of cmp.rows) {
      const vs = r.vsNone ? `（${r.vsNone.deltaPct >= 0 ? '+' : ''}${r.vsNone.deltaPct}${mUnit}, z=${r.vsNone.z}）` : '';
      lines.push(`     ${r.label}: Boss 到达 ${r.bossReach}% | S ${r.bossS}%${r.tpScore != null ? ` | 运输得分 ${r.tpScore}` : ''}${vs} | 综合成本/场 ${r.compositeCost}${r.costPerBossS != null ? ` | 每S综合 ${r.costPerBossS}` : ''}`);
    }
    lines.push(`     → 按本次目标推荐: ${cmp.recommended.label}（只比较支援组合，本队不重新寻优）`);
  }
  return lines;
}

// ---------------------------------------------------------------------------------------------------------------------
// Wave 104 M3: support fleets pushed to POI with the main fleet (planBridge.buildSupportBundle input)
// ---------------------------------------------------------------------------------------------------------------------
// sim: resolveRequest() output -> { node?, boss? } (ships = port ship defs with their equipment; fromFleet = fleet:N source)
function pushSupportsFromSim(resolved) {
  const out = {};
  for (const f of (resolved && resolved.fleets) || []) {
    out[f.kind] = {
      ships: f.ships, type: f.info && f.info.type, typeLabel: f.info && f.info.typeLabel, cond: f.cond,
      arrivalRate: f.info && f.info.arrivalRate, ...(f.fleet != null ? { fromFleet: f.fleet } : {}),
    };
  }
  return out;
}
// opt: a TOP entry's support (supportPlanner.describe: ships with equipItems) -> { node?, boss? }
function pushSupportsFromOptItem(item) {
  const out = {};
  for (const f of (item && item.support && item.support.fleets) || []) {
    out[f.kind] = {
      ships: f.ships, type: f.type, typeLabel: f.typeLabel, cond: f.cond, arrivalRate: f.arrivalRate,
      ...(f.fixed && f.fleet != null ? { fromFleet: f.fleet } : {}),
    };
  }
  return out;
}
// true when the comparison's recommendation is not the support combination the entry itself carries (its fleets' kinds, full
// tier, en-route picking first) -- the push then sends the entry's own supports (CLI note / web hint, Wave 105 §88-6.3)
function recommendDiffersFromItem(item, rec) {
  if (!rec || !item || !item.support) return false;
  const kinds = (item.support.fleets || []).map((f) => f.kind);
  const own = kinds.length >= 2 ? 'both' : (kinds[0] || 'none');
  return rec.mode !== own || (rec.tier || 'full') !== 'full' || !!rec.order;
}

// lines after a push: where each plan of the group went, + the slot notes
function pushedGroupLines(bundle) {
  if (!bundle || !Array.isArray(bundle.plans) || bundle.plans.length < 2) return [];
  const where = bundle.plans.map((p) => `${p.role === 'support' ? (p.supportKind === 'boss' ? '决战支援' : '道中支援') : '本队'} → 第${p.fleetIndex}舰队`);
  return [`🛟 本队与支援作为同一组方案推送: ${where.join('；')}（支援方案在 POI 方案列表中可切换查看，出击检查只看本队；支援就位情况显示在本队方案的选图标记上）`,
    ...(bundle.notes || []).map((n) => `⚠️ ${n}`)];
}

module.exports = {
  pushSupportsFromSim,     // Wave 104 M3
  pushSupportsFromOptItem, // Wave 104 M3
  pushedGroupLines,        // Wave 104 M3
  recommendDiffersFromItem, // Wave 105
  constraintFromCliFlags, // Wave 104 M2
  formatOptSupportLines,  // Wave 104 M2
  COND_POLICIES,
  DEFAULT_COND,
  requestFromCliFlags,
  requestFromBody,
  resolveRequest,
  checkJointInventory,
  formatResultLines,
  parseFleetArg,
  fleetSpecFromBody, // Wave 104 M2 (supportPlanner: constraints.support)
  shipsOfSpec,       // Wave 104 M2
  normCond,          // Wave 104 M2
  assertNoSameChainInside, // Wave 105 (geminireview3 §88-5.3: the optimizers' fixed fleets)
  ioError,
};
