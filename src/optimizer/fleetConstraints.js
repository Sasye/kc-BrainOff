'use strict';

// Phase A (Wave 26): fixed roster (--fix-fleet / --ships / fixedRosterIds), exclusion (--exclude) and quest-style fleet
// constraints (--min-ships / --max-ships / --require-stype / --require-group / --require-flag-ship), shared by both optimizers,
// cli.js and server.js. Everything here is plain data in / plain data out (no optimizer imports, so no require cycle).
// Errors carry statusCode 400 (bad input / conflicting options); "the port cannot satisfy it" (422) is decided by the optimizers.
const { STYPE, STYPE_ZH } = require('../rules/constants');
const { matchesShipQuery, shipIdentityKey, normName, loadShipMaster } = require('../data/portLoader');
const { getRemodelRootId } = require('../data/equipBonuses');

const STYPE_BY_CODE = {
  DE: STYPE.DE, DD: STYPE.DD, CL: STYPE.CL, CLT: STYPE.CLT, CA: STYPE.CA, CAV: STYPE.CAV,
  CVL: STYPE.CVL, BB: STYPE.BB, FBB: STYPE.FBB, BBV: STYPE.BBV, CV: STYPE.CV, CVB: STYPE.CVB,
  SS: STYPE.SS, SSV: STYPE.SSV, AV: STYPE.AV, LHA: STYPE.LHA, AR: STYPE.AR, AS: STYPE.AS, CT: STYPE.CT, AO: STYPE.AO,
};
// Names follow maps.js routing sums (c.CVAll / c.CVBig / c.BBAll); DDE = DD + DE
const STYPE_ALIASES = {
  CVALL: [STYPE.CV, STYPE.CVL, STYPE.CVB],
  CVBIG: [STYPE.CV, STYPE.CVB],
  BBALL: [STYPE.FBB, STYPE.BB, STYPE.BBV],
  DDE: [STYPE.DD, STYPE.DE],
};
const CODE_BY_STYPE = Object.fromEntries(Object.entries(STYPE_BY_CODE).map(([k, v]) => [v, k]));
// Constraint-aware skeleton DP: maximum number of counter states (mixed radix); beyond it the optimizer falls back to filtering
const DP_STATE_CAP = 1024;

function fcError(message, statusCode = 400, code = 'BAD_FLEET_CONSTRAINT', details) {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  if (details !== undefined) err.details = details;
  return err;
}
const isUnset = (v) => v === undefined || v === null || v === '';
const nonEmptyList = (v) => Array.isArray(v) ? v.length > 0 : !isUnset(v);
const opOk = (op, v, n) => (op === '>=' ? v >= n : op === '<=' ? v <= n : v === n);
const normOp = (op) => (op === '≥' ? '>=' : op === '≤' ? '<=' : op === '==' ? '=' : op);
// Full-width / unicode comparison operators -> ASCII before parsing (＞= ＜= ＝ ≥ ≤)
const normOpText = (t) => String(t).replace(/＞/g, '>').replace(/＜/g, '<').replace(/＝/g, '=').replace(/≥/g, '>=').replace(/≤/g, '<=');

// ---- Ship-name resolution (Wave 26 review P1/P2) ---------------------------------------------------------------------------
// A name means a ship IDENTITY (remodel chain, shipIdentityKey), not a substring: "潮" must not match 朝潮 / 黑潮.
// 1) exact normName match against the port ships' current names AND every master name of a remodel chain (start2 api_name,
//    wctf ja_jp / zh_cn / en_us), so 响 / Верный / 信赖, 雪风 / 丹阳, 大鲸 / 龙凤, 春日丸 / 大鹰, U-511 / 吕500, Italia / Littorio
//    all resolve to their chain; 2) substring match on the port ship names only when nothing matches exactly.
// Only identities the port owns count; more than one owned identity = ambiguous (callers answer 400 with the candidates).
let masterNameIndex = null;
function getMasterNameIndex() {
  if (masterNameIndex) return masterNameIndex;
  const idx = new Map();
  const add = (name, id) => {
    const k = normName(name);
    if (!k) return;
    const key = `root:${getRemodelRootId(id) || id}`;
    if (!idx.has(k)) idx.set(k, new Set());
    idx.get(k).add(key);
  };
  try {
    const m = loadShipMaster();
    for (const [id, sh] of m.s2ById) add(sh.api_name, id);
    for (const [id, w] of m.wById) if (w && w.name) { add(w.name.ja_jp, id); add(w.name.zh_cn, id); add(w.name.en_us, id); }
  } catch (_) { /* no master data: port names only */ }
  masterNameIndex = idx;
  return idx;
}
const copyRank = (s) => (s.inExpedition ? 2 : s.inDock ? 1 : 0);
// all port copies of an identity, best first: idle, then docked, then on expedition, then higher Lv
const sortCopies = (list) => list.slice().sort((a, b) => copyRank(a) - copyRank(b) || (b.lv || 0) - (a.lv || 0) || a.rosterId - b.rosterId);
function resolveNameIdentities(port, q) {
  const nq = normName(q);
  const exact = new Set();
  for (const sh of port.ships) if (normName(sh.name) === nq) exact.add(shipIdentityKey(sh));
  const mset = getMasterNameIndex().get(nq);
  if (mset) for (const k of mset) exact.add(k);
  const mode = exact.size ? 'exact' : 'substring';
  const keys = exact.size ? exact : new Set(port.ships.filter((sh) => matchesShipQuery(sh, q)).map((sh) => shipIdentityKey(sh)));
  const byKey = new Map();
  for (const sh of port.ships) {
    const k = shipIdentityKey(sh);
    if (!keys.has(k)) continue;
    if (!byKey.has(k)) byKey.set(k, []);
    byKey.get(k).push(sh);
  }
  const owned = [...byKey.entries()].map(([key, list]) => ({ key, copies: sortCopies(list) }));
  return { query: q, mode, owned };
}
const ambiguousError = (q, owned) => {
  const names = owned.map((o) => o.copies[0].name);
  return fcError(`舰名 "${q}" 匹配多艘不同舰娘（${names.slice(0, 5).join('、')}${names.length > 5 ? '…' : ''}），请写全名`, 400, 'SHIP_NAME_AMBIGUOUS', { candidates: names });
};
// exactly one owned identity, or null (not owned); throws 400 when ambiguous
function resolveUniqueIdentity(port, q) {
  const r = resolveNameIdentities(port, q);
  if (r.owned.length > 1) throw ambiguousError(q, r.owned);
  return r.owned[0] || null;
}
// Wave 78 (geminireview2 §51): a mustInclude (--include) query names a ship IDENTITY like the other name options (resolveNameIdentities:
// exact port / remodel-chain names before substrings): "潮" no longer takes 大潮改 / 朝潮, "涟" finds 漣改, and a query matching
// more than one owned identity ("初": 初春 / 初霜 / 初雪) is a 400 naming the candidates instead of a silent pick. One resolver per
// call (the optimizers build it once): keyOf query -> identity key (null = not owned), missing = the queries not owned,
// matches(ship, query), isMust(ship) = any query.
function mustIncludeResolver(port, list) {
  const keyOf = new Map();
  for (const q of Array.isArray(list) ? list : []) {
    if (typeof q !== 'string' || keyOf.has(q)) continue;
    const o = q.trim() ? resolveUniqueIdentity(port, q.trim()) : null; // (throws 400 SHIP_NAME_AMBIGUOUS)
    keyOf.set(q, o ? o.key : null);
  }
  const keys = new Set([...keyOf.values()].filter((k) => k != null));
  return {
    keyOf,
    missing: [...keyOf].filter(([, k]) => k == null).map(([q]) => q),
    matches: (s, q) => { const k = keyOf.get(q); return k != null && shipIdentityKey(s) === k; },
    isMust: (s) => keys.size > 0 && keys.has(shipIdentityKey(s)),
  };
}
// Wave 79 (geminireview2 §58): must-include ships the availability filters removed (--healthy drops docked / expedition / HP <= 50%
// ships, must-include ones too): one reason per query whose identity has no copy left in kept (empty = all present). The
// optimizers answer 422 with these instead of dropping the ship silently.
function mustIncludeShortfall(port, mustR, kept) {
  const keptKeys = new Set(kept.map((s) => shipIdentityKey(s)));
  const out = [];
  const seen = new Set();
  for (const [q, key] of mustR.keyOf) {
    if (key == null || keptKeys.has(key) || seen.has(key)) continue;
    seen.add(key);
    const copies = port.ships.filter((s) => shipIdentityKey(s) === key);
    const state = (s) => [s.inDock ? '入渠中' : null, s.inExpedition ? '远征中' : null, s.maxHp > 0 && s.hp / s.maxHp <= 0.5 ? `HP ${s.hp}/${s.maxHp}` : null].filter(Boolean).join('、') || '不可用';
    out.push(`必带舰「${q}」（${copies.map((s) => `${s.name} Lv${s.lv}：${state(s)}`).join('；')}）不满足 --healthy（只用 HP > 50%、不在入渠 / 远征的舰），没有可用的副本`);
  }
  return out;
}
function strictInt(v) {
  if (typeof v === 'number') return Number.isInteger(v) ? v : NaN;
  if (typeof v === 'string' && /^\s*\d+\s*$/.test(v)) return Number(v);
  return NaN;
}

const ALL_STYPE_CODES = [...Object.keys(STYPE_BY_CODE), ...Object.keys(STYPE_ALIASES)];

// "DD>=4,BBV=2,CV/CVL<=1" / "DD+DE>=4" (string, or array of strings / {stypes:[codes], op, n}) ->
// [{ codes, stypes, op, n, label }]. '/' and '+' both mean "sum over the listed stypes".
function parseStypeExpr(input) {
  const bad = (t) => fcError(`无效 --require-stype 条件 "${t}"（舰种代码可选: ${ALL_STYPE_CODES.join(', ')}；格式如 DD>=4,BBV=2）`, 400, 'BAD_TASK_CONSTRAINT');
  let terms = [];
  if (Array.isArray(input)) {
    for (const it of input) {
      if (typeof it === 'string') terms.push(...it.split(/[,，]/));
      else if (it && typeof it === 'object') {
        const codes = Array.isArray(it.stypes) ? it.stypes : (typeof it.stypes === 'string' ? [it.stypes] : null);
        const n = strictInt(it.n);
        if (!codes || !codes.length || codes.some((x) => typeof x !== 'string') || !Number.isInteger(n) || typeof it.op !== 'string') throw bad(JSON.stringify(it));
        terms.push(`${codes.join('/')}${it.op}${n}`);
      } else throw bad(String(it));
    }
  } else if (typeof input === 'string') {
    terms = input.split(/[,，]/);
  } else {
    throw bad(String(input));
  }
  terms = terms.map((t) => normOpText(t).trim()).filter(Boolean);
  if (!terms.length) throw bad(Array.isArray(input) ? '' : String(input));
  const out = [];
  for (const t of terms) {
    const m = /^([A-Za-z]+(?:\s*[/+]\s*[A-Za-z]+)*)\s*(>=|<=|==|=)\s*(\d+)$/.exec(t);
    if (!m) throw bad(t);
    const op = normOp(m[2]);
    const n = Number(m[3]);
    if (!Number.isInteger(n) || n < 0 || n > 6) throw bad(t);
    const codes = m[1].split(/[/+]/).map((c) => c.trim().toUpperCase());
    const stypes = [];
    for (const c of codes) {
      const sts = STYPE_ALIASES[c] || (STYPE_BY_CODE[c] != null ? [STYPE_BY_CODE[c]] : null);
      if (!sts) throw bad(t);
      for (const st of sts) if (!stypes.includes(st)) stypes.push(st);
    }
    out.push({ codes, stypes, op, n, label: `${m[1].replace(/\s+/g, '').toUpperCase()}${op}${n}` });
  }
  // Contradictory bounds on the same stype set (e.g. DD>=4 with DD<=2)
  const byKey = new Map();
  for (const t of out) {
    const key = t.stypes.slice().sort((a, b) => a - b).join(',');
    if (!byKey.has(key)) byKey.set(key, []);
    byKey.get(key).push(t);
  }
  for (const list of byKey.values()) {
    let lo = null, hi = null;
    for (const t of list) {
      if (t.op !== '<=' && (!lo || t.n > lo.n)) lo = t;
      if (t.op !== '>=' && (!hi || t.n < hi.n)) hi = t;
    }
    if (lo && hi && lo.n > hi.n) throw fcError(`舰种约束自相矛盾: ${lo.label} 与 ${hi.label}`, 400, 'BAD_TASK_CONSTRAINT');
  }
  // Cheap cross-set checks: a lower bound on a subset above an upper bound on its superset (DD>=4 with DDE<=3), and
  // lower bounds on pairwise disjoint sets that add up to more than 6 ships (DD>=4,CV>=3)
  const isSub = (a, b) => a.stypes.every((x) => b.stypes.includes(x));
  for (const a of out) {
    if (a.op === '<=') continue;
    for (const b of out) {
      if (b === a || b.op === '>=') continue;
      if (isSub(a, b) && a.n > b.n) throw fcError(`舰种约束自相矛盾: ${a.label} 与 ${b.label}`, 400, 'BAD_TASK_CONSTRAINT');
    }
  }
  const lows = out.filter((t) => t.op !== '<=' && t.n > 0).sort((a, b) => b.n - a.n);
  const disjoint = [];
  for (const t of lows) if (disjoint.every((d) => !d.stypes.some((x) => t.stypes.includes(x)))) disjoint.push(t);
  const sumLo = disjoint.reduce((acc, t) => acc + t.n, 0);
  if (sumLo > 6) throw fcError(`舰种约束自相矛盾: ${disjoint.map((t) => t.label).join(' + ')} 合计至少 ${sumLo} 艘，超过 6 艘`, 400, 'BAD_TASK_CONSTRAINT');
  return out;
}

// "阳炎|不知火|黑潮>=2" (or {names:[...], op, n}) -> { names, op, n, label }
function parseGroupExpr(input) {
  const bad = (t) => fcError(`无效 --require-group 条件 "${t}"（格式如 "阳炎|不知火|黑潮>=2"：舰名用 | 分隔，>= 时 N 为 1~6，<= / = 时为 0~6）`, 400, 'BAD_TASK_CONSTRAINT');
  let names, op, n, text;
  if (input && typeof input === 'object' && !Array.isArray(input)) {
    text = JSON.stringify(input);
    if (!Array.isArray(input.names) || input.names.some((x) => typeof x !== 'string')) throw bad(text);
    names = input.names.map((x) => x.trim()).filter(Boolean);
    op = typeof input.op === 'string' ? normOp(normOpText(input.op).trim()) : null;
    n = strictInt(input.n);
  } else if (typeof input === 'string') {
    text = input.trim();
    const m = /^(.*?)\s*(>=|<=|==|=)\s*(\d+)$/.exec(normOpText(text));
    if (!m || /[<>=]/.test(m[1])) throw bad(text);
    names = m[1].split(/[|｜]/).map((x) => x.trim()).filter(Boolean);
    op = normOp(m[2]);
    n = Number(m[3]);
  } else {
    throw bad(String(input));
  }
  if (!names.length || !['>=', '<=', '='].includes(op) || !Number.isInteger(n) || n < 0 || n > 6 || (op === '>=' && n < 1)) throw bad(text);
  names = names.filter((x, i) => names.indexOf(x) === i);
  return { names, op, n, label: `${names.join('|')}${op}${n}` };
}

function hasTaskConstraints(c = {}) {
  return !isUnset(c.minShips) || !isUnset(c.maxShips) || nonEmptyList(c.requireStype)
    || (Array.isArray(c.requireGroups) && c.requireGroups.length > 0)
    || (Array.isArray(c.requireFlagShip) && c.requireFlagShip.length > 0);
}

function flagLimitText(flagTypes = [], flagNames = []) {
  const parts = [];
  if (flagTypes.length) parts.push(flagTypes.map((t) => CODE_BY_STYPE[t] || STYPE_ZH[t] || t).join('/'));
  if (flagNames.length) parts.push(flagNames.join('/'));
  return `[${parts.join('；')}]`;
}

// Combined flagship predicate (flagshipTypes AND requireFlagShip); null when neither is set.
// With a port, requireFlagShip names resolve to ship identities (see resolveNameIdentities); without one, substring match.
function makeFlagPred(flagTypes = [], flagNames = [], port = null) {
  if (!flagTypes.length && !flagNames.length) return null;
  let nameOk = () => true;
  if (flagNames.length) {
    if (port && Array.isArray(port.ships)) {
      const keys = new Set();
      for (const q of flagNames) { const o = resolveUniqueIdentity(port, q); if (o) keys.add(o.key); }
      nameOk = (s) => keys.has(shipIdentityKey(s));
    } else {
      nameOk = (s) => flagNames.some((q) => matchesShipQuery(s, q));
    }
  }
  return (s) => !!s && (!flagTypes.length || flagTypes.includes(s.stype)) && nameOk(s);
}

// null when no Phase A task constraint is set (then the optimizers run exactly the pre-Wave-26 code paths).
// counters: stype / group counts; flagPred: flagship predicate (flagshipTypes AND requireFlagShip).
function compileTaskConstraints(c = {}, port = null) {
  if (!hasTaskConstraints(c)) return null;
  const minShips = isUnset(c.minShips) ? null : Number(c.minShips);
  const maxShips = isUnset(c.maxShips) ? null : Number(c.maxShips);
  const counters = [];
  const warnings = [];
  const stypeTerms = nonEmptyList(c.requireStype) ? parseStypeExpr(c.requireStype) : [];
  for (const t of stypeTerms) {
    const set = new Set(t.stypes);
    counters.push({ label: t.label, kind: 'stype', stypes: t.stypes, codes: t.codes, match: (s) => set.has(s.stype), op: t.op, n: t.n });
  }
  const groupTerms = (Array.isArray(c.requireGroups) ? c.requireGroups : []).map(parseGroupExpr);
  for (const t of groupTerms) {
    const names = t.names;
    let match;
    if (port && Array.isArray(port.ships)) {
      // group members are ship identities (remodel chains), never substrings of other names
      const keys = new Set();
      const unknown = [];
      for (const q of names) {
        const o = resolveUniqueIdentity(port, q);
        if (o) keys.add(o.key); else unknown.push(q);
      }
      if (unknown.length) warnings.push(`--require-group "${t.label}" 中的 ${unknown.join('、')} 在港区中不存在（按未持有处理）`);
      match = (s) => keys.has(shipIdentityKey(s));
    } else {
      match = (s) => names.some((q) => matchesShipQuery(s, q));
    }
    counters.push({ label: t.label, kind: 'group', names, match, op: t.op, n: t.n });
  }
  const flagNames = (Array.isArray(c.requireFlagShip) ? c.requireFlagShip : []).map((x) => String(x).trim()).filter(Boolean);
  const flagTypes = (c.flagshipTypes || []).map(Number);
  const flagPred = makeFlagPred(flagTypes, flagNames, port);
  const raw = {
    minShips, maxShips,
    requireStype: stypeTerms.map((t) => t.label),
    requireGroups: groupTerms.map((t) => t.label),
    requireFlagShip: flagNames,
    flagshipTypes: flagTypes,
  };
  const compiled = { minShips, maxShips, counters, flagPred, flagNames, flagTypes, raw, warnings };
  compiled.text = describeTaskConstraints(compiled);
  return compiled;
}

function describeTaskConstraints(compiled) {
  if (!compiled) return '';
  const parts = compiled.counters.map((ct) => ct.label);
  const { minShips: lo, maxShips: hi } = compiled;
  if (lo != null && hi != null) parts.push(lo === hi ? `${lo} 艘` : `${lo}~${hi} 艘`);
  else if (hi != null) parts.push(`≤${hi} 艘`);
  else if (lo != null) parts.push(`≥${lo} 艘`);
  if (compiled.flagNames && compiled.flagNames.length) parts.push(`旗舰∈${flagLimitText(compiled.flagTypes, compiled.flagNames)}`);
  return parts.join(', ');
}

// Final guard used everywhere: { ok, reasons }. checkFlag: ships[0] must satisfy the flagship predicate.
function fleetSatisfies(ships, compiled, { checkFlag = true } = {}) {
  const reasons = [];
  if (!compiled) return { ok: true, reasons };
  const n = ships.length;
  if (compiled.minShips != null && n < compiled.minShips) reasons.push(`舰数 ${n} 低于 --min-ships ${compiled.minShips}`);
  if (compiled.maxShips != null && n > compiled.maxShips) reasons.push(`舰数 ${n} 超出 --max-ships ${compiled.maxShips}`);
  for (const ct of compiled.counters) {
    const v = ships.filter(ct.match).length;
    if (!opOk(ct.op, v, ct.n)) reasons.push(`${ct.label}（实际 ${v}）`);
  }
  if (checkFlag && compiled.flagPred && n && !compiled.flagPred(ships[0])) {
    reasons.push(`旗舰 ${ships[0].name} 不满足旗舰限制 ${flagLimitText(compiled.flagTypes, compiled.flagNames)}`);
  }
  return { ok: reasons.length === 0, reasons };
}

const shipById = (port, id) => (port.shipByRosterId ? port.shipByRosterId.get(id) : null) || (port.ships || []).find((s) => s.rosterId === id) || null;

// Fixed-roster name resolution: an exact normName match beats a substring match; a name matching several distinct identities
// is ambiguous (400); among copies of one identity: idle, then docked, then on expedition, then higher Lv.
function resolveFixedShipName(port, q) {
  const o = resolveUniqueIdentity(port, q);
  if (!o) throw fcError(`未在港区中找到固定阵容舰娘 "${q}"`, 400, 'FIXED_SHIP_NOT_FOUND');
  // every copy of the identity (e.g. 神通 Lv1 and 神通改二 Lv63) competes: idle, docked, expedition, then higher Lv
  return o.copies[0];
}

const FORM_FLAG = { fixFleet: '--fix-fleet', fixedShipNames: '--ships', fixedRosterIds: 'fixedRosterIds', fixedShips: 'fixedShips' };
function fixedRosterForms(c = {}) {
  const forms = [];
  if (!isUnset(c.fixFleet)) forms.push('fixFleet');
  if (Array.isArray(c.fixedShipNames) ? c.fixedShipNames.length > 0 : !isUnset(c.fixedShipNames)) forms.push('fixedShipNames');
  if (Array.isArray(c.fixedRosterIds) ? c.fixedRosterIds.length > 0 : !isUnset(c.fixedRosterIds)) forms.push('fixedRosterIds');
  return forms;
}

// Ships of a fixed roster that bypass minLv / excludeExpedition / excludeDock / onlyHealthy (each bypass is reported)
function computeExemptions(ships, c = {}) {
  const minLv = isUnset(c.minLv) ? 10 : Number(c.minLv);
  const exExp = c.excludeExpedition !== false;
  const exDock = c.excludeDock !== false;
  const out = [];
  for (const s of ships) {
    if (!(s.lv >= minLv)) out.push(`固定阵容豁免：${s.name} Lv${s.lv} 低于 minLv=${minLv}`);
    if (s.inExpedition && (exExp || c.onlyHealthy)) out.push(`固定阵容豁免：${s.name} 远征中（出击前需召回）`);
    if (s.inDock && (exDock || c.onlyHealthy)) out.push(`固定阵容豁免：${s.name} 入渠中`);
    if (c.onlyHealthy && s.maxHp > 0 && s.hp / s.maxHp <= 0.5) out.push(`固定阵容豁免：${s.name} 中破以下 (--healthy)`);
  }
  return out;
}

// null | { ships, source:'fleet'|'ships'|'rosterIds', fleetNo, lockOrder, rosterIds, exemptions }
// The library-internal constraints.fixedShips (ship objects) is NOT handled here (kept unchanged for back-compat).
function resolveFixedRoster(port, c = {}) {
  const forms = fixedRosterForms(c);
  if (!forms.length) return null;
  const legacy = Array.isArray(c.fixedShips) && c.fixedShips.length > 0;
  if (forms.length > 1 || legacy) {
    throw fcError(`冲突选项: ${[...forms, ...(legacy ? ['fixedShips'] : [])].map((f) => FORM_FLAG[f]).join(' 与 ')} 只能指定其一`, 400, 'FIXED_ROSTER_CONFLICT');
  }
  let ships;
  let source;
  let fleetNo = null;
  if (forms[0] === 'fixFleet') {
    const nFleets = Array.isArray(port.fleets) ? port.fleets.length : 0;
    if (!nFleets) throw fcError('港区快照中没有舰队 (fleets) 信息，无法固定阵容。请在 poi 中返回母港刷新快照。', 400, 'NO_FLEETS');
    const num = strictInt(c.fixFleet);
    if (!Number.isInteger(num) || num < 1 || num > nFleets) throw fcError(`无效舰队编号 ${String(c.fixFleet)}（当前港区可用舰队: 1~${nFleets}）`, 400, 'BAD_FLEET_NO');
    ships = (port.fleets[num - 1].shipRosterIds || []).map((id) => shipById(port, id)).filter(Boolean);
    if (!ships.length) throw fcError(`第 ${num} 舰队为空，无法固定阵容`, 400, 'EMPTY_FLEET');
    source = 'fleet';
    fleetNo = num;
  } else if (forms[0] === 'fixedShipNames') {
    const names = c.fixedShipNames;
    if (!Array.isArray(names) || names.some((x) => typeof x !== 'string' || !x.trim())) {
      throw fcError(`参数 fixedShipNames 非法: ${JSON.stringify(names)}（应为 1~6 个舰名字符串）`, 400);
    }
    if (names.length > 6) throw fcError(`固定阵容最多 6 艘（收到 ${names.length} 艘）`, 400, 'FIXED_ROSTER_TOO_LONG');
    ships = names.map((q) => resolveFixedShipName(port, q.trim()));
    source = 'ships';
  } else {
    const ids = c.fixedRosterIds;
    if (!Array.isArray(ids)) throw fcError(`参数 fixedRosterIds 非法: ${JSON.stringify(ids)}（应为 1~6 个 rosterId 整数）`, 400);
    if (ids.length > 6) throw fcError(`固定阵容最多 6 艘（收到 ${ids.length} 艘）`, 400, 'FIXED_ROSTER_TOO_LONG');
    ships = ids.map((raw) => {
      const id = strictInt(raw);
      if (!Number.isInteger(id) || id < 1) throw fcError(`参数 fixedRosterIds 非法: ${JSON.stringify(raw)}（应为正整数 rosterId）`, 400);
      const s = shipById(port, id);
      if (!s) throw fcError(`未找到 rosterId=${id} 的舰娘`, 400, 'FIXED_SHIP_NOT_FOUND');
      return s;
    });
    source = 'rosterIds';
  }
  if (ships.length > 6) throw fcError(`固定阵容最多 6 艘（收到 ${ships.length} 艘）`, 400, 'FIXED_ROSTER_TOO_LONG');
  const seenK = new Set();
  const seenR = new Set();
  for (const s of ships) {
    const k = shipIdentityKey(s);
    if (seenK.has(k) || seenR.has(s.rosterId)) throw fcError(`固定阵容包含重复舰娘: ${s.name}`, 400, 'FIXED_ROSTER_DUPLICATE');
    seenK.add(k);
    seenR.add(s.rosterId);
  }
  return {
    ships,
    source,
    fleetNo,
    lockOrder: c.lockOrder === true,
    rosterIds: ships.map((s) => s.rosterId),
    exemptions: computeExemptions(ships, c),
  };
}

// Rotate the first ship satisfying flagPred to the front (no lock), or check ships[0] (lockOrder). Returns
// { ships, rotated } or { error } (422 text).
function applyFixedFlagship(ships, flagPred, lockOrder, flagTypes = [], flagNames = []) {
  if (!flagPred) return { ships: ships.slice(), rotated: false };
  const lim = flagLimitText(flagTypes, flagNames);
  if (lockOrder) {
    if (!flagPred(ships[0])) return { error: `--lock-order 锁定的旗舰 ${ships[0].name} 不满足旗舰限制 ${lim}` };
    return { ships: ships.slice(), rotated: false };
  }
  const idx = ships.findIndex(flagPred);
  if (idx < 0) return { error: `固定阵容中没有满足旗舰限制 ${lim} 的舰` };
  const out = ships.slice();
  if (idx > 0) { const [f] = out.splice(idx, 1); out.unshift(f); }
  return { ships: out, rotated: idx > 0 };
}

// Expedition ships whose gear stays in the pool for a mustInclude query: when every port ship matching the query is on
// expedition, the optimizers must take an expedition copy, so that copy keeps its own gear (both optimizers use this helper,
// so their warehouses stay index-identical). With onlyHealthy expedition ships are never usable -> nothing kept.
function mustIncludeKeepIds(port, c = {}) {
  const keep = new Set();
  if (c.excludeExpedition === false || c.onlyHealthy) return keep;
  const mr = mustIncludeResolver(port, c.mustInclude); // (Wave 78 §51: identity, not substring)
  for (const q of (Array.isArray(c.mustInclude) ? c.mustInclude : [])) {
    const m = port.ships.filter((s) => mr.matches(s, q));
    if (!m.length || m.some((s) => !s.inExpedition)) continue;
    for (const s of m) keep.add(s.rosterId);
  }
  return keep;
}

// Active warehouse: allWarehouse minus the gear of expedition ships that are NOT kept (fixed roster / mustInclude expedition
// ships keep their own gear). Same subtraction loop as portLoader; an empty keep-set returns port.warehouse itself, so default
// runs are bit-identical. excludeExpedition=false (recall mode) uses allWarehouse as before.
// Phase L (design_lbas §5.2): includeLbasHeld (constraints.lbas.release) appends port.lbasItems (planes held by land bases,
// never in warehouse / allWarehouse) at the END with _lbasHeld: true and _lbasUid (index into port.lbasItems), so warehouse
// indices stay unchanged. heldFilter (optional predicate, e.g. NOT --ban-equip) drops held items the ships may not use
// (review P2-1; the LBAS planner maps uids through _lbasUid). Absent -> as before.
function buildActiveWarehouse(port, opts = {}) {
  const base = buildActiveWarehouseCore(port, opts);
  if (!opts.includeLbasHeld || !port || !Array.isArray(port.lbasItems) || !port.lbasItems.length) return base;
  const held = port.lbasItems.map((e, uid) => ({ ...e, _lbasHeld: true, _lbasUid: uid }));
  return base.concat(opts.heldFilter ? held.filter((e) => opts.heldFilter(e)) : held);
}
function buildActiveWarehouseCore(port, { excludeExpedition = true, keepRosterIds = null } = {}) {
  if (!excludeExpedition) return port.allWarehouse || port.warehouse;
  if (!keepRosterIds || !keepRosterIds.size || !port.allWarehouse) return port.warehouse;
  const warehouse = port.allWarehouse.slice();
  for (const s of port.ships) {
    if (!s.inExpedition || keepRosterIds.has(s.rosterId)) continue;
    const locked = s.exEquip ? [...(s.equips || []), s.exEquip] : (s.equips || []);
    for (const eq of locked) {
      if (!eq || !eq.id) continue;
      let idx = warehouse.findIndex((w) => w.id === eq.id && (w.lv || 0) === (eq.lv || 0) && (w.alv || 0) === (eq.alv || 0));
      if (idx < 0) idx = warehouse.findIndex((w) => w.id === eq.id && (w.lv || 0) === (eq.lv || 0));
      if (idx < 0) idx = warehouse.findIndex((w) => w.id === eq.id);
      if (idx >= 0) warehouse.splice(idx, 1);
    }
  }
  return warehouse;
}

// Phase L (design_lbas §5.5, addendum L4 P3): the map's sortie restrictions (mapDef.fleetLimits, e.g. 6-4 BB / CV <= 2) as a
// fleet predicate for the skeleton enumeration, the ship-swap operators, race merges and the template rosters, so no candidate
// ever reaches routeKit.assertFleetLimits (runMonteCarlo would throw 400 FLEET_LIMIT, also inside the pool workers).
// null when the map declares no limits (every caller then skips the check: unchanged behaviour).
// `partial` (Wave 33, fleetLimits min): the ships are not a whole fleet (must-include ships) -> only the maxima apply.
function mapFleetLimitPred(mapDef) {
  if (!mapDef || !Array.isArray(mapDef.fleetLimits) || !mapDef.fleetLimits.length) return null;
  const RK = require('../data/routeKit');
  return (ships, partial) => RK.checkFleetLimits(mapDef, ships, undefined, partial).length === 0;
}
// Readable violation text of a fleet (null when it is legal or the map has no limits), e.g. 「戦艦級 ≤ 2（当前 3）」
function fleetLimitViolationText(mapDef, ships, partial) {
  if (!mapDef || !Array.isArray(mapDef.fleetLimits) || !mapDef.fleetLimits.length) return null;
  const RK = require('../data/routeKit');
  const bad = RK.checkFleetLimits(mapDef, ships, undefined, partial);
  return bad.length ? RK.fleetLimitText(bad) : null;
}

// --exclude removes whole identities (every copy of the named ship); without a port it falls back to substring matching
const excludeMatcher = (c = {}, port = null) => {
  const ex = Array.isArray(c.mustExclude) ? c.mustExclude.filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim()) : [];
  if (!ex.length) return null;
  if (!port || !Array.isArray(port.ships)) return (s) => ex.some((q) => matchesShipQuery(s, q));
  const keys = new Set();
  for (const q of ex) { const o = resolveUniqueIdentity(port, q); if (o) keys.add(o.key); }
  return (s) => keys.has(shipIdentityKey(s));
};

// Input validation shared by validateOptimizerConstraints (library), cli.js and server.js: throws 400 with a Chinese reason.
function validateTaskAndRosterInputs(port, c = {}) {
  const bad = (field, v, rule) => fcError(`参数 ${field} 非法: ${JSON.stringify(v)}（${rule}）`, 400);
  const strList = (field) => {
    const v = c[field];
    if (isUnset(v)) return [];
    if (!Array.isArray(v) || v.some((x) => typeof x !== 'string' || !x.trim())) throw bad(field, v, '应为舰名字符串数组');
    return v.map((x) => x.trim());
  };
  const incl = Array.isArray(c.mustInclude) ? c.mustInclude.filter((x) => typeof x === 'string') : [];
  const excl = strList('mustExclude');
  const exclKey = new Map(); // exclude query -> identity key
  for (const q of excl) {
    const o = resolveUniqueIdentity(port, q);
    if (!o) throw fcError(`未在港区中找到要排除的舰娘 "${q}"`, 400, 'EXCLUDE_NOT_FOUND');
    exclKey.set(q, o.key);
  }
  if (excl.length && incl.length) {
    const mr = mustIncludeResolver(port, incl); // (Wave 78 §51: identity, not substring)
    for (const s of port.ships) {
      const iq = incl.find((q) => mr.matches(s, q));
      const eq = iq ? excl.find((q) => exclKey.get(q) === shipIdentityKey(s)) : null;
      if (iq && eq) throw fcError(`冲突选项: --include "${iq}" 与 --exclude "${eq}" 指向同一舰娘（${s.name}），不能同时使用`, 400, 'INCLUDE_EXCLUDE_CONFLICT');
    }
  }
  for (const f of ['minShips', 'maxShips']) {
    if (isUnset(c[f])) continue;
    const n = strictInt(c[f]);
    if (!Number.isInteger(n) || n < 1 || n > 6) throw bad(f, c[f], '应为 1~6 的整数');
  }
  if (!isUnset(c.minShips) && !isUnset(c.maxShips) && Number(c.minShips) > Number(c.maxShips)) {
    throw fcError(`--min-ships ${Number(c.minShips)} 大于 --max-ships ${Number(c.maxShips)}`, 400, 'BAD_TASK_CONSTRAINT');
  }
  if (nonEmptyList(c.requireStype)) parseStypeExpr(c.requireStype);
  if (!isUnset(c.requireGroups)) {
    if (!Array.isArray(c.requireGroups)) throw bad('requireGroups', c.requireGroups, '应为数组，如 ["阳炎|不知火>=2"]');
    for (const g of c.requireGroups) {
      const t = parseGroupExpr(g);
      const owned = t.names.map((q) => resolveUniqueIdentity(port, q)); // throws 400 on an ambiguous name
      if (!owned.some(Boolean)) {
        throw fcError(`--require-group "${t.label}" 中的舰娘在港区均不存在`, 400, 'GROUP_NOT_FOUND');
      }
    }
  }
  for (const q of strList('requireFlagShip')) {
    if (!resolveUniqueIdentity(port, q)) throw fcError(`未在港区中找到旗舰限制舰娘 "${q}"`, 400, 'FLAG_SHIP_NOT_FOUND');
  }
  if (!isUnset(c.lockOrder) && typeof c.lockOrder !== 'boolean') throw bad('lockOrder', c.lockOrder, '应为 true / false');
  if (!isUnset(c.stage3CrossSwap) && typeof c.stage3CrossSwap !== 'boolean') throw bad('stage3CrossSwap', c.stage3CrossSwap, '应为 true / false');
  // §92 switches (absent = on / 'auto'; pre84 turns them off, globalOptimizer PRE84)
  for (const f of ['touchPlanV2', 'stage1TouchUnits', 'touchGear', 'stage3TouchGear', 'polishTouch', 'fleetAir', 'polishFleetAir', 'polishAntiInstall',
    'torpSqdLookoutFit', 'stage3ExRefillPlus', 'stage3ExTransfer', 'stage3OrderSameType', 'polishCrossSwap', 'polishOrderAll',
    'stage3TrainingCruiser', 'ddExRadarKit', 'supportShellPool', 'supportShellCross', // (+ §93 support loadouts)
    'stage3NightAuxMulti', 'stage3LookoutSlots', // (§94)
    'touchGearTake', 'touchRefitTake', 'xferTouch', 'touchKongouByShip', // (§95)
    'polishPlateauJoint', 'polishCoupledXfer', 'polishCrossover', 'unionSecondBudget', 'unionLineageDuel', 'polishPassExtend', 'plateauThirdLook', 'tieKeepStrict', // (Wave 111b / 111c)
    'passANearTie', 'polishCutBand', 'polishAntiInstallShell', // (Wave 114 / 114b)
    'polishSwapKit', // (Wave 115)
    'polishCrossBucket', 'polishKitExchange', 'polishSurplusFill', 'polishAiConcentrate', 'passAJump', 'polishRoleRedo', 'polishCvShape', 'polishPassExtendSec', 'exLookoutDup', 'flagSweepLeader', 'unionLbas']) { // (Wave 116; Block 9 B: polishRoleRedo, polishCvShape, polishPassExtendSec)
    if (!isUnset(c[f]) && typeof c[f] !== 'boolean') throw bad(f, c[f], '应为 true / false');
  }
  // (Wave 117, geminireview3 §98: the high-luck destroyer DA / TCI choices and the two DD-loadout fixes)
  for (const f of ['ddSpecialCIFirst', 'ddModeDAFit', 'ddLuckStage1', 'ddLuckProfiles', 'ddLuckFleetAssign', 'stage2EliteBand', 'unionSecondFair', 'ddFillKeepDA', 'speedKeepGear', 'nightCvFirst']) { // (+ Wave 117b / 117c; geminireview3 §101-1, §102)
    if (!isUnset(c[f]) && typeof c[f] !== 'boolean') throw bad(f, c[f], '应为 true / false');
  }
  // (geminireview3 §99: the --pareto extra Stage 3 start, the carrier plane re-solve and the surface step of the Pareto alternative)
  for (const f of ['paretoElite', 'paretoCvAir', 'paretoSurface']) {
    if (!isUnset(c[f]) && typeof c[f] !== 'boolean') throw bad(f, c[f], '应为 true / false');
  }
  // (Wave 125, speed only -- the result is the same: auto-equip on the worker pool, Stage 3 replays from the last complete pass)
  for (const f of ['parallelEquip', 'resumePasses']) {
    if (!isUnset(c[f]) && typeof c[f] !== 'boolean') throw bad(f, c[f], '应为 true / false');
  }
  // (Block 9 B: independent complete searches run at once, the best #1 is returned; default by the CPU count, globalOptimizer multiStartCount)
  if (!isUnset(c.multiStart) && !(Number.isInteger(c.multiStart) && c.multiStart >= 1 && c.multiStart <= 4)) throw bad('multiStart', c.multiStart, '应为 1~4 的整数');
  // (Block 9 B: the union polish halving rounds' trials and its sortie budget scaled together; default 4, globalOptimizer POLISH_SCALE)
  if (!isUnset(c.polishScale) && !(typeof c.polishScale === 'number' && c.polishScale >= 1 && c.polishScale <= 16)) throw bad('polishScale', c.polishScale, '应为 1~16 的数');
  if (!isUnset(c.antiInstallPicker) && !['auto', 'engine', 'legacy'].includes(c.antiInstallPicker)) throw bad('antiInstallPicker', c.antiInstallPicker, '应为 auto / engine / legacy');
  const fixed = resolveFixedRoster(port, c);
  const legacyFixed = Array.isArray(c.fixedShips) && c.fixedShips.length > 0;
  // (the library-internal fixedShips objects have no lock-order support: rejected rather than silently ignored)
  if (c.lockOrder === true && !fixed) {
    throw fcError(legacyFixed ? '--lock-order 不支持库内部 fixedShips，请改用 fixedRosterIds / fixedShipNames' : '--lock-order 需配合 --fix-fleet 或 --ships 使用', 400, 'LOCK_ORDER_WITHOUT_FIXED');
  }
  if (fixed) {
    if (incl.length) throw fcError('冲突选项: 固定阵容 (--fix-fleet/--ships) 已确定全部舰娘，不能再用 --include', 400, 'FIXED_INCLUDE_CONFLICT');
    for (const q of excl) {
      const hit = fixed.ships.find((s) => exclKey.get(q) === shipIdentityKey(s));
      if (hit) throw fcError(`冲突选项: --exclude "${q}" 指向固定阵容中的舰娘（${hit.name}）`, 400, 'FIXED_EXCLUDE_CONFLICT');
    }
  }
  return { fixed };
}

// Why a port ship is not in the usable pool (for 422 reasons); null = it is usable
function filteredReason(s, c, minLv, exclHit) {
  if (exclHit && exclHit(s)) return '被 --exclude 排除';
  if (c.onlyHealthy && (s.inDock || s.inExpedition || s.hp / s.maxHp <= 0.5)) return '被 --healthy 排除';
  if (c.excludeExpedition !== false && s.inExpedition) return '远征中';
  if (c.excludeDock !== false && s.inDock) return '入渠中';
  if (!(s.lv >= minLv)) return `被 minLv=${minLv} 排除`;
  return null;
}

// "BBV=2：可用航战 0 艘" / "吹雪|白雪>=3：可用 2 艘（另有 深雪 Lv6、初雪 Lv1 被 minLv=10 排除）"
function explainCounterShortfall(port, ct, available, usableShips, c = {}, minLv = 10) {
  const usableKeys = new Set(usableShips.map((s) => shipIdentityKey(s)));
  const exclHit = excludeMatcher(c, port);
  const groups = new Map();
  const seen = new Set();
  for (const s of port.ships) {
    if (!ct.match(s)) continue;
    const k = shipIdentityKey(s);
    if (usableKeys.has(k) || seen.has(k)) continue;
    const r = filteredReason(s, c, minLv, exclHit);
    if (!r) continue;
    seen.add(k);
    if (!groups.has(r)) groups.set(r, []);
    groups.get(r).push(`${s.name} Lv${s.lv}`);
  }
  const extra = [...groups.entries()].map(([r, list]) => `${list.slice(0, 6).join('、')}${list.length > 6 ? ` 等 ${list.length} 艘` : ''} ${r}`).join('；');
  const what = ct.kind === 'stype' ? `可用${ct.stypes.map((st) => STYPE_ZH[st] || st).join('/')} ${available} 艘` : `可用 ${available} 艘`;
  return { text: `${ct.label}：${what}${extra ? `（另有 ${extra}）` : ''}`, minLvFiltered: [...groups.keys()].some((r) => r.startsWith('被 minLv')) };
}

// Wave 65 (geminireview §43 P2): ships named by --require-flag-ship (by name; flagship types aside) or by a --require-group term
// that asks for them (op >=, or = with n > 0; not <= / = 0, which only limit) are exempt from minLv like --include (both
// optimizers, same filter). Returns null without such names, else s -> 'flag' | 'group' | null (the naming source; flag first).
function namedShipPred(compiled, port) {
  if (!compiled) return null;
  const flagOk = compiled.flagNames && compiled.flagNames.length ? makeFlagPred([], compiled.flagNames, port) : null;
  const groups = (compiled.counters || []).filter((ct) => ct.kind === 'group' && (ct.op === '>=' || (ct.op === '=' && ct.n > 0)));
  if (!flagOk && !groups.length) return null;
  return (s) => (flagOk && flagOk(s) ? 'flag' : (groups.some((ct) => ct.match(s)) ? 'group' : null));
}
// One note line per source for the named ships actually admitted below minLv (ships = the optimizer's usable pool after the
// identity dedup; --include ships excluded by isMust: they are exempt anyway). e.g.
// 「旗舰 大鲸 Lv7 低于 minLv=10，因 --require-flag-ship 点名已放行」
function minLvExemptNotes(ships, named, minLv, isMust = () => false) {
  if (!named) return [];
  const by = { flag: [], group: [] };
  for (const s of ships) {
    if (s.lv >= minLv || isMust(s)) continue;
    const src = named(s);
    if (src) by[src].push(`${s.name} Lv${s.lv}`);
  }
  const out = [];
  if (by.flag.length) out.push(`旗舰 ${by.flag.join('、')} 低于 minLv=${minLv}，因 --require-flag-ship 点名已放行`);
  if (by.group.length) out.push(`${by.group.slice(0, 6).join('、')}${by.group.length > 6 ? ` 等 ${by.group.length} 艘` : ''} 低于 minLv=${minLv}，因 --require-group 点名已放行`);
  return out;
}
// "旗舰限制 [大鲸]：可用 0 艘（另有 大鲸 Lv1 远征中）": like explainCounterShortfall for the flagship predicate (named ships are
// exempt from minLv, so only their other filters show); names the port does not hold are listed as such.
function explainFlagShortfall(port, compiled, usableShips, c = {}, minLv = 10) {
  const named = namedShipPred(compiled, port);
  const usableKeys = new Set(usableShips.map((s) => shipIdentityKey(s)));
  const exclHit = excludeMatcher(c, port);
  const groups = new Map();
  const seen = new Set();
  for (const s of port.ships) {
    if (!compiled.flagPred(s)) continue;
    const k = shipIdentityKey(s);
    if (usableKeys.has(k) || seen.has(k)) continue;
    const r = filteredReason(s, c, named && named(s) ? -Infinity : minLv, exclHit) || '不满足其它限制（出击限制等）';
    seen.add(k);
    if (!groups.has(r)) groups.set(r, []);
    groups.get(r).push(`${s.name} Lv${s.lv}`);
  }
  const parts = [...groups.entries()].map(([r, list]) => `${list.slice(0, 6).join('、')}${list.length > 6 ? ` 等 ${list.length} 艘` : ''} ${r}`);
  const missing = (compiled.flagNames || []).filter((q) => !resolveUniqueIdentity(port, q));
  if (missing.length) parts.push(`港区中没有 ${missing.join('、')}`);
  const extra = parts.join('；');
  return {
    text: `旗舰限制 ${flagLimitText(compiled.flagTypes, compiled.flagNames)}：可用 0 艘${extra ? `（另有 ${extra}）` : ''}`,
    minLvFiltered: [...groups.keys()].some((r) => r.startsWith('被 minLv')),
  };
}

// Constraint-aware skeleton DP (exact counts + deterministic unranking over per-bucket take counts).
// bkSizes[b] = ships in bucket b; bkMatch[b][i] = bucket b counts toward counter i (uniform per bucket: stype + group/flag
// mask are part of the bucket key); counters = [{op, n}] (>= saturates at n, <= / = drop transitions above n);
// c0vals = counter values already contributed by locked ships. Mixed-radix state c; S = prod(n_i + 1) (null above stateCap).
// dp[b][r][k][c] = number of ways to pick r ships from buckets b..B-1 using exactly k buckets, ending in a satisfied state.
// With no counters (S = 1) the numbers and the unranking equal the unconstrained DP exactly.
function createConstrainedEnumerator(bkSizes, bkMatch, rem, counters, c0vals = [], stateCap = DP_STATE_CAP) {
  const dims = counters.map((ct) => ct.n + 1);
  const radix = [];
  let S = 1;
  for (const d of dims) {
    radix.push(S);
    S *= d;
    if (S > stateCap) return null;
  }
  const B = bkSizes.length;
  const maxK = Math.min(B, rem);
  const K1 = maxK + 1;
  const at = (r, k, c) => (r * K1 + k) * S + c;
  let c0 = 0;
  let infeasible = false;
  counters.forEach((ct, i) => {
    let v = c0vals[i] || 0;
    if (ct.op === '>=') v = Math.min(v, ct.n);
    else if (v > ct.n) infeasible = true;
    c0 += Math.min(v, ct.n) * radix[i];
  });
  const sat = new Uint8Array(S);
  for (let c = 0; c < S; c++) {
    let ok = true;
    for (let i = 0; i < counters.length && ok; i++) {
      const v = Math.floor(c / radix[i]) % dims[i];
      if (counters[i].op === '>=' ? v < counters[i].n : counters[i].op === '=' ? v !== counters[i].n : false) ok = false;
    }
    sat[c] = ok ? 1 : 0;
  }
  const adv = new Array(B);
  for (let b = 0; b < B; b++) {
    const cap = Math.min(rem, bkSizes[b]);
    adv[b] = [null];
    for (let take = 1; take <= cap; take++) {
      const t = new Int32Array(S);
      for (let c = 0; c < S; c++) {
        let nc = c;
        let ok = true;
        for (let i = 0; i < counters.length; i++) {
          if (!bkMatch[b][i]) continue;
          const v = Math.floor(c / radix[i]) % dims[i];
          let nv = v + take;
          if (counters[i].op === '>=') nv = Math.min(nv, counters[i].n);
          else if (nv > counters[i].n) { ok = false; break; }
          nc += (nv - v) * radix[i];
        }
        t[c] = ok ? nc : -1;
      }
      adv[b].push(t);
    }
  }
  const size = (rem + 1) * K1 * S;
  const dp = new Array(B + 1);
  dp[B] = new Float64Array(size);
  for (let c = 0; c < S; c++) if (sat[c]) dp[B][at(0, 0, c)] = 1;
  for (let b = B - 1; b >= 0; b--) {
    const nx = dp[b + 1];
    const cur = new Float64Array(size);
    const cap = adv[b].length - 1;
    for (let r = 0; r <= rem; r++) {
      for (let k = 0; k <= maxK; k++) {
        for (let c = 0; c < S; c++) {
          let ways = nx[at(r, k, c)]; // take = 0
          if (k > 0) {
            const maxTake = Math.min(cap, r);
            for (let take = 1; take <= maxTake; take++) {
              const c2 = adv[b][take][c];
              if (c2 < 0) continue;
              ways += nx[at(r - take, k - 1, c2)];
              if (ways > 1e12) { ways = 1e12; break; }
            }
          }
          cur[at(r, k, c)] = ways;
        }
      }
    }
    dp[b] = cur;
  }
  const total = (k) => (infeasible || k < 1 || k > maxK ? 0 : dp[0][at(rem, k, c0)]);
  let totalAll = 0;
  for (let k = 1; k <= maxK; k++) totalAll += total(k);
  // rank-th combination (0-based) using exactly targetK buckets -> per-bucket take counts
  const unrank = (rank, targetK) => {
    const takes = new Array(B).fill(0);
    let idx = rank;
    let r = rem;
    let kRem = targetK;
    let c = c0;
    for (let b = 0; b < B && r > 0; b++) {
      const w0 = dp[b + 1][at(r, kRem, c)];
      if (idx < w0) continue;
      idx -= w0;
      const maxTake = Math.min(r, adv[b].length - 1);
      for (let take = 1; take <= maxTake; take++) {
        const c2 = adv[b][take][c];
        const w = (kRem > 0 && c2 >= 0) ? dp[b + 1][at(r - take, kRem - 1, c2)] : 0;
        if (idx < w) {
          takes[b] = take;
          r -= take;
          kRem -= 1;
          c = c2;
          break;
        }
        idx -= w;
      }
    }
    return takes;
  };
  return { S, maxK, total, totalAll, unrank, infeasible };
}

module.exports = {
  STYPE_BY_CODE,
  STYPE_ALIASES,
  CODE_BY_STYPE,
  DP_STATE_CAP,
  parseStypeExpr,
  parseGroupExpr,
  hasTaskConstraints,
  compileTaskConstraints,
  describeTaskConstraints,
  flagLimitText,
  makeFlagPred,
  fleetSatisfies,
  resolveFixedRoster,
  resolveFixedShipName,
  resolveNameIdentities,
  resolveUniqueIdentity,
  mustIncludeResolver, // Wave 78 (geminireview2 §51)
  mustIncludeShortfall, // Wave 79 (geminireview2 §58)
  fixedRosterForms,
  computeExemptions,
  applyFixedFlagship,
  mustIncludeKeepIds,
  buildActiveWarehouse,
  mapFleetLimitPred,
  fleetLimitViolationText,
  excludeMatcher,
  validateTaskAndRosterInputs,
  explainCounterShortfall,
  namedShipPred, minLvExemptNotes, explainFlagShortfall, // Wave 65
  createConstrainedEnumerator,
  opOk,
};
