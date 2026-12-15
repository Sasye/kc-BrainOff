'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { FORMATIONS } = require('./engine/constants');

const FORMATION_NAME_TO_ID = {
  '1': 1, '单纵': 1, '单纵阵': 1, '単縦': 1, '単縦陣': 1, 'lineahead': 1,
  '2': 2, '复纵': 2, '复纵阵': 2, '複縦': 2, '複縦陣': 2, 'doubleline': 2,
  '3': 3, '轮型': 3, '轮型阵': 3, '輪形': 3, '輪形陣': 3, 'diamond': 3,
  '4': 4, '梯形': 4, '梯形阵': 4, '梯形陣': 4, 'echelon': 4,
  '5': 5, '单横': 5, '单横阵': 5, '単横': 5, '単横陣': 5, 'lineabreast': 5,
  '6': 6, '警戒': 6, '警戒阵': 6, '警戒陣': 6, 'vanguard': 6,
};

function resolvePoiDataDir() {
  if (process.env.POI_DATA_DIR) return process.env.POI_DATA_DIR;
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || (process.env.USERPROFILE ? path.join(process.env.USERPROFILE, 'AppData', 'Roaming') : null);
    if (appData) return path.join(appData, 'poi');
  } else if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'poi');
  } else {
    const xdg = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
    return path.join(xdg, 'poi');
  }
  return path.join(os.homedir(), '.poi');
}

// Absolute paths (Wave 62: relative env values are resolved against the cwd once, so the Skill / messages show real paths).
// The legacy claude-bridge plan.json is used only while the brainoff folder does not exist AND that legacy plan.json itself
// exists (a user still on the old plugin); otherwise always <poi>/brainoff/plan.json (created on write).
function resolveDefaultPlanPath() {
  if (process.env.KC_PLAN_PATH) return path.resolve(process.env.KC_PLAN_PATH);
  if (process.env.KC_SNAPSHOT_PATH) {
    return path.join(path.dirname(path.resolve(process.env.KC_SNAPSHOT_PATH)), 'plan.json');
  }
  const poiDir = path.resolve(resolvePoiDataDir());
  const primaryDir = path.join(poiDir, 'brainoff');
  const primary = path.join(primaryDir, 'plan.json');
  if (fs.existsSync(primaryDir)) return primary;
  const legacyPlan = path.join(poiDir, 'claude-bridge', 'plan.json');
  if (fs.existsSync(legacyPlan)) return legacyPlan;
  return primary;
}

// Same order as src/data/portLoader.js resolveDefaultSnapshotPath (kept here so the Skill installer does not load the port
// loader): KC_SNAPSHOT_PATH, <poi>/brainoff/snapshot.json, legacy <poi>/claude-bridge/snapshot.json, else the brainoff path.
function resolveDefaultSnapshotPath() {
  if (process.env.KC_SNAPSHOT_PATH) return path.resolve(process.env.KC_SNAPSHOT_PATH);
  const poiDir = path.resolve(resolvePoiDataDir());
  const primary = path.join(poiDir, 'brainoff', 'snapshot.json');
  if (fs.existsSync(primary)) return primary;
  const legacy = path.join(poiDir, 'claude-bridge', 'snapshot.json');
  if (fs.existsSync(legacy)) return legacy;
  return primary;
}

function normalizeFormationId(val) {
  if (val == null || val === '') return null;
  if (typeof val === 'number' && Number.isInteger(val) && val >= 1 && val <= 6) return val;
  const key = String(val).trim().toLowerCase().replace(/[\s_-]+/g, '');
  return FORMATION_NAME_TO_ID[key] || null;
}

// A node value is a formation id / name, or an engine effectiveFormations node entry { reach, forms: [{ formation, ... }] }
// (forms sorted most frequent first) -> the formation the engine fought there most often (Wave 62).
function nodeFormationValue(v) {
  if (v && typeof v === 'object' && !Array.isArray(v)) {
    if (Array.isArray(v.forms) && v.forms.length && v.forms[0]) return v.forms[0].formation;
    return v.formation != null ? v.formation : null;
  }
  return v;
}

function normalizeFormations(raw) {
  if (!raw || typeof raw !== 'object') return undefined;
  const def = normalizeFormationId(raw.default);
  const nodes = {};
  if (raw.nodes && typeof raw.nodes === 'object') {
    for (const [k, v] of Object.entries(raw.nodes)) {
      const nk = String(k || '').trim().toUpperCase();
      const fv = normalizeFormationId(nodeFormationValue(v));
      if (nk && fv) nodes[nk] = fv;
    }
  }
  const hasNodes = Object.keys(nodes).length > 0;
  if (!def && !hasNodes) return undefined;
  const out = {};
  if (def) out.default = def;
  if (hasNodes) out.nodes = nodes;
  return out;
}

function normalizeRouteChoices(raw) {
  if (!raw || typeof raw !== 'object') return undefined;
  const out = {};
  for (const [k, v] of Object.entries(raw)) {
    const nk = String(k || '').trim().toUpperCase();
    const nv = String(v || '').trim().toUpperCase();
    if (nk && nv) out[nk] = nv;
  }
  return Object.keys(out).length ? out : undefined;
}

function normalizeNightNodes(raw) {
  if (!raw) return undefined;
  const out = {};
  if (Array.isArray(raw)) {
    for (const item of raw) {
      const nk = String(item || '').trim().toUpperCase();
      if (nk) out[nk] = true;
    }
  } else if (typeof raw === 'object') {
    for (const [k, v] of Object.entries(raw)) {
      const nk = String(k || '').trim().toUpperCase();
      if (nk && typeof v === 'boolean') out[nk] = v;
    }
  }
  return Object.keys(out).length ? out : undefined;
}

function normalizeNodeNotes(raw) {
  if (!raw || typeof raw !== 'object') return undefined;
  const out = {};
  for (const [k, v] of Object.entries(raw)) {
    const nk = String(k || '').trim().toUpperCase();
    const nv = v != null ? String(v).trim() : '';
    if (nk && nv) out[nk] = nv;
  }
  return Object.keys(out).length ? out : undefined;
}

function normalizeMapRule(raw) {
  if (!raw || typeof raw !== 'object') return undefined;
  const out = {};
  const formations = normalizeFormations(raw.formations);
  const routeChoices = normalizeRouteChoices(raw.routeChoices);
  const nightNodes = normalizeNightNodes(raw.nightNodes);
  const nodeNotes = normalizeNodeNotes(raw.nodeNotes);
  if (formations) out.formations = formations;
  if (routeChoices) out.routeChoices = routeChoices;
  if (nightNodes) out.nightNodes = nightNodes;
  if (typeof raw.bossNight === 'boolean') out.bossNight = raw.bossNight;
  if (nodeNotes) out.nodeNotes = nodeNotes;
  return Object.keys(out).length ? out : undefined;
}

function normalizeMapRules(raw) {
  if (!raw || typeof raw !== 'object') return undefined;
  const out = {};
  for (const [mapKey, rule] of Object.entries(raw)) {
    const mk = String(mapKey || '').trim();
    const nr = normalizeMapRule(rule);
    if (mk && nr) out[mk] = nr;
  }
  return Object.keys(out).length ? out : undefined;
}

function toPlanSlot(spec) {
  if (!spec) return null;
  if (typeof spec !== 'object') return null;
  const masterId = Number(spec.masterId || spec.id || 0);
  if (!(masterId > 0)) return null;
  const out = {
    masterId,
    name: String(spec.name || `#${masterId}`),
  };
  if (Number(spec.memId) > 0) out.memId = Number(spec.memId);
  // 改修★与舰载机熟练度在实战/改修中只会单调提升，推送到 POI 的方案一律按「下限」写入 minLv / minAlv，
  // 避免飞机出击涨熟练（如 熟练3 → 熟练4）或装备升星后误报「现熟练4 ≠ 3」。
  const minLv = Math.max(0, Number(spec.minLv) || 0, Number(spec.lv) || 0);
  const minAlv = Math.max(0, Number(spec.minAlv) || 0, Number(spec.alv) || 0);
  if (minLv > 0) out.minLv = minLv;
  if (minAlv > 0) out.minAlv = minAlv;
  return out;
}

// Wave 62: the formations a pushed plan recommends = the requested default / per-node overrides (item.formation /
// item.nodeFormations, sim --form / --boss-form / --node-form), overlaid with what the engine actually fought at each visited
// node (result.effectiveFormations.nodes[n].forms[0], e.g. the automatic 単横 at pure-sub nodes or 単縦 when 輪形 is not
// allowed). Nodes equal to the default are dropped. Returns undefined when there is nothing to recommend.
function mergePlanFormations(requested, effective) {
  const req = requested && typeof requested === 'object' ? requested : null;
  const ef = effective && typeof effective === 'object' ? effective : null;
  const def = normalizeFormationId(req && req.default) || normalizeFormationId(ef && ef.default);
  const nodes = {};
  const add = (src, onlyMissing) => {
    if (!src || typeof src !== 'object') return;
    for (const [k, v] of Object.entries(src)) {
      const nk = String(k || '').trim().toUpperCase();
      const fv = normalizeFormationId(nodeFormationValue(v));
      if (nk && fv && !(onlyMissing && Object.prototype.hasOwnProperty.call(nodes, nk))) nodes[nk] = fv;
    }
  };
  add(ef && ef.nodes, false); // visited nodes, in route order (the engine's effective formation wins)
  add(req && req.nodes, true); // requested overrides of nodes the simulation never reached
  for (const k of Object.keys(nodes)) if (nodes[k] === def) delete nodes[k];
  return normalizeFormations({ default: def, nodes });
}

function extractOptFormations(item) {
  if (!item || typeof item !== 'object') return undefined;
  const requested = item.formation != null || item.nodeFormations ? { default: item.formation, nodes: item.nodeFormations } : null;
  return mergePlanFormations(requested, item.result && item.result.effectiveFormations);
}

function formatFormationNote(item) {
  const parts = [];
  const topPath = item && item.result && Array.isArray(item.result.topPaths) && item.result.topPaths[0];
  if (topPath && topPath.path) {
    parts.push(`主路线 ${topPath.path}(${topPath.rate}%)`);
  }
  const f = extractOptFormations(item);
  if (f) {
    const defName = f.default ? (FORMATIONS[f.default]?.name || String(f.default)) : '';
    const overrides = Object.entries(f.nodes || {}).map(([n, v]) => `${n}:${FORMATIONS[v]?.name || v}`);
    parts.push(`阵形 ${defName ? `默认${defName}` : ''}${overrides.length ? (defName ? ' · ' : '') + overrides.join(' ') : ''}`);
  }
  const rc = (item && item.routeChoices) || (item && item.result && item.result.routeChoices);
  if (rc && typeof rc === 'object' && Object.keys(rc).length) {
    parts.push(`分歧 ${Object.entries(rc).map(([a, b]) => `${a}→${b}`).join(',')}`);
  }
  return parts.join(' | ');
}

// Wave 62: default plan identity. Appending used to dedupe on (title, map) only, and sim / manual pushes all had the same
// title per map, so a second fleet replaced the first. Auto-titled pushes now carry id = fleet-<map>-<hash of the roster ids
// in order> (same fleet on the same map -> same plan, updated; another fleet -> another plan) and a ship-name digest in the
// title. The same FNV-1a hash is used by public/index.html (Web UI pushes).
function fleetHash(ships) {
  const key = (ships || []).map((s) => (Number(s && s.rosterId) > 0 ? String(Number(s.rosterId)) : `n:${String((s && s.name) || '')}`)).join(',');
  let h = 0x811c9dc5;
  for (let i = 0; i < key.length; i++) {
    h ^= key.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}
function fleetPlanId(mapId, ships) {
  return `fleet-${String(mapId || 'custom')}-${fleetHash(ships)}`;
}
function shipNameDigest(ships) {
  const names = (ships || []).map((s) => String((s && s.name) || `#${(s && s.rosterId) || 0}`));
  if (!names.length) return '';
  return names.length <= 3 ? names.join('/') : `${names.slice(0, 3).join('/')}等${names.length}舰`;
}

function buildPlanFromOptItem(mapId, item, opts = {}) {
  if (!item || !Array.isArray(item.ships) || !item.ships.length) {
    throw new Error('方案缺少有效舰船列表');
  }
  const fleetIndex = Math.max(1, Math.min(4, Number(opts.fleetIndex || 1) || 1));
  const rawLabel = item.label ? String(item.label).trim() : '';
  const prof = item.profName ? String(item.profName).trim() : '';
  const titleParts = [mapId, rawLabel];
  if (prof && !rawLabel.includes(prof)) titleParts.push(prof);
  const defaultTitle = titleParts.filter(Boolean).join(' · ') || `${mapId || ''} 推荐配队`.trim();
  const customTitle = opts.title ? String(opts.title).trim() : '';

  const formations = extractOptFormations(item);
  const routeChoices = normalizeRouteChoices((item && item.routeChoices) || (item && item.result && item.result.routeChoices));
  const nightMap = {};
  const rawNightNodes = opts.nightNodes || (item && item.nightNodes);
  if (Array.isArray(rawNightNodes)) {
    for (const n of rawNightNodes) {
      const nk = String(n || '').trim().toUpperCase();
      if (nk) nightMap[nk] = true;
    }
  } else if (rawNightNodes && typeof rawNightNodes === 'object') {
    Object.assign(nightMap, normalizeNightNodes(rawNightNodes) || {});
  }
  const bossNight = typeof opts.nightOnBoss === 'boolean'
    ? opts.nightOnBoss
    : (typeof item.nightOnBoss === 'boolean' ? item.nightOnBoss : true);
  if (opts.bossNode) {
    nightMap[String(opts.bossNode).trim().toUpperCase()] = bossNight;
  }
  const nightNodes = Object.keys(nightMap).length ? nightMap : undefined;

  const out = {
    version: 1,
    title: customTitle || defaultTitle,
    map: String(mapId || item.result?.mapId || ''),
    fleetIndex,
    note: opts.note != null ? String(opts.note) : formatFormationNote(item),
    updatedAt: new Date().toISOString(),
    ships: item.ships.map((s) => {
      const rawSlots = Array.isArray(s.equipItems) ? s.equipItems : (Array.isArray(s.slots) ? s.slots : []);
      const rawEx = s.exEquipItem !== undefined ? s.exEquipItem : (s.exSlot !== undefined ? s.exSlot : null);
      return {
        rosterId: Number(s.rosterId || 0),
        name: String(s.name || `#${s.rosterId || 0}`),
        slots: rawSlots.map(toPlanSlot),
        exSlot: toPlanSlot(rawEx),
      };
    }),
  };
  // an explicit title is the plan's key (same title + map -> replaced on append); auto titles get the fleet id (Wave 62)
  if (opts.id) out.id = String(opts.id);
  else if (!customTitle) out.id = fleetPlanId(out.map || mapId, item.ships);
  if (formations) out.formations = formations;
  if (routeChoices) out.routeChoices = routeChoices;
  if (nightNodes) out.nightNodes = nightNodes;
  if (typeof bossNight === 'boolean') out.bossNight = bossNight;
  return out;
}

function buildPlanFromSimShips(mapId, ships, opts = {}) {
  if (!Array.isArray(ships) || !ships.length) {
    throw new Error('舰队为空，无法生成方案');
  }
  const fleetIndex = Math.max(1, Math.min(4, Number(opts.fleetIndex || 1) || 1));
  const customTitle = opts.title ? String(opts.title).trim() : '';
  const formations = opts.formations
    ? normalizeFormations(opts.formations)
    : mergePlanFormations(opts.formation ? { default: opts.formation, nodes: opts.nodeFormations } : null, opts.effectiveFormations);
  const routeChoices = normalizeRouteChoices(opts.routeChoices);
  const nightMap = normalizeNightNodes(opts.nightNodes) || {};
  if (opts.bossNode && typeof opts.nightOnBoss === 'boolean') {
    nightMap[String(opts.bossNode).trim().toUpperCase()] = opts.nightOnBoss;
  }
  const nightNodes = Object.keys(nightMap).length ? nightMap : undefined;

  const digest = shipNameDigest(ships);
  const out = {
    version: 1,
    title: customTitle || `${mapId || '自定义'} 模拟配队${digest ? ` · ${digest}` : ''}`,
    map: String(mapId || ''),
    fleetIndex,
    note: opts.note != null ? String(opts.note) : '',
    updatedAt: new Date().toISOString(),
    ships: ships.map((s) => {
      const rawSlots = Array.isArray(s.equips) ? s.equips : (Array.isArray(s.slots) ? s.slots : []);
      const rawEx = s.exEquip !== undefined ? s.exEquip : (s.exSlot !== undefined ? s.exSlot : null);
      return {
        rosterId: Number(s.rosterId || 0),
        name: String(s.name || `#${s.rosterId || 0}`),
        slots: rawSlots.map(toPlanSlot),
        exSlot: toPlanSlot(rawEx),
      };
    }),
  };
  if (opts.id) out.id = String(opts.id);
  else if (!customTitle) out.id = fleetPlanId(out.map, ships);
  if (formations) out.formations = formations;
  if (routeChoices) out.routeChoices = routeChoices;
  if (nightNodes) out.nightNodes = nightNodes;
  if (typeof opts.nightOnBoss === 'boolean') out.bossNight = opts.nightOnBoss;
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------
// Wave 104 M3 (geminireview3 §87 §5.2): support fleets in plan.json. The main fleet and its supports are separate plans of
// one group (plans[] + fleetIndex, the existing multi-plan file): main { group, role: 'main' }, each support { group,
// role: 'support', supportKind: 'node' | 'boss', fleetIndex 2..4 }. Older plugins read them as ordinary plans; the plugin
// leaves role 'support' plans out of the sortie checks (they are expedition fleets) and shows their readiness beside the
// main plan. No fleet number is fixed: a support from fleet:N goes back to N, the others to a free fleet (pickSupportFleetSlots).
// ---------------------------------------------------------------------------------------------------------------------
const SUPPORT_KIND_LABEL = { node: '道中支援', boss: '决战支援' };
const SUPPORT_COND_NOTE = { none: '不刷闪', flag: '旗舰刷闪', all: '全员刷闪', snapshot: '按快照士气' };

function planError(msg, code = 'INVALID_PLAN') {
  const e = new Error(msg);
  e.statusCode = 400;
  e.code = code;
  return e;
}

function supportGroupId(mapId, mainShips) {
  return `sortie-${String(mapId || 'custom')}-${fleetHash(mainShips)}`;
}
function supportPlanId(mapId, kind, mainShips) {
  return `support-${kind}-${String(mapId || 'custom')}-${fleetHash(mainShips)}`;
}

// a fleet slot value: 1..4 / '2' / 'auto' / null -> { n } | { auto: true } | null (throws on anything else)
function parseFleetSlot(raw, where, min = 2) {
  if (raw == null || raw === '') return null;
  if (typeof raw === 'string' && raw.trim().toLowerCase() === 'auto') return { auto: true };
  const n = typeof raw === 'string' && /^\s*\d+\s*$/.test(raw) ? Number(raw) : raw;
  if (!(typeof n === 'number' && Number.isInteger(n) && n >= min && n <= 4)) {
    throw planError(`${where} 无效（需为 ${min}~4 的舰队编号或 auto，收到: ${JSON.stringify(raw)}）`, 'SUPPORT_SLOT_INVALID');
  }
  return { n };
}

// Fleet numbers of the support plans.
//   mainFleet: the main plan's fleet (1..4)
//   kinds: { node?: { request: number | 'auto' | null, from: N | null (the support is port fleet N), ships: [rosterId] }, boss?: ... }
// Explicit requests first, then a fleet:N support goes back to N, then the others take a fleet 2..4 that nobody uses: the one
// already holding most of its ships, else one not on an expedition, else the lowest number (a fleet on an expedition is
// still taken, with a note). Two fleets on one number, or no number left -> 400 SUPPORT_SLOT_CONFLICT.
function pickSupportFleetSlots(port, mainFleet, kinds) {
  const fleets = port && Array.isArray(port.fleets) ? port.fleets : [];
  const nFleets = fleets.length ? Math.min(4, fleets.length) : 4;
  const shipById = new Map(((port && port.ships) || []).map((s) => [s.rosterId, s]));
  const idsOf = (n) => {
    const f = fleets[n - 1];
    return f && Array.isArray(f.shipRosterIds) ? f.shipRosterIds.filter(Boolean) : [];
  };
  const main = Number(mainFleet) || 1;
  const used = new Map([[main, `本队（第${main}舰队）`]]);
  const out = {};
  const notes = [];
  const order = ['node', 'boss'].filter((k) => kinds && kinds[k]);
  const take = (k, n, why) => {
    const label = SUPPORT_KIND_LABEL[k];
    if (n > nFleets) throw planError(`${label}${why}第${n}舰队，但港区快照只有 ${nFleets} 支舰队`, 'SUPPORT_SLOT_CONFLICT');
    if (used.has(n)) throw planError(`${label}${why}第${n}舰队，与${used.get(n)}冲突：本队、道中支援、决战支援须在不同舰队`, 'SUPPORT_SLOT_CONFLICT');
    used.set(n, `${label}（第${n}舰队）`);
    out[k] = n;
  };
  for (const k of order) {
    const r = kinds[k].request;
    if (Number.isInteger(r)) take(k, r, '指定推送到');
  }
  for (const k of order) {
    if (out[k] != null) continue;
    const from = Number(kinds[k].from);
    if (Number.isInteger(from) && from >= 2 && from <= 4) take(k, from, '来自'); // (§88-5.2: never back to the 1st fleet)
  }
  for (const k of order) {
    if (out[k] != null) continue;
    const want = new Set(kinds[k].ships || []);
    const cands = [];
    for (let n = 2; n <= nFleets; n++) {
      if (used.has(n)) continue;
      const ids = idsOf(n);
      cands.push({ n, overlap: ids.filter((id) => want.has(id)).length, exp: ids.some((id) => shipById.get(id) && shipById.get(id).inExpedition) });
    }
    if (!cands.length) {
      throw planError(`${SUPPORT_KIND_LABEL[k]}没有空闲的舰队位（${[...used.values()].join('、')} 已占用；港区快照共 ${nFleets} 支舰队）`, 'SUPPORT_SLOT_CONFLICT');
    }
    cands.sort((a, b) => b.overlap - a.overlap || Number(a.exp) - Number(b.exp) || a.n - b.n);
    take(k, cands[0].n, '推送到');
    if (cands[0].exp) notes.push(`${SUPPORT_KIND_LABEL[k]}推送到第${cands[0].n}舰队：该舰队正在远征，回港后再按方案换上支援编成`);
  }
  return { ...out, notes };
}

// one support plan. fleet: supportPlanner.describe() fleet (ships with equipItems) or a resolved sim fleet (ships with equip
// objects); opts: { fleetIndex, mainShips, mainTitle }
function buildSupportPlan(mapId, kind, fleet, opts = {}) {
  if (!SUPPORT_KIND_LABEL[kind]) throw planError(`supportKind 无效: ${JSON.stringify(kind)}`);
  const ships = (fleet && Array.isArray(fleet.ships) ? fleet.ships : []).filter(Boolean);
  if (!ships.length) throw planError(`${SUPPORT_KIND_LABEL[kind]}没有舰船，无法生成方案`);
  const fleetIndex = Number(opts.fleetIndex);
  if (!(Number.isInteger(fleetIndex) && fleetIndex >= 2 && fleetIndex <= 4)) throw planError(`${SUPPORT_KIND_LABEL[kind]}的舰队编号无效: ${opts.fleetIndex}（支援只能在第 2~4 舰队）`, 'SUPPORT_SLOT_INVALID');
  const slotsOf = (s) => {
    const raw = Array.isArray(s.equipItems) ? s.equipItems : (Array.isArray(s.equips) ? s.equips : (Array.isArray(s.slots) ? s.slots : []));
    return raw.map((e) => (e && typeof e === 'object' ? toPlanSlot(e) : null));
  };
  const exOf = (s) => {
    const raw = s.exEquipItem !== undefined ? s.exEquipItem : (s.exEquip !== undefined ? s.exEquip : s.exSlot);
    return raw && typeof raw === 'object' ? toPlanSlot(raw) : null;
  };
  const label = SUPPORT_KIND_LABEL[kind];
  const digest = shipNameDigest(ships);
  const noteParts = [
    fleet.typeLabel || fleet.type || '',
    fleet.cond ? `${SUPPORT_COND_NOTE[fleet.cond] || fleet.cond}${fleet.arrivalRate != null ? `（理论到场率 ${Math.round(fleet.arrivalRate * 100)}%）` : ''}` : '',
    opts.mainTitle ? `配套本队：${opts.mainTitle}` : '',
    '从远征页派出（道中支援 = 前卫支援、决战支援 = 舰队决战支援）',
  ].filter(Boolean);
  return {
    version: 1,
    id: supportPlanId(mapId, kind, opts.mainShips || []),
    group: supportGroupId(mapId, opts.mainShips || []),
    role: 'support',
    supportKind: kind,
    title: `${mapId || '自定义'} ${label}（第${fleetIndex}舰队）${digest ? ` · ${digest}` : ''}`,
    map: String(mapId || ''),
    fleetIndex,
    note: noteParts.join(' | '),
    updatedAt: new Date().toISOString(),
    ships: ships.map((s) => ({
      rosterId: Number(s.rosterId || 0),
      name: String(s.name || `#${s.rosterId || 0}`),
      slots: slotsOf(s),
      exSlot: exOf(s),
    })),
  };
}

// main plan + its supports -> { plans, activeIndex: 0, notes }. supports: { node?: fleet, boss?: fleet } (fleet: as
// buildSupportPlan, plus fromFleet: N when the support is port fleet N); slots: { node?: n | 'auto', boss?: ... }
function buildSupportBundle(mainPlan, supports, port, slots = {}) {
  const kinds = {};
  for (const k of ['node', 'boss']) {
    const f = supports && supports[k];
    if (!f) continue;
    const req = parseFleetSlot(slots[k], k === 'node' ? '道中支援舰队位' : '决战支援舰队位');
    kinds[k] = { request: req && req.n != null ? req.n : null, from: f.fromFleet != null ? Number(f.fromFleet) : null, ships: (f.ships || []).map((s) => Number(s.rosterId)).filter(Boolean) };
  }
  if (!Object.keys(kinds).length) return { plans: [mainPlan], activeIndex: 0, notes: [] };
  const picked = pickSupportFleetSlots(port, mainPlan.fleetIndex, kinds);
  const mainShips = mainPlan.ships;
  const main = { ...mainPlan, group: supportGroupId(mainPlan.map, mainShips), role: 'main' };
  const plans = [main];
  for (const k of ['node', 'boss']) {
    if (!kinds[k]) continue;
    plans.push(buildSupportPlan(mainPlan.map, k, supports[k], { fleetIndex: picked[k], mainShips, mainTitle: mainPlan.title }));
  }
  return { plans, activeIndex: 0, notes: picked.notes };
}

// a group's fleets must differ (main / en-route / boss), one main and one support of each kind per group
function checkPlanGroups(plans) {
  const groups = new Map();
  for (const p of plans) {
    if (!p || !p.group) continue;
    if (!groups.has(p.group)) groups.set(p.group, []);
    groups.get(p.group).push(p);
  }
  for (const [g, list] of groups) {
    const byFleet = new Map();
    for (const p of list) {
      const who = p.role === 'support' ? SUPPORT_KIND_LABEL[p.supportKind] : '本队';
      if (byFleet.has(p.fleetIndex)) throw planError(`方案组 ${g}：${byFleet.get(p.fleetIndex)}与${who}都在第${p.fleetIndex}舰队；本队、道中支援、决战支援须在不同舰队`, 'SUPPORT_SLOT_CONFLICT');
      byFleet.set(p.fleetIndex, who);
    }
    if (list.filter((p) => p.role === 'main').length > 1) throw planError(`方案组 ${g} 有多套本队方案`);
    for (const k of ['node', 'boss']) {
      if (list.filter((p) => p.role === 'support' && p.supportKind === k).length > 1) throw planError(`方案组 ${g} 有多套${SUPPORT_KIND_LABEL[k]}方案`);
    }
  }
}

// Wave 62 (/api/plan input): a slot spec is null / undefined (empty slot) or an object whose masterId (or id) is a positive
// integer; anything else used to be turned into an empty slot silently.
function strictPlanSlot(spec, where) {
  if (spec == null) return null;
  if (typeof spec !== 'object' || Array.isArray(spec)) throw new Error(`${where} 格式无效（应为 { masterId, name } 对象或 null）`);
  const rawId = spec.masterId != null && spec.masterId !== '' && spec.masterId !== 0 ? spec.masterId : spec.id;
  const num = typeof rawId === 'string' && /^\s*\d+\s*$/.test(rawId) ? Number(rawId) : rawId;
  if (!(typeof num === 'number' && Number.isInteger(num) && num > 0)) {
    throw new Error(`${where} 的 masterId 无效（需为正整数，收到: ${JSON.stringify(rawId === undefined ? null : rawId)}）`);
  }
  return toPlanSlot({ ...spec, masterId: num });
}

function normalizePlanInput(raw, port = null) {
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.ships) || !raw.ships.length) {
    throw new Error('plan.ships 必须为非空数组');
  }
  const shipByRoster = new Map();
  if (port && Array.isArray(port.ships)) {
    for (const ps of port.ships) shipByRoster.set(Number(ps.rosterId), ps);
  }
  // Wave 62: fleetIndex must be 1..4 when given (used to be clamped silently, e.g. 7 -> 4)
  let fleetIndex = 1;
  if (raw.fleetIndex != null && raw.fleetIndex !== '') {
    const fi = typeof raw.fleetIndex === 'string' && /^\s*\d+\s*$/.test(raw.fleetIndex) ? Number(raw.fleetIndex) : raw.fleetIndex;
    if (!(typeof fi === 'number' && Number.isInteger(fi) && fi >= 1 && fi <= 4)) {
      throw new Error(`fleetIndex 无效（需为 1~4 的整数，收到: ${JSON.stringify(raw.fleetIndex)}）`);
    }
    fleetIndex = fi;
  }
  const ships = raw.ships.map((s, idx) => {
    if (!s || typeof s !== 'object') throw new Error(`第 ${idx + 1} 艘舰配置无效`);
    const rosterId = Number(s.rosterId || 0);
    const portShip = rosterId > 0 ? shipByRoster.get(rosterId) : null;
    const name = String(s.name || (portShip && portShip.name) || (rosterId > 0 ? `#${rosterId}` : ''));
    if (!rosterId && !name) throw new Error(`第 ${idx + 1} 艘舰缺少 rosterId 或 name`);
    const rawSlots = Array.isArray(s.slots)
      ? s.slots
      : (Array.isArray(s.equipItems) ? s.equipItems : (Array.isArray(s.equips) ? s.equips : []));
    const rawEx = s.exSlot !== undefined
      ? s.exSlot
      : (s.exEquipItem !== undefined ? s.exEquipItem : (s.exEquip !== undefined ? s.exEquip : null));
    return {
      rosterId,
      name,
      slots: rawSlots.map((sp, j) => strictPlanSlot(sp, `第 ${idx + 1} 艘舰第 ${j + 1} 格装备`)),
      exSlot: strictPlanSlot(rawEx, `第 ${idx + 1} 艘舰补强增设装备`),
    };
  });
  const out = {
    version: 1,
    title: String(raw.title || raw.map || raw.mapId || '推荐方案').trim(),
    map: String(raw.map || raw.mapId || '').trim(),
    fleetIndex,
    note: raw.note != null ? String(raw.note) : '',
    updatedAt: raw.updatedAt ? String(raw.updatedAt) : new Date().toISOString(),
    ships,
  };
  if (raw.id) out.id = String(raw.id).trim();
  // Wave 104 M3: the main / support plans of one group (support fleets)
  if (raw.group != null && raw.group !== '') {
    const g = String(raw.group).trim();
    if (!g || g.length > 160) throw planError('group 无效（需为 1~160 字的字符串）');
    out.group = g;
  }
  if (raw.role != null && raw.role !== '') {
    if (raw.role !== 'main' && raw.role !== 'support') throw planError(`role 无效（main / support，收到: ${JSON.stringify(raw.role)}）`);
    if (!out.group) throw planError('role 需与 group 一起给出（同一组的本队与支援方案）');
    out.role = raw.role;
    if (raw.role === 'support') {
      if (raw.supportKind !== 'node' && raw.supportKind !== 'boss') throw planError(`支援方案的 supportKind 无效（node / boss，收到: ${JSON.stringify(raw.supportKind)}）`);
      // (Wave 105 §88-5.2: the 1st fleet cannot go on an expedition)
      if (!(out.fleetIndex >= 2 && out.fleetIndex <= 4)) throw planError(`支援方案须在第 2~4 舰队（第 1 舰队不能派远征），收到 fleetIndex ${out.fleetIndex}`, 'SUPPORT_SLOT_INVALID');
      out.supportKind = raw.supportKind;
    }
  }
  const formations = normalizeFormations(raw.formations);
  const routeChoices = normalizeRouteChoices(raw.routeChoices);
  const nightNodes = normalizeNightNodes(raw.nightNodes);
  const nodeNotes = normalizeNodeNotes(raw.nodeNotes);
  const mapRules = normalizeMapRules(raw.mapRules);
  if (formations) out.formations = formations;
  if (routeChoices) out.routeChoices = routeChoices;
  if (nightNodes) out.nightNodes = nightNodes;
  if (typeof raw.bossNight === 'boolean') out.bossNight = raw.bossNight;
  if (nodeNotes) out.nodeNotes = nodeNotes;
  if (mapRules) out.mapRules = mapRules;
  return out;
}

function normalizePlanBundle(raw, port = null) {
  if (!raw || typeof raw !== 'object') {
    throw new Error('方案 JSON 无效');
  }
  if (Array.isArray(raw.plans)) {
    if (!raw.plans.length) throw new Error('plans 必须为非空数组');
    const plans = raw.plans.map((p) => normalizePlanInput(p, port));
    checkPlanGroups(plans); // (Wave 104 M3)
    const idx = Number.isInteger(raw.activeIndex)
      ? Math.max(0, Math.min(plans.length - 1, raw.activeIndex))
      : 0;
    return { plans, activeIndex: idx };
  }
  const single = normalizePlanInput(raw, port);
  return { plans: [single], activeIndex: 0 };
}

function serializePlanBundle(plans, activeIndex = 0) {
  if (!Array.isArray(plans) || !plans.length) return null;
  const idx = Math.max(0, Math.min(plans.length - 1, Number(activeIndex) || 0));
  if (plans.length === 1) {
    return { ...plans[0], version: 1 };
  }
  return {
    version: 2,
    activeIndex: idx,
    updatedAt: new Date().toISOString(),
    plans,
  };
}

function writeRawJsonAtomic(target, data) {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const tmp = `${target}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, target);
}

// Wave 62: a plan.json that is not valid JSON is reported (409, Chinese message) instead of a raw JSON.parse error, and is
// never merged into or replaced silently: append / select / remove refuse, a replacing push backs it up first.
function planCorruptError(target) {
  const e = new Error(`POI 方案文件已损坏（不是有效的 JSON）：${target}。请先修复该文件；覆盖推送（--push-plan / 「推送到 POI」）会先把它备份为 .corrupt-<时间>.bak 再写入，brainoff plan clear 会删除它`);
  e.code = 'PLAN_CORRUPT';
  e.statusCode = 409;
  return e;
}

function backupCorruptPlan(target) {
  if (!fs.existsSync(target)) return null;
  try {
    JSON.parse(fs.readFileSync(target, 'utf8'));
    return null;
  } catch (_) {
    const backup = `${target}.corrupt-${new Date().toISOString().replace(/[:.]/g, '-')}.bak`;
    fs.copyFileSync(target, backup);
    return backup;
  }
}

// Wave 62: activeIndex indexes the file's plans array; resolve it there before dropping invalid entries (it used to be
// applied to the filtered list, so an invalid plan before the active one activated the wrong plan). An invalid active entry
// falls to the next valid plan after it, else the last valid one. Mirrored in plugin/sortie-matcher.js parsePlanFileObject.
function resolveActivePlan(plans, activeIndex) {
  const valid = [];
  const pos = [];
  plans.forEach((p, i) => {
    if (p && typeof p === 'object' && Array.isArray(p.ships) && p.ships.length > 0) {
      valid.push(p);
      pos.push(i);
    }
  });
  if (!valid.length) return { valid, idx: 0 };
  const raw = Math.max(0, Math.min(plans.length - 1, Math.trunc(Number(activeIndex)) || 0));
  let idx = pos.findIndex((i) => i >= raw);
  if (idx < 0) idx = valid.length - 1;
  return { valid, idx };
}

function readPoiPlan(customPath = null) {
  const target = customPath || resolveDefaultPlanPath();
  if (!fs.existsSync(target)) return { path: target, plan: null, plans: [], activeIndex: 0 };
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(target, 'utf8'));
  } catch (_) {
    throw planCorruptError(target);
  }
  if (!parsed || typeof parsed !== 'object') return { path: target, plan: null, plans: [], activeIndex: 0 };
  if (Array.isArray(parsed.plans)) {
    const { valid, idx } = resolveActivePlan(parsed.plans, parsed.activeIndex);
    if (!valid.length) return { path: target, plan: null, plans: [], activeIndex: 0 };
    return { path: target, plan: valid[idx], plans: valid, activeIndex: idx };
  }
  if (Array.isArray(parsed.ships) && parsed.ships.length > 0) {
    return { path: target, plan: parsed, plans: [parsed], activeIndex: 0 };
  }
  return { path: target, plan: null, plans: [], activeIndex: 0 };
}

// Same plan on append: equal ids when both have one (Wave 62: different ids are different plans even under one title),
// otherwise equal (title, map). Mirrored in plugin/sortie-matcher.js samePlanKey.
function matchSamePlanKey(a, b) {
  if (!a || !b) return false;
  if (a.id && b.id) return String(a.id) === String(b.id);
  return Boolean(a.title && b.title && a.title === b.title && (a.map || '') === (b.map || ''));
}

function writePoiPlan(input, customPath = null, opts = {}) {
  const target = customPath || resolveDefaultPlanPath();
  const incoming = Array.isArray(input && input.plans)
    ? { plans: input.plans, activeIndex: Number(input.activeIndex) || 0 }
    : { plans: [input], activeIndex: 0 };

  let finalPlans = incoming.plans.slice();
  let finalIdx = Math.max(0, Math.min(finalPlans.length - 1, incoming.activeIndex));
  let backupPath = null;

  if (!opts.append) {
    backupPath = backupCorruptPlan(target);
  } else {
    // a corrupt file throws here (planCorruptError, 409): appending never drops an unreadable file silently
    const existing = readPoiPlan(target).plans || [];
    // Wave 104 M3: a group pushed again replaces its old members (a support dropped this time does not linger)
    // (and a main plan pushed again without its group -- the same fleet now without supports -- takes its old supports along)
    const inGroups = new Set(incoming.plans.map((p) => p && p.group).filter(Boolean));
    for (const e of existing) {
      if (e && e.group && e.role === 'main' && incoming.plans.some((p) => matchSamePlanKey(e, p) && p.group !== e.group)) inGroups.add(e.group);
    }
    finalPlans = existing.filter((e) => !(e && e.group && inGroups.has(e.group) && !incoming.plans.some((p) => matchSamePlanKey(e, p))));
    let lastPos = finalPlans.length ? finalPlans.length - 1 : 0;
    for (const p of incoming.plans) {
      const dupIdx = finalPlans.findIndex((e) => matchSamePlanKey(e, p));
      if (dupIdx >= 0) {
        finalPlans[dupIdx] = p;
        lastPos = dupIdx;
      } else {
        finalPlans.push(p);
        lastPos = finalPlans.length - 1;
      }
    }
    finalIdx = lastPos;
    // Wave 104 M3: a pushed group activates its main plan (not the last support)
    const mainIn = incoming.plans.find((p) => p && p.group && p.role === 'main');
    if (mainIn) {
      const at = finalPlans.findIndex((e) => matchSamePlanKey(e, mainIn));
      if (at >= 0) finalIdx = at;
    }
  }
  checkPlanGroups(finalPlans);

  const payload = serializePlanBundle(finalPlans, finalIdx);
  writeRawJsonAtomic(target, payload);
  return {
    path: target,
    plan: finalPlans[finalIdx],
    plans: finalPlans,
    activeIndex: finalIdx,
    ...(backupPath ? { backupPath } : {}),
  };
}

function selectPoiPlan(index, customPath = null) {
  const target = customPath || resolveDefaultPlanPath();
  const cur = readPoiPlan(target);
  if (!cur.plans.length) throw new Error('当前没有可切换的方案');
  const idx = Number(index);
  if (!Number.isInteger(idx) || idx < 0 || idx >= cur.plans.length) {
    throw new Error(`方案索引超出范围 (0~${cur.plans.length - 1})`);
  }
  const payload = serializePlanBundle(cur.plans, idx);
  writeRawJsonAtomic(target, payload);
  return { path: target, plan: cur.plans[idx], plans: cur.plans, activeIndex: idx };
}

function removePoiPlan(index, customPath = null) {
  const target = customPath || resolveDefaultPlanPath();
  const cur = readPoiPlan(target);
  if (!cur.plans.length) throw new Error('当前没有方案，无需删除'); // Wave 62: used to report 「已清空全部方案」
  const idx = Number(index);
  if (!Number.isInteger(idx) || idx < 0 || idx >= cur.plans.length) {
    throw new Error(`方案索引超出范围 (0~${cur.plans.length - 1})`);
  }
  const nextPlans = cur.plans.filter((_, i) => i !== idx);
  if (!nextPlans.length) {
    if (fs.existsSync(target)) fs.unlinkSync(target);
    return { path: target, plan: null, plans: [], activeIndex: 0, cleared: true };
  }
  let nextIdx = cur.activeIndex;
  if (idx < nextIdx) nextIdx -= 1;
  if (nextIdx >= nextPlans.length) nextIdx = nextPlans.length - 1;
  const payload = serializePlanBundle(nextPlans, nextIdx);
  writeRawJsonAtomic(target, payload);
  return { path: target, plan: nextPlans[nextIdx], plans: nextPlans, activeIndex: nextIdx, cleared: false };
}

function clearPoiPlan(customPath = null) {
  const target = customPath || resolveDefaultPlanPath();
  if (fs.existsSync(target)) {
    fs.unlinkSync(target);
    return { path: target, cleared: true };
  }
  return { path: target, cleared: false };
}

module.exports = {
  resolvePoiDataDir,
  resolveDefaultPlanPath,
  resolveDefaultSnapshotPath,
  normalizeFormationId,
  nodeFormationValue,
  mergePlanFormations,
  extractOptFormations,
  fleetHash,
  fleetPlanId,
  shipNameDigest,
  matchSamePlanKey,
  resolveActivePlan,
  normalizeFormations,
  normalizeRouteChoices,
  normalizeNightNodes,
  normalizeNodeNotes,
  normalizeMapRule,
  normalizeMapRules,
  toPlanSlot,
  formatFormationNote,
  buildPlanFromOptItem,
  buildPlanFromSimShips,
  // Wave 104 M3: support fleets
  SUPPORT_KIND_LABEL,
  supportGroupId,
  supportPlanId,
  parseFleetSlot,
  pickSupportFleetSlots,
  buildSupportPlan,
  buildSupportBundle,
  checkPlanGroups,
  normalizePlanInput,
  normalizePlanBundle,
  serializePlanBundle,
  writePoiPlan,
  readPoiPlan,
  selectPoiPlan,
  removePoiPlan,
  clearPoiPlan,
};
