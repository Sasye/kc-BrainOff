'use strict';

const fs = require('fs');
const path = require('path');
const { STYPE, ETYPE } = require('../rules/constants');

const DATA_DIR = path.join(__dirname, '../../data');

let cachedShipMeta = null;
let cachedBonusIndex = null;
let cachedFitData = null;

// Build masterId -> { masterId, rootId, ctype, stype, baseMaxHp } from api_start2.json remodel chains
function loadShipMeta() {
  if (cachedShipMeta) return cachedShipMeta;
  const s2Path = path.join(DATA_DIR, 'api_start2.json');
  const byId = new Map();
  if (fs.existsSync(s2Path)) {
    const s2 = JSON.parse(fs.readFileSync(s2Path, 'utf8'));
    const ships = (s2.api_mst_ship || []).filter((sh) => sh.api_id < 1500);
    const prevMap = new Map(); // id -> array of parent ids that remodel into this id
    const nextMap = new Map(); // id -> aftershipid
    for (const sh of ships) {
      byId.set(sh.api_id, {
        masterId: sh.api_id,
        rootId: sh.api_id,
        ctype: sh.api_ctype || 0,
        stype: sh.api_stype || 0,
        baseMaxHp: Array.isArray(sh.api_taik) ? (sh.api_taik[0] || 0) : 0,
      });
      const nxt = Number(sh.api_aftershipid || 0);
      if (nxt > 0 && nxt < 1500) {
        nextMap.set(sh.api_id, nxt);
        if (!prevMap.has(nxt)) prevMap.set(nxt, []);
        prevMap.get(nxt).push(sh.api_id);
      }
    }
    // Trace each ship backward to the unremodeled root (handling reversible K2 loops safely)
    for (const sh of ships) {
      const visited = new Set([sh.api_id]);
      const queue = [sh.api_id];
      let rootCandidates = [];
      let minInComp = sh.api_id;
      while (queue.length) {
        const cur = queue.shift();
        if (cur < minInComp) minInComp = cur;
        const parents = (prevMap.get(cur) || []).filter((p) => byId.has(p));
        if (!parents.length) {
          rootCandidates.push(cur);
        } else {
          let addedNew = false;
          for (const p of parents) {
            if (!visited.has(p)) {
              visited.add(p);
              queue.push(p);
              addedNew = true;
            }
          }
          if (!addedNew && !rootCandidates.length) {
            // Pure cycle without external root; handled by minInComp fallback
          }
        }
      }
      const rootId = rootCandidates.length ? Math.min(...rootCandidates) : minInComp;
      byId.get(sh.api_id).rootId = rootId;
    }
  }
  cachedShipMeta = byId;
  return cachedShipMeta;
}

function getShipMasterMeta(masterId) {
  if (!masterId) return null;
  return loadShipMeta().get(masterId) || null;
}

// Canonical ship identity key for deduplicating same ship across JP/ZH names and remodels (e.g. 时雨 #709 vs 時雨改 #46)
function getRemodelRootId(shipOrMasterId) {
  if (typeof shipOrMasterId === 'number') {
    const meta = getShipMasterMeta(shipOrMasterId);
    return meta ? meta.rootId : shipOrMasterId;
  }
  if (!shipOrMasterId) return 0;
  if (shipOrMasterId.rootId) return shipOrMasterId.rootId;
  if (shipOrMasterId.masterId) {
    const meta = getShipMasterMeta(shipOrMasterId.masterId);
    if (meta) return meta.rootId;
  }
  return 0;
}

// Wave 61c: corrections of the noro6 data that are verified against displayed in-game stats, applied when the index is loaded
// (data/noro6_bonus.json stays a faithful conversion of upstream bonusData.ts, so a re-conversion does not lose them).
// Evidence: KCNav (tsunkit.net) /battles records of 5-6 / 6-4 / 6-5 / 7-4 / 7-5 (2026-06-01 ~ 2026-12-06; displayed fp / torp / aa /
// armor / eva / asw / los of every fleet ship with its equipment, ★ and ex slot; tests/verify_wave61_bonus.js holds the cases).
//   * 特四式内火艇 (525) on submarines: the entry「★2 以上 + 特四式内火艇改 (526) ★2 以上 -> 火力 +1 (per 525)」 is never displayed:
//     233 records / 32 loadouts, every one with that entry active shows exactly -1 per active 525 (two ★2+ 525 -> -2), in every month
//     June ~ December, 0 records with it displayed. The ★2 +1 of 526 itself (group ids [526]) is displayed and stays.
//     The ★4 / ★8 siblings of the same shape are untested (no record) and kept as upstream has them.
const BONUS_CORRECTIONS = [
  {
    ids: [525],
    match: { shipType: [13, 14], requiresId: [526], requiresIdLevel: 2, remodel: 2 },
    dropStats: ['firePower'],
  },
];
const sameJson = (a, b) => JSON.stringify(a) === JSON.stringify(b);
function applyBonusCorrections(groups) {
  let applied = 0;
  for (const c of BONUS_CORRECTIONS) {
    for (const g of groups) {
      if (!g.ids || !sameJson(g.ids, c.ids) || !Array.isArray(g.bonuses)) continue;
      g.bonuses = g.bonuses.filter((b) => {
        const hit = Object.entries(c.match).every(([k, v]) => sameJson(b[k], v));
        if (!hit) return true;
        applied++;
        for (const st of c.dropStats) delete b.bonus[st];
        return Object.keys(b.bonus).length > 0;
      });
    }
  }
  return applied;
}

function loadBonusIndex() {
  if (cachedBonusIndex) return cachedBonusIndex;
  const bonusPath = path.join(DATA_DIR, 'noro6_bonus.json');
  const byItemId = new Map();
  const byType2 = new Map();
  let groups = [];
  if (fs.existsSync(bonusPath)) {
    groups = JSON.parse(fs.readFileSync(bonusPath, 'utf8'));
    applyBonusCorrections(groups);
    for (let gi = 0; gi < groups.length; gi++) {
      const g = groups[gi];
      g._idx = gi;
      if (g.ids) {
        for (const id of g.ids) {
          if (!byItemId.has(id)) byItemId.set(id, []);
          byItemId.get(id).push(g);
        }
      }
      if (g.types) {
        for (const t of g.types) {
          if (!byType2.has(t)) byType2.set(t, []);
          byType2.get(t).push(g);
        }
      }
    }
  }
  cachedBonusIndex = { groups, byItemId, byType2 };
  return cachedBonusIndex;
}

const isRadarEquip = (e) => e && (e.type2 === ETYPE.SMALL_RADAR || e.type2 === ETYPE.LARGE_RADAR || e.type2 === ETYPE.LARGE_RADAR_2);
const isSurfaceRadar = (e) => isRadarEquip(e) && (e.los || 0) >= 5;
const isAntiAirRadar = (e) => isRadarEquip(e) && (e.aa || 0) >= 2;
const isAccuracyRadar = (e) => isRadarEquip(e) && (e.acc || 0) >= 8;

function countBonusIds(items, ids, minLv) {
  let c = 0;
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    if (ids.includes(it.id) && (it.lv || 0) >= minLv) c++;
  }
  return c;
}

function bonusGearMatches(bonus, items) {
  if (bonus.requiresId) {
    const need = bonus.requiresIdNum != null ? bonus.requiresIdNum : 1;
    if (countBonusIds(items, bonus.requiresId, bonus.requiresIdLevel || 0) < need) return false;
  }
  if (bonus.requiresId2) {
    if (countBonusIds(items, bonus.requiresId2, bonus.requiresIdLevel2 || 0) < 1) return false;
  }
  if (bonus.requiresEquipList) {
    for (let i = 0; i < bonus.requiresEquipList.length; i++) {
      const grp = bonus.requiresEquipList[i];
      if (countBonusIds(items, grp.requiresId, grp.requiresIdLevel || 0) < (grp.requiresIdNum != null ? grp.requiresIdNum : 1)) {
        return false;
      }
    }
  }
  if (bonus.requiresType && !items.some((v) => bonus.requiresType.includes(v.type2))) {
    return false;
  }
  return true;
}

function bonusShipMatches(bonus, shipId, originalId, ctype, stype) {
  if (bonus.shipBase && !bonus.shipBase.includes(originalId)) return false;
  if (bonus.shipClass && !bonus.shipClass.includes(ctype)) return false;
  if (bonus.shipCountry && !bonus.shipCountry.includes(ctype)) return false;
  if (bonus.shipType && !bonus.shipType.includes(stype)) return false;
  if (bonus.shipId && !bonus.shipId.includes(shipId)) return false;
  return true;
}

// Compute total visible equipment stat bonuses (蓝字加成) for a ship + equip list
function calcVisibleEquipBonus(shipDef, allEquips) {
  const zero = { fp: 0, torp: 0, aa: 0, armor: 0, asw: 0, los: 0, eva: 0, acc: 0, bomb: 0, range: 0 };
  // abyssal ships only (Wave 28: practice opponents are player ships on the enemy side, isPlayerShip)
  if (!shipDef || (shipDef.isEnemy && !shipDef.isPlayerShip) || !allEquips || !allEquips.length) return zero;
  const items = [];
  for (let i = 0; i < allEquips.length; i++) {
    const e = allEquips[i];
    if (e && e.id > 0) items.push(e);
  }
  if (!items.length) return zero;

  const meta = getShipMasterMeta(shipDef.masterId);
  const shipId = shipDef.masterId || 0;
  // Soya convertible forms (650 Lighthouse, 699 Antarctic) are separate shipBase keys in noro6_bonus.json
  const originalId = (shipId === 650 || shipId === 699)
    ? shipId
    : (shipDef.rootId || meta?.rootId || shipId);
  const ctype = shipDef.ctype || meta?.ctype || 0;
  const stype = meta?.stype || shipDef.stype || 0;
  if (!shipId && !ctype && !stype) return zero;

  const { byItemId, byType2 } = loadBonusIndex();
  // Collect only candidate bonus groups relevant to currently equipped item IDs / type2s
  const seenGroup = new Set();
  const candGroups = [];
  let arCnt = 0, srCnt = 0, accRCnt = 0;
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    if (isAntiAirRadar(it)) arCnt++;
    if (isSurfaceRadar(it)) srCnt++;
    if (isAccuracyRadar(it)) accRCnt++;
    const gById = byItemId.get(it.id);
    if (gById) {
      for (let k = 0; k < gById.length; k++) {
        const g = gById[k];
        if (!seenGroup.has(g._idx)) { seenGroup.add(g._idx); candGroups.push(g); }
      }
    }
    const gByType = byType2.get(it.type2);
    if (gByType) {
      for (let k = 0; k < gByType.length; k++) {
        const g = gByType[k];
        if (!seenGroup.has(g._idx)) { seenGroup.add(g._idx); candGroups.push(g); }
      }
    }
  }
  if (!candGroups.length) return zero;

  for (let gi = 0; gi < candGroups.length; gi++) {
    const group = candGroups[gi];
    const fitItems = group.types
      ? items.filter((v) => group.types.includes(v.type2))
      : items.filter((v) => group.ids.includes(v.id));
    if (!fitItems.length) continue;

    for (let j = 0; j < group.bonuses.length; j++) {
      const b = group.bonuses[j];
      if (!bonusShipMatches(b, shipId, originalId, ctype, stype)) continue;
      if (b.requiresAR && !arCnt) continue;
      if (b.requiresSR && !srCnt) continue;
      if (b.requiresAccR && !accRCnt) continue;
      if (!bonusGearMatches(b, items)) continue;

      const minRemodel = b.remodel || 0;
      const remodelFits = minRemodel ? fitItems.filter((v) => (v.lv || 0) >= minRemodel) : fitItems;
      if (!remodelFits.length) continue;
      if (b.num && remodelFits.length < b.num) continue;

      const mult = b.num ? 1 : remodelFits.length;
      const st = b.bonus;
      if (st.firePower) zero.fp += st.firePower * mult;
      if (st.torpedo) zero.torp += st.torpedo * mult;
      if (st.antiAir) zero.aa += st.antiAir * mult;
      if (st.armor) zero.armor += st.armor * mult;
      if (st.asw) zero.asw += st.asw * mult;
      if (st.scout) zero.los += st.scout * mult;
      if (st.avoid) zero.eva += st.avoid * mult;
      if (st.accuracy) zero.acc += st.accuracy * mult;
      if (st.bomber) zero.bomb += st.bomber * mult;
      if (st.range) zero.range += st.range * mult;
    }
  }
  return zero;
}

// --- Hidden Fit Gun Bonuses & Overweight Penalties (Declarative Table: data/fit_gun.json) ---
// Primary sources: Divinity_123 (2023-03), en.kancollewiki.net Combat/Overweight_Penalty_and_Fit_Gun_Bonus,
// zh.kcwiki.cn「适重炮」, cross-checked against kancolle-replay getFit() (MIT).
function loadFitGunData() {
  if (cachedFitData) return cachedFitData;
  const raw = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'fit_gun.json'), 'utf8'));
  const bbGroupSets = {};
  for (const [k, def] of Object.entries(raw.bbGunGroups || {})) {
    bbGroupSets[k] = new Set(def.ids || []);
  }
  const cruiserSets = {};
  for (const [k, arr] of Object.entries(raw.cruiserGroups || {})) {
    cruiserSets[k] = new Set(arr || []);
  }
  const ddGroupSets = {};
  for (const [k, arr] of Object.entries(raw.ddGroups || {})) {
    ddGroupSets[k] = new Set(arr || []);
  }
  cachedFitData = { raw, bbGroupSets, cruiserSets, ddGroupSets };
  return cachedFitData;
}

const _initFit = loadFitGunData();
const CL_LIGHT_SINGLE_IDS = _initFit.cruiserSets.cl_fp_single;
const CL_LIGHT_TWIN_IDS = _initFit.cruiserSets.cl_fp_twin;
const CL_OVERWEIGHT_203_IDS = _initFit.cruiserSets.cl_group_f;
const MIKUMA_K2T_ID = 507; // 三隈改二特 (AV, retains CAV 20.3cm night & 15.5cm day bonuses per zh.kcwiki / en wiki)
const MOGAMI_K2_IDS = new Set([501, 502, 506, 507]); // 最上改二/特, 三隈改二/特

function matchBBRule(rule, shipId, ctype, stype, baseMaxHp) {
  const m = rule.match || {};
  if (m.stypes && !m.stypes.includes(stype)) return false;
  if (m.ctypes && !m.ctypes.includes(ctype)) return false;
  if (m.masterIds && !m.masterIds.includes(shipId)) return false;
  if (m.excludeMasterIds && m.excludeMasterIds.includes(shipId)) return false;
  if (m.maxBaseHp != null && baseMaxHp > m.maxBaseHp) return false;
  return true;
}

function calcFitGunBonus(ship, isNight = false) {
  let fpBonus = 0;
  let accBonus = 0;
  if (!ship || !ship.equips || !ship.equips.length) return { fpBonus, accBonus };

  // Abyssal CL/CLT daytime medium-gun overweight penalty (en.kancollewiki.net CL table Abyssals row):
  // Fixed -3 when equipped with any Medium Gun on Ho/He/To/Chi-class; Tsu-class (ツ級) receives 0!
  // (abyssal ships only; Wave 28: practice opponents (isPlayerShip) use the player fit tables below)
  if (ship.isEnemy && !ship.isPlayerShip) {
    if (!isNight && (ship.stype === STYPE.CL || ship.stype === STYPE.CLT) && !/ツ級/.test(ship.name || '')) {
      const hasMedGun = ship.equips.some((e) => e && e.type2 === ETYPE.MEDIUM_GUN);
      if (hasMedGun) accBonus += -3;
    }
    return { fpBonus, accBonus };
  }

  const { raw, bbGroupSets, cruiserSets, ddGroupSets } = loadFitGunData();
  const meta = getShipMasterMeta(ship.masterId);
  const shipId = ship.masterId || 0;
  const ctype = ship.ctype || meta?.ctype || 0;
  const stype = ship.stype;
  // Unmarried base max HP (api_taik[0]) governs the BB >92 HP rule (marriage HP must NOT disable BB fit!)
  const baseMaxHp = meta?.baseMaxHp || ship.baseMaxHp || ship.maxHp || 0;
  const isMarried = (ship.lv || 1) >= 100;
  const penMod = isMarried ? 0.6 : 1.0;

  // 1. Light Cruiser / CLT / CT: pre-cap light gun FP bonus (day & night) + verified day accuracy table
  // Source: en.kancollewiki.net & zh.kcwiki「适重炮」轻巡标准/阿贺野/大淀/Atlanta 补正表
  if (stype === STYPE.CL || stype === STYPE.CLT || stype === STYPE.CT) {
    let singleFpCnt = 0, twinFpCnt = 0, cnt152SingleSec = 0;
    let cntAB = 0, cntB = 0, cntC = 0, cntD = 0, cntE = 0, cntF = 0, cntG = 0;
    for (const e of ship.equips) {
      if (!e) continue;
      if (cruiserSets.cl_fp_single.has(e.id)) singleFpCnt++;
      if (cruiserSets.cl_152_single_sec.has(e.id)) cnt152SingleSec++;
      if (cruiserSets.cl_fp_twin.has(e.id)) twinFpCnt++;
      if (cruiserSets.cl_group_a.has(e.id) || cruiserSets.cl_group_b.has(e.id)) cntAB++;
      if (cruiserSets.cl_group_b.has(e.id)) cntB++;
      if (cruiserSets.cl_group_c.has(e.id)) cntC++;
      if (cruiserSets.cl_group_d.has(e.id)) cntD++;
      if (cruiserSets.cl_group_e.has(e.id)) cntE++;
      if (cruiserSets.cl_group_f.has(e.id)) cntF++;
      if (cruiserSets.cl_group_g.has(e.id)) cntG++;
    }
    if (singleFpCnt > 0) fpBonus += Math.sqrt(singleFpCnt);
    if (twinFpCnt > 0) fpBonus += 2 * Math.sqrt(twinFpCnt);

    if (!isNight) {
      if (cnt152SingleSec > 0) accBonus += 4 * cnt152SingleSec; // en wiki: 15.2cm Single Secondary +4N
      if (ctype === 41) {
        // Agano-class: Group B (+5/+7 for 1 gun, +6/+8 for 2+); inherits default A/B married +2 when using Group A!
        // Group F (-8/-6 for 2 guns -> -4/-3 per gun)
        if (cntB === 1) accBonus += isMarried ? 7 : 5;
        else if (cntB >= 2) accBonus += isMarried ? 8 : 6;
        else if (cntAB >= 2 && isMarried) accBonus += 2;
        if (cntF > 0) accBonus += (isMarried ? -3 : -4) * cntF;
      } else if (ctype === 52) {
        // Ooyodo-class: Group C (-2/-1.2 for 2 guns); Group F (-10/-8 for 2 guns -> married 0.8x per en wiki!)
        if (cntAB >= 2 && isMarried) accBonus += 2;
        if (cntC > 0) accBonus += -1 * cntC * penMod;
        if (cntF > 0) accBonus += -5 * cntF * (isMarried ? 0.8 : 1.0);
      } else {
        // Standard CL/CLT/CT (and Atlanta-class exception on Group E)
        if (cntAB >= 2 && isMarried) accBonus += 2;
        if (cntC > 0) accBonus += (isMarried ? -0.5 : -2.5) * cntC;
        if (cntF > 0) accBonus += -3 * cntF * penMod;
      }
      if (cntD > 0) accBonus += -3 * cntD * penMod;
      if (cntE > 0) {
        if (ctype === 99) {
          // Atlanta-class: 0 unmarried, +3 married for 2+ Group E guns
          if (cntE >= 2 && isMarried) accBonus += 3;
        } else {
          accBonus += -3 * cntE * penMod;
        }
      }
      if (cntG > 0) accBonus += -11 * cntG * (isMarried ? 0.8 : 1.0);

      // 12.7cm HA Late Models (en.kancollewiki.net):
      // CL(T)/CT: Single Late (229) +4N (Yura Kai Ni id=488: +4 + 10N); Twin Late (91) +2 + 2N
      let cnt127SingleLate = 0, cnt127TwinLate = 0;
      for (const e of ship.equips) {
        if (!e) continue;
        if (cruiserSets.ha_127_single_late && cruiserSets.ha_127_single_late.has(e.id)) cnt127SingleLate++;
        else if (cruiserSets.ha_127_twin_late && cruiserSets.ha_127_twin_late.has(e.id)) cnt127TwinLate++;
      }
      if (cnt127SingleLate > 0) {
        accBonus += shipId === 488 ? (4 + 10 * cnt127SingleLate) : (4 * cnt127SingleLate);
      }
      if (cnt127TwinLate > 0) {
        accBonus += 2 + 2 * cnt127TwinLate;
      }
    }
  }

  // 1b. Seaplane Tender (AV, including Mikuma K2T id=507) & Kamoi Kai Bo (id=500, AO): daytime medium gun overweight penalty
  // Source: zh.kcwiki「适重炮」水上机母舰中口径主炮适重补正 / en.kancollewiki.net Auxiliaries table
  // Group A (14cm/15.2cm): -6N; Group B (20.3cm/8in): -8*(married?0.6:1) - 10N; Mixed A+B: -6*Na - 10*Nb
  if (!isNight && (stype === STYPE.AV || shipId === 500)) {
    let cntAvA = 0, cntAvB = 0;
    for (const e of ship.equips) {
      if (!e) continue;
      if (cruiserSets.av_med_a.has(e.id)) cntAvA++;
      else if (cruiserSets.av_med_b.has(e.id)) cntAvB++;
    }
    if (cntAvA > 0 && cntAvB === 0) accBonus += -6 * cntAvA;
    else if (cntAvB > 0 && cntAvA === 0) accBonus += -8 * penMod - 10 * cntAvB;
    else if (cntAvA > 0 && cntAvB > 0) accBonus += -6 * cntAvA - 10 * cntAvB;
  }

  // 2. Italian CA (Zara/Pola, ctype 64): pre-cap 203mm/53 FP (+1√N) & day accuracy (+1√N)
  if (ctype === 64) {
    let itaCnt = 0;
    for (const e of ship.equips) if (e && cruiserSets.ita_203_53.has(e.id)) itaCnt++;
    if (itaCnt > 0) {
      fpBonus += Math.sqrt(itaCnt);
      if (!isNight) accBonus += Math.sqrt(itaCnt);
    }
  }

  // 3. Mogami-class (ctype 9, CA/CAV + Mikuma K2T id=507): 15.5cm Triple day accuracy (+2 base/Kai, +5 K2/K2T)
  if (!isNight && ctype === 9 && (stype === STYPE.CA || stype === STYPE.CAV || shipId === MIKUMA_K2T_ID)) {
    const cnt155 = ship.equips.filter((e) => e && cruiserSets.cl_group_c.has(e.id)).length;
    if (cnt155 > 0) accBonus += MOGAMI_K2_IDS.has(shipId) ? 5 : 2;
  }

  // 4. Heavy Cruiser / CAV (plus Mikuma K2T id=507): night IJN 20.3cm accuracy bonus (non-stacking)
  // Per en wiki / zh.kcwiki: No.1 (+10) overrides No.2/3/4 (+15) if mixed; No.2/No.3/Proto No.4 alone -> +15!
  if (isNight && (stype === STYPE.CA || stype === STYPE.CAV || shipId === MIKUMA_K2T_ID)) {
    const hasNo1 = ship.equips.some((e) => e && cruiserSets.ca_night_203_no1.has(e.id));
    const hasNo234 = ship.equips.some((e) => e && cruiserSets.ca_night_203_no234.has(e.id));
    if (hasNo1) accBonus += 10;
    else if (hasNo234) accBonus += 15;
  }

  // 5. Battleship (FBB / BB / BBV / XBB): Divinity_123 (2023) additive group model from data/fit_gun.json
  // Applies identically to day & night (no unverified 0.5x night factor)
  if (stype === STYPE.BB || stype === STYPE.FBB || stype === STYPE.BBV || stype === STYPE.XBB) {
    // Count equipped guns per BB group (large guns + Yamato 15.5cm secondary group)
    const groupCounts = {};
    for (const e of ship.equips) {
      if (!e || (e.type2 !== ETYPE.LARGE_GUN && e.type2 !== ETYPE.SECONDARY_GUN)) continue;
      for (const [gName, idSet] of Object.entries(bbGroupSets)) {
        if (idSet.has(e.id)) {
          groupCounts[gName] = (groupCounts[gName] || 0) + 1;
        }
      }
    }
    for (const rule of (raw.bbRules || [])) {
      if (!matchBBRule(rule, shipId, ctype, stype, baseMaxHp)) continue;
      for (const term of rule.terms) {
        const cnt = groupCounts[term.group] || 0;
        if (cnt <= 0 || !term.coeff) continue;
        const m = (isMarried && term.marriageMod) ? 0.6 : 1.0;
        accBonus += term.coeff * Math.sqrt(cnt) * m;
      }
    }
  }

  // 6. Destroyer (DD): Divinity_123 (2022) fit gun accuracy bonuses from data/fit_gun.json + 12.7cm Single HA Late Model on Mutsuki-class
  if (stype === STYPE.DD) {
    for (const rule of (raw.ddRules || [])) {
      const m = rule.match || {};
      const matchCtype = Array.isArray(m.ctypes) && m.ctypes.includes(ctype);
      const matchId = Array.isArray(m.masterIds) && m.masterIds.includes(shipId);
      if (!matchCtype && !matchId) continue;
      const idSet = ddGroupSets[rule.group];
      if (!idSet) continue;
      let cnt = 0;
      for (const e of ship.equips) {
        if (e && idSet.has(e.id)) cnt++;
      }
      if (cnt <= 0) continue;
      accBonus += rule.scaling === 'flat' ? rule.coeff : rule.coeff * Math.sqrt(cnt);
    }
    if (ctype === 28 && cruiserSets.ha_127_single_late) {
      // en.kancollewiki.net 12.7cm HA Late Models: Mutsuki-class + 12.7cm Single HA Late (229) -> +5
      if (ship.equips.some((e) => e && cruiserSets.ha_127_single_late.has(e.id))) {
        accBonus += 5;
      }
    }
  }

  return { fpBonus, accBonus };
}

// Fast marginal score delta of equipping `eq` on `ship` (used by optimizer auto-equip scoring!), memoised: the optimizers ask for the
// same hull and item thousands of times. What the score reads: the hull (master data; rootId / ctype / stype as the ship object gives
// them), married or not (Lv 100+), and the item's id, ★, type2 and radar stats. Bonuses of several items together are not in here.
const FIT_ITEMS = new Map(); // item id * 16 + ★ -> { i: its column in the hulls' tables, + the item fields the score reads }
const FIT_HULLS = new Map(); // masterId * 2 + married -> { masterId, rootId, ctype, stype, v: scores by column (NaN = not computed yet) }
function calcEquipFitScoreBonus(shipDef, eq) {
  if (!shipDef || !eq) return 0;
  const star = eq.lv || 0;
  if (shipDef.isEnemy || !Number.isInteger(eq.id) || !Number.isInteger(star) || star < 0 || star > 15) return equipFitScore(shipDef, eq); // (practice opponents, odd items)
  const ik = eq.id * 16 + star;
  let it = FIT_ITEMS.get(ik);
  if (!it) FIT_ITEMS.set(ik, (it = { i: FIT_ITEMS.size, type2: eq.type2, los: eq.los, aa: eq.aa, acc: eq.acc }));
  else if (it.type2 !== eq.type2 || it.los !== eq.los || it.aa !== eq.aa || it.acc !== eq.acc) return equipFitScore(shipDef, eq); // (another item under this id)
  const hk = shipDef.masterId * 2 + ((shipDef.lv || 1) >= 100 ? 1 : 0);
  let h = FIT_HULLS.get(hk);
  if (!h || h.masterId !== shipDef.masterId || h.rootId !== shipDef.rootId || h.ctype !== shipDef.ctype || h.stype !== shipDef.stype) {
    const meta = getShipMasterMeta(shipDef.masterId);
    if (!meta || !meta.baseMaxHp) return equipFitScore(shipDef, eq); // (no master data: the ship's own max HP counts)
    FIT_HULLS.set(hk, (h = { masterId: shipDef.masterId, rootId: shipDef.rootId, ctype: shipDef.ctype, stype: shipDef.stype, v: new Float64Array(256).fill(NaN) }));
  }
  if (it.i >= h.v.length) {
    const v = new Float64Array(Math.max(2 * h.v.length, it.i + 1)).fill(NaN);
    v.set(h.v);
    h.v = v;
  }
  let s = h.v[it.i];
  if (Number.isNaN(s)) s = h.v[it.i] = equipFitScore(shipDef, eq);
  return s;
}
function equipFitScore(shipDef, eq) {
  const vb = calcVisibleEquipBonus(shipDef, [eq]);
  const fit = calcFitGunBonus({ ...shipDef, equips: [eq] }, false);
  // Firepower/Torp + Fit FP + Accuracy/Fit Acc + Evasion + AA/LoS marginal value
  return (vb.fp + fit.fpBonus) * 10
    + vb.torp * 8
    + (vb.acc + fit.accBonus) * 4.5
    + vb.eva * 2.5
    + vb.aa * 2
    + vb.los * 2
    + vb.bomb * 12;
}

module.exports = {
  loadShipMeta,
  getShipMasterMeta,
  getRemodelRootId,
  loadFitGunData,
  calcVisibleEquipBonus,
  calcFitGunBonus,
  calcEquipFitScoreBonus,
  BONUS_CORRECTIONS,
  applyBonusCorrections,
  CL_LIGHT_SINGLE_IDS,
  CL_LIGHT_TWIN_IDS,
  CL_OVERWEIGHT_203_IDS,
};
