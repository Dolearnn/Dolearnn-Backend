// Must come first: it points the app at the test database.
import { integrationEnabled as enabled } from '../quiz/integration-test-env';
import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, test } from 'node:test';
import { QuestionStatus, Role } from '@prisma/client';
import jwt from 'jsonwebtoken';
import { createApp } from '../../app';
import { env } from '../../config/env';
import { prisma } from '../../lib/prisma';
import { getQuestionRows, invalidateQuizCaches } from '../quiz/quiz.cache';

/*
 * One call per page (S-2): the same answers as the separate paths, the same
 * checks, and one failing part does not spoil the page.
 *
 *   QUIZ_TEST_DATABASE_URL=postgresql://.../quiz_test npx tsx --test src/features/page-data/page-data.integration.test.ts
 */
const TAG = 'page-data-test';
const ORIGIN = 'http://localhost:3000';

describe('one call for a page', { skip: !enabled }, () => {
  let server: Server;
  let base: string;
  let student: { id: string; token: string };
  let teacher: { id: string; token: string };

  async function person(role: Role) {
    const user = await prisma.user.create({
      data: { email: `${TAG}-${role.toLowerCase()}@example.com`, name: `Page ${role}`, role },
    });
    const token = jwt.sign({ email: user.email, role, tokenVersion: user.tokenVersion }, env.JWT_SECRET!, { subject: user.id });
    return { id: user.id, token };
  }

  const call = (body: unknown, type = 'text/plain') =>
    fetch(`${base}/page-data`, {
      method: 'POST',
      headers: { Origin: ORIGIN, 'Content-Type': type },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });
  const alone = async (path: string, token: string) =>
    (await fetch(`${base}${path}`, { headers: { Authorization: `Bearer ${token}` } })).json();

  before(async () => {
    await prisma.user.deleteMany({ where: { email: { startsWith: TAG } } });
    student = await person(Role.STUDENT);
    teacher = await person(Role.TEACHER);
    server = createApp().listen(0);
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
  });

  after(async () => {
    server?.close();
    await prisma.user.deleteMany({ where: { email: { startsWith: TAG } } });
    await prisma.$disconnect();
  });

  test('each part is what its own path sends', async () => {
    const paths = [
      '/arena/challenges', '/billing/me', '/classes/mine', '/daily/leaderboard', '/family/booking-requests',
      '/family/payments', '/family/session-credits', '/family/sessions', '/family/students', '/notifications',
      '/quiz/achievements', '/quiz/overview', '/quiz/progress', '/quiz/rewards', '/student/invites', '/student/me',
      '/student/reminders', '/student/week', '/student/week/parent-report',
    ];
    const response = await call({ token: student.token, parts: paths });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const { parts } = (await response.json()) as { parts: Record<string, { status: number; data: unknown }> };
    assert.deepEqual(Object.keys(parts).sort(), [...paths].sort());
    for (const path of paths) {
      assert.equal(parts[path].status, 200, path);
      assert.deepEqual(parts[path].data, await alone(path, student.token), path);
    }
  });

  test('a first visit makes one tutoring profile, however many parts ask for it', async () => {
    assert.equal(await prisma.student.count({ where: { parent: { userId: student.id } } }), 1);
  });

  test('a part that fails, or is not one, leaves the others alone', async () => {
    const response = await call({
      token: student.token,
      parts: ['/student/me', '/quiz/attempts/nothing-here', '/admin/people', '/constructor', 'constructor'],
    });
    const { parts } = (await response.json()) as { parts: Record<string, { status: number; data: { message?: string } }> };
    assert.equal(parts['/student/me'].status, 200);
    assert.equal(parts['/quiz/attempts/nothing-here'].status, 404);
    for (const path of ['/admin/people', '/constructor', 'constructor']) assert.equal(parts[path].status, 404, path);
  });

  test('a learner cannot open another learner’s quiz, nor a teacher the learner pages', async () => {
    const subject = await prisma.subject.upsert({ where: { slug: TAG }, update: {}, create: { slug: TAG, name: TAG } });
    const attempt = await prisma.quizAttempt.create({
      data: { userId: teacher.id, subjectId: subject.id, mode: 'PRACTICE', questionIds: [], totalQuestions: 0 },
    });
    const own = (await (await call({ token: student.token, parts: [`/quiz/attempts/${attempt.id}`] })).json()) as any;
    assert.equal(own.parts[`/quiz/attempts/${attempt.id}`].status, 404);

    const { parts } = (await (await call({ token: teacher.token, parts: ['/family/students', '/notifications'] })).json()) as any;
    assert.equal(parts['/family/students'].status, 403);
    assert.equal(parts['/notifications'].status, 200);
    await prisma.quizAttempt.delete({ where: { id: attempt.id } });
    await prisma.subject.delete({ where: { id: subject.id } });
  });

  test('no token, a bad token and a malformed call are refused', async () => {
    assert.equal((await call({ parts: ['/student/me'] })).status, 400);
    assert.equal((await call('not json')).status, 400);
    assert.equal((await call({ token: student.token, parts: [] })).status, 400);
    assert.equal((await call({ token: student.token, parts: ['/student/me'] }, 'application/json')).status, 400);
    const bad = await call({ token: 'made-up', parts: ['/student/me'] });
    assert.equal(bad.status, 401);
    assert.match(((await bad.json()) as { message: string }).message, /invalid or expired token/i);
  });

  test('browsers may remember that this site can call the API', async () => {
    const response = await fetch(`${base}/student/me`, {
      method: 'OPTIONS',
      headers: { Origin: ORIGIN, 'Access-Control-Request-Method': 'GET', 'Access-Control-Request-Headers': 'authorization' },
    });
    assert.equal(response.headers.get('access-control-max-age'), '86400');
  });

  test('a question is read once, until an admin edits one', async () => {
    const subject = await prisma.subject.create({ data: { slug: TAG, name: TAG, topics: { create: { slug: TAG, name: TAG } } }, include: { topics: true } });
    const { id } = await prisma.question.create({
      data: { subjectId: subject.id, topicId: subject.topics[0].id, text: 'Before', options: [], correctOptionId: 'A', status: QuestionStatus.PUBLISHED },
    });
    const read = async () => (await getQuestionRows([id, 'gone'])).map((row) => row.text);
    assert.deepEqual(await read(), ['Before']);
    await prisma.question.update({ where: { id }, data: { text: 'After' } });
    assert.deepEqual(await read(), ['Before']);
    invalidateQuizCaches();
    assert.deepEqual(await read(), ['After']);
    await prisma.question.delete({ where: { id } });
    await prisma.subject.delete({ where: { id: subject.id } });
    invalidateQuizCaches();
  });
});
