'use strict';

const fs = require('fs');
const path = require('path');

const {
  CAPS, STYPE, ETYPE, PURE_DC_IDS, ASW_SYNERGY_DC_IDS, ASW_SYNERGY_DCP_IDS, NO_SHELL_ASW_IMPROV_DC_IDS, LATE_SUB_TORP_IDS,
  ANTI_INSTALL_DB_IDS, FIGHTER_BOMBER_IDS, FB_NO_STAR_AP_IDS, AIR_IMPROV_FB_IDS, SEC_GUN_LINEAR_03_IDS, SEC_GUN_LINEAR_02_IDS, SEC_GUN_SQRT_EXEMPT_IDS, NORTHERN_CAMO_ID,
  WG42_ID, TYPE4_ROCKET_ID, TYPE4_ROCKET_CONC_ID,
  MORTAR_ID, MORTAR_CONC_ID, TOKU_DAIHATSU_IDS, DAIHATSU_TANK_IDS,
  DAIHATSU_C1_EXTRA_IDS, DAIHATSU_C2_IDS, DAIHATSU_C3_IDS, DAIHATSU_D_IDS,
  DAIHATSU_11TH_REG_ID, DAIHATSU_M4A1_ID, DAIHATSU_AB_BOAT_ID, DAIHATSU_ARMED_ID,
  DAIHATSU_PANZER2_ID, DAIHATSU_TYPE1_ID, DAIHATSU_PANZER3_ID, DAIHATSU_CHIHA_ID,
  DAIHATSU_CHIHA_KAI_ID, DAIHATSU_PANZER3J_ID, DAIHATSU_R35_ID,
  KAMI_TANK_ID, KATSU_TANK_ID, KATSU_TANK_KAI_ID, AMP_TANK_IDS,
  AB_SYNERGY_G1_IDS, AB_SYNERGY_G2_IDS,
  FORMATIONS, VANGUARD_DEF_HIT_MULT, ENGAGEMENTS, ENEMY_CF_FORMATIONS, CF_BATTLE, DEPOT_POSTCAP, ARMY_UNIT_PRECAP,
  PROF_INTERNAL_MID, PROF_FIGHTER_BONUS, PROF_SPB_BONUS,
  PROF_CRIT_BONUS_OTHER, PROF_CRIT_BONUS_SLOT1,
  PROF_AIRSTRIKE_ACC, PROF_AIRSTRIKE_CRIT_RATE, PROF_CRIT_RANK_CONST, PROF_ACC_MOD,
  DAMCON_IDS, TORP_SQD_LOOKOUT_ID, GUN_D2_ID, GUN_D3_ID, TURBINE_ID, ENH_BOILER_ID, NEW_BOILER_ID, GUN_46CM_IDS,
  AIR_STATES, LOS_WEIGHT, UNCONDITIONAL_OASW_IDS, UNCONDITIONAL_OASW_NAME_RE, getPlaneAAR, ECHELON_SHELL_EVA_VS_DOUBLE_LINE,
} = require('./constants');
const { getShipMasterMeta, calcVisibleEquipBonus, calcFitGunBonus, getRemodelRootId } = require('../data/equipBonuses');
const { getShipAACIs, rollAACI } = require('./aaci');
const SA = require('./specialAttacks');

// Load optional local empirical calibration overrides (data/empirical_calibration.json — NOT wiki; disabled via options.useEmpirical=false)
const EMPIRICAL_PATH = path.join(__dirname, '../../data/empirical_calibration.json');
let EMPIRICAL_CALIBRATION = null;
try {
  if (fs.existsSync(EMPIRICAL_PATH)) {
    EMPIRICAL_CALIBRATION = JSON.parse(fs.readFileSync(EMPIRICAL_PATH, 'utf8'));
  }
} catch (err) {
  console.warn(`[combat] Failed to parse empirical calibration (${EMPIRICAL_PATH}), falling back to pure wiki values: ${err.message}`);
  EMPIRICAL_CALIBRATION = null;
}
// Abyssal per-ship behaviour flags exported from KC3 SHIPDATA by scripts/build_enemy_flags.js (data/enemy_flags.json):
// canASW / alwaysOASW / canOpTorp / installtype / nightattack (raw numeric value) etc. Missing file -> class-based defaults.
const ENEMY_FLAGS_PATH = path.join(__dirname, '../../data/enemy_flags.json');
let ENEMY_FLAGS = {};
try {
  if (fs.existsSync(ENEMY_FLAGS_PATH)) ENEMY_FLAGS = JSON.parse(fs.readFileSync(ENEMY_FLAGS_PATH, 'utf8')) || {};
} catch (err) {
  console.warn(`[combat] Failed to parse enemy flags (${ENEMY_FLAGS_PATH}), using class-based defaults: ${err.message}`);
  ENEMY_FLAGS = {};
}
function getEnemyFlags(masterId) {
  return (masterId && ENEMY_FLAGS[masterId]) || null;
}
// KC3 installtype -> engine installation subtype (en.kancollewiki「Combat/Anti-Installation」Table A1 columns)
const KC3_INSTALL_TYPE = { 1: 'soft', 2: 'pillbox', 3: 'depot', 4: 'island', 5: 'northern', 6: 'harbourSummer' };
function getEmpiricalEnemyEchelonTorpAcc() {
  const v = EMPIRICAL_CALIBRATION && EMPIRICAL_CALIBRATION.enemyEchelonTorpAcc && EMPIRICAL_CALIBRATION.enemyEchelonTorpAcc.value;
  return Number.isFinite(v) ? v : null;
}

// Abyssal innate torpedo accuracy bonus (Mod_ship)
// Primary source: zh.kcwiki「命中与回避」雷击命中补正表 + wikiwiki「命中と回避について」実測推定表
// Note: 雷巡チ級 (+20) and チ級elite (+30) corroborated across 4 independent sources (wikiwiki, Xe_UCH, fourinone, kancolle-replay).
// 軽巡ヘ級flagship uses the wikiwiki value (+25) in pure-wiki mode; the non-wiki +35 (fourinone / kancolle-replay / local MLE)
// lives in data/empirical_calibration.json「enemyInnateTorpAccOverrides」and only applies when useEmpirical is on.
// Ordered from most-specific to base name for clean prefix/exact lookup.
const ABYSSAL_TORP_ACC_ENTRIES = [
  ['駆逐イ級後期型elite', 50], ['駆逐イ級後期型', 45],
  ['駆逐ロ級後期型elite', 60], ['駆逐ロ級後期型', 55],
  ['駆逐ハ級後期型elite', 70], ['駆逐ハ級後期型', 65],
  ['駆逐ニ級後期型elite', 80], ['駆逐ニ級後期型', 75],
  ['軽巡ホ級flagship', 25], ['軽巡ヘ級flagship', 25],
  ['軽巡ツ級elite', 60], ['軽巡ツ級', 50],
  ['雷巡チ級flagship', 60], ['雷巡チ級elite', 30], ['雷巡チ級', 20],
  ['重巡リ級改flagship', 65],
  ['重巡ネ級elite', 70], ['重巡ネ級', 60],
  ['潜水カ級flagship', 35], ['潜水カ級elite', 30], ['潜水カ級', 20],
  ['潜水ヨ級flagship', 40], ['潜水ヨ級elite', 30], ['潜水ヨ級', 25],
  ['潜水ソ級flagship', 70], ['潜水ソ級elite', 60], ['潜水ソ級', 50],
  ['戦艦レ級elite', 65], ['戦艦レ級', 50],
  ['護衛要塞', 50],
  ['PT小鬼群', 80],
  ['駆逐棲姫', 55], ['軽巡棲鬼', 65], ['水母棲姫', 60],
  ['防空棲姫', 70], ['軽巡棲姫', 45], ['潜水棲姫', 75],
];

// Wave 28 (Phase C, C5a): `isEnemy` = enemy SIDE (faction: targeting, sinking protection, MVP, air-state side, touch only for
// the player's flagship). `isAbyssal` = abyssal SHIP (abyssal formulas / calibrations / KC3 flags vs player-ship mechanics).
// Only a practice-battle opponent (pvp.js) sets isPlayerShip, so in sorties isAbyssal(s) === !!s.isEnemy (bit-identical).
const isAbyssal = (s) => !!s.isEnemy && !s.isPlayerShip;

function getAbyssalTorpAccBonus(ship, useEmpirical = false) {
  if (!ship || !isAbyssal(ship) || !ship.name) return 0;
  const clean = String(ship.name).replace(/\s+/g, '');
  if (useEmpirical) {
    const ov = EMPIRICAL_CALIBRATION && EMPIRICAL_CALIBRATION.enemyInnateTorpAccOverrides && EMPIRICAL_CALIBRATION.enemyInnateTorpAccOverrides.values;
    if (ov) {
      for (const [k, v] of Object.entries(ov)) {
        if (clean.includes(k) && Number.isFinite(v)) return v;
      }
    }
  }
  for (let i = 0; i < ABYSSAL_TORP_ACC_ENTRIES.length; i++) {
    if (clean.includes(ABYSSAL_TORP_ACC_ENTRIES[i][0])) return ABYSSAL_TORP_ACC_ENTRIES[i][1];
  }
  return 0;
}

// Flagship protection trigger rate by defender formation (zh.kcwiki「战斗」/ en.kcwiki Single Fleet FP)
function getFlagshipProtectionRate(formDef) {
  if (!formDef) return 0.45;
  if (formDef.flagProtect != null) return formDef.flagProtect;
  if (formDef.id === 1) return 0.45;
  if (formDef.id === 3) return 0.75;
  return 0.60;
}

// Fast Math helpers
const randInt = (min, max) => (max <= min ? min : min + Math.floor(Math.random() * (max - min + 1)));
const randFloat = (min, max) => min + Math.random() * (max - min);
// Wave 84: keyed combat streams (rng.createKeyedCombatRng; runMonteCarlo options.nodeStreams 'keyed'). useStream names the unit
// about to draw -- a phase, a ship (ours by roster id, the enemy's by position), a plane slot. Without a keyed stream
// (Math.random.use undefined: every default run) it does nothing and the draw sequence is untouched.
const SK = { BATTLE: 0, AIR_S1: 1, AIR_AACI: 2, AIR_S2: 3, AIR_CONTACT: 4, AIR_TARGET: 5, AIR_STRIKE: 6, AIR_AARB: 7, AIR_WAVE2: 8,
  OASW: 16, TORP_TARGET: 17, TORP: 18, TORP_CLOSING: 2, SHELL: 24, NIGHT: 40, NIGHT_STAR: 41, NIGHT_RECON: 42, NIGHT_SPECIAL: 43, NIGHT_ATK: 44, JET: 48 };
const streamShip = (s) => (s.isEnemy ? 0x800000 + (s.slotPos | 0) : (s.rosterId ? s.rosterId % 0x700000 : 0x700000 + (s.slotPos | 0)));
let shellRoundNo = 0; // (shelling rounds of the running battle: 2 vs a single fleet, up to 3 vs a combined one)
function useStream(phase, ship = null, slot = 0) {
  const u = Math.random.use;
  if (u !== undefined) u(phase, ship === null ? 0 : streamShip(ship), slot);
}
// A uniform pick among the ships of `list`. With a keyed stream the pick stays put when another ship leaves the list: one draw
// gives every ship a priority (a hash of the draw and the ship's key) and the listed ship with the highest one is taken, so a
// ship sunk in one plan and afloat in the other changes the pick only when it was the one picked (an index into the list moves
// for most draws). Always one draw there, a single candidate included. Without a keyed stream: the index pick, as before.
function pickShip(list) {
  if (Math.random.use === undefined) return list[randInt(0, list.length - 1)];
  const u = (Math.random() * 4294967296) >>> 0;
  let best = list[0], bp = -1;
  for (let i = 0; i < list.length; i++) {
    let h = (u ^ Math.imul(streamShip(list[i]) + 1, 0x9e3779b1)) >>> 0;
    h ^= h >>> 16; h = Math.imul(h, 0x85ebca6b); h ^= h >>> 13; h = Math.imul(h, 0xc2b2ae35); h ^= h >>> 16; h >>>= 0;
    if (h > bp) { bp = h; best = list[i]; }
  }
  return best;
}
const applyCap = (power, cap) => (power > cap ? cap + Math.sqrt(power - cap) : power);

const isSub = (s) => s.stype === STYPE.SS || s.stype === STYPE.SSV;
const isCarrier = (s) => s.stype === STYPE.CV || s.stype === STYPE.CVL || s.stype === STYPE.CVB;
// en Damage Calculation: Abyssal installations equipped with any plane that has a torpedo or dive bombing stat
// (slot capacity > 0; includes DB/TB/SPB/Jet and LBAS bombers like type2=47 on 2077 超重爆飛行場姫;
// excludes midget subs type2=22 and gun-only installations like 3003 運河棲姫) use the carrier daytime shelling
// formula and stop shelling during the day if chuuha or deplaned.
const PLANE_TYPE2_SET = new Set([
  ETYPE.FIGHTER, ETYPE.DIVE_BOMBER, ETYPE.TORP_BOMBER, ETYPE.CARRIER_RECON, ETYPE.CARRIER_RECON_2,
  ETYPE.SEAPLANE_RECON, ETYPE.SEAPLANE_BOMBER, ETYPE.SEAPLANE_FIGHTER, ETYPE.FLYING_BOAT,
  ETYPE.AUTOGYRO, ETYPE.ASW_PATROL, 47, 48, 49, 53,
  ETYPE.JET_FIGHTER, ETYPE.JET_FIGHTER_BOMBER, 58, 59,
]);
const isAnyPlane = (e) => !!e && PLANE_TYPE2_SET.has(e.type2);
// ASW Hayabusa (一式戦 隼II型改(20戦隊) 489 / 隼III型改(熟練/20戦隊) 491, type 26, carried by CVLs): en Aerial_Combat lists them in
// Stage 1 (as fighters, fighter proficiency 25.464 at >>, no shoot-down resistance), Stage 2 and Stage 3; en Damage Calculations
// Airstrike: type modifier 1.0 with their dive-bomb stat counted as 0 (power 25 before contact).
const ASW_HAYABUSA_IDS = new Set([489, 491]);
const isAswHayabusa = (e) => !!e && ASW_HAYABUSA_IDS.has(e.id);
// Planes that launch in the aerial combat phase (rotorcraft / ASW patrol do not take part: wikiwiki「航空戦」対潜哨戒機と回転翼機は航空戦に参加しない;
// the ASW Hayabusa above are the exception)
const isAirBattleLaunchPlane = (e) => isAnyPlane(e) && ((e.type2 !== ETYPE.AUTOGYRO && e.type2 !== ETYPE.ASW_PATROL) || isAswHayabusa(e));
const isInstallAttackEquip = (e) => isAnyPlane(e) && ((e.torp || 0) > 0 || (e.bomb || 0) > 0);
const hasInstallationAttackPlane = (s) => {
  const mp = s.maxPlanes || s.planes || [];
  return (s.equips || []).some((e, i) => (mp[i] || 0) > 0 && isInstallAttackEquip(e));
};
// Wave 62 (audit62 D1): 速吸改 (352) carrying a torpedo bomber (type 8) and 山汐丸改 (717) / しまね丸改 (1008) carrying a dive bomber
// (type 7) shell like carriers (ww「速吸改」「艦攻を1つでも搭載すると計算式が空母の計算式」「中破したり艦攻が全滅すると空母同様に攻撃が不可」;
// ww「山汐丸改」「昼砲撃戦における艦爆装備・非装備時の挙動は、速吸改が艦攻を搭載した際と同じ」; ww「戦闘について」): carrier formula
// (incl. the seaplanes' bombing), no shelling at 中破+ or with no bomber plane left (no fallback to surface shelling), carrier
// installation-targeting rules, no artillery spotting; CVCI stays carrier-only. Without the item they are plain surface ships.
const AO_CARRIER_SHELL_TYPE = { 352: ETYPE.TORP_BOMBER, 717: ETYPE.DIVE_BOMBER, 1008: ETYPE.DIVE_BOMBER };
const isAoCarrierStyle = (s) => {
  const t = AO_CARRIER_SHELL_TYPE[s.masterId || 0];
  return t != null && !isAbyssal(s) && (s.equips || []).some((e) => e && e.type2 === t);
};
const isCarrierStyleShelling = (s) => isCarrier(s) || isAoCarrierStyle(s) || (isAbyssal(s) && !!s.isInstallation && hasInstallationAttackPlane(s));
const isBB = (s) => s.stype === STYPE.BB || s.stype === STYPE.FBB || s.stype === STYPE.BBV || s.stype === STYPE.XBB;
const isCVB = (s) => s.stype === STYPE.CVB;

// Damage state: 0=Normal, 1=Shouha (<=75%), 2=Chuuha (<=50%), 3=Taiha (<=25%), 4=Sunk (0)
function dmgState(ship) {
  if (ship.hp <= 0) return 4;
  const r = ship.hp / ship.maxHp;
  if (r <= 0.25) return 3;
  if (r <= 0.50) return 2;
  if (r <= 0.75) return 1;
  return 0;
}

const isAlive = (s) => s.hp > 0;
const isTaiha = (s) => s.hp > 0 && s.hp / s.maxHp <= 0.25;
const isChuuhaOrWorse = (s) => s.hp > 0 && s.hp / s.maxHp <= 0.50;

// --- Equip helpers ---
const isFighter = (e) => e.type2 === ETYPE.FIGHTER || e.type2 === ETYPE.SEAPLANE_FIGHTER || e.type2 === ETYPE.JET_FIGHTER;
const isDiveBomber = (e) => e.type2 === ETYPE.DIVE_BOMBER || e.type2 === ETYPE.JET_FIGHTER_BOMBER;
const isRegularDiveBomber = (e) => e.type2 === ETYPE.DIVE_BOMBER;
const isJetFighter = (e) => e.type2 === ETYPE.JET_FIGHTER;
const isJetBomber = (e) => e.type2 === ETYPE.JET_FIGHTER_BOMBER;
const isTorpBomber = (e) => e.type2 === ETYPE.TORP_BOMBER;
const isSeaplaneBomber = (e) => e.type2 === ETYPE.SEAPLANE_BOMBER;
const isAirCombatPlane = (e) => isFighter(e) || isDiveBomber(e) || isTorpBomber(e) || isSeaplaneBomber(e) || isAswHayabusa(e);
const isAttackPlane = (e) => isDiveBomber(e) || isTorpBomber(e) || isSeaplaneBomber(e) || isAswHayabusa(e);
const isCarrierAttackPlane = (e) => isDiveBomber(e) || isTorpBomber(e);
const isMainGun = (e) => e.type2 === ETYPE.SMALL_GUN || e.type2 === ETYPE.MEDIUM_GUN || e.type2 === ETYPE.LARGE_GUN;
const isSonar = (e) => e.type2 === ETYPE.SONAR || e.type2 === ETYPE.LARGE_SONAR;
// High-angle gun = HA icon (api_type[3] 16) only (en/jp/zh). The old "small gun aa>=6 / secondary aa>=4" fallback wrongly
// classified 15.5cm三連装副砲改/改二 (234/463, icon 4) as HA mounts. AACI predicates live in ./aaci.js.
const isHighAngle = (e) => e.icon === 16;
const isAirRadar = (e) => (e.type2 === ETYPE.SMALL_RADAR || e.type2 === ETYPE.LARGE_RADAR || e.type2 === ETYPE.LARGE_RADAR_2) && (e.aa >= 2);
const isRadar = (e) => e.type2 === ETYPE.SMALL_RADAR || e.type2 === ETYPE.LARGE_RADAR || e.type2 === ETYPE.LARGE_RADAR_2;
const isAafd = (e) => e.type2 === ETYPE.AAFD;
// Night recon = api_type[3] icon 50 (7 items: 102 九八式夜偵, 469 零式水偵11型乙改(夜偵), 471 Loire 130M, 510 Walrus, 515 Sea Otter,
// 538 Loire 130M改(熟練), 540 零式水偵11型甲改二). Contact bonus by item accuracy is identical on all three wikis:
// acc<=1 -> +5 power / x1.10 hit / crit const +0.07; acc 2 -> +7 / x1.15 / +0.14; acc>=3 -> +9 / x1.20 / +0.21 (see runNightBattle).
const isNightRecon = (e) => !!e && (e.icon === 50 || e.id === 102 || e.id === 469 || /夜侦|夜偵/.test(e.name || ''));
const isDamcon = (e) => !e._consumed && (e.type2 === ETYPE.DAMCON || e.id === DAMCON_IDS.TEAM || e.id === DAMCON_IDS.GODDESS);
const isSearchlight = (e) => e.type2 === ETYPE.SEARCHLIGHT || e.type2 === ETYPE.LARGE_SEARCHLIGHT;

// Secondary gun improvement firepower scaling (wikiwiki「改修工廠」, en Improvement):
// 0.3*★ (15.5cm triple, 15.2cm triple, 5inch concentrated, 15cm twin 77, 10.2cm triple 566), 0.2*★ (HA secondary guns),
// sqrt(★) (OTO 152mm, 15.2cm single, 90mm single HA)
function calcSecondaryImprovFp(e) {
  const lv = e.lv || 0;
  if (lv <= 0) return 0;
  if (SEC_GUN_LINEAR_03_IDS.has(e.id)) return 0.3 * lv;
  if (SEC_GUN_SQRT_EXEMPT_IDS.has(e.id)) return Math.sqrt(lv);
  if (SEC_GUN_LINEAR_02_IDS.has(e.id) || e.icon === 16) return 0.2 * lv;
  return Math.sqrt(lv);
}

function hasDamcon(ship) {
  return ship.equips.some(isDamcon);
}

// Vanguard formation helper: 4-5 ship fleets have only 2 main ships (0..1); 6-ship has 3 (0..2)
function isVanguardMain(slotPos, fleetLen) {
  const mainCount = fleetLen <= 5 ? Math.min(2, Math.floor(fleetLen / 2)) : 3;
  return slotPos < mainCount;
}

// Official KanColle Speed Group classification & lookup table
// Primary reference: zh.kcwiki「航速」(verified against data/api_start2.json); wikiwiki.jp extensions explicitly noted inline.
const FAST_A_CTYPES = new Set([22, 33, 43, 9, 31, 81]); // 岛风型,翔鹤型,大凤型,最上型,利根型,塔什干型 (Lexington/Saratoga 属 FAST_B2)
// Wave 51 (ja「速力」/ en Improving_Ship_Speed; zh「航速」predates these ships): 飛龍改三 1031, 吹雪改三護(六式) 1040, Visby 1062 /
// Visby改 1067 (ja / en name the class "?" for 改), Vautour 1053 / Vautour改 1058 (ja), 三隈改二特 507 (en Fast A; AV, so it is
// checked before the AV -> FAST_C rule in getSpeedGroup).
const FAST_A_IDS = new Set([951, 1031, 1040, 1062, 1067, 1053, 1058, 507]); // 天津风改二(951) + Wave 51
const FAST_B1_CTYPES = new Set([6, 17, 25, 41, 65]); // 金刚型,苍龙型,飞龙型,阿贺野型,Iowa型 (zh.kcwiki 口径)
const FAST_B1_IDS = new Set([404, 406, 331, 429, 181, 316, 911, // 云龙/改, 天城/改(不含葛城), 天津风/改, 大和改二(911)
  // Wave 51 (ja「速力」高速B1群 / en Fast B1): 青葉改偵 753, 北上改三 1071, 由良改二偵 750, 川内改二偵 751, 高波改二偵 752, 吹雪改三 1035,
  // Algérie 1051 / 改 1056 (ja)
  753, 1071, 750, 751, 752, 1035, 1051, 1056]);
// 飛龍改三 is 高速A (above), not B1 via the 飛龍型 ctype (FAST_A is checked first)
const FAST_C_CTYPES = new Set([3]); // 加贺型
// 夕張/夕張改 only (ja「速力」高速C群「夕張/夕張改」; 夕張改二 622 / 改二丁 624 are 高速B2 per ja; 夕张改二特623 baseSpeed=5 -> 低速特殊B) — Wave 51
const FAST_C_YUUBARI_IDS = new Set([115, 293]);
const FAST_C_IDS = new Set([920]); // Samuel B.Roberts Mk.II(920): 依据 wikiwiki.jp「速力」归入高速C (zh.kcwiki 未单列)
const SLOW_A_CTYPES = new Set([37]); // 大和型(大和/改/改二重916, 武藏/改/改二; 大和改二911因baseSpeed=10走FAST_B1)
const SLOW_A_IDS = new Set([541, 573]); // 仅长门改二(541), 陆奥改二(573); 长门/改、陆奥/改属SLOW_B
const SLOW_SPECIAL_B_IDS = new Set([561, 681, 623]); // Samuel B.Roberts/改, 夕张改二特(623)
const SLOW_D_IDS = new Set([719, 881, 882, 887, 979]); // 伊201/改, 伊203/改, 稲木改二 979 (ja「速力」低速D群; Wave 51)
const SLOW_E_IDS = new Set([899, 894]); // 凤翔改二战(899), 鳳翔改二(894) (ja「速力」低速E群「鳳翔改二/鳳翔改二戦」; Wave 51)
const SLOW_C_STYPES = new Set([STYPE.SS, STYPE.SSV]); // 潜水艇、潜水空母 (zh.kcwiki 精准名单)
// あきつ丸/改, 明石/改, 速吸/改 (不误伤神州丸/熊野丸/神威); Béarn 1055 / 改 1060 / amélioration 1061 (ja 低速C群, en Slow C; Wave 51)
const SLOW_C_IDS = new Set([161, 166, 182, 187, 352, 460, 1055, 1060, 1061]);
// DE (stype 1) that CAN equip engine upgrades (ja「速力」): 海防戦艦 Norge / Eidsvold / Thonburi (and 改) -> 低速B (ja 海防戦艦 in 低速B群,
// en Slow B), 稲木改二 -> 低速D (SLOW_D_IDS). Every other DE stays IMMUTABLE_SLOW. Wave 51.
const DE_SLOW_B_IDS = new Set([738, 739, 973, 978, 998, 999]);

// Lookup table: group -> speed tier (20=最速, 15=高速+, 10=高速) -> array of minimum requirement tuples
// Tuple fields: t=涡轮(33), n=新型锅炉(87)总数, n7=★7以上新型锅炉(87), o=强化锅炉(34), b=任意锅炉(87/34)总数
const SPEED_GROUP_RULES = {
  FAST_A: {
    20: [
      { t: 1, n: 1 }, // 涡轮 + 新型1
      { t: 1, o: 2 }, // 涡轮 + 强化2 (ww「速力」1|0|2 → 最速 / en Fast A T + 2×(+10); zh 表未列此行; Wave 62 audit62 S2)
      { n7: 2 },      // ★7新型2 (无需涡轮)
    ],
    15: [
      { t: 1, b: 1 }, // 涡轮 + 任意锅炉1
      { n7: 1 },      // ★7新型1 (无需涡轮)
    ],
    10: [],
  },
  FAST_B1: {
    // zh.kcwiki: 不能只靠强化锅炉达到最速，至少需要 1 个新型锅炉 + 1 个锅炉 + 涡轮；单★7新型+涡轮亦不可达最速
    20: [
      { t: 1, n: 2 },       // 涡轮 + 新型2
      { t: 1, n: 1, o: 1 }, // 涡轮 + 新型1 + 强化1
    ],
    15: [
      { t: 1, b: 1 }, // 涡轮 + 任意锅炉1
    ],
    10: [],
  },
  FAST_B2: {
    20: [
      { t: 1, n: 2 },       // 涡轮 + 新型2
      { t: 1, n: 1, o: 2 }, // 涡轮 + 新型1 + 强化2
      { t: 1, o: 3 },       // 涡轮 + 强化3
    ],
    15: [
      { t: 1, b: 1 }, // 涡轮 + 任意锅炉1
    ],
    10: [],
  },
  FAST_C: {
    20: [], // 高速C无法达到最速
    15: [
      { t: 1, b: 1 }, // 涡轮 + 任意锅炉1
    ],
    10: [],
  },
  SLOW_A: {
    // zh.kcwiki: 低速组中常规唯一可达最速的分组
    20: [
      { t: 1, n: 3 },       // 涡轮 + 新型3
      { t: 1, n: 2, o: 1 }, // 涡轮 + 新型2 + 强化1
      { t: 1, n: 1, o: 2 }, // 涡轮 + 新型1 + 强化2
      { t: 1, n7: 2 },      // 涡轮 + ★7新型2
    ],
    15: [
      { t: 1, n7: 1 },      // 涡轮 + ★7新型1
      { t: 1, n: 2 },       // 涡轮 + 新型2
      { t: 1, n: 1, o: 1 }, // 涡轮 + 新型1 + 强化1
    ],
    10: [
      { t: 1, b: 1 }, // 涡轮 + 任意锅炉1
    ],
  },
  SLOW_SPECIAL_B: {
    20: [], // 与低速B一致，无法达到最速
    15: [
      { t: 1, n: 2 },       // 涡轮 + 新型2
      { t: 1, n: 1, o: 2 }, // 涡轮 + 新型1 + 强化2
      { t: 1, o: 3 },       // 涡轮 + 强化3
    ],
    10: [
      { t: 1 }, // 仅单装涡轮即可高速
    ],
  },
  SLOW_B: {
    20: [], // zh.kcwiki: 无法达到最速
    15: [
      { t: 1, n: 2 },       // 涡轮 + 新型2
      { t: 1, n: 1, o: 2 }, // 涡轮 + 新型1 + 强化2
      { t: 1, o: 3 },       // 涡轮 + 强化3
    ],
    10: [
      { t: 1, b: 1 }, // 涡轮 + 任意锅炉1
    ],
  },
  SLOW_C: {
    20: [],
    15: [], // zh.kcwiki: 最高仅达高速，无法达到高速+或最速
    10: [
      { t: 1, b: 1 }, // 涡轮 + 任意锅炉1
    ],
  },
  SLOW_D: {
    // 伊201 / 伊203 / 稲木改二: 单装新型锅炉即可高速，涡轮+新型 / 涡轮+强化3 可达高速+，无法最速 (ja「速力」低速D群)
    20: [],
    15: [
      { t: 1, n: 1 }, // 涡轮 + 新型1
      { t: 1, o: 3 }, // 涡轮 + 强化3 (ja; Wave 51)
    ],
    10: [
      { n: 1 },       // 单装新型1 (无需涡轮)
      { t: 1, o: 1 }, // 涡轮 + 强化1
    ],
  },
  SLOW_E: {
    // 凤翔改二战: 单装新型锅炉即可高速，涡轮+新型可达高速+ (zh.kcwiki)；20kt 及涡轮+强化1 依据 wikiwiki.jp/常规低速推论
    20: [
      { t: 1, n: 2 },       // 涡轮 + 新型2 (依据 wikiwiki.jp「速力」)
      { t: 1, n: 1, o: 2 }, // 涡轮 + 新型1 + 强化2 (ww「速力」1|1|2 → 最速 / en Houshou K2 T + 2×(+10) + (+13) = fast++; Wave 62 audit62 S3)
    ],
    15: [
      { t: 1, n: 1 }, // 涡轮 + 新型1 (含 1|1|1 涡轮+新型1+强化1: ww 高速+; en 表记为 fast++ "?"，未验证，按 ww)
    ],
    10: [
      { n: 1 },       // 单装新型1 (无需涡轮，zh.kcwiki 明示)
      { t: 1, o: 1 }, // 涡轮 + 强化1 (推论/依据 wikiwiki.jp，zh.kcwiki E 组未单列)
    ],
  },
  IMMUTABLE_SLOW: {
    // 海防舰 (DE): 无法装备锅炉/涡轮，不可提速
    20: [],
    15: [],
    10: [],
  },
};

function getSpeedGroup(shipDef) {
  const baseSpeed = shipDef.baseSpeed != null ? shipDef.baseSpeed : (shipDef.speed != null ? shipDef.speed : 10);
  const ct = shipDef.ctype || 0;
  const id = shipDef.masterId || 0;
  if (shipDef.stype === STYPE.DE) {
    if (DE_SLOW_B_IDS.has(id)) return 'SLOW_B';
    if (SLOW_D_IDS.has(id)) return 'SLOW_D';
    return 'IMMUTABLE_SLOW';
  }
  if (baseSpeed >= 10) {
    if (FAST_A_IDS.has(id)) return 'FAST_A'; // explicit ids first (三隈改二特 is an AV)
    if (FAST_C_CTYPES.has(ct) || FAST_C_YUUBARI_IDS.has(id) || FAST_C_IDS.has(id) || shipDef.stype === STYPE.AV) return 'FAST_C';
    if (FAST_A_CTYPES.has(ct) || FAST_A_IDS.has(id)) return 'FAST_A';
    if (FAST_B1_CTYPES.has(ct) || FAST_B1_IDS.has(id)) return 'FAST_B1';
    return 'FAST_B2';
  }
  if (SLOW_E_IDS.has(id)) return 'SLOW_E';
  if (SLOW_D_IDS.has(id)) return 'SLOW_D';
  if (SLOW_SPECIAL_B_IDS.has(id)) return 'SLOW_SPECIAL_B';
  if (SLOW_A_CTYPES.has(ct) || SLOW_A_IDS.has(id)) return 'SLOW_A';
  if (SLOW_C_STYPES.has(shipDef.stype) || SLOW_C_IDS.has(id)) return 'SLOW_C';
  return 'SLOW_B';
}

function matchesSpeedRule(counts, rule) {
  return counts.t >= (rule.t || 0)
    && counts.n >= (rule.n || 0)
    && counts.n7 >= (rule.n7 || 0)
    && counts.o >= (rule.o || 0)
    && counts.b >= (rule.b || 0);
}

// Dynamic ship speed calculation by table lookup over SPEED_GROUP_RULES
function calcEffectiveSpeed(shipDef, allEquips) {
  const baseSpeed = shipDef.baseSpeed != null ? shipDef.baseSpeed : (shipDef.speed != null ? shipDef.speed : 10);
  if (!allEquips || !allEquips.length) return baseSpeed;
  const group = getSpeedGroup(shipDef);
  const rules = SPEED_GROUP_RULES[group];
  if (!rules) return baseSpeed;

  let t = 0, n = 0, n7 = 0, o = 0;
  for (const e of allEquips) {
    if (!e) continue;
    if (e.id === TURBINE_ID) t++;
    else if (e.id === NEW_BOILER_ID) {
      n++;
      if ((e.lv || 0) >= 7) n7++;
    } else if (e.id === ENH_BOILER_ID) {
      o++;
    }
  }
  const counts = { t, n, n7, o, b: n + o };
  for (const tier of [20, 15, 10]) {
    if (tier <= baseSpeed) break;
    const tierRules = rules[tier];
    if (tierRules && tierRules.some((r) => matchesSpeedRule(counts, r))) return tier;
  }
  return baseSpeed;
}

// Find minimum-slot legal equipment selection from `pool` (skipping `used` indices) to reach `targetSpeed` (10 / 15 / 20)
// Shared single source of truth for Stage 1 routing upper-bound checks and Stage 3 Fast+ upgrades!
function planSpeedUpgradeForShip(shipDef, targetSpeed, pool, used, canEquipFn, canEquipExFn, opts = {}) {
  const baseSpeed = shipDef.baseSpeed != null ? shipDef.baseSpeed : (shipDef.speed != null ? shipDef.speed : 10);
  if (baseSpeed >= targetSpeed) return { ok: true, exTurbPid: null, mainPids: [] };
  const group = getSpeedGroup(shipDef);
  const rules = SPEED_GROUP_RULES[group];
  if (!rules) return { ok: false };

  const candidateRules = [];
  for (const tier of [10, 15, 20]) {
    if (tier >= targetSpeed && rules[tier] && rules[tier].length) {
      candidateRules.push(...rules[tier]);
    }
  }
  if (!candidateRules.length) return { ok: false };

  const canUseExTurb = !!opts.allowFreeExSlot && shipDef.rawExSlot === '已开未装' && opts.exEquipPoolId == null;
  const mainSlotCap = shipDef.slotCount || 0;

  // Pre-collect unused legal pool indices by category (save ★7 new boilers and regular new boilers whenever possible)
  const turbs = [];
  const newStar7s = [];
  const newPlain = [];
  const olds = [];
  for (let pid = 0; pid < pool.length; pid++) {
    if (used && used.has(pid)) continue;
    const e = pool[pid];
    if (!e) continue;
    if (e.id === TURBINE_ID) {
      if ((!canEquipFn || canEquipFn(shipDef, e)) || (canUseExTurb && canEquipExFn && canEquipExFn(shipDef, e))) turbs.push(pid);
    } else if (e.id === NEW_BOILER_ID) {
      if (!canEquipFn || canEquipFn(shipDef, e)) {
        if ((e.lv || 0) >= 7) newStar7s.push(pid);
        else newPlain.push(pid);
      }
    } else if (e.id === ENH_BOILER_ID) {
      if (!canEquipFn || canEquipFn(shipDef, e)) olds.push(pid);
    }
  }

  let best = null;
  for (const r of candidateRules) {
    const needT = r.t || 0;
    const needN7 = r.n7 || 0;
    const needNTotal = Math.max(r.n || 0, needN7);
    const needO = r.o || 0;
    const needBTotal = Math.max(r.b || 0, needNTotal + needO);

    if (turbs.length < needT) continue;
    if (newStar7s.length < needN7) continue;
    if (newPlain.length + newStar7s.length < needNTotal) continue;
    if (olds.length < needO) continue;
    if (newPlain.length + newStar7s.length + olds.length < needBTotal) continue;

    let exTurbPid = null;
    const mainPids = [];
    let tIdx = 0;
    if (needT > 0 && canUseExTurb && canEquipExFn && canEquipExFn(shipDef, pool[turbs[0]])) {
      exTurbPid = turbs[0];
      tIdx = 1;
    }
    let legalMainTurb = true;
    for (; tIdx < needT; tIdx++) {
      if (canEquipFn && !canEquipFn(shipDef, pool[turbs[tIdx]])) { legalMainTurb = false; break; }
      mainPids.push(turbs[tIdx]);
    }
    if (!legalMainTurb) continue;

    // Pick boilers: exact required n7 -> remaining n (plain first, then ★7) -> exact required o -> extra b (olds, then plain new, then ★7)
    let usedN7 = 0, usedNPlain = 0, usedO = 0;
    for (let i = 0; i < needN7; i++) mainPids.push(newStar7s[usedN7++]);
    let remN = needNTotal - needN7;
    while (remN > 0 && usedNPlain < newPlain.length) { mainPids.push(newPlain[usedNPlain++]); remN--; }
    while (remN > 0 && usedN7 < newStar7s.length) { mainPids.push(newStar7s[usedN7++]); remN--; }
    for (let i = 0; i < needO; i++) mainPids.push(olds[usedO++]);
    let remB = needBTotal - (usedN7 + usedNPlain + usedO);
    while (remB > 0 && usedO < olds.length) { mainPids.push(olds[usedO++]); remB--; }
    while (remB > 0 && usedNPlain < newPlain.length) { mainPids.push(newPlain[usedNPlain++]); remB--; }
    while (remB > 0 && usedN7 < newStar7s.length) { mainPids.push(newStar7s[usedN7++]); remB--; }

    // Wave 62 (audit62 O4): no turbine went to the opened empty ex slot (the rule needs none, e.g. 高速A ★7 新型缶 x1 / x2) ->
    // a boiler the ex slot accepts takes it and frees a main slot (api_mst_equip_exslot_ship 34 / 87: 島風改, 天津風改 / 改二,
    // 時雨改三, 吹雪改三 / 改三護 -- canEquipExFn decides). Cheapest kind first (強化型缶, then 新型缶, then ★7 新型缶); the main
    // slot count, i.e. the plan's rank, is the same whichever boiler moves.
    let exPid = exTurbPid;
    if (exPid == null && canUseExTurb && canEquipExFn && mainPids.length) {
      const exRank = (pid) => (pool[pid].id === ENH_BOILER_ID ? 0 : (pool[pid].lv || 0) >= 7 ? 2 : 1);
      let k = -1;
      for (let i = 0; i < mainPids.length; i++) {
        const e = pool[mainPids[i]];
        if (e.id === TURBINE_ID || !canEquipExFn(shipDef, e)) continue;
        if (k < 0 || exRank(mainPids[i]) < exRank(mainPids[k])) k = i;
      }
      if (k >= 0) exPid = mainPids.splice(k, 1)[0];
    }

    if (mainPids.length > mainSlotCap) continue;

    // Rank: fewest main slots first, then fewest ★7 new boilers, then fewest total new boilers
    const score = mainPids.length * 100 + usedN7 * 15 + usedNPlain * 5;
    if (!best || score < best.score) {
      // exTurbPid: the item placed in the ex slot (a turbine, or since Wave 62 possibly a boiler; name kept for the callers)
      best = { ok: true, exTurbPid: exPid, mainPids, score };
    }
  }
  return best || { ok: false };
}

// Wave 65: a ship's effective range (engine rule, used by cloneShipForSortie): the larger of the base range (shipDef.range =
// master api_leng; 1 when unknown) and every equipped item's range, plus the visible fit-bonus range (noro6 bonusData).
function rangeWithItems(baseRange, items, bonusRange = 0) {
  let r = baseRange != null ? baseRange : 1;
  for (const e of items) if (e && (e.range || 0) > r) r = e.range;
  return r + (bonusRange || 0);
}
// Effective range of a player ship with its equipment (main slots + ex slot), or with `items` (main + ex items, nulls ignored)
// instead -- the optimizer's range-aware equipment checks (Wave 65) use it; same items -> same value as cloneShipForSortie.
function calcShipRange(shipDef, items = null) {
  const list = (items || [...(shipDef.equips || []), shipDef.exEquip || null]).filter(Boolean);
  const meta = getShipMasterMeta(shipDef.masterId);
  const vb = list.length ? calcVisibleEquipBonus({ ...shipDef, ctype: shipDef.ctype || meta?.ctype || 0, rootId: shipDef.rootId || meta?.rootId || 0 }, list) : null;
  return rangeWithItems(shipDef.range, list, vb ? vb.range : 0);
}

// Create battle-ready mutable clone of a ship for one sortie (preserving exact physical slotPlanes indices even when empty slots are null!)
function cloneShipForSortie(shipDef, isEnemy = false) {
  const rawEquips = shipDef.equips || [];
  const rawSlotPlanes = shipDef.slotPlanes || [];
  const equips = [];
  const maxPlanes = [];
  for (let i = 0; i < rawEquips.length; i++) {
    const eq = rawEquips[i];
    if (!eq) continue; // Null placeholder: skip equip AND its corresponding slotPlanes[i] so later planes never shift!
    equips.push({
      ...eq,
      slotIndex: i,
      isExSlot: false,
      lv: eq.lv || 0,
      alv: eq.alv != null ? eq.alv : (isEnemy ? 0 : 7),
    });
    maxPlanes.push(rawSlotPlanes[i] || 0);
  }
  if (shipDef.exEquip) {
    equips.push({
      ...shipDef.exEquip,
      slotIndex: rawEquips.length,
      isExSlot: true,
      lv: shipDef.exEquip.lv || 0,
      alv: shipDef.exEquip.alv || 0,
    });
    maxPlanes.push(0);
  }
  const planes = maxPlanes.slice();

  let eqFp = 0, eqTorp = 0, eqAa = 0, eqArmor = 0, eqEva = 0, eqAsw = 0, eqLos = 0, eqAcc = 0, eqBomb = 0, improvArmor = 0;
  for (const e of equips) {
    eqFp += e.fp || 0;
    eqTorp += e.torp || 0;
    eqAa += e.aa || 0;
    eqArmor += e.armor || 0;
    eqEva += e.eva || 0;
    eqAsw += e.asw || 0;
    eqLos += e.los || 0;
    eqAcc += e.acc || 0;
    eqBomb += e.bomb || 0;
    if ((e.lv || 0) > 0) {
      if (e.type2 === ETYPE.BULGE_M) improvArmor += 0.2 * e.lv;
      else if (e.type2 === ETYPE.BULGE_L) improvArmor += 0.3 * e.lv;
    }
  }

  // Visible equipment stat bonuses (蓝字加成 from noro6/kc-web bonusData):
  // - Always add `acc` & `range` (neither is baked into api_ship base stats, so safe for both portLoader and battle log replay)
  // - Add fp/torp/aa/armor/eva/asw/bomb/los when shipDef.nakedStats is true (exact naked base stats from portLoader / unit tests)
  const meta = !isEnemy ? getShipMasterMeta(shipDef.masterId) : null;
  const resolvedCtype = shipDef.ctype || meta?.ctype || 0;
  const resolvedRootId = shipDef.rootId || meta?.rootId || 0;
  const vBonus = !isEnemy ? calcVisibleEquipBonus({ ...shipDef, ctype: resolvedCtype, rootId: resolvedRootId }, equips) : null;
  let bonusLos = 0;
  let bonusBomb = 0;
  let bonusTorp = 0;
  let bonusAsw = 0;
  let bonusAa = 0;
  const maxRange = rangeWithItems(shipDef.range, equips, vBonus ? vBonus.range : 0); // (Wave 65: shared with calcShipRange)
  if (vBonus) {
    eqAcc += vBonus.acc || 0;
    if (shipDef.nakedStats) {
      eqFp += vBonus.fp || 0;
      eqTorp += vBonus.torp || 0;
      bonusTorp = vBonus.torp || 0; // carrier night air attack adds TB visible torpedo bonus (wikiwiki「夜戦」艦攻の雷装ボーナス)
      eqAa += vBonus.aa || 0;
      bonusAa = vBonus.aa || 0;
      eqArmor += vBonus.armor || 0;
      eqEva += vBonus.eva || 0;
      eqAsw += vBonus.asw || 0;
      bonusAsw = vBonus.asw || 0;
      eqBomb += vBonus.bomb || 0;
      bonusBomb = vBonus.bomb || 0;
      bonusLos = vBonus.los || 0; // In 33-式 LoS, visible LoS bonus counts inside ship baseLos: sqrt(naked + bonus)
    }
  }
  const nakedBaseLosVal = shipDef.baseLos != null ? shipDef.baseLos : Math.max(0, (shipDef.los || 0) - eqLos);
  const baseLosVal = nakedBaseLosVal + bonusLos;
  const resolvedBaseSpeed = shipDef.baseSpeed != null ? shipDef.baseSpeed : (shipDef.speed != null ? shipDef.speed : 10);
  const resolvedIsInstallation = shipDef.isInstallation != null ? !!shipDef.isInstallation : (resolvedBaseSpeed === 0);
  const hasNorthernCamo = !isEnemy && equips.some((e) => e.id === NORTHERN_CAMO_ID);
  const enemyFlags = isEnemy ? getEnemyFlags(shipDef.masterId) : null;
  const flagInstallType = enemyFlags && enemyFlags.installtype != null ? KC3_INSTALL_TYPE[enemyFlags.installtype] : null;
  // Raw KC3 nightattack value (1/2/3) when available; enemies.json only keeps a boolean.
  const nightattackType = enemyFlags && enemyFlags.nightattack != null ? Number(enemyFlags.nightattack) : (shipDef.nightattack ? 1 : 0);

  return {
    rosterId: shipDef.rosterId || 0,
    masterId: shipDef.masterId || 0,
    ctype: resolvedCtype,
    rootId: resolvedRootId,
    name: shipDef.name || 'Unknown',
    yomi: shipDef.yomi || '',
    stype: shipDef.stype || STYPE.DD,
    lv: shipDef.lv || (isEnemy && (shipDef.stype === STYPE.SS || shipDef.stype === STYPE.SSV) ? 50 : 1),
    maxHp: (Number.isFinite(Number(shipDef.maxHp)) && Number(shipDef.maxHp) > 0) ? Number(shipDef.maxHp) : 15,
    hp: Number.isFinite(Number(shipDef.hp)) ? Math.max(0, Number(shipDef.hp)) : ((Number.isFinite(Number(shipDef.maxHp)) && Number(shipDef.maxHp) > 0) ? Number(shipDef.maxHp) : 15),
    cond: Number.isFinite(Number(shipDef.cond)) ? Number(shipDef.cond) : 49,
    baseSpeed: resolvedBaseSpeed,
    speed: resolvedIsInstallation ? 0 : calcEffectiveSpeed(shipDef, equips),
    isInstallation: resolvedIsInstallation,
    installType: resolvedIsInstallation ? (flagInstallType || shipDef.installType || 'soft') : null,
    enemyFlags,
    hasNorthernCamo,
    fuelMax: shipDef.fuelMax || 25,
    ammoMax: shipDef.ammoMax || 25,
    range: maxRange,
    // Naked stats (baseLos includes visible LoS bonus when nakedStats=true so 33-式 uses sqrt(naked+bonus); nakedBaseLos excludes it for Artillery Spotting!)
    baseFp: shipDef.baseFp != null ? shipDef.baseFp : Math.max(0, (shipDef.fp || 0) - eqFp),
    baseTorp: shipDef.baseTorp != null ? shipDef.baseTorp : Math.max(0, (shipDef.torp || 0) - eqTorp),
    baseAa: shipDef.baseAa != null ? shipDef.baseAa : Math.max(0, (shipDef.aa || 0) - eqAa),
    baseArmor: shipDef.baseArmor != null ? shipDef.baseArmor : Math.max(0, (shipDef.armor || 0) - eqArmor),
    baseEva: shipDef.baseEva != null ? shipDef.baseEva : Math.max(0, (shipDef.eva || 0) - eqEva),
    baseAsw: shipDef.baseAsw != null ? shipDef.baseAsw : Math.max(0, (shipDef.asw || 0) - eqAsw),
    // false when the definition carries no ASW stat at all (neither baseAsw nor asw): naked ASW is then UNKNOWN, not 0
    baseAswKnown: shipDef.baseAsw != null || shipDef.asw != null,
    nakedBaseLos: nakedBaseLosVal,
    baseLos: baseLosVal,
    luck: shipDef.luck || 12,
    // Equip totals
    eqFp, eqTorp, eqAa, eqArmor, eqEva, eqAsw, eqLos, eqAcc, eqBomb, bonusBomb, bonusTorp, bonusAsw, bonusAa, improvArmor,
    armor: (shipDef.baseArmor != null ? shipDef.baseArmor + eqArmor : (shipDef.armor || 10)) + improvArmor,
    equips,
    maxPlanes,
    planes,
    // Sortie fuel/ammo (0..100%)
    fuelPct: 100,
    ammoPct: 100,
    isEnemy,
    nightattack: !!shipDef.nightattack || nightattackType > 0,
    nightattackType,
    visibleBonusApplied: !isEnemy && !!shipDef.nakedStats,
    startedTaiha: false,
    isFlagship: false,
    damconConsumed: 0,
  };
}

// --- Air Power & LoS Calculations ---
const ZERO64_FP_03_IDS = new Set([486, 487]);
function calcSlotAirPower(eq, count, isEnemy = false) {
  if (!eq || count <= 0 || !isAirCombatPlane(eq)) return 0;
  let imp = 0;
  let rankBonus = 0;
  const alv = isEnemy ? 0 : Math.max(0, Math.min(7, eq.alv || 0));
  if (isFighter(eq)) {
    // 零式艦戦64型(制空戦闘機仕様) 486: 0.3·★ (en Improvement fighter-power table, wikiwiki「改修工廠」; Wave 51)
    imp = (ZERO64_FP_03_IDS.has(eq.id) ? 0.3 : 0.2) * (eq.lv || 0);
    rankBonus = PROF_FIGHTER_BONUS[alv];
  } else if (isAswHayabusa(eq)) {
    // ASW Hayabusa: fighter proficiency bonus (en Aerial_Combat Fighter Power); ★ AA term not listed on the wikis -> none "?"
    rankBonus = PROF_FIGHTER_BONUS[alv];
  } else if (isSeaplaneBomber(eq)) {
    rankBonus = PROF_SPB_BONUS[alv];
  } else if (FIGHTER_BOMBER_IDS.has(eq.id) || (isJetBomber(eq) && (eq.aa || 0) > 0)) {
    // Only Fighter-Bombers (爆戦) & Jet Fighter-Bombers gain +0.25*★ AA for Fighter Power (NOT regular DBs with AA>0!);
    // 零式艦戦64型(熟練爆戦) 487: 0.3·★ (en Improvement, wikiwiki「改修工廠」; Wave 51)
    // FB_NO_STAR_AP_IDS (F4U-4 / F4U-7 / night fighter-bombers): no ★ term (§92 KCNav check)
    imp = FB_NO_STAR_AP_IDS.has(eq.id) ? 0 : (ZERO64_FP_03_IDS.has(eq.id) ? 0.3 : 0.25) * (eq.lv || 0);
  }
  const internalExp = isEnemy ? 0 : PROF_INTERNAL_MID[alv];
  return Math.floor(Math.sqrt(count) * ((eq.aa || 0) + imp) + Math.sqrt(internalExp / 10) + rankBonus);
}

function calcFleetAirPower(fleet) {
  let total = 0;
  for (const ship of fleet) {
    if (!isAlive(ship)) continue;
    const planeArr = ship.planes || ship.slotPlanes || [];
    for (let i = 0; i < ship.equips.length; i++) {
      if (!ship.equips[i]) continue;
      total += calcSlotAirPower(ship.equips[i], planeArr[i] || 0, ship.isEnemy);
    }
  }
  return total;
}

function calcFleetLoS33(fleet, hqLevel, cn = 1) {
  let shipTerm = 0;
  let equipTerm = 0;
  for (const ship of fleet) {
    let extraShipLos = 0;
    if (!isAbyssal(ship) && ship.nakedStats && !ship.visibleBonusApplied) {
      const allEq = ship.exEquip ? [...(ship.equips || []), ship.exEquip] : (ship.equips || []);
      extraShipLos = calcVisibleEquipBonus(ship, allEq).los || 0;
    }
    shipTerm += Math.sqrt(Math.max(0, (ship.baseLos || 0) + extraShipLos));
    for (const eq of (ship.equips || [])) {
      if (!eq) continue;
      const los = eq.los || 0;
      if (los <= 0 && !eq.lv) continue;
      const w = LOS_WEIGHT[eq.type2] || { cl: 0.6, cm: 0 };
      equipTerm += w.cl * (los + w.cm * Math.sqrt(eq.lv || 0));
    }
    if (ship.exEquip) {
      const los = ship.exEquip.los || 0;
      if (los > 0 || ship.exEquip.lv) {
        const w = LOS_WEIGHT[ship.exEquip.type2] || { cl: 0.6, cm: 0 };
        equipTerm += w.cl * (los + w.cm * Math.sqrt(ship.exEquip.lv || 0));
      }
    }
  }
  return shipTerm + cn * equipTerm - Math.ceil(0.4 * hqLevel) + 2 * (6 - fleet.length);
}

// --- AA & AACI (Phase 2 verified against zh.kcwiki / wikiwiki.jp) ---
function calcShipAA(ship) {
  let equipAdj = 0;
  let equipFleet = 0;
  for (const e of (ship.equips || [])) {
    if (!e) continue;
    const aa = e.aa || 0;
    const lv = e.lv || 0;
    if (e.type2 === ETYPE.AA_GUN) {
      // Full-scale AA gun improv: 6 (aa>=8) / 4 (aa<8)
      equipAdj += 6 * aa + (aa >= 8 ? 6 : 4) * Math.sqrt(lv);
      equipFleet += 0.2 * aa;
    } else if (isHighAngle(e) || isAafd(e)) {
      equipAdj += 4 * aa + (aa >= 8 ? 3 : 2) * Math.sqrt(lv);
      equipFleet += 0.35 * aa + (aa >= 8 ? 3 : 2) * Math.sqrt(lv);
    } else if (isAirRadar(e)) {
      // Air radar has 0 improv for Adjusted AA, 1.5*sqrt(lv) for Fleet AA
      equipAdj += 3 * aa;
      equipFleet += 0.4 * aa + 1.5 * Math.sqrt(lv);
    } else if (e.type2 === ETYPE.TYPE3_SHELL) {
      equipFleet += 0.6 * aa;
    } else if (GUN_46CM_IDS.has(e.id)) {
      equipFleet += 0.25 * aa;
    } else if (aa > 0) {
      equipFleet += 0.2 * aa;
    }
  }
  let adjustedAA;
  // (practice opponents are player ships: the player formula is assumed — no wiki states which one applies)
  if (isAbyssal(ship)) {
    // en.kancollewiki.net/Aerial_Combat: AdjAA_enemy = 2 * floor((2 * sqrt(AA_ship + sum AA_equip) + equipAdj) / 2)
    // zh.kcwiki (half scale): int[√(裸对空+装备对空) + Σ(装备对空×半倍率)] -> identical to en after ×2.
    // Divergence: wikiwiki「対空砲火」敵側推定式 = 2 × [√(素対空+装備対空)] + Σ(装備倍率×装備対空) (floor on √ only);
    // en + zh agree, so the en/zh form is kept.
    adjustedAA = 2 * Math.floor((2 * Math.sqrt(Math.max(0, ship.baseAa + ship.eqAa)) + equipAdj) / 2);
  } else {
    // Visible blue AA bonus (2022/8/4~): wikiwiki「対空砲火」X = 素対空 + Σ(...) + 0.75 × Σ装備ボーナス(対空);
    // en「Aerial Combat」"estimated about 0.75-0.8". zh.kcwiki writes the half-scale formula with +0.5×蓝字 (= 1.0 full scale)
    // -> divergence; the jp/en value 0.75 is used.
    const A = ship.equips.length > 0 ? 2 : 1;
    adjustedAA = A * Math.floor((ship.baseAa + 0.75 * (ship.bonusAa || 0) + equipAdj) / A);
  }
  // Fleet AA per-ship bonus: [Σ(...) + 0.5 × Σ装備ボーナス(対空)] (wikiwiki「対空砲火」 and zh.kcwiki「单舰防空值」agree; en silent)
  const fleetAAContrib = Math.floor(equipFleet + (isAbyssal(ship) ? 0 : 0.5 * (ship.bonusAa || 0)));
  return { adjustedAA, fleetAAContrib };
}

// AACI (#1-#53) table, per-ship matching and fleet roll: see ./aaci.js (data-driven rewrite, audit18 spec).

// Wave 62 (audit62 A3): 対空噴進弾幕 (Anti-Air Rocket Barrage, AARB) of 274 12cm30連装噴進砲改二 on BBV / CV / CVB / CVL / CAV / AV
// (en Aerial_Combat §Anti-Air Rocket Barrage; ww「12cm30連装噴進砲改二」発動率について; zh 航空战 对空喷进弹幕). Rate —
// Wave 63 (geminireview §41-2, sources re-checked): the additive form of ww + zh (2 of the 3 wikis; noro6 kc-web getHunshinRate too):
//   AARB = (AdjAA_ship + 0.9 × Luck) / 281 + 0.15 × (min(N_274, 3) − 1) + Ise-class bonus,
// AdjAA_ship = the ship's adjusted AA incl. 0.75 × visible bonus, even-rounded (calcShipAA = ww 加重対空 / zh 加权对空). N = 3:
// ww「+30%程度…？」, zh linear「每多1个+15%」, noro6 +0.3 for N >= 3 -> +0.30, N > 3 capped there "?" (zh alone would go on;
// KC3 caps N at 3 too). Ise-class bonus: ww / zh +25 % (ww: verified on 日向改 only) -> kept for 伊勢改 / 日向改 "?"; 伊勢改二 /
// 日向改二 (553 / 554) +30 % from KCNav (data/kcnav/aarb_validation.json: 609 targeted K2 ship-phases on 5-6 / 6-4 / 6-5 / 7-4 /
// 7-5, 7 damaged vs 19.6 expected at +25 % (z −2.9), 10.3 at +30 % (z −1.0); profile maximum +0.33, +0.25 rejected at ΔLL 5.1;
// same-node K2 with / without 274 without the q model: rate 0.966 (0.93–0.99) at mean S 182 -> +0.28~0.34). Luck uncapped
// (ww「運キャップの有無は不明」; noro6 caps at 50; KCNav cannot tell). Divergence: en + KC3Kai use kankenRJ's closed form
// (AdjAA + 0.9 Luck) / (400 − (40 N + 48 + 30 + 70 Ise)) — the same for one item (282 vs 281) but lower for 2 items (−5~9 pp)
// and the Ise class (−5~13 pp); Wave 62 had used it; KCNav rejects it for the Ise class (z +4.0, ΔLL −5.3 vs the additive form)
// and fits non-Ise single-item carriers equally (N >= 2 cannot be tested: 28 rows). Can exceed 100 % (en, ww: no cap stated).
// Our side only (the practice
// opponent's AARB is not modelled). Rolled once per ship per air-attack phase (each opening-airstrike wave incl. air-raid and
// aerial-battle nodes; the enemy jet assault would also count but abyssal jets are not modelled); success = that ship takes no
// airstrike damage in that phase (ww「航空戦の間に限り、航空攻撃のダメージを全て無効化」); shootdowns are unchanged; not in
// shelling (ww: the carrier's shelling attack is not blocked), LBAS or support.
const AARB_ITEM_ID = 274;
const AARB_STYPES = new Set([STYPE.BBV, STYPE.CV, STYPE.CVB, STYPE.CVL, STYPE.CAV, STYPE.AV]);
const ISE_CLASS_CTYPE = 2; // 伊勢型 (api_ctype)
const ISE_K2_IDS = new Set([553, 554]); // 伊勢改二 / 日向改二 (Wave 63: KCNav-fitted +30 %)
function calcAarbRate(ship) {
  if (!ship || ship.isEnemy || !AARB_STYPES.has(ship.stype)) return 0;
  const n = (ship.equips || []).filter((e) => e && e.id === AARB_ITEM_ID).length;
  if (!n) return 0;
  const iseBonus = ship.ctype !== ISE_CLASS_CTYPE ? 0 : (ISE_K2_IDS.has(ship.masterId || 0) ? 0.30 : 0.25);
  return (calcShipAA(ship).adjustedAA + 0.9 * (ship.luck || 0)) / 281 + 0.15 * (Math.min(n, 3) - 1) + iseBonus;
}

// --- Hit, Damage, Overkill Protection & Damcon ---
// Per zh.kcwiki / en.kancollewiki.net: morale is checked AFTER battle-entry -3 deduction -> Sparkled >= 50!
function getMoraleAtkMod(cond, isTorp = false) {
  if (isTorp) {
    if (cond >= 50) return 1.3;
    if (cond >= 30) return 1.0;
    if (cond >= 20) return 0.7;
    return 0.35;
  }
  if (cond >= 50) return 1.2;
  if (cond >= 30) return 1.0;
  if (cond >= 20) return 0.8;
  return 0.5;
}

function getMoraleDefMod(cond) {
  if (cond >= 50) return 0.7;
  if (cond >= 30) return 1.0;
  if (cond >= 20) return 1.2;
  return 1.4;
}

// Per zh.kcwiki / en.kancollewiki.net「飞机熟练度系统」:
// - Acc_prof: average internal exp of active (>0 planes) bombers (DB/TB/SPB/Jet/FB), up to +12 (can push Hit% > 100%!)
// - Crit_prof (non-CVCI shelling & airstrike): sum over active DB/TB/Jet slots of floor((slot0 ? 0.8 : 0.6) * rankConst)
// - Crit_prof (CVCI): (slot0 participating ? floor(0.8 * rankConst0) : 0) + round(13 * avgConst / 10)
function expToProfRank(exp) {
  if (exp >= 100) return 7;
  if (exp >= 85) return 6;
  if (exp >= 70) return 5;
  if (exp >= 55) return 4;
  if (exp >= 40) return 3;
  if (exp >= 25) return 2;
  if (exp >= 10) return 1;
  return 0;
}

function isSlotInCVCI(e, cvciType) {
  if (!e || !cvciType) return false;
  if (cvciType === 'FBA') return e.type2 === ETYPE.FIGHTER || isRegularDiveBomber(e) || isTorpBomber(e);
  if (cvciType === 'BBA' || cvciType === 'BA') return isRegularDiveBomber(e) || isTorpBomber(e);
  if (cvciType === 'J_FBB' || cvciType === 'J_FB') return isJetFighter(e) || isJetBomber(e);
  if (cvciType === 'J_FDBT') return isJetFighter(e) || isRegularDiveBomber(e) || isTorpBomber(e);
  return false;
}

function calcCarrierProfBonuses(ship, cvciType = null) {
  if (!ship || ship.isEnemy) return { profAcc: 0, profCritRate: 0, profCritDmgMult: 1.0 };
  // Backward-compatible: boolean true maps to 'FBA'
  const resolvedCvci = cvciType === true ? 'FBA' : (typeof cvciType === 'string' ? cvciType : null);
  let accExpSum = 0;
  let accCount = 0;
  let critRateSum = 0;
  let critDmgSum = 0;
  let cvciConstSum = 0;
  let cvciCount = 0;
  let slot0CvciRank = -1;

  for (let i = 0; i < ship.equips.length; i++) {
    const e = ship.equips[i];
    const cnt = ship.planes[i] || 0;
    if (!e || cnt <= 0) continue;
    const alv = Math.max(0, Math.min(7, e.alv || 0));
    const isSlot0 = e.slotIndex === 0;
    const isAtkPlane = isDiveBomber(e) || isTorpBomber(e); // includes JET_FIGHTER_BOMBER
    const isSpbOrFb = isSeaplaneBomber(e) || e.type2 === ETYPE.FLYING_BOAT;

    if (isAtkPlane || isSpbOrFb) {
      accExpSum += PROF_INTERNAL_MID[alv];
      accCount++;
      critDmgSum += isSlot0 ? PROF_CRIT_BONUS_SLOT1[alv] : PROF_CRIT_BONUS_OTHER[alv];
    } else if (isAswHayabusa(e)) {
      // Wave 62 (audit62 A4): 一式戦 隼II型改(20戦隊) / 隼III型改(熟練/20戦隊) — ww「艦載機熟練度」: at max proficiency +16 % in
      // slot 1, +8 % per other slot (vs 20 / 10 % for bombers) on the crit damage of the airstrike / carrier shelling / aircraft
      // ASW. Below max: 0.8 × the bomber table "?" (ww gives only the max values). Their effect on crit rate / accuracy (ww *14)
      // has no formula -> not modelled.
      critDmgSum += 0.8 * (isSlot0 ? PROF_CRIT_BONUS_SLOT1[alv] : PROF_CRIT_BONUS_OTHER[alv]);
    }
    if (isAtkPlane) {
      critRateSum += Math.floor((isSlot0 ? 0.8 : 0.6) * PROF_CRIT_RANK_CONST[alv]);
    }
    if (resolvedCvci) {
      // wikiwiki「命中と回避について」空母（戦爆カットイン）の場合 (クリティカル率 section) & en.kancollewiki.net/Combat/Day_Combat:
      // - Captain bonus (+8% crit rate at alv7) applies ONLY when slot 0 participates in the triggered CVCI
      //   (e.g. Fighter participates in FBA, NOT in BA/BBA).
      // - Average proficiency const averages regular DB (excl. Jet Fighter-Bombers: 噴式戦闘爆撃機は除く) and TB only
      //   (excl. Fighters, Recons, and Jets).
      // - EXTRAPOLATION NOTE:
      //   1) wikiwiki marks mixed non-+7 proficiency behavior as unconfirmed (補正は不明); linear scaling for
      //      crit rate (round(13 * avg/10)) is a linear extrapolation.
      //   2) en.kancollewiki.net explicitly notes CVCI critical damage "formula is yet to be understood" and only
      //      documents full-maxed (all alv7) 1.256x; splitting 1.256 into 1 + 0.106*(avg/10) + 0.15*(C0/10) is an
      //      unverified model extrapolation.
      //   3) Consequently, pure-jet CVCI (J_FBB / J_FB, where cvciCount === 0 because Jets are excluded from avgConst)
      //      yielding 1.15x / +8% crit rate is ALSO an unverified extrapolation (note: lower than non-CVCI 3-slot +12%).
      if (isRegularDiveBomber(e) || isTorpBomber(e)) {
        cvciConstSum += PROF_CRIT_RANK_CONST[alv];
        cvciCount++;
      }
      if (isSlot0 && isSlotInCVCI(e, resolvedCvci)) {
        slot0CvciRank = alv;
      }
    }
  }

  let profAcc = 0;
  if (accCount > 0) {
    const avgExp = accExpSum / accCount;
    const r = expToProfRank(avgExp);
    profAcc = r === 0 ? 0 : Math.floor(Math.sqrt(0.1 * avgExp)) + PROF_ACC_MOD[r];
  }

  if (resolvedCvci) {
    const avgConst = cvciCount > 0 ? cvciConstSum / cvciCount : 0;
    const capRate = slot0CvciRank >= 0 ? Math.floor(0.8 * PROF_CRIT_RANK_CONST[slot0CvciRank]) : 0;
    const capDmg = slot0CvciRank >= 0 ? 0.15 * (PROF_CRIT_RANK_CONST[slot0CvciRank] / 10) : 0;
    return {
      profAcc,
      profCritRate: capRate + Math.round(13 * (avgConst / 10)),
      profCritDmgMult: 1.0 + 0.106 * (avgConst / 10) + capDmg,
    };
  }

  return {
    profAcc,
    profCritRate: critRateSum,
    profCritDmgMult: Math.round((1.0 + critDmgSum) * 10000) / 10000,
  };
}

// Day shelling & ASW formation counter-matrix exceptions (zh.kcwiki「命中与回避」):
// DoubleLine(2) vs LineAbreast(5), Echelon(4) vs LineAhead(1), LineAbreast(5) vs Echelon(4) -> 1.0 instead of 1.2
function getEffectiveFormAcc(atkForm, defForm, baseAcc) {
  if (!atkForm || !defForm) return baseAcc;
  if (
    (atkForm.id === 2 && defForm.id === 5) ||
    (atkForm.id === 4 && defForm.id === 1) ||
    (atkForm.id === 5 && defForm.id === 4)
  ) {
    return 1.0;
  }
  return baseAcc;
}

function calcEvasionTerm(defender, formEvaMod, options = {}) {
  const mult = options.ignoreFormEva ? 1.0 : formEvaMod;
  const basicEva = Math.floor(mult * (defender.baseEva + defender.eqEva + Math.sqrt(2 * defender.luck)));
  let evaTerm;
  if (basicEva < 40) evaTerm = basicEva;
  else if (basicEva < 65) evaTerm = Math.floor(40 + 3 * Math.sqrt(basicEva - 40));
  else evaTerm = Math.floor(55 + 2 * Math.sqrt(basicEva - 65));

  // Post-cap equipment improvement evasion (NOT applied during aerial combat!):
  // Turbines (33) & Boilers (34/87): +1.5*sqrt(lv) surface/torp/night; Sonar: +1.5*sqrt(lv) torpedo phase
  if (!options.isAir) {
    let improvEva = 0;
    for (const e of (defender.equips || [])) {
      if (!e || !(e.lv > 0)) continue;
      if (e.id === TURBINE_ID || e.id === ENH_BOILER_ID || e.id === NEW_BOILER_ID) {
        improvEva += 1.5 * Math.sqrt(e.lv);
      } else if (options.isTorp && isSonar(e)) {
        improvEva += 1.5 * Math.sqrt(e.lv);
      } else if (!options.isTorp && e.type2 === ETYPE.SUB_RADAR) {
        // Submarine radar: +1.5√★ shelling evasion (en Improvement Evasion「Shelling」column, not torpedo; wikiwiki「改修工廠」);
        // the attacks a submarine faces outside torpedoes are ASW attacks (day / night / OASW) "?" (Wave 51)
        improvEva += 1.5 * Math.sqrt(e.lv);
      }
    }
    evaTerm += Math.floor(improvEva);
  }

  // Night post-cap evasion bonuses (zh.kcwiki「命中与回避」夜战回避项 / en Accuracy, Evasion and Criticals):
  // CA/CAV +5; DD with Lookout + Surface Radar (los>=5) +10; applied BEFORE searchlight *0.2 and fuel penalty!
  if (options.isNight) {
    if (defender.stype === STYPE.CA || defender.stype === STYPE.CAV) {
      evaTerm += 5;
    } else if (
      defender.stype === STYPE.DD &&
      defender.equips.some((e) => e.type2 === ETYPE.LOOKOUT) &&
      defender.equips.some((e) => isRadar(e) && (e.los || 0) >= 5)
    ) {
      evaTerm += 10;
    }
    if (options.searchlightPenalty) {
      evaTerm = Math.floor(evaTerm * 0.2);
    }
  }

  if (!defender.isEnemy && defender.fuelPct < 75) {
    evaTerm -= (75 - defender.fuelPct);
  }
  // ASW: 回避項(対潜) = (基本回避項(キャップ後) - 燃料補正) × 梯形陣回避補正 (1.4 for an echelon defender; wikiwiki / zh)
  if (options.evaPostMult && options.evaPostMult !== 1) {
    evaTerm *= options.evaPostMult;
  }
  if (!options.isNight && options.searchlightPenalty) {
    evaTerm = Math.floor(evaTerm * 0.2);
  }
  return evaTerm;
}

function getVanguardHitMult(defender, defFleetLen, defForm, isTorp = false) {
  if (!defForm || !defForm.isVanguard) return 1.0;
  const tbl = isTorp ? VANGUARD_DEF_HIT_MULT.torp : VANGUARD_DEF_HIT_MULT.shell;
  const arr = (defender.stype === STYPE.DD || defender.stype === STYPE.DE) ? tbl.dd : tbl.other;
  // Map 4-5 ship fleets so guard ships align with trailing table slots (3..5)
  const idx = defFleetLen <= 5 && !isVanguardMain(defender.slotPos, defFleetLen)
    ? Math.min(5, defender.slotPos + (6 - defFleetLen))
    : Math.min(5, Math.max(0, defender.slotPos));
  return arr[idx];
}

// --- PT boats (PT小鬼群 1637-1640 = A/B/C/D, Schnellboot小鬼群 2192-2194) ---
// Sources: zh 伤害计算 §对PT补正 (damage, equipment damage table, hit formula), zh 命中与回避 §对PT小鬼群战斗的命中率 (no 10%
// minimum, EVA 80~90), ja 命中と回避について §PT小鬼群 (hit = (命中項×0.42+24)×装備補正×艦種補正×夜戦補正 − PT回避 + 1, EVA
// table), ja PT小鬼群 (damage table, armed-boat ★), en Template:Anti-PT_Imp_Setups (same tables, EVA per formation).
// Only the player attacks PT boats (they are abyssal), so the PT rules apply to ally attackers only.
const PT_BOAT_IDS = new Set([1637, 1638, 1639, 1640, 2192, 2193, 2194]);
const isPtBoat = (s) => !!s && isAbyssal(s) && PT_BOAT_IDS.has(s.masterId || 0);
// EVA_PT by defender formation id. ja / en measured: B (1638) 単縦 80 / 単横 85 / 梯形 87; C (1639) 82 / 88 / 89 (en: PT Imp
// Pack II / III). en: A (1637) 単縦 81? / 梯形 87?; D (1640) 梯形 84?. Everything else is unknown on all three wikis -> "?":
// A 単横 = B's 85?, D 単縦 / 単横 = C's 82? / 88?; Schnellboot (same evasion stats as B / C / D: 235 / 260 / 275) use B / C / D "?".
// Formations without data: 複縦 = 単縦 "?", 輪形 = 単横 "?", 警戒 = 梯形 "?" (ja PT小鬼群: 警戒陣's evasion bonus applies
// strongly), enemy combined formations = 単縦 "?".
const PT_EVA_LA_AB_EC = {
  1637: [81, 85, 87], 1638: [80, 85, 87], 1639: [82, 88, 89], 1640: [82, 88, 84],
  2192: [80, 85, 87], 2193: [82, 88, 89], 2194: [82, 88, 84],
};
function getPtEvasion(defender, defFormId) {
  const [la, ab, ec] = PT_EVA_LA_AB_EC[defender.masterId] || PT_EVA_LA_AB_EC[1638];
  switch (defFormId) {
    case 4: case 6: return ec;
    case 3: case 5: return ab;
    default: return la;
  }
}
// Anti-PT equipment counts (whole loadout incl. the reinforcement slot). zh / ja / en: small main guns (type 1; medium HA guns
// do not count), secondary guns (type 4), AA guns, lookouts, seaplane bombers + seaplane fighters, dive bombers / jets (count =
// max(DB, jet): zh「max(舰爆,喷气)」, "舰爆+喷气=1.4"), armed daihatsu 409 + AB boat 408 (one group), Ka-Tsu 525/526 (ja / en:
// only the 2nd counts, does not stack with the armed boats).
function countPtEquips(atk) {
  const c = { small: 0, sec: 0, aa: 0, look: 0, spb: 0, db: 0, jet: 0, boat: 0, boatStars: 0, katsu: 0 };
  for (const e of atk.equips || []) {
    if (!e) continue;
    if (e.id === DAIHATSU_ARMED_ID || e.id === DAIHATSU_AB_BOAT_ID) { c.boat++; c.boatStars += (e.lv || 0); continue; }
    if (e.id === KATSU_TANK_ID || e.id === KATSU_TANK_KAI_ID) { c.katsu++; continue; }
    switch (e.type2) {
      case ETYPE.SMALL_GUN: c.small++; break;
      case ETYPE.SECONDARY_GUN: c.sec++; break;
      case ETYPE.AA_GUN: c.aa++; break;
      case ETYPE.LOOKOUT: c.look++; break;
      case ETYPE.SEAPLANE_BOMBER: case ETYPE.SEAPLANE_FIGHTER: c.spb++; break;
      case ETYPE.DIVE_BOMBER: c.db++; break;
      case ETYPE.JET_FIGHTER_BOMBER: c.jet++; break;
      default: break;
    }
  }
  return c;
}
// Accuracy equipment modifier (ja / zh table; en the same with DB 1.375): small gun 1.3 (x1.15 for 2+), secondary 1.55,
// AA gun 1.45 (x1.35), lookout 1.75, SPB / SPF 1.5, DB 1.38 (x1.2; jets per en "?"), armed boats 1.45 (x1.3), Ka-Tsu 2nd x1.3 (en).
function calcPtAccEquipMod(atk) {
  const c = countPtEquips(atk);
  let m = 1;
  if (c.small >= 1) m *= c.small >= 2 ? 1.3 * 1.15 : 1.3;
  if (c.sec >= 1) m *= 1.55;
  if (c.aa >= 1) m *= c.aa >= 2 ? 1.45 * 1.35 : 1.45;
  if (c.look >= 1) m *= 1.75;
  if (c.spb >= 1) m *= 1.5;
  const dbj = Math.max(c.db, c.jet);
  if (dbj >= 1) m *= dbj >= 2 ? 1.38 * 1.2 : 1.38;
  // Wave 62 (audit62 N5): the 2nd-item factor (×1.3) is shared by the armed boats and the Ka-Tsu (ww「PT小鬼群」: the Ka-Tsu 2-item
  // bonus「武装大発・装甲艇(AB艇)2積み以上時の補正とは重複せず、片方のみ適用」): (boat ≥ 1 ? 1.45 : 1) × ((boat ≥ 2 || Ka-Tsu ≥ 2) ? 1.3 : 1)
  // "?" (accuracy side by analogy with the damage table; en Template:Anti-PT_Imp_Setups Ka-Tsu 2nd 1.3). Was: Ka-Tsu only without boats.
  if (c.boat >= 1) m *= 1.45;
  if (c.boat >= 2 || c.katsu >= 2) m *= 1.3;
  return m;
}
// Damage equipment modifier (zh / ja / en): small gun 1.5 (x1.4), secondary 1.3, AA gun 1.2 (x1.2), lookout 1.1, SPB / SPF 1.2,
// DB / jet 1.4 (x1.3), armed boats 1.2 (x1.1) x (1 + avg★/50)^min(n,2) (ja PT小鬼群; zh "1+改修星数/50" per boat), Ka-Tsu 2nd x1.1.
function calcPtDmgEquipMod(atk) {
  const c = countPtEquips(atk);
  let m = 1;
  if (c.small >= 1) m *= c.small >= 2 ? 1.5 * 1.4 : 1.5;
  if (c.sec >= 1) m *= 1.3;
  if (c.aa >= 1) m *= c.aa >= 2 ? 1.2 * 1.2 : 1.2;
  if (c.look >= 1) m *= 1.1;
  if (c.spb >= 1) m *= 1.2;
  const dbj = Math.max(c.db, c.jet);
  if (dbj >= 1) m *= dbj >= 2 ? 1.4 * 1.3 : 1.4;
  // Wave 62 (audit62 N5): (boat ≥ 1 ? 1.2 : 1) × ((boat ≥ 2 || Ka-Tsu ≥ 2) ? 1.1 : 1) (ww「PT小鬼群」: 特四式内火艇(改) 1 item ×1.0,
  // 2+ ×1.1,「武装大発・装甲艇2積み以上時の補正とは重複せず、片方のみ適用」) — was: the Ka-Tsu factor only without armed boats. The
  // improvement factor (1 + avg★/50)^min(n, 2) is the armed landing craft's / AB boats' only (ww「計算式は(1+★平均/50)^(武装大発・AB艇の
  // 装備個数)」, at most squared); Ka-Tsu ★ does not count.
  if (c.boat >= 1) m *= 1.2;
  if (c.boat >= 2 || c.katsu >= 2) m *= 1.1;
  if (c.boat >= 1) m *= Math.pow(1 + (c.boatStars / c.boat) / 50, Math.min(c.boat, 2));
  return m;
}
// Ship type accuracy modifier: DD / DE 1.0, CL / CLT / CT 0.82, all others 0.7 (zh: CV / CVL "?").
function getPtShipTypeAccMod(atk) {
  if (atk.stype === STYPE.DD || atk.stype === STYPE.DE) return 1.0;
  if (atk.stype === STYPE.CL || atk.stype === STYPE.CLT || atk.stype === STYPE.CT) return 0.82;
  return 0.7;
}
// Hit term vs PT before subtracting EVA_PT. kind 'shell' | 'night': floor(floor(acc×0.42+24)×equip×shipType×(night 0.7));
// 'torp': floor(acc×0.42+24) with no equipment / ship type modifier (zh 伤害计算 雷击 row; ja / en do not cover torpedoes "?").
function calcPtHitTerm(accTerm, atk, kind) {
  const base = Math.floor(accTerm * 0.42 + 24);
  if (kind === 'torp') return base;
  return Math.floor(base * calcPtAccEquipMod(atk) * getPtShipTypeAccMod(atk) * (kind === 'night' ? 0.7 : 1.0));
}
// Power vs PT from X: shell (0.3X + √X + 10) × equipment (× the armed-boat improvement); torp the same without equipment; night
// additionally × 0.6 (zh; ja「夜戦…古い情報のため一旦コメントアウト」/ en "Night Battle data are unclear" -> "?").
// Wave 62 (audit62 N4): X = floor(capped power) × artillery-spotting / CVCI / day special-attack multiplier × historical bonus
// (ww「PT小鬼群」: A = (0.3X + √X + 10) × 装備補正 × 改修補正, X = [キャップ後攻撃力] × 弾着観測射撃補正(または空母カットイン補正、昼間特殊砲撃補正)
// × 海域特効; 雷撃 X = [キャップ後攻撃力] × 海域特効), crit last (floor(A × 1.5 [× proficiency])); the callers pass X and tell applyDamage
// that the historical bonus is already in (histApplied). Before: the spotting / special multiplier was applied after the PT
// formula (zh order, now the losing one) and the historical bonus after the crit.
function calcPtPower(P, atk, kind) {
  const p = Math.max(0, P);
  const base = 0.3 * p + Math.sqrt(p) + 10;
  if (kind === 'torp') return base;
  return base * calcPtDmgEquipMod(atk) * (kind === 'night' ? 0.6 : 1.0);
}
// Wave 62 (audit62 D7 / N3): 天霧改二 (903) / 改二丁 (908) vs PT boats (ww「命中と回避について」対PT小鬼群戦 天霧補正 / zh 命中与回避 天雾补正;
// ww「天霧改二」; en Template:Anti-PT_Imp_Setups gives 65 / 35? = losing values): accuracy +64 for herself, +32 for an adjacent
// (position ±1) DD / DE, added to the hit term before the formation-multiplier floor (calcHitAndCrit; day, night "?"; not the
// torpedo phase); targeting: she and those neighbours attack a living PT whenever one exists, before the submarine priority
// (ww「PTが存在している場合必ずPTを狙う…潜水艦優先攻撃を優越すると見られる」, en「targeting rate is 100%」), uniform among the PTs
// (vanguard / searchlight weighting not applied "?"), flagship protection still applies (ww / en: a protected PT flagship's
// protector is hit). Marked per battle on the ally ships as _amagiriAcc (0 / 32 / 64).
const AMAGIRI_K2_IDS = new Set([903, 908]);
function markAmagiriPt(fleet) {
  for (const s of fleet) s._amagiriAcc = 0;
  fleet.forEach((s, i) => {
    if (isAbyssal(s) || !AMAGIRI_K2_IDS.has(s.masterId || 0)) return;
    s._amagiriAcc = 64;
    for (const n of [fleet[i - 1], fleet[i + 1]]) {
      if (n && !isAbyssal(n) && (n.stype === STYPE.DD || n.stype === STYPE.DE) && !(n._amagiriAcc > 32)) n._amagiriAcc = 32;
    }
  });
}
// PT target of an Amagiri-marked attacker, or null (no mark / no living PT)
function pickAmagiriPtTarget(atk, defenders, formDef) {
  if (!atk || !(atk._amagiriAcc > 0) || isAbyssal(atk)) return null;
  const pts = defenders.filter((d) => isAlive(d) && isPtBoat(d));
  if (!pts.length) return null;
  const picked = pickShip(pts);
  if (picked.isFlagship && !picked.isInstallation) {
    const protectors = defenders.filter((s) => isAlive(s) && !s.isFlagship && !s.isInstallation && dmgState(s) === 0 && isSub(s) === isSub(picked));
    if (protectors.length > 0 && Math.random() < getFlagshipProtectionRate(formDef)) return pickShip(protectors);
  }
  return picked;
}

// Airstrike / jet assault vs PT: post-cap × 0.5 or 0.8 (zh "0.5 or 0.8", ja「0.5か0.8」, en "Rand[0.5;0.8]").
// Wave 62 (audit62 A7): rate 60 % / 40 % (en Damage_Calculations §Airstrike Special Bonus, Divinity_123 2024-11: PT Imp 0.5 / 0.8
// "60% / 40%"; the LBAS model already used 60 / 40 for 0.4 / 0.7), was 50 / 50 "?".
const rollPtAirMod = () => (Math.random() < 0.6 ? 0.5 : 0.8);
// Wave 62 (audit62 A7): fleet-airstrike Mod_boss / Mod_Inst [low, high] at 50 / 50 "?" (see runAerialCombat resolveStrikes)
const AIRSTRIKE_SPECIAL_MOD = { 1586: [1.4, 2.2], 1665: [1.1, 1.7], 1666: [1.1, 1.7], 1667: [1.1, 1.7] };

function calcHitAndCrit(attacker, defender, phaseBase, formAccMod, formEvaMod, opts = {}) {
  const isTorp = !!opts.isTorp;
  const isASW = !!opts.isASW;
  const isNight = !!opts.isNight;
  const atkMorale = attacker.isEnemy ? 1.0 : getMoraleAtkMod(attacker.cond, isTorp);
  const defMorale = defender.isEnemy ? 1.0 : getMoraleDefMod(defender.cond);
  const eqAccTerm = isASW ? (opts.aswAccBonus || 0) : (attacker.eqAcc + (opts.improvAcc || 0));
  const torpPowAcc = isTorp ? (Math.floor(0.2 * (opts.torpPower || 0)) + (opts.innateTorpAcc || 0)) : 0;
  const phaseBaseEff = phaseBase * (opts.phaseBaseMult || 1.0);
  const accMult = opts.accMult || 1.0;
  const extraAcc = opts.extraAcc || 0;
  const fitAcc = opts.fitAcc || 0;
  const vanguardDefHitMult = opts.vanguardDefHitMult || 1.0;

  // Wiki order (zh 命中与回避 命中项 formulas with their 【】 floors; wikiwiki「命中と回避について」torpedo formula):
  // - Day shelling: floor((floor(floor(base + 2√Lv + 1.5√Luck + eqAcc) * vanguard) * form * morale + fitAcc) * spotting * AP)
  // - Night battle: floor((contact * (69 + star) + 2√Lv + 1.5√Luck + eqAcc) * vanguard * form * morale * ciMult + searchlight + fitAcc)
  //   (no intermediate floor in the zh night formula)
  // - Torpedo: floor(floor(floor(base + 2√Lv + 1.5√Luck + eqAcc + floor(torp/5) + innateTorp) * vanguard) * form * morale)
  // - ASW: floor(floor(base + 2√Lv + 1.5√Luck + ★ + 2·sonar) * form * morale) (vanguard = 1 for ASW in practice)
  // Wave 62 (audit62 D7): 天霧補正 vs PT (+64 / +32, see markAmagiriPt), before the formation multiplier; not torpedoes / ASW
  const amagiriAcc = (!isTorp && !isASW && attacker._amagiriAcc > 0 && isPtBoat(defender)) ? attacker._amagiriAcc : 0;
  const baseSum = phaseBaseEff + 2 * Math.sqrt(attacker.lv) + 1.5 * Math.sqrt(attacker.luck) + eqAccTerm + torpPowAcc + amagiriAcc;
  const core = isNight
    ? baseSum * vanguardDefHitMult * formAccMod * atkMorale
    : Math.floor(Math.floor(baseSum) * vanguardDefHitMult) * formAccMod * atkMorale;
  const accTerm = isNight
    ? Math.floor(core * accMult + extraAcc + fitAcc)
    : Math.floor((core + fitAcc) * accMult + extraAcc);

  // PT boats (callers pass defFormId for shelling / torpedo / night attacks): Hit% = floor(PT hit term) − EVA_PT + 1 with no 10%
  // minimum (zh 命中与回避「攻击小鬼群命中率可以为0%」); the 96 cap is kept "?".
  if (opts.defFormId != null && !isASW && isPtBoat(defender)) {
    const kind = isTorp ? 'torp' : (isNight ? 'night' : 'shell');
    const ptHit = Math.min(Math.max(calcPtHitTerm(accTerm, attacker, kind) - getPtEvasion(defender, opts.defFormId), -1), 96);
    const profAccPt = opts.profAcc || 0;
    const hitRatePct = Math.max(0, ptHit + profAccPt + 1);
    const critCoeffPt = opts.critCoeff != null ? opts.critCoeff : 1.3;
    const critRatePct = Math.min(hitRatePct, Math.floor(critCoeffPt * Math.sqrt(Math.max(0, ptHit + profAccPt))) + 1 + (opts.profCritRate || 0));
    const roll = Math.random() * 100;
    if (roll < critRatePct) return { hit: true, crit: true, hitRatePct, critRatePct, pt: true };
    if (roll < hitRatePct) return { hit: true, crit: false, hitRatePct, critRatePct, pt: true };
    return { hit: false, crit: false, hitRatePct, critRatePct, pt: true };
  }

  const evaTerm = calcEvasionTerm(defender, formEvaMod, {
    ignoreFormEva: !!opts.ignoreFormEva,
    searchlightPenalty: !!opts.searchlightPenalty,
    isNight,
    isTorp,
    evaPostMult: opts.evaPostMult,
  });

  const baseHit = Math.min(Math.max(accTerm - evaTerm, 10) * defMorale, 96);
  const profAcc = opts.profAcc || 0;
  // Wiki: Hit% = floor(Hit_cap) + Acc_prof + 1 (plane proficiency is the only term allowed to exceed 97%/100%)
  const hitRatePct = Math.floor(baseHit) + profAcc + 1;
  const critCoeff = opts.critCoeff != null ? opts.critCoeff : 1.3;
  const critRatePct = Math.floor(critCoeff * Math.sqrt(Math.max(0, baseHit + profAcc))) + 1 + (opts.profCritRate || 0);
  const roll = Math.random() * 100;
  if (roll < critRatePct) return { hit: true, crit: true, hitRatePct, critRatePct };
  if (roll < hitRatePct) return { hit: true, crit: false, hitRatePct, critRatePct };
  return { hit: false, crit: false, hitRatePct, critRatePct };
}

// Map historical (史実) damage bonus (Wave 51; 7-4 / 7-5): options.historicalBonus = [{ mult, roots?: [remodel-root master ids],
// stypes?: [stype] }] for the node; a player ship's multiplier is the product of the groups it matches (one group per ship in the
// map data). Applied as a post-cap multiplier on every attack of that ship (shelling, torpedo, night, ASW, airstrike, jet
// assault) in applyDamage, i.e. after the crit multiplier "?" (the wikis give the bonus only as 攻撃力補正; LBAS not included "?").
// the attacker's historical multiplier as applyDamage applies it (Wave 62: for the PT formula X, see calcPtPower)
const histMultOf = (atk) => (atk && !atk.isEnemy && atk._histMult > 0 ? atk._histMult : 1);
function calcHistoricalMult(ship, groups) {
  if (!Array.isArray(groups) || !groups.length || !ship || ship.isEnemy) return 1;
  const root = getRemodelRootId(ship.masterId || 0);
  let m = 1;
  for (const g of groups) {
    if (!g || !(g.mult > 0)) continue;
    if ((Array.isArray(g.roots) && g.roots.includes(root)) || (Array.isArray(g.stypes) && g.stypes.includes(ship.stype))) m *= g.mult;
  }
  return m;
}

// histApplied (Wave 62 audit62 N4): the caller already multiplied the attacker's historical bonus into the power (PT formula X).
function applyDamage(target, finalAttackPower, ammoPct, isScratchAllowed = true, attacker = null, armorReduction = 0, dmgOut = null, histApplied = false) {
  if (!isAlive(target) || !Number.isFinite(target.hp)) {
    if (dmgOut) { dmgOut.raw = 0; dmgOut.dealt = 0; }
    return 0;
  }
  const histMult = !histApplied && attacker && !attacker.isEnemy && attacker._histMult > 0 ? attacker._histMult : 1;
  const safePower = (Number.isFinite(finalAttackPower) ? finalAttackPower : 0) * histMult;
  const safeAmmoPct = Number.isFinite(ammoPct) ? ammoPct : 100;
  const northernArmorBonus = (target._inNorthernMap && target.hasNorthernCamo) ? 3 : 0;
  const baseArm = Number.isFinite(target.armor) ? target.armor : 10;
  const armor = Math.max(1, baseArm + northernArmorBonus - (Number.isFinite(armorReduction) ? armorReduction : 0));
  const defense = armor * 0.7 + randInt(0, Math.max(0, Math.floor(armor) - 1)) * 0.6;
  // (§92 KCNav check 2026-12-17: an integer percentage, floor(100 * ammo / max) / 50 -- impossible hits below 50 % ammo 84 -> 44)
  const ammoMod = safeAmmoPct >= 50 ? 1.0 : Math.max(0, Math.floor(safeAmmoPct + 1e-9) / 50);
  let damage = Math.floor((safePower - defense) * ammoMod);
  if (!Number.isFinite(damage) || damage <= 0) {
    if (!isScratchAllowed) {
      if (dmgOut) { dmgOut.raw = 0; dmgOut.dealt = 0; }
      return 0;
    }
    damage = Math.floor(target.hp * 0.06 + randInt(0, Math.max(0, target.hp - 1)) * 0.08);
    if (damage <= 0) {
      if (dmgOut) { dmgOut.raw = 0; dmgOut.dealt = 0; }
      return 0;
    }
  }

  // Overkill / Flagship / Taiha protection (friendly fleet only)
  // Wave 62 (audit62 S1): the flagship always keeps its protection. A Taiha flagship that advanced with damage control was already
  // repaired at the START of this battle (sortie.js -> applyFlagshipDamecon; ww 7-1「戦闘開始した瞬間発動扱い」), so the former
  // "flagship Taiha + damecon -> no protection, revive at 20 % on a lethal hit" branch is gone.
  if (!target.isEnemy && damage >= target.hp) {
    const canProtect = target.isFlagship || (!target.startedTaiha && target.cond >= 20);
    if (canProtect) {
      if (target.hp > 1) {
        damage = Math.floor(target.hp * 0.5 + randInt(0, target.hp - 1) * 0.3);
        if (damage >= target.hp) damage = target.hp - 1;
      } else {
        damage = 0; // Flagship / protected at 1 HP never sinks
      }
    } else if (!target.startedTaiha && target.cond < 20) {
      // Red morale non-taiha escort survives at 1 HP (even if already at 1 HP -> 0 damage)
      damage = Math.max(0, target.hp - 1);
    }
  }

  const raw = Math.max(0, damage);
  const dealt = Math.min(target.hp, raw);
  if (dmgOut) { dmgOut.raw = raw; dmgOut.dealt = dealt; }
  target.hp -= dealt;
  if (attacker && !attacker.isEnemy) {
    attacker.battleDamageDealt = (attacker.battleDamageDealt || 0) + dealt;
  }

  // Damage Control (应急修理要员 42 / 女神 43): mark _consumed instead of splicing so planes/startPlanes indices never shift!
  // (practice battles: damage control never triggers and is not consumed — the ship only gets the 撃沈判定)
  if (!target.isEnemy && !target._practice && target.hp <= 0) {
    let dc = target.equips.find((e) => e.isExSlot && isDamcon(e)) || target.equips.find(isDamcon);
    if (dc) {
      dc._consumed = true;
      target.damconConsumed++;
      if (dc.id === DAMCON_IDS.GODDESS) {
        target.hp = target.maxHp;
        target.fuelPct = 100;
        target.ammoPct = 100;
      } else {
        target.hp = Math.max(1, Math.floor(target.maxHp * 0.2));
      }
      target.startedTaiha = false;
    }
  }

  return dealt;
}

// Wave 62 (audit62 S1): damage control of a Taiha flagship that chose to advance (ww「応急修理要員」§使用時の流れ / §旗艦装備時の効果,
// en Emergency_Repair_Personnel, KC3 SortieManager isDameconDecision). Called by sortie.js at the START of the first battle after
// the advance (before every phase; consumed even if the battle deals no damage; nodes without a battle never call it).
// Repair team: HP back to about 50 % (中破) = floor(maxHp * 0.5) — the rounding is "?" (ww「50％程度」, en「50%」); fuel / ammo
// unchanged. Goddess: full HP + fuel / ammo 100 %; planes are not refilled (en). With both carried the player picks which one to
// use (ww / en); modelled: the repair team first (the cheap item), each kind in the 補強増設 -> slot 1 -> slot 2 ... order (ww
// 発動優先順, KC3 findDameCon). The ship is no longer 大破 afterwards, so simulateBattle's startedTaiha is false (normal sinking
// protection). Returns 'team' / 'goddess' / null (no unused item).
function applyFlagshipDamecon(ship) {
  const eqs = (ship.equips || []).filter((e) => e && isDamcon(e));
  const ordered = [...eqs.filter((e) => e.isExSlot), ...eqs.filter((e) => !e.isExSlot)];
  const dc = ordered.find((e) => e.id !== DAMCON_IDS.GODDESS) || ordered[0] || null;
  if (!dc) return null;
  dc._consumed = true;
  ship.damconConsumed = (ship.damconConsumed || 0) + 1;
  if (dc.id === DAMCON_IDS.GODDESS) {
    ship.hp = ship.maxHp;
    ship.fuelPct = 100;
    ship.ammoPct = 100;
    return 'goddess';
  }
  ship.hp = Math.max(ship.hp, Math.floor(ship.maxHp * 0.5));
  return 'team';
}

// --- Phase L wave L2: enemy combined fleet phase context (design_lbas §3.3) ---
// CFX is non-null only while simulateBattleVsCombined runs one of its phases (set before the phase call, reset after it and
// in a `finally`); every single-fleet battle sees CFX === null and takes the unchanged code paths (no extra RNG draw).
// Fields: air (Stage-2 Mod_CF / airstrike accuracy and Mod_CF), torp (+ torpShooters), shell (+ shellShooters),
// nightAswFull, pick = { mainRate: null | P(main fleet) for the fleet selection, fsMainOnly } (en "Shooting Order and
// Targeting" §Combined Fleets).
let CFX = null;

// Target pick against an enemy combined fleet (candidates carry `_cfRole`). Fleet selection first when the phase has one
// (D28 "?": if the chosen fleet has no candidate, the other fleet), then a uniform pick; flagship protection for the main
// flagship only (the escort flagship is not `isFlagship` in day battles), protectors from the main fleet only or from all
// candidates depending on the phase, rate = the combined formation's flagProtect.
function pickTargetCF(candidates, formDef) {
  const cfg = CFX.pick;
  let pool = candidates;
  if (cfg.mainRate != null) {
    const wantMain = Math.random() < cfg.mainRate;
    const mains = candidates.filter((s) => s._cfRole === 'main');
    const escs = candidates.filter((s) => s._cfRole !== 'main');
    pool = wantMain ? (mains.length ? mains : escs) : (escs.length ? escs : mains);
  }
  const picked = pickShip(pool);
  if (picked.isFlagship && !picked.isInstallation) {
    const src = cfg.fsMainOnly ? candidates.filter((s) => s._cfRole === 'main') : candidates;
    const protectors = src.filter((s) => !s.isFlagship && !s.isInstallation && dmgState(s) === 0 && isSub(s) === isSub(picked));
    if (protectors.length > 0 && Math.random() < getFlagshipProtectionRate(formDef)) {
      return pickShip(protectors);
    }
  }
  return picked;
}

// Target selection (supports Vanguard weighting, en Searchlight re-roll aggro, and Flagship Protection)
// en.kancollewiki.net/Combat/Shooting_Order_and_Targeting:
// - Small Searchlight: up to 2 uniform draws (re-roll once if first misses SL -> 1-(5/6)^2 = 30.6% at N=6)
// - Large Searchlight: up to 3 uniform draws (re-roll twice if earlier miss SL -> 1-(5/6)^3 = 42.1% at N=6)
function pickTarget(candidates, formDef, fleetLen, nightSearchlightShip = null) {
  if (!candidates.length) return null;
  // Enemy combined fleet phase (wave L2): fleet selection / main-only FS defenders (CFX is null in single-fleet battles).
  if (CFX !== null && CFX.pick && candidates[0]._cfRole) return pickTargetCF(candidates, formDef);
  const drawOne = () => {
    if (formDef && formDef.isVanguard && candidates.length >= 2) {
      const pick1 = pickShip(candidates);
      return isVanguardMain(pick1.slotPos, fleetLen)
        ? pickShip(candidates)
        : pick1;
    }
    return pickShip(candidates);
  };

  let picked = drawOne();
  if (nightSearchlightShip && candidates.includes(nightSearchlightShip) && picked !== nightSearchlightShip) {
    const isLargeSL = (nightSearchlightShip.equips || []).some((e) => e && e.type2 === ETYPE.LARGE_SEARCHLIGHT);
    const extraRolls = isLargeSL ? 2 : 1; // 3 total draws for Large SL, 2 total draws for Small SL
    for (let r = 0; r < extraRolls; r++) {
      picked = drawOne();
      if (picked === nightSearchlightShip) break;
    }
  }
  // Flagship Protection: healthy (>75% HP, dmgState===0) same-domain escorts can shield the flagship
  if (picked && picked.isFlagship && !picked.isInstallation) {
    const protectors = candidates.filter((s) => !s.isFlagship && !s.isInstallation && dmgState(s) === 0 && isSub(s) === isSub(picked));
    if (protectors.length > 0 && Math.random() < getFlagshipProtectionRate(formDef)) {
      return pickShip(protectors);
    }
  }
  return picked;
}

function countFleetPlanes(fleet, pred) {
  let sum = 0;
  for (const s of fleet) {
    if (!isAlive(s)) continue;
    for (let i = 0; i < s.equips.length; i++) {
      if (pred(s.equips[i])) sum += s.planes[i] || 0;
    }
  }
  return sum;
}

// --- Wave 59 (geminireview §39): battle detection (索敌, api_search) of the player's fleet ---------------------------------
// zh.kcwiki「索敌」/「航空战」: a fleet that fails detection does not join the aerial combat -- its planes stay aboard (air power
// 0, nothing launched or shot down; no airstrike, no contact); the enemy's air power > 0 -> air superiority lost, the enemy's
// planes with 0 air power -> AS+, no plane launched by either side -> parity (= runAerialCombat with the fleet's planes aboard).
// The jet assault still happens; abyssal fleets never fail. en.kancollewiki (Combat, Detection) gives a Vita-era formula
// marked untested; it fits the data worse than the plain fleet LoS. Wave 59b: maximum likelihood on 9634 battles of single
// fleets detecting with planes (api_search 1 / 2 / 4; 156 failures) -- the user's poi logs (1127, mostly 1-x) + a stratified
// KCNav /battles sample of 6-4 / 6-5 / 7-4 / 7-5 (8507, 2026-06..12; data/kcnav/detection_wave59b):
// P(fail) = 1 / (1 + exp(slope x (sum LoS_i - perShip x ships + carrierBonus x [a carrier in the fleet]
//                                 - subPenalty x [every ship a submarine] + ssvBonus x SSV count + offset))),
// LoS_i = the ship's displayed LoS (naked + equipment + visible bonus; api_sakuteki[0] / KCNav stats.ls). Log-likelihood -225.2
// vs -237.5 for the Wave 59 local fit (per ship 18, carrier 36, no sub term), which under-predicted small fleets on the external
// maps (1-5 ships without carrier planes: 23 failures, 7.4 predicted; now 18.8) -- almost all submarine fleets. Tested and not
// kept (no consistent gain local vs external): split naked / equipment LoS weights, recon planes present, a map-group offset
// (insignificant once the sub term is in), enemy fleet LoS / size / level. Not modelled: node differences (6-5 B / 7-4 D above,
// 7-5 A / 7-4 K below the fit; none documented); boss nodes never failed (high-LoS fleets only). Fleets launching no plane are not
// rolled (result 5 / 6: no effect); fleets with planes but no LoS plane detect by ships (5 / 6) and succeeded in 908 of 909.
// Wave 59c (the remaining deviations, 7-5 0 failures / 5.5 predicted, 7-4 K low, 6-5 B / 7-4 D / J high): the carrier bonus
// belongs to the carrier SHIP (CV / CVL / CVB), not to carrier planes -- a Lexington with AA guns only + 5 submarines (7-5 A)
// detects with planes (api_search 1) and never failed (en Vita formula: Mod_Carrier per carrier); and submarine fleets fail less
// with every SSV (SS+SS+SSV vs SS+SSV+SSV). Log-likelihood -217.9 (-225.2); cross-check external-fit -> local -178.5 (-335.4),
// local-fit -> external -89.4 (-92.6); 7-5 now 0 / 2.1. Left: 6-5 B / 7-4 D / 7-4 J excess = a few fleets sortied again and
// again (7-4 D: one SS+SS+SSV fleet 10 failures in 12, 4.2 predicted; the same composition at 7-4 C 2 / 8, 2.3 predicted),
// fleet-level dispersion 1.84 -- unobserved per-fleet traits (plane models, proficiency), not a node rule.
const DETECTION = Object.freeze({ slope: 0.0515, perShip: 16.21, carrierBonus: 30.29, subPenalty: 61.78, ssvBonus: 23.59, offset: 4.60 });
function fleetDetectionLoS(fleet) {
  let sum = 0;
  for (const s of fleet) if (isAlive(s)) sum += (s.baseLos || 0) + (s.eqLos || 0);
  return sum;
}
function detectionFailProb(fleet) {
  const alive = fleet.filter(isAlive);
  const carrier = alive.some(isCarrier); // (Wave 59c: the carrier ship, whatever it carries)
  const subs = alive.length > 0 && alive.every(isSub);
  const ssv = alive.filter((s) => s.stype === STYPE.SSV).length;
  const x = fleetDetectionLoS(fleet) - DETECTION.perShip * alive.length + (carrier ? DETECTION.carrierBonus : 0)
    - (subs ? DETECTION.subPenalty : 0) + DETECTION.ssvBonus * ssv + DETECTION.offset;
  return 1 / (1 + Math.exp(DETECTION.slope * x));
}
// options.detection = { rng } (sortie battles; absent = no roll: practice, direct battle callers, battleDetection off)
function rollDetectionFail(allyFleet, options) {
  const det = options.detection;
  if (!det || !fleetLaunchesPlanes(allyFleet)) return false;
  const rng = typeof det.rng === 'function' ? det.rng : Math.random;
  return rng() < detectionFailProb(allyFleet);
}
// the planes of a fleet that failed detection stay aboard during fn (no launch, no loss); restored afterwards
function withPlanesAboard(fleet, aboard, fn) {
  if (!aboard) return fn();
  const saved = fleet.map((s) => s.planes.slice());
  for (const s of fleet) s.planes.fill(0);
  try {
    return fn();
  } finally {
    fleet.forEach((s, k) => { for (let i = 0; i < saved[k].length; i++) s.planes[i] = saved[k][i]; });
  }
}

// --- Phase 1: Aerial Combat ---
function runAerialCombat(allyFleet, enemyFleet, allyForm, enemyForm, isAirRaid = false, ev = null, airWave = 1) {
  if (ev) ev({ type: 'phase', phase: 'air', wave: airWave });
  const allyHasPlanes = allyFleet.some((s) => isAlive(s) && s.equips.some((e, i) => (s.planes[i] || 0) > 0 && isAirCombatPlane(e)));
  const enemyHasPlanes = enemyFleet.some((s) => isAlive(s) && s.equips.some((e, i) => (s.planes[i] || 0) > 0 && isAirCombatPlane(e)));
  // No aerial combat at all (neither side launches any plane — recons included; rotorcraft / ASW patrol never join the air battle):
  // Air Parity (all three sites: wikiwiki「航空戦」航空戦フェイズが発生しない（双方航空戦力なし…）場合、航空均衡扱い; en "If both sides
  // launch no planes, the Air State will be Air Parity"; zh 航空均势「或者没有发生航空战」).
  const launchesPlanes = (fleet) => fleet.some((s) => isAlive(s) && s.equips.some((e, i) => (s.planes[i] || 0) > 0 && isAirBattleLaunchPlane(e)));
  if (!launchesPlanes(allyFleet) && !launchesPlanes(enemyFleet)) return 3;
  // Air battle happens but neither side has fighter power (e.g. recon only): enemy FP 0 -> AS+ (wikiwiki: 敵の制空値が0でかつ航空戦が発生すれば制空権確保)
  if (!allyHasPlanes && !enemyHasPlanes) return 1;

  const allyFP = calcFleetAirPower(allyFleet);
  const enemyFP = calcFleetAirPower(enemyFleet);

  let airState;
  // en.kancollewiki.net/Combat/Aerial_Combat#Fighter_Combat:
  // AS+: >= 3*E, AS: >= 3/2*E, AP: > 2/3*E (strict), AD: > 1/3*E (strict), AI: <= 1/3*E
  if (enemyFP === 0) airState = 1;
  else if (allyFP >= 3 * enemyFP) airState = 1;
  else if (allyFP * 2 >= 3 * enemyFP) airState = 2;
  else if (allyFP * 3 > 2 * enemyFP) airState = 3;
  else if (allyFP * 3 > enemyFP) airState = 4;
  else airState = 5;

  const C = AIR_STATES[airState].C;
  if (ev) {
    ev({
      type: 'airStage', stage: 0, wave: airWave, airState,
      allyAirCombat: countFleetPlanes(allyFleet, isAirCombatPlane),
      enemyAirCombat: countFleetPlanes(enemyFleet, isAirCombatPlane),
    });
  }

  const skW = airWave >= 2 ? SK.AIR_WAVE2 : 0; // (keyed streams: the second wave of an aerial-battle node has its own)
  // Stage 1: Fighter Combat shootdowns
  // Per zh.kcwiki「航空战」: even when enemy air power/planes = 0 (AS+, C=1), ally planes still incur Stage 1 proportional loss!
  if (allyHasPlanes) {
    for (const s of allyFleet) {
      if (!isAlive(s)) continue;
      for (let i = 0; i < s.equips.length; i++) {
        const cnt = s.planes[i] || 0;
        if (cnt > 0 && isAirCombatPlane(s.equips[i])) {
          const jetMod = s.equips[i].type2 === ETYPE.JET_FIGHTER_BOMBER ? 0.6 : 1.0;
          useStream(SK.AIR_S1 + skW, s, i);
          const loss = Math.floor(cnt * (randFloat(0, C / 3) + C / 4) / 10 * jetMod);
          s.planes[i] = Math.max(0, cnt - loss);
        }
      }
    }
  }
  if (enemyHasPlanes) {
    for (const s of enemyFleet) {
      if (!isAlive(s)) continue;
      for (let i = 0; i < s.equips.length; i++) {
        const cnt = s.planes[i] || 0;
        if (cnt > 0 && isAirCombatPlane(s.equips[i])) {
          // Enemy Stage-1 losses: no jet 0.6 modifier (the jet resistance in wikiwiki「航空戦」/ en is documented for the
          // player's planes only; abyssal jets are not given a reduction).
          // Wave 62 (audit62 A6): a practice opponent's planes (player ships on the enemy side, isAbyssal false) take the
          // PLAYER loss with their own side's air-state constant (AS+ for us = AI for them) incl. the type-57 jet ×0.6, as the
          // docs state (演习: 对手按玩家舰娘计算); the branch is on the plane owner, not on the attack direction.
          let loss;
          useStream(SK.AIR_S1 + skW, s, i);
          if (isAbyssal(s)) {
            loss = Math.floor(cnt * (0.035 * randInt(0, 11 - C) + 0.065 * randInt(0, 11 - C)));
          } else {
            const Co = AIR_STATES[6 - airState].C;
            loss = Math.floor(cnt * (randFloat(0, Co / 3) + Co / 4) / 10 * (s.equips[i].type2 === ETYPE.JET_FIGHTER_BOMBER ? 0.6 : 1.0));
          }
          s.planes[i] = Math.max(0, cnt - loss);
        }
      }
    }
  }

  if (ev) {
    ev({
      type: 'airStage', stage: 1, wave: airWave, airState,
      allyAirCombat: countFleetPlanes(allyFleet, isAirCombatPlane),
      enemyAirCombat: countFleetPlanes(enemyFleet, isAirCombatPlane),
      allyAttack: countFleetPlanes(allyFleet, isAttackPlane),
      enemyAttack: countFleetPlanes(enemyFleet, isAttackPlane),
    });
  }

  // Stage 2: AA Fire & AACI (both sides can trigger AACI; player /10, enemy /10.6)
  const resolveStage2 = (attackers, defenders, defForm, isAllyDefending) => {
    const aliveDefs = defenders.filter(isAlive);
    if (!aliveDefs.length) return;
    const aaStats = aliveDefs.map((s) => calcShipAA(s));
    // AA pool (Phase L, design_lbas §2.2): abyssal ships sunk by LBAS earlier in this battle (marked `_lbasSunk` by the
    // pre-air hook) still take part in the fleet's Stage 2 — they can fire AACI and their AA counts in the fleet-AA sum,
    // but they are never chosen as the shooting defender (en "Aerial Combat" §Stage 2: "Sunk ships cannot be chosen to
    // defend, but sunk enemy ships can still activate Anti-Air Cut-in for the fleet"; wikiwiki「対空砲火」: fleet AA of enemy
    // ships sunk by LBAS is still provided, sunk ships are never the 迎撃艦, and an AACI of a ship sunk by the base attack
    // still applies in the fleet air battle). The per-plane defender stays a uniform pick over the *living* defenders
    // (aliveDefs / aaStats below). Without LBAS no ship carries `_lbasSunk`, so aaPool is aliveDefs itself and the
    // Math.random draws (count and order) are unchanged.
    let aaPool = aliveDefs;
    let poolStats = aaStats;
    if (defenders.some((d) => d._lbasSunk && !isAlive(d))) {
      aaPool = defenders.filter((d) => isAlive(d) || d._lbasSunk);
      poolStats = aaPool.map((s) => calcShipAA(s));
    }
    const sumFleetAA = poolStats.reduce((a, b) => a + b.fleetAAContrib, 0);
    // Wave 62 (audit62 A6): the player / abyssal formulas (fleet AA ×2/1.3 vs ×2, guaranteed +1, fixed /10 vs ×0.75/8) follow
    // the DEFENDING SHIPS, not the attack direction: a practice opponent (player ships on the enemy side) defends with the
    // player formulas (docs: 演习对手按玩家舰娘计算). In sorties playerDef === isAllyDefending (bit-identical).
    const playerDef = !isAbyssal(aliveDefs[0]);
    const fleetAA = Math.floor(defForm.fleetAA * sumFleetAA) * (playerDef ? 2 / 1.3 : 2);
    // AACI candidates = aaPool (surviving defenders + ships sunk by LBAS this battle, see above). ./aaci.js rollAACI skips
    // ships with hp <= 0, so an LBAS-sunk ship is passed as a read-only view with hp 1 (prototype = the ship: equips /
    // masterId / slotPos are read through it, the real ship is not touched). K and guaranteed total (= 1 + fixed) come
    // from ./aaci.js.
    useStream(SK.AIR_AACI + skW, null, isAllyDefending ? 1 : 2);
    const aaci = rollAACI(aaPool === aliveDefs
      ? aliveDefs
      : aaPool.map((d) => (isAlive(d) ? d : Object.create(d, { hp: { value: 1, enumerable: true } }))));
    const K = aaci ? aaci.K : 1.0;
    // Enemy combined fleet defending (wave L2): Mod_CF main 0.8 / escort 0.48 on proportional and fixed shootdown
    // (wikiwiki「対空砲火」敵連合艦隊, en「Aerial Combat」Mod_CF); fleet AA above already sums all 12 ships with the formation's
    // fleetAA (1.5 for 第三警戒).
    const cfAA = CFX !== null && CFX.air === true && !isAllyDefending;
    const fixedBonus = aaci ? aaci.fixed : 0;
    if (ev && aaci) ev({ type: 'aaci', wave: airWave, defenderIsAlly: isAllyDefending, id: aaci.id, K: aaci.K, total: aaci.total, slotPos: aaci.slotPos });

    for (const atk of attackers) {
      if (!isAlive(atk)) continue;
      for (let i = 0; i < atk.equips.length; i++) {
        const cnt = atk.planes[i] || 0;
        if (cnt <= 0 || !isAttackPlane(atk.equips[i])) continue;
        useStream(SK.AIR_S2 + skW, atk, i);
        const idx = aliveDefs.length > 1 || Math.random.use !== undefined ? aliveDefs.indexOf(pickShip(aliveDefs)) : 0;
        const { adjustedAA: rawAdjAA } = aaStats[idx];
        // Anti-air resistance of named player planes (en Aerial_Combat §Proportional and Fixed shootdowns / §Anti-Air Resistance,
        // zh 航空战 §对空射击回避, wikiwiki「対空砲火」対空射撃回避): Prop uses floor(AdjAA × AAR_ship), Fixed uses
        // floor(AdjAA × AAR_ship) + floor(fleetAA × AAR_fleet), the guaranteed AACI shootdown floor(A × AAR_ship) + B (zh: the
        // player's extra 1 without AACI is A too). Planes without resistance (1 / 1) take the unchanged formulas.
        const [aShip, aFleet] = getPlaneAAR(atk.equips[i].id);
        const adjustedAA = aShip === 1 ? rawAdjAA : Math.floor(rawAdjAA * aShip);
        // en.kancollewiki.net/Aerial_Combat: guaranteed shootdown = floor(A*AAR) + B.
        // Without AACI: player gets 1, enemy gets 0. When ANY AACI triggers: BOTH player & enemy get full A + B (= 1 + aaci.fixed).
        // AACIs whose A / B split is not given use A = 1, B = total - 1 (project semantics, "?").
        // Wave 62 (audit62 A2): en Aerial_Combat Guaranteed Shootdown notes「Low AAR: No reduction of the Guaranteed Shootdown have
        // been observed」— the low tier (0.6 / 1.0) keeps the unreduced guaranteed shootdown (AAR_AACI = 1) "?"; the formula
        // floor(A × AAR_ship) + B stays for the average / high / very high / extremely high tiers (en: the formula only works for
        // average AAR; high ones "a reduction of 3" — not modelled).
        const aGuar = (aShip === 0.6 && aFleet === 1) ? 1 : aShip;
        let loss;
        if (aaci) {
          const split = aaci.A != null && aaci.B != null && aaci.A + aaci.B === aaci.total;
          const A = split ? aaci.A : 1;
          const B = split ? aaci.B : fixedBonus;
          loss = aGuar === 1 ? (1 + fixedBonus) : Math.floor(A * aGuar) + B;
        } else {
          loss = playerDef ? Math.floor(1 * aGuar) : 0;
        }
        // Proportional shootdown: floor(adjustedAA / 400 * cnt)
        const modCF = cfAA ? (CF_BATTLE.aaModCF[aliveDefs[idx]._cfRole] || 1) : 1;
        if (Math.random() < 0.5) loss += cfAA ? Math.floor(((adjustedAA * modCF) / 400) * cnt) : Math.floor((adjustedAA / 400) * cnt);
        // Fixed shootdown: player floor((floor(adjustedAA) + floor(fleetAA)) * K / 10), enemy floor((floor(adjustedAA) + floor(fleetAA)) * K * 0.75 / 8)
        if (Math.random() < 0.5) {
          const sumAA = Math.floor(adjustedAA) + Math.floor(fleetAA * aFleet);
          loss += playerDef
            ? Math.floor((sumAA * K) / 10)
            : (cfAA ? Math.floor((sumAA * modCF * K * 0.75) / 8) : Math.floor((sumAA * K * 0.75) / 8));
        }
        atk.planes[i] = Math.max(0, cnt - loss);
      }
    }
  };

  if (!isAirRaid) resolveStage2(allyFleet, enemyFleet, enemyForm, false);
  resolveStage2(enemyFleet, allyFleet, allyForm, true);

  if (ev) {
    ev({
      type: 'airStage', stage: 2, wave: airWave, airState,
      allyAttack: countFleetPlanes(allyFleet, isAttackPlane),
      enemyAttack: countFleetPlanes(enemyFleet, isAttackPlane),
    });
  }

  // Stage 3: Contact + Opening Airstrike
  // Wiki (en.kancollewiki.net / zh.kcwiki):
  // - Eligible: Carrier Recon, Large Recon (CARRIER_RECON_2), Seaplane Recon, Large Flying Boat (FLYING_BOAT), Torp Bomber
  // - Trigger rate = (1 + sum_{non-TB} floor(sqrt(cnt) * los)) / (25 | 40 | 55) for AS+ | AS | AD
  // - Selection rate = los / (14 | 16 | 18) for AS+ | AS | AD, sorted by descending acc (stable fleet/slot order)
  const rollContact = (fleet, stateForSide) => {
    if (stateForSide === 3 || stateForSide === 5) return 1.0;
    let triggerSum = 0;
    const cands = [];
    for (const s of fleet) {
      if (!isAlive(s)) continue;
      for (let i = 0; i < s.equips.length; i++) {
        const eq = s.equips[i];
        const cnt = s.planes[i] || 0;
        if (cnt <= 0) continue;
        const isContactPlane = eq.type2 === ETYPE.CARRIER_RECON
          || eq.type2 === ETYPE.CARRIER_RECON_2
          || eq.type2 === ETYPE.SEAPLANE_RECON
          || eq.type2 === ETYPE.FLYING_BOAT
          || eq.type2 === ETYPE.TORP_BOMBER;
        if (isContactPlane) {
          const los = eq.los || 0;
          if (eq.type2 !== ETYPE.TORP_BOMBER) {
            triggerSum += Math.floor(Math.sqrt(cnt) * los);
          }
          cands.push({ acc: eq.acc || 0, los });
        }
      }
    }
    if (!cands.length) return 1.0;
    const triggerDenom = stateForSide === 1 ? 25 : stateForSide === 2 ? 40 : 55;
    if (Math.random() >= (1 + triggerSum) / triggerDenom) return 1.0;
    cands.sort((a, b) => b.acc - a.acc);
    const selDenom = stateForSide === 1 ? 14 : stateForSide === 2 ? 16 : 18;
    for (const c of cands) {
      if (Math.random() < c.los / selDenom) {
        return c.acc >= 3 ? 1.20 : c.acc === 2 ? 1.17 : 1.12;
      }
    }
    return 1.0;
  };

  // Wave 62 (audit62 A1): the opening airstrike of BOTH sides is simultaneous (en Shooting_Order「Aerial Combat: All at once」;
  // ww「航空戦」). collectStrikes locks every slot's target for one side (flagship protection by the pre-strike HP); the strikes
  // of both sides are collected after Stage 2 BEFORE any damage, then resolved (ours first, then the enemy's) — so a ship sunk
  // during the same airstrike still attacks, and the attackers are the ships alive after LBAS / the jet assault with their
  // plane counts after Stage 2. (Before: ours ran fully first, and an enemy carrier it sank lost its strike.) Each wave of an
  // aerial-battle node is one such simultaneous airstrike (runAerialCombat is called per wave).
  const collectStrikes = (attackers, defenders, defForm, contactMod) => {
    const strikes = [];
    const surfaceTargets = defenders.filter((d) => isAlive(d) && !isSub(d));
    if (!surfaceTargets.length) return strikes;
    for (const atk of attackers) {
      if (!isAlive(atk)) continue;
      const shipProf = calcCarrierProfBonuses(atk, false);
      // Visible torpedo / dive-bomb bonuses (蓝字雷装/爆装) join the airstrike stat (en Damage Calculation Airstrike:
      // Fit_plane / Fit_SDP+; wikiwiki「航空戦」comments: the bonus goes to the single plane with the highest torpedo/bomb stat).
      // Per-source bonuses are not tracked, so the ship's aggregate bonusTorp is given to its highest-torpedo active TB slot and
      // bonusBomb to its highest-bomb active DB/SPB slot (approximation; only when visible bonuses are modelled, i.e. nakedStats).
      let torpBonusSlot = -1, bombBonusSlot = -1;
      if (!isAbyssal(atk) && ((atk.bonusTorp || 0) > 0 || (atk.bonusBomb || 0) > 0)) {
        let bestT = -1, bestB = -1;
        for (let i = 0; i < atk.equips.length; i++) {
          const eq = atk.equips[i];
          if ((atk.planes[i] || 0) <= 0 || !isAttackPlane(eq) || isAswHayabusa(eq)) continue;
          if (isTorpBomber(eq) && (eq.torp || 0) > bestT) { bestT = eq.torp || 0; torpBonusSlot = i; }
          if (!isTorpBomber(eq) && (eq.bomb || 0) > bestB) { bestB = eq.bomb || 0; bombBonusSlot = i; }
        }
      }
      for (let i = 0; i < atk.equips.length; i++) {
        const eq = atk.equips[i];
        const cnt = atk.planes[i] || 0;
        if (cnt <= 0 || !isAttackPlane(eq)) continue;
        useStream(SK.AIR_TARGET + skW, atk, i);
        const target = pickTarget(surfaceTargets, defForm, defenders.length);
        const fitStat = (i === torpBonusSlot ? (atk.bonusTorp || 0) : 0) + (i === bombBonusSlot ? (atk.bonusBomb || 0) : 0);
        strikes.push({ atk, eq, cnt, target, shipProf, fitStat, isTorpFit: i === torpBonusSlot, contactMod, si: i });
      }
    }
    return strikes;
  };
  const resolveStrikes = (strikes, aarbShips = null) => {
    for (let k = 0; k < strikes.length; k++) {
      const { atk, eq, cnt, target, shipProf, fitStat, isTorpFit, contactMod } = strikes[k];
      useStream(SK.AIR_STRIKE + skW, atk, strikes[k].si);
      const targetAlreadyDead = !isAlive(target);
      // Wave 62 (audit62 A3): a ship whose rocket barrage succeeded in this phase takes no airstrike damage (no roll)
      if (aarbShips && aarbShips.has(target)) {
        if (ev) ev({ type: 'airStrike', wave: airWave, attacker: atk, target, hit: false, crit: false, rawDamage: 0, dealt: 0, targetAlreadyDead, aarb: true });
        continue;
      }
      {
        // Opening airstrike: evasion ignores formation; Hit% = floor(Hit_cap) + profAcc + 1;
        // Crit% = (per-ship bomber proficiency crit sum) + 1 (Mod_type = 0, so enemy also gets 1% crit!)
        const evaTerm = calcEvasionTerm(target, 1.0, { ignoreFormEva: true, isAir: true });
        const defMorale = target.isEnemy ? 1.0 : getMoraleDefMod(target.cond);
        // vs an enemy combined fleet (wave L2): base accuracy 115 vs the main fleet / 80 vs the escort (en Accuracy, airstrike
        // base table) and Mod_CF -10 / -20 inside the type multiplier (en Damage Calculations "Airstrike vs Combined").
        const cfRole = (CFX !== null && CFX.air === true) ? target._cfRole : undefined;
        const airBaseAcc = cfRole ? CF_BATTLE.acc.airAlly[cfRole] : 95;
        const baseHit = Math.min(Math.max(airBaseAcc - evaTerm, 10) * defMorale, 96);
        const hitRatePct = Math.floor(baseHit) + shipProf.profAcc + 1;
        const critRatePct = (atk.isEnemy ? 0 : shipProf.profCritRate) + 1;
        const roll = Math.random() * 100;
        if (roll >= hitRatePct) {
          if (ev) ev({ type: 'airStrike', wave: airWave, attacker: atk, target, hit: false, crit: false, rawDamage: 0, dealt: 0, targetAlreadyDead });
          continue;
        }
        const crit = roll < critRatePct;
        // Against installations, torpedo bombers' torp stat is treated as 0 in aerial combat (wikiwiki「対地攻撃」).
        // Note: per-slot visible blue bomb/torp stat bonuses (en Damage Calculation) are not yet decomposed per slot.
        // ASW Hayabusa: dive-bomb stat counted as 0 (en Damage Calculations Airstrike)
        const baseStat = isTorpBomber(eq) ? (target.isInstallation ? 0 : (eq.torp || 0)) : (isAswHayabusa(eq) ? 0 : (eq.bomb || 0));
        // Aerial combat +0.2*★ improvement (en Improvement): regular DBs (excl. Fighter-Bombers incl. 447/487), Seaplane Bombers, and non-install TBs
        const eligibleAirImprov = (isTorpBomber(eq) && !target.isInstallation)
          || isSeaplaneBomber(eq)
          || (isDiveBomber(eq) && (!FIGHTER_BOMBER_IDS.has(eq.id) || AIR_IMPROV_FB_IDS.has(eq.id)));
        const airImprov = (!isAbyssal(atk) && (eq.lv || 0) > 0 && eligibleAirImprov)
          ? 0.2 * eq.lv
          : 0;
        // Torpedo visible bonus is dropped against installations together with the torpedo stat
        const stat = baseStat + airImprov + ((isTorpFit && target.isInstallation) ? 0 : (fitStat || 0));
        // zh.kcwiki「伤害计算」航空战: TB = 0.8 or 1.5, DB/SPB = 1.0, Jet Fighter-Bomber in regular airstrike = 1/sqrt(2)
        const typeMod = isTorpBomber(eq)
          ? (Math.random() < 0.5 ? 1.5 : 0.8)
          : (isJetBomber(eq) ? Math.SQRT1_2 : 1.0);
        let power = typeMod * (stat * Math.sqrt(cnt) + 25 + (cfRole ? CF_BATTLE.pow.airAlly[cfRole] : 0));
        power = applyCap(power, CAPS.AIR);
        // Supply depot Mod_Inst x1.5 / x2.4 at 50% / 50% (en Anti-Installation "Airstrike And Land-Base Bonus"); applied post-cap
        // before the contact multiplier "?" (order not stated). Extra draw only vs depots (6-4 N 集積地棲姫, 7-5 Q 集積地棲姫II).
        if (target.installType === 'depot') power *= (Math.random() < 0.5 ? DEPOT_POSTCAP.airstrike[0] : DEPOT_POSTCAP.airstrike[1]);
        // Wave 62 (audit62 A7): the other fleet-airstrike special bonuses on normal maps, same place: en Damage_Calculations
        // §Airstrike Special Bonus Mod_boss 空母棲姫 1586 "1.4? / 2.2?" (rate "?" -> 50 / 50; 6-5 G / H / M) and en Anti-Installation
        // Mod_Inst Airstrike 砲台小鬼 1665-1667 "1.1? / 1.7?" at 50 / 50 (6-4 N, 7-5 Q). Extra draw only vs these targets.
        const airSp = AIRSTRIKE_SPECIAL_MOD[target.masterId];
        if (airSp && isAbyssal(target)) power *= (Math.random() < 0.5 ? airSp[0] : airSp[1]);
        // wikiwiki「航空戦」: aerial contact multiplier applies post-cap BEFORE crit and is floored;
        // (note: en wiki LBAS formula omits the intermediate floor before crit; only 1 distinguishing sample in local logs).
        // PT boats: post-cap × (0.5 or 0.8) inside the contact bracket (zh 伤害计算 §对PT补正 航空战)
        let finalPow = Math.floor(Math.floor(power) * (isPtBoat(target) ? rollPtAirMod() : 1) * contactMod);
        if (crit) {
          // wikiwiki「艦載機熟練度」: opening airstrike critical damage proficiency multiplier sums all attack-plane slots
          // on the launching ship (1 + Σ slot bonus = shipProf.profCritDmgMult) with a single floor: floor(finalPow * 1.5 * mult).
          // Conflicts with en wiki slot-by-slot wording; corroborated by 19/20 exact matches on live single-attack-slot no-contact crits (vs 6/20 slot-by-slot).
          finalPow = Math.floor(finalPow * 1.5 * shipProf.profCritDmgMult);
        }
        const dmgOut = ev ? { raw: 0, dealt: 0 } : null;
        applyDamage(target, finalPow, atk.ammoPct, true, atk, 0, dmgOut);
        if (ev) ev({ type: 'airStrike', wave: airWave, attacker: atk, target, hit: true, crit, rawDamage: dmgOut.raw, dealt: dmgOut.dealt, targetAlreadyDead });
      }
    }
  };

  useStream(SK.AIR_CONTACT + skW, null, 1);
  const allyContact = isAirRaid ? 1.0 : rollContact(allyFleet, airState);
  const enemyAirState = 6 - airState;
  useStream(SK.AIR_CONTACT + skW, null, 2);
  const enemyContact = rollContact(enemyFleet, enemyAirState);

  // Wave 62 (audit62 A1): lock both sides' targets first, then resolve (see collectStrikes). The random draws are unchanged when
  // only one side strikes; with both sides the enemy's target picks now come before our hit rolls.
  const allyStrikes = isAirRaid ? [] : collectStrikes(allyFleet, enemyFleet, enemyForm, allyContact);
  const enemyStrikes = collectStrikes(enemyFleet, allyFleet, allyForm, enemyContact);
  // Wave 62 (audit62 A3): rocket barrage, one roll per eligible ship of ours per air-attack phase (only when the enemy strikes;
  // no draw for fleets without 274 on an eligible ship type)
  let aarbShips = null;
  if (enemyStrikes.length) {
    for (const s of allyFleet) {
      if (!isAlive(s)) continue;
      const rate = calcAarbRate(s);
      if (!(rate > 0)) continue;
      useStream(SK.AIR_AARB + skW, s);
      const ok = Math.random() < rate;
      if (ev) ev({ type: 'aarb', wave: airWave, ship: s, rate, success: ok });
      if (ok) (aarbShips || (aarbShips = new Set())).add(s);
    }
  }
  resolveStrikes(allyStrikes);
  resolveStrikes(enemyStrikes, aarbShips);

  return airState;
}

// --- ASW helpers ---
const OASW_TAIYOU_KAI_AND_KAGA_K2G_IDS = new Set([380, 529, 381, 536, 382, 889, 646]); // 大鹰/神鹰/云鹰 改·改二, 加贺改二护
// 铃谷/熊野航改二 only. Wave 62 (audit62 N1): unremodelled 大鷹 (526) / 神鷹 (534) / 雲鷹 (884) / 春日丸 (521) / 八幡丸 (522) follow the
// generic CVL rule (ww「対潜先制爆雷攻撃」軽空母行 lists only 鈴谷航改二・熊野航改二 as exceptions; en ASW OASW table the same). zh
// 先制对潜 lists 未改造的大鹰型 / 春日丸 as unable — losing value.
const OASW_CVL_EXCLUDED_IDS = new Set([508, 509]);
const OASW_HYUUGA_K2_ID = 554;
const OASW_FUSOU_CLASS_K2_IDS = new Set([411, 412, 748, 749]); // 扶桑改二/改二补, 山城改二/改二补
const OASW_YAMATO_SHINSHUU_IDS = new Set([916, 626]); // 大和改二重, 神州丸改
// 熊野丸 (943) / 熊野丸改 (948) (LHA; 945=第百一号輸送艦, 717=山汐丸改 were incorrect). wikiwiki「対潜先制爆雷攻撃」発動条件:
// 「熊野丸/改 | 100 | ソナー＋ 対潜値1以上の艦爆 / 対潜哨戒機 / 回転翼機」 (熊野丸 cannot carry large sonar / DB / rotorcraft, so in practice
// 熊野丸 needs a small sonar + ASW patrol plane).
const OASW_KUMANO_MARU_IDS = new Set([943, 948]);
const OASW_SURFACE_100_STYPES = new Set([STYPE.DD, STYPE.CL, STYPE.CLT, STYPE.CT, STYPE.AO]);
const S51J_IDS = new Set([326, 327]); // S-51J / S-51J改

// Abyssal Opening ASW (wikiwiki「対潜先制爆雷攻撃」対潜先制爆雷攻撃を行う敵一覧: 駆逐ハ級/ニ級後期型elite, 駆逐ラ級系統, 軽巡ツ級flagship,
// 軽巡ム級/ウ級, 軽母ヌ級改elite/flagship系統, 駆逐古姫, 深海千島棲姫, 駆逐林棲姫, 軽巡棲姫II, 米駆逐棲姫 ...): uses the KC3 `alwaysOASW`
// flag (data/enemy_flags.json). Mechanics follow kancolle-replay: surface ships need naked ASW > 0 (canASW), light carriers need an
// equipped ASW-capable TB/DB/rotorcraft/patrol plane (planes not required, matching the jp note that CVL OASW fires even when deplaned).
function canEnemyOASW(ship) {
  const f = ship.enemyFlags;
  if (!f || !f.alwaysOASW || f.canASW === false) return false;
  if (ship.stype === STYPE.CVL || ship.stype === STYPE.CV || ship.stype === STYPE.CVB) {
    return ship.equips.some((e) => e && (e.asw || 0) > 0 && (isTorpBomber(e) || isDiveBomber(e) || e.type2 === ETYPE.AUTOGYRO || e.type2 === ETYPE.ASW_PATROL));
  }
  return (ship.baseAsw || 0) > 0;
}

// Opening ASW eligibility. No damage-state restriction: none of the three wikis excludes taiha ships, and wikiwiki
// 「対潜先制爆雷攻撃」explicitly says 軽空母/護衛空母は、通常攻撃できない中大破や艦載機全滅の状態であっても発動する
// (the taiha 0.4 damage modifier still applies in doASWAttack).
function canOASW(ship) {
  if (!isAlive(ship)) return false;
  if (isAbyssal(ship)) return canEnemyOASW(ship);
  const totalAsw = ship.baseAsw + ship.eqAsw;
  const hasSonar = ship.equips.some(isSonar);
  const id = ship.masterId || 0;

  // 1. Unconditional OASW (五十铃改二, 龙田改二, Jervis改, Janus改, Samuel改/Mk.II, Fletcher级, 夕张改二丁)
  if (UNCONDITIONAL_OASW_IDS.has(id) || UNCONDITIONAL_OASW_NAME_RE.test(ship.name)) return true;

  // 2. DE (海防舰): 60+sonar OR 75+(base equip ASW >= 4)
  if (ship.stype === STYPE.DE) {
    if (totalAsw >= 60 && hasSonar) return true;
    const rawEqAsw = ship.equips.reduce((s, e) => s + (e.asw || 0), 0);
    if (totalAsw >= 75 && rawEqAsw >= 4) return true;
    return false;
  }

  // 3. Standard surface OASW: restricted to DD / CL / CLT / CT / AO (totalAsw >= 100 + sonar)
  if (OASW_SURFACE_100_STYPES.has(ship.stype)) {
    return totalAsw >= 100 && hasSonar;
  }

  // Helper for active (>0 plane) aircraft checks
  const hasActivePlane = (pred) => ship.equips.some((e, i) => (ship.planes[i] || 0) > 0 && pred(e));

  // CVL / escort-carrier OASW rows (4 and 5) check the equipped aircraft by slot capacity, not the current plane count: wikiwiki
  // 「対潜攻撃」「艦載機全滅の状態であっても発動」, zh 先制对潜「搭载总和不为0」(Wave 51). Day-shelling ASW still needs planes > 0.
  const hasSlotPlane = (pred) => ship.equips.some((e, i) => e && ((ship.maxPlanes && ship.maxPlanes[i]) || ship.planes[i] || 0) > 0 && pred(e));

  // 4. Taiyou-class Kai/K2 & Kaga K2G: any plane with ASW >= 1 (TB / DB / ASW Patrol / Autogyro)
  if (OASW_TAIYOU_KAI_AND_KAGA_K2G_IDS.has(id)) {
    return hasSlotPlane((e) => (e.asw || 0) >= 1 && (isTorpBomber(e) || isDiveBomber(e) || e.type2 === ETYPE.ASW_PATROL || e.type2 === ETYPE.AUTOGYRO));
  }

  // 5. Other CVLs (excl. Suzuya/Kumano Kou K2 = OASW_CVL_EXCLUDED_IDS; unremodeled Taiyou-class are ordinary CVLs here, Wave 62):
  //    - totalAsw >= 65 + active ASW>=7 TB/Patrol/Autogyro
  //    - totalAsw >= 50 + sonar + active ASW>=7 TB/Patrol/Autogyro
  //    - totalAsw >= 100 + sonar + active ASW>=1 TB/DB
  if (ship.stype === STYPE.CVL && !OASW_CVL_EXCLUDED_IDS.has(id)) {
    const hasAsw7Plane = hasSlotPlane((e) => (e.asw || 0) >= 7 && (isTorpBomber(e) || e.type2 === ETYPE.ASW_PATROL || e.type2 === ETYPE.AUTOGYRO));
    if (hasAsw7Plane && (totalAsw >= 65 || (totalAsw >= 50 && hasSonar))) return true;
    if (totalAsw >= 100 && hasSonar && hasSlotPlane((e) => (e.asw || 0) >= 1 && (isTorpBomber(e) || isDiveBomber(e)))) return true;
    return false;
  }

  // 6. Hyuuga K2: >=1 S-51J/Kai OR >=2 Autogyros (with planes > 0)
  if (id === OASW_HYUUGA_K2_ID) {
    if (hasActivePlane((e) => S51J_IDS.has(e.id))) return true;
    const autoCnt = ship.equips.filter((e, i) => (ship.planes[i] || 0) > 0 && e.type2 === ETYPE.AUTOGYRO).length;
    return autoCnt >= 2;
  }

  // 7. Fusou/Yamashiro K2: 100 + sonar + (active SPB/Autogyro OR any depth charge)
  if (OASW_FUSOU_CLASS_K2_IDS.has(id)) {
    return totalAsw >= 100 && hasSonar
      && (hasActivePlane((e) => isSeaplaneBomber(e) || e.type2 === ETYPE.AUTOGYRO)
        || ship.equips.some((e) => e.type2 === ETYPE.DEPTH_CHARGE));
  }

  // 8. Yamato K2J / Shinshuu Maru Kai / Kumano Maru: 100 + sonar + eligible ASW aircraft
  if (OASW_YAMATO_SHINSHUU_IDS.has(id)) {
    return totalAsw >= 100 && hasSonar && hasActivePlane((e) => isSeaplaneBomber(e) || e.type2 === ETYPE.AUTOGYRO);
  }
  if (OASW_KUMANO_MARU_IDS.has(id)) {
    return totalAsw >= 100 && hasSonar
      && hasActivePlane((e) => (e.asw || 0) >= 1 && (isDiveBomber(e) || e.type2 === ETYPE.AUTOGYRO || e.type2 === ETYPE.ASW_PATROL));
  }

  return false;
}

// Carrier-based ASW ship classes & aircraft whitelist (en.kancollewiki.net/Combat/Anti-Submarine_Warfare):
// Any CV/CVL/CVB/CAV/AV/BBV/AO/LHA with >=1 active (>0 plane) eligible ASW aircraft (TB/DB/SPB/Autogyro/ASW Patrol with asw>0)
// uses Carrier-style ASW constant 8. Damage counts sonar/DC/DCP + active TB/DB/SPB/rotorcraft/liaison ASW for EVERY attacker
// (isAswDamageAircraft), excluding Seaplane Recons/Radars/Fighters/Large Flying Boats.
const CARRIER_ASW_STYPES = new Set([
  STYPE.CV, STYPE.CVL, STYPE.CVB, STYPE.CAV, STYPE.AV, STYPE.BBV, STYPE.AO, STYPE.LHA, STYPE.AS, STYPE.AR,
]);
// Aircraft that make the attack an aircraft-type ASW attack (constant 8) when active — includes the Large Flying Boat, which is the
// ASW condition for 秋津洲 / 神威改母 / 日進 (wikiwiki「対潜攻撃」水母行: 水上爆撃機・回転翼機・対潜哨戒機・大型飛行艇・対潜値の付いた艦爆).
function isAswAircraft(e) {
  if (!e || (e.asw || 0) <= 0) return false;
  return isTorpBomber(e) || isDiveBomber(e) || isSeaplaneBomber(e)
    || e.type2 === ETYPE.AUTOGYRO || e.type2 === ETYPE.ASW_PATROL || e.type2 === ETYPE.FLYING_BOAT;
}
// Aircraft whose ASW stat counts in ASW DAMAGE (en「Anti-Submarine Warfare」: Torpedo Bombers, Dive Bombers, Seaplane Bombers,
// Rotorcraft, Liaison Aircraft; Large Flying Boats / Seaplane Recons / Fighters / Carrier Recons explicitly do NOT count;
// wikiwiki「戦闘について」計算時の注意: 水上偵察機、水上戦闘機、艦上戦闘機、飛行艇、電探、小口径主砲の対潜値は装備対潜として扱わない;
// zh.kcwiki same). The flying boat therefore remains an attack CONDITION (const 8) but adds no ASW damage.
function isAswDamageAircraft(e) {
  if (!e || (e.asw || 0) <= 0) return false;
  return isTorpBomber(e) || isDiveBomber(e) || isSeaplaneBomber(e)
    || e.type2 === ETYPE.AUTOGYRO || e.type2 === ETYPE.ASW_PATROL;
}
// ASW improvement bonus of aircraft (linear; en Improvement「Linear Bonus」ASW column, wikiwiki「改修工廠」対潜攻撃 column):
// TB 0.2★, DB (excl. fighter-bombers, but incl. 零式艦戦64型 KMX 447 / 熟練爆戦 487) 0.2★, rotorcraft 0.2★ (ASW<=10) / 0.3★ (ASW>=11),
// liaison / ASW patrol 0.2★ (ASW<=7) / 0.3★ (ASW>=8) (jp: 三式指揮連絡機(対潜) 0.2×★, 三式指揮連絡機改 0.3×★).
function calcAswAircraftImprov(e) {
  const lv = e.lv || 0;
  if (lv <= 0) return 0;
  if (isTorpBomber(e)) return 0.2 * lv;
  if (isDiveBomber(e)) return (!FIGHTER_BOMBER_IDS.has(e.id) || e.id === 447 || e.id === 487) ? 0.2 * lv : 0;
  if (e.type2 === ETYPE.AUTOGYRO) return ((e.asw || 0) >= 11 ? 0.3 : 0.2) * lv;
  if (e.type2 === ETYPE.ASW_PATROL) return ((e.asw || 0) >= 8 ? 0.3 : 0.2) * lv;
  return 0;
}

// wikiwiki「対潜攻撃」砲撃戦行動表 (special-case ship rows):
// 補給艦 rows: 速吸改 / しまね丸(改) / 山汐丸(改) use aircraft effect (const 8) in DAY when an ASW aircraft is equipped,
// otherwise (and at night) depth-charge effect; every other AO uses depth-charge effect. AO with naked ASW 0 cannot attack (神威).
const AO_AIR_ASW_IDS = new Set([352, 900, 717, 1003, 1008]);
// 迅鯨改 / 長鯨改 / 平安丸改 / 朝日改 / 明石改 + 二式12cm迫撃砲改(集中配備): day & night ASW (depth-charge effect)
const MORTAR_ASW_IDS = new Set([639, 640, 949, 958, 187]);
const MORTAR_ASW_EQ_IDS = new Set([346, 347]);
// 第百一号輸送艦(改) + 爆雷: day & night ASW; 日枝丸(改): day & night ASW with no equipment requirement
const TRANSPORT_101_IDS = new Set([945, 727]);
// Wave 62 (audit62 D3): 第百一号輸送艦 / 改 attack installations first (ww「第百一号輸送艦」「陸上型を優先的に攻撃する特性を持つ。また
// Nelson Touch等の特殊砲撃参加時でも陸上型を優先して攻撃する」): while a live enemy installation exists the target pool is the
// installations only — day shelling (after the existing submarine priority; which of the two comes first is "?"), her shot in
// a ship special attack, and night attacks "?".
const prefersInstallations = (s) => !!s && !isAbyssal(s) && TRANSPORT_101_IDS.has(s.masterId || 0);
const HIEMARU_IDS = new Set([1065, 1070]);
// 熊野丸(改): the only LHA for which an ASW Patrol aircraft satisfies the ASW condition (「熊野丸/改を除き対潜攻撃条件にはならない」)
const KUMANO_MARU_IDS = new Set([943, 948]);
// 水母・揚陸・航巡・航戦・潜水母艦・工作艦 (default rows): day ASW only with an active SPB / autogyro / flying boat /
// ASW-capable DB (ASW Patrol only for 熊野丸); these ship types never attack submarines at night.
const AIR_ASW_GROUP_STYPES = new Set([STYPE.AV, STYPE.LHA, STYPE.CAV, STYPE.BBV, STYPE.AS, STYPE.AR]);

const hasDepthCharge = (ship) => ship.equips.some((e) => e && e.type2 === ETYPE.DEPTH_CHARGE);
const hasAswMortar = (ship) => ship.equips.some((e) => e && MORTAR_ASW_EQ_IDS.has(e.id));
function hasGroupAswPlane(ship) {
  const patrolOk = KUMANO_MARU_IDS.has(ship.masterId || 0);
  return ship.equips.some((e, i) => {
    if (!e || (ship.planes[i] || 0) <= 0) return false;
    if (isSeaplaneBomber(e) || e.type2 === ETYPE.AUTOGYRO || e.type2 === ETYPE.FLYING_BOAT) return true;
    if (isDiveBomber(e)) return (e.asw || 0) > 0;
    if (e.type2 === ETYPE.ASW_PATROL) return patrolOk;
    return false;
  });
}
// Ships whose submarine attack is a depth-charge attack in both day & night (wiki special rows)
function isDcStyleAswShip(ship) {
  const id = ship.masterId || 0;
  if (ship.stype === STYPE.AO) return (ship.baseAsw || 0) > 0;
  if (HIEMARU_IDS.has(id)) return true;
  if (TRANSPORT_101_IDS.has(id)) return hasDepthCharge(ship);
  if (MORTAR_ASW_IDS.has(id)) return hasAswMortar(ship);
  if (OASW_FUSOU_CLASS_K2_IDS.has(id)) return hasDepthCharge(ship);
  return false;
}

// wikiwiki「対潜攻撃」軽空母行: 中破未満 and an active (>0 plane) TB/DB with ASW>=1; footnote *5 / en [1]: a 0-ASW TB/DB
// also works when paired with an active Rotorcraft / ASW Patrol. Rotorcraft / ASW Patrol ALONE do not satisfy the condition.
function hasCvlAswPlanes(ship) {
  let attackerAsw = false, attackerZero = false, support = false;
  ship.equips.forEach((e, i) => {
    if (!e || (ship.planes[i] || 0) <= 0) return;
    if (isTorpBomber(e) || isDiveBomber(e)) {
      if ((e.asw || 0) > 0) attackerAsw = true; else attackerZero = true;
    } else if (e.type2 === ETYPE.AUTOGYRO || e.type2 === ETYPE.ASW_PATROL) {
      support = true;
    }
  });
  return attackerAsw || (attackerZero && support);
}
const HIRYUU_K3_ID = 1031;
// 鈴谷航改二 / 熊野航改二: day shelling prefers surface targets while any surface ship is alive; ASW only when none remain
const SURFACE_FIRST_CVL_IDS = new Set([508, 509]);
// 大鷹改二 / 神鷹改二 / 雲鷹改二 / 加賀改二護 night row (Class I night carriers): when Night Air Attack conditions are NOT met
// (no NOAP/night plane, or chuuha) they attack submarines regardless of equipment (爆雷投下, const 13); see runNightBattle.
const ESCORT_NIGHT_ASW_IDS = new Set([529, 536, 889, 646]);

// Per wiki: Taiha surface ships MUST still attack submarines (forced ASW at 0.4x); only sunk ships or chuuha+ CVLs cannot
// - DE/DD/CL/CLT/CT: only with naked ASW > 0 (all three wikis: 素の対潜値が0の場合は対潜攻撃不可 — Lv1 大淀, Norge, Thonburi, 朝日 ...).
// - Abyssals: KC3 canASW=false (軽母ヌ級 1510 / ヌ級elite 1523; wikiwiki「軽母ヌ級」elite までは対潜攻撃を行わず) never attack subs.
function canAttackSub(ship) {
  if (!isAlive(ship)) return false;
  if (ship.isEnemy && ship.enemyFlags && ship.enemyFlags.canASW === false) return false;
  if ([STYPE.DE, STYPE.DD, STYPE.CL, STYPE.CLT, STYPE.CT].includes(ship.stype)) return ship.baseAswKnown === false || (ship.baseAsw || 0) > 0;
  if ((ship.stype === STYPE.CVL || ship.masterId === 646) && !isChuuhaOrWorse(ship)) {
    return hasCvlAswPlanes(ship);
  }
  // 飛龍改三 (1031): day ASW when not chuuha with an active bomber (DB / TB / jet bomber) AND an active rotorcraft / liaison
  // (type 25 / 26) plane (en Anti-Submarine_Warfare_Shelling_Conditions; wikiwiki 飛龍改三); never at night (not in
  // canAttackSubAtNight's rows).
  if (!isAbyssal(ship) && ship.masterId === HIRYUU_K3_ID) {
    if (isChuuhaOrWorse(ship)) return false;
    const active = (pred) => ship.equips.some((e, i) => e && (ship.planes[i] || 0) > 0 && pred(e));
    return active((e) => isTorpBomber(e) || isDiveBomber(e))
      && active((e) => e.type2 === ETYPE.AUTOGYRO || e.type2 === ETYPE.ASW_PATROL);
  }
  if (isDcStyleAswShip(ship)) return true;
  if (AIR_ASW_GROUP_STYPES.has(ship.stype) && hasGroupAswPlane(ship)) return true;
  if (isHeavyAswCapable(ship)) return true;
  return false;
}
// Wave 62 (audit62 D2): 重巡 / 戦艦 / 巡洋戦艦 / 超弩級 (CA / BB / FBB / XBB) with a NAKED ASW > 0 attack submarines with the depth-charge
// effect (const 13): ww「対潜攻撃」砲撃戦行動表 *8「大和改二重の状態で海防艦改修により対潜値を得たのちに大和改二に改造した場合」(the
// 大和改二 exception), ww「大和改二」「改二重で対潜改修を行って改二に戻すと、対潜攻撃を行うようになる」— the rule is the naked ASW, so it
// is applied to every player ship of these types (only 大和改二 911 can have one today). Night: also "?" (canAttackSubAtNight).
// NOTE: baseAsw comes from the port panel (portLoader: panel − equipment − visible bonus), so an ASW-modernised 大和改二 has
// baseAsw > 0 while a plain one has 0; a hand-written definition with a wrong baseAsw / asw would switch this on.
function isHeavyAswCapable(ship) {
  return !isAbyssal(ship) && (ship.stype === STYPE.CA || ship.stype === STYPE.BB || ship.stype === STYPE.FBB || ship.stype === STYPE.XBB)
    && (ship.baseAsw || 0) > 0;
}

// wikiwiki「対潜攻撃」: 水母・揚陸・航巡・航戦・潜水母艦・工作艦 (default rows)「夜戦では潜水艦に攻撃しない」;
// DE/DD/CL/CLT/CT and the depth-charge-style special rows (AO, 扶桑/山城改二+爆雷, 第百一号+爆雷, 迫撃砲 AS/AR, 日枝丸) do.
function canAttackSubAtNight(ship) {
  if (!isAlive(ship)) return false;
  if (!isAbyssal(ship) && ESCORT_NIGHT_ASW_IDS.has(ship.masterId || 0)) return true;
  if (!canAttackSub(ship)) return false;
  if ([STYPE.DE, STYPE.DD, STYPE.CL, STYPE.CLT, STYPE.CT].includes(ship.stype)) return true;
  if (isHeavyAswCapable(ship)) return true; // Wave 62 (audit62 D2): night too "?" (depth-charge effect)
  return isDcStyleAswShip(ship);
}

function doASWAttack(atk, target, atkFleetLen, defFleetLen, atkForm, defForm, engMod, ev = null, phase = 'oasw') {
  // ASW accuracy: ignores equip acc; adds 2 * small sonar ASW + 1.3 * sqrt(lv) for sonar & DCP/eligible DC (excl. 226/227/488 per en Improvement)
  let aswAccBonus = 0;
  for (const e of atk.equips) {
    if (e.type2 === ETYPE.SONAR) {
      aswAccBonus += 2 * (e.asw || 0) + 1.3 * Math.sqrt(e.lv || 0);
    } else if (e.type2 === ETYPE.LARGE_SONAR || (e.type2 === ETYPE.DEPTH_CHARGE && !NO_SHELL_ASW_IMPROV_DC_IDS.has(e.id))) {
      aswAccBonus += 1.3 * Math.sqrt(e.lv || 0);
    }
  }
  const vanguardDefHitMult = getVanguardHitMult(target, defFleetLen, defForm);
  let aswFormAcc = getEffectiveFormAcc(atkForm, defForm, atkForm.aswAcc);
  // Vanguard attacker ASW accuracy: main ships 1.0, guard ships 1.1 — all three sites agree (wikiwiki「命中と回避について」命中項(対潜)
  // 警戒(主力艦) = 1.0 / 警戒(警戒艦) = 1.1, zh.kcwiki 警戒阵[主力舰] 1.0 / [警戒舰] 1.1, en Vanguard (Top) 1.0 / (Bottom) 1.1);
  // the 1.1 is not cancelled by an echelon defender (jp *83).
  if (atkForm.isVanguard) aswFormAcc = isVanguardMain(atk.slotPos, atkFleetLen) ? 1.0 : 1.1;
  // (Wave 62: the aircraft / depth-charge effect is decided before the hit roll — no random draw — for the proficiency terms below)
  const hasActiveAswAir = atk.equips.some((e, i) => (atk.planes[i] || 0) > 0 && isAswAircraft(e));
  // isAirASW only selects the constant (8 aircraft effect / 13 depth-charge effect). Equipment ASW counted in damage is the same
  // list for both effects (en「Anti-Submarine Warfare」"Only the following equipment count": sonars, depth charges, TB, DB, SPB,
  // rotorcraft, liaison aircraft; wikiwiki「戦闘について」対潜攻撃: 装備対潜 excludes only 水偵・水戦・艦戦・飛行艇・電探・小口径主砲),
  // so e.g. a DD's rotorcraft or a plain AO's TB adds its ASW even in a depth-charge attack.
  let isAirASW = CARRIER_ASW_STYPES.has(atk.stype) && hasActiveAswAir;
  // Depth-charge-effect rows (wikiwiki「対潜攻撃」) use const 13 (their active ASW aircraft still add equipment ASW, see below):
  // - non-special AO (any phase); every depth-charge-style row at night (AO, 扶桑/山城改二+爆雷, 第百一号, 迫撃砲 AS/AR, 日枝丸)
  // - 迫撃砲 AS/AR rows in day as well (row says 爆雷投下エフェクト regardless of carried aircraft); AS/AR without a group ASW plane
  const atkId = atk.masterId || 0;
  if (isAirASW && atk.stype === STYPE.AO && !AO_AIR_ASW_IDS.has(atkId)) isAirASW = false;
  if (isAirASW && phase === 'night' && (isDcStyleAswShip(atk) || ESCORT_NIGHT_ASW_IDS.has(atkId) || atkId === 707)) isAirASW = false; // 707 Gambier Bay Mk.II night ASW = 爆雷エフェクト
  if (isAirASW && MORTAR_ASW_IDS.has(atkId) && hasAswMortar(atk)) isAirASW = false;
  if (isAirASW && (atk.stype === STYPE.AS || atk.stype === STYPE.AR) && !hasGroupAswPlane(atk)) isAirASW = false;
  const typeConst = isAirASW ? 8 : 13;
  // Wave 62 (audit62 A4 / N2): plane proficiency on the shelling-phase AIRCRAFT ASW attack of our ships (ww「艦載機熟練度」
  // 「航空戦・砲撃戦(空母式タイプ)・艦載機を使った対潜攻撃では…クリティカルヒット発生時の攻撃威力が強化」「先制対潜では威力・命中は上昇しない」,
  // 「爆雷エフェクトが出る対潜攻撃の威力は上昇しない」, 速吸改 exception「艦載機を使った対潜攻撃でも熟練度クリティカル補正が適用されない」;
  // zh 飞机熟练度 same): the same per-ship terms as the airstrike / carrier shelling (calcCarrierProfBonuses) — crit damage
  // floor(P × 1.5 × profCritDmgMult) (confirmed); crit rate + profCritRate and accuracy + profAcc "?" (ww 艦載機熟練度 / zh say the
  // proficiency raises them, ww「命中と回避について」's ASW accuracy formula does not list them). Not for OASW, night ASW, the
  // depth-charge-effect (const 13) attacks, 352 速吸改 (ww) or 646 加賀改二護 (audit62 verifier).
  const aswProf = (phase === 'shell' && isAirASW && !atk.isEnemy && atkId !== 352 && atkId !== 646) ? calcCarrierProfBonuses(atk, null) : null;
  const { hit, crit, hitRatePct, critRatePct } = calcHitAndCrit(atk, target, 80, aswFormAcc, defForm.aswEva || defForm.shellEva, {
    isASW: true,
    aswAccBonus,
    vanguardDefHitMult,
    critCoeff: 1.1,
    evaPostMult: defForm.aswEvaPost || 1.0,
    profAcc: aswProf ? aswProf.profAcc : 0,
    profCritRate: aswProf ? aswProf.profCritRate : 0,
  });
  if (!hit) {
    if (ev) ev({ type: 'attack', phase, cat: 'asw', attacker: atk, defender: target, hit: false, crit: false, isScratch: false, isSpecial: false, hitRatePct, critRatePct, rawDamage: 0, dealt: 0 });
    return;
  }
  let hasSmallSonar = false, hasLargeSonar = false, hasDCP = false, hasDC = false, hasMortar = false, eqAsw = 0, improv = 0;
  let armorReduction = 0;
  // Sonar / depth-charge improvement adds 1.0 × √★ to ASW power (en Improvement ASW column 1; wikiwiki「対潜攻撃」
  // 「ソナーと（広義の）爆雷の改修値は、基本攻撃力に√★が加算される」). The「2/3√★」entry in the wikiwiki「改修工廠」table is the same
  // bonus expressed in EQUIPMENT-ASW units (the page itself explains: 改修で付く対潜値には1.5倍補正がかからない → 実質的に装備別補正値
  // 0.666…, ★+3 ≈ 装備対潜+1); expressed as attack power it is √★, so no change is made here.
  for (let i = 0; i < atk.equips.length; i++) {
    const e = atk.equips[i];
    const asw = e.asw || 0;
    if (e.type2 === ETYPE.SONAR) { hasSmallSonar = true; eqAsw += asw; improv += Math.sqrt(e.lv || 0); }
    else if (e.type2 === ETYPE.LARGE_SONAR) { hasLargeSonar = true; eqAsw += asw; improv += Math.sqrt(e.lv || 0); }
    else if (e.type2 === ETYPE.DEPTH_CHARGE) {
      if (PURE_DC_IDS.has(e.id)) {
        // zh.kcwiki「防御力计算」: each armor-penetrating DC reduces enemy armor by sqrt(asw - 2) + (DE ? 1 : 0)
        armorReduction += Math.sqrt(Math.max(0, asw - 2)) + (atk.stype === STYPE.DE ? 1 : 0);
      }
      // ASW Synergy classification (en wiki): separate from armor penetration!
      // 377 (RUR-4A) & 472 (Mk.32) are DCP; 346/347 (Mortars) are neither DC nor DCP.
      if (ASW_SYNERGY_DC_IDS.has(e.id)) hasDC = true;
      else if (ASW_SYNERGY_DCP_IDS.has(e.id)) hasDCP = true;
      else if (MORTAR_ASW_EQ_IDS.has(e.id)) hasMortar = true;
      eqAsw += asw; improv += Math.sqrt(e.lv || 0);
    } else if ((atk.planes[i] || 0) > 0 && isAswDamageAircraft(e)) {
      // Aircraft count only while they still have planes; linear ASW improvement per en/jp (calcAswAircraftImprov)
      eqAsw += asw;
      improv += calcAswAircraftImprov(e);
    }
  }
  let syn = 1.0;
  if (hasSmallSonar && hasDCP && hasDC) syn = 1.4375;
  else if (hasLargeSonar && hasDCP && hasDC) syn = 1.265;
  else if ((hasSmallSonar || hasLargeSonar) && hasDCP) syn = 1.15;
  else if ((hasSmallSonar || hasLargeSonar) && hasDC) syn = 1.15;
  else if ((hasSmallSonar || hasLargeSonar) && hasMortar) syn = 1.15; // old set only (ja 対潜攻撃 / zh 反潜三件套; Wave 51)
  else if (hasDCP && hasDC) syn = 1.10;

  let formAsw = atkForm.asw;
  if (atkForm.isVanguard) {
    formAsw = isVanguardMain(atk.slotPos, atkFleetLen) ? 1.0 : 0.6;
  }

  const d = dmgState(atk);
  const dmgMod = d === 2 ? 0.7 : d === 3 ? 0.4 : 1.0;
  // Visible equipment ASW bonus (蓝字对潜) counts inside 1.5 * (eqAsw + bonusAsw) per zh.kcwiki / wikiwiki「対潜攻撃」
  const effectiveEqAsw = eqAsw + (atk.bonusAsw || 0);
  let power = (2 * Math.sqrt(Math.max(0, atk.baseAsw)) + 1.5 * effectiveEqAsw + improv + typeConst) * syn * formAsw * engMod * dmgMod;
  power = applyCap(power, CAPS.ASW);
  // Wave 61d: same post-cap rounding as shelling / torpedo (floor, crit floor(P x 1.5)); the ASW path had the torpedo phase's
  // missing floor (by analogy with the KCNav-verified torpedo fix and the general post-cap formula; no ASW sample in 5-6 Z / G)
  let finalPow = Math.floor(power);
  const critProf = aswProf ? aswProf.profCritDmgMult : 1; // Wave 62 (audit62 A4)
  if (crit) finalPow = Math.floor(finalPow * 1.5 * critProf);
  const dmgOut = ev ? { raw: 0, dealt: 0 } : null;
  applyDamage(target, finalPow, atk.ammoPct, true, atk, armorReduction, dmgOut);
  if (ev) ev({ type: 'attack', phase, cat: 'asw', attacker: atk, defender: target, hit: true, crit, isScratch: false, isSpecial: false, hitRatePct, critRatePct, rawDamage: dmgOut.raw, dealt: dmgOut.dealt });
}

// --- Torpedo Phase (Opening & Closing) ---
function runTorpedoPhase(allyFleet, enemyFleet, allyForm, enemyForm, engMod, isOpening, ev = null, useEmpirical = true) {
  const phase = isOpening ? 'otorp' : 'ctorp';
  const skT = isOpening ? 0 : SK.TORP_CLOSING;
  if (ev) ev({ type: 'phase', phase });
  const resolveSide = (attackers, defenders, defForm) => {
    // Opening & closing torpedoes cannot target submarines OR installations (wikiwiki「対地攻撃」)
    const targets = defenders.filter((d) => isAlive(d) && !isSub(d) && !d.isInstallation);
    if (!targets.length) return [];
    const actions = [];
    for (const s of attackers) {
      if (!isAlive(s)) continue;
      const d = dmgState(s);
      if (isOpening) {
        // Only elite / flagship / princess / oni / late-model abyssal subs can fire opening torpedoes (check api_yomi & name).
        // KC3 canOpTorp overrides take precedence (data/enemy_flags.json): false for 潜水カ級/ヨ級/ソ級 normal and 潜水棲姫
        // (wikiwiki「潜水棲姫」: 開幕雷撃を行わない — the 姫 name regex alone would wrongly allow it); true for surface abyssals
        // that fire opening torpedoes without a midget sub (駆逐ラ級, 米駆逐棲姫, 集積地棲姫III-壊 ...).
        const opFlag = s.isEnemy && s.enemyFlags ? s.enemyFlags.canOpTorp : undefined;
        const enemySubCanOpen = isAbyssal(s) && isSub(s) && (/elite|flagship/i.test(s.yomi || '') || /elite|flagship|姫|鬼|棲|後期/i.test(s.name || ''));
        const allySubCanOpen = !isAbyssal(s) && isSub(s) && s.lv >= 10;
        const canOpen = opFlag === false ? false
          : (opFlag === true || enemySubCanOpen || allySubCanOpen || s.equips.some((e) => e.type2 === ETYPE.MIDGET_SUB));
        if (!canOpen) continue;
        // Taiha still fires opening torp with 0 power (scratch damage only)
        const dmgMod = d >= 3 ? 0.0 : d === 2 ? 0.8 : 1.0;
        useStream(SK.TORP_TARGET + skT, s);
        const target = pickTarget(targets, defForm, defenders.length);
        actions.push({ atk: s, target, dmgMod });
      } else {
        // Closing torpedo requires NOT chuuha/taiha AND naked baseTorp > 0
        if (d >= 2) continue;
        if (s.baseTorp <= 0) continue;
        useStream(SK.TORP_TARGET + skT, s);
        const target = pickTarget(targets, defForm, defenders.length);
        actions.push({ atk: s, target, dmgMod: 1.0 });
      }
    }
    return actions;
  };

  const allyActions = resolveSide(allyFleet, enemyFleet, enemyForm);
  // Enemy combined fleet (wave L2): only CFX.torpShooters fire (closing torpedo: the escort), targets stay the whole fleet.
  const enemyActions = resolveSide((CFX !== null && CFX.torpShooters) ? CFX.torpShooters : enemyFleet, allyFleet, allyForm);

  // Single vs Combined torpedo Mod_CF +10 both sides (en Damage Calculations); base accuracy ally 50 / enemy 85 "?" (en Accuracy).
  const cfTorp = CFX !== null && CFX.torp === true;
  const exec = (actions, atkFleetLen, defFleetLen, atkForm, defForm) => {
    for (const { atk, target, dmgMod } of actions) {
      useStream(SK.TORP + skT, atk);
      // Targets are locked at phase start (simultaneous fire); a target already sunk by an earlier torpedo of this phase is flagged
      // so telemetry can drop the zero-damage "hit" (the shot itself is still resolved to keep the RNG stream unchanged).
      const targetAlreadyDead = !isAlive(target);
      let improvPow = 0, improvAcc = 0;
      for (const e of atk.equips) {
        const lv = e.lv || 0;
        if (lv <= 0) continue;
        if (e.type2 === ETYPE.TORPEDO) {
          improvPow += 1.2 * Math.sqrt(lv);
          improvAcc += 2.0 * Math.sqrt(lv);
        } else if (e.type2 === ETYPE.SS_TORP) {
          // Submarine torpedo improvement is linear 0.2*★ for power (wikiwiki「改修工廠」; no 2*sqrt(★) torp acc per en Improvement)
          improvPow += 0.2 * lv;
        } else if (e.type2 === ETYPE.AA_GUN) {
          improvPow += 1.2 * Math.sqrt(lv);
          improvAcc += 2.0 * Math.sqrt(lv);
        }
      }
      let power = (atk.baseTorp + atk.eqTorp + improvPow + 5 + (cfTorp ? CF_BATTLE.pow.torp : 0)) * atkForm.torp * engMod * dmgMod;
      power = applyCap(power, CAPS.TORPEDO);

      let formTorpAcc = atkForm.torpAcc;
      if (atkForm.isVanguard) {
        formTorpAcc = isVanguardMain(atk.slotPos, atkFleetLen) ? 0.7 : 0.9;
        // wikiwiki「命中と回避について」/ en Modformation: Vanguard vs DD (incl. PT Imps, stype DD) x1.2 (0.84 / 1.08)
        if (target.stype === STYPE.DD) formTorpAcc *= 1.2;
      } else if (useEmpirical && isAbyssal(atk) && isSub(atk) && atkForm.id === 4) {
        // Local empirical calibration from data/empirical_calibration.json (NOT wiki; toggle off with --no-empirical)
        // Scoped to enemy SUBMARINE torpedoes (opening + closing) in Echelon formation: the closing-phase sub shots show the
        // same under-prediction (n=18: real 66.7% vs wiki 39.7% vs calibrated 66.3%). Surface closing torps / ally echelon unaffected.
        const empAcc = getEmpiricalEnemyEchelonTorpAcc();
        if (empAcc != null) formTorpAcc = empAcc;
      }
      const vanguardDefHitMult = getVanguardHitMult(target, defFleetLen, defForm, true);

      const torpBaseAcc = cfTorp ? (atk.isEnemy ? CF_BATTLE.acc.torpEnemy : CF_BATTLE.acc.torpAlly) : 85;
      const { hit, crit, hitRatePct, critRatePct } = calcHitAndCrit(atk, target, torpBaseAcc, formTorpAcc, defForm.torpEva, {
        defFormId: defForm.id,
        isTorp: true,
        torpPower: power,
        innateTorpAcc: getAbyssalTorpAccBonus(atk, useEmpirical),
        improvAcc,
        vanguardDefHitMult,
        critCoeff: 1.5,
      });
      if (!hit) {
        if (ev) ev({ type: 'attack', phase, cat: 'torp', attacker: atk, defender: target, hit: false, crit: false, isScratch: false, isSpecial: false, hitRatePct, critRatePct, rawDamage: 0, dealt: 0, targetAlreadyDead });
        continue;
      }
      // PT boats: 0.3P + √P + 10, no equipment modifier (zh 伤害计算 §对PT补正 雷击)
      // Wave 61d: the post-cap power is floored (as shelling / night already do) and a crit floors again after x1.5. Before, a
      // non-crit torpedo kept the fraction from 1.2√★ / the 0.8 / 1.2 / 0.6 modifiers (e.g. 80.64 instead of 80) and a crit was
      // floor(P) x 1.5 unfloored: KCNav 5-6 Z / G torpedo hits (5845, data/kcnav/5-6_validation.json) fit s = 0.997 before, 1.000
      // after in every split (open / closing, ★, engagement, formation, 中破, above the cap), log-likelihood +399 (G) / +82 (Z).
      // Wave 62 (audit62 N4): vs PT X = floor(cap) × historical bonus, A = 0.3X + √X + 10, crit last (ww「PT小鬼群」雷撃戦)
      const ptT = isPtBoat(target);
      let finalPow = ptT ? calcPtPower(Math.floor(power) * histMultOf(atk), atk, 'torp') : Math.floor(power);
      if (crit) finalPow = Math.floor(finalPow * 1.5);
      const dmgOut = ev ? { raw: 0, dealt: 0 } : null;
      applyDamage(target, finalPow, atk.ammoPct, true, atk, 0, dmgOut, ptT);
      if (ev) ev({ type: 'attack', phase, cat: 'torp', attacker: atk, defender: target, hit: true, crit, isScratch: false, isSpecial: false, hitRatePct, critRatePct, rawDamage: dmgOut.raw, dealt: dmgOut.dealt, targetAlreadyDead });
    }
  };

  exec(allyActions, allyFleet.length, enemyFleet.length, allyForm, enemyForm);
  exec(enemyActions, enemyFleet.length, allyFleet.length, enemyForm, allyForm);
}

// --- Anti-Installation Helpers (wikiwiki.jp「対地攻撃」 / en.kancollewiki.net「Combat/Anti-Installation」) ---
const hasAmpTank = (ship) => ship.equips.some((e) => e.type2 === ETYPE.AMP_TANK || AMP_TANK_IDS.has(e.id));

// Carriers CAN target installations during day shelling if they have >=1 active (planes > 0) anti-installation DB,
// OR if they carry NO active non-anti-installation DB and NO active jet fighter-bomber (en wiki Combat/Anti-Installation).
function canCarrierAttackInstallation(ship) {
  if (!isCarrierStyleShelling(ship)) return true; // Wave 62 (audit62 D1): carrier-style 速吸改 / 山汐丸改 / しまね丸改 too
  let hasActiveAiDb = false;
  let hasActiveBlockingDbOrJet = false;
  for (let i = 0; i < ship.equips.length; i++) {
    const e = ship.equips[i];
    if (!e || (ship.planes[i] || 0) <= 0) continue;
    if (e.type2 === ETYPE.DIVE_BOMBER && ANTI_INSTALL_DB_IDS.has(e.id)) {
      hasActiveAiDb = true;
    } else if (e.type2 === ETYPE.DIVE_BOMBER || e.type2 === ETYPE.JET_FIGHTER_BOMBER) {
      hasActiveBlockingDbOrJet = true;
    }
  }
  if (hasActiveAiDb) return true;
  return !hasActiveBlockingDbOrJet;
}

// Hard-skinned A1 columns (en「Combat/Anti-Installation」Table A1, [single, additional multiplier when >= 2]).
const HARD_INSTALL_A1 = {
  island:        { t3: 1.75, ap: 1.0,  wg: [1.4, 1.5], r4: [1.3, 1.65], mortar: [1.2, 1.4],  db: [1.4, 1.75], spb: 1.0, a: 1.8, b: 1.15, c: [1.2, 1.4], d: 1.8, e: [1.3, 1.1], f: [2.4, 1.35] },
  pillbox:       { t3: 1.0,  ap: 1.85, wg: [1.6, 1.7], r4: [1.5, 1.8],  mortar: [1.3, 1.5],  db: [1.5, 2.0],  spb: 1.5, a: 1.8, b: 1.15, c: [1.5, 1.4], d: 2.0, e: [1.3, 1.2], f: [2.4, 1.35] },
  harbourSummer: { t3: 1.75, ap: 1.3,  wg: [1.4, 1.2], r4: [1.25, 1.4], mortar: [1.1, 1.15], db: [1.3, 1.2],  spb: 1.3, a: 1.7, b: 1.2,  c: [1.6, 1.5], d: 2.0, e: [1.5, 1.1], f: [2.8, 1.5] },
};
HARD_INSTALL_A1.northern = HARD_INSTALL_A1.island;
// Pre-cap anti-installation attack power modifiers: Power = (basePower + subBonus) * A1 * A2 * A3 + B1 + B2 + B3
// Verified item-by-item against en.kancollewiki.net/Combat/Anti-Installation (Table A1, A2/B2, A3/B3, Equipment Performance).
// Subtypes come from KC3 installtype (data/enemy_flags.json): soft (港湾棲姫, 北方棲姫, 飛行場姫 ...), depot (集積地棲姫, soft pre-cap;
// post-cap bonuses not implemented), pillbox (砲台小鬼/トーチカ), island (離島棲姫/中枢棲姫), northern (北端上陸姫), harbourSummer (港湾夏姫).
// A2/B2 (landing-craft composite), A3/B3 (armored boat synergy) and B1 (flat rockets/mortars) are target-independent on en.
// Army land units against installations: ARMY_UNIT_PRECAP (constants.js) -- the observed hard-target set if listed, otherwise
// base x the per-copy factors; 1 when the attacker carries none.
function armyUnitPreCapMult(atk, installType) {
  const ids = [];
  for (const e of atk.equips || []) if (e && ARMY_UNIT_PRECAP.perCopy[e.id] != null) ids.push(e.id);
  if (!ids.length) return 1;
  ids.sort((a, b) => a - b);
  const hard = ARMY_UNIT_PRECAP.hard[ids.join(',')];
  if (hard && hard[installType] != null) return hard[installType];
  return ids.reduce((m, id) => m * ARMY_UNIT_PRECAP.perCopy[id], ARMY_UNIT_PRECAP.base);
}

function applyAntiInstallPreCap(basePower, atk, target, isNight = false) {
  if (!target || !target.isInstallation) return basePower;
  const installType = target.installType || 'soft';
  let p = basePower;

  // Ship-type pre-cap bonus: submarines gain +30 base power vs installations (wikiwiki「対地攻撃」)
  if (isSub(atk)) p += 30;

  let t3Cnt = 0, apCnt = 0, dbCnt = 0;
  let wgCnt = 0;
  let r4NormCnt = 0, r4ConcCnt = 0;
  let m2NormCnt = 0, m2ConcCnt = 0;
  let hasSpbOrSpf = false;

  // A1 Landing Craft / Amphibious Vehicle counters & improvement sums
  let dlcCnt = 0, dlcLvSum = 0;
  let katsuCnt = 0, katsuLvSum = 0;
  let kamiCnt = 0, kamiLvSum = 0;
  let bCnt = 0, c1Cnt = 0, c1StarExtraCnt = 0, c2Cnt = 0, c3Cnt = 0, dCnt = 0;
  let abCnt = 0, armCnt = 0, katsuKaiCnt = 0;
  let abSynG1 = 0, abSynG2 = 0;

  // A2/B2 flags
  let hasA201 = false, hasA202 = false, hasA203 = false, hasA204 = false;
  let hasA205 = false, hasA206 = false, hasA207 = false, hasA214 = false, hasA215 = false;

  const dbPlanes = atk.planes || atk.slotPlanes || null; // (§92: the DB column counts bomber slots that still have planes)
  let eqIdx = -1;
  for (const e of atk.equips) {
    eqIdx++;
    if (!e) continue;
    const id = e.id;
    const lv = e.lv || 0;
    if (e.type2 === ETYPE.AP_SHELL) apCnt++;
    // (§92 KCNav check 2026-12-17: the hard-skin DB column counts only dive-bomber slots that still have planes. Carriers whose
    //  only DBs cannot attack installations hit them (only once that slot is probably shot to 0 -- the targeting rule
    //  canCarrierAttackInstallation is confirmed) and fit without the column: 84 / 87 hits consistent without, 57 / 87 with.
    //  'Only anti-installation DBs' fits as well; the planes rule changes only the cases the data reaches.)
    if (e.type2 === ETYPE.DIVE_BOMBER && (!dbPlanes || (dbPlanes[eqIdx] || 0) > 0)) dbCnt++;
    if (e.type2 === ETYPE.TYPE3_SHELL) t3Cnt++;
    else if (id === WG42_ID) wgCnt++;
    else if (id === TYPE4_ROCKET_ID) r4NormCnt++;
    else if (id === TYPE4_ROCKET_CONC_ID) r4ConcCnt++;
    else if (id === MORTAR_ID) m2NormCnt++;
    else if (id === MORTAR_CONC_ID) m2ConcCnt++;
    else if (e.type2 === ETYPE.SEAPLANE_BOMBER || e.type2 === ETYPE.SEAPLANE_FIGHTER) hasSpbOrSpf = true;
    else if (e.type2 === ETYPE.LANDING_CRAFT) {
      dlcCnt++;
      dlcLvSum += lv;
      if (TOKU_DAIHATSU_IDS.has(id)) bCnt++;
      if (DAIHATSU_TANK_IDS.has(id)) c1Cnt++;
      if (DAIHATSU_C1_EXTRA_IDS.has(id)) c1StarExtraCnt++;
      if (DAIHATSU_C2_IDS.has(id)) c2Cnt++;
      if (DAIHATSU_C3_IDS.has(id)) c3Cnt++;
      if (DAIHATSU_D_IDS.has(id)) dCnt++;
      if (id === DAIHATSU_AB_BOAT_ID) abCnt++;
      if (id === DAIHATSU_ARMED_ID) armCnt++;
      if (id === DAIHATSU_11TH_REG_ID || id === DAIHATSU_TYPE1_ID || id === DAIHATSU_PANZER3_ID || id === DAIHATSU_PANZER3J_ID) hasA201 = true;
      if (id === DAIHATSU_M4A1_ID) hasA202 = true;
      if (id === DAIHATSU_TYPE1_ID) hasA203 = true;
      if (id === DAIHATSU_CHIHA_ID) hasA204 = true;
      if (id === DAIHATSU_CHIHA_KAI_ID) hasA205 = true;
      if (id === DAIHATSU_PANZER2_ID) hasA206 = true;
      if (id === DAIHATSU_R35_ID) hasA207 = true;
      if (AB_SYNERGY_G1_IDS.has(id)) abSynG1++;
      if (AB_SYNERGY_G2_IDS.has(id)) abSynG2++;
    } else if (e.type2 === ETYPE.AMP_TANK || AMP_TANK_IDS.has(id)) {
      if (id === KATSU_TANK_ID || id === KATSU_TANK_KAI_ID) {
        katsuCnt++;
        katsuLvSum += lv;
        hasA214 = true;
        if (id === KATSU_TANK_KAI_ID) {
          katsuKaiCnt++;
          hasA215 = true;
        }
      } else {
        // 特二式内火艇 (Ka-Mi, 167)
        kamiCnt++;
        kamiLvSum += lv;
      }
      if (AB_SYNERGY_G1_IDS.has(id)) abSynG1++;
      if (AB_SYNERGY_G2_IDS.has(id)) abSynG2++;
    }
  }

  // 1. A1 Multiplicative pre-cap factors (en「Combat/Anti-Installation」Table A1, columns Soft / Isolated Island / Pillboxes /
  //    Harbour Summer). 'depot' (集積地) uses the Soft column (its extra post-cap modifiers are NOT implemented yet);
  //    'northern' (北端上陸姫) has no own A1 column on en/jp -> the Isolated Island (hard-skin) column is used (assumption).
  let a1 = 1.0;
  if (installType === 'soft' || installType === 'depot' || !HARD_INSTALL_A1[installType]) {
    if (t3Cnt >= 1) a1 *= 2.5;
    if (wgCnt >= 2) a1 *= 1.82;
    else if (wgCnt === 1) a1 *= 1.3;
    const r4Tot = r4NormCnt + r4ConcCnt;
    if (r4Tot >= 2) a1 *= 1.875;
    else if (r4Tot === 1) a1 *= 1.25;
    const m2Tot = m2NormCnt + m2ConcCnt;
    if (m2Tot >= 2) a1 *= 1.56;
    else if (m2Tot === 1) a1 *= 1.20;
    if (hasSpbOrSpf) a1 *= 1.20;

    // Group a: Landing Craft or Ka-Tsu (525/526)
    if (dlcCnt >= 1 || katsuCnt >= 1) {
      a1 *= 1.4;
      const avgDlcLv = dlcCnt > 0 ? dlcLvSum / dlcCnt : 0;
      const avgKatsuLv = katsuCnt > 0 ? katsuLvSum / katsuCnt : 0;
      a1 *= (1 + avgDlcLv / 50 + avgKatsuLv / 50);
    }
    // Group b: Toku DLC / Panzer III / Panzer III J
    if (bCnt >= 1) a1 *= 1.15;
    // Group c1 (single x1.5) & c1* (multiple >=2 of c1 + Chi-Ha/Chi-Ha Kai: x1.3)
    if (c1Cnt >= 1) a1 *= 1.5;
    if (c1Cnt + c1StarExtraCnt >= 2) a1 *= 1.3;
    // Group c2 (Panzer II): x1.5 / x1.3
    if (c2Cnt >= 1) a1 *= 1.5;
    if (c2Cnt >= 2) a1 *= 1.3;
    // Group c3 (R35): x1.5 / x1.3
    if (c3Cnt >= 1) a1 *= 1.5;
    if (c3Cnt >= 2) a1 *= 1.3;
    // Group d (M4A1 / Chi-Ha Kai / Panzer III J): x1.1
    if (dCnt >= 1) a1 *= 1.1;
    // Group e (DAY ONLY: AB Boat 408 / Armed Daihatsu 409 single x1.1; multiple x1.1 when count(408 / 409) >= 2 or count(Ka-Tsu
    // 525 / 526) >= 2 -- one boat + one Ka-Tsu does not take it: §92 KCNav check 2026-12-17, 7-5 Q / 6-4 N pillbox / soft hits)
    if (!isNight) {
      const eCnt = abCnt + armCnt;
      if (eCnt >= 1) a1 *= 1.1;
      if (eCnt >= 2 || katsuCnt >= 2) a1 *= 1.1;
    }
    // Group f (Ka-Mi 167 single x1.5; multiple >=2 Ka-Mi OR any Ka-Tsu Kai 526 x1.2)
    if (kamiCnt >= 1) {
      a1 *= 1.5;
      a1 *= (1 + (kamiLvSum / kamiCnt) / 30);
    }
    if (kamiCnt >= 2 || katsuKaiCnt >= 1) a1 *= 1.2;
  } else {
    const T = HARD_INSTALL_A1[installType];
    // A0 ship-type bonus: DD/CL vs pillboxes x1.4; 赤城/飛龍/蒼龍 vs Harbour Summer Princess x1.25 (en Ship Type Bonuses)
    if (installType === 'pillbox' && (atk.stype === STYPE.DD || atk.stype === STYPE.CL)) a1 *= 1.4;
    if (installType === 'harbourSummer' && !atk.isEnemy && /^(赤城|飛龍|飛龙|飞龙|蒼龍|苍龙)/.test(atk.name || '')) a1 *= 1.25;
    const pair = (cnt, f) => (cnt >= 1 ? f[0] : 1) * (cnt >= 2 ? f[1] : 1);
    if (t3Cnt >= 1) a1 *= T.t3;
    if (apCnt >= 1) a1 *= T.ap;
    a1 *= pair(wgCnt, T.wg);
    a1 *= pair(r4NormCnt + r4ConcCnt, T.r4);
    a1 *= pair(m2NormCnt + m2ConcCnt, T.mortar);
    a1 *= pair(dbCnt, T.db);
    if (hasSpbOrSpf) a1 *= T.spb;
    if (dlcCnt >= 1 || katsuCnt >= 1) {
      a1 *= T.a;
      const avgDlcLv = dlcCnt > 0 ? dlcLvSum / dlcCnt : 0;
      const avgKatsuLv = katsuCnt > 0 ? katsuLvSum / katsuCnt : 0;
      a1 *= (1 + avgDlcLv / 50 + avgKatsuLv / 50);
    }
    if (bCnt >= 1) a1 *= T.b;
    if (c1Cnt >= 1) a1 *= T.c[0];
    if (c1Cnt + c1StarExtraCnt >= 2) a1 *= T.c[1];
    if (c2Cnt >= 1) a1 *= T.c[0];
    if (c2Cnt >= 2) a1 *= T.c[1];
    if (c3Cnt >= 1) a1 *= T.c[0];
    if (c3Cnt >= 2) a1 *= T.c[1];
    if (dCnt >= 1) a1 *= T.d;
    if (!isNight) {
      const eCnt = abCnt + armCnt;
      if (eCnt >= 1) a1 *= T.e[0];
      if (eCnt >= 2 || katsuCnt >= 2) a1 *= T.e[1]; // (§92 KCNav check, as above)
    }
    if (kamiCnt >= 1) {
      a1 *= T.f[0];
      a1 *= (1 + (kamiLvSum / kamiCnt) / 30);
    }
    if (kamiCnt >= 2 || katsuKaiCnt >= 1) a1 *= T.f[1];
  }
  a1 *= armyUnitPreCapMult(atk, installType); // (army land units: one fitted multiplier, constants.js ARMY_UNIT_PRECAP; 1 without them)
  {
    // 2. Formal sequential composite A2/B2: f15 ∘ ... ∘ f01(p * A1), where each f_k(x) = x * A2_k + B2_k
    // (en.kancollewiki.net/Combat/Anti-Installation formal formula; covers Landing Craft & Amp Tanks; the army land units 496-499 are
    // one fitted multiplier instead -- armyUnitPreCapMult, §92 KCNav follow-up).
    p = p * a1;
    if (hasA201) p = p * 1.8 + 25;
    if (hasA202) p = p * 1.4 + 35;
    if (hasA203) p = p * 1.3 + 42;
    if (hasA204) p = p * 1.4 + 28;
    if (hasA205) p = p * 1.5 + 33;
    if (hasA206) p = p * 1.15 + 15;
    if (hasA207) p = p * 1.2 + 20;
    if (hasA214) p = p * 1.2 + 42;
    if (hasA215) p = p * 1.1 + 28;

    // 3. A3/B3 Armored Boats Synergy Bonus (2x same AB or 2x same Armed cancels due to game bug).
    // Ordering note: en wiki does not specify exact A3/B3 placement inside the A2 composite chain;
    // applied immediately after A2/B2 and before B1 flat rocket/mortar additions.
    let a3 = 1.0, b3 = 0;
    const gTot = abSynG1 + abSynG2;
    if (((abCnt === 1 && armCnt === 0) || (abCnt === 0 && armCnt === 1)) && gTot >= 1) {
      a3 = 1.2; b3 = 10;
    } else if (abCnt === 1 && armCnt === 1 && gTot >= 1) {
      if (gTot >= 2) { a3 = 1.5; b3 = 25; }
      else if (abSynG2 >= 1) { a3 = 1.4; b3 = 20; }
      else { a3 = 1.3; b3 = 15; }
    }
    p = p * a3 + b3;

    // 4. B1 Flat pre-cap additive bonuses (summed independently per equipment category, added AFTER A1/A2/A3 composite)
    const WG_ADD = [0, 75, 110, 140, 160];
    const R4_ADD = [0, 55, 115, 160, 190];
    const R4C_ADD = [0, 80, 170, 230, 260];
    const M2_ADD = [0, 30, 55, 75, 90];
    const M2C_ADD = [0, 60, 110, 150, 180];
    const b1 = WG_ADD[Math.min(4, wgCnt)]
      + R4_ADD[Math.min(4, r4NormCnt)]
      + R4C_ADD[Math.min(4, r4ConcCnt)]
      + M2_ADD[Math.min(4, m2NormCnt)]
      + M2C_ADD[Math.min(4, m2ConcCnt)];

    p += b1;
  }
  return p;
}

// Supply depot (installType 'depot') post-cap multiplier C for one attacker (en "Combat/Anti-Installation" §Post-Cap Bonuses,
// table C; constants DEPOT_POSTCAP has the values, the "?" notes and the semantics). Returns 1 without relevant equipment.
function calcDepotPostCapMult(atk) {
  const T = DEPOT_POSTCAP;
  let wg = 0, rocket = 0, mortar = 0, ca = 0, cb = 0, cc1 = 0, cc1s = 0, cc2 = 0, cc3 = 0, cd = 0, ce = 0, ces = 0;
  let kami = 0, kamiLv = 0, katsuKai = 0, forces = 0, dlcN = 0, dlcLv = 0, katsuN = 0, katsuLv = 0;
  let grpA = false, grpB = false;
  for (const e of (atk.equips || [])) {
    if (!e) continue;
    const id = e.id;
    const lv = e.lv || 0;
    if (id === WG42_ID) wg++;
    else if (id === TYPE4_ROCKET_ID || id === TYPE4_ROCKET_CONC_ID) rocket++;
    else if (id === MORTAR_ID || id === MORTAR_CONC_ID) mortar++;
    const isLC = e.type2 === ETYPE.LANDING_CRAFT;
    const isKatsu = id === KATSU_TANK_ID || id === KATSU_TANK_KAI_ID;
    const isForce = e.type2 === T.landingForceType2;
    if (isLC || isKatsu || isForce) ca++;
    if (isLC) { dlcN++; dlcLv += lv; }
    if (isKatsu) { katsuN++; katsuLv += lv; }
    if (isForce) forces++;
    if (T.cbIds.has(id)) cb++;
    if (T.cc1Ids.has(id)) cc1++;
    if (T.cc1Ids.has(id) || T.cc1StarExtraIds.has(id)) cc1s++;
    if (T.cc2Ids.has(id)) cc2++;
    if (T.cc3Ids.has(id)) cc3++;
    if (T.cdIds.has(id)) cd++;
    if (T.ceIds.has(id)) ce++;
    if (T.ceIds.has(id) || T.ceStarExtraIds.has(id)) ces++;
    if (id === T.cfId) { kami++; kamiLv += lv; }
    if (id === T.cfStarKaiId) katsuKai++;
    if (T.groupAIds.has(id)) grpA = true;
    if (T.groupBIds.has(id)) grpB = true;
  }
  const pair = (cnt, f) => (cnt >= 1 ? f[0] : 1) * (cnt >= 2 ? f[1] : 1);
  let m = pair(wg, T.wg) * pair(rocket, T.rocket) * pair(mortar, T.mortar);
  if (ca >= 1) m *= T.ca;
  if (cb >= 1) m *= T.cb;
  if (cc1 >= 1) m *= T.cc1;
  if (cc1s >= 2) m *= T.cc1Star;
  m *= pair(cc2, T.cc2) * pair(cc3, T.cc3);
  if (cd >= 1) m *= T.cd;
  if (ce >= 1) m *= T.ce;
  if (ce >= 2 || katsuN >= 2) m *= T.ceStar; // (§92 KCNav check: count(Ce) >= 2 or count(Ka-Tsu) >= 2, not their sum -- depot hits 36 -> 1 impossible)
  if (kami >= 1) m *= T.cf;
  if (kami + 2 * katsuKai >= 2) m *= T.cfStar;
  for (let k = 0; k < Math.min(forces, T.forces.length); k++) m *= T.forces[k];
  if (dlcN + katsuN > 0) {
    const n = 1 + (grpA ? 1 : 0) + (grpB ? 1 : 0);
    m *= Math.pow(1 + (dlcN ? dlcLv / dlcN : 0) / 50 + (katsuN ? katsuLv / katsuN : 0) / 50, n);
  }
  if (kami >= 1) m *= 1 + (kamiLv / kami) / 30;
  return m;
}

// --- Daytime Shelling ---
function canCarrierShell(ship) {
  if (!isAlive(ship)) return false;
  const d = dmgState(ship);
  if (isCVB(ship) ? d >= 3 : d >= 2) return false;
  if (isAbyssal(ship) && ship.isInstallation) {
    return ship.equips.some((e, i) => (ship.planes[i] || 0) > 0 && isInstallAttackEquip(e));
  }
  return ship.equips.some((e, i) => (ship.planes[i] || 0) > 0 && isCarrierAttackPlane(e));
}

function calcFleetObsLoS(fleet) {
  let A = 0;
  for (const s of fleet) {
    if (!isAlive(s)) continue;
    // Per wiki: visible equipment LoS bonuses (蓝字索敌) do NOT count toward Artillery Spotting fleet LoS
    A += s.nakedBaseLos != null ? s.nakedBaseLos : s.baseLos;
    for (let i = 0; i < s.equips.length; i++) {
      const e = s.equips[i];
      const cnt = s.planes[i] || 0;
      if (cnt > 0 && (e.type2 === ETYPE.SEAPLANE_RECON || e.type2 === ETYPE.SEAPLANE_BOMBER)) {
        A += (e.los || 0) * Math.floor(Math.sqrt(cnt));
      }
    }
  }
  return Math.floor(Math.sqrt(A) + 0.1 * A);
}

// Carrier cut-ins rolled top to bottom (each eligible type rolled until one succeeds). Jet CVCI: community/wikiwiki estimates
// (en lists 129?/136?/? as unconfirmed). FBA / BBA / BA: see the three-site note in doDayShellAttack.
const CVCI_ORDER = ['J_FBB', 'J_FB', 'J_FDBT', 'FBA', 'BBA', 'BA'];
const CVCI_DEFS = {
  J_FBB:  { coeff: 135, mult: 1.35, acc: 1.25 },
  J_FB:   { coeff: 125, mult: 1.30, acc: 1.20 },
  J_FDBT: { coeff: 115, mult: 1.27, acc: 1.20 },
  FBA:    { coeff: 125, mult: 1.25, acc: 1.35 },
  BBA:    { coeff: 140, mult: 1.20, acc: 1.20 },
  BA:     { coeff: 155, mult: 1.15, acc: 1.18 },
};

// Day shelling firepower improvement of a surface (non-carrier-style) attacker.
// Passive AP shell bonus against heavy targets (power / accuracy), shared by day shelling and the anti-installation picker
// (optimizer/antiInstall.js aiValue, §92 KCNav follow-up). Branch order: main + sec + radar, main + sec, main + radar, main.
const AP_HEAVY_TARGET_STYPES = new Set([STYPE.CA, STYPE.CAV, STYPE.BB, STYPE.FBB, STYPE.BBV, STYPE.XBB, STYPE.CV, STYPE.CVB]);
function apShellMods(isHeavyTarget, mainCount, secCount, apCount, radarCount) {
  if (!(isHeavyTarget && mainCount >= 1 && apCount >= 1)) return { pow: 1.0, acc: 1.0 };
  if (secCount >= 1 && radarCount >= 1) return { pow: 1.15, acc: 1.30 };
  if (secCount >= 1) return { pow: 1.15, acc: 1.20 };
  if (radarCount >= 1) return { pow: 1.10, acc: 1.25 };
  return { pow: 1.08, acc: 1.10 };
}

// Night improvement firepower (the night attack's base power, combat.js runNightBattle calcRawNightBase): secondary guns their own
// table, submarine torpedoes 0.2·★ against surface targets only, √★ for main guns / torpedoes / AP / type 3 shells / searchlights /
// lookouts / AAFD / rockets / midget subs / landing craft / amphibious tanks / command facilities / SCAMP / smoke. Shared with
// the anti-installation picker (§92 KCNav follow-up: its night term used the day improvement).
function calcNightImprovFp(atk, vsInstall) {
  let improv = 0;
  for (const e of atk.equips) {
    const lv = e.lv || 0;
    if (lv <= 0) continue;
    if (e.type2 === ETYPE.SECONDARY_GUN) {
      improv += calcSecondaryImprovFp(e);
    } else if (e.type2 === ETYPE.SS_TORP) {
      // Submarine torpedo 0.2*★ applies vs surface targets only (not installations)
      if (!vsInstall) improv += 0.2 * lv;
    } else if (
      isMainGun(e) || e.type2 === ETYPE.TORPEDO
      || e.type2 === ETYPE.AP_SHELL || e.type2 === ETYPE.TYPE3_SHELL
      || isSearchlight(e) || e.type2 === ETYPE.LOOKOUT
      || e.type2 === ETYPE.AAFD || e.type2 === ETYPE.ANTI_GROUND_ROCKET
      || e.type2 === ETYPE.MIDGET_SUB || e.type2 === ETYPE.LANDING_CRAFT || e.type2 === ETYPE.AMP_TANK
      || e.type2 === ETYPE.COMMAND_FACILITY || e.type2 === ETYPE.SCAMP || e.type2 === ETYPE.SMOKE_GENERATOR
    ) {
      improv += Math.sqrt(lv);
    }
  }
  return improv;
}

function calcShellingImprovFp(atk) {
  let improv = 0;
  for (const e of atk.equips) {
    const lv = e.lv || 0;
    if (lv <= 0) continue;
    // en Improvement「Default」row: (Very) Large guns / Medium (Red) / Small (Red) main guns get 1.0*sqrt(★) at FP <= 12 and
    // 1.5*sqrt(★) at FP >= 13. wikiwiki「改修工廠」: 大口径主砲 1.5√★, 中口径主砲 √★ except 20.3cm/50 連装砲改(SHS改良弾) (583, FP 13)
    // which is 「大口径主砲と同じ」— both rules give 583 the 1.5 factor. (Large guns with FP <= 12 keep 1.0 per en.)
    if (e.type2 === ETYPE.LARGE_GUN || e.id === 583 || ((e.type2 === ETYPE.MEDIUM_GUN || e.type2 === ETYPE.SMALL_GUN) && e.icon !== 16 && (e.fp || 0) >= 13)) {
      improv += ((e.fp || 0) >= 13 || e.id === 583 ? 1.5 : 1.0) * Math.sqrt(lv);
    } else if (e.type2 === ETYPE.SS_TORP) {
      // wikiwiki「改修工廠」: 潜水艦魚雷 砲撃戦 √★ — 特異な例として潜水艦魚雷は特二式内火艇による対地砲撃戦火力が上昇する(√★) (*10).
      // Subs only shell installations, so this only affects sub-vs-installation day shelling (en lists no FP bonus; jp followed).
      improv += Math.sqrt(lv);
    } else if (e.type2 === ETYPE.SECONDARY_GUN) improv += calcSecondaryImprovFp(e);
    else if (
      e.type2 === ETYPE.MEDIUM_GUN || e.type2 === ETYPE.SMALL_GUN || e.type2 === ETYPE.AP_SHELL
      || e.type2 === ETYPE.AA_GUN || e.type2 === ETYPE.AAFD || e.type2 === ETYPE.TYPE3_SHELL
      || isSearchlight(e) || e.type2 === ETYPE.LOOKOUT
      || e.type2 === ETYPE.LANDING_CRAFT || e.type2 === ETYPE.AMP_TANK
      || e.type2 === ETYPE.ANTI_GROUND_ROCKET || e.type2 === ETYPE.COMMAND_FACILITY
      || e.type2 === ETYPE.SCAMP || e.type2 === ETYPE.SMOKE_GENERATOR
    ) {
      improv += 1.0 * Math.sqrt(lv);
    } else if (e.type2 === ETYPE.SONAR || e.type2 === ETYPE.LARGE_SONAR || (e.type2 === ETYPE.DEPTH_CHARGE && !NO_SHELL_ASW_IMPROV_DC_IDS.has(e.id))) {
      improv += 0.75 * Math.sqrt(lv);
    }
  }
  return improv;
}

// `touch` (optional) = one shot of a ship special attack (see specialAttacks.js / runShellingRound):
// { target, mult, accMult, tag } — the shooter's own normal shelling chain is used with the touch multiplier as the post-cap
// special multiplier (replacing spotting / CVCI; the passive AP-shell bonus still applies), one hit, scratch on miss.
function doDayShellAttack(atk, defenders, atkFleet, atkForm, defForm, engMod, airState, ev = null, touch = null) {
  if (!isAlive(atk)) return;
  let target;
  if (touch) {
    target = touch.target;
    if (!target || !isAlive(target)) return;
  } else {
    if (isSub(atk)) {
      // Submarines can only participate in day shelling when equipped with an Amphibious Tank (内火艇) against installations
      if (!hasAmpTank(atk)) return;
    }
    // (Wave 62 audit62 D1: a carrier-style 補給艦 that cannot carrier-shell keeps its submarine attack — its ASW is unchanged — but
    // never falls back to surface shelling; checked after the ASW branch below)
    const aoCvStyle = isAoCarrierStyle(atk);
    if (isCarrierStyleShelling(atk) && !aoCvStyle && !canCarrierShell(atk)) return;
    // Per wikiwiki「射程」: non-carrier ships with range 0 (射程:無, e.g. 1513 輸送ワ級) cannot perform day shelling
    // (ally 明石/大鯨 etc. have api_leng >= 1, so this gate only bites abyssal range-0 ships)
    if (!isCarrierStyleShelling(atk) && !isSub(atk) && (atk.range || 0) <= 0) return;

    // Wave 62 (audit62 D7): 天霧改二 / 改二丁 and her adjacent DD / DE shoot a living PT first (before the submarine priority)
    target = pickAmagiriPtTarget(atk, defenders, defForm);
  }
  if (!touch && !target) {
    // Forced ASW if enemy subs alive (with Flagship Protection on sub flagships; submarines never ASW)
    const aliveSubs = defenders.filter((d) => isAlive(d) && isSub(d));
    const surfaceFirst = SURFACE_FIRST_CVL_IDS.has(atk.masterId || 0) && !isAbyssal(atk)
      && defenders.some((d) => isAlive(d) && !isSub(d));
    if (!isSub(atk) && aliveSubs.length > 0 && canAttackSub(atk) && !surfaceFirst) {
      const subTarget = pickTarget(aliveSubs, defForm, defenders.length);
      doASWAttack(atk, subTarget, atkFleet.length, defenders.length, atkForm, defForm, engMod, ev, 'shell');
      return;
    }
    if (isAoCarrierStyle(atk) && !canCarrierShell(atk)) return; // Wave 62 (audit62 D1): 中破+ / no bomber plane left -> no attack

    let surfaceTargets;
    if (isSub(atk)) {
      surfaceTargets = defenders.filter((d) => isAlive(d) && d.isInstallation);
    } else if (prefersInstallations(atk) && defenders.some((d) => isAlive(d) && d.isInstallation)) {
      surfaceTargets = defenders.filter((d) => isAlive(d) && d.isInstallation); // Wave 62 (audit62 D3)
    } else if (isCarrierStyleShelling(atk) && !canCarrierAttackInstallation(atk)) { // (Wave 62 D1: carrier-style test)
      surfaceTargets = defenders.filter((d) => isAlive(d) && !isSub(d) && !d.isInstallation);
    } else {
      surfaceTargets = defenders.filter((d) => isAlive(d) && !isSub(d));
    }
    if (!surfaceTargets.length) return;
    target = pickTarget(surfaceTargets, defForm, defenders.length);
  }

  // Vanguard formation shelling modifier per slot (4-5 ship main = 0..1, 6 ship main = 0..2; main acc 0.8)
  let formShell = atkForm.shell;
  let formAcc = getEffectiveFormAcc(atkForm, defForm, atkForm.shellAcc);
  if (atkForm.isVanguard) {
    const main = isVanguardMain(atk.slotPos, atkFleet.length);
    formShell = main ? 0.5 : 1.0;
    formAcc = main ? 0.8 : 1.2;
    // wikiwiki / en Modformation: Vanguard vs DD (incl. PT Imps) shelling accuracy x1.1 (0.88 / 1.32)
    if (target.stype === STYPE.DD) formAcc *= 1.1;
  }
  const vanguardDefHitMult = getVanguardHitMult(target, defenders.length, defForm);

  // Enemy combined fleet (wave L2): Mod_CF inside FP + star + Mod_CF + 5 (en "Single vs Combined": ally +5, enemy main +10,
  // enemy escort -5; wikiwiki「連合艦隊」: the same position applies to the anti-installation formula); base accuracy ally 80,
  // enemy main 90 / escort 75 (en Accuracy fleet-type table).
  const cfShellOn = CFX !== null && CFX.shell === true;
  const cfShell = cfShellOn ? (atk.isEnemy ? (CF_BATTLE.pow.shellEnemy[atk._cfRole] || 0) : CF_BATTLE.pow.shellAlly) : 0;
  // Base attack power
  let basePower;
  if (isCarrierStyleShelling(atk)) {
    let improvCV = 0;
    for (let i = 0; i < atk.equips.length; i++) {
      const e = atk.equips[i];
      if (!e || !(e.lv > 0)) continue;
      // en Improvement: +0.2*★ applies to regular DBs (excl. Fighter-Bombers) and non-install TBs
      const isRegDb = isDiveBomber(e) && !FIGHTER_BOMBER_IDS.has(e.id);
      const isValidTb = isTorpBomber(e) && !target.isInstallation;
      if (isRegDb || isValidTb) improvCV += 0.2 * e.lv;
    }
    // Wave 62 (audit62 D4): the non-aircraft shelling improvement (calcShellingImprovFp: aviation personnel type 35 √★, AA guns,
    // secondaries, AA directors, searchlights, …) also counts for carrier-style shelling, inside the ×1.5 (ww「改修工廠」: 装備別補正値
    // by equipment type, not by ship type;「空母に装備した副砲については改修分の強化値が素の火力同様1.5倍されている」; en Improvement
    // Default row incl. Aviation Personnels) — surface and installation branch; sonar / depth charge 0.75√★ on a CVL "?".
    improvCV += calcShellingImprovFp(atk);
    if (target.isInstallation) {
      // Carrier vs installation: torp=0, only anti-installation DB bomb counts.
      // Per wikiwiki「対地攻撃」: floor((aiSurfaceBase + floor(aiBomb * 1.3) + 15) * 1.5) + 25,
      // where aiSurfaceBase starts from single-fleet shelling base (FP + eqFp + improvCV + 5) -> reduces to +55 when no surface anti-install mods!
      let aiBomb = 0;
      let hasAiDb = false;
      // Wave 62 (audit62 D5): ww「対地攻撃」特殊な例「艦攻の爆装値は有効」「艦偵の爆装値は有効」「艦攻を搭載した速吸改の場合、水上爆撃機の
      // 爆装値も有効」(zh: TBM-3W+3S's bombing counts) — torpedo bombers' and carrier recons' bombing (today only 389 TBM-3W+3S and
      // 543 SBD VS-2 have one) and, for the carrier-style 速吸改, the seaplane bombers' bombing join aiBomb (seaplane recons
      // "未検証" -> not). Whether the ship may target the installation is unchanged (canCarrierAttackInstallation).
      const spbCounts = atk.masterId === 352 && isAoCarrierStyle(atk);
      for (const e of atk.equips) {
        if (e.type2 === ETYPE.DIVE_BOMBER && ANTI_INSTALL_DB_IDS.has(e.id)) {
          aiBomb += (e.bomb || 0);
          hasAiDb = true;
        } else if (isTorpBomber(e) || e.type2 === ETYPE.CARRIER_RECON || e.type2 === ETYPE.CARRIER_RECON_2 || (spbCounts && isSeaplaneBomber(e))) {
          aiBomb += (e.bomb || 0);
        }
      }
      if (hasAiDb && atk.bonusBomb) aiBomb += atk.bonusBomb;
      const aiSurfaceBase = applyAntiInstallPreCap(atk.baseFp + atk.eqFp + improvCV + 5 + cfShell, atk, target, false);
      basePower = Math.floor((aiSurfaceBase + Math.floor(aiBomb * 1.3) + 15) * 1.5) + 25;
    } else {
      basePower = Math.floor((atk.baseFp + atk.eqFp + atk.eqTorp + Math.floor(atk.eqBomb * 1.3) + improvCV + cfShell) * 1.5) + 55;
    }
  } else {
    const improv = calcShellingImprovFp(atk);
    basePower = applyAntiInstallPreCap(atk.baseFp + atk.eqFp + improv + 5 + cfShell, atk, target, false);
  }

  const d = dmgState(atk);
  const dmgMod = d === 2 ? 0.7 : d === 3 ? 0.4 : 1.0;
  const fit = calcFitGunBonus(atk, false);
  let preCap = basePower * formShell * engMod * dmgMod + fit.fpBonus;
  let power = applyCap(preCap, CAPS.DAY_SHELL);

  // Passive AP shell damage & accuracy bonus against heavy targets (zh.kcwiki「命中与回避」/ en Damage Calculation)
  // Keep apPowMult separate so post-cap floor applies BEFORE postMult * apPowMult (then floor once for heavy targets).
  const isHeavyTarget = AP_HEAVY_TARGET_STYPES.has(target.stype);
  const mainCount = atk.equips.filter(isMainGun).length;
  const secCount = atk.equips.filter((e) => e.type2 === ETYPE.SECONDARY_GUN).length;
  const apCount = atk.equips.filter((e) => e.type2 === ETYPE.AP_SHELL).length;
  const radarCount = atk.equips.filter(isRadar).length;
  const apMods = apShellMods(isHeavyTarget, mainCount, secCount, apCount, radarCount);
  const apPowMult = apMods.pow;
  const apAccMult = apMods.acc;

  // Artillery Spotting / CVCI / Jet CVCI (order: 主主徹 → 主副徹 → 主副電 → 主副 → 连击; multiplicative accuracy!)
  const sideAirState = atk.isEnemy ? (6 - airState) : airState;
  let hits = 1;
  let postMult = 1.0;
  let accMult = 1.0;
  let cvciType = null;
  let attackTag = touch ? (touch.tag || null) : null;

  if (touch) {
    // Ship special attack: キャップ後 special multiplier in place of spotting (wikiwiki「戦闘について」昼間特殊攻撃補正 三者択一)
    postMult = touch.mult;
    accMult = touch.accMult || 1.0;
  } else if ((sideAirState === 1 || sideAirState === 2) && d < 3) {
    const isASPlus = sideAirState === 1;
    const fleetLoS = calcFleetObsLoS(atkFleet);
    const obsTerm = Math.floor(
      Math.floor(Math.sqrt(atk.luck)) + 10 +
      (isASPlus ? 0.7 * (fleetLoS + 1.6 * atk.eqLos) + 10 : 0.6 * (fleetLoS + 1.2 * atk.eqLos))
    ) + (atk.isFlagship ? 15 : 0);

    if (isCarrier(atk)) {
      // CVCI cannot trigger against installation targets (wikiwiki「対地攻撃」)
      if (!target.isInstallation) {
        const hasF = atk.equips.some((e, i) => (atk.planes[i] || 0) > 0 && e.type2 === ETYPE.FIGHTER);
        const regDbCnt = atk.equips.filter((e, i) => (atk.planes[i] || 0) > 0 && isRegularDiveBomber(e)).length;
        const jetFCnt = atk.equips.filter((e, i) => (atk.planes[i] || 0) > 0 && isJetFighter(e)).length;
        const jetBCnt = atk.equips.filter((e, i) => (atk.planes[i] || 0) > 0 && isJetBomber(e)).length;
        const tbCnt = atk.equips.filter((e, i) => (atk.planes[i] || 0) > 0 && isTorpBomber(e)).length;
        // Jet CVCI (community/wikiwiki estimates; en lists 129?/136?/? as unconfirmed): denominators 135 / 125 / 115
        // FBA / BBA / BA (wikiwiki「戦闘について」戦爆連合カットイン 観測種別定数 125 / 140 / 155 and「命中と回避について」
        // 戦爆カットイン補正 FBA 1.35, BBA ?, BA 1.18 — zh.kcwiki「命中与回避」identical (战爆攻CI 1.35, 爆爆攻 ?, 爆攻 1.18).
        // Divergence: en lists 125 / 135 / 150 and accuracy "1.2~1.3?" for all three -> jp/zh followed; BBA accuracy unknown on
        // jp/zh, kept at 1.2 (inside the en range).
        const eligible = {
          J_FBB: jetFCnt >= 1 && jetBCnt >= 2,
          J_FB: jetFCnt >= 1 && jetBCnt >= 1,
          J_FDBT: jetFCnt >= 1 && regDbCnt >= 1 && tbCnt >= 1,
          FBA: hasF && regDbCnt >= 1 && tbCnt >= 1,
          BBA: regDbCnt >= 2 && tbCnt >= 1,
          BA: regDbCnt >= 1 && tbCnt >= 1,
        };
        for (const t of CVCI_ORDER) {
          if (eligible[t] && Math.random() < obsTerm / CVCI_DEFS[t].coeff) {
            cvciType = t; postMult = CVCI_DEFS[t].mult; accMult = CVCI_DEFS[t].acc;
            break;
          }
        }
      }
    } else if (!isSub(atk) && !isCarrierStyleShelling(atk)) { // (Wave 62 D1: no artillery spotting for carrier-style shelling)
      // 伊勢改二 / 日向改二 瑞雲立体攻撃 (main gun + 2 Zuiun, const 120, x1.35) then 海空立体攻撃 (main gun + 2 Suisei 634,
      // const 130 per en, x1.3), rolled before the regular spotting chain (jp order: 瑞雲 -> 海空 -> 弾着; en says only the
      // Zuiun CI can fire when both are met — divergence, jp sequential order adopted). Suisei CI needs no seaplane.
      const ise = mainCount >= 1 ? SA.getIseDayCISetup(atk) : null;
      let iseFired = false;
      if (ise && ise.zuiun && Math.random() < obsTerm / SA.ISE_ZUIUN_CI.coeff) {
        postMult = SA.ISE_ZUIUN_CI.mult; accMult = SA.ISE_ZUIUN_CI.acc; iseFired = true; attackTag = { iseCI: 'zuiun' };
      } else if (ise && ise.suisei && Math.random() < obsTerm / SA.ISE_SUISEI_CI.coeff) {
        postMult = SA.ISE_SUISEI_CI.mult; accMult = SA.ISE_SUISEI_CI.acc; iseFired = true; attackTag = { iseCI: 'suisei' };
      }
      const hasRecon = !iseFired && atk.equips.some((e, i) => (atk.planes[i] || 0) > 0 && (e.type2 === ETYPE.SEAPLANE_RECON || e.type2 === ETYPE.SEAPLANE_BOMBER));
      if (hasRecon) {
        if (mainCount >= 2 && apCount >= 1 && Math.random() < obsTerm / 150) { postMult = 1.5; accMult = 1.20; }
        else if (mainCount >= 1 && secCount >= 1 && apCount >= 1 && Math.random() < obsTerm / 140) { postMult = 1.3; accMult = 1.30; }
        else if (mainCount >= 1 && secCount >= 1 && radarCount >= 1 && Math.random() < obsTerm / 130) { postMult = 1.2; accMult = 1.50; }
        else if (mainCount >= 1 && secCount >= 1 && Math.random() < obsTerm / 120) { postMult = 1.1; accMult = 1.30; }
        else if (mainCount >= 2 && Math.random() < obsTerm / 130) { hits = 2; postMult = 1.2; accMult = 1.10; }
      }
    }
  }

  const isSpecialDay = !!touch || postMult > 1.0 || hits > 1;
  // Touch shots: the triggering 'special' event is emitted once per touch by runShellingRound (kind: 'nelsonTouch' etc.)
  if (ev && !touch) ev({ type: 'special', kind: 'day', attacker: atk, triggered: isSpecialDay, ...(attackTag || {}) });
  // (Wave 62 D1: carrier-style 補給艦 get the carrier proficiency terms too "?" — ww「艦載機熟練度」: 速吸改「艦攻装備時の砲撃戦では適用」;
  // 山汐丸改 / しまね丸改 by analogy)
  const cvProf = (isCarrier(atk) || isAoCarrierStyle(atk)) ? calcCarrierProfBonuses(atk, cvciType) : { profAcc: 0, profCritRate: 0, profCritDmgMult: 1.0 };
  // Daytime shelling improvement accuracy (en.kancollewiki.net Improvement / zh.kcwiki「命中与回避」):
  // Main/Secondary/AP/Type3/Searchlight/Lookout/AAFD/LandingCraft: 1.0*sqrt(★); Radar acc>=3: 1.7*sqrt(★), other Radar: 1.0*sqrt(★)
  let shellImprovAcc = 0;
  for (const e of atk.equips) {
    if (!e || !(e.lv > 0)) continue;
    if (
      isMainGun(e) || e.type2 === ETYPE.SECONDARY_GUN || e.type2 === ETYPE.AP_SHELL
      || e.type2 === ETYPE.TYPE3_SHELL || isSearchlight(e) || e.type2 === ETYPE.LOOKOUT
      || e.type2 === ETYPE.AAFD || e.type2 === ETYPE.LANDING_CRAFT || e.type2 === ETYPE.AMP_TANK
      || e.type2 === ETYPE.ANTI_GROUND_ROCKET || e.type2 === ETYPE.COMMAND_FACILITY
      || e.type2 === ETYPE.SCAMP || e.type2 === ETYPE.SMOKE_GENERATOR
    ) {
      shellImprovAcc += Math.sqrt(e.lv);
    } else if (isRadar(e)) {
      shellImprovAcc += ((e.acc || 0) >= 3 ? 1.7 : 1.0) * Math.sqrt(e.lv);
    }
  }

  // Wiki「命中与回避」: DE (海防舰) daytime shelling accuracy base constant is 77 instead of 90
  const shellBaseAcc = cfShellOn
    ? (atk.isEnemy ? (CF_BATTLE.acc.shellEnemy[atk._cfRole] || 90) : CF_BATTLE.acc.shellAlly)
    : (atk.stype === STYPE.DE ? 77 : 90);
  // Supply depot post-cap C (en Anti-Installation table C), applied after the floor of the capped power with the other
  // post-cap multipliers.
  const depotC = target.installType === 'depot' ? calcDepotPostCapMult(atk) : 1;
  // Echelon defender vs a Double Line attacker: shelling evasion 1.45 instead of 1.4 (wikiwiki「命中と回避について」; Wave 51)
  const shellEvaMod = (defForm.id === 4 && atkForm.id === 2) ? ECHELON_SHELL_EVA_VS_DOUBLE_LINE : defForm.shellEva;
  for (let h = 0; h < hits; h++) {
    if (!isAlive(target)) break;
    const { hit, crit, hitRatePct, critRatePct } = calcHitAndCrit(atk, target, shellBaseAcc, formAcc, shellEvaMod, {
      defFormId: defForm.id,
      accMult: accMult * apAccMult,
      fitAcc: fit.accBonus,
      improvAcc: shellImprovAcc,
      vanguardDefHitMult,
      profAcc: cvProf.profAcc,
      profCritRate: cvProf.profCritRate,
    });
    if (!hit) {
      // Wiki「伤害计算」: Artillery Spotting / CVCI miss deals scratch damage (6-14% target HP)
      if (isSpecialDay) {
        const dmgOut = ev ? { raw: 0, dealt: 0 } : null;
        applyDamage(target, 0, atk.ammoPct, true, atk, 0, dmgOut);
        if (ev) ev({ type: 'attack', phase: 'shell', cat: 'shell', ...(attackTag || {}), attacker: atk, defender: target, hit: false, crit: false, isScratch: true, isSpecial: true, hitRatePct, critRatePct, rawDamage: dmgOut.raw, dealt: dmgOut.dealt });
      } else if (ev) {
        ev({ type: 'attack', phase: 'shell', cat: 'shell', attacker: atk, defender: target, hit: false, crit: false, isScratch: false, isSpecial: false, hitRatePct, critRatePct, rawDamage: 0, dealt: 0 });
      }
      continue;
    }
    // en.kancollewiki.net/Damage_Calculation:
    // Post-cap power is floored BEFORE post-cap spotting/CVCI & AP shell multipliers;
    // against AP-eligible heavy targets (CA/CAV/BB/FBB/BBV/XBB/CV/CVB), floor(floor(cap) * postMult * Mod_AP) applies
    // even when Mod_AP === 1; non-heavy targets do not floor here (only at crit and final damage).
    // PT boats (Wave 62 audit62 N4, ww「PT小鬼群」): X = floor(cap) × spotting / CVCI / special-attack multiplier × historical bonus,
    // A = (0.3X + √X + 10) × anti-PT equipment (× armed-boat improvement), crit last; no AP bonus (PT is not a heavy target).
    const ptT = isPtBoat(target);
    let finalPow = ptT ? calcPtPower(Math.floor(power) * postMult * histMultOf(atk), atk, 'shell') : Math.floor(power) * postMult * apPowMult;
    if (depotC !== 1) finalPow *= depotC;
    if (isHeavyTarget) finalPow = Math.floor(finalPow);
    if (crit) {
      finalPow = Math.floor(finalPow * 1.5 * cvProf.profCritDmgMult);
    }
    const dmgOut = ev ? { raw: 0, dealt: 0 } : null;
    applyDamage(target, finalPow, atk.ammoPct, true, atk, 0, dmgOut, ptT);
    if (ev) ev({ type: 'attack', phase: 'shell', cat: 'shell', ...(attackTag || {}), attacker: atk, defender: target, hit: true, crit, isScratch: false, isSpecial: isSpecialDay, hitRatePct, critRatePct, rawDamage: dmgOut.raw, dealt: dmgOut.dealt, postMult });
  }
}

// Per wiki: ships ineligible BEFORE round starts (subs, already-sunk, already-chuuha/deplaned CVs) do NOT enroll;
// ships enrolled at round start that later sink / become chuuha CV / get deplaned mid-round CONSUME their turn slot (pass)!
// Ship special attack ("Touch") hook for the ally flagship's day shelling turn. Returns true when a special attack fired
// (the flagship's turn is consumed; escorts that took part keep their own turn). bctx = battle context from simulateBattle.
function tryDaySpecialAttack(flag, allyFleet, enemyFleet, allyForm, enemyForm, engMod, airState, ev, bctx) {
  if (!bctx || bctx.practice || !flag || flag.isEnemy || flag !== allyFleet[0] || !isAlive(flag)) return false;
  const ctx = { formationId: allyForm.id, engagementId: bctx.engagementId, phase: 'day', isNightStart: false, state: bctx.state };
  let plan = SA.rollFlagshipTouch(allyFleet, enemyFleet, ctx);
  if (!plan && !bctx.subDayUsed) {
    plan = SA.rollSubFleetAttack(allyFleet, enemyFleet, ctx);
    if (plan) bctx.subDayUsed = true;
  }
  if (!plan) return false;
  executeSpecialPlan(plan, 'day', allyFleet, enemyFleet, allyForm, enemyForm, engMod, airState, ev, bctx);
  return true;
}

function executeSpecialPlan(plan, phase, allyFleet, enemyFleet, allyForm, enemyForm, engMod, airState, ev, bctx, nightShot = null) {
  bctx.touchLog.push({ kind: plan.kind, phase, participants: plan.participants });
  if (plan.kind === 'subFleetAttack' && !bctx.subSupplyConsumed) {
    bctx.subSupplyConsumed = true;
    if (Number.isFinite(bctx.state.subSupplies)) bctx.state.subSupplies--;
  }
  if (ev) ev({ type: 'special', kind: plan.kind, phase, attacker: plan.attackers[0], triggered: true, rate: plan.rate, mults: plan.mults.slice(), attackers: plan.attackers.slice() });
  for (let k = 0; k < plan.attackers.length; k++) {
    const atk = plan.attackers[k];
    if (!isAlive(atk)) continue;
    // Each shot picks its own random target; touches never shoot submarines (en/jp/zh). Sub-fleet attacks use torpedo targeting.
    let targets = enemyFleet.filter((d) => isAlive(d) && !isSub(d)
      && !(plan.kind === 'subFleetAttack' && phase === 'day' && d.isInstallation));
    if (!targets.length) break; // every target sunk: the remaining shots are skipped
    // Wave 62 (audit62 D3): 第百一号輸送艦 keeps her installation priority in a special attack (ww)
    if (prefersInstallations(atk) && targets.some((d) => d.isInstallation)) targets = targets.filter((d) => d.isInstallation);
    const tag = { special: plan.kind, specialShot: k + 1 };
    if (nightShot) { nightShot(atk, targets, plan.mults[k], plan.accMult, tag, plan.kind); continue; }
    const target = pickTarget(targets, enemyForm, enemyFleet.length);
    if (plan.kind === 'subFleetAttack') {
      doSubFleetAttackShot(atk, target, allyFleet.length, enemyFleet.length, allyForm, enemyForm, false, plan.mults[k], ev, tag);
    } else {
      doDayShellAttack(atk, enemyFleet, allyFleet, allyForm, enemyForm, engMod, airState, ev, { target, mult: plan.mults[k], accMult: plan.accMult, tag });
    }
  }
}

// One submarine-fleet-attack torpedo (潜水艦隊攻撃): post-cap x(1.2 + 0.04 sqrt(Lv)), no formation / engagement modifier
// (en/zh/jp「昼夜問わずキャップ後補正」). Day: torpedo power (Torp + improvement + 5, cap 180). Night: FP + Torp (+ contact), cap 360.
function doSubFleetAttackShot(atk, target, atkFleetLen, defFleetLen, atkForm, defForm, isNight, mult, ev, tag, nightOpts = {}) {
  if (!isAlive(atk) || !target || !isAlive(target)) return;
  const d = dmgState(atk);
  let improvPow = 0;
  for (const e of atk.equips) if ((e.lv || 0) > 0 && e.type2 === ETYPE.SS_TORP) improvPow += 0.2 * e.lv;
  let power;
  let hitRes;
  if (isNight) {
    const base = atk.baseFp + atk.eqFp + atk.baseTorp + atk.eqTorp + improvPow + (nightOpts.nrPower || 0);
    power = applyCap(base * (d === 2 ? 0.7 : d === 3 ? 0.4 : 1.0), CAPS.NIGHT);
    hitRes = calcHitAndCrit(atk, target, 69 + (nightOpts.star ? 5 : 0), atkForm.nightAcc || 1.0, defForm.nightEva || 1.0, {
      defFormId: defForm.id, isNight: true, phaseBaseMult: nightOpts.nrAccMult || 1.0, critCoeff: 1.5 + (nightOpts.nrCritConst || 0),
    });
  } else {
    power = applyCap((atk.baseTorp + atk.eqTorp + improvPow + 5) * (d === 2 ? 0.8 : d === 3 ? 0.0 : 1.0), CAPS.TORPEDO);
    hitRes = calcHitAndCrit(atk, target, 85, atkForm.torpAcc || 1.0, defForm.torpEva || 1.0, { isTorp: true, torpPower: power, critCoeff: 1.5, defFormId: defForm.id });
  }
  const { hit, crit, hitRatePct, critRatePct } = hitRes;
  const phase = isNight ? 'night' : 'shell';
  const dmgOut = ev ? { raw: 0, dealt: 0 } : null;
  if (!hit) {
    applyDamage(target, 0, atk.ammoPct, true, atk, 0, dmgOut);
    if (ev) ev({ type: 'attack', phase, cat: 'torp', ...tag, attacker: atk, defender: target, hit: false, crit: false, isScratch: true, isSpecial: true, hitRatePct, critRatePct, rawDamage: dmgOut.raw, dealt: dmgOut.dealt });
    return;
  }
  // PT (Wave 62 audit62 N4): the sub-fleet-attack multiplier and the historical bonus go into X before the PT formula
  const ptT = isPtBoat(target);
  let finalPow = ptT ? calcPtPower(Math.floor(power) * mult * histMultOf(atk), atk, isNight ? 'night' : 'torp') : Math.floor(power) * mult;
  if (crit) finalPow = Math.floor(finalPow * 1.5);
  applyDamage(target, finalPow, atk.ammoPct, true, atk, 0, dmgOut, ptT);
  if (ev) ev({ type: 'attack', phase, cat: 'torp', ...tag, attacker: atk, defender: target, hit: true, crit, isScratch: false, isSpecial: true, hitRatePct, critRatePct, rawDamage: dmgOut.raw, dealt: dmgOut.dealt, postMult: mult });
}

// Wave 62 (audit62 D8): order of ships with EQUAL range (first shelling round, OASW). en Shooting_Order_and_Targeting §Range Tie
// Randomness: not uniform — "caused by the PHP 5's implementation of quicksort": the middle index (floored) as the pivot, a
// random tie-breaker between two elements of the same value (here: 50 / 50 each comparison), the Hoare partition (zend_qsort,
// reverse-engineered: Dube116 / kc3kai simulators). It reproduces en's flagship-first table (A/A/B/B/B/B 46.875 %, A/A/C/B/C/C
// 43.75 %, A/A/C/B/B/C 37.5 %, A/A/C/B/B/B 25 %, 2 or 3 equal ranges alone 50 %; reference audit62 ver8/qs.js). Before: a uniform
// shuffle (one random key per ship). Which ships take part in the sort "?": the ships enrolled for the phase (en: shelling skips
// ships unable to attack), in fleet order. `a` is sorted in place by descending `r`.
function zendQsort(a, cmp) {
  if (a.length < 2) return a;
  const bs = [0], es = [a.length - 1];
  const sw = (i, j) => { const t = a[i]; a[i] = a[j]; a[j] = t; };
  for (let loop = 0; loop >= 0; --loop) {
    let begin = bs[loop], end = es[loop];
    while (begin < end) {
      sw(begin, begin + ((end - begin) >> 1));
      let s1 = begin + 1, s2 = end;
      for (;;) {
        for (; s1 < s2 && cmp(a[begin], a[s1]) > 0; s1++);
        for (; s2 >= s1 && cmp(a[s2], a[begin]) > 0; s2--);
        if (s1 >= s2) break;
        sw(s1, s2); s1++; s2--;
      }
      sw(begin, s2);
      const p = s2;
      if (p - begin <= end - p) {
        if (p + 1 < end) { bs[loop] = p + 1; es[loop++] = end; }
        end = p - 1;
      } else {
        if (p - 1 > begin) { bs[loop] = begin; es[loop++] = p - 1; }
        begin = p + 1;
      }
    }
  }
  return a;
}
const rangeTieCmp = (x, y) => (x.r === y.r ? (Math.random() < 0.5 ? 1 : -1) : y.r - x.r);
// ships -> range order (descending range, PHP-quicksort ties); one random draw per tied comparison only
const sortByRange = (ships) => zendQsort(ships.map((s) => ({ s, r: s.range || 0 })), rangeTieCmp).map((x) => x.s);

function runShellingRound(allyFleet, enemyFleet, allyForm, enemyForm, engMod, airState, byRange, ev = null, bctx = null) {
  // Nothing to shell once one side is wiped out (e.g. enemy fleet sunk during opening phases / round 1): no phase event, no queue.
  if (!enemyFleet.some(isAlive) || !allyFleet.some(isAlive)) return;
  if (ev) ev({ type: 'phase', phase: 'shell' });
  const skR = SK.SHELL + 2 * Math.min(shellRoundNo++, 3);
  useStream(skR);
  const buildQueue = (fleet, defenders) => {
    const defHasAliveInstall = defenders.some((d) => isAlive(d) && d.isInstallation);
    const enrolled = fleet.filter((s) => {
      if (!isAlive(s)) return false;
      if (isSub(s)) return defHasAliveInstall && hasAmpTank(s);
      // (Wave 62 D1: a carrier-style 補給艦 unable to carrier-shell still takes its turn when it can attack a living submarine)
      if (isCarrierStyleShelling(s) && !canCarrierShell(s)) return isAoCarrierStyle(s) && defenders.some((d) => isAlive(d) && isSub(d)) && canAttackSub(s);
      if (!isCarrierStyleShelling(s) && (s.range || 0) <= 0) return false;
      return true;
    });
    // Wave 62 (audit62 D8): range order with PHP-quicksort ties (was a uniform shuffle drawn for every ship); round 2 = fleet order
    return byRange ? sortByRange(enrolled) : enrolled;
  };
  const aQueue = buildQueue(allyFleet, enemyFleet);
  // Enemy combined fleet (wave L2): the shooters may differ from the targetable fleet (shelling vs both: the main fleet fires).
  const eQueue = buildQueue((CFX !== null && CFX.shellShooters) ? CFX.shellShooters : enemyFleet, allyFleet);
  const maxLen = Math.max(aQueue.length, eQueue.length);
  for (let i = 0; i < maxLen; i++) {
    // Enemy combined fleet: the round ends once the targeted enemy fleet is wiped (wikiwiki「連合艦隊」).
    if (CFX !== null && !enemyFleet.some(isAlive)) break;
    if (aQueue[i]) {
      useStream(skR + 1, aQueue[i]);
      // Flagship turn: ship special attacks are rolled first (before the flagship's own ASW priority — en: a Yamato K2J with
      // ASW gear still fires its touch against a fleet mixed with submarines).
      const fired = aQueue[i] === allyFleet[0] && tryDaySpecialAttack(aQueue[i], allyFleet, enemyFleet, allyForm, enemyForm, engMod, airState, ev, bctx);
      if (!fired) doDayShellAttack(aQueue[i], enemyFleet, allyFleet, allyForm, enemyForm, engMod, airState, ev);
    }
    if (eQueue[i]) {
      useStream(skR + 1, eQueue[i]);
      doDayShellAttack(eQueue[i], allyFleet, enemyFleet, enemyForm, allyForm, engMod, airState, ev);
    }
  }
}

// Per wiki (zh.kcwiki / wikiwiki.jp): Generic night special attack type is MUTUALLY EXCLUSIVE by equipment setup BEFORE rolling,
// ordered by descending base multiplier: 主主主(2.0) > 主主副(1.75) > 雷雷(1.5) > 主雷(1.3) > 连击(1.2) > 通常攻击(1.0).
// A failed generic Cut-In NEVER falls back to Night Double Attack.
function classifyNightAttack(mainCnt, secCnt, torpCnt) {
  if (mainCnt >= 3) return 'MAIN_CI';
  if (mainCnt >= 2 && secCnt >= 1) return 'MAIN_SEC_CI';
  if (torpCnt >= 2) return 'TORP_CI';
  if (mainCnt >= 1 && torpCnt >= 1) return 'MIXED_CI';
  if (mainCnt >= 2 || (mainCnt === 1 && secCnt >= 1) || secCnt >= 2) return 'DA';
  return 'SINGLE';
}

// Original-type night attacks (single roll of the top-most eligible type). coeff = 種別係数 (rate = CI項 / coeff, uncapped);
// acc = night CI accuracy multiplier (three-site choice documented in doNightAttack); DA uses a fixed ~99% rate (en).
const NIGHT_GENERIC_ATTACKS = {
  MAIN_CI:     { coeff: 140, hits: 1, mult: 2.0,  acc: 1.5 },
  MAIN_SEC_CI: { coeff: 130, hits: 1, mult: 1.75, acc: 1.5 },
  TORP_CI:     { coeff: 122, hits: 2, mult: 1.5,  acc: 1.5 },
  MIXED_CI:    { coeff: 115, hits: 2, mult: 1.3,  acc: 1.5 },
  DA:          { rate: 0.99, hits: 2, mult: 1.2,  acc: 1.1 },
};
// Lookout CI modifiers for original/DD/sub night CIs (wikiwiki「夜戦」*51/*52, zh.kcwiki, en): 熟練見張員 +5 on any ship type;
// 水雷戦隊 熟練見張員 +8 on DD/CL/CLT only (+0 otherwise); both on DD/CL/CLT are ADDED (+13, jp *51).
function calcNightLookoutBonus(atk) {
  let hasSkilled = false, hasTorpSqd = false;
  for (const e of (atk.equips || [])) {
    if (!e || e.type2 !== ETYPE.LOOKOUT) continue;
    if (e.id === TORP_SQD_LOOKOUT_ID) hasTorpSqd = true; else hasSkilled = true;
  }
  return (hasSkilled ? 5 : 0) + (hasTorpSqd && (atk.stype === STYPE.DD || atk.stype === STYPE.CL || atk.stype === STYPE.CLT) ? 8 : 0);
}

// Per wiki (zh.kcwiki / wikiwiki.jp): DD-exclusive Night Special Cut-Ins roll in multi-roll cascade
// (主魚電 > 魚見電 > 魚魚水 > 魚水桶) BEFORE falling through to generic night CI!
// 2-hit chance requires DD Lv >= 80. Implemented with the en.kancollewiki values: 主魚電 65%, 魚見電 50%, 魚魚水 87.5%, 魚水桶 ~55%.
// (zh.kcwiki lists single:double ratios 主魚電 1:2 (66.7%), 魚見電 1:1, 魚魚水 1:8 (88.9%), 魚水桶 45:55 — close but not identical.)
// Trigger rates are NOT capped at 95%: wikiwiki「夜戦」注 *58 (主魚電 500/500 at CI項 115) and zh「理论上可以达到100%」.
function rollDDNightSpecialCI(atk, mainCnt, torpCnt, ciScore) {
  if (atk.stype !== STYPE.DD) return null;
  const surfRadarCnt = atk.equips.filter((e) => isRadar(e) && (e.los || 0) >= 5).length;
  const anyLookoutCnt = atk.equips.filter((e) => e.type2 === ETYPE.LOOKOUT).length;
  const torpSqdLookoutCnt = atk.equips.filter((e) => e.id === TORP_SQD_LOOKOUT_ID).length;
  const drumCnt = atk.equips.filter((e) => e.type2 === ETYPE.DRUM || e.id === 75).length;
  const d2Cnt = atk.equips.filter((e) => e.id === GUN_D2_ID).length;
  const d3Cnt = atk.equips.filter((e) => e.id === GUN_D3_ID).length;
  const dTotal = d2Cnt + d3Cnt;
  // zh.kcwiki exact D-gun factors: 1x D=1.25, 2x D=1.40; D3 extra: 1x D3=1.05, 2x D3=1.10 (D2+D3=1.47, 2xD3=1.54)
  const dGunMult = dTotal === 0
    ? 1.0
    : (dTotal >= 2 ? 1.40 : 1.25) * (d3Cnt >= 2 ? 1.10 : d3Cnt === 1 ? 1.05 : 1.0);
  const isLv80 = (atk.lv || 1) >= 80;

  // 1. 主魚電 (Main + Torp + Surface Radar los>=5): base 1.3 * dGunMult, denom 115, accMult 1.1, Lv80+ 65% 2-hit
  if (mainCnt >= 1 && torpCnt >= 1 && surfRadarCnt >= 1) {
    if (Math.random() < ciScore / 115) {
      return { type: 'DD_MTR', hits: (isLv80 && Math.random() < 0.65) ? 2 : 1, mult: 1.3 * dGunMult, accMult: 1.1 };
    }
  }
  // 2. 魚見電 (Torp + Lookout + Surface Radar los>=5): base 1.2 * dGunMult, denom 140, accMult 1.2, Lv80+ 50% 2-hit
  // D-gun factor applies to EVERY DD (wikiwiki「夜戦」1.5/1.68/1.575/1.768/1.848, zh.kcwiki same table, no ship-class limit).
  // The only restriction is the double-D-gun rows' note「4スロ駆逐のみ」(jp *24/*28/*30) / en footnote (秋月型改二, Mogador改,
  // Ташкент改 only), which is a slot-count consequence (2 D guns + torp + lookout + radar = 5 items), so no class check is needed.
  if (torpCnt >= 1 && anyLookoutCnt >= 1 && surfRadarCnt >= 1) {
    if (Math.random() < ciScore / 140) {
      return { type: 'DD_TLR', hits: (isLv80 && Math.random() < 0.50) ? 2 : 1, mult: 1.2 * dGunMult, accMult: 1.2 };
    }
  }
  // 3. 魚魚水 (2x Torp + Torpedo Sqd Skilled Lookout 412): base 1.5, no D-gun factor, denom 126, accMult 1.37, Lv80+ 87.5% 2-hit
  // 種別係数: wikiwiki「夜戦」魚水魚カットイン 126 (*56) and zh.kcwiki 鱼水鱼CI 126; en lists 125 -> 126 (two sites).
  if (torpCnt >= 2 && torpSqdLookoutCnt >= 1) {
    if (Math.random() < ciScore / 126) {
      return { type: 'DD_TTL', hits: (isLv80 && Math.random() < 0.875) ? 2 : 1, mult: 1.5, accMult: 1.37 };
    }
  }
  // 4. 魚水桶 (Torp + Torpedo Sqd Skilled Lookout 412 + Drum): base 1.3, denom 122, accMult 1.2, Lv80+ 55% 2-hit
  if (torpCnt >= 1 && torpSqdLookoutCnt >= 1 && drumCnt >= 1) {
    if (Math.random() < ciScore / 122) {
      return { type: 'DD_TLD', hits: (isLv80 && Math.random() < 0.55) ? 2 : 1, mult: 1.3, accMult: 1.2 };
    }
  }
  return null;
}

// Per wiki (en.kancollewiki.net / zh.kcwiki): Submarine-dedicated Night Cut-Ins using Late-Model Sub Torpedoes (type2=32)
// - Late-model Sub Torp + Sub Radar (type2=51): 1.75x 2-hit, denom 105
// - 2x Late-model Sub Torp: 1.60x 2-hit, denom 110
function rollSubNightSpecialCI(atk, ciScore) {
  if (!isSub(atk)) return null;
  // Strictly Late-Model Sub Torpedoes ONLY (excludes non-late-model type2=32 torps 95/127/440/442/511!)
  const lateSubTorpCnt = atk.equips.filter((e) => LATE_SUB_TORP_IDS.has(e.id)).length;
  const subRadarCnt = atk.equips.filter((e) => e.type2 === ETYPE.SUB_RADAR).length;
  if (lateSubTorpCnt >= 1 && subRadarCnt >= 1) {
    if (Math.random() < ciScore / 105) { // uncapped like the other CIs (jp *58); sub-CI coefficients themselves are 要検証 on jp
      return { type: 'SUB_TORP_RADAR_CI', hits: 2, mult: 1.75, accMult: 1.5 };
    }
    return { type: 'SUB_CI_MISS', hits: 1, mult: 1.0, accMult: 1.0 };
  }
  if (lateSubTorpCnt >= 2) {
    if (Math.random() < ciScore / 110) {
      return { type: 'SUB_LATE_TORP_CI', hits: 2, mult: 1.60, accMult: 1.5 };
    }
    return { type: 'SUB_CI_MISS', hits: 1, mult: 1.0, accMult: 1.0 };
  }
  return null;
}

// --- Night Battle ---
// --- Ally carrier night attacks (wikiwiki「夜戦」航空母艦による夜間航空攻撃 / en Combat/Night_Battle Carrier Night Attacks /
// zh.kcwiki「夜战」航空母舰的夜间航空攻击). Three classes:
//  I   Night-shelling carriers (no conditions, chuuha OK): normal surface night attack formula; CVL / 加賀改二護 ASW first.
//  II  Ark Royal(改) + Swordfish (planes > 0, not chuuha): naked FP + Swordfish FP/Torp (+sqrt★), secondary-gun DA allowed.
//  III Night Air Attack (CNAA): CV/CVB/CVL (+ しまね丸改) with NOAP (or an intrinsic night carrier) and >= 1 active NF/NTB/NDB.
const NOAP_IDS = new Set([258, 259]); // 夜間作戦航空要員 / +熟練甲板員
const NIGHT_CARRIER_IDS = new Set([545, 599, 610, 883, 1036, 1008]); // Saratoga Mk.II / 赤城改二戊 / 加賀改二戊 / 龍鳳改二戊 / Independence Flight II / しまね丸改
const NIGHT_SHELL_CARRIER_IDS = new Set([432, 353, 529, 536, 889, 433, 646, 966, 735, 1025, 1030, 1055, 1060, 1061]); // Class I
const ARK_ROYAL_IDS = new Set([515, 393]);
const SWORDFISH_IDS = new Set([242, 243, 244]);
const NIGHT_FIGHTER_IDS = new Set([254, 255, 338, 339, 473]);
const NIGHT_TB_IDS = new Set([257, 344, 345, 373, 374, 389, 545]);
const NIGHT_DB_IDS = new Set([552, 557, 558]);
const NIGHT_OTHER_IDS = new Set([154, 242, 243, 244]); // 零戦62型(爆戦/岩井隊), Swordfish 系
const PHOTO_BOMBER_ID = 320; // 彗星一二型(三一号光電管爆弾搭載機)
const TBM_3W3S_ID = 389;
const GAMBIER_BAY_MK2_ID = 707;
const SHIMANE_MARU_KAI_ID = 1008;
function nightPlaneKind(e) {
  if (!e) return null;
  if (NIGHT_FIGHTER_IDS.has(e.id) || (e.icon === 45 && e.type2 === ETYPE.FIGHTER)) return 'NF';
  if (NIGHT_TB_IDS.has(e.id) || (e.icon === 46 && e.type2 === ETYPE.TORP_BOMBER)) return 'NTB';
  if (NIGHT_DB_IDS.has(e.id) || (e.icon === 58 && e.type2 === ETYPE.DIVE_BOMBER)) return 'NDB';
  if (e.id === PHOTO_BOMBER_ID) return 'PHOTO';
  if (NIGHT_OTHER_IDS.has(e.id)) return 'OTHER';
  return null;
}
// Class III eligibility: CV/CVL cannot at chuuha, CVB only stops at taiha; only NF / NTB / NDB with planes > 0 enable it
function canCarrierNightAirAttack(ship) {
  if (!ship || isAbyssal(ship) || !isAlive(ship)) return false;
  const id = ship.masterId || 0;
  if (!isCarrier(ship) && id !== SHIMANE_MARU_KAI_ID) return false;
  if (ship.stype === STYPE.CVB ? isTaiha(ship) : isChuuhaOrWorse(ship)) return false;
  if (!NIGHT_CARRIER_IDS.has(id) && !ship.equips.some((e) => e && NOAP_IDS.has(e.id))) return false;
  return ship.equips.some((e, i) => (ship.planes[i] || 0) > 0 && ['NF', 'NTB', 'NDB'].includes(nightPlaneKind(e)));
}
function canArkRoyalSwordfishNight(ship) {
  return !!ship && !isAbyssal(ship) && isAlive(ship) && ARK_ROYAL_IDS.has(ship.masterId || 0) && !isChuuhaOrWorse(ship)
    && ship.equips.some((e, i) => e && SWORDFISH_IDS.has(e.id) && (ship.planes[i] || 0) > 0);
}
const isNightShellCarrier = (ship) => !!ship && !isAbyssal(ship) && NIGHT_SHELL_CARRIER_IDS.has(ship.masterId || 0);
// Whether an ally ship can act in night battle at all (used for the night-battle entry check)
function canAllyActAtNight(ship) {
  if (!isAlive(ship) || isTaiha(ship)) return false;
  if (!isCarrier(ship)) return true;
  return canCarrierNightAirAttack(ship) || canArkRoyalSwordfishNight(ship) || isNightShellCarrier(ship);
}
// CNAA base attack power (pre-cap, before CI / formation / damage modifiers)
function calcCarrierNightAirPower(ship, isVsInstall, contactPower) {
  let sum = 0, slotMod = 0;
  const counts = { NF: 0, NTB: 0, NDB: 0, PHOTO: 0, OTHER: 0 };
  ship.equips.forEach((e, i) => {
    const n = ship.planes[i] || 0;
    const kind = nightPlaneKind(e);
    if (!kind || n <= 0) return;
    counts[kind]++;
    const fp = e.fp || 0, tp = e.torp || 0, db = e.bomb || 0, asw = e.asw || 0;
    // 対地 (wikiwiki「対地攻撃」): 素火力 + (夜間飛行機の火力 + 爆装) — torpedo is dropped vs installations;
    // TBM-3W+3S contributes torpedo only (not bomb) to the stat sum vs ships (wikiwiki「夜戦」注 *69)
    if (isVsInstall) sum += fp + db;
    else sum += fp + tp + (e.id === TBM_3W3S_ID ? 0 : db);
    const isCore = kind === 'NF' || kind === 'NTB' || kind === 'NDB';
    const A = isCore ? 3 : 0;
    const B = isCore ? 0.45 : 0.3;
    slotMod += A * n + B * (fp + tp + db + asw) * Math.sqrt(n) + Math.sqrt(e.lv || 0);
  });
  // Visible bonuses: jp/zh only name 「艦攻の雷装ボーナス」; en lists TP_fit + DB_fit from night planes / 熟練甲板要員+.
  // Per-equipment bonus sources are not tracked, so the ship's aggregate torp (vs ships) + bomb visible bonus is used
  // whenever a core night plane is active (approximation; common night-carrier setups carry 0 torp/bomb bonus).
  const hasCore = counts.NF + counts.NTB + counts.NDB > 0;
  const fitBonus = hasCore ? ((isVsInstall ? 0 : (ship.bonusTorp || 0)) + (ship.bonusBomb || 0)) : 0;
  // en (yukicacoon) adds the ship's naked torpedo (TP_ship) — only Béarn amélioration has one among carriers; jp/zh silent
  const shipTorp = isVsInstall ? 0 : (ship.baseTorp || 0);
  return { base: (ship.baseFp || 0) + shipTorp + sum + fitBonus + slotMod + (contactPower || 0), counts };
}
// CVNCI multiroll table (wikiwiki「夜戦」夜襲カットイン + zh.kcwiki「夜战」; top-to-bottom, each eligible type rolled until one succeeds).
// en merges the 1.20 night-bomber rows into one "NDB-icon (incl. Photobomber) + any NF/NTB/NDB" roll (so 2 NDB alone would
// trigger there); jp/zh list them separately (攻彗 needs NF=0, no 爆爆 row) and are followed here. Rates are uncapped (jp 注 *58).
function rollCarrierNightCI(counts, ciScore) {
  const totalNight = counts.NF + counts.NTB + counts.NDB + counts.PHOTO + counts.OTHER;
  const table = [
    [counts.NF >= 2 && counts.NTB >= 1, 1.25, 105],
    [counts.NF >= 1 && counts.NTB >= 1, 1.20, 120],
    [counts.NF >= 1 && counts.PHOTO >= 1, 1.20, 120],
    [counts.NF === 0 && counts.NTB >= 1 && counts.PHOTO >= 1, 1.20, 120],
    [counts.NF >= 1 && counts.NDB >= 1, 1.20, 120],
    [counts.NTB >= 1 && counts.NDB >= 1, 1.20, 120],
    [counts.NDB >= 1 && counts.PHOTO >= 1, 1.20, 120],
    [counts.NF >= 1 && totalNight >= 3, 1.18, 130],
  ];
  for (const [ok, mult, coeff] of table) {
    if (ok && Math.random() < ciScore / coeff) return mult;
  }
  return 1.0;
}

// Night Zuiun Cut-in setup (wikiwiki「夜戦」/ zh.kcwiki「夜战」; en「Combat/Night_Battle」Night Zuiun Cut-in):
//  - ship types: 軽巡・航巡・航戦・水母 (jp *53 / zh). Divergence: en also lists CLT -> excluded (jp + zh agree).
//  - 主砲 x2 + 試製 夜間瑞雲(攻撃装備) (id 490, planes > 0): 1 機 1.24 / 1 機 + 素索敵5以上の電探 1.28 / 2 機 1.32 / 2 機 + 電探 1.36.
//  - 種別係数 135 (all three sites). Multi-roll: rolled first; on failure the ship still rolls generic CI / Double Attack (jp/zh).
//  - Divergence: en adds "the ship must not be more than shouha" -> adopted (jp/zh silent, not contradicting).
const NIGHT_ZUIUN_IDS = new Set([490]); // 試製 夜間瑞雲(攻撃装備) — the only night seaplane bomber in api_start2
const NIGHT_ZUIUN_STYPES = new Set([STYPE.CL, STYPE.CAV, STYPE.BBV, STYPE.AV]);
const NIGHT_ZUIUN_CI_COEFF = 135;
// Accuracy multiplier: jp/zh unknown, en「1.02~1.11」-> 1.05 (inside the en range; not verified).
const NIGHT_ZUIUN_ACC_MULT = 1.05;
// Ships whose master initial FP and Torpedo are both 0 (api_houg[0] + api_raig[0] === 0) and that are not carriers:
// Luigi Torelli改 605, C.Cappellini改 731, 宗谷 645/650 (wikiwiki「夜戦」: 火力と雷装の初期値がともに0の艦娘は夜戦攻撃が行えない).
const ZERO_INIT_FP_TORP_IDS = new Set([605, 731, 645, 650]);
function getNightZuiunSetup(atk) {
  if (!atk || !NIGHT_ZUIUN_STYPES.has(atk.stype) || isChuuhaOrWorse(atk)) return null;
  const mainCnt = atk.equips.filter(isMainGun).length;
  if (mainCnt < 2) return null;
  const zCnt = atk.equips.filter((e, i) => e && NIGHT_ZUIUN_IDS.has(e.id) && (atk.planes[i] || 0) > 0).length;
  if (zCnt < 1) return null;
  const hasRadar = atk.equips.some((e) => e && isRadar(e) && (e.los || 0) >= 5);
  const mult = zCnt >= 2 ? (hasRadar ? 1.36 : 1.32) : (hasRadar ? 1.28 : 1.24);
  return { zCnt, hasRadar, mult };
}

function runNightBattle(allyFleet, enemyFleet, allyForm, enemyForm, airState, isNightStartNode = false, nightEngMod = 1.0, ev = null, bctx = null) {
  if (ev) ev({ type: 'phase', phase: 'night' });
  // Per en.kancollewiki.net: Large Searchlight takes priority over Small Searchlight when both are present (hp >= 2)
  const pickActiveSL = (fleet) =>
    fleet.find((s) => s.hp >= 2 && s.equips.some((e) => e.type2 === ETYPE.LARGE_SEARCHLIGHT))
    || fleet.find((s) => s.hp >= 2 && s.equips.some((e) => e.type2 === ETYPE.SEARCHLIGHT))
    || null;
  useStream(SK.NIGHT);
  const allySL = pickActiveSL(allyFleet);
  const enemySL = pickActiveSL(enemyFleet);
  // Star Shell: HP >= 5, 70% proc rate (en/wikiwiki「照明弾」)
  useStream(SK.NIGHT_STAR, null, 1);
  const allyStar = allyFleet.some((s) => s.hp >= 5 && s.equips.some((e) => e.type2 === ETYPE.STAR_SHELL) && Math.random() < 0.70);
  useStream(SK.NIGHT_STAR, null, 2);
  const enemyStar = enemyFleet.some((s) => s.hp >= 5 && s.equips.some((e) => e.type2 === ETYPE.STAR_SHELL) && Math.random() < 0.70);

  // Night Recon (夜间触接): eligible on AS+(1), AS(2), AD(4), or night-start node; proc = 4 * floor(sqrt(los * lv)) %
  // Power bonus: +5 / +7 / +9; Accuracy multiplier on (69 + star): 1.10 / 1.15 / 1.20;
  // Critical rate constant Const_contact added to night critCoeff (1.5 + 0.07 / 0.14 / 0.21 per en wiki)!
  useStream(SK.NIGHT_RECON);
  let allyNightReconPower = 0;
  let allyNightReconAccMult = 1.0;
  let allyNightReconCritConst = 0;
  // Practice battles: same rule for our side (Wave 62 audit62 S4: ww「演習」§航空戦関連 / ww「九八式水上偵察機(夜偵)」— at air parity
  // only the practice OPPONENT may get the night contact, source x.com/CainRavenK 2019-04-27; the zh / ww 夜戦 tables list 演習
  // parity 〇 without saying which side). The opponent's night contact is not modelled (pvp.js NOT_MODELLED).
  if (isNightStartNode || airState === 1 || airState === 2 || airState === 4) {
    for (const s of allyFleet) {
      if (!isAlive(s)) continue;
      for (let i = 0; i < s.equips.length; i++) {
        const e = s.equips[i];
        if ((s.planes[i] || 0) > 0 && isNightRecon(e)) {
          const proc = (4 * Math.floor(Math.sqrt(Math.max(1, e.los || 3) * s.lv))) / 100;
          if (Math.random() < proc) {
            const acc = e.acc || 0;
            const pBonus = acc >= 3 ? 9 : acc === 2 ? 7 : 5;
            const aMult = acc >= 3 ? 1.20 : acc === 2 ? 1.15 : 1.10;
            const cConst = acc >= 3 ? 0.21 : acc === 2 ? 0.14 : 0.07;
            if (pBonus > allyNightReconPower) {
              allyNightReconPower = pBonus;
              allyNightReconAccMult = aMult;
              allyNightReconCritConst = cConst;
            }
          }
        }
      }
    }
  }

  // starRef: mutable { ally, enemy } star-shell state (a triggered Night Zuiun CI drops a star shell for its side, en「Night Battle」).
  // touchShot (optional) = one shot of a ship special attack { target, mult, accMult, tag }: the shooter's normal night chain with
  // the touch multiplier as the pre-cap CI multiplier (night touches are キャップ前), scratch on miss; taiha escorts still fire (Nelson).
  const doNightAttack = (atk, defenders, atkFleetLen, atkForm, defForm, hasSL, hasStar, nrPower, nrAccMult, nrCritConst, oppSL, oppStar, starRef = null, touchShot = null) => {
    if (!isAlive(atk) || (isTaiha(atk) && !touchShot)) return;
    useStream(SK.NIGHT_ATK, atk);
    // Abyssal carriers with nightattack: true (ヲ級flagship, ヌ級flagship, etc.) can shell at night unless Taiha!
    const canAbyssalCarrierNight = isCarrier(atk) && isAbyssal(atk) && !!atk.nightattack;
    const aliveSubs = defenders.filter((d) => isAlive(d) && isSub(d));
    const surfaceTargets = defenders.filter((d) => isAlive(d) && !isSub(d));
    const doNightSubAttack = () => {
      const subTarget = pickTarget(aliveSubs, defForm, defenders.length);
      // Normal ASW damage on night-start nodes and in the night after an enemy-combined-fleet day battle (wave L2, CFX.nightAswFull).
      if (isNightStartNode || (CFX !== null && CFX.nightAswFull === true)) { doASWAttack(atk, subTarget, atkFleetLen, defenders.length, atkForm, defForm, nightEngMod, ev, 'night'); return; }
      const dmgOut = ev ? { raw: 0, dealt: 0 } : null;
      applyDamage(subTarget, 1, atk.ammoPct, true, atk, 0, dmgOut); // single-fleet night ASW does scratch only
      if (ev) ev({ type: 'nightAsw', attacker: atk, defender: subTarget, rawDamage: dmgOut.raw, dealt: dmgOut.dealt });
    };

    // Class III: Carrier Night Air Attack (ignores submarines; only surface targets)
    if (!touchShot && !isAbyssal(atk) && canCarrierNightAirAttack(atk)) {
      const id = atk.masterId || 0;
      // Gambier Bay Mk.II uniquely switches to an ASW (depth-charge) attack on submarines once CNAA-capable (wikiwiki / en)
      if (id === GAMBIER_BAY_MK2_ID && aliveSubs.length > 0) { doNightSubAttack(); return; }
      if (surfaceTargets.length > 0) { doCarrierNightAirAttack(atk, defenders, surfaceTargets, atkFleetLen, atkForm, defForm, hasSL, hasStar, nrPower, nrAccMult, nrCritConst, oppSL, oppStar); return; }
      // No surface target: Class I escort carriers fall back to their night ASW (en ASW Shelling_Conditions); others do nothing
      if (aliveSubs.length > 0 && ESCORT_NIGHT_ASW_IDS.has(id)) doNightSubAttack();
      return;
    }
    let swordfishNight = false;
    if (isCarrier(atk) && !isAbyssal(atk)) {
      if (canArkRoyalSwordfishNight(atk)) swordfishNight = true; // Class II
      else if (!isNightShellCarrier(atk)) return; // regular carriers cannot act at night
    } else if (isCarrier(atk) && !canAbyssalCarrierNight) {
      return;
    }
    // Abyssal light carriers that act at night (nightattack 1/3) with naked ASW > 0 attack submarines first
    // (kancolle-replay CVL.canASWNight: planeasw 2 -> statsBase.ASW > 0; wikiwiki「戦闘について」夜戦: 素の対潜値が1以上の艦は夜戦でも対潜攻撃を優先).
    if (canAbyssalCarrierNight && atk.stype === STYPE.CVL && aliveSubs.length > 0 && (atk.baseAsw || 0) > 0
      && !(atk.enemyFlags && atk.enemyFlags.canASW === false)) { doNightSubAttack(); return; }
    // KC3 nightattack 3 (軽母ヌ級改 / 護衛棲姫 / 護衛棲水姫 / 横浜岸壁棲姫 ...): surface night attack only when the opposing fleet
    // has an active searchlight (kancolle-replay kcsim.js nightPhaseTarget: `ship.nightattack != 3 || light`).
    if (isAbyssal(atk) && atk.nightattackType === 3 && !oppSL) return;

    // Night Zuiun Cut-in (wikiwiki「夜戦」/ zh.kcwiki「夜战」/ en「Combat/Night_Battle」Multiroll CI):
    // rolled BEFORE the ASW priority (jp/zh: 対潜攻撃「夜間瑞雲夜戦カットインが発動した場合は除く」) and before original-type CIs;
    // on failure the ship falls through to its normal action (ASW if subs, else generic CI / Double Attack roll).
    const zuiun = (!touchShot && !swordfishNight && surfaceTargets.length > 0) ? getNightZuiunSetup(atk) : null;
    let zuiunTriggered = false;
    if (zuiun) {
      const zBase = atk.luck < 50
        ? 15 + atk.luck + Math.floor(0.75 * Math.sqrt(atk.lv))
        : 65 + Math.floor(Math.sqrt(atk.luck - 50)) + Math.floor(0.80 * Math.sqrt(atk.lv));
      // en trigger-rate table, Night Zuiun column: own searchlight -10 & own star shell -10 (instead of +7/+4),
      // 熟練見張員 +8 (instead of +5), 水雷戦隊熟練見張員 0; enemy searchlight -5 / star shell -10 as usual.
      // jp/zh only list the generic modifiers; zh notes「照明弹的触发会降低夜战瑞云CI的触发率」-> en values adopted.
      const hasSkilledLookout = atk.equips.some((e) => e && e.type2 === ETYPE.LOOKOUT && e.id !== TORP_SQD_LOOKOUT_ID);
      const zScore = zBase + (atk.isFlagship ? 15 : 0)
        - (hasSL ? 10 : 0) - (hasStar ? 10 : 0) + (hasSkilledLookout ? 8 : 0)
        - (oppSL ? 5 : 0) - (oppStar ? 10 : 0);
      zuiunTriggered = Math.random() < zScore / NIGHT_ZUIUN_CI_COEFF;
    }

    // Wave 62 (audit62 D7): an Amagiri-marked ship shoots a living PT first at night too "?" (before the submarine priority)
    const amagiriPt = (!touchShot && !zuiunTriggered && !swordfishNight) ? pickAmagiriPtTarget(atk, defenders, defForm) : null;
    if (!amagiriPt && !touchShot && !zuiunTriggered && !swordfishNight && aliveSubs.length > 0 && canAttackSubAtNight(atk)) { doNightSubAttack(); return; }
    // Per wiki: ships with 0 total FP + Torp (e.g. 輸送ワ級 normal 1513) do not perform surface attacks in night battle
    if (!swordfishNight && (atk.baseFp + atk.eqFp + atk.baseTorp + atk.eqTorp) <= 0) return;
    // wikiwiki「夜戦」: 火力と雷装の初期値がともに0の艦娘は夜戦攻撃が行えない (改装直後の初期値も同様) — e.g. Luigi Torelli改 (605) /
    // C.Cappellini改 (731) whose modernised FP/Torp is > 0 but whose master initial houg[0]+raig[0] is 0 (carriers handled above).
    if (!isAbyssal(atk) && ZERO_INIT_FP_TORP_IDS.has(atk.masterId || 0)) return;
    if (!surfaceTargets.length) return;

    // Target-independent equipment terms
    let nightImprovAcc = 0;
    for (const e of atk.equips) {
      const lv = e.lv || 0;
      if (lv <= 0) continue;
      // Night battle accuracy improvement (en Improvement / zh.kcwiki「命中与回避」):
      // Surface radar (acc>=3): 1.6*sqrt(★); other radar: 1.3*sqrt(★); eligible surface/torp combat gear: 1.3*sqrt(★).
      // Excludes all aircraft/recons, AA guns, sonars, DCs, turbines, bulges, drums, star shells, etc.
      if (isRadar(e)) {
        nightImprovAcc += ((e.acc || 0) >= 3 ? 1.6 : 1.3) * Math.sqrt(lv);
      } else if (
        isMainGun(e) || e.type2 === ETYPE.SECONDARY_GUN
        || e.type2 === ETYPE.TORPEDO || e.type2 === ETYPE.SS_TORP || e.type2 === ETYPE.MIDGET_SUB
        || e.type2 === ETYPE.AP_SHELL || e.type2 === ETYPE.TYPE3_SHELL
        || isSearchlight(e) || e.type2 === ETYPE.LOOKOUT || e.type2 === ETYPE.AAFD
        || e.type2 === ETYPE.ANTI_GROUND_ROCKET || e.type2 === ETYPE.LANDING_CRAFT || e.type2 === ETYPE.AMP_TANK
        || e.type2 === ETYPE.COMMAND_FACILITY || e.type2 === ETYPE.SCAMP || e.type2 === ETYPE.SMOKE_GENERATOR
      ) {
        nightImprovAcc += 1.3 * Math.sqrt(lv);
      }
    }
    // Against installations at night: torpedo stat is 0, CI treats torpedoes as absent, and anti-install pre-cap applies (isNight=true disables day-only AB/Armed e bonus)!
    // Exception: 北端上陸姫 (installType 'northern') is NOT immune to the torpedo stat at night (en「Combat/Anti-Installation」Notes).
    // Class II Ark Royal Swordfish night attack: ONLY naked FP + Swordfish (FP + Torp + sqrt★), all other equipment / fit /
    // visible bonuses ignored; vs installations it is computed like vs ships (en Combat/Anti-Installation).
    // sqrt★: en includes Swordfish improvement (myteaGuard); zh lists 改修 as 無効, jp silent -> en followed.
    // Night contact constant is added (not an equipment stat; applies to every night attack). Vs installations the torpedo
    // stat is dropped like Class I night shelling (wikiwiki「対地攻撃」: Swordfish 夜戦も同様; 対地特効 itself 要検証 -> not applied).
    const isTorpImmune = (tgt) => !!tgt.isInstallation && tgt.installType !== 'northern';
    const calcRawNightBase = (tgt) => {
      const vsInstall = !!tgt.isInstallation;
      if (swordfishNight) {
        let sb = (atk.baseFp || 0) + (nrPower || 0);
        atk.equips.forEach((e, i) => {
          if (e && SWORDFISH_IDS.has(e.id) && (atk.planes[i] || 0) > 0) {
            sb += (e.fp || 0) + (vsInstall ? 0 : (e.torp || 0)) + Math.sqrt(e.lv || 0);
          }
        });
        return sb;
      }
      const improv = calcNightImprovFp(atk, vsInstall);
      if (vsInstall) {
        const pre = applyAntiInstallPreCap(atk.baseFp + atk.eqFp + improv + nrPower, atk, tgt, true);
        return isTorpImmune(tgt) ? pre : pre + atk.baseTorp + atk.eqTorp;
      }
      return atk.baseFp + atk.eqFp + atk.baseTorp + atk.eqTorp + improv + nrPower;
    };
    const fit = swordfishNight ? { fpBonus: 0, accBonus: 0 } : calcFitGunBonus(atk, true);
    // Swordfish night attack: plane proficiency affects crit rate & crit damage (incl. non-Swordfish TB/DB)
    const sfProf = swordfishNight ? calcCarrierProfBonuses(atk, null) : null;
    // Taiha only reaches here for a touch shot (Nelson escorts fire even when taiha): x0.4 like any taiha attack.
    // 【推断：三站未给出】en / wikiwiki / zh.kcwiki do not state whether a taiha escort's Touch shot gets the normal taiha
    // x0.4 damage modifier; applying the generic night-battle damage-state modifier is an inference (audit18 P3-4).
    const nightDmgMod = dmgState(atk) === 2 ? 0.7 : dmgState(atk) === 3 ? 0.4 : 1.0;
    const slExtraAcc = hasSL ? 7 : 0;

    // One night attack hit against `tgt` with pre-cap CI multiplier `mult` and accuracy CI multiplier `ciAccMult`.
    // targetHasActiveSL is evaluated once per attack (before its first hit), as before the refactor.
    const resolveNightHit = (tgt, mult, ciAccMult, isSpecialNight, starActive, targetHasActiveSL, extra = null) => {
      let formMod = atkForm.night;
      let formAcc = atkForm.nightAcc || 1.0;
      if (atkForm.isVanguard) {
        const main = isVanguardMain(atk.slotPos, atkFleetLen);
        formMod = main ? 0.5 : 1.0;
        formAcc = main ? 0.8 : 1.2;
        // en Modformation: Vanguard vs DD (incl. PT Imps) night accuracy x1.1 (0.88 / 1.32)
        if (tgt.stype === STYPE.DD) formAcc *= 1.1;
      }
      const vanguardDefHitMult = getVanguardHitMult(tgt, defenders.length, defForm);
      const power = applyCap(calcRawNightBase(tgt) * mult * formMod * nightDmgMod + fit.fpBonus, CAPS.NIGHT);
      const nightBaseConst = 69 + (starActive ? 5 : 0);
      const { hit, crit, hitRatePct, critRatePct } = calcHitAndCrit(atk, tgt, nightBaseConst, formAcc, defForm.nightEva || 1.0, {
        defFormId: defForm.id,
        isNight: true,
        phaseBaseMult: nrAccMult,
        accMult: ciAccMult,
        extraAcc: slExtraAcc,
        fitAcc: fit.accBonus,
        improvAcc: swordfishNight ? 0 : nightImprovAcc,
        vanguardDefHitMult,
        searchlightPenalty: targetHasActiveSL,
        critCoeff: 1.5 + (nrCritConst || 0),
        profCritRate: sfProf ? sfProf.profCritRate : 0,
      });
      const tag = extra || {};
      if (!hit) {
        // Wiki「伤害计算」「夜战」: Night CI / Night DA miss deals scratch damage (6-14% target HP)
        if (isSpecialNight) {
          const dmgOut = ev ? { raw: 0, dealt: 0 } : null;
          applyDamage(tgt, 0, atk.ammoPct, true, atk, 0, dmgOut);
          if (ev) ev({ type: 'attack', phase: 'night', cat: 'night', ...tag, attacker: atk, defender: tgt, hit: false, crit: false, isScratch: true, isSpecial: true, hitRatePct, critRatePct, rawDamage: dmgOut.raw, dealt: dmgOut.dealt });
        } else if (ev) {
          ev({ type: 'attack', phase: 'night', cat: 'night', ...tag, attacker: atk, defender: tgt, hit: false, crit: false, isScratch: false, isSpecial: false, hitRatePct, critRatePct, rawDamage: 0, dealt: 0 });
        }
        return;
      }
      // Supply depot post-cap C at night (en Anti-Installation table C; not for the Swordfish / carrier night air attacks).
      let finalPow = Math.floor((tgt.installType === 'depot' && !swordfishNight) ? power * calcDepotPostCapMult(atk) : power);
      // PT boats at night: (0.3X + √X + 10) × equipment × 0.6 (zh 伤害计算 §对PT补正 夜战; ja / en unverified "?"); Wave 62 (audit62
      // N4): X = floor(cap) × historical bonus (night CI multipliers are pre-cap), crit last — the same order as by day "?"
      const ptT = isPtBoat(tgt);
      if (ptT) finalPow = calcPtPower(finalPow * histMultOf(atk), atk, 'night');
      if (crit) finalPow = Math.floor(finalPow * 1.5 * (sfProf ? sfProf.profCritDmgMult : 1.0));
      const dmgOut = ev ? { raw: 0, dealt: 0 } : null;
      applyDamage(tgt, finalPow, atk.ammoPct, true, atk, 0, dmgOut, ptT);
      if (ev) ev({ type: 'attack', phase: 'night', cat: 'night', ...tag, attacker: atk, defender: tgt, hit: true, crit, isScratch: false, isSpecial: isSpecialNight, hitRatePct, critRatePct, rawDamage: dmgOut.raw, dealt: dmgOut.dealt });
    };

    if (touchShot) {
      const tgt = touchShot.target;
      if (!tgt || !isAlive(tgt)) return;
      resolveNightHit(tgt, touchShot.mult, touchShot.accMult || 1.0, true, hasStar, tgt.hp >= 2 && tgt.equips.some(isSearchlight), touchShot.tag);
      return;
    }

    if (zuiunTriggered) {
      // 2 shots, each at a random surface enemy (the same enemy may be hit twice; a sunk first target forces a new pick):
      // wikiwiki「夜戦」※2 / zh ※2 / en「Performs 2 attacks against random enemies」.
      // The CI drops a star shell for its side (en): +5 star accuracy const for its own shots and every later attack of that side.
      if (starRef) starRef[atk.isEnemy ? 'enemy' : 'ally'] = true;
      if (ev) ev({ type: 'special', kind: 'night', attacker: atk, triggered: true, nightZuiun: true, mult: zuiun.mult });
      for (let h = 0; h < 2; h++) {
        const tgts = defenders.filter((d) => isAlive(d) && !isSub(d));
        if (!tgts.length) break;
        const tgt = pickTarget(tgts, defForm, defenders.length, oppSL);
        resolveNightHit(tgt, zuiun.mult, NIGHT_ZUIUN_ACC_MULT, true, true, tgt.hp >= 2 && tgt.equips.some(isSearchlight), { nightZuiun: true });
      }
      return;
    }

    // Wave 62 (audit62 D3): 第百一号輸送艦 targets the installations first at night as well "?"
    const nightPool = (prefersInstallations(atk) && surfaceTargets.some((d) => d.isInstallation)) ? surfaceTargets.filter((d) => d.isInstallation) : surfaceTargets;
    const target = amagiriPt || pickTarget(nightPool, defForm, defenders.length, oppSL);
    const isVsInstall = !!target.isInstallation;
    const mainCnt = atk.equips.filter(isMainGun).length;
    const secCnt = atk.equips.filter((e) => e.type2 === ETYPE.SECONDARY_GUN).length;
    const rawTorpCnt = atk.equips.filter((e) => e.type2 === ETYPE.TORPEDO || e.type2 === ETYPE.SS_TORP).length;
    const torpCnt = isTorpImmune(target) ? 0 : rawTorpCnt;
    // Lookout CI modifiers: +5 / +8 stacking (see calcNightLookoutBonus; jp *51)
    const lookoutBonus = calcNightLookoutBonus(atk);

    const ciBase = atk.luck < 50
      ? 15 + atk.luck + Math.floor(0.75 * Math.sqrt(atk.lv))
      : 65 + Math.floor(Math.sqrt(atk.luck - 50)) + Math.floor(0.80 * Math.sqrt(atk.lv));
    const ciScore = ciBase
      + (atk.isFlagship ? 15 : 0)
      + (dmgState(atk) === 2 ? 18 : 0)
      + (hasSL ? 7 : 0) + (hasStar ? 4 : 0) + lookoutBonus
      - (oppSL ? 5 : 0) - (oppStar ? 10 : 0);

    // en Anti-Installation: DD special night CIs can trigger vs installations ONLY if the DD has a main gun equipped (mainCnt >= 1);
    // generic TORP_CI/MIXED_CI still treat torpCnt = 0 vs installations.
    // Trigger rates are uncapped (wikiwiki「夜戦」注 *58 / zh「理论上可以达到100%」); Double Attack stays at its fixed ~99% (en).
    // Night CI accuracy multipliers — three-site comparison (wikiwiki「命中と回避について」夜戦カットイン補正 / en Night Battle /
    // zh.kcwiki「夜战」「cut-in约为1.5倍、二连约为1.2倍」):
    //   主主主  jp(艦これ改) 1.5 | en 2.0 (vita) | zh ~1.5  -> 1.5
    //   主主副  jp(艦これ改) 1.65| en 1.5 (vita) | zh ~1.5  -> 1.5
    //   魚魚    jp 1.65 (browser 実測 *90) / 改 1.5 | en 1.5 | zh ~1.5 -> 1.5
    //   主魚    jp(艦これ改) 1.1 | en 1.5 (vita) | zh ~1.5  -> 1.5
    //   連撃    jp(艦これ改) 2.0 but jp text「連撃はカットインより命中率補正は低い」| en 1.1 | zh ~1.2 -> 1.1 (en; within jp's qualitative bound)
    let hits = 1, mult = 1.0, ciAccMult = 1.0;
    const ddSpecial = (!isVsInstall || mainCnt >= 1) ? rollDDNightSpecialCI(atk, mainCnt, rawTorpCnt, ciScore) : null;
    const subSpecial = (!ddSpecial && !isVsInstall) ? rollSubNightSpecialCI(atk, ciScore) : null;
    if (ddSpecial) {
      hits = ddSpecial.hits;
      mult = ddSpecial.mult;
      ciAccMult = ddSpecial.accMult;
    } else if (subSpecial) {
      hits = subSpecial.hits;
      mult = subSpecial.mult;
      ciAccMult = subSpecial.accMult;
    } else {
      const def = NIGHT_GENERIC_ATTACKS[classifyNightAttack(mainCnt, secCnt, torpCnt)];
      if (def && Math.random() < (def.coeff ? ciScore / def.coeff : def.rate)) { hits = def.hits; mult = def.mult; ciAccMult = def.acc; }
    }

    const isSpecialNight = mult > 1.0 || hits > 1;
    if (ev) ev({ type: 'special', kind: 'night', attacker: atk, triggered: isSpecialNight });
    // Per wiki: Searchlight *0.2 evasion penalty applies to EVERY ship equipped with an active Searchlight (hp >= 2), not only the first!
    const targetHasActiveSL = target.hp >= 2 && target.equips.some(isSearchlight);
    for (let h = 0; h < hits; h++) {
      if (!isAlive(target)) break;
      resolveNightHit(target, mult, ciAccMult, isSpecialNight, hasStar, targetHasActiveSL);
    }
  };

  // Class III Carrier Night Air Attack: single attack or CVNCI (1.25 / 1.20 / 1.18, pre-cap); proficiency acc / crit apply;
  // not affected by engagement; formation only via Vanguard; CVNCI accuracy multiplier is unknown on all three wikis (1.0).
  const doCarrierNightAirAttack = (atk, defenders, surfaceTargets, atkFleetLen, atkForm, defForm, hasSL, hasStar, nrPower, nrAccMult, nrCritConst, oppSL, oppStar) => {
    const target = pickTarget(surfaceTargets, defForm, defenders.length, oppSL);
    const isVsInstall = !!target.isInstallation;
    const { base, counts } = calcCarrierNightAirPower(atk, isVsInstall, nrPower);
    let formMod = atkForm.night;
    let formAcc = atkForm.nightAcc || 1.0;
    if (atkForm.isVanguard) {
      const main = isVanguardMain(atk.slotPos, atkFleetLen);
      formMod = main ? 0.5 : 1.0;
      formAcc = main ? 0.8 : 1.2;
      if (target.stype === STYPE.DD) formAcc *= 1.1;
    }
    const ciBase = atk.luck < 50
      ? 15 + atk.luck + Math.floor(0.75 * Math.sqrt(atk.lv))
      : 65 + Math.floor(Math.sqrt(atk.luck - 50)) + Math.floor(0.80 * Math.sqrt(atk.lv));
    const ciScore = ciBase + (atk.isFlagship ? 15 : 0) + (dmgState(atk) === 2 ? 18 : 0)
      + (hasSL ? 7 : 0) + (hasStar ? 4 : 0) - (oppSL ? 5 : 0) - (oppStar ? 10 : 0);
    const mult = rollCarrierNightCI(counts, ciScore);
    const isSpecialNight = mult > 1.0;
    const nightDmgMod = dmgState(atk) === 2 ? 0.7 : 1.0; // only CVB can still attack at chuuha
    const power = applyCap(base * mult * formMod * nightDmgMod, CAPS.NIGHT);
    const prof = calcCarrierProfBonuses(atk, null);
    if (ev) ev({ type: 'special', kind: 'night', attacker: atk, triggered: isSpecialNight, nightAir: true });
    const targetHasActiveSL = target.hp >= 2 && target.equips.some(isSearchlight);
    const { hit, crit, hitRatePct, critRatePct } = calcHitAndCrit(atk, target, 69 + (hasStar ? 5 : 0), formAcc, defForm.nightEva || 1.0, {
      defFormId: defForm.id,
      isNight: true,
      phaseBaseMult: nrAccMult,
      accMult: 1.0,
      extraAcc: hasSL ? 7 : 0,
      improvAcc: 0,
      vanguardDefHitMult: getVanguardHitMult(target, defenders.length, defForm),
      searchlightPenalty: targetHasActiveSL,
      critCoeff: 1.5 + (nrCritConst || 0),
      profAcc: prof.profAcc,
      profCritRate: prof.profCritRate,
    });
    if (!hit) {
      const dmgOut = ev ? { raw: 0, dealt: 0 } : null;
      if (isSpecialNight) applyDamage(target, 0, atk.ammoPct, true, atk, 0, dmgOut);
      if (ev) ev({ type: 'attack', phase: 'night', cat: 'night', nightAir: true, attacker: atk, defender: target, hit: false, crit: false, isScratch: isSpecialNight, isSpecial: isSpecialNight, hitRatePct, critRatePct, rawDamage: dmgOut ? dmgOut.raw : 0, dealt: dmgOut ? dmgOut.dealt : 0 });
      return;
    }
    let finalPow = Math.floor(power);
    const ptT = isPtBoat(target); // carrier night air attack vs PT: night formula "?" (Wave 62 N4: X incl. the historical bonus)
    if (ptT) finalPow = calcPtPower(finalPow * histMultOf(atk), atk, 'night');
    if (crit) finalPow = Math.floor(finalPow * 1.5 * prof.profCritDmgMult);
    const dmgOut = ev ? { raw: 0, dealt: 0 } : null;
    applyDamage(target, finalPow, atk.ammoPct, true, atk, 0, dmgOut, ptT);
    if (ev) ev({ type: 'attack', phase: 'night', cat: 'night', nightAir: true, attacker: atk, defender: target, hit: true, crit, isScratch: false, isSpecial: isSpecialNight, hitRatePct, critRatePct, rawDamage: dmgOut.raw, dealt: dmgOut.dealt, nightAirBase: base, nightAirMult: mult });
  };

  // Star-shell state is read per attacker so a Night Zuiun CI's dropped star shell affects every later attack of its side.
  const starRef = { ally: allyStar, enemy: enemyStar };
  // Ally flagship night turn: flagship touch (Big7 / Yamato / Richelieu / QE, shared once per sortie) -> Kongou-class night
  // touch (3 per sortie) -> submarine-fleet attack (opt-in) -> normal night attack. A fired special consumes the flagship's turn.
  const tryNightSpecial = () => {
    const flag = allyFleet[0];
    if (!bctx || bctx.practice || !flag || !isAlive(flag) || isTaiha(flag)) return false;
    useStream(SK.NIGHT_SPECIAL);
    const ctx = { formationId: allyForm.id, engagementId: bctx.engagementId, phase: 'night', isNightStart: isNightStartNode, state: bctx.state };
    let plan = SA.rollFlagshipTouch(allyFleet, enemyFleet, ctx) || SA.rollKongouTouch(allyFleet, enemyFleet, ctx);
    if (!plan && !bctx.subNightUsed) {
      plan = SA.rollSubFleetAttack(allyFleet, enemyFleet, ctx);
      if (plan) bctx.subNightUsed = true;
    }
    if (!plan) return false;
    const nightShot = (atk, targets, mult, accMult, tag, kind) => {
      const target = pickTarget(targets, enemyForm, enemyFleet.length, enemySL);
      if (kind === 'subFleetAttack') {
        doSubFleetAttackShot(atk, target, allyFleet.length, enemyFleet.length, allyForm, enemyForm, true, mult, ev, tag,
          { nrPower: allyNightReconPower, nrAccMult: allyNightReconAccMult, nrCritConst: allyNightReconCritConst, star: starRef.ally });
        return;
      }
      doNightAttack(atk, enemyFleet, allyFleet.length, allyForm, enemyForm, !!allySL, starRef.ally, allyNightReconPower, allyNightReconAccMult,
        allyNightReconCritConst, enemySL, starRef.enemy, starRef, { target, mult, accMult, tag });
    };
    executeSpecialPlan(plan, 'night', allyFleet, enemyFleet, allyForm, enemyForm, nightEngMod, airState, ev, bctx, nightShot);
    return true;
  };
  for (let i = 0; i < 6; i++) {
    if (allyFleet[i] && !(i === 0 && tryNightSpecial())) doNightAttack(allyFleet[i], enemyFleet, allyFleet.length, allyForm, enemyForm, !!allySL, starRef.ally, allyNightReconPower, allyNightReconAccMult, allyNightReconCritConst, enemySL, starRef.enemy, starRef);
    if (enemyFleet[i]) doNightAttack(enemyFleet[i], allyFleet, enemyFleet.length, enemyForm, allyForm, !!enemySL, starRef.enemy, 0, 1.0, 0, allySL, starRef.ally, starRef);
  }
}

// --- Victory Rank (wiki verified: air raid S<5%, single enemy no A, flag sunk with allySunk>=enemySunk -> C, strict E) ---
function calcVictoryRank(allyFleet, enemyFleet, allyStartHPs, enemyStartHPs, isAirRaid = false) {
  const allyInitTotal = allyStartHPs.reduce((a, b) => a + b, 0);
  const enemyInitTotal = enemyStartHPs.reduce((a, b) => a + b, 0);
  const allyDamageTaken = allyFleet.reduce((sum, s, i) => sum + Math.max(0, allyStartHPs[i] - s.hp), 0);
  const enemyDamageDealt = enemyFleet.reduce((sum, s, i) => sum + Math.max(0, enemyStartHPs[i] - s.hp), 0);
  const allySunk = allyFleet.filter((s) => s.hp <= 0).length;
  const enemySunk = enemyFleet.filter((s) => s.hp <= 0).length;
  const enemyFlagSunk = enemyFleet[0] && enemyFleet[0].hp <= 0;
  const Ne = enemyFleet.length;
  // wikiwiki「勝利条件」:
  // - Damage dealt to enemy < 0.05% is effectively 0% ("敵艦隊に与えたダメージ...0.05%未満は事実上0%"), so 1/2000 (0.05%) is NOT zeroed out.
  //   This 0.05% zeroing applies ONLY to damage dealt to enemy (allyEff), NOT to damage taken by player (enemyDmgPct)!
  // - Damage ratio truncates to 1 decimal place ("小数点第三を切り捨て", e.g., 2.450 -> 2.4 -> fails 2.5x threshold).
  // - Note ambiguity in wiki wording for 0-sunk B ("2.5倍超" vs 1-decimal truncation where 2.55 truncates to 2.5):
  //   we require raw ratio > 2.5 AND truncated ratio >= 2.5 (so exact 2.50 -> C, 2.51..2.59 -> B, 2.45 -> C).
  const allyDmgPct = enemyInitTotal > 0 ? (100 * enemyDamageDealt) / enemyInitTotal : 0;
  const enemyDmgPct = allyInitTotal > 0 ? (100 * allyDamageTaken) / allyInitTotal : 0;
  const allyEff = allyDmgPct >= 0.05 ? allyDmgPct : 0;
  const enemyEff = enemyDmgPct;
  const dmgRatio = allyEff === 0
    ? 0
    : (enemyEff === 0 ? Infinity : Math.floor((allyEff / enemyEff) * 10 + 1e-12) / 10);

  // Air Raid battle rank depends strictly on ally damage ratio (SS:0%, S:<5%, A:<10%, B:<20%, C:<50%, D:<80%, E:>=80%)
  if (isAirRaid) {
    if (allyDamageTaken === 0) return 'SS';
    if (enemyDmgPct < 5) return 'S';
    if (enemyDmgPct < 10) return 'A';
    if (enemyDmgPct < 20) return 'B';
    if (enemyDmgPct < 50) return 'C';
    if (enemyDmgPct < 80) return 'D';
    return 'E';
  }

  if (enemySunk === Ne && allySunk === 0) return allyDamageTaken === 0 ? 'SS' : 'S';
  // Single enemy (Ne === 1) cannot yield A-rank
  if (allySunk === 0 && Ne > 1 && enemySunk >= Math.floor((Ne * 2) / 3)) return 'A';
  if (allySunk === 0 && enemyFlagSunk) return 'B';
  if (allySunk > 0 && (enemySunk === Ne || (enemyFlagSunk && allySunk < enemySunk))) return 'B';
  // wikiwiki「勝利条件」main text: when enemy flagship survives and a single-ship fleet's flagship is taiha, rank is E
  // (placed BEFORE B/C damage-ratio branches per main text; note one comment-section counterexample reported D while another 1/60 reported E, main text marks 要検証).
  const flagMaxHp = allyFleet[0] ? (allyFleet[0].maxHp || allyStartHPs[0] || 0) : 0;
  const singleShipFlagTaiha = allyFleet.length === 1 && flagMaxHp > 0 && allyFleet[0].hp > 0 && (allyFleet[0].hp / flagMaxHp) <= 0.25;
  if (!enemyFlagSunk && singleShipFlagTaiha) return 'E';
  // wikiwiki「勝利条件」: ally sunk + truncated ratio >= 2.5x -> B (no A-rank sink threshold required);
  // 0 ally sunk requires > 2.5x (or enemyEff === 0 with allyEff >= 0.05%) and truncated ratio >= 2.5.
  if (allySunk > 0 && allyEff > 0 && dmgRatio >= 2.5) return 'B';
  if (allySunk === 0 && allyEff > 0 && (enemyEff === 0 || (allyEff > 2.5 * enemyEff && dmgRatio >= 2.5))) return 'B';
  if (enemyFlagSunk && allySunk >= enemySunk) return 'C';
  // wikiwiki「勝利条件」: C threshold is 1.0x enemy damage ratio (or >=50% with 0 ally sunk)
  if (allyEff > 0 && (dmgRatio >= 1.0 || (allySunk === 0 && allyEff >= 50))) return 'C';
  // wikiwiki「勝利条件」: E when enemy flag alive AND sunk count >= A-rank sink threshold floor(2*N/3) (e.g. 6 sunk 3 -> D, 6 sunk 4 -> E)
  const eSinkThresh = allyFleet.length === 1 ? 1 : Math.floor((allyFleet.length * 2) / 3);
  if (!enemyFlagSunk && allySunk > 0 && allySunk >= eSinkThresh) return 'E';
  return 'D';
}

// --- Single Node Battle ---
// --- Carrier jet assault phase (噴式強襲 / Jet Assault) for the fleet (Wave 51) ---
// en Aerial_Combat「Jet Assault Phase」: if any carrier of either side carries jets (jet fighters 56, jet fighter-bombers 57, flying
// wing 58), the jet assault comes first, only in battles where airstrikes are performed; it follows the Stage 3 rules, the
// defending side shoots per Stage 2 with the jets' anti-air resistance, no AACI (and so no guaranteed shootdown). zh 航空战
// §喷式强袭: before the normal aerial combat (order 基地喷式强袭 → 航母喷式强袭 → 基地航空队 → 常规航空战; here the carrier jet assault
// runs after the whole LBAS hook "?"). Like the LBAS jet assault (lbas.js runJetAssault): no Stage-1 loss "?", targets locked after
// Stage 2, power = lbas.jetAssaultPower (floor(cap(DB·√n + 25)), crit ×1.5), no contact; hit / proficiency as the fleet airstrike.
// Steel (en): Σ ⌈count at battle start × cost⌉ per jet slot — Kikka Kai 2.6, Jet Keiun Kai 2.8, Ho229 3.3, Shinden Kai 3 2.2
// (x10 below); charged to the sortie by sortie.js (res.jetSteel). Abyssal carriers carry no jets in data/enemies.json, so only the
// player side is modelled.
const FLEET_JET_STEEL_X10 = { 200: 26, 199: 28, 561: 33, 548: 22 };
const isJetPlane = (e) => !!e && (e.type2 === ETYPE.JET_FIGHTER || e.type2 === ETYPE.JET_FIGHTER_BOMBER || e.type2 === 58);
function fleetJetSlots(fleet) {
  const out = [];
  for (const s of fleet) {
    if (!isAlive(s) || !isCarrier(s)) continue;
    for (let i = 0; i < s.equips.length; i++) if ((s.planes[i] || 0) > 0 && isJetPlane(s.equips[i])) out.push({ s, i, e: s.equips[i] });
  }
  return out;
}
// Returns the jet steel spent (0 when no jet assault happens).
function runFleetJetAssault(allyFleet, enemyFleet, enemyForm, ev = null) {
  const slots = fleetJetSlots(allyFleet);
  if (!slots.length) return 0;
  // No surface target (pure-submarine node): no airstrike, so no jet assault and no steel "?"
  if (!enemyFleet.some((d) => isAlive(d) && !isSub(d))) return 0;
  useStream(SK.JET);
  let steel = 0;
  for (const { s, i, e } of slots) {
    const k = FLEET_JET_STEEL_X10[e.id];
    if (k) steel += Math.ceil(((s.planes[i] || 0) * k) / 10);
  }
  if (ev) ev({ type: 'phase', phase: 'jetAssault' });
  // Stage 2 (enemy defending, K = 1, no AACI, no guaranteed shootdown): uniform living defender, two independent 50% rolls.
  const defs = enemyFleet.filter(isAlive);
  const aaStats = defs.map((d) => calcShipAA(d));
  // Wave 62 (audit62 A6, as resolveStage2): a practice opponent defends with the player fleet-AA (×2/1.3) and fixed (/10) forms
  const playerDef = defs.length > 0 && !isAbyssal(defs[0]);
  const fleetAA = Math.floor(enemyForm.fleetAA * aaStats.reduce((a, b) => a + b.fleetAAContrib, 0)) * (playerDef ? 2 / 1.3 : 2);
  const bombers = slots.filter(({ e }) => e.type2 !== ETYPE.JET_FIGHTER);
  for (const { s, i, e } of bombers) {
    const n = s.planes[i] || 0;
    if (!(n > 0) || !defs.length) continue;
    const idx = defs.length > 1 || Math.random.use !== undefined ? defs.indexOf(pickShip(defs)) : 0;
    const [aShip, aFleet] = getPlaneAAR(e.id);
    const adj = Math.floor(aaStats[idx].adjustedAA * aShip);
    let loss = 0;
    if (Math.random() < 0.5) loss += Math.floor((adj / 400) * n);
    if (Math.random() < 0.5) loss += playerDef ? Math.floor((adj + Math.floor(fleetAA * aFleet)) / 10) : Math.floor(((adj + Math.floor(fleetAA * aFleet)) * 0.75) / 8);
    s.planes[i] = Math.max(0, n - loss);
  }
  // Strikes (Stage 3 rules): targets locked per slot first, then resolved in order.
  const { jetAssaultPower } = require('./lbas');
  const surface = enemyFleet.filter((d) => isAlive(d) && !isSub(d));
  const strikes = [];
  for (const { s, i, e } of bombers) {
    const n = s.planes[i] || 0;
    if (!(n > 0) || !surface.length) continue;
    strikes.push({ s, e, n, target: pickTarget(surface, enemyForm, enemyFleet.length), prof: calcCarrierProfBonuses(s, false) });
  }
  for (const { s, e, n, target, prof } of strikes) {
    const evaTerm = calcEvasionTerm(target, 1.0, { ignoreFormEva: true, isAir: true });
    const hitRatePct = Math.floor(Math.min(Math.max(95 - evaTerm, 10), 96)) + prof.profAcc + 1;
    const roll = Math.random() * 100;
    if (roll >= hitRatePct) {
      if (ev) ev({ type: 'jetAssault', attacker: s, target, hit: false, crit: false, rawDamage: 0, dealt: 0 });
      continue;
    }
    const crit = roll < prof.profCritRate + 1;
    let power = jetAssaultPower(e, n, false);
    if (isPtBoat(target)) power = Math.floor(power * rollPtAirMod()); // zh 伤害计算 §对PT补正: 喷气强袭 included
    if (crit) power = Math.floor(power * 1.5 * prof.profCritDmgMult);
    const dmgOut = ev ? { raw: 0, dealt: 0 } : null;
    applyDamage(target, power, s.ammoPct, true, s, 0, dmgOut);
    if (ev) ev({ type: 'jetAssault', attacker: s, target, hit: true, crit, rawDamage: dmgOut.raw, dealt: dmgOut.dealt });
  }
  return steel;
}

function simulateBattle(allyFleet, enemyFleet, options = {}) {
  // Phase L wave L2: an enemy combined fleet (main = enemyFleet, escort = options.enemyEscort, formation 11-14) takes its own
  // flow; without options.enemyEscort (every existing caller) nothing below changes.
  if (options.enemyEscort && options.enemyEscort.length > 0) return simulateBattleVsCombined(allyFleet, enemyFleet, options.enemyEscort, options);
  const allyForm = FORMATIONS[options.allyFormation || 1] || FORMATIONS[1];
  const enemyForm = FORMATIONS[options.enemyFormation || 1] || FORMATIONS[1];
  const isNightBattleNode = !!options.isNightStart;
  const isAirRaid = !!options.isAirRaid;
  const isAerialBattle = !!options.isAerialBattle; // Two-round aerial battle (e.g. 1-6 D/F/L)
  const enterNight = !!options.enterNight;
  const useEmpirical = options.useEmpirical !== false;
  const ev = typeof options.onEvent === 'function' ? options.onEvent : null;

  const isPureSub = enemyFleet.length > 0 && enemyFleet.every(isSub);

  // Per wikiwiki「疲労度」/ en Morale: morale drops upon entering battle BEFORE combat calculations
  // (-2 for night-start node; -3 for daytime battle, PLUS extra -6 (= -9 total) if starting cond < 30!)
  const inNorthernMap = !!options.isNorthernMap;
  allyFleet.forEach((s, i) => {
    s.slotPos = i;
    s.isFlagship = i === 0;
    s.startedTaiha = isTaiha(s);
    s.battleDamageDealt = 0;
    s._inNorthernMap = inNorthernMap;
    s._histMult = calcHistoricalMult(s, options.historicalBonus);
    const entryDrop = isNightBattleNode ? 2 : (s.cond < 30 ? 9 : 3);
    s.cond = Math.max(0, s.cond - entryDrop);
  });
  markAmagiriPt(allyFleet); // Wave 62 (audit62 D7)
  enemyFleet.forEach((s, i) => {
    s.slotPos = i;
    s.isFlagship = i === 0;
    s.startedTaiha = false;
    s._inNorthernMap = false;
  });

  const allyStartHPs = allyFleet.map((s) => s.hp);
  const enemyStartHPs = enemyFleet.map((s) => s.hp);

  // Engagement roll and special-attack battle context (rollEngagement / createBattleContext below)
  shellRoundNo = 0;
  useStream(SK.BATTLE);
  const { engMod, engagementId } = rollEngagement(allyFleet, options);
  const bctx = createBattleContext(engagementId, options);

  let airState = 1;
  let didNight = false;
  let jetSteel = 0;

  // Phase L (LBAS) pre-air hook, design_lbas §2.2. sortie.js passes options.preAirHook only when the normalized
  // options.lbas schedules waves for this node (or a jet assault / raid applies); the hook runs the land-based air
  // squadrons' waves on the enemy fleet in place (plane losses, damage, `_lbasSunk` marks) and draws only from the LBAS
  // RNG stream (rng.createLbasRng, swapped in by the caller with withRng). Position: after the morale entry drop and the
  // start-HP capture (LBAS damage counts toward the battle rank) and after the engagement roll (engagement does not affect
  // LBAS); before the fleet's aerial combat (normal day branch, air-raid node and two-round aerial battle alike). Never
  // called on night-start nodes (lbas_mechanics M§3.2: LBAS does nothing at night-battle nodes).
  // Without options.preAirHook this block is skipped entirely (no RNG draw, no state change).
  let lbasAllSunk = false;
  if (options.preAirHook && !isNightBattleNode) {
    const enemyEscort = options.enemyEscort || null;
    options.preAirHook(enemyFleet, { enemyEscort, enemyForm, isAirRaid, isAerialBattle, ev });
    // D33 "?" (design_lbas §0.1 / §2.2): LBAS sank every enemy ship before the fleet's air battle -> the fleet's aerial
    // combat counts as AS+ (airState 1) with no own Stage-1 / Stage-2 losses, the rest of the day battle (OASW, torpedoes,
    // shelling, second aerial round) is skipped and there is no night battle (no target). The rank comes from
    // calcVictoryRank as usual; fuel / ammo are charged as for the node type. (wikiwiki「航空戦」 states this only for
    // air-raid nodes; the generalisation to every day node is decision D33, marked "?".)
    lbasAllSunk = !enemyFleet.some(isAlive) && !(enemyEscort && enemyEscort.some(isAlive));
  }

  // Wave 59: battle detection (dedicated stream options.detection.rng; no draw when the fleet launches no plane)
  const detectFail = !isNightBattleNode && !lbasAllSunk && rollDetectionFail(allyFleet, options);
  if (detectFail && ev) ev({ type: 'detection', success: false });
  if (isNightBattleNode) {
    // Wave 104: support fleet at a night-start node (shelling / long-range torpedo support only; support.js decides) before the
    // night battle; no engagement modifier there (options.supportHook only when a support fleet arrived at this node)
    if (options.supportHook) options.supportHook(enemyFleet, { enemyEscort: null, enemyForm, allyForm, engagementId, engMod: 1.0, isNightStart: true, ev });
    didNight = true;
    runNightBattle(allyFleet, enemyFleet, allyForm, enemyForm, 1, true, engMod, ev, bctx);
  } else if (lbasAllSunk) {
    // ADDENDUM L2 P3: AS+ only when the ally fleet launches planes; with no plane launched the air state is AP like
    // runAerialCombat's no-launch rule (wikiwiki「航空戦」/ en / zh: no aerial combat -> Air Parity).
    airState = fleetLaunchesPlanes(allyFleet) ? 1 : 3;
    if (ev) ev({ type: 'phase', phase: 'lbasAllSunk' });
  } else if (isAerialBattle) {
    // Two-round aerial battle (1-6 D/F/L): 2 aerial waves, no shelling/torp, optional night battle
    // (carrier jet assault once before the first round "?")
    jetSteel = runFleetJetAssault(allyFleet, enemyFleet, enemyForm, ev);
    airState = withPlanesAboard(allyFleet, detectFail, () => runAerialCombat(allyFleet, enemyFleet, allyForm, enemyForm, false, ev, 1));
    // Wave 104: aerial support at an aerial-battle node, between the two aerial rounds (ww / en: aerial / ASW support arrives at
    // 航空戦マス; the order follows the packet: api_kouku, api_support_info, api_kouku2). kancolle-replay skips support at air-only
    // nodes; KCNav holds no aerial-battle record with support, so the wikis are followed. Only with options.supportHook.
    if (options.supportHook) options.supportHook(enemyFleet, { enemyEscort: null, enemyForm, allyForm, engagementId, engMod, isNightStart: false, isAerialBattle: true, ev });
    if (enemyFleet.some(isAlive) && allyFleet.some(isAlive)) {
      airState = withPlanesAboard(allyFleet, detectFail, () => runAerialCombat(allyFleet, enemyFleet, allyForm, enemyForm, false, ev, 2));
    }
    if (enterNight && enemyFleet.some(isAlive) && allyFleet.some(canAllyActAtNight)) {
      didNight = true;
      allyFleet.forEach((s) => { s.cond = Math.max(0, s.cond - 2); });
      runNightBattle(allyFleet, enemyFleet, allyForm, enemyForm, airState, false, 1.0, ev, bctx);
    }
  } else {
    // 0. Carrier jet assault (not on air-raid nodes: the player performs no airstrike there)
    if (!isAirRaid) jetSteel = runFleetJetAssault(allyFleet, enemyFleet, enemyForm, ev);
    // 1. Aerial Combat (Wave 59: planes stay aboard after a failed detection)
    airState = withPlanesAboard(allyFleet, detectFail, () => runAerialCombat(allyFleet, enemyFleet, allyForm, enemyForm, isAirRaid, ev, 1));

    if (!isAirRaid) {
      // Wave 104: 1b. support fleet (after the aerial combat, before the opening ASW; ww 支援艦隊 / en Support Expedition battle
      // order). Only when sortie.js passes options.supportHook (a support fleet arrived here); no hook = no draw, no change.
      if (options.supportHook) options.supportHook(enemyFleet, { enemyEscort: null, enemyForm, allyForm, engagementId, engMod, isNightStart: false, ev });
      // 2. Opening ASW (ordered by descending ship range with random tie-break per en wiki, Flagship Protection on sub flagships)
      if (ev) ev({ type: 'phase', phase: 'oasw' });
      const aliveEnemySubs = () => enemyFleet.filter((d) => isAlive(d) && isSub(d));
      const aliveAllySubs = () => allyFleet.filter((d) => isAlive(d) && isSub(d));
      // Wave 62 (audit62 D8): range order with PHP-quicksort ties (sortByRange; was a uniform shuffle)
      const buildOaswQueue = (fleet) => sortByRange(fleet.filter((s) => canOASW(s)));
      useStream(SK.OASW);
      const allyOaswQueue = aliveEnemySubs().length > 0 ? buildOaswQueue(allyFleet) : [];
      // Abyssal OASW (KC3 alwaysOASW, see canEnemyOASW) against the player's submarines. Both sides act in range order and
      // alternate ally[i] / enemy[i] like a shelling round (kancolle-replay shellPhase with isOASW).
      // (practice opponents are player ships: they follow the player OASW rules in canOASW)
      const enemyOaswQueue = aliveAllySubs().length > 0 && enemyFleet.some((s) => (isAbyssal(s) ? (s.enemyFlags && s.enemyFlags.alwaysOASW) : true))
        ? buildOaswQueue(enemyFleet) : [];
      const oaswLen = Math.max(allyOaswQueue.length, enemyOaswQueue.length);
      for (let qi = 0; qi < oaswLen; qi++) {
        const a = allyOaswQueue[qi];
        if (a && isAlive(a)) {
          const subs = aliveEnemySubs();
          useStream(SK.OASW, a);
          if (subs.length) doASWAttack(a, pickTarget(subs, enemyForm, enemyFleet.length), allyFleet.length, enemyFleet.length, allyForm, enemyForm, engMod, ev, 'oasw');
        }
        const en = enemyOaswQueue[qi];
        if (en && isAlive(en)) {
          const subs = aliveAllySubs();
          useStream(SK.OASW, en);
          if (subs.length) doASWAttack(en, pickTarget(subs, allyForm, allyFleet.length), enemyFleet.length, allyFleet.length, enemyForm, allyForm, engMod, ev, 'oasw');
        }
      }

      // 3. Opening Torpedo
      runTorpedoPhase(allyFleet, enemyFleet, allyForm, enemyForm, engMod, true, ev, useEmpirical);

      // 4. Daytime Shelling Round 1 (Range order)
      runShellingRound(allyFleet, enemyFleet, allyForm, enemyForm, engMod, airState, true, ev, bctx);

      // 5. Daytime Shelling Round 2 (if either fleet has BB/FBB/BBV)
      if (allyFleet.some(isBB) || enemyFleet.some(isBB)) {
        runShellingRound(allyFleet, enemyFleet, allyForm, enemyForm, engMod, airState, false, ev, bctx);
      }

      // 6. Closing Torpedo
      runTorpedoPhase(allyFleet, enemyFleet, allyForm, enemyForm, engMod, false, ev, useEmpirical);

      // 7. Optional Night Battle
      if (enterNight && enemyFleet.some(isAlive) && allyFleet.some(canAllyActAtNight)) {
        didNight = true;
        allyFleet.forEach((s) => { s.cond = Math.max(0, s.cond - 2); });
        runNightBattle(allyFleet, enemyFleet, allyForm, enemyForm, airState, false, 1.0, ev, bctx);
      }
    }
  }

  const res = finishBattle(allyFleet, enemyFleet, allyStartHPs, enemyStartHPs, { isAirRaid, isNightBattleNode, isPureSub, didNight, bctx, airState, engagementId,
    ...(jetSteel > 0 ? { extra: { jetSteel } } : {}) }, options);
  if (detectFail) res.detectFail = true; // (Wave 59)
  return res;
}

// Shared helpers of simulateBattle / simulateBattleVsCombined (pure code motion from simulateBattle: same statements in the same
// order, so single-fleet battles draw the same random numbers).
// Engagement roll (Saiun prevents Red T ONLY if plane count > 0; uses envRng when 2-stream CRN is active)
function rollEngagement(allyFleet, options) {
  const hasSaiun = allyFleet.some((s) => isAlive(s) && s.equips.some((e, i) => (s.planes[i] || 0) > 0 && (e.id === 54 || /彩云|彩雲/.test(e.name || ''))));
  let engMod = 1.0;
  let engagementId = 1;
  const r = options.envRng ? options.envRng() : Math.random();
  let acc = 0;
  for (const e of ENGAGEMENTS) {
    acc += e.prob;
    if (r < acc) {
      engMod = (e.id === 4 && hasSaiun) ? 0.8 : e.mod;
      engagementId = (e.id === 4 && hasSaiun) ? 2 : e.id; // Saiun turns Red T into the 0.8 (反航) modifier
      break;
    }
  }
  return { engMod, engagementId };
}

// Battle context for ship special attacks. The once-per-sortie counters (touchUsed / kongouUses / sub supplies) live in
// options.sortieState (created per sortie by sortie.js); without it every battle starts fresh (direct simulateBattle calls).
function createBattleContext(engagementId, options) {
  return {
    engagementId,
    state: options.sortieState || SA.createSortieSpecialState({ subFleetSupplies: options.subFleetSupplies }),
    touchLog: [],
    subDayUsed: false,
    subNightUsed: false,
    subSupplyConsumed: false,
    // Practice battle (pvp.js): ship special attacks never fire (zh 舰娘特殊攻击「演习中不发动」, en Special_Attacks). (Night contact:
    // our side follows the sortie rules — Wave 62 audit62 S4; see runNightBattle.)
    practice: !!options.practice,
  };
}

// runAerialCombat's launch rule (any plane except rotorcraft / ASW patrol with planes > 0 on a living ship).
function fleetLaunchesPlanes(fleet) {
  return fleet.some((s) => isAlive(s) && s.equips.some((e, i) => (s.planes[i] || 0) > 0 && isAirBattleLaunchPlane(e)));
}

// Wave 62 (audit62 S5): one battle's fuel / ammo consumption in whole units (ww「資材」: floor, a positive amount below 1 -> 1)
function battleUnits(max, pct) {
  const x = (max * pct) / 100;
  return x > 0 ? Math.max(1, Math.floor(x + 1e-9)) : 0;
}

// Fuel / ammo, rank, post-battle morale and the result object (moved verbatim from the end of simulateBattle).
// st = { isAirRaid, isNightBattleNode, isPureSub, didNight, bctx, airState, engagementId, extra? }; `extra` keys (enemy combined
// fleet battles only) are appended after the existing result keys.
function finishBattle(allyFleet, enemyFleet, allyStartHPs, enemyStartHPs, st, options) {
  const { isAirRaid, isNightBattleNode, isPureSub, didNight, bctx, airState, engagementId } = st;
  // Fuel & Ammo consumption after battle (wiki verified; normalCost flag for 4-1 D, 4-2 B, 4-3 A/C, sub bosses;
  // air raid defaults to 6%/4%, with 4%/8% supported for 6-4 / 6-5 heavy air raid nodes via options)
  let fuelCost = 20;
  let ammoCost = didNight ? 30 : 20;
  let nightAmmo = didNight; // Wave 62: normal node with a night battle -> ammo = ceil(day units x 1.5) (below)
  if (isAirRaid) {
    fuelCost = options.airRaidFuelCost != null ? options.airRaidFuelCost : 6;
    ammoCost = options.airRaidAmmoCost != null ? options.airRaidAmmoCost : 4;
    nightAmmo = false;
  } else if (isNightBattleNode) {
    fuelCost = 10; ammoCost = 10;
    nightAmmo = false;
  } else if ((isPureSub && !options.normalCost) || options.subCost) {
    // Wave 33: options.subCost = the node is charged as an ASW node whatever the enemy (6-3 B: ww 「敵編成が水上・潜水に関わらず
    // 消費が対潜戦マスと同じ」, en). Never set on any other map -> unchanged.
    fuelCost = 8; ammoCost = 0;
    nightAmmo = false;
  }
  // Extra ammo paid by ship special attack participants (en/zh tables; Nelson none): Big7/French/QE +10 (day only) / +15
  // (with night) / +5 (night-start node); Yamato 2/3-ship x1.6 / x1.8; Kongou x1.1 — percentage points of max ammo.
  const touchAmmoExtra = new Map();
  for (const t of bctx.touchLog) {
    const extra = SA.touchAmmoExtraPct(t.kind, ammoCost, didNight, isNightBattleNode);
    if (extra > 0) for (const s of t.participants) touchAmmoExtra.set(s, (touchAmmoExtra.get(s) || 0) + extra);
  }
  // Wave 62 (audit62 S5; ww「資材」§燃料・弾薬の消費): every battle is charged on its own, in whole units of the ship's unmarried max M:
  // battleUnits(M, p) = 0 when M x p% = 0, else max(1, floor(M x p%)) (a computed amount below 1 becomes 1); with a night battle at
  // a normal node the ammo is ceil(battleUnits(M, 20) x 1.5) (ww example 睦月型: (3 x 1.5 -> 5) x 2 = 10); never more than what is
  // left (the percentage stops at 0). The special-attack extra ammo stays in percentage points (rounding undocumented).
  for (const s of allyFleet) {
    const mF = s.fuelMax > 0 ? s.fuelMax : 25;
    const mA = s.ammoMax > 0 ? s.ammoMax : 25;
    const fU = battleUnits(mF, fuelCost);
    const aU = nightAmmo ? Math.ceil(battleUnits(mA, 20) * 1.5) : battleUnits(mA, ammoCost);
    s.fuelPct = Math.max(0, s.fuelPct - (fU * 100) / mF);
    s.ammoPct = Math.max(0, s.ammoPct - (aU * 100) / mA - (touchAmmoExtra.get(s) || 0));
  }

  const rank = calcVictoryRank(allyFleet, enemyFleet, allyStartHPs, enemyStartHPs, isAirRaid);

  // Post-battle morale (wikiwiki.jp verified: S+4, A+3, B+2, C+1, D/E 0; Flagship +3 on S~C; MVP +10 on S~D, earliest ship on tie)
  const rankMorale = (rank === 'SS' || rank === 'S') ? 4 : rank === 'A' ? 3 : rank === 'B' ? 2 : rank === 'C' ? 1 : 0;
  const flagBonus = (rank !== 'D' && rank !== 'E') ? 3 : 0;
  let mvpIdx = -1;
  if (rank !== 'E' && allyFleet.length > 0) {
    let bestDmg = -1;
    let tied = [];
    allyFleet.forEach((s, idx) => {
      const dmg = s.battleDamageDealt || 0;
      if (dmg > bestDmg) { bestDmg = dmg; tied = [idx]; }
      else if (dmg === bestDmg) { tied.push(idx); }
    });
    // Tie on damage dealt: en「Morale」MVP goes to the top-most (earliest fleet position) tied ship (zh: flagship first, which is
    // the same rule whenever the flagship is among the tied ships) -> earliest index, no random pick.
    if (tied.length > 0) mvpIdx = tied[0];
  }
  allyFleet.forEach((s, idx) => {
    const delta = rankMorale + (idx === 0 ? flagBonus : 0) + (idx === mvpIdx ? 10 : 0);
    s.cond = Math.max(0, Math.min(100, s.cond + delta));
  });

  const res = {
    rank,
    // Phase D (E5): a night-start node has no aerial combat -> null (was the initial 1 = AS+, which a night-start boss would
    // have counted as an air-supremacy boss battle)
    airState: isNightBattleNode ? null : airState,
    didNight,
    engagementId,
    specialAttacks: bctx.touchLog.map((t) => ({ kind: t.kind, phase: t.phase })),
    enemyFlagSunk: enemyFleet[0] ? enemyFleet[0].hp <= 0 : false,
    anyTaiha: allyFleet.some((s) => isTaiha(s) || s.hp <= 0),
    anySunk: allyFleet.some((s) => s.hp <= 0),
    anyUnprotectedTaiha: allyFleet.some((s) => (isTaiha(s) || s.hp <= 0) && !hasDamcon(s)),
  };
  if (st.extra) Object.assign(res, st.extra);
  return res;
}

// --- Phase L wave L2: player single fleet vs ENEMY COMBINED fleet (6v12), design_lbas §3.3 ---
// Enemy combined formation (ADDENDUM A3: separate table, ids 11-14). An id outside 11-14 is mapped like the en "Night to Day
// Battle Nodes" single -> combined mapping (Line Abreast -> CF1, Double Line -> CF2, Diamond -> CF3, Line Ahead -> CF4);
// anything else -> CF3 (the 6-5 boss formation) "?".
function resolveEnemyCFFormation(id) {
  const n = Number(id);
  if (ENEMY_CF_FORMATIONS[n]) return ENEMY_CF_FORMATIONS[n];
  const map = { 1: 14, 2: 12, 3: 13, 5: 11 };
  return ENEMY_CF_FORMATIONS[map[n] || 13];
}

// Player echelon vs a combined fleet: en accuracy / evasion exceptions (constants CF_BATTLE.echelonVsCF). Other formations:
// en "Modifiers for single fleet against combined fleet are unknown" -> the single-fleet values.
function allyFormVsCF(form) {
  if (!form || form.id !== 4) return form;
  // Review fix P3-12: en's "Echelon (vs combined)" ASW evasion 1.3 is the whole echelon ASW evasion modifier against a
  // combined fleet; the single-fleet two-stage model's post-cap x1.4 (aswEvaPost, wikiwiki / zh) is not stacked on top of it.
  return Object.assign({}, form, CF_BATTLE.echelonVsCF, { aswEvaPost: 1.0 });
}

// D34: night opponent (en "Combined Fleet" §Combined Fleet Night Battle = wikiwiki「連合艦隊」味方通常艦隊・敵連合艦隊):
// escort score >= 3 -> escort, < 3 -> main; main fleet all sunk -> escort (ww). See constants CF_BATTLE.nightScore.
function chooseCFNightOpponent(mainFleet, escortFleet) {
  if (!mainFleet.some(isAlive)) return 'escort';
  const S = CF_BATTLE.nightScore;
  let score = (escortFleet[0] && isAlive(escortFleet[0])) ? S.flagAlive : 0;
  for (const s of escortFleet) {
    const d = dmgState(s);
    score += d <= 1 ? S.healthy : (d === 2 ? S.chuuha : 0);
  }
  return score >= S.threshold ? 'escort' : 'main';
}

// Battle flow (wikiwiki「連合艦隊」味方通常・敵連合 list; en "Combined Fleet" tab "Single vs Combined"; ww 6-5):
//   LBAS hook -> aerial combat (both enemy fleets) -> OASW -> opening torpedo (vs all) -> shelling vs escort (range order, one
//   round; skipped when the escort is already wiped) -> closing torpedo (ally vs all with fleet selection, enemy escort fires)
//   -> shelling vs main (range order) -> shelling vs both fleets (position order; only with a BB in the ally fleet or the
//   enemy MAIN fleet; the enemy main fleet fires) -> night vs escort or main (D34).
// Ships: mainFleet[0] is the only day flagship (en FP: the escort flagship is a protector in day battles); escort ships get
// slotPos 6..11 in the day battle (AACI tie order = fleet order over the 12 ships, en "Aerial Combat") and 0..5 at night.
// Enemy ships are tagged `_cfRole` ('main' / 'escort'); the phase context CFX (module level, set only inside this function,
// cleared in `finally`) switches the targeting / Mod_CF / base-accuracy branches of the shared phase functions. Without it
// (every single-fleet battle) those functions run their unchanged code.
function simulateBattleVsCombined(allyFleet, mainFleet, escortFleet, options = {}) {
  if (options.isNightStart || options.isAirRaid || options.isAerialBattle) {
    const err = new Error('enemy combined fleet: only normal day-battle nodes are supported (night-start / air-raid / aerial-battle nodes are not)');
    err.code = 'UNSUPPORTED_CF_NODE';
    throw err;
  }
  const allyForm = allyFormVsCF(FORMATIONS[options.allyFormation || 1] || FORMATIONS[1]);
  const cf = resolveEnemyCFFormation(options.enemyFormation);
  const mainForm = cf.main;
  const escortForm = cf.escort;
  const enterNight = !!options.enterNight;
  const useEmpirical = options.useEmpirical !== false;
  const ev = typeof options.onEvent === 'function' ? options.onEvent : null;
  const enemyAll = mainFleet.concat(escortFleet);

  const inNorthernMap = !!options.isNorthernMap;
  allyFleet.forEach((s, i) => {
    s.slotPos = i;
    s.isFlagship = i === 0;
    s.startedTaiha = isTaiha(s);
    s.battleDamageDealt = 0;
    s._inNorthernMap = inNorthernMap;
    s._histMult = calcHistoricalMult(s, options.historicalBonus);
  });
  markAmagiriPt(allyFleet); // Wave 62 (audit62 D7)
  // Morale vs an enemy combined fleet (Wave 51): the battle-entry −3 (−9 below 30) is applied AFTER the day battle phase, before
  // the night transition (en Morale「If an allied/enemy Combined Fleet is present, applied after battle-phase instead of before」;
  // wikiwiki 疲労度; zh: sparkle judged as ≥ 47 after the deduction = ≥ 50 before), so the day battle uses the entry cond.
  let cfEntryDropDone = false;
  const applyCfEntryDrop = () => {
    if (cfEntryDropDone) return;
    cfEntryDropDone = true;
    allyFleet.forEach((s) => { s.cond = Math.max(0, s.cond - (s.cond < 30 ? 9 : 3)); });
  };
  mainFleet.forEach((s, i) => {
    s.slotPos = i; s.isFlagship = i === 0; s.startedTaiha = false; s._inNorthernMap = false; s._cfRole = 'main';
  });
  escortFleet.forEach((s, i) => {
    s.slotPos = 6 + i; s.isFlagship = false; s.startedTaiha = false; s._inNorthernMap = false; s._cfRole = 'escort';
  });
  const allyStartHPs = allyFleet.map((s) => s.hp);
  const enemyStartHPs = enemyAll.map((s) => s.hp);
  shellRoundNo = 0;
  useStream(SK.BATTLE);
  const { engMod, engagementId } = rollEngagement(allyFleet, options);
  const bctx = createBattleContext(engagementId, options);

  let airState = 1;
  let didNight = false;
  let nightOpponent = null;
  let detectFailCF = false; // (Wave 59)
  // LBAS hook (design_lbas §2.2/§3.3): main fleet first argument, escort in the context; enemyForm = the main-fleet formation
  // object of the combined formation (flagProtect / fleetAA), enemyCF = the whole ENEMY_CF_FORMATIONS entry.
  let lbasAllSunk = false;
  if (options.preAirHook) {
    options.preAirHook(mainFleet, { enemyEscort: escortFleet, enemyForm: mainForm, enemyCF: cf, isAirRaid: false, isAerialBattle: false, ev });
    lbasAllSunk = !enemyAll.some(isAlive);
  }
  const cfPhase = (phase, extra) => { if (ev) ev({ type: 'cfPhase', phase, ...(extra || {}) }); };
  try {
    if (lbasAllSunk) {
      // D33 "?" + ADDENDUM L2 P3: AS+ when the ally fleet launches planes, AP when it launches none (runAerialCombat rule).
      airState = fleetLaunchesPlanes(allyFleet) ? 1 : 3;
      if (ev) ev({ type: 'phase', phase: 'lbasAllSunk' });
    } else {
      // 1. Aerial combat: fighter power, Stage 1, contact from both enemy fleets ("?": ww lists 「敵本隊の航空戦」 but states that
      //    the escort's recon planes contribute to contact); enemy Stage 2 over 12 ships with Mod_CF; ally airstrike uniform
      //    over all 12 (FS defenders: all), base accuracy 115 / 80, Mod_CF -10 / -20.
      cfPhase('air');
      CFX = { air: true, pick: { mainRate: null, fsMainOnly: false } };
      detectFailCF = rollDetectionFail(allyFleet, options); // (Wave 59)
      airState = withPlanesAboard(allyFleet, detectFailCF, () => runAerialCombat(allyFleet, enemyAll, allyForm, mainForm, false, ev, 1));

      // Wave 104: 1b. support fleet vs both enemy fleets (support.js picks its own targets; CFX cleared so no CF phase branch of
      // the shared helpers applies inside the hook)
      if (options.supportHook) {
        CFX = null;
        options.supportHook(mainFleet, { enemyEscort: escortFleet, enemyForm: mainForm, enemyCF: cf, allyForm, engagementId, engMod, isNightStart: false, ev });
      }

      // 2. OASW (review fix P3-6): in a combined fleet only the 2nd (escort) fleet takes part in the opening ASW — wikiwiki
      //    「連合艦隊」連合艦隊早見表: 先制対潜攻撃 第1艦隊 × / 第2艦隊 ◯ (and the per-flow lists 「第2艦隊の開幕先制対潜攻撃
      //    (第1艦隊は開幕先制対潜攻撃しない)」). So the enemy's OASW comes from its escort only, and the ally's OASW targets the
      //    submarines of the enemy escort only (main-fleet subs are not exposed in this phase). No flagship protection: the
      //    escort flagship is not a day flagship (en FP). Losing reading: en "Single vs Combined: Battle Opening — Same as
      //    single fleet" (both fleets), used before this fix.
      cfPhase('oasw');
      CFX = { pick: { mainRate: null, fsMainOnly: false } };
      if (ev) ev({ type: 'phase', phase: 'oasw' });
      const aliveEnemySubs = () => escortFleet.filter((d) => isAlive(d) && isSub(d));
      const aliveAllySubs = () => allyFleet.filter((d) => isAlive(d) && isSub(d));
      // Wave 62 (audit62 D8): range order with PHP-quicksort ties (sortByRange; was a uniform shuffle)
      const buildOaswQueue = (fleet) => sortByRange(fleet.filter((s) => canOASW(s)));
      useStream(SK.OASW);
      const allyOaswQueue = aliveEnemySubs().length > 0 ? buildOaswQueue(allyFleet) : [];
      const enemyOaswQueue = aliveAllySubs().length > 0 && escortFleet.some((s) => (isAbyssal(s) ? (s.enemyFlags && s.enemyFlags.alwaysOASW) : true))
        ? buildOaswQueue(escortFleet) : [];
      const oaswLen = Math.max(allyOaswQueue.length, enemyOaswQueue.length);
      for (let qi = 0; qi < oaswLen; qi++) {
        const a = allyOaswQueue[qi];
        if (a && isAlive(a)) {
          const subs = aliveEnemySubs();
          if (subs.length) {
            useStream(SK.OASW, a);
            const t = pickTarget(subs, escortForm, escortFleet.length);
            doASWAttack(a, t, allyFleet.length, escortFleet.length, allyForm, escortForm, engMod, ev, 'oasw');
          }
        }
        const en = enemyOaswQueue[qi];
        if (en && isAlive(en)) {
          const subs = aliveAllySubs();
          useStream(SK.OASW, en);
          if (subs.length) doASWAttack(en, pickTarget(subs, allyForm, allyFleet.length), escortFleet.length, allyFleet.length, escortForm, allyForm, engMod, ev, 'oasw');
        }
      }

      // 3. Opening torpedo: ally vs all 12 (uniform, FS defenders main only); every enemy ship able to open fires (ww: some
      //    main-fleet abyssals can). Mod_CF +10 both sides, base accuracy ally 50 / enemy 85 "?".
      cfPhase('otorp');
      CFX = { torp: true, torpShooters: enemyAll, pick: { mainRate: null, fsMainOnly: true } };
      runTorpedoPhase(allyFleet, enemyAll, allyForm, escortForm, engMod, true, ev, useEmpirical);

      // 4. Shelling vs the escort (range order, one round). Skipped when the escort is already wiped (ww), stops when it is.
      cfPhase('escortShell');
      CFX = { shell: true, shellShooters: null, pick: { mainRate: null, fsMainOnly: true } };
      runShellingRound(allyFleet, escortFleet, allyForm, escortForm, engMod, airState, true, ev, bctx);

      // 5. Closing torpedo: ally vs all with fleet selection 35 / 65 (D28 "?": the other fleet when the chosen one has no
      //    target), FS defenders main only; only the enemy escort fires.
      cfPhase('ctorp');
      CFX = { torp: true, torpShooters: escortFleet, pick: { mainRate: CF_BATTLE.selectMain.closingTorp, fsMainOnly: true } };
      runTorpedoPhase(allyFleet, enemyAll, allyForm, escortForm, engMod, false, ev, useEmpirical);

      // 6. Shelling vs the main fleet (range order); the enemy main fleet fires.
      cfPhase('mainShell');
      CFX = { shell: true, shellShooters: null, pick: { mainRate: null, fsMainOnly: true } };
      runShellingRound(allyFleet, mainFleet, allyForm, mainForm, engMod, airState, true, ev, bctx);

      // 7. Shelling vs both fleets (position order) with fleet selection 61 / 39, FS defenders main only; the enemy main fleet
      //    fires. Only with a BB-class ship in the ally fleet or the enemy main fleet (en note).
      if (allyFleet.some(isBB) || mainFleet.some(isBB)) {
        cfPhase('bothShell');
        CFX = { shell: true, shellShooters: mainFleet, pick: { mainRate: CF_BATTLE.selectMain.shellBoth, fsMainOnly: true } };
        runShellingRound(allyFleet, enemyAll, allyForm, mainForm, engMod, airState, false, ev, bctx);
      }
      CFX = null;
      applyCfEntryDrop();

      // 8. Night battle vs one enemy fleet (D34). The other fleet withdraws. Escort flagship gets flagship protection at night
      //    with the combined formation's rate (en FP). ASW at night after a combined-fleet day battle deals normal damage
      //    (wikiwiki「戦闘について」/「連合艦隊」; en "ASW damage and accuracy is not reduced"), engagement 1.0 at night "?".
      if (enterNight && enemyAll.some(isAlive) && allyFleet.some(canAllyActAtNight)) {
        nightOpponent = chooseCFNightOpponent(mainFleet, escortFleet);
        const nightFleet = nightOpponent === 'escort' ? escortFleet : mainFleet;
        if (nightOpponent === 'escort') escortFleet.forEach((s, i) => { s.slotPos = i; s.isFlagship = i === 0; });
        cfPhase('night', { opponent: nightOpponent });
        didNight = true;
        allyFleet.forEach((s) => { s.cond = Math.max(0, s.cond - 2); });
        CFX = { nightAswFull: true, pick: null };
        runNightBattle(allyFleet, nightFleet, allyForm, nightOpponent === 'escort' ? escortForm : mainForm, airState, false, 1.0, ev, bctx);
        CFX = null;
      }
    }
  } finally {
    CFX = null;
  }
  applyCfEntryDrop();

  // Rank over all 12 ships (wikiwiki「連合艦隊」: 勝利条件は通常艦隊編成のときと変わりありません): flagship = main[0],
  // S = all 12 sunk, A = floor(2 x 12 / 3) = 8 sunk, damage ratio over the 12 start HPs.
  const isPureSub = enemyAll.length > 0 && enemyAll.every(isSub);
  const res = finishBattle(allyFleet, enemyAll, allyStartHPs, enemyStartHPs,
    { isAirRaid: false, isNightBattleNode: false, isPureSub, didNight, bctx, airState, engagementId, extra: { enemyCombined: true, nightOpponent } }, options);
  if (detectFailCF) res.detectFail = true; // (Wave 59)
  return res;
}

module.exports = {
  DETECTION, detectionFailProb, fleetDetectionLoS, // Wave 59
  // Phase L (LBAS, design_lbas §2.2): read-only helpers for src/engine/lbas.js (same functions the fleet code uses, so the
  // LBAS formulas share the RNG helpers, the soft cap and the plane-type set).
  isAnyPlane,
  isAirCombatPlane, // Wave 104 (support.js: the planes of a support fleet's Stage 1)
  PLANE_TYPE2_SET,
  randInt,
  randFloat,
  applyCap,
  EMPIRICAL_CALIBRATION,
  getEnemyFlags,
  isNightRecon,
  getNightZuiunSetup,
  NIGHT_ZUIUN_ACC_MULT,
  NIGHT_GENERIC_ATTACKS,
  calcNightLookoutBonus,
  ZERO_INIT_FP_TORP_IDS,
  CVCI_DEFS,
  calcShellingImprovFp,
  calcNightImprovFp, apShellMods, AP_HEAVY_TARGET_STYPES, // (§92 KCNav follow-up: the anti-installation picker)
  isAswAircraft,
  isAswDamageAircraft,
  calcAswAircraftImprov,
  canEnemyOASW,
  isAbyssal,
  HARD_INSTALL_A1,
  cloneShipForSortie,
  rangeWithItems, calcShipRange, // Wave 65
  nightPlaneKind,
  canCarrierNightAirAttack,
  canArkRoyalSwordfishNight,
  canAllyActAtNight,
  calcCarrierNightAirPower,
  rollCarrierNightCI,
  SPEED_GROUP_RULES,
  getSpeedGroup,
  calcEffectiveSpeed,
  planSpeedUpgradeForShip,
  getAbyssalTorpAccBonus,
  getFlagshipProtectionRate,
  calcCarrierProfBonuses,
  canOASW,
  canAttackSub,
  canAttackSubAtNight,
  doASWAttack,
  runTorpedoPhase, // (Wave 61d: tests)
  canCarrierAttackInstallation,
  applyAntiInstallPreCap,
  applyDamage,
  calcSlotAirPower,
  calcFleetAirPower,
  calcFleetLoS33,
  calcFleetObsLoS,
  calcSecondaryImprovFp,
  calcShipAA,
  getShipAACIs,
  rollAACI,
  getEffectiveFormAcc,
  calcEvasionTerm,
  calcVictoryRank,
  getVanguardHitMult,
  classifyNightAttack,
  rollDDNightSpecialCI,
  rollSubNightSpecialCI,
  pickTarget,
  simulateBattle,
  simulateBattleVsCombined,
  resolveEnemyCFFormation,
  allyFormVsCF,
  chooseCFNightOpponent,
  calcDepotPostCapMult,
  fleetLaunchesPlanes,
  dmgState,
  isAlive,
  isTaiha,
  isChuuhaOrWorse,
  hasDamcon,
  applyFlagshipDamecon, // Wave 62 (audit62 S1)
  battleUnits,          // Wave 62 (audit62 S5)
  calcAarbRate,         // Wave 62 (audit62 A3)
  zendQsort,            // Wave 62 (audit62 D8)
  sortByRange,          // Wave 62 (audit62 D8)
  isSub,
  isCarrier,
  isBB,
  // Wave 51: PT boats
  calcHitAndCrit,
  isPtBoat,
  getPtEvasion,
  calcPtAccEquipMod,
  calcPtDmgEquipMod,
  calcPtHitTerm,
  calcPtPower,
  runFleetJetAssault,
  FLEET_JET_STEEL_X10,
  calcHistoricalMult,
};
