'use strict';

const fs = require('fs');
const path = require('path');
const RK = require('./routeKit');
const { fleetCounts, prob } = RK;

const DATA_DIR = path.join(__dirname, '../../data');
const RAW_MAP_NODES = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'map_nodes.json'), 'utf8'));
const ENEMIES = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'enemies.json'), 'utf8'));

// fleetCounts / prob moved verbatim to ./routeKit (Phase D0); fleetCounts is still re-exported below.

// Phase 2 Whirlpool (Maelstrom) per-node loss parameters
// Source: KC3Kai fud_weekly.json#maelstromLoss (MIT License), wikiwiki「北方海域」「資材」, en wiki「Maelstrom」
// Fields: cap = max per-ship loss in absolute fuel/ammo units (0 = uncapped),
//         rate = normal base loss fraction, strongRate = strong-trigger base loss fraction (1.50 on strong maelstrom nodes)
const MAELSTROM_TABLE = {
  '1-3': { H: { cap: 20, rate: 0.40, strongRate: 1.50 } },
  '2-4': { C: { cap: 30, rate: 0.30, strongRate: 0.30 } },
  '2-5': { G: { cap: 150, rate: 0.40, strongRate: 1.50 } },
  '3-2': { G: { cap: 30, rate: 0.35, strongRate: 0.35 } },
  '3-3': { C: { cap: 40, rate: 0.30, strongRate: 0.30 }, F: { cap: 40, rate: 0.40, strongRate: 1.50 } },
  '3-4': { D: { cap: 0, rate: 0.30, strongRate: 0.30 }, F: { cap: 70, rate: 0.40, strongRate: 1.50 } },
  '4-3': { E: { cap: 60, rate: 0.35, strongRate: 0.35 }, K: { cap: 80, rate: 0.45, strongRate: 0.45 } },
  '7-1': { A: { cap: 0, rate: 0.35, strongRate: 0.35 } },
  '7-2': { A: { cap: 40, rate: 0.30, strongRate: 0.30 } },
};

// Enemy composition HQ-level & gauge-phase metadata strictly verified against wikiwiki.jp/kancolle (2026-11-29).
// Rules ONLY encode explicit HQ cutoffs & gauge phases stated on wikiwiki; nodes without published cutoffs
// remain equal-weight pools with zero fabricated thresholds, unless KCNav measured them: 7-2-1 / 7-2-2 since Wave 33e, and 1-5,
// 1-6, 2-1 ~ 2-5, 3-1, 3-2 C, 3-5 since Wave 38 (HQ bands / phases / weights measured, not from wikiwiki; see KC_72 / KC_15 /
// KC_LEG / KC35 below) and the other legacy maps 1-1 ~ 1-4, 3-3, 3-4, 4-1 ~ 4-3, 7-1 since Wave 64 (KCB_LEG).
const SRC_15 = 'https://wikiwiki.jp/kancolle/%E9%8E%AE%E5%AE%88%E5%BA%9C%E6%B5%B7%E5%9F%9F/1-5';
const SRC_35 = 'https://wikiwiki.jp/kancolle/%E5%8C%97%E6%96%B9%E6%B5%B7%E5%9F%9F/3-5';
const SRC_2X = 'https://wikiwiki.jp/kancolle/%E5%8D%97%E8%A5%BF%E8%AB%B8%E5%B3%B6%E6%B5%B7%E5%9F%9F';
const SRC_35_KCWIKI = 'https://zh.kcwiki.cn/wiki/3-5';
const SRC_72 = 'https://wikiwiki.jp/kancolle/%E5%8D%97%E8%A5%BF%E6%B5%B7%E5%9F%9F/7-2';
// Wave 64: wikiwiki area page by world (鎮守府海域 / 南西諸島海域 / 北方海域 / 西方海域 / 南西海域), for the KCNav source texts of
// KCB_LEG (legSrc); the Wave 38 / 51 texts of 1-6, 3-1 and 3-2 C had named every legacy map under the 南西諸島海域 page (SRC_2X) and
// now point at their own area pages too
const WW_AREA = {
  1: '%E9%8E%AE%E5%AE%88%E5%BA%9C%E6%B5%B7%E5%9F%9F', 2: '%E5%8D%97%E8%A5%BF%E8%AB%B8%E5%B3%B6%E6%B5%B7%E5%9F%9F',
  3: '%E5%8C%97%E6%96%B9%E6%B5%B7%E5%9F%9F', 4: '%E8%A5%BF%E6%96%B9%E6%B5%B7%E5%9F%9F', 7: '%E5%8D%97%E8%A5%BF%E6%B5%B7%E5%9F%9F',
};
const legSrc = (map) => `https://wikiwiki.jp/kancolle/${WW_AREA[map[0]]}`;
// Wave 33e follow-up (user-approved): 7-2 comp weights / phases / HQ bands / formations from KCNav enemycomps (tsunkit.net,
// window 2026-06-01~11-30; queries in data/kcnav/7-2.json enemycomps; gauge 1 = minGauge=1, gauge 2 = minGauge=2; pre =
// cleared=0&minGaugeLevel=2, final = cleared=0&maxGaugeLevel=1, post = cleared=1). HQ bands from HQ-filtered queries by subtraction
// (<= 106 = all - minHqLevel=107 or maxHqLevel=106, 107~119 = maxHqLevel=119 - (<= 106), 120 = all - maxHqLevel=119), kept only where a
// band differs with |z| >= 3 and n >= 25. Rules are written inline (maps.js cannot require maps_phaseD/_kcnav.js: circular). Findings:
//   * strong HQ dependence like 7-4: the weak patterns appear only at low HQ (B P1 <= 119, I P1 / M P8 / H P8 <= 106, G P1 <= 119),
//     several strong ones never at HQ <= 106 (B P3, G P3, gauge-2 G P6, M P5 / P6 in every phase, M P4 before the final kill -- M P4
//     IS 35.7 % of the final form at HQ <= 106, 15 / 42); per-phase differences at B / E / I / gauge-2 G are explained by the HQ mix
//     of each phase (within-band shares agree, except gauge-2 G HQ <= 106 post: P4 62.4 vs 48.2 % pre, |z| 3.4), so those nodes are
//     phase-independent.
//   * M (gauge-2 boss): パターン7 (1779) NEVER appears before the final kill (0 / 2771) but is 67.7 % of the final form at HQ 120
//     (n=288; 107~119: 9.0 % of 89; <= 106: 0 of 42); P3 / P5 / P6 never in the final form (0 / 419); P1 / P2 in the final form
//     only at HQ <= 106. Post = P8 only (376 / 376 = ww). H (air raid) mirrors M pattern by pattern (pre n=269: every band within
//     |z| < 3 of M's, final n=31 P7 48.4 / P4 38.7 %, post n=25 P8 only) -> H uses M's bands (larger samples).
//   * G (gauge-1 boss): P1 (輸送ワ級 1513) only at HQ <= 119 (final form: <= 106 only), P3 (1572) never at HQ <= 106 (pre 0 / 272,
//     final 0 / 124), the final form at HQ 120 is P3 alone (809 / 809); the 5-ship パターン4 (no Wa) also appears before the clear
//     at HQ <= 106 (20 of 272).
//   * phase 'all' (no phase given) draws every comp of a band with the band's base weight = its share of ALL records of the window
//     in that HQ band (pre + final + post; 7-2-1 G: gauge-1 pre + final + every gauge-2 record = its post); each phase draws the
//     explicit per-band weightByPhase. Comps with 0 records in a band carry a comp-level HQ bound; the one exception is M / H P7
//     at HQ <= 106 (nominal 0.1, kept unbounded so the route air-target scan under 'all' still sees it -- verify_fixes D.4).
//   * C: four comps at 21.3~27.6 % in every phase / HQ band (pre / final 23.8~27.0, post n=830 21.3~27.6) -> equal weights kept;
//     E: P2 (1532,1530,1530) ~35 %, P1 ~15 %.
//   * formations (all KCNav battles of the pre phase, both gauges): B 単縦/複縦/梯形 ~54/31/15, C / E 梯形/単横 ~60/40,
//     I 単縦/梯形 ~65-79/21-35 -> formationWeights (the formation lists are already those of map_nodes, which drew them equally);
//     G / M / H single formation (= map_nodes).
//   * J: no KCNav battles in the window (n=0) -> wiki pools (equal) kept.
const KC_72 = 'KCNav(tsunkit.net enemycomps) 2026-06-01~11-30';
const B72 = { // both gauges: gauge-2 pre n=3016 (<= 106 n=353 / 107~119 n=509 / 120 n=2154); gauge 1 n=69 consistent (HQ 120 n=40)
  B: [
    { idx: 0, maxHq: 119, formationWeights: [54.7, 31.5, 13.8], weightByHq: [{ maxHq: 106, weight: 38.2 }, { maxHq: 119, weight: 17.5 }, { maxHq: 120, weight: 17.5 }], source: `${SRC_72} Bマス パターン（ヘ級fs、ツ級、イ級×3）；${KC_72} HQ≤106 38.2% / 107~119 17.5% / 120 0（0/2154）；阵型 単縦/複縦/梯形 54.7/31.5/13.8` },
    { idx: 1, formationWeights: [53, 31.7, 15.3], weightByHq: [{ maxHq: 106, weight: 61.8 }, { maxHq: 119, weight: 44.6 }, { maxHq: 120, weight: 36.4 }], source: `${SRC_72} Bマス パターン（ヘ級fs、ホ級fs、ツ級）；${KC_72} HQ≤106 61.8% / 107~119 44.6% / 120 36.4%；阵型 53/31.7/15.3` },
    { idx: 2, minHq: 107, formationWeights: [54.7, 30.1, 15.3], weightByHq: [{ maxHq: 106, weight: 37.9 }, { maxHq: 119, weight: 37.9 }, { maxHq: 120, weight: 63.6 }], source: `${SRC_72} Bマス パターン（ヘ級fs、ホ級fs、ツ級e、ロ級後期型×3）；${KC_72} HQ≤106 0（0/353）/ 107~119 37.9% / 120 63.6%；阵型 54.7/30.1/15.3` },
  ],
  C: [[60.8, 39.2], [60.8, 39.2], [60.9, 39.1], [57.9, 42.1]].map((fw, idx) => ({ idx, formationWeights: fw, source: `${SRC_72} Cマス（潜水艦）；${KC_72} 各编成 21.3~27.6%（各阶段 / HQ 无 |z|≥3 差异，保持等权）；阵型 梯形/単横 ${fw.join('/')}` })),
};
const E72_FW = [[68.1, 31.9], [56.5, 43.5], [61.6, 38.4], [58.9, 41.1]];
const E72 = (w, n, g) => w.map((x, idx) => ({ idx, weight: x, formationWeights: E72_FW[idx], source: `${SRC_72} Eマス（潜水艦）；${KC_72} gauge ${g} 磨血期 n=${n} 出现率 ${x}%（HQ / 阶段无 |z|≥3 差异）；阵型 梯形/単横 ${E72_FW[idx].join('/')}` }));
// Banded KCNav comps (bands <= 106 / 107~119 / 120): spec = { idx, name, phases, minHq?, maxHq?, phaseHq?, all: [3], pre?: [3],
// final?: [3], post?: [3], text? } with shares in % per band (0 = no record there). The band's base weight = `all` (phase 'all'),
// weightByPhase = the phase arrays; a 0 cell is never drawn in that phase (HQ bound) and repeats the nearest non-zero value of the same
// array (validation needs positive weights); a 0 `all` cell inside the comp-level bounds gets the nominal 0.1 (see the header).
// n = { pre: [3], final: [3], post: [3] } battles per band, for the 「0（0/n）」 notes of the source text.
const BANDS72 = [106, 119, 120];
const BAND72_TXT = ['HQ≤106', '107~119', '120'];
const PH72_TXT = { pre: '磨血期', final: '最終形態', post: '破图后' };
function fill72(arr) {
  return arr.map((v, j) => {
    if (v > 0) return v;
    for (let d = 1; d < arr.length; d++) for (const k of [j - d, j + d]) if (arr[k] > 0) return arr[k];
    return 0.1;
  });
}
function kc72(node, n, s) {
  const inBounds = (j) => (s.minHq == null || BANDS72[j] >= s.minHq) && (s.maxHq == null || (j === 0 ? 1 : BANDS72[j - 1] + 1) <= s.maxHq);
  const allW = s.all.map((v, j) => (v > 0 ? v : (inBounds(j) ? 0.1 : null)));
  const allF = fill72(allW.map((v) => v || 0));
  const per = {};
  for (const ph of s.phases) if (s[ph]) per[ph] = fill72(s[ph]);
  const weightByHq = BANDS72.map((maxHq, j) => {
    const wbp = Object.fromEntries(Object.entries(per).map(([ph, a]) => [ph, a[j]]));
    return Object.keys(wbp).length ? { maxHq, weight: allF[j], weightByPhase: wbp } : { maxHq, weight: allF[j] };
  });
  const txt = s.text || s.phases.filter((ph) => s[ph]).map((ph) => `${PH72_TXT[ph]} ${s[ph].map((v, j) => `${BAND72_TXT[j]} ${v > 0 ? `${v}%` : `0（0/${n[ph][j]}）`}`).join(' / ')}`).join('；');
  const nominal = s.all.some((v, j) => !(v > 0) && inBounds(j)) ? '；不分阶段（phase all）时 HQ≤106 名义权重 0.1（无记录，仅为 all 阶段的制空估计保留）' : '';
  const { idx, phases, minHq, maxHq, phaseHq } = s;
  return { idx, phases, ...(minHq != null ? { minHq } : {}), ...(maxHq != null ? { maxHq } : {}), ...(phaseHq ? { phaseHq } : {}), weightByHq, source: `${SRC_72} ${node}マス ${s.name}；${KC_72} ${txt}${nominal}` };
}
// M / H (gauge 2): pre n=282 / 462 / 2027, final n=42 / 89 / 288, post n=23 / 90 / 263 (P8 only); all = pre + final + post
const M72_N = { pre: [282, 462, 2027], final: [42, 89, 288], post: [23, 90, 263] };
const M72_SPEC = [
  { idx: 0, name: 'パターン8', phases: ['pre', 'final', 'post'], phaseHq: { pre: { maxHq: 106 }, final: { maxHq: 106 }, post: {} }, all: [30.3, 14, 10.2], pre: [24.5, 0, 0], final: [31, 0, 0], post: [100, 100, 100] },
  { idx: 1, name: 'パターン1', phases: ['pre', 'final'], phaseHq: { final: { maxHq: 106 } }, all: [28.8, 18.3, 8.1], pre: [32.6, 25.3, 10.3], final: [19, 0, 0] },
  { idx: 2, name: 'パターン2', phases: ['pre', 'final'], phaseHq: { final: { maxHq: 106 } }, all: [28.5, 20.3, 9.8], pre: [33, 28.1, 12.5], final: [14.3, 0, 0] },
  { idx: 3, name: 'パターン3', phases: ['pre'], all: [8.1, 22.6, 8.5], pre: [9.9, 31.4, 10.8] },
  { idx: 4, name: 'パターン4', phases: ['pre', 'final'], phaseHq: { pre: { minHq: 107 } }, all: [4.3, 15.1, 18.6], pre: [0, 3.5, 19.1], final: [35.7, 91, 32.3] },
  { idx: 5, name: 'パターン5', phases: ['pre'], minHq: 107, all: [0, 5.1, 18.6], pre: [0, 7.1, 23.6] },
  { idx: 6, name: 'パターン6', phases: ['pre'], minHq: 107, all: [0, 3.3, 18.6], pre: [0, 4.5, 23.7] },
  { idx: 7, name: 'パターン7（1779）', phases: ['final'], phaseHq: { final: { minHq: 107 } }, all: [0, 1.2, 7.6], final: [0, 9, 67.7] },
];
const M72 = (node, label) => M72_SPEC.map((s) => {
  const r = kc72(node, M72_N, s);
  return { ...r, source: `${r.source}${label ? `；${label}` : ''}${s.idx === 0 ? '；破图后只有此编成（KCNav 376/376 = ww）' : ''}` };
});
// G, 7-2-1: pre n=272 / 406 / 1652 (gauge 1), final n=124 / 202 / 809 (gauge 1), post = every gauge-2 G record n=808 / 472 / 1076
const G721_N = { pre: [272, 406, 1652], final: [124, 202, 809], post: [808, 472, 1076] };
const G721 = [
  { idx: 0, name: 'パターン1（ゲージ攻略中・輸送ワ級あり）', phases: ['pre', 'final'], maxHq: 119, phaseHq: { final: { maxHq: 106 } }, all: [12.5, 4.6, 0], pre: [47.4, 12.3, 0], final: [16.9, 0, 0] },
  { idx: 1, name: 'パターン4 クリア後（輸送ワ級なし；磨血期也出现于 HQ≤106）', phases: ['pre', 'post'], maxHq: 119, phaseHq: { pre: { maxHq: 106 } }, all: [36, 7.5, 0], pre: [7.4, 0, 0], post: [51.1, 17.2, 0] },
  { idx: 2, name: 'パターン2（輸送ワ級eliteあり）', phases: ['pre', 'final'], phaseHq: { final: { maxHq: 119 } }, all: [18.8, 20.9, 20], pre: [45.2, 43.3, 42.9], final: [83.1, 24.8, 0] },
  { idx: 3, name: 'パターン5 クリア後（輸送ワ級なし）', phases: ['post'], all: [32.8, 22.1, 13.4], post: [48.9, 50.6, 44] },
  { idx: 4, name: 'パターン3（輸送ワ級eliteあり）', phases: ['pre', 'final'], minHq: 107, all: [0, 30.7, 49.6], pre: [0, 44.3, 57.1], final: [0, 75.2, 100] },
  { idx: 5, name: 'パターン6 クリア後（輸送ワ級なし）', phases: ['post'], minHq: 107, all: [0, 14.1, 17], post: [0, 32.2, 56] },
].map((s) => kc72('G', G721_N, s));
// G, 7-2-2 (gauge 2; every phase): pre n=504 / 281 / 931, final n=107 / 37 / 83, post n=197 / 154 / 62; final = pre and post = pre
// inside each band (|z| < 3) except HQ <= 106 post (P4 62.4 / P5 37.6 vs pre 48.2 / 51.8, |z| 3.4); all = pre + final + post
const G722_TXT = (i) => `第2血条 磨血期 ${['HQ≤106 48.2% / 107~119 15.7% / 120 0（0/931）', 'HQ≤106 51.8% / 107~119 50.2% / 120 43.3%', 'HQ≤106 0（0/504）/ 107~119 34.2% / 120 56.7%'][i]}；最終形態同磨血期（各段 |z|<3，n=107 / 37 / 83）；破图后同磨血期，但 HQ≤106 为 ${['62.4%', '37.6%', '0（0/197）'][i]}（|z| 3.4，n=197）`;
const G722 = [
  { idx: 1, name: 'パターン4（クリア後）', phases: ['pre', 'final', 'post'], maxHq: 119, all: [51.1, 17.2, 0], pre: [48.2, 15.7, 0], final: [48.2, 15.7, 0], post: [62.4, 15.7, 0], text: G722_TXT(0) },
  { idx: 3, name: 'パターン5（クリア後）', phases: ['pre', 'final', 'post'], all: [48.9, 50.6, 44], pre: [51.8, 50.2, 43.3], final: [51.8, 50.2, 43.3], post: [37.6, 50.2, 43.3], text: G722_TXT(1) },
  { idx: 5, name: 'パターン6（クリア後）', phases: ['pre', 'final', 'post'], minHq: 107, all: [0, 32.2, 56], pre: [0, 34.2, 56.7], final: [0, 34.2, 56.7], post: [0, 34.2, 56.7], text: G722_TXT(2) },
].map((s) => kc72('G', null, s));


// Supplemental wikiwiki compositions absent from upstream map_nodes.json (kcwiki scrape), using verified enemy IDs in enemies.json.
const SRC_16 = 'https://wikiwiki.jp/kancolle/%E9%8E%AE%E5%AE%88%E5%BA%9C%E6%B5%B7%E5%9F%9F/1-6';
const EXTRA_COMPS_BY_MAP = {
  '1-6': {
    // Wave 19 (第六次复审 P2-9): wikiwiki 1-6 Fマス（航空戦, rowspan=8 輪形）パターン5 / パターン7 were missing from map_nodes.json.
    // en.kancollewiki lists パターン5 as well; zh.kcwiki lists neither. 空母ヲ級flagship = 1528 (same ID as the existing
    // パターン3/6/8 entries; 1579 is the 艦載機白 variant that never appears on 1-6). 軽母ヌ級 = 1510, 軽巡ツ級elite = 1592.
    // Air power cross-check: P5 wiki 制空36 vs P6 (ヌ級elite) 52 — consistent with the weaker unranked ヌ級 1510.
    F: [
      { ships: [1528, 1510, 1522, 1501, 1501, 1501], formation: 3, formations: [3], weight: 1, source: `${SRC_16} Fマス パターン5（空母ヲ級flagship、軽母ヌ級、重巡リ級elite、駆逐イ級×3、輪形）` },
      { ships: [1528, 1523, 1592, 1501, 1501, 1501], formation: 3, formations: [3], weight: 1, source: `${SRC_16} Fマス パターン7（空母ヲ級flagship、軽母ヌ級elite、軽巡ツ級elite、駆逐イ級×3、輪形）` },
    ],
  },
  '2-5': {
    // Wave 38: two low-HQ comps that KCNav records (2026-06-01~11-30) but that no wiki lists (wikiwiki 2-5, Last-modified
    // 2026-10-17: B P1~P4 all carry 2+ ロ級後期型, every E pattern carries a 軽巡; en.kancollewiki /2-5 and the zh page
    // (map_nodes.json) agree with ww). Formations = the KCNav records (単縦 / 複縦 like the wiki patterns of the same node).
    // Weights / HQ ranges come from KCB_LEG (KCNav HQ bands), like every other comp of these nodes.
    B: [
      { ships: [1522, 1519, 1576, 1502, 1502, 1502], formation: 1, formations: [1, 2], weight: 1, source: `${SRC_2X}/2-5 Bマス KCNav のみ（重巡リ級elite、軽巡ヘ級elite、駆逐ロ級後期型、駆逐ロ級×3；ww / en / zh 未收录；HQ≤60 29 / 74 场，HQ≥95 2 / 12652 场；単縦 / 複縦 12 / 17）` },
    ],
    E: [
      { ships: [1527, 1522, 1522, 1576, 1502, 1502], formation: 1, formations: [1, 2], weight: 1, source: `${SRC_2X}/2-5 Eマス KCNav のみ（重巡リ級flagship、重巡リ級elite×2、駆逐ロ級後期型、駆逐ロ級×2，无轻巡；ww / en / zh 未收录；HQ≤60 10 / 44 场，HQ≥95 0 / 29783 场；単縦 / 複縦 6 / 4）` },
    ],
  },
  '3-5': {
    // H P5 (1589+5fort, AP 217, HQ 1~84 pre) & P6 (1590+5fort, AP 250, HQ 1~84 final/post)
    H: [
      { ships: [1589, 1549, 1550, 1551, 1550, 1551], formation: 3, formations: [3], weight: 1 },
      { ships: [1590, 1549, 1550, 1551, 1550, 1551], formation: 3, formations: [3], weight: 1 },
    ],
    // K P4 (ツ+ワfs×2+タfs+ハ級後期型×2, 単縦, HQ 1~89 final/post)
    K: [
      { ships: [1591, 1558, 1558, 1543, 1577, 1577], formation: 1, formations: [1], weight: 1 },
    ],
  },
};

// Wave 38 (user-approved): 1-5 comp weights / HQ bands from KCNav enemycomps (tsunkit.net, window 2026-06-01~11-30; C / H / I
// 2025-06-01~2026-11-30 because of their low traffic; queries + summaries in data/kcnav/1-5.json). wikiwiki 1-5 has NO HQ column
// (prose only:「艦隊司令部のレベルによっては潜水ソ級flagshipが登場する」); KCNav shows a strong, map-wide HQ dependence:
//   * every battle node (A C D E F H I J) has the same three HQ tiers: T1 = HQ <= 58, T2 = HQ 71~94, T3 = HQ 103~120 (inside each
//     tier the shares do not depend on HQ; the 4 comps of T2 / T3 are ~25 % each, J T2 = ヨ級fs+カ級×2 50.6 % + the two 4-ship
//     comps 24.3 / 25.1 %). Between the tiers the change is gradual over ~10 levels, identical at every node (pooled fit of the
//     share of the higher tier f, A / D / J): 59~60 f=0.068, 61~62 0.272, 63~64 0.502, 65~70 0.871 (T1 -> T2), 95~96 0.187,
//     97~98 0.407, 99~100 0.613, 101~102 0.850 (T2 -> T3). J has one more step inside T1 (T1a HQ <= 36: カ級e / ヨ級e + カ級×2 only;
//     37~40 f=0.355; T1b 41~58 adds ヨ級fs+カ級×2). Each band boundary passes the split rule (n >= 25 on both sides, |z| >= 3 for at
//     least one comp at one node and for the pooled f; 12 boundaries, min per-comp |z| 3.30). A band's weights = (1 - f) x lower tier +
//     f x higher tier; comps absent from every tier of a band carry comp-level minHq / maxHq (first / last band with a share).
//   * ソ級flagship (J idx 5 / 6) only in T3 and the 95~102 transition: first at HQ 95~96 (26 of 337), 0 of 2273 at HQ 71~94 except
//     1 record -> minHq 95 (replaces the inactive optionalMinHq 80 / --assume-hq-sub, which has no 1-5 data to act on any more).
//   * no gauge-phase dependence: pre / final / post agree inside every tested HQ band (A HQ <= 60, J 41~60 and 71~94: max |z| 2.3);
//     the all-HQ phase differences (e.g. E pre vs final |z| 4.5) come from the HQ mix of each phase -> no phases; phase 'all' draws
//     the same banded pools (no per-phase sums, no double counting).
//   * formations = map_nodes (single formation per comp, 梯形 / C H 単縦 / I 輪形); every KCNav comp is in the wiki pool (1 stray
//     A record of D's ヨ級e+ヨ級×2 ignored). C / H / I share one tier table (same 6-comp layout, per-index |z| < 1.9 between them).
const KC_15 = 'KCNav(tsunkit.net enemycomps) 2026-06-01~11-30';
// T15[node][tier] = [shares % by map_nodes comp idx, KCNav battles of the tier sample]
const T15_CHI = { T1: [[73.9, 26.1, 0, 0, 0, 0], 821], T2: [[29, 25.2, 20.6, 25.2, 0, 0], 131], T3: [[0, 0, 23.9, 25.8, 25.4, 24.9], 1548] };
const T15 = {
  A: { T1: [[50.8, 0, 49.2, 0, 0, 0], 2817], T2: [[25.1, 25.4, 24.9, 24.6, 0, 0], 2651], T3: [[0, 24.9, 0, 25.2, 25, 24.9], 169794] },
  D: { T1: [[75.4, 24.6, 0, 0, 0, 0], 2732], T2: [[23.7, 23.2, 27.1, 0, 26, 0], 2538], T3: [[0, 0, 25.1, 25, 25, 24.9], 168269] },
  E: { T1: [[71.5, 28.5, 0, 0, 0, 0], 249], T2: [[20.7, 24, 32.4, 22.9, 0, 0], 179], T3: [[0, 0, 25, 25, 25, 25], 51420] },
  F: { T1: [[75.2, 24.8, 0, 0, 0, 0], 2568], T2: [[25, 24.6, 25.1, 25.4, 0, 0], 1807], T3: [[0, 0, 24.9, 25.1, 25, 25], 110071] },
  J: {
    T1a: [[57.1, 42.9, 0, 0, 0, 0, 0], 651], T1: [[29, 39.1, 31.9, 0, 0, 0, 0], 1200],
    T2: [[0, 0, 50.6, 24.3, 25.1, 0, 0], 1931], T3: [[0, 0, 0, 25, 25.1, 24.9, 25], 146200],
  },
  C: T15_CHI, H: T15_CHI, I: T15_CHI,
};
const T15_TXT = { T1a: 'HQ≤36', T1: 'HQ≤58', T2: 'HQ71~94', T3: 'HQ103~120' };
// HQ bands: [maxHq, lower tier, higher tier, f = share of the higher tier, KCNav battles of the f fit]; T1a = T1 on nodes other than J
const MIX15 = [
  [36, 'T1a', 'T1a', 0], [40, 'T1a', 'T1', 0.355, 194], [58, 'T1', 'T1', 0],
  [60, 'T1', 'T2', 0.068, 447], [62, 'T1', 'T2', 0.272, 494], [64, 'T1', 'T2', 0.502, 472], [70, 'T1', 'T2', 0.871, 1469],
  [94, 'T2', 'T2', 0], [96, 'T2', 'T3', 0.187, 1162], [98, 'T2', 'T3', 0.407, 2948], [100, 'T2', 'T3', 0.613, 4382],
  [102, 'T2', 'T3', 0.85, 4585], [120, 'T3', 'T3', 0],
];
function shipsName15(ships) {
  const parts = [];
  for (const id of ships) {
    const nm = (ENEMIES[id] && ENEMIES[id].name) || String(id);
    const last = parts[parts.length - 1];
    if (last && last.nm === nm) last.k++; else parts.push({ nm, k: 1 });
  }
  return parts.map((p) => (p.k > 1 ? `${p.nm}×${p.k}` : p.nm)).join('、');
}
// Generic KCNav HQ-band rules of a legacy map node (Wave 38): bands = [{ maxHq, w: [% by map_nodes comp idx], n }] (ascending maxHq,
// the last 120; n = KCNav battles behind the band's weights). Identical neighbours merge; a comp gets minHq / maxHq = the first /
// last band with a share (its range must be contiguous), weightByHq (0 cells outside the range repeat the nearest share: never
// drawn), rateN per band (sortie.js prior strength of the empirical blend) and source = text(idx, comp, rangeText).
function kcBandRules(baseMapId, node, bandsIn, text) {
  let bands = bandsIn.map((b) => ({ ...b, w: b.w.slice() }));
  // identical neighbours merge (b.key, when given, also has to match: e.g. the per-phase shares of 2-5 O); the merged band keeps the
  // upper band's maxHq
  const key = (b) => (b.key != null ? b.key : b.w.join());
  bands = bands.filter((b, j) => j === bands.length - 1 || key(b) !== key(bands[j + 1]));
  const rateN = bands.map((b) => ({ maxHq: b.maxHq, n: b.n }));
  const lowEdge = (j) => (j === 0 ? 1 : bands[j - 1].maxHq + 1);
  // comp idx = map_nodes comps, then EXTRA_COMPS_BY_MAP (cloneMapNodes order)
  const comps = [...RAW_MAP_NODES[baseMapId].nodes[node].comps, ...((EXTRA_COMPS_BY_MAP[baseMapId] || {})[node] || [])];
  return comps.map((c, idx) => {
    const on = bands.map((b) => b.w[idx] > 0);
    const first = on.indexOf(true); const last = on.lastIndexOf(true);
    if (first < 0 || on.slice(first, last + 1).includes(false)) throw new Error(`${baseMapId} ${node} idx ${idx}: KCNav band table has no contiguous HQ range`);
    const weightByHq = bands.map((b, j) => ({ maxHq: b.maxHq, weight: b.w[idx] > 0 ? b.w[idx] : bands[j < first ? first : last].w[idx] }));
    const minHq = first > 0 ? lowEdge(first) : null; const maxHq = last < bands.length - 1 ? bands[last].maxHq : null;
    const range = `${minHq != null ? `HQ≥${minHq}` : ''}${minHq != null && maxHq != null ? ' 且 ' : ''}${maxHq != null ? `HQ≤${maxHq}` : ''}`;
    return {
      idx, ...(minHq != null ? { minHq } : {}), ...(maxHq != null ? { maxHq } : {}), weightByHq, rateN: rateN.map((x) => ({ ...x })),
      source: text(idx, c, range),
    };
  });
}
// rateN of 1-5 = KCNav battles behind each band's weights: pure tier = the tier sample of the node, transition band = min(both
// tier samples, battles of the pooled f fit)
function kc15(node) {
  const T = T15[node];
  const tier = (k) => T[k] || T.T1;
  const bands = MIX15.map(([maxHq, lo, hi, f, nf]) => {
    const L = tier(lo); const H = tier(hi);
    return { maxHq, w: L[0].map((x, i) => Math.round(((1 - f) * x + f * H[0][i]) * 10) / 10), n: f ? Math.min(L[1], H[1], nf) : L[1] };
  });
  const tiers = node === 'J' ? ['T1a', 'T1', 'T2', 'T3'] : ['T1', 'T2', 'T3'];
  return kcBandRules('1-5', node, bands, (idx, c, range) => {
    const txt = tiers.map((k) => `${T15_TXT[k]} ${T[k][0][idx] > 0 ? `${T[k][0][idx]}%` : `0（0/${T[k][1]}）`}`).join(' / ');
    return `${SRC_15} ${node}マス（${shipsName15(c.ships)}）；${KC_15}${'CHI'.includes(node) ? '（C/H/I 2025-06-01~，三点合并）' : ''} ${txt}；过渡段 ${node === 'J' ? '37~40 / ' : ''}59~70 / 95~102 按两档混合（见 KC_15）${range ? `；出现范围 ${range}` : ''}`;
  });
}

// Wave 38 survey of the legacy maps without KCNav data (1-1 ~ 4-3; data/kcnav/survey_wave38.json): 1-6, 2-1 ~ 2-5, 3-1, 3-5 and
// 3-2 C depend on HQ (1-1 ~ 1-4, 3-3, 3-4, 4-1 ~ 4-3 do not, max |z| < 3). Calibrated here (data/kcnav/<map>.json): 1-6, 2-1 ~ 2-5,
// 3-1, 3-2 C (KCB_LEG) and 3-5 (KC35, wiki rules checked against KCNav, see there). KCNav enemycomps 2026-06-01~11-30 per node in
// 10-level bands (HQ <= 40, 41~50, ..., 91~100, 101~120); adjacent bands merged until every boundary passes the split rule (n >= 25
// on both sides, some comp |z| >= 3); a band's weights = the KCNav shares in it. Gauge phases (EO maps 1-6 / 2-5): pre / final /
// post agree inside the HQ >= 101 band (max |z| < 3) at every node except 2-5 O: its final form is P5 / P6 only (0 of 2772 final
// battles for P1~P4; 29.5 / 70.5 % in both HQ bands) and post = pre -> 2-5 O carries per-phase band weights (ph). Formation weights
// = all-band KCNav formation shares (comps with >= 2 listed formations and >= 50 battles; a listed formation KCNav never shows keeps
// 0.1, e.g. 2-3 J / K idx 2 複縦: 0 of 269 / 255). Records are matched to the module comps (incl. EXTRA_COMPS_BY_MAP; 1-6 C lists
// the same ships twice, 単横 and 梯形: matched by formation). Comps KCNav never shows (1-6 F パターン5 / 7, the Wave 19 ww additions:
// 0 of 15367) keep a nominal 0.01 %. Two KCNav-only low-HQ comps were added to 2-5 B / E (EXTRA_COMPS_BY_MAP). 1-2 stray records
// (2-3 E, 2-5 F) are ignored. Typical pattern: the weak wiki patterns only at low HQ, the strongest only from HQ ~71~101.
// Not calibrated: 2-1 C (no HQ effect), 2-3 M, 3-1 B (too few battles). (Wave 64: 2-1 C, 2-3 M and 3-2 A / H / J / K / L calibrated, see below.)
// Wave 51 (audit20 F): 2-1 F, 2-5 L, 1-6 I / L have only the survey queries (HQ <= 60: 1~10 battles; HQ >= 95: 1956~5164) and
// KCNav shows comps that never appear at HQ >= 95 (2-1 F P1~P3 0 of 5164, 2-5 L P1 0 of 1956) or far-from-equal shares (1-6 I,
// 1-6 L P2 4.6 %). These nodes get two bands: HQ <= 94 = the wiki's equal pool (no HQ column on any wiki; rateN n = KC_N_WIKI),
// HQ >= 95 = the measured KCNav shares (comps with 0 there get maxHq 94). 1-6 I formation weights = the HQ >= 95 KCNav shares.
// Wave 64: the rest of the legacy maps -- 1-1 ~ 1-4, 3-3, 3-4, 4-1 ~ 4-3 and 7-1 -- plus the Wave 38 leftovers 2-1 C, 2-3 M and
// 3-2 A / H / J / K / L draw the KCNav shares too (data/kcnav/<map>.json; 2-1 / 2-3 / 3-2: calibrationWave64). One full-window
// query per node (2026-06-01~11-30, the Wave 38 window, no HQ / phase filter); minimum sample n >= 50 battles (shares as measured,
// whatever their distance from equal) -> not calibrated: 4-1 E (15), 3-1 B (27), wiki equal pools (their queries are in the files).
// HQ evidence (survey_wave38.json HQ <= 60 vs >= 95, 61~94 (= all - <= 60 - >= 95) vs >= 95; 3-x / 4-x also <= 94 vs >= 103): no
// comp with |z| >= 3 (n >= 25 on both sides) -> one band [[120, shares, n]]. 19 nodes have < 25 low-HQ battles in every test
// (3-3 B K, 3-4 M N, 4-1 G, 4-2 B D E G H, 4-3 A F G I L N, 2-3 M, 3-2 J K; 4-2 / 4-3: 0 at HQ <= 60): 低 HQ 样本不足，未检验，按
// HQ>=95 份额外推 (91~100 % of their battles are at HQ >= 95). 1-3 C: 61~94 vs >= 95 idx 5 27.2 vs 19.9 % (|z| 3.54, n=386) -> its
// 10-level bands (queries in 1-3.json) and the split rule, applied as documented (no multiple-testing exception, like every other
// node): <= 70 / 71~90 / 91~120 (boundaries |z| 3.5 / 3.6; 71~90 n=201: idx 4 / 5 10.0 / 28.9 % vs ~20 / 20 %). <= 70 and 91~120
// agree (max |z| 1.2), so the middle band may be noise; its rateN n=201 keeps that prior weak. 7-1 (not in the survey; <= 60: 4~23
// battles per node) was split
// <= 94 / >= 95, <= 106 / >= 107 and 107~119 / 120: G / H / K depend on HQ below ~100 (|z| 4.2 / 9.5 / 6.0 at <= 94 vs >= 95; none
// above 106: 107~119 vs 120 |z| < 1.8) -> the Wave 38 10-level bands (<= 60 queried as one band) and split rule: G <= 90 / 91~120,
// H <= 90 / 91~100 / 101~120, K <= 80 / 81~100 / 101~120 (weak patterns at low HQ: H idx 0 / 1 (no ソ級) 23 / 30 % at <= 90 vs
// 10 / 10 %, K idx 0 (ソ級fs + カ級×2) 49 % at <= 80 vs 20 %; G idx 2 (ヘ級fs + ホ級fs + ロ級後期型×3) 22.5 % at <= 90 vs 40 %; K
// 101~106 vs 107~120 differs a little, |z| 3.2, inside the standard last band). B C D F: no effect (max |z| 2.6). Formation weights
// as in Wave 38. KCNav vs the module pools: 7-1 B パターン3 is recorded with 軽巡ヘ級flagship 1555 (62 of 62), 4-3 I パターン1 as
// 輪形 (88 of 88) and 4-1 H as 単縦 only (1344 of 1344) -- zh in all three -> the Wave 19 ww corrections are undone
// (COMP_RULES_BY_MAP). 1-4 H idx 1 / 2 = ww パターン2 / パターン3「パターン2と同じ」(identical; KCNav cannot tell them apart) -> the
// P2 + P3 records are split equally. Strays: 7-1 G 1 record (a K sub comp), 2-3 M 1 record. 1-4 L replaces the Wave 51 fixed wiki
// rates (KCNav agrees).
// KCB_LEG[map][node] = { b: [[maxHq, [% by comp idx], battles], ...], fw?: { idx: [weights parallel to formations] }, ph?: { pre /
// final / post: [[% by comp idx] per band], n: { pre / final: [battles per band] } } }
const KC_LEG = 'KCNav(tsunkit.net enemycomps) 2026-06-01~11-30';
// rateN n of a band without a KCNav sample (wiki equal weights); see the KC35 note below
const KC_N_WIKI = 1;
/* KCB_LEG_BEGIN */
const KCB_LEG = {
  // Wave 64: 1-1 ~ 1-4, 3-3, 3-4, 4-1 ~ 4-3, 7-1 and the leftovers 2-1 C, 3-2 A / H / J / K / L (one band except 7-1 G / H / K)
  '1-1': {
    A: { b: [[120, [40, 30, 30], 297195]] },
    B: { b: [[120, [40.3, 35, 24.8], 71802]] },
    C: { b: [[120, [34.9, 35.1, 30.1], 214957]] },
  },
  '1-2': {
    A: { b: [[120, [15.4, 24.8, 24.4, 20.5, 15], 24595]] },
    C: { b: [[120, [15.3, 24.4, 25.2, 19.4, 15.7], 3728]] },
    D: { b: [[120, [19.3, 14.7, 14.7, 20.6, 16.3, 14.4], 3676]] },
    E: { b: [[120, [20.4, 20.2, 19.5, 19.8, 20.1], 23528]] },
  },
  '1-3': {
    C: { b: [[70, [15.2, 14.4, 15.6, 13.7, 20.2, 20.9], 1311], [90, [16.9, 16.9, 13.4, 13.9, 10, 28.9], 201], [120, [14.9, 14.9, 15, 15, 20.3, 19.9], 12404]] },
    E: { b: [[120, [15, 14.9, 14.9, 15, 20, 20.2], 83443]] },
    F: { b: [[120, [19.5, 30.2, 19.7, 30.6], 24582]], fw: { 0: [50.7, 49.3], 1: [50.6, 49.4], 2: [49.8, 50.2], 3: [49.7, 50.3] } },
    J: { b: [[120, [20, 30, 50], 22954]], fw: { 0: [49.7, 50.3], 1: [49.7, 50.3], 2: [50.6, 49.4] } },
  },
  '1-4': {
    B: { b: [[120, [30, 30, 40], 21425]], fw: { 0: [66.7, 33.3], 1: [66.9, 33.1], 2: [74.8, 25.2] } },
    D: { b: [[120, [29.8, 30.3, 39.9], 23099]], fw: { 0: [66.3, 33.7], 1: [66, 34], 2: [75.4, 24.6] } },
    H: { b: [[120, [40.1, 29.9, 29.9], 31873]] }, // P2 + P3 (identical) split equally, see COMP_RULES_BY_MAP['1-4']
    I: { b: [[120, [34.6, 38.5, 26.9], 156]] },
    J: { b: [[120, [30.2, 40.3, 29.5], 9794]], fw: { 0: [67.9, 32.1], 1: [61.9, 38.1], 2: [64.9, 35.1] } },
    L: { b: [[120, [20.2, 20.2, 19.4, 20.2, 10.2, 9.9], 38514]] },
  },
  '1-6': {
    B: { b: [[60, [42.4, 28.8, 5.3, 12.1, 11.4], 132], [70, [34.8, 17.4, 26.1, 13, 8.7], 46], [120, [17.4, 12, 18.9, 27.1, 24.6], 14422]], fw: { 0: [99.6, 0.4] } },
    C: { b: [[80, [13.3, 18.7, 30.7, 21.3, 6.7, 9.3], 75], [120, [2.9, 20.1, 19, 18.9, 19.7, 19.4], 12283]] },
    D: { b: [[90, [0, 13.9, 11.1, 41.7, 13.9, 19.4], 36], [120, [3.8, 16, 16.3, 20.2, 19.5, 24.2], 9998]] },
    E: { b: [[50, [43.6, 20.8, 13.9, 14.9, 5, 2], 101], [70, [28.1, 8, 24.6, 20.1, 13.6, 5.5], 199], [80, [17.8, 4.2, 19.5, 21.2, 31.4, 5.9], 118], [120, [13.2, 2, 16.8, 16, 27.2, 24.9], 15916]] },
    F: { b: [[70, [14.7, 29, 25, 19.9, 5.9, 5.5, 0.01, 0.01], 272], [90, [3.3, 17.2, 21.9, 20.9, 30.2, 6.5, 0.01, 0.01], 215], [120, [4.3, 10.7, 15.9, 17.1, 27.2, 24.7, 0.01, 0.01], 14880]] },
    // Wave 51: I / L survey only (HQ >= 95: 588 / 1182 / 1101 and 461 / 138 / 522 / 494 / 580 / 788); HQ <= 94 = wiki equal pool
    I: { b: [[94, [33.3, 33.3, 33.3], KC_N_WIKI], [120, [20.5, 41.2, 38.3], 2871]], fw: { 0: [83.2, 16.8], 1: [51.6, 48.4], 2: [11.3, 88.7] } },
    J: { b: [[120, [10.9, 5.9, 14.5, 18.8, 29.7, 20.3], 8385]] },
    K: { b: [[80, [68.1, 26.4, 5.6], 72], [100, [20.9, 40.3, 38.8], 268], [120, [20.8, 31.1, 48.1], 12142]], fw: { 0: [94.5, 5.5], 1: [58.8, 41.2], 2: [51.7, 48.3] } },
    L: { b: [[94, [16.7, 16.7, 16.7, 16.7, 16.7, 16.7], KC_N_WIKI], [120, [15.5, 4.6, 17.5, 16.6, 19.4, 26.4], 2983]] },
  },
  '2-1': {
    A: { b: [[40, [95.7, 4.3, 0], 116], [70, [40.8, 59.2, 0], 130], [80, [26.5, 50, 23.5], 34], [100, [0.8, 29, 70.2], 131], [120, [0, 36, 64], 5638]], fw: { 0: [59.2, 40.8], 1: [55.1, 44.9], 2: [54.2, 45.8] } },
    C: { b: [[120, [25, 40, 35], 233654]], fw: { 0: [80.1, 19.9], 1: [62.6, 37.4], 2: [57.1, 42.9] } }, // Wave 64
    D: { b: [[50, [52, 23.7, 24.3, 0, 0, 0], 666], [90, [21.7, 21.5, 19.6, 19, 18, 0.2], 954], [100, [2, 2.1, 1.8, 19.6, 30.8, 43.8], 1968], [120, [0, 0, 0, 19.9, 30, 50], 167183]] },
    // Wave 51: F survey only (HQ >= 95: 0 / 0 / 0 / 1042 / 1514 / 2608); P1~P3 -> maxHq 94, HQ <= 94 = wiki equal pool
    F: { b: [[94, [16.7, 16.7, 16.7, 16.7, 16.7, 16.7], KC_N_WIKI], [120, [0, 0, 0, 20.2, 29.3, 50.5], 5164]] },
    H: { b: [[40, [59.6, 40.1, 0.3, 0, 0, 0], 349], [80, [21.6, 19.6, 17.8, 21.1, 19.5, 0.4], 776], [90, [5.8, 4.9, 14.4, 16.4, 24.4, 34.1], 451], [120, [0, 0, 15.1, 15, 20.1, 49.8], 161123]] },
  },
  '2-2': {
    B: { b: [[60, [19.8, 29, 21.5, 13.6, 6.5, 9.6], 2168], [120, [9.9, 14.9, 15, 19.9, 25.2, 15], 158454]] },
    D: { b: [[50, [20.4, 27, 20.6, 15, 5.2, 11.8], 407], [60, [13.1, 29.5, 9.8, 16.4, 23, 8.2], 61], [90, [9.6, 10.7, 15, 28.9, 24.1, 11.8], 187], [120, [10, 15, 16.2, 19.3, 25.4, 14.1], 2202]] },
    E: { b: [[50, [51.9, 32.7, 15.4], 829], [120, [25.6, 35.1, 39.3], 34571]], fw: { 0: [59.8, 40.2], 1: [56.9, 43.1], 2: [62.6, 37.4] } },
    G: { b: [[40, [100, 0, 0], 215], [70, [48.8, 51.2, 0], 164], [80, [33.3, 56.4, 10.3], 39], [120, [0, 44.8, 55.2], 3178]], fw: { 0: [51.3, 48.7], 1: [43.1, 56.9], 2: [45.6, 54.4] } },
    K: { b: [[50, [24.3, 38.7, 36.6, 0.4, 0], 511], [60, [7.4, 25, 34, 33.5, 0], 188], [80, [5.4, 13.8, 33.2, 47.3, 0.3], 573], [90, [1.8, 3.7, 27.2, 36.3, 31], 493], [120, [0, 0, 20.1, 35.3, 44.6], 31245]], fw: { 2: [49.7, 50.3], 3: [57, 43], 4: [55.3, 44.7] } },
  },
  '2-3': {
    A: { b: [[40, [15, 41, 39.9, 4, 0], 173], [70, [12.5, 22.9, 34.5, 29.9, 0.2], 432], [80, [2.4, 6.6, 7.6, 38.4, 45], 211], [120, [0, 0, 0, 35.1, 64.9], 13398]], fw: { 1: [50.5, 49.5], 2: [53.8, 46.2], 3: [70.3, 29.7], 4: [53.5, 46.5] } },
    E: { b: [[40, [19.9, 35.8, 38.6, 5.7, 0], 176], [70, [8.4, 20.8, 35.9, 34.8, 0], 379], [80, [1, 8.3, 11.4, 35.2, 44], 193], [120, [0, 0, 0, 35.3, 64.7], 13332]], fw: { 1: [53.2, 46.8], 2: [54, 46], 3: [70.4, 29.6], 4: [53.5, 46.5] } },
    F: { b: [[50, [49.9, 49.9, 0.3], 345], [60, [31.2, 40.4, 28.4], 141], [120, [19.8, 35, 45.1], 17713]], fw: { 0: [49.4, 50.6], 1: [56.5, 43.5], 2: [56.6, 43.4] } },
    J: { b: [[40, [21.6, 44.3, 34.1, 0, 0], 167], [50, [10.4, 29.2, 50.9, 9.4, 0], 106], [70, [9.3, 16.9, 39.1, 34.7, 0], 248], [80, [4.5, 15.7, 28.8, 37.4, 13.6], 198], [90, [0, 0.4, 1.5, 46.7, 51.3], 261], [120, [0, 0, 0, 49.6, 50.4], 13694]], fw: { 1: [52.5, 47.5], 2: [100, 0.1], 3: [49.2, 50.8], 4: [49.7, 50.3] } },
    K: { b: [[40, [21.2, 38.6, 40.2, 0, 0], 132], [50, [17.9, 28.6, 44.6, 8.9, 0], 112], [70, [10.2, 21.1, 39.6, 29.1, 0], 265], [80, [3.3, 13.1, 28.8, 41.8, 13.1], 153], [90, [0, 0.4, 1.1, 45.3, 53.2], 267], [120, [0, 0, 0, 50, 50], 14701]], fw: { 1: [43.8, 56.3], 2: [100, 0.1], 3: [50.2, 49.8], 4: [49.8, 50.2] } },
    M: { b: [[120, [16.9, 28.2, 31.7, 23.2], 142]] }, // Wave 64
    N: { b: [[40, [19.7, 34.7, 45.6, 0, 0, 0, 0, 0], 193], [50, [23.9, 35.5, 29.7, 5.8, 0, 5.2, 0, 0], 155], [70, [20, 17.3, 20.5, 18.5, 0, 23.7, 0, 0], 405], [80, [4, 14.1, 22, 19.9, 13.4, 17.3, 9.4, 0], 277], [90, [0, 9, 17.5, 22.6, 14, 20.6, 16, 0.3], 399], [100, [0, 1.9, 4, 17.7, 18, 20.8, 20.8, 16.8], 1556], [120, [0, 0, 0, 20.3, 20.1, 19.5, 20.4, 19.7], 24052]] },
  },
  '2-4': {
    B: { b: [[40, [48.8, 51.2, 0, 0], 445], [50, [47.2, 46.7, 6.1, 0], 180], [70, [33.8, 40.6, 25.6, 0], 281], [80, [5.2, 16.3, 47.4, 31.1], 135], [120, [0, 0, 45.2, 54.8], 60445]], fw: { 0: [42.3, 57.7], 1: [44.4, 55.6], 2: [55.7, 44.3], 3: [54.1, 45.9] } },
    E: { b: [[90, [26.1, 32.6, 21.7, 17.4, 2.2], 92], [120, [0, 0, 24.1, 36.1, 39.9], 923]], fw: { 2: [60.3, 39.7], 3: [60.2, 39.8] } },
    F: { b: [[50, [43.6, 38, 18.4, 0, 0, 0], 163], [80, [3.4, 25, 19.8, 29.3, 22.4, 0], 116], [90, [0, 3.6, 12.7, 30.9, 21.8, 30.9], 55], [120, [0, 0, 21.1, 19.5, 29.3, 30.1], 6898]] },
    I: { b: [[50, [23, 54, 23, 0, 0], 248], [60, [27.5, 42.5, 20, 10, 0], 80], [80, [8.8, 41.6, 19.2, 30.4, 0], 125], [90, [5.3, 24, 25.3, 32, 13.3], 75], [120, [0, 0, 19.4, 35.4, 45.2], 15906]], fw: { 1: [38.7, 61.3], 2: [50.2, 49.8], 3: [57.5, 42.5], 4: [54.1, 45.9] } },
    L: { b: [[40, [24.5, 46.4, 20, 9.1, 0, 0], 110], [70, [33.8, 26.4, 27, 11.5, 1.4, 0], 148], [90, [9.7, 8.7, 30.1, 21.4, 30.1, 0], 103], [100, [0.5, 1.5, 19.8, 22.8, 22.3, 33.2], 202], [120, [0, 0, 14.6, 20.4, 19.8, 45.2], 7054]] },
    M: { b: [[80, [31.1, 24.4, 21.8, 15.1, 7.6, 0], 119], [100, [5.9, 9.9, 17.8, 24.8, 27.7, 13.9], 101], [120, [0, 0.1, 13.7, 15.2, 20.8, 50.3], 1172]] },
    P: { b: [[80, [13.5, 42.6, 12.2, 13.5, 18.2], 148], [120, [9.8, 19.4, 10.1, 9.9, 50.8], 7424]] },
  },
  '2-5': {
    B: { b: [[90, [29.6, 30.6, 8.3, 0, 31.5], 108], [100, [19.6, 30.9, 28.9, 18.6, 2.1], 194], [120, [20.3, 34.7, 25.1, 19.8, 0], 12475]], fw: { 0: [51.7, 48.3], 1: [71.5, 28.5], 2: [60.6, 39.4] } },
    C: { b: [[60, [50, 31.7, 13.3, 5, 0], 60], [80, [22.8, 27.8, 31.6, 17.3, 0.4], 237], [90, [9.5, 23.5, 29, 29.5, 8.5], 200], [120, [0, 19.7, 35, 29.9, 15.4], 28469]], fw: { 0: [48.5, 51.5], 1: [49.7, 50.3], 2: [71.3, 28.7], 3: [50.6, 49.4], 4: [100, 0.1] } },
    E: { b: [[70, [25.6, 29.9, 19.7, 0, 24.8], 117], [90, [20.9, 33.5, 26.6, 14.4, 4.6], 263], [120, [19.8, 29.7, 29.9, 20.5, 0], 29930]], fw: { 0: [50.5, 49.5], 1: [66.1, 33.9], 2: [66.2, 33.8] } },
    F: { b: [[90, [41.1, 34.7, 12.6, 11.6, 0], 95], [100, [14.8, 17.8, 32.5, 22.5, 12.4], 169], [120, [0.1, 10.3, 35.1, 34.6, 19.9], 12056]], fw: { 0: [51.4, 48.6], 1: [97.8, 2.2], 2: [57.5, 42.5], 3: [56.1, 43.9] } },
    J: { b: [[90, [32.6, 46.5, 7, 14], 43], [100, [9.2, 36.6, 21.4, 32.8], 131], [120, [0, 35.5, 29.6, 34.9], 7824]], fw: { 1: [45.7, 26.4, 27.8], 2: [100, 0.1, 0.1], 3: [0.1, 41.8, 58.2] } },
    // Wave 51: L survey only (HQ >= 95: 0 / 203 / 269 / 302 / 381 / 405 / 396); P1 -> maxHq 94, HQ <= 94 = wiki equal pool
    L: { b: [[94, [14.3, 14.3, 14.3, 14.3, 14.3, 14.3, 14.3], KC_N_WIKI], [120, [0, 10.4, 13.8, 15.4, 19.5, 20.7, 20.2], 1956]] },
    O: { b: [[100, [8.4, 15.8, 14.4, 18.1, 14.8, 28.5], 880], [120, [0.2, 0.3, 13.6, 17.6, 29.4, 39], 30436]], fw: { 1: [45.9, 54.1], 3: [49.9, 50.1], 5: [42.3, 57.7] }, ph: { pre: [[9.6, 18.1, 16.4, 20.7, 11.6, 23.6], [0.2, 0.4, 15.5, 20.1, 29.4, 34.3]], final: [[0, 0, 0, 0, 29.5, 70.5], [0, 0, 0, 0, 29.5, 70.5]], post: [[9.6, 18.1, 16.4, 20.7, 11.6, 23.6], [0.2, 0.4, 15.5, 20.1, 29.4, 34.3]], n: { pre: [768, 18530], final: [2772, 2772] } } },
  },
  '3-1': {
    C: { b: [[90, [40.2, 40.2, 19.5], 323], [120, [29.7, 34.1, 36.1], 6559]], fw: { 0: [64.5, 35.5], 1: [56.6, 43.4], 2: [57.2, 42.8] } },
    D: { b: [[100, [13.6, 24.2, 24.2, 13.6, 7.6, 16.7], 66], [120, [11.4, 8.6, 14.3, 12.1, 23.6, 30], 140]] },
    F: { b: [[60, [56.5, 29, 7.2, 7.2], 69], [90, [21.2, 41.8, 18.8, 18.2], 170], [120, [20.5, 19.3, 29.6, 30.7], 6131]], fw: { 0: [26.2, 73.8], 1: [51.5, 48.5], 2: [66, 34], 3: [66.5, 33.5] } },
    G: { b: [[100, [18.7, 22.6, 14.2, 14.5, 15.3, 14.8], 359], [120, [9.6, 10.7, 15.4, 19.7, 20, 24.7], 5462]] },
  },
  '3-2': {
    A: { b: [[120, [10, 10.1, 19.9, 20, 20.1, 19.9], 94303]] }, // Wave 64
    C: { b: [[100, [29.3, 36.5, 34.2], 532], [120, [26.9, 28, 45.1], 199549]], fw: { 0: [51.8, 48.2], 1: [53.4, 46.6], 2: [55.5, 44.5] } },
    H: { b: [[120, [20.4, 35.2, 44.3], 1759]], fw: { 0: [52.9, 47.1], 1: [57.3, 42.7], 2: [53.5, 46.5] } }, // Wave 64
    J: { b: [[120, [13.7, 15.4, 15.6, 19.7, 21.4, 14.2], 1820]] }, // Wave 64
    K: { b: [[120, [8.9, 14.9, 13.8, 18.5, 22, 21.8], 1602]] }, // Wave 64
    L: { b: [[120, [25, 35.1, 39.9], 189185]], fw: { 0: [59.8, 40.2], 1: [57.1, 42.9], 2: [62.4, 37.6] } }, // Wave 64
  },
  '3-3': {
    A: { b: [[120, [29.8, 35.2, 35], 33725]], fw: { 0: [66.1, 33.9], 1: [71.6, 28.4], 2: [71.7, 28.3] } },
    B: { b: [[120, [26, 20.4, 24.6, 29], 1239]] },
    E: { b: [[120, [11.2, 30.2, 28.7, 29.9], 1627]] },
    G: { b: [[120, [20, 20.1, 19.9, 20, 20], 31611]] },
    K: { b: [[120, [14.9, 15.9, 21.2, 21.7, 26.3], 604]] },
    M: { b: [[120, [15.1, 24.7, 20.7, 19.8, 19.8], 29367]] },
  },
  '3-4': {
    A: { b: [[120, [25.3, 40.1, 34.6], 10958]], fw: { 0: [61.3, 38.7], 1: [63, 37], 2: [56.5, 43.5] } },
    B: { b: [[120, [24.9, 39.7, 35.4], 257]], fw: { 0: [60.9, 39.1], 1: [60.8, 39.2], 2: [58.2, 41.8] } },
    C: { b: [[120, [29.8, 35.2, 35], 10823]], fw: { 0: [65, 35], 1: [57, 43], 2: [41.9, 58.1] } },
    G: { b: [[120, [45.4, 54.6], 6956]], fw: { 0: [44.2, 22.6, 33.2], 1: [34.6, 28.3, 37.1] } },
    H: { b: [[120, [15.1, 15.1, 35.2, 34.6], 14238]], fw: { 2: [56.1, 43.9], 3: [57, 43] } },
    M: { b: [[120, [17.6, 37, 45.4], 119]], fw: { 2: [51.9, 48.1] } },
    N: { b: [[120, [24.1, 37.3, 38.6], 83]] },
    P: { b: [[120, [20.2, 19.8, 20.4, 19.7, 19.8], 22050]] },
  },
  '4-1': {
    A: { b: [[120, [33.4, 25, 41.6], 1364]], fw: { 0: [59.6, 40.4], 1: [56.3, 43.7], 2: [74.6, 25.4] } },
    C: { b: [[120, [41.8, 23.5, 34.7], 1396]], fw: { 0: [67.2, 32.8], 1: [59.5, 40.5], 2: [60.8, 39.2] } },
    D: { b: [[120, [13.8, 20.8, 14.9, 15.3, 14.7, 20.5], 2498]] },
    G: { b: [[120, [35.3, 30.8, 33.9], 1215]], fw: { 0: [52.9, 47.1], 1: [50.8, 49.2], 2: [57.3, 42.7] } },
    H: { b: [[120, [30.2, 25, 23.7, 21.1], 1344]] },
    J: { b: [[120, [15.7, 18.8, 21.4, 13.9, 15.1, 15.1], 2136]] },
  },
  '4-2': {
    A: { b: [[120, [40.1, 25.1, 34.8], 31422]], fw: { 0: [62.3, 37.7], 1: [60.4, 39.6], 2: [57.5, 42.5] } },
    B: { b: [[120, [34.5, 25.2, 40.4], 17316]], fw: { 0: [56.7, 43.3], 1: [59.9, 40.1], 2: [62.9, 37.1] } },
    C: { b: [[120, [35.5, 34.9, 29.7], 36652]], fw: { 0: [43.2, 28.7, 28.1], 1: [28.4, 28.3, 43.4], 2: [33.1, 33.2, 33.7] } },
    D: { b: [[120, [19.5, 25.6, 24.7, 30.1], 16679]] },
    E: { b: [[120, [29.6, 41, 29.4], 4326]], fw: { 0: [49.6, 31.6, 18.8], 1: [49.6, 29.8, 20.6], 2: [40, 28.8, 31.2] } },
    G: { b: [[120, [30, 35.5, 34.5], 20527]], fw: { 0: [50.7, 49.3], 1: [56.2, 43.8], 2: [57.2, 42.8] } },
    H: { b: [[120, [40.4, 25.6, 34], 4482]], fw: { 0: [59.2, 40.8], 1: [60.5, 39.5], 2: [60.7, 39.3] } },
    L: { b: [[120, [25.1, 39.9, 34.9], 41914]], fw: { 0: [60.2, 39.8], 1: [62.3, 37.7], 2: [57.3, 42.7] } },
  },
  '4-3': {
    A: { b: [[120, [28.3, 34.9, 36.8], 307]], fw: { 0: [41.4, 58.6], 1: [61.7, 38.3], 2: [57.5, 42.5] } },
    C: { b: [[120, [35.3, 35, 29.7], 2468]], fw: { 0: [53.9, 46.1], 1: [56.5, 43.5], 2: [48.7, 51.3] } },
    D: { b: [[120, [40.2, 30, 29.8], 3663]], fw: { 0: [49, 51], 1: [46.5, 53.5], 2: [49.5, 50.5] } },
    F: { b: [[120, [24.6, 25.9, 28.7, 20.8], 1377]] },
    G: { b: [[120, [36.4, 24.8, 38.8], 250]], fw: { 0: [54.9, 45.1], 1: [53.2, 46.8], 2: [58.8, 41.2] } },
    H: { b: [[120, [21.3, 19.3, 20.8, 19.4, 19.2], 4358]] },
    I: { b: [[120, [22.6, 22.1, 26.7, 28.5], 389]] },
    L: { b: [[120, [39.8, 27, 33.2], 352]], fw: { 0: [63.6, 36.4], 1: [65.3, 34.7], 2: [64.1, 35.9] } },
    N: { b: [[120, [10.6, 19.4, 19.9, 10.9, 19.9, 19.3], 3620]] },
  },
  '7-1': {
    B: { b: [[120, [36.8, 32.3, 30.8], 201]], fw: { 0: [60.8, 39.2], 1: [36.9, 63.1], 2: [54.8, 45.2] } },
    C: { b: [[120, [29.4, 32.1, 38.5], 109]] },
    D: { b: [[120, [29.9, 30.1, 25, 15], 291402]], fw: { 0: [50, 50], 1: [67.1, 32.9], 2: [59.9, 40.1] } },
    F: { b: [[120, [40.1, 25.4, 13.9, 13.1, 7.5], 2346]], fw: { 0: [64, 36], 1: [62.5, 37.5], 2: [48.2, 51.8], 3: [50.2, 49.8] } },
    G: { b: [[90, [33.7, 43.8, 22.5], 249], [120, [24.9, 35, 40.1], 289728]], fw: { 0: [59.8, 40.2], 1: [57.2, 42.8], 2: [62.3, 37.7] } },
    H: { b: [[90, [23.2, 29.7, 21.3, 16.8, 9], 155], [100, [11.6, 19.1, 27.1, 26.2, 16], 424], [120, [10, 10.1, 25, 34.9, 20], 279517]], fw: { 0: [50.3, 49.7], 1: [50.2, 49.8], 2: [60.2, 39.8], 3: [57.1, 42.9] } },
    K: { b: [[80, [48.8, 37.2, 14], 43], [100, [18.7, 49.6, 31.7], 454], [120, [20.1, 30, 49.9], 277898]] },
  },
};
/* KCB_LEG_END */
// wiki = the map's wiki rules of the node (withLeg): a rule with a source (e.g. 7-1 B P3, 4-3 I P1) replaces the default
// 「<area page>/<map> <node>マス（ships）」 head of that comp's text
function kcLeg(map, node, wiki = []) {
  const d = KCB_LEG[map][node];
  // per-phase tables (ph) are written per KCB band; they are looked up by the band's maxHq (never by the post-merge position)
  const phAt = (tbl, maxHq) => tbl[d.b.findIndex((x) => x[0] === maxHq)];
  const bands = d.b.map(([maxHq, w, n], j) => ({ maxHq, w, n, ...(d.ph ? { key: JSON.stringify([w, ...['pre', 'final', 'post'].map((p) => d.ph[p][j]), d.ph.n.pre[j], d.ph.n.final[j]]) } : {}) }));
  const lbl = (j) => (j === 0 ? `HQ≤${bands[0].maxHq}` : `${bands[j - 1].maxHq + 1}~${bands[j].maxHq}`);
  const fw = d.fw || {};
  return kcBandRules(map, node, bands, (idx, c, range) => {
    const txt = bands.map((b, j) => `${lbl(j)} ${b.n === KC_N_WIKI ? 'wiki 等权（无 KCNav 样本）' : b.w[idx] > 0 ? `${b.w[idx]}%` : `0（0/${b.n}）`}`).join(' / ');
    const w = wiki.find((x) => x.idx === idx && x.source);
    return `${w ? w.source : `${legSrc(map)}/${map} ${node}マス（${shipsName15(c.ships)}）`}；${KC_LEG} ${txt}${range ? `；出现范围 ${range}` : ''}${fw[idx] ? `；阵型 ${fw[idx].join('/')}` : ''}`;
  }).map((r) => {
    let out = fw[r.idx] ? { ...r, formationWeights: fw[r.idx].slice() } : r;
    // optional gauge phases (2-5 O): ph = { pre / final / post: [[% by comp idx] per band], n: { pre / final: [battles per band] } };
    // n = the battles behind each band's phase shares: 2-5 O pre / post per band (768 / 18530), final pooled over both bands (the
    // final shares do not differ by HQ band, P5 36.1 % of 108 vs 29.2 % of 2664, |z| 1.5 < 3 -> one pooled 29.5 / 70.5 % share and
    // its pooled n 2772 in both bands)
    // the band weight (phase 'all') stays the all-record share, each phase draws its own share; a comp with no share in a phase
    // in any band leaves that phase (phases); per-phase rateN via nByPhase
    if (d.ph) {
      const phs = ['pre', 'final', 'post'].filter((p) => d.ph[p].some((w) => w[r.idx] > 0));
      out = {
        ...out,
        ...(phs.length < 3 ? { phases: phs } : {}),
        weightByHq: out.weightByHq.map((b) => {
          const wbp = Object.fromEntries(phs.map((p) => { const w = phAt(d.ph[p], b.maxHq)[r.idx]; return [p, w > 0 ? w : b.weight]; }));
          return { ...b, weightByPhase: wbp };
        }),
        rateN: out.rateN.map((x) => ({ ...x, nByPhase: { pre: phAt(d.ph.n.pre, x.maxHq), post: phAt(d.ph.n.pre, x.maxHq), final: phAt(d.ph.n.final, x.maxHq) } })),
        source: `${out.source}；${phs.length < 3 ? `仅 ${phs.join(' / ')} 阶段；` : ''}分阶段 ${['pre', 'final', 'post'].map((p) => `${p} ${d.ph[p].map((w) => `${w[r.idx]}%`).join(' / ')}`).join('；')}`,
      };
    }
    return out;
  });
}
// Wave 38: 3-5 checked against KCNav (2026-06-01~11-30; data/kcnav/3-5.json). Queries per node: HQ <= 84 / 85~89 / 90~99 / >= 100
// (the wiki's thresholds) x phase (pre = cleared=0&minGaugeLevel=2, final = cleared=0&maxGaugeLevel=1, post = cleared=1 at HQ >= 100).
// Below HQ 90 KCNav has few battles (0~64 per node and phase), so the wiki rules stay wherever a band has < 25 battles. Findings:
//   * the wiki HQ thresholds hold (no record of a comp beyond its bound except: K パターン3 6 of 115 at HQ 90~99, H パターン3 4 of
//     98 at 85~99, G パターン3 102 of 6446 at >= 100 and G パターン4 (final) 87 of 4925 at >= 100 -> bounds widened, measured shares;
//     single records beyond a bound (F P3, H P6, K P4: 1~2 each) are treated as noise);
//   * new bounds: B パターン3 (idx0) never at HQ <= 99 (0 / 531) -> minHq 100, パターン1 27.3 % <= 99 vs 0.9 % >= 100; D idx1 / idx2
//     never at HQ >= 100 (0 / 13693) -> maxHq 99; E パターン(idx0) never in 448 pre battles (all HQ >= 90) -> maxHq 89;
//   * G パターン3 (idx0) is 軽巡ヘ級elite (zh), not ホ級elite (ww / en): 151 KCNav records, see the G rule above;
//   * final = post (ww「ゲージ破壊後…最終形態固定」; at HQ >= 100 every node's final and post pools agree, |z| < 3); B / D have no phase
//     split (pre / final / post within |z| < 3, except B idx1 2.1 / 2.6 / 1.0 %: HQ mix inside the >= 100 band).
// Bands without a KCNav sample (wiki equal weights) carry rateN n = KC_N_WIKI = 1: sortie.js ignores n <= 0 (it would fall back to
// rateNDefault 200, tau 66.7, for the non-uniform phase-'all' weights), while n = 1 gives tau_r = max(6, 100 / 101) = 6 = the wiki
// prior strength, the same as pre / final at that HQ. (KC_N_WIKI is declared above KCB_LEG, which uses it.)
// KC35[node] = { f: share of pre records at HQ >= 100 (phase 'all' base weight = share x f, final / post comps x (1 - f); nodes
// without phases: f = null), n: [[maxHq, battles]] per band (KC_N_WIKI = no KCNav sample: wiki equal weights; n = pre / all, nf = final / post battles per band -> rateN nByPhase), comps: [{ idx, ph: 'pre' |
// 'fin' | null, w: [[maxHq, % within the phase]], bounds? { minHq / maxHq (undefined = drop the wiki bound) }, fw?, note }] }
const KC35 = {
  B: { f: null, n: [[99, 531], [120, 19163]], comps: [
    { idx: 0, w: [[99, 33.8], [120, 33.8]], bounds: { minHq: 100 }, fw: [100, 0.1], note: 'HQ≤99 0（0/531）/ ≥100 33.8%；阵型 単縦 6473 / 複縦 0' },
    { idx: 1, w: [[99, 27.3], [120, 0.9]], note: 'HQ≤99 27.3% / ≥100 0.9%' },
    { idx: 2, w: [[99, 72.7], [120, 65.3]], fw: [60.5, 39.5], note: 'HQ≤99 72.7% / ≥100 65.3%；阵型 単縦 / 複縦 60.5 / 39.5' },
  ] },
  D: { f: null, n: [[89, 34], [99, 187], [120, 13693]], comps: [
    { idx: 0, w: [[89, 24.6], [99, 24.6], [120, 34.5]], note: 'HQ≤89 0（0/34）/ 90~99 24.6% / ≥100 34.5%（ww minHq 90 成立）' },
    { idx: 1, w: [[89, 38.2], [99, 6.4], [120, 6.4]], bounds: { maxHq: 99 }, note: 'HQ≤89 38.2% / 90~99 6.4% / ≥100 0（0/13693）' },
    { idx: 2, w: [[89, 23.5], [99, 4.8], [120, 4.8]], bounds: { maxHq: 99 }, note: 'HQ≤89 23.5% / 90~99 4.8% / ≥100 0（0/13693）' },
    { idx: 3, w: [[89, 38.2], [99, 26.2], [120, 24.5]], note: 'HQ≤89 38.2% / 90~99 26.2% / ≥100 24.5%' },
    { idx: 4, w: [[89, 38], [99, 38], [120, 41]], note: 'HQ≤89 0（0/34）/ 90~99 38.0% / ≥100 41.0%（ww minHq 90 成立）' },
  ] },
  E: { f: 0.471, n: [[84, KC_N_WIKI], [89, KC_N_WIKI], [120, 448]], nf: [KC_N_WIKI, KC_N_WIKI, 496], comps: [
    { idx: 0, ph: 'pre', w: [[84, 50], [89, 33.3], [120, 33.3]], bounds: { maxHq: 89 }, note: '磨血期 HQ≥90 0（0/448）；HQ≤89 无 KCNav 数据（ww 等权）' },
    { idx: 1, ph: 'pre', w: [[84, 50], [89, 33.3], [120, 39.7]], note: '磨血期 HQ≥90 39.7%（HQ≤89 无数据，ww 等权）' },
    { idx: 2, ph: 'pre', w: [[84, 33.3], [89, 33.3], [120, 60.3]], note: '磨血期 HQ≥90 60.3%（ww minHq 85）' },
    { idx: 3, ph: 'fin', w: [[84, 100], [120, 100]], note: '最終形態 / 破图后 HQ≤84（无 KCNav 数据，ww）' },
    { idx: 4, ph: 'fin', w: [[84, 100], [120, 100]], note: '最終形態 / 破图后 HQ≥100 496/496' },
  ] },
  F: { f: 0.556, n: [[84, 48], [120, 7729]], nf: [KC_N_WIKI, 5994], comps: [
    { idx: 0, ph: 'pre', w: [[84, 41.7], [120, 41.7]], note: '磨血期 HQ≤84 41.7%（n=48）；HQ 90~99 2/263 视为噪声（ww maxHq 84）' },
    { idx: 1, ph: 'pre', w: [[84, 58.3], [120, 39.8]], note: '磨血期 HQ≤84 58.3% / 85~120 39.8%' },
    { idx: 2, ph: 'pre', w: [[84, 60.2], [120, 60.2]], note: '磨血期 HQ≤84 0（0/48，ww minHq 85）/ 85~120 60.2%' },
    { idx: 3, ph: 'fin', w: [[120, 100]], note: '最終形態 / 破图后 100%（5994/5994）' },
  ] },
  G: { f: 0.567, n: [[99, 81], [120, 6446]], nf: [17, 4925], comps: [
    { idx: 0, ph: 'pre', w: [[99, 60.5], [120, 1.6]], bounds: { maxHq: undefined }, note: '磨血期 HQ≤99 60.5% / ≥100 1.6%（102/6446，ww 的 HQ≤99 放宽）' },
    { idx: 1, ph: 'pre', w: [[99, 39.5], [120, 98.4]], fw: [61, 39], note: '磨血期 HQ≤99 39.5% / ≥100 98.4%；阵型 単縦 / 複縦 61 / 39' },
    { idx: 2, ph: 'fin', w: [[99, 100], [120, 1.8]], bounds: { maxHq: undefined }, note: '最終形態 / 破图后 HQ≤99 17/17（n<25，同 ww）/ ≥100 1.8%（87/4925，ww 的 HQ≤99 放宽）' },
    { idx: 3, ph: 'fin', w: [[99, 98.2], [120, 98.2]], note: '最終形態 / 破图后 HQ≤99 0（0/17，ww minHq 100）/ ≥100 98.2%' },
  ] },
  H: { f: 0.408, n: [[84, KC_N_WIKI], [99, 98], [120, 2390]], nf: [KC_N_WIKI, 28, 3466], comps: [
    { idx: 0, ph: 'pre', w: [[84, 63.3], [99, 63.3], [120, 66.6]], note: '磨血期 85~99 63.3% / ≥100 66.6%（ww minHq 85）' },
    { idx: 1, ph: 'pre', w: [[84, 32.7], [99, 32.7], [120, 33.4]], note: '磨血期 85~99 32.7% / ≥100 33.4%（ww minHq 85）' },
    { idx: 2, ph: 'fin', w: [[120, 100]], note: '最終形態 / 破图后 HQ≥85 100%（3493 场；HQ 90~99 另有 1 场 P6 视为噪声）' },
    { idx: 3, ph: 'pre', w: [[84, 50], [99, 4.1], [120, 4.1]], bounds: { maxHq: 99 }, note: '磨血期 HQ≤84 ww 等权（KCNav 3/6）/ 85~99 4.1%（4/98，ww 的 HQ≤84 放宽到 99）/ ≥100 0（0/2390）' },
    { idx: 4, ph: 'pre', w: [[84, 50], [120, 50]], note: '磨血期 HQ≤84 ww 等权（KCNav 3/6）' },
    { idx: 5, ph: 'fin', w: [[120, 100]], note: '最終形態 / 破图后 HQ≤84（无 KCNav 数据，ww）' },
  ] },
  K: { f: 0.518, n: [[89, KC_N_WIKI], [99, 115], [120, 7666]], nf: [KC_N_WIKI, 34, 7139], comps: [
    { idx: 0, ph: 'pre', w: [[89, 50], [99, 5.2], [120, 5.2]], bounds: { maxHq: 99 }, note: '磨血期 HQ≤89 ww 等权（KCNav 2/4）/ 90~99 5.2%（6/115，ww 的 HQ≤89 放宽到 99）/ ≥100 0（0/7666）' },
    { idx: 1, ph: 'pre', w: [[89, 35.7], [99, 35.7], [120, 40.1]], note: '磨血期 90~99 35.7% / ≥100 40.1%（ww minHq 90）' },
    { idx: 2, ph: 'pre', w: [[89, 50], [99, 59.1], [120, 59.9]], note: '磨血期 HQ≤89 ww 等权 / 90~99 59.1% / ≥100 59.9%' },
    { idx: 3, ph: 'fin', w: [[120, 100]], note: '最終形態 / 破图后 HQ≥90 100%（7172 场；HQ 90~99 另有 1 场 P4 视为噪声）' },
    { idx: 4, ph: 'fin', w: [[120, 100]], note: '最終形態 / 破图后 HQ≤89（无 KCNav 数据，ww）' },
  ] },
};
function kc35(node) {
  const d = KC35[node];
  const rateN = d.n.map(([maxHq, n], j) => ({ maxHq, n, ...(d.nf ? { nByPhase: { pre: n, final: d.nf[j], post: d.nf[j] } } : {}) }));
  return d.comps.map((c) => {
    const phases = c.ph === 'pre' ? ['pre'] : c.ph === 'fin' ? ['final', 'post'] : null;
    const scale = c.ph === 'pre' ? d.f : c.ph === 'fin' ? 1 - d.f : 1;
    const weightByHq = c.w.map(([maxHq, s]) => ({
      maxHq, weight: Math.round(s * scale * 100) / 100,
      ...(phases ? { weightByPhase: Object.fromEntries(phases.map((p) => [p, s])) } : {}),
    }));
    return { idx: c.idx, ...(c.bounds || {}), weightByHq, rateN: rateN.map((x) => ({ ...x, ...(x.nByPhase ? { nByPhase: { ...x.nByPhase } } : {}) })), ...(c.fw ? { formationWeights: c.fw.slice() } : {}), note: c.note };
  });
}
// the wiki rules first, then the KCNav rules (source = the wiki rule's source of the same idx + the KCNav note)
const with35 = (rules) => {
  const out = { ...rules };
  for (const node of Object.keys(KC35)) {
    const wiki = rules[node] || [];
    out[node] = [...wiki, ...kc35(node).map(({ note, ...r }) => {
      const w = wiki.find((x) => x.idx === r.idx && x.source);
      return { ...r, source: `${w ? w.source : `${SRC_35} ${node}マス`}；${KC_LEG} ${note}` };
    })];
  }
  return out;
};
// the map's wiki rules (formation fixes etc., applied first) + the KCNav band rules of every node in KCB_LEG[map]
const withLeg = (map, rules = {}) => {
  const out = { ...rules };
  for (const node of Object.keys(KCB_LEG[map] || {})) out[node] = [...(rules[node] || []), ...kcLeg(map, node, rules[node])];
  return out;
};

const COMP_RULES_BY_MAP = {
  // Wave 64: every battle node of 1-1 ~ 1-4, 3-3, 3-4, 4-1 ~ 4-3 (except 4-1 E: n < 50) and 7-1 draws the KCNav shares (KCB_LEG, see the
  // Wave 64 note above KCB_LEG)
  '1-1': withLeg('1-1'),
  '1-2': withLeg('1-2'),
  '1-3': withLeg('1-3'),
  // Wave 51 (audit20 F1) had fixed 1-4 L to wikiwiki「司令部Lv120の場合のボス編成各出現確率」パターン1~4 約20% / パターン5~6 約10%
  // (map_nodes idx 0~5 = パターン1~6). Wave 64: L draws the KCNav single band like every other 1-4 node -- it agrees with the wiki
  // (20.2 / 20.2 / 19.4 / 20.2 / 10.2 / 9.9 %, n=38514; survey HQ <= 60 vs >= 95 max |z| 0.9).
  '1-4': withLeg('1-4', {
    // Wave 64: 1-4 H idx 1 / idx 2 = wikiwiki パターン2 (EXP 120) / パターン3「パターン2と同じ」(EXP 130; zh lists the same third row,
    // 輪形, EXP 130; en lists two patterns): the same ships, equipment and formation, so KCNav cannot tell them apart -- its P2 + P3
    // records (19089 of 31873 battles, 59.9 %) are split equally between idx 1 and idx 2 (29.9 % each; battle results are identical)
    H: [1, 2].map((idx) => ({ idx, source: `${legSrc('1-4')}/1-4 Hマス パターン${idx + 1}（軽母ヌ級×2、重巡リ級、軽巡ヘ級、駆逐ロ級×2；wikiwiki パターン3「パターン2と同じ」（EXP 120 / 130），舰船、装备、阵型相同，KCNav 无法区分：P2 + P3 共 19089 场（59.9%），两者各半）` })),
  }),
  '1-5': Object.fromEntries(['A', 'C', 'D', 'E', 'F', 'H', 'I', 'J'].map((node) => [node, kc15(node)])),
  '2-1': withLeg('2-1'),
  '2-2': withLeg('2-2'),
  '2-4': withLeg('2-4'),
  '3-2': withLeg('3-2'),
  '1-6': withLeg('1-6', {
    // Wave 19: wikiwiki 1-6 Bマス 敵編成表 is 単縦 for all 5 patterns (rowspan=5). Only パターン1
    // (1555,1575,1501×4) has a local live 複縦 observation (battle 1795287197565, 1 of 6 battles), so the
    // Double Line addition is kept for idx0 only; idx1~4 revert to wikiwiki 単縦.
    B: [{ idx: 0, addFormations: [2] }],
  }),
  '2-3': withLeg('2-3', {
    // Wave 19: wikiwiki 2-3 J/K パターン1 = 単縦 only; パターン2~5 rowspan「単縦 / 複縦」(K パターン4 = 単縦 / 輪形 already in data).
    // idx0 (パターン1) Double Line removed; idx2 (パターン3) keeps the wikiwiki 複縦.
    // Wave 38: + KCNav HQ bands (KCB_LEG, withLeg); J / K formation weights follow the wiki lists above.
    J: [{ idx: 2, addFormations: [2] }],
    K: [{ idx: 2, addFormations: [2] }],
  }),
  '2-5': withLeg('2-5', {
    // Wave 19: wikiwiki 2-5 Cマス 陣形 cell「[rs5]単縦 / 輪形」covers all 5 patterns -> NO 複縦 (removed); idx4 (パターン5) gains 輪形 (3).
    C: [{ idx: 4, addFormations: [3] }],
    // Wave 19: wikiwiki 2-5 Jマス 陣形 cell「[rs4]単縦 / 複縦 / 梯形」covers all 4 patterns -> [1,2,4] for every pattern
    // (en.kancollewiki agrees; the per-pattern subsets in map_nodes.json came from the zh scrape).
    J: [0, 1, 2, 3].map((idx) => ({ idx, setFormations: [1, 2, 4] })),
  }),
  '3-1': withLeg('3-1', {
    B: [0, 1].map((idx) => ({ idx, addFormations: [2] })),
  }),
  '3-5': with35({
    // wikiwiki 3-5 備考: 「ゲージ破壊後のボス艦隊は最終形態固定。道中艦隊(EFGHマス)も同様。」
    // Wave 19: wikiwiki 3-5 Bマス: パターン3 (idx0) & パターン2 (idx2) = 単縦 / 複縦, パターン1 (idx1) = 単縦 only -> rule kept for idx0 only.
    B: [{ idx: 0, addFormations: [2] }],
    D: [
      { idx: 0, minHq: 90, source: `${SRC_35} Dマス パターン5（空母ヲ級改flagship 1565 + ヲ級fs×2）司令部Lv90~120` },
      { idx: 4, minHq: 90, source: `${SRC_35} Dマス パターン4（空母ヲ級fs白 + ヲ級fs + ロ級後期型×2）司令部Lv90~120` },
    ],
    E: [
      { idx: 0, phases: ['pre'], source: `${SRC_35_KCWIKI} E点「北方遊撃部隊」表第1编成（ル級fs×2+イ級後期型×3+カ級elite；wikiwiki.jp 未单列该条目，按前哨战保留且不限HQ）` },
      { idx: 1, phases: ['pre'], source: `${SRC_35} Eマス パターン4 司令部Lv1~120` },
      { idx: 2, phases: ['pre'], minHq: 85, source: `${SRC_35} Eマス パターン1 司令部Lv85~120（HTML rowspan=2 覆盖 P1/P2）` },
      // Wave 19: escorts corrected to wikiwiki/en 駆逐ロ級後期型×2 (1576); map_nodes.json (zh.kcwiki scrape) had 駆逐イ級後期型 (1575).
      { idx: 3, phases: ['final', 'post'], maxHq: 84, ships: [1560, 1529, 1529, 1576, 1576, 1534], source: `${SRC_35} Eマス パターン3 最終形態 司令部Lv1~84（軽母ヌ級fs、ル級fs×2、駆逐ロ級後期型×2、カ級fs；「ゲージ破壊後の道中艦隊EFGHマスも最終形態固定」；zh 误作イ級後期型，按 wikiwiki/en 修正）` },
      { idx: 4, phases: ['final', 'post'], minHq: 85, source: `${SRC_35} Eマス パターン2 最終形態 司令部Lv85~120（HTML rowspan=2 继承 P1 的 85~120；「ゲージ破壊後の道中艦隊EFGHマスも最終形態固定」）` },
    ],
    F: [
      { idx: 0, phases: ['pre'], maxHq: 84, source: `${SRC_35} Fマス パターン3 司令部Lv1~84` },
      { idx: 1, phases: ['pre'], source: `${SRC_35} Fマス パターン4 司令部Lv1~120` },
      { idx: 2, phases: ['pre'], minHq: 85, source: `${SRC_35} Fマス パターン1 司令部Lv85~120（HTML rowspan=2 覆盖 P1/P2）` },
      { idx: 3, phases: ['final', 'post'], source: `${SRC_35} Fマス パターン2 最終形態（HTML rowspan=2 继承 P1 的 85~120，表内唯一最終形態；「ゲージ破壊後の道中艦隊EFGHマスも最終形態固定」）` },
    ],
    G: [
      // Wave 19 had corrected the 4th ship to wikiwiki/en 軽巡ホ級elite (1518). Wave 38: KCNav (2026-06-01~11-30) records this pattern
      // 151 times, always with 軽巡ヘ級elite (1519, = zh / map_nodes.json), and the 1518 variant never -> the zh ships are kept.
      { idx: 0, phases: ['pre'], maxHq: 99, source: `${SRC_35} Gマス パターン3 司令部Lv1~99（重巡リ級fs、リ級elite、軽巡ト級elite、軽巡ヘ級elite、イ級後期型×2；wikiwiki/en 写作ホ級elite，KCNav 151 场全部为ヘ級elite 1519 = zh）` },
      { idx: 1, phases: ['pre'], source: `${SRC_35} Gマス パターン1 司令部Lv1~120` },
      { idx: 2, phases: ['final', 'post'], maxHq: 99, source: `${SRC_35} Gマス パターン4 最終形態 司令部Lv1~99（HTML rowspan=2 继承 P3 的 1~99；「ゲージ破壊後の道中艦隊EFGHマスも最終形態固定」）` },
      { idx: 3, phases: ['final', 'post'], minHq: 100, source: `${SRC_35} Gマス パターン2 最終形態 司令部Lv100~120（「ゲージ破壊後の道中艦隊EFGHマスも最終形態固定」）` },
    ],
    H: [
      { idx: 0, phases: ['pre'], minHq: 85, source: `${SRC_35} Hマス パターン1 北方棲姫（前哨戦 強 1587、制空134） 司令部Lv85~120（HTML rowspan=3 覆盖 P1/P2/P3）` },
      { idx: 1, phases: ['pre'], minHq: 85, source: `${SRC_35} Hマス パターン2 北方棲姫（前哨戦 強 1587、制空221） 司令部Lv85~120（HTML rowspan=3 继承 P1 的 85~120）` },
      { idx: 2, phases: ['final', 'post'], minHq: 85, source: `${SRC_35} Hマス パターン3 最終形態 北方棲姫（最終形態 強 1588、制空254） 司令部Lv85~120（HTML rowspan=3 继承 P1 的 85~120；「ゲージ破壊後の道中艦隊EFGHマスも最終形態固定」）` },
      { idx: 3, phases: ['pre'], maxHq: 84, source: `${SRC_35} Hマス パターン4 北方棲姫（前哨戦 弱 1589、制空130） 司令部Lv1~84（HTML rowspan=3 覆盖 P4/P5/P6）` },
      { idx: 4, phases: ['pre'], maxHq: 84, source: `${SRC_35} Hマス パターン5 北方棲姫（前哨戦 弱 1589、制空217） 司令部Lv1~84（HTML rowspan=3 继承 P4 的 1~84；补录自 wikiwiki）` },
      { idx: 5, phases: ['final', 'post'], maxHq: 84, source: `${SRC_35} Hマス パターン6 最終形態 北方棲姫（最終形態 弱 1590、制空250） 司令部Lv1~84（HTML rowspan=3 继承 P4 的 1~84；「ゲージ破壊後の道中艦隊EFGHマスも最終形態固定」；补录自 wikiwiki）` },
    ],
    K: [
      { idx: 0, phases: ['pre'], maxHq: 89, source: `${SRC_35} Kマス パターン3（駆逐イ級後期型） 司令部Lv1~89（HTML rowspan=2 覆盖 P3/P4）` },
      { idx: 1, phases: ['pre'], minHq: 90, source: `${SRC_35} Kマス パターン1（駆逐ロ級後期型+ル級flagship） 司令部Lv90~120（HTML rowspan=2 覆盖 P1/P2）` },
      { idx: 2, phases: ['pre'], source: `${SRC_35} Kマス パターン5（戦艦タ級flagship） 司令部Lv1~120` },
      { idx: 3, phases: ['final', 'post'], minHq: 90, source: `${SRC_35} Kマス パターン2 最終形態（輸送ワ級flagship×2+タ級flagship+ニ級後期型×2） 司令部Lv90~120（HTML rowspan=2 继承 P1 的 90~120；「ゲージ破壊後のボス艦隊は最終形態固定」）` },
      { idx: 4, phases: ['final', 'post'], maxHq: 89, source: `${SRC_35} Kマス パターン4 最終形態（輸送ワ級flagship×2+タ級flagship+ハ級後期型×2） 司令部Lv1~89（HTML rowspan=2 继承 P3 的 1~89；「ゲージ破壊後のボス艦隊は最終形態固定」；补录自 wikiwiki）` },
    ],
  }),
  '7-2-1': {
    // wikiwiki 7-2 G: NO HQ column. Patterns 1-3 (with Transport Wa-class) pre-clear; Patterns 4-6 (no Wa-class) post-clear.
    // Wave 33e follow-up (KCNav, see KC_72 above): gauge-1 G pre n=2330 (HQ <= 106 n=272 / 107~119 n=406 / 120 n=1652), final
    // n=1135 (<= 106 n=124 / 107~119 n=202 / 120 n=809); post = gauge 1 destroyed = every gauge-2 G record (pre + final + post
    // n=2356: <= 106 n=808 / 107~119 n=472 / 120 n=1076). G721 above.
    ...B72,
    E: E72([14.4, 34.7, 26.4, 24.5], 2347, 1),
    G: G721,
  },
  '7-2-2': {
    // Wave 19 (P3): 7-2-2 is the 2nd-gauge stage, i.e. the 1st gauge (G) is already destroyed, so wikiwiki 7-2 G
    // 「クリア後」patterns 4~6 (no 輸送ワ級; idx 1/3/5) are the only ones that can appear here, independent of the M-gauge phase.
    // (KCNav gauge 2 G: only these three, 1716 + 227 + 413 battles; phase differences = HQ mix -> HQ bands for every phase, except HQ <= 106 post (G722 above).)
    // wikiwiki 7-2 M: 「ゲージ消滅後はパターン8のみ／ゲージ攻略中は司令部Lv依存：Lv106以下は全パターン出現、Lv107以上はパターン1~7のみ」
    // IMPORTANT: In map_nodes.json (sorted by EXP ascending 500..580), idx 0 (EXP 500, 1616+1762+1594 ネ級無印, AP 177/AS 266)
    // is wikiwiki パターン8, and idx 1..7 (EXP 510..580, 重巡ネ級elite 1595) are wikiwiki パターン1..7!
    // Wave 33e follow-up (KCNav): ww's HQ rule holds (P8 0 of 2489 battles at HQ >= 107) but the pools are far from 「全パターン」:
    // see KC_72 / M72_SPEC above (pre <= 106 n=282 / 107~119 n=462 / 120 n=2027; final n=42 / 89 / 288; post n=23 / 90 / 263).
    // wikiwiki 7-2 H has NO HQ column and NO gauge-phase split; KCNav H mirrors M (see KC_72) -> M's bands.
    ...B72,
    E: E72([14.6, 34.5, 25.9, 25], 1733, 2),
    G: [
      ...[0, 2, 4].map((idx) => ({ idx, drop: true, source: `${SRC_72} Gマス パターン${idx / 2 + 1}（ゲージ攻略中のみ；第2ゲージ海域では出現しない）` })),
      ...G722,
    ],
    H: M72('H', 'H 与 M 逐编成一致（H 磨血期 n=269 各 HQ 段与 M 的差 |z|<3，最終形態 n=31，破图后 n=25 只有パターン8）→ 用 M 的分段'),
    // I: P1 (no リ級fs; 1555 flagship) only at HQ <= 106 (70 of 318; 1 of 2571 at >= 107); 107~119 = 120 -> bands <= 106 / 107~120
    I: [
      { idx: 0, maxHq: 106, formationWeights: [78.9, 21.1], weightByHq: [{ maxHq: 106, weight: 22 }, { maxHq: 120, weight: 22 }], source: `${SRC_72} Iマス パターン（ヘ級fs、ホ級fs、ロ級後期型、イ級×3）；${KC_72} HQ≤106 22.0%（n=318）/ 107 以上 1/2571；阵型 単縦/梯形 78.9/21.1` },
      { idx: 1, formationWeights: [64.5, 35.5], weightByHq: [{ maxHq: 106, weight: 31.8 }, { maxHq: 120, weight: 30.3 }], source: `${SRC_72} Iマス パターン（リ級fs、ヘ級fs、ホ級fs、イ級×2）；${KC_72} HQ≤106 31.8% / 107~120 30.3%（n=2571）；阵型 64.5/35.5` },
      { idx: 2, formationWeights: [64.7, 35.3], weightByHq: [{ maxHq: 106, weight: 22 }, { maxHq: 120, weight: 29.5 }], source: `${SRC_72} Iマス パターン（リ級fs、ヘ級fs、ホ級fs、ロ級後期型×2、イ級）；${KC_72} HQ≤106 22.0% / 107~120 29.5%；阵型 64.7/35.3` },
      { idx: 3, formationWeights: [76.1, 23.9], weightByHq: [{ maxHq: 106, weight: 24.2 }, { maxHq: 120, weight: 40.2 }], source: `${SRC_72} Iマス パターン（リ級fs、ヘ級fs、ホ級fs、ロ級後期型×3）；${KC_72} HQ≤106 24.2% / 107~120 40.2%；阵型 76.1/23.9` },
    ],
    M: M72('M', ''),
  },
  '3-3': withLeg('3-3'),
  '3-4': withLeg('3-4'),
  // Wave 19 had added wikiwiki 複縦 to every 4-1 Hマス pattern (addFormations [2]; zh: 単縦 only). Wave 64: KCNav shows 単縦 only
  // (1344 of 1344 battles, every pattern) -> the rule is gone, the zh 単縦 of map_nodes.json is kept (like 4-3 I P1)
  '4-1': withLeg('4-1'),
  '4-2': withLeg('4-2'),
  '4-3': withLeg('4-3', {
    // Wave 19 had set wikiwiki / en 複縦 on 4-3 Iマス パターン1 (タ級fs、タ級elite、ヌ級elite、ホ級elite、ロ級後期型×2; zh scrape: 輪形).
    // Wave 64: KCNav (2026-06-01~11-30) records this pattern 88 times, always 輪形 (0 複縦) -> the zh 輪形 of map_nodes.json is kept
    // (the setFormations [2] rule is gone), like 3-5 G P3's ships in Wave 38.
    I: [{ idx: 0, source: `${legSrc('4-3')}/4-3 Iマス パターン1（戦艦タ級flagship、タ級elite、軽母ヌ級elite、軽巡ホ級elite、駆逐ロ級後期型×2；輪形 = zh，wikiwiki / en 写作複縦，KCNav 88 场全部为輪形）` }],
  }),
  '7-1': withLeg('7-1', {
    // Wave 19 had changed 7-1 Bマス パターン3 to wikiwiki / en 軽巡ホ級flagship (1554) (軽母ヌ級fs、リ級fs×2、…、ロ級後期型×2; zh scrape:
    // 軽巡ヘ級flagship 1555). Wave 64: KCNav (2026-06-01~11-30) records this pattern 62 times, always with ヘ級flagship 1555 (the
    // 1554 variant never) -> the zh ships of map_nodes.json are kept (the ships rule is gone), like 3-5 G P3 in Wave 38.
    B: [{ idx: 2, source: `${legSrc('7-1')}/7-1 Bマス パターン3（軽母ヌ級flagship、重巡リ級flagship×2、軽巡ヘ級flagship、駆逐ロ級後期型×2；ヘ級flagship = zh，wikiwiki / en 写作ホ級flagship 1554，KCNav 62 场全部为ヘ級flagship 1555）` }],
  }),
};

function cloneMapNodes(baseMapId, overrides = {}, ruleMapId = baseMapId) {
  const src = RAW_MAP_NODES[baseMapId];
  const maelForMap = MAELSTROM_TABLE[baseMapId] || {};
  const extraForMap = EXTRA_COMPS_BY_MAP[ruleMapId] || {};
  const rulesForMap = COMP_RULES_BY_MAP[ruleMapId] || {};
  const nodes = {};
  for (const [k, v] of Object.entries(src.nodes)) {
    const ml = maelForMap[k];
    const maelFields = ml
      ? { maelstromCap: ml.cap, maelstromRate: ml.rate, maelstromStrongRate: ml.strongRate }
      : {};
    // Phase L (design_lbas §3.2): enemy combined-fleet comps carry escort: [ids] (main fleet = ships); copied like ships
    let comps = v.comps ? v.comps.map((c) => ({ ...c, formations: c.formations ? c.formations.slice() : [c.formation || 1], ...(c.escort ? { escort: c.escort.slice() } : {}) })) : v.comps;
    if (Array.isArray(comps) && Array.isArray(extraForMap[k])) {
      for (const ec of extraForMap[k]) comps.push({ ...ec, ships: ec.ships.slice(), formations: ec.formations.slice(), ...(ec.escort ? { escort: ec.escort.slice() } : {}) });
    }
    const nodeRules = rulesForMap[k];
    if (Array.isArray(comps) && Array.isArray(nodeRules)) {
      // Rule fields (Wave 19): addFormations (union), setFormations (replace the formation list outright),
      // ships (replace a wrongly-typed escort with the wikiwiki ship IDs; must keep the same length),
      // drop (remove the pattern from this map variant after all idx-based rules are applied).
      const dropIdx = new Set();
      for (const r of nodeRules) {
        if (r.idx >= 0 && r.idx < comps.length) {
          const { idx, addFormations, setFormations, ships, drop, ...meta } = r;
          let nextForms = comps[idx].formations;
          if (Array.isArray(setFormations)) nextForms = setFormations.slice();
          if (Array.isArray(addFormations)) {
            nextForms = [...new Set([...(nextForms || [comps[idx].formation || 1]), ...addFormations])];
          }
          const nextShips = Array.isArray(ships) ? ships.slice() : comps[idx].ships;
          const nextFormation = Array.isArray(setFormations) ? setFormations[0] : comps[idx].formation;
          comps[idx] = { ...comps[idx], ...meta, ships: nextShips, formations: nextForms, formation: nextFormation };
          if (drop) dropIdx.add(idx);
        }
      }
      if (dropIdx.size) comps = comps.filter((_, i) => !dropIdx.has(i));
    }
    nodes[k] = { ...v, ...(comps ? { comps } : {}), ...maelFields, ...(overrides[k] || {}) };
  }
  for (const [k, v] of Object.entries(overrides)) {
    if (!nodes[k]) nodes[k] = { ...v };
  }
  return nodes;
}

const MAPS = {
  '1-1': {
    id: '1-1', name: '1-1 镇守府正面海域', targetAirAS: 0, targetAirASPlus: 0, losCn: 0, losReq: 0,
    nodes: cloneMapNodes('1-1', { B: { isDeadEnd: true } }),
    route(cur, fleet) {
      const c = fleetCounts(fleet);
      switch (cur) {
        case 'START': return 'A';
        case 'A': {
          const pC = [0.80, 0.80, 0.75, 0.70, 0.65, 0.60, 0.55][Math.min(6, c.n)] || 0.55;
          return prob(pC, 'C', 'B');
        }
        default: return null;
      }
    },
  },

  '1-2': {
    id: '1-2', name: '1-2 南西诸岛外海', targetAirAS: 0, targetAirASPlus: 0, losCn: 0, losReq: 0,
    // Per wiki: B-C is dead end; A-D-E is 3-battle boss route (D -> E)
    nodes: cloneMapNodes('1-2', { C: { isDeadEnd: true } }),
    route(cur, fleet) {
      const c = fleetCounts(fleet);
      switch (cur) {
        case 'START': {
          if (c.n <= 5 && c.DD + c.DE === 4) return 'A';
          const pA = c.n <= 3 ? 0.70 : c.n === 4 ? 0.60 : c.n === 5 ? 0.50 : 0.40;
          return prob(pA, 'A', 'B');
        }
        case 'B': return 'C';
        case 'D': return 'E';
        case 'A':
          if (c.fast) return 'E';
          if (c.DD + c.DE <= 3) return 'D';
          if (c.DD + c.DE === 6) return 'E';
          if (c.CL + c.CT === 1 && c.DD + c.DE === 5) return 'E';
          if (c.CL === 1 && c.DD === 4) return 'E';
          return prob(0.65, 'E', 'D');
        default: return null;
      }
    },
  },

  '1-3': {
    id: '1-3', name: '1-3 制油所地带沿岸', targetAirAS: 0, targetAirASPlus: 0, losCn: 0, losReq: 0,
    nodes: cloneMapNodes('1-3', { G: { isDeadEnd: true }, I: { isDeadEnd: true } }),
    route(cur, fleet) {
      const c = fleetCounts(fleet);
      switch (cur) {
        case 'START':
          if (c.AO >= 1 || c.AV >= 1) return 'A';
          if (c.CVAll >= 1) return 'C';
          return prob(0.5, 'A', 'C');
        case 'A':
          if (c.AO >= 1 || c.DE >= 4) return 'D';
          if (c.AV >= 1 || c.DD + c.DE >= 4) return prob(0.8, 'D', 'E');
          if (c.SSAll >= 1) return 'E';
          return prob(0.5, 'D', 'E');
        case 'D': return 'B';
        case 'B': return 'E';
        case 'E': return 'F';
        case 'C': return 'F';
        case 'F':
          if (c.CVBig >= 1 || c.BB >= 1) return 'H';
          if (c.DD >= 4) return 'J';
          if (c.CAV >= 1 && c.DD >= 2) return 'J';
          if (c.CL + c.CT >= 1 && c.DD + c.DE >= 4) return 'J';
          if (c.CLAll >= 1 && c.DD >= 2 && (c.CL + c.CT + c.CLT + c.DD === c.n)) return prob(0.75, 'J', 'H');
          if (c.CL === 0 && c.DD + c.DE >= 4) return prob(0.25, 'J', 'H');
          if (c.SSAll >= 1) return prob(0.25, 'J', 'H');
          // wikiwiki 1-3 F: Fast-unified fleet favors J (~75%) over H
          if (c.fast) return prob(0.75, 'J', 'H');
          // Wave 19 (P3): wikiwiki「それ以外はHマス寄りのランダム」(no ratio) -> H 62.5% (was an unsourced 50%).
          // The zh.kcwiki tiers above (75% / 25% / 25%) are kept: they only refine the wikiwiki 寄り wording with numbers.
          // Wave 55b: KCNav (edges 8 / 10, 2025-06~2026-11, exact comps split by speed): fleets with a slow ship go H 74.6%
          // (7 comps, 70~77% each, n=2287; fast versions of the same comps J 75.0%, n=2772) -> H 75% (was the assumed 62.5%).
          return prob(0.25, 'J', 'H');
        case 'H':
          if (c.AO >= 1) return 'G';
          if (c.AV >= 1 || c.CAV >= 1) return 'J';
          if (c.CL + c.CT >= 1) return c.DD >= 2 ? 'J' : prob(0.35, 'J', 'I');
          if (c.DD <= 1) return prob(0.25, 'J', 'I');
          { const r = Math.random(); return r < 0.40 ? 'G' : r < 0.58 ? 'I' : 'J'; }
        default: return null;
      }
    },
  },

  '1-4': {
    id: '1-4', name: '1-4 南西诸岛防卫线', targetAirAS: 30, targetAirASPlus: 60, losCn: 0, losReq: 0,
    // Per wikiwiki & KC3 edge table: I -> L (one-way edge to Boss, NOT a dead end!)
    nodes: cloneMapNodes('1-4', { K: { type: 'empty', isDeadEnd: true } }),
    route(cur, fleet) {
      const c = fleetCounts(fleet);
      switch (cur) {
        case 'START': return prob(0.5, 'A', 'B');
        case 'A': return 'D';
        case 'B':
          if (c.CVAll >= 3 || c.BBAll >= 3 || c.DD + c.DE === 0) return 'D';
          if (c.DD + c.DE >= 3) return 'C';
          return c.CL >= 1 ? prob(0.8, 'C', 'D') : prob(0.6, 'C', 'D');
        case 'C': return 'F';
        case 'D':
          if (c.AS >= 1) return 'E';
          if (c.AV >= 1) return 'G';
          return prob(0.5, 'E', 'G');
        case 'E': return 'H';
        case 'F':
          if (c.DD + c.DE >= 4) return 'E';
          if (c.DD + c.DE >= 2 && (c.AV >= 1 || c.AO >= 1 || c.AS >= 1 || c.BBV >= 2)) return 'E';
          if (c.DD + c.DE === 3) return prob(0.8, 'E', 'H');
          if (c.DD + c.DE === 2) return prob(0.6, 'E', 'H');
          return prob(0.5, 'H', 'I');
        case 'G': return 'J';
        case 'H': return 'L';
        case 'I': return 'L';
        case 'J':
          if (c.CL >= 1 && c.AV >= 1 && c.DD + c.DE >= 2) return 'L';
          if (c.DD >= 4) return 'L';
          if (c.DD >= 2) return prob(0.75, 'L', 'K');
          return prob(0.65, 'L', 'K');
        default: return null;
      }
    },
  },

  '1-5': {
    id: '1-5', name: '1-5 镇守府近海 (EO)', targetAirAS: 0, targetAirASPlus: 0, losCn: 0, losReq: 0,
    nodes: cloneMapNodes('1-5', { B: { isDeadEnd: true }, H: { isDeadEnd: true }, I: { isDeadEnd: true }, J: { normalCost: true } }),
    route(cur, fleet) {
      const c = fleetCounts(fleet);
      switch (cur) {
        case 'START': return 'A';
        case 'A': return 'D';
        case 'D':
          if (c.n === 1) return 'E';
          if (c.n <= 4) {
            if (c.SSAll >= 1) return 'F';
            if (c.AO >= 1 || c.DE === c.n) return 'E';
            return 'F';
          }
          if (c.SSAll >= 1) return 'F';
          return prob(0.65, 'E', 'F');
        case 'E':
          if (c.n >= 5) return 'C';
          if (c.DE === c.n) return 'J';
          return 'C';
        case 'C':
          if (c.DE === c.n) return 'J';
          // Wave 19: wikiwiki 1-5 C「軽巡1隻 かつ 海防4隻の5隻編成でJ?」(rule itself carries "?"; en/zh do not list it).
          // Without it the common 海防 quest fleet CL+4DE could never reach the boss (n>=5 -> B).
          if (c.n === 5 && c.CL === 1 && c.DE === 4) return 'J';
          if (c.n >= 5 || c.n === 1) return 'B';
          return prob(0.5, 'J', 'B');
        case 'F':
          if (c.BB + c.FBB >= 1 || c.CVBig >= 1 || c.SSAll >= 1 || c.CVL >= 2 || c.CL >= 3) return 'I';
          return 'G';
        case 'G': return c.n <= 4 ? 'J' : 'H';
        default: return null;
      }
    },
  },

  '1-6': {
    id: '1-6', name: '1-6 镇守府近海航路 (EO)', targetAirAS: 83, targetAirASPlus: 166, losCn: 3, losReq: 30,
    routeLosSaturation: { below: 28, atLeast: 30 }, // M: >= 30 J, 28~30 random. Wave 67: LoS < below / >= atLeast route alike (census sharing; verify_wave67_census.js)
    // Wave 41 (geminireview §29): 1-6 sortie restriction (zh.kcwiki 1-6「出击限制」: 不可出击 战舰・正规空母・装甲空母・重雷装巡洋舰・潜水艇・潜水空母;
    // 航空战舰 / 轻空母 / 补给舰 may sortie — quest B72「强行输送舰队」uses 2 BBV or AO). BB counts XBB (routeKit fleetCounts).
    fleetLimits: [
      { key: 'BB', max: 0, label: '戦艦', source: `${SRC_16} 出撃制限「戦艦・高速戦艦は出撃不可（航空戦艦は可）」；zh.kcwiki 1-6 出击限制「不可出击：战舰」` },
      { key: 'FBB', max: 0, label: '高速戦艦', source: `${SRC_16} 出撃制限「戦艦・高速戦艦は出撃不可（航空戦艦は可）」；zh.kcwiki 1-6 出击限制「不可出击：战舰」` },
      { key: 'CVBig', max: 0, label: '正規空母', source: `${SRC_16} 出撃制限「正規空母・装甲空母は出撃不可（軽空母は可）」；zh.kcwiki 1-6 出击限制「不可出击：正规空母、装甲空母」` },
      { key: 'CLT', max: 0, label: '重雷装巡洋艦', source: `${SRC_16} 出撃制限「重雷装巡洋艦は出撃不可」；zh.kcwiki 1-6 出击限制「不可出击：重雷装巡洋舰」` },
      { key: 'SSAll', max: 0, label: '潜水艦', source: `${SRC_16} 出撃制限「潜水艦・潜水空母は出撃不可」；zh.kcwiki 1-6 出击限制「不可出击：潜水艇、潜水空母」` },
    ],
    nodes: cloneMapNodes('1-6', {
      // D, F, L are two-round aerial battles (航空战点), NOT enemy-only air raids; B and D precede goal N
      D: { type: 'aerial_battle', beforeGoal: true },
      F: { type: 'aerial_battle' },
      L: { type: 'aerial_battle' },
      B: { type: 'battle', beforeGoal: true },
      H: { type: 'empty' },
      // Wave 62: the goal N is a resource node (ww 1-6「N：ゴール地点 … 燃料、弾薬、鋼材、ボーキの中からいずれかを入手」); the sortie loop
      // adds its gauge-phase reward (RESOURCE_NODE_GAINS['1-6'].N.byPhase) and then ends at isGoal as before
      N: { type: 'resource', isGoal: true },
    }),
    route(cur, fleet, hq, calcLoS) {
      const c = fleetCounts(fleet);
      switch (cur) {
        case 'START':
          if (c.BBV + c.CVL + c.CA >= 1 || c.CAV >= 2 || c.DD + c.DE <= 3) return 'C';
          return 'A';
        case 'A': return 'E';
        case 'E': return 'G';
        case 'G':
          if (c.CL === 1 && c.DD + c.DE === 5) return 'F';
          return prob(0.75, 'F', 'K');
        case 'C': return 'H';
        case 'H': return 'K';
        case 'K': return 'M';
        case 'M': {
          if (c.BBV + c.CA + c.CVL >= 3 || c.BBV + c.CA + c.CAV >= 3 || c.DD + c.DE <= 2) return 'L';
          const los = calcLoS(fleet, hq, 3);
          if (los >= 30) return 'J';
          if (los >= 28) return prob(0.5, 'J', 'L');
          return 'L';
        }
        // South route: CHKMJDN or CHKMLIDN
        case 'L': return 'I';
        case 'I': return 'D';
        case 'J': return 'D';
        case 'D': return 'N';
        case 'F': return 'B';
        case 'B': return 'N';
        default: return null;
      }
    },
  },

  '2-1': {
    id: '2-1', name: '2-1 南西诸岛近海', targetAirAS: 81, targetAirASPlus: 162, losCn: 0, losReq: 0,
    nodes: cloneMapNodes('2-1', { A: { isDeadEnd: true }, G: { isDeadEnd: true } }),
    route(cur, fleet) {
      const c = fleetCounts(fleet);
      switch (cur) {
        case 'START': return 'C';
        case 'B': return 'A';
        case 'D': return 'H';
        case 'C':
          if (c.CVAll >= 3 || c.BBV >= 2 || (c.AO >= 1 && c.SSAll === 0)) return 'B';
          if (c.BBV === 1) return c.AV + c.AS >= 1 ? prob(0.7, 'B', 'E') : prob(0.7, 'B', 'D');
          if (c.AV + c.AS >= 1) return 'E';
          return prob(0.5, 'D', 'E');
        case 'E':
          if (c.BBAll + c.CVAll >= 5) return 'F';
          if (c.n === 6) {
            if (c.BBAll + c.CVAll >= 1) return 'D';
            if (c.DD + c.DE === 6 || (c.CL === 1 && c.DD + c.DE === 5) || (c.CL === 1 && c.DD === 4 && c.fast)) return 'H';
            return 'D';
          }
          if (c.DD + c.DE === 5 || (c.CL === 1 && c.DD + c.DE === 4) || (c.CL === 1 && c.DD === 3 && c.fast)) return 'H';
          return prob(0.6, 'D', 'F');
        case 'F':
          if (c.BBAll + c.CVAll >= 5) return 'G';
          if (c.DD >= 3 || (c.CL >= 1 && c.DD >= 2)) return 'H';
          return prob(0.4, 'G', 'H');
        default: return null;
      }
    },
  },

  '2-2': {
    id: '2-2', name: '2-2 巴士海峡', targetAirAS: 41, targetAirASPlus: 81, losCn: 0, losReq: 0,
    // F is NOT a dead end (C-E-F-H-K fixed route for DE>=2); D IS a dead end (wiki: 南に逸れると1戦のみ)
    nodes: cloneMapNodes('2-2', {
      A: { isDeadEnd: true }, D: { isDeadEnd: true }, I: { isDeadEnd: true }, J: { isDeadEnd: true },
    }),
    route(cur, fleet) {
      const c = fleetCounts(fleet);
      switch (cur) {
        case 'START': return 'C';
        case 'C':
          if (c.CVAll >= 3 || c.BBV >= 2 || (c.AO >= 1 && c.SSAll === 0)) return 'B';
          if (c.BBV === 0 && c.AV + c.AS >= 1) return 'E';
          // 2026/04/07 (2026/05/15 wikiwiki) update: (CL+CT)>=1 && (DD+DE)>=4 -> E 90% (with BBV=1: B70/D10/E20)
          if (c.CL + c.CT >= 1 && c.DD + c.DE >= 4) {
            if (c.BBV === 1) { const r = Math.random(); return r < 0.70 ? 'B' : r < 0.80 ? 'D' : 'E'; }
            return prob(0.90, 'E', 'D');
          }
          if (c.BBV === 1) return c.AV + c.AS >= 1 ? prob(0.7, 'B', 'E') : prob(0.7, 'B', 'D');
          return prob(0.5, 'D', 'E');
        case 'B': return 'A';
        case 'F': return 'H';
        case 'E':
          if (c.BBAll + c.CVAll >= 4) return 'G';
          if (c.DE >= 2) return 'F';
          if (c.BBAll + c.CVAll === 3) return prob(0.7, 'G', 'K');
          if (c.BBAll + c.CVAll === 2) return prob(0.5, 'G', 'K');
          if (c.BBAll + c.CVAll === 1) return prob(0.3, 'G', 'K');
          if (c.DD + c.DE >= 3 && c.AS >= 1) return 'F';
          if (c.DD + c.DE >= 2 && c.CL >= 1 && c.fast) return 'K';
          if (c.DD + c.DE >= 2) return prob(0.3, 'F', 'K');
          return prob(0.5, 'G', 'K');
        case 'G':
          if (c.CVAll >= 1 || c.DD === 0) return 'H';
          // Wave 55b: DD>=4 -> K, a rule no wiki lists: KCNav edges 12 / 13, 2018-08~2026-11, exact-comp queries: FBB+CL+4DD 464/464,
          // BB+CL+4DD 111/111, BBV+CL+4DD 45/45, AV+FBB+4DD 57/57 (677/677); every DD<=3 comp is random (12 comps, K 71.7%, n=1102).
          if (c.DD >= 4) return 'K';
          // Wave 55 (geminireview §37 follow-up): zh.kcwiki 2-2 带路条件 (NGA 梦美 pid=330615386)「BB系>=3：70%去H，30%去K？ /
          // BB系<=2：30%去H，70%去K？」, restored (Wave 18 had replaced it by a flat 50%: wikiwiki only says ランダム). KCNav edges
          // 12 / 13 (2025-06~2026-11): the random branch went K 95.6% (n=748, e.g. FBB+CL+4DD 449/449), so zh's K-lean is the
          // closer wiki rate; BB系>=3 has no samples.
          return c.BBAll >= 3 ? prob(0.7, 'H', 'K') : prob(0.3, 'H', 'K');
        case 'H':
          if (c.BBAll + c.CVAll >= 4) return prob(0.6, 'I', 'K');
          if (c.CVAll + c.AV + c.CAV >= 1) return 'K';
          if (c.SSAll >= 1) return prob(0.7, 'I', 'K');
          if (c.DD + c.DE === 0) return prob(0.5, 'I', 'K');
          if (c.DD + c.DE === 1) { const r = Math.random(); return r < 1 / 3 ? 'I' : r < 2 / 3 ? 'J' : 'K'; }
          return prob(0.5, 'J', 'K');
        default: return null;
      }
    },
  },

  '2-3': {
    id: '2-3', name: '2-3 东部奥廖尔海', targetAirAS: 81, targetAirASPlus: 162, losCn: 0, losReq: 0,
    // I is NOT a dead end (A-D-G-I-K-N)
    nodes: cloneMapNodes('2-3', {
      H: { isDeadEnd: true }, L: { isDeadEnd: true }, M: { isDeadEnd: true },
    }),
    route(cur, fleet) {
      const c = fleetCounts(fleet);
      switch (cur) {
        case 'START':
          if (c.SSAll + c.AS === c.n) return 'C';
          return prob(0.5, 'A', 'B');
        case 'A': return 'D';
        case 'B': return 'E';
        case 'E': return 'F';
        case 'C': return prob(0.6, 'D', 'F');
        case 'I': return 'K';
        case 'K': return 'N';
        case 'D':
          if (c.AV + c.AO >= 1 && c.DD + c.DE >= 2) return 'G';
          if (c.AS >= 1 && c.SSAll >= 2) return 'G';
          if (c.SSAll === c.n) return prob(0.35, 'F', 'G');
          // Wave 19 (P3): wikiwiki 2-3 D「潜水艦1隻以上 かつ (戦艦級+空母系)1隻以上?でF寄り(65%)のランダム」(rule carries "?")
          if (c.SSAll >= 1 && c.BBAll + c.CVAll >= 1) return prob(0.65, 'F', 'G');
          if (c.DD + c.DE >= 4) return prob(0.2, 'F', 'G');
          if (c.DD + c.DE === 3) return prob(0.35, 'F', 'G');
          if (c.DD + c.DE === 2) return prob(0.5, 'F', 'G');
          return prob(0.65, 'F', 'G');
        case 'F':
          if (c.CVAll + c.AV >= 1) return prob(0.895, 'J', 'G');
          if (c.AS >= 1 && c.SSAll >= 2) {
            return c.CL >= 1 ? prob(0.575, 'J', 'G') : prob(0.15, 'J', 'G');
          }
          // Wave 55c: 補給艦 (no CV系 / AV) — in no wiki. KCNav (edges 8 / 10 / 18, 2018-08~2026-11): CL=0 never H (0 of 706, 15
          // comps; G 81.7%, e.g. AO+BBV+2CAV+2DD G 524 / J 117), against ~35% H for the same fleets without AO (2BBV+CAV+3DD H 28 / 58);
          // CL>=1 G 31.3% (14 comps, n=131) against 18.7% without AO (n~4000). With CV系 / AV the AO fleets follow the 89.5% J line.
          if (c.AO >= 1) return c.CL >= 1 ? prob(0.69, 'J', 'G') : prob(0.18, 'J', 'G');
          if (c.CL >= 1) return prob(0.825, 'J', 'G');
          { const r = Math.random(); return r < 0.35 ? 'H' : r < 0.7725 ? 'J' : 'G'; }
        case 'G':
          if (c.SSAll + c.AS === c.n) return prob(0.55, 'I', 'K');
          if (c.AS >= 1 && c.SSAll >= 2) return prob(0.60, 'I', 'K');
          if (c.AV + c.AO >= 1 && c.DD + c.DE >= 2) return prob(0.65, 'I', 'K');
          if (c.CL + c.DD + c.DE <= 1) return 'K';
          if (c.DD + c.DE >= 3) return prob(0.45, 'I', 'K');
          if (c.DD + c.DE >= 1) return prob(0.35, 'I', 'K');
          return 'K';
        case 'J': {
          // Wave 55b: back to zh.kcwiki 2-3 带路条件 (NGA 梦美), read as a CHAIN of rolls — each matching line rolls once, a failed roll
          // goes on to the next line: SS-only 10% M / 90% N; BB系+CV系 6 -> L, 5 -> 85% L; CL=1 & CA=5 -> N; CL>=1 & DD+DE>=4 -> N;
          // then DD+DE>=3 85% N, CA系>=4 65%, CAV>=1 65%, AV>=1 65%, CV系>=1 65%, CL>=1 50% (CLT / CT do not count); all failed:
          // SS系>=1 35% M, else L. KCNav (edges 12 / 13 / 14, 2025-06~2026-11, exact comps) matches comp by comp, e.g.
          // AV+2CVL+3DD 97.9% N (chain 98.2%, n=5578), AV+CV+CVL+CL+2DD 93.2% (93.9%, 6158), AV+3CVL+2DD 87.8% (87.75%, 3683),
          // FBB+CV+CA+CL+2DD 82.6% (82.5%, 682), AS+CV+3CVL+2SS N/M/L 66.5/11.4/22.1 (65/12.3/22.8, 1811). The wikiwiki 2022
          // tiers used since Wave 18 (BB系+CV系 <=2 90% / 3 80% / 4 75%) are only an average of this chain (heavy<=2 comps run
          // 87~99%). (AS + submarines only: see the Wave 55c line below).
          if (c.SSAll === c.n) return prob(0.10, 'M', 'N');
          // Wave 55c: 潜水母艦 + submarines only -> M (KCNav all retained data: 32 / 32, at least 8 fleets with 長鯨改 / 大鯨 / 迅鯨改;
          // the chain below would give 35% M, the pre-55b code 10% M). Fleets with other ship types follow the chain (AS + CV系 + SS
          // comps match it, e.g. AS+CV+3CVL+2SS).
          if (c.AS >= 1 && c.AS + c.SSAll === c.n) return 'M';
          const heavy = c.BBAll + c.CVAll;
          if (heavy >= 6) return 'L';
          if (c.CL === 1 && c.CA === 5) return 'N';
          if (c.CL >= 1 && c.DD + c.DE >= 4) return 'N';
          let u = Math.random(); // one draw, rescaled after each failed roll
          if (heavy === 5) { if (u < 0.85) return 'L'; u = (u - 0.85) / 0.15; }
          let fail = 1;
          if (c.DD + c.DE >= 3) fail *= 0.15;
          if (c.CAAll >= 4) fail *= 0.35;
          if (c.CAV >= 1) fail *= 0.35;
          if (c.AV >= 1) fail *= 0.35;
          if (c.CVAll >= 1) fail *= 0.35;
          if (c.CL >= 1) fail *= 0.5;
          if (u < 1 - fail) return 'N';
          u = (u - (1 - fail)) / fail;
          return c.SSAll >= 1 && u < 0.35 ? 'M' : 'L';
        }
        default: return null;
      }
    },
  },

  '2-4': {
    id: '2-4', name: '2-4 冲之岛海域', targetAirAS: 84, targetAirASPlus: 168, losCn: 0, losReq: 0,
    // Wave 19: E is NOT a dead end — KC3 edge #4 E->D (wikiwiki: D = 燃料 resource node, dead end).
    nodes: cloneMapNodes('2-4', {
      A: { isDeadEnd: true }, D: { isDeadEnd: true }, N: { isDeadEnd: true }, O: { isDeadEnd: true },
    }),
    route(cur, fleet) {
      const c = fleetCounts(fleet);
      switch (cur) {
        case 'START': return 'B';
        case 'B':
          // Wave 19 rewrite per wikiwiki 2-4 B (audit17/A/2-4.txt):
          //   駆逐6隻でG? / (軽巡+練巡)1 かつ 駆逐4 に加えて (重巡級+駆逐+海防?)1隻でG /
          //   (駆逐+海防)2隻以下の場合: 空母系3隻以上でC / (戦艦級+正規空母)3隻以上でC / (戦艦級+正規空母)2隻でC寄り(80%) /
          //     正規空母を含むとC寄り(60%) / 潜水艦を含むとC寄り / それ以外はGマス寄りのランダム
          // en.kancollewiki shares the「DD<=2」precondition for the big-ship C rules (en fallback: 60% G, 40% G with CV/SS,
          // 20% G with heavy>=2). The big-ship rules used to fire regardless of DD count (2CV/2BB+4DD went C ~2x too often).
          // zh.kcwiki-only rule kept (wikiwiki/en silent, not contradicted beyond the generic G-biased fallback):
          //   補給1+重巡級1+軽巡1+駆逐3 -> G (quest fleet). The zh-only「(DD+DE)===3 -> 60% G」rule is dropped: under the
          //   wikiwiki structure DD+DE>=3 always reaches the same G-biased fallback (60% G), so it is subsumed.
          // Wave 62: the light-fleet G rule below is zh.kcwiki's「CL+CT=1 且 DD+DE>=4 且 DD+DE+CL+CT+CA+CAV=6 去G」, NOT wikiwiki's
          //   「(軽巡+練巡)1 かつ 駆逐4 に加えて (重巡級+駆逐+海防?)1隻」 / en「CL = 1, DD ≥ 4, 6 ships」(駆逐 only): 海防 counts.
          //   KCNav (tsunkit.net edges 3 B->C / 7 B->G, 2020-07-01~2026-12-06, exact comps): CL+3DD+2DE 9/9, CL+2DD+3DE 33/33,
          //   CL+DD+4DE 3/3, CL+5DE 4/4 -> G 49/49, where the 駆逐-only reading gives the ~60% G random (0.6^49 ~ 1e-11).
          if (c.AO === 1 && c.CAAll === 1 && c.CL + c.CT === 1 && c.DD + c.DE === 3) return 'G';
          if (c.DD === 6) return 'G';
          if (c.CL + c.CT === 1 && c.DD + c.DE >= 4 && c.DD + c.DE + c.CL + c.CT + c.CAAll === 6) return 'G';
          if (c.DD + c.DE <= 2) {
            if (c.CVAll >= 3 || c.BBAll + c.CVBig >= 3) return 'C';
            if (c.BBAll + c.CVBig === 2) return prob(0.80, 'C', 'G');
            if (c.CVBig >= 1) return prob(0.60, 'C', 'G');
            // 「潜水艦を含むとCマス寄り」: no ratio on wikiwiki; en gives 40% G (= C 60%)
            if (c.SSAll >= 1) return prob(0.60, 'C', 'G');
          }
          // 「それ以外はGマス寄りのランダム」: no ratio on wikiwiki; en「60% G otherwise」
          return prob(0.60, 'G', 'C');
        case 'C':
          if (c.AO + c.AS >= 1) return 'G';
          return prob(0.5, 'F', 'G');
        case 'F': {
          // Wave 19 (P3): wikiwiki 2-4 F「軽空母1隻以上 かつ (駆逐+海防?)2隻以上でJ寄り(90~95%) / 軽空母を含むとJ寄り(80~85%) /
          // 駆逐2隻以上でJ寄り(75%) / 駆逐1隻以下でA」-> range midpoints (en: 95% / 75% / 75%). The old chained 75%x75%
          // gave CVL-only 75% instead of 80~85%.
          if (c.CVL >= 1 && c.DD + c.DE >= 2) return prob(0.925, 'J', 'A');
          if (c.CVL >= 1) return prob(0.825, 'J', 'A');
          if (c.DD >= 2) return prob(0.75, 'J', 'A');
          return 'A';
        }
        case 'G': return 'H';
        case 'E': return 'D';
        case 'H':
          if (c.CAAll + c.CL + c.CT + c.DD === 6 && c.CAAll <= 1 && c.CL + c.CT >= 1 && c.DD >= 4) return 'L';
          return 'I';
        case 'I': {
          // wikiwiki 2-4 I: CVL+CL -> K ~92%, CVL -> K ~82%, CL -> K ~75%, else biased to E (~40% K) (= zh's combined rates).
          // Wave 55 (geminireview §37 follow-up): zh.kcwiki 2-4 带路条件 (NGA 梦美) starts with「DE>=2 约50%去E」, restored (Wave 18
          // deleted it as "not in wikiwiki"). KCNav edges 5 / 11 (2025-06~2026-11): DE>=2 fleets went E 57.1% (24/42), which only
          // the DE rule explains (without it these fleets get 8~25% E). One draw: the 50% E roll folded into the K rate.
          const pK = c.CVL >= 1 && c.CL >= 1 ? 0.92 : c.CVL >= 1 ? 0.82 : c.CL >= 1 ? 0.75 : 0.40;
          return prob(c.DE >= 2 ? 0.5 * pK : pK, 'K', 'E');
        }
        case 'J':
          if (c.BBAll + c.CVAll >= 4) return 'L';
          if (c.BBAll + c.CVAll === 3) return 'M';
          if (c.CVBig === 0) return 'L';
          if (c.CVBig === 1) return prob(0.35, 'L', 'M');
          return 'M';
        case 'K': {
          // Wave 19 rewrite per wikiwiki 2-4 K (audit17/A/2-4.txt), top-down first match:
          //   (潜水母艦+補給艦)2隻以上でN
          //   (水母+潜水母艦+補給艦)1隻以上の場合: (駆逐+海防)2隻以上でL/Nランダム（L寄り） /
          //     (駆逐+海防)1隻でランダム(L35~40%:N35~40%:O20~25%)? / (駆逐+海防)0隻でランダム(L25%:N35%:O40%)?
          //   海防2隻以上でL/Nランダム（L寄り） / (駆逐+海防)2隻以上でL / (駆逐+海防)1隻でL/O（L寄り(65%)）
          //   ?航巡含む場合: 戦艦1隻以上でL/O（O寄り）? / それ以外はL/O（L寄り）?
          //   ?戦艦級2隻以上?でL/O（O寄り(70~85%)）? / ?それ以外はL/O（O寄り(65%)）?
          // Removed the zh.kcwiki「(AV+AO+AS)>=1 かつ DE>=2 -> 100% N?」rule (zh itself marks it "?"; wikiwiki: L-biased L/N).
          // en: "AV/AS/AO -> random, higher chance of N" (conflicts with wikiwiki's L寄り; wikiwiki is primary).
          // 「寄り」without a published ratio is taken as 62.5% (midpoint of the usual 60~65% wording).
          const LEAN = 0.625;
          if (c.AO + c.AS >= 2) return 'N';
          if (c.AV + c.AO + c.AS >= 1) {
            if (c.DD + c.DE >= 2) return prob(LEAN, 'L', 'N');
            const r = Math.random();
            if (c.DD + c.DE === 1) return r < 0.375 ? 'L' : r < 0.75 ? 'N' : 'O';
            return r < 0.25 ? 'L' : r < 0.60 ? 'N' : 'O';
          }
          if (c.DE >= 2) return prob(LEAN, 'L', 'N');
          if (c.DD + c.DE >= 2) return 'L';
          if (c.DD + c.DE === 1) return prob(0.65, 'L', 'O');
          // (DD+DE)===0 tiers below are all "?" on wikiwiki; 「戦艦」read as 戦艦級 (BBAll).
          if (c.CAV >= 1) return c.BBAll >= 1 ? prob(LEAN, 'O', 'L') : prob(LEAN, 'L', 'O');
          if (c.BBAll >= 2) return prob(0.775, 'O', 'L');
          return prob(0.65, 'O', 'L');
        }
        case 'L':
          if (c.BBAll + c.CVAll === 4) return 'M';
          if (c.BBAll + c.CVBig <= 2) return 'P';
          if (c.CL === 1 && c.DD === 2) return 'P';
          return prob(0.6, 'M', 'P');
        case 'M': return 'P';
        default: return null;
      }
    },
  },

  '2-5': {
    id: '2-5', name: '2-5 冲之岛海 (EO)', targetAirAS: 42, targetAirASPlus: 84, losCn: 1, losReq: 34,
    routeLosSaturation: { below: 31, atLeast: 49 }, // H 37~41 band, I 31 / 33 / 34 tiers, J 42~49 band. Wave 67: LoS < below / >= atLeast route alike (census sharing; verify_wave67_census.js)
    // Phase 2 L node is a normal daytime battle (with carrier task force), NOT night_start!
    nodes: cloneMapNodes('2-5', {
      A: { isDeadEnd: true }, D: { isDeadEnd: true }, H: { isDeadEnd: true },
      K: { isDeadEnd: true }, M: { isDeadEnd: true }, N: { isDeadEnd: true },
    }),
    route(cur, fleet, hq, calcLoS) {
      const c = fleetCounts(fleet);
      switch (cur) {
        case 'START':
          if (c.SSAll >= 4) return 'B';
          // Wave 19: wikiwiki 2-5 出撃「潜水艦1隻以上 かつ 戦艦級3隻以下の場合 _・空母系を含むとランダム _・水母2隻以上でランダム」:
          // the SS random applies ONLY with 空母系 or 水母>=2 (and 戦艦級<=3); every other SS fleet continues down the list
          // (e.g. SS+CL+4DD -> B via「軽巡1隻以上 かつ (駆逐+海防)3隻以上でB」). Previously any SS -> B/C 50%.
          if (c.SSAll >= 1 && c.BBAll <= 3 && (c.CVAll >= 1 || c.AV >= 2)) return prob(0.5, 'B', 'C');
          // Wave 62: from here on these are zh.kcwiki's DD+DE tiers (incl. its「舰队船数<=2 去C？」), deliberately NOT wikiwiki's
          // (2020/06/11) tail「戦艦級を含むとC / (軽巡+雷巡)1 かつ 航巡2以上でC / (軽巡+雷巡)1 かつ 航巡1以上 かつ (重巡級+軽巡+雷巡)5以上でC /
          // 6隻編成でB寄り(80%?) / それ以外はかなりC寄り?」. KCNav (tsunkit.net edges 2 START->B / 3 START->C, 2020-07-01~2026-12-06,
          // maxDrums=1 so the drum rule cannot fire; B / n, code vs ww):
          //   CL+2CAV+CA+2DD 6/7 (80% vs 0%) · CL+CAV+3CA+DD 8/12 (80% vs 0%) · CL+3CAV+2DD 4/4 (80% vs 0%) ·
          //   2CAV+4CA 18/157 = 11.5% (15% vs 80%; 2025-01~2026-12 alone 2/38) · CL+5CA 0/32 (C vs 80%) · 3CAV+3CA 0/8 (15% vs 80%) ·
          //   2CAV+3CA+DD 0/3 (C vs 80%) · 4CA+CLT+CL 0/5 (C vs 80%) · 4- / 5-ship fleets with CL / DD that ww sends「かなりC」: 16/17 B.
          //   Shared 80% tier: CA+2CLT+2CL+DD 2842/3557 = 79.9%, 3CA+CL+2DD 98/122. Log-likelihood over 222 comps: zh -2567, ww -2926
          //   (ww's「かなりC」taken as 15% B). Untested: CLT+2CAV+3DD (0 records); 2-ship fleets with >= 2 drums (0 records; ww would
          //   send them to B, the「船数<=2」rule to C). The only 2-ship records are SS-only (SS+SS 2/9 B, SSV+SS 1/2 B): weak evidence
          //   that「船数<=2 → C」is not absolute, kept (zh marks it「？」). Open: CA系>=4 with DD+DE 1~2 measured 100% B
          //   (4CA+2DD 45/45, CAV+3CA+2DD 25/25, 4CA+CL+DD 24/24) against 80% here and on ww -- not changed (cause unknown).
          if (c.n <= 2 || c.CVAll >= 1 || c.AV >= 2) return 'C';
          if (c.drumShips >= 2 || c.DD + c.DE >= 4 || (c.CL >= 1 && c.DD + c.DE >= 3)) return 'B';
          if (c.BBAll >= 1) return 'C';
          if (c.DD + c.DE >= 3) return prob(0.8, 'B', 'C');
          if (c.DD + c.DE === 2) return (c.CAAll <= 3 && c.CL === 0) ? 'C' : prob(0.8, 'B', 'C');
          if (c.DD + c.DE === 1) {
            if (c.CL >= 3) return 'B';
            if (c.CL === 0 || c.CAAll === 2) return 'C';
            return prob(0.8, 'B', 'C');
          }
          // DD+DE === 0
          if (c.CL + c.CLT + c.AV >= 1 && c.CAAll >= 2) return 'C';
          return prob(0.15, 'B', 'C');
        case 'B': return c.SSAll >= 3 ? 'A' : 'F';
        case 'C':
          if (c.BBAll >= 3 || c.CVAll >= 3) return 'D';
          if (c.DD >= 2 && (c.CL >= 1 || c.CAV >= 2)) return 'E';
          return prob(0.3, 'D', 'E');
        case 'E':
          if (c.BBAll >= 1) return 'G';
          // Wave 19 (P3): wikiwiki 2-5 E「軽巡1隻以上 かつ (駆逐+海防)4隻以上でI」(DE counts; was DD only)
          if (c.CL >= 1 && c.DD + c.DE >= 4) return 'I';
          if (c.CVBig + c.CAAll >= 2) return 'G';
          if (c.CL >= 1 && c.DD >= 3 && c.fast) return 'I';
          return 'G';
        case 'F':
          if (!c.fast) return 'J';
          if (c.DD >= 3 || (c.CL >= 1 && c.DD >= 2)) return 'E';
          if (c.BBAll >= 3) return 'J';
          if (c.DD === 2) return prob(0.5, 'E', 'J');
          return prob(0.35, 'E', 'J');
        case 'G': {
          // Wave 19 (P3): wikiwiki 2-5 G「(戦艦級+空母系)1隻以下 かつ (駆逐+海防)4隻以上でI」(DE counts; was DD only).
          // LoS thresholds: wikiwiki <37?/41?, en <34/41, zh <35/41 disagree; KCNav settles 37 / 41 (Wave 55b, below).
          if (c.DD + c.DE >= 4 && c.BBAll + c.CVAll <= 1) return 'I';
          if (c.DD === 3 && c.CL >= 1 && c.BBAll + c.CVAll === 0) return 'I';
          const los = calcLoS(fleet, hq, 1);
          if (los >= 41) return 'L';
          // Wave 55b: KCNav LoS histogram (Cn1, edges 11 / 12 / 18, 2025-06~2026-11): below 37 K (L 2 of 350 at 35~36.9), 41+ L
          // (K 0), 37~41 L rising 21% -> 81% -> wikiwiki's 37 / 41 (zh 35 was used before).
          if (los < 37) return 'K';
          return prob((los - 37) / 4, 'L', 'K');
        }
        case 'I': {
          const los = calcLoS(fleet, hq, 1);
          if (los >= 34) return 'O';
          if (los >= 33) return prob(0.65, 'O', 'H');
          if (los >= 31) return prob(0.35, 'O', 'H');
          return 'H';
        }
        case 'J': {
          const los = calcLoS(fleet, hq, 1);
          if (los < 42) return 'H';
          if (los < 49 && Math.random() < (49 - los) / 7) return 'H';
          if (c.SSAll >= 1) return prob(0.5, 'M', 'O');
          if (c.DE >= 3) return 'M';
          // Wave 19 (P3): wikiwiki 2-5 J「(戦艦級+空母系)4隻以上でMマス または Oマスのランダム」(was 戦艦級 only).
          // SS / DE>=3 tiers above are zh.kcwiki-only (wikiwiki silent) and kept.
          if (c.BBAll + c.CVAll <= 3) return 'O';
          return prob(0.5, 'M', 'O');
        }
        case 'L':
          if (c.CL >= 1 && c.DD >= 2) return 'O';
          return c.BBAll + c.CVAll === 0 ? prob(0.6, 'O', 'N') : prob(0.4, 'O', 'N');
        default: return null;
      }
    },
  },

  '3-1': {
    id: '3-1', name: '3-1 莫雷海', targetAirAS: 42, targetAirASPlus: 84, losCn: 0, losReq: 0,
    nodes: cloneMapNodes('3-1', { A: { isDeadEnd: true }, E: { isDeadEnd: true } }),
    route(cur, fleet) {
      const c = fleetCounts(fleet);
      switch (cur) {
        case 'START': return 'C';
        case 'C':
          // wikiwiki 3-1 C (2020/04/13), top-down first match:
          // 1. (DD+DE)<=1 -> D
          // 2. (BBV+CL+AV+AO+AS)>=3: (BB+CV)>=3 -> B/D random, else B/F random (single roll)
          // 3. (AV+AO+AS)>=1 && (DD+DE)>=3 -> B/F random
          // 4. SS>=3 -> D/F random
          // 5. (BB+CV)>=3 -> D
          // 6. else F
          // Wave 62: 潜水母艦 (AS) counts in rules 2 and 3. ww's sums omit it, but zh.kcwiki 3-1 C「BBV+AV+AO+AS+CL>=3：50%去B /
          // AV+AO+AS=0 去F / DD+DE=2 去F / 其余50%去B」 and en「BBV+CL+AS ≥ 3 (50%)」 count it, and so does KCNav (tsunkit.net edges
          // 2 C->B / 4 C->D / 6 C->F, 2020-07-01~2026-12-06; exact comps + "AS 5XX" / "AS CL 4XX" / "AS BBV 4XX"): >= 22 B records on
          // ~15 AS comps the AS-free rule sends to F 100% — rule 3: AS+2CVL+3DD B 4/8, AS+CA+CL+3DD 2/4, AS+CVL+CAV+3DD 2/2,
          // AS+2CVB+3DD 2/2, AS+CV+CVL+DD+2DE 2/2, AS+BB+CL+2DD+DE 1/3 (all rule-3-only AS comps: B 13 / F 13); rule 2 (DD+DE=2):
          // AS+BBV+CA+CL+2DD 1/2 (ww comment 2026-03-01: 5 of 6 to B; with FBB instead of BBV it went east), AS+AV+CL+2DD+SS,
          // AS+AV+CA+CL+2DD, AS+AV+CVL+CL+2DD, AS+BBV+CVL+CL+2DD, 2AS+CV+CL+2DD 1/1 each (against: AS+CA+2CL+2DD 0/2).
          // The code had dropped AS in the claudereview P1-3 fix (ww text only, no data).
          if (c.DD + c.DE <= 1) return 'D';
          if (c.BBV + c.AV + c.AO + c.AS + c.CL >= 3) {
            return c.BBAll + c.CVAll >= 3 ? prob(0.5, 'B', 'D') : prob(0.5, 'B', 'F');
          }
          if (c.AV + c.AO + c.AS >= 1 && c.DD + c.DE >= 3) return prob(0.5, 'B', 'F');
          if (c.SSAll >= 3) return prob(0.5, 'D', 'F');
          if (c.BBAll + c.CVAll >= 3) return 'D';
          return 'F';
        case 'B': return 'A';
        case 'D':
          if (c.BBAll + c.CVAll >= 5 || c.SSAll === 6) return 'E';
          if (c.AS === 1 && c.SSAll === 5) return 'G';
          return 'F';
        case 'F': return 'G';
        default: return null;
      }
    },
  },

  '3-2': {
    id: '3-2', name: '3-2 基斯岛冲', targetAirAS: 0, targetAirASPlus: 0, losCn: 0, losReq: 0,
    nodes: cloneMapNodes('3-2', {
      B: { isDeadEnd: true }, D: { isDeadEnd: true }, I: { isDeadEnd: true }, K: { isDeadEnd: true },
    }),
    route(cur, fleet) {
      const c = fleetCounts(fleet);
      switch (cur) {
        case 'START':
          if (c.BBAll + c.CVAll >= 1 || c.DD === 6 || (c.CL === 1 && c.DD >= 4)) return 'C';
          return 'A';
        case 'A': return 'B';
        case 'C':
          if (c.DD <= 3 || c.BBAll + c.CVBig >= 2) return 'A';
          if (c.SSAll >= 1) return prob(0.5, 'A', 'G');
          if (!c.fast || c.radarShips === 0 || c.CL + c.DD + c.AO <= 5) return 'G';
          if (c.fastest && c.radarShips >= 4) return 'E';
          // Wave 55b: zh.kcwiki「AO>=1：45%去E」restored (Wave 19 had wikiwiki's G寄り(60%) = 40%) and checked BEFORE the fast+ 40%:
          // KCNav (edges 5 / 7, 2025-06~2026-11, split by speed x radar ships) AO+CL+4DD E 45.0% at fast+ (n=256224) and 46.6% at
          // fast (n=2338); CL+5DD fast+ 40.0% (n=1001402). KCNav's 'fastest + 3 radar ships -> E 81%' is a counting gap: the E fleets
          // carry 試製 23号電探改三, which KCNav does not count, i.e. 4 radar ships in game (the G fleets really have 3) -> rule unchanged.
          if (c.AO >= 1) return prob(0.45, 'E', 'G');
          if (c.fastPlus) return prob(0.4, 'E', 'G');
          return 'G';
        // Wave 19 (P3): wikiwiki 3-2 E「それ以外はFマス寄り(80%)のランダム」(was 83%)
        // Wave 55b: zh.kcwiki「其余约17%去D，83%去F」restored; KCNav fast (not fast+) F 84.7% (n=1759); fast+ F 614159/614159.
        case 'E': return c.fastPlus ? 'F' : prob(0.83, 'F', 'D');
        case 'G':
          // Wave 19 (P3): wikiwiki 3-2 G「潜水艦を含むとJ / 正規空母を含むとJ / (戦艦級+軽空母)2隻でJ / 低速でH / 電探0隻でH /
          // (軽巡+駆逐+補給)5隻以下でH / 高速+以上統一でF / 補給艦を含むとF寄り(55%) / それ以外はH寄り(65%)」.
          // SS was a 50% H/J random (zh) -> J; the zh CL=0 45% split dropped in favour of the explicit wikiwiki 65%.
          if (c.SSAll >= 1 || c.CVBig >= 1 || c.BBAll + c.CVL >= 2) return 'J';
          if (c.DD + c.CL + c.AO <= 5 || !c.fast || c.radarShips === 0) return 'H';
          if (c.fastPlus) return 'F';
          if (c.AO >= 1) return prob(0.55, 'F', 'H');
          // Wave 55c: zh.kcwiki「CL=0：55%去H，45%去F」restored (Wave 19 had wikiwiki's single H寄り(65%)): KCNav fast all-DD fleets with
          // radar went F 45.9% (2023 48.8% n=322, 2024~25 47.1% n=560, 2025~26 39.4% n=251); CL>=1 stays 35% (CL+5DD 34.6~36.4%).
          if (c.CL === 0) return prob(0.45, 'F', 'H');
          return prob(0.35, 'F', 'H');
        case 'H': return (c.DD + c.CL + c.AO <= 5) ? 'I' : 'F';
        case 'J': return 'K';
        case 'F': return 'L';
        default: return null;
      }
    },
  },

  '3-3': {
    id: '3-3', name: '3-3 阿尔冯西诺方面', targetAirAS: 108, targetAirASPlus: 216, losCn: 0, losReq: 0,
    nodes: cloneMapNodes('3-3', {
      D: { isDeadEnd: true }, H: { isDeadEnd: true }, I: { isDeadEnd: true }, L: { isDeadEnd: true },
    }),
    route(cur, fleet) {
      const c = fleetCounts(fleet);
      switch (cur) {
        case 'START': return 'A';
        case 'A':
          if (c.CVBig >= 1 || c.BBAll + c.CVAll >= 4 || (c.CL === 1 && c.DD === 4 && c.BBAll + c.CVAll === 1)) return 'C';
          return 'B';
        case 'B':
          // Wave 19 (P3): wikiwiki 3-3 B「(戦艦級+軽空母)2隻以下 かつ 駆逐2隻以上でF」— DD only (DE does not count).
          // (B is never reached with 正規空母: A sends CV/CVB to C, so 空母系 == 軽空母 here.)
          if (c.SSAll >= 1) return prob(0.5, 'D', 'F');
          if (c.BBAll + c.CVL <= 1 || (c.BBAll + c.CVL === 2 && c.DD >= 2)) return 'F';
          return prob(0.5, 'D', 'F');
        case 'C':
          if (c.DD + c.DE <= 1 || c.CVBig >= 2 || c.BBAll + c.CVAll >= 3) return 'E';
          if (c.BBAll + c.CVAll === 2 || (c.CL === 1 && c.DD === 4 && c.BBAll + c.CVAll === 1)) return 'G';
          return 'E';
        case 'E': return 'G';
        case 'F':
          if (c.DD <= 1 || c.BBAll >= 3) return 'G';
          if (c.SSAll >= 1) return prob(0.5, 'J', 'H');
          if (c.CL >= 1 || c.CAV >= 1 || c.AV >= 1) return 'J';
          return prob(0.5, 'J', 'H');
        case 'G':
          if (c.SSAll >= 1) return prob(0.5, 'I', 'M');
          if (c.BBAll + c.CVAll <= 3) return 'M';
          if (c.BBAll + c.CVAll === 4) return prob(0.5, 'I', 'M');
          if (c.BBAll + c.CVAll === 5) return prob(0.65, 'I', 'M');
          return prob(0.85, 'I', 'M');
        case 'J': return (c.DD >= 5 || (c.CL === 1 && c.DD === 4)) ? 'M' : 'K';
        case 'K':
          // Wave 19 (P3): wikiwiki 3-3 K「潜水艦を含むとランダム? / (戦艦級+軽空母)1隻以下でM / 2隻でM寄り(75%?) / 3隻でランダム」
          if (c.SSAll >= 1) return prob(0.5, 'M', 'L');
          if (c.BBAll + c.CVL <= 1) return 'M';
          if (c.BBAll + c.CVL === 2) return prob(0.75, 'M', 'L');
          return prob(0.5, 'M', 'L');
        default: return null;
      }
    },
  },

  '3-4': {
    id: '3-4', name: '3-4 北方海域全域', targetAirAS: 84, targetAirASPlus: 168, losCn: 0, losReq: 0,
    nodes: cloneMapNodes('3-4', {
      I: { isDeadEnd: true }, K: { isDeadEnd: true }, O: { isDeadEnd: true },
    }),
    route(cur, fleet) {
      const c = fleetCounts(fleet);
      switch (cur) {
        case 'START':
          if (c.CL + c.DD + c.DE === 0 || c.BBAll + c.CVAll >= 3) return 'A';
          if (c.SSAll >= 1 || c.BBAll + c.CVAll === 2) return prob(0.35, 'A', 'B');
          if (c.BBAll + c.CVAll === 1) return 'B';
          if (c.DD >= 3) return 'D';
          return prob(0.65, 'B', 'D');
        case 'A': return 'C';
        case 'B': return 'H';
        case 'D': return 'H';
        case 'C':
          if (c.CL + c.DD + c.DE === 0 || c.CVBig >= 3 || c.BBAll + c.CVAll >= 5) return 'B';
          if (c.BBAll + c.CVAll === 2) return 'F';
          if (c.AV + c.AO >= 1) return 'E';
          if (c.AS >= 1) return prob(0.5, 'E', 'F');
          return 'F';
        case 'E': return 'G';
        case 'F':
          if (c.BBAll + c.CVAll + c.CAAll >= 5) return 'G';
          if (c.BBAll + c.CVBig <= 2 && c.CL >= 1 && c.DD + c.DE >= 2) {
            if (c.fastPlus) return 'J';
            if (Math.random() < 0.47) return 'J';
          }
          if (c.CL === 0 && Math.random() < 0.35) return 'G';
          if (c.DD + c.DE <= 1 && Math.random() < 0.35) return 'G';
          return prob(0.15, 'G', 'M');
        case 'G': return 'J';
        case 'J': return 'P';
        case 'H':
          if (c.CVBig >= 1 || c.BBAll + c.CVL >= 2 || c.DD <= 2 || c.CL + c.DD <= 3) return 'G';
          if (c.CL + c.DD >= 5) return 'L';
          if (c.CL === 0) return 'G';
          return prob(0.35, 'G', 'L');
        case 'L':
          if (c.DD + c.CL + c.CAAll === 6) return 'J';
          if (c.BBAll + c.CVAll === 0) return 'N';
          return prob(0.5, 'N', 'O');
        case 'M':
          if (c.CL >= 1 && c.DD >= 1) return 'P';
          return prob(0.65, 'P', 'K');
        case 'N': return 'P';
        default: return null;
      }
    },
  },

  '3-5': {
    id: '3-5', name: '3-5 北方AL海域 (EO)', targetAirAS: 332, targetAirASPlus: 664, losCn: 4, losReq: 28,
    routeLosSaturation: { below: 23, atLeast: 40 }, // F 23~28, G 35~40 bands. Wave 67: LoS < below / >= atLeast route alike (census sharing; verify_wave67_census.js)
    nodes: cloneMapNodes('3-5', {
      A: { isDeadEnd: true }, I: { isDeadEnd: true }, J: { isDeadEnd: true },
    }),
    route(cur, fleet, hq, calcLoS) {
      const c = fleetCounts(fleet);
      switch (cur) {
        case 'START':
          if (c.CVAll >= 1 || c.BBAll >= 2 || c.BBAll + c.CAAll >= 3 || c.SSAll >= 3 || c.CLT >= 1) return 'B';
          if (c.DD >= 5) return 'F';
          if (c.DD === 4) return prob(0.25, 'B', 'F');
          return prob(0.5, 'B', 'F');
        case 'B':
          if (c.BBAll + c.CVAll >= 5 || c.CVAll >= 4 || c.SSAll >= 4) return 'A';
          if (c.BBAll + c.CVAll + c.CAAll >= 5 || c.BBAll >= 3 || c.CVAll >= 2 || c.CLT >= 2) return 'D';
          if (c.CVAll === 0 && c.CL === 1 && c.DD >= 2) return 'E';
          return 'C';
        // Fixed edges per wiki: C -> F (semi-south), E -> H (Hoppou)
        case 'C': return 'F';
        case 'D': return 'H';
        case 'E': return 'H';
        case 'F':
          if (c.BBAll + c.CVAll >= 1 || c.LHA >= 1 || c.CL + c.CLT >= 4 || c.CAAll >= 2) return 'E';
          if (c.CAAll === 1) return prob(0.25, 'E', 'G');
          if (c.CL <= 2) return 'G';
          return prob(0.15, 'E', 'G');
        case 'G': {
          const los = calcLoS(fleet, hq, 4);
          if (los >= 28) return 'K';
          if (los < 23) return 'I';
          return prob((los - 23) / 5, 'K', 'I');
        }
        case 'H': {
          // 2024-11 wikiwiki update: LHA >= 1 -> J unconditionally on its own
          if (c.BBAll + c.CVAll >= 4 || c.LHA >= 1) return 'J';
          const los = calcLoS(fleet, hq, 4);
          if (los >= 40) return 'K';
          if (los < 35) return 'J';
          return prob((los - 35) / 5, 'K', 'J');
        }
        default: return null;
      }
    },
  },

  '4-1': {
    id: '4-1', name: '4-1 加姆岛攻略作战', targetAirAS: 36, targetAirASPlus: 72, losCn: 0, losReq: 0,
    // B is NOT a dead end (A -> B -> D); G -> J directly; D is normal-cost ASW node per wiki!
    nodes: cloneMapNodes('4-1', { D: { normalCost: true }, E: { isDeadEnd: true }, I: { isDeadEnd: true } }),
    route(cur, fleet) {
      const c = fleetCounts(fleet);
      switch (cur) {
        case 'START': return prob(0.5, 'A', 'C');
        case 'A': return 'B';
        case 'B': return 'D';
        case 'C':
          if (c.BBAll + c.CVAll >= 5) return 'E';
          if (c.BBAll + c.CVAll === 4) return prob(0.7, 'E', 'F');
          if (c.BBAll + c.CVAll === 3) return prob(0.5, 'E', 'F');
          return 'F';
        case 'F':
          if (c.BBAll + c.CVAll >= 1) return 'D';
          // wikiwiki 4-1 F: (DD+DE)<=3 -> D; else (CL+CT)>=1 -> H or CAAll===0 -> H (allows 2 CLT + 4 DD to skip D)
          if (c.DD + c.DE <= 3) return 'D';
          if (c.CL + c.CT >= 1 || c.CAAll === 0) return 'H';
          return 'D';
        case 'D':
          if (c.BBAll + c.CVAll >= 5) return 'H';
          if (c.SSAll >= 1) return prob(0.3, 'G', 'H');
          if (c.BBAll + c.CVAll === 4) return 'G';
          if (c.BBAll + c.CVAll >= 1) {
            if (c.DD + c.DE >= 4) return 'H';
            if (c.DD + c.DE === 3) return 'G';
            if (c.DD + c.DE === 2) {
              // ww 「軽巡0隻でG」 is the narrow 軽巡 (CL only): the next ww rule lists 練巡 separately「(重巡級+軽巡+練巡)3隻」, zh
              // 「CL=0 去G」 likewise, and the ww comments (2023-12-06) read 練巡 as not (狭義の)軽巡 here. Wave 51 kept CL (audit20 G-2
              // proposed CL + CT; ww's 「軽巡級 = 軽巡+練巡+雷巡」 note is about the 軽巡級 label, not this line).
              if (c.CL === 0) return 'G';
              if (c.CAAll >= 1 && c.CAAll + c.CL + c.CT === 3) return 'H';
              return prob(0.5, 'G', 'H');
            }
            return 'G'; // DD+DE <= 1
          }
          return c.DD + c.DE >= 2 ? 'H' : 'G';
        case 'G': return 'J';
        case 'H':
          // Wave 19: wikiwiki 4-1 H「潜水艦を含むとランダム（1隻でランダム、2隻以上でI？）」; en/zh.kcwiki say any SS forces I.
          // KCNav (tsunkit.net, edges 9 H->I / 13 H->J, mainComp "SS 5XX", queried 2026-11-29): exactly-1-SS fleets
          // I 11 : J 5 (16 sorties, J observed 5x -> NOT forced I); 2+ SS fleets I 30 : J 0. Follow wikiwiki (primary,
          // and KCNav-consistent): 1 SS -> unbiased random, 2+ SS -> I.
          if (c.SSAll >= 2) return 'I';
          if (c.SSAll === 1) return prob(0.5, 'J', 'I');
          if (c.BBAll + c.CVAll >= 5) return 'I';
          if (c.DD + c.DE >= 2 && c.BBAll + c.CVAll <= 1) return 'J';
          return prob(0.5, 'J', 'I');
        default: return null;
      }
    },
  },

  '4-2': {
    id: '4-2', name: '4-2 咖喱洋海域', targetAirAS: 84, targetAirASPlus: 168, losCn: 0, losReq: 0,
    // B is normal-cost ASW node per wiki
    // Wave 19: F is NOT a dead end — KC3 edge #10 F->J (wikiwiki: J = ボーキサイト resource node, no outgoing edge).
    nodes: cloneMapNodes('4-2', {
      B: { normalCost: true }, I: { isDeadEnd: true }, J: { isDeadEnd: true }, K: { isDeadEnd: true },
    }),
    route(cur, fleet) {
      const c = fleetCounts(fleet);
      switch (cur) {
        case 'START': {
          // Wave 62: DD+DE = 2 / 3 depend on the carrier count (wikiwiki 4-2「(駆逐+海防)、空母の数と分岐先」 table, footnote *6 = KCNav:
          // 2隻 正規空母2以上 約55% / 空母系2以上 約60% / 空母系1 約65% / 空母系0 70~75%; 3隻 空母系2以上 70~75% / 1以下 75~80%), replacing
          // the zh.kcwiki single values 57.72% / 71.69%. KCNav (tsunkit.net edges 1 START->A / 2 START->B, 2025-06-01~2026-12-06):
          // DD+DE=2: CV系0 2360/3185 = 74.1%, CV系1 5284/8402 = 62.9%, CVBig>=2 36686/65594 = 55.9%, CV系>=2 & CVBig<=1 37583/62195 =
          // 60.4%; DD+DE=3: CV系<=1 4804/6294 = 76.3%, CV系>=2 49040/67998 = 72.1%; DD+DE=4 87.0% (n=4958, zh 86.06% kept).
          // DD+DE = 0 / 1 / 4 / 5 / 6 keep the zh.kcwiki table. Still one prob() draw (RNG order unchanged).
          const dd = c.DD + c.DE;
          let pA;
          if (dd === 2) pA = c.CVBig >= 2 ? 0.56 : c.CVAll >= 2 ? 0.60 : c.CVAll === 1 ? 0.63 : 0.74;
          else if (dd === 3) pA = c.CVAll >= 2 ? 0.72 : 0.76;
          else pA = [0.0996, 0.172, null, null, 0.8606, 0.9144, 0.9114][Math.min(6, dd)];
          return prob(pA, 'A', 'B');
        }
        case 'B': return 'D';
        case 'E': return 'G';
        case 'F': return 'J';
        case 'A':
          if (c.DD + c.DE <= 1) return 'E';
          // Wave 55b: SS (with DD+DE>=2): wikiwiki / zh only say ランダム / 随机; KCNav (edges 3 / 5, all retained data, every SS comp
          // E-leaning, no sub-condition by ship type / count): E 83.1% (n=320; 86.2% without the main 2CVL+CL+2DD+SS comp) -> E 83%.
          if (c.SSAll >= 1) return prob(0.17, 'C', 'E');
          if (c.DD + c.DE >= 4) return 'C';
          if (c.CL >= 1) return c.DD + c.DE >= 3 ? 'C' : prob(0.85, 'C', 'E');
          // Wave 19 (P3): wikiwiki 4-2 A「(駆逐+海防)3隻でCマス寄り(85%) / それ以外はCマス寄り(55%?)」(was 60% for both)
          if (c.DD + c.DE === 3) return prob(0.85, 'C', 'E');
          return prob(0.55, 'C', 'E');
        case 'C':
          if (c.DD + c.DE <= 1 || c.BBAll + c.CVAll >= 4) return 'G';
          if (c.BBAll + c.CVAll === 3) return c.CL >= 1 ? prob(0.65, 'G', 'L') : prob(0.85, 'G', 'L');
          if (c.CL >= 1 || c.DD + c.DE >= 4) return 'L';
          return prob(0.65, 'G', 'L');
        case 'D': {
          // Wave 19 (P3): wikiwiki 4-2 D「(戦艦級+空母系)6隻でH / 2隻以下の場合: (駆逐+海防)2隻以上でC, それ以外はH寄り(60%) /
          // (駆逐+海防)1隻以下でH寄り(85%) / 戦艦級4隻でH寄り(70%) / それ以外はランダム（片寄りなし）」.
          // zh.kcwiki-only「(軽巡+駆逐+海防)4隻以上でC」kept inside the heavy<=2 branch (the only place it can still fire).
          const heavy = c.BBAll + c.CVAll;
          if (heavy === 6) return 'H';
          if (heavy <= 2) {
            if (c.DD + c.DE >= 2 || c.CL + c.DD + c.DE >= 4) return 'C';
            return prob(0.40, 'C', 'H');
          }
          if (c.DD + c.DE <= 1) return prob(0.15, 'C', 'H');
          if (c.BBAll === 4) return prob(0.30, 'C', 'H');
          return prob(0.5, 'C', 'H');
        }
        case 'H':
          if (c.DD >= 2) return 'G';
          if (c.DD + c.DE >= 2) return prob(0.8, 'G', 'K');
          if (c.BBAll + c.CVAll >= 5) return prob(0.2, 'G', 'K');
          return prob(0.5, 'G', 'K');
        case 'G': {
          if (c.DD + c.DE >= 3) return 'L';
          if (c.DD + c.DE === 2) {
            if (c.CL >= 1 || c.CAV >= 1 || c.AV >= 1 || c.BBAll === 4) return 'L';
            return prob(0.65, 'L', 'F');
          }
          // Wave 19 (P3): wikiwiki 4-2 G「潜水艦を含むとFマス寄りのランダム」precedes the heavy-count tiers -> F 62.5% / L
          // (「寄り」without ratio). Previously SS only changed the failure destination (F80/I20) of the L-biased tiers.
          if (c.SSAll >= 1) return prob(0.625, 'F', 'L');
          const failDest = 'F';
          if (c.BBAll + c.CVAll >= 5) return prob(0.2, 'L', 'I');
          if (c.BBAll + c.CVAll >= 3) return prob(0.52, 'L', failDest);
          if (c.BBAll + c.CVAll === 2) return prob(0.6, 'L', failDest);
          return prob(0.85, 'L', failDest);
        }
        default: return null;
      }
    },
  },

  '4-3': {
    id: '4-3', name: '4-3 里兰卡岛', targetAirAS: 155, targetAirASPlus: 310, losCn: 0, losReq: 0,
    // A and C are normal-cost ASW nodes per wiki
    nodes: cloneMapNodes('4-3', {
      A: { normalCost: true }, C: { normalCost: true },
      I: { isDeadEnd: true }, J: { isDeadEnd: true }, M: { isDeadEnd: true },
    }),
    route(cur, fleet) {
      const c = fleetCounts(fleet);
      switch (cur) {
        case 'START':
          if (c.CVBig >= 1) return 'C';
          if (c.DD + c.DE >= 4 && (c.fast || c.BBAll + c.CVL === 0)) return 'D';
          if (c.DD + c.DE >= 3 && c.CL >= 1) return 'D';
          if ((c.DD + c.DE === 2 && c.CL >= 1) || (c.DD + c.DE >= 2 && c.AO >= 1)) return 'A';
          return prob(0.35, 'A', 'C');
        case 'A':
          if (c.AV + c.AO + c.BBV >= 1) return 'B';
          if (c.DD + c.DE >= 2 && c.CA >= 2) return 'D';
          if (c.CVL >= 1) return 'B';
          return prob(0.5, 'B', 'D');
        case 'B':
          if (c.BBAll + c.CVAll >= 3 || c.DD + c.DE <= 1) return 'E';
          return c.fast ? 'G' : prob(0.65, 'E', 'G');
        // Per wikiwiki & KC3 edge table: E -> G (NOT E -> F)
        case 'E': return 'G';
        case 'D': return 'H';
        case 'C':
          if (c.BBAll + c.CVAll >= 4 || c.SSAll === c.n) return 'F';
          if (c.DD + c.DE >= 2) {
            if (c.CL === 1 && c.SSAll === 0) return 'D';
            if (c.CL >= 2) return prob(0.35, 'D', 'F');
            return prob(0.175, 'D', 'F');
          }
          return prob(0.05, 'D', 'F');
        case 'F':
          // wikiwiki 4-3 F only says "それ以外はKマス寄りのランダム"; zh.kcwiki (NGA) gives the chained tiers below,
          // matched by KCNav edge data within ~2pp (fast heavy>=3: 48.0% K; slow heavy>=3: 80.6%; slow DD+DE<=1: 86.1%).
          if (c.SSAll >= 1 || c.DD === 0 || c.CVAll === 0) return 'K';
          if (c.BBAll + c.CVAll >= 3 && Math.random() < 0.5) return 'K';
          if (c.DD + c.DE <= 1 && Math.random() < 0.65) return 'K';
          if (!c.fast && Math.random() < 0.65) return 'K';
          return 'H';
        case 'G':
          if (c.CVL === 0) return 'J';
          return prob(0.65, 'H', 'I');
        case 'H': {
          // Wave 55 (geminireview §37): zh.kcwiki 4-3 带路条件 (NGA 梦美 pid=330615993)「CV系=2：70%去N / DD+DE>=2：70%去N /
          // 其余去I」, i.e. two independent 70% rolls: both 91% N, one 70% N, neither -> I. Restores the pre-Wave-18 rule (Wave 18
          // had replaced it by wikiwiki 2020/06/23's 90 / 80 / 70% with no I-only tier). KCNav edges 14 / 20, 2024-12~2026-11
          // (single fleets, wildcard comp queries): CV=2 & DD+DE>=2 91.4% N (n=26412); CV=2 & DD+DE<=1 71.3% (787); CV<=1 &
          // DD+DE>=2 69.0% (5603); CV<=1 & DD+DE<=1 0/17 (-> I); CV=0 & CA=2 (wikiwiki 80%) 66.7% (99, DD+DE>=2), 0/2 (DD+DE<=1);
          // CV=2 with DD<2 but DD+DE>=2 91.3% (23) -> DD+DE. CV>=3 & DD+DE<=1: no samples (zh: I).
          const cv2 = c.CVAll === 2, dd2 = c.DD + c.DE >= 2;
          if (!cv2 && !dd2) return 'I';
          return prob(cv2 && dd2 ? 0.91 : 0.70, 'N', 'I');
        }
        case 'K':
          // SS / CVAll>=3 / CVAll===0 / (DD+DE)<=1 -> L (zh.kcwiki = wikiwiki); else zh (NGA 梦美)「其余约60%去L，40%去N」.
          // Wave 55: restores the pre-Wave-18 60%; Wave 18 had used wikiwiki's "?" tiers (CV1 80~90% / CV2 65~70% / CV1+AV|CVL1 55%).
          // KCNav edges 12 / 21 (2024-12~2026-11): random branch 57.3% L (837/1462); CVAll=1 50.7% (75, wikiwiki 80~90%);
          // CVAll=2 57.6% (1385). It varies with BB+CV (2: 49.8%, 3: 69.3%, 4: 8/8) but not cleanly (3: BBV+CV+CVL+CAV 78%,
          // FBB+2CV+CAV 57%) and no wiki gives such a split, so the zh flat rate is kept.
          if (c.DD + c.DE <= 1 || c.CVAll >= 3 || c.CVAll === 0 || c.SSAll >= 1) return 'L';
          return prob(0.6, 'L', 'N');
        case 'L':
          // wikiwiki 4-3 L order: (CL+DD+DE)===0 / (BB+CV)>=5 / CVAll===0 -> M; CV(B)===3 -> M?; CA>=2 -> N;
          // SS -> random; (BB+CV)<=2 -> N; else random
          if (c.CL + c.DD + c.DE === 0 || c.BBAll + c.CVAll >= 5 || c.CVAll === 0) return 'M';
          // wiki marks this rule with "?" (uncertain); implemented deterministically per wiki text, >=3 keeps CV4 monotonic
          if (c.CVBig >= 3) return 'M';
          if (c.CA >= 2) return 'N';
          if (c.SSAll >= 1) return prob(0.5, 'M', 'N');
          if (c.BBAll + c.CVAll <= 2) return 'N';
          // 「それ以外はランダム」 (wikiwiki gives no ratio). zh 西方海域/4-3 带路条件 (NGA 梦美) gives the split:
          // 「BB系+CV系=3：35%去M，65%去N」 / 「BB系+CV系=4：50%去M，50%去N」 (5+ already returned M above)
          return c.BBAll + c.CVAll === 3 ? prob(0.35, 'M', 'N') : prob(0.5, 'M', 'N');
        default: return null;
      }
    },
  },

  '7-1': {
    id: '7-1', name: '7-1 文莱泊地冲', targetAirAS: 0, targetAirASPlus: 0, losCn: 0, losReq: 0,
    // Per wikiwiki & KC3: A (whirlpool) -> C -> E -> G -> H; H sends (BB+CV)>=2 -> J
    nodes: cloneMapNodes('7-1', {
      I: { isDeadEnd: true }, J: { isDeadEnd: true }, K: { normalCost: true },
    }),
    route(cur, fleet) {
      const c = fleetCounts(fleet);
      switch (cur) {
        case 'START':
          // Wave 19 (P3): wikiwiki 7-1 出撃「潜水艦を含む場合: (戦艦級+空母系)1隻以上でB/Dランダム / 5隻以上でB/Dランダム /
          // 4隻以下でランダム」then「(戦艦級+空母系)1隻以上でB / 6隻でB / 5隻 または 補給艦でD / 4隻以下でF」.
          // The 6-ship SS 80% B is a zh.kcwiki number for that random and is kept; SS + heavy on a <=4-ship fleet is B/D
          // (was a 3-way B/D/F roll).
          if (c.SSAll >= 1) {
            if (c.BBAll + c.CVAll >= 1 || c.n >= 5) return c.n === 6 ? prob(0.8, 'B', 'D') : prob(0.5, 'B', 'D');
            const r = Math.random(); return r < 1 / 3 ? 'B' : r < 2 / 3 ? 'D' : 'F';
          }
          if (c.BBAll + c.CVAll >= 1 || c.n === 6) return 'B';
          if (c.n === 5 || c.AO >= 1) return 'D';
          return 'F';
        case 'A': return 'C';
        case 'B':
          if (c.CVBig >= 1 || c.BBAll >= 1 || c.CVL >= 2 || c.CAAll >= 3) return 'A';
          return c.DD + c.DE >= 2 ? 'C' : prob(0.5, 'A', 'C');
        case 'C': return 'E';
        case 'D':
          if (c.DD + c.DE === 5) return 'E';
          if (c.DD + c.DE === 4) {
            if ((c.CL === 1 && c.DD === 4) || c.CT >= 1 || c.AO >= 1 || c.DE === 3) return 'E';
            return c.AV === 0 ? 'C' : prob(0.5, 'C', 'E');
          }
          return (c.AO >= 1 && c.DE === 3) ? 'E' : 'C';
        case 'E': return 'G';
        case 'F': return 'G';
        case 'G': return 'H';
        case 'H':
          // Wave 19: wikiwiki 7-1 H (2020/03/07):「軽巡1隻以上 かつ 駆逐4隻以上でK / 駆逐1隻以上 かつ 海防3隻以上でK /
          //   補給1隻以上でIまたはKのランダム？ / (戦艦級+空母系)2隻以上でJ / (戦艦級+空母系)1隻でランダム / それ以外はランダム
          //   （I:J:K = 20~25%?:5~10%?:70~75%?）」. en/zh.kcwiki write「CL = 1 AND DD >= 4」(CL===1).
          // KCNav (edges 9 H->I / 10 H->J / 11 H->K, mainComp "CL CL DD DD DD DD", 2026-11-29): I 0, J 0 (all retained data),
          // K 1 (since 2025-01; the all-time K query timed out) — tiny sample, not contradicting wikiwiki -> wikiwiki CL>=1.
          // P3: wikiwiki AO rule (I/K random, "?") added as unbiased 50% (en: "random between I and K if fleet contains AO").
          if ((c.CL >= 1 && c.DD >= 4) || (c.DD >= 1 && c.DE >= 3)) return 'K';
          // Wave 55c: AO ratio from KCNav (edges 9 / 10 / 11, yearly windows 2022~2026, AO fleets outside the two fixed-K lines):
          // I 148 / K 47 = 75.9% I (2022 67.6%, 2023 74.2%, 2024~25 71%, 2025~26 79.2%); one fleet goes both ways (I 49 / K 13), so a
          // random, not a sub-condition; LoS does not separate I from K. wikiwiki / en give no ratio (was an unbiased 50%).
          if (c.AO >= 1) return prob(0.25, 'K', 'I');
          if (c.BBAll + c.CVAll >= 2) return 'J';
          { const r = Math.random(); return r < 0.70 ? 'K' : r < 0.90 ? 'I' : 'J'; }
        default: return null;
      }
    },
  },

  '7-2-1': {
    id: '7-2-1', name: '7-2-1 塔威塔威泊地冲 (P1)', targetAirAS: 0, targetAirASPlus: 0, losCn: 4, losReq: 47,
    routeLosSaturation: { below: 46, atLeast: 46 }, // E: >= 46 G. Wave 67: LoS < below / >= atLeast route alike (census sharing; verify_wave67_census.js)
    // P1: A -> B -> C (NOT a dead end!); D is a dead end (H~M unlocked only in P2!)
    // Wave 62: M (7-2's gauge-2 boss) is a plain terminal battle here, so every map has exactly one boss (G; checked at load
    // below). H~M are unreachable in gauge 1 (lint whitelist); I / J / K are flagged dead ends like H / L (no gauge-1 route).
    nodes: cloneMapNodes('7-2', {
      D: { isDeadEnd: true }, F: { isDeadEnd: true }, G: { type: 'boss' },
      H: { isDeadEnd: true }, I: { isDeadEnd: true }, J: { isDeadEnd: true }, K: { isDeadEnd: true }, L: { isDeadEnd: true },
      M: { type: 'battle', isDeadEnd: true },
    }, '7-2-1'),
    route(cur, fleet, hq, calcLoS) {
      const c = fleetCounts(fleet);
      switch (cur) {
        case 'START':
          if (c.SSAll >= 1 || c.DD + c.DE <= 1) return 'A';
          if (c.n === 6) return (c.CVBig >= 2 || c.BBAll + c.CVBig >= 4 || c.CL + c.CT >= 3) ? 'A' : 'B';
          if (c.n === 5) return (c.CVBig >= 3) ? 'A' : (c.BBAll + c.CVBig >= 1 || c.CL + c.CT >= 2 || c.DE <= 2) ? 'B' : 'C';
          return (c.BBAll + c.CVBig >= 1 || c.DD + c.DE <= 2) ? 'B' : 'C';
        case 'A': return 'B';
        case 'B': return 'C';
        case 'C':
          if (c.AO >= 1 || c.SSAll >= 1) return 'D';
          if (c.n === 6) return (c.BBAll + c.CVBig >= 1) ? 'D' : (c.DD + c.DE >= 4 ? 'E' : 'D');
          if (c.n === 5) return (c.BBAll + c.CVBig >= 2) ? 'D' : (c.DD + c.DE >= 4 || c.DE >= 3 ? 'E' : 'D');
          return (c.BBAll + c.CVBig >= 2) ? 'D' : (c.DD + c.DE >= 3 || c.DE >= 2 ? 'E' : 'D');
        case 'E': {
          // Wave 19 (P3): wikiwiki 7-2 E「5隻以下でG / (駆逐+海防)5隻以上でG / 駆逐1隻以上 かつ 海防3隻以上でG / 索敵スコア46?以上でG」.
          // en: "fail LoS (<= 46)" i.e. 47 needed; wikiwiki (primary, marked "?") -> 46. losReq stays 47 as a conservative optimizer target.
          if (c.n <= 5 || c.DD + c.DE >= 5 || (c.DD >= 1 && c.DE >= 3)) return 'G';
          return calcLoS(fleet, hq, 4) >= 46 ? 'G' : 'F';
        }
        default: return null;
      }
    },
  },

  '7-2-2': {
    id: '7-2-2', name: '7-2-2 塔威塔威泊地冲 (P2)', targetAirAS: 359, targetAirASPlus: 718, losCn: 4, losReq: 69,
    routeLosSaturation: { below: 46, atLeast: 69 }, // E: >= 46 G; K 63~69 band. Wave 67: LoS < below / >= atLeast route alike (census sharing; verify_wave67_census.js)
    // Per wikiwiki & KC3: A (whirlpool) -> B -> C -> D -> (H) -> I -> M (NOT a dead end!); H is air_raid
    nodes: cloneMapNodes('7-2', {
      // Wave 19: J is NOT a dead end — KC3 edge #13 J->K (wikiwiki: K = 燃料 resource node, no outgoing edge).
      F: { isDeadEnd: true }, G: { isDeadEnd: true },
      H: { type: 'air_raid' }, L: { isDeadEnd: true }, K: { isDeadEnd: true }, M: { type: 'boss' },
    }, '7-2-2'),
    route(cur, fleet, hq, calcLoS) {
      const c = fleetCounts(fleet);
      switch (cur) {
        case 'START':
          if (c.SSAll >= 1 || c.DD + c.DE <= 1) return 'A';
          if (c.n === 6) return (c.CVBig >= 2 || c.BBAll + c.CVBig >= 4 || c.CL + c.CT >= 3) ? 'A' : 'B';
          if (c.n === 5) return (c.CVBig >= 3) ? 'A' : (c.BBAll + c.CVBig >= 1 || c.CL + c.CT >= 2 || c.DE <= 2) ? 'B' : 'C';
          return (c.BBAll + c.CVBig >= 1 || c.DD + c.DE <= 2) ? 'B' : 'C';
        case 'A': return 'B';
        case 'B': return 'C';
        case 'C':
          if (c.AO >= 1 || c.SSAll >= 1) return 'D';
          if (c.n === 6) return (c.BBAll + c.CVBig >= 1) ? 'D' : (c.DD + c.DE >= 4 ? 'E' : 'D');
          if (c.n === 5) return (c.BBAll + c.CVBig >= 2) ? 'D' : (c.DD + c.DE >= 4 || c.DE >= 3 ? 'E' : 'D');
          return (c.BBAll + c.CVBig >= 2) ? 'D' : (c.DD + c.DE >= 3 || c.DE >= 2 ? 'E' : 'D');
        case 'E': {
          // Wave 19 (P3): wikiwiki 7-2 E「5隻以下でG / (駆逐+海防)5隻以上でG / 駆逐1隻以上 かつ 海防3隻以上でG / 索敵スコア46?以上でG」.
          // en: "fail LoS (<= 46)" i.e. 47 needed; wikiwiki (primary, marked "?") -> 46. losReq stays 47 as a conservative optimizer target.
          if (c.n <= 5 || c.DD + c.DE >= 5 || (c.DD >= 1 && c.DE >= 3)) return 'G';
          return calcLoS(fleet, hq, 4) >= 46 ? 'G' : 'F';
        }
        case 'D':
          if (c.fastPlus) return 'I';
          if (c.BBAll + c.CVAll >= 4) return 'H';
          if (c.BBAll + c.CVAll === 3) return c.fast ? 'I' : 'H';
          if (c.BBAll + c.CVAll === 2) return c.fast ? 'I' : prob(0.35, 'H', 'I');
          return 'I';
        case 'H': return 'I';
        case 'J': return 'K';
        case 'I': {
          if (c.AO >= 1 || (c.AV >= 1 && c.DD + c.DE >= 3)) return 'J';
          const los = calcLoS(fleet, hq, 4);
          if (los >= 69) return 'M';
          if (los < 63) return 'L';
          return prob((los - 63) / 6, 'M', 'L');
        }
        default: return null;
      }
    },
  },
};

// ---- Phase D (E8 / E10): map-level metadata of the 22 legacy maps ----------------------------------------------------
// baseMapId = RAW_MAP_NODES / MAELSTROM_TABLE / poi map key; isEO = extra-operation map; hasPhases = enemy pools depend on
// the gauge phase (pre / final / post: the optimizer's phase warning); minFleetSize = smallest fleet the global optimizer
// enumerates (1-1 / 1-2 route by fleet size down to 3 ships). gauge = { kills, clearRank } (optional, informational).
// Wave 62: 1-5 hasPhases false (Wave 38: KCNav shows no gauge-phase dependence, its pools carry no phases -> the optimizer's
// phase notice was misleading); 1-6 keeps it because the gauge phase sets the goal N's resource reward (RESOURCE_NODE_GAINS
// byPhase) although its enemy pools do not depend on it -> phaseOnlyGains: the notice says so.
const LEGACY_MAP_META = {
  '1-1': { minFleetSize: 3 },
  '1-2': { minFleetSize: 3 },
  '1-5': { isEO: true },
  '1-6': { isEO: true, hasPhases: true, phaseOnlyGains: true },
  // Wave 51: the boss pool O depends on the gauge phase (KCB_LEG['2-5'].O.ph: final form = P5 / P6 only) -> phase notice
  '2-5': { isEO: true, hasPhases: true },
  '3-5': { isEO: true, hasPhases: true },
  '7-2-1': { baseMapId: '7-2', hasPhases: true },
  '7-2-2': { baseMapId: '7-2', hasPhases: true },
};
for (const [id, m] of Object.entries(MAPS)) {
  const meta = LEGACY_MAP_META[id] || {};
  m.baseMapId = meta.baseMapId || id;
  m.isEO = !!meta.isEO;
  m.hasPhases = !!meta.hasPhases;
  if (meta.phaseOnlyGains) m.phaseOnlyGains = true;
  if (meta.minFleetSize != null) m.minFleetSize = meta.minFleetSize;
  // Wave 62: the module loader's「exactly one boss node」check, now for the legacy maps too (a goal map such as 1-6 has none
  // and needs an isGoal node instead). 7-2-1 used to keep 7-2's gauge-2 boss M typed 'boss' (two bosses G / M).
  const bossCount = Object.values(m.nodes).filter((n) => n && n.type === 'boss').length;
  const hasGoal = Object.values(m.nodes).some((n) => n && n.isGoal);
  if (!(bossCount === 1 || (bossCount === 0 && hasGoal))) {
    throw new Error(`maps.js: legacy map ${id} must have exactly one boss node (or none and a goal node), has ${bossCount}`);
  }
}

// ---- Phase D (§4.1): map modules src/data/maps_phaseD/<baseMapId>.js ----------------------------------------------------
// Each module exports { baseMapId, maelstrom?, extraComps?, compRules?, resourceGains?, poiCells?, routeShipGroups?, defs: [...] }
// (contract: see registerMapModule). Modules are loaded in file-name order; the tables are merged into MAELSTROM_TABLE /
// EXTRA_COMPS_BY_MAP / COMP_RULES_BY_MAP before the defs are cloned, so cloneMapNodes treats them like the built-in maps.
const PHASE_D_DIR = path.join(__dirname, 'maps_phaseD');
const GAUGE_PHASES = ['pre', 'final', 'post'];
const RES_KEYS = ['fuel', 'ammo', 'steel', 'bauxite'];
const isHqBound = (x) => Number.isInteger(x) && x >= 1 && x <= 120;
// Phase D3: optional comp fields (weightByPhase / optionalMaxHq / optionalPhaseHq), resource-node bonus fields and mapWarnings
function validateCompExtras(c, where) {
  if (c.weight != null && !(typeof c.weight === 'number' && c.weight > 0)) throw new Error(`${where}: weight must be a positive number`);
  validateCompEscort(c, where);
  if (c.weightByPhase != null) {
    if (typeof c.weightByPhase !== 'object') throw new Error(`${where}: weightByPhase must be an object { pre?, final?, post? }`);
    for (const [ph, w] of Object.entries(c.weightByPhase)) {
      if (!GAUGE_PHASES.includes(ph)) throw new Error(`${where}: weightByPhase.${ph}: phase must be pre / final / post`);
      if (!(typeof w === 'number' && w > 0)) throw new Error(`${where}: weightByPhase.${ph} must be a positive number (use phases to exclude a comp)`);
    }
  }
  // KCNav calibration: weightByHq = [{ maxHq, weight }, ...] -- ascending integer maxHq bands, the last one 120, positive weights;
  // not combined with weightByPhase on the same comp (sortie.js applyHqWeights)
  if (c.weightByHq != null) {
    const b = c.weightByHq;
    if (!Array.isArray(b) || !b.length) throw new Error(`${where}: weightByHq must be a non-empty array of { maxHq, weight }`);
    b.forEach((x, i) => {
      if (!x || typeof x !== 'object' || !isHqBound(x.maxHq)) throw new Error(`${where}: weightByHq[${i}].maxHq must be an integer 1..120`);
      if (i > 0 && !(x.maxHq > b[i - 1].maxHq)) throw new Error(`${where}: weightByHq bands must have ascending maxHq`);
      if (!(typeof x.weight === 'number' && x.weight > 0)) throw new Error(`${where}: weightByHq[${i}].weight must be a positive number (use minHq / maxHq to exclude a comp)`);
      if (x.weightByPhase != null) {
        if (typeof x.weightByPhase !== 'object' || Array.isArray(x.weightByPhase)) throw new Error(`${where}: weightByHq[${i}].weightByPhase must be an object { pre?, final?, post? }`);
        for (const [ph, w] of Object.entries(x.weightByPhase)) {
          if (!GAUGE_PHASES.includes(ph)) throw new Error(`${where}: weightByHq[${i}].weightByPhase.${ph}: phase must be pre / final / post`);
          if (!(typeof w === 'number' && w > 0)) throw new Error(`${where}: weightByHq[${i}].weightByPhase.${ph} must be a positive number`);
        }
      }
      const extra = Object.keys(x).filter((k) => !['maxHq', 'weight', 'weightByPhase'].includes(k));
      if (extra.length) throw new Error(`${where}: weightByHq[${i}]: unknown field(s) ${extra.join(', ')}`);
    });
    if (b[b.length - 1].maxHq !== 120) throw new Error(`${where}: weightByHq: the last band must end at maxHq 120`);
    if (c.weightByPhase != null) throw new Error(`${where}: weightByHq and weightByPhase cannot be combined on one comp (put per-phase weights into the bands: weightByHq[i].weightByPhase)`);
  }
  // Wave 33d: weightByGaugeLeft = [{ min, max, weight }, ...] -- integer kills-LEFT ranges of the gauge-reduction phase (inclusive,
  // min >= 2: level 1 is the final form, its own phase), ascending and non-overlapping; weight >= 0 (0 = the comp is absent at those
  // levels). Used only when a run sets gaugeLeft in the 'pre' phase (sortie.js applyGaugeLeftWeights); not combined with weightByHq.
  if (c.weightByGaugeLeft != null) {
    const r = c.weightByGaugeLeft;
    if (!Array.isArray(r) || !r.length) throw new Error(`${where}: weightByGaugeLeft must be a non-empty array of { min, max, weight }`);
    r.forEach((x, i) => {
      if (!x || typeof x !== 'object' || Array.isArray(x)) throw new Error(`${where}: weightByGaugeLeft[${i}] must be an object { min, max, weight }`);
      const extra = Object.keys(x).filter((k) => !['min', 'max', 'weight'].includes(k));
      if (extra.length) throw new Error(`${where}: weightByGaugeLeft[${i}]: unknown field(s) ${extra.join(', ')}`);
      if (!(Number.isInteger(x.min) && x.min >= 2)) throw new Error(`${where}: weightByGaugeLeft[${i}].min must be an integer >= 2 (kills left; 1 = final form)`);
      if (!(Number.isInteger(x.max) && x.max >= x.min)) throw new Error(`${where}: weightByGaugeLeft[${i}].max must be an integer >= min`);
      if (i > 0 && !(x.min > r[i - 1].max)) throw new Error(`${where}: weightByGaugeLeft ranges must be ascending and non-overlapping`);
      if (!(typeof x.weight === 'number' && Number.isFinite(x.weight) && x.weight >= 0)) throw new Error(`${where}: weightByGaugeLeft[${i}].weight must be a number >= 0 (0 = absent at those levels)`);
    });
    if (c.weightByHq != null) throw new Error(`${where}: weightByGaugeLeft and weightByHq cannot be combined on one comp`);
    if (Array.isArray(c.phases) && c.phases.length && !c.phases.includes('pre')) throw new Error(`${where}: weightByGaugeLeft needs a comp drawn in the 'pre' phase (phases ${c.phases.join('/')})`);
  }
  if (c.formationWeights != null) {
    const forms = c.formations || [c.formation || 1];
    if (!(Array.isArray(c.formationWeights) && c.formationWeights.length === forms.length && c.formationWeights.every((w) => typeof w === 'number' && w > 0))) {
      throw new Error(`${where}: formationWeights must be positive numbers parallel to formations [${forms.join(',')}]`);
    }
  }
  // Wave 33b: formationWeightsByHq = [{ maxHq, formationWeights }] -- ascending integer maxHq bands, the last one 120; each band's
  // weights are parallel to formations, >= 0 with a positive sum (a band may rule a formation out); sortie.js picks the band by HQ
  // Wave 33c: formationWeightsByPhase = { pre?, final?, post? } -- per-phase formation weights (parallel to formations, >= 0 with a
  // positive sum); wins over formationWeightsByHq / formationWeights in that phase (phase 'all' uses the others)
  if (c.formationWeightsByPhase != null) {
    const fp = c.formationWeightsByPhase;
    const forms = c.formations || [c.formation || 1];
    if (typeof fp !== 'object' || Array.isArray(fp) || !Object.keys(fp).length) throw new Error(`${where}: formationWeightsByPhase must be an object { pre?, final?, post? }`);
    for (const [ph, w] of Object.entries(fp)) {
      if (!GAUGE_PHASES.includes(ph)) throw new Error(`${where}: formationWeightsByPhase.${ph}: phase must be pre / final / post`);
      if (!(Array.isArray(w) && w.length === forms.length && w.every((v) => typeof v === 'number' && v >= 0) && w.some((v) => v > 0))) {
        throw new Error(`${where}: formationWeightsByPhase.${ph} must be numbers >= 0 (positive sum) parallel to formations [${forms.join(',')}]`);
      }
    }
  }
  if (c.formationWeightsByHq != null) {
    const b = c.formationWeightsByHq;
    const forms = c.formations || [c.formation || 1];
    if (!Array.isArray(b) || !b.length) throw new Error(`${where}: formationWeightsByHq must be a non-empty array of { maxHq, formationWeights }`);
    b.forEach((x, i) => {
      if (!x || typeof x !== 'object' || !isHqBound(x.maxHq)) throw new Error(`${where}: formationWeightsByHq[${i}].maxHq must be an integer 1..120`);
      if (i > 0 && !(x.maxHq > b[i - 1].maxHq)) throw new Error(`${where}: formationWeightsByHq bands must have ascending maxHq`);
      const w = x.formationWeights;
      if (!(Array.isArray(w) && w.length === forms.length && w.every((v) => typeof v === 'number' && v >= 0) && w.some((v) => v > 0))) {
        throw new Error(`${where}: formationWeightsByHq[${i}].formationWeights must be numbers >= 0 (positive sum) parallel to formations [${forms.join(',')}]`);
      }
      const extra = Object.keys(x).filter((k) => !['maxHq', 'formationWeights'].includes(k));
      if (extra.length) throw new Error(`${where}: formationWeightsByHq[${i}]: unknown field(s) ${extra.join(', ')}`);
    });
    if (b[b.length - 1].maxHq !== 120) throw new Error(`${where}: formationWeightsByHq: the last band must end at maxHq 120`);
  }
  // Wave 33b: phaseHq = { phase: { minHq?, maxHq? } } -- per-phase hard HQ bounds that replace minHq / maxHq in that phase
  // (sortie.js filterNodeComps); an empty object = no bound in that phase (7-2 M post)
  if (c.phaseHq != null) {
    if (typeof c.phaseHq !== 'object' || Array.isArray(c.phaseHq)) throw new Error(`${where}: phaseHq must be an object { phase: { minHq?, maxHq? } }`);
    for (const [ph, b] of Object.entries(c.phaseHq)) {
      if (!GAUGE_PHASES.includes(ph)) throw new Error(`${where}: phaseHq.${ph}: phase must be pre / final / post`);
      if (!b || typeof b !== 'object' || Array.isArray(b)) throw new Error(`${where}: phaseHq.${ph} must be an object { minHq?, maxHq? }`);
      const extra = Object.keys(b).filter((k) => !['minHq', 'maxHq'].includes(k));
      if (extra.length) throw new Error(`${where}: phaseHq.${ph}: unknown field(s) ${extra.join(', ')}`);
      if ((b.minHq != null && !isHqBound(b.minHq)) || (b.maxHq != null && !isHqBound(b.maxHq))) throw new Error(`${where}: phaseHq.${ph} bounds must be integers 1..120`);
      if (b.minHq != null && b.maxHq != null && b.minHq > b.maxHq) throw new Error(`${where}: phaseHq.${ph}: minHq > maxHq`);
    }
  }
  if (c.optionalMinHq != null && !isHqBound(c.optionalMinHq)) throw new Error(`${where}: optionalMinHq must be an integer 1..120`);
  if (c.optionalMaxHq != null && !isHqBound(c.optionalMaxHq)) throw new Error(`${where}: optionalMaxHq must be an integer 1..120`);
  if (c.optionalPhaseHq != null) {
    if (typeof c.optionalPhaseHq !== 'object') throw new Error(`${where}: optionalPhaseHq must be an object { phase: { minHq?, maxHq? } }`);
    for (const [ph, b] of Object.entries(c.optionalPhaseHq)) {
      if (!GAUGE_PHASES.includes(ph)) throw new Error(`${where}: optionalPhaseHq.${ph}: phase must be pre / final / post`);
      if (!b || typeof b !== 'object' || (b.minHq == null && b.maxHq == null)) throw new Error(`${where}: optionalPhaseHq.${ph} needs minHq and/or maxHq`);
      if ((b.minHq != null && !isHqBound(b.minHq)) || (b.maxHq != null && !isHqBound(b.maxHq))) throw new Error(`${where}: optionalPhaseHq.${ph} bounds must be integers 1..120`);
    }
  }
}
// ---- Phase L (design_lbas §3.2 / §4.2, addendum A3 / A5): enemy combined fleets, LBAS map data, fleet limits ----------------
// Enemy combined-fleet formation ids (constants.ENEMY_CF_FORMATIONS, L2; checked numerically here so maps.js does not depend on
// the engine table): 11 第一警戒航行序列 / 12 第二 / 13 第三 / 14 第四. A comp with escort must use only these; a comp without
// escort must not use them.
const ENEMY_CF_FORMATION_IDS = [11, 12, 13, 14];
function validateEnemyIdList(list, where, what) {
  if (!(Array.isArray(list) && list.length >= 1 && list.length <= 6)) throw new Error(`${where}: ${what} must be an array of 1..6 enemy ids`);
  for (const id of list) if (!(Number.isInteger(id) && ENEMIES[id])) throw new Error(`${where}: ${what}: enemy ${id} is not in data/enemies.json`);
}
function validateCompEscort(c, where) {
  const forms = Array.isArray(c.formations) ? c.formations : [c.formation || 1];
  if (c.escort != null) {
    validateEnemyIdList(c.escort, where, 'escort');
    validateEnemyIdList(c.ships, where, 'ships (main fleet of a combined comp)');
    if (!forms.length || !forms.every((f) => ENEMY_CF_FORMATION_IDS.includes(f))) throw new Error(`${where}: a comp with escort needs enemy combined formations 11..14 (got ${forms.join(',')})`);
    if (!forms.includes(c.formation)) throw new Error(`${where}: formation ${c.formation} must be one of formations [${forms.join(',')}]`);
  } else if (forms.some((f) => ENEMY_CF_FORMATION_IDS.includes(f)) || ENEMY_CF_FORMATION_IDS.includes(c.formation)) {
    throw new Error(`${where}: enemy combined formations 11..14 need an escort fleet (comp.escort)`);
  }
}

// mapDef.lbas (design §4.2): { area, sortieSquadrons 1..3, maxBases?, distances { node: radius } (the boss node included),
//   distanceOverrides?, raid?, dropWarningsWhenConfigured?, raidWarnings?, source, note? }. Unknown fields are rejected (typo guard).
// The engine (src/engine/lbas.js) reads it; maps without it cannot use LBAS.
//   raid = { phases { pre?, final?, post? } (per-sortie probability), trigger 'bossMove', comps [{ ships, formation(s), weight,
//            phases?, source }] (every phase with p > 0 needs an eligible comp), routeFactors? [{ anyVisited: [nodes], factor 0..1,
//            source }] (the probability is multiplied by factor when the sortie visited any of the nodes before the trigger;
//            several matching entries multiply), source }
//   raidWarnings = mapWarnings lines about raid losses that are dropped only when LBAS is configured AND raids are simulated
//            (effectiveMapWarnings raidOff keeps them)
//   raid.byGaugeLeft (Wave 33d, optional) = { <kills left>: probability 0..1 } for EVERY level 2..gauge.kills of the
//            gauge-reduction phase: replaces phases.pre when a run sets gaugeLeft (6-5: no raid before the 2nd kill). Needs the map's
//            kill gauge; phases.pre must equal the mean over the levels (+-0.005: the pre value is that average); a level with
//            p > 0 needs a raid comp eligible in pre (implied by phases.pre > 0).
const LBAS_KEYS = ['area', 'sortieSquadrons', 'maxBases', 'distances', 'distanceOverrides', 'raid', 'dropWarningsWhenConfigured', 'raidWarnings', 'source', 'note'];
const LBAS_RAID_KEYS = ['phases', 'byGaugeLeft', 'trigger', 'comps', 'routeFactors', 'source', 'note'];
const LBAS_RAID_TRIGGERS = ['bossMove']; // D23: rolled once, on the move into the boss node
const isPosInt = (x) => Number.isInteger(x) && x > 0;
const isNonEmptyStr = (x) => typeof x === 'string' && x.trim() !== '';
function rejectUnknown(o, keys, where) {
  const extra = Object.keys(o).filter((k) => !keys.includes(k));
  if (extra.length) throw new Error(`${where}: unknown field(s) ${extra.join(', ')}`);
}
function validateLbasDef(lb, nodes, mapWarnings, where, gauge = null) {
  if (!lb || typeof lb !== 'object' || Array.isArray(lb)) throw new Error(`${where} must be an object`);
  rejectUnknown(lb, LBAS_KEYS, where);
  if (!isPosInt(lb.area)) throw new Error(`${where}.area must be a positive integer (the base area / world, e.g. 6)`);
  if (!(Number.isInteger(lb.sortieSquadrons) && lb.sortieSquadrons >= 1 && lb.sortieSquadrons <= 3)) throw new Error(`${where}.sortieSquadrons must be an integer 1..3`);
  if (lb.maxBases != null && !(Number.isInteger(lb.maxBases) && lb.maxBases >= lb.sortieSquadrons && lb.maxBases <= 3)) throw new Error(`${where}.maxBases must be an integer sortieSquadrons..3`);
  if (!lb.distances || typeof lb.distances !== 'object' || Array.isArray(lb.distances) || !Object.keys(lb.distances).length) throw new Error(`${where}.distances must be a non-empty object { node: radius }`);
  for (const [node, d] of Object.entries(lb.distances)) {
    if (!nodes[node]) throw new Error(`${where}.distances.${node}: unknown node`);
    if (!isPosInt(d)) throw new Error(`${where}.distances.${node} must be a positive integer`);
  }
  for (const [node, n] of Object.entries(nodes)) if (n && n.type === 'boss' && lb.distances[node] == null) throw new Error(`${where}.distances: the boss node ${node} needs a distance`);
  if (lb.distanceOverrides != null) {
    if (!Array.isArray(lb.distanceOverrides)) throw new Error(`${where}.distanceOverrides must be an array`);
    lb.distanceOverrides.forEach((o, i) => {
      const w = `${where}.distanceOverrides[${i}]`;
      if (!o || typeof o !== 'object') throw new Error(`${w} must be an object { node, radius, ifAnyPlaneIds, source }`);
      rejectUnknown(o, ['node', 'radius', 'ifAnyPlaneIds', 'source'], w);
      if (lb.distances[o.node] == null) throw new Error(`${w}.node ${o.node} has no entry in distances`);
      if (!(isPosInt(o.radius) && o.radius < lb.distances[o.node])) throw new Error(`${w}.radius must be a positive integer below distances.${o.node} (${lb.distances[o.node]})`);
      if (!(Array.isArray(o.ifAnyPlaneIds) && o.ifAnyPlaneIds.length && o.ifAnyPlaneIds.every(isPosInt))) throw new Error(`${w}.ifAnyPlaneIds must be a non-empty array of equipment ids`);
      if (!isNonEmptyStr(o.source)) throw new Error(`${w} needs a source`);
    });
  }
  if (lb.raid != null) {
    const r = lb.raid;
    const w = `${where}.raid`;
    if (typeof r !== 'object' || Array.isArray(r)) throw new Error(`${w} must be null or an object`);
    rejectUnknown(r, LBAS_RAID_KEYS, w);
    if (!r.phases || typeof r.phases !== 'object' || Array.isArray(r.phases)) throw new Error(`${w}.phases must be an object { pre?, final?, post? }`);
    for (const [ph, p] of Object.entries(r.phases)) {
      if (!GAUGE_PHASES.includes(ph)) throw new Error(`${w}.phases.${ph}: phase must be pre / final / post`);
      if (!(typeof p === 'number' && p >= 0 && p <= 1)) throw new Error(`${w}.phases.${ph} must be a probability 0..1`);
    }
    if (!LBAS_RAID_TRIGGERS.includes(r.trigger)) throw new Error(`${w}.trigger must be one of ${LBAS_RAID_TRIGGERS.join(' / ')}`);
    if (!(Array.isArray(r.comps) && r.comps.length)) throw new Error(`${w}.comps must be a non-empty array`);
    r.comps.forEach((c, i) => {
      const cw = `${w}.comps[${i}]`;
      validateEnemyIdList(c && c.ships, cw, 'ships');
      const forms = Array.isArray(c.formations) ? c.formations : [c.formation || 1];
      if (!forms.every((f) => Number.isInteger(f) && f >= 1 && f <= 6) || !forms.includes(c.formation || 1)) throw new Error(`${cw}: formations must be 1..6 and contain formation`);
      if (!(typeof c.weight === 'number' && c.weight > 0)) throw new Error(`${cw}.weight must be a positive number`);
      if (c.phases != null && !(Array.isArray(c.phases) && c.phases.length && c.phases.every((p) => GAUGE_PHASES.includes(p)))) throw new Error(`${cw}.phases must be a non-empty subset of pre / final / post`);
      if (!isNonEmptyStr(c.source)) throw new Error(`${cw} needs a source`);
    });
    for (const [ph, p] of Object.entries(r.phases)) {
      if (p > 0 && !r.comps.some((c) => !c.phases || c.phases.includes(ph))) throw new Error(`${w}.phases.${ph} = ${p} but no raid comp is eligible in ${ph}`);
    }
    if (r.byGaugeLeft != null) {
      const bg = r.byGaugeLeft;
      const kills = gauge && Number.isInteger(gauge.kills) ? gauge.kills : null;
      if (!(kills >= 2)) throw new Error(`${w}.byGaugeLeft needs a map kill gauge with gauge.kills >= 2`);
      if (typeof bg !== 'object' || Array.isArray(bg)) throw new Error(`${w}.byGaugeLeft must be an object { <kills left>: probability }`);
      const want = [];
      for (let k = 2; k <= kills; k++) want.push(String(k));
      const extra = Object.keys(bg).filter((k) => !want.includes(k));
      if (extra.length) throw new Error(`${w}.byGaugeLeft: level(s) ${extra.join(', ')} outside 2..${kills} (kills left of the gauge-reduction phase)`);
      const missing = want.filter((k) => bg[k] == null);
      if (missing.length) throw new Error(`${w}.byGaugeLeft must give every level 2..${kills} (missing ${missing.join(', ')})`);
      for (const k of want) if (!(typeof bg[k] === 'number' && bg[k] >= 0 && bg[k] <= 1)) throw new Error(`${w}.byGaugeLeft.${k} must be a probability 0..1`);
      const mean = want.reduce((a, k) => a + bg[k], 0) / want.length;
      const pre = Number(r.phases.pre) || 0;
      if (Math.abs(mean - pre) > 0.005) throw new Error(`${w}.byGaugeLeft: mean ${mean.toFixed(3)} over levels 2..${kills} must equal phases.pre ${pre}`);
    }
    if (r.routeFactors != null) {
      if (!Array.isArray(r.routeFactors)) throw new Error(`${w}.routeFactors must be an array`);
      r.routeFactors.forEach((f, i) => {
        const fw = `${w}.routeFactors[${i}]`;
        if (!f || typeof f !== 'object') throw new Error(`${fw} must be an object { anyVisited, factor, source }`);
        rejectUnknown(f, ['anyVisited', 'factor', 'source'], fw);
        if (!(Array.isArray(f.anyVisited) && f.anyVisited.length && f.anyVisited.every((x) => nodes[x]))) throw new Error(`${fw}.anyVisited must be a non-empty array of nodes`);
        if (!(typeof f.factor === 'number' && f.factor >= 0 && f.factor <= 1)) throw new Error(`${fw}.factor must be a number 0..1`);
        if (!isNonEmptyStr(f.source)) throw new Error(`${fw} needs a source`);
      });
    }
    if (!isNonEmptyStr(r.source)) throw new Error(`${w} needs a source`);
  }
  if (lb.raidWarnings != null) {
    if (!lb.raid) throw new Error(`${where}.raidWarnings needs a raid spec`);
    if (!Array.isArray(lb.raidWarnings)) throw new Error(`${where}.raidWarnings must be an array of mapWarnings strings`);
    for (const s of lb.raidWarnings) {
      if (!(Array.isArray(mapWarnings) && mapWarnings.includes(s))) throw new Error(`${where}.raidWarnings: "${s}" is not one of the map's mapWarnings`);
    }
  }
  if (lb.dropWarningsWhenConfigured != null) {
    if (!Array.isArray(lb.dropWarningsWhenConfigured)) throw new Error(`${where}.dropWarningsWhenConfigured must be an array of mapWarnings strings`);
    for (const s of lb.dropWarningsWhenConfigured) {
      if (!(Array.isArray(mapWarnings) && mapWarnings.includes(s))) throw new Error(`${where}.dropWarningsWhenConfigured: "${s}" is not one of the map's mapWarnings`);
    }
  }
  if (!isNonEmptyStr(lb.source)) throw new Error(`${where} needs a source`);
}

// mapDef.fleetLimits (design §4.2 / §4.3): [{ key, max?, min?, label?, source }], key = a numeric field of routeKit.fleetCounts (e.g.
// BBAll / CVAll); checked by routeKit.checkFleetLimits / assertFleetLimits.
const FLEET_COUNT_NUMERIC_KEYS = Object.entries(fleetCounts([])).filter(([, v]) => typeof v === 'number').map(([k]) => k);
function validateFleetLimits(list, where) {
  if (!(Array.isArray(list) && list.length)) throw new Error(`${where} must be a non-empty array of { key, max, source }`);
  list.forEach((l, i) => {
    const w = `${where}[${i}]`;
    if (!l || typeof l !== 'object') throw new Error(`${w} must be an object`);
    rejectUnknown(l, ['key', 'max', 'min', 'label', 'source'], w);
    if (!FLEET_COUNT_NUMERIC_KEYS.includes(l.key)) throw new Error(`${w}.key "${l.key}" is not a numeric fleetCounts field (${FLEET_COUNT_NUMERIC_KEYS.join(', ')})`);
    // Wave 33: max and / or min (at least one; min 1..6, min <= max)
    if (l.max == null && l.min == null) throw new Error(`${w} needs max and / or min`);
    if (l.max != null && !(Number.isInteger(l.max) && l.max >= 0 && l.max <= 6)) throw new Error(`${w}.max must be an integer 0..6`);
    if (l.min != null && !(Number.isInteger(l.min) && l.min >= 1 && l.min <= 6)) throw new Error(`${w}.min must be an integer 1..6`);
    if (l.min != null && l.max != null && l.min > l.max) throw new Error(`${w}: min ${l.min} > max ${l.max}`);
    if (l.label != null && !isNonEmptyStr(l.label)) throw new Error(`${w}.label must be a non-empty string`);
    if (!isNonEmptyStr(l.source)) throw new Error(`${w} needs a source`);
  });
}
// Wave 41: legacy maps may declare fleetLimits too (1-6); validated here like the Phase D modules (FLEET_COUNT_NUMERIC_KEYS is
// defined above, so this runs after it)
for (const [id, m] of Object.entries(MAPS)) if (m.fleetLimits != null) validateFleetLimits(m.fleetLimits, `maps.js: ${id}.fleetLimits`);

// nodes[x].unsupported (addendum A5 fallback contract): the engine skips that battle and reports null boss rates (sortie.js,
// L1). Only 'combined' (an enemy combined fleet the engine cannot simulate) exists; the node must hold escort comps.
const UNSUPPORTED_KINDS = ['combined'];
const BATTLE_TYPES = ['battle', 'boss', 'night_start', 'air_raid', 'aerial_battle'];
function validateUnsupported(node, n, where) {
  if (!UNSUPPORTED_KINDS.includes(n.unsupported)) throw new Error(`${where}.${node}.unsupported must be one of ${UNSUPPORTED_KINDS.join(' / ')}`);
  if (!BATTLE_TYPES.includes(n.type)) throw new Error(`${where}.${node}.unsupported: not a battle node (${n.type})`);
  if (n.unsupported === 'combined' && !(n.comps || []).some((c) => c.escort)) throw new Error(`${where}.${node}.unsupported 'combined': the node has no comp with escort`);
}

// Effective map warnings for one run (design §4.2): mapWarnings minus lbas.dropWarningsWhenConfigured when the run configures
// LBAS (e.g. 7-4's "LBAS not configured" line), and minus lbas.raidWarnings when LBAS is configured and raids are simulated
// (opts.raidOff = --lbas-raid off keeps the "raid losses not counted" line). null when the map has no mapWarnings. /api/maps
// keeps the static list.
function effectiveMapWarnings(mapDef, opts = {}) {
  const list = mapDef && Array.isArray(mapDef.mapWarnings) ? mapDef.mapWarnings : null;
  if (!list) return null;
  const lb = mapDef.lbas;
  const drop = [];
  if (opts && opts.lbasConfigured && lb) {
    if (Array.isArray(lb.dropWarningsWhenConfigured)) drop.push(...lb.dropWarningsWhenConfigured);
    if (!opts.raidOff && Array.isArray(lb.raidWarnings)) drop.push(...lb.raidWarnings);
  }
  return drop.length ? list.filter((w) => !drop.includes(w)) : list.slice();
}

function validateResourceGain(g, where) {
  if (!g || typeof g !== 'object') throw new Error(`${where}: must be an object`);
  for (const k of RES_KEYS) if (g[k] != null && !(typeof g[k] === 'number' && g[k] >= 0)) throw new Error(`${where}.${k} must be a number >= 0`);
  const resMap = (o, w) => {
    if (o == null) return;
    if (typeof o !== 'object') throw new Error(`${w} must be an object { fuel?, ammo?, steel?, bauxite? }`);
    for (const [k, v] of Object.entries(o)) {
      if (!RES_KEYS.includes(k)) throw new Error(`${w}.${k}: unknown resource`);
      if (!(typeof v === 'number' && v >= 0)) throw new Error(`${w}.${k} must be a number >= 0`);
    }
  };
  resMap(g.perDrum, `${where}.perDrum`);
  resMap(g.perDaihatsu, `${where}.perDaihatsu`);
  if (g.perStype != null) {
    if (typeof g.perStype !== 'object') throw new Error(`${where}.perStype must be an object { stype: { res: n } }`);
    for (const [st, o] of Object.entries(g.perStype)) {
      if (!Number.isInteger(Number(st))) throw new Error(`${where}.perStype: bad ship type ${st}`);
      resMap(o, `${where}.perStype.${st}`);
    }
  }
  if (g.cap != null && typeof g.cap !== 'number') resMap(g.cap, `${where}.cap`);
  if (g.daihatsuIds != null && !(Array.isArray(g.daihatsuIds) && g.daihatsuIds.every((x) => Number.isInteger(x)))) {
    throw new Error(`${where}.daihatsuIds must be an array of equipment ids`);
  }
}
const POI_CELLS = {}; // baseMapId -> { poiCellId: letter } (merged into empiricalComps POI_NODE_LETTER)
const LETTER_RE = /^[A-Z][A-Z0-9]*$/;

function mergeTable(target, key, add, what, src) {
  if (!add) return;
  if (typeof add !== 'object') throw new Error(`${src}: ${what} must be an object`);
  if (!target[key]) target[key] = {};
  for (const [node, v] of Object.entries(add)) {
    if (Object.prototype.hasOwnProperty.call(target[key], node)) throw new Error(`${src}: ${what}[${key}].${node} is already defined`);
    target[key][node] = v;
  }
}

// Wave 61: map gauge field. Kill gauge { kills, clearRank } (unchanged meaning) or transport gauge { tp, tpNode } (5-6 P1:
// { tp: 280, tpNode: 'E' }): tp = TP at the start of the gauge (integer 1..9999), tpNode = the landing (揚陸) node where the TP of
// the fleet is counted (optional: absent = counted on arrival at the boss node). kills and tp are mutually exclusive.
const GAUGE_KEYS = ['kills', 'clearRank', 'tp', 'tpNode'];
function validateGauge(g, nodes, where) {
  if (g == null) return;
  if (typeof g !== 'object' || Array.isArray(g)) throw new Error(`${where} must be an object { kills, clearRank } or { tp, tpNode }`);
  const extra = Object.keys(g).filter((k) => !GAUGE_KEYS.includes(k));
  if (extra.length) throw new Error(`${where}: unknown field(s) ${extra.join(', ')}`);
  const hasK = g.kills != null;
  const hasT = g.tp != null;
  if (hasK === hasT) throw new Error(`${where}: needs exactly one of kills (kill gauge) / tp (transport gauge)`);
  if (hasK) {
    if (!(Number.isInteger(g.kills) && g.kills >= 1)) throw new Error(`${where}.kills must be an integer >= 1`);
    if (g.clearRank != null && !['S', 'A', 'B'].includes(g.clearRank)) throw new Error(`${where}.clearRank must be S / A / B or null`);
    if (g.tpNode != null) throw new Error(`${where}.tpNode is only used by a transport gauge (tp)`);
    return;
  }
  if (!(Number.isInteger(g.tp) && g.tp >= 1 && g.tp <= 9999)) throw new Error(`${where}.tp must be an integer 1..9999`);
  if (g.clearRank != null) throw new Error(`${where}.clearRank is not used by a transport gauge`);
  if (g.tpNode != null && (typeof g.tpNode !== 'string' || !nodes || !nodes[g.tpNode] || g.tpNode === 'START')) {
    throw new Error(`${where}.tpNode: unknown node ${JSON.stringify(g.tpNode)}`);
  }
}

function registerMapModule(mod, src = 'map module') {
  if (!mod || typeof mod !== 'object') throw new Error(`${src}: module must export an object`);
  const base = mod.baseMapId;
  if (typeof base !== 'string' || !base) throw new Error(`${src}: baseMapId missing`);
  if (!RAW_MAP_NODES[base]) throw new Error(`${src}: data/map_nodes.json has no map "${base}" (rebuild data with scripts/build_data.js)`);
  if (!Array.isArray(mod.defs) || !mod.defs.length) throw new Error(`${src}: defs must be a non-empty array`);
  for (const [k, spec] of Object.entries(mod.routeShipGroups || {})) RK.registerRouteShipGroup(k, spec);
  if (mod.maelstrom) {
    for (const [node, ml] of Object.entries(mod.maelstrom)) {
      if (!ml || typeof ml.rate !== 'number' || typeof ml.cap !== 'number') throw new Error(`${src}: maelstrom.${node} needs numeric cap / rate (strongRate optional)`);
      if (ml.strongRate == null) ml.strongRate = ml.rate;
    }
    mergeTable(MAELSTROM_TABLE, base, mod.maelstrom, 'maelstrom', src);
  }
  for (const [ruleId, nodes] of Object.entries(mod.extraComps || {})) mergeTable(EXTRA_COMPS_BY_MAP, ruleId, nodes, 'extraComps', src);
  for (const [ruleId, nodes] of Object.entries(mod.compRules || {})) {
    for (const [node, rules] of Object.entries(nodes || {})) {
      if (!Array.isArray(rules)) throw new Error(`${src}: compRules[${ruleId}].${node} must be an array`);
      for (const r of rules) {
        if (!r || !Number.isInteger(r.idx)) throw new Error(`${src}: compRules[${ruleId}].${node}: every rule needs an integer idx`);
        if (typeof r.source !== 'string' || !r.source) throw new Error(`${src}: compRules[${ruleId}].${node} idx ${r.idx}: every rule needs a source`);
      }
    }
    mergeTable(COMP_RULES_BY_MAP, ruleId, nodes, 'compRules', src);
  }
  if (mod.poiCells && Object.keys(mod.poiCells).length) POI_CELLS[base] = { ...(POI_CELLS[base] || {}), ...mod.poiCells };
  const ids = [];
  for (const def of mod.defs) {
    const id = def && def.id;
    if (typeof id !== 'string' || !id) throw new Error(`${src}: every def needs an id`);
    if (MAPS[id]) throw new Error(`${src}: map ${id} is already registered`);
    if (typeof def.route !== 'function') throw new Error(`${src}: ${id}.route must be a function`);
    const { nodeOverrides, ...rest } = def;
    const nodes = cloneMapNodes(base, nodeOverrides || {}, id);
    const gains = (mod.resourceGains && mod.resourceGains[id]) || def.resourceGains;
    const m = {
      ...rest,
      baseMapId: base,
      isEO: !!def.isEO,
      hasPhases: !!def.hasPhases,
      nodes,
      ...(gains ? { resourceGains: gains } : {}),
    };
    if (m.minFleetSize != null && !(Number.isInteger(m.minFleetSize) && m.minFleetSize >= 1 && m.minFleetSize <= 6)) throw new Error(`${src}: ${id}.minFleetSize must be an integer 1..6`);
    validateGauge(m.gauge, nodes, `${src}: ${id}.gauge`); // Wave 61 (kill or transport gauge)
    if (m.choices != null) {
      if (typeof m.choices !== 'object') throw new Error(`${src}: ${id}.choices must be an object`);
      for (const [node, c] of Object.entries(m.choices)) {
        if (!nodes[node]) throw new Error(`${src}: ${id}.choices.${node}: unknown node`);
        if (!c || !Array.isArray(c.options) || c.options.length < 2) throw new Error(`${src}: ${id}.choices.${node}.options needs >= 2 nodes`);
        for (const o of c.options) if (!nodes[o]) throw new Error(`${src}: ${id}.choices.${node}: option ${o} is not a node`);
        if (!c.options.includes(c.default)) throw new Error(`${src}: ${id}.choices.${node}.default must be one of options`);
        if (!LETTER_RE.test(node)) throw new Error(`${src}: ${id}.choices: bad node letter ${node}`);
      }
    }
    for (const k of m.routeShips || []) {
      if (!RK.hasRouteShipGroup(k)) throw new Error(`${src}: ${id}.routeShips: unknown route ship group "${k}" (declare it in routeShipGroups)`);
    }
    if (m.daihatsuWhitelist != null && !(Array.isArray(m.daihatsuWhitelist) && m.daihatsuWhitelist.every((x) => Number.isInteger(x)))) {
      throw new Error(`${src}: ${id}.daihatsuWhitelist must be an array of equipment ids`);
    }
    if (Object.values(nodes).filter((n) => n && n.type === 'boss').length !== 1) throw new Error(`${src}: ${id} must have exactly one boss node`);
    for (const [node, n] of Object.entries(nodes)) {
      (n && n.comps ? n.comps : []).forEach((c, i) => validateCompExtras(c, `${src}: ${id}.${node} comp ${i}`));
    }
    // Wave 33d: weightByGaugeLeft ranges must lie inside the map's kill gauge (2..gauge.kills)
    const glKills = m.gauge && Number.isInteger(m.gauge.kills) ? m.gauge.kills : null;
    for (const [node, n] of Object.entries(nodes)) {
      (n && n.comps ? n.comps : []).forEach((c, i) => {
        if (c.weightByGaugeLeft == null) return;
        if (!(glKills >= 2)) throw new Error(`${src}: ${id}.${node} comp ${i}: weightByGaugeLeft needs a map kill gauge with gauge.kills >= 2`);
        const top = c.weightByGaugeLeft[c.weightByGaugeLeft.length - 1].max;
        if (top > glKills) throw new Error(`${src}: ${id}.${node} comp ${i}: weightByGaugeLeft max ${top} exceeds gauge.kills ${glKills}`);
      });
    }
    for (const [node, g] of Object.entries(m.resourceGains || {})) {
      if (!nodes[node]) throw new Error(`${src}: ${id}.resourceGains.${node}: unknown node`);
      validateResourceGain(g, `${src}: ${id}.resourceGains.${node}`);
    }
    if (m.losTarget != null && m.losTarget !== 'route') throw new Error(`${src}: ${id}.losTarget must be 'route' (or absent = map-wide losReq)`);
    validateRouteLosSaturation(m, `${src}: ${id}`); // Wave 67
    if (m.mapWarnings != null && !(Array.isArray(m.mapWarnings) && m.mapWarnings.every((w) => typeof w === 'string' && w.trim()))) {
      throw new Error(`${src}: ${id}.mapWarnings must be an array of non-empty strings`);
    }
    // Phase L: optional LBAS data, fleet limits and unsupported-node markers (absent on every pre-Phase-L map)
    if (m.lbas != null) validateLbasDef(m.lbas, nodes, m.mapWarnings, `${src}: ${id}.lbas`, m.gauge);
    if (m.fleetLimits != null) validateFleetLimits(m.fleetLimits, `${src}: ${id}.fleetLimits`);
    // Wave 104: supportAllowed = support expeditions (前衛 / 決戦支援) can be sent to this map (absent = no support)
    if (m.supportAllowed != null && m.supportAllowed !== true) throw new Error(`${src}: ${id}.supportAllowed must be true (or absent)`);
    for (const [node, n] of Object.entries(nodes)) if (n && n.unsupported != null) validateUnsupported(node, n, `${src}: ${id}.nodes`);
    MAPS[id] = m;
    ids.push(id);
  }
  return ids;
}

// Wave 67: routeLosSaturation { below, atLeast } = route() routes every LoS < below alike and every LoS >= atLeast alike (the
// optimizer's route census then answers LoS reads outside [below, atLeast) as 'lo' / 'hi' and shares walks between skeletons)
function validateRouteLosSaturation(m, where) {
  if (m.routeLosSaturation == null) return;
  const sat = m.routeLosSaturation;
  if (!(sat && Number.isFinite(sat.below) && Number.isFinite(sat.atLeast) && sat.below <= sat.atLeast)) {
    throw new Error(`${where}.routeLosSaturation must be { below, atLeast } with finite below <= atLeast`);
  }
}

function loadMapModules(dir = PHASE_D_DIR) {
  if (!fs.existsSync(dir)) return [];
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.js') && !f.startsWith('_')).sort();
  const ids = [];
  for (const f of files) ids.push(...registerMapModule(require(path.join(dir, f)), `maps_phaseD/${f}`));
  return ids;
}
const PHASE_D_MAP_IDS = loadMapModules();
for (const [id, m] of Object.entries(MAPS)) validateRouteLosSaturation(m, `maps.js: ${id}`); // (the maps defined above)

module.exports = {
  MAPS,
  ENEMIES,
  fleetCounts,
  POI_CELLS,
  PHASE_D_MAP_IDS,
  registerMapModule,
  RAW_MAP_NODES,
  // read-only views for the structural lint (scripts/verify_wave30_lint.js): rule idx range checks
  COMP_RULES_BY_MAP,
  EXTRA_COMPS_BY_MAP,
  // comp-field validation used by registerMapModule (exported for the lint's negative cases)
  validateCompExtras,
  validateGauge, // Wave 61 (lint / tests)
  // Phase L (design_lbas §4.2): LBAS / fleet-limit validation (lint negative cases) and per-run map warnings
  validateLbasDef,
  validateFleetLimits,
  validateUnsupported,
  effectiveMapWarnings,
  ENEMY_CF_FORMATION_IDS,
};
