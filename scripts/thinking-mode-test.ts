/**
 * 思考开关适配 + 400 兼容兜底的回归测试（不依赖外网）。
 *
 *  1. 不同服务商/模型映射到不同字段：
 *     DeepSeek → thinking.type、百炼 → enable_thinking、
 *     GLM → thinking.type、Ollama → reasoning_effort=none、
 *     OpenAI 推理模型 → reasoning_effort=minimal；
 *  2. 服务商 400 拒绝 thinking 字段时，客户端去掉字段重试一次，请求仍能成功。
 *
 * 用法：npx tsx scripts/thinking-mode-test.ts
 */
import http from 'node:http';
import { OpenAiCompatibleClient, thinkingFields } from '../packages/core/src/llm/openai';

let failures = 0;
function check(name: string, ok: boolean, extra = ''): void {
  console.log((ok ? '  ✅ ' : '  ❌ ') + name + (extra ? ' — ' + extra : ''));
  if (!ok) failures += 1;
}

const same = (actual: Record<string, unknown>, expected: Record<string, unknown>): boolean =>
  JSON.stringify(actual) === JSON.stringify(expected);

console.log('\n[1] 参数映射');
check(
  'DeepSeek 关闭思考 → thinking.type=disabled',
  same(
    thinkingFields('disabled', {
      provider: 'openai',
      baseUrl: 'https://api.deepseek.com/v1',
      model: 'deepseek-flash',
    }),
    { thinking: { type: 'disabled' } },
  ),
);
check(
  '百炼 / 通义 → enable_thinking=false',
  same(
    thinkingFields('disabled', {
      provider: 'openai',
      baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      model: 'qwen-plus',
    }),
    { enable_thinking: false },
  ),
);
check(
  '智谱 GLM → thinking.type=disabled',
  same(
    thinkingFields('disabled', {
      provider: 'openai',
      baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
      model: 'glm-4.6',
    }),
    { thinking: { type: 'disabled' } },
  ),
);
check(
  'Ollama / 本地 → reasoning_effort=none',
  same(
    thinkingFields('disabled', {
      provider: 'ollama',
      baseUrl: 'http://127.0.0.1:11434/v1',
      model: 'qwen3:8b',
    }),
    { reasoning_effort: 'none' },
  ),
);
check(
  'OpenAI 推理模型 → reasoning_effort=minimal',
  same(
    thinkingFields('disabled', {
      provider: 'openai',
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-5',
    }),
    { reasoning_effort: 'minimal' },
  ),
);
check(
  'OpenAI 普通模型不加字段',
  same(
    thinkingFields('disabled', {
      provider: 'openai',
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-4o',
    }),
    {},
  ),
);
check(
  '未知中转按 DeepSeek 风格试探',
  same(
    thinkingFields('disabled', {
      provider: 'openai',
      baseUrl: 'https://proxy.example.com/v1',
      model: 'custom-model',
    }),
    { thinking: { type: 'disabled' } },
  ),
);

console.log('\n[2] 400 拒绝思考字段时去掉重试');
const bodies: Array<Record<string, unknown>> = [];
const server = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (chunk) => {
    raw += chunk;
  });
  req.on('end', () => {
    bodies.push(JSON.parse(raw) as Record<string, unknown>);
    if (bodies.length === 1) {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Unknown parameter: thinking' } }));
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: {"choices":[{"delta":{"content":"ok"},"finish_reason":null}]}\n\n');
    res.write('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n');
    res.write('data: [DONE]\n\n');
    res.end();
  });
});
await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
const address = server.address();
const port = typeof address === 'object' && address ? address.port : 0;

try {
  const client = new OpenAiCompatibleClient({
    provider: 'openai',
    providerLabel: 'test',
    baseUrl: `http://127.0.0.1:${port}/v1`,
    apiKey: 'test',
    model: 'unknown-model',
    temperature: 0.2,
    maxTokens: 100,
  });

  let text = '';
  for await (const chunk of client.chat([{ role: 'user', content: 'hi' }], { thinking: 'disabled' })) {
    if (chunk.text) text += chunk.text;
  }

  check('第一次请求带了本机思考开关', bodies[0]?.reasoning_effort === 'none', JSON.stringify(bodies[0]?.reasoning_effort));
  check('第二次请求去掉了该字段', bodies[1] !== undefined && bodies[1].reasoning_effort === undefined);
  check('重试后拿到正文', text === 'ok', text);
} finally {
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

console.log(failures === 0 ? '\n全部通过。' : `\n${failures} 项失败。`);
if (failures > 0) process.exitCode = 1;
