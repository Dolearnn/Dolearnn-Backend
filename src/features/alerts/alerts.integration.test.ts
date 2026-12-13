// Must be first: it points DATABASE_URL at the test database before Prisma loads.
import { integrationEnabled as enabled } from '../quiz/integration-test-env';
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';
import { CurrentLevel, GenderPreference, GradeLevel, LeadSource, LearningGoal, QuizMode, Role } from '@prisma/client';
import { prisma } from '../../lib/prisma';
import { createNewsletterLead } from '../public/public.service';
import { buildDailySummary, handleAdminAlert, listAdminAlerts, raiseAdminAlert, refreshAdminAlerts, reopenAdminAlert, sendDailySummary } from './alerts.service';

const EMAIL_DOMAIN = '@alert-itest.local';
const HOUR = 60 * 60 * 1000;

describe('admin alerts', { skip: enabled ? false : 'set QUIZ_TEST_DATABASE_URL to a test database to run' }, () => {
  let adminId: string;
  let subjectId: string;
  let serial = 0;

  const makeUser = (role: Role = Role.STUDENT, extra: object = {}) => {
    serial += 1;
    return prisma.user.create({
      data: { email: `a${serial}-${Date.now()}${EMAIL_DOMAIN}`, name: `Alert Person ${serial}`, role, ...extra },
      select: { id: true, name: true },
    });
  };
  const live = (key: string) => prisma.adminAlert.findFirst({ where: { key, resolvedAt: null } });

  const cleanUp = async () => {
    await prisma.adminAlert.deleteMany({});
    await prisma.lead.deleteMany({ where: { email: { endsWith: EMAIL_DOMAIN } } });
    await prisma.user.deleteMany({ where: { email: { endsWith: EMAIL_DOMAIN } } });
    await prisma.subject.deleteMany({ where: { slug: { startsWith: 'alert-itest' } } });
  };

  before(async () => {
    await cleanUp();
    adminId = (await makeUser(Role.ADMIN)).id;
    subjectId = (await prisma.subject.create({ data: { name: 'Alert Itest', slug: 'alert-itest' } })).id;
  });
  beforeEach(() => prisma.adminAlert.deleteMany({}));
  after(async () => {
    await cleanUp();
    await prisma.$disconnect();
  });

  test('a locked-out learner is one item until handled, and clears when they sign in', async () => {
    const learner = await makeUser(Role.STUDENT, { failedSignIns: 9 });
    const key = `locked:${learner.id}`;
    await refreshAdminAlerts();
    await refreshAdminAlerts();
    assert.equal(await prisma.adminAlert.count({ where: { key } }), 1);

    const alert = (await live(key))!;
    assert.equal(alert.link, `/admin/unlock/${learner.id}`);
    await handleAdminAlert(adminId, alert.id);
    await assert.rejects(handleAdminAlert(adminId, alert.id), /already handled/);
    await refreshAdminAlerts();
    assert.equal(await prisma.adminAlert.count({ where: { key } }), 1, 'not raised again while the reason lasts');

    await prisma.user.update({ where: { id: learner.id }, data: { failedSignIns: 0 } });
    await refreshAdminAlerts();
    assert.equal(await live(key), null);
    await prisma.user.update({ where: { id: learner.id }, data: { failedSignIns: 9 } });
    await refreshAdminAlerts();
    assert.equal((await live(key))?.handledAt, null, 'a new run of failures is a new item');
  });

  test('a tutor request becomes an item after 24 hours and leaves once a tutor is assigned', async () => {
    const parent = await makeUser(Role.STUDENT, { parentProfile: { create: {} } });
    const { id: parentId } = await prisma.parentProfile.findUniqueOrThrow({ where: { userId: parent.id } });
    const student = await prisma.student.create({
      data: {
        parentId,
        fullName: 'Ada Waiting',
        grade: GradeLevel.SS2,
        intake: {
          create: {
            subject: 'Physics',
            subjects: ['Physics', 'Chemistry', 'Biology'],
            learningGoal: LearningGoal.EXAM_PREP,
            currentLevel: CurrentLevel.AVERAGE,
            teacherGenderPref: GenderPreference.NO_PREFERENCE,
            sessionsPerWeek: '2',
            budget: 'x',
          },
        },
      },
    });
    const key = `tutor:${student.id}`;
    await refreshAdminAlerts();
    assert.equal(await live(key), null);
    const { today } = await listAdminAlerts();
    assert.equal(today.find((group) => group.kind === 'TUTOR_REQUESTS')?.detail, 'Ada Waiting');

    await refreshAdminAlerts(new Date(Date.now() + 25 * HOUR));
    const alert = (await live(key))!;
    assert.match(alert.body, /Physics and Chemistry and 1 more/);
    assert.doesNotMatch(alert.title + alert.body, /@|\d{7}/, 'no contact details');

    const teacherUser = await makeUser(Role.TEACHER);
    const teacher = await prisma.teacherProfile.create({ data: { userId: teacherUser.id, firstName: 'T', lastName: 'E' } });
    await prisma.student.update({ where: { id: student.id }, data: { assignedTeacherId: teacher.id } });
    await refreshAdminAlerts(new Date(Date.now() + 25 * HOUR));
    assert.equal(await live(key), null);
    await prisma.student.delete({ where: { id: student.id } });
  });

  test('something that happened twice is one item, gone once handled', async () => {
    const event = { kind: 'PAYMENT_CHECK' as const, key: 'check:itest', title: 'A payment needs checking', body: 'x', link: '/admin/payments' };
    await Promise.all([raiseAdminAlert(event), raiseAdminAlert(event)]);
    const { actNow } = await listAdminAlerts();
    const mine = actNow.filter((alert) => alert.title === event.title);
    assert.equal(mine.length, 1);
    await handleAdminAlert(adminId, mine[0].id);
    assert.equal((await listAdminAlerts()).actNow.some((alert) => alert.title === event.title), false);
    await reopenAdminAlert(mine[0].id);
    assert.equal((await listAdminAlerts()).actNow.some((alert) => alert.id === mine[0].id), true, 'undo puts it back');
  });

  test('sign-ups and newsletter arrive as one summary, once, not in the bell', async () => {
    // A day of its own: other test files make learners today.
    const at = new Date('2033-03-09T12:00:00+01:00');
    const evening = new Date('2033-03-09T20:00:00+01:00');
    const first = await makeUser(Role.STUDENT, { createdAt: at });
    await makeUser(Role.STUDENT, { createdAt: at });
    await makeUser(Role.STUDENT, { createdAt: at, isTest: true });
    await prisma.quizAttempt.create({
      data: { userId: first.id, subjectId, mode: QuizMode.PRACTICE, status: 'SUBMITTED', questionIds: [], totalQuestions: 5, startedAt: at, submittedAt: at, answers: {} },
    });
    const email = `news${EMAIL_DOMAIN}`;
    await createNewsletterLead({ email } as never);
    await prisma.lead.updateMany({ where: { source: LeadSource.NEWSLETTER, email }, data: { createdAt: at } });

    const summary = await buildDailySummary(evening);
    assert.equal(summary.title, '2 new learners today, 1 took a first quiz');
    assert.ok(summary.lines.includes('1 new newsletter sign-up.'));

    const { actNow, today } = await listAdminAlerts();
    assert.doesNotMatch(JSON.stringify([actNow, today]), /learner registered|newsletter/i);
    const results = await Promise.all([sendDailySummary(evening), sendDailySummary(evening)]);
    assert.equal(results.filter((result) => result.sent).length, 1);
    assert.equal((await sendDailySummary(evening)).sent, false);
    assert.equal((await listAdminAlerts()).summaries.length, 1);
  });
});
