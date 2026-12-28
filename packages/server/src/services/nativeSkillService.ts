import {
  extractNativeSkillCommand, inferProviderId, NativeSkillCatalogSchema, NativeSkillSourceSchema,
  type Agent, type NativeSkill, type NativeSkillCatalog,
} from '@z/shared';
import { nativeSkillMetadata } from '../utils/nativeSkill.js';
import { discoverNativeSkills, type NativeSkillOptions } from './nativeSkillDiscovery.js';

export type { NativeSkillOptions };

interface CacheEntry {
  key: string;
  runtime: NativeSkill[];
  discovered?: ReturnType<typeof discoverNativeSkills>;
}

export function nativeSkillRuntimeKey(agent: Agent) {
  const { command, args, model, wslDistro, reasoningEffort, serviceTier } = agent.adapterConfig;
  return JSON.stringify([agent.adapterType, inferProviderId(agent), wslDistro, command, args, model, reasoningEffort,
    serviceTier, agent.workspacePath, agent.worktreePath, agent.permissionMode, agent.segmentIndex]);
}

function byPriority(skills: NativeSkill[]) {
  const order = NativeSkillSourceSchema.options;
  const result = new Map<string, NativeSkill>();
  for (const skill of skills) {
    const key = skill.command.toLowerCase();
    const previous = result.get(key);
    if (!previous || order.indexOf(skill.source) < order.indexOf(previous.source)) result.set(key, skill);
  }
  return [...result.values()].sort((a, b) => a.command.localeCompare(b.command));
}

export class NativeSkillService {
  private readonly cache = new Map<string, CacheEntry>();

  constructor(private readonly options: NativeSkillOptions = {}) {}

  clear(agentId: string) {
    this.cache.delete(agentId);
  }

  private entry(agentId: string, key: string): CacheEntry {
    const current = this.cache.get(agentId);
    if (current?.key === key) return current;
    const entry = { key, runtime: [] };
    this.cache.set(agentId, entry);
    return entry;
  }

  recordRuntimeCommands(agentId: string, runtimeKey: string, skills: NativeSkill[]): void {
    this.entry(agentId, runtimeKey).runtime = skills.flatMap(skill =>
      nativeSkillMetadata({ ...skill, source: 'runtime' }) ?? []);
  }

  async listForAgent(agent: Agent, options: { refresh?: boolean } = {}): Promise<NativeSkillCatalog> {
    if (options.refresh) this.clear(agent.id);
    const entry = this.entry(agent.id, nativeSkillRuntimeKey(agent));
    const { skills, hidden } = await (entry.discovered ??= discoverNativeSkills(agent, this.options));
    const runtime = entry.runtime.filter(skill => !hidden.has(skill.command.toLowerCase()));
    const providerId = inferProviderId(agent);
    return NativeSkillCatalogSchema.parse({
      agentId: agent.id, providerId, wslDistro: agent.adapterConfig.wslDistro,
      syntax: providerId === 'codex' ? 'dollar' : providerId === 'pi' ? 'pi_skill' : 'slash',
      skills: byPriority([...runtime, ...skills]),
    });
  }

  async resolveForRun(agent: Agent, promptText: string, excludedSlugs?: ReadonlySet<string>) {
    if (!/[/$]/.test(promptText)) return;
    const { skills, syntax } = await this.listForAgent(agent);
    const excluded = new Set(Array.from(excludedSlugs ?? [], slug => slug.toLowerCase()));
    const commands = skills.map(skill => skill.command).filter(command => !excluded.has(command.toLowerCase()));
    if (syntax === 'pi_skill') commands.push(...commands.map(command => 'skill:' + command));
    const match = extractNativeSkillCommand(promptText, commands);
    if (!match) return;
    if (syntax === 'pi_skill') match.command = match.command.replace(/^skill:/i, '');
    return match;
  }
}
