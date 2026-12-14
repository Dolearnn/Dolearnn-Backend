import { Prisma, Role } from '@prisma/client';

/*
 * Who counts as a learner in every admin number: learner accounts (role
 * STUDENT, or PARENT from before single accounts), never staff, teachers,
 * accounts marked isTest, or duplicates merged into another account.
 */
export const LEARNER_ROLES = [Role.STUDENT, Role.PARENT];

export const learnerWhere: Prisma.UserWhereInput = { role: { in: LEARNER_ROLES }, isTest: false, mergedIntoId: null };

/** The same rule in SQL, for a "User" row aliased u. */
export const learnerSql = Prisma.sql`u."role" IN ('STUDENT', 'PARENT') AND NOT u."isTest" AND u."mergedIntoId" IS NULL`;
