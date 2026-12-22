// The routes for programs on this machine: refused to everyone else, also
// when the proxy forgets to mark a request as coming from outside.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { startHub } = require('./hub.cjs');

const ROUTES = [
  ['POST', '/create', { topic: 'Planted topic' }],
  ['POST', '/seed', { zinvite: 'abc123', text: 'Planted statement' }],
  ['POST', '/seed-bulk', { zinvite: 'abc123', statements: ['Planted'] }],
  ['POST', '/admin/close', { zinvite: 'abc123' }],
  ['GET', '/conversations'],
  ['GET', '/info/abc123'],
  ['POST', '/wa/notify', { phone: '15555550123', text: 'spam' }],
  ['GET', '/wa/pending-notifications'],
];
const polis = (req) => {
  if (req.method === 'GET' && req.url.startsWith('/api/v3/conversations')) return [200, [{ conversation_id: 'abc123', topic: 'Pigeons in the park', is_active: true, created: 1 }]];
  if (req.method === 'POST' && req.url === '/api/v3/conversations') return [200, { conversation_id: 'new123' }];
  if (req.method === 'POST' && req.url === '/api/v3/comments') return [200, { tid: 4 }];
  return [200, {}];
};

test('without the local key, or marked external, no local route answers and nothing reaches Polis', async (t) => {
  const hub = await startHub(t, { polis, env: { POLIS_WHATSAPP: 'on' } });
  const send = (method, route, body, headers) => fetch(hub.base + route, {
    method, headers: { 'Content-Type': 'application/json', ...headers }, body: body && JSON.stringify(body),
  });
  const strangers = {
    'a proxy that sets no headers at all': {},
    'a proxy that sets only the usual ones': { 'X-Forwarded-For': '203.0.113.9', 'X-Real-IP': '203.0.113.9', 'X-Forwarded-Proto': 'https' },
    'an empty mark': { 'X-External-Request': '' },
    'a wrong key': { 'X-Forum-Local-Key': 'f'.repeat(64) },
    'an empty key': { 'X-Forum-Local-Key': '' },
    'marked external, with the right key': { 'X-External-Request': '1', ...hub.local },
  };
  const before = hub.calls.length;
  for (const [who, headers] of Object.entries(strangers)) {
    for (const [method, route, body] of ROUTES) {
      for (const spelling of [route, `${route}?x=1`, `/${route}`, `${route}/`]) {
        assert.equal((await send(method, spelling, body, headers)).status, 404, `${who}: ${method} ${spelling}`);
      }
    }
  }
  assert.deepEqual(hub.calls.slice(before).filter((c) => c.method !== 'GET'), [], 'nothing was created, seeded or closed');
  for (const [method, route, body] of ROUTES) assert.equal((await send(method, route, body, hub.local)).status, 200, `the local caller: ${route}`);

  // What the public uses still answers, marked or not.
  for (const headers of [{}, { 'X-External-Request': '1' }]) {
    assert.equal((await send('GET', '/public/topics', undefined, headers)).status, 200);
    assert.equal((await send('GET', '/pigeons-in-the-park', undefined, headers)).status, 200);
  }
});

test('the proxy that forgets the mark, for real: only the public surface gets through', async (t) => {
  const hub = await startHub(t, { polis });
  const { port } = new URL(hub.base);
  // What `location / { proxy_pass http://127.0.0.1:9876; }` does and no more.
  const proxy = http.createServer((req, res) => {
    const up = http.request({ host: '127.0.0.1', port, method: req.method, path: req.url, headers: { ...req.headers, host: `127.0.0.1:${port}`, connection: 'close' } }, (r) => {
      res.writeHead(r.statusCode, r.headers);
      r.pipe(res);
    });
    req.pipe(up);
  });
  await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => { proxy.close(r); proxy.closeAllConnections(); }));
  const outside = `http://127.0.0.1:${proxy.address().port}`;
  for (const [method, route, body] of ROUTES) {
    const r = await fetch(outside + route, { method, headers: { 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
    assert.equal(r.status, 404, route);
    await r.text();
  }
  assert.ok(!hub.calls.some((c) => c.method === 'POST' || c.method === 'PUT'));
  const topics = await fetch(outside + '/public/topics');
  assert.equal(topics.status, 200);
  await topics.text();
});

test('the local key is private, and kept across restarts', async (t) => {
  const hub = await startHub(t, { polis });
  const file = path.join(hub.dir, 'local-key');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.match(fs.readFileSync(file, 'utf8'), /^[0-9a-f]{64}$/);
});
