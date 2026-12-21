/**
 * 最小托盘测试：只创建一个托盘图标，什么都不做。
 * 用来判断"托盘不显示"是环境问题还是我们程序的问题。
 *   electron scripts/tray-test.cjs --no-sandbox
 */
const { app, Tray, Menu, nativeImage } = require('electron');

function makeIcon(size = 32, color = [255, 80, 80]) {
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

app.disableHardwareAcceleration();

app.whenReady().then(() => {
  const tray = new Tray(makeIcon(32));
  tray.setToolTip('TRAYTEST-BAIXUE');
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: '这是托盘测试项', enabled: false },
      { label: '退出', click: () => app.exit(0) },
    ]),
  );
  console.log(`托盘已创建：isEmpty=${tray.isDestroyed ? tray.isDestroyed() : 'n/a'}`);
  // 保持 90 秒供检查
  setTimeout(() => app.exit(0), 90_000);
});
