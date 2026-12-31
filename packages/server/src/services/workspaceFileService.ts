import { lstatSync, realpathSync, type BigIntStats } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { HttpError } from '../utils/errors.js';

const forbidden = () => new HttpError(403, '仅允许打开该 Agent 工作目录内的普通文件');
const notFound = () => new HttpError(404, '文件不存在');

export function errnoCode(error: unknown): string | undefined {
  return error instanceof Error && 'code' in error && typeof error.code === 'string' ? error.code : undefined;
}

export function resolveWorkspaceFile(workspaceRoot: string, requestedPath: string): { target: string; info: BigIntStats } {
  if (!requestedPath || /\p{Cc}/u.test(requestedPath)
    || /^(?:[\\/]{2}[?.][\\/]|[a-z]:(?![\\/]))/i.test(requestedPath)) {
    throw forbidden();
  }
  const names = requestedPath.replace(/^[a-z]:[\\/]/i, '').split(/[\\/]/);
  if (names.some(p => p !== '.' && p !== '..'
    && /:|[. ]$|^(?:con|nul|prn|aux|conin\$|conout\$|com[\d¹²³]|lpt[\d¹²³]) *(?:\.|$)/i.test(p))) {
    throw forbidden();
  }

  const base = resolve(workspaceRoot);
  const absolute = resolve(base, requestedPath);
  const rel = relative(base, absolute);
  if (!rel || rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) {
    throw forbidden();
  }

  let baseInfo: BigIntStats;
  try {
    baseInfo = lstatSync(base, { bigint: true });
  } catch (error) {
    const code = errnoCode(error);
    if (code === 'ENOENT' || code === 'ENOTDIR') throw notFound();
    throw error;
  }
  if (!baseInfo.isDirectory()) throw forbidden();

  const root = realpathSync.native(base);
  const parts = rel.split(sep);
  let parent = root;
  for (const part of parts.slice(0, -1)) {
    parent = join(parent, part);
    let dirInfo: BigIntStats;
    try {
      dirInfo = lstatSync(parent, { bigint: true });
    } catch (error) {
      const code = errnoCode(error);
      if (code === 'ENOENT' || code === 'ENOTDIR') throw notFound();
      throw error;
    }
    if (!dirInfo.isDirectory()) throw forbidden();
    if (relative(parent, realpathSync.native(parent))) throw forbidden();
  }

  const target = join(parent, parts.at(-1)!);
  const info = lstatSync(target, { bigint: true, throwIfNoEntry: false });
  if (!info) throw notFound();
  if (!info.isFile() || info.isSymbolicLink() || relative(target, realpathSync.native(target))) {
    throw forbidden();
  }
  return { target, info };
}
