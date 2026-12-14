/*
 * Corrections to original questions that may already be live. seed-bank.js only
 * adds questions, so a change to a subject file never reaches a copy that was
 * imported earlier; it applies this list first.
 *
 * `text` is the wording the question was first imported with. Change the subject
 * file in the same way, or the seed will add the new wording as a second question.
 *   newText      the corrected wording
 *   options      { 'old option': 'new option' }
 *   explanation  the corrected explanation
 *   hide: true   turn a live copy back into a draft (nothing is deleted)
 */
const YORUBA = { subject: 'yoruba', exams: ['waec', 'neco', 'jamb'] };
const IRS = { subject: 'irs', exams: ['waec', 'neco', 'jamb', 'post-utme'] };

module.exports = [
  // Found in the review of 2026-12-14 (by Claude, not a human teacher).
  {
    // Sahih Muslim has the hadith from Abu Hurairah as well, so he cannot be a wrong option.
    ...IRS,
    text: 'The well-known Hadith of Jibril on Islam, Iman and Ihsan is narrated in Sahih Muslim by',
    options: { 'Abu Hurairah': "Mu'adh ibn Jabal" },
    explanation:
      'Sahih Muslim opens its Book of Faith with the Hadith of Jibril narrated by Umar ibn al-Khattab. Abu Hurairah also narrated a version of it.',
  },
  {
    // Some areas give Àìná to boys too.
    ...YORUBA,
    text: 'A baby boy born with the umbilical cord around his neck is named',
    options: { Àìná: 'Ìgè' },
    explanation:
      'Òjó is the usual name for such a boy; a girl born the same way is usually Àìná. Ajàyí is born face down and Ìgè feet first.',
  },
  {
    ...YORUBA,
    text: 'The Edì festival in Ilé-Ifẹ̀ remembers the heroine',
    options: { Mọ̀rèmi: 'Mọremí' },
    explanation:
      'Mọremí helped save Ifẹ̀ from raiders and gave up her only son as the price. Èfúnṣetán was a 19th-century Ìyálóde of Ìbàdàn.',
  },
  {
    ...YORUBA,
    text: 'In Yoruba tradition, the ancestor of the Yoruba people whose seat was Ilé-Ifẹ̀ is',
    options: { Mọ̀rèmi: 'Mọremí' },
  },
  {
    ...YORUBA,
    text: 'The proverb "Àgbà kì í wà lọ́jà kí orí ọmọ títún wọ́" means that',
    newText: 'The proverb "Àgbà kì í wà lọ́jà kí orí ọmọ tuntun wọ́" means that',
  },
  {
    ...YORUBA,
    text: 'The proverb "Ọwọ́ ọmọdé kò tó pẹpẹ, tàgbàlagbà kò wọ akèrèngbè" teaches that',
    newText: 'The proverb "Ọwọ́ ọmọdé kò tó pẹpẹ, tàgbàlagbà kò wọ akèrègbè" teaches that',
  },
  {
    ...YORUBA,
    text: 'Kí ni ìtumọ̀ àkànlò èdè "fẹsẹ̀ fẹ"?',
    newText: 'Kí ni ìtumọ̀ àkànlò èdè "fẹsẹ̀ fẹ́ẹ"?',
    explanation: '"What does fẹsẹ̀ fẹ́ẹ mean?" It means to flee or run away. "Olè náà fẹsẹ̀ fẹ́ẹ" = the thief ran away.',
  },
  {
    ...YORUBA,
    text: 'When "kó" (pack) and "aṣọ" (clothes) are spoken together as "kóṣọ", which process has taken place?',
    newText: 'When "fọ" (wash) and "aṣọ" (clothes) are spoken together as "fọṣọ", which process has taken place?',
  },
  // The same question in other words is already in irs.js.
  { ...IRS, text: "How many surahs are in the Qur'an?", hide: true },
  { ...IRS, text: 'The migration of the Prophet from Makkah to Madinah is the', hide: true },
  { ...IRS, text: 'The first caliph after the Prophet was', hide: true },
];
