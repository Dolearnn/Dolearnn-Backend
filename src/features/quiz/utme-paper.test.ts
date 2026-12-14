import assert from 'node:assert/strict';
import { test } from 'node:test';
import { englishPart, pickEnglishPaper, pickSubjectPaper, type EnglishPart, type PoolQuestion } from './utme-paper';

const filler = 'The harmattan wind had been blowing dry and steady for a week over the farms. '.repeat(8);

test('English questions are sorted into the parts of the JAMB paper', () => {
  const part = (topic: string, text: string) => englishPart(topic, text).part;
  assert.equal(part('comprehension', `${filler}\nAccording to the passage, the fire was started by`), 'comprehension');
  assert.equal(part('comprehension', `${filler}\nFill the gap labelled 7`), 'cloze');
  assert.equal(englishPart('comprehension', `${filler}\nFill the gap labelled 7`).gap, 7);
  assert.equal(part('prescribed-text', "This question is based on Samuel Adekoya's Wounds to Wings.\nWho is Ade?"), 'reading-text');
  assert.equal(part('prescribed-text', 'Who narrated the story of the quiet one to Ummi?'), 'old-reading-text');
  assert.equal(part('vocabulary', 'Choose the option opposite in meaning to the underlined word.'), 'antonyms');
  assert.equal(part('vocabulary', 'Choose the word nearest in meaning to "candid".'), 'synonyms');
  assert.equal(part('oral-english', 'Choose the option that rhymes with the given word.\nsuite'), 'rhymes');
  assert.equal(part('oral-english', 'The word in capital letters has the emphatic stress.\nThey FLEW to Abuja.'), 'emphatic-stress');
  assert.equal(part('oral-english', 'Identify the word that has the stress on the second syllable'), 'word-stress');
});

const singles: EnglishPart[] = [
  'reading-text', 'old-reading-text', 'sentence-interpretation', 'antonyms', 'synonyms', 'grammar',
  'vowels', 'consonants', 'rhymes', 'word-stress', 'emphatic-stress', 'other',
];

function englishPool(): PoolQuestion[] {
  const passages = [1, 2, 3].flatMap((n) => [
    ...Array.from({ length: 5 }, (_, i) => ({ id: `p${n}-${i}`, topicId: 'c', part: 'comprehension' as const, passage: `p${n}` })),
    ...Array.from({ length: 10 }, (_, i) => ({ id: `c${n}-${9 - i}`, topicId: 'c', part: 'cloze' as const, passage: `c${n}`, gap: 15 - i })),
  ]);
  return [...passages, ...singles.flatMap((part) => Array.from({ length: 20 }, (_, i) => ({ id: `${part}-${i}`, topicId: part, part })))];
}

test('an English paper has one passage, one cloze in order and no old novel', () => {
  const pool = englishPool();
  const byId = new Map(pool.map((question) => [question.id, question]));
  const seen = new Set(['p1-0', 'p2-0', 'c1-0', 'c3-0']);
  const ids = pickEnglishPaper(pool, 60, seen);
  const parts = ids.map((id) => byId.get(id)!.part);

  assert.equal(new Set(ids).size, 60);
  // The only unseen passage and cloze, whole and in order.
  assert.deepEqual(ids.slice(0, 5), ['p3-0', 'p3-1', 'p3-2', 'p3-3', 'p3-4']);
  assert.deepEqual(ids.slice(5, 15), Array.from({ length: 10 }, (_, i) => `c2-${i}`));
  assert.equal(parts.filter((part) => part === 'reading-text').length, 10);
  assert.equal(parts.filter((part) => part === 'grammar').length, 10);
  assert.equal(parts.filter((part) => part === 'rhymes').length, 2);
  assert.ok(!parts.includes('old-reading-text'));
});

test('a missing part is made up from the rest of the bank', () => {
  const pool = englishPool().filter((question) => !['cloze', 'rhymes'].includes(question.part!));
  const ids = pickEnglishPaper(pool, 60, new Set());
  assert.equal(new Set(ids).size, 60);
  assert.ok(!ids.some((id) => id.startsWith('old-reading-text')));
});

test('other subjects always get their share of topics and diagrams', () => {
  const pool = [
    ...Array.from({ length: 200 }, (_, i) => ({ id: `a${i}`, topicId: 'a', hasPicture: i < 30 })),
    ...Array.from({ length: 100 }, (_, i) => ({ id: `b${i}`, topicId: 'b', hasPicture: i < 10 })),
    ...Array.from({ length: 100 }, (_, i) => ({ id: `c${i}`, topicId: 'c' })),
  ];
  const byId = new Map(pool.map((question) => [question.id, question]));
  for (let run = 0; run < 50; run += 1) {
    const seen = new Set(pool.filter((_, i) => i % 2 === 0).map((question) => question.id));
    const picked = pickSubjectPaper(pool, 40, seen).map((id) => byId.get(id)!);
    const inTopic = (topicId: string) => picked.filter((question) => question.topicId === topicId).length;
    assert.equal(new Set(picked).size, 40);
    assert.deepEqual([inTopic('a'), inTopic('b'), inTopic('c')], [20, 10, 10]);
    assert.equal(picked.filter((question) => 'hasPicture' in question && question.hasPicture).length, 4);
    assert.ok(picked.every((question) => !seen.has(question.id)));
  }
  assert.equal(pickSubjectPaper(pool.slice(0, 12), 40, new Set()).length, 12);
});
