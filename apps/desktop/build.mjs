/**
 * 用 esbuild 把 Electron 主进程 + preload + 整个后端（含所有模块）打成一个 CJS 文件。
 * 这样桌面版不需要在运行时解析 workspace 的 TS 源码。
 *
 * 落盘为什么交给 Node 而不是 esbuild 自己写：
 * 在「完整性标签不一致 / 受限会话」这类环境里（实测本机就是），esbuild 自己的
 * file I/O 会以 `Failed to write to output file: Access is denied` 失败，
 * 而同一目录下 Node 的 fs.writeFileSync 是正常的。差别只在"谁去打开这个文件"。
 * 所以用 write:false 把产物留在内存里，再由 Node 写出去 —— 打包结果完全一样。
 */
import { build } from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));

const shared = {
  bundle: true,
  platform: 'node',
  target: 'node20',
  format: 'cjs',
  sourcemap: true,
  // 关掉 esbuild 自己的进度输出（它只在 write:true 时打文件大小），落盘信息我们自己打
  logLevel: 'warning',
  // Electron 与 Node 内置模块一律 external
  external: ['electron'],
  define: { 'process.env.SECRETARYSHIP_BUNDLED': '"1"' },
};

/** 打包到内存，再由 Node 落盘（原因见文件头注释） */
async function bundle(entryRelativePath, outRelativePath) {
  const result = await build({
    ...shared,
    entryPoints: [path.join(here, entryRelativePath)],
    // outfile + write:false：产物仍在内存里，但 esbuild 知道该叫什么名字（含 .map）
    outfile: path.join(here, outRelativePath),
    write: false,
  });
  for (const file of result.outputFiles) {
    const target = file.path;
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, file.contents);
    const kb = Math.round(file.contents.length / 1024);
    console.log(`  ${path.relative(here, target)}  ${kb}KB`);
  }
}

await bundle('src/main.ts', 'dist/main.cjs');
await bundle('src/preload.ts', 'dist/preload.cjs');

console.log('\n✅ Electron 主进程打包完成：dist/main.cjs, dist/preload.cjs');
