// Must be first: it points DATABASE_URL at the test database before Prisma loads.
import { integrationEnabled as enabled } from '../../quiz/integration-test-env';
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { Prisma, QuizMode, Role } from '@prisma/client';
import { prisma } from '../../../lib/prisma';
import { findProblems, getActivitySummary, getStudentStory, listActivityStudents } from './activity-view.service';
import { hideEmails } from './activity-words';
import { listActivityStudentsSchema, listAuditLogsQuerySchema } from './audit-admin.schemas';
import { listAuditLogs } from './audit-admin.service';
import { buildStory } from './student-story';

const DAY = 24 * 60 * 60 * 1000;
const EMAIL_DOMAIN = '@activity-itest.local';

test('emails are hidden wherever they were typed', () => {
  assert.equal(hideEmails('Created an account: ada.o+1@mail.co.uk, student'), 'Created an account: [email hidden], student');
  assert.equal(hideEmails('Scored 80% (8/10) @ home'), 'Scored 80% (8/10) @ home');
});

test('a learner’s days read as a story, newest first', () => {
  const at = (day: number, hour: number) => new Date(Date.UTC(2026, 11, day, hour));
  const event = (action: string, when: Date, summary: string, extra = {}) => ({ action, outcome: 'SUCCESS', summary, metadata: null, createdAt: when, ...extra });
  const wrong = { outcome: 'FAILED', metadata: { method: 'POST', path: '/auth/login', status: 401, error: 'Invalid email or password' } };
  const quiz = { subject: 'Mathematics', isDaily: false, isUtme: false, isReview: false, isRetake: false, isMock: false, isFirst: false, total: 10 };
  const story = buildStory({
    from: at(1, 9),
    to: at(7, 12),
    visits: ['2026-12-05'],
    events: [
      event('ACCOUNT_REGISTERED', at(1, 9), 'Created an account: x@y.com, student'),
      event('QUIZ_SUBMITTED', at(1, 10), 'Submitted a practice test'),
      event('SIGNED_IN', at(7, 8), 'x', wrong),
      event('SIGNED_IN', at(7, 9), 'x', wrong),
      event('QUIZ_STARTED', at(7, 10), 'x', { outcome: 'FAILED', metadata: { status: 402 } }),
      // 23:30 UTC is already the next day in Lagos.
      event('CLASS_JOINED', new Date(Date.UTC(2026, 11, 5, 23, 30)), 'Joined the Physics class'),
    ],
    quizzes: [
      { ...quiz, isFirst: true, startedAt: at(1, 9), submittedAt: at(1, 10), correct: 5 },
      { ...quiz, startedAt: at(7, 11), submittedAt: null, correct: null },
    ],
  });
  assert.deepEqual(
    story.map((day) => (day.kind === 'quiet' ? `${day.from}..${day.to} (${day.days})` : `${day.date}: ${day.lines.map((line) => line.text).join('; ')}`)),
    [
      '2026-12-07: Could not sign in: Invalid email or password (2 times); Started Mathematics but did not finish',
      '2026-12-06: Joined the Physics class',
      '2026-12-05: ',
      '2026-12-02..2026-12-04 (3)',
      '2026-12-01: Created an account; First quiz: Mathematics, 5/10',
    ],
  );
});

describe('activity log tabs', { skip: enabled ? false : 'set QUIZ_TEST_DATABASE_URL to a test database to run' }, () => {
  const now = new Date();
  const ago = (ms: number) => new Date(now.getTime() - ms);
  const name = `Activity ${now.getTime()}`;
  let subjectId: string;
  let serial = 0;

  async function makeUser(extra: Partial<Prisma.UserUncheckedCreateInput> = {}) {
    serial += 1;
    return prisma.user.create({
      data: { email: `a${serial}-${now.getTime()}${EMAIL_DOMAIN}`, name: `${name} ${serial}`, role: Role.STUDENT, createdAt: ago(20 * DAY), ...extra },
      select: { id: true, name: true, email: true },
    });
  }

  async function log(user: { id: string } | null, action: string, at: Date, extra: Partial<Prisma.AuditLogUncheckedCreateInput> = {}) {
    await prisma.auditLog.create({
      data: {
        actorUserId: user?.id,
        actorRole: user ? Role.STUDENT : null,
        action,
        entityType: 'USER',
        entityId: user?.id ?? 'activity-itest',
        category: 'AUTH',
        summary: action,
        createdAt: at,
        ...extra,
      },
    });
  }

  const failed = (path: string, status: number, error: string) => ({ outcome: 'FAILED' as const, metadata: { method: 'POST', path, status, error } });
  const wrongPassword = failed('/auth/login', 401, 'Invalid email or password');

  async function quiz(userId: string, at: Date) {
    await prisma.quizAttempt.create({
      data: { userId, subjectId, mode: QuizMode.PRACTICE, status: 'SUBMITTED', questionIds: [], totalQuestions: 10, correctCount: 8, scorePercent: 80, startedAt: at, submittedAt: at, answers: {} },
    });
  }

  const list = (query: Record<string, string> = {}) => listActivityStudents(listActivityStudentsSchema.parse({ search: name, ...query }));
  const cleanUp = async () => {
    const users = await prisma.user.findMany({ where: { email: { endsWith: EMAIL_DOMAIN } }, select: { id: true } });
    await prisma.auditLog.deleteMany({ where: { OR: [{ actorUserId: { in: users.map((user) => user.id) } }, { entityId: 'activity-itest' }] } });
    await prisma.user.deleteMany({ where: { email: { endsWith: EMAIL_DOMAIN } } });
    await prisma.subject.deleteMany({ where: { slug: 'activity-itest' } });
  };

  before(async () => {
    await cleanUp();
    subjectId = (await prisma.subject.create({ data: { name: 'Activity Mathematics', slug: 'activity-itest' } })).id;
  });
  after(async () => {
    await cleanUp();
    await prisma.$disconnect();
  });

  test('one row per learner, with stage, last seen and last real action', async () => {
    const back = await makeUser();
    await quiz(back.id, ago(3 * DAY));
    await quiz(back.id, ago(DAY));
    await log(back, 'QUIZ_SUBMITTED', ago(DAY), { summary: 'Submitted a practice test: Mathematics' });
    await log(back, 'PAGE_VIEWED', ago(1000));
    await log(back, 'MESSAGE_SENT', now);
    const fresh = await makeUser({ createdAt: ago(5 * DAY) });
    await makeUser({ role: Role.TEACHER });
    await makeUser({ role: Role.ADMIN });
    await makeUser({ isTest: true });

    const { students, pagination } = await list();
    assert.deepEqual(students.map((row) => [row.id, row.stage]), [[back.id, 'CAME_BACK'], [fresh.id, 'SIGNED_UP']]);
    assert.equal(pagination.total, 2);
    // Opening a page is being seen, but is not an action; a message from us is neither.
    assert.equal(students[0].lastSeen, ago(1000).toISOString());
    assert.equal(students[0].lastAction?.text, 'Submitted a practice test: Mathematics');
    assert.equal(students[1].lastAction, null);
    assert.ok(!JSON.stringify(students).includes('@'));

    assert.deepEqual((await list({ stage: 'SIGNED_UP' })).students.map((row) => row.id), [fresh.id]);
    assert.deepEqual((await list({ seenDays: '3' })).students.map((row) => row.id), [back.id]);
    assert.equal((await list({ page: '2', pageSize: '1' })).students[0].id, fresh.id);
  });

  test('email and IP address only reach a super admin', async () => {
    const user = await makeUser();
    await log(user, 'ACCOUNT_REGISTERED', ago(2000), {
      summary: `Created an account: ${user.email}`,
      entityId: user.email,
      metadata: { attemptedEmail: user.email },
      ipAddress: '10.9.8.7',
      userAgent: 'itest',
    });
    const query = listAuditLogsQuerySchema.parse({ actorUserId: user.id });
    const plain = await listAuditLogs(query, false);
    assert.equal(plain.logs.length, 1);
    assert.ok(!JSON.stringify(plain).includes(user.email) && !JSON.stringify(plain).includes('10.9.8.7'));
    const full = await listAuditLogs(query, true);
    assert.equal(full.logs[0].ipAddress, '10.9.8.7');
    assert.equal(full.actor?.email, user.email);
    assert.equal((await listAuditLogs(listAuditLogsQuerySchema.parse({ search: user.email }), false)).logs.length, 0);
    assert.equal((await listAuditLogs(listAuditLogsQuerySchema.parse({ search: user.email }), true)).logs.length, 1);

    assert.equal((await getStudentStory(user.id, false)).student.contact, null);
    assert.deepEqual((await getStudentStory(user.id, true)).student.contact, { email: user.email, ipAddress: '10.9.8.7' });
    const teacher = await makeUser({ role: Role.TEACHER });
    await assert.rejects(getStudentStory(teacher.id, true), /not found/);
  });

  test('failures are grouped, with one fix, and drop out once sorted', async () => {
    const locked = await makeUser();
    const back = await makeUser();
    const helped = await makeUser();
    const staff = await makeUser({ role: Role.TEACHER });
    const test1 = await makeUser({ isTest: true });
    const at = (seconds: number) => new Date(Date.now() - seconds * 1000);
    for (const seconds of [9, 8, 7]) await log(locked, 'SIGNED_IN', at(seconds), wrongPassword);
    await log(back, 'SIGNED_IN', at(9), wrongPassword);
    await log(back, 'SIGNED_IN', at(5), { metadata: { method: 'POST', path: '/auth/login', status: 200 } });
    await log(helped, 'SIGNED_IN', at(9), wrongPassword);
    await log(null, 'RESET_LINK_SENT', at(4), { entityId: helped.id });
    await log(staff, 'SIGNED_IN', at(3), wrongPassword);
    await log(test1, 'SIGNED_IN', at(3), wrongPassword);
    await log(null, 'SIGNED_IN', at(3), wrongPassword);
    await log(locked, 'ACCOUNT_REGISTERED', at(6), failed('/auth/register', 409, 'An account already exists for this email'));
    await log(locked, 'QUIZ_STARTED', at(6), failed('/quiz/attempts', 402, 'You have used your 2 free quizzes for today.'));
    // Logged before the route had a name.
    await log(back, 'API_REQUEST', at(6), failed('/billing/checkout', 502, 'The payment service did not accept the request.'));

    const told = (await getStudentStory(back.id, false)).days.flatMap((day) => (day.kind === 'day' ? day.lines.map((line) => line.text) : []));
    assert.ok(told.includes('Could not start paying for Pro: The payment service did not accept the request.'));

    const { open, closed } = await findProblems(1, new Date());
    const mine = [locked.id, back.id, helped.id, staff.id, test1.id];
    const seen = open.filter((problem) => problem.people.some((person) => mine.includes(person.id)));
    const signIn = seen.find((problem) => problem.title === 'Could not sign in')!;
    assert.equal(signIn.fix, 'RESET');
    const people = new Map(signIn.people.map((person) => [person.id, person]));
    assert.equal(people.get(locked.id)?.times, 3);
    assert.equal(people.get(locked.id)?.sorted, null);
    assert.equal(people.get(back.id)?.sorted, 'GOT_THROUGH');
    assert.equal(people.get(helped.id)?.sorted, 'LINK_SENT');
    assert.ok(!people.has(staff.id) && !people.has(test1.id));
    assert.equal(seen.find((problem) => problem.title === 'Could not create an account')?.fix, 'LOGIN');
    assert.equal(seen.find((problem) => problem.title === 'Could not start paying for Pro')?.fix, 'MESSAGE');
    assert.equal(seen.length, 3);
    assert.ok(closed.some((problem) => problem.visitors && problem.reason === 'No account uses that email'));
    assert.equal(typeof (await getActivitySummary()).problems, 'number');
  });
});
