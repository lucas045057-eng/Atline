import type { ContextUsage } from '@z/shared';
import { expect, it } from 'vitest';
import { assessContext, formatTokenCount } from '../src/contextMeter';
import { agent } from './fixtures';

const usage: ContextUsage = {
  segmentIndex: 1, measuredAt: '2026-12-19T01:30:00.000Z', source: 'provider_reported',
  usedTokens: 86_400, windowTokens: 200_000,
};

it.each([
  [0, '0'], [850, '850'], [999, '999'], [1_000, '1k'], [86_000, '86k'], [86_400, '86.4k'],
  [100_000, '100k'], [131_500, '132k'], [1_000_000, '1M'], [1_240_000, '1.2M'],
] as const)('精简显示 %i 个 token', (tokens, expected) => {
  expect(formatTokenCount(tokens)).toBe(expected);
});

it('保留实际占比的小数，标签取整，并带上本段对话和待同步数量', () => {
  expect(assessContext(agent({ contextUsage: usage, segmentTurnCount: 6, pendingBackgroundCount: 2 }))).toEqual({
    level: 'warn', label: '86.4k / 200k (43%)', percent: 43.2, sourceLabel: 'CLI 实测',
    hint: '上下文渐满，可适时整理', turnCount: 6, pendingBackgroundCount: 2,
  });
});

it('优先使用已上报的占比，标明最近请求', () => {
  const contextUsage = { ...usage, source: 'last_model_request', usedTokens: 50_000, percent: 80.5 } as const;
  expect(assessContext(agent({ contextUsage }))).toMatchObject({
    percent: 80.5, label: '50k / 200k (81%)', level: 'high', sourceLabel: '最近请求',
    hint: '上下文偏高，建议整理开启新段',
  });
});

it.each([
  [0, 100_000, 0, 'normal'], [64_900, 100_000, 64.9, 'normal'], [65_000, 100_000, 65, 'warn'],
  [79_900, 100_000, 79.9, 'warn'], [40_000, 50_000, 80, 'high'], [60_000, 50_000, 100, 'high'],
  [79_999, 200_000, 40, 'normal'], [80_000, 200_000, 40, 'warn'], [100_000, 200_000, 50, 'high'],
] as const)('按占比或绝对用量判断 %i / %i 的等级', (usedTokens, windowTokens, percent, level) => {
  const contextUsage = { ...usage, usedTokens, windowTokens };
  expect(assessContext(agent({ contextUsage }))).toMatchObject({ percent, level });
});

it.each([
  [0, '当前约 0', 'normal', undefined],
  [80_000, '当前约 80k', 'warn', '上下文渐满，可适时整理'],
  [100_000, '当前约 100k', 'high', '上下文偏高，建议整理开启新段'],
] as const)('窗口未知时只按已用量 %i 判断，不显示占比', (usedTokens, label, level, hint) => {
  const contextUsage = { ...usage, usedTokens, windowTokens: null };
  const result = assessContext(agent({ contextUsage, segmentTurnCount: 40 }));
  expect(result).toMatchObject({ percent: null, level, label });
  expect(result.hint).toBe(hint);
});

it('压缩后等待新用量时不沿用旧读数或对话长度告警', () => {
  const contextUsage = { ...usage, pendingAfterCompaction: true };
  expect(assessContext(agent({ contextUsage, segmentTurnCount: 45 }))).toEqual({
    level: 'normal', label: '压缩后待更新', sourceLabel: 'CLI 上报', percent: null,
    turnCount: 45, pendingBackgroundCount: 0,
  });
});

it.each([[null, null], [120_000, 200_000]])('Codex 单轮累计量（%j）不能作为上下文占比', (usedTokens, windowTokens) => {
  const contextUsage = { ...usage, source: 'turn_total', usedTokens, windowTokens } as const;
  expect(assessContext(agent({ contextUsage, segmentTurnCount: 16 }))).toMatchObject({
    label: '本段 16 条对话', percent: null, level: 'normal',
  });
});

it.each([
  [0, '新对话段', 'normal', undefined], [23, '本段 23 条对话', 'normal', undefined],
  [24, '本段 24 条对话', 'warn', '对话渐长，可适时整理'],
  [40, '本段 40 条对话', 'high', '本段对话较长，建议整理开启新段'],
] as const)('无用量时按本段 %i 条对话判断', (segmentTurnCount, label, level, hint) => {
  const result = assessContext(agent({ segmentTurnCount, contextUsage: null }));
  expect(result).toMatchObject({ label, level, percent: null, turnCount: segmentTurnCount });
  expect(result.hint).toBe(hint);
});

it('新段忽略上段的用量', () => {
  expect(assessContext(agent({ segmentIndex: 2, contextUsage: usage }))).toEqual({
    level: 'normal', label: '新对话段', percent: null, turnCount: 0, pendingBackgroundCount: 0,
  });
});
