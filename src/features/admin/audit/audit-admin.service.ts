import { Prisma, Role } from '@prisma/client';
import { prisma } from '../../../lib/prisma';
import { KNOWN_ACTIONS } from '../../audit/activity-catalog';
import { AuditAction, AuditCategory } from '../../audit/audit.service';
import { hideEmails, hideEmailsIn } from './activity-words';
import type { ListAuditLogsQueryInput } from './audit-admin.schemas';

const HOUR_MS = 60 * 60 * 1000;

const ALL_ACTIONS = Array.from(
  new Set([...KNOWN_ACTIONS, ...Object.values(AuditAction), 'API_REQUEST']),
).sort();

const actorSelect = { id: true, name: true, email: true, role: true } as const;

/**
 * The raw feed. Email and IP addresses only leave the server for a super admin.
 * The counts cover the same dates, person and page-view choice as the list, so a tile
 * and the rows under it agree. Without dates they cover the last 24 hours.
 */
export async function listAuditLogs(input: ListAuditLogsQueryInput, showContact: boolean) {
  const search = input.search?.trim();
  const from = input.from ?? (input.lastHours ? new Date(Date.now() - input.lastHours * HOUR_MS) : undefined);
  const createdAt: Prisma.DateTimeFilter = {};
  if (from) createdAt.gte = from;
  if (input.to) createdAt.lte = input.to;

  const and: Prisma.AuditLogWhereInput[] = [];
  if (input.hidePageViews) and.push({ action: { not: AuditAction.PAGE_VIEWED } });
  if (search && !showContact && search.includes('@')) {
    // Finding a row by email would say whose it is.
    and.push({ actor: { name: { contains: search, mode: 'insensitive' } } });
  } else if (search) {
    and.push({
      OR: [
        { summary: { contains: search, mode: 'insensitive' } },
        { action: { contains: search.replace(/\s+/g, '_'), mode: 'insensitive' } },
        { actor: { name: { contains: search, mode: 'insensitive' } } },
        { entityId: { contains: search, mode: 'insensitive' } },
        ...(showContact
          ? [{ actor: { email: { contains: search, mode: 'insensitive' as const } } }, { ipAddress: { contains: search } }]
          : []),
      ],
    });
  }

  const where: Prisma.AuditLogWhereInput = {
    ...(input.category ? { category: input.category } : {}),
    ...(input.action ? { action: input.action } : {}),
    ...(input.entityType ? { entityType: input.entityType } : {}),
    ...(input.actorRole ? { actorRole: input.actorRole } : {}),
    ...(input.actorUserId ? { actorUserId: input.actorUserId } : {}),
    ...(input.outcome ? { outcome: input.outcome } : {}),
    ...(from || input.to ? { createdAt } : {}),
    ...(and.length ? { AND: and } : {}),
  };

  const counted: Prisma.AuditLogWhereInput = {
    createdAt: from || input.to ? createdAt : { gte: new Date(Date.now() - 24 * HOUR_MS) },
    ...(input.hidePageViews ? { action: { not: AuditAction.PAGE_VIEWED } } : {}),
    ...(input.actorUserId ? { actorUserId: input.actorUserId } : {}),
  };
  const skip = (input.page - 1) * input.pageSize;

  const [logs, total, events, failed, people, categories, actor] =
    await Promise.all([
      prisma.auditLog.findMany({
        where,
        include: {
          actor: { select: actorSelect },
          student: { select: { id: true, fullName: true } },
          teacher: { select: { id: true, user: { select: { name: true } } } },
        },
        orderBy: { createdAt: 'desc' },
        skip,
        take: input.pageSize,
      }),
      prisma.auditLog.count({ where }),
      prisma.auditLog.count({ where: counted }),
      prisma.auditLog.count({ where: { ...counted, outcome: 'FAILED' } }),
      prisma.auditLog.groupBy({
        by: ['actorUserId'],
        where: { ...counted, actorUserId: input.actorUserId ?? { not: null } },
      }),
      prisma.auditLog.groupBy({
        by: ['category'],
        where: counted,
        _count: { _all: true },
      }),
      input.actorUserId
        ? prisma.user.findUnique({
            where: { id: input.actorUserId },
            select: { ...actorSelect, createdAt: true, status: true },
          })
        : Promise.resolve(null),
    ]);

  return {
    showContact,
    logs: showContact
      ? logs
      : logs.map((log) => ({
          ...log,
          ipAddress: null,
          summary: hideEmails(log.summary),
          entityId: hideEmails(log.entityId),
          metadata: hideEmailsIn(log.metadata),
          actor: log.actor && { ...log.actor, email: null },
        })),
    pagination: {
      page: input.page,
      pageSize: input.pageSize,
      total,
      totalPages: Math.max(1, Math.ceil(total / input.pageSize)),
    },
    stats: {
      events,
      failed,
      people: people.length,
      categories: Object.fromEntries(
        categories.map((row) => [row.category, row._count._all]),
      ),
    },
    actor: actor && (showContact ? actor : { ...actor, email: null }),
    filters: {
      categories: Object.values(AuditCategory),
      actions: ALL_ACTIONS,
      roles: Object.values(Role),
    },
  };
}
