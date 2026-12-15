'use strict';

// Wave 61: 5-6 ラバウル方面海域 / 拉包尔方面海域 (implemented 2026-05-29, ☆13, unlocked by clearing 5-5; ビスマルク海海戦 /
// ラバウル空襲). A transport gauge, a gimmick and two kill gauges, split like 7-5 into one def per gauge:
//   5-6-1 = gauge 1 (transport gauge TP 280, boss G); start 1 only. Its 'post' phase is the gimmick state (see GIMMICK below).
//   5-6-2 = gauge 2 (boss N, 2 flagship kills); start 2 and I~Q2 exist (gimmick done); S~Z do not exist yet.
//   5-6-3 = gauge 3 (boss Z, 3 flagship kills; the 3rd is the final form); G and N are terminal normal battles.
// All three share data/map_nodes.json '5-6' (one zh page with three boss-coloured nodes G, N, Z).
// Sources (saved copies 2026-12-06, %TEMP%\kcw\m56\src\, FETCH_LOG.txt; spec %TEMP%\kcw\m56\spec_5-6.md + spec_5-6_comps.json):
//   ww = https://wikiwiki.jp/kancolle/%E5%8D%97%E6%96%B9%E6%B5%B7%E5%9F%9F/5-6 (Last-modified 2026-12-06; ルート分岐法則更新日 2026/07/01;
//        the routing table is a translation of en's, ww comment 2026-07-01 23:35) -- primary
//   en = https://en.kancollewiki.net/World_5/5-6 (oldid 215358, 2026-08-27; enemy tables carry PoiDB counts)
//   zh = https://zh.kcwiki.cn/wiki/南方海域/5-6 (oldid 191893, 2026-11-11; routing 转自 NGA 梦美 pid=869961817) = data/kcwiki_maps/5-6.html
//   KC3Kai edges.json "World 5-6" (MIT): 48 edges; edge number = cell id = KCNav's edge number (identical lists).
//   KCNav (tsunkit.net routing API, window 2026-05-29~2026-12-06 = the map's whole life, 247 requests; summary data/kcnav/5-6.json,
//        notes %TEMP%\kcw\m56\kcnav\notes.md): routing rows per branch, LoS histograms, per-gauge / phase comp tables.
// Edges (KC3 = KCNav): Start1->A1|A2|A, A1->A2, A->B|C2, A2->B|C, B->C1|C2|C, C1->C2|C, C2->D, D->E, E->F|G, C->H, H->R,
//   Start2->I, I->J|O (能動分岐), J->K1|K, K1->K, K->K2|L, K2->L, L->M|N, O->P|Q (能動分岐), P->Q1, Q->Q2|U|W, Q1->S|T|Q2, Q2->T|V,
//   U->X, V->W|X, W->X, X->Y|Z. (KC3 edge 35 Start2->Start2 = KCNav's start-2 entry, not a node.) Edge numbers follow the unlock
//   stages: 1~17 gauge 1, 18~19 (C->H, H->R) after gauge 1, 20~34 after the gimmick, 36~48 gauge 3 -> on gauge 2 Q1 / Q2 have no
//   exits (terminal) and Q->Q2 is forced (ww 「第二ゲージ破壊前はQ2」).
//   Terminals: F, G (5-6-1 boss; later a normal battle), R, M, N, S, T, Y, Z; on gauge 2 also Q1 / Q2.
// Node types (ww 敵編成, en colours, KCNav colours): A / A1 / A2 / J / P / Q / U / V / L battles (A P2/P3, A1, A2, J P2/P3, Q P2/P3,
//   V P2 contain submarines: mixed surface + sub), B / H / K / Q2 / W pure-sub ASW battles, C2 PT-imp battle (PT小鬼群 1637~1640),
//   C / C1 / D air raids (飛行場姫 land-base fleet, identical table on the three nodes), K1 / K2 / Q1 / X air raids (carrier
//   fleets; X = 南太平洋空母棲姫, final form tied to Z), G / N / Z bosses, E 揚陸地点 (landing point, no battle; KCNav colour 6 /
//   event 9; zh's 「E为空袭战」 is a typo, its route line says 「E（运输点）」), R gimmick goal (no battle; KCNav colour 8), F / M / S / Y
//   敵影を見ず dead ends, I / O 能動分岐 (KCNav colour 91). No maelstrom, resource, night-start or aerial-battle node (ww / en / zh).
// Start points: ww / en 「スタート2開放前はスタート1 / 開放後は 戦艦級2以上かつ低速艦1以上、または(水母+揚陸)1以上でスタート1、それ以外は
//   スタート2」. zh adds 「DE>=2 从1出发」 (zh only; KCNav: none of the 33807 I-row runs (start 2) meets ww's start-1 condition, and
//   no I row has 2 DE -> zh's clause is neither confirmed nor refuted; not adopted). route('START') returns the first node (A1 / A2 /
//   A or I) as 6-4 / 6-5 do; start points are not nodes.
// Gauges: 1 = transport (ww 「輸送ゲージTP最大値：TP~280」, en "G TP requires 280 TP points", zh 「运输TP=280」): TP of the fleet at
//   E arrival (ww 「輸送揚陸マス到達時に大破している艦は、装備含め輸送量が一切カウントされない」), removed on an A or better at G (S full,
//   A = floor(0.7 × S), B 0); no final form (KCNav G at TP left <= 60 = >= 200). Declared as gauge { tp: 280, tpNode: 'E' } (the
//   transport-gauge engine reads it; no kills). 2 = N 「旗艦の撃沈で1/2減少」 -> { kills: 2 }. 3 = Z 「1/3減少」 -> { kills: 3 }.
//   GIMMICK: ww 「Rマス到達1回」 (en "Node R must be reached once", zh 「P1.5解密路线为 1-A-B-C-H-R … R点无战斗」), after gauge 1; it
//   opens start 2 and I~Q2. ww 「Rマスでは1-6のゴールと同じく戦闘が無いため、Hマスで大破しても進軍可能。(旗艦大破は別)」 -> H beforeGoal.
//   Where it is modelled: the gimmick state is "gauge 1 destroyed, start 2 still closed": every fleet starts at 1, C -> H -> R exists
//   and G is a normal battle -- that is 5-6-1's 'post' phase (its pools = KCNav's after-gauge-1 records; KCNav files these sorties
//   under gauge 2: H 0 battles on gauge 1, 1301 on gauge 2). In the transport phase H / R do not exist yet and C is a dead end:
//   the engine passes the run's phase in ctx.gaugePhase (routeKit.makeRouteCtx, Wave 61), and route561 ends at C when it is
//   'pre' / 'final'. The optimizer's route scans carry no phase (null) and keep C -> H -> R so that the gimmick target R stays
//   plannable (only fleets that cannot reach G pass C). `sim 5-6-1 --phase post --target-nodes R` / `opt 5-6-1 --obj nodeS --target-nodes R --phase post` plan the gimmick
//   sortie. R is also reachable on 5-6-2 / 5-6-3 for start-1 fleets (physically true after the gimmick). Gimmick progress is not
//   tracked. Monthly reset (ww タイムリミット 月末, en "Resets ... every month", zh) -> isEO (no medal; partial progress reset "?").
// Fleet: single fleet only; support expeditions allowed (ww 「南方海域なので支援艦隊は使用可能」); LBAS not usable (ww) -> no lbas def;
//   no sortie limits.
// Terms (ww 艦種表): 戦艦級 = BB + FBB + BBV (+ XBB), 正規空母 = CV + CVB, 空母系 = CV + CVB + CVL, 重巡級 = CA + CAV, 軽巡 = CL only,
//   駆逐 = DD only (海防 separate), 潜水 = SS + SSV, 高速(統一) = fast, 高速+ = fastPlus.
// Routing (ww primary; every branch replayed against KCNav, see below; "->" = decision):
//   * START (start 1): ww 「正規空母0 かつ 駆逐4以上でA / 揚陸1以上 かつ 駆逐2以上でA / 戦艦級2以上 かつ 駆逐2以下でA1 / 正規空母0 かつ
//     駆逐2以上でA2 / それ以外はA1」; en A = CV(B) 0 and ((DD+DE) >= 4 or DE >= 3 or (AV+AO+LHA) >= 2 with DD >= 2), A2 = CV(B) 0, DD >= 2,
//     (F)BB(V) >= 2 -> DD >= 3; zh = en without AO. ww's 揚陸 line is refuted by ww's own comment test (2026-08-14 熊野丸改 雲鷹改二
//     Gambier Bay Mk.II 吹雪改三護 時雨改三 天霧改二丁 -> A2) and its KCNav note; KCNav rows: ww 5517 / 23135 runs wrong (AV×2 fleets
//     -> A), en 0, zh 0 -> en.
//   * A: ww = en = zh 「重巡級を含み低速でB / (戦艦級+空母系+あきつ丸)0でC2 / それ以外はB」 (ww comment 2026-09-08: 日進 instead of
//     鳳翔 -> C2) -> as written (KCNav 0 mismatches; 3 LHA runs fit only as あきつ丸).
//   * A2: ww (corrected 2026-07-01) C = 高速統一, 正規空母0, (戦艦級+軽空母+重巡級) <= 2, 重巡級 <= 1, ((軽巡1 かつ 駆逐2) または 駆逐3);
//     en has DD >= 2 instead of the CL clause; zh another shape. KCNav: 0 mismatches for all three (no deciding fleet) -> ww.
//   * B: ww 「航空戦艦2 かつ 駆逐4でC2 / (戦艦級+軽空母)1以下, 低速で(戦艦級+軽空母)1なら駆逐3以下, 正規空母0 でC / それ以外はC1」; en adds
//     潜水0, あきつ丸0 and slow (戦艦級+軽空母+揚陸) <= 1 (fast: 戦艦級 <= 1, (戦艦級+軽空母) <= 2 with 駆逐 <= 3 at 2); zh another
//     shape. ww fails its own example 「潜水6: 1-A1-A2-B-C1-C-H-R」 and the comment test 揚陸 軽空 水母 駆逐3 低速 -> C1; KCNav: ww 447 /
//     3621 runs wrong (all-sub fleets -> C1), zh 17, en 0 -> en.
//   * C1: all wikis 「Aマスを経由するとC2」 -> via A -> C2, else C (old callers without visited: START is deterministic).
//   * E (LoS after the landing): ww 「索敵」 (no value), en Cn3 45?, zh 「BB系=0：Cn4 索敌>=58 固定去G / BB系>=1：>=65 / 不足去F」 (HQ 120,
//     「未满120级时+1更为安全」). KCNav Cn4 HQ 120: without 戦艦級 F up to 57.9, G from 51.5, bins 51.x 3/9, 52.x 2/15, 53.x 4/17,
//     54.x 10/15, 55.x 7/14, 56.x 19/23, 57.x 26/31 to G, >= 58 G 100 % (n=12820) -> band [51, 58) on the staircase (zh's 58 = upper
//     end); with 戦艦級 F only <= 53.0 (10 runs), G from 64.1 (64.x 4/4: zh's fixed 65 refuted), nothing in between -> band [58, 65)
//     ("?": zh's 65 read as the upper end, same width as the measured no-battleship band). Wave 61b (KCNav /battles entries,
//     data/kcnav/5-6_validation.json): the only 戦艦級 fleets at Cn4 53~66 are BBV BBV DD x4 -- F at 53.1 (HQ 120), 54.1 (HQ 109),
//     60.7 (HQ 119, ~60.3 at HQ 120); G at 64.1 (4 runs, one player) and 65.9 (2) -> the switch lies in (60.3, 64.1]: zh's hard 65
//     refuted again; the band is consistent (60.x passes 3/8, 64.x 7/8), a hard threshold inside (60.3, 64.1] fits equally.
//     ww comments / zh comments / zekamashi (2026-09) give no fleet with its LoS in 58~65. Wave 61c web search: zekamashi's 58 / 65 /
//     80 / 88 come from the X-20A 羅針盤シミュレータ (compass/originalBranchTexts/world5/5-6.txt = a Japanese conversion of zh's /
//     NGA 梦美's text, hard thresholds in its code), i.e. NOT independent of zh; あまつん提督 (2026-06-10) repeats 65 without a source.
//     Independent player report without 戦艦級 (zekamashi comment 2026-07-14): the same fleet at LoS 57.06 went once to F, once to G
//     -> supports the KCNav band [51, 58) rather than zh's hard 58.
//   * Q1 LoS (ww 「索敵不足でS」, en "Fail the LoS check -> S", zh 「索敌不足 去S」; no site gives a value): KCNav entries (19 passes, all
//     HQ 120) -> S only at Cn4 -4.8 / 21.9 (sub fleets) and 7.7 (CL + 5DD), passes from 91.3; nothing in between -> placeholder band
//     [80, 88) (X's), not contradicted; only the off-boss T / Q2 / S detour depends on it. Wave 61c web search: no value anywhere
//     (the X-20A compass simulator ignores Q1's LoS check; agurikera 2026-06-01: a fleet with every LoS item removed went Q1 -> S).
//   * I / O: 能動分岐 (ww / en / KCNav colour 91; I->J 9766 runs = gauge 2, I->O 26300 = gauge 3; O->P 35 runs only).
//   * J: ww 「低速を含み(戦艦級+正規空母)3以上でK1 / (軽巡1 かつ 駆逐2) または 駆逐3でK / それ以外はK1」; en K = (F)BB(V)+CV(B/L) <= 3,
//     slow: (F)BB(V)+CV(B) <= 2, DD >= 2; zh 「CV+CVB>=2 且 低速 去K1 / DD>=2 去K / 其余去K1」. KCNav: ww 13 / 9203 runs wrong (CV CV CAV CL
//     DD DD slow -> K1 13/13, fast -> K 4556), en 13, zh 21 (CV CV CVL CVL DD DD / BB FBB CV CVL DD DD fast -> K1) -> ww + zh's clause
//     「正規空母2以上 かつ 低速 -> K1」: 0 mismatches.
//   * K: ww = en 「高速統一, (戦艦級+空母系)2以下, 軽巡1以上, 駆逐2以上でL / それ以外はK2」; zh lacks the DD / CVL terms (KCNav: zh 8 runs
//     wrong, ww 0) -> ww.
//   * L (LoS): ww / en no value, zh 「Cn4 索敌约>=80」. KCNav Cn4 HQ 120: M only < 78 (sub fleets), 78.x 4/8, 79.x 10/11 to N, >= 80 N
//     100 % -> band [78, 80).
//   * Q: ww 「第二ゲージ破壊前はQ2 / 高速+以上統一でW / 軽巡1 かつ 駆逐3 かつ 高速統一でW / (戦艦級+正規空母)3以下, 3のとき軽巡1以上, 駆逐2以上
//     でU / それ以外はQ2」; en U = (F)BB(V)+CV(B) <= 3, (F)BB(V) >= 2 -> CL >= 1, CV(B) <= 2, DD >= 2 (W without speed); zh = en's U with
//     ww's W. ww's own examples 「戦艦1,正規空母2,軽空母1,駆逐2，低速可 -> Q-U」 / 「戦艦1,正規空母2,航巡1,駆逐2 -> Q-U」 contradict its
//     table; KCNav: ww 955 / 24634 runs wrong (BBV CV CV CVL DD DD slow -> U ...), en 21 (slow CL1 DD3 fleets -> U, not W), zh 0 ->
//     ww's W rules + en / zh's U rule: 0 mismatches (all speed partitions).
//   * Q1 (P3; reached only via O=P): ww 「索敵不足でS / 正規空母1以下 かつ 駆逐2以上でT / それ以外はQ2」, en LoS fail S, fast T, slow Q2,
//     zh 「索敌不足 去S / DD>=2 去T？」. ww comment 2026-11-14 (Indiana Independence Béarn(低速) Reno 桐 Visby: Q1->Q2->T; Béarn sped up:
//     Q1->T) fits only en -> en (KCNav 12 rows / 19 runs agree). LoS value unknown everywhere; KCNav brackets it to (21.9, 91.3] ->
//     X's band [80, 88) as a placeholder ("?").
//   * Q2: all wikis: via P (from Q1) -> T, else V.
//   * V: ww X = 高速統一, (戦艦級+空母系) <= 3, 空母系 <= 2, 駆逐 >= 2; en lacks 空母系 <= 2; zh no speed. KCNav 47 rows: ww 0, en 2, zh 0 -> ww.
//   * X (LoS): ww none, en Cn3 66~74, zh 「Cn4 索敌约>=88」. KCNav Cn4 HQ 120: Y < 80 100 %, 80.x 1/3, 81.x 0/4, 82.x 0/5, 83.x 1/2,
//     84.x 4/9, 85.x 10/13, 86.x 3/7, 87.x 11/12 to Z, >= 88 Z 100 % -> band [80, 88).
// KCNav routing replay (%TEMP%\kcw\m56\impl\replay.js: every (comp, edge) row -> router at the row's min / max speed and min / max
//   Cn4 LoS (HQ 120), each endpoint must allow the observed edge; rows capped at 50 per query, coverage of the branch runs 94~99 %):
//   START 50 rows / 23135 runs, A 50 / 18168, A2 50 / 3777, B 50 / 3621, C1 50 / 936, E 50 / 12810, J 50 / 9203, K 50 / 8877,
//   L 50 / 7381, Q 179 / 25454 (incl. the speed partitions), Q1 12 / 19, Q2 50 / 174, V 47 / 141, X 72 / 18598 -> 0 mismatches
//   except C1 「CVL DD DD DD」 / 「FBB CVL DD DD」 -> C2 (1 run each, 4-ship fleets at LoS < 0: not reproducible by any wiki rule).
// Enemy comps: see the comps section (KCNav shares by gauge / phase; K1 added; J's zh-only sub row dropped; ww-only patterns with 0
//   KCNav records not added).
// Historical bonus: see HISTORICAL_BONUS (Z ship-type rows stack multiplicatively with the named rows, post-cap: KCNav-verified, Wave 61c).

const { fleetCounts, prob, routeCtx } = require('../routeKit');
const { withKcnav } = require('./_kcnav');
const { STYPE } = require('../../engine/constants');

// Two-way random LoS band [lo, hi) without a wiki ratio: pass probability rises in integer steps (same staircase as 5-4 / 5-5 /
// 6-2 / 7-5). los >= hi -> 1, los < lo -> 0, else (floor(los) - lo + 1) / (hi - lo + 1).
const losStair = (los, lo, hi) => (los >= hi ? 1 : los < lo ? 0 : (Math.floor(los) - lo + 1) / (hi - lo + 1));

const SRC_WW = 'https://wikiwiki.jp/kancolle/%E5%8D%97%E6%96%B9%E6%B5%B7%E5%9F%9F/5-6';

// Player branch choices (ww / en 能動分岐 I and O; KCNav colour 91). The optimizer never flips them (optimize: false): on each
// def exactly one option can reach the def's boss (5-6-2: I=J, O irrelevant; 5-6-3: I=O, O=Q), so flipping only lowers boss
// reach. 5-6-3 --route-choice I=J reaches the old gauge-2 boss N (a terminal battle), O=P the dead-end branch P-Q1-(Q2)-T / S.
const CHOICES_2 = {
  I: { options: ['J', 'O'], default: 'J', optimize: false },
  O: { options: ['P', 'Q'], default: 'Q', optimize: false },
};
const CHOICES_3 = {
  I: { options: ['J', 'O'], default: 'O', optimize: false },
  O: { options: ['P', 'Q'], default: 'Q', optimize: false },
};

// ---- routers (each rule block is written out per def: the optimizer's feature scan and the reach-target scan read
// route.toString(), so every destination letter and every fleet test must be literal inside the router) -------------------

function route561(cur, fleet, hq, calcLoS, ctx) {
  const c = fleetCounts(fleet);
  const v = routeCtx(ctx, null);
  switch (cur) {
    case 'START':
      // start 1 only (start 2 opens with the gimmick). en (adopted, see header): A = 正規空母0 and any of ((駆逐+海防)4 / 海防3 /
      // (水母+補給+揚陸)2 and 駆逐2); A2 = 正規空母0, 駆逐2, not (戦艦級2 and 駆逐2以下); else A1.
      if (c.CVBig === 0 && (c.DD + c.DE >= 4 || c.DE >= 3 || (c.AV + c.AO + c.LHA >= 2 && c.DD >= 2))) return 'A';
      if (c.CVBig === 0 && c.DD >= 2 && !(c.BBAll >= 2 && c.DD <= 2)) return 'A2';
      return 'A1';
    case 'A1': return 'A2';
    case 'A':
      // ww = en = zh: 重巡級 + 低速 -> B; (戦艦級+空母系+あきつ丸)0 -> C2; else B
      if (c.CAAll >= 1 && !c.fast) return 'B';
      if (c.BBAll + c.CVAll + (c.has('あきつ丸') ? 1 : 0) === 0) return 'C2';
      return 'B';
    case 'A2':
      // ww (2026-07-01): C = 高速統一, 正規空母0, (戦艦級+軽空母+重巡級)2以下, 重巡級1以下, ((軽巡1 かつ 駆逐2) または 駆逐3)
      if (c.fast && c.CVBig === 0 && c.BBAll + c.CVL + c.CAAll <= 2 && c.CAAll <= 1 && ((c.CL >= 1 && c.DD >= 2) || c.DD >= 3)) return 'C';
      return 'B';
    case 'B': {
      // en (adopted): 航戦2 かつ 駆逐4 -> C2; C = 正規空母0, あきつ丸0, 潜水0 and [fast] 戦艦級1以下, (戦艦級+軽空母)2以下 (2 -> 駆逐3以下) /
      // [slow] (戦艦級+軽空母+揚陸)1以下 ((戦艦級+軽空母)1 -> 駆逐3以下); else C1
      if (c.BBV >= 2 && c.DD >= 4) return 'C2';
      const bc = c.BBAll + c.CVL;
      const toC = c.CVBig === 0 && !c.has('あきつ丸') && c.SSAll === 0
        && (c.fast ? (c.BBAll <= 1 && bc <= 2 && (bc < 2 || c.DD <= 3)) : (bc + c.LHA <= 1 && (bc < 1 || c.DD <= 3)));
      return toC ? 'C' : 'C1';
    }
    case 'C1': {
      // ww / en / zh: via A -> C2, else C (old callers without a visited list: START is deterministic)
      const viaA = v.visited.length ? v.visited.includes('A') : route561('START', fleet, hq, calcLoS) === 'A';
      return viaA ? 'C2' : 'C';
    }
    case 'C2': return 'D';
    case 'D': return 'E';
    case 'E': {
      // LoS after the landing (Cn4, HQ 120; header): no 戦艦級 band [51, 58) (KCNav), with 戦艦級 band [58, 65) (zh 65 = upper end ?)
      const los = calcLoS(fleet, hq, 4);
      if (c.BBAll >= 1) {
        if (los >= 65) return 'G';
        if (los < 58) return 'F';
        return prob(losStair(los, 58, 65), 'G', 'F');
      }
      if (los >= 58) return 'G';
      if (los < 51) return 'F';
      return prob(losStair(los, 51, 58), 'G', 'F');
    }
    case 'C':                                           // transport phase: dead end (H / R appear after gauge 1, see header)
      if (ctx && (ctx.gaugePhase === 'pre' || ctx.gaugePhase === 'final')) return null;
      return 'H';                                       // gimmick state (gauge 1 destroyed): C -> H -> R
    case 'H': return 'R';
    default: return null;
  }
}

function route562(cur, fleet, hq, calcLoS, ctx) {
  const c = fleetCounts(fleet);
  const v = routeCtx(ctx, CHOICES_2);
  switch (cur) {
    case 'START':
      // ww / en: start 1 if 戦艦級2以上 かつ 低速艦あり, or (水母+揚陸)1以上; else start 2 (-> I)
      if (!((c.BBAll >= 2 && !c.fast) || c.AV + c.LHA >= 1)) return 'I';
      if (c.CVBig === 0 && (c.DD + c.DE >= 4 || c.DE >= 3 || (c.AV + c.AO + c.LHA >= 2 && c.DD >= 2))) return 'A';
      if (c.CVBig === 0 && c.DD >= 2 && !(c.BBAll >= 2 && c.DD <= 2)) return 'A2';
      return 'A1';
    case 'A1': return 'A2';
    case 'A':
      if (c.CAAll >= 1 && !c.fast) return 'B';
      if (c.BBAll + c.CVAll + (c.has('あきつ丸') ? 1 : 0) === 0) return 'C2';
      return 'B';
    case 'A2':
      if (c.fast && c.CVBig === 0 && c.BBAll + c.CVL + c.CAAll <= 2 && c.CAAll <= 1 && ((c.CL >= 1 && c.DD >= 2) || c.DD >= 3)) return 'C';
      return 'B';
    case 'B': {
      if (c.BBV >= 2 && c.DD >= 4) return 'C2';
      const bc = c.BBAll + c.CVL;
      const toC = c.CVBig === 0 && !c.has('あきつ丸') && c.SSAll === 0
        && (c.fast ? (c.BBAll <= 1 && bc <= 2 && (bc < 2 || c.DD <= 3)) : (bc + c.LHA <= 1 && (bc < 1 || c.DD <= 3)));
      return toC ? 'C' : 'C1';
    }
    case 'C1': {
      const viaA = v.visited.length ? v.visited.includes('A') : route562('START', fleet, hq, calcLoS) === 'A';
      return viaA ? 'C2' : 'C';
    }
    case 'C2': return 'D';
    case 'D': return 'E';
    case 'E': {
      const los = calcLoS(fleet, hq, 4);
      if (c.BBAll >= 1) {
        if (los >= 65) return 'G';
        if (los < 58) return 'F';
        return prob(losStair(los, 58, 65), 'G', 'F');
      }
      if (los >= 58) return 'G';
      if (los < 51) return 'F';
      return prob(losStair(los, 51, 58), 'G', 'F');
    }
    case 'C': return 'H';
    case 'H': return 'R';
    case 'I': return v.choice('I');                     // 能動分岐 J (gauge 2 boss route) | O
    case 'J':
      // ww: 低速 かつ (戦艦級+正規空母)3以上 -> K1 (+ zh: 正規空母2以上 かつ 低速 -> K1, KCNav); (軽巡1 かつ 駆逐2) または 駆逐3 -> K; else K1
      if (!c.fast && (c.BBAll + c.CVBig >= 3 || c.CVBig >= 2)) return 'K1';
      if ((c.CL >= 1 && c.DD >= 2) || c.DD >= 3) return 'K';
      return 'K1';
    case 'K1': return 'K';
    case 'K':
      // ww = en: L = 高速統一, (戦艦級+空母系)2以下, 軽巡1以上, 駆逐2以上; else K2
      if (c.fast && c.BBAll + c.CVAll <= 2 && c.CL >= 1 && c.DD >= 2) return 'L';
      return 'K2';
    case 'K2': return 'L';
    case 'L': {
      // LoS (Cn4, HQ 120): KCNav band [78, 80) (zh 「约>=80」 = upper end)
      const los = calcLoS(fleet, hq, 4);
      if (los >= 80) return 'N';
      if (los < 78) return 'M';
      return prob(losStair(los, 78, 80), 'N', 'M');
    }
    case 'O': return v.choice('O');                     // 能動分岐 P | Q (both dead ends on gauge 2)
    case 'P': return 'Q1';
    case 'Q': return 'Q2';                              // ww 「第二ゲージ破壊前はQ2」
    default: return null;
  }
}

function route563(cur, fleet, hq, calcLoS, ctx) {
  const c = fleetCounts(fleet);
  const v = routeCtx(ctx, CHOICES_3);
  switch (cur) {
    case 'START':
      if (!((c.BBAll >= 2 && !c.fast) || c.AV + c.LHA >= 1)) return 'I';
      if (c.CVBig === 0 && (c.DD + c.DE >= 4 || c.DE >= 3 || (c.AV + c.AO + c.LHA >= 2 && c.DD >= 2))) return 'A';
      if (c.CVBig === 0 && c.DD >= 2 && !(c.BBAll >= 2 && c.DD <= 2)) return 'A2';
      return 'A1';
    case 'A1': return 'A2';
    case 'A':
      if (c.CAAll >= 1 && !c.fast) return 'B';
      if (c.BBAll + c.CVAll + (c.has('あきつ丸') ? 1 : 0) === 0) return 'C2';
      return 'B';
    case 'A2':
      if (c.fast && c.CVBig === 0 && c.BBAll + c.CVL + c.CAAll <= 2 && c.CAAll <= 1 && ((c.CL >= 1 && c.DD >= 2) || c.DD >= 3)) return 'C';
      return 'B';
    case 'B': {
      if (c.BBV >= 2 && c.DD >= 4) return 'C2';
      const bc = c.BBAll + c.CVL;
      const toC = c.CVBig === 0 && !c.has('あきつ丸') && c.SSAll === 0
        && (c.fast ? (c.BBAll <= 1 && bc <= 2 && (bc < 2 || c.DD <= 3)) : (bc + c.LHA <= 1 && (bc < 1 || c.DD <= 3)));
      return toC ? 'C' : 'C1';
    }
    case 'C1': {
      const viaA = v.visited.length ? v.visited.includes('A') : route563('START', fleet, hq, calcLoS) === 'A';
      return viaA ? 'C2' : 'C';
    }
    case 'C2': return 'D';
    case 'D': return 'E';
    case 'E': {
      const los = calcLoS(fleet, hq, 4);
      if (c.BBAll >= 1) {
        if (los >= 65) return 'G';
        if (los < 58) return 'F';
        return prob(losStair(los, 58, 65), 'G', 'F');
      }
      if (los >= 58) return 'G';
      if (los < 51) return 'F';
      return prob(losStair(los, 51, 58), 'G', 'F');
    }
    case 'C': return 'H';
    case 'H': return 'R';
    case 'I': return v.choice('I');                     // 能動分岐 J (old gauge-2 route) | O (gauge 3)
    case 'J':
      if (!c.fast && (c.BBAll + c.CVBig >= 3 || c.CVBig >= 2)) return 'K1';
      if ((c.CL >= 1 && c.DD >= 2) || c.DD >= 3) return 'K';
      return 'K1';
    case 'K1': return 'K';
    case 'K':
      if (c.fast && c.BBAll + c.CVAll <= 2 && c.CL >= 1 && c.DD >= 2) return 'L';
      return 'K2';
    case 'K2': return 'L';
    case 'L': {
      const los = calcLoS(fleet, hq, 4);
      if (los >= 80) return 'N';
      if (los < 78) return 'M';
      return prob(losStair(los, 78, 80), 'N', 'M');
    }
    case 'O': return v.choice('O');                     // 能動分岐 P (dead-end branch) | Q (boss route)
    case 'P': return 'Q1';
    case 'Q':
      // ww W rules (高速+以上統一 / 軽巡1 駆逐3 高速統一) + en / zh U rule (ww's own example fleets, header)
      if (c.fastPlus) return 'W';
      if (c.CL >= 1 && c.DD >= 3 && c.fast) return 'W';
      if (c.BBAll + c.CVBig <= 3 && (c.BBAll < 2 || c.CL >= 1) && c.CVBig <= 2 && c.DD >= 2) return 'U';
      return 'Q2';
    case 'Q1': {
      // en (ww comment 2026-11-14 test): LoS fail -> S; pass: 高速統一 -> T, 低速 -> Q2. LoS value unknown: X's band [80, 88) ?
      const los = calcLoS(fleet, hq, 4);
      if (los < 80 || (los < 88 && !prob(losStair(los, 80, 88), true, false))) return 'S';
      return c.fast ? 'T' : 'Q2';
    }
    case 'Q2': {
      // all wikis: from Q1 (via P) -> T, from Q -> V
      const viaP = v.visited.length ? v.visited.includes('P') : v.choice('O') === 'P';
      return viaP ? 'T' : 'V';
    }
    case 'V':
      // ww: X = 高速統一, (戦艦級+空母系)3以下, 空母系2以下, 駆逐2以上; else W
      if (c.fast && c.BBAll + c.CVAll <= 3 && c.CVAll <= 2 && c.DD >= 2) return 'X';
      return 'W';
    case 'U': return 'X';
    case 'W': return 'X';
    case 'X': {
      // LoS (Cn4, HQ 120): KCNav band [80, 88) (zh 「约>=88」 = upper end)
      const los = calcLoS(fleet, hq, 4);
      if (los >= 88) return 'Z';
      if (los < 80) return 'Y';
      return prob(losStair(los, 80, 88), 'Z', 'Y');
    }
    default: return null;
  }
}

// ---- enemy comps --------------------------------------------------------------------------------------------------------
// Raw zh comps (data/map_nodes.json '5-6', parse indices below) matched to ww's patterns one by one (spec_5-6_comps.json; enemy ids
// identical, ww 制空 values reproduced by enemies.json). Weights / phases / formation shares from KCNav (data/kcnav/5-6.json
// nodeTables, window 2026-05-29~2026-12-06, the map's whole life; per-gauge enemycomps queries). KCNav facts used here:
//   * ~37 % of the records carry no gauge / clear flag (same comp mix as the flagged ones) -> shares within each gauge / phase;
//     cleared=1 records are filed under gauge 3 (g3 = in progress + cleared; g3o below = g3 - cleared).
//   * HQ: ~96 % HQ 120, ~4 % 111~119, <= 1 % <= 110; no comp depends on HQ -> no HQ bounds / weightByHq.
//   * phase map per def: 5-6-1 pre = final = gauge 1 (transport: no final form, G at TP left <= 60 = >= 200), post = gauge 1
//     destroyed (the gimmick state, KCNav gauge 2 for the start-1 area); 5-6-2 pre / final = gauge 2 at 2 / 1 kills left, post =
//     gauge 2 destroyed (the gauge-2 nodes keep their pre pools: g3o n=7~39, pre comps only); 5-6-3 pre (levels 3 + 2: same mix)
//     / final / post = after the clear. Nodes of another gauge carry that gauge's resting pool in every phase (start-1 area after
//     gauge 1; J~N = gauge-2 pre pool; Q~Z = gauge-3 pre pool on 5-6-1 / 5-6-2, where they are unreachable or dead ends).
//   * formation shares (fw) = KCNav formation counts of the whole window.
//   * ww-only patterns with 0 KCNav records are not added (K1 P3 with 1764, Q1 P1 / P2, Q2 P1, V P3); every KCNav comp is on en / zh.
const W = (node, txt) => `${SRC_WW} ${node}マス ${txt}`;
const WIN = '2026-05-29~2026-12-06';
const S1 = `${WIN} 全期`;
const NOPH = '无阶段差异（第1/第2ゲージ、破图后各份额一致）';

// start-1 area nodes without a phase change (A A1 A2 B C C1 H): whole-window shares
const KC_S1 = {
  A1: { n: 654, win: S1, w: { 0: 33, 1: 36.2, 2: 30.7 }, fw: { 0: [122, 94], 1: [126, 111], 2: [134, 67] }, note: NOPH },
  A2: { n: 2472, win: S1, w: { 0: 34.6, 1: 34.2, 2: 31.2 }, fw: { 0: [502, 354], 1: [472, 373], 2: [517, 254] }, note: NOPH },
  A: { n: 12102, win: S1, w: { 0: 34.6, 1: 33, 2: 32.4 }, fw: { 0: [2522, 991, 675], 1: [2435, 936, 625], 2: [2399, 929, 590] }, note: NOPH },
  B: { n: 2069, win: S1, w: { 0: 29.1, 1: 30.6, 2: 19.3, 3: 21 }, fw: { 0: [370, 233], 1: [371, 262], 2: [229, 170], 3: [278, 156] }, note: NOPH },
  C: { n: 2363, win: S1, w: { 0: 11.5, 1: 21, 2: 11.6, 3: 20.9, 4: 22.9, 5: 12 }, note: `${NOPH}（C / C1 / D 同一舰队表，各点份额不同）` },
  C1: { n: 528, win: S1, w: { 0: 6.8, 1: 19.7, 2: 11.2, 3: 24.2, 4: 21.4, 5: 16.7 }, note: NOPH },
  H: { n: 2196, win: S1, w: { 0: 39, 1: 29.9, 2: 16.6, 3: 14.5 }, fw: { 0: [519, 338], 1: [403, 254], 2: [205, 159], 3: [199, 119] }, note: '只在第1ゲージ破壊後出现（第1ゲージ 0 场，第2ゲージ 1301 场）' },
};
const FW_C2 = { 0: [2184, 1381], 1: [3060, 1987], 2: [1618, 1124] };
const FW_G = { 0: [2403, 1637, 815], 1: [867, 769, 1638], 2: [120, 52, 70] };
// C2 / D / G change when gauge 1 breaks. mode 'g1' = 5-6-1 (pre / final = gauge 1, post = after it); 'after' = 5-6-2 / 5-6-3.
const C2_P1 = W('C2', 'パターン3（PT小鬼群(D)×2 + (C)(B)(A)×2）：KCNav 只在第1ゲージ出现（第1ゲージ 2307/7081，其后 0/149）');
const D_P6 = W('D', 'パターン6（飛行場姫(陸爆弱)+(空襲)×2+(偵察) 1650+2094×2+1889，制空 169）：KCNav 只在第1ゲージ（1247/5908，其后 0/130）');
const D_P1 = W('D', 'パターン1（飛行場姫(空襲) 2094 单独，制空 32）：KCNav 只在第1ゲージ破壊後（第1ゲージ 0/5908，其后 35/130 = 26.9%；en「(Clear)」20/72）');
const G_P3 = W('G', 'パターン3 ゲージ破壊後（ヌ級flagship(艦載機赤) 1764、ワ級fs、チ級fs、ツ級、ハ級後期型×2，制空 93）：KCNav 第1ゲージ 0/5103，其后 125/125；阵型 zh 仅輪形 -> ww 単縦/輪形 + KCNav 単縦120 複縦52 輪形70 -> 三种');
function s1Rules(mode) {
  const g1 = mode === 'g1';
  return {
    C2: [g1 ? { idx: 0, phases: ['pre', 'final'], source: C2_P1 } : { idx: 0, drop: true, source: C2_P1 }],
    D: [g1 ? { idx: 0, phases: ['pre', 'final'], source: D_P6 } : { idx: 0, drop: true, source: D_P6 },
      g1 ? { idx: 5, phases: ['post'], source: D_P1 } : { idx: 5, source: D_P1 }],
    G: [
      g1 ? { idx: 0, phases: ['pre', 'final'], source: W('G', 'パターン1（南方棲戦姫、チ級fs×2、ツ級、ハ級後期型×2，制空 47）：输送血条期间（无最終形態：KCNav TP 剩余 ≤60 与 ≥200 份额一致）') }
        : { idx: 0, drop: true, source: W('G', 'パターン1：第1ゲージ破壊後不出现（KCNav 0/125）') },
      g1 ? { idx: 1, phases: ['pre', 'final'], source: W('G', 'パターン2（南方棲戦姫、ヌ級elite、ツ級、ハ級後期型×3，制空 116）：输送血条期间') }
        : { idx: 1, drop: true, source: W('G', 'パターン2：第1ゲージ破壊後不出现（KCNav 0/125）') },
      { idx: 2, ...(g1 ? { phases: ['post'] } : {}), setFormations: [1, 2, 3], source: G_P3 },
    ],
  };
}
function s1Kc(mode) {
  const g1 = mode === 'g1';
  return {
    ...KC_S1,
    C2: g1
      ? { n: 7230, win: `${WIN} 第1ゲージ n=7081 / 其后 n=149`, w: { 0: 32.6, 1: 43.8, 2: 23.6 }, wp: { 1: { pre: 43.8, final: 43.8, post: 51 }, 2: { pre: 23.6, final: 23.6, post: 49 } }, fw: FW_C2 }
      : { n: 149, win: `${WIN} 第1ゲージ破壊後`, w: { 1: 51, 2: 49 }, fw: { 1: FW_C2[1], 2: FW_C2[2] } },
    D: g1
      ? { n: 6038, win: `${WIN} 第1ゲージ n=5908 / 其后 n=130`, w: { 0: 21.1, 1: 19.9, 2: 19.7, 3: 19.6, 4: 19.8, 5: 26.9 }, wp: { 1: { pre: 19.9, final: 19.9, post: 21.5 }, 2: { pre: 19.7, final: 19.7, post: 13.1 }, 3: { pre: 19.6, final: 19.6, post: 18.5 }, 4: { pre: 19.8, final: 19.8, post: 20 } } }
      : { n: 130, win: `${WIN} 第1ゲージ破壊後`, w: { 1: 21.5, 2: 13.1, 3: 18.5, 4: 20, 5: 26.9 } },
    G: g1
      ? { n: 5228, win: `${WIN} 第1ゲージ n=5103 / 其后 n=125`, w: { 0: 59.8, 1: 40.2, 2: 100 }, fw: FW_G }
      : { n: 125, win: `${WIN} 第1ゲージ破壊後`, w: { 2: 100 }, fw: { 2: FW_G[2] } },
  };
}

// gauge-2 nodes (J K K1 K2 L N): own = 5-6-2 (pre / final / post = pre), else the pre pool in every phase
const J_RULES = [{ idx: 3, drop: true, source: 'zh J 表第4行（ヨ級fs、ヨ級e、カ級e、カ級×2，梯形）：ww / en 均无，KCNav 1/5742 场 -> 删除（同 B/H/K パターン4）' }];
const KC_J = { n: 3366, win: `${WIN} 第2ゲージ`, w: { 0: 33.4, 1: 33.9, 2: 32.7 }, fw: { 0: [1136, 473, 338], 1: [1188, 484, 274], 2: [1104, 464, 280] }, note: '前段 / 最終形態份额无显著差异（35.9/31.8/32.3 vs 31.2/35.7/33.1）-> 合并' };
const G2_NOTE = (n, pre, fin) => `第2ゲージ 前段 n=${pre} / 最終形態 n=${fin}（共 ${n}）`;
function g2Rules(own) {
  const pp = own ? { phases: ['pre', 'post'] } : {};
  return {
    J: J_RULES,
    K: [
      { idx: 2, ...pp, source: W('K', 'パターン2（ヨ級e、カ級e×2、カ級×2）：最終形態不出现（KCNav 0/1753）') },
      { idx: 3, ...pp, source: W('K', 'パターン1（ヨ級e、カ級e、カ級×3）：最終形態不出现（KCNav 0/1753）') },
    ],
    K2: [
      { idx: 0, ...pp, source: W('K2', 'パターン1（ヲ級改fs、レ級、ツ級、ハ級後期型×3，制空 202）：最終形態不出现') },
      own ? { idx: 2, phases: ['final'], source: W('K2', 'パターン4（ヲ級改fs×2、ヌ級e、レ級elite、ハ級後期型×2，制空 392）：只在最終形態（KCNav 91/157；en「(Final)」）') }
        : { idx: 2, drop: true, source: W('K2', 'パターン4：只在第2ゲージ最終形態（KCNav 前段 0/175）') },
      { idx: 3, ...pp, source: W('K2', 'パターン2（ヲ級改fs、ヌ級e、レ級、ツ級、ハ級後期型×2，制空 271）：最終形態不出现') },
    ],
    L: [
      { idx: 1, ...pp, source: W('L', 'パターン2（ヲ級改fs、リ級fs、ツ級、ハ級後期型×3，制空 108）：最終形態不出现') },
      { idx: 3, ...pp, source: W('L', 'パターン1（ヌ級e×2、リ級fs、ツ級、ハ級後期型×2，制空 138）：最終形態不出现') },
    ],
    N: [
      { idx: 0, ...pp, source: W('N', 'パターン2（ヲ級改fs、レ級、ネ級、ツ級、ハ級後期型×2，制空 202）：最終形態不出现') },
      { idx: 1, ...pp, source: W('N', 'パターン1（ヲ級改fs、レ級、ツ級、ハ級後期型×3，制空 202）：最終形態不出现') },
      own ? { idx: 2, phases: ['final'], source: W('N', 'パターン4 最終形態（ヲ級改fs×2、レ級elite、ツ級elite、ハ級後期型×2，制空 323）：KCNav 只在最終形態（869/1396 = 62.2%，前段 0/1315）；ww「ゲージ破壊時も、ノーマルのレ級が出ることがある」= パターン3 37.8%') }
        : { idx: 2, drop: true, source: W('N', 'パターン4 最終形態：第2ゲージ破壊後不出现（KCNav 第3ゲージ 0/7）') },
    ],
  };
}
function g2Kc(own) {
  const pick = (w, wp) => (own ? { w, wp } : { w });
  return {
    J: KC_J,
    K: { n: 3286, win: `${WIN} 第2ゲージ`, ...pick({ 0: 29.4, 1: 31.1, 2: 19.2, 3: 20.3 }, { 0: { pre: 29.4, final: 54.2, post: 29.4 }, 1: { pre: 31.1, final: 45.8, post: 31.1 } }),
      fw: { 0: [1371, 928], 1: [1324, 860], 2: [288, 226], 3: [311, 218] }, note: G2_NOTE(3286, 1533, 1753) },
    K2: { n: 332, win: `${WIN} 第2ゲージ`, ...pick(own ? { 0: 17.7, 1: 61.1, 2: 58, 3: 21.1 } : { 0: 17.7, 1: 61.1, 3: 21.1 }, { 1: { pre: 61.1, final: 42, post: 61.1 } }),
      fw: own ? { 0: [20, 66], 1: [133, 312], 2: [61, 149], 3: [42, 76] } : { 0: [20, 66], 1: [133, 312], 3: [42, 76] }, note: `${G2_NOTE(332, 175, 157)}；空袭点约 60% 记录无血条标记` },
    L: { n: 3161, win: `${WIN} 第2ゲージ`, ...pick({ 0: 30, 1: 20, 2: 29.5, 3: 20.6 }, { 0: { pre: 30, final: 48.4, post: 30 }, 2: { pre: 29.5, final: 51.6, post: 29.5 } }),
      fw: { 0: [890, 1246], 1: [195, 301], 2: [872, 1321], 3: [208, 293] }, note: G2_NOTE(3161, 1487, 1674) },
    N: { n: 2711, win: `${WIN} 第2ゲージ`, ...pick(own ? { 0: 29.8, 1: 20, 2: 62.2, 3: 50.2 } : { 0: 29.8, 1: 20, 3: 50.2 }, { 3: { pre: 50.2, final: 37.8, post: 50.2 } }),
      fw: own ? { 0: [325, 343], 1: [220, 227], 2: [756, 726], 3: [970, 980] } : { 0: [325, 343], 1: [220, 227], 3: [970, 980] }, note: G2_NOTE(2711, 1315, 1396) },
  };
}
// K1 (air raid, J -> K1 -> K): the zh page has no K1 table (the parser lacks the node), so its comps live in nodeOverrides
// (extraComps only extend nodes of the parse). ww P1 / P2 / P4 + en's row (ヲ級改fs + ヌ級elite 1762; ww's P3 prints ヌ級flagship
// (艦載機赤) 1764, whose 制空 would be 201, while ww itself gives 177 = 1762; KCNav: 1762 289 records, 1764 0) -> 4 comps.
const K1_SRC = (txt) => `${W('K1', txt)}；KCNav ${WIN} 第2ゲージ n=257（前段 129 / 最終形態 128）`;
function k1Comps(own) {
  const pp = own ? { phases: ['pre', 'post'] } : {};
  const wpf = (pre, fin) => (own ? { weightByPhase: { pre, final: fin, post: pre } } : {});
  return [
    { ships: [1616, 1616, 1527, 1591, 1577, 1577], formation: 2, formations: [2, 3], formationWeights: [82, 208], weight: 31, ...wpf(31, 47.7),
      source: K1_SRC('パターン4（ヲ級改fs×2、リ級fs、ツ級、ハ級後期型×2，制空 216）：前段 31.0% / 最終形態 47.7%；阵型 ww 輪形，KCNav 複縦82 輪形208') },
    { ships: [1616, 1762, 1527, 1591, 1577, 1577], formation: 2, formations: [2, 3], formationWeights: [82, 207], weight: 31, ...wpf(31, 52.3),
      source: K1_SRC('パターン3（ヲ級改fs、ヌ級elite 1762、リ級fs、ツ級、ハ級後期型×2，制空 177 = en 行 / zh L 同编成；ww 的 1764 为笔误，KCNav 0 场）：前段 31.0% / 最終形態 52.3%') },
    { ships: [1616, 1527, 1591, 1577, 1577, 1577], formation: 2, formations: [2, 3], formationWeights: [11, 57], weight: 19.4, ...pp,
      source: K1_SRC('パターン1（ヲ級改fs、リ級fs、ツ級、ハ級後期型×3，制空 108）：前段 19.4%，最終形態不出现') },
    { ships: [1762, 1762, 1527, 1591, 1577, 1577], formation: 2, formations: [2, 3], formationWeights: [31, 36], weight: 18.6, ...pp,
      source: K1_SRC('パターン2（ヌ級e×2、リ級fs、ツ級、ハ級後期型×2，制空 138）：前段 18.6%，最終形態不出现') },
  ];
}

// gauge-3 nodes (P Q Q1 Q2 T U V W X Z): own = 5-6-3 (pre / final / post = after the clear), else the pre pool in every phase
const G3_NOTE = (n, pre, fin, clr) => `第3ゲージ 前段 n=${pre} / 最終形態 n=${fin} / 破图后 n=${clr}（共 ${n}）`;
const X_SRC = {
  6: 'パターン1（南太平洋空母棲姫 1971、ヲ級改fs、ツ級、ハ級後期型×3，制空 218）', 2: 'パターン2（棲姫、ヲ級改fs、レ級、ツ級，制空 312）', 1: 'パターン3（棲姫、ヲ級改fs、レ級elite、ツ級elite，制空 325）',
  4: 'パターン4 最終形態（棲姫-壊 1974、ヲ級改fs×2、ツ級fs 1862、ハ級後期型elite×2，制空 328）', 0: 'パターン5 最終形態（-壊、ヲ級改fs、レ級elite×2，制空 434）', 3: 'パターン6 最終形態（-壊、ヲ級改fs×2、レ級elite，制空 435）',
  8: 'パターン7 クリア後（棲姫、ツ級、ハ級後期型×4，制空 110）', 7: 'パターン8 クリア後（棲姫、ヌ級fs 1763、ネ級、ツ級，制空 187）', 5: 'パターン9 クリア後（棲姫、ヲ級改fs、ネ級、ツ級，制空 218）',
};
const Z_SRC = {
  3: 'パターン1（南太平洋空母棲姫 1971、ヲ級改fs、レ級、ツ級，制空 312）', 2: 'パターン2（棲姫、ヲ級改fs、レ級elite、ツ級，制空 325）', 1: 'パターン3（棲姫、ヲ級改fs、レ級elite、ツ級elite，制空 325）',
  5: 'パターン4 最終形態（棲姫-壊 1974、ヲ級改fs×2、ツ級fs 1862、ハ級後期型elite×2，制空 328）', 4: 'パターン5 最終形態（-壊、ヲ級改fs×2、レ級elite，制空 435）', 0: 'パターン6 最終形態（-壊、ヲ級改fs、レ級elite×2，制空 434）',
  8: 'パターン7 クリア後（棲姫、ネ級、ツ級、ハ級後期型×3，制空 110）', 7: 'パターン8 クリア後（棲姫、ヌ級fs 1763、ネ級、ツ級，制空 187）', 6: 'パターン9 クリア後（棲姫、ヲ級改fs、ネ級、ツ級，制空 218）',
};
const PH3 = { pre: ['pre'], final: ['final'], post: ['post'] };
const phaseRules = (node, srcs, groups, own) => Object.entries(groups).flatMap(([ph, idxs]) => idxs.map((idx) => (own
  ? { idx, phases: PH3[ph], source: W(node, srcs[idx]) }
  : (ph === 'pre' ? { idx, source: W(node, srcs[idx]) } : { idx, drop: true, source: `${W(node, srcs[idx])}：只在第3ゲージ ${ph === 'final' ? '最終形態' : '破图后'}` }))));
function g3Rules(own) {
  const pp = own ? { phases: ['pre', 'post'] } : {};
  return {
    P: [{ idx: 1, setFormations: [2, 4], source: `${W('P', 'パターン3（ヘ級fs、ネ級e×2、ツ級、ハ級後期型×2）')}：zh 仅梯形 -> ww 複縦/梯形（KCNav 複縦1 梯形2）` }],
    Q: [
      { idx: 0, ...pp, source: W('Q', 'パターン1（ネ級、ツ級、ハ級後期型×2、ロ級後期型×2）：最終形態不出现（KCNav 0/3982）') },
      { idx: 2, ...pp, source: W('Q', 'パターン2（ホ級fs、ネ級、ツ級、ハ級後期型×2、ヨ級）：最終形態不出现') },
    ],
    U: [
      own ? { idx: 0, phases: ['final'], source: W('U', 'パターン5（タ級fs×2、ネ級、ツ級、ハ級後期型×2）：只在最終形態（KCNav 2622/2622，前段 0/3499；en「(Final)」）') }
        : { idx: 0, drop: true, source: W('U', 'パターン5：只在第3ゲージ最終形態') },
      ...[1, 2, 3, 4].map((idx) => ({ idx, ...pp, source: W('U', `パターン${5 - idx}（タ級fs×2 + 随伴）：最終形態不出现`) })),
    ],
    V: [{ idx: 1, ...pp, source: W('V', 'パターン2（ヲ級改fs×2、ツ級e、ハ級後期型×2、ヨ級）：最終形態不出现（KCNav 0/15）') },
      { idx: 0, source: 'en V 第1行 / zh（ヲ級改fs×2、ツ級e、ハ級後期型elite×2、ヨ級elite；ww パターン3 印作 ハ級後期型×2，KCNav 0 场）' }],
    W: [
      { idx: 2, ...pp, source: W('W', 'パターン2（ヨ級fs、ヨ級e×2、カ級×2）：最終形態不出现') },
      { idx: 3, ...pp, source: W('W', 'パターン1（ヨ級e×3、カ級×2）：最終形態不出现') },
    ],
    X: phaseRules('X', X_SRC, { pre: [6, 2, 1], final: [4, 0, 3], post: [8, 7, 5] }, own),
    Z: phaseRules('Z', Z_SRC, { pre: [3, 2, 1], final: [5, 4, 0], post: [8, 7, 6] }, own),
  };
}
function g3Kc(own) {
  const pick = (w, wp) => (own ? { w, wp } : { w });
  const ALL = (n) => ({ n, win: `${WIN} 全期（小样本，未分阶段）` });
  return {
    P: { ...ALL(11), w: { 0: 45.5, 1: 27.3, 2: 27.3 }, fw: { 0: [2, 3], 1: [1, 2], 2: [1, 2] } },
    Q1: { ...ALL(5), w: { 0: 20, 1: 80 }, fw: { 1: [1, 3] } },
    Q2: { ...ALL(91), w: { 0: 35.2, 1: 38.5, 2: 8.8, 3: 17.6 }, fw: { 0: [18, 14], 1: [27, 8], 2: [5, 3], 3: [12, 4] } },
    T: { ...ALL(4), w: { 0: 50, 1: 25, 2: 25 } },
    Q: { n: 10003, win: `${WIN} 第3ゲージ`, ...pick({ 0: 32.6, 1: 33.2, 2: 34.2 }, { 0: { pre: 32.6, post: 33.5 }, 1: { pre: 33.2, final: 100, post: 34.1 }, 2: { pre: 34.2, post: 32.4 } }),
      fw: { 0: [1924, 752, 477], 1: [5354, 2032, 2086], 2: [1897, 747, 491] }, note: G3_NOTE(10003, 5117, 3982, 904) },
    U: { n: 6644, win: `${WIN} 第3ゲージ`, ...pick(own ? { 0: 100, 1: 34.8, 2: 35.3, 3: 19.9, 4: 10.1 } : { 1: 34.8, 2: 35.3, 3: 19.9, 4: 10.1 }, { 1: { pre: 34.8, post: 33.3 }, 2: { pre: 35.3, post: 38.2 }, 3: { pre: 19.9, post: 19.7 }, 4: { pre: 10.1, post: 8.8 } }),
      fw: own ? { 0: [2557, 1373], 1: [1497, 593], 2: [1501, 609], 3: [591, 619] } : { 1: [1497, 593], 2: [1501, 609], 3: [591, 619] }, note: G3_NOTE(6644, 3499, 2622, 523) },
    V: { n: 42, win: `${WIN} 第3ゲージ`, ...pick({ 0: 42.3, 1: 38.5, 2: 19.2 }, { 0: { pre: 42.3, final: 80, post: 42.3 }, 2: { pre: 19.2, final: 20, post: 19.2 } }),
      fw: { 0: [19, 16], 1: [7, 13], 2: [9, 11] }, note: `${G3_NOTE(42, 26, 15, 1)}；破图后按前段（n=1）` },
    W: { n: 3112, win: `${WIN} 第3ゲージ`, ...pick({ 0: 29.5, 1: 29.5, 2: 21.3, 3: 19.8 }, { 0: { pre: 29.5, final: 62.6, post: 32.6 }, 1: { pre: 29.5, final: 37.4, post: 24.4 }, 2: { pre: 21.3, post: 19.4 }, 3: { pre: 19.8, post: 23.5 } }),
      fw: { 0: [1488, 889], 1: [1159, 622], 2: [412, 249], 3: [406, 230] }, note: G3_NOTE(3112, 1487, 1285, 340) },
    X: { n: 8693, win: `${WIN} 第3ゲージ`, w: own ? { 6: 40.1, 2: 30.4, 1: 29.5, 4: 40.6, 0: 34.6, 3: 24.8, 7: 39.4, 8: 31.8, 5: 28.7 } : { 6: 40.1, 2: 30.4, 1: 29.5 },
      note: `${G3_NOTE(8693, 4438, 3479, 776)}；份额为各阶段内（前段剩 3 / 2 次一致：lv3 n=2346 / lv2 n=2092）；X 前段自成一组（パターン1 只在 X），最終形態 / 破图后 与 Z 同` },
    Z: { n: 7530, win: `${WIN} 第3ゲージ`, w: own ? { 3: 29.4, 2: 31.6, 1: 39, 5: 40.5, 4: 29.8, 0: 29.7, 8: 18.8, 7: 30.9, 6: 50.3 } : { 3: 29.4, 2: 31.6, 1: 39 },
      note: `${G3_NOTE(7530, 3904, 2904, 722)}；份额为各阶段内（前段剩 3 / 2 次一致：lv3 n=2038 / lv2 n=1866）` },
  };
}
const rulesFor = (s1Mode, g2Own, g3Own) => withKcnav({ ...s1Rules(s1Mode), ...g2Rules(g2Own), ...g3Rules(g3Own) }, { ...s1Kc(s1Mode), ...g2Kc(g2Own), ...g3Kc(g3Own) });

// ---- historical (史実) attack bonus (en "Ship Bonuses" ref. x.com/yukicacoon/status/2060943560401420721 = ww 「特効が確認されている艦娘」;
// zh 「海域倍卡」 boss columns). Members by remodel root (en: "Any version of the ship receives the bonus regardless of remodel").
// Applied by combat.js calcHistoricalMult (product of every matching group; post-cap "?"). Z: the ship-type rows (駆逐 / 軽巡・練巡
// ×1.1) and the named rows (×1.12 / ×1.18) are separate table rows on every wiki and no wiki says whether they stack -> the
// engine's product (e.g. 涼波 1.1 × 1.18). Wave 61b: KCNav Z battles (820 sampled, closing-torpedo hits inverted through the damage
// formula, data/kcnav/5-6_validation.json): 北上改三 (no bonus) 0.96~1.02, plain DD 1.09~1.11, 矢矧 1.06~1.14, 最上改二特 1.11~1.25,
// 涼波 / 玉波 / 藤波 (13 hits) 1.26~1.36 -> the two rows DO stack (1.18 alone and 1.1 alone excluded). Wave 61c (all 205 Z pages =
// 4008 battles, 11406 shelling / night / torpedo hits inverted with the engine's own pre-cap pieces + applyDamage's post-cap
// placement, likelihood over the armour roll; data/kcnav/5-6_validation.json zBonus): controls exact -- BB 1.000 (7016 hits),
// 北上改三 1.000, DD without a name bonus 1.100 (1611), CL 1.100 (1861), 最上改二(特) CAV 1.120 (241: CAV gets no type bonus);
// 玉波組 DD 1.298 (477 hits; 1 impossible hit at 1.298, 25 at the sum 1.28, 195 at 1.18), 能代改二 1.227 [1.226, 1.243] (75; 0
// impossible at 1.232, 3 at 1.22); log-likelihood ratio product - sum +198 (玉波組 +174: day +58 / night +102 / torpedo +14) ->
// PRODUCT, applied AFTER the cap (249 DD night cut-ins with pre-cap power 360~468 still give 1.099~1.100). A / B / C2 / G are listed as "Phase 1" nodes by en; the bonus is kept on those nodes
// in every def ("?" after gauge 1). A1 / A2 carry none (no wiki lists them).
const HB_A = [10, 486, 14, 95, 98, 413, 20, 186]; // 白雪 浦波 敷波 朝潮 荒潮 朝雲 雪風 時津風
const HB_B = [70, 124, 68, 69, 138, 50];          // 最上 鈴谷 摩耶 鳥海 能代 島風
const HB_C = [674, 675, 485, 528];                // 玉波 涼波 藤波 早波
const hbNodes = (letters, groups) => Object.fromEntries(letters.map((n) => [n, groups]));
const HISTORICAL_BONUS = {
  ...hbNodes(['A', 'B', 'C2'], [{ roots: HB_A, mult: 1.13 }]),
  G: [{ roots: HB_A, mult: 1.16 }],
  ...hbNodes(['L', 'U', 'V', 'N'], [{ roots: HB_B, mult: 1.1 }, { roots: HB_C, mult: 1.15 }]),
  Z: [{ stypes: [STYPE.DD], mult: 1.1 }, { stypes: [STYPE.CL, STYPE.CT], mult: 1.1 }, { roots: HB_B, mult: 1.12 }, { roots: HB_C, mult: 1.18 }],
};

// ---- nodes -----------------------------------------------------------------------------------------------------------------
// Not in the zh data (no enemy table): E 揚陸地点 (landing point, no battle), F / M / S / Y 敵影を見ず (LoS dead ends), R the gimmick
// goal (no battle), I / O 能動分岐, K1 (air raid; comps above). Start points are not nodes: route('START') returns the first node
// (A1 / A2 / A from start 1, I from start 2), as 6-4 / 6-5 do.
const deadUnreach = (extra = {}) => ({ ...extra, isDeadEnd: true, unreachable: true });
const EMPTY_END = { type: 'empty', isDeadEnd: true };
// H: ww 「Rマスでは1-6のゴールと同じく戦闘が無いため、Hマスで大破しても進軍可能。(旗艦大破は別)」 -> beforeGoal (as 1-6 B / D)
const COMMON = { E: { type: 'empty' }, F: EMPTY_END, H: { beforeGoal: true }, R: EMPTY_END };

const WARN_SPLIT = '5-6 为输送血条 + 两段击破血条（P1 G 点输送 TP 280 → 机关：到达 R 1 次 → P2 N 击沉 2 次 → P3 Z 击沉 3 次，每月重置），本模拟按血条拆为 5-6-1 / 5-6-2 / 5-6-3；只能通常舰队出击，可用支援舰队，不可用基地航空队（ww）。';
const WARN_GIMMICK = '5-6 机关（第一血条破坏后到达 R 1 次；R 无战斗，H 点僚舰大破仍可前进到 R，旗舰大破除外）：机关期间仍全部从出击点 1 出击，即 5-6-1 的 post 阶段（G 为普通战斗、C→H→R 开通）——可用 sim 5-6-1 --phase post --target-nodes R（opt 加 --obj nodeS）规划；5-6-1 的 pre/final（输送期）H / R 尚未出现，C 为终点。5-6-2 / 5-6-3 中满足出击点 1 条件（戦艦級2+低速、或含水母/揚陸）的编成同样会到达 R。模拟器不追踪机关进度。';
const WARN_ROUTE = '5-6 路线以 ww 为主并用 KCNav（2026-05-29~12-06）全部分歧记录复核：出击点1→A 与 B 点按 en（ww 的「揚陸1+駆逐2でA」、B 点无潜水艦条件被 ww 评论区实测与 KCNav 否定）；J 点在 ww 规则上加 zh 的「正規空母2以上かつ低速→K1」（KCNav CV CV CAV CL DD DD 低速 13/13 去 K1）；Q→U 按 en/zh（ww 表与其自身编成例矛盾）；Q1 按 en（ww 评论区实测）；出击点 2 条件按 ww/en（zh「海防2以上→出击点1」未采用，KCNav 无可判定记录）。';
const WARN_LOS = '5-6 索敌（Cn4，HQ120）按 KCNav 取随机带（整数阶梯）：E 无戦艦級 51~58（≥58 必去 G，= zh 58），有戦艦級 58~65（zh 65 作为上限 ?；KCNav 仅有 航戦2+駆逐4：60.7 去 F、64.1 去 G，切换点在 60.3~64.1 之间，zh 的固定 65 被否定）；L 78~80（zh 约 80）；X 80~88（zh 约 88）；Q1 阈值三站均未给出，暂用 X 的 80~88（?；KCNav 仅知 ≤21.9 去 S、≥91.3 通过，只影响不经 Boss 的 T / Q2 / S 支路）。HQ<120 时 zh 建议 +1。';
const WARN_BONUS = '5-6 史実補正（攻击力）：A/B/C2 白雪・浦波・敷波・朝潮・荒潮・朝雲・雪風・時津風 ×1.13、G ×1.16；L/U/V/N 最上・鈴谷・摩耶・鳥海・能代・島風 ×1.1、玉波・涼波・藤波・早波 ×1.15；Z 驱逐 / 轻巡・练巡 ×1.1，最上组 ×1.12、玉波组 ×1.18（舰种补正与舰名补正相乘叠加、在攻击力上限之后生效，已由 KCNav Z 点全部 4008 场、11406 次命中按伤害公式反推证实：玉波组 1.298、能代 1.227，相加被否定；航巡不吃舰种补正）。按全改造形态的キャップ後伤害倍率模拟；命中补正未模拟；A/B/C2/G 在第一血条破坏后是否仍有效 ?。';
const WARN_MISC = '5-6 敌编成出现率、阶段与阵型比按 KCNav（2026-05-29~12-06；约 96% 为 HQ120，无随 HQ 变化的编成）；D 点等飛行場姫空袭的反跳爆撃（对小型舰补正，ww）未模拟；C2 为 PT 小鬼群。';

module.exports = {
  baseMapId: '5-6',
  maelstrom: {},
  extraComps: {},
  compRules: {
    '5-6-1': rulesFor('g1', false, false),
    '5-6-2': rulesFor('after', true, false),
    '5-6-3': rulesFor('after', false, true),
  },
  resourceGains: {},
  // poi cell (= KCNav / KC3 edge number of the destination) -> letter; cells 0 / 35 are the two sortie points (not nodes)
  poiCells: {
    1: 'A1', 2: 'A2', 3: 'A', 4: 'B', 5: 'C1', 6: 'C2', 7: 'C', 8: 'D', 9: 'E', 10: 'F', 11: 'G', 12: 'A2', 13: 'B', 14: 'C2', 15: 'C2', 16: 'C',
    17: 'C', 18: 'H', 19: 'R', 20: 'I', 21: 'J', 22: 'K1', 23: 'K', 24: 'K2', 25: 'L', 26: 'M', 27: 'N', 28: 'O', 29: 'P', 30: 'Q', 31: 'Q1',
    32: 'Q2', 33: 'K', 34: 'L', 36: 'S', 37: 'T', 38: 'U', 39: 'V', 40: 'W', 41: 'X', 42: 'Y', 43: 'Z', 44: 'X', 45: 'X', 46: 'Q2', 47: 'T', 48: 'W',
  },
  routeShipGroups: {},
  defs: [
    {
      id: '5-6-1', name: '5-6-1 拉包尔方面海域 (P1)',
      supportAllowed: true, // Wave 104: 南方海域 support expeditions (前衛支援 33 / 艦隊決戦支援 34)
      // G P2 (南方棲戦姫 + ヌ級elite): enemy air 116 -> AS 174 / AS+ 348 (ww / en "1st boss" 174 / 348); route max D P6 169 (254 / 507)
      targetAirAS: 174, targetAirASPlus: 348,
      // E (Cn4, HQ 120): no 戦艦級 >= 58 passes for sure (band 51~58), with 戦艦級 >= 65 (band 58~65 ?) -> per-route target
      losCn: 4, losReq: 65, losTarget: 'route',
      routeLosSaturation: { below: 51, atLeast: 65 }, // E 51~58 / 58~65. Wave 67: LoS < below / >= atLeast route alike (census sharing; verify_wave67_census.js)
      // transport gauge (ww 「輸送ゲージTP最大値：TP~280」, en, zh): TP counted at E arrival (ships 大破 there excluded), G rank S = full,
      // A = floor(0.7 × S), B and below 0. Declared only: the transport-gauge engine reads { tp, tpNode }.
      isEO: true, hasPhases: true, gauge: { tp: 280, tpNode: 'E' },
      nodeOverrides: {
        ...COMMON,
        G: { type: 'boss' },
        // gauge-2 / gauge-3 nodes do not exist yet (the empty ones I M O S Y and K1 are left out, like 7-5-1)
        J: deadUnreach(), K: deadUnreach(), K2: deadUnreach(), L: deadUnreach(),
        N: deadUnreach({ type: 'battle' }),              // gauge-2 boss: not present yet (one boss per def)
        P: deadUnreach(), Q: deadUnreach(), Q1: deadUnreach(), Q2: deadUnreach(), T: deadUnreach(), U: deadUnreach(), V: deadUnreach(),
        W: deadUnreach(), X: deadUnreach(),
        Z: deadUnreach({ type: 'battle' }),              // gauge-3 boss: not present yet
      },
      mapWarnings: [
        WARN_SPLIT,
        '5-6-1 为输送血条（TP 280，Boss G，A 胜即可）：TP 按到达揚陸地点 E 时计算（此时大破的舰连同装备不计），G 点 S 胜扣全额、A 胜扣 floor(S×0.7)、B 胜以下不扣；只从出击点 1 出击（出击点 2 在机关完成后开放）。G 点无最终形态（KCNav）。',
        WARN_GIMMICK, WARN_ROUTE, WARN_LOS, WARN_BONUS, WARN_MISC,
      ],
      historicalBonus: HISTORICAL_BONUS,
      route: route561,
    },
    {
      id: '5-6-2', name: '5-6-2 拉包尔方面海域 (P2)',
      supportAllowed: true, // Wave 104: 南方海域 support expeditions (前衛支援 33 / 艦隊決戦支援 34)
      // N P4 最終形態 (ヲ級改fs×2 + レ級elite): air 323 -> AS 485 / AS+ 969 (zh 「BOSS点空优485+」, en 485 / 970); pre max P3 310 (465 / 930)
      targetAirAS: 485, targetAirASPlus: 969,
      losCn: 4, losReq: 80, losTarget: 'route',          // L (Cn4, HQ 120): >= 80 passes for sure (band 78~80)
      routeLosSaturation: { below: 51, atLeast: 80 }, // E 51~65, L 78~80. Wave 67: LoS < below / >= atLeast route alike (census sharing; verify_wave67_census.js)
      isEO: true, hasPhases: true, gauge: { kills: 2, clearRank: null }, // ww 「ボス艦隊旗艦の撃沈で1/2減少」
      choices: CHOICES_2,
      nodeOverrides: {
        ...COMMON,
        G: { type: 'battle', isDeadEnd: true },           // gauge-1 boss already destroyed: terminal normal battle
        I: { type: 'empty', activeBranch: ['J', 'O'] },
        K1: { type: 'air_raid', comps: k1Comps(true) },
        M: EMPTY_END,
        N: { type: 'boss' },
        O: { type: 'empty', activeBranch: ['P', 'Q'] },
        Q1: { isDeadEnd: true },                          // gauge 2: Q1 / Q2 have no exits yet (all their edges are numbered >= 36 = gauge 3)
        Q2: { isDeadEnd: true },
        T: deadUnreach(), U: deadUnreach(), V: deadUnreach(), W: deadUnreach(), X: deadUnreach(),
        Z: deadUnreach({ type: 'battle' }),               // gauge-3 boss: not present yet
      },
      mapWarnings: [
        WARN_SPLIT,
        '5-6-2 需先完成机关（第一血条破坏后到达 R 1 次），出击点 2 与 I~Q2 才出现；模拟器不检查。出击点 1 的编成（戦艦級2+低速、或含水母/揚陸）到不了 N。',
        WARN_GIMMICK, WARN_ROUTE, WARN_LOS, WARN_BONUS, WARN_MISC,
      ],
      historicalBonus: HISTORICAL_BONUS,
      route: route562,
    },
    {
      id: '5-6-3', name: '5-6-3 拉包尔方面海域 (P3)',
      supportAllowed: true, // Wave 104: 南方海域 support expeditions (前衛支援 33 / 艦隊決戦支援 34)
      // Z / X 最終形態 P5 / P6: air 434 / 435 -> AS 653 / AS+ 1305 (ww / enemies.json; zh 「BOSS点空优654+」; en 639 / 1278 = an older 426);
      // pre max 325 (488 / 975), after the clear 218 (327 / 654). X carries the same values (the route target equals the boss target).
      targetAirAS: 653, targetAirASPlus: 1305,
      losCn: 4, losReq: 88, losTarget: 'route',          // X (Cn4, HQ 120): >= 88 passes for sure (band 80~88)
      routeLosSaturation: { below: 51, atLeast: 88 }, // E 51~65, L 78~80, X / Y 80~88. Wave 67: LoS < below / >= atLeast route alike (census sharing; verify_wave67_census.js)
      isEO: true, hasPhases: true, gauge: { kills: 3, clearRank: null }, // ww 「ボス艦隊旗艦の撃沈で1/3減少」, 3回撃沈で海域クリア
      choices: CHOICES_3,
      nodeOverrides: {
        ...COMMON,
        G: { type: 'battle', isDeadEnd: true },
        I: { type: 'empty', activeBranch: ['J', 'O'] },
        K1: { type: 'air_raid', comps: k1Comps(false) },
        M: EMPTY_END,
        N: { type: 'battle', isDeadEnd: true },           // gauge-2 boss already destroyed: terminal normal battle (pre pool ?)
        O: { type: 'empty', activeBranch: ['P', 'Q'] },
        S: EMPTY_END,
        T: { isDeadEnd: true },
        Y: EMPTY_END,
        Z: { type: 'boss' },
      },
      mapWarnings: [
        WARN_SPLIT,
        '5-6-3 需第二血条已破坏（S~Z 出现）；模拟器不检查。I 点默认选 O（上方），出击点 1 的编成（戦艦級2+低速、或含水母/揚陸）到不了 Z；X 点空袭的最终形态与 Z 联动，通关后 X / Z 固定为クリア後编成（ww）。',
        WARN_ROUTE, WARN_LOS, WARN_BONUS, WARN_MISC,
      ],
      historicalBonus: HISTORICAL_BONUS,
      route: route563,
    },
  ],
};
