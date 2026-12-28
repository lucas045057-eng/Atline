import type { ContextUsageSource, RunUsage } from '@z/shared';
import type { AdapterUsageUpdate } from './agentAdapter.js';

export function count(value: unknown) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

export function measurement(usedTokens: number | null, windowTokens: number | null,
  source: ContextUsageSource = 'provider_reported', totals: RunUsage = {}, reported?: number | null): AdapterUsageUpdate {
  const percent = reported ?? (usedTokens !== null && windowTokens
    ? Math.min(100, Math.round(usedTokens / windowTokens * 1000) / 10) : null);
  return {
    context: { usedTokens, windowTokens, percent, source, model: totals.model },
    usage: { ...totals, source, contextUsedTokens: usedTokens, contextWindowTokens: windowTokens, contextPercent: percent },
  };
}
