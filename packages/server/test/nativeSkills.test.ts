import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { NativeSkillCatalogSchema, type ProviderId } from '@z/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { discoverNativeSkills } from '../src/services/nativeSkillDiscovery.js';
import { providerManifests } from '../src/services/providerRegistry.js';
import type { AdapterRunContext } from '../src/adapters/agentAdapter.js';
import { createApp } from '../src/server.js';
import { nativeSkillMetadata } from '../src/utils/nativeSkill.js';

it('projects untrusted native metadata and discards absolute paths, extra fields and invalid commands', () => {
  const skill = { name: 'notes', command: 'notes', source: 'runtime' };
  for (const path of ['~/foo', '/home/secret/file', '/etc/passwd', '/home/private/config',
    'C:\\Users\\secret', '\\\\wsl.localhost\\distro\\secret', 'D:/secret/file']) {
    expect(nativeSkillMetadata({ ...skill, description: path })?.description).toBe('');
    expect(nativeSkillMetadata({ ...skill, description: '参考：' + path, content: 'SECRET', path }))
      .toEqual({ ...skill, description: '' });
    expect(nativeSkillMetadata({ ...skill, name: path })).toBeUndefined();
    expect(nativeSkillMetadata({ ...skill, plugin: path })).toBeUndefined();
  }
  expect(nativeSkillMetadata({ ...skill, command: 'notes\nother' })).toBeUndefined();
  expect(nativeSkillMetadata({ ...skill, description: 'x'.repeat(301) })?.description).toHaveLength(300);
});

it.each([
  'Use for /plan or /toolkit:explain', '/focus-mode', 'Use for /explain', '/toolkit:plan',
  '配置 Lint/类型/构建/CI', 'README.md/文档', '参考 https://example.com/a/b',
])('preserves slashes in non-path descriptions: %s', description => {
  expect(nativeSkillMetadata({ name: 'notes', command: 'notes', source: 'user', description })?.description)
    .toBe(description);
});

describe('native skill menu and relay', () => {
  let home: string;
  let server: Awaited<ReturnType<typeof createApp>>;
  const seen: AdapterRunContext[] = [];
  beforeEach(async () => {
    home = mkdtempSync(join(tmpdir(), 'z-relay-'));
    const run = async (ctx: AdapterRunContext) => {
      seen.push(ctx);
      ctx.onNativeCommands?.([
        { name: 'Live', command: 'Live', source: 'runtime', description: 'runtime' },
        { name: 'diag', command: 'diag', source: 'runtime', description: 'read /home/private/config' },
      ]);
      return { replyText: '完成', sessionRef: 'new-session' };
    };
    server = await createApp({ dbPath: ':memory:', dataDir: home, cliHome: home, deferStart: true, adapters: { codex_cli: { run } } });
  });
  afterEach(async () => {
    await server.close();
    rmSync(home, { recursive: true, force: true });
    seen.length = 0;
  });

  function install(root: string, name: string, description = name) {
    const dir = join(home, root, name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'SKILL.md'), '---\nname: ' + name + '\ndescription: ' + description + '\n---\nPRIVATE BODY');
  }

  function create(displayName = 'Jun', skillIds: string[] = []) {
    return server.services.agents.create({
      displayName, skillIds, adapterType: 'codex_cli', permissionMode: 'safe_approval', workspacePath: join(home, 'repo'),
    }).agent;
  }

  it('deduplicates by source per agent, refreshes both caches and invalidates on changes and rollover', async () => {
    const { agents, chat, orchestrator, nativeSkills } = server.services;
    const agent = create();
    const other = create('Lin');
    const url = '/api/agents/' + agent.id + '/native-skills';
    const menu = async (query = '') => NativeSkillCatalogSchema.parse((await server.app.inject(url + query)).json());
    const roots = ['repo/.codex/skills', '.codex/skills', '.codex/plugins/cache/vendor/plugin/1/skills',
      '.agents/skills', '.codex/skills/.system'];
    for (const [index, root] of roots.entries()) {
      install(root, index ? 'live' : 'LIVE');
      for (let i = 0; i <= index; i++) install(root, 's' + i);
    }
    const first = await menu();
    expect(first).toMatchObject({ agentId: agent.id, providerId: 'codex', syntax: 'dollar' });
    expect(first.skills).toHaveLength(6);
    expect(Object.fromEntries(first.skills.map(s => [s.command, s.source]))).toEqual({
      LIVE: 'project', s0: 'project', s1: 'user', s2: 'plugin', s3: 'shared', s4: 'builtin',
    });
    chat.send(agent.id, { body: '/live' });
    server.startRuntime();
    await orchestrator.waitForIdle();
    expect(seen[0]?.nativeSkill).toEqual({ command: 'LIVE', rest: '' });
    expect((await menu()).skills.filter(s => s.command.toLowerCase() === 'live')).toEqual([
      { name: 'Live', command: 'Live', source: 'runtime', description: 'runtime' },
    ]);
    expect((await nativeSkills.listForAgent(other)).skills).toEqual(first.skills);
    install('.codex/skills', 'added');
    expect((await menu()).skills.some(s => s.command === 'added')).toBe(false);
    const refreshed = await menu('?refresh=1');
    expect(refreshed.skills.some(s => s.source === 'runtime')).toBe(false);
    expect(refreshed.skills.some(s => s.command === 'added')).toBe(true);
    for (const reset of [() => agents.update(agent.id, { adapterConfig: { model: 'other' } }),
      () => orchestrator.rollover(agent.id)]) {
      chat.send(agent.id, { body: 'hello' });
      await orchestrator.waitForIdle();
      expect((await menu()).skills.some(s => s.source === 'runtime')).toBe(true);
      await reset();
      expect((await menu()).skills.some(s => s.source === 'runtime')).toBe(false);
    }
    expect((await server.app.inject(url + '?refresh=yes')).statusCode).toBe(400);
    expect((await server.app.inject('/api/agents/missing/native-skills')).statusCode).toBe(404);
  });

  it('allows only paired LAN clients and returns path-free metadata for local and runtime commands', async () => {
    const { app, services: { chat, orchestrator, settings, sse } } = server;
    const agent = create();
    const events = vi.spyOn(sse, 'broadcast');
    install('.codex/skills', 'hidden-path', 'see ' + join(home, 'secret.txt'));
    chat.send(agent.id, { body: 'hello' });
    server.startRuntime();
    await orchestrator.waitForIdle();
    const url = '/api/agents/' + agent.id + '/native-skills';
    await server.setLanEnabled(true);
    const remoteAddress = '192.168.5.6';
    expect((await app.inject({ url, remoteAddress })).statusCode).toBe(401);
    const login = await app.inject({
      method: 'POST', url: '/api/auth/login', remoteAddress, payload: { pairToken: settings.publicSettings(true).lanPairToken },
    });
    const cookie = String(login.headers['set-cookie']).split(';')[0]!;
    const response = await app.inject({ url, remoteAddress, headers: { cookie } });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual((await app.inject(url)).json());
    expect(response.json().skills).toEqual(expect.arrayContaining([
      { command: 'hidden-path', name: 'hidden-path', source: 'user', description: '' },
      { command: 'diag', name: 'diag', source: 'runtime', description: '' },
    ]));
    expect(response.body).not.toMatch(/PRIVATE BODY|SKILL\.md|secret\.txt|z-relay-|\/home\/private/);
    expect(JSON.stringify(events.mock.calls)).not.toMatch(/PRIVATE BODY|SKILL\.md|secret\.txt|\/home\/private/);
  });

  it('resolves only human input, preserves Z priority, and keeps the post outside the native comment command', async () => {
    const { agents, chat, orchestrator, feed, skills, nativeSkills } = server.services;
    const base = skills.create({ name: 'base', content: '常驻' });
    skills.create({ name: 'review', content: '显式' });
    const agent = create('Jun', [base.id]);
    install('.codex/skills', 'Review');
    install('.codex/skills', 'Guide');
    const resolve = vi.spyOn(nativeSkills, 'resolveForRun');
    const post = feed.createHumanPost({ body: '@jun /review /guide 提问' });
    feed.createHumanComment(post.id, { body: '@jun /guide 回复' });
    chat.send(agent.id, { body: '$LIVE 继续' });
    chat.send(agent.id, { body: '/Review 同名' });
    const automated = ['cron', 'cron_catch_up', 'approval_followup', 'progress_report'] as const;
    for (const triggerType of automated) {
      orchestrator.enqueueRun({ agentId: agent.id, triggerType, promptText: '/review /guide $live' });
    }
    server.startRuntime();
    await orchestrator.waitForIdle();
    expect(seen.map(ctx => ctx.run.triggerType)).toEqual([
      'human_post_mention', 'comment', 'direct_message', 'direct_message', ...automated,
    ]);
    expect(resolve).toHaveBeenCalledTimes(4);
    expect(seen[0]?.nativeSkill).toEqual({ command: 'Guide', rest: '@jun /review 提问' });
    expect(seen[1]?.nativeSkill).toEqual({ command: 'Guide', rest: '@jun 回复' });
    expect(seen[1]?.postContext).toBe('原动态：\n' + post.body);
    expect(seen[2]?.nativeSkill).toEqual({ command: 'Live', rest: '继续' });
    expect(seen[3]?.nativeSkill).toBeUndefined();
    expect(seen.slice(0, 4).map(ctx => ctx.skills?.map(skill => skill.slug))).toEqual([
      ['base'], ['base'], ['base'], ['base'],
    ]);
    expect(seen.slice(0, 4).map(ctx => ctx.invokedSkills?.map(skill => skill.slug))).toEqual([
      ['review'], [], [], ['review'],
    ]);
    for (const ctx of seen.slice(4)) {
      expect(ctx.nativeSkill).toBeUndefined();
      expect(ctx.skills?.map(skill => skill.slug)).toEqual(['base']);
    }
    expect(agents.turns(agent.id).find(turn => turn.runId === seen[1]!.run.id)?.content)
      .toBe('原动态：\n' + post.body + '\n\n用户留言：\n@jun /guide 回复');
  });

  it('honors Pi prefixes and keeps unknown ACP runtimes separate', async () => {
    const { nativeSkills } = server.services;
    install('.pi/agent/skills', 'guide');
    const agent = create();
    const pi = { ...agent, adapterType: 'pi_rpc' as const, adapterConfig: {} };
    expect((await nativeSkills.listForAgent(pi)).syntax).toBe('pi_skill');
    expect(await nativeSkills.resolveForRun(pi, '/skill:guide hi')).toEqual({ command: 'guide', rest: 'hi' });
    const custom = { ...agent, adapterType: 'acp' as const, adapterConfig: { command: 'my-acp' } };
    expect(await nativeSkills.listForAgent(custom)).toMatchObject({ syntax: 'slash', skills: [] });
  });

  it('keeps commands marked non-invocable out of the menu even after a runtime update', async () => {
    const { chat, nativeSkills, orchestrator } = server.services;
    const agent = create();
    install('.codex/skills', 'live', 'private\nuser-invocable: false');
    chat.send(agent.id, { body: 'hello' });
    server.startRuntime();
    await orchestrator.waitForIdle();
    expect((await nativeSkills.listForAgent(agent)).skills.map(skill => skill.command)).toEqual(['diag']);
    expect(await nativeSkills.resolveForRun(agent, '/live')).toBeUndefined();
  });

  it('uses the injected WSL probe once per configuration, including after manual refresh', async () => {
    const probeWslDistro = vi.fn(async () => ({ home: '/home/u', auth: {}, binaries: {} }));
    const instance = await createApp({
      dbPath: ':memory:', deferStart: true, cliHome: home, nativeSkillOptions: { probeWslDistro },
    });
    const stat = vi.spyOn(fs, 'stat').mockRejectedValue(new Error('not mounted'));
    try {
      const { agent } = instance.services.agents.create({
        displayName: 'WSL', adapterConfig: { providerId: 'pi', wslDistro: 'Test' }, workspacePath: '/work',
      });
      const url = '/api/agents/' + agent.id + '/native-skills';
      const result = await instance.app.inject(url);
      expect(result.json()).toEqual({
        agentId: agent.id, providerId: 'pi', wslDistro: 'Test', syntax: 'pi_skill', skills: [],
      });
      await instance.app.inject(url);
      expect(probeWslDistro).toHaveBeenCalledExactlyOnceWith('Test');
      await instance.app.inject(url + '?refresh=1');
      expect(probeWslDistro).toHaveBeenCalledTimes(2);
    } finally {
      stat.mockRestore();
      await instance.close();
    }
  });
});

describe('native skill discovery', () => {
  let home: string;
  beforeEach(() => { home = mkdtempSync(join(tmpdir(), 'z-native-')); });
  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(home, { recursive: true, force: true });
  });

  function write(path: string, data: string) {
    const file = join(home, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, data);
  }

  function skill(path: string, extra = '') {
    write(path + '/SKILL.md', '---\n' + extra + 'description: 测试\n---\nBODY SECRET');
  }

  function scan(providerId: ProviderId) {
    return discoverNativeSkills({
      adapterType: providerManifests[providerId].adapterType, adapterConfig: { providerId },
      workspacePath: join(home, 'repo'),
    }, { home });
  }

  it('reads only direct Claude skills and installed plugin versions, honoring manifest and key names', async () => {
    skill('.claude/skills/user');
    skill('.claude/skills/private', 'user-invocable: false\n');
    skill('.claude/skills/synced/uuid/skipped');
    skill('repo/.claude/skills/project');
    skill('.claude/plugins/marketplaces/repo/skills/uninstalled');
    skill('.claude/plugins/cache/not-installed/skills/uninstalled');
    skill('installed/skills/plan');
    skill('installed/skills/Private', 'user-invocable: false\n');
    skill('other/skills/refine');
    write('installed/.claude-plugin/plugin.json', '{"name":"toolkit"}');
    write('.claude/plugins/installed_plugins.json', JSON.stringify({ version: 2, plugins: {
      'old@place': [{ installPath: join(home, 'installed') }],
      'fallback@place': [{ installPath: join(home, 'missing') }, { installPath: join(home, 'other') }],
      'malformed@place': [{}],
      'relative@place': [{ installPath: 'relative/plugin' }],
    } }));
    const { skills, hidden } = await scan('claude_code');
    expect(hidden).toEqual(new Set(['private', 'toolkit:private']));
    expect(skills).toHaveLength(4);
    expect(skills).toEqual(expect.arrayContaining([
      { name: 'user', command: 'user', description: '测试', source: 'user' },
      { name: 'project', command: 'project', description: '测试', source: 'project' },
      { name: 'plan', command: 'toolkit:plan', description: '测试', source: 'plugin', plugin: 'toolkit' },
      { name: 'refine', command: 'fallback:refine', description: '测试', source: 'plugin', plugin: 'fallback' },
    ]));
  });

  it('does not follow a plugin registry link into a skill file', async () => {
    write('outside/SKILL.md', 'BODY SECRET');
    vi.spyOn(fs, 'realpath').mockResolvedValue(join(home, 'outside/SKILL.md'));
    const read = vi.spyOn(fs, 'readFile');
    expect((await scan('claude_code')).skills).toEqual([]);
    expect(read).not.toHaveBeenCalled();
  });

  it('walks Codex plugin versions without a config, skipping cycles and staging directories', async () => {
    const cache = '.codex/plugins/cache';
    skill('.codex/skills/personal');
    skill('.codex/skills/.system/internal');
    skill('.agents/skills/common');
    skill('repo/.agents/skills/project-shared');
    skill('repo/.codex/skills/project-codex');
    skill(cache + '/vendor/example/1.2.3/skills/plugin-skill');
    skill(cache + '/local/0.4.2/skills/another');
    skill(cache + '/.remote-plugin-install-staging/pkg/1.0/skills/pending');
    skill(cache + '/vendor/.plugin-appserver/1.0/skills/hidden');
    symlinkSync(join(home, cache), join(home, cache, 'vendor/loop'), 'junction');
    const { skills } = await scan('codex');
    expect(skills.map(s => s.command + ':' + s.source).sort()).toEqual([
      'another:plugin', 'common:shared', 'internal:builtin', 'personal:user', 'plugin-skill:plugin',
      'project-codex:project', 'project-shared:project',
    ]);
    expect(skills.find(s => s.command === 'plugin-skill')?.plugin).toBe('example');
    expect(skills.find(s => s.command === 'another')?.plugin).toBe('local');
  });

  it('scans only explicitly enabled Codex plugin and marketplace pairs when plugin tables exist', async () => {
    const cache = '.codex/plugins/cache/';
    skill(cache + 'openai-bundled/visualize/1.0/skills/chart');
    skill(cache + 'openai-primary-runtime/documents/2.0/skills/docs');
    skill(cache + 'openai-bundled/disabled/1.0/skills/off');
    skill(cache + 'openai-bundled/unspecified/1.0/skills/unknown');
    skill(cache + 'openai-curated-remote/figma/1.0/skills/figma');
    skill(cache + 'openai-curated-remote/documents/1.0/skills/other-docs');
    skill('.codex/plugins/outside/1.0/skills/escaped');
    write('.codex/config.toml', [
      'instructions = """', '[plugins."figma@openai-curated-remote"]', 'enabled = true', '"""',
      '[plugins."visualize@openai-bundled"]', 'enabled = true',
      '[plugins."documents@openai-primary-runtime"] # configured', '  enabled=true # on',
      '[plugins."disabled@openai-bundled"]', 'enabled = false',
      '[plugins."outside@.."]', 'enabled = true',
      '[plugins."unspecified@openai-bundled"]', '[features]', 'enabled = true',
      '# [plugins."figma@openai-curated-remote"]', 'enabled = true',
    ].join('\r\n'));
    const opened = vi.spyOn(fs, 'open');
    expect((await scan('codex')).skills.map(s => s.command).sort()).toEqual(['chart', 'docs']);
    expect(opened.mock.calls.filter(([file]) => String(file).endsWith('SKILL.md'))).toHaveLength(2);
  });

  it('distinguishes an all-disabled Codex configuration from one without plugin tables', async () => {
    skill('.codex/plugins/cache/openai-curated-remote/figma/1/skills/design');
    expect((await scan('codex')).skills.map(s => s.command)).toEqual(['design']);
    write('.codex/config.toml', '[plugins."figma@openai-curated-remote"]\nenabled = false');
    expect((await scan('codex')).skills).toEqual([]);
    write('.codex/config.toml', '[features]\nenabled = false');
    expect((await scan('codex')).skills.map(s => s.command)).toEqual(['design']);
  });

  it('does not read an oversized Codex config or treat it as permission to scan every plugin', async () => {
    skill('.codex/plugins/cache/vendor/disabled/1/skills/hidden');
    write('.codex/config.toml', 'x'.repeat(2 * 1024 * 1024 + 1));
    const read = vi.spyOn(fs, 'readFile');
    expect((await scan('codex')).skills).toEqual([]);
    expect(read).not.toHaveBeenCalled();
  });

  it('rejects a Codex config redirected outside .codex through a junction', async () => {
    skill('outside/plugins/cache/vendor/disabled/1/skills/hidden');
    write('outside/config.toml', '[plugins."disabled@vendor"]\nenabled = true');
    symlinkSync(join(home, 'outside'), join(home, '.codex'), 'junction');
    const read = vi.spyOn(fs, 'readFile');
    expect((await scan('codex')).skills).toEqual([]);
    expect(read).not.toHaveBeenCalled();
  });

  it('keeps Antigravity plugin commands bare and discovers both project roots', async () => {
    skill('.gemini/config/skills/personal');
    skill('.gemini/config/plugins/toolkit/skills/plan');
    skill('.gemini/antigravity/builtin/skills/internal');
    skill('.agents/skills/common');
    skill('repo/.agents/skills/project-shared');
    skill('repo/.gemini/skills/project-gemini');
    const { skills } = await scan('antigravity');
    expect(skills.map(s => s.command + ':' + s.source).sort()).toEqual([
      'common:shared', 'internal:builtin', 'personal:user', 'plan:plugin',
      'project-gemini:project', 'project-shared:project',
    ]);
    expect(skills.find(s => s.source === 'plugin')?.plugin).toBe('toolkit');
  });

  it.each([
    ['codebuddy', '.codebuddy/skills', '.codebuddy/skills'],
    ['pi', '.pi/agent/skills', '.pi/skills'],
  ] as const)('follows %s skill junctions and skips broken ones', async (id, userDir, projectDir) => {
    skill('outside', 'name: linked\n');
    skill('repo/' + projectDir + '/project');
    skill('.agents/skills/common');
    mkdirSync(join(home, userDir), { recursive: true });
    symlinkSync(join(home, 'outside'), join(home, userDir, 'alias'), 'junction');
    symlinkSync(join(home, 'missing'), join(home, userDir, 'dangling'), 'junction');
    const { skills } = await scan(id);
    expect(skills.map(s => s.command + ':' + s.source).sort()).toEqual([
      'common:shared', 'linked:user', 'project:project',
    ]);
  });

  it('reads both Kimi homes and limits metadata to a complete, bounded header', async () => {
    write('.kimi/skills/first/SKILL.md', '\uFEFF---\r\ndescription: >-\r\n  a\r\n  b\r\n---\r\n' + 'BODY SECRET'.repeat(10_000));
    skill('.kimi-code/skills/other');
    skill('.agents/skills/common');
    write('.kimi/skills/large/SKILL.md', '---\ndescription: ' + 'x'.repeat(9000) + '\n---\nBODY SECRET');
    const { skills } = await scan('kimi_code');
    expect(skills.map(s => s.command + ':' + s.source).sort()).toEqual([
      'common:shared', 'first:user', 'other:user',
    ]);
    expect(skills.find(s => s.command === 'first')?.description).toBe('a b');
    expect(JSON.stringify(skills)).not.toContain('BODY SECRET');
  });

  it.each(['---\n---\n', '\uFEFF---\r\nname: 示例\r\n---\r\n', '---\nname: demo\n---\n', '#',
    '---\ndescription: ok\n---    \n', '---\r\ndescription: ok\r\n...\t  \r\n', '---\n...\n'])(
    'never reads ahead from a header or non-header signature %j', async prefix => {
      const path = '.kimi/skills/example/SKILL.md';
      const body = 'description: PRIVATE\n---\nBODY SECRET';
      write(path, prefix + body);
      const file = await fs.open(join(home, path), 'r');
      vi.spyOn(fs, 'open').mockResolvedValueOnce(file);
      vi.spyOn(file, 'close').mockResolvedValueOnce(undefined);
      try {
        const { skills } = await scan('kimi_code');
        expect(skills).toMatchObject([{ description: prefix.includes('description: ok') ? 'ok' : '' }]);
        expect(await file.readFile('utf8')).toBe(body);
      } finally {
        await file.close();
      }
    },
  );

  it('recognizes alternate closing markers at EOF and never exposes body fields as metadata', async () => {
    write('.kimi/skills/demo/SKILL.md', '---\ndescription: ok\n...\t');
    write('.kimi/skills/test/SKILL.md', '---\ndescription: safe\n---   \ndescription: PRIVATE\n---\n');
    const server = await createApp({ dbPath: ':memory:', dataDir: home, cliHome: home, deferStart: true });
    try {
      const { agent } = server.services.agents.create({
        displayName: 'Kimi', adapterConfig: { providerId: 'kimi_code' }, workspacePath: home,
      });
      const response = await server.app.inject('/api/agents/' + agent.id + '/native-skills');
      expect(response.statusCode).toBe(200);
      expect(response.json().skills).toMatchObject([
        { command: 'demo', description: 'ok' }, { command: 'test', description: 'safe' },
      ]);
      expect(response.body).not.toContain('PRIVATE');
    } finally {
      await server.close();
    }
  });

  it('maps WSL homes and project roots to the selected distro, never the native home', async () => {
    const probeWslDistro = vi.fn(async () => ({ home: '/home/u', auth: {}, binaries: {} }));
    const dirs = vi.spyOn(fs, 'stat').mockRejectedValue(new Error('not mounted'));
    await discoverNativeSkills({
      adapterType: 'pi_rpc', adapterConfig: { wslDistro: 'Test' }, workspacePath: '/work',
    }, { home, probeWslDistro });
    expect(probeWslDistro).toHaveBeenCalledWith('Test');
    expect(dirs.mock.calls.map(([path]) => path).sort()).toEqual([
      '\\\\wsl.localhost\\Test\\home\\u\\.agents\\skills',
      '\\\\wsl.localhost\\Test\\home\\u\\.pi\\agent\\skills',
      '\\\\wsl.localhost\\Test\\work\\.pi\\skills',
    ]);
  });
});
