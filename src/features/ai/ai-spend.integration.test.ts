// Must come first: it points the app at the test database.
import { integrationEnabled as enabled } from '../quiz/integration-test-env';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, beforeEach, describe, test } from 'node:test';
import { QuestionStatus, Role } from '@prisma/client';
import jwt from 'jsonwebtoken';
import { createApp } from '../../app';
import { env } from '../../config/env';
import { prisma } from '../../lib/prisma';
import { findAdminAlerts } from '../alerts/alerts.detect';
import { costMicros, responseCosts } from './ai-prices';
import { DEFAULT_LIMIT_USD, getAiBudget, recordAiUse } from './ai-spend';

/*
 * S-4: what the AI costs is written down, a month has a limit, and the result
 * summary is only written when the learner asks. The AI here is a local stand-in.
 *
 *   QUIZ_TEST_DATABASE_URL=postgresql://.../quiz_test npx tsx --test src/features/ai/ai-spend.integration.test.ts
 */
const TAG = 'ai-spend-test';
const GOOD = 'Strengths: You did well in Motion.\nNeeds work: Nothing stands out yet.\nNext step: Keep going with Motion.';

describe('what an answer costs', () => {
  test('uses the price of the model that answered', () => {
    assert.equal(costMicros('claude-sonnet-5-5', { input_tokens: 1000, output_tokens: 500 }), 7000);
    assert.equal(
      costMicros('claude-opus-5-5', { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 100, cache_read_input_tokens: 1000 }),
      700,
    );
  });

  test('a model without a price is counted at the top price', () => {
    assert.equal(costMicros('claude-new', { input_tokens: 100, output_tokens: 10 }), 1500);
  });

  test('a fallback counts both tries, each at its own price', () => {
    const tokens = { cache_creation: null, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
    const costs = responseCosts({
      model: 'claude-sonnet-5',
      usage: {
        input_tokens: 100,
        output_tokens: 50,
        iterations: [
          { type: 'message', model: 'claude-sonnet-5-5', input_tokens: 100, output_tokens: 10, ...tokens },
          { type: 'fallback_message', model: 'claude-sonnet-5', input_tokens: 100, output_tokens: 50, ...tokens },
        ],
      },
    } as unknown as Parameters<typeof responseCosts>[0]);
    assert.deepEqual([...costs], [['claude-sonnet-5-5', 300], ['claude-sonnet-5', 700]]);
  });
});

describe('the monthly AI limit', { skip: !enabled }, () => {
  let server: Server;
  let ai: Server;
  let base: string;
  let student: { id: string; token: string };
  let admin: { id: string; token: string };
  let subjectId: string;
  let questionId: string;
  let aiText = GOOD;
  let aiStatus = 200;
  let aiCalls = 0;

  async function person(role: Role) {
    const user = await prisma.user.create({ data: { email: `${TAG}-${role.toLowerCase()}@example.com`, name: `Ai ${role}`, role } });
    return { id: user.id, token: jwt.sign({ email: user.email, role, tokenVersion: user.tokenVersion }, env.JWT_SECRET!, { subject: user.id }) };
  }

  async function api(method: string, path: string, who = student, body?: unknown) {
    const response = await fetch(`${base}${path}`, {
      method,
      headers: { Authorization: `Bearer ${who.token}`, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  }

  const finishedQuiz = () =>
    prisma.quizAttempt.create({
      data: {
        userId: student.id, subjectId, mode: 'PRACTICE', status: 'SUBMITTED', submittedAt: new Date(), questionIds: [questionId],
        totalQuestions: 10, correctCount: 9, scorePercent: 90, topicBreakdown: [{ topicId: 'motion', name: 'Motion', attempted: 10, correct: 9 }],
      },
    });
  const spend = (costMicros: number) =>
    prisma.aiUsageDay.create({ data: { day: new Date().toISOString().slice(0, 7) + '-01', feature: 'EXPLANATION', model: 'earlier', calls: 1, costMicros } });

  async function clean() {
    await prisma.user.deleteMany({ where: { email: { startsWith: TAG } } });
    await prisma.question.deleteMany({ where: { subject: { slug: TAG } } });
    await prisma.topic.deleteMany({ where: { subject: { slug: TAG } } });
    await prisma.subject.deleteMany({ where: { slug: TAG } });
    await prisma.aiUsageDay.deleteMany();
    await prisma.aiSettings.deleteMany();
  }

  before(async () => {
    await clean();
    student = await person(Role.STUDENT);
    admin = await person(Role.ADMIN);
    const subject = await prisma.subject.create({ data: { slug: TAG, name: 'Ai Physics', topics: { create: { slug: 'motion', name: 'Motion' } } }, include: { topics: true } });
    subjectId = subject.id;
    questionId = (
      await prisma.question.create({
        data: {
          subjectId, topicId: subject.topics[0].id, text: 'Ai question?', options: [{ id: 'A', text: 'Yes' }, { id: 'B', text: 'No' }],
          correctOptionId: 'A', status: QuestionStatus.PUBLISHED,
        },
      })
    ).id;
    ai = createServer((req, res) => {
      let raw = '';
      req.on('data', (chunk) => (raw += chunk));
      req.on('end', () => {
        aiCalls += 1;
        const { model, stream } = JSON.parse(raw);
        const usage = { input_tokens: 1000, output_tokens: 500 };
        const message = { id: 'msg_1', type: 'message', role: 'assistant', model, stop_reason: 'end_turn', stop_sequence: null, usage };
        if (aiStatus !== 200) {
          res.writeHead(aiStatus, { 'Content-Type': 'application/json' }).end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'no' } }));
        } else if (stream) {
          const events = [
            { type: 'message_start', message: { ...message, content: [], stop_reason: null, usage: { ...usage, output_tokens: 1 } } },
            { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
            { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: aiText } },
            { type: 'content_block_stop', index: 0 },
            { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage },
            { type: 'message_stop' },
          ];
          res.writeHead(200, { 'Content-Type': 'text/event-stream' }).end(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''));
        } else {
          res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ ...message, content: [{ type: 'text', text: aiText }] }));
        }
      });
    }).listen(0);
    process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${(ai.address() as AddressInfo).port}`;
    env.ANTHROPIC_API_KEY = 'local-stand-in';
    server = createApp().listen(0);
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
  });

  beforeEach(async () => {
    await prisma.aiUsageDay.deleteMany();
    await prisma.aiSettings.deleteMany();
    await prisma.questionExplanation.deleteMany({ where: { questionId } });
    aiText = GOOD;
    aiStatus = 200;
    aiCalls = 0;
  });

  after(async () => {
    server?.close();
    ai?.close();
    await clean();
    await prisma.$disconnect();
  });

  test('a result page costs nothing until the learner asks, and then once', async () => {
    const { id } = await finishedQuiz();
    const path = `/quiz/attempts/${id}/diagnosis`;
    const page = await api('GET', path);
    assert.equal(page.status, 200);
    assert.equal(page.body.source, 'RULES');
    assert.equal(page.body.canAskAi, true);
    assert.equal(aiCalls, 0);

    const asked = await api('POST', path);
    assert.deepEqual(asked.body, { diagnosis: GOOD, source: 'AI', cached: false, canAskAi: false });
    assert.equal((await api('POST', path)).body.cached, true);
    assert.equal((await api('GET', path)).body.diagnosis, GOOD);
    assert.equal(aiCalls, 1);
    assert.equal((await getAiBudget()).spentUsd, 0.007);
  });

  test('an answer that fails the checks is paid for once, not on every visit', async () => {
    aiText = 'You scored 55% in Algebra.';
    const path = `/quiz/attempts/${(await finishedQuiz()).id}/diagnosis`;
    assert.equal((await api('POST', path)).body.source, 'RULES');
    assert.equal((await api('POST', path)).body.source, 'RULES');
    assert.equal((await api('GET', path)).body.canAskAi, false);
    assert.equal(aiCalls, 1);
  });

  test('a failed call is not recorded and can be tried again', async () => {
    aiStatus = 400;
    const path = `/quiz/attempts/${(await finishedQuiz()).id}/diagnosis`;
    assert.equal((await api('POST', path)).body.source, 'RULES');
    assert.equal((await getAiBudget()).spentUsd, 0);
    aiStatus = 200;
    assert.equal((await api('POST', path)).body.source, 'AI');
  });

  test('at the limit nothing new is asked, and saved answers still open', async () => {
    const saved = await finishedQuiz();
    const explain = (attemptId: string) => api('POST', `/quiz/attempts/${attemptId}/questions/${questionId}/explain`);
    await api('POST', `/quiz/attempts/${saved.id}/diagnosis`);
    aiText = 'Answer: A.';
    assert.equal((await explain(saved.id)).status, 200);
    await spend(DEFAULT_LIMIT_USD * 1e6);
    aiCalls = 0;

    assert.equal((await api('GET', `/quiz/attempts/${saved.id}/diagnosis`)).body.source, 'AI');
    assert.equal((await explain(saved.id)).body.cached, true);

    const fresh = await finishedQuiz();
    assert.equal((await api('GET', `/quiz/attempts/${fresh.id}/diagnosis`)).body.canAskAi, false);
    const asked = await api('POST', `/quiz/attempts/${fresh.id}/diagnosis`);
    assert.equal(asked.status, 200);
    assert.equal(asked.body.source, 'RULES');
    await prisma.questionExplanation.deleteMany({ where: { questionId } });
    const explained = await explain(fresh.id);
    assert.equal(explained.status, 503);
    assert.match(explained.body.message, /paused until next month/);
    const analyst = await api('POST', '/admissions/me/analyst/ask', student, { message: 'What is the cut-off for Law?' });
    assert.equal(analyst.status, 503);
    assert.match(analyst.body.message, /paused until next month/);
    assert.equal(aiCalls, 0);
    assert.equal(await prisma.admMessage.count({ where: { conversation: { userId: student.id } } }), 0);
  });

  test("the admissions analyst's cost is recorded", async () => {
    aiText = 'Here is what I found.';
    const analyst = await api('POST', '/admissions/me/analyst/ask', student, { message: 'What is the cut-off for Law?' });
    assert.equal(analyst.status < 300, true, JSON.stringify(analyst.body));
    const [row] = await prisma.aiUsageDay.findMany();
    assert.equal(row.feature, 'ANALYST');
    assert.equal(row.calls, 1);
    assert.equal(Number(row.costMicros), 14_000);
  });

  test('calls at the same moment all count', async () => {
    const response = { model: 'claude-sonnet-5-5', usage: { input_tokens: 1000, output_tokens: 500 } } as Parameters<typeof recordAiUse>[1];
    await Promise.all(Array.from({ length: 12 }, () => recordAiUse('EXPLANATION', response)));
    const rows = await prisma.aiUsageDay.findMany();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].calls, 12);
    assert.equal(Number(rows[0].costMicros), 84_000);
  });

  test('an admin sees the spending and sets the limit; a student cannot', async () => {
    await spend(45 * 1e6);
    assert.equal((await api('GET', '/admin/ai-spend')).status, 403);
    assert.equal((await api('PUT', '/admin/ai-spend/limit', student, { monthlyLimitUsd: 900 })).status, 403);
    const { spend: report } = (await api('GET', '/admin/ai-spend', admin)).body;
    assert.equal(report.limitUsd, DEFAULT_LIMIT_USD);
    assert.equal(report.spentUsd, 45);
    assert.equal(report.features.find((row: { feature: string }) => row.feature === 'EXPLANATION').costUsd, 45);
    assert.equal(report.days[0].costUsd, 45);
    assert.equal(report.months.at(-1).costUsd, 45);
    assert.equal(report.months.length, 6);

    const lower = await api('PUT', '/admin/ai-spend/limit', admin, { monthlyLimitUsd: 40 });
    assert.equal(lower.body.spend.reached, true);
    for (const bad of [-1, 2.5, 10_001, '40']) assert.equal((await api('PUT', '/admin/ai-spend/limit', admin, { monthlyLimitUsd: bad })).status, 400);
  });

  test('when the spending cannot be read, results and the other alerts still work and no AI is asked', async () => {
    await prisma.$executeRawUnsafe('ALTER TABLE "AiUsageDay" RENAME TO "AiUsageDayAway"');
    try {
      const path = `/quiz/attempts/${(await finishedQuiz()).id}/diagnosis`;
      const page = await api('GET', path);
      assert.equal(page.status, 200);
      assert.equal(page.body.canAskAi, false);
      assert.equal((await api('POST', path)).body.source, 'RULES');
      assert.ok(Array.isArray(await findAdminAlerts(new Date())));
      assert.equal(aiCalls, 0);
    } finally {
      await prisma.$executeRawUnsafe('ALTER TABLE "AiUsageDayAway" RENAME TO "AiUsageDay"');
    }
  });

  test('admins are warned near the limit and at it, and raising it clears the warning', async () => {
    const warning = async () => (await findAdminAlerts(new Date())).find((alert) => alert.kind === 'AI_SPENDING');
    await spend(39.9 * 1e6);
    assert.equal(await warning(), undefined);
    await recordAiUse('EXPLANATION', { model: 'claude-sonnet-5-5', usage: { input_tokens: 100_000, output_tokens: 0 } } as Parameters<typeof recordAiUse>[1]);
    assert.match((await warning())!.title, /passed 80%/);
    await prisma.aiSettings.create({ data: { monthlyLimitUsd: 40 } });
    assert.match((await warning())!.title, /used up/);
    await prisma.aiSettings.update({ where: { id: 'default' }, data: { monthlyLimitUsd: 100 } });
    assert.equal(await warning(), undefined);
  });
});
