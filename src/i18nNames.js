'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const DATA_DIR = path.join(__dirname, '../data');

let cachedPayload = null;

function safeReadJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (_) {
    return null;
  }
}

function loadKc3Global(file, globalKey) {
  try {
    const src = fs.readFileSync(file, 'utf8');
    const ctx = {};
    vm.runInNewContext(src, ctx, { timeout: 2000 });
    return ctx[globalKey] || {};
  } catch (_) {
    return {};
  }
}

function loadWctfNames(file) {
  const map = new Map();
  try {
    const raw = fs.readFileSync(file, 'utf8');
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      const o = JSON.parse(line);
      if (o && o.id != null && o.name) map.set(Number(o.id), o.name);
    }
  } catch (_) {}
  return map;
}

/**
 * Build compact master trilingual name tables from bundled offline data:
 *  - api_start2.json: official Japanese names (api_mst_ship, api_mst_slotitem)
 *  - kc3_shipdata.js / kc3_eqdata.js: official English names (SHIPDATA, EQDATA)
 *  - wctf/*.nedb: Simplified Chinese names (items.nedb, ships.nedb)
 * Returns { ships: { [id]: [zh, ja, en] }, equips: { [id]: [zh, ja, en] } }
 */
function getI18nNamesPayload() {
  if (cachedPayload) return cachedPayload;

  const prebuilt = safeReadJson(path.join(DATA_DIR, 'i18n_names.json'));
  if (prebuilt && prebuilt.ships && prebuilt.equips) {
    cachedPayload = prebuilt;
    return cachedPayload;
  }

  const s2 = safeReadJson(path.join(DATA_DIR, 'api_start2.json')) || {};
  const enemies = safeReadJson(path.join(DATA_DIR, 'enemies.json')) || {};
  const kc3Ships = loadKc3Global(path.join(DATA_DIR, 'kc3_shipdata.js'), 'SHIPDATA');
  const kc3Equips = loadKc3Global(path.join(DATA_DIR, 'kc3_eqdata.js'), 'EQDATA');
  const wctfItems = loadWctfNames(path.join(DATA_DIR, 'wctf/items.nedb'));
  const wctfShips = loadWctfNames(path.join(DATA_DIR, 'wctf/ships.nedb'));

  const ships = {};
  for (const s of (s2.api_mst_ship || [])) {
    const id = Number(s.api_id);
    if (!id) continue;
    const isAbyssal = id >= 1500;
    const yomi = String(s.api_yomi || '').trim();
    const rawJa = String(s.api_name || '').trim();
    const enObj = kc3Ships[id];
    const en = (enObj && enObj.name) ? String(enObj.name).trim() : rawJa;
    let ja = rawJa;
    if (isAbyssal) {
      if (enemies[id] && enemies[id].name) ja = String(enemies[id].name);
      else if (yomi === 'elite' || yomi === 'flagship') ja = `${rawJa}${yomi}`;
    }
    const w = wctfShips.get(id);
    // For remodeled ships wctf stores base zh_cn + numeric suffix; only use zh_cn directly when suffix is absent
    const zh = (!isAbyssal && w && w.zh_cn && !w.suffix) ? String(w.zh_cn).trim() : '';
    ships[id] = [zh, ja, en];
  }
  // Ensure any enemy ID present in enemies.json or kc3Ships is also covered
  for (const [idStr, e] of Object.entries(enemies)) {
    const id = Number(idStr);
    if (!id || ships[id]) continue;
    const ja = String(e.name || '');
    const en = (kc3Ships[id] && kc3Ships[id].name) ? String(kc3Ships[id].name).trim() : ja;
    ships[id] = ['', ja, en];
  }

  const equips = {};
  for (const eq of (s2.api_mst_slotitem || [])) {
    const id = Number(eq.api_id);
    if (!id) continue;
    const ja = String(eq.api_name || '').trim();
    const enObj = kc3Equips[id];
    const en = (enObj && enObj.name) ? String(enObj.name).trim() : ja;
    const w = wctfItems.get(id);
    const zh = (w && w.zh_cn) ? String(w.zh_cn).trim() : '';
    equips[id] = [zh, ja, en];
  }

  cachedPayload = { ships, equips };
  return cachedPayload;
}

module.exports = { getI18nNamesPayload };
