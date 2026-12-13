import { z } from 'zod';
import { currentRequest, deviceOf } from '../../lib/request-context';

/*
 * Where a learner came from. The site remembers the first visit's UTM tags,
 * referring site and landing page, and sends them with the sign-up.
 */
const tag = z
  .string()
  .trim()
  .max(100)
  .transform((value) => value.toLowerCase() || undefined)
  .optional();

export const signupSourceSchema = z
  .object({
    utmSource: tag,
    utmMedium: tag,
    utmCampaign: tag,
    // The code of the learner whose link was followed.
    ref: z
      .string()
      .trim()
      .toUpperCase()
      .regex(/^[A-Z0-9]{4,12}$/)
      .optional()
      .catch(undefined),
    // The referring site's host only, e.g. "l.facebook.com".
    referrer: z.string().trim().max(200).optional(),
    landingPath: z.string().trim().max(300).regex(/^\//).optional(),
  })
  .optional()
  .catch(undefined);

export type SignupSourceInput = z.infer<typeof signupSourceSchema>;

// Referring sites we can name; anything else is reported by its host.
const KNOWN_REFERRERS: Array<[RegExp, string]> = [
  [/(^|\.)whatsapp\.(com|net)$|^wa\.me$/, 'whatsapp'],
  [/(^|\.)facebook\.com$|^fb\.me$/, 'facebook'],
  [/(^|\.)instagram\.com$/, 'instagram'],
  [/(^|\.)tiktok\.com$/, 'tiktok'],
  [/(^|\.)(twitter|x)\.com$|^t\.co$/, 'x'],
  [/(^|\.)google\./, 'google'],
  [/(^|\.)bing\.com$/, 'bing'],
  [/(^|\.)youtube\.com$/, 'youtube'],
  [/(^|\.)linkedin\.com$/, 'linkedin'],
  [/(^|\.)telegram\.(org|me)$|^t\.me$/, 'telegram'],
];

function hostOf(referrer: string | undefined) {
  if (!referrer) return undefined;
  try {
    return new URL(referrer.includes('://') ? referrer : `https://${referrer}`).hostname.replace(/^www\./, '').toLowerCase();
  } catch {
    return undefined;
  }
}

/** The short label reports group by: utm_source, else the referring site, else "direct". */
export function sourceLabel(input: SignupSourceInput) {
  if (input?.utmSource) return input.utmSource.slice(0, 40);
  const host = hostOf(input?.referrer);
  if (!host || /(^|\.)dolearnn\.com$|^localhost$/.test(host)) return 'direct';
  return KNOWN_REFERRERS.find(([pattern]) => pattern.test(host))?.[1] ?? host.slice(0, 40);
}

/** The User columns to set when an account is created. */
export function signupFields(email: string, input: SignupSourceInput) {
  return {
    isTest: /@example\.com$/i.test(email),
    signupSource: sourceLabel(input),
    utmSource: input?.utmSource ?? null,
    utmMedium: input?.utmMedium ?? null,
    utmCampaign: input?.utmCampaign ?? null,
    signupReferrer: hostOf(input?.referrer) ?? null,
    signupLandingPath: input?.landingPath?.split('?')[0] ?? null,
    signupDevice: deviceOf(currentRequest().userAgent),
  };
}
