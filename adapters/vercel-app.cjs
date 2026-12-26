#!/usr/bin/env node
'use strict';
/**
 * Panel runtime host — static site plus api/ functions, from one vercel.json.
 *
 * Many applications are a built frontend with a Vercel-style `api/` directory next to it. This serves both from one
 * process, following the project's vercel.json: headers, redirects, then files and functions, then rewrites.
 *
 *   PORT=3000 node .panel-runtime/vercel-app.cjs        (from the project directory, after its build)
 *
 *   PANEL_STATIC_DIR   the built frontend; default: vercel.json outputDirectory, then dist, build, out, public
 *
 * TypeScript functions are compiled once with esbuild (the project's, or the host's) and kept on disk.
 * Functions get Vercel's request helpers: req.query, req.cookies, req.body, res.status(), res.json(), res.send(),
 * res.redirect(). Web handlers (export GET/POST/fetch, taking a Request) work too.
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const { Readable } = require('stream');
const { createRequire } = require('module');
const { pathToFileURL } = require('url');

const ROOT = process.cwd();
const PORT = Number(process.env.PORT || 3000);
const BODY_LIMIT = Number(process.env.PANEL_BODY_LIMIT_BYTES || 25 * 1024 * 1024);
const OUT = path.join(ROOT, '.panel-functions');
let config = {};
try { config = JSON.parse(fs.readFileSync(path.join(ROOT, 'vercel.json'), 'utf8')); } catch { /* no vercel.json */ }

const isDir = (d) => { try { return fs.statSync(d).isDirectory(); } catch { return false; } };
const STATIC_DIR = [process.env.PANEL_STATIC_DIR, config.outputDirectory, 'dist', 'build', 'out', 'public']
  .filter(Boolean).map((d) => path.resolve(ROOT, d)).find((d) => isDir(d) && d.startsWith(ROOT)) || null;

const MIME = { html: 'text/html; charset=utf-8', js: 'application/javascript; charset=utf-8', mjs: 'application/javascript; charset=utf-8', css: 'text/css; charset=utf-8', json: 'application/json; charset=utf-8', map: 'application/json; charset=utf-8', txt: 'text/plain; charset=utf-8', md: 'text/markdown; charset=utf-8', xml: 'application/xml; charset=utf-8', svg: 'image/svg+xml', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', avif: 'image/avif', ico: 'image/x-icon', woff: 'font/woff', woff2: 'font/woff2', ttf: 'font/ttf', otf: 'font/otf', wasm: 'application/wasm', pdf: 'application/pdf', mp4: 'video/mp4', webm: 'video/webm', mp3: 'audio/mpeg', wav: 'audio/wav', vtt: 'text/vtt; charset=utf-8', webmanifest: 'application/manifest+json', zip: 'application/zip' };

// ------------------------------------------------------------ route patterns

/** vercel.json `source` -> regular expression. Supports :name, :name*, :name+, :name(re), (re) and plain text. */
function compile(source) {
  let out = '';
  const names = [];
  let i = 0;
  const group = (at) => { // the balanced (...) starting at `at`
    let depth = 0;
    for (let j = at; j < source.length; j++) {
      if (source[j] === '\\') { j++; continue; }
      if (source[j] === '(') depth++;
      if (source[j] === ')' && --depth === 0) return source.slice(at + 1, j);
    }
    throw new Error(`Unbalanced parenthesis in ${source}`);
  };
  // Capturing groups inside a pattern would shift the numbering.
  const inner = (re) => re.replace(/\\.|\((?!\?)/g, (m) => (m === '(' ? '(?:' : m));
  while (i < source.length) {
    const named = /^:([A-Za-z_]\w*)/.exec(source.slice(i));
    if (named) {
      i += named[0].length;
      let re = '[^/]+';
      if (source[i] === '(') { const g = group(i); re = inner(g); i += g.length + 2; }
      const mod = /[*+?]/.test(source[i] || '') ? source[i++] : '';
      names.push(named[1]);
      if (mod === '*' || mod === '+') {
        if (out.endsWith('/') && mod === '*') out = `${out.slice(0, -1)}(?:/(${re}(?:/${re})*))?`;
        else out += `(${re}(?:/${re})*)`;
      } else if (mod === '?') out = out.endsWith('/') ? `${out.slice(0, -1)}(?:/(${re}))?` : `${out}(${re})?`;
      else out += `(${re})`;
      continue;
    }
    if (source[i] === '(') {
      const g = group(i);
      names.push(String(names.filter((n) => /^\d+$/.test(n)).length + 1));
      out += `(${inner(g)})`;
      i += g.length + 2;
      continue;
    }
    if (source[i] === '\\') { out += source.slice(i, i + 2); i += 2; continue; }
    out += source[i].replace(/[.*+?^${}|[\]]/g, '\\$&');
    i++;
  }
  const re = new RegExp(`^${out}/?$`);
  return (pathname) => {
    const m = re.exec(pathname);
    if (!m) return null;
    const params = {};
    names.forEach((n, k) => { params[n] = m[k + 1] === undefined ? '' : m[k + 1]; });
    return params;
  };
}

/** Fill :name and $1 in a destination; what it does not use is passed on as query parameters, as Vercel does. */
function fill(destination, params) {
  const used = new Set();
  const text = destination.replace(/:([A-Za-z_]\w*)[*+?]?|\$(\d+)/g, (all, name, number) => {
    const key = name || number;
    if (!(key in params)) return all;
    used.add(key);
    return params[key];
  });
  const extra = Object.entries(params).filter(([k]) => !used.has(k) && !/^\d+$/.test(k));
  return { text, extra };
}

const rules = (list) => (Array.isArray(list) ? list : []).filter((r) => r && r.source && !r.has && !r.missing).map((r) => ({ ...r, match: compile(r.source) }));
const HEADERS = rules(config.headers);
const REDIRECTS = rules(config.redirects);
const REWRITES = rules(config.rewrites);

// ----------------------------------------------------------------- functions

const CODE = /\.(ts|mts|cts|tsx|js|mjs|cjs|jsx)$/;
function walk(dir, base = '') {
  const out = [];
  for (const e of isDir(dir) ? fs.readdirSync(dir, { withFileTypes: true }) : []) {
    if (e.name === 'node_modules' || e.name.startsWith('.') || e.name.startsWith('_')) continue;
    const rel = base ? `${base}/${e.name}` : e.name;
    if (e.isDirectory()) out.push(...walk(path.join(dir, e.name), rel));
    else if (CODE.test(e.name) && !/\.d\.ts$|\.(test|spec)\./.test(e.name)) out.push(rel);
  }
  return out;
}

const FUNCTIONS = walk(path.join(ROOT, 'api')).map((rel) => {
  const route = `/api/${rel.replace(CODE, '')}`.replace(/\/index$/, '');
  const names = [];
  const re = route.split('/').map((s) => {
    let m;
    if ((m = /^\[\[?\.\.\.(.+?)\]\]?$/.exec(s))) { names.push(m[1]); return '(.+)'; }
    if ((m = /^\[(.+)\]$/.exec(s))) { names.push(m[1]); return '([^/]+)'; }
    return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }).join('/');
  // A rewrite may name the file itself: /api/index, /api/index.js or /api/main.ts.
  const file = /(^|\/)index\.\w+$/.test(rel) ? '(?:/index(?:\\.[cm]?[jt]sx?)?)?' : names.length ? '' : '(?:\\.[cm]?[jt]sx?)?';
  return { rel, route, names, re: new RegExp(`^${re}${file}/?$`), catchAll: /\(\.\+\)/.test(re) };
}).sort((a, b) => a.names.length - b.names.length || Number(a.catchAll) - Number(b.catchAll) || b.route.length - a.route.length);

function findFunction(pathname, dynamic) {
  for (const f of FUNCTIONS) {
    if (Boolean(f.names.length) !== dynamic) continue;
    const m = f.re.exec(pathname);
    if (!m) continue;
    const params = {};
    f.names.forEach((n, i) => { const v = decodeURIComponent(m[i + 1]); params[n] = f.catchAll && i === f.names.length - 1 ? v.split('/') : v; });
    return { fn: f, params };
  }
  return null;
}

/** Compile every TypeScript function together, once. The result stays on disk, so waking up does not repeat it. */
function compileFunctions() {
  const ts = FUNCTIONS.filter((f) => /\.(ts|mts|cts|tsx|jsx)$/.test(f.rel));
  if (!ts.length) return;
  const done = path.join(OUT, '.done');
  if (!fs.existsSync(done)) {
    const from = createRequire(path.join(ROOT, 'package.json'));
    let esbuild;
    // The host's copy first: a project may carry one too old for these options, or none (Vite 8). Then the project's,
    // and the one its Vite brings, which a strict package manager only lets Vite see.
    const places = [() => require(process.env.PANEL_ESBUILD || '/usr/local/lib/node_modules/esbuild'), () => from('esbuild'), () => createRequire(from.resolve('vite/package.json'))('esbuild')];
    for (const place of places) { try { esbuild = place(); break; } catch { /* next */ } }
    if (!esbuild) throw new Error('No esbuild was found to compile the TypeScript functions');
    fs.rmSync(OUT, { recursive: true, force: true });
    esbuild.buildSync({ absWorkingDir: ROOT, entryPoints: ts.map((f) => `api/${f.rel}`), outdir: OUT, outbase: 'api', bundle: true, splitting: true, format: 'esm', platform: 'node', target: 'node20', packages: 'external', outExtension: { '.js': '.mjs' }, sourcemap: 'inline', logLevel: 'warning', loader: { '.node': 'copy' } });
    fs.writeFileSync(done, '');
  }
  for (const f of ts) f.file = path.join(OUT, f.rel.replace(CODE, '.mjs'));
}

const loaded = new Map();
function load(f) {
  if (!loaded.has(f)) {
    const p = import(pathToFileURL(f.file || path.join(ROOT, 'api', f.rel)).href);
    loaded.set(f, p);
    p.catch(() => loaded.delete(f));
  }
  return loaded.get(f);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > BODY_LIMIT) { reject(Object.assign(new Error('Request body too large'), { status: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const eq = part.indexOf('=');
    if (eq < 1) continue;
    const key = part.slice(0, eq).trim();
    if (key in out) continue;
    const raw = part.slice(eq + 1).trim().replace(/^"|"$/g, '');
    try { out[key] = decodeURIComponent(raw); } catch { out[key] = raw; }
  }
  return out;
}

function parseBody(buffer, type) {
  if (!buffer.length) return undefined;
  const kind = String(type || '').split(';')[0].trim().toLowerCase();
  if (kind === 'application/json' || kind.endsWith('+json')) {
    try { return JSON.parse(buffer.toString('utf8')); } catch { throw Object.assign(new Error('Invalid JSON'), { status: 400, statusCode: 400 }); }
  }
  if (kind === 'application/x-www-form-urlencoded') return queryObject(new URLSearchParams(buffer.toString('utf8')));
  if (kind.startsWith('text/')) return buffer.toString('utf8');
  return buffer;
}

function queryObject(params) {
  const out = {};
  for (const [k, v] of params) out[k] = k in out ? [].concat(out[k], v) : v;
  return out;
}

/** The request again with its body put back: handlers may read req.body or the raw stream (webhook signatures). */
function vercelRequest(req, body, url, query) {
  const again = Readable.from(body.length ? [body] : [], { objectMode: false });
  for (const k of ['method', 'headers', 'rawHeaders', 'httpVersion', 'httpVersionMajor', 'httpVersionMinor', 'socket', 'connection', 'trailers', 'headersDistinct']) {
    Object.defineProperty(again, k, { value: req[k], writable: true, configurable: true });
  }
  again.url = url;
  again.complete = true;
  again.query = query;
  again.cookies = parseCookies(req.headers.cookie);
  let cached;
  let parsed = false;
  Object.defineProperty(again, 'body', {
    configurable: true,
    enumerable: true,
    get() { if (!parsed) { cached = parseBody(body, req.headers['content-type']); parsed = true; } return cached; },
    set(v) { cached = v; parsed = true; }
  });
  req.on('close', () => { if (!req.complete) again.emit('aborted'); });
  return again;
}

function vercelResponse(res) {
  res.status = (code) => { res.statusCode = code; return res; };
  res.json = (value) => {
    if (!res.getHeader('content-type')) res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end(JSON.stringify(value));
    return res;
  };
  res.send = (value) => {
    if (value === undefined || value === null) { res.end(); return res; }
    if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
      if (!res.getHeader('content-type')) res.setHeader('Content-Type', 'application/octet-stream');
      res.end(value);
      return res;
    }
    if (typeof value === 'object' || typeof value === 'number' || typeof value === 'boolean') return res.json(value);
    if (!res.getHeader('content-type')) res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.end(value);
    return res;
  };
  res.redirect = (a, b) => {
    const [code, to] = typeof a === 'number' ? [a, b] : [307, a];
    res.writeHead(code, { Location: to });
    res.end();
    return res;
  };
  return res;
}

async function runFunction(f, req, res, url, extra) {
  const body = await readBody(req);
  const u = new URL(url, 'http://app.local');
  for (const [k, v] of Object.entries(extra)) if (!u.searchParams.has(k)) for (const one of [].concat(v)) u.searchParams.append(k, one);
  const mod = await load(f);
  const def = mod.default && mod.default.default !== undefined ? mod.default.default : mod.default;
  const method = req.method || 'GET';
  const web = mod[method] || (method === 'HEAD' && mod.GET) || mod.fetch || (def && typeof def === 'object' && def.fetch) || null;
  if (typeof def === 'function' && !mod[method]) {
    const request = vercelRequest(req, body, `${u.pathname}${u.search}`, queryObject(u.searchParams));
    const result = await def(request, vercelResponse(res));
    if (result instanceof Response && !res.headersSent) return sendWeb(res, result);
    return undefined;
  }
  if (typeof web !== 'function') { res.writeHead(405, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ error: 'Method not allowed' })); }
  const proto = String(req.headers['x-forwarded-proto'] || 'http').split(',')[0].trim();
  const headers = new Headers();
  for (let i = 0; i < req.rawHeaders.length; i += 2) if (!req.rawHeaders[i].startsWith(':')) headers.append(req.rawHeaders[i], req.rawHeaders[i + 1]);
  const request = new Request(`${proto}://${req.headers['x-forwarded-host'] || req.headers.host}${u.pathname}${u.search}`, { method, headers, body: method === 'GET' || method === 'HEAD' || !body.length ? undefined : body });
  return sendWeb(res, await web.call(def, request, { params: extra }));
}

async function sendWeb(res, response) {
  const headers = {};
  response.headers.forEach((v, k) => { if (k !== 'set-cookie') headers[k] = v; });
  const cookies = response.headers.getSetCookie();
  if (cookies.length) headers['set-cookie'] = cookies;
  res.writeHead(response.status, headers);
  if (!response.body) return res.end();
  return Readable.fromWeb(response.body).on('error', () => res.destroy()).pipe(res);
}

// -------------------------------------------------------------------- files

function findFile(pathname) {
  if (!STATIC_DIR) return null;
  let rel;
  try { rel = decodeURIComponent(pathname); } catch { return null; }
  if (rel.includes('\0')) return null;
  const base = path.join(STATIC_DIR, rel);
  if (base !== STATIC_DIR && !base.startsWith(STATIC_DIR + path.sep)) return null;
  if (rel.split('/').some((s) => s.startsWith('.') && s !== '.well-known' && s !== '')) return null;
  const tries = rel.endsWith('/') ? [path.join(base, 'index.html')] : [base, path.join(base, 'index.html'), ...(config.cleanUrls ? [`${base}.html`] : [])];
  for (const f of tries) { try { const st = fs.statSync(f); if (st.isFile()) return { file: f, st }; } catch { /* next */ } }
  return null;
}

function sendFile(req, res, { file, st }, status = 200) {
  const etag = `"${st.size.toString(36)}-${Math.floor(st.mtimeMs).toString(36)}"`;
  if (!res.getHeader('content-type')) res.setHeader('Content-Type', MIME[path.extname(file).slice(1).toLowerCase()] || 'application/octet-stream');
  if (!res.getHeader('cache-control')) res.setHeader('Cache-Control', /[.-][A-Za-z0-9_-]{8,}\.\w+$/.test(file) && /[/\\]assets[/\\]/.test(file) ? 'public, max-age=31536000, immutable' : 'public, max-age=0, must-revalidate');
  res.setHeader('ETag', etag);
  res.setHeader('Accept-Ranges', 'bytes');
  if (status === 200 && req.headers['if-none-match'] === etag) { res.writeHead(304); return res.end(); }
  const range = status === 200 && /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
  if (range && (range[1] || range[2])) { // video needs this
    const start = range[1] ? Number(range[1]) : Math.max(0, st.size - Number(range[2]));
    const end = range[1] && range[2] ? Math.min(Number(range[2]), st.size - 1) : st.size - 1;
    if (start > end || start >= st.size) { res.writeHead(416, { 'Content-Range': `bytes */${st.size}` }); return res.end(); }
    res.writeHead(206, { 'Content-Range': `bytes ${start}-${end}/${st.size}`, 'Content-Length': end - start + 1 });
    return req.method === 'HEAD' ? res.end() : fs.createReadStream(file, { start, end }).pipe(res);
  }
  res.writeHead(status, { 'Content-Length': st.size });
  return req.method === 'HEAD' ? res.end() : fs.createReadStream(file).on('error', () => res.destroy()).pipe(res);
}

async function proxyOut(req, res, target) {
  const body = await readBody(req);
  const headers = { ...req.headers };
  for (const h of ['host', 'connection', 'content-length', 'accept-encoding', 'x-forwarded-host', 'transfer-encoding']) delete headers[h];
  const r = await fetch(target, { method: req.method, headers, body: body.length ? body : undefined, redirect: 'manual' });
  const out = new Headers(r.headers);
  out.delete('content-encoding'); out.delete('content-length'); out.delete('transfer-encoding');
  return sendWeb(res, new Response([204, 304].includes(r.status) ? null : r.body, { status: r.status, headers: out }));
}

// ------------------------------------------------------------------- server

async function handle(req, res) {
  const u = new URL(req.url, 'http://app.local');
  for (const r of HEADERS) if (r.match(u.pathname)) for (const h of r.headers || []) res.setHeader(h.key, h.value);
  for (const r of REDIRECTS) {
    const params = r.match(u.pathname);
    if (!params) continue;
    res.writeHead(r.statusCode || (r.permanent === false ? 307 : 308), { Location: fill(r.destination, params).text + u.search });
    return res.end();
  }
  const read = req.method === 'GET' || req.method === 'HEAD';
  const exact = findFunction(u.pathname, false);
  if (exact) return runFunction(exact.fn, req, res, req.url, {});
  const file = read && findFile(u.pathname);
  if (file) return sendFile(req, res, file);
  // A more specific function file wins over a catch-all rewrite to the api root.
  const dynamic = findFunction(u.pathname, true);
  if (dynamic) return runFunction(dynamic.fn, req, res, req.url, dynamic.params);
  for (const r of REWRITES) {
    const params = r.match(u.pathname);
    if (!params) continue;
    const { text, extra } = fill(r.destination, params);
    if (/^https?:\/\//.test(text)) return proxyOut(req, res, text + (text.includes('?') ? u.search.replace('?', '&') : u.search));
    const to = new URL(text, 'http://app.local');
    const query = { ...Object.fromEntries(extra), ...queryObject(to.searchParams) };
    const f = findFunction(to.pathname, false) || findFunction(to.pathname, true);
    // As on Vercel, the function still sees the address the visitor asked for.
    if (f) return runFunction(f.fn, req, res, req.url, { ...query, ...f.params });
    const target = read && findFile(to.pathname);
    if (target) return sendFile(req, res, target);
  }
  const missing = findFile('/404.html');
  if (missing && read) return sendFile(req, res, missing, 404);
  res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
  return res.end(JSON.stringify({ error: 'Not found' }));
}

if (require.main === module) {
  if (!STATIC_DIR && !FUNCTIONS.length) { console.error('No built site and no api/ functions found. Run the build first.'); process.exit(1); }
  compileFunctions();
  process.on('unhandledRejection', (err) => console.error('[app] unhandled rejection:', err));
  const server = http.createServer((req, res) => {
    handle(req, res).catch((err) => {
      console.error(`[app] ${req.method} ${req.url.split('?')[0]} failed:`, err);
      if (res.headersSent) return res.destroy();
      res.writeHead(err.status || 500, { 'Content-Type': 'application/json; charset=utf-8' });
      return res.end(JSON.stringify({ error: err.status ? err.message : 'Internal server error' }));
    });
  });
  server.requestTimeout = 0;
  server.keepAliveTimeout = 65000;
  server.listen(PORT, '0.0.0.0', () => console.log(`Serving ${STATIC_DIR ? path.relative(ROOT, STATIC_DIR) || '.' : 'no static files'} and ${FUNCTIONS.length} function(s) on ${PORT}`));
}

module.exports = { compile, fill };
