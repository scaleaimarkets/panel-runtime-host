#!/usr/bin/env node
'use strict';
/**
 * Panel runtime host — Node.js raw function adapter.
 *
 * Runs a Vercel-style `api/` directory as one HTTP server so raw Node.js
 * functions work on the runtime host without Vercel:
 *
 *   api/index.js         -> /api (and /api/index)
 *   api/hello.js         -> /api/hello
 *   api/users/[id].js    -> /api/users/:id
 *   api/files/[...path].js -> catch-all
 *
 * Each module may export:
 *   module.exports = (req, res) => { ... }            Node http handler
 *   module.exports = async (request) => Response      Web handler
 *   module.exports = { fetch(request) { ... } }       Web object
 *   exports.GET = (request) => Response               method handlers
 *   exports.fetch = (request) => Response
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');

const ROOT = process.cwd();
const API_DIR = path.join(ROOT, 'api');
const EXT = /\.(js|mjs|cjs)$/i;

function walk(dir, base, out) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
    const full = path.join(dir, entry.name);
    const rel = base ? `${base}/${entry.name}` : entry.name;
    if (entry.isDirectory()) walk(full, rel, out);
    else if (entry.isFile() && EXT.test(entry.name) && !entry.name.endsWith('.d.ts')) out.push({ rel, full });
  }
  return out;
}

function compile(route) {
  const segs = route.split('/');
  let pattern = '';
  const names = [];
  let dynamic = 0;
  for (const seg of segs) {
    let m;
    if ((m = seg.match(/^\[\[\.\.\.(.+)\]\]$/))) {
      pattern += '(?:/(.*))?';
      names.push(m[1]);
      dynamic += 1;
    } else if ((m = seg.match(/^\[\.\.\.(.+)\]$/))) {
      pattern += '/(.*)';
      names.push(m[1]);
      dynamic += 1;
    } else if ((m = seg.match(/^\[(.+)\]$/))) {
      pattern += '/([^/]+)';
      names.push(m[1]);
      dynamic += 1;
    } else {
      pattern += '/' + seg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    }
  }
  return { re: new RegExp(`^${pattern}/?$`), names, dynamic };
}

function routesFor(rel) {
  const noExt = rel.replace(/\.[^.]+$/, '');
  const segs = noExt.split('/').filter(Boolean);
  const routes = [];
  if (segs[segs.length - 1] === 'index') {
    const dir = segs.slice(0, -1);
    routes.push(dir.length ? ['api', ...dir].join('/') : 'api');
    routes.push(['api', ...segs].join('/'));
  } else {
    routes.push(['api', ...segs].join('/'));
  }
  return routes;
}

const files = fs.existsSync(API_DIR) ? walk(API_DIR, '', []) : [];
if (files.length === 0) {
  console.error('No functions found in api/. Add .js, .mjs or .cjs files under api/.');
  process.exit(1);
}

const routes = [];
for (const file of files) {
  for (const route of routesFor(file.rel)) {
    routes.push({ ...compile(route), route, file: file.full });
  }
}
routes.sort((a, b) => a.dynamic - b.dynamic || b.route.length - a.route.length);

const modules = new Map();
async function loadModule(file) {
  if (modules.has(file)) return modules.get(file);
  let mod;
  try {
    mod = require(file);
  } catch (err) {
    const message = String(err && err.message);
    if ((err && err.code === 'ERR_REQUIRE_ESM') || /Cannot use import statement|Unexpected token 'export'/.test(message)) {
      mod = await import(pathToFileURL(file).href);
    } else {
      throw err;
    }
  }
  modules.set(file, mod);
  return mod;
}

function resolveHandler(mod, method) {
  if (!mod) return null;
  const wanted = method === 'HEAD' ? 'GET' : method;
  if (typeof mod[wanted] === 'function') return { fn: mod[wanted], web: true };
  if (typeof mod.fetch === 'function') return { fn: mod.fetch, web: true };
  // module.exports may be the function itself (CommonJS) or .default (ESM).
  const def = typeof mod === 'function' ? mod : mod.default !== undefined ? mod.default : mod;
  if (def && typeof def.fetch === 'function') return { fn: def.fetch.bind(def), web: true };
  if (typeof def === 'function') {
    // (req, res) is the Node http signature; (request) is the Web signature.
    return { fn: def, web: def.length < 2 };
  }
  if (def && typeof def.handle === 'function') return { fn: def.handle.bind(def), web: false };
  return null;
}

function publicUrl(req) {
  const host = req.headers['x-forwarded-host'] || req.headers.host || 'localhost';
  const proto = req.headers['x-forwarded-proto'] || 'http';
  return `${proto}://${host}${req.url || '/'}`;
}

async function toWebRequest(req) {
  const method = req.method || 'GET';
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) value.forEach((v) => headers.append(key, v));
    else headers.set(key, value);
  }
  const init = { method, headers };
  if (method !== 'GET' && method !== 'HEAD') {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    if (chunks.length) init.body = Buffer.concat(chunks);
  }
  return new Request(publicUrl(req), init);
}

async function sendWebResponse(webRes, res, headOnly) {
  if (res.writableEnded) return;
  res.statusCode = webRes.status || 200;
  const cookies = typeof webRes.headers.getSetCookie === 'function' ? webRes.headers.getSetCookie() : [];
  webRes.headers.forEach((value, key) => {
    if (key.toLowerCase() === 'set-cookie') return;
    res.setHeader(key, value);
  });
  if (cookies.length) res.setHeader('set-cookie', cookies);
  if (headOnly || !webRes.body) {
    res.end();
    return;
  }
  res.flushHeaders();
  const reader = webRes.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!res.write(Buffer.from(value))) {
        await new Promise((resolve) => res.once('drain', resolve));
      }
    }
  } finally {
    try {
      await reader.cancel();
    } catch {
      /* already closed */
    }
    res.end();
  }
}

function sendError(res, status, message) {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  const body = JSON.stringify({ error: message });
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

const server = http.createServer(async (req, res) => {
  try {
    let pathname = '/';
    try {
      pathname = new URL(req.url, 'http://runtime.local').pathname;
    } catch {
      return sendError(res, 400, 'Bad request');
    }
    let match = null;
    let found = null;
    for (const r of routes) {
      const m = pathname.match(r.re);
      if (!m) continue;
      match = m;
      found = r;
      break;
    }
    if (!found) return sendError(res, 404, 'Function not found');

    const params = {};
    found.names.forEach((name, i) => {
      params[name] = decodeURIComponent(match[i + 1] || '');
    });

    const mod = await loadModule(found.file);
    const handler = resolveHandler(mod, req.method || 'GET');
    if (!handler) return sendError(res, 405, 'No handler is exported for this method');

    const headOnly = req.method === 'HEAD';
    if (!handler.web) {
      const returned = handler.fn(req, res, { params });
      const out = returned && typeof returned.then === 'function' ? await returned : returned;
      if (out instanceof Response) return await sendWebResponse(out, res, headOnly);
      if (!res.writableEnded && out !== undefined) {
        if (typeof out === 'string' || Buffer.isBuffer(out)) res.end(out);
        else {
          res.setHeader('Content-Type', 'application/json; charset=utf-8');
          res.end(JSON.stringify(out));
        }
      }
      return;
    }

    const webReq = await toWebRequest(req);
    const context = {
      params,
      waitUntil(promise) {
        Promise.resolve(promise).catch(() => {});
      }
    };
    const out = await handler.fn(webReq, context);
    if (out instanceof Response) return await sendWebResponse(out, res, headOnly);
    if (out === undefined || out === null) {
      res.statusCode = 204;
      res.end();
      return;
    }
    if (typeof out === 'string' || Buffer.isBuffer(out)) {
      res.end(out);
      return;
    }
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end(JSON.stringify(out));
  } catch (err) {
    console.error('[node-functions] handler failed:', err);
    sendError(res, 500, 'Function failed');
  }
});

server.requestTimeout = 0;
server.headersTimeout = 60000;
server.keepAliveTimeout = 65000;

const port = Number(process.env.PORT || 3000);
const host = process.env.HOST || '0.0.0.0';
server.listen(port, host, () => {
  console.log(`Node functions listening on ${host}:${port} (${routes.length} routes)`);
});
