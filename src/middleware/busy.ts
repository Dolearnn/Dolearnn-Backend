import type { NextFunction, Request, Response } from 'express';
import { busy } from '../lib/busy';

/*
 * Turns new requests away while too many are still being answered, so a rush
 * slows the site down instead of taking it down for everyone.
 */
const MOST_AT_ONCE = Number(process.env.MAX_REQUESTS_AT_ONCE) || 100;

// The hosting's health check, and payments: never turned away.
const ALWAYS = /^\/(health|billing\/paystack\/webhook)(\/|$)/;
// Quiz answers get twice the room of everything else.
const ANSWERS = /^\/quiz\/attempts\/[^/]+\/(answers|submit)$/;

export function busyGuard(mostAtOnce = MOST_AT_ONCE) {
  let answering = 0;

  return (req: Request, res: Response, next: NextFunction) => {
    if (ALWAYS.test(req.path)) return next();
    if (answering >= (ANSWERS.test(req.path) ? mostAtOnce * 2 : mostAtOnce)) return next(busy());

    answering += 1;
    res.once('close', () => {
      answering -= 1;
    });
    return next();
  };
}
