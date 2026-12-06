'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { resolvePoiDataDir, resolveDefaultPlanPath } = require('./planBridge');

const SKILL_NAME = 'brainoff';
const PKG_ROOT = path.resolve(__dirname, '..');
const SKILL_TEMPLATE_PATH = path.join(PKG_ROOT, 'SKILL.md');
const MANAGED_RE = /<!--\s*managed-by:\s*([^@\s]+)@([^\s]+)\s*-->/;

function toSlash(p) {
  return String(p || '').replace(/\\/g, '/');
}

function getPackageInfo() {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'package.json'), 'utf8'));
    return {
      name: String(raw.name || 'poi-plugin-brainoff'),
      version: String(raw.version || '0.0.0'),
    };
  } catch (_) {
    return { name: 'poi-plugin-brainoff', version: '0.0.0' };
  }
}

function getAgentTargets(homeDir = os.homedir()) {
  return [
    {
      id: 'claude',
      label: 'Claude Code',
      baseDir: path.join(homeDir, '.claude'),
      filePath: path.join(homeDir, '.claude', 'skills', SKILL_NAME, 'SKILL.md'),
    },
    {
      id: 'gemini',
      label: 'Antigravity / Gemini',
      baseDir: path.join(homeDir, '.gemini'),
      filePath: path.join(homeDir, '.gemini', 'config', 'skills', SKILL_NAME, 'SKILL.md'),
    },
    {
      id: 'codex',
      label: 'Codex CLI',
      baseDir: path.join(homeDir, '.codex'),
      filePath: path.join(homeDir, '.codex', 'skills', SKILL_NAME, 'SKILL.md'),
    },
  ];
}

function renderSkillContent(opts = {}) {
  if (!fs.existsSync(SKILL_TEMPLATE_PATH)) {
    throw new Error(`找不到 Skill 模板文件: ${SKILL_TEMPLATE_PATH}`);
  }
  const pkg = getPackageInfo();
  const poiDir = opts.poiDataDir || resolvePoiDataDir();
  const snapshotPath = path.join(poiDir, 'brainoff', 'snapshot.json');
  const planPath = opts.poiDataDir
    ? path.join(opts.poiDataDir, 'brainoff', 'plan.json')
    : resolveDefaultPlanPath();
  const cliPath = path.join(PKG_ROOT, 'src', 'cli.js');
  const serverPath = path.join(PKG_ROOT, 'src', 'server.js');

  const tpl = fs.readFileSync(SKILL_TEMPLATE_PATH, 'utf8');
  return tpl
    .replace(/\{\{PKG_NAME\}\}/g, pkg.name)
    .replace(/\{\{PKG_VERSION\}\}/g, pkg.version)
    .replace(/\{\{PKG_ROOT\}\}/g, toSlash(PKG_ROOT))
    .replace(/\{\{CLI_PATH\}\}/g, toSlash(cliPath))
    .replace(/\{\{SERVER_PATH\}\}/g, toSlash(serverPath))
    .replace(/\{\{SNAPSHOT_PATH\}\}/g, toSlash(snapshotPath))
    .replace(/\{\{PLAN_PATH\}\}/g, toSlash(planPath));
}

function inspectSkillTarget(filePath) {
  const pkg = getPackageInfo();
  if (!fs.existsSync(filePath)) {
    return {
      exists: false,
      managed: false,
      installedVersion: null,
      currentVersion: pkg.version,
      needsUpdate: false,
    };
  }
  try {
    const text = fs.readFileSync(filePath, 'utf8');
    const m = MANAGED_RE.exec(text.slice(0, 1200));
    if (!m) {
      return {
        exists: true,
        managed: false,
        installedVersion: null,
        currentVersion: pkg.version,
        needsUpdate: false,
      };
    }
    const installedVersion = m[2];
    return {
      exists: true,
      managed: true,
      installedVersion,
      currentVersion: pkg.version,
      needsUpdate: installedVersion !== pkg.version,
    };
  } catch (_) {
    return {
      exists: true,
      managed: false,
      installedVersion: null,
      currentVersion: pkg.version,
      needsUpdate: false,
    };
  }
}

function listSkillStatuses(homeDir = os.homedir()) {
  return getAgentTargets(homeDir).map((t) => ({
    ...t,
    agentDetected: fs.existsSync(t.baseDir),
    ...inspectSkillTarget(t.filePath),
  }));
}

function installSkillToPath(filePath, opts = {}) {
  const pkg = getPackageInfo();
  const content = renderSkillContent(opts);
  const info = inspectSkillTarget(filePath);
  let backedUpPath = null;

  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  if (info.exists && !info.managed && !opts.noBackup) {
    backedUpPath = `${filePath}.bak`;
    fs.copyFileSync(filePath, backedUpPath);
  }
  const tmp = `${filePath}.tmp`;
  try {
    fs.writeFileSync(tmp, content, 'utf8');
    fs.renameSync(tmp, filePath);
  } catch (_) {
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch (__) {}
    fs.writeFileSync(filePath, content, 'utf8');
  }
  return {
    filePath,
    version: pkg.version,
    backedUpPath,
  };
}

function installSkillForAgent(agentId, opts = {}) {
  const targets = getAgentTargets(opts.homeDir);
  const found = targets.find((t) => t.id === agentId);
  if (!found) {
    throw new Error(`未知目标代理 "${agentId}" (支持: ${targets.map((t) => t.id).join(', ')})`);
  }
  return {
    ...found,
    ...installSkillToPath(found.filePath, opts),
  };
}

module.exports = {
  SKILL_NAME,
  PKG_ROOT,
  SKILL_TEMPLATE_PATH,
  getPackageInfo,
  getAgentTargets,
  renderSkillContent,
  inspectSkillTarget,
  listSkillStatuses,
  installSkillToPath,
  installSkillForAgent,
};
