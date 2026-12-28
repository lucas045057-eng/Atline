import { useEffect, useSyncExternalStore } from 'react';
import type { Agent, NativeSkill, NativeSkillCatalog } from '@z/shared';
import { getNativeSkillsCache, nativeSkillsCacheKey, requestNativeSkills, subscribeNativeSkills } from './providerCache';

export interface NativeSkillItem extends NativeSkill {
  targets: { agent: Agent; syntax: NativeSkillCatalog['syntax']; skill: NativeSkill }[];
}

export function useNativeSkills(agents: Agent[]) {
  const targets = agents.filter(agent => agent.lifecycleStatus !== 'archived');
  const keys = targets.map(nativeSkillsCacheKey);
  const cache = useSyncExternalStore(subscribeNativeSkills, () => targets.length ? getNativeSkillsCache() : null);

  const signature = JSON.stringify(keys);
  useEffect(() => {
    for (const agent of targets) void requestNativeSkills(agent);
  }, [signature]);

  const merged = new Map<string, NativeSkillItem>();
  let loading = false;
  targets.forEach((agent, index) => {
    const entry = cache?.get(agent.id);
    if (!entry || entry.key !== keys[index]) {
      loading = true;
      return;
    }
    loading ||= entry.loading;
    if (!entry.catalog) return;
    for (const skill of entry.catalog.skills) {
      const target = { agent, syntax: entry.catalog.syntax, skill };
      const key = skill.command.toLowerCase();
      const other = merged.get(key);
      if (other) other.targets.push(target);
      else merged.set(key, { ...skill, targets: [target] });
    }
  });

  function refresh() {
    for (const agent of targets) void requestNativeSkills(agent, true);
  }
  return { skills: [...merged.values()], loading, refresh };
}
