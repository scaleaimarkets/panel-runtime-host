// A sleeping state store must not lose which version of an app is current. Run: node --test test/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, mkdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const listen = (s) => new Promise((r) => s.listen(0, '127.0.0.1', () => r(s.address().port)));
const until = async (f, ms = 20000) => { for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 100))) if (await f()) return true; return false; };

function repo(root, name) {
  const dir = join(root, name);
  mkdirSync(dir);
  writeFileSync(join(dir, 'package.json'), '{"name":"x"}');
  writeFileSync(join(dir, 'server.js'), `require('http').createServer((q, r) => r.end('${name}')).listen(process.env.PORT, '127.0.0.1')`);
  const git = (...a) => execFileSync('git', a, { cwd: dir, stdio: 'ignore', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } });
  git('init', '-b', 'main'); git('add', '.'); git('commit', '-m', 'x');
  return dir;
}

test('saves survive a store that is waking up, and an old copy never replaces a new one', async () => {
  const root = mkdtempSync(join(tmpdir(), 'prt-'));
  const rows = new Map(); let refuse = 0;
  const store = createServer((q, r) => {
    let b = ''; q.on('data', (c) => (b += c)); q.on('end', () => {
      if (q.method !== 'GET' && refuse > 0) { refuse--; return r.writeHead(503).end(); }
      if (q.method === 'POST') { const x = JSON.parse(b); rows.set(x.id, x); return r.writeHead(201).end(); }
      if (q.method === 'DELETE') { rows.delete(new URL(q.url, 'http://x').searchParams.get('id').slice(3)); return r.writeHead(204).end(); }
      r.setHeader('content-type', 'application/json'); r.end(JSON.stringify([...rows.values()]));
    });
  });
  const cb = createServer((q, r) => { q.resume(); q.on('end', () => r.end('{}')); });
  const [sp, cp] = [await listen(store), await listen(cb)];
  const job = (id, name, extra = {}) => ({ deploymentId: id, projectId: 'p1', projectSlug: 'app', deploymentSlug: id, gitURL: repo(root, name), gitBranch: 'main', framework: 'node', runtime: 'server', installCommand: 'true', buildCommand: 'true', startCommand: 'node server.js', callbackUrl: `http://127.0.0.1:${cp}/`, callbackToken: 't', gitToken: 'g', ...extra });
  const port = 21000 + (process.pid % 900);
  const start = () => spawn(process.execPath, ['index.js'], { stdio: 'ignore', env: { ...process.env, PORT: String(port), PANEL_RUNTIME_PORT: String(port), PANEL_RUNTIME_TOKEN: 'tok', PANEL_RUNTIME_ROOT: mkdtempSync(join(root, 'r-')), PANEL_RUNTIME_KEEP_GIT_TOKEN: '1', PANEL_RUNTIME_STATE_RETRY_MS: '50', PANEL_RUNTIME_MIN_FREE_MB: '0', PANEL_RUNTIME_STATE_URL: `http://127.0.0.1:${sp}`, PANEL_RUNTIME_STATE_KEY: 'k' } });
  const h = { authorization: 'Bearer tok', 'content-type': 'application/json' };
  const deploy = (j) => fetch(`http://127.0.0.1:${port}/deployments`, { method: 'POST', headers: h, body: JSON.stringify(j) });
  const up = () => until(() => fetch(`http://127.0.0.1:${port}/health`).then((r) => r.ok, () => false));
  const body = (id) => fetch(`http://127.0.0.1:${port}/proxy/${id}/`, { headers: h }).then((r) => r.text(), () => '');
  let host = start();
  try {
    assert.ok(await up());
    await deploy(job('old', 'v1')); assert.ok(await until(async () => (await body('old')) === 'v1'));
    refuse = 6; // the store is asleep for the next deployment
    await deploy(job('new', 'v2')); assert.ok(await until(async () => (await body('new')) === 'v2'));
    assert.ok(await until(() => rows.has('new') && rows.get('new').running && !rows.has('old')), JSON.stringify([...rows.keys()]));
    host.kill('SIGKILL'); await new Promise((r) => setTimeout(r, 300));
    host = start(); assert.ok(await up());
    assert.ok(await until(async () => (await body('new')) === 'v2'), 'the newest version comes back after a restart');
  } finally { host.kill('SIGKILL'); store.close(); cb.close(); }
});

test('two releases started together leave only the newer one running', async () => {
  const root = mkdtempSync(join(tmpdir(), 'prt-'));
  const beat = join(root, 'beats');
  writeFileSync(beat, '');
  const cb = createServer((q, r) => { q.resume(); q.on('end', () => r.end('{}')); });
  const cp = await listen(cb);
  const make = (id) => {
    const dir = repo(root, id);
    writeFileSync(join(dir, 'server.js'), `require('http').createServer((q, r) => r.end('${id}')).listen(process.env.PORT, '127.0.0.1'); setInterval(() => require('fs').appendFileSync(${JSON.stringify(beat)}, '${id} '), 50)`);
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qam', 'y'], { cwd: dir });
    return { deploymentId: id, projectId: 'p2', projectSlug: 'app', deploymentSlug: id, gitURL: dir, gitBranch: 'main', framework: 'node', runtime: 'server', installCommand: 'sleep 0.8', buildCommand: 'true', startCommand: 'node server.js', callbackUrl: `http://127.0.0.1:${cp}/`, callbackToken: 't' };
  };
  const port = 22000 + (process.pid % 900);
  // A real clone takes seconds, so its files land after the replaced release's folder was cleaned up.
  const bin = join(root, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'git'), `#!/bin/sh\nsleep 0.6\nexec ${execFileSync('which', ['git']).toString().trim()} "$@"\n`, { mode: 0o755 });
  const host = spawn(process.execPath, ['index.js'], { stdio: 'ignore', env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, PORT: String(port), PANEL_RUNTIME_PORT: String(port), PANEL_RUNTIME_TOKEN: 'tok', PANEL_RUNTIME_ROOT: mkdtempSync(join(root, 'r-')), PANEL_RUNTIME_MIN_FREE_MB: '0' } });
  const h = { authorization: 'Bearer tok', 'content-type': 'application/json' };
  const beats = () => readFileSync(beat, 'utf8').split(' ');
  try {
    assert.ok(await until(() => fetch(`http://127.0.0.1:${port}/health`).then((r) => r.ok, () => false)));
    const jobs = [make('first'), make('second')];
    for (const j of jobs) await fetch(`http://127.0.0.1:${port}/deployments`, { method: 'POST', headers: h, body: JSON.stringify(j) });
    assert.ok(await until(() => beats().includes('second')), 'the newer release runs');
    await new Promise((r) => setTimeout(r, 2500));
    const before = beats().length;
    await new Promise((r) => setTimeout(r, 1000));
    assert.deepEqual([...new Set(beats().slice(before).filter(Boolean))], ['second'], 'nothing else is still running');
  } finally { await fetch(`http://127.0.0.1:${port}/deployments/second/stop`, { method: 'POST', headers: h }).catch(() => {}); host.kill('SIGTERM'); cb.close(); }
});
