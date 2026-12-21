/**
 * 多气泡协议：模型用 [[bubble]] 把一轮回复拆成几条短消息。
 *
 * 这里只放纯函数，服务端流式解析在 core/src/bubble.ts，
 * 前端回放、记忆清洗都复用 splitBubbles。
 */

export const BUBBLE_DELIMITER = '[[bubble]]';

/** 允许模型写成 [[ bubble ]] / [[BUBBLE]]，宽进严出 */
const DELIMITER_RE = /\[\[\s*bubble\s*\]\]/gi;

/**
 * 正文里残留的表情标记。
 *
 * 模型偶尔会把「第二条的先愣住」写成 `……\n\n[[emo:crying]]我去看看她。`：
 * 它以为空行就是第二段，但协议只认 [[bubble]]，于是第二个标记不在气泡开头，
 * 过滤器（只匹配缓冲区开头）没剥掉，最后原样显示在对话框里。
 * 这里做兜底：任何位置的表情标记都不该出现在正文里。
 */
const STRAY_EMOTION_RE = /\[\[\s*emo\s*[:：][^\]\n]*\]\]/gi;

export function stripEmotionTags(text: string): string {
  return text.replace(STRAY_EMOTION_RE, '');
}

/** 按分隔符拆成气泡；去掉首尾空白与空段；没有分隔符时返回一条 */
export function splitBubbles(text: string): string[] {
  if (!text) return [];
  return text
    .split(DELIMITER_RE)
    .map((part) => stripEmotionTags(part).trim())
    .filter(Boolean);
}

/** 反向拼回落盘格式（空段自动丢掉） */
export function joinBubbles(bubbles: string[]): string {
  return bubbles.map((part) => part.trim()).filter(Boolean).join(BUBBLE_DELIMITER);
}
