'use strict';
// Wave 71: machine speed of the global optimizer, for the default wall budget.
//
// The default wall cap (50 s at --budget 6.5) was tuned on the reference machine (i9-13900K, 12 pool workers). A machine with
// a quarter of its speed got a quarter of the search in the same 50 s (live port, 42 maps, 4 E-cores + 6 workers: boss S
// -1.86pp on average, 23 maps significantly worse, 4-3 -21.9pp). measureThroughput() times a fixed CPU kernel; the optimizer
// then runs on a slowed run clock (makeRunClock { timeScale: k }) so every time share of the run -- census, template tier,
// Stage 3 deadline, Stage 4 reserve -- stretches by 1 / k in real time and the search amount stays that of the reference
// machine. Only the default cap is stretched (an explicit --max-wall / maxWallMs is a real-time limit) and never beyond the
// real-time safety cap.
//
// Wave 71b -- engine-independent: the first version timed real sorties (a fixed fleet on 2-2); its reference rate moved with
// every change of the engine's cost per sortie, so it needed a hand-edited constant after engine work. The kernel below does
// not call the simulator: it measures the machine only, so the reference machine keeps the default 50 s whatever the engine
// costs and other machines get their speed ratio of it. Checked against the optimizer itself (an identical no-cap 2-2 run, its
// wall time per configuration, i9-13900K with CPU affinity): ratio of the kernel / of the real run
//   all cores 6 workers 1.08 / 0.95, 4 P-cores + HT 6 workers 0.75 / 0.70, 2 P-cores + HT 6 workers 0.44 / 0.41,
//   in-thread 0.21 / 0.29, 4 E-cores 6 workers 0.39 / 0.26.
// Hence: at most KERNEL_JOBS jobs at once (the optimizer runs about as fast with 6 workers as with 12: its main thread is the
// bound; raw pool throughput exaggerated the worker count). The kernel is optimistic on slower machines -- big cores ~8%, E-cores
// ~50% -- and a stretch short of what the machine needs costs boss S (4 E-cores, 5-2: k 0.34 instead of ~0.26 -> -1.9pp),
// while a longer one only costs time: SLOW_BIAS 0.6 (4 E-cores: 5-2 at k 0.30 still -1.9pp, at k 0.25 equal to the reference
// machine; big-core machines then run up to ~1.5x longer than strictly needed, inside the safety cap).
// verify_wave71_speed.js pins the kernel's checksum: editing the kernel means re-measuring REF_OPS_PER_MS on the reference
// machine; engine changes need nothing.

// Reference rate (kernel iterations per ms of wall time): i9-13900K, a fresh pool of 12 workers (as in every run): 1895..2160
// over 4 processes x 5 sequential pools (no drift within a process), with a browser, chat and poi open.
const REF_OPS_PER_MS = 2050;
// k = 1 from REF_FREE x the reference up (reference-machine noise, sustained-load turbo limits); below it k = ratio x SLOW_BIAS
const REF_FREE = 0.75;
const SLOW_BIAS = 0.6;
const KERNEL_JOBS = 6;
const KERNEL_ITERS = 18000; // iterations per job (~100 ms per job on the reference machine)
const CALIB_ROUNDS = 3;

// The frozen kernel. Do not change it without re-measuring REF_OPS_PER_MS (and updating the checksum pin).
function benchKernel(iters, seed) {
  let s = (seed >>> 0) || 1;
  const rnd = () => { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s / 4294967296; };
  let acc = 0;
  for (let it = 0; it < iters; it++) {
    const units = [];
    for (let i = 0; i < 12; i++) units.push({ hp: 20 + Math.floor(rnd() * 80), fp: 10 + rnd() * 90, ar: 5 + rnd() * 60, ev: rnd() * 0.3, side: i < 6 ? 0 : 1 });
    for (let r = 0; r < 3; r++) {
      const order = units.filter((u) => u.hp > 0).sort((a, b) => b.fp - a.fp);
      for (const a of order) {
        if (a.hp <= 0) continue;
        const foes = units.filter((u) => u.side !== a.side && u.hp > 0);
        if (!foes.length) break;
        const t = foes[Math.floor(rnd() * foes.length)];
        if (rnd() < t.ev) continue;
        const pow = Math.sqrt(a.fp) * 10 + a.fp * 0.5;
        const dmg = Math.floor((pow - t.ar * (0.7 + rnd() * 0.6)) * (rnd() < 0.12 ? 1.5 : 1));
        t.hp -= dmg > 0 ? dmg : Math.floor(t.hp * 0.06 + rnd() * t.hp * 0.08);
      }
    }
    const left = new Map();
    for (const u of units) left.set(u.side, (left.get(u.side) || 0) + Math.max(0, u.hp));
    acc = (Math.imul(acc, 31) + (left.get(0) | 0) * 7 + (left.get(1) | 0)) >>> 0;
  }
  return acc;
}

// Kernel iterations per ms of wall time on `mcPool` (null = in-thread): batches of KERNEL_JOBS jobs (on the pool they run
// side by side, at most one per worker); one untimed warm-up batch, then the fastest of CALIB_ROUNDS timed batches (the
// fastest batch measures the machine, not other programs' bursts). nowFn: the wall clock (Date.now).
function measureThroughput(mcPool, nowFn = Date.now) {
  const batch = (round) => {
    const jobs = Array.from({ length: KERNEL_JOBS }, (_, i) => ({ type: 'bench', iters: KERNEL_ITERS, seed: 1 + round * 1000 + i }));
    if (mcPool) mcPool.runBatch(jobs);
    else for (const j of jobs) benchKernel(j.iters, j.seed);
  };
  const t0 = nowFn();
  batch(0);
  const warmMs = nowFn() - t0;
  let best = Infinity;
  for (let r = 1; r <= CALIB_ROUNDS; r++) {
    const t = nowFn();
    batch(r);
    best = Math.min(best, Math.max(1, nowFn() - t));
  }
  return { opsPerMs: (KERNEL_JOBS * KERNEL_ITERS) / best, workers: mcPool ? mcPool.size : 0, calibMs: nowFn() - t0, warmMs };
}

// k of the run clock for a measured rate (1 = unchanged)
function speedFactor(opsPerMs) {
  const ratio = opsPerMs / REF_OPS_PER_MS;
  return { ratio, k: ratio >= REF_FREE ? 1 : Math.max(0.01, ratio * SLOW_BIAS) };
}

module.exports = { REF_OPS_PER_MS, REF_FREE, SLOW_BIAS, KERNEL_JOBS, KERNEL_ITERS, CALIB_ROUNDS, benchKernel, measureThroughput, speedFactor };
