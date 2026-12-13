import { randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { emailReady } from '../../lib/email';
import { AppError } from '../../lib/http';
import { prisma } from '../../lib/prisma';
import { messageSent } from '../metrics/events';
import { isQuietHour } from '../nudges/nudges';
import { lagosDay } from '../quiz/quiz.service';
import { audienceSchema, countGroups, findAudience, nameAudience, type Audience, type Recipient } from './audience';
import { fill, firstNameOf, placeholdersIn, sendTest } from './auto';
import { messageEmail, trackedLink, tryEmail, withTracking } from './deliver';
import { NO_RESULTS, actedSql, resultsByBroadcast, type Goal } from './results';

/*
 * Messages an admin writes. The rules:
 *   - nothing between 9 pm and 7 am, Nigerian time;
 *   - at most one a day per person (the database enforces it);
 *   - more than LARGE_GROUP people needs a second yes;
 *   - opting out of emails is respected.
 * WhatsApp is by hand: the message is prepared for each person, and opening it
 * in WhatsApp is what marks it sent.
 */
export const LARGE_GROUP = 50;
const MAX_DAYS_AHEAD = 60;
const SWEEP_EVERY_MS = 30 * 1000;
// Keeps well under the email provider's limit of a few a second.
const EMAIL_GAP_MS = 600;
const LISTED = 30;
const PEOPLE_LISTED = 300;

export const CHANNELS = ['in_app', 'email', 'whatsapp'] as const;

/** Where a button can lead. Admins pick one of these, never a free address. */
export const DESTINATIONS = {
  today: { label: 'Today page', path: '/student', goal: 'PRACTISE' },
  weakest_topic: { label: '5 questions on their weakest topic', path: '/student/practice', goal: 'PRACTISE' },
  practice: { label: 'Practice page', path: '/student/practice', goal: 'PRACTISE' },
  daily: { label: 'The Daily quiz', path: '/daily', goal: 'PRACTISE' },
  classes: { label: 'Live classes', path: '/student/classes', goal: 'CLASS' },
  week: { label: 'My week', path: '/student/week', goal: 'WEEK_CHECK' },
  plan: { label: 'Plans and payment', path: '/student/plan', goal: 'PAY' },
  reset_password: { label: 'Reset password', path: '/forgot-password', goal: 'SIGN_IN' },
  register: { label: 'Sign up', path: '/register', goal: 'SIGN_UP' },
} as const satisfies Record<string, { label: string; path: string; goal: Goal }>;
type Destination = keyof typeof DESTINATIONS;

/** What a message can say about each person. */
export const DETAILS = ['first_name', 'weakest_topic', 'score'];

const line = (max: number) => z.string().trim().min(1).max(max);
export const draftSchema = z.object({
  audience: audienceSchema,
  channels: z.array(z.enum(CHANNELS)).min(1, 'Choose at least one way to send it.').transform((list) => [...new Set(list)]),
  title: line(80),
  body: line(500),
  cta: line(24),
  destination: z.enum(Object.keys(DESTINATIONS) as [Destination, ...Destination[]]),
});
export type Draft = z.infer<typeof draftSchema>;

function checkDraft(draft: Draft) {
  const unknown = placeholdersIn(`${draft.title} ${draft.body}`).find((name) => !DETAILS.includes(name));
  if (unknown) throw new AppError(400, `{${unknown}} is not known. You can use ${DETAILS.map((name) => `{${name}}`).join(', ')}.`);
  if (placeholdersIn(draft.cta).length > 0) throw new AppError(400, 'The button needs plain words.');
  const forLeads = draft.audience.type === 'group' && draft.audience.group === 'leads';
  if (forLeads && draft.destination !== 'register' && draft.destination !== 'daily') {
    throw new AppError(400, 'Leads have no account yet. Lead them to Sign up or the Daily quiz.');
  }
  if (!forLeads && draft.destination === 'register') throw new AppError(400, 'These students already have an account.');
}

type Prepared = {
  person: Recipient;
  title: string;
  body: string;
  path: string;
  inApp: boolean;
  email: boolean;
  whatsapp: boolean;
};

/**
 * Who gets it and what it says to each of them, and why the others are left
 * out. `at` is when it will go: the one-a-day rule is about that day.
 */
async function prepare(draft: Draft, now: Date, at: Date, except?: string) {
  const people = await findAudience(draft.audience, now);
  const users = people.flatMap((person) => person.userId ?? []);
  const leads = people.flatMap((person) => person.leadId ?? []);
  const had = await prisma.messageSend.findMany({
    where: {
      broadcastId: { not: null, ...(except ? { notIn: [except] } : {}) },
      day: lagosDay(at),
      OR: [{ userId: { in: users } }, { leadId: { in: leads } }],
    },
    select: { userId: true, leadId: true },
  });
  const hadToday = new Set(had.map((row) => row.userId ?? row.leadId));

  const left = { hadToday: 0, missingDetail: 0, cannotReach: 0 };
  const ready: Prepared[] = [];
  for (const person of people) {
    if (hadToday.has(person.userId ?? person.leadId)) {
      left.hadToday += 1;
      continue;
    }
    const vars = {
      first_name: firstNameOf(person.name),
      weakest_topic: person.weakestTopic,
      score: person.score === null ? null : `${person.score}%`,
    };
    const title = fill(draft.title, vars);
    const body = fill(draft.body, vars);
    if (title === null || body === null) {
      left.missingDetail += 1;
      continue;
    }
    const inApp = draft.channels.includes('in_app') && Boolean(person.userId);
    const email = emailReady() && draft.channels.includes('email') && !person.emailOff;
    const whatsapp = draft.channels.includes('whatsapp') && Boolean(person.whatsapp);
    if (!inApp && !email && !whatsapp) {
      left.cannotReach += 1;
      continue;
    }
    const path =
      draft.destination === 'weakest_topic' && person.weakestTopicId
        ? `/student/practice?mission=topic:${person.weakestTopicId}`
        : DESTINATIONS[draft.destination].path;
    ready.push({ person, title, body, path, inApp, email, whatsapp });
  }
  return { total: people.length, ready, left };
}

export async function previewBroadcast({ sendAt, ...draft }: Draft & { sendAt?: Date | null }, now = new Date()) {
  checkDraft(draft);
  const { total, ready, left } = await prepare(draft, now, sendAt ?? now);
  const first = ready[0];
  return {
    total,
    count: ready.length,
    channels: {
      in_app: ready.filter((row) => row.inApp).length,
      email: ready.filter((row) => row.email).length,
      whatsapp: ready.filter((row) => row.whatsapp).length,
    },
    left,
    largeGroup: ready.length > LARGE_GROUP,
    quietNow: isQuietHour(now),
    emailReady: emailReady(),
    // The message as the first person on the list will read it.
    sample: first ? { to: first.person.name || first.person.email, title: first.title, body: first.body } : null,
  };
}

export async function createBroadcast(
  adminId: string,
  input: Draft & { sendAt?: Date | null; confirmLargeGroup?: boolean },
  now = new Date(),
) {
  const { sendAt, confirmLargeGroup, ...draft } = input;
  checkDraft(draft);
  const at = sendAt ?? now;
  if (sendAt && sendAt <= now) throw new AppError(400, 'Choose a time that has not passed yet.');
  if (at.getTime() > now.getTime() + MAX_DAYS_AHEAD * 24 * 60 * 60 * 1000) {
    throw new AppError(400, `Choose a time in the next ${MAX_DAYS_AHEAD} days.`);
  }
  if (isQuietHour(at)) {
    throw new AppError(409, 'Nothing goes out between 9 pm and 7 am. Schedule it for the morning.');
  }
  if (draft.channels.length === 1 && draft.channels[0] === 'email' && !emailReady()) {
    throw new AppError(503, 'Email is not set up on this server.');
  }
  const { ready } = await prepare(draft, now, at);
  // A group can fill up by the time a scheduled message goes; one student cannot.
  if (ready.length === 0 && (!sendAt || draft.audience.type === 'student')) {
    throw new AppError(409, 'Nobody would get this message right now.');
  }
  if (ready.length > LARGE_GROUP && !confirmLargeGroup) {
    throw new AppError(409, `This goes to ${ready.length} people. Confirm the number to send it.`);
  }
  const broadcast = await prisma.broadcast.create({
    data: { ...draft, audienceLabel: await nameAudience(draft.audience), status: 'SCHEDULED', scheduledAt: at, createdById: adminId },
  });
  if (!sendAt) sendSoon();
  return { id: broadcast.id, audienceLabel: broadcast.audienceLabel, title: broadcast.title, count: ready.length, scheduledAt: sendAt ?? null };
}

export async function cancelBroadcast(id: string) {
  const { count } = await prisma.broadcast.updateMany({ where: { id, status: 'SCHEDULED' }, data: { status: 'CANCELLED', finishedAt: new Date() } });
  if (count === 0) throw new AppError(409, 'This message has already started to go out.');
  return prisma.broadcast.findUniqueOrThrow({ where: { id }, select: { id: true, title: true, audienceLabel: true } });
}

export async function testBroadcast(admin: { id: string; email: string; name: string }, draft: Draft, now = new Date()) {
  checkDraft(draft);
  const { ready } = await prepare(draft, now, now);
  const vars = { first_name: firstNameOf(admin.name), weakest_topic: 'Algebra', score: '60%' };
  const message = ready[0] ?? { title: fill(draft.title, vars)!, body: fill(draft.body, vars)! };
  await sendTest(admin, { title: message.title, body: message.body, cta: draft.cta, path: DESTINATIONS[draft.destination].path });
  return { to: admin.email };
}

// ---------------------------------------------------------------------------
// Sending
// ---------------------------------------------------------------------------

type BroadcastRow = Prisma.BroadcastGetPayload<object>;

async function sendTo(broadcast: BroadcastRow, row: Prepared, now: Date) {
  const { person } = row;
  const id = randomUUID();
  // Claimed first: whoever has this message, or another one today, is skipped here.
  const { count } = await prisma.messageSend.createMany({
    data: [
      {
        id,
        broadcastId: broadcast.id,
        userId: person.userId,
        leadId: person.leadId,
        kind: 'broadcast',
        goal: DESTINATIONS[broadcast.destination as Destination].goal,
        title: row.title,
        body: row.body,
        cta: broadcast.cta,
        link: row.path,
        day: lagosDay(now),
        sentAt: now,
      },
    ],
    skipDuplicates: true,
  });
  if (count === 0) return;

  const note =
    row.inApp && person.userId && person.role
      ? await prisma.notification.create({
          data: { userId: person.userId, role: person.role, title: row.title, body: row.body, link: row.path, createdAt: now },
          select: { id: true },
        })
      : null;
  let emailed = false;
  if (row.email) {
    const email = messageEmail(
      { id: person.userId ?? `lead:${person.leadId}`, email: person.email, name: person.name },
      { title: row.title, body: row.body, cta: broadcast.cta, path: row.path },
      person.userId ? undefined : 'you joined the DoLearnn waitlist or newsletter',
    );
    emailed = await tryEmail(withTracking(email, row.path, id));
    await new Promise((resolve) => setTimeout(resolve, EMAIL_GAP_MS));
  }
  await prisma.messageSend.update({
    where: { id },
    data: { notificationId: note?.id ?? null, emailed, emailFailed: row.email && !emailed },
  });
  if (person.userId && person.role && (note || emailed)) {
    messageSent({
      user: { id: person.userId, role: person.role },
      kind: 'broadcast',
      title: row.title,
      channels: [...(note ? (['in_app'] as const) : []), ...(emailed ? (['email'] as const) : [])],
      link: row.path,
    });
  }
}

let sending = false;

/**
 * Sends everything that is due. A message cut short by a restart or by 9 pm
 * stays "SENDING" and carries on later with the people who have not had it.
 */
export async function sendDueBroadcasts(clock = () => new Date()) {
  if (sending) return;
  sending = true;
  try {
    for (;;) {
      const now = clock();
      if (isQuietHour(now)) return;
      const next = await prisma.broadcast.findFirst({
        where: { OR: [{ status: 'SENDING' }, { status: 'SCHEDULED', scheduledAt: { lte: now } }] },
        orderBy: { scheduledAt: 'asc' },
      });
      if (!next) return;
      // Cancelled a moment ago.
      const { count } = await prisma.broadcast.updateMany({
        where: { id: next.id, status: { in: ['SCHEDULED', 'SENDING'] } },
        data: { status: 'SENDING' },
      });
      if (count === 0) continue;
      const draft = { ...next, audience: next.audience as Audience, channels: next.channels as Draft['channels'], destination: next.destination as Destination };
      const { ready } = await prepare(draft, now, now, next.id);
      for (const row of ready) {
        const at = clock();
        if (isQuietHour(at)) return;
        // One person's failure must not stop the rest.
        await sendTo(next, row, at).catch((error) => console.error('Message failed:', (error as Error).message));
      }
      await prisma.broadcast.updateMany({ where: { id: next.id, status: 'SENDING' }, data: { status: 'SENT', finishedAt: clock() } });
    }
  } finally {
    sending = false;
  }
}

function sendSoon() {
  void sendDueBroadcasts().catch((error) => console.error('Messages failed:', (error as Error).message));
}

export function startBroadcasts() {
  sendSoon();
  const timer = setInterval(sendSoon, SWEEP_EVERY_MS);
  timer.unref();
  return timer;
}

// ---------------------------------------------------------------------------
// What was sent
// ---------------------------------------------------------------------------

export async function messageOptions() {
  const [groups, subjects] = await Promise.all([
    countGroups(),
    prisma.subject.findMany({ where: { isActive: true }, select: { id: true, name: true }, orderBy: { name: 'asc' } }),
  ]);
  return {
    groups,
    subjects,
    destinations: Object.entries(DESTINATIONS).map(([key, { label }]) => ({ key, label })),
    details: DETAILS,
    emailReady: emailReady(),
    largeGroup: LARGE_GROUP,
  };
}

const listed = { createdBy: { select: { name: true } } } satisfies Prisma.BroadcastInclude;

export async function listBroadcasts() {
  const rows = await prisma.broadcast.findMany({ orderBy: { createdAt: 'desc' }, take: LISTED, include: listed });
  const results = await resultsByBroadcast(rows.map((row) => row.id));
  return rows.map(({ createdBy, audience: _audience, createdById: _createdById, ...row }) => ({
    ...row,
    by: createdBy?.name ?? null,
    results: results.get(row.id) ?? NO_RESULTS,
  }));
}

type SendRow = {
  id: string;
  title: string;
  body: string;
  link: string;
  name: string;
  whatsapp: string | null;
  inApp: boolean;
  emailed: boolean;
  emailFailed: boolean;
  whatsappAt: Date | null;
  opened: boolean;
  clicked: boolean;
  acted: boolean;
};

/** One message, with each person it went to and the WhatsApp links still to open. */
export async function getBroadcast(id: string) {
  const broadcast = await prisma.broadcast.findUnique({ where: { id }, include: listed });
  if (!broadcast) throw new AppError(404, 'That message no longer exists.');
  // Whoever still needs their WhatsApp opened comes first.
  const byWhatsapp = broadcast.channels.includes('whatsapp');
  const [people, results] = await Promise.all([
    prisma.$queryRaw<SendRow[]>(Prisma.sql`
      SELECT s."id", s."title", s."body", s."link", COALESCE(u."name", l."fullName", l."email", '') AS "name",
             COALESCE(lp."whatsapp", pp."whatsapp", l."phone") AS "whatsapp",
             s."notificationId" IS NOT NULL AS "inApp", s."emailed", s."emailFailed", s."whatsappAt",
             (s."openedAt" IS NOT NULL OR s."clickedAt" IS NOT NULL) AS "opened", s."clickedAt" IS NOT NULL AS "clicked",
             ${actedSql} AS "acted"
      FROM "MessageSend" s
      LEFT JOIN "User" u ON u."id" = s."userId"
      LEFT JOIN "LearnerProfile" lp ON lp."userId" = s."userId"
      LEFT JOIN "ParentProfile" pp ON pp."userId" = s."userId"
      LEFT JOIN "Lead" l ON l."id" = s."leadId"
      WHERE s."broadcastId" = ${id}
      ORDER BY (${byWhatsapp} AND s."whatsappAt" IS NULL AND COALESCE(lp."whatsapp", pp."whatsapp", l."phone") IS NOT NULL) DESC, "acted" DESC, "clicked" DESC, "opened" DESC, "name"
      LIMIT ${PEOPLE_LISTED}`),
    resultsByBroadcast([id]),
  ]);
  const { createdBy, audience: _audience, createdById: _createdById, ...rest } = broadcast;
  return {
    ...rest,
    by: createdBy?.name ?? null,
    destinationLabel: DESTINATIONS[broadcast.destination as Destination]?.label ?? broadcast.destination,
    results: results.get(id) ?? NO_RESULTS,
    people: people.map(({ title, body, link, whatsapp, ...person }) => ({
      ...person,
      whatsappUrl:
        byWhatsapp && whatsapp
          ? `https://wa.me/${whatsapp.replace(/\D/g, '')}?text=${encodeURIComponent(
              `*${title}*\n${body}\n\n${broadcast.cta}: ${trackedLink(link, person.id)}`,
            )}`
          : null,
    })),
  };
}

/** The admin opened the prepared message in WhatsApp. */
export async function markWhatsappSent(broadcastId: string, sendId: string) {
  const row = await prisma.messageSend.findFirst({
    where: { id: sendId, broadcastId },
    select: { whatsappAt: true, title: true, link: true, user: { select: { id: true, role: true, name: true } } },
  });
  if (!row) throw new AppError(404, 'That message no longer exists.');
  if (!row.whatsappAt) {
    await prisma.messageSend.update({ where: { id: sendId }, data: { whatsappAt: new Date() } });
    if (row.user) messageSent({ user: row.user, kind: 'broadcast', title: row.title, channels: ['whatsapp'], link: row.link });
  }
  return { name: row.user?.name ?? null };
}
