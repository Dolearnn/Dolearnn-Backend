// Must come first: it points the app at the test database.
import { integrationEnabled as enabled } from '../quiz/integration-test-env';
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { PlanProduct, Role } from '@prisma/client';
import { prisma } from '../../lib/prisma';
import { recordOfflinePurchase } from '../billing/billing.service';
import { invalidatePlans } from '../billing/plans';
import { sendClassReminders } from './class-reminders';
import { classFit, defaultMonthPlan, joinWindow, rotationSubject, weakerCore } from './classes.rules';
import {
  addRecording,
  classAttendance,
  generateMonth,
  getMyClass,
  getTimetable,
  joinClass,
  myClasses,
  publishMonth,
  updateClass,
} from './classes.service';

/*
 *   QUIZ_TEST_DATABASE_URL=postgresql://.../quiz_test npx tsx --test src/features/classes/classes.integration.test.ts
 */

describe('class rules', () => {
  test('the default month: Mon Maths, Wed English, Fri three department classes, Sat mock review in season', () => {
    // March 2027 starts on a Monday.
    const plan = defaultMonthPlan('2027-03', { mockReview: true });
    const first = plan.filter((row) => row.startsAt < new Date('2027-03-07T00:00:00+01:00'));
    assert.deepEqual(
      first.map((row) => `${row.kind}:${row.department ?? ''}:${row.startsAt.toISOString()}`),
      [
        'MATHS::2027-03-01T17:00:00.000Z',
        'ENGLISH::2027-03-03T17:00:00.000Z',
        'DEPARTMENT:SCIENCE:2027-03-05T17:00:00.000Z',
        'DEPARTMENT:ARTS:2027-03-05T17:00:00.000Z',
        'DEPARTMENT:COMMERCIAL:2027-03-05T17:00:00.000Z',
        'MOCK_REVIEW::2027-03-06T09:00:00.000Z',
      ],
    );
    assert.equal(defaultMonthPlan('2027-03', { mockReview: false }).filter((row) => row.kind === 'MOCK_REVIEW').length, 0);
    assert.equal(
      defaultMonthPlan('2027-03', { mockReview: false, from: new Date('2027-03-15T00:00:00+01:00') })[0].startsAt.toISOString(),
      '2027-03-15T17:00:00.000Z',
      'nothing before the first cycle starts',
    );
  });

  test('department subjects rotate weekly and keep rotating into the next month', () => {
    const fridays = ['2027-03-05', '2027-03-12', '2027-03-19', '2027-03-26', '2027-04-02'];
    const science = fridays.map((day) => rotationSubject('SCIENCE', day));
    assert.equal(new Set(science.slice(0, 3)).size, 3);
    assert.equal(science[3], science[0]);
    assert.equal(science[4], science[1], 'April carries on from March');
  });

  test('placement: own department, the weaker core subject, and the other core as optional', () => {
    const placement = { department: 'ARTS' as const, core: 'ENGLISH' as const };
    assert.equal(classFit({ kind: 'DEPARTMENT', department: 'ARTS' }, placement), 'PLACED');
    assert.equal(classFit({ kind: 'DEPARTMENT', department: 'SCIENCE' }, placement), null);
    assert.equal(classFit({ kind: 'ENGLISH', department: null }, placement), 'PLACED');
    assert.equal(classFit({ kind: 'MATHS', department: null }, placement), 'OPTIONAL');
    assert.equal(classFit({ kind: 'MOCK_REVIEW', department: null }, placement), 'PLACED');
    assert.equal(weakerCore({}), 'MATHS');
    assert.equal(weakerCore({ maths: { attempted: 10, correct: 8 }, english: { attempted: 10, correct: 5 } }), 'ENGLISH');
    assert.equal(weakerCore({ maths: { attempted: 10, correct: 4 }, english: { attempted: 2, correct: 0 } }), 'MATHS', 'too few English answers to judge');
  });

  test('join opens 10 minutes before and closes when the class ends', () => {
    const liveClass = { startsAt: new Date('2027-03-05T17:00:00Z'), durationMins: 60 };
    assert.equal(joinWindow(liveClass, new Date('2027-03-05T16:49:00Z')).state, 'NOT_YET');
    assert.equal(joinWindow(liveClass, new Date('2027-03-05T16:50:00Z')).state, 'OPEN');
    assert.equal(joinWindow(liveClass, new Date('2027-03-05T18:00:00Z')).state, 'OPEN');
    assert.equal(joinWindow(liveClass, new Date('2027-03-05T18:01:00Z')).state, 'ENDED');
  });
});

const EMAIL_DOMAIN = '@classes-itest.local';
const MONTH = '2027-03';

describe('classes integration', { skip: enabled ? false : 'set QUIZ_TEST_DATABASE_URL to a test database to run' }, () => {
  let admin: { id: string; role: Role; email: string };
  let teacher: { userId: string; teacherId: string; email: string };
  let serial = 0;

  async function makeLearner(department: string) {
    serial += 1;
    const email = `c${serial}-${Date.now()}${EMAIL_DOMAIN}`;
    const user = await prisma.user.create({
      data: { email, name: `Class Learner ${serial}`, role: 'STUDENT', learnerProfile: { create: { department } } },
      select: { id: true, role: true },
    });
    return { id: user.id, role: user.role, email };
  }

  async function giveProFrom(learner: { email: string; id: string }, from: Date) {
    const purchase = await recordOfflinePurchase(admin, { email: learner.email, product: PlanProduct.PRO_MONTH, bankReference: `CL${Date.now()}${serial}` });
    await prisma.planPurchase.update({ where: { id: purchase.id }, data: { startsAt: from, endsAt: new Date(from.getTime() + 30 * 86_400_000), paidAt: from } });
  }

  const cleanUp = async () => {
    const { start, end } = { start: new Date('2027-03-01T00:00:00+01:00'), end: new Date('2027-04-01T00:00:00+01:00') };
    await prisma.liveClass.deleteMany({ where: { startsAt: { gte: start, lt: end } } });
    await prisma.user.deleteMany({ where: { email: { endsWith: EMAIL_DOMAIN } } });
  };

  before(async () => {
    await cleanUp();
    await prisma.billingSettings.upsert({ where: { id: 'default' }, create: { id: 'default' }, update: { cycleStartsAt: null, graceDays: 3 } });
    invalidatePlans();
    const adminUser = await prisma.user.create({ data: { email: `admin-${Date.now()}${EMAIL_DOMAIN}`, name: 'Class Admin', role: 'ADMIN' } });
    admin = { id: adminUser.id, role: Role.ADMIN, email: adminUser.email };
    const teacherUser = await prisma.user.create({
      data: {
        email: `teacher-${Date.now()}${EMAIL_DOMAIN}`,
        name: 'Tolu Teacher',
        role: 'TEACHER',
        teacherProfile: { create: { firstName: 'Tolu', lastName: 'Teacher', subjects: ['Mathematics'] } },
      },
      include: { teacherProfile: true },
    });
    teacher = { userId: teacherUser.id, teacherId: teacherUser.teacherProfile!.id, email: teacherUser.email };
  });

  after(async () => {
    await cleanUp();
    await prisma.$disconnect();
  });

  test('a month is generated as a draft, cannot be published without links and teachers, then can be', async () => {
    const link = 'https://meet.google.com/abc-defg-hij';
    const series = Object.fromEntries(
      ['MATHS', 'ENGLISH', 'SCIENCE', 'ARTS', 'COMMERCIAL', 'MOCK_REVIEW'].map((key) => [key, { teacherId: teacher.teacherId, meetLink: link }]),
    );
    const { added } = await generateMonth(admin, { month: MONTH, mockReview: true, series: { ...series, ARTS: { teacherId: teacher.teacherId } } });
    assert.ok(added >= 20);
    assert.equal((await generateMonth(admin, { month: MONTH, mockReview: true, series: {} })).added, 0, 'running it again adds nothing');

    await assert.rejects(publishMonth(admin, MONTH), /still need a teacher or a Meet link/);
    const timetable = await getTimetable(MONTH);
    for (const row of timetable.classes.filter((item) => !item.meetLink)) {
      await updateClass(admin, row.id, { meetLink: link, topic: 'Poetry' });
    }
    const { published } = await publishMonth(admin, MONTH);
    assert.equal(published, added);
  });

  test('a learner who pays on a Thursday sees Friday as next, with this month\'s earlier recordings', async () => {
    const learner = await makeLearner('SCIENCE');
    const thursday = new Date('2027-03-11T12:00:00+01:00');
    await giveProFrom(learner, thursday);

    const timetable = await getTimetable(MONTH);
    const earlierScience = timetable.classes.find((row) => row.department === 'SCIENCE' && row.startsAt < thursday)!;
    await addRecording(admin, earlierScience.id, { recordingUrl: 'https://drive.google.com/file/d/rec1', notes: 'Read chapter 3' });

    const view = await myClasses(learner.id, thursday);
    assert.equal(view.isPro, true);
    assert.equal(view.next?.kind, 'DEPARTMENT');
    assert.equal(view.next?.department, 'SCIENCE');
    assert.equal(view.next?.startsAt.toISOString(), '2027-03-12T17:00:00.000Z');
    assert.ok(view.upcoming.every((row) => row.kind !== 'DEPARTMENT' || row.department === 'SCIENCE'), 'no other departments');
    assert.ok(view.upcoming.some((row) => row.kind === 'ENGLISH' && !row.placed), 'English offered as optional');
    const caughtUp = view.earlier.find((row) => row.id === earlierScience.id)!;
    assert.equal(caughtUp.hasRecording, true);
    assert.equal((await getMyClass(learner.id, earlierScience.id, thursday)).recordingUrl, 'https://drive.google.com/file/d/rec1');
  });

  test('joining a class marks attendance; the link is only given while it is open, and without Pro only for the free class', async () => {
    const learner = await makeLearner('SCIENCE');
    const lapsed = await makeLearner('SCIENCE');
    await giveProFrom(lapsed, new Date('2026-06-01T00:00:00+01:00'));
    const monday = (await getTimetable(MONTH)).classes.find((row) => row.kind === 'MATHS' && row.startsAt > new Date('2027-03-14T00:00:00+01:00'))!;
    await giveProFrom(learner, new Date(monday.startsAt.getTime() - 5 * 86_400_000));

    const early = new Date(monday.startsAt.getTime() - 20 * 60_000);
    await assert.rejects(joinClass(learner, monday.id, early), /opens 10 minutes before/);
    const onTime = new Date(monday.startsAt.getTime() - 5 * 60_000);
    await assert.rejects(joinClass(lapsed, monday.id, onTime), /part of Pro/);

    const { meetLink } = await joinClass(learner, monday.id, onTime);
    assert.match(meetLink, /^https:\/\/meet\.google\.com\//);
    await joinClass(learner, monday.id, onTime);
    const register = await classAttendance(monday.id);
    assert.deepEqual(register.joined.map((row) => row.id), [learner.id], 'joining twice counts once');

    const otherDepartment = (await getTimetable(MONTH)).classes.find((row) => row.department === 'ARTS')!;
    await assert.rejects(joinClass(learner, otherDepartment.id, onTime), /another department/);
  });

  test('a new student joins one class free, can come back to it, and needs Pro for the next', async () => {
    const student = await makeLearner('SCIENCE');
    const classes = (await getTimetable(MONTH)).classes.filter((row) => row.startsAt > new Date('2027-03-07T00:00:00+01:00'));
    const first = classes.find((row) => row.kind === 'MATHS')!;
    const second = classes.find((row) => row.kind === 'ENGLISH')!;
    const before = (row: { startsAt: Date }) => new Date(row.startsAt.getTime() - 5 * 60_000);

    const offered = await myClasses(student.id, before(first));
    assert.equal(offered.freeClass, true);
    assert.ok(offered.upcoming.length > 1 && offered.upcoming.every((row) => row.freeToJoin), 'any class can be the free one');

    await assert.rejects(joinClass(student, first.id, new Date(first.startsAt.getTime() - 60 * 60_000)), /opens 10 minutes before/);
    assert.match((await joinClass(student, first.id, before(first))).meetLink, /meet\.google/);
    assert.match((await joinClass(student, first.id, before(first))).meetLink, /meet\.google/, 'back in after dropping out of the call');

    const used = await myClasses(student.id, before(first));
    assert.equal(used.freeClass, false);
    assert.deepEqual(used.upcoming.filter((row) => row.freeToJoin).map((row) => row.id), [first.id]);
    await assert.rejects(joinClass(student, second.id, before(second)), /part of Pro/);

    await addRecording(admin, first.id, { recordingUrl: 'https://drive.google.com/file/d/rec3' });
    assert.equal((await getMyClass(student.id, first.id)).recordingUrl, null, 'recordings stay with Pro');
  });

  test('two classes opened at the same moment use the free class once', async () => {
    const student = await makeLearner('SCIENCE');
    const monday = (await getTimetable(MONTH)).classes.find((row) => row.kind === 'MATHS')!;
    const twin = await prisma.liveClass.create({
      data: { kind: 'ENGLISH', subjectName: 'English', startsAt: monday.startsAt, meetLink: 'https://meet.google.com/abc-defg-hij', published: true },
    });
    const now = new Date(monday.startsAt.getTime() + 60_000);
    const results = await Promise.allSettled([joinClass(student, monday.id, now), joinClass(student, twin.id, now)]);
    assert.deepEqual(results.map((result) => result.status).sort(), ['fulfilled', 'rejected']);
  });

  test('a teacher or an admin has no free class', async () => {
    const monday = (await getTimetable(MONTH)).classes.find((row) => row.kind === 'MATHS')!;
    await assert.rejects(joinClass(admin, monday.id, monday.startsAt), /part of Pro/);
  });

  test('the hour-before reminder goes once to placed learners; a missed class sends the recording', async () => {
    const learner = await makeLearner('COMMERCIAL');
    const friday = (await getTimetable(MONTH)).classes.find((row) => row.department === 'COMMERCIAL' && row.startsAt > new Date('2027-03-20T00:00:00+01:00'))!;
    await giveProFrom(learner, new Date(friday.startsAt.getTime() - 3 * 86_400_000));

    const hourBefore = new Date(friday.startsAt.getTime() - 50 * 60_000);
    const first = await sendClassReminders(hourBefore);
    assert.ok(first.sent >= 1);
    assert.equal((await sendClassReminders(hourBefore)).sent, 0, 'not twice');
    const reminder = await prisma.notification.findFirst({ where: { userId: learner.id, link: `/student/classes/${friday.id}` } });
    assert.match(reminder!.title, /class at 6 pm/);

    // Teacher adds the recording after the class; the learner did not join.
    await assert.rejects(addRecording({ id: learner.id, role: Role.STUDENT, email: learner.email }, friday.id, { notes: 'x' }), /Only teachers/);
    await addRecording({ id: teacher.userId, role: Role.TEACHER, email: teacher.email }, friday.id, { recordingUrl: 'https://drive.google.com/file/d/rec2' });
    const missed = await prisma.notification.findFirst({ where: { userId: learner.id, title: { startsWith: 'You missed' } } });
    assert.equal(missed?.link, `/student/classes/${friday.id}`);
  });
});
