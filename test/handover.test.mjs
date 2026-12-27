// A new version takes over without a gap, a failed one changes nothing, and an app's own timers never run twice.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, mkdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const until = async (f, ms = 20000) => { for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 60))) if (await f()) return true; return false; };

test('a release replaces the live version only once it runs', async () => {
  const root = mkdtempSync(join(tmpdir(), 'prh-'));
  const beat = join(root, 'beats'); writeFileSync(beat, '');
  const repo = (name) => {
    const dir = join(root, name); mkdirSync(dir);
    writeFileSync(join(dir, 'package.json'), '{"name":"x"}');
    // Slow to start, and every process notes each 50 ms that it is alive.
    writeFileSync(join(dir, 'server.js'), `const n = '${name}'; const b = () => { if (process.env.PANEL_ALWAYS_ON) require('fs').appendFileSync(${JSON.stringify(beat)}, n + ' ' + Date.now() + '\\n') }; b(); setInterval(b, 50); setTimeout(() => require('http').createServer((q, r) => r.end(n)).listen(process.env.PORT, '127.0.0.1'), 700)`);
    const git = (...a) => execFileSync('git', a, { cwd: dir, stdio: 'ignore', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } });
    git('init', '-b', 'main'); git('add', '.'); git('commit', '-m', 'x');
    return dir;
  };
  const done = {};
  const cb = createServer((q, r) => { let b = ''; q.on('data', (d) => { b += d; }); q.on('end', () => { const m = JSON.parse(b || '{}'); if (m.type === 'complete') done[m.deploymentId] = m.success; r.end('{}'); }); });
  await new Promise((r) => cb.listen(0, '127.0.0.1', r));
  const port = 23000 + (process.pid % 900);
  const data = join(root, 'data');
  const start = () => spawn(process.execPath, ['index.js'], { stdio: 'ignore', env: { ...process.env, PORT: String(port), PANEL_RUNTIME_TOKEN: 'tok', PANEL_RUNTIME_ROOT: data, PANEL_RUNTIME_SLEEP_MS: '60000', PANEL_RUNTIME_FONT_RETRY_MS: '50' } });
  const h = { authorization: 'Bearer tok', 'content-type': 'application/json' };
  const base = `http://127.0.0.1:${port}`;
  const deploy = (project, id, more = {}) => fetch(`${base}/deployments`, { method: 'POST', headers: h, body: JSON.stringify({ deploymentId: id, projectId: project, projectSlug: project, deploymentSlug: id, gitURL: repo(id), gitBranch: 'main', framework: 'node', runtime: 'server', buildCommand: 'sleep 0.6', startCommand: 'node server.js', env: {}, callbackUrl: `http://127.0.0.1:${cb.address().port}/`, callbackToken: 't', ...more }) });
  const get = (id) => fetch(`${base}/proxy/${id}/`, { headers: h }).then((r) => r.text(), () => 'unreachable');
  let host = start();
  try {
    assert.ok(await until(() => fetch(`${base}/health`).then((r) => r.ok, () => false)));
    await deploy('web', 'web1');
    assert.ok(await until(() => done.web1));
    // A steady visitor that keeps using the first address.
    const seen = []; let visiting = true;
    const visitor = (async () => { while (visiting) { seen.push(await get('web1')); await new Promise((r) => setTimeout(r, 20)); } })();
    await deploy('web', 'web2', { buildCommand: 'exit 1' });
    assert.ok(await until(() => done.web2 === false), 'a failed build is reported');
    await deploy('web', 'web3', { startCommand: 'node -e "process.exit(1)"' });
    assert.ok(await until(() => done.web3 === false), 'a version that will not start is reported');
    await new Promise((r) => setTimeout(r, 200));
    assert.deepEqual([...new Set(seen)], ['web1'], 'the live version answered throughout');
    host.kill('SIGKILL'); visiting = false; await visitor;
    await new Promise((r) => setTimeout(r, 300)); host = start();
    assert.ok(await until(async () => (await get('web1')) === 'web1'), 'after a restart the live version is back, not the failed one');
    seen.length = 0; visiting = true;
    const second = (async () => { while (visiting) { seen.push(await get('web1')); await new Promise((r) => setTimeout(r, 20)); } })();
    await deploy('web', 'web4');
    assert.ok(await until(() => done.web4));
    await until(() => seen.at(-1) === 'web4', 3000);
    visiting = false; await second;
    assert.deepEqual([...new Set(seen)], ['web1', 'web4'], 'no request failed while the new version took over');

    const tries = join(root, 'tries');
    await deploy('font', 'font1', { buildCommand: `echo x >> ${tries}; [ $(wc -l < ${tries}) -ge 2 ] || { echo 'An error occurred in \`next/font\`.'; exit 1; }` });
    assert.ok(await until(() => 'font1' in done)); assert.equal(done.font1, true, 'a build stopped by a font download is tried again');
    const plain = join(root, 'plain');
    await deploy('plain', 'plain1', { buildCommand: `echo x >> ${plain}; exit 1` });
    assert.ok(await until(() => 'plain1' in done)); assert.equal(readFileSync(plain, 'utf8'), 'x\n', 'any other failure is reported at once');

    const on = { env: { PANEL_ALWAYS_ON: '1' } };
    await deploy('timer', 'timer1', on);
    assert.ok(await until(() => done.timer1));
    await deploy('timer', 'timer2', { ...on, startCommand: 'node -e "process.exit(1)"' });
    assert.ok(await until(() => done.timer2 === false));
    assert.ok(await until(async () => (await get('timer1')) === 'timer1'), 'its timers resume when the new version fails');
    await deploy('timer', 'timer3', on);
    assert.ok(await until(() => done.timer3));
    assert.equal(await get('timer1'), 'timer3');
    const lines = readFileSync(beat, 'utf8').trim().split('\n').map((l) => l.split(' '));
    const last = Math.max(...lines.filter(([n]) => n === 'timer1').map(([, t]) => Number(t)));
    const first = Math.min(...lines.filter(([n]) => n === 'timer3').map(([, t]) => Number(t)));
    assert.ok(first >= last, `the old timers stopped before the new ones began (${first - last} ms)`);
  } finally { for (const id of ['web4', 'font1', 'timer3', 'web1', 'timer1']) await fetch(`${base}/deployments/${id}/stop`, { method: 'POST', headers: h }).catch(() => {}); host.kill('SIGTERM'); cb.close(); }
});
