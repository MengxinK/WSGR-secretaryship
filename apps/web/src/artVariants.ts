/**
 * 从同一表情的多张立绘里随机抽一张。
 *
 * 池子大于 1 时排除「上一张」，避免连续两次切到同一个表情时抽到同一张图；
 * 池子只有 1 张就原样返回。random 可注入，方便回归测试。
 */
export function pickArtVariant(
  pool: string[],
  lastUrl?: string,
  random: () => number = Math.random,
): string {
  const unique = [...new Set(pool.filter((url) => Boolean(url)))];
  if (unique.length === 0) return '';

  const candidates =
    unique.length > 1 && lastUrl ? unique.filter((url) => url !== lastUrl) : unique;
  const list = candidates.length > 0 ? candidates : unique;
  const index = Math.max(0, Math.min(list.length - 1, Math.floor(random() * list.length)));
  return list[index] as string;
}
