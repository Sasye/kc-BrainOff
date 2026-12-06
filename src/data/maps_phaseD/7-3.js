'use strict';

// Phase D2 (group E): 7-3 ペナン島沖 / 槟榔屿海域 (マラッカ海峡を抜けて). Two gauges, split like 7-2:
//   7-3-1 = gauge 1 (boss E, 3 flagship kills); G~P do not exist yet.
//   7-3-2 = gauge 2 (boss P, 4 flagship kills); E is still reachable as a non-gauge terminal battle.
// Both share data/map_nodes.json '7-3' (one zh page with two boss-coloured nodes E and P).
// Sources (saved copies 2026-11-30; spec %TEMP%\kcw\roadmap\mapspec\7-3-1.md / 7-3-2.md):
//   ww = https://wikiwiki.jp/kancolle/%E5%8D%97%E8%A5%BF%E6%B5%B7%E5%9F%9F/7-3 (Last-modified 2026-10-20; ルート分岐法則更新日
//        2020/09/23, G「足柄、妙高、高雄から2隻でK」 added 2024-10-16) — primary; gauge-1 and gauge-2 tables are separate
//   en = https://en.kancollewiki.net/World_7/7-3 (oldid 218108)
//   zh = https://zh.kcwiki.cn/wiki/南西海域/7-3 (oldid 181877, routing by NGA 梦美)
//   KC3Kai edges.json "World 7-3" / fud_weekly.json maelstromLoss m73 (MIT): 25 edges, K/L = fuel, uncapped, 0.35.
// Edges: START->A, A->B|C, B->C, C->D|E|I, D->E|F|G, G->H|I|J|K|P, I->J|L|M, J->M|P, K->P, L->M, M->N|O|P.
// Terms (ww 注意すべき艦種表記): 重巡 = CA only (ww comment: 航巡-only fleets fall into 「重巡0隻でB」), 重巡級 = CA + CAV,
// 軽巡 = CL, 戦艦級 = BB + FBB + BBV, 空母系 = CV + CVB + CVL, 正規空母 = CV + CVB, 潜水艦 = SS + SSV,
// (低速)戦艦 = stype BB regardless of speed (ww: 「艦種で判定しているので速力は関係ない」), dd = DD + DE.
// Named ships (E3, masterId over the remodel chain): 羽黒 / 神風 (the single ship, not 神風型) / 足柄 / 妙高 / 高雄 (not 高雄型).
// Disagreements are resolved for ww unless a ww example route contradicts its own table (noted per rule).

const { fleetCounts, LANDING_CRAFT_RESOURCE_IDS } = require('../routeKit');
const { withKcnav } = require('./_kcnav');

const SRC_WW = 'https://wikiwiki.jp/kancolle/%E5%8D%97%E8%A5%BF%E6%B5%B7%E5%9F%9F/7-3';

// The route functions below reference every group as a literal c.has('…') / c.count([...]) (optimizer feature scan).
const ROUTE_SHIPS_1 = ['羽黒', '神風', '足柄', '妙高'];
const ROUTE_SHIPS_2 = ['羽黒', '神風', '足柄', '妙高', '高雄'];

// G~P only exist after gauge 1 is destroyed: dead ends that the 7-3-1 router never returns (structural-lint whitelist).
// P is the gauge-2 boss in the raw data; in 7-3-1 it is demoted so the def has exactly one boss (E).
const GAUGE2_ONLY = ['G', 'H', 'I', 'J', 'K', 'L', 'M', 'N', 'O', 'P'];

// Shared node fixes (both defs): K / L are fuel maelstroms (zh「弹药旋流」is wrong: ww「うずしお（燃料）」, en, KC3 m73 fuel);
// H / O are zh template placeholders -> resource dead ends with the ww reward text.
const SHARED_OVERRIDES = {
  F: { isDeadEnd: true },                                                     // 「敵影を見ず」
  H: { type: 'resource', isDeadEnd: true, detail: 'H 燃料+30～50（5刻み；ドラム缶+2・大発系+3，ww）' },
  K: { resource: 'fuel' },
  L: { resource: 'fuel' },
  N: { isDeadEnd: true },
  O: { type: 'resource', isDeadEnd: true, detail: 'O ボーキサイト+40?～50?（5刻み?；ドラム缶+2・大発系+3，ww）' },
};

// Note: ww's gauge-1 example list puts 「羽黒+神風+(重巡級+軽巡+雷巡+水母+潜水)2の4隻編成」 on A-C-D-E, which conflicts with ww's own
// C-node table for some of those fleets; the module follows the table (examples are illustrative, the table is the rule set).
function route731(cur, fleet) {
  const c = fleetCounts(fleet);
  const H = c.has('羽黒');
  const K = c.has('神風');
  const A = c.has('足柄');
  const M = c.has('妙高');
  const dd = c.DD + c.DE;
  const onlyCaClDd = c.CA + c.CL + c.DD + c.DE === c.n; // (重巡+軽巡+駆逐+海防)のみ
  const onlyCaDd = c.CA + c.DD + c.DE === c.n;          // (重巡+駆逐+海防)のみ
  switch (cur) {
    case 'START': return 'A';
    case 'A':
      // ww gauge-1 table, first match wins (the B rules commute, so 空母系 / dd 0 / n>=5 may come before 重巡0).
      if (c.n === 1) return 'C';
      if (c.CVAll >= 1) return 'B';                     // ww 空母系 (zh「CV系」, en CV(B/L)); includes CVL
      if (dd === 0) return 'B';
      if (c.n >= 5) return 'B';
      if (H && K) return 'C';
      // zh (no phase tag) + ww gauge-1 example 「補給艦1+駆逐3 → A-C-D-E」; ww's gauge-1 TABLE lacks it (CA 0 -> B) and the
      // gauge-2 table has it in this position -> example wins.
      if (c.AO >= 1 && dd >= 3) return 'C';
      if (c.CA === 0) return 'B';                       // 重巡 = CA only (ww / zh; en says CA(V))
      if (c.n === 4) {
        if (c.CA >= 2) return 'B';
        if (dd <= 1) return 'B';
        return onlyCaClDd ? 'C' : 'B';
      }
      return onlyCaClDd ? 'C' : 'B';                    // n <= 3
    case 'B': return 'C';
    case 'C':
      if (c.BBAll + c.CVAll >= 1) return 'D';
      if (dd === 0) return 'D';
      if (c.n >= 5) return 'D';
      // ww table order would send a 2-ship 羽黒+神風 to the H&K block (-> D: dd <= 1), but ww's own example 「重巡+駆逐1の
      // 2隻編成 → A-C-E」, en and zh all give E -> 「2隻以下でE」 is checked first.
      if (c.n <= 2) return 'E';
      if (H && K) {
        if (c.CAAll >= 3) return 'D';
        if (A || M) return 'E';                         // ww / zh 「足柄 または 妙高」 (en: Ashigara only)
        if (dd <= 1) return 'D';                        // ww: 3-ship 羽黒+神風+高雄 -> D (en / zh: E; ww kept)
        return 'E';
      }
      if (c.n === 4) {
        if (H && dd === 3) return 'E';
        if (K && dd === 4) return 'E';                  // ww (en: 神風 + CA(V)1 + DD 2~3 -> E; ww kept)
        return 'D';
      }
      if (c.CAAll >= 2) return 'D';                     // n === 3
      if (dd <= 1) return 'D';
      return onlyCaDd ? 'E' : 'D';
    case 'D':
      if (c.BBAll + c.CVAll >= 1) return 'F';
      if (c.n === 6) return 'F';
      if (c.CAAll >= 4) return 'F';
      if (c.CAV >= 2) return 'F';
      return 'E';
    default: return null;
  }
}

function route732(cur, fleet) {
  const c = fleetCounts(fleet);
  const H = c.has('羽黒');
  const K = c.has('神風');
  const A = c.has('足柄');
  const M = c.has('妙高');
  const dd = c.DD + c.DE;
  const onlyCaClDd = c.CA + c.CL + c.DD + c.DE === c.n;
  const onlyCaDd = c.CA + c.DD + c.DE === c.n;
  switch (cur) {
    case 'START': return 'A';
    case 'A':
      if (c.n === 1) return 'C';
      if (c.CVAll >= 1) return 'B';
      if (c.AO >= 1 && dd >= 3) return 'C';             // ww 「補給艦1隻 かつ (駆逐+海防)3隻以上でC」 (before 重巡0; en has it after -> ww)
      if (c.CA === 0) return 'B';
      if (dd === 0) return 'B';
      if (c.BBAll >= 1 && !H) return 'B';               // ww + zh 「戦艦級を含み羽黒を含まないとB」 (en lacks it)
      if (H && K) return 'C';
      if (c.n >= 5) {
        if (!H && !c.fast) return 'B';                  // 「羽黒を含まないとき 速力:低速 を含むとB」
        if (dd <= 2) return 'B';
        return 'C';
      }
      if (c.n === 4) {
        if (c.CA >= 2) return 'B';
        if (dd <= 1) return 'B';
        return onlyCaClDd ? 'C' : 'B';
      }
      return onlyCaClDd ? 'C' : 'B';
    case 'B': return 'C';
    case 'C':
      if (c.BBAll + c.CVAll >= 1) return 'D';
      if (dd === 0) return 'D';
      if (c.fastest) return 'I';                        // ww / en: any fleet size (zh: n 5/6 and the n=4 H&K block only)
      if (c.n >= 5) {
        if (c.fastPlus && c.CL + c.DD >= 4) return 'I';
        if (c.n === 6) return 'D';
        if (H && K) {
          if (dd <= 1) return 'D';
          if (c.CL >= 1 || A) return 'I';
          return 'D';
        }
        if (c.fast && c.CA === 1 && c.CL === 1 && c.DD === 3) return 'I';
        return 'D';
      }
      if (c.n === 4) {
        if (H && K) {
          if (c.CAAll >= 3) return 'D';
          if (A || M) return 'E';
          if (dd <= 1) return 'D';
          return 'E';
        }
        if (H && dd === 3) return 'E';
        if (K && dd === 4) return 'E';
        return 'D';
      }
      if (c.n === 3) {
        // ww gauge 2 writes 「3隻以下の編成の場合」, which would make its own following 「2隻以下の編成でE」 dead; the gauge-1
        // table, en and zh all use exactly 3 ships here.
        if (c.CAAll >= 2) return 'D';
        if (dd <= 1) return 'D';
        return onlyCaDd ? 'E' : 'D';
      }
      return 'E';                                       // n <= 2 (E is a dead-end battle in gauge 2)
    case 'D':
      // ww 「Eへの条件は不明」: no rule returns E from D in gauge 2.
      if (c.BBAll >= 3) return 'F';
      if (c.CVAll >= 3) return 'F';
      if (c.CAV >= 3) return 'F';
      return 'G';
    case 'G':
      if (c.CA === 0 && dd >= 2 && (c.AO >= 1 || c.AV >= 2)) return 'H';
      if (c.SSAll >= 1) return 'I';
      if (c.BBAll + c.CVAll >= 1) return 'J';
      if (H && K) {
        if (c.n <= 4) return 'P';
        if (c.DD <= 2) return 'J';                      // ww 「駆逐2隻以下でJ」 (DD only)
        if (c.fastPlus) return 'P';
        if (c.count(['足柄', '妙高', '高雄']) >= 2) return 'K'; // ww (2024-10-16, from zh); en lacks 妙高 / 高雄
        if (c.CAAll >= 3) return 'J';                   // ww / zh (en: 羽黒+足柄+神風 & CA(V)>=3 -> K)
        if (!c.fast) return 'J';
        if (A) return 'P';
        return 'K';
      }
      // en + zh also send a slow non-H&K fleet to J (`if (!c.fast) return 'J'`). ww's table covers it with 「駆逐+海防2隻以下でJ /
      // 重巡級3隻以上でJ / それ以外はI」 and no KCNav data supports the en / zh rule -> ww (Phase D review data policy 2).
      if (dd <= 2) return 'J';
      if (c.CAAll >= 3) return 'J';
      return 'I';
    case 'I':
      // zh only: 潜水艦を含むとJ (`if (c.SSAll >= 1) return 'J'`) -- not in ww's table, no KCNav support -> ww (data policy 2)
      if (c.BBAll + c.CVAll >= 1) return 'J';
      if (c.CAAll >= 3) return 'J';
      if (dd === 0) return 'J';
      if (H && K) {
        if (dd >= 3) return c.fastPlus ? 'J' : 'M';
        if (dd === 2) return c.fastest ? 'M' : 'L';
        return 'L';
      }
      if (c.fastest && c.DD >= 3) return 'J';
      if ((H || K) && A && dd >= 3) return 'M';
      return 'L';
    case 'J':
      if (c.BBAll + c.CVAll >= 1) return 'M';
      if (!c.fast) return 'M';
      if (c.CAAll >= 4) return 'M';
      if (c.DD >= 3) {
        if ((H && A) || (H && K)) return 'P';
        // en (Fast+, CA(V)<=2, DD>=3 -> P) / zh (CA系<=2 -> P). ww's table says 「それ以外はM」, but then ww's own example
        // 「最速統一 重巡1+航巡1+軽巡1+駆逐3 → A-C-I-J-P」 would end at M -> example wins (design_D §5).
        if (c.CAAll <= 2) return 'P';
        return 'M';
      }
      if (c.DD === 2) return (H && K && A) ? 'P' : 'M';
      return 'M';
    case 'K': return 'P';
    case 'L': return 'M';
    case 'M':
      if (c.CVBig >= 1) return 'N';
      if (c.BBAll + c.CVAll >= 2) return 'N';
      if (c.SSAll >= 4) return 'N';
      if (c.BB >= 1) return 'O';                        // (低速)戦艦 = stype BB, even when sped up (ww comments 2024-04 / 2025-11)
      if (c.AO >= 1) return 'O';
      if (c.AV >= 2) return 'O';
      return 'P';
    default: return null;
  }
}
// (7-3 has no random branch on any wiki: no prob() draws)

const E_SRC = `${SRC_WW} Eマス（ゲージ1ボス 深海東方部隊 精鋭駆逐隊）`;
const P_SRC = `${SRC_WW} Pマス（ゲージ2ボス 深海東方部隊 海峡封鎖部隊旗艦）`;
const N_SRC = `${SRC_WW} Nマス（深海東方部隊 空母機動部隊；ww 複縦/輪形 rowspan=3）`;
// Road nodes whose final phase is the third pattern only (KCNav, see compRules): idx 0 / 1 not in the final phase.
const roadByPhase = (node, gauge) => [
  { idx: 0, phases: ['pre', 'post'], source: `${SRC_WW} ${node}マス パターン1（KCNav gauge ${gauge}：最終形態 0 场）` },
  { idx: 1, phases: ['pre', 'post'], source: `${SRC_WW} ${node}マス パターン2（KCNav gauge ${gauge}：最終形態 0 场）` },
  { idx: 2, source: `${SRC_WW} ${node}マス パターン3（KCNav gauge ${gauge}：最終形態固定为此编成）` },
];
// wp: the same pre-phase shares for pre and post (post = non-final pool; KCNav has no 7-3 post records)
const prePost = (shares) => Object.fromEntries(shares.map((w, i) => [i, { pre: w, post: w }]));

module.exports = {
  baseMapId: '7-3',
  // KC3 fud_weekly maelstromLoss m73 cells 13/14: [1 = fuel, cap 0 (none), 0.35, 0.35]. ww: 「うずしお（燃料）…?%」.
  maelstrom: {
    K: { cap: 0, rate: 0.35, strongRate: 0.35 },
    L: { cap: 0, rate: 0.35, strongRate: 0.35 },
  },
  extraComps: {
    '7-3-2': {
      // zh lists only ww's last N row (= idx 0). ww P1 (EXP 320, AS 318/636) is also en's pattern; ww's second row 「パターン2
      // (EXP ?)」 appears on no other site (may be a ww duplicate; dead-end node only).
      N: [
        { ships: [1765, 1765, 1542, 1591, 1576, 1576], formation: 2, formations: [2, 3], weight: 1, source: `${N_SRC} パターン1（ヌ級改e×2、タ級e、ツ級、ロ級後期型×2；en 同；zh 欠）` },
        { ships: [1765, 1765, 1542, 1592, 1576, 1576], formation: 2, formations: [2, 3], weight: 1, source: `${N_SRC} パターン2 1行目（EXP ?；ツ級elite；ww のみ, en/zh 欠）` },
      ],
    },
  },
  // Appearance rates: none on the wikis -> KCNav shares per gauge (withKcnav; enemycomps with minGauge = maxGauge = 1 / 2,
  // data/kcnav/7-3.json). KCNav does not flag 7-3 sorties as cleared (cleared=1: 0 battles), so P's post-clear pool cannot be
  // separated from the pre-clear one (same patterns per en). 7-3-2 N has 18 battles since 2024-12 -> equal weights.
  // Wave 33e (kills left, data/kcnav/7-3.json enemycompsGaugeLevel; 38 queries 2026-12-01 + 6 road-node final-form queries (see below) = 44, cleared=0 & minGauge = maxGauge = g &
  // min/maxGaugeLevel = k, same windows as above): every multi-comp node was queried per single level of the gauge-reduction phase
  // (gauge 1: k = 3 / 2; gauge 2: k = 4 / 3 / 2) plus the pooled pre query (minGaugeLevel=2); the level counts add up exactly to the
  // pooled pre counts at every node. No level effect anywhere: the largest adjacent two-proportion |z| is 1.70 (gauge 1 B), all
  // levels merge into one range per node (gauge 1: E n=1206 610/596 |z| 0.24, C 1253 1.37, D 178 0.85, B 323 1.70; gauge 2: P 1191
  // 565/423/203 0.25, E 308 0.53, C 1604 0.98, D 1163 1.02, J 263 1.21, M 613 1.28; gauge 2 B (126 battles in two years) not
  // queried) -> no weightByGaugeLeft; --gauge-left N only selects the phase (1 = final, >= 2 = pre) on 7-3-1 / 7-3-2.
  // Side finding (gauge 1 boss E): the elite-flagship comp (1622, ww / en / zh パターン3「最終形態」) is ALSO a pre comp: 33.9 % of
  // the pre battles at both levels (3 left 33.9 / 2 left 33.9 %, n=1206), and the final form is that comp alone (maxGaugeLevel=1:
  // 616 / 616). Wave 31 used the all-phase shares (E n=1856, 1622 = 55.2 %) with 1622 final-only, which left it out of the pre pool.
  // Now idx 2 phases pre + final and pre shares = the pooled pre query (wp): pre pool P1 17.2 / P2 27.5 (= 38.5 : 61.5) ->
  // P1 24.6 / P2 41.5 / P3 33.9; final (1622 only), post (P1 / P2 17.2 : 27.5) and phase 'all' are unchanged. Gauge 2 P keeps its
  // final-only P3 (pre levels 4~2: 0 of 1191; final 190 / 190).
  // Road nodes by phase (Wave 33e follow-up, coordinator / user approval): C / D (both gauges), J / M (gauge 2) fight ONLY their
  // third pattern (idx 2) in the final phase (KCNav cleared=0&maxGaugeLevel=1: gauge 1 C 633 / 633, D 65 / 65; gauge 2 C 217 / 217,
  // D 187 / 187, J 55 / 55, M 89 / 89), so the whole-gauge shares (Wave 31: pre + final + records without a level) over-weighted
  // idx 2 in the pre phase. Pre-phase shares (minGaugeLevel=2) differ from the rest of the gauge with |z| 5.0~17.9 (gauge-1 D: final
  // 100 % idx 2 vs pre 32.6 %, pre vs rest |z| 2.6 -- split as well, the final pool is the difference). Now idx 0 / 1 are drawn in pre
  // and post, idx 2 in every phase; pre AND post use the pre shares (wp; KCNav has no post records for 7-3 -- cleared=1: 0 battles --
  // so post = the non-final pool, "?"), final = idx 2 alone, phase 'all' keeps the whole-gauge shares. Gauge-1 B (pre 323 vs rest
  // 164, |z| <= 0.7), gauge-2 E (whole = pre) unchanged; gauge-2 B (126 battles) / N (18) not split.
  compRules: {
    '7-3-1': withKcnav({
      C: roadByPhase('C', 1),
      D: roadByPhase('D', 1),
      E: [
        { idx: 0, phases: ['pre', 'post'], source: `${E_SRC} パターン1（ロ級後期型×2+ロ級×3）/ en Late Model / zh。post = 「ゲージ破壊後」(物理上は 7-3-2) — en "reverted to Late Model form post-clear"` },
        { idx: 1, phases: ['pre', 'post'], source: `${E_SRC} パターン2（ロ級後期型×3+ロ級×2）/ en / zh` },
        { idx: 2, phases: ['pre', 'final'], source: `${E_SRC} パターン3 最終形態（ロ級後期型elite 1622 旗艦）/ en (Final) / zh；KCNav（Wave 33e）：磨血期也出现（剩 3 / 2 次各 33.9%，n=1206），最終形態固定为此编成（616/616）` },
      ],
    }, {
      B: { n: 487, win: '2024-12-01~2026-11-30 gauge 1', w: { 0: 27.7, 1: 37.8, 2: 34.5 }, fw: { 0: [59, 41], 1: [59, 41], 2: [53, 47] } },
      C: { n: 3596, win: '2026-06-01~11-30 gauge 1', w: { 0: 25, 1: 28.5, 2: 46.6 }, fw: { 0: [68, 32], 1: [59, 41], 2: [61, 39] }, wp: prePost([29.9, 34.1, 36]), note: '磨血期 n=1253（P1 29.9 / P2 34.1 / P3 36.0，破图后按磨血期份额（假定；KCNav 7-3 无 cleared=1 记录）?），最終形態 P3 633/633（Wave 33e）' },
      D: { n: 1833, win: '2026-06-01~11-30 gauge 1', w: { 0: 27.9, 1: 33, 2: 39.2 }, fw: { 0: [65, 35], 1: [60, 40], 2: [56, 44] }, wp: prePost([25.8, 41.6, 32.6]), note: '磨血期 n=178（P1 25.8 / P2 41.6 / P3 32.6，破图后按磨血期份额（假定；KCNav 7-3 无 cleared=1 记录）?），最終形態 P3 65/65（Wave 33e）' },
      E: { n: 1856, win: '2026-06-01~11-30 gauge 1', w: { 0: 17.2, 1: 27.5, 2: 55.2 }, fw: { 0: [58, 42], 1: [65, 35], 2: [71, 29] }, wp: { 0: { pre: 24.6 }, 1: { pre: 41.5 }, 2: { pre: 33.9 } }, note: '非最终形态 P1:P2 = 38.5:61.5；磨血期（cleared=0&minGaugeLevel=2，n=1206）P1 24.6 / P2 41.5 / P3 33.9（Wave 33e），最終形態 P3 616/616' },
    }),
    '7-3-2': withKcnav({
      // Gauge 1 is already destroyed in 7-3-2: E keeps only the pre-final patterns (en: post-clear boss reverts).
      E: [{ idx: 2, drop: true, source: `${E_SRC} パターン3 最終形態（ゲージ1破壊後の 7-3-2 では出現しない；E 到達時の編成は wiki 未記載, en の「クリア後は通常形態」に準拠）` }],
      C: roadByPhase('C', 2),
      D: roadByPhase('D', 2),
      J: roadByPhase('J', 2),
      M: roadByPhase('M', 2),
      N: [{ idx: 0, setFormations: [2, 3], source: `${N_SRC} パターン2 2行目（EXP340、ヌ級改fs 鳥赤；ww 複縦/輪形, zh 輪形のみ -> ww）` }],
      P: [
        { idx: 0, phases: ['pre', 'post'], source: `${P_SRC} パターン1（ネ級e、ツ級e、ロ級後期型×3）/ en / zh` },
        { idx: 1, phases: ['pre', 'post'], source: `${P_SRC} パターン2（ネ級e、ツ級e、ロ級後期型e、ロ級後期型×2）/ en / zh` },
        { idx: 2, phases: ['final'], source: `${P_SRC} パターン3 最終形態（ツ級e×2 の6隻）/ en: クリア後は5隻編成に戻る` },
      ],
    }, {
      B: { n: 126, win: '2024-12-01~2026-11-30 gauge 2', w: { 0: 35.7, 1: 33.3, 2: 31 }, fw: { 0: [64, 36], 1: [60, 40], 2: [64, 36] } },
      C: { n: 1821, win: '2026-06-01~11-30 gauge 2', w: { 0: 27.2, 1: 29.3, 2: 43.4 }, fw: { 0: [65, 35], 1: [58, 42], 2: [70, 30] }, wp: prePost([30.9, 33.3, 35.8]), note: '磨血期 n=1604（P1 30.9 / P2 33.3 / P3 35.8，破图后按磨血期份额（假定；KCNav 7-3 无 cleared=1 记录）?），最終形態 P3 217/217（Wave 33e）' },
      D: { n: 1350, win: '2026-06-01~11-30 gauge 2', w: { 0: 24.7, 1: 29, 2: 46.3 }, fw: { 0: [66, 34], 1: [53, 47], 2: [61, 39] }, wp: prePost([28.7, 33.6, 37.7]), note: '磨血期 n=1163（P1 28.7 / P2 33.6 / P3 37.7，破图后按磨血期份额（假定；KCNav 7-3 无 cleared=1 记录）?），最終形態 P3 187/187（Wave 33e）' },
      E: { n: 308, win: '2026-06-01~11-30 gauge 2', w: { 0: 43.8, 1: 56.2 }, fw: { 0: [59, 41], 1: [72, 28] } },
      J: { n: 318, win: '2026-06-01~11-30 gauge 2', w: { 0: 26.1, 1: 31.1, 2: 42.8 }, fw: { 0: [55, 45], 1: [46, 54], 2: [54, 46] }, wp: prePost([31.6, 37.6, 30.8]), note: '磨血期 n=263（P1 31.6 / P2 37.6 / P3 30.8，破图后按磨血期份额（假定；KCNav 7-3 无 cleared=1 记录）?），最終形態 P3 55/55（Wave 33e）' },
      M: { n: 702, win: '2024-12-01~2026-11-30 gauge 2', w: { 0: 26.9, 1: 30.5, 2: 42.6 }, fw: { 0: [66, 34], 1: [62, 38], 2: [56, 44] }, wp: prePost([30.8, 34.9, 34.3]), note: '磨血期 n=613（P1 30.8 / P2 34.9 / P3 34.3，破图后按磨血期份额（假定；KCNav 7-3 无 cleared=1 记录）?），最終形態 P3 89/89（Wave 33e）' },
      P: { n: 1381, win: '2026-06-01~11-30 gauge 2', w: { 0: 33.8, 1: 52.4, 2: 13.8 }, fw: { 0: [66, 34], 1: [63, 37], 2: [67, 33] }, note: '非最终形态 P1:P2 = 39.2:60.8' },
    }),
  },
  resourceGains: {
    '7-3-2': {
      // ww H 燃料+30～50 (5刻み), en 30~50 -> midpoint 40; ww 「ドラム缶(+2) 大発系(+3)」 per item (*3: 11連隊 excluded; no cap given)
      H: { fuel: 40, perDrum: { fuel: 2 }, perDaihatsu: { fuel: 3 }, daihatsuIds: LANDING_CRAFT_RESOURCE_IDS },
      // ww O ボーキサイト+40?～50? (5刻み?) -> midpoint 45 "?"; en 40~60 (50). ww wins. ww ドラム缶(+2) 大発系(+3) (*6 idem);
      // en Resource_Node agrees (footnote: "Bug: 7-3's bauxite node has gains like the other resources", i.e. not +1.5 / +2)
      O: { bauxite: 45, perDrum: { bauxite: 2 }, perDaihatsu: { bauxite: 3 }, daihatsuIds: LANDING_CRAFT_RESOURCE_IDS },
    },
  },
  poiCells: {},
  routeShipGroups: {},
  defs: [
    {
      id: '7-3-1', name: '7-3-1 槟榔屿海域 (P1)', targetAirAS: 0, targetAirASPlus: 0, losCn: 0, losReq: 0, losTarget: 'route',
      isEO: false, hasPhases: true, gauge: { kills: 3, clearRank: null }, // flagship-sink gauge (ww)
      routeShips: ROUTE_SHIPS_1,
      // ww / zh have n <= 3 and n <= 2 branches (CA+DD2, 重巡+駆逐1 -> ACE); the boss route itself is 4~5 ships.
      minFleetSize: 3,
      nodeOverrides: {
        ...SHARED_OVERRIDES,
        E: { type: 'boss' },
        ...Object.fromEntries(GAUGE2_ONLY.map((k) => [k, {
          ...(SHARED_OVERRIDES[k] || {}),
          ...(k === 'P' ? { type: 'battle' } : {}),
          isDeadEnd: true,
          unreachable: true, // not present before gauge 1 is destroyed; route731 never returns it
        }])),
      },
      mapWarnings: ['7-3 破图后（post）道中 C/D 按磨血期出现率模拟（KCNav 无破图后记录，假定 ?）'],
      route: route731,
    },
    {
      id: '7-3-2', name: '7-3-2 槟榔屿海域 (P2)', targetAirAS: 0, targetAirASPlus: 0, losCn: 0, losReq: 0, losTarget: 'route',
      isEO: false, hasPhases: true, gauge: { kills: 4, clearRank: null }, // flagship-sink gauge (ww)
      routeShips: ROUTE_SHIPS_2,
      // design_D E10 / D1: 3 (the mapspec suggested 4 for gauge 2; n<=3 fleets only reach the E dead end here, but the
      // global optimizer simply finds nothing better among them)
      minFleetSize: 3,
      nodeOverrides: {
        ...SHARED_OVERRIDES,
        // gauge-1 boss already destroyed: still reachable (C -> E for n <= 4, e.g. 羽黒 + DD3), a terminal non-gauge battle
        E: { type: 'battle', isDeadEnd: true },
        J: { type: 'battle' }, // pure-sub ASW node (engine isPureSub: 8% fuel / 0 ammo = ww 備考)
        P: { type: 'boss' },
      },
      mapWarnings: ['7-3 破图后（post）道中 C/D/J/M 按磨血期出现率模拟（KCNav 无破图后记录，假定 ?）'],
      route: route732,
    },
  ],
};
