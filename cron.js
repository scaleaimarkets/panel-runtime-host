'use strict';
/**
 * Scheduled jobs from vercel.json, run by the host that runs the application.
 *
 * Vercel called these for the applications that moved here: GET <path> with `Authorization: Bearer <CRON_SECRET>`,
 * on a five-field cron expression in UTC. A project opts in with PANEL_CRONS=1, so that a second copy of an
 * application never repeats its emails or payments. A job still running when it is due again is skipped.
 *
 * Jobs due in the same minute start spread over its first 45 seconds, always at the same second for the same job, so
 * that they do not all ask the shared services at once. A job that took longer than half a minute then rests for as
 * long as it ran: an "every minute" job that needs two minutes would otherwise use those services without a pause.
 */

const RANGES = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 7]];
const NAMES = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12, sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 };

/** A five-field expression -> (Date) => boolean, at minute precision in UTC. Throws when it is not valid. */
function parseCron(expression) {
  const fields = String(expression || '').trim().split(/\s+/);
  if (fields.length !== 5) throw new Error(`Not a five-field schedule: "${expression}"`);
  const sets = fields.map((field, i) => {
    const [min, max] = RANGES[i];
    const out = new Set();
    for (const part of field.split(',')) {
      const m = /^(\*|[a-z0-9]+)(?:-([a-z0-9]+))?(?:\/(\d+))?$/i.exec(part);
      if (!m) throw new Error(`Bad schedule field "${field}"`);
      const num = (t) => (t.toLowerCase() in NAMES ? NAMES[t.toLowerCase()] : Number(t));
      const from = m[1] === '*' ? min : num(m[1]);
      const to = m[2] !== undefined ? num(m[2]) : m[1] === '*' || m[3] ? max : from;
      const step = Number(m[3] || 1);
      if (![from, to].every((n) => Number.isInteger(n) && n >= min && n <= max) || from > to || step < 1) throw new Error(`Bad schedule field "${field}"`);
      for (let n = from; n <= to; n += step) out.add(i === 4 ? n % 7 : n);
    }
    return out;
  });
  const anyDay = fields[2].startsWith('*');
  const anyWeekday = fields[4].startsWith('*');
  return (d) => {
    if (!sets[0].has(d.getUTCMinutes()) || !sets[1].has(d.getUTCHours()) || !sets[3].has(d.getUTCMonth() + 1)) return false;
    const day = sets[2].has(d.getUTCDate());
    const weekday = sets[4].has(d.getUTCDay());
    // Cron's own rule: with both given, either one is enough.
    return anyDay || anyWeekday ? day && weekday : day || weekday;
  };
}

const SPREAD_MS = 45_000;
const REST_AFTER_MS = 30_000;
/** A steady position between 0 and 1 for a name. */
function position(name) {
  let h = 2166136261;
  for (const c of name) h = Math.imul(h ^ c.charCodeAt(0), 16777619);
  h = Math.imul(h ^ (h >>> 16), 2246822507); // similar names must not end up side by side
  h = Math.imul(h ^ (h >>> 13), 3266489909);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

/**
 * call(app, job) performs one request and resolves with a short result. jobsOf(app) returns [{ path, schedule }].
 * atOnce limits how many jobs of this host run together; the rest wait their turn.
 */
function createScheduler({ apps, jobsOf, call, log, atOnce = 2, spreadMs = SPREAD_MS, clock = Date.now }) {
  const restUntil = new Map();
  const running = new Set();
  const waiting = [];
  let active = 0;
  let paused = false;
  const next = () => {
    while (active < atOnce && waiting.length) {
      const { key, app, job } = waiting.shift();
      active += 1;
      const started = clock();
      Promise.resolve()
        .then(() => call(app, job))
        .then((r) => log(`[cron] ${key} ${r}`), (err) => log(`[cron] ${key} failed: ${err.message}`))
        .finally(() => {
          const took = clock() - started;
          if (took > REST_AFTER_MS) restUntil.set(key, clock() + took); else restUntil.delete(key);
          active -= 1; running.delete(key); next();
        });
    }
  };
  return {
    /** Paused: nothing new starts. A job already running finishes; state() says how many still are. */
    pause(on) {
      paused = Boolean(on);
      if (paused) for (const { key } of waiting.splice(0)) running.delete(key);
    },
    state: () => ({ paused, active }),
    tick(now) {
      if (paused) return;
      for (const app of apps()) {
        for (const job of jobsOf(app)) {
          let due;
          try { due = (job.match ||= parseCron(job.schedule))(now); } catch (err) {
            if (!job.reported) log(`[cron] ${app.slug} ${job.path}: ${err.message}`);
            job.reported = true;
            continue;
          }
          const key = `${app.slug || app.id} ${job.path}`;
          if (!due || running.has(key) || (restUntil.get(key) || 0) > clock()) continue;
          running.add(key);
          const wait = Math.floor(position(key) * spreadMs);
          const go = () => { if (paused) { running.delete(key); return; } waiting.push({ key, app, job }); next(); };
          if (wait) setTimeout(go, wait).unref?.(); else go();
        }
      }
      next();
    }
  };
}

module.exports = { parseCron, createScheduler };
