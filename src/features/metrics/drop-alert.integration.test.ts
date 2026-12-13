// Must come first: it points the app at the test database.
import { integrationEnabled as enabled } from '../quiz/integration-test-env';
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { QuizMode, Role } from '@prisma/client';
import { prisma } from '../../lib/prisma';
import { handleAdminAlert, listAdminAlerts } from '../alerts/alerts.service';
import { checkForBigDrops } from './drop-alert';

const DOMAIN = '@drop-itest.local';
// Weeks no other test uses: Mondays 2, 9, 16 and 23 May 2033.
const lagos = (day: string, time = '12:00') => new Date(`2033-05-${day}T${time}:00+01:00`);

describe('big-drop alerts', { skip: enabled ? false : 'set QUIZ_TEST_DATABASE_URL to a test database to run' }, () => {
  let subjectId: string;
  let adminId: string;

  const cleanUp = async () => {
    await prisma.adminAlert.deleteMany({ where: { kind: 'BIG_DROP' } });
    await prisma.user.deleteMany({ where: { email: { endsWith: DOMAIN } } });
    await prisma.subject.deleteMany({ where: { slug: 'drop-itest' } });
  };

  /** `total` sign-ups that day, of whom `activated` finished a quiz an hour later. */
  async function signUps(day: string, total: number, activated: number, source = (_: number) => 'direct') {
    const people = Array.from({ length: total }, (_, i) => ({
      id: `drop-${day}-${i}`,
      email: `${day}-${i}${DOMAIN}`,
      name: `Drop ${i}`,
      role: Role.STUDENT,
      signupSource: source(i),
      createdAt: lagos(day),
    }));
    await prisma.user.createMany({ data: people });
    await prisma.quizAttempt.createMany({
      data: people.slice(0, activated).map((person) => ({
        userId: person.id,
        subjectId,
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
  const drops = () => prisma.adminAlert.findMany({ where: { kind: 'BIG_DROP' }, orderBy: { createdAt: 'asc' } });

  before(async () => {
    await cleanUp();
    subjectId = (await prisma.subject.create({ data: { slug: 'drop-itest', name: 'Drop itest', isActive: true } })).id;
    adminId = (await prisma.user.create({ data: { email: `admin${DOMAIN}`, name: 'Admin', role: Role.ADMIN, createdAt: lagos('01') } })).id;
    await signUps('03', 20, 16); // Tuesday: 80%
    await signUps('10', 20, 10); // Tuesday: 50%, 30 points down
    await signUps('17', 20, 9); // Tuesday: 45%, only 5 points down
    await signUps('24', 8, 0); // Tuesday: 0%, but too few students
  });
  after(async () => {
    await cleanUp();
    await prisma.$disconnect();
  });

  test('raised once, with the numbers and a link to the students, and gone once handled', async () => {
    assert.equal((await checkForBigDrops(lagos('11', '22:00'))).raised, 0, 'not at night');
    assert.equal((await checkForBigDrops(lagos('11'))).raised, 1);
    assert.equal((await checkForBigDrops(lagos('11', '13:00'))).raised, 0);

    const [alert] = await drops();
    assert.equal(alert.title, 'Activated fell 30 points');
    assert.equal(alert.body, '80% in the same days last week, 50% now (10 of 20 students).');
    assert.equal(alert.link, `/admin?drop=activated&from=${lagos('09', '00:00').toISOString()}&to=${lagos('11').toISOString()}`);
    assert.equal((await listAdminAlerts()).actNow.find((row) => row.id === alert.id)?.canHandle, true);

    await handleAdminAlert(adminId, alert.id);
    assert.equal((await checkForBigDrops(lagos('12'))).raised, 0, 'not again the same week');
    assert.equal((await checkForBigDrops(lagos('16'))).raised, 0, 'nor on the Monday after');
  });

  test('not for a small move or a handful of students', async () => {
    assert.equal((await checkForBigDrops(lagos('18'))).raised, 0);
    assert.equal((await checkForBigDrops(lagos('25'))).raised, 0);
  });

  test('names the group that fell harder than the whole', async () => {
    // June: WhatsApp sign-ups go from 100% to 0%, the rest hold at 100%.
    const half = (i: number) => (i < 10 ? 'direct' : 'whatsapp');
    await signUps('31', 20, 20, half);
    await prisma.user.updateMany({ where: { id: { startsWith: 'drop-31-' } }, data: { createdAt: new Date('2033-06-07T12:00:00+01:00') } });
    await prisma.quizAttempt.updateMany({
      where: { userId: { startsWith: 'drop-31-' } },
      data: { startedAt: new Date('2033-06-07T13:00:00+01:00'), submittedAt: new Date('2033-06-07T13:00:00+01:00') },
    });
    await signUps('28', 20, 10, half);
    await prisma.user.updateMany({ where: { id: { startsWith: 'drop-28-' } }, data: { createdAt: new Date('2033-06-14T12:00:00+01:00') } });
    await prisma.quizAttempt.updateMany({
      where: { userId: { startsWith: 'drop-28-' } },
      data: { startedAt: new Date('2033-06-14T13:00:00+01:00'), submittedAt: new Date('2033-06-14T13:00:00+01:00') },
    });
    assert.equal((await checkForBigDrops(new Date('2033-06-15T12:00:00+01:00'))).raised, 1);
    const alert = await prisma.adminAlert.findFirstOrThrow({ where: { key: 'drop:activated:2033-06-13' } });
    assert.match(alert.body, /The biggest fall is among sign-ups from WhatsApp: 100 points\.$/);
  });

  test('a Monday looks at the whole week that just ended', async () => {
    await prisma.adminAlert.deleteMany({ where: { kind: 'BIG_DROP' } });
    assert.equal((await checkForBigDrops(lagos('16', '08:00'))).raised, 1);
    assert.match((await drops())[0].body, /^80% the week before, 50% now/);
  });
});
