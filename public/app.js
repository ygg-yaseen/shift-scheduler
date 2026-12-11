import { qrSvg } from './qr.js';

const $app = document.getElementById('app');
const $nav = document.getElementById('nav');
const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

const pad = (n) => String(n).padStart(2, '0');
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const formData = (form) => Object.fromEntries(new FormData(form));
const $ = (sel) => $app.querySelector(sel);
const $$ = (sel) => [...$app.querySelectorAll(sel)];

function store(key, value) {
  try {
    if (value === undefined) return Number(localStorage.getItem(key)) || null;
    localStorage.setItem(key, String(value));
  } catch {
    return null;
  }
}

// stage: where a half-finished sign-in stands ('mfa' = code needed, 'enroll' = 2FA setup needed).
// twoFactor: whether two-step verification is required for everyone; twoFactorForced: set by the server (REQUIRE_2FA=1).
const state = { me: null, stage: null, needsSetup: false, twoFactor: false, twoFactorForced: false, teamId: store('teamId'), week: null, month: null, view: localStorage.getItem('view') === 'month' ? 'month' : 'week', cfgTeamId: null, backupCodes: null };
const ROLE_LABEL = { super: 'Super admin', lead: 'Team lead', user: 'User' };
const isManager = (me) => me && (me.role === 'super' || me.role === 'lead');

async function api(method, url, body) {
  const opts = { method, headers: {}, credentials: 'same-origin' };
  if (method !== 'GET') {
    opts.headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(body ?? {});
  }
  const res = await fetch(url, opts);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status === 401 && state.me) {
      state.me = null; // session ended (expired, signed out elsewhere or account changed)
      state.stage = null;
      location.hash = '#/login';
    }
    throw new Error(data.error || `Request failed (${res.status})`);
  }
  return data;
}

let toastTimer;
function toast(msg, kind = 'ok') {
  const t = document.getElementById('toast');
  t.textContent = msg;
  t.className = `toast ${kind}`;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), 3500);
}

// Run an async action from a button/form, reporting errors as a toast.
async function act(fn, okMsg) {
  try {
    await fn();
    if (okMsg) toast(okMsg);
    await render();
  } catch (e) {
    toast(e.message, 'err');
  }
}

// Clipboard API needs HTTPS or localhost; fall back to a hidden textarea elsewhere (e.g. http on the LAN).
async function copyText(text) {
  if (navigator.clipboard && window.isSecureContext) return navigator.clipboard.writeText(text);
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.setAttribute('readonly', '');
  ta.style.cssText = 'position:fixed;top:-1000px;opacity:0';
  document.body.appendChild(ta);
  ta.select();
  const ok = document.execCommand('copy');
  ta.remove();
  if (!ok) throw new Error('copy failed');
}

// ---------- dates & shifts ----------

const localISO = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const parseISO = (s) => {
  const [y, m, d] = s.split('-').map(Number);
  return new Date(y, m - 1, d);
};
const addDays = (s, n) => {
  const d = parseISO(s);
  d.setDate(d.getDate() + n);
  return localISO(d);
};
const fmtDate = (s, opts) => parseISO(s).toLocaleDateString(undefined, opts);
const toMin = (hm) => {
  const [h, m] = hm.split(':').map(Number);
  return h * 60 + m;
};
const endOf = (start, hours) => {
  const t = (toMin(start) + Math.round(hours * 60)) % 1440;
  return `${pad(Math.floor(t / 60))}:${pad(t % 60)}`;
};
// Colour shifts by when they start: night, morning, afternoon, evening.
const BANDS = [
  { cls: 'shift-2', label: 'Night', from: 0 },
  { cls: 'shift-0', label: 'Morning', from: 6 },
  { cls: 'shift-1', label: 'Afternoon', from: 12 },
  { cls: 'shift-3', label: 'Evening', from: 18 },
];
const shiftClass = (label) => BANDS[Math.floor(toMin(label) / 360)].cls;
// Weekly shift preference presets: which start times an employee should get that week.
const PREF_PRESETS = [
  { key: 'morning', label: 'Morning', from: '06:00', to: '12:00' },
  { key: 'afternoon', label: 'Afternoon', from: '12:00', to: '18:00' },
  { key: 'evening', label: 'Evening', from: '18:00', to: '00:00' },
  { key: 'night', label: 'Night', from: '00:00', to: '06:00' },
];
const prefPreset = (p) => p && PREF_PRESETS.find((x) => x.from === p.from && x.to === p.to);
const prefLabel = (p) => (!p ? 'Any time' : prefPreset(p)?.label ?? `Starts ${p.from}–${p.to}`);
const startOptions = (step) => {
  const out = [];
  for (let t = 0; t < 1440; t += step) out.push(`${pad(Math.floor(t / 60))}:${pad(t % 60)}`);
  return out;
};
// Office days: bitmask of weekdays, bit 0 = Sunday.
const SHORT_DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const isPrioDay = (team, weekday) => ((team.priority_days ?? 127) >> (((weekday % 7) + 7) % 7)) & 1;
// Weekdays in the team's week order, e.g. [1, 2, ..., 6, 0] for Monday weeks.
const weekOrder = (team) => Array.from({ length: 7 }, (_, i) => (team.week_start_day + i) % 7);
const prioDaysLabel = (team) => {
  const order = weekOrder(team);
  const on = order.map((w) => !!isPrioDay(team, w));
  const count = on.filter(Boolean).length;
  if (count === 7) return 'Every day';
  if (count === 0) return 'No days';
  // Group consecutive days (in week order) into ranges like "Mon–Fri".
  const parts = [];
  for (let i = 0; i < 7; i++) {
    if (!on[i]) continue;
    let j = i;
    while (j + 1 < 7 && on[j + 1]) j++;
    parts.push(j - i >= 2 ? `${SHORT_DAYS[order[i]]}–${SHORT_DAYS[order[j]]}` : order.slice(i, j + 1).map((w) => SHORT_DAYS[w]).join(', '));
    i = j;
  }
  return parts.join(', ');
};

// ---------- routing ----------

const route = () => location.hash.replace(/^#/, '').split('?')[0] || '/';
const PUBLIC_ROUTES = ['/setup', '/login', '/verify', '/enroll'];

function renderNav() {
  const r = route();
  const me = state.me;
  const link = (href, label, path) => `<a href="${href}" class="${r === path ? 'active' : ''}">${label}</a>`;
  if (!me) {
    $nav.innerHTML = state.stage ? '<button class="ghost small" id="logout">Cancel sign-in</button>' : '';
  } else {
    $nav.innerHTML =
      link('#/', 'Dashboard', '/') +
      (isManager(me) ? link('#/config', 'Configuration', '/config') + link('#/users', 'Users', '/users') : '') +
      `<a href="#/account" class="who ${r === '/account' ? 'active' : ''}" title="Your account">${esc(me.name)}<small>${ROLE_LABEL[me.role]}${me.role === 'lead' && me.team_name ? ` · ${esc(me.team_name)}` : ''}</small></a>
       <button class="ghost small" id="logout">Sign out</button>`;
  }
  document.getElementById('logout')?.addEventListener('click', async () => {
    await api('POST', '/api/logout').catch(() => {});
    state.me = null;
    state.stage = null;
    location.hash = '#/login';
    render();
  });
}

let renderSeq = 0;
async function render() {
  const seq = ++renderSeq;
  const r = route();
  // Where someone who isn't fully signed in belongs.
  if (!state.me && !r.startsWith('/invite/')) {
    const want = state.needsSetup && !state.stage ? '/setup' : state.stage === 'mfa' ? '/verify' : state.stage === 'enroll' ? '/enroll' : '/login';
    if (r !== want) return void (location.hash = `#${want}`);
  }
  if (state.me && (PUBLIC_ROUTES.includes(r) || r.startsWith('/invite/'))) {
    if (r !== '/enroll') return void (location.hash = '#/'); // /enroll: turning on 2FA from the Account page
  }
  renderNav();
  try {
    if (r === '/setup') return renderSetup();
    if (r === '/login') return renderLogin();
    if (r === '/verify') return renderVerify();
    if (r === '/enroll') return await renderEnroll(seq);
    if (r.startsWith('/invite/')) return await renderInvite(seq, r.slice('/invite/'.length));
    if (r === '/account') return await renderAccount(seq);
    if (r === '/config' || r === '/users') {
      if (!isManager(state.me)) return void (location.hash = '#/');
      return r === '/config' ? await renderConfig(seq) : await renderUsers(seq);
    }
    await renderDashboard(seq);
  } catch (e) {
    if (seq === renderSeq) $app.innerHTML = `<div class="card notice bad">${esc(e.message)}</div>`;
  }
}

// After password / invite / setup, the server says what comes next.
function goNext(res) {
  if (res.user) {
    state.me = res.user;
    state.stage = null;
    location.hash = '#/';
  } else {
    state.stage = res.next;
    location.hash = res.next === 'mfa' ? '#/verify' : '#/enroll';
  }
}

// ---------- sign-in pages ----------

const lockIcon = '<svg viewBox="0 0 24 24" width="28" height="28" aria-hidden="true"><rect x="4" y="10" width="16" height="11" rx="2.5" fill="none" stroke="currentColor" stroke-width="2"/><path d="M8 10V7a4 4 0 0 1 8 0v3" fill="none" stroke="currentColor" stroke-width="2"/><circle cx="12" cy="15.5" r="1.6" fill="currentColor"/></svg>';

function authCard(title, intro, inner) {
  $app.innerHTML = `
    <div class="card auth">
      <div class="auth-icon">${lockIcon}</div>
      <h1>${title}</h1>
      ${intro ? `<p class="muted">${intro}</p>` : ''}
      ${inner}
    </div>`;
}

const pwFields = (autocomplete = 'new-password') => `
  <label>Password<input name="password" type="password" autocomplete="${autocomplete}" required minlength="8"><small>At least 8 characters</small></label>
  <label>Confirm password<input name="confirm" type="password" autocomplete="${autocomplete}" required minlength="8"></label>`;

function checkPasswords(f) {
  if (f.password !== f.confirm) throw new Error('The passwords don’t match');
}

function renderSetup() {
  if (!state.needsSetup) return void (location.hash = '#/login');
  authCard(
    'Set up the scheduler',
    `Create the first super admin account. Super admins manage all teams and invite everyone else.${state.twoFactor ? ' You’ll set up two-step verification next.' : ''}`,
    `<form id="auth-form" class="stack">
      <label>Your name<input name="name" required maxlength="80" autocomplete="name" autofocus></label>
      <label>Username<input name="username" autocomplete="username" required minlength="3" maxlength="40"></label>
      ${pwFields()}
      <button class="primary">Create account</button>
    </form>`,
  );
  $('#auth-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const f = formData(e.target);
    act(async () => {
      checkPasswords(f);
      const res = await api('POST', '/api/setup', f);
      state.needsSetup = false;
      goNext(res);
    });
  });
}

function renderLogin() {
  authCard(
    'Sign in',
    'Accounts are invite-only. Ask your team lead or admin for an invite link.',
    `<form id="auth-form" class="stack">
      <label>Username<input name="username" autocomplete="username" required autofocus></label>
      <label>Password<input name="password" type="password" autocomplete="current-password" required></label>
      <button class="primary">Continue</button>
      <details class="manual"><summary>Forgot your password?</summary>
        <p class="small muted">Ask your team lead or a super admin to create a <b>password reset link</b> for you (Users page → Reset password).
        A super admin who is locked out can run <code>npm run reset-password -- &lt;username&gt;</code> on the server for a temporary password.</p>
      </details>
    </form>`,
  );
  $('#auth-form').addEventListener('submit', (e) => {
    e.preventDefault();
    act(async () => goNext(await api('POST', '/api/login', formData(e.target))));
  });
}

function renderVerify() {
  authCard(
    'Two-step verification',
    'Enter the 6-digit code from your authenticator app.',
    `<form id="auth-form" class="stack">
      <label>Code<input name="code" class="code-input" inputmode="numeric" autocomplete="one-time-code" required maxlength="12" autofocus placeholder="123 456"></label>
      <button class="primary">Verify</button>
      <p class="muted small">Lost your phone? Enter one of your backup codes instead (like <code>k3f9-2mxq</code>). No backup codes? Ask your admin for a reset link.</p>
    </form>`,
  );
  $('#auth-form').addEventListener('submit', (e) => {
    e.preventDefault();
    act(async () => {
      try {
        const res = await api('POST', '/api/login/verify', formData(e.target));
        goNext(res);
        if (res.usedBackupCode) setTimeout(() => toast('Backup code used. Each code works once; you can make new ones on your Account page.'), 50);
      } catch (err) {
        if (/sign in again/i.test(err.message)) {
          state.stage = null;
          location.hash = '#/login';
        }
        throw err;
      }
    });
  });
}

function backupCodesHtml(codes) {
  return `
    <div class="backup">
      <p><b>Save these backup codes.</b> If you lose your phone, each code lets you sign in once. They won’t be shown again.</p>
      <ol class="codes">${codes.map((c) => `<li><code>${c}</code></li>`).join('')}</ol>
      <div class="row-actions">
        <button type="button" class="ghost" id="copy-codes">Copy codes</button>
        <button type="button" class="ghost" id="dl-codes">Download .txt</button>
      </div>
    </div>`;
}

function wireBackupCodes(codes) {
  const text = `Shift Scheduler backup codes (${state.me?.username ?? ''})\n\n${codes.join('\n')}\n\nEach code can be used once.\n`;
  $('#copy-codes')?.addEventListener('click', () => copyText(text).then(() => toast('Backup codes copied'), () => toast('Could not copy', 'err')));
  $('#dl-codes')?.addEventListener('click', () => {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([text], { type: 'text/plain' }));
    a.download = 'shift-scheduler-backup-codes.txt';
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  });
}

async function renderEnroll(seq) {
  // Step 2 of setup: show the backup codes once 2FA is on.
  if (state.backupCodes) {
    const codes = state.backupCodes;
    authCard('Two-step verification is on', '', `${backupCodesHtml(codes)}<button class="primary wide" id="done">I’ve saved my codes · continue</button>`);
    wireBackupCodes(codes);
    $('#done').addEventListener('click', () => {
      state.backupCodes = null;
      location.hash = state.fromAccount ? '#/account' : '#/';
      state.fromAccount = false;
    });
    return;
  }
  const setup = await api('GET', '/api/2fa/setup');
  if (seq !== renderSeq) return;
  const grouped = setup.secret.match(/.{1,4}/g).join(' ');
  authCard(
    'Set up two-step verification',
    setup.required && !state.me
      ? 'Two-step verification is required for every account.'
      : 'Each sign-in will also ask for a code from your phone, so a stolen password alone can’t get in.',
    `<ol class="steps">
      <li>Install an authenticator app such as Google Authenticator, Microsoft Authenticator or 1Password.</li>
      <li>Scan this QR code with the app.
        <div class="qr">${qrSvg(setup.uri, { label: 'QR code for your authenticator app' })}</div>
        <details class="manual"><summary>Can’t scan? Enter the key manually</summary>
          <p class="small">Account: <b>${esc(setup.username)}</b><br>Key: <code class="secret">${grouped}</code> <button type="button" class="ghost small" id="copy-secret">Copy</button><br><span class="muted">Time-based, 6 digits.</span></p>
        </details>
      </li>
      <li>Enter the 6-digit code the app shows.
        <form id="auth-form" class="stack">
          <input name="code" class="code-input" inputmode="numeric" autocomplete="one-time-code" required maxlength="7" placeholder="123 456" aria-label="6-digit code">
          <button class="primary">Turn on two-step verification</button>
        </form>
      </li>
    </ol>
    ${state.me ? '<p><a href="#/account">Cancel</a></p>' : ''}`,
  );
  $('#copy-secret').addEventListener('click', () => copyText(setup.secret).then(() => toast('Key copied')));
  $('#auth-form').addEventListener('submit', (e) => {
    e.preventDefault();
    act(async () => {
      try {
        const res = await api('POST', '/api/2fa/enable', formData(e.target));
        state.fromAccount = !!state.me;
        state.me = res.user;
        state.stage = null;
        state.backupCodes = res.backupCodes;
      } catch (err) {
        if (/sign in again/i.test(err.message)) {
          state.stage = null;
          location.hash = '#/login';
        }
        throw err;
      }
    });
  });
}

async function renderInvite(seq, token) {
  let info;
  try {
    info = await api('GET', `/api/invite/${encodeURIComponent(token)}`);
  } catch (e) {
    if (seq !== renderSeq) return;
    authCard('Link not valid', esc(e.message), state.me ? '<a href="#/">Go to the dashboard</a>' : '<a href="#/login">Go to sign in</a>');
    return;
  }
  if (seq !== renderSeq) return;
  if (state.me) {
    authCard('You’re already signed in', 'Sign out first to use this link.', '<a href="#/">Go to the dashboard</a>');
    return;
  }
  const reset = info.kind === 'reset';
  const what = reset
    ? `Choose a new password for <b>${esc(info.username)}</b>.${state.twoFactor ? ' You’ll then set up two-step verification again.' : ''}`
    : `Hi ${esc(info.name)}, you’ve been invited as <b>${ROLE_LABEL[info.role]}</b>${info.team_name ? ` of <b>${esc(info.team_name)}</b>` : ''}${info.employee_name ? ` (on the schedule as ${esc(info.employee_name)})` : ''}. Choose a username and password${state.twoFactor ? ', then set up two-step verification' : ''}.`;
  authCard(
    reset ? 'Reset your sign-in' : 'Create your account',
    what,
    `<form id="auth-form" class="stack">
      ${reset ? '' : '<label>Username<input name="username" autocomplete="username" required minlength="3" maxlength="40" autofocus><small>Letters, numbers and . _ @ -</small></label>'}
      ${pwFields()}
      <button class="primary">${reset ? 'Set new password' : 'Create account'}</button>
    </form>`,
  );
  $('#auth-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const f = formData(e.target);
    act(async () => {
      checkPasswords(f);
      goNext(await api('POST', `/api/invite/${encodeURIComponent(token)}`, { username: f.username, password: f.password }));
    });
  });
}

// A link to hand to someone (invite or reset), shown in a dialog with a copy button.
function showLink(title, intro, res) {
  const url = `${location.origin}${location.pathname}${res.link}`;
  const dlg = document.createElement('dialog');
  dlg.className = 'link-dialog';
  dlg.innerHTML = `
    <h2>${title}</h2>
    <p class="muted">${intro}</p>
    <div class="link-box"><input readonly value="${esc(url)}" aria-label="Link"><button class="primary" data-copy>Copy</button></div>
    <p class="muted small">Works once, until ${new Date(res.expires).toLocaleString()}. Send it privately, as anyone with the link can use it.</p>
    <div class="row-actions"><button data-close>Done</button></div>`;
  document.body.appendChild(dlg);
  dlg.querySelector('[data-copy]').addEventListener('click', () => copyText(url).then(() => toast('Link copied'), () => toast('Could not copy', 'err')));
  dlg.querySelector('[data-close]').addEventListener('click', () => dlg.close());
  dlg.addEventListener('close', () => dlg.remove());
  dlg.showModal();
  dlg.querySelector('input').select();
}

// ---------- dashboard ----------

async function renderDashboard(seq) {
  const teams = await api('GET', '/api/teams');
  if (seq !== renderSeq) return;
  if (!teams.length) {
    $app.innerHTML = `<div class="card empty"><h2>No teams yet</h2><p class="muted">An admin can create teams in <a href="#/config">Configuration</a>.</p></div>`;
    return;
  }
  if (!teams.some((t) => t.id === state.teamId)) state.teamId = teams[0].id;
  if (state.view === 'month') return renderMonth(seq, teams);
  state.week ||= localISO(new Date()); // any date; the server returns the start of its week
  const data = await api('GET', `/api/schedule?team=${state.teamId}&week=${state.week}`);
  if (seq !== renderSeq) return;

  const { team, schedule, rows, analysis, canManage, pinnedCount, myEmployeeId, suggestions } = data;
  // Coverage for this week: '247' (round the clock) or 'priority' (everyone in office time only).
  const priorityOnly = data.coverage === 'priority';
  const DAYS = data.dayNames;
  state.week = data.week;
  const locked = !!schedule?.locked;
  const editable = canManage && !locked;
  // Users (and leads viewing another team) can suggest changes to their own row on unlocked weeks.
  const canSuggest = !canManage && !!myEmployeeId && !!schedule && !locked;
  const pending = suggestions.filter((x) => x.status === 'pending');
  const pendingAt = (empId, d) => pending.find((x) => x.employee_id === empId && x.day === d);
  const shiftText = (v) => (v ? `${v}–${endOf(v, team.shift_hours)}` : 'Off');
  const dates = DAYS.map((_, i) => addDays(data.week, i));
  const today = localISO(new Date());
  // Each day runs from the week start time to the same time the next day. A shift starting
  // earlier than that (e.g. 03:00 with a 07:00 start) happens on the next calendar day.
  const startTime = data.startTime || '00:00';
  const T = toMin(startTime);
  const intoDay = (label) => (toMin(label) - T + 1440) % 1440;
  const nextDay = (label) => T > 0 && toMin(label) < T;
  const nd = (label, d) => (label && nextDay(label) ? `<sup class="nd" title="Starts on ${DAYS[(d + 1) % 7]}">+1</sup>` : '');
  const min = team.min_per_slot;

  const statusPill = !schedule
    ? '<span class="pill">Not generated</span>'
    : locked
      ? `<span class="pill locked" title="Locked by ${esc(schedule.locked_by)} on ${new Date(schedule.locked_at).toLocaleString()}">
           <svg viewBox="0 0 24 24" width="13" height="13" aria-hidden="true"><rect x="5" y="11" width="14" height="10" rx="2" fill="currentColor"/><path d="M8 11V8a4 4 0 0 1 8 0v3" stroke="currentColor" stroke-width="2.2" fill="none"/></svg>
           Locked</span>`
      : '<span class="pill draft">Draft</span>';

  const covStat = !analysis
    ? `<div class="stat"><span>Coverage</span><b>—</b><small>No schedule for this week${priorityOnly ? ' · office time only' : ''}</small></div>`
    : analysis.fullCoverage
      ? priorityOnly
        ? `<div class="stat ok"><span>Coverage</span><b>Office time covered</b><small>Every office hour has ${min}+ on duty · no 24/7 this week</small></div>`
        : `<div class="stat ok"><span>Coverage</span><b>24/7 covered</b><small>Every hour has ${min}+ on duty${analysis.carriedOver ? ' (incl. carry-over from last week)' : ''}</small></div>`
      : `<div class="stat bad"><span>Coverage</span><b>${analysis.uncoveredHours}h ${priorityOnly ? 'of office time ' : ''}uncovered</b><small>${analysis.gaps.length} gap${analysis.gaps.length === 1 ? '' : 's'} this week</small></div>`;

  const pw = analysis?.priorityWindow;
  const stats = `
    <div class="stats">
      ${covStat}
      <div class="stat"><span>Office time</span><b>${team.priority_start}–${team.priority_end}</b><small>${prioDaysLabel(team)}${pw ? ` · avg ${pw.avg} on duty · min ${pw.min}` : ''}</small></div>
      <div class="stat"><span>Team</span><b>${rows.filter((r) => r.active).length} employees</b><small>${rows.filter((r) => r.priority === 0 && r.active).length} at priority 0</small></div>
      <div class="stat"><span>Shifts</span><b>${team.shift_hours}h × 5 days</b><small>${BANDS.map((b) => `<span><i class="dot ${b.cls}"></i>${b.label}</span>`).join('')}</small></div>
    </div>`;

  // Weekly shift preference: editable for admins on unlocked weeks, plain text otherwise.
  const prefCell = (r) => {
    const preset = prefPreset(r.pref);
    const custom = !!r.pref && !preset;
    if (editable && r.active) {
      return `<td class="pref-col" data-pref="${r.id}">
        <select name="preset" class="${r.pref ? 'set' : ''}" aria-label="Shift preference for ${esc(r.name)} this week">
          <option value="any" ${r.pref ? '' : 'selected'}>Any time</option>
          ${PREF_PRESETS.map((x) => `<option value="${x.key}" ${preset?.key === x.key ? 'selected' : ''} title="Starts ${x.from}–${x.to}">${x.label}</option>`).join('')}
          ${custom ? `<option value="saved" selected>${r.pref.from}–${r.pref.to}</option>` : ''}
          <option value="custom">${custom ? 'Change…' : 'Custom…'}</option>
        </select>
        <div class="custom-range" hidden>
          <input type="time" name="from" step="900" value="${r.pref?.from ?? '07:00'}" aria-label="Starts from">
          <input type="time" name="to" step="900" value="${r.pref?.to ?? '10:00'}" aria-label="Starts until">
          <button class="small" data-save-pref>Save</button>
        </div>
      </td>`;
    }
    return r.pref
      ? `<td class="pref-col" title="Shifts start ${r.pref.from}–${r.pref.to}"><span class="pref-label">${esc(preset ? preset.label : `${r.pref.from}–${r.pref.to}`)}</span></td>`
      : '<td class="pref-col"><span class="muted">Any time</span></td>';
  };

  const cell = (r, d) => {
    const label = r.days[d];
    const cls = label ? shiftClass(label) : 'off';
    // Manually set cells are pinned: regenerate keeps them and plans everything else around them.
    const pinned = canManage && r.pinned[d];
    const sg = pendingAt(r.id, d);
    const classes = [pinned && 'pinned', sg && 'suggested'].filter(Boolean).join(' ');
    const title = sg ? `${esc(sg.employee_name)} suggests ${shiftText(sg.shift_start)}${sg.note ? ` · “${esc(sg.note)}”` : ''}` : pinned ? 'Set manually: kept when you regenerate' : '';
    const td = `<td class="${classes}" ${title ? `title="${title}"` : ''}>`;
    const sgTag = sg ? `<span class="sg-tag">→ ${sg.shift_start ?? 'Off'}</span>` : '';
    const options = (selected) => {
      const starts = startOptions(team.start_step);
      for (const v of [label, selected]) if (v && !starts.includes(v)) starts.push(v);
      return starts
        .sort((a, b) => intoDay(a) - intoDay(b))
        .map((s) => `<option value="${s}" ${s === selected ? 'selected' : ''}>${s}–${endOf(s, team.shift_hours)}${nextDay(s) ? ' ⁺¹' : ''}</option>`)
        .join('');
    };
    if (editable && r.active) {
      return `${td}<select class="cell ${cls}" data-emp="${r.id}" data-day="${d}" aria-label="${esc(r.name)}, ${DAYS[d]}${pinned ? ' (set manually)' : ''}"${label && nextDay(label) ? ` title="Starts ${DAYS[(d + 1) % 7]} ${label}"` : ''}>
        ${pinned ? '<option value="__auto">↺ Let scheduler decide</option>' : ''}
        <option value="" ${label ? '' : 'selected'}>Off</option>${options(label)}</select>${sgTag}</td>`;
    }
    if (canSuggest && r.id === myEmployeeId) {
      // The select shows the suggested value while a suggestion is pending.
      const shown = sg ? sg.shift_start : label;
      return `${td}<select class="cell suggest ${shown ? shiftClass(shown) : 'off'}" data-suggest-day="${d}" data-current="${label ?? ''}" aria-label="Suggest a change for ${DAYS[d]}${sg ? ' (suggestion pending)' : ''}">
        <option value="" ${shown ? '' : 'selected'}>Off</option>${options(shown)}</select>${sg ? '<span class="sg-tag">pending</span>' : ''}</td>`;
    }
    if (!label) return `${td}<span class="chip off">${r.scheduled ? 'Off' : '—'}</span>${sgTag}</td>`;
    return `${td}<span class="chip ${cls}">${label}${nd(label, d)}<small>–${endOf(label, team.shift_hours)}</small></span>${sgTag}</td>`;
  };

  const body = rows.length
    ? rows
        .map(
          (r) => `<tr class="${r.active ? '' : 'inactive'} ${r.id === myEmployeeId ? 'me' : ''}">
            <th scope="row" class="emp">
              <span class="name">${esc(r.name)}</span>
              ${r.id === myEmployeeId ? '<span class="tag you">You</span>' : ''}
              ${r.active ? '' : '<span class="tag">Removed</span>'}
            </th>
            ${prefCell(r)}
            ${canManage ? `<td class="adj-col"><input type="checkbox" data-adj="${r.id}" ${r.adjacent_off ? 'checked' : ''} ${editable && r.active ? '' : 'disabled'} aria-label="${esc(r.name)}: 2 days off together this week" title="2 days off together this week"></td>` : ''}
            ${DAYS.map((_, d) => cell(r, d)).join('')}
          </tr>`,
        )
        .join('')
    : `<tr><td colspan="${canManage ? 10 : 9}" class="muted center">No employees in this team yet.</td></tr>`;

  const heat = analysis
    ? `<tfoot><tr><th scope="row" class="emp"><span class="name">On duty</span><small class="muted">hourly</small></th><td class="pref-col"></td>${canManage ? '<td class="adj-col"></td>' : ''}
        ${analysis.coverage
          .map(
            (hours, d) => `<td><div class="heat">${hours
              .map((n, h) => {
                // Office-time-only weeks: hours outside office time don't need anyone.
                const needed = !priorityOnly || analysis.priorityHours?.[d][h];
                const lvl = n < min ? (needed ? 'l0' : 'na') : n === min ? 'l1' : n === min + 1 ? 'l2' : 'l3';
                const at = T + h * 60; // hour h of the day starts at the week start time
                const when = `${DAYS[(d + Math.floor(at / 1440)) % 7]} ${pad(Math.floor(at / 60) % 24)}:${pad(at % 60)}`;
                return `<i class="${lvl} ${analysis.priorityHours?.[d][h] ? 'pw' : ''}" title="${when} · ${n} on duty"></i>`;
              })
              .join('')}</div></td>`,
          )
          .join('')}
      </tr></tfoot>`
    : '';

  const problems = analysis
    ? [
        ...analysis.warnings.map((m) => ({ kind: 'warn', m })),
        ...analysis.gaps.map((g) => ({ kind: 'bad', m: `No one on duty ${DAYS[g.day % 7]} ${g.from}–${g.to}` })),
        ...analysis.issues.map((i) => ({ kind: 'warn', m: `<b>${esc(i.name)}</b>: ${esc(i.message)}` })),
      ]
    : [];
  const shown = problems.slice(0, 25);
  const problemsHtml = analysis
    ? `<section class="card">
        <h2>Checks</h2>
        ${
          problems.length
            ? `<ul class="checks">${shown.map((p) => `<li class="${p.kind}">${p.m}</li>`).join('')}</ul>
               ${problems.length > shown.length ? `<p class="muted small">+${problems.length - shown.length} more</p>` : ''}`
            : `<p class="ok-text">All good: ${priorityOnly ? 'office time fully covered, everyone in office time' : 'full 24/7 coverage, 5 shifts per person'}, priority, rest and days-off rules met.</p>`
        }
      </section>`
    : '';

  // Pending suggestions: leads/admins review them; users see the status of their own.
  const sgLine = (x) => {
    const row = rows.find((r) => r.id === x.employee_id);
    const now = row?.days[x.day] ?? null;
    return `<b>${esc(x.employee_name)}</b> · ${DAYS[x.day]} ${fmtDate(dates[x.day], { day: 'numeric', month: 'short' })}: <span class="from">${shiftText(now)}</span> → <b>${shiftText(x.shift_start)}</b>${x.note ? ` <span class="muted">“${esc(x.note)}”</span>` : ''}`;
  };
  let sgPanel = '';
  if (canManage && pending.length) {
    sgPanel = `<section class="card suggestions">
      <h2>Suggested changes <span class="count">${pending.length}</span></h2>
      ${locked ? '<p class="muted small">Unlock the week to approve or reject.</p>' : ''}
      <ul>${pending
        .map(
          (x) => `<li><span>${sgLine(x)}</span>
            <span class="row-actions">${locked ? '' : `<button class="small primary" data-approve="${x.id}">Approve</button><button class="small ghost" data-reject="${x.id}">Reject</button>`}</span></li>`,
        )
        .join('')}</ul>
      ${locked ? '' : '<p class="muted small">Approved changes count as manual changes, so they are kept when you regenerate.</p>'}
    </section>`;
  } else if (!canManage && myEmployeeId && suggestions.length) {
    const status = { pending: 'Waiting for review', approved: 'Approved', rejected: 'Not approved' };
    sgPanel = `<section class="card suggestions">
      <h2>Your suggestions</h2>
      <ul>${suggestions
        .map(
          (x) => `<li class="st-${x.status}"><span>${DAYS[x.day]} ${fmtDate(dates[x.day], { day: 'numeric', month: 'short' })}: <b>${shiftText(x.shift_start)}</b>${x.note ? ` <span class="muted">“${esc(x.note)}”</span>` : ''}</span>
            <span class="row-actions"><span class="pill small st">${status[x.status]}${x.reviewed_by_name ? ` by ${esc(x.reviewed_by_name)}` : ''}</span>
            ${x.status === 'pending' && !locked ? `<button class="small ghost" data-withdraw="${x.id}">Withdraw</button>` : ''}</span></li>`,
        )
        .join('')}</ul>
    </section>`;
  }
  const suggestHint = canSuggest
    ? '<p class="muted small suggest-hint">Need a different shift? Pick a new time in your row (<b>You</b>) to suggest it. Your team lead will approve or reject it.</p>'
    : '';

  const emptyHint =
    !schedule && rows.length
      ? `<div class="card notice">${canManage ? 'No schedule for this week yet. Use <b>Generate schedule</b> to create one.' : 'The schedule for this week hasn’t been published yet.'}</div>`
      : '';

  $app.innerHTML = `
    <div class="toolbar">
      ${viewToggle()}
      <label class="field-inline">Team
        <select id="team">${teams.map((t) => `<option value="${t.id}" ${t.id === team.id ? 'selected' : ''}>${esc(t.name)}</option>`).join('')}</select>
      </label>
      <div class="weeknav">
        <button id="prev" class="icon" aria-label="Previous week">‹</button>
        <span class="week">${fmtDate(state.week, { day: 'numeric', month: 'short' })} – ${fmtDate(dates[6], { day: 'numeric', month: 'short', year: 'numeric' })}</span>
        <button id="next" class="icon" aria-label="Next week">›</button>
        <button id="thisweek" class="ghost small">This week</button>
      </div>
      ${T ? `<span class="muted small" title="Each day runs from ${startTime} to ${startTime} the next day. Shifts marked +1 start on the next calendar day.">Days start ${startTime}</span>` : ''}
      ${statusPill}
      ${
        canManage && !locked && !data.past
          ? `<label class="field-inline coverage-pick" title="24/7: round-the-clock coverage. Office time only: everyone works during office time (${team.priority_start}–${team.priority_end}) on office days (${prioDaysLabel(team)}); other days and nights aren't staffed.">Coverage
              <select id="coverage">${[['247', '24/7'], ['priority', 'Office time only']].map(([v, l]) => `<option value="${v}" ${data.coverage === v ? 'selected' : ''}>${l}${team.default_coverage === v ? ' (team default)' : ''}</option>`).join('')}</select></label>`
          : priorityOnly
            ? `<span class="pill" title="Everyone works during office time; no 24/7 coverage this week">Office time only</span>`
            : ''
      }
      <div class="spacer"></div>
      ${rows.length ? '<button id="copy" class="ghost" title="Copy names and shift times; paste into Excel or Google Sheets">Copy for Excel</button>' : ''}
      ${
        canManage
          ? `<button id="gen" ${locked ? 'disabled title="Unlock the week to regenerate"' : data.past ? 'disabled title="This week is over. You can still change single shifts."' : ''}>${schedule ? 'Regenerate' : 'Generate schedule'}</button>
             ${pinnedCount && !locked ? `<button id="unpin" class="ghost" title="Let the scheduler decide all cells again">Clear ${pinnedCount} manual change${pinnedCount === 1 ? '' : 's'}</button>` : ''}
             ${schedule ? `<button id="lock" class="${locked ? '' : 'primary'}">${locked ? 'Unlock week' : 'Lock week'}</button>` : ''}`
          : ''
      }
    </div>
    ${locked ? `<p class="lock-note muted small">Locked by ${esc(schedule.locked_by)} on ${new Date(schedule.locked_at).toLocaleString()}. Locked weeks can’t be regenerated or edited.</p>` : ''}
    ${stats}
    ${emptyHint}
    ${suggestHint}
    <div class="dash-body ${sgPanel || problemsHtml ? 'has-side' : ''}">
    <section class="card flush dash-main">
      <div class="table-wrap">
        <table class="grid">
          <thead><tr><th scope="col" class="emp">Employee</th>
            <th scope="col" class="pref-col">Preference
              ${canManage && !locked && rows.some((r) => r.active) ? '<button id="copy-prefs" class="ghost small" title="Copy last week’s preferences and days-off settings to this week">Copy last week</button>' : ''}</th>
            ${canManage ? '<th scope="col" class="adj-col" title="The 2 days off this week must be consecutive">2 off<br>together</th>' : ''}
            ${dates.map((iso, i) => `<th scope="col" class="${iso === today ? 'today' : ''}">${DAYS[i]}<small>${fmtDate(iso, { day: 'numeric', month: 'short' })}</small></th>`).join('')}
          </tr></thead>
          <tbody>${body}</tbody>
          ${heat}
        </table>
      </div>
      ${
        analysis
          ? `<div class="legend"><span><i class="l0"></i>below minimum</span><span><i class="l1"></i>minimum</span><span><i class="l2"></i>+1</span><span><i class="l3"></i>+2 or more</span>${priorityOnly ? '<span><i class="na"></i>not needed this week</span>' : ''}<span><i class="pw-key"></i>office time</span>${canManage ? '<span><i class="pin-key"></i>set manually (kept on regenerate)</span>' : ''}</div>`
          : ''
      }
    </section>
    ${sgPanel || problemsHtml ? `<aside class="dash-side">${sgPanel}${problemsHtml}</aside>` : ''}
    </div>`;

  wireDashboardCommon(team, { month: dates[3].slice(0, 7), suggestStart: state.week });
  $('#prev').addEventListener('click', () => ((state.week = addDays(state.week, -7)), render()));
  $('#next').addEventListener('click', () => ((state.week = addDays(state.week, 7)), render()));
  $('#thisweek').addEventListener('click', () => ((state.week = localISO(new Date())), render()));
  $('#gen')?.addEventListener('click', (e) => {
    const msg = pinnedCount
      ? `Regenerate this week? Your ${pinnedCount} manual change${pinnedCount === 1 ? '' : 's'} will be kept and the other shifts rearranged around them.`
      : 'Regenerate this week? All shifts will be re-planned.';
    if (schedule && !confirm(msg)) return;
    e.target.disabled = true;
    e.target.textContent = 'Generating…';
    act(() => api('POST', '/api/schedule/generate', { team: team.id, week: state.week }), 'Schedule generated');
  });
  $('#coverage')?.addEventListener('change', (e) => {
    const value = e.target.value;
    const label = value === 'priority' ? 'office time only' : '24/7 coverage';
    act(async () => {
      await api('PUT', '/api/schedule/coverage', { team: team.id, week: state.week, coverage: value });
      if (schedule && confirm(`This week is now ${label}. Regenerate the schedule to match?${pinnedCount ? ` Your ${pinnedCount} manual change${pinnedCount === 1 ? '' : 's'} will be kept.` : ''}`)) {
        await api('POST', '/api/schedule/generate', { team: team.id, week: state.week });
        toast(`Regenerated for ${label}`);
      } else toast(`This week is set to ${label}${schedule ? '' : ' · generate the schedule when ready'}`);
    });
  });
  $('#lock')?.addEventListener('click', () =>
    act(() => api('POST', '/api/schedule/lock', { team: team.id, week: state.week, locked: !locked }), locked ? 'Week unlocked' : 'Week locked'),
  );
  $('#copy')?.addEventListener('click', async () => {
    // Tab-separated rows paste straight into spreadsheet cells. The weekday prefix in headers and the
    // "start-end" form of shifts keep Excel from converting them to dates/times.
    const clean = (v) => String(v).replace(/[\t\r\n]+/g, ' ');
    const header = ['Employee', ...dates.map((iso, i) => `${DAYS[i]} ${fmtDate(iso, { day: 'numeric', month: 'short', year: 'numeric' })}`)];
    const lines = rows
      .filter((r) => r.active || r.scheduled)
      .map((r) => [clean(r.name), ...r.days.map((l) => (l ? `${l}-${endOf(l, team.shift_hours)}` : r.scheduled ? 'Off' : ''))]);
    const tsv = [header, ...lines].map((cols) => cols.join('\t')).join('\r\n');
    try {
      await copyText(tsv);
      toast(`Copied ${lines.length} employees · paste into Excel`);
    } catch {
      toast('Could not copy to the clipboard', 'err');
    }
  });
  const savePref = (empId, from, to) =>
    act(
      () => api('PUT', '/api/schedule/pref', { team: team.id, week: state.week, employee_id: empId, from, to }),
      schedule ? 'Preference saved · Regenerate to apply' : 'Preference saved',
    );
  $$('td[data-pref]').forEach((tr) => {
    const empId = Number(tr.dataset.pref);
    const range = tr.querySelector('.custom-range');
    tr.querySelector('select[name="preset"]').addEventListener('change', (e) => {
      const v = e.target.value;
      if (v === 'custom') return void (range.hidden = false);
      if (v === 'saved') return void (range.hidden = true);
      range.hidden = true;
      const p = PREF_PRESETS.find((x) => x.key === v);
      savePref(empId, p?.from ?? null, p?.to ?? null);
    });
    tr.querySelector('[data-save-pref]')?.addEventListener('click', () =>
      savePref(empId, tr.querySelector('[name="from"]').value, tr.querySelector('[name="to"]').value),
    );
  });
  $$('input[data-adj]').forEach((box) =>
    box.addEventListener('change', () =>
      act(
        () => api('PUT', '/api/schedule/pref', { team: team.id, week: state.week, employee_id: Number(box.dataset.adj), adjacent_off: box.checked }),
        schedule ? 'Saved · Regenerate to apply' : 'Saved',
      ),
    ),
  );
  $('#copy-prefs')?.addEventListener('click', () =>
    act(async () => {
      const res = await api('POST', '/api/schedule/pref/copy', { team: team.id, week: state.week });
      toast(res.copied ? `Copied ${res.copied} preference${res.copied === 1 ? '' : 's'} from last week` : 'Last week had no preferences; this week is now all “Any time”');
    }),
  );
  $('#unpin')?.addEventListener('click', () => {
    if (!confirm('Clear all manual changes for this week? The current shifts stay until you regenerate.')) return;
    act(() => api('POST', '/api/schedule/unpin', { team: team.id, week: state.week }), 'Manual changes cleared');
  });
  $$('[data-approve], [data-reject]').forEach((b) =>
    b.addEventListener('click', () => {
      const approve = 'approve' in b.dataset;
      act(() => api('POST', `/api/suggestions/${b.dataset.approve ?? b.dataset.reject}/review`, { approve }), approve ? 'Approved · applied as a manual change' : 'Suggestion rejected');
    }),
  );
  $$('[data-withdraw]').forEach((b) => b.addEventListener('click', () => act(() => api('DELETE', `/api/suggestions/${b.dataset.withdraw}`), 'Suggestion withdrawn')));
  $$('select[data-suggest-day]').forEach((sel) =>
    sel.addEventListener('change', () => {
      const day = Number(sel.dataset.suggestDay);
      const value = sel.value || null;
      const backToCurrent = (sel.dataset.current || null) === value;
      let note = null;
      if (!backToCurrent) {
        note = prompt(`Suggest ${shiftText(value)} on ${DAYS[day]}. Add a note for your team lead (optional):`, '');
        if (note === null) return void render(); // cancelled
      }
      act(
        () => api('POST', '/api/suggestions', { team: team.id, week: state.week, day, shift_start: value, note: note?.trim() || null }),
        backToCurrent ? 'Suggestion withdrawn' : 'Suggestion sent to your team lead',
      );
    }),
  );
  $$('select.cell:not(.suggest)').forEach((sel) =>
    sel.addEventListener('change', () => {
      const cellRef = { team: team.id, week: state.week, employee_id: Number(sel.dataset.emp), day: Number(sel.dataset.day) };
      act(() =>
        sel.value === '__auto'
          ? api('PUT', '/api/schedule/cell', { ...cellRef, auto: true })
          : api('PUT', '/api/schedule/cell', { ...cellRef, shift_start: sel.value || null }),
      );
    }),
  );
}

// ---------- month view and month scheduling (shared with the week view) ----------

const viewToggle = () => `
  <div class="seg" role="group" aria-label="View">
    <button type="button" data-view="week" class="${state.view === 'week' ? 'on' : ''}" aria-pressed="${state.view === 'week'}">Week</button>
    <button type="button" data-view="month" class="${state.view === 'month' ? 'on' : ''}" aria-pressed="${state.view === 'month'}">Month</button>
  </div>`;

const monthLabel = (ym) => parseISO(`${ym}-01`).toLocaleDateString(undefined, { month: 'long', year: 'numeric' });
const addMonths = (ym, n) => {
  const [y, m] = ym.split('-').map(Number);
  const d = new Date(y, m - 1 + n, 1);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}`;
};
// One calendar month after a date, minus a day: the last day a month schedule from `iso` covers.
const monthEnd = (iso) => {
  const d = parseISO(iso);
  const last = new Date(d.getFullYear(), d.getMonth() + 2, 0).getDate();
  return addDays(localISO(new Date(d.getFullYear(), d.getMonth() + 1, Math.min(d.getDate(), last))), -1);
};

// Team picker, Week/Month toggle and "Schedule a month" button. `month` is the month the other
// view should open on; `suggestStart` the default start date for scheduling a month.
function wireDashboardCommon(team, { month, suggestStart }) {
  $('#team').addEventListener('change', (e) => {
    state.teamId = Number(e.target.value);
    store('teamId', state.teamId);
    render();
  });
  $$('[data-view]').forEach((b) =>
    b.addEventListener('click', () => {
      if (b.dataset.view === state.view) return;
      state.view = b.dataset.view;
      localStorage.setItem('view', state.view);
      if (state.view === 'month') state.month = month;
      else if (state.week?.slice(0, 7) !== month) state.week = `${month}-01`;
      render();
    }),
  );
  $('#gen-month')?.addEventListener('click', () => scheduleMonthDialog(team, suggestStart));
}

function scheduleMonthDialog(team, suggested) {
  const today = localISO(new Date());
  const start = suggested && suggested > today ? suggested : today;
  const dlg = document.createElement('dialog');
  dlg.className = 'link-dialog';
  dlg.innerHTML = `
    <form method="dialog">
      <h2>Schedule a month · ${esc(team.name)}</h2>
      <p class="muted">Generates every week from the start date to the same date next month, in order, so rest rules carry from one week into the next.</p>
      <label>Start date <input type="date" name="start" required min="${today}" value="${start}"></label>
      <p class="muted small" data-range></p>
      <ul class="muted small month-rules">
        <li>Schedules are planned in whole weeks (${WEEKDAYS[team.week_start_day]} to ${WEEKDAYS[(team.week_start_day + 6) % 7]}). If the start date is mid-week, the days before it keep their current shifts.</li>
        <li>Manual changes are kept. Locked weeks are skipped.</li>
        <li>Each week uses its own coverage (24/7 or office time only) and preferences.</li>
      </ul>
      <div class="row-actions"><button type="button" data-close class="ghost">Cancel</button><button class="primary" data-go>Generate month</button></div>
    </form>`;
  document.body.appendChild(dlg);
  const input = dlg.querySelector('[name="start"]');
  const showRange = () => {
    const v = input.value;
    dlg.querySelector('[data-range]').textContent = v
      ? `Covers ${fmtDate(v, { weekday: 'short', day: 'numeric', month: 'short' })} – ${fmtDate(monthEnd(v), { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' })}.`
      : '';
  };
  input.addEventListener('input', showRange);
  showRange();
  dlg.querySelector('[data-close]').addEventListener('click', () => dlg.close());
  dlg.addEventListener('close', () => dlg.remove());
  dlg.querySelector('form').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!input.value) return;
    const go = dlg.querySelector('[data-go]');
    go.disabled = true;
    go.textContent = 'Generating…';
    try {
      const res = await api('POST', '/api/schedule/generate-month', { team: team.id, start: input.value });
      dlg.close();
      const done = res.weeks.filter((w) => w.status === 'generated').length;
      const skipped = res.weeks.filter((w) => w.status !== 'generated');
      state.view = 'month';
      localStorage.setItem('view', 'month');
      state.month = res.start.slice(0, 7);
      await render();
      if (skipped.length) {
        const why = skipped.map((w) => `${fmtDate(w.week, { day: 'numeric', month: 'short' })}: ${w.status === 'locked' ? 'locked' : w.message}`).join('\n');
        toast(`Generated ${done} of ${res.weeks.length} weeks`, 'err');
        alert(`Generated ${done} of ${res.weeks.length} weeks. Not generated:\n\n${why}`);
      } else toast(`Generated ${done} weeks · ${fmtDate(res.start, { day: 'numeric', month: 'short' })} – ${fmtDate(res.end, { day: 'numeric', month: 'short' })}`);
    } catch (err) {
      go.disabled = false;
      go.textContent = 'Generate month';
      toast(err.message, 'err');
    }
  });
  dlg.showModal();
}

async function renderMonth(seq, teams) {
  state.month ||= localISO(new Date()).slice(0, 7);
  const data = await api('GET', `/api/schedule/month?team=${state.teamId}&month=${state.month}`);
  if (seq !== renderSeq) return;
  const { team, days, weeks, rows, canManage, myEmployeeId } = data;
  const today = localISO(new Date());
  const thisMonth = today.slice(0, 7);
  const weekOf = Object.fromEntries(weeks.map((w) => [w.week, w]));
  const statusText = { none: 'Not generated', draft: 'Draft', locked: 'Locked' };
  const short = (iso) => fmtDate(iso, { day: 'numeric', month: 'short' });

  // One calendar row per schedule week (team week order), one cell per day listing who works when.
  const dayCell = (d, i) => {
    const wkT = toMin(weekOf[d.week].startTime || '00:00');
    const working = rows
      .filter((r) => r.shifts[i])
      .map((r) => ({ r, v: r.shifts[i], key: (toMin(r.shifts[i]) - wkT + 1440) % 1440 }))
      .sort((x, y) => x.key - y.key || x.r.name.localeCompare(y.r.name));
    const off = rows.filter((r) => r.shifts[i] === null);
    const notGenerated = rows.length && rows.every((r) => r.shifts[i] === '');
    const cls = ['cal-day', !d.inMonth && 'out', d.date === today && 'today', !d.priorityDay && 'nonoffice'].filter(Boolean).join(' ');
    return `<td class="${cls}">
      <div class="cal-date"><b>${Number(d.date.slice(8))}</b>${d.inMonth ? '' : `<span>${fmtDate(d.date, { month: 'short' })}</span>`}${working.length ? `<span class="cal-n" title="${working.length} working">${working.length}</span>` : ''}</div>
      ${
        notGenerated
          ? '<div class="cal-empty">—</div>'
          : `<ul class="cal-list">${working
              .map(({ r, v }) => {
                const nd = wkT > 0 && toMin(v) < wkT;
                return `<li class="${r.id === myEmployeeId ? 'me' : ''}" title="${esc(r.name)} · ${v}–${endOf(v, team.shift_hours)}${nd ? ' (next calendar day)' : ''}"><span class="t ${shiftClass(v)}">${v}${nd ? '<sup>+1</sup>' : ''}</span><span class="n">${esc(r.name)}</span></li>`;
              })
              .join('')}</ul>
             ${off.length ? `<div class="cal-off" title="Off: ${esc(off.map((r) => r.name).join(', '))}">Off: ${off.map((r) => `<span class="${r.id === myEmployeeId ? 'me' : ''}">${esc(r.name)}</span>`).join(', ')}</div>` : ''}`
      }
    </td>`;
  };
  const weekHead = (w) => {
    const cov = w.status === 'none' ? '' : w.fullCoverage ? `<span class="ok-text">✓ ${w.coverage === 'priority' ? 'Office time' : '24/7'}</span>` : `<span class="bad-text">${w.uncoveredHours}h uncovered</span>`;
    return `<th scope="row" class="cal-week">
      <button type="button" class="linkish" data-week="${w.week}">${short(w.week)} – ${short(w.end)}</button>
      <span class="pill small ${w.status === 'none' ? '' : w.status}">${statusText[w.status]}</span>
      ${cov ? `<small>${cov}</small>` : ''}
      ${w.pending ? `<small class="sg-count">${w.pending} suggestion${w.pending === 1 ? '' : 's'}</small>` : ''}
      <button type="button" class="ghost small" data-week="${w.week}">Open week ›</button>
    </th>`;
  };
  const calRows = weeks
    .map((w) => {
      const idx = days.map((d, i) => (d.week === w.week ? i : -1)).filter((i) => i >= 0);
      return `<tr>${weekHead(w)}${idx.map((i) => dayCell(days[i], i)).join('')}</tr>`;
    })
    .join('');
  const headNames = days.slice(0, 7).map((d) => WEEKDAYS[SHORT_DAYS.indexOf(d.name)]);

  const generated = weeks.filter((w) => w.status !== 'none').length;
  const gaps = weeks.filter((w) => w.status !== 'none' && !w.fullCoverage);
  const locked = weeks.filter((w) => w.status === 'locked').length;
  const monthIdx = days.map((d, i) => (d.inMonth ? i : -1)).filter((i) => i >= 0);
  const mine = myEmployeeId && rows.find((r) => r.id === myEmployeeId);

  $app.innerHTML = `
    <div class="toolbar">
      ${viewToggle()}
      <label class="field-inline">Team
        <select id="team">${teams.map((t) => `<option value="${t.id}" ${t.id === team.id ? 'selected' : ''}>${esc(t.name)}</option>`).join('')}</select>
      </label>
      <div class="weeknav">
        <button id="prev" class="icon" aria-label="Previous month">‹</button>
        <span class="week">${monthLabel(data.month)}</span>
        <button id="next" class="icon" aria-label="Next month">›</button>
        <button id="thismonth" class="ghost small">This month</button>
      </div>
      <div class="spacer"></div>
      ${rows.length ? '<button id="copy" class="ghost" title="Copy the month; paste into Excel or Google Sheets">Copy for Excel</button>' : ''}
      ${canManage ? '<button id="gen-month" class="primary">Schedule a month</button>' : ''}
    </div>
    <div class="stats">
      <div class="stat ${generated === weeks.length ? 'ok' : ''}"><span>Weeks</span><b>${generated} of ${weeks.length} generated</b><small>${locked} locked · weeks start ${WEEKDAYS[team.week_start_day]}</small></div>
      <div class="stat ${generated && !gaps.length ? 'ok' : gaps.length ? 'bad' : ''}"><span>Coverage</span><b>${!generated ? '—' : gaps.length ? `${gaps.length} week${gaps.length === 1 ? '' : 's'} with gaps` : 'All covered'}</b><small>${gaps.length ? 'Open a week to see where' : 'Every generated week meets its coverage'}</small></div>
      <div class="stat"><span>Office time</span><b>${team.priority_start}–${team.priority_end}</b><small>${prioDaysLabel(team)}</small></div>
      ${
        mine
          ? `<div class="stat"><span>Your shifts</span><b>${monthIdx.filter((i) => mine.shifts[i]).length} this month</b><small>${monthLabel(data.month)}</small></div>`
          : `<div class="stat"><span>Shifts</span><b>${team.shift_hours}h × 5 days</b><small>${BANDS.map((b) => `<span><i class="dot ${b.cls}"></i>${b.label}</span>`).join('')}</small></div>`
      }
    </div>
    ${!generated && rows.length ? `<div class="card notice">${canManage ? 'Nothing scheduled this month yet. Use <b>Schedule a month</b> to generate every week from a start date.' : 'The schedule for this month hasn’t been published yet.'}</div>` : ''}
    <section class="card flush">
      <div class="table-wrap">
        <table class="cal">
          <thead><tr><th class="cal-week" scope="col">Week</th>${headNames.map((n) => `<th scope="col">${n}</th>`).join('')}</tr></thead>
          <tbody>${calRows}</tbody>
        </table>
      </div>
      <div class="legend">${BANDS.map((b) => `<span><i class="dot ${b.cls}"></i>${b.label}</span>`).join('')}<span>Times are shift starts (${team.shift_hours}h shifts)</span>${weeks.some((w) => toMin(w.startTime || '00:00') > 0) ? '<span><sup>+1</sup> starts the next calendar day</span>' : ''}<span>Open a week to edit or lock it</span></div>
    </section>`;

  wireDashboardCommon(team, { month: data.month, suggestStart: data.month === thisMonth ? today : `${data.month}-01` });
  $('#prev').addEventListener('click', () => ((state.month = addMonths(state.month, -1)), render()));
  $('#next').addEventListener('click', () => ((state.month = addMonths(state.month, 1)), render()));
  $('#thismonth').addEventListener('click', () => ((state.month = thisMonth), render()));
  $$('[data-week]').forEach((b) =>
    b.addEventListener('click', () => {
      state.view = 'week';
      localStorage.setItem('view', 'week');
      state.week = b.dataset.week;
      render();
    }),
  );
  $('#copy')?.addEventListener('click', async () => {
    // Employees down, dates of this month across, like the week copy.
    const clean = (v) => String(v).replace(/[\t\r\n]+/g, ' ');
    const header = ['Employee', ...monthIdx.map((i) => `${days[i].name} ${fmtDate(days[i].date, { day: 'numeric', month: 'short', year: 'numeric' })}`)];
    const lines = rows.map((r) => [clean(r.name), ...monthIdx.map((i) => { const v = r.shifts[i]; return v ? `${v}-${endOf(v, team.shift_hours)}` : v === null ? 'Off' : ''; })]);
    try {
      await copyText([header, ...lines].map((c) => c.join('\t')).join('\r\n'));
      toast(`Copied ${monthLabel(data.month)} · paste into Excel`);
    } catch {
      toast('Could not copy to the clipboard', 'err');
    }
  });
}

// ---------- configuration ----------

async function renderConfig(seq) {
  const me = state.me;
  const isSuper = me.role === 'super';
  const teams = await api('GET', '/api/teams');
  const mine = isSuper ? teams : teams.filter((t) => t.id === me.team_id);
  if (!mine.some((t) => t.id === state.cfgTeamId)) state.cfgTeamId = mine[0]?.id ?? null;
  const team = mine.find((t) => t.id === state.cfgTeamId);
  const emps = team ? await api('GET', `/api/teams/${team.id}/employees`) : [];
  if (seq !== renderSeq) return;
  const active = emps.filter((e) => e.active);

  const teamsCard = isSuper
    ? `<section class="card">
        <h2>Teams</h2>
        ${
          teams.length
            ? `<div class="table-wrap"><table class="list">
                <thead><tr><th>Team</th><th>Team lead</th><th>Employees</th><th></th></tr></thead>
                <tbody>${teams
                  .map(
                    (t) => `<tr>
                      <td><b>${esc(t.name)}</b></td>
                      <td>${t.lead_name ? esc(t.lead_name) : '<span class="muted">No lead · invite one on the <a href="#/users">Users</a> page</span>'}</td>
                      <td>${t.employee_count}</td>
                      <td class="right"><button class="ghost small" data-edit-team="${t.id}">Configure</button> <button class="danger small" data-del-team="${t.id}" data-name="${esc(t.name)}">Delete</button></td>
                    </tr>`,
                  )
                  .join('')}</tbody></table></div>`
            : '<p class="muted">No teams yet. Add your first team below.</p>'
        }
        <form id="add-team" class="inline">
          <input name="name" placeholder="New team name" required maxlength="60" aria-label="New team name">
          <button class="primary">Add team</button>
        </form>
      </section>`
    : '';

  const settingsCard = team
    ? `<section class="card">
        <div class="card-head">
          <h2>${esc(team.name)} · settings</h2>
          ${isSuper && mine.length > 1 ? `<select id="cfg-team" aria-label="Team to configure">${mine.map((t) => `<option value="${t.id}" ${t.id === team.id ? 'selected' : ''}>${esc(t.name)}</option>`).join('')}</select>` : ''}
        </div>
        <form id="team-form" class="grid-form">
          <label>Team name<input name="name" value="${esc(team.name)}" ${isSuper ? '' : 'disabled'} maxlength="60"></label>
          <label>Office time starts<input type="time" step="900" name="priority_start" value="${team.priority_start}" required></label>
          <label>Office time ends<input type="time" step="900" name="priority_end" value="${team.priority_end}" required></label>
          <fieldset class="days-pick">
            <legend>Office days</legend>
            <div>${weekOrder(team).map((w) => `<label class="day-chk"><input type="checkbox" name="prio_day_${w}" ${isPrioDay(team, w) ? 'checked' : ''}><span>${SHORT_DAYS[w]}</span></label>`).join('')}</div>
            <small>Priority 0 rules apply on these days only</small>
          </fieldset>
          <label>Shift start times
            <select name="start_step">${[60, 30, 15].map((v) => `<option value="${v}" ${v === team.start_step ? 'selected' : ''}>Any time, every ${v} min</option>`).join('')}</select>
            <small>Starts can differ per person and per day</small></label>
          <label>Minimum rest between shifts (hours)<input type="number" name="min_rest_hours" min="0" max="${24 - team.shift_hours}" step="0.25" value="${team.min_rest_hours}" required></label>
          <label>Shift length (hours)<input type="number" name="shift_hours" min="4" max="16" step="0.25" value="${team.shift_hours}" required></label>
          <label>Week starts on
            <select name="week_start_day">${WEEKDAYS.map((n, i) => `<option value="${i}" ${i === team.week_start_day ? 'selected' : ''}>${n}</option>`).join('')}</select>
            <small>Changing it clears unlocked drafts for this and future weeks</small></label>
          <label>Week starts at<input type="time" step="900" name="week_start_time" value="${team.week_start_time}" required>
            <small>Each day runs from this time to the same time the next day</small></label>
          <label>Coverage
            <select name="default_coverage">
              <option value="247" ${team.default_coverage === 'priority' ? '' : 'selected'}>24/7, every day</option>
              <option value="priority" ${team.default_coverage === 'priority' ? 'selected' : ''}>Office time on office days only</option>
            </select>
            <small>Default for every week. Single weeks can be changed on the Dashboard.</small></label>
          <label>Minimum staff on duty<input type="number" name="min_per_slot" min="1" max="20" value="${team.min_per_slot}" required><small>At every hour, 24/7</small></label>
          <div class="form-actions"><button class="primary">Save settings</button></div>
        </form>
      </section>`
    : `<section class="card"><p class="muted">${isSuper ? 'Create a team to start configuring.' : 'Your team could not be found.'}</p></section>`;

  const empCard = team
    ? `<section class="card">
        <h2>Employees <span class="muted">(${active.length} active)</span></h2>
        <p class="muted small">
          <b>Priority 0</b>: must spend most of each shift inside office time (${team.priority_start}–${team.priority_end}, ${prioDaysLabel(team).replace(/^Every day$/, "every day")}).
          <b>Priority 1–9</b>: not required to be in office time; lower numbers are preferred for it when coverage allows.
          Everyone works ${team.shift_hours}h × 5 days with 2 days off. Whether the 2 days off must be together is set per week on the Dashboard.
        </p>
        <form id="add-emp" class="inline">
          <input name="name" placeholder="Employee name" required maxlength="80" aria-label="Employee name">
          <label class="mini">Priority <input type="number" name="priority" min="0" max="9" value="1" required></label>
          <button class="primary">Add employee</button>
        </form>
        ${
          emps.length
            ? `<div class="table-wrap"><table class="list emps">
                <thead><tr><th>Name</th><th>Priority</th><th>Status</th><th>Account</th><th></th></tr></thead>
                <tbody>${emps
                  .map(
                    (e) => `<tr data-id="${e.id}" class="${e.active ? '' : 'inactive'}">
                      <td><input name="name" value="${esc(e.name)}" maxlength="80" aria-label="Name"></td>
                      <td><input type="number" name="priority" min="0" max="9" value="${e.priority}" class="narrow" aria-label="Priority"></td>
                      <td>${e.active ? 'Active' : '<span class="muted">Removed</span>'}</td>
                      <td>${
                        e.account
                          ? `${esc(e.account)}${e.account_role !== 'user' ? ` <span class="pill small">${ROLE_LABEL[e.account_role]}</span>` : ''}`
                          : e.invited
                            ? '<span class="muted">Invited</span>'
                            : e.active
                            ? `<button class="ghost small" data-invite title="Create an invite link so ${esc(e.name)} can sign in and suggest changes">Invite</button>`
                            : '<span class="muted">—</span>'
                      }</td>
                      <td class="right">
                        <button class="small" data-save>Save</button>
                        ${e.active ? `<button class="danger small" data-remove ${e.id === me.employee_id ? 'disabled title="You can’t remove yourself"' : ''}>Remove</button>` : '<button class="ghost small" data-restore>Restore</button>'}
                      </td>
                    </tr>`,
                  )
                  .join('')}</tbody></table></div>`
            : ''
        }
      </section>`
    : '';

  $app.innerHTML = `
    <div class="page-head">
      <h1>Configuration</h1>
      <p class="muted">${isSuper ? 'You can manage every team.' : `You are the team lead for <b>${esc(team?.name ?? '')}</b>.`} Schedules are generated, edited and locked from the <a href="#/">Dashboard</a>. Accounts are managed on the <a href="#/users">Users</a> page.</p>
    </div>
    ${teamsCard}${settingsCard}${empCard}`;

  // Teams (super admin)
  $('#add-team')?.addEventListener('submit', (e) => {
    e.preventDefault();
    act(async () => {
      const t = await api('POST', '/api/teams', formData(e.target));
      state.cfgTeamId = t.id;
    }, 'Team added');
  });
  $$('[data-edit-team]').forEach((b) =>
    b.addEventListener('click', () => {
      state.cfgTeamId = Number(b.dataset.editTeam);
      render().then(() => $('#team-form')?.scrollIntoView({ behavior: 'smooth', block: 'center' }));
    }),
  );
  $$('[data-del-team]').forEach((b) =>
    b.addEventListener('click', () => {
      if (!confirm(`Delete team “${b.dataset.name}” with all its employees and schedules? This cannot be undone.`)) return;
      act(() => api('DELETE', `/api/teams/${b.dataset.delTeam}`), 'Team deleted');
    }),
  );
  $('#cfg-team')?.addEventListener('change', (e) => ((state.cfgTeamId = Number(e.target.value)), render()));

  // Team settings
  $('#team-form')?.addEventListener('submit', (e) => {
    e.preventDefault();
    const f = formData(e.target);
    if (
      (Number(f.week_start_day) !== team.week_start_day || f.week_start_time !== team.week_start_time) &&
      !confirm(`Start ${team.name}'s weeks on ${WEEKDAYS[f.week_start_day]} at ${f.week_start_time}? Unlocked draft schedules for this and future weeks will be removed (past weeks are kept). Locked weeks must be unlocked first.`)
    )
      return;
    act(async () => {
      const res = await api('PUT', `/api/teams/${team.id}`, {
        ...(isSuper ? { name: f.name } : {}),
        priority_start: f.priority_start,
        priority_end: f.priority_end,
        priority_days: [0, 1, 2, 3, 4, 5, 6].reduce((m, w) => (f[`prio_day_${w}`] ? m | (1 << w) : m), 0),
        start_step: Number(f.start_step),
        min_rest_hours: Number(f.min_rest_hours),
        shift_hours: Number(f.shift_hours),
        min_per_slot: Number(f.min_per_slot),
        week_start_day: Number(f.week_start_day),
        week_start_time: f.week_start_time,
        default_coverage: f.default_coverage,
      });
      const coverageChanged = f.default_coverage !== team.default_coverage;
      toast(
        res.removedDrafts
          ? `Settings saved · ${res.removedDrafts} draft week(s) removed`
          : coverageChanged
            ? 'Settings saved · regenerate weeks already generated to apply the new coverage'
            : 'Settings saved',
      );
    });
  });

  // Employees
  $('#add-emp')?.addEventListener('submit', (e) => {
    e.preventDefault();
    const f = formData(e.target);
    act(() => api('POST', `/api/teams/${team.id}/employees`, { name: f.name, priority: Number(f.priority) }), 'Employee added');
  });
  $$('tr[data-id]').forEach((tr) => {
    const id = tr.dataset.id;
    const val = (n) => tr.querySelector(`[name="${n}"]`);
    tr.querySelector('[data-save]')?.addEventListener('click', () =>
      act(() => api('PUT', `/api/employees/${id}`, { name: val('name').value, priority: Number(val('priority').value) }), 'Employee saved'),
    );
    tr.querySelector('[data-remove]')?.addEventListener('click', () => {
      if (!confirm(`Remove ${val('name').value}? They stay on past schedules but won’t be scheduled again.`)) return;
      act(() => api('DELETE', `/api/employees/${id}`), 'Employee removed');
    });
    tr.querySelector('[data-restore]')?.addEventListener('click', () => act(() => api('PUT', `/api/employees/${id}`, { active: true }), 'Employee restored'));
    tr.querySelector('[data-invite]')?.addEventListener('click', () =>
      act(async () => {
        const res = await api('POST', '/api/invites', { role: 'user', employee_id: Number(id) });
        showLink(`Invite for ${esc(val('name').value)}`, `Send this link to them. They’ll choose a username and password${state.twoFactor ? ' and set up two-step verification' : ''}. As a user they can view all schedules and suggest changes to their own shifts.`, res);
      }),
    );
  });

}

// ---------- users ----------

async function renderUsers(seq) {
  const me = state.me;
  const isSuper = me.role === 'super';
  const [{ users, invites }, teams] = await Promise.all([api('GET', '/api/users'), api('GET', '/api/teams')]);
  const myTeams = isSuper ? teams : teams.filter((t) => t.id === me.team_id);
  const empLists = await Promise.all(myTeams.map((t) => api('GET', `/api/teams/${t.id}/employees`)));
  if (seq !== renderSeq) return;
  const emps = empLists.flat().filter((e) => e.active);
  const teamName = (id) => teams.find((t) => t.id === id)?.name ?? '';
  // Employees grouped by team for <select>s; `current` stays selectable even if linked.
  const empOptions = (current, onlyFree) =>
    myTeams
      .map((t) => {
        const list = emps.filter((e) => e.team_id === t.id && (!onlyFree || (!e.account && !e.invited) || e.id === current));
        return list.length ? `<optgroup label="${esc(t.name)}">${list.map((e) => `<option value="${e.id}" ${e.id === current ? 'selected' : ''}>${esc(e.name)}</option>`).join('')}</optgroup>` : '';
      })
      .join('');
  const teamOptions = (current) => teams.map((t) => `<option value="${t.id}" ${t.id === current ? 'selected' : ''}>${esc(t.name)}</option>`).join('');
  const fmtWhen = (iso) => (iso ? new Date(iso.replace(' ', 'T') + (iso.includes('T') ? '' : 'Z')).toLocaleString() : 'Never');

  const inviteCard = `
    <section class="card">
      <h2>Invite someone</h2>
      <p class="muted small">
        <b>Users</b> can view every team’s schedule and suggest changes to their own shifts (link them to their employee record).
        ${isSuper ? '<b>Team leads</b> configure one team and approve suggestions (one lead per team). <b>Super admins</b> can do everything.' : 'Only a super admin can invite team leads or super admins.'}
        ${state.twoFactor ? 'Two-step verification is set up when they accept.' : ''}
      </p>
      <form id="invite-form" class="grid-form">
        ${isSuper ? `<label>Role<select name="role"><option value="user">User</option><option value="lead">Team lead</option><option value="super">Super admin</option></select></label>` : '<input type="hidden" name="role" value="user">'}
        <label data-for="lead" ${isSuper ? 'hidden' : 'hidden'}>Team they lead<select name="team_id">${teamOptions(null)}</select></label>
        <label>Employee on the schedule<select name="employee_id">${isSuper ? '<option value="">— Not on a schedule —</option>' : ''}${empOptions(null, true)}</select><small>Lets them suggest changes to their own shifts</small></label>
        <label>Name<input name="name" maxlength="80" placeholder="Defaults to the employee’s name"></label>
        <div class="form-actions"><button class="primary">Create invite link</button></div>
      </form>
    </section>`;

  const invitesCard = invites.length
    ? `<section class="card">
        <h2>Pending invites</h2>
        <div class="table-wrap"><table class="list">
          <thead><tr><th>Name</th><th>Role</th><th>Team / employee</th><th>Expires</th><th></th></tr></thead>
          <tbody>${invites
            .map(
              (i) => `<tr><td><b>${esc(i.name)}</b></td><td>${ROLE_LABEL[i.role]}</td>
                <td>${i.role === 'lead' ? esc(i.team_name) : i.employee_name ? `${esc(i.employee_name)} <span class="muted">(${esc(i.team_name)})</span>` : '<span class="muted">—</span>'}</td>
                <td>${new Date(i.expires).toLocaleDateString()}</td>
                <td class="right"><button class="danger small" data-revoke="${esc(i.id)}">Revoke</button></td></tr>`,
            )
            .join('')}</tbody></table></div>
        <p class="muted small">Invite links are shown only once. If one was lost, revoke it and create a new one.</p>
      </section>`
    : '';

  const userRowHtml = (u) => {
    const self = u.id === me.id;
    const twofa = u.has_2fa ? '<span class="pill small ok">On</span>' : state.twoFactor ? '<span class="pill small warn">Not set up</span>' : '<span class="muted small">Off</span>';
    const resetBtn = `<button class="ghost small" data-reset="${u.id}" data-name="${esc(u.name)}" title="Create a link that lets ${esc(u.name)} choose a new password">Reset password</button>`;
    const selfLink = '<a href="#/account" class="small">Change your password</a>';
    if (!isSuper) {
      return `<tr class="${u.active ? '' : 'inactive'}"><td><b>${esc(u.name)}</b><br><span class="muted small">${esc(u.username)}</span></td>
        <td>${ROLE_LABEL[u.role]}</td><td>${u.employee_name ? esc(u.employee_name) : '<span class="muted">—</span>'}</td><td>${twofa}</td><td>${fmtWhen(u.last_login_at)}</td>
        <td class="right">${self ? selfLink : resetBtn}</td></tr>`;
    }
    return `<tr data-user="${u.id}" class="${u.active ? '' : 'inactive'}">
      <td><b>${esc(u.name)}</b>${self ? ' <span class="tag you">You</span>' : ''}<br><span class="muted small">${esc(u.username)}</span></td>
      <td><select name="role" aria-label="Role">${['user', 'lead', 'super'].map((r) => `<option value="${r}" ${r === u.role ? 'selected' : ''}>${ROLE_LABEL[r]}</option>`).join('')}</select>
        <select name="team_id" aria-label="Team they lead" ${u.role === 'lead' ? '' : 'hidden'}>${teamOptions(u.team_id)}</select></td>
      <td><select name="employee_id" aria-label="Employee on the schedule"><option value="">— None —</option>${empOptions(u.employee_id, true)}</select></td>
      <td>${twofa}</td>
      <td>${fmtWhen(u.last_login_at)}</td>
      <td class="right nowrap">
        <button class="small" data-save-user>Save</button>
        ${self ? selfLink : `${resetBtn}
        ${u.active ? '<button class="danger small" data-deactivate>Deactivate</button>' : '<button class="ghost small" data-activate>Reactivate</button>'}`}
      </td></tr>`;
  };

  const usersCard = `
    <section class="card">
      <h2>Accounts <span class="muted">(${users.filter((u) => u.active).length} active)</span></h2>
      <div class="table-wrap"><table class="list users">
        <thead><tr><th>Name</th><th>Role</th><th>Employee</th><th>2-step</th><th>Last sign-in</th><th></th></tr></thead>
        <tbody>${users.map(userRowHtml).join('')}</tbody></table></div>
      <p class="muted small"><b>Reset password</b> creates a one-time link (valid 24 hours) that lets someone choose a new password. It also turns off their two-step verification, for a lost phone.</p>
    </section>`;

  const securityCard = isSuper
    ? `<section class="card">
        <h2>Security</h2>
        <label class="check-row"><input type="checkbox" id="require-2fa" ${state.twoFactor ? 'checked' : ''} ${state.twoFactorForced ? 'disabled' : ''}>
          <span><b>Require two-step verification for everyone</b><br>
          <span class="muted small">${
            state.twoFactorForced
              ? 'Forced on by the server (REQUIRE_2FA=1).'
              : state.twoFactor
                ? 'Everyone signs in with a password and a code from an authenticator app.'
                : 'Off: people sign in with their password. Anyone can still turn it on for their own account on the Account page. Turning this on signs out everyone without it, and they set it up at their next sign-in.'
          }</span></span></label>
      </section>`
    : '';

  $app.innerHTML = `
    <div class="page-head">
      <h1>Users</h1>
      <p class="muted">${isSuper ? 'Everyone who can sign in. Accounts are invite-only.' : `Accounts for <b>${esc(me.team_name ?? '')}</b>. Accounts are invite-only.`}</p>
    </div>
    ${inviteCard}${invitesCard}${usersCard}${securityCard}`;

  $('#require-2fa')?.addEventListener('change', (e) => {
    const on = e.target.checked;
    if (on && !confirm('Require two-step verification for everyone? Everyone without it is signed out and must set it up at their next sign-in.')) {
      e.target.checked = false;
      return;
    }
    act(async () => {
      const res = await api('PUT', '/api/settings/security', { require_2fa: on });
      state.twoFactor = res.twoFactor;
      toast(on ? `Two-step verification is now required${res.signedOut ? ` · ${res.signedOut} session(s) signed out` : ''}` : 'Two-step verification is no longer required');
    }).then(() => {
      const box = $('#require-2fa');
      if (box) box.checked = state.twoFactor; // undo the tick if saving failed
    });
  });

  // Invite form: the team picker only matters for team leads.
  const form = $('#invite-form');
  const syncRole = () => {
    const role = form.role.value;
    form.querySelector('[data-for="lead"]').hidden = role !== 'lead';
  };
  form.role.addEventListener?.('change', syncRole);
  syncRole();
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const f = formData(form);
    act(async () => {
      const res = await api('POST', '/api/invites', {
        role: f.role,
        team_id: f.role === 'lead' ? Number(f.team_id) : null,
        employee_id: f.employee_id ? Number(f.employee_id) : null,
        name: f.name || null,
      });
      const who = f.name || emps.find((x) => x.id === Number(f.employee_id))?.name || 'them';
      showLink(`Invite for ${esc(who)}`, `Send this link to ${esc(who)}. It makes them a <b>${ROLE_LABEL[f.role]}</b>${f.role === 'lead' ? ` of ${esc(teamName(Number(f.team_id)))}` : ''}.`, res);
    });
  });
  $$('[data-revoke]').forEach((b) =>
    b.addEventListener('click', () => {
      if (!confirm('Revoke this invite? The link will stop working.')) return;
      act(() => api('DELETE', `/api/invites/${encodeURIComponent(b.dataset.revoke)}`), 'Invite revoked');
    }),
  );
  $$('[data-reset]').forEach((b) =>
    b.addEventListener('click', () => {
      if (!confirm(`Create a password reset link for ${b.dataset.name}? When they use it they choose a new password${state.twoFactor ? ' and set up two-step verification again' : ' (their two-step verification is turned off)'}. Their current password keeps working until then.`)) return;
      act(async () => {
        const res = await api('POST', `/api/users/${b.dataset.reset}/reset`);
        showLink(`Reset link for ${esc(b.dataset.name)}`, 'Send this to them privately.', res);
      });
    }),
  );
  $$('tr[data-user]').forEach((tr) => {
    const id = tr.dataset.user;
    const field = (n) => tr.querySelector(`[name="${n}"]`);
    field('role').addEventListener('change', () => (field('team_id').hidden = field('role').value !== 'lead'));
    tr.querySelector('[data-save-user]').addEventListener('click', () => {
      const role = field('role').value;
      const teamId = Number(field('team_id').value);
      const current = users.find((u) => u.id === Number(id));
      const lead = role === 'lead' && users.find((u) => u.active && u.role === 'lead' && u.team_id === teamId && u.id !== current.id);
      if (lead && !confirm(`${lead.name} is currently the team lead of ${teamName(teamId)}. Make ${current.name} the lead instead? ${lead.name} will become a regular user.`)) return;
      act(async () => {
        const res = await api('PUT', `/api/users/${id}`, { role, team_id: role === 'lead' ? teamId : null, employee_id: field('employee_id').value ? Number(field('employee_id').value) : null });
        toast(res.replaced ? `Saved · ${res.replaced} is no longer team lead` : 'Saved');
        if (current.id === me.id) state.me = (await api('GET', '/api/me')).user;
      });
    });
    tr.querySelector('[data-deactivate]')?.addEventListener('click', () => {
      if (!confirm('Deactivate this account? They are signed out and can’t sign in until reactivated.')) return;
      act(() => api('PUT', `/api/users/${id}`, { active: false }), 'Account deactivated');
    });
    tr.querySelector('[data-activate]')?.addEventListener('click', () => act(() => api('PUT', `/api/users/${id}`, { active: true }), 'Account reactivated'));
  });
}

// ---------- account ----------

async function renderAccount(seq) {
  const { user: me } = await api('GET', '/api/me');
  if (seq !== renderSeq || !me) return;
  state.me = me;
  const codes = state.newCodes;
  state.newCodes = null;
  $app.innerHTML = `
    <div class="page-head"><h1>Your account</h1></div>
    <section class="card">
      <h2>Profile</h2>
      <dl class="facts">
        <dt>Name</dt><dd>${esc(me.name)}</dd>
        <dt>Username</dt><dd>${esc(me.username)}</dd>
        <dt>Role</dt><dd>${ROLE_LABEL[me.role]}${me.role === 'lead' && me.team_name ? ` of ${esc(me.team_name)}` : ''}</dd>
        <dt>On the schedule as</dt><dd>${me.employee_name ? esc(me.employee_name) : '<span class="muted">Not linked: you can view schedules but not suggest changes. Ask an admin to link you.</span>'}</dd>
      </dl>
      <p class="muted small">${
        me.role === 'super'
          ? 'You can manage every team, all accounts and every schedule.'
          : me.role === 'lead'
            ? `You configure ${esc(me.team_name ?? 'your team')}, edit and lock its schedules, approve suggestions and invite its users. You can view all other teams.`
            : 'You can view every team’s schedule and suggest changes to your own shifts on weeks that aren’t locked.'
      }</p>
    </section>
    <section class="card">
      <h2>Password</h2>
      <form id="pw-form" class="grid-form">
        <label>Current password<input type="password" name="current" autocomplete="current-password" required></label>
        <label>New password<input type="password" name="next" autocomplete="new-password" minlength="8" required></label>
        <label>Confirm new password<input type="password" name="confirm" autocomplete="new-password" minlength="8" required></label>
        <div class="form-actions"><button>Change password</button></div>
      </form>
      <p class="muted small">Changing your password signs you out on other devices.</p>
    </section>
    <section class="card">
      ${
        me.has_2fa
          ? `<h2>Two-step verification <span class="pill small ok">On</span></h2>
      <p class="muted">Backup codes left: <b>${me.backup_codes_left}</b> of 10.${me.backup_codes_left <= 3 ? ' <span class="warn-text">Running low: make new ones.</span>' : ''}</p>
      ${codes ? backupCodesHtml(codes) : `<form id="codes-form" class="inline">
        <input name="code" class="code-input small" inputmode="numeric" autocomplete="one-time-code" required maxlength="7" placeholder="123 456" aria-label="Code from your authenticator app">
        <button>Make new backup codes</button>
      </form>
      <p class="muted small">Enter a code from your authenticator app. New codes replace all old ones. To move to a new phone, ask an admin for a password reset link.</p>`}
      ${state.twoFactor ? '<p class="muted small">Required for everyone, so it can’t be turned off.</p>' : '<button class="ghost small" id="disable-2fa">Turn off two-step verification</button>'}`
          : `<h2>Two-step verification <span class="pill small">Off</span></h2>
      <p class="muted">Add a code from an authenticator app to every sign-in, so a stolen password alone can’t get in.</p>
      <a class="button primary" href="#/enroll">Turn on two-step verification</a>`
      }
    </section>`;
  if (codes) wireBackupCodes(codes);
  $('#pw-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const f = formData(e.target);
    act(async () => {
      if (f.next !== f.confirm) throw new Error('The new passwords don’t match');
      await api('PUT', '/api/me/password', { current: f.current, next: f.next });
    }, 'Password changed');
  });
  $('#disable-2fa')?.addEventListener('click', () => {
    const pw = prompt('Enter your password to turn off two-step verification:');
    if (!pw) return;
    act(() => api('POST', '/api/me/2fa/disable', { password: pw }), 'Two-step verification turned off');
  });
  $('#codes-form')?.addEventListener('submit', (e) => {
    e.preventDefault();
    act(async () => {
      state.newCodes = (await api('POST', '/api/me/backup-codes', formData(e.target))).backupCodes;
    }, 'New backup codes created');
  });
}

// ---------- boot ----------

(async function boot() {
  try {
    const [setup, me] = await Promise.all([api('GET', '/api/setup-status'), api('GET', '/api/me')]);
    state.needsSetup = setup.needsSetup;
    state.twoFactor = !!setup.twoFactor;
    state.twoFactorForced = !!setup.twoFactorForced;
    state.me = me.user;
    state.stage = me.user ? null : me.stage;
  } catch (e) {
    $app.innerHTML = `<div class="card notice bad">Could not reach the server: ${esc(e.message)}</div>`;
    return;
  }
  window.addEventListener('hashchange', render);
  render();
})();
