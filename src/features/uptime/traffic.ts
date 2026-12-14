import type { NextFunction, Request, Response } from 'express';

/*
 * How the last hour went, minute by minute, kept in memory: how many requests,
 * how many failed, how many were turned away, and how long answers took.
 */
type Minute = { requests: number; errors: number; turnedAway: number; times: number[] };

const MINUTE_MS = 60_000;
const KEEP_MINUTES = 60;
// Enough to judge a minute by, however busy it is.
const MOST_TIMES = 1000;
const minutes = new Map<number, Minute>();

// The hosting's own checks say nothing about what students see.
const NOT_COUNTED = /^\/health(\/|$)/;
// Waiting for the AI is expected to take long.
const NOT_TIMED = /\/(explain|diagnosis|analyst)(\/|$)/;

function thisMinute() {
  const at = Math.floor(Date.now() / MINUTE_MS);
  let minute = minutes.get(at);
  if (!minute) {
    minute = { requests: 0, errors: 0, turnedAway: 0, times: [] };
    minutes.set(at, minute);
    for (const key of minutes.keys()) if (key <= at - KEEP_MINUTES) minutes.delete(key);
  }
  return minute;
}

/** Something failed on our side. Called where every error passes, so a failed part of a page counts too. */
export function noteError() {
  thisMinute().errors += 1;
}

export function noteTurnedAway() {
  thisMinute().turnedAway += 1;
}

export function countTraffic(req: Request, res: Response, next: NextFunction) {
  const { path } = req;
  if (NOT_COUNTED.test(path)) return next();
  const started = Date.now();
  res.on('finish', () => {
    const minute = thisMinute();
    minute.requests += 1;
    if (res.statusCode !== 503 && !NOT_TIMED.test(path) && minute.times.length < MOST_TIMES) minute.times.push(Date.now() - started);
  });
  return next();
}

export type Traffic = {
  requests: number;
  errors: number;
  turnedAway: number;
  timed: number;
  // 95 of every 100 answers were faster than this; null with nothing to go by.
  slowMs: number | null;
};

/** The last few minutes together, the current one included. */
export function trafficOver(lastMinutes: number): Traffic {
  const now = Math.floor(Date.now() / MINUTE_MS);
  const recent = [...minutes].filter(([at]) => at > now - lastMinutes).map(([, minute]) => minute);
  const sum = (key: 'requests' | 'errors' | 'turnedAway') => recent.reduce((total, minute) => total + minute[key], 0);
  const times = recent.flatMap((minute) => minute.times).sort((a, b) => a - b);
  return {
    requests: sum('requests'),
    errors: sum('errors'),
    turnedAway: sum('turnedAway'),
    timed: times.length,
    slowMs: times.length > 0 ? times[Math.ceil(times.length * 0.95) - 1] : null,
  };
}

export const forgetTraffic = () => minutes.clear();
