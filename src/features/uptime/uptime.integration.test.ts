// Must come first: it points the app at the test database.
import { integrationEnabled as enabled } from '../quiz/integration-test-env';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, beforeEach, describe, test } from 'node:test';
import { Role } from '@prisma/client';
import jwt from 'jsonwebtoken';
import { createApp } from '../../app';
import { env } from '../../config/env';
import { prisma } from '../../lib/prisma';
import { errorResponse } from '../../middleware/error';
import { sendPhoneAlert, type PhoneAlert } from './phone-alert';
import { forgetTraffic, trafficOver, type Traffic } from './traffic';
import { beat, checkTraffic, inWords, judge, noteLook, siteHistory } from './uptime.service';

const TAG = 'uptime-test';
const MINUTE = 60_000;
const calm: Traffic = { requests: 100, errors: 0, turnedAway: 0, timed: 100, slowMs: 400 };
const at = (minutes: number) => new Date(Date.UTC(2026, 10, 2, 9, minutes));

describe('site health', { skip: !enabled }, () => {
  let server: Server;
  let ntfy: Server;
  let base: string;
  let told: PhoneAlert[] = [];
  const received: Array<{ auth?: string; body: Record<string, unknown> }> = [];
  const tell = async (alert: PhoneAlert) => void told.push(alert);

  before(async () => {
    server = createApp().listen(0);
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
    ntfy = createServer((req, res) => {
      let text = '';
      req.on('data', (part) => (text += part));
      req.on('end', () => {
        received.push({ auth: req.headers.authorization, body: JSON.parse(text) });
        res.end('{}');
      });
    }).listen(0);
    env.ALERT_NTFY_URL = `http://127.0.0.1:${(ntfy.address() as AddressInfo).port}`;
  });
  beforeEach(async () => {
    told = [];
    forgetTraffic();
    await prisma.siteIncident.deleteMany();
    await prisma.siteHeartbeat.deleteMany();
  });
  after(async () => {
    server?.close();
    ntfy?.close();
    env.ALERT_NTFY_TOPIC = undefined;
    await prisma.siteIncident.deleteMany();
    await prisma.siteHeartbeat.deleteMany();
    await prisma.user.deleteMany({ where: { email: { startsWith: TAG } } });
    await prisma.$disconnect();
  });

  test('a gap in the heartbeat is an outage, told once and recorded', async () => {
    await beat(at(0), tell);
    await beat(at(1), tell);
    await beat(at(3), tell); // One beat missed.
    assert.equal(told.length, 0);

    // Two servers starting after the same outage record it once.
    await Promise.all([beat(at(15), tell), beat(at(15), tell)]);
    assert.deepEqual(told.map((alert) => alert.title), ['DoLearnn is back up']);
    assert.match(told[0].message, /about 12 minutes/);

    const history = await siteHistory(at(120));
    assert.equal(history.incidents.length, 1);
    assert.equal(history.incidents[0].kind, 'DOWN');
    assert.equal(history.uptimePercent, 90); // 12 of 120 minutes
    assert.deepEqual(history.since, at(0));
  });

  test('before any watching there is no made-up uptime', async () => {
    assert.deepEqual(await siteHistory(), { since: null, uptimePercent: null, incidents: [] });
  });

  test('the limits: a few errors or a little traffic is not an alarm', () => {
    assert.deepEqual(judge(calm), {});
    assert.deepEqual(judge({ ...calm, errors: 4 }), {});
    assert.deepEqual(judge({ ...calm, requests: 1000, errors: 20 }), {});
    assert.deepEqual(judge({ ...calm, timed: 5, slowMs: 9000 }), {});
    assert.deepEqual(Object.keys(judge({ requests: 60, errors: 9, turnedAway: 25, timed: 60, slowMs: 4200 })), ['ERRORS', 'SLOW', 'BUSY']);
  });

  test('a bad spell is told when it starts, each hour it lasts, and when it ends', async () => {
    const bad = { ...calm, errors: 30 };
    const start = at(0).getTime();
    await checkTraffic(bad, start, tell);
    await checkTraffic(bad, start + MINUTE, tell);
    assert.deepEqual(told.map((alert) => alert.title), ['DoLearnn is showing errors']);
    assert.equal((await prisma.siteIncident.findFirstOrThrow()).endedAt, null);
    await checkTraffic(bad, start + 61 * MINUTE, tell);
    await checkTraffic(calm, start + 70 * MINUTE, tell);
    await checkTraffic(calm, start + 71 * MINUTE, tell);
    assert.deepEqual(told.map((alert) => alert.title), ['DoLearnn is showing errors', 'DoLearnn is showing errors, still', 'The errors have stopped']);
    assert.match(told[2].message, /1 hour 10 min/);
    const [incident] = await prisma.siteIncident.findMany();
    assert.deepEqual([incident.kind, incident.startedAt, incident.endedAt], ['ERRORS', at(0), at(70)]);
  });

  test('an alert that did not go out is tried again in two minutes', async () => {
    const fails = async (alert: PhoneAlert) => (told.push(alert), false);
    const start = at(0).getTime();
    await checkTraffic({ ...calm, slowMs: 5000 }, start, fails);
    await checkTraffic({ ...calm, slowMs: 5000 }, start + 2 * MINUTE, tell);
    assert.equal(told.length, 2);
    await checkTraffic(calm, start + 5 * MINUTE, tell);
  });

  test('requests and failures are counted where they happen', async () => {
    await fetch(`${base}/auth/me`);
    await fetch(`${base}/health`);
    const { body } = errorResponse(new TypeError('broken on purpose'));
    assert.equal(body.message, 'Something went wrong');
    await new Promise((resolve) => setTimeout(resolve, 50));
    const { requests, errors, timed } = trafficOver(5);
    assert.deepEqual({ requests, errors, timed }, { requests: 1, errors: 1, timed: 1 });
  });

  test('ready says whether the database answers, and the history names no one', async () => {
    const ready = await fetch(`${base}/health/ready`);
    assert.equal(ready.status, 200);
    assert.deepEqual(await ready.json(), { ok: true, database: true, troubles: [] });
    await beat(at(0), tell);
    const history = (await (await fetch(`${base}/health/history`)).json()) as object;
    assert.deepEqual(Object.keys(history), ['since', 'uptimePercent', 'incidents']);
  });

  test('the test alert is for admins and reaches the alert service', async () => {
    const people = await Promise.all(
      [Role.ADMIN, Role.STUDENT].map((role) => prisma.user.create({ data: { email: `${TAG}-${role}@example.com`, name: role, role } })),
    );
    const [admin, student] = people.map((user) => jwt.sign({ email: user.email, role: user.role, tokenVersion: 0 }, env.JWT_SECRET!, { subject: user.id }));
    const send = (token: string) => fetch(`${base}/admin/site-health/test-alert`, { method: 'POST', headers: { Authorization: `Bearer ${token}` } });

    assert.equal((await send(admin)).status, 409);
    assert.equal(await sendPhoneAlert({ title: 'x', message: 'x', tag: 'bell' }), false);
    env.ALERT_NTFY_TOPIC = 'a-long-secret';
    env.ALERT_NTFY_TOKEN = 'tk_test';
    assert.equal((await send(student)).status, 403);
    assert.equal((await send(admin)).status, 204);
    assert.equal(received.length, 1);
    assert.equal(received[0].auth, 'Bearer tk_test');
    assert.equal(received[0].body.topic, 'a-long-secret');
    assert.equal(received[0].body.priority, 5);

    const page = (await (await fetch(`${base}/admin/site-health`, { headers: { Authorization: `Bearer ${admin}` } })).json()) as { health: object };
    assert.ok(!JSON.stringify(page).includes('a-long-secret'));
  });

  test('a short database outage is said to be over once, and one bad look says nothing', async () => {
    env.ALERT_NTFY_TOPIC = 'a-long-secret';
    await beat(at(0), tell);
    await noteLook(false, tell);
    await noteLook(true, tell, at(1));
    assert.equal(told.length, 0);

    await noteLook(false, tell);
    await noteLook(false, tell);
    await noteLook(true, tell, at(1));
    await noteLook(true, tell, at(1));
    assert.deepEqual(told.map((alert) => alert.message), ['It was down for a moment.']);

    // A longer one is also recorded, and still told only once.
    await noteLook(false, tell);
    await noteLook(false, tell);
    await noteLook(true, tell, at(11));
    assert.equal(told.length, 2);
    assert.match(told[1].message, /about 10 minutes/);
    assert.equal(await prisma.siteIncident.count(), 1);
  });

  test('lengths of time in words', () => {
    assert.deepEqual([20_000, 60_000, 12 * MINUTE, 60 * MINUTE, 130 * MINUTE].map(inWords), ['1 minute', '1 minute', '12 minutes', '1 hour', '2 hours 10 min']);
  });
});
