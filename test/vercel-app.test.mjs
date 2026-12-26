// The adapter that serves a built site and its api/ functions. Run: node --test test/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createRequire } from 'node:module';
const { compile, fill } = createRequire(import.meta.url)('../adapters/vercel-app.cjs');

test('route patterns behave as in vercel.json', () => {
  assert.deepEqual(compile('/api/:path*')('/api/a/b'), { path: 'a/b' });
  assert.deepEqual(compile('/api/:path*')('/api'), { path: '' });
  assert.equal(compile('/((?!api/).*)')('/api/x'), null);
  assert.deepEqual(compile('/((?!api/).*)')('/pricing/a'), { 1: 'pricing/a' });
  assert.deepEqual(compile('/(.+)/assets/(.+)')('/x/assets/y.js'), { 1: 'x', 2: 'y.js' });
  assert.ok(compile('/((?!assets/|favicon|api/).*)')('/'));
  assert.equal(compile('/r/:code')('/r/a/b'), null);
  assert.deepEqual(fill('/api/main?__path=:path*', { path: 'a/b' }), { text: '/api/main?__path=a/b', extra: [] });
  assert.deepEqual(fill('/assets/$2', { 1: 'x', 2: 'y.js' }).text, '/assets/y.js');
  assert.deepEqual(fill('/api', { path: 'q' }).extra, [['path', 'q']]);
});

test('serves files, functions, helpers, web handlers, raw bodies and rewrites', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'va-'));
  const put = (f, t) => { mkdirSync(join(dir, f, '..'), { recursive: true }); writeFileSync(join(dir, f), t); };
  put('package.json', '{"type":"module"}');
  put('secret.txt', 'no');
  put('dist/index.html', '<h1>home</h1>'); put('dist/assets/app-Ab12Cd34.js', '0123456789');
  put('vercel.json', JSON.stringify({ outputDirectory: 'dist', headers: [{ source: '/(.*)', headers: [{ key: 'X-Frame-Options', value: 'DENY' }] }], redirects: [{ source: '/old/:id', destination: '/new/:id' }], rewrites: [{ source: '/named/(.*)', destination: '/api/index' }, { source: '/file', destination: '/api/echo.js' }, { source: '/v1/:path*', destination: '/api?p=:path*' }, { source: '/((?!api/).*)', destination: '/index.html' }] }));
  put('api/index.js', 'export default (q, r) => r.json({ url: q.url, query: q.query })');
  put('api/echo.js', 'export default (q, r) => r.status(201).json({ body: q.body, cookie: q.cookies.a })');
  put('api/raw.js', 'export default async (q, r) => { let s = ""; for await (const c of q) s += c; r.send(s) }');
  put('api/web.js', 'export async function POST(q) { return new Response((await q.text()) + new URL(q.url).searchParams.get("x"), { status: 202 }) }');
  put('api/item/[id].js', 'export default (q, r) => r.json(q.query)');
  put('api/boom.js', 'export default () => { throw new Error("secret detail") }');
  put('api/_lib/x.js', 'export default (q, r) => r.send("private")');
  const port = 23000 + (process.pid % 900);
  const p = spawn(process.execPath, [resolve('adapters/vercel-app.cjs')], { cwd: dir, stdio: 'ignore', env: { ...process.env, PORT: String(port) } });
  const go = (u, o) => fetch(`http://127.0.0.1:${port}${u}`, { redirect: 'manual', ...o });
  try {
    for (let i = 0; i < 100; i++) { if (await go('/').then(() => true, () => false)) break; await new Promise((r) => setTimeout(r, 50)); }
    let r = await go('/'); assert.equal(await r.text(), '<h1>home</h1>'); assert.equal(r.headers.get('x-frame-options'), 'DENY');
    assert.equal(await (await go('/deep/page')).text(), '<h1>home</h1>');
    r = await go('/assets/app-Ab12Cd34.js'); assert.match(r.headers.get('cache-control'), /immutable/);
    r = await go('/assets/app-Ab12Cd34.js', { headers: { range: 'bytes=2-4' } }); assert.equal(r.status, 206); assert.equal(await r.text(), '234');
    r = await go('/old/7'); assert.equal(r.status, 308); assert.equal(r.headers.get('location'), '/new/7');
    r = await go('/api/echo', { method: 'POST', headers: { 'content-type': 'application/json', cookie: 'a=1' }, body: '{"k":2}' }); assert.equal(r.status, 201); assert.deepEqual(await r.json(), { body: { k: 2 }, cookie: '1' });
    assert.equal((await go('/api/echo', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{bad' })).status, 400);
    assert.equal(await (await go('/api/raw', { method: 'POST', body: 'signed body' })).text(), 'signed body');
    r = await go('/api/web?x=9', { method: 'POST', body: 'b' }); assert.equal(r.status, 202); assert.equal(await r.text(), 'b9');
    assert.equal((await go('/api/web')).status, 405);
    assert.deepEqual(await (await go('/api/item/5?q=1')).json(), { q: '1', id: '5' });
    assert.deepEqual(await (await go('/v1/a/b?z=1')).json(), { url: '/v1/a/b?z=1&p=a%2Fb', query: { z: '1', p: 'a/b' } });
    assert.equal((await (await go('/named/x')).json()).url, '/named/x', 'a rewrite to /api/index reaches api/index.js');
    assert.equal((await go('/file', { method: 'POST' })).status, 201, 'a rewrite may name the file with its extension');
    r = await go('/api/boom'); assert.equal(r.status, 500); assert.doesNotMatch(await r.text(), /secret/);
    assert.equal((await go('/api/_lib/x')).status, 404, 'files starting with _ are not functions');
    for (const u of ['/..%2fsecret.txt', '/%2e%2e/secret.txt', '/.env']) assert.notEqual(await (await go(u)).text(), 'no');
  } finally { p.kill(); }
});
