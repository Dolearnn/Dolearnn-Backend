import { AccountStatus, Prisma, Role } from '@prisma/client';
import { env } from '../../config/env';
import { emailReady, sendEmail } from '../../lib/email';
import { prisma } from '../../lib/prisma';
import { RELEASES } from '../../releases';
import { escapeHtml } from '../messages/deliver';
import { wentOutSql } from '../messages/results';
import { lagosDay } from '../quiz/quiz.service';
import type { Change, MetricUnit, MetricValue, Mover } from './compare';
import { METRIC_DEFINITIONS, lagosWeekStartOf, metricsFor, periodsFor, weeklyComparison } from './metrics.service';
import type { ComparedKey, Dimension, Period } from './observations';

/*
 * The Monday email to the admins: last week against the week before, the same
 * table as the Overview, the biggest movers, and what changed that week
 * (releases, messages, classes), so a move can be tied to a cause. It holds
 * totals only, never a student's name.
 */
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const SEND_FROM_HOUR = 8;
const SWEEP_EVERY_MS = 10 * 60 * 1000;
const RELEASES_SHOWN = 6;
const BROADCASTS_SHOWN = 3;

// ---------------------------------------------------------------------------
// Words: the same as on the Overview (frontend lib/api/metrics.ts)
// ---------------------------------------------------------------------------

const number = new Intl.NumberFormat('en-NG');

export function valueText(unit: MetricUnit, value: number | null) {
  if (value === null) return '–';
  if (unit === 'percent') return `${Math.round(value)}%`;
  if (unit === 'points') return `${value > 0 ? '+' : ''}${value} pts`;
  if (unit === 'naira') return `${value < 0 ? '−' : ''}₦${number.format(Math.abs(value))}`;
  return number.format(value);
}

export function sizeText(change: Change) {
  const size = number.format(Math.abs(change.change ?? 0));
  return change.changeUnit === 'percent' ? `${size}%` : `${size} ${size === '1' ? 'point' : 'points'}`;
}

function changeText(change: Change) {
  if (change.change === null) return 'Nothing to compare';
  if (change.change === 0) return 'Same';
  return `${change.change < 0 ? 'Down' : 'Up'} ${sizeText(change)}`;
}

const labelOf = (key: ComparedKey) => METRIC_DEFINITIONS.find((item) => item.key === key)!.label;
const unitOf = (key: ComparedKey) => METRIC_DEFINITIONS.find((item) => item.key === key)!.unit;
const plural = (count: number, one: string, many = `${one}s`) => `${number.format(count)} ${count === 1 ? one : many}`;
const sentence = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

export function among(dimension: Dimension | null, group: string | null) {
  if (!dimension || !group) return '';
  const name = group.replace(/_/g, ' ');
  if (dimension === 'department') return ` among ${sentence(name.toLowerCase())} students`;
  if (dimension === 'class') return ` in ${name} classes`;
  if (dimension === 'subject') return ` in ${name}`;
  if (dimension === 'source') return group === 'direct' ? ' among sign-ups who came directly' : ` among sign-ups from ${group === 'whatsapp' ? 'WhatsApp' : sentence(name)}`;
  return ` among students who signed up on a ${name.toLowerCase()}`;
}

const moverText = (mover: Mover) =>
  `${labelOf(mover.key)} ${mover.flag === 'drop' ? 'fell' : 'rose'} ${sizeText(mover)}${among(mover.dimension, mover.group)} ` +
  `(${valueText(unitOf(mover.key), mover.before.value)} to ${valueText(unitOf(mover.key), mover.now.value)})`;

function dates({ from, to }: Period) {
  const day = (date: Date) => date.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'Africa/Lagos' });
  return `${day(from)} to ${day(new Date(to.getTime() - 1))}`;
}

// ---------------------------------------------------------------------------
// What changed that week
// ---------------------------------------------------------------------------

async function messagesSent({ from, to }: Period) {
  const rows = await prisma.$queryRaw<Array<{ title: string | null; sent: number }>>(Prisma.sql`
    SELECT b."title", COUNT(*)::int AS sent
    FROM "MessageSend" s
    LEFT JOIN "Broadcast" b ON b."id" = s."broadcastId"
    LEFT JOIN "User" u ON u."id" = s."userId"
    WHERE s."sentAt" >= ${from} AND s."sentAt" < ${to} AND ${wentOutSql} AND NOT COALESCE(u."isTest", false)
    GROUP BY b."id", b."title"
    ORDER BY sent DESC`);
  const automatic = rows.find((row) => row.title === null)?.sent ?? 0;
  const written = rows.filter((row) => row.title !== null);
  if (automatic === 0 && written.length === 0) return 'None';
  const shown = written.slice(0, BROADCASTS_SHOWN).map((row) => `“${row.title}” to ${number.format(row.sent)}`);
  if (written.length > shown.length) shown.push(`${written.length - shown.length} more`);
  return [automatic > 0 ? `${number.format(automatic)} automatic` : null, ...shown].filter(Boolean).join(', ');
}

function releasesIn({ from, to }: Period, releases: typeof RELEASES) {
  const [first, last] = [lagosDay(from), lagosDay(new Date(to.getTime() - 1))];
  const own = releases.filter((release) => release.day >= first && release.day <= last).map((release) => release.what);
  if (own.length === 0) return 'None';
  return own.slice(0, RELEASES_SHOWN).join('; ') + (own.length > RELEASES_SHOWN ? `; and ${own.length - RELEASES_SHOWN} more` : '');
}

// ---------------------------------------------------------------------------
// The email
// ---------------------------------------------------------------------------

export async function buildWeeklyEmail(now = new Date(), releases = RELEASES) {
  const periods = periodsFor('last_week', now);
  const current = await metricsFor(periods.current);
  const previous = await metricsFor(periods.previous);
  const { rows, movers, rules } = await weeklyComparison(periods, current, previous);
  const { held, joins } = current.details.classes;
  const changed = [
    ['Released', releasesIn(periods.current, releases)],
    ['Messages sent', await messagesSent(periods.current)],
    ['Classes held', held > 0 ? `${number.format(held)}, joined ${plural(joins, 'time')}` : 'None'],
  ] as const;

  const top = rows.find((row) => row.flag === 'drop') ?? rows.find((row) => row.flag === 'rise');
  const headline = top ? `${labelOf(top.key)} ${top.flag === 'drop' ? 'fell' : 'rose'} ${sizeText(top)}` : 'no big changes';
  const ofHowMany = (key: ComparedKey, value: MetricValue) =>
    unitOf(key) === 'percent' && value.denominator ? `${value.numerator} of ${value.denominator}` : null;
  const table = rows.map((row) => ({
    label: labelOf(row.key),
    detail: ofHowMany(row.key, row.now),
    now: valueText(row.unit, row.now.value),
    before: valueText(row.unit, row.before.value),
    change: changeText(row),
    flag: row.flag,
  }));
  const moved = [...movers.drops, ...movers.rises].map((mover) => ({ flag: mover.flag, text: moverText(mover) }));
  const rule = `Bold changes are real: ${rules.points} points or more for rates, ${rules.percent}% or more for counts, with at least ${rules.students} students behind them.`;
  const noMovers = 'Nothing moved enough to matter.';
  const link = `${env.FRONTEND_URL.replace(/\/+$/, '')}/admin`;
  const title = `Last week, ${dates(periods.current)}`;

  const text = [
    title,
    '',
    ...table.map((row) => `${row.label}: ${row.now}${row.detail ? ` (${row.detail})` : ''}, week before ${row.before}. ${row.change}${row.flag ? ' *' : ''}`),
    '',
    rule.replace('Bold changes', 'Changes marked *'),
    '',
    'Biggest movers',
    ...(moved.length > 0 ? moved.map((mover) => `- ${mover.text}`) : [noMovers]),
    '',
    'What changed last week',
    ...changed.map(([name, what]) => `- ${name}: ${what}`),
    '',
    `See the students behind each number: ${link}`,
  ].join('\n');

  const colour = (flag: Change['flag']) => (flag === 'drop' ? '#b91c1c' : flag === 'rise' ? '#047857' : '#4b5563');
  const cell = 'padding:10px 0;border-top:1px solid #e5e7eb;vertical-align:top';
  const heading = (words: string) => `<h2 style="margin:28px 0 8px;font-size:17px;color:#022a49">${words}</h2>`;
  const html = `<div style="background:#f4f8fb;padding:24px 8px;font-family:Arial,Helvetica,sans-serif;color:#1f2937">
  <div style="max-width:560px;margin:0 auto;background:#ffffff;border-radius:16px;padding:24px 18px;font-size:14px;line-height:1.5">
    <p style="margin:0 0 16px;font-size:20px;font-weight:700;color:#044272">DoLearnn</p>
    <h1 style="margin:0 0 4px;font-size:21px;line-height:1.3;color:#022a49">${title}</h1>
    <p style="margin:0 0 16px;color:#4b5563">Against ${dates(periods.previous)}. Biggest drops first.</p>
    <table role="table" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;font-size:14px">
      <tr style="color:#4b5563;font-size:12px;text-align:left">
        <th style="padding:0 0 6px;font-weight:400">Number</th>
        <th style="padding:0 8px 6px;font-weight:400;text-align:right">Last week</th>
        <th style="padding:0 8px 6px;font-weight:400;text-align:right">Before</th>
        <th style="padding:0 0 6px;font-weight:400;text-align:right">Change</th>
      </tr>
      ${table
        .map(
          (row) => `<tr>
        <td style="${cell}">${row.label}${row.detail ? `<br><span style="font-size:12px;color:#4b5563">${row.detail}</span>` : ''}</td>
        <td style="${cell};padding-left:8px;padding-right:8px;text-align:right;font-weight:700;white-space:nowrap">${row.now}</td>
        <td style="${cell};padding-left:8px;padding-right:8px;text-align:right;color:#4b5563;white-space:nowrap">${row.before}</td>
        <td style="${cell};text-align:right;color:${colour(row.flag)};font-weight:${row.flag ? 700 : 400}">${row.change}</td>
      </tr>`,
        )
        .join('')}
    </table>
    <p style="margin:12px 0 0;font-size:12px;color:#4b5563">${rule}</p>
    ${heading('Biggest movers')}
    ${
      moved.length > 0
        ? `<ul style="margin:0;padding-left:18px">${moved.map((mover) => `<li style="margin:0 0 6px;color:${colour(mover.flag)}">${escapeHtml(mover.text)}</li>`).join('')}</ul>`
        : `<p style="margin:0">${noMovers}</p>`
    }
    ${heading('What changed last week')}
    ${changed.map(([name, what]) => `<p style="margin:0 0 8px"><strong>${name}:</strong> ${escapeHtml(what)}</p>`).join('')}
    <p style="margin:24px 0 0"><a href="${link}" style="display:inline-block;background:#044272;color:#ffffff;text-decoration:none;font-weight:700;padding:13px 24px;border-radius:999px">See the students behind each number</a></p>
  </div>
  <p style="max-width:560px;margin:16px auto 0;font-size:12px;line-height:1.6;color:#4b5563;text-align:center">Sent to DoLearnn admins every Monday at 8 am. Staff and test accounts are left out.</p>
</div>`;

  return { subject: `DoLearnn last week: ${headline}`, text, html };
}

/** Once, on Monday from 8 am. Later that day if the server was down. */
export async function sendWeeklyEmail(now = new Date(), send: typeof sendEmail = sendEmail) {
  const weekStart = lagosWeekStartOf(now);
  const sinceMonday = now.getTime() - weekStart.getTime();
  if (sinceMonday < SEND_FROM_HOUR * HOUR_MS || sinceMonday >= DAY_MS) return { sent: 0 };
  const key = `weekly-email:${lagosDay(weekStart)}`;
  if ((await prisma.adminAlert.count({ where: { key } })) > 0) return { sent: 0 };

  const [admins, email] = await Promise.all([
    prisma.user.findMany({ where: { role: Role.ADMIN, status: AccountStatus.ACTIVE }, select: { email: true } }),
    buildWeeklyEmail(now),
  ]);
  // The row is the claim: a second server finds it taken.
  const { count: claimed } = await prisma.adminAlert.createMany({
    data: [{ key, kind: 'WEEKLY_EMAIL', level: 'FYI', title: email.subject, body: email.text, createdAt: now }],
    skipDuplicates: true,
  });
  if (claimed === 0) return { sent: 0 };

  const results = await Promise.allSettled(admins.map((admin) => send({ to: admin.email, ...email })));
  const failed = results.filter((result) => result.status === 'rejected');
  for (const result of failed) console.error('Monday email failed:', (result.reason as Error).message);
  const sent = results.length - failed.length;
  // Nobody got it: let the next sweep try again.
  if (sent === 0) await prisma.adminAlert.deleteMany({ where: { key } });
  return { sent };
}

export function startWeeklyEmail() {
  let running = false;
  const run = () => {
    if (running || !emailReady()) return;
    running = true;
    sendWeeklyEmail()
      .then(({ sent }) => {
        if (sent > 0) console.info(`Sent the Monday email to ${sent} admin(s).`);
      })
      .catch((error) => console.error('Monday email failed:', (error as Error).message))
      .finally(() => {
        running = false;
      });
  };
  run();
  const timer = setInterval(run, SWEEP_EVERY_MS);
  timer.unref();
  return timer;
}
