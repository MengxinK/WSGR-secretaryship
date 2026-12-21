import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Logger, PluginUiEntry, RPModule } from '@secretaryship/shared';

/**
 * 插件加载器。
 *
 * 约定（详见 plugins/README.md）：
 *   plugins/<id>/
 *     plugin.json   { id, name, version, apiVersion, entry, ui? }
 *     index.mjs     export function createModule(): RPModule
 *     ui/           可选的设置页面
 *
 * 任何一步失败都只跳过当前插件并记一条警告，绝不影响主程序启动。
 */

export const SUPPORTED_API_VERSIONS = [1] as const;

export interface LoadedPlugins {
  modules: RPModule[];
  uis: PluginUiEntry[];
}

interface PluginManifest {
  id: string;
  name?: string;
  version?: string;
  apiVersion?: number;
  entry?: string;
  ui?: string;
  description?: string;
}

const ID_PATTERN = /^[a-z0-9][a-z0-9._-]*$/i;

export async function loadPlugins(rootDir: string, log: Logger): Promise<LoadedPlugins> {
  const result: LoadedPlugins = { modules: [], uis: [] };
  const pluginsDir = path.join(rootDir, 'plugins');

  let entries: string[];
  try {
    entries = await fs.readdir(pluginsDir);
  } catch {
    // 没有 plugins/ 目录是完全正常的
    return result;
  }

  for (const name of entries.sort()) {
    if (name.startsWith('.') || name.startsWith('_')) continue;

    const base = path.join(pluginsDir, name);
    try {
      const stat = await fs.stat(base);
      if (!stat.isDirectory()) continue;

      const manifest = JSON.parse(await fs.readFile(path.join(base, 'plugin.json'), 'utf8')) as PluginManifest;
      if (!manifest.id || !ID_PATTERN.test(manifest.id)) {
        log.warn(`插件 ${name} 的 id 不合法，已跳过`);
        continue;
      }
      if (manifest.id !== name) {
        log.warn(`插件 ${name} 的 id（${manifest.id}）与文件夹名不一致，已跳过`);
        continue;
      }
      if (!manifest.apiVersion || !SUPPORTED_API_VERSIONS.includes(manifest.apiVersion as 1)) {
        log.warn(`插件 ${name} 需要 apiVersion ${manifest.apiVersion}，当前只支持 ${SUPPORTED_API_VERSIONS.join(' / ')}，已跳过`);
        continue;
      }

      const entry = path.join(base, manifest.entry ?? 'index.mjs');
      if (!entry.startsWith(base + path.sep)) {
        log.warn(`插件 ${name} 的入口路径越界，已跳过`);
        continue;
      }

      const loaded = (await import(pathToFileURL(entry).href)) as {
        createModule?: () => RPModule;
        default?: () => RPModule;
      };
      const create = loaded.createModule ?? loaded.default;
      if (typeof create !== 'function') {
        log.warn(`插件 ${name} 没有导出 createModule()，已跳过`);
        continue;
      }

      const module = create();
      if (!module || typeof module.id !== 'string' || module.id === '') {
        log.warn(`插件 ${name} 的 createModule() 没有返回带 id 的模块，已跳过`);
        continue;
      }

      result.modules.push(module);
      log.info(`已加载插件 ${manifest.id}${manifest.version ? ' v' + manifest.version : ''}`);

      if (manifest.ui) {
        const uiDir = path.join(base, path.dirname(manifest.ui));
        const page = path.basename(manifest.ui);
        result.uis.push({
          id: manifest.id,
          name: manifest.name ?? manifest.id,
          uiDir,
          url: `/plugins/${manifest.id}/${page}`,
        });
      }
    } catch (err) {
      log.warn(`插件 ${name} 加载失败，已跳过`, err);
    }
  }

  return result;
}
