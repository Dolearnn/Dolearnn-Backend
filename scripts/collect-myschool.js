/*
 * Collects JAMB past questions for one subject from myschool.ng (used under
 * the licence myschool.ng granted DoLearnn) into a raw folder that
 * convert-past-questions.js reads.
 *
 *   node scripts/collect-myschool.js <site subject slug> [--out <folder>] [--max-pages <n>] [--concurrency <n>] [--pause <ms>]
 *   e.g. node scripts/collect-myschool.js english-language
 *
 * Output, in <out>/<slug>/ (default scripts/data/past/raw):
 *   state.json       progress, so a stopped run resumes where it left off
 *   index.json       question id -> { year, page } from the list pages
 *   questions.jsonl  one question per line: text, options, answer, explanation,
 *                    shared passage, image addresses and the page it came from
 *
 * It is deliberately gentle: 4 requests at a time with a 400 ms pause after
 * each by default (--concurrency <1-6>, --pause <ms>, never below 200). It stops, rather than retrying harder, when the site refuses requests
 * or shows a challenge page. It never signs in and reads only question data;
 * member comments on the page are ignored.
 */
const fs = require('fs');
const path = require('path');

const SITE = 'https://myschool.ng';
const EXAM = 'jamb';
// Defaults; --concurrency (1-6) and --pause <ms> (200 or more) change them.
let CONCURRENCY = 4;
let PAUSE_MS = 400;
const MAX_FAILURES_IN_A_ROW = 5;
const HEADERS = { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) DoLearnn-licensed-import', Accept: 'text/html' };

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

class Blocked extends Error {}

async function getPage(url) {
  const response = await fetch(url, { headers: HEADERS, redirect: 'follow', signal: AbortSignal.timeout(45000) });
  if ([401, 403, 429].includes(response.status)) throw new Blocked(`the site answered ${response.status} for ${url}`);
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const html = await response.text();
  if (/captcha|cf-challenge|Just a moment\.\.\./i.test(html.slice(0, 4000))) throw new Blocked(`challenge page at ${url}`);
  return html;
}

// Nuxt stores page data as one flat array in which objects and lists hold the
// positions of their values. This rebuilds the value at one position.
function payloadOf(html) {
  const match = html.match(/<script[^>]*id="__NUXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
  if (!match) throw new Error('page has no data payload');
  const flat = JSON.parse(match[1]);
  const build = (index, depth = 0) => {
    if (typeof index !== 'number' || index < 0 || depth > 12) return null;
    const value = flat[index];
    if (Array.isArray(value)) {
      if (typeof value[0] === 'string' && value.length === 2 && /^[A-Z]/.test(value[0])) return build(value[1], depth + 1);
      return value.map((item) => build(item, depth + 1));
    }
    if (value && typeof value === 'object') {
      return Object.fromEntries(Object.entries(value).map(([key, at]) => [key, build(at, depth + 1)]));
    }
    return value;
  };
  return { flat, build };
}

function findObject(flat, wanted) {
  return flat.findIndex((value) => value && typeof value === 'object' && !Array.isArray(value) && wanted.every((key) => key in value));
}

function readListPage(html) {
  const { flat, build } = payloadOf(html);
  const at = flat.findIndex(
    (value) => value && typeof value === 'object' && !Array.isArray(value) && 'last_page' in value && 'data' in value && /\/classroom\//.test(String(flat[value.path])),
  );
  if (at < 0) throw new Error('list page has no question list');
  const list = flat[at];
  const rows = flat[list.data].map((rowAt) => {
    const row = flat[rowAt];
    const collection = build(row.collection) || {};
    return { id: flat[row.id], year: Number(collection.exam_year) || null };
  });
  return { lastPage: flat[list.last_page], total: flat[list.total], rows };
}

function readQuestionPage(html) {
  const { flat, build } = payloadOf(html);
  const at = findObject(flat, ['question', 'correct_option']);
  if (at < 0) throw new Error('question page has no question');
  const holder = flat[at];
  const question = build(holder.question);
  const correct = build(holder.correct_option);
  const option = (row) => ({ id: row.id, text: row.description ?? row.option ?? '', image: row.image || '' });
  const passage = question.ref || question.novel || null;
  return {
    id: question.id,
    year: Number(question.collection?.exam_year) || null,
    type: question.type,
    question: question.question || '',
    image: question.image || '',
    options: (question.options || []).map(option),
    answerId: correct ? correct.id : null,
    explanation: question.explanation || '',
    answerImage: question.answer_image || '',
    // Kept whole: the passage, extract or table this question shares with others.
    passage,
  };
}

// Runs jobs at most CONCURRENCY at a time, pausing after each one.
async function runAll(items, work) {
  let next = 0;
  let failuresInARow = 0;
  let stop = null;
  const failed = [];
  async function worker() {
    while (next < items.length && !stop) {
      const item = items[next++];
      try {
        await work(item);
        failuresInARow = 0;
      } catch (error) {
        if (error instanceof Blocked) {
          stop = error;
          break;
        }
        failed.push(item);
        failuresInARow += 1;
        console.error(`  failed ${JSON.stringify(item)}: ${error.message}`);
        if (failuresInARow >= MAX_FAILURES_IN_A_ROW) stop = new Blocked(`${failuresInARow} requests failed in a row; the site may have stopped responding`);
      }
      await sleep(PAUSE_MS);
    }
  }
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  if (stop) throw stop;
  return failed;
}

async function main() {
  const slug = process.argv[2];
  if (!slug || slug.startsWith('--')) {
    console.error('Usage: node scripts/collect-myschool.js <site subject slug> [--out <folder>] [--max-pages <n>]');
    process.exit(1);
  }
  const flag = (name) => (process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : null);
  const outDir = path.join(path.resolve(flag('--out') || path.join(__dirname, 'data', 'past', 'raw')), slug);
  const maxPages = Number(flag('--max-pages')) || Infinity;
  if (flag('--concurrency')) CONCURRENCY = Math.min(6, Math.max(1, Number(flag('--concurrency')) || CONCURRENCY));
  if (flag('--pause')) PAUSE_MS = Math.max(200, Number(flag('--pause')) || PAUSE_MS);
  console.log(`${slug}: ${CONCURRENCY} requests at a time, ${PAUSE_MS} ms pause after each`);
  fs.mkdirSync(outDir, { recursive: true });

  const stateFile = path.join(outDir, 'state.json');
  const indexFile = path.join(outDir, 'index.json');
  const questionsFile = path.join(outDir, 'questions.jsonl');
  const state = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, 'utf8')) : { lastPage: null, total: null, pagesDone: [] };
  const index = fs.existsSync(indexFile) ? JSON.parse(fs.readFileSync(indexFile, 'utf8')) : {};
  const save = () => {
    fs.writeFileSync(stateFile, JSON.stringify(state));
    fs.writeFileSync(indexFile, JSON.stringify(index));
  };
  const listUrl = (page) => `${SITE}/classroom/${slug}?exam_type=${EXAM}&page=${page}`;

  try {
    // 1. List pages: which questions exist, and their years.
    if (!state.lastPage) {
      const first = readListPage(await getPage(listUrl(1)));
      if (!first.rows.length) throw new Error(`no ${EXAM} questions listed for "${slug}" — check the subject name in the link`);
      state.lastPage = first.lastPage;
      state.total = first.total;
      for (const row of first.rows) index[row.id] = { year: row.year, page: 1 };
      state.pagesDone.push(1);
      save();
      await sleep(PAUSE_MS);
    }
    const lastPage = Math.min(state.lastPage, maxPages);
    const done = new Set(state.pagesDone);
    const pages = [];
    for (let page = 1; page <= lastPage; page += 1) if (!done.has(page)) pages.push(page);
    console.log(`${slug}: ${state.total} questions on ${state.lastPage} list pages; ${pages.length} list pages to read`);
    let sinceSave = 0;
    const failedPages = await runAll(pages, async (page) => {
      const list = readListPage(await getPage(listUrl(page)));
      for (const row of list.rows) index[row.id] = { year: row.year, page };
      state.pagesDone.push(page);
      if ((sinceSave += 1) % 10 === 0) {
        save();
        console.log(`  list pages ${state.pagesDone.length}/${lastPage}`);
      }
    });
    save();

    // 2. Question pages: full text, answer, explanation, passage, images.
    const have = new Set();
    if (fs.existsSync(questionsFile)) {
      for (const line of fs.readFileSync(questionsFile, 'utf8').split('\n')) if (line) have.add(JSON.parse(line).id);
    }
    const todo = Object.keys(index).map(Number).filter((id) => !have.has(id)).sort((a, b) => a - b);
    console.log(`${slug}: ${have.size} questions saved, ${todo.length} to fetch`);
    let fetched = 0;
    const failedQuestions = await runAll(todo, async (id) => {
      const url = `${SITE}/classroom/${slug}/${id}?exam_type=${EXAM}`;
      const row = readQuestionPage(await getPage(url));
      row.year = row.year || index[id].year;
      row.source = url;
      fs.appendFileSync(questionsFile, `${JSON.stringify(row)}\n`);
      if ((fetched += 1) % 50 === 0) console.log(`  questions ${have.size + fetched}/${Object.keys(index).length}`);
    });

    console.log(`${slug}: finished. Saved ${have.size + fetched} of ${Object.keys(index).length} listed questions.`);
    if (failedPages.length) console.log(`  list pages that failed (run again to retry): ${failedPages.join(', ')}`);
    if (failedQuestions.length) console.log(`  questions that failed (run again to retry): ${failedQuestions.join(', ')}`);
  } catch (error) {
    save();
    if (error instanceof Blocked) {
      console.error(`STOPPED: ${error.message}. Progress is saved; nothing was retried.`);
      process.exitCode = 2;
    } else {
      console.error(error.message);
      process.exitCode = 1;
    }
  }
}

main();
