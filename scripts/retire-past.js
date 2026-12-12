/*
 * Hides past questions that were imported once and have since been reworded or
 * removed. A question's sourceKey comes from its wording, so seed-past.js adds
 * the corrected version as a new question and leaves the old one in place.
 *
 * Only the questions listed in data/past/retired.json are touched. They become
 * DRAFT, not deleted, so learners' past answers to them are kept.
 *
 *   node scripts/retire-past.js            # show what would be hidden
 *   node scripts/retire-past.js --apply    # hide them
 */
require('dotenv').config();
const { PrismaClient, QuestionStatus } = require('@prisma/client');
const retired = require('./data/past/retired.json');

const prisma = new PrismaClient();

async function main() {
  const where = { sourceKey: { in: Object.keys(retired) }, status: QuestionStatus.PUBLISHED };
  const live = await prisma.question.findMany({ where, select: { year: true, text: true }, orderBy: { text: 'asc' } });
  for (const row of live) console.log(`  ${row.year}: ${row.text.replace(/\s+/g, ' ').slice(0, 90)}`);
  if (!process.argv.includes('--apply')) {
    console.log(`${live.length} old questions are live. Nothing was changed; run again with --apply to hide them.`);
    return;
  }
  const { count } = await prisma.question.updateMany({ where, data: { status: QuestionStatus.DRAFT } });
  console.log(`${count} old questions hidden.`);
}

main()
  .catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
