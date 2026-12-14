/*
 * The Literature in English section of a full JAMB UTME paper. JAMB changes the
 * set books every few years; questions on earlier ones stay in topic practice
 * but leave the full paper. Change SET_BOOKS when JAMB changes the list.
 */

export const LITERATURE_SLUG = 'literature-in-english';

export type Genre = 'drama' | 'prose' | 'poetry';

// The set books in JAMB's syllabus for the 2027 UTME, and how a question names them.
const SET_BOOKS: Array<{ book: string; genre: Genre; names: RegExp }> = [
  { book: 'The Marriage of Anansewa', genre: 'drama', names: /anansewa/i },
  { book: 'Antony and Cleopatra', genre: 'drama', names: /cleopatra/i },
  { book: 'So the Path Does Not Die', genre: 'prose', names: /path does not die/i },
  { book: 'Redemption Road', genre: 'prose', names: /redemption road/i },
  { book: 'Path of Lucas', genre: 'prose', names: /path of lucas/i },
  { book: 'Once Upon a Time', genre: 'poetry', names: /based on .{0,25}once upon a time|okara.{0,12}once upon a time/i },
  { book: 'New Tongue', genre: 'poetry', names: /new tongue/i },
  // Not "Night Rain" or "Nightfall in Soweto", which are other poems.
  { book: 'Night', genre: 'poetry', names: /based on (wole )?(soyinka.s )?night\b(?! rain)|soyinka.{0,10}['"‘“]night['"’”,]|['"‘“]night['"’”,]*\s*(by wole )?soyinka/i },
  { book: 'Not My Business', genre: 'poetry', names: /not my business/i },
  { book: 'Hearty Garlands', genre: 'poetry', names: /hearty garlands/i },
  { book: 'The Breast of the Sea', genre: 'poetry', names: /breasts? of the sea/i },
  { book: 'She Walks in Beauty', genre: 'poetry', names: /she walks in beauty/i },
  { book: "The Nun's Priest's Tale", genre: 'poetry', names: /nun.?s.? priest/i },
  { book: 'The Telephone Call', genre: 'poetry', names: /the telephone call/i },
  { book: 'The Stone', genre: 'poetry', names: /based on .{0,30}the stone\b|gibson.s the stone/i },
];

// How many of the 40 come from each group. The syllabus prints no split, so this
// is the one seen in the 2025 and 2026 papers. The rest is general literature.
const FROM_SET_BOOKS: Array<[Genre, number]> = [
  ['drama', 8],
  ['prose', 12],
  ['poetry', 10],
];

const SOURCE_LINE = /^\W*(?:this|these|the)\b[^\n]{0,40}?based on\s+(.{3,80})/i;
const SOURCE_AFTER_QUOTE = /(?:^|["'.…\s])Based on\s+(.{3,80})/;
const GENERAL_SOURCE = /^(the )?(general )?(litera(ry|cy|ture) )?(princip|apprec)/i;

// Books, poems and characters from earlier lists, for old past questions that
// ask about the book without a "This question is based on" line.
const EARLIER_WORKS = new RegExp(
  [
    // Plays
    'romeo', 'juliet', 'macbeth', 'othello', 'iago', 'twelfth night', 'as you like it', 'julius c(ae|ea)sar', 'the tempest', 'hamlet',
    "kongi", 'brother jero', 'gods are not to blame', 'ozidi', 'morountodun', 'women of owu', 'raisin in the sun', 'harvest of corruption', 'aloho',
    'ovonramwen', 'lion and the jewel', 'sons and daughters', 'banquo', 'black theatre',
    // Prose
    'no longer at ease', 'the concubine', 'kossoh town', 'mine boy', 'zambia shall be free', 'tell freedom', 'tom sawyer', 'silas marner',
    'things fall apart', 'okonkwo', 'animal farm', 'great expectations', 'mission to kala', 'medza', 'the victims', 'narrow path', 'my family and other',
    'middle passage', 'matter of taste', 'african child', 'lord of the flies', 'beaut[iy]?y?ful ones', 'nineteen eighty', 'joys of motherhood',
    'old man and the', 'purple hibiscus', 'woman in her prime', 'lonely days', 'native son', 'faceless', 'unexpected joy', 'wuthering', 'second class citizen',
    "piggy", "month is being referred to in the above statement from the novel",
    // Poems
    'fulani cattle', 'viaticum', "diop's", 'david diop', 'in .?the duel', 'i will pronounce', 'choir ?master', 'flight to australia', "in .the castle", 'i think it rains',
    'casualties', 'telephone conversation', 'journey of the magi', 'the magi', 'sea eats our land', 'river nun', 'in memoriam', 'come away my love', 'nuit de sine',
    'night of seine', 'stream-side', 'troubadour', 'earth to earth', 'the vultures', 'the sacrilege', 'wild grapes', 'strange meeting', "executioner.s dream",
    'nightfall', 'ode to a nightingale', 'grecian urn', 'hanging day', "'the tiger'", 'the fence', "gray.?.?s.? .?elegy", 'world is too much with us',
    'salute to the elephant', 'stanley meets', 'kubla khan', 'myth of the bagre', "tennyson.?s", 'if you should know me', 'strainer takes', 'poem owusu',
    "awoonor", 'night rain', "clark.?s", 'after exile', 'abiku', 'we have come home', 'piano and drums', 'panio and drums', 'pianos and drums', 'olokun.?,? the line',
    'idoto', 'for christopher okigbo', "ntiru", '"snakes"', 'the owl wakes', 'they too are the earth', 'hurrah for thunder', 'last duchess', 'carnival finally',
    "donne.?s", 'maji maji', 'acholonu', 'loser of everything', "nortje", 'a village girl', 'came in silken drapes', "housman", "acquah", 'in .?bat', "lawrence.s",
    'negro speaks', "honest man.s fortune", 'panic of growing', 'the school ?boy', "hallowell", 'ambush', 'the pulley', 'the proud king', 'anvil and the hammer',
    'expelled', "soul.s errand", 'government driver', 'black woman', 'leader and the led', 'caged bird', 'treasure trove', 'song of the women', 'ulysses',
    'grieved lands', 'the mesh', "'vanity'",
  ].join('|'),
  'i',
);

export type LiteratureSource = { book: string; genre: Genre } | 'general' | 'earlier';

/**
 * The same past question often came in twice with other punctuation or spelling
 * ("demeanour", "demeanor"). In Literature neither changes the question.
 */
export function literatureWording(text: string) {
  return text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim().replace(/our\b/g, 'or');
}

/** Whether a question is on a current set book, an earlier one, or neither. */
export function literatureSource(text: string): LiteratureSource {
  const plain = text.replace(/\u0332/g, '');
  const current = SET_BOOKS.find(({ names }) => names.test(plain));
  if (current) return { book: current.book, genre: current.genre };
  const named = plain.match(SOURCE_LINE) ?? plain.match(SOURCE_AFTER_QUOTE);
  if (named) return GENERAL_SOURCE.test(named[1]) ? 'general' : 'earlier';
  return EARLIER_WORKS.test(plain) ? 'earlier' : 'general';
}

/** The set books of each group and how many of 40 questions they share. */
export const SET_BOOK_SHARES = FROM_SET_BOOKS.map(([genre, count]) => ({
  books: SET_BOOKS.filter((entry) => entry.genre === genre).map((entry) => entry.book),
  count,
}));
