import type { ChatMessage, LlmChatOptions, LlmChunk, LlmClient, ToolSpec } from '@secretaryship/shared';
import { isLocalUrl } from '../config';
import { isTraceEnabled, sanitizeMessagesForTrace, writeTrace } from './trace';

export interface OpenAiCompatibleOptions {
  provider: string;
  providerLabel: string;
  baseUrl: string;
  apiKey: string;
  model: string;
  temperature: number;
  maxTokens: number;
}

/**
 * 各家「关思考」的参数并不一样，这里按地址/模型名做一层很小的适配。
 *
 * 只返回请求体里要加的字段；调用方不传 thinking 时返回空对象，
 * 保持服务端默认（主对话现在就是默认，思考量很小）。
 */
export function thinkingFields(
  mode: 'enabled' | 'disabled',
  opts: { provider: string; baseUrl: string; model: string },
): Record<string, unknown> {
  const host = (() => {
    try {
      return new URL(opts.baseUrl).hostname.toLowerCase();
    } catch {
      return '';
    }
  })();
  const model = opts.model.toLowerCase();
  const disable = mode === 'disabled';

  /*
   * 本机优先判断：Ollama 的 OpenAI 兼容端点只认 reasoning_effort，
   * 而且本地跑的 deepseek-r1 / qwen3 模型名会撞上下面的厂商规则。
   */
  if (
    opts.provider === 'ollama' ||
    host === '127.0.0.1' ||
    host === 'localhost' ||
    host.includes('ollama')
  ) {
    return disable ? { reasoning_effort: 'none' } : {};
  }
  // DeepSeek（官方 / 中转）：thinking.type
  if (host.includes('deepseek') || model.startsWith('deepseek')) {
    return { thinking: { type: mode } };
  }
  // 阿里百炼 / 通义：enable_thinking
  if (host.includes('dashscope') || host.includes('aliyuncs') || model.startsWith('qwen')) {
    return { enable_thinking: !disable };
  }
  // 智谱 GLM
  if (host.includes('bigmodel') || model.startsWith('glm')) {
    return { thinking: { type: mode } };
  }
  // OpenAI 的推理模型：没有完全关闭，只能压到 minimal（模型名判断也覆盖中转）
  if (/^(o[1-9]|gpt-5)/.test(model)) {
    return { reasoning_effort: disable ? 'minimal' : 'medium' };
  }
  if (host === 'api.openai.com') return {};
  // 未知的 OpenAI 兼容中转：先按 DeepSeek 风格试探，400 时自动去掉重试
  return { thinking: { type: mode } };
}

function toApiMessage(message: ChatMessage): Record<string, unknown> {
  const out: Record<string, unknown> = { role: message.role };
  /*
   * 多模态：用户消息带图片时，content 要写成 OpenAI 兼容的 parts 数组。
   * 历史里的旧图片由 orchestrator 在进模型前换成文字描述，所以这里只会
   * 在「当前这一轮」看到 images；纯文本消息仍然发 string，保持原有缓存行为。
   */
  if (message.role === 'user' && message.images?.length) {
    out.content = [
      { type: 'text', text: message.content || '（用户发来一张图片）' },
      ...message.images.map((url) => ({ type: 'image_url', image_url: { url } })),
    ];
  } else {
    out.content = message.content;
  }
  if (message.role === 'assistant' && message.tool_calls?.length) {
    out.tool_calls = message.tool_calls;
    if (!message.content) out.content = '';
  }
  if (message.role === 'tool') {
    out.tool_call_id = message.tool_call_id;
    if (message.name) out.name = message.name;
  }
  return out;
}

function toApiTool(tool: ToolSpec): Record<string, unknown> {
  return {
    type: 'function',
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
    },
  };
}

/** 任意 OpenAI 兼容接口（云端 / Ollama / llama.cpp / one-api 中转）的流式客户端 */
export class OpenAiCompatibleClient implements LlmClient {
  readonly provider: string;
  readonly model: string;
  readonly label: string;
  readonly isLocal: boolean;

  constructor(private readonly options: OpenAiCompatibleOptions) {
    this.provider = options.provider;
    this.model = options.model;
    this.label = `${options.providerLabel} · ${options.model}`;
    this.isLocal = isLocalUrl(options.baseUrl);
  }

  private endpoint(): string {
    return `${this.options.baseUrl.replace(/\/+$/, '')}/chat/completions`;
  }

  async *chat(messages: ChatMessage[], options: LlmChatOptions = {}): AsyncGenerator<LlmChunk, void, unknown> {
    const body: Record<string, unknown> = {
      model: this.options.model,
      messages: messages.map(toApiMessage),
      stream: true,
      temperature: options.temperature ?? this.options.temperature,
    };
    const maxTokens = options.maxTokens ?? this.options.maxTokens;
    if (Number.isFinite(maxTokens) && maxTokens > 0) body.max_tokens = maxTokens;
    /*
     * 思考开关：只有调用方明确传了才加字段。
     * 不同服务商字段不同（见 thinkingFields），换模型时按地址/模型名适配；
     * 服务商不认这个字段会在 400 时自动去掉并重试一次。
     */
    const thinkFields = options.thinking
      ? thinkingFields(options.thinking, {
          provider: this.options.provider,
          baseUrl: this.options.baseUrl,
          model: this.options.model,
        })
      : {};
    Object.assign(body, thinkFields);
    if (options.tools?.length) {
      body.tools = options.tools.map(toApiTool);
      body.tool_choice = 'auto';
    }
    // 请求服务商在流末尾附带 usage（才能看到 prompt 缓存的命中情况）。
    // 个别中转站会拒绝这个字段，下面遇到 400 会自动去掉重试一次。
    body.stream_options = { include_usage: true };

    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (this.options.apiKey) headers.authorization = `Bearer ${this.options.apiKey}`;
    else if (isLocalUrl(this.options.baseUrl)) headers.authorization = 'Bearer local';

    /*
     * 调试追踪（LLM_TRACE=1 才启用）：请求体在发出前快照，回复在流里累计，
     * 不管成功、报错还是被中断，finally 都会落一条记录。
     * 关闭时 traceOn=false，除了几个局部变量不产生任何额外开销。
     */
    const traceOn = isTraceEnabled();
    const startedAt = Date.now();
    const traceEndpoint = this.endpoint();
    const traceRequest = traceOn
      ? { messages: sanitizeMessagesForTrace(body.messages as unknown[]) }
      : undefined;
    const traceParams = traceOn
      ? {
          temperature: body.temperature,
          maxTokens: body.max_tokens ?? null,
          stream: true,
          thinkingFields: thinkFields,
          toolCount: options.tools?.length ?? 0,
          tools: body.tools ?? [],
        }
      : undefined;
    let rawText = '';
    let firstChunkMs: number | undefined;
    let traceUsage: unknown;
    let traceFinishReason: string | undefined;
    let traceError: string | undefined;
    /** thinking 字段和 stream_options 各留一次「去掉重试」的机会 */
    let optionalRetries = 2;
    const traceToolCalls: Array<{ index: number; id?: string; name?: string; argumentsText?: string }> = [];

    try {
      let response = await fetch(this.endpoint(), {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: options.signal,
      });

      if (response.status === 400) {
        /*
         * 兼容兜底：部分 OpenAI 兼容服务会拒绝不认识的 thinking / stream_options 字段。
         * 先去掉思考字段重试；仍 400 再去掉 stream_options；两次都不行就报错。
         */
        while (response.status === 400 && optionalRetries > 0) {
          const detail = await response.text().catch(() => '');
          let removed = false;
          for (const key of Object.keys(thinkFields)) {
            if (key in body) {
              delete body[key];
              removed = true;
            }
          }
          if (!removed && 'stream_options' in body) {
            delete body.stream_options;
            removed = true;
          }
          if (!removed) {
            throw new Error(`大模型接口返回 400 Bad Request：${detail.slice(0, 400)}`);
          }
          optionalRetries -= 1;
          response = await fetch(this.endpoint(), {
            method: 'POST',
            headers,
            body: JSON.stringify(body),
            signal: options.signal,
          });
        }
        if (response.status === 400) {
          const detail = await response.text().catch(() => '');
          throw new Error(`大模型接口返回 400 Bad Request：${detail.slice(0, 400)}`);
        }
      }

      if (!response.ok) {
        const detail = await response.text().catch(() => '');
        throw new Error(
          `大模型接口返回 ${response.status} ${response.statusText}${detail ? `：${detail.slice(0, 400)}` : ''}`,
        );
      }
      if (!response.body) throw new Error('大模型接口没有返回响应体');

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let finishReason: string | undefined;

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });

        let newline = buffer.indexOf('\n');
        while (newline >= 0) {
          const line = buffer.slice(0, newline).replace(/\r$/, '').trim();
          buffer = buffer.slice(newline + 1);
          newline = buffer.indexOf('\n');

          if (!line || line.startsWith(':')) continue;
          if (!line.startsWith('data:')) continue;

          const payload = line.slice(5).trim();
          if (payload === '[DONE]') {
            yield { finishReason: finishReason ?? 'stop' };
            return;
          }

          let parsed: any;
          try {
            parsed = JSON.parse(payload);
          } catch {
            continue;
          }

          if (parsed.error) {
            throw new Error(`大模型返回错误：${JSON.stringify(parsed.error).slice(0, 400)}`);
          }

          if (traceOn && firstChunkMs === undefined && (parsed.choices?.length || parsed.usage)) {
            firstChunkMs = Date.now() - startedAt;
          }

          // usage 可能出现在「没有 choices」的最后一个分片里，必须先处理再跳过
          const usage = parsed.usage;
          if (usage) {
            if (traceOn) traceUsage = usage;
            yield {
              usage: {
                promptTokens: usage.prompt_tokens,
                completionTokens: usage.completion_tokens,
                reasoningTokens: usage.completion_tokens_details?.reasoning_tokens,
                cacheHitTokens:
                  usage.prompt_cache_hit_tokens ?? usage.prompt_tokens_details?.cached_tokens,
                cacheMissTokens: usage.prompt_cache_miss_tokens,
              },
            };
          }

          const choice = parsed.choices?.[0];
          if (!choice) continue;
          const delta = choice.delta ?? {};

          if (typeof delta.content === 'string' && delta.content.length > 0) {
            if (traceOn) rawText += delta.content;
            yield { text: delta.content };
          }
          if (Array.isArray(delta.tool_calls)) {
            for (const call of delta.tool_calls) {
              if (traceOn) {
                const index: number = typeof call.index === 'number' ? call.index : 0;
                const entry: { index: number; id?: string; name?: string; argumentsText?: string } =
                  traceToolCalls[index] ?? (traceToolCalls[index] = { index });
                if (call.id) entry.id = call.id;
                if (call.function?.name) entry.name = (entry.name ?? '') + call.function.name;
                if (call.function?.arguments) {
                  entry.argumentsText = (entry.argumentsText ?? '') + call.function.arguments;
                }
              }
              yield {
                toolCallDelta: {
                  index: typeof call.index === 'number' ? call.index : 0,
                  id: call.id,
                  name: call.function?.name,
                  argumentsText: call.function?.arguments,
                },
              };
            }
          }
          if (choice.finish_reason) {
            finishReason = choice.finish_reason;
            if (traceOn) traceFinishReason = choice.finish_reason;
          }
        }
      }

      yield { finishReason: finishReason ?? 'stop' };
    } catch (err) {
      traceError = err instanceof Error ? err.message : String(err);
      throw err;
    } finally {
      if (traceOn) {
        const turnId =
          typeof options.trace?.meta?.turnId === 'string' ? options.trace.meta.turnId : undefined;
        writeTrace({
          turnId,
          tag: options.trace?.tag ?? 'chat',
          meta: options.trace?.meta,
          endpoint: traceEndpoint,
          model: this.options.model,
          params: traceParams ?? {},
          request: traceRequest ?? { messages: [] },
          response: {
            text: rawText,
            toolCalls: traceToolCalls.filter(Boolean),
            finishReason: traceFinishReason,
            usage: traceUsage,
            firstChunkMs,
            durationMs: Date.now() - startedAt,
            error: traceError,
            optionalRetry: optionalRetries < 2,
          },
        });
      }
    }
  }
}
