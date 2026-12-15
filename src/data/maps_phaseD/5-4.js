'use strict';

// 5-4 サーモン海域（東京急行） — Phase D map module (D2 group C).
// Sources (consulted 2026-12-01; saved copies under the scratchpad wiki\ folder):
//   ww  https://wikiwiki.jp/kancolle/南方海域/5-4  (Last-modified 2026-10-16; ルート分岐法則更新日 2020/06/08) — primary
//   en  https://en.kancollewiki.net/World_5/5-4    (2025-12-04)
//   zh  https://zh.kcwiki.cn/wiki/5-4              (routing table from NGA 梦美)
//   KCNav edge list (tsunkit.net, via mapspec 5-4.md): matches the edges used below exactly.
// Spec: %TEMP%\kcw\roadmap\mapspec\5-4.md; comp indices = staged parse order (D1 new_maps_report.md §5-4).
// Edges: START→A/B, A→D/F, B→C/D/E, C→G, D→E/F, E→H, F→H, G→K/L, H→I, I→J, J→M, K→L, L→N/P, M→O/P.

const { fleetCounts, prob, routeCtx, LANDING_CRAFT_RESOURCE_IDS } = require('../routeKit');
const { withKcnav } = require('./_kcnav');

const SRC = 'https://wikiwiki.jp/kancolle/%E5%8D%97%E6%96%B9%E6%B5%B7%E5%9F%9F/5-4';

// ww 5-4「大発動艇系」= 大発動艇 (68), 特大発動艇 (193), 大発動艇(八九式中戦車＆陸戦隊) (166), 特二式内火艇 (167).
// 「特大発動艇＋戦車第11連隊 (230) 及び M4A1 DD (355) は含まれない」. Newer landing craft (409 武装大発, 436, 449, 525, 526, 576)
// are not covered by the (2020) 5-4 text; zh counts 409 for 5-4 — ww's explicit list wins (mapspec Q3).
const DAI = [68, 166, 167, 193];

// No player-chosen branch on 5-4.
const CHOICES = undefined;

// LoS staircase (ww 5-4 欄外「分岐がランダムとなる索敵スコア域では、索敵スコアが1上がるごとに均等に到達率が上昇する。
// (L/Mマスは索敵スコア1上がるごとに20%上昇)」): band [lo, hi) -> (floor(los) - lo + 1) / (hi - lo + 1); >= hi -> 1; < lo -> 0.
// A ww comment (2024-02, KCNav data) confirms M with a submarine: 14/28/42/56/70% at LoS 41/42/43/44/45+ (= staircase x 0.7).
// KCNav calibration 2026-12-01 (LoS Cn2 histograms, HQ 120 only, <= fast, 2020-06-09~2026-11-30; data/kcnav/5-4.json):
//   L (n=7664): 0/31 at 53-55, 20 / 29 / 59 / 88% at 56 / 57 / 58 / 59, 100% at >= 60 -> ww 56? / 60? confirmed ("?" dropped);
//   M (no SS, n=71786): 19 / 40 / 60 / 83% at 41 / 42 / 43 / 44, 270/270 at 45.x -> ww 41? / 45 staircase confirmed exactly.
//   (All-HQ data show ~5-8% fails just above the top step: ceil(0.4 * HQ) rounding at HQ < 120, which calcLoS models.)
const losStair = (los, lo, hi) => (los >= hi ? 1 : los < lo ? 0 : (Math.floor(los) - lo + 1) / (hi - lo + 1));

function route(cur, fleet, hq, calcLoS, ctx) {
  const c = fleetCounts(fleet, { daihatsuWhitelist: DAI });
  routeCtx(ctx, CHOICES); // (no choices / history needed on 5-4; kept for the uniform contract)
  switch (cur) {
    case 'START':
      // ww 出撃: 空母系を含むとB / 戦艦級3隻以上でA / 重巡級5隻以上でA / ドラム缶搭載艦の隻数と大発動艇系搭載艦の隻数の合計が
      // 5隻以上でB（1隻に両方 = 2隻分）/ 駆逐4隻以上でB / 軽巡1隻(過不足なく) かつ 駆逐3隻以上でB / それ以外はA
      // en counts "ships carrying" without the double count; zh agrees with ww -> ww.
      if (c.CVAll >= 1) return 'B';
      if (c.BBAll >= 3) return 'A';
      if (c.CAAll >= 5) return 'A';
      if (c.drumDaihatsuSum >= 5) return 'B';
      if (c.DD >= 4) return 'B';
      if (c.CL === 1 && c.DD >= 3) return 'B';
      return 'A';
    case 'A':
      // ww A: 潜水艦を含むとD / 戦艦級5隻以上でD / 駆逐2隻以上でD / 重巡級3隻以上でD / それ以外はF
      if (c.SSAll >= 1) return 'D';
      if (c.BBAll >= 5) return 'D';
      if (c.DD >= 2) return 'D';
      if (c.CAAll >= 3) return 'D';
      return 'F';
    case 'B':
      // ww B: 空母系 または 潜水艦を含むとC / 戦艦級を含むとき 速力:低速 が含まれているとD / (航空戦艦+(低速)戦艦)2隻以上でD /
      // 高速+以上の統一でE / 軽巡1隻(過不足なく) かつ 駆逐3隻以上でE / 駆逐4隻以上でE / 駆逐0隻でD / それ以外はDマス または Eマスのランダム
      // en checks fast+ before the BB rules and sends DD>=3 to E; zh also sends DD>=3 to E (zh does NOT match ww here). Without
      // KCNav support for en / zh the ww order is used (data policy 2). (低速)戦艦 = stype BB (c.BB, by class, not speed).
      if (c.CVAll >= 1 || c.SSAll >= 1) return 'C';
      if (c.BBAll >= 1 && !c.fast) return 'D';
      if (c.BBV + c.BB >= 2) return 'D';
      if (c.fastPlus) return 'E';
      if (c.CL === 1 && c.DD >= 3) return 'E';
      if (c.DD >= 4) return 'E';
      if (c.DD === 0) return 'D';
      return prob(0.5, 'D', 'E'); // ww「Dマス または Eマスのランダム」, no ratio -> uniform
    case 'C': return 'G';
    case 'D':
      // ww D: 潜水艦を含むとF / (低速)戦艦2隻以上でF / 戦艦級3隻以上でF / 駆逐2隻以上でE / それ以外はF
      // (en has no SS / BB-class>=3 rule; one ww comment 2026-05-03 saw D->E with 1 SS + DD2 — kept as ww, mapspec Q1)
      if (c.SSAll >= 1) return 'F';
      if (c.BB >= 2) return 'F';
      if (c.BBAll >= 3) return 'F';
      if (c.DD >= 2) return 'E';
      return 'F';
    case 'E': return 'H';
    case 'F': return 'H';
    case 'G':
      // ww G: 潜水艦を含むとK? / 戦艦級4隻以上でK? / 正規空母2隻以下でL / それ以外はKマス寄り(70%)のランダム (zh ~65%: ww 70% used)
      if (c.SSAll >= 1) return 'K'; // ww「K?」
      if (c.BBAll >= 4) return 'K'; // ww「K?」
      if (c.CVBig <= 2) return 'L';
      return prob(0.70, 'K', 'L');
    case 'H': return 'I';
    case 'I': return 'J';
    case 'J': return 'M';
    case 'K': return 'L';
    case 'L': {
      // ww L (thresholds KCNav-confirmed, see header): 高速+以上の統一でP / 索敵スコア56?未満でN / 以下の条件をひとつ充たすとランダム（索敵60?未満56?以上、(戦艦級+正規空母)5隻以上）/
      // 索敵60?以上でP. Cn 2, HQ120 values. The ratio of the (戦艦級+正規空母)>=5 random is unpublished: uniform 50% (?), multiplied
      // with the LoS staircase (mapspec Q2). en: no 56-60 band; zh checks BB+CV>=5 before fast+ (only differs for fast+ heavy fleets).
      if (c.fastPlus) return 'P';
      const los = calcLoS(fleet, hq, 2);
      if (los < 56) return 'N';
      let p = losStair(los, 56, 60); // 20 / 40 / 60 / 80% at 56 / 57 / 58 / 59, 100% at >= 60
      if (c.BBAll + c.CVBig >= 5) p *= 0.5; // ? (ww「ランダム」without a ratio)
      return prob(p, 'P', 'N');
    }
    case 'M': {
      // ww M (thresholds KCNav-confirmed, see header): 高速+以上の統一でP / 索敵41?未満でO / 45未満41?以上でランダム / 45以上でP / 潜水艦を含むとPの割合が0.7倍
      // (en: hard threshold 45 and SS -> random; zh = ww)
      if (c.fastPlus) return 'P';
      const los = calcLoS(fleet, hq, 2);
      if (los < 41) return 'O';
      let p = losStair(los, 41, 45); // 20% per whole LoS point, 100% at >= 45
      if (c.SSAll >= 1) p *= 0.7;
      return prob(p, 'P', 'O');
    }
    default: return null;
  }
}

module.exports = {
  baseMapId: '5-4',
  maelstrom: {
    // ww D: うずしお（燃料）基本喪失割合 30%（喪失上限値: 確認不可能）-> uncapped
    D: { cap: 0, rate: 0.30, strongRate: 0.30 },
    // ww K: 強うずしお 40% 又は 150%（150% 時の喪失上限値 120; 40% 時の上限は確認不可能）. The engine has one cap per node:
    // 120 is applied to the 40% case too ("?": the real 40%-case cap is unknown).
    K: { cap: 120, rate: 0.40, strongRate: 1.50 },
  },
  extraComps: {},
  // Appearance rates: none on the wikis -> KCNav shares (withKcnav; data/kcnav/5-4.json).
  compRules: {
    '5-4': withKcnav({
      // ww L パターン1 (タ級fs、ヘ級fs、ホ級fs、ツ級、ハ級後期型×2) = 単縦 / 輪形 / 梯形 (en agrees); zh scrape had 単縦 / 複縦 / 梯形.
      // KCNav 2026-06-01~11-30: 247 battles 単縦 62 / 複縦 26 / 梯形 13%, no 輪形 -> zh kept (formation rule removed).
      // Staged idx 1 = ww P1 (idx 0 = ww P2, formations [2,3,4]: KCNav 複縦 25 / 輪形 66 / 梯形 9%).
      L: [{ idx: 1, source: `${SRC} Lマス パターン1 単縦/複縦/梯形（zh；ww / en 作 単縦/輪形/梯形，KCNav 247 战无輪形 → 按 zh）` }],
      // ww 備考「ゲージ破壊後のボス編成はパターン1or2のランダム」. Staged idx 0 = ww P1, idx 2 = ww P2 (zh orders the boss rows
      // differently; design_D §4.2's sample idx 0/1 is wrong: idx 1 = ww P3 with ハ級後期型 escorts). No final form on 5-4.
      // en adds "via the southern route no ネ級e after clear" (P1 only) — unverified, not implemented (mapspec Q4).
      // KCNav: P1 / P2 never appear before the gauge is cleared (cleared=0, 2024-12-01~2026-11-30: 0 of 892) -> post only;
      // before the clear P4 dominates (77.1%), after it P1 96.7% / P2 3.3% (cleared=1, 2026-06-01~11-30, n=4081).
      // Wave 33e (kills left, data/kcnav/5-4.json enemycompsGaugeLevel, 35 queries): P per single level k = 5..1 (cleared=0&
      // minGaugeLevel=k&maxGaugeLevel=k). 2024-12-01~2026-11-30: levels 5 / 4 / 3 / 2 / 1 n=190 / 173 / 182 / 171 / 176 (5..2 = pooled
      // pre 716, + level 1 = the 892 above); P4 66.3 / 79.2 / 79.7 / 79.5 / 81.8%, P5 14.2 / 4.0 / 2.2 / 10.5 / 2.8%. Adjacent merging
      // stops at 5 | 4~3 | 2 (|z| 3.5) and P5 at 4~3 (3.1% vs pooled 7.8%) reaches |z| 3.004 -- but the non-monotone shape and the
      // 3x larger window 2020-06-09~2026-11-30 (n=2191, which contains it) merge every level (largest merge step |z| 2.38; P4 65.1 /
      // 68.4 / 68.6 / 70.2%, P5 14.2 / 10.8 / 7.7 / 12.0% at 5 / 4 / 3 / 2) -> noise, no weightByGaugeLeft. Level 1 (no final form)
      // = the pre pool (largest |z| vs pooled pre 2.35). Road nodes (pre samples 33~154): E / H / J per level, C F G L in blocks
      // 5~4 / 3~2 -> no level effect.
      P: [
        { idx: 0, phases: ['post'], source: `${SRC} Pマス パターン1（ツ級elite、ロ級後期型×2）備考「ゲージ破壊後のボス編成はパターン1or2のランダム」（KCNav：ゲージ破壊前 0/892 → 破壊後のみ）` },
        { idx: 2, phases: ['post'], source: `${SRC} Pマス パターン2（ネ級elite、ロ級後期型×2）備考「ゲージ破壊後のボス編成はパターン1or2のランダム」（KCNav：ゲージ破壊前 0/892 → 破壊後のみ）` },
        { idx: 1, phases: ['pre', 'final'], source: `${SRC} Pマス パターン3（ル級fs、ツ級elite、ハ級後期型×2）ゲージ破壊前のみ（備考: 破壊後はパターン1or2）` },
        { idx: 3, phases: ['pre', 'final'], source: `${SRC} Pマス パターン4（ル級fs、ネ級elite、ハ級後期型×2）ゲージ破壊前のみ（備考: 破壊後はパターン1or2）` },
        { idx: 4, phases: ['pre', 'final'], source: `${SRC} Pマス パターン5（タ級fs、ツ級elite、ハ級後期型×2）ゲージ破壊前のみ（備考: 破壊後はパターン1or2）` },
        { idx: 5, phases: ['pre', 'final'], source: `${SRC} Pマス パターン6（タ級fs、ネ級elite、ハ級後期型×2）ゲージ破壊前のみ（備考: 破壊後はパターン1or2）` },
      ],
    }, {
      C: { n: 856, win: '2026-06-01~11-30', w: { 0: 21.8, 1: 36.9, 2: 41.2 }, fw: { 0: [63, 37], 1: [69, 31], 2: [73, 27] } },
      E: { n: 7114, win: '2026-06-01~11-30', w: { 0: 24.5, 1: 35.3, 2: 40.2 }, fw: { 0: [61, 39], 1: [58, 42], 2: [60, 40] } },
      F: { n: 1857, win: '2024-12-01~2026-11-30', w: { 0: 39.7, 1: 60.3 }, fw: { 0: [58, 23, 19], 1: [61, 24, 15] } },
      G: { n: 752, win: '2026-06-01~11-30', w: { 0: 15, 1: 15, 2: 19.3, 3: 18.8, 4: 18.4, 5: 13.6 } },
      H: { n: 6956, win: '2026-06-01~11-30', w: { 0: 31.2, 1: 34.5, 2: 34.3 }, fw: { 0: [57, 43], 1: [55, 45], 2: [60, 40] } },
      J: { n: 5537, win: '2026-06-01~11-30', w: { 0: 14.7, 1: 20.5, 2: 14.9, 3: 15, 4: 19.9, 5: 14.9 } },
      L: { n: 553, win: '2026-06-01~11-30', w: { 0: 55.3, 1: 44.7 }, fw: { 0: [25, 66, 9], 1: [62, 26, 13] } },
      P: { n: 892, win: '2024-12-01~2026-11-30 cleared=0（P1/P2：2026-06-01~11-30 cleared=1 n=4081）', w: { 0: 96.7, 1: 7.2, 2: 3.3, 3: 77.1, 4: 6.8, 5: 8.9 } },
    }),
  },
  // ww I: 弾薬+60（ドラム缶 +10 / 大発動艇系 +15 per item, 上限 180; *6 「特大発動艇＋戦車第11連隊」は対象外）; en 60 (cap 180;
  // Type 1 modifier table: drum 10 / landing craft group A 15); zh 60. Per-item bonus modelled since Phase D3 (resource list =
  // en group A, wider than the 5-4 ROUTING list DAI: ww's resource footnote only excludes 11連隊).
  resourceGains: { '5-4': { I: { ammo: 60, perDrum: { ammo: 10 }, perDaihatsu: { ammo: 15 }, cap: { ammo: 180 }, daihatsuIds: LANDING_CRAFT_RESOURCE_IDS } } },
  poiCells: {},
  routeShipGroups: {},
  defs: [{
    id: '5-4',
    name: '5-4 萨蒙海域',
    supportAllowed: true, // Wave 104: 南方海域 support expeditions (前衛支援 33 / 艦隊決戦支援 34)
    targetAirAS: 140, // boss P (ヌ級fs 赤, enemy air 93): AS 140 / AS+ 279 (ww). Route G (carrier fleet) is 309 / 618.
    targetAirASPlus: 279,
    losCn: 2,
    losReq: 60, // strictest boss-route threshold: L (north route BCG(K)LP) 60?; the main BEHIJMP route only needs 45 at M
    losTarget: 'route', // optimizer LoS target per fleet route (losReq = strictest boss route, fallback / display)
    routeLosSaturation: { below: 41, atLeast: 60 }, // M 41~45, L 56~60 staircases. Wave 67: LoS < below / >= atLeast route alike (census sharing; verify_wave67_census.js)
    isEO: false,
    hasPhases: true, // boss post-clear pool = ww P1 / P2
    gauge: { kills: 5, clearRank: null }, // ww: ボス艦隊旗艦の撃沈で20%減少, 5回撃沈で海域クリア (rank irrelevant; flagship sunk)
    routeShips: [],
    choices: CHOICES,
    daihatsuWhitelist: DAI,
    nodeOverrides: {
      A: { type: 'empty' },
      B: { type: 'empty' },
      D: { type: 'whirlpool' },
      F: { type: 'night_start' }, // ww「夜戦」 (en text says "F H K" — K is a maelstrom; KCNav edge type 11 = F/H/J)
      H: { type: 'night_start' },
      I: { type: 'resource' },
      J: { type: 'night_start' },
      K: { type: 'whirlpool' },
      M: { type: 'empty' },
      N: { type: 'empty', isDeadEnd: true }, // 気のせいだった
      O: { type: 'empty', isDeadEnd: true }, // 気のせいだった
    },
    route,
  }],
};
