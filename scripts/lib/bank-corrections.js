const corrections = require('../data/bank/corrections');
const { stableKey } = require('./question-rows');

// The update that brings a stored question in line with a correction, or null
// when there is nothing left to change. Options keep their places and letters,
// so answers already given by students still point at the same choice.
function changesFor(question, correction, newKey) {
  const renames = correction.options ?? {};
  const isOldWording = question.text === correction.text && Boolean(correction.newText);
  const hasOldOption = question.options.some((option) => option.text in renames);
  if (!isOldWording && !hasOldOption) return null;
  return {
    ...(isOldWording && { text: correction.newText, sourceKey: newKey }),
    ...(hasOldOption && {
      options: question.options.map((option) => ({ ...option, text: renames[option.text] ?? option.text })),
    }),
    ...(correction.explanation && { explanation: correction.explanation }),
  };
}

/** Applies data/bank/corrections.js to questions already in the database. Safe to repeat. */
async function applyBankCorrections(prisma) {
  let corrected = 0;
  let hidden = 0;
  const hide = async (sourceKeys) => {
    const { count } = await prisma.question.updateMany({
      where: { sourceKey: { in: sourceKeys }, status: 'PUBLISHED' },
      data: { status: 'DRAFT' },
    });
    hidden += count;
  };

  for (const correction of corrections) {
    const keysFor = (text) => correction.exams.map((exam) => stableKey(`bank-${exam}`, correction.subject, text));
    const oldKeys = keysFor(correction.text);
    if (correction.hide) {
      await hide(oldKeys);
      continue;
    }

    const newKeys = keysFor(correction.newText ?? correction.text);
    const stored = await prisma.question.findMany({ where: { sourceKey: { in: [...oldKeys, ...newKeys] } } });
    const storedKeys = new Set(stored.map((question) => question.sourceKey));
    for (const question of stored) {
      const newKey = newKeys[oldKeys.indexOf(question.sourceKey)];
      // The corrected wording is already in: the old copy would be its twin.
      if (newKey && newKey !== question.sourceKey && storedKeys.has(newKey)) {
        await hide([question.sourceKey]);
        continue;
      }
      const data = changesFor(question, correction, newKey);
      if (!data) continue;
      await prisma.question.update({ where: { id: question.id }, data });
      corrected += 1;
    }
  }
  return { corrected, hidden };
}

module.exports = { applyBankCorrections };
