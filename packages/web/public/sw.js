const offlinePage = `<!doctype html>
<html lang="zh-CN">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>无法连接 Atline</title>
    <style>
      body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #fff; color: #171717; font: 16px/1.6 system-ui, sans-serif; text-align: center; }
      main { max-width: 22em; padding: 24px; }
      h1 { font-size: 22px; }
      p { color: #525252; }
      button { padding: 10px 24px; border: 0; border-radius: 12px; background: #005ec2; color: #fff; font: inherit; cursor: pointer; }
    </style>
  </head>
  <body>
    <main>
      <h1>暂时无法连接 Atline</h1>
      <p>请检查网络连接，并确认电脑上的 Atline 正在运行。</p>
      <button onclick="location.reload()">重新连接</button>
    </main>
  </body>
</html>`;

self.addEventListener('install', event => event.waitUntil(self.skipWaiting()));
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));

self.addEventListener('fetch', event => {
  const { request } = event;
  if (request.method !== 'GET' || request.mode !== 'navigate') return;
  const { origin, pathname } = new URL(request.url);
  if (origin !== self.location.origin || /^\/(?:api|mcp)(?:\/|$)/i.test(pathname)) return;

  event.respondWith(fetch(request).catch(() => new Response(offlinePage, {
    status: 503,
    headers: { 'Content-Type': 'text/html; charset=utf-8' },
  })));
});
