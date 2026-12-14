import { AuditCategory as C } from './audit.service';

/*
 * Every action a user can take through the API, in plain words, for the admin
 * activity log. The activity-log middleware matches each finished request
 * against this list. A request that matches nothing is still logged (as OTHER)
 * when a signed-in user made it, so new endpoints never go unrecorded; add them
 * here to give them a proper name.
 *
 * Privacy: describers may only read the specific fields they name. Never copy
 * whole request bodies, passwords, tokens or bank details into the log.
 */

/* eslint-disable @typescript-eslint/no-explicit-any */
export interface ActivityContext {
  params: Record<string, string>;
  /** The parsed request body. Read named fields only. */
  body: any;
  /** The JSON the endpoint sent back (successful requests only). */
  response: any;
}

export interface ActivityRoute {
  method: 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  /** Full path under /api, with :params. */
  path: string;
  action: string;
  category: string;
  entityType: string;
  /** Past tense, used for successful requests: "Signed in". */
  title: string;
  /** Infinitive, used for failed ones: "Tried to sign in". */
  verb: string;
  /** Extra detail appended to the title when the request succeeded. */
  detail?: (ctx: ActivityContext) => string | undefined | null | false;
  /** Which id the entry is about; defaults to the first route param, then the actor. */
  entity?: (ctx: ActivityContext) => string | undefined | null;
  /** A service already writes a richer entry on success; log failures only. */
  explicit?: boolean;
  /** Also log visitors who are not signed in. */
  guests?: boolean;
  /** Identify the account from the email in the request body (sign-in, password reset). */
  actorFromEmail?: boolean;
}

function str(value: unknown, max = 80) {
  if (typeof value !== 'string' && typeof value !== 'number') return undefined;
  const text = String(value).trim();
  if (!text) return undefined;
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function words(value: unknown) {
  const text = str(value);
  return text ? text.toLowerCase().replace(/_/g, ' ') : undefined;
}

function join(...parts: Array<string | undefined | null | false>) {
  const kept = parts.filter(Boolean);
  return kept.length ? kept.join(', ') : undefined;
}

function attemptDetail(response: any) {
  const attempt = response?.attempt;
  const result = response?.result;
  return join(
    str(attempt?.subject?.name),
    words(attempt?.mode),
    result
      ? `scored ${result.scorePercent ?? 0}% (${result.correctCount ?? 0}/${result.totalQuestions ?? attempt?.totalQuestions ?? '?'})`
      : attempt?.totalQuestions
        ? `${attempt.totalQuestions} questions`
        : undefined,
    result?.timedOut ? 'timed out' : undefined,
  );
}

function battleCode(ctx: ActivityContext) {
  return (
    str(ctx.params.code) ??
    str(ctx.response?.code) ??
    str(ctx.response?.battle?.code) ??
    str(ctx.response?.challenge?.code)
  );
}

const r = (
  method: ActivityRoute['method'],
  path: string,
  action: string,
  category: string,
  entityType: string,
  title: string,
  verb: string,
  options: Partial<ActivityRoute> = {},
): ActivityRoute => ({ method, path, action, category, entityType, title, verb, ...options });

export const ACTIVITY_ROUTES: ActivityRoute[] = [
  // ---- Sign-in and account ----
  r('POST', '/auth/register', 'ACCOUNT_REGISTERED', C.AUTH, 'USER', 'Created an account', 'create an account', {
    guests: true,
    actorFromEmail: true,
    detail: ({ response }) => join(str(response?.user?.email), words(response?.user?.role)),
    entity: ({ response, body }) => str(response?.user?.id) ?? str(body?.email),
  }),
  r('POST', '/auth/login', 'SIGNED_IN', C.AUTH, 'USER', 'Signed in with email and password', 'sign in', {
    guests: true,
    actorFromEmail: true,
    entity: ({ response, body }) => str(response?.user?.id) ?? str(body?.email),
  }),
  r('POST', '/auth/google', 'SIGNED_IN_GOOGLE', C.AUTH, 'USER', 'Signed in with Google', 'sign in with Google', {
    guests: true,
    entity: ({ response }) => str(response?.user?.id) ?? 'google',
  }),
  r('POST', '/auth/logout', 'SIGNED_OUT', C.AUTH, 'USER', 'Signed out', 'sign out'),
  r('POST', '/auth/change-password', 'PASSWORD_CHANGED', C.AUTH, 'USER', 'Changed their password', 'change their password'),
  r('POST', '/auth/forgot-password', 'PASSWORD_RESET_REQUESTED', C.AUTH, 'USER', 'Asked for a password reset email', 'ask for a password reset', {
    guests: true,
    actorFromEmail: true,
    entity: ({ body }) => str(body?.email),
  }),
  r('POST', '/admin/accounts/:userId/reset-link', 'RESET_LINK_SENT', C.AUTH, 'USER', 'Sent a learner a password reset link', 'send a learner a reset link', {
    detail: ({ response }) => join(str(response?.name), response?.emailed ? 'by email' : 'email failed', response?.whatsappUrl ? 'WhatsApp message ready' : undefined),
  }),
  r('PUT', '/admin/accounts/:userId/email', 'EMAIL_CORRECTED', C.ADMIN, 'USER', "Corrected a learner's email", "correct a learner's email", { explicit: true }),
  r('POST', '/admin/accounts/merge', 'ACCOUNTS_MERGED', C.ADMIN, 'USER', 'Merged two accounts', 'merge two accounts', {
    explicit: true,
    entity: ({ body }) => str(body?.keepId),
  }),
  r('POST', '/auth/reset-password', 'PASSWORD_RESET', C.AUTH, 'USER', 'Reset their password from the email link', 'reset their password', {
    guests: true,
    entity: ({ response }) => str(response?.user?.id) ?? 'reset-link',
  }),

  r('PUT', '/student/onboarding', 'ONBOARDING_SAVED', C.ACCOUNT, 'USER', 'Completed onboarding', 'save onboarding', {
    detail: ({ body }) =>
      join(
        words(body?.stage),
        Array.isArray(body?.externalExams)
          ? `exams: ${body.externalExams.slice(0, 5).map((e: unknown) => str(e, 30)).join(', ')}`
          : undefined,
        Array.isArray(body?.subjectIds) ? `${body.subjectIds.length} subjects` : undefined,
      ),
  }),
  r('PUT', '/student/reminders', 'REMINDERS_UPDATED', C.ACCOUNT, 'USER', 'Changed reminder settings', 'change reminder settings', {
    detail: ({ body }) => (typeof body?.enabled === 'boolean' ? (body.enabled ? 'turned on' : 'turned off') : undefined),
  }),
  r('PUT', '/student/week/goal', 'WEEKLY_GOAL_SET', C.PRACTICE, 'USER', 'Set their weekly goal', 'set their weekly goal', {
    detail: ({ response }) =>
      join(`practice days ${response?.goal?.practiceDays}`, `classes ${response?.goal?.classes}`, `retakes ${response?.goal?.retakes}`),
  }),
  r('POST', '/student/week/self-check', 'SELF_CHECK_DONE', C.PRACTICE, 'USER', 'Did the Sunday self-check', 'do the Sunday self-check', { explicit: true }),
  r('PUT', '/student/week/parent-report', 'PARENT_REPORT_CHANGED', C.PRACTICE, 'USER', 'Changed who gets their Sunday report', 'change who gets their Sunday report', {
    detail: ({ response }) => (response?.parent?.on ? 'on' : 'off'),
  }),
  r('PUT', '/student/guest-baseline', 'GUEST_BASELINE_SAVED', C.PRACTICE, 'USER', 'Saved the practice test they took before signing up', 'save their guest test', {
    detail: ({ body }) => (typeof body?.guestBaseline?.score === 'number' ? `scored ${body.guestBaseline.score}%` : undefined),
  }),

  // ---- Practice ----
  // Plans and payments. Checkout and class joins write their own product event
  // (src/features/metrics/events.ts); only failures come from here.
  r('PUT', '/admin/metrics/test-accounts', 'TEST_ACCOUNT_CHANGED', C.ADMIN, 'USER', 'Changed a test account', 'change a test account', { explicit: true }),
  r('PUT', '/admin/ai-spend/limit', 'AI_LIMIT_CHANGED', C.ADMIN, 'AI_SETTINGS', 'Changed the monthly AI spending limit', 'change the AI spending limit', {
    detail: ({ body }) => (typeof body?.monthlyLimitUsd === 'number' ? `to $${body.monthlyLimitUsd}` : undefined),
  }),
  r('POST', '/admin/site-health/test-alert', 'TEST_ALERT_SENT', C.ADMIN, 'SITE', 'Sent a test alert to the phone', 'send a test alert'),
  // ---- Messages ----
  r('POST', '/admin/messages', 'MESSAGE_CREATED', C.ADMIN, 'BROADCAST', 'Sent or scheduled a message', 'send a message', {
    detail: ({ response }) =>
      join(str(response?.message?.title), `to ${response?.message?.audienceLabel} (${response?.message?.count})`, response?.message?.scheduledAt ? 'scheduled' : undefined),
    entity: ({ response }) => str(response?.message?.id),
  }),
  r('POST', '/admin/messages/:id/cancel', 'MESSAGE_CANCELLED', C.ADMIN, 'BROADCAST', 'Cancelled a scheduled message', 'cancel a message', {
    detail: ({ response }) => str(response?.message?.title),
  }),
  r('POST', '/admin/messages/:id/people/:sendId/whatsapp', 'MESSAGE_OPENED_IN_WHATSAPP', C.ADMIN, 'BROADCAST', 'Opened a message in WhatsApp', 'open a message in WhatsApp', {
    detail: ({ response }) => str(response?.person?.name),
  }),
  r('POST', '/admin/messages/parents/:id/whatsapp', 'PARENT_REPORT_OPENED_IN_WHATSAPP', C.ADMIN, 'MESSAGE', 'Opened a parent report in WhatsApp', 'open a parent report in WhatsApp', {
    detail: ({ response }) => str(response?.person?.name),
  }),
  r('PUT', '/admin/messages/auto/:kind', 'AUTO_MESSAGE_CHANGED', C.ADMIN, 'AUTO_MESSAGE', 'Changed an automatic message', 'change an automatic message', {
    detail: ({ response }) =>
      join(
        str(response?.message?.name),
        response?.message?.enabled === undefined ? undefined : response.message.enabled ? 'turned on' : 'turned off',
        response?.message?.wording === undefined ? undefined : response.message.wording ? 'new wording' : 'back to our wording',
      ),
  }),
  r('POST', '/admin/alerts/:id/handle', 'ADMIN_ALERT_HANDLED', C.ADMIN, 'ADMIN_ALERT', 'Handled an Act-now item', 'handle an Act-now item', {
    detail: ({ response }) => str(response?.alert?.title),
  }),
  r('POST', '/admin/alerts/:id/reopen', 'ADMIN_ALERT_REOPENED', C.ADMIN, 'ADMIN_ALERT', 'Put an Act-now item back', 'put an Act-now item back', {
    detail: ({ response }) => str(response?.alert?.title),
  }),
  r('POST', '/admin/watch/flags/:id/handle', 'WATCH_FLAG_HANDLED', C.ADMIN, 'WATCH_FLAG', 'Handled a student to watch', 'handle a student to watch', {
    detail: ({ response }) => join(str(response?.flag?.user?.name), words(response?.flag?.type)),
  }),
  r('POST', '/admin/watch/flags/:id/reopen', 'WATCH_FLAG_REOPENED', C.ADMIN, 'WATCH_FLAG', 'Put a student back on the watch list', 'put a student back on the watch list', {
    detail: ({ response }) => join(str(response?.flag?.user?.name), words(response?.flag?.type)),
  }),
  r('PUT', '/admin/watch/settings', 'WATCH_SETTINGS_CHANGED', C.ADMIN, 'WATCH_SETTINGS', 'Changed when students are listed to watch', 'change when students are listed to watch'),
  // Recorded by src/features/billing/why-pro.ts, once per moment.
  r('POST', '/billing/why-pro', 'UPGRADE_VIEWED', C.PAYMENTS, 'USER', 'Saw “Why Pro”', 'open “Why Pro”', { explicit: true }),
  r('POST', '/billing/redeem', 'PRO_CODE_USED', C.PAYMENTS, 'PRO_CODE_BATCH', 'Used a Pro code', 'use a Pro code', { explicit: true }),
  r('POST', '/billing/checkout', 'CHECKOUT_STARTED', C.PAYMENTS, 'PLAN_PURCHASE', 'Started paying for Pro', 'start paying for Pro', { explicit: true }),
  r('POST', '/billing/confirm', 'PAYMENT_CHECKED', C.PAYMENTS, 'PLAN_PURCHASE', 'Came back from Paystack', 'check a payment', {
    detail: ({ response }) => str(response?.status ?? response?.purchase?.status),
    entity: ({ body }) => str(body?.reference, 100),
  }),
  r('PUT', '/billing/details', 'CHECKOUT_DETAILS_SAVED', C.PAYMENTS, 'USER', 'Saved their details before paying', 'save their details'),
  r('POST', '/classes/:id/join', 'CLASS_JOINED', C.TUTORING, 'LIVE_CLASS', 'Joined a live class', 'join a live class', { explicit: true }),
  r('POST', '/quiz/attempts', 'QUIZ_STARTED', C.PRACTICE, 'QUIZ_ATTEMPT', 'Started a practice test', 'start a practice test', {
    detail: ({ response, body }) => join(attemptDetail(response), body?.retakeOfAttemptId ? 'retake of weak topics' : undefined),
    entity: ({ response }) => str(response?.attempt?.id),
  }),
  r('POST', '/quiz/attempts/:attemptId/submit', 'QUIZ_SUBMITTED', C.PRACTICE, 'QUIZ_ATTEMPT', 'Submitted a practice test', 'submit a practice test', {
    detail: ({ response }) => attemptDetail(response),
  }),
  r('POST', '/quiz/attempts/:attemptId/questions/:questionId/explain', 'AI_EXPLANATION_REQUESTED', C.PRACTICE, 'QUESTION', 'Asked the AI to explain a question', 'get an AI explanation', {
    entity: ({ params }) => params.questionId,
  }),
  r('POST', '/quiz/attempts/:attemptId/diagnosis', 'AI_DIAGNOSIS_REQUESTED', C.PRACTICE, 'QUIZ_ATTEMPT', 'Asked for an AI diagnosis of a test', 'get an AI diagnosis'),
  r('PATCH', '/quiz/leaderboard/privacy', 'LEADERBOARD_PRIVACY_CHANGED', C.ACCOUNT, 'USER', 'Changed leaderboard privacy', 'change leaderboard privacy', {
    detail: ({ body }) => (typeof body?.hidden === 'boolean' ? (body.hidden ? 'name hidden' : 'name shown') : undefined),
  }),
  r('POST', '/question-reports', 'QUESTION_REPORTED', C.PRACTICE, 'QUESTION', 'Reported a problem with a question', 'report a question', {
    detail: ({ body }) => join(words(body?.reason), body?.kind === 'daily' ? 'daily challenge' : undefined),
    entity: ({ body }) => str(body?.questionId),
    guests: true,
  }),
  r('POST', '/question-reports/resolve', 'QUESTION_REPORT_RESOLVED', C.CONTENT, 'QUESTION', 'Resolved question reports', 'resolve question reports', {
    entity: ({ body }) => str(body?.questionId),
  }),

  // ---- Arena ----
  r('POST', '/arena/challenges', 'ARENA_BATTLE_CREATED', C.ARENA, 'ARENA_BATTLE', 'Created an Arena battle', 'create an Arena battle', {
    detail: (ctx) => join(battleCode(ctx) && `code ${battleCode(ctx)}`, ctx.body?.count && `${ctx.body.count} questions`),
    entity: (ctx) => battleCode(ctx),
  }),
  r('POST', '/arena/challenges/:code/join', 'ARENA_BATTLE_JOINED', C.ARENA, 'ARENA_BATTLE', 'Joined an Arena battle', 'join an Arena battle', {
    detail: (ctx) => `code ${ctx.params.code}`,
  }),

  // ---- Daily challenge (signed-in players only; guests play anonymously) ----
  r('POST', '/daily/start', 'DAILY_STARTED', C.DAILY, 'DAILY', "Started today's daily challenge", 'start the daily challenge', {
    entity: () => new Date().toISOString().slice(0, 10),
  }),
  r('POST', '/daily/answer', 'DAILY_ANSWERED', C.DAILY, 'DAILY', 'Answered a daily challenge question', 'answer a daily question', {
    detail: ({ response }) =>
      typeof response?.correct === 'boolean' ? (response.correct ? 'correct' : 'wrong') : undefined,
    entity: ({ body }) => str(body?.questionId),
  }),
  r('POST', '/daily/claim', 'DAILY_CLAIMED', C.DAILY, 'DAILY', 'Claimed a daily score played before signing in', 'claim a daily score'),
  r('POST', '/mock-events/:code/start', 'MINI_MOCK_STARTED', C.PRACTICE, 'MOCK_EVENT', 'Started a live event mini-mock', 'start a mini-mock', {
    guests: true,
    detail: ({ response }) => str(response?.event?.name),
  }),
  r('POST', '/mock-events/:code/submit', 'MINI_MOCK_FINISHED', C.PRACTICE, 'MOCK_EVENT', 'Finished a live event mini-mock', 'hand in a mini-mock', {
    guests: true,
    detail: ({ response }) =>
      join(str(response?.event?.name), response?.result ? `scored ${response.result.percent}% (${response.result.score}/${response.result.total})` : undefined),
  }),
  r('POST', '/mock-events/:code/claim', 'MINI_MOCK_CLAIMED', C.PRACTICE, 'MOCK_EVENT', 'Kept a mini-mock result from before signing in', 'keep a mini-mock result'),
  r('PUT', '/daily/nickname', 'DAILY_NICKNAME_SET', C.DAILY, 'USER', 'Set their daily leaderboard nickname', 'set a nickname', {
    detail: ({ body }) => str(body?.nickname, 40),
  }),

  // ---- Tutoring (learner side) ----
  r('POST', '/family/students', 'TUTORING_PROFILE_CREATED', C.TUTORING, 'STUDENT', 'Set up their tutoring profile', 'set up a tutoring profile', {
    entity: ({ response }) => str(response?.student?.id) ?? str(response?.id),
  }),
  r('PUT', '/family/students/:studentId', 'TUTORING_PROFILE_UPDATED', C.TUTORING, 'STUDENT', 'Updated their tutoring profile', 'update the tutoring profile'),
  r('PUT', '/family/students/:studentId/intake', 'TUTORING_INTAKE_SAVED', C.TUTORING, 'STUDENT', 'Filled in the tutoring intake form', 'save the intake form'),
  r('PUT', '/family/students/:studentId/goal', 'LEARNING_GOAL_SET', C.TUTORING, 'STUDENT', 'Set a learning goal', 'set a learning goal'),
  r('POST', '/family/students/:studentId/deactivate', 'TUTORING_PROFILE_DEACTIVATED', C.TUTORING, 'STUDENT', 'Paused their tutoring profile', 'pause the tutoring profile'),
  r('POST', '/family/students/:studentId/reactivate', 'TUTORING_PROFILE_REACTIVATED', C.TUTORING, 'STUDENT', 'Reactivated their tutoring profile', 'reactivate the tutoring profile'),
  r('POST', '/family/booking-requests', 'TUTOR_BOOKING_REQUESTED', C.TUTORING, 'BOOKING_REQUEST', 'Requested tutoring sessions', 'request tutoring', {
    detail: ({ body }) =>
      join(
        str(body?.subject),
        body?.sessionsRequested && `${body.sessionsRequested} sessions`,
        body?.day && body?.startTime && `${words(body.day)} ${str(body.startTime)}`,
      ),
    entity: ({ response, body }) => str(response?.request?.id) ?? str(response?.id) ?? str(body?.studentId),
  }),
  r('POST', '/family/sessions/:sessionId/attendance/confirm', 'FAMILY_ATTENDANCE_CONFIRMED', C.TUTORING, 'ATTENDANCE', 'Confirmed a lesson took place', 'confirm attendance', { explicit: true }),
  r('POST', '/family/sessions/:sessionId/cancellations', 'CANCELLATION_REQUESTED', C.TUTORING, 'SESSION', 'Asked to cancel a lesson', 'ask to cancel a lesson'),

  // ---- Tutoring (teacher side) ----
  r('PATCH', '/teacher/me', 'TEACHER_PROFILE_UPDATED', C.ACCOUNT, 'TEACHER', 'Updated their teacher profile', 'update their teacher profile'),
  r('PATCH', '/teacher/payout-account', 'PAYOUT_ACCOUNT_UPDATED', C.PAYMENTS, 'TEACHER', 'Changed their payout bank details', 'change payout bank details'),
  r('POST', '/teacher/sessions/:sessionId/attendance/confirm', 'TEACHER_ATTENDANCE_CONFIRMED', C.TUTORING, 'ATTENDANCE', 'Confirmed they taught a lesson', 'confirm attendance', { explicit: true }),
  r('POST', '/teacher/sessions/:sessionId/notes', 'LESSON_NOTES_ADDED', C.TUTORING, 'SESSION', 'Wrote lesson notes', 'write lesson notes'),
  r('POST', '/teacher/sessions/:sessionId/notes/contact-attempt', 'NO_SHOW_CONTACT_LOGGED', C.TUTORING, 'SESSION', 'Logged trying to reach an absent learner', 'log a contact attempt'),
  r('POST', '/teacher/sessions/:sessionId/cancellations', 'CANCELLATION_REQUESTED', C.TUTORING, 'SESSION', 'Asked to cancel a lesson', 'ask to cancel a lesson'),

  // ---- Notifications ----
  r('PATCH', '/notifications/:notificationId/read', 'NOTIFICATION_READ', C.NOTIFICATIONS, 'NOTIFICATION', 'Read a notification', 'mark a notification read'),
  r('POST', '/notifications/read-all', 'NOTIFICATIONS_ALL_READ', C.NOTIFICATIONS, 'NOTIFICATION', 'Marked all notifications read', 'mark all notifications read'),

  // ---- Public forms (visitors) ----
  r('POST', '/public/waitlist', 'WAITLIST_JOINED', C.PUBLIC, 'LEAD', 'Joined the waitlist', 'join the waitlist', {
    guests: true,
    entity: ({ body }) => str(body?.email),
  }),
  r('POST', '/public/newsletter', 'NEWSLETTER_SUBSCRIBED', C.PUBLIC, 'LEAD', 'Subscribed to the newsletter', 'subscribe to the newsletter', {
    guests: true,
    entity: ({ body }) => str(body?.email),
  }),
  r('POST', '/public/reminders/off', 'REMINDER_EMAILS_TURNED_OFF', C.ACCOUNT, 'USER', 'Turned off reminder emails from an email link', 'turn off reminder emails', {
    guests: true,
    entity: () => 'unsubscribe-link',
  }),
  r('POST', '/public/parent-report/:id/sunday', 'PARENT_REPORT_CHANGED_BY_PARENT', C.PUBLIC, 'USER', 'Stopped or restarted the Sunday report from its link', 'change the Sunday report', {
    guests: true,
    entity: () => 'parent-report-link',
    detail: ({ response }) => (response?.reportsOn ? 'started again' : 'stopped'),
  }),

  // ---- Admin: people ----
  r('POST', '/admin/students', 'STUDENT_CREATED', C.ADMIN, 'STUDENT', 'Added a learner', 'add a learner', { explicit: true }),
  r('POST', '/admin/students/:studentId/assign-teacher', 'TEACHER_ASSIGNED', C.ADMIN, 'STUDENT', 'Assigned a tutor to a learner', 'assign a tutor', {
    detail: ({ body }) => str(body?.subject),
  }),
  r('POST', '/admin/students/:studentId/unassign-teacher', 'TEACHER_UNASSIGNED', C.ADMIN, 'STUDENT', 'Removed a tutor from a learner', 'remove a tutor'),
  r('POST', '/admin/teachers', 'TEACHER_CREATED', C.ADMIN, 'TEACHER', 'Added a tutor', 'add a tutor', {
    detail: ({ body }) => str(body?.name),
    entity: ({ response, body }) => str(response?.teacher?.id) ?? str(body?.email),
  }),
  r('POST', '/admin/teachers/:teacherId/invite', 'TEACHER_INVITED', C.ADMIN, 'TEACHER', 'Sent a tutor their invite', 'send a tutor invite'),
  r('PATCH', '/admin/teachers/:teacherId/subjects', 'TEACHER_SUBJECTS_UPDATED', C.ADMIN, 'TEACHER', "Changed a tutor's subjects", "change a tutor's subjects"),
  r('PATCH', '/admin/teachers/:teacherId/rate', 'TEACHER_RATE_UPDATED', C.ADMIN, 'TEACHER', "Changed a tutor's pay rate", "change a tutor's rate", { explicit: true }),
  r('POST', '/admin/teachers/:teacherId/terminate', 'TEACHER_TERMINATED', C.ADMIN, 'TEACHER', 'Removed a tutor', 'remove a tutor', { explicit: true }),
  r('PUT', '/admin/teachers/:teacherId/weekly-hours', 'TEACHER_HOURS_UPDATED', C.ADMIN, 'TEACHER', "Changed a tutor's weekly hours", "change a tutor's hours"),
  r('PATCH', '/admin/leads/:leadId/status', 'LEAD_STATUS_UPDATED', C.ADMIN, 'LEAD', "Changed a lead's status", "change a lead's status", {
    detail: ({ body }) => words(body?.status),
  }),

  // ---- Admin: sessions and payments ----
  r('POST', '/admin/sessions', 'SESSION_SCHEDULED', C.ADMIN, 'SESSION', 'Scheduled a lesson', 'schedule a lesson', {
    detail: ({ body }) => str(body?.subject),
    entity: ({ response }) => str(response?.session?.id) ?? str(response?.id),
  }),
  r('PATCH', '/admin/sessions/:sessionId/meeting-link', 'MEETING_LINK_UPDATED', C.ADMIN, 'SESSION', 'Changed a meeting link', 'change a meeting link', { explicit: true }),
  r('POST', '/admin/sessions/booking-requests/:requestId/schedule', 'BOOKING_REQUEST_SCHEDULED', C.ADMIN, 'BOOKING_REQUEST', 'Scheduled lessons from a booking request', 'schedule a booking request'),
  r('POST', '/admin/sessions/booking-requests/:requestId/decline', 'BOOKING_REQUEST_DECLINED', C.ADMIN, 'BOOKING_REQUEST', 'Declined a booking request', 'decline a booking request'),
  r('POST', '/admin/sessions/cancellations/:requestId/approve', 'CANCELLATION_APPROVED', C.ADMIN, 'CANCELLATION', 'Approved a cancellation', 'approve a cancellation', { explicit: true }),
  r('POST', '/admin/sessions/cancellations/:requestId/reject', 'CANCELLATION_REJECTED', C.ADMIN, 'CANCELLATION', 'Rejected a cancellation', 'reject a cancellation', { explicit: true }),
  r('POST', '/admin/codes', 'PRO_CODES_CREATED', C.PAYMENTS, 'PRO_CODE_BATCH', 'Made Pro codes', 'make Pro codes', { explicit: true }),
  r('POST', '/admin/codes/:id/cancel-unused', 'PRO_CODES_CANCELLED', C.PAYMENTS, 'PRO_CODE_BATCH', 'Cancelled unused Pro codes', 'cancel Pro codes', { explicit: true }),
  r('POST', '/admin/ambassadors', 'AMBASSADOR_ADDED', C.ADMIN, 'USER', 'Added an ambassador', 'add an ambassador', { explicit: true }),
  r('POST', '/admin/ambassadors/:userId/end', 'AMBASSADOR_ENDED', C.ADMIN, 'USER', 'Ended an ambassador', 'end an ambassador', { explicit: true }),
  r('POST', '/admin/ambassadors/:userId/rewards/:number/sent', 'AMBASSADOR_AIRTIME_SENT', C.ADMIN, 'USER', 'Marked airtime as sent', 'mark airtime as sent', { explicit: true }),
  r('POST', '/admin/mock-events', 'MOCK_EVENT_CREATED', C.ADMIN, 'MOCK_EVENT', 'Made a live event mini-mock', 'make a mini-mock', { explicit: true }),
  r('PATCH', '/admin/mock-events/:id', 'MOCK_EVENT_CHANGED', C.ADMIN, 'MOCK_EVENT', 'Changed a live event mini-mock', 'change a mini-mock', { explicit: true }),
  r('POST', '/admin/payments', 'PAYMENT_RECORDED', C.PAYMENTS, 'PAYMENT', 'Recorded a payment', 'record a payment', { explicit: true }),
  r('POST', '/admin/payments/payouts/mark-paid', 'PAYOUT_MARKED_PAID', C.PAYMENTS, 'PAYOUT', 'Marked a tutor payout as paid', 'mark a payout paid', { explicit: true }),

  // ---- Admin: question bank ----
  r('POST', '/admin/quiz/exams', 'EXAM_CREATED', C.CONTENT, 'EXAM', 'Added an exam', 'add an exam', {
    detail: ({ body }) => str(body?.name),
  }),
  r('PATCH', '/admin/quiz/exams/:examId', 'EXAM_UPDATED', C.CONTENT, 'EXAM', 'Edited an exam', 'edit an exam'),
  r('POST', '/admin/quiz/subjects', 'SUBJECT_CREATED', C.CONTENT, 'SUBJECT', 'Added a subject', 'add a subject', {
    detail: ({ body }) => str(body?.name),
  }),
  r('PATCH', '/admin/quiz/subjects/:subjectId', 'SUBJECT_UPDATED', C.CONTENT, 'SUBJECT', 'Edited a subject', 'edit a subject'),
  r('POST', '/admin/quiz/topics', 'TOPIC_CREATED', C.CONTENT, 'TOPIC', 'Added a topic', 'add a topic', {
    detail: ({ body }) => str(body?.name),
  }),
  r('POST', '/admin/quiz/questions/import', 'QUESTIONS_IMPORTED', C.CONTENT, 'QUESTION', 'Imported questions', 'import questions', {
    detail: ({ body, response }) =>
      join(
        Array.isArray(body?.questions) ? `${body.questions.length} rows sent` : undefined,
        typeof response?.created === 'number' ? `${response.created} added` : undefined,
      ),
    entity: () => 'import',
  }),
  r('POST', '/admin/quiz/questions/status', 'QUESTIONS_STATUS_CHANGED', C.CONTENT, 'QUESTION', 'Published or unpublished questions', 'change question status', {
    detail: ({ body }) =>
      join(words(body?.status), Array.isArray(body?.questionIds) ? `${body.questionIds.length} questions` : undefined),
    entity: () => 'bulk',
  }),
  r('PATCH', '/admin/quiz/questions/:questionId', 'QUESTION_EDITED', C.CONTENT, 'QUESTION', 'Edited a question', 'edit a question'),
  r('POST', '/daily/admin/questions', 'DAILY_QUESTION_CREATED', C.CONTENT, 'DAILY_QUESTION', 'Added a daily challenge question', 'add a daily question', {
    entity: ({ response }) => str(response?.id) ?? str(response?.question?.id),
  }),
  r('PUT', '/daily/admin/questions/:id', 'DAILY_QUESTION_EDITED', C.CONTENT, 'DAILY_QUESTION', 'Edited a daily challenge question', 'edit a daily question'),
  r('DELETE', '/daily/admin/questions/:id', 'DAILY_QUESTION_DELETED', C.CONTENT, 'DAILY_QUESTION', 'Deleted a daily challenge question', 'delete a daily question'),
  // ---- Admissions (learners never have their results copied into the log) ----
  r('PUT', '/admissions/me/profile', 'ADM_PROFILE_SAVED', C.ADMISSIONS, 'ADM_PROFILE', 'Saved their admissions profile', 'save their admissions profile'),
  r('PUT', '/admissions/me/profile/utme', 'ADM_UTME_SAVED', C.ADMISSIONS, 'ADM_PROFILE', 'Saved a UTME result', 'save a UTME result', {
    detail: ({ body }) => str(body?.examYear),
  }),
  r('DELETE', '/admissions/me/profile/utme/:id', 'ADM_UTME_DELETED', C.ADMISSIONS, 'ADM_PROFILE', 'Removed a UTME result', 'remove a UTME result'),
  r('POST', '/admissions/me/profile/sittings', 'ADM_SITTING_ADDED', C.ADMISSIONS, 'ADM_PROFILE', "Added an O'Level sitting", "add an O'Level sitting", {
    detail: ({ body }) => join(words(body?.body), str(body?.examYear)),
  }),
  r('PUT', '/admissions/me/profile/sittings/:id', 'ADM_SITTING_EDITED', C.ADMISSIONS, 'ADM_PROFILE', "Edited an O'Level sitting", "edit an O'Level sitting"),
  r('DELETE', '/admissions/me/profile/sittings/:id', 'ADM_SITTING_DELETED', C.ADMISSIONS, 'ADM_PROFILE', "Removed an O'Level sitting", "remove an O'Level sitting"),
  r('POST', '/admissions/me/profile/post-utme', 'ADM_POST_UTME_ADDED', C.ADMISSIONS, 'ADM_PROFILE', 'Added a Post-UTME score', 'add a Post-UTME score'),
  r('DELETE', '/admissions/me/data', 'ADM_DATA_DELETED', C.ADMISSIONS, 'ADM_PROFILE', 'Deleted their admissions data', 'delete their admissions data'),
  r('POST', '/admissions/me/eligibility', 'ADM_ELIGIBILITY_CHECKED', C.ADMISSIONS, 'ADM_OFFERING', 'Checked their eligibility for a course', 'check eligibility', {
    detail: ({ response }) => join(str(response?.offering?.course?.name), str(response?.offering?.institution?.name), words(response?.outcome)),
    entity: ({ body }) => str(body?.offeringId),
  }),
  r('POST', '/admissions/me/recommendations', 'ADM_RECOMMENDATIONS_RUN', C.ADMISSIONS, 'ADM_RECOMMENDATION', 'Ran the course recommendations', 'run recommendations', {
    entity: ({ response }) => str(response?.id),
  }),
  r('POST', '/admissions/me/analyst/ask', 'ADM_ANALYST_ASKED', C.ADMISSIONS, 'ADM_CONVERSATION', 'Asked the admissions analyst a question', 'ask the admissions analyst', {
    entity: ({ response }) => str(response?.conversationId),
  }),
  r('POST', '/admissions/me/bookings', 'ADM_BOOKING_CREATED', C.ADMISSIONS, 'ADM_BOOKING', 'Booked a consultation', 'book a consultation', {
    detail: ({ response }) => join(str(response?.consultant?.displayName), words(response?.status)),
    entity: ({ response }) => str(response?.id),
  }),
  r('POST', '/admissions/me/bookings/:id/pay', 'ADM_BOOKING_PAYMENT_STARTED', C.ADMISSIONS, 'ADM_BOOKING', 'Started paying for a consultation', 'pay for a consultation'),
  r('POST', '/admissions/me/bookings/confirm-payment', 'ADM_BOOKING_PAYMENT_CHECKED', C.ADMISSIONS, 'ADM_BOOKING', 'Confirmed a consultation payment', 'confirm a consultation payment', {
    detail: ({ response }) => words(response?.paymentStatus),
    entity: ({ response }) => str(response?.id),
  }),
  r('POST', '/admissions/me/bookings/:id/cancel', 'ADM_BOOKING_CANCELLED', C.ADMISSIONS, 'ADM_BOOKING', 'Cancelled a consultation', 'cancel a consultation'),
  r('POST', '/admissions/me/bookings/:id/reschedule', 'ADM_BOOKING_MOVED', C.ADMISSIONS, 'ADM_BOOKING', 'Moved a consultation', 'move a consultation'),
  r('POST', '/admissions/me/bookings/:id/review', 'ADM_BOOKING_REVIEWED', C.ADMISSIONS, 'ADM_BOOKING', 'Reviewed a consultation', 'review a consultation', {
    detail: ({ body }) => (body?.rating ? `${str(body.rating)} stars` : undefined),
  }),
  r('POST', '/admissions/me/tickets', 'ADM_TICKET_CREATED', C.ADMISSIONS, 'ADM_TICKET', 'Sent an admissions support request', 'send a support request', {
    detail: ({ body }) => words(body?.kind),
    entity: ({ response }) => str(response?.id),
  }),
  r('PUT', '/admissions/consultant/me', 'ADM_CONSULTANT_PROFILE_SAVED', C.ADMISSIONS, 'ADM_CONSULTANT', 'Saved their consultant profile', 'save their consultant profile'),
  r('POST', '/admissions/consultant/slots', 'ADM_SLOTS_ADDED', C.ADMISSIONS, 'ADM_CONSULTANT', 'Added consultation times', 'add consultation times', {
    detail: ({ response }) => (response?.added !== undefined ? `${str(response.added)} added` : undefined),
    entity: () => 'slots',
  }),
  r('DELETE', '/admissions/consultant/slots/:id', 'ADM_SLOT_REMOVED', C.ADMISSIONS, 'ADM_SLOT', 'Removed a consultation time', 'remove a consultation time'),
  r('POST', '/admissions/consultant/bookings/:id/complete', 'ADM_BOOKING_COMPLETED', C.ADMISSIONS, 'ADM_BOOKING', 'Completed a consultation', 'complete a consultation'),
  r('POST', '/admissions/consultant/bookings/:id/no-show', 'ADM_BOOKING_NO_SHOW', C.ADMISSIONS, 'ADM_BOOKING', 'Marked a consultation as a no-show', 'mark a no-show'),
  r('POST', '/admissions/consultant/bookings/:id/cancel', 'ADM_BOOKING_CANCELLED_BY_CONSULTANT', C.ADMISSIONS, 'ADM_BOOKING', 'Cancelled a consultation as the consultant', 'cancel a consultation'),

  // ---- Admissions console ----
  r('POST', '/admissions/manage/institutions', 'ADM_INSTITUTION_CREATED', C.ADMISSIONS, 'ADM_INSTITUTION', 'Added an institution', 'add an institution', {
    detail: ({ response }) => str(response?.name),
    entity: ({ response }) => str(response?.id),
  }),
  r('PUT', '/admissions/manage/institutions/:id', 'ADM_INSTITUTION_EDITED', C.ADMISSIONS, 'ADM_INSTITUTION', 'Edited an institution', 'edit an institution', {
    detail: ({ response }) => str(response?.name),
  }),
  r('POST', '/admissions/manage/institutions/:id/status', 'ADM_INSTITUTION_STATUS', C.ADMISSIONS, 'ADM_INSTITUTION', 'Changed an institution\'s status', 'change an institution\'s status', {
    detail: ({ response }) => join(str(response?.name), words(response?.status)),
  }),
  r('DELETE', '/admissions/manage/institutions/:id', 'ADM_INSTITUTION_DELETED', C.ADMISSIONS, 'ADM_INSTITUTION', 'Deleted an institution', 'delete an institution', {
    detail: ({ response }) => str(response?.deleted),
  }),
  r('POST', '/admissions/manage/courses', 'ADM_COURSE_CREATED', C.ADMISSIONS, 'ADM_COURSE', 'Added a course', 'add a course', {
    detail: ({ response }) => str(response?.name),
    entity: ({ response }) => str(response?.id),
  }),
  r('PUT', '/admissions/manage/courses/:id', 'ADM_COURSE_EDITED', C.ADMISSIONS, 'ADM_COURSE', 'Edited a course', 'edit a course'),
  r('POST', '/admissions/manage/offerings', 'ADM_OFFERING_CREATED', C.ADMISSIONS, 'ADM_OFFERING', 'Added a course to an institution', 'add a course to an institution', {
    entity: ({ response }) => str(response?.id),
  }),
  r('PUT', '/admissions/manage/offerings/:id', 'ADM_OFFERING_EDITED', C.ADMISSIONS, 'ADM_OFFERING', 'Edited a course offering', 'edit a course offering'),
  r('DELETE', '/admissions/manage/offerings/:id', 'ADM_OFFERING_DELETED', C.ADMISSIONS, 'ADM_OFFERING', 'Removed a course offering', 'remove a course offering'),
  r('PUT', '/admissions/manage/requirements', 'ADM_REQUIREMENT_SAVED', C.ADMISSIONS, 'ADM_REQUIREMENT', 'Saved admission requirements', 'save admission requirements', {
    entity: ({ response, body }) => str(response?.id) ?? str(body?.offeringId),
  }),
  r('POST', '/admissions/manage/requirements/:id/copy', 'ADM_REQUIREMENT_COPIED', C.ADMISSIONS, 'ADM_REQUIREMENT', 'Copied requirements to a new session', 'copy requirements'),
  r('POST', '/admissions/manage/cutoffs', 'ADM_CUTOFF_CREATED', C.ADMISSIONS, 'ADM_CUTOFF', 'Added a cut-off mark', 'add a cut-off mark', {
    detail: ({ body }) => join(words(body?.kind), str(body?.value)),
    entity: ({ response }) => str(response?.id),
  }),
  r('PUT', '/admissions/manage/cutoffs/:id', 'ADM_CUTOFF_EDITED', C.ADMISSIONS, 'ADM_CUTOFF', 'Edited a cut-off mark', 'edit a cut-off mark', {
    detail: ({ body }) => join(words(body?.kind), str(body?.value)),
  }),
  r('DELETE', '/admissions/manage/cutoffs/:id', 'ADM_CUTOFF_DELETED', C.ADMISSIONS, 'ADM_CUTOFF', 'Deleted a cut-off mark', 'delete a cut-off mark'),
  r('POST', '/admissions/manage/formulas', 'ADM_FORMULA_CREATED', C.ADMISSIONS, 'ADM_FORMULA', 'Added an aggregate formula', 'add an aggregate formula', {
    detail: ({ body }) => str(body?.name),
    entity: ({ response }) => str(response?.id),
  }),
  r('PUT', '/admissions/manage/formulas/:id', 'ADM_FORMULA_EDITED', C.ADMISSIONS, 'ADM_FORMULA', 'Edited an aggregate formula', 'edit an aggregate formula'),
  r('DELETE', '/admissions/manage/formulas/:id', 'ADM_FORMULA_DELETED', C.ADMISSIONS, 'ADM_FORMULA', 'Deleted an aggregate formula', 'delete an aggregate formula'),
  r('POST', '/admissions/manage/announcements', 'ADM_ANNOUNCEMENT_CREATED', C.ADMISSIONS, 'ADM_ANNOUNCEMENT', 'Drafted an admission announcement', 'draft an announcement', {
    detail: ({ body }) => str(body?.title),
    entity: ({ response }) => str(response?.id),
  }),
  r('POST', '/admissions/manage/announcements/:id/status', 'ADM_ANNOUNCEMENT_STATUS', C.ADMISSIONS, 'ADM_ANNOUNCEMENT', 'Published or archived an announcement', 'publish an announcement', {
    detail: ({ response }) => join(words(response?.status), response?.notified ? `${str(response.notified)} followers told` : undefined),
  }),
  r('POST', '/admissions/manage/sources', 'ADM_SOURCE_CREATED', C.ADMISSIONS, 'ADM_SOURCE', 'Added a data source', 'add a data source', {
    detail: ({ body }) => str(body?.title),
    entity: ({ response }) => str(response?.id),
  }),
  r('POST', '/admissions/manage/verify', 'ADM_RECORD_VERIFIED', C.ADMISSIONS, 'ADM_RECORD', 'Changed a record\'s verification', 'change verification', {
    detail: ({ body }) => join(words(body?.entityType), words(body?.status)),
    entity: ({ body }) => str(body?.entityId),
  }),
  r('POST', '/admissions/manage/import', 'ADM_IMPORT', C.ADMISSIONS, 'ADM_IMPORT', 'Imported admissions data', 'import admissions data', {
    detail: ({ body, response }) => join(words(body?.kind), body?.dryRun ? 'dry run' : undefined, response?.ok !== undefined ? `${str(response.ok)} rows ok` : undefined),
    entity: ({ body }) => str(body?.kind),
  }),
  r('POST', '/admissions/manage/consultants/:id/decision', 'ADM_CONSULTANT_DECISION', C.ADMISSIONS, 'ADM_CONSULTANT', 'Decided on a consultant', 'decide on a consultant', {
    detail: ({ body }) => words(body?.status),
  }),
  r('POST', '/admissions/manage/bookings/:id/cancel', 'ADM_BOOKING_CANCELLED_BY_ADMIN', C.ADMISSIONS, 'ADM_BOOKING', 'Cancelled a consultation for the team', 'cancel a consultation'),
  r('POST', '/admissions/manage/payments/:id/refund', 'ADM_PAYMENT_REFUNDED', C.ADMISSIONS, 'ADM_PAYMENT', 'Refunded a consultation payment', 'refund a payment', {
    detail: ({ response }) => join(response?.amount ? `₦${str(response.amount)}` : undefined, words(response?.status)),
  }),
  r('POST', '/admissions/manage/payments/:id/refunded', 'ADM_PAYMENT_REFUND_DONE', C.ADMISSIONS, 'ADM_PAYMENT', 'Marked a refund as completed', 'mark a refund completed'),
  r('PUT', '/admissions/manage/settings', 'ADM_SETTINGS_CHANGED', C.ADMISSIONS, 'ADM_SETTINGS', 'Changed admissions settings', 'change admissions settings', {
    entity: () => 'admissions',
  }),
  r('POST', '/admissions/manage/staff', 'ADM_STAFF_GRANTED', C.ADMISSIONS, 'USER', 'Gave someone admissions console access', 'grant console access', {
    detail: ({ body }) => join(str(body?.email), words(body?.role)),
    entity: ({ response }) => str(response?.userId),
  }),
  r('DELETE', '/admissions/manage/staff/:id', 'ADM_STAFF_REVOKED', C.ADMISSIONS, 'USER', 'Removed someone\'s admissions console access', 'remove console access'),
  r('PATCH', '/admissions/manage/tickets/:id', 'ADM_TICKET_UPDATED', C.ADMISSIONS, 'ADM_TICKET', 'Updated an admissions support request', 'update a support request', {
    detail: ({ body }) => words(body?.status),
  }),
  r('POST', '/admissions/manage/reviews/:id/hidden', 'ADM_REVIEW_MODERATED', C.ADMISSIONS, 'ADM_REVIEW', 'Hid or showed a consultant review', 'moderate a review', {
    detail: ({ body }) => (body?.hidden ? 'hidden' : 'shown'),
  }),
];

interface CompiledRoute {
  route: ActivityRoute;
  pattern: RegExp;
  keys: string[];
}

const COMPILED: CompiledRoute[] = ACTIVITY_ROUTES.map((route) => {
  const keys: string[] = [];
  const source = route.path
    .split('/')
    .map((part) => {
      if (part.startsWith(':')) {
        keys.push(part.slice(1));
        return '([^/]+)';
      }
      return part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    })
    .join('/');
  return { route, keys, pattern: new RegExp(`^${source}/?$`) };
});

/** Finds the catalog entry for a request path under /api (e.g. "/quiz/attempts/abc/submit"). */
export function matchActivityRoute(method: string, path: string) {
  for (const { route, pattern, keys } of COMPILED) {
    if (route.method !== method) continue;
    const match = pattern.exec(path);
    if (!match) continue;
    const params: Record<string, string> = {};
    keys.forEach((key, index) => {
      try {
        params[key] = decodeURIComponent(match[index + 1]);
      } catch {
        params[key] = match[index + 1];
      }
    });
    return { route, params };
  }
  return null;
}

/** All known actions, for the admin filter. */
export const KNOWN_ACTIONS = Array.from(new Set(ACTIVITY_ROUTES.map((route) => route.action)));
