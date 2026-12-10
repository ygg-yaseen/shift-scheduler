import http from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { db, tx } from './db.js';
import { hashPassword, verifyPassword, sha256, newToken, newTotpSecret, verifyTotp, otpauthUri, newBackupCodes, normalizeBackupCode } from './auth.js';
import { generate, generatePriorityOnly, analyze, parseHM, weekStartOf, weekdayOf, dayNamesFrom, daysBetween, addDaysISO } from './scheduler.js';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.join(ROOT, 'public');
const PORT = Number(process.env.PORT) || 3000;
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const PENDING_TTL_MS = 10 * 60 * 1000; // between password and 2FA code
const ISSUER = process.env.TOTP_ISSUER || 'Shift Scheduler';
const SECURE_COOKIE = process.env.COOKIE_SECURE === '1';
// Set TRUST_PROXY=1 when running behind a reverse proxy (nginx, Caddy, a load balancer) that sets
// X-Forwarded-For; otherwise every visitor looks like the proxy and shares one sign-in limit.
const TRUST_PROXY = process.env.TRUST_PROXY === '1';
// Two-step verification: a super admin can require it for everyone (Users page). REQUIRE_2FA=1 forces
// it on regardless. When it isn't required, anyone may still turn it on for their own account.
const FORCE_2FA = process.env.REQUIRE_2FA === '1';

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'same-origin',
  'Content-Security-Policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'",
};

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
const fail = (status, message) => {
  throw new HttpError(status, message);
};

// ---------- sessions ----------
// The session id lives in an HttpOnly cookie and is stored hashed. A session passes through
// stages: password accepted -> 2FA code (or 2FA setup) -> full access. Only full sessions get data.

function parseCookies(req) {
  const out = {};
  for (const part of (req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

function sessionCookie(token, maxAgeSec) {
  return `sid=${token}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${maxAgeSec}${SECURE_COOKIE ? '; Secure' : ''}`;
}

// Starts a new session (always a fresh id, so a pre-login id can never become a signed-in one).
function startSession(ctx, userId, stage) {
  endSession(ctx);
  const token = newToken();
  const ttl = stage === 'full' ? SESSION_TTL_MS : PENDING_TTL_MS;
  db.prepare('INSERT INTO auth_sessions (token_hash, user_id, stage, expires) VALUES (?, ?, ?, ?)').run(sha256(token), userId, stage, Date.now() + ttl);
  ctx.res.setHeader('Set-Cookie', sessionCookie(token, ttl / 1000));
}

function endSession(ctx) {
  const sid = parseCookies(ctx.req).sid;
  if (sid) db.prepare('DELETE FROM auth_sessions WHERE token_hash = ?').run(sha256(sid));
  ctx.res.setHeader('Set-Cookie', sessionCookie('', 0));
}

function loadSession(req) {
  const sid = parseCookies(req).sid;
  if (!sid) return null;
  const hash = sha256(sid);
  const s = db.prepare('SELECT * FROM auth_sessions WHERE token_hash = ? AND expires > ?').get(hash, Date.now());
  if (!s) return null;
  const u = db.prepare('SELECT * FROM users WHERE id = ? AND active = 1').get(s.user_id);
  return u ? { ...s, row: u } : null;
}

// What the browser is told about the signed-in user.
function publicUser(u) {
  const team = u.team_id ? db.prepare('SELECT name FROM teams WHERE id = ?').get(u.team_id) : null;
  const emp = u.employee_id ? db.prepare('SELECT name, team_id FROM employees WHERE id = ?').get(u.employee_id) : null;
  return {
    id: u.id,
    username: u.username,
    name: u.name,
    role: u.role,
    team_id: u.role === 'lead' ? u.team_id : null,
    team_name: u.role === 'lead' ? team?.name ?? null : null,
    employee_id: u.employee_id,
    employee_name: emp?.name ?? null,
    employee_team_id: emp?.team_id ?? null,
  };
}

const getSetting = (key) => db.prepare('SELECT value FROM settings WHERE key = ?').get(key)?.value ?? null;
const setSetting = (key, value) =>
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value').run(key, value);
const twoFactorRequired = () => FORCE_2FA || getSetting('require_2fa') === '1';

const revokeSessions = (userId, exceptHash = null) =>
  db.prepare('DELETE FROM auth_sessions WHERE user_id = ? AND token_hash IS NOT ?').run(userId, exceptHash);

// The client's address. Behind a trusted proxy, the last X-Forwarded-For entry is the one the
// proxy itself added (earlier entries can be forged by the client).
function clientIp(req) {
  if (TRUST_PROXY) {
    const fwd = String(req.headers['x-forwarded-for'] || '').split(',').map((x) => x.trim()).filter(Boolean);
    if (fwd.length) return fwd[fwd.length - 1];
  }
  return req.socket.remoteAddress || 'unknown';
}

// Attempt counters. `limited` throws once a key has `max` recorded failures in the window;
// `recordFailure` counts one. Successful attempts are not counted.
const rateBuckets = new Map();
function limited(key, max, message) {
  const entry = rateBuckets.get(key);
  if (entry && entry.reset > Date.now() && entry.count >= max) fail(429, message);
}
function recordFailure(key, windowMs) {
  const now = Date.now();
  const entry = rateBuckets.get(key);
  if (!entry || entry.reset < now) rateBuckets.set(key, { count: 1, reset: now + windowMs });
  else entry.count++;
}
// Counts every attempt (for actions where success is rare or should also be limited).
function rateLimit(key, max, windowMs, message) {
  limited(key, max, message);
  recordFailure(key, windowMs);
}
const LOGIN_WINDOW_MS = 15 * 60_000;
const LOGIN_IP_MAX = 20; // wrong passwords per address
const LOGIN_ACCOUNT_MAX = 10; // wrong passwords per username, from any address
const DUMMY_HASH = hashPassword('not-a-real-password');


// ---------- validation & access ----------

const str = (v, name, min = 1, max = 80) => {
  if (typeof v !== 'string' || v.trim().length < min || v.trim().length > max) fail(400, `${name} must be ${min}-${max} characters`);
  return v.trim();
};
const int = (v, name, lo, hi) => {
  const n = Number(v);
  if (!Number.isInteger(n) || n < lo || n > hi) fail(400, `${name} must be a whole number from ${lo} to ${hi}`);
  return n;
};
const hm = (v, name) => {
  const m = parseHM(v);
  if (m === null || m % 15) fail(400, `${name} must be a HH:MM time in 15-minute steps`);
  return v;
};
const username = (v) => {
  const u = str(v, 'Username', 3, 40);
  if (!/^[\w.@-]+$/.test(u)) fail(400, 'Username may contain letters, numbers and . _ @ - only');
  return u;
};
const password = (v) => {
  if (typeof v !== 'string' || v.length < 8 || v.length > 200) fail(400, 'Password must be at least 8 characters');
  return v;
};

const ROLES = ['super', 'lead', 'user'];

function requireUser(ctx) {
  return ctx.user ?? fail(401, ctx.session ? 'Finish two-step verification first' : 'Please sign in');
}
function requireSuper(ctx) {
  const u = requireUser(ctx);
  if (u.role !== 'super') fail(403, 'Only a super admin can do this');
  return u;
}
// Super admins manage every team; a team lead manages only their own team.
const canManage = (user, teamId) => !!user && (user.role === 'super' || (user.role === 'lead' && user.team_id === teamId));
function requireTeam(ctx, teamId) {
  const u = requireUser(ctx);
  if (!canManage(u, teamId)) fail(403, 'Only this team’s lead or a super admin can do this');
  return u;
}
function requireStage(ctx, stage) {
  if (ctx.session?.stage !== stage) fail(401, 'Your sign-in expired. Please sign in again.');
  return ctx.session;
}

function loadTeam(id) {
  const t = db.prepare('SELECT * FROM teams WHERE id = ?').get(Number(id));
  if (!t) fail(404, 'Team not found');
  return t;
}
function loadEmployee(id) {
  return db.prepare('SELECT * FROM employees WHERE id = ?').get(Number(id)) ?? fail(404, 'Employee not found');
}

const publicTeam = (t) => ({
  id: t.id,
  name: t.name,
  priority_start: t.priority_start,
  priority_end: t.priority_end,
  priority_days: t.priority_days,
  shift_hours: t.shift_hours,
  start_step: t.start_step,
  min_rest_hours: t.min_rest_hours,
  min_per_slot: t.min_per_slot,
  week_start_day: t.week_start_day,
  week_start_time: t.week_start_time,
  default_coverage: t.default_coverage,
});

// A saved week keeps the start time it was created with, even if the team setting changes later.
const weekTeam = (team, sched) => (sched ? { ...team, week_start_time: sched.start_time } : team);

// ---------- schedules ----------

function getSchedule(teamId, week) {
  return db.prepare('SELECT * FROM schedules WHERE team_id = ? AND week_start = ?').get(teamId, week) ?? null;
}

function ensureSchedule(team, week) {
  db.prepare('INSERT INTO schedules (team_id, week_start, start_time) VALUES (?, ?, ?) ON CONFLICT (team_id, week_start) DO NOTHING').run(team.id, week, team.week_start_time);
  return getSchedule(team.id, week);
}

// Resolve any date to the first day of its schedule week. A saved schedule containing the
// date wins (so weeks saved before a change of week start day still open); otherwise the
// team's current week start day decides.
function resolveWeek(team, iso) {
  if (!weekStartOf(iso)) fail(400, 'week must be a valid YYYY-MM-DD date');
  const saved = db
    .prepare('SELECT week_start FROM schedules WHERE team_id = ? AND week_start <= ? AND week_start > ? ORDER BY week_start DESC LIMIT 1')
    .get(team.id, iso, addDaysISO(iso, -7));
  return saved?.week_start ?? weekStartOf(iso, team.week_start_day);
}

// Previous week's shifts, used for carry-over coverage into the first morning and rest checks.
function previousWeekRows(teamId, week) {
  const prev = db
    .prepare('SELECT id, week_start, start_time FROM schedules WHERE team_id = ? AND week_start < ? AND week_start >= ? ORDER BY week_start DESC LIMIT 1')
    .get(teamId, week, addDaysISO(week, -13));
  if (!prev) return [];
  const offset = daysBetween(week, prev.week_start);
  const rows = new Map();
  for (const a of db.prepare('SELECT employee_id, day, shift_start FROM assignments WHERE schedule_id = ?').all(prev.id)) {
    if (!rows.has(a.employee_id)) rows.set(a.employee_id, { id: a.employee_id, offset, startTime: prev.start_time, days: Array(7).fill(null) });
    rows.get(a.employee_id).days[a.day] = a.shift_start;
  }
  return [...rows.values()];
}

// This week's per-employee settings: Map employeeId -> { pref: { from, to } | null, adjacent_off: 0|1 }.
// Employees without a row use the defaults: any start time, 2 days off together.
function weekPrefs(teamId, week) {
  const rows = db.prepare('SELECT * FROM week_prefs WHERE team_id = ? AND week_start = ?').all(teamId, week);
  return new Map(
    rows.map((p) => [p.employee_id, { pref: p.start_from ? { from: p.start_from, to: p.start_to } : null, adjacent_off: p.adjacent_off }]),
  );
}
// This week's coverage mode: '247' or 'priority' (everyone in office time on office days, no 24/7).
// A week set on the dashboard wins; otherwise the team's default coverage applies.
const weekCoverage = (teamId, week) =>
  db.prepare('SELECT coverage FROM week_settings WHERE team_id = ? AND week_start = ?').get(teamId, week)?.coverage ??
  db.prepare('SELECT default_coverage FROM teams WHERE id = ?').get(teamId)?.default_coverage ??
  '247';

const weekSettings = (prefs, empId) => prefs.get(empId) ?? { pref: null, adjacent_off: 1 };
const prefMinutes = (p) => p && { from: parseHM(p.from), to: parseHM(p.to) };

// Today's date on the server (local time), YYYY-MM-DD.
const todayISO = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
// A week is over once its last day has passed.
const isPastWeek = (week) => addDaysISO(week, 7) <= todayISO();

function assertUnlocked(sched) {
  if (sched?.locked) fail(423, 'This week is locked. Unlock it first to make changes.');
}

function schedulePayload(team, week, user) {
  const sched = getSchedule(team.id, week);
  const prefs = weekPrefs(team.id, week);
  const rows = new Map();
  const blank = (e) => ({
    id: e.id, name: e.name, priority: e.priority, active: e.active,
    adjacent_off: weekSettings(prefs, e.id).adjacent_off, pref: weekSettings(prefs, e.id).pref,
    days: Array(7).fill(null), pinned: Array(7).fill(false), scheduled: false,
  });
  for (const e of db.prepare('SELECT * FROM employees WHERE team_id = ? AND active = 1').all(team.id)) rows.set(e.id, blank(e));
  if (sched) {
    const q = db.prepare('SELECT a.day, a.shift_start, a.pinned AS is_pinned, e.* FROM assignments a JOIN employees e ON e.id = a.employee_id WHERE a.schedule_id = ?');
    for (const a of q.all(sched.id)) {
      if (!rows.has(a.id)) rows.set(a.id, blank(a)); // employee removed later, still on this week's schedule
      const r = rows.get(a.id);
      r.days[a.day] = a.shift_start;
      r.pinned[a.day] = !!a.is_pinned;
      r.scheduled = true;
    }
  }
  const list = [...rows.values()].sort((a, b) => a.priority - b.priority || a.name.localeCompare(b.name));
  const activeCount = list.filter((r) => r.active).length;
  const dayNames = dayNamesFrom(week);
  const wt = weekTeam(team, sched);
  const coverage = weekCoverage(team.id, week);
  return {
    coverage,
    team: publicTeam(team),
    week,
    dayNames,
    startTime: wt.week_start_time, // each day of this week runs from this time to the same time the next day
    past: isPastWeek(week),
    schedule: sched && { locked: !!sched.locked, locked_by: sched.locked_by, locked_at: sched.locked_at, generated_at: sched.generated_at },
    rows: list,
    pinnedCount: list.reduce((n, r) => n + r.pinned.filter(Boolean).length, 0),
    analysis: sched ? analyze(wt, list.filter((r) => r.scheduled).map((r) => ({ ...r, pref: prefMinutes(r.pref) })), activeCount, previousWeekRows(team.id, week), dayNames, { coverage }) : null,
    canManage: canManage(user, team.id),
    // Users suggest changes to their own row; leads and super admins review them.
    myEmployeeId: user.employee_id && list.some((r) => r.id === user.employee_id && r.active) ? user.employee_id : null,
    suggestions: weekSuggestions(team.id, week, user),
  };
}

function weekSuggestions(teamId, week, user) {
  const manage = canManage(user, teamId);
  return db
    .prepare(
      `SELECT s.id, s.employee_id, e.name AS employee_name, s.day, s.shift_start, s.note, s.status, s.created_at, s.reviewed_at,
              c.name AS created_by_name, r.name AS reviewed_by_name
       FROM suggestions s JOIN employees e ON e.id = s.employee_id
       LEFT JOIN users c ON c.id = s.created_by LEFT JOIN users r ON r.id = s.reviewed_by
       WHERE s.team_id = ? AND s.week_start = ? AND (s.status = 'pending' OR (s.employee_id = ? AND s.status IN ('approved', 'rejected')))
       ORDER BY s.created_at DESC, s.id DESC`,
    )
    .all(teamId, week, user.employee_id ?? -1)
    .filter((x) => manage || x.employee_id === user.employee_id);
}

// Set one cell by hand. Hand-set cells are "pinned": regenerating keeps them.
function setCell(schedId, empId, day, shift) {
  const ins = db.prepare('INSERT INTO assignments (schedule_id, employee_id, day, shift_start) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING');
  for (let d = 0; d < 7; d++) ins.run(schedId, empId, d, null); // make sure the whole week row exists
  db.prepare('UPDATE assignments SET shift_start = ?, pinned = 1 WHERE schedule_id = ? AND employee_id = ? AND day = ?').run(shift, schedId, empId, day);
}

// ---------- routes ----------

const routes = [];
const route = (method, pattern, handler) =>
  routes.push({ method, re: new RegExp(`^${pattern.replace(/:(\w+)/g, '(?<$1>[^/]+)')}$`), handler });

const superCount = () => db.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'super' AND active = 1").get().n;

route('GET', '/api/setup-status', () => ({ needsSetup: superCount() === 0, twoFactor: twoFactorRequired(), twoFactorForced: FORCE_2FA }));

// First run: create the first super admin, who then has to set up 2FA.
route('POST', '/api/setup', (ctx) => {
  if (superCount() > 0) fail(403, 'Setup is already complete');
  const b = ctx.body;
  const u = username(b.username);
  const id = Number(
    db.prepare("INSERT INTO users (username, name, password_hash, role) VALUES (?, ?, ?, 'super')").run(u, str(b.name ?? u, 'Name'), hashPassword(password(b.password))).lastInsertRowid,
  );
  if (!twoFactorRequired()) return finishSignIn(ctx, id);
  startSession(ctx, id, 'enroll');
  return { next: 'enroll' };
});

// Step 1: password. Step 2 is /api/login/verify (or 2FA setup if the account has none yet).
route('POST', '/api/login', (ctx) => {
  const name = typeof ctx.body.username === 'string' ? ctx.body.username.trim() : '';
  const ipKey = `login-ip:${clientIp(ctx.req)}`;
  const accountKey = `login-user:${name.toLowerCase()}`;
  const msg = 'Too many failed sign-in attempts. Try again in 15 minutes.';
  limited(ipKey, LOGIN_IP_MAX, msg);
  limited(accountKey, LOGIN_ACCOUNT_MAX, msg);
  const u = name ? db.prepare('SELECT * FROM users WHERE username = ? AND active = 1').get(name) : null;
  const ok = verifyPassword(ctx.body.password, u?.password_hash ?? DUMMY_HASH); // same work whether or not the user exists
  if (!u || !ok) {
    recordFailure(ipKey, LOGIN_WINDOW_MS);
    if (name) recordFailure(accountKey, LOGIN_WINDOW_MS);
    fail(401, 'Wrong username or password');
  }
  // Accounts with 2FA set up always need their code. Others only set it up when it's required.
  const next = u.totp_secret ? 'mfa' : twoFactorRequired() ? 'enroll' : null;
  if (!next) return finishSignIn(ctx, u.id);
  startSession(ctx, u.id, next);
  return { next };
});

function finishSignIn(ctx, userId) {
  db.prepare("UPDATE users SET last_login_at = datetime('now') WHERE id = ?").run(userId);
  startSession(ctx, userId, 'full');
  return { user: publicUser(db.prepare('SELECT * FROM users WHERE id = ?').get(userId)) };
}

// Five wrong codes end the pending sign-in; the password has to be entered again.
function countAttempt(session) {
  db.prepare('UPDATE auth_sessions SET attempts = attempts + 1 WHERE token_hash = ?').run(session.token_hash);
  if (session.attempts + 1 >= 5) {
    db.prepare('DELETE FROM auth_sessions WHERE token_hash = ?').run(session.token_hash);
    fail(401, 'Too many wrong codes. Please sign in again.');
  }
}

route('POST', '/api/login/verify', (ctx) => {
  const session = requireStage(ctx, 'mfa');
  const u = session.row;
  const step = verifyTotp(u.totp_secret, ctx.body.code, u.totp_last_step);
  if (step !== null) {
    db.prepare('UPDATE users SET totp_last_step = ? WHERE id = ?').run(step, u.id);
    return finishSignIn(ctx, u.id);
  }
  const code = normalizeBackupCode(ctx.body.code);
  if (code.length === 8) {
    const used = db.prepare("UPDATE backup_codes SET used_at = datetime('now') WHERE user_id = ? AND code_hash = ? AND used_at IS NULL").run(u.id, sha256(code));
    if (used.changes) return { ...finishSignIn(ctx, u.id), usedBackupCode: true };
  }
  countAttempt(session);
  fail(400, 'That code is not valid. Check your authenticator app and try again.');
});

// 2FA setup: a new secret is kept as "pending" until a code from the app confirms it. Works during
// sign-in (when 2FA is required) and from the Account page for someone signed in without it.
function enrollTarget(ctx) {
  if (ctx.session?.stage === 'enroll') return { u: ctx.session.row, pending: true };
  const me = requireUser(ctx);
  const u = db.prepare('SELECT * FROM users WHERE id = ?').get(me.id);
  if (u.totp_secret) fail(400, 'Two-step verification is already on for your account');
  return { u, pending: false };
}

route('GET', '/api/2fa/setup', (ctx) => {
  const { u } = enrollTarget(ctx);
  let secret = u.totp_pending;
  if (!secret) {
    secret = newTotpSecret();
    db.prepare('UPDATE users SET totp_pending = ? WHERE id = ?').run(secret, u.id);
  }
  return { secret, uri: otpauthUri(ISSUER, u.username, secret), username: u.username, required: twoFactorRequired() };
});

function issueBackupCodes(userId) {
  const codes = newBackupCodes();
  db.prepare('DELETE FROM backup_codes WHERE user_id = ?').run(userId);
  const ins = db.prepare('INSERT INTO backup_codes (user_id, code_hash) VALUES (?, ?)');
  for (const c of codes) ins.run(userId, sha256(normalizeBackupCode(c)));
  return codes;
}

route('POST', '/api/2fa/enable', (ctx) => {
  const { u, pending } = enrollTarget(ctx);
  if (!pending) limited(`enroll:${u.id}`, 10, 'Too many attempts. Try again in a few minutes.');
  const step = verifyTotp(u.totp_pending, ctx.body.code);
  if (step === null) {
    if (pending) countAttempt(ctx.session);
    else recordFailure(`enroll:${u.id}`, 15 * 60_000);
    fail(400, 'That code does not match. Make sure the app shows this account and try the newest code.');
  }
  const backupCodes = tx(() => {
    db.prepare('UPDATE users SET totp_secret = totp_pending, totp_pending = NULL, totp_last_step = ? WHERE id = ?').run(step, u.id);
    revokeSessions(u.id, ctx.session.token_hash);
    return issueBackupCodes(u.id);
  });
  return { ...finishSignIn(ctx, u.id), backupCodes };
});

// Turn 2FA off for your own account (only while it isn't required for everyone).
route('POST', '/api/me/2fa/disable', (ctx) => {
  const me = requireUser(ctx);
  if (twoFactorRequired()) fail(400, 'Two-step verification is required for everyone, so it can’t be turned off');
  rateLimit(`disable2fa:${me.id}`, 10, 15 * 60_000, 'Too many attempts. Try again in a few minutes.');
  const row = db.prepare('SELECT password_hash FROM users WHERE id = ?').get(me.id);
  if (!verifyPassword(ctx.body.password, row.password_hash)) fail(400, 'Password is wrong');
  tx(() => {
    db.prepare('UPDATE users SET totp_secret = NULL, totp_pending = NULL WHERE id = ?').run(me.id);
    db.prepare('DELETE FROM backup_codes WHERE user_id = ?').run(me.id);
  });
});

// Require 2FA for everyone (super admins). Turning it on signs out everyone without 2FA, so they set it
// up at their next sign-in; the admin turning it on must already have it.
route('PUT', '/api/settings/security', (ctx) => {
  const me = requireSuper(ctx);
  const on = !!ctx.body.require_2fa;
  if (!on && FORCE_2FA) fail(400, 'The server forces two-step verification on (REQUIRE_2FA=1), so it can’t be turned off here');
  if (on && !db.prepare('SELECT totp_secret FROM users WHERE id = ?').get(me.id).totp_secret) {
    fail(400, 'Turn on two-step verification for your own account first (Account page), then require it for everyone.');
  }
  let signedOut = 0;
  tx(() => {
    setSetting('require_2fa', on ? '1' : '0');
    if (on) signedOut = Number(db.prepare('DELETE FROM auth_sessions WHERE user_id IN (SELECT id FROM users WHERE totp_secret IS NULL)').run().changes);
  });
  return { twoFactor: twoFactorRequired(), signedOut };
});

route('POST', '/api/logout', (ctx) => endSession(ctx));

route('GET', '/api/me', (ctx) => {
  if (!ctx.user) return { user: null, stage: ctx.session?.stage ?? null };
  const left = db.prepare('SELECT COUNT(*) AS n FROM backup_codes WHERE user_id = ? AND used_at IS NULL').get(ctx.user.id).n;
  return { user: { ...ctx.user, has_2fa: !!ctx.session.row.totp_secret, backup_codes_left: left } };
});

route('PUT', '/api/me/password', (ctx) => {
  const u = requireUser(ctx);
  const row = db.prepare('SELECT password_hash FROM users WHERE id = ?').get(u.id);
  if (!verifyPassword(ctx.body.current, row.password_hash)) fail(400, 'Current password is wrong');
  db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hashPassword(password(ctx.body.next)), u.id);
  revokeSessions(u.id, ctx.session.token_hash); // sign out other devices
});

// New backup codes replace the old ones; needs a current authenticator code.
route('POST', '/api/me/backup-codes', (ctx) => {
  const u = requireUser(ctx);
  rateLimit(`backup:${u.id}`, 5, 15 * 60_000, 'Too many attempts. Try again in a few minutes.');
  const row = db.prepare('SELECT totp_secret, totp_last_step FROM users WHERE id = ?').get(u.id);
  if (!row.totp_secret) fail(400, 'Two-step verification is not on for your account');
  const step = verifyTotp(row.totp_secret, ctx.body.code, row.totp_last_step);
  if (step === null) fail(400, 'That code is not valid');
  db.prepare('UPDATE users SET totp_last_step = ? WHERE id = ?').run(step, u.id);
  return { backupCodes: issueBackupCodes(u.id) };
});

// ---------- invites, resets and user management ----------

const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const RESET_TTL_MS = 24 * 60 * 60 * 1000;

function loadToken(token) {
  const t = db.prepare('SELECT * FROM auth_tokens WHERE token_hash = ?').get(sha256(String(token ?? '')));
  if (!t || t.used_at || t.expires < Date.now()) fail(404, 'This link is invalid, has expired or was already used. Ask your admin for a new one.');
  return t;
}

function makeToken(fields) {
  const token = newToken();
  db.prepare(
    'INSERT INTO auth_tokens (token_hash, kind, user_id, name, role, team_id, employee_id, created_by, expires) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
  ).run(sha256(token), fields.kind, fields.user_id ?? null, fields.name ?? null, fields.role ?? null, fields.team_id ?? null, fields.employee_id ?? null, fields.created_by, Date.now() + fields.ttl);
  return { link: `/#/invite/${token}`, expires: new Date(Date.now() + fields.ttl).toISOString() };
}

const activeLead = (teamId) => db.prepare("SELECT * FROM users WHERE role = 'lead' AND team_id = ? AND active = 1").get(teamId);
const pendingInvites = (where, ...args) =>
  db.prepare(`SELECT * FROM auth_tokens WHERE kind = 'invite' AND used_at IS NULL AND expires > ? AND ${where}`).all(Date.now(), ...args);

// Checks the role/team/employee combination for a new or changed account.
function validateAccount({ role, team_id, employee_id }, exceptUserId = null) {
  if (!ROLES.includes(role)) fail(400, 'Role must be super, lead or user');
  let teamId = null;
  if (role === 'lead') teamId = loadTeam(team_id).id;
  let empId = null;
  if (employee_id !== null && employee_id !== undefined && employee_id !== '') {
    const emp = loadEmployee(employee_id);
    if (!emp.active) fail(400, 'That employee has been removed');
    if (teamId && emp.team_id !== teamId) fail(400, 'A team lead’s employee record must be in the team they lead');
    if (db.prepare('SELECT 1 FROM users WHERE employee_id = ? AND id IS NOT ?').get(emp.id, exceptUserId)) fail(409, `${emp.name} is already linked to another account`);
    if (pendingInvites('employee_id = ?', emp.id).length && exceptUserId === null) fail(409, `${emp.name} already has a pending invite`);
    empId = emp.id;
  }
  return { role, team_id: teamId, employee_id: empId };
}

// Who may invite or reset whom: super admins anyone; team leads only regular users of their own team.
function canAdministerUser(actor, target) {
  if (actor.role === 'super') return true;
  if (actor.role !== 'lead' || target.role !== 'user' || !target.employee_id) return false;
  return db.prepare('SELECT team_id FROM employees WHERE id = ?').get(target.employee_id)?.team_id === actor.team_id;
}

// A link only works while the person who made it could still make it now: still active, still
// allowed to invite that role/employee or to reset that account (e.g. not after the account they
// reset was promoted to super admin).
function assertCreatorStillAllowed(t) {
  const deny = () => fail(404, 'This link is no longer valid. Ask your admin for a new one.');
  const creator = t.created_by ? db.prepare('SELECT * FROM users WHERE id = ? AND active = 1').get(t.created_by) : null;
  if (!creator) deny();
  if (creator.role === 'super') return;
  if (creator.role !== 'lead') deny();
  if (t.kind === 'reset') {
    const target = db.prepare('SELECT * FROM users WHERE id = ?').get(t.user_id);
    if (!target || !canAdministerUser(creator, target)) deny();
    return;
  }
  const emp = t.employee_id ? db.prepare('SELECT team_id FROM employees WHERE id = ?').get(t.employee_id) : null;
  if (t.role !== 'user' || !emp || emp.team_id !== creator.team_id) deny();
}

// Cancels unused links a person created (when they lose access or their role) and unused reset
// links for their own account (when their role changes, so an old reset can't reach new rights).
function cancelLinks({ createdBy = null, resetFor = null }) {
  if (createdBy !== null) db.prepare('DELETE FROM auth_tokens WHERE created_by = ? AND used_at IS NULL').run(createdBy);
  if (resetFor !== null) db.prepare("DELETE FROM auth_tokens WHERE kind = 'reset' AND user_id = ? AND used_at IS NULL").run(resetFor);
}

route('GET', '/api/invite/:token', (ctx) => {
  const t = loadToken(ctx.params.token);
  assertCreatorStillAllowed(t);
  if (t.kind === 'reset') {
    const u = db.prepare('SELECT username, name FROM users WHERE id = ? AND active = 1').get(t.user_id) ?? fail(404, 'This account no longer exists');
    return { kind: 'reset', name: u.name, username: u.username };
  }
  const team = t.team_id ? db.prepare('SELECT name FROM teams WHERE id = ?').get(t.team_id) : null;
  const emp = t.employee_id ? db.prepare('SELECT name FROM employees WHERE id = ?').get(t.employee_id) : null;
  return { kind: 'invite', name: t.name, role: t.role, team_name: team?.name ?? null, employee_name: emp?.name ?? null };
});

// Accepting an invite creates the account; a reset link sets a new password. Either way the
// person must set up 2FA (again) before getting in.
route('POST', '/api/invite/:token', (ctx) => {
  rateLimit(`invite:${clientIp(ctx.req)}`, 20, 15 * 60_000, 'Too many attempts. Try again in a few minutes.');
  const t = loadToken(ctx.params.token);
  assertCreatorStillAllowed(t);
  const pw = hashPassword(password(ctx.body.password));
  const userId = tx(() => {
    db.prepare("UPDATE auth_tokens SET used_at = datetime('now') WHERE token_hash = ?").run(t.token_hash);
    if (t.kind === 'reset') {
      db.prepare('UPDATE users SET password_hash = ?, totp_secret = NULL, totp_pending = NULL WHERE id = ?').run(pw, t.user_id);
      db.prepare('DELETE FROM backup_codes WHERE user_id = ?').run(t.user_id);
      revokeSessions(t.user_id);
      return t.user_id;
    }
    if (t.role === 'lead' && activeLead(t.team_id)) fail(409, 'This team already has a lead. Ask your admin for a new invite.');
    if (t.employee_id && db.prepare('SELECT 1 FROM users WHERE employee_id = ?').get(t.employee_id)) fail(409, 'This employee already has an account');
    return Number(
      db
        .prepare('INSERT INTO users (username, name, password_hash, role, team_id, employee_id) VALUES (?, ?, ?, ?, ?, ?)')
        .run(username(ctx.body.username), t.name, pw, t.role, t.team_id, t.employee_id).lastInsertRowid,
    );
  });
  if (!twoFactorRequired()) return finishSignIn(ctx, userId);
  startSession(ctx, userId, 'enroll');
  return { next: 'enroll' };
});

const userRow = (u) => {
  const emp = u.employee_id ? db.prepare('SELECT name, team_id, active FROM employees WHERE id = ?').get(u.employee_id) : null;
  const team = u.team_id ? db.prepare('SELECT name FROM teams WHERE id = ?').get(u.team_id) : null;
  return {
    id: u.id,
    username: u.username,
    name: u.name,
    role: u.role,
    team_id: u.role === 'lead' ? u.team_id : null,
    team_name: u.role === 'lead' ? team?.name ?? null : null,
    employee_id: u.employee_id,
    employee_name: emp?.name ?? null,
    employee_team_id: emp?.team_id ?? null,
    has_2fa: !!u.totp_secret,
    active: !!u.active,
    last_login_at: u.last_login_at,
  };
};

route('GET', '/api/users', (ctx) => {
  const me = requireUser(ctx);
  if (me.role === 'user') fail(403, 'Only admins and team leads can see accounts');
  const users = db.prepare('SELECT * FROM users ORDER BY active DESC, name').all().filter((u) => u.id === me.id || canAdministerUser(me, u)).map(userRow);
  const invites = pendingInvites('1 = 1')
    .filter((t) => me.role === 'super' || (t.role === 'user' && t.team_id === me.team_id))
    .map((t) => {
      const emp = t.employee_id ? db.prepare('SELECT name FROM employees WHERE id = ?').get(t.employee_id) : null;
      const team = t.team_id ? db.prepare('SELECT name FROM teams WHERE id = ?').get(t.team_id) : null;
      return { id: t.token_hash, name: t.name, role: t.role, team_id: t.team_id, team_name: team?.name ?? null, employee_name: emp?.name ?? null, expires: new Date(t.expires).toISOString() };
    });
  return { users, invites };
});

route('POST', '/api/invites', (ctx) => {
  const me = requireUser(ctx);
  const b = ctx.body;
  const acct = validateAccount({ role: b.role, team_id: b.team_id, employee_id: b.employee_id });
  if (me.role !== 'super') {
    if (me.role !== 'lead') fail(403, 'Only admins and team leads can invite people');
    if (acct.role !== 'user') fail(403, 'Team leads can only invite users');
    if (!acct.employee_id || loadEmployee(acct.employee_id).team_id !== me.team_id) fail(403, 'Pick an employee from your team');
  }
  if (acct.role === 'lead') {
    const lead = activeLead(acct.team_id);
    if (lead) fail(409, `This team already has a lead (${lead.name}). Change their role first.`);
    if (pendingInvites("role = 'lead' AND team_id = ?", acct.team_id).length) fail(409, 'This team already has a pending team lead invite');
  }
  const name = b.name ? str(b.name, 'Name') : acct.employee_id ? loadEmployee(acct.employee_id).name : fail(400, 'Enter a name');
  // A user invite remembers the employee's team so team leads can see and revoke it.
  const teamId = acct.team_id ?? (acct.employee_id ? loadEmployee(acct.employee_id).team_id : null);
  return makeToken({ kind: 'invite', name, role: acct.role, team_id: teamId, employee_id: acct.employee_id, created_by: me.id, ttl: INVITE_TTL_MS });
});

route('DELETE', '/api/invites/:id', (ctx) => {
  const me = requireUser(ctx);
  const t = db.prepare("SELECT * FROM auth_tokens WHERE token_hash = ? AND kind = 'invite'").get(ctx.params.id) ?? fail(404, 'Invite not found');
  if (me.role !== 'super' && !(me.role === 'lead' && t.role === 'user' && t.team_id === me.team_id)) fail(403, 'You cannot revoke this invite');
  db.prepare('DELETE FROM auth_tokens WHERE token_hash = ?').run(t.token_hash);
});

// Change role, team, linked employee, name or active state (super admins only).
route('PUT', '/api/users/:id', (ctx) => {
  const me = requireSuper(ctx);
  const target = db.prepare('SELECT * FROM users WHERE id = ?').get(Number(ctx.params.id)) ?? fail(404, 'User not found');
  const b = ctx.body;
  const acct = validateAccount(
    {
      role: b.role ?? target.role,
      team_id: 'team_id' in b ? b.team_id : target.team_id,
      employee_id: 'employee_id' in b ? b.employee_id : target.employee_id,
    },
    target.id,
  );
  const active = 'active' in b ? (b.active ? 1 : 0) : target.active;
  const name = b.name !== undefined ? str(b.name, 'Name') : target.name;
  const losesSuper = target.role === 'super' && (acct.role !== 'super' || !active);
  if (losesSuper && superCount() <= 1) fail(400, 'There must be at least one active super admin');
  if (target.id === me.id && !active) fail(400, 'You cannot deactivate your own account');
  let replaced = null;
  tx(() => {
    // Making someone a team's lead hands the role over: the previous lead becomes a regular user.
    if (acct.role === 'lead' && active) {
      const lead = activeLead(acct.team_id);
      if (lead && lead.id !== target.id) {
        db.prepare("UPDATE users SET role = 'user', team_id = NULL WHERE id = ?").run(lead.id);
        cancelLinks({ createdBy: lead.id, resetFor: lead.id });
        replaced = lead.name;
      }
    }
    db.prepare('UPDATE users SET name = ?, role = ?, team_id = ?, employee_id = ?, active = ? WHERE id = ?').run(name, acct.role, acct.team_id, acct.employee_id, active, target.id);
    if (!active) revokeSessions(target.id);
    const roleChanged = acct.role !== target.role || acct.team_id !== target.team_id || acct.employee_id !== target.employee_id;
    if (!active || roleChanged) cancelLinks({ createdBy: target.id, resetFor: target.id });
  });
  return { ...userRow(db.prepare('SELECT * FROM users WHERE id = ?').get(target.id)), replaced };
});

// A reset link lets someone who lost their password or phone choose a new password and set up 2FA again.
route('POST', '/api/users/:id/reset', (ctx) => {
  const me = requireUser(ctx);
  const target = db.prepare('SELECT * FROM users WHERE id = ? AND active = 1').get(Number(ctx.params.id)) ?? fail(404, 'User not found');
  if (target.id === me.id) fail(400, 'Use your account page to change your own password');
  if (!canAdministerUser(me, target)) fail(403, 'You cannot reset this account');
  db.prepare("DELETE FROM auth_tokens WHERE kind = 'reset' AND user_id = ? AND used_at IS NULL").run(target.id);
  return makeToken({ kind: 'reset', user_id: target.id, created_by: me.id, ttl: RESET_TTL_MS });
});

// Teams

route('GET', '/api/teams', (ctx) => {
  requireUser(ctx);
  const rows = db
    .prepare(
      `SELECT t.*, u.name AS lead_name,
              (SELECT COUNT(*) FROM employees x WHERE x.team_id = t.id AND x.active = 1) AS employee_count
       FROM teams t LEFT JOIN users u ON u.team_id = t.id AND u.role = 'lead' AND u.active = 1 ORDER BY t.name`,
    )
    .all();
  return rows.map((t) => ({ ...publicTeam(t), lead_name: t.lead_name, employee_count: t.employee_count }));
});

route('POST', '/api/teams', (ctx) => {
  requireSuper(ctx);
  const id = db.prepare('INSERT INTO teams (name) VALUES (?)').run(str(ctx.body.name, 'Team name', 1, 60)).lastInsertRowid;
  return publicTeam(loadTeam(id));
});

route('PUT', '/api/teams/:id', (ctx) => {
  const team = loadTeam(ctx.params.id);
  const user = requireTeam(ctx, team.id);
  const b = ctx.body;
  const name = b.name !== undefined && user.role === 'super' ? str(b.name, 'Team name', 1, 60) : team.name;
  const hours = Number(b.shift_hours ?? team.shift_hours);
  if (!(hours >= 4 && hours <= 16) || (hours * 4) % 1) fail(400, 'Shift length must be 4-16 hours in 15-minute steps');
  const step = Number(b.start_step ?? team.start_step);
  if (![15, 30, 60].includes(step)) fail(400, 'Start time step must be 15, 30 or 60 minutes');
  const rest = Number(b.min_rest_hours ?? team.min_rest_hours);
  if (!(rest >= 0 && rest <= 24 - hours) || (rest * 4) % 1) fail(400, `Minimum rest must be 0-${24 - hours} hours in 15-minute steps`);
  const startDay = int(b.week_start_day ?? team.week_start_day, 'Week start day', 0, 6);
  const startTime = hm(b.week_start_time ?? team.week_start_time, 'Week start time');
  const defaultCoverage = b.default_coverage ?? team.default_coverage;
  if (!['247', 'priority'].includes(defaultCoverage)) fail(400, 'Default coverage must be 247 or priority');
  const values = [
    name,
    hm(b.priority_start ?? team.priority_start, 'Office time start'),
    hm(b.priority_end ?? team.priority_end, 'Office time end'),
    hours,
    step,
    rest,
    int(b.min_per_slot ?? team.min_per_slot, 'Minimum staff', 1, 20),
    startDay,
    int(b.priority_days ?? team.priority_days, 'Office days', 0, 127),
    startTime,
    defaultCoverage,
  ];
  let removedDrafts = 0;
  tx(() => {
    if (startDay !== team.week_start_day || startTime !== team.week_start_time) {
      // Current and future weeks must follow the new start day and time. Past weeks are kept as they were.
      const current = weekStartOf(new Date().toISOString().slice(0, 10), team.week_start_day);
      const upcoming = db
        .prepare('SELECT id, week_start, start_time, locked FROM schedules WHERE team_id = ? AND week_start >= ?')
        .all(team.id, current)
        .filter((s) => weekdayOf(s.week_start) !== startDay || s.start_time !== startTime);
      const locked = upcoming.find((s) => s.locked);
      if (locked) fail(409, `The week of ${locked.week_start} is locked. Unlock current and future weeks before changing when the week starts.`);
      for (const s of upcoming) {
        db.prepare('DELETE FROM schedules WHERE id = ?').run(s.id);
        db.prepare("UPDATE suggestions SET status = 'withdrawn' WHERE team_id = ? AND week_start = ? AND status = 'pending'").run(team.id, s.week_start);
      }
      // Preferences saved for weeks that no longer line up would never be used again.
      db.prepare("DELETE FROM week_prefs WHERE team_id = ? AND week_start >= ? AND CAST(strftime('%w', week_start) AS INTEGER) != ?").run(team.id, current, startDay);
      db.prepare("DELETE FROM week_settings WHERE team_id = ? AND week_start >= ? AND CAST(strftime('%w', week_start) AS INTEGER) != ?").run(team.id, current, startDay);
      removedDrafts = upcoming.length;
    }
    db.prepare(
      'UPDATE teams SET name = ?, priority_start = ?, priority_end = ?, shift_hours = ?, start_step = ?, min_rest_hours = ?, min_per_slot = ?, week_start_day = ?, priority_days = ?, week_start_time = ?, default_coverage = ? WHERE id = ?',
    ).run(...values, team.id);
  });
  return { ...publicTeam(loadTeam(team.id)), removedDrafts };
});

route('DELETE', '/api/teams/:id', (ctx) => {
  requireSuper(ctx);
  const team = loadTeam(ctx.params.id);
  db.prepare('DELETE FROM teams WHERE id = ?').run(team.id);
});

// Employees

route('GET', '/api/teams/:id/employees', (ctx) => {
  requireUser(ctx);
  const team = loadTeam(ctx.params.id);
  const manage = canManage(ctx.user, team.id);
  return db
    .prepare(
      `SELECT e.id, e.team_id, e.name, e.priority, e.active, u.username AS account, u.role AS account_role,
              EXISTS (SELECT 1 FROM auth_tokens t WHERE t.kind = 'invite' AND t.employee_id = e.id AND t.used_at IS NULL AND t.expires > ?) AS invited
       FROM employees e LEFT JOIN users u ON u.employee_id = e.id AND u.active = 1
       WHERE e.team_id = ? ORDER BY e.active DESC, e.priority, e.name`,
    )
    .all(Date.now(), team.id)
    .map((e) => (manage ? e : { ...e, account: undefined, account_role: undefined, invited: undefined }));
});

route('POST', '/api/teams/:id/employees', (ctx) => {
  const team = loadTeam(ctx.params.id);
  requireTeam(ctx, team.id);
  const b = ctx.body;
  const id = db
    .prepare('INSERT INTO employees (team_id, name, priority) VALUES (?, ?, ?)')
    .run(team.id, str(b.name, 'Name'), int(b.priority ?? 1, 'Priority', 0, 9)).lastInsertRowid;
  return { id: Number(id) };
});

route('PUT', '/api/employees/:id', (ctx) => {
  const emp = loadEmployee(ctx.params.id);
  requireTeam(ctx, emp.team_id);
  const b = ctx.body;
  db.prepare('UPDATE employees SET name = ?, priority = ?, active = ? WHERE id = ?').run(
    b.name !== undefined ? str(b.name, 'Name') : emp.name,
    b.priority !== undefined ? int(b.priority, 'Priority', 0, 9) : emp.priority,
    b.active !== undefined ? (b.active ? 1 : 0) : emp.active,
    emp.id,
  );
});

// Employees that appear on any saved schedule are deactivated (so past/locked weeks stay intact).
route('DELETE', '/api/employees/:id', (ctx) => {
  const emp = loadEmployee(ctx.params.id);
  const user = requireTeam(ctx, emp.team_id);
  if (user.employee_id === emp.id) fail(400, 'You cannot remove yourself');
  tx(() => {
    if (db.prepare('SELECT 1 FROM assignments WHERE employee_id = ? LIMIT 1').get(emp.id)) {
      db.prepare('UPDATE employees SET active = 0 WHERE id = ?').run(emp.id);
    } else {
      db.prepare('DELETE FROM employees WHERE id = ?').run(emp.id);
    }
    db.prepare("DELETE FROM auth_tokens WHERE kind = 'invite' AND employee_id = ?").run(emp.id);
    db.prepare("UPDATE suggestions SET status = 'withdrawn' WHERE employee_id = ? AND status = 'pending'").run(emp.id);
  });
});

// Schedules (every signed-in user can view every team)

route('GET', '/api/schedule', (ctx) => {
  const user = requireUser(ctx);
  const team = loadTeam(ctx.query.team);
  return schedulePayload(team, resolveWeek(team, ctx.query.week), user);
});

// Plans one week. Hand-set (pinned) cells are kept exactly; everything else is re-planned around them.
// keepBefore: days 0..keepBefore-1 keep their current shifts too (used when a month starts mid-week).
// Throws an HTTP error (fail) for weeks that can't be generated.
function generateWeek(team, week, { keepBefore = 0 } = {}) {
  const existing = getSchedule(team.id, week);
  assertUnlocked(existing);
  // Regenerating only plans current employees, so it would erase anyone removed since then.
  if (isPastWeek(week)) fail(409, 'This week is over, so it can’t be regenerated. You can still change single shifts.');
  const emps = db.prepare('SELECT id, priority FROM employees WHERE team_id = ? AND active = 1').all(team.id);
  if (!emps.length) fail(400, 'Add employees to this team first');
  const pinned = {}; // cells stored as manual changes
  const fixed = {}; // cells the generator must keep: pinned ones plus days before keepBefore
  if (existing) {
    const active = new Set(emps.map((e) => e.id));
    for (const a of db.prepare('SELECT employee_id, day, shift_start, pinned FROM assignments WHERE schedule_id = ?').all(existing.id)) {
      if (a.pinned) (pinned[a.employee_id] ??= Array(7).fill(undefined))[a.day] = a.shift_start;
      if (a.pinned || (a.day < keepBefore && active.has(a.employee_id))) (fixed[a.employee_id] ??= Array(7).fill(undefined))[a.day] = a.shift_start;
    }
  }
  const settings = weekPrefs(team.id, week);
  for (const e of emps) e.adjacent_off = weekSettings(settings, e.id).adjacent_off;
  const prefs = Object.fromEntries(emps.map((e) => [e.id, prefMinutes(weekSettings(settings, e.id).pref)]));
  const opts = { pinned: fixed, prefs, firstWeekday: weekdayOf(week) };
  let result;
  if (weekCoverage(team.id, week) === 'priority') {
    try {
      result = generatePriorityOnly(weekTeam(team, existing), emps, opts);
    } catch (e) {
      fail(400, e.message);
    }
  } else {
    result = generate(weekTeam(team, existing), emps, previousWeekRows(team.id, week), opts);
  }
  tx(() => {
    const sched = ensureSchedule(team, week);
    db.prepare('UPDATE schedules SET generated_at = ? WHERE id = ?').run(new Date().toISOString(), sched.id);
    // Removed employees' kept days (before keepBefore) stay on the schedule as they were.
    const keepOld = keepBefore > 0 ? db.prepare('SELECT employee_id, day, shift_start, pinned FROM assignments WHERE schedule_id = ? AND day < ? AND employee_id NOT IN (SELECT id FROM employees WHERE team_id = ? AND active = 1)').all(sched.id, keepBefore, team.id) : [];
    db.prepare('DELETE FROM assignments WHERE schedule_id = ?').run(sched.id);
    const ins = db.prepare('INSERT INTO assignments (schedule_id, employee_id, day, shift_start, pinned) VALUES (?, ?, ?, ?, ?)');
    for (const [empId, days] of Object.entries(result)) {
      days.forEach((s, d) => ins.run(sched.id, Number(empId), d, s, pinned[empId]?.[d] !== undefined ? 1 : 0));
    }
    for (const a of keepOld) ins.run(sched.id, a.employee_id, a.day, a.shift_start, a.pinned);
  });
}

route('POST', '/api/schedule/generate', (ctx) => {
  const team = loadTeam(ctx.body.team);
  requireTeam(ctx, team.id);
  const week = resolveWeek(team, ctx.body.week);
  generateWeek(team, week);
  return schedulePayload(team, week, ctx.user);
});

// One calendar month after `iso` (31 Jan -> 28/29 Feb), YYYY-MM-DD.
function addMonthISO(iso) {
  const [y, m, d] = iso.split('-').map(Number);
  const last = new Date(Date.UTC(y, m + 1, 0)).getUTCDate(); // days in the next month
  return new Date(Date.UTC(y, m, Math.min(d, last))).toISOString().slice(0, 10);
}

// The schedule weeks covering [from, to] in order, each with the dates it contributes.
function weeksCovering(team, from, to) {
  const weeks = [];
  for (let cursor = from; cursor <= to; ) {
    const week = resolveWeek(team, cursor);
    weeks.push(week);
    cursor = addDaysISO(week, 7);
  }
  return weeks;
}

// Schedule a whole month: every week from the start date to the day before the same date next
// month, in order (so each week's rest rules see the week before). Days before the start date
// keep their current shifts; locked and finished weeks are skipped.
route('POST', '/api/schedule/generate-month', (ctx) => {
  const team = loadTeam(ctx.body.team);
  requireTeam(ctx, team.id);
  const start = String(ctx.body.start ?? '');
  if (!weekStartOf(start)) fail(400, 'Start date must be a valid date');
  if (start < todayISO()) fail(400, 'The start date can’t be in the past');
  const end = addDaysISO(addMonthISO(start), -1);
  const results = [];
  for (const week of weeksCovering(team, start, end)) {
    const keepBefore = Math.max(0, daysBetween(week, start));
    try {
      generateWeek(team, week, { keepBefore });
      results.push({ week, status: 'generated' });
    } catch (e) {
      if (!e.status) throw e;
      results.push({ week, status: e.status === 423 ? 'locked' : 'error', message: e.message });
    }
  }
  return { start, end, weeks: results };
});

// Month view: every date of a calendar month (YYYY-MM) with each employee's shift, plus a
// summary of each schedule week that touches the month. Read-only; weeks are edited one at a time.
route('GET', '/api/schedule/month', (ctx) => {
  const user = requireUser(ctx);
  const team = loadTeam(ctx.query.team);
  const m = /^(\d{4})-(\d{2})$/.exec(ctx.query.month ?? '');
  if (!m || +m[2] < 1 || +m[2] > 12) fail(400, 'month must be YYYY-MM');
  const monthFirst = `${m[1]}-${m[2]}-01`;
  const monthLast = addDaysISO(addMonthISO(monthFirst), -1);
  // Whole schedule weeks, so the calendar shows complete rows (days outside the month are marked).
  const covering = weeksCovering(team, monthFirst, monthLast);
  const first = covering[0];
  const n = daysBetween(first, addDaysISO(covering.at(-1), 6)) + 1;
  const dates = Array.from({ length: n }, (_, i) => addDaysISO(first, i));
  const rows = new Map();
  const weeks = [];
  const days = [];
  for (const week of covering) {
    const p = schedulePayload(team, week, user);
    const a = p.analysis;
    weeks.push({
      week,
      end: addDaysISO(week, 6),
      status: !p.schedule ? 'none' : p.schedule.locked ? 'locked' : 'draft',
      coverage: p.coverage,
      startTime: p.startTime,
      past: p.past,
      fullCoverage: a ? a.fullCoverage : null,
      uncoveredHours: a ? a.uncoveredHours : null,
      issues: a ? a.issues.length + a.gaps.length : null,
      pending: p.suggestions.filter((x) => x.status === 'pending').length,
    });
    for (const r of p.rows) {
      if (!rows.has(r.id)) rows.set(r.id, { id: r.id, name: r.name, priority: r.priority, active: r.active, shifts: Array(n).fill(undefined) });
      for (let d = 0; d < 7; d++) {
        const i = daysBetween(first, addDaysISO(week, d));
        if (i >= 0 && i < n) rows.get(r.id).shifts[i] = r.scheduled ? r.days[d] : undefined;
      }
    }
    for (let d = 0; d < 7; d++) {
      const i = daysBetween(first, addDaysISO(week, d));
      if (i >= 0 && i < n) days[i] = { date: dates[i], week, day: d, name: p.dayNames[d], inMonth: dates[i] >= monthFirst && dates[i] <= monthLast, priorityDay: !!(team.priority_days >> weekdayOf(dates[i]) & 1) };
    }
  }
  // Removed employees only show if they were on a schedule this month.
  const list = [...rows.values()]
    .filter((r) => r.active || r.shifts.some((s) => s !== undefined))
    .map((r) => ({ ...r, shifts: r.shifts.map((s) => (s === undefined ? '' : s)) })) // '' = no schedule, null = off
    .sort((a, b) => a.priority - b.priority || a.name.localeCompare(b.name));
  return {
    team: publicTeam(team),
    month: `${m[1]}-${m[2]}`,
    days,
    weeks,
    rows: list,
    canManage: canManage(user, team.id),
    myEmployeeId: user.employee_id ?? null,
  };
});

route('PUT', '/api/schedule/cell', (ctx) => {
  const b = ctx.body;
  const team = loadTeam(b.team);
  requireTeam(ctx, team.id);
  const week = resolveWeek(team, b.week);
  const emp = loadEmployee(b.employee_id);
  if (emp.team_id !== team.id) fail(400, 'Employee is not in this team');
  const day = int(b.day, 'day', 0, 6);
  const shift = b.shift_start || null;
  if (shift !== null) hm(shift, 'Shift start');
  assertUnlocked(getSchedule(team.id, week));
  tx(() => {
    const sched = ensureSchedule(team, week);
    if (b.auto) {
      // Hand the cell back to the scheduler (value stays until the next regenerate).
      db.prepare('UPDATE assignments SET pinned = 0 WHERE schedule_id = ? AND employee_id = ? AND day = ?').run(sched.id, emp.id, day);
      return;
    }
    setCell(sched.id, emp.id, day, shift);
    // A direct edit settles any pending suggestion for the same cell.
    db.prepare("UPDATE suggestions SET status = 'withdrawn' WHERE team_id = ? AND week_start = ? AND employee_id = ? AND day = ? AND status = 'pending'").run(team.id, week, emp.id, day);
  });
  return schedulePayload(team, week, ctx.user);
});

// This week's coverage: '247' or 'priority' (everyone works in office time; no 24/7 requirement).
route('PUT', '/api/schedule/coverage', (ctx) => {
  const b = ctx.body;
  const team = loadTeam(b.team);
  requireTeam(ctx, team.id);
  const week = resolveWeek(team, b.week);
  assertUnlocked(getSchedule(team.id, week));
  if (isPastWeek(week)) fail(409, 'This week is over, so its coverage can’t be changed.');
  if (!['247', 'priority'].includes(b.coverage)) fail(400, 'Coverage must be 247 or priority');
  // Matching the team default: drop the override so the week follows future default changes.
  if (b.coverage === team.default_coverage) db.prepare('DELETE FROM week_settings WHERE team_id = ? AND week_start = ?').run(team.id, week);
  else db.prepare("INSERT INTO week_settings (team_id, week_start, coverage) VALUES (?, ?, ?) ON CONFLICT (team_id, week_start) DO UPDATE SET coverage = excluded.coverage").run(team.id, week, b.coverage);
  return schedulePayload(team, week, ctx.user);
});

// Weekly shift preference for one employee (from/to null = any time).
route('PUT', '/api/schedule/pref', (ctx) => {
  const b = ctx.body;
  const team = loadTeam(b.team);
  requireTeam(ctx, team.id);
  const week = resolveWeek(team, b.week);
  const emp = loadEmployee(b.employee_id);
  if (emp.team_id !== team.id) fail(400, 'Employee is not in this team');
  assertUnlocked(getSchedule(team.id, week));
  const cur = weekSettings(weekPrefs(team.id, week), emp.id);
  let from = cur.pref?.from ?? null;
  let to = cur.pref?.to ?? null;
  let adjacent = cur.adjacent_off;
  if ('from' in b || 'to' in b) {
    if (b.from == null && b.to == null) {
      from = to = null;
    } else {
      from = hm(b.from, 'Preferred start from');
      to = hm(b.to, 'Preferred start to');
      if (from === to) fail(400, 'The preferred start window cannot be empty');
    }
  }
  if ('adjacent_off' in b) adjacent = b.adjacent_off ? 1 : 0;
  if (from === null && adjacent === 1) {
    db.prepare('DELETE FROM week_prefs WHERE team_id = ? AND week_start = ? AND employee_id = ?').run(team.id, week, emp.id);
  } else {
    db.prepare(
      `INSERT INTO week_prefs (team_id, week_start, employee_id, start_from, start_to, adjacent_off) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (team_id, week_start, employee_id)
       DO UPDATE SET start_from = excluded.start_from, start_to = excluded.start_to, adjacent_off = excluded.adjacent_off`,
    ).run(team.id, week, emp.id, from, to, adjacent);
  }
  return schedulePayload(team, week, ctx.user);
});

// Replace this week's preferences with the previous week's.
route('POST', '/api/schedule/pref/copy', (ctx) => {
  const team = loadTeam(ctx.body.team);
  requireTeam(ctx, team.id);
  const week = resolveWeek(team, ctx.body.week);
  assertUnlocked(getSchedule(team.id, week));
  const prevWeek = resolveWeek(team, addDaysISO(week, -7));
  let copied = 0;
  tx(() => {
    db.prepare('DELETE FROM week_prefs WHERE team_id = ? AND week_start = ?').run(team.id, week);
    copied = Number(
      db
        .prepare(
          `INSERT INTO week_prefs (team_id, week_start, employee_id, start_from, start_to, adjacent_off)
           SELECT p.team_id, ?, p.employee_id, p.start_from, p.start_to, p.adjacent_off
           FROM week_prefs p JOIN employees e ON e.id = p.employee_id
           WHERE p.team_id = ? AND p.week_start = ? AND e.active = 1`,
        )
        .run(week, team.id, prevWeek).changes,
    );
  });
  return { ...schedulePayload(team, week, ctx.user), copied };
});

route('POST', '/api/schedule/unpin', (ctx) => {
  const team = loadTeam(ctx.body.team);
  requireTeam(ctx, team.id);
  const week = resolveWeek(team, ctx.body.week);
  const sched = getSchedule(team.id, week) ?? fail(400, 'There is no schedule for this week');
  assertUnlocked(sched);
  db.prepare('UPDATE assignments SET pinned = 0 WHERE schedule_id = ?').run(sched.id);
  return schedulePayload(team, week, ctx.user);
});

route('POST', '/api/schedule/lock', (ctx) => {
  const team = loadTeam(ctx.body.team);
  const user = requireTeam(ctx, team.id);
  const week = resolveWeek(team, ctx.body.week);
  const sched = getSchedule(team.id, week) ?? fail(400, 'Generate a schedule for this week before locking it');
  if (ctx.body.locked) {
    db.prepare('UPDATE schedules SET locked = 1, locked_by = ?, locked_at = ? WHERE id = ?').run(user.name, new Date().toISOString(), sched.id);
  } else {
    db.prepare('UPDATE schedules SET locked = 0, locked_by = NULL, locked_at = NULL WHERE id = ?').run(sched.id);
  }
  return schedulePayload(team, week, user);
});

// Suggestions: anyone with a linked employee can suggest changes to their own shifts on an
// unlocked week; the team lead or a super admin approves (applied as a manual change) or rejects.

route('POST', '/api/suggestions', (ctx) => {
  const user = requireUser(ctx);
  const b = ctx.body;
  const team = loadTeam(b.team);
  const week = resolveWeek(team, b.week);
  if (!user.employee_id) fail(403, 'Your account is not linked to an employee, so you cannot suggest changes');
  const emp = loadEmployee(user.employee_id);
  if (emp.team_id !== team.id || !emp.active) fail(403, 'You can only suggest changes to your own shifts');
  const sched = getSchedule(team.id, week) ?? fail(400, 'There is no schedule for this week yet');
  assertUnlocked(sched);
  const day = int(b.day, 'day', 0, 6);
  const shift = b.shift_start || null;
  if (shift !== null) hm(shift, 'Shift start');
  const note = b.note ? str(b.note, 'Note', 1, 300) : null;
  const current = db.prepare('SELECT shift_start FROM assignments WHERE schedule_id = ? AND employee_id = ? AND day = ?').get(sched.id, emp.id, day);
  tx(() => {
    db.prepare("UPDATE suggestions SET status = 'withdrawn' WHERE team_id = ? AND week_start = ? AND employee_id = ? AND day = ? AND status = 'pending'").run(team.id, week, emp.id, day);
    if ((current?.shift_start ?? null) === shift) return; // picking the current value again just withdraws
    db.prepare('INSERT INTO suggestions (team_id, week_start, employee_id, day, shift_start, note, created_by) VALUES (?, ?, ?, ?, ?, ?, ?)').run(team.id, week, emp.id, day, shift, note, user.id);
  });
  return schedulePayload(team, week, user);
});

function loadSuggestion(id) {
  return db.prepare('SELECT * FROM suggestions WHERE id = ?').get(Number(id)) ?? fail(404, 'Suggestion not found');
}

route('DELETE', '/api/suggestions/:id', (ctx) => {
  const user = requireUser(ctx);
  const sg = loadSuggestion(ctx.params.id);
  if (sg.employee_id !== user.employee_id) fail(403, 'You can only withdraw your own suggestions');
  if (sg.status !== 'pending') fail(400, 'This suggestion was already handled');
  db.prepare("UPDATE suggestions SET status = 'withdrawn' WHERE id = ?").run(sg.id);
  return schedulePayload(loadTeam(sg.team_id), sg.week_start, user);
});

route('POST', '/api/suggestions/:id/review', (ctx) => {
  const sg = loadSuggestion(ctx.params.id);
  const team = loadTeam(sg.team_id);
  const user = requireTeam(ctx, team.id);
  if (sg.status !== 'pending') fail(400, 'This suggestion was already handled');
  const sched = getSchedule(team.id, sg.week_start) ?? fail(400, 'There is no schedule for this week');
  assertUnlocked(sched);
  const approve = !!ctx.body.approve;
  tx(() => {
    if (approve) setCell(sched.id, sg.employee_id, sg.day, sg.shift_start);
    db.prepare("UPDATE suggestions SET status = ?, reviewed_by = ?, reviewed_at = datetime('now') WHERE id = ?").run(approve ? 'approved' : 'rejected', user.id, sg.id);
  });
  return schedulePayload(team, sg.week_start, user);
});

// ---------- HTTP plumbing ----------

function send(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...SECURITY_HEADERS });
  res.end(JSON.stringify(data));
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > 100_000) reject(new HttpError(413, 'Request too large'));
      else chunks.push(c);
    });
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve(text ? JSON.parse(text) : {});
      } catch {
        reject(new HttpError(400, 'Invalid JSON'));
      }
    });
    req.on('error', reject);
  });
}

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml' };

async function serveStatic(pathname, res) {
  const file = path.normalize(path.join(PUBLIC, pathname === '/' ? 'index.html' : pathname));
  if (!file.startsWith(PUBLIC + path.sep)) return send(res, 404, { error: 'Not found' });
  try {
    const data = await readFile(file);
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', ...SECURITY_HEADERS });
    res.end(data);
  } catch {
    send(res, 404, { error: 'Not found' });
  }
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    if (!url.pathname.startsWith('/api/')) return await serveStatic(url.pathname, res);
    let params;
    const r = routes.find((x) => x.method === req.method && (params = x.re.exec(url.pathname)));
    if (!r) fail(404, 'Not found');
    let body = {};
    if (req.method !== 'GET') {
      // Requiring JSON blocks cross-site form posts (CSRF) on top of SameSite cookies.
      if (!(req.headers['content-type'] || '').startsWith('application/json')) fail(415, 'Content-Type must be application/json');
      body = (await readJson(req)) ?? {};
    }
    const session = loadSession(req);
    const ctx = { req, res, params: params.groups ?? {}, query: Object.fromEntries(url.searchParams), body, session, user: session?.stage === 'full' ? publicUser(session.row) : null };
    const out = await r.handler(ctx);
    send(res, 200, out ?? { ok: true });
  } catch (err) {
    let status = err.status || 500;
    let message = err.message;
    if (/UNIQUE constraint/.test(err.message)) {
      status = 409;
      message = /users\.username/.test(err.message)
        ? 'That username is already taken'
        : /users\.team_id/.test(err.message)
          ? 'This team already has a lead'
          : 'That name is already in use';
    }
    if (status === 500) {
      console.error(err);
      message = 'Internal server error';
    }
    send(res, status, { error: message });
  }
});

setInterval(() => {
  for (const [key, entry] of rateBuckets) if (entry.reset < Date.now()) rateBuckets.delete(key);
  db.prepare('DELETE FROM auth_sessions WHERE expires < ?').run(Date.now());
  db.prepare('DELETE FROM auth_tokens WHERE expires < ?').run(Date.now() - 30 * 24 * 60 * 60 * 1000);
}, 60 * 60 * 1000).unref();

server.listen(PORT, () => console.log(`Shift scheduler running at http://localhost:${PORT}`));
