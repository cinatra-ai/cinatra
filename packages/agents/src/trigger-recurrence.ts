// The builder's choice for a repeated schedule, its next start, and the cron text
// where five fields say exactly the same. Pure functions without imports: the
// form, the server and the queue's repeat strategy all use them.

export type RecurringFrequency =
  | "daily"
  | "weekly"
  | "monthly"
  | "quarterly"
  | "yearly";

/**
 * The builder's selections for a recurring schedule — §VI's option row, as
 * data. Every field the scheduling step draws, and nothing it does not.
 */
export type RecurringConfig = {
  frequency: RecurringFrequency;
  /** days/weeks/months; always 1 for quarterly/yearly */
  interval: number;
  /** 0=Sun–6=Sat for weekly */
  weekdays: number[];
  /** 1–31 when monthlyMode === "date" */
  dayOfMonth: number;
  monthlyMode: "date" | "weekday";
  /** for monthlyMode === "weekday" */
  nthWeek: 1 | 2 | 3 | 4;
  /** 0=Sun–6=Sat for monthlyMode === "weekday" */
  monthlyWeekday: number;
  /** quarterly: start=Jan/Apr/Jul/Oct, end=Mar/Jun/Sep/Dec */
  quarterAnchor: "start" | "end";
  /** 1–12 for yearly */
  yearlyMonth: number;
  hour: number;
  minute: number;
};

export const WEEKDAY_LABELS = [
  "Sun",
  "Mon",
  "Tue",
  "Wed",
  "Thu",
  "Fri",
  "Sat",
] as const;
export const MONTH_LABELS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
] as const;
export const NTH_LABELS = ["1st", "2nd", "3rd", "4th"] as const;
export const Q_START_MONTHS = "1,4,7,10";
export const Q_END_MONTHS = "3,6,9,12";

/** The default selections the scheduling step opens with. */
export const DEFAULT_RECURRING_CONFIG: RecurringConfig = {
  frequency: "weekly",
  interval: 1,
  weekdays: [],
  dayOfMonth: 1,
  monthlyMode: "date",
  nthWeek: 1,
  monthlyWeekday: 0,
  quarterAnchor: "start",
  yearlyMonth: 1,
  hour: 9,
  minute: 0,
};

export function buildCron(c: RecurringConfig): string | null {
  const time = `${c.minute} ${c.hour}`;
  if (c.frequency === "daily") return c.interval === 1 ? `${time} * * *` : null;
  if (c.frequency === "weekly") {
    const days = [...c.weekdays].sort((a, b) => a - b).join(",");
    return c.interval === 1 && days ? `${time} * * ${days}` : null;
  }
  if (c.monthlyMode === "weekday") return null;
  const date = `${time} ${c.dayOfMonth}`;
  if (c.frequency === "monthly") return c.interval === 1 ? `${date} * *` : null;
  if (c.frequency === "yearly") return `${date} ${c.yearlyMonth} *`;
  return `${date} ${c.quarterAnchor === "end" ? Q_END_MONTHS : Q_START_MONTHS} *`;
}

/**
 * The day of month that a date cron's day field names (cinatra#4377, #4407). A
 * day written in digits is read as it is. Any other field (a list, a range or
 * a step) keeps the earlier approximate reading: the number it starts with, or
 * the 1st when it names no number (the every-N-days limit the tests pin).
 * Either way the day must be one that some month has, 1 to 31: `0`, `32`,
 * `99` or a list such as `32,33` is no selection the form can draw, so the
 * cron is not read back (null), rather than drawn as a day with no option. A
 * saved day 29-31 is read back as it is.
 *
 * EVERY ELEMENT OF A LIST, A RANGE OR A STEP IS CHECKED (cinatra#4407), not
 * only the first: every number that an element writes in digits before any
 * `/` must be 1-31, and an element that starts with a `-` or `+` sign is no
 * day. So `0 9 0,15 * *`, `0 9 0-5 * *`, `0 9 1,32 * *`, `0 9 1,-5 * *`,
 * `0 9 5,-1 * *` and `0 9 +5 * *` are not read back. The count after a `/` is
 * a step, not a day, and is not checked (`1-20/45` reads as the 1st). The day
 * that is read is held to 1-31 as a last guard: a field that starts with a
 * minus (`-5`, `-1,15`) is refused by the sign check before it, and would
 * otherwise read as a negative day. A field whose day part has no digit (an
 * every-N-days step, `L`, `?`) still reads as the 1st.
 */
function dateCronDay(domStr: string): number | null {
  if (/^\d+$/.test(domStr)) {
    const day = Number(domStr);
    return day >= 1 && day <= 31 ? day : null;
  }
  for (const element of domStr.split(",")) {
    const base = element.split("/")[0];
    if (/^[+-]/.test(base)) return null;
    for (const digits of base.match(/\d+/g) ?? []) {
      const n = Number(digits);
      if (n < 1 || n > 31) return null;
    }
  }
  const day = parseInt(domStr, 10) || 1;
  return day >= 1 && day <= 31 ? day : null;
}

/** Cron → the selections that would have produced it (best effort). */
export function parseCronToRecurring(cron: string): Partial<RecurringConfig> | null {
  const parts = cron.trim().split(/\s+/);
  if (parts.length !== 5) return null;
  const [minStr, hrStr, domStr, monthStr, dowStr] = parts;
  const minute = parseInt(minStr, 10);
  const hour = parseInt(hrStr, 10);
  if (isNaN(minute) || isNaN(hour)) return null;

  const rangeMatch = /^(\d+)-(\d+)$/.exec(domStr);
  const nthWeekFromRange = (start: number): 1 | 2 | 3 | 4 =>
    Math.min(4, Math.ceil(start / 7)) as 1 | 2 | 3 | 4;

  // Quarterly Nth-weekday: "1-7 1,4,7,10 1"
  if (rangeMatch && (monthStr === Q_START_MONTHS || monthStr === Q_END_MONTHS)) {
    // A day-of-week of `*` names no weekday, so the day range is the only day
    // this cron names: both of its ends are held to 1-31, as a date cron's are
    // (cinatra#4407). `0 9 32-40 1,4,7,10 *` and `0 9 0-5 1,4,7,10 *` are not
    // read back; `0 9 1-7 1,4,7,10 *` keeps its reading. With a day-of-week
    // (`0 9 32-40 1,4,7,10 1`) the day range is not checked.
    if (dowStr === "*" && dateCronDay(domStr) === null) return null;
    const nthWeek = nthWeekFromRange(parseInt(rangeMatch[1], 10));
    return {
      frequency: "quarterly",
      quarterAnchor: monthStr === Q_END_MONTHS ? "end" : "start",
      monthlyMode: "weekday",
      nthWeek,
      monthlyWeekday: parseInt(dowStr, 10) || 0,
      hour,
      minute,
      weekdays: [],
      dayOfMonth: 1,
    };
  }
  // Quarterly date: "1 1,4,7,10 *"
  if (
    domStr !== "*" &&
    (monthStr === Q_START_MONTHS || monthStr === Q_END_MONTHS) &&
    dowStr === "*"
  ) {
    const dayOfMonth = dateCronDay(domStr);
    if (dayOfMonth === null) return null;
    return {
      frequency: "quarterly",
      quarterAnchor: monthStr === Q_END_MONTHS ? "end" : "start",
      monthlyMode: "date",
      dayOfMonth,
      hour,
      minute,
      weekdays: [],
    };
  }
  // Yearly Nth-weekday: "1-7 6 0"
  const singleMonth = /^\d+$/.test(monthStr) ? parseInt(monthStr, 10) : NaN;
  if (rangeMatch && !isNaN(singleMonth) && dowStr !== "*") {
    const nthWeek = nthWeekFromRange(parseInt(rangeMatch[1], 10));
    return {
      frequency: "yearly",
      yearlyMonth: singleMonth,
      monthlyMode: "weekday",
      nthWeek,
      monthlyWeekday: parseInt(dowStr, 10) || 0,
      hour,
      minute,
      weekdays: [],
      dayOfMonth: 1,
    };
  }
  // Yearly date: "25 12 *"
  if (domStr !== "*" && !isNaN(singleMonth) && dowStr === "*") {
    const dayOfMonth = dateCronDay(domStr);
    if (dayOfMonth === null) return null;
    return {
      frequency: "yearly",
      yearlyMonth: singleMonth,
      monthlyMode: "date",
      dayOfMonth,
      hour,
      minute,
      weekdays: [],
    };
  }
  // Monthly Nth-weekday: "1-7 * 0"
  if (rangeMatch && monthStr === "*" && dowStr !== "*") {
    const nthWeek = nthWeekFromRange(parseInt(rangeMatch[1], 10));
    return {
      frequency: "monthly",
      monthlyMode: "weekday",
      nthWeek,
      monthlyWeekday: parseInt(dowStr, 10) || 0,
      hour,
      minute,
      weekdays: [],
      dayOfMonth: 1,
    };
  }
  // Monthly date: "3 * *" or "3 */2 *"
  if (domStr !== "*" && dowStr === "*") {
    const mMatch = /^\*\/(\d+)$/.exec(monthStr);
    const dayOfMonth = dateCronDay(domStr);
    if (dayOfMonth === null) return null;
    return {
      frequency: "monthly",
      monthlyMode: "date",
      interval: mMatch ? parseInt(mMatch[1], 10) : 1,
      dayOfMonth,
      hour,
      minute,
      weekdays: [],
    };
  }
  // Weekly
  if (monthStr === "*" && dowStr !== "*") {
    return {
      frequency: "weekly",
      interval: 1,
      hour,
      minute,
      weekdays: dowStr
        .split(",")
        .map(Number)
        .filter((n) => !isNaN(n)),
    };
  }
  // Daily
  const dMatch = /^\*\/(\d+)$/.exec(domStr);
  return {
    frequency: "daily",
    interval: dMatch ? parseInt(dMatch[1], 10) : 1,
    hour,
    minute,
    weekdays: [],
  };
}

// ---------------------------------------------------------------------------
// Validation + normalisation (the proposal's untrusted-input boundary)
// ---------------------------------------------------------------------------

/**
 * Coerce an untrusted selection object into a valid `RecurringConfig`, or
 * `null` when a field is out of range.
 *
 * The proposal's selections arrive from a MODEL tool call, so "out of range" is
 * an ordinary case rather than a programming error: `null` means the producer
 * refuses to mint the card. Every bound here is the same one the form's own
 * controls impose, so a proposal can never express a schedule the reader could
 * not have built themselves — which is what makes Confirm an honest act.
 */
export function normalizeRecurringConfig(input: unknown): RecurringConfig | null {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return null;
  const raw = input as Record<string, unknown>;

  const frequency = raw.frequency;
  if (
    frequency !== "daily" &&
    frequency !== "weekly" &&
    frequency !== "monthly" &&
    frequency !== "quarterly" &&
    frequency !== "yearly"
  ) {
    return null;
  }

  const int = (value: unknown, fallback: number): number =>
    typeof value === "number" && Number.isInteger(value) ? value : fallback;

  const hour = int(raw.hour, DEFAULT_RECURRING_CONFIG.hour);
  const minute = int(raw.minute, DEFAULT_RECURRING_CONFIG.minute);
  if (hour < 0 || hour > 23) return null;
  if (minute < 0 || minute > 59) return null;

  // Quarterly/yearly are anchored, so their interval is always 1 (the form
  // hides the control); daily/weekly/monthly accept 1..52 like the input does.
  const rawInterval = int(raw.interval, 1);
  const interval =
    frequency === "quarterly" || frequency === "yearly" ? 1 : rawInterval;
  if (interval < 1 || interval > 52) return null;

  const weekdaysRaw = Array.isArray(raw.weekdays) ? raw.weekdays : [];
  const weekdays = Array.from(
    new Set(
      weekdaysRaw.filter(
        (d): d is number => typeof d === "number" && Number.isInteger(d) && d >= 0 && d <= 6,
      ),
    ),
  ).sort((a, b) => a - b);
  // Stored weekly choices name their days explicitly.
  if (frequency === "weekly" && weekdays.length === 0) return null;
  if (weekdaysRaw.length !== weekdays.length) return null;

  const monthlyMode = raw.monthlyMode === "weekday" ? "weekday" : "date";
  const dayOfMonth = int(raw.dayOfMonth, DEFAULT_RECURRING_CONFIG.dayOfMonth);
  if (dayOfMonth < 1 || dayOfMonth > 31) return null;
  const nthWeekRaw = int(raw.nthWeek, 1);
  if (nthWeekRaw < 1 || nthWeekRaw > 4) return null;
  const monthlyWeekday = int(raw.monthlyWeekday, DEFAULT_RECURRING_CONFIG.monthlyWeekday);
  if (monthlyWeekday < 0 || monthlyWeekday > 6) return null;
  const yearlyMonth = int(raw.yearlyMonth, DEFAULT_RECURRING_CONFIG.yearlyMonth);
  if (yearlyMonth < 1 || yearlyMonth > 12) return null;
  const quarterAnchor = raw.quarterAnchor === "end" ? "end" : "start";

  return {
    frequency,
    interval,
    weekdays,
    dayOfMonth,
    monthlyMode,
    nthWeek: nthWeekRaw as 1 | 2 | 3 | 4,
    monthlyWeekday,
    quarterAnchor,
    yearlyMonth,
    hour,
    minute,
  };
}

function timeOfDay(c: RecurringConfig): string {
  return `${String(c.hour).padStart(2, "0")}:${String(c.minute).padStart(2, "0")}`;
}

function everyN(n: number, unit: string): string {
  return n === 1 ? `Every ${unit}` : `Every ${n} ${unit}s`;
}

/**
 * The plain-language line §VI's SETTLED card draws next to "Schedule" ("Every
 * weekday at 9:00 AM" in the spec's example).
 *
 * Deliberately derived from the SELECTIONS rather than from the cron string:
 * the settled card is meant to read back what the reader confirmed, and a
 * cron-to-prose renderer would be a second, drift-prone description of the same
 * thing. The stored schedule determines the starts.
 */
export function describeRecurrence(c: RecurringConfig): string {
  const at = ` at ${timeOfDay(c)}`;
  switch (c.frequency) {
    case "daily":
      return `${everyN(c.interval, "day")}${at}`;
    case "weekly": {
      const days = [...c.weekdays].sort((a, b) => a - b);
      const isWeekdays =
        days.length === 5 && days.every((d, i) => d === i + 1);
      const isEveryDay = days.length === 7;
      const label = isEveryDay
        ? "day"
        : isWeekdays
          ? "weekday"
          : days.map((d) => WEEKDAY_LABELS[d]).join(", ");
      if (c.interval === 1 && (isWeekdays || isEveryDay)) {
        return `Every ${label}${at}`;
      }
      return `${everyN(c.interval, "week")} on ${label}${at}`;
    }
    case "monthly": {
      const which =
        c.monthlyMode === "weekday"
          ? `the ${NTH_LABELS[c.nthWeek - 1]} ${WEEKDAY_LABELS[c.monthlyWeekday]}`
          : `day ${c.dayOfMonth}`;
      return `${everyN(c.interval, "month")} on ${which}${at}`;
    }
    case "quarterly": {
      const months = (c.quarterAnchor === "end" ? Q_END_MONTHS : Q_START_MONTHS)
        .split(",")
        .map((m) => MONTH_LABELS[parseInt(m, 10) - 1])
        .join(", ");
      const which =
        c.monthlyMode === "weekday"
          ? `the ${NTH_LABELS[c.nthWeek - 1]} ${WEEKDAY_LABELS[c.monthlyWeekday]}`
          : `day ${c.dayOfMonth}`;
      return `Every quarter (${months}) on ${which}${at}`;
    }
    case "yearly": {
      const month = MONTH_LABELS[c.yearlyMonth - 1];
      const which =
        c.monthlyMode === "weekday"
          ? `the ${NTH_LABELS[c.nthWeek - 1]} ${WEEKDAY_LABELS[c.monthlyWeekday]} of ${month}`
          : `${month} ${c.dayOfMonth}`;
      return `Every year on ${which}${at}`;
    }
  }
}

// ---------------------------------------------------------------------------
// THE ARMED SCHEDULER FORM'S OWN ROWS, MOVED BY A DESCRIBED CHANGE
// (cinatra#2934, lifecycle-b W5c — the armed-trigger tab).
//
// THE PLAN'S SENTENCE THIS EXISTS FOR (§X, the schedule reading): "Fills the
// scheduler form's own rows — when the run starts, its time, its timezone —
// whether the schedule is being set for the first time or changed once it
// stands. The person presses the form's own button."
//
// "ONCE IT STANDS" IS THIS SECTION. The scheduling STEP holds its rows as a
// react-hook-form state and moves them with `applyScheduleValues`; the ARMED
// card holds them as ONE §VI selection and moves them with `setDraft`. Same
// rows, two shapes — so the placement rule is written ONCE, against the
// selection, and both the browser that must show the change and the server that
// must save it read it from the same function. A second implementation on
// either side is exactly the drift §VI's "the builder's selections are what the
// reader sees and confirms" rules out.
//
// AND IT LIVES HERE, IN THE VOCABULARY, rather than in a leaf of its own — for
// the reason this module already exists: it is the ONE module that says what a
// selection means, and the placement rule is selection semantics. It is also a
// measurement: the four routes carrying LOCKED first-party-graph budgets
// (`/api/mcp`, `/api/a2a`, `/api/llm-bridge`, `/chat`) already reach this
// module, so nothing new lands on any of them.
//
// The §VI selection is typed STRUCTURALLY through `RecurringConfig` — this
// package is the one that owns the vocabulary and must keep no edge onto the
// view layer, exactly as `SavedScheduleSelection` in the trigger service does.
// ---------------------------------------------------------------------------

/** §VI's selection rows, as this module sees them — the discriminated schedule
 *  the armed card draws. Mirrors `ProposedSchedule` in the protocol package. */
export type ArmedScheduleSelection =
  | { kind: "immediate" }
  | { kind: "scheduled"; runAt: string; timezone: string }
  | { kind: "recurring"; selection: RecurringConfig; timezone: string };

/**
 * The recurrence rows the scheduler form draws, by the names the form's own
 * schema declares. The list is the selection's own keys — never a second
 * spelling of them.
 */
export const ARMED_SCHEDULE_RECURRENCE_ROWS: readonly (keyof RecurringConfig)[] =
  Object.keys(DEFAULT_RECURRING_CONFIG) as (keyof RecurringConfig)[];

/**
 * WHAT THE ARMED FORM'S ROWS ARE HOLDING, as the fill road's closed set sees
 * them.
 *
 * Read from the SELECTIONS the card is drawing — which the resolver reads back
 * off the installed trigger row — rather than from the row a second time, so
 * "what the fields show" has one source and a fill that changes nothing is
 * dropped against exactly what the person can see.
 */
export function armedScheduleFormValues(
  schedule: ArmedScheduleSelection,
): Record<string, unknown> {
  if (schedule.kind === "immediate") return { triggerType: "immediate" };
  if (schedule.kind === "scheduled") {
    return {
      triggerType: "scheduled",
      // The row is a local `YYYY-MM-DDTHH:mm` box, which is what the card's own
      // datetime-local control holds and what a fill has to match to read as
      // "no change".
      scheduledAt: schedule.runAt.replace(" ", "T").slice(0, 16),
      timezone: schedule.timezone,
    };
  }
  return { triggerType: "recurring", timezone: schedule.timezone, ...schedule.selection };
}

/** Kept only when the placed value is a value the control could actually hold. */
function num(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function coerceSelection(
  base: RecurringConfig,
  values: Record<string, unknown>,
): RecurringConfig {
  const next: RecurringConfig = { ...base };
  if (typeof values.frequency === "string") {
    next.frequency = values.frequency as RecurringConfig["frequency"];
  }
  const interval = num(values.interval);
  if (interval !== undefined) next.interval = interval;
  if (Array.isArray(values.weekdays)) {
    next.weekdays = values.weekdays.filter((d): d is number => typeof d === "number");
  }
  const dayOfMonth = num(values.dayOfMonth);
  if (dayOfMonth !== undefined) next.dayOfMonth = dayOfMonth;
  if (values.monthlyMode === "date" || values.monthlyMode === "weekday") {
    next.monthlyMode = values.monthlyMode;
  }
  const nthWeek = num(values.nthWeek);
  if (nthWeek !== undefined) next.nthWeek = nthWeek as RecurringConfig["nthWeek"];
  const monthlyWeekday = num(values.monthlyWeekday);
  if (monthlyWeekday !== undefined) next.monthlyWeekday = monthlyWeekday;
  if (values.quarterAnchor === "start" || values.quarterAnchor === "end") {
    next.quarterAnchor = values.quarterAnchor;
  }
  const yearlyMonth = num(values.yearlyMonth);
  if (yearlyMonth !== undefined) next.yearlyMonth = yearlyMonth;
  const hour = num(values.hour);
  if (hour !== undefined) next.hour = hour;
  const minute = num(values.minute);
  if (minute !== undefined) next.minute = minute;
  return next;
}

/**
 * Move the armed form's rows by the values a fill placed in them.
 *
 * THE SAME WRITE THE FORM'S OWN CONTROLS MAKE — row for row, and in the same
 * order the scheduling step's `applyScheduleValues` makes it, so a described
 * change lands identically whether the person is arming a schedule for the
 * first time or changing one that stands:
 *
 *   · a repeat row described WITHOUT naming the kind IS the recurring row; a
 *     message that named a kind keeps the one it named;
 *   · the timezone is the one that was placed, else the one the form is already
 *     showing — never the server's, and never the browser's guessed at here;
 *   · a row the placed values cannot express is left exactly as it stood. A
 *     one-off asked for with no moment to run at has no `Run at` to show, and a
 *     form that silently invented one would be showing a time nobody chose.
 *
 * PURE and total: it returns a §VI selection the card can draw and the save road
 * can validate, or the one it was given.
 */
export function applyArmedScheduleFill(
  current: ArmedScheduleSelection,
  values: Record<string, unknown>,
): ArmedScheduleSelection {
  const touchesRecurrence = ARMED_SCHEDULE_RECURRENCE_ROWS.some(
    (row) => values[row] !== undefined,
  );
  const named =
    values.triggerType === "immediate" ||
    values.triggerType === "scheduled" ||
    values.triggerType === "recurring"
      ? values.triggerType
      : null;
  const kind = named ?? (touchesRecurrence ? "recurring" : current.kind);

  const timezone =
    typeof values.timezone === "string" && values.timezone.length > 0
      ? values.timezone
      : current.kind === "immediate"
        ? "UTC"
        : current.timezone;

  if (kind === "immediate") return { kind: "immediate" };

  if (kind === "scheduled") {
    const placed =
      typeof values.scheduledAt === "string" && values.scheduledAt.length > 0
        ? values.scheduledAt.replace(" ", "T").slice(0, 16)
        : null;
    const runAt = placed ?? (current.kind === "scheduled" ? current.runAt : null);
    // NOTHING TO SHOW, SO NOTHING MOVES. See the note above: an invented moment
    // would be a time the person never chose.
    if (!runAt) return current;
    return { kind: "scheduled", runAt, timezone };
  }

  const base: RecurringConfig =
    current.kind === "recurring" ? current.selection : { ...DEFAULT_RECURRING_CONFIG };
  return { kind: "recurring", selection: coerceSelection(base, values), timezone };
}

// ---------------------------------------------------------------------------
// AND THE SENTENCES A SCHEDULE THAT CANNOT BE CHANGED IS EXPLAINED WITH
// (cinatra#2934, the armed-schedule change road).
//
// WHY THEY LIVE HERE, of all places. They were declared beside the write guard
// that chooses between them, which is where the CHOICE belongs — but the card
// now has to DRAW one: plan (A) §7.2 requires a schedule that has fired to
// answer that it can no longer be changed, with the form locked, rather than to
// withdraw its floor and say nothing. The card is a client component, and
// pulling the trigger service into it would pull the store, the scheduler and
// the whole write perimeter onto every surface that draws a schedule.
//
// THIS MODULE IS ALREADY BOTH SIDES' — it is the one place that says what a
// placed value does to a §VI selection, imported by the card and by the service
// alike, and it imports nothing itself. Putting the strings here is therefore
// ONE definition with no new module on anybody's graph (the four locked routes
// carry a first-party budget; a leaf of their own would have cost each of them
// one). `trigger-service.ts` re-exports the table under its own name, so every
// existing reader keeps its import.
// ---------------------------------------------------------------------------

/** What the card says when the schedule can no longer be changed. Reader-facing
 *  copy: it names the state and what to do instead, exactly as the immediate
 *  ladder's refusals do. */
export const SAVE_SCHEDULE_REFUSALS = {
  noTrigger:
    "There is no armed schedule on this run to change.",
  released:
    "This trigger has already been released — its steps are eligible now, so there is no schedule left to change.",
  firedOneOff:
    "This one-off schedule has already run. Ask for a new schedule instead of changing this one.",
  immediate:
    "\u201cRun right after setup\u201d starts the run now rather than scheduling it, so it is not a change you can save here. Set a time or a recurrence instead.",
  /**
   * The schedule is still being INSTALLED (cinatra#2934, the armed-trigger
   * tab's window). The write guard below deliberately says nothing about this
   * state — the installer exposes a schedule to the scheduler BEFORE it marks
   * the intent done, so refusing a write on it would take away an operation the
   * server is still granting. `canSaveInstalled` DOES withhold **Save changes**
   * for it, so a surface that has to explain a withheld control needs the
   * sentence, and it belongs in this table with the others rather than in a
   * second one.
   */
  arming:
    "This schedule is still being installed, so it can't be changed yet. Try again in a moment.",
  /** cinatra#2972 — the schedule was stopped with **Cancel schedule**. */
  stopped:
    "This schedule was stopped, so it can't be changed. Ask for a new schedule instead of changing this one.",
  /** cinatra#3004 — a schedule that is OVER, asked to be REMOVED rather than
   *  changed. The row is the record of the ending, so it stays. */
  overCannotRemove:
    "This run's schedule is over, so it can't be changed or removed. Start a new run to schedule it again.",
  /**
   * THE CARD IS NOT THIS PERSON'S TO CHANGE (cinatra#2934, the fourth graded
   * capture). Plan (A) §7.1: "Who may do what: Cancel is the run's owner or an
   * administrator." Plan (A) §1.2: a card a person "may see but not act on" is
   * "drawn in full with its buttons disabled and the reason on the card" — so
   * this is a REASON, drawn beside a dead control, never an absence.
   *
   * It says whose it is in the only terms that are true and disclose nothing:
   * the run belongs to somebody else. The fourth capture caught a second person
   * on somebody else's card being answered with the OWNER's sentences instead —
   * the fields-do-not-exist one, the nothing-placed one, and once "Saved." on a
   * record that never moved.
   */
  notYours:
    "This run belongs to someone else, so you can't change its schedule here. Ask the person who started the run, or an administrator.",
  /** cinatra#2981 — another writer (a **Cancel schedule**, or another save)
   *  held the trigger claim for longer than this call would wait. Nothing was
   *  written, so the reader's schedule is exactly as they left it. */
  busy:
    "Something else is changing this schedule right now. Nothing was changed — please try again in a moment.",
} as const;

/**
 * MAY THIS PERSON CHANGE THIS RUN'S SCHEDULE? (cinatra#2934, the fourth graded
 * capture.)
 *
 * ONE PREDICATE, READ BY EVERY SIDE. Plan (A) §7.1 gives the schedule its own
 * answer — "Cancel is the run's owner or an administrator" — and the write has
 * always enforced exactly that. Nothing ELSE did: `canSaveInstalled` asks about
 * the SCHEDULE (arming, stopped, released, still in the future) and nothing
 * about the person, so the card drew a live **Save changes** for a second
 * person, the window placed their described change into the owner's rows, and
 * the only thing that refused was the write at the very end.
 *
 * So the rule lives here, beside the sentences, in the one module both the card
 * and the service already import and which imports nothing itself. The write's
 * own guard now reads it too, so the surface and the write cannot disagree
 * about who may act.
 *
 * FAIL-CLOSED ON AN UNOWNED RUN, exactly as the write has always been: a run
 * with no owner needs an administrator, because a trigger has permanent
 * effects and "nobody owns it" is not "everybody may change it".
 */
export function mayChangeRunSchedule(input: {
  readonly actorUserId: string | null | undefined;
  readonly isAdmin: boolean;
  readonly runOwnerId: string | null | undefined;
}): boolean {
  if (input.isAdmin) return true;
  if (!input.actorUserId) return false;
  if (!input.runOwnerId) return false;
  return input.runOwnerId === input.actorUserId;
}

/**
 * WHICH OF THOSE SENTENCES A CARD THAT IS OVER DRAWS (cinatra#2934; plan (A)
 * §7.2 — "once a run set to Run right after setup or Schedule for later has
 * fired, its schedule cannot be changed any more").
 *
 * WHY THE CARD CHOOSES RATHER THAN RELAYING THE GUARD'S CHOICE. The write guard
 * asks a TRIGGER ROW and answers with the first refusal that row earns, in the
 * order that keeps the write safe — a released stamp is its second question, so
 * a one-off that has fired comes back as `released`, whose wording is about the
 * trigger and its held steps. The card is not explaining a refused write; it is
 * explaining, to the person looking at the form, why the form is locked. So it
 * names the state THEY can see, from this same table: a one-off that has run, a
 * schedule that was stopped, or a run whose schedule is simply over. Both sides
 * refuse, both sides draw from one table, and neither invents a sentence.
 *
 * ITS WORDING IS THE SCHEDULE'S, THROUGHOUT — no reading here says "trigger",
 * which is the surface rule the agent page's own suite pins.
 */
export function frozenScheduleReason(input: {
  readonly triggerType?: string | null;
  readonly stopped?: boolean;
  readonly released?: boolean;
}): string {
  if (input.stopped) return SAVE_SCHEDULE_REFUSALS.stopped;
  if (input.triggerType === "scheduled") return SAVE_SCHEDULE_REFUSALS.firedOneOff;
  return SAVE_SCHEDULE_REFUSALS.overCannotRemove;
}

/** A choice reduced to the fields its own kind uses. */
type ScheduleChoice = Pick<RecurringConfig, "frequency" | "hour" | "minute"> & Partial<RecurringConfig>;

export type Recurrence = { selection: ScheduleChoice; setOn: string };

/** What a row holds: no choice, a choice, or one that cannot be read. */
export type StoredRecurrence = Recurrence | "unreadable" | null;

/** Both comparing and storing use this, so a hidden field never counts. */
export function ownFields(c: ScheduleChoice): ScheduleChoice {
  const day = c.monthlyMode === "weekday"
    ? { monthlyMode: c.monthlyMode, nthWeek: c.nthWeek, monthlyWeekday: c.monthlyWeekday }
    : { monthlyMode: c.monthlyMode, dayOfMonth: c.dayOfMonth };
  const time = { hour: c.hour, minute: c.minute };
  switch (c.frequency) {
    case "daily": return { frequency: c.frequency, interval: c.interval, ...time };
    case "weekly":
      return { frequency: c.frequency, interval: c.interval, weekdays: [...(c.weekdays ?? [])].sort((a, b) => a - b), ...time };
    case "monthly": return { frequency: c.frequency, interval: c.interval, ...day, ...time };
    case "quarterly": return { frequency: c.frequency, quarterAnchor: c.quarterAnchor, ...day, ...time };
    case "yearly": return { frequency: c.frequency, yearlyMonth: c.yearlyMonth, ...day, ...time };
  }
}

/** The form's own default, and only the form's: a weekly choice without a day is Monday. */
export function fillFormDefaults(c: RecurringConfig): RecurringConfig {
  return c.frequency === "weekly" && c.weekdays.length === 0 ? { ...c, weekdays: [1] } : c;
}

const FIELD_NAMES: Record<keyof RecurringConfig | "setOn", string> = {
  setOn: "start date",
  frequency: "frequency", interval: "interval", weekdays: "weekday", dayOfMonth: "day of the month",
  monthlyMode: "kind of day (date or weekday)", nthWeek: "week of the month", monthlyWeekday: "weekday",
  quarterAnchor: "start or end of the quarter", yearlyMonth: "month", hour: "hour", minute: "minute",
};

function wrongField(input: unknown): keyof RecurringConfig | null {
  const c = (input ?? {}) as Partial<RecurringConfig>;
  const integer = (n: unknown, min: number, max: number) =>
    typeof n === "number" && Number.isInteger(n) && n >= min && n <= max;
  switch (c.frequency) {
    case "daily":
    case "weekly":
    case "monthly":
      if (!integer(c.interval, 1, 52)) return "interval";
      break;
    case "quarterly":
      if (c.quarterAnchor !== "start" && c.quarterAnchor !== "end") return "quarterAnchor";
      break;
    case "yearly":
      if (!integer(c.yearlyMonth, 1, 12)) return "yearlyMonth";
      break;
    default: return "frequency";
  }
  if (c.frequency === "weekly") {
    const days = c.weekdays;
    if (!Array.isArray(days) || !days.length || new Set(days).size !== days.length ||
        !Array.from(days).every(d => integer(d, 0, 6))) return "weekdays";
  } else if (c.frequency !== "daily") {
    if (c.monthlyMode === "weekday") {
      if (!integer(c.nthWeek, 1, 4)) return "nthWeek";
      if (!integer(c.monthlyWeekday, 0, 6)) return "monthlyWeekday";
    } else if (c.monthlyMode !== "date") return "monthlyMode";
    else if (!integer(c.dayOfMonth, 1, 31)) return "dayOfMonth";
  }
  if (!integer(c.hour, 0, 23)) return "hour";
  if (!integer(c.minute, 0, 59)) return "minute";
  return null;
}

type Verdict = { error: string } | { next: number; recurrence: Recurrence };

export function judgeRecurrence(
  input: { selection: unknown } | { recurrence: unknown }, timezone: unknown, now: number,
): Verdict {
  try {
    const stored = "recurrence" in input;
    const raw = stored ? input.recurrence as Partial<Recurrence> | null : input;
    const field = wrongField(raw?.selection);
    if (field) return { error: `The schedule has no valid ${FIELD_NAMES[field]}.` };
    if (typeof timezone !== "string") return { error: "The schedule has no valid time zone." };
    const local = wallClock(timezone);
    const recurrence = stored ? readRecurrence(raw) : {
      selection: ownFields(input.selection as ScheduleChoice),
      setOn: new Date(local(now)).toISOString().slice(0, 10),
    };
    if (!recurrence) return { error: `The schedule has no valid ${FIELD_NAMES.setOn}.` };
    const next = nextRecurrenceStart(recurrence, timezone, now);
    return next === null
      ? { error: "The schedule never starts: no year has this date." }
      : { next, recurrence };
  } catch {
    return { error: "The schedule has no valid time zone." };
  }
}

const DAY = 86400000;
const PREFIX = "cinatra-recurrence:";

export function readRecurrence(value: unknown): Recurrence | null {
  if (!value || typeof value !== "object") return null;
  const { selection, setOn } = value as Recurrence;
  if (typeof setOn !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(setOn)) return null;
  const date = new Date(setOn);
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== setOn) return null;
  return wrongField(selection) ? null : { selection: ownFields(selection), setOn };
}

const BOTH = "A schedule cannot have both a cron expression and a recurrence.";

export function readStoredRecurrence(value: unknown, timezone: string, cronExpression?: string | null): {
  recurrence: StoredRecurrence; error: string | null;
} {
  if (cronExpression && value == null) return { recurrence: null, error: null };
  if (cronExpression != null && value != null) return { recurrence: "unreadable", error: BOTH };
  const result = judgeRecurrence({ recurrence: value }, timezone, Date.now());
  return "error" in result
    ? { recurrence: value == null ? null : "unreadable", error: result.error }
    : { recurrence: result.recurrence, error: null };
}

export function storedRecurrenceError(row: {
  recurrenceError?: string | null; recurrence?: StoredRecurrence; timezone: string; cronExpression: string | null;
}) {
  if (row.recurrenceError !== undefined) return row.recurrenceError;
  return readStoredRecurrence(row.recurrence, row.timezone, row.cronExpression).error;
}

export function assertSingleSchedule(row: {
  cronExpression?: string | null; recurrence?: StoredRecurrence; timezone?: string;
}) {
  if (row.cronExpression != null && row.recurrence != null) {
    throw new Error(BOTH);
  }
  if (row.recurrence != null && !row.timezone) {
    throw new Error("The schedule has no valid time zone.");
  }
}

export function recurringToolFields(row: {
  triggerType: string; cronExpression: string | null; recurrence?: StoredRecurrence;
}) {
  if (row.triggerType !== "recurring" || row.cronExpression) return {};
  return { repeats: describeStoredRecurrence(row.recurrence) };
}

export function describeStoredRecurrence(value: StoredRecurrence | undefined) {
  const choice = readRecurrence(value);
  return choice
    ? describeRecurrence({ ...DEFAULT_RECURRING_CONFIG, ...choice.selection })
    : "On its recurring schedule";
}

export function recurrencePattern(recurrence: Recurrence): string {
  return PREFIX + JSON.stringify(recurrence);
}

function readRecurrencePattern(pattern: string): Recurrence | null {
  try {
    return pattern.startsWith(PREFIX) ? readRecurrence(JSON.parse(pattern.slice(PREFIX.length))) : null;
  } catch {
    return null;
  }
}

// UTC fields represent local calendar fields until we apply the zone offset.
function wallClock(timeZone: string) {
  const formatter = new Intl.DateTimeFormat("en-GB", {
    timeZone, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
  });
  return (ms: number) => {
    const parts = Object.fromEntries(formatter.formatToParts(ms).map(p => [p.type, Number(p.value)]));
    return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
  };
}

export function sameSelection(left: ScheduleChoice, right: ScheduleChoice): boolean {
  return JSON.stringify(ownFields(left)) === JSON.stringify(ownFields(right));
}

export function storedSchedule(
  choice: Recurrence, timezone: string,
  previous?: { recurrence?: StoredRecurrence; timezone: string } | null,
): { cronExpression: string; recurrence: null } | { cronExpression: null; recurrence: Recurrence } {
  const cronExpression = buildCron({ ...DEFAULT_RECURRING_CONFIG, ...choice.selection });
  if (cronExpression) return { cronExpression, recurrence: null };
  const old = previous?.timezone === timezone && readRecurrence(previous.recurrence);
  const selection = ownFields(choice.selection);
  const setOn = old && sameSelection(old.selection, selection) ? old.setOn : choice.setOn;
  return { cronExpression: null, recurrence: { selection, setOn } };
}

function instantAt(wall: number, local: (ms: number) => number) {
  // Try both offsets. A fold takes the earlier match. A gap uses the pre-change offset.
  const before = wall - (local(wall - DAY) - (wall - DAY));
  const after = wall - (local(wall + DAY) - (wall + DAY));
  if (before === after) return before;
  const first = Math.min(before, after);
  return local(first) === wall ? first : Math.max(before, after);
}

export function nextRecurrenceStart(recurrence: Recurrence, timezone: string, afterMs: number): number | null {
  const valid = readRecurrence(recurrence);
  if (!valid || !timezone || !Number.isFinite(afterMs)) return null;
  const { setOn } = valid;
  const c: RecurringConfig = { ...DEFAULT_RECURRING_CONFIG, ...valid.selection };
  const anchor = Date.parse(setOn);
  let local: ReturnType<typeof wallClock>;
  try {
    local = wallClock(timezone);
  } catch {
    return null;
  }
  const start = Math.max(anchor, Math.floor(local(afterMs) / DAY) * DAY);
  const time = (c.hour * 60 + c.minute) * 60000;

  if (c.frequency === "daily" || c.frequency === "weekly") {
    const monday = anchor - ((new Date(anchor).getUTCDay() + 6) % 7) * DAY;
    for (let i = 0; i <= 7 * c.interval; i++) {
      const day = start + i * DAY;
      const matches = c.frequency === "daily"
        ? ((day - anchor) / DAY) % c.interval === 0
        : Math.floor((day - monday) / (7 * DAY)) % c.interval === 0 && c.weekdays.includes(new Date(day).getUTCDay());
      if (!matches) continue;
      const at = instantAt(day + time, local);
      if (at > afterMs) return at;
    }
    return null;
  }

  const monthOf = (date: Date) => date.getUTCFullYear() * 12 + date.getUTCMonth();
  const dayIn = (month: number) => {
    const first = Date.UTC(Math.floor(month / 12), month % 12, 1);
    const day = c.monthlyMode === "date" ? c.dayOfMonth
      : 1 + (c.nthWeek - 1) * 7 + (c.monthlyWeekday - new Date(first).getUTCDay() + 7) % 7;
    const candidate = first + (day - 1) * DAY;
    return new Date(candidate).getUTCMonth() === month % 12 ? candidate : null;
  };
  let base = monthOf(new Date(anchor));
  let step = c.interval;
  if (c.frequency === "quarterly") {
    base = c.quarterAnchor === "end" ? 2 : 0;
    step = 3;
  } else if (c.frequency === "yearly") {
    base = c.yearlyMonth - 1;
    step = 12;
  } else if (dayIn(base) === null) {
    // Every short month is followed by a month with 31 days.
    base++;
  }
  const current = monthOf(new Date(start));
  const first = base + Math.max(0, Math.ceil((current - base) / step)) * step;
  // Gregorian dates repeat every 4800 months.
  for (let i = 0; i <= 4800; i++) {
    const day = dayIn(first + i * step);
    if (day === null || day < start) continue;
    const at = instantAt(day + time, local);
    if (at > afterMs) return at;
  }
  return null;
}

type RepeatOptions = { pattern?: string; tz?: string };
export function makeRepeatStrategy<T extends RepeatOptions>(
  cron: (ms: number, options: T, name?: string) => number | undefined | Promise<number | undefined>,
) {
  return async (ms: number, options: T, name?: string): Promise<number | undefined> => {
    try {
      const pattern = options.pattern;
      let next: number | null | undefined;
      if (pattern?.startsWith(PREFIX)) {
        const recurrence = readRecurrencePattern(pattern);
        if (recurrence && options.tz) next = nextRecurrenceStart(recurrence, options.tz, ms);
      } else {
        next = await cron(ms, options, name);
      }
      if (typeof next === "number" && Number.isFinite(next)) return next;
    } catch {
      // The worker also asks for the next time and retries a throw, so only registration (./trigger-schedule) treats a missing time as a failure.
    }
    console.error("[trigger] cannot compute next repeat time");
    return undefined;
  };
}
