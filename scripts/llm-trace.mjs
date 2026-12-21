#!/usr/bin/env node
/**
 * LLM trace 查看器。
 *
 * 用法（在仓库任意位置都行，脚本自己找根目录）：
 *   node scripts/llm-trace.mjs             最近 1 轮对话
 *   node scripts/llm-trace.mjs --turns 5   最近 5 轮
 *   node scripts/llm-trace.mjs --tag memory
 *   node scripts/llm-trace.mjs --full      不截断 system / 正文
 *   node scripts/llm-trace.mjs --raw       原样 JSON
 *   node scripts/llm-trace.mjs --follow    持续看新调用
 *
 * 数据来自 data/logs/llm-trace/llm-trace-YYYYMMDD.jsonl，需要启动时设置 LLM_TRACE=1。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const traceDir = path.join(root, 'data', 'logs', 'llm-trace');

const argv = process.argv.slice(2);
const has = (name) => argv.includes(`--${name}`);
const value = (name, fallback) => {
  const index = argv.indexOf(`--${name}`);
  return index >= 0 && argv[index + 1] && !argv[index + 1].startsWith('--') ? argv[index + 1] : fallback;
};

const FULL = has('full');
const RAW = has('raw');
const FOLLOW = has('follow');
const TAG = value('tag', '');
const TURNS = has('all') ? Infinity : Math.max(1, Number(value('turns', '1')) || 1);

const useColor = Boolean(process.stdout.isTTY);
const C = {
  dim: (s) => (useColor ? `\x1b[90m${s}\x1b[0m` : s),
  bold: (s) => (useColor ? `\x1b[1m${s}\x1b[0m` : s),
  cyan: (s) => (useColor ? `\x1b[36m${s}\x1b[0m` : s),
  green: (s) => (useColor ? `\x1b[32m${s}\x1b[0m` : s),
  yellow: (s) => (useColor ? `\x1b[33m${s}\x1b[0m` : s),
  red: (s) => (useColor ? `\x1b[31m${s}\x1b[0m` : s),
};

function listFiles() {
  if (!fs.existsSync(traceDir)) return [];
  return fs
    .readdirSync(traceDir)
    .filter((name) => /^llm-trace-\d{8}\.jsonl$/.test(name))
    .sort()
    .map((name) => path.join(traceDir, name));
}

function readAll() {
  const records = [];
  for (const file of listFiles()) {
    let text = '';
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try {
        records.push(JSON.parse(line));
      } catch {
        /* 半行：正在写入，下次再读 */
      }
    }
  }
  return records;
}

function timeOf(iso) {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return String(iso);
  return date.toLocaleString('zh-CN', { hour12: false });
}

function truncate(text, limit) {
  const value = String(text ?? '');
  if (FULL || value.length <= limit) return value;
  return `${value.slice(0, limit)}\n${C.dim(`…（已截断，共 ${value.length} 字；--full 看全文）`)}`;
}

function indent(text, prefix = '    ') {
  return String(text ?? '')
    .split('\n')
    .map((line) => prefix + line)
    .join('\n');
}

function contentOf(message) {
  const content = message?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (part?.type === 'text') return part.text ?? '';
        if (part?.type === 'image_url') return '[图片]';
        return JSON.stringify(part);
      })
      .join('\n');
  }
  return content == null ? '' : JSON.stringify(content);
}

function printMessages(record) {
  const messages = record.request?.messages ?? [];
  console.log(C.cyan('  ── 发送 ──'));
  messages.forEach((message, index) => {
    const role = message?.role ?? '?';
    const content = contentOf(message);
    const limit = role === 'system' ? 1200 : 8000;
    console.log(`  ${C.bold(`[${role}]`)} ${C.dim(`${content.length} 字`)}`);
    if (content.trim()) console.log(indent(truncate(content, limit)));
    if (Array.isArray(message?.tool_calls) && message.tool_calls.length > 0) {
      for (const call of message.tool_calls) {
        console.log(
          C.dim(`    tool_call ${call?.function?.name ?? '?'} ${String(call?.function?.arguments ?? '').slice(0, 300)}`),
        );
      }
    }
    if (index < messages.length - 1) console.log('');
  });
}

function printResponse(record) {
  const response = record.response ?? {};
  console.log(C.cyan('  ── 回复 ──'));
  if (response.error) console.log(C.red(`  ERROR ${response.error}`));
  const text = String(response.text ?? '');
  if (text) {
    const pretty = text.replace(/\[\[\s*bubble\s*\]\]/gi, '\n  ┄┄ 气泡断点 ┄┄\n');
    console.log(indent(truncate(pretty, 8000)));
  } else if (!response.error) {
    console.log(C.dim('  （没有文本，可能只调用了工具）'));
  }
  if (Array.isArray(response.toolCalls) && response.toolCalls.length > 0) {
    console.log(C.yellow('  tool_calls:'));
    for (const call of response.toolCalls) {
      console.log(indent(`${call.name ?? '?'} ${call.argumentsText ?? ''}`, '    '));
    }
  }
  const usage = response.usage;
  const usageText = usage
    ? `prompt ${usage.prompt_tokens ?? usage.promptTokens ?? '?'} / completion ${
        usage.completion_tokens ?? usage.completionTokens ?? '?'
      }`
    : '';
  console.log(
    C.dim(
      `  finish=${response.finishReason ?? '?'} · 首包 ${response.firstChunkMs ?? '?'}ms · 总 ${
        response.durationMs ?? '?'
      }ms${usageText ? ` · ${usageText}` : ''}${response.retriedNoStreamOptions ? ' · 已去掉 stream_options 重试' : ''}`,
    ),
  );
}

function printRecord(record, index) {
  const tag = record.tag ?? 'chat';
  const meta = record.meta ?? {};
  const round = typeof meta.round === 'number' ? ` · round ${meta.round}` : '';
  console.log(
    C.bold(
      `\n  #${index + 1} ${tag} · ${record.model ?? '?'}${round} · ${record.response?.durationMs ?? '?'}ms`,
    ),
  );
  const tools = record.params?.tools;
  if (Array.isArray(tools) && tools.length > 0) {
    console.log(
      C.dim(`  tools: ${tools.map((tool) => tool?.function?.name ?? tool?.name ?? '?').join(', ')}`),
    );
  }
  printMessages(record);
  printResponse(record);
}

function printRaw(records) {
  for (const record of records) console.log(JSON.stringify(record, null, 2));
}

function groupRecords(records) {
  const map = new Map();
  for (const record of records) {
    const key = record.turnId ? `turn:${record.turnId}` : `single:${record.id ?? Math.random()}`;
    const group = map.get(key) ?? { key, records: [] };
    group.records.push(record);
    map.set(key, group);
  }
  for (const group of map.values()) {
    group.records.sort((a, b) => {
      const ra = Number(a.meta?.round ?? 0);
      const rb = Number(b.meta?.round ?? 0);
      if (ra !== rb) return ra - rb;
      return String(a.at ?? '').localeCompare(String(b.at ?? ''));
    });
    group.at = group.records[group.records.length - 1]?.at ?? '';
    group.tag = group.records[0]?.tag ?? '';
    group.hasChat = group.records.some((record) => record.tag === 'chat');
  }
  return [...map.values()].sort((a, b) => String(a.at).localeCompare(String(b.at)));
}

function printGroup(group) {
  const first = group.records[0] ?? {};
  const meta = first.meta ?? {};
  const persona = meta.personaId ? ` · ${meta.personaId}` : '';
  const title = group.hasChat ? '对话' : first.tag || '调用';
  console.log(C.dim('─'.repeat(78)));
  console.log(
    C.bold(`${title} · ${timeOf(group.at)}${persona} · ${group.records.length} 次模型调用`),
  );
  group.records.forEach((record, index) => printRecord(record, index));
  console.log('');
}

function main() {
  let records = readAll();
  if (TAG) records = records.filter((record) => record.tag === TAG);
  if (records.length === 0) {
    console.log(C.yellow('还没有 trace 记录。'));
    console.log(C.dim(`目录：${traceDir}`));
    console.log(C.dim('启动时设置 LLM_TRACE=1（桌面壳/后端都读同一个 .env 或进程环境变量）。'));
    return;
  }
  if (RAW) {
    const groups = groupRecords(records).slice(-TURNS);
    printRaw(groups.flatMap((group) => group.records));
    return;
  }
  let groups = groupRecords(records);
  if (!TAG) {
    // 默认的「最近 N 轮」指对话轮次；没有对话记录时才退回所有调用
    const chatGroups = groups.filter((group) => group.hasChat);
    if (chatGroups.length > 0) groups = chatGroups;
  }
  groups.slice(-TURNS).forEach(printGroup);
}

function follow() {
  const seen = new Map();
  const readNew = (file) => {
    let stat;
    try {
      stat = fs.statSync(file);
    } catch {
      return;
    }
    const offset = seen.get(file) ?? stat.size;
    if (stat.size <= offset) {
      seen.set(file, stat.size);
      return;
    }
    const fd = fs.openSync(file, 'r');
    const buffer = Buffer.alloc(stat.size - offset);
    fs.readSync(fd, buffer, 0, buffer.length, offset);
    fs.closeSync(fd);
    seen.set(file, stat.size);
    for (const line of buffer.toString('utf8').split('\n')) {
      if (!line.trim()) continue;
      try {
        const record = JSON.parse(line);
        if (!TAG || record.tag === TAG) printRecord(record, 0);
      } catch {
        /* 半行 */
      }
    }
  };

  console.log(C.dim(`跟踪 ${traceDir}（Ctrl+C 退出）`));
  const initial = listFiles();
  for (const file of initial) {
    try {
      seen.set(file, fs.statSync(file).size);
    } catch {
      /* 忽略 */
    }
  }
  setInterval(() => {
    for (const file of listFiles()) readNew(file);
  }, 500);
}

if (FOLLOW) follow();
else main();
