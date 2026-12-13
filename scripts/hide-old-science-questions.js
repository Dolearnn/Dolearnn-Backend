/*
 * Hides the first, text-only original Physics and Chemistry questions from
 * JAMB learners, now that JAMB has the real past questions and our own diagram
 * questions. Nothing is deleted: the questions become DRAFT, so past quiz
 * results that used them stay intact and an admin can publish any of them
 * again from admin > Question bank.
 *
 * Left alone: past questions, every question with a diagram, the originals written
 * later to the past-paper standard (batches 30 and 31), questions typed in by an admin, and the other exams (WAEC, NECO, Post-UTME, IGCSE), which have no
 * past questions to take their place.
 *
 *   node scripts/hide-old-science-questions.js --dry-run   # only count
 *   node scripts/hide-old-science-questions.js
 */
require('dotenv').config();
const { PrismaClient, QuestionStatus } = require('@prisma/client');
const { stableKey } = require('./lib/question-rows');

const prisma = new PrismaClient();
const SUBJECTS = ['physics', 'chemistry'];
// Newer text-only originals that stay live.
const KEEP = [require('./data/bank/subjects/jamb-batch-30-physics'), require('./data/bank/subjects/jamb-batch-31-chemistry')].flatMap(
  (file) => file.questions.map(([, text]) => stableKey('bank-jamb', file.slug, text)),
);

async function main() {
  const dryRun = process.argv.includes('--dry-run');
  const exam = await prisma.exam.findUnique({ where: { slug: 'jamb' } });
  if (!exam) throw new Error('No JAMB exam in this database.');

  for (const slug of SUBJECTS) {
    const subject = await prisma.subject.findUnique({ where: { slug } });
    if (!subject) continue;
    const inSubject = { examId: exam.id, subjectId: subject.id, status: QuestionStatus.PUBLISHED };
    const old = {
      ...inSubject,
      imageUrl: null,
      // 'bank-jamb-' is the shared bank's copy for JAMB; 'jamb-' the first JAMB seed.
      OR: [{ sourceKey: { startsWith: 'bank-jamb-' } }, { sourceKey: { startsWith: 'jamb-' } }],
      sourceKey: { notIn: KEEP },
    };
    const [live, toHide] = await Promise.all([
      prisma.question.count({ where: inSubject }),
      prisma.question.count({ where: old }),
    ]);
    // Never empty a subject: only hide when plenty of other questions stay live.
    if (live - toHide < 500) {
      console.log(`  ${subject.name}: skipped. Only ${live - toHide} questions would stay live; run "npm run seed:past" first.`);
      continue;
    }
    if (!dryRun) await prisma.question.updateMany({ where: old, data: { status: QuestionStatus.DRAFT } });
    console.log(`  ${subject.name}: ${toHide} old questions ${dryRun ? 'would be' : 'now'} hidden, ${live - toHide} stay live.`);
  }
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
