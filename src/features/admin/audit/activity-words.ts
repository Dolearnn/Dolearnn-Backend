import type { Prisma } from '@prisma/client';
import { matchActivityRoute } from '../../audit/activity-catalog';
import { AuditAction } from '../../audit/audit.service';
import { eventAction, ProductEvent } from '../../metrics/events';

/* How a row of the Activity log reads on the Students and Problems tabs. */

const EMAIL = /[^\s@,:;()<>"'/]+@[^\s@,:;()<>"'/]+\.[a-z]{2,}/gi;

/** Summaries, ids and paths can hold an email address typed by a learner. */
export function hideEmails(text: string) {
  return text.replace(EMAIL, '[email hidden]');
}

/** The same for a log row's metadata, whatever its shape. */
export function hideEmailsIn(value: Prisma.JsonValue): Prisma.JsonValue {
  return value === null ? null : (JSON.parse(hideEmails(JSON.stringify(value))) as Prisma.JsonValue);
}

export type LoggedRow = {
  action: string;
  outcome: string;
  summary: string;
  metadata: Prisma.JsonValue;
};

/** Written under the learner's name but done by the platform: a message sent to them. */
export const SENT_TO_LEARNER = eventAction(ProductEvent.MESSAGE_SENT);

/** Rows that say nothing on their own: page views and requests without a name. */
export const NOT_AN_ACTION = [AuditAction.PAGE_VIEWED as string, 'API_REQUEST', SENT_TO_LEARNER];

function field(metadata: Prisma.JsonValue, key: string) {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return undefined;
  return metadata[key] ?? undefined;
}

export function statusOf(row: Pick<LoggedRow, 'metadata'>) {
  return Number(field(row.metadata, 'status')) || 0;
}

/** The request behind a row. Rows from before a route was named are matched by its path. */
export function requestOf(row: Pick<LoggedRow, 'action' | 'metadata'>) {
  const method = field(row.metadata, 'method');
  const path = field(row.metadata, 'path');
  const route = typeof method === 'string' && typeof path === 'string' ? matchActivityRoute(method, path)?.route : undefined;
  if (route) return { action: route.action, verb: route.verb, title: route.title };
  return { action: row.action === 'API_REQUEST' ? `${String(method)} ${String(path)}` : row.action, verb: undefined, title: undefined };
}

/** "Could not sign in", and why, in the words the person saw. */
export function failureWords(row: LoggedRow) {
  const { verb } = requestOf(row);
  const error = field(row.metadata, 'error');
  return {
    title: verb ? `Could not ${verb}` : 'Something they did failed',
    reason: typeof error === 'string' && error ? hideEmails(error) : null,
  };
}

/** One row in words. */
export function actionWords(row: LoggedRow) {
  if (row.outcome === 'FAILED') return failureWords(row).title;
  // Its detail is the email address and the role.
  if (row.action === 'ACCOUNT_REGISTERED') return 'Created an account';
  return hideEmails(row.summary);
}
