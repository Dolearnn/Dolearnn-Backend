import type { NextFunction, Request, Response } from 'express';
import { clientIp } from '../lib/client-ip';
import { AppError } from '../lib/http';

type RateLimitOptions = {
  keyPrefix: string;
  windowMs: number;
  max: number;
  // A function is told how long is left, e.g. "12 minutes".
  message: string | ((wait: string) => string);
  // Defaults to the client IP. Pass the user id for authenticated routes so
  // students sharing campus or school Wi-Fi don't rate-limit each other.
  // Null: this limit does not apply to the request.
  keyGenerator?: (req: Request) => string | null;
  // Only refused attempts count, such as a wrong password.
  failuresOnly?: boolean;
};

type Bucket = {
  count: number;
  resetAt: number;
  refused: boolean;
};

const buckets = new Map<string, Bucket>();

// Evict expired buckets so the map doesn't grow unbounded under sustained traffic.
const SWEEP_INTERVAL_MS = 60_000;
setInterval(() => {
  const now = Date.now();
  for (const [key, bucket] of buckets) {
    if (bucket.resetAt <= now) buckets.delete(key);
  }
}, SWEEP_INTERVAL_MS).unref();

const clientKey = (req: Request) => clientIp(req) ?? 'unknown';

/** The signed-in user, or the connection for a visitor. Needs optionalAuth first. */
export const userOrClient = (req: Request) => req.user?.id ?? clientKey(req);

function inWords(seconds: number) {
  if (seconds <= 60) return 'a minute';
  return `${Math.ceil(seconds / 60)} minutes`;
}

export function rateLimit(options: RateLimitOptions) {
  return (req: Request, res: Response, next: NextFunction) => {
    const who = options.keyGenerator ? options.keyGenerator(req) : clientKey(req);
    if (who === null) return next();

    const key = `${options.keyPrefix}:${who}`;
    const now = Date.now();
    let bucket = buckets.get(key);
    if (!bucket || bucket.resetAt <= now) {
      bucket = { count: 0, resetAt: now + options.windowMs, refused: false };
      buckets.set(key, bucket);
    }

    if (bucket.count >= options.max) {
      // The activity log keeps the first refusal, not a whole flood of them.
      if (bucket.refused) res.locals.skipActivityLog = true;
      bucket.refused = true;
      const seconds = Math.max(1, Math.ceil((bucket.resetAt - now) / 1000));
      const { message } = options;
      return next(new AppError(429, typeof message === 'string' ? message : message(inWords(seconds)), 'TOO_MANY', seconds));
    }

    // Counted on the way in, so many guesses sent at once cannot slip through.
    const counted = bucket;
    counted.count += 1;
    if (options.failuresOnly) {
      res.on('finish', () => {
        if (res.statusCode < 400 || res.statusCode >= 500) counted.count -= 1;
      });
    }
    return next();
  };
}
