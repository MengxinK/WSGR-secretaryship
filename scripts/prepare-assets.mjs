/**
 * 立绘资源准备脚本。
 *
 * 把仓库根目录的中文名原图复制成 models/<人格>/art/<英文名>.png，
 * 这样 URL 里不会出现中文，跨平台（Windows / 安卓）都不会有编码问题。
 *
 * 用法：npm run assets:prepare
 * 追加新表情：在下面的 MAPPING 里加一行，再把图片放到仓库根目录。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(here, '..');

const PERSONA_ID = 'shirayuki';

/** 原文件名（仓库根） → 人格 art 目录内的英文文件名 */
const MAPPING = {
  '白雪-微笑.png': 'smile.png',
  '白雪-勉强.png': 'reluctant.png',
  '白雪-失望.png': 'disappointed.png',
  '白雪-担心.png': 'worried.png',
  '白雪-玩味.png': 'teasing.png',
  '白雪-生气.png': 'angry.png',
};

const outDir = path.join(rootDir, 'models', PERSONA_ID, 'art');
fs.mkdirSync(outDir, { recursive: true });

let copied = 0;
let skipped = 0;
const missing = [];

for (const [source, target] of Object.entries(MAPPING)) {
  const sourcePath = path.join(rootDir, source);
  const targetPath = path.join(outDir, target);

  if (!fs.existsSync(sourcePath)) {
    missing.push(source);
    continue;
  }

  const sourceStat = fs.statSync(sourcePath);
  if (fs.existsSync(targetPath) && fs.statSync(targetPath).size === sourceStat.size) {
    skipped += 1;
    continue;
  }

  fs.copyFileSync(sourcePath, targetPath);
  copied += 1;
  console.log(
    `  ✓ ${source} → models/${PERSONA_ID}/art/${target} (${(sourceStat.size / 1048576).toFixed(2)} MB)`,
  );
}

console.log(`\n立绘准备完成：复制 ${copied} 张，跳过 ${skipped} 张（已是最新）。`);
if (missing.length > 0) {
  console.warn(`⚠️  以下原图不存在，将被跳过：${missing.join('、')}`);
}
console.log(`输出目录：${outDir}`);
