/*
 * Email addresses as people mistype them. The same list is on the sign-up form
 * (Dolearnn-Frontend/lib/email-typo.ts), which only helps new accounts.
 */
const DOMAIN_FIXES: Record<string, string> = {
  'gmil.com': 'gmail.com',
  'gmall.com': 'gmail.com',
  'gmai.com': 'gmail.com',
  'gmial.com': 'gmail.com',
  'gmal.com': 'gmail.com',
  'gmaill.com': 'gmail.com',
  'gnail.com': 'gmail.com',
  'gamil.com': 'gmail.com',
  'gmail.co': 'gmail.com',
  'gmail.cm': 'gmail.com',
  'gmail.con': 'gmail.com',
  'gmail.comm': 'gmail.com',
  'yaho.com': 'yahoo.com',
  'yahooo.com': 'yahoo.com',
  'yhoo.com': 'yahoo.com',
  'yahoo.co': 'yahoo.com',
  'yahoo.con': 'yahoo.com',
  'outlok.com': 'outlook.com',
  'outloo.com': 'outlook.com',
  'outlook.co': 'outlook.com',
  'outlook.con': 'outlook.com',
  'hotmial.com': 'hotmail.com',
  'hotmal.com': 'hotmail.com',
  'hotmail.con': 'hotmail.com',
  'iclod.com': 'icloud.com',
  'icloud.con': 'icloud.com',
};

export const normalizeEmail = (email: string) => email.trim().toLowerCase();

function split(email: string) {
  const value = normalizeEmail(email);
  const at = value.lastIndexOf('@');
  return { name: value.slice(0, at), domain: value.slice(at + 1) };
}

/** The email with its domain corrected, or null when the domain looks fine. */
export function suggestEmail(email: string) {
  const { name, domain } = split(email);
  const fixed = DOMAIN_FIXES[domain];
  return name && fixed ? `${name}@${fixed}` : null;
}

/** The inbox an address was meant to reach: ada.obi@gmil.com and adaobi+x@gmail.com are the same one. */
export function inboxOf(email: string) {
  const { name, domain } = split(suggestEmail(email) ?? email);
  if (domain !== 'gmail.com') return `${name}@${domain}`;
  return `${name.split('+')[0].replace(/\./g, '')}@${domain}`;
}
