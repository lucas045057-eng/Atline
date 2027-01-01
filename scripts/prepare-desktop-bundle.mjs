import { execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve, sep } from 'node:path';
import { parseArgs } from 'node:util';

const repoRoot = resolve(import.meta.dirname, '..');
const bundleDir = join(repoRoot, 'packages/desktop/bundle-resources');
const serverOut = join(bundleDir, 'server');
const windows = process.platform === 'win32';
const nodeBin = windows ? 'node.exe' : 'node';
const { values } = parseArgs({ options: { 'node-path': { type: 'string' } } });
const nodePath = resolve(values['node-path'] ?? process.execPath);

function requireFile(path, hint) {
  if (!statSync(path, { throwIfNoEntry: false })?.isFile()) {
    throw new Error(`缺少文件 ${path}。${hint}`);
  }
}

// A filter also avoids Node 24's native cpSync crash on non-ASCII Windows paths.
function includeResource(_source, dest) {
  const file = relative(bundleDir, dest).split(sep).join('/');
  if (!file.startsWith('server/')) return true;
  if (/^server\/(src|tests?|tsconfig(\.build)?\.json|vitest\.config\..+)$/.test(file)) return false;
  if (file.endsWith('.ts') && !file.includes('/node_modules/')) return false;
  return !(/^server\/(dist|node_modules\/@z)\//.test(file) && file.endsWith('.map'));
}

const copyOptions = { recursive: true, dereference: true, filter: includeResource };

function readWorkspaceState(path) {
  try {
    return readFileSync(path);
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
}

function deployServer() {
  const tmpDir = mkdtempSync(join(tmpdir(), 'atline-server-deploy-'));
  // pnpm 11 deploy --prod --legacy overwrites the repo's workspace state with dev:false/hoisted.
  const workspaceStatePath = join(repoRoot, 'node_modules', '.pnpm-workspace-state-v1.json');
  const prevWorkspaceState = readWorkspaceState(workspaceStatePath);
  try {
    const args = ['--filter', '@z/server', 'deploy', '--prod', '--legacy', tmpDir];
    execFileSync(windows ? 'cmd.exe' : 'pnpm', windows ? ['/d', '/s', '/c', 'pnpm', ...args] : args, {
      cwd: repoRoot,
      stdio: 'inherit',
      // Dereferenced packages need their transitive dependencies on Node's search path.
      env: { ...process.env, pnpm_config_node_linker: 'hoisted' },
    });
    cpSync(tmpDir, serverOut, copyOptions);
  } finally {
    if (prevWorkspaceState !== null) writeFileSync(workspaceStatePath, prevWorkspaceState);
    else rmSync(workspaceStatePath, { force: true });
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

function verifyBundle() {
  for (const file of [
    `runtime/${nodeBin}`, 'web/index.html', 'web/manifest.webmanifest',
    'server/dist/index.js', 'server/dist/mcp/acpStdio.js',
  ]) {
    requireFile(join(bundleDir, file), '请检查桌面应用打包资源。');
  }

  const sizes = { runtime: 0, web: 0, server: 0 };
  for (const entry of readdirSync(bundleDir, { recursive: true, withFileTypes: true })) {
    const path = join(entry.parentPath, entry.name);
    const file = relative(bundleDir, path);
    if ((entry.isDirectory() && file.toLowerCase() === join('server', 'data'))
      || /\.(sqlite(-wal|-shm)?|db)$/i.test(entry.name)
      || (/^\.env(\.|$)/i.test(entry.name) && !/^\.env\.(example|sample)$/i.test(entry.name))) {
      throw new Error(`桌面资源中发现私有数据，已停止打包：${file}`);
    }
    if (entry.isFile()) sizes[file.split(sep)[0]] += statSync(path).size;
  }
  sizes.total = sizes.runtime + sizes.web + sizes.server;
  console.log(Object.entries(sizes).map(([name, bytes]) => `${name} ${(bytes / 1024 ** 2).toFixed(1)} MiB`).join(' | '));
}

requireFile(nodePath, '请用 --node-path 指定 Node.js 24 或更高版本。');
const version = execFileSync(nodePath, ['-p', 'process.versions.node'], { encoding: 'utf8' }).trim();
if (!(Number(version.split('.')[0]) >= 24)) {
  throw new Error(`需要 Node.js 24 或更高版本，当前为 ${version}（${nodePath}）。`);
}
for (const file of ['server/dist/index.js', 'server/dist/mcp/acpStdio.js', 'web/dist/index.html']) {
  requireFile(join(repoRoot, 'packages', file), '请先运行 pnpm build。');
}

rmSync(bundleDir, { recursive: true, force: true });
try {
  const runtime = join(bundleDir, 'runtime', nodeBin);
  mkdirSync(join(bundleDir, 'runtime'), { recursive: true });
  copyFileSync(nodePath, runtime);
  if (!windows) chmodSync(runtime, 0o755);
  cpSync(join(repoRoot, 'packages/web/dist'), join(bundleDir, 'web'), copyOptions);
  deployServer();
  verifyBundle();
} catch (error) {
  rmSync(bundleDir, { recursive: true, force: true });
  throw error;
}
