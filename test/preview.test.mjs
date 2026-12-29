// A preview runs next to the live version of its project and never takes its place, its traffic or its jobs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const until = async (f, ms = 20000) => { for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 60))) if (await f()) return true; return false; };

test('a preview never replaces the live version', async () => {
  const root = mkdtempSync(join(tmpdir(), 'prh-'));
  const repo = join(root, 'repo'); mkdirSync(repo);
  writeFileSync(join(repo, 'package.json'), '{"name":"x"}');
  writeFileSync(join(repo, 'vercel.json'), '{"crons":[{"path":"/job","schedule":"0 0 1 1 *"}]}');
  writeFileSync(join(repo, 'server.js'), "require('http').createServer((q, r) => r.end(process.env.NAME)).listen(process.env.PORT, '127.0.0.1')");
  const git = (...a) => execFileSync('git', a, { cwd: repo, stdio: 'ignore', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } });
  git('init', '-b', 'main'); git('add', '.'); git('commit', '-m', 'x');
  const done = {};
  const cb = createServer((q, r) => { let b = ''; q.on('data', (d) => { b += d; }); q.on('end', () => { const m = JSON.parse(b || '{}'); if (m.type === 'complete') done[m.deploymentId] = m.success ? 'ok' : m.error; r.end('{}'); }); });
  await new Promise((r) => cb.listen(0, '127.0.0.1', r));
  const port = 24000 + (process.pid % 900);
  const start = () => spawn(process.execPath, ['index.js'], { stdio: 'ignore', env: { ...process.env, PORT: String(port), PANEL_RUNTIME_TOKEN: 'tok', PANEL_RUNTIME_ROOT: join(root, 'data'), PANEL_RUNTIME_SLEEP_MS: '60000', PANEL_RUNTIME_CRONS: '{"web":["/job"]}' } });
  const h = { authorization: 'Bearer tok', 'content-type': 'application/json' };
  const base = `http://127.0.0.1:${port}`;
  const deploy = async (id, target, env = {}) => {
    await fetch(`${base}/deployments`, { method: 'POST', headers: h, body: JSON.stringify({ deploymentId: id, projectId: 'web', projectSlug: 'web', deploymentSlug: id, ...(target ? { target } : {}), gitURL: repo, gitBranch: 'main', framework: 'node', runtime: 'server', startCommand: 'node server.js', env: { NAME: id, ...env }, callbackUrl: `http://127.0.0.1:${cb.address().port}/`, callbackToken: 't' }) });
    assert.ok(await until(() => id in done), `${id} reported back`);
    return done[id];
  };
  const get = (id) => fetch(`${base}/proxy/${id}/`, { headers: h }).then((r) => (r.ok ? r.text() : r.status), () => 'unreachable');
  const jobs = async (id) => ((await fetch(`${base}/deployments/${id}`, { headers: h }).then((r) => r.json())).crons || []).length;
  const up = () => until(() => fetch(`${base}/health`).then((r) => r.ok, () => false));
  const promote = (id) => fetch(`${base}/deployments/${id}/promote`, { method: 'POST', headers: h }).then((r) => r.status);
  let host = start();
  try {
    assert.ok(await up());
    await deploy('live1'); // sent by a control plane that does not name the target yet
    await deploy('pre1', 'preview');
    assert.equal(await get('live1'), 'live1', 'the live version still answers');
    assert.equal(await get('pre1'), 'pre1');
    assert.deepEqual([await jobs('live1'), await jobs('pre1')], [1, 0], 'only the live version runs the jobs');

    host.kill('SIGTERM'); await new Promise((r) => host.once('exit', r)); host = start(); assert.ok(await up());
    assert.ok(await until(async () => (await get('live1')) === 'live1'), 'both are back after a restart');
    assert.equal(await get('pre1'), 'pre1');

    await deploy('pre2', 'preview');
    assert.equal(await get('pre1'), 'pre2', 'a new preview replaces the previous one');
    assert.equal(await get('live1'), 'live1');
    await deploy('live2', 'production');
    assert.equal(await get('live1'), 'live2', 'a release replaces the live version');
    assert.equal(await get('pre2'), 'pre2', 'and leaves the preview alone');

    assert.match(await deploy('pre3', 'preview', { PANEL_ALWAYS_ON: '1' }), /timers/, 'an app with its own timers is not run twice');
    assert.equal(await get('live2'), 'live2');
    assert.equal(await get('pre2'), 'pre2');

    assert.equal(await promote('nothere'), 404);
    assert.equal(await promote('pre2'), 200);
    assert.equal(await get('live2'), 'pre2', 'a promoted preview takes over');
    assert.equal(await jobs('pre2'), 1);
    await deploy('pre4', 'preview');
    assert.equal(await get('pre2'), 'pre2', 'and the next preview does not replace it');
    host.kill('SIGTERM'); await new Promise((r) => host.once('exit', r)); host = start(); assert.ok(await up());
    assert.ok(await until(async () => (await get('pre2')) === 'pre2'), 'a promotion outlives a restart');
    assert.equal(await jobs('pre2'), 1);
  } finally { host.kill('SIGTERM'); cb.close(); }
});
