import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { gzipSync } from 'node:zlib';
import { createApp } from '../server.mjs';

async function listen(server) {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${server.address().port}`;
}
async function close(server) {
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
}

test('uploads original archive as npm.asset with credentials and context path', async () => {
  const archive = gzipSync('test npm archive bytes');
  let received;
  const nexus = createServer(async (req, res) => {
    const body = [];
    for await (const chunk of req) body.push(chunk);
    const form = await new Request('http://nexus/upload', {
      method: 'POST', headers: { 'Content-Type': req.headers['content-type'] }, body: Buffer.concat(body),
    }).formData();
    received = { path: req.url, auth: req.headers.authorization, file: form.get('npm.asset') };
    res.writeHead(204).end();
  });
  const app = createApp();
  const upstream = await listen(nexus);
  const base = await listen(app);
  try {
    assert.equal((await fetch(base)).status, 200);
    for (const path of ['/app.js', '/style.css', '/health']) assert.equal((await fetch(base + path)).status, 200);
    const response = await fetch(base + '/api/upload', { method: 'POST', body: archive, headers: {
      Origin: base, 'X-Nexus-Url': upstream + '/nexus/', 'X-Nexus-Repository': 'npm-hosted',
      Authorization: 'Basic ' + Buffer.from('user:secret').toString('base64'),
      'X-File-Name': encodeURIComponent('библиотека-1.0.tgz'),
    } });
    assert.deepEqual(await response.json(), { ok: true });
    assert.equal(received.path, '/nexus/service/rest/v1/components?repository=npm-hosted');
    assert.equal(received.auth, 'Basic dXNlcjpzZWNyZXQ=');
    assert.equal(received.file.name, 'библиотека-1.0.tgz');
    assert.deepEqual(Buffer.from(await received.file.arrayBuffer()), archive);
  } finally { await close(app); await close(nexus); }
});

test('validates input, rejects cross-site calls, and safely reports Nexus errors', async () => {
  let calls = 0;
  let status = 401;
  const nexus = createServer((req, res) => { calls++; req.resume(); res.writeHead(status).end('sensitive upstream body'); });
  const app = createApp();
  const upstream = await listen(nexus);
  const base = await listen(app);
  const headers = { Origin: base, 'X-Nexus-Url': upstream, 'X-Nexus-Repository': 'npm-hosted', Authorization: 'Basic dTpw', 'X-File-Name': 'demo.tgz' };
  const upload = (override = {}, body = gzipSync('test')) => fetch(base + '/api/upload', { method: 'POST', headers: { ...headers, ...override }, body });
  try {
    assert.equal((await upload({ Origin: 'http://evil.example' })).status, 403);
    assert.equal((await upload({ 'X-Nexus-Url': 'file:///etc/passwd' })).status, 400);
    assert.equal((await upload({ 'X-Nexus-Url': upstream + '/repository/npm-hosted' })).status, 400);
    assert.equal((await upload({ 'X-Nexus-Repository': '../admin' })).status, 400);
    assert.equal((await upload({ Authorization: '' })).status, 400);
    assert.equal((await upload({ 'X-File-Name': 'bad.zip' })).status, 400);
    assert.equal((await upload({}, 'not gzip')).status, 400);
    assert.equal(calls, 0);
    for (const code of [401, 403, 404, 409, 500, 302]) {
      status = code;
      const response = await upload();
      assert.equal(response.status, 502);
      const data = await response.json();
      assert.match(data.error, new RegExp(`Nexus HTTP ${code}`));
      assert.doesNotMatch(data.error, /sensitive/);
    }
    assert.equal(calls, 6);
  } finally { await close(app); await close(nexus); }
});
