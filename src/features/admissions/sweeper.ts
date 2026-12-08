import { runConsultationSweep } from './consult.service';

/*
 * Every two minutes: let go of slots held by unpaid consultation bookings
 * whose time ran out, and send the 24-hour and 1-hour consultation reminders.
 * Each reminder is claimed on the booking before it is sent, so a restart or a
 * second server never sends one twice.
 */
const SWEEP_EVERY_MS = 2 * 60 * 1000;

export function startAdmissionsSweeper() {
  let running = false;
  const run = async () => {
    if (running) return;
    running = true;
    try {
      await runConsultationSweep();
    } catch (error) {
      console.error('Admissions sweep failed:', (error as Error).message);
    } finally {
      running = false;
    }
  };
  void run();
  const timer = setInterval(() => void run(), SWEEP_EVERY_MS);
  timer.unref();
  return timer;
}
