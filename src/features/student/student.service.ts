import { GradeLevel, Prisma, Role } from '@prisma/client';
import { AppError } from '../../lib/http';
import { prisma } from '../../lib/prisma';
import { gradeFromLearnerStage } from '../family/family.service';
import { UTME_ENGLISH_SLUG } from '../quiz/quiz.schemas';
import type { GuestBaselineInput, UpdateLearnerProfileInput } from './student.schemas';

type StudentUser = { id: string; role: Role };

function jsonValue(value: NonNullable<UpdateLearnerProfileInput['guestBaseline']>) {
  return value as Prisma.InputJsonValue;
}

function assertStudent(user: StudentUser) {
  // Accounts created before the single learner account are marked PARENT.
  if (user.role !== Role.STUDENT && user.role !== Role.PARENT) {
    throw new AppError(403, 'This area is for learner accounts');
  }
}

async function profileView(userId: string) {
  const profile = await prisma.learnerProfile.upsert({
    where: { userId },
    create: { userId },
    update: {},
  });

  const subjects = profile.subjectIds.length
    ? await prisma.subject.findMany({
        where: { id: { in: profile.subjectIds }, isActive: true },
        select: { id: true, slug: true, name: true },
        orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
      })
    : [];

  return { ...profile, subjects };
}

export async function getLearnerProfile(user: StudentUser) {
  assertStudent(user);
  return profileView(user.id);
}

const isJamb = (exam: string) => /jamb|utme/i.test(exam) && !/post/i.test(exam);

/**
 * JAMB is Use of English plus exactly three subjects. The rule is applied when
 * JAMB is the only exam chosen; a learner also writing WAEC or NECO takes more
 * subjects than that, so their list is left alone.
 */
export function jambSubjectsProblem(exams: string[], subjectSlugs: string[]) {
  const chosen = [...new Set(exams)];
  if (chosen.length === 0 || !chosen.every(isJamb)) return null;
  if (!subjectSlugs.includes(UTME_ENGLISH_SLUG)) {
    return 'JAMB needs Use of English. Add it, then choose three more subjects.';
  }
  const others = subjectSlugs.length - 1;
  if (others !== 3) {
    return `JAMB is Use of English plus exactly 3 other subjects. You chose ${others}.`;
  }
  return null;
}

/** An exam date must be today or later (Nigerian time) and within three years. */
export function examDateProblem(date: string | null | undefined, now = new Date()) {
  if (!date) return null;
  const today = new Date(now.getTime() + 60 * 60 * 1000).toISOString().slice(0, 10);
  if (date < today) return 'Your exam date has already passed. Choose a date in the future.';
  const latest = `${Number(today.slice(0, 4)) + 3}${today.slice(4)}`;
  if (date > latest) return 'That exam date is too far away. Choose a date within the next three years.';
  return null;
}

export async function updateLearnerProfile(user: StudentUser, input: UpdateLearnerProfileInput) {
  assertStudent(user);

  const uniqueSubjectIds = [...new Set(input.subjectIds)];
  const chosenSubjects = await prisma.subject.findMany({
    where: { id: { in: uniqueSubjectIds }, isActive: true },
    select: { slug: true },
  });
  if (chosenSubjects.length !== uniqueSubjectIds.length) {
    throw new AppError(400, 'One or more selected subjects are unavailable');
  }

  const jambProblem = jambSubjectsProblem(input.externalExams, chosenSubjects.map((subject) => subject.slug));
  if (jambProblem) throw new AppError(400, jambProblem);
  const dateProblem = examDateProblem(input.examDate);
  if (dateProblem) throw new AppError(400, dateProblem);

  await prisma.learnerProfile.upsert({
    where: { userId: user.id },
    create: {
      userId: user.id,
      stage: input.stage,
      externalExams: [...new Set(input.externalExams)],
      subjectIds: uniqueSubjectIds,
      examDate: input.examDate ? new Date(`${input.examDate}T00:00:00.000Z`) : null,
      guestBaseline:
        input.guestBaseline === null
          ? Prisma.JsonNull
          : input.guestBaseline
            ? jsonValue(input.guestBaseline)
            : undefined,
      onboardingCompleted: true,
    },
    update: {
      stage: input.stage,
      externalExams: [...new Set(input.externalExams)],
      subjectIds: uniqueSubjectIds,
      examDate: input.examDate ? new Date(`${input.examDate}T00:00:00.000Z`) : null,
      ...(input.guestBaseline !== undefined
        ? {
            guestBaseline:
              input.guestBaseline === null ? Prisma.JsonNull : jsonValue(input.guestBaseline),
          }
        : {}),
      onboardingCompleted: true,
    },
  });

  // Keep the learner's tutoring profile (if they have one yet) on the same stage,
  // so their tutor sees the right class.
  const grade = gradeFromLearnerStage(input.stage);
  await prisma.student.updateMany({
    where: { parent: { userId: user.id } },
    data: { grade, gradeOther: grade === GradeLevel.OTHER ? 'Not set yet' : null },
  });

  return profileView(user.id);
}

export async function saveGuestBaseline(user: StudentUser, input: GuestBaselineInput) {
  assertStudent(user);
  return prisma.learnerProfile.upsert({
    where: { userId: user.id },
    create: { userId: user.id, guestBaseline: input.guestBaseline },
    update: { guestBaseline: input.guestBaseline },
  });
}
