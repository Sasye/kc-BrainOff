'use strict';

// 5-5 サーモン海域北方（第二次サーモン海戦, EO） — Phase D map module (D2 group C).
// Sources (consulted 2026-12-01; saved copies under the scratchpad wiki\ folder):
//   ww  https://wikiwiki.jp/kancolle/南方海域/5-5  (Last-modified 2026-11-03; ルート分岐法則更新日 2020/02/08;
//       boss rates from KCNavi 2026-05-30..08-30) — primary
//   en  https://en.kancollewiki.net/World_5/5-5    (2026-09-20)
//   zh  https://zh.kcwiki.cn/wiki/5-5              (routing table from NGA 梦美 pid 330616376)
//   KCNav (via mapspec 5-5.md): edge list matches exactly; boss distributions 2026-06..11 (pre n = 9910 incl., post n = 1736).
// Spec: %TEMP%\kcw\roadmap\mapspec\5-5.md; comp indices = staged parse order (D1 new_maps_report.md §5-5).
// Edges: START→A/B, A→C, B→F/K, C→E, D→H, E→G/H, F→D/J, G→I, H→L/N/P, I→L/M, J→P, K→P, L→N, M→L/O, N→M/O, O→R/S, P→Q/S.

const { fleetCounts, prob, routeCtx, LANDING_CRAFT_RESOURCE_IDS } = require('../routeKit');
const { withKcnav } = require('./_kcnav');

const SRC = 'https://wikiwiki.jp/kancolle/%E5%8D%97%E6%96%B9%E6%B5%B7%E5%9F%9F/5-5';

// ww 5-5「ルート分岐での大発動艇について」(コメントログ 2024-09-29 調査):
//   含まれる: 大発動艇 68, 特大発動艇 193, 大発動艇(八九式) 166, 大発動艇(II号戦車/北アフリカ仕様) 436, 特大発動艇+一式砲戦車 449,
//             武装大発 409, 特二式内火艇 167, 特四式内火艇 525, 特四式内火艇改 526
//   含まない: 特大発動艇+戦車第11連隊 230, M4A1 DD 355, 特大発動艇+III号戦車(北アフリカ仕様) 482, 特大発動艇+III号戦車J型 514,
//             装甲艇(AB艇) 408, 特大発動艇+チハ 494, 特大発動艇+チハ改 495, 陸戦部隊 items (type 46 is 特型内火艇 only, 陸戦部隊 differ)
//   576 大発動艇(R35&フランス兵): not in the ww table; included as an INFERENCE from a single ww comment (2026-08-29: AV(576)+3
//   DD(大発) -> A, i.e. counted) "?".
const DAI = [68, 166, 167, 193, 409, 436, 449, 525, 526, 576];

// F = 能動分岐 (player choice). ww: BFDHNOS is the mainstream route, BFJPS「特に理由がなければ…おすすめしない」, and ww's own
// 中央下 fleet reaches the boss 0% via J. Default D (Phase D review / coordinator decision; was J); the global optimizer may flip it.
// For (戦艦級+空母系) >= 4 fleets the D path still meets P.
const CHOICES = { F: { options: ['D', 'J'], default: 'D', optimize: true } };

// LoS staircase as on 5-4 (ww states the even-step rule only on the 5-4 page; for 5-5 it is KCNav-confirmed, see O / P).
// KCNav calibration 2026-12-01 (LoS Cn2 histograms, HQ 120 only, <= fast, no SS, 2020-03-01~2026-11-30; data/kcnav/5-5.json):
//   O (n=205735): 33 / 51 / 76% at 63 / 64 / 65, 3859/3860 at 66.x -> ww 63 / 66 + staircase 25 / 50 / 75 confirmed (en 67
//     rejected); 8-10% passes at 60-62 = KCNav LoS noise (visible-bonus differences), not modelled.
//   P (n=52368): 13 / 27 / 40 / 40 / 65 / 74 / 88% at 73 ... 79, 98% at 80.x -> ww 73 / 80 + staircase confirmed (en 81 rejected);
//     the 95-97% plateau above 80 = the (戦艦級+空母系)>=5 2/3 rule. With a submarine (<= fast, LoS >= 80): S 65.1% (n=63795) ->
//     the 2/3 S (zh / en 35% Q) confirmed. O with a submarine: 5 battles only -> 0.65 stays "?".
const losStair = (los, lo, hi) => (los >= hi ? 1 : los < lo ? 0 : (Math.floor(los) - lo + 1) / (hi - lo + 1));

// M <-> N history. With a route ctx, visited holds every node entered so far (cur included, so it is never empty); without one
// (legacy callers) there is no history -> treat the other node as already visited and go to O (never loops).
const seen = (v, node) => !v.visited.length || v.visited.includes(node);

function route(cur, fleet, hq, calcLoS, ctx) {
  const c = fleetCounts(fleet, { daihatsuWhitelist: DAI });
  const v = routeCtx(ctx, CHOICES);
  switch (cur) {
    case 'START':
      // ww 出撃: 駆逐4隻以上でA / ドラム缶搭載艦の隻数が4隻以上でA / 大発動艇系搭載艦の隻数が4隻以上でA / それ以外はB
      // (two separate counts, not summed; en / zh agree)
      if (c.DD >= 4) return 'A';
      if (c.drumShips >= 4) return 'A';
      if (c.daihatsuShips >= 4) return 'A';
      return 'B';
    case 'A': return 'C';
    case 'B':
      // ww B: 正規空母3隻以上でK / (戦艦級+雷巡)4隻以上でK / 雷巡3隻以上でK / 駆逐1隻以下でK / それ以外はF
      // (en: CLT>=2 and BB>=4; zh: no CLT-only rule — ww wins)
      if (c.CVBig >= 3) return 'K';
      if (c.BBAll + c.CLT >= 4) return 'K';
      if (c.CLT >= 3) return 'K';
      if (c.DD <= 1) return 'K';
      return 'F';
    case 'C': return 'E';
    case 'D': return 'H';
    case 'E':
      // ww E: 最速統一でH / 駆逐2隻以上を含む高速+統一でH / それ以外はG
      if (c.fastest) return 'H';
      if (c.DD >= 2 && c.fastPlus) return 'H';
      return 'G';
    case 'F': return v.choice('F'); // 能動分岐 D | J
    case 'G': return 'I';
    case 'H':
      // ww H: 最速統一でN / (戦艦級+空母系)4隻以上でP / 駆逐1隻以下でL / それ以外はN
      // (空母系 includes CVL on ww; zh「CV系」excludes CVL; zh also sends fast+ to N — never changes the result at H since DD>=2 there)
      if (c.fastest) return 'N';
      if (c.BBAll + c.CVAll >= 4) return 'P';
      if (c.DD <= 1) return 'L'; // practically unreachable: every path into H carries DD >= 2
      return 'N';
    case 'I':
      // ww I: (戦艦級+空母系)3隻(過不足なく) かつ 駆逐2隻以上でL / それ以外はM (zh same; en CV(B) only)
      if (c.BBAll + c.CVAll === 3 && c.DD >= 2) return 'L';
      return 'M';
    case 'J': return 'P';
    case 'K': return 'P';
    case 'L': return 'N';
    case 'M':
      // ww M: Nマスを経由済みならO / (戦艦級+空母系)4隻以上でL / 駆逐1隻以下でL / それ以外はO
      if (seen(v, 'N')) return 'O';
      if (c.BBAll + c.CVAll >= 4) return 'L';
      if (c.DD <= 1) return 'L';
      return 'O';
    case 'N':
      // ww N: Mマスを経由済みならO / 高速+以上統一でO / 補給艦を含むとO / 正規空母1隻以上でM / (戦艦級+軽空母)3隻以上でM /
      // 駆逐1隻以下でM / それ以外はO  (en lacks DD<=1 -> M; zh = ww)
      if (seen(v, 'M')) return 'O';
      if (c.fastPlus) return 'O';
      if (c.AO >= 1) return 'O';
      if (c.CVBig >= 1) return 'M';
      if (c.BBAll + c.CVL >= 3) return 'M';
      if (c.DD <= 1) return 'M';
      return 'O';
    case 'O': {
      // ww O: 高速+以上統一でS / 索敵63未満でR / ランダム if 索敵63以上66未満 or 潜水艦を含む / 索敵66以上でS (Cn 2, HQ120)
      // en: 67 (63 < LoS < 67 random); zh 63 / 66 -> ww. Submarine ratio: ww gives none; zh「SS+SSV>=1：35%去R」-> 65% S (?),
      // multiplied with the staircase inside the band (?).
      if (c.fastPlus) return 'S';
      const los = calcLoS(fleet, hq, 2);
      if (los < 63) return 'R';
      let p = losStair(los, 63, 66); // 25 / 50 / 75% at 63 / 64 / 65 (KCNav HQ120: 33 / 51 / 76%)
      if (c.SSAll >= 1) p *= 0.65; // zh 35% R (?)
      return prob(p, 'S', 'R');
    }
    case 'P': {
      // ww P: 最速統一でS / 高速+統一のとき（潜水艦を含むとランダム、(戦艦級+空母系)5隻以下でS、それ以外はランダム）/
      // 索敵73未満でQ / ランダム if 索敵73以上80未満, 潜水艦を含む, (戦艦級+空母系)5隻以上 *5*6 / 索敵80以上でS.
      // ww *5「大体1/3でQマスへ逸れる（(戦+空)5隻と6隻にほぼ差なし）」, *6「索敵スコアを至大な値にしてもQマスへの逸れ率に大きな差はでない」
      // -> 2/3 S; zh 35% Q, en 65% S agree roughly. The SS random has no ww ratio: zh/en 35% Q ≈ the same 2/3 S (?).
      // en threshold 81 (vs ww / zh 80) -> ww 80.
      const heavy = c.BBAll + c.CVAll;
      if (c.fastest) return 'S';
      if (c.fastPlus) {
        if (c.SSAll >= 1) return prob(2 / 3, 'S', 'Q');
        if (heavy <= 5) return 'S';
        return prob(2 / 3, 'S', 'Q');
      }
      const los = calcLoS(fleet, hq, 2);
      if (los < 73) return 'Q';
      let p = losStair(los, 73, 80); // (floor(los) - 72) / 8 inside [73, 80) (KCNav HQ120: 13 ... 88%, see header)
      if (c.SSAll >= 1 || heavy >= 5) p *= 2 / 3;
      return prob(p, 'S', 'Q');
    }
    default: return null;
  }
}

const PRE = ['pre', 'final']; // ww:「最終形態」は存在しない -> final = pre pool
module.exports = {
  baseMapId: '5-5',
  maelstrom: {
    // ww D: うずしお（燃料）基本喪失割合 35%（実際 32.2%: Bマス戦闘後に通過するため）喪失上限値 80
    D: { cap: 80, rate: 0.35, strongRate: 0.35 },
    // ww L: 強うずしお ① 40%（上限 ?）又は ② 150%（上限 120）. One cap per node in the engine: 120 also for the 40% case ("?").
    L: { cap: 120, rate: 0.40, strongRate: 1.50 },
  },
  // ww S P7 / P8 are recovered by the fixed parser (staged idx 10 / 11): no extraComps (they would be duplicated).
  extraComps: {},
  // Appearance rates: ww publishes P (as 3 groups) and S; the other nodes use KCNav shares (withKcnav; window after the
  // 2026/05/29 update that added the weak P patterns: 2026-05-30~11-30; data/kcnav/5-5.json).
  compRules: {
    '5-5': withKcnav({
      // P: ww / en list 6 patterns (all with 軽巡ツ級 1591); zh adds 3 軽巡ツ級elite (1592) variants (idx 0 / 3 / 5) -> drop.
      // ww *14 (KCNav, HQ120) only gives groups ノーマル : elite(複縦) : elite(単縦) ≈ 47 : 20 : 33. Per pattern KCNav
      // 2026-05-30~11-30 (n=6429): P1 6.0 / P2 15.1 / P3 26.6 / P4 16.3 / P5 10.0 / P6 26.1% (P6 単縦 60 / 複縦 40) = groups
      // 47.7 : 20.4 : 32.0 (ww's figures) -> per-pattern KCNav weights replace the former even split (15.67 x 3 / 23 / 10 / 20).
      // HQ <= 100: 8 battles only (no HQ conclusion).
      P: [
        ...[0, 3, 5].map((idx) => ({ idx, drop: true, source: `${SRC} Pマス: zh 独有の軽巡ツ級elite 変体（ww / en / KCNav に無し）` })),
        { idx: 8, source: `${SRC} Pマス パターン1（戦艦レ級、ツ級、ハ級後期型×4）ノーマル（ww *14：ノーマル計47%）` },
        { idx: 7, source: `${SRC} Pマス パターン2（戦艦レ級、ル級fs）ノーマル（ww *14：ノーマル計47%）` },
        { idx: 6, source: `${SRC} Pマス パターン3（戦艦レ級、ル級fs×2）ノーマル（ww *14：ノーマル計47%）` },
        { idx: 1, source: `${SRC} Pマス パターン4（レ級elite 単縦）（ww *14：elite単縦計33%）` },
        { idx: 2, source: `${SRC} Pマス パターン5（レ級elite 複縦）（ww *14：elite複縦計20%）` },
        { idx: 4, source: `${SRC} Pマス パターン6（レ級elite、ネ級elite×2 単縦/複縦）` },
      ],
      // S: ww 2026-11 (KCNav 2026-06..11 confirms): pre-clear P1-P5 25/15/26/10/24 (*11), post-clear P6-P8 27/34/39 (*12; the
      // strategy table's "P6 24%" is a typo). zh-only variants (ツ級elite 1592 / pre-clear ヨ級elite 1533) at idx 0 / 2 / 5 / 7 -> drop.
      // Wave 33e (kills left, data/kcnav/5-5.json enemycompsGaugeLevel, 36 queries, 2026-05-30~11-30): S per single level k = 5..1
      // (n=2260 / 2106 / 1979 / 1952 / 1907; 5..2 = pooled pre 8297, + level 1 = cleared=0 10204): P1 24.4 / 25.7 / 23.5 / 26.8 /
      // 25.9%, P5 24.5 / 23.2 / 24.7 / 23.0 / 23.4% ... every comp within 2 points of the pooled share at every level (levels 5..2
      // merge into one range, largest merge step |z| 2.05) and level 1 = the same pool (|z| <= 0.83 vs pooled pre; ww: no final
      // form) -> no weightByGaugeLeft. Road nodes: B H N P per level
      // (n=15396 / 8140 / 7072 / 2768, largest merge step |z| 2.52 at H), C G J K M in blocks 5~4 / 3~2 (max |z| 1.52) -> none.
      S: [
        ...[0, 2, 5, 7].map((idx) => ({ idx, drop: true, source: `${SRC} Sマス: zh 独有の変体（ツ級elite / クリア前ヨ級elite; ww / en / KCNav n=9910 に無し）` })),
        // formations 複縦 / 輪形 drawn 41 : 59 (KCNav, mapspec 5-5; Phase D3 formationWeights, parallel to formations [2, 3])
        { idx: 4, phases: PRE, weight: 25, formationWeights: [41, 59], source: `${SRC} Sマス パターン1 クリア前のみ 25%（南方棲戦姫、ヲ級fs白、ツ級、ハ級後期型×3; KCNav 25.2%；陣形 複縦41% / 輪形59% KCNav）` },
        { idx: 6, phases: PRE, weight: 15, source: `${SRC} Sマス パターン2 クリア前のみ 15%（ヲ級改fs、南方棲戦姫、ネ級elite、ヨ級; KCNav 15.4%）` },
        { idx: 8, phases: PRE, weight: 26, source: `${SRC} Sマス パターン3 クリア前のみ 26%（ヲ級改fs×2、南方棲戦姫、ヨ級; KCNav 25.4%）` },
        { idx: 1, phases: PRE, weight: 10, source: `${SRC} Sマス パターン4 クリア前のみ 10%（南方棲戦姫、レ級elite×2、ツ級 複縦; KCNav 10.2%）` },
        { idx: 3, phases: PRE, weight: 24, source: `${SRC} Sマス パターン5 クリア前のみ 24%（南方棲戦姫、レ級elite×2、ヨ級 単縦; KCNav 23.8%）` },
        { idx: 9, phases: ['post'], weight: 27, source: `${SRC} Sマス パターン6 クリア後のみ 27%（ヲ級fs白、レ級elite; KCNav 27.3%; 攻略表の「24%」は誤記）` },
        { idx: 10, phases: ['post'], weight: 34, source: `${SRC} Sマス パターン7 クリア後のみ 34%（ヲ級改fs、ヲ級fs 1528、レ級elite、ヨ級elite; KCNav 34.2%）` },
        { idx: 11, phases: ['post'], weight: 39, source: `${SRC} Sマス パターン8 クリア後のみ 39%（レ級elite、タ級fs、ヲ級fs白、ヨ級elite 複縦; KCNav 38.5%）` },
      ],
    }, {
      B: { n: 37603, win: '2026-05-30~11-30', w: { 0: 40, 1: 40, 2: 20.1 }, fw: { 0: [59, 41], 1: [60, 40], 2: [60, 40] } },
      C: { n: 3520, win: '2026-05-30~11-30', w: { 0: 35.2, 1: 34.9, 2: 29.9 }, fw: { 0: [56, 44], 1: [57, 43], 2: [66, 34] } },
      G: { n: 3342, win: '2026-05-30~11-30', w: { 0: 35.6, 1: 35.5, 2: 28.9 }, fw: { 0: [59, 41], 1: [56, 44], 2: [67, 33] } },
      H: { n: 18109, win: '2026-05-30~11-30', w: { 0: 35.2, 1: 35.3, 2: 29.5 }, fw: { 0: [40, 60], 1: [40, 60], 2: [39, 61] } },
      J: { n: 824, win: '2026-05-30~11-30', w: { 0: 34.1, 1: 37.5, 2: 28.4 }, fw: { 0: [41, 59], 1: [41, 59], 2: [39, 61] } },
      K: { n: 6467, win: '2026-05-30~11-30', w: { 0: 35.3, 1: 34.6, 2: 30.1 }, fw: { 0: [41, 59], 1: [41, 59], 2: [40, 60] } },
      M: { n: 1950, win: '2026-05-30~11-30', w: { 0: 35.4, 1: 34.2, 2: 30.4 }, fw: { 0: [45, 26, 29], 1: [45, 27, 28], 2: [34, 32, 34] } },
      N: { n: 15744, win: '2026-05-30~11-30', w: { 0: 55, 1: 45 }, fw: { 0: [54, 27, 19], 1: [56, 26, 18] } },
      P: { n: 6429, win: '2026-05-30~11-30', w: { 1: 16.3, 2: 10, 4: 26.1, 6: 26.6, 7: 15.1, 8: 6 }, fw: { 4: [60, 40], 6: [61, 39], 7: [61, 39] } },
    }),
  },
  // ww E: 燃料+40（ドラム缶 +15 / 大発動艇系 +10 per item, 上限 180; ww example 「輸送装備無しで40、大発系4で80、ドラム缶4で100」）;
  // en 40 (cap 180; Type 1 table: drum 15 / landing craft group A 10). Per-item bonus modelled since Phase D3.
  resourceGains: { '5-5': { E: { fuel: 40, perDrum: { fuel: 15 }, perDaihatsu: { fuel: 10 }, cap: { fuel: 180 }, daihatsuIds: LANDING_CRAFT_RESOURCE_IDS } } },
  poiCells: {},
  routeShipGroups: {},
  defs: [{
    id: '5-5',
    name: '5-5 萨蒙海域北方 (EO)',
    supportAllowed: true, // Wave 104: 南方海域 support expeditions (前衛支援 33 / 艦隊決戦支援 34)
    targetAirAS: 392, // boss pre-clear P4/P5 (enemy air 261): AS 392 / AS+ 783 (ww). Post-clear max P7 356 / 711; route max K P3 341 / 681.
    targetAirASPlus: 783,
    losCn: 2,
    losReq: 80, // strictest boss-route threshold: P (BKPS / BFJPS / BFDHPS) 80 (en 81); the O routes need 66
    losTarget: 'route', // optimizer LoS target per fleet route (losReq = strictest boss route, fallback / display)
    routeLosSaturation: { below: 63, atLeast: 80 }, // O 63~66, P 73~80 staircases. Wave 67: LoS < below / >= atLeast route alike (census sharing; verify_wave67_census.js)
    isEO: true,
    hasPhases: true, // pre = final (no final form), post = P6-P8
    gauge: { kills: 5, clearRank: null }, // ww: ボス艦隊旗艦の撃沈で20%減少, 5回撃沈で海域クリア
    routeShips: [],
    choices: CHOICES,
    daihatsuWhitelist: DAI,
    nodeOverrides: {
      A: { type: 'empty' },
      B: { type: 'battle' }, // 対潜 (all submarines): the engine's isPureSub applies the 8% / 0 cost and Line Abreast
      D: { type: 'whirlpool' },
      E: { type: 'resource' },
      F: { type: 'empty', activeBranch: ['D', 'J'] },
      G: { type: 'night_start' }, // ww / en「夜戦」, KCNav edge type 11
      I: { type: 'empty' },
      L: { type: 'whirlpool' },
      M: { type: 'night_start' },
      O: { type: 'empty' },
      Q: { type: 'empty', isDeadEnd: true }, // 気のせいだった
      R: { type: 'empty', isDeadEnd: true }, // 気のせいだった
    },
    route,
  }],
};
