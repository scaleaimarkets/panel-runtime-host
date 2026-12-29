# Panel runtime host (self-hosted copy)

This is AutoCompute's `panel/runtime-server` (from `scaleaimarkets/compute-prod`), with
three additions for small, free hosts:

- **Resume after restart** — the last deployment of each project is saved to
  `<PANEL_RUNTIME_ROOT>/state/<deploymentId>.json`. After a host restart the
  runtime starts that deployment again on its port, so Panel's serve plane keeps
  working without a new deploy.
- **Old deployments are pruned** — when a new deployment of a project is
  running, older stopped copies of the same project are removed from disk.
- **Outbound heartbeat** — when `PANEL_RUNTIME_HEARTBEAT_URL` is set, the host
  sends a GET request every `PANEL_RUNTIME_HEARTBEAT_MS` (default 120 s). This
  keeps hosts that sleep on outbound-idle awake.

Everything else (API, auth, build/start logic) is unchanged from upstream.

## Run

```bash
PORT=9100 \
PANEL_RUNTIME_TOKEN=<shared secret> \
PANEL_RUNTIME_ROOT=/data/panel-runtime \
PANEL_RUNTIME_HEARTBEAT_URL=https://autocompute.scaleai.markets/api/auth/me \
node index.js
```

Health check: `GET /health` (no token).

Then set on the AutoCompute deployment:

- `PANEL_RUNTIME_URL=https://<host public URL>`
- `PANEL_RUNTIME_TOKEN=<same shared secret>`

Requires Node.js 20+ and `git`. Docker is only needed for `container` projects.

## Notes for small hosts (512 MB RAM)

A native `next build` of VentureshipServer peaks around 1.3 GB RSS, so on a
512 MB host deploy a **prebuilt** branch: commit `.next/standalone` (which
holds `server.js`, its traced `node_modules`, `.next/static` and `public`) plus
a `package.json` with `"start": "node .next/standalone/server.js"`, and set the
Panel project's install and build commands to empty. The host then only clones
and runs the server (about 200 MB RSS).

The `Dockerfile` here is the upstream one with the patched `index.js` and
`adapters/`.

## Many applications on one host

- **Sleep and wake**: with `PANEL_RUNTIME_SLEEP_MS` set, an application nobody has asked for in that time is
  stopped and kept on disk. The next request starts it and waits for it. A crashed application is started again
  the same way. A project that runs its own timers sets `PANEL_ALWAYS_ON=1` and never sleeps.
- **Memory**: `PANEL_RUNTIME_APPS_MEMORY_MB` puts the least recently used applications to sleep early when all of
  them together use more. `PANEL_RUNTIME_BUILD_APPS_MEMORY_MB` is the lower limit applied before a build.
- **Builds take turns**: one at a time per host.
- **Disk**: put `PANEL_RUNTIME_ROOT` on a persistent disk and a restart answers from it, with no rebuild.

## Previews

A job with `"target": "preview"` runs next to the live version of its project. It replaces only the project's previous
preview, never the live version, and it runs no scheduled jobs. A project with `PANEL_ALWAYS_ON=1` in its preview
settings gets no preview, because its timers would do their work twice. `POST /deployments/<id>/promote` makes a
preview the live version. A job without a target is live.

## A built site with `api/` functions

`adapters/vercel-app.cjs` serves a built frontend and its Vercel-style `api/` directory from one process, following
the project's `vercel.json` (headers, redirects, rewrites). Use it as the start command of a `node` project:

```
node .panel-runtime/vercel-app.cjs
```

Deploying such a project as static files loses every API call, sign-in included.

## Scheduled jobs

With `PANEL_CRONS=1` on a project, the host reads `crons` from its `vercel.json` and calls each path on its schedule
(UTC) with `Authorization: Bearer <CRON_SECRET>`, waking the application when it sleeps. Two run at a time per host
(`PANEL_RUNTIME_CRONS_AT_ONCE`), and a job still running is skipped.
Jobs of one minute start spread over it, and a job that ran for more than 30 seconds rests as long as it ran. `GET /deployments/<id>` shows each job's last
run. Turn it on for one copy of an application only, or its jobs run twice.
To run only some of an application's jobs, list them on the host instead, with
`PANEL_RUNTIME_CRONS={"<project slug>":["/api/cron/sync"]}`; no redeploy of the application is needed.
`POST /crons {"paused":true}` stops every job of this host until `{"paused":false}`, across restarts; `GET /crons` says
how many are still finishing. Use it before maintenance on something the jobs share.
