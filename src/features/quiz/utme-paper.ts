/*
 * How a full JAMB UTME paper is put together. Use of English follows the
 * structure printed in JAMB's syllabus: whole passages with all their
 * questions, the current reading text only, and a set number from each part.
 * Other subjects get a fair spread of topics and of questions with diagrams.
 */

import { SET_BOOK_SHARES, type LiteratureSource } from './utme-literature';

export type PoolQuestion = {
  id: string;
  topicId: string;
  hasPicture?: boolean;
  // Use of English only: which part of the paper it suits, and its passage.
  part?: EnglishPart;
  passage?: string;
  // The gap a cloze question fills, so its questions stay in order.
  gap?: number;
  // Literature in English only: the set book it is on, if any.
  source?: LiteratureSource;
};

export type EnglishPart =
  | 'comprehension'
  | 'cloze'
  | 'reading-text'
  | 'old-reading-text'
  | 'sentence-interpretation'
  | 'antonyms'
  | 'synonyms'
  | 'grammar'
  | 'vowels'
  | 'consonants'
  | 'rhymes'
  | 'word-stress'
  | 'emphatic-stress'
  | 'other';

// The novel JAMB set for the 2027 UTME. Change this when JAMB changes it:
// questions on earlier novels stay in practice but leave the full paper.
const READING_TEXT = /wounds to wings/i;

const COMPREHENSION_QUESTIONS = 5;
const CLOZE_QUESTIONS = 10;

// The parts after the two passages, in the order of the real paper.
const SINGLE_PARTS: Array<[EnglishPart, number]> = [
  ['reading-text', 10],
  ['sentence-interpretation', 5],
  ['antonyms', 5],
  ['synonyms', 5],
  ['grammar', 10],
  ['vowels', 2],
  ['consonants', 2],
  ['rhymes', 2],
  ['word-stress', 2],
  ['emphatic-stress', 2],
];

// A comprehension question shorter than this does not carry its passage.
const PASSAGE_MIN_LENGTH = 450;

function passageKey(text: string) {
  const words = text.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  // Skips the instruction at the top and stops well before the question itself.
  return words.slice(120, 280);
}

// "....7....", "--7--", "[7]" inside the passage, and "the gap labelled 7" at its end.
const NUMBERED_GAP = /[.\-_[(\u2026]{1,}\s*\d{1,2}\s*[.\-_\])\u2026]{1,}/g;
const ASKS_FOR_GAP = /\b(gap|numbered|question number|labelled)\b[^\d]*(\d{1,2})/i;

function clozeGap(text: string): number | null {
  const tail = text.trim().slice(-130);
  const asked = tail.match(ASKS_FOR_GAP);
  if (asked) return Number(asked[2]);
  if ((text.match(NUMBERED_GAP)?.length ?? 0) < 5) return null;
  const last = tail.match(/(\d{1,2})\D*$/);
  return last ? Number(last[1]) : 0;
}

/** Which part of the Use of English paper a question suits. */
export function englishPart(topicSlug: string, text: string): Pick<PoolQuestion, 'part' | 'passage' | 'gap'> {
  const plain = text.replace(/\u0332/g, '');
  if (topicSlug === 'prescribed-text' || /this question is based on .{0,80}(novel|book|wounds to wings)/i.test(plain)) {
    return { part: READING_TEXT.test(plain) ? 'reading-text' : 'old-reading-text' };
  }
  if (topicSlug === 'comprehension') {
    if (text.length < PASSAGE_MIN_LENGTH) return { part: 'other' };
    const gap = clozeGap(plain);
    const passage = passageKey(plain);
    return gap === null ? { part: 'comprehension', passage } : { part: 'cloze', passage, gap };
  }
  if (topicSlug === 'sentence-interpretation') return { part: 'sentence-interpretation' };
  if (topicSlug === 'grammar-structure') return { part: 'grammar' };
  if (topicSlug === 'vocabulary') {
    if (/opposite|antonym/i.test(plain)) return { part: 'antonyms' };
    if (/nearest|closest|same meaning|similar in meaning|synonym/i.test(plain)) return { part: 'synonyms' };
    return { part: 'other' };
  }
  if (topicSlug === 'oral-english') {
    if (/emphatic|emphasis|capital letters has the|word in capital|relates?\b.*\bsentence|given sentence/i.test(plain)) return { part: 'emphatic-stress' };
    if (/rhyme/i.test(plain)) return { part: 'rhymes' };
    if (/stress/i.test(plain)) return { part: 'word-stress' };
    if (/consonant/i.test(plain)) return { part: 'consonants' };
    if (/vowel/i.test(plain)) return { part: 'vowels' };
  }
  return { part: 'other' };
}

export function shuffle<T>(items: T[]): T[] {
  const copy = items.slice();
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

/** A random pick that uses questions the learner has not had lately first. */
function pickFresh(pool: PoolQuestion[], count: number, seen: Set<string>) {
  return [
    ...shuffle(pool.filter((question) => !seen.has(question.id))),
    ...shuffle(pool.filter((question) => seen.has(question.id))),
  ].slice(0, count);
}

/** One whole passage with its questions, the least seen one first. */
function pickPassage(pool: PoolQuestion[], part: EnglishPart, count: number, seen: Set<string>) {
  const passages = new Map<string, PoolQuestion[]>();
  for (const question of pool) {
    if (question.part !== part || !question.passage) continue;
    const group = passages.get(question.passage);
    if (group) group.push(question);
    else passages.set(question.passage, [question]);
  }
  const seenIn = (group: PoolQuestion[]) => group.filter((question) => seen.has(question.id)).length;
  const [chosen] = shuffle([...passages.values()].filter((group) => group.length >= count)).sort(
    (a, b) => seenIn(a) - seenIn(b),
  );
  // Array sort is stable, so questions without a gap number keep their order.
  return (chosen ?? []).slice().sort((a, b) => (a.gap ?? 0) - (b.gap ?? 0)).slice(0, count);
}

/** The Use of English section: 60 questions in the order of JAMB's syllabus. */
export function pickEnglishPaper(pool: PoolQuestion[], count: number, seen: Set<string>) {
  const picked = [
    ...pickPassage(pool, 'comprehension', COMPREHENSION_QUESTIONS, seen),
    ...pickPassage(pool, 'cloze', CLOZE_QUESTIONS, seen),
    ...SINGLE_PARTS.flatMap(([part, wanted]) =>
      pickFresh(pool.filter((question) => question.part === part), wanted, seen),
    ),
  ].slice(0, count);

  // A part short of questions is made up from the rest of the bank: single
  // questions first, then anything, so the paper is never short needlessly.
  const isSingle = (question: PoolQuestion) => !question.passage && question.part !== 'old-reading-text';
  for (const allowed of [isSingle, () => true]) {
    if (picked.length >= count) break;
    const used = new Set(picked.map((question) => question.id));
    const rest = pool.filter((question) => !used.has(question.id) && allowed(question));
    picked.push(...pickFresh(rest, count - picked.length, seen));
  }
  return picked.map((question) => question.id);
}

/** Splits `count` by weight; the leftover few go to random keys, by weight. */
function shareByWeight(weights: Map<string, number>, count: number) {
  const total = [...weights.values()].reduce((sum, n) => sum + n, 0);
  const exact = [...weights].map(([key, n]) => ({ key, share: (count * n) / total }));
  const quotas = new Map(exact.map(({ key, share }) => [key, Math.floor(share)]));
  const left = count - [...quotas.values()].reduce((sum, n) => sum + n, 0);
  exact
    .filter(({ share }) => share % 1 > 0)
    .map(({ key, share }) => ({ key, rank: Math.random() ** (1 / (share % 1)) }))
    .sort((a, b) => b.rank - a.rank)
    .slice(0, left)
    .forEach(({ key }) => quotas.set(key, quotas.get(key)! + 1));
  return quotas;
}

function countBy(pool: PoolQuestion[]) {
  const counts = new Map<string, number>();
  for (const { topicId } of pool) counts.set(topicId, (counts.get(topicId) ?? 0) + 1);
  return counts;
}

/**
 * Any other subject: topics, and questions with a diagram, come up in the same
 * proportion as in the bank on every paper, instead of being left to chance.
 */
export function pickSubjectPaper(pool: PoolQuestion[], count: number, seen: Set<string>) {
  if (pool.length <= count) return shuffle(pool).map((question) => question.id);

  const pictures = pool.filter((question) => question.hasPicture);
  const wantedPictures = Math.round((count * pictures.length) / pool.length);
  const topicQuotas = shareByWeight(countBy(pool), count);
  const pictureQuotas = wantedPictures > 0 ? shareByWeight(countBy(pictures), wantedPictures) : new Map<string, number>();

  const picked = [...topicQuotas].flatMap(([topicId, quota]) => {
    const inTopic = pool.filter((question) => question.topicId === topicId);
    const withPicture = pickFresh(
      inTopic.filter((question) => question.hasPicture),
      Math.min(quota, pictureQuotas.get(topicId) ?? 0),
      seen,
    );
    const without = pickFresh(
      inTopic.filter((question) => !question.hasPicture),
      quota - withPicture.length,
      seen,
    );
    return [...withPicture, ...without];
  });
  if (picked.length < count) {
    const used = new Set(picked.map((question) => question.id));
    picked.push(...pickFresh(pool.filter((question) => !used.has(question.id)), count - picked.length, seen));
  }
  return shuffle(picked).map((question) => question.id);
}

/**
 * Literature in English: drama, prose and poetry on the current set books, each
 * book taking an equal share, then general literature and unseen extracts.
 * When a learner has used up a book's questions, one comes back so the book is
 * never missing, and fresh questions on the other books fill the rest.
 * Questions on earlier set books are never used, so a bank without enough
 * others gives a shorter section instead.
 */
export function pickLiteraturePaper(pool: PoolQuestion[], count: number, seen: Set<string>) {
  const fresh = pool.filter((question) => !seen.has(question.id));
  const onBook = (question: PoolQuestion) => (typeof question.source === 'object' ? question.source.book : null);
  const unused = (questions: PoolQuestion[], taken: PoolQuestion[]) => {
    const used = new Set(taken.map((question) => question.id));
    return questions.filter((question) => !used.has(question.id));
  };

  const picked = SET_BOOK_SHARES.flatMap(({ books, count: wanted }) => {
    const chosen = shuffle(books).flatMap((book, i) => {
      const share = Math.floor(wanted / books.length) + (i < wanted % books.length ? 1 : 0);
      const picks = pickFresh(fresh.filter((question) => onBook(question) === book), share, seen);
      return picks.length > 0 ? picks : pickFresh(pool.filter((question) => onBook(question) === book), Math.min(share, 1), seen);
    });
    const rest = unused(fresh, chosen).filter((question) => books.includes(onBook(question) ?? ''));
    return [...chosen, ...pickFresh(rest, wanted - chosen.length, seen)];
  }).slice(0, count);

  const general = pool.filter((question) => question.source === 'general');
  const setBookTotal = SET_BOOK_SHARES.reduce((sum, { count: wanted }) => sum + wanted, 0);
  if (picked.length < setBookTotal) {
    const rest = unused(fresh, picked).filter((question) => onBook(question));
    picked.push(...pickFresh(rest, Math.min(setBookTotal, count) - picked.length, seen));
  }
  const ids = picked.map((question) => question.id);
  ids.push(...pickSubjectPaper(general, count - ids.length, seen));
  if (ids.length < count) {
    const rest = unused(pool, picked).filter((question) => onBook(question));
    ids.push(...pickFresh(rest, count - ids.length, seen).map((question) => question.id));
  }
  return ids;
}
