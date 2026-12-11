import { AsyncLocalStorage } from 'node:async_hooks';
import type { NextFunction, Request, Response } from 'express';

/*
 * The IP address and browser of the request being handled, readable from any
 * service it calls. Product events (src/features/metrics/events.ts) use it to
 * record the learner's device without passing the request down every call.
 */
type RequestContext = { ipAddress: string | null; userAgent: string | null };

const storage = new AsyncLocalStorage<RequestContext>();

export function withRequestContext(req: Request, _res: Response, next: NextFunction) {
  const forwarded = req.header('x-forwarded-for')?.split(',')[0]?.trim();
  storage.run(
    {
      ipAddress: (forwarded || req.ip || null)?.slice(0, 100) ?? null,
      userAgent: req.header('user-agent')?.slice(0, 300) ?? null,
    },
    next,
  );
}

export function currentRequest(): RequestContext {
  return storage.getStore() ?? { ipAddress: null, userAgent: null };
}

/** phone, tablet or desktop, from a browser's user agent. */
export function deviceOf(userAgent: string | null | undefined) {
  if (!userAgent) return 'unknown';
  if (/iPad|Tablet|PlayBook|Silk|(Android(?!.*Mobile))/i.test(userAgent)) return 'tablet';
  if (/Mobi|iPhone|iPod|Android|Opera Mini|IEMobile|BlackBerry/i.test(userAgent)) return 'phone';
  return 'desktop';
}
