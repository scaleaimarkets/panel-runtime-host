// Idle applications sleep, wake on request, survive a crash and a restart, and builds take turns. Run: node --test test/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, mkdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const until = async (f, ms = 20000) => { for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 60))) if (await f()) return true; return false; };

test('sleep, wake, crash, restart and one build at a time', async () => {
  const root = mkdtempSync(join(tmpdir(), 'prs-'));
  const log = join(root, 'builds.log');
  const repo = (name) => {
    const dir = join(root, name); mkdirSync(dir);
    writeFileSync(join(dir, 'package.json'), '{"name":"x"}');
    writeFileSync(join(dir, 'server.js'), `require('http').createServer((q, r) => { if (q.url === '/crash') process.exit(3); r.end('${name}:' + process.pid) }).listen(process.env.PORT, '127.0.0.1')`);
    const git = (...a) => execFileSync('git', a, { cwd: dir, stdio: 'ignore', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } });
    git('init', '-b', 'main'); git('add', '.'); git('commit', '-m', 'x');
    return dir;
  };
  const cb = createServer((q, r) => { q.resume(); q.on('end', () => r.end('{}')); });
  await new Promise((r) => cb.listen(0, '127.0.0.1', r));
  const port = 22000 + (process.pid % 900);
  const data = join(root, 'data');
  const start = () => spawn(process.execPath, ['index.js'], { stdio: 'ignore', env: { ...process.env, PORT: String(port), PANEL_RUNTIME_TOKEN: 'tok', PANEL_RUNTIME_ROOT: data, PANEL_RUNTIME_SLEEP_MS: '700' } });
  const h = { authorization: 'Bearer tok', 'content-type': 'application/json' };
  const base = `http://127.0.0.1:${port}`;
  const deploy = (id, env = {}) => fetch(`${base}/deployments`, { method: 'POST', headers: h, body: JSON.stringify({ deploymentId: id, projectId: id, projectSlug: id, deploymentSlug: id, gitURL: repo(id), gitBranch: 'main', framework: 'node', runtime: 'server', buildCommand: `echo start >> ${log}; sleep 0.5; echo end >> ${log}`, startCommand: 'node server.js', env, callbackUrl: `http://127.0.0.1:${cb.address().port}/`, callbackToken: 't' }) });
  const status = async () => Object.fromEntries((await fetch(`${base}/health`).then((r) => r.json(), () => ({ apps: [] }))).apps.map((a) => [a.id, a.status]));
  const get = (id, p = '/') => fetch(`${base}/proxy/${id}${p}`, { headers: h }).then((r) => r.text(), () => '');
  let host = start();
  try {
    assert.ok(await until(() => fetch(`${base}/health`).then((r) => r.ok, () => false)));
    await Promise.all([deploy('one'), deploy('two'), deploy('timers', { PANEL_ALWAYS_ON: '1' })]);
    assert.ok(await until(async () => { const s = await status(); return s.one === 'sleeping' && s.two === 'sleeping' && s.timers === 'running'; }), JSON.stringify(await status()));
    assert.equal(readFileSync(log, 'utf8'), 'start\nend\n'.repeat(3), 'builds took turns');
    const together = await Promise.all([get('one'), get('one'), get('one')]);
    assert.match(together[0], /^one:\d+$/); assert.equal(new Set(together).size, 1, 'one process for simultaneous requests');
    assert.equal((await status()).two, 'sleeping', 'waking one leaves the other asleep');
    await get('two', '/crash');
    assert.ok(await until(async () => /^two:/.test(await get('two'))), 'a crashed app comes back');
    host.kill('SIGKILL'); await new Promise((r) => setTimeout(r, 300)); host = start();
    assert.ok(await until(async () => (await status()).timers === 'running'));
    assert.match(await get('one'), /^one:/, 'answers after a restart without a rebuild');
    assert.equal(readFileSync(log, 'utf8').split('\n').length, 7, 'no rebuild after a restart');
  } finally { host.kill('SIGTERM'); cb.close(); }
});
