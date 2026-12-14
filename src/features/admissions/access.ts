import type { NextFunction, Request, Response } from 'express';
import { AdmConsultantStatus, AdmStaffRole, Role } from '@prisma/client';
import { AppError } from '../../lib/http';
import { prisma } from '../../lib/prisma';
import { AuditCategory, createAuditLog } from '../audit/audit.service';
import { clientIp } from '../../lib/client-ip';
import { userAgent } from '../../middleware/activity-log';

/*
 * Who may do what in DoLearnn Admissions. Platform admins (Role.ADMIN) are
 * always super administrators; other accounts get a role through AdmStaff.
 * Consultants are any account with an approved AdmConsultant profile.
 */

export const PERMISSIONS = {
  'data.read': [AdmStaffRole.SUPER_ADMIN, AdmStaffRole.DATA_MANAGER, AdmStaffRole.SUPPORT_AGENT],
  'data.write': [AdmStaffRole.SUPER_ADMIN, AdmStaffRole.DATA_MANAGER],
  'data.verify': [AdmStaffRole.SUPER_ADMIN, AdmStaffRole.DATA_MANAGER],
  'data.delete': [AdmStaffRole.SUPER_ADMIN],
  'consultants.manage': [AdmStaffRole.SUPER_ADMIN, AdmStaffRole.SUPPORT_AGENT],
  'bookings.manage': [AdmStaffRole.SUPER_ADMIN, AdmStaffRole.SUPPORT_AGENT],
  'payments.refund': [AdmStaffRole.SUPER_ADMIN, AdmStaffRole.SUPPORT_AGENT],
  'students.read': [AdmStaffRole.SUPER_ADMIN, AdmStaffRole.SUPPORT_AGENT],
  'tickets.manage': [AdmStaffRole.SUPER_ADMIN, AdmStaffRole.SUPPORT_AGENT, AdmStaffRole.DATA_MANAGER],
  'analytics.read': [AdmStaffRole.SUPER_ADMIN, AdmStaffRole.DATA_MANAGER, AdmStaffRole.SUPPORT_AGENT],
  'settings.manage': [AdmStaffRole.SUPER_ADMIN],
  'staff.manage': [AdmStaffRole.SUPER_ADMIN],
  'audit.read': [AdmStaffRole.SUPER_ADMIN],
} as const satisfies Record<string, readonly AdmStaffRole[]>;

export type Permission = keyof typeof PERMISSIONS;

export async function staffRoleOf(user: { id: string; role: Role }): Promise<AdmStaffRole | null> {
  if (user.role === Role.ADMIN) return AdmStaffRole.SUPER_ADMIN;
  const staff = await prisma.admStaff.findUnique({ where: { userId: user.id }, select: { role: true } });
  return staff?.role ?? null;
}

export function permissionsFor(role: AdmStaffRole | null): Permission[] {
  if (!role) return [];
  return (Object.keys(PERMISSIONS) as Permission[]).filter((permission) =>
    (PERMISSIONS[permission] as readonly AdmStaffRole[]).includes(role),
  );
}

/** What the signed-in account can reach in the admissions product. */
export async function getCapabilities(user: { id: string; role: Role }) {
  const [staffRole, consultant] = await Promise.all([
    staffRoleOf(user),
    prisma.admConsultant.findUnique({ where: { userId: user.id }, select: { id: true, status: true } }),
  ]);
  return {
    staffRole,
    permissions: permissionsFor(staffRole),
    consultant: consultant ? { id: consultant.id, status: consultant.status } : null,
  };
}

declare global {
  namespace Express {
    interface Request {
      admStaffRole?: AdmStaffRole;
    }
  }
}

export function requirePermission(permission: Permission) {
  return (req: Request, _res: Response, next: NextFunction) => {
    if (!req.user) return next(new AppError(401, 'Authentication required'));
    staffRoleOf(req.user)
      .then((role) => {
        if (!role || !(PERMISSIONS[permission] as readonly AdmStaffRole[]).includes(role)) {
          return next(new AppError(403, 'You do not have permission to do this'));
        }
        req.admStaffRole = role;
        return next();
      })
      .catch(next);
  };
}

/** For the consultant workspace: an approved (or pending, for set-up) consultant profile. */
export async function requireConsultant(userId: string, options: { approved?: boolean } = {}) {
  const consultant = await prisma.admConsultant.findUnique({ where: { userId } });
  if (!consultant) throw new AppError(404, 'You do not have a consultant profile yet.');
  if (options.approved && consultant.status !== AdmConsultantStatus.APPROVED) {
    throw new AppError(403, 'Your consultant profile is not approved yet.');
  }
  if (consultant.status === AdmConsultantStatus.SUSPENDED) {
    throw new AppError(403, 'Your consultant profile is suspended. Contact the admissions team.');
  }
  return consultant;
}

/** Records an admissions staff action in the platform audit log. */
export function auditAdmissions(
  req: Request,
  entry: { action: string; entityType: string; entityId: string; summary: string; metadata?: Record<string, unknown> },
) {
  if (!req.user) return Promise.resolve();
  return createAuditLog({
    actor: { id: req.user.id, role: req.user.role, email: req.user.email },
    action: entry.action,
    entityType: entry.entityType,
    entityId: entry.entityId,
    summary: entry.summary,
    category: AuditCategory.ADMISSIONS,
    metadata: entry.metadata as never,
    ipAddress: clientIp(req),
    userAgent: userAgent(req),
  })
    .then(() => undefined)
    .catch((error) => console.warn('[admissions] audit log failed', error instanceof Error ? error.message : error));
}
