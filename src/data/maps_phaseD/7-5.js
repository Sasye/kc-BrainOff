'use strict';

// Wave 33: 7-5 ジャワ島沖 / 爪哇岛海域 (スラバヤ沖海戦・バタビア沖海戦). Three gauges, split like 7-3 into one def per gauge:
//   7-5-1 = gauge 1 (boss K, 2 flagship kills); L~T do not exist yet.
//   7-5-2 = gauge 2 (boss Q, 3 installation-flagship kills); K is a terminal non-gauge battle, M = gimmick node, R~T not yet.
//   7-5-3 = gauge 3 (boss T, 3 flagship kills); K / Q are terminal non-gauge battles.
// All three share data/map_nodes.json '7-5' (one zh page with three boss-coloured nodes K, Q, T).
// Sources (saved copies 2026-12-01, %TEMP%\kcw\lbas\mapspec\src\{ww,en,zh}_7-5.*):
//   ww = https://wikiwiki.jp/kancolle/%E5%8D%97%E8%A5%BF%E6%B5%B7%E5%9F%9F/7-5 (Last-modified 2026-10-16; ルート分岐法則更新日
//        2024/11/12 -- the D rule was rewritten from the 2024-10/11 comment-thread tests) -- primary
//   en = https://en.kancollewiki.net/World_7/7-5 (oldid 211847, 2026-06-30)
//   zh = https://zh.kcwiki.cn/wiki/南西海域/7-5 (oldid 174618; routing 转自 NGA 梦美 pid=667878880)
//   KC3Kai edges.json "World 7-5" (MIT): 24 edges.
// Edges: START->A, A->B, B->C|D, C->D, D->E|F, E->F, F->G|J (能動分岐), G->H, H->I|K (能動分岐), I->L|M, L->M, J->N|O, N->O,
//   O->P|Q (能動分岐), P->R|S|T, R->T. Terminals: K, M, Q, S, T.
// Gauges (ww 第一～第三ゲージ, en, zh 「海域血量 2/3/3」): K 「旗艦の撃沈で1/2減少」 -> 「ゲージ破壊、L～Qマスが出現」; Q 「旗艦(陸上型)の
//   破壊で1/3減少」; gimmick 「MマスS勝利1回」 -> 「ギミッククリア後、R~Tマスが出現」 (the gimmick can be done any time after gauge 1;
//   the route to T opens when gauge 2 is also destroyed); T 「旗艦の撃沈で1/3減少」. Monthly reset (ww タイムリミット 月末, en "Resets
//   ... every month", en title "Extra Operation", medal) -> isEO.
// Fleet: 「通常艦隊編成限定、かつ基地航空隊や支援艦隊が使えない」 (ww) -> single fleet, no lbas def, no stype limit (BB / CV allowed).
// Node types: A air raid (飛行場姫), B / N pure-sub ASW battles (engine isPureSub), C / D / G / J / L / M surface battles, E PT-imp
//   battle (PT小鬼群: combat.js PT rules — EVA_PT hit formula, (0.3P+√P+10)×anti-PT equipment damage, airstrike ×0.5/0.8;
//   Amagiri K2 PT bonus not modelled), F / H / O empty 能動分岐, I / P empty (「敵影を見ず」/「気のせいだった」), S empty dead end,
//   R carrier battle (ヌ級改), K / T surface bosses, Q installation boss (砲台小鬼 flagship + 飛行場姫 + 集積地棲姫II + PT).
//   No maelstrom (ww 「編成に関わらず渦潮を踏まない」), no resource node.
// Terms (ww 注意すべき艦種表記一覧): 戦艦級 = BB + FBB + BBV, (低速)戦艦 = stype BB regardless of speed, 空母系 = CV + CVB + CVL,
//   正規空母 = CV + CVB, 重巡級 = CA + CAV, 軽巡 = CL only (軽巡級 = CL + CT + CLT is not used by any 7-5 rule), 潜水艦 = SS + SSV,
//   dd = (駆逐+海防) = DD + DE. Speeds: 高速+(以上)統一 = fastPlus, 最速統一 = fastest, 高速統一 = fast.
// LoS: ww 「このマップの分岐点係数は 4」 (I and P), HQ 120 values (「120未満の場合は+1以上の余裕」). Random bands without a published
//   ratio use the integer staircase of 5-4 / 5-5 / 6-2 (losStair; KCNav-confirmed shape on 5-4 / 5-5 / 7-4; one prob() draw). zh uses
//   Cn4 as well (I 53 / 59 = ww; P 56 / 62 vs ww 58 / 63); en gives Cn3 (I >= 40, P >= 55) without random bands. The band limits
//   were corrected with KCNav (below): I [53, 55) (ww 53 / 59 contradicted), P [56, 63) (zh's lower 56 + ww's upper 63).
// KCNav calibration (Wave 33b, tsunkit.net routing API, window 2024-11-13 ~ 2026-11-30 = after ww's 2024/11/12 routing update;
//   summary data/kcnav/7-5.json, 59 new requests + the user's manual downloads):
//   * I (Cn4, HQ 120, edges 14 / 15, n=14893): below 53 L 200 / M 0, 53.x 4/11 M, 54.x 10/15 M, 55.0~58.9 60/61 M (ww's staircase
//     would give ~42), 59.x 17/19, >= 60 M 14587/14587 -> M from 55, 53.x 1/3, 54.x 2/3 (the 7-4 M shape) instead of ww's 53~58
//     random. The three L above 55 (56.3, 59.6, 59.7 = 3 of 80 runs in 55~60) fit ww's comment that the threshold depends on the
//     fleet (not modelled).
//   * P (Cn4, HQ 120, edges 22 / 23 / 24, n=51120): below 56 S 37/37, 56.x S 3/3, 57.0~62.9 19 of 28 pass (T at 57.1 / 57.7: fleets
//     FBB CAV CLT CL DD DD / LHA BBV CL DD DD DD -> ww's 「58未満はS固定」 contradicted; S at 62.1), 63~66.9 91/94 pass -> band [56, 63):
//     zh's lower limit 56 (data-consistent) + ww's upper 63 (zh's 62 contradicted by the S at 62.1); staircase kept by convention.
//     The ratio inside the band is NOT decided by the data: 57.0~62.9 passes 19/28 where the staircase predicts ~12 (58.x 13/13,
//     59~62.9 3/10) -- the staircase under-predicts passes; clustered runs of a few fleets fit a fleet-dependent threshold better
//     than any LoS-only shape. Rare S at 63+ (65.1 / 65.4 / 65.7 / 70.8: 4 of 260 runs at 63~71.9) = the fleet-dependent threshold
//     of ww's comments (not modelled).
//   * Routing replay (each KCNav (comp, edge) row -> router on an equivalent fleet at the row's min / max speed and LoS; B, D, J all
//     rows and partitions, I / P HQ 120; every comps query except D exclude=2 and J include=11 is capped at 50 rows, B's exclude=3
//     partition too -> coverage of the edge runs B / D 96.3 %, J 97.7 %; no P->S row is in the HQ-120 top 50, so P->S is checked
//     only through the LoS histogram): B 99 rows / 165485 runs, J 80 / 107273, D 96 of 97 / 163341 of 163343 match; the only
//     mismatch is D 「AS CVL CAV CAV CL SS」 -> F (2 runs; ww 「潜水艦を含むとE」 says E) -- a single fleet, ww kept. I / P: 0
//     mismatches after the band change (before: P rows FBB CAV CLT CL DD DD (424 runs) and LHA BBV CL DD DD DD (22) reached T at
//     57.1 / 57.7 where ww's band sends them to S).
//   * D 「(軽巡+駆逐)0でE」 vs 海防: KCNav has NO fleet with 海防 and without 軽巡 / 駆逐 at D (include=DE & exclude=DD,CL: 0 rows in the
//     window and in 2024-09-01 ~ 11-12) -> undecidable, ww's literal reading kept (WARN_D).
//   * Enemy comps: see the KCNav section above compRules (HQ bounds 111 / 119 on every node, per-gauge shares, final-form pools of
//     D (gauge 2) and A / B / J (gauge 3), KCNav-only R patterns, T P5 = zh).
// Disagreements (ww wins unless noted):
//   * B: zh lacks 「潜水艦を含むとC」; en's formulation (BB <= 1, CA(V) <= 2 ...) differs -> ww table.
//   * D: zh / en carry the pre-2024-11 rules (zh: CVL>=3 / DD+DE>=3 F / DD+DE<=1 E / BB系+CVL>=3 E; en: CA(V) based); ww's table was
//     rewritten on 2024/11/12 from tested fleets in its comment thread -> ww. Its rule 「(軽巡+駆逐)0でE」 is applied literally
//     (CL + DD = 0, 海防 NOT counted). The comment thread has one observed fleet for each reading: 航戦/航巡/水母/補給/海防2 went D->F
//     (2024-10-23, fits 海防 counted), while 高戦/航巡/水母/雷巡/雷巡/海防/高速+ went D->E (fits the literal rule); the 2024-11-10
//     thread notes 「「(軽巡+駆逐)0でE」は、ここだけ海防を含まないのですね」. Neither reading fits both -> data policy 2: ww table as
//     written; the disagreement is surfaced in mapWarnings (WARN_D).
//   * P: zh thresholds 56 / 62, en Cn3 55, ww 58 / 63 -> [56, 63) (zh lower 56, ww upper 63; KCNav, see above). zh labels P 「能動分岐」; ww / en: an empty node 「敵影を見ず」 (no choice).
//   * 7-5-1: ww gauge-1 note 「L～Qマスが出現」 means I / J already exist before gauge 1 breaks, but no wiki says where J (whose exits
//     N / O are not there yet) or I (exits L / M) lead. The player always takes F->G and H->K on gauge 1, so the 7-5-1 router fixes
//     those branches and flags I / J unreachable (no choice is declared on gauge 1).
//   * Enemy comps: see compRules (HQ bounds and shares from KCNav replace ww's 艦隊司令部Lv column; A P3 from ww + en; T P5 escorts =
//     zh 1519 / 1575 / 1501 (KCNav 529 / 529), not ww + en's イ級後期型×2).

const { fleetCounts, prob, routeCtx } = require('../routeKit');
const { withKcnav } = require('./_kcnav');

// Two-way random LoS band [lo, hi) without a wiki ratio: pass probability rises in integer steps (coordinator decision, wave 33;
// same staircase as 5-4 / 5-5 / 6-2). los >= hi -> 1, los < lo -> 0, else (floor(los) - lo + 1) / (hi - lo + 1).
const losStair = (los, lo, hi) => (los >= hi ? 1 : los < lo ? 0 : (Math.floor(los) - lo + 1) / (hi - lo + 1));

const SRC_WW = 'https://wikiwiki.jp/kancolle/%E5%8D%97%E8%A5%BF%E6%B5%B7%E5%9F%9F/7-5';

// Player branch choices (ww 能動分岐 F / H / O). Gauge 2 / 3 boss routes go F->J; the G->H->I->(L)->M detour is the gauge-3 gimmick
// (M S-rank, ww 「第1ボス攻略編成のまま能動分岐の選択で到達可能」), H->K the old gauge-1 boss (a plain battle after gauge 1). The
// optimizer never flips them (optimize: false): on each choice node exactly one option can reach the def's boss (7-5-2 F=J / O=Q,
// 7-5-3 F=J / O=P; H never matters for the boss), so flipping can only lower boss reach -- the search would spend budget on
// candidates that are dominated by construction; --route-choice F=G,H=I simulates the
// gimmick sortie. On gauge 2, O->P is an empty dead end (R~T not yet present); on gauge 3 the boss route is O->P->T.
const CHOICES_2 = {
  F: { options: ['G', 'J'], default: 'J', optimize: false },
  H: { options: ['I', 'K'], default: 'I', optimize: false },
  O: { options: ['P', 'Q'], default: 'Q', optimize: false },
};
const CHOICES_3 = {
  F: { options: ['G', 'J'], default: 'J', optimize: false },
  H: { options: ['I', 'K'], default: 'I', optimize: false },
  O: { options: ['P', 'Q'], default: 'P', optimize: false },
};

// ---- routers (each rule block is written out per gauge: the optimizer's feature scan reads route.toString()) ----------------
// ww B: 「高速+以上統一でD / 正規空母2以上でC / 低速戦艦2以上でC / 潜水艦を含むとC / 軽巡0でC / (駆逐+海防)1以下でC /
//   (駆逐+海防)3以上でD / 正規空母1以上でC / 軽空母2以上でC / 戦艦級3以上でC / 重巡級3以上でC / それ以外はD」
// ww D: 「最速統一でF / 正規空母2以上でE / 空母系3以上でE / (戦艦級+正規空母+重巡級)3以上でE / 潜水艦を含むとE / (軽巡+駆逐)0でE /
//   高速+統一でF / 戦艦級2の場合 {高速統一かつ(駆逐+海防)2以上でF, (駆逐+海防)3以上でF, それ以外はE} / (軽巡+駆逐+海防)2以上でF /
//   それ以外はE」

function route751(cur, fleet) {
  const c = fleetCounts(fleet);
  const dd = c.DD + c.DE;
  switch (cur) {
    case 'START': return 'A';
    case 'A': return 'B';
    case 'B':
      if (c.fastPlus) return 'D';
      if (c.CVBig >= 2) return 'C';
      if (c.BB >= 2) return 'C';                        // (低速)戦艦 = stype BB
      if (c.SSAll >= 1) return 'C';
      if (c.CL === 0) return 'C';
      if (dd <= 1) return 'C';
      if (dd >= 3) return 'D';
      if (c.CVBig >= 1) return 'C';
      if (c.CVL >= 2) return 'C';
      if (c.BBAll >= 3) return 'C';
      if (c.CAAll >= 3) return 'C';
      return 'D';
    case 'C': return 'D';
    case 'D':
      if (c.fastest) return 'F';
      if (c.CVBig >= 2) return 'E';
      if (c.CVAll >= 3) return 'E';
      if (c.BBAll + c.CVBig + c.CAAll >= 3) return 'E';
      if (c.SSAll >= 1) return 'E';
      if (c.CL + c.DD === 0) return 'E';               // ww literal: (軽巡+駆逐)0, 海防 excluded (see header)
      if (c.fastPlus) return 'F';
      if (c.BBAll === 2) {
        if (c.fast && dd >= 2) return 'F';
        if (dd >= 3) return 'F';
        return 'E';
      }
      if (c.CL + dd >= 2) return 'F';
      return 'E';
    case 'E': return 'F';
    case 'F': return 'G';                               // gauge 1: J leads nowhere yet (N / O appear with gauge 2)
    case 'G': return 'H';
    case 'H': return 'K';                               // gauge 1: the boss (I -> L / M appear with gauge 2)
    default: return null;
  }
}

function route752(cur, fleet, hq, calcLoS, ctx) {
  const c = fleetCounts(fleet);
  const v = routeCtx(ctx, CHOICES_2);
  const dd = c.DD + c.DE;
  switch (cur) {
    case 'START': return 'A';
    case 'A': return 'B';
    case 'B':
      if (c.fastPlus) return 'D';
      if (c.CVBig >= 2) return 'C';
      if (c.BB >= 2) return 'C';
      if (c.SSAll >= 1) return 'C';
      if (c.CL === 0) return 'C';
      if (dd <= 1) return 'C';
      if (dd >= 3) return 'D';
      if (c.CVBig >= 1) return 'C';
      if (c.CVL >= 2) return 'C';
      if (c.BBAll >= 3) return 'C';
      if (c.CAAll >= 3) return 'C';
      return 'D';
    case 'C': return 'D';
    case 'D':
      if (c.fastest) return 'F';
      if (c.CVBig >= 2) return 'E';
      if (c.CVAll >= 3) return 'E';
      if (c.BBAll + c.CVBig + c.CAAll >= 3) return 'E';
      if (c.SSAll >= 1) return 'E';
      if (c.CL + c.DD === 0) return 'E';
      if (c.fastPlus) return 'F';
      if (c.BBAll === 2) {
        if (c.fast && dd >= 2) return 'F';
        if (dd >= 3) return 'F';
        return 'E';
      }
      if (c.CL + dd >= 2) return 'F';
      return 'E';
    case 'E': return 'F';
    case 'F': return v.choice('F');                     // 能動分岐 G | J
    case 'G': return 'H';
    case 'H': return v.choice('H');                     // 能動分岐 I | K
    case 'I': {
      // ww 「索敵スコア59以上でM(分岐点係数=4?) / 53以上58以下はLとMのランダム / 52以下でL」 (= zh; en Cn3 >= 40). KCNav HQ 120
      // (header): M from 55, 53.x 4/11, 54.x 10/15 -> band [53, 55), staircase 53.x 1/3, 54.x 2/3 M.
      const los = calcLoS(fleet, hq, 4);
      if (los >= 55) return 'M';
      if (los < 53) return 'L';
      return prob(losStair(los, 53, 55), 'M', 'L');
    }
    case 'L': return 'M';
    case 'J':
      // ww J: 「軽空母1かつ重巡級2かつ軽巡1かつ(駆逐+海防)2ちょうどはO / 高速+以上統一でO / 正規空母1以上でN / 軽空母3以上でN /
      //   (低速)戦艦2以上でN / (戦艦級+重巡級)3以上でN / (駆逐+海防)1以下でN / (駆逐+海防)3以上でO / 高速統一でO / それ以外はN」 (= zh)
      if (c.CVL === 1 && c.CAAll === 2 && c.CL === 1 && dd === 2) return 'O';
      if (c.fastPlus) return 'O';
      if (c.CVBig >= 1) return 'N';
      if (c.CVL >= 3) return 'N';
      if (c.BB >= 2) return 'N';
      if (c.BBAll + c.CAAll >= 3) return 'N';
      if (dd <= 1) return 'N';
      if (dd >= 3) return 'O';
      if (c.fast) return 'O';
      return 'N';
    case 'N': return 'O';
    case 'O': return v.choice('O');                     // 能動分岐 P (empty dead end on gauge 2) | Q
    default: return null;
  }
}

function route753(cur, fleet, hq, calcLoS, ctx) {
  const c = fleetCounts(fleet);
  const v = routeCtx(ctx, CHOICES_3);
  const dd = c.DD + c.DE;
  switch (cur) {
    case 'START': return 'A';
    case 'A': return 'B';
    case 'B':
      if (c.fastPlus) return 'D';
      if (c.CVBig >= 2) return 'C';
      if (c.BB >= 2) return 'C';
      if (c.SSAll >= 1) return 'C';
      if (c.CL === 0) return 'C';
      if (dd <= 1) return 'C';
      if (dd >= 3) return 'D';
      if (c.CVBig >= 1) return 'C';
      if (c.CVL >= 2) return 'C';
      if (c.BBAll >= 3) return 'C';
      if (c.CAAll >= 3) return 'C';
      return 'D';
    case 'C': return 'D';
    case 'D':
      if (c.fastest) return 'F';
      if (c.CVBig >= 2) return 'E';
      if (c.CVAll >= 3) return 'E';
      if (c.BBAll + c.CVBig + c.CAAll >= 3) return 'E';
      if (c.SSAll >= 1) return 'E';
      if (c.CL + c.DD === 0) return 'E';
      if (c.fastPlus) return 'F';
      if (c.BBAll === 2) {
        if (c.fast && dd >= 2) return 'F';
        if (dd >= 3) return 'F';
        return 'E';
      }
      if (c.CL + dd >= 2) return 'F';
      return 'E';
    case 'E': return 'F';
    case 'F': return v.choice('F');
    case 'G': return 'H';
    case 'H': return v.choice('H');
    case 'I': {
      const los = calcLoS(fleet, hq, 4);
      if (los >= 55) return 'M';
      if (los < 53) return 'L';
      return prob(losStair(los, 53, 55), 'M', 'L');
    }
    case 'L': return 'M';
    case 'J':
      if (c.CVL === 1 && c.CAAll === 2 && c.CL === 1 && dd === 2) return 'O';
      if (c.fastPlus) return 'O';
      if (c.CVBig >= 1) return 'N';
      if (c.CVL >= 3) return 'N';
      if (c.BB >= 2) return 'N';
      if (c.BBAll + c.CAAll >= 3) return 'N';
      if (dd <= 1) return 'N';
      if (dd >= 3) return 'O';
      if (c.fast) return 'O';
      return 'N';
    case 'N': return 'O';
    case 'O': return v.choice('O');                     // 能動分岐 P | Q (Q = old gauge-2 boss, a plain battle now)
    case 'P': {
      // ww P: 「索敵スコア58未満はS固定 / 58以上63未満はランダムでS / ランダム判定でS以外になった場合、または63以上の場合は：最速統一でT /
      //   正規空母1以上でR / (戦艦級+軽空母)2以上でR / (戦艦級+重巡級)3以上でR / 軽巡0でR / それ以外はT」. zh: 56 / 62 (same rule list);
      //   en: Cn3 >= 55, no random band. KCNav HQ 120 (header): passes at 57.1 / 57.7, S at 62.1 -> band [56, 63) (zh's 56, ww's 63);
      //   ratio unknown -> staircase: P(not S) = 56.x 1/8 ... 62.x 7/8.
      const los = calcLoS(fleet, hq, 4);
      if (los < 56) return 'S';
      if (los < 63 && !prob(losStair(los, 56, 63), true, false)) return 'S';
      if (c.fastest) return 'T';
      if (c.CVBig >= 1) return 'R';
      if (c.BBAll + c.CVL >= 2) return 'R';
      if (c.BBAll + c.CAAll >= 3) return 'R';
      if (c.CL === 0) return 'R';
      return 'T';
    }
    case 'R': return 'T';
    default: return null;
  }
}

// ---- enemy comps --------------------------------------------------------------------------------------------------------
// Raw zh comps (data/map_nodes.json '7-5') matched to ww's patterns one by one (same ids, formations agree with ww / en except where
// noted). ww's 艦隊司令部Lv column (every bound marked "?") and the former equal weights are replaced by KCNav:
// KCNav enemycomps 2024-11-13 ~ 2026-11-30 (data/kcnav/7-5.json), split by gauge (minGauge = maxGauge = 1 / 2 / 3), gauge phase
// (pre = cleared=0 & minGaugeLevel=2, final = cleared=0 & maxGaugeLevel=1 -- KCNav gauge levels are kills LEFT; after the clear =
// cleared=1 alone, the gauge-filtered query is empty) and HQ (<= 110 / 111~119 / 120, plus <= 102 / >= 103 on A B D G M):
//   * every node splits into weak patterns that never appear at HQ 120 (-> maxHq 119) and strong ones that never appear at HQ <= 110
//     (-> minHq 111), plus all-HQ patterns on A / B. HQ 111~119 shows both: on the bosses and J / M about half each (K pre
//     497 : 497, T pre 1071 : 1064) -> equal weights there; on A B C D E G the measured 111~119 mix is used as its own band (it
//     is close to the mean of the <= 110 and 120 tables, e.g. B). The fetched bands only resolve <= 110 / 111~119 / 120 (plus <= 102 /
//     >= 103 on A B D G M), so ww's bounds inside 111~119 (K P1 「～116?」, T P2 「113?～」 / P4 「117?～」 / P6 「112?～」) are bracketed,
//     not refuted: the model switches at 111 / 119 (ww's own comments report K P1 at HQ 117, T P6 at HQ 112 / 116). Refuted outright:
//     D P1 / P2 「～102?」 (89% / 11% of D at HQ 103~110, n=963) and A P1 「102?～115?」 vs maxHq 119 (ww comment: HQ 119).
//   * draw weights: A B C D E G -> weightByHq bands per gauge (n >= 25 per band, else pooled over the gauges: C <= 119 on gauge 2,
//     E 120 on gauge 2); J K M Q T -> HQ bounds + equal weights inside each class (the 111~119 halves are equal), Q 60 : 40 for
//     集積地棲姫II : II-壊 (<= 110 61.8, 111~119 59.7, 120 59.8); L N R -> per-gauge shares (gimmick / detour nodes, no HQ split).
//   * gauge / phase specific pools: A P4 (2048+2047+1650) and en's row 4 (2048+1650) only in the gauge-3 final form (0 of 79704
//     battles on gauges 1 / 2); J P3 / P4 (軽母) gauge-3 final only (= ww); D gauge-2 final = P4 (ヘ級fs) 88.4 / P2 11.6 only
//     (n=7810); B gauge-3 final = P5 (5 subs) / P4 only (n=10125, HQ 120 P5 7932 / 7932); G after gauge 1 has another mix (HQ 120:
//     P3 20 / P4 80 vs 60 / 40 on gauge 1). Old bosses: K after gauge 1 = its pre patterns (gauge 2 / 3 n=181 / 75); Q after gauge 2
//     = only the II-壊 patterns P2 / P4 (gauge 3 n=117, cleared n=260; P1 / P3 0 battles); T after the clear = P5 / P6.
//   * 'post' of 7-5-1 / 7-5-2 (gauge destroyed = physically the next gauge) uses the pre pools of the non-boss nodes (as 7-3 / 7-4);
//     post on 7-5-3 = after the map clear (only T was queried; the other nodes keep their pre pools).
//   * where a final-form pool is derived by subtraction (pre = gauge total - final): the HQ <= 110 split of a pattern drawn in both
//     phases uses the other gauges' HQ <= 110 pre ratios (noted per node); the final HQ 120 pools of A / B were fetched directly.
//   * kills left (Wave 33e, data/kcnav/7-5.json enemycompsGaugeLevel, 72 new queries): gauge 1 has a single pre level (2 left) -> nothing
//     to split. Gauges 2 / 3 per single level (cleared=0&minGaugeLevel=k&maxGaugeLevel=k, k = 3 / 2 kills left; the two levels add up
//     exactly to the pooled pre query of every node): gauge 2 A 16184 / 8630, B 15561 / 8342, D 15008 / 7839, G 6485 / 59, J 8288 /
//     7680, M 6170 / 50, Q 7589 / 7022, L 166 / 6, N 102 / 31; gauge 3 A 10736 / 9007, B 10082 / 8287, D 9717 / 7919, G 1027 / 112,
//     J 8566 / 7746, T 7691 / 7293, M 1003 / 44, N 402 / 210, R 335 / 49 (C / E / K / gauge-3 L / Q skipped: < 200 battles per
//     gauge). Every comp has |z| < 3 between the levels (max 2.73) except A gauge 2 (P1 = zh idx 3, weak: 9.1 % at 3 left vs 7.1 % at
//     2 left, |z| 5.3) and G gauge 3 (2 left, n=112, is 56 % weak P1 / P2 vs 11 % at 3 left; |z| up to 10.6). Both are HQ-mix
//     artifacts, not level effects: HQ <= 110 players are 6.4 % vs 4.1 % of A's gauge-2 battles at 3 / 2 left and 4.8 % vs 53 % of
//     G's gauge-3 ones, and inside the module's HQ bands the levels agree (A gauge 2: 120 n=12901 / 7022 |z| 0.10, <= 110 n=1035 /
//     358 |z| 0.30, 111~119 n=2248 / 1250 |z| 2.74; G gauge 3: 120 n=859 / 48 |z| 1.38, <= 110 n=49 / 59 |z| 0.75, 111~119 n=119 / 5
//     |z| 0.77), while the HQ effect inside each level stays total (weak patterns 0 at HQ 120 at both levels). -> the HQ bounds /
//     weightByHq bands are kept and no comp gets weightByGaugeLeft; --gauge-left 3 / 2 draws the default pre pools on all three gauges.
const W = (node, txt) => `${SRC_WW} ${node}マス ${txt}`;
const WIN = '2024-11-13~2026-11-30';
const STRONG = { minHq: 111 };  // KCNav: never at HQ <= 110
const WEAK = { maxHq: 119 };    // KCNav: never at HQ 120
const EN_A1 = 'en World_7/7-5 A 第4行（飛行場姫 2048+1650，300/600）/ zh；ww 欠（en+zh 两站一致）';
// A (air raid, 深海基地航空隊 ジャワ展開部隊): zh lacks ww P3 (飛行場姫(鳥黒弱) 2047 + 飛行場姫(陸爆中) 1651, 制空 183 / 275 / 549);
// en lists it too (row 3, 275/549) -> extra comp idx 4. zh idx 1 (2048 + 1650) is en's row 4 (300/600), not on ww; KCNav sees it in
// the gauge-3 final form only -> kept there.
const EXTRA_A = [{ ships: [2047, 1651], formation: 3, formations: [3], weight: 1, source: W('A', 'パターン3（飛行場姫(鳥黒弱)+飛行場姫(陸爆中)，制空 183/275/549；～120；zh 欠，en 第3行同）') }];
const A_WIKI = (g3) => [
  g3
    ? { idx: 0, phases: ['final'], source: W('A', 'パターン4（飛行場姫(鳥黒強)+(鳥黒弱)+(陸爆弱) 2048+2047+1650，制空 335/503/1005）：KCNav 只在第3ゲージ最終形態出现') }
    : { idx: 0, drop: true, source: W('A', 'パターン4（2048+2047+1650）：KCNav 只在第3ゲージ最終形態出现（第1/第2ゲージ 0/46653、0/33051）') },
  g3 ? { idx: 1, phases: ['final'], source: `${EN_A1}；KCNav 只在第3ゲージ最終形態（HQ<=119）出现` } : { idx: 1, drop: true, source: `${EN_A1}；KCNav 第1/第2ゲージ 0 场（只在第3ゲージ最終形態）` },
  // gauge 3: P2 is drawn in both phases, but its final-form share exists only at HQ <= 119 (HQ 120 final = P3 / P4 only)
  g3
    ? { idx: 2, phaseHq: { final: { maxHq: 119 } }, source: W('A', 'パターン2（飛行場姫(鳥黒弱)+(陸爆弱) 2047+1650，制空 169/254/507）；第3ゲージ最終形態只在 HQ<=119 出现（KCNav HQ120 最終形態 0/32469）') }
    : { idx: 2, source: W('A', 'パターン2（飛行場姫(鳥黒弱)+(陸爆弱) 2047+1650，制空 169/254/507）') },
  { idx: 3, ...(g3 ? { phases: ['pre', 'post'] } : {}), source: W('A', 'パターン1（飛行場姫(陸爆中) 1651 単独，制空 48；ww HQ 102?～115?，评论区 HQ119 实见）') },
  { idx: 4, source: W('A', 'パターン3（2047+1651；zh 欠，en 第3行同）') },
];
// C: zh idx 2 (ロ級後期型e + イ級後期型×3 + イ級×2) is not on ww (ww has 3 C patterns = zh idx 3 / 1 / 0); en lists it (rows 2 / 3)
// -> kept (en + zh), KCNav confirms it (HQ <= 119).
const C_WIKI = [{ idx: 2, source: 'en World_7/7-5 C 第2/3行（ロ級後期型e、イ級後期型×3、イ級×2）/ zh；ww 欠（en+zh 两站一致）' }];
const D_WIKI = (g2) => [
  { idx: 0, source: W('D', 'パターン4（ヘ級fs、ホ級fs×2、イ級後期型×3）') },
  { idx: 1, ...(g2 ? { phases: ['pre', 'post'] } : {}), source: W('D', 'パターン3（ホ級fs×2、イ級後期型×4）') },
  { idx: 2, source: W('D', 'パターン2（ホ級fs×2、イ級後期型×3、イ級；ww HQ ～102?）') },
  { idx: 3, ...(g2 ? { phases: ['pre', 'post'] } : {}), source: W('D', 'パターン1（ホ級fs×2、イ級後期型×2、イ級×2；ww HQ ～102?）') },
];
// B (gauge 3): P4 (idx 1) is drawn in both phases, its final share only at HQ <= 119 (final HQ 120 = P5 7932 / 7932)
const B_WIKI = (g3) => (g3 ? [
  { idx: 0, source: W('B', 'パターン5（カ級fs、カ級e×4）') },
  { idx: 1, phaseHq: { final: { maxHq: 119 } }, source: W('B', 'パターン4（カ級fs、カ級e×3）；第3ゲージ最終形態只在 HQ<=119 出现') },
  { idx: 2, phases: ['pre', 'post'], source: W('B', 'パターン3（カ級fs、カ級e×2；ww HQ 102?～120）') },
  { idx: 3, phases: ['pre', 'post'], source: W('B', 'パターン2（カ級e×3）') },
  { idx: 4, phases: ['pre', 'post'], source: W('B', 'パターン1（カ級e×2、カ級）') },
] : [{ idx: 2, source: W('B', 'パターン3（カ級fs、カ級e×2；ww HQ 102?～120，KCNav HQ<=102 亦出现）') }]);
const G_WIKI = [{ idx: 2, source: W('G', 'パターン2（ヘ級fs、イ級後期型×3、イ級；ww HQ ～102?）') }];
const M_WIKI = [{ idx: 1, source: W('M', 'パターン1（ヘ級改fs(A) 1904；ww HQ ～102?）') }];
// N P7 (zh idx 6, カ級e×2 + カ級): zh 単横 only; KCNav 梯形 10 / 単横 7 (gauge 2 3 / 0, gauge 3 7 / 7; ww 梯形 for the other N patterns) -> 梯形 + 単横
const N_WIKI = [{ idx: 6, setFormations: [4, 5], source: `${W('N', 'パターン（カ級e×2、カ級）')}；zh 仅単横，KCNav 梯形 10 / 単横 7 -> 两者` }];
// K (gauge-1 boss 深海連合混成艦隊 主力艦隊): zh idx 3 = ww P1 (ト級e), idx 1 = P2 (ト級fs), idx 2 = P3 最終形態 (ト級e), idx 0 = P4 最終形態
// (ト級fs). ww 「司令部レベルが低いと軽巡ト級elite」.
const K_PRE = [
  { idx: 3, phases: ['pre', 'post'], source: W('K', 'パターン1（ト級elite(A)、リ級e×2、ツ級；ww HQ 102?～116?）/ en / zh。post = ゲージ破壊後（物理上は 7-5-2）') },
  { idx: 1, phases: ['pre', 'post'], source: W('K', 'パターン2（ト級flagship、リ級fs×2、ツ級）/ en / zh') },
];
const K_FINAL = [
  { idx: 2, phases: ['final'], source: W('K', 'パターン3 最終形態（ト級elite(A)、リ級fs、リ級e、ツ級e；ww HQ ～102?）/ en (Final)') },
  { idx: 0, phases: ['final'], source: W('K', 'パターン4 最終形態（ト級flagship、リ級fs×2、ツ級e、ロ級後期型×2）/ en (Final)') },
];
// After gauge 1 (7-5-2 / 7-5-3) K is a plain battle with its pre patterns (KCNav gauge 2 / 3: P1 / P2 only). The high P1 share there
// (gauge 2 55.8 %, gauge 3 82.7 %, cleared 47 / 51) comes from low-HQ visitors: gauges 2 + 3 at HQ 120 = P2 63 / 63 -> the gauge-1
// HQ bounds are kept (P1 <= 119, P2 >= 111).
const K_AFTER = [
  { idx: 3, source: W('K', 'パターン1（第1ゲージ破壊後の非ボス戦；KCNav 第2/第3ゲージ只有前段编成）') },
  { idx: 1, source: W('K', 'パターン2（第1ゲージ破壊後の非ボス戦）') },
  { idx: 2, drop: true, source: W('K', 'パターン3 最終形態（第1ゲージ破壊後は出現しない；KCNav 0 场）') },
  { idx: 0, drop: true, source: W('K', 'パターン4 最終形態（第1ゲージ破壊後は出現しない；KCNav 0 场）') },
];
// Q (gauge-2 boss クラガン陣地): zh idx 1 = ww P1 (集積地棲姫II), idx 0 = P2 (II-壊), idx 3 = P3, idx 2 = P4, idx 4 = P5 最終形態, idx 5 =
// P6 最終形態 (砲台小鬼×3). Formations 輪形 (all sites). After the gauge (post / gauge 3 / cleared): only P2 / P4 (II-壊).
// Wave 62: enemy air power of the 集積地棲姫II-壊 (1925) + 飛行場姫 (1651) patterns (P2 / P4 / P5 / P6) is 116, not ww / zh / en 114:
// KCNav raw battles, air state inverted over 338 decisive battles -> exactly 116 (4 battles contradict 114); the local enemy
// slots of 1925 already give 116 (enemies.json unchanged) -> 7-5-2 targetAirAS 174 / AS+ 348 (below). The 集積地棲姫II (1922)
// patterns P1 / P3 measure 96 against ww 95 (local data 95): 1 point, unresolved, not changed.
const Q_PRE = [
  { idx: 1, phases: ['pre'], source: W('Q', 'パターン1（砲台小鬼(B)、飛行場姫、集積地棲姫II(B)、PT×2、ワ級；ww HQ ～111?）') },
  { idx: 0, phases: ['pre', 'post'], source: W('Q', 'パターン2（砲台小鬼(B)、飛行場姫、集積地棲姫II-壊(B)、PT、ワ級×2；ww HQ ～111?）。post = ゲージ破壊後（KCNav 第3ゲージ / 破图后只有 II-壊 编成）') },
  { idx: 3, phases: ['pre'], source: W('Q', 'パターン3（砲台小鬼(B)(A)、飛行場姫、集積地棲姫II(B)、PT(D)(C)；制空 95/143/285）') },
  { idx: 2, phases: ['pre', 'post'], source: W('Q', 'パターン4（砲台小鬼(B)(A)、飛行場姫、集積地棲姫II-壊(B)、PT(D)、ワ級e；制空 ww 114/171/342，KCNav 实测 116/174/348）') },
];
const Q_FINAL = [
  { idx: 4, phases: ['final'], source: W('Q', 'パターン5 最終形態（砲台小鬼(B)(A)、飛行場姫、集積地棲姫II-壊、PT(C)、ワ級；ww HQ ～111?）') },
  { idx: 5, phases: ['final'], source: W('Q', 'パターン6 最終形態（砲台小鬼(B)×2(A)、飛行場姫、集積地棲姫II-壊、PT(D)；ww「旗艦は最終形態まで砲台小鬼で固定」）') },
];
const Q_AFTER = [
  { idx: 1, drop: true, source: W('Q', 'パターン1（集積地棲姫II：第2ゲージ破壊後 KCNav 0/377 场）') },
  { idx: 0, source: W('Q', 'パターン2（II-壊；第2ゲージ破壊後の非ボス戦）') },
  { idx: 3, drop: true, source: W('Q', 'パターン3（集積地棲姫II：第2ゲージ破壊後 KCNav 0/377 场）') },
  { idx: 2, source: W('Q', 'パターン4（II-壊；第2ゲージ破壊後の非ボス戦）') },
  { idx: 4, drop: true, source: W('Q', 'パターン5 最終形態（第2ゲージ破壊後は出現しない）') },
  { idx: 5, drop: true, source: W('Q', 'パターン6 最終形態（第2ゲージ破壊後は出現しない）') },
];
// J (ジャワ防衛線): zh idx 3 = ww P1, idx 2 = P2 (単縦/複縦), idx 1 = P3 (軽母ヌ級elite 1523, 制空 24), idx 0 = P4 (ヌ級elite 艦載機白
// 1762, 制空 69). ww 第3ゲージ: 「最終形態でJマスに軽母ヌ級eliteが入る」, en marks rows 3 / 4 "(Final)"; KCNav: gauge-3 final only (the
// final pool is P3 / P4 only, gauge 2 0 / 23591).
const J_G2 = [
  { idx: 1, drop: true, source: W('J', 'パターン3（軽母入り：第3ゲージ最終形態のみ，ww「最終形態でJマスに軽母ヌ級eliteが入る」；KCNav 第2ゲージ 0/23591）') },
  { idx: 0, drop: true, source: W('J', 'パターン4（軽母入り：第3ゲージ最終形態のみ）') },
];
const J_G3 = [
  { idx: 3, phases: ['pre', 'post'], source: W('J', 'パターン1（リ級fs、ヘ級fs、ロ級後期型e、イ級後期型、イ級×2）') },
  { idx: 2, phases: ['pre', 'post'], source: W('J', 'パターン2（リ級fs、ヘ級fs、ロ級後期型e×2、イ級後期型×2）') },
  { idx: 1, phases: ['final'], source: W('J', 'パターン3 最終形態（軽母ヌ級elite 1523，制空 24/36/72）/ en (Final)') },
  { idx: 0, phases: ['final'], source: W('J', 'パターン4 最終形態（軽母ヌ級elite(艦載機白) 1762，制空 69/104/207）/ en (Final)') },
];
// R (増援機動部隊, gauge 3 only): zh 4 patterns = ww P4 (idx 0), P3 (idx 1), P2 (idx 2), P1 (idx 3). KCNav adds two patterns (extra idx 4 /
// 5) and shows a final-form pool (P4 + extra 5) distinct from the pre pool (P1 ~ P3 + extra 4).
const EXTRA_R = [
  { ships: [1777, 1594, 1591, 1575, 1575, 1501], formation: 3, formations: [3], weight: 1, phases: ['pre', 'post'], source: `${W('R', 'KCNav 追加（軽母ヌ級、ネ級、ツ級、イ級後期型×2、イ級；wiki 未記載）')}：第3ゲージ前段 31/384` },
  { ships: [1778, 1777, 1594, 1591, 1575, 1575], formation: 3, formations: [3], weight: 1, phases: ['final'], source: `${W('R', 'KCNav 追加（軽母ヌ級改、軽母ヌ級、ネ級、ツ級、イ級後期型×2；wiki 未記載）')}：第3ゲージ最終形態 20/60` },
];
const R_WIKI = [
  { idx: 0, phases: ['final'], source: W('R', 'パターン4（ヌ級改e×2、ネ級e、ツ級e、ロ級後期型e×2，制空 264/394/792）；KCNav 只在最終形態出现（40/60，前段 0/384）') },
  { idx: 1, phases: ['pre', 'post'], source: W('R', 'パターン3（ヌ級改e、ヌ級e、ネ級e、ツ級e、イ級後期型×2）') },
  { idx: 2, phases: ['pre', 'post'], source: W('R', 'パターン2（ヌ級e、ネ級e、ツ級e、ロ級後期型e、イ級後期型×2）') },
  { idx: 3, phases: ['pre', 'post'], source: W('R', 'パターン1（ヌ級e×2、ネ級、ツ級、イ級後期型×2）') },
];
// T (gauge-3 boss 残存部隊旗艦): zh idx 4 = ww P1 (バタビア沖棲姫(A) 1898), idx 1 = P2 ((B) 1899), idx 2 = P3 最終形態 (-壊(A) 1901), idx 0 =
// P4 最終形態 (-壊(B) 1902), idx 5 = P5 クリア後 (-壊(A)), idx 3 = P6 クリア後 (-壊(B)). ww 「ゲージ破壊後は駆逐艦が1隻減って4隻編成」.
// P5 escorts: zh ヘ級elite 1519 + イ級後期型 1575 + イ級 1501 = KCNav (529 / 529 battles); ww + en イ級後期型×2 rejected.
// P4 escorts: ww + zh ロ級後期型elite 1622 ×2 = KCNav; en イ級後期型elite 1621 ×2 rejected.
const T_RULES = [
  { idx: 4, phases: ['pre'], source: W('T', 'パターン1（バタビア沖棲姫(A) 1898、ヘ級fs、イ級後期型×2；ww HQ ～119?）/ en / zh') },
  { idx: 1, phases: ['pre'], source: W('T', 'パターン2（バタビア沖棲姫(B) 1899、ヘ級fs、ツ級、イ級後期型×2；ww HQ 113?～120；装甲 233）') },
  { idx: 2, phases: ['final'], source: W('T', 'パターン3 最終形態（-壊(A) 1901；ww HQ ～119?）/ en (Final)') },
  { idx: 0, phases: ['final'], source: W('T', 'パターン4 最終形態（-壊(B) 1902、ヘ級fs、ツ級e、ロ級後期型e×2；ww HQ 117?～120；装甲 244）/ en (Final)') },
  { idx: 5, phases: ['post'], source: W('T', 'パターン5 クリア後（-壊(A)；随伴按 zh = KCNav：ヘ級elite、イ級後期型、イ級；ww+en 的 イ級後期型×2 不符）') },
  { idx: 3, phases: ['post'], source: W('T', 'パターン6 クリア後（-壊(B)、ヘ級fs、イ級後期型×2；ww HQ 112?～120）/ en (Clear)') },
];

// ---- KCNav tables (withKcnav; shares in % of the node's battles; wh bands [maxHq, share, { final: share }?]) -------------------
// Bands where a pattern is excluded by its HQ bound repeat a neighbouring value (never drawn). n per band in each note.
const B_FW = { 0: [64, 36], 1: [67, 33], 2: [67, 33], 3: [62, 38], 4: [60, 40] };   // 梯形 : 単横 (all gauges pooled)
const KC_K = { hq: { 0: STRONG, 1: STRONG, 2: WEAK, 3: WEAK }, fw: { 1: [71, 29], 3: [72, 28] } };
const KC_M = { hq: { 0: STRONG, 1: WEAK }, fw: { 0: [61, 20, 20], 1: [63, 18, 19] } };
const KC_J = { hq: { 0: STRONG, 1: WEAK, 2: STRONG, 3: WEAK }, fw: { 2: [65, 35], 3: [65, 35] } };
const KC_Q = { hq: { 0: WEAK, 1: WEAK, 2: STRONG, 3: STRONG, 4: WEAK, 5: STRONG } };
const KC_1 = {
  A: { n: 46653, win: `${WIN} 第1ゲージ`, w: { 2: 60.3, 3: 10.1, 4: 29.6 }, hq: { 3: WEAK, 4: STRONG },
    wh: { 2: [[110, 34], [119, 49], [120, 65]], 3: [[110, 66], [119, 34.6], [120, 34.6]], 4: [[110, 16.5], [119, 16.5], [120, 35]] },
    note: 'HQ 分段 ≤110 n=4112 / 111~119 n=5743 / 120 n=36798（≤102 n=34：パターン1 23 / パターン2 11）' },
  B: { n: 20941, win: `${WIN} 第1ゲージ`, w: { 0: 20.9, 1: 34.7, 2: 30.9, 3: 12.4, 4: 1.2 }, fw: B_FW, hq: { 0: STRONG, 4: WEAK },
    wh: { 0: [[110, 12.2], [119, 12.2], [120, 23.6]], 1: [[110, 21.8], [119, 29.3], [120, 36.4]], 2: [[110, 37.1], [119, 32.3], [120, 30.2]], 3: [[110, 31.1], [119, 21], [120, 9.8]], 4: [[110, 10], [119, 5.3], [120, 5.3]] },
    note: 'HQ 分段 ≤110 n=1056 / 111~119 n=2752 / 120 n=17133' },
  C: { n: 351, win: `${WIN} 第1ゲージ`, w: { 0: 8.5, 1: 77.8, 2: 0.6, 3: 13.1 }, fw: { 1: [68, 32], 3: [73, 27] }, hq: { 2: WEAK, 3: WEAK },
    wh: { 0: [[119, 3.2], [120, 9.7]], 1: [[119, 19.4], [120, 90.3]], 2: [[119, 3.2], [120, 3.2]], 3: [[119, 74.2], [120, 74.2]] },
    note: 'HQ 分段 ≤119 n=62 / 120 n=289' },
  D: { n: 18779, win: `${WIN} 第1ゲージ`, w: { 0: 8.9, 1: 78.6, 2: 1.3, 3: 11.3 }, fw: { 1: [66, 34], 3: [67, 33] }, hq: { 0: STRONG, 1: STRONG, 2: WEAK, 3: WEAK },
    wh: { 0: [[110, 4.3], [119, 4.3], [120, 10.3]], 1: [[110, 43.8], [119, 43.8], [120, 89.7]], 2: [[110, 11], [119, 4.9], [120, 4.9]], 3: [[110, 89], [119, 47], [120, 47]] },
    note: 'HQ 分段 ≤110 n=995 / 111~119 n=2619 / 120 n=15165（≤102 n=32：パターン1 29 / パターン2 3）' },
  E: { n: 149, win: `${WIN} 第1ゲージ`, w: { 0: 11.4, 1: 6.7, 2: 41.6, 3: 40.3 }, fw: { 2: [64, 36], 3: [65, 35] }, hq: { 1: WEAK, 3: WEAK },
    wh: { 0: [[119, 4.7], [120, 20.3]], 1: [[119, 11.8], [120, 11.8]], 2: [[119, 12.9], [120, 79.7]], 3: [[119, 70.6], [120, 70.6]] },
    note: 'HQ 分段 ≤119 n=85 / 120 n=64' },
  G: { n: 15216, win: `${WIN} 第1ゲージ`, w: { 0: 53.6, 1: 35.1, 2: 6.6, 3: 4.7 }, fw: { 1: [69, 31], 3: [69, 31] }, hq: { 0: STRONG, 1: STRONG, 2: WEAK, 3: WEAK },
    wh: { 0: [[110, 28.8], [119, 28.8], [120, 60.4]], 1: [[110, 19.2], [119, 19.2], [120, 39.6]], 2: [[110, 55.5], [119, 31.3], [120, 31.3]], 3: [[110, 44.5], [119, 20.7], [120, 20.7]] },
    note: 'HQ 分段 ≤110 n=672 / 111~119 n=2004 / 120 n=12540' },
  K: { n: 14921, win: `${WIN} 第1ゲージ`, ...KC_K,
    note: '前段 n=7442（P2 89.3 / P1 10.7），最終形態 n=7479（P4 89.4 / P3 10.6）；HQ≤110 n=652 只有 P1/P3，111~119 n=1973 四种各约 25%，120 n=12347 只有 P2/P4 → HQ 界限 + 等权' },
};
const KC_2 = {
  A: { n: 33051, win: `${WIN} 第2ゲージ`, w: { 2: 58.4, 3: 7.7, 4: 33.9 }, hq: { 3: WEAK, 4: STRONG },
    wh: { 2: [[110, 38.7], [119, 49.5], [120, 61.2]], 3: [[110, 61.3], [119, 31.5], [120, 31.5]], 4: [[110, 18.9], [119, 18.9], [120, 38.8]] },
    note: 'HQ 分段 ≤110 n=1771 / 111~119 n=4644 / 120 n=26636' },
  B: { n: 32058, win: `${WIN} 第2ゲージ`, w: { 0: 21.1, 1: 34.6, 2: 31, 3: 12.1, 4: 1.2 }, fw: B_FW, hq: { 0: STRONG, 4: WEAK },
    wh: { 0: [[110, 11.8], [119, 11.8], [120, 23.9]], 1: [[110, 22.8], [119, 29], [120, 36.2]], 2: [[110, 38], [119, 33.6], [120, 30.2]], 3: [[110, 29.4], [119, 20], [120, 9.8]], 4: [[110, 9.9], [119, 5.8], [120, 5.8]] },
    note: 'HQ 分段 ≤110 n=1424 / 111~119 n=4465 / 120 n=26169' },
  C: { n: 133, win: `${WIN} 第2ゲージ`, w: { 0: 10.5, 1: 80.5, 3: 9 }, fw: { 1: [68, 32], 3: [73, 27] }, hq: { 2: WEAK, 3: WEAK },
    wh: { 0: [[119, 5.9], [120, 12.1]], 1: [[119, 22], [120, 87.9]], 2: [[119, 12.7], [120, 12.7]], 3: [[119, 59.3], [120, 59.3]] },
    note: 'HQ 分段 120 n=116；≤119 第2ゲージ仅 n=17 → 三段血条合并 n=118' },
  // D gauge 2: final = P4 (idx 0) / P2 (idx 2) only; pre = total - final (HQ <= 110 / 120 pre ratios of gauges 1 + 3)
  D: { n: 30657, win: `${WIN} 第2ゲージ`, w: { 0: 29.1, 1: 59.2, 2: 3.9, 3: 7.7 }, fw: { 1: [66, 34], 3: [67, 33] }, hq: { 0: STRONG, 1: STRONG, 2: WEAK, 3: WEAK },
    wh: { 0: [[110, 4.6, { final: 50.1 }], [119, 4.6, { final: 50.1 }], [120, 10.1, { final: 100 }]], 1: [[110, 43.1], [119, 43.1], [120, 89.9]], 2: [[110, 10, { final: 100 }], [119, 6.1, { final: 49.9 }], [120, 6.1, { final: 49.9 }]], 3: [[110, 90], [119, 46.1], [120, 46.1]] },
    note: '最終形態 n=7810（P4 88.4 / P2 11.6，P3/P1 0 场）；前段 = 总数 − 最終形態：≤110 n≈997 / 111~119 n≈3175 / 120 n≈18675；最終形態 ≤110 n≈373（P2）/ 111~119 n≈1070（P4 50.1 / P2 49.9）/ 120 n≈6367（P4）；HQ≤110 与 120 的前段拆分按第1+第3ゲージ比例' },
  E: { n: 39, win: `${WIN} 第2ゲージ`, w: { 0: 10.3, 1: 15.4, 2: 23.1, 3: 51.3 }, fw: { 2: [64, 36], 3: [65, 35] }, hq: { 1: WEAK, 3: WEAK },
    wh: { 0: [[119, 6.9], [120, 19.4]], 1: [[119, 20.7], [120, 20.7]], 2: [[119, 3.4], [120, 80.6]], 3: [[119, 69], [120, 69]] },
    note: 'HQ 分段 ≤119 n=29；120 第2ゲージ仅 n=10 → 三段血条合并 n=129' },
  G: { n: 6575, win: `${WIN} 第2ゲージ`, w: { 0: 17.7, 1: 70.2, 2: 2.5, 3: 9.6 }, fw: { 1: [69, 31], 3: [69, 31] }, hq: { 0: STRONG, 1: STRONG, 2: WEAK, 3: WEAK },
    wh: { 0: [[110, 8.5], [119, 8.5], [120, 20.3]], 1: [[110, 37.8], [119, 37.8], [120, 79.7]], 2: [[110, 20.8], [119, 11], [120, 11]], 3: [[110, 79.2], [119, 42.6], [120, 42.6]] },
    note: 'HQ 分段 ≤110 n=289 / 111~119 n=938 / 120 n=5348（最終形態 n=31，与前段无差异）' },
  J: { n: 23591, win: `${WIN} 第2ゲージ`, ...KC_J,
    note: 'P2 88.5 / P1 11.5；HQ≤110 n=1051 只有 P1，111~119 n=3219 P2 48.3 / P1 51.7，120 n=19321 只有 P2 → HQ 界限 + 等权' },
  K: { n: 181, win: `${WIN} 第2ゲージ`, ...KC_K, note: 'P1 55.8 / P2 44.2（第1ゲージ破壊後）；第2+第3ゲージ HQ120 n=63 全为 P2 → 界限同第1ゲージ（P1 的高份额来自低 HQ），等权' },
  L: { n: 174, win: `${WIN} 第2ゲージ`, w: { 0: 75.3, 1: 24.7 }, fw: { 0: [46, 25, 29], 1: [55, 22, 24] }, note: 'HQ 未分样' },
  M: { n: 6242, win: `${WIN} 第2ゲージ`, ...KC_M,
    note: 'P2 89.2 / P1 10.8；HQ≤110 n=264 只有 P1（≤102 n=8），111~119 n=792 P2 48.5 / P1 51.5，120 n=5186 只有 P2 → HQ 界限 + 等权' },
  N: { n: 159, win: `${WIN} 第2ゲージ`, w: { 0: 3.8, 1: 8.8, 2: 18.9, 3: 17.6, 4: 31.4, 5: 17.6, 6: 1.9 }, fw: { 4: [69, 31], 5: [59, 41], 6: [59, 41] }, note: 'HQ 未分样' },
  Q: { n: 21598, win: `${WIN} 第2ゲージ`, ...KC_Q, w: { 0: 40, 1: 60, 2: 40, 3: 60 },
    note: '前段 n=14611（P3 53.1 / P4 35.7 / P1 6.7 / P2 4.4），最終形態 n=6987（P6 88.7 / P5 11.3）；HQ≤110 n=952 只有 P1/P2/P5，111~119 n=2908 强弱各半，120 n=17738 只有 P3/P4/P6；集積地棲姫II : II-壊 ≈ 60 : 40（≤110 61.8 / 111~119 59.7 / 120 59.8）；最終形態等权；ゲージ破壊後（第3ゲージ n=117、破图后 n=260）只有 P4/P2' },
};
const KC_3 = {
  // A gauge 3: final pool = P3 (idx 4) / P4 (idx 0) (HQ >= 111) and P2 (idx 2) / en row 4 (idx 1) (HQ <= 119); final HQ 120 fetched
  // (n=32469); final HQ <= 110 split of P2 by the gauges 1 + 2 HQ <= 110 pre ratio P2 : P1
  A: { n: 55935, win: `${WIN} 第3ゲージ`, w: { 0: 21.7, 1: 1.2, 2: 23.8, 3: 2.5, 4: 50.9 }, hq: { 0: STRONG, 1: WEAK, 3: WEAK, 4: STRONG },
    wh: {
      0: [[110, 22.6], [119, 22.6], [120, 35.2]],
      1: [[110, 30.9], [119, 15.2], [120, 15.2]],
      2: [[110, 35.4, { final: 69.1 }], [119, 52.2, { final: 22.7 }], [120, 64.6, { final: 22.7 }]],
      3: [[110, 64.6], [119, 30], [120, 30]],
      4: [[110, 17.8, { final: 39.5 }], [119, 17.8, { final: 39.5 }], [120, 35.4, { final: 64.8 }]],
    },
    note: '最終形態 n=36192（P3 61.5 / P4 33.5 / P2 3.2 / en第4行 1.8；HQ120 n=32469：P3 64.8 / P4 35.2）；前段 = 总数 − 最終形態 n=19743（≈第1ゲージ）：≤110 n≈844 / 111~119 n≈2811 / 120 n≈16088；最終形態 ≤110 n≈648 / 111~119 n≈3075' },
  // B gauge 3: final pool = P5 (idx 0, HQ >= 111) / P4 (idx 1, HQ <= 119 in the final form); final HQ 120 fetched (P5 7932 / 7932)
  B: { n: 28494, win: `${WIN} 第3ゲージ`, w: { 0: 44.2, 1: 27.7, 2: 19.5, 3: 7.9, 4: 0.7 }, fw: B_FW, hq: { 0: STRONG, 4: WEAK },
    wh: {
      0: [[110, 12.4, { final: 49.6 }], [119, 12.4, { final: 49.6 }], [120, 23.9, { final: 100 }]],
      1: [[110, 22.3, { final: 100 }], [119, 32.9, { final: 50.4 }], [120, 36.3, { final: 50.4 }]],
      2: [[110, 35.4], [119, 31.2], [120, 29.8]],
      3: [[110, 31.7], [119, 18.9], [120, 10]],
      4: [[110, 10.6], [119, 4.7], [120, 4.7]],
    },
    note: '最終形態 n=10125（P5 86.0 / P4 14.0；HQ120 n=7932 全为 P5）；前段 = 总数 − 最終形態 n=18369（≈第1ゲージ）：≤110 n≈789 / 111~119 n≈2709 / 120 n≈14871；最終形態 ≤110 n≈631（P4）/ 111~119 n≈1562（P5 49.6 / P4 50.4）；HQ≤110 的前段 P4 按第1+第2ゲージ比例' },
  C: { n: 169, win: `${WIN} 第3ゲージ`, w: { 0: 30.2, 1: 55, 2: 7.7, 3: 7.1 }, fw: { 1: [68, 32], 3: [73, 27] }, hq: { 2: WEAK, 3: WEAK },
    wh: { 0: [[119, 12.8], [120, 35.4]], 1: [[119, 23.1], [120, 64.6]], 2: [[119, 33.3], [120, 33.3]], 3: [[119, 30.8], [120, 30.8]] },
    note: 'HQ 分段 ≤119 n=39 / 120 n=130' },
  D: { n: 27201, win: `${WIN} 第3ゲージ`, w: { 0: 8.7, 1: 78.9, 2: 1.2, 3: 11.2 }, fw: { 1: [66, 34], 3: [67, 33] }, hq: { 0: STRONG, 1: STRONG, 2: WEAK, 3: WEAK },
    wh: { 0: [[110, 5], [119, 5], [120, 9.9]], 1: [[110, 45.6], [119, 45.6], [120, 90.1]], 2: [[110, 9.3], [119, 4.6], [120, 4.6]], 3: [[110, 90.7], [119, 44.8], [120, 44.8]] },
    note: 'HQ 分段 ≤110 n=1352 / 111~119 n=4085 / 120 n=21764' },
  E: { n: 97, win: `${WIN} 第3ゲージ`, w: { 0: 12.4, 1: 7.2, 2: 59.8, 3: 20.6 }, fw: { 2: [64, 36], 3: [65, 35] }, hq: { 1: WEAK, 3: WEAK },
    wh: { 0: [[119, 4.8], [120, 18.2]], 1: [[119, 16.7], [120, 16.7]], 2: [[119, 31], [120, 81.8]], 3: [[119, 47.6], [120, 47.6]] },
    note: 'HQ 分段 ≤119 n=42 / 120 n=55' },
  G: { n: 1142, win: `${WIN} 第3ゲージ`, w: { 0: 17.2, 1: 67.4, 2: 3.1, 3: 12.3 }, fw: { 1: [69, 31], 3: [69, 31] }, hq: { 0: STRONG, 1: STRONG, 2: WEAK, 3: WEAK },
    wh: { 0: [[110, 9.5], [119, 9.5], [120, 20.3]], 1: [[110, 36.5], [119, 36.5], [120, 79.7]], 2: [[110, 19.4], [119, 11.1], [120, 11.1]], 3: [[110, 80.6], [119, 42.9], [120, 42.9]] },
    note: 'HQ 分段 ≤110 n=108 / 111~119 n=126 / 120 n=908' },
  J: { n: 25794, win: `${WIN} 第3ゲージ`, ...KC_J,
    note: '前段 n=16312（P2 88.7 / P1 11.3），最終形態 n=9482（P4 86.0 / P3 14.0）；HQ≤110 n=1226 只有 P1/P3，111~119 n=3899（前段 P2 1220 / P1 1168，最終形態 P4 736 / P3 775），120 n=20669 只有 P2/P4 → HQ 界限 + 等权' },
  K: { n: 75, win: `${WIN} 第3ゲージ`, ...KC_K, note: 'P1 82.7 / P2 17.3（破图后 n=51：P1 47 / P2 4）；第2+第3ゲージ HQ120 n=63 全为 P2 → 界限同第1ゲージ，等权' },
  L: { n: 27, win: `${WIN} 第3ゲージ`, w: { 0: 55.6, 1: 44.4 }, fw: { 0: [46, 25, 29], 1: [55, 22, 24] }, note: 'HQ 未分样' },
  M: { n: 1047, win: `${WIN} 第3ゲージ`, ...KC_M, note: 'P2 89.7 / P1 10.3；HQ120 n=882 只有 P2（界限按第2ゲージ）' },
  N: { n: 861, win: `${WIN} 第3ゲージ`, w: { 0: 11.5, 1: 23.8, 2: 19.3, 3: 12.9, 4: 21.5, 5: 9.4, 6: 1.6 }, fw: { 4: [69, 31], 5: [59, 41], 6: [59, 41] }, note: 'HQ 未分样' },
  Q: { n: 117, win: `${WIN} 第3ゲージ`, hq: { 0: WEAK, 2: STRONG }, note: 'P4 94.0 / P2 6.0（破图后 cleared=1 n=260：P4 93.5 / P2 6.5）；HQ 界限按第2ゲージ，等权' },
  R: { n: 444, win: `${WIN} 第3ゲージ`, w: { 0: 66.7, 1: 55.5, 2: 26.8, 3: 9.6, 4: 8.1, 5: 33.3 },
    note: '前段 n=384（P3 55.5 / P2 26.8 / P1 9.6 / 追加4 8.1），最終形態 n=60（P4 66.7 / 追加5 33.3）；出现率为各阶段内份额，HQ 未分样' },
  T: { n: 26168, win: `${WIN} 第3ゲージ + 破图后`, hq: { 0: STRONG, 1: STRONG, 2: WEAK, 3: STRONG, 4: WEAK, 5: WEAK },
    note: '前段 n=14984（P2 88.9 / P1 11.1），最終形態 n=8394（P4 86.6 / P3 13.4），破图后 cleared=1 n=2790（P6 81.0 / P5 19.0）；HQ≤110 只有 P1/P3/P5（n=1074 / 破图后 266），111~119 各阶段强弱各半（前段 1071 : 1064，最終形態 630 : 658，破图后 219 : 263），120 只有 P2/P4/P6（n=18881 / 破图后 2042）→ HQ 界限 + 等权' },
};

// ---- nodes -----------------------------------------------------------------------------------------------------------------
// Empty nodes are not in the zh data (no enemy table): F / H / O 能動分岐, I / P 「敵影を見ず」, S 「敵影を見ず」 dead end.
const deadUnreach = (extra = {}) => ({ ...extra, isDeadEnd: true, unreachable: true });

const WARN_SPLIT = '7-5 为三段血条（K 击沉 2 次 → Q 击破 3 次 → T 击沉 3 次，每月重置），本模拟按血条拆为 7-5-1 / 7-5-2 / 7-5-3；不可用基地航空队与支援舰队（ww「通常艦隊編成限定」）。';
const WARN_BONUS = '7-5 史実補正（攻撃力：スラバヤ沖組 B/C/D/E/J ×1.08、G/K/L/M ×1.13、Q ×1.14；バタビア沖組 B/C/D/E/J ×1.06、N/R/T ×1.15；Houston/Perth B/C/D/E/J ×1.14、其余 ×1.13~1.15）已按 ww 名单模拟为全部改造形态的キャップ後伤害倍率（作用位置 / 是否含基地航空队未写明 ?）；命中补正未模拟。';

// Historical (史実) attack bonus per node (Wave 51; ww 7-5「史実補正」table, 攻撃力補正 column, sources: ww footnotes 7 / 8 (tweet
// 23/01/21, enWiki 23/2/18)). Members by ww's lists, matched by remodel root (every remodel form "?": ww names no forms).
// Applied by combat.js calcHistoricalMult / applyDamage (post-cap "?").
const HB_SURABAYA = [64, 62, 63, 65, 94, 16, 15, 457, 459, 36, 37, 55, 190, 20, 181, 186, 56, 44, 45, 405, 46, 413, 583, 76, 474, 102,
  451, 604]; // 足柄 妙高 那智 羽黒 漣 潮 曙 山風 江風 雷 電 神通 初風 雪風 天津風 時津風 那珂 村雨 夕立 春雨 五月雨 朝雲 峯雲 龍驤 松風 千歳 瑞穂 De Ruyter
const HB_BATAVIA = [53, 472, 473, 475, 9, 10, 32, 33, 964, 28, 29, 23, 34, 35, 481, 6, 70, 120, 14, 621, 161];
// 名取 朝風 春風 旗風 吹雪 白雪 初雪 叢雲 白雲 皐月 文月 由良 暁 響 水無月 長月 最上 三隈 敷波 神州丸 あきつ丸
const HB_BOTH = [595, 613]; // Houston, Perth (上記両海戦)
const hbNodes = (letters, groups) => Object.fromEntries(letters.map((n) => [n, groups]));
const HISTORICAL_BONUS = {
  ...hbNodes(['B', 'C', 'D', 'E', 'J'], [{ roots: HB_SURABAYA, mult: 1.08 }, { roots: HB_BATAVIA, mult: 1.06 }, { roots: HB_BOTH, mult: 1.14 }]),
  ...hbNodes(['G', 'K', 'L', 'M'], [{ roots: HB_SURABAYA, mult: 1.13 }, { roots: HB_BOTH, mult: 1.13 }]),
  Q: [{ roots: HB_SURABAYA, mult: 1.14 }, { roots: HB_BOTH, mult: 1.14 }],
  ...hbNodes(['N', 'R', 'T'], [{ roots: HB_BATAVIA, mult: 1.15 }, { roots: HB_BOTH, mult: 1.15 }]),
};
const WARN_D = '7-5 D 点「(軽巡+駆逐)0でE」按 ww 原文（海防不计入）；ww 评论区各有一例实测分别符合「计入/不计入海防」，KCNav 没有「含海防、无轻巡/驱逐」的编成记录，无法判定，此类编成可能与实际不符。';
const WARN_HQ = '7-5 敌编成出现率与 HQ 界限按 KCNav（2024-11~2026-11）：弱编成只在 HQ≤119、强编成只在 HQ≥111 出现（KCNav 只分 ≤110 / 111~119 / 120 三段，111~119 内的确切界限未定）；HQ 111~119 两者并存：Boss 与 J / M 约各半（等权），A~G 按实测混合比例；L / N / R 点未按 HQ 分样。';

module.exports = {
  baseMapId: '7-5',
  maelstrom: {},
  extraComps: {
    '7-5-1': { A: EXTRA_A },
    '7-5-2': { A: EXTRA_A },
    '7-5-3': { A: EXTRA_A, R: EXTRA_R },
  },
  compRules: {
    '7-5-1': withKcnav({ A: A_WIKI(false), B: B_WIKI(false), C: C_WIKI, D: D_WIKI(false), G: G_WIKI, M: M_WIKI, N: N_WIKI, K: [...K_PRE, ...K_FINAL] }, KC_1),
    '7-5-2': withKcnav({ A: A_WIKI(false), B: B_WIKI(false), C: C_WIKI, D: D_WIKI(true), G: G_WIKI, M: M_WIKI, N: N_WIKI, K: K_AFTER, J: J_G2, Q: [...Q_PRE, ...Q_FINAL] }, KC_2),
    '7-5-3': withKcnav({ A: A_WIKI(true), B: B_WIKI(true), C: C_WIKI, D: D_WIKI(false), G: G_WIKI, M: M_WIKI, N: N_WIKI, K: K_AFTER, J: J_G3, Q: Q_AFTER, R: R_WIKI, T: T_RULES }, KC_3),
  },
  resourceGains: {},
  poiCells: {},
  routeShipGroups: {},
  defs: [
    {
      id: '7-5-1', name: '7-5-1 爪哇岛海域 (P1)', targetAirAS: 0, targetAirASPlus: 0, losCn: 0, losReq: 0,
      isEO: true, hasPhases: true, gauge: { kills: 2, clearRank: null }, // ww 「ボス艦隊旗艦の撃沈で1/2減少」
      nodeOverrides: {
        F: { type: 'empty' },                       // 能動分岐 on the map, fixed to G on gauge 1 (see header)
        H: { type: 'empty' },                       // 能動分岐 on the map, fixed to K on gauge 1
        I: deadUnreach({ type: 'empty' }),          // exists, but its exits L / M appear only with gauge 2
        J: deadUnreach(),                           // exists, but its exits N / O appear only with gauge 2
        K: { type: 'boss' },
        L: deadUnreach(), M: deadUnreach(), N: deadUnreach(),
        Q: deadUnreach({ type: 'battle' }),         // gauge-2 boss: not present yet (one boss per def)
        R: deadUnreach(),
        T: deadUnreach({ type: 'battle' }),         // gauge-3 boss: not present yet
      },
      mapWarnings: [WARN_SPLIT, WARN_D, WARN_BONUS, WARN_HQ],
      historicalBonus: HISTORICAL_BONUS,
      route: route751,
    },
    {
      id: '7-5-2', name: '7-5-2 爪哇岛海域 (P2)', targetAirAS: 174, targetAirASPlus: 348, losCn: 4, losReq: 0,
      routeLosSaturation: { below: 53, atLeast: 55 }, // I 53~55. Wave 67: LoS < below / >= atLeast route alike (census sharing; verify_wave67_census.js)
      // Q: ww 「確定優勢ラインは制空値171以上」 (P4 / P5 / P6 制空 114 -> 優勢 171, 確保 342; en 171 / 342). Wave 62: KCNav measures 116
      // for these patterns (air-state inversion over 338 decisive battles, see the Q comps above) -> 優勢 174, 確保 348 (= 116 x 1.5 /
      // x 3; the local enemy data gives 116 too). The 1922 patterns P1 / P3 measure 96 vs ww 95 (unresolved). The boss route needs no LoS;
      // only the gimmick detour (I, Cn4 55) checks it, so losReq stays 0 (no optimizer top-up for the boss route).
      isEO: true, hasPhases: true, gauge: { kills: 3, clearRank: null }, // ww 「ボス艦隊旗艦(陸上型)の破壊で1/3減少」
      choices: CHOICES_2,
      nodeOverrides: {
        F: { type: 'empty', activeBranch: ['G', 'J'] },
        H: { type: 'empty', activeBranch: ['I', 'K'] },
        I: { type: 'empty' },
        K: { type: 'battle', isDeadEnd: true },     // gauge-1 boss already destroyed: terminal non-gauge battle
        M: { isDeadEnd: true },                     // gimmick node (S-rank once unlocks R~T); terminal
        O: { type: 'empty', activeBranch: ['P', 'Q'] },
        P: { type: 'empty', isDeadEnd: true },      // R / S / T not present before the gimmick + gauge 2 -> dead end
        Q: { type: 'boss' },
        R: deadUnreach(),
        T: deadUnreach({ type: 'battle' }),         // gauge-3 boss: not present yet
      },
      mapWarnings: [
        WARN_SPLIT,
        '7-5 第三血条开放机关：第一血条破坏后于 M 点 S 胜 1 次（F 选 G、H 选 I；I 点索敌 Cn4 ≥55 直达 M，53~54 随机经 L，≤52 经 L；KCNav HQ120 校正，ww 为 59 / 53~58），第二血条破坏后 R~T 出现。模拟器不追踪机关进度；可用 --route-choice F=G,H=I 模拟 M 点出击（I 点随机按 KCNav：53.x 约 1/3、54.x 约 2/3 直达 M；KCNav 在 55~60 仍有约 4% 去 L，符合 ww 评论「阈值随编成变化」，未模拟）。',
        WARN_D,
        'Q 点为陆基 Boss（砲台小鬼旗舰 + 飛行場姫 + 集積地棲姫II + PT 小鬼群），对陆装备效果依引擎现有实现；对 PT 命中（0.42 公式 − PT 回避）与伤害（0.3P+√P+10 × 对 PT 装备补正，航空 ×0.5/0.8）已模拟，天雾改二对 PT 补正与优先攻击未模拟。',
        WARN_BONUS,
        WARN_HQ,
      ],
      historicalBonus: HISTORICAL_BONUS,
      route: route752,
    },
    {
      id: '7-5-3', name: '7-5-3 爪哇岛海域 (P3)', targetAirAS: 0, targetAirASPlus: 0, losCn: 4,
      // P: >= 63 avoids the random S (56~63: staircase, 56.x 7/8 S ... 62.x 1/8 S); the R detour needs the same LoS. Boss T and the main route have no enemy air
      // (J final 69 / R are off the light route) -> targetAirAS 0 (estimateRouteAirTarget covers J / R per fleet).
      losReq: 63,
      routeLosSaturation: { below: 53, atLeast: 63 }, // I 53~55, R 56~63. Wave 67: LoS < below / >= atLeast route alike (census sharing; verify_wave67_census.js)
      losTarget: 'route',
      isEO: true, hasPhases: true, gauge: { kills: 3, clearRank: null }, // ww 「ボス艦隊旗艦の撃沈で1/3減少」, 3回撃沈で海域クリア
      choices: CHOICES_3,
      nodeOverrides: {
        F: { type: 'empty', activeBranch: ['G', 'J'] },
        H: { type: 'empty', activeBranch: ['I', 'K'] },
        I: { type: 'empty' },
        K: { type: 'battle', isDeadEnd: true },
        M: { isDeadEnd: true },
        O: { type: 'empty', activeBranch: ['P', 'Q'] },
        P: { type: 'empty' },
        Q: { type: 'battle', isDeadEnd: true },     // gauge-2 boss already destroyed: terminal non-gauge battle
        S: { type: 'empty', isDeadEnd: true },
        T: { type: 'boss' },
      },
      mapWarnings: [
        WARN_SPLIT,
        '7-5-3 需先完成机关（M 点 S 胜 1 次）且第二血条已破坏，模拟器不检查。',
        '7-5 P 点索敌（Cn4，HQ120）：<56 固定去 S、56~63 随机去 S（比例未知，按整数阶梯：56.x 7/8 … 62.x 1/8 去 S）、≥63 按编成分歧（带内比例未定：KCNav 57~62.9 实际通过 19/28，阶梯约预测 12，偏低，更像随编成变化的阈值）。下限按 zh 56（KCNav HQ120 在 57.1/57.7 有通过，ww 的 58 不符），上限按 ww 63（KCNav 62.1 仍去 S，zh 的 62 不符）；en 为 Cn3 ≥55。HQ<120 时 ww 建议留 +1 余量。ww 评论另报阈值随编成变化（2025-01-24「編成によって索敵スコアの閾値が異なるらしい」；2026-06-30 最速编成索敌 68 仍未通过 P；KCNav HQ120 在 63~72 有 4/260 去 S，未模拟）。',
        WARN_D,
        WARN_BONUS,
        WARN_HQ,
      ],
      historicalBonus: HISTORICAL_BONUS,
      route: route753,
    },
  ],
};
