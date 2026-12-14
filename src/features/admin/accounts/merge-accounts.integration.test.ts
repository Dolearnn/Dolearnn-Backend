// Must come first: it points the app at the test database.
import { integrationEnabled as enabled } from '../../quiz/integration-test-env';
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';
import { AccountStatus, LeadSource, PlanProduct, Role, type User } from '@prisma/client';
import { prisma } from '../../../lib/prisma';
import { registerSchema } from '../../auth/auth.schemas';
import { loginWithPassword, registerAccount } from '../../auth/auth.service';
import { getPlan, recordOfflinePurchase } from '../../billing/billing.service';
import { inviteCodeFor, inviterId } from '../../invites/invites.service';
import { listPeople, listPeopleSchema } from '../people/people.service';
import { changeEmail, emailToFix } from './change-email';
import { compareAccounts, findDuplicates, MERGE_COVERS, mergeAccounts } from './merge-accounts';

/*
 * The Students page (P3-5): one list of everyone, merging two accounts of one
 * student with the history kept, and correcting an email.
 *
 *   QUIZ_TEST_DATABASE_URL=postgresql://.../quiz_test npx tsx --test src/features/admin/accounts/merge-accounts.integration.test.ts
 */
const EMAIL = '@merge.test';
const PASSWORD = 'a-long-Passw0rd';
const DAY = 24 * 60 * 60 * 1000;
let seq = 0;

describe('two accounts of one student', { skip: !enabled }, () => {
  let admin: User;
  let subjectId: string;
  let topicIds: string[];

  const clear = async () => {
    await prisma.auditLog.deleteMany({ where: { actor: { email: { endsWith: EMAIL } } } });
    await prisma.lead.deleteMany({ where: { email: { endsWith: EMAIL } } });
    await prisma.user.deleteMany({ where: { OR: [{ email: { endsWith: EMAIL } }, { mergedInto: { email: { endsWith: EMAIL } } }] } });
  };
  const fresh = (id: string) => prisma.user.findUniqueOrThrow({ where: { id }, include: { learnerProfile: true, parentProfile: true } });
  async function signUp(name: string, ref?: string, password = PASSWORD) {
    const email = `${name.toLowerCase().replace(/\s/g, '-')}-${(seq += 1)}${EMAIL}`;
    await registerAccount(registerSchema.parse({ name, email, password, source: ref ? { utmSource: 'invite', ref } : undefined }));
    return prisma.user.findUniqueOrThrow({ where: { email } });
  }
  const quiz = (userId: string, scorePercent: number, daysAgo = 0) =>
    prisma.quizAttempt.create({
      data: {
        userId,
        subjectId,
        mode: 'PRACTICE',
        status: 'SUBMITTED',
        startedAt: new Date(Date.now() - daysAgo * DAY),
        submittedAt: new Date(Date.now() - daysAgo * DAY),
        scorePercent,
        questionIds: [],
        totalQuestions: 10,
        timeLimitSecs: 600,
        expiresAt: new Date(Date.now() - daysAgo * DAY + 600_000),
      },
    });
  const topicStat = (userId: string, topicId: string, attempted: number, correct: number) =>
    prisma.userTopicStat.create({ data: { learnerId: userId, userId, topicId, attempted, correct, lastAttemptAt: new Date() } });
  const pay = (user: User) =>
    recordOfflinePurchase(admin, { email: user.email, product: PlanProduct.PRO_MONTH, bankReference: `MERGE${Date.now()}${(seq += 1)}`, amount: 7000 });
  const merge = (keep: User, remove: User, emailFrom = keep) => mergeAccounts(admin, { keepId: keep.id, removeId: remove.id, emailFromId: emailFrom.id });

  before(async () => {
    await clear();
    await prisma.billingSettings.upsert({ where: { id: 'default' }, create: { id: 'default' }, update: { graceDays: 3 } });
    const subject = await prisma.subject.upsert({ where: { slug: 'merge-test' }, update: {}, create: { slug: 'merge-test', name: 'Merge test' } });
    subjectId = subject.id;
    topicIds = [];
    for (const slug of ['one', 'two']) {
      const topic = await prisma.topic.upsert({
        where: { subjectId_slug: { subjectId, slug } },
        update: {},
        create: { subjectId, slug, name: slug },
      });
      topicIds.push(topic.id);
    }
  });
  beforeEach(async () => {
    await clear();
    admin = await prisma.user.create({ data: { email: `admin${EMAIL}`, name: 'Admin', role: Role.ADMIN } });
  });
  after(async () => {
    if (enabled) {
      await clear();
      await prisma.subject.deleteMany({ where: { slug: 'merge-test' } });
    }
    await prisma.$disconnect();
  });

  test('the history of both is on the account that is kept', async () => {
    const keep = await signUp('Ada Obi');
    const remove = await signUp('Ada Obi', undefined, 'the-Other-passw0rd');
    await quiz(keep.id, 40, 3);
    await quiz(remove.id, 80, 1);
    await quiz(remove.id, 60, 2);
    await topicStat(keep.id, topicIds[0], 10, 4);
    await topicStat(remove.id, topicIds[0], 5, 5);
    await topicStat(remove.id, topicIds[1], 8, 2);
    await prisma.learnerProfile.update({ where: { userId: keep.id }, data: { department: 'ARTS' } });
    await prisma.learnerProfile.update({ where: { userId: remove.id }, data: { department: 'SCIENCE', whatsapp: '08031234567', school: 'Kings College', onboardingCompleted: true } });
    await prisma.notification.create({ data: { userId: remove.id, role: Role.STUDENT, title: 'Hi', body: 'Hi' } });
    for (const { id } of [keep, remove]) await prisma.nudge.create({ data: { userId: id, day: '2026-12-01', kind: 'DAY_2', title: 'Hi' } });
    await prisma.weeklyGoal.create({ data: { userId: remove.id, practiceDays: 5 } });

    const { account } = await merge(keep, remove);
    assert.equal(account.quizzes, 3);

    const stats = await prisma.userTopicStat.findMany({ where: { userId: { in: [keep.id, remove.id] } }, orderBy: { attempted: 'desc' } });
    assert.deepEqual(
      stats.map(({ learnerId, userId, topicId, attempted, correct }) => ({ learnerId, userId, topicId, attempted, correct })),
      [
        { learnerId: keep.id, userId: keep.id, topicId: topicIds[0], attempted: 15, correct: 9 },
        { learnerId: keep.id, userId: keep.id, topicId: topicIds[1], attempted: 8, correct: 2 },
      ],
    );
    const kept = await fresh(keep.id);
    assert.equal(kept.learnerProfile?.department, 'ARTS', 'what the kept account says wins');
    assert.equal(kept.learnerProfile?.whatsapp, '08031234567');
    assert.equal(kept.learnerProfile?.school, 'Kings College');
    assert.equal(kept.learnerProfile?.onboardingCompleted, true);
    assert.equal(await prisma.notification.count({ where: { userId: keep.id, title: 'Hi' } }), 1);
    assert.equal(await prisma.nudge.count({ where: { userId: keep.id } }), 1);
    assert.equal((await prisma.weeklyGoal.findUnique({ where: { userId: keep.id } }))?.practiceDays, 5);

    const old = await fresh(remove.id);
    assert.equal(old.mergedIntoId, keep.id);
    assert.equal(old.status, AccountStatus.DEACTIVATED);
    assert.equal(old.tokenVersion, remove.tokenVersion + 1, 'signed out everywhere');
    assert.equal(await prisma.quizAttempt.count({ where: { userId: remove.id } }), 0);
  });

  test('either email signs in to the kept account', async () => {
    const keep = await signUp('Bola Ade');
    const remove = await signUp('Bola Ade', undefined, 'the-Other-passw0rd');
    await merge(keep, remove);
    for (const email of [keep.email, remove.email]) {
      const { user } = await loginWithPassword({ email, password: PASSWORD });
      assert.equal(user.id, keep.id);
    }
    await assert.rejects(registerAccount(registerSchema.parse({ name: 'Bola', email: remove.email, password: PASSWORD })));
    // A payment recorded under the old address reaches the student.
    await pay(remove);
    assert.equal((await getPlan(keep.id)).plan, 'PRO');
  });

  test('the other email can be the one kept, and a third account can follow', async () => {
    const first = await signUp('Chidi Eze');
    const second = await signUp('Chidi Eze');
    const third = await signUp('Chidi Eze');
    const { account } = await merge(first, second, second);
    assert.equal(account.email, second.email);
    assert.equal((await fresh(second.id)).email, first.email);
    await merge(third, await fresh(first.id));
    for (const email of [first.email, second.email, third.email]) {
      assert.equal((await loginWithPassword({ email, password: PASSWORD })).user.id, third.id);
    }
  });

  test('Pro on both accounts is added up, not lost', async () => {
    const keep = await signUp('Dayo Ojo');
    const remove = await signUp('Dayo Ojo');
    await pay(keep);
    await pay(remove);
    const single = (await getPlan(keep.id)).proUntil!;
    const days = Math.round((single.getTime() - Date.now()) / DAY);
    await merge(keep, remove);
    const both = (await getPlan(keep.id)).proUntil!;
    assert.equal(Math.round((both.getTime() - Date.now()) / DAY), days * 2);
    assert.equal(await prisma.planPurchase.count({ where: { userId: keep.id } }), 2);
  });

  test('an account invited by the other does not become its own friend', async () => {
    const keep = await signUp('Efe Uko');
    const code = await inviteCodeFor(keep.id);
    const remove = await signUp('Efe Uko', code);
    const friend = await signUp('Friend', await inviteCodeFor(remove.id));
    await pay(remove);
    const before = await prisma.proBonus.count({ where: { userId: { in: [keep.id, remove.id] } } });
    await merge(keep, remove);
    assert.equal((await fresh(keep.id)).referredById, null);
    assert.equal((await fresh(friend.id)).referredById, keep.id);
    assert.equal(await prisma.proBonus.count({ where: { userId: keep.id } }), before);
    assert.equal(await prisma.proBonus.count({ where: { userId: keep.id, friendId: keep.id } }), 0);
    assert.equal(await inviterId((await fresh(remove.id)).inviteCode!), keep.id, 'a link already shared still counts');
  });

  test('tutoring moves with its history, in place of an empty profile', async () => {
    const keep = await signUp('Femi Alao');
    const remove = await signUp('Femi Alao');
    const parents = await Promise.all([fresh(keep.id), fresh(remove.id)]);
    const child = (parentId: string) => prisma.student.create({ data: { parentId, fullName: 'Femi Alao', grade: 'SS3' } });
    const empty = await child(parents[0].parentProfile!.id);
    const real = await child(parents[1].parentProfile!.id);
    await prisma.goal.create({ data: { studentId: real.id, title: 'Pass maths' } });
    await merge(keep, remove);
    const left = await prisma.student.findMany({ where: { parentId: parents[0].parentProfile!.id } });
    assert.deepEqual(left.map((row) => row.id), [real.id]);
    assert.notEqual(left[0].id, empty.id);
  });

  test('accounts that cannot be merged are refused', async () => {
    const one = await signUp('Gbenga Isa');
    const two = await signUp('Gbenga Isa');
    await assert.rejects(merge(one, one), /two different/);
    await assert.rejects(merge(one, admin), /not found/);
    await merge(one, two);
    await assert.rejects(merge(one, two), /already been merged/);
    await assert.rejects(compareAccounts(one.id, two.id), /already been merged/);
  });

  test('likely duplicates are suggested, and gone once merged', async () => {
    const one = await signUp('Hauwa Bello');
    const two = await signUp('Bello Hauwa');
    const ours = async () => (await findDuplicates()).filter((pair) => pair.accounts.some(({ id }) => id === one.id));
    const [pair] = await ours();
    assert.deepEqual(pair.reasons, ['NAME']);
    assert.deepEqual(pair.accounts.map(({ id }) => id).sort(), [one.id, two.id].sort());
    await quiz(two.id, 50);
    assert.equal((await compareAccounts(one.id, two.id)).accounts[0].id, two.id, 'the one with more history first');
    await merge(two, one);
    assert.equal((await ours()).length, 0);
  });

  test('every table that belongs to a user is dealt with', async () => {
    const tables = await prisma.$queryRaw<Array<{ name: string }>>`
      SELECT DISTINCT c.conrelid::regclass::text AS "name" FROM pg_constraint c
      WHERE c.contype = 'f' AND c.confrelid = '"User"'::regclass
      UNION SELECT '"' || table_name || '"' FROM information_schema.columns WHERE table_schema = 'public' AND column_name = 'userId'`;
    assert.deepEqual(tables.map(({ name }) => name.replace(/"/g, '')).filter((name) => !MERGE_COVERS.has(name)), []);
  });

  test('a mistyped email is corrected, and a taken one refused', async () => {
    const user = await signUp('Ife Cole');
    const other = await signUp('Other Person');
    await prisma.user.update({ where: { id: user.id }, data: { email: `ife${seq}@gmil.com` } });
    try {
      assert.equal((await emailToFix(user.id)).suggestion, `ife${seq}@gmail.com`);
      await assert.rejects(changeEmail(admin, user.id, other.email), /merge the two accounts/);
      await changeEmail(admin, user.id, ` Ife.Cole${EMAIL.toUpperCase()} `);
      assert.equal((await loginWithPassword({ email: `ife.cole${EMAIL}`, password: PASSWORD })).user.id, user.id);
    } finally {
      await prisma.user.deleteMany({ where: { id: user.id } });
    }
  });

  test('after a merge the old address can be taken back', async () => {
    const keep = await signUp('Jide Ola');
    const remove = await signUp('Jide Ola');
    await merge(keep, remove);
    await changeEmail(admin, keep.id, remove.email);
    assert.equal((await fresh(keep.id)).email, remove.email);
    assert.equal((await loginWithPassword({ email: keep.email, password: PASSWORD })).user.id, keep.id);
  });

  test('one list: leads, Free, Pro and Expired, each person once', async () => {
    const name = `Kemi${(seq += 1)}`;
    const free = await signUp(`${name} Free`);
    const pro = await signUp(`${name} Pro`);
    const bonus = await signUp(`${name} Invited`, await inviteCodeFor(free.id));
    const expired = await signUp(`${name} Expired`);
    const twin = await signUp(`${name} Free`);
    await pay(pro);
    await pay(expired);
    await prisma.planPurchase.updateMany({
      where: { userId: expired.id },
      data: { startsAt: new Date(Date.now() - 60 * DAY), endsAt: new Date(Date.now() - 30 * DAY) },
    });
    await topicStat(free.id, topicIds[0], 20, 5);
    await prisma.learnerProfile.update({ where: { userId: free.id }, data: { stage: 'SS3', department: 'SCIENCE' } });
    const lead = `lead-${seq}${EMAIL}`;
    for (const source of [LeadSource.WAITLIST, LeadSource.NEWSLETTER]) {
      await prisma.lead.create({ data: { source, email: lead, fullName: source === 'WAITLIST' ? `${name} Lead` : null } });
    }
    await prisma.lead.create({ data: { source: LeadSource.WAITLIST, email: free.email, fullName: `${name} Signed up` } });
    await merge(free, twin);

    const list = (more: Record<string, string> = {}) => listPeople(listPeopleSchema.parse({ search: name, ...more }));
    const all = await list();
    assert.deepEqual(all.counts, { LEAD: 1, FREE: 1, PRO: 2, EXPIRED: 1, ARCHIVED: 0 });
    assert.equal(all.pagination.total, 5);
    const row = (id: string) => all.people.find((person) => person.id === id)!;
    assert.deepEqual([free, pro, bonus, expired].map(({ id }) => row(id).plan), ['FREE', 'PRO', 'PRO', 'EXPIRED']);
    assert.equal(row(free.id).band, 'struggling');
    assert.equal(row(free.id).email, null, 'a learner’s email stays out of the list');
    const leads = (await list({ plan: 'LEAD' })).people;
    assert.equal(leads.length, 1);
    assert.deepEqual(leads[0].leadSources?.sort(), ['NEWSLETTER', 'WAITLIST']);
    assert.equal(leads[0].email, lead);

    const ids = async (more: Record<string, string>) => (await list(more)).people.map((person) => person.id);
    assert.deepEqual(await ids({ band: 'struggling' }), [free.id]);
    assert.deepEqual(await ids({ level: 'SS3', department: 'SCIENCE' }), [free.id]);
    assert.deepEqual(await ids({ band: 'strong' }), []);
    assert.deepEqual(await ids({ plan: 'EXPIRED' }), [expired.id]);
  });
});
