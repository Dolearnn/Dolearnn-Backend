import { Prisma } from '@prisma/client';
import { AppError } from './http';

export const BUSY_MESSAGE = 'DoLearnn is very busy right now. Please try again in a moment.';

/**
 * Refused before anything was done, so the same request can safely be sent
 * again. The website does that by itself when it sees the code BUSY.
 */
export const busy = (retryAfter = 5) => new AppError(503, BUSY_MESSAGE, 'BUSY', retryAfter);

// No free connection, the database cannot be reached, or it took too long.
const DATABASE_BUSY = new Set(['P1001', 'P1002', 'P1008', 'P1017', 'P2024', 'P2028', 'P2037']);

export function isDatabaseBusy(error: unknown) {
  return (
    error instanceof Prisma.PrismaClientInitializationError ||
    (error instanceof Prisma.PrismaClientKnownRequestError && DATABASE_BUSY.has(error.code))
  );
}

/**
 * Runs heavy work a few at a time. The rest wait their turn; when the line is
 * too long or the wait too great, the request is told to come back.
 */
export function createQueue({ atOnce, maxWaiting, maxWaitMs }: { atOnce: number; maxWaiting: number; maxWaitMs: number }) {
  let running = 0;
  const waiting: Array<() => void> = [];

  function turn() {
    if (running < atOnce) {
      running += 1;
      return Promise.resolve();
    }
    if (waiting.length >= maxWaiting) return Promise.reject(busy());
    return new Promise<void>((resolve, reject) => {
      const start = () => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        waiting.splice(waiting.indexOf(start), 1);
        reject(busy());
      }, maxWaitMs);
      waiting.push(start);
    });
  }

  return async function run<T>(work: () => Promise<T>): Promise<T> {
    await turn();
    try {
      return await work();
    } finally {
      // The place goes straight to the next in line.
      const next = waiting.shift();
      if (next) next();
      else running -= 1;
    }
  };
}
