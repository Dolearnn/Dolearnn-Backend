// Must come first: it points the app at the test database.
import { integrationEnabled as enabled } from '../quiz/integration-test-env';
import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, test } from 'node:test';
import express from 'express';
import { Prisma, Role } from '@prisma/client';
import jwt from 'jsonwebtoken';
import { createApp } from '../../app';
import { env } from '../../config/env';
import { busy, createQueue } from '../../lib/busy';
import { prisma } from '../../lib/prisma';
import { busyGuard } from '../../middleware/busy';
import { errorHandler } from '../../middleware/error';
import { hashPassword } from './passwords';

/*
 * Rate limits and the busy answer (S-5): bursts are slowed, not crashed, and
 * one person's wrong passwords never lock out the people around them.
 */
const TAG = 'limits-test';
const PASSWORD = 'right-password-1';
const CLASS = Array.from({ length: 60 }, (_, i) => `student${i}`);
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('limits and busy answers', { skip: !enabled }, () => {
  let server: Server;
  let base: string;
  const email = (name: string) => `${TAG}-${name}@example.com`;

  const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
    fetch(`${base}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
  const signIn = (name: string, password: string, ip: string, extra = {}) =>
    post('/auth/login', { email: email(name), password }, { 'CF-Connecting-IP': ip, ...extra });
  const clean = async () => {
    const users = await prisma.user.findMany({ where: { email: { startsWith: TAG } }, select: { id: true } });
    await prisma.auditLog.deleteMany({ where: { actorUserId: { in: users.map((user) => user.id) } } });
    await prisma.user.deleteMany({ where: { email: { startsWith: TAG } } });
  };

  before(async () => {
    await clean();
    const passwordHash = await hashPassword(PASSWORD);
    const names = ['ada', 'bola', 'chidi', ...CLASS];
    await prisma.user.createMany({ data: names.map((name) => ({ email: email(name), name, role: Role.STUDENT, passwordHash })) });
    server = createApp().listen(0);
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
  });

  after(async () => {
    server?.close();
    await wait(300);
    await clean();
    await prisma.$disconnect();
  });

  test('a class of 60 signs in from one Wi-Fi at the same moment', async () => {
    const answers = await Promise.all(CLASS.map((name) => signIn(name, PASSWORD, '10.0.0.1')));
    assert.deepEqual([...new Set(answers.map((answer) => answer.status))], [200]);
  });

  test('wrong passwords stop after ten, even sent together, and say how long to wait', async () => {
    // A made-up X-Forwarded-For does not give a fresh start.
    const answers = await Promise.all(
      Array.from({ length: 15 }, (_, i) => signIn('bola', 'wrong', '10.0.0.2', { 'X-Forwarded-For': `1.1.1.${i}` })),
    );
    assert.equal(answers.filter((answer) => answer.status === 401).length, 10);
    const refused = answers.filter((answer) => answer.status === 429);
    assert.equal(refused.length, 5);
    assert.ok(Number(refused[0].headers.get('retry-after')) > 800);
    const body = (await refused[0].json()) as { message: string; code: string };
    assert.equal(body.code, 'TOO_MANY');
    assert.match(body.message, /Try again in 15 minutes, or reset your password/);

    // The classmate beside them, and the owner on another network, get in.
    assert.equal((await signIn('ada', PASSWORD, '10.0.0.2')).status, 200);
    assert.equal((await signIn('bola', PASSWORD, '10.0.0.3')).status, 200);
  });

  test('a flood of refused attempts leaves one line in the activity log', async () => {
    await wait(400);
    const bola = await prisma.user.findUniqueOrThrow({ where: { email: email('bola') } });
    const lines = await prisma.auditLog.findMany({ where: { actorUserId: bola.id, summary: { contains: 'Too many wrong passwords' } } });
    assert.equal(lines.length, 1);
  });

  test('a busy database does not sign anyone out', async () => {
    const chidi = await prisma.user.findUniqueOrThrow({ where: { email: email('chidi') } });
    const token = jwt.sign({ email: chidi.email, role: chidi.role, tokenVersion: chidi.tokenVersion }, env.JWT_SECRET!, { subject: chidi.id });
    const me = () => fetch(`${base}/auth/me`, { headers: { Authorization: `Bearer ${token}` } });
    const daily = () => fetch(`${base}/daily`, { headers: { Authorization: `Bearer ${token}` } });
    assert.equal((await me()).status, 200);

    const find = prisma.user.findUnique;
    prisma.user.findUnique = (() =>
      Promise.reject(new Prisma.PrismaClientKnownRequestError('Timed out fetching a new connection', { code: 'P2024', clientVersion: 'test' }))) as never;
    try {
      const answer = await me();
      assert.equal(answer.status, 503);
      assert.equal(answer.headers.get('retry-after'), '5');
      assert.match(((await answer.json()) as { message: string }).message, /very busy/);
      // Not shown as a visitor either.
      assert.equal((await daily()).status, 503);
    } finally {
      prisma.user.findUnique = find;
    }
    assert.equal((await me()).status, 200);
  });

  test('the queue runs a few at a time, then says it is busy', async () => {
    const run = createQueue({ atOnce: 2, maxWaiting: 3, maxWaitMs: 1000 });
    let now = 0;
    let most = 0;
    const work = async () => {
      most = Math.max(most, (now += 1));
      await wait(20);
      now -= 1;
    };
    const results = await Promise.allSettled(Array.from({ length: 8 }, () => run(work)));
    assert.equal(most, 2);
    assert.equal(results.filter((result) => result.status === 'fulfilled').length, 5);
    assert.equal((results.find((result) => result.status === 'rejected') as PromiseRejectedResult).reason.code, 'BUSY');

    // Someone who waited too long leaves the line without taking a place.
    const slow = createQueue({ atOnce: 1, maxWaiting: 5, maxWaitMs: 30 });
    const first = slow(() => wait(100));
    await assert.rejects(slow(() => wait(1)), { code: 'BUSY' });
    await first;
    await slow(() => wait(1));
  });

  test('too many requests at once are turned away, and the next ones served', async () => {
    const app = express();
    app.use(busyGuard(5));
    app.get('/health', (_req, res) => void res.send('ok'));
    app.put('/quiz/attempts/:id/answers', (_req, res) => void res.send('saved'));
    app.get('/page', (_req, res) => void setTimeout(() => res.send('page'), 300));
    app.use(errorHandler);
    const small = app.listen(0);
    const at = `http://127.0.0.1:${(small.address() as AddressInfo).port}`;
    try {
      const burst = Array.from({ length: 20 }, () => fetch(`${at}/page`));
      await wait(150);
      assert.equal((await fetch(`${at}/health`)).status, 200);
      assert.equal((await fetch(`${at}/quiz/attempts/1/answers`, { method: 'PUT' })).status, 200);
      const statuses = (await Promise.all(burst)).map((answer) => answer.status);
      assert.equal(statuses.filter((status) => status === 200).length, 5);
      assert.equal(statuses.filter((status) => status === 503).length, 15);
      assert.equal((await fetch(`${at}/page`)).status, 200);
    } finally {
      small.close();
    }
    assert.equal(busy().statusCode, 503);
  });
});
