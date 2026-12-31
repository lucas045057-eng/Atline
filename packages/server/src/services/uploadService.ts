import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, open, unlink, type FileHandle } from 'node:fs/promises';
import { basename, dirname, extname } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { AttachmentSchema, type Attachment } from '@z/shared';
import type { MultipartFile } from '@fastify/multipart';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { HttpError } from '../utils/errors.js';
import { resolveUploadPath } from '../utils/paths.js';
import { errnoCode, resolveWorkspaceFile } from './workspaceFileService.js';

export function attachmentFromRow(row: Record<string, unknown>): Attachment {
  return AttachmentSchema.parse({
    id: row.id, ownerId: row.owner_id, ownerType: row.owner_type, originalName: row.original_name,
    storedRelPath: row.stored_rel_path, localSourcePath: row.local_source_path,
    mimeType: row.mime_type, sizeBytes: row.size_bytes, isImage: Boolean(row.is_image),
    createdAt: row.created_at, url: '/api/uploads/' + row.id,
  });
}

/** Claim each upload once, inside the transaction that creates its owner. */
export function linkAttachments(db: DatabaseSync, type: 'post' | 'comment' | 'turn', ownerId: string, ids: string[] = []) {
  if (!ids.length) return;
  const link = db.prepare(`UPDATE attachments SET owner_type = ?, owner_id = ?
    WHERE id = ? AND owner_id IS NULL AND owner_type != 'agent_avatar'`);
  for (const id of new Set(ids)) {
    if (!link.run(type, ownerId, id).changes) throw new HttpError(400, '附件不存在或已被使用');
  }
}

const inlineImages = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
const inlineMedia = new Set([...inlineImages, 'video/mp4', 'video/webm']);
const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;
const MAX_HTML_BYTES = 2 * 1024 * 1024;
const utf8Decoder = new TextDecoder('utf-8', { fatal: true });

function detectMime(header: Buffer, declared: string, ext: string): string {
  if (header.subarray(0, 8).toString('hex') === '89504e470d0a1a0a') return 'image/png';
  if (header.subarray(0, 3).toString('hex') === 'ffd8ff') return 'image/jpeg';
  if (/^GIF8[79]a/.test(header.toString('latin1'))) return 'image/gif';
  if (header.toString('latin1', 0, 4) === 'RIFF' && header.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
  if (header.length >= 12 && header.toString('latin1', 4, 8) === 'ftyp') return 'video/mp4';
  if (header.length >= 4 && header.subarray(0, 4).toString('hex') === '1a45dfa3') return 'video/webm';
  if (ext === '.html' || ext === '.htm') return 'text/html';
  if (inlineMedia.has(declared) || !/^[\w.+-]+\/[\w.+-]+$/.test(declared)) return 'application/octet-stream';
  return declared;
}

function validateHtmlBytes(buf: Buffer) {
  if (buf.includes(0)) throw new HttpError(400, 'HTML 预览文件包含非法空字节');
  try {
    utf8Decoder.decode(buf);
  } catch {
    throw new HttpError(400, 'HTML 预览文件必须是有效的 UTF-8 编码');
  }
}

async function readValidatedHtml(handle: FileHandle, size: number): Promise<Buffer> {
  if (size > MAX_HTML_BYTES) throw new HttpError(413, 'HTML 预览文件超过 2 MB 上限');
  const buf = Buffer.alloc(size);
  let offset = 0;
  while (offset < size) {
    const { bytesRead } = await handle.read(buf, offset, size - offset, offset);
    if (!bytesRead) break;
    offset += bytesRead;
  }
  const html = buf.subarray(0, offset);
  validateHtmlBytes(html);
  return html;
}

function parseByteRange(header: string, size: number): { start: number; end: number } | null {
  if (!header.startsWith('bytes=')) return null;
  const spec = header.slice(6).trim();
  if (!spec || spec.includes(',')) return null;
  const match = /^(\d*)-(\d*)$/.exec(spec);
  if (!match || (!match[1] && !match[2]) || size <= 0) return null;
  if (!match[1]) {
    const suffix = Number(match[2]);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return null;
    return { start: Math.max(0, size - suffix), end: size - 1 };
  }
  const start = Number(match[1]);
  if (!Number.isSafeInteger(start) || start >= size) return null;
  if (!match[2]) return { start, end: size - 1 };
  const end = Number(match[2]);
  if (!Number.isSafeInteger(end) || end < start) return null;
  return { start, end: Math.min(end, size - 1) };
}

function sanitizeDisplayName(displayName: string | undefined, fallback: string): string {
  const cleaned = (displayName?.trim() || fallback).replace(/[\r\n\0]/g, '');
  return basename(cleaned) || fallback;
}

export class UploadService {
  constructor(private readonly db: DatabaseSync, private readonly root: string) {}

  private get(id: string): Attachment {
    const row = this.db.prepare('SELECT * FROM attachments WHERE id=?').get(id);
    if (!row) throw new HttpError(404, '附件不存在');
    return attachmentFromRow(row);
  }

  async save(part: MultipartFile, purpose?: 'avatar'): Promise<Attachment> {
    if (!part.filename) {
      part.file.resume();
      throw new HttpError(400, '附件缺少文件名');
    }
    const id = randomUUID();
    const createdAt = new Date().toISOString();
    const ext = extname(part.filename).toLowerCase();
    const stored = createdAt.slice(0, 7) + '/' + id + (/^\.[a-z0-9]{1,12}$/.test(ext) ? ext : '.bin');
    const path = resolveUploadPath(this.root, stored);
    await mkdir(dirname(path), { recursive: true });
    const file = await open(path, 'wx+');
    try {
      let mime: string;
      let size: number;
      try {
        // FileHandle consumes the multipart stream incrementally without a
        // second stream retaining a reference to the descriptor during close.
        await file.writeFile(part.file);
        if (part.file.truncated) throw new HttpError(413, '附件过大');
        const header = Buffer.alloc(16);
        const { bytesRead } = await file.read(header, 0, header.length, 0);
        mime = detectMime(header.subarray(0, bytesRead), part.mimetype.toLowerCase(), ext);
        size = (await file.stat()).size;
        if (mime === 'text/html') await readValidatedHtml(file, size);
      } finally {
        await file.close();
      }
      if (purpose === 'avatar' && !inlineImages.has(mime)) {
        throw new HttpError(400, '头像仅支持 JPG、PNG、WebP 或 GIF 图片');
      }
      const ownerType = purpose === 'avatar' ? 'agent_avatar' : 'post';
      this.db.prepare(`INSERT INTO attachments
        (id,owner_type,original_name,stored_rel_path,mime_type,size_bytes,is_image,created_at)
        VALUES (?,?,?,?,?,?,?,?)`)
        .run(id, ownerType, part.filename, stored, mime, size, Number(inlineImages.has(mime)), createdAt);
    } catch (error) {
      await unlink(path).catch(() => {});
      throw error;
    }
    return this.get(id);
  }

  async ingestLocalFile(filePath: string, allowedRoot: string, displayName?: string): Promise<Attachment> {
    const { target, info } = resolveWorkspaceFile(allowedRoot, filePath);
    const src = await open(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
      .catch((error: unknown) => {
        const code = errnoCode(error);
        if (code === 'ENOENT' || code === 'ENOTDIR') throw new HttpError(404, '文件不存在');
        if (code === 'ELOOP') throw new HttpError(403, '仅允许读取工作目录内的普通文件');
        throw error;
      });
    const id = randomUUID();
    const createdAt = new Date().toISOString();
    const ext = extname(target).toLowerCase();
    const stored = createdAt.slice(0, 7) + '/' + id + (/^\.[a-z0-9]{1,12}$/.test(ext) ? ext : '.bin');
    const destPath = resolveUploadPath(this.root, stored);
    let wroteFile = false;
    try {
      const actual = await src.stat({ bigint: true });
      if (!actual.isFile() || actual.dev !== info.dev || actual.ino !== info.ino) {
        throw new HttpError(403, '仅允许读取工作目录内的普通文件');
      }
      if (actual.size > BigInt(MAX_UPLOAD_BYTES)) {
        throw new HttpError(413, '附件超过 50 MB 上限');
      }
      const header = Buffer.alloc(16);
      const { bytesRead } = await src.read(header, 0, header.length, 0);
      const mime = detectMime(header.subarray(0, bytesRead), 'application/octet-stream', ext);
      const htmlBuffer = mime === 'text/html' ? await readValidatedHtml(src, Number(actual.size)) : undefined;

      await mkdir(dirname(destPath), { recursive: true });
      const dest = await open(destPath, 'wx');
      wroteFile = true;
      let size: number;
      try {
        if (htmlBuffer !== undefined) {
          await dest.writeFile(htmlBuffer);
        } else {
          const chunk = Buffer.allocUnsafe(64 * 1024);
          let offset = 0;
          for (;;) {
            const { bytesRead: readCount } = await src.read(chunk, 0, chunk.length, offset);
            if (!readCount) break;
            let written = 0;
            while (written < readCount) {
              const res = await dest.write(chunk, written, readCount - written);
              written += res.bytesWritten;
            }
            offset += readCount;
          }
        }
        size = (await dest.stat()).size;
      } finally {
        await dest.close();
      }
      const originalName = sanitizeDisplayName(displayName, basename(target));
      this.db.prepare(`INSERT INTO attachments
        (id,owner_type,original_name,stored_rel_path,local_source_path,mime_type,size_bytes,is_image,created_at)
        VALUES (?,?,?,?,?,?,?,?,?)`)
        .run(id, 'post', originalName, stored, target, mime, size, Number(inlineImages.has(mime)), createdAt);
      return this.get(id);
    } catch (error) {
      if (wroteFile) await unlink(destPath).catch(() => {});
      throw error;
    } finally {
      await src.close().catch(() => {});
    }
  }

  async deleteUnclaimed(ids: string[]): Promise<void> {
    if (!ids.length) return;
    const remove = this.db.prepare(`DELETE FROM attachments
      WHERE id=? AND owner_id IS NULL AND owner_type != 'agent_avatar' RETURNING stored_rel_path`);
    const paths: string[] = [];
    for (const id of new Set(ids)) {
      const row = remove.get(id);
      if (row?.stored_rel_path) paths.push(String(row.stored_rel_path));
    }
    await this.deleteFiles(paths);
  }

  async deleteFiles(storedRelPaths: string[]): Promise<void> {
    for (const relPath of storedRelPaths) {
      try {
        const path = resolveUploadPath(this.root, relPath);
        await unlink(path).catch(() => {});
      } catch {
        // Never follow invalid paths or fail a committed deletion.
      }
    }
  }

  async send(id: string, req: FastifyRequest, reply: FastifyReply) {
    const file = this.get(id);
    const path = resolveUploadPath(this.root, file.storedRelPath);
    const handle = await open(path, 'r').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') throw new HttpError(404, '附件文件不存在');
      throw error;
    });
    let size: number;
    try {
      size = (await handle.stat()).size;
    } catch (error) {
      await handle.close().catch(() => {});
      throw error;
    }
    const disposition = inlineMedia.has(file.mimeType) ? 'inline' : 'attachment';
    const name = encodeURIComponent(file.originalName).replace(/'/g, '%27');
    reply.type(file.mimeType)
      .header('Accept-Ranges', 'bytes')
      .header('X-Content-Type-Options', 'nosniff')
      .header('Content-Security-Policy', "default-src 'none'; sandbox")
      .header('Content-Disposition', `${disposition}; filename*=UTF-8''${name}`);
    const rangeHeader = req.headers.range;
    if (typeof rangeHeader === 'string') {
      const range = parseByteRange(rangeHeader, size);
      if (!range) {
        await handle.close().catch(() => {});
        return reply.code(416).header('Content-Range', `bytes */${size}`).send();
      }
      return reply.code(206)
        .header('Content-Range', `bytes ${range.start}-${range.end}/${size}`)
        .header('Content-Length', range.end - range.start + 1)
        .send(handle.createReadStream({ start: range.start, end: range.end }));
    }
    return reply.header('Content-Length', size).send(handle.createReadStream());
  }
}
