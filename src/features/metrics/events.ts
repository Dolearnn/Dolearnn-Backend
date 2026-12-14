import type { Prisma, Role } from '@prisma/client';
import { currentRequest, deviceOf } from '../../lib/request-context';
import { AuditCategory, recordActivity } from '../audit/audit.service';

/*
 * Product events: the moments the growth plan measures, written to the
 * Activity log like everything else (no separate store). Each is written once
 * per action, by the service that does the action, with the learner, the time
 * and the device. The action column holds the upper-case name (FREE_LIMIT_HIT)
 * and metadata.event the lower-case one (free_limit_hit), so the log can be
 * filtered either way.
 */
export const ProductEvent = {
  FREE_LIMIT_HIT: 'free_limit_hit',
  UPGRADE_VIEWED: 'upgrade_viewed',
  UPGRADE_CLICKED: 'upgrade_clicked',
  CHECKOUT_STARTED: 'checkout_started',
  PAYMENT_SUCCEEDED: 'payment_succeeded',
  CLASS_JOINED: 'class_joined',
  SELF_CHECK_DONE: 'self_check_done',
  SHARE_SENT: 'share_sent',
  MESSAGE_SENT: 'message_sent',
  MESSAGE_ACTED: 'message_acted',
} as const;
export type ProductEvent = (typeof ProductEvent)[keyof typeof ProductEvent];

const CATEGORY: Record<ProductEvent, AuditCategory> = {
  free_limit_hit: AuditCategory.PRACTICE,
  upgrade_viewed: AuditCategory.PAYMENTS,
  upgrade_clicked: AuditCategory.PAYMENTS,
  checkout_started: AuditCategory.PAYMENTS,
  payment_succeeded: AuditCategory.PAYMENTS,
  class_joined: AuditCategory.TUTORING,
  self_check_done: AuditCategory.PRACTICE,
  share_sent: AuditCategory.PUBLIC,
  message_sent: AuditCategory.NOTIFICATIONS,
  message_acted: AuditCategory.NOTIFICATIONS,
};

export function eventAction(event: ProductEvent) {
  return event.toUpperCase();
}

export type TrackEventInput = {
  user: { id: string; role: Role };
  event: ProductEvent;
  /** What the event is about (a purchase, a class, a notification). Defaults to the learner. */
  entityType?: string;
  entityId?: string;
  summary: string;
  metadata?: Record<string, Prisma.InputJsonValue | null>;
  /** Use when the event is not made by the learner's own request (a payment webhook). */
  userAgent?: string | null;
  ipAddress?: string | null;
};

export function trackEvent(input: TrackEventInput) {
  const request = currentRequest();
  const userAgent = input.userAgent !== undefined ? input.userAgent : request.userAgent;
  recordActivity({
    actor: input.user,
    action: eventAction(input.event),
    entityType: input.entityType ?? 'USER',
    entityId: input.entityId ?? input.user.id,
    category: CATEGORY[input.event],
    summary: input.summary,
    metadata: { event: input.event, device: deviceOf(userAgent), ...(input.metadata ?? {}) },
    ipAddress: input.ipAddress !== undefined ? input.ipAddress : request.ipAddress,
    userAgent,
  });
}

/**
 * One automatic or admin message to one learner (a reminder, a missed-class
 * note). Logged per learner so "who was messaged, and did they act" can be
 * answered; kind says which message it was.
 */
export function messageSent(input: {
  user: { id: string; role: Role };
  kind: string;
  title: string;
  channels: Array<'in_app' | 'email' | 'whatsapp'>;
  link?: string | null;
}) {
  trackEvent({
    user: input.user,
    event: ProductEvent.MESSAGE_SENT,
    summary: `Was sent “${input.title}” (${input.channels.join(' and ').replace('in_app', 'in-app')})`,
    metadata: { kind: input.kind, title: input.title, channels: input.channels, link: input.link ?? null },
    // Sent by the platform, not from the learner's device.
    userAgent: null,
    ipAddress: null,
  });
}
