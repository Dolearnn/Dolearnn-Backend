import { Prisma } from '@prisma/client';
import { prisma } from '../../lib/prisma';
import { giveMissedRewards } from '../billing/pro-bonus';
import { sendRenewalReminders } from '../billing/renewal-reminders';
import { lagosWeekStartOf } from '../metrics/metrics.service';
import { WEAK_TOPIC_BELOW_PERCENT } from '../quiz/quiz-diagnosis';
import { lagosDay } from '../quiz/quiz.service';
import { chooseMission, sendDayTwoMissions } from '../reminders/day-two-mission';
import { sendDueReminders } from '../reminders/reminders.service';
import { isQuietHour, lagosHour, sendNudge, type Learner, type Nudge } from './nudges';

/*
 * The learner's message flow. Each message has one job and one button, and is
 * skipped when the learner has already done the thing:
 *   1 hour after sign-up, no quiz yet     "Your 10-question check is waiting"
 *   after the first quiz                  "Your 3 weakest topics are ready" (in-app)
 *   day 1, 6 pm                           the mission (reminders/day-two-mission.ts)
 *   day 3 to 5                            "Prove it: retake <topic>"
 *   5 to 7 quiet days                     "5 quick questions to get back on track"
 *   Sunday, after a week with practice    "How did your week go?"
 *   21 to 23 quiet days                   one last message
 * Between 14 and 21 quiet days, and after the last message, nothing goes.
 * The ranges let a server that slept through a day catch up, and keep people
 * who left long ago from hearing from us when a new message is added.
 */
const SWEEP_EVERY_MS = 15 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const EVENING_HOUR = 17;
const LAST_HOUR = 20;
const MISSION_HOUR = 18;
const RENEWAL_HOUR = 9;
// "Your weakest topics are ready" is only news right after the quiz.
const FIRST_QUIZ_NEWS_MS = 2 * HOUR_MS;
const MAX_PER_RUN = 100;

type Row = Learner & { createdAt: Date; lastActiveAt: Date | null };
type Topic = { name: string; attempted: number; correct: number };

/** Active learner accounts that signed up, or last practised, in the given stretch of time. */
async function learnersWhere(having: Prisma.Sql) {
  return prisma.$queryRaw<Row[]>(Prisma.sql`
    SELECT * FROM (
      SELECT u."id", u."role"::text AS role, u."email", u."name", u."emailRemindersOff", u."createdAt",
             GREATEST(
               (SELECT MAX(a."submittedAt") FROM "QuizAttempt" a WHERE a."userId" = u."id" AND a."status" = 'SUBMITTED'),
               (SELECT MAX(d."finishedAt") FROM "DailyEntry" d WHERE d."userId" = u."id")
             ) AS "lastActiveAt"
      FROM "User" u
      WHERE u."role" IN ('STUDENT', 'PARENT') AND u."status" = 'ACTIVE'
    ) l
    WHERE ${having}
    ORDER BY l."createdAt" DESC
  `);
}

const startOfDay = (now: Date, daysAgo = 0) => new Date(new Date(`${lagosDay(now)}T00:00:00+01:00`).getTime() - daysAgo * DAY_MS);

function weakTopics(breakdown: unknown) {
  return (Array.isArray(breakdown) ? (breakdown as Topic[]) : [])
    .map((topic) => ({ name: topic.name, percent: (topic.correct / topic.attempted) * 100 }))
    .filter((topic) => topic.percent < WEAK_TOPIC_BELOW_PERCENT)
    .sort((a, b) => a.percent - b.percent);
}

/** The learner's earliest ordinary quiz. */
const firstQuiz = (userId: string) =>
  prisma.quizAttempt.findFirst({
    where: { userId, status: 'SUBMITTED', isReview: false, isDaily: false, retakeOfAttemptId: null },
    orderBy: { submittedAt: 'asc' },
    select: { id: true, submittedAt: true, topicBreakdown: true },
  });

const alreadySent = async (userId: string, kind: string, since?: Date) =>
  (await prisma.nudge.count({ where: { userId, kind, ...(since ? { sentAt: { gt: since } } : {}) } })) > 0;

/** On the day of sign-up: the check is waiting, or its results are. */
async function dayZero(now: Date) {
  const today = startOfDay(now);
  const rows = await learnersWhere(Prisma.sql`l."createdAt" >= ${today}
    OR l."lastActiveAt" >= ${new Date(now.getTime() - FIRST_QUIZ_NEWS_MS)}`);
  const planned: Array<{ learner: Row; nudge: Nudge }> = [];
  for (const learner of rows) {
    if (!learner.lastActiveAt) {
      if (now.getTime() - learner.createdAt.getTime() < HOUR_MS) continue;
      planned.push({
        learner,
        nudge: {
          kind: 'first_check',
          title: 'Your 10-question check is waiting',
          body: 'It takes about 3 minutes and shows you which topics to fix first.',
          cta: 'Start now',
          path: '/student',
          spacing: false,
        },
      });
      continue;
    }
    const first = await firstQuiz(learner.id);
    if (!first?.submittedAt || first.submittedAt < today || now.getTime() - first.submittedAt.getTime() > FIRST_QUIZ_NEWS_MS) continue;
    const weak = weakTopics(first.topicBreakdown).slice(0, 3);
    if (weak.length === 0) continue;
    planned.push({
      learner,
      nudge: {
        kind: 'weak_topics',
        title: weak.length === 1 ? 'Your weakest topic is ready' : `Your ${weak.length} weakest topics are ready`,
        body: `From your first quiz: ${weak.map((topic) => topic.name).join(', ')}.`,
        cta: 'See them',
        path: '/student/practice',
        vars: { topics: weak.map((topic) => topic.name).join(', ') },
        email: false,
        spacing: false,
      },
    });
  }
  return planned;
}

async function quietNudge(learner: Row, now: Date): Promise<Nudge | null> {
  const last = learner.lastActiveAt ?? learner.createdAt;
  const quiet = Math.round((startOfDay(now).getTime() - startOfDay(last).getTime()) / DAY_MS);
  if (quiet >= 5 && quiet <= 7 && !(await alreadySent(learner.id, 'comeback', last))) {
    const mission = await chooseMission(learner.id);
    return {
      kind: 'comeback',
      title: '5 quick questions to get back on track',
      body: `On ${mission.focus}. About five minutes.`,
      cta: 'Start',
      path: mission.path,
      vars: { topic: mission.focus },
    };
  }
  if (quiet >= 21 && quiet <= 23 && !(await alreadySent(learner.id, 'last_message', last))) {
    return {
      kind: 'last_message',
      title: 'Your progress is saved',
      body: 'This is our last reminder. Your topics and scores will be here whenever you are ready to carry on.',
      cta: 'Carry on',
      path: '/student',
    };
  }
  return null;
}

async function proveItNudge(learner: Row): Promise<Nudge | null> {
  const first = await firstQuiz(learner.id);
  const weakest = weakTopics(first?.topicBreakdown)[0];
  if (!first || !weakest) return null;
  const retaken = await prisma.quizAttempt.count({ where: { userId: learner.id, status: 'SUBMITTED', retakeOfAttemptId: { not: null } } });
  if (retaken > 0 || (await alreadySent(learner.id, 'prove_it'))) return null;
  return {
    kind: 'prove_it',
    title: `Prove it: retake ${weakest.name}`,
    body: `You scored ${Math.round(weakest.percent)}% on it in your first quiz. New questions, same topics: see your score move.`,
    cta: 'Retake',
    path: `/student/practice?mission=retake:${first.id}`,
    vars: { topic: weakest.name, score: String(Math.round(weakest.percent)) },
  };
}

/** Sunday evening, to learners who practised this week and have not done the weekly check. */
async function weekNudge(learner: Row, now: Date): Promise<Nudge | null> {
  const start = lagosWeekStartOf(now);
  const done = await prisma.selfCheck.count({ where: { userId: learner.id, weekStart: lagosDay(start) } });
  if (done > 0) return null;
  const attempts = await prisma.quizAttempt.findMany({
    where: { userId: learner.id, status: 'SUBMITTED', submittedAt: { gte: start, lte: now } },
    select: { submittedAt: true },
  });
  const days = new Set(attempts.map((attempt) => lagosDay(attempt.submittedAt!))).size;
  if (days === 0) return null;
  return {
    kind: 'week_check',
    title: 'How did your week go?',
    body: `You practised on ${days} ${days === 1 ? 'day' : 'days'}. Answer 3 quick questions and see this week beside last week.`,
    cta: 'Open my week',
    path: '/student/week',
    vars: { days: `${days} ${days === 1 ? 'day' : 'days'}` },
  };
}

async function evening(now: Date) {
  const planned: Array<{ learner: Row; nudge: Nudge }> = [];
  const sunday = new Date(now.getTime() + HOUR_MS).getUTCDay() === 0;
  // Yesterday's sign-ups get the mission at 6 pm; today's have had their day.
  const rows = await learnersWhere(Prisma.sql`l."createdAt" < ${startOfDay(now, 1)}
    AND COALESCE(l."lastActiveAt", l."createdAt") >= ${startOfDay(now, 23)}
    AND NOT EXISTS (SELECT 1 FROM "Nudge" n WHERE n."userId" = l."id" AND n."day" = ${lagosDay(now)})`);
  const weekStart = lagosWeekStartOf(now);
  for (const learner of rows) {
    const daysIn = Math.round((startOfDay(now).getTime() - startOfDay(learner.createdAt).getTime()) / DAY_MS);
    const nudge =
      (await quietNudge(learner, now)) ??
      (daysIn >= 3 && daysIn <= 5 ? await proveItNudge(learner) : null) ??
      (sunday && learner.lastActiveAt && learner.lastActiveAt >= weekStart ? await weekNudge(learner, now) : null);
    if (nudge) planned.push({ learner, nudge });
  }
  return planned;
}

/** Works out and sends whatever the flow has for right now. With `dryRun`, only says what it would be. */
export async function sendFlowNudges({ now = new Date(), dryRun = false } = {}) {
  if (isQuietHour(now)) return { sent: 0, planned: [] };
  const planned = [...(await dayZero(now)), ...(lagosHour(now) >= EVENING_HOUR ? await evening(now) : [])];
  let sent = 0;
  if (!dryRun) {
    for (const { learner, nudge } of planned) {
      if (sent >= MAX_PER_RUN) break;
      if ((await sendNudge(learner, nudge, now)).sent) sent += 1;
    }
  }
  return { sent, planned: planned.map(({ learner, nudge }) => ({ userId: learner.id, kind: nudge.kind, title: nudge.title, path: nudge.path })) };
}

/**
 * Everything that may nudge a learner, most important first, because only the
 * first one of the day goes: a plan running out, the mission, the flow above,
 * then streaks and questions to retry.
 */
export async function runStudentMessages(now = new Date()) {
  const hour = lagosHour(now);
  if (isQuietHour(now)) return;
  const step = async (name: string, run: () => Promise<{ sent: number }>) => {
    try {
      const { sent } = await run();
      if (sent > 0) console.info(`Sent ${sent} ${name} message(s).`);
    } catch (error) {
      console.error(`Student messages (${name}) failed:`, (error as Error).message);
    }
  };
  await step('invite reward', () => giveMissedRewards(now));
  if (hour >= RENEWAL_HOUR) await step('renewal', () => sendRenewalReminders({ now }));
  if (hour >= MISSION_HOUR) await step('day-2 mission', () => sendDayTwoMissions({ now }));
  await step('student flow', () => sendFlowNudges({ now }));
  if (hour >= EVENING_HOUR && hour <= LAST_HOUR) await step('study reminder', () => sendDueReminders({ now }));
}

export function startStudentMessages() {
  let running = false;
  const run = () => {
    if (running) return;
    running = true;
    void runStudentMessages().finally(() => {
      running = false;
    });
  };
  run();
  const timer = setInterval(run, SWEEP_EVERY_MS);
  timer.unref();
  return timer;
}
