'use strict';

// Phase L (wave L3): 6-5 KW環礁沖海域 / KW环礁海域 (空母機動部隊迎撃戦). EO, monthly reset: the boss flagship 空母棲姫 SUNK removes
// 1/6 (damage does not count) -> 6 kills. LBAS map: 2 sortie squadrons, a 3rd World 6 base for air defence, enemy air raids on
// the bases from the 2nd kill. The boss is an ENEMY COMBINED FLEET (main 6 + escort 6, 第三警戒航行序列 = formation id 13).
// Spec: %TEMP%\kcw\lbas\mapspec\6-5.md / 6-5.json (routing + LoS verified against KCNav), design_lbas §4.5.
// Sources (saved copies 2026-12-01 in %TEMP%\kcw\lbas\mapspec\src\):
//   ww = https://wikiwiki.jp/kancolle/%E4%B8%AD%E9%83%A8%E6%B5%B7%E5%9F%9F/6-5 (Last-modified 2026-11-30; ルート分岐法則更新日
//        2019/11/09; enemy table with a 半径 column; 「味方基地への空襲のパターン表」) -- primary
//   en = https://en.kancollewiki.net/World_6/6-5 ("3 LBAS are available on this map, with up to 2 in sortie mode")
//   zh = https://zh.kcwiki.cn/wiki/6-5 (routing by NGA 梦美 pid=330616746; data/kcwiki_maps/6-5.html: the three 12-id boss rows
//        are parsed by build_data.js into { ships: main, escort } comps; the base-air-raid table lands in node M as 6-ship rows)
//   KCNav = edges, nodesummary, comps 2024-12-01~2026-11-30 for every branch, LoS histograms (HQ 120) (data/kcnav/6-5.json; the
//        routing is replayed against it in scripts/verify_wave32_6-5.js). Enemy comps (Wave 33c): KCNav enemycomps 2024-12-01 ~
//        2026-11-30, 68 queries (data/kcnav/6-5.json enemycomps; the Phase-L 401 was the rate limit, now <= 1 request / 2 s) -- see the
//        KCNav section above compRules. KCNav has no base-air-raid data (map "airraids": []): lbas.raid stays wiki.
// Start points: START1 (upper) -> A, START2 (lower) -> B; route('START') returns A or B directly.
// Edges (KCNav = ww map): START1>A, START2>B, A>C, B>C|F, C>D|E, D>G, E>H|I, F>I, G>K|M, H>G, I>H|J, J>L|M.
// Node types: B / E pure sub (対潜戦, engine isPureSub 8% / 0), G / H 空襲戦 (ww fuel 4% / ammo 8% -> heavyAirRaid), J 開幕夜戦
//   (ww 「燃料弾薬ともに10%消費」 = engine night_start), K / L empty dead ends (LoS fail at G / J; not on the zh page -> added),
//   M boss (enemy combined fleet).
// Terms (ww): 戦艦級 = BB + FBB + BBV (BBAll), 空母系 = CV + CVB + CVL (CVAll), 重巡級 = CA + CAV (CAAll), 軽巡 = CL. No named ships.
// LoS: Cn 3 (formula 33), thresholds at HQ 120 (ww / en / zh 50 at G; J ww 「35?」, en / zh 35). KCNav HQ 120 (2020-04~2026-11):
//   G 45,378 pass / 8 fail, K at 49.5, M at 49.8 (rounding) -> 50; J 222,642 / 34: all L below 33, M from 35.2, both outcomes at
//   33.2~34.9 (5 M / 4 L). Wave 51 (audit20 G, user rule "match the wiki"): J is the wikis' hard threshold 35 (ww 「35?」,
//   en "≥35 (Cn3)", zh 「索敌>=35去M」); the former 33~35 50% band rested on only those 9 KCNav records and was removed.
// Disagreements: I -> J (en only 「CL and DD >= 2 -> J」; ww = zh with the BB / CV / CA clauses; no KCNav fleet discriminates)
//   -> ww / zh. Air raids per sortie: ww 1 (lower route 「0~1?」), zh 不定期发生一次 -> D23 (one roll on the move into the boss).

const { fleetCounts } = require('../routeKit');
const { withKcnav } = require('./_kcnav');

const SRC_WW = 'https://wikiwiki.jp/kancolle/%E4%B8%AD%E9%83%A8%E6%B5%B7%E5%9F%9F/6-5';

function route(cur, fleet, hq, calcLoS) {
  const c = fleetCounts(fleet);
  switch (cur) {
    case 'START':
      // ww 出撃: 軽巡0 -> A (START1); 空母系 or 重雷装 -> A; 戦艦級4以上 -> A; else B (START2)
      if (c.CL === 0) return 'A';
      if (c.CVAll >= 1 || c.CLT >= 1) return 'A';
      if (c.BBAll >= 4) return 'A';
      return 'B';
    case 'A': return 'C';
    case 'B':
      if (c.BBAll >= 3) return 'C';
      if (c.DD <= 1) return 'C';
      return 'F';
    case 'C':
      if (c.DD === 0) return 'E';
      if (c.CLT >= 2) return 'E';
      if (c.BBAll + c.CVAll >= 4) return 'E';
      if (c.BBAll + c.CVAll + c.CAAll >= 5) return 'E';
      return 'D';
    case 'D': return 'G';
    case 'E': return (c.CVAll >= 1 && c.CL >= 1 && c.DD >= 1) ? 'H' : 'I';
    case 'F': return 'I';
    case 'G': return calcLoS(fleet, hq, 3) >= 50 ? 'M' : 'K';
    case 'H': return 'G';
    case 'I':
      if (c.CL === 0) return 'H';
      if (c.DD >= 2) return 'J';
      if (c.BBAll === 0 && c.CVAll + c.CAAll <= 4 && c.CVAll <= 2 && c.CAAll <= 4) return 'J';
      return 'H';
    case 'J': {
      // ww 「35?」 / en ">=35 (Cn3)" / zh 「索敌>=35去M」: hard threshold (KCNav 33~35 n = 9 not used, see the LoS note above)
      return calcLoS(fleet, hq, 3) >= 35 ? 'M' : 'L';
    }
    default: return null; // K / L dead ends, M boss
  }
}

// ---- Enemy comps (ww tables + zh ids; draw weights / phases / formations from KCNav) ----------------------------------------
// The wikis (ww / en / zh) list the patterns but give no HQ column, no rates (except ww's boss クリア後 P1 60 % / P2 40 %) and do not
// say which gauge level each pattern belongs to (ww 「ゲージ破壊後は非最終形態からランダム」). Wave 33c replaces the former mapspec
// guesses (route nodes equal weights, boss pre 60 / 40 "?") with KCNav enemycomps, window 2024-12-01 ~ 2026-11-30 (data/kcnav/6-5.json
// enemycomps, 68 queries): every node unfiltered and per gauge phase (pre = cleared=0 & minGaugeLevel=2, final = cleared=0 &
// maxGaugeLevel=1 -- gauge levels are kills LEFT -- post = cleared=1), pre at HQ 120 for every node (HQ <= 119 = pre - pre 120),
// post at HQ 120 on A B C D E F I J M (G / H not HQ-split after the clear), final at HQ 120 on A / C (the nodes with several
// final comps), the boss per gauge level. ~31 % of the records carry no gauge phase (outside the phase queries; their
// mix matches the unfiltered total). Findings:
//   * every KCNav comp is one of the zh rows (no new comp; the boss rows match main AND escort fleets: M P1 32387 / P2 24681 / P3
//     9232); the final-form pools are exactly ww's 最終形態 rows (A P8 / P9, B P5, C P7~P9, D P3, E P5, F P3, G P3, H P3, I P3, J P3,
//     M P3 -- each 0 battles in pre and post, except D P3 after the clear: 356 of 980).
//   * post (after the clear) is NOT always ww's 「非最終形態からランダム」: B P4 (zh idx 1) 0 of 7988 post battles (pre 10.1 %), E P1
//     (idx 0) 0 of 240 (pre 16.3 %), and D's final-form P3 (idx 2) IS drawn after the clear (356 of 980) -> phases per KCNav.
//     Boss post P1 59.7 / P2 40.3 (n=4529) = ww's 60 / 40.
//   * pre shares (wp pre) are averages over gauge levels 6~2 (pooled pre: boss P1 56.3 / P2 43.7, n=33205) and stay the default.
//     Wave 33d: KCNav per single level (cleared=0&minGaugeLevel=k&maxGaugeLevel=k, k = 6..2, 55 queries, every node; the per-level
//     counts add up exactly to the pooled pre counts) shows that the pools change with the kills LEFT (ww 「ゲージ残量に応じて道中、
//     ボスの編成が変化する」): D / F / I / J draw ONE comp per stage (e.g. I P1 at 6~4 left, P2 at 3~2), A / B / C / E swap their
//     comp sets, and the boss / G / H shift P1 74.7 % (6~4 left) -> 54.7 % (3 left) -> P2 100 % (2 left). Adjacent levels are merged
//     while every comp's two-proportion |z| < 3 (Wave 33b rule; each merged range has n >= 394), the most similar adjacent pair
//     first: A / B / E 6~5 | 4~3 | 2, C / D / I / J 6~4 | 3~2, F 6~3 | 2, G / H / M 6~4 | 3 | 2; the range shares are `wg`
//     (weightByGaugeLeft, share 0 = absent), used only when a run sets gaugeLeft (CLI --gauge-left N). Merge order matters once: C
//     P1 (zh idx 0) is 31.6 % at 6 left vs 26.9 % at 5 left (|z| 3.2 pairwise), but 5 and 4 merge first (max |z| 1.7) and 6 vs
//     5~4 stays below 3 (|z| 2.7) -> C keeps 6~4 (29.3 %); every single level stays within 4 points of its range share.
//   * HQ: no comp is HQ-bound (every pre comp appears in both HQ bands). Wave 33c banded A / E / H by HQ <= 119 / 120 (pooled pre,
//     |z| 3.0~3.3); Wave 33d drops those bands: the level effects are huge (|z| up to ~120 between ranges) against HQ |z| ~ 3, and
//     the HQ differences are consistent with the two HQ groups fighting a slightly different mix of gauge levels. Fitting each HQ
//     band's pooled pre shares as a mix of the per-level pools (ranges 6~5 / 4~3 / 2): A is the real test (2 degrees of freedom per
//     band) and fits (chi2 5.1 / 3.0 for HQ <= 119 / 120; mixes .50/.32/.18 vs .54/.32/.14); E has ~1 degree of freedom (chi2 1.1 / 0.1;
//     .48/.38/.14 vs .40/.40/.20); H's fit is saturated (2 comps: any shares fit), so H is only consistent, not evidence. With no
//     HQ effect left inside a level, A / E / H use the all-HQ pooled pre shares (wp) and can carry wg (the engine does not combine
//     weightByHq with weightByGaugeLeft). Post and final show no HQ effect (|z| <= 2.84) -> unbanded.
//   * formations: E P4 (zh idx 3) 梯形 only (629 / 629 = zh; ww 梯形/単横 dropped for it), E P2 (idx 1) both (zh 単横 only -> ww);
//     B P1 (idx 0) 梯形 only (= zh). Phase-dependent formation mixes -> formationWeightsByPhase (fwp pre / post; formationWeights = all
//     records, used by phase 'all'): I P1 (idx 1) has NO 単縦 before the clear (0 of 22310: 複縦 49 / 輪形 51 = zh) but 単縦 46 % after
//     it (n=3012; ww lists 単縦/複縦/輪形) -> formations 複縦/輪形/単縦 with pre weight 0 for 単縦; J P1 (idx 0) 単縦 70 % pre vs 40 %
//     post; D P1 (idx 0) 単縦 35 % pre vs 19 % post. Other comps: pre vs post formation shares differ by at most 6 points wherever
//     both phases have >= 50 battles of the comp (smaller post samples on E are not compared); pre HQ <= 119 vs 120 within 2 points
//     -> formationWeights over the comp's records.
const nf = (node, idx, p) => ({ idx, phases: ['pre', 'post'], source: `${SRC_WW} ${node}マス パターン${p}` });
const fin = (node, idx, p) => ({ idx, phases: ['final'], source: `${SRC_WW} ${node}マス パターン${p} 最終形態` });
const preOnly = (node, idx, p, why) => ({ idx, phases: ['pre'], source: `${SRC_WW} ${node}マス パターン${p}（${why}）` });
const fwpNote = (node, idx, p, why) => ({ ...nf(node, idx, p), source: `${SRC_WW} ${node}マス パターン${p}（阵型分前段/破图后：${why}）` });
const RAID_SRC = `${SRC_WW} 味方基地への空襲のパターン表`;
const WIN = '2024-12-01~2026-11-30';

// KCNav tables (withKcnav): w = share % of the node over every record of the window (drawn under phase 'all'), wp = share in each
// gauge phase the comp is drawn in (pre = pooled over levels 6~2 and HQ / final / post), wg = [min, max, share] per kills-left range of
// the pre phase (Wave 33d; only with gaugeLeft), fw = formation shares (% parallel to formations; comps drawn in one phase: that phase's
// records, the others: every record), fwp = per-phase formation shares (D P1 / I P1 / J P1)
const KC = {
  A: { n: 18592, win: WIN, w: { 0: 5.6, 1: 6.6, 2: 20.6, 3: 20.7, 4: 10.7, 5: 11.7, 6: 6, 7: 5.4, 8: 12.7 },
    wp: { 0: { pre: 4.3, post: 13.7 }, 1: { final: 55.9 }, 2: { pre: 26.2, post: 13.3 }, 3: { pre: 26.2, post: 15.4 }, 4: { pre: 10.8, post: 15 }, 5: { pre: 11.8, post: 16.1 }, 6: { pre: 4.5, post: 15.3 }, 7: { final: 44.1 }, 8: { pre: 16.2, post: 11.2 } },
    wg: { 0: [[2, 2, 28], [3, 4, 0], [5, 6, 0]], 2: [[2, 2, 0], [3, 4, 23.8], [5, 6, 35.1]], 3: [[2, 2, 0], [3, 4, 25.1], [5, 6, 34.4]], 4: [[2, 2, 18.2], [3, 4, 25.3], [5, 6, 0]], 5: [[2, 2, 24.2], [3, 4, 25.7], [5, 6, 0]], 6: [[2, 2, 29.5], [3, 4, 0], [5, 6, 0]], 8: [[2, 2, 0], [3, 4, 0], [5, 6, 30.4]] },
    note: '前段 n=9047（Wave 33c 的 HQ≤119 / 120 分段由剩余击沉数的构成差异解释，Wave 33d 改为不分 HQ），按剩余击沉数 n=1382 / 2859 / 4806（剩 2 / 4~3 / 6~5），最終形態 n=1383（P8 55.9 / P9 44.1），破图后 n=2396（7 种 11~16%）；最終形態/破图后 HQ 无差异' },
  B: { n: 85890, win: WIN, w: { 0: 18.5, 1: 7.2, 2: 25, 3: 35.2, 4: 14 },
    wp: { 0: { pre: 22.9, post: 13.4 }, 1: { pre: 10.1 }, 2: { pre: 28, post: 36 }, 3: { pre: 39, post: 50.5 }, 4: { final: 100 } },
    fw: { 1: [54, 46], 2: [54, 46], 3: [52, 48], 4: [55, 45] },
    wg: { 0: [[2, 2, 0], [3, 4, 0], [5, 6, 49.7]], 1: [[2, 2, 55.1], [3, 4, 0], [5, 6, 0]], 2: [[2, 2, 44.9], [3, 4, 55.5], [5, 6, 0]], 3: [[2, 2, 0], [3, 4, 44.5], [5, 6, 50.3]] },
    note: '前段 n=42086（剩 2 / 4~3 / 6~5：n=7714 / 14975 / 19397），最終形態 n=8285（P5 100%），破图后 n=7988（P4 0 场）；HQ≤119 / 120 无差异' },
  C: { n: 17060, win: WIN, w: { 0: 15.6, 1: 9.6, 2: 4.2, 3: 20.8, 4: 15.9, 5: 13.4, 6: 5.6, 7: 10.5, 8: 4.5 },
    wp: { 0: { pre: 18.8, post: 15.4 }, 1: { pre: 10.1, post: 13.5 }, 2: { final: 29.9 }, 3: { pre: 25.6, post: 20.7 }, 4: { pre: 19.7, post: 15.6 }, 5: { pre: 14.3, post: 20.1 }, 6: { final: 39.3 }, 7: { pre: 11.5, post: 14.7 }, 8: { final: 30.8 } },
    wg: { 0: [[2, 3, 0], [4, 6, 29.3]], 1: [[2, 3, 28], [4, 6, 0]], 3: [[2, 3, 0], [4, 6, 39.9]], 4: [[2, 3, 0], [4, 6, 30.7]], 5: [[2, 3, 39.9], [4, 6, 0]], 7: [[2, 3, 32.1], [4, 6, 0]] },
    note: '前段 n=8197（剩 3~2 / 6~4：n=2949 / 5248），最終形態 n=1506（P8 39.3 / P9 30.8 / P7 29.9），破图后 n=1455；HQ≤119 / 120 无差异' },
  D: { n: 9002, win: WIN, w: { 0: 50.5, 1: 31.4, 2: 18.1 },
    wp: { 0: { pre: 64.4, post: 28.9 }, 1: { pre: 35.6, post: 34.8 }, 2: { final: 100, post: 36.3 } },
    fw: { 0: [34, 25, 41], 1: [33, 26, 41], 2: [33, 27, 40] },
    fwp: { 0: { pre: [35, 24, 41], post: [19, 34, 48] } },
    wg: { 0: [[2, 3, 0], [4, 6, 100]], 1: [[2, 3, 100], [4, 6, 0]] },
    note: '前段 n=4733（P1 64.4 / P2 35.6；剩 6~4 只有 P1 n=3049，剩 3~2 只有 P2 n=1684），最終形態 n=846（P3 100%），破图后 n=980（P3 36.3 / P2 34.8 / P1 28.9）；HQ 无差异' },
  E: { n: 5850, win: WIN, w: { 0: 11.9, 1: 29, 2: 32.1, 3: 10.8, 4: 16.3 },
    wp: { 0: { pre: 16.3 }, 1: { pre: 35.3, post: 36.7 }, 2: { pre: 36.6, post: 41.7 }, 3: { pre: 11.9, post: 21.7 }, 4: { final: 100 } },
    wg: { 0: [[2, 2, 0], [3, 4, 0], [5, 6, 38.9]], 1: [[2, 2, 52.4], [3, 4, 0], [5, 6, 61.1]], 2: [[2, 2, 47.6], [3, 4, 70], [5, 6, 0]], 3: [[2, 2, 0], [3, 4, 30], [5, 6, 0]] },
    fw: { 0: [46, 54], 1: [49, 51], 2: [51, 49], 4: [53, 47] },
    note: '前段 n=2309（Wave 33c 的 HQ 分段由剩余击沉数构成解释，改为不分 HQ；剩 2 / 4~3 / 6~5：n=429 / 914 / 966），最終形態 n=465（P5 100%），破图后 n=240（P1 0 场）' },
  F: { n: 75270, win: WIN, w: { 0: 65.6, 1: 19.5, 2: 14.9 },
    wp: { 0: { pre: 80.6, post: 56 }, 1: { pre: 19.4, post: 44 }, 2: { final: 100 } },
    fw: { 0: [40, 34, 26], 1: [45, 34, 21], 2: [50, 35, 15] },
    wg: { 0: [[2, 2, 0], [3, 6, 100]], 1: [[2, 2, 100], [3, 6, 0]] },
    note: '前段 n=37457（剩 6~3 只有 P1 n=30202，剩 2 只有 P2 n=7255），最終形態 n=7689（P3 100%），破图后 n=6251；HQ 无差异' },
  G: { n: 13791, win: WIN, w: { 0: 49.2, 1: 36.9, 2: 13.9 },
    wp: { 0: { pre: 57.2, post: 60.6 }, 1: { pre: 42.8, post: 39.4 }, 2: { final: 100 } },
    wg: { 0: [[2, 2, 0], [3, 3, 54.2], [4, 6, 74.3]], 1: [[2, 2, 100], [3, 3, 45.8], [4, 6, 25.7]] },
    note: '前段 n=6533（HQ≤119 / 120 无差异；剩 2 / 3 / 6~4：n=1205 / 1109 / 4219），最終形態 n=1170（P3 100%），破图后 n=1099（未分 HQ）' },
  H: { n: 5512, win: WIN, w: { 0: 46.9, 1: 37, 2: 16.1 },
    wp: { 0: { pre: 56.7, post: 57.6 }, 1: { pre: 43.3, post: 42.4 }, 2: { final: 100 } },
    wg: { 0: [[2, 2, 0], [3, 3, 53], [4, 6, 75.2]], 1: [[2, 2, 100], [3, 3, 47], [4, 6, 24.8]] },
    note: '前段 n=2138（Wave 33c 的 HQ 分段由剩余击沉数构成解释，改为不分 HQ；剩 2 / 3 / 6~4：n=410 / 394 / 1334），最終形態 n=431（P3 100%），破图后 n=210（未分 HQ）' },
  I: { n: 72454, win: WIN, w: { 0: 14.3, 1: 51.5, 2: 34.2 },
    wp: { 0: { final: 100 }, 1: { pre: 61.5, post: 49.9 }, 2: { pre: 38.5, post: 50.1 } },
    fw: { 0: [24, 25, 51], 1: [47, 48, 6], 2: [26, 25, 49] },
    fwp: { 1: { pre: [49, 51, 0], post: [26, 28, 46] } },
    wg: { 1: [[2, 3, 0], [4, 6, 100]], 2: [[2, 3, 100], [4, 6, 0]] },
    note: '前段 n=36305（剩 6~4 只有 P1 n=22310，剩 3~2 只有 P2 n=13995），最終形態 n=7116（P3 100%），破图后 n=6033（P1 49.9 / P2 50.1）；HQ 无差异' },
  J: { n: 68453, win: WIN, w: { 0: 51.8, 1: 34, 2: 14.2 },
    wp: { 0: { pre: 61.8, post: 50.9 }, 1: { pre: 38.2, post: 49.1 }, 2: { final: 100 } },
    fw: { 0: [67, 17, 17], 1: [40, 30, 30], 2: [39, 31, 30] },
    fwp: { 0: { pre: [70, 15, 15], post: [40, 29, 31] } },
    wg: { 0: [[2, 3, 0], [4, 6, 100]], 1: [[2, 3, 100], [4, 6, 0]] },
    note: '前段 n=34425（剩 6~4 只有 P1 n=21268，剩 3~2 只有 P2 n=13157），最終形態 n=6651（P3 100%），破图后 n=5567（P1 50.9 / P2 49.1）；HQ 无差异' },
  M: { n: 66300, win: WIN, w: { 0: 48.8, 1: 37.2, 2: 13.9 },
    wp: { 0: { pre: 56.3, post: 59.7 }, 1: { pre: 43.7, post: 40.3 }, 2: { final: 100 } },
    wg: { 0: [[2, 2, 0], [3, 3, 54.7], [4, 6, 74.7]], 1: [[2, 2, 100], [3, 3, 45.3], [4, 6, 25.3]] },
    note: '前段 n=33205（剩 6~4 次 n=20349：P1 74.7 / P2 25.3；剩 3 次 n=6378：P1 54.7 / P2 45.3；剩 2 次 n=6478：P2 100%），最終形態 n=5772（P3 100%），破图后 n=4529（P1 59.7 / P2 40.3 = ww 60/40）；主力+护卫与 zh 一致；HQ 无差异' },
};

module.exports = {
  baseMapId: '6-5',
  maelstrom: {},
  extraComps: {},
  compRules: {
    '6-5': withKcnav({
      // zh idx -> ww pattern (mapspec zhIdx)
      A: [nf('A', 8, 1), nf('A', 2, 2), nf('A', 3, 3), nf('A', 4, 4), nf('A', 5, 5), nf('A', 6, 6), nf('A', 0, 7), fin('A', 1, 8), fin('A', 7, 9)],
      B: [nf('B', 0, 1), nf('B', 3, 2), nf('B', 2, 3), preOnly('B', 1, 4, 'KCNav 破图后 0 of 7988'), fin('B', 4, 5)],
      C: [nf('C', 0, 1), nf('C', 3, 2), nf('C', 4, 3), nf('C', 1, 4), nf('C', 5, 5), nf('C', 7, 6), fin('C', 2, 7), fin('C', 6, 8), fin('C', 8, 9)],
      D: [
        fwpNote('D', 0, 1, 'KCNav 破图后 単縦 19% / 前段 35%'),
        nf('D', 1, 2),
        { idx: 2, phases: ['final', 'post'], source: `${SRC_WW} Dマス パターン3 最終形態（KCNav：破图后亦出现 356 of 980）` },
      ],
      // E: zh lists 梯形 or 単横 per row, ww 梯形/単横 for every row; KCNav: P4 (idx 3) 梯形 only (= zh), the others both (= ww)
      E: [
        { ...preOnly('E', 0, 1, 'KCNav 破图后 0 of 240'), setFormations: [4, 5] },
        { ...nf('E', 1, 2), setFormations: [4, 5] },
        { ...nf('E', 2, 3), setFormations: [4, 5] },
        { ...nf('E', 3, 4), source: `${SRC_WW} Eマス パターン4（阵型按 zh 仅梯形：KCNav 629 of 629；ww 梯形/単横）` },
        { ...fin('E', 4, 5), setFormations: [4, 5] },
      ],
      F: [nf('F', 0, 1), nf('F', 1, 2), fin('F', 2, 3)],
      G: [nf('G', 0, 1), nf('G', 1, 2), fin('G', 2, 3)],
      H: [nf('H', 0, 1), nf('H', 1, 2), fin('H', 2, 3)],
      // I P1: zh 複縦/輪形 = KCNav before the clear (単縦 0 of 22310); ww's 単縦 appears only after the clear -> + 単縦, fwp pre weight 0
      I: [{ ...fwpNote('I', 1, 1, 'KCNav 前段 複縦/輪形（= zh，単縦 0 of 22310），破图后 単縦 46%（n=3012；ww 単縦/複縦/輪形）'), addFormations: [1] }, nf('I', 2, 2), fin('I', 0, 3)],
      J: [fwpNote('J', 0, 1, 'KCNav 破图后 単縦 40% / 前段 70%'), nf('J', 1, 2), fin('J', 2, 3)],
      M: [
        { idx: 0, phases: ['pre', 'post'], source: `${SRC_WW} Mマス パターン1 敵連合艦隊（空母棲姫+ヲ級fs；制空 209，対基地 215；ww クリア後 60%）` },
        { idx: 1, phases: ['pre', 'post'], source: `${SRC_WW} Mマス パターン2 敵連合艦隊（空母棲姫+ヲ級fs×2；制空 312 -> AS 468 / AS+ 936，対基地 318；ww クリア後 40%）` },
        { idx: 2, phases: ['final'], source: `${SRC_WW} Mマス パターン3 最終形態 敵連合艦隊（制空 312，対基地 318）` },
        // zh's base-air-raid table is parsed into node M (6-ship rows idx 3~5): they are lbas.raid comps, not boss comps
        ...[3, 4, 5].map((idx) => ({ idx, drop: true, source: `${RAID_SRC}（zh 页面中空袭表被解析进 M 点；作为 lbas.raid 编成使用）` })),
      ],
    }, KC),
  },
  resourceGains: {},
  poiCells: {},
  routeShipGroups: {},
  defs: [
    {
      id: '6-5', name: '6-5 KW环礁海域',
      // Boss P2 / P3 main fleet air 312 -> AS 468 / AS+ 936 (en; the escort carries no planes). vs LBAS 318 (recon planes join).
      targetAirAS: 468, targetAirASPlus: 936,
      losCn: 3,
      losReq: 50, // G (upper / centre routes); the lower route BFIJM needs 35 at J (optimizer per-route target)
      routeLosSaturation: { below: 35, atLeast: 50 }, // J >= 35, G >= 50. Wave 67: LoS < below / >= atLeast route alike (census sharing; verify_wave67_census.js)
      losTarget: 'route',
      isEO: true, hasPhases: true, gauge: { kills: 6, clearRank: null }, // 空母棲姫 sunk (ww 「撃沈でゲージ減少」)
      nodeOverrides: {
        G: { type: 'air_raid', heavyAirRaid: true },
        H: { type: 'air_raid', heavyAirRaid: true },
        J: { type: 'night_start' },
        K: { type: 'empty', isDeadEnd: true },
        L: { type: 'empty', isDeadEnd: true },
        M: { type: 'boss' },
      },
      // LBAS (design_lbas §4.5; mapspec 6-5 §LBAS): 2 sortie squadrons (ww 「出撃可能航空隊数：2」, en "up to 2 in sortie mode", zh
      // 「最多可以出击2队」; KCNav 3.8 waves per boss battle) + a 3rd World 6 base (設営隊) for air defence only. Distances: ww 半径
      // column (M 5 also ww header / LBAS section and zh; B 1 also ww LBAS note), independent of the start point (ww). J is a
      // night-start node (LBAS cannot act there, ww).
      // Base air raid (D17 / D23 / D24, "?"): from the 2nd kill until the gauge breaks (ww 「ゲージを2回削ると発生」「ゲージ破壊後は
      // 空襲無し」, en, zh). One roll per sortie on the move into the boss node: pre 0.6 "?" (raids on 3 of the 5 pre gauge levels),
      // final 1, post 0. Lower route (via F / J, BFIJM): ww 「下ルートは0～1回？」 -> midpoint policy, x 0.5 "?" (routeFactors; the
      // upper / centre routes keep ww's 「1出撃1回」). Raid comps = ww raid table P1 / P2 (pre, split unknown -> equal "?") and P3
      // (final form).
      lbas: {
        area: 6,
        sortieSquadrons: 2,
        maxBases: 3,
        distances: { A: 1, B: 1, C: 2, D: 3, E: 3, F: 2, G: 4, H: 4, I: 3, J: 4, K: 5, L: 5, M: 5 },
        raid: {
          phases: { pre: 0.6, final: 1, post: 0 },
          // Wave 33d (with gaugeLeft): no raid before the 2nd kill (6 / 5 kills left), one per sortie from then on (ww 「1回。…ゲージを
          // 2回削ると発生」, en "once getting the second kill on the boss", zh 「在海域血量减掉2格后，每次出击会…发生一次空袭」); mean of
          // the five pre levels = 0.6 = phases.pre. The lower-route factor below still applies.
          byGaugeLeft: { 2: 1, 3: 1, 4: 1, 5: 0, 6: 0 },
          trigger: 'bossMove',
          routeFactors: [{ anyVisited: ['F', 'J'], factor: 0.5, source: `${SRC_WW} 「下ルートは0～1回？」-> 区间中点 0.5 ?（上/中路线 1出撃1回）` }],
          comps: [
            { ships: [1615, 1615, 1592, 1577, 1577, 1577], formation: 3, formations: [3], weight: 1, phases: ['pre'], source: `${RAID_SRC} パターン1（ヲ級fs×2；制空 207，防空 AS 311 / AS+ 621）；前段 P1/P2 等权 ?` },
            { ships: [1586, 1615, 1592, 1577, 1577, 1577], formation: 3, formations: [3], weight: 1, phases: ['pre'], source: `${RAID_SRC} パターン2（空母棲姫+ヲ級fs；制空 210，防空 AS 315 / AS+ 630）；前段 P1/P2 等权 ?` },
            { ships: [1586, 1615, 1615, 1592, 1578, 1578], formation: 3, formations: [3], weight: 1, phases: ['final'], source: `${RAID_SRC} パターン3 最終形態（制空 313，防空 AS 470 / AS+ 939）` },
          ],
          source: `${SRC_WW} 基地航空隊（2回目の撃破から空襲、ゲージ破壊後は空襲無し、1出撃1回）；en / zh 同；D23：进入 Boss 时判定，前段 0.6 ?`,
        },
        dropWarningsWhenConfigured: ['6-5 未配置基地航空队（本图可派 2 队陆航 + 第 3 基地防空，Boss 半径 5），S 胜率偏保守；可用 --lbas 指定。'],
        raidWarnings: ['6-5 第 2 次击破起会发生基地空袭，即使基地为空也会消耗资源；未配置基地航空队或关闭空袭（--lbas-raid off）时未计入空袭损失。'],
        source: `${SRC_WW} 基地航空隊（出撃可能航空隊数2、半径列、空襲パターン表）；en World_6/6-5；zh 6-5`,
      },
      mapWarnings: [
        '6-5 未配置基地航空队（本图可派 2 队陆航 + 第 3 基地防空，Boss 半径 5），S 胜率偏保守；可用 --lbas 指定。',
        '6-5 第 2 次击破起会发生基地空袭，即使基地为空也会消耗资源；未配置基地航空队或关闭空袭（--lbas-raid off）时未计入空袭损失。',
        '6-5 Boss 为敌联合舰队（主力 6 + 护卫 6，第三警戒航行序列）；夜战对象（护卫/主力）规则与部分联合舰队补正为近似（?）。',
        '6-5 敌编成出现率、阶段与阵型按 KCNav（2024-12~2026-11，前段 / 最終形態 / 破图后分别统计）；前段默认为剩余 6~2 次的合并平均，道中与 Boss 编成随剩余击沉数明显变化（如 Boss 剩 6~4 次 P1 约 75%、剩 3 次约 55%、剩 2 次只有 P2），可用 --gauge-left N（剩余击沉数）按该次数的 KCNav 编成模拟；J 点索敌按 wiki 取 35 硬阈值（Cn3；KCNav 33~35 仅 9 场记录 5 M / 4 L，未采用）。',
        '6-5 基地空袭为近似模型（第 2 次击破起，前段每次出击 60%（?；指定 --gauge-left 时剩 6~5 次为 0、剩 4~2 次每次出击 1 次）、最終形態 100%，下路线（经 F/J）再 ×0.5（?），进入 Boss 时判定；地上击破与基地损伤按 wiki 近似）。',
      ],
      route,
    },
  ],
};
