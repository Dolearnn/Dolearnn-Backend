// Must come first: it points the app at the test database.
import { integrationEnabled as enabled } from '../quiz/integration-test-env';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, test } from 'node:test';
import { Role } from '@prisma/client';
import jwt from 'jsonwebtoken';
import { createApp } from '../../app';
import { env } from '../../config/env';
import { prisma } from '../../lib/prisma';

const TAG = 'why-pro-test';

describe('Why Pro moments', { skip: !enabled }, () => {
  let server: Server;
  let base: string;
  let student: { id: string; token: string };

  const call = (path: string, body?: object) =>
    fetch(`${base}${path}`, {
      method: body ? 'POST' : 'GET',
      headers: { Authorization: `Bearer ${student.token}`, 'Content-Type': 'application/json' },
      body: body && JSON.stringify(body),
    });
  const seen = async () => ((await (await call('/billing/me')).json()) as { whyPro: { seen: string[]; lastShownAt: string | null } }).whyPro;
  // The log is written after the answer is sent.
  const logged = async (action: string, count: number) => {
    for (let tries = 0; tries < 40; tries += 1) {
      const rows = await prisma.auditLog.findMany({ where: { actorUserId: student.id, action } });
      if (rows.length >= count) return rows;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return prisma.auditLog.findMany({ where: { actorUserId: student.id, action } });
  };

  const cleanUp = async () => {
    const users = await prisma.user.findMany({ where: { email: { startsWith: TAG } }, select: { id: true } });
    await prisma.auditLog.deleteMany({ where: { actorUserId: { in: users.map((user) => user.id) } } });
    await prisma.user.deleteMany({ where: { email: { startsWith: TAG } } });
  };

  before(async () => {
    await cleanUp();
    server = createServer(createApp()).listen(0);
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
    const user = await prisma.user.create({ data: { email: `${TAG}@example.com`, name: 'Why Pro', role: Role.STUDENT } });
    student = { id: user.id, token: jwt.sign({ email: user.email, role: user.role, tokenVersion: 0 }, env.JWT_SECRET!, { subject: user.id }) };
  });
  after(async () => {
    server?.close();
    await cleanUp();
    await prisma.$disconnect();
  });

  test('each moment is kept and logged once, however often it is sent', async () => {
    assert.deepEqual(await seen(), { seen: [], lastShownAt: null });
    const answers = await Promise.all([1, 2, 3].map(() => call('/billing/why-pro', { moment: 'average_result' })));
    assert.deepEqual(answers.map((answer) => answer.status), [204, 204, 204]);
    const now = await seen();
    assert.deepEqual(now.seen, ['average_result']);
    assert.ok(now.lastShownAt);

    await call('/billing/why-pro', { moment: 'streak' });
    assert.deepEqual((await seen()).seen, ['streak', 'average_result']);
    const rows = await logged('UPGRADE_VIEWED', 2);
    assert.deepEqual(rows.map((row) => (row.metadata as { where: string }).where).sort(), ['why_pro_average_result', 'why_pro_streak']);
  });

  test('the first press is kept; a press on a moment never shown is not', async () => {
    await call('/billing/why-pro', { moment: 'average_result', clicked: 'free_class' });
    await call('/billing/why-pro', { moment: 'average_result', clicked: 'plans' });
    await call('/billing/why-pro', { moment: 'exam_near', clicked: 'plans' });
    const row = await prisma.whyProMoment.findUniqueOrThrow({ where: { userId_moment: { userId: student.id, moment: 'average_result' } } });
    assert.equal(row.clicked, 'free_class');
    const rows = await logged('UPGRADE_CLICKED', 1);
    assert.equal(rows.length, 1);
    assert.match(rows[0].summary ?? '', /the free class from “Why Pro” after an average result/);
  });

  test('anything else is refused', async () => {
    assert.equal((await call('/billing/why-pro', { moment: 'every_visit' })).status, 400);
    assert.equal((await fetch(`${base}/billing/why-pro`, { method: 'POST' })).status, 401);
  });
});
