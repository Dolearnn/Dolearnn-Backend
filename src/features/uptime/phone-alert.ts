import { env } from '../../config/env';

/*
 * Alerts on the developer's phone, through the free ntfy app. The topic is the
 * password: whoever knows it can read the alerts, so it is only ever kept in
 * the hosting's settings, and alerts never name a student.
 * The website sends the "site is down" alert (app/api/watch), as a server that
 * is down cannot.
 */
export type PhoneAlert = { title: string; message: string; urgent?: boolean; tag: string };

export const phoneAlertsOn = () => Boolean(env.ALERT_NTFY_TOPIC);

export async function sendPhoneAlert({ title, message, urgent, tag }: PhoneAlert) {
  if (!env.ALERT_NTFY_TOPIC) return false;
  try {
    const response = await fetch(env.ALERT_NTFY_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(env.ALERT_NTFY_TOKEN ? { Authorization: `Bearer ${env.ALERT_NTFY_TOKEN}` } : {}),
      },
      body: JSON.stringify({
        topic: env.ALERT_NTFY_TOPIC,
        title,
        message,
        tags: [tag],
        priority: urgent ? 5 : 3,
        click: `${env.FRONTEND_URL.replace(/\/$/, '')}/status`,
      }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) console.error(`Phone alert refused with ${response.status}: ${title}`);
    return response.ok;
  } catch (error) {
    console.error(`Phone alert not sent (${(error as Error).message}): ${title}`);
    return false;
  }
}
