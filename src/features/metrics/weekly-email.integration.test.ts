// Must come first: it points the app at the test database.
import { integrationEnabled as enabled } from '../quiz/integration-test-env';
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { QuizMode, Role } from '@prisma/client';
import { prisma } from '../../lib/prisma';
import { buildWeeklyEmail, sendWeeklyEmail } from './weekly-email';

const DOMAIN = '@weekly-itest.local';
// Weeks no other test uses. The email goes out on Monday 14 March 2033.
const lagos = (day: string, time = '12:00') => new Date(`2033-${day}T${time}:00+01:00`);
const MONDAY_8AM = lagos('03-14', '08:00');
const RELEASES = [
  { day: '2033-03-06', what: 'Too early' },
  { day: '2033-03-07', what: 'A new <b>page</b>' },
  { day: '2033-03-13', what: 'Another thing' },
  { day: '2033-03-14', what: 'Too late' },
];

describe('the Monday email', { skip: enabled ? false : 'set QUIZ_TEST_DATABASE_URL to a test database to run' }, () => {
  const cleanUp = async () => {
    await prisma.adminAlert.deleteMany({ where: { kind: 'WEEKLY_EMAIL' } });
    await prisma.broadcast.deleteMany({ where: { title: 'Weekly itest news' } });
    await prisma.user.deleteMany({ where: { email: { endsWith: DOMAIN } } });
    await prisma.subject.deleteMany({ where: { slug: 'weekly-itest' } });
  };

  before(async () => {
    await cleanUp();
    const subject = await prisma.subject.create({ data: { slug: 'weekly-itest', name: 'Weekly itest', isActive: true } });
    // 20 sign-ups the week before, 12 last week: a 40% drop. All took a quiz the same day.
    for (const [day, total] of [['03-02', 20], ['03-09', 12]] as const) {
      const people = Array.from({ length: total }, (_, i) => ({
        id: `weekly-${day}-${i}`,
        email: `${day}-${i}${DOMAIN}`,
        name: `Secret Name ${i}`,
        role: Role.STUDENT,
        signupSource: i % 2 ? 'direct' : 'whatsapp',
        createdAt: lagos(day),
      }));
      await prisma.user.createMany({ data: people });
      await prisma.quizAttempt.createMany({
        data: people.map((person) => ({
          userId: person.id,
          subjectId: subject.id,
          mode: QuizMode.PRACTICE,
          status: 'SUBMITTED' as const,
          questionIds: [],
          totalQuestions: 10,
          startedAt: lagos(day, '13:00'),
          submittedAt: lagos(day, '13:00'),
          scorePercent: 50,
          answers: {},
        })),
      });
    }
    // Signed up after the week ended: in neither column.
    await prisma.user.create({ data: { email: `late${DOMAIN}`, name: 'Late', role: Role.STUDENT, createdAt: lagos('03-14', '00:30') } });
    await prisma.user.create({ data: { email: `boss${DOMAIN}`, name: 'Boss', role: Role.ADMIN, createdAt: lagos('01-01') } });

    const broadcast = await prisma.broadcast.create({
      data: {
        audience: {}, audienceLabel: 'All', channels: ['in_app'], title: 'Weekly itest news', body: 'x', cta: 'x',
        destination: 'home', status: 'SENT', scheduledAt: lagos('03-10'),
      },
    });
    const row = { goal: 'OPEN', title: 'x', body: 'x', cta: 'x', link: '/', day: '2033-03-10', sentAt: lagos('03-10') };
    await prisma.messageSend.createMany({
      data: [
        ...[0, 1, 2].map((i) => ({ ...row, kind: 'welcome', userId: `weekly-03-09-${i}`, emailed: true })),
        { ...row, kind: 'welcome', userId: 'weekly-03-09-4' }, // never went out
        ...[0, 1].map((i) => ({ ...row, kind: 'broadcast', broadcastId: broadcast.id, userId: `weekly-03-09-${i}`, emailed: true })),
      ],
    });
  });

  after(async () => {
    await cleanUp();
    await prisma.$disconnect();
  });

  test('last full week against the one before, with the cause beside it', async () => {
    const { subject, text, html } = await buildWeeklyEmail(MONDAY_8AM, RELEASES);
    assert.match(text, /^Last week, 7 Mar to 13 Mar/);
    assert.match(text, /New sign-ups: 12, week before 20\. Down 40% \*/);
    assert.match(text, /Activated: 100% \(12 of 12\), week before 100%\. Same/);
    assert.match(text, /- New sign-ups fell 40% \(20 to 12\)/);
    assert.match(text, /- Released: A new <b>page<\/b>; Another thing\n/);
    assert.match(text, /- Messages sent: 3 automatic, “Weekly itest news” to 2/);
    assert.match(text, /- Classes held: None/);
    assert.match(subject, /^DoLearnn last week: .+ fell 40%$/);
    assert.ok(html.includes('A new &lt;b&gt;page&lt;/b&gt;'));
    assert.equal(/Secret Name/.test(html + text), false);
  });

  test('once, on Monday from 8 am, to every admin; tried again only if nobody got it', async () => {
    const got: string[] = [];
    const send = async ({ to }: { to: string }) => {
      got.push(to);
      return 'id';
    };
    const broken = async () => {
      throw new Error('down');
    };
    assert.equal((await sendWeeklyEmail(lagos('03-14', '07:59'), send)).sent, 0);
    assert.equal((await sendWeeklyEmail(lagos('03-15', '08:00'), send)).sent, 0);
    assert.equal((await sendWeeklyEmail(MONDAY_8AM, broken)).sent, 0);
    const runs = await Promise.all([sendWeeklyEmail(MONDAY_8AM, send), sendWeeklyEmail(MONDAY_8AM, send)]);
    assert.equal(runs.filter((run) => run.sent > 0).length, 1);
    assert.equal((await sendWeeklyEmail(lagos('03-14', '15:00'), send)).sent, 0);
    assert.equal(got.filter((to) => to === `boss${DOMAIN}`).length, 1);
    assert.equal(got.some((to) => to.startsWith('late')), false);
  });
});
