import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const MAX_FILE = 100 * 1024 * 1024;
const assets = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/style.css', ['style.css', 'text/css; charset=utf-8']],
]);

function fail(status, message) {
  return Object.assign(new Error(message), { status });
}

function target(headers) {
  let base;
  try { base = new URL(headers['x-nexus-url']); } catch { throw fail(400, 'Некорректный URL Nexus.'); }
  if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password || base.search || base.hash) {
    throw fail(400, 'Нужен HTTP(S) URL Nexus без логина, пароля и query-параметров.');
  }
  if (/\/repository(?:\/|$)/i.test(base.pathname)) throw fail(400, 'Укажите базовый URL Nexus, без /repository/…');
  const repository = headers['x-nexus-repository'];
  if (!repository || !/^[a-zA-Z0-9_.-]+$/.test(repository)) throw fail(400, 'Некорректное имя репозитория.');
  if (!/^Basic [A-Za-z0-9+/]+=*$/.test(headers.authorization ?? '')) throw fail(400, 'Укажите логин и пароль.');
  base.pathname = base.pathname.replace(/\/$/, '') + '/service/rest/v1/components';
  base.searchParams.set('repository', repository);
  return base;
}

export function createApp() {
  let uploading = false;
  return createServer(async (req, res) => {
    const json = (status, data) => {
      if (!res.destroyed) {
        res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify(data));
      }
    };
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy', "default-src 'self'; style-src 'self'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    try {
      // Protect the local proxy from cross-site requests and DNS rebinding.
      const local = new URL('http://' + req.headers.host);
      if (!['localhost', '127.0.0.1', '[::1]'].includes(local.hostname)) throw fail(403, 'Открывайте UI через localhost.');
      if (req.method === 'GET') {
        if (req.url === '/health') return json(200, { ok: true });
        const asset = assets.get(req.url);
        if (!asset) throw fail(404, 'Не найдено.');
        const body = await readFile(new URL('./public/' + asset[0], import.meta.url));
        res.writeHead(200, { 'Content-Type': asset[1], 'Cache-Control': 'no-store' });
        return res.end(body);
      }
      if (req.method !== 'POST' || req.url !== '/api/upload') throw fail(404, 'Не найдено.');
      if (req.headers.origin !== local.origin) throw fail(403, 'Недопустимый источник запроса.');
      const url = target(req.headers);
      let filename;
      try { filename = decodeURIComponent(req.headers['x-file-name'] ?? ''); } catch { throw fail(400, 'Некорректное имя файла.'); }
      if (!/^[^/\\\x00-\x1f]+\.tgz$/i.test(filename)) throw fail(400, 'Выберите npm-архив .tgz.');
      if (Number(req.headers['content-length']) > MAX_FILE) throw fail(413, 'Максимальный размер файла — 100 МиБ.');
      if (uploading) throw fail(429, 'Другая загрузка ещё выполняется. Повторите позже.');
      uploading = true;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 120_000);
      const disconnect = () => { if (!res.writableEnded) controller.abort(); };
      res.on('close', disconnect);
      try {
        const chunks = [];
        let size = 0;
        for await (const chunk of req) {
          size += chunk.length;
          if (size > MAX_FILE) throw fail(413, 'Максимальный размер файла — 100 МиБ.');
          chunks.push(chunk);
        }
        const buffer = Buffer.concat(chunks);
        if (buffer.length < 2 || buffer[0] !== 0x1f || buffer[1] !== 0x8b) throw fail(400, 'Файл не является gzip-архивом.');
        const form = new FormData();
        form.append('npm.asset', new Blob([buffer], { type: 'application/gzip' }), filename);
        const upstream = await fetch(url, {
          method: 'POST', headers: { Authorization: req.headers.authorization }, body: form,
          redirect: 'manual', signal: controller.signal,
        });
        // Do not echo upstream bodies: they may contain credentials or server internals.
        await upstream.body?.cancel();
        if (!upstream.ok) {
          const hints = {
            400: 'Проверьте npm-архив и тип репозитория (npm hosted). Версия может уже существовать.',
            401: 'Неверный логин или пароль.', 403: 'Нет прав на загрузку в этот репозиторий.',
            404: 'Проверьте URL Nexus и имя репозитория.', 409: 'Такая версия пакета уже существует.',
            413: 'Nexus или его прокси отклонил размер файла.',
          };
          throw fail(502, `Nexus HTTP ${upstream.status}. ${hints[upstream.status] ?? 'Проверьте настройки и журнал Nexus.'}`);
        }
        json(200, { ok: true });
      } finally {
        clearTimeout(timer);
        res.off('close', disconnect);
        uploading = false;
      }
    } catch (error) {
      json(error.status ?? 502, { error: error.status ? error.message :
        error.name === 'AbortError' ? 'Превышено время ожидания Nexus (120 с) или загрузка прервана.' :
          'Не удалось подключиться к Nexus. Проверьте адрес, сеть и TLS-сертификат.' });
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  createApp().listen(Number(process.env.PORT ?? 3080), process.env.HOST ?? '127.0.0.1', () => {
    console.log(`Nexus Uploader: http://localhost:${process.env.PORT ?? 3080}`);
  });
}
