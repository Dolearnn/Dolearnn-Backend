/*
 * Live class rules that need no database: the default monthly pattern, the
 * weekly rotation of department classes, and who a class is for.
 *
 *   Mon 6 pm  Mathematics          everyone
 *   Wed 6 pm  English              everyone
 *   Fri 6 pm  department class     Science, Arts and Commercial in parallel,
 *                                  the subject rotating each week
 *   Sat 10 am mock review          exam season (March to the exam), everyone
 *
 * Each Pro learner is placed in their department class, the weaker of Maths
 * or English, and the mock review. The other core class is open to them too.
 */
export const CLASS_KINDS = ['MATHS', 'ENGLISH', 'DEPARTMENT', 'MOCK_REVIEW'] as const;
export type ClassKind = (typeof CLASS_KINDS)[number];

export const CLASS_DEPARTMENTS = ['SCIENCE', 'ARTS', 'COMMERCIAL'] as const;
export type ClassDepartment = (typeof CLASS_DEPARTMENTS)[number];

export const ROTATION: Record<ClassDepartment, string[]> = {
  SCIENCE: ['Physics', 'Chemistry', 'Biology'],
  ARTS: ['Literature in English', 'Government', 'CRS / IRS'],
  COMMERCIAL: ['Economics', 'Commerce', 'Accounting'],
};

export const JOIN_OPENS_MINUTES = 10;
const DAY_MS = 24 * 60 * 60 * 1000;
const WEEK_MS = 7 * DAY_MS;
// A Monday, so week numbers turn over on Mondays.
const ROTATION_EPOCH = Date.UTC(2026, 0, 5);

/** A wall-clock time in Lagos (UTC+1 all year). */
export function lagosTime(day: string, hour: number, minute = 0) {
  return new Date(`${day}T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:00+01:00`);
}

/** The department subject taught in the week of `day`; keeps rotating across months. */
export function rotationSubject(department: ClassDepartment, day: string) {
  const week = Math.floor((Date.parse(`${day}T00:00:00Z`) - ROTATION_EPOCH) / WEEK_MS);
  const list = ROTATION[department];
  return list[((week % list.length) + list.length) % list.length];
}

/** March until the exam (taken as the end of July). */
export function isExamSeason(month: string) {
  const m = Number(month.slice(5, 7));
  return m >= 3 && m <= 7;
}

export type PlannedClass = {
  kind: ClassKind;
  department: ClassDepartment | null;
  subjectName: string;
  startsAt: Date;
  durationMins: number;
};

/**
 * Every class in a month (YYYY-MM) following the default pattern. Days before
 * `from` (the first cycle's start) are left out.
 */
export function defaultMonthPlan(month: string, options: { mockReview: boolean; from?: Date | null }): PlannedClass[] {
  const [year, mon] = month.split('-').map(Number);
  const daysInMonth = new Date(Date.UTC(year, mon, 0)).getUTCDate();
  const classes: PlannedClass[] = [];

  for (let date = 1; date <= daysInMonth; date += 1) {
    const day = `${month}-${String(date).padStart(2, '0')}`;
    const weekday = new Date(`${day}T12:00:00Z`).getUTCDay();
    if (weekday === 1) classes.push({ kind: 'MATHS', department: null, subjectName: 'Mathematics', startsAt: lagosTime(day, 18), durationMins: 60 });
    if (weekday === 3) classes.push({ kind: 'ENGLISH', department: null, subjectName: 'English', startsAt: lagosTime(day, 18), durationMins: 60 });
    if (weekday === 5) {
      for (const department of CLASS_DEPARTMENTS) {
        classes.push({ kind: 'DEPARTMENT', department, subjectName: rotationSubject(department, day), startsAt: lagosTime(day, 18), durationMins: 60 });
      }
    }
    if (weekday === 6 && options.mockReview) {
      classes.push({ kind: 'MOCK_REVIEW', department: null, subjectName: 'Mock review', startsAt: lagosTime(day, 10), durationMins: 90 });
    }
  }

  const from = options.from;
  return from ? classes.filter((row) => row.startsAt >= from) : classes;
}

export type Placement = {
  department: ClassDepartment | null;
  /** The core class the learner is placed in: the weaker of Maths and English. */
  core: 'MATHS' | 'ENGLISH';
};

/** Whether a class is one of the learner's own, one they may also join, or neither. */
export function classFit(
  liveClass: { kind: string; department: string | null },
  placement: Placement,
): 'PLACED' | 'OPTIONAL' | null {
  if (liveClass.kind === 'MOCK_REVIEW') return 'PLACED';
  if (liveClass.kind === 'MATHS' || liveClass.kind === 'ENGLISH') {
    return liveClass.kind === placement.core ? 'PLACED' : 'OPTIONAL';
  }
  if (liveClass.kind === 'DEPARTMENT') {
    return placement.department && liveClass.department === placement.department ? 'PLACED' : null;
  }
  return null;
}

/** Maths unless English is clearly weaker. Needs a few answers in each to judge. */
export function weakerCore(stats: { maths?: { attempted: number; correct: number }; english?: { attempted: number; correct: number } }) {
  const accuracy = (row?: { attempted: number; correct: number }) => (row && row.attempted >= 5 ? row.correct / row.attempted : null);
  const maths = accuracy(stats.maths);
  const english = accuracy(stats.english);
  if (english !== null && (maths === null || english < maths)) return 'ENGLISH' as const;
  return 'MATHS' as const;
}

/** Join is open from 10 minutes before the start until the class ends. */
export function joinWindow(liveClass: { startsAt: Date; durationMins: number }, now: Date) {
  const opens = new Date(liveClass.startsAt.getTime() - JOIN_OPENS_MINUTES * 60 * 1000);
  const ends = new Date(liveClass.startsAt.getTime() + liveClass.durationMins * 60 * 1000);
  return { opens, ends, state: now < opens ? ('NOT_YET' as const) : now > ends ? ('ENDED' as const) : ('OPEN' as const) };
}

export function monthRange(month: string) {
  const start = new Date(`${month}-01T00:00:00+01:00`);
  const [year, mon] = month.split('-').map(Number);
  const next = mon === 12 ? `${year + 1}-01` : `${year}-${String(mon + 1).padStart(2, '0')}`;
  return { start, end: new Date(`${next}-01T00:00:00+01:00`) };
}
