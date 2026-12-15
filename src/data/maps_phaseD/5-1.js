'use strict';

// Phase D (D2, group A): 5-1 南方海域前面 (南方海域). Map module per the maps_phaseD contract (see registerMapModule in
// ../maps.js). Sources (saved copies 2026-11-30 / 12-01; per-map research: %TEMP%\kcw\roadmap\mapspec\5-1.md):
//   ww = wikiwiki 5-1 (Last-modified 2026-11-25, ルート分岐法則更新日 2020/03/18), en = en.kancollewiki World_5/5-1,
//   zh = zh.kcwiki 南方海域/5-1 (routing from NGA 梦美 pid=330616140,「根据 TsunDB 资料推论」), KC3 = KC3Kai edges.json /
//   fud_weekly.json#maelstromLoss (MIT), KCNav = tsunkit.net routing statistics collected in the mapspec (arbiter only).
// Wiki precedence: ww's fixed rules first. ww / en give START, F and G only as「ランダム / 寄り」without numbers, while zh
// splits them into tiers with ratios; KCNav checked 30+ fleets and agrees with zh everywhere, and contradicts ww twice
// (F DD=2 ww「G寄り」vs 57% J; G ww「高速+以上統一でJ」without a 重巡 requirement). So: ww fixed rules + zh tiers / ratios,
// every deviation from the ww wording is commented below (mapspec 5-1 §6). zh's only extra fixed rule (F: SS-only -> G?)
// is also KCNav-backed (2/2) and keeps its "?".
//
// Nodes (KC3 edges): START->A|B, A->D, B->C|E, C->F, D->E, E->G, F->G|H|J, G->I|J.
//   A whirlpool (fuel), B D F G battle, E battle (pure submarine: the engine's isPureSub -> fuel 8% / ammo 0%; ww
//   「燃料5～8%？消費、弾薬消費せず」), C resource (steel) with an out-edge (C->F), H resource (ammo) dead end,
//   I empty dead end (「敵影を見ず」; zh parse: isGoal false), J boss. No night-start / air-raid nodes, no player choice,
//   no LoS check. 「軽巡」= c.CL (CL only), 「駆逐」= c.DD (DE not counted on this map).
// poi cell -> letter (KC3 edges.json; for E11 once poi logs exist, kept out of poiCells on purpose):
//   { 1:'A', 2:'B', 3:'C', 4:'D', 5:'E', 6:'F', 7:'G', 8:'H', 9:'I', 10:'J', 11:'E', 12:'G', 13:'J' }
const { fleetCounts, prob, LANDING_CRAFT_RESOURCE_IDS } = require('../routeKit');
const { withKcnav } = require('./_kcnav');

const SRC = 'https://wikiwiki.jp/kancolle/%E5%8D%97%E6%96%B9%E6%B5%B7%E5%9F%9F/5-1'; // ww 2026-11-25, 分岐 2020/03/18

module.exports = {
  baseMapId: '5-1',
  // A うずしお（燃料）: ww「基本喪失割合:30%（喪失上限値:確認不可能）（電探0:-30%, 電探1:-22.5%, ... 電探6:-12%）」= 30% × the engine's
  // WHIRLPOOL_RADAR_MULT; KC3 maelstromLoss.m51["1"] = [1 (fuel), cap 0, 0.3, 0.3] -> uncapped. Resource type from
  // data/map_nodes.json (zh parse: resource "fuel"; ww / en agree).
  maelstrom: { A: { cap: 0, rate: 0.30, strongRate: 0.30 } },
  // All 24 zh rows equal the ww ids and formations (D1 report; KCNav enemycomps agree) -> no extra comps.
  // Appearance rates: no wiki gives any -> KCNav shares (withKcnav; 2026-06-01~11-30; data/kcnav/5-1.json), e.g. F P4 39%.
  // Routing calibration (KCNav 2024-12-01~2026-11-30, per-comp edge counts): START BBV BBV BB CL DD DD 74% B (n=10265) and
  // the other 75% tiers, G slow BBV BBV BB CAV CAV CL 93% J (n=943; fast+ share in that comp) -> no change.
  // 1579 = 空母ヲ級flagship（艦載機白）(D P5/P6, J P4/P5): same display name as 1528 in enemies.json, different gear; id correct.
  extraComps: {},
  compRules: {
    '5-1': withKcnav({}, {
      B: { n: 7951, win: '2026-06-01~11-30', w: { 0: 29.6, 1: 34.9, 2: 35.5 }, fw: { 0: [50, 50], 1: [58, 42], 2: [57, 43] } },
      D: { n: 1119, win: '2026-06-01~11-30', w: { 0: 14.9, 1: 21.4, 2: 15.2, 3: 18.1, 4: 13.9, 5: 16.4 } },
      E: { n: 4366, win: '2026-06-01~11-30', w: { 0: 30.7, 1: 34.7, 2: 34.6 }, fw: { 0: [49, 51], 1: [56, 44], 2: [56, 44] } },
      F: { n: 4073, win: '2026-06-01~11-30', w: { 0: 15, 1: 15.1, 2: 30.6, 3: 39.3 }, fw: { 2: [52, 48], 3: [49, 51] } },
      G: { n: 4542, win: '2026-06-01~11-30', w: { 0: 29.7, 1: 40.5, 2: 29.8 }, fw: { 0: [49, 51], 1: [49, 51], 2: [49, 51] } },
      J: { n: 6182, win: '2026-06-01~11-30', w: { 0: 30.8, 1: 19.1, 2: 20.5, 3: 14.3, 4: 15.2 }, fw: { 0: [50, 50] } },
    }),
  },
  // Expected values per visit (base amounts; per-item bonuses below):
  //   C: ww「鋼材+25～50(5刻み)」(en / zh 25~50) -> 37.5; H: ww「弾薬+45～70（5刻み?）」(zh 45~70; en 40~80) -> 57.5.
  // Per-item bonuses (Phase D3 review): ww's per-node rows + ww 4-4 「1スロットあたり増加量」 table = en Resource_Node 「Normal
  // Resource Node Gain Modifiers」: ドラム缶 +2 / 大発系 +3 (bauxite +1.5 / +2); the bonus sum is floored (ww 「1編成合計値の
  // 小数点以下切り捨て」); no cap.
  //   ww C 「ドラム缶(+2) 大発系(+3)」; ww H gives no bonus, en Resource_Node 5-1 H: +3 / +2 -> used (data policy 1).
  resourceGains: {
    '5-1': {
      C: { steel: 37.5, perDrum: { steel: 2 }, perDaihatsu: { steel: 3 }, daihatsuIds: LANDING_CRAFT_RESOURCE_IDS },
      H: { ammo: 57.5, perDrum: { ammo: 2 }, perDaihatsu: { ammo: 3 }, daihatsuIds: LANDING_CRAFT_RESOURCE_IDS },
    },
  },
  poiCells: {},
  routeShipGroups: {},
  defs: [{
    id: '5-1',
    name: '5-1 南方海域前方',
    supportAllowed: true, // Wave 104: 南方海域 support expeditions (前衛支援 33 / 艦隊決戦支援 34)
    // Boss J P5 (空母ヲ級flagship 艦載機白 ×2): enemy air 168 -> AS 252 / AS+ 504 (ww). Strongest en-route: D P6 191 (287 / 573).
    targetAirAS: 252,
    targetAirASPlus: 504,
    losCn: 0,
    losReq: 0,
    losTarget: 'route', // optimizer LoS target per fleet route (losReq = strictest boss route, fallback / display)
    isEO: false,
    hasPhases: false,
    // ww「ボス戦でB勝利以上を1回」(design_D: clearRank 'B'). en says "boss's flagship must be sunk once" — not equivalent
    // (a B win by damage ratio needs no flagship kill); ww followed.
    gauge: { kills: 1, clearRank: 'B' },
    routeShips: [],
    nodeOverrides: {
      C: { type: 'resource' }, // relay resource node (C->F), not a dead end
      H: { type: 'resource', isDeadEnd: true },
      I: { type: 'empty', isDeadEnd: true },
    },
    // Signature (cur, fleet): 5-1 has no LoS / named-ship / choice rules. (Written this way while analyzeMapFeatures still
    // treated a LoS-callback PARAMETER as a LoS check; since Phase D3 only a use of calcLoS counts, either form works.)
    route(cur, fleet) {
      const c = fleetCounts(fleet);
      switch (cur) {
        case 'START': {
          const heavy = c.BBAll + c.CVAll;
          if (heavy >= 5) return 'A';                          // ww「(戦艦級+空母系)5隻以上でA」(en / zh agree)
          if (heavy <= 2 && c.DD >= 2) return 'B';             // ww「(戦艦級+空母系)2隻以下 かつ 駆逐2隻以上でB」
          if (c.CAAll >= 4 && c.CL >= 1) return 'B';           // ww「重巡級4隻以上 かつ 軽巡1隻以上でB」
          if (c.CAAll >= 2 && c.CL === 1) return 'B';          // ww「重巡級2隻以上 かつ 軽巡1隻(過不足なく)でB」
          // zh「DD>=2 且 CL>=1 且 CV+CVB=0：75%去B」; ww / en only state its subset「戦艦級3隻 かつ 軽巡1隻 かつ 駆逐2隻で
          // Bマス寄り(75%)」. KCNav: BB×3+CL+DD×2 75% B (n=1721), FBB FBB CVL CL DD DD 74% (n=479), BB BB CVL CL DD DD 73% (n=365).
          if (c.DD >= 2 && c.CL >= 1 && c.CVBig === 0) return prob(0.75, 'B', 'A');
          // zh「BB系+CV系>=4：90%去A」(ww / en「それ以外はランダム」); KCNav FBB FBB CVB CVB DD DD 90% A (n=52)
          if (heavy >= 4) return prob(0.90, 'A', 'B');
          // zh「其余75%去A」(ww / en「それ以外はランダム」); KCNav 11 fleets 70~84% A (n=1276), e.g. CA×3 CL×2 DD 73% A
          return prob(0.75, 'A', 'B');
        }
        case 'A': return 'D';                                  // whirlpool, fixed (KC3)
        case 'D': return 'E';                                  // fixed (KC3)
        case 'E': return 'G';                                  // ww「固定」
        case 'B':
          if (c.CVBig >= 1) return 'E';                        // ww「正規空母を含むとE」(zh / en agree)
          if (c.CVL >= 2) return 'E';                          // ww「軽空母2隻以上でE」
          if (c.BBAll <= 2) return 'C';                        // ww「戦艦級2隻以下でC」
          if (c.CL === 1) return 'E';                          // ww「軽巡1隻(過不足なく)でE」(BBAll >= 3 here)
          if (c.DD >= 2) return 'C';                           // ww「駆逐2隻以上でC」
          // ww「それ以外はランダム?」= zh「其余随机去C/E？」-> uniform. en (everything failing C's conditions -> E) is
          // contradicted by KCNav: BBV BBV BB DD×3 -> C 69/69, BBV×3 DD×3 -> C 32/32.
          return prob(0.5, 'C', 'E');
        case 'C': return 'F';                                  // fixed (KC3)
        case 'F': {
          // zh「舰队中只包含SS系 去G？」(KCNav 2/2 G) — ww / en would send it to H via「(軽巡+駆逐)0隻でH」; zh (KCNav-backed) wins, "?"
          if (c.SSAll === c.n) return 'G';
          if (c.CL + c.DD === 0) return 'H';                   // ww「(軽巡+駆逐)0隻でH」(KCNav: CAV×2 CA×4 -> H 16/16)
          // No 正規空母 can reach F (B sends CVBig >= 1 to E), so BBAll + CVL == zh's「BB系+CV系」.
          const bl = c.BBAll + c.CVL;
          if (bl >= 4) return 'H';                             // ww「(戦艦級+軽空母)4隻以上でH」
          if (bl === 3) {
            // ww「(戦艦級+軽空母)3隻でランダム」, en random, zh「随机去G/H/J」: no wiki gives a split. Wave 51 (audit20 G): like every
            // other random tier of this node, the KCNav split is used: H 49 / J 33 / G 18 % (n=568, 2024-12~2026-11; mapspec 5-1 F3;
            // data/kcnav/5-1.json keeps only the top-50 comp rows, so the pooled n=568 split is not re-derivable from it) "?"
            const r = Math.random();
            return r < 0.49 ? 'H' : r < 0.82 ? 'J' : 'G';
          }
          // ww「最速統一でJ (注：高速でも高速+でもない)」in ww's order (zh puts it first「优先级待测试」; no conflicting sample)
          if (c.fastest) return 'J';
          if (c.CL >= 1) return c.DD >= 2 ? 'J' : 'G';        // ww「軽巡1隻以上の場合 駆逐2隻以上でJ / それ以外はG」
          if (c.DD >= 4) return 'J';                           // ww「駆逐4隻以上でJ」
          // ww「駆逐3隻でG または J（Jマス寄り）」, en 70% J, zh 95% J; KCNav 92% J (n=91) -> zh 95%
          if (c.DD === 3) return prob(0.95, 'J', 'G');
          // ww「駆逐2隻でG または J（Gマス寄り）」, en 70% G, zh 60% J; KCNav 57% J (n=375) -> zh 60% J (ww / en direction wrong)
          if (c.DD === 2) return prob(0.60, 'J', 'G');
          return 'G';                                          // ww「駆逐1隻でG」(DD = 0 with CL = 0 already went to H)
        }
        case 'G': {
          const heavy = c.BBAll + c.CVAll;
          if (heavy >= 5) return 'I';                          // ww「(戦艦級+空母系)5隻以上でI」(en / zh agree)
          // NOT used: ww / en「空母系1以上 かつ (戦艦級+空母系)3隻以上でランダム」. zh has no such rule; such fleets fall into
          // zh's 35%-J tiers below, and KCNav agrees with zh: FBB FBB CVL CL DD DD 29% J (n=72), BB BB CVL CL DD DD 38% J
          // (n=61), FBB FBB CV CL DD DD (slow) -> I.
          if (c.SSAll >= 1) return prob(0.5, 'J', 'I');        // ww / en「潜水艦を含むとランダム」(zh silent; no KCNav sample)
          // zh「CA系>=2 且 [高速+]或以上 去J」; ww / en「高速+以上統一でJ」(no 重巡 requirement). KCNav: with 重巡級 >= 2 100% J
          // (n=1886); 高速+ fleets with 重巡級 <= 1 reported going to I (ww comments 2025-07 / 2025-11) -> zh
          if (c.CAAll >= 2 && c.fastPlus) return 'J';
          // zh「CA系>=4 且 CA系+CL+DD=6 去J」; ww「重巡級4隻以上 かつ (戦艦級+空母系+雷巡)0隻でJ?」. KCNav: CA×5 CL / CA×4 CL×2 /
          // CAV×2 CA×4 1121/1121 J; ww comment (2023) あきつ丸 + 重巡4 fleet -> I (ww's rule says J, zh's does not) -> zh
          if (c.CAAll >= 4 && c.n === 6 && c.CAAll + c.CL + c.DD === 6) return 'J';
          if (c.CAAll >= 4) return prob(0.75, 'J', 'I');       // zh 75%; ww「それ以外はJマス寄り」(KCNav 88%, n=41)
          if (c.CVBig >= 1) return prob(0.35, 'J', 'I');       // zh 65% I; ww「正規空母を含むとIマス寄り」; en 75% I (KCNav 34~40% J, n=179)
          if (c.CAAll >= 2 && c.DD >= 2) return 'J';           // ww「重巡級2隻以上 かつ 駆逐2隻以上でJ」(zh / en agree)
          if (c.CAAll === 3) return prob(0.35, 'J', 'I');      // zh 35% J (ww: falls into「それ以外はIマス寄り」, same direction)
          // zh「CA系=2 85%去J」; ww / en only「戦艦級3隻 かつ 軽巡1隻 かつ 重巡級2隻でJマス寄り(85%)」(its subset).
          // KCNav BBV BBV BB CAV CAV CL 92% (n=3039), BBV BB BB CAV CAV CL 88% (n=1702)
          if (c.CAAll === 2) return prob(0.85, 'J', 'I');
          // zh「BB系+CVL<=2 且 DD>=2 去J」= superset of ww「駆逐4隻以上でJ」(DD >= 4 implies BB+CVL <= 2)
          if (c.BBAll + c.CVL <= 2 && c.DD >= 2) return 'J';
          // zh「CVL=0 且 CL>=1 且 DD>=2 去J」= ww「軽巡1隻以上 かつ 駆逐2隻以上でJ」(KCNav BBV BBV BB CL DD DD 100%, n=22543)
          if (c.CVL === 0 && c.CL >= 1 && c.DD >= 2) return 'J';
          // zh only「CL=1 且 DD<=1 85%去J」(ww: falls into「それ以外はIマス寄り」); KCNav BB×3 CAV CL DD 86% J (n=75)
          if (c.CL === 1 && c.DD <= 1) return prob(0.85, 'J', 'I');
          // zh「其余35%去J」; ww「それ以外はIマス寄りのランダム」; en random. KCNav 29~43% J
          return prob(0.35, 'J', 'I');
        }
        default: return null;
      }
    },
  }],
};
