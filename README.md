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
- **Coverage**: **24/7** or **Office time only** (office time on office days only, e.g. office hours Mon–Fri).
  Each team has a default in Configuration; a single week can be switched in the dashboard toolbar (team leads and
  super admins). In an office-time-only week, everyone works on the office days only (5 shifts, or fewer when
  there are fewer office days; with more than 5, the extra days off are spread evenly) and the other days are off.
  Each shift starts exactly when office time starts (even if that's off the start-time step, e.g. 10:30 with
  hourly starts), or start times are staggered when office time is longer than a shift. Nights and non-office
  days aren't staffed and aren't flagged. Manual changes and weekly preferences are kept. After switching,
  regenerate the week (the dashboard offers to).
- **Minimum rest** between an employee's shifts (default 11h, per team).
- **Office time** (per team, e.g. 10:00–19:00). **Priority 0** employees get shifts where more than half falls
  inside office time whenever 24/7 coverage allows it (coverage wins in very small teams; the dashboard flags it).
  Priority 1–9 aren't required to; lower numbers are preferred for office time.
- **Office days** (per team, default every day). Office time only applies on the chosen weekdays, e.g. Mon–Fri;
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
- **Copy for Excel** (dashboard, every signed-in user): copies the week's (or month's) names and shift times; paste into Excel or Google Sheets.
- **Month view** (Week / Month toggle on the dashboard): a calendar with one row per schedule week; each day lists who works and when (and who is off). Each
  week shows its status (not generated, draft, locked) and coverage. Open a week to edit or lock it.
- **Schedule a month** (month view, admins): pick a start date and every week from that date to the same date next
  month is generated in order, so rest rules carry from one week into the next. Weeks are planned whole; if the start
  date is mid-week, the days before it keep their current shifts. Manual changes are kept, locked weeks are skipped,
  and each week uses its own coverage and preferences. The start date can't be in the past.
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
- **Two-step verification** (authenticator-app codes, TOTP: Google/Microsoft Authenticator, 1Password…, plus 10
  one-time backup codes; five wrong codes end the sign-in attempt):
  - *Optional* by default: anyone can turn it on or off for their own account on the **Account** page. Accounts
    with it on are asked for a code at every sign-in.
  - A super admin can **require it for everyone** (Users → Security). Turning that on signs out everyone without
    it, and they set it up at their next sign-in. The admin must have it on themselves first.
  - `REQUIRE_2FA=1` on the server forces it on, and the switch can't turn it off.
- **Forgotten password or lost phone**: a super admin (or the team lead, for their users) clicks **Reset password** on
  the Users page and sends the one-time link (valid 24h). It sets a new password and turns off 2FA for that account
  (set up again if required); existing sessions are signed out. To change your own password, use the Account page.
- **Locked-out super admin** (no one to send a reset link): on the server run
  `npm run reset-password -- <username>`. It prints a temporary password, turns off that account's 2FA and signs it out.
- **Suggestions**: a user picks a new time (or Off) in their own row. The lead sees *Suggested changes* on the
  dashboard; approving applies it as a manual change (kept on regenerate). Locked weeks take no suggestions.
- **Upgrading** from the earlier version: the old super admin and team admin logins keep working (team admins become
  team leads).

## Config
`PORT` (default 3000), `DB_PATH` (default `data/shifts.db`), `COOKIE_SECURE=1` when served over HTTPS (recommended:
put it behind HTTPS before inviting people), `REQUIRE_2FA=1` to force two-step verification on for everyone (otherwise a super admin decides on the Users page), `TOTP_ISSUER` (name shown in authenticator apps, default "Shift Scheduler").
`TRUST_PROXY=1` when running behind a reverse proxy that sets `X-Forwarded-For`, so sign-in limits apply per visitor
rather than to everyone at once. Sign-in is blocked for 15 minutes after 10 wrong passwords for one username or 20 from one address.
