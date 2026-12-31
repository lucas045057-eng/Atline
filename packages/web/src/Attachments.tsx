import { useEffect, useRef, useState } from 'react';
import type { Attachment } from '@z/shared';
import { ChevronLeft, ChevronRight, Code2, Download, Eye, FileText, ImageOff, X } from 'lucide-react';
import { Link } from './navigation';
import { CopyButton } from './ui';
import './attachments.css';

export const canPreview = (file: Pick<Attachment, 'isImage' | 'mimeType'>) =>
  file.isImage && /^image\/(?:png|jpeg|gif|webp)$/.test(file.mimeType);

export const canPlayVideo = (file: Pick<Attachment, 'mimeType'>) =>
  /^video\/(?:mp4|webm)$/.test(file.mimeType);

export const canPreviewHtml = (file: Pick<Attachment, 'mimeType'>) =>
  file.mimeType === 'text/html';

export function Photo({ file, thumbnail = false }: { file: Attachment; thumbnail?: boolean }) {
  const [failed, setFailed] = useState(false);
  if (failed || !canPreview(file)) return <span className="photo-unavailable">
    <ImageOff size={22} />{thumbnail ? file.originalName : '无法预览图片'}
  </span>;
  return <img src={file.url} alt={file.originalName} loading={thumbnail ? 'lazy' : 'eager'} onError={() => setFailed(true)} />;
}

function fileSize(bytes: number) {
  if (bytes < 1024) return bytes + ' B';
  if (bytes < 1024 * 1024) return Math.ceil(bytes / 1024) + ' KB';
  return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
}

export function Lightbox({ photos, initial, onClose }: {
  photos: (Attachment & { sourceHref?: string })[];
  initial: number;
  onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [index, setIndex] = useState(initial);
  const photo = photos[index] ?? photos[0]!;
  function move(delta: number) {
    setIndex(current => (current + delta + photos.length) % photos.length);
  }
  useEffect(() => {
    const node = dialog.current!;
    if (node.showModal) node.showModal();
    else node.open = true;
    node.querySelector('button')?.focus();
    return () => node.close?.();
  }, []);

  return (
    <dialog className="moment-lightbox" aria-label="图片预览" ref={dialog}
      onClick={event => { if (event.target === event.currentTarget) onClose(); }}
      onCancel={event => { event.preventDefault(); onClose(); }}
      onKeyDown={event => {
        if (event.key === 'ArrowLeft') move(-1);
        if (event.key === 'ArrowRight') move(1);
        if (event.key === 'Escape') { event.preventDefault(); onClose(); }
      }}>
      <div className="photo-controls">
        <span>{photo.originalName}</span>
        {photos.length > 1 && <span aria-live="polite">{index + 1} / {photos.length}</span>}
        {photo.sourceHref && <Link className="photo-source" href={photo.sourceHref}>查看原动态</Link>}
        <a href={photo.url} download={photo.originalName} aria-label="下载图片"><Download size={20} /></a>
        <button type="button" aria-label="关闭预览" onClick={onClose}><X size={22} /></button>
      </div>
      <Photo key={photo.id} file={photo} />
      {photos.length > 1 && <>
        <button type="button" className="photo-prev" aria-label="上一张" onClick={() => move(-1)}>
          <ChevronLeft size={24} />
        </button>
        <button type="button" className="photo-next" aria-label="下一张" onClick={() => move(1)}>
          <ChevronRight size={24} />
        </button>
      </>}
    </dialog>
  );
}

export function HtmlPreviewModal({ file, onClose }: { file: Attachment; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [html, setHtml] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [ratio, setRatio] = useState<'auto' | 'portrait'>('auto');

  useEffect(() => {
    const node = dialog.current!;
    if (node.showModal) node.showModal();
    else node.open = true;
    node.querySelector('button')?.focus();
    const controller = new AbortController();
    fetch(file.url, { credentials: 'same-origin', signal: controller.signal })
      .then(async response => {
        if (!response.ok) throw new Error('加载 HTML 预览失败');
        return response.text();
      })
      .then(text => { if (!controller.signal.aborted) setHtml(text); })
      .catch(err => {
        if (!controller.signal.aborted) {
          setError(err instanceof Error ? err.message : '加载 HTML 预览失败');
        }
      });
    return () => {
      controller.abort();
      node.close?.();
    };
  }, [file.url]);

  return (
    <dialog className="html-preview-dialog" aria-label={'HTML 预览：' + file.originalName} ref={dialog}
      onClick={event => { if (event.target === event.currentTarget) onClose(); }}
      onCancel={event => { event.preventDefault(); onClose(); }}
      onKeyDown={event => {
        if (event.key === 'Escape') { event.preventDefault(); onClose(); }
      }}>
      <div className="html-preview-bar">
        <span className="html-preview-title">{file.originalName}</span>
        <div className="html-preview-ratios" role="group" aria-label="预览比例">
          <button type="button" aria-pressed={ratio === 'auto'} onClick={() => setRatio('auto')}>自适应</button>
          <button type="button" aria-pressed={ratio === 'portrait'} onClick={() => setRatio('portrait')}>竖屏 9:16</button>
        </div>
        <a href={file.url} download={file.originalName} className="html-preview-icon-btn" aria-label={'下载 ' + file.originalName}>
          <Download size={18} />
        </a>
        <button type="button" className="html-preview-icon-btn" aria-label="关闭预览" onClick={onClose}>
          <X size={20} />
        </button>
      </div>
      <div className="html-preview-stage" data-ratio={ratio}>
        {error ? (
          <p className="html-preview-status" role="alert">{error}</p>
        ) : html === null ? (
          <p className="html-preview-status">正在加载预览...</p>
        ) : (
          <iframe className="html-preview-frame" title={file.originalName} sandbox="allow-scripts" srcDoc={html} />
        )}
      </div>
    </dialog>
  );
}

export function Attachments({ attachments }: { attachments: Attachment[] }) {
  const [preview, setPreview] = useState<number | null>(null);
  const [htmlPreview, setHtmlPreview] = useState<Attachment | null>(null);
  if (!attachments.length) return null;
  const photos = attachments.filter(canPreview);
  const videos = attachments.filter(canPlayVideo);
  const htmlFiles = attachments.filter(canPreviewHtml);
  const files = attachments.filter(file => !canPreview(file) && !canPlayVideo(file) && !canPreviewHtml(file));
  return (
    <div className="moment-attachments">
      {photos.length > 0 && <div className="moment-photos" data-count={photos.length}>
        {photos.map((photo, index) => (
          <button type="button" key={photo.id} onClick={() => setPreview(index)}
            aria-label={'预览 ' + photo.originalName}>
            <Photo file={photo} thumbnail />
          </button>
        ))}
        {preview !== null && <Lightbox photos={photos} initial={preview} onClose={() => setPreview(null)} />}
      </div>}
      {videos.map(file => (
        <figure key={file.id} className="moment-video">
          <video controls playsInline preload="metadata" src={file.url} aria-label={file.originalName} />
          <figcaption className="moment-media-bar">
            <span className="moment-media-meta">
              <span>{file.originalName}</span>
              <small>{fileSize(file.sizeBytes)}</small>
            </span>
            <a href={file.url} download={file.originalName} aria-label={'下载 ' + file.originalName}><Download size={16} /></a>
            <CopyButton text={file.localSourcePath || 'data/uploads/' + file.storedRelPath} label="复制路径" />
          </figcaption>
        </figure>
      ))}
      {htmlFiles.map(file => (
        <div key={file.id} className="moment-html-card">
          <div className="moment-html-info">
            <Code2 size={19} />
            <span>{file.originalName}<small>HTML 预览 · {fileSize(file.sizeBytes)}</small></span>
          </div>
          <div className="moment-html-actions">
            <button type="button" className="html-preview-btn" onClick={() => setHtmlPreview(file)}>
              <Eye size={14} />预览
            </button>
            <a href={file.url} download={file.originalName} aria-label={'下载 ' + file.originalName}><Download size={16} /></a>
            <CopyButton text={file.localSourcePath || 'data/uploads/' + file.storedRelPath} label="复制路径" />
          </div>
        </div>
      ))}
      {files.map(file => (
        <div key={file.id} className="moment-file">
          <a href={file.url} download={file.originalName} aria-label={'下载 ' + file.originalName}>
            <FileText size={19} />
            <span>{file.originalName}<small>{fileSize(file.sizeBytes)}</small></span>
            <Download size={16} />
          </a>
          <CopyButton text={file.localSourcePath || 'data/uploads/' + file.storedRelPath} label="复制路径" />
        </div>
      ))}
      {htmlPreview && <HtmlPreviewModal file={htmlPreview} onClose={() => setHtmlPreview(null)} />}
    </div>
  );
}
