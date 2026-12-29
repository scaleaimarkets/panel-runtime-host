#!/usr/bin/env node
/**
 * AutoCompute Panel — runtime host.
 *
 * Static deployments are files in the object store. Dynamic applications
 * (Next.js SSR, API servers, Express/Node apps, WebSocket services) are
 * processes: this service clones the repository, installs and builds it,
 * starts it on an allocated loopback port, and proxies requests to it.
 * Static frameworks that need a build step (Vite, Create React App, Angular,
 * Astro static, …) are also built here: the output directory is uploaded to
 * the control plane through the same authenticated callback and served from
 * object storage. The Next.js control plane never runs application code
 * itself.
 *
 * Zero dependencies: it only needs Node and git. Logs, status and completion
 * go back to the control plane through the authenticated callback URL, with
 * the same single-use token model as the container builder.
 *
 * Environment:
 *   PORT                         listen port (default 9100)
 *   PANEL_RUNTIME_TOKEN          shared bearer token (required in production)
 *   PANEL_RUNTIME_ROOT           where app directories live (default ./.runtime-data)
 *   PANEL_RUNTIME_READY_TIMEOUT_MS  startup wait (default 60000)
 *   PANEL_RUNTIME_BUILD_TIMEOUT_MS  install/build timeout (default 600000)
 *   PANEL_RUNTIME_MAX_APPS       cap on retained app records (default 100)
 */

'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const net = require('net');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');
const { createScheduler } = require('./cron.js');

const PORT = Number(process.env.PORT || 9100);
const HOST = process.env.HOST || '0.0.0.0';
const TOKEN = process.env.PANEL_RUNTIME_TOKEN || '';
const ROOT = process.env.PANEL_RUNTIME_ROOT || path.join(__dirname, '.runtime-data');
const APPS_DIR = path.join(ROOT, 'apps');
const READY_TIMEOUT_MS = Number(process.env.PANEL_RUNTIME_READY_TIMEOUT_MS || 60000);
const BUILD_TIMEOUT_MS = Number(process.env.PANEL_RUNTIME_BUILD_TIMEOUT_MS || 600000);
const MAX_APPS = Number(process.env.PANEL_RUNTIME_MAX_APPS || 100);
// Free hosts wipe the local disk on restart. With this on, the clone token is
// kept in the state file so a restart can re-clone and rebuild without help.
const KEEP_GIT_TOKEN = process.env.PANEL_RUNTIME_KEEP_GIT_TOKEN === '1';
// Durable deployment state (CosmoBase REST URL + service key). Optional.
const STATE_STORE_URL = String(process.env.PANEL_RUNTIME_STATE_URL || '').replace(/\/+$/, '');
const STATE_STORE_KEY = String(process.env.PANEL_RUNTIME_STATE_KEY || '');
// Table that holds the saved deployments. A second runtime host uses its own
// table so two hosts never restore the same applications.
const STATE_STORE_TABLE = String(process.env.PANEL_RUNTIME_STATE_TABLE || 'panel_runtime_state').replace(/[^a-zA-Z0-9_]/g, '') || 'panel_runtime_state';
const LOG_LIMIT = 500;
const MAX_OUTPUT_FILES = Number(process.env.PANEL_RUNTIME_MAX_FILES || 5000);
const MAX_OUTPUT_FILE_BYTES = Number(process.env.PANEL_RUNTIME_MAX_FILE_BYTES || 25 * 1024 * 1024);
const OUTPUT_BATCH_FILES = 150;
const OUTPUT_BATCH_BYTES = 2 * 1024 * 1024;
const STATIC_FALLBACK_DIRS = ['dist', 'build', 'out', 'public', '_site', '.output/public', '.vercel/output/static', 'site', 'www'];
const ADAPTERS_DIR = path.join(__dirname, 'adapters');
// Optional user-defined Docker network shared by the runtime host. With a
// mounted Docker socket, container jobs join this network and are reached by
// name instead of a host loopback port mapping.
const DOCKER_NETWORK = String(process.env.PANEL_DOCKER_NETWORK || '').trim();

fs.mkdirSync(APPS_DIR, { recursive: true });

// Self-hosted additions (free hosts such as Botkeep / small VMs):
//  - deployments are remembered in <ROOT>/state/<deploymentId>.json, so a
//    restarted runtime host starts the last deployment again by itself;
//  - an optional outbound heartbeat keeps hosts that sleep on outbound-idle awake.
const STATE_DIR = path.join(ROOT, 'state');
fs.mkdirSync(STATE_DIR, { recursive: true });
const HEARTBEAT_URL = String(process.env.PANEL_RUNTIME_HEARTBEAT_URL || '').trim();
const HEARTBEAT_MS = Math.max(30000, Number(process.env.PANEL_RUNTIME_HEARTBEAT_MS || 120000));

// Many applications share one host. An application nobody has asked for in SLEEP_MS is stopped and kept
// ready on disk; the next request starts it again and waits for it. 0 turns sleeping off. A project that runs
// its own timers sets PANEL_ALWAYS_ON=1 and is never put to sleep.
const SLEEP_MS = Math.max(0, Number(process.env.PANEL_RUNTIME_SLEEP_MS || 0));
// Above this much application memory, the least recently used applications are put to sleep early. 0 = off.
const APPS_MEMORY_MB = Math.max(0, Number(process.env.PANEL_RUNTIME_APPS_MEMORY_MB || 0));
// A build needs more memory than running the result. While one runs, applications get at most this much.
const BUILD_APPS_MEMORY_MB = Math.max(0, Number(process.env.PANEL_RUNTIME_BUILD_APPS_MEMORY_MB || 0));

/** deploymentId -> app record */
const apps = new Map();

// ------------------------------------------------------------------ helpers

function sendJson(res, status, body) {
  if (res.headersSent) return;
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(text),
    'Cache-Control': 'no-store'
  });
  res.end(text);
}

function readBody(req, limit = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function readJson(req) {
  const buf = await readBody(req);
  try {
    return JSON.parse(buf.toString('utf8') || '{}');
  } catch {
    throw new Error('Invalid JSON body');
  }
}

function authorised(req) {
  if (!TOKEN) return true;
  const header = String(req.headers.authorization || '');
  const presented = header.replace(/^Bearer\s+/i, '').trim();
  if (!presented) return false;
  const a = Buffer.from(presented);
  const b = Buffer.from(TOKEN);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function safeId(id) {
  const clean = String(id || '').replace(/[^a-zA-Z0-9_-]/g, '');
  if (!clean) throw new Error('Invalid deployment id');
  return clean;
}

// Child processes get a small allowlist of the host environment plus the
// project's own variables. Platform secrets (runtime token, database keys,
// session keys) must never leak into customer code.
const ENV_ALLOW = ['PATH', 'HOME', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TMPDIR', 'TZ', 'USER', 'SHELL'];

function baseEnv() {
  const out = {};
  for (const key of ENV_ALLOW) if (process.env[key] !== undefined) out[key] = process.env[key];
  out.CI = '1';
  out.FORCE_COLOR = '0';
  return out;
}

function projectEnv(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const [k, v] of Object.entries(raw)) {
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(k) && v !== undefined && v !== null) out[k] = String(v);
  }
  return out;
}

// ---------------------------------------------------------- static output

const MIME_BY_EXT = {
  html: 'text/html; charset=utf-8',
  htm: 'text/html; charset=utf-8',
  js: 'application/javascript; charset=utf-8',
  mjs: 'application/javascript; charset=utf-8',
  cjs: 'application/javascript; charset=utf-8',
  css: 'text/css; charset=utf-8',
  json: 'application/json; charset=utf-8',
  map: 'application/json; charset=utf-8',
  txt: 'text/plain; charset=utf-8',
  xml: 'application/xml; charset=utf-8',
  svg: 'image/svg+xml',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  ico: 'image/x-icon',
  woff: 'font/woff',
  woff2: 'font/woff2',
  ttf: 'font/ttf',
  otf: 'font/otf',
  eot: 'application/vnd.ms-fontobject',
  wasm: 'application/wasm',
  pdf: 'application/pdf',
  mp4: 'video/mp4',
  webm: 'video/webm',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  webmanifest: 'application/manifest+json',
  manifest: 'text/cache-manifest'
};

function contentTypeForFile(rel) {
  const ext = path.extname(rel).slice(1).toLowerCase();
  return MIME_BY_EXT[ext] || 'application/octet-stream';
}

function findStaticOutput(workDir, job) {
  const explicit = String(job.outputDirectory || '').trim().replace(/^\.?\/+/, '').replace(/\/+$/, '');
  const candidates = [];
  if (explicit) candidates.push(explicit);
  for (const c of STATIC_FALLBACK_DIRS) if (!candidates.includes(c)) candidates.push(c);

  let firstWithHtml = null;
  for (const rel of candidates) {
    const dir = path.resolve(workDir, rel);
    if (!(dir === workDir || dir.startsWith(workDir + path.sep))) continue;
    let isDir = false;
    try {
      isDir = fs.statSync(dir).isDirectory();
    } catch {
      continue;
    }
    if (!isDir) continue;
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    if (entries.some((e) => e.isFile() && e.name === 'index.html')) return { dir, rel };
    if (!firstWithHtml && entries.some((e) => e.isFile() && e.name.endsWith('.html'))) {
      firstWithHtml = { dir, rel };
    }
  }
  return firstWithHtml;
}

function collectOutputFiles(rootDir) {
  const files = [];
  let total = 0;
  const skip = new Set(['.git', 'node_modules', '.DS_Store', '.vercel']);
  const walk = (dir, relBase) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (skip.has(entry.name) || entry.name.startsWith('.env')) continue;
      const full = path.join(dir, entry.name);
      const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        walk(full, rel);
        continue;
      }
      if (!entry.isFile()) continue;
      const size = fs.statSync(full).size;
      if (size > MAX_OUTPUT_FILE_BYTES) {
        throw new Error(`Output file "${rel}" is larger than ${Math.round(MAX_OUTPUT_FILE_BYTES / 1048576)} MB`);
      }
      if (files.length >= MAX_OUTPUT_FILES) {
        throw new Error(`Static output has more than ${MAX_OUTPUT_FILES} files`);
      }
      files.push({ path: rel, body: fs.readFileSync(full), contentType: contentTypeForFile(rel) });
      total += size;
    }
  };
  walk(rootDir, '');
  return { files, total };
}

async function publishStatic(app, workDir, job) {
  const found = findStaticOutput(workDir, job);
  if (!found) {
    const wanted = [job.outputDirectory, ...STATIC_FALLBACK_DIRS].filter(Boolean).join(', ');
    throw new Error(
      `No static build output found. Looked for index.html in: ${wanted}. Check the build command, or set the output directory in project settings.`
    );
  }
  pushLog(app, `Publishing static output from "${found.rel || '.'}"`);
  await flushLogs(app);

  const { files, total } = collectOutputFiles(found.dir);
  if (files.length === 0) throw new Error(`The output directory "${found.rel || '.'}" is empty`);
  pushLog(app, `Uploading ${files.length} files (${(total / 1024).toFixed(0)} KB)`);
  await flushLogs(app);

  let batch = [];
  let batchBytes = 0;
  let sent = 0;
  const flushBatch = async () => {
    if (batch.length === 0) return;
    const result = await postCallback(app.job, { type: 'files', runtime: 'static', files: batch });
    if (!result || result.ok === false) throw new Error('The control plane did not accept the built files');
    sent += batch.length;
    batch = [];
    batchBytes = 0;
    if (sent % 30 === 0 || sent === files.length) {
      pushLog(app, `Uploaded ${sent}/${files.length} files`);
      await flushLogs(app);
    }
  };

  for (const file of files) {
    const encoded = file.body.toString('base64');
    const approx = encoded.length + 200;
    if (batch.length && (batch.length >= OUTPUT_BATCH_FILES || batchBytes + approx > OUTPUT_BATCH_BYTES)) {
      await flushBatch();
    }
    batch.push({ path: file.path, contentBase64: encoded, contentType: file.contentType });
    batchBytes += approx;
  }
  await flushBatch();
  pushLog(app, `Published ${files.length} files (${(total / 1024).toFixed(0)} KB)`, 'success');
  await flushLogs(app);
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
  });
}

function tcpPing(port, host = '127.0.0.1', timeoutMs = 800) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: String(host || '127.0.0.1'), port: Number(port) });
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs, () => finish(false));
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
  });
}

// -------------------------------------------------------- callbacks & logs

async function postCallback(job, payload) {
  // A job replayed after a restart has no control plane waiting for it.
  if (!job.callbackUrl || !job.callbackToken || String(job.callbackUrl).startsWith('restore:')) return null;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch(job.callbackUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${job.callbackToken}`
        },
        body: JSON.stringify({ deploymentId: job.deploymentId, ...payload }),
        signal: AbortSignal.timeout(15000)
      });
      if (res.ok) return await res.json().catch(() => ({}));
      if (res.status === 401 || res.status === 404) {
        console.error(`[runtime] callback rejected (${res.status}) for ${job.deploymentId}`);
        return null;
      }
    } catch (err) {
      console.error(`[runtime] callback error for ${job.deploymentId}: ${err.message}`);
    }
    await sleep(1000 * (attempt + 1));
  }
  return null;
}

function scheduleFlush(app) {
  if (!app.streaming || app.timer) return;
  app.timer = setTimeout(() => {
    app.timer = null;
    flushLogs(app).catch(() => {});
  }, 900);
}

function pushLog(app, message, level = 'info') {
  const text = String(message).replace(/\r/g, '');
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    const entry = { message: line.slice(0, 4000), level };
    app.logs.push(entry);
    if (app.logs.length > LOG_LIMIT) app.logs.splice(0, app.logs.length - LOG_LIMIT);
    if (app.streaming) {
      app.buffer.push(entry);
      if (app.buffer.length >= 40) {
        flushLogs(app).catch(() => {});
      } else {
        scheduleFlush(app);
      }
    }
  }
}

async function flushLogs(app) {
  if (app.timer) {
    clearTimeout(app.timer);
    app.timer = null;
  }
  if (!app.buffer.length) return;
  const lines = app.buffer.splice(0, app.buffer.length);
  await postCallback(app.job, { type: 'log', lines });
}

// ----------------------------------------------------------- process control

function runCommand(app, command, args, cwd, env, timeoutMs) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    let child;
    try {
      child = spawn(command, args, { cwd, env });
    } catch (err) {
      return finish({ code: 1, error: err.message });
    }
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        /* already gone */
      }
      finish({ code: 124, error: `Timed out after ${Math.round(timeoutMs / 1000)}s` });
    }, timeoutMs);
    child.stdout.on('data', (d) => pushLog(app, d.toString(), 'info'));
    child.stderr.on('data', (d) => pushLog(app, d.toString(), 'warn'));
    child.on('error', (err) => {
      clearTimeout(timer);
      finish({ code: 1, error: err.message });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      finish({ code: code ?? 1 });
    });
  });
}

function stopProcess(app) {
  if (app.container) {
    const name = app.container;
    app.container = null;
    try {
      spawnSync('docker', ['rm', '-f', name], { stdio: 'ignore', timeout: 20000 });
    } catch {
      /* best effort */
    }
  }
  if (!app.pid) return;
  const pid = app.pid;
  app.pid = null;
  try {
    process.kill(-pid, 'SIGTERM');
  } catch {
    try {
      process.kill(pid, 'SIGTERM');
    } catch {
      /* already exited */
    }
  }
  setTimeout(() => {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      /* already exited */
    }
  }, 4000).unref();
}

/** A newer release can arrive while this one is still being prepared. It must then never start. */
function assertCurrent(app) {
  if (app.retired) throw new Error('Replaced by a newer release before it started');
}

function failApp(app, message) {
  app.status = 'error';
  app.error = message;
  stopProcess(app);
  pushLog(app, message, 'error');
  saveState(app);
}

// ------------------------------------------------ durable state store
//
// Free hosts wipe the local disk on restart and spin-down. When a CosmoBase REST
// URL and service key are configured, each deployment's state is also written to
// the panel_runtime_state table (or PANEL_RUNTIME_STATE_TABLE), and restoreApps() brings apps back from there.

function stateStoreOn() {
  return Boolean(STATE_STORE_URL && STATE_STORE_KEY);
}

function stateStoreHeaders(extra = {}) {
  return {
    apikey: STATE_STORE_KEY,
    Authorization: `Bearer ${STATE_STORE_KEY}`,
    'Content-Type': 'application/json',
    ...extra
  };
}

// The store sleeps on a free host and answers 502 or 503 while it wakes. A save that is given up on brings the
// previous version of an app back after the next restart, so keep trying. Only the latest change to an app counts.
const STATE_STORE_RETRY_MS = Number(process.env.PANEL_RUNTIME_STATE_RETRY_MS ?? 5000);
const latestChange = new Map();

async function changeState(id, what, request) {
  if (!stateStoreOn()) return;
  const mine = Symbol(id);
  latestChange.set(id, mine);
  for (let attempt = 1; latestChange.get(id) === mine; attempt++) {
    let problem;
    try {
      const res = await request();
      if (res.ok) break;
      problem = `HTTP ${res.status}`;
      // Anything else is a refusal that will not change by asking again.
      if (res.status < 500 && res.status !== 429 && res.status !== 408) attempt = Infinity;
    } catch (err) {
      problem = err.message;
    }
    if (attempt >= 30) {
      console.error(`[runtime] state store ${what} failed for ${id}: ${problem}`);
      break;
    }
    await sleep(Math.min(STATE_STORE_RETRY_MS * attempt, 30000));
  }
  if (latestChange.get(id) === mine) latestChange.delete(id);
}

function remoteSaveState(rec) {
  const body = JSON.stringify({
    id: rec.id,
    job: rec.job,
    running: rec.running,
    port: rec.port,
    git_token: rec.gitToken || null,
    saved_at: rec.savedAt
  });
  return changeState(rec.id, 'save', () =>
    fetch(`${STATE_STORE_URL}/${STATE_STORE_TABLE}?on_conflict=id`, {
      method: 'POST',
      headers: stateStoreHeaders({ Prefer: 'resolution=merge-duplicates,return=minimal' }),
      body,
      signal: AbortSignal.timeout(10000)
    })
  );
}

function remoteDeleteState(id) {
  return changeState(id, 'delete', () =>
    fetch(`${STATE_STORE_URL}/${STATE_STORE_TABLE}?id=eq.${encodeURIComponent(id)}`, {
      method: 'DELETE',
      headers: stateStoreHeaders(),
      signal: AbortSignal.timeout(10000)
    })
  );
}

// On a cold start the REST service behind the gateway may still be waking up.
async function remoteLoadStates() {
  if (!stateStoreOn()) return [];
  for (let attempt = 0; attempt < 8; attempt++) {
    try {
      const res = await fetch(`${STATE_STORE_URL}/${STATE_STORE_TABLE}?select=*`, {
        headers: stateStoreHeaders(),
        cache: 'no-store',
        signal: AbortSignal.timeout(30000)
      });
      if (res.ok) {
        const rows = await res.json();
        return Array.isArray(rows) ? rows : [];
      }
      console.error(`[runtime] state store load: HTTP ${res.status}`);
    } catch (err) {
      console.error(`[runtime] state store load failed: ${err.message}`);
    }
    await sleep(5000);
  }
  return [];
}

function stateFile(id) {
  return path.join(STATE_DIR, `${id}.json`);
}

/** Persist the last deployment for this project so a restart can resume it. */
function saveState(app) {
  try {
    // A replaced deployment still reports its process ending. That must not bring its record back.
    if (!app || !app.job || app.retired) return;
    const { callbackToken, gitToken, ...safeJob } = app.job;
    const rec = {
      id: app.id,
      job: safeJob,
      status: app.status,
      startedAt: app.startedAt,
      port: app.port,
      savedAt: Date.now(),
      running: app.status === 'running' || app.status === 'starting' || app.status === 'sleeping',
      ...(KEEP_GIT_TOKEN && gitToken ? { gitToken } : {})
    };
    const file = stateFile(app.id);
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(rec));
    fs.renameSync(tmp, file);
    void remoteSaveState(rec);
  } catch (err) {
    console.error(`[runtime] could not save state for ${app && app.id}: ${err.message}`);
  }
}

function removeState(id) {
  try {
    fs.rmSync(stateFile(id), { force: true });
  } catch {
    /* best effort */
  }
  void remoteDeleteState(id);
}

/**
 * A project has two lines: its live version and its preview. A deployment only ever replaces one of its own line.
 * A job that does not name its target is live, as every job was before previews were told apart.
 */
function isPreview(job) {
  return Boolean(job) && job.target === 'preview';
}

function lineOf(job) {
  return `${job.projectId}:${isPreview(job) ? 'preview' : 'live'}`;
}

function sameLine(a, b) {
  return Boolean(a && b) && lineOf(a) === lineOf(b);
}

/** Drop the project's failed and stopped deployments (small disks). A version that still answers is left alone. */
function pruneOldDeployments(current) {
  if (!current || !current.job) return;
  for (const [id, other] of [...apps.entries()]) {
    if (id === current.id) continue;
    if (!sameLine(other.job, current.job)) continue;
    if (other.status !== 'error' && other.status !== 'stopped') continue;
    other.retired = true;
    apps.delete(id);
    removeState(id);
    setTimeout(() => {
      try {
        fs.rmSync(other.dir, { recursive: true, force: true });
      } catch {
        /* best effort */
      }
    }, 100);
  }
}

// Requests can still name a deployment for a moment after its successor took over.
const successors = new Map();

function findApp(id) {
  let at = id;
  for (let hops = 0; hops < 20 && !apps.has(at) && successors.has(at); hops++) at = successors.get(at);
  return apps.get(at);
}

/**
 * The version that is live keeps answering while a new one is built and started; a failed build changes nothing.
 * Two exceptions while the new one starts: the host runs no scheduled jobs for either, and an application that keeps
 * its own timers (PANEL_ALWAYS_ON) is stopped first, because two of them would do the same work twice. Requests for
 * it wait. The returned function ends the hand-over.
 */
async function beginHandover(current) {
  const others = [...apps.values()].filter((a) => a !== current && sameLine(a.job, current.job));
  let done;
  const settled = new Promise((resolve) => { done = resolve; });
  const paused = others.filter((a) => a.status === 'running' && alwaysOn(a));
  current.taking = true;
  for (const other of others) other.handover = settled;
  await Promise.all(paused.map((other) => {
    const { child } = other;
    const gone = child && child.exitCode === null && child.signalCode === null ? new Promise((resolve) => child.once('exit', resolve)) : null;
    other.status = 'sleeping';
    stopProcess(other);
    return gone && Promise.race([gone, sleep(6000)]);
  }));
  return (succeeded) => {
    current.taking = false;
    for (const other of others) other.handover = null;
    if (succeeded) retireOtherDeployments(current);
    done();
    if (!succeeded) for (const other of paused) void wake(other);
  };
}

/** Each line of a project serves one deployment at a time: stop and forget the others of that line. */
function retireOtherDeployments(current) {
  if (!current || !current.job) return;
  for (const [id, other] of [...apps.entries()]) {
    if (id === current.id) continue;
    if (!sameLine(other.job, current.job)) continue;
    other.retired = true;
    successors.set(id, current.id);
    try {
      stopProcess(other);
    } catch {
      /* best effort */
    }
    apps.delete(id);
    removeState(id);
    setTimeout(() => {
      try {
        fs.rmSync(other.dir, { recursive: true, force: true });
      } catch {
        /* best effort */
      }
    }, 100);
  }
}

// ------------------------------------------------------------ build & start

function installAdapters(workDir) {
  if (!fs.existsSync(ADAPTERS_DIR)) return;
  const target = path.join(workDir, '.panel-runtime');
  fs.rmSync(target, { recursive: true, force: true });
  fs.cpSync(ADAPTERS_DIR, target, { recursive: true });
}

function containerPortFor(job) {
  const raw = Number((job.env && job.env.PORT) || 80);
  return Number.isInteger(raw) && raw > 0 && raw < 65536 ? raw : 80;
}

async function startContainer(app, workDir, projectVariables, job) {
  const candidates = ['Dockerfile.vercel', 'Containerfile.vercel', 'Dockerfile', 'Containerfile'];
  const dockerfile = candidates.find((f) => fs.existsSync(path.join(workDir, f)));
  if (!dockerfile) throw new Error('Container runtime needs a Dockerfile or Containerfile at the project root');
  pushLog(app, `Container runtime: using ${dockerfile}`);
  await flushLogs(app);

  const info = await runCommand(app, 'docker', ['info'], workDir, baseEnv(), 20000);
  await flushLogs(app);
  if (info.code !== 0) {
    throw new Error(
      'Container applications need a Docker daemon on the runtime host, and Docker is not available here. Use a host with Docker, or pick another framework preset.'
    );
  }

  const image = `panel-rt-${app.id.toLowerCase()}`;
  pushLog(app, `$ docker build -t ${image} -f ${dockerfile} .`);
  await flushLogs(app);
  const build = await runCommand(
    app,
    'docker',
    ['build', '-t', image, '-f', dockerfile, '.'],
    workDir,
    baseEnv(),
    BUILD_TIMEOUT_MS
  );
  await flushLogs(app);
  if (build.code !== 0) throw new Error(build.error || `Container image build failed (exit ${build.code})`);

  const name = `panel-rt-${app.id.toLowerCase()}`;
  const innerPort = containerPortFor(job);
  const network = DOCKER_NETWORK;
  const targetHost = network ? name : '127.0.0.1';
  const targetPort = network ? innerPort : await freePort();
  app.host = targetHost;
  app.port = targetPort;
  try {
    spawnSync('docker', ['rm', '-f', name], { stdio: 'ignore', timeout: 15000 });
  } catch {
    /* no previous container */
  }

  // Only the project's own variables enter the container; host variables such
  // as PATH or HOME must not replace the image's environment.
  const args = ['run', '-d', '--name', name, '--label', 'autocompute.panel.runtime=true'];
  const publish = network
    ? ['--network', network, '--network-alias', name]
    : ['-p', `127.0.0.1:${targetPort}:${innerPort}`];
  args.push(...publish, '-e', `PORT=${innerPort}`);
  for (const [key, value] of Object.entries(projectVariables)) {
    args.push('-e', `${key}=${value}`);
  }
  args.push(image);

  pushLog(app, `$ docker run --name ${name} ${publish.join(' ')} ${image}`);
  await flushLogs(app);
  const run = await runCommand(app, 'docker', args, workDir, baseEnv(), 60000);
  await flushLogs(app);
  if (run.code !== 0) throw new Error(run.error || `Container failed to start (exit ${run.code})`);
  app.container = name;
  app.status = 'starting';

  const deadline = Date.now() + READY_TIMEOUT_MS;
  let ready = false;
  let running = true;
  while (Date.now() < deadline) {
    if (await tcpPing(targetPort, targetHost)) {
      ready = true;
      break;
    }
    const inspect = spawnSync('docker', ['inspect', '-f', '{{.State.Running}}', name], {
      encoding: 'utf8',
      timeout: 5000
    });
    if (inspect.status !== 0 || String(inspect.stdout || '').trim() !== 'true') {
      running = false;
      break;
    }
    await sleep(250);
  }
  if (!ready) {
    const tail = spawnSync('docker', ['logs', '--tail', '40', name], { encoding: 'utf8', timeout: 10000 });
    if (tail.stdout) pushLog(app, tail.stdout);
    if (tail.stderr) pushLog(app, tail.stderr, 'warn');
    await flushLogs(app);
    throw new Error(
      running
        ? `The container did not start listening on port ${innerPort} within ${Math.round(READY_TIMEOUT_MS / 1000)}s`
        : 'The container exited before it started listening for requests'
    );
  }
}

async function completeSuccess(app) {
  app.streaming = false;
  await flushLogs(app);
  const payload = {
    type: 'complete',
    success: true,
    runtime: app.mode === 'static' ? 'static' : 'server'
  };
  if (app.mode !== 'static') payload.port = app.port;
  await postCallback(app.job, payload);
}

async function completeFailure(app, message) {
  app.streaming = false;
  await flushLogs(app);
  await postCallback(app.job, { type: 'complete', success: false, error: message });
}

// Start the application process on a free loopback port and wait until it listens.
// Used by a fresh deployment and by restoreApps() after a host restart.
async function launchProcess(app, workDir, env, job) {
  app.status = 'starting';
  // A restored record carries the port it had; reuse it when it is still free.
  let port = null;
  if (app.port) {
    const srv = net.createServer();
    port = await new Promise((resolve) => {
      srv.once('error', () => resolve(null));
      srv.listen(app.port, '127.0.0.1', () => srv.close(() => resolve(app.port)));
    });
  }
  if (!port) port = await freePort();
  app.port = port;
  const startCommand = resolveStartCommand(app, workDir, job.startCommand);
  if (!startCommand) throw new Error('No start command found. Set a start command in project settings.');
  const startEnv = {
    ...env,
    PORT: String(port),
    HOST: '0.0.0.0',
    HOSTNAME: '0.0.0.0',
    NODE_ENV: 'production',
    PYTHONUNBUFFERED: '1'
  };
  // On a small host several Node applications share one memory limit. Cap each
  // application's V8 heap when the operator asks for it (PANEL_RUNTIME_NODE_HEAP_MB)
  // so one app cannot exhaust the host and get the others killed.
  const heapMb = Number(process.env.PANEL_RUNTIME_NODE_HEAP_MB || 0);
  if (heapMb > 0) {
    const flag = `--max-old-space-size=${Math.floor(heapMb)}`;
    startEnv.NODE_OPTIONS = String(startEnv.NODE_OPTIONS || env.NODE_OPTIONS || '').includes('--max-old-space-size')
      ? String(startEnv.NODE_OPTIONS || env.NODE_OPTIONS || '')
      : `${String(startEnv.NODE_OPTIONS || env.NODE_OPTIONS || '').trim()} ${flag}`.trim();
  }
  pushLog(app, `$ ${startCommand} (port ${port})`);
  if (app.streaming) await flushLogs(app);

  let exited = false;
  let exitDetail = null;
  app.workDir = workDir;
  assertCurrent(app);
  const child = spawn('bash', ['-lc', startCommand], {
    cwd: workDir,
    env: startEnv,
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe']
  });
  app.child = child;
  app.pid = child.pid || null;
  child.stdout.on('data', (d) => pushLog(app, d.toString(), 'info'));
  child.stderr.on('data', (d) => pushLog(app, d.toString(), 'warn'));
  child.on('error', (err) => {
    exited = true;
    exitDetail = err.message;
  });
  child.on('exit', (code, signal) => {
    exited = true;
    exitDetail = `exit ${code ?? signal}`;
    if (app.status === 'running' || app.status === 'starting') {
      const crashed = app.status === 'running';
      // With sleeping on, the next request starts it again instead of finding it dead.
      app.status = crashed && SLEEP_MS ? 'sleeping' : 'stopped';
      app.pid = null;
      pushLog(app, `Application exited (${exitDetail})`, 'warn');
      saveState(app);
    }
  });

  const deadline = Date.now() + READY_TIMEOUT_MS;
  let ready = false;
  while (Date.now() < deadline) {
    if (exited) break;
    if (await tcpPing(port)) {
      ready = true;
      break;
    }
    await sleep(250);
  }

  if (!ready) {
    throw new Error(
      exited
        ? `The application exited before it started listening (${exitDetail || 'unknown exit'})`
        : `The application did not start listening on its port within ${Math.round(READY_TIMEOUT_MS / 1000)}s`
    );
  }

  assertCurrent(app);
  app.status = 'running';
  app.lastUsed = Date.now();
  pushLog(app, 'Application is running', 'success');
  saveState(app);
  return app;
}

// -------------------------------------------------------- sleep and wake

function alwaysOn(app) {
  return Boolean(app.job && app.job.env && String(app.job.env.PANEL_ALWAYS_ON || '') === '1');
}

function canSleep(app) {
  return app.status === 'running' && app.mode !== 'static' && !app.container && !app.inFlight && !alwaysOn(app);
}

function putToSleep(app) {
  app.status = 'sleeping';
  stopProcess(app);
  pushLog(app, 'Application is asleep; the next request starts it');
}

/** Start a sleeping application once, however many requests arrive for it at the same time. */
function wake(app) {
  if (app.waking) return app.waking;
  app.waking = (async () => {
    try {
      if (app.handover) await app.handover;
      if (app.retired) return false;
      const workDir = app.workDir || path.resolve(app.dir, String(app.job.rootDirectory || '.').trim() || '.');
      makeRoom(APPS_MEMORY_MB, app);
      await launchProcess(app, workDir, { ...baseEnv(), ...projectEnv(app.job.env) }, app.job);
      return true;
    } catch (err) {
      const message = String((err && err.message) || err);
      console.error(`[runtime] could not wake ${app.slug || app.id}: ${message}`);
      stopProcess(app);
      // Stay wakeable: the next request tries again.
      app.status = 'sleeping';
      app.error = message;
      return false;
    } finally {
      app.waking = null;
    }
  })();
  return app.waking;
}

/** Put the least recently used applications to sleep until the rest fit in limitMb. */
function makeRoom(limitMb, except) {
  if (!SLEEP_MS || !limitMb) return;
  const memory = readMemory();
  const rss = new Map(memory.apps.map((a) => [a.slug, a.rssBytes]));
  let used = memory.appsRssBytes;
  const idle = [...apps.values()].filter((a) => a !== except && canSleep(a)).sort((a, b) => (a.lastUsed || 0) - (b.lastUsed || 0));
  while (used > limitMb * 1048576 && idle.length) {
    const app = idle.shift();
    used -= rss.get(app.slug) || 0;
    putToSleep(app);
  }
}

if (SLEEP_MS) {
  setInterval(() => {
    const cutoff = Date.now() - SLEEP_MS;
    for (const app of apps.values()) if (canSleep(app) && (app.lastUsed || 0) < cutoff) putToSleep(app);
    makeRoom(APPS_MEMORY_MB, null);
  }, Math.min(30000, SLEEP_MS)).unref();
}

// ------------------------------------------------------- scheduled jobs

const CRON_TIMEOUT_MS = Number(process.env.PANEL_RUNTIME_CRON_TIMEOUT_MS || 300000);

// {"<project slug>": ["/api/cron/sync", ...]}: jobs to run without a project's own PANEL_CRONS, one by one. Jobs that
// email people, charge cards or trade can so stay off while the rest of the application's jobs run.
let HOST_CRONS = {};
try {
  HOST_CRONS = JSON.parse(process.env.PANEL_RUNTIME_CRONS || '{}');
} catch (err) {
  console.error(`[cron] PANEL_RUNTIME_CRONS is not valid JSON: ${err.message}`);
}

/** The schedules in the application's vercel.json that are turned on. */
function cronJobs(app) {
  // The live version runs the jobs. A preview next to it would run each of them a second time.
  if (isPreview(app.job)) return [];
  const env = (app.job && app.job.env) || {};
  const listed = HOST_CRONS[app.job && app.job.projectSlug];
  const all = String(env.PANEL_CRONS || '') === '1';
  if ((!all && !Array.isArray(listed)) || app.handover || app.taking || !['running', 'sleeping'].includes(app.status)) return [];
  if (!app.crons) {
    try {
      const dir = app.workDir || path.resolve(app.dir, String(app.job.rootDirectory || '.').trim() || '.');
      const list = JSON.parse(fs.readFileSync(path.join(dir, 'vercel.json'), 'utf8')).crons;
      app.crons = (Array.isArray(list) ? list : []).filter((c) => c && typeof c.path === 'string' && c.path.startsWith('/') && (all || listed.includes(c.path)));
    } catch {
      app.crons = [];
    }
  }
  return app.crons;
}

async function callCron(app, job) {
  if (app.status === 'sleeping' || app.waking) await wake(app);
  if (app.status !== 'running') throw new Error('the application did not start');
  app.inFlight = (app.inFlight || 0) + 1;
  try {
    const env = app.job.env || {};
    const base = String(env.NEXT_PUBLIC_BASE_PATH || '').replace(/\/+$/, '');
    const started = Date.now();
    const res = await fetch(`http://127.0.0.1:${app.port}${base}${job.path}`, {
      headers: { 'user-agent': 'vercel-cron/1.0', 'x-forwarded-proto': 'https', ...(env.CRON_SECRET ? { authorization: `Bearer ${env.CRON_SECRET}` } : {}) },
      redirect: 'manual',
      signal: AbortSignal.timeout(CRON_TIMEOUT_MS)
    });
    await res.arrayBuffer();
    app.cronRuns = { ...(app.cronRuns || {}), [job.path]: { at: new Date(started).toISOString(), status: res.status, ms: Date.now() - started } };
    return `${res.status} in ${Date.now() - started} ms`;
  } finally {
    app.inFlight -= 1;
    app.lastUsed = Date.now();
  }
}

const scheduler = createScheduler({ apps: () => [...apps.values()], jobsOf: cronJobs, call: callCron, log: (m) => console.log(m), atOnce: Number(process.env.PANEL_RUNTIME_CRONS_AT_ONCE || 2) });
// A pause outlives a restart of this host: it is a file next to the applications.
const CRONS_PAUSED = path.join(ROOT, 'crons-paused');
scheduler.pause(fs.existsSync(CRONS_PAUSED));
{
  let lastMinute = Math.floor(Date.now() / 60000);
  setInterval(() => {
    const minute = Math.floor(Date.now() / 60000);
    if (minute === lastMinute) return;
    lastMinute = minute;
    scheduler.tick(new Date(minute * 60000));
  }, 5000).unref();
}

// One build at a time: two at once run out of memory on a small host and take the running apps with them.
let buildLine = Promise.resolve();
function buildInTurn(work) {
  const turn = buildLine.then(() => {
    makeRoom(BUILD_APPS_MEMORY_MB, null);
    return work();
  });
  buildLine = turn.catch(() => {});
  return turn;
}

// Bring the last deployment of each project back after a runtime-host restart.
async function restoreApps() {
  let entries = [];
  try {
    entries = fs.readdirSync(STATE_DIR).filter((f) => f.endsWith('.json'));
  } catch {
    entries = [];
  }
  const records = [];
  for (const file of entries) {
    try {
      records.push(JSON.parse(fs.readFileSync(path.join(STATE_DIR, file), 'utf8')));
    } catch {
      removeState(file.replace(/\.json$/, ''));
    }
  }
  // A restart or spin-down on a free host wipes the local state files too, so
  // fall back to the durable copy in Postgres and bring the apps back from it.
  if (records.length === 0 && stateStoreOn()) {
    const rows = await remoteLoadStates();
    for (const row of rows) {
      if (!row || !row.id) continue;
      records.push({
        id: row.id,
        job: row.job,
        status: 'running',
        startedAt: Number(row.saved_at) || Date.now(),
        port: row.port || null,
        running: Boolean(row.running),
        gitToken: row.git_token || null
      });
    }
    if (records.length > 0) console.log(`[runtime] loaded ${records.length} saved deployment(s) from the state store`);
  }
  // Each line of a project has one current deployment: restore only its newest record and
  // drop the older ones, so a restart never brings back a pile of old apps.
  // A version that was live goes before a newer one that failed.
  {
    const newest = new Map();
    for (const rec of records) {
      const pid = rec && rec.job && rec.job.projectId && lineOf(rec.job);
      if (!pid) continue;
      const ts = Number(rec.savedAt || rec.startedAt || 0);
      const prev = newest.get(pid);
      const live = Number(Boolean(rec.running)) - Number(Boolean(prev && prev.running));
      if (!prev || live > 0 || (live === 0 && ts > Number(prev.savedAt || prev.startedAt || 0))) newest.set(pid, rec);
    }
    const keep = new Set([...newest.values()].map((r) => String(r.id)));
    const kept = [];
    for (const rec of records) {
      const pid = rec && rec.job && rec.job.projectId && lineOf(rec.job);
      if (pid && !keep.has(String(rec.id))) {
        removeState(String(rec.id));
        continue;
      }
      kept.push(rec);
    }
    if (kept.length !== records.length) {
      console.log(`[runtime] keeping ${kept.length} current deployment(s), dropping ${records.length - kept.length} older one(s)`);
    }
    records.length = 0;
    records.push(...kept);
  }
  for (const rec of records) {
    let id;
    try {
      id = safeId(String((rec && rec.id) || ''));
    } catch {
      continue;
    }
    // Deployed again while this host was starting: that copy owns the record now.
    if (apps.has(id)) continue;
    if (!rec || !rec.job) {
      removeState(id);
      continue;
    }
    const job = rec.job;
    if (String(job.framework || '') === 'container') {
      removeState(id);
      continue;
    }
    const dir = path.join(APPS_DIR, id);
    const workDir = path.resolve(dir, String(job.rootDirectory || '.').trim() || '.');
    if (!fs.existsSync(dir) || !fs.existsSync(workDir)) {
      // The disk was wiped (a restart or spin-down on a free host). Replay the
      // saved job when the clone token is still held, so the application comes
      // back on its own instead of staying down until someone redeploys it.
      if (!rec.running || !job.gitURL || !rec.gitToken) {
        removeState(id);
        continue;
      }
      console.log(`[runtime] local files lost — rebuilding ${id} from the saved job`);
      await buildAndStart({
        ...job,
        gitToken: rec.gitToken,
        restore: true,
        callbackUrl: 'restore:local',
        callbackToken: 'restore'
      });
      continue;
    }
    if (!rec.running) {
      removeState(id);
      continue;
    }
    const app = {
      id,
      slug: String(job.deploymentSlug || job.projectSlug || ''),
      mode: 'server',
      status: 'starting',
      logs: [],
      buffer: [],
      timer: null,
      streaming: false,
      job: { ...job, callbackUrl: '', callbackToken: '' },
      port: Number.isInteger(rec.port) && rec.port > 0 ? rec.port : null,
      host: '127.0.0.1',
      pid: null,
      child: null,
      container: null,
      dir,
      startedAt: rec.startedAt || Date.now(),
      error: null
    };
    apps.set(id, app);
    if (SLEEP_MS && !alwaysOn(app)) {
      // Everything is on disk: answer the first request instead of starting every application at boot.
      app.status = 'sleeping';
      app.workDir = workDir;
      continue;
    }
    try {
      installAdapters(workDir);
      const env = { ...baseEnv(), ...projectEnv(job.env) };
      console.log(`[runtime] restoring ${id} (${app.slug}) from saved state`);
      await launchProcess(app, workDir, env, job);
      console.log(`[runtime] restored ${id} on port ${app.port}`);
    } catch (err) {
      const message = String(err && err.message ? err.message : err);
      console.error(`[runtime] restore failed for ${id}: ${message}`);
      app.status = 'error';
      app.error = message;
    }
  }
}

/** A fresh deployment of the same project that arrived while this host was still bringing old ones back. */
function replacedWhileRestoring(id, job) {
  return [...apps.values()].some((a) => a.id !== id && a.job && !a.job.restore && a.job.callbackUrl && sameLine(a.job, job) && a.status !== 'error');
}

const FONT_RETRY_MS = Number(process.env.PANEL_RUNTIME_FONT_RETRY_MS ?? 15000);

function fontDownloadFailed(app) {
  const tail = app.logs.slice(-400).map((l) => String((l && l.message) || l)).join('\n');
  const last = tail.slice(tail.lastIndexOf('Building again') + 1);
  return /An error occurred in `?next\/font|Failed to fetch `?[^`\n]+`? from Google Fonts/.test(last);
}

function buildAndStart(job) {
  return buildInTurn(() => buildAndStartNow(job));
}

async function buildAndStartNow(job) {
  const id = safeId(job.deploymentId);
  if (job.restore && replacedWhileRestoring(id, job)) {
    console.log(`[runtime] not restoring ${id}: a newer deployment of the project is here`);
    removeState(id);
    return null;
  }
  const previous = apps.get(id);
  if (previous) {
    stopProcess(previous);
    previous.status = 'stopped';
  }

  const mode = String(job.runtime || 'server').toLowerCase() === 'static' ? 'static' : 'server';
  const app = {
    id,
    slug: String(job.deploymentSlug || job.projectSlug || ''),
    mode,
    status: 'queued',
    logs: [],
    buffer: [],
    timer: null,
    streaming: true,
    job,
    port: null,
    host: '127.0.0.1',
    pid: null,
    child: null,
    container: null,
    dir: path.join(APPS_DIR, id),
    startedAt: Date.now(),
    error: null
  };
  apps.set(id, app);
  pruneApps(id);
  pruneOldDeployments(app);

  let endHandover = null;
  try {
    if (!job.gitURL) throw new Error('gitURL is required');
    if (!job.restore && (!job.callbackUrl || !job.callbackToken)) {
      throw new Error('callbackUrl and callbackToken are required');
    }
    if (isPreview(job) && alwaysOn(app)) {
      throw new Error('No preview was started: this application runs its own timers (PANEL_ALWAYS_ON), and a preview would do their work a second time next to the live version. To allow previews, set PANEL_ALWAYS_ON for production only and make sure the preview settings do not start the timers.');
    }

    app.status = 'building';
    pushLog(app, `Preparing ${job.projectSlug || job.slug || id} (${job.framework || 'node'}, ${mode === 'static' ? 'static build' : 'server'}, branch ${job.gitBranch || 'main'})`);
    await flushLogs(app);

    // Fresh checkout directory for every deployment.
    fs.rmSync(app.dir, { recursive: true, force: true });
    fs.mkdirSync(app.dir, { recursive: true });

    // ------------------------------------------------------------- clone
    const branch = String(job.gitBranch || 'main');
    const safeUrl = String(job.gitURL).replace(/(https?:\/\/)[^/@]*@/, '$1');
    pushLog(app, `$ git clone ${safeUrl} (${branch})`);
    const clonePrefix = [];
    if (job.gitToken) {
      const basic = Buffer.from(`panel-runtime:${job.gitToken}`).toString('base64');
      clonePrefix.push('-c', `http.extraHeader=Authorization: Basic ${basic}`);
    }
    const cloneEnv = { ...baseEnv(), GIT_TERMINAL_PROMPT: '0' };
    let clone = await runCommand(
      app,
      'git',
      [...clonePrefix, 'clone', '--depth', '1', '--branch', branch, String(job.gitURL), app.dir],
      APPS_DIR,
      cloneEnv,
      Math.min(BUILD_TIMEOUT_MS, 120000)
    );
    if (clone.code !== 0) {
      // Some hosts (AutoCompute's built-in CodeGraph) do not serve shallow clones.
      pushLog(app, `Shallow clone failed (${clone.error || `exit ${clone.code}`}) — retrying a full clone`, 'warn');
      fs.rmSync(app.dir, { recursive: true, force: true });
      fs.mkdirSync(app.dir, { recursive: true });
      clone = await runCommand(
        app,
        'git',
        [...clonePrefix, 'clone', '--single-branch', '--branch', branch, String(job.gitURL), app.dir],
        APPS_DIR,
        cloneEnv,
        Math.min(BUILD_TIMEOUT_MS, 180000)
      );
    }
    if (clone.code !== 0) throw new Error(clone.error || `git clone failed (exit ${clone.code})`);

    // ---------------------------------------------------------- work directory
    const requestedRoot = String(job.rootDirectory || '.').trim() || '.';
    const workDir = path.resolve(app.dir, requestedRoot);
    if (!(workDir === app.dir || workDir.startsWith(app.dir + path.sep))) {
      throw new Error('rootDirectory points outside the repository');
    }
    if (!fs.existsSync(workDir)) throw new Error(`Root directory "${requestedRoot}" not found in the repository`);

    const projectVariables = projectEnv(job.env);
    const env = { ...baseEnv(), ...projectVariables };

    // -------------------------------------------------------------- container
    if (String(job.framework || '') === 'container' && mode === 'server') {
      await startContainer(app, workDir, projectVariables, job);
      app.status = 'running';
      pushLog(app, 'Application is running', 'success');
      await completeSuccess(app);
      retireOtherDeployments(app);
      return app;
    }

    // ------------------------------------------------------------- install
    const requestedInstall = String(job.installCommand || '').trim();
    let installCommand = requestedInstall ? resolveInstallCommand(workDir, requestedInstall) : '';
    if (
      installCommand &&
      /^npm\s+(install|ci)\b/.test(requestedInstall) &&
      !fs.existsSync(path.join(workDir, 'package.json'))
    ) {
      pushLog(app, 'No package.json found — skipping install');
      installCommand = '';
    }
    if (installCommand) {
      if (installCommand !== requestedInstall) {
        pushLog(app, `Using the repository package manager instead of "${requestedInstall}"`);
      }
      pushLog(app, `$ ${installCommand}`);
      const install = await runCommand(app, 'bash', ['-lc', installCommand], workDir, env, BUILD_TIMEOUT_MS);
      await flushLogs(app);
      if (install.code !== 0) throw new Error(install.error || `Install step failed (exit ${install.code})`);
    }

    // --------------------------------------------------------------- build
    const buildCommand = String(job.buildCommand || '').trim();
    if (buildCommand) {
      pushLog(app, `$ ${buildCommand}`);
      let build = await runCommand(app, 'bash', ['-lc', buildCommand], workDir, env, BUILD_TIMEOUT_MS);
      // Google Fonts now and then answers in a form Next cannot read. The same build passes a little later.
      for (let again = 1; build.code !== 0 && again <= 2 && fontDownloadFailed(app); again++) {
        pushLog(app, 'The web fonts could not be downloaded. Building again', 'warn');
        await sleep(FONT_RETRY_MS * again);
        build = await runCommand(app, 'bash', ['-lc', buildCommand], workDir, env, BUILD_TIMEOUT_MS);
      }
      await flushLogs(app);
      if (build.code !== 0) throw new Error(build.error || `Build step failed (exit ${build.code})`);
      // Only the next build of this same checkout would use it, and every deployment is a new checkout.
      fs.rmSync(path.join(workDir, '.next', 'cache'), { recursive: true, force: true });
    }
    assertCurrent(app);

    // ---------------------------------------------------------------- static
    if (mode === 'static') {
      await publishStatic(app, workDir, job);
      app.status = 'ready';
      pushLog(app, 'Build complete', 'success');
      await completeSuccess(app);
      retireOtherDeployments(app);
      return app;
    }

    // --------------------------------------------------------------- start
    installAdapters(workDir);
    endHandover = await beginHandover(app);
    await launchProcess(app, workDir, env, job);
    await completeSuccess(app);
    endHandover(true);
    return app;
  } catch (err) {
    const message = String(err?.message || err);
    failApp(app, message);
    if (endHandover) endHandover(false);
    await completeFailure(app, message);
    return app;
  }
}

// Match the package manager the repository actually uses when the preset gave
// the generic `npm install`. Explicit install commands are never rewritten.
function resolveInstallCommand(workDir, requested) {
  if (!/^npm\s+(install|ci)\b/.test(requested)) return requested;
  const has = (name) => fs.existsSync(path.join(workDir, name));
  if (has('pnpm-lock.yaml')) return 'pnpm install --frozen-lockfile || pnpm install';
  if (has('yarn.lock')) return 'yarn install --frozen-lockfile || yarn install';
  if (has('bun.lock') || has('bun.lockb')) return 'bun install --frozen-lockfile || bun install';
  return requested;
}

// A preset's `npm start` is only right when package.json has a start script.
// When it does not, use the package main entry or a conventional server file.
function resolveStartCommand(app, workDir, requested) {
  const cmd = String(requested || '').trim();
  let pkg = null;
  const pkgPath = path.join(workDir, 'package.json');
  if (fs.existsSync(pkgPath)) {
    try {
      pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    } catch {
      pkg = null;
    }
  }
  const scripts = pkg && pkg.scripts ? pkg.scripts : {};
  const hasStart = typeof scripts.start === 'string' && scripts.start.trim().length > 0;
  const nodeFallback = () => {
    if (pkg && typeof pkg.main === 'string' && pkg.main.trim()) return `node ${pkg.main.trim()}`;
    for (const f of [
      'server.js',
      'index.js',
      'app.js',
      'server.mjs',
      'index.mjs',
      'app.mjs',
      'src/server.js',
      'src/index.js',
      'src/app.js',
      'src/server.mjs',
      'src/index.mjs'
    ]) {
      if (fs.existsSync(path.join(workDir, f))) return `node ${f}`;
    }
    return '';
  };

  if (!cmd) {
    if (hasStart) return 'npm start';
    const fb = nodeFallback();
    if (fb) {
      pushLog(app, `No start command set — using "${fb}"`);
      return fb;
    }
    return pkg ? 'npm start' : '';
  }
  if (pkg && !hasStart && /^npm\s+(run\s+)?start$/.test(cmd)) {
    const fb = nodeFallback();
    if (fb) {
      pushLog(app, `No start script in package.json — using "${fb}"`);
      return fb;
    }
  }
  return cmd;
}

function pruneApps(keepId) {
  if (apps.size <= MAX_APPS) return;
  const removable = [...apps.values()]
    .filter((a) => a.id !== keepId && a.status !== 'running' && a.status !== 'sleeping' && a.status !== 'starting' && a.status !== 'building')
    .sort((a, b) => a.startedAt - b.startedAt);
  while (apps.size > MAX_APPS && removable.length) {
    const old = removable.shift();
    apps.delete(old.id);
  }
}

// ------------------------------------------------------------------ proxying

const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade'
]);

// The serve plane replaces Authorization with the runtime token so this host
// can authenticate the call. The client's own Authorization header travels in
// x-panel-client-authorization and is restored here, before the application
// sees the request. Without it the runtime token must never reach the app.
const CLIENT_AUTH_HEADER = 'x-panel-client-authorization';

function applyClientAuthorization(headers) {
  const key = Object.keys(headers).find((k) => k.toLowerCase() === CLIENT_AUTH_HEADER);
  const client = key !== undefined ? headers[key] : undefined;
  if (key !== undefined) delete headers[key];
  if (client !== undefined) headers.authorization = client;
  else delete headers.authorization;
}

async function proxyRequest(req, res, app, restWithSearch) {
  if (app && (app.status === 'sleeping' || app.waking)) await wake(app);
  if (app && app.retired) app = findApp(app.id); // replaced while this request waited
  if (!app || app.status !== 'running' || !app.port) {
    return sendJson(res, 502, { error: 'No running application for this deployment' });
  }
  app.lastUsed = Date.now();
  app.inFlight = (app.inFlight || 0) + 1;
  res.once('close', () => {
    app.inFlight -= 1;
    app.lastUsed = Date.now();
  });
  const targetPath = restWithSearch.startsWith('/') ? restWithSearch : `/${restWithSearch}`;
  const headers = { ...req.headers };
  for (const name of HOP_BY_HOP) delete headers[name];
  applyClientAuthorization(headers);
  const publicHost = req.headers['x-forwarded-host'] || req.headers.host || `127.0.0.1:${app.port}`;
  headers.host = publicHost;
  headers['x-forwarded-host'] = publicHost;
  headers['x-forwarded-proto'] = req.headers['x-forwarded-proto'] || (req.socket.encrypted ? 'https' : 'http');
  headers['x-forwarded-for'] = [req.headers['x-forwarded-for'], req.socket.remoteAddress].filter(Boolean).join(', ');
  headers['x-panel-deployment'] = app.slug || app.id;
  // Tell the application it is reached through the Panel proxy. A platform
  // application (AutoCompute itself) then serves its console on the public
  // hostname instead of routing that hostname back into the serve plane.
  headers['x-panel-proxy'] = 'panel-runtime';

  const proxyReq = http.request(
    {
      host: app.host || '127.0.0.1',
      port: app.port,
      method: req.method,
      path: targetPath,
      headers
    },
    (proxyRes) => {
      const outHeaders = {};
      for (const [k, v] of Object.entries(proxyRes.headers)) {
        if (v === undefined) continue;
        if (HOP_BY_HOP.has(k.toLowerCase())) continue;
        if (k.toLowerCase().startsWith('x-middleware-')) continue;
        outHeaders[k] = v;
      }
      outHeaders['x-panel-deployment'] = app.slug || app.id;
      res.writeHead(proxyRes.statusCode || 502, outHeaders);
      proxyRes.pipe(res);
    }
  );

  proxyReq.on('error', (err) => {
    if (!res.headersSent) {
      sendJson(res, 502, { error: 'The application is not responding', detail: err.code || err.message });
    } else {
      res.destroy();
    }
  });
  req.on('aborted', () => proxyReq.destroy());
  req.pipe(proxyReq);
}

async function handleUpgrade(req, socket, head) {
  let pathname;
  try {
    pathname = new URL(req.url, 'http://runtime.local').pathname;
  } catch {
    socket.destroy();
    return;
  }
  const match = pathname.match(/^\/proxy\/([^/]+)(\/.*)?$/);
  if (!match) return socket.destroy();
  if (!TOKEN || !authorised(req)) return socket.destroy();
  let app = findApp(decodeURIComponent(match[1]));
  if (app && (app.status === 'sleeping' || app.waking)) await wake(app);
  if (app && app.retired) app = findApp(app.id); // replaced while this request waited
  if (!app || app.status !== 'running' || !app.port) return socket.destroy();
  app.inFlight = (app.inFlight || 0) + 1;
  socket.once('close', () => {
    app.inFlight -= 1;
    app.lastUsed = Date.now();
  });

  const target = net.connect(app.port, app.host || '127.0.0.1', () => {
    const search = new URL(req.url, 'http://runtime.local').search;
    const rest = (match[2] || '/') + search;
    let headText = `${req.method} ${rest} HTTP/1.1\r\n`;
    const clientAuth = req.headers[CLIENT_AUTH_HEADER];
    let wroteAuth = false;
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
      const key = req.rawHeaders[i];
      const value = req.rawHeaders[i + 1];
      if (/^(proxy-|connection$|upgrade$|keep-alive$)/i.test(key)) continue;
      if (key.toLowerCase() === CLIENT_AUTH_HEADER) continue;
      if (key.toLowerCase() === 'authorization') {
        if (clientAuth !== undefined) {
          headText += `Authorization: ${clientAuth}\r\n`;
          wroteAuth = true;
        }
        continue;
      }
      headText += `${key}: ${value}\r\n`;
    }
    if (!wroteAuth && clientAuth !== undefined) headText += `Authorization: ${clientAuth}\r\n`;
    headText += `Connection: Upgrade\r\nUpgrade: ${req.headers.upgrade || 'websocket'}\r\n\r\n`;
    target.write(headText);
    if (head && head.length) target.write(head);
    socket.pipe(target);
    target.pipe(socket);
  });
  target.on('error', () => socket.destroy());
  socket.on('error', () => target.destroy());
}


// ------------------------------------------------------------------ memory

function readTextFile(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

function readBytes(file) {
  const text = readTextFile(file);
  if (text === null) return null;
  const trimmed = text.trim();
  if (!trimmed || trimmed === 'max') return null;
  const n = Number(trimmed);
  return Number.isFinite(n) ? n : null;
}

/** Resident memory now: the container's cgroup, the host process, and each app's process group. */
function readMemory() {
  const meminfo = readTextFile('/proc/meminfo') || '';
  const pick = (key) => {
    const m = meminfo.match(new RegExp(`^${key}:\\s+(\\d+)\\s+kB`, 'm'));
    return m ? Number(m[1]) * 1024 : null;
  };
  const processes = new Map();
  let entries = [];
  try {
    entries = fs.readdirSync('/proc');
  } catch {
    entries = [];
  }
  for (const name of entries) {
    if (!/^\d+$/.test(name)) continue;
    const stat = readTextFile(`/proc/${name}/stat`);
    if (!stat) continue;
    const close = stat.lastIndexOf(')');
    if (close < 0) continue;
    const fields = stat.slice(close + 2).trim().split(/\s+/);
    const ppid = Number(fields[1]);
    const pgrp = Number(fields[2]);
    let rssBytes = 0;
    const statm = readTextFile(`/proc/${name}/statm`);
    const pages = statm ? Number(statm.trim().split(/\s+/)[1]) : NaN;
    if (Number.isFinite(pages)) rssBytes = pages * 4096;
    processes.set(Number(name), { ppid, pgrp, rssBytes });
  }
  const perApp = [...apps.values()].map((app) => {
    const pid = app.pid || null;
    let rssBytes = 0;
    let count = 0;
    if (pid) {
      for (const [p, info] of processes) {
        if (p === pid || info.pgrp === pid) {
          rssBytes += info.rssBytes;
          count++;
        }
      }
    }
    return { slug: app.slug, status: app.status, pid, rssBytes, processes: count };
  });
  const appsRssBytes = perApp.reduce((sum, a) => sum + a.rssBytes, 0);
  const containerUsedBytes = readBytes('/sys/fs/cgroup/memory.current') ?? readBytes('/sys/fs/cgroup/memory/memory.usage_in_bytes');
  const containerLimitBytes = readBytes('/sys/fs/cgroup/memory.max') ?? readBytes('/sys/fs/cgroup/memory/memory.limit_in_bytes');
  const hostRssBytes = process.memoryUsage().rss;
  return {
    containerUsedBytes,
    containerLimitBytes,
    memTotalBytes: pick('MemTotal'),
    memAvailableBytes: pick('MemAvailable'),
    hostRssBytes,
    appsRssBytes,
    otherBytes: containerUsedBytes === null ? null : Math.max(0, containerUsedBytes - appsRssBytes),
    heapCapMb: Number(process.env.PANEL_RUNTIME_NODE_HEAP_MB || 0) || null,
    apps: perApp
  };
}

// ------------------------------------------------------------------- server

const server = http.createServer(async (req, res) => {
  let url;
  try {
    url = new URL(req.url, 'http://runtime.local');
  } catch {
    return sendJson(res, 400, { error: 'Bad request' });
  }
  const pathname = url.pathname;

  if (req.method === 'GET' && pathname === '/health') {
    return sendJson(res, 200, {
      ok: true,
      version: 1,
      apps: [...apps.values()].map((a) => ({ id: a.id, slug: a.slug, status: a.status })),
      memory: readMemory()
    });
  }

  if (!authorised(req)) return sendJson(res, 401, { error: 'Unauthorized' });

  // ------------------------------------------------------- scheduled jobs
  if (pathname === '/crons' && req.method === 'GET') return sendJson(res, 200, scheduler.state());
  if (pathname === '/crons' && req.method === 'POST') {
    let body;
    try { body = await readJson(req); } catch (err) { return sendJson(res, 400, { error: err.message }); }
    if (typeof body.paused !== 'boolean') return sendJson(res, 400, { error: 'paused must be true or false' });
    // The file first: a pause that would not survive a restart is no pause.
    if (body.paused) fs.writeFileSync(CRONS_PAUSED, new Date().toISOString()); else fs.rmSync(CRONS_PAUSED, { force: true });
    scheduler.pause(body.paused);
    console.log(`[cron] ${body.paused ? 'paused' : 'resumed'}`);
    return sendJson(res, 200, scheduler.state());
  }

  // --------------------------------------------------------------- deploy
  if (req.method === 'POST' && pathname === '/deployments') {
    let job;
    try {
      job = await readJson(req);
    } catch (err) {
      return sendJson(res, 400, { error: err.message });
    }
    const missing = ['deploymentId', 'gitURL', 'callbackUrl', 'callbackToken'].filter((f) => !job[f]);
    if (missing.length) return sendJson(res, 400, { error: `${missing.join(', ')} required` });
    if (apps.size >= MAX_APPS) {
      const running = [...apps.values()].filter((a) => a.status === 'running' || a.status === 'building').length;
      if (running >= MAX_APPS) return sendJson(res, 429, { error: 'Runtime host is at capacity' });
    }
    buildAndStart(job).catch((err) => console.error('[runtime] unexpected failure:', err));
    return sendJson(res, 202, { status: 'accepted', deploymentId: job.deploymentId });
  }

  // ---------------------------------------------------------------- proxy
  const proxyMatch = pathname.match(/^\/proxy\/([^/]+)(\/.*)?$/);
  if (proxyMatch) {
    const app = findApp(decodeURIComponent(proxyMatch[1]));
    return proxyRequest(req, res, app, (proxyMatch[2] || '/') + url.search).catch((err) => {
      console.error('[runtime] proxy failed:', err);
      if (!res.headersSent) sendJson(res, 502, { error: 'The application is not responding' });
      else res.destroy();
    });
  }

  // ------------------------------------------------------ deployment state
  const depMatch = pathname.match(/^\/deployments\/([^/]+)(\/logs|\/stop|\/promote)?$/);
  if (depMatch) {
    const id = decodeURIComponent(depMatch[1]);
    const app = apps.get(id);
    if (depMatch[2] === '/logs' && req.method === 'GET') {
      if (!app) return sendJson(res, 404, { error: 'Deployment not found' });
      return sendJson(res, 200, { deploymentId: id, status: app.status, logs: app.logs });
    }
    if (depMatch[2] === '/promote' && req.method === 'POST') {
      if (!app || !['running', 'sleeping'].includes(app.status)) return sendJson(res, 404, { error: 'This version is no longer running' });
      if (isPreview(app.job)) {
        app.job.target = 'production';
        saveState(app);
        retireOtherDeployments(app);
      }
      return sendJson(res, 200, { ok: true, deploymentId: id });
    }
    if ((depMatch[2] === '/stop' && req.method === 'POST') || (!depMatch[2] && req.method === 'DELETE')) {
      if (!app) return sendJson(res, 404, { error: 'Deployment not found' });
      app.streaming = false;
      stopProcess(app);
      app.status = 'stopped';
      saveState(app);
      if (url.searchParams.get('purge') === '1') {
        removeState(id);
        apps.delete(id);
        setTimeout(() => {
          try {
            fs.rmSync(app.dir, { recursive: true, force: true });
          } catch {
            /* best effort */
          }
        }, 100);
      }
      return sendJson(res, 200, { ok: true, deploymentId: id, status: 'stopped' });
    }
    if (!depMatch[2] && req.method === 'GET') {
      if (!app) return sendJson(res, 404, { error: 'Deployment not found' });
      return sendJson(res, 200, {
        deploymentId: id,
        slug: app.slug,
        status: app.status,
        port: app.port,
        error: app.error,
        startedAt: app.startedAt,
        crons: cronJobs(app).map((c) => ({ path: c.path, schedule: c.schedule, last: (app.cronRuns || {})[c.path] || null }))
      });
    }
  }

  return sendJson(res, 404, { error: 'Not found' });
});

// Long-lived responses (SSE, streamed responses) must not be cut off.
server.requestTimeout = 0;
server.headersTimeout = 60000;
server.keepAliveTimeout = 65000;

server.on('upgrade', handleUpgrade);

server.listen(PORT, HOST, () => {
  console.log(`Panel runtime host listening on ${HOST}:${PORT} (${TOKEN ? 'token required' : 'no token set'})`);
  restoreApps().catch((err) => console.error('[runtime] restore failed:', err));
  if (HEARTBEAT_URL) {
    const beat = async () => {
      try {
        await fetch(HEARTBEAT_URL, { cache: 'no-store', signal: AbortSignal.timeout(10000) });
      } catch (err) {
        console.error(`[runtime] heartbeat failed: ${err.message}`);
      }
    };
    setTimeout(beat, 5000).unref();
    setInterval(beat, HEARTBEAT_MS).unref();
    console.log(`[runtime] heartbeat every ${Math.round(HEARTBEAT_MS / 1000)}s -> ${HEARTBEAT_URL}`);
  }
});

function shutdown() {
  for (const app of apps.values()) stopProcess(app);
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1000).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
