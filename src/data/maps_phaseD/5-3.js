'use strict';

// Phase D2 (group B): 5-3 サブ島沖海域 (Savo Island).
// Sources (cross-checked 2026-11-30 / 12-01; spec %TEMP%\kcw\roadmap\mapspec\5-3.md):
//   ww = https://wikiwiki.jp/kancolle/%E5%8D%97%E6%96%B9%E6%B5%B7%E5%9F%9F/5-3 (ルート分岐法則更新日 2023/02/11) — primary
//   en = https://en.kancollewiki.net/World_5/5-3 (oldid 206238)
//   zh = https://zh.kcwiki.cn/wiki/5-3 (oldid 155905; routing from NGA 梦美)
//   KCNav tsunkit.net/api/routing/maps/5-3 (saved by the mapspec author): edge list + cell colours (night = I, J, K, N, P;
//   active branch = O). No edge counts.
// Edges: START->C|D, C->D, D->G, G->I|J, I->J|O, J->L|M|N, L->O, N->O, O->K|P (能動分岐), P->K, K->H|E, H->E, E->Q|B, B->A|F.
// Node types: C battle (day), D/G/E/B empty, A empty dead end, F resource (ammo) dead end, H resource (steel), I/J/K/N/P night
// battle (ww 備考 / en "Night Battle Node" / KCNav colour; zh colours only I/J/K -> N and P overridden), L whirlpool (fuel),
// M battle (day, carriers) dead end, O active branch K | P, Q boss (DAY battle: 南方棲戦姫; night pursuit as usual).
// Terms (ww): 戦艦級 = BBAll, (低速)戦艦 = stype BB/XBB regardless of current speed (ww: 「艦種で判定しているので速力は関係ない」;
// comments 2025-09-08 / 2026-03-11), 航空戦艦 = BBV, 空母系 = CVAll, 正規空母 = CVBig, 軽空母 = CVL, 重巡級 = CAAll, 軽巡 = CL,
// 駆逐 = DD, 補給艦 = AO, 潜水母艦 = AS, 潜水艦 = SSAll, "N隻" = exactly N.

const { fleetCounts, prob, routeCtx, LANDING_CRAFT_RESOURCE_IDS } = require('../routeKit');
const { withKcnav } = require('./_kcnav');

const SRC_WW = 'https://wikiwiki.jp/kancolle/%E5%8D%97%E6%96%B9%E6%B5%B7%E5%9F%9F/5-3';
const SRC_ZH = 'https://zh.kcwiki.cn/wiki/5-3';

// E1: O is a 能動分岐. P is only an extra night battle against transports (P -> K), so the default K is never worse for the
// boss in the simulator (sparkle is not modelled) -> optimize: false.
const CHOICES = { O: { options: ['K', 'P'], default: 'K', optimize: false } };
// E4 (K): ww「大発動艇系」 = 大発動艇 68, 特大発動艇 193, 大発動艇(八九式中戦車＆陸戦隊) 166, 特二式内火艇 167;
// 特大発動艇＋戦車第11連隊 (230) and M4A1 DD (355) excluded. zh adds 武装大発 409 (ww wins; ww not updated since 2023/02, so the
// newer landing craft are open).
const DAI = [68, 193, 166, 167];
// uniform choice of three (ww「ランダム」) through prob(): 1 draw, 2 when the first misses
const pick3 = (a, b, c) => prob(1 / 3, a, null) || prob(0.5, b, c);

function route(cur, fleet, hq, calcLoS, ctx) {
  const c = fleetCounts(fleet, { daihatsuWhitelist: DAI });
  const v = routeCtx(ctx, CHOICES);
  switch (cur) {
    case 'START':
      if (c.fastPlus) return 'D';
      if (c.BBAll + c.CVAll >= 3) return 'C';
      if (c.BBAll + c.CVAll === 2 && !c.fast) return 'C';
      if (c.SSAll >= 1) return prob(0.60, 'D', 'C');           // ww「Dマス寄り(60%)」, zh 60/40
      return 'D';
    case 'C': return 'D';
    case 'D': return 'G';
    case 'G':
      if (c.BBV >= 1 || c.CVBig >= 1 || c.SSAll >= 1) return 'J';
      if (c.DD === 0) return 'I';
      if (c.CVL >= 2) return 'I';
      if (c.CVL === 1) return 'J';
      if (c.DD === 1) return 'I';
      if (c.BB >= 2) return 'J';                                // (低速)戦艦2隻以上 — stype, not speed
      return 'I';
    case 'I':
      if (c.CVL >= 1) return 'J';
      if (c.BBAll >= 3) return 'J';
      if (c.DD >= 3) return 'O';
      if (c.CL >= 1 && c.DD >= 2) return 'O';
      // ww「戦艦級2隻以上でJ」. A ww comment (2025-12-19: BB2 + CAV3 + CL1 went I->J once, I->O once) and zh's tree
      // (DD<=1 & CL>=1 -> ~65% J) disagree; the page was not edited -> ww kept.
      if (c.BBAll >= 2) return 'J';
      if (c.DD >= 2) return 'O';
      if (c.CL >= 1 && c.CAAll >= 4 && c.CAAll + c.CL + c.DD === 6) return 'O';
      return prob(0.5, 'J', 'O');                               // ww「それ以外はランダム」 -> 50% (zh gives ~65-80% J)
    case 'J':
      // KCNav 2024-12-01~2026-11-30: the plain query is capped at 50 rows (80% of J's battles); the narrowed COMPLETE query
      // (航空戦艦 + 高速戦艦, no 空母 / SS / 低速戦艦: 11 rows) confirms every 戦艦級 >= 3 fleet went N: BBV BBV FBB CAV CL CL
      // 1252/1252, ... CAV CL DD 240/240, ... CAV DD DD 46/46, ... CA CL DD 43/43 = 1581/1581. All four are BBV x2 + FBB fleets:
      // the rule below generalises this one pattern family to every 戦艦級 >= 3 fleet (no other one reaches this random). The
      // other comps split L ~50% overall (capped query, approximate) with large per-comp spread (24~70%).
      if (c.SSAll >= 1) return pick3('L', 'M', 'N');            // ww「ランダム」 -> uniform
      if (c.BBAll + c.CVAll >= 4) return 'M';
      if (c.CVBig >= 1) return 'M';
      if (c.CVL >= 2) return 'M';
      if (c.CVL === 1) {
        if (c.BB >= 2) return 'N';
        if (c.BBV >= 1) return prob(0.5, 'L', 'N');
        if (c.DD >= 3) return 'L';
        if (c.CL >= 1 && c.DD >= 2) return 'L';
        if (c.CAAll === 3 && c.DD === 2) return 'L';            // ww「(重巡＋航巡)3隻 かつ 駆逐2隻でL？」
      }
      // KCNav (see above): 戦艦級 >= 3 -> N, 1581/1581 battles over 4 comps = systematic counterexample to ww's random -> added
      if (c.BBAll >= 3) return 'N';
      // ww「それ以外はLマス または Nマスのランダム?（駆逐艦を多く含むほどLマスに行きやすい?）」 -> 50% (no numbers on any wiki;
      // KCNav pooled L 49.8%, n=1290)
      return prob(0.5, 'L', 'N');
    case 'L': return 'O';
    case 'N': return 'O';
    case 'O': return v.choice('O');                             // 能動分岐 (E1)
    case 'P': return 'K';
    case 'K':
      // ww exact counts (zh / en use >=; only the H steel income depends on it, H -> E). Drum ships and 大発 ships counted
      // separately (ww / zh; en's "total" wording is ambiguous).
      if (c.DD >= 4) return 'H';
      if (c.DD === 3 && c.CL === 1) return 'H';
      if (c.DD === 2 && (c.fastPlus || c.BBV >= 1 || c.AO >= 1 || c.AS >= 1 || c.drumShips >= 2 || c.daihatsuShips >= 2)) return 'H';
      return 'E';
    case 'H': return 'E';
    case 'E':
      if (c.SSAll >= 1) return prob(0.5, 'Q', 'B');                         // ww random (zh: mostly B; no numbers; KCNav 2023-02~2026-11 B 14 / Q 5, n=19: too few)
      if (c.BBAll + c.CVAll >= 1 && c.DD <= 1) return prob(0.5, 'Q', 'B');  // ww「(戦艦級+空母系?)1隻以上 かつ 駆逐1隻以下」
      if (c.CL >= 1) return 'Q';                                            // ww/zh (en adds DD>=2: ww wins)
      if (c.CAAll >= 4) return 'Q';                                         // ww/zh (en adds CL+CA+DD=6: ww wins)
      if (c.DD >= 4) return 'Q';
      return prob(0.5, 'Q', 'B');
    case 'B': return prob(0.65, 'A', 'F');                      // ww「Aマス寄り(65%)のランダム?」, en/zh 65%; both dead ends (KCNav 2024-12~2026-11 A 69.6%, n=168)
    default: return null;
  }
}

module.exports = {
  baseMapId: '5-3',
  // ww: L うずしお（燃料）基本喪失割合 30%, cap 70.
  maelstrom: { L: { cap: 70, rate: 0.30, strongRate: 0.30 } },
  extraComps: {
    '5-3': {
      // ww / en M パターン1 is missing from zh (D1 report). 空母ヲ級flagship(艦載機白) 1579, 軽母ヌ級elite 1523, 重巡ネ級 1594,
      // 軽巡ツ級 1591, 駆逐ハ級後期型 1577 ×2, 輪形 (ww AP 108 = same as P2/P3).
      M: [
        { ships: [1579, 1523, 1594, 1591, 1577, 1577], formation: 3, formations: [3], weight: 1, source: `${SRC_WW} Mマス パターン1（ヲ級fs白、ヌ級elite、ネ級、ツ級、ハ級後期型×2、輪形；zh 缺此条，按 ww/en 补录）` },
      ],
    },
  },
  // Appearance rates: none on the wikis -> KCNav shares (withKcnav; 2026-06-01~11-30; M has 51 battles since 2024-12 and stays
  // equal-weight).
  compRules: {
    '5-3': withKcnav({
      // Annotations (wiki rows). zh lists ww パターン2 / パターン3 of N in the
      // opposite order (zh idx1 = ww P3 ル級fs×2, zh idx2 = ww P2 チ級fs×3); all three share 単縦/梯形.
      N: [
        { idx: 0, source: `${SRC_WW} Nマス パターン1（リ級fs、ヘ級fs×2、ツ級elite、ロ級後期型×2；単縦/梯形）` },
        { idx: 1, source: `${SRC_WW} Nマス パターン3（ル級fs×2、ネ級elite、ツ級elite；単縦/梯形）（${SRC_ZH} 列在第2位，与 ww P2/P3 顺序相反）` },
        { idx: 2, source: `${SRC_WW} Nマス パターン2（チ級fs×3、ツ級elite；単縦/梯形）（${SRC_ZH} 列在第3位，与 ww P2/P3 顺序相反）` },
      ],
    }, {
      C: { n: 864, win: '2026-06-01~11-30', w: { 0: 20.1, 1: 26.9, 2: 15, 3: 38 }, fw: { 1: [62, 38], 3: [62, 38] } },
      I: { n: 108879, win: '2026-06-01~11-30', w: { 0: 20.4, 1: 30.8, 2: 48.8 }, fw: { 0: [51, 49], 1: [67, 33], 2: [70, 30] } },
      J: { n: 1274, win: '2026-06-01~11-30', w: { 0: 30.3, 1: 33, 2: 36.7 }, fw: { 0: [45, 55], 1: [56, 44], 2: [58, 42] } },
      K: { n: 6688, win: '2026-06-01~11-30', w: { 0: 44.8, 1: 10.2, 2: 9.3, 3: 35.7 }, fw: { 0: [68, 32], 3: [57, 43] } },
      N: { n: 778, win: '2026-06-01~11-30', w: { 0: 33.2, 1: 34.6, 2: 32.3 }, fw: { 0: [51, 49], 1: [55, 45], 2: [59, 41] } },
      P: { n: 88740, win: '2026-06-01~11-30', w: { 0: 19.8, 1: 14.9, 2: 14.8, 3: 20.4, 4: 15.2, 5: 14.9 } },
      Q: { n: 3834, win: '2026-06-01~11-30', w: { 0: 39.8, 1: 30.7, 2: 29.4 }, fw: { 0: [63, 37], 1: [67, 33], 2: [68, 32] } },
    }),
  },
  // ww: F 弾薬+60 (en 60~80, zh 60) -> 60; H 鋼材+50?～80 (5刻み) -> 65 (en 50~80, zh 55).
  // Per-item bonuses (Phase D3 review): ww's per-node rows + ww 4-4 「1スロットあたり増加量」 table = en Resource_Node 「Normal
  // Resource Node Gain Modifiers」: ドラム缶 +2 / 大発系 +3 (bauxite +1.5 / +2); the bonus sum is floored (ww 「1編成合計値の
  // 小数点以下切り捨て」); no cap.
  //   ww F / H 「ドラム缶(+2) 大発系(+3)」 (en Resource_Node: same).
  resourceGains: {
    '5-3': {
      F: { ammo: 60, perDrum: { ammo: 2 }, perDaihatsu: { ammo: 3 }, daihatsuIds: LANDING_CRAFT_RESOURCE_IDS },
      H: { steel: 65, perDrum: { steel: 2 }, perDaihatsu: { steel: 3 }, daihatsuIds: LANDING_CRAFT_RESOURCE_IDS },
    },
  },
  poiCells: {},
  routeShipGroups: {},
  defs: [
    {
      id: '5-3',
      name: '5-3 萨部岛近海',
      supportAllowed: true, // Wave 104: 南方海域 support expeditions (前衛支援 33 / 艦隊決戦支援 34)
      // boss Q pattern 3 (ヌ級fs×2): AP 93 -> 140 / 279 (en 280); patterns 1/2: 71 / 141. M (dead end) up to 378 / 756.
      targetAirAS: 140,
      targetAirASPlus: 279,
      losCn: 0,
      losReq: 0, // no LoS check on this map
      losTarget: 'route', // optimizer LoS target per fleet route (losReq = strictest boss route, fallback / display)
      isEO: false,
      hasPhases: false,
      gauge: { kills: 5, clearRank: null }, // flagship-sink gauge (ww)
      choices: CHOICES,
      daihatsuWhitelist: DAI,
      nodeOverrides: {
        I: { type: 'night_start' },
        J: { type: 'night_start' },
        K: { type: 'night_start' },
        N: { type: 'night_start' },                   // zh not coloured (ww / en / KCNav: night)
        P: { type: 'night_start' },                   // zh not coloured (ww / en / KCNav: night)
        O: { type: 'empty', activeBranch: ['K', 'P'] },
        A: { type: 'empty', isDeadEnd: true },
        F: { type: 'resource', isDeadEnd: true },
        M: { type: 'battle', isDeadEnd: true },       // 正規空母 fleets never reach the boss (KCNav: no out-edge)
      },
      route,
    },
  ],
};
