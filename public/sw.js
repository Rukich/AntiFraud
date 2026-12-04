// Сервис-воркер SAQ. Ничего не кэширует, чтобы на сцене всегда была свежая версия,
// но показывает понятную страницу, если ноутбук-сервер недоступен.

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

const OFFLINE = `<!DOCTYPE html><html lang="ru"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>SAQ</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#f6f6f3;color:#1b1b19;font-family:Inter,'Segoe UI',system-ui,sans-serif;text-align:center;padding:24px}
h1{font-size:24px;font-weight:600;margin:0 0 10px}p{font-size:16px;line-height:1.55;color:#55554f;max-width:420px;margin:0 auto}button{margin-top:20px;height:44px;padding:0 20px;border-radius:12px;border:0;background:#1f4fd1;color:#fff;font-size:16px;font-weight:500}</style>
</head><body><div><h1>Нет связи с сервером SAQ</h1>
<p>Проверьте, что ноутбук включён и окно start.bat открыто. Если сервер перезапускали — адрес мог смениться, отсканируйте QR-код заново.</p>
<button onclick="location.reload()">Подключиться снова</button></div></body></html>`;

self.addEventListener('fetch', (e) => {
  if (e.request.mode !== 'navigate') return;
  e.respondWith(
    fetch(e.request).catch(() => new Response(OFFLINE, { headers: { 'content-type': 'text/html; charset=utf-8' } }))
  );
});
