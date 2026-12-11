'use strict';

// Wave 33: 6-2 MS諸島沖 / 马绍尔群岛近海 (MS諸島防衛戦). Normal map with a 3-kill gauge: ww 「ボス艦隊旗艦の撃沈で3分の1減少
// （与ダメージでは減少しない）3回撃沈で海域クリア / ゲージ破壊前の特殊編成はなし」 (en "boss flagship sunk 3 times", zh
// 「每次击破BOSS减少1/3，3回击沉后海域攻略完成」). No monthly reset is stated anywhere (not an EO map). The boss pool does not
// depend on the gauge (ww 「編成はゲージの残量を問わずどちらも出る」, zh 「Boss点配置不随海域血量条的变化而变化」) -> hasPhases false.
// No LBAS, no resource node, no air-raid node, no night-start node, no sortie restriction (ww / en / zh are silent on all of them).
// Sources (saved copies 2026-12-01 in the wave-33 scratchpad ww62\):
//   ww = https://wikiwiki.jp/kancolle/%E4%B8%AD%E9%83%A8%E6%B5%B7%E5%9F%9F/6-2 (Last-modified 2026-11-18; ルート分岐法則更新日
//        2019/10/16) -- primary
//   en = https://en.kancollewiki.net/World_6/6-2 (modified 2025-06-03, oldid 194461)
//   zh = https://zh.kcwiki.cn/wiki/中部海域/6-2 (data/kcwiki_maps/6-2.html, oldid 137264, 2022-10-16; routing by NGA 梦美
//        pid=330616554)
//   KC3Kai edges.json "World 6-2" (MIT, 18 edges) = the ww table exactly: Start>B|C, B>C|D, C>A|D|E, D>F|H, E>F|I|J, F>I, H>G|K,
//        I>G|K, J>K. KC3 fud_weekly maelstromLoss m62: edges 4 (B>D) and 13 (C>D) = [ammo, cap 15, 0.40, 1.50].
//   KCNav = tsunkit.net routing API (Wave 33b, summary data/kcnav/6-2.json): nodesummary / comps / enemycomps 2024-12-01~
//        2026-11-30 (233393 sorties), LoS histograms 2020-04-01~2026-11-30 (HQ 120 records only, Cn 3). Edge ids = KC3 numbering.
// KCNav calibration (Wave 33b) -- what the data settled:
//   * Routing replay: every (fleet comp x edge) row of 14 comps queries (union coverage of the node exits: START 90%, B 90%,
//     C 95%, D 88%, E 96%, I 78%, H 100%) run through route(): 0 mismatches (START 170 comps / 210754 runs, B 77 / 1338,
//     C 100 / 129086, D 50 / 378, E 98 / 129618, I 50 / 2843, H 7 / 155; LoS nodes checked against each row's LoS range).
//   * START (戦艦級+空母系) 4 -> B 65%: 戦艦級 + 重巡 heavy-4 fleets (include=5,8 uncapped / include=5,9 capped at 50 rows but
//     down to 1-battle rows), counting comps observed on both edges or in the uncapped query: B 353 / C 202 = 63.6% (n=555).
//     Carrier heavy-4 fleets were not partitioned; four one-sided comps (B rows only, their C rows below the cap) are left out
//     (counting them gives 69.0%). Heavy >= 5 -> B 3525/3525. B 70% C: BB-free fleets with CL+DD <= 4 and
//     空母系 <= 2 C 44 / D 18 = 71% (n=62); CL+DD >= 5 -> D 224/224. ww kept (= data).
//   * E 43 / 50 band (HQ 120, n=424 inside the band): J share per floor(LoS) 43..49 = 11.9 / 20.8 / 34.1 / 45.7 / 52.0 / 83.8 /
//     85.2% vs staircase 12.5 .. 87.5% (chi2 5.1, df 7); below 43 J 0 / I 8603, at >= 50 I 0 / J 211764 (en 51 rejected).
//   * I 35 / 40 band (HQ 120, n=132 inside): K share 44 / 20 / 55 / 78 / 82% vs staircase 17 .. 83% (chi2 13.2, df 5, bin 35 high;
//     flat 50% rejected, log-lik -91.5 vs -76.1); below 35 K 0 / G 66, at >= 40 G 0 / K 11054 (en 34 / 41 rejected) -> staircase
//     kept (small sample).
//   * H: too few records (all HQ since 2020-04: H>G 3 at LoS -14 / 12 / 27, H>K min 42) -> ww 32, en 41 and zh 40 all fit; ww kept.
//   * Boss pool vs clear state: K cleared=0 P2 60.7% (n=410), last kill 59.9% (n=137), cleared=1 58.8% (n=28642) -> hasPhases
//     false confirmed (ww / zh).
// Route names (ww): 北 BDHK, 中央 (B|C)DFIK, 南3戦 CE(I|J)K, 南4戦 CEFIK.
// Node types: A / E / G empty (「気のせいだった」); A (C, heavy fleets) and G (H / I, LoS fail) are dead ends; D 強うずしお (ammo);
//   B C F H I J normal day battles; K boss (敵攻略部隊本体, 輸送ワ級flagship).
// Terms (ww 注意すべき艦種表記): 戦艦級 = BB + FBB + BBV (BBAll), 空母系 = CV + CVB + CVL (CVAll; zh's abbreviation table writes
//   CV系 = CV + CVB but its text says 空母系 includes 轻空母 -> ww), 重巡級 = CA + CAV (CAAll), 潜水艦 = SS + SSV (SSAll; 潜水母艦 AS is
//   not one), 航空戦艦 = BBV, 航巡 = CAV, 水母 = AV, 揚陸艦 = LHA, 軽巡 = stype CL only (the rules say 軽巡, not 軽巡級; zh CL+DD),
//   駆逐 = DD (ww *4 「海防艦は駆逐の代わりにならない」). No named ships.
// LoS: Cn 3 (ww 「このマップの分岐点係数は 3」, en Cn3, zh 分歧点系数=3), thresholds at HQ 120 (ww 「120未満の場合は+1以上の余裕」).
//   zh adds HQ-coefficient-0.35 variants (E >= 56 / < 49, I >= 46): the same thresholds expressed in 0.35-coefficient units
//   (0.05 x 120 = 6), not a +6 shift. If 0.35 is right, a player at HQ h needs about 0.05 x (120 - h) more standard-formula LoS
//   (Lv100 ~ +1), matching ww's +1 margin below Lv120 -- not modelled (standard formula), mapWarning. KCNav HQ <= 100 E histogram
//   (2020-04~, 1 request) is too thin to test it: 41~43 I 67 / J 0 (staircase would expect ~1 J at 43), no records at 44~54.
//   Random LoS bands (no ratio on any wiki): integer staircase (floor(LoS) - lo + 1) / (hi - lo + 1) -- the shape of the 5-4 L / M,
//   5-5 O / P and 7-4 M bands (Wave 31) and ww 5-4's 「索敵スコアが1上がるごとに均等に到達率が上昇」; confirmed for 6-2 E and
//   consistent for I by the KCNav HQ-120 histograms (above).
//   Strictest boss route: I needs 40 (central and south routes; at E every fleet that passes the F check reaches the boss through I
//   or J once LoS >= 40), H needs 32 (north) -> losReq 40, losTarget 'route'.
// Disagreements (ww kept; KCNav checks per item):
//   * START: en 「BBV >= 2 OR (F)BB(V)+CV(L/B) <= 3 -> C; >= 5 -> B; else random」 (BBV only, no 65%) vs ww / zh
//     (航空戦艦+航巡+水母+揚陸艦) <= 1 gate and 65% B -> ww (= zh; KCNav 63.6%, n=555).
//   * B: en 「slow ship OR (F)BB(V) OR CL+DD <= 3 -> C, else random」 vs ww / zh 「空母系<=2 かつ 戦艦級0隻で C寄り(70%)、それ以外C」
//     -> ww (= zh; KCNav against en: slow fleets AV2 CL3 DD (speed 5) C 3 / D 3 and AV CL3 DD2 (speed 5) D 2 at B).
//   * D: en 「CL+DD >= 5 AND DD >= 3 AND no BB / CV -> H」 = ww (same fleets).
//   * E: en I < 43 / J > 51 (Cn3) vs ww / zh 43 / 50 -> ww (KCNav: no I at >= 50).
//   * H: ww 「索敵不足でG / 索敵スコア32以上でK」 (no "?"); en "LoS > 41 -> K"; zh 「样本太少索敌边界不明，可能40以上去K」 -> ww 32,
//     mapWarning (KCNav cannot separate them; if en / zh are right the north route reach is overstated at LoS 32 ~ 41).
//   * I: ww 35? / 40 vs en 34 / 41 -> ww (zh 35 / 40 = ww; KCNav confirms 35 / 40, the "?" is dropped).
//   * D maelstrom: ww table 「強うずしお(弾薬) 基本喪失割合 40% 又は 150%、1戦目後 32% / 120%（喪失上限値:15）」 + radar table
//     (= rate x engine WHIRLPOOL_RADAR_MULT) = KC3 [cap 15, 0.40, 1.50]; ww / zh body text 「電探3つでも75%は弾薬を喪失」 contradicts
//     the cap 15 -> table / KC3 kept (cap 15), noted in mapWarnings. The strong-trigger probability is the engine default (25%, en).
// Enemy data: map_nodes.json (zh parse) has formation 単縦 for every row (the parser missed zh's 阵 cells) -> setFormations per the
//   ww table (rowspans read from the raw HTML: B P2 複縦/輪形, H P1 単縦/複縦), except B P1 = 複縦 only and H P2 = 単縦 only as zh
//   says (KCNav B P1 312/312 複縦, H P2 21/21 単縦; Wave 33 had followed the ww rowspan). Escorts: KCNav I パターン2 = zh (last ship
//   駆逐ロ級後期型 1576, 2162 battles) and J パターン3 = zh (駆逐ハ級後期型 1577 x2, 20232 battles) -> the Wave 33 ww / en "fixes"
//   (1578 / 1575) are reverted. zh / ww row order differs; the source text names the ww パターン.
// Comp weights / formation weights: KCNav appearance rates (all HQ, 2024-12-01~2026-11-30; no wiki gives rates). Every comp KCNav
//   shows is in the wiki pools (none added); none of the wiki comps is missing. HQ dependence (enemycomps maxHqLevel 99 / 109 /
//   114 / 117 / 119 vs all):
//   * C パターン4 (ヌ級fs、ル級fs、リ級e …) only at HQ <= 109 (126 of 1083 battles there, 0 of 79470 at HQ 110~120) -> maxHq 109;
//     the other C shares (and P3's, which P4 partly replaces at low HQ) per band <= 109 / 110~120 (weightByHq).
//   * F パターン2 (ヲ級fs白、ツ級×2、イ級後期型×3) formation flips with HQ: <= 109 輪形 149/149, 110~119 複縦 45 / 輪形 139, HQ 120
//     複縦 338/338 -> one comp 複縦/輪形 with per-HQ-band formation weights (formationWeightsByHq, Wave 33b engine field; the
//     Wave 33b first pass split it into two comps); F weights per band <= 109 / 110~119 / 120 (P1 2-carrier share 22% below 120,
//     36% at 120).
//   Banding rule for the remaining <= 119 vs 120 differences: banded when the two-proportion |z| >= 3, else the all-HQ value.
//   * I / K comp shares (wh, bands <= 119 / 120): I P2 51.4% (n=975) vs 57.6% (n=2886), z 3.4; K P2 63.0% (n=1809) vs 58.6%
//     (n=51859), z 3.7. B (n=97 below 120) / J (n=1517) show no shift -> all-HQ.
//   * K パターン2 formation (fwh): 単縦 48% at HQ <= 119 (n=1139) vs 57% at HQ 120 (n=30381), z ~6. I P2 単縦 36.5% vs 43.1%
//     (n=501 / 1661, z 2.6) and B P2 (n=57 below 120) stay on the all-HQ split.
//   * Wave 33e, kills left (data/kcnav/6-2.json enemycompsGaugeLevel, 15 queries): the gauge-reduction phase per single level
//     (cleared=0&minGaugeLevel=k&maxGaugeLevel=k, k = 3 / 2; the two levels add up exactly to the pooled pre query) at K (n=140 / 133),
//     C (237 / 257), J (89 / 104), I (114 / 108), F (117 / 111); B / H skipped (745 / 53 battles in the whole window). No comp
//     differs between the levels (max |z| 1.15, K P2 57.9 vs 64.7 %) -> no weightByGaugeLeft; the boss is level-independent as
//     well (hasPhases false stands; with --gauge-left the pools are the default ones). The HQ bands of C / F / I / K are not a
//     level-mix artifact (the level pools are alike, so no mix of them can produce an HQ difference) -> kept.

const { fleetCounts, prob } = require('../routeKit');
const { withKcnav } = require('./_kcnav');

const SRC_WW = 'https://wikiwiki.jp/kancolle/%E4%B8%AD%E9%83%A8%E6%B5%B7%E5%9F%9F/6-2';

const losStair = (los, lo, hi) => (los >= hi ? 1 : los < lo ? 0 : (Math.floor(los) - lo + 1) / (hi - lo + 1));

function route(cur, fleet, hq, calcLoS) {
  const c = fleetCounts(fleet);
  const heavy = c.BBAll + c.CVAll;
  const cldd = c.CL + c.DD;
  switch (cur) {
    case 'START':
      // ww 出撃: (軽巡+駆逐)4隻以上でB / (航空戦艦+航巡+水母+揚陸艦)1隻以下 かつ 潜水艦4隻以下の場合 ・(戦艦級+空母系)5隻以上でB
      // ・(戦艦級+空母系)4隻以上でBマス寄り(65%)のランダム / それ以外はC (zh = ww without the 潜水艦 clause, which is vacuous)
      if (cldd >= 4) return 'B';
      if (c.BBV + c.CAV + c.AV + c.LHA <= 1 && c.SSAll <= 4) {
        if (heavy >= 5) return 'B';
        if (heavy >= 4) return prob(0.65, 'B', 'C'); // KCNav 63.6% (n=555)
      }
      return 'C';
    case 'B':
      // ww B: (軽巡+駆逐)5隻以上でD / 空母系2隻以下 かつ 戦艦級0隻でCマス寄り(70%)のランダム / それ以外はC (zh = ww)
      if (cldd >= 5) return 'D';
      if (c.CVAll <= 2 && c.BBAll === 0) return prob(0.70, 'C', 'D'); // KCNav 71% (n=62)
      return 'C';
    case 'C':
      // ww C: 潜水艦6隻でA / (戦艦級+空母系)5隻以上でA / (戦艦級+空母系+重巡級)6隻でA / (戦艦級+空母系+潜水艦)6隻でA /
      // (戦艦級+空母系)2隻以下でE / それ以外はD (zh agrees; en lacks the 空母系+戦艦級 >= 5 and +潜水艦 = 6 A rules -> ww)
      if (c.SSAll === 6) return 'A';
      if (heavy >= 5) return 'A';
      if (heavy + c.CAAll === 6) return 'A';
      if (heavy + c.SSAll === 6) return 'A';
      if (heavy <= 2) return 'E';
      return 'D';
    case 'D':
      // ww D: 駆逐2隻以下でF / 戦艦級 または 空母系を含むとF / (軽巡+駆逐)4隻以下でF / それ以外はH (zh / en agree)
      if (c.DD <= 2) return 'F';
      if (heavy >= 1) return 'F';
      if (cldd <= 4) return 'F';
      return 'H';
    case 'E': {
      // ww E: 戦艦級2隻以上 / 空母系2隻以上 / 駆逐1隻以下(*4 海防艦は代わりにならない) のどれかでF; 索敵スコア43未満でI /
      // 43以上50未満でIマス または Jマスのランダム / 50以上でJ (Cn 3; zh = ww; en 43 / 51)
      if (c.BBAll >= 2 || c.CVAll >= 2 || c.DD <= 1) return 'F';
      const los = calcLoS(fleet, hq, 3);
      return prob(losStair(los, 43, 50), 'J', 'I'); // 1/8 .. 7/8 at 43 .. 49 (KCNav HQ 120, n=424: staircase confirmed)
    }
    case 'F': return 'I';
    case 'H':
      // ww H: 索敵不足でG / 索敵スコア32以上でK (en > 41, zh 「可能40以上」 -> ww, mapWarning; KCNav G <= 27.5 / K >= 42: undecided)
      return calcLoS(fleet, hq, 3) >= 32 ? 'K' : 'G';
    case 'I': {
      // ww I: 潜水艦4隻以上でG / 索敵スコア35?未満でG / 35?以上40未満でランダム / 40以上でK (zh 35 / 40; en 34 / 41;
      // KCNav HQ 120: 35 / 40 exact)
      if (c.SSAll >= 4) return 'G';
      const los = calcLoS(fleet, hq, 3);
      return prob(losStair(los, 35, 40), 'K', 'G'); // 1/6 .. 5/6 at 35 .. 39 (KCNav n=132: consistent, small sample)
    }
    case 'J': return 'K';
    default: return null; // A / G dead ends, K boss
  }
}

const n = (node, title) => `${SRC_WW} ${node}マス（${title}）`;
const B_SRC = n('B', '敵攻略支援部隊A群');
const C_SRC = n('C', '敵攻略支援部隊B群');
const F_SRC = n('F', '敵空母機動部隊');
const H_SRC = n('H', '敵高速水上打撃部隊');
const I_SRC = n('I', '敵任務部隊B群');
const J_SRC = n('J', '敵任務部隊A群');
const K_SRC = n('K', 'ボス 敵攻略部隊本体');
const ZH_F = 'zh 解析阵型全为単縦（解析遗漏）→ 按 ww 表';
const KC_WIN = '2024-12-01~2026-11-30';

// KCNav appearance rates (withKcnav: w = all-HQ share %, fw = formation split parallel to the comp's formations, hq = hard HQ
// bound, wh = HQ-banded shares [[maxHq, %], ...] which replace w for drawing (a band value of a comp excluded there by its HQ
// bound repeats the neighbouring value and is never drawn), fwh = HQ-banded formation splits [[maxHq, [battles per formation]],
// ...] which replace fw). Formations of single-formation comps all match (C / J / F P1 P3 / I P1).
const KCNAV = {
  B: { n: 745, win: KC_WIN, w: { 0: 58.1, 1: 41.9 }, fw: { 0: [55, 45] }, note: 'HQ<=119 n=97 同比例' },
  C: {
    n: 80553, win: KC_WIN, w: { 0: 40.3, 1: 34.7, 2: 0.2, 3: 24.9 }, hq: { 2: { maxHq: 109 } },
    wh: { 0: [[109, 45.5], [120, 40.2]], 1: [[109, 18.3], [120, 34.9]], 2: [[109, 11.6], [120, 11.6]], 3: [[109, 24.6], [120, 24.9]] },
    note: '分段样本 HQ<=109 n=1083 / HQ 110~120 n=79470（パターン4 HQ>=110 为 0）',
  },
  F: {
    n: 2586, win: KC_WIN, w: { 0: 43.2, 1: 30.9, 2: 25.9 },
    wh: { 0: [[109, 39.5], [119, 45.1], [120, 43.4]], 1: [[109, 22.8], [119, 22.1], [120, 35.9]], 2: [[109, 37.7], [119, 32.8], [120, 20.7]] },
    // パターン2 複縦 : 輪形 battles per band (<= 109 輪形 only, HQ 120 複縦 only)
    fwh: { 2: [[109, [0, 149]], [119, [45, 139]], [120, [338, 0]]] },
    note: '分段样本 HQ<=109 n=395 / 110~119 n=561 / 120 n=1630',
  },
  H: { n: 53, win: KC_WIN, w: { 0: 60.4, 1: 39.6 }, fw: { 0: [62, 38] }, note: '样本少' },
  I: {
    n: 3861, win: KC_WIN, w: { 0: 56, 1: 44 }, fw: { 0: [42, 58] }, wh: { 0: [[119, 51.4], [120, 57.6]], 1: [[119, 48.6], [120, 42.4]] },
    note: '分段样本 HQ<=119 n=975 / 120 n=2886；パターン2 単縦 HQ<=119 36.5% / 120 43.1%（差异不显著，阵型未分段）',
  },
  J: { n: 57807, win: KC_WIN, w: { 0: 34.9, 1: 35, 2: 30.1 } },
  // K パターン2 単縦 : 輪形 by HQ: <= 119 548 : 591 (n=1139), 120 17372 : 13009 (n=30381; all HQ 57 : 43)
  K: { n: 53668, win: KC_WIN, w: { 0: 41.3, 1: 58.7 }, wh: { 0: [[119, 37.0], [120, 41.4]], 1: [[119, 63.0], [120, 58.6]] }, fwh: { 1: [[119, [548, 591]], [120, [17372, 13009]]] }, note: '分段样本 HQ<=119 n=1809 / 120 n=51859；未破图 n=410 中 パターン2 60.7%、最后一击 n=137 59.9%、破图后 n=28642 58.8%：与破图状态无关（hasPhases false）' },
};

module.exports = {
  baseMapId: '6-2',
  // ww D 「強うずしお(弾薬) 基本喪失割合:40%, 又は150% … 喪失上限値:15」 = KC3 m62 [ammo, 15, 0.40, 1.50] (en: 6-2 D Ammo Strong).
  // The resource (ammo) comes from map_nodes.json (zh 「弹药旋流」).
  maelstrom: { D: { cap: 15, rate: 0.40, strongRate: 1.50 } },
  extraComps: {},
  compRules: {
    '6-2': withKcnav({
      // zh idx -> ww パターン (ww table rows verified in the raw HTML incl. rowspans)
      B: [
        { idx: 0, setFormations: [2, 3], source: `${B_SRC} パターン2（重巡リ級fs、軽母ヌ級e×2、ツ級、イ級後期型×2）複縦/輪形（${ZH_F}）` },
        { idx: 1, setFormations: [2], source: `${B_SRC} パターン1（重巡リ級fs、軽母ヌ級e、ツ級、イ級後期型×3）複縦（zh 仅复縦，KCNav 312/312 複縦；ww 阵型格 rowspan=2 复縦/輪形未采用）` },
      ],
      C: [
        { idx: 0, setFormations: [2], source: `${C_SRC} パターン1（ル級fs、リ級e×2、ヌ級e、イ級後期型×2）複縦（${ZH_F}）` },
        { idx: 1, setFormations: [3], source: `${C_SRC} パターン3（ル級fs、ヌ級e、リ級e、ツ級、イ級後期型×2）輪形（${ZH_F}）` },
        { idx: 2, setFormations: [3], source: `${C_SRC} パターン4（ヌ級fs、ル級fs、リ級e、ツ級、イ級後期型×2）輪形（${ZH_F}）；只在司令部 Lv109 以下出现（KCNav，wiki 未记）` },
        { idx: 3, setFormations: [3], source: `${C_SRC} パターン2（ヌ級fs×2、ル級e、ツ級、イ級後期型×2）輪形（${ZH_F}）` },
      ],
      F: [
        { idx: 0, setFormations: [3], source: `${F_SRC} パターン3（ヲ級fs白、リ級fs、ツ級×2、イ級後期型×2）輪形（${ZH_F}）` },
        { idx: 1, setFormations: [3], source: `${F_SRC} パターン1（ヲ級fs白×2、ツ級e、ロ級後期型、イ級後期型×2）輪形，敌制空 168（${ZH_F}）` },
        { idx: 2, setFormations: [2, 3], source: `${F_SRC} パターン2（ヲ級fs白、ツ級×2、イ級後期型×3）複縦/輪形（${ZH_F}）；阵型随 HQ 变化（KCNav 複縦:輪形 HQ<=109 0:149、110~119 45:139、HQ120 338:0 → formationWeightsByHq）` },
      ],
      H: [
        { idx: 0, setFormations: [1, 2], source: `${H_SRC} パターン1（タ級fs、リ級e、ツ級e、ハ級後期型、ロ級後期型×2）単縦/複縦（${ZH_F}）` },
        { idx: 1, setFormations: [1], source: `${H_SRC} パターン2（タ級fs、リ級fs、リ級e、ツ級e、ハ級後期型×2）単縦（zh 仅単縦，KCNav 21/21 単縦；ww 阵型格 rowspan=2 単縦/複縦未采用）` },
      ],
      I: [
        { idx: 0, setFormations: [1, 2], source: `${I_SRC} パターン2（ル級fs×2、ヌ級fs、ツ級、ハ級後期型、ロ級後期型 1576）単縦/複縦；末位按 zh（KCNav 2162 场均为 1576；ww / en 写作ニ級後期型 1578，未采用）` },
        { idx: 1, setFormations: [2], source: `${I_SRC} パターン1（ル級fs×2、ツ級×2、ロ級後期型×2）複縦（${ZH_F}）` },
      ],
      J: [
        { idx: 0, setFormations: [3], source: `${J_SRC} パターン2（ヲ級改fs、ル級fs、ツ級e、ハ級後期型、ロ級後期型×2）輪形，敌制空 102（${ZH_F}）` },
        { idx: 1, setFormations: [2], source: `${J_SRC} パターン3（リ級改fs、ル級fs、ヌ級e、ツ級、ハ級後期型×2）複縦；随伴驱逐按 zh 1577（KCNav 20232 场均为 1577；ww / en 写作イ級後期型 1575，未采用）` },
        { idx: 2, setFormations: [1], source: `${J_SRC} パターン1（ル級改fs、ル級e×2、ツ級e、ハ級後期型×2）単縦（${ZH_F}）` },
      ],
      K: [
        { idx: 0, setFormations: [1], source: `${K_SRC} パターン1（ワ級fs、ル級改fs、ツ級e×2、ニ級後期型×2）単縦（${ZH_F}）` },
        { idx: 1, setFormations: [1, 3], source: `${K_SRC} パターン2（ワ級fs、ヲ級fs白、ル級改fs、ツ級e、ニ級後期型×2）単縦/輪形，敌制空 84（ww「ヲ級flagship入り編成に限り輪形陣のパターンもある」）` },
      ],
    }, KCNAV),
  },
  resourceGains: {},
  poiCells: {},
  routeShipGroups: {},
  defs: [{
    id: '6-2',
    name: '6-2 马绍尔群岛近海',
    // Boss K P2 (空母ヲ級flagship 艦載機白): enemy air 84 -> AS 126 / AS+ 252 (ww / zh 「K优势126」; en's boss 153 / 306 is the J P2
    // value). Strongest en-route: F P1 168 (AS 252 / AS+ 504 = zh 制空确保 504), J P2 102 (153 / 306).
    targetAirAS: 126,
    targetAirASPlus: 252,
    losCn: 3,
    losReq: 40, // strictest boss route: I 40 (central / south); north H 32; E's J branch (50) is not needed for the boss
    losTarget: 'route', // optimizer LoS target per fleet route (losReq = strictest boss route, fallback / display)
    routeLosSaturation: { below: 32, atLeast: 50 }, // H >= 32, I 35~40, E 43~50 staircases. Wave 67: LoS < below / >= atLeast route alike (census sharing; verify_wave67_census.js)
    isEO: false,
    hasPhases: false, // boss pool independent of the gauge (ww / zh)
    gauge: { kills: 3, clearRank: null }, // ww: boss flagship sunk 3 times (rank irrelevant)
    routeShips: [],
    nodeOverrides: {
      A: { type: 'empty', isDeadEnd: true }, // 気のせいだった (C: heavy fleets)
      D: { type: 'whirlpool' },             // 強うずしお (ammo), maelstrom table above
      E: { type: 'empty' },
      G: { type: 'empty', isDeadEnd: true }, // 気のせいだった (H / I: LoS fail, I: 潜水艦4隻以上)
      K: { type: 'boss' },
    },
    mapWarnings: [
      '6-2 H 点索敌阈值仍有争议：ww 为 32（en >41，zh「样本太少，可能 40 以上」），按 ww；KCNav 记录太少（去 G 仅 3 次、索敌均 ≤27.5，去 K 最低 42）无法区分。若实际更高，北路 BDHK 索敌 32~41 时 Boss 到达率偏高。（KCNav：E 43/50 随机带已确认；I 35/40 阈值已确认，随机带形状与阶梯大致一致（样本 132））',
      '6-2 低于司令部 Lv120 时：zh 认为本图司令部系数可能为 0.35（未模拟）；若属实，按标准公式所需索敌约高 0.05×(120−司令部等级)（Lv100 约 +1），与 ww「Lv120 以下留 +1 余量」一致；KCNav 只用 HQ120 记录核对了阈值。',
      '6-2 D 强旋涡（弹药）按 ww 表 / KC3 取单舰损失上限 15、40% / 150%（强判定概率为引擎默认 25%）；ww / zh 正文称「电探 3 个仍失 75% 弹药」，与上限 15 矛盾，中路/北路 Boss 火力可能偏乐观。',
    ],
    route,
  }],
};

