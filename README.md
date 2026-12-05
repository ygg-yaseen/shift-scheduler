# Shift Scheduler

24/7 shift scheduling for teams. No dependencies: Node.js ≥ 22.13 (uses built-in `node:sqlite`).

```bash
npm start            # http://localhost:3000
npm run seed         # optional: demo "Support" team with 9 employees
```

On first visit you create the first **super admin**. Everything,
including the dashboard, requires signing in. Accounts are **invite-only**.

## Rules
- Each employee works **5 shifts of 9h** per week and gets 2 days off.
- **Start times are flexible**: any time (every 60/30/15 min, per team), and can differ per person and per day.
  Shifts that cross midnight count toward the next day, and last week's final-night shifts carry into the new week.
- **24/7 coverage**: every 15 minutes of the week must have at least *Minimum staff* on duty. This is possible
  whenever employees × 5 × 9h ≥ 168h × minimum staff (e.g. 4 people for 1 person on duty at all times).
- **Minimum rest** between an employee's shifts (default 11h, per team).
- **Priority time** (per team, e.g. 10:00–19:00). **Priority 0** employees get shifts where more than half falls
  inside priority time whenever 24/7 coverage allows it (coverage wins in very small teams; the dashboard flags it).
  Priority 1–9 aren't required to; lower numbers are preferred for priority time.
- **Priority days** (per team, default every day). Priority time only applies on the chosen weekdays, e.g. Mon–Fri;
  on other days priority-0 employees can work any shift. An overnight window (e.g. 22:00–06:00) belongs to the day it starts on.
- **Week start day** (per team, default Monday): e.g. Sunday gives Sun–Sat weeks. Changing it clears unlocked
  drafts for this and future weeks (locked ones must be unlocked first); past weeks keep their original layout.
- **Week start time** (per team, default 00:00): the week, and each of its days, starts at this time. With 07:00,
  Monday runs from Monday 07:00 to Tuesday 07:00, so a 03:00 shift in Monday's column starts on Tuesday at 03:00
  (shown with a small ⁺¹). Coverage, rest and days off follow these days. Changing it clears unlocked drafts
  like the start day does; saved weeks keep the start time they were made with.
- **Days off together** (per employee, per week, on by default): when ticked, that week's 2 days off must be
  consecutive. Set it in the "2 off together" column on the Dashboard (admins).
- **Weekly shift preferences** (dashboard, admins): per employee and per week, choose Any time, Morning (starts
  06–12), Afternoon (12–18), Evening (18–24), Night (00–06) or a custom start window. Generated shifts start inside
  it; *Copy last week's preferences* carries them forward. Unmet preferences show up in Checks.
- **Manual changes are kept**: any cell an admin edits on the dashboard (a shift or a day off) is pinned (dot marker).
  *Regenerate* keeps pinned cells exactly and re-plans everything else around them. Pick "Let scheduler decide"
  in a cell, or *Clear manual changes*, to release pins.
- **Copy for Excel** (dashboard, every signed-in user): copies the week's names and shift times; paste into Excel or Google Sheets.
- **Weekly locking**: a locked week can't be regenerated or edited until unlocked.
  Weeks that are over can't be regenerated either (single shifts can still be corrected), so removed employees stay in the history.

## Access
| Role | Can |
|---|---|
| User | View every team's schedule (any week). Suggest changes to **their own** shifts on unlocked weeks |
| Team lead (1 per team) | Everything a user can, plus: own team's settings and employees; generate, edit, lock/unlock its weeks; approve or reject its suggestions; invite and reset users of their team |
| Super admin | Everything: all teams, all accounts and roles |

- **Invites**: on *Users* (or *Invite* next to an employee in Configuration), create a one-time link (valid 7 days)
  and send it privately. The invitee picks a username and password (and sets up 2FA when it's on). Link a user to their
  employee record so they can suggest changes for themselves.
- **Two-step verification** is **off** by default: signing in needs only the password. Start the server with
  `REQUIRE_2FA=1` to make it mandatory for everyone: authenticator-app codes (TOTP: Google/Microsoft Authenticator,
  1Password…) plus 10 one-time backup codes; five wrong codes end the sign-in attempt. Authenticators people set up
  earlier stay saved while it is off and work again when it is turned back on.
- **Lost password or phone**: a super admin (or the team lead, for their users) creates a **reset link** (valid 24h).
  It sets a new password (and, with 2FA on, requires setting it up again); existing sessions are signed out.
- **Suggestions**: a user picks a new time (or Off) in their own row. The lead sees *Suggested changes* on the
  dashboard; approving applies it as a manual change (kept on regenerate). Locked weeks take no suggestions.
- **Upgrading** from the earlier version: the old super admin and team admin logins keep working (team admins become
  team leads).

## Config
`PORT` (default 3000), `DB_PATH` (default `data/shifts.db`), `COOKIE_SECURE=1` when served over HTTPS (recommended:
put it behind HTTPS before inviting people), `REQUIRE_2FA=1` to require two-step verification, `TOTP_ISSUER` (name shown in authenticator apps, default "Shift Scheduler").
`TRUST_PROXY=1` when running behind a reverse proxy that sets `X-Forwarded-For`, so sign-in limits apply per visitor
rather than to everyone at once. Sign-in is blocked for 15 minutes after 10 wrong passwords for one username or 20 from one address.
