import { AdmConsultantStatus, type Prisma } from '@prisma/client';
import { z } from 'zod';
import { AppError } from '../../lib/http';
import { prisma } from '../../lib/prisma';
import { getSettings } from './settings';

/*
 * The "Tell me when it opens" list on the coming-soon page, and what learners
 * may open at the current launch stage.
 */

/** Nigerian mobile numbers, written any common way, as +234 and ten digits. */
export function normaliseWhatsapp(raw: string): string | null {
  const digits = raw.replace(/[\s\-().]/g, '').replace(/^\+/, '');
  let local: string;
  if (/^234\d{10}$/.test(digits)) local = digits.slice(3);
  else if (/^0\d{10}$/.test(digits)) local = digits.slice(1);
  else if (/^\d{10}$/.test(digits)) local = digits;
  else return null;
  // Nigerian mobile numbers start 70, 80, 81, 90 or 91.
  if (!/^(70|80|81|90|91)\d{8}$/.test(local)) return null;
  return `+234${local}`;
}

const field = (name: string, max: number) =>
  z.string().trim().min(2, `Enter your ${name}.`).max(max, `Keep your ${name} under ${max} characters.`);

export const waitlistSchema = z.object({
  firstName: field('first name', 60),
  whatsapp: z.string().trim().min(7, 'Enter your WhatsApp number.').max(24),
  course: field('course', 120),
  school: field('school', 120),
});

export async function joinWaitlist(input: z.infer<typeof waitlistSchema>, userId: string | null) {
  const whatsapp = normaliseWhatsapp(input.whatsapp);
  if (!whatsapp) throw new AppError(400, 'Enter a Nigerian WhatsApp number, for example 0803 123 4567.');
  const data = { firstName: input.firstName, course: input.course, school: input.school, ...(userId ? { userId } : {}) };
  const existing = await prisma.admWaitlist.findUnique({ where: { whatsapp }, select: { id: true } });
  await prisma.admWaitlist.upsert({ where: { whatsapp }, create: { whatsapp, ...data }, update: data });
  return { ok: true, updated: Boolean(existing) };
}

export async function listWaitlist(query: { page: number; pageSize: number; q?: string }) {
  const where: Prisma.AdmWaitlistWhereInput = query.q
    ? {
        OR: [
          { firstName: { contains: query.q, mode: 'insensitive' } },
          { whatsapp: { contains: query.q.replace(/\s/g, '') } },
          { course: { contains: query.q, mode: 'insensitive' } },
          { school: { contains: query.q, mode: 'insensitive' } },
        ],
      }
    : {};
  const [items, total, all, courses, schools] = await Promise.all([
    prisma.admWaitlist.findMany({ where, orderBy: { createdAt: 'desc' }, skip: (query.page - 1) * query.pageSize, take: query.pageSize }),
    prisma.admWaitlist.count({ where }),
    prisma.admWaitlist.count(),
    prisma.admWaitlist.groupBy({ by: ['course'], _count: { _all: true } }),
    prisma.admWaitlist.groupBy({ by: ['school'], _count: { _all: true } }),
  ]);
  return { items, total, page: query.page, pageSize: query.pageSize, all, topCourses: top(courses, 'course'), topSchools: top(schools, 'school') };
}

/**
 * Counts free-text answers as one row when they mean the same thing: case is
 * ignored, and "Obafemi Awolowo University (OAU)" counts with "OAU".
 */
function top<K extends 'course' | 'school'>(rows: Array<{ _count: { _all: number } } & Record<K, string>>, key: K) {
  const totals = new Map<string, { name: string; count: number }>();
  for (const row of rows) {
    const name = row[key].trim().replace(/\s+/g, ' ');
    const short = /\(([^)]+)\)\s*$/.exec(name)?.[1];
    const id = (short ?? name).toLowerCase();
    const entry = totals.get(id) ?? { name, count: 0 };
    entry.count += row._count._all;
    if (name.length > entry.name.length) entry.name = name;
    totals.set(id, entry);
  }
  return [...totals.values()].sort((a, b) => b.count - a.count).slice(0, 8);
}

export async function exportWaitlist() {
  return prisma.admWaitlist.findMany({ orderBy: { createdAt: 'asc' }, take: 20_000 });
}

export async function deleteWaitlistEntry(id: string) {
  await prisma.admWaitlist.delete({ where: { id } }).catch(() => {
    throw new AppError(404, 'That sign-up is no longer on the list.');
  });
  return { ok: true };
}

/** What learners can open right now. Advisers stay hidden until one is approved. */
export async function getLaunchState() {
  const [settings, approvedAdvisers] = await Promise.all([
    getSettings(),
    prisma.admConsultant.count({ where: { status: AdmConsultantStatus.APPROVED } }),
  ]);
  return { stage: settings.launchStage, advisers: settings.launchStage === 'OPEN' && approvedAdvisers > 0 };
}
