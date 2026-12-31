import {
  NativeSkillCatalogSchema, type Agent, type DetectedProvider, type ModelCatalog, type NativeSkillCatalog, type ProviderId,
} from '@z/shared';
import { api } from './api';

let providers: DetectedProvider[] | undefined;
let pendingProviders: Promise<DetectedProvider[]> | undefined;
const models = new Map<string, ModelCatalog>();
let modelsVersion = 0;

export function getProvidersCache() { return providers; }
export function getPendingProviders() { return pendingProviders; }

// Discovery can outlive the modal. Reopening joins the same request, including a manual refresh.
export function requestProviders(refresh = false) {
  if (pendingProviders) return pendingProviders;
  if (refresh) clearModelsCache();
  const request = api<DetectedProvider[]>(refresh ? '/api/providers?refresh=1' : '/api/providers')
    .then(rows => {
      if (pendingProviders === request) providers = rows;
      return rows;
    })
    .finally(() => { if (pendingProviders === request) pendingProviders = undefined; });
  pendingProviders = request;
  return request;
}

export function modelsCacheKey(providerId: ProviderId, wslDistro?: string) {
  return providerId + ':' + (wslDistro ?? '');
}

export function getModelsCache(key: string) { return models.get(key); }
export function setModelsCache(key: string, catalog: ModelCatalog) { models.set(key, catalog); }
export function getModelsVersion() { return modelsVersion; }
export function clearModelsCache() {
  modelsVersion++;
  models.clear();
}

interface NativeEntry {
  key: string;
  catalog?: NativeSkillCatalog;
  loading: boolean;
  refreshing?: boolean;
}

let nativeSkills = new Map<string, NativeEntry>();
const nativeListeners = new Set<() => void>();

export function nativeSkillsCacheKey(agent: Agent) {
  const { providerId, wslDistro, command, args, model, reasoningEffort, serviceTier } = agent.adapterConfig;
  const runtimeRevision = agent.adapterType === 'claude_code' || agent.adapterType === 'acp' ? agent.updatedAt : undefined;
  return JSON.stringify([agent.id, agent.adapterType, providerId, wslDistro, command, args, model, reasoningEffort,
    serviceTier, agent.workspacePath, agent.worktreeEnabled, agent.worktreePath, agent.permissionMode, agent.segmentIndex,
    runtimeRevision]);
}

export function subscribeNativeSkills(listener: () => void) {
  nativeListeners.add(listener);
  return () => nativeListeners.delete(listener);
}

export function getNativeSkillsCache() { return nativeSkills; }

function publishNativeSkills(next: Map<string, NativeEntry>) {
  nativeSkills = next;
  nativeListeners.forEach(listener => listener());
}

export function evictNativeSkills(agentId: string) {
  if (!nativeSkills.has(agentId)) return;
  const next = new Map(nativeSkills);
  next.delete(agentId);
  publishNativeSkills(next);
}

export async function requestNativeSkills(agent: Agent, refresh = false) {
  const key = nativeSkillsCacheKey(agent);
  const cached = nativeSkills.get(agent.id);
  const current = cached?.key === key ? cached : undefined;
  if (current?.refreshing || (!refresh && (current?.loading || current?.catalog))) return;
  const entry = { key, loading: true, refreshing: refresh, catalog: current?.catalog };
  publishNativeSkills(new Map(nativeSkills).set(agent.id, entry));
  const path = '/api/agents/' + encodeURIComponent(agent.id) + '/native-skills';
  let catalog: NativeSkillCatalog | undefined;
  try {
    const result = NativeSkillCatalogSchema.parse(await api<unknown>(refresh ? path + '?refresh=1' : path));
    if (result.agentId === agent.id) catalog = result;
  } catch {}
  if (nativeSkills.get(agent.id) !== entry) return;
  publishNativeSkills(new Map(nativeSkills).set(agent.id, { key, catalog, loading: false }));
}

export function clearProviderCaches() {
  providers = undefined;
  pendingProviders = undefined;
  clearModelsCache();
  publishNativeSkills(new Map());
}
