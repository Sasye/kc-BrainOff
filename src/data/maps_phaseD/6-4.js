'use strict';

// Phase L (wave L3): 6-4 中部北海域ピーコック島沖 / 中部北海域皮克岛海域 (離島再攻略作戦). Normal map, ONE-TIME gauge (no monthly
// reset): the boss flagship 離島棲姫 destroyed (any rank) removes 1/5 -> 5 kills. LBAS map (1 sortie squadron, no base air raid).
// Spec: %TEMP%\kcw\lbas\mapspec\6-4.md / 6-4.json (routing verified against KCNav), design_lbas §4.4.
// Sources (saved copies 2026-12-01 in %TEMP%\kcw\lbas\mapspec\src\):
//   ww = https://wikiwiki.jp/kancolle/%E4%B8%AD%E9%83%A8%E6%B5%B7%E5%9F%9F/6-4 (Last-modified 2026-11-25; ルート分岐法則更新日
//        2019/10/16; enemy table with a 半径 column) -- primary
//   en = https://en.kancollewiki.net/World_6/6-4 (branching, "1 LBAS", "no air raid")
//   zh = https://zh.kcwiki.cn/wiki/6-4 (routing by NGA 梦美 pid=330616685; data/kcwiki_maps/6-4.html = comp idx order)
//   KCNav = tsunkit.net routing API, cached 2026-12-01 (data/kcnav/6-4.json): edges, comps 2024-12-01~2026-11-30 (routing check,
//        0 ww mismatches), enemycomps per gauge level and per HQ band 2020-04-01~2026-11-30. The post-clear HQ split could not
//        be fetched (KCNav answered 401 "Unauthorized API automation detected"; no further requests).
// Start points: two (ww/en/zh/KCNav): START1 (left) -> A / B, START2 (right) -> M; route('START') returns A, B or M directly.
// Edges (KCNav = ww map): START1>A|B, START2>M, A>D|E, B>D, C>F, D>C, E>D|G, F>N, G>D, H>J, I>N, J>I|L|N, K>H|J, L>I, M>K.
// Node types: D / F / G / I 空襲戦 (ww fuel 4% / ammo 8% -> heavyAirRaid), M pure sub (engine isPureSub 8% / 0), E normal battle
//   with 2 カ級, N boss (離島棲姫 A 1671 / B 1672, 砲台小鬼 1665-1667, 集積地棲姫 1653 / -壊 1656). No night-start node, no LoS
//   branch, no maelstrom, no dead end.
// Terms (ww): 戦艦級 = BB + FBB + BBV (BBAll), 空母系 = CV + CVB + CVL (CVAll), 重巡級 = CA + CAV (CAAll), 軽巡 = CL only,
//   高速統一 = every ship fast or faster. Named ships by masterId (routeKit): 秋津洲 / 如月 any remodel, 長門改二 (541) / 陸奥改二
//   (573) remodel-exact.
// Sortie restriction (ww 「戦艦3隻以上、空母3隻以上は出撃不可」, en "not possible to bring more than 2 (F)BB(V) or 2 CV(B/L)"):
//   fleetLimits BBAll <= 2, CVAll <= 2 (routeKit.assertFleetLimits).
//
// Disagreements (mapspec 6-4 §Disagreements; ww kept where KCNav cannot decide):
//   E -> D: ww 「重巡級1隻以下 かつ 軽巡1隻以上 かつ 高速統一」; en drops the CA limit, zh splits CA / CAV -- KCNav has no
//     discriminating fast CA-class fleet -> ww.
//   J: zh / en add a (BB + CV) >= 3 -> L clause; no KCNav fleet discriminates -> ww. (Only BB2 + CV1 tells them apart; it DOES
//     reach J, START2 > M > K (BB >= 2) > H > J, but the J-edge comps table, top 50 rows, has no such fleet. Wave 51: comment fixed.)
//   START, 長門改二 + 陸奥改二: the pair is excepted from 「戦艦級2隻」 (ww since 2019-02-27; KCNav BB BB CL DD DD DD fast -> B 553/553).

const { fleetCounts } = require('../routeKit');
const { STYPE } = require('../../engine/constants');

const SRC_WW = 'https://wikiwiki.jp/kancolle/%E4%B8%AD%E9%83%A8%E6%B5%B7%E5%9F%9F/6-4';
const ROUTE_SHIPS = ['秋津洲', '如月', '長門改二', '陸奥改二'];

function route(cur, fleet) {
  const c = fleetCounts(fleet);
  const clFlag = fleet.length > 0 && fleet[0].stype === STYPE.CL;
  switch (cur) {
    case 'START': {
      // ww 出撃: 揚陸艦 / 空母系 / 戦艦級2隻(長門改二と陸奥改二のペアを除く) / 航巡3隻 -> M (right start); then
      // 高速統一 + (軽巡旗艦 + 駆逐3 | 駆逐4以上) -> B; 駆逐2以上 -> A; else (駆逐1以下) -> M (en / zh explicit)
      const nmPair = c.has('長門改二') && c.has('陸奥改二');
      if (c.LHA >= 1) return 'M';
      if (c.CVAll >= 1) return 'M';
      if (c.BBAll >= 2 && !(c.BBAll === 2 && nmPair)) return 'M';
      if (c.CAV >= 3) return 'M';
      if (c.fast && ((clFlag && c.DD === 3) || c.DD >= 4)) return 'B';
      if (c.DD >= 2) return 'A';
      return 'M';
    }
    case 'A':
      // ww 「秋津洲 + 航巡(過不足なく)1隻 or 軽巡1以上 or 駆逐3以上でD」, then 戦艦級 -> E, 低速 -> E, 軽巡旗艦 -> D, 駆逐3以上 -> D
      if (c.has('秋津洲') && (c.CAV === 1 || c.CL >= 1 || c.DD >= 3)) return 'D';
      if (c.BBAll >= 1) return 'E';
      if (!c.fast) return 'E';
      if (clFlag) return 'D';
      if (c.DD >= 3) return 'D';
      return 'E';
    case 'B': return 'D';
    case 'C': return 'F';
    case 'D': return 'C';
    case 'E':
      if (c.has('秋津洲') || c.has('如月')) return 'D';
      if (c.CAAll <= 1 && c.CL >= 1 && c.fast) return 'D';
      return 'G';
    case 'F': return 'N';
    case 'G': return 'D';
    case 'H': return 'J';
    case 'I': return 'N';
    case 'J':
      if (c.CL === 0) return 'L';
      if (c.DD <= 1) return 'L';
      if (c.LHA >= 1) return 'N';
      if (c.CVAll === 2 && !c.fast) return 'L';
      if (c.CVAll === 2 && c.BBAll >= 1) return 'L';
      return 'I';
    case 'K':
      if (c.BBAll >= 2) return 'H';
      if (c.BBAll + c.CAAll >= 3) return 'H';
      if (c.DD >= 2) return 'J';
      return 'H';
    case 'L': return 'I';
    case 'M': return 'K';
    default: return null; // N = boss
  }
}

// ---- Enemy comps: KCNav weights by gauge phase x HQ band (mapspec 6-4 「Recommended weights」; data/kcnav/6-4.json) -----------
// Phases: pre = gauge levels 5..2 left, final = level 1 (最終形態), post = cleared. Shares in % of each phase pool, KCNav
// enemycomps 2020-04-01~2026-11-30 (scripts/verify_wave32_6-4.js recomputes every number below from data/kcnav/6-4.json).
// HQ bands (weightByHq maxHq 100 / 110 / 119 / 120), ONE rule for every node and phase: a KCNav HQ band is used on its own when it
//   holds n >= 25 battles; a smaller band takes the shares of the nearest band with n >= 25 (ties -> the lower HQ band) ("?").
//   pre bands exist for A B C E I J K M N, final-form bands for J K N (all other pools: all-HQ shares). A comp at 0% in an own band
//   at the low / high end gets a hard minHq 101 / maxHq 119 (or 110), e.g. N P3 / P4 never seen at HQ <= 100 (n = 25), N / J / K /
//   M P1 never at HQ 120 (n = 96 / 27 / 37 / 86); ww's HQ notes agree (ww HQ-120 lists: J P2-P4, K P2-P4, M P2, N P2-P4). Small
//   samples marked "?": J 120 n = 27, N <= 100 n = 25, J <= 100 n = 30, K <= 100 n = 39 / 120 n = 37, B <= 100 n = 42 / 120 n = 39.
// final: KCNav final-form shares (HQ bands for J / K / N, all-HQ elsewhere). H final 80 / 20 rests on n = 5 -> 50 / 50 "?".
// post (cleared): KCNav all-HQ post shares instead of ww's 「ゲージ破壊後の敵艦隊はランダム」 (= uniform): KCNav (n = 244 ~ 48k per
//   node) is clearly non-uniform (e.g. A 7 / 15 / 28 / 25 / 25, D 20 / 80), and ww's own boss HQ-120 split 8 : 25 : 25 : 25 : 17
//   is not uniform either, so 「ランダム」 is read as "random, rates unstated" (README data policy: KCNav where the wikis give no
//   rate). The post-clear pools could not be split by HQ (KCNav 401); boss N at HQ 120 uses ww 「P2~P6 = 8 : 25 : 25 : 25 : 17」
//   ("?"; KCNav all-HQ P1 1 / P2 11 / P3 18 / P4 27 / P5 22 / P6 21).
// Dropped (KCNav 0 records): C P2 (ww-only; not in zh, so not in the parsed list), J zh idx 4, K zh idx 4 (zh-only). zh duplicates
// of another row (H idx 1, J idx 2, L idx 2) are dropped too. Added: K P6* 1618 (KCNav final 48% / post 21%, absent from ww and zh;
// air 132 -> AS 198 = en "Boss route AS 198"), F P1 / G P1 1668 (ww rows the zh page lacks), I (x) 1668 (KCNav-only, HQ <= 110).
// Formations: zh lists 単縦 at I / J / K / L; KCNav (and ww) give 輪形 at I / J / K and 複縦 / 輪形 at L -> setFormations. 複縦 on
// the weakest pre rows only (KCNav formationWeights).
// Per gauge level (Wave 33d, data/kcnav/6-4.json minGaugeLevel = maxGaugeLevel = 5..2, no new requests): NO weightByGaugeLeft here.
//   Comps without HQ bands (D / F / G / H / L) show no level effect with |z| >= 3 (max: F P3/P2 2.5; H / L have n < 25 on most
//   levels). The HQ-banded nodes do shift with the level (C P1 / J P1 / J P3 / K P1 / K P4 / M P1-P2: |z| 3.3~5.6 between 5~4 and
//   3~2 left, the weak low-HQ rows more frequent at 5 left), but every per-level pool is reproduced by a mix of the four HQ-band pools
//   (fit chi2 <= 3.6, df <= 0), i.e. the level effect cannot be told apart from the players' HQ mix per level (one-time gauge), and
//   the engine does not combine weightByGaugeLeft with weightByHq. gaugeLeft on 6-4 therefore only selects the phase (1 = final).
const KC = 'KCNav 2020-04-01~2026-11-30';
const BANDS = [100, 110, 119, 120];
const fmtB = (a) => `HQ≤100 ${a[0]} / 101~110 ${a[1]} / 111~119 ${a[2]} / 120 ${a[3]}`;
// o: { p, ph, pre: number | [4 bands], preAll, final: number | [4 bands], finalAll, post, post120, minHq, maxHq, fw, set, add, n }
function kcRule(node, o) {
  const has = (x) => o.ph.includes(x);
  const r = { phases: o.ph.slice() };
  const parts = [];
  const finArr = Array.isArray(o.final);
  if (Array.isArray(o.pre) || finArr) {
    // HQ-banded comp: the band weight is the first phase's weight, other phases as band-level overrides
    const base = has('pre') ? o.pre : o.final;
    r.weight = has('pre') ? o.preAll : o.finalAll;
    r.weightByHq = BANDS.map((maxHq, i) => {
      const wbp = {};
      if (has('pre') && has('final')) wbp.final = finArr ? o.final[i] : o.final;
      if (has('post')) wbp.post = i === 3 && o.post120 != null ? o.post120 : o.post;
      const w = Array.isArray(base) ? base[i] : base;
      return Object.keys(wbp).length ? { maxHq, weight: w, weightByPhase: wbp } : { maxHq, weight: w };
    });
    if (has('pre')) parts.push(`前段 ${o.preAll}%（${Array.isArray(o.pre) ? fmtB(o.pre) : '不分 HQ'}）`);
    if (has('final')) parts.push(`最終形態 ${finArr ? `${o.finalAll}%（${fmtB(o.final)}）` : `${o.final}%`}`);
  } else {
    const first = has('pre') ? o.pre : has('final') ? o.final : o.post;
    r.weight = first;
    const wbp = {};
    if (has('pre') && has('final') && o.final !== first) wbp.final = o.final;
    if (has('post') && o.post !== first) wbp.post = o.post;
    if (Object.keys(wbp).length) r.weightByPhase = wbp;
    if (has('pre')) parts.push(`前段 ${o.pre}%`);
    if (has('final')) parts.push(`最終形態 ${o.final}%`);
  }
  if (has('post')) parts.push(`クリア後 ${o.post}%${o.post120 != null ? `（HQ120 ww ${o.post120}）` : ''}`);
  if (o.minHq != null) { r.minHq = o.minHq; parts.push(`minHq ${o.minHq}`); }
  if (o.maxHq != null) { r.maxHq = o.maxHq; parts.push(`maxHq ${o.maxHq}`); }
  if (o.set) r.setFormations = o.set.slice();
  if (o.add) r.addFormations = o.add.slice();
  if (o.fw) { r.formationWeights = o.fw.slice(); parts.push(`阵型比 ${o.fw.join(':')}`); }
  r.source = `${SRC_WW} ${node}マス ${o.p}${o.n ? `（${o.n}）` : ''}；${KC} ${parts.join('，')}`;
  return r;
}
const rule = (node, idx, o) => ({ idx, ...kcRule(node, o) });
const extra = (node, ships, formations, o) => ({ ships, formation: formations[0], formations, ...kcRule(node, o) });
const PP = ['pre', 'post'];
const FP = ['final', 'post'];
const ALL = ['pre', 'final', 'post'];
const DROP = (idx, why) => ({ idx, drop: true, source: `${SRC_WW} ${why}` });

module.exports = {
  baseMapId: '6-4',
  maelstrom: {},
  extraComps: {
    '6-4': {
      F: [extra('F', [1668], [3], { p: 'パターン1（離島棲姫 陸爆弱 1668；zh 未收录）', ph: ['pre'], pre: 0.4, n: 'ww HQ99；KCNav 前段 13/3125，クリア後 1/32810 -> 前段のみ ?' })],
      G: [extra('G', [1668], [3], { p: 'パターン1（離島棲姫 陸爆弱 1668；zh 未收录）', ph: PP, pre: 17.5, post: 5.1, n: 'ww は HQ105 の報告 1 件のみ；KCNav 前段 25/143・クリア後 35/687 で確認（HQ 分段なし）' })],
      H: [
        extra('H', [1529, 1529, 1555, 1577, 1577, 1560], [1], { p: 'パターン4 最終形態（ハ級後期型×2；zh 未收录）', ph: FP, final: 50, post: 11.9, n: 'KCNav 最終形態 4/5 场 -> 50 / 50 ?' }),
        extra('H', [1529, 1529, 1555, 1578, 1578, 1560], [1], { p: 'パターン5 最終形態（ニ級後期型×2；zh 未收录）', ph: FP, final: 50, post: 20.9, n: 'KCNav 最終形態 1/5 场 -> 50 / 50 ?' }),
      ],
      I: [extra('I', [1668, 1560, 1575, 1575, 1575], [3], { p: '(x)（離島棲姫 1668 + ヌ級fs + イ級後期型×3；ww / zh 未記載）', ph: ['pre'], pre: [1.2, 1.2, 1.2, 1.2], preAll: 1.3, maxHq: 110, n: 'KCNav 前段 9 场（HQ≤110 only；111~119 0/164），クリア後 1 场 -> 前段のみ' })],
      K: [extra('K', [1618, 1543, 1527, 1554, 1576, 1576], [3], { p: 'P6*（ヲ級改flagship 1618；ww / zh 未記載）', ph: FP, final: [44.3, 44.3, 54.5, 54.5], finalAll: 47.6, post: 21.2, n: 'KCNav 最終形態 59/124；制空 132 -> AS 198 = en「Boss route AS 198」' })],
    },
  },
  compRules: {
    '6-4': {
      A: [
        rule('A', 0, { p: 'パターン1', ph: PP, pre: [36.3, 36.3, 19.5, 1.9], preAll: 28.1, post: 7, fw: [96.6, 3.4], n: 'ww HQ99~102 単縦/複縦' }),
        rule('A', 1, { p: 'パターン2', ph: PP, pre: [31.7, 31.7, 38.9, 39.3], preAll: 34.9, post: 15.2 }),
        rule('A', 2, { p: 'パターン3', ph: PP, pre: [32.1, 32.1, 41.6, 58.9], preAll: 37, post: 28.3 }),
        rule('A', 3, { p: 'パターン4 最終形態', ph: FP, final: 50.1, post: 25 }),
        rule('A', 4, { p: 'パターン5 最終形態', ph: FP, final: 49.9, post: 24.5 }),
      ],
      B: [
        rule('B', 0, { p: 'パターン1', ph: PP, pre: [100, 41, 21.2, 5.1], preAll: 36.9, post: 7.8, add: [2], fw: [90.2, 9.8], n: 'ww HQ99~107 単縦/複縦；HQ120 KCNav 2/39（ww 未列）?' }),
        rule('B', 1, { p: 'パターン2', ph: PP, pre: [29.8, 29.8, 40.1, 56.4], preAll: 32, post: 15.7, minHq: 101 }),
        rule('B', 2, { p: 'パターン3', ph: PP, pre: [29.2, 29.2, 38.7, 38.5], preAll: 31.1, post: 27.9, minHq: 101 }),
        rule('B', 3, { p: 'パターン4 最終形態', ph: FP, final: 50.9, post: 24.2 }),
        rule('B', 4, { p: 'パターン5 最終形態', ph: FP, final: 49.1, post: 24.4 }),
      ],
      // ww C パターン2 (ヌ級e 1523 with イ級後期型; HQ105 one report) is not in zh and KCNav saw it 0 times in 53k records -> absent
      C: [
        rule('C', 0, { p: 'パターン1', ph: PP, pre: [100, 68.8, 31, 7], preAll: 56, post: 11.9, fw: [80.6, 19.4], n: 'ww 単縦/複縦' }),
        rule('C', 1, { p: 'パターン3', ph: PP, pre: [15.9, 15.9, 34.2, 45.3], preAll: 22.1, post: 17.1, minHq: 101 }),
        rule('C', 2, { p: 'パターン4（ヌ級e 制空 24）', ph: PP, pre: [15.3, 15.3, 34.8, 47.7], preAll: 21.9, post: 26.7, minHq: 101 }),
        rule('C', 3, { p: 'パターン5 最終形態', ph: FP, final: 48.4, post: 21.9 }),
        rule('C', 4, { p: 'パターン6 最終形態', ph: FP, final: 51.6, post: 22.4 }),
      ],
      // D: ww 「単縦/輪形」, KCNav 輪形 only in 55k records -> zh's 輪形 kept
      D: [
        rule('D', 0, { p: 'パターン1（離島棲姫 陸爆弱 1668）', ph: PP, pre: 29.3, post: 20.1 }),
        rule('D', 1, { p: 'パターン2（離島棲姫 陸爆強 1669）', ph: ALL, pre: 70.7, final: 100, post: 79.9 }),
      ],
      E: [
        rule('E', 0, { p: 'パターン1', ph: PP, pre: [74.6, 74.6, 45.3, 45.3], preAll: 68.4, post: 15.7, fw: [78.9, 21.1], n: 'HQ≤100 n=3 / HQ120 n=2 -> 隣の HQ 段 ?' }),
        rule('E', 1, { p: 'パターン2', ph: PP, pre: [13, 13, 31.6, 31.6], preAll: 16.9, post: 20.7 }),
        rule('E', 2, { p: 'パターン3', ph: PP, pre: [12.4, 12.4, 23.2, 23.2], preAll: 14.7, post: 25.2 }),
        rule('E', 3, { p: 'パターン5 最終形態', ph: FP, final: 52.5, post: 18.3 }),
        rule('E', 4, { p: 'パターン6 最終形態', ph: FP, final: 47.5, post: 20.1 }),
      ],
      F: [
        rule('F', 0, { p: 'パターン3（離島棲姫 陸爆強 1669）', ph: ALL, pre: 48.6, final: 45.6, post: 49.8 }),
        rule('F', 1, { p: 'パターン2（離島棲姫(A) 1671）', ph: ALL, pre: 51, final: 54.4, post: 50.2 }),
      ],
      G: [rule('G', 0, { p: 'パターン2（離島棲姫 陸爆強 1669）', ph: ALL, pre: 82.5, final: 100, post: 94.9, n: 'KCNav 前段 n=143' })],
      H: [
        // P1 複縦: KCNav only (16 of 59 battles); ww / zh list 単縦 -> kept as KCNav observation
        rule('H', 0, { p: 'パターン1', ph: PP, pre: 40.5, post: 18, add: [2], fw: [72.9, 27.1], n: 'wiki は単縦のみ；複縦は KCNav 16/59 场；前段 n=37' }),
        DROP(1, 'Hマス zh 重复行（与 idx 0 相同；KCNav 只见一种）'),
        rule('H', 2, { p: 'パターン2', ph: PP, pre: 48.6, post: 20.5 }),
        rule('H', 3, { p: 'パターン3（ヌ級fs）', ph: PP, pre: 10.8, post: 28.7 }),
      ],
      I: [
        rule('I', 0, { p: 'パターン2（離島棲姫 陸爆強 1669）', ph: ALL, pre: [47.9, 47.9, 50.6, 50.6], preAll: 48.2, final: 43.2, post: 49.3, set: [3], n: 'zh 単縦 -> 輪形（ww / KCNav）；HQ≤100 n=12 / 120 n=17 -> 隣の段 ?' }),
        rule('I', 1, { p: 'パターン1（離島棲姫(A) 1671）', ph: ALL, pre: [51, 51, 49.4, 49.4], preAll: 50.4, final: 56.8, post: 50.7, set: [3] }),
      ],
      J: [
        rule('J', 0, { p: 'パターン1', ph: PP, pre: [63.3, 42.3, 17.5, 17.5], preAll: 32.5, post: 5.5, maxHq: 119, set: [3], n: 'ww HQ99~103；HQ120 KCNav 0/27，ww 未列' }),
        rule('J', 1, { p: 'パターン2', ph: PP, pre: [36.7, 52.6, 35.7, 11.1], preAll: 44.4, post: 16.2, set: [3], n: 'HQ120 n=27 ?' }),
        DROP(2, 'Jマス zh 重复行（与 idx 1 相同）'),
        rule('J', 3, { p: 'パターン3（ヲ級改 1617）', ph: PP, pre: [3, 3, 24.7, 51.9], preAll: 12.5, post: 19.4, minHq: 101, set: [3] }),
        DROP(4, 'Jマス zh idx 4（ヲ級改 1617 + ハ級後期型×2）：仅 zh，KCNav 0 场'),
        rule('J', 5, { p: 'パターン4（ヲ級改 1618 制空 132 -> AS 198）', ph: PP, pre: [2.1, 2.1, 22.1, 37], preAll: 10.6, post: 23.3, minHq: 101, set: [3] }),
        rule('J', 6, { p: 'パターン5 最終形態（空母棲姫 1620）', ph: FP, final: [54.4, 54.4, 54.4, 54.4], finalAll: 56.5, post: 17.9, set: [3], n: '最終形態 HQ 段 n=0/57/20/8 -> 全段 101~110 ?' }),
        rule('J', 7, { p: 'パターン6 最終形態（空母棲姫 1620）', ph: FP, final: [45.6, 45.6, 45.6, 45.6], finalAll: 43.5, post: 17.7, set: [3] }),
      ],
      K: [
        rule('K', 0, { p: 'パターン1', ph: PP, pre: [35.9, 26.6, 0.9, 0.9], preAll: 16, post: 1, maxHq: 119, set: [3], n: 'KCNav：イ級後期型×2 行为 1614（AS 150）；HQ120 0/37，ww 未列' }),
        rule('K', 1, { p: 'パターン2', ph: PP, pre: [64.1, 42.2, 29.2, 5.4], preAll: 36.7, post: 11.9, set: [3], n: 'HQ≤100 n=39 / 120 n=37 ?' }),
        rule('K', 2, { p: 'パターン3', ph: PP, pre: [15.3, 15.3, 33.5, 37.8], preAll: 22.6, post: 18.4, minHq: 101, set: [3] }),
        rule('K', 3, { p: 'パターン4', ph: PP, pre: [15.9, 15.9, 36.5, 56.8], preAll: 24.7, post: 26.5, minHq: 101, set: [3] }),
        DROP(4, 'Kマス zh idx 4（ヲ級 1528）：仅 zh，KCNav 0 场'),
        rule('K', 5, { p: 'パターン5 最終形態', ph: FP, final: [55.7, 55.7, 45.5, 45.5], finalAll: 52.4, post: 21.2, set: [3], n: '最終形態 HQ 段 n=0/79/33/12' }),
      ],
      L: [
        rule('L', 0, { p: 'パターン2', ph: PP, pre: 28.4, post: 32.5, set: [2, 3], fw: [51.9, 48.1], n: 'zh 単縦 -> ww / KCNav 複縦/輪形；前段 n=81' }),
        rule('L', 1, { p: 'パターン3（ww 最終形態；KCNav 前段にも 1/3）', ph: ALL, pre: 37, final: 100, post: 34, set: [2, 3], fw: [54.5, 45.5] }),
        DROP(2, 'Lマス zh 重复行（与 idx 1 相同）'),
        rule('L', 3, { p: 'パターン1', ph: PP, pre: 34.6, post: 33.4, set: [2, 3], fw: [46.7, 53.3] }),
      ],
      M: [
        rule('M', 0, { p: 'パターン2', ph: PP, pre: [7.4, 52.2, 83.3, 100], preAll: 65.4, post: 42.8, fw: [65.1, 34.9] }),
        rule('M', 1, { p: 'パターン1', ph: PP, pre: [92.6, 47.8, 16.7, 16.7], preAll: 34.6, post: 6.4, maxHq: 119, fw: [94.7, 5.3], n: 'ww HQ99~105；HQ120 KCNav 0/86' }),
        rule('M', 2, { p: 'パターン3 最終形態', ph: FP, final: 100, post: 50.8, fw: [49.8, 50.2] }),
      ],
      N: [
        rule('N', 0, { p: 'パターン1（離島棲姫(A) 1671 + 砲台小鬼×2）', ph: PP, pre: [44, 35.3, 3.2, 3.2], preAll: 23.6, post: 1.1, maxHq: 119, n: 'ww HQ98~112；HQ120 KCNav 0/96；HQ≤100 n=25 ?' }),
        rule('N', 1, { p: 'パターン3（離島棲姫(A) + 砲台小鬼×3 + 集積地棲姫 + ワ級fs；制空 112 -> AS 168 / AS+ 336）', ph: PP, pre: [15.5, 15.5, 34.4, 43.8], preAll: 22.6, post: 18, post120: 25, minHq: 101 }),
        rule('N', 2, { p: 'パターン2（離島棲姫(B) 1672 + 集積地棲姫）', ph: PP, pre: [56, 35.2, 27.4, 7.3], preAll: 31.9, post: 11.2, post120: 8 }),
        rule('N', 3, { p: 'パターン4（集積地棲姫-壊 + ホ級fs）', ph: PP, pre: [13.9, 13.9, 35, 49], preAll: 21.9, post: 26.6, post120: 25, minHq: 101 }),
        rule('N', 4, { p: 'パターン6 最終形態（+ ヘ級fs）', ph: FP, final: [51.2, 51.2, 48.6, 38.2], finalAll: 49.9, post: 21.4, post120: 17, n: '最終形態 HQ 段 n=3/480/259/34' }),
        rule('N', 5, { p: 'パターン5 最終形態（+ ワ級fs）', ph: FP, final: [48.8, 48.8, 51.4, 61.8], finalAll: 50.1, post: 21.6, post120: 25 }),
      ],
    },
  },
  resourceGains: {},
  poiCells: {},
  routeShipGroups: {},
  defs: [
    {
      id: '6-4', name: '6-4 中部北海域皮克岛海域',
      // en "Boss AS 168" = boss pre P3 (air 112). Right route max J P4 / K P6* air 132 (198 / 396, en "Boss route AS 198").
      targetAirAS: 168, targetAirASPlus: 336,
      losCn: 0, losReq: 0, // no LoS branch (ww / en / zh)
      losTarget: 'route',
      isEO: false, hasPhases: true, gauge: { kills: 5, clearRank: null }, // 離島棲姫 destroyed (any rank), one-time gauge (ww)
      routeShips: ROUTE_SHIPS,
      // design_lbas §4.2 / §4.3: ww 「戦艦3隻以上、空母3隻以上は出撃不可」 = en "no more than 2 (F)BB(V) or 2 CV(B/L)"
      fleetLimits: [
        { key: 'BBAll', max: 2, label: '戦艦級', source: `${SRC_WW} 編成制限「戦艦3隻以上…は出撃不可」（en: no more than 2 (F)BB(V)）` },
        { key: 'CVAll', max: 2, label: '空母系', source: `${SRC_WW} 編成制限「空母3隻以上は出撃不可」（en: no more than 2 CV(B/L)）` },
      ],
      nodeOverrides: {
        D: { type: 'air_raid', heavyAirRaid: true },
        F: { type: 'air_raid', heavyAirRaid: true },
        G: { type: 'air_raid', heavyAirRaid: true },
        I: { type: 'air_raid', heavyAirRaid: true },
        N: { type: 'boss' },
      },
      // LBAS (design_lbas §4.4; mapspec 6-4 §LBAS): 1 sortie squadron (ww 「出撃可能航空隊数：1」, en "1 LBAS", zh 「基地航空队×1」;
      // KCNav 1.8 waves per boss battle), World 6 bases (up to 3), no base air raid (ww 「空襲無し」, en, zh). Distances: ww enemy
      // table 半径 column (the only per-node source; N 5 also ww header + zh, M 8 also en). The origin is the left start whatever
      // start the fleet uses (ww 「行動半径の起算は左側スタート地点固定」).
      // Jet rule (ww header + LBAS section 「このマップのみ」, zh 「配备喷气机则可以无视航程攻击BOSS」, en silent): a squadron with a jet
      // needs radius 2 at N. ww names 橘花改 (200) / 噴式景雲改 (199) (the jets of its time); ww / zh word it generically, so the later
      // jets 震電改三 (548) and Ho229 (561) are included too ("?", no source names them). Other nodes: unchanged (undocumented, "?").
      lbas: {
        area: 6,
        sortieSquadrons: 1,
        maxBases: 3,
        distances: { A: 1, B: 1, C: 3, D: 2, E: 2, F: 4, G: 3, H: 7, I: 6, J: 6, K: 7, L: 7, M: 8, N: 5 },
        distanceOverrides: [{ node: 'N', radius: 2, ifAnyPlaneIds: [199, 200, 548, 561], source: `${SRC_WW} 「橘花改か噴式景雲改を含む航空隊はボスマスへの必要半径2」（zh「配备喷气机」同；en 未记载）；震電改三 548 / Ho229 561 按「噴式機」一般规则推定 ?` }],
        raid: null,
        dropWarningsWhenConfigured: ['6-4 未配置基地航空队（本图可派 1 队陆航，Boss 半径 5，带喷气机(橘花改/噴式景雲改；震電改三/Ho229 ?)时 2），S 胜率偏保守；可用 --lbas 指定。'],
        source: `${SRC_WW} 基地航空隊（出撃可能航空隊数1、空襲無し、半径列）；en World_6/6-4；zh 6-4`,
      },
      mapWarnings: [
        '6-4 未配置基地航空队（本图可派 1 队陆航，Boss 半径 5，带喷气机(橘花改/噴式景雲改；震電改三/Ho229 ?)时 2），S 胜率偏保守；可用 --lbas 指定。',
        '6-4 各点陆航半径仅 ww 给出（N 5 / M 8 另有 en/zh 佐证）；喷气机缩短半径只记载于 Boss N；出现率按 KCNav（通关后亦按 KCNav 比例而非 ww「随机」；通关后无 HQ 分段数据，HQ120 Boss 按 ww 8:25:25:25:17 ?；小样本 HQ 段标 ?）。',
      ],
      route,
    },
  ],
};
