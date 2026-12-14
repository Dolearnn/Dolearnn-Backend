import { prisma } from '../../lib/prisma';
import { phoneAlertsOn, sendPhoneAlert, type PhoneAlert } from './phone-alert';
import { trafficOver, type Traffic } from './traffic';

export type IncidentKind = 'DOWN' | 'ERRORS' | 'SLOW' | 'BUSY';
type Spell = Exclude<IncidentKind, 'DOWN'>;

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;
const HISTORY_DAYS = 30;
// The heartbeat is every minute, and one missed beat is not an outage.
const OUTAGE_AFTER_MS = 2.5 * MINUTE_MS;
const WINDOW_MINUTES = 5;
const REMIND_EVERY_MS = 60 * MINUTE_MS;
// An alert that could not be sent is tried again sooner.
const RETRY_AFTER_MS = 2 * MINUTE_MS;

const ERROR_COUNT = 5;
const ERROR_PERCENT = 5;
const SLOW_MS = 3000;
const SLOW_NEEDS = 20;
const TURNED_AWAY = 20;

const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} seconds`;

export function inWords(ms: number) {
  const minutes = Math.max(1, Math.round(ms / MINUTE_MS));
  if (minutes < 60) return `${minutes} ${minutes === 1 ? 'minute' : 'minutes'}`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return `${hours} ${hours === 1 ? 'hour' : 'hours'}${rest ? ` ${rest} min` : ''}`;
}

/** What is wrong in the last few minutes, with the words for the alert. */
export function judge(traffic: Traffic): Partial<Record<Spell, string>> {
  // A page counts as one request, but several of its parts can fail.
  const percent = (traffic.errors / Math.max(traffic.requests, traffic.errors, 1)) * 100;
  return {
    ...(traffic.errors >= ERROR_COUNT && percent >= ERROR_PERCENT
      ? { ERRORS: `${traffic.errors} errors in ${traffic.requests} requests in the last ${WINDOW_MINUTES} minutes.` }
      : {}),
    ...(traffic.timed >= SLOW_NEEDS && (traffic.slowMs ?? 0) > SLOW_MS
      ? { SLOW: `The slowest answers take ${seconds(traffic.slowMs!)} or more.` }
      : {}),
    ...(traffic.turnedAway >= TURNED_AWAY
      ? { BUSY: `${traffic.turnedAway} requests were asked to wait in the last ${WINDOW_MINUTES} minutes.` }
      : {}),
  };
}

const TITLES: Record<Spell, { start: string; end: string }> = {
  ERRORS: { start: 'DoLearnn is showing errors', end: 'The errors have stopped' },
  SLOW: { start: 'DoLearnn is slow', end: 'DoLearnn is fast again' },
  BUSY: { start: 'DoLearnn is turning people away', end: 'DoLearnn is no longer turning people away' },
};

type Open = { id: string | null; startedAt: number; toldAt: number };
const open = new Map<Spell, Open>();

export const currentTroubles = () => [...open.keys()];

/** Compares the last minutes with the limits: alerts when a bad spell starts, each hour it lasts, and when it ends. */
export async function checkTraffic(traffic = trafficOver(WINDOW_MINUTES), now = Date.now(), tell: (alert: PhoneAlert) => Promise<unknown> = sendPhoneAlert) {
  const found = judge(traffic);
  for (const kind of Object.keys(TITLES) as Spell[]) {
    const message = found[kind];
    const spell = open.get(kind);
    if (message && !spell) {
      const started: Open = { id: null, startedAt: now, toldAt: now };
      open.set(kind, started);
      // The alert first: the database may be what is wrong.
      const sent = await tell({ title: TITLES[kind].start, message, urgent: true, tag: 'warning' });
      if (sent === false) started.toldAt = now - REMIND_EVERY_MS + RETRY_AFTER_MS;
      started.id = await prisma.siteIncident
        .create({ data: { kind, startedAt: new Date(now) } })
        .then((row) => row.id)
        .catch(() => null);
    } else if (message && spell && now - spell.toldAt >= REMIND_EVERY_MS) {
      spell.toldAt = now;
      await tell({ title: `${TITLES[kind].start}, still`, message: `For ${inWords(now - spell.startedAt)} now. ${message}`, urgent: true, tag: 'warning' });
    } else if (!message && spell) {
      open.delete(kind);
      await tell({ title: TITLES[kind].end, message: `It lasted about ${inWords(now - spell.startedAt)}.`, tag: 'white_check_mark' });
      const times = { startedAt: new Date(spell.startedAt), endedAt: new Date(now) };
      if (spell.id) await prisma.siteIncident.update({ where: { id: spell.id }, data: times });
      else await prisma.siteIncident.create({ data: { kind, ...times } });
    }
  }
}

/**
 * Stamps the heartbeat. When the last stamp is old, the server or its database
 * was down in between: that is recorded, and the phone is told it is back.
 * Returns whether it was.
 */
export async function beat(now = new Date(), tell: (alert: PhoneAlert) => Promise<unknown> = sendPhoneAlert) {
  const outage = await prisma.$transaction(async (tx) => {
    const [last] = await tx.$queryRaw<{ at: Date }[]>`SELECT "at" FROM "SiteHeartbeat" WHERE "id" = 'default' FOR UPDATE`;
    if (!last) {
      await tx.siteHeartbeat.upsert({ where: { id: 'default' }, create: { since: now, at: now }, update: {} });
      return null;
    }
    await tx.siteHeartbeat.update({ where: { id: 'default' }, data: { at: now } });
    if (now.getTime() - last.at.getTime() < OUTAGE_AFTER_MS) return null;
    await tx.siteIncident.create({ data: { kind: 'DOWN', startedAt: last.at, endedAt: now } });
    return last.at;
  });
  if (!outage) return false;
  failedLooks = 0;
  await tell({
    title: 'DoLearnn is back up',
    message: `It was down for about ${inWords(now.getTime() - outage.getTime())}.`,
    urgent: true,
    tag: 'white_check_mark',
  });
  return true;
}

/** Spells the last run of the server never saw the end of. */
async function closeLeftOpen() {
  const heartbeat = await prisma.siteHeartbeat.findUnique({ where: { id: 'default' } });
  await prisma.siteIncident.updateMany({ where: { endedAt: null }, data: { endedAt: heartbeat?.at ?? new Date() } });
}

export async function siteHistory(now = new Date()) {
  const from = new Date(now.getTime() - HISTORY_DAYS * DAY_MS);
  const [heartbeat, incidents] = await Promise.all([
    prisma.siteHeartbeat.findUnique({ where: { id: 'default' } }),
    prisma.siteIncident.findMany({
      where: { OR: [{ endedAt: { gte: from } }, { endedAt: null }] },
      orderBy: { startedAt: 'desc' },
      take: 200,
      select: { id: true, kind: true, startedAt: true, endedAt: true },
    }),
  ]);
  if (!heartbeat) return { since: null, uptimePercent: null, incidents: [] };

  const start = Math.max(from.getTime(), heartbeat.since.getTime());
  const down = incidents
    .filter((incident) => incident.kind === 'DOWN')
    .reduce((total, { startedAt, endedAt }) => total + Math.max(0, (endedAt ?? now).getTime() - Math.max(start, startedAt.getTime())), 0);
  const watched = Math.max(MINUTE_MS, now.getTime() - start);
  // Rounded down, so a month with an outage never reads 100%.
  const uptimePercent = Math.max(0, Math.floor((1 - down / watched) * 10_000) / 100);
  return { since: new Date(start), uptimePercent, incidents: incidents.slice(0, 20) };
}

const DATABASE_WAIT_MS = 5000;
// Shorter than the pause before the website looks a second time (app/api/watch).
const SHARE_LOOK_MS = 2000;
let lastLook: { at: number; answer: Promise<boolean> } | null = null;
let failedLooks = 0;

/**
 * The website alerts after two failed looks in a row. When the database is back
 * before the heartbeat noticed a gap, this is what says so.
 */
export async function noteLook(works: boolean, tell: (alert: PhoneAlert) => Promise<unknown> = sendPhoneAlert, now = new Date()) {
  if (!works) {
    failedLooks += 1;
    return;
  }
  const wasDown = failedLooks >= 2;
  failedLooks = 0;
  if (!wasDown || !phoneAlertsOn()) return;
  if (!(await beat(now, tell))) {
    await tell({ title: 'DoLearnn is back up', message: 'It was down for a moment.', urgent: true, tag: 'white_check_mark' });
  }
}

/** Whether the database answers. One look serves everyone who asks within a few seconds. */
export function databaseWorks() {
  if (lastLook && Date.now() - lastLook.at < SHARE_LOOK_MS) return lastLook.answer;
  let timer: NodeJS.Timeout;
  const answer = Promise.race([
    prisma.$queryRaw`SELECT 1`.then(() => true),
    new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), DATABASE_WAIT_MS);
    }),
  ])
    .catch(() => false)
    .finally(() => clearTimeout(timer));
  lastLook = { at: Date.now(), answer };
  void answer.then((works) => noteLook(works)).catch((error: Error) => console.error('Recovery alert failed:', error.message));
  return answer;
}

/** Runs only where phone alerts are set up, so a developer's own computer never writes to the history. */
export function startSiteWatch() {
  if (!phoneAlertsOn()) {
    console.log('Site watch: off (set ALERT_NTFY_TOPIC to turn it on)');
    return;
  }
  console.log('Site watch: on');
  const quietly = (what: string, run: () => Promise<unknown>) => {
    let running = false;
    return () => {
      if (running) return;
      running = true;
      run()
        .catch((error: Error) => console.error(`${what} failed:`, error.message.trim().split('\n').pop()))
        .finally(() => {
          running = false;
        });
    };
  };
  const heartbeat = quietly('Site heartbeat', () => beat());
  const traffic = quietly('Traffic check', () => checkTraffic());
  void closeLeftOpen()
    .catch(() => undefined)
    .finally(heartbeat);
  setInterval(heartbeat, MINUTE_MS).unref();
  setInterval(traffic, 30_000).unref();
}
