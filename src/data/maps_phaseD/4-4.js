'use strict';

// Phase D (D2, group A): 4-4 カスガダマ島 (西方海域). Map module per the maps_phaseD contract (see registerMapModule in
// ../maps.js). Sources (saved copies 2026-11-30 / 12-01; per-map research: %TEMP%\kcw\roadmap\mapspec\4-4.md):
//   ww = wikiwiki 4-4 (Last-modified 2026-10-30), en = en.kancollewiki World_4/4-4, zh = zh.kcwiki 西方海域/4-4 (oldid=155678,
//   routing from NGA 梦美 pid=330616044), KC3 = KC3Kai edges.json / fud_weekly.json#maelstromLoss (MIT),
//   KCNav = tsunkit.net routing / enemycomps statistics (arbiter where the wikis disagree or give no number; calibration
//   2026-12-01: per-comp edge counts, LoS histograms and enemy comps, summarised in data/kcnav/4-4.json).
// Wiki precedence: ww first; where the wikis disagree the variant supported by the KCNav measurements in the mapspec wins
// (noted per rule); a ww「寄り」without a number = 62.5%, "?" numbers are used as-is and keep their "?".
//
// Nodes (KC3 edges, identical to KCNav):
//   START->A|B, A->E, B->A|D|F, D->E (D is NOT a dead end: KC3 cell 14, KCNav 239 D->E records, ww comment「BDEGC」),
//   E->C|G|I, F->H|I, G->C|I|J, I->H|K.  A B E F G H I battle (E = pure submarine node: the engine's isPureSub gives the
//   ww「燃料8%消費、弾薬消費せず」cost), C resource (fuel) dead end, D whirlpool (ammo), H battle dead end,
//   J resource (steel) dead end, K boss. No night-start / air-raid / aerial-battle nodes, no player choice, no LoS check.
// poi cell -> letter (KC3 edges.json; for E11 once poi logs exist, kept out of poiCells on purpose):
//   { 1:'A', 2:'B', 3:'C', 4:'D', 5:'E', 6:'F', 7:'G', 8:'H', 9:'I', 10:'J', 11:'K', 12:'A', 13:'C', 14:'E', 15:'H', 16:'I', 17:'I' }
const { fleetCounts, prob, LANDING_CRAFT_RESOURCE_IDS } = require('../routeKit');
const { withKcnav } = require('./_kcnav');

const SRC = 'https://wikiwiki.jp/kancolle/%E8%A5%BF%E6%96%B9%E6%B5%B7%E5%9F%9F/4-4'; // ww 2026-10-30

module.exports = {
  baseMapId: '4-4',
  // D うずしお: KC3 maelstromLoss.m44["4"] = [2 (ammo), cap 0, 0.35, 0.35] (type code checked against m34 D = 1 fuel and
  // m43 E = 2 ammo). en / zh also say ammo; ww says「うずしお（燃料）」with every parameter "?" -> outvoted. The resource type
  // comes from data/map_nodes.json (zh parse: resource "ammo"). Uncapped, 35%, no strong variant.
  maelstrom: { D: { cap: 0, rate: 0.35, strongRate: 0.35 } },
  extraComps: {
    '4-4': {
      // ww / en / KCNav have 5 F patterns; the zh table (staged idx 0-2 = ww P3 / P1 / P2) lacks P4 and P5.
      F: [
        { ships: [1528, 1523, 1543, 1555, 1577, 1577], formation: 3, formations: [3], weight: 1,
          source: `${SRC} Fマス パターン4（空母ヲ級flagship、軽母ヌ級elite、戦艦タ級flagship、軽巡ヘ級flagship、駆逐ハ級後期型×2、輪形、制空52；zh 缺失，en / KCNav 有）` },
        { ships: [1528, 1560, 1543, 1555, 1577, 1577], formation: 3, formations: [3], weight: 1,
          source: `${SRC} Fマス パターン5（空母ヲ級flagship、軽母ヌ級flagship、戦艦タ級flagship、軽巡ヘ級flagship、駆逐ハ級後期型×2、輪形、制空51；zh 缺失，en / KCNav 有）` },
      ],
    },
  },
  // No comp rules. Deliberately NOT applied:
  //  * H idx 1 / idx 3 (ww P4 / P3) end in 駆逐ハ級後期型 + 駆逐ロ級後期型 (1577, 1576) in zh, while ww / en write ハ級後期型×2.
  //    KCNav enemycomps record the actual ids 1577,1576 (3468 battles) -> keep the zh ids (design_D §2「改成 1577×2」is wrong).
  //  * Appearance rates: no wiki gives any -> KCNav shares (withKcnav, ./_kcnav.js; nodes with n >= 100 only: F n=23 stays
  //    equal-weight). H: idx0 and two KCNav-only variants with ヨ級 1533 (n=3 each) occur only at HQ <= 110 (9 of 80 battles
  //    there, 0 of 684 above) -> left out (dead-end node, 0.4% overall); the engine has no HQ-dependent weights.
  // Boss K: ww 攻略「ボスマスは約55%の確率で単縦陣」 -> formationWeights 単縦 55 / 輪形 45 (all three K comps are [単縦, 輪形]);
  //   KCNav per comp 57:43 / 50:50 / 59:41 (n=36416) = 55% overall -> ww kept, KCNav shares added as weights.
  compRules: {
    '4-4': withKcnav({
      K: [0, 1, 2].map((idx) => ({ idx, formationWeights: [55, 45], source: `${SRC} Kマス パターン${idx + 1} 単縦/輪形（ww 攻略「ボスマスは約55%の確率で単縦陣」→ 単縦55% / 輪形45%）` })),
    }, {
      A: { n: 41389, win: '2026-06-01~11-30', w: { 0: 49.9, 1: 50.1 }, fw: { 0: [50, 30, 20], 1: [50, 30, 20] } },
      B: { n: 156, win: '2024-12-01~2026-11-30', w: { 0: 36.5, 1: 32.7, 2: 30.8 }, fw: { 0: [51, 49], 1: [69, 31], 2: [77, 23] } },
      E: { n: 40182, win: '2026-06-01~11-30', w: { 0: 24.5, 1: 35.2, 2: 40.3 }, fw: { 0: [60, 40], 1: [58, 42], 2: [50, 50] } },
      G: { n: 433, win: '2024-12-01~2026-11-30', w: { 0: 28.9, 1: 26.3, 2: 44.8 }, fw: { 0: [50, 50], 1: [58, 42], 2: [58, 42] } },
      H: { n: 764, win: '2024-12-01~2026-11-30', w: { 0: 0.4, 1: 48.4, 2: 20.7, 3: 29.7 } },
      I: { n: 38972, win: '2026-06-01~11-30', w: { 0: 30.2, 1: 34.9, 2: 34.9 }, fw: { 0: [68, 32], 2: [57, 43] } },
      K: { n: 36416, win: '2026-06-01~11-30', w: { 0: 35.2, 1: 39.7, 2: 25.1 } },
    }),
  },
  // Expected values per visit (base amounts; per-item bonuses below):
  //   C: ww「燃料+60～150(5刻み)」(en 60~150, zh 60,140) -> 105 (= ww 攻略「平均燃料105」);
  //   J: ww「鋼材+40?～70?(5刻み)」(zh 40,70; en 40~105) -> 55 (ww midpoint).
  // Per-item bonuses (Phase D3 review): ww's per-node rows + ww 4-4 「1スロットあたり増加量」 table = en Resource_Node 「Normal
  // Resource Node Gain Modifiers」: ドラム缶 +2 / 大発系 +3 (bauxite +1.5 / +2); the bonus sum is floored (ww 「1編成合計値の
  // 小数点以下切り捨て」); no cap.
  //   ww C 「ドラム缶(+2) 大発系(+3)」, J 「ドラム缶(+2) 大発系(+3)」 (en Resource_Node: same).
  resourceGains: {
    '4-4': {
      C: { fuel: 105, perDrum: { fuel: 2 }, perDaihatsu: { fuel: 3 }, daihatsuIds: LANDING_CRAFT_RESOURCE_IDS },
      J: { steel: 55, perDrum: { steel: 2 }, perDaihatsu: { steel: 3 }, daihatsuIds: LANDING_CRAFT_RESOURCE_IDS },
    },
  },
  poiCells: {},
  routeShipGroups: {},
  defs: [{
    id: '4-4',
    name: '4-4 加斯加达马岛',
    // Boss K 装甲空母姫 patterns: enemy air 48 -> AS 72 / AS+ 144 (ww; en / zh agree). Strongest en-route: F P3/P4 52 (78 / 156).
    targetAirAS: 72,
    targetAirASPlus: 144,
    losCn: 0,
    losReq: 0,
    losTarget: 'route', // optimizer LoS target per fleet route (losReq = strictest boss route, fallback / display)
    isEO: false,
    hasPhases: false, // no final form, no phase-dependent pools
    // ww「ボス艦隊旗艦を撃沈する度にゲージが25％減少し、最短4回目の撃破で海域クリア」: a kill gauge (flagship 1545 or 1560 sunk);
    // no clear rank applies.
    gauge: { kills: 4, clearRank: null }, // clearRank null = flagship-sink gauge (ww)
    routeShips: [],
    nodeOverrides: {
      C: { type: 'resource', isDeadEnd: true },
      J: { type: 'resource', isDeadEnd: true },
      H: { isDeadEnd: true },
    },
    // Signature (cur, fleet): 4-4 has no LoS / speed / named-ship / choice rules. (Written this way while analyzeMapFeatures
    // still treated a LoS-callback PARAMETER as a LoS check; since Phase D3 only a use of calcLoS counts, either form works.)
    // 「軽巡」= c.CL only (ww comment 2024-09-16「ここは軽巡限定」; KCNav: E with CVL×3+CLT+DD×2 does not take the I rule).
    route(cur, fleet) {
      const c = fleetCounts(fleet);
      switch (cur) {
        case 'START':
          // ww「(駆逐+海防)2隻以上でA / それ以外はランダム（片寄りなし）」; en / zh identical
          if (c.DD + c.DE >= 2) return 'A';
          return prob(0.5, 'A', 'B');
        case 'A': return 'E'; // ww / en / zh: fixed
        case 'B':
          // ww「(戦艦級+空母系)4隻以上でA」(all three wikis)
          if (c.BBAll + c.CVAll >= 4) return 'A';
          // ww「重巡級を含むとDマス または Fマスのランダム（Dマス寄り）」(no number; was the 62.5% 寄り convention). KCNav
          // 2020-04-01~2026-11-30: fleets with a 重巡 70.1% D (D 204 / F 87, n=291; with a 航巡 79.5%, n=73) -> 70% (KCNav)
          if (c.CAAll >= 1) return prob(0.70, 'D', 'F');
          // ww「それ以外はD(固定あるいは高確率?)」, zh「大概率D，小概率F」, en random D/F (no split). KCNav 2020-04-01~2026-11-30,
          // fleets without 重巡級: D 116 / F 12 = 90.6% D (n=128; mapspec 30-day window 84%, n=81) -> 90% (KCNav)
          return prob(0.90, 'D', 'F');
        case 'D': return 'E'; // whirlpool, then E (KC3 cell 14)
        case 'E':
          // ww「(戦艦級+正規空母)4隻以上でG」(KCNav 127/127)
          if (c.BBAll + c.CVBig >= 4) return 'G';
          // ww「(重巡級+軽巡)1隻以上 かつ (駆逐+海防)2隻以上でI」(en / zh agree). en's extra I rule「CA(V) or CL, CA(V)+CVL<=2,
          // no CLT」is NOT used: KCNav counter-examples (AV CV CV CVL CVL CL -> G 19/19, AV CVB CV CVL CVL CL -> G 15/15).
          if (c.CAAll + c.CL >= 1 && c.DD + c.DE >= 2) return 'I';
          // ww「海防艦3隻以上でC」(en / zh agree)
          if (c.DE >= 3) return 'C';
          // ww / zh「海防艦2隻以上 かつ (補給艦+潜水母艦)1隻以上でC」(en lacks it; KCNav: DE×2 + AO fleets -> C 464/464)
          if (c.DE >= 2 && c.AO + c.AS >= 1) return 'C';
          if (c.DD + c.DE >= 2) {
            // ww「(戦艦級+空母系)4隻以上でG または I（Gマス寄り(80%?)）」(zh 80/20; KCNav 75~92%)
            if (c.BBAll + c.CVAll >= 4) return prob(0.80, 'G', 'I');
            // ww「(戦艦級+空母系)3隻以下でG または I（Iマス寄り(65%?)）」(zh 35/65; KCNav 57~64%, n=276)
            return prob(0.65, 'I', 'G');
          }
          // ww「潜水艦4?隻以上でG」, zh「SS系>=5(4?)」-> 4? (KCNav: 4~6 SS fleets 22/22 G)
          if (c.SSAll >= 4) return 'G';
          // ww「それ以外はGマス または Iマスのランダム」-> uniform (KCNav I 60%, n=134)
          return prob(0.5, 'G', 'I');
        case 'F':
          // ww「(戦艦級+空母系)3隻以上でH?」, zh「BB系+CV系>=3 去H？」(KCNav 30/30 H); en: random.
          if (c.BBAll + c.CVAll >= 3) return 'H';
          // ww「それ以外はI?」/ zh「其余去I？」(both with "?"), en「Random Routing」. KCNav: not fixed, I 51 / H 17 -> I 75%
          // (KCNav-based number; the only rule here that departs from the ww wording, mapspec 4-4 §6 F / §9-1)
          return prob(0.75, 'I', 'H');
        case 'G': {
          // ww「ランダム（Cマス:Iマス:Jマス=25?%:50?%:25?%）」, zh 25/50/25 (KCNav 22:58:20, n=1157). KCNav 2024-12~2026-11
          // per comp: the comps that do split give J 22 / C 28 / I 50 (n=150, = ww); but several comps went I every time
          // (e.g. CV CV CLT CLT DD DD 43/43, AR CVB CV CLT DD DD 57/57, FBB CV CV DD DD DD 9/9) and BB BB CVB CV CL DE never I
          // (12) -> an unknown extra condition (open; not LoS / speed / radar by the KCNav ranges). ww kept. (The per-comp query is
          // capped at 50 rows = 60% of G's 629 battles; rows of 1 battle are missing, so "43/43" means at most 1 other.)
          const r = Math.random();
          return r < 0.25 ? 'C' : r < 0.75 ? 'I' : 'J';
        }
        case 'I':
          if (c.DD + c.DE >= 2) {
            // ww「正規空母2隻(過不足なく)でK / 重巡級2隻(過不足なく)でK / 正規空母0隻 かつ 軽巡1隻以上でK」(en / zh agree)
            if (c.CVBig === 2 || c.CAAll === 2 || (c.CVBig === 0 && c.CL >= 1)) return 'K';
            // ww「それ以外はKマス寄り(75%)のランダム」, zh 75/25 (KCNav 68~81%, n=1140)
            return prob(0.75, 'K', 'H');
          }
          // ww「それ以外はランダム（片寄りなし?）」(with "?"), zh ~50/50, en random. KCNav 2020-04-01~2026-11-30 (complete LoS-
          // histogram counts), fleets with NO DD / DE: K 42 / H 83 = 66.4% H (n=125; 3.7 sigma from 50%) -> KCNav followed for
          // DD+DE = 0 only: 34% K. Exactly one DD / DE cannot be isolated with the KCNav filters -> ww's 50% kept there.
          if (c.DD + c.DE === 0) return prob(0.34, 'K', 'H');
          return prob(0.5, 'K', 'H');
        default: return null;
      }
    },
  }],
};
