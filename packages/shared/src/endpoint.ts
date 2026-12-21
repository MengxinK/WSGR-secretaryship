/**
 * 接口地址是不是本机。
 *
 * 用途：判断"整理日记要等多久"——云端模型大多 1 秒内出结果，值得等；
 * 本地模型可能要现加载权重，退出时等它只会卡住关机。
 *
 * 只看地址，不看模型是否已加载：没有可靠的"冷/热"信号，猜错反而更糟。
 */
const LOCAL_ENDPOINT =
  /^https?:\/\/(127\.0\.0\.1|localhost|0\.0\.0\.0|\[::1\])(:|\/|$)/i;

export function isLocalEndpoint(url: string | undefined | null): boolean {
  return Boolean(url && LOCAL_ENDPOINT.test(url.trim()));
}
