import type { Agent } from '@z/shared';

interface ContextAssessment {
  level: 'normal' | 'warn' | 'high';
  label: string;
  hint?: string;
  percent: number | null;
  sourceLabel?: string;
  pendingBackgroundCount: number;
  turnCount: number;
}

export function formatTokenCount(tokens: number): string {
  if (tokens < 1_000) return String(tokens);
  if (tokens < 100_000) return Math.round(tokens / 100) / 10 + 'k';
  if (tokens < 1_000_000) return Math.round(tokens / 1_000) + 'k';
  return Math.round(tokens / 100_000) / 10 + 'M';
}

export function assessContext(agent: Agent): ContextAssessment {
  const { segmentTurnCount: turnCount, pendingBackgroundCount } = agent;
  const counts = { turnCount, pendingBackgroundCount };
  const usage = agent.contextUsage?.segmentIndex === agent.segmentIndex ? agent.contextUsage : null;

  if (usage?.pendingAfterCompaction) {
    return { ...counts, level: 'normal', percent: null, label: '压缩后待更新', sourceLabel: 'CLI 上报' };
  }

  if (usage?.usedTokens != null && usage.source !== 'turn_total') {
    const { usedTokens, windowTokens } = usage;
    const percent = windowTokens
      ? usage.percent ?? Math.min(100, Math.round(usedTokens / windowTokens * 1000) / 10)
      : null;
    const level = (percent ?? 0) >= 80 || usedTokens >= 100_000 ? 'high'
      : (percent ?? 0) >= 65 || usedTokens >= 80_000 ? 'warn' : 'normal';
    const hint = level === 'high' ? '上下文偏高，建议整理开启新段'
      : level === 'warn' ? '上下文渐满，可适时整理' : undefined;
    const used = formatTokenCount(usedTokens);
    if (!windowTokens || percent === null) {
      return { ...counts, level, hint, percent, label: '当前约 ' + used };
    }
    return {
      ...counts, level, hint, percent,
      label: `${used} / ${formatTokenCount(windowTokens)} (${Math.round(percent)}%)`,
      sourceLabel: usage.source === 'provider_reported' ? 'CLI 实测' : '最近请求',
    };
  }

  const level = turnCount >= 40 ? 'high' : turnCount >= 24 ? 'warn' : 'normal';
  return {
    ...counts, level, percent: null,
    label: turnCount > 0 ? `本段 ${turnCount} 条对话` : '新对话段',
    hint: level === 'high' ? '本段对话较长，建议整理开启新段'
      : level === 'warn' ? '对话渐长，可适时整理' : undefined,
  };
}
