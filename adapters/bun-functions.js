#!/usr/bin/env bun
/**
 * Panel runtime host — Edge / Bun raw function adapter.
 *
 * Runs a Vercel-style `api/` directory as one HTTP server with Bun, so Edge
 * functions and raw Bun functions (JavaScript or TypeScript, Web Request /
 * Response signatures) work on the runtime host:
 *
 *   api/index.ts          -> /api (and /api/index)
 *   api/hello.ts          -> /api/hello
 *   api/users/[id].ts     -> /api/users/:id
 *   api/files/[...path].ts -> catch-all
 *
 * Each module may export:
 *   export default function handler(request, context) { return Response }
 *   export default { fetch(request, context) { ... } }
 *   export const GET = (request, context) => Response
 *   export function fetch(request, context) { ... }
 */

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const ROOT = process.cwd();
const API_DIR = path.join(ROOT, 'api');
const EXT = /\.(js|mjs|cjs|ts|mts|cts|jsx|tsx)$/i;

function walk(dir, base = '', out = []) {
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
  const noExt = rel.replace(/\.[^./]+$/, '');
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

const files = fs.existsSync(API_DIR) ? walk(API_DIR) : [];
if (files.length === 0) {
  console.error('No functions found in api/. Add .js, .ts, .mjs or .jsx files under api/.');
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
  const mod = await import(pathToFileURL(file).href);
  modules.set(file, mod);
  return mod;
}

function resolveHandler(mod, method) {
  if (!mod) return null;
  const wanted = method === 'HEAD' ? 'GET' : method;
  if (typeof mod[wanted] === 'function') return mod[wanted];
  if (typeof mod.fetch === 'function') return mod.fetch;
  const def = mod.default;
  if (def && typeof def.fetch === 'function') return def.fetch.bind(def);
  if (typeof def === 'function') return def;
  return null;
}

function publicUrl(req) {
  const original = new URL(req.url);
  const host = req.headers.get('x-forwarded-host') || original.host;
  const proto = req.headers.get('x-forwarded-proto') || 'http';
  return `${proto}://${host}${original.pathname}${original.search}`;
}

function json(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8' }
  });
}

const port = Number(process.env.PORT || 3000);
const hostname = process.env.HOST || '0.0.0.0';

const server = Bun.serve({
  port,
  hostname,
  async fetch(req) {
    try {
      const original = new URL(req.url);
      const pathname = original.pathname;
      let found = null;
      let match = null;
      for (const r of routes) {
        const m = pathname.match(r.re);
        if (!m) continue;
        found = r;
        match = m;
        break;
      }
      if (!found) return json(404, { error: 'Function not found' });

      const params = {};
      found.names.forEach((name, i) => {
        params[name] = decodeURIComponent(match[i + 1] || '');
      });

      const mod = await loadModule(found.file);
      const handler = resolveHandler(mod, req.method);
      if (!handler) return json(405, { error: 'No handler is exported for this method' });

      const headers = new Headers(req.headers);
      const init = { method: req.method, headers };
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        const body = await req.arrayBuffer();
        if (body.byteLength > 0) init.body = body;
      }
      const webReq = new Request(publicUrl(req), init);
      const context = {
        params,
        waitUntil(promise) {
          Promise.resolve(promise).catch(() => {});
        }
      };
      const out = await handler(webReq, context);
      const response =
        out instanceof Response
          ? out
          : out === undefined || out === null
            ? new Response(null, { status: 204 })
            : typeof out === 'string' || out instanceof Uint8Array
              ? new Response(out)
              : json(200, out);
      if (req.method === 'HEAD') {
        return new Response(null, { status: response.status, headers: response.headers });
      }
      return response;
    } catch (err) {
      console.error('[bun-functions] handler failed:', err);
      return json(500, { error: 'Function failed' });
    }
  }
});

console.log(`Edge/Bun functions listening on ${hostname}:${server.port} (${routes.length} routes)`);
