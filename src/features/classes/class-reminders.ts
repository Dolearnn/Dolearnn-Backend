import { prisma } from '../../lib/prisma';
import { AuditCategory, recordActivity } from '../audit/audit.service';
import { classFit } from './classes.rules';
import { listProLearners, placementsFor, sendClassMessage, tellWhoMissedLater } from './classes.service';
import { isQuietHour } from '../nudges/nudges';
import { isAutoOn } from '../messages/auto';

/*
 * About an hour before each published class, the Pro learners placed in it get
 * "<Subject> class at 6 pm" with a link to the class page (Join opens there
 * 10 minutes before). The class is marked first, so it goes once.
 */
const SWEEP_EVERY_MS = 10 * 60 * 1000;
const LEAD_MS = 60 * 60 * 1000;

function clock(date: Date) {
  return date.toLocaleTimeString('en-GB', { hour: 'numeric', minute: '2-digit', hour12: true, timeZone: 'Africa/Lagos' }).replace(':00', '');
}

export async function sendClassReminders(now = new Date()) {
  // Nothing between 9 pm and 7 am: a class before 8 am is announced at 7.
  if (isQuietHour(now) || !(await isAutoOn('class_reminder'))) return { classes: 0, sent: 0 };
  const due = await prisma.liveClass.findMany({
    where: { published: true, cancelledAt: null, reminderSentAt: null, startsAt: { gt: now, lte: new Date(now.getTime() + LEAD_MS) } },
  });
  if (due.length === 0) return { classes: 0, sent: 0 };

  const learners = await listProLearners(now);
  const placements = await placementsFor(learners);
  let sent = 0;

  for (const row of due) {
    const claimed = await prisma.liveClass.updateMany({ where: { id: row.id, reminderSentAt: null }, data: { reminderSentAt: now } });
    if (claimed.count === 0) continue;

    const placed = learners.filter((learner) => classFit(row, placements.get(learner.id)!) === 'PLACED');
    if (placed.length === 0) continue;
    const path = `/student/classes/${row.id}`;
    const title = `${row.subjectName} class at ${clock(row.startsAt)}`;
    const body = `${row.topic ? `Today: ${row.topic}. ` : ''}Join opens 10 minutes before the start.`;
    const message = { title, body, cta: 'Open the class', path };
    for (const learner of placed) {
      await sendClassMessage('class_reminder', learner, message, { subject: row.subjectName, time: clock(row.startsAt) }, now);
    }
    recordActivity({
      actor: null,
      action: 'CLASS_REMINDER_SENT',
      entityType: 'LIVE_CLASS',
      entityId: row.id,
      category: AuditCategory.NOTIFICATIONS,
      summary: `${title}: reminded ${placed.length} learner(s)`,
    });
    sent += placed.length;
  }
  return { classes: due.length, sent };
}

export function startClassReminders() {
  let running = false;
  const run = () => {
    if (running) return;
    running = true;
    sendClassReminders()
      .then(({ sent }) => {
        if (sent > 0) console.info(`Sent ${sent} class reminder(s).`);
      })
      .then(() => tellWhoMissedLater())
      .catch((error) => console.error('Class reminders failed:', (error as Error).message))
      .finally(() => {
        running = false;
      });
  };
  run();
  const timer = setInterval(run, SWEEP_EVERY_MS);
  timer.unref();
  return timer;
}
