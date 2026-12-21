import fs from 'node:fs';
import path from 'node:path';

/**
 * 临时调试开关：把每一次大模型调用的「真实请求 + 原始回复」写到
 * data/logs/llm-trace/llm-trace-YYYYMMDD.jsonl。
 *
 * 默认关闭（LLM_TRACE 不为 1/true/yes/on 时完全不碰文件系统）。
 * 所有 trace 逻辑都集中在这个文件里，以后不要了可以整块删掉：
 * 只需要再撤掉 openai.ts 里的几行钩子、各处 `trace:` 参数和 bootApp 的一行配置。
 */

const RETENTION_DAYS = 2;

let enabled = false;
let traceDir: string | undefined;
let seq = 0;

function isOn(value: string | undefined): boolean {
  return /^(1|true|yes|on)$/i.test((value ?? '').trim());
}

function stamp(now: Date): string {
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`;
}

function nextId(now: Date): string {
  const pad = (n: number): string => String(n).padStart(2, '0');
  seq = (seq + 1) % 1000;
  return `t-${stamp(now)}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}-${String(seq).padStart(3, '0')}`;
}

function cleanupOld(dir: string): void {
  const cutoff = Date.now() - RETENTION_DAYS * 24 * 60 * 60 * 1000;
  for (const name of fs.readdirSync(dir)) {
    if (!/^llm-trace-\d{8}\.jsonl$/.test(name)) continue;
    const file = path.join(dir, name);
    try {
      if (fs.statSync(file).mtimeMs < cutoff) fs.unlinkSync(file);
    } catch {
      /* 清理失败不影响主流程 */
    }
  }
}

/**
 * 启动时调用一次。未开启时 traceDir 保持 undefined，后续写入全部短路。
 * 目录不可写时自动关闭，不让调试功能影响正常对话。
 */
export function configureLlmTrace(dataDir: string): void {
  enabled = isOn(process.env.LLM_TRACE);
  if (!enabled) {
    traceDir = undefined;
    return;
  }
  const dir = path.join(dataDir, 'logs', 'llm-trace');
  try {
    fs.mkdirSync(dir, { recursive: true });
    cleanupOld(dir);
    traceDir = dir;
  } catch {
    enabled = false;
    traceDir = undefined;
  }
}

export function isTraceEnabled(): boolean {
  return enabled && Boolean(traceDir);
}

/** 查看器/日志里用来告诉用户去哪儿找 */
export function llmTraceDir(): string | undefined {
  return traceDir;
}

/**
 * data URL 只留类型和体积，避免把几百 KB 的 base64 反复写进日志。
 * 请求里的 content 既可能是 string，也可能是 OpenAI 的 parts 数组。
 */
export function sanitizeMessagesForTrace(messages: unknown[]): unknown[] {
  return messages.map((raw) => {
    if (!raw || typeof raw !== 'object') return raw;
    const message = { ...(raw as Record<string, unknown>) };
    const content = message.content;
    if (Array.isArray(content)) {
      message.content = content.map((part) => {
        if (!part || typeof part !== 'object') return part;
        const item = part as Record<string, unknown>;
        if (item.type !== 'image_url') return part;
        const url = (item.image_url as { url?: unknown } | undefined)?.url;
        const kb = typeof url === 'string' ? Math.round((url.length * 0.75) / 1024) : 0;
        return { type: 'text', text: kb > 0 ? `[图片已省略 ${kb}KB]` : '[图片]' };
      });
    }
    return message;
  });
}

export interface LlmTraceRecord {
  /** 归组用：一轮对话里的多次请求共用同一个 turnId */
  turnId?: string;
  tag?: string;
  meta?: Record<string, unknown>;
  endpoint: string;
  model: string;
  params: Record<string, unknown>;
  request: { messages: unknown[] };
  response: {
    text: string;
    toolCalls?: unknown[];
    finishReason?: string;
    usage?: unknown;
    firstChunkMs?: number;
    durationMs: number;
    error?: string;
    /** 是否因为服务商拒绝可选字段（思考开关 / stream_options）而去掉重试过 */
    optionalRetry?: boolean;
  };
}

/** 异步追加一行；失败静默（调试功能不能拖垮对话） */
export function writeTrace(record: LlmTraceRecord): void {
  if (!enabled || !traceDir) return;
  const now = new Date();
  let line: string;
  try {
    line = JSON.stringify({ v: 1, id: nextId(now), at: now.toISOString(), ...record }) + '\n';
  } catch {
    return;
  }
  try {
    fs.appendFile(path.join(traceDir, `llm-trace-${stamp(now)}.jsonl`), line, () => undefined);
  } catch {
    /* 忽略 */
  }
}
