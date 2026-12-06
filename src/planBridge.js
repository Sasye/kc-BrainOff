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

function resolveDefaultPlanPath() {
  if (process.env.KC_PLAN_PATH) return process.env.KC_PLAN_PATH;
  if (process.env.KC_SNAPSHOT_PATH) {
    return path.join(path.dirname(process.env.KC_SNAPSHOT_PATH), 'plan.json');
  }
  const poiDir = resolvePoiDataDir();
  const primaryDir = path.join(poiDir, 'brainoff');
  const primary = path.join(primaryDir, 'plan.json');
  if (fs.existsSync(primaryDir)) return primary;
  const legacySnap = path.join(poiDir, 'claude-bridge', 'snapshot.json');
  if (fs.existsSync(legacySnap)) return path.join(poiDir, 'claude-bridge', 'plan.json');
  return primary;
}

function normalizeFormationId(val) {
  if (val == null || val === '') return null;
  if (typeof val === 'number' && Number.isInteger(val) && val >= 1 && val <= 6) return val;
  const key = String(val).trim().toLowerCase().replace(/[\s_-]+/g, '');
  return FORMATION_NAME_TO_ID[key] || null;
}

function normalizeFormations(raw) {
  if (!raw || typeof raw !== 'object') return undefined;
  const def = normalizeFormationId(raw.default);
  const nodes = {};
  if (raw.nodes && typeof raw.nodes === 'object') {
    for (const [k, v] of Object.entries(raw.nodes)) {
      const nk = String(k || '').trim().toUpperCase();
      const fv = normalizeFormationId(v);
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
  if (spec.lv != null && Number(spec.lv) > 0) out.lv = Number(spec.lv);
  if (spec.minLv != null && Number(spec.minLv) > 0) out.minLv = Number(spec.minLv);
  if (spec.alv != null && Number(spec.alv) > 0) out.alv = Number(spec.alv);
  if (spec.minAlv != null && Number(spec.minAlv) > 0) out.minAlv = Number(spec.minAlv);
  return out;
}

function formatFormationNote(item) {
  const parts = [];
  const topPath = item && item.result && Array.isArray(item.result.topPaths) && item.result.topPaths[0];
  if (topPath && topPath.path) {
    parts.push(`主路线 ${topPath.path}(${topPath.rate}%)`);
  }
  const ef = item && item.result && item.result.effectiveFormations;
  if (ef && typeof ef === 'object') {
    const defName = FORMATIONS[ef.default]?.name || ef.default || '';
    const overrides = Object.entries(ef.nodes || {})
      .filter(([, f]) => f && f !== ef.default)
      .map(([n, f]) => `${n}:${FORMATIONS[f]?.name || f}`);
    if (defName || overrides.length) {
      parts.push(`阵形 ${defName ? `默认${defName}` : ''}${overrides.length ? (defName ? ' · ' : '') + overrides.join(' ') : ''}`);
    }
  } else if (item && item.formation) {
    const defName = FORMATIONS[item.formation]?.name || item.formation;
    const overrides = Object.entries(item.nodeFormations || {})
      .filter(([, f]) => f && f !== item.formation)
      .map(([n, f]) => `${n}:${FORMATIONS[f]?.name || f}`);
    parts.push(`阵形 默认${defName}${overrides.length ? ' · ' + overrides.join(' ') : ''}`);
  }
  const rc = (item && item.routeChoices) || (item && item.result && item.result.routeChoices);
  if (rc && typeof rc === 'object' && Object.keys(rc).length) {
    parts.push(`分歧 ${Object.entries(rc).map(([a, b]) => `${a}→${b}`).join(',')}`);
  }
  return parts.join(' | ');
}

function extractOptFormations(item) {
  const ef = item && item.result && item.result.effectiveFormations;
  if (ef && typeof ef === 'object') {
    return normalizeFormations({ default: ef.default, nodes: ef.nodes });
  }
  if (item && (item.formation || item.nodeFormations)) {
    return normalizeFormations({ default: item.formation, nodes: item.nodeFormations });
  }
  return undefined;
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
    title: opts.title ? String(opts.title).trim() : defaultTitle,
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
  if (opts.id) out.id = String(opts.id);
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
  const formations = normalizeFormations(opts.formations || (opts.formation ? { default: opts.formation, nodes: opts.nodeFormations } : null));
  const routeChoices = normalizeRouteChoices(opts.routeChoices);
  const nightMap = normalizeNightNodes(opts.nightNodes) || {};
  if (opts.bossNode && typeof opts.nightOnBoss === 'boolean') {
    nightMap[String(opts.bossNode).trim().toUpperCase()] = opts.nightOnBoss;
  }
  const nightNodes = Object.keys(nightMap).length ? nightMap : undefined;

  const out = {
    version: 1,
    title: opts.title ? String(opts.title).trim() : `${mapId || '自定义'} 模拟配队`,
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
  if (formations) out.formations = formations;
  if (routeChoices) out.routeChoices = routeChoices;
  if (nightNodes) out.nightNodes = nightNodes;
  if (typeof opts.nightOnBoss === 'boolean') out.bossNight = opts.nightOnBoss;
  return out;
}

function normalizePlanInput(raw, port = null) {
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.ships) || !raw.ships.length) {
    throw new Error('plan.ships 必须为非空数组');
  }
  const shipByRoster = new Map();
  if (port && Array.isArray(port.ships)) {
    for (const ps of port.ships) shipByRoster.set(Number(ps.rosterId), ps);
  }
  const fleetIndex = Math.max(1, Math.min(4, Number(raw.fleetIndex || 1) || 1));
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
      slots: rawSlots.map(toPlanSlot),
      exSlot: toPlanSlot(rawEx),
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

function readPoiPlan(customPath = null) {
  const target = customPath || resolveDefaultPlanPath();
  if (!fs.existsSync(target)) return { path: target, plan: null, plans: [], activeIndex: 0 };
  const parsed = JSON.parse(fs.readFileSync(target, 'utf8'));
  if (!parsed || typeof parsed !== 'object') return { path: target, plan: null, plans: [], activeIndex: 0 };
  if (Array.isArray(parsed.plans)) {
    const valid = parsed.plans.filter((p) => p && Array.isArray(p.ships) && p.ships.length > 0);
    if (!valid.length) return { path: target, plan: null, plans: [], activeIndex: 0 };
    const idx = Math.max(0, Math.min(valid.length - 1, Number(parsed.activeIndex) || 0));
    return { path: target, plan: valid[idx], plans: valid, activeIndex: idx };
  }
  if (Array.isArray(parsed.ships) && parsed.ships.length > 0) {
    return { path: target, plan: parsed, plans: [parsed], activeIndex: 0 };
  }
  return { path: target, plan: null, plans: [], activeIndex: 0 };
}

function matchSamePlanKey(a, b) {
  if (!a || !b) return false;
  if (a.id && b.id && a.id === b.id) return true;
  return Boolean(a.title && b.title && a.title === b.title && (a.map || '') === (b.map || ''));
}

function writePoiPlan(input, customPath = null, opts = {}) {
  const target = customPath || resolveDefaultPlanPath();
  const incoming = Array.isArray(input && input.plans)
    ? { plans: input.plans, activeIndex: Number(input.activeIndex) || 0 }
    : { plans: [input], activeIndex: 0 };

  let finalPlans = incoming.plans.slice();
  let finalIdx = Math.max(0, Math.min(finalPlans.length - 1, incoming.activeIndex));

  if (opts.append) {
    let existing = [];
    try {
      existing = readPoiPlan(target).plans || [];
    } catch (_) {
      existing = [];
    }
    finalPlans = existing.slice();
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
  }

  const payload = serializePlanBundle(finalPlans, finalIdx);
  writeRawJsonAtomic(target, payload);
  return {
    path: target,
    plan: finalPlans[finalIdx],
    plans: finalPlans,
    activeIndex: finalIdx,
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
  if (!cur.plans.length) return { path: target, plan: null, plans: [], activeIndex: 0, cleared: true };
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
  normalizeFormationId,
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
  normalizePlanInput,
  normalizePlanBundle,
  serializePlanBundle,
  writePoiPlan,
  readPoiPlan,
  selectPoiPlan,
  removePoiPlan,
  clearPoiPlan,
};
