'use strict';

// Land-Based Air Squadron (基地航空隊 / 陆基航空队, LBAS) master-data lookups (Phase L, wave L0b; design_lbas.md §1.1).
//
// Pure lookups and pure helper formulas only: no Math.random, no mutation of portLoader master objects
// (loadWctfItems() items are NOT extended with LBAS fields, so optimizer `_item` hashes stay bit-identical, design §0.4).
// api_start2.json is read lazily (same pattern as routeKit.loadShipMasterForGroups) only when an LBAS function is used.
//
// Sources (saved under %TEMP%\kcw\lbas\wiki\, summarised in lbas_mechanics.md = "M§"):
//   WW-LB  https://wikiwiki.jp/kancolle/基地航空隊        EN-LB https://en.kancollewiki.net/Land-Based_Air_Squadron
//   ZH-LB  https://zh.kcwiki.cn/wiki/基地航空队           WW-PROF / EN-PROF / ZH-PROF (proficiency), EN-IMP (improvement)
// Decisions: %TEMP%\kcw\lbas\decisions.md D1-D36 (binding).

const fs = require('fs');
const path = require('path');
const { PROF_INTERNAL_MID, PROF_FIGHTER_BONUS, PROF_SPB_BONUS, FIGHTER_BOMBER_IDS, FB_NO_STAR_AP_IDS } = require('../engine/constants');

const DATA_DIR = path.join(__dirname, '../../data');

// api_type[2] codes of LBAS-only / LBAS-relevant categories (design §1.1).
const LBAS_T2 = Object.freeze({
  LB_ATTACKER: 47,   // 陸上攻撃機 (incl. 陸上爆戦, 襲撃機, 東海, 誘導弾機, B-25)
  LB_FIGHTER: 48,    // 局地戦闘機 / 陸軍戦闘機 (interceptor: api_houk = 迎撃, api_houm = 対爆)
  LAND_RECON: 49,    // 陸上偵察機
  HEAVY_BOMBER: 53,  // 大型陸上機 (深山系)
  JET_FIGHTER: 56,   // 噴式戦闘機
  JET_BOMBER: 57,    // 噴式戦闘爆撃機
  JET_ATTACKER: 58,  // 噴式攻撃機 (not in the current api_start2; kept for future master data)
  JET_RECON: 59,     // 噴式偵察機 (not in the current api_start2; "?" role)
  FLYING_BOAT: 41,   // 大型飛行艇
  CARRIER_RECON: 9,  // 艦上偵察機
  SEAPLANE_RECON: 10, // 水上偵察機 (incl. 夜偵)
  CARRIER_RECON2: 94, // 艦上偵察機(II) (no api_distance in api_start2 -> not deployable today, design §1.1)
  AUTOGYRO: 25,      // オートジャイロ
  ASW_PATROL: 26,    // 対潜哨戒機 (艦載)
});

// Base modes 札 (api_action_kind), M§1.2 / design §1.2.
const ACTION_NAMES = Object.freeze({ 0: '待機', 1: '出撃', 2: '防空', 3: '退避', 4: '休息' });
// api_cond is a state code, not numeric morale (design §1.3, D32): 1 normal / 2 orange / 3 red.
const COND_NAMES = Object.freeze({ 1: '正常', 2: '橙脸', 3: '红脸' });
// api_state of a squadron slot: 0 unassigned / 1 assigned / 2 配置転換中 (relocating; counts as empty, M§1.1 WW-LB).
const SLOT_STATE = Object.freeze({ EMPTY: 0, ACTIVE: 1, RELOCATING: 2 });
// LBAS groups exist per operational area; normal maps with LBAS: World 6 (中部海域) and World 7 (南西海域) (M§1.1 EN-LB / WW-LB).
// Bases in any other area (event areas, the unopened 南方海域) are parsed but no simulated map uses them.
const SIM_LBAS_AREAS = Object.freeze({ 6: '中部海域', 7: '南西海域' });

// Recon types: 4-plane slots and range extenders (M§1.1 slot sizes EN-LB Assignment / WW-LB 配置方法 / ZH-LB 编成注意事项;
// M§2 range extension: "Only recon types extend": 9, 94, 10 incl. night recon, 41, 49).
const RECON_TYPES = new Set([9, 10, 41, 49, 94]);
// Attackers that join Stage 2/3 (M§4.2): 艦攻 8, 艦爆 incl. 爆戦 7, 水爆 11, 陸攻 47, 大型陸上機 53, jets 57/58,
// plus the ASW Hayabusa 20th (type 26, special).
const ATTACKER_TYPES = new Set([7, 8, 11, 47, 53, 57, 58]);
const FIGHTER_TYPES = new Set([6, 45, 56]); // 艦戦, 水戦, 噴式戦闘機
const JET_TYPES = new Set([56, 57, 58, 59]);
// 一式戦 隼II型改(20戦隊) 489 / 隼III型改(熟練/20戦隊) 491: type 26 but they DO get range extension, attack, and use the
// fighter proficiency table (M§2 EN-LB / WW-LB; M§6 WW-PROF). Ids checked against data/api_start2.json.
const HAYABUSA_20TH_IDS = new Set([489, 491]);

// Range-extension cap and slot sizes (M§1.1, M§2).
const RANGE_EXT_CAP = 3;
const SLOT_SIZE = Object.freeze({ RECON: 4, HEAVY_BOMBER: 9, DEFAULT: 18 });

const CATEGORY_BY_TYPE = {
  6: 'fighter', 45: 'fighter',
  48: 'lbFighter',
  7: 'cbAttacker', 8: 'cbAttacker', 11: 'cbAttacker',
  47: 'lbAttacker',
  53: 'heavyBomber',
  56: 'jet', 57: 'jet', 58: 'jet', 59: 'jet',
  9: 'recon', 10: 'recon', 94: 'recon',
  49: 'landRecon',
  41: 'flyingBoat',
  25: 'rotor',
  26: 'aswPatrol',
};

// Slot size by api_type[2] (M§1.1): 4 for all recon types (carrier recon, seaplane recon incl. night recon, LFB, land recon),
// 9 for 大型陸上機 (53), 18 for everything else. Jet recon (59) is unknown in the current master data -> 18 "?".
function slotSizeOf(type2) {
  const t = Number(type2) || 0;
  if (RECON_TYPES.has(t)) return SLOT_SIZE.RECON;
  if (t === LBAS_T2.HEAVY_BOMBER) return SLOT_SIZE.HEAVY_BOMBER;
  return SLOT_SIZE.DEFAULT;
}

let masterCache = null;
function loadLbasMaster() {
  if (masterCache) return masterCache;
  const byId = new Map();
  const p = path.join(DATA_DIR, 'api_start2.json');
  let zhById = null;
  try {
    // Lazy require: portLoader requires this module at load time, so requiring it at the top here would be circular.
    zhById = require('./portLoader').loadWctfItems().byId;
  } catch (_) { zhById = null; }
  if (fs.existsSync(p)) {
    const s2 = JSON.parse(fs.readFileSync(p, 'utf8'));
    for (const r of s2.api_mst_slotitem || []) {
      if (!(r.api_id < 1500)) continue;
      const type2 = (r.api_type || [])[2] || 0;
      const icon = (r.api_type || [])[3] || 0;
      const radius = r.api_distance != null ? Number(r.api_distance) : null;
      const isLbFighter = type2 === LBAS_T2.LB_FIGHTER;
      const isRotor = type2 === LBAS_T2.AUTOGYRO || type2 === LBAS_T2.ASW_PATROL;
      const hay20 = HAYABUSA_20TH_IDS.has(r.api_id);
      const category = CATEGORY_BY_TYPE[type2] || 'other';
      const zh = zhById ? zhById.get(r.api_id) : null;
      const m = {
        id: r.api_id,
        name: (zh && zh.name) || r.api_name || `#${r.api_id}`,
        jaName: r.api_name || '',
        type2,
        icon,
        fp: r.api_houg || 0,
        aa: r.api_tyku || 0,
        torp: r.api_raig || 0,
        bomb: r.api_baku || 0,
        asw: r.api_tais || 0,
        los: r.api_saku || 0,
        armor: r.api_souk || 0,
        acc: r.api_houm || 0,  // raw api_houm (for type 48 this is 対爆 / anti-bomber)
        eva: r.api_houk || 0,  // raw api_houk (for type 48 this is 迎撃 / interception)
        radius,                                          // api_distance 戦闘行動半径 (M§2)
        deployCost: r.api_cost != null ? Number(r.api_cost) : null, // api_cost 配置コスト per plane (M§1.4)
        slotSize: slotSizeOf(type2),
        // Type 48 only: api_houk = 迎撃 (interception), api_houm = 対爆 (anti-bomber); 0 for every other type
        // (M preamble, checked against 一式戦 隼II型(64戦隊) houm 1 / houk 5; EN-ACC).
        intercept: isLbFighter ? (r.api_houk || 0) : 0,
        antiBomber: isLbFighter ? (r.api_houm || 0) : 0,
        category,
        deployable: radius != null && radius > 0,
        isRecon: RECON_TYPES.has(type2),
        isRangeExtender: RECON_TYPES.has(type2),
        isAttacker: ATTACKER_TYPES.has(type2) || hay20,
        isJet: JET_TYPES.has(type2),
        isFighterType: FIGHTER_TYPES.has(type2) || isLbFighter,
        // ASW-capable vs submarines: base ASW >= 7 (M§4.2: LB ASW patrol 東海, carrier TB/DB/SPB/seaplane recon with
        // ASW >= 7, rotorcraft, liaison). Pure fighter types never attack.
        isAswCapable: (r.api_tais || 0) >= 7 && !(FIGHTER_TYPES.has(type2) || isLbFighter),
        // D18 (WW rule): any type-25/26 plane other than the Hayabusa 20th disables range extension for the whole base
        // (EN: "their range cannot be increased"; same answer whenever the rotorcraft is the minimum).
        isRotorNoExtend: isRotor && !hay20,
        isHayabusa20th: hay20,
      };
      byId.set(m.id, Object.freeze(m));
    }
  }
  masterCache = { byId };
  return masterCache;
}

function getLbasMaster(id) {
  const n = Number(id);
  if (!Number.isInteger(n) || n <= 0) return null;
  return loadLbasMaster().byId.get(n) || null;
}

// Deployable to a base: the master item has an api_distance (263 items of types 6,7,8,9,10,11,25,26,41,45,47,48,49,53,56,57).
function isLbasEligible(id) {
  const m = getLbasMaster(id);
  return !!(m && m.deployable);
}

// Name lookup over ja (api_start2) + wctf zh names via portLoader.normName; '#123' / 123 select by id.
function findLbasMasterByName(name) {
  if (name == null) return null;
  const raw = String(name).trim();
  const mId = raw.match(/^#?(\d+)$/);
  if (mId) return getLbasMaster(Number(mId[1]));
  const PL = require('./portLoader');
  const w = PL.loadWctfItems().byNorm.get(PL.normName(raw));
  return w ? getLbasMaster(w.id) : null;
}

// Plain-JSON plane object (structured-clone safe; passes through mcPool unchanged). `masterOrId` is a master id or any
// object carrying `id` (a warehouse item keeps its display name). Returns null for an unknown master.
// count defaults to max, max defaults to the slot size. cond: 1/2/3 state code (D32); state: 1 active / 2 relocating.
function makeLbasPlane(masterOrId, opts = {}) {
  const src = masterOrId && typeof masterOrId === 'object' ? masterOrId : null;
  const m = getLbasMaster(src ? src.id : masterOrId);
  if (!m) return null;
  const toInt = (v, d) => (v == null || v === '' || !Number.isFinite(Number(v)) ? d : Math.floor(Number(v)));
  const lv = toInt(opts.lv != null ? opts.lv : (src ? src.lv : 0), 0);
  const alv = Math.max(0, Math.min(7, toInt(opts.alv != null ? opts.alv : (src ? src.alv : 0), 0)));
  const max = toInt(opts.max, m.slotSize);
  const count = toInt(opts.count, max);
  return {
    ...m,
    name: (src && src.name) || m.name,
    lv,
    alv,
    count,
    max,
    cond: toInt(opts.cond, 1) || 1,
    state: toInt(opts.state, SLOT_STATE.ACTIVE),
    uid: opts.uid == null ? null : opts.uid,
    virtual: !!opts.virtual,
  };
}

// --- Range (戦闘行動半径), M§2 + D18 ---------------------------------------------------------------------------------
// R_min   = min(api_distance) over slots with planes > 0 that are not relocating (state 2) (EN-LB; slots shot to 0 ignored)
// R_recon = max(api_distance) over recon slots (9, 94, 10, 41, 49) with planes > 0, not relocating; R_min if none
// bonus   = min(3, round_half_up(sqrt(R_recon - R_min)))    (WW-LB 四捨五入, EN-LB, ZH-LB agree)
// D18: any type 25/26 plane except the Hayabusa 20th in the base -> bonus 0 (WW; EN "cannot be extended" = losing value,
//      identical whenever the rotorcraft is the minimum; current rotorcraft radii are 1-3, so the two rules differ only in
//      edge cases, e.g. WW's 秋水 r1 + S-51J r2 + recon -> 1).
// `counts` (optional) overrides plane.count per slot (e.g. after Stage-1 losses). Empty base -> rMin null, radius 0.
// Not handled here: map specials such as 6-4's jet boss distance 5 -> 2 (mapDef.lbas.distanceOverrides, design §2.1).
function roundHalfUp(x) { return Math.floor(x + 0.5); }

function calcLbasRadius(planes, counts = null) {
  let rMin = null;
  let rRecon = null;
  let rotorBlocked = false;
  const list = Array.isArray(planes) ? planes : [];
  for (let i = 0; i < list.length; i++) {
    const p = list[i];
    if (!p) continue;
    const n = counts && counts[i] != null ? Number(counts[i]) : (p.count != null ? Number(p.count) : 1);
    if (!(n > 0)) continue;
    if (Number(p.state) === SLOT_STATE.RELOCATING) continue;
    const m = p.radius != null ? p : getLbasMaster(p.id);
    if (!m || m.radius == null) continue;
    const r = Number(m.radius);
    if (rMin == null || r < rMin) rMin = r;
    const t2 = m.type2 != null ? m.type2 : p.type2;
    if (RECON_TYPES.has(t2) && (rRecon == null || r > rRecon)) rRecon = r;
    const rotor = m.isRotorNoExtend != null ? m.isRotorNoExtend
      : ((t2 === 25 || t2 === 26) && !HAYABUSA_20TH_IDS.has(Number(p.id)));
    if (rotor) rotorBlocked = true;
  }
  if (rMin == null) return { rMin: null, rRecon: null, bonus: 0, radius: 0, rotorBlocked };
  if (rRecon == null) rRecon = rMin;
  let bonus = rRecon > rMin ? Math.min(RANGE_EXT_CAP, roundHalfUp(Math.sqrt(rRecon - rMin))) : 0;
  if (rotorBlocked) bonus = 0;
  return { rMin, rRecon, bonus, radius: rMin + bonus, rotorBlocked };
}

// --- Fighter-power inputs (M§4.1 sortie, M§5.2 defense, M§6 proficiency) ----------------------------------------------
// AA★ (improvement) term in LBAS fighter power (WW-LB 制空値計算, EN-IMP):
//   0.2·★ for 艦戦 6, 水戦 45, 陸戦/局戦 48; 0.25·★ for 爆戦 (FIGHTER_BOMBER_IDS); 0.5·√★ for 陸攻 47 and 大型陸上機 53;
//   0 for carrier attackers, other dive bombers, recon.
//   Jets follow the fleet convention of combat.js calcSlotAirPower "?": 噴式戦闘機 56 0.2·★, 噴式戦闘爆撃機 57 with AA > 0 0.25·★.
function lbasAaStarBonus(plane) {
  if (!plane) return 0;
  const lv = Math.max(0, Number(plane.lv) || 0);
  if (!lv) return 0;
  const t = plane.type2;
  // 零式艦戦64型 486 (fighter) / 487 (熟練爆戦): 0.3·★ (en Improvement fighter-power table, wikiwiki「改修工廠」; Wave 51)
  if (Number(plane.id) === 486 || Number(plane.id) === 487) return 0.3 * lv;
  if (t === 6 || t === 45 || t === 48 || t === 56) return 0.2 * lv;
  if (FB_NO_STAR_AP_IDS.has(Number(plane.id))) return 0; // (§92 KCNav check: F4U-4 / F4U-7 / night fighter-bombers, as the fleet rule)
  if (FIGHTER_BOMBER_IDS.has(plane.id) || (t === 57 && (plane.aa || 0) > 0)) return 0.25 * lv;
  if (t === 47 || t === 53) return 0.5 * Math.sqrt(lv);
  return 0;
}

// Proficiency FP bonus ProfFP = sqrt(exp/10) + TypeBonus[rank] (M§6, WW-PROF / EN-PROF / ZH-PROF), exp = PROF_INTERNAL_MID[alv]
// (D31, the project convention; losing value exp 120 at max -> 25.464 vs 25.317 here, the M§9 check values hold either way).
//   fighters (6, 45, 48, 56, Hayabusa 20th): PROF_FIGHTER_BONUS; 水爆 11: PROF_SPB_BONUS;
//   rotorcraft / liaison (25/26 other than Hayabusa 20th): 0; everything else (attackers, jets, recon, LFB, land recon,
//   陸攻, 大型陸上機 in LBAS): sqrt(exp/10) only.
function lbasProfFpBonus(plane) {
  if (!plane) return 0;
  const alv = Math.max(0, Math.min(7, Number(plane.alv) || 0));
  const t = plane.type2;
  const hay20 = HAYABUSA_20TH_IDS.has(Number(plane.id));
  if ((t === 25 || t === 26) && !hay20) return 0;
  const base = Math.sqrt(PROF_INTERNAL_MID[alv] / 10);
  if (t === 6 || t === 45 || t === 48 || t === 56 || hay20) return base + PROF_FIGHTER_BONUS[alv];
  if (t === 11) return base + PROF_SPB_BONUS[alv];
  return base;
}

// Per-slot fighter-power inputs for the engine (L1 lbas.js); intercept / antiBomber are 0 except for type 48.
function lbasFpInputs(plane) {
  if (!plane) return null;
  const m = plane.intercept != null ? plane : (getLbasMaster(plane.id) || plane);
  return {
    aa: plane.aa || 0,
    aaStar: lbasAaStarBonus(plane),
    intercept: m.intercept || 0,
    antiBomber: m.antiBomber || 0,
    profFp: lbasProfFpBonus(plane),
  };
}

// Sortie slot FP (M§4.1, WW floor per slot; EN shows no inner floor): floor((AA + AA★ + 1.5·迎撃)·√n + ProfFP).
// Every slot with n > 0 counts, recon included. Base FP = floor(Σ slotFP × Mod_LBR_FP) is applied by the engine.
function lbasSortieSlotFP(plane, n) {
  const c = Number(n);
  if (!plane || !(c > 0)) return 0;
  const f = lbasFpInputs(plane);
  return Math.floor((f.aa + f.aaStar + 1.5 * f.intercept) * Math.sqrt(c) + f.profFp);
}

// Defense slot FP (M§5.2, EN-LB / WW-LB / ZH-LB): floor((AA + AA★ + 迎撃 + 2·対爆)·√n + ProfFP). Recon multipliers by the engine.
function lbasDefenseSlotFP(plane, n) {
  const c = Number(n);
  if (!plane || !(c > 0)) return 0;
  const f = lbasFpInputs(plane);
  return Math.floor((f.aa + f.aaStar + f.intercept + 2 * f.antiBomber) * Math.sqrt(c) + f.profFp);
}

// --- Cost inputs (M§1.4) ------------------------------------------------------------------------------------------------
// Deployment (one-time) bauxite = api_cost × slot size (EN-LB Assignment, WW-LB 配置コスト).
function deployBauxiteOf(idOrPlane) {
  const m = idOrPlane && typeof idOrPlane === 'object' ? getLbasMaster(idOrPlane.id) : getLbasMaster(idOrPlane);
  if (!m || m.deployCost == null) return 0;
  return m.deployCost * m.slotSize;
}

// Per-slot sortie cost from the CURRENT plane count n (EN-LB / WW-LB / ZH-LB 出撃コスト):
//   陸攻 47: fuel ⌈1.5n⌉, ammo ⌊0.7n⌋; 大型陸上機 53: fuel 2.0n, ammo 2.0n (D4, WW/ZH; EN lumps it with LB bombers 1.5/0.7);
//   all others: fuel ⌈1.0n⌉, ammo ⌈0.6n⌉. Integer arithmetic avoids 0.6·5 = 3.0000000000000004 style ceil errors.
// Jet steel and resupply are engine-side (design §2.5 / §2.6, L1).
function lbasSortieCostOfSlot(type2, n) {
  const c = Math.max(0, Math.floor(Number(n) || 0));
  if (!c) return { fuel: 0, ammo: 0 };
  if (type2 === LBAS_T2.LB_ATTACKER) return { fuel: Math.ceil((3 * c) / 2), ammo: Math.floor((7 * c) / 10) };
  if (type2 === LBAS_T2.HEAVY_BOMBER) return { fuel: 2 * c, ammo: 2 * c };
  return { fuel: c, ammo: Math.ceil((6 * c) / 10) };
}

module.exports = {
  LBAS_T2,
  ACTION_NAMES,
  COND_NAMES,
  SLOT_STATE,
  SIM_LBAS_AREAS,
  RECON_TYPES,
  HAYABUSA_20TH_IDS,
  RANGE_EXT_CAP,
  SLOT_SIZE,
  slotSizeOf,
  getLbasMaster,
  isLbasEligible,
  findLbasMasterByName,
  makeLbasPlane,
  calcLbasRadius,
  roundHalfUp,
  lbasAaStarBonus,
  lbasProfFpBonus,
  lbasFpInputs,
  lbasSortieSlotFP,
  lbasDefenseSlotFP,
  deployBauxiteOf,
  lbasSortieCostOfSlot,
};
