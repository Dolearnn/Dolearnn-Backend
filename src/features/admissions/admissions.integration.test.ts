// Must come first: it points the app at the test database.
import { integrationEnabled as enabled } from './integration-test-env';
import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, test } from 'node:test';
import jwt from 'jsonwebtoken';
import { createApp } from '../../app';
import { prisma } from '../../lib/prisma';
import * as access from './access';
import * as assessment from './assessment.service';
import * as consult from './consult.service';
import * as manageData from './manage-data.service';
import * as ops from './manage-ops.service';
import * as profile from './profile.service';

/*
 * Integration tests for DoLearnn Admissions against a real Postgres database.
 * They only run when ADMISSIONS_TEST_DATABASE_URL points at a database whose
 * address contains "test" (never production), with the schema applied:
 *
 *   ADMISSIONS_TEST_DATABASE_URL=postgresql://.../adm_test npm run test:admissions
 *
 * Payments, email and AI are switched off for the run.
 */

const EMAIL_DOMAIN = '@adm-itest.local';
const HOUR = 60 * 60 * 1000;

describe('admissions integration', { skip: enabled ? false : 'set ADMISSIONS_TEST_DATABASE_URL to a test database to run' }, () => {
  type TestUser = { id: string; email: string; role: 'STUDENT' | 'ADMIN' | 'TEACHER'; name: string; tokenVersion: number };
  const users: Record<string, TestUser> = {};
  const ids: Record<string, string> = {};

  async function makeUser(key: string, role: TestUser['role'] = 'STUDENT') {
    const user = await prisma.user.create({
      data: { email: `${key}-${Date.now()}${EMAIL_DOMAIN}`, name: `Test ${key}`, role },
      select: { id: true, email: true, role: true, name: true, tokenVersion: true },
    });
    users[key] = user as TestUser;
    return users[key]!;
  }

  async function cleanUp() {
    await prisma.admBooking.deleteMany({ where: { OR: [{ user: { email: { endsWith: EMAIL_DOMAIN } } }, { consultant: { user: { email: { endsWith: EMAIL_DOMAIN } } } }] } });
    await prisma.user.deleteMany({ where: { email: { endsWith: EMAIL_DOMAIN } } });
    await prisma.admInstitution.deleteMany({ where: { slug: { startsWith: 'itest-' } } });
    await prisma.admCourse.deleteMany({ where: { slug: { startsWith: 'itest-' } } });
    await prisma.admDataSource.deleteMany({ where: { title: { startsWith: 'ITEST' } } });
  }

  before(async () => {
    await cleanUp();

    const current = await prisma.admAcademicSession.findFirst({ where: { isCurrent: true } });
    assert.ok(current, 'the test database needs the admissions sessions (run prisma/admissions.sql)');
    ids.session = current.id;

    const admin = await makeUser('admin', 'ADMIN');
    const official = await manageData.createSource(admin.id, {
      title: 'ITEST official brochure',
      url: 'https://example.edu.ng/brochure',
      sourceType: 'OFFICIAL_BROCHURE',
      accessedAt: new Date(),
    });
    const news = await manageData.createSource(admin.id, { title: 'ITEST news article', url: 'https://news.example.com/a', sourceType: 'NEWS', accessedAt: new Date() });
    ids.official = official.id;
    ids.news = news.id;

    const institution = await manageData.createInstitution({
      name: 'ITEST Demo University',
      slug: 'itest-demo-university',
      type: 'UNIVERSITY',
      ownership: 'FEDERAL',
      state: 'Lagos',
      isDemo: true,
    });
    await manageData.setInstitutionStatus(institution.id, 'PUBLISHED');
    ids.institution = institution.id;
    const course = await manageData.createCourse({ name: 'ITEST Medicine', slug: 'itest-medicine', field: 'Health Sciences', careers: [], aliases: [] });
    const offering = await manageData.createOffering({ institutionId: institution.id, courseId: course.id, status: 'PUBLISHED' });
    ids.offering = offering.id;
    const requirement = await manageData.upsertRequirement(admin.id, {
      offeringId: offering.id,
      sessionId: ids.session!,
      minUtmeScore: 250,
      utmeRules: [
        { pick: 1, from: ['ENG'] },
        { pick: 1, from: ['BIO'] },
        { pick: 1, from: ['CHM'] },
        { pick: 1, from: ['PHY'] },
      ],
      olevelRules: [
        { pick: 1, from: ['ENG'], minGrade: 'C6' },
        { pick: 1, from: ['MTH'], minGrade: 'C6' },
        { pick: 1, from: ['BIO'], minGrade: 'C6' },
        { pick: 1, from: ['CHM'], minGrade: 'C6' },
        { pick: 1, from: ['PHY'], minGrade: 'C6' },
      ],
      olevelMinCredits: 5,
      olevelMaxSittings: 2,
      acceptedBodies: ['WAEC', 'NECO'],
      postUtmeRequired: false,
      otherConditions: [],
      sourceId: official.id,
    });
    ids.requirement = requirement.id;
  });

  after(async () => {
    await cleanUp();
    await prisma.$disconnect();
  });

  describe('academic profile', () => {
    test('results cannot be saved before agreeing to the profile terms', async () => {
      const learner = await makeUser('noconsent');
      await assert.rejects(
        profile.saveUtme(learner.id, { examYear: 2026, scores: [], total: 250 }),
        (error: Error & { statusCode?: number }) => error.statusCode === 409,
      );
      await assert.rejects(profile.saveProfile(learner.id, {}), /agree/);
    });

    test('UTME scores must add up and include English', async () => {
      const learner = await makeUser('learnerA');
      await profile.saveProfile(learner.id, { consent: true, stateOfOrigin: 'Ogun', preferredCourseIds: [] });
      await assert.rejects(
        profile.saveUtme(learner.id, {
          examYear: 2026,
          total: 300,
          scores: [
            { subjectCode: 'ENG', score: 70 },
            { subjectCode: 'BIO', score: 65 },
            { subjectCode: 'CHM', score: 60 },
            { subjectCode: 'PHY', score: 60 },
          ],
        }),
        /add up to 255/,
      );
      await assert.rejects(
        profile.saveUtme(learner.id, {
          examYear: 2026,
          scores: [
            { subjectCode: 'MTH', score: 70 },
            { subjectCode: 'BIO', score: 65 },
            { subjectCode: 'CHM', score: 60 },
            { subjectCode: 'PHY', score: 60 },
          ],
        }),
        /English is compulsory/,
      );
      const saved = await profile.saveUtme(learner.id, {
        examYear: 2026,
        scores: [
          { subjectCode: 'ENG', score: 70 },
          { subjectCode: 'BIO', score: 65 },
          { subjectCode: 'CHM', score: 60 },
          { subjectCode: 'PHY', score: 60 },
        ],
      });
      assert.equal(saved.profile?.utme[0]?.total, 255);
    });

    test("O'Level grades are checked against the exam body", async () => {
      const learner = users.learnerA!;
      await assert.rejects(
        profile.addSitting(learner.id, { body: 'WAEC', examYear: 2025, status: 'RELEASED', grades: [{ subjectCode: 'ENG', grade: 'B1' }] }),
        /not a WAEC grade/,
      );
      const saved = await profile.addSitting(learner.id, {
        body: 'WAEC',
        examYear: 2025,
        status: 'RELEASED',
        grades: [
          { subjectCode: 'ENG', grade: 'B3' },
          { subjectCode: 'MTH', grade: 'C4' },
          { subjectCode: 'BIO', grade: 'B2' },
          { subjectCode: 'CHM', grade: 'C5' },
          { subjectCode: 'PHY', grade: 'C6' },
        ],
      });
      assert.equal(saved.profile?.sittings.length, 1);
      assert.equal(saved.completion.steps.find((step) => step.key === 'olevel')?.done, true);
    });
  });

  describe('eligibility and verification', () => {
    test('an unverified requirement gives UNABLE_TO_VERIFY with a provisional result', async () => {
      const report = await assessment.checkEligibility(users.learnerA!.id, { offeringId: ids.offering!, save: true });
      assert.equal(report.outcome, 'UNABLE_TO_VERIFY');
      assert.equal(report.provisionalOutcome, 'ELIGIBLE');
      assert.ok(report.id);
    });

    test('verifying needs a source, and OFFICIAL needs an official one', async () => {
      const admin = users.admin!;
      await assert.rejects(
        manageData.verifyRecord(admin.id, { entityType: 'INSTITUTION', entityId: ids.institution!, status: 'VERIFIED' }),
        /verified against a source/,
      );
      await assert.rejects(
        manageData.verifyRecord(admin.id, { entityType: 'REQUIREMENT', entityId: ids.requirement!, status: 'OFFICIAL', sourceId: ids.news }),
        /marked official/,
      );
      await manageData.verifyRecord(admin.id, { entityType: 'REQUIREMENT', entityId: ids.requirement!, status: 'OFFICIAL' });
      const report = await assessment.checkEligibility(users.learnerA!.id, { offeringId: ids.offering!, save: false });
      assert.equal(report.outcome, 'ELIGIBLE');
    });

    test('a learner below the UTME minimum is not eligible, with a reason', async () => {
      const learner = await makeUser('learnerLow');
      await profile.saveProfile(learner.id, { consent: true });
      await profile.saveUtme(learner.id, {
        examYear: 2026,
        scores: [
          { subjectCode: 'ENG', score: 60 },
          { subjectCode: 'BIO', score: 60 },
          { subjectCode: 'CHM', score: 50 },
          { subjectCode: 'PHY', score: 50 },
        ],
      });
      const report = await assessment.checkEligibility(learner.id, { offeringId: ids.offering!, save: false });
      assert.equal(report.outcome, 'NOT_ELIGIBLE');
      assert.ok(report.checks.some((check) => check.status === 'NOT_MET'));
    });

    test('editing a verified record sends it back to UNVERIFIED with history', async () => {
      const admin = users.admin!;
      const input = {
        institutionId: ids.institution!,
        offeringId: ids.offering!,
        sessionId: ids.session!,
        kind: 'DEPARTMENTAL' as const,
        scoreType: 'UTME' as const,
        value: 270,
        sourceId: ids.official!,
      };
      await assert.rejects(manageData.createCutoff({ ...input, value: 420 }), /above the maximum/);
      const cutoff = await manageData.createCutoff(input);
      await manageData.verifyRecord(admin.id, { entityType: 'CUTOFF', entityId: cutoff.id, status: 'VERIFIED' });
      const edited = await manageData.updateCutoff(admin.id, cutoff.id, { ...input, value: 275 });
      assert.equal(edited.verification, 'UNVERIFIED');
      const history = await manageData.verificationHistory('CUTOFF', cutoff.id);
      assert.deepEqual(history.map((event) => event.toStatus), ['UNVERIFIED', 'VERIFIED']);
    });

    test('followers are told about an announcement only once it is verified', async () => {
      const admin = users.admin!;
      await profile.saveInstitution(users.learnerA!.id, ids.institution!, true);
      const announcement = await manageData.createAnnouncement(admin.id, {
        institutionId: ids.institution!,
        kind: 'POST_UTME_REGISTRATION',
        title: 'Screening registration opens',
        body: 'Registration for screening opens next week on the portal.',
      });
      const first = await manageData.publishAnnouncement(announcement.id, 'PUBLISHED');
      assert.equal(first.notified, 0);
      await manageData.verifyRecord(admin.id, { entityType: 'ANNOUNCEMENT', entityId: announcement.id, status: 'OFFICIAL', sourceId: ids.official });
      const second = await manageData.publishAnnouncement(announcement.id, 'PUBLISHED');
      assert.equal(second.notified, 1);
      const again = await manageData.publishAnnouncement(announcement.id, 'PUBLISHED');
      assert.equal(again.notified, 0);
      const notes = await profile.listMyNotifications(users.learnerA!.id);
      assert.ok(notes.some((note) => note.link === '/admissions/universities/itest-demo-university'));
    });
  });

  describe('consultations', () => {
    async function approvedConsultant(key: string, price: number) {
      const user = await makeUser(key, 'TEACHER');
      const categories = await consult.listCategories();
      await consult.applyAsConsultant(user, {
        displayName: `Consultant ${key}`,
        bio: 'Experienced admissions counsellor who has guided many students through UTME and Post-UTME.',
        qualifications: ['B.Ed Guidance and Counselling'],
        yearsExperience: 5,
        price,
        sessionMinutes: 45,
        categoryIds: [categories[0]!.id],
      });
      const mine = await consult.getMyConsultant(user.id);
      await assert.rejects(consult.addSlots(user.id, { startsAt: [new Date(Date.now() + 48 * HOUR)] }), /not approved/);
      await ops.decideConsultant(mine.consultant!.id, { status: 'APPROVED' });
      return { user, consultantId: mine.consultant!.id, categoryId: categories[0]!.id };
    }

    async function openSlots(consultantId: string) {
      return prisma.admSlot.findMany({ where: { consultantId, status: 'OPEN' }, orderBy: { startsAt: 'asc' } });
    }

    test('two learners racing for one slot: exactly one gets it', async () => {
      const paid = await approvedConsultant('paidConsultant', 5000);
      ids.paidCategory = paid.categoryId;
      ids.paidConsultant = paid.consultantId;
      const base = Date.now() + 72 * HOUR;
      const added = await consult.addSlots(paid.user.id, { startsAt: [0, 1, 2, 3].map((n) => new Date(base + n * 2 * HOUR)) });
      assert.equal(added.added, 4);
      const overlap = await consult.addSlots(paid.user.id, { startsAt: [new Date(base + 10 * 60 * 1000)] });
      assert.equal(overlap.added, 0);

      const [slot] = await openSlots(paid.consultantId);
      const learnerB = await makeUser('learnerB');
      const results = await Promise.allSettled(
        [users.learnerA!, learnerB].map((learner) =>
          consult.createBooking(learner, { slotId: slot!.id, categoryId: paid.categoryId, concern: 'Help me choose between two universities.' }),
        ),
      );
      const fulfilled = results.filter((result) => result.status === 'fulfilled');
      const rejected = results.filter((result) => result.status === 'rejected') as PromiseRejectedResult[];
      assert.equal(fulfilled.length, 1);
      assert.equal(rejected.length, 1);
      assert.match(String(rejected[0]!.reason.message), /just booked/);
      const held = await prisma.admSlot.findUniqueOrThrow({ where: { id: slot!.id } });
      assert.equal(held.status, 'HELD');
      const booking = (fulfilled[0] as PromiseFulfilledResult<Awaited<ReturnType<typeof consult.createBooking>>>).value;
      assert.equal(booking.status, 'PENDING_PAYMENT');
      assert.equal(booking.meetingUrl, null);
      ids.racedBooking = booking.id;
      ids.racedUser = (await prisma.admBooking.findUniqueOrThrow({ where: { id: booking.id } })).userId === users.learnerA!.id ? 'learnerA' : 'learnerB';
    });

    test('a verified payment confirms the booking once, and short payments are refused', async () => {
      const booking = await prisma.admBooking.findUniqueOrThrow({ where: { id: ids.racedBooking! } });
      const short = await prisma.admPayment.create({ data: { bookingId: booking.id, reference: `ADM-ITEST-SHORT-${Date.now()}`, amount: 5000, gateway: 'PAYSTACK' } });
      await consult.applyConsultationTransaction({ reference: short.reference, status: 'success', amount: 100_00, currency: 'NGN' });
      assert.equal((await prisma.admBooking.findUniqueOrThrow({ where: { id: booking.id } })).status, 'PENDING_PAYMENT');

      const payment = await prisma.admPayment.create({ data: { bookingId: booking.id, reference: `ADM-ITEST-OK-${Date.now()}`, amount: 5000, gateway: 'PAYSTACK' } });
      const transaction = { reference: payment.reference, status: 'success', amount: 5000_00, currency: 'NGN', channel: 'card', paid_at: new Date().toISOString() };
      await Promise.all([consult.applyConsultationTransaction(transaction), consult.applyConsultationTransaction(transaction)]);
      const confirmed = await prisma.admBooking.findUniqueOrThrow({ where: { id: booking.id } });
      assert.equal(confirmed.status, 'CONFIRMED');
      assert.equal(confirmed.paymentStatus, 'PAID');
      assert.ok(confirmed.meetingUrl?.startsWith('https://meet.jit.si/'));
      assert.equal((await prisma.admSlot.findUniqueOrThrow({ where: { id: booking.slotId } })).status, 'BOOKED');
      assert.equal(await prisma.admPayment.count({ where: { bookingId: booking.id, status: 'PAID' } }), 1);
    });

    test('a payment that arrives after the hold expired and the slot was taken is refunded', async () => {
      const slots = await openSlots(ids.paidConsultant!);
      const slot = slots[0]!;
      const late = await consult.createBooking(users.learnerB!, { slotId: slot.id, categoryId: ids.paidCategory!, concern: 'Please review my JAMB result and options.' });
      await prisma.admBooking.update({ where: { id: late.id }, data: { holdExpiresAt: new Date(Date.now() - 60_000) } });
      assert.equal(await consult.releaseExpiredHolds(), 1);
      assert.equal((await prisma.admSlot.findUniqueOrThrow({ where: { id: slot.id } })).status, 'OPEN');

      const learnerC = await makeUser('learnerC');
      await consult.createBooking(learnerC, { slotId: slot.id, categoryId: ids.paidCategory!, concern: 'I want to talk about Post-UTME preparation.' });

      const payment = await prisma.admPayment.create({ data: { bookingId: late.id, reference: `ADM-ITEST-LATE-${Date.now()}`, amount: 5000, gateway: 'PAYSTACK' } });
      await consult.applyConsultationTransaction({ reference: payment.reference, status: 'success', amount: 5000_00, currency: 'NGN' });
      const after = await prisma.admBooking.findUniqueOrThrow({ where: { id: late.id } });
      assert.equal(after.status, 'EXPIRED');
      // Paystack is off in tests, so the refund waits for the team.
      assert.equal(after.paymentStatus, 'REFUND_PENDING');
      assert.equal((await prisma.admPayment.findUniqueOrThrow({ where: { id: payment.id } })).refundAmount, 5000);
    });

    test('cancelling more than 24 hours ahead refunds and frees the slot', async () => {
      const result = await consult.cancelMyBooking(users[ids.racedUser!]!, ids.racedBooking!, 'Plans changed');
      assert.equal(result.refundEligible, true);
      assert.equal(result.booking.status, 'CANCELLED');
      assert.equal(result.booking.paymentStatus, 'REFUND_PENDING');
      const booking = await prisma.admBooking.findUniqueOrThrow({ where: { id: ids.racedBooking! } });
      assert.equal((await prisma.admSlot.findUniqueOrThrow({ where: { id: booking.slotId } })).status, 'OPEN');
    });

    test('free sessions confirm at once; they can be moved, completed and reviewed', async () => {
      const free = await approvedConsultant('freeConsultant', 0);
      const base = Date.now() + 96 * HOUR;
      await consult.addSlots(free.user.id, { startsAt: [new Date(base), new Date(base + 3 * HOUR)] });
      const [first, second] = await openSlots(free.consultantId);
      const booking = await consult.createBooking(users.learnerA!, { slotId: first!.id, categoryId: free.categoryId, concern: 'Which course fits my O Level results?' });
      assert.equal(booking.status, 'CONFIRMED');
      assert.equal(booking.paymentStatus, 'NOT_REQUIRED');

      const moved = await consult.rescheduleMyBooking(users.learnerA!, booking.id, second!.id);
      assert.equal(moved.rescheduleCount, 1);
      assert.equal(new Date(moved.startsAt).getTime(), second!.startsAt.getTime());
      assert.equal((await prisma.admSlot.findUniqueOrThrow({ where: { id: first!.id } })).status, 'OPEN');

      await assert.rejects(consult.completeBooking(free.user.id, booking.id, null), /once it has started/);
      await prisma.admBooking.update({ where: { id: booking.id }, data: { startsAt: new Date(Date.now() - HOUR), endsAt: new Date(Date.now() - 15 * 60 * 1000) } });
      await consult.completeBooking(free.user.id, booking.id, 'Focus on your Chemistry resit and apply to two options.');
      const reviewed = await consult.reviewMyBooking(users.learnerA!, booking.id, { rating: 4, comment: 'Clear and helpful.' });
      assert.equal(reviewed.review?.rating, 4);
      const consultant = await prisma.admConsultant.findUniqueOrThrow({ where: { id: free.consultantId } });
      assert.equal(consultant.ratingCount, 1);
      assert.equal(Number(consultant.ratingAvg), 4);
      await assert.rejects(consult.reviewMyBooking(users.learnerA!, booking.id, { rating: 5 }), /already reviewed/);
    });

    test('the one-hour reminder is sent once', async () => {
      const booking = await prisma.admBooking.findFirstOrThrow({ where: { userId: users.learnerC!.id } });
      await prisma.admBooking.update({
        where: { id: booking.id },
        data: { status: 'CONFIRMED', paymentStatus: 'PAID', startsAt: new Date(Date.now() + 30 * 60 * 1000), endsAt: new Date(Date.now() + 75 * 60 * 1000) },
      });
      const sent = await consult.sendConsultationReminders();
      assert.ok(sent >= 1);
      assert.equal(await consult.sendConsultationReminders(), 0);
      const notes = await profile.listMyNotifications(users.learnerC!.id);
      assert.ok(notes.some((note) => note.title === 'Your consultation starts soon'));
    });
  });

  describe('roles and the HTTP API', () => {
    let server: Server;
    let base: string;

    const tokenFor = (user: TestUser) =>
      jwt.sign({ email: user.email, role: user.role, tokenVersion: user.tokenVersion }, process.env.JWT_SECRET!, { subject: user.id, expiresIn: '10m' });

    before(async () => {
      server = createApp().listen(0);
      await new Promise<void>((resolve) => server.once('listening', () => resolve()));
      base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/admissions`;
    });

    after(() => new Promise<void>((resolve) => server.close(() => resolve())));

    test('support agents cannot edit data; data managers cannot change settings', () => {
      assert.ok(!access.permissionsFor('SUPPORT_AGENT').includes('data.write'));
      assert.ok(access.permissionsFor('SUPPORT_AGENT').includes('payments.refund'));
      assert.ok(!access.permissionsFor('DATA_MANAGER').includes('settings.manage'));
      assert.ok(access.permissionsFor('SUPER_ADMIN').includes('staff.manage'));
      assert.deepEqual(access.permissionsFor(null), []);
    });

    test('public pages work without signing in', async () => {
      const meta = await fetch(`${base}/meta`);
      assert.equal(meta.status, 200);
      const institution = await fetch(`${base}/institutions/itest-demo-university`);
      assert.equal(institution.status, 200);
      const body = (await institution.json()) as { isDemo: boolean };
      assert.equal(body.isDemo, true);
    });

    test('private and console routes are protected', async () => {
      assert.equal((await fetch(`${base}/me/profile`)).status, 401);
      const learner = { headers: { Authorization: `Bearer ${tokenFor(users.learnerA!)}` } };
      assert.equal((await fetch(`${base}/me/profile`, learner)).status, 200);
      assert.equal((await fetch(`${base}/manage/overview`, learner)).status, 403);
      const admin = { headers: { Authorization: `Bearer ${tokenFor(users.admin!)}` } };
      const overview = await fetch(`${base}/manage/overview`, admin);
      assert.equal(overview.status, 200);
      const data = (await overview.json()) as { data: { institutions: number } };
      assert.ok(data.data.institutions >= 1);
    });

    test("another learner's report cannot be read", async () => {
      const report = await prisma.admEligibilityReport.findFirstOrThrow({ where: { userId: users.learnerA!.id } });
      const other = { headers: { Authorization: `Bearer ${tokenFor(users.learnerB!)}` } };
      assert.equal((await fetch(`${base}/me/eligibility/${report.id}`, other)).status, 404);
    });

    test('a granted support agent reaches bookings but not data editing', async () => {
      const agent = await makeUser('agent', 'TEACHER');
      await ops.grantStaff(users.admin!.id, { email: agent.email, role: 'SUPPORT_AGENT' });
      const headers = { Authorization: `Bearer ${tokenFor(agent)}`, 'Content-Type': 'application/json' };
      assert.equal((await fetch(`${base}/manage/bookings`, { headers })).status, 200);
      const create = await fetch(`${base}/manage/courses`, { method: 'POST', headers, body: JSON.stringify({ name: 'Nope', field: 'Nope' }) });
      assert.equal(create.status, 403);
    });

    test('"tell me when it opens" saves one row per number; the list and the stage are staff-only', async () => {
      const json = { 'Content-Type': 'application/json' };
      const whatsapp = '+2347019990001';
      await prisma.admWaitlist.deleteMany({ where: { whatsapp } });
      const join = (body: object) => fetch(`${base}/waitlist`, { method: 'POST', headers: json, body: JSON.stringify(body) });

      assert.equal((await join({ firstName: 'Ngozi', whatsapp: '0701 999 0001', course: 'Law', school: 'UNILAG' })).status, 201);
      assert.equal((await join({ firstName: 'Ngozi', whatsapp: '+234 701 999 0001', course: 'Medicine and Surgery', school: 'OAU' })).status, 201);
      const rows = await prisma.admWaitlist.findMany({ where: { whatsapp } });
      assert.equal(rows.length, 1);
      assert.equal(rows[0]!.course, 'Medicine and Surgery');

      const bad = await join({ firstName: 'Ngozi', whatsapp: '12345678', course: 'Law', school: 'UNILAG' });
      assert.equal(bad.status, 400);
      assert.match(((await bad.json()) as { message: string }).message, /Nigerian WhatsApp number/);

      const learner = { headers: { Authorization: `Bearer ${tokenFor(users.learnerB!)}`, ...json } };
      const admin = { headers: { Authorization: `Bearer ${tokenFor(users.admin!)}`, ...json } };
      assert.equal((await fetch(`${base}/manage/waitlist`)).status, 401);
      assert.equal((await fetch(`${base}/manage/waitlist`, learner)).status, 403);
      const list = (await (await fetch(`${base}/manage/waitlist?q=0001`, admin)).json()) as { total: number };
      assert.equal(list.total, 1);

      const stage = (value: string, as = admin) => fetch(`${base}/manage/settings`, { method: 'PUT', ...as, body: JSON.stringify({ launchStage: value }) });
      assert.equal((await stage('DIRECTORY', learner)).status, 403);
      assert.equal((await stage('SOMETIMES')).status, 400);
      assert.equal((await stage('DIRECTORY')).status, 200);
      const launch = (await (await fetch(`${base}/launch`)).json()) as { stage: string; advisers: boolean };
      assert.deepEqual(launch, { stage: 'DIRECTORY', advisers: false });
      assert.equal((await stage('CLOSED')).status, 200);
      await prisma.admWaitlist.deleteMany({ where: { whatsapp } });
    });

    test('deleting my data removes the profile but keeps consultation records', async () => {
      const headers = { Authorization: `Bearer ${tokenFor(users.learnerA!)}`, 'Content-Type': 'application/json' };
      const refused = await fetch(`${base}/me/data`, { method: 'DELETE', headers, body: JSON.stringify({}) });
      assert.equal(refused.status, 400);
      const done = await fetch(`${base}/me/data`, { method: 'DELETE', headers, body: JSON.stringify({ confirm: 'DELETE' }) });
      assert.equal(done.status, 200);
      assert.equal(await prisma.admProfile.count({ where: { userId: users.learnerA!.id } }), 0);
      assert.ok((await prisma.admBooking.count({ where: { userId: users.learnerA!.id } })) > 0);
    });
  });
});
