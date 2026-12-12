const { PrismaClient } = require('@prisma/client');

// Seeds run for minutes over the internet, so a dropped connection is normal.
const DROPPED_CODES = new Set(['P1001', 'P1002', 'P1008', 'P1017', 'P2024']);
const DROPPED_TEXT = /can't reach database server|server has closed the connection|connection reset|connection terminated|terminating connection|database system is (starting up|shutting down)|econnreset/i;
const WAITS_SECONDS = [2, 5, 10, 20, 30, 60];

const isDropped = (error) => DROPPED_CODES.has(error.code ?? error.errorCode) || DROPPED_TEXT.test(error.message ?? '');
const sleep = (seconds) => new Promise((resolve) => setTimeout(resolve, seconds * 1000));

/**
 * Runs `work`, and runs it again when the connection to the database drops.
 * Only for work that is safe to repeat: the drop may come after it was saved.
 */
async function withRetry(work, waits = WAITS_SECONDS) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await work();
    } catch (error) {
      if (!isDropped(error) || attempt >= waits.length) throw error;
      console.log(`  Lost the connection to the database. Trying again in ${waits[attempt]} seconds (${attempt + 1} of ${waits.length})...`);
      await sleep(waits[attempt]);
    }
  }
}

/** A Prisma client for seed scripts: every query is repeated if the connection drops. */
function createSeedClient() {
  return new PrismaClient().$extends({
    query: { $allOperations: ({ args, query }) => withRetry(() => query(args)) },
  });
}

/**
 * Sets the explanation of many questions, a few hundred per query: one query
 * per question takes many minutes against a distant database.
 * rows: [{ id, explanation }]
 */
async function setExplanations(prisma, rows, size = 300) {
  for (let start = 0; start < rows.length; start += size) {
    const batch = JSON.stringify(rows.slice(start, start + size).map(({ id, explanation }) => ({ id, explanation })));
    await prisma.$executeRaw`
      UPDATE "Question" AS q
      SET "explanation" = v."explanation", "updatedAt" = (now() AT TIME ZONE 'utc')
      FROM jsonb_to_recordset(${batch}::jsonb) AS v("id" text, "explanation" text)
      WHERE q."id" = v."id"`;
  }
}

module.exports = { createSeedClient, setExplanations, withRetry };
