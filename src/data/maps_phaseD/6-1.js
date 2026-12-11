'use strict';

// Wave 33: 6-1 中部海域哨戒線 / 中部海域警戒线 (潜水艦作戦). Normal map WITHOUT a gauge: one boss B rank or better clears it
// (ww 備考「戦力HPゲージなし、突破条件はボス戦B勝利以上」, en "To clear the map: B+ rank the boss node", zh). No LBAS, no
// resource node, no maelstrom, no phase dependent enemy pools (HQ-banded KCNav weights at C / F / K, see below). The player fleet is (mostly) submarines; EVERY enemy fleet is
// a surface fleet with sonar / depth-charge escorts (ww / zh 攻略: 「全ての戦闘マスにおいて対潜装備をした駆逐・軽巡が確定で3隻以上」).
// Sources (saved copies 2026-12-01 in %TEMP%\kcw\wave33\src61\):
//   ww = https://wikiwiki.jp/kancolle/%E4%B8%AD%E9%83%A8%E6%B5%B7%E5%9F%9F/6-1 (Last-modified 2026-11-04; ルート分岐法則更新日
//        2019/10/16) -- primary
//   en = https://en.kancollewiki.net/World_6/6-1 (modified 2026-02-11; enemy table with formations per row)
//   zh = https://zh.kcwiki.cn/wiki/中部海域/6-1 (data/kcwiki_maps/6-1.html, revision 181131, page dated 2026-01-08; routing by
//        NGA 梦美 pid=330616454)
//   KC3Kai edges.json "World 6-1" (MIT): Start>A|B|C, A>D|F, C>F, D>F, F>G, G>H|I, H>E|J|K (13 edges; = KCNav edge ids 1..13).
//   KCNav = tsunkit.net routing API (Wave 33b, 2026-12-01; summary data/kcnav/6-1.json): nodesummary / comps 2024-12-01~2026-11-30
//        (50 422 sorties), enemycomps 2024-12-01~2026-11-30 (C / K also 2020-04-01~), LoS histograms 2020-04-01~2026-11-30 HQ 120.
// Node types: A / B / E / G empty (「気のせいだった」); B (start), E (H, LoS fail) dead ends; C / D / F / H / I / J normal day
//   battles; I (敵機動部隊, 空母棲鬼) and J (敵輸送船団) are battle dead ends (en route "C F G I"; ww / zh 「ハズレマス」「沟点」);
//   K boss (敵回航中空母, 空母ヲ級flagship).
// Terms (ww 注意すべき艦種表記): 戦艦級 = BB + FBB + BBV (BBAll), 空母系 = CV + CVB + CVL (CVAll), 重巡級 = CA + CAV (CAAll),
//   潜水艦 = SS + SSV (SSAll), 潜水母艦 = AS (大鯨 / 迅鯨 / 長鯨 / 平安丸; 「潜水空母ではない」), 軽巡 = stype CL only (the rules
//   say 軽巡, not 軽巡級), 駆逐 = DD (海防 not included). No named ships.
// Routing replay (KCNav comps, disjoint include / exclude partitions; every row replayed through route() below): START 49 153
//   records (97.5% of the 50 422 START runs; rows below the 50-row cap missing), A 20 074 (100%), G 34 788 (99.6%) -> 0
//   mismatches. START single / double submarine fleets go B (SS x1 260, SSV x1 33, SS x2 / SSV x2 / SS+SSV 6 records): ww's
//   「潜水艦3隻以上」 confirmed over en's "SS(V) only" (the old disagreement below is settled by data).
// LoS: Cn 4 (formula 33), thresholds at HQ 120 (ww; 「120未満の場合は+1以上の余裕」). KCNav HQ 120 histograms (Cn4, split by AS)
//   confirm every threshold: G below 12 I (89 records; 14 H), AS fleets 16+ always H unless a fixed I rule applies (34 254 H);
//   H below 20 only E (41), E only at <= 24, J only at 22~35, K at 20+, only K at 36+ (69 061). The 14 G / 12 H records below 12
//   that pass are mostly pure-sub fleets at negative Cn4 that pass both checks: mis-computed LoS on KCNav, ignored.
//   zh adds that the HQ coefficient of this map may be 0.35 (H: 25 -> 31, 36 -> 42 at 0.35). In standard-formula terms a player
//   at HQ h would then need about 0.05 x (120 - h) more LoS (Lv100 ~ +1), not a fixed offset. KCNav LoS histograms with
//   maxHqLevel=100 (G n = 130, H n = 56) have no records near the 12 / 16 / 20 / 25 / 36 thresholds that could show a +1 shift
//   -> undecided; not modelled (standard formula), mapWarning.
// Random LoS bands (ww / en / zh: "ランダム", no ratios):
//   * G 12~16: integer staircase losStair (project convention; KCNav HQ 120: AS n = 10, no AS n = 19 -- too few to decide, "?").
//   * G no-AS off-route: ww 「潜水母艦を含まず索敵スコア16以上の場合Hマス寄り(85%)」, en / zh 15% I regardless of LoS. KCNav: every
//     no-AS fleet with >= 3 subs and <= 1 戦艦級+空母系+重巡級 (CV / CVB / CVL / AV / BBV variants alike) goes I 15.4% (comps rows
//     whose minimum Cn4 >= 16: n = 8 512; 2 548 of all 16 152 records = 15.8% incl. LoS fails); pure-sub fleets (HQ 120 LoS
//     histogram, every surface stype excluded) 419 of 2 922 = 14.3% at Cn4 >= 16; AS fleets 21 of 18 300 (LoS fails).
//     -> 15% confirmed; rolled first, then the LoS check (zh structure) -> 0.85 x losStair inside 12~16 "?".
//   * H 20~25 (AS and no-AS alike): E vs pass on the integer staircase (KCNav HQ 120: AS E 20 / K 21, log-likelihood staircase
//     -26.1 vs flat 50% -28.4; all log-likelihoods here are on the floored bins of data/kcnav/6-1.json; no-AS E 26 of 55
//     follows the same staircase). A passing AS fleet goes K; a passing no-AS fleet goes J or K 50 : 50 "?" (KCNav 16 J : 13 K).
//     Replaces the former three-way 1/3 each (log-lik -60.4 -> -52.1, n = 55).
//   * H no-AS 25~36: J / K integer staircase losStair kept "?" (band ends 25 / 36 confirmed; staircase log-lik -169.0 vs flat 50%
//     -180.2, n = 260). The shape is NOT settled: the records cluster around a few players (e.g. 50 at Cn4 27.x), K is 43% at
//     25~31, 50% at 32, 82% at 33~35, and Cn4 25~26 shows K 11 / 18 where the staircase gives 1~2 / 12; the model also drops
//     from K ~42% at 24.x (5/6 x 1/2) to 1/12 at 25.
// Disagreements:
//   * START all-sub rule: ww / zh 「潜水艦3隻以上 かつ 潜水艦以外の艦種なしでA」; en "Fleet contains SS(V) only" (no minimum) -> ww
//     (KCNav: 1~2-sub fleets go B, see the replay above).
//   * G 「(戦艦級+空母系+重巡級)2隻でI」 (ww / zh 「>=2」, en ≥ 2): identical in practice (>= 3 goes B at the start); KCNav: every
//     row with 2 such ships at G went I (e.g. CV CA CL SSV SSV SS 13 / 13).
//   * Enemy data: map_nodes.json (zh parse) has wrong formations for every node (the parser takes a single formation per row) ->
//     compRules below (ww table, checked against KCNav). H パターン1 escorts: zh 駆逐ロ級後期型 (1576), ww / en イ級後期型 (1575) ->
//     KCNav 6 914 battles all 1576 -> zh kept (the Wave 33 ww / en correction is reverted). J formations: ww 単縦 for both rows, zh
//     単縦/複縦/輪形 and 輪形 -> KCNav (n = 13 / 8) shows exactly zh's sets -> zh.
//   * C パターン3 (ル級fs、ヌ級fs、リ級fs、ツ級、ニ級後期型×2; ww / en) and K パターン3 (ヲ級fs、リ級fs、ヘ級elite、ツ級、ハ級後期型×2;
//     ww / en; formation unclear: ww cell spill-over 単縦 vs en 輪形) never appear on KCNav: C 0 of 75 450, K 0 of 61 277 battles
//     since 2020-04-01 -> not simulated (removed from extraComps; the K P3 formation question is moot).
// Comp weights: KCNav appearance rates and formation shares (withKcnav; no rates on any wiki).

const { fleetCounts, prob } = require('../routeKit');
const { withKcnav } = require('./_kcnav');

const SRC_WW = 'https://wikiwiki.jp/kancolle/%E4%B8%AD%E9%83%A8%E6%B5%B7%E5%9F%9F/6-1';
const SRC_ZH = 'https://zh.kcwiki.cn/wiki/中部海域/6-1';
// Two-way random LoS band without a wiki ratio: integer staircase (project convention, 5-4 / 5-5 / 6-2) "?"
const losStair = (los, lo, hi) => (los >= hi ? 1 : los < lo ? 0 : (Math.floor(los) - lo + 1) / (hi - lo + 1));

function route(cur, fleet, hq, calcLoS) {
  const c = fleetCounts(fleet);
  switch (cur) {
    case 'START':
      if (c.BBAll + c.CVAll + c.CAAll >= 3 || c.BBAll >= 2) return 'B';
      if (c.SSAll >= 3 && c.SSAll === c.n) return 'A';                          // 潜水艦3隻以上 かつ 潜水艦以外なし
      if (c.AS === 1 && c.SSAll >= 3 && c.AS + c.SSAll === c.n) return 'A';     // 潜水母艦(過不足なく)1 + 潜水艦3以上のみ
      if (c.AS === 1 && c.SSAll === 3 && c.DD === 2) return 'A';
      if (c.AS === 1 && c.SSAll === 4 && c.CL + c.DD === 1) return 'A';
      if (c.CL + c.DD === 0) return 'B';
      return 'C';
    case 'A': return c.AS >= 1 ? 'F' : 'D';
    case 'C': return 'F';
    case 'D': return 'F';
    case 'F': return 'G';
    case 'G': {
      if (c.SSAll <= 2) return 'I';
      if (c.BBAll + c.CVAll + c.CAAll >= 2) return 'I';
      const los = calcLoS(fleet, hq, 4);
      if (los < 12) return 'I';
      if (c.AS >= 1) return los >= 16 ? 'H' : prob(losStair(los, 12, 16), 'H', 'I'); // 12~16: 「ランダム」 staircase ?
      if (Math.random() < 0.15) return 'I';                                     // no AS: 15% off-route (ww 85% H; KCNav 15.4%)
      return los >= 16 ? 'H' : prob(losStair(los, 12, 16), 'H', 'I');
    }
    case 'H': {
      const los = calcLoS(fleet, hq, 4);
      if (los < 20) return 'E';
      if (los < 25) {
        // 20~25: E or pass on the staircase (KCNav HQ 120, AS and no-AS); pass: AS -> K, no AS -> J / K 50 : 50 ? (16 : 13)
        if (!prob(losStair(los, 20, 25), true, false)) return 'E';
        return c.AS >= 1 ? 'K' : prob(0.5, 'K', 'J');
      }
      if (c.AS >= 1 || los >= 36) return 'K';
      return prob(losStair(los, 25, 36), 'K', 'J');                             // no AS 25~36: J / K random, staircase ?
    }
    default: return null; // B / E / I / J dead ends, K boss
  }
}

// ---- Enemy comps (ww table; ids from zh / en; rates and formation shares from KCNav) -------------------------------------------
// Formation ids: 1 単縦, 2 複縦, 3 輪形, 4 梯形. zh idx -> ww pattern noted per rule. Every rule sets the formation list explicitly
// (the zh parse is wrong on this page). KCNav window 2024-12-01~2026-11-30 (data/kcnav/6-1.json).
const r = (node, idx, p, forms, extra = '', more = {}) => ({ idx, setFormations: forms, ...more, source: `${SRC_WW} ${node}マス パターン${p}${extra}` });
const KC_WIN = '2024-12-01~2026-11-30';

module.exports = {
  baseMapId: '6-1',
  maelstrom: {},
  // ww / en C パターン3 and K パターン3 are not added: KCNav never saw them (C 0 / 75 450, K 0 / 61 277 battles, 2020-04-01~).
  extraComps: {},
  compRules: {
    '6-1': withKcnav({
      C: [
        r('C', 0, 1, [2], '（リ級elite、イ級後期型×2；複縦）'),
        r('C', 1, 2, [1, 2], '（リ級fs、ロ級後期型×2；単縦/複縦）'),
      ],
      // KCNav also shows 複縦 4 times in 1 403 battles (0.3%): ignored (ww / en / zh 単縦/輪形/梯形).
      D: [r('D', 0, 1, [1, 3, 4], '（ホ級fs；単縦/輪形/梯形；en 同，zh 同；KCNav 另有複縦 4/1403 次，忽略）')],
      F: [
        r('F', 0, 1, [2], '（ハ級elite×2；複縦）'),
        r('F', 1, 2, [2], '（ニ級elite×2；複縦）'),
        r('F', 2, 4, [2], '（ト級elite；複縦；KCNav 仅 HQ<=119 出现）'),
        r('F', 3, 3, [3], '（輸送ワ級elite×2；輪形）'),
      ],
      H: [
        r('H', 0, 2, [3], '（リ級fs、ハ級elite×2、ツ級、ロ級後期型×2；輪形）'),
        r('H', 1, 3, [2], '（リ級fs、リ級elite、チ級elite、ツ級；複縦）'),
        r('H', 2, 1, [4], '（リ級fs、ヘ級fs、ハ級elite×2、ロ級後期型×2；梯形）；护卫按 zh ロ級後期型 1576（ww / en 作イ級後期型 1575；KCNav 6914 战全为 1576）'),
      ],
      I: [
        r('I', 0, 3, [3], '（ヲ級fs×2；輪形；制空 168）'),
        r('I', 1, 2, [3], '（空母棲鬼、リ級fs×2；輪形；制空 96）'),
        r('I', 2, 1, [3], '（空母棲鬼、ヲ級fs；輪形；制空 180）'),
      ],
      J: [
        { idx: 0, setFormations: [1, 2, 3], source: `${SRC_WW} Jマス パターン2（ワ級fs×2、ヘ級fs×2）；陣形按 ${SRC_ZH} 単縦/複縦/輪形（ww / en 単縦；KCNav 13 战 単縦 3 / 複縦 9 / 輪形 1）` },
        { idx: 1, setFormations: [1, 3], source: `${SRC_WW} Jマス パターン1（ワ級fs×2、ヘ級fs、ツ級elite）；陣形 単縦/輪形（zh 輪形，ww / en 単縦；KCNav 8 战 単縦 1 / 輪形 7）` },
      ],
      K: [
        r('K', 0, 2, [3], '（ヲ級fs、リ級fs、ヘ級fs、ツ級elite、ハ級後期型×2；輪形；制空 84）'),
        r('K', 1, 1, [2, 3], '（ヲ級fs、リ級fs、ツ級elite×2、ニ級後期型×2；複縦/輪形；制空 84）'),
      ],
    }, {
      // HQ bands (enemycomps maxHqLevel=119 vs the rest = HQ 120): banded only where clearly different (C / F / K, z >= 7);
      // H (<= 119 n=2393: 41.0 / 25.7 / 33.3 vs 120: 39.9 / 25.0 / 35.1) and the C P2 formation split (46:54 both) are not.
      C: { n: 16087, win: KC_WIN, w: { 0: 25.7, 1: 74.3 }, fw: { 1: [46, 54] }, wh: { 0: [[119, 29.8], [120, 24.5]], 1: [[119, 70.2], [120, 75.5]] }, note: '分段样本 HQ<=119 n=3764 / HQ120 n=12323' },
      D: { n: 1403, win: KC_WIN, fw: { 0: [21, 46, 33] } },
      // F パターン4 (ト級elite) only below HQ 120: 187 of 3551 at HQ <= 119, 0 of 20460 at HQ 120 -> hard maxHq 119
      F: {
        n: 24011, win: KC_WIN, w: { 0: 35.7, 1: 38.2, 2: 0.8, 3: 25.4 }, hq: { 2: { maxHq: 119 } },
        wh: { 0: [[119, 36.1], [120, 35.6]], 1: [[119, 30.7], [120, 39.5]], 2: [[119, 5.3], [120, 5.3]], 3: [[119, 28], [120, 24.9]] },
        note: '分段样本 HQ<=119 n=3551 / HQ120 n=20460（パターン4 HQ120 为 0）',
      },
      H: { n: 19800, win: KC_WIN, w: { 0: 40, 1: 25, 2: 34.9 } },
      I: { n: 1492, win: KC_WIN, w: { 0: 40.9, 1: 23.3, 2: 35.8 } },
      J: { n: 21, win: KC_WIN, w: { 0: 61.9, 1: 38.1 }, fw: { 0: [23, 69, 8], 1: [12, 88] }, note: '样本小（?）' },
      // K パターン1 複縦 : 輪形 battles per band: <= 119 558 : 470 (n=1028), 120 5357 : 5406 (as 6-2 K, banded with fwh)
      K: { n: 17201, win: KC_WIN, w: { 0: 31.5, 1: 68.5 }, wh: { 0: [[119, 41.7], [120, 30.3]], 1: [[119, 58.3], [120, 69.7]] }, fwh: { 1: [[119, [558, 470]], [120, [5357, 5406]]] }, note: '分段样本 HQ<=119 n=1762 / HQ120 n=15439' },
    }),
  },
  resourceGains: {},
  poiCells: {},
  routeShipGroups: {},
  defs: [
    {
      id: '6-1', name: '6-1 中部海域警戒线',
      // Boss enemy air 84 (ww / zh 84 / 126 / 252; en AS 126 / AS+ 252; KCNav [29, 57, 126, 252]) for every K pattern.
      targetAirAS: 126, targetAirASPlus: 252,
      losCn: 4,
      // Strictest boss route: no-AS fleets need 36 at H (G 16); AS fleets need 25 (losTarget 'route' -> per fleet).
      losReq: 36,
      routeLosSaturation: { below: 12, atLeast: 36 }, // F 12~16, G 20~25 / 25~36. Wave 67: LoS < below / >= atLeast route alike (census sharing; verify_wave67_census.js)
      losTarget: 'route',
      isEO: false, hasPhases: false, // no gauge: one boss B rank clears the map (ww 備考 / en / zh)
      gauge: { kills: 1, clearRank: 'B' }, // as 5-1: the clear condition for the API / UI (review P3)
      nodeOverrides: {
        A: { type: 'empty' },
        B: { type: 'empty', isDeadEnd: true },
        E: { type: 'empty', isDeadEnd: true },
        G: { type: 'empty' },
        I: { isDeadEnd: true },
        J: { isDeadEnd: true },
        K: { type: 'boss' },
      },
      mapWarnings: [
        '6-1 索敌阈值经 KCNav（HQ120）证实：G 12/16、H 20/25/36。随机带比例：H 20~25 按整数阶梯决定是否去 E（每点 +1/6 通过），通过后有潜水母舰去 K、无潜水母舰 J/K 各半（?，KCNav 样本 29）；G 12~16 按整数阶梯近似（?，样本少）；无潜水母舰 H 25~36 的 J/K 仍按整数阶梯近似（?，KCNav 记录集中在少数玩家，25~26 实测去 K 11/18 而阶梯只有 1~2/12，形状未定）。无潜水母舰时 G 另有 15% 随机去 I（KCNav 15.4% 证实）。zh 怀疑本图司令部系数为 0.35（未模拟；若属实，HQ h 时约需多 0.05×(120−h) 索敌，Lv100 约 +1，低于 Lv120 时建议留余量）。',
        '6-1 无血条：Boss 战 B 胜以上即通关。CLI 只显示「A胜+」（通关率的下限），网页结果另显示「B胜+」；寻优目标仍按 Boss S 胜率（可用 --obj bossA 改按 A 胜以上）。',
      ],
      route,
    },
  ],
};
