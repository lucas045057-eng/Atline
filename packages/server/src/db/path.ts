import { existsSync } from 'node:fs';
import { join } from 'node:path';

export function resolveConfiguredDataDir(env: NodeJS.ProcessEnv = process.env) {
  return env.ATLINE_DATA_DIR || env.Z_DATA_DIR || env.BACKYARD_DATA_DIR || undefined;
}

export const configuredDataDir = resolveConfiguredDataDir();

export function databasePath(dataDir: string) {
  const current = join(dataDir, 'atline.sqlite');
  // Keep an existing database and its WAL/SHM files together under their original names.
  return [current, join(dataDir, 'z.sqlite'), join(dataDir, 'backyard.sqlite')].find(existsSync) ?? current;
}
