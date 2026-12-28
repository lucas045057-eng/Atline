import { useEffect, useState } from 'react';
import type { Agent, RolloverPreviewResponse } from '@z/shared';
import { Layers, RefreshCw } from 'lucide-react';
import { errorText, post } from './api';
import { assessContext } from './contextMeter';
import { Modal, ModalExit } from './ui';
import './agents.css';

interface ContextProps {
  agent: Agent;
  busy: boolean;
  onUpdated: (agent: Agent) => void;
}

function RolloverModal({ agent, busy, onUpdated, onClose }: ContextProps & { onClose: () => void }) {
  const path = '/api/agents/' + encodeURIComponent(agent.id) + '/rollover';
  const counts = { turns: agent.segmentTurnCount, pending: agent.pendingBackgroundCount };
  const [requested, setRequested] = useState(counts);
  const [preview, setPreview] = useState<RolloverPreviewResponse & { basedOn: typeof counts }>();
  const [summary, setSummary] = useState('');
  const [loading, setLoading] = useState(true);
  const [committing, setCommitting] = useState(false);
  const [error, setError] = useState('');
  const dirty = Boolean(preview && summary !== preview.summary);
  const outdated = preview && (preview.basedOn.turns !== counts.turns || preview.basedOn.pending !== counts.pending);
  const trimmed = summary.trim();
  const overLimit = trimmed.length > 20_000;
  const canCommit = preview && !outdated && !loading && !committing && !busy && !overLimit && trimmed.length > 0;

  useEffect(() => {
    let stale = false;
    setLoading(true);
    setError('');
    post<RolloverPreviewResponse>(path + '/preview').then(result => {
      if (stale) return;
      setPreview({ ...result, basedOn: requested });
      setSummary(result.summary);
    }).catch(e => {
      if (!stale) setError(errorText(e));
    }).finally(() => {
      if (!stale) setLoading(false);
    });
    return () => { stale = true; };
  }, [path, requested]);

  async function commit() {
    if (!canCommit) return;
    setCommitting(true);
    setError('');
    try {
      const updated = await post<Agent>(path, { summary: trimmed });
      onUpdated(updated);
      onClose();
    } catch (e) {
      setError(errorText(e));
      setCommitting(false);
    }
  }

  return <Modal title={'整理上下文 · ' + agent.displayName} onClose={onClose} unsaved={dirty} busy={committing}>
    <div className="agent-form rollover-preview">
      {loading ? <p role="status" className="muted">正在通读第 {agent.segmentIndex} 段对话并生成工作交接单…</p>
        : preview && <>
          <div className="rollover-meta">
            <p className="muted">基于第 {agent.segmentIndex} 段共 {preview.turnCount} 条对话
              {preview.pendingBackgroundCount > 0 && ' · 含 ' + preview.pendingBackgroundCount + ' 条待同步后台成果'}</p>
            <span className="agent-badge">{preview.source === 'llm' ? 'AI 整理' : '本地整理'}</span>
          </div>
          {outdated ? <p role="status" className="agent-warning">本段内容已更新，请重新生成工作交接单。</p>
            : preview.warning && <p role="status" className="agent-warning">{preview.warning}</p>}
          <label className="field">工作交接单
            <textarea aria-label="工作交接单" rows={10} value={summary} disabled={committing}
              onChange={event => setSummary(event.target.value)} />
          </label>
          <p className="muted">确认后将开启第 {agent.segmentIndex + 1} 段干净会话，原对话记录仍保留在聊天记录中。</p>
        </>}
      {overLimit ? <p role="alert" className="error">工作交接单不能超过 20,000 个字符。</p>
        : error && <p role="alert" className="error">{error}</p>}
      <fieldset className="rollover-actions" disabled={committing}>
        <ModalExit className="rollover-retry" disabled={loading} onExit={() => setRequested(counts)}>
          <RefreshCw size={14} aria-hidden="true" />重新生成
        </ModalExit>
        <ModalExit className="btn" onExit={onClose}>取消</ModalExit>
        <button type="button" className="btn primary" disabled={!canCommit} onClick={commit}>
          {committing ? '正在开启…' : '确认开启新段'}
        </button>
      </fieldset>
    </div>
  </Modal>;
}

export function ContextStrip({ agent, busy, onUpdated }: ContextProps) {
  const [previewSegment, setPreviewSegment] = useState<number>();
  const { level, label, hint, percent, sourceLabel, pendingBackgroundCount } = assessContext(agent);
  const disabledReason = agent.lifecycleStatus === 'archived' ? '已归档，恢复后可整理上下文'
    : busy || agent.runtimeStatus === 'running' ? '请等待当前任务结束后再整理上下文' : undefined;

  return <>
    <div className="context-strip" data-level={level}>
      <div className="context-info">
        <span className="context-segment">第 {agent.segmentIndex} 段</span>
        <span className="context-usage" title={sourceLabel}>
          <span>{label}</span>
          {percent !== null && <span className="context-track" role="progressbar" aria-label="上下文使用率"
            aria-valuenow={percent} aria-valuemin={0} aria-valuemax={100}>
            <span style={{ width: percent + '%' }} />
          </span>}
        </span>
        {(pendingBackgroundCount > 0 || hint) && <span className="context-notes">
          {pendingBackgroundCount > 0 && <span className="context-pending">待同步 {pendingBackgroundCount} 条后台成果</span>}
          {hint && <span>{hint}</span>}
        </span>}
      </div>
      <button type="button" className="context-action" aria-haspopup="dialog" disabled={Boolean(disabledReason)}
        title={disabledReason} onClick={() => setPreviewSegment(agent.segmentIndex)}>
        <Layers size={14} aria-hidden="true" />整理上下文
      </button>
    </div>
    {previewSegment === agent.segmentIndex && <RolloverModal agent={agent} busy={Boolean(disabledReason)}
      onUpdated={onUpdated} onClose={() => setPreviewSegment(undefined)} />}
  </>;
}
