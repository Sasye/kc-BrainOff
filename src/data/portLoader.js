'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { STYPE } = require('../rules/constants');
const { getRemodelRootId, calcVisibleEquipBonus } = require('./equipBonuses');
const LD = require('./lbasData');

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
  return null;
}

function resolveDefaultSnapshotPath() {
  if (process.env.KC_SNAPSHOT_PATH) return process.env.KC_SNAPSHOT_PATH;
  const poiDir = resolvePoiDataDir();
  if (poiDir) {
    const primary = path.join(poiDir, 'brainoff', 'snapshot.json');
    if (fs.existsSync(primary)) return primary;
    const legacy = path.join(poiDir, 'claude-bridge', 'snapshot.json');
    if (fs.existsSync(legacy)) return legacy;
    return primary;
  }
  return path.join(__dirname, '../../data/snapshot.json');
}
const DEFAULT_SNAPSHOT = resolveDefaultSnapshotPath();
const DATA_DIR = path.join(__dirname, '../../data');
const SNAPSHOT_STALE_HOURS = 24;
let lastStaleWarnKey = null;
// Per-process dedupe for console warnings that would otherwise repeat on every server request (still always in port.warnings)
const consoleWarnedKeys = new Set();
function consoleWarnOnce(snapshotPath, msg) {
  const key = `${snapshotPath}|${msg}`;
  if (consoleWarnedKeys.has(key)) return;
  if (consoleWarnedKeys.size > 500) consoleWarnedKeys.clear();
  consoleWarnedKeys.add(key);
  console.warn(`[portLoader] 警告: ${msg}`);
}

const STYPE_NAME_TO_ID = {
  '海防艦': 1, '海防舰': 1,
  '駆逐艦': 2, '驱逐舰': 2,
  '軽巡洋艦': 3, '轻巡洋舰': 3,
  '重雷装巡洋艦': 4, '重雷装巡洋舰': 4,
  '重巡洋艦': 5, '重巡洋舰': 5,
  '航空巡洋艦': 6, '航空巡洋舰': 6,
  '軽空母': 7, '轻空母': 7, '轻型航母': 7,
  '戦艦': 9, '战列舰': 9, '战舰': 9, '巡洋戦艦': 8, '高速战舰': 8,
  '航空戦艦': 10, '航空战舰': 10, '航空战列舰': 10,
  '正規空母': 11, '正规空母': 11, '正规航母': 11,
  '潜水艦': 13, '潜艇': 13,
  '潜水空母': 14, '航空潜艇': 14,
  '水上機母艦': 16, '水上机母舰': 16,
  '揚陸艦': 17, '扬陆舰': 17, '登陆突击舰': 17,
  '装甲空母': 18, '装甲航母': 18,
  '工作艦': 19, '工作舰': 19,
  '潜水母艦': 20, '潜水母舰': 20, '潜艇补给舰': 20,
  '練習巡洋艦': 21, '练习巡洋舰': 21,
  '補給艦': 22, '补给舰': 22,
};

const SPEED_MAP = { '陆上': 0, '低速': 5, '高速': 10, '高速+': 15, '最速': 20 };
const RANGE_MAP = { '无': 0, '短': 1, '中': 2, '长': 3, '超长': 4, '超长+': 5 };

// Wave 79 (geminireview2 §56): a snapshot slotPlanes entry ("onslot/capacity", or a plain number) -> the slot's plane capacity
function parseSlotPlanes(p) {
  const parts = String(p).split('/').map((x) => Number(x));
  if (parts.length < 2) return Number.isFinite(parts[0]) && parts[0] > 0 ? parts[0] : 0;
  const cur = Number.isFinite(parts[0]) ? parts[0] : 0;
  const max = Number.isFinite(parts[1]) ? parts[1] : 0;
  return Math.max(0, cur, max);
}

function normName(s) {
  if (!s) return '';
  return String(s)
    .replace(/\s+/g, '')
    .replace(/[（）()]/g, '')
    .replace(/艦/g, '舰').replace(/戦/g, '战').replace(/偵/g, '侦').replace(/爆/g, '爆')
    .replace(/撃/g, '击').replace(/裝|装/g, '装').replace(/砲/g, '炮').replace(/魚/g, '鱼')
    .replace(/機/g, '机').replace(/対/g, '对').replace(/電/g, '电').replace(/號|号/g, '号')
    .replace(/連|联/g, '联').replace(/単|单/g, '单').replace(/軽|轻/g, '轻').replace(/龍|龙/g, '龙')
    .replace(/雲|云/g, '云').replace(/熟練|熟练/g, '熟练').replace(/見張員|瞭望员/g, '见张员')
    .replace(/聴|听/g, '听').replace(/發|发/g, '发').replace(/動|动/g, '动').replace(/進|进/g, '进')
    .replace(/強|强/g, '强').replace(/練|练/g, '练').replace(/轟|轰/g, '轰')
    .replace(/時/g, '时').replace(/島/g, '岛').replace(/暁/g, '晓').replace(/響/g, '响')
    .replace(/鶴/g, '鹤').replace(/鳳/g, '凤').replace(/霧/g, '雾').replace(/飛/g, '飞')
    .replace(/蒼/g, '苍').replace(/陽/g, '阳').replace(/綾/g, '绫').replace(/叢/g, '丛')
    .replace(/磯/g, '矶').replace(/満/g, '满').replace(/風/g, '风').replace(/長/g, '长')
    .replace(/陸/g, '陆').replace(/愛/g, '爱').replace(/鳥/g, '鸟').replace(/鈴/g, '铃')
    .replace(/張/g, '张').replace(/櫻|桜/g, '樱').replace(/澤|沢/g, '泽')
    .replace(/瞭望员/g, '见张员')
    .replace(/漣/g, '涟').replace(/朧/g, '胧').replace(/輪/g, '轮') // (Wave 78 geminireview2 §51: 漣改 / 朧 / 松輪)
    .toLowerCase();
}

// Canonical ship identity key using remodel-chain root ID (prevents 时雨 vs 時雨改 duplicates!)
function shipIdentityKey(ship) {
  if (!ship) return '';
  const rootId = getRemodelRootId(ship);
  if (rootId > 0) return `root:${rootId}`;
  return `name:${normName(String(ship.name || '').replace(/改二|改三|改|甲|乙|丁|戊/g, ''))}`;
}

// Match user ship name filter across JP Kanji / Simplified Chinese (e.g. '时雨' matches '時雨改')
function matchesShipQuery(ship, query) {
  if (!ship || !query) return false;
  if (String(ship.name || '').includes(query)) return true;
  const nShip = normName(ship.name);
  const nQuery = normName(query);
  return !!nQuery && nShip.includes(nQuery);
}

let cachedWctf = null;
let cachedShipMaster = null;

function loadShipMaster() {
  if (cachedShipMaster) return cachedShipMaster;
  const s2Path = path.join(DATA_DIR, 'api_start2.json');
  const wctfShipsPath = path.join(DATA_DIR, 'wctf', 'ships.nedb');
  const s2ById = new Map();
  const wById = new Map();
  const idByNormName = new Map();
  // name key -> ALL master IDs registered under that key (same-name different-form ships, e.g. 宗谷 645/650/699,
  // Glorious改 740 戦艦 / 741 正規空母, Glorious 1022/1027) so loadPort() can disambiguate instead of first-wins.
  const idsByNormName = new Map();
  const addNameId = (key, id) => {
    if (!key) return;
    if (!idsByNormName.has(key)) idsByNormName.set(key, []);
    const arr = idsByNormName.get(key);
    if (!arr.includes(id)) arr.push(id);
  };
  const stypeNameById = new Map();
  const stypeEquipMap = new Map(); // api_stype -> api_equip_type map
  let shipEquipOverride = {};      // api_mst_equip_ship (object keyed by ship masterId)
  let exslotAllowedTypes = new Set(); // api_mst_equip_exslot (array of type2)
  let exslotShipRules = {};           // api_mst_equip_exslot_ship (object keyed by equipId)
  let exslotLimitByShip = {};         // api_mst_equip_limit_exslot (object keyed by ship masterId -> forbidden type2[])
  const stripWs = (s) => String(s || '').replace(/\s+/g, '');

  if (fs.existsSync(s2Path)) {
    const s2 = JSON.parse(fs.readFileSync(s2Path, 'utf8'));
    for (const sh of (s2.api_mst_ship || [])) {
      if (sh.api_id < 1500) {
        s2ById.set(sh.api_id, sh);
        idByNormName.set(stripWs(sh.api_name), sh.api_id);
        addNameId(stripWs(sh.api_name), sh.api_id);
        const nk = normName(sh.api_name);
        if (nk && !idByNormName.has(nk)) idByNormName.set(nk, sh.api_id);
        addNameId(nk, sh.api_id);
      }
    }
    for (const st of (s2.api_mst_stype || [])) {
      stypeEquipMap.set(st.api_id, st.api_equip_type || {});
      if (st.api_name) stypeNameById.set(st.api_id, st.api_name);
    }
    shipEquipOverride = s2.api_mst_equip_ship || {};
    exslotAllowedTypes = new Set(s2.api_mst_equip_exslot || []);
    exslotShipRules = s2.api_mst_equip_exslot_ship || {};
    exslotLimitByShip = s2.api_mst_equip_limit_exslot || {};
  }

  if (fs.existsSync(wctfShipsPath)) {
    const wctfList = fs.readFileSync(wctfShipsPath, 'utf8').trim().split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
    // Build suffix id -> suffix string map from start2 (strictly real playable ships id < 1500 in start2!)
    const sufMap = new Map();
    for (const w of wctfList) {
      if (w.id >= 1500 || !s2ById.has(w.id)) continue;
      wById.set(w.id, w);
      const s = s2ById.get(w.id);
      if (w.name?.suffix && !sufMap.has(w.name.suffix)) {
        sufMap.set(w.name.suffix, s.api_name.slice((w.name.ja_jp || '').length));
      }
    }
    for (const w of wctfList) {
      if (w.id >= 1500 || !s2ById.has(w.id)) continue;
      const suf = w.name?.suffix ? (sufMap.get(w.name.suffix) || '') : '';
      if (w.name?.ja_jp && !idByNormName.has(stripWs(w.name.ja_jp + suf))) {
        idByNormName.set(stripWs(w.name.ja_jp + suf), w.id);
      }
      if (w.name?.ja_jp) addNameId(stripWs(w.name.ja_jp + suf), w.id);
      if (w.name?.zh_cn) {
        const k1 = stripWs(w.name.zh_cn + suf);
        const k2 = stripWs(w.name.zh_cn + suf.replace(/護/g, '护').replace(/戦/g, '战'));
        if (!idByNormName.has(k1)) idByNormName.set(k1, w.id);
        if (!idByNormName.has(k2)) idByNormName.set(k2, w.id);
        addNameId(k1, w.id);
        addNameId(k2, w.id);
      }
    }
  }

  // Wave 62 (audit62 O7): poi's Chinese ship names (the translated master data poi / navy-album hold) that neither start2 nor
  // wctf know: wctf calls まるゆ「丸优」 and has no しまね丸 entry. Unknown names would leave masterId 0 (per-ship rules lost).
  for (const [alias, id] of [['丸输', 163], ['丸输改', 402], ['岛根丸', 1003], ['岛根丸改', 1008]]) {
    if (!s2ById.has(id)) continue;
    for (const k of [stripWs(alias), normName(alias)]) if (k && !idByNormName.has(k)) idByNormName.set(k, id);
  }

  cachedShipMaster = { s2ById, wById, idByNormName, idsByNormName, stypeNameById, stypeEquipMap, shipEquipOverride, exslotAllowedTypes, exslotShipRules, exslotLimitByShip };
  return cachedShipMaster;
}

// Snapshot ship -> master ID.
// 1) Prefer an explicit master id field if the bridge ever exports one (masterId / api_ship_id / shipId / mstId);
// 2) otherwise match by name, and when several start2 forms share the SAME name (宗谷 645/650/699, Glorious改 740/741,
//    Glorious 1022/1027) score each candidate against snapshot evidence: 艦種名 (sh.type), slot count, fuel/ammo max
//    (the "/max" part of sh.fuel / sh.ammo), remodel level (sh.remodelLv vs api_afterlv) and max HP range (api_taik).
//    An unresolved tie keeps the legacy first-match id and records a warning.
const MASTER_ID_FIELDS = ['masterId', 'api_ship_id', 'shipId', 'mstId'];

function stypeNameMatches(master, s2m, typeName) {
  if (!typeName || !s2m) return false;
  const want = normName(typeName);
  const official = master.stypeNameById ? master.stypeNameById.get(s2m.api_stype) : null;
  if (official && normName(official) === want) return true;
  const mapped = STYPE_NAME_TO_ID[typeName];
  if (mapped == null) return false;
  const group = (st) => (st === 8 || st === 9 ? 9 : st); // start2 labels both 8 and 9 as「戦艦」
  return group(mapped) === group(s2m.api_stype);
}

function resolveShipMasterId(sh, master) {
  for (const f of MASTER_ID_FIELDS) {
    const v = sh[f];
    if (v == null || v === '') continue;
    const n = Number(v);
    if (Number.isInteger(n) && master.s2ById.has(n)) return { id: n, via: f, ambiguous: false, candidates: [n] };
  }
  const stripWs = (s) => String(s || '').replace(/\s+/g, '');
  const rawKey = stripWs(sh.name);
  const nKey = normName(sh.name);
  const legacy = master.idByNormName.get(rawKey) || master.idByNormName.get(nKey) || 0;
  const pool = new Set([...(master.idsByNormName.get(rawKey) || []), ...(master.idsByNormName.get(nKey) || [])]);
  // Only same-name start2 forms compete (wctf zh/ja aliases never add foreign candidates)
  const cands = [...pool].filter((id) => {
    const s = master.s2ById.get(id);
    return s && (stripWs(s.api_name) === rawKey || normName(s.api_name) === nKey);
  });
  if (legacy && !cands.includes(legacy)) cands.push(legacy);
  if (cands.length <= 1) return { id: cands[0] || legacy || 0, via: 'name', ambiguous: false, candidates: cands };

  const maxOf = (str) => {
    const parts = String(str || '').split('/');
    const n = parts.length === 2 ? Number(parts[1]) : NaN;
    return Number.isFinite(n) && n > 0 ? n : null;
  };
  const maxHp = maxOf(sh.hp);
  const fuelMax = maxOf(sh.fuel);
  const ammoMax = maxOf(sh.ammo);
  const slotNum = Array.isArray(sh.slots) ? sh.slots.length : null;
  const scored = cands.map((id) => {
    const s = master.s2ById.get(id);
    let score = 0;
    if (sh.type && stypeNameMatches(master, s, sh.type)) score += 8;
    if (slotNum != null && s.api_slot_num === slotNum) score += 2;
    if (fuelMax != null && s.api_fuel_max === fuelMax) score += 2;
    if (ammoMax != null && s.api_bull_max === ammoMax) score += 2;
    if (sh.remodelLv != null && Number(sh.remodelLv) === Number(s.api_afterlv || 0)) score += 1;
    if (maxHp != null && Array.isArray(s.api_taik) && maxHp >= s.api_taik[0] && maxHp <= s.api_taik[1]) score += 1;
    return { id, score };
  });
  scored.sort((a, b) => b.score - a.score);
  if (scored[0].score > scored[1].score) return { id: scored[0].id, via: 'disambiguated', ambiguous: false, candidates: cands };
  const tied = scored.filter((x) => x.score === scored[0].score).map((x) => x.id);
  const pick = tied.includes(legacy) ? legacy : tied[0];
  return { id: pick, via: 'ambiguous', ambiguous: true, candidates: tied };
}

// Wave 62 (audit62 O1): the game client checks equippability with a SPECIAL equip type for a few items instead of api_type[2]
// (main.js SlotitemMstModel.prototype.equipTypeSp; KC3Kai src/library/modules/Meta.js specialEquipTypeMap, used by
// Master.js equip_type_sp / equip_on). api_start2 lists these types only on the hulls that may carry the item:
//   38 大口径主砲(II)  試製51cm連装砲 128 / 51cm連装砲 281 / 試製51cm三連装砲 465 -> 大和型 + 長門型改以上 (api_mst_equip_ship)
//   93 大型電探(II)    15m二重測距儀+21号電探改二 142 / 同改+熟練射撃指揮所 460 -> stype 8 / 9 / 10 (+ BB overrides)
//   94 艦上偵察機(II)  試製景雲(艦偵型) 151 -> stype 18 (大鳳 / 翔鶴改二甲 / 瑞鶴改二甲 / Saratoga Mk.II Mod.2 / Victorious)
//   95 副砲(II)        5inch連装砲(副砲配置) 集中配備 467 -> stype 5 / 8 / 9 / 10 / 11 / 18
//   91 噴式戦闘爆撃機(II) Ho229 561 -> no ship (land-based only)
// (noro6 kc-web shipValidation.ts hard-codes the same five restrictions.) The remapped type is used ONLY for legality
// (canEquipMaster / slotAllows / canEquipExSlotMaster); eq.type2 (the raw api_type[2]) stays what every formula reads.
const SPECIAL_EQUIP_TYPE = Object.freeze({ 128: 38, 142: 93, 151: 94, 281: 38, 460: 93, 465: 38, 467: 95, 561: 91 });
const SPECIAL_TYPE_BY_ID = Uint8Array.from({ length: 1 + Math.max(...Object.keys(SPECIAL_EQUIP_TYPE).map(Number)) }, (_, id) => SPECIAL_EQUIP_TYPE[id] || 0);
const legalEquipType = (eq) => (eq ? SPECIAL_TYPE_BY_ID[eq.id] || eq.type2 : 0);
const hasOwnKey = (o, k) => !!o && Object.prototype.hasOwnProperty.call(o, String(k));
// The ship's equippable type table { type: null | [allowed item ids] }: its api_mst_equip_ship entry when present (it replaces the
// stype table), else the api_mst_stype table (every type with value 1, no item lists). null = unknown stype.
function shipEquipTypeTable(ship, master = loadShipMaster()) {
  const override = ship.masterId ? master.shipEquipOverride[String(ship.masterId)] : null;
  if (override && override.api_equip_type) return override.api_equip_type;
  if (!master.stypeTypeTables) master.stypeTypeTables = new Map(); // (built once per stype: called in the optimizer's inner loops)
  let t = master.stypeTypeTables.get(ship.stype);
  if (t === undefined) {
    const stMap = master.stypeEquipMap.get(ship.stype);
    t = null;
    if (stMap) {
      t = {};
      for (const [k, v] of Object.entries(stMap)) if (v === 1) t[k] = null;
      Object.freeze(t);
    }
    master.stypeTypeTables.set(ship.stype, t);
  }
  return t;
}

// The same table for the optimizer's inner loops (a late-game port asks for ~1,500 items per slot): { kind[type] = 0 not equippable /
// 1 every item of the type / 2 only the items of ids[type] }. Built once per hull with an api_mst_equip_ship entry, else per stype.
function equipTypeLookup(ship) {
  const master = loadShipMaster();
  if (!master.equipLookup) master.equipLookup = { byHull: new Map(), byStype: new Map() };
  const { byHull, byStype } = master.equipLookup;
  let own = byHull.get(ship.masterId); // null = no entry of its own: the stype decides
  if (own) return own;
  if (own === undefined) {
    const entry = ship.masterId ? master.shipEquipOverride[String(ship.masterId)] : null;
    own = entry && entry.api_equip_type ? buildEquipLookup(entry.api_equip_type) : null;
    byHull.set(ship.masterId, own);
    if (own) return own;
  }
  let t = byStype.get(ship.stype);
  if (!t) byStype.set(ship.stype, (t = buildEquipLookup(shipEquipTypeTable(ship, master))));
  return t;
}
function buildEquipLookup(table) {
  const types = Object.keys(table || {}).map(Number);
  const kind = new Uint8Array(1 + Math.max(0, ...types)), ids = [];
  for (const t of types) {
    const list = table[t];
    if (Array.isArray(list)) { kind[t] = 2; ids[t] = new Set(list); } else kind[t] = 1;
  }
  return { kind, ids };
}

// Official KanColle equipment compatibility check directly from api_start2.json
function canEquipMaster(ship, eq) {
  if (!ship || !eq || !eq.type2) return false;
  const { kind, ids } = equipTypeLookup(ship);
  const t = legalEquipType(eq), k = kind[t];
  return k === 1 || (k === 2 && ids[t].has(eq.id));
}

// Wave 51 (audit20 H1): per-slot equipment restrictions. api_start2 has no per-slot data (the client hard-codes it), so the
// table is taken from the wikis' ship pages: en.kancollewiki.net Equipability "R*other" notes ("4th Slot: No ...", "limited
// to ..."), zh.kcwiki ship pages (各格限制 tables / 改造 notes), wikiwiki.jp form pages. Keyed by ship masterId; per 0-based
// main-slot index { deny: [type2...] } (these types are not equippable in that slot) or { only: [type2...] } (nothing else is).
// The ex slot is never restricted here (canEquipExSlotMaster). Types the hull cannot equip at all are listed anyway when a
// wiki names them (harmless). type2 ids: 1 small / 2 medium / 3 large / 38 large(II) main gun, 5 torpedo, 32 sub torpedo,
// 22 midget sub, 10 seaplane recon, 11 seaplane bomber, 45 seaplane fighter, 12 small / 13, 93 large radar, 18 type 3 shell,
// 19 AP shell, 21 AA gun, 24 landing craft, 43 rations, 46 amphibious tank.
const MAIN_GUNS = [1, 2, 3, 38];
const SLOT_RESTRICTIONS = (() => {
  const t = {};
  const add = (ids, slots, rule) => { for (const id of ids) { t[id] = t[id] || {}; for (const k of slots) t[id][k] = rule; } };
  // 夕張改二 / 改二特 / 改二丁 (622/623/624): slot 4 no light / medium gun, torpedo, midget sub; slot 5 only AA gun, small radar,
  // rations (en Yuubari R2other/R2other2, "Same" for Toku / D; zh 夕张「第五个装备格…仅可装备小型雷达、机枪或战斗粮食」;
  // wikiwiki 夕張改二「4番と5番のスロットに主砲と魚雷が装備できない」「5番のスロットには機銃と小型電探、戦闘糧食系のみ」)
  add([622, 623, 624], [3], { deny: [...MAIN_GUNS, 5, 22] });
  add([622, 623, 624], [4], { only: [21, 12, 43] });
  // 伊勢改二 / 日向改二 (553/554): main guns only in slots 1-2 (en Ise / Hyuuga R3other "3rd, 4th, & 5th Slots: No Med Gun,
  // Large Gun"; zh 伊势/日向「主炮系只能装备在前两个格子里」; wikiwiki 伊勢改二「「主砲」系装備は第1、第2スロットにのみ装備可」)
  add([553, 554], [2, 3, 4], { deny: MAIN_GUNS });
  // 時雨改三 (961), 吹雪改三 (1035): slot 4 no main gun / torpedo (en Shigure / Fubuki R3other "4th Slot: No Light Gun, Torpedo
  // Weapon"; zh 时雨/吹雪「追加了第四格装备栏，但该装备栏不能装备主炮和鱼雷」). 吹雪改三護(六式) (1040): restriction lifted
  // (zh 吹雪「在改三的基础上解除了第四格装备栏不能装备主炮和鱼雷的限制」; en R4 has no slot note).
  add([961, 1035], [3], { deny: [...MAIN_GUNS, 5, 32] });
  // 秋月改二 / 初月改二 (963/968): slot 4 no main gun, torpedo, large radar (en Akizuki / Hatsuzuki R3other; zh 秋月「第四格有着和
  // 夕张改二类似的装备限制（不能装主炮、鱼雷、大型电探）」)
  add([963, 968], [3], { deny: [...MAIN_GUNS, 5, 32, 13, 93] });
  // 能代改二 / 矢矧改二 / 矢矧改二乙 (662/663/668): slot 4 no torpedo (en Noshiro / Yahagi R3other, Yahagi R4other "Same";
  // zh 矢矧「第四格不能装备鱼雷」)
  add([662, 663, 668], [3], { deny: [5] });
  // 由良改二偵 (750): slot 4 no main gun, torpedo, midget sub, large radar, landing craft, amphibious tank (en Yura R3other;
  // zh 由良 各格限制 第4格)
  add([750], [3], { deny: [...MAIN_GUNS, 5, 22, 13, 93, 24, 46] });
  // 川内改二偵 (751): slot 4 no main gun, torpedo, midget sub, large radar, landing craft (en Sendai R2other; zh 川内 各格限制)
  add([751], [3], { deny: [...MAIN_GUNS, 5, 22, 13, 93, 24] });
  // 高波改二偵 (752): slot 4 no main gun, torpedo, landing craft (en Takanami R3other; zh 高波 各格限制)
  add([752], [3], { deny: [...MAIN_GUNS, 5, 32, 24] });
  // 青葉改偵 (753): slots 4-5 no main gun, seaplane recon / bomber / fighter, midget sub, large radar, landing craft, amphibious
  // tank (zh 青叶 各格限制 + wikiwiki 青葉改偵「第4・第5スロットは水偵・水爆・水戦・主砲・特殊潜航艇・大型電探・上陸用舟艇・
  // 特型内火艇が装備不可」: all main guns; en R2other names only Med Gun -- zh / ja followed)
  add([753], [3, 4], { deny: [...MAIN_GUNS, 10, 11, 45, 22, 13, 93, 24, 46] });
  // 北上改三 (1071): slots 4-5 no main gun, torpedo, aircraft except autogyro (midget subs allowed) (en Kitakami R3other "No SPR
  // SPB SPF Light Gun Med Gun Torpedo"; zh 北上「第4、5装备栏…无法装备主炮、鱼雷，及旋翼机之外的飞机」; wikiwiki 北上改三
  // 「主砲・魚雷・回転翼機以外の航空機を装備できない…特殊潜航艇は装備可能」)
  add([1071], [3, 4], { deny: [...MAIN_GUNS, 5, 10, 11, 45] });
  // 長波改二補 / 朝霜改二補 / 涼波改二補 (743/744/745): slot 4 only AA gun, rations (en Naganami / Asashimo R3other "4th Slot:
  // limited to AA Gun Rations", Suzunami "4th Slot: Only AA Gun Rations"; wikiwiki 長波「使用可能な装備は限定的(対空機銃と
  // 戦闘糧食)だが、4スロット目が開放」; zh pages have no slot note)
  add([743, 744, 745], [3], { only: [21, 43] });
  // 扶桑改二補 / 山城改二補 (748/749): slots 4-5 only seaplane bomber, type 3 shell, AP shell, AA gun, rations, amphibious tank
  // (en Fusou / Yamashiro R4other; zh 山城「第四、五栏只能装备水爆、三式弹、彻甲弹、对空机枪、战斗粮食和内火艇」; wikiwiki
  // 扶桑改二補「下2つのスロットは水爆・三式弾・徹甲弾・対空機銃・戦闘糧食・特型内火艇のみ」)
  add([748, 749], [3, 4], { only: [11, 18, 19, 21, 43, 46] });
  // Thonburi改 (978): slot 3 no medium gun (en Thonburi R2other "3rd Slot: No 20.3cm Twin Gun Mount (No.2 / No.3)" -- her only
  // medium guns; wikiwiki Thonburi改「増えた3スロット目は装備制限あり。中口径砲が装備不可」)
  add([978], [2], { deny: [2] });
  return t;
})();

function slotRestrictionOf(ship, slotIdx) {
  const r = ship && ship.masterId ? SLOT_RESTRICTIONS[ship.masterId] : null;
  return r ? r[slotIdx] || null : null;
}
function hasSlotRestrictions(ship) {
  return !!(ship && ship.masterId && SLOT_RESTRICTIONS[ship.masterId]);
}
// the per-slot table only (no hull compatibility): may item eq sit in main slot slotIdx (0-based) of ship?
function slotAllows(ship, eq, slotIdx) {
  if (!eq) return true;
  const r = slotRestrictionOf(ship, slotIdx);
  if (!r) return true;
  const t = legalEquipType(eq); // (Wave 62: the client's special equip type, see SPECIAL_EQUIP_TYPE; the tables list 38 / 93 too)
  if (r.only) return r.only.includes(t);
  return !(r.deny || []).includes(t);
}
// Hull compatibility (api_start2) + the per-slot table. slotIdx = 0-based main slot; a missing slotIdx = hull check only.
function canEquipInSlot(ship, eq, slotIdx) {
  if (!canEquipMaster(ship, eq)) return false;
  return typeof slotIdx !== 'number' || slotAllows(ship, eq, slotIdx);
}
// Main slots of a ship that break the per-slot table: [{ slot (0-based), item }]
function slotRestrictionViolations(ship) {
  if (!hasSlotRestrictions(ship)) return [];
  const out = [];
  (ship.equips || []).forEach((e, k) => { if (e && !slotAllows(ship, e, k)) out.push({ slot: k, item: e }); });
  return out;
}
// One warning line per ship with an item the game does not allow in that slot (sim / port fleets: the fleet is simulated as given)
function slotRestrictionWarnings(ships) {
  const out = [];
  for (const s of ships || []) {
    const v = slotRestrictionViolations(s);
    if (!v.length) continue;
    out.push(`${s.name || s.masterId} 的装备栏限制：${v.map((x) => `第${x.slot + 1}格不可装备 ${x.item.name || x.item.id}`).join('、')}（游戏中无法这样配置，仍按所给配置模拟）`);
  }
  return out;
}

// Official KanColle Reinforcement Expansion (补强增设 / exSlot) compatibility from api_start2.json
// Wave 62 (audit62 O2 / O3), the client rule as implemented by noro6 kc-web shipValidation.ts (0 differences over every regular
// ship x every item, both slot kinds) and KC3Kai Master.js equip_on_ship:
//   1) a per-item rule (api_mst_equip_exslot_ship[itemId]) that names the ship (api_ship_ids / api_stypes / api_ctypes, or stype
//      99 = every hull whose type table has the item's type, e.g. turbine 33) decides alone: allowed iff the ship's type table
//      has the item's (special) type -- an ex-slot rule never lends a type the hull cannot carry at all (Norge / Thonburi-class
//      + 九五式爆雷 / 二式爆雷(改二) / 三式爆雷投射機(改) / 迫撃砲改: KC3 "since 2025-10-29 ... not equipped by DE Norge-class
//      in both slot types"; Conte di Cavour (base) + 三式弾; non-K2 夕雲型 + 精鋭水雷戦隊司令部; 神威 / 宗谷 645 / 650 /
//      山汐丸 / 南海 / 第百一号輸送艦 + 12cm単装高角砲+25mm機銃増備 524 -- wikiwiki 524「増設装備可能な艦」lists exactly the
//      hulls whose main slots take type 4, so the old 2024 "524 on AO without regular capability" exception is gone) -- and
//      its ★ requirement api_req_level is met. The item-id lists of the type table are NOT applied here (noro6). "?": 日枝丸 /
//      日枝丸改 (type 4 limited to [11, 524]) + 8cm高角砲 66 / 8cm高角砲改+増設機銃 220 via the AS stype rule are allowed by
//      noro6 (and en.kancollewiki's Hie Maru page lists no such ex-slot exception) but refused by KC3 (stype rules also need
//      the item list); kept allowed, unverified in game.
//   2) it is checked BEFORE api_mst_equip_limit_exslot: that table bans type 27 in the ex slot of exactly the 15 ships the
//      北方迷彩(+北方装備) 268 rule (★7) names, so the rule must win (KC3: "except Arctic Camouflage (>+7 furthur [sic]
//      equippable in exslot)"; en.kancollewiki Reinforcement Expansion: Arctic Camouflage at ★+7).
//   3) otherwise: an api_mst_equip_exslot type not banned by api_mst_equip_limit_exslot, with full main-slot legality.
function canEquipExSlotMaster(ship, eq) {
  if (!ship || !eq || !eq.type2) return false;
  const master = loadShipMaster();
  const t = legalEquipType(eq);
  const rule = master.exslotShipRules[String(eq.id)];
  if (rule) {
    const matchEntry = (obj, val) => {
      if (!obj || val == null) return false;
      return Array.isArray(obj) ? obj.includes(val) : Object.prototype.hasOwnProperty.call(obj, String(val));
    };
    const typeOk = hasOwnKey(shipEquipTypeTable(ship, master), t);
    const named = matchEntry(rule.api_ship_ids, ship.masterId) || matchEntry(rule.api_stypes, ship.stype)
      || matchEntry(rule.api_ctypes, ship.ctype) || (matchEntry(rule.api_stypes, 99) && typeOk); // 99 = every capable stype
    if (named) return typeOk && (eq.lv || 0) >= (rule.api_req_level || 0);
  }
  const limitList = ship.masterId ? master.exslotLimitByShip[String(ship.masterId)] : null;
  if (Array.isArray(limitList) && limitList.includes(t)) return false;
  // Standard exSlot categories (AA gun, Damcon, Bulge, AAFD, Lookout, Ration, etc.) require full main-slot legality
  return master.exslotAllowedTypes.has(t) && canEquipMaster(ship, eq);
}

// Load master equipment table with api_start2.json as PRIMARY source (covers ALL new equipment 527+!),
// overlaid with wctf/items.nedb purely for Chinese display names & lookup aliases (P1-3).
function loadWctfItems() {
  if (cachedWctf) return cachedWctf;
  const s2Path = path.join(DATA_DIR, 'api_start2.json');
  const itemsPath = path.join(DATA_DIR, 'wctf', 'items.nedb');
  const byId = new Map();
  const byNorm = new Map();

  // 1. Primary authoritative stats & types from api_start2.json
  if (fs.existsSync(s2Path)) {
    const s2 = JSON.parse(fs.readFileSync(s2Path, 'utf8'));
    for (const raw of (s2.api_mst_slotitem || [])) {
      const ti = raw.api_type || [];
      const eq = {
        id: raw.api_id,
        name: raw.api_name || `#${raw.api_id}`,
        jaName: raw.api_name || '',
        type2: ti[2] || 0,
        icon: ti[3] || 0,
        fp: raw.api_houg || 0,
        torp: raw.api_raig || 0,
        bomb: raw.api_baku || 0,
        asw: raw.api_tais || 0,
        aa: raw.api_tyku || 0,
        armor: raw.api_souk || 0,
        eva: raw.api_houk || 0,
        acc: raw.api_houm || 0,
        los: raw.api_saku || 0,
        range: raw.api_leng || 0,
      };
      byId.set(eq.id, eq);
      if (raw.api_name) byNorm.set(normName(raw.api_name), eq);
    }
  }

  // 2. Supplementary Chinese names & fallback entries from wctf/items.nedb
  if (fs.existsSync(itemsPath)) {
    const lines = fs.readFileSync(itemsPath, 'utf8').trim().split(/\r?\n/);
    for (const line of lines) {
      if (!line) continue;
      const raw = JSON.parse(line);
      const existing = byId.get(raw.id);
      if (existing) {
        // Keep authoritative api_start2 stats; enrich display name with zh_cn and register both aliases
        if (raw.name?.zh_cn) {
          existing.name = raw.name.zh_cn;
          byNorm.set(normName(raw.name.zh_cn), existing);
        }
        if (raw.name?.ja_jp && !byNorm.has(normName(raw.name.ja_jp))) {
          byNorm.set(normName(raw.name.ja_jp), existing);
        }
      } else {
        const st = raw.stat || {};
        const ti = raw.type_ingame || [];
        const eq = {
          id: raw.id,
          name: raw.name?.zh_cn || raw.name?.ja_jp || `#${raw.id}`,
          jaName: raw.name?.ja_jp || '',
          type2: ti[2] || 0,
          icon: ti[3] || 0,
          fp: st.fire || 0,
          torp: st.torpedo || 0,
          bomb: st.bomb || 0,
          asw: st.asw || 0,
          aa: st.aa || 0,
          armor: st.armor || 0,
          eva: st.evasion || 0,
          acc: st.hit || 0,
          los: st.los || 0,
          range: st.range || 0,
        };
        byId.set(eq.id, eq);
        if (raw.name?.zh_cn) byNorm.set(normName(raw.name.zh_cn), eq);
        if (raw.name?.ja_jp) byNorm.set(normName(raw.name.ja_jp), eq);
      }
    }
  }
  cachedWctf = { byId, byNorm };
  return cachedWctf;
}

// Parse a slot string from snapshot.json like "零式舰战 52 型 ★2 熟练7"
function parseSlotString(slotStr, wctf, snapshotEqByNorm, warnings = null, options = {}) {
  if (!slotStr || slotStr === '空' || slotStr === '已开未装' || slotStr === '未开') return null;
  let s = slotStr.trim();
  let lv = 0;
  let alv = 0;
  const mAlv = s.match(/\s*熟练(\d+)/);
  if (mAlv) { alv = Number(mAlv[1]); s = s.replace(mAlv[0], ''); }
  const mStar = s.match(/\s*★(\d+)/);
  if (mStar) { lv = Number(mStar[1]); s = s.replace(mStar[0], ''); }
  const clean = s.trim();
  const nk = normName(clean);
  let master = snapshotEqByNorm.get(nk);
  if (master && wctf.byId.has(master.id)) {
    master = wctf.byId.get(master.id);
  } else {
    master = wctf.byNorm.get(nk);
  }
  if (!master) {
    const msg = `未知装备 "${clean}"（未在 api_start2/wctf 找到，属性已回退为 0）`;
    const isNew = !(Array.isArray(warnings) && warnings.includes(msg));
    if (Array.isArray(warnings) && isNew) warnings.push(msg);
    if (isNew && !(options && options.quiet)) console.warn(`[portLoader] 警告: ${msg}`);
    return { id: 0, name: clean, type2: 0, icon: 0, fp: 0, torp: 0, bomb: 0, asw: 0, aa: 0, armor: 0, eva: 0, acc: 0, los: 0, range: 0, lv, alv };
  }
  return { ...master, lv, alv };
}

// --- Land-based air squadrons (snap.airbase), Phase L wave L0b, design_lbas.md §1.2 ------------------------------------
// Accepted formats:
//   absent          -> no bases;
//   plugin v0.2.0   -> { area, rid, name, action, distance: <base+bonus number>, planes: ["<label> ★n 熟练n (count/max)" | '空'] }
//                      (labels parsed with parseSlotString after stripping "(count/max)"; state 1, cond 1, no distance split);
//   plugin v0.3.0   -> same keys plus planeInfo[] { squadronId, state, slotId, masterId, name, lv, alv, count, max, cond }
//                      and distanceDetail { base, bonus } (design §1.3); planeInfo wins over the label strings.
// Returns { bases: [{ area, rid, key, name, action, actionName, distance, formatVersion, slots: [slot|null x4] }] } where
// slot = { key, slot (1-based squadron no.), eq: {...master, lv, alv}, lv, alv, count, max, state, cond, slotId }.
const AIRBASE_COUNT_RE = /\s*\((\d+)\/(\d+)\)\s*$/;
function parseAirbaseRaw(raw, wctf, snapshotEqByNorm, warnings, options, warn) {
  const bases = [];
  const num = (v, d = null) => (v == null || v === '' || !Number.isFinite(Number(v)) ? d : Number(v));
  for (const b of (Array.isArray(raw) ? raw : [])) {
    if (!b || typeof b !== 'object') continue;
    const area = num(b.area, 0);
    const rid = num(b.rid, 0);
    const key = `${area}-${rid}`;
    const name = b.name || `第${rid}基地航空隊`;
    const action = num(b.action, null);
    const actionName = b.actionName || (action != null ? LD.ACTION_NAMES[action] : null) || null;
    const v3 = Array.isArray(b.planeInfo);
    let distance;
    const dd = b.distanceDetail;
    if (dd && typeof dd === 'object' && num(dd.base) != null) {
      const base = num(dd.base, 0);
      const bonus = num(dd.bonus, 0);
      distance = { base, bonus, total: base + bonus };
    } else if (b.distance && typeof b.distance === 'object') {
      const base = num(b.distance.api_base != null ? b.distance.api_base : b.distance.base, 0);
      const bonus = num(b.distance.api_bonus != null ? b.distance.api_bonus : b.distance.bonus, 0);
      distance = { base, bonus, total: base + bonus };
    } else {
      distance = { total: num(b.distance, null) };
    }
    if (!LD.SIM_LBAS_AREAS[area]) {
      warn(`基地航空队 ${key}（${name}）所在海域 ${area} 没有可模拟的地图（仅 6 / 7 区可用），已读取但不会使用`);
    }
    const slots = [];
    const pushSlot = (slotNo, s) => {
      const idx = Math.max(0, slotNo - 1);
      while (slots.length <= idx) slots.push(null);
      slots[idx] = s;
    };
    const unknown = (slotNo, label) => warn(`基地航空队 ${key} 第${slotNo}中队：未知机体 "${label}"（未在 api_start2/wctf 找到），该中队按空处理`);
    if (v3) {
      b.planeInfo.forEach((p, i) => {
        const pi = p && typeof p === 'object' ? p : {};
        const slotNo = num(pi.squadronId, 0) > 0 ? num(pi.squadronId) : i + 1;
        const state = num(pi.state, 0);
        const slotId = num(pi.slotId, 0);
        const mid = num(pi.masterId, 0);
        if (state === 0 || (slotId <= 0 && mid <= 0)) { pushSlot(slotNo, null); return; }
        const master = mid > 0 ? wctf.byId.get(mid) : null;
        if (!master) { unknown(slotNo, pi.name || `#${mid}`); pushSlot(slotNo, null); return; }
        const lv = num(pi.lv, 0);
        const alv = num(pi.alv, 0);
        pushSlot(slotNo, {
          key, slot: slotNo, eq: { ...master, lv, alv }, lv, alv,
          count: num(pi.count, null), max: num(pi.max, null), state, cond: num(pi.cond, 1) || 1, slotId,
        });
      });
    } else {
      (Array.isArray(b.planes) ? b.planes : []).forEach((lbl, i) => {
        const slotNo = i + 1;
        let s = String(lbl == null ? '' : lbl).trim();
        if (!s || s === '空') { pushSlot(slotNo, null); return; }
        let count = null;
        let max = null;
        const mc = s.match(AIRBASE_COUNT_RE);
        if (mc) { count = Number(mc[1]); max = Number(mc[2]); s = s.replace(AIRBASE_COUNT_RE, '').trim(); }
        const mh = s.match(/^#(\d+)/); // plugin label fallback for an untranslated master: "#<id> ★n 熟练n"
        if (mh && wctf.byId.has(Number(mh[1]))) s = wctf.byId.get(Number(mh[1])).name + s.slice(mh[0].length);
        const eq = parseSlotString(s, wctf, snapshotEqByNorm, warnings, options);
        if (!eq || !eq.id) { unknown(slotNo, s); pushSlot(slotNo, null); return; }
        pushSlot(slotNo, { key, slot: slotNo, eq, lv: eq.lv || 0, alv: eq.alv || 0, count, max, state: 1, cond: 1, slotId: 0 });
      });
    }
    while (slots.length < 4) slots.push(null);
    for (const sl of slots) {
      if (sl && sl.state === LD.SLOT_STATE.RELOCATING) {
        warn(`基地航空队 ${key} 第${sl.slot}中队 ${sl.eq.name} 配置转换中：视为空中队（不出击、不计入半径）`);
      }
    }
    bases.push({ area, rid, key, name, action, actionName, distance, formatVersion: v3 ? '0.3' : '0.2', slots });
  }
  bases.sort((a, b) => (a.area - b.area) || (a.rid - b.rid));
  return { bases };
}

function loadPort(snapshotPath = null, options = {}) {
  const resolvedPath = snapshotPath || resolveDefaultSnapshotPath();
  if (!fs.existsSync(resolvedPath)) {
    const err = new Error(`未找到港区快照文件: ${resolvedPath}\n请先启动 poi 并启用「关闭大脑」(poi-plugin-brainoff) 插件导出快照，或通过环境变量 KC_SNAPSHOT_PATH 指定快照路径。`);
    err.code = 'ENOENT_SNAPSHOT';
    err.statusCode = 503;
    throw err;
  }
  let snap;
  try {
    snap = JSON.parse(fs.readFileSync(resolvedPath, 'utf8'));
    if (!snap || typeof snap !== 'object' || !Array.isArray(snap.ships)) {
      throw new Error('缺少有效的 ships 数组');
    }
  } catch (e) {
    const err = new Error(`港区快照文件损坏或格式无效 (${resolvedPath}): ${e.message}\n请在 poi 中重新返回母港刷新快照。`);
    err.code = 'INVALID_SNAPSHOT';
    err.statusCode = 500;
    throw err;
  }

  const warnings = [];
  let snapshotAgeHours = null;
  let snapshotStale = false;
  const exportedRaw = snap.meta?.exportedAt || snap.meta?.updatedAt || null;
  let exportedMs = exportedRaw ? Date.parse(exportedRaw) : NaN;
  if (!Number.isFinite(exportedMs)) {
    try { exportedMs = fs.statSync(resolvedPath).mtimeMs; } catch (_) { exportedMs = NaN; }
  }
  if (Number.isFinite(exportedMs)) {
    snapshotAgeHours = Number(((Date.now() - exportedMs) / 3600000).toFixed(1));
    if (snapshotAgeHours > SNAPSHOT_STALE_HOURS) {
      snapshotStale = true;
      const staleMsg = `港区快照已过期约 ${Math.round(snapshotAgeHours)} 小时（导出时间: ${exportedRaw || new Date(exportedMs).toISOString()}），建议在 poi 刷新母港更新快照。`;
      warnings.push(staleMsg);
      const warnKey = `${resolvedPath}|${exportedMs}`;
      if (!options.quiet && lastStaleWarnKey !== warnKey) {
        lastStaleWarnKey = warnKey;
        console.warn(`[portLoader] 警告: ${staleMsg}`);
      }
    }
  }

  const wctf = loadWctfItems();
  const shipMaster = loadShipMaster();

  // Map snapshot equipment names -> master IDs (snapshot.equipment has exact api_slotitem_id!)
  const snapshotEqByNorm = new Map();
  const allWarehouse = [];
  const eqGroups = [];
  for (const g of (Array.isArray(snap.equipment) ? snap.equipment : [])) {
    if (!g || g.id == null) continue;
    let master = wctf.byId.get(g.id);
    if (!master) {
      const msg = `仓库存在未知装备 ID=${g.id} (${g.name || '未知'})，未在 api_start2/wctf 找到，属性已回退为 0`;
      if (!warnings.includes(msg)) warnings.push(msg);
      if (!options.quiet) console.warn(`[portLoader] 警告: ${msg}`);
      master = {
        id: g.id, name: g.name, type2: 0, icon: 0,
        fp: 0, torp: 0, bomb: 0, asw: 0, aa: g.aa || 0, armor: 0, eva: 0, acc: 0, los: 0, range: 0,
      };
    }
    snapshotEqByNorm.set(normName(g.name), { id: g.id, ...master });
    eqGroups.push({ g, master });
  }

  // Parse every ship's slot strings ONCE (each string carries the exact per-item ★ AND 熟练 pair)
  const parsedSlotsByIdx = (snap.ships || []).map((sh) => ({
    equips: (sh.slots || []).map((sl) => parseSlotString(sl, wctf, snapshotEqByNorm, warnings, options)), // keep null for empty slots to preserve slotPlanes indices
    exEquip: sh.exSlot ? parseSlotString(sh.exSlot, wctf, snapshotEqByNorm, warnings, options) : null,
  }));
  const equippedPairsById = new Map();
  for (const p of parsedSlotsByIdx) {
    for (const e of (p.exEquip ? [...p.equips, p.exEquip] : p.equips)) {
      if (!e || !e.id) continue;
      if (!equippedPairsById.has(e.id)) equippedPairsById.set(e.id, []);
      equippedPairsById.get(e.id).push({ lv: e.lv || 0, alv: e.alv || 0 });
    }
  }

  // Land-based air squadrons (design §1.2): every plane sitting in a base keeps its exact (★, 熟练) pair (v0.2.0 label /
  // v0.3.0 planeInfo). Those pairs are consumed from the histograms AFTER the ship pairs (an LBAS-held item is never on a
  // ship, so the sets are disjoint) and the held items are kept OUT of warehouse / allWarehouse (fixes the old leak where
  // ships could be given planes sitting in a base); they are exposed as port.lbasItems instead. Without snap.airbase
  // nothing below changes any existing array.
  const addAirbaseWarn = (msg) => {
    if (warnings.includes(msg)) return;
    warnings.push(msg);
    if (!options.quiet) consoleWarnOnce(resolvedPath, msg);
  };
  const airbaseParsed = parseAirbaseRaw(snap.airbase, wctf, snapshotEqByNorm, warnings, options, addAirbaseWarn);
  const airbaseExactPairs = new Map(); // masterId -> [slot, ...] in base / slot order
  for (const ab of airbaseParsed.bases) {
    for (const sl of ab.slots) {
      if (!sl || !sl.eq || !sl.eq.id) continue;
      if (!airbaseExactPairs.has(sl.eq.id)) airbaseExactPairs.set(sl.eq.id, []);
      airbaseExactPairs.get(sl.eq.id).push(sl);
    }
  }

  // Expand the individual equipment pool:
  // 1) items currently equipped on ships keep their exact (★, 熟练) pair parsed from the slot string and are
  //    consumed from both histograms first; LBAS-held planes likewise (below);
  // 2) free items: Wave 47 (geminireview §33) -- claude-bridge >= 0.4.0 exports their joint (★, 熟练) counts
  //    (equipment[].freeStarAlv "★,熟练" -> n, meta.equipFreeStarAlv): exact. Older snapshots only carry the SEPARATE ★ / 熟练
  //    histograms, and the old "highest ★ with highest 熟练" zip invented items that do not exist (★3 熟练0 + ★0 熟练7 x2 ->
  //    a phantom ★3 熟练7). When the leftover free values are ambiguous (more than one distinct ★ AND more than one distinct
  //    熟练), they are now paired conservatively -- highest ★ with LOWEST 熟练 -- so no item gets both maxima unless the data
  //    force it, and a warning names the items (update the plugin for exact pairs). Unambiguous groups are unchanged.
  const jointFree = !!(snap.meta && snap.meta.equipFreeStarAlv);
  const ambiguousFree = [];
  const histToList = (hist, total) => {
    const list = [];
    if (hist && typeof hist === 'object') {
      for (const [k, cnt] of Object.entries(hist)) {
        const n = Math.max(0, Math.floor(Number(cnt) || 0));
        for (let i = 0; i < n; i++) list.push(Number(k) || 0);
      }
    }
    while (list.length < total) list.push(0);
    return list.sort((a, b) => b - a);
  };
  const takeValue = (list, v) => {
    const idx = list.indexOf(v);
    if (idx >= 0) list.splice(idx, 1);
    else if (list.length) list.splice(list.length - 1, 1); // histogram disagrees with slot string: drop the lowest
  };
  for (const { g, master } of eqGroups) {
    const total = Math.max(0, Math.floor(Number(g.total) || 0));
    const starList = histToList(g.stars, total);
    const alvList = histToList(g.alvs, total);
    const pairs = [];
    for (const pr of (equippedPairsById.get(g.id) || [])) {
      if (pairs.length >= total) break;
      pairs.push(pr);
      takeValue(starList, pr.lv);
      takeValue(alvList, pr.alv);
    }
    const held = [];
    for (const sl of (airbaseExactPairs.get(g.id) || [])) {
      if (sl.item || pairs.length + held.length >= total) continue;
      held.push(sl);
      takeValue(starList, sl.lv);
      takeValue(alvList, sl.alv);
    }
    const nFree = total - pairs.length - held.length; // = total - pairs.length (old loop) when nothing is held
    if (jointFree) {
      const free = [];
      for (const [k, cnt] of Object.entries(g.freeStarAlv || {})) {
        const [lv, alv] = String(k).split(',').map((x) => Math.max(0, Math.floor(Number(x) || 0)));
        for (let i = 0; i < Math.max(0, Math.floor(Number(cnt) || 0)); i++) free.push({ lv, alv });
      }
      free.sort((a, b) => b.lv - a.lv || b.alv - a.alv);
      // (inconsistent counts: keep the best nFree; pad with ★0 熟练0)
      for (let i = 0; i < nFree; i++) pairs.push(free[i] || { lv: 0, alv: 0 });
    } else {
      const fs = starList.slice(0, nFree), fa = alvList.slice(0, nFree);
      const ambiguous = new Set(fs).size > 1 && new Set(fa).size > 1;
      if (ambiguous) ambiguousFree.push(`${g.name || master.name}×${nFree}`);
      for (let i = 0; i < nFree; i++) {
        pairs.push({ lv: fs[i] || 0, alv: (ambiguous ? fa[nFree - 1 - i] : fa[i]) || 0 });
      }
    }
    for (const pr of pairs) {
      allWarehouse.push({
        ...master,
        name: g.name || master.name,
        lv: pr.lv,
        alv: pr.alv,
      });
    }
    for (const sl of held) {
      sl.item = { ...master, name: g.name || master.name, lv: sl.lv, alv: sl.alv, lbasHeld: { key: sl.key, slot: sl.slot } };
    }
  }

  if (ambiguousFree.length) {
    const msg = `港区快照没有空闲装备的「★ / 熟练」联合数据（旧版插件 < 0.4.0），${ambiguousFree.length} 种装备的空闲件无法确定哪件同时有高★和高熟练，已保守配对（高★配低熟练，不会拼出不存在的高星满熟练）：${ambiguousFree.slice(0, 8).join('、')}${ambiguousFree.length > 8 ? ' 等' : ''}。更新「关闭大脑」插件并刷新母港后可精确还原。`;
    warnings.push(msg);
    if (!options.quiet) consoleWarnOnce(resolvedPath, msg);
  }

  // port.lbasItems (base / slot order) and port.airbase planes (makeLbasPlane objects; plane.uid = index into lbasItems).
  // A held plane that the equipment totals cannot cover (inconsistent snapshot) gets a synthetic item and a warning.
  const lbasItems = [];
  const airbase = airbaseParsed.bases.map((ab) => {
    const planes = ab.slots.map((sl) => {
      if (!sl || !sl.eq || !sl.eq.id) return null;
      if (!sl.item) {
        addAirbaseWarn(`基地航空队 ${ab.key} 第${sl.slot}中队 ${sl.eq.name}：装备列表数量不足以覆盖舰娘装备 + 基地机体（快照不一致），已按基地数据补建该机体`);
        sl.item = { ...sl.eq, lv: sl.lv, alv: sl.alv, lbasHeld: { key: sl.key, slot: sl.slot }, synthetic: true };
      }
      const uid = lbasItems.length;
      lbasItems.push(sl.item);
      const plane = LD.makeLbasPlane(sl.item, { lv: sl.lv, alv: sl.alv, count: sl.count, max: sl.max, cond: sl.cond, state: sl.state, uid });
      if (!plane) addAirbaseWarn(`基地航空队 ${ab.key} 第${sl.slot}中队 ${sl.eq.name}：api_start2 中无该机体主数据，该中队按空处理`);
      return plane;
    });
    return {
      area: ab.area,
      rid: ab.rid,
      key: ab.key,
      name: ab.name,
      action: ab.action,
      actionName: ab.actionName,
      distance: ab.distance,
      planes,
      formatVersion: ab.formatVersion,
    };
  });

  // Track ships currently out on active expeditions (poi snapshot uses `expedition`; fallback `mission`)
  const expeditionRosterIds = new Set();
  for (const f of (Array.isArray(snap.fleets) ? snap.fleets : [])) {
    if (!f) continue;
    const exp = f.expedition || f.mission;
    if (exp && !exp.returned) {
      for (const x of (Array.isArray(f.ships) ? f.ships : [])) if (x) expeditionRosterIds.add(x.rosterId);
    }
  }

  const ships = (snap.ships || []).map((sh, shipIdx) => {
    const [curHp, maxHp] = String(sh.hp || '15/15').split('/').map(Number);
    const { equips, exEquip } = parsedSlotsByIdx[shipIdx];
    const slotCount = (sh.slots || []).length;
    // Wave 79 (geminireview2 §56): "cur/max" -> the slot capacity. Hangar expansion (格納庫増設) raises it above the master
    // api_maxeq the plugin exported as the denominator before Wave 79 (a resupplied 赤城改 slot read "22/20"): the larger of the two
    // (a plugin of Wave 79+ exports the expanded capacity as the denominator, also while the ship is not resupplied)
    const slotPlanes = (sh.slotPlanes || []).map(parseSlotPlanes);
    // Pad slotPlanes to slotCount
    while (slotPlanes.length < slotCount) slotPlanes.push(0);

    // Recover EXACT naked ship stats from master tables (api_start2 + modernizationLeft + wctf Lv-scaling)
    // so active equipment fit bonuses in snapshot.json NEVER leak into base stats!
    const idRes = resolveShipMasterId(sh, shipMaster);
    const masterId = idRes.id || 0;
    if (masterId && idRes.ambiguous) {
      const msg = `同名舰 "${sh.name}"（rosterId=${sh.rosterId}）存在多种形态 [${idRes.candidates.join('/')}]，无法按艦種/格数/油弹上限消歧，暂按 #${masterId} 处理（建议插件导出 api_ship_id）`;
      if (!warnings.includes(msg)) warnings.push(msg);
      if (!options.quiet) consoleWarnOnce(resolvedPath, msg);
    }
    if (!masterId) {
      const msg = `未知舰娘 "${sh.name}"（未在 api_start2 找到，部分主数据将使用快照回退）`;
      if (!warnings.includes(msg)) warnings.push(msg);
      if (!options.quiet) console.warn(`[portLoader] 警告: ${msg}`);
    }
    const rootId = getRemodelRootId(masterId);
    const s2m = masterId ? shipMaster.s2ById.get(masterId) : null;
    const wm = masterId ? shipMaster.wById.get(masterId) : null;
    const ml = sh.modernizationLeft || {};
    const st = sh.stats || {};

    let eqFp = 0, eqTorp = 0, eqAa = 0, eqArmor = 0, eqEva = 0, eqAsw = 0, eqLos = 0;
    const allEquipped = exEquip ? [...equips, exEquip] : equips;
    for (const e of allEquipped) {
      if (!e) continue;
      eqFp += e.fp || 0;
      eqTorp += e.torp || 0;
      eqAa += e.aa || 0;
      eqArmor += e.armor || 0;
      eqEva += e.eva || 0;
      eqAsw += e.asw || 0;
      eqLos += e.los || 0;
    }

    let stype = s2m?.api_stype || STYPE_NAME_TO_ID[sh.type] || 2;
    const baseSpeed = s2m?.api_soku != null ? s2m.api_soku : (SPEED_MAP[sh.speed] != null ? SPEED_MAP[sh.speed] : 10);
    if (stype === 9 && baseSpeed >= 10) stype = 8;

    // Subtract visible equipment bonuses (蓝字加成) when falling back to display - equip (crucial for Lv>99!)
    const vBonusPort = masterId
      ? calcVisibleEquipBonus({ masterId, rootId, ctype: s2m?.api_ctype || 0, stype }, allEquipped)
      : { fp: 0, torp: 0, aa: 0, armor: 0, eva: 0, asw: 0, los: 0 };

    const fallbackFp = Math.max(0, (st.firepower || 0) - eqFp - (vBonusPort.fp || 0));
    const fallbackTorp = Math.max(0, (st.torpedo || 0) - eqTorp - (vBonusPort.torp || 0));
    const fallbackAa = Math.max(0, (st.aa || 0) - eqAa - (vBonusPort.aa || 0));
    const fallbackArmor = Math.max(0, (st.armor || 0) - eqArmor - (vBonusPort.armor || 0));
    const fallbackEva = Math.max(0, (st.evasion || 0) - eqEva - (vBonusPort.eva || 0));
    const fallbackAsw = Math.max(0, (st.asw || 0) - eqAsw - (vBonusPort.asw || 0));
    const fallbackLos = Math.max(0, (st.los || 0) - eqLos - (vBonusPort.los || 0));

    const baseFp = s2m?.api_houg ? Math.max(0, s2m.api_houg[1] - (ml.fp || 0)) : fallbackFp;
    const baseTorp = s2m?.api_raig ? Math.max(0, s2m.api_raig[1] - (ml.torp || 0)) : fallbackTorp;
    const baseAa = s2m?.api_tyku ? Math.max(0, s2m.api_tyku[1] - (ml.aa || 0)) : fallbackAa;
    const baseArmor = s2m?.api_souk ? Math.max(0, s2m.api_souk[1] - (ml.armor || 0)) : fallbackArmor;

    const lv = sh.lv || 1;
    const scaleStat = (minVal, maxVal, fallback) => {
      if (minVal != null && maxVal != null && minVal >= 0 && maxVal >= 0 && lv <= 99) {
        return Math.floor(minVal + ((maxVal - minVal) * lv) / 99);
      }
      return fallback;
    };
    // Lv<=99: wctf Lv-scaling formula does NOT know about 対潜近代化改修 (ASW modernization) — so whenever the panel
    // value is available and every equipped item is a known master, cross-check against "panel − equipment − 蓝字"
    // and trust the panel-derived value on mismatch (recorded in warnings).
    const allKnownEquips = allEquipped.every((e) => !e || (e.id && e.type2));
    const panelBased = (label, formulaVal, panelRaw, panelVal) => {
      if (lv > 99 || !masterId || !allKnownEquips || panelRaw == null || !Number.isFinite(Number(panelRaw))) return formulaVal;
      if (formulaVal === panelVal) return formulaVal;
      const msg = `${sh.name} Lv${lv} 面板${label}推算值 ${panelVal}（面板−装备−蓝字）与 Lv 公式值 ${formulaVal} 不一致${label === '对潜' && panelVal > formulaVal ? '（可能含对潜近代化改修）' : ''}，已按面板推算值`;
      if (!warnings.includes(msg)) warnings.push(msg);
      return panelVal;
    };
    const baseEva = panelBased('回避', scaleStat(wm?.stat?.evasion, wm?.stat?.evasion_max, fallbackEva), st.evasion, fallbackEva);
    const baseAsw = panelBased('对潜', scaleStat(wm?.stat?.asw, wm?.stat?.asw_max, fallbackAsw), st.asw, fallbackAsw);
    const baseLos = panelBased('索敌', scaleStat(wm?.stat?.los, wm?.stat?.los_max, fallbackLos), st.los, fallbackLos);

    const fuelMax = s2m?.api_fuel_max || 25;
    const ammoMax = s2m?.api_bull_max || 25;
    const parseSupplyPct = (rawStr, fallbackMax) => {
      if (!rawStr) return 100;
      const parts = String(rawStr).split('/').map(Number);
      if (parts.length === 2 && Number.isFinite(parts[0]) && parts[1] > 0) {
        return Math.max(0, Math.min(100, (parts[0] / parts[1]) * 100));
      }
      return fallbackMax > 0 ? 100 : 100;
    };
    const fuelPct = parseSupplyPct(sh.fuel, fuelMax);
    const ammoPct = parseSupplyPct(sh.ammo, ammoMax);
    // Use master api_leng (naked base range) so equipped long-range guns / visible bonuses never bake into base range!
    const baseRange = s2m?.api_leng != null ? s2m.api_leng : (RANGE_MAP[sh.range] != null ? RANGE_MAP[sh.range] : 1);

    return {
      rosterId: sh.rosterId,
      masterId,
      rootId,
      ctype: s2m?.api_ctype || 0,
      nakedStats: true,
      name: sh.name,
      typeName: sh.type,
      stype,
      lv,
      remodelLv: s2m?.api_afterlv || sh.remodelLv || 0,
      modernizationLeft: ml,
      hp: curHp,
      maxHp,
      fuelMax,
      ammoMax,
      fuelPct,
      ammoPct,
      cond: sh.cond,
      baseSpeed,
      speed: SPEED_MAP[sh.speed] != null ? SPEED_MAP[sh.speed] : baseSpeed,
      range: baseRange,
      slotCount,
      slotPlanes,
      baseFp,
      baseTorp,
      baseAa,
      baseArmor,
      baseEva,
      baseAsw,
      baseLos,
      luck: st.luck || 12,
      equips,
      exEquip,
      exSlotOpened: sh.exSlot === '已开未装' || !!exEquip,
      rawSlots: sh.slots || [],
      rawExSlot: sh.exSlot || null,
      repairMinutes: sh.repairMinutes || 0,
      inDock: false,
      inExpedition: expeditionRosterIds.has(sh.rosterId),
    };
  });

  // Match active repair docks without false-positive collisions on duplicate-named ships (e.g. 3x 山城):
  // 1) Prefer exact d.rosterId if snapshot provides it;
  // 2) Otherwise assign at most ONE damaged ship per active dock, breaking ties by repairMinutes closest to d.minutesLeft.
  const dockedRosterIds = new Set();
  for (const d of (Array.isArray(snap.repairDocks) ? snap.repairDocks : [])) {
    if (!d || d.state !== '修理中') continue;
    if (d.rosterId != null) {
      dockedRosterIds.add(Number(d.rosterId));
      continue;
    }
    if (!d.ship) continue;
    const cands = ships.filter((s) => s.name === d.ship && s.hp < s.maxHp && !dockedRosterIds.has(s.rosterId));
    if (!cands.length) continue;
    const dockMin = d.minutesLeft != null ? Number(d.minutesLeft) : null;
    cands.sort((a, b) => {
      if (dockMin != null) {
        const aFeas = (a.repairMinutes || 0) >= dockMin - 2 ? 0 : 1;
        const bFeas = (b.repairMinutes || 0) >= dockMin - 2 ? 0 : 1;
        if (aFeas !== bFeas) return aFeas - bFeas;
        const da = Math.abs((a.repairMinutes || 0) - dockMin);
        const db = Math.abs((b.repairMinutes || 0) - dockMin);
        if (da !== db) return da - db;
      }
      return ((b.maxHp - b.hp) - (a.maxHp - a.hp)) || (b.lv - a.lv);
    });
    dockedRosterIds.add(cands[0].rosterId);
  }
  for (const s of ships) {
    if (dockedRosterIds.has(s.rosterId)) s.inDock = true;
  }

  // Subtract equipment currently locked on ships away on active expeditions from available `warehouse`
  const warehouse = allWarehouse.slice();
  let expeditionLockedCount = 0;
  for (const s of ships) {
    if (!s.inExpedition) continue;
    const locked = s.exEquip ? [...s.equips, s.exEquip] : s.equips;
    for (const eq of locked) {
      if (!eq || !eq.id) continue;
      let idx = warehouse.findIndex((w) => w.id === eq.id && (w.lv || 0) === (eq.lv || 0) && (w.alv || 0) === (eq.alv || 0));
      if (idx < 0) idx = warehouse.findIndex((w) => w.id === eq.id && (w.lv || 0) === (eq.lv || 0));
      if (idx < 0) idx = warehouse.findIndex((w) => w.id === eq.id);
      if (idx >= 0) {
        warehouse.splice(idx, 1);
        expeditionLockedCount++;
      }
    }
  }

  const fleets = (Array.isArray(snap.fleets) ? snap.fleets : []).filter((f) => f && typeof f === 'object').map((f) => ({
    id: f.id,
    name: f.name,
    airPower: f.airPower,
    los33Cn1: f.los33Cn1,
    shipRosterIds: (Array.isArray(f.ships) ? f.ships : []).filter(Boolean).map((x) => x.rosterId),
  }));
  if (!Array.isArray(snap.fleets) || !snap.fleets.length) {
    warnings.push('港区快照缺少 fleets（舰队）信息：无法导入现有舰队，远征状态也无法识别。');
    if (!options.quiet) consoleWarnOnce(resolvedPath, warnings[warnings.length - 1]);
  }
  const admiral = (snap.admiral && typeof snap.admiral === 'object') ? snap.admiral : {};
  if (!(Number(admiral.level) > 0)) {
    warnings.push('港区快照缺少 admiral.level（司令部等级），默认按 Lv65 计算，可用 --hq / hqLevel 覆盖。');
    if (!options.quiet) consoleWarnOnce(resolvedPath, warnings[warnings.length - 1]);
  }

  return {
    meta: snap.meta,
    admiral,
    resources: snap.resources || {},
    maps: snap.maps,
    ships,
    shipByRosterId: new Map(ships.map((x) => [x.rosterId, x])),
    fleets,
    warehouse,
    allWarehouse,
    expeditionLockedCount,
    airbase,
    lbasItems,
    wctf,
    snapshotPath: resolvedPath,
    snapshotAgeHours,
    snapshotStale,
    warnings,
  };
}

// Equipment inventory check (Wave 108: moved from server.js, shared with the CLI): the items the ships carry (main + ex slots) against
// the port pool -- per item id, every request needs its own copy with ★ >= and 熟练 >= (bipartite matching).
// -> { ok: true } | { ok: false, id, error }
function checkEquipInventory(ships, whPool) {
  const ownedById = new Map();
  for (const w of whPool) {
    if (!w || !w.id) continue;
    if (!ownedById.has(w.id)) ownedById.set(w.id, []);
    ownedById.get(w.id).push({ lv: w.lv || 0, alv: w.alv || 0 });
  }
  const requestedById = new Map();
  for (const s of ships) {
    const allEq = s.exEquip ? [...(s.equips || []), s.exEquip] : (s.equips || []);
    for (const e of allEq) {
      if (!e || !e.id) continue;
      if (!requestedById.has(e.id)) requestedById.set(e.id, { name: e.name, reqs: [] });
      requestedById.get(e.id).reqs.push({ lv: e.lv || 0, alv: e.alv || 0 });
    }
  }
  for (const [id, info] of requestedById.entries()) {
    const avail = ownedById.get(id) || [];
    const need = info.reqs;
    if (need.length > avail.length) {
      return { ok: false, id, error: `装备 ${info.name} (id=${id}) 请求数量 (${need.length}) 超过港区持有上限 (${avail.length})` };
    }
    const matchOf = new Array(avail.length).fill(-1);
    const tryAssign = (ri, seen) => {
      for (let ai = 0; ai < avail.length; ai++) {
        if (seen[ai] || avail[ai].lv < need[ri].lv || avail[ai].alv < need[ri].alv) continue;
        seen[ai] = true;
        if (matchOf[ai] < 0 || tryAssign(matchOf[ai], seen)) { matchOf[ai] = ri; return true; }
      }
      return false;
    };
    for (let ri = 0; ri < need.length; ri++) {
      if (!tryAssign(ri, new Array(avail.length).fill(false))) {
        const r = need[ri];
        return { ok: false, id, error: `装备 ${info.name} (id=${id}) 缺少足够的 ★${r.lv}+${r.alv ? ` 熟练${r.alv}+` : ''} 库存` };
      }
    }
  }
  return { ok: true };
}

module.exports = {
  parseSlotPlanes, // Wave 79 (geminireview2 §56)
  DEFAULT_SNAPSHOT,
  resolveDefaultSnapshotPath,
  SNAPSHOT_STALE_HOURS,
  loadWctfItems,
  loadShipMaster,
  canEquipMaster,
  canEquipExSlotMaster,
  SPECIAL_EQUIP_TYPE, // Wave 62
  legalEquipType,
  shipEquipTypeTable,
  SLOT_RESTRICTIONS, // Wave 51
  slotRestrictionOf,
  hasSlotRestrictions,
  slotAllows,
  canEquipInSlot,
  slotRestrictionViolations,
  checkEquipInventory, // Wave 108 (was server.js)
  slotRestrictionWarnings,
  parseSlotString,
  resolveShipMasterId,
  loadPort,
  normName,
  shipIdentityKey,
  matchesShipQuery,
};
