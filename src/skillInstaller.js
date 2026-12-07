'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { resolveDefaultPlanPath, resolveDefaultSnapshotPath } = require('./planBridge');

const SKILL_NAME = 'brainoff';
const PKG_ROOT = path.resolve(__dirname, '..');
const SKILL_TEMPLATE_PATH = path.join(PKG_ROOT, 'SKILL.md');
// Wave 62: a file counts as managed only when the marker names THIS package (another package's marker = a foreign file)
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
  // Wave 62: both paths from the same resolvers the CLI uses (planBridge: KC_SNAPSHOT_PATH / KC_PLAN_PATH / POI_DATA_DIR,
  // legacy claude-bridge fallback), always absolute; the poi plugin passes its own data dir
  const snapshotPath = opts.poiDataDir
    ? path.join(path.resolve(opts.poiDataDir), 'brainoff', 'snapshot.json')
    : resolveDefaultSnapshotPath();
  const planPath = opts.poiDataDir
    ? path.join(path.resolve(opts.poiDataDir), 'brainoff', 'plan.json')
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

// expectedContent (optional): the content an install would write now; a managed file of the same version whose content
// differs (paths moved, POI data dir changed, hand edits) also needs an update (Wave 62: only the version was compared)
function inspectSkillTarget(filePath, expectedContent = null) {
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
    if (!m || m[1] !== pkg.name) {
      return {
        exists: true,
        managed: false,
        ...(m ? { managedBy: m[1] } : {}),
        installedVersion: null,
        currentVersion: pkg.version,
        needsUpdate: false,
      };
    }
    const installedVersion = m[2];
    const contentDiffers = expectedContent != null && text !== expectedContent;
    return {
      exists: true,
      managed: true,
      installedVersion,
      currentVersion: pkg.version,
      contentDiffers,
      needsUpdate: installedVersion !== pkg.version || contentDiffers,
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

function listSkillStatuses(homeDir = os.homedir(), opts = {}) {
  let expected = null;
  try { expected = renderSkillContent(opts); } catch (_) { /* template missing: version check only */ }
  return getAgentTargets(homeDir).map((t) => ({
    ...t,
    agentDetected: fs.existsSync(t.baseDir),
    ...inspectSkillTarget(t.filePath, expected),
  }));
}

function installSkillToPath(filePath, opts = {}) {
  const pkg = getPackageInfo();
  const content = renderSkillContent(opts);
  const info = inspectSkillTarget(filePath);
  let backedUpPath = null;

  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  // Wave 62: back up anything that would be lost -- a foreign / hand-written file, and also a managed file whose content
  // differs from what is written now (hand edits, older version); an identical managed file is simply rewritten
  let differs = false;
  if (info.exists) {
    try { differs = fs.readFileSync(filePath, 'utf8') !== content; } catch (_) { differs = true; }
  }
  if (info.exists && (!info.managed || differs) && !opts.noBackup) {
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
