import { Role } from '@prisma/client';
import { AppError } from '../../lib/http';
import { errorResponse } from '../../middleware/error';
import { listMyBattles } from '../arena/arena.service';
import { getMyBilling } from '../billing/billing.service';
import { ambassadorView } from '../ambassadors/ambassadors.service';
import { inviteSummary } from '../billing/pro-bonus';
import { getMyClass, myClasses } from '../classes/classes.service';
import { getDailyLeaderboard, getDailyState, learnerIdentity, suggestDailyNickname } from '../daily/daily.service';
import {
  familySessionCreditSummary,
  listBookingRequests,
  listFamilyPayments,
  listFamilySessions,
  listStudents,
} from '../family/family.service';
import { inviteCodeFor } from '../invites/invites.service';
import { listNotifications } from '../notifications/notification.service';
import { getAchievements } from '../quiz/quiz-achievements.service';
import { getRewards } from '../quiz/quiz-rewards.service';
import { getAttempt, getPracticeOverview, getProgress } from '../quiz/quiz.service';
import { getReminderSetting } from '../reminders/reminders.service';
import { getLearnerProfile } from '../student/student.service';
import { getMyParentReport } from '../week/parent-report';
import { getMyWeek } from '../week/week.service';

/*
 * Everything a page shows, in one call. A page names the parts it needs by the
 * path each one also has on its own, and the answers are exactly what those
 * paths send. One part failing does not take the others with it.
 */
export type PageUser = NonNullable<Express.Request['user']>;
type Extra = { guestKey?: string };
type Part = (user: PageUser, extra: Extra) => Promise<unknown>;

const families = (load: Part): Part => (user, extra) => {
  if (user.role !== Role.STUDENT && user.role !== Role.PARENT) {
    throw new AppError(403, 'You do not have permission to do this');
  }
  return load(user, extra);
};

const PARTS: Record<string, Part> = {
  '/arena/challenges': (user) => listMyBattles(user),
  '/billing/me': (user) => getMyBilling(user),
  '/classes/mine': (user) => myClasses(user.id),
  '/daily': (user, { guestKey }) => getDailyState(learnerIdentity(user, guestKey)),
  '/daily/leaderboard': (user) => getDailyLeaderboard(learnerIdentity(user).userId),
  '/daily/nickname/suggestion': families((user) => suggestDailyNickname(user.id)),
  '/family/booking-requests': families(async (user) => ({ requests: await listBookingRequests(user.id, user.role) })),
  '/family/payments': families(async (user) => ({ payments: await listFamilyPayments(user.id, user.role) })),
  '/family/session-credits': families(async (user) => ({ credits: await familySessionCreditSummary(user.id, user.role) })),
  '/family/sessions': families(async (user) => ({ sessions: await listFamilySessions(user.id, user.role) })),
  '/family/students': families(async (user) => ({ students: await listStudents(user.id, user.role) })),
  '/notifications': async (user) => ({ notifications: await listNotifications(user.id) }),
  '/quiz/achievements': (user) => getAchievements(user, {}),
  '/quiz/overview': (user) => getPracticeOverview(user, {}),
  '/quiz/progress': (user) => getProgress(user, {}),
  '/quiz/rewards': (user) => getRewards(user, {}),
  '/student/invites': async (user) => {
    const [code, summary, ambassador] = await Promise.all([inviteCodeFor(user.id), inviteSummary(user.id), ambassadorView(user.id)]);
    return { code, ...summary, ambassador };
  },
  '/student/me': async (user) => ({ profile: await getLearnerProfile(user) }),
  '/student/reminders': (user) => getReminderSetting(user.id),
  '/student/week': async (user) => ({ week: await getMyWeek(user) }),
  '/student/week/parent-report': async (user) => ({ parentReport: await getMyParentReport(user) }),
};

// Parts about one thing, named by its id.
const ONE: Array<[RegExp, (user: PageUser, id: string) => Promise<unknown>]> = [
  [/^\/quiz\/attempts\/([\w-]{1,64})$/, (user, id) => getAttempt(user, id)],
  [/^\/classes\/([\w-]{1,64})$/, (user, id) => getMyClass(user.id, id)],
];

function findPart(path: string): Part | null {
  if (Object.hasOwn(PARTS, path)) return PARTS[path];
  for (const [pattern, load] of ONE) {
    const match = pattern.exec(path);
    if (match) return (user) => load(user, match[1]);
  }
  return null;
}

const SLOW_PART_MS = 800;

export async function loadPageData(user: PageUser, paths: string[], extra: Extra) {
  const answers = await Promise.all(
    [...new Set(paths)].map(async (path) => {
      const started = Date.now();
      try {
        const load = findPart(path);
        if (!load) throw new AppError(404, `Not a page part: ${path}`);
        return [path, { status: 200, data: await load(user, extra) }] as const;
      } catch (error) {
        const { status, body } = errorResponse(error);
        return [path, { status, data: body }] as const;
      } finally {
        const ms = Date.now() - started;
        // The pattern, not the path, so no ids reach the logs.
        if (ms >= SLOW_PART_MS) console.warn(`[slow] page part ${path in PARTS ? path : 'one item'} in ${ms}ms`);
      }
    }),
  );
  return { parts: Object.fromEntries(answers) };
}
