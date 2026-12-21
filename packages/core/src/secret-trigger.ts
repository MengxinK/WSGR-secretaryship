import { normalizeTrigger } from './secret-vault';

/**
 * 白雪彩蛋的口令识别。
 *
 * 封印文件的 AES Key 是从一个**固定 canonical 口令**派生的，不是从用户原话派生的。
 * 这样用户可以用自然说法（「让白雪过来吧」「帮我叫白雪来」「白雪来一下」），
 * 程序统一换成 canonical 再去解密；否则每换一种说法 Key 就不一样了。
 *
 * 改 canonical 必须同时改 secret-src/secret.json 并重新封一次（npm run secret:seal）。
 */
export const SECRET_TRIGGER_CANONICAL = '叫白雪来见我';

/** 口头礼貌前缀：去掉后剩下的部分再匹配命令句式（可叠加「能不能帮我…」） */
const POLITE_PREFIX = /^(?:(?:帮我|请帮我|麻烦你?|劳驾|能不能|可以帮我|可以))+/u;

/** 语气尾字：不改变命令本身，只影响语气 */
const TRAILING_PARTICLE = /[吧啊呀嘛哦啦吗呢]+$/u;

const PATTERNS: RegExp[] = [
  // 叫/让/喊/请 + 白雪 + 来/过来/出来 + 可选补语
  /^(?:叫|让|喊|请)?白雪(?:来|过来|出来)(?:见我|一下|一趟|一次|我这儿|我这里)?$/u,
  // 把白雪叫来 / 把白雪请过来
  /^把白雪(?:叫|喊|请|让)(?:来|过来|出来)(?:见我|一下|一趟|一次|我这儿|我这里)?$/u,
  // 我要见白雪 / 我想找白雪 / 我要叫白雪来 / 我要换白雪 / 我要白雪来
  /^(?:我)?(?:要|想)(?:(?:见|找|叫|请|换)白雪(?:来|过来)?|白雪(?:来|过来))$/u,
  // 叫白雪 / 让白雪（很短的命令）
  /^(?:叫|让|喊|请)白雪$/u,
  // 换白雪 / 切换到白雪
  /^(?:换|换成|切换到|切到|切成)白雪$/u,
];

/**
 * 把用户的自然说法归一化成 canonical 口令。
 * 不是召唤句就返回 undefined，消息继续按普通对话交给模型。
 */
export function canonicalSecretTrigger(text: string): string | undefined {
  const normalized = normalizeTrigger(text)
    .replace(POLITE_PREFIX, '')
    .replace(TRAILING_PARTICLE, '');
  if (!normalized) return undefined;

  if (normalized === normalizeTrigger(SECRET_TRIGGER_CANONICAL)) {
    return SECRET_TRIGGER_CANONICAL;
  }
  return PATTERNS.some((pattern) => pattern.test(normalized))
    ? SECRET_TRIGGER_CANONICAL
    : undefined;
}
