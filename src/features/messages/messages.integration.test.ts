// Must be first: it points DATABASE_URL at the test database before Prisma loads.
import { integrationEnabled as enabled } from '../quiz/integration-test-env';
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';
import { LeadSource, Prisma, QuizMode, Role } from '@prisma/client';
import { prisma } from '../../lib/prisma';
import { sendNudge } from '../nudges/nudges';
import { turnOffRemindersWithLink, unsubscribeLink } from '../reminders/reminders.service';
import { countGroups, findAudience } from './audience';
import { fill, listAutoMessages, saveAutoMessage } from './auto';
import { cancelBroadcast, createBroadcast, getBroadcast, listBroadcasts, markWhatsappSent, previewBroadcast, sendDueBroadcasts, type Draft } from './broadcast';
import { messageEmail, withTracking } from './deliver';
import { markClicked, markSeen } from './results';

const EMAIL_DOMAIN = '@message-itest.local';
// Far from the other tests: June 2034.
const lagos = (day: number, time = '12:00') => new Date(`2034-06-${String(day).padStart(2, '0')}T${time}:00+01:00`);

test('details are filled in, or the message is not sent', () => {
  assert.equal(fill('Hi {first_name}, try {weakest_topic}', { first_name: 'Ada', weakest_topic: 'Algebra' }), 'Hi Ada, try Algebra');
  assert.equal(fill('You got {score}', { score: null }), null);
});

test('only the button of an email is tracked', () => {
  const email = messageEmail({ id: 'u1', email: 'a@b.c', name: 'Ada' }, { title: 'T', body: 'B <b>', cta: 'Go', path: '/student/plan?plan=pro_3m' });
  const tracked = withTracking(email, '/student/plan?plan=pro_3m', 'abc');
  assert.match(tracked.html!, /href="[^"]+\/student\/plan\?plan=pro_3m&m=abc"/);
  assert.match(tracked.text, /Go: \S+pro_3m&m=abc\n/);
  assert.equal(tracked.html!.match(/m=abc/g)!.length, 1);
  assert.match(tracked.html!, /B &lt;b&gt;/);
});

describe('messages', { skip: enabled ? false : 'set QUIZ_TEST_DATABASE_URL to a test database to run' }, () => {
  let adminId: string;
  let subjectId: string;
  let topicId: string;
  let serial = 0;

  const makeUser = (role: Role = Role.STUDENT, extra: Partial<Prisma.UserCreateInput> = {}) => {
    serial += 1;
    return prisma.user.create({
      data: { email: `m${serial}-${Date.now()}${EMAIL_DOMAIN}`, name: `Person${serial} Message`, role, createdAt: lagos(1), ...extra },
      select: { id: true, role: true, email: true, name: true, emailRemindersOff: true },
    });
  };
  const quiz = (userId: string, at: Date, scorePercent = 40) =>
    prisma.quizAttempt.create({
      data: { userId, subjectId, mode: QuizMode.PRACTICE, status: 'SUBMITTED', questionIds: [], totalQuestions: 10, startedAt: at, submittedAt: at, scorePercent, answers: {} },
    });
  const toStudent = (userId: string, extra: Partial<Draft> = {}): Draft => ({
    audience: { type: 'student', userId },
    channels: ['in_app'],
    title: 'Hello {first_name}',
    body: 'A short note.',
    cta: 'Open',
    destination: 'practice',
    ...extra,
  });
  /** Creates one to go out at `at`, then sends what is due. */
  const send = async (draft: Draft, at: Date) => {
    const message = await createBroadcast(adminId, { ...draft, sendAt: at }, new Date(at.getTime() - 60_000));
    await sendDueBroadcasts(() => at);
    return message.id;
  };

  const cleanUp = async () => {
    await prisma.broadcast.deleteMany({});
    await prisma.autoMessage.deleteMany({});
    await prisma.lead.deleteMany({ where: { email: { endsWith: EMAIL_DOMAIN } } });
    await prisma.user.deleteMany({ where: { email: { endsWith: EMAIL_DOMAIN } } });
    await prisma.subject.deleteMany({ where: { slug: { startsWith: 'message-itest' } } });
  };

  before(async () => {
    await cleanUp();
    adminId = (await makeUser(Role.ADMIN)).id;
    subjectId = (await prisma.subject.create({ data: { name: 'Message Itest', slug: 'message-itest' } })).id;
    topicId = (await prisma.topic.create({ data: { name: 'Message Algebra', slug: 'message-itest-algebra', subjectId } as never })).id;
  });
  beforeEach(() => prisma.broadcast.deleteMany({}));
  after(async () => {
    await cleanUp();
    await prisma.$disconnect();
  });

  const inGroup = async (group: 'no_quiz' | 'came_once' | 'inactive' | 'locked_out' | 'pro_ending', userId: string, now: Date) =>
    (await findAudience({ type: 'group', group }, now)).some((person) => person.userId === userId);

  test('groups follow what learners did, and leave test accounts out', async () => {
    const fresh = await makeUser();
    const once = await makeUser();
    const often = await makeUser();
    const staff = await makeUser(Role.STUDENT, { isTest: true });
    const locked = await makeUser(Role.STUDENT, { failedSignIns: 9 });
    await quiz(once.id, lagos(3, '09:00'));
    await quiz(once.id, lagos(3, '20:00'));
    await quiz(often.id, lagos(3));
    await quiz(often.id, lagos(9));

    assert.equal(await inGroup('no_quiz', fresh.id, lagos(10)), true);
    assert.equal(await inGroup('no_quiz', once.id, lagos(10)), false);
    assert.equal(await inGroup('no_quiz', staff.id, lagos(10)), false);
    assert.equal(await inGroup('came_once', once.id, lagos(3, '21:00')), false, 'still their first day');
    assert.equal(await inGroup('came_once', once.id, lagos(4)), true);
    assert.equal(await inGroup('came_once', often.id, lagos(10)), false);
    assert.equal(await inGroup('inactive', once.id, lagos(7)), false);
    assert.equal(await inGroup('inactive', once.id, lagos(8)), true);
    assert.equal(await inGroup('locked_out', locked.id, lagos(10)), true);

    await prisma.planPurchase.create({
      data: { userId: often.id, product: 'PRO_MONTH', amount: 7000, reference: `msg-${often.id}`, status: 'PAID', gateway: 'OFFLINE', paidAt: lagos(1), startsAt: lagos(1), endsAt: lagos(16) },
    });
    assert.equal(await inGroup('pro_ending', often.id, lagos(8)), false);
    assert.equal(await inGroup('pro_ending', often.id, lagos(10)), true);
    assert.ok((await countGroups(lagos(10))).find((row) => row.group === 'came_once')!.count >= 1);
  });

  test('a level in a subject, by class', async () => {
    const learner = await makeUser(Role.STUDENT, { learnerProfile: { create: { stage: 'SS3' } } });
    await prisma.userTopicStat.create({ data: { learnerId: learner.id, userId: learner.id, topicId, attempted: 10, correct: 5 } });
    const found = async (band: 'struggling' | 'average', stage?: 'SS2' | 'SS3') =>
      (await findAudience({ type: 'band', subjectId, band, stage }, lagos(10))).some((person) => person.userId === learner.id);
    assert.equal(await found('average', 'SS3'), true);
    assert.equal(await found('average'), true);
    assert.equal(await found('average', 'SS2'), false);
    assert.equal(await found('struggling', 'SS3'), false);
  });

  test('one message a day per person, none at night, and only once each', async () => {
    const learner = await makeUser();
    await assert.rejects(createBroadcast(adminId, toStudent(learner.id), lagos(11, '22:00')), /between 9 pm and 7 am/);
    await assert.rejects(createBroadcast(adminId, { ...toStudent(learner.id), sendAt: lagos(11, '06:00') }, lagos(10)), /between 9 pm and 7 am/);

    const id = await send(toStudent(learner.id), lagos(11));
    await sendDueBroadcasts(() => lagos(11));
    const notes = await prisma.notification.findMany({ where: { userId: learner.id } });
    assert.deepEqual(notes.map((note) => note.title), [`Hello ${learner.name.split(' ')[0]}`]);
    assert.equal((await listBroadcasts()).find((row) => row.id === id)?.status, 'SENT');

    assert.equal((await previewBroadcast(toStudent(learner.id), lagos(11, '15:00'))).left.hadToday, 1);
    await assert.rejects(createBroadcast(adminId, toStudent(learner.id), lagos(11, '15:00')), /Nobody would get this/);
    assert.equal((await previewBroadcast({ ...toStudent(learner.id), sendAt: lagos(12) }, lagos(11, '15:00'))).count, 1, 'tomorrow is fine');
    // Two scheduled for the same day: the second is dropped when it is due.
    await createBroadcast(adminId, { ...toStudent(learner.id), sendAt: lagos(12, '10:00') }, lagos(11, '16:00'));
    await createBroadcast(adminId, { ...toStudent(learner.id), sendAt: lagos(12, '11:00') }, lagos(11, '16:00'));
    await sendDueBroadcasts(() => lagos(12));
    assert.equal(await prisma.notification.count({ where: { userId: learner.id } }), 2);
  });

  test('a message due at night waits for the morning; a cancelled one never goes', async () => {
    const learner = await makeUser();
    await createBroadcast(adminId, { ...toStudent(learner.id), sendAt: lagos(13, '20:59') }, lagos(13));
    await sendDueBroadcasts(() => lagos(13, '21:05'));
    assert.equal(await prisma.notification.count({ where: { userId: learner.id } }), 0);
    await sendDueBroadcasts(() => lagos(14, '07:00'));
    assert.equal(await prisma.notification.count({ where: { userId: learner.id } }), 1);

    const later = await createBroadcast(adminId, { ...toStudent(learner.id), sendAt: lagos(15) }, lagos(14));
    await cancelBroadcast(later.id);
    await sendDueBroadcasts(() => lagos(15));
    assert.equal(await prisma.notification.count({ where: { userId: learner.id } }), 1);
    await assert.rejects(cancelBroadcast(later.id), /already/);
  });

  test('more than 50 people needs a second yes', async () => {
    await prisma.user.createMany({
      data: Array.from({ length: 51 }, (_, i) => ({ email: `big${i}-${Date.now()}${EMAIL_DOMAIN}`, name: `Big ${i}`, role: Role.STUDENT })),
    });
    const draft: Draft = { ...toStudent(''), audience: { type: 'group', group: 'no_quiz' } };
    const at = lagos(16);
    assert.equal((await previewBroadcast(draft, at)).largeGroup, true);
    await assert.rejects(createBroadcast(adminId, { ...draft, sendAt: lagos(17) }, at), /Confirm the number/);
    await createBroadcast(adminId, { ...draft, sendAt: lagos(17), confirmLargeGroup: true }, at);
    await prisma.user.deleteMany({ where: { email: { startsWith: 'big', endsWith: EMAIL_DOMAIN } } });
  });

  test('people without a detail, or with no way to reach them, are left out and counted', async () => {
    const learner = await makeUser(Role.STUDENT, { emailRemindersOff: true });
    const noScore = await previewBroadcast(toStudent(learner.id, { body: 'You got {score}.' }), lagos(18));
    assert.deepEqual([noScore.count, noScore.left.missingDetail], [0, 1]);
    const emailOnly = await previewBroadcast(toStudent(learner.id, { channels: ['email'] }), lagos(18));
    assert.deepEqual([emailOnly.count, emailOnly.left.cannotReach], [0, 1]);
    await quiz(learner.id, lagos(17), 70);
    assert.equal((await previewBroadcast(toStudent(learner.id, { body: 'You got {score}.' }), lagos(18))).sample?.body, 'You got 70%.');
    await assert.rejects(previewBroadcast(toStudent(learner.id, { body: '{phone}' }), lagos(18)), /\{phone\} is not known/);
  });

  test('opened, tapped, acted', async () => {
    const learner = await makeUser();
    const id = await send(toStudent(learner.id), lagos(19));
    const results = async () => (await getBroadcast(id)).results;
    assert.deepEqual(await results(), { sent: 1, opened: 0, clicked: 0, acted: 0 });
    await markSeen(learner.id);
    assert.deepEqual(await results(), { sent: 1, opened: 1, clicked: 0, acted: 0 });
    const note = await prisma.notification.findFirstOrThrow({ where: { userId: learner.id } });
    const other = await makeUser();
    await markClicked({ notificationId: note.id, userId: other.id });
    assert.equal((await results()).clicked, 0, 'not by somebody else');
    await markClicked({ notificationId: note.id, userId: learner.id });
    await quiz(learner.id, lagos(22));
    assert.deepEqual(await results(), { sent: 1, opened: 1, clicked: 1, acted: 0 }, 'three days later is too late');
    await quiz(learner.id, lagos(20));
    assert.deepEqual(await results(), { sent: 1, opened: 1, clicked: 1, acted: 1 });
  });

  test('WhatsApp is prepared for each person and counts once it is opened', async () => {
    const learner = await makeUser(Role.STUDENT, { learnerProfile: { create: { whatsapp: '+2348031234567' } } });
    const id = await send(toStudent(learner.id, { channels: ['whatsapp'] }), lagos(19));
    const { people, results } = await getBroadcast(id);
    assert.equal(results.sent, 0);
    assert.match(people[0].whatsappUrl!, /^https:\/\/wa\.me\/2348031234567\?text=/);
    assert.match(decodeURIComponent(people[0].whatsappUrl!), new RegExp(`/student/practice\\?m=${people[0].id}`));
    await markWhatsappSent(id, people[0].id);
    assert.equal((await getBroadcast(id)).results.sent, 1);
  });

  test('leads: only those without an account, and they can stop the emails', async () => {
    const email = `lead-${Date.now()}${EMAIL_DOMAIN}`;
    const lead = await prisma.lead.create({ data: { source: LeadSource.WAITLIST, email, fullName: 'Lead Person' } });
    await prisma.lead.create({ data: { source: LeadSource.NEWSLETTER, email } });
    const mine = async () => (await findAudience({ type: 'group', group: 'leads' })).filter((person) => person.email === email);
    assert.deepEqual((await mine()).map((person) => person.name), ['Lead Person'], 'one row per address');
    await assert.rejects(
      previewBroadcast({ ...toStudent(''), audience: { type: 'group', group: 'leads' }, channels: ['email'] }, lagos(20)),
      /no account yet/,
    );
    const link = new URL(unsubscribeLink(`lead:${lead.id}`));
    await turnOffRemindersWithLink(link.searchParams.get('u')!, link.searchParams.get('c')!);
    assert.equal((await mine()).length, 0);
  });

  test('automatic messages: off means off, new words are used, results by kind', async () => {
    const learner = await makeUser();
    const nudge = { kind: 'comeback', title: 'Ours', body: 'Ours', cta: 'Go', path: '/student', vars: { topic: 'Algebra' } };
    await saveAutoMessage(adminId, 'comeback', { enabled: false });
    assert.equal((await sendNudge(learner, nudge, lagos(21))).sent, false);

    await assert.rejects(saveAutoMessage(adminId, 'comeback', { wording: { title: '{score}', body: 'x', cta: 'Go' } }), /cannot be used/);
    await saveAutoMessage(adminId, 'comeback', { enabled: true, wording: { title: '{first_name}, back to {topic}?', body: 'Five questions.', cta: 'Go' } });
    assert.equal((await sendNudge(learner, nudge, lagos(21))).sent, true);
    const note = await prisma.notification.findFirstOrThrow({ where: { userId: learner.id } });
    assert.equal(note.title, `${learner.name.split(' ')[0]}, back to Algebra?`);

    const row = (await listAutoMessages(lagos(22))).messages.find((message) => message.kind === 'comeback')!;
    assert.equal(row.edited, true);
    assert.equal(row.results.sent >= 1, true);
    await saveAutoMessage(adminId, 'comeback', { wording: null });
    assert.equal((await listAutoMessages(lagos(22))).messages.find((message) => message.kind === 'comeback')!.edited, false);
  });
});
