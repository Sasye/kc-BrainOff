'use strict';

// Land-Based Air Squadrons (基地航空隊 / 陆基航空队, LBAS) engine: Phase L, wave L1 (design_lbas.md §2.1-§2.9 + addendum).
//
// Everything here runs only when the caller passes a normalized `options.lbas` (prepareLbas() returns a non-null object).
// The fleet code calls it through combat.js `options.preAirHook` (wave L0c) from sortie.js; every random draw is made with
// Math.random while sortie.js has swapped in the dedicated LBAS stream (rng.createLbasRng) with withRng(), so with LBAS
// absent no draw, no state change and no result key exists (bit-identical to the pre-LBAS engine).
//
// Sources (saved under %TEMP%\kcw\lbas\wiki\, summarised in lbas_mechanics.md = "M§"):
//   WW-LB  https://wikiwiki.jp/kancolle/基地航空隊        EN-LB  https://en.kancollewiki.net/Land-Based_Air_Squadron
//   WW-AA  https://wikiwiki.jp/kancolle/対空砲火          EN-AC  https://en.kancollewiki.net/Aerial_Combat
//   EN-ACC https://en.kancollewiki.net/Accuracy,_Evasion_and_Criticals (§Land-Based Air Squadron, Divinity 2024-10)
//   EN-PROF / WW-PROF / ZH-PROF (proficiency), ZH-LB https://zh.kcwiki.cn/wiki/基地航空队, ZH-ROT (rotorcraft page)
// Decisions: %TEMP%\kcw\lbas\decisions.md D1-D20, design_lbas.md §0.1 D21-D36, design_addendum.md (A1-A8, D37).
// "?" marks values no wiki establishes; [APPROX] marks the raid model parts the design flags as approximate.

const { STYPE, AIR_STATES, PROF_INTERNAL_MID, PROF_ACC_MOD, PROF_CRIT_RANK_CONST, PROF_CRIT_BONUS_SLOT1, ENEMY_CF_FORMATIONS, CF_BATTLE, AAR_PLANES, getPlaneAAR } = require('./constants');
const C = require('./combat');
const LD = require('../data/lbasData');

const { isAlive, isSub, isAnyPlane, randInt, randFloat, applyCap, calcEvasionTerm, calcShipAA, applyDamage, pickTarget, dmgState } = C;

// ---------------------------------------------------------------------------------------------------------------------
// Constant tables (design §2.5). Keyed by master id (data/api_start2.json ids checked 2026-12-01).
// ---------------------------------------------------------------------------------------------------------------------

// LBAS damage cap = 220 (EN-LB "All pre-cap attack power is capped at LBAS Damage"; en Module:Data/Caps dmg_lbas = 220).
// Kept local so constants.js stays owned by L2 (design §2.5).
const LBAS_CAP = 220;
// Jet assault cap: airstrike cap 170 "?" (EN-DMG; never reached, max about 93; M§4.8).
const JA_CAP = 170;

// AAR (対空射撃回避) table: moved to constants.js (Wave 51, shared with the fleet Stage 2 in combat.js).
const AAR = AAR_PLANES;
const aarOf = getPlaneAAR;

// Target categories for the special-bomber tables (EN-LB "LBAS Special Bombers", EN-ACC Acc_Sp).
function targetCat(t) {
  if (t.isInstallation) return 'INST';
  return stypeCat(t);
}
// the ship-type column alone (installations included: 砲台小鬼 stype 9 / 集積地棲姫 stype 10 -> 'BB')
function stypeCat(t) {
  switch (t.stype) {
    case STYPE.DD: return 'DD';
    case STYPE.CL: case STYPE.CLT: case STYPE.CT: return 'CL';
    case STYPE.AV: return 'AV';
    case STYPE.CA: case STYPE.CAV: return 'CA';
    case STYPE.BB: case STYPE.FBB: case STYPE.BBV: case STYPE.XBB: return 'BB';
    case STYPE.CV: case STYPE.CVL: case STYPE.CVB: return 'CV';
    case STYPE.AP: case STYPE.AO: return 'AP';
    case STYPE.SS: case STYPE.SSV: return 'SUB';
    default: return 'OTHER';
  }
}
// PT Imp Pack (EN-LB Mod_boss table ids 1637-1640, 2192-2194)
const PT_IDS = new Set([1637, 1638, 1639, 1640, 2192, 2193, 2194]);

// Mod_Sp1 (pre-cap multiplier on the TP/DB stat), EN-LB Special Bombers (Divinity 2023/2024, kancolle_aki):
//   444 飛龍+イ号一型甲: CA(V)/CL/DD 1.15, (F)BB(V)/CV(B/L) 1.13; 484 飛龍(熟練)+イ号一型甲: ~1.15 / ~1.13, transport 1.0
//   (installation: SpInst1 1.1 below); 454 キ102乙改+イ号一型乙: 1.16 / 1.14; 405 Do217 E-5+Hs293初期型: DD 1.10;
//   562 Do217 E-5+TV誘導型 Hs293D: DD 1.25; 406 Do217 K-2+Fritz-X: (F)BB(V) 1.50 (D11; ZH-SP 1.35 = losing value).
const SP1 = {
  444: { CA: 1.15, CL: 1.15, DD: 1.15, BB: 1.13, CV: 1.13 },
  484: { CA: 1.15, CL: 1.15, DD: 1.15, BB: 1.13, CV: 1.13, AP: 1.0 },
  454: { CA: 1.16, CL: 1.16, DD: 1.16, BB: 1.14, CV: 1.14 },
  405: { DD: 1.10 },
  562: { DD: 1.25 },
  406: { BB: 1.50 },
};
// Mod_SpInst1: 1.1 for 484 飛龍(熟練)+イ号一型甲 vs installations (EN-LB anti-installation), 1 otherwise.
const SP_INST1 = { 484: 1.1 };
// Mod_Sp2 (flat, added to the stat): 224 爆装一式戦 隼III型改(65戦隊) vs DD (and PT) +25 (TP 0 otherwise);
// 491 一式戦 隼III型改(熟練/20戦隊) vs DD +30 with DB counted as 0 vs DD (EN-LB; ZH-ROT DB 4 = losing value, D8: master DB used).
const SP2 = { 224: { DD: 25 }, 491: { DD: 30 } };
const SP2_ZERO_STAT_VS_DD = new Set([491]);
// Mod_Sp3 (pre-cap, after the type term): 459 B-25 skip bombing: DD 1.90, CL(T)/AV 1.75, CA(V) 1.60, (F)BB(V)/CV 1.30,
// installation 0.90 (EN-LB; Divinity / yukicacoon).
const SP3 = { 459: { DD: 1.9, CL: 1.75, AV: 1.75, CA: 1.6, BB: 1.3, CV: 1.3, INST: 0.9 } };
// Hayabusa bombers: the ★ term applies only vs DD and installations (EN-LB "It is only against DD and Installations for the
// Hayabusa bombers").
const HAYABUSA_STAR_DD_ONLY = new Set([224, 489, 491]);
// Acc_Sp (EN-ACC LBAS, Divinity 2024-10). "?" in en kept as the stated value; '?'-only cells = 0. PT Imp uses the ship type
// for every plane except the B-25 (0). WW/ZH per-plane accuracy table (キ102乙 DD +7, 野中隊 DD +5, B-25 +21 ...) = losing
// model (D13).
const ACC_SP = {
  453: { DD: -7 },                                                      // "-7?"
  454: { DD: -17, CL: 7, AV: 7, CA: 5, BB: 5, CV: 5 },                  // CA / BB / CV "+5?"
  444: { DD: -7, CL: 7, AV: 7, CA: 0, BB: 7, CV: 7 },
  484: { DD: -5, CL: 5, AV: 5, CA: 5, BB: 5, CV: 5 },
  459: { DD: 13, CL: 17, AV: 17, CA: 22, BB: 30, CV: 30, INST: -11, PT: 0 }, // installation "-11?"
};
// Wave 62 (audit62 A8): planes whose Acc_Sp vs an installation is looked up in the installation's ship-type column
const ACC_SP_STYPE_FOR_INST = new Set([453, 454, 444, 484]);
// Mod_BossAcc (EN-ACC LBAS): 戦艦棲姫 1557 / 戦艦夏姫 1696-1698 / 空母棲姫 1586 1.1; 砲台小鬼 1665-1667 "1.05~1.08";
// トーチカ小鬼 "1.04~1.08"; 対空小鬼 "1.12~1.25"; PT Imp 0.95 (B-25 0.85). Ranges -> midpoint "?".
function bossAccMod(target, planeId) {
  const id = target.masterId;
  if (id === 1557 || id === 1586 || (id >= 1696 && id <= 1698)) return 1.1;
  if (id >= 1665 && id <= 1667) return 1.065;            // "?" midpoint of 1.05~1.08
  if (id === 2178 || id === 2179 || id === 2196 || id === 2197) return 1.06; // "?" midpoint of 1.04~1.08
  if (id === 2180 || id === 2181) return 1.185;          // "?" midpoint of 1.12~1.25
  if (PT_IDS.has(id)) return planeId === 459 ? 0.85 : 0.95;
  return 1.0;
}
// Mod_boss [low, high, P(low)] (EN-LB, Divinity 2024-11; D10 = EN random two-value model; WW 3.2-3.4 / 1.65-1.85 = losing):
//   PT Imp 0.4 / 0.7 at 60/40; 戦艦棲姫 1557 1.7 / 3.0 at 65/35; 戦艦夏姫 1696-1698 1.5 / 1.8 rate "?" -> 50/50;
//   空母棲姫 1586 1.7 / 3.0 rate "?" -> 50/50 (D36); 空母棲姫 B 2105-2108 1.0; 空母夏鬼 1751 "1.3? / 1.7?" 50/50.
function bossModSpec(target) {
  const id = target.masterId;
  if (PT_IDS.has(id)) return [0.4, 0.7, 0.6];
  if (id === 1557) return [1.7, 3.0, 0.65];
  if (id >= 1696 && id <= 1698) return [1.5, 1.8, 0.5];
  if (id === 1586) return [1.7, 3.0, 0.5];
  if (id === 1751) return [1.3, 1.7, 0.5];
  return null; // 2105-2108 = 1.0, 欧州棲姫 "?" -> 1.0
}
// Mod_Inst [low, high, P(low)] (EN-LB / EN-INST "Airstrike and Land-Base Bonus", Divinity 2024-11; D12 EN random model.
// Losing values (WW/ZH fixed split): 砲台小鬼 ×1.6/×1.55, 離島棲姫 ×1.18/×1.7, 集積地棲姫 +100 (WW) / +200 (ZH) and ×2.1).
//   砲台小鬼 1665-1667 1.6 / 2.5; トーチカ小鬼 2178/2179/2196/2197 1.5 / 2.2; 対空小鬼 2180/2181 1.3 / 1.6 ("?" rate);
//   トーチカ要塞棲姫 2188-2191 1.4 / 1.8 ("?" rate); 集積地棲姫 old 1653-1658 and new (installType 'depot') 1.7 / 3.5;
//   港湾夏姫 1699-1704, 2023-2028, 2243-2245 1.2 / 1.5 ("?" rate); 離島棲姫 1671-1672 "1.5?" / 2.0 ("?" rate).
function instModSpec(target) {
  const id = target.masterId;
  if (id >= 1665 && id <= 1667) return [1.6, 2.5, 0.5];
  if (id === 2178 || id === 2179 || id === 2196 || id === 2197) return [1.5, 2.2, 0.5];
  if (id === 2180 || id === 2181) return [1.3, 1.6, 0.5];
  if (id >= 2188 && id <= 2191) return [1.4, 1.8, 0.5];
  if ((id >= 1699 && id <= 1704) || (id >= 2023 && id <= 2028) || (id >= 2243 && id <= 2245)) return [1.2, 1.5, 0.5];
  if (id === 1671 || id === 1672) return [1.5, 2.0, 0.5];
  // old depots 1653-1658: 1.7 / 3.5 (EN table); "new" depots (id > 1658, installType 'depot'): the EN LBAS cells are blank —
  // the old-depot values are assumed "?" (review P3-5).
  if ((id >= 1653 && id <= 1658) || target.installType === 'depot') return [1.7, 3.5, 0.5];
  return null;
}
const drawTwo = (spec) => (spec ? (Math.random() < spec[2] ? spec[0] : spec[1]) : 1.0);

// Land recon multipliers (highest in the base; they do not stack), M§4.1 / M§4.5 / M§5.2:
//   FP: 311 二式陸偵 1.15, 312 二式陸偵(熟練) 1.18, 480 Mosquito PR 1.18 (WW rule by LoS: 9 -> 1.18, 8 -> 1.15);
//   attack: 1.125 / 1.15 / 1.125 (D9 WW 1.125; EN 1.12 = rounding, losing); defense: 1.18 / 1.24 / 1.24 (D15; WW 1.23 losing).
const lbrFpOf = (p) => (p.type2 === 49 ? ((p.los || 0) >= 9 ? 1.18 : 1.15) : 1);
const lbrAtkOf = (p) => (p.type2 === 49 ? (Number(p.id) === 312 ? 1.15 : 1.125) : 1);
const lbrDefOf = (p) => (p.type2 === 49 ? ((p.los || 0) >= 9 ? 1.24 : 1.18) : 1);

// Jet steel per plane per wave (M§1.4, EN-AC / EN-JET): 橘花改 200 2.6, 噴式景雲改 199 2.8, Ho229 561 3.3, 震電改三(試製 噴式震電)
// 548 2.2 (in tenths for exact integer ceil; Wave 62 audit62 A5: 548 is in api_start2 — the old note "not in the current
// api_start2" was wrong; en Aerial_Combat Jets Steel Cost「Shinden Kai 3 (Prototype Jet Shinden): 2.2」). Charged per executed wave
// per jet slot that flies (n > 0 at wave start) as ceil(18 × k): EN-AC / EN-JET "because LBAS squadrons are refilled between waves,
// jets will always cost the full 18 planes per wave" (explicit wiki text, review P3-3; losing value: the addendum's
// ceil(n_at_wave_start × k)). The jet assault itself is not charged separately "?".
const JET_STEEL_X10 = { 200: 26, 199: 28, 561: 33, 548: 22 };
const JET_STEEL_PLANES = 18;

// Stage-1 shootdown resistance K1 / K2 (EN-AC "air-state shootdown resistance"): rotorcraft / liaison (types 25 / 26 except
// the ASW Hayabusa 20th) 0.85/0.95 (AI), 0.5/0.5 (AD), 0.20/0.35 (AP), AS / AS+ "<0.20/<0.35" -> 0.20/0.35 "?".
const ROTOR_K = { 5: [0.85, 0.95], 4: [0.5, 0.5], 3: [0.2, 0.35], 2: [0.2, 0.35], 1: [0.2, 0.35] };
const isRotorPlane = (p) => (p.type2 === 25 || p.type2 === 26) && !LD.HAYABUSA_20TH_IDS.has(Number(p.id));

// Contact (M§4.1 + D26): trigger planes = carrier recon 9/94, seaplane recon 10, flying boat 41, land recon 49 (D5, ZH-AIR;
// EN-AC list without land recon = losing); torpedo bombers 8 can be selected but add nothing to the trigger sum.
// Land attackers (47) are not candidates (D26).
const CONTACT_TRIGGER_TYPES = new Set([9, 94, 10, 41, 49]);

// Enemy combined fleet (wave L2 tables in constants.js): ENEMY_CF_FORMATIONS[11..14] carries fleetAA (M§4.4: 第一警戒 1.1,
// 第三警戒 1.5, others 1.0) and flagProtect (0.60 "?", D35); CF_BATTLE.aaModCF = Stage-2 Mod_CF by the defender's fleet
// (main 0.8 / escort 0.48). Same id mapping as combat.js resolveEnemyCFFormation (single ids 1 -> 14, 2 -> 12, 3 -> 13,
// 5 -> 11, else 13) for the A5 unsupported-node path where sortie.js runs the hook itself.
function cfFormationOf(id) {
  const n = Number(id);
  if (ENEMY_CF_FORMATIONS[n]) return ENEMY_CF_FORMATIONS[n];
  return ENEMY_CF_FORMATIONS[{ 1: 14, 2: 12, 3: 13, 5: 11 }[n] || 13];
}

// ---------------------------------------------------------------------------------------------------------------------
// Errors / small helpers
// ---------------------------------------------------------------------------------------------------------------------
function lbasError(msg) {
  const err = new Error(msg);
  err.statusCode = 400;
  err.code = 'INVALID_LBAS';
  return err;
}
const sqName = (i) => `第${i + 1}航空队`;

// Air state from fighter powers (same thresholds as combat.js runAerialCombat; EN-AC): EFP = 0 -> AS+.
function calcAirState(fp, efp) {
  if (efp === 0) return 1;
  if (fp >= 3 * efp) return 1;
  if (fp * 2 >= 3 * efp) return 2;
  if (fp * 3 > 2 * efp) return 3;
  if (fp * 3 > efp) return 4;
  return 5;
}

// Enemy fighter power vs LBAS (M§4.1, WW-LB / ZH-LB): Σ floor(AA·√n) over every plane slot (recon seaplanes included) of the
// living ships of both fleets; abyssals have no proficiency; current counts (earlier LBAS waves / jet assault included).
function enemyFleetFP(ships) {
  let s = 0;
  for (const sh of ships) {
    if (!isAlive(sh)) continue;
    for (let i = 0; i < sh.equips.length; i++) {
      const e = sh.equips[i];
      const n = sh.planes[i] || 0;
      if (n > 0 && isAnyPlane(e)) s += Math.floor((e.aa || 0) * Math.sqrt(n));
    }
  }
  return s;
}

// Sortie fighter power of a base (M§4.1): floor(Σ slotFP × Mod_LBR_FP), slotFP from lbasData.lbasSortieSlotFP (WW floor per slot).
function lbasSortieFP(planes, counts) {
  let sum = 0;
  let lbr = 1;
  for (let i = 0; i < planes.length; i++) {
    const p = planes[i];
    const n = counts ? counts[i] : (p ? p.count : 0);
    if (!p || !(n > 0)) continue;
    sum += LD.lbasSortieSlotFP(p, n);
    lbr = Math.max(lbr, lbrFpOf(p));
  }
  return Math.floor(sum * lbr);
}
// Defense fighter power of one base (M§5.2): floor(Σ slotDFP × Mod_recon_def), recon multipliers by the best recon of the base:
//   LoS >= 9: seaplane recon / LFB 1.16, carrier recon 1.30, land recon 1.24 (D15); LoS 8: 1.13 / (1.20) / 1.18;
//   LoS <= 7: 1.10 / 1.20 / (1.18). Mod_HighAlt = 1 (no heavy raid on normal maps).
function reconDefMod(p) {
  const los = p.los || 0;
  if (p.type2 === 49) return lbrDefOf(p);
  if (p.type2 === 9 || p.type2 === 94) return los >= 9 ? 1.3 : 1.2;
  if (p.type2 === 10 || p.type2 === 41) return los >= 9 ? 1.16 : (los === 8 ? 1.13 : 1.1);
  return 1;
}
function lbasDefenseFP(planes, counts) {
  let sum = 0;
  let mod = 1;
  for (let i = 0; i < planes.length; i++) {
    const p = planes[i];
    const n = counts ? counts[i] : (p ? p.count : 0);
    if (!p || !(n > 0)) continue;
    sum += LD.lbasDefenseSlotFP(p, n);
    mod = Math.max(mod, reconDefMod(p));
  }
  return Math.floor(sum * mod);
}

// Proficiency per LBAS slot (M§6, D31 exp = PROF_INTERNAL_MID[alv]); every slot counts as a first slot (EN-LB note "the 1.2x
// critical proficiency bonus applies to each slot independently"):
//   acc  = floor(sqrt(0.1·exp)) + PROF_ACC_MOD[rank] (ZH-HIT / ZH-PROF; EN-PROF "maybe LBAS") -> +12 at max;
//   crit = floor(0.8 · PROF_CRIT_RANK_CONST[rank]) (EN-PROF / ZH-PROF, Divinity 2022);
//   dmg  = 1 + PROF_CRIT_BONUS_SLOT1[rank], but rank 0 -> 1.00: the 0.02 at rank 0 is a fleet-table quirk (midpoint exp 4.5,
//          sortie code) — the wikis give 1 + floor(sqrt(exp) + C)/100 with exp 0 -> 1.00 for an unranked LBAS plane (addendum P3).
//   Rotorcraft / liaison other than the Hayabusa 20th: no proficiency crit rate / damage bonus (ZH-ROT); accuracy 0 too "?".
//   Hayabusa 20th crit damage "about 1.16 max (exp × 0.85?)" (M§6) is not modelled "?" (table value used).
function slotProf(p) {
  const alv = Math.max(0, Math.min(7, Number(p.alv) || 0));
  if (isRotorPlane(p) || alv === 0) return { acc: 0, crit: 0, critDmg: 1.0 };
  const exp = PROF_INTERNAL_MID[alv];
  return {
    acc: Math.floor(Math.sqrt(0.1 * exp)) + PROF_ACC_MOD[alv],
    crit: Math.floor(0.8 * PROF_CRIT_RANK_CONST[alv]),
    critDmg: 1 + PROF_CRIT_BONUS_SLOT1[alv],
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Attack power (pure; M§4.5, M§4.6, M§4.8)
// ---------------------------------------------------------------------------------------------------------------------
// Anti-ship / anti-installation stat S and ★ term per plane type.
//   S (anti-ship): TP for 陸攻 47 / 大型陸上機 53 / 艦攻 8; DB for 艦爆 7 / 水爆 11 / jets / ASW Hayabusa (EN-LB, WW-LB).
//   S' (installation): DB for 47 / 53 / 7 / 11 / jets / Hayabusa; TB floor(TP/2) (D6, EN-INST; EN-LB "TP, unclear" = losing).
//   ★: 0.7·√★ for 47 / 53 (WW-LB, EN-IMP); 0.2·★ for 艦攻 / 艦爆 / 水爆; Hayabusa bombers only vs DD / installations; else 0.
function starTerm(p, cat) {
  const lv = Math.max(0, Number(p.lv) || 0);
  if (!lv) return 0;
  if (HAYABUSA_STAR_DD_ONLY.has(Number(p.id)) && cat !== 'DD' && cat !== 'INST') return 0;
  if (p.type2 === 47 || p.type2 === 53 || HAYABUSA_STAR_DD_ONLY.has(Number(p.id))) return 0.7 * Math.sqrt(lv);
  if (p.type2 === 7 || p.type2 === 8 || p.type2 === 11) return 0.2 * lv;
  return 0;
}
// Mod_type (M§4.5): 0.8 陸攻 47; 1.0 carrier planes, rotorcraft / liaison and 大型陸上機 53 (D1: WW/ZH 1.0 with count factor
// 1.0, yukicacoon 2020 measurement; EN 0.8 with sqrt(1.8n) = losing, 深山 71 vs 73); jets 0.7071 with no flat term (D20, WW/ZH;
// EN 0.7 + 0.5 = losing, same to ±1).
const modTypeOf = (p) => (p.type2 === 47 ? 0.8 : (p.type2 === 57 || p.type2 === 58 ? Math.SQRT1_2 : 1.0));
// Plane-count factor sqrt(cnt · n): 1.8 for every type except 大型陸上機 1.0 (D1).
const cntFactorOf = (p) => (p.type2 === 53 ? 1.0 : 1.8);
// Mod_LBB (post-cap): 1.8 for 陸攻 47 (incl. 65th Hayabusa, 東海, B-25, missile planes); 1.0 for 53, jets (Ho229 "bug" per EN)
// and every carrier plane (EN-LB).
const lbbOf = (p) => (p.type2 === 47 ? 1.8 : 1.0);

// Anti-ship power (EN-LB formula; D7 floor order = EN: post-cap product is NOT floored before the crit, the crit result is):
//   pre  = floor([Mod_type·((Sp1·S + ★ + Sp2)·√(cnt·n) + 25)]·Sp3·Mod_LBR)
//   post = floor(cap220(pre))·Contact·LBB·CF(1.1)·Mod_boss;  crit -> floor(post·1.5·profCritDmg)
// (WW layout crit-inside-floor = losing, ±1 HP.) Returns { pre, capped, post, power } (power = value passed to applyDamage).
function antiShipPower(p, n, cat, o = {}) {
  const id = Number(p.id);
  const sp1 = (SP1[id] && SP1[id][cat]) || 1;
  const sp2 = (SP2[id] && SP2[id][cat]) || 0;
  const sp3 = (SP3[id] && SP3[id][cat]) || 1;
  let S = (p.type2 === 47 || p.type2 === 53 || p.type2 === 8) ? (p.torp || 0) : (p.bomb || 0);
  if (cat === 'DD' && SP2_ZERO_STAT_VS_DD.has(id)) S = 0;
  const pre = Math.floor(modTypeOf(p) * ((sp1 * S + starTerm(p, cat) + sp2) * Math.sqrt(cntFactorOf(p) * n) + 25) * sp3 * (o.lbr || 1));
  const capped = applyCap(pre, LBAS_CAP);
  const post = Math.floor(capped) * (o.contact || 1) * lbbOf(p) * (o.cf ? 1.1 : 1) * (o.bossMod || 1);
  const power = o.crit ? Math.floor(post * 1.5 * (o.critDmg || 1)) : post;
  return { pre, capped, post, power };
}
// Installation power (EN-LB anti-installation): pre = floor([Mod_type·((SpInst1·S' + ★)·√(cnt·n) + 25)]·Sp3·Mod_LBR);
// post = floor(capped)·Contact·LBB·CF·Mod_Inst; crit as anti-ship.
function installationPower(p, n, o = {}) {
  const id = Number(p.id);
  const spi = SP_INST1[id] || 1;
  const sp3 = (SP3[id] && SP3[id].INST) || 1;
  const S = p.type2 === 8 ? Math.floor((p.torp || 0) / 2) : (p.bomb || 0);
  const pre = Math.floor(modTypeOf(p) * ((spi * S + starTerm(p, 'INST')) * Math.sqrt(cntFactorOf(p) * n) + 25) * sp3 * (o.lbr || 1));
  const capped = applyCap(pre, LBAS_CAP);
  const post = Math.floor(capped) * (o.contact || 1) * lbbOf(p) * (o.cf ? 1.1 : 1) * (o.instMod || 1);
  const power = o.crit ? Math.floor(post * 1.5 * (o.critDmg || 1)) : post;
  return { pre, capped, post, power };
}
// ASW power (EN-LB ASW, WW-LB 対潜攻撃; D21 ★ term 0.66·√★ "?" (WW 検証中; EN "★")):
//   pre = floor(((ASW + 0.66√★)·√(1.8n) + 25)·Mod_ASW·Mod_LBR); post = floor(capped·crit·prof)·Contact·LBB.
//   Mod_ASW ~ U(0.7, 1.0) for base ASW >= 10, U(0.35, 0.8) for 7-9 (drawn by the caller). Cap 220 (ASW cap 170 "?", unreachable).
function aswPower(p, n, o = {}) {
  const lv = Math.max(0, Number(p.lv) || 0);
  const pre = Math.floor((((p.asw || 0) + 0.66 * Math.sqrt(lv)) * Math.sqrt(1.8 * n) + 25) * (o.modAsw != null ? o.modAsw : 1) * (o.lbr || 1));
  const capped = applyCap(pre, LBAS_CAP);
  const base = Math.floor(capped * (o.crit ? 1.5 * (o.critDmg || 1) : 1));
  const power = base * (o.contact || 1) * lbbOf(p);
  return { pre, capped, post: power, power };
}
const modAswRange = (p) => ((p.asw || 0) >= 10 ? [0.7, 1.0] : [0.35, 0.8]);
// Jet assault power (WW-LB / ZH-LB / EN-LB "Jet Assault uses the airstrike formula even on land base"):
//   floor(floor(DB·√n + 25) × (crit ? 1.5 : 1)); no 1.8 count factor, type 1.0, no LBB / contact / LBR / event bonus.
function jetAssaultPower(p, n, crit = false) {
  const base = Math.floor(applyCap((p.bomb || 0) * Math.sqrt(n) + 25, JA_CAP));
  return crit ? Math.floor(base * 1.5) : base;
}

// ---------------------------------------------------------------------------------------------------------------------
// Option normalization + preparation (design §2.1)
// ---------------------------------------------------------------------------------------------------------------------
const RAID_MODES = ['auto', 'on', 'off'];
const COND_POLICIES = ['fresh', 'asIs'];
const COUNT_POLICIES = ['full', 'asIs'];

// Plain-JSON plane -> full plane object (master stats always re-read from api_start2: authoritative, worker safe).
function normalizePlane(raw, where) {
  if (raw == null || raw === false) return null;
  if (typeof raw !== 'object') throw lbasError(`${where}: 机体格式无效 (需要 { id, lv, alv, count, max } 或 null)`);
  const id = Number(raw.id != null ? raw.id : raw.masterId);
  const m = LD.getLbasMaster(id);
  if (!m) throw lbasError(`${where}: 未知机体 id ${JSON.stringify(raw.id != null ? raw.id : raw.masterId)}`);
  if (!m.deployable) throw lbasError(`${where}: ${m.name} 不能配置到基地航空队（无战斗行动半径）`);
  const p = LD.makeLbasPlane({ id, name: raw.name || m.name, lv: raw.lv, alv: raw.alv }, {
    count: raw.count, max: raw.max, cond: raw.cond, state: raw.state, uid: raw.uid, virtual: raw.virtual,
  });
  if (!(p.max >= 1 && p.max <= m.slotSize)) throw lbasError(`${where}: ${m.name} 搭载上限 ${p.max} 无效（该机种每中队最多 ${m.slotSize} 架）`);
  if (!(p.count >= 0 && p.count <= p.max)) throw lbasError(`${where}: ${m.name} 机数 ${p.count} 超出 0..${p.max}`);
  if (!(p.lv >= 0 && p.lv <= 10)) throw lbasError(`${where}: ${m.name} 改修 ★${p.lv} 无效`);
  return p;
}
function normalizeBase(b, idx, kind) {
  const where = kind === 'squadron' ? sqName(idx) : `${kind === 'defense' ? '防空' : '其他'}基地 ${idx + 1}`;
  if (!b || typeof b !== 'object') throw lbasError(`${where}: 格式无效`);
  const rawPlanes = Array.isArray(b.planes) ? b.planes : null;
  if (!rawPlanes) throw lbasError(`${where}: 缺少 planes 数组`);
  if (rawPlanes.length > 4) throw lbasError(`${where}: 每个航空队最多 4 个中队（收到 ${rawPlanes.length}）`);
  const planes = [0, 1, 2, 3].map((i) => normalizePlane(rawPlanes[i], `${where} 第${i + 1}中队`));
  return { key: b.key != null ? String(b.key) : null, name: b.name ? String(b.name) : null, action: b.action != null ? Number(b.action) : null, planes, targets: b.targets };
}

// Normalized options or null (= LBAS off). Shape errors throw 400; map-dependent checks are in prepareLbas.
function normalizeLbasOptions(lbasOpt) {
  if (lbasOpt == null || lbasOpt === false) return null;
  if (typeof lbasOpt !== 'object' || Array.isArray(lbasOpt)) throw lbasError('lbas 参数必须是对象 { squadrons, defense?, otherBases?, raid?, condPolicy?, countPolicy? }');
  const raid = lbasOpt.raid == null || lbasOpt.raid === '' ? 'auto' : lbasOpt.raid;
  if (!RAID_MODES.includes(raid)) throw lbasError(`lbas.raid 无效: ${JSON.stringify(raid)}（可选 auto / on / off）`);
  const condPolicy = lbasOpt.condPolicy == null ? 'fresh' : lbasOpt.condPolicy;
  if (!COND_POLICIES.includes(condPolicy)) throw lbasError(`lbas.condPolicy 无效: ${JSON.stringify(condPolicy)}（可选 fresh / asIs）`);
  const countPolicy = lbasOpt.countPolicy == null ? 'full' : lbasOpt.countPolicy;
  if (!COUNT_POLICIES.includes(countPolicy)) throw lbasError(`lbas.countPolicy 无效: ${JSON.stringify(countPolicy)}（可选 full / asIs）`);
  for (const k of ['squadrons', 'defense', 'otherBases']) {
    if (lbasOpt[k] != null && !Array.isArray(lbasOpt[k])) throw lbasError(`lbas.${k} 必须是数组`);
  }
  const squadrons = (lbasOpt.squadrons || []).map((b, i) => normalizeBase(b, i, 'squadron'));
  const defense = (lbasOpt.defense || []).map((b, i) => normalizeBase(b, i, 'defense'));
  const otherBases = (lbasOpt.otherBases || []).map((b, i) => normalizeBase(b, i, 'other'));
  if (!squadrons.length && !defense.length) return null;
  return { squadrons, defense, otherBases, raid, condPolicy, countPolicy };
}

const isBattleNodeType = (t) => t === 'battle' || t === 'boss' || t === 'air_raid' || t === 'aerial_battle' || t === 'night_start';
function startCountsOf(planes, countPolicy) {
  return planes.map((p) => {
    if (!p || Number(p.state) === LD.SLOT_STATE.RELOCATING) return 0;
    return countPolicy === 'full' ? p.max : p.count;
  });
}
const planeLabel = (p, n) => (p ? `${p.name}${p.lv ? ` ★${p.lv}` : ''}${p.alv ? ` 熟练${p.alv}` : ''} ${n}` : '空');

// Raid occurrence probability for a gauge phase (D23 "?"): mapDef.lbas.raid.phases[phase]; 'all' = mean over the phases.
// Wave 33d: with gaugeLeft (kills left) in the 'pre' phase, raid.byGaugeLeft[gaugeLeft] replaces phases.pre when present (6-5: no
// raid before the 2nd kill); 'on' then forces a raid only on levels whose probability is > 0.
function raidProbability(spec, phase, mode, gaugeLeft = null) {
  const ph = spec.phases || {};
  let p;
  if (phase === 'all') {
    const v = ['pre', 'final', 'post'].map((k) => Number(ph[k]) || 0);
    p = mode === 'on' ? (v.some((x) => x > 0) ? 1 : 0) : (v[0] + v[1] + v[2]) / 3;
  } else {
    const bg = phase === 'pre' && gaugeLeft != null && spec.byGaugeLeft ? spec.byGaugeLeft[gaugeLeft] : undefined;
    const v = bg != null ? (Number(bg) || 0) : (Number(ph[phase]) || 0);
    p = mode === 'on' ? (v > 0 ? 1 : 0) : v;
  }
  return Math.max(0, Math.min(1, p));
}

// prepareLbas(mapDef, lbasOpt, { gaugePhase, gaugeLeft? }) -> prepared object | null (no squadron and no defense base -> null = LBAS
// off). gaugeLeft (Wave 33d, kills left; validated by the caller, sortie.resolveGaugeLeft) only feeds the raid probability.
function prepareLbas(mapDef, lbasOpt, ctx = {}) {
  const norm = normalizeLbasOptions(lbasOpt);
  if (!norm) return null;
  const spec = mapDef && mapDef.lbas;
  if (!spec) throw lbasError(`该海域不能使用基地航空队（${mapDef && mapDef.id}）`);
  const gaugePhase = ctx.gaugePhase || 'pre';
  const gaugeLeft = ctx.gaugeLeft != null ? ctx.gaugeLeft : null;
  const warnings = [];
  const maxSq = spec.sortieSquadrons != null ? Number(spec.sortieSquadrons) : 1;
  if (norm.squadrons.length > maxSq) throw lbasError(`${mapDef.id} 最多出击 ${maxSq} 个基地航空队（收到 ${norm.squadrons.length}）`);
  const area = spec.area != null ? Number(spec.area) : null;
  const checkKey = (b, where) => {
    if (b.key == null || area == null) return;
    const a = Number(String(b.key).split('-')[0]);
    if (a !== area) throw lbasError(`${where} 属于 ${a} 区基地，${mapDef.id} 只能使用 ${area} 区的基地航空队`);
  };
  const fresh = norm.condPolicy === 'fresh';
  const finishPlanes = (planes, where) => planes.map((p, i) => {
    if (!p) return null;
    if (Number(p.state) === LD.SLOT_STATE.RELOCATING) warnings.push(`${where} 第${i + 1}中队 ${p.name} 配置转换中，不参与出击（按空中队计算）`);
    if (p.virtual) warnings.push(`${where} 第${i + 1}中队 ${p.name} 为虚拟机体（港区中不存在）`);
    const cond = fresh ? 1 : (Number(p.cond) || 1);
    if (!fresh && cond === 3) warnings.push(`${where} 第${i + 1}中队 ${p.name} 红脸疲劳，命中 ×0.8（D3）`);
    return { ...p, cond };
  });
  const distOf = (node) => (spec.distances && spec.distances[node] != null ? Number(spec.distances[node]) : null);
  const squadrons = norm.squadrons.map((b, si) => {
    const where = sqName(si);
    checkKey(b, where);
    const planes = finishPlanes(b.planes, where);
    const startCounts = startCountsOf(planes, norm.countPolicy);
    if (!startCounts.some((n) => n > 0)) throw lbasError(`${where} 没有可出击的机体`);
    const radius = LD.calcLbasRadius(planes, startCounts);
    let tg = b.targets;
    if (typeof tg === 'string') tg = [tg];
    if (!Array.isArray(tg) || tg.length < 1 || tg.length > 2) throw lbasError(`${where}: targets 需要 1 或 2 个节点（1 个 = 集中）`);
    tg = tg.map(String);
    if (tg.length === 1) tg = [tg[0], tg[0]];
    const ids = new Set(planes.filter((p, i) => p && startCounts[i] > 0).map((p) => Number(p.id)));
    for (const node of tg) {
      const nd = mapDef.nodes && mapDef.nodes[node];
      if (!nd) throw lbasError(`${where}: 未知目标节点 ${node}`);
      let need = distOf(node);
      if (need == null) throw lbasError(`${where}: ${mapDef.id} 节点 ${node} 没有基地航空队距离数据`);
      for (const ov of (spec.distanceOverrides || [])) {
        if (ov && ov.node === node && Array.isArray(ov.ifAnyPlaneIds) && ov.ifAnyPlaneIds.some((x) => ids.has(Number(x)))) need = Math.min(need, Number(ov.radius));
      }
      if (radius.radius < need) throw lbasError(`${where} 半径 ${radius.radius} < ${node} 所需 ${need}`);
      if (!isBattleNodeType(nd.type)) warnings.push(`${where} 目标 ${node} 不是战斗点，该波次浪费`);
      else if (nd.type === 'night_start') warnings.push(`${where} 目标 ${node} 为夜战点，基地航空队不攻击（该波次浪费）`);
    }
    return {
      idx: si, key: b.key, name: b.name || sqName(si), planes, startCounts, radius,
      fpSortie: lbasSortieFP(planes, startCounts), targets: tg, focus: tg[0] === tg[1],
      deployBauxite: planes.reduce((a, p) => a + (p ? LD.deployBauxiteOf(p) : 0), 0),
    };
  });
  const schedule = {};
  squadrons.forEach((sq, si) => sq.targets.forEach((node, w) => { (schedule[node] || (schedule[node] = [])).push({ sq: si, wave: w }); }));
  const defense = norm.defense.map((b, i) => {
    checkKey(b, `防空基地 ${i + 1}`);
    const planes = finishPlanes(b.planes, `防空基地 ${i + 1}`);
    const startCounts = startCountsOf(planes, norm.countPolicy);
    return { key: b.key, name: b.name || `防空基地 ${i + 1}`, planes, startCounts, dfp: lbasDefenseFP(planes, startCounts), action: 2 };
  });
  const otherBases = norm.otherBases.map((b, i) => {
    checkKey(b, `其他基地 ${i + 1}`);
    const planes = finishPlanes(b.planes, `其他基地 ${i + 1}`);
    return { key: b.key, name: b.name || `其他基地 ${i + 1}`, planes, startCounts: startCountsOf(planes, norm.countPolicy), action: b.action != null ? b.action : 0 };
  });
  let raidSpec = null;
  if (spec.raid && norm.raid !== 'off') {
    const p = raidProbability(spec.raid, gaugePhase, norm.raid, gaugeLeft);
    const comps = (spec.raid.comps || []).filter((c) => c && Array.isArray(c.ships) && c.ships.length
      && (gaugePhase === 'all' || !Array.isArray(c.phases) || !c.phases.length || c.phases.includes(gaugePhase)));
    // routeFactors (L3, e.g. 6-5 lower route x0.5 "?"): ignored under raid 'on' (= forced raid in the allowed phases)
    const routeFactors = norm.raid !== 'on' && Array.isArray(spec.raid.routeFactors) && spec.raid.routeFactors.length ? spec.raid.routeFactors : null;
    if (p > 0 && comps.length) raidSpec = { p, comps, trigger: spec.raid.trigger || 'bossMove', phase: gaugePhase, routeFactors };
    else if (p > 0) warnings.push(`${mapDef.id} 基地空袭在 ${gaugePhase} 阶段没有可用的敌编成，空袭未模拟`);
  } else if (!spec.raid && norm.raid === 'on') {
    warnings.push(`${mapDef.id} 没有基地空袭，lbas.raid=on 被忽略`);
  }
  if (!squadrons.length && defense.length && !raidSpec) warnings.push('只配置了防空基地但本次出击不会发生基地空袭');
  return {
    mapId: mapDef.id, area, squadrons, schedule, defense, otherBases, raidSpec, raidMode: norm.raid,
    condPolicy: norm.condPolicy, countPolicy: norm.countPolicy, gaugePhase, ...(gaugeLeft != null ? { gaugeLeft } : {}), warnings,
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Per-sortie state
// ---------------------------------------------------------------------------------------------------------------------
function createSortieState(prep, rng = null, raidRng = null) {
  const st = {
    rng, raidRng,
    counts: prep.squadrons.map((s) => s.startCounts.slice()),
    preWave1: prep.squadrons.map(() => null),
    done: prep.squadrons.map(() => [false, false]),
    wiped: prep.squadrons.map((s) => s.planes.map(() => false)),
    defCounts: prep.defense.map((b) => b.startCounts.slice()),
    otherCounts: prep.otherBases.map((b) => b.startCounts.slice()),
    waves: prep.squadrons.map((s) => [0, 1].map((w) => ({ node: s.targets[w], executed: false, reason: 'notReached' }))),
    nodes: {},
    ja: {},
    raid: null,
    steel: 0,
  };
  // Sortie cost (M§1.4, D4; EN-LB / WW-LB / ZH-LB 出撃コスト) at sortie start from the current counts, charged even if the
  // fleet never reaches a target; empty / relocating slots cost nothing.
  let fuel = 0;
  let ammo = 0;
  prep.squadrons.forEach((s, si) => s.planes.forEach((p, i) => {
    if (!p) return;
    const c = LD.lbasSortieCostOfSlot(p.type2, st.counts[si][i]);
    fuel += c.fuel;
    ammo += c.ammo;
  }));
  st.sortieFuel = fuel;
  st.sortieAmmo = ammo;
  return st;
}

function hasPendingWaves(state, prep, node) {
  const sch = prep.schedule[node];
  return !!(sch && sch.some((w) => !state.done[w.sq][w.wave]));
}

// Night-start / non-battle target reached: the waves are spent without an attack (M§3.2; design §2.4 "wasted").
function markWasted(state, prep, node) {
  for (const w of (prep.schedule[node] || [])) {
    if (state.done[w.sq][w.wave]) continue;
    state.done[w.sq][w.wave] = true;
    state.waves[w.sq][w.wave].reason = 'wasted';
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Per-node procedure (design §2.4)
// ---------------------------------------------------------------------------------------------------------------------
// Stage-1 own losses (M§4.1, EN-AC / WW-AIR): floor(n·(K1·U(0, C/3) + K2·C/4)/10); jets as combat.js (×0.6 on the bracket);
// rotorcraft K1/K2 (ROTOR_K "?" for AS / AS+). Exposed for the bounds test.
// Wave 62 (audit62 A5): the ×0.6 jet resistance is the Jet Keiun / Kikka column of the en K1/K2 table = the jet fighter-bombers
// (type 57) only, as the fleet Stage 1 (combat.js runAerialCombat); jet fighters (56, e.g. 震電改三), type 58 and 59 take the
// normal loss.
function ownStage1Loss(p, n, airState) {
  const Cst = AIR_STATES[airState].C;
  if (p.type2 === 57) return Math.floor(n * (randFloat(0, Cst / 3) + Cst / 4) / 10 * 0.6);
  if (isRotorPlane(p)) {
    const [k1, k2] = ROTOR_K[airState];
    return Math.floor(n * (k1 * randFloat(0, Cst / 3) + k2 * Cst / 4) / 10);
  }
  return Math.floor(n * (randFloat(0, Cst / 3) + Cst / 4) / 10);
}
// Enemy Stage-1 losses vs a LBAS wave (A1; EN-AC / combat.js:1161): floor(n·(0.035·B1 + 0.065·B2)), B ~ U_int[0, 11 − C] with C
// the LBAS wave's OWN air-state constant (AS+ C=1 -> [0,10] -> up to 100% lost; AI -> 0-10%). D25 "?": applied to every enemy
// plane slot counted in the enemy FP (recon seaplanes included; the fleet code applies it to air-combat planes only).
function enemyStage1Loss(n, airState) {
  const Cst = AIR_STATES[airState].C;
  return Math.floor(n * (0.035 * randInt(0, 11 - Cst) + 0.065 * randInt(0, 11 - Cst)));
}

// Contact (M§4.1, D26, D5; EN-AC Contact): allowed at AS+ / AS / AD; AP inherits the previous LBAS wave's state at this node
// (looking further back past AP waves, across bases; none or AI -> no contact). Returns the multiplier (1 = none).
function rollLbasContact(planes, counts, effState) {
  if (effState !== 1 && effState !== 2 && effState !== 4) return 1.0;
  let sum = 0;
  const cands = [];
  for (let i = 0; i < planes.length; i++) {
    const p = planes[i];
    const n = counts[i];
    if (!p || !(n > 0)) continue;
    if (CONTACT_TRIGGER_TYPES.has(p.type2)) {
      sum += Math.floor(Math.sqrt(n) * (p.los || 0));
      cands.push({ acc: p.acc || 0, los: p.los || 0 });
    } else if (p.type2 === 8) {
      cands.push({ acc: p.acc || 0, los: p.los || 0 });
    }
  }
  if (!cands.length) return 1.0;
  const trig = effState === 1 ? 25 : effState === 2 ? 40 : 55;
  if (Math.random() >= (1 + sum) / trig) return 1.0;
  cands.sort((a, b) => b.acc - a.acc); // stable: slot order among equal accuracy
  const sel = effState === 1 ? 14 : effState === 2 ? 16 : 18;
  for (const c of cands) {
    // multiplier by the contact plane's accuracy: 0-1 -> 1.12, 2 -> 1.17, 3+ -> 1.20 (land recon 1.17 / 1.20, ZH-LB, D5)
    if (Math.random() < c.los / sel) return c.acc >= 3 ? 1.20 : c.acc === 2 ? 1.17 : 1.12;
  }
  return 1.0;
}

// Node context built once per node visit (fleet AA, CF fallbacks, AA cache).
function makeNodeCtx(enemyMain, info) {
  const escort = info.enemyEscort && info.enemyEscort.length ? info.enemyEscort : null;
  const enemies = escort ? enemyMain.concat(escort) : enemyMain;
  const isCF = !!escort;
  const formDef = info.enemyForm || null;
  let fleetAAMod = formDef && formDef.fleetAA != null ? formDef.fleetAA : 1.0;
  let flagProtect = null;
  if (isCF) {
    // Enemy combined fleet, detected via info.enemyEscort (addendum P3). simulateBattleVsCombined passes enemyCF (the whole
    // ENEMY_CF_FORMATIONS entry); otherwise (A5 unsupported node) the entry is resolved from the comp formation id.
    const cf = info.enemyCF || cfFormationOf(info.enemyFormId != null ? info.enemyFormId : (formDef && formDef.id));
    fleetAAMod = cf.fleetAA;
    flagProtect = cf.flagProtect;
  }
  // Fleet AA (M§4.4; WW-AA): 2·floor(Mod_form·Σ fleetAAContrib) over ALL enemy ships present at the start of the LBAS phase
  // (ships sunk by earlier LBAS waves at this node still count; enemy combined fleet: both fleets).
  const aaCache = new Map();
  const aaOf = (s) => { let a = aaCache.get(s); if (!a) { a = calcShipAA(s); aaCache.set(s, a); } return a; };
  let sumFleet = 0;
  for (const s of enemies) sumFleet += aaOf(s).fleetAAContrib;
  const fleetAA = 2 * Math.floor(fleetAAMod * sumFleet);
  const mainSet = new Set(enemyMain);
  return { main: enemyMain, escort, enemies, isCF, formDef, flagProtect, fleetAA, aaOf, mainSet, fleetAAMod, prevStates: [] };
}

const aliveOf = (ships) => ships.filter(isAlive);

// Stage 2 vs one attacking slot (M§4.4; WW-AA / EN-AC): defender = uniform living enemy (both fleets for an enemy CF "?"),
// two independent 50% rolls; Prop = floor(floor(adjAA·AAR_ship)·Mod_CF/400·n), Fixed = floor((floor(adjAA·AAR_ship) +
// floor(fleetAA·AAR_fleet))·Mod_CF·0.75/8); no enemy AACI vs LBAS and no guaranteed shootdown (WW-AA, EN-AC).
// Mod_CF: 1 single fleet; enemy combined fleet main 0.8 / escort 0.48 for the defender's fleet.
function stage2Loss(nc, p, n) {
  const alive = aliveOf(nc.enemies);
  if (!alive.length || !(n > 0)) return 0;
  const def = alive[randInt(0, alive.length - 1)];
  const { adjustedAA } = nc.aaOf(def);
  const [aShip, aFleet] = aarOf(p.id);
  const modCF = nc.isCF ? CF_BATTLE.aaModCF[nc.mainSet.has(def) ? 'main' : 'escort'] : 1;
  const adj = Math.floor(adjustedAA * aShip);
  let loss = 0;
  if (Math.random() < 0.5) loss += Math.floor(adj * modCF / 400 * n);
  if (Math.random() < 0.5) loss += Math.floor((adj + Math.floor(nc.fleetAA * aFleet)) * modCF * 0.75 / 8);
  return Math.min(n, loss);
}

// Role of a slot vs the current enemy (M§4.2): ASW-capable (base ASW >= 7) slots attack subs first; surface attackers attack
// living non-subs (installations included); others do not attack.
function roleOf(p, subsAlive, surfAlive) {
  if (p.isAswCapable && subsAlive) return 'asw';
  if (p.isAttacker && surfAlive) return 'surface';
  return null;
}

// Target pick (M§4.3, EN-TGT): single fleet -> combat.pickTarget (flagship protection by the enemy formation, D35);
// enemy CF -> fleet roll main 45 / escort 55 (EN-TGT Combined Fleets table) FIRST, then the valid set inside the chosen fleet:
// an ASW-capable plane attacks subs only if the chosen fleet has living subs, otherwise it loses the sub priority and attacks
// surface ships of that fleet (if it is a surface attacker) — EN-TGT / WW-LB footnote 24, no re-pick in that case (review P3-4);
// re-pick from the other fleet only when the chosen fleet has no valid target at all (D28 "?"); uniform inside; flagship
// protection by main-fleet defenders only (D35 "?"). `plane` (optional) gives the CF fallback; wantSub = the single-fleet role.
function pickLbasTarget(nc, wantSub, plane = null) {
  const valid = (s) => isAlive(s) && isSub(s) === wantSub;
  if (!nc.isCF) {
    const cands = nc.main.filter(valid);
    return cands.length ? pickTarget(cands, nc.formDef, nc.main.length) : null;
  }
  const setIn = (fleet) => {
    if (!plane) return fleet.filter(valid);
    const subs = plane.isAswCapable ? fleet.filter((s) => isAlive(s) && isSub(s)) : [];
    if (subs.length) return subs;
    return plane.isAttacker ? fleet.filter((s) => isAlive(s) && !isSub(s)) : [];
  };
  const mainC = setIn(nc.main);
  const escC = setIn(nc.escort);
  let pool = Math.random() < 0.45 ? mainC : escC;
  if (!pool.length) pool = pool === mainC ? escC : mainC;
  if (!pool.length) return null;
  const picked = pool[randInt(0, pool.length - 1)];
  if (picked === nc.main[0] && picked.isFlagship && !picked.isInstallation) {
    const prot = mainC.filter((s) => s !== picked && !s.isInstallation && dmgState(s) === 0 && isSub(s) === isSub(picked));
    if (prot.length && Math.random() < nc.flagProtect) return prot[randInt(0, prot.length - 1)];
  }
  return picked;
}

// Hit / crit (M§4.7, D13 EN model, D3/D32 morale): Acc = ((90 + 7·acc)·Mod_BossAcc + Acc_Sp) × (red ? 0.8 : 1);
// Eva = floor(evaCap × (CF ? 0.68 (B-25 0.7) : 0.86)); Hit_cap = min(max(Acc − Eva, 10), 96); Hit% = floor(Hit_cap) + profAcc + 1;
// Crit% = profCrit + 1 (LBAS crit coefficient 0, EN-ACC / ZH-HIT); one roll R in [0,100): R < Crit% crit, else R < Hit% hit.
// (WW/ZH 95 + 7·acc with ×1.1 vs CF = losing model; orange morale ×1.0 "?".)
function lbasHitRates(p, target, isCF) {
  let cat = PT_IDS.has(target.masterId) && Number(p.id) === 459 ? 'PT' : targetCat(target);
  // Wave 62 (audit62 A8): EN-ACC's Acc_Sp rows of 453 / 454 / 444 / 484 have no installation column — an installation takes the
  // column of its ship type (stype 9 / 10 -> the (F)BB(V) / CV column, e.g. 砲台小鬼 / 集積地棲姫). B-25 (459) keeps its own
  // installation cell (-11?) and the damage tables (SP1 / SP_INST1 / SP3) keep 'INST'.
  if (cat === 'INST' && ACC_SP_STYPE_FOR_INST.has(Number(p.id))) cat = stypeCat(target);
  const accSp = (ACC_SP[Number(p.id)] && ACC_SP[Number(p.id)][cat]) || 0;
  let acc = (90 + 7 * (p.acc || 0)) * bossAccMod(target, Number(p.id)) + accSp;
  if (Number(p.cond) === 3) acc *= 0.8;
  const evaMod = isCF ? (Number(p.id) === 459 ? 0.7 : 0.68) : 0.86;
  const eva = Math.floor(calcEvasionTerm(target, 1.0, { ignoreFormEva: true, isAir: true }) * evaMod);
  const hitCap = Math.min(Math.max(acc - eva, 10), 96);
  const prof = slotProf(p);
  return { hitPct: Math.floor(hitCap) + prof.acc + 1, critPct: prof.crit + 1, prof };
}

function strike(nc, p, n, target, role, contact, lbr, rec) {
  const { hitPct, critPct, prof } = lbasHitRates(p, target, nc.isCF);
  const roll = Math.random() * 100;
  if (roll >= hitPct) return;
  const crit = roll < critPct;
  let power;
  if (role === 'asw') {
    const [lo, hi] = modAswRange(p);
    power = aswPower(p, n, { modAsw: randFloat(lo, hi), lbr, contact, crit, critDmg: prof.critDmg }).power;
  } else if (target.isInstallation) {
    power = installationPower(p, n, { lbr, contact, cf: nc.isCF, instMod: drawTwo(instModSpec(target)), crit, critDmg: prof.critDmg }).power;
  } else {
    power = antiShipPower(p, n, targetCat(target), { lbr, contact, cf: nc.isCF, bossMod: drawTwo(bossModSpec(target)), crit, critDmg: prof.critDmg }).power;
  }
  const wasAlive = isAlive(target);
  const dealt = applyDamage(target, power, 100, true, null);
  rec.damage += dealt;
  if (wasAlive && !isAlive(target)) {
    target._lbasSunk = true;
    rec.kills++;
    if (target === nc.main[0]) rec.flagKill = true;
  }
}

// Jet assault (M§4.8; WW-LB / ZH-LB / EN-AC): one combined assault per node by the jets (types 57/58) of every base with a
// wave here; Stage 2 with the jet's AAR (no AACI), then one airstrike per jet slot. D27: fleet airstrike hit model (95 − eva,
// floor + slot prof acc + 1, crit 1% = D19 no proficiency crit; WW comment 2025 = "?"). Losses carry into wave 1 (no refill).
// No Stage-1-like loss "?" (unknown). Targets locked after Stage 2 (like resolveStrike).
function runJetAssault(state, prep, nc, sqIdxs, node) {
  const slots = [];
  for (const si of sqIdxs) {
    const sq = prep.squadrons[si];
    sq.planes.forEach((p, i) => { if (p && (p.type2 === 57 || p.type2 === 58) && state.counts[si][i] > 0) slots.push({ si, i, p }); });
  }
  if (!slots.length) return null;
  const rec = { damage: 0, kills: 0, flagKill: false, lost: 0 };
  for (const s of slots) {
    const n = state.counts[s.si][s.i];
    const loss = stage2Loss(nc, s.p, n);
    state.counts[s.si][s.i] = n - loss;
    rec.lost += loss;
    if (n > 0 && n - loss === 0) state.wiped[s.si][s.i] = true;
  }
  const locked = [];
  for (const s of slots) {
    const n = state.counts[s.si][s.i];
    if (!(n > 0)) continue;
    const t = pickLbasTarget(nc, false);
    if (t) locked.push({ ...s, n, t });
  }
  for (const s of locked) {
    const prof = slotProf(s.p);
    const evaTerm = calcEvasionTerm(s.t, 1.0, { ignoreFormEva: true, isAir: true });
    // base accuracy 95; vs an enemy combined fleet the en airstrike table (it covers the LBAS jet assault): 115 main / 80 escort
    // (CF_BATTLE.acc.airAlly, wave L2; review P3-11)
    const base = nc.isCF ? CF_BATTLE.acc.airAlly[nc.mainSet.has(s.t) ? 'main' : 'escort'] : 95;
    const hitPct = Math.floor(Math.min(Math.max(base - evaTerm, 10), 96)) + prof.acc + 1;
    const roll = Math.random() * 100;
    if (roll >= hitPct) continue;
    const crit = roll < 1;
    const wasAlive = isAlive(s.t);
    rec.damage += applyDamage(s.t, jetAssaultPower(s.p, s.n, crit), 100, true, null);
    if (wasAlive && !isAlive(s.t)) {
      s.t._lbasSunk = true;
      rec.kills++;
      if (s.t === nc.main[0]) rec.flagKill = true;
    }
  }
  state.ja[node] = rec;
  return rec;
}

function runWave(state, prep, nc, si, w) {
  const sq = prep.squadrons[si];
  const planes = sq.planes;
  // a. counts: focused wave 2 starts from the counts before wave 1 (wave-1 losses undone for free; JA / raid losses stay);
  //    wave 1 or a split wave: counts carry over (M§3.3, WW-LB / EN-LB / ZH-LB).
  if (w === 1 && sq.focus && state.preWave1[si]) state.counts[si] = state.preWave1[si].slice();
  else state.preWave1[si] = state.counts[si].slice();
  const counts = state.counts[si];
  const rec = state.waves[si][w];
  rec.executed = true;
  rec.reason = null;
  rec.damage = 0; rec.kills = 0; rec.flagKill = false;
  // jet steel (M§1.4; addendum: ceil(n_at_wave_start × k))
  planes.forEach((p, i) => {
    const k = p ? JET_STEEL_X10[Number(p.id)] : null;
    if (k && counts[i] > 0) state.steel += Math.ceil((JET_STEEL_PLANES * k) / 10);
  });
  // c. Stage 1
  const fp = lbasSortieFP(planes, counts);
  const efp = enemyFleetFP(nc.enemies);
  const airState = calcAirState(fp, efp);
  rec.fp = fp; rec.efpBefore = efp; rec.airState = airState;
  let lost1 = 0;
  for (let i = 0; i < planes.length; i++) {
    const p = planes[i];
    const n = counts[i];
    if (!p || !(n > 0)) continue;
    const loss = Math.min(n, ownStage1Loss(p, n, airState));
    counts[i] = n - loss;
    lost1 += loss;
    if (counts[i] === 0) state.wiped[si][i] = true;
  }
  for (const s of nc.enemies) {
    if (!isAlive(s)) continue;
    for (let i = 0; i < s.equips.length; i++) {
      const n = s.planes[i] || 0;
      if (n > 0 && isAnyPlane(s.equips[i])) s.planes[i] = Math.max(0, n - enemyStage1Loss(n, airState));
    }
  }
  rec.lost1 = lost1;
  // d. contact (state of this wave, AP -> previous non-AP wave at this node)
  let effState = airState;
  if (airState === 3) {
    effState = 5;
    for (let k = nc.prevStates.length - 1; k >= 0; k--) if (nc.prevStates[k] !== 3) { effState = nc.prevStates[k]; break; }
  }
  nc.prevStates.push(airState);
  const contact = rollLbasContact(planes, counts, effState);
  rec.contact = contact > 1;
  // e. Stage 2 for every attacking slot (roles fixed at wave start, D37)
  const alive = aliveOf(nc.enemies);
  const subsAlive = alive.some(isSub);
  const surfAlive = alive.some((s) => !isSub(s));
  const roles = planes.map((p, i) => (p && counts[i] > 0 ? roleOf(p, subsAlive, surfAlive) : null));
  let lost2 = 0;
  for (let i = 0; i < planes.length; i++) {
    if (!roles[i]) continue;
    const n = counts[i];
    const loss = stage2Loss(nc, planes[i], n);
    counts[i] = n - loss;
    lost2 += loss;
    if (counts[i] === 0) state.wiped[si][i] = true;
  }
  rec.lost2 = lost2;
  // f. Stage 3: targets locked per slot before any damage of this wave (D37 "?": like the fleet airstrike resolveStrike;
  //    M§4.3 live re-targeting is unsourced), then one attack per slot in slot order.
  let lbr = 1;
  planes.forEach((p, i) => { if (p && counts[i] > 0) lbr = Math.max(lbr, lbrAtkOf(p)); });
  const locked = [];
  for (let i = 0; i < planes.length; i++) {
    if (!roles[i] || !(counts[i] > 0)) continue;
    const t = pickLbasTarget(nc, roles[i] === 'asw', nc.isCF ? planes[i] : null);
    // enemy CF: the role follows the picked target (an ASW plane can end on a surface ship of the chosen fleet, P3-4)
    if (t) locked.push({ i, t, role: nc.isCF ? (isSub(t) ? 'asw' : 'surface') : roles[i] });
  }
  for (const s of locked) strike(nc, planes[s.i], counts[s.i], s.t, s.role, contact, lbr, rec);
  rec.efpAfter = enemyFleetFP(nc.enemies);
  return rec;
}

// runNodeLbas(state, prep, nodeId, node, enemyMain, info): the land-based air phase at a battle node (called by the combat.js
// preAirHook inside withRng(lbasRng)). Mutates the enemy ships in place (planes, hp, _lbasSunk) and the squadron counts.
function runNodeLbas(state, prep, nodeId, node, enemyMain, info = {}) {
  const pending = (prep.schedule[nodeId] || []).filter((w) => !state.done[w.sq][w.wave]);
  if (!pending.length) return null;
  for (const w of pending) state.done[w.sq][w.wave] = true;
  if (node && node.type === 'night_start') { // defensive: simulateBattle never calls the hook on night-start nodes
    for (const w of pending) state.waves[w.sq][w.wave].reason = 'wasted';
    return null;
  }
  const nc = makeNodeCtx(enemyMain, info);
  const nodeRec = { efpBefore: enemyFleetFP(nc.enemies), efpAfter: 0, damage: 0, kills: 0 };
  const hp0 = nc.enemies.reduce((a, s) => a + Math.max(0, s.hp), 0);
  const kills0 = nc.enemies.filter((s) => !isAlive(s)).length;
  const anyAlive = () => nc.enemies.some(isAlive);
  // A2 stop rule: no living enemy -> remaining JA / waves are not executed (sortie cost still charged).
  if (anyAlive() && !aliveOf(nc.enemies).every(isSub)) {
    const sqs = [...new Set(pending.map((w) => w.sq))].sort((a, b) => a - b);
    runJetAssault(state, prep, nc, sqs, nodeId);
  }
  for (const w of pending) {
    const rec = state.waves[w.sq][w.wave];
    if (!anyAlive()) { rec.reason = 'stopped'; continue; }
    const alive = aliveOf(nc.enemies);
    // b. submarine-only enemy: a base without an ASW-capable slot (n > 0) does not appear (EN-LB ASW note; no losses)
    if (alive.every(isSub)) {
      const sq = prep.squadrons[w.sq];
      const cnt = (w.wave === 1 && sq.focus && state.preWave1[w.sq]) ? state.preWave1[w.sq] : state.counts[w.sq];
      if (!sq.planes.some((p, i) => p && p.isAswCapable && cnt[i] > 0)) { rec.reason = 'pureSub'; continue; }
    }
    // every slot at 0 planes (wiped earlier / raid): the base does not fly, not an executed wave (review P3-7)
    {
      const sq = prep.squadrons[w.sq];
      const cnt = (w.wave === 1 && sq.focus && state.preWave1[w.sq]) ? state.preWave1[w.sq] : state.counts[w.sq];
      if (!cnt.some((n) => n > 0)) { rec.reason = 'empty'; continue; }
    }
    runWave(state, prep, nc, w.sq, w.wave);
  }
  nodeRec.efpAfter = enemyFleetFP(nc.enemies);
  nodeRec.damage = hp0 - nc.enemies.reduce((a, s) => a + Math.max(0, s.hp), 0);
  nodeRec.kills = nc.enemies.filter((s) => !isAlive(s)).length - kills0;
  state.nodes[nodeId] = nodeRec;
  if (info.ev) info.ev({ type: 'lbas', node: nodeId, efpBefore: nodeRec.efpBefore, efpAfter: nodeRec.efpAfter, damage: nodeRec.damage, kills: nodeRec.kills });
  return nodeRec;
}

// ---------------------------------------------------------------------------------------------------------------------
// Base air raid (design §2.7; D17, D23, D24) [APPROX]. Drawn ONLY from the raid sub-stream (state.raidRng; addendum P3:
// paired raid on / off comparisons keep the wave stream unchanged). At most one raid per sortie, on the move into the boss
// node (D23 "?"). 6-5 note: the raid comp is drawn here, independent of the boss comp (envRng).
// ---------------------------------------------------------------------------------------------------------------------
// Anti-bomber pairing ranges (EN-LB Land Base Air-Raid, % of the paired enemy slot; AP / AS), "?" for AS+ (= AS) / AD / AI (none):
//   carrier fighters (AB 0) 6-60 / 52-80; interceptors 60-81 / 80-108 at AB 0, + 3.5 / AB low end, + 7 / AB high end.
function antiBomberRange(p, airState) {
  if (airState !== 1 && airState !== 2 && airState !== 3) return null;
  const as = airState !== 3;
  if (p.type2 === 48) {
    const ab = p.antiBomber || 0;
    return as ? [80 + 3.5 * ab, 108 + 7 * ab] : [60 + 3.5 * ab, 81 + 7 * ab];
  }
  if (p.type2 === 6 || p.type2 === 45) return as ? [52, 80] : [6, 60];
  return null;
}
const BASE_ARMOR = 48; // "?" (WW guess ~48)
// en LBAS "Land Base Air-Raid": "The maximum loss is 179 fuel/bauxite" -> damage capped at 199 so round(0.9·D + 0.1) <= 179.
// Applied PER BASE (en FAQ wording per base; whether it is per base or per raid is "?", review P2-1).
const RAID_BASE_DMG_CAP = 199;
const RAID_MAX_RESOURCE_LOSS = 179;

// Raid probability for this sortie: phase p × the route factors of mapDef.lbas.raid.routeFactors whose anyVisited nodes were
// visited BEFORE the trigger (6-5: lower route F / J x0.5, ww 「下ルートは0～1回？」 midpoint "?"). Several matching entries
// MULTIPLY (maps.js validateLbasDef contract; chosen over "smallest factor": independent route effects compose). The route only
// scales p: still exactly one raid-stream draw per trigger, so raid pairing holds.
function raidProbabilityFor(spec, visitedBefore) {
  let p = spec.p;
  if (spec.routeFactors && visitedBefore && visitedBefore.length) {
    for (const f of spec.routeFactors) if (f.anyVisited.some((n) => visitedBefore.includes(n))) p *= Number(f.factor);
  }
  return p;
}

function runRaid(state, prep, enemyMaster, gaugePhase, visitedBefore = null) {
  const spec = prep.raidSpec;
  if (!spec || state.raid) return null;
  const rec = { occurred: false };
  state.raid = rec;
  rec.p = raidProbabilityFor(spec, visitedBefore);
  if (!(Math.random() < rec.p)) return rec;
  rec.occurred = true;
  // comp by weight (P1 / P2 equal in pre "?")
  let total = 0;
  for (const c of spec.comps) total += c.weight != null ? c.weight : 1;
  let r = Math.random() * total;
  let comp = spec.comps[spec.comps.length - 1];
  for (const c of spec.comps) { r -= c.weight != null ? c.weight : 1; if (r <= 0) { comp = c; break; } }
  const raiders = comp.ships.map((id) => C.cloneShipForSortie(enemyMaster[id] || { masterId: id, name: `Enemy#${id}`, stype: STYPE.CV, maxHp: 50, equips: [] }, true));
  const eSlots = [];
  for (const s of raiders) for (let i = 0; i < s.equips.length; i++) if (isAnyPlane(s.equips[i]) && (s.planes[i] || 0) > 0) eSlots.push({ s, i, e: s.equips[i] });
  const efp = eSlots.reduce((a, x) => a + Math.floor((x.e.aa || 0) * Math.sqrt(x.s.planes[x.i])), 0);
  const dfp = prep.defense.reduce((a, b, bi) => a + lbasDefenseFP(b.planes, state.defCounts[bi]), 0);
  const airState = calcAirState(dfp, efp);
  rec.airState = airState; rec.efp = efp; rec.dfp = dfp;
  // defenders: Stage-1 style losses (WW-LB 防空 "味方機の被撃墜割合は通常の航空戦と同じ")
  const defSlots = [];
  prep.defense.forEach((b, bi) => b.planes.forEach((p, i) => { if (p) defSlots.push({ bi, i, p }); }));
  let defLost = 0;
  for (const d of defSlots) {
    const n = state.defCounts[d.bi][d.i];
    if (!(n > 0)) continue;
    const loss = Math.min(n, ownStage1Loss(d.p, n, airState));
    state.defCounts[d.bi][d.i] = n - loss;
    defLost += loss;
  }
  rec.defLost = defLost;
  // enemy: proportional loss + anti-bomber pairing (defender slot k <-> enemy plane slot k) [APPROX]
  if (defSlots.length) {
    eSlots.forEach((x, k) => {
      let n = x.s.planes[x.i];
      if (!(n > 0)) return;
      n -= Math.min(n, enemyStage1Loss(n, airState));
      const d = defSlots[k];
      const rng = d && state.defCounts[d.bi][d.i] > 0 ? antiBomberRange(d.p, airState) : null;
      if (rng && n > 0) n -= Math.min(n, Math.floor(n * randFloat(rng[0], rng[1]) / 100));
      x.s.planes[x.i] = n;
    });
  }
  // base damage [APPROX]: AS+ -> 0 (WW / EN); otherwise each surviving bomber slot hits a uniformly random base of the area
  // (empty bases count), dmg = max(0, floor(S·√n + 25) − (0.7·48 + 0.6·U_int[0, 47])), base armour 48 "?".
  const bases = [
    ...prep.squadrons.map((b, bi) => ({ kind: 'sq', bi, action: 1, planes: b.planes })),
    ...prep.defense.map((b, bi) => ({ kind: 'def', bi, action: 2, planes: b.planes })),
    ...prep.otherBases.map((b, bi) => ({ kind: 'other', bi, action: b.action, planes: b.planes })),
  ];
  const dmg = bases.map(() => 0);
  if (airState !== 1 && bases.length) {
    for (const x of eSlots) {
      const n = x.s.planes[x.i];
      const S = Math.max(x.e.bomb || 0, x.e.torp || 0);
      if (!(n > 0) || !(S > 0)) continue;
      const k = randInt(0, bases.length - 1);
      // integer damage per slot: floor(atk − (0.7·armor + 0.6·U_int[0, armor−1])) (review P2-1: no fractional remainder)
      dmg[k] += Math.max(0, Math.floor(Math.floor(S * Math.sqrt(n) + 25) - (0.7 * BASE_ARMOR + 0.6 * randInt(0, BASE_ARMOR - 1))));
    }
  }
  for (let k = 0; k < dmg.length; k++) dmg[k] = Math.min(dmg[k], RAID_BASE_DMG_CAP);
  const D = dmg.reduce((a, b) => a + b, 0);
  rec.damage = D;
  // ground losses (D17 WW: uniform 1-4 per base with damage >= 50, independent of the damage; ZH floor(D/50) = losing):
  // from slot 1 spilling into the next slots, every slot keeps >= 1 plane, recon lose at most 1 per raid (EN); not in 退避 (3).
  let ground = 0;
  const groundByBase = bases.map(() => 0);
  bases.forEach((b, k) => {
    if (!(dmg[k] >= 50) || Number(b.action) === 3) return;
    let L = randInt(1, 4);
    const cnts = b.kind === 'sq' ? state.counts[b.bi] : b.kind === 'def' ? state.defCounts[b.bi] : state.otherCounts[b.bi];
    for (let i = 0; i < cnts.length && L > 0; i++) {
      const p = b.planes[i];
      if (!p || !(cnts[i] > 1)) continue;
      const take = Math.min(L, cnts[i] - 1, p.isRecon ? 1 : Infinity);
      cnts[i] -= take;
      L -= take;
      ground += take;
      groundByBase[k] += take;
    }
  });
  rec.groundLost = ground;
  rec.baseDamage = dmg;
  rec.groundByBase = groundByBase;
  // resource loss per base: round(0.9·D_base + 0.1) <= 179 (D16 WW/ZH round; EN floor = losing), summed over the bases;
  // one resource (fuel or bauxite, 50/50) per raid
  let loss = 0;
  for (const d of dmg) if (d > 0) loss += Math.min(RAID_MAX_RESOURCE_LOSS, Math.round(0.9 * d + 0.1));
  const fuelSide = Math.random() < 0.5;
  rec.fuelLoss = fuelSide ? loss : 0;
  rec.bauxLoss = fuelSide ? 0 : loss;
  return rec;
}

// Raid stream: runMonteCarlo (seeded) passes lbasRaidRng = createLbasRng(seed ^ 'RAID', t). Direct simulateOneSortie callers
// without options.lbasRaidRng draw the raid from the Math.random in effect at the boss move (the caller's ambient stream:
// global Math.random, or whatever withRng installed around the sortie) — not paired with raid on / off then (review P3-10).
// visitedBefore: the nodes the fleet entered before the trigger node (sortie.js route ctx visited list minus the boss node).
function maybeRaid(state, prep, enemyMaster, gaugePhase, visitedBefore = null) {
  if (!prep.raidSpec || state.raid) return null;
  const go = () => runRaid(state, prep, enemyMaster, gaugePhase, visitedBefore);
  if (!state.raidRng) return go();
  const prev = Math.random;
  Math.random = state.raidRng;
  try { return go(); } finally { Math.random = prev; }
}

// ---------------------------------------------------------------------------------------------------------------------
// End of sortie: costs and the per-sortie record
// ---------------------------------------------------------------------------------------------------------------------
// Resupply (M§1.4): 3 fuel + 5 bauxite per plane missing at return vs the sortie start (focused wave-1 losses undone already;
// raid ground losses and defense losses included). Deployment bauxite (api_cost × slot size) is informational only.
// Catalina rescue not modelled "?" (it would only reduce resupply).
function finishSortie(state, prep) {
  let missing = 0;
  prep.squadrons.forEach((s, si) => s.startCounts.forEach((n, i) => { missing += Math.max(0, n - state.counts[si][i]); }));
  prep.defense.forEach((b, bi) => b.startCounts.forEach((n, i) => { missing += Math.max(0, n - state.defCounts[bi][i]); }));
  prep.otherBases.forEach((b, bi) => b.startCounts.forEach((n, i) => { missing += Math.max(0, n - state.otherCounts[bi][i]); }));
  const raid = state.raid && state.raid.occurred ? state.raid : null;
  const cost = {
    fuel: state.sortieFuel + 3 * missing + (raid ? raid.fuelLoss : 0),
    ammo: state.sortieAmmo,
    steel: state.steel,
    bauxite: 5 * missing + (raid ? raid.bauxLoss : 0),
  };
  return {
    cost,
    missing,
    waves: state.waves,
    nodes: state.nodes,
    ja: state.ja,
    returnCounts: state.counts,
    wiped: state.wiped,
    raid: state.raid,
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Monte Carlo aggregation -> result key `lbas` (design §2.9 + A8 avgEnemyFpAfter)
// ---------------------------------------------------------------------------------------------------------------------
const STATE_KEYS = { 1: 'ASPlus', 2: 'AS', 3: 'AP', 4: 'AD', 5: 'AI' };
function createAggregator(prep) {
  const W = prep.squadrons.map(() => [0, 1].map(() => ({ ex: 0, states: { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 }, contact: 0, efpB: 0, efpA: 0, fp: 0, l1: 0, l2: 0, dmg: 0, kills: 0, flag: 0, stopped: 0, pureSub: 0, wasted: 0 })));
  const nodes = {};
  const ja = {};
  const ret = prep.squadrons.map((s) => s.planes.map(() => 0));
  const wipe = prep.squadrons.map((s) => s.planes.map(() => 0));
  const cost = { fuel: 0, ammo: 0, steel: 0, bauxite: 0 };
  const raid = { n: 0, occ: 0, states: { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 }, ground: 0, dmg: 0, fuel: 0, baux: 0, defLost: 0 };
  return {
    add(r) {
      if (!r) return;
      for (const k of Object.keys(cost)) cost[k] += r.cost[k];
      r.waves.forEach((ws, si) => ws.forEach((w, wi) => {
        const a = W[si][wi];
        if (w.executed) {
          a.ex++; a.states[w.airState]++; if (w.contact) a.contact++;
          a.efpB += w.efpBefore; a.efpA += w.efpAfter; a.fp += w.fp; a.l1 += w.lost1; a.l2 += w.lost2;
          a.dmg += w.damage; a.kills += w.kills; if (w.flagKill) a.flag++;
        } else if (w.reason === 'stopped') a.stopped++;
        else if (w.reason === 'pureSub') a.pureSub++;
        else if (w.reason === 'wasted') a.wasted++;
      }));
      for (const [node, x] of Object.entries(r.nodes)) {
        const a = nodes[node] || (nodes[node] = { n: 0, efpB: 0, efpA: 0, dmg: 0, kills: 0 });
        a.n++; a.efpB += x.efpBefore; a.efpA += x.efpAfter; a.dmg += x.damage; a.kills += x.kills;
      }
      for (const [node, x] of Object.entries(r.ja)) {
        const a = ja[node] || (ja[node] = { n: 0, dmg: 0, kills: 0, lost: 0 });
        a.n++; a.dmg += x.damage; a.kills += x.kills; a.lost += x.lost;
      }
      r.returnCounts.forEach((cs, si) => cs.forEach((n, i) => { ret[si][i] += n; }));
      r.wiped.forEach((ws, si) => ws.forEach((x, i) => { if (x) wipe[si][i]++; }));
      if (r.raid) {
        raid.n++;
        if (r.raid.occurred) {
          raid.occ++; raid.states[r.raid.airState]++; raid.ground += r.raid.groundLost; raid.dmg += r.raid.damage;
          raid.fuel += r.raid.fuelLoss; raid.baux += r.raid.bauxLoss; raid.defLost += r.raid.defLost;
        }
      }
    },
    finalize(trials) {
      const pct = (x) => Number(((x / trials) * 100).toFixed(1));
      const avg = (x, n, d = 2) => (n ? Number((x / n).toFixed(d)) : null);
      const shares = (st, n) => (n ? Object.fromEntries(Object.entries(st).map(([k, v]) => [STATE_KEYS[k], Number(((v / n) * 100).toFixed(1))])) : null);
      return {
        config: prep.squadrons.map((s) => ({
          key: s.key, name: s.name, radius: { rMin: s.radius.rMin, bonus: s.radius.bonus, radius: s.radius.radius, rotorBlocked: s.radius.rotorBlocked },
          fpSortie: s.fpSortie, targets: s.targets.slice(), focus: s.focus, deployBauxite: s.deployBauxite,
          planes: s.planes.map((p, i) => planeLabel(p, s.startCounts[i])),
        })),
        defense: prep.defense.map((b) => ({ key: b.key, name: b.name, dfp: b.dfp, planes: b.planes.map((p, i) => planeLabel(p, b.startCounts[i])) })),
        waves: W.flatMap((ws, si) => ws.map((a, wi) => ({
          squadron: si + 1, wave: wi + 1, node: prep.squadrons[si].targets[wi],
          executedRate: pct(a.ex), stoppedRate: pct(a.stopped), pureSubSkipRate: pct(a.pureSub), wastedRate: pct(a.wasted),
          airStates: shares(a.states, a.ex), contactRate: a.ex ? Number(((a.contact / a.ex) * 100).toFixed(1)) : null,
          avgFp: avg(a.fp, a.ex, 1), avgEnemyFpBefore: avg(a.efpB, a.ex, 1), avgEnemyFpAfter: avg(a.efpA, a.ex, 1),
          avgLost: { stage1: avg(a.l1, a.ex), stage2: avg(a.l2, a.ex) },
          avgDamage: avg(a.dmg, a.ex, 1), avgKills: avg(a.kills, a.ex, 3), flagKillRate: a.ex ? Number(((a.flag / a.ex) * 100).toFixed(1)) : null,
        }))),
        nodes: Object.fromEntries(Object.keys(nodes).sort().map((k) => {
          const a = nodes[k];
          return [k, { reachRate: pct(a.n), avgEnemyFpBefore: avg(a.efpB, a.n, 1), avgEnemyFpAfter: avg(a.efpA, a.n, 1), avgDamage: avg(a.dmg, a.n, 1), avgKills: avg(a.kills, a.n, 3) }];
        })),
        jetAssault: Object.fromEntries(Object.keys(ja).sort().map((k) => {
          const a = ja[k];
          return [k, { executedRate: pct(a.n), avgDamage: avg(a.dmg, a.n, 1), avgKills: avg(a.kills, a.n, 3), avgLost: avg(a.lost, a.n) }];
        })),
        returnPlanes: ret.map((cs) => cs.map((x) => Number((x / trials).toFixed(2)))),
        slotWipeRate: wipe.map((cs) => cs.map((x) => pct(x))),
        cost: Object.fromEntries(Object.entries(cost).map(([k, v]) => [k, Number((v / trials).toFixed(1))])),
        raid: prep.raidSpec ? {
          rate: pct(raid.occ), probability: prep.raidSpec.p, airStates: shares(raid.states, raid.occ),
          avgGroundLost: avg(raid.ground, raid.occ), avgDamage: avg(raid.dmg, raid.occ, 1), avgDefenseLost: avg(raid.defLost, raid.occ),
          avgFuelLoss: avg(raid.fuel, raid.occ, 1), avgBauxLoss: avg(raid.baux, raid.occ, 1), approx: true,
        } : null,
        // morale per sortie (M§1.3): -6 focus / -8 split, applied at return; reported only (trials are independent sorties)
        moralePerSortie: prep.squadrons.map((s) => (s.focus ? -6 : -8)),
        condPolicy: prep.condPolicy,
        countPolicy: prep.countPolicy,
        warnings: prep.warnings.slice(),
      };
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Port -> options.lbas (addendum A6; shared by L4 / L5)
// ---------------------------------------------------------------------------------------------------------------------
// lbasOptionsFromPort(port, mapDef, { targets, condPolicy, countPolicy, raid }) -> { lbas, warnings }
//   - bases of mapDef.lbas.area from port.airbase (loadPort); Sortie-mode bases (action 1) in base order, the first
//     mapDef.lbas.sortieSquadrons become `squadrons` (game rule: the first N in Sortie mode sortie, M§1.1); extra Sortie-mode
//     bases, 待機 / 退避 / 休息 bases go to `otherBases` (raid ground loss only); 防空 bases go to `defense`;
//   - targets: [[a, b], ...] per squadron, or ['N'] / ['N', 'M'] for every squadron; default = the boss node twice (focus),
//     or the farthest battle node within the base radius when the boss is out of range (warning);
//   - planes are minimal plain objects { id, name, lv, alv, count, max, cond, state, uid } (uid = index into port.lbasItems);
//   - warning when the port's in-game radius (distance base + bonus) differs from the computed one (radius mismatch).
function lbasOptionsFromPort(port, mapDef, opts = {}) {
  const warnings = [];
  const spec = mapDef && mapDef.lbas;
  if (!spec) throw lbasError(`该海域不能使用基地航空队（${mapDef && mapDef.id}）`);
  const area = Number(spec.area);
  const maxSq = spec.sortieSquadrons != null ? Number(spec.sortieSquadrons) : 1;
  const countPolicy = opts.countPolicy || 'full';
  const bases = ((port && port.airbase) || []).filter((b) => b && Number(b.area) === area).sort((a, b) => Number(a.rid) - Number(b.rid));
  if (!bases.length) warnings.push(`港区快照中没有 ${area} 区的基地航空队`);
  const plain = (p) => (p ? { id: p.id, name: p.name, lv: p.lv || 0, alv: p.alv || 0, count: p.count, max: p.max, cond: p.cond || 1, state: p.state != null ? p.state : 1, ...(p.uid != null ? { uid: p.uid } : {}) } : null);
  const toBase = (b) => ({ key: b.key || `${b.area}-${b.rid}`, name: b.name, action: b.action, planes: [0, 1, 2, 3].map((i) => plain((b.planes || [])[i])) });
  const sortieBases = bases.filter((b) => Number(b.action) === 1);
  const squadrons = [];
  const defense = [];
  const otherBases = [];
  for (const b of bases) {
    const nb = toBase(b);
    const real = (b.planes || []).filter(Boolean);
    const counts = real.length ? (b.planes || []).map((p) => (p ? p.count : 0)) : null;
    const rad = LD.calcLbasRadius(b.planes || [], counts); // current counts = what the game shows
    const portR = b.distance && b.distance.total != null ? Number(b.distance.total) : null;
    if (portR != null && real.length && rad.radius !== portR) warnings.push(`基地航空队 ${nb.key} 游戏内半径 ${portR} 与计算值 ${rad.radius} 不一致（请检查快照 / 地图特殊规则）`);
    // target choice with the counts prepareLbas will use (countPolicy 'full' refills a wiped slot -> its radius counts again;
    // review P2-2), so helper -> prepareLbas never rejects its own default target
    const simPlanes = [0, 1, 2, 3].map((i) => nb.planes[i]);
    const simCounts = startCountsOf(simPlanes, countPolicy);
    const radSim = LD.calcLbasRadius(simPlanes, simCounts);
    const simIds = simPlanes.filter((p, i) => p && simCounts[i] > 0).map((p) => Number(p.id));
    if (Number(b.action) === 1 && squadrons.length < maxSq) squadrons.push({ ...nb, _radius: radSim.radius, _ids: simIds });
    else if (Number(b.action) === 2) defense.push(nb);
    else {
      if (Number(b.action) === 1) warnings.push(`基地航空队 ${nb.key} 为出击状态，但 ${mapDef.id} 只允许 ${maxSq} 个航空队出击，按前 ${maxSq} 个计算`);
      otherBases.push(nb);
    }
  }
  if (sortieBases.length === 0 && bases.length) warnings.push(`${area} 区没有处于出击状态的基地航空队`);
  const bossNode = Object.keys(mapDef.nodes || {}).find((k) => mapDef.nodes[k] && mapDef.nodes[k].type === 'boss');
  const needOf = (node, ids) => {
    let need = spec.distances && spec.distances[node] != null ? Number(spec.distances[node]) : null;
    for (const ov of (spec.distanceOverrides || [])) {
      if (ov && ov.node === node && Array.isArray(ov.ifAnyPlaneIds) && ov.ifAnyPlaneIds.some((x) => ids.includes(Number(x)))) need = Math.min(need, Number(ov.radius));
    }
    return need;
  };
  const tIn = opts.targets;
  squadrons.forEach((sq, si) => {
    let tg = null;
    if (Array.isArray(tIn) && tIn.length) tg = Array.isArray(tIn[0]) ? (tIn[si] || tIn[tIn.length - 1]) : tIn;
    if (!tg) {
      if (bossNode && needOf(bossNode, sq._ids) != null && needOf(bossNode, sq._ids) <= sq._radius) tg = [bossNode, bossNode];
      else {
        let best = null;
        for (const [k, nd] of Object.entries(mapDef.nodes || {})) {
          if (!nd || !['battle', 'boss', 'air_raid', 'aerial_battle'].includes(nd.type)) continue;
          const need = needOf(k, sq._ids);
          if (need != null && need <= sq._radius && (!best || need > best.need || (need === best.need && k > best.k))) best = { k, need };
        }
        if (best) {
          tg = [best.k, best.k];
          warnings.push(`${sqName(si)} 半径 ${sq._radius} 够不到 Boss ${bossNode || ''}，默认目标改为 ${best.k}`);
        } else {
          tg = bossNode ? [bossNode, bossNode] : [];
          warnings.push(`${sqName(si)} 半径 ${sq._radius} 内没有战斗点`);
        }
      }
    }
    sq.targets = tg.length === 1 ? [tg[0], tg[0]] : tg.slice(0, 2);
    delete sq._radius;
    delete sq._ids;
  });
  const lbas = {
    squadrons, defense, otherBases,
    raid: opts.raid || 'auto', condPolicy: opts.condPolicy || 'fresh', countPolicy,
  };
  return { lbas, warnings };
}

module.exports = {
  LBAS_CAP,
  JA_CAP,
  AAR,
  aarOf,
  JET_STEEL_X10,
  cfFormationOf,
  targetCat,
  calcAirState,
  enemyFleetFP,
  lbasSortieFP,
  lbasDefenseFP,
  slotProf,
  antiShipPower,
  installationPower,
  aswPower,
  jetAssaultPower,
  modAswRange,
  bossModSpec,
  instModSpec,
  bossAccMod,
  lbasHitRates,
  ownStage1Loss,
  enemyStage1Loss,
  rollLbasContact,
  normalizeLbasOptions,
  prepareLbas,
  createSortieState,
  hasPendingWaves,
  markWasted,
  runNodeLbas,
  maybeRaid,
  finishSortie,
  createAggregator,
  lbasOptionsFromPort,
  // test-only internals (scripts/verify_wave32_lbas_engine.js)
  raidProbabilityFor,
  _internal: { makeNodeCtx, pickLbasTarget, drawTwo, stage2Loss, roleOf, runRaid, RAID_BASE_DMG_CAP, RAID_MAX_RESOURCE_LOSS },
};
