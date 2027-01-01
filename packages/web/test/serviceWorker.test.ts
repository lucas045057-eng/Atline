import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { runInNewContext } from 'node:vm';
import { expect, it, vi } from 'vitest';

const script = readFileSync(resolve(import.meta.dirname, '../public/sw.js'), 'utf8');

function worker(fetch: typeof window.fetch) {
  const self = Object.assign(new EventTarget(), { location });
  runInNewContext(script, { self, fetch, URL, Response });
  return (path: string, method = 'GET', mode = 'navigate') => {
    let response: Promise<Response> | undefined;
    self.dispatchEvent(Object.assign(new Event('fetch'), {
      request: { url: new URL(path, location.href).href, method, mode },
      respondWith(result: Promise<Response>) { response = result; },
    }));
    return response;
  };
}

it('leaves non-page requests, API, MCP and other origins to the browser', () => {
  const fetch = vi.fn().mockResolvedValue(new Response());
  const request = worker(fetch);
  for (const url of ['/api', '/api/events', '/mcp', '/mcp/tools', 'https://example.org/']) {
    expect(request(url), url).toBeUndefined();
  }
  expect(request('/', 'POST')).toBeUndefined();
  expect(request('/icon-192.png', 'GET', 'no-cors')).toBeUndefined();
  expect(fetch).not.toHaveBeenCalled();
});

it('preserves HTTP errors and only shows the offline page on a network failure', async () => {
  const denied = new Response('denied', { status: 403 });
  const request = worker(vi.fn().mockResolvedValueOnce(denied).mockRejectedValueOnce(new TypeError()));
  expect(await request('/')).toBe(denied);
  const offline = await request('/agents/demo');
  expect(offline?.status).toBe(503);
  expect(offline?.headers.get('content-type')).toBe('text/html; charset=utf-8');
  expect(await offline?.text()).toContain('重新连接');
});
