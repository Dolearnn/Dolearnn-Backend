import { createApp } from './app';
import { startAdmissionsSweeper } from './features/admissions/sweeper';
import { env } from './config/env';
import { startAttendanceAutoConfirm } from './features/sessions/attendance-auto-confirm';
import { startLessonReminders } from './features/reminders/lesson-reminders';
import { startStudentMessages } from './features/nudges/student-flow';
import { startBroadcasts } from './features/messages/broadcast';
import { startAdminAlerts } from './features/alerts/alerts.service';
import { startClassReminders } from './features/classes/class-reminders';
import { startDropAlerts } from './features/metrics/drop-alert';
import { startWeeklyEmail } from './features/metrics/weekly-email';
import { startParentReports } from './features/week/parent-report';
import { startSiteWatch } from './features/uptime/uptime.service';
import { startWatchFlags } from './features/watch/watch.service';
import { describeEmailConfig } from './lib/email';
import { prisma } from './lib/prisma';

const app = createApp();

// Open the database connection (and spin up the Prisma query engine) at boot so
// the first real request doesn't pay that cost. Also nudges a suspended
// serverless database awake while the HTTP server is still starting.
void prisma
  .$connect()
  .then(() => console.log('Database connection established'))
  .catch((error) => console.error('Initial database connection failed', error));

const server = app.listen(env.PORT, () => {
  console.log(`DoLearnn API listening on http://localhost:${env.PORT}`);
  console.log(describeEmailConfig());
  startAttendanceAutoConfirm();
  console.log(`Reminder emails: ${env.REMINDER_EMAILS_ENABLED ? 'on' : 'off (set REMINDER_EMAILS_ENABLED=true to turn on)'}`);
  startStudentMessages();
  startBroadcasts();
  startLessonReminders();
  startClassReminders();
  startParentReports();
  startAdmissionsSweeper();
  startWatchFlags();
  startAdminAlerts();
  startWeeklyEmail();
  startDropAlerts();
  startSiteWatch();
});

server.on('error', (error: NodeJS.ErrnoException) => {
  if (error.code === 'EADDRINUSE') {
    console.error(
      `Port ${env.PORT} is already in use. Stop the existing process or start this server with a different PORT.`,
    );
    process.exit(1);
  }

  throw error;
});

function shutdown(signal: string) {
  console.log(`${signal} received. Shutting down DoLearnn API...`);
  server.close(() => {
    void prisma.$disconnect().finally(() => process.exit(0));
  });
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
