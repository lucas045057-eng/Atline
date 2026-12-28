import fs from 'node:fs/promises';
import { homedir } from 'node:os';
import { extname, isAbsolute, join, relative, win32 } from 'node:path';
import { inferProviderId, parseSkillMarkdown, type Agent, type NativeSkill, type NativeSkillSource } from '@z/shared';
import { z } from 'zod';
import { nativeSkillMetadata } from '../utils/nativeSkill.js';
import { isValidWslDistro, isWindowsDrivePath, probeWslDistro, wslUncPath } from '../utils/wsl.js';
import { tomlLines } from './modelCatalog.js';

export interface NativeSkillOptions {
  home?: string;
  probeWslDistro?: typeof probeWslDistro;
}

const manifest = z.object({ name: z.string().trim().min(1) });
const installation = z.object({ installPath: z.string() }).catch({ installPath: '' });
const installed = z.object({ plugins: z.record(z.string(), z.array(installation).catch([])) });

async function readMetadata(path: string, home?: string) {
  try {
    const target = await fs.realpath(path);
    if (extname(target).toLowerCase() !== extname(path)) return;
    if (home) {
      const expected = join(await fs.realpath(home), relative(home, path));
      if (relative(expected, target)) return;
    }
    const info = await fs.stat(target);
    if (!info.isFile() || info.size > 2 * 1024 * 1024) return;
    return await fs.readFile(target, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return '';
  }
}

async function json(path: string): Promise<unknown> {
  const data = await readMetadata(path);
  if (!data) return;
  try { return JSON.parse(data); } catch { return undefined; }
}

function codexPluginSettings(toml: string) {
  const plugins = new Map<string, boolean>();
  let key: string | undefined;
  for (const raw of tomlLines(toml)) {
    const line = raw.trim();
    if (line.startsWith('[')) {
      key = line.match(/^\[\s*plugins\s*\.\s*(["'])([^"']+)\1\s*\]\s*(?:#.*)?$/)?.[2];
      if (key) plugins.set(key, false);
    } else if (key) {
      const enabled = line.match(/^enabled\s*=\s*(true|false)\s*(?:#.*)?$/);
      if (enabled) plugins.set(key, enabled[1] === 'true');
    }
  }
  return plugins;
}

function isPluginDirectoryName(name: string) {
  return name !== 'node_modules' && /^[\p{L}\p{N}_-][\p{L}\p{N}_.-]*$/u.test(name);
}

type Metadata = Omit<ReturnType<typeof parseSkillMarkdown>, 'content'>;
const openings = ['---\n', '---\r\n', '\uFEFF---\n', '\uFEFF---\r\n'].map(s => Buffer.from(s));

async function frontmatter(path: string): Promise<Metadata | undefined> {
  if (!(await fs.stat(path)).isFile()) return;
  const file = await fs.open(path, 'r');
  try {
    const bytes = Buffer.alloc(8192);
    let end = 0;
    while (true) {
      if (!(await file.read(bytes, end, 1)).bytesRead) return {};
      const head = bytes.subarray(0, ++end);
      const opening = openings.find(s => s.subarray(0, end).equals(head));
      if (!opening) return {};
      if (opening.length === end) break;
    }
    let tail = '\n';
    while (end < bytes.length) {
      const partial = /\n(?:-{0,2}|\.{0,2})$/.exec(tail)?.[0].length ?? 0;
      const count = Math.min(bytes.length - end, 4 - partial);
      const { bytesRead } = await file.read(bytes, end, count);
      if (!bytesRead) return;
      end += bytesRead;
      tail = bytes.toString('latin1', end - 4, end);
      if (tail !== '\n---' && tail !== '\n...') continue;
      const header = bytes.toString('utf8', 0, end - 3) + '---';
      while (end < bytes.length) {
        if (!(await file.read(bytes, end, 1)).bytesRead || bytes[end++] === 10) return parseSkillMarkdown(header);
        if (![9, 13, 32].includes(bytes[end - 1]!)) return;
      }
    }
  } finally {
    await file.close();
  }
}

async function directories(path: string, visited?: Set<string>) {
  try {
    if (!(await fs.stat(path)).isDirectory()) return [];
    if (visited) {
      const target = await fs.realpath(path);
      if (visited.has(target)) return [];
      visited.add(target);
    }
    return (await fs.readdir(path, { withFileTypes: true }))
      .filter(entry => !entry.name.startsWith('.') && (entry.isDirectory() || entry.isSymbolicLink()))
      .map(entry => entry.name).sort();
  } catch { return []; }
}

export async function discoverNativeSkills(
  agent: Pick<Agent, 'adapterType' | 'adapterConfig' | 'workspacePath'>, options: NativeSkillOptions,
) {
  const skills: NativeSkill[] = [];
  const hidden = new Set<string>();
  const id = inferProviderId(agent);
  const distro = agent.adapterConfig.wslDistro;
  if (!id || (distro && !isValidWslDistro(distro))) return { skills, hidden };
  const path = distro ? win32.join : join;
  const home = distro
    ? await (options.probeWslDistro ?? probeWslDistro)(distro).then(p => wslUncPath(distro, p.home)).catch(() => undefined)
    : options.home ?? homedir();
  const workspace = distro && !isWindowsDrivePath(agent.workspacePath)
    ? wslUncPath(distro, agent.workspacePath) : agent.workspacePath;
  async function scan(source: NativeSkillSource, relative: string, base = source === 'project' ? workspace : home, plugin?: string) {
    if (!base) return;
    const dir = path(base, relative);
    const folders = await directories(dir);
    const read = async (folder: string) => {
      const fields = await frontmatter(path(dir, folder, 'SKILL.md')).catch(() => undefined);
      if (!fields) return;
      const name = fields.name ?? folder;
      const command = plugin && id === 'claude_code' ? plugin + ':' + name : name;
      const skill = nativeSkillMetadata({ name, command, source, plugin, description: fields.description });
      if (fields.userInvocable !== false) return skill;
      if (skill) hidden.add(skill.command.toLowerCase());
    };
    for (let i = 0; i < folders.length; i += 8) {
      const batch = await Promise.all(folders.slice(i, i + 8).map(read));
      for (const skill of batch) if (skill) skills.push(skill);
    }
  }

  async function claudePlugins(base: string) {
    const registry = installed.safeParse(await json(path(base, '.claude/plugins/installed_plugins.json')));
    if (!registry.success) return;
    for (const [key, entries] of Object.entries(registry.data.plugins)) {
      for (const { installPath } of entries) {
        const dir = distro ? wslUncPath(distro, installPath) : installPath;
        if (!dir || (!distro && !isAbsolute(dir))) continue;
        const plugin = manifest.safeParse(await json(path(dir, '.claude-plugin/plugin.json')));
        const name = plugin.data?.name ?? key.split('@')[0];
        if (name) await scan('plugin', 'skills', dir, name);
      }
    }
  }

  async function codexPlugins(base: string) {
    const config = await readMetadata(path(base, '.codex/config.toml'), base);
    if (config === undefined) return;
    const plugins = codexPluginSettings(config);
    const visited = new Set<string>();
    async function visit(dir: string, parts: string[]) {
      const names = await directories(dir, visited);
      if (parts.length && names.includes('skills')) {
        const plugin = manifest.safeParse(await json(path(dir, '.codex-plugin/plugin.json')));
        const version = parts.length >= 3 || (parts.length > 1 && /^v?\d+\./.test(parts.at(-1)!));
        const fallback = parts.at(version ? -2 : -1);
        await scan('plugin', 'skills', dir, plugin.data?.name ?? fallback);
        return;
      }
      if (parts.length >= 4) return;
      for (const name of names) if (name !== 'node_modules') await visit(path(dir, name), [...parts, name]);
    }
    const cache = path(base, '.codex/plugins/cache');
    if (!plugins.size) return visit(cache, []);
    for (const [key, enabled] of plugins) {
      if (!enabled) continue;
      const parts = key.split('@').reverse();
      if (parts.length !== 2 || !parts.every(isPluginDirectoryName)) continue;
      await visit(path(cache, ...parts), parts);
    }
  }

  if (id !== 'claude_code') await scan('shared', '.agents/skills');
  switch (id) {
    case 'claude_code':
      await scan('user', '.claude/skills');
      await scan('project', '.claude/skills');
      if (home) await claudePlugins(home);
      break;
    case 'codex':
      await scan('user', '.codex/skills');
      await scan('builtin', '.codex/skills/.system');
      await scan('project', '.codex/skills');
      await scan('project', '.agents/skills');
      if (home) await codexPlugins(home);
      break;
    case 'antigravity':
      await scan('user', '.gemini/config/skills');
      await scan('builtin', '.gemini/antigravity/builtin/skills');
      await scan('project', '.agents/skills');
      await scan('project', '.gemini/skills');
      if (home) {
        const plugins = path(home, '.gemini/config/plugins');
        for (const plugin of await directories(plugins)) await scan('plugin', 'skills', path(plugins, plugin), plugin);
      }
      break;
    case 'codebuddy':
      await scan('user', '.codebuddy/skills');
      await scan('project', '.codebuddy/skills');
      break;
    case 'kimi_code':
      await scan('user', '.kimi/skills');
      await scan('user', '.kimi-code/skills');
      break;
    case 'pi':
      await scan('user', '.pi/agent/skills');
      await scan('project', '.pi/skills');
  }
  return { skills, hidden };
}
