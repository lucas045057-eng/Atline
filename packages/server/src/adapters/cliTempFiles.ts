import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { toWslPath } from '../utils/wsl.js';

export class CliTempFiles {
  private dir?: string;
  private aliases: string[] = [];

  constructor(private readonly root = tmpdir()) {}

  async write(name: 'system.md' | 'mcp.json', content: string) {
    if (!this.dir) {
      this.dir = await fs.mkdtemp(join(this.root, 'z-cli-')).catch(() => { throw new Error('创建临时目录失败'); });
      const dir = this.dir;
      this.aliases = [...new Set([dir, JSON.stringify(dir).slice(1, -1), dir.replaceAll('\\', '/'), toWslPath(dir)])];
    }
    const path = join(this.dir, name);
    await fs.writeFile(path, content, { mode: 0o600, flag: 'wx' }).catch(() => { throw new Error('写入临时文件失败'); });
    return path;
  }

  redact = (text: string) => {
    for (const path of this.aliases) text = text.replaceAll(path, '[redacted]');
    return text;
  };

  redactError(error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    const safe = this.redact(message);
    return safe === message ? error : new Error(safe);
  }

  async close() {
    if (this.dir) await fs.rm(this.dir, { recursive: true, force: true, maxRetries: 3 })
      .catch(() => { throw new Error('清理临时目录失败'); });
  }
}
