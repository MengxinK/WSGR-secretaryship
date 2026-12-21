import { bootApp } from '@secretaryship/preset';
import type { LlmProvider } from '@secretaryship/core';

const argv = process.argv.slice(2);
const providerArg = argv.find((arg) => arg.startsWith('--provider='))?.split('=')[1];
const portArg = argv.find((arg) => arg.startsWith('--port='))?.split('=')[1];
const provider = argv.includes('--mock') ? 'mock' : (providerArg as LlmProvider | undefined);

const app = await bootApp({
  provider,
  port: portArg ? Number(portArg) : undefined,
});

const shutdown = async (signal: string): Promise<void> => {
  app.log.info(`收到 ${signal}，正在关闭…`);
  await app.registry.disposeAll();
  await app.server.close();
  process.exit(0);
};

process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
