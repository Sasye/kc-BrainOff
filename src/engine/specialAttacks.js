'use strict';
// Ship special attacks (特殊攻撃 / "Touch") for a single (non-combined) fleet: eligibility, trigger rate, per-shot multipliers.
// Execution (damage / hit / targeting) lives in combat.js (doDayShellAttack / runNightBattle) so the normal attack chain is
// reused per shot. Source: audit18 spec special_attacks_spec.md compiled from en.kancollewiki.net Special_Attacks (+ sub pages),
// wikiwiki.jp (Nelson / 長門改二 / 大和改二 / Colorado / 金剛改二丙 / 伊勢改二 / 戦闘について) and zh.kcwiki「舰娘特殊攻击」(2026-11-29).
//
// Common rules (Nelson / 長門 / Colorado / 大和 / Richelieu / QE flagship touches, all three sites):
// - rolled every time the flagship gets a shelling turn (day round 1, day round 2, night): max 3 rolls per node;
// - ONCE PER SORTIE, one shared counter for all of them (state.touchUsed);
// - single fleet of 6 surface ships, no submarine (alive ships: a sunk / retreated ship disables it);
// - never at a node whose enemy fleet is PT Imps only; no air state / equipment requirement;
// - 3 shots (Kongou 2), each at an independently random SURFACE target (never submarines), using the shooter's own stats;
// - consumes the flagship's turn only; participating escorts keep their own turn;
// - day: post-cap multiplier REPLACING the spotting multiplier (passive AP-shell bonus still multiplies); night: pre-cap;
// - a miss deals scratch damage; normal criticals (x1.5), no extra crit rate;
// - participants (except Nelson) pay extra ammo; the touch cannot fire if they cannot pay it.

const { STYPE } = require('./constants');

const sq = Math.sqrt;
const alive = (s) => !!s && s.hp > 0;
const isSubShip = (s) => s.stype === STYPE.SS || s.stype === STYPE.SSV;
function dmg(s) {
  if (!s || s.hp <= 0) return 4;
  const r = s.hp / s.maxHp;
  return r <= 0.25 ? 3 : r <= 0.5 ? 2 : r <= 0.75 ? 1 : 0;
}
const RADAR_TYPE2 = new Set([12, 13, 93]);
const isRadarEq = (e) => !!e && RADAR_TYPE2.has(e.type2);
const isSurfaceRadar = (e) => isRadarEq(e) && (e.los || 0) >= 5; // 水上電探 = radar with LoS >= 5 (jp)

// --- ship id groups -------------------------------------------------------------------------------------------------
const NELSON_IDS = new Set([571, 576, 572, 577]);          // Nelson / 改, Rodney / 改 (unremodelled allowed)
const NAGATO_K2_IDS = new Set([541, 573]);                 // 長門改二 / 陸奥改二
const COLORADO_IDS = new Set([601, 1496, 913, 918]);       // Colorado / 改, Maryland / 改
// Big7 for the Colorado touch bonus (en): 長門改/改二, 陸奥改/改二, Nelson改, Colorado class. Rodney改 (577) does NOT count.
const BIG7_COLORADO_BONUS_IDS = new Set([275, 541, 276, 573, 576, 601, 1496, 913, 918]);
const YAMATO_K2_FLAG_IDS = new Set([911, 916]);            // 大和改二 / 大和改二重 (3-ship flagship)
const YAMATO_K2_IDS = new Set([911, 916, 546]);            // + 武蔵改二
const YAMATO2_PARTNER_OF_YAMATO = new Set([546, 360, 178, 392, 969, 724]); // 武蔵改二, Iowa改, Bismarck drei, Richelieu改/Deux, Jean Bart改
const RICHELIEU_IDS = new Set([392, 969]);
const JEAN_BART_ID = 724;
const WARSPITE_KAI_ID = 364;
const VALIANT_KAI_ID = 733;
const BB_STYPES = new Set([STYPE.FBB, STYPE.BB, STYPE.BBV, STYPE.XBB]);
const NELSON_HELPER_BANNED_STYPES = new Set([STYPE.CV, STYPE.CVL, STYPE.CVB, STYPE.SS, STYPE.SSV]); // jp/zh: carriers + subs only

// Kongou-class K2C night touch: flagship -> allowed 2nd ship (en/jp).
const KONGOU_PARTNERS = {
  591: new Set([592, 694, 151, 593, 954, 439, 364, 927, 733]), // 金剛改二丙 -> 比叡丙, 霧島丙, 榛名改二, 榛名乙/丙, Warspite(改), Valiant(改)
  592: new Set([591, 593, 954, 152, 694]),                     // 比叡改二丙 -> 金剛丙, 榛名乙/丙, 霧島改二, 霧島丙
  593: new Set([591, 592, 694, 954]),                          // 榛名改二乙 -> 金剛丙, 比叡丙, 霧島丙 (+ the other Haruna form)
  954: new Set([591, 592, 694, 593]),                          // 榛名改二丙
  694: new Set([591, 592, 593, 954, 697]),                     // 霧島改二丙 -> 金剛丙, 比叡丙, 榛名乙/丙, South Dakota改
};
// Rate bonus A (flagship has a LoS>=8 surface radar) / B (flagship has 96式150cm探照灯 140). 593/954: jp values (乙15/丙20;
// en swaps them -> divergence, jp adopted per spec).
const KONGOU_AB = { 591: [30, 10], 592: [10, 30], 593: [15, 0], 954: [20, 0], 694: [20, 20] };
const LOS8_RADAR_IDS = new Set([31, 124, 141, 278, 279, 315, 456, 460, 517, 527, 574]);
const KONGOU_356_IDS = new Set([503, 530]);               // 35.6cm連装砲改四 / 改三丙 (K2 329 / dazzle 502: no bonus per en)
// Kongou night touch shot factor of one shooter: 35.6cm連装砲改四 / 改三丙 count (1: x1.11, 2+: x1.15) -- rollKongouTouch, and
// (§92 A2, geminireview3 §92-4) the static value of staticTouchSetups
const kongouGunMult = (s) => {
  const n = (s.equips || []).filter((e) => e && KONGOU_356_IDS.has(e.id)).length;
  return n >= 2 ? 1.15 : n === 1 ? 1.11 : 1.0;
};
const SEARCHLIGHT_96_150_ID = 140;

// 伊勢型改二 day 瑞雲立体攻撃 / 海空立体攻撃
const ISE_K2_IDS = new Set([553, 554]);
const ZUIUN_IDS = new Set([26, 79, 80, 81, 207, 237, 322, 323, 490]); // 490 試製夜間瑞雲(攻撃装備): not stated on any site, counted (推断)
const SUISEI634_IDS = new Set([291, 292, 319]);
const ISE_ZUIUN_CI = { coeff: 120, mult: 1.35, acc: 1.2 };  // acc: en「?」/ jp「命中率は高い」-> 1.2 (推断)
const ISE_SUISEI_CI = { coeff: 130, mult: 1.30, acc: 1.2 }; // coeff: en 130 (jp/zh unknown)

const PT_IMP_IDS = new Set([1637, 1638, 1639, 1640]);
const isPtImp = (s) => !!s && (PT_IMP_IDS.has(s.masterId || 0) || /PT小鬼群/.test(s.name || ''));

function createSortieSpecialState(opts = {}) {
  const sup = opts.subFleetSupplies;
  return {
    touchUsed: false,   // Big7 / Yamato / Richelieu / QE shared once-per-sortie counter
    kongouUses: 0,      // Kongou-class night touch, max 3 per sortie (separate counter)
    // 潜水艦補給物資 stock for the submarine-tender attack: 0 / undefined = feature off, true = unlimited, n = n nodes.
    subSupplies: sup === true ? Infinity : (Number.isFinite(Number(sup)) ? Math.max(0, Number(sup)) : 0),
  };
}

// Equipment multiplier of one shooter (each type counted once): AP shell x1.35, surface radar x1.15,
// + 二重測距儀系 radar (142/460) x1.1 (Yamato), + SG(後期型) 456 x1.15 (Colorado).
function touchEquipMult(s, opts = {}) {
  const eqs = (s.equips || []).filter(Boolean);
  let m = 1;
  if (eqs.some((e) => e.type2 === 19)) m *= 1.35;
  const sr = eqs.filter(isSurfaceRadar);
  if (sr.length) {
    m *= 1.15;
    if (opts.duplex && sr.some((e) => e.id === 142 || e.id === 460)) m *= 1.1;
    if (opts.sgLate && sr.some((e) => e.id === 456)) m *= 1.15;
  }
  return m;
}

const RATE = {
  nelson: (F, h3, h5) => Math.floor(1.1 * sq(F.lv) + sq(h3.lv) + sq(h5.lv) + 1.4 * sq(F.luck) + 25),
  big7pair: (a, b) => Math.floor(sq(a.lv) + sq(b.lv) + 1.2 * (sq(a.luck) + sq(b.luck)) + 30), // 長門 / French / QE
  yamato2: (a, b, A, B) => Math.floor(sq(a.lv) + sq(b.lv) + 1.25 * (sq(a.luck) + sq(b.luck)) + A + 10 * B + 33),
  kongou: (a, b, A, B) => Math.floor(3.5 * (sq(a.lv) + sq(b.lv)) + 1.1 * (sq(a.luck) + sq(b.luck)) + A + B - 33),
};
// 「命中8以上の電探」装備舰 (Yamato rate term B, each ship counted once)
const hasAcc8Radar = (s) => (s.equips || []).some((e) => isRadarEq(e) && (e.acc || 0) >= 8);

// Extra ammo (percentage points of max ammo) a participant pays; `est` mode is the roll-time estimate for the gate.
function touchAmmoExtraPct(kind, battleAmmoCost, didNight, isNightStart) {
  switch (kind) {
    case 'nagatoTouch': case 'coloradoTouch': case 'richelieuTouch': case 'qeTouch':
      return isNightStart ? 5 : didNight ? 15 : 10;
    case 'yamato2Touch': return battleAmmoCost * 0.6; // jp: +12% of a 20% day battle
    case 'yamato3Touch': return battleAmmoCost * 0.8; // jp: +16%
    case 'kongouTouch': return battleAmmoCost * 0.1;   // x1.1 (2026-04-24~)
    default: return 0;                                  // Nelson / sub tender: none
  }
}
function ammoGateOk(kind, ships, phase, isNightStart) {
  const night = phase === 'night';
  const estCost = isNightStart ? 10 : (night ? 30 : 20);
  const need = touchAmmoExtraPct(kind, estCost, night, isNightStart);
  if (need <= 0) return true;
  const uniq = [...new Set(ships)];
  return uniq.every((s) => (s.ammoPct != null ? s.ammoPct : 100) >= need);
}

function fleetHasSixSurface(fleet) {
  const live = fleet.filter(alive);
  return live.filter((s) => !isSubShip(s)).length >= 6 && !live.some(isSubShip);
}
const enemyHasSurface = (enemy) => enemy.some((d) => alive(d) && !isSubShip(d));

function mkPlan(kind, attackers, mults, accMult, rate) {
  return { kind, attackers, mults, accMult, rate, participants: [...new Set(attackers)] };
}

// --- individual flagship touches: return a plan (not yet rolled) or null -------------------------------------------
function matchNelson(f, fleet, ctx) {
  if (!NELSON_IDS.has(f.masterId) || ctx.formationId !== 2) return null;
  const h3 = fleet[2], h5 = fleet[4];
  if (!alive(h3) || !alive(h5) || NELSON_HELPER_BANNED_STYPES.has(h3.stype) || NELSON_HELPER_BANNED_STYPES.has(h5.stype)) return null;
  const base = ctx.engagementId === 4 ? 2.5 : 2.0; // T-disadvantage 2.0 x 1.25
  const n3 = NELSON_IDS.has(h3.masterId), n5 = NELSON_IDS.has(h5.masterId);
  const mults = [base * (n3 || n5 ? 1.15 : 1), base * (n3 ? 1.2 : 1), base * (n5 ? 1.2 : 1)]; // no equipment bonus
  return mkPlan('nelsonTouch', [f, h3, h5], mults, 1.05, RATE.nelson(f, h3, h5));
}

function matchNagato(f, fleet, ctx) {
  if (!NAGATO_K2_IDS.has(f.masterId) || ctx.formationId !== 4) return null;
  const s2 = fleet[1];
  if (!alive(s2) || !BB_STYPES.has(s2.stype) || dmg(s2) > 2) return null;
  let m12 = 1.4, m3 = 1.2;
  if (NAGATO_K2_IDS.has(s2.masterId)) { m12 = 1.4 * 1.2; m3 = 1.2 * 1.4; }            // 1.68 / 1.68
  else if (f.masterId === 541 && s2.masterId === 276) { m12 = 1.4 * 1.15; m3 = 1.2 * 1.35; } // 1.61 / 1.62
  else if (f.masterId === 541 && s2.masterId === 576) { m12 = 1.4 * 1.1; m3 = 1.2 * 1.25; }  // 1.54 / 1.50
  // 陸奥改二 + Nelson / 長門改二 + 長門改(275): ordinary BB (zh / 三站未给出 -> 推断)
  const ef = touchEquipMult(f), e2 = touchEquipMult(s2);
  return mkPlan('nagatoTouch', [f, f, s2], [m12 * ef, m12 * ef, m3 * e2], 1.0, RATE.big7pair(f, s2));
}

function matchColorado(f, fleet, ctx) {
  if (!COLORADO_IDS.has(f.masterId) || ctx.formationId !== 4) return null;
  const s2 = fleet[1], s3 = fleet[2];
  for (const s of [s2, s3]) if (!alive(s) || !BB_STYPES.has(s.stype) || dmg(s) > 2) return null;
  const m = [1.5, 1.3 * (BIG7_COLORADO_BONUS_IDS.has(s2.masterId) ? 1.15 : 1), 1.3 * (BIG7_COLORADO_BONUS_IDS.has(s3.masterId) ? 1.17 : 1)];
  const atk = [f, s2, s3];
  const mults = m.map((x, k) => x * touchEquipMult(atk[k], { sgLate: true }));
  // Trigger rate: 三站未给出 (en: Lv99 x3 ~52-60%; jp: SG(後期型) 456 on ships 1-3 +5%) -> placeholder formula (推断).
  const has456 = atk.some((s) => (s.equips || []).some((e) => e && e.id === 456));
  const rate = Math.floor(0.5 * (sq(f.lv) + sq(s2.lv) + sq(s3.lv)) + 0.6 * (sq(f.luck) + sq(s2.luck) + sq(s3.luck)) + 30) + (has456 ? 5 : 0);
  return mkPlan('coloradoTouch', atk, mults, 1.0, rate);
}

function yamato3PairKind(a, b) {
  const x = a.masterId, y = b.masterId;
  const pair = (p, q) => (x === p && y === q) || (x === q && y === p);
  const pairIn = (P, Q) => (P.has(x) && Q.has(y)) || (P.has(y) && Q.has(x));
  if (x === 546 && NAGATO_K2_IDS.has(y)) return 'musashiNagato'; // fixed order: 武蔵改二 2nd, 長門型改二 3rd
  if (pair(541, 573)) return 'nagato';
  if (pair(553, 554)) return 'ise';
  if (pair(411, 412) || pair(592, 694) || pair(1496, 918) || pair(364, 733) || pair(576, 577) || pair(446, 447)
    || pair(697, 659) || pair(364, 576)) return 'other';
  if (pairIn(new Set([591]), new Set([592, 593, 954, 694]))) return 'other';
  if (pairIn(RICHELIEU_IDS, new Set([JEAN_BART_ID]))) return 'other';
  return null;
}
const YAMATO3_BASE = { musashiNagato: [1.65, 1.8, 1.65], nagato: [1.65, 1.65, 1.65], ise: [1.65, 1.575, 1.65], other: [1.5, 1.5, 1.65] };

function matchYamato3(f, fleet, ctx) {
  if (!YAMATO_K2_FLAG_IDS.has(f.masterId) || ctx.formationId !== 4) return null;
  const s2 = fleet[1], s3 = fleet[2];
  if (!alive(s2) || !alive(s3) || dmg(s2) > 1 || dmg(s3) > 1) return null;
  const kind = yamato3PairKind(s2, s3);
  if (!kind) return null;
  const atk = [f, s2, s3];
  // 二重測距儀系 x1.1 only for shots 1-2 (jp: 3rd ship's equipment does not get it)
  const mults = YAMATO3_BASE[kind].map((x, k) => x * touchEquipMult(atk[k], { duplex: k < 2 }));
  // Trigger rate: 三站未给出 (en: > 70%, surface radar +8~10% per ship) -> 2-ship en formula over 3 ships, A = 0, clamp 100 (推断).
  const B = atk.filter(hasAcc8Radar).length;
  const rate = Math.min(100, Math.floor(sq(f.lv) + sq(s2.lv) + sq(s3.lv) + 1.25 * (sq(f.luck) + sq(s2.luck) + sq(s3.luck)) + 10 * B + 33));
  return mkPlan('yamato3Touch', atk, mults, 1.0, rate);
}

function matchYamato2(f, fleet, ctx) {
  if (!YAMATO_K2_IDS.has(f.masterId) || ctx.formationId !== 4) return null;
  const s2 = fleet[1];
  if (!alive(s2) || dmg(s2) > 1) return null;
  const ok = YAMATO_K2_FLAG_IDS.has(f.masterId) ? YAMATO2_PARTNER_OF_YAMATO.has(s2.masterId) : YAMATO_K2_FLAG_IDS.has(s2.masterId);
  if (!ok) return null;
  let mF = 1.4, m2 = 1.55;
  if (YAMATO_K2_IDS.has(s2.masterId)) {
    mF *= 1.1;                                    // 1.54
    m2 *= s2.masterId === 916 ? 1.25 : 1.2;       // 1.9375 / 1.86
  }
  const ef = touchEquipMult(f, { duplex: true }), e2 = touchEquipMult(s2, { duplex: true });
  const A = s2.masterId === 546 ? 7 : YAMATO_K2_FLAG_IDS.has(s2.masterId) ? 4 : 0;
  const B = [f, s2].filter(hasAcc8Radar).length;
  return mkPlan('yamato2Touch', [f, f, s2], [mF * ef, mF * ef, m2 * e2], 1.0, RATE.yamato2(f, s2, A, B));
}

function matchRichelieu(f, fleet, ctx) {
  if (ctx.formationId !== 2) return null;
  const s2 = fleet[1];
  if (!alive(s2) || dmg(s2) > 2) return null;
  const fR = RICHELIEU_IDS.has(f.masterId), fJ = f.masterId === JEAN_BART_ID;
  if (!((fR && s2.masterId === JEAN_BART_ID) || (fJ && RICHELIEU_IDS.has(s2.masterId)))) return null;
  const m12 = fR ? 1.30 : 1.24; // zh writes 1.24 x 1.05 for the Richelieu flagship; en 1.30 adopted
  const ef = touchEquipMult(f), e2 = touchEquipMult(s2);
  // en: rate "probably" the Nagato formula (38cm四連装砲改deux count may matter; unconfirmed)
  return mkPlan('richelieuTouch', [f, f, s2], [m12 * ef, m12 * ef, 1.24 * e2], 1.0, RATE.big7pair(f, s2));
}

function matchQE(f, fleet, ctx) {
  if (ctx.formationId !== 4) return null;
  const s2 = fleet[1];
  if (!alive(s2) || dmg(s2) > 2) return null;
  const ok = (f.masterId === WARSPITE_KAI_ID && s2.masterId === VALIANT_KAI_ID) || (f.masterId === VALIANT_KAI_ID && s2.masterId === WARSPITE_KAI_ID);
  if (!ok) return null;
  const m12 = f.masterId === WARSPITE_KAI_ID ? 1.24 : 1.20;
  const ef = touchEquipMult(f), e2 = touchEquipMult(s2);
  return mkPlan('qeTouch', [f, f, s2], [m12 * ef, m12 * ef, 1.24 * e2], 1.0, RATE.big7pair(f, s2)); // rate: en "probably" Nagato
}

// Ordered per flagship: Yamato 3-ship before 2-ship (zh/jp), every other flagship maps to a single touch.
const FLAGSHIP_TOUCHES = [matchYamato3, matchYamato2, matchNelson, matchNagato, matchColorado, matchRichelieu, matchQE];

// ctx = { formationId, engagementId, phase: 'day'|'night', isNightStart, state }
// Returns the triggered plan (and marks state.touchUsed) or null. Each eligible touch is rolled with its own random number.
function rollFlagshipTouch(allyFleet, enemyFleet, ctx) {
  const state = ctx.state;
  if (!state || state.touchUsed) return null;
  const f = allyFleet[0];
  if (!alive(f) || f.isEnemy || dmg(f) > 1) return null;
  if (!fleetHasSixSurface(allyFleet)) return null;
  if (!enemyFleet.length || enemyFleet.every(isPtImp)) return null;
  if (!enemyHasSurface(enemyFleet)) return null;
  for (const match of FLAGSHIP_TOUCHES) {
    const p = match(f, allyFleet, ctx);
    if (!p) continue;
    if (!ammoGateOk(p.kind, p.participants.filter((s) => p.kind !== 'nelsonTouch'), ctx.phase, ctx.isNightStart)) continue;
    if (Math.random() < p.rate / 100) {
      state.touchUsed = true;
      state.touchKind = p.kind; // statistics only (sortie.js), no RNG use
      return p;
    }
  }
  return null;
}

function kongouRate(f, s2) {
  const [Arad, Bsl] = KONGOU_AB[f.masterId];
  const fe = (f.equips || []).filter(Boolean);
  const A = fe.some((e) => isRadarEq(e) && LOS8_RADAR_IDS.has(e.id)) ? Arad : 0;
  const B = fe.some((e) => e.id === SEARCHLIGHT_96_150_ID) ? Bsl : 0;
  return RATE.kongou(f, s2, A, B);
}

// Kongou-class K2C "僚艦夜戦突撃" (night only, flagship turn, 3 per sortie, 1 per battle): pre-cap
// flagship 2.6 / 2nd 2.7 (2026-04-23) x engagement (T+ 1.25 / T- 0.8 / else 1.0) x 35.6cm改四/改三丙 (1: 1.11, 2+: 1.15).
function rollKongouTouch(allyFleet, enemyFleet, ctx) {
  const state = ctx.state;
  if (!state || state.kongouUses >= 3 || ctx.phase !== 'night') return null;
  if (ctx.formationId !== 1 && ctx.formationId !== 4) return null;
  const f = allyFleet[0], s2 = allyFleet[1];
  const partners = f && KONGOU_PARTNERS[f.masterId];
  if (!partners || !alive(f) || f.isEnemy || dmg(f) > 2 || !alive(s2) || dmg(s2) > 2 || !partners.has(s2.masterId)) return null;
  if (allyFleet.filter((s) => alive(s) && !isSubShip(s)).length < 5) return null;
  if (!enemyHasSurface(enemyFleet)) return null;
  const rate = kongouRate(f, s2);
  const p = mkPlan('kongouTouch', [f, s2], [], 1.35, rate); // accuracy: en x1.35~1.4 -> 1.35
  if (!ammoGateOk(p.kind, p.participants, 'night', ctx.isNightStart)) return null;
  if (!(Math.random() < rate / 100)) return null;
  const eng = ctx.engagementId === 3 ? 1.25 : ctx.engagementId === 4 ? 0.8 : 1.0;
  p.mults = [2.6 * eng * kongouGunMult(f), 2.7 * eng * kongouGunMult(s2)];
  state.kongouUses++;
  state.kongouKind = p.kind; // statistics only
  return p;
}

// 伊勢改二 / 日向改二 day CI setups (needs a main gun + 2 planes-alive Zuiun-type or Suisei(634)-type; air state AS+/AS and
// not taiha are checked by the caller like normal spotting).
function getIseDayCISetup(atk) {
  if (!atk || atk.isEnemy || !ISE_K2_IDS.has(atk.masterId || 0)) return null;
  const planes = atk.planes || [];
  let z = 0, s = 0;
  (atk.equips || []).forEach((e, i) => {
    if (!e || !((planes[i] || 0) > 0)) return;
    if (ZUIUN_IDS.has(e.id)) z++;
    if (SUISEI634_IDS.has(e.id)) s++;
  });
  if (z < 2 && s < 2) return null;
  return { zuiun: z >= 2, suisei: s >= 2 };
}

// 潜水母艦 + 潜水艦隊攻撃 (opt-in: requires the 潜水艦補給物資 item -> state.subSupplies, consumed once per node it fires at).
// Flagship AS (stype 20) Lv>=30 and <= chuuha; 2nd/3rd SS(V) (4th optional); >= 2 of ships 2-4 <= shouha; echelon / line abreast.
// 2-4 all subs: ships 2 & 4 attack (a chuuha one is replaced by ship 3); otherwise ships 2 & 3.
// Each attacker fires 1 or 2 shots (en Submarine Touch「Only Lv 75+ submarines can trigger 2 strikes」): Lv<75 -> 1; Lv>=75 with a
// submarine radar (type2 51) -> always 2, without one -> 2 with 50% (推断, en "exact rate unclear yet");
// post-cap multiplier 1.2 + 0.04 sqrt(Lv) (attacker), day = torpedo power, night = FP + Torp.
// Trigger rate: 三站未给出 (en: Lv/luck dependent, ~+10% per submarine radar) -> placeholder (推断).
function rollSubFleetAttack(allyFleet, enemyFleet, ctx) {
  const state = ctx.state;
  if (!state || !(state.subSupplies > 0)) return null;
  if (ctx.formationId !== 4 && ctx.formationId !== 5) return null;
  const f = allyFleet[0];
  if (!alive(f) || f.isEnemy || f.stype !== STYPE.AS || (f.lv || 1) < 30 || dmg(f) > 2) return null;
  const s2 = allyFleet[1], s3 = allyFleet[2], s4 = allyFleet[3];
  if (!alive(s2) || !alive(s3) || !isSubShip(s2) || !isSubShip(s3)) return null;
  const has4 = alive(s4) && isSubShip(s4);
  const pool = has4 ? [s2, s3, s4] : [s2, s3];
  if (pool.filter((s) => dmg(s) <= 1).length < 2) return null;
  let attackers;
  if (has4) {
    attackers = [s2, s4];
    for (let k = 0; k < 2; k++) if (dmg(attackers[k]) >= 2 && dmg(s3) < 2) attackers[k] = s3;
    if (attackers[0] === attackers[1]) attackers = [s2, s4];
  } else attackers = [s2, s3];
  const targetsOk = enemyFleet.some((d) => alive(d) && !isSubShip(d) && (ctx.phase === 'night' || !d.isInstallation));
  if (!targetsOk) return null;
  const subRadar = (s) => (s.equips || []).some((e) => e && e.type2 === 51);
  const rate = Math.min(100, Math.floor(sq(f.lv) + sq(attackers[0].lv) + sq(attackers[1].lv) + 10 * attackers.filter(subRadar).length + 20));
  if (!(Math.random() < rate / 100)) return null;
  const seq = [];
  for (const a of attackers) {
    const n = (a.lv || 1) >= 75 ? (subRadar(a) ? 2 : (Math.random() < 0.5 ? 2 : 1)) : 1;
    for (let k = 0; k < n; k++) seq.push(a);
  }
  return mkPlan('subFleetAttack', seq, seq.map((a) => 1.2 + 0.04 * sq(a.lv || 1)), 1.0, rate);
}

// --- optimizer support: static (formation / HP / ammo independent) touch setups ---------------------------------------
// Formation each touch needs (三站 en/jp/zh, audit18 spec §5): Nelson / Richelieu 复纵 2; 長門 / Colorado / QE / 大和 梯形 4;
// Kongou-class 单纵 1 or 梯形 4. Position / ship-type / ship-id rules are the very matchers the battle uses, evaluated on
// full-HP, fully supplied copies, so the optimizer never plans a setup the simulation would reject for static reasons.
const TOUCH_FORMATIONS = {
  nelsonTouch: [2], richelieuTouch: [2],
  nagatoTouch: [4], coloradoTouch: [4], qeTouch: [4], yamato2Touch: [4], yamato3Touch: [4],
  kongouTouch: [1, 4],
};
const TOUCH_LABELS = {
  nelsonTouch: 'Nelson Touch', nagatoTouch: '長門型特殊攻击', coloradoTouch: 'Colorado特殊攻击',
  yamato3Touch: '大和型三舰特殊攻击', yamato2Touch: '大和型二舰特殊攻击', richelieuTouch: 'Richelieu特殊攻击',
  qeTouch: 'Queen Elizabeth级特殊攻击', kongouTouch: '金刚型夜战突击',
};
const TOUCH_FLAGSHIP_IDS = new Set([
  ...NELSON_IDS, ...NAGATO_K2_IDS, ...COLORADO_IDS, ...YAMATO_K2_IDS, ...RICHELIEU_IDS, JEAN_BART_ID, WARSPITE_KAI_ID, VALIANT_KAI_ID,
  ...Object.keys(KONGOU_PARTNERS).map(Number),
]);
// Battle copies carry the ex-slot item inside `equips` (cloneShipForSortie); port / planned ships keep it in `exEquip`.
// bare (§92-3, opts.ignoreEquips): the copy without any item (rates / multipliers / weights of the bare ships).
const fullCopy = (s, bare = false) => (s ? { ...s, equips: bare ? [] : (s.exEquip ? [...(s.equips || []), s.exEquip] : (s.equips || [])), ...(bare ? { exEquip: null } : {}), hp: s.maxHp || s.hp || 1, ammoPct: 100 } : s);
// §92-3 (geminireview3 §92-3): static attack power of a touch shooter, for ranking orders only. A day touch shot is the shooter's
// own day shelling chain (combat.js doDayShellAttack: FP + equipment FP + improvement + 5, the touch multiplier post-cap,
// replacing spotting), the Kongou night touch its night chain (runNightBattle: FP + Torp + equipment, multiplier pre-cap).
// Equipment = the copy's items (none under ignoreEquips); improvement / caps / armour left out (a linear proxy). A ship without
// baseFp (unit-test stubs) weighs 0.05 (day) / 0.01 (night) like every other one: the same argmax and ties as the plain sum.
const eqSum = (s, k) => (s.equips || []).reduce((a, e) => a + ((e && e[k]) || 0), 0);
// noEq (§92 A2, opts.gearOnly): the ship's own power only -- a touch-gear gain is then the gear terms of the touch (rates,
// multipliers), not an item's firepower (a radar's +1 FP would otherwise pay for the recon plane it replaces)
const shooterPower = (s, night, noEq = false) => Math.max(1, night
  ? (s.baseFp || 0) + (noEq ? 0 : eqSum(s, 'fp')) + (s.baseTorp || 0) + (noEq ? 0 : eqSum(s, 'torp'))
  : (s.baseFp || 0) + (noEq ? 0 : eqSum(s, 'fp')) + 5) / 100;
// legacy (opts.legacyValue, touchPlanV2 false / pre84): the plain sum of the multipliers (shooters ignored), as before §92-3
const shotValue = (p, legacy = false, noEq = false) => (p.mults && p.mults.length
  ? (legacy ? p.mults.reduce((a, b) => a + b, 0) : p.mults.reduce((a, m, k) => a + m * shooterPower(p.attackers[k], false, noEq), 0))
  : 0);
// Kongou-class flagship's rate-bonus preference (KONGOU_AB: A = LoS>=8 radar, B = 96式150cm): 'radar' | 'searchlight' | 'both'.
// §92-3: findTouchArrangements kept one Kongou entry per preference (金剛丙 vs 比叡丙 flagships), not one for the kind; §95-2
// (geminireview3): one per flagship (opts.kongouKey 'pref' = the §92-3 key).
const kongouPref = (id) => { const ab = KONGOU_AB[id] || [0, 0]; return ab[0] > ab[1] ? 'radar' : ab[1] > ab[0] ? 'searchlight' : 'both'; };

// All touches the given ship ORDER satisfies statically, in the battle's roll order (flagship touches first).
// Each: { kind, label, formations, rate (clamped %), value (rate x the shooter-weighted sum of shot multipliers), pref (Kongou),
// participants (§92 A2: 0-based positions of the shooters -- Nelson [0, 2, 4], the 2-ship kinds [0, 1], Colorado / 大和 3-ship
// [0, 1, 2], Kongou [0, 1]) }.
// opts.ignoreEquips (§92-3): the bare ships (Stage 2 / template: the port's snapshot gear is not the planned gear);
// opts.legacyValue: the value before §92-3 (rate x the plain sum of the multipliers; Kongou rate x 5.3);
// opts.gearOnly (§92 A2): the shooters weighed by their own power without the items' (the touch-gear gains of the optimizers).
function staticTouchSetups(order, opts = {}) {
  const bare = !!opts.ignoreEquips, legacy = !!opts.legacyValue, noEq = !!opts.gearOnly;
  const fleet = (order || []).map((s) => fullCopy(s, bare));
  const f = fleet[0];
  if (!f || f.isEnemy || !TOUCH_FLAGSHIP_IDS.has(f.masterId)) return [];
  const out = [];
  if (fleetHasSixSurface(fleet)) {
    for (const match of FLAGSHIP_TOUCHES) {
      for (const F of [2, 4]) {
        const p = match(f, fleet, { formationId: F, engagementId: 1 });
        if (!p) continue;
        const rate = Math.max(0, Math.min(100, p.rate));
        if (rate <= 0) break; // cannot trigger at these levels / luck
        out.push({ kind: p.kind, label: TOUCH_LABELS[p.kind], formations: TOUCH_FORMATIONS[p.kind], rate, value: (rate / 100) * shotValue(p, legacy, noEq), participants: p.participants.map((x) => fleet.indexOf(x)) });
        break;
      }
    }
  }
  const s2 = fleet[1];
  const partners = KONGOU_PARTNERS[f.masterId];
  if (partners && s2 && partners.has(s2.masterId) && fleet.filter((s) => s && !isSubShip(s)).length >= 5) {
    const rate = Math.max(0, Math.min(100, kongouRate(f, s2)));
    // (§92 A2 / geminireview3 §92-4: + the 35.6cm gun factor the battle applies, kongouGunMult; not in the legacy value)
    const shots = legacy ? 2.6 + 2.7 : 2.6 * kongouGunMult(f) * shooterPower(f, true, noEq) + 2.7 * kongouGunMult(s2) * shooterPower(s2, true, noEq);
    if (rate > 0) out.push({ kind: 'kongouTouch', label: TOUCH_LABELS.kongouTouch, formations: TOUCH_FORMATIONS.kongouTouch, rate, value: (rate / 100) * shots, ...(legacy ? {} : { pref: kongouPref(f.masterId) }), participants: [0, 1] });
  }
  return out;
}

// Value of an order: flagship touches are rolled in sequence (each only if the previous ones failed), as rollFlagshipTouch does.
function orderTouchValue(setups) {
  let miss = 1, v = 0;
  for (const st of setups) {
    if (st.kind === 'kongouTouch') { v += st.value; continue; }
    v += miss * st.value;
    miss *= 1 - st.rate / 100;
  }
  return v;
}

function* permutations(arr) {
  if (arr.length <= 1) { yield arr.slice(); return; }
  for (let i = 0; i < arr.length; i++) {
    const rest = arr.slice(0, i).concat(arr.slice(i + 1));
    for (const p of permutations(rest)) yield [arr[i], ...p];
  }
}

// §92-3: touch value of one ship order as findTouchArrangements ranks it (0 = no touch); opts as staticTouchSetups
// (ignoreEquips / legacyValue). For comparing two orders of the same ships (e.g. a gear-aware re-ranking).
function touchOrderValue(ships, opts = {}) {
  const setups = staticTouchSetups(ships, opts);
  return setups.length ? orderTouchValue(setups) : 0;
}

// §92 A2 (geminireview3 §92-2 / §92-4): the static touch value of a planned order (ships with their gear; opts as
// staticTouchSetups) -- kind null: the whole order (orderTouchValue), else that kind's own value (0 when the order does not
// allow it). The optimizers' touch-gear gain = touchValueOf(order with the item, kind) - touchValueOf(order, kind): engine-driven
// (AP / surface radar / 二重 / SG後期 multipliers, the rate terms of the Kongou / Colorado / 大和 touches, the 35.6cm factor),
// no item tables in the optimizer.
function touchValueOf(order, kind = null, opts = {}) {
  const setups = staticTouchSetups(order, opts);
  if (!kind) return setups.length ? orderTouchValue(setups) : 0;
  const st = setups.find((x) => x.kind === kind);
  return st ? st.value : 0;
}
// §92 A2: can this ship lead a ship special attack (the flagship ids of every touch)
const isTouchFlagship = (s) => !!s && TOUCH_FLAGSHIP_IDS.has(s.masterId);

// Reorderings of `ships` (same ships, new turn order) that enable a touch: one entry per primary touch kind, best first:
// { kind, key, label, formations, rate, value, setups, ships (new order), order (old indices), displacement }.
// opts.flagshipTypes restricts the flagship stype; opts.flagPred(ship) is an extra flagship predicate (Wave 26 requireFlagShip);
// opts.keepFlagship forbids changing the flagship; opts.lockOrder only evaluates the given order (displacement 0).
// Among orders of equal value the one closest to the input order (sum of |position change|) wins.
// §92-3 (geminireview3 §92-3): the value weighs each shot by its shooter's power (shooterPower: Nelson's #3 / #5, the 2nd /
// 3rd ships of the other touches), Kongou-class entries are kept per flagship (§95-2, geminireview3: key 'kongouTouch:<flagship
// masterId>' -- 金剛丙 [30, 10] and 榛名乙 [15, 0] / 丙 [20, 0] flagships all listed; one preference key lost the 金剛丙 flagship
// whenever 2.6 x 榛名 + 2.7 x 金剛 outweighed the reverse order; opts.kongouKey 'pref' = the §92-3 key 'kongouTouch:radar' /
// ':searchlight' / ':both'), opts.ignoreEquips ranks the bare ships (Stage 2 / template: the port's snapshot gear is not the
// planned gear), opts.legacyValue = the value and the one-entry-per-kind key before §92-3.
function findTouchArrangements(ships, opts = {}) {
  const list = (ships || []).filter(Boolean);
  if (list.length < 2 || !list.some((s) => TOUCH_FLAGSHIP_IDS.has(s.masterId))) return [];
  const flagTypes = (opts.flagshipTypes || []).map(Number);
  const legacy = !!opts.legacyValue;
  const kongouKeyOf = opts.kongouKey === 'pref' ? (st) => st.pref : (st, f) => f.masterId;
  const sopts = { ignoreEquips: !!opts.ignoreEquips, legacyValue: legacy };
  const best = new Map();
  for (let fi = 0; fi < list.length; fi++) {
    const f = list[fi];
    if (!TOUCH_FLAGSHIP_IDS.has(f.masterId)) continue;
    if ((opts.keepFlagship || opts.lockOrder) && fi !== 0) continue;
    if (flagTypes.length && !flagTypes.includes(f.stype)) continue;
    if (typeof opts.flagPred === 'function' && !opts.flagPred(f)) continue;
    const rest = list.filter((_, i) => i !== fi);
    for (const perm of (opts.lockOrder ? [rest] : permutations(rest))) {
      const order = [f, ...perm];
      const setups = staticTouchSetups(order, sopts);
      if (!setups.length) continue;
      const value = orderTouchValue(setups);
      const disp = order.reduce((a, s, i) => a + Math.abs(list.indexOf(s) - i), 0);
      const key = !legacy && setups[0].kind === 'kongouTouch' ? `kongouTouch:${kongouKeyOf(setups[0], f)}` : setups[0].kind;
      const cur = best.get(key);
      if (!cur || value > cur.value + 1e-9 || (Math.abs(value - cur.value) <= 1e-9 && disp < cur.displacement)) {
        best.set(key, { ...setups[0], ...(legacy ? {} : { key }), value, setups, ships: order, order: order.map((s) => list.indexOf(s)), displacement: disp });
      }
    }
  }
  return [...best.values()].sort((a, b) => b.value - a.value || a.displacement - b.displacement);
}

// The touch a planned fleet order + formation plan gets (null = none). bossOk: the boss formation allows it; routeOk: an
// en-route formation allows it too, so the once-per-sortie touch may be spent before the boss (Kongou: 3 per sortie, n/a).
// §92-1 (geminireview3 §92-1, fields only added): defaultOk = the default formation allows it (the whole-route plan);
// activeNodes = the non-boss nodes whose own formation allows it, sorted ([] for Kongou); enRouteOnly = a deliberate en-route
// plan (no default, >= 1 such node, the boss does not allow it or there is no boss) -- the "hotspot" plan of the optimizers.
function describeTouchPlan(ships, plan = {}) {
  const setups = staticTouchSetups(ships);
  if (!setups.length) return null;
  const defaultFormation = plan.defaultFormation || 1;
  const nodeFormations = plan.nodeFormations || {};
  const bossForm = (plan.bossNode && nodeFormations[plan.bossNode]) || defaultFormation;
  const okAt = (st, F) => st.formations.includes(F);
  const main = setups.find((st) => okAt(st, bossForm)) || setups[0];
  const routeForms = [defaultFormation, ...Object.entries(nodeFormations).filter(([n]) => n !== plan.bossNode).map(([, F]) => F)];
  const bossOk = plan.bossNode ? okAt(main, bossForm) : null; // null: the map has no boss battle (e.g. 1-6)
  const defaultOk = okAt(main, defaultFormation);
  const activeNodes = main.kind === 'kongouTouch' ? []
    : Object.entries(nodeFormations).filter(([n, F]) => n !== plan.bossNode && okAt(main, F)).map(([n]) => n).sort();
  return {
    kind: main.kind,
    label: main.label,
    formations: main.formations.slice(),
    rate: main.rate,
    bossFormation: plan.bossNode ? bossForm : null,
    bossOk,
    routeOk: main.kind !== 'kongouTouch' && routeForms.some((F) => okAt(main, F)),
    defaultOk,
    activeNodes,
    enRouteOnly: !defaultOk && activeNodes.length > 0 && bossOk !== true,
    all: setups.map((st) => ({ kind: st.kind, label: st.label, formations: st.formations.slice(), rate: st.rate })),
  };
}

module.exports = {
  TOUCH_FORMATIONS,
  TOUCH_LABELS,
  staticTouchSetups,
  findTouchArrangements,
  touchOrderValue, // §92-3
  touchValueOf, isTouchFlagship, kongouGunMult, // §92 A2
  describeTouchPlan,
  createSortieSpecialState,
  rollFlagshipTouch,
  rollKongouTouch,
  rollSubFleetAttack,
  getIseDayCISetup,
  touchEquipMult,
  touchAmmoExtraPct,
  yamato3PairKind,
  isPtImp,
  ISE_ZUIUN_CI,
  ISE_SUISEI_CI,
  ISE_K2_IDS, ZUIUN_IDS, SUISEI634_IDS, // (§92 B: the optimizer's 伊勢型改二 cut-in kit -- read-only, the engine's own lists)
  TOUCH_RATE: RATE,
  KONGOU_AB,
  KONGOU_PARTNERS,
};
