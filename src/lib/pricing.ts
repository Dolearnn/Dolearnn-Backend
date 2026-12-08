import { env } from '../config/env';

/*
 * Tutoring prices, in naira.
 *
 * There is no fixed price for learners: each learner tells us their budget and
 * pays the price agreed with them, recorded by an admin with the payment. A
 * session's amount is that payment divided by its sessions.
 * TUTORING_SESSION_PRICE (₦10,000 by default) is only the reference rate for
 * tutor pay. A tutor is paid their own per-session rate, stored in TeacherProfile.hourlyRate
 * (the column name predates per-session pricing). By default that is 50% of the
 * session price: "tutors keep 50%".
 */
export const DEFAULT_TUTOR_SHARE = 0.5;

export function sessionPrice() {
  return env.TUTORING_SESSION_PRICE;
}

export function defaultTutorPay() {
  return Math.round(env.TUTORING_SESSION_PRICE * DEFAULT_TUTOR_SHARE);
}

/** "₦12,000", for messages and emails. */
export function naira(amount: number) {
  return `₦${Math.round(amount).toLocaleString('en-NG')}`;
}
