// Shift generation and schedule analysis.
//
// The week is modelled as 7 days x 96 fifteen-minute slots. Every employee works
// 5 shifts per week (one per working day) and gets 2 days off. Start times are
// free: any multiple of the team's start step (15/30/60 min), and may differ
// from day to day. Shifts that run past midnight count toward the next day,
// and the previous week's Sunday-night shifts carry over into Monday.
//
// A team's week (and each of its days) may start at a time other than midnight
// (`week_start_time`). Day d then runs from that time on date d to the same time on
// date d+1, and a shift belongs to the day whose range it starts in: with a 07:00
// start, a 03:00 shift in Monday's column starts on Tuesday at 03:00. Internally
// all times are minutes after the week start; labels stay wall-clock "HH:MM".
//
// Rules, from strongest to weakest:
//   hard: 5 shifts/week, days-off pattern (consecutive if the employee needs it),
//         minimum rest between an employee's shifts
//   1. 24/7 coverage: every slot has at least `min_per_slot` people
//   2. priority-0 employees spend most of each shift inside priority time
//   3. even staffing (priority time may carry more people), lower priority numbers
//      nudged toward priority time, similar start times on consecutive days

export const DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
export const WORK_DAYS = 5;
const SLOT = 15;
const DAY_MIN = 1440;
const PER_DAY = DAY_MIN / SLOT;
const WEEK = PER_DAY * 7;
const DEFICIT_COST = 100;      // per person missing per 15-minute slot
const P0_PENALTY = 60;         // per priority-0 shift mostly outside priority time
const CONSISTENCY_PER_HOUR = 1.5; // per hour of start-time change between consecutive days

export function parseHM(s) {
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(s ?? '');
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}

export function fmtHM(min) {
  const t = ((min % DAY_MIN) + DAY_MIN) % DAY_MIN;
  return `${String(Math.floor(t / 60)).padStart(2, '0')}:${String(t % 60).padStart(2, '0')}`;
}

const WEEKDAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

// First day of the week containing `iso`, for weeks starting on `startDay` (0 = Sunday ... 6 = Saturday).
export function weekStartOf(iso, startDay = 1) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso ?? '');
  if (!m) return null;
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== iso) return null;
  d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() - startDay + 7) % 7));
  return d.toISOString().slice(0, 10);
}

export const weekdayOf = (iso) => new Date(`${iso}T00:00:00Z`).getUTCDay();

// Day names for a week beginning on the given date, e.g. ['Sun', 'Mon', ...].
export const dayNamesFrom = (iso) => Array.from({ length: 7 }, (_, i) => WEEKDAY_NAMES[(weekdayOf(iso) + i) % 7]);

export function daysBetween(a, b) {
  return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000);
}

export function addDaysISO(iso, n) {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

// Priority days are a bitmask of calendar weekdays (bit 0 = Sunday ... bit 6 = Saturday).
export const ALL_DAYS_MASK = 127;
export const isPriorityWeekday = (mask, weekday) => ((mask ?? ALL_DAYS_MASK) >> weekday) & 1;

// `firstWeekday` is the calendar weekday of the schedule's first day (0 = Sunday), so that
// priority days line up with the right columns whatever day the week starts on.
export function teamModel(team, firstWeekday = 1) {
  const len = Math.round((team.shift_hours * 60) / SLOT);
  const T = parseHM(team.week_start_time ?? '00:00') ?? 0; // minutes after midnight the week (and every day) starts
  const rel = (clock) => (((clock - T) % DAY_MIN) + DAY_MIN) % DAY_MIN; // wall-clock minutes -> minutes into the day
  const ps = Math.floor(parseHM(team.priority_start) / SLOT);
  const pe = Math.floor(parseHM(team.priority_end) / SLOT);
  let windowLen = 0;
  for (let i = ps; i !== pe; i = (i + 1) % PER_DAY) windowLen++;
  // Priority days are calendar days. A day's priority time belongs to the calendar day it starts on
  // (an overnight window runs into the next day); `calPrio(c)` is for the c-th calendar date of the week.
  const calPrio = (c) => !!isPriorityWeekday(team.priority_days, (((firstWeekday + c) % 7) + 7) % 7);
  // A schedule day is a priority day if a priority window starts inside it. With a late week start
  // time, a window starting before it belongs to the previous schedule day.
  const isPrio = (d) => windowLen > 0 && (ps * SLOT >= T ? calPrio(d) : calPrio(d + 1));
  const SPAN = WEEK + 2 * PER_DAY;
  const window = new Uint8Array(SPAN); // over this week plus the following day (the tail of the last shifts)
  for (let c = -1; c <= 8; c++) {
    if (!calPrio(c)) continue;
    for (let k = 0; k < windowLen; k++) {
      const x = c * PER_DAY + ps - T / SLOT + k;
      if (x >= 0 && x < SPAN) window[x] = 1;
    }
  }
  const overlap = new Int32Array(WEEK); // priority-time slots covered by a shift starting at absolute slot x
  for (let x = 0; x < WEEK; x++) {
    for (let i = 0; i < len; i++) overlap[x] += window[x + i];
  }
  return {
    len,
    lenMin: len * SLOT,
    window,
    windowLen,
    isPrio,
    T,
    rel,
    hasPriority: [0, 1, 2, 3, 4, 5, 6].some(isPrio),
    overlapAt: (d, startMin) => overlap[d * PER_DAY + Math.floor(startMin / SLOT)],
    // "Most of the shift" in priority time; capped by the window length if it is short.
    p0Need: Math.min(windowLen, Math.floor(len / 2) + 1),
    min: team.min_per_slot,
    restMin: team.min_rest_hours * 60,
    step: team.start_step,
  };
}

// Coverage and last shift end carried over from the previous week.
// Each prev row has `offset`: that week's first day relative to this week's (usually -7), and
// `startTime`: that week's start time ("HH:MM"; it may differ if the setting changed since).
function carryIn(model, prevRows = []) {
  const base = new Int32Array(WEEK);
  const lastEnd = new Map();
  for (const r of prevRows) {
    const pT = parseHM(r.startTime ?? '00:00') ?? 0;
    r.days.forEach((label, d) => {
      if (!label) return;
      // Minutes relative to this week's start.
      const start = (d + (r.offset ?? -7)) * DAY_MIN + pT - model.T + ((((parseHM(label) - pT) % DAY_MIN) + DAY_MIN) % DAY_MIN);
      const end = start + model.lenMin;
      if (start >= 0) return; // overlapping week after a change of week start day; already covered by this week
      lastEnd.set(r.id, Math.max(lastEnd.get(r.id) ?? -Infinity, end));
      for (let t = Math.max(0, start); t < Math.min(end, WEEK * SLOT); t += SLOT) base[Math.floor(t / SLOT)]++;
    });
  }
  return { base, lastEnd };
}

function shuffle(a) {
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

const circDiffHours = (a, b) => {
  const d = Math.abs(a - b) % DAY_MIN;
  return Math.min(d, DAY_MIN - d) / 60;
};

// Is a start time (minutes) inside a preferred start window [from, to)? The window may wrap midnight.
export function inStartWindow(s, pref) {
  if (!pref) return true;
  return pref.from < pref.to ? s >= pref.from && s < pref.to : s >= pref.from || s < pref.to;
}

const PAIRS_ANY = [];
const PAIRS_ADJ = [];
for (let a = 0; a < 7; a++) {
  for (let b = a + 1; b < 7; b++) {
    PAIRS_ANY.push([a, b]);
    if (b === a + 1) PAIRS_ADJ.push([a, b]);
  }
}

/**
 * @param team       { priority_start, priority_end, priority_days, shift_hours, min_per_slot, start_step, min_rest_hours }
 * @param employees  [{ id, priority, adjacent_off }]
 * @param prevRows   previous week's [{ id, days, offset }] (optional) for carry-over coverage and rest
 * @param pinned     { [employeeId]: (string|null|undefined)[7] } cells set manually by an admin:
 *                   "HH:MM" = keep this shift, null = keep this day off, undefined = free to schedule.
 *                   Pinned cells are never changed; everything else is planned around them.
 * @param prefs      { [employeeId]: { from, to } } this week's preferred start window (minutes, may wrap
 *                   midnight). Generated shifts start inside it; pinned cells are left as they are.
 * @returns { [employeeId]: (string|null)[7] }  shift start per day, null = day off
 */
export function generate(team, employees, prevRows = [], { pinned = {}, prefs = {}, firstWeekday = 1, timeBudgetMs = 2000, maxRestarts = 500 } = {}) {
  if (!employees.length) return {};
  const m = teamModel(team, firstWeekday);
  const { base, lastEnd: prevEnd } = carryIn(m, prevRows);
  const N = employees.length;
  const clockStarts = [];
  for (let s = 0; s < DAY_MIN; s += m.step) clockStarts.push(s);
  const starts = clockStarts.map(m.rel).sort((a, b) => a - b); // minutes into the day
  // Slots past the end of the week (the "tail") count for staffing balance but not for this week's
  // coverage; next week's schedule picks them up as carry-over.
  const SPAN = WEEK + m.len;
  const weight = new Float64Array(SPAN);
  for (let x = 0; x < SPAN; x++) weight[x] = m.window[x] ? 0.5 : 1; // cheaper to stack people in priority time

  // Start times this employee may get this week. A window too narrow for the start step falls back to any time.
  const allowedStarts = (pref) => {
    const list = clockStarts.filter((s) => inStartWindow(s, pref)).map(m.rel).sort((a, b) => a - b);
    return list.length ? list : starts;
  };
  const emps = employees.map((e) => {
    const pin = pinned[e.id] ?? [];
    const locked = new Uint8Array(7);
    const fixed = new Int32Array(7).fill(-1);
    let pinnedOff = 0;
    let pinnedWork = 0;
    for (let d = 0; d < 7; d++) {
      if (pin[d] === undefined) continue;
      locked[d] = 1;
      if (pin[d] === null) pinnedOff++;
      else {
        fixed[d] = m.rel(parseHM(pin[d]));
        pinnedWork++;
      }
    }
    // Days-off pairs still possible given the pinned cells.
    const pairs = (e.adjacent_off ? PAIRS_ADJ : PAIRS_ANY).filter(
      (pair) => fixed[pair[0]] < 0 && fixed[pair[1]] < 0 && [...Array(7).keys()].every((d) => !locked[d] || fixed[d] >= 0 || pair.includes(d)),
    );
    // If the pins rule out every valid pattern (e.g. 3 pinned days off), honour the pins and
    // fill the remaining days up to the nearest feasible number of shifts.
    const irregular = pairs.length === 0;
    return {
      id: e.id,
      p0: e.priority === 0,
      prio: e.priority,
      adjacent: !!e.adjacent_off,
      pairs,
      irregular,
      target: irregular ? Math.min(7 - pinnedOff, Math.max(WORK_DAYS, pinnedWork)) : WORK_DAYS,
      locked,
      fixed,
      pinnedWork,
      lastEnd: prevEnd.get(e.id) ?? -Infinity,
      starts: allowedStarts(prefs[e.id]),
    };
  });

  // Priority rules only apply on priority days.
  const shiftCost = (e, d, s) => {
    if (!m.isPrio(d)) return 0;
    const o = m.overlapAt(d, s);
    if (e.p0) return o < m.p0Need ? P0_PENALTY : 0;
    return (2 * (1 - o / m.len)) / e.prio;
  };
  const empCost = (e, row) => {
    let c = 0;
    for (let d = 0; d < 7; d++) {
      if (row[d] < 0) continue;
      c += shiftCost(e, d, row[d]);
      if (d < 6 && row[d + 1] >= 0) c += CONSISTENCY_PER_HOUR * circDiffHours(row[d], row[d + 1]);
    }
    return c;
  };
  // Minimum rest between consecutive shifts. A clash between two pinned shifts (or a pinned
  // first shift and last week) is the admin's call, so it doesn't block scheduling.
  const restOK = (e, row) => {
    let prevEndAt = e.lastEnd;
    let prevFixed = true;
    for (let d = 0; d < 7; d++) {
      if (row[d] < 0) continue;
      const start = d * DAY_MIN + row[d];
      const isFixed = e.locked[d] === 1;
      if (start - prevEndAt < m.restMin && !(isFixed && prevFixed)) return false;
      prevEndAt = start + m.lenMin;
      prevFixed = isFixed;
    }
    return true;
  };
  const offCount = (row) => row.reduce((n, s) => n + (s < 0 ? 1 : 0), 0);
  const offOK = (e, row) => {
    if (e.irregular) return true;
    const off = [];
    for (let d = 0; d < 7; d++) if (row[d] < 0) off.push(d);
    return off.length === 7 - WORK_DAYS && (!e.adjacent || off[1] - off[0] === 1);
  };

  const count = new Int32Array(SPAN);
  const slotCost = (c, x) => (x < WEEK ? DEFICIT_COST * Math.max(0, m.min - c) : 0) + (weight[x] * c * c) / m.len;
  const range = (d, s) => {
    const a = (d * DAY_MIN + s) / SLOT;
    return [a, a + m.len];
  };
  const cover = (d, s, dir) => {
    const [a, b] = range(d, s);
    let delta = 0;
    for (let x = a; x < b; x++) {
      const c = count[x];
      delta += slotCost(c + dir, x) - slotCost(c, x);
      count[x] = c + dir;
    }
    return delta;
  };
  const peek = (d, s) => {
    const [a, b] = range(d, s);
    let delta = 0;
    for (let x = a; x < b; x++) delta += slotCost(count[x] + 1, x) - slotCost(count[x], x);
    return delta;
  };
  // Best start on day d for employee i given the rest of their row, or -1.
  const bestStart = (e, row, d) => {
    let bs = -1;
    let bc = Infinity;
    for (const s of e.starts) {
      row[d] = s;
      if (restOK(e, row)) {
        const v = peek(d, s) + shiftCost(e, d, s) + Math.random() * 1e-6;
        if (v < bc) {
          bc = v;
          bs = s;
        }
      }
      row[d] = -1;
    }
    return bs;
  };

  // --- construction: start from the pinned cells, then walk the week starting a shift
  //     wherever coverage runs out ---
  function construct() {
    count.fill(0);
    count.set(base);
    const rows = emps.map((e) => Int32Array.from(e.fixed));
    rows.forEach((row) => row.forEach((s, d) => s >= 0 && cover(d, s, 1)));
    const worked = Int32Array.from(emps, (e) => e.pinnedWork);
    const canTakeDay = (e, row, d) =>
      e.irregular ||
      e.pairs.some(([a, b]) => {
        if (a === d || b === d || row[a] >= 0 || row[b] >= 0) return false;
        for (let p = 0; p < d; p++) if (row[p] < 0 && p !== a && p !== b) return false; // passed days off must be in the pair
        return true;
      });

    for (let t = 0; t < WEEK; ) {
      if (count[t] >= m.min) {
        t++;
        continue;
      }
      // Latest allowed start at or before slot t (start times sit on the step grid in wall-clock time).
      const g = starts[0] % m.step;
      let abs = Math.floor((t * SLOT - g) / m.step) * m.step + g;
      if (abs < 0) abs += m.step;
      const d = Math.floor(abs / DAY_MIN);
      const s = abs % DAY_MIN;
      let pick = -1;
      let pickScore = Infinity;
      for (let i = 0; i < N; i++) {
        const e = emps[i];
        const row = rows[i];
        if (e.locked[d] || row[d] >= 0 || worked[i] >= e.target || !e.starts.includes(s) || !canTakeDay(e, row, d)) continue;
        row[d] = s;
        const ok = restOK(e, row);
        row[d] = -1;
        if (!ok) continue;
        let prevEndAt = e.lastEnd;
        for (let p = d - 1; p >= 0; p--) {
          if (row[p] >= 0) {
            prevEndAt = p * DAY_MIN + row[p] + m.lenMin;
            break;
          }
        }
        const idleHours = Math.min(72, (abs - prevEndAt) / 60);
        let score = Math.random() * 2 - idleHours * 0.05;
        if (e.p0 && m.isPrio(d)) score += m.overlapAt(d, s) >= m.p0Need ? -4 : 4;
        if (score < pickScore) {
          pickScore = score;
          pick = i;
        }
      }
      if (pick < 0) {
        t++; // nobody can start here; leave the gap for the improvement phase
        continue;
      }
      rows[pick][d] = s;
      worked[pick]++;
      cover(d, s, 1);
    }

    // Give anyone short of shifts their remaining ones at the cheapest spots.
    for (let i = 0; i < N; i++) {
      const e = emps[i];
      if (worked[i] >= e.target) continue;
      if (e.irregular) {
        const row = rows[i];
        while (worked[i] < e.target) {
          let best = null;
          let bestValue = Infinity;
          for (let d = 0; d < 7; d++) {
            if (e.locked[d] || row[d] >= 0) continue;
            const s = bestStart(e, row, d);
            if (s < 0) continue;
            const v = peek(d, s) + shiftCost(e, d, s);
            if (v < bestValue) {
              bestValue = v;
              best = [d, s];
            }
          }
          if (!best) break;
          row[best[0]] = best[1];
          cover(best[0], best[1], 1);
          worked[i]++;
        }
        continue;
      }
      let best = null;
      let bestCost = Infinity;
      for (const pair of e.pairs) {
        if (rows[i][pair[0]] >= 0 || rows[i][pair[1]] >= 0) continue;
        const plan = Int32Array.from(rows[i]);
        const added = [];
        let cost = 0;
        for (let d = 0; d < 7; d++) {
          if (plan[d] >= 0 || d === pair[0] || d === pair[1]) continue;
          const bs = bestStart(e, plan, d);
          if (bs < 0) continue;
          plan[d] = bs;
          cost += cover(d, bs, 1);
          added.push(d);
        }
        cost += empCost(e, plan) + DEFICIT_COST * 50 * (offCount(plan) - (7 - e.target)); // days that couldn't be placed
        for (const d of added) cover(d, plan[d], -1);
        if (cost < bestCost) {
          bestCost = cost;
          best = plan;
        }
      }
      if (best) {
        for (let d = 0; d < 7; d++) if (best[d] >= 0 && rows[i][d] < 0) cover(d, best[d], 1);
        rows[i] = best;
      }
    }
    return rows;
  }

  // --- improvement: local search over single shifts and coverage-neutral swaps (pinned cells stay put) ---
  function improve(rows) {
    const order = emps.map((_, i) => i);
    for (let pass = 0; pass < 60; pass++) {
      let improved = false;

      // Move one shift: new start time on the same day, or onto one of the days off.
      for (const i of shuffle(order)) {
        const e = emps[i];
        const row = rows[i];
        for (let d = 0; d < 7; d++) {
          const s0 = row[d];
          if (s0 < 0 || e.locked[d]) continue;
          const validBefore = offOK(e, row);
          const costBefore = empCost(e, row);
          cover(d, s0, -1);
          row[d] = -1;
          const keepValue = peek(d, s0) + costBefore; // value of putting it back
          let best = null;
          let bestValue = keepValue - 1e-9;
          for (let x = 0; x < 7; x++) {
            if (row[x] >= 0 || e.locked[x]) continue;
            for (const s of e.starts) {
              row[x] = s;
              if ((!validBefore || offOK(e, row)) && restOK(e, row)) {
                const v = peek(x, s) + empCost(e, row) + Math.random() * 1e-6;
                if (v < bestValue) {
                  bestValue = v;
                  best = [x, s];
                }
              }
              row[x] = -1;
            }
          }
          if (best) {
            row[best[0]] = best[1];
            cover(best[0], best[1], 1);
            improved = true;
          } else {
            row[d] = s0;
            cover(d, s0, 1);
          }
        }
      }

      // Swap shifts between two employees (coverage stays identical): fixes priority-0 and days-off fit.
      for (let i = 0; i < N; i++) {
        for (let j = i + 1; j < N; j++) {
          const ei = emps[i];
          const ej = emps[j];
          const ri = rows[i];
          const rj = rows[j];
          for (let d = 0; d < 7; d++) {
            if (ei.locked[d] || ej.locked[d]) continue;
            for (let x = 0; x < 7; x++) {
              // Case x === d: exchange start times on the same day.
              // Case x !== d: i hands its day-d shift to j, j hands its day-x shift to i.
              if (x === d ? ri[d] < 0 || rj[d] < 0 || ri[d] === rj[d] : ri[d] < 0 || rj[d] >= 0 || rj[x] < 0 || ri[x] >= 0) continue;
              if (x !== d && (ei.locked[x] || ej.locked[x])) continue;
              const before = empCost(ei, ri) + empCost(ej, rj);
              const vi = offOK(ei, ri);
              const vj = offOK(ej, rj);
              const sd = ri[d];
              const sx = rj[x];
              if (x === d) {
                ri[d] = rj[d];
                rj[d] = sd;
              } else {
                ri[d] = -1;
                rj[d] = sd;
                rj[x] = -1;
                ri[x] = sx;
              }
              const startsOK = x === d ? ei.starts.includes(ri[d]) && ej.starts.includes(rj[d]) : ei.starts.includes(ri[x]) && ej.starts.includes(rj[d]);
              const ok = startsOK && (!vi || offOK(ei, ri)) && (!vj || offOK(ej, rj)) && restOK(ei, ri) && restOK(ej, rj);
              if (ok && empCost(ei, ri) + empCost(ej, rj) < before - 1e-9) {
                improved = true;
              } else if (x === d) {
                rj[d] = ri[d];
                ri[d] = sd;
              } else {
                ri[d] = sd;
                rj[d] = -1;
                rj[x] = sx;
                ri[x] = -1;
              }
            }
          }
        }
      }
      if (!improved) break;
    }
  }

  const totalCost = (rows) => {
    let c = 0;
    for (let x = 0; x < SPAN; x++) c += slotCost(count[x], x);
    rows.forEach((row, i) => {
      c += empCost(emps[i], row);
      c += DEFICIT_COST * 50 * Math.abs(offCount(row) - (7 - emps[i].target)); // incomplete week
    });
    return c;
  };

  const deadline = Date.now() + timeBudgetMs;
  let best = null;
  let bestCost = Infinity;
  for (let r = 0; r < maxRestarts && (r < 3 || Date.now() < deadline); r++) {
    const rows = construct();
    improve(rows);
    const c = totalCost(rows);
    if (c < bestCost) {
      bestCost = c;
      best = rows.map((row) => Int32Array.from(row));
    }
  }

  const result = {};
  emps.forEach((e, i) => {
    result[e.id] = Array.from(best[i], (s) => (s < 0 ? null : fmtHM(s + m.T)));
  });
  return result;
}

/**
 * "Priority time only" weeks: no 24/7 requirement. Everyone works on priority days, with each shift
 * placed to cover as much priority time as possible.
 * - Shifts per person: 5, or fewer if the week has fewer priority days (days off = the other days).
 *   With more than 5 priority days, the extra days off are spread so each day is staffed evenly.
 * - Start time: when the shift is at least as long as priority time, it starts when priority time
 *   starts. When priority time is longer, start times are staggered across it so it stays covered.
 * - Pinned cells and weekly start-time preferences are respected where possible.
 * Throws if the team has no priority time or no priority day falls in this week.
 */
export function generatePriorityOnly(team, employees, { pinned = {}, prefs = {}, firstWeekday = 1 } = {}) {
  if (!employees.length) return {};
  const m = teamModel(team, firstWeekday);
  const prioDays = [0, 1, 2, 3, 4, 5, 6].filter(m.isPrio);
  if (!prioDays.length) throw new Error('Priority time only needs priority time and at least one priority day in this week. Check the team settings.');
  const target = Math.min(WORK_DAYS, prioDays.length);

  const ps = parseHM(team.priority_start);
  const pe = parseHM(team.priority_end);
  const clockStarts = [];
  for (let s = 0; s < DAY_MIN; s += m.step) clockStarts.push(s);
  // Shifts may start exactly when priority time starts (and end exactly when it ends), even if that
  // is off the start-time step, e.g. 10:30 with hourly starts; otherwise the first half hour is empty.
  for (const extra of [ps, (((pe - m.lenMin) % DAY_MIN) + DAY_MIN) % DAY_MIN]) if (!clockStarts.includes(extra)) clockStarts.push(extra);
  // Start times (wall clock) giving the most priority time on day d, earliest first.
  const bestStarts = (d) => {
    let best = -1;
    let list = [];
    for (const c of clockStarts) {
      const o = m.overlapAt(d, m.rel(c));
      if (o > best) {
        best = o;
        list = [c];
      } else if (o === best) list.push(c);
    }
    return list.sort((a, b) => m.rel(a) - m.rel(b));
  };
  const covered = m.lenMin >= m.windowLen * SLOT; // one shift covers the whole priority window

  const load = new Int32Array(7); // people working each day so far
  const order = employees.map((e, i) => ({ e, i })).sort((a, b) => a.e.priority - b.e.priority || a.i - b.i);
  const result = {};
  order.forEach(({ e }, k) => {
    const pin = pinned[e.id] ?? [];
    const row = Array(7).fill(null);
    let working = 0;
    for (let d = 0; d < 7; d++) {
      if (pin[d] === undefined || pin[d] === null) continue;
      row[d] = pin[d];
      working++;
    }
    // Working days: priority days not pinned, least-staffed first. With adjacent days off wanted and
    // two of them to place among priority days (all 7 are priority), keep the pair together.
    const free = prioDays.filter((d) => pin[d] === undefined && row[d] === null);
    const need = Math.max(0, target - working);
    let chosen;
    const offAmong = free.length - need;
    if (e.adjacent_off && offAmong === 2 && prioDays.length === 7) {
      let bestPair = null;
      for (let d = 0; d < 6; d++) {
        if (!free.includes(d) || !free.includes(d + 1)) continue;
        const v = -(load[d] + load[d + 1]); // take the busiest pair off
        if (!bestPair || v < bestPair.v) bestPair = { d, v };
      }
      chosen = bestPair ? free.filter((d) => d !== bestPair.d && d !== bestPair.d + 1) : null;
    }
    // Ties go to a different day for each person, so the days off rotate.
    const rot = (d) => (d - (k % 7) + 7) % 7;
    chosen ??= [...free].sort((a, b) => load[a] - load[b] || rot(b) - rot(a)).slice(0, need);
    // Start time for this person: the same each day when possible.
    for (const d of chosen.sort((a, b) => a - b)) {
      let cands = bestStarts(d);
      const pref = prefs[e.id];
      const inPref = cands.filter((c) => inStartWindow(c, pref));
      if (inPref.length) cands = inPref;
      let start;
      if (covered && cands.includes(ps)) start = ps;
      else if (covered) start = cands[cands.length - 1];
      else start = cands[Math.round((employees.length > 1 ? k / (employees.length - 1) : 0) * (cands.length - 1))];
      row[d] = fmtHM(start);
      load[d]++;
    }
    result[e.id] = row;
  });
  return result;
}

/**
 * @param rows      [{ id, name, priority, adjacent_off, days: (string|null)[7], pref?: { from, to } }]
 * @param prevRows  previous week's [{ id, days, offset }] for carry-over coverage and rest checks
 * @param names     day names for this week, starting with its first day
 */
export function analyze(team, rows, activeCount, prevRows = [], names = DAYS, { coverage: coverageMode = '247' } = {}) {
  const m = teamModel(team, Math.max(0, WEEKDAY_NAMES.indexOf(names[0])));
  // In "priority time only" weeks only priority time must be staffed; elsewhere 24/7.
  const priorityOnly = coverageMode === 'priority';
  const required = (x) => !priorityOnly || m.window[x] === 1;
  const prioDayCount = [0, 1, 2, 3, 4, 5, 6].filter(m.isPrio).length;
  const expectedDays = priorityOnly ? Math.min(WORK_DAYS, prioDayCount) : WORK_DAYS;
  const { base, lastEnd } = carryIn(m, prevRows);
  const count = Int32Array.from(base);
  for (const r of rows) {
    r.days.forEach((label, d) => {
      if (!label) return;
      const a = Math.floor((d * DAY_MIN + m.rel(parseHM(label))) / SLOT);
      for (let x = a; x < Math.min(WEEK, a + m.len); x++) count[x]++;
    });
  }

  // Lowest head-count within each hour of each schedule day (for the coverage heat strip; hour 0
  // starts at the week start time), and whether that hour touches priority time.
  const H = 60 / SLOT;
  const coverage = DAYS.map((_, d) =>
    Array.from({ length: 24 }, (_, h) => {
      let mn = Infinity;
      for (let q = 0; q < H; q++) mn = Math.min(mn, count[d * PER_DAY + h * H + q]);
      return mn;
    }),
  );
  const priorityHours = DAYS.map((_, d) => Array.from({ length: 24 }, (_, h) => m.window.subarray(d * PER_DAY + h * H, d * PER_DAY + (h + 1) * H).some(Boolean)));

  // Gaps in calendar terms: `day` is the calendar date index (0 = the week's first date; 7 = the date
  // after its last one, when the week starts after midnight). A gap is split at midnight.
  const gaps = [];
  let uncoveredSlots = 0;
  let from = -1;
  const T = m.T / SLOT;
  const close = (end) => {
    const day = Math.floor((from + T) / PER_DAY);
    const toSlot = end + T - day * PER_DAY;
    gaps.push({ day, from: fmtHM((from + T) * SLOT), to: toSlot === PER_DAY ? '24:00' : fmtHM(toSlot * SLOT) });
    from = -1;
  };
  for (let x = 0; x <= WEEK; x++) {
    if (from >= 0 && (x + T) % PER_DAY === 0) close(x); // midnight
    const low = x < WEEK && required(x) && count[x] < m.min;
    if (low) {
      uncoveredSlots++;
      if (from < 0) from = x;
    } else if (from >= 0) close(x);
  }

  let pwSum = 0;
  let pwSlots = 0;
  let pwMin = Infinity;
  for (let x = 0; x < WEEK; x++) {
    if (!m.window[x]) continue;
    pwSum += count[x];
    pwSlots++;
    pwMin = Math.min(pwMin, count[x]);
  }

  const issues = [];
  for (const r of rows) {
    const add = (message) => issues.push({ employee_id: r.id, name: r.name, message });
    const work = [];
    const off = [];
    r.days.forEach((label, d) => (label ? work : off).push(d));
    if (work.length !== expectedDays) add(`${work.length} working days (expected ${expectedDays})`);
    if (priorityOnly) {
      const outside = work.filter((d) => !m.isPrio(d));
      if (outside.length) add(`Works on ${outside.map((d) => names[d]).join(', ')}, which ${outside.length === 1 ? 'is not a priority day' : 'are not priority days'}`);
    }
    if ((!priorityOnly || prioDayCount === 7) && r.adjacent_off && off.length === 2 && off[1] - off[0] !== 1) {
      add(`Days off (${names[off[0]]}, ${names[off[1]]}) are not consecutive`);
    }
    if (r.pref) {
      const outside = work.filter((d) => !inStartWindow(parseHM(r.days[d]), r.pref));
      if (outside.length) {
        add(`Asked for shifts starting ${fmtHM(r.pref.from)}–${fmtHM(r.pref.to)} this week, but ${outside.map((d) => `${names[d]} starts ${r.days[d]}`).join(', ')}`);
      }
    }
    if (r.priority === 0) {
      const bad = work.filter((d) => m.isPrio(d) && m.overlapAt(d, m.rel(parseHM(r.days[d]))) < m.p0Need);
      if (bad.length) add(`Priority 0 but mostly outside priority time on ${bad.map((d) => names[d]).join(', ')}`);
    }
    let prevEndAt = lastEnd.get(r.id) ?? -Infinity;
    let prevLabel = 'last week';
    for (const d of work) {
      const start = d * DAY_MIN + m.rel(parseHM(r.days[d]));
      const rest = start - prevEndAt;
      if (rest < m.restMin) {
        add(`Only ${Math.max(0, rest / 60).toFixed(1).replace(/\.0$/, '')}h rest between ${prevLabel} and ${names[d]} (min ${team.min_rest_hours}h)`);
      }
      prevEndAt = start + m.lenMin;
      prevLabel = names[d];
    }
  }

  const warnings = [];
  const capacity = activeCount * WORK_DAYS * team.shift_hours;
  const needed = 168 * m.min;
  if (priorityOnly && !prioDayCount) warnings.push('This week has no priority days, so priority time only has nothing to cover. Check the team settings.');
  if (!priorityOnly && capacity < needed) {
    warnings.push(
      `Not enough hours for 24/7 coverage: ${activeCount} employees × ${WORK_DAYS} × ${team.shift_hours}h = ${capacity}h, but the week needs ${needed}h. Add ${Math.ceil((needed - capacity) / (WORK_DAYS * team.shift_hours))} more employee(s).`,
    );
  }

  return {
    mode: priorityOnly ? 'priority' : '247',
    coverage,
    priorityHours,
    gaps,
    uncoveredHours: uncoveredSlots / (60 / SLOT),
    fullCoverage: uncoveredSlots === 0,
    priorityWindow: pwSlots ? { avg: Math.round((pwSum / pwSlots) * 10) / 10, min: pwMin } : null,
    carriedOver: prevRows.length > 0,
    issues,
    warnings,
  };
}
