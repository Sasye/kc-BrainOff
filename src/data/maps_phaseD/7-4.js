'use strict';

// Phase D2 (group E): 7-4 昭南本土航路 / 昭南本土航线 (ヒ船団海上護衛作戦). One gauge (5 flagship kills, monthly reset).
// Sources (saved copies 2026-11-30; spec %TEMP%\kcw\roadmap\mapspec\7-4.md):
//   ww = https://wikiwiki.jp/kancolle/%E5%8D%97%E8%A5%BF%E6%B5%B7%E5%9F%9F/7-4 (ルート分岐法則更新日 2025/03/17: the J rule was
//        rewritten from x.com/sukumo_inaudu/status/1892965026186817717) — primary
//   en = https://en.kancollewiki.net/World_7/7-4 (ship bonuses, LBAS notes)
//   zh = https://zh.kcwiki.cn/wiki/南西海域/7-4 (routing by NGA 梦美 pid=577131071)
//   KC3Kai edges.json "World 7-4" (MIT): 23 edges, incl. H>K (H is NOT a dead end) and K>P (never observed: ww 「K→Pへ進む
//   編成は2023/02/07現在確認されていない」, en "Nothing routes to P" -> K always goes to M).
// Edges: START->A|C (all three wikis branch at the sortie point; KC3 has A->C instead: A is an empty pass-through, same sim),
//   A->B, B->E, C->D|E, D->F, E->G|J, F->H|J (能動分岐), G->I|L, H->K, J->K|L|P, K->M, L->P, M->N|O|P.
// Node types: B/C/G/K pure-sub battles (engine isPureSub 8%/0), D/E/M air raids (engine default cost; no site states it),
//   F empty active branch, H carrier task force, J/L sub + surface battles (normal cost, ww *20), I/N empty dead ends,
//   O resource dead end, P boss (ヒ船団棲姫, a CVL).
// Terms (ww): 戦艦 (without 級) = BB + FBB, 航空戦艦 = BBV, 正規空母 = CV + CVB, 潜水艦 = SS + SSV, 軽巡級 = CL + CT + CLT
//   (CT counts since 2022/11/13, ww *2), 重巡級 = CA + CAV, (低速)戦艦 = stype BB, 揚陸 = LHA, dd = DD + DE.
//   あきつ丸 = the named ship only (161/166), not every LHA (ww wording; en/zh say LHA in the start clause).
//   大鷹型 = 大鷹 / 雲鷹 / 神鷹 (+改 / 改二) by masterId; 春日丸 / 八幡丸 (春日丸級) excluded (ww *32 「他の護衛空母は不可」).
// LoS: Cn 4, thresholds at HQ 120 (ww: 「120未満の場合は+1以上の余裕を持つと安全域」; zh suspects the HQ coefficient of this
//   map is 0.35 instead of 0.4 — not modelled, the standard formula is used).
// KCNav calibration 2026-12-01 (LoS Cn4 histograms; data/kcnav/7-4.json):
//   M, HQ 120, 2025-03-17~2026-11-30 (n=390767): 0/757 pass below 45, 34% at 45.x, 69% at 46.x, 6472/6472 at 47.x -> ww 45 / 47
//     confirmed. HQ <= 110 (n=5399): fails up to 47.9 (vs 47.0 at HQ 120) = the threshold looks 0.5~0.9 higher, which fits both
//     ceil(0.4 * HQ) (<= 0.8) and a 0.35 coefficient (0.05 * (120 - HQ)); HQ <= 95 has 43 battles -> the 0.35 question stays open.
//   J via E with a 軽巡 (L candidates), HQ 120 (n=49202): 0/8 below 33, 3/4 at 34-35, 100% from 37 -> ww 33 / 37 consistent
//     (few fleets in the band).
//   G, 2022-12-01~2026-11-30 (only 44 battles): fails up to 38.x, passes from 38.x (1/3), 100% from 41 -> en's > 40 kept "?".

const { fleetCounts, prob, routeCtx, LANDING_CRAFT_RESOURCE_IDS } = require('../routeKit');
const { withKcnav } = require('./_kcnav');
const { STYPE } = require('../../engine/constants');

const SRC_WW = 'https://wikiwiki.jp/kancolle/%E5%8D%97%E8%A5%BF%E6%B5%B7%E5%9F%9F/7-4';

// F: 能動分岐 (ww 「F：能動分岐」, en / zh). Both options continue to K -> M (KC3 H>K). Fixed default J (D1 / design E1);
// --route-choice F=H compares the carrier-task-force detour.
const CHOICES = { F: { options: ['H', 'J'], default: 'J', optimize: false } };
const ROUTE_SHIPS = ['大鷹型', 'あきつ丸'];

function route(cur, fleet, hq, calcLoS, ctx) {
  const c = fleetCounts(fleet);
  const v = routeCtx(ctx, CHOICES);
  const ak = c.count('あきつ丸');
  const tai = c.count('大鷹型');
  const dd = c.DD + c.DE;
  switch (cur) {
    case 'START':
      if (c.BB + c.FBB >= 1 || c.CVBig >= 1 || c.SSAll >= 1) return 'C';   // 戦艦、正規空母、潜水艦の何れかを含むとC
      if (c.CAAll >= 2) return 'C';
      if (c.CL + c.CT + c.CLT >= 2) return 'C';
      // ww 「あきつ丸 かつ 海防艦2隻 に加え 駆逐艦または海防艦1隻でA」, checked before the (航戦+軽母+あきつ丸)>=3 rule
      // (en: generic LHA and the sum rule first -> あきつ丸 + 2 CVL + 2 DE + DD goes C; ww order kept)
      if (ak >= 1 && c.DE >= 2 && dd >= 3) return 'A';
      if (c.BBV + c.CVL + ak >= 3) return 'C';
      if (dd >= 3) return 'A';
      if (c.DE >= 2) return 'A';
      return 'C';
    case 'A': return 'B';
    case 'B': return 'E';
    case 'C':
      if (c.BB + c.FBB >= 1 || c.CVBig >= 1 || c.SSAll >= 1 || c.CVL + ak >= 3) return 'D';
      // en + zh: 航空戦艦3隻以上でD (`if (c.BBV >= 3) return 'D'`). ww's lists decide those fleets (e.g. 海防3 -> E) and no KCNav
      // data supports the en / zh rule -> ww (Phase D review data policy 2).
      if (dd >= 4 || (c.CT >= 1 && dd >= 3) || c.DE >= 3 || (c.fastPlus && c.DD >= 2)) return 'E';
      return 'D';
    case 'D': return 'F';
    case 'E':
      // ww 「海防4隻に加え(補給、揚陸)から1隻と(大鷹型、補給、揚陸、駆逐、海防)から1隻の6隻編成でG」 (= zh; en's variant differs)
      if (c.n === 6 && c.DE >= 4 && c.AO + c.LHA >= 1 && c.DE + c.AO + c.LHA + c.DD + tai === 6) return 'G';
      return 'J';
    case 'F': return v.choice('F');
    case 'G':
      // ww 「索敵スコア??未満でI / ??以上??未満で? / ??以上でL」; en "LoS > 40 (Cn 4)"; zh 「索敌不足去I」 -> 40 "?" (en)
      return calcLoS(fleet, hq, 4) > 40 ? 'L' : 'I';
    case 'H': return 'K';                                                   // KC3 edge H>K (the only edge leaving H)
    case 'J': {
      // ww / en / zh: arriving from D (i.e. via F) -> K. Without history, recompute the deterministic START / C branches.
      // (START and C are deterministic and draw no random numbers)
      const viaD = v.visited.length ? v.visited.includes('D') : (route('START', fleet, hq, calcLoS) === 'C' && route('C', fleet, hq, calcLoS) === 'D');
      if (viaD) return 'K';
      const los = calcLoS(fleet, hq, 4);
      if (los < 33) return 'K';
      // 33 <= LoS < 37: 「KまたはLのランダム」 without a ratio -> uniform 50% (one draw); >= 37: the L check always applies
      const lCand = los >= 37 ? true : prob(0.5, true, false);
      if (!lCand) return 'K';
      // ww 2025/03/17 L conditions (any one -> L):
      let toL;
      if (c.n - (tai + c.CT + c.DD + c.DE) > 0) toL = true;                 // 大鷹型、練巡、駆逐、海防以外を含む
      else if (c.n === 6) toL = c.DE !== 6;                                 // 6隻編成: 海防艦以外を含む
      else if (c.DE === 3) toL = (c.CT >= 1 && tai + c.DD === 0) || c.DD >= 2 || tai >= 2;
      else if (c.DE <= 2) toL = !(c.n === 3 && c.DD === 1 && c.DE === 2);   // 駆逐1海防2の3隻編成以外
      else toL = false;                                                     // DE 4~5 in a <= 5-ship {大鷹型, CT, DD, DE} fleet
      if (toL) return 'L';
      // 「索敵スコアが37以上でP」. ww leaves the random-L case without L conditions at LoS < 37 undefined -> K (open question).
      // en / zh restrict P to exactly 5 ships (CT>=1, DE>=3, 大鷹型+CT+DD+DE=5); ww's newer rule (2025-03, sourced) is used.
      return los >= 37 ? 'P' : 'K';
    }
    case 'K': return 'M';                                                   // K>P exists in KC3 but no fleet has been seen taking it
    case 'L': return 'P';
    case 'M': {
      const los = calcLoS(fleet, hq, 4);
      if (los < 45) return 'N';
      // ww O conditions. en adds 潜水艦を含むとO (`|| c.SSAll >= 1`); not in ww's list, no KCNav support -> ww (data policy 2).
      // (An SS-only fleet still goes O through dd <= 1.)
      const toO = c.BB >= 1 || c.CVBig >= 1 || c.FBB >= 2 || c.BBV >= 2 || c.CVL + ak >= 2
        || c.FBB + c.BBV + c.CVL + ak >= 3 || dd <= 1;
      // ww: the 45~47 random band applies only to O-eligible fleets (zh: 50% N for every fleet; en ambiguous) -> ww. Inside the
      // band KCNav (HQ 120, n=648 at 45.x~46.x) gives O 34% at 45.x and 69% at 46.x -> 1/3 / 2/3 staircase (as 5-4 / 5-5) instead
      // of a flat 50%.
      if (toO) return los >= 47 ? 'O' : prob((Math.floor(los) - 44) / 3, 'O', 'N');
      return 'P';
    }
    default: return null;
  }
}

const D_SRC = `${SRC_WW} Dマス（空襲戦 深海任務部隊 艦載機群）`;
const E_SRC = `${SRC_WW} Eマス（空襲戦 深海任務部隊 艦載機群）`;
const J_SRC = `${SRC_WW} Jマス（深海任務部隊 特殊任務部隊）`;
const M_SRC = `${SRC_WW} Mマス（空襲戦 深海任務部隊 艦載機群）`;
const P_SRC = `${SRC_WW} Pマス（ボス 深海 ヒ船団棲姫船団）`;
// HQ and gauge phase (design_D risk 6): ww 「司令部Lvによってステータスの異なる個体が出現し、司令部Lv120では強個体固定」 and
// 「司令部LV120の場合、最終形態時ではJマスはパターン4固定、E(空襲)マスとボスマスはパターン6固定」. The wikis give no lower cut-off.
// KCNav enemycomps 2026-06-01~11-30, split by HQ (<= 100 / 101~110 / 111~119 / 120) and gauge phase (pre = cleared=0 &
// minGaugeLevel=2, final = cleared=0 & maxGaugeLevel=1; post checked at HQ 120 for P / J = the pre shares):
//   * the strong patterns never appear at HQ <= 110 (e.g. M 101~110 n=558, J 1129, E 597, D 589, B 951, C 836, K 796, L 619)
//     -> hard minHq 111; the weak / low-HQ patterns never appear at HQ 120 (n = 2159 ~ 24637 per node) -> hard maxHq 119;
//     HQ 111~119 shows both. Four KCNav-only patterns occur only at HQ <= 100 (E, J, P x2) -> extraComps with maxHq 100.
//   * final form (last kill): D / E / J / M / P have HQ-specific final comps -- D: HQ <= 110 a KCNav-only ヌ級改 x3 + ロ級後期型e
//     pattern, HQ 120 P5 (1778); E: HQ <= 110 P3 (1622 escorts), 111~119 P3 66.9 / P6 33.1 (n=121), HQ 120 P6; J: HQ <= 110 P3,
//     111~115 P3 88.4 / P4 11.6 (n=69), 116~119 P3 34.8 / P4 65.2 (n=46; Wave 33e split), HQ 120 P4; M / P: 2061 below HQ 111, 2062 at HQ 120. D P5 / E P3 / E P6 never appear before
//     the final kill (pre n = 25k / 4.4k) -> phases ['final']. With the HQ bounds this makes ww's 「HQ120 最終形態 E=P6 / J=P4」
//     and 「HQ120 強個体固定」 the default (no opt-in fields any more; --assume-hq-sub has nothing to add on 7-4).
// Draw weights: weightByHq bands (withKcnav `wh`; per-phase overrides inside a band where a comp is drawn in pre and final with
// different shares, J P3 / P4). Bands with fewer than 100 battles are merged with the next one (D / M / P / K / L <= 110);
// HQ 111~119 final pools of D / M (n = 0 / 0) are equal-weight (P final: split at 115, see below). The base weight (all-HQ cleared=0 share) is display only.
// Enemy air (KCNav airpower): P final ヒ船団棲姫-壊(A) 2061 comp AS 240 / AS+ 480 = enemy air 160 (en / zh 160; ww 154; KC3 142).
// Kills left (Wave 33e; data/kcnav/7-4.json enemycompsGaugeLevel, 52 queries 2026-12-01, same window, cleared=0 &
// minGaugeLevel = maxGaugeLevel = k for k = 5..2; the per-level counts add up exactly to the pooled pre counts everywhere):
//   * HQ 120 (the band with the samples; B C D E J K L M P): no level effect. Largest adjacent two-proportion |z| 1.97 (K); every
//     node merges into one range except J, where level 5 (n=20888) vs 4~2 (n=3749) is P2 95.6 / 94.4, P4 4.4 / 5.6 % (|z| 3.2 against
//     the other levels, 2.9 against the pooled share; 1.2 points) -- not applied (negligible, and J's comps carry weightByHq).
//     Boss P 5/4/3/2 n=616/621/518/404, P2 46.3/41.9/43.8/45.5 % (max adjacent |z| 1.56).
//   * HQ 111~119 (P, J): P flat (n=433, |z| <= 1.86). J P1 / P2 (weak / strong リ級 escort) vary by level (5: 57 / 39 %, 4~3: 49 / 48,
//     2: 68 / 28; |z| up to 4.6), but this is the HQ mix inside the band, not the gauge: split at 115 the levels agree (HQ 111~115:
//     level 5 P1 74.0 % n=1665 vs level 2 76.5 % n=298; 116~119: 28.7 % n=959 vs 13.0 % n=46) and level 2's sub-band mix (87 % at
//     111~115) predicts P1 67.8 % (observed 68.0). So the HQ bands are real (hard HQ bounds, different comps per band) and gauge-level
//     weights are not -> no weightByGaugeLeft on 7-4 (weightByHq kept, default pools unchanged); --gauge-left N only selects the phase.
//     Follow-up (user-approved): inside 111~119 the strong-individual share rises steeply with HQ, so J's band is split at 115
//     (pre n=2251 / 1280: P2 21.6 / 69.5 %; final n=69 / 46: P4 11.6 / 65.2 %; see J below). Second follow-up (user-approved): the same split for every banded node -- KCNav 111~115 queries
//     (116~119 = the 111~119 data minus them), all with |z| >= 3 and n >= 25 per sub-band -> split everywhere (n 111~115 / 116~119, max |z|):
//     B 539 / 544 (7.7), C 2817 / 1394 (11.8), K 2725 / 1349 (8.4), L 411 / 431 (12.7), D pre 1913 / 1003 (15.2), E pre 373 / 301 (7.6),
//     E final 74 / 47 (7.7), M pre 1855 / 985 (16.5), P pre 228 / 205 (7.4), P final 27 / 27 (5.7); D / M final have no 111~119 battles
//     (equal weights kept). The weak patterns lose ground and the strong ones gain from 111~115 to 116~119 everywhere (e.g. L P3 24.6 ->
//     68.2 %, M P4 12.5 -> 39.3 %, P final 2062 7.4 -> 85.2 %); every comp appears in both sub-bands, so no hard bound moves (strong
//     >= 111 / weak <= 119 stay). The KCNav-only extras get the 115 band too (same value; never drawn there).
const KC_HQ = 'KCNav 2026-06-01~11-30 按 HQ × 血条阶段分样';

module.exports = {
  baseMapId: '7-4',
  maelstrom: {},
  extraComps: {
    '7-4': {
      // KCNav-only patterns (not on the wikis), with their HQ / phase evidence
      D: [{ ships: [1777, 1777, 1777, 1591, 1622, 1622], formation: 3, formations: [3], weight: 3, maxHq: 119, phases: ['final'], weightByHq: [{ maxHq: 110, weight: 1 }, { maxHq: 115, weight: 1 }, { maxHq: 119, weight: 1 }, { maxHq: 120, weight: 1 }], source: `${D_SRC} KCNav 追加（ヌ級改×3、ツ級、ロ級後期型elite×2；wiki 未記載）低 HQ 的最終形態：HQ<=110 最終形態 30/30，HQ120 0/257（HQ120 为 P5）；${KC_HQ}` }],
      E: [{ ships: [1777, 1591, 1575, 1575, 1575, 1575], formation: 3, formations: [3], weight: 4.8, maxHq: 100, phases: ['pre', 'post'], weightByHq: [{ maxHq: 100, weight: 19.5 }, { maxHq: 110, weight: 19.5 }, { maxHq: 115, weight: 19.5 }, { maxHq: 119, weight: 19.5 }, { maxHq: 120, weight: 19.5 }], source: `${E_SRC} KCNav 追加（ヌ級改、ツ級、イ級後期型×4；wiki 未記載）HQ<=100 前段 n=113 中 19.5%，HQ 101~110 0/597；${KC_HQ}` }],
      J: [{ ships: [1527, 1572, 1532, 1532], formation: 4, formations: [4, 5], weight: 2.2, maxHq: 100, phases: ['pre', 'post'], weightByHq: [{ maxHq: 100, weight: 20.2 }, { maxHq: 110, weight: 20.2 }, { maxHq: 115, weight: 20.2 }, { maxHq: 119, weight: 20.2 }, { maxHq: 120, weight: 20.2 }], source: `${J_SRC} KCNav 追加（リ級fs、ソ級fs、ヨ級×2；wiki 未記載）HQ<=100 前段 n=173 中 20.2%（梯形71/単横29），HQ 101~110 0/1129；${KC_HQ}` }],
      P: [
        { ships: [2059, 1591, 1575, 1575, 1532, 1532], formation: 3, formations: [3], weight: 3.6, maxHq: 100, phases: ['pre', 'post'], weightByHq: [{ maxHq: 110, weight: 1.8 }, { maxHq: 115, weight: 1.8 }, { maxHq: 119, weight: 1.8 }, { maxHq: 120, weight: 1.8 }], source: `${P_SRC} KCNav 追加（ヒ船団棲姫(A)、ツ級、イ級後期型×2、ヨ級×2；wiki 未記載）HQ<=100 前段 n=46 中 7 场，HQ 101~110 0/341；权重取 HQ<=110 合并样本（n=387，HQ<=100 单独 n<100）；${KC_HQ}` },
        { ships: [2059, 1575, 1575, 1571, 1532, 1532], formation: 3, formations: [3], weight: 2, maxHq: 100, phases: ['pre', 'post'], weightByHq: [{ maxHq: 110, weight: 1 }, { maxHq: 115, weight: 1 }, { maxHq: 119, weight: 1 }, { maxHq: 120, weight: 1 }], source: `${P_SRC} KCNav 追加（ヒ船団棲姫(A)、イ級後期型×2、ソ級e、ヨ級×2；wiki 未記載）HQ<=100 前段 n=46 中 4 场，HQ 101~110 0/341；权重取 HQ<=110 合并样本；${KC_HQ}` },
      ],
    },
  },
  compRules: {
    '7-4': withKcnav({
      // en lists a 6th D row (1777×3, 1591, 1622×2); ww / zh have 5 -> not added as a wiki row (KCNav sees it, see extraComps).
      D: [
        ...[0, 1, 2, 3].map((idx) => ({ idx, phases: ['pre', 'post'], source: `${D_SRC} パターン${idx + 1}（KCNav：最終形態 0 场）` })),
        { idx: 4, phases: ['final'], source: `${D_SRC} パターン5（ヌ級改e 1778 旗艦）「パターン5はクリア後出現せず」；KCNav：最終形態のみ（前段 0/25k），HQ120` },
      ],
      E: [
        ...[0, 1, 3, 4].map((idx) => ({ idx, phases: ['pre', 'post'], source: `${E_SRC} パターン${idx + 1}（KCNav：最終形態 0 场）` })),
        { idx: 2, phases: ['final'], source: `${E_SRC} パターン3（ロ級後期型elite 随伴）KCNav：HQ<=119 の最終形態（前段 0/4.4k）` },
        { idx: 5, phases: ['final'], source: `${E_SRC} パターン6（ヌ級改e 1778 旗艦）「パターン6はクリア後出現せず」；「司令部Lv120の最終形態時は E=パターン6 固定」（KCNav HQ120 最終形態 426/426）` },
      ],
      // ww *39 「Jマスは最終形態時を除き、駆逐入り編成は稀にしか出現しない」, 「最終形態時はこの駆逐入り単縦陣編成固定」; zh P4
      // 「斩前/磨血5%，斩杀100%」 (KCNav HQ120 pre: P4 4.6%). The former 0.45 / 0.45 / 0.05 / 0.05 estimate is replaced by bands.
      J: [
        { idx: 0, phases: ['pre', 'post'], source: `${J_SRC} パターン1（リ級fs+ソ級）（ww「駆逐入り編成は稀」）` },
        { idx: 1, phases: ['pre', 'post'], source: `${J_SRC} パターン2（リ級fs+ソ級fs×3）` },
        { idx: 2, source: `${J_SRC} パターン3（駆逐入り単縦）；最終形態時は駆逐入り編成固定（HQ<=119）` },
        { idx: 3, source: `${J_SRC} パターン4（駆逐入り単縦）（zh「斩前/磨血5%，斩杀100%」）；「司令部Lv120の最終形態時は J=パターン4 固定」` },
      ],
      M: [
        { idx: 0, phases: ['pre', 'post'], source: `${M_SRC} パターン1 ヒ船団棲姫(A) 2059` },
        { idx: 1, phases: ['pre', 'post'], source: `${M_SRC} パターン2 ヒ船団棲姫(B) 2060` },
        { idx: 2, phases: ['pre', 'post'], source: `${M_SRC} パターン3 ヒ船団棲姫(A) 2059` },
        { idx: 3, phases: ['pre', 'post'], source: `${M_SRC} パターン4 ヒ船団棲姫(B) 2060` },
        { idx: 4, phases: ['final'], source: `${M_SRC} パターン5 最終形態 ヒ船団棲姫-壊(A) 2061` },
        { idx: 5, phases: ['final'], source: `${M_SRC} パターン6 最終形態 ヒ船団棲姫-壊(B) 2062` },
      ],
      P: [
        { idx: 0, phases: ['pre', 'post'], source: `${P_SRC} パターン1 ヒ船団棲姫(A) 2059（制空 93/140/279）；ゲージ破壊後は削り編成のみ` },
        { idx: 1, phases: ['pre', 'post'], source: `${P_SRC} パターン2 ヒ船団棲姫(B) 2060（制空 97/146/291）；ゲージ破壊後は削り編成のみ` },
        { idx: 2, phases: ['pre', 'post'], source: `${P_SRC} パターン3 ヒ船団棲姫(A) 2059；ゲージ破壊後は削り編成のみ` },
        { idx: 3, phases: ['pre', 'post'], source: `${P_SRC} パターン4 ヒ船団棲姫(B) 2060；ゲージ破壊後は削り編成のみ` },
        { idx: 4, phases: ['final'], source: `${P_SRC} パターン5 最終形態 ヒ船団棲姫-壊(A) 2061（KCNav 制空 160 / AS 240；ww 154/231/462）` },
        { idx: 5, phases: ['final'], source: `${P_SRC} パターン6 最終形態 ヒ船団棲姫-壊(B) 2062（制空 157/234/471）` },
      ],
      // L P1 (梯形 only on the wikis): KCNav 430 battles 梯形 98 / 単縦 1 / 複縦 1% (the non-梯形 ones at HQ <= 100: 10 of 45)
      L: [{ idx: 0, setFormations: [4, 1, 2], source: `${SRC_WW} Lマス パターン1（梯形；KCNav 430 战中単縦/複縦 各约 1%，集中在 HQ<=100）` }],
    }, {
      B: { n: 15073, win: '2026-06-01~11-30', w: { 0: 0.9, 1: 11.2, 2: 28, 3: 34.9, 4: 24.9 }, fw: { 0: [55, 45], 1: [62, 38], 2: [67, 33], 3: [66, 34], 4: [63, 37] }, hq: { 0: { maxHq: 119 }, 4: { minHq: 111 } },
        wh: { 0: [[100, 11], [110, 7.5], [115, 5.8], [119, 2.2], [120, 4]], 1: [[100, 22.6], [110, 25.6], [115, 24.7], [119, 15.6], [120, 9.3]], 2: [[100, 29.9], [110, 27.2], [115, 28.4], [119, 23.2], [120, 28.3]], 3: [[100, 34.8], [110, 39.7], [115, 35.4], [119, 37.1], [120, 34.5]], 4: [[100, 13.9], [110, 13.9], [115, 5.8], [119, 21.9], [120, 28]] },
        note: 'HQ 分段样本 ≤100 n=164 / 101~110 n=951 / 111~119 n=1083 / 120 n=12878；Wave 33e：111~119 按 115 分段（111~115 n=539 / 116~119 n=544）' },
      C: { n: 72966, win: '2026-06-01~11-30', w: { 0: 0.5, 1: 10.8, 2: 29.9, 3: 35.1, 4: 23.7 }, fw: { 0: [60, 40], 1: [62, 38], 2: [66, 34], 3: [67, 33], 4: [67, 33] }, hq: { 0: { maxHq: 119 }, 4: { minHq: 111 } },
        wh: { 0: [[100, 7.5], [110, 9.6], [115, 7.8], [119, 3.3], [120, 6.3]], 1: [[100, 22.6], [110, 30.3], [115, 26.1], [119, 17.2], [120, 9.7]], 2: [[100, 26.4], [110, 36.5], [115, 33.8], [119, 31.4], [120, 29.6]], 3: [[100, 41.5], [110, 23.7], [115, 26.9], [119, 31.6], [120, 35.7]], 4: [[100, 9], [110, 9], [115, 5.4], [119, 16.4], [120, 25]] },
        note: 'HQ 分段样本 ≤100 n=106 / 101~110 n=836 / 111~119 n=4211 / 120 n=67816；Wave 33e：111~119 按 115 分段（111~115 n=2817 / 116~119 n=1394）' },
      K: { n: 66379, win: '2026-06-01~11-30', w: { 0: 0.5, 1: 10.9, 2: 30, 3: 35.1, 4: 23.5 }, fw: { 0: [63, 37], 1: [60, 40], 2: [67, 33], 3: [67, 33], 4: [67, 33] }, hq: { 0: { maxHq: 119 }, 4: { minHq: 111 } },
        wh: { 0: [[110, 11.7], [115, 7.6], [119, 3.1], [120, 6.1]], 1: [[110, 28.1], [115, 24.7], [119, 15.5], [120, 9.9]], 2: [[110, 33.6], [115, 36], [119, 33.1], [120, 29.6]], 3: [[110, 26.4], [115, 26], [119, 34.7], [120, 35.6]], 4: [[110, 8.4], [115, 5.8], [119, 13.6], [120, 24.9]] },
        note: 'HQ 分段样本 ≤110 n=889（≤100 n=93 + 101~110 n=796）/ 111~119 n=4074 / 120 n=61417；Wave 33e：111~119 按 115 分段（111~115 n=2725 / 116~119 n=1349）' },
      D: { n: 25959, win: '2026-06-01~11-30 cleared=0', w: { 0: 4.2, 1: 5.3, 2: 40.1, 3: 49.3, 4: 1 }, hq: { 0: { maxHq: 119 }, 1: { maxHq: 119 }, 2: { minHq: 111 }, 3: { minHq: 111 }, 4: { minHq: 111 } },
        wh: { 0: [[110, 42.9], [115, 34], [119, 14.2], [120, 27.2]], 1: [[110, 56.8], [115, 43.6], [119, 17], [120, 34.5]], 2: [[110, 17.6], [115, 9.8], [119, 32.3], [120, 44.8]], 3: [[110, 20.8], [115, 12.5], [119, 36.5], [120, 55.2]], 4: [[110, 1], [115, 1], [119, 1], [120, 1]] },
        note: '前段 HQ 分段样本 ≤110 n=666（≤100 n=77 + 101~110 n=589）/ 111~119 n=2916 / 120 n=22090；最終形態 ≤110 n=30 / 111~119 n=0 / 120 n=257；Wave 33e：111~119 按 115 分段（前段 111~115 n=1913 / 116~119 n=1003）' },
      E: { n: 5147, win: '2026-06-01~11-30 cleared=0', w: { 0: 9.7, 1: 11.1, 2: 6.2, 3: 29.9, 4: 33.7, 5: 9 }, hq: { 0: { maxHq: 119 }, 1: { maxHq: 119 }, 2: { maxHq: 119 }, 3: { minHq: 111 }, 4: { minHq: 111 }, 5: { minHq: 111 } },
        wh: { 0: [[100, 45.1], [110, 43.9], [115, 39.1], [119, 13], [120, 27.4]], 1: [[100, 35.4], [110, 56.1], [115, 36.5], [119, 19.9], [120, 29.1]], 2: [[100, 66.9], [110, 66.9], [115, 93.2], [119, 25.5], [120, 66.9]], 3: [[100, 21.4], [110, 21.4], [115, 12.6], [119, 32.2], [120, 46.8]], 4: [[100, 22.1], [110, 22.1], [115, 11.8], [119, 34.9], [120, 53.2]], 5: [[100, 33.1], [110, 33.1], [115, 6.8], [119, 74.5], [120, 33.1]] },
        note: '前段 HQ 分段样本 ≤100 n=113 / 101~110 n=597 / 111~119 n=674 / 120 n=2978；最終形態 ≤110 n=240（P3）/ 111~119 n=121（P3 66.9 / P6 33.1）/ 120 n=426（P6）；Wave 33e：111~119 按 115 分段（前段 111~115 n=373 / 116~119 n=301；最終形態 111~115 n=74 / 116~119 n=47）' },
      H: { n: 130, win: '2025-03-17~2026-11-30', w: { 0: 10, 1: 17.7, 2: 26.2, 3: 43.8 }, hq: { 2: { minHq: 111 }, 3: { minHq: 111 } }, note: 'HQ<=110（n=23）：P1 7 / P2 15 场，P3/P4 0（样本不足，不分段）' },
      J: { n: 30462, win: '2026-06-01~11-30 cleared=0', w: { 0: 10.6, 1: 81.7, 2: 1.4, 3: 6.2 }, fw: { 0: [61, 39], 1: [64, 36] }, hq: { 0: { maxHq: 119 }, 1: { minHq: 111 }, 2: { maxHq: 119 }, 3: { minHq: 111 } },
        // Wave 33e follow-up: the 111~119 band split at 115 (strong P2 21.6 % at 111~115 vs 69.5 % at 116~119, |z| ~ 28; final P4 11.6 vs
        // 65.2 %) -- KCNav cleared=0 pre (minGaugeLevel=2) / final (maxGaugeLevel=1) per sub-band; bands outside a comp's HQ bounds repeat
        // the neighbouring value (never drawn).
        wh: { 0: [[100, 75.7], [110, 96.5], [115, 74.5], [119, 26.5], [120, 26.5]], 1: [[100, 21.6], [110, 21.6], [115, 21.6], [119, 69.5], [120, 95.4]], 2: [[100, 2.3, { final: 88.4 }], [110, 3.5, { final: 88.4 }], [115, 2.7, { final: 88.4 }], [119, 1.3, { final: 34.8 }], [120, 1.3, { final: 34.8 }]], 3: [[100, 1.2, { final: 11.6 }], [110, 1.2, { final: 11.6 }], [115, 1.2, { final: 11.6 }], [119, 2.7, { final: 65.2 }], [120, 4.6, { final: 65.2 }]] },
        note: '前段 HQ 分段样本 ≤100 n=173 / 101~110 n=1129 / 111~115 n=2251 / 116~119 n=1280（合计 111~119 n=3531）/ 120 n=24637（HQ120 cleared=1 n=4960：P2 95.1 / P4 4.9 = 前段）；最終形態 ≤110 n=226（P3）/ 111~115 n=69（P3 88.4 / P4 11.6）/ 116~119 n=46（P3 34.8 / P4 65.2）/ 120 n=654（P4）' },
      L: { n: 13798, win: '2026-06-01~11-30', w: { 0: 3.1, 1: 5.3, 2: 91.6 }, fw: { 0: [98, 1, 1], 1: [65, 35], 2: [40, 25, 34] }, hq: { 0: { maxHq: 119 }, 1: { maxHq: 119 }, 2: { minHq: 111 } },
        wh: { 0: [[110, 37.2], [115, 27.5], [119, 12.1], [120, 19.6]], 1: [[110, 62.8], [115, 47.9], [119, 19.7], [120, 33.5]], 2: [[110, 46.9], [115, 24.6], [119, 68.2], [120, 100]] },
        note: 'HQ 分段样本 ≤110 n=712（≤100 n=93 单独为 P1 48 : P2 52，不足 100 不单列）/ 111~119 n=842 / 120 n=12250（P3 100%）；Wave 33e：111~119 按 115 分段（111~115 n=411 / 116~119 n=431）' },
      M: { n: 25334, win: '2026-06-01~11-30 cleared=0', w: { 0: 4.1, 1: 40.5, 2: 5.2, 3: 49.2, 4: 0.1, 5: 1 }, hq: { 0: { maxHq: 119 }, 1: { minHq: 111 }, 2: { maxHq: 119 }, 3: { minHq: 111 }, 4: { maxHq: 119 }, 5: { minHq: 111 } },
        wh: { 0: [[110, 47.3], [115, 33.4], [119, 13.1], [120, 26.3]], 1: [[110, 17.3], [115, 9.9], [119, 31.3], [120, 45.2]], 2: [[110, 52.4], [115, 44.3], [119, 16.3], [120, 34.6]], 3: [[110, 21.8], [115, 12.5], [119, 39.3], [120, 54.8]], 4: [[110, 1], [115, 1], [119, 1], [120, 1]], 5: [[110, 1], [115, 1], [119, 1], [120, 1]] },
        note: '前段 HQ 分段样本 ≤110 n=624（≤100 n=66 + 101~110 n=558）/ 111~119 n=2840 / 120 n=21602；最終形態 ≤110 n=27（2061）/ 111~119 n=0（等权）/ 120 n=241（2062）；Wave 33e：111~119 按 115 分段（前段 111~115 n=1855 / 116~119 n=985）' },
      P: { n: 3403, win: '2026-06-01~11-30 cleared=0', w: { 0: 8.2, 1: 30.9, 2: 9.7, 3: 38.4, 4: 3.4, 5: 9.1 }, hq: { 0: { maxHq: 119 }, 1: { minHq: 111 }, 2: { maxHq: 119 }, 3: { minHq: 111 }, 4: { maxHq: 119 }, 5: { minHq: 111 } },
        wh: { 0: [[110, 45.2], [115, 32], [119, 15.6], [120, 24.2]], 1: [[110, 21.9], [115, 11], [119, 34.1], [120, 44.3]], 2: [[110, 51.9], [115, 45.2], [119, 12.7], [120, 29.8]], 3: [[110, 24], [115, 11.8], [119, 37.6], [120, 55.7]], 4: [[110, 1], [115, 92.6], [119, 14.8], [120, 1]], 5: [[110, 1], [115, 7.4], [119, 85.2], [120, 1]] },
        note: '前段 HQ 分段样本 ≤110 n=387（≤100 n=46 + 101~110 n=341）/ 111~119 n=433 / 120 n=2159（HQ120 cleared=1 n=3549：P2 46.7 / P4 53.3 ≈ 前段）；最終形態 ≤110 n=87（2061）/ 111~119 n=54（2061 53.7 / 2062 46.3，不足 100 → 等权）/ 120 n=284（2062）；2061 编成制空 AS 240 / AS+ 480（敌制空 160）；Wave 33e：111~119 按 115 分段（前段 111~115 n=228 / 116~119 n=205；最終形態 111~115 n=27 / 116~119 n=27）' },
    }),
  },
  resourceGains: {
    // ww / en base 燃料+40 & ボーキサイト+20, caps 燃料200 / ボーキ120 (ww = en). Per item: ドラム缶 +8/+6, 大発系・内火艇 +7/+10
    // (ww *5: 11連隊 / M4A1 DD excluded; en group A). Per ship (ww): 航戦 +10/+10, 軽空母 +7/+4, 水母 +6/+5, 潜母 +5/+5, 揚陸 +8/+7,
    // 補給艦 +22/+16 (en instead lists Souya 22/16 and AO 15/10 -> ww kept, disagreement noted). Modelled since Phase D3.
    '7-4': {
      O: {
        fuel: 40,
        bauxite: 20,
        perDrum: { fuel: 8, bauxite: 6 },
        perDaihatsu: { fuel: 7, bauxite: 10 },
        perStype: {
          [STYPE.BBV]: { fuel: 10, bauxite: 10 },
          [STYPE.CVL]: { fuel: 7, bauxite: 4 },
          [STYPE.AV]: { fuel: 6, bauxite: 5 },
          [STYPE.AS]: { fuel: 5, bauxite: 5 },
          [STYPE.LHA]: { fuel: 8, bauxite: 7 },
          [STYPE.AO]: { fuel: 22, bauxite: 16 },
        },
        cap: { fuel: 200, bauxite: 120 },
        daihatsuIds: LANDING_CRAFT_RESOURCE_IDS,
      },
    },
  },
  poiCells: {},
  routeShipGroups: {},
  defs: [
    {
      id: '7-4', name: '7-4 昭南本土航线', targetAirAS: 146, targetAirASPlus: 291, losCn: 4,
      // Strictest boss-route check (display / fallback, Phase D review): M on the long route C-D-F-J-K-M-P needs 45 (O 47, not a
      // boss route). The main boss routes ABEJ(L)P / CEJLP only need 37 at J; G (AO route) > 40 "?". The optimizer uses the
      // per-fleet route target (losTarget 'route'), so main-route fleets are still topped up to 37 only.
      losReq: 45,
      losTarget: 'route', // optimizer LoS target per fleet route (losReq = strictest boss route, fallback / display)
      routeLosSaturation: { below: 33, atLeast: 47 }, // J 33~37, G > 40, M 45~47. Wave 67: LoS < below / >= atLeast route alike (census sharing; verify_wave67_census.js)
      isEO: false, hasPhases: true, gauge: { kills: 5, clearRank: null }, // flagship-sink gauge (ww)
      routeShips: ROUTE_SHIPS,
      choices: CHOICES,
      nodeOverrides: {
        D: { type: 'air_raid' },
        E: { type: 'air_raid' },
        M: { type: 'air_raid' },
        F: { type: 'empty', activeBranch: ['H', 'J'] },
        I: { isDeadEnd: true },
        N: { isDeadEnd: true },
        O: { type: 'resource', isDeadEnd: true, detail: 'O 燃料+40 & ボーキサイト+20（ドラム缶・大発系・艦種ボーナスあり，上限 燃料200/ボーキ120，ww）' },
        P: { type: 'boss' },
      },
      // Historical / ship-type attack bonus (Wave 51; values of the former map warning: 海防艦 J/L ×1.25, P ×1.33, 練習巡洋艦 J/L ×1.15,
      // P ×1.23 — ww 7-4 / en 7-4 "?"): post-cap multiplier via combat.js calcHistoricalMult (sortie.js passes historicalBonus[node]).
      historicalBonus: {
        J: [{ stypes: [1], mult: 1.25 }, { stypes: [21], mult: 1.15 }],
        L: [{ stypes: [1], mult: 1.25 }, { stypes: [21], mult: 1.15 }],
        P: [{ stypes: [1], mult: 1.33 }, { stypes: [21], mult: 1.23 }],
      },
      // Phase L (design_lbas §4.6; mapspec 7-4 LBAS addendum): 1 sortie squadron (ww 「出撃可能航空隊数：1」, en "1 LBAS", zh), World 7
      // bases (separate from World 6), no base air raid (ww 「味方基地への空襲無し」, en LBAS FAQ). Distances: ww enemy table 半径 column
      // (P 2 and E 5 also en "Node E: 5 ; Node P: 2"; B / C 7 also ww LBAS section). Nodes without a battle (A F I N O) have none.
      // The "LBAS not configured" warning is dropped for runs that configure LBAS (maps.effectiveMapWarnings).
      lbas: {
        area: 7,
        sortieSquadrons: 1,
        maxBases: 3, // World 7 bases: up to 3 with 設営隊 items (ww LBAS section, en LBAS FAQ); only 1 sorties, no raid
        distances: { B: 7, C: 7, D: 6, E: 5, G: 4, H: 4, J: 3, K: 3, L: 3, M: 2, P: 2 },
        raid: null,
        dropWarningsWhenConfigured: ['7-4 未配置基地航空队（本图可派 1 队陆航，Boss 半径 2），S 胜率偏保守；可用 --lbas 指定。'],
        source: `${SRC_WW} 基地航空隊（出撃可能航空隊数1、空襲無し、ボスマスへの必要行動半径2、半径列）；en World_7/7-4（Node E: 5 ; Node P: 2）`,
      },
      // Map-level caveats: shown by the CLI (sim / opt 「⚠️ 海域提示」), /api/maps, /api/sim, /api/optimize and the UI (Phase D3).
      mapWarnings: [
        '7-4 未配置基地航空队（本图可派 1 队陆航，Boss 半径 2），S 胜率偏保守；可用 --lbas 指定。',
        '7-4 海域特效补正（海防 J/L ×1.25、P ×1.33；练巡 J/L ×1.15、P ×1.23）已模拟为キャップ後伤害倍率（作用位置 ?）；en 另记的海防命中/回避补正（?）未模拟。',
        '7-4 索敌阈值存在争议：G 点 >40 仅 en 给出（ww「??」，KCNav 仅 44 场）；J 33/37、M 45/47 已由 KCNav（HQ120）证实；zh 怀疑本图司令部系数为 0.35（KCNav 低 HQ 样本不足以判定；低于 Lv120 时 ww 建议留 +1 余量）。',
      ],
      route,
    },
  ],
};
