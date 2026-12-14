import assert from 'node:assert/strict';
import { test } from 'node:test';
import { literatureSource, literatureWording, SET_BOOK_SHARES, type Genre } from './utme-literature';
import { pickLiteraturePaper, type PoolQuestion } from './utme-paper';

const bookOf = (text: string) => {
  const source = literatureSource(text);
  return typeof source === 'object' ? source.book : source;
};

test('questions are sorted by the book they are on', () => {
  const cases: Array<[string, string]> = [
    ["This question is based on William Shakespeare's Antony and Cleopatra.\nWho is Enobarbus?", 'Antony and Cleopatra'],
    ['This question is based on NIGHT.\nThe mood is', 'Night'],
    ["The overall mood conveyed in Wole Soyinka's poem,'Night', is", 'Night'],
    ["In Oswald Mtshali's 'Nightfall in Soweto', Night represents", 'earlier'],
    ["The mood in J.P. Clark's 'Night Rain' is that of", 'earlier'],
    ["this Question is based on Oliver Goldsmith's She Stoops to Conquer.\nThe play is", 'earlier'],
    ['Iago hates Othello because', 'earlier'],
    ['This question is based on General Literary Principles.\nA sonnet has', 'general'],
    ['A poem of fourteen lines is a', 'general'],
  ];
  for (const [text, expected] of cases) assert.equal(bookOf(text), expected, text);
  assert.equal(literatureWording('Her polite demeanour?'), literatureWording('Her polite demeanor'));
});

function bank(perBook: number): PoolQuestion[] {
  const genres: Genre[] = ['drama', 'prose', 'poetry'];
  const onBooks = SET_BOOK_SHARES.flatMap(({ books }, g) =>
    books.flatMap((book) =>
      Array.from({ length: perBook }, (_, i) => ({ id: `${book}-${i}`, topicId: genres[g], source: { book, genre: genres[g] } })),
    ),
  );
  const others = (['general', 'earlier'] as const).flatMap((source) =>
    Array.from({ length: 400 }, (_, i) => ({ id: `${source}-${i}`, topicId: `t${i % 3}`, source })),
  );
  return [...onBooks, ...others];
}

test('a Literature paper uses every set book and no earlier one', () => {
  const paper = pickLiteraturePaper(bank(20), 40, new Set());
  assert.equal(new Set(paper).size, 40);
  assert.equal(paper.filter((id) => id.startsWith('general')).length, 10);
  assert.ok(!paper.some((id) => id.startsWith('earlier')));
  for (const { books, count } of SET_BOOK_SHARES)
    for (const book of books) assert.equal(paper.filter((id) => id.startsWith(`${book}-`)).length, count / books.length, book);
});

test('when a book runs out only one of its questions comes back', () => {
  const pool = bank(20);
  const seen = new Set(pool.filter(({ id }) => id.startsWith('Redemption Road')).map(({ id }) => id));
  const paper = pickLiteraturePaper(pool, 40, seen);
  assert.equal(new Set(paper).size, 40);
  assert.equal(paper.filter((id) => seen.has(id)).length, 1);
});

test('old-book questions are never used to fill a short bank', () => {
  const pool = bank(1).filter(({ id }) => !id.startsWith('general'));
  assert.equal(pickLiteraturePaper(pool, 40, new Set()).length, 15);
});
