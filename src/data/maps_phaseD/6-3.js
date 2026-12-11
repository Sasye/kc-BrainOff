'use strict';

// Wave 33: 6-3 グアノ環礁沖海域 / 古阿诺环礁海域 (K作戦 = 航空偵察). Normal map, boss J, gauge = boss flagship sunk 4 times (1/4 per
// kill; ww 「4回撃沈で海域クリア」, en "flagship must be sunk 4 times", zh 「每次击破BOSS减少1/4」). None of the three wikis
// mentions a monthly reset (not an EO map) -> treated like 6-4 as a one-time gauge ("?"; informational only).
// Sources (fetched 2026-12-01):
//   ww = https://wikiwiki.jp/kancolle/%E4%B8%AD%E9%83%A8%E6%B5%B7%E5%9F%9F/6-3 (Last-modified 2026-11-11 21:09:10; ルート分岐法則
//        更新日 2019/10/12) -- primary
//   en = https://en.kancollewiki.net/World_6/6-3 (restrictions, E rule, H LoS, recon formula)
//   zh = https://zh.kcwiki.cn/wiki/中部海域/6-3 (oldid 187640, 2026-08-18; data/kcwiki_maps/6-3.html = comp idx order; routing
//        by NGA 梦美 pid=330616602)
//   KCNav = tsunkit.net routing API (Wave 33b, 2026-12-01; 12 responses saved by the user + 34 via the rate-limited client;
//        summaries in data/kcnav/6-3.json): enemycomps 2024-12-01~2026-11-30 per node / HQ band / gauge phase, E edge comps
//        (edges 6,7: 17 rows = 341526 = nodesummary runs of E>F + E>G, complete), H LoS (edges 9,10, HQ 120 only, 2020-04~2026-11).
//        nodesummary 2024-12-01~2026-11-30: 367048 sorties; A>B 2113 / A>C 364718 (0.6 % choose B); E>F 14490 / E>G 327036;
//        H>I 52 / H>J 335831. No poi logs for 6-3.
// Edges (ww / en / zh 「A-C-E-G-H-J」 / 「EFH」): START>A, A>B|C (能動分岐), B>D, C>E, D>E, E>F|G, F>H, G>H, H>I|J.
// Node types: A empty choice (北 B-D = two battles, 南 C = one sub battle); B 泊地哨戒線 (sub OR light surface patterns), C pure sub,
//   D / E / F surface battles, G / H 航空偵察 (no battle; modelled as resource nodes WITHOUT a yield, see below), I empty dead end
//   (ww 「敵影を見ず。本作戦完遂失敗。」; not in the zh parse -> added), J boss (留守泊地旗艦艦隊, 単縦 only). No enemy aircraft anywhere
//   (all comps air 0; zh 「道中与boss没有制空」), no maelstrom, no night-start node, no LBAS (en / ww / zh).
// Sortie restriction (ww 出撃制限 = en = zh): only 水母 (AV), 軽巡 / 練巡 (CL / CT; 雷巡 excluded, en 「CLT cannot be used here」) and
//   駆逐 (DD); at least one of each; 水母 <= 2, 軽巡+練巡 <= 3 (ww / en / zh), 駆逐 <= 4 (ww; implied by the others for 6 ships).
//   All of it is fleetLimits (Wave 33 min support): AV min 1 / max 2, CLCT (CL + CT, 雷巡 excluded; CLT max 0) min 1 / max 3, DD min 1 / max 4,
//   every other ship type max 0. routeKit.assertFleetLimits rejects a violating fleet before any sortie (400 FLEET_LIMIT, e.g.
//   「水上機母艦 ≥ 1（当前 0）」) and the optimizer prunes it; route('START') always returns A (I is only H's LoS dead end).
// Terms: sortie restriction 「軽巡+練巡」 = c.CL + c.CT (= 軽巡級 of ww's 注意 table, 雷巡 cannot sortie). The E rule says 「軽巡」 (not
//   軽巡級) and ww's 道中 section counts 練巡 apart: 「水母1軽巡1駆逐4または水母1軽巡1練巡1駆逐3ならばG固定」, 「練巡が軽巡と別で扱われる」
//   -> E uses c.CL only (ww *4: 練巡 stopped counting as 軽巡級 in routing on 2022/11/13).
// LoS: H, 分岐点係数 (Cn) 3, HQ 120 values (ww = en = zh): < 36 -> I, 36 <= x < 38 random I / J, >= 38 -> J. KCNav HQ 120 records
//   (Cn 3, n = 480560; I 88): thresholds confirmed -- highest I 37.1, no I at >= 38 (24 / 19 / 25 ... J at 38 / 39 / 40), lowest J
//   36.5 apart from two outliers at 3.2 and 33.6 (KCNav LoS noise); band 36.x J 2/8, 37.x J 15/18 (I only at 37.0~37.1). The band shape is
//   not decided by 26 records (staircase 1/3 / 2/3 and a linear ramp both fit) -> integer staircase losStair kept (J 1/3 at 36.x,
//   2/3 at 37.x; the shape KCNav confirmed on 5-4 / 5-5 / 7-4; same as 5-4 / 5-5 / 6-2; "?" for the ratio only).
//   en writes "> 38" for J; ww's 「38以上」 kept. zh adds 「司令部系数0.35，索敌>=44」 (an alternative HQ coefficient; not modelled).
//
// Disagreements:
//   B pattern 4 flagship: ww / en 軽巡ヘ級flagship (1555), zh 軽巡ホ級flagship (1554). KCNav: 148 / 148 battles with 1554, 1555
//     never at B -> zh (Wave 33 had followed ww; data decides).
//   B / D / E / F formations: zh lists 複縦 only at B P3 / P4 and the zh parse kept only the first formation everywhere; ww lists
//     梯形 / 単横 for the sub patterns and 単縦 / 複縦 (one row per formation at D / F) for the surface ones. KCNav: B P3 / P4 複縦
//     only (193 / 193 battles = zh), everything else as ww -> B P3 / P4 複縦, the rest ww; formation weights = KCNav (below).
//   E: ww 「水母1隻以下の場合: 軽巡1隻以下 かつ 駆逐3隻以上でG / 軽巡2隻以下でFマス寄り(60%)のランダム / それ以外はF」 (and 水母2 -> F);
//     zh = the same (CL >= 3 F, AV >= 2 F, CL <= 1 && DD >= 3 G, else 60 % F); en 「AV+CL >= 4 or AV >= 2 -> F」 is equivalent
//     under the sortie restriction. All agree on the rule; only ww is explicit that 練巡 is not a 軽巡 here (zh's 「CL系」 legend
//     includes CT, but zh also recommends 1水母1轻巡1练巡3驱逐 as a G 带路 fleet = ww) -> CL only.
//     KCNav replay (E edges 6,7, all 14 fleet comps, 341526 runs): 0 mismatches. AV1 CL1 DD4 285041 -> G 100 %, CT AV CL DD3 39078
//     -> G 100 % (練巡 not a 軽巡 here: confirmed), AV2 / CL3 fleets -> F 100 %, random class 4231 / 7096 = 59.6 % F (AV CL2 DD3
//     4195 / 7046 = 59.5 %) -> ww 60 / 40 confirmed. ww comment 2025-05-25 「駆逐2だとＦ固定」 refuted: fleets with 2 DD went F 36 /
//     G 14 (CT AV CL2 DD2 33 / 11, AV CL2 DD2 1 / 2, AV CL DD2 0 / 1, CT AV CL DD2 2 / 0); 72 % F is 1.7 sigma from 60 % -> not adopted.
//   Boss rates: ww publishes post-clear rates only (P1:P2:P3:P4:P5 = 約6:7:11:15:61, P6 最終形態 never after clear; zh 「通关之后敌方
//     阵容会以随机的形式出现，并且不会出现斩杀阵容」) and no HQ notes. KCNav J: post-clear (cleared=1, n=55113) 7.0 / 8.1 / 10.1 /
//     14.9 / 59.9 % (= ww within 1 point; HQ <= 119 n=3552 and HQ 120 n=51561 identical) -> KCNav. Before the final kill
//     (cleared=0&minGaugeLevel=2, n=557) the pool depends on HQ (not on the kill count: levels 4 / 3 / 2 n=196 / 195 / 166 alike):
//     HQ <= 110 (n=442; <= 100 n=21 only P1 / P2) P1 14.9 / P2 15.4 / P3 45.5 / P4 24.0 / P5 0.2 %, HQ >= 111 (n=115; 111~119 n=107,
//     120 n=8 = P4 6 / P5 2) P1 5.2 / P2 3.5 / P3 23.5 / P4 48.7 / P5 19.1 % -> weightByHq bands (HQ 120 has too few pre-clear records
//     to stand alone: shares the 111~119 band, "?"). Final kill = P6 only (KCNav 305 / 305; ww 「最終形態は旗艦が駆逐棲姫になり」,
//     zh 「斩杀时旗舰会变成驱逐栖姬」).
//   Non-boss comp rates (no wiki rates; ww C 「梯形陣の出現率は単横陣の2~3倍ほど」 only): KCNav shares; C / E / F depend on HQ (the
//     weaker / 複縦 rows are more frequent at low HQ) -> weightByHq bands where every band has n >= 25 (C / E: <= 100, 101~110,
//     111~119, 120; F: <= 110, 111~119, 120); B / D: HQ <= 119 n = 101 / 100 shows no significant difference -> one weight.
//     Formation weights per comp: B / D from all records (fw); C / E / F per HQ band (formationWeightsByHq, Wave 33b engine field;
//     fw = the HQ 120 values as the fallback): low HQ sees more 複縦 / 単横 (E HQ <= 100 複縦 54 / 55, 101~110 35~45 %, HQ 120
//     11~28 %); bands as the comp weights except C (<= 100 has < 25 battles per comp -> merged into <= 110); a comp with < 25 battles
//     in a band uses the band's pooled split (E P3 at HQ <= 100: 2 battles -> pooled 2:98).
//     Phase (cleared flag) differences at C / E / F follow the HQ mix of the phases (pre-clear players are mostly HQ <= 119).
//   Kills left (Wave 33e, data/kcnav/6-3.json enemycompsGaugeLevel, 12 queries; boss J per level from Wave 33b): the gauge-reduction
//     phase per single level (cleared=0&minGaugeLevel=k&maxGaugeLevel=k, k = 4 / 3 / 2; the levels add up exactly to the pooled pre
//     query) at J (n=196 / 195 / 166), C (269 / 268 / 228), E (253 / 248 / 214), F (84 / 85 / 73); B / D skipped (41 / 40 pre-clear
//     battles). Adjacent levels merge while every comp has |z| < 3, the most similar pair first: J max |z| 2.2, C 1.1, F 2.3; E P2
//     (zh idx 1) is 39.1 % at 3 left vs 25.7 % at 2 left (|z| 3.06 pairwise), but 4 and 3 merge first (max |z| 1.3) and 4~3 vs 2
//     stays below 3 (|z| 2.76) -> one range everywhere, no weightByGaugeLeft (--gauge-left draws the default pools). The HQ bands
//     (C / E / F, boss pre <= 110 / >= 111) stay: the level pools are alike, so the HQ differences cannot come from the level mix.
// 航空偵察 G / H (ww / en / zh): recon score = Σ 水偵・水爆 LoS × √√(planes) + Σ 大型飛行艇 LoS; G succeeds from 12, H from 16
//   (great success from 1.6~2.2 × that); the reward (one of ammo 50~200 / bauxite 30~150 / 開発資材 1~4) is paid only when the boss
//   is won with rank B or better. The engine cannot make a node yield depend on a score and the boss rank -> no yield is modelled
//   (mapWarnings; missing feature reported). B: ww 「Bマスも敵編成が水上・潜水に関わらず消費が対潜戦マスと同じ」, en "B is treated as a Submarine node" -> node flag
//   subCost (engine Wave 33): fuel 8 % / ammo 0 after B whatever the comp (surface patterns P3 / P4 included).

const { fleetCounts, prob, routeCtx } = require('../routeKit');
const { withKcnav } = require('./_kcnav');

// Two-way random LoS band without a wiki ratio (coordinator rule, shared shape with 5-4 / 5-5 / 6-2): integer staircase
const losStair = (los, lo, hi) => (los >= hi ? 1 : los < lo ? 0 : (Math.floor(los) - lo + 1) / (hi - lo + 1));

const SRC_WW = 'https://wikiwiki.jp/kancolle/%E4%B8%AD%E9%83%A8%E6%B5%B7%E5%9F%9F/6-3';
const SRC_EN = 'https://en.kancollewiki.net/World_6/6-3';
const SRC_ZH = 'https://zh.kcwiki.cn/wiki/中部海域/6-3 (oldid 187640)';

// A: 能動分岐 (ww 「艦隊の針路を選択できます」, en "Choice node", zh 「能動分岐」). South C (one sub battle) is the zh-recommended
// default; the optimizer may flip it (B = sub / light surface + D, one more battle).
const CHOICES = { A: { options: ['B', 'C'], default: 'C', optimize: true } };

function route(cur, fleet, hq, calcLoS, ctx) {
  const c = fleetCounts(fleet);
  const v = routeCtx(ctx, CHOICES);
  // Optimizer hint, no routing effect: 練巡 are legal 6-3 ships (fleetLimits CLCT) although no branch counts them (E uses c.CL
  // only), and the global optimizer keeps an aux stype (CT) in its candidate pool only when the router source names it.
  void c.CT;
  switch (cur) {
    case 'START': return 'A'; // sortie restriction = fleetLimits (checked by the engine before routing)
    case 'A': return v.choice('A');
    case 'B': return 'D';
    case 'C': return 'E';
    case 'D': return 'E';
    case 'E':
      // ww: 水母2 -> F; 水母1隻以下: 軽巡1隻以下 かつ 駆逐3隻以上でG, 軽巡2隻以下で F 寄り(60%)のランダム, それ以外(軽巡3) F
      if (c.AV >= 2) return 'F';
      // 「軽巡」 here = CL only: ww 道中 「水母1軽巡1駆逐4または水母1軽巡1練巡1駆逐3ならばG固定」 / 「練巡が軽巡と別で扱われる」
      if (c.CL <= 1 && c.DD >= 3) return 'G';
      // KCNav: 4231 / 7096 = 59.6 % F for this class (0 replay mismatches over 14 fleet comps)
      if (c.CL <= 2) return prob(0.6, 'F', 'G');
      // (ww comment 2025-05-25 「駆逐2だとＦ固定」: refuted by KCNav, 2-DD fleets went G 14 / 50 times -> table followed)
      return 'F';
    case 'F': return 'H';
    case 'G': return 'H';
    case 'H': {
      // ww 分岐点係数3 (HQ 120): 36未満でI / 36以上38未満でランダム / 38以上でJ (KCNav HQ 120 confirms 36 / 38); the random band
      // has no ratio -> losStair 1/3 / 2/3 (KCNav 36.x 2/8, 37.x 15/18: consistent, too few to fix the shape; ratio "?")
      const los = calcLoS(fleet, hq, 3);
      if (los >= 38) return 'J';
      if (los >= 36) return prob(losStair(los, 36, 38), 'J', 'I');
      return 'I';
    }
    default: return null; // I = dead end, J = boss
  }
}

const S = (node, what) => `${SRC_WW} ${node}マス ${what}`;
const PP = ['pre', 'post'];
// Boss J (zh idx -> ww pattern): 0 = P2, 1 = P3 (ハ級), 2 = P4 (ニ級), 3 = P1 (ヘ級fs), 4 = P5 (タ級fs×2), 5 = P6 最終形態 (駆逐棲姫(B)).
// Weights: KCNav weightByHq (below): band weight = post-clear share, band weightByPhase.pre = pre-clear share of that HQ band.
const WW_POST = { 0: 7, 1: 11, 2: 15, 3: 6, 4: 61 };
const bossRule = (idx, p) => ({
  idx, phases: PP,
  source: S('J', `パターン${p}（単縦）；クリア後 ww「パターン1:2:3:4:5 = 約6:7:11:15:61」(${WW_POST[idx]})；ゲージ破壊前は ww に出現率なし`),
});

// KCNav enemycomps 2024-12-01~2026-11-30 (data/kcnav/6-3.json). Shares in zh idx order. wh bands [maxHq, share] (C / E / F);
// fw = formation shares parallel to the comp's formations (B / C: [梯形, 単横]; D / E / F: [単縦, 複縦]); fwh = the same per HQ band.
const WIN = '2024-12-01~2026-11-30';
const KCNAV = {
  B: { n: 1223, win: WIN, w: { 0: 75, 1: 9.2, 2: 12.1, 3: 3.7 }, fw: { 0: [67, 33], 1: [62, 38] },
    note: 'HQ<=119 n=101（75.2/7.9/14.9/2.0，与 HQ120 无显著差 -> 不分段）；P3/P4 只出複縦 193/193；P4 旗舰 1554（148/148）' },
  C: { n: 156437, win: WIN, w: { 0: 34.6, 1: 17.9, 2: 47.5 }, fw: { 0: [73, 27], 1: [65, 35], 2: [79, 21] },
    wh: { 0: [[100, 31.7], [110, 40.6], [119, 42], [120, 34.3]], 1: [[100, 45], [110, 27.8], [119, 22.7], [120, 17.6]], 2: [[100, 23.3], [110, 31.6], [119, 35.3], [120, 48.1]] },
    fwh: { 0: [[110, [55, 45]], [119, [72, 28]], [120, [73, 27]]], 1: [[110, [57, 43]], [119, [65, 35]], [120, [65, 35]]], 2: [[110, [67, 33]], [119, [64, 36]], [120, [79, 21]]] },
    note: 'HQ 分段样本 ≤100 n=60 / 101~110 n=2136 / 111~119 n=4671 / 120 n=149570；阵型按 HQ 分段 ≤110（≤100 每编成 n<25，并入）/ 111~119 / 120（HQ120 梯形 = 单横的 1.9~3.8 倍，ww 2~3 倍）' },
  D: { n: 1218, win: WIN, w: { 0: 19, 1: 7.4, 2: 73.6 }, fw: { 0: [73, 27], 1: [41, 59], 2: [66, 34] },
    note: 'HQ<=119 n=100（20/12/68，与 HQ120 无显著差 -> 不分段）' },
  E: { n: 151647, win: WIN, w: { 0: 21.5, 1: 32.1, 2: 46.4 }, fw: { 0: [89, 11], 1: [79, 21], 2: [72, 28] },
    wh: { 0: [[100, 49.1], [110, 33.1], [119, 28.1], [120, 21.1]], 1: [[100, 47.3], [110, 33.6], [119, 32.7], [120, 32.1]], 2: [[100, 3.6], [110, 33.3], [119, 39.3], [120, 46.8]] },
    fwh: { 0: [[100, [4, 96]], [110, [65, 35]], [119, [83, 17]], [120, [89, 11]]], 1: [[100, [0, 100]], [110, [60, 40]], [119, [66, 34]], [120, [79, 21]]], 2: [[100, [2, 98]], [110, [55, 45]], [119, [67, 33]], [120, [72, 28]]] },
    note: 'HQ 分段样本 ≤100 n=55 / 101~110 n=1983 / 111~119 n=4460 / 120 n=145149；阵型按 HQ 分段（≤100 複縦 54/55；P3 ≤100 只有 2 场，用该段合计 2:98）' },
  F: { n: 10646, win: WIN, w: { 0: 8.6, 1: 27, 2: 64.4 }, fw: { 0: [47, 53], 1: [69, 31], 2: [66, 34] },
    wh: { 0: [[110, 18.6], [119, 13.4], [120, 7.2]], 1: [[110, 48.2], [119, 39.7], [120, 23.6]], 2: [[110, 33.2], [119, 46.9], [120, 69.2]] },
    fwh: { 0: [[110, [45, 55]], [119, [55, 45]], [120, [47, 53]]], 1: [[110, [56, 44]], [119, [67, 33]], [120, [69, 31]]], 2: [[110, [44, 56]], [119, [59, 41]], [120, [66, 34]]] },
    note: 'HQ 分段样本 ≤110 n=629（≤100 n=2）/ 111~119 n=1274 / 120 n=8743；阵型按同样的 HQ 分段' },
  J: {
    n: 55975, win: `${WIN} cleared 标记`,
    wh: {
      0: [[110, 8.1, { pre: 15.4 }], [120, 8.1, { pre: 3.5 }]],
      1: [[110, 10.1, { pre: 45.5 }], [120, 10.1, { pre: 23.5 }]],
      2: [[110, 14.9, { pre: 24 }], [120, 14.9, { pre: 48.7 }]],
      3: [[110, 7, { pre: 14.9 }], [120, 7, { pre: 5.2 }]],
      4: [[110, 59.9, { pre: 0.2 }], [120, 59.9, { pre: 19.1 }]],
    },
    note: '通关后 cleared=1 n=55113（HQ≤119 n=3552 与 HQ120 n=51561 相同；ww 6:7:11:15:61 吻合）；击破前 cleared=0&minGaugeLevel=2 n=557：HQ≤110 n=442（≤100 n=21）/ ≥111 n=115（111~119 n=107 + 120 n=8，HQ120 样本不足与 111~119 合并 ?）；与剩余击沉数无关（4/3/2 次 n=196/195/166）' },
};

module.exports = {
  baseMapId: '6-3',
  maelstrom: {},
  extraComps: {},
  compRules: {
    '6-3': withKcnav({
      // B 泊地哨戒線 (zh idx 0 = ww P2, 1 = P1, 2 = P4, 3 = P3)
      B: [
        { idx: 0, setFormations: [4, 5], source: S('B', 'パターン2（カ級e + カ級×4；梯形/単横）') },
        { idx: 1, setFormations: [4, 5], source: S('B', 'パターン1（カ級e + カ級×3；梯形/単横）') },
        { idx: 2, setFormations: [2], source: `${S('B', 'パターン4 ロ級後期型×2 + 軽巡ヘ級flagship 1555（単縦/複縦）')}；${SRC_EN} 同（He-Class flagship）；${SRC_ZH} 軽巡ホ級flagship 1554・複縦 -> KCNav（1554 148/148 场、複縦のみ）で zh を採用` },
        { idx: 3, setFormations: [2], source: `${S('B', 'パターン3（ロ級後期型×3；単縦/複縦）')}；zh 仅複縦 -> KCNav 複縦のみ（45/45 场）で zh を採用` },
      ],
      // C 深海潜水艦隊: ww 「梯形陣の出現率は単横陣の2~3倍ほど」 (KCNav HQ 120: 1.9~3.8 x per comp -> KCNav fw)
      C: [0, 1, 2].map((idx) => ({ idx, setFormations: [4, 5], source: S('C', `パターン${[2, 1, 3][idx]}（梯形/単横；「梯形陣の出現率は単横陣の2~3倍ほど」）`) })),
      // D 深海ピケット艦隊: ww 6 rows = 3 ship sets x (複縦, 単縦) (zh idx 0 = P3/P4, 1 = P1/P2, 2 = P5/P6)
      D: [0, 1, 2].map((idx) => ({ idx, setFormations: [1, 2], source: S('D', `パターン${['3/4', '1/2', '5/6'][idx]}（同一編成の単縦/複縦 2 行）`) })),
      E: [0, 1, 2].map((idx) => ({ idx, setFormations: [1, 2], source: S('E', `パターン${idx + 1}（単縦/複縦）`) })),
      // F 深海中部水上打撃群: ww 6 rows = 3 ship sets x (複縦, 単縦)
      F: [0, 1, 2].map((idx) => ({ idx, setFormations: [1, 2], source: S('F', `パターン${['1/2', '3/4', '5/6'][idx]}（同一編成の複縦/単縦 2 行）`) })),
      J: [
        bossRule(0, 2),
        bossRule(1, 3),
        bossRule(2, 4),
        bossRule(3, 1),
        bossRule(4, 5),
        { idx: 5, phases: ['final'], weight: 1, source: S('J', 'パターン6 最終形態（駆逐棲姫(B) 1598 旗艦、タ級fs×2）；最終形態 = 撃破時のみ、クリア後は出現しない（ww / zh）') + `；${SRC_ZH}「斩杀时旗舰会变成驱逐栖姬」；KCNav 最終形態 305/305 场` },
      ],
    }, KCNAV),
  },
  resourceGains: {}, // G / H 航空偵察: reward conditional on recon score + boss rank B+ -> not modelled (mapWarnings)
  poiCells: {},
  routeShipGroups: {},
  defs: [
    {
      id: '6-3', name: '6-3 古阿诺环礁海域',
      targetAirAS: 0, targetAirASPlus: 0, // no enemy aircraft on any node (all comps air 0; zh 「道中与boss没有制空」)
      losCn: 3,
      losReq: 38, // H: >= 38 (Cn 3, HQ 120) -> J for sure (ww / en / zh); the only boss route goes through H
      routeLosSaturation: { below: 36, atLeast: 38 }, // H 36~38. Wave 67: LoS < below / >= atLeast route alike (census sharing; verify_wave67_census.js)
      losTarget: 'route',
      isEO: false, hasPhases: true, gauge: { kills: 4, clearRank: null }, // flagship sunk 4 times (ww / en / zh); one-time ?
      choices: CHOICES,
      fleetLimits: [
        { key: 'AV', min: 1, max: 2, label: '水上機母艦', source: `${SRC_WW} 出撃制限「水母・軽巡(練巡)・駆逐を各1隻以上」「水母2隻まで」（en: at least 1 AV, max 2 AV；zh 水母至少一艘、不超过2艘）` },
        { key: 'CLCT', min: 1, max: 3, label: '軽巡+練巡', source: `${SRC_WW} 出撃制限「軽巡(練巡)1隻以上」「軽巡+練巡3隻まで」（en: at least 1 CL/CT, max 3；zh 轻巡(含练巡)至少一艘、不超过3艘；雷巡は含まず、別項で 0）` },
        { key: 'DD', min: 1, max: 4, label: '駆逐艦', source: `${SRC_WW} 出撃制限「駆逐1隻以上」「駆逐4隻まで」（en / zh: at least 1 DD；上限 en / zh 未写，由其余条件可推出）` },
        { key: 'CLT', max: 0, label: '雷巡', source: `${SRC_EN} 「CLT cannot be used here」；ww / zh 「雷巡不可」` },
        ...[['BBAll', '戦艦級'], ['CVAll', '空母系'], ['CAAll', '重巡級'], ['SSAll', '潜水艦'], ['DE', '海防艦'], ['AO', '補給艦'], ['LHA', '揚陸艦'], ['AS', '潜水母艦'], ['AR', '工作艦']]
          .map(([key, label]) => ({ key, max: 0, label, source: `${SRC_WW} 出撃制限「水母・軽巡・練巡・駆逐のみ出撃可能」（en: Only AVs, CLs, CTs, and DDs；zh 只可使用水母，轻巡(含练巡，不含雷巡)，驱逐）` })),
      ],
      nodeOverrides: {
        A: { type: 'empty', activeBranch: ['B', 'C'] },
        B: { subCost: true }, // ww 「Bマスも敵編成が水上・潜水に関わらず消費が対潜戦マスと同じ」 / en "treated as a Submarine node"
        G: { type: 'resource', detail: 'G 航空偵察（偵察値 12 以上で成功；ボス B 勝利以上で 弾薬 / ボーキ / 開発資材 のいずれか，ww；本模拟不计收益）' },
        H: { type: 'resource', detail: 'H 航空偵察（偵察値 16 以上で成功；ボス B 勝利以上で 弾薬 / ボーキ / 開発資材 のいずれか，ww；本模拟不计收益）' },
        I: { type: 'empty', isDeadEnd: true, detail: 'I 敵影を見ず。本作戦完遂失敗（H 索敵不足）' },
        J: { type: 'boss' },
      },
      mapWarnings: [
        '6-3 出击限制：只可编入水母/轻巡/练巡/驱逐，且水母 1~2、轻巡+练巡 1~3、驱逐 1~4（ww/en/zh）；不满足的编成在出击检查时即被拒绝（FLEET_LIMIT），寻优也会排除。',
        '6-3 航空侦察点 G/H 的资源奖励未模拟（需侦察值达标且 Boss B 胜以上才发放，ww）；资源收益偏低。',
        '6-3 H 点索敌（分歧点系数 3，HQ120）36/38 经 KCNav 确认；36~38 随机带比例按阶梯 36.x 1/3、37.x 2/3 进 J（KCNav 36.x 2/8、37.x 15/18，样本少，比例 ?）；zh 另称本图司令部系数 0.35（索敌≥44）未采用。Boss 击破前出现率按 KCNav 的 HQ 分段（≤110 / ≥111；HQ120 击破前只有 8 场，与 111~119 合并 ?）。',
      ],
      route,
    },
  ],
};
