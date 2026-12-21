/**
 * 生成 GitHub Release 用的 Windows 产物：
 *   - NSIS 安装版：SecretaryShip-Setup-<version>.exe
 *   - 免安装版：SecretaryShip-<version>-win-x64.zip
 *
 * 产物用 ASCII 文件名：GitHub Release 会丢弃附件名里的中文，但安装后的
 * 程序名 / 快捷方式名仍保持产品名「你的秘书舰」。
 *
 * 用法：
 *   node scripts/package-release.mjs                    # 两个都构建
 *   node scripts/package-release.mjs --installer        # 只构建安装版
 *   node scripts/package-release.mjs --portable         # 只构建免安装 zip
 *
 * 两个产物共用同一次前端 / 主进程 / 白名单资源组装。发布版按当前计划保持未签名，
 * 不自动寻找本机证书，也不会在上传凭据存在时擅自 publish。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const releaseDir = path.join(root, 'release');
const builderCli = path.join(root, 'node_modules', 'electron-builder', 'out', 'cli', 'cli.js');
const configPath = 'packaging/electron-builder.yml';
const rootPackage = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const desktopPackage = JSON.parse(
  fs.readFileSync(path.join(root, 'apps', 'desktop', 'package.json'), 'utf8'),
);
const version = rootPackage.version;
const productName = desktopPackage.productName;

const cliArgs = process.argv.slice(2);
const requested = new Set();
for (const arg of cliArgs) {
  if (arg === '--installer') requested.add('installer');
  else if (arg === '--portable') requested.add('portable');
  else if (arg === '--all') {
    requested.add('installer');
    requested.add('portable');
  } else {
    throw new Error(`未知参数：${arg}`);
  }
}
if (requested.size === 0) {
  requested.add('installer');
  requested.add('portable');
}

function run(label, command, args, options = {}) {
  console.log(`\n▶ ${label}`);
  const result = spawnSync(command, args, {
    cwd: root,
    stdio: 'inherit',
    ...options,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`${label}失败，退出码：${String(result.status)}`);
  }
}

function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function formatSize(bytes) {
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

if (!fs.existsSync(builderCli)) {
  throw new Error('未找到本机 electron-builder，请先在源码目录执行 npm install');
}

// 同一次组装供后续两个目标共用。
run('准备最新公开运行资源', process.execPath, ['scripts/package-app.mjs']);

const builderEnv = {
  ...process.env,
  // 当前发布计划没有代码签名证书。明确跳过本机证书发现，避免偶发弹窗或误签名。
  CSC_IDENTITY_AUTO_DISCOVERY: 'false',
};
const builderArgs = ['--config', configPath, '--publish', 'never'];
const installerName = `SecretaryShip-Setup-${version}.exe`;
const portableName = `SecretaryShip-${version}-win-x64`;
const zipName = `${portableName}.zip`;
const installerPath = path.join(releaseDir, installerName);
const zipPath = path.join(releaseDir, zipName);
const unpackedDir = path.join(releaseDir, 'win-unpacked');
const stagingDir = path.join(releaseDir, portableName);

if (requested.has('portable')) {
  run('构建免安装目录', process.execPath, [builderCli, '--win', 'dir', ...builderArgs], {
    env: builderEnv,
  });
  const exePath = path.join(unpackedDir, `${productName}.exe`);
  if (!fs.existsSync(exePath)) throw new Error(`免安装目录中缺少 ${exePath}`);

  console.log(`\n▶ 把免安装目录压成 ${zipName}`);
  fs.rmSync(stagingDir, { recursive: true, force: true });
  fs.rmSync(zipPath, { force: true });
  try {
    fs.cpSync(unpackedDir, stagingDir, { recursive: true });
    // 用 .NET ZipArchive 按 UTF-8 写条目名。Windows 自带 tar.exe 会把中文 exe / 文件夹名写坏。
    run('压缩免安装版', 'powershell.exe', [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      path.join(root, 'scripts', 'package-portable.ps1'),
      '-SourceDir',
      stagingDir,
      '-DestinationZip',
      zipPath,
    ]);
  } finally {
    fs.rmSync(stagingDir, { recursive: true, force: true });
  }
  if (!fs.existsSync(zipPath)) throw new Error(`未生成免安装 zip：${zipPath}`);
  console.log(`   ${zipName}  ${formatSize(fs.statSync(zipPath).size)}`);
}

if (requested.has('installer')) {
  // 放在免安装构建之后：NSIS 构建会重新产出 win-unpacked，但不会改变已经压好的 zip。
  run('构建 NSIS 安装版', process.execPath, [builderCli, '--win', 'nsis', ...builderArgs], {
    env: builderEnv,
  });
  if (!fs.existsSync(installerPath)) throw new Error(`未生成安装包：${installerPath}`);
  console.log(`   ${installerName}  ${formatSize(fs.statSync(installerPath).size)}`);
}

const artifacts = [installerName, zipName].filter((name) => fs.existsSync(path.join(releaseDir, name)));
if (artifacts.length === 0) throw new Error('没有可校验的发布产物');
const checksums = artifacts
  .map((name) => `${sha256(path.join(releaseDir, name))}  ${name}`)
  .join('\n') + '\n';
fs.writeFileSync(path.join(releaseDir, 'SHA256SUMS.txt'), checksums, 'utf8');

console.log('\n✅ 发布产物：');
for (const name of artifacts) {
  const full = path.join(releaseDir, name);
  console.log(`   ${full}`);
  console.log(`     ${formatSize(fs.statSync(full).size)}  sha256=${sha256(full)}`);
}
console.log(`   校验值：${path.join(releaseDir, 'SHA256SUMS.txt')}`);
