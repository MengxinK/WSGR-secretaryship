/**
 * 拖拽漂移复现 / 验证脚本（独立 Electron 主进程，不依赖应用代码）。
 *
 * 背景：在非 100% DPI 缩放的 Windows 上，对无边框窗口连续调用 setPosition，
 * 窗口会每次「长」1px；改成每次连尺寸一起写回的 setBounds 就不会。
 *
 * 用法（需要图形界面）：
 *   node_modules\electron\dist\electron.exe apps\desktop\scripts\drag-drift-test.cjs
 *
 * 退出码 0 表示修复方案有效（setBounds 不漂移），1 表示仍然漂移。
 */
const { app, BrowserWindow, screen } = require('electron');

const WIDTH = 480;
const HEIGHT = 820;
const STEPS = 60;

const log = (...args) => console.log('[drift-test]', ...args);

// 关键：不注册这个处理器的话，destroy 掉唯一的窗口会让 Electron 直接退出，
// 后面的 B 场景根本跑不到（第一次跑就是这么被坑的）。
app.on('window-all-closed', () => {});

function makeWindow() {
  const workArea = screen.getPrimaryDisplay().workArea;
  return new BrowserWindow({
    width: WIDTH,
    height: HEIGHT,
    x: workArea.x + 40,
    y: workArea.y + 40,
    show: false,
    frame: false,
    transparent: true,
    resizable: false,
    hasShadow: false,
    backgroundColor: '#00000000',
  });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

app.whenReady().then(async () => {
  const display = screen.getPrimaryDisplay();
  log(`显示器缩放 scaleFactor=${display.scaleFactor}（漂移只在非 100% 时出现）`);

  /* ---------- 场景 A：只调 setPosition（旧实现） ---------- */
  let win = makeWindow();
  await sleep(300);
  const [ax, ay] = win.getPosition();
  const beforeA = win.getSize();
  win.setPosition(ax, ay);
  await sleep(60);
  const settledA = win.getSize(); // 首次调用后的稳定值，用来区分「一次性对齐」与「累积漂移」
  for (let i = 0; i < STEPS; i += 1) {
    win.setPosition(ax + i * 2, ay + i);
    await sleep(16);
  }
  const afterA = win.getSize();
  const accumA = [afterA[0] - settledA[0], afterA[1] - settledA[1]];
  log(`A) 仅 setPosition ×${STEPS}：创建时 ${beforeA.join('x')}，首次调用后 ${settledA.join('x')}，结束 ${afterA.join('x')}`);
  log(`   A 累积漂移 ${accumA.join(',')}（这一步才是真问题）`);
  win.destroy();

  /* ---------- 场景 B：每次连尺寸一起写回（新实现） ---------- */
  win = makeWindow();
  await sleep(300);
  const [bx, by] = win.getPosition();
  const beforeB = win.getSize();
  win.setBounds({ x: bx, y: by, width: WIDTH, height: HEIGHT });
  await sleep(60);
  const settledB = win.getSize();
  for (let i = 0; i < STEPS; i += 1) {
    win.setBounds({ x: bx + i * 2, y: by + i, width: WIDTH, height: HEIGHT });
    await sleep(16);
  }
  const afterB = win.getSize();
  const accumB = [afterB[0] - settledB[0], afterB[1] - settledB[1]];
  log(`B) setBounds 带尺寸 ×${STEPS}：创建时 ${beforeB.join('x')}，首次调用后 ${settledB.join('x')}，结束 ${afterB.join('x')}`);
  log(`   B 累积漂移 ${accumB.join(',')}`);

  /* ---------- 场景 C：B 之后再执行生产代码里的「收手纠正」 ---------- */
  const wasResizable = win.isResizable();
  if (!wasResizable) win.setResizable(true);
  win.setBounds({ ...win.getBounds(), width: WIDTH, height: HEIGHT });
  if (!wasResizable) win.setResizable(false);
  await sleep(80);
  const finalC = win.getSize();
  log(`C) 收手纠正后 ${finalC.join('x')}`);

  win.destroy();

  const noAccumulation = Math.abs(accumB[0]) <= 2 && Math.abs(accumB[1]) <= 2;
  const exactAtEnd = finalC[0] === WIDTH && finalC[1] === HEIGHT;
  log(`判定：拖动过程累积漂移 ${noAccumulation ? '可忽略' : '过大'}；松手后尺寸 ${exactAtEnd ? '精确等于档位' : '仍不精确'}`);
  log(
    noAccumulation && exactAtEnd
      ? '✅ 通过：拖动中最多 1~2px 抖动，松手后精确回到档位尺寸'
      : '❌ 未通过，需要换方案',
  );
  app.exit(noAccumulation && exactAtEnd ? 0 : 1);
});
