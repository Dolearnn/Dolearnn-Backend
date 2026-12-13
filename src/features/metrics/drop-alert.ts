import { raiseAdminAlert } from '../alerts/alerts.service';
import { prisma } from '../../lib/prisma';
import { isQuietHour } from '../nudges/nudges';
import { lagosDay } from '../quiz/quiz.service';
import { biggestMovers, changeOf, valueOf, type Change } from './compare';
import { METRIC_DEFINITIONS, periodsFor } from './metrics.service';
import { COMPARED_KEYS, loadObservations, type ComparedKey, type Observations, type Period } from './observations';
import { among, sizeText, valueText } from './weekly-email';

/*
 * Act now: one of the four numbers the business lives on fell hard against the
 * same days of the week before. On top of the Overview's own rule (a real drop
 * has at least 10 students behind it) it must be a fall of 10 points, or 30%
 * for money. Raised once per number per week, and it stays until an admin
 * handles it: a number that recovers on Friday still fell.
 */
const WATCHED: ComparedKey[] = ['cameBack', 'activated', 'classAttendance', 'proRevenue'];
const ALERT_POINTS = 10;
const ALERT_PERCENT = 30;
const SWEEP_EVERY_MS = 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

const isBigDrop = (change: Change) =>
  change.flag === 'drop' && Math.abs(change.change ?? 0) >= (change.changeUnit === 'points' ? ALERT_POINTS : ALERT_PERCENT);

/** The group that fell most, if it fell harder than the whole: the place to look first. */
function worstGroup(key: ComparedKey, overall: Change, now: Observations, before: Observations) {
  const only = (all: Observations) =>
    Object.fromEntries(COMPARED_KEYS.map((other) => [other, other === key ? all[key] : []])) as unknown as Observations;
  const mover = biggestMovers(only(now), only(before)).drops.find((row) => row.dimension);
  return mover && (mover.change ?? 0) < (overall.change ?? 0) ? ` The biggest fall is${among(mover.dimension, mover.group)}: ${sizeText(mover)}.` : '';
}

async function bigDrops({ current, previous }: { current: Period; previous: Period }, dayBefore: string) {
  const now = (await loadObservations(current)).observations;
  const before = (await loadObservations(previous)).observations;
  return WATCHED.flatMap((key) => {
    const [a, b] = [valueOf(key, now[key]), valueOf(key, before[key])];
    const change = changeOf(key, a, b);
    if (!isBigDrop(change)) return [];
    const { label, unit } = METRIC_DEFINITIONS.find((item) => item.key === key)!;
    const ofHowMany = unit === 'percent' ? ` (${a.numerator} of ${a.denominator} students)` : '';
    const seats = key === 'classAttendance' ? ofHowMany.replace('students', 'seats') : ofHowMany;
    return [
      {
        kind: 'BIG_DROP' as const,
        key: `drop:${key}:${lagosDay(current.from)}`,
        title: `${label} fell ${sizeText(change)}`,
        body: `${valueText(unit, b.value)} ${dayBefore}, ${valueText(unit, a.value)} now${seats}.${worstGroup(key, change, now, before)}`,
        link: `/admin?drop=${key}&from=${current.from.toISOString()}&to=${current.to.toISOString()}`,
      },
    ];
  });
}

export async function checkForBigDrops(now = new Date()) {
  if (isQuietHour(now)) return { raised: 0 };
  const week = periodsFor('week', now);
  const found = await bigDrops(week, 'in the same days last week');
  // On a Monday the week that just ended is looked at once more, as a whole.
  if (now.getTime() - week.current.from.getTime() < DAY_MS) {
    found.push(...(await bigDrops(periodsFor('last_week', now), 'the week before')));
  }
  if (found.length === 0) return { raised: 0 };
  const known = await prisma.adminAlert.findMany({ where: { key: { in: found.map((drop) => drop.key) } }, select: { key: true } });
  const fresh = found.filter((drop) => !known.some((row) => row.key === drop.key));
  for (const drop of fresh) await raiseAdminAlert(drop);
  return { raised: fresh.length };
}

export function startDropAlerts() {
  let running = false;
  const run = () => {
    if (running) return;
    running = true;
    checkForBigDrops()
      .then(({ raised }) => {
        if (raised > 0) console.info(`Raised ${raised} big-drop alert(s).`);
      })
      .catch((error) => console.error('Big-drop check failed:', (error as Error).message))
      .finally(() => {
        running = false;
      });
  };
  run();
  const timer = setInterval(run, SWEEP_EVERY_MS);
  timer.unref();
  return timer;
}
