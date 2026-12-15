'use strict';

// Phase D2 (group B): 5-2 珊瑚諸島沖 (Coral Islands).
// Sources (all cross-checked 2026-11-30 / 12-01; spec %TEMP%\kcw\roadmap\mapspec\5-2.md):
//   ww = https://wikiwiki.jp/kancolle/%E5%8D%97%E6%96%B9%E6%B5%B7%E5%9F%9F/5-2 (ルート分岐法則更新日 2026/01/28) — primary
//   en = https://en.kancollewiki.net/World_5/5-2 (oldid 194463)
//   zh = https://zh.kcwiki.cn/wiki/5-2 (oldid 183300; routing copied from NGA 梦美, gives the start -> A percentages)
//   KCNav tsunkit.net/api/routing/maps/5-2 (saved by the mapspec author): edge list only (no counts), confirms I->O, J->L, A->B.
// Edges: START->A|B, A->B, B->C, C->D|E, D->F|G, E->F, F->H|I|O, G->J|L, J->L, L->K|M|N, M->K, K->O, I->O.
// Node types: A whirlpool (fuel), B empty, C air raid (zh does not colour it -> override), D/E/F/K battle, G resource (ammo),
// H empty dead end (LoS fail), I aerial battle (航空戦 -> override; NOT a dead end: KCNav I->O), J resource (bauxite),
// L air raid, M strong whirlpool (fuel), N empty dead end (unreachable in the simulator, see L), O boss (day battle).
// Terms (ww): 戦艦級 = BBAll, 空母系 = CVAll, 正規空母 = CVBig, 重巡級 = CAAll, 重巡 = CA only, 軽巡 = CL, 練巡 = CT,
// 駆逐 = DD (DE never counts: ww comments 2024-06 / 2025-07 / 2026-01), 補給艦 = AO, "N隻" = exactly N. ww: 翔鶴 / 瑞鶴 / 祥鳳 /
// 夕張 remodel state does not matter (E3 groups match by masterId over the remodel chain).
// Data policy (Phase D review, coordinator): (1) where ww gives no number but zh / en does, that number is used (source noted);
// (2) a rule only in en and/or zh that contradicts ww's table, without KCNav support, is not used (kept as a comment);
// (3) where ww is ambiguous and zh is explicit, zh is followed (noted). START keeps zh's percentages (ww gives none).

const { fleetCounts, prob, LANDING_CRAFT_RESOURCE_IDS } = require('../routeKit');
const { withKcnav } = require('./_kcnav');

const SRC_WW = 'https://wikiwiki.jp/kancolle/%E5%8D%97%E6%96%B9%E6%B5%B7%E5%9F%9F/5-2';
const SRC_ZH = 'https://zh.kcwiki.cn/wiki/5-2';

const ROUTE_SHIPS = ['祥鳳', '夕張', '翔鶴', '瑞鶴'];
// uniform choice of three (ww「ランダム」) through prob(): 1 draw, 2 when the first misses
const pick3 = (a, b, c) => prob(1 / 3, a, null) || prob(0.5, b, c);

function route(cur, fleet, hq, calcLoS) {
  const c = fleetCounts(fleet);
  switch (cur) {
    case 'START': {
      // KCNav 2026-01-28~11-30: single SS 35.0% A (n=31100) = zh.
      // ww: every line is「ランダム」 without a ratio, in this order; the percentages are zh (NGA 梦美):
      // (BB系+CV系)=5 65% / =6 80% A; CV+CVB>=3 50%; SS 1-2 35%, 3 55%, 4-6 70% A. ww BB>=4 and zh「一定概率」-> 50% (uniform).
      // zh checks the SS line first; ww order kept (ww wins). A is a whirlpool that rejoins B, so this only costs fuel.
      const bc = c.BBAll + c.CVAll;
      if (bc >= 5) return prob(bc >= 6 ? 0.80 : 0.65, 'A', 'B');
      if (c.BBAll >= 4) return prob(0.5, 'A', 'B');
      if (c.CVBig >= 3) return prob(0.5, 'A', 'B');
      if (c.SSAll >= 1) return prob(c.SSAll >= 4 ? 0.70 : c.SSAll === 3 ? 0.55 : 0.35, 'A', 'B');
      return 'B';
    }
    case 'A': return 'B';
    case 'B': return 'C';
    case 'C':
      // ww 2026/01/28 table, line by line (first match wins)
      if (c.CVAll === 2 && c.CAAll === 2 && c.DD === 2) return 'D';                 // speed irrelevant (ww comment 2023-05-09)
      if (c.has('夕張') && c.CVL + c.CAAll + c.DD + c.AO === 5) return 'D';
      if (c.has('祥鳳') && c.CAAll + c.CL + c.CT + c.DD + c.AO === 5) return 'D';
      if (!c.fast) return 'E';
      if (c.has('翔鶴') && c.has('瑞鶴') && c.DD >= 2) return 'D';
      // ww/en: 戦艦級 or 正規空母 -> E (zh's "DD>=2 & CA系>=2 -> D" for a 1-CV fleet is not used). CLT: ww silent (falls to the CVL
      // rules), en/zh force E — ww wins (open question).
      if (c.BBAll >= 1 || c.CVBig >= 1) return 'E';
      if (c.CVL === 2 && c.DD >= 2) return 'D';
      if (c.CVL === 1 && c.CAAll >= 1 && c.DD >= 2) return 'D';
      return 'E';
    case 'D': {
      // ww (rewritten 2026-01 after an in-game check; en's "夕張 + AO1 + (CA+DD)4 -> G" predicts G for 野埼 + 夕張改二特 + 3DD + CA,
      // which went D -> F in game, ww comment 2026-01-14). 「他4隻 / 他5隻」 = a 6-ship fleet whose other ships are exactly these.
      // With BOTH ships ww is ambiguous (its literal reading would fall through to the 祥鳳 line with 夕張 as the 軽巡); zh is
      // explicit: 「包含祥凤 且 包含夕张 … 其余去F」 -> a failed first line goes to F (data policy 3).
      const sho = c.has('祥鳳');
      const yub = c.has('夕張');
      if (sho && yub) return (c.n === 6 && c.DD === 2 && (c.CA === 2 || c.AO === 2)) ? 'G' : 'F';
      if (sho && c.n === 6 && ((c.DD === 3 && c.CA === 1 && (c.CL === 1 || c.AO === 1)) || (c.DD === 3 && c.AO === 2))) return 'G';
      if (yub && c.n === 6 && (c.DD === 5 || (c.DD === 4 && c.AO === 1) || (c.DD === 3 && c.AO === 2)
        || (c.DD === 2 && c.AO === 2 && c.CA === 1) || (c.DD === 2 && c.AO === 1 && c.CA === 2))) return 'G';
      return 'F';
    }
    case 'E': return 'F';
    case 'F': {
      // LoS Cn 2 at HQ120 values. ww: <63? H; 63?..70 rule list without ratios; >=70 rules. en: pass at 71.
      // KCNav 2026-01-28~11-30, HQ 120 only (n=39120): 0/98 pass at 60-62, 14 / 13 / 37 / 60 / 65 / 73 / 89% at 63 ... 69,
      // 219/219 at 70.x; ML fit of a linear band = 63-70 exactly -> ww confirmed (en 71 rejected), linear band kept.
      // Mid band: pass probability (los-63)/7 (project convention, like 2-5 J / 7-2 I; zh「索敌越低去H概率越高」), then the >=70
      // rules. This reproduces ww's mid-band list: (BB+正規空母)>=5 -> H/I; 戦艦級>=3 or 空母系>=3 -> H/I/O; else H/O.
      const los = calcLoS(fleet, hq, 2);
      if (los < 63) return 'H';
      if (los < 70 && prob((los - 63) / 7, false, true)) return 'H';
      if (c.BBAll + c.CVBig >= 5) return 'I';                       // ww/zh 戦艦級+正規空母 (en includes CVL: ww wins)
      // ww 「Iマス寄り」 (no number), zh 「其余约75%去I」, en random -> zh's 75% (data policy 1; was the 62.5% 寄り convention)
      if (c.BBAll >= 3 || c.CVAll >= 3) return prob(0.75, 'I', 'O');
      return 'O';
    }
    case 'G': {
      // ww, every number marked「?」: both ships 55%? J, otherwise 85%? J; 祥鳳 or 夕張 flagship +5%?; 高速+ +5%?, 最速 +10%?.
      // J -> L anyway, so this only changes the bauxite income.
      let pJ = (c.has('祥鳳') && c.has('夕張')) ? 0.55 : 0.85;
      if (c.flagshipIs(['祥鳳', '夕張'])) pJ += 0.05;
      if (c.fastest) pJ += 0.10;
      else if (c.fastPlus) pJ += 0.05;
      return prob(Math.min(1, pJ), 'J', 'L');
    }
    case 'J': return 'L';
    case 'L': {
      if (!c.has('祥鳳') && !c.has('夕張')) {
        // ww branch for fleets without both ships. Unreachable in the simulator (only D -> G reaches L, and D -> G needs 祥鳳 or
        // 夕張; ww: needs them sunk on the way). Coded for completeness; N is a dead end.
        if (c.fastPlus) return prob(0.5, 'K', 'N');
        const l0 = calcLoS(fleet, hq, 2);
        if (l0 < 60) return prob(0.5, 'M', 'N');
        if (l0 < 62) return pick3('K', 'M', 'N');
        return prob(0.5, 'K', 'N');
      }
      if (c.fastPlus) return 'K';
      const los = calcLoS(fleet, hq, 2);
      if (los >= 62) return 'K';
      if (los < 60) return 'M';
      return prob((los - 60) / 2, 'K', 'M'); // ww「62未満60以上でKマス または Mマスのランダム」 (linear, project convention)
    }
    case 'M': return 'K';
    case 'K': return 'O';
    case 'I': return 'O';
    default: return null;
  }
}

module.exports = {
  baseMapId: '5-2',
  // ww 敵編成表: A うずしお（燃料）30%, cap 70. M 強うずしお（燃料）40% or 150%; cap 100 for the 150% case, the 40% case's cap is
  // 「確認不可能」 on ww -> 100 used for both (estimate, "?").
  maelstrom: {
    A: { cap: 70, rate: 0.30, strongRate: 0.30 },
    M: { cap: 100, rate: 0.40, strongRate: 1.50 },
  },
  // Appearance rates: ww publishes O only (HQ120, from KCNav); the other nodes use KCNav shares (withKcnav, n >= 100: I / K / L
  // have 25 / 4 / 8 battles since 2026-01-28 and stay equal-weight). KCNav O 2026-06-01~11-30 (n=14262) = 6.8 / 7.0 / 20.0 /
  // 19.8 / 46.4% -> ww's 7 / 7 / 20 / 20 / 46 confirmed and kept.
  compRules: {
    '5-2': withKcnav({
      // zh idx0 = ww パターン2 (リ級fs×2、ホ級fs、ロ級後期型、イ級×2) 単縦 only; zh idx2 = ww パターン1 単縦/複縦 (en agrees with ww).
      K: [
        { idx: 0, setFormations: [1], source: `${SRC_WW} Kマス パターン2 陣形「単縦」（${SRC_ZH} 作 単縦/輪形，按 ww/en 修正）` },
        { idx: 2, setFormations: [1, 2], source: `${SRC_WW} Kマス パターン1 陣形「単縦/複縦」（${SRC_ZH} 只有 複縦，按 ww/en 修正）` },
      ],
      // ww boss pattern rates (HQ120 measurements): 7 / 7 / 20 / 20 / 23 (単縦) + 23 (輪形) %. zh idx order = ww order. No HQ
      // cutoffs or gauge phases are published; the HQ120 rates are used at every HQ (same policy as 1-5 J).
      O: [
        { idx: 0, weight: 7, source: `${SRC_WW} Oマス パターン1（ヲ級改fs、ネ級×2、ツ級、ロ級後期型×2）出現率 7%（司令部Lv120 の実測値）` },
        { idx: 1, weight: 7, source: `${SRC_WW} Oマス パターン2（ヲ級改fs、ネ級elite、ネ級、ツ級）出現率 7%（司令部Lv120）` },
        { idx: 2, weight: 20, source: `${SRC_WW} Oマス パターン3（ヲ級改fs、ネ級elite×2、ツ級）出現率 20%（司令部Lv120）` },
        { idx: 3, weight: 20, source: `${SRC_WW} Oマス パターン4（ヲ級改fs、ネ級elite×2、ツ級elite）出現率 20%（司令部Lv120）` },
        { idx: 4, weight: 46, source: `${SRC_WW} Oマス パターン5（空母棲鬼、ネ級elite×2、ツ級elite）出現率 単縦 23% + 輪形 23%（司令部Lv120）` },
      ],
    }, {
      C: { n: 253615, win: '2026-06-01~11-30', w: { 0: 30, 1: 25, 2: 45 } },
      D: { n: 13420, win: '2026-06-01~11-30', w: { 0: 40.5, 1: 29.9, 2: 29.6 }, fw: { 0: [51, 49], 1: [50, 50], 2: [50, 50] } },
      E: { n: 3216, win: '2026-06-01~11-30', w: { 0: 25.2, 1: 30.2, 2: 44.7 }, fw: { 0: [38, 62], 1: [32, 68], 2: [21, 79] } },
      F: { n: 15364, win: '2026-06-01~11-30', w: { 0: 35.1, 1: 34.6, 2: 30.3 }, fw: { 0: [29, 71], 1: [29, 71], 2: [33, 67] } },
      O: { n: 14262, win: '2026-06-01~11-30', fw: { 4: [51, 49] }, note: '出现率 6.8/7.0/20.0/19.8/46.4% 与 ww 一致（保留 ww 值）' },
    }),
  },
  // ww: G 弾薬+20～50 (5刻み) -> 35 (zh 30~35); J ボーキサイト+40～80 -> 60. Drum / 大発系 bonuses not modelled.
  // Per-item bonuses (Phase D3 review): ww's per-node rows + ww 4-4 「1スロットあたり増加量」 table = en Resource_Node 「Normal
  // Resource Node Gain Modifiers」: ドラム缶 +2 / 大発系 +3 (bauxite +1.5 / +2); the bonus sum is floored (ww 「1編成合計値の
  // 小数点以下切り捨て」); no cap.
  //   ww G 「ドラム缶(+2) 大発系(+3)」; J (bauxite) 「ドラム缶(+1.5) 大発系(+2)」 (en Resource_Node: same).
  resourceGains: {
    '5-2': {
      G: { ammo: 35, perDrum: { ammo: 2 }, perDaihatsu: { ammo: 3 }, daihatsuIds: LANDING_CRAFT_RESOURCE_IDS },
      J: { bauxite: 60, perDrum: { bauxite: 1.5 }, perDaihatsu: { bauxite: 2 }, daihatsuIds: LANDING_CRAFT_RESOURCE_IDS },
    },
  },
  poiCells: {},
  routeShipGroups: {},
  defs: [
    {
      id: '5-2',
      name: '5-2 珊瑚诸岛海域',
      supportAllowed: true, // Wave 104: 南方海域 support expeditions (前衛支援 33 / 艦隊決戦支援 34)
      // boss O: ww 空母棲鬼 pattern AP 117 -> 優勢 176 / 確保 351 (en 352). Route: C / L air raid up to 252 / 504, I aerial battle
      // up to 329 / 657 (I is off the main route).
      targetAirAS: 176,
      targetAirASPlus: 351,
      losCn: 2,
      losReq: 70, // F (ww 70; en 71). L (G route) needs 62.
      losTarget: 'route', // optimizer LoS target per fleet route (losReq = strictest boss route, fallback / display)
      routeLosSaturation: { below: 60, atLeast: 70 }, // F 63~70 band, L 60~62 band. Wave 67: LoS < below / >= atLeast route alike (census sharing; verify_wave67_census.js)
      isEO: false,
      hasPhases: false,
      gauge: { kills: 4, clearRank: null }, // flagship-sink gauge (ww)
      // Wave 51 (audit20 D-2): en Line_of_Sight 「0.35 on 5-2 and 6-3」 (HQ coefficient Q), zh 5-2 F 「司令部系数0.35，索敌>=76」 / L
      // 「>=68」 (= 70 / 62 + 0.05 x 120 in 0.35 units). Not modelled (the thresholds above were fitted on HQ 120 KCNav records);
      // hint only, worded like 6-1 / 6-2 / 6-3.
      mapWarnings: [
        '5-2 低于司令部 Lv120 时：en（Line of Sight）称本图司令部系数为 0.35（zh 亦记 F 索敌≥76 / L ≥68 的 0.35 系数口径，未模拟）；若属实，按标准公式所需索敌约高 0.05×(120−司令部等级)（Lv100 约 +1），低于 Lv120 时建议留余量；F 63~70 / L 62 阈值只用 HQ120 的 KCNav 记录核对。',
      ],
      routeShips: ROUTE_SHIPS,
      nodeOverrides: {
        C: { type: 'air_raid' },                    // ww/en 空襲戦 (6% fuel / 4% ammo = engine default); zh header not coloured
        L: { type: 'air_raid' },
        I: { type: 'aerial_battle' },               // ww 航空戦 (20/20)
        H: { type: 'empty', isDeadEnd: true },      // LoS fail
        N: { type: 'empty', isDeadEnd: true },      // unreachable in the simulator (see route L)
      },
      route,
    },
  ],
};
