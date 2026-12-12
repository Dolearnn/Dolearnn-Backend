import { DIMENSIONS, type ComparedKey, type Dimension, type Observation, type Observations } from './observations';

/* Turning observations into values, changes and flags. No database here. */

export type MetricUnit = 'count' | 'percent' | 'points' | 'naira';

export const COMPARED_UNITS: Record<ComparedKey, MetricUnit> = {
  newSignups: 'count',
  activated: 'percent',
  cameBack: 'percent',
  weeklyActive: 'count',
  scoreChange: 'points',
  freeToPro: 'percent',
  proRevenue: 'naira',
  classAttendance: 'percent',
  renewal: 'percent',
};

// A move counts when it is at least this big, with this many students behind it.
export const POINTS_THRESHOLD = 5;
export const PERCENT_THRESHOLD = 20;
export const MIN_STUDENTS = 10;

export type MetricValue = {
  value: number | null;
  /** For rates: how many of how many. For averages: how many improved of how many pairs. */
  numerator?: number;
  denominator?: number;
  /** Different students behind the number. */
  people?: number;
};

const round1 = (value: number) => Math.round(value * 10) / 10;

export function valueOf(key: ComparedKey, rows: Observation[]): MetricValue {
  const people = new Set(rows.map((row) => row.userId)).size;
  switch (COMPARED_UNITS[key]) {
    case 'count':
      return { value: people, people };
    case 'naira':
      return {
        value: rows.reduce((sum, row) => sum + (row.value ?? 0), 0),
        numerator: rows.filter((row) => (row.value ?? 0) > 0).length,
        people,
      };
    case 'points':
      return {
        value: rows.length === 0 ? null : round1(rows.reduce((sum, row) => sum + (row.value ?? 0), 0) / rows.length),
        numerator: rows.filter((row) => (row.value ?? 0) > 0).length,
        denominator: rows.length,
        people,
      };
    default: {
      const done = rows.filter((row) => row.done).length;
      return {
        value: rows.length === 0 ? null : round1((done / rows.length) * 100),
        numerator: done,
        denominator: rows.length,
        people,
      };
    }
  }
}

export type Change = {
  /** Points for rates and scores, percent for counts and money. Null when there is nothing to compare with. */
  change: number | null;
  changeUnit: 'points' | 'percent';
  flag: 'drop' | 'rise' | null;
  /** How many times over the threshold, so points and percent can be ranked together. */
  size: number;
};

export function changeOf(key: ComparedKey, now: MetricValue, before: MetricValue): Change {
  const unit = COMPARED_UNITS[key];
  const inPoints = unit === 'percent' || unit === 'points';
  const changeUnit = inPoints ? 'points' : 'percent';
  const comparable = now.value !== null && before.value !== null && (inPoints || before.value > 0);
  if (!comparable) return { change: null, changeUnit, flag: null, size: 0 };

  const change = round1(inPoints ? now.value! - before.value! : ((now.value! - before.value!) / before.value!) * 100);
  const size = Math.abs(change) / (inPoints ? POINTS_THRESHOLD : PERCENT_THRESHOLD);
  // A rate needs enough students in both weeks; a count can fall to nothing.
  const behind = inPoints
    ? Math.min(now.people ?? 0, before.people ?? 0)
    : Math.max(now.people ?? 0, before.people ?? 0);
  const real = size >= 1 && behind >= MIN_STUDENTS;
  return { change, changeUnit, flag: real ? (change < 0 ? 'drop' : 'rise') : null, size };
}

/** Real drops first, biggest at the top; then real rises; then normal changes, drops before rises. */
export function byImportance(a: Change, b: Change) {
  const rank = (row: Change) => {
    if (row.flag === 'drop') return 0;
    if (row.flag === 'rise') return 1;
    if (row.change === null) return 4;
    return row.change < 0 ? 2 : 3;
  };
  return rank(a) - rank(b) || b.size - a.size;
}

export type Mover = Change & {
  key: ComparedKey;
  /** Null for the metric as a whole. */
  dimension: Dimension | null;
  group: string | null;
  now: MetricValue;
  before: MetricValue;
};

/** The largest real drops and rises across every metric and its breakdowns. */
export function biggestMovers(now: Observations, before: Observations, each = 3) {
  const movers: Mover[] = [];
  for (const key of Object.keys(COMPARED_UNITS) as ComparedKey[]) {
    const add = (dimension: Dimension | null, group: string | null, a: Observation[], b: Observation[]) => {
      const values = { now: valueOf(key, a), before: valueOf(key, b) };
      const change = changeOf(key, values.now, values.before);
      if (change.flag) movers.push({ key, dimension, group, ...values, ...change });
    };
    add(null, null, now[key], before[key]);
    for (const dimension of DIMENSIONS) {
      const groups = new Set([...now[key], ...before[key]].flatMap((row) => row.dims[dimension] ?? []));
      for (const group of groups) {
        const a = now[key].filter((row) => row.dims[dimension] === group);
        const b = before[key].filter((row) => row.dims[dimension] === group);
        // Everyone is in this group: it would only repeat the whole.
        if (a.length === now[key].length && b.length === before[key].length) continue;
        add(dimension, group, a, b);
      }
    }
  }
  const top = (flag: 'drop' | 'rise') => movers.filter((row) => row.flag === flag).sort((a, b) => b.size - a.size).slice(0, each);
  return { drops: top('drop'), rises: top('rise') };
}
