import { Prisma, type AdmDataSource, type AdmVerification } from '@prisma/client';
import { z } from 'zod';
import { env } from '../../config/env';
import { prisma } from '../../lib/prisma';
import { createTtlCache } from '../../lib/ttl-cache';
import type { SourceRef } from './engine/types';

/* Small helpers shared by the admissions services. */

export const ADMISSIONS_PATH = '/admissions';

/** Nigeria's 36 states and the FCT, for filters and forms. */
export const NIGERIAN_STATES = [
  'Abia', 'Adamawa', 'Akwa Ibom', 'Anambra', 'Bauchi', 'Bayelsa', 'Benue', 'Borno', 'Cross River', 'Delta',
  'Ebonyi', 'Edo', 'Ekiti', 'Enugu', 'FCT', 'Gombe', 'Imo', 'Jigawa', 'Kaduna', 'Kano', 'Katsina', 'Kebbi',
  'Kogi', 'Kwara', 'Lagos', 'Nasarawa', 'Niger', 'Ogun', 'Ondo', 'Osun', 'Oyo', 'Plateau', 'Rivers', 'Sokoto',
  'Taraba', 'Yobe', 'Zamfara',
] as const;

export function slugify(value: string) {
  return value
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80);
}

export function toNumber(value: Prisma.Decimal | number | null | undefined) {
  if (value === null || value === undefined) return null;
  return typeof value === 'number' ? value : value.toNumber();
}

export function sourceRef(source: Pick<AdmDataSource, 'title' | 'url' | 'sourceType' | 'accessedAt'> | null | undefined): SourceRef | null {
  if (!source) return null;
  return {
    title: source.title,
    url: source.url,
    sourceType: source.sourceType,
    accessedAt: source.accessedAt.toISOString(),
  };
}

type Verifiable = {
  verification: AdmVerification;
  collectedAt: Date | null;
  lastVerifiedAt: Date | null;
  reviewDueAt: Date | null;
  verificationNote: string | null;
  source?: Pick<AdmDataSource, 'title' | 'url' | 'sourceType' | 'accessedAt'> | null;
};

/**
 * The verification status as shown to learners: a record past its review
 * date is shown as outdated even before anyone marks it so.
 */
export function effectiveVerification(record: Pick<Verifiable, 'verification' | 'reviewDueAt'>, now = new Date()): AdmVerification {
  if ((record.verification === 'VERIFIED' || record.verification === 'OFFICIAL') && record.reviewDueAt && record.reviewDueAt < now) {
    return 'OUTDATED';
  }
  return record.verification;
}

export function provenance(record: Verifiable) {
  return {
    verification: effectiveVerification(record),
    collectedAt: record.collectedAt,
    lastVerifiedAt: record.lastVerifiedAt,
    reviewDueAt: record.reviewDueAt,
    verificationNote: record.verificationNote,
    source: sourceRef(record.source ?? null),
  };
}

export const sourceSelect = { select: { title: true, url: true, sourceType: true, accessedAt: true } } as const;

// ---------------------------------------------------------------------------
// Subjects and sessions (small, read on most requests, so cached briefly)
// ---------------------------------------------------------------------------

const subjectCache = createTtlCache<Awaited<ReturnType<typeof loadSubjects>>>(5 * 60 * 1000);
const sessionCache = createTtlCache<Awaited<ReturnType<typeof loadSessions>>>(5 * 60 * 1000);

function loadSubjects() {
  return prisma.admSubject.findMany({ orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }] });
}

function loadSessions() {
  return prisma.admAcademicSession.findMany({ orderBy: { startYear: 'desc' } });
}

export function getSubjects() {
  return subjectCache.get('all', loadSubjects);
}

export async function subjectNamer() {
  const subjects = await getSubjects();
  const names = new Map(subjects.map((subject) => [subject.code, subject.name]));
  return (code: string) => names.get(code) ?? code;
}

export function getSessions() {
  return sessionCache.get('all', loadSessions);
}

export async function currentSession() {
  const sessions = await getSessions();
  return sessions.find((session) => session.isCurrent) ?? sessions[0] ?? null;
}

export function clearReferenceCache() {
  subjectCache.clear();
  sessionCache.clear();
}

// ---------------------------------------------------------------------------
// Validation pieces
// ---------------------------------------------------------------------------

export const httpsUrl = z
  .string()
  .trim()
  .max(500)
  .url('Enter a full web address')
  .refine((value) => /^https?:\/\//i.test(value), 'The address must start with http:// or https://');

export const optionalUrl = z.preprocess((value) => (value === '' ? null : value), httpsUrl.nullable().optional());

export const optionalText = (max: number) =>
  z.preprocess((value) => (typeof value === 'string' && value.trim() === '' ? null : value), z.string().trim().max(max).nullable().optional());

export const pageQuery = z.object({
  page: z.coerce.number().int().min(1).max(1000).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
});

export function paginate(page: number, pageSize: number) {
  return { skip: (page - 1) * pageSize, take: pageSize };
}

/** Fire-and-forget usage event for analytics. */
export function recordEvent(kind: string, data: { entityId?: string | null; query?: string | null; userId?: string | null }) {
  prisma.admEvent
    .create({
      data: {
        kind,
        entityId: data.entityId ?? null,
        query: data.query ? data.query.slice(0, 120) : null,
        userId: data.userId ?? null,
      },
    })
    .catch((error) => console.warn('[admissions] could not record event', kind, error instanceof Error ? error.message : error));
}

export function lagosDateTime(date: Date) {
  return date.toLocaleString('en-GB', {
    timeZone: 'Africa/Lagos',
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}

/** Full web address of an admissions page, e.g. admissionsUrl('/dashboard'). */
export function admissionsUrl(path = '/') {
  const suffix = path.startsWith('/') ? path : `/${path}`;
  if (env.ADMISSIONS_URL) return `${env.ADMISSIONS_URL.replace(/\/+$/, '')}${suffix === '/' ? '' : suffix}`;
  return `${env.FRONTEND_URL.replace(/\/+$/, '')}${ADMISSIONS_PATH}${suffix === '/' ? '' : suffix}`;
}
