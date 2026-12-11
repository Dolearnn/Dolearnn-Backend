import { AccountStatus, QuizAttemptStatus, Role } from '@prisma/client';
import { env } from '../../config/env';
import { sendEmail } from '../../lib/email';
import { prisma } from '../../lib/prisma';
import { AuditCategory, recordActivity } from '../audit/audit.service';
import { createNotification } from '../notifications/notification.service';
import { lagosDay } from '../quiz/quiz.service';
import { unsubscribeLink } from './reminders.service';
import { messageSent } from '../metrics/events';

/*
 * The day after sign-up, at 6 pm Nigerian time, a new learner gets one message:
 * "Today's mission: 5 questions on <their weakest topic>", with one button.
 *   - Once per learner, and only if they have not practised that day.
 *   - Always an in-app notification. Also an email when reminder emails are on
 *     (REMINDER_EMAILS_ENABLED) and the learner has not turned reminders off.
 *   - Every send is written to the activity log.
 */
const SWEEP_EVERY_MS = 30 * 60 * 1000;
const SEND_HOUR = 18;
// A server that was asleep at 6 pm still sends when it wakes, until 9 pm.
const LAST_SEND_HOUR = 20;
const MISSION_QUESTIONS = 5;
const DAY_MS = 24 * 60 * 60 * 1000;

export type Mission = {
  /** "Quadratic equations", or a subject name when no topic stands out yet. */
  focus: string;
  /** Site path that starts the five questions. */
  path: string;
};

/** The learner's weakest topic so far; failing that, the first subject in their plan. */
export async function chooseMission(userId: string): Promise<Mission> {
  const stats = await prisma.userTopicStat.findMany({
    where: { userId, learnerId: userId, attempted: { gte: 1 } },
    select: { attempted: true, correct: true, topic: { select: { id: true, name: true } } },
  });
  const weakest = stats
    .map((stat) => ({ ...stat, accuracy: stat.correct / stat.attempted }))
    .filter((stat) => stat.accuracy < 1)
    // Lowest accuracy first; between equals, the topic with more answers behind it.
    .sort((a, b) => a.accuracy - b.accuracy || b.attempted - a.attempted)[0];
  if (weakest) {
    return { focus: weakest.topic.name, path: `/student/practice?mission=topic:${weakest.topic.id}` };
  }

  const profile = await prisma.learnerProfile.findUnique({ where: { userId }, select: { subjectIds: true } });
  const subject = profile?.subjectIds.length
    ? await prisma.subject.findFirst({
        where: { id: profile.subjectIds[0], isActive: true },
        select: { id: true, name: true },
      })
    : null;
  return subject
    ? { focus: subject.name, path: `/student/practice?mission=subject:${subject.id}` }
    : { focus: 'your first subject', path: '/student' };
}

function escapeHtml(value: string) {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function missionTitle(mission: Mission) {
  return `Today's mission: ${MISSION_QUESTIONS} questions on ${mission.focus}`;
}

export function buildMissionEmail(user: { id: string; email: string; name: string }, mission: Mission) {
  const firstName = user.name.trim().split(/\s+/)[0] || 'there';
  const link = `${env.FRONTEND_URL.replace(/\/$/, '')}${mission.path}`;
  const stopLink = unsubscribeLink(user.id);
  const subject = missionTitle(mission);
  const body = 'It takes about five minutes, and it is the fastest way to turn a weak spot into marks.';

  return {
    to: user.email,
    subject,
    text: [`Hi ${firstName},`, '', `${subject}.`, body, '', `Start my mission: ${link}`, '', `Stop these reminders: ${stopLink}`].join('\n'),
    html: `<div style="background:#f4f8fb;padding:24px 12px;font-family:Arial,Helvetica,sans-serif;color:#1f2937">
  <div style="max-width:480px;margin:0 auto;background:#ffffff;border-radius:16px;padding:28px">
    <p style="margin:0 0 20px;font-size:20px;font-weight:700;color:#044272">DoLearnn</p>
    <p style="margin:0 0 8px;font-size:16px">Hi ${escapeHtml(firstName)},</p>
    <h1 style="margin:0 0 12px;font-size:22px;line-height:1.3;color:#022a49">${escapeHtml(subject)}</h1>
    <p style="margin:0 0 24px;font-size:16px;line-height:1.6">${escapeHtml(body)}</p>
    <a href="${link}" style="display:inline-block;background:#044272;color:#ffffff;text-decoration:none;font-weight:700;padding:13px 24px;border-radius:999px">Start my mission</a>
  </div>
  <p style="max-width:480px;margin:16px auto 0;font-size:12px;line-height:1.6;color:#6b7280;text-align:center">
    You get this because you joined DoLearnn yesterday. <a href="${stopLink}" style="color:#6b7280">Stop these reminders</a>
  </p>
</div>`,
  };
}

/**
 * Sends today's missions to learners who signed up yesterday. With `dryRun` it
 * only returns who would get one: nothing is sent or recorded.
 */
export async function sendDayTwoMissions({ now = new Date(), dryRun = false } = {}) {
  const today = lagosDay(now);
  const startOfToday = new Date(`${today}T00:00:00+01:00`);
  const startOfYesterday = new Date(startOfToday.getTime() - DAY_MS);

  const learners = await prisma.user.findMany({
    where: {
      role: Role.STUDENT,
      status: AccountStatus.ACTIVE,
      createdAt: { gte: startOfYesterday, lt: startOfToday },
      // Never had a reminder: this is what makes the mission a one-off.
      lastReminderAt: null,
      // Practised today already (a quiz, an exam or the Daily): leave them be.
      quizAttempts: { none: { status: QuizAttemptStatus.SUBMITTED, submittedAt: { gte: startOfToday } } },
    },
    select: { id: true, role: true, email: true, name: true, emailRemindersOff: true },
    take: 200,
  });

  const planned: Array<{ email: string; title: string; byEmail: boolean }> = [];
  let sent = 0;

  for (const learner of learners) {
    const mission = await chooseMission(learner.id);
    const title = missionTitle(mission);
    const byEmail = env.REMINDER_EMAILS_ENABLED && !learner.emailRemindersOff;
    planned.push({ email: learner.email, title, byEmail });
    if (dryRun) continue;

    // Claim first: a restart or a second server can then never send it twice.
    const claimed = await prisma.user.updateMany({
      where: { id: learner.id, lastReminderAt: null },
      data: { lastReminderAt: now },
    });
    if (claimed.count === 0) continue;

    await createNotification(
      {
        userId: learner.id,
        role: learner.role,
        title,
        body: 'About five minutes. Tap to start.',
        link: mission.path,
      },
      prisma,
      { email: false },
    );

    let emailed = false;
    if (byEmail) {
      try {
        await sendEmail(buildMissionEmail(learner, mission));
        emailed = true;
      } catch (error) {
        console.error('Mission email failed:', (error as Error).message);
      }
    }

    messageSent({ user: learner, kind: 'day_two_mission', title, channels: emailed ? ['in_app', 'email'] : ['in_app'], link: mission.path });
    recordActivity({
      actor: null,
      action: 'MISSION_MESSAGE_SENT',
      entityType: 'USER',
      entityId: learner.id,
      category: AuditCategory.NOTIFICATIONS,
      summary: `Sent the day-2 mission to ${learner.name}: ${mission.focus} (${emailed ? 'in-app and email' : 'in-app only'})`,
      metadata: { focus: mission.focus, path: mission.path, emailed },
    });
    sent += 1;
  }

  return { considered: learners.length, sent, planned };
}

/** Checks every half hour; missions only go out from 6 pm Nigerian time. */
export function startDayTwoMissions() {
  const run = () => {
    const hour = new Date(Date.now() + 60 * 60 * 1000).getUTCHours();
    if (hour < SEND_HOUR || hour > LAST_SEND_HOUR) return;
    sendDayTwoMissions()
      .then(({ sent }) => {
        if (sent > 0) console.info(`Sent ${sent} day-2 mission message(s).`);
      })
      .catch((error) => console.error('Day-2 missions failed:', (error as Error).message));
  };

  run();
  const timer = setInterval(run, SWEEP_EVERY_MS);
  timer.unref();
  return timer;
}
