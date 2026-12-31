import { mkdtempSync, mkdirSync, readdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, afterEach, it, expect } from 'vitest';
import { AttachmentSchema } from '@z/shared';
import { createApp } from '../src/server.js';
import { resolveUploadPath } from '../src/utils/paths.js';

let server: Awaited<ReturnType<typeof createApp>>;
let dir: string;
beforeEach(async () => {
  dir = mkdtempSync(join(process.cwd(), '.test-upload-'));
  server = await createApp({ dbPath: ':memory:', dataDir: dir });
});
afterEach(async () => {
  await server.close();
  rmSync(dir, { recursive: true, force: true });
});

async function upload(name: string, type: string, body: Buffer, url = '/api/uploads') {
  const start = '--boundary\r\nContent-Disposition: form-data; name="file"; filename="' + name +
    '"\r\nContent-Type: ' + type + '\r\n\r\n';
  return server.app.inject({
    method: 'POST', url,
    headers: { 'content-type': 'multipart/form-data; boundary=boundary' },
    payload: Buffer.concat([Buffer.from(start), body, Buffer.from('\r\n--boundary--\r\n')]),
  });
}

it('stores a generated path, detects PNG bytes and serves an identical image with nosniff', async () => {
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
  const result = await upload('截图.png', 'application/octet-stream', png);
  expect(result.statusCode).toBe(201);
  const file = AttachmentSchema.parse(result.json());
  expect(file).toMatchObject({ originalName: '截图.png', isImage: true, mimeType: 'image/png', sizeBytes: png.length });
  expect(file.storedRelPath).toMatch(/^\d{4}-\d\d\/[a-f0-9-]{36}\.png$/);
  const download = await server.app.inject(file.url);
  expect(download.headers['x-content-type-options']).toBe('nosniff');
  expect(download.headers['content-type']).toContain('image/png');
  expect(download.headers['content-disposition']).toMatch(/^inline/);
  expect(download.rawPayload).toEqual(png);
  const post = server.services.feed.createHumanPost({ body: 'memo', attachmentIds: [file.id] });
  expect(post.attachments[0]).toMatchObject({ id: file.id, ownerId: post.id, ownerType: 'post' });
});

it('reserves detected avatar images for profile use and still serves their original bytes inline', async () => {
  const images = [
    ['image/png', Buffer.from('89504e470d0a1a0a', 'hex')],
    ['image/jpeg', Buffer.from('ffd8ffe000104a464946', 'hex')],
    ['image/webp', Buffer.from('RIFF....WEBP')],
    ['image/gif', Buffer.from('GIF89a')],
  ] as const;
  for (const [mimeType, header] of images) {
    const response = await upload('头像.bin', 'application/octet-stream', header, '/api/uploads?purpose=avatar');
    expect(response.statusCode, response.body).toBe(201);
    const file = AttachmentSchema.parse(response.json());
    expect(file).toMatchObject({ ownerType: 'agent_avatar', ownerId: null, isImage: true, mimeType });
    const download = await server.app.inject(file.url);
    expect(download.headers['content-disposition']).toMatch(/^inline/);
    expect(download.rawPayload).toEqual(header);
    expect(() => server.services.feed.createHumanPost({ body: '', attachmentIds: [file.id] })).toThrow('附件不存在或已被使用');
  }
  expect((await server.app.inject('/api/me')).json().counts.media).toBe(0);
});

it('rejects unsupported and spoofed avatar uploads without leaving files or records behind', async () => {
  for (const type of ['image/svg+xml', 'image/png', 'image/avif', 'text/plain']) {
    const response = await upload('头像.png', type, Buffer.from('<svg/>'), '/api/uploads?purpose=avatar');
    expect(response.statusCode).toBe(400);
    expect(response.json().error).toContain('头像仅支持');
  }
  expect(server.db.prepare('SELECT id FROM attachments').all()).toEqual([]);
  const entries = readdirSync(join(dir, 'uploads'), { recursive: true, withFileTypes: true });
  expect(entries.filter(entry => entry.isFile())).toEqual([]);
});

it('forces SVG, spoofed images and ordinary files to download', async () => {
  for (const [name, type] of [['icon.svg', 'image/svg+xml'], ['bad.png', 'image/png'], ['readme.txt', 'text/plain']] as const) {
    const body = Buffer.from('<svg onload="alert(1)"></svg>');
    const file = (await upload(name, type, body)).json();
    const res = await server.app.inject(file.url);
    expect(res.headers['content-disposition']).toMatch(/^attachment/);
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.rawPayload).toEqual(body);
  }
});

it('rejects unknown IDs, traversal, absolute paths, Windows streams and escaping filesystem links', async () => {
  const root = join(dir, 'uploads');
  const outside = join(dir, 'private');
  mkdirSync(root, { recursive: true });
  mkdirSync(outside);
  symlinkSync(outside, join(root, 'redirect'), 'junction');
  for (const path of ['../secret', '..\\secret', 'C:\\secret', '/secret', 'file:stream', 'redirect/secret', '']) {
    expect(() => resolveUploadPath(root, path)).toThrow();
  }
  expect((await server.app.inject('/api/uploads/no-such-file')).statusCode).toBe(404);
  const file = (await upload('foo.txt', 'text/plain', Buffer.from('ok'))).json();
  unlinkSync(join(root, file.storedRelPath));
  expect((await server.app.inject(file.url)).statusCode).toBe(404);
  server.db.prepare('UPDATE attachments SET stored_rel_path=? WHERE id=?').run('../private/test', file.id);
  expect((await server.app.inject(file.url)).statusCode).toBe(400);
});

it('rejects malformed form data without writing an attachment', async () => {
  for (const part of [
    'Content-Disposition: form-data; name="text"',
    'Content-Disposition: form-data; name="file"\r\nContent-Type: application/octet-stream',
  ]) {
    const result = await server.app.inject({ method: 'POST', url: '/api/uploads',
      headers: { 'content-type': 'multipart/form-data; boundary=boundary' },
      payload: '--boundary\r\n' + part + '\r\n\r\ntest\r\n--boundary--\r\n' });
    expect(result.statusCode).toBe(400);
  }
  expect(server.db.prepare('SELECT id FROM attachments').all()).toEqual([]);
});

it('detects MP4 and WebM headers, serves videos inline with byte Range 206 and rejects invalid ranges with 416', async () => {
  const mp4 = Buffer.concat([Buffer.from([0x00, 0x00, 0x00, 0x18]), Buffer.from('ftypisom0123456789abcdef', 'latin1')]);
  const webm = Buffer.concat([Buffer.from('1a45dfa3', 'hex'), Buffer.from('webm-sample-bytes')]);

  const mp4Res = await upload('demo.mp4', 'application/octet-stream', mp4);
  expect(mp4Res.statusCode).toBe(201);
  const mp4File = AttachmentSchema.parse(mp4Res.json());
  expect(mp4File).toMatchObject({ mimeType: 'video/mp4', isImage: false, sizeBytes: mp4.length });

  const full = await server.app.inject(mp4File.url);
  expect(full.statusCode).toBe(200);
  expect(full.headers['content-type']).toContain('video/mp4');
  expect(full.headers['content-disposition']).toMatch(/^inline/);
  expect(full.headers['accept-ranges']).toBe('bytes');
  expect(full.headers['content-length']).toBe(String(mp4.length));
  expect(full.rawPayload).toEqual(mp4);

  const partial = await server.app.inject({ url: mp4File.url, headers: { range: 'bytes=0-7' } });
  expect(partial.statusCode).toBe(206);
  expect(partial.headers['content-range']).toBe(`bytes 0-7/${mp4.length}`);
  expect(partial.headers['content-length']).toBe('8');
  expect(partial.rawPayload).toEqual(mp4.subarray(0, 8));

  const openEnd = await server.app.inject({ url: mp4File.url, headers: { range: 'bytes=8-' } });
  expect(openEnd.statusCode).toBe(206);
  expect(openEnd.headers['content-range']).toBe(`bytes 8-${mp4.length - 1}/${mp4.length}`);
  expect(openEnd.rawPayload).toEqual(mp4.subarray(8));

  const suffix = await server.app.inject({ url: mp4File.url, headers: { range: 'bytes=-4' } });
  expect(suffix.statusCode).toBe(206);
  expect(suffix.headers['content-range']).toBe(`bytes ${mp4.length - 4}-${mp4.length - 1}/${mp4.length}`);
  expect(suffix.rawPayload).toEqual(mp4.subarray(mp4.length - 4));

  for (const bad of ['bytes=999-1000', 'bytes=8-4', 'bytes=0-1,2-3', 'items=0-3', 'bytes=-0']) {
    const invalid = await server.app.inject({ url: mp4File.url, headers: { range: bad } });
    expect(invalid.statusCode).toBe(416);
    expect(invalid.headers['content-range']).toBe(`bytes */${mp4.length}`);
  }

  const webmRes = await upload('clip.webm', 'application/octet-stream', webm);
  expect(webmRes.statusCode).toBe(201);
  const webmFile = AttachmentSchema.parse(webmRes.json());
  expect(webmFile).toMatchObject({ mimeType: 'video/webm', isImage: false });
  const webmDownload = await server.app.inject(webmFile.url);
  expect(webmDownload.headers['content-disposition']).toMatch(/^inline/);
  expect(webmDownload.headers['accept-ranges']).toBe('bytes');
});

it('serves HTML attachments safely with attachment disposition and sandbox CSP, and rejects invalid HTML', async () => {
  const html = Buffer.from('<!doctype html><html><body><script>1+1</script></body></html>');
  const res = await upload('motion.html', 'text/plain', html);
  expect(res.statusCode).toBe(201);
  const file = AttachmentSchema.parse(res.json());
  expect(file).toMatchObject({ mimeType: 'text/html', isImage: false });
  const fetched = await server.app.inject(file.url);
  expect(fetched.statusCode).toBe(200);
  expect(fetched.headers['content-type']).toContain('text/html');
  expect(fetched.headers['content-disposition']).toMatch(/^attachment/);
  expect(fetched.headers['content-security-policy']).toBe("default-src 'none'; sandbox");
  expect(fetched.headers['x-content-type-options']).toBe('nosniff');
  expect(fetched.rawPayload).toEqual(html);

  expect((await upload('nul.html', 'text/html', Buffer.from('<b>\0</b>'))).statusCode).toBe(400);
  expect((await upload('badutf8.htm', 'text/html', Buffer.from([0xff, 0xfe, 0x80]))).statusCode).toBe(400);
  expect((await upload('huge.html', 'text/html', Buffer.alloc(2 * 1024 * 1024 + 1, 0x61))).statusCode).toBe(413);
});

it('ingests local workspace files into uploads storage and blocks out-of-workspace or symlink escapes', async () => {
  const workspace = join(dir, 'workspace');
  const outside = join(dir, 'outside');
  mkdirSync(workspace, { recursive: true });
  mkdirSync(outside, { recursive: true });
  const sourceVideo = join(workspace, 'render.mp4');
  const mp4 = Buffer.concat([Buffer.from([0x00, 0x00, 0x00, 0x18]), Buffer.from('ftypmp42data', 'latin1')]);
  writeFileSync(sourceVideo, mp4);
  const secret = join(outside, 'secret.html');
  writeFileSync(secret, '<h1>secret</h1>');
  symlinkSync(outside, join(workspace, 'escape'), 'junction');

  const ingested = await server.services.uploads.ingestLocalFile('render.mp4', workspace, '成片预览.mp4');
  expect(ingested).toMatchObject({
    originalName: '成片预览.mp4',
    mimeType: 'video/mp4',
    isImage: false,
    sizeBytes: mp4.length,
    localSourcePath: sourceVideo,
  });
  unlinkSync(sourceVideo);
  const fetched = await server.app.inject(ingested.url);
  expect(fetched.statusCode).toBe(200);
  expect(fetched.rawPayload).toEqual(mp4);

  await expect(server.services.uploads.ingestLocalFile('../outside/secret.html', workspace))
    .rejects.toMatchObject({ statusCode: 403 });
  await expect(server.services.uploads.ingestLocalFile(secret, workspace))
    .rejects.toMatchObject({ statusCode: 403 });
  await expect(server.services.uploads.ingestLocalFile('escape/secret.html', workspace))
    .rejects.toMatchObject({ statusCode: 403 });
});
