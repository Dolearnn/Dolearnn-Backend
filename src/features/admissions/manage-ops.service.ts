import {
  AdmBookingStatus,
  AdmConsultantStatus,
  AdmPaymentStatus,
  AdmPublishStatus,
  AdmStaffRole,
  AdmTicketStatus,
  AdmVerification,
  Prisma,
  Role,
} from '@prisma/client';
import { z } from 'zod';
import { AppError } from '../../lib/http';
import { prisma } from '../../lib/prisma';
import { raiseAdminAlert } from '../alerts/alerts.service';
import { createNotification } from '../notifications/notification.service';
import { AuditCategory } from '../audit/audit.service';
import { refreshRating } from './consult.service';
import { currentSession, optionalText, paginate, toNumber } from './shared';

/*
 * The operations half of the admissions console: analytics from real records,
 * consultant approval, bookings, learner support, staff roles and the audit
 * trail. Every number here is counted from the database.
 */

const DAY = 24 * 60 * 60 * 1000;

// ---------------------------------------------------------------------------
// Analytics
// ---------------------------------------------------------------------------

export async function getOverview() {
  const now = new Date();
  const since = new Date(now.getTime() - 30 * DAY);
  const soon = new Date(now.getTime() + 30 * DAY);
  const trusted = [AdmVerification.VERIFIED, AdmVerification.OFFICIAL];

  const [
    institutions,
    publishedInstitutions,
    offerings,
    requirements,
    verifiedRequirements,
    cutoffs,
    formulas,
    dueForReview,
    overdue,
    profiles,
    newProfiles,
    eligibilityChecks,
    recommendationRuns,
    analystQuestions,
    bookingsByStatus,
    revenue,
    consultantsByStatus,
    openTickets,
  ] = await Promise.all([
    prisma.admInstitution.count(),
    prisma.admInstitution.count({ where: { status: AdmPublishStatus.PUBLISHED } }),
    prisma.admOffering.count({ where: { status: AdmPublishStatus.PUBLISHED } }),
    prisma.admRequirement.count(),
    prisma.admRequirement.count({ where: { verification: { in: trusted } } }),
    prisma.admCutoff.count(),
    prisma.admFormula.count(),
    prisma.admRequirement.count({ where: { verification: { in: trusted }, reviewDueAt: { gte: now, lt: soon } } }),
    prisma.admRequirement.count({ where: { OR: [{ verification: AdmVerification.OUTDATED }, { verification: { in: trusted }, reviewDueAt: { lt: now } }] } }),
    prisma.admProfile.count(),
    prisma.admProfile.count({ where: { createdAt: { gte: since } } }),
    prisma.admEligibilityReport.count({ where: { createdAt: { gte: since } } }),
    prisma.admRecommendationReport.count({ where: { createdAt: { gte: since } } }),
    prisma.admMessage.count({ where: { role: 'USER', createdAt: { gte: since } } }),
    prisma.admBooking.groupBy({ by: ['status'], _count: true }),
    prisma.admBooking.aggregate({
      where: { paymentStatus: AdmPaymentStatus.PAID, status: { in: [AdmBookingStatus.CONFIRMED, AdmBookingStatus.COMPLETED, AdmBookingStatus.NO_SHOW] } },
      _sum: { price: true, platformFee: true, consultantEarning: true },
    }),
    prisma.admConsultant.groupBy({ by: ['status'], _count: true }),
    prisma.admTicket.count({ where: { status: { in: [AdmTicketStatus.OPEN, AdmTicketStatus.IN_PROGRESS] } } }),
  ]);

  const [topSearches, topInstitutions, topCourses, daily] = await Promise.all([
    prisma.admEvent.groupBy({
      by: ['query'],
      where: { kind: { in: ['INSTITUTION_SEARCH', 'COURSE_SEARCH'] }, createdAt: { gte: since }, query: { not: null } },
      _count: true,
      orderBy: { _count: { query: 'desc' } },
      take: 10,
    }),
    prisma.admEvent.groupBy({
      by: ['entityId'],
      where: { kind: 'INSTITUTION_VIEW', createdAt: { gte: since }, entityId: { not: null } },
      _count: true,
      orderBy: { _count: { entityId: 'desc' } },
      take: 10,
    }),
    prisma.admEvent.groupBy({
      by: ['entityId'],
      where: { kind: 'COURSE_VIEW', createdAt: { gte: since }, entityId: { not: null } },
      _count: true,
      orderBy: { _count: { entityId: 'desc' } },
      take: 10,
    }),
    prisma.$queryRaw<Array<{ day: Date; kind: string; count: bigint }>>`
      SELECT date_trunc('day', "createdAt" + interval '1 hour') AS day, kind, COUNT(*)::bigint AS count
      FROM "AdmEvent"
      WHERE "createdAt" >= ${since}
      GROUP BY 1, 2
      ORDER BY 1`,
  ]);

  const [institutionNames, courseNames] = await Promise.all([
    prisma.admInstitution.findMany({ where: { id: { in: topInstitutions.map((row) => row.entityId!) } }, select: { id: true, name: true, slug: true } }),
    prisma.admCourse.findMany({ where: { id: { in: topCourses.map((row) => row.entityId!) } }, select: { id: true, name: true, slug: true } }),
  ]);
  const institutionById = new Map(institutionNames.map((row) => [row.id, row]));
  const courseById = new Map(courseNames.map((row) => [row.id, row]));

  const days = new Map<string, Record<string, number>>();
  for (const row of daily) {
    const key = row.day.toISOString().slice(0, 10);
    const entry = days.get(key) ?? {};
    entry[row.kind] = Number(row.count);
    days.set(key, entry);
  }

  return {
    generatedAt: now,
    data: {
      institutions,
      publishedInstitutions,
      offerings,
      requirements,
      verifiedRequirements,
      requirementCoverage: offerings ? Math.round((requirements / offerings) * 100) : 0,
      cutoffs,
      formulas,
      dueForReview,
      overdue,
    },
    learners: { profiles, newProfiles30d: newProfiles, eligibilityChecks30d: eligibilityChecks, recommendationRuns30d: recommendationRuns, analystQuestions30d: analystQuestions },
    consultations: {
      bookings: Object.fromEntries(bookingsByStatus.map((row) => [row.status, row._count])),
      grossPaid: revenue._sum.price ?? 0,
      platformFees: revenue._sum.platformFee ?? 0,
      consultantEarnings: revenue._sum.consultantEarning ?? 0,
      consultants: Object.fromEntries(consultantsByStatus.map((row) => [row.status, row._count])),
    },
    support: { openTickets },
    topSearches: topSearches.map((row) => ({ query: row.query, count: row._count })),
    topInstitutions: topInstitutions.map((row) => ({ ...(institutionById.get(row.entityId!) ?? { id: row.entityId, name: 'Removed', slug: null }), views: row._count })),
    topCourses: topCourses.map((row) => ({ ...(courseById.get(row.entityId!) ?? { id: row.entityId, name: 'Removed', slug: null }), views: row._count })),
    daily: Array.from(days.entries()).map(([day, counts]) => ({ day, ...counts })),
  };
}

/** Per-institution data coverage for the current session. */
export async function getCoverage(query: { q?: string; page: number; pageSize: number }) {
  const session = await currentSession();
  const where: Prisma.AdmInstitutionWhereInput = query.q ? { name: { contains: query.q, mode: 'insensitive' } } : {};
  const [total, rows] = await Promise.all([
    prisma.admInstitution.count({ where }),
    prisma.admInstitution.findMany({
      where,
      orderBy: { name: 'asc' },
      ...paginate(query.page, query.pageSize),
      select: {
        id: true,
        name: true,
        slug: true,
        status: true,
        verification: true,
        isDemo: true,
        _count: { select: { offerings: true, cutoffs: true, formulas: true, facts: true } },
      },
    }),
  ]);
  const ids = rows.map((row) => row.id);
  const [withRequirement, verifiedRequirement] = session
    ? await Promise.all([
        prisma.admRequirement.groupBy({ by: ['offeringId'], where: { sessionId: session.id, offering: { institutionId: { in: ids } } } }),
        prisma.admRequirement.findMany({
          where: { sessionId: session.id, offering: { institutionId: { in: ids } }, verification: { in: [AdmVerification.VERIFIED, AdmVerification.OFFICIAL] } },
          select: { offering: { select: { institutionId: true } } },
        }),
      ])
    : [[], []];
  const offeringInstitution = new Map(
    (await prisma.admOffering.findMany({ where: { id: { in: withRequirement.map((row) => row.offeringId) } }, select: { id: true, institutionId: true } })).map((row) => [row.id, row.institutionId]),
  );
  const requirementCount = new Map<string, number>();
  for (const row of withRequirement) {
    const institutionId = offeringInstitution.get(row.offeringId);
    if (institutionId) requirementCount.set(institutionId, (requirementCount.get(institutionId) ?? 0) + 1);
  }
  const verifiedCount = new Map<string, number>();
  for (const row of verifiedRequirement) verifiedCount.set(row.offering.institutionId, (verifiedCount.get(row.offering.institutionId) ?? 0) + 1);

  return {
    session: session ? { id: session.id, name: session.name } : null,
    total,
    items: rows.map(({ _count, ...row }) => ({
      ...row,
      offerings: _count.offerings,
      cutoffs: _count.cutoffs,
      formulas: _count.formulas,
      facts: _count.facts,
      requirementsThisSession: requirementCount.get(row.id) ?? 0,
      verifiedRequirementsThisSession: verifiedCount.get(row.id) ?? 0,
    })),
  };
}

// ---------------------------------------------------------------------------
// Consultants and categories
// ---------------------------------------------------------------------------

export async function listConsultantsForAdmin(query: { status?: string; page: number; pageSize: number }) {
  const where: Prisma.AdmConsultantWhereInput = query.status ? { status: query.status as AdmConsultantStatus } : {};
  const [total, rows] = await Promise.all([
    prisma.admConsultant.count({ where }),
    prisma.admConsultant.findMany({
      where,
      orderBy: [{ status: 'asc' }, { createdAt: 'desc' }],
      ...paginate(query.page, query.pageSize),
      include: {
        user: { select: { id: true, name: true, email: true } },
        categories: { include: { category: { select: { id: true, name: true } } } },
        _count: { select: { bookings: true, reviews: true } },
      },
    }),
  ]);
  return { total, items: rows.map((row) => ({ ...row, ratingAvg: toNumber(row.ratingAvg), categories: row.categories.map((entry) => entry.category) })) };
}

export const consultantDecisionSchema = z.object({
  status: z.enum(['APPROVED', 'REJECTED', 'SUSPENDED']),
  note: optionalText(1000),
  experienceVerified: z.boolean().optional(),
});

export async function decideConsultant(id: string, input: z.infer<typeof consultantDecisionSchema>) {
  const consultant = await prisma.admConsultant.findUnique({ where: { id }, include: { user: { select: { id: true, role: true } } } });
  if (!consultant) throw new AppError(404, 'Consultant not found');
  if (input.status === 'REJECTED' && !input.note) throw new AppError(400, 'Tell the applicant why, so they can fix it.');
  const updated = await prisma.admConsultant.update({
    where: { id },
    data: {
      status: input.status,
      statusNote: input.note ?? null,
      ...(input.status === 'APPROVED' && !consultant.approvedAt ? { approvedAt: new Date() } : {}),
      ...(input.experienceVerified !== undefined ? { experienceVerified: input.experienceVerified } : {}),
    },
  });
  // Suspending takes the consultant's free slots off sale; booked sessions stay for the team to handle.
  if (input.status === 'SUSPENDED') {
    await prisma.admSlot.updateMany({ where: { consultantId: id, status: 'OPEN' }, data: { status: 'BLOCKED' } });
  }
  const messages = {
    APPROVED: { title: 'You are now a DoLearnn consultant', body: 'Your consultant profile was approved. Add your available times so learners can book you.' },
    REJECTED: { title: 'Consultant application needs changes', body: `Your consultant application was not approved yet: ${input.note}. Update your profile and it will be reviewed again.` },
    SUSPENDED: { title: 'Consultant profile suspended', body: `Your consultant profile was suspended${input.note ? `: ${input.note}` : ''}. Contact the admissions team for help.` },
  } as const;
  await createNotification({ userId: consultant.user.id, role: consultant.user.role, ...messages[input.status], link: '/admissions/consultant' }).catch(() => undefined);
  return updated;
}

export const categorySchema = z.object({
  slug: z.string().trim().regex(/^[a-z0-9-]{3,60}$/),
  name: z.string().trim().min(3).max(80),
  description: optionalText(400),
  sortOrder: z.number().int().min(0).max(1000).default(0),
  active: z.boolean().default(true),
});

export function listAllCategories() {
  return prisma.admConsultCategory.findMany({ orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }], include: { _count: { select: { consultants: true, bookings: true } } } });
}

export async function upsertCategory(id: string | null, input: z.infer<typeof categorySchema>) {
  try {
    return id
      ? await prisma.admConsultCategory.update({ where: { id }, data: { ...input, description: input.description ?? null } })
      : await prisma.admConsultCategory.create({ data: { ...input, description: input.description ?? null } });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') throw new AppError(409, 'A category with that web address already exists.');
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Bookings
// ---------------------------------------------------------------------------

export async function listBookingsForAdmin(query: { status?: string; paymentStatus?: string; q?: string; page: number; pageSize: number }) {
  const where: Prisma.AdmBookingWhereInput = {
    ...(query.status ? { status: query.status as AdmBookingStatus } : {}),
    ...(query.paymentStatus ? { paymentStatus: query.paymentStatus as AdmPaymentStatus } : {}),
    ...(query.q
      ? {
          OR: [
            { reference: { contains: query.q, mode: 'insensitive' } },
            { user: { name: { contains: query.q, mode: 'insensitive' } } },
            { consultant: { displayName: { contains: query.q, mode: 'insensitive' } } },
          ],
        }
      : {}),
  };
  const [total, rows] = await Promise.all([
    prisma.admBooking.count({ where }),
    prisma.admBooking.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      ...paginate(query.page, query.pageSize),
      include: {
        user: { select: { id: true, name: true, email: true } },
        consultant: { select: { id: true, displayName: true } },
        category: { select: { name: true } },
        payments: { orderBy: { createdAt: 'desc' } },
        review: true,
      },
    }),
  ]);
  return { total, items: rows };
}

// ---------------------------------------------------------------------------
// Learners (every view is audited by the route)
// ---------------------------------------------------------------------------

export async function listStudents(query: { q?: string; page: number; pageSize: number }) {
  const where: Prisma.AdmProfileWhereInput = query.q
    ? { user: { OR: [{ name: { contains: query.q, mode: 'insensitive' } }, { email: { contains: query.q, mode: 'insensitive' } }] } }
    : {};
  const [total, rows] = await Promise.all([
    prisma.admProfile.count({ where }),
    prisma.admProfile.findMany({
      where,
      orderBy: { updatedAt: 'desc' },
      ...paginate(query.page, query.pageSize),
      select: {
        id: true,
        updatedAt: true,
        stateOfOrigin: true,
        user: { select: { id: true, name: true, email: true } },
        _count: { select: { utme: true, sittings: true, postUtme: true } },
      },
    }),
  ]);
  return { total, items: rows };
}

export async function getStudent(userId: string) {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      id: true,
      name: true,
      email: true,
      createdAt: true,
      admProfile: {
        include: {
          utme: { include: { scores: true } },
          sittings: { include: { grades: true } },
          postUtme: { include: { institution: { select: { name: true } }, session: { select: { name: true } } } },
        },
      },
      admEligibility: {
        orderBy: { createdAt: 'desc' },
        take: 20,
        select: { id: true, outcome: true, createdAt: true, offering: { select: { institution: { select: { name: true } }, course: { select: { name: true } } } } },
      },
      admBookings: { orderBy: { createdAt: 'desc' }, take: 20, select: { id: true, reference: true, status: true, paymentStatus: true, startsAt: true, price: true } },
      admTickets: { orderBy: { createdAt: 'desc' }, take: 20 },
    },
  });
  if (!user) throw new AppError(404, 'Learner not found');
  return user;
}

// ---------------------------------------------------------------------------
// Staff roles
// ---------------------------------------------------------------------------

export const staffSchema = z.object({
  email: z.string().trim().toLowerCase().email(),
  role: z.enum(['SUPER_ADMIN', 'DATA_MANAGER', 'SUPPORT_AGENT']),
});

export async function listStaff() {
  const [staff, admins] = await Promise.all([
    prisma.admStaff.findMany({ include: { user: { select: { id: true, name: true, email: true, role: true } } }, orderBy: { createdAt: 'asc' } }),
    prisma.user.findMany({ where: { role: Role.ADMIN, status: 'ACTIVE' }, select: { id: true, name: true, email: true } }),
  ]);
  return {
    // Platform admins are always admissions super administrators.
    platformAdmins: admins,
    staff: staff.map((entry) => ({ userId: entry.userId, role: entry.role, createdAt: entry.createdAt, user: entry.user })),
  };
}

export async function grantStaff(byUserId: string, input: z.infer<typeof staffSchema>) {
  const user = await prisma.user.findUnique({ where: { email: input.email }, select: { id: true, role: true, name: true } });
  if (!user) throw new AppError(404, 'No DoLearnn account uses that email. Ask them to sign up first.');
  if (user.role === Role.ADMIN) throw new AppError(409, 'Platform admins already have full admissions access.');
  const staff = await prisma.admStaff.upsert({
    where: { userId: user.id },
    create: { userId: user.id, role: input.role as AdmStaffRole, grantedById: byUserId },
    update: { role: input.role as AdmStaffRole, grantedById: byUserId },
  });
  await createNotification({
    userId: user.id,
    role: user.role,
    title: 'Admissions console access',
    body: `You now have ${input.role.replace('_', ' ').toLowerCase()} access to the DoLearnn Admissions console.`,
    link: '/admissions/manage',
  }).catch(() => undefined);
  return staff;
}

export async function revokeStaff(userId: string) {
  await prisma.admStaff.deleteMany({ where: { userId } });
  return { revoked: true };
}

// ---------------------------------------------------------------------------
// Support tickets
// ---------------------------------------------------------------------------

export const ticketSchema = z.object({
  kind: z.enum(['SUPPORT', 'DATA_ISSUE', 'BOOKING_DISPUTE']),
  subject: z.string().trim().min(4).max(160),
  body: z.string().trim().min(10).max(4000),
  entityType: z.enum(['INSTITUTION', 'OFFERING', 'REQUIREMENT', 'CUTOFF', 'FORMULA', 'BOOKING']).nullable().optional(),
  entityId: z.string().max(40).nullable().optional(),
});

export async function createTicket(userId: string, input: z.infer<typeof ticketSchema>) {
  if (input.kind === 'BOOKING_DISPUTE') {
    const booking = input.entityId ? await prisma.admBooking.findFirst({ where: { id: input.entityId, userId }, select: { id: true } }) : null;
    if (!booking) throw new AppError(400, 'Choose the consultation this is about.');
  }
  const open = await prisma.admTicket.count({ where: { userId, status: { in: [AdmTicketStatus.OPEN, AdmTicketStatus.IN_PROGRESS] } } });
  if (open >= 10) throw new AppError(429, 'You have several open requests. We will reply to those first.');
  const ticket = await prisma.admTicket.create({
    data: { userId, kind: input.kind, subject: input.subject, body: input.body, entityType: input.entityType ?? (input.kind === 'BOOKING_DISPUTE' ? 'BOOKING' : null), entityId: input.entityId ?? null },
  });
  await raiseAdminAlert({
    kind: input.kind === 'BOOKING_DISPUTE' ? 'DISPUTE' : 'ADMISSIONS_REQUEST',
    key: `ticket:${ticket.id}`,
    title: input.kind === 'BOOKING_DISPUTE' ? `Consultation dispute: ${input.subject}` : input.subject,
    body: input.body.slice(0, 300),
    link: '/admissions/manage/tickets',
  }).catch(() => undefined);
  return ticket;
}

export function listMyTickets(userId: string) {
  return prisma.admTicket.findMany({ where: { userId }, orderBy: { createdAt: 'desc' }, take: 50 });
}

export async function listTickets(query: { status?: string; kind?: string; page: number; pageSize: number }) {
  const where: Prisma.AdmTicketWhereInput = {
    ...(query.status ? { status: query.status as AdmTicketStatus } : {}),
    ...(query.kind ? { kind: query.kind as never } : {}),
  };
  const [total, items] = await Promise.all([
    prisma.admTicket.count({ where }),
    prisma.admTicket.findMany({ where, orderBy: [{ status: 'asc' }, { createdAt: 'desc' }], ...paginate(query.page, query.pageSize), include: { user: { select: { id: true, name: true, email: true } } } }),
  ]);
  return { total, items };
}

export const ticketUpdateSchema = z.object({
  status: z.enum(['OPEN', 'IN_PROGRESS', 'RESOLVED', 'CLOSED']),
  resolution: optionalText(4000),
  assignToMe: z.boolean().optional(),
});

export async function updateTicket(byUserId: string, id: string, input: z.infer<typeof ticketUpdateSchema>) {
  const ticket = await prisma.admTicket.findUnique({ where: { id }, include: { user: { select: { id: true, role: true } } } });
  if (!ticket) throw new AppError(404, 'Request not found');
  if ((input.status === 'RESOLVED' || input.status === 'CLOSED') && !input.resolution && !ticket.resolution) {
    throw new AppError(400, 'Write a short reply to the learner before resolving.');
  }
  const updated = await prisma.admTicket.update({
    where: { id },
    data: { status: input.status, resolution: input.resolution ?? ticket.resolution, ...(input.assignToMe ? { assignedToId: byUserId } : {}) },
  });
  if (input.resolution && input.resolution !== ticket.resolution) {
    await createNotification({
      userId: ticket.user.id,
      role: ticket.user.role,
      title: `Reply: ${ticket.subject}`,
      body: input.resolution,
      link: '/admissions/dashboard/support',
    }).catch(() => undefined);
  }
  return updated;
}

// ---------------------------------------------------------------------------
// Reviews and audit
// ---------------------------------------------------------------------------

export async function listReviews(query: { page: number; pageSize: number }) {
  const [total, items] = await Promise.all([
    prisma.admReview.count(),
    prisma.admReview.findMany({
      orderBy: { createdAt: 'desc' },
      ...paginate(query.page, query.pageSize),
      include: { user: { select: { name: true } }, consultant: { select: { displayName: true } } },
    }),
  ]);
  return { total, items };
}

export async function setReviewHidden(id: string, hidden: boolean) {
  const review = await prisma.admReview.update({ where: { id }, data: { hidden } });
  await refreshRating(prisma, review.consultantId);
  return review;
}

export async function listAudit(query: { action?: string; page: number; pageSize: number }) {
  const where: Prisma.AuditLogWhereInput = { category: AuditCategory.ADMISSIONS, ...(query.action ? { action: query.action } : {}) };
  const [total, items] = await Promise.all([
    prisma.auditLog.count({ where }),
    prisma.auditLog.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      ...paginate(query.page, query.pageSize),
      select: { id: true, action: true, entityType: true, entityId: true, summary: true, createdAt: true, outcome: true, actor: { select: { name: true, email: true } } },
    }),
  ]);
  return { total, items };
}
