// Must be first: it points DATABASE_URL at the test database before Prisma loads.
import { integrationEnabled as enabled } from '../quiz/integration-test-env';
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { PlanProduct, Prisma, QuizMode, Role } from '@prisma/client';
import { prisma } from '../../lib/prisma';
import { eventAction, ProductEvent } from '../metrics/events';
import { handleWatchFlag, listWatchFlags, refreshWatchFlags, reopenWatchFlag } from './watch.service';

const DAY = 24 * 60 * 60 * 1000;
const EMAIL_DOMAIN = '@watch-itest.local';

describe('students to watch', { skip: enabled ? false : 'set QUIZ_TEST_DATABASE_URL to a test database to run' }, () => {
  const now = new Date();
  const ago = (days: number) => new Date(now.getTime() - days * DAY);
  let adminId: string;
  let subjectId: string;
  let topicId: string;
  let serial = 0;

  async function makeUser(extra: Partial<Prisma.UserUncheckedCreateInput> = {}) {
    serial += 1;
    return prisma.user.create({
      data: {
        email: `w${serial}-${Date.now()}${EMAIL_DOMAIN}`,
        name: `Watch Learner ${serial}`,
        role: Role.STUDENT,
        createdAt: ago(1),
        ...extra,
      },
      select: { id: true },
    });
  }

  async function quiz(userId: string, at: Date, score = 70, extra: Partial<Prisma.QuizAttemptUncheckedCreateInput> = {}) {
    await prisma.quizAttempt.create({
      data: {
        userId,
        subjectId,
        mode: QuizMode.PRACTICE,
        status: 'SUBMITTED',
        questionIds: [],
        totalQuestions: 10,
        startedAt: at,
        submittedAt: at,
        scorePercent: score,
        answers: {},
        ...extra,
      },
    });
  }

  async function pay(userId: string, startsAt: Date, endsAt: Date) {
    await prisma.planPurchase.create({
      data: {
        userId,
        product: PlanProduct.PRO_MONTH,
        amount: 5000,
        reference: `watch-${userId}-${Math.random()}`,
        status: 'PAID',
        gateway: 'OFFLINE',
        paidAt: startsAt,
        startsAt,
        endsAt,
      },
    });
  }

  const flagsOf = async (userId: string) =>
    (await prisma.watchFlag.findMany({ where: { userId, clearedAt: null }, orderBy: { type: 'asc' } })).map((flag) => flag.type);
  const flagOf = (userId: string, type: string) => prisma.watchFlag.findFirstOrThrow({ where: { userId, type, clearedAt: null } });

  const cleanUp = async () => {
    await prisma.liveClass.deleteMany({ where: { subjectName: 'Watch Mathematics' } });
    await prisma.user.deleteMany({ where: { email: { endsWith: EMAIL_DOMAIN } } });
    await prisma.subject.deleteMany({ where: { slug: 'watch-itest' } });
    await prisma.watchSettings.deleteMany();
  };

  before(async () => {
    await cleanUp();
    adminId = (await prisma.user.create({ data: { email: `admin${EMAIL_DOMAIN}`, name: 'Watch Admin', role: 'ADMIN' } })).id;
    subjectId = (await prisma.subject.create({ data: { slug: 'watch-itest', name: 'Watch Physics' } })).id;
    topicId = (await prisma.topic.create({ data: { subjectId, slug: 'watch-waves', name: 'Waves' } })).id;
  });

  after(async () => {
    await cleanUp();
    await prisma.$disconnect();
  });

  test('a student quiet for 5 days is listed until marked handled, and listed again only after coming back', async () => {
    const ada = await makeUser({ createdAt: ago(20) });
    await quiz(ada.id, ago(5.5));
    const fresh = await makeUser({ createdAt: ago(20) });
    await quiz(fresh.id, ago(4));
    const longGone = await makeUser({ createdAt: ago(200) });
    await quiz(longGone.id, ago(90));
    const tester = await makeUser({ createdAt: ago(20), isTest: true });

    await refreshWatchFlags(now);
    await refreshWatchFlags(now);
    assert.equal(await prisma.watchFlag.count({ where: { userId: ada.id } }), 1, 'raised once, however often we look');
    for (const other of [fresh, longGone, tester]) assert.deepEqual(await flagsOf(other.id), []);

    const inList = async () => (await listWatchFlags()).students.some((row) => row.id === ada.id);
    assert.equal(await inList(), true);

    const flag = await flagOf(ada.id, 'INACTIVE');
    await handleWatchFlag(adminId, flag.id, 'Called her mum');
    assert.equal(await inList(), false);
    const handled = (await listWatchFlags()).handled.find((row) => row.id === flag.id)!;
    assert.deepEqual([handled.handledBy, handled.note, handled.resolvedAt], ['Watch Admin', 'Called her mum', null]);
    await assert.rejects(handleWatchFlag(adminId, flag.id), /Watch Admin has already handled this/);

    // Still quiet the next day: handled means handled.
    await refreshWatchFlags(new Date(now.getTime() + DAY));
    assert.equal(await inList(), false);

    // A flag marked by mistake can go back, then clears when she practises.
    await reopenWatchFlag(flag.id);
    assert.equal(await inList(), true);
    await quiz(ada.id, now);
    await refreshWatchFlags(now);
    assert.deepEqual(await flagsOf(ada.id), []);

    // Quiet again later: a new flag, with the old one kept.
    await refreshWatchFlags(new Date(now.getTime() + 6 * DAY));
    assert.deepEqual(await flagsOf(ada.id), ['INACTIVE']);
    assert.equal(await prisma.watchFlag.count({ where: { userId: ada.id } }), 2);
  });

  test('locked out, score dropping, stuck topic and free limit', async () => {
    const locked = await makeUser({ failedSignIns: 3 });
    const almost = await makeUser({ failedSignIns: 2 });

    const dropping = await makeUser();
    for (const [day, score] of [[20, 80], [18, 70], [6, 60], [2, 50]] as const) await quiz(dropping.id, ago(day), score);
    const oneBadQuiz = await makeUser();
    for (const [day, score] of [[20, 80], [18, 80], [2, 20]] as const) await quiz(oneBadQuiz.id, ago(day), score);

    const waves = (correct: number) => ({ topicBreakdown: [{ topicId, attempted: 5, correct }] as Prisma.InputJsonValue });
    const stuck = await makeUser();
    await quiz(stuck.id, ago(25), 40, waves(1));
    await quiz(stuck.id, ago(3), 40, waves(2));
    const improved = await makeUser();
    await quiz(improved.id, ago(25), 40, waves(1));
    await quiz(improved.id, ago(3), 40, waves(4));

    const limitHits = async (userId: string, days: number[]) =>
      prisma.auditLog.createMany({
        data: days.map((day) => ({
          actorUserId: userId,
          action: eventAction(ProductEvent.FREE_LIMIT_HIT),
          entityType: 'USER',
          entityId: userId,
          summary: 'Hit the free limit',
          createdAt: ago(day),
        })),
      });
    const keen = await makeUser();
    await limitHits(keen.id, [0.1, 1.1, 2.1]);
    const tapping = await makeUser();
    await limitHits(tapping.id, [1, 1, 1, 1]);

    await refreshWatchFlags(now);
    assert.deepEqual(await flagsOf(locked.id), ['LOCKED_OUT']);
    assert.deepEqual(await flagsOf(almost.id), []);
    assert.deepEqual(await flagsOf(dropping.id), ['SCORE_DROP']);
    assert.equal((await flagOf(dropping.id, 'SCORE_DROP')).detail, 'Watch Physics fell from 75% to 55% in 2 weeks');
    assert.deepEqual(await flagsOf(oneBadQuiz.id), [], 'one quiz is not a trend');
    assert.deepEqual(await flagsOf(stuck.id), ['STUCK']);
    assert.match((await flagOf(stuck.id, 'STUCK')).detail, /^Waves \(Watch Physics\) has been weak since .*, now 40%$/);
    assert.deepEqual(await flagsOf(improved.id), []);
    assert.deepEqual(await flagsOf(keen.id), ['FREE_LIMIT']);
    assert.deepEqual(await flagsOf(tapping.id), [], 'many taps on one day count once');

    // Going Pro settles the free limit; a week passing does not.
    await refreshWatchFlags(new Date(now.getTime() + 8 * DAY));
    assert.equal((await flagsOf(keen.id)).includes('FREE_LIMIT'), true);
    await pay(keen.id, now, new Date(now.getTime() + 30 * DAY));
    await refreshWatchFlags(now);
    assert.deepEqual(await flagsOf(keen.id), []);
  });

  test('Pro ending and two classes missed in a row', async () => {
    const ending = await makeUser();
    await pay(ending.id, ago(26), new Date(now.getTime() + 4 * DAY));
    const renewed = await makeUser();
    await pay(renewed.id, ago(26), new Date(now.getTime() + 4 * DAY));
    await pay(renewed.id, new Date(now.getTime() + 4 * DAY), new Date(now.getTime() + 34 * DAY));

    const [missed, backAgain] = [await makeUser(), await makeUser()];
    for (const user of [missed, backAgain]) await pay(user.id, ago(20), new Date(now.getTime() + 20 * DAY));
    const classes = [];
    for (const day of [9, 6, 3]) {
      classes.push(
        await prisma.liveClass.create({
          data: { kind: 'MOCK_REVIEW', subjectName: 'Watch Mathematics', startsAt: ago(day), published: true },
        }),
      );
    }
    await prisma.liveClassAttendance.create({ data: { classId: classes[0].id, userId: missed.id, joinedAt: ago(9) } });
    await prisma.liveClassAttendance.create({ data: { classId: classes[2].id, userId: backAgain.id, joinedAt: ago(3) } });

    await refreshWatchFlags(now);
    assert.equal((await flagsOf(ending.id)).includes('PRO_ENDING'), true);
    assert.equal((await flagsOf(renewed.id)).includes('PRO_ENDING'), false);
    assert.deepEqual(await flagsOf(missed.id), ['MISSED_CLASS']);
    assert.match((await flagOf(missed.id, 'MISSED_CLASS')).detail, /^Missed 2 classes in a row: Mock review on /);
    assert.deepEqual(await flagsOf(backAgain.id), [], 'joined the latest one');

    // Nobody got to them before it ran out: still listed, until they renew.
    await refreshWatchFlags(new Date(now.getTime() + 6 * DAY));
    assert.equal((await flagsOf(ending.id)).includes('PRO_ENDING'), true);
    await pay(ending.id, now, new Date(now.getTime() + 40 * DAY));
    await refreshWatchFlags(now);
    assert.equal((await flagsOf(ending.id)).includes('PRO_ENDING'), false);
  });

  test('the thresholds are settings', async () => {
    const quiet = await makeUser({ createdAt: ago(20) });
    await quiz(quiet.id, ago(3.5));
    await refreshWatchFlags(now);
    assert.deepEqual(await flagsOf(quiet.id), []);
    await prisma.watchSettings.create({ data: { inactiveDays: 3 } });
    await refreshWatchFlags(now);
    assert.deepEqual(await flagsOf(quiet.id), ['INACTIVE']);
  });
});
