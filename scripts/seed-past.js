/*
 * Seeds real past questions from scripts/data/past/<exam>-<subject>.json
 * (built by convert-past-questions.js).
 *
 * Unlike the original bank (seed-bank.js), a past question keeps its year, its
 * option order (A-D, or A-E on older papers) and its diagram, and belongs to
 * one exam only. Safe to re-run: questions carry a stable sourceKey. A question
 * marked "hold" (e.g. its diagram carries another site's watermark) always
 * imports as DRAFT.
 *
 *   node scripts/seed-past.js            # questions go live immediately
 *   node scripts/seed-past.js --draft    # import as DRAFT, publish after review
 */
require('dotenv').config();
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { PrismaClient, QuestionStatus } = require('@prisma/client');
const exams = require('./data/bank/exams');

const prisma = new PrismaClient();
const PAST_DIR = path.join(__dirname, 'data', 'past');
const OPTION_IDS = ['A', 'B', 'C', 'D', 'E'];

function rowHash(row) {
  return crypto
    .createHash('sha1')
    .update([row.year, row.text, ...row.options].join('|'))
    .digest('hex')
    .slice(0, 14);
}

function sourceKey(pack, row) {
  return `past-${pack.exam}-${pack.subject.slug}-${rowHash(row)}`;
}

// The packs came without explanations. Ours are kept beside them, in
// explanations/<exam>-<subject>.json, as { "<row hash>": "explanation" }, so
// re-running the converter never loses them.
function loadExplanations(file) {
  const target = path.join(PAST_DIR, 'explanations', file);
  return fs.existsSync(target) ? JSON.parse(fs.readFileSync(target, 'utf8')) : {};
}

function assertValid(file, pack) {
  const topicSlugs = new Set(pack.topics.map((topic) => topic.slug));
  if (!exams.some((exam) => exam.slug === pack.exam)) throw new Error(`${file}: unknown exam "${pack.exam}"`);
  for (const row of pack.questions) {
    const where = `${file}: ${String(row.text).slice(0, 60)}`;
    if (!topicSlugs.has(row.topic)) throw new Error(`Unknown topic "${row.topic}" in ${where}`);
    if (row.options.length < 4 || row.options.length > OPTION_IDS.length) throw new Error(`Expected 4 or 5 options in ${where}`);
    if (!(row.answer >= 0 && row.answer < row.options.length)) throw new Error(`Bad answer in ${where}`);
    if (row.image && !row.image.startsWith('/question-images/')) throw new Error(`Diagram must be hosted by us in ${where}`);
  }
}

async function main() {
  const status = process.argv.includes('--draft') ? QuestionStatus.DRAFT : QuestionStatus.PUBLISHED;
  // Packs are named <exam>-<subject>.json; held-images.json is the converter's list.
  const files = fs.readdirSync(PAST_DIR).filter((file) => file.endsWith('.json') && file !== 'held-images.json').sort();
  const packs = files.map((file) => ({ file, ...JSON.parse(fs.readFileSync(path.join(PAST_DIR, file), 'utf8')) }));
  // Validate everything before touching the database.
  for (const pack of packs) assertValid(pack.file, pack);

  let inserted = 0;
  for (const pack of packs) {
    const exam = exams.find((item) => item.slug === pack.exam);
    const examRow = await prisma.exam.upsert({ where: { slug: exam.slug }, update: {}, create: exam });
    const subjectRow = await prisma.subject.upsert({
      where: { slug: pack.subject.slug },
      update: {},
      create: pack.subject,
    });

    const topicIds = new Map();
    const existingTopics = await prisma.topic.count({ where: { subjectId: subjectRow.id } });
    for (const [index, topic] of pack.topics.entries()) {
      const topicRow = await prisma.topic.upsert({
        where: { subjectId_slug: { subjectId: subjectRow.id, slug: topic.slug } },
        update: {},
        create: { subjectId: subjectRow.id, slug: topic.slug, name: topic.name, sortOrder: existingTopics + index },
      });
      topicIds.set(topic.slug, topicRow.id);
    }

    const explanations = loadExplanations(pack.file);
    const data = pack.questions.map((row) => ({
      sourceKey: sourceKey(pack, row),
      examId: examRow.id,
      subjectId: subjectRow.id,
      topicId: topicIds.get(row.topic),
      year: row.year ?? null,
      text: row.text,
      imageUrl: row.image ?? null,
      options: row.options.map((text, i) => ({ id: OPTION_IDS[i], text })),
      correctOptionId: OPTION_IDS[row.answer],
      explanation: row.explanation ?? explanations[rowHash(row)] ?? null,
      status: row.hold ? QuestionStatus.DRAFT : status,
    }));

    let added = 0;
    for (let start = 0; start < data.length; start += 500) {
      const result = await prisma.question.createMany({ data: data.slice(start, start + 500), skipDuplicates: true });
      added += result.count;
    }
    inserted += added;

    // A diagram redrawn since an earlier run: point the question that is
    // already in the database at the new file and, if it was a draft waiting
    // for that, give it the status it would get today.
    const withDiagram = new Map(data.filter((row) => row.imageUrl).map((row) => [row.sourceKey, row]));
    const stored = await prisma.question.findMany({
      where: { sourceKey: { in: [...withDiagram.keys()] } },
      select: { id: true, sourceKey: true, imageUrl: true, status: true },
    });
    let redrawn = 0;
    for (const row of stored) {
      const next = withDiagram.get(row.sourceKey);
      if (row.imageUrl === next.imageUrl) continue;
      await prisma.question.update({
        where: { id: row.id },
        data: { imageUrl: next.imageUrl, ...(row.status === QuestionStatus.DRAFT ? { status: next.status } : {}) },
      });
      redrawn += 1;
    }
    if (redrawn) console.log(`  ${pack.file}: ${redrawn} existing questions switched to their redrawn diagram`);

    // A picture the pack no longer has (it belonged to another question): take
    // it off the question already in the database. Pictures added in admin stay.
    const withoutDiagram = data.filter((row) => !row.imageUrl).map((row) => row.sourceKey);
    const cleared = await prisma.question.updateMany({
      where: { sourceKey: { in: withoutDiagram }, imageUrl: { startsWith: '/question-images/' } },
      data: { imageUrl: null },
    });
    if (cleared.count) console.log(`  ${pack.file}: ${cleared.count} existing questions had a wrong diagram removed`);

    // An explanation written since an earlier run: add it to the question
    // already in the database, unless that one has an explanation of its own.
    const explained = new Map(data.filter((row) => row.explanation).map((row) => [row.sourceKey, row.explanation]));
    const unexplained = await prisma.question.findMany({
      where: { subjectId: subjectRow.id, examId: examRow.id, explanation: null, sourceKey: { startsWith: 'past-' } },
      select: { id: true, sourceKey: true },
    });
    let filled = 0;
    for (const row of unexplained) {
      const explanation = explained.get(row.sourceKey);
      if (!explanation) continue;
      await prisma.question.update({ where: { id: row.id }, data: { explanation } });
      filled += 1;
    }
    if (filled) console.log(`  ${pack.file}: ${filled} existing questions given an explanation`);

    // --replace-explanations: make every past question already in the database
    // carry the explanation this run would give it (ours, or none), replacing
    // one that was imported from the source site.
    if (process.argv.includes('--replace-explanations')) {
      const wanted = new Map(data.map((row) => [row.sourceKey, row.explanation]));
      const existing = await prisma.question.findMany({
        where: { subjectId: subjectRow.id, examId: examRow.id, sourceKey: { startsWith: 'past-' } },
        select: { id: true, sourceKey: true, explanation: true },
      });
      let replaced = 0;
      for (const row of existing) {
        if (!wanted.has(row.sourceKey) || wanted.get(row.sourceKey) === row.explanation) continue;
        await prisma.question.update({ where: { id: row.id }, data: { explanation: wanted.get(row.sourceKey) } });
        replaced += 1;
      }
      if (replaced) console.log(`  ${pack.file}: ${replaced} existing questions had their explanation replaced`);
    }

    const onHold = pack.questions.filter((row) => row.hold).length;
    console.log(
      `  ${pack.file} -> ${pack.subject.name} [${exam.name}]: ${added} new / ${data.length - added} already present` +
        (onHold ? ` (${onHold} kept as drafts: watermarked diagram)` : ''),
    );
  }

  console.log(`\nPast question seed complete: ${inserted} inserted (${status}).`);
  console.log('Servers cache the catalog for up to 5 minutes, so new content can take that long to appear.');
}

main()
  .catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
