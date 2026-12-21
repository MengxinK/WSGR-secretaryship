/**
 * 组装 Windows 发布版使用的 app / extra 目录：
 *
 *   packaging/app     ← electron-builder 的 app（package.json + dist）
 *   packaging/extra   ← 安装到程序根目录的运行时资源（models/config/apps/web/dist/图标）
 *
 * 只收公开运行所需的文件。不使用整目录复制，避免把本地 .env、私有配置、
 * 个人记忆、插件或开发资料带进 GitHub Release。
 */
import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const packaging = path.join(root, 'packaging');
const appDir = path.join(packaging, 'app');
const extraDir = path.join(packaging, 'extra');
const rootPackage = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const desktopPackage = JSON.parse(
  fs.readFileSync(path.join(root, 'apps', 'desktop', 'package.json'), 'utf8'),
);
const version = rootPackage.version;
const productName = desktopPackage.productName;

/** 直接出现在人格列表里的角色；彩蛋角色由封印包在解锁后生成，不在其中。 */
const PUBLIC_MODELS = ['fubuki', 'HMS Glowworm', 'USS Gearing', 'Z-16', 'xuejian'];
/** 该入口随安装包分发，用户输入口令时才解密到 models/。 */
const SECRET_DESCRIPTOR = 'config/secret.json';
const SECRET_ARCHIVE = 'data/.secrets/shirayuki.sealed';
/** 随安装包分发的许可与来源说明。 */
const LICENSE_FILES = [
  ['LICENSE', 'LICENSE'],
  ['ASSETS.md', 'ASSETS.md'],
  ['THIRD_PARTY_NOTICES.md', 'THIRD_PARTY_NOTICES.md'],
  ['models/xuejian/LICENSE.md', 'models/xuejian/LICENSE.md'],
];

function copyFile(from, to) {
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.copyFileSync(from, to);
}

function copyDir(from, to) {
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.cpSync(from, to, { recursive: true, force: true });
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function walkFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(full, out);
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

/**
 * 只读取 .env 里敏感变量的值用于泄漏扫描，绝不打印值。
 * 兼容旧的 LLM_API_KEY，以及界面配置后写入的 LLM_KEY_DEEPSEEK 等键。
 */
function readEnvSecrets() {
  const envPath = path.join(root, '.env');
  if (!fs.existsSync(envPath)) return [];
  const secrets = new Map();
  for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    if (/^\s*#/.test(line)) continue;
    const match = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (!match) continue;
    const [, name, rawValue] = match;
    if (!/(KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL)/i.test(name)) continue;
    const value = rawValue.replace(/^(['"])(.*)\1$/, '$2');
    if (value.length < 4) continue;
    secrets.set(name, value);
  }
  return [...secrets].map(([name, value]) => ({ name, value }));
}

assert(version && productName, 'package.json 缺少版本号或产品名');
assert(
  desktopPackage.version === version,
  `根 package.json（${version}）与桌面端（${desktopPackage.version}）版本不一致`,
);

console.log('① 重新构建前端与 Electron 主进程…');
execSync('npm run build:web', { cwd: root, stdio: 'inherit' });
execSync('npm -w @secretaryship/desktop run build', { cwd: root, stdio: 'inherit' });

// exe 图标和安装程序图标都从 build/icon.png 生成；
// 源头只有根目录的 图标.png 一份，替换图标后重新打包即可。
copyFile(path.join(root, '图标.png'), path.join(root, 'build', 'icon.png'));

console.log('② 清空并组装 packaging/app …');
fs.rmSync(appDir, { recursive: true, force: true });
fs.rmSync(extraDir, { recursive: true, force: true });
fs.mkdirSync(path.join(appDir, 'dist'), { recursive: true });
fs.mkdirSync(extraDir, { recursive: true });

for (const file of ['main.cjs', 'preload.cjs']) {
  copyFile(path.join(root, 'apps', 'desktop', 'dist', file), path.join(appDir, 'dist', file));
}
fs.writeFileSync(
  path.join(appDir, 'package.json'),
  JSON.stringify(
    {
      name: 'secretaryship',
      productName,
      version,
      description: productName,
      author: 'SecretaryShip',
      main: 'dist/main.cjs',
    },
    null,
    2,
  ) + '\n',
  'utf8',
);

console.log('③ 复制运行时资源（公开角色与彩蛋封印）…');
for (const id of PUBLIC_MODELS) {
  const source = path.join(root, 'models', id);
  const modelOut = path.join(extraDir, 'models', id);
  assert(fs.existsSync(path.join(source, 'art')), `models/${id}/art 不存在`);
  copyDir(path.join(source, 'art'), path.join(modelOut, 'art'));
  for (const file of ['persona.json', 'persona.md']) {
    copyFile(path.join(source, file), path.join(modelOut, file));
  }
  // 新用户的记忆目录必须是空的：只放占位文件，不复制本机的 profile / diary / stats。
  fs.mkdirSync(path.join(modelOut, 'memory'), { recursive: true });
  copyFile(path.join(source, 'memory', '.gitkeep'), path.join(modelOut, 'memory', '.gitkeep'));
}

// config 只收白名单中的运行配置；secret.json 只含触发哈希和相对路径，供彩蛋使用。
const publicConfig = ['info.json', 'secret.json'];
for (const file of publicConfig) {
  const from = path.join(root, 'config', file);
  assert(fs.existsSync(from), `缺少公开配置 config/${file}`);
  copyFile(from, path.join(extraDir, 'config', file));
}

// 彩蛋的封印文件是公开仓库自带的加密素材；解锁后的明文角色目录是运行时产物，不入库也不入包。
const secretArchiveFrom = path.join(root, ...SECRET_ARCHIVE.split('/'));
assert(fs.existsSync(secretArchiveFrom), `缺少彩蛋封印：${SECRET_ARCHIVE}`);
copyFile(secretArchiveFrom, path.join(extraDir, ...SECRET_ARCHIVE.split('/')));

copyDir(path.join(root, 'apps', 'web', 'dist'), path.join(extraDir, 'apps', 'web', 'dist'));
copyFile(path.join(root, '图标.png'), path.join(extraDir, '图标.png'));

for (const [from, to] of LICENSE_FILES) {
  copyFile(path.join(root, ...from.split('/')), path.join(extraDir, 'licenses', to));
}

const expectedModels = [...PUBLIC_MODELS].sort();
const extraModels = fs.readdirSync(path.join(extraDir, 'models')).sort();
assert(
  JSON.stringify(extraModels) === JSON.stringify(expectedModels),
  `发布包 models 应只包含 ${expectedModels.join(', ')}，实际：${extraModels.join(', ')}`,
);
const extraConfig = fs.readdirSync(path.join(extraDir, 'config')).sort();
assert(
  JSON.stringify(extraConfig) === JSON.stringify([...publicConfig].sort()),
  `config 只应包含 ${publicConfig.join(', ')}，实际：${extraConfig.join(',')}`,
);
assert(
  fs.readdirSync(path.join(extraDir, 'data')).join(',') === '.secrets' &&
    fs.readdirSync(path.join(extraDir, 'data', '.secrets')).join(',') === 'shirayuki.sealed',
  '发布包的 data 只应包含彩蛋封印文件',
);
for (const id of PUBLIC_MODELS) {
  const modelOut = path.join(extraDir, 'models', id);
  const entries = fs.readdirSync(modelOut).sort();
  assert(
    JSON.stringify(entries) === JSON.stringify(['art', 'memory', 'persona.json', 'persona.md']),
    `发布包 models/${id} 含有非公开内容：${entries.join(', ')}`,
  );
  const extraMemory = fs.readdirSync(path.join(modelOut, 'memory'));
  assert(
    extraMemory.length === 1 && extraMemory[0] === '.gitkeep',
    `发布包 models/${id}/memory 不应包含个人记忆，实际：${extraMemory.join(', ')}`,
  );
}

const readme = [
  '你的秘书舰 · Windows 发布版',
  '',
  '【安装版】',
  '1. 双击 Setup 安装包，按提示安装；安装程序会创建桌面和开始菜单快捷方式。',
  '2. 卸载：Windows 设置 → 应用 → 你的秘书舰 → 卸载。',
  '',
  '【免安装版】',
  '1. 解压整个 zip 文件夹到可写目录（例如桌面或文档，不要放 Program Files，也不要只拿出 exe）。',
  '2. 双击文件夹里的「你的秘书舰.exe」；整个文件夹可以一起移动。',
  '',
  '【使用】',
  '1. 本发布版不包含任何 API Key 或 .env；不需要安装 Node.js。',
  '   首次启动是离线演示模式。要接大模型：打开设置 →「大模型连接」，',
  '   填接口地址 / Key / 模型，保存并应用。',
  '2. 内置角色：吹雪、Z16（芙蕾德莉卡）、萤火虫、基林，以及原创测试模板角色雪见。',
  '3. 数据与记忆保存在程序目录的 data/ 与各角色的 models/<角色>/memory/；升级或卸载前请先备份。',
  '',
  '当前版本未做代码签名，Windows SmartScreen 可能显示「未知发布者」。',
  '如果启动失败，请看程序目录下 data/logs/desktop.log。',
  '',
].join('\r\n');
fs.writeFileSync(path.join(extraDir, '使用说明.txt'), `\uFEFF${readme}`, 'utf8');

console.log('④ 扫描 API Key / .env / 私有文件 …');
const secrets = readEnvSecrets();
const forbiddenNames = new Set(['.env']);
for (const file of walkFiles(packaging)) {
  if (forbiddenNames.has(path.basename(file).toLowerCase())) {
    throw new Error(`公开产物里出现禁止打包的文件：${path.relative(root, file)}`);
  }
  const content = fs.readFileSync(file);
  for (const { name, value } of secrets) {
    if (content.includes(Buffer.from(value, 'utf8'))) {
      throw new Error(`公开产物中发现 .env 的 ${name} 值：${path.relative(root, file)}`);
    }
  }
}
assert(!fs.existsSync(path.join(appDir, '.env')), 'packaging/app 里不应有 .env');
assert(!fs.existsSync(path.join(extraDir, '.env')), 'packaging/extra 里不应有 .env');
assert(fs.existsSync(path.join(extraDir, ...SECRET_DESCRIPTOR.split('/'))), '发布包缺少彩蛋配置');
assert(fs.existsSync(path.join(extraDir, ...SECRET_ARCHIVE.split('/'))), '发布包缺少彩蛋封印');

console.log('✅ 组装完成：');
console.log(`   产品  = ${productName} v${version}`);
console.log(`   app   = ${appDir}`);
console.log(`   extra = ${extraDir}`);
console.log(`   公开角色 = ${extraModels.join(', ')}（记忆目录为空）`);
console.log(`   彩蛋     = ${SECRET_ARCHIVE}（加密，解锁后写入 models/）`);
console.log(`   API Key 扫描 = ${secrets.length ? `已检查 ${secrets.length} 个 .env 敏感值，未发现` : '无 .env，跳过'}`);
console.log('\n下一步：npm run package:release（同时构建安装版与免安装 zip）');
