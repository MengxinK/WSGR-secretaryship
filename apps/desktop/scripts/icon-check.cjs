/**
 * 把主进程里生成的托盘图标导出成 PNG，肉眼确认它到底长什么样。
 *   electron scripts/icon-check.cjs
 */
const fs = require('node:fs');
const path = require('node:path');
const { app, nativeImage } = require('electron');

function makeIcon(size = 32, color = [92, 156, 255]) {
  const buffer = Buffer.alloc(size * size * 4);
  const radius = size / 2 - 1;
  const center = (size - 1) / 2;
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const dist = Math.hypot(x - center, y - center);
      const offset = (y * size + x) * 4;
      const alpha = dist <= radius ? 255 : dist <= radius + 1 ? 120 : 0;
      buffer[offset] = color[2];
      buffer[offset + 1] = color[1];
      buffer[offset + 2] = color[0];
      buffer[offset + 3] = alpha;
    }
  }
  return nativeImage.createFromBitmap(buffer, { width: size, height: size });
}

app.whenReady().then(() => {
  for (const size of [16, 32]) {
    const icon = makeIcon(size);
    const out = path.join(__dirname, '..', 'dist', `tray-icon-${size}.png`);
    fs.writeFileSync(out, icon.toPNG());
    // 统计不透明像素，确认不是一张全透明的空图
    const bitmap = icon.toBitmap();
    let opaque = 0;
    for (let i = 3; i < bitmap.length; i += 4) if (bitmap[i] > 10) opaque += 1;
    console.log(`${size}px: isEmpty=${icon.isEmpty()} 尺寸=${JSON.stringify(icon.getSize())} 不透明像素=${opaque}/${size * size} → ${out}`);
  }
  app.exit(0);
});
