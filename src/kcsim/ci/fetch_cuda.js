'use strict';
// CI 用：从 NVIDIA 官方的 redist 目录下载 CUDA 编译 kcsim 所需的最小组件，校验 sha256，解压拼成 build.cmd 能用的 CUDA 目录。
//   node kcsim\ci\fetch_cuda.js [--out <目录>] [--cache <目录>] [--version X.Y.Z] [--list]
//     --version 缺省 = redist 目录里最新的版本。不固定版本（2026-12-22 用户定）：原来固定的 13.3.1 遇上 GitHub 新装的 MSVC 14.52 就编不过（它的标准库要 CUDA 13.4 以上）。
//               用哪一版 nvcc 编不影响结果的正确性：每台机器打开显卡后端时都先与 CPU 逐位核对，不同就换下一个后端
//     --out     拼好的 CUDA 目录（缺省 kcsim\out\cuda-<版本>）；完成后打印 CUDA_PATH / KCSIM_NVCC，GitHub Actions 下另写进 $GITHUB_ENV
//     --cache   下载的压缩包放这里（缺省 <out>\..\cuda-dl-<版本>）；已有且 sha256 对得上的就不重下
//     --list    只打印会用哪一版、哪几个包，不下载
// 只用 node 自带的模块；解压用 Windows 自带的 tar.exe（bsdtar，Windows 10 起自带，能解 zip），没有时退回 PowerShell 的 Expand-Archive。
// 任何一步失败（下载、sha256 / 大小不符、解压、拼好后找不到 bin\nvcc.exe）都以退出码 1 结束。
const fs = require('fs');
const path = require('path');
const https = require('https');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const BASE = 'https://developer.download.nvidia.com/compute/cuda/redist/';
const COMPONENTS = ['cuda_nvcc', 'libnvvm', 'cuda_crt', 'cuda_cudart'];   // 开发机实测编 fatbin 只要这 4 个（不要 nvrtc）
const PLATFORM = 'windows-x86_64';

function die(msg) { console.error('[fetch_cuda] 错误: ' + msg); process.exit(1); }
function arg(name, def) { const i = process.argv.indexOf(name); return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : def; }

const KCSIM = path.resolve(__dirname, '..');

function get(url, dest, redirects = 5) {
  return new Promise((resolve, reject) => {
    https.get(url, { headers: { 'User-Agent': 'kcsim-ci-fetch' } }, (res) => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location && redirects > 0) {
        res.resume(); return resolve(get(new URL(res.headers.location, url).toString(), dest, redirects - 1));
      }
      if (res.statusCode !== 200) { res.resume(); return reject(new Error(`${url} 返回 HTTP ${res.statusCode}`)); }
      if (!dest) { const chunks = []; res.on('data', (c) => chunks.push(c)); res.on('end', () => resolve(Buffer.concat(chunks))); res.on('error', reject); return; }
      const tmp = dest + '.part'; const f = fs.createWriteStream(tmp);
      res.pipe(f); f.on('finish', () => f.close(() => { fs.renameSync(tmp, dest); resolve(dest); })); f.on('error', reject); res.on('error', reject);
    }).on('error', reject);
  });
}
// CI 上偶尔断线：最多试 3 次
async function getRetry(url, dest) {
  for (let i = 1; ; i++) {
    try { return await get(url, dest); } catch (e) { if (i >= 3) throw e; console.warn(`[fetch_cuda] ${e.message}，重试`); await new Promise((r) => setTimeout(r, 2000 * i)); }
  }
}
// redist 目录页列着每个版本的 redistrib_<版本>.json：取版本号最大的
async function latestVersion() {
  const all = [...(await getRetry(BASE)).toString('utf8').matchAll(/redistrib_(\d+(?:\.\d+)+)\.json/g)].map((m) => m[1].split('.').map(Number));
  if (!all.length) die(`${BASE} 的目录页里没有 redistrib_<版本>.json`);
  all.sort((a, b) => { for (let i = 0; i < Math.max(a.length, b.length); i++) { const d = (a[i] || 0) - (b[i] || 0); if (d) return d; } return 0; });
  return all[all.length - 1].join('.');
}
const sha256File = (p) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');

function extract(zip, dir) {
  fs.mkdirSync(dir, { recursive: true });
  const tar = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
  try { execFileSync(fs.existsSync(tar) ? tar : 'tar', ['-xf', zip, '-C', dir], { stdio: 'inherit' }); return; } catch (e) { console.warn('[fetch_cuda] tar 解压失败，改用 PowerShell Expand-Archive: ' + e.message); }
  execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', `Expand-Archive -LiteralPath '${zip.replace(/'/g, "''")}' -DestinationPath '${dir.replace(/'/g, "''")}' -Force`], { stdio: 'inherit' });
}
function mergeInto(src, dst) {   // 把 src 下的内容合并进 dst（同名文件覆盖；各组件之间本来就不重叠，只有 LICENSE 之类会撞名）
  for (const e of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, e.name), d = path.join(dst, e.name);
    if (e.isDirectory()) { fs.mkdirSync(d, { recursive: true }); mergeInto(s, d); } else fs.copyFileSync(s, d);
  }
}

(async () => {
  const t0 = Date.now();
  // 1) 版本与它的 redistrib json
  let VERSION = arg('--version', '');
  if (!VERSION) { try { VERSION = await latestVersion(); } catch (e) { die(`取不到 CUDA 的版本列表: ${e.message}`); } console.log(`[fetch_cuda] 最新的 CUDA 版本: ${VERSION}`); }
  const OUT = path.resolve(arg('--out', path.join(KCSIM, 'out', 'cuda-' + VERSION)));
  const CACHE = path.resolve(arg('--cache', path.join(path.dirname(OUT), 'cuda-dl-' + VERSION)));
  const listOnly = process.argv.includes('--list');
  const jsonName = `redistrib_${VERSION}.json`;
  console.log(`[fetch_cuda] 下载 ${BASE}${jsonName}`);
  let manifest;
  try { manifest = JSON.parse((await getRetry(BASE + jsonName)).toString('utf8')); } catch (e) { die(`取不到 ${jsonName}: ${e.message}`); }
  if (!listOnly) { fs.mkdirSync(CACHE, { recursive: true }); fs.writeFileSync(path.join(CACHE, jsonName), JSON.stringify(manifest, null, 1)); }
  // 2) 各组件：下载（或复用缓存）后校验大小与 sha256
  const zips = [];
  for (const comp of COMPONENTS) {
    const ent = manifest[comp] && manifest[comp][PLATFORM], version = (manifest[comp] || {}).version || '';
    if (!ent || !ent.relative_path || !ent.sha256) die(`${jsonName} 里没有 ${comp} 的 ${PLATFORM} 包`);
    if (listOnly) { console.log(`[fetch_cuda] ${comp} ${version}: ${ent.relative_path}（${(Number(ent.size) / 1048576).toFixed(1)} MB）`); continue; }
    const zip = path.join(CACHE, path.basename(ent.relative_path));
    if (fs.existsSync(zip) && sha256File(zip) === ent.sha256) console.log(`[fetch_cuda] ${comp}: 用缓存 ${path.basename(zip)}`);
    else {
      console.log(`[fetch_cuda] ${comp}: 下载 ${ent.relative_path}（${(Number(ent.size) / 1048576).toFixed(1)} MB）`);
      try { await getRetry(BASE + ent.relative_path, zip); } catch (e) { die(`${comp} 下载失败: ${e.message}`); }
    }
    const size = fs.statSync(zip).size, sha = sha256File(zip);
    if (ent.size && Number(ent.size) !== size) die(`${comp}: 大小 ${size} 与 json 的 ${ent.size} 不同`);
    if (sha !== ent.sha256) die(`${comp}: sha256 ${sha} 与 json 的 ${ent.sha256} 不同`);
    console.log(`[fetch_cuda] ${comp}: sha256 校验通过（${version}）`);
    zips.push({ comp, zip, version });
  }
  if (listOnly) return;
  // 3) 解压并拼成一个 CUDA 目录（每个压缩包里是 <名字>-archive\{bin,include,lib,nvvm,...}）
  fs.rmSync(OUT, { recursive: true, force: true });
  fs.mkdirSync(OUT, { recursive: true });
  const stage = path.join(CACHE, 'stage');
  for (const { comp, zip } of zips) {
    fs.rmSync(stage, { recursive: true, force: true });
    extract(zip, stage);
    const tops = fs.readdirSync(stage, { withFileTypes: true }).filter((e) => e.isDirectory());
    const root = tops.length === 1 ? path.join(stage, tops[0].name) : stage;
    mergeInto(root, OUT);
    console.log(`[fetch_cuda] ${comp}: 已解压合并`);
  }
  fs.rmSync(stage, { recursive: true, force: true });
  const nvcc = path.join(OUT, 'bin', 'nvcc.exe');
  if (!fs.existsSync(nvcc)) die(`拼好的目录里没有 bin\\nvcc.exe: ${OUT}`);
  if (!fs.existsSync(path.join(OUT, 'nvvm'))) die(`拼好的目录里没有 nvvm\\（libnvvm）: ${OUT}`);
  let ver = '';
  try { ver = execFileSync(nvcc, ['--version'], { encoding: 'utf8' }).split(/\r?\n/).filter((l) => /release/i.test(l)).join(' ').trim(); } catch (e) { die(`nvcc --version 失败: ${e.message}`); }
  fs.writeFileSync(path.join(OUT, 'fetch_info.json'), JSON.stringify({ version: VERSION, base: BASE, components: zips.map(({ comp, zip, version }) => ({ comp, version, file: path.basename(zip), sha256: sha256File(zip) })), nvcc: ver, at: new Date().toISOString() }, null, 1));
  console.log(`[fetch_cuda] 完成（${((Date.now() - t0) / 1000).toFixed(0)} 秒）: ${ver}`);
  console.log(`CUDA_PATH=${OUT}`);
  console.log(`KCSIM_NVCC=${nvcc}`);
  if (process.env.GITHUB_ENV) { fs.appendFileSync(process.env.GITHUB_ENV, `CUDA_PATH=${OUT}\nKCSIM_NVCC=${nvcc}\n`); console.log('[fetch_cuda] 已写进 $GITHUB_ENV（之后的步骤里 build.cmd 直接能找到 nvcc）'); }
})().catch((e) => die(e.stack || e.message));
