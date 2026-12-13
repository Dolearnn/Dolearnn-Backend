import { env } from '../config/env';

/*
 * Super admins see a person's email and IP address in the Activity log; other
 * admins see the name and device only. The list is SUPER_ADMIN_EMAILS
 * (comma-separated) on the server. Empty means nobody sees them.
 */
const superAdmins = new Set(
  (env.SUPER_ADMIN_EMAILS ?? '')
    .split(',')
    .map((email) => email.trim().toLowerCase())
    .filter(Boolean),
);

export function isSuperAdmin(user: { email: string; role: string } | undefined) {
  return user?.role === 'ADMIN' && superAdmins.has(user.email.toLowerCase());
}
