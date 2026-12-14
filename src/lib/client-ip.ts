import type { Request } from 'express';

/**
 * The address a request came from. Anyone can send an X-Forwarded-For header,
 * so the one Cloudflare sets itself (it stands in front of Render) comes first.
 */
export function clientIp(req: Request) {
  return req.header('cf-connecting-ip')?.trim() || req.header('x-forwarded-for')?.split(',')[0]?.trim() || req.ip || null;
}
