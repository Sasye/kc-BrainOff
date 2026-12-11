'use strict';

// Phase D (D2, group D): 4-5 カレー洋リランカ島沖 (EO) / 咖喱洋里兰卡岛冲.
// Sources (saved copies 2026-11-30; research notes in %TEMP%\kcw\roadmap\mapspec\4-5.md):
//   ww = wikiwiki.jp/kancolle 西方海域/4-5 (primary; ルート分岐法則更新日 2020/03/18, K「補給艦1隻以上でM」 added 2022-01-04)
//   en = en.kancollewiki.net World_4/4-5, zh = zh.kcwiki.cn/wiki/4-5 (routing table credited to NGA 梦美)
//   KC3Kai edges.json "World 4-5" (32 edges) matches every edge used below.
//
// Nodes: START -> A | C (random 50/50). A (B | D), C (D | F), I (G | J) are 能動分岐 (player choices).
//   battle: B D F O (pure submarine: 8% fuel / 0% ammo via the engine's isPureSub path), E G H J K N S; boss T (港湾棲姫).
//   empty: M Q (routing only), L P (気のせいだった: LoS dead ends); whirlpool R (fuel, 35%, cap 100). No resource / air-raid /
//   aerial-battle / night-start nodes (ww 主な出現アイテム「なし」, every road battle is a day battle).
//
// Gauge: ww 戦力HPゲージ「ボス艦隊旗艦の撃沈で20%減少（与ダメージでは減少しない）5回撃沈で海域クリア」; zh「當血量槽剩餘20%時，BOSS
//   深海艦隊變成“最終形態”陣容」 -> pre = kills 1-4, final = kill 5, post = cleared (ww 備考「ゲージ破壊後のボス艦隊はパターン1～3の
//   ランダム」, T header「ゲージ撃破後の出現率はパターン1:2:3=2:3:5」). Road nodes have no phase / HQ dependence on any wiki.
//   gauge.clearRank is informational: the gauge actually counts boss-flagship sinks (any rank), not an S rank.
//   Wave 33e: KCNav per kills-left level (5..2 and 1) shows no comp change inside the pre phase on any node (see KCNAV_T) ->
//   no weightByGaugeLeft.
//
// LoS (Cn 2, wiki thresholds at HQ 120; calcLoS applies the real HQ). The three wikis disagree (design_D §9 risk 1):
//   K: ww <63? L / 63?-70? random / >=70? T;  en single cut <71 L / >=71 T;  zh <60 L / 60-70 random (higher LoS -> more T) / >=70 T.
//   Q: ww <55? P / 55?-59? random / >=59? on;  en <=60 P (needs >=61);  zh <50 P / 50-60 random / >=60 on.
//   KCNav calibration (2026-12-01; LoS Cn2 histograms of /api/routing/maps/4-5/edges/<K|Q out-edges>/los, data/kcnav/4-5.json):
//   K, HQ 120 only (no ceil(0.4*HQ) rounding / HQ-coefficient blur), 2020-04-01~2026-11-30, submarines excluded, n=14649:
//     pass T/(T+L) 0/76 at 60-62, 17 / 32 / 40 / 46 / 72 / 83 / 86% at 63 / 64 / ... / 69, 61/61 at 70.x, 100% above;
//     ML fit of a linear band: 62-70 (ww 63-70 within 0.9 log-lik) -> ww 63 / 70 confirmed (en 71 and zh 60 rejected).
//   Q, all HQ (only 992 records since 2020-04): no pass at <= 52 (0/43), passes at 53-55 (4/15), 1 fail at 59.x, 100% at
//     >= 60 (en's 61 rejected); best fit 52-60, ww 55-59 within 2.8 log-lik, zh 50-60 within 3.8 -> ww kept with its "?".
//   Bands are linear p(pass) = (los - lo) / (hi - lo) (project precedent 3-5 G/H, 2-5 G; zh「索敌越高去T概率越高」; KCNav K / 5-2 F:
//   linear fits better than a 1-point staircase).
//   Known anomaly: ww comment 2024-11-28 reports Cn2 LoS 78 -> L at K (above every site's threshold; HQ unknown; KCNav: no
//   L above 70.0 at HQ 120).
//   losReq = 70 (K, the strictest check on a boss route; the optimizer adds the +1.2 margin -> 71.2).
//   Fast+ (BBCV<=4) and CL1+DD3 fleets reach T via D-H-T without any LoS check.
//
// Active branches (design E1): defaults follow ww's recommended central route (攻略パターン1/2: (A|C)DHT / (A|C)DHKT) and ww's
//   advice for I「雷撃戦まで猶予のある後者(J)が無難」. All three are optimizable: CL1+DD2 fast fleets need A=B / C=F
//   (ww 攻略パターン3: CFIJHT / ABEM(R)NT) and heavy BBCV<=4 + DD1 fleets need A=B (攻略パターン4: ABEMRSQNT).
// Path history (design E2): H checks「Dマス未経由」 (ww bold; en agrees; zh says「经过F点」, which differs only on C-F-I-G-D-H where
//   G already sends CL>=1 + DD(DE)>=2 fleets to H); K checks「Eマスを経由済み」. Without ctx visited = [] (H then treats D as not
//   visited, K treats E as not visited): no loop is possible either way (the graph is acyclic).
//
// Ship-type notation: ww's table writes 軽巡 (not 軽巡級) -> c.CL only; 北上改三 note on ww:「雷巡…ルート分岐上は自由枠扱い」 so
//   CLT never counts; whether 練巡 can stand in for the 軽巡 here is untested (treated as free slot). 戦艦級 = BB+FBB+BBV (c.BBAll),
//   空母系 = CV+CVB+CVL (c.CVAll), 正規空母 = CV+CVB (c.CVBig), 補給艦 = c.AO (ww counts 特設護衛空母 as 補給艦),
//   駆逐+海防 = DD+DE, plain 駆逐 = DD only (M, Q, R).

const { fleetCounts, prob, routeCtx } = require('../routeKit');
const { withKcnav } = require('./_kcnav');

const SRC = 'https://wikiwiki.jp/kancolle/%E8%A5%BF%E6%96%B9%E6%B5%B7%E5%9F%9F/4-5';

const CHOICES = {
  A: { options: ['B', 'D'], default: 'D', optimize: true },
  C: { options: ['D', 'F'], default: 'D', optimize: true },
  I: { options: ['G', 'J'], default: 'J', optimize: true },
};

// LoS thresholds (ww, HQ 120). Disputed: see header.
const K_LOS_LO = 63; // ww 63? (en 71 single cut, zh 60); KCNav HQ120 n=14649: first passes at 63.x -> confirmed
const K_LOS_HI = 70; // ww 70? (en 71, zh 70); KCNav HQ120: 61/61 pass at 70.x -> confirmed
const Q_LOS_LO = 55; // ww 55? (en 61 single cut, zh 50)
const Q_LOS_HI = 59; // ww 59? (en 61, zh 60)

// Routing rules (ww order, top-down; differences with en / zh noted per node):
//   START: ww「ランダム（片寄りなし）」, en / zh agree -> 50/50.
//   E: ww 高速+以上統一 -> M; 補給艦 -> M; (戦艦級+空母系)>=3 -> M; 軽巡>=1 かつ (駆逐+海防)>=2 -> M; else K.
//      (en omits the fast+ rule and writes CL=1 / DD>=2; zh = ww.)
//   G: ww 軽巡>=1 かつ (駆逐+海防)>=2 -> H?; else ランダム? (50%). (zh adds fast+ -> H, BBCV>=4 -> D, DD+DE>=2 -> H without CL,
//      unsourced; en = ww with CL=1.) Only reachable by choosing I=G.
//   H: ww 高速+以上統一 かつ (戦艦級+空母系)<=4 -> T; 軽巡1隻 かつ (駆逐+海防)>=3 -> T; Dマス未経由 かつ 軽巡1隻 かつ (駆逐+海防)>=2 -> T;
//      else K. 「軽巡1隻」 has no 以上 here (E / G say 以上) and en says CL = 1 -> CL === 1 (zh CL>=1; only CL>=2 fleets differ).
//   K: ww「Eマスを経由済みならM?（反例アリ）」 is refined with zh + KCNav counterexamples quoted by the ww editor (2022-01-04:
//      FBB/CVL/CAV/CAV/DD/DD LoS 40.1 -> L, CV/CV/CA/CA/DD/DD LoS 101.1 -> T) and ww log2 2021-02-24 (CVB+CV+CA+DD3 ABEK -> T twice;
//      「駆逐1隻以下でM、駆逐2隻でランダムでM」). Rule used = zh's (Phase D review decision): E visited and (駆逐+海防)<=1 -> M;
//      (駆逐+海防)>=2 -> M 50%? (zh「随机」, no ratio), else fall through to the normal checks. The ww comment-log fleets with
//      (駆逐+海防)>=3 that went T are consistent with the 50% roll; no wiki supports skipping the roll for DD+DE>=3. Then (戦艦級+正規空母)>=4 -> M; (戦艦級+空母系)>=5 -> M; 補給艦>=1 -> M (ww + en; zh omits);
//      LoS < 63? -> L; 63?-70? -> L or (T | with 潜水艦: M/T 50%) linear; 潜水艦 -> M/T 50%; LoS >= 70? -> T.
//   M: ww 最速統一 -> N; 駆逐<=1 -> R; 高速+統一 -> N; 低速を含む -> R; (戦艦級+正規空母)<=1 -> N; else R (ww log2 2022-11-28:
//      fast+ DD0 fleet -> R confirms the order). en adds CL=1 / DD>=2 to the fast branch (ww wins).
//   R: ww 高速+統一 -> N; 高速以上統一 かつ (軽巡+航巡)>=1 かつ 駆逐>=2 -> N; else S. (en: CL=1 or CA(V)=1; zh adds AV; ww wins.)
//   Q: ww LoS < 55? -> P; 55?-59?: X or P linear; >= 59? -> X, where X = O if (戦艦級+空母系)>=5 or 駆逐0, else N (all wikis agree on X).
//   O: ww (戦艦級+空母系)>=5 -> N?; else ランダム? (50%). en (BB>=4 / slow+BBCV>=5 / LoS<=75 -> N) and zh (slow+CAV<=1 -> N) differ;
//      ww log2 2020-06-14 has a BBCV=6 fleet going O -> T (counterexample to ww's「N?」). KCNav, COMPLETE per-comp edge counts
//      2024-12-01~2026-11-30 (44 rows = all 60 battles = node summary O>N 43 + O>T 17; the earlier 2020+ query was capped at 50
//      rows and overstated two rules as 53/53 and 19/19): BBCV>=5 -> N 5/5 (ww kept); BBCV=4 with a 戦艦級 -> N 16 / T 5 (76% N,
//      n=21); slow BBCV=3 with 航巡<=1 -> N 8 / T 1 (89% N, n=9; zh says always N); the rest ~random (fast BBCV 3: N 3 / T 6 ...).
//      -> the two KCNav leanings, restricted to the fleet classes the data covers (the slow rule only for BBCV = 3), else 50%.
//      en's LoS<=75 rule: N fleets up to LoS 149 -> not used. Low impact (N -> T anyway; one extra battle).
//   Fixed: B->E, D->H, F->I, J->H, N->T, S->Q.
function route(cur, fleet, hq, calcLoS, ctx) {
  const c = fleetCounts(fleet);
  const v = routeCtx(ctx, CHOICES);
  const BBCV = c.BBAll + c.CVAll;
  const BBCVB = c.BBAll + c.CVBig;
  const DDDE = c.DD + c.DE;
  switch (cur) {
    case 'START': return prob(0.5, 'A', 'C');
    case 'A': return v.choice('A');
    case 'C': return v.choice('C');
    case 'I': return v.choice('I');
    case 'B': return 'E';
    case 'D': return 'H';
    case 'F': return 'I';
    case 'J': return 'H';
    case 'N': return 'T';
    case 'S': return 'Q';
    case 'E':
      if (c.fastPlus) return 'M';
      if (c.AO >= 1) return 'M';
      if (BBCV >= 3) return 'M';
      if (c.CL >= 1 && DDDE >= 2) return 'M';
      return 'K';
    case 'G':
      if (c.CL >= 1 && DDDE >= 2) return 'H';
      return prob(0.5, 'D', 'H');
    case 'H':
      if (c.fastPlus && BBCV <= 4) return 'T';
      if (c.CL === 1 && DDDE >= 3) return 'T';
      if (!v.visited.includes('D') && c.CL === 1 && DDDE >= 2) return 'T';
      return 'K';
    case 'K': {
      if (v.visited.includes('E')) {
        if (DDDE <= 1) return 'M';
        if (DDDE >= 2 && prob(0.5, true, false)) return 'M';       // zh: (駆逐+海防)>=2 random (50%?)
      }
      if (BBCVB >= 4) return 'M';
      if (BBCV >= 5) return 'M';
      if (c.AO >= 1) return 'M';
      const los = calcLoS(fleet, hq, 2);
      if (los < K_LOS_LO) return 'L';
      if (los < K_LOS_HI && !prob((los - K_LOS_LO) / (K_LOS_HI - K_LOS_LO), true, false)) return 'L';
      if (c.SSAll >= 1) return prob(0.5, 'M', 'T');
      return 'T';
    }
    case 'M':
      if (c.fastest) return 'N';
      if (c.DD <= 1) return 'R';
      if (c.fastPlus) return 'N';
      if (!c.fast) return 'R';
      if (BBCVB <= 1) return 'N';
      return 'R';
    case 'R':
      if (c.fastPlus) return 'N';
      if (c.fast && c.CL + c.CAV >= 1 && c.DD >= 2) return 'N';
      return 'S';
    case 'Q': {
      const los = calcLoS(fleet, hq, 2);
      if (los < Q_LOS_LO) return 'P';
      const x = (BBCV >= 5 || c.DD === 0) ? 'O' : 'N';
      if (los < Q_LOS_HI) return prob((los - Q_LOS_LO) / (Q_LOS_HI - Q_LOS_LO), x, 'P');
      return x;
    }
    case 'O':
      if (BBCV >= 5) return 'N';
      if (BBCV >= 4 && c.BBAll >= 1) return prob(0.76, 'N', 'T');   // KCNav 16 / 21 (see above)
      if (BBCV === 3 && !c.fast && c.CAV <= 1) return prob(0.89, 'N', 'T'); // KCNav 8 / 9 (zh: always N)
      return prob(0.5, 'N', 'T');
    default: return null;
  }
}

// ---- enemy compositions -------------------------------------------------------------------------------------------
// Staged idx order (data/map_nodes.json, zh parse) vs ww patterns: see %TEMP%\kcw\phaseD\d1\new_maps_report.md. All 41 comps match
// ww / en ship-for-ship except the fixes below. KCNav enemycomps (2026-12-01) decide the remaining zh / ww conflicts: S P1 is
// タ級elite 1542 (zh; 56 battles, no 1543 variant) and J is 単縦/梯形 (zh; 677 battles, no 複縦). Appearance rates: KCNav
// shares via withKcnav (nodes with n >= 100; G n=46 and O n=70 stay equal-weight). T (boss) idx 0-2 = ww P1-P3; the final-form rows are out of ww order:
// idx 3 = ww P6, idx 4 = ww P4, idx 5 = ww P5.
const T_FINAL = [[3, 6, '港湾棲姫(最終形態)、護衛要塞(A)、護衛要塞(B)、ル級改fs、ネ級e、ワ級fs、制空167/333'],
  [4, 4, '港湾棲姫(最終形態)、護衛要塞(A)、ル級改fs、ネ級e、ワ級e×2、制空123/246'],
  [5, 5, '港湾棲姫(最終形態)、護衛要塞(B)、ル級改fs、ネ級e、ワ級fs、ワ級e、制空123/246']];
const T_PRE = [
  { ships: [1573, 1550, 1551, 1529, 1575, 1575], p: 1, w: 2, txt: '港湾棲姫、護衛要塞(B)(C)、ル級fs、イ級後期型×2' },
  { ships: [1573, 1550, 1551, 1567, 1575, 1575], p: 2, w: 3, txt: '港湾棲姫、護衛要塞(B)(C)、ル級改fs、イ級後期型×2' },
  { ships: [1573, 1550, 1551, 1567, 1577, 1577], p: 3, w: 5, txt: '港湾棲姫、護衛要塞(B)(C)、ル級改fs、ハ級後期型×2' },
];
// KCNav T (2026-06-01~11-30): cleared=0 n=14845 -> pre P1:P2:P3 = 20.4 : 29.8 : 49.9 (n=8507, = ww's post-clear 2:3:5),
// final P6 : P5 : P4 = 69.3 : 29.7 : 1.0 (n=6338); cleared=1 n=12849 -> post 20.2 : 30.4 : 49.4. The final pool depends on HQ:
// HQ <= 110 P6 46.6 / P5 33.8 / P4 19.6% (n=296), HQ >= 111 P6 70.4 / P5 29.5 / P4 0.1% (n=6044) -> weightByHq on the three
// final comps (P1~P3 have no HQ dependence: 23.8 / 30.0 / 46.2% at HQ <= 110 vs 20.1 / 29.7 / 50.3% at >= 111).
// Wave 33e (kills left, data/kcnav/4-5.json enemycompsGaugeLevel, 30 queries): per single level (cleared=0&minGaugeLevel=k&
// maxGaugeLevel=k) T levels 5 / 4 / 3 / 2 = P1 19.7 / 20.5 / 20.2 / 21.2, P2 30.6 / 29.5 / 29.2 / 29.5, P3 49.7 / 50.0 / 50.6 / 49.3%
// (n=2372 / 2184 / 1989 / 1965, sum = pooled pre 8510; they merge into one range, largest merge step |z| 1.09) and level 1 = the final pool only (P6 69.3 /
// P5 29.7 / P4 1.0%, n=6340) -> no level effect, no weightByGaugeLeft; the run option gaugeLeft (--gauge-left) only selects the phase
// (1 = final, 2~5 = pre). Road nodes: D / H per level (n=11644 / 10765, largest merge step |z| 1.68 / 2.10), B E F J K N S in two blocks
// 5~4 / 3~2 (max |z| 2.01 at K) -> none. HQ bands: they sit on the final comps (level 1 only), so no gauge-level mix can explain them
// and they cannot conflict with level weights (P1~P3 carry neither) -> kept.
const KCNAV_T = {
  n: 14845, win: '2026-06-01~11-30 cleared=0（post: cleared=1 n=12849）',
  w: { 0: 20.4, 1: 29.8, 2: 49.9, 3: 69.3, 4: 1, 5: 29.7 },
  wp: { 0: { post: 20.2 }, 1: { post: 30.4 }, 2: { post: 49.4 } },
  wh: { 3: [[110, 46.6], [120, 70.4]], 4: [[110, 19.6], [120, 0.1]], 5: [[110, 33.8], [120, 29.5]] },
  note: '最终形态按 HQ 分段（≤110 n=296 / ≥111 n=6044，cleared=0）',
};

const compRules = {
  '4-5': withKcnav({
    G: [1, 2].map((idx) => ({ idx, setFormations: [1, 2], source: `${SRC} Gマス パターン${idx + 1} 単縦/複縦（zh 误作仅単縦；en 同 ww；KCNav 2024-12~2026-11 n=46 有複縦）` })),
    // J: zh 単縦/梯形 kept (ww / en 単縦/複縦 contradicted by KCNav: 677 battles, 梯形 25~32%, no 複縦) -> no formation rule.
    J: [0, 1, 2].map((idx) => ({ idx, source: `${SRC} Jマス パターン${idx + 1} 単縦/梯形（zh；ww / en 作 単縦/複縦，KCNav 677 战无複縦 → 按 zh）` })),
    // S P1: zh タ級elite 1542 kept (ww / en 1543 contradicted by KCNav: 56 battles with 1542, none with 1543).
    S: [{ idx: 0, source: `${SRC} Sマス パターン1 軽母ヌ級fs、戦艦タ級elite 1542、ネ級e、ツ級、ロ級後期型×2（zh；ww / en 作 タ級flagship 1543，KCNav 56 战全为 1542 → 按 zh）` }],
    // P1-P3 appear before the final form (pre: no wiki gives a ratio -> equal weights) and again after the gauge is cleared
    // (post: ww 「ゲージ撃破後の出現率はパターン1:2:3=2:3:5」, ww only). One comp each with per-phase weights (Phase D3
    // weightByPhase; replaces the former post-only extraComps copies, which made P1-P3 appear twice under --phase all).
    T: T_PRE.map((t, idx) => ({
      idx, phases: ['pre', 'post'], weightByPhase: { post: t.w },
      source: `${SRC} Tマス パターン${t.p}（ゲージ撃破後「ゲージ撃破後の出現率はパターン1:2:3=2:3:5」ww のみ；ゲージ攻略中は wiki 未記載）${t.txt}、制空207/414`,
    }))
      .concat(T_FINAL.map(([idx, p, txt]) => ({ idx, phases: ['final'], source: `${SRC} Tマス パターン${p} 最終形態（ゲージ残り1回＝最後の撃沈；zh「當血量槽剩餘20%時…變成“最終形態”」；wiki 无出现率）${txt}` }))),
  }, {
    B: { n: 1500, win: '2026-06-01~11-30', w: { 0: 19.8, 1: 39.5, 2: 40.7 }, fw: { 0: [46, 54], 1: [52, 48], 2: [51, 49] } },
    D: { n: 54118, win: '2026-06-01~11-30', w: { 0: 34.6, 1: 20.2, 2: 45.2 }, fw: { 0: [57, 43], 1: [50, 50], 2: [55, 45] } },
    E: { n: 632, win: '2026-06-01~11-30', w: { 0: 27.1, 1: 28, 2: 44.9 }, fw: { 0: [58, 42], 1: [58, 42], 2: [58, 42] } },
    F: { n: 1196, win: '2026-06-01~11-30', w: { 0: 18.7, 1: 39, 2: 42.3 }, fw: { 0: [45, 55], 1: [60, 40], 2: [54, 46] } },
    H: { n: 51846, win: '2026-06-01~11-30', w: { 0: 49.8, 1: 20.1, 2: 30.1 }, fw: { 0: [70, 30], 1: [50, 50], 2: [67, 33] } },
    J: { n: 677, win: '2026-06-01~11-30', w: { 0: 30.3, 1: 35.5, 2: 34.3 }, fw: { 0: [68, 32], 1: [75, 25], 2: [70, 30] } },
    K: { n: 1860, win: '2026-06-01~11-30', w: { 0: 0.5, 1: 13.8, 2: 30.9, 3: 29.2, 4: 25.6 } },
    N: { n: 529, win: '2026-06-01~11-30', w: { 0: 29.1, 1: 37.8, 2: 33.1 }, fw: { 0: [52, 48], 1: [59, 41], 2: [55, 45] } },
    S: { n: 292, win: '2024-12-01~2026-11-30', w: { 0: 19.2, 1: 45.2, 2: 35.6 }, fw: { 0: [52, 48], 1: [43, 57], 2: [40, 60] } },
    T: KCNAV_T,
  }),
};

const extraComps = {};

module.exports = {
  baseMapId: '4-5',
  // ww Rマス「うずしお（燃料）基本喪失割合:35%, 2戦目後の喪失割合:25.2%（喪失上限値:100）」(normal whirlpool; en / zh give no numbers)
  maelstrom: { R: { cap: 100, rate: 0.35, strongRate: 0.35 } },
  extraComps,
  compRules,
  resourceGains: {},
  poiCells: {},
  routeShipGroups: {},
  defs: [{
    id: '4-5',
    name: '4-5 咖喱洋里兰卡岛冲 (EO)',
    // Boss T pre / post P1-P3: 制空 207 / 414 (ww = en = zh). Final form: P6 167 / 333, P4 / P5 123 / 246. Strongest road node K P5 252 / 504.
    targetAirAS: 207,
    targetAirASPlus: 414,
    losCn: 2,
    losReq: K_LOS_HI,
    losTarget: 'route', // optimizer LoS target per fleet route (losReq = strictest boss route, fallback / display)
    // Wave 67: route() reads LoS only at K (< 63 / 63-70 band / >= 70) and Q (< 55 / 55-59 band / >= 59): every LoS >= 70 and
    // every LoS < 55 routes the same (lets the optimizer's route census share walks between skeletons; keep in step with the
    // thresholds above -- scripts/verify_wave67_census.js checks it)
    routeLosSaturation: { below: Q_LOS_LO, atLeast: K_LOS_HI },
    isEO: true,
    hasPhases: true,
    gauge: { kills: 5, clearRank: null }, // flagship-sink gauge (ww)
    routeShips: [],
    choices: CHOICES,
    nodeOverrides: {
      A: { type: 'empty', activeBranch: ['B', 'D'] },
      C: { type: 'empty', activeBranch: ['D', 'F'] },
      I: { type: 'empty', activeBranch: ['G', 'J'] },
      L: { type: 'empty', isDeadEnd: true }, // K LoS failure (気のせいだった)
      P: { type: 'empty', isDeadEnd: true }, // Q LoS failure (気のせいだった)
    },
    route,
  }],
  // exported for the tests only
  _test: { K_LOS_LO, K_LOS_HI, Q_LOS_LO, Q_LOS_HI, SRC },
};
