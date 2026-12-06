'use strict';
// Wave 28 (Phase C): event presets (data/presets/<name>.json, one key per year). Currently: sanma (秋刀魚祭り).
// A preset only fills ordinary options (objective nodeS + target nodes, ban DC, require FISH>=N); explicit user options win.
const fs = require('fs');
const path = require('path');
const { MAPS } = require('../data/maps');

const PRESET_DIR = path.join(__dirname, '../../data/presets');
const PRESET_NAMES = ['sanma'];
const cache = new Map();

function badInput(msg) {
  const err = new Error(msg);
  err.statusCode = 400;
  err.code = 'INVALID_OPTIMIZER_INPUT';
  return err;
}
function loadPresetFile(name) {
  if (cache.has(name)) return cache.get(name);
  const file = path.join(PRESET_DIR, `${name}.json`);
  if (!fs.existsSync(file)) throw badInput(`预设 ${name} 不存在（${file}）`);
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  cache.set(name, data);
  return data;
}
// "sanma" | "sanma:2026" -> { name, year }
function parsePresetArg(raw) {
  const m = /^([a-z]+)(?::(\d{4}))?$/i.exec(String(raw || '').trim());
  if (!m || !PRESET_NAMES.includes(m[1].toLowerCase())) throw badInput(`未知预设 "${raw}"（可用: ${PRESET_NAMES.join(', ')}，可带年份如 sanma:2026）`);
  return { name: m[1].toLowerCase(), year: m[2] || null };
}
// -> { name, year, def, notice } (latest year when not given; notice when today is before that year's start date)
function resolvePreset(raw, now = new Date()) {
  const { name, year } = parsePresetArg(raw);
  const data = loadPresetFile(name);
  const years = Object.keys(data).filter((k) => /^\d{4}$/.test(k)).sort();
  if (!years.length) throw badInput(`预设 ${name} 没有年份数据`);
  const y = year || years[years.length - 1];
  if (!data[y]) throw badInput(`预设 ${name} 没有 ${y} 年的数据（可用: ${years.join(', ')}）`);
  const def = data[y];
  let notice = null;
  if (def.start && now < new Date(`${def.start}T00:00:00+09:00`)) notice = `${name}:${y} 活动开始日期为 ${def.start}，当前日期更早，渔点/规则可能尚未公布或与往年不同`;
  return { name, year: y, def, notice };
}
// Target nodes of the map ([{node, minRank}]) or null when the map has no fishing node. aRank 'zh' applies aRankAltZh.
function presetTargetNodes(preset, mapId, aRank = 'wiki') {
  const nodes = preset.def.nodes && preset.def.nodes[mapId];
  if (!nodes) return null;
  const alt = aRank === 'zh' && preset.def.aRankAltZh ? (preset.def.aRankAltZh[mapId] || {}) : {};
  return Object.keys(nodes).sort().map((n) => ({ node: n, minRank: alt[n] || nodes[n] }));
}
const presetMaps = (preset) => Object.keys(preset.def.nodes || {});
const unsupportedMaps = (preset) => presetMaps(preset).filter((m) => !Object.prototype.hasOwnProperty.call(MAPS, m));
const fishGearCats = (preset) => (preset.def.gear && Array.isArray(preset.def.gear.FISH) ? preset.def.gear.FISH.slice() : null);
// P3-g: depth charges are fishing gear (en: all depth charges count); the preset bans them by default, so they join FISH only
// when allowed (--allow-dc)
function fishGearCatsFor(preset, allowDc) {
  const base = fishGearCats(preset) || [];
  const dc = (preset.def.gear && preset.def.gear.SUPPORT_DC) || ['DC'];
  return allowDc ? [...base, ...dc.filter((c) => !base.includes(c))] : base;
}
const presetNotes = (preset) => (Array.isArray(preset.def.notes) ? preset.def.notes.slice() : (preset.def.notes ? [String(preset.def.notes)] : []));
// --fish-gear "N" | "N@spread" -> "FISH>=N[@spread]" (0 = none)
function fishGearRequire(raw) {
  if (raw == null || raw === '') return null;
  const m = /^(\d+)(@spread)?$/i.exec(String(raw).trim());
  if (!m) throw badInput(`--fish-gear 无效 "${raw}"（格式: N 或 N@spread，N 为 0~30）`);
  const n = Number(m[1]);
  if (n > 30) throw badInput(`--fish-gear 数量需为 0~30（收到 ${n}）`);
  return n > 0 ? `FISH>=${n}${m[2] ? '@spread' : ''}` : null;
}
const SANMA_INFO = 'ℹ️ 渔点胜次数 ≠ 捕获数：捕获率另受渔具/特效舰加成与渔场衰竭（按大海域，每 7 尾递减）影响，本工具不模拟掉率。';

// Apply a preset to optimizer constraints (mutates and returns a summary). user = { objective, targetNodes, banEquip,
// requireEquip, allowDc, fishGear, aRank } as given by the user (explicit values win).
function applyPresetToConstraints(raw, mapId, c, user = {}) {
  const preset = resolvePreset(raw);
  const nodes = presetTargetNodes(preset, mapId, user.aRank);
  if (!nodes) {
    const sup = presetMaps(preset).filter((m) => !unsupportedMaps(preset).includes(m));
    throw badInput(`${preset.name}:${preset.year} 预设：${mapId} 不是渔点海域（本工具可模拟的渔点海域: ${sup.join(', ')}）`);
  }
  const notes = [];
  if (preset.notice) notes.push(preset.notice);
  notes.push(...presetNotes(preset));
  if (!user.objective) c.objective = preset.def.defaults && preset.def.defaults.objective ? preset.def.defaults.objective : 'nodeS';
  // Wave 31: the cost version (costPerNodeS, e.g. --preset sanma --per-cost) uses the same fishing nodes
  if ((c.objective === 'nodeS' || c.objective === 'costPerNodeS') && !user.targetNodes) c.targetNodes = nodes;
  const ban = [];
  if (user.banEquip) ban.push(...String(user.banEquip).split(/[,，]+/).map((x) => x.trim()).filter(Boolean));
  if (!user.allowDc) for (const b of (preset.def.defaults && preset.def.defaults.ban) || []) if (!ban.includes(b)) ban.push(b);
  if (ban.length) c.banEquip = ban.join(',');
  else delete c.banEquip;
  const req = [];
  if (user.requireEquip) req.push(user.requireEquip);
  const fg = fishGearRequire(user.fishGear);
  if (fg) req.push(fg);
  if (req.length) c.requireEquip = req.join(',');
  c.fishGearCats = fishGearCatsFor(preset, !!user.allowDc);
  return { preset, nodes, notes, unsupported: unsupportedMaps(preset) };
}

module.exports = {
  PRESET_NAMES,
  SANMA_INFO,
  loadPresetFile,
  parsePresetArg,
  resolvePreset,
  presetTargetNodes,
  presetMaps,
  unsupportedMaps,
  fishGearCats,
  fishGearCatsFor,
  presetNotes,
  fishGearRequire,
  applyPresetToConstraints,
};
