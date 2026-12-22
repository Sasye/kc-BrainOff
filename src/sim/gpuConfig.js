'use strict';

// Persistent GPU / native kernel acceleration configuration & hardware inspection for Web UI / server.
// Config file defaults to <poi>/brainoff/gpu-config.json (isolated next to KC_SNAPSHOT_PATH in tests, or KC_GPU_CONFIG_PATH).
const fs = require('fs');
const os = require('os');
const path = require('path');
const { resolvePoiDataDir } = require('../planBridge');

const VALID_QUALIFY = new Set(['all', 'igpu', 'none']);
const VALID_QUAL_MODE = new Set(['auto', 'cached-only', 'rerun']);

const DEFAULT_GPU_CONFIG = Object.freeze({
  backend: 'auto',
  allowIntegrated: false,
  threads: null,
  fallback: true,
  qualify: 'all',
  qualMode: 'auto',
  timeoutBaseMs: null,
  timeoutPerSortieUs: null,
  exclude: [],
});

function resolveGpuConfigPath(env = process.env) {
  if (env.KC_GPU_CONFIG_PATH) return path.resolve(env.KC_GPU_CONFIG_PATH);
  if (env.KC_SNAPSHOT_PATH) {
    return path.join(path.dirname(path.resolve(env.KC_SNAPSHOT_PATH)), 'gpu-config.json');
  }
  return path.join(path.resolve(resolvePoiDataDir()), 'brainoff', 'gpu-config.json');
}

function parseEnvDefaults(env = process.env) {
  const cfg = { ...DEFAULT_GPU_CONFIG, exclude: [] };
  if (env.KCSIM_BACKEND && typeof env.KCSIM_BACKEND === 'string' && env.KCSIM_BACKEND.trim()) {
    cfg.backend = env.KCSIM_BACKEND.trim();
  }
  if (env.KCSIM_ALLOW_INTEGRATED === '1') cfg.allowIntegrated = true;
  if (env.KCSIM_THREADS != null && String(env.KCSIM_THREADS).trim() !== '') {
    const t = Number(env.KCSIM_THREADS);
    if (Number.isInteger(t) && t >= 1 && t <= 256) cfg.threads = t;
  }
  if (env.KCSIM_FALLBACK === '0' || env.KCSIM_FALLBACK === 'false') cfg.fallback = false;
  if (env.KCSIM_QUALIFY && VALID_QUALIFY.has(env.KCSIM_QUALIFY)) cfg.qualify = env.KCSIM_QUALIFY;
  if (env.KCSIM_QUAL_MODE && VALID_QUAL_MODE.has(env.KCSIM_QUAL_MODE)) cfg.qualMode = env.KCSIM_QUAL_MODE;
  if (env.KCSIM_TIMEOUT_BASE_MS != null && String(env.KCSIM_TIMEOUT_BASE_MS).trim() !== '') {
    const v = Number(env.KCSIM_TIMEOUT_BASE_MS);
    if (Number.isFinite(v) && v >= 0 && v <= 86400000) cfg.timeoutBaseMs = v;
  }
  if (env.KCSIM_TIMEOUT_PER_SORTIE_US != null && String(env.KCSIM_TIMEOUT_PER_SORTIE_US).trim() !== '') {
    const v = Number(env.KCSIM_TIMEOUT_PER_SORTIE_US);
    if (Number.isFinite(v) && v >= 0 && v <= 1000000) cfg.timeoutPerSortieUs = v;
  }
  if (env.KCSIM_EXCLUDE && typeof env.KCSIM_EXCLUDE === 'string') {
    cfg.exclude = env.KCSIM_EXCLUDE.split(',').map((s) => s.trim()).filter(Boolean).slice(0, 16);
  }
  return cfg;
}

function validateGpuConfig(raw, base = DEFAULT_GPU_CONFIG) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: '配置必须为 JSON 对象' };
  }
  const out = {
    backend: base.backend,
    allowIntegrated: base.allowIntegrated,
    threads: base.threads,
    fallback: base.fallback,
    qualify: base.qualify,
    qualMode: base.qualMode,
    timeoutBaseMs: base.timeoutBaseMs,
    timeoutPerSortieUs: base.timeoutPerSortieUs,
    exclude: Array.isArray(base.exclude) ? base.exclude.slice() : [],
  };

  if (raw.backend !== undefined) {
    if (typeof raw.backend !== 'string') return { ok: false, error: 'backend 必须为字符串' };
    const b = raw.backend.trim();
    if (!b || b.length > 200 || /[\r\n\0]/.test(b)) return { ok: false, error: 'backend 格式无效' };
    const okSpec = b === 'auto' || b === 'cpu' || b === 'cuda' || /^(?:cuda:\d+|cpu:\d+|cl:.+)$/i.test(b);
    if (!okSpec) return { ok: false, error: `不支持的后端写法: ${b}（可选 auto / cpu / cuda / cuda:N / cl:设备名）` };
    out.backend = b;
  }

  if (raw.allowIntegrated !== undefined) {
    if (typeof raw.allowIntegrated !== 'boolean') return { ok: false, error: 'allowIntegrated 必须为布尔值' };
    out.allowIntegrated = raw.allowIntegrated;
  }

  if (raw.threads !== undefined) {
    if (raw.threads === null || raw.threads === '') {
      out.threads = null;
    } else {
      const t = typeof raw.threads === 'number' ? raw.threads : Number(String(raw.threads).trim());
      if (!Number.isInteger(t) || t < 1 || t > 256) return { ok: false, error: 'threads 必须为 1~256 的整数或留空（自动）' };
      out.threads = t;
    }
  }

  if (raw.fallback !== undefined) {
    if (typeof raw.fallback !== 'boolean') return { ok: false, error: 'fallback 必须为布尔值' };
    out.fallback = raw.fallback;
  }

  if (raw.qualify !== undefined) {
    if (typeof raw.qualify !== 'string' || !VALID_QUALIFY.has(raw.qualify)) {
      return { ok: false, error: `qualify 只能是 all / igpu / none（收到 ${String(raw.qualify)}）` };
    }
    out.qualify = raw.qualify;
  }

  if (raw.qualMode !== undefined) {
    if (typeof raw.qualMode !== 'string' || !VALID_QUAL_MODE.has(raw.qualMode)) {
      return { ok: false, error: `qualMode 只能是 auto / cached-only / rerun（收到 ${String(raw.qualMode)}）` };
    }
    out.qualMode = raw.qualMode;
  }

  if (raw.timeoutBaseMs !== undefined) {
    if (raw.timeoutBaseMs === null || raw.timeoutBaseMs === '') {
      out.timeoutBaseMs = null;
    } else {
      const v = typeof raw.timeoutBaseMs === 'number' ? raw.timeoutBaseMs : Number(String(raw.timeoutBaseMs).trim());
      if (!Number.isFinite(v) || v < 0 || v > 86400000) return { ok: false, error: 'timeoutBaseMs 必须为 0~86400000 的数字或留空' };
      out.timeoutBaseMs = Math.round(v);
    }
  }

  if (raw.timeoutPerSortieUs !== undefined) {
    if (raw.timeoutPerSortieUs === null || raw.timeoutPerSortieUs === '') {
      out.timeoutPerSortieUs = null;
    } else {
      const v = typeof raw.timeoutPerSortieUs === 'number' ? raw.timeoutPerSortieUs : Number(String(raw.timeoutPerSortieUs).trim());
      if (!Number.isFinite(v) || v < 0 || v > 1000000) return { ok: false, error: 'timeoutPerSortieUs 必须为 0~1000000 的数字或留空' };
      out.timeoutPerSortieUs = Math.round(v);
    }
  }

  if (raw.exclude !== undefined) {
    let list;
    if (raw.exclude === null || raw.exclude === '') {
      list = [];
    } else if (typeof raw.exclude === 'string') {
      list = raw.exclude.split(/[,，]+/).map((s) => s.trim()).filter(Boolean);
    } else if (Array.isArray(raw.exclude)) {
      if (!raw.exclude.every((x) => typeof x === 'string')) return { ok: false, error: 'exclude 数组元素必须为字符串' };
      list = raw.exclude.map((s) => s.trim()).filter(Boolean);
    } else {
      return { ok: false, error: 'exclude 必须为字符串或字符串数组' };
    }
    if (list.some((s) => /[\r\n\0]/.test(s) || s.length > 120)) return { ok: false, error: 'exclude 包含无效字符或过长项' };
    out.exclude = [...new Set(list)].slice(0, 16);
  }

  return { ok: true, config: out };
}

function configSignature(cfg) {
  return JSON.stringify({
    backend: cfg.backend,
    allowIntegrated: !!cfg.allowIntegrated,
    threads: cfg.threads ?? null,
    fallback: cfg.fallback !== false,
    qualify: cfg.qualify || 'all',
    qualMode: cfg.qualMode || 'auto',
    timeoutBaseMs: cfg.timeoutBaseMs ?? null,
    timeoutPerSortieUs: cfg.timeoutPerSortieUs ?? null,
    exclude: Array.isArray(cfg.exclude) ? cfg.exclude : [],
  });
}

function loadGpuConfig(env = process.env) {
  const filePath = resolveGpuConfigPath(env);
  const envBase = parseEnvDefaults(env);
  try {
    if (fs.existsSync(filePath)) {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      const v = validateGpuConfig(parsed, envBase);
      if (v.ok) return { config: v.config, filePath, persisted: true };
    }
  } catch (_) {
    // Corrupt/unreadable file falls back gracefully to env/defaults
  }
  return { config: envBase, filePath, persisted: false };
}

function saveGpuConfig(rawConfig, env = process.env) {
  const cur = loadGpuConfig(env);
  const v = validateGpuConfig(rawConfig, cur.config);
  if (!v.ok) return v;
  const filePath = resolveGpuConfigPath(env);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const payload = JSON.stringify({ version: 1, ...v.config, updatedAt: new Date().toISOString() }, null, 2);
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  try {
    fs.writeFileSync(tmp, payload, 'utf8');
    fs.renameSync(tmp, filePath);
  } catch (_) {
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch (__) {}
    fs.writeFileSync(filePath, payload, 'utf8');
  }
  return { ok: true, config: v.config, filePath, persisted: true };
}

function resetGpuConfig(env = process.env) {
  const filePath = resolveGpuConfigPath(env);
  try { if (fs.existsSync(filePath)) fs.unlinkSync(filePath); } catch (_) {}
  return { ok: true, config: { ...DEFAULT_GPU_CONFIG, exclude: [] }, filePath, persisted: false };
}

function applyGpuConfigToEnv(cfg, baseEnv = process.env) {
  const env = { ...baseEnv };
  env.KCSIM_BACKEND = cfg.backend || 'auto';
  env.KCSIM_ALLOW_INTEGRATED = cfg.allowIntegrated ? '1' : '0';
  if (cfg.threads != null) env.KCSIM_THREADS = String(cfg.threads);
  else delete env.KCSIM_THREADS;
  env.KCSIM_FALLBACK = cfg.fallback === false ? '0' : '1';
  env.KCSIM_QUALIFY = cfg.qualify || 'all';
  env.KCSIM_QUAL_MODE = cfg.qualMode || 'auto';
  if (cfg.timeoutBaseMs != null) env.KCSIM_TIMEOUT_BASE_MS = String(cfg.timeoutBaseMs);
  else delete env.KCSIM_TIMEOUT_BASE_MS;
  if (cfg.timeoutPerSortieUs != null) env.KCSIM_TIMEOUT_PER_SORTIE_US = String(cfg.timeoutPerSortieUs);
  else delete env.KCSIM_TIMEOUT_PER_SORTIE_US;
  if (Array.isArray(cfg.exclude) && cfg.exclude.length) env.KCSIM_EXCLUDE = cfg.exclude.join(',');
  else delete env.KCSIM_EXCLUDE;
  return env;
}

function resolveQualCacheFile(layout, env = process.env) {
  if (env.KCSIM_QUAL_CACHE) return path.resolve(env.KCSIM_QUAL_CACHE);
  if (layout && layout.defaultCacheDir) return path.join(path.dirname(layout.defaultCacheDir), 'igpu_qual.json');
  return null;
}

function clearQualCache(env = process.env) {
  const KS = require('./kernelSim');
  const { native } = KS.load();
  const cacheFile = resolveQualCacheFile(native.layout(), env);
  if (!cacheFile) return { ok: false, error: '无法确定核对缓存路径' };
  let removed = false;
  if (fs.existsSync(cacheFile)) {
    fs.unlinkSync(cacheFile);
    removed = true;
  }
  return { ok: true, file: cacheFile, removed };
}

function detectVendor(text) {
  const s = String(text || '').toLowerCase();
  if (/\bintel\b|iris|uhd|arc\b|core\(tm\)|xeon|pentium|celeron/.test(s)) return 'intel';
  if (/\bamd\b|ryzen|radeon|epyc|athlon|threadripper|\bati\b|advanced micro/.test(s)) return 'amd';
  if (/nvidia|geforce|\brtx\b|\bgtx\b|quadro|tesla|cuda/.test(s)) return 'nvidia';
  return 'other';
}

function predictBackend(devices, cfg, layout, cpuVendor = 'other') {
  const backend = cfg.backend || 'auto';
  const defThreads = (layout && layout.defaultThreads) || 4;
  const effThreads = cfg.threads != null ? cfg.threads : defThreads;
  const ex = (cfg.exclude || []).map((s) => String(s).toLowerCase()).filter(Boolean);
  if (backend === 'cpu' || /^cpu:\d+$/i.test(backend)) {
    const m = /^cpu:(\d+)$/i.exec(backend);
    const th = m ? Number(m[1]) : effThreads;
    return { backend: `cpu:${th}`, kind: 'cpu', name: `CPU ${th}T`, threads: th, gpu: false, integrated: false, vendor: cpuVendor };
  }
  if (backend !== 'auto') {
    const low = backend.toLowerCase();
    const exact = devices.find((d) => String(d.backend).toLowerCase() === low)
      || devices.find((d) => low.startsWith('cl:') && d.kind === 'cl' && String(d.name).toLowerCase().includes(low.slice(3)))
      || devices.find((d) => low === 'cuda' && d.kind === 'cuda');
    if (exact) return { backend: exact.backend, kind: exact.kind, name: exact.name, threads: exact.kind === 'cpu' ? effThreads : 0, gpu: !!exact.gpu, integrated: !!exact.integrated, vendor: exact.vendor || (exact.gpu ? detectVendor(exact.name) : cpuVendor) };
    const isCpu = low.startsWith('cpu');
    return { backend, kind: low.startsWith('cuda') ? 'cuda' : low.startsWith('cl:') ? 'cl' : 'cpu', name: backend, threads: 0, gpu: !isCpu, integrated: false, vendor: isCpu ? cpuVendor : detectVendor(backend) };
  }
  for (const d of devices) {
    if (!d.auto) continue;
    if (ex.some((x) => String(d.backend).toLowerCase().includes(x) || String(d.name).toLowerCase().includes(x))) continue;
    if (d.kind === 'cl' && d.integrated && !cfg.allowIntegrated) continue;
    if (d.gpu && d.qualStatus === 'failed' && cfg.qualify !== 'none' && cfg.qualMode !== 'rerun') continue;
    if (d.kind === 'cpu') {
      return { backend: `cpu:${effThreads}`, kind: 'cpu', name: `CPU ${effThreads}T`, threads: effThreads, gpu: false, integrated: false, vendor: cpuVendor };
    }
    return { backend: d.backend, kind: d.kind, name: d.name, threads: 0, gpu: !!d.gpu, integrated: !!d.integrated, vendor: d.vendor || detectVendor(d.name) };
  }
  return { backend: `cpu:${effThreads}`, kind: 'cpu', name: `CPU ${effThreads}T`, threads: effThreads, gpu: false, integrated: false, vendor: cpuVendor };
}

function inspectGpuStatus({ lastEngine = null, lastEngineSig = null, qualBuildState = null, env = process.env } = {}) {
  const KS = require('./kernelSim');
  const loadedCfg = loadGpuConfig(env);
  const cfg = loadedCfg.config;
  const curSig = configSignature(cfg);
  const cpus = os.cpus() || [];
  const logicalCpus = cpus.length || 1;
  const cpuModel = cpus[0] && cpus[0].model ? String(cpus[0].model).trim() : '';
  const cpuVendor = detectVendor(cpuModel);
  const base = {
    available: false,
    error: null,
    platform: process.platform,
    arch: process.arch,
    logicalCpus,
    cpuModel,
    cpuVendor,
    kernelSha: null,
    layout: null,
    devices: [],
    config: cfg,
    defaults: { ...DEFAULT_GPU_CONFIG, exclude: [] },
    configPersisted: loadedCfg.persisted,
    qualSet: { ok: false, why: '', batches: 0, sorties: 0, building: !!(qualBuildState && qualBuildState.building), lastError: (qualBuildState && qualBuildState.lastError) || null },
    qualCacheEntries: 0,
    predicted: null,
    lastEngine: lastEngine ? { ...lastEngine, stale: lastEngineSig != null && lastEngineSig !== curSig } : null,
  };

  let native, QS;
  try {
    ({ native } = KS.load());
    QS = require(path.join(KS.KCSIM_DIR, 'js', 'qualset.js'));
  } catch (e) {
    base.error = (e && e.message) || String(e);
    return base;
  }

  const layout = native.layout();
  const fullKernelSha = native.kernelSha(native.KERNEL_SRC);
  const rawDevices = native.devices() || [];
  const qFile = QS.qualSetFile(env.KCSIM_QUAL_DIR || undefined);
  let qCheck = { ok: false, why: '无法读取核对集' };
  try { qCheck = QS.checkQualSet(qFile); } catch (e) { qCheck = { ok: false, why: (e && e.message) || String(e) }; }

  const cacheFile = resolveQualCacheFile(layout, env);
  let cacheEntries = {};
  let cacheReadable = false;
  if (cacheFile) {
    try {
      if (fs.existsSync(cacheFile)) {
        const j = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
        if (j && j.version === 1 && j.entries && typeof j.entries === 'object') {
          cacheEntries = j.entries;
          cacheReadable = true;
        }
      } else {
        cacheReadable = true;
      }
    } catch (_) {
      cacheReadable = false;
    }
  }

  let qPlan = null;
  let normO = null;
  if (qCheck.ok && native._test && typeof native._test.qualKey === 'function') {
    try {
      const qLoaded = native.loadQualSet(qFile);
      qPlan = { q: qLoaded, kernelSha: fullKernelSha, stale: false };
      normO = { cudaImage: native.CUDA_IMAGE, kernelSrc: native.KERNEL_SRC };
    } catch (_) {
      qPlan = null;
    }
  }

  const cacheValues = Object.values(cacheEntries);
  const annotatedDevices = rawDevices.map((d) => {
    if (!d.gpu) {
      return { ...d, vendor: cpuVendor, qualStatus: 'na', qualDate: null, qualMs: null, qualWhy: '' };
    }
    let hit = null;
    if (qPlan && normO && native._test && typeof native._test.qualKey === 'function') {
      try {
        const k = native._test.qualKey(d, normO, qPlan);
        if (cacheEntries[k]) hit = cacheEntries[k];
      } catch (_) {}
    }
    if (!hit && cacheValues.length) {
      hit = cacheValues.find((e) => e && e.device === d.name && (e.devId || '') === (d.devId || '') && e.driver === d.driver && e.kernelSha === fullKernelSha) || null;
    }
    const qualStatus = hit ? (hit.result === 'pass' ? 'passed' : 'failed') : 'untested';
    return {
      ...d,
      vendor: detectVendor(`${d.name || ''} ${d.platform || ''}`),
      qualStatus,
      qualDate: hit && hit.date ? hit.date : null,
      qualMs: hit && hit.ms != null ? hit.ms : null,
      qualWhy: hit && hit.why ? hit.why : '',
    };
  });

  base.available = true;
  base.kernelSha = fullKernelSha.slice(0, 16);
  base.layout = {
    defaultThreads: layout.defaultThreads,
    defaultOutBytes: layout.defaultOutBytes,
    maxLoad: layout.maxLoad,
  };
  base.devices = annotatedDevices;
  base.qualSet = {
    ok: !!qCheck.ok,
    why: qCheck.why || '',
    batches: qCheck.batches || 0,
    sorties: qCheck.sorties || 0,
    building: !!(qualBuildState && qualBuildState.building),
    lastBuild: (qualBuildState && qualBuildState.lastBuild) || null,
    lastError: (qualBuildState && qualBuildState.lastError) || null,
  };
  base.qualCacheEntries = Object.keys(cacheEntries).length;
  base.qualCacheReadable = cacheReadable;
  base.predicted = predictBackend(annotatedDevices, cfg, layout, cpuVendor);
  return base;
}

module.exports = {
  DEFAULT_GPU_CONFIG,
  resolveGpuConfigPath,
  validateGpuConfig,
  configSignature,
  loadGpuConfig,
  saveGpuConfig,
  resetGpuConfig,
  applyGpuConfigToEnv,
  clearQualCache,
  inspectGpuStatus,
};
