'use strict';

// KanColle Phase 2 (2024-2026) combat constants & lookup tables

const CAPS = {
  AIR: 170,
  ASW: 170,
  TORPEDO: 180,
  DAY_SHELL: 220,
  NIGHT: 360,
};

// Ship Type IDs (api_stype)
const STYPE = {
  DE: 1,   // 海防舰
  DD: 2,   // 驱逐舰
  CL: 3,   // 轻巡洋舰
  CLT: 4,  // 重雷装巡洋舰
  CA: 5,   // 重巡洋舰
  CAV: 6,  // 航空巡洋舰
  CVL: 7,  // 轻空母
  FBB: 8,  // 巡洋战舰/高速战舰
  BB: 9,   // 战舰
  BBV: 10, // 航空战舰
  CV: 11,  // 正规空母
  XBB: 12, // 超弩级战舰
  SS: 13,  // 潜艇
  SSV: 14, // 潜水空母
  AP: 15,  // 补给舰(敌)
  AV: 16,  // 水上机母舰
  LHA: 17, // 扬陆舰
  CVB: 18, // 装甲空母
  AR: 19,  // 工作舰
  AS: 20,  // 潜水母舰
  CT: 21,  // 练习巡洋舰
  AO: 22,  // 补给舰
};

const STYPE_CODE = {
  1: 'DE', 2: 'DD', 3: 'CL', 4: 'CLT', 5: 'CA', 6: 'CAV',
  7: 'CVL', 8: 'FBB', 9: 'BB', 10: 'BBV', 11: 'CV', 12: 'BB',
  13: 'SS', 14: 'SSV', 15: 'AO', 16: 'AV', 17: 'LHA', 18: 'CVB',
  19: 'AR', 20: 'AS', 21: 'CT', 22: 'AO',
};

const STYPE_ZH = {
  1: '海防', 2: '驱逐', 3: '轻巡', 4: '雷巡', 5: '重巡', 6: '航巡',
  7: '轻母', 8: '战巡', 9: '战舰', 10: '航战', 11: '正航', 12: '战舰',
  13: '潜艇', 14: '潜母', 15: '补给', 16: '水母', 17: '扬陆', 18: '装母',
  19: '工作', 20: '潜补', 21: '练巡', 22: '补给',
};

// Equipment Type IDs (api_type[2])
const ETYPE = {
  SMALL_GUN: 1,
  MEDIUM_GUN: 2,
  LARGE_GUN: 3,
  SECONDARY_GUN: 4,
  TORPEDO: 5,
  FIGHTER: 6,
  DIVE_BOMBER: 7,
  TORP_BOMBER: 8,
  CARRIER_RECON: 9,
  SEAPLANE_RECON: 10,
  SEAPLANE_BOMBER: 11,
  SMALL_RADAR: 12,
  LARGE_RADAR: 13,
  SONAR: 14,
  DEPTH_CHARGE: 15, // both DCP and DC share type[2]=15 (distinguished by icon or subtype/id)
  TURBINE: 17,
  TYPE3_SHELL: 18,
  AP_SHELL: 19,
  AA_GUN: 21,
  MIDGET_SUB: 22,
  DAMCON: 23,
  LANDING_CRAFT: 24,
  AUTOGYRO: 25,
  ASW_PATROL: 26,
  BULGE_M: 27,
  BULGE_L: 28,
  SEARCHLIGHT: 29,
  DRUM: 30,
  REPAIR_FACILITY: 31,
  SS_TORP: 32,
  STAR_SHELL: 33,
  COMMAND_FACILITY: 34,
  SCAMP: 35,
  AAFD: 36,
  ANTI_GROUND_ROCKET: 37,
  LOOKOUT: 39,
  LARGE_SONAR: 40,
  FLYING_BOAT: 41,
  LARGE_SEARCHLIGHT: 42,
  RATION: 43,
  SEAPLANE_FIGHTER: 45,
  AMP_TANK: 46,
  SUB_RADAR: 51,
  SMOKE_GENERATOR: 54,
  JET_FIGHTER: 56,
  JET_FIGHTER_BOMBER: 57,
  LARGE_RADAR_2: 93,
  CARRIER_RECON_2: 94,
};

// Armor-penetrating Depth Charges (zh.kcwiki「防御力计算」: sqrt(asw - 2) + (DE ? 1 : 0))
const PURE_DC_IDS = new Set([226, 227, 377, 378, 439, 472, 488]); // 九五式爆雷, 二式爆雷, RUR-4A, 対潜短魚雷, Hedgehog, Mk.32, 二式爆雷改二
// ASW Synergy classification (en.kancollewiki.net/Combat/Anti-Submarine_Warfare#ASW_Synergy):
// Kept separate from PURE_DC_IDS armor-penetration!
// - RUR-4A (377) & Mk.32 (472) act as Depth Charge Projectors (DCP / 投射機) for synergy.
// - Mortars (346, 347) are NEITHER DC nor DCP for the new set (DCP+DC 1.1, small sonar+DCP+DC), but they are an old-set partner:
//   sonar + mortar = 1.15 (wikiwiki「対潜攻撃」/ zh 反潜三件套 旧型套装「任意[声呐系] + 任意[爆雷系]/任意[喷进炮]」, Wave 51; en lists no
//   mortar synergy). zh's small sonar + DC = 1.15 × 1.15 = 1.3225 is NOT followed (en / ja 1.15).
const ASW_SYNERGY_DC_IDS = new Set([226, 227, 378, 439, 488]); // 九五式爆雷, 二式爆雷, 対潜短魚雷(試作初期型), Hedgehog, 二式爆雷改二
const ASW_SYNERGY_DCP_IDS = new Set([44, 45, 287, 288, 377, 472, 569]); // 九四式, 三式, 三式集中, 試製15cm9連装, RUR-4A, Mk.32, 三式爆雷投射機改
// 九五式爆雷 (226), 二式爆雷 (227), 二式爆雷改二 (488) do NOT gain day shelling FP (0.75√★) or ASW accuracy (1.3√★) improvement (en Improvement)
const NO_SHELL_ASW_IMPROV_DC_IDS = new Set([226, 227, 488]);
// Passive Sonars (not active sonar for Sanma, still sonar for ASW)
const PASSIVE_SONAR_IDS = new Set([46, 132, 149]); // 九三式, 零式, 四式水中听音机
// Late-model Submarine Torpedoes (后期型舰首鱼雷, eligible for dedicated Submarine Cut-Ins)
const LATE_SUB_TORP_IDS = new Set([213, 214, 383, 441, 443, 457, 461, 512]);
// Anti-Installation Dive Bombers (対地艦爆, verified against en.kancollewiki.net/Combat/Anti-Installation & api_start2)
// Carriers carrying >=1 active (planes > 0) dive bomber in this set CAN target installations during day shelling even alongside normal DBs.
const ANTI_INSTALL_DB_IDS = new Set([64, 148, 233, 277, 305, 306, 319, 320, 391, 392, 420, 421, 474, 541, 544, 550, 551, 552, 578, 587]);
// Fighter-Bombers (爆戦, type2=7 Dive Bombers that qualify for +0.25*★ AA in Fighter Power; regular DBs with AA>0 do NOT!)
// Note: per en Improvement, Fighter-Bombers (incl. 447/487, whose 0.2*★ is ASW-only) do NOT gain aerial/day-shelling +0.2*★ dive-bomb improvement.
const FIGHTER_BOMBER_IDS = new Set([60, 154, 219, 233, 277, 316, 447, 474, 475, 476, 487, 557, 558]);
// Fighter-bombers whose ★ adds NO fighter power (§92 KCNav check, 2026-12-17: the battles where the term decides the air state
// favour "no bonus" 13 to 2 for F4U-4 474 / F4U-7 476, 12 to 0 for the night fighter-bombers 557 / 558; the Zero fighter-bombers'
// 0.25·★ is confirmed 17 to 1). AU-1 475: no deciding battle either (KCNav would give < 1 per 400 requests) -- the same F4U family
// and the same api_type[4] class (50) as F4U-4 / F4U-7 -> no ★ term (推断). F4U-1D 233 (class 46), FM-2 277 (21), Re.2001 CB改 316 (14):
// no deciding battle, no confirmed sibling -> 0.25·★ as before (undecided).
const FB_NO_STAR_AP_IDS = new Set([474, 475, 476, 557, 558]);
const AIR_IMPROV_FB_IDS = new Set(); // Kept empty (exported for backward compatibility): 447/487 have '-' in Dive Bomb column on en Improvement
// Secondary Guns with linear improvement FP scaling (en Improvement / wikiwiki「改修工廠」):
// 0.3*★: 15.5cm Triple Secondary (12, 234, 463), 15.2cm Triple (247), 5inch Twin Concentrated Secondary (467)
// 0.2*★: High-Angle Secondary Guns (icon === 16, EXCEPT 135 90mm Single HA which is Default sqrt(★)!) & 15cm Single Secondary (565)
// Standard sqrt(★): OTO 152mm (134), 90mm Single HA (135), 15.2cm Single (11) — en Improvement "Default" row lists only 15.2cm
// Single and OTO among the secondaries (wikiwiki「改修工廠」likewise).
// Wave 51: 15cm Twin (77) and 10.2cm Triple (566) moved from sqrt(★) to 0.3*★ (en Improvement linear table: secondaries 0.2 for
// FP <= 3, 0.3 for FP >= 5; both have FP 4, not covered by either row -> 0.3 "?" per wikiwiki).
const SEC_GUN_LINEAR_03_IDS = new Set([12, 234, 247, 463, 467, 77, 566]);
const SEC_GUN_LINEAR_02_IDS = new Set([10, 66, 71, 130, 160, 172, 220, 275, 358, 430, 464, 524, 556, 565]);
const SEC_GUN_SQRT_EXEMPT_IDS = new Set([135]);
const NORTHERN_CAMO_ID = 268; // 北方迷彩(+北方装備): +3 Armor & post-cap Evasion bonus in World 3 (3-1..3-5)
// Anti-Installation rocket / mortar / landing craft / amphibious tank IDs (verified against en.kancollewiki.net/Combat/Anti-Installation Table A1 & A2)
const WG42_ID = 126;
const TYPE4_ROCKET_ID = 348;      // 艦載型 四式20cm対地噴進砲
const TYPE4_ROCKET_CONC_ID = 349; // 四式20cm対地噴進砲 集中配備
const MORTAR_ID = 346;            // 二式12cm迫撃砲改
const MORTAR_CONC_ID = 347;       // 二式12cm迫撃砲改 集中配備
// A1 Soft-Skinned groups:
const TOKU_DAIHATSU_IDS = new Set([193, 482, 514]);                 // Group b (x1.15): 特大発, 特大発+III号(北非), 特大発+III号J
const DAIHATSU_TANK_IDS = new Set([166, 449, 482, 514]);            // Group c1 single (x1.5): 八九式, 一式砲戦車, III号(北非), III号J
const DAIHATSU_C1_EXTRA_IDS = new Set([494, 495]);                  // Group c1* multiple-only (x1.3 when c1+c1* >= 2): チハ, チハ改
const DAIHATSU_C2_IDS = new Set([436]);                             // Group c2 (x1.5 / x1.3): II号戦車(北非)
const DAIHATSU_C3_IDS = new Set([576]);                             // Group c3 (x1.5 / x1.3): R35&フランス兵
const DAIHATSU_D_IDS = new Set([355, 495, 514]);                    // Group d (x1.1): M4A1 DD, チハ改, III号J
const DAIHATSU_11TH_REG_ID = 230;                                   // 特大発動艇+戦車第11連隊
const DAIHATSU_M4A1_ID = 355;                                       // M4A1 DD
const DAIHATSU_AB_BOAT_ID = 408;                                    // 装甲艇(AB艇)
const DAIHATSU_ARMED_ID = 409;                                      // 武装大発
const DAIHATSU_PANZER2_ID = 436;                                    // 大発動艇(II号戦車/北アフリカ仕様)
const DAIHATSU_TYPE1_ID = 449;                                      // 特大発動艇+一式砲戦車
const DAIHATSU_PANZER3_ID = 482;                                    // 特大発動艇+III号戦車(北アフリカ仕様)
const DAIHATSU_CHIHA_ID = 494;                                      // 特大発動艇+チハ
const DAIHATSU_CHIHA_KAI_ID = 495;                                  // 特大発動艇+チハ改
const DAIHATSU_PANZER3J_ID = 514;                                   // 特大発動艇+III号戦車J型
const DAIHATSU_R35_ID = 576;                                        // 大発動艇(R35&フランス兵)
const KAMI_TANK_ID = 167;                                           // 特二式内火艇 (Group f)
const KATSU_TANK_ID = 525;                                          // 特四式内火艇 (Group a + A214)
const KATSU_TANK_KAI_ID = 526;                                      // 特四式内火艇改 (Group a + f* + A214 + A215)
const AMP_TANK_IDS = new Set([167, 525, 526]);                      // All amphibious vehicles
const AB_SYNERGY_G1_IDS = new Set([68, 193, 166, 449, 436, 525, 526, 576]);
const AB_SYNERGY_G2_IDS = new Set([230, 482, 494, 495, 514, 167]);

// Formations: 1=单纵, 2=复纵, 3=轮型, 4=梯形, 5=单横, 6=警戒
// Verified against zh.kcwiki / wikiwiki.jp (nightEva: 1.0/1.0/1.0/1.3/1.2)
// ASW evasion (wikiwiki「命中と回避について」回避項(対潜) / zh.kcwiki「命中与回避」反潜战的回避项, both identical):
//   pre-cap formation mod aswEva: 単縦/複縦/輪形 1.0, 梯形 1.3, 単横 1.1;
//   post-cap 回避項(対潜) = (基本回避項(キャップ後) - 燃料補正) × 梯形陣回避補正 aswEvaPost (1.4, echelon defender only).
//   Divergence: en.kancollewiki only lists a single pre-cap 1.4 for echelon; the jp/zh two-stage model is followed.
// Echelon shelling evasion: 1.4, but 1.45 against an attacker in Double Line (wikiwiki「命中と回避について」; zh 1.45, en 1.4) —
// applied in combat.js doDayShellAttack (ECHELON_SHELL_EVA_VS_DOUBLE_LINE), Wave 51.
const ECHELON_SHELL_EVA_VS_DOUBLE_LINE = 1.45;
const FORMATIONS = {
  1: { id: 1, name: '单纵阵', shell: 1.0,  torp: 1.0, asw: 0.6, night: 1.0, fleetAA: 1.0, shellAcc: 1.0, shellEva: 1.0, torpAcc: 1.0,  torpEva: 1.0, aswAcc: 1.0, aswEva: 1.0, nightAcc: 1.0, nightEva: 1.0, flagProtect: 0.45 },
  2: { id: 2, name: '复纵阵', shell: 0.8,  torp: 0.8, asw: 0.8, night: 1.0, fleetAA: 1.2, shellAcc: 1.2, shellEva: 1.0, torpAcc: 0.8,  torpEva: 1.0, aswAcc: 1.2, aswEva: 1.0, nightAcc: 0.9, nightEva: 1.0, flagProtect: 0.60 },
  3: { id: 3, name: '轮型阵', shell: 0.7,  torp: 0.7, asw: 1.2, night: 1.0, fleetAA: 1.6, shellAcc: 1.0, shellEva: 1.1, torpAcc: 0.4,  torpEva: 1.1, aswAcc: 1.0, aswEva: 1.0, nightAcc: 0.7, nightEva: 1.0, flagProtect: 0.75 },
  4: { id: 4, name: '梯形阵', shell: 0.75, torp: 0.6, asw: 1.1, night: 1.0, fleetAA: 1.0, shellAcc: 1.2, shellEva: 1.4, torpAcc: 0.72, torpEva: 1.3, aswAcc: 1.2, aswEva: 1.3, aswEvaPost: 1.4, nightAcc: 0.9, nightEva: 1.3, flagProtect: 0.60 },
  5: { id: 5, name: '单横阵', shell: 0.6,  torp: 0.6, asw: 1.3, night: 1.0, fleetAA: 1.0, shellAcc: 1.2, shellEva: 1.3, torpAcc: 0.3,  torpEva: 1.4, aswAcc: 1.2, aswEva: 1.1, nightAcc: 0.8, nightEva: 1.2, flagProtect: 0.60 },
  6: { id: 6, name: '警戒阵', shell: 1.0,  torp: 1.0, asw: 0.6, night: 1.0, fleetAA: 1.1, shellAcc: 1.0, shellEva: 1.0, torpAcc: 1.0,  torpEva: 1.0, aswAcc: 1.0, aswEva: 1.0, nightAcc: 1.0, nightEva: 1.0, flagProtect: 0.60, isVanguard: true },
};

// Phase L wave L2 (design_lbas §3.2, ADDENDUM A3): enemy COMBINED-fleet formations (ids 11-14), a SEPARATE table so that
// FORMATIONS (ids 1-6, validated by pvp.js / server.js) is unchanged. Resolved by combat.simulateBattle only when
// options.enemyEscort is present. Each entry has per-fleet formation objects (`main` / `escort`) with the same field names
// as FORMATIONS, so the existing attack functions can take them as atkForm / defForm unchanged.
// Sources: en "Combined Fleet" §Formation Selection (Dmg / Acc / Eva per phase, AA, FS columns; Divinity_123 2021/2023 data),
// en "Accuracy, Evasion and Criticals" Mod_formation tables (accuracy rows "Combined Fleet Cruising Formation 1-4", evasion rows
// of the same name), en "Damage Calculations" §Formation (combined table), en "Shooting Order and Targeting" §Combined Fleets FP,
// wikiwiki「対空砲火」敵連合艦隊 (fleet-AA formation modifier 第三警戒 1.5 / 第一警戒 1.1).
// "?" = the wikis mark the value unknown / uncertain; 1.0 (or the stated fallback) is used and the "?" is kept here:
//  - torp (damage) of the MAIN fleet is "-" on en (only the escort fires torpedoes there); the escort value is used "?"
//    (wikiwiki「連合艦隊」: some abyssal main-fleet ships do fire opening torpedoes).
//  - night damage of both fleets "?" -> 1.0. CF1 night acc / eva "?", CF2 night eva "?" -> 1.0.
//  - ASW acc: CF1 "1.2~1.25?" (Combined Fleet page) vs 1.25 (Accuracy page) -> 1.25 "?"; CF2-4 "?" -> 1.0.
//  - ASW eva: Accuracy page CF1 / CF3 / CF4 = 1.0, CF2 "?" -> 1.0.
//  - shelling eva CF1 "1.1~1.2?" -> 1.1 "?" (losing value 1.2); torpedo eva CF2 "?" -> 1.0; torpedo acc CF3 "0.4?".
//  - flagProtect: en FS table CF2 60%, CF4 60%, CF1 "?", CF3 "?" -> 0.60 "?" for CF1 / CF3 (losing alternative for CF3:
//    the single-fleet Diamond 75%, by the en note "Similar to Diamond"). Inherited by the escort flagship at night (en).
function cfFleetForm(id, name, f) {
  return {
    id, name, shell: f.shell, torp: f.torp, asw: f.asw, night: 1.0, fleetAA: f.fleetAA,
    shellAcc: f.shellAcc, shellEva: f.shellEva, torpAcc: f.torpAcc, torpEva: f.torpEva,
    aswAcc: f.aswAcc, aswEva: f.aswEva, nightAcc: f.nightAcc, nightEva: f.nightEva,
    flagProtect: f.flagProtect, isCombined: true,
  };
}
function cfFormation(id, name, f) {
  return { id, name, fleetAA: f.fleetAA, flagProtect: f.flagProtect, main: cfFleetForm(id, name, f), escort: cfFleetForm(id, name, f) };
}
const ENEMY_CF_FORMATIONS = {
  11: cfFormation(11, '第一警戒航行序列', { shell: 0.8, torp: 0.7, asw: 1.3, fleetAA: 1.1, shellAcc: 0.9, shellEva: 1.1, torpAcc: 0.75, torpEva: 1.0, aswAcc: 1.25, aswEva: 1.0, nightAcc: 1.0, nightEva: 1.0, flagProtect: 0.60 }),
  12: cfFormation(12, '第二警戒航行序列', { shell: 1.0, torp: 0.9, asw: 1.1, fleetAA: 1.0, shellAcc: 1.0, shellEva: 1.3, torpAcc: 1.0, torpEva: 1.0, aswAcc: 1.0, aswEva: 1.0, nightAcc: 0.9, nightEva: 1.0, flagProtect: 0.60 }),
  13: cfFormation(13, '第三警戒航行序列', { shell: 0.7, torp: 0.6, asw: 1.0, fleetAA: 1.5, shellAcc: 0.8, shellEva: 1.1, torpAcc: 0.4, torpEva: 1.0, aswAcc: 1.0, aswEva: 1.0, nightAcc: 0.7, nightEva: 1.1, flagProtect: 0.60 }),
  14: cfFormation(14, '第四警戒航行序列', { shell: 1.1, torp: 1.0, asw: 0.7, fleetAA: 1.0, shellAcc: 1.1, shellEva: 1.0, torpAcc: 1.2, torpEva: 1.0, aswAcc: 1.0, aswEva: 1.0, nightAcc: 1.0, nightEva: 1.0, flagProtect: 0.60 }),
};

// Player SINGLE fleet vs enemy COMBINED fleet (6v12) battle constants (wave L2, design_lbas §3.3).
const CF_BATTLE = {
  // Mod_CF (additive, pre-cap, inside the basic attack power): en "Damage Calculations" tab "Single vs Combined":
  // Vs Main Fleet: Allies +5 / Enemy (main) +10; Vs Escort: Allies +5 / Enemy (escort) -5; Torpedo: Allies +10 / Enemy +10.
  // Airstrike: en tab "Airstrike vs Combined": Allies -10 vs the main fleet, -20 vs the escort (inside Type x (... + 25 + Mod_CF)).
  // ASW and night attacks have no Mod_CF (en formulas; wikiwiki「連合艦隊」「昼の対潜攻撃、夜戦(対潜除く)、航空戦は通常艦隊と全く同じ」).
  pow: { shellAlly: 5, shellEnemy: { main: 10, escort: -5 }, torp: 10, airAlly: { main: -10, escort: -20 } },
  // Base accuracy (en "Accuracy, Evasion and Criticals", fleet-type base accuracy tables, Divinity_123):
  //  shelling: player single -> combined 80; abyssal combined main -> single 90, combined escort -> single 75.
  //  torpedo:  player single -> combined 50; abyssal combined main / escort -> single "?" -> the abyssal single value 85 "?".
  //  airstrike: player single -> abyssal main 115 / abyssal escort 80; abyssal airstrikes keep the existing 95 (unchanged
  //  model; en lists abyssal -> "Player Main" 110, not applied to single-fleet battles either).
  //  DE shelling base 77 (single fleet) has no combined-fleet value -> 80 for every ally ship "?".
  acc: { shellAlly: 80, shellEnemy: { main: 90, escort: 75 }, torpAlly: 50, torpEnemy: 85, airAlly: { main: 115, escort: 80 } },
  // Enemy combined-fleet AA (wikiwiki「対空砲火」敵連合艦隊; en "Aerial Combat" Mod_CF): proportional
  // floor(AdjAA x Mod_CF / 400 x planes), fixed floor((AdjAA + FleetAA) x Mod_CF x K x 0.75 / 8); Mod_CF main 0.8, escort 0.48;
  // fleet AA = floor(formation fleetAA x sum over all 12 ships) x 2. (en's extra bullet "0.8 if in Single Fleets vs Combined
  // Fleets" is read as the enemy main-fleet value; no modifier is applied to the player's single-fleet AA "?" — ww silent.)
  aaModCF: { main: 0.8, escort: 0.48 },
  // Fleet selection before the target pick (en "Shooting Order and Targeting" §Combined Fleets, Divinity_123 2022):
  //  shelling where both fleets can be targeted 61% main / 39% escort; closing torpedo 35% / 65%; airstrike, OASW and opening
  //  torpedo: no fleet selection (uniform over all surviving ships). FS-protection defenders: airstrike / OASW "All",
  //  opening torpedo / shelling / closing torpedo "Main only". (LBAS 45 / 55 main-only lives in lbas.js, wave L1.)
  selectMain: { shellBoth: 0.61, closingTorp: 0.35 },
  // Player echelon vs a combined fleet (en Accuracy page "Echelon vs Combined Fleet": torpedo acc 0.6, night acc 0.8?;
  // evasion "Echelon (vs combined)": shelling 1.2, torpedo 1.3, ASW 1.3, night 1.1).
  echelonVsCF: { torpAcc: 0.6, nightAcc: 0.8, shellEva: 1.2, torpEva: 1.3, aswEva: 1.3, nightEva: 1.1 },
  // Night opponent (D34; en "Combined Fleet" §Combined Fleet Night Battle and wikiwiki「連合艦隊」味方通常艦隊・敵連合艦隊 agree):
  // escort score = (escort flagship alive ? 1 : 0) + per escort ship (not chuuha or worse 1 / chuuha 0.7 / taiha or sunk 0);
  // score >= 3 -> night vs the escort, < 3 -> vs the main fleet; main fleet all sunk -> escort. ww 未確定事項 (flagship
  // chuuha +1 / taiha +0.7?, 5+ escorts alive = escort unconditionally?, PT / submarine scores) are not modelled "?".
  nightScore: { threshold: 3, healthy: 1, chuuha: 0.7, flagAlive: 1 },
};

// Supply depot (集積地棲姫, installType 'depot') post-cap bonuses (design_lbas §3.4): en "Combat/Anti-Installation" §Post-Cap
// Bonuses, table C (Supply Depot Princesses). [single, additional multiplier when the count reaches 2] like table A1.
// Applied after the cap in day shelling and night attacks (not in carrier night air attacks: en notes the modifiers work
// there only for Supply Depot Princess C Vacation Mode). Values marked "?" on en keep their "?" (Cc3).
// Landing Forces 1.85 / 1.45 / 1.2 for 1 / 2 / 3 equipped: read as cumulative (x1.85, then x1.45 for the 2nd, x1.2 for the 3rd)
// "?" — en gives only the per-count row (alternative: a single value per count).
// Improvement: [1 + avg landing-craft star/50 + avg Ka-Tsu star/50]^N, N = 1 + (any group A item) + (any group B item) "?"
// (en "+1 to N for each unique group A and B"); Ka-Mi: 1 + avg star/30.
// Airstrike vs depots (en "Airstrike And Land-Base Bonus" Mod_Inst, Divinity_123 2024): x1.5 or x2.4 at 50% / 50%.
// Army land units (type2 52: 496 陸軍歩兵部隊 / 497 九七式中戦車(チハ) / 498 新砲塔(チハ改) / 499 歩兵+チハ改; only 第百一号輸送艦(改)
// carries them): ONE pre-cap multiplier M per army set against installations, day and night (§92 KCNav follow-up, 2026-12-17:
// 620 hits at 6-4 N / 7-5 Q). The en wiki rows (group letters b / c1 / c1* / d, A2/B2 x1.2+60 ..., "forces >= 2" x2+100) all
// underpredict (best variant 416 / 620 hits impossible); M fits with 71 / 567 (0~3 per non-depot group, night obs/pred 1.00~1.04).
// Soft / depot: M = base x the per-copy factors (within 4 % of every observed set: 496+497 88, 498+499 232, 496+497+497 129,
// 497+497+498 111, 496+498 145, 497+498 76, 497+498+499 354). Pillbox / island: the observed sets (the hard / soft ratio is not
// constant), otherwise the soft M "?" (no data; the hits sit deep in the cap -- a 20 % error in M moves damage ~2~3 %). Harbour
// Summer / northern: no data -> the soft M "?". Depot post-cap (DEPOT_POSTCAP: Ca / Cb / Cc1* / forces) stays as it is (confirmed).
const ARMY_UNIT_PRECAP = Object.freeze({
  base: 21,
  perCopy: Object.freeze({ 496: 2.8, 497: 1.47, 498: 2.4, 499: 4.5 }),
  hard: Object.freeze({ '496,497': { pillbox: 66, island: 65 }, '498,499': { pillbox: 304 }, '496,497,497': { pillbox: 124 }, '497,497,498': { pillbox: 99 } }),
});

const DEPOT_POSTCAP = {
  wg: [1.25, 1.3], rocket: [1.2, 1.4], mortar: [1.15, 1.2],
  ca: 1.7,                                                   // any landing craft / Ka-Tsu / landing force
  cbIds: new Set([193, 482, 514, 496, 499]), cb: 1.2,
  cc1Ids: new Set([166, 449, 482, 514, 496, 499]), cc1: 1.3,
  cc1StarExtraIds: new Set([494, 495, 497, 498]), cc1Star: 1.6, // Cc1*: count(Cc1 + these) >= 2
  cc2Ids: new Set([436]), cc2: [1.3, 1.6],
  cc3Ids: new Set([576]), cc3: [1.3, 1.6],                   // "?" on en
  cdIds: new Set([355, 495, 514, 498, 499]), cd: 1.2,
  ceIds: new Set([408, 409]), ce: 1.5,
  ceStarExtraIds: new Set([525, 526]), ceStar: 1.1,          // Ce*: count(Ce) >= 2 or count(Ka-Tsu / Ka-Tsu Kai) >= 2 (§92 KCNav check; en's footnote read as their sum before)
  cfId: 167, cf: 1.7, cfStarKaiId: 526, cfStar: 1.5,          // Cf*: count(Ka-Mi) + 2 x count(Ka-Tsu Kai) >= 2 (en footnote)
  forces: [1.85, 1.45, 1.2], landingForceType2: 52,
  groupAIds: new Set([166, 449, 482, 514, 496, 499]), groupBIds: new Set([436, 576]),
  airstrike: [1.5, 2.4],
};

// Vanguard defender hit-rate multipliers by slot position (1..6, normal maps)
const VANGUARD_DEF_HIT_MULT = {
  // Shelling/night: verified against zh.kcwiki / wikiwiki.jp normal-map Vanguard table
  shell: {
    dd:    [0.95, 0.95, 0.80, 0.80, 0.69, 0.64],
    other: [0.95, 0.95, 0.95, 0.95, 0.86, 0.86],
  },
  // Torpedo: verified against zh.kcwiki「命中与回避」雷击警戒阵补正表 (normal maps)
  torp: {
    dd:    [0.90, 0.90, 0.65, 0.58, 0.50, 0.42],
    other: [0.90, 0.90, 0.77, 0.67, 0.64, 0.55],
  },
};

// Proficiency accuracy & crit rate rank tables (rank 0..7, zh.kcwiki / en.kancollewiki.net)
// Acc_prof = floor(sqrt(0.1 * avgExp)) + PROF_ACC_MOD[rank] -> [0, 1, 2, 4, 5, 6, 8, 12]
// Crit_prof (slot) = floor((slot0 ? 0.8 : 0.6) * PROF_CRIT_RANK_CONST[rank]) -> slot0: 8, other: 6 at rank 7
const PROF_AIRSTRIKE_ACC = [0, 1, 2, 4, 5, 6, 8, 12];
const PROF_AIRSTRIKE_CRIT_RATE = [0, 1, 2, 3, 4, 5, 7, 10];
const PROF_CRIT_RANK_CONST = [0, 1, 2, 3, 4, 5, 7, 10];
const PROF_ACC_MOD = [0, 0, 1, 2, 3, 4, 6, 9];

// Special equipment IDs
const DAMCON_IDS = { TEAM: 42, GODDESS: 43 }; // 应急修理要员 / 应急修理女神
const TORP_SQD_LOOKOUT_ID = 412; // 水雷战队 熟练瞭望员
const GUN_D2_ID = 267; // 12.7cm连装炮D型改二
const GUN_D3_ID = 366; // 12.7cm连装炮D型改三
const TURBINE_ID = 33; // 改良型舰本式涡轮机
const ENH_BOILER_ID = 34; // 强化型舰本式锅炉
const NEW_BOILER_ID = 87; // 新型高温高压锅炉
const GUN_46CM_IDS = new Set([9, 117, 276]); // 46cm三连装炮系 (fleetAA mult 0.25)

// Normal abyssal submarines that CANNOT fire opening torpedoes (only elite/flagship/princess/oni can)
const ABYSSAL_NO_OPEN_TORP_SUB_IDS = new Set([1530, 1531, 1570]);

// Engagement: 1=同航(45%), 2=反航(30%), 3=T优(15%), 4=T劣(10%)
const ENGAGEMENTS = [
  { id: 1, name: '同航战', mod: 1.0, prob: 0.45 },
  { id: 2, name: '反航战', mod: 0.8, prob: 0.30 },
  { id: 3, name: 'T字有利', mod: 1.2, prob: 0.15 },
  { id: 4, name: 'T字不利', mod: 0.6, prob: 0.10 },
];

// Proficiency tables (rank 0..7)
// Critical damage bonus per slot (wikiwiki「艦載機熟練度」: slot0 = floor(sqrt(exp)+C)/100, other = floor(sqrt(exp)+C)/200).
// Rank 0 (exp 0..9) uses midpoint exp≈4.5 -> floor(sqrt(4.5))=2 (+0.02 slot0 / +0.01 other), matching live crits 1795294918737 & 1795634568341.
// Rank 7 (>>, internal 100..120): 120 since §92 KCNav check (2026-12-17): 12,139 clean fleet air battles, the battles where the
// term decides the air state favour 120 over 110 by 20 to 5 (held-out 19 to 4); the accuracy term floor(sqrt(0.1 * exp)) is 3
// either way. Ranks 1..6 keep their range midpoints.
const PROF_INTERNAL_MID = [0, 17, 32, 47, 62, 77, 92, 120];
const PROF_FIGHTER_BONUS = [0, 0, 2, 5, 9, 14, 14, 22];
const PROF_SPB_BONUS = [0, 0, 1, 1, 1, 3, 3, 6];
const PROF_CRIT_BONUS_OTHER = [0.01, 0.025, 0.035, 0.045, 0.055, 0.065, 0.080, 0.100];
const PROF_CRIT_BONUS_SLOT1 = [0.02, 0.05, 0.07, 0.09, 0.11, 0.13, 0.16, 0.20];

// Air State constants: AS+=1, AS=2, AP=3, AD=4, AI=5
const AIR_STATES = {
  1: { code: 'AS+', name: '制空确保', C: 1 },
  2: { code: 'AS',  name: '航空优势', C: 3 },
  3: { code: 'AP',  name: '航空均势', C: 5 },
  4: { code: 'AD',  name: '航空劣势', C: 7 },
  5: { code: 'AI',  name: '制空丧失', C: 10 },
};

// LoS Formula 33 equipment weights (Cl) and improvement factors (Cm)
const LOS_WEIGHT = {
  [ETYPE.DIVE_BOMBER]: { cl: 0.6, cm: 0 },
  [ETYPE.TORP_BOMBER]: { cl: 0.8, cm: 0 },
  [ETYPE.CARRIER_RECON]: { cl: 1.0, cm: 1.2 },
  [ETYPE.CARRIER_RECON_2]: { cl: 1.0, cm: 1.2 },
  [ETYPE.SEAPLANE_RECON]: { cl: 1.2, cm: 1.2 },
  // Seaplane bomber ★ LoS 1.15√★ (zh 战斗 §索敌, wikiwiki「改修工廠」; en Improvement lists 1.1 = losing value) — Wave 51
  [ETYPE.SEAPLANE_BOMBER]: { cl: 1.1, cm: 1.15 },
  [ETYPE.SMALL_RADAR]: { cl: 0.6, cm: 1.25 },
  [ETYPE.LARGE_RADAR]: { cl: 0.6, cm: 1.4 },
  [ETYPE.LARGE_RADAR_2]: { cl: 0.6, cm: 1.4 },
  // Large Flying Boat: equipment factor 0.6 (default), improvement factor 1.2√★ (en Improvement LoS column「(Large) Carrier Recons / Large Flying Boats 1.2」,
  // wikiwiki「改修工廠」「大型飛行艇」の索敵上昇量は水偵と同じ1.2√★)
  [ETYPE.FLYING_BOAT]: { cl: 0.6, cm: 1.2 },
  // Liaison aircraft (type 26): default factor 0.6, ★ LoS 1√★ (en Improvement LoS column「1 Liaison」, rotorcraft 0) — Wave 51
  [ETYPE.ASW_PATROL]: { cl: 0.6, cm: 1.0 },
};

// AAR (対空射撃回避 / anti-air resistance) [加重対空補正 AAR_ship, 艦隊防空補正 AAR_fleet] (wikiwiki「対空砲火」対空射撃回避 table,
// copied 2026-12-01; en Aerial_Combat §Anti-Air Resistance / Jet Assault for the jets; zh 航空战 §对空射击回避 identical). Used by the
// LBAS Stage 2 (lbas.js) and the fleet Stage 2 / jet assault (combat.js). Abyssal planes: Wave 62 (audit62 A2) ww「対空砲火」
// 対空射撃回避「敵艦載機にも対空射撃回避を持つ機種がある」— 1582 夜深海艦爆 / 1583 夜復讐深海艦攻「◯相当(0.6/0.7)」(*60);
// 1620 / 1621 深海戦爆複座鷹 / 改「詳細不明の回避性能」(*61) -> 0.6 / 0.7 "?" (value assumed = the other two); the only four
// known (ww, 2023/1/30). They reduce OUR Stage-2 shootdowns of those planes.
// Planes not listed: 1.0 / 1.0. Ho229 fleet value: EN "0.4?" (WW 0.4).
const AAR_PLANES = new Map([
  // carrier torpedo bombers
  [143, [0.6, 1]], [144, [0.6, 1]], [93, [0.6, 1]], [94, [0.6, 1]], [374, [0.6, 1]], [545, [0.6, 1]], [466, [0.6, 1]],
  [343, [0.6, 1]], [570, [0.6, 0.7]], [559, [0.6, 1]], [481, [0.6, 1]],
  // carrier dive bombers / fighter-bombers
  [99, [0.6, 1]], [100, [0.6, 0.7]], [319, [0.6, 1]], [320, [0.6, 1]], [557, [0.6, 1]], [558, [0.6, 0.7]], [154, [0.6, 0.7]],
  [487, [0.6, 1]], [474, [0.6, 1]], [475, [0.6, 1]], [476, [0.6, 1]],
  // jet fighter-bombers / flying-wing jet
  [199, [0.5, 0.7]], [200, [0.5, 0.5]], [561, [0.4, 0.4]],
  // seaplane bombers
  [79, [0.6, 1]], [80, [0.6, 1]], [81, [0.6, 0.7]], [237, [0.6, 0.7]], [322, [0.5, 0.7]], [490, [0.5, 0.7]], [323, [0.5, 0.5]],
  [208, [0.6, 1]],
  // ASW patrol (Hayabusa III Kai Skilled/20th)
  [491, [0.6, 1]],
  // land-based attackers
  [170, [0.6, 1]], [504, [0.6, 1]], [388, [0.6, 1]], [224, [0.6, 0.7]], [404, [0.6, 1]], [444, [0.6, 1]], [484, [0.6, 1]],
  [453, [0.6, 1]], [454, [0.6, 0.7]], [405, [0.6, 1]], [406, [0.6, 1]], [433, [0.6, 1]], [479, [0.6, 0.7]],
  // abyssal planes (Wave 62 audit62 A2, see above): 夜深海艦爆 / 夜復讐深海艦攻 (ww *60); 深海戦爆複座鷹 / 改 "?" (ww *61)
  [1582, [0.6, 0.7]], [1583, [0.6, 0.7]], [1620, [0.6, 0.7]], [1621, [0.6, 0.7]],
]);
const getPlaneAAR = (id) => AAR_PLANES.get(Number(id)) || [1, 1];

// Unconditional OASW ship master IDs (excl. unremodeled Jervis 519, Samuel B. Roberts 561, Heywood L.E. 941, Richard P. Leary 942 per wiki)
const UNCONDITIONAL_OASW_IDS = new Set([
  141,  // 五十铃改二
  478,  // 龙田改二
  394,  // Jervis改
  562,  // Johnston
  689,  // Johnston改
  596,  // Fletcher
  692,  // Fletcher改
  628,  // Fletcher改 Mod.2
  629,  // Fletcher Mk.II
  726,  // Heywood L.E.改
  737,  // Richard P. Leary改
  681,  // Samuel B. Roberts改
  920,  // Samuel B. Roberts Mk.II
  893,  // Janus改
  906,  // Javelin改 (wikiwiki「対潜先制爆雷攻撃」発動条件: 「J級改」= Jervis改/Janus改/Javelin改 は無条件)
  624,  // 夕张改二丁
  1040, // 吹雪改三護(六式)
  1062, // Visby
  1067, // Visby改
]);

// (Wave 79, geminireview2 §57: poi names put a space before 改 on foreign ships -- "Jervis 改", "Samuel B. Roberts 改")
const UNCONDITIONAL_OASW_NAME_RE = /五十[铃鈴]改二|[龙龍]田改二|Johnston|Fletcher|Samuel B\.?\s*Roberts\s*(改|Mk\.II)|Jervis\s*改|Janus\s*改|Javelin\s*改|夕[张張]改二丁|Heywood L\.?\s*E\.?\s*改|Richard P\.?\s*Leary\s*改|吹雪改三[護护]|Visby/;
// unconditional opening ASW: master id (exact) or name (ships without a master id)
const isUnconditionalOasw = (s) => !!s && (UNCONDITIONAL_OASW_IDS.has(s.masterId || 0) || UNCONDITIONAL_OASW_NAME_RE.test(s.name || ''));

module.exports = {
  CAPS,
  STYPE,
  STYPE_CODE,
  STYPE_ZH,
  ETYPE,
  PURE_DC_IDS,
  ASW_SYNERGY_DC_IDS,
  ASW_SYNERGY_DCP_IDS,
  NO_SHELL_ASW_IMPROV_DC_IDS,
  PASSIVE_SONAR_IDS,
  LATE_SUB_TORP_IDS,
  ANTI_INSTALL_DB_IDS,
  FIGHTER_BOMBER_IDS,
  FB_NO_STAR_AP_IDS,
  AIR_IMPROV_FB_IDS,
  SEC_GUN_LINEAR_03_IDS,
  SEC_GUN_LINEAR_02_IDS,
  SEC_GUN_SQRT_EXEMPT_IDS,
  NORTHERN_CAMO_ID,
  WG42_ID,
  TYPE4_ROCKET_ID,
  TYPE4_ROCKET_CONC_ID,
  MORTAR_ID,
  MORTAR_CONC_ID,
  TOKU_DAIHATSU_IDS,
  DAIHATSU_TANK_IDS,
  DAIHATSU_C1_EXTRA_IDS,
  DAIHATSU_C2_IDS,
  DAIHATSU_C3_IDS,
  DAIHATSU_D_IDS,
  DAIHATSU_11TH_REG_ID,
  DAIHATSU_M4A1_ID,
  DAIHATSU_AB_BOAT_ID,
  DAIHATSU_ARMED_ID,
  DAIHATSU_PANZER2_ID,
  DAIHATSU_TYPE1_ID,
  DAIHATSU_PANZER3_ID,
  DAIHATSU_CHIHA_ID,
  DAIHATSU_CHIHA_KAI_ID,
  DAIHATSU_PANZER3J_ID,
  DAIHATSU_R35_ID,
  KAMI_TANK_ID,
  KATSU_TANK_ID,
  KATSU_TANK_KAI_ID,
  AMP_TANK_IDS,
  AB_SYNERGY_G1_IDS,
  AB_SYNERGY_G2_IDS,
  FORMATIONS,
  VANGUARD_DEF_HIT_MULT,
  ENEMY_CF_FORMATIONS,
  CF_BATTLE,
  DEPOT_POSTCAP,
  ARMY_UNIT_PRECAP,
  ENGAGEMENTS,
  PROF_INTERNAL_MID,
  PROF_FIGHTER_BONUS,
  PROF_SPB_BONUS,
  PROF_CRIT_BONUS_OTHER,
  PROF_CRIT_BONUS_SLOT1,
  PROF_AIRSTRIKE_ACC,
  PROF_AIRSTRIKE_CRIT_RATE,
  PROF_CRIT_RANK_CONST,
  PROF_ACC_MOD,
  DAMCON_IDS,
  TORP_SQD_LOOKOUT_ID,
  GUN_D2_ID,
  GUN_D3_ID,
  TURBINE_ID,
  ENH_BOILER_ID,
  NEW_BOILER_ID,
  GUN_46CM_IDS,
  ABYSSAL_NO_OPEN_TORP_SUB_IDS,
  AIR_STATES,
  LOS_WEIGHT,
  UNCONDITIONAL_OASW_IDS,
  UNCONDITIONAL_OASW_NAME_RE,
  isUnconditionalOasw, // Wave 79
  AAR_PLANES,
  getPlaneAAR,
  ECHELON_SHELL_EVA_VS_DOUBLE_LINE,
};
