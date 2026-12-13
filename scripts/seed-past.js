/*
 * Seeds real past questions from scripts/data/past/<exam>-<subject>.json
 * (built by convert-past-questions.js).
 * jamb-<subject>-pictures.json holds questions the source packs left out (most need a picture),
 * written by hand with our own drawings, so a converter re-run never loses them.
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
const { QuestionStatus } = require('@prisma/client');
const exams = require('./data/bank/exams');
const { createSeedClient, setExplanations } = require('./lib/seed-db');

const prisma = createSeedClient();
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

// The source's marked answers are not always right. Ours are kept in
// corrections/<exam>-<subject>.json, keyed by the same row hash (taken from the
// text as collected, so a correction never makes a second question):
//   { "<row hash>": { "was": "B", "answer": "C", "text": "...", "options": ["..."], "dropImage": true, "hide": true, "why": "..." } }
// "was" is the source's answer; "text" and "options" mend misprints;
// "before" and "beforeOptions" are what an earlier version of the correction gave;
// "image" gives a picture the pack left out; "restore" publishes again a question an
// earlier version of the correction hid, at the moment it is mended;
// "dropImage" takes off a picture that belongs to another question; "hide" keeps
// a question that cannot be answered as published out of students' sight, and
// "hide": "always" does so even if the question was changed after it was imported.
function loadCorrections(file) {
  const target = path.join(PAST_DIR, 'corrections', file);
  return fs.existsSync(target) ? JSON.parse(fs.readFileSync(target, 'utf8')) : {};
}

function assertCorrections(file, pack, corrections) {
  const rows = new Map(pack.questions.map((row) => [rowHash(row), row]));
  for (const [hash, fix] of Object.entries(corrections)) {
    const row = rows.get(hash);
    if (!row) throw new Error(`corrections/${file}: no question ${hash}`);
    if (fix.was !== OPTION_IDS[row.answer]) throw new Error(`corrections/${file}: ${hash} is marked ${OPTION_IDS[row.answer]}, not ${fix.was}`);
    if (fix.answer && !OPTION_IDS.slice(0, row.options.length).includes(fix.answer)) throw new Error(`corrections/${file}: bad answer for ${hash}`);
    if (fix.image && !fix.image.startsWith('/question-images/')) throw new Error(`corrections/${file}: diagram of ${hash} must be hosted by us`);
    if (fix.options && fix.options.length !== row.options.length) throw new Error(`corrections/${file}: wrong number of options for ${hash}`);
  }
}

const toOptions = (texts) => texts.map((text, i) => ({ id: OPTION_IDS[i], text }));
const sameOptions = (stored, texts) =>
  Array.isArray(stored) && stored.length === texts.length && stored.every((option, i) => option.id === OPTION_IDS[i] && option.text === texts[i]);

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
  const files = fs.readdirSync(PAST_DIR).filter((file) => /^jamb-.*\.json$/.test(file)).sort();
  const packs = files.map((file) => ({ file, ...JSON.parse(fs.readFileSync(path.join(PAST_DIR, file), 'utf8')) }));
  // Validate everything before touching the database.
  for (const pack of packs) {
    assertValid(pack.file, pack);
    pack.corrections = loadCorrections(pack.file);
    assertCorrections(pack.file, pack, pack.corrections);
  }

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
    const { corrections } = pack;
    const data = pack.questions.map((row) => ({ row, fix: corrections[rowHash(row)] ?? {} })).map(({ row, fix }) => ({
      sourceKey: sourceKey(pack, row),
      examId: examRow.id,
      subjectId: subjectRow.id,
      topicId: topicIds.get(row.topic),
      year: row.year ?? null,
      text: fix.text ?? row.text,
      imageUrl: fix.dropImage ? null : (fix.image ?? row.image ?? null),
      options: toOptions(fix.options ?? row.options),
      correctOptionId: fix.answer ?? OPTION_IDS[row.answer],
      explanation: row.explanation ?? explanations[rowHash(row)] ?? null,
      status: row.hold || fix.hide ? QuestionStatus.DRAFT : status,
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

    // A correction made since an earlier run: apply it to the question already in
    // the database, but only where that still has what the source gave, so a
    // change made in admin is never undone.
    const corrected = new Map(
      pack.questions.filter((row) => corrections[rowHash(row)]).map((row) => [sourceKey(pack, row), { row, fix: corrections[rowHash(row)] }]),
    );
    const uncorrected = await prisma.question.findMany({
      where: { sourceKey: { in: [...corrected.keys()] } },
      select: { id: true, sourceKey: true, text: true, options: true, correctOptionId: true, status: true, createdAt: true, updatedAt: true },
    });
    const changes = { answers: 0, misprints: 0, hidden: 0, restored: 0 };
    for (const stored of uncorrected) {
      const { row, fix } = corrected.get(stored.sourceKey);
      const change = {};
      if (fix.answer && fix.answer !== fix.was && stored.correctOptionId === fix.was) {
        change.correctOptionId = fix.answer;
        changes.answers += 1;
      }
      const mendText = fix.text && fix.text !== stored.text && [row.text, fix.before].includes(stored.text);
      const mendOptions = fix.options && !sameOptions(stored.options, fix.options) &&
        [row.options, fix.beforeOptions].some((texts) => texts && sameOptions(stored.options, texts));
      if (mendText) change.text = fix.text;
      if (mendOptions) change.options = toOptions(fix.options);
      if (mendText || mendOptions) changes.misprints += 1;
      if (fix.restore && (mendText || mendOptions) && stored.status === QuestionStatus.DRAFT && status === QuestionStatus.PUBLISHED) {
        change.status = status;
        changes.restored += 1;
      }
      // Never touched since it was imported; one published again in admin stays.
      const untouched = Math.abs(stored.updatedAt - stored.createdAt) < 5 * 60 * 1000;
      if (fix.hide && stored.status === QuestionStatus.PUBLISHED && (untouched || fix.hide === 'always')) {
        change.status = QuestionStatus.DRAFT;
        changes.hidden += 1;
      }
      if (Object.keys(change).length) await prisma.question.update({ where: { id: stored.id }, data: change });
    }
    if (changes.answers) console.log(`  ${pack.file}: ${changes.answers} existing questions had a wrong answer corrected`);
    if (changes.misprints) console.log(`  ${pack.file}: ${changes.misprints} existing questions had a misprint mended`);
    if (changes.restored) console.log(`  ${pack.file}: ${changes.restored} existing questions completed and published again`);
    if (changes.hidden) console.log(`  ${pack.file}: ${changes.hidden} existing questions hidden (cannot be answered as published)`);

    // An explanation written since an earlier run: add it to the question
    // already in the database, unless that one has an explanation of its own.
    const explained = new Map(data.filter((row) => row.explanation).map((row) => [row.sourceKey, row.explanation]));
    const unexplained = await prisma.question.findMany({
      where: { subjectId: subjectRow.id, examId: examRow.id, explanation: null, sourceKey: { startsWith: 'past-' } },
      select: { id: true, sourceKey: true },
    });
    const toFill = unexplained
      .filter((row) => explained.has(row.sourceKey))
      .map((row) => ({ id: row.id, explanation: explained.get(row.sourceKey) }));
    await setExplanations(prisma, toFill);
    if (toFill.length) console.log(`  ${pack.file}: ${toFill.length} existing questions given an explanation`);

    // --replace-explanations: make every past question already in the database
    // carry the explanation this run would give it (ours, or none), replacing
    // one that was imported from the source site.
    if (process.argv.includes('--replace-explanations')) {
      const wanted = new Map(data.map((row) => [row.sourceKey, row.explanation]));
      const existing = await prisma.question.findMany({
        where: { subjectId: subjectRow.id, examId: examRow.id, sourceKey: { startsWith: 'past-' } },
        select: { id: true, sourceKey: true, explanation: true },
      });
      const toReplace = existing
        .filter((row) => wanted.has(row.sourceKey) && wanted.get(row.sourceKey) !== row.explanation)
        .map((row) => ({ id: row.id, explanation: wanted.get(row.sourceKey) }));
      await setExplanations(prisma, toReplace);
      if (toReplace.length) console.log(`  ${pack.file}: ${toReplace.length} existing questions had their explanation replaced`);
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
