import type { LlmClient, Logger } from '@secretaryship/shared';
import { shouldFallbackToMock, type LlmClientOptions } from '../config';
import { OpenAiCompatibleClient } from './openai';
import { MockLlmClient } from './mock';

export interface LlmSelection {
  client: LlmClient;
  mock: boolean;
  warning?: string;
}

export function createLlmClient(llm: LlmClientOptions, log?: Logger): LlmSelection {
  const fallback = shouldFallbackToMock(llm);
  if (fallback.mock) {
    if (fallback.reason) log?.warn(`⚠️  ${fallback.reason}`);
    return { client: new MockLlmClient(fallback.reason), mock: true, warning: fallback.reason };
  }

  const providerLabel =
    llm.provider === 'ollama' ? '本地 Ollama' : llm.baseUrl.includes('deepseek') ? '云端 DeepSeek' : '云端 OpenAI 兼容';

  return {
    mock: false,
    client: new OpenAiCompatibleClient({
      provider: llm.provider,
      providerLabel,
      baseUrl: llm.baseUrl,
      apiKey: llm.apiKey,
      model: llm.model,
      temperature: llm.temperature,
      maxTokens: llm.maxTokens,
    }),
  };
}

export { OpenAiCompatibleClient } from './openai';
export { MockLlmClient } from './mock';
export { configureLlmTrace, isTraceEnabled, llmTraceDir } from './trace';
