// Only the jobs listed for a project on the host run. Run: node --test test/   (takes up to a minute)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const until = async (f, ms) => { for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 200))) if (await f()) return true; return false; };
test('a listed job wakes the app and carries the secret; an unlisted one never runs', { timeout: 100000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'prc-')); const dir = join(root, 'a'); mkdirSync(dir);
  const seen = []; const hits = createServer((q, r) => { seen.push(q.url + ' ' + q.headers['x-auth']); r.end(); }); await new Promise((r) => hits.listen(0, '127.0.0.1', r));
  const cb = createServer((q, r) => { q.resume(); q.on('end', () => r.end('{}')); }); await new Promise((r) => cb.listen(0, '127.0.0.1', r));
  writeFileSync(join(dir, 'package.json'), '{}'); writeFileSync(join(dir, 'vercel.json'), JSON.stringify({ crons: [{ path: '/api/cron/sync', schedule: '* * * * *' }, { path: '/api/cron/outreach', schedule: '* * * * *' }] }));
  writeFileSync(join(dir, 'server.js'), `const h=require('http');h.createServer((q,r)=>{h.get('http://127.0.0.1:${hits.address().port}'+q.url,{headers:{'x-auth':q.headers.authorization||'-'}});r.end('ok')}).listen(process.env.PORT,'127.0.0.1')`);
  const git = (...a) => execFileSync('git', a, { cwd: dir, stdio: 'ignore', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } }); git('init', '-b', 'main'); git('add', '.'); git('commit', '-m', 'x');
  const port = 24000 + (process.pid % 900);
  const host = spawn(process.execPath, ['index.js'], { stdio: 'ignore', env: { ...process.env, PORT: String(port), PANEL_RUNTIME_TOKEN: 't', PANEL_RUNTIME_ROOT: join(root, 'd'), PANEL_RUNTIME_SLEEP_MS: '500', PANEL_RUNTIME_CRONS: '{"app":["/api/cron/sync"]}' } });
  try {
    assert.ok(await until(() => fetch(`http://127.0.0.1:${port}/health`).then((r) => r.ok, () => false), 8000));
    await fetch(`http://127.0.0.1:${port}/deployments`, { method: 'POST', headers: { authorization: 'Bearer t', 'content-type': 'application/json' }, body: JSON.stringify({ deploymentId: 'd1', projectId: 'p', projectSlug: 'app', gitURL: dir, gitBranch: 'main', framework: 'node', runtime: 'server', startCommand: 'node server.js', env: { CRON_SECRET: 's3' }, callbackUrl: `http://127.0.0.1:${cb.address().port}/`, callbackToken: 'x' }) });
    assert.ok(await until(() => seen.length > 0, 75000), 'the job ran'); await new Promise((r) => setTimeout(r, 1500));
    assert.deepEqual([...new Set(seen)], ['/api/cron/sync Bearer s3']);
  } finally { host.kill(); hits.close(); cb.close(); }
});
