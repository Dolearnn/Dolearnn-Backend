/*
 * Load researched admissions data (real institutions, courses, cut-offs and
 * requirements) from one or more JSON files into the admissions tables.
 *
 *   npx tsx scripts/import-admissions-research.ts data/admissions/batch-a.json [more files] [--publish] [--dry-run]
 *
 * Every record keeps its own source (title, URL, publisher, date looked at) and
 * starts as "Not yet verified": the data team checks each one in the console
 * before marking it verified. Nothing is overwritten: an institution, course,
 * listing or cut-off that already exists is left as it is.
 *
 * --publish   publish new institutions straight away (they start as drafts otherwise)
 * --dry-run   check the files and report what would be added, without writing
 *
 * It will not write to a production or Neon database unless --allow-production is given.
 */
import 'dotenv/config';
import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { prisma } from '../src/lib/prisma';
import * as data from '../src/features/admissions/manage-data.service';
import { cutoffKindEnum, institutionTypeEnum, olevelRulesSchema, ownershipEnum, scoreTypeEnum, sourceTypeEnum, utmeRulesSchema } from '../src/features/admissions/schemas';
import { NIGERIAN_STATES } from '../src/features/admissions/shared';

/** The course list the research uses, with the details a new course needs. */
const COURSES: Record<string, { field: string; degree: string; years: number; careers: string[] }> = {
  'Medicine and Surgery': { field: 'Health Sciences', degree: 'MBBS', years: 6, careers: ['Doctor', 'Surgeon', 'Public health officer'] },
  'Nursing Science': { field: 'Health Sciences', degree: 'B.N.Sc', years: 5, careers: ['Nurse', 'Midwife'] },
  Pharmacy: { field: 'Health Sciences', degree: 'B.Pharm', years: 5, careers: ['Pharmacist'] },
  Law: { field: 'Law', degree: 'LL.B', years: 5, careers: ['Lawyer', 'Legal adviser'] },
  'Computer Science': { field: 'Sciences', degree: 'B.Sc', years: 4, careers: ['Software developer', 'Data analyst'] },
  Accounting: { field: 'Management Sciences', degree: 'B.Sc', years: 4, careers: ['Accountant', 'Auditor'] },
  Economics: { field: 'Social Sciences', degree: 'B.Sc', years: 4, careers: ['Economist', 'Analyst'] },
  'Mass Communication': { field: 'Social Sciences', degree: 'B.Sc', years: 4, careers: ['Journalist', 'Public relations officer'] },
  'Electrical and Electronics Engineering': { field: 'Engineering', degree: 'B.Eng', years: 5, careers: ['Electrical engineer', 'Electronics engineer'] },
  'Mechanical Engineering': { field: 'Engineering', degree: 'B.Eng', years: 5, careers: ['Mechanical engineer'] },
  'Civil Engineering': { field: 'Engineering', degree: 'B.Eng', years: 5, careers: ['Civil engineer', 'Structural engineer'] },
  Microbiology: { field: 'Sciences', degree: 'B.Sc', years: 4, careers: ['Microbiologist', 'Laboratory scientist'] },
  Biochemistry: { field: 'Sciences', degree: 'B.Sc', years: 4, careers: ['Biochemist', 'Laboratory scientist'] },
  'Political Science': { field: 'Social Sciences', degree: 'B.Sc', years: 4, careers: ['Policy analyst', 'Public servant'] },
  'Business Administration': { field: 'Management Sciences', degree: 'B.Sc', years: 4, careers: ['Manager', 'Entrepreneur'] },
  English: { field: 'Arts', degree: 'B.A', years: 4, careers: ['Writer', 'Editor', 'Teacher'] },
};

const text = (max: number) => z.string().trim().min(1).max(max).nullable().optional();
const url = z.string().trim().url().nullable().optional();

const fileSchema = z.object({
  batch: z.string().optional(),
  sources: z.array(
    z.object({
      key: z.string().min(1),
      title: z.string().trim().min(3).max(200),
      url,
      sourceType: sourceTypeEnum,
      publisher: text(120),
      accessedAt: z.coerce.date(),
      notes: text(1000),
    }),
  ),
  institutions: z.array(
    z.object({
      name: z.string().trim().min(3).max(200),
      shortName: text(30),
      type: institutionTypeEnum,
      ownership: ownershipEnum,
      state: z.enum(NIGERIAN_STATES),
      city: text(80),
      website: url,
      admissionPortal: url,
      yearFounded: z.number().int().min(1900).max(2026).nullable().optional(),
      description: text(4000),
      address: text(300),
      email: z.string().trim().email().nullable().optional(),
      phone: text(40),
      source: z.string().min(1),
    }).passthrough(),
  ).default([]),
  offerings: z.array(
    z.object({ institution: z.string().min(2), course: z.string().min(2), faculty: text(160), department: text(160), source: z.string().min(1) }).passthrough(),
  ).default([]),
  cutoffs: z.array(
    z.object({
      institution: z.string().nullable().optional(),
      course: z.string().nullable().optional(),
      institutionType: institutionTypeEnum.nullable().optional(),
      session: z.string().regex(/^\d{4}\/\d{4}$/),
      kind: cutoffKindEnum,
      scoreType: scoreTypeEnum,
      value: z.number().min(0).max(1000),
      maxScore: z.number().int().min(1).max(1000).nullable().optional(),
      label: text(400),
      /** Shown to learners under the cut-off, e.g. which programmes a group minimum covers. */
      publicNote: text(1000),
      source: z.string().min(1),
      evidence: text(1000),
    }).passthrough(),
  ).default([]),
  requirements: z.array(
    z.object({
      institution: z.string().min(2),
      course: z.string().min(2),
      session: z.string().regex(/^\d{4}\/\d{4}$/),
      minUtmeScore: z.number().int().min(0).max(400).nullable().optional(),
      utmeRules: utmeRulesSchema,
      olevelRules: olevelRulesSchema,
      // Null when the source gives no O'Level detail; the eligibility check then reports
      // "unable to verify" because the subject rules are empty, so the defaults are never relied on.
      olevelMinCredits: z.preprocess((value) => value ?? undefined, z.number().int().min(0).max(9).default(5)),
      olevelMaxSittings: z.preprocess((value) => value ?? undefined, z.number().int().min(1).max(3).default(2)),
      postUtmeRequired: z.preprocess((value) => value ?? undefined, z.boolean().default(false)),
      otherConditions: z.array(z.string().trim().min(3).max(300)).max(15).default([]),
      source: z.string().min(1),
      evidence: text(2000),
    }).passthrough(),
  ).default([]),
});

type Counts = Record<'sources' | 'institutions' | 'courses' | 'offerings' | 'cutoffs' | 'requirements', { added: number; skipped: number; failed: number }>;

function refuseProduction() {
  const dbUrl = process.env.DATABASE_URL ?? '';
  const looksProduction = process.env.NODE_ENV === 'production' || /neon\.tech|amazonaws|supabase/i.test(dbUrl);
  if (looksProduction && !process.argv.includes('--allow-production')) {
    console.error('This looks like a production database. Re-run with --allow-production if you mean to load real data there.');
    process.exit(1);
  }
}

async function main() {
  refuseProduction();
  const files = process.argv.slice(2).filter((arg) => !arg.startsWith('--'));
  const publish = process.argv.includes('--publish');
  const dryRun = process.argv.includes('--dry-run');
  if (!files.length) throw new Error('Give at least one JSON file.');

  const admin = await prisma.user.findFirst({ where: { role: 'ADMIN' }, select: { id: true }, orderBy: { createdAt: 'asc' } });
  const sessions = new Map((await prisma.admAcademicSession.findMany()).map((session) => [session.name, session.id]));
  const counts: Counts = {
    sources: { added: 0, skipped: 0, failed: 0 },
    institutions: { added: 0, skipped: 0, failed: 0 },
    courses: { added: 0, skipped: 0, failed: 0 },
    offerings: { added: 0, skipped: 0, failed: 0 },
    cutoffs: { added: 0, skipped: 0, failed: 0 },
    requirements: { added: 0, skipped: 0, failed: 0 },
  };
  const problems: string[] = [];

  for (const file of files) {
    const parsed = fileSchema.safeParse(JSON.parse(readFileSync(file, 'utf8')));
    if (!parsed.success) {
      console.error(`${file}: ${parsed.error.issues.slice(0, 10).map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('\n  ')}`);
      process.exitCode = 1;
      continue;
    }
    const batch = parsed.data;
    const label = batch.batch ?? file;

    // A fresh database has no academic sessions, so add any the file refers to.
    for (const name of new Set([...batch.cutoffs, ...batch.requirements].map((row) => row.session))) {
      if (sessions.has(name)) continue;
      const startYear = Number(name.slice(0, 4));
      if (!/^\d{4}\/\d{4}$/.test(name) || Number(name.slice(5)) !== startYear + 1) {
        problems.push(`session ${name}: not in the form 2026/2027`);
        continue;
      }
      const created = dryRun ? { id: `dry-session-${name}` } : await prisma.admAcademicSession.create({ data: { name, startYear } });
      sessions.set(name, created.id);
      console.log(`${dryRun ? 'Would add' : 'Added'} academic session ${name}`);
    }

    // Sources: reuse one with the same URL (or the same title when there is no URL).
    const sourceIds = new Map<string, string>();
    for (const source of batch.sources) {
      const existing = await prisma.admDataSource.findFirst({ where: source.url ? { url: source.url } : { title: source.title }, select: { id: true } });
      if (existing) {
        sourceIds.set(source.key, existing.id);
        counts.sources.skipped += 1;
        continue;
      }
      if (dryRun) {
        sourceIds.set(source.key, `dry-${source.key}`);
        counts.sources.added += 1;
        continue;
      }
      const created = await prisma.admDataSource.create({
        data: { title: source.title, url: source.url ?? null, sourceType: source.sourceType, publisher: source.publisher ?? null, accessedAt: source.accessedAt, notes: source.notes ?? null, createdById: admin?.id ?? null },
      });
      sourceIds.set(source.key, created.id);
      counts.sources.added += 1;
    }
    const sourceFor = (key: string, what: string) => {
      const id = sourceIds.get(key);
      if (!id) throw new Error(`${what}: unknown source "${key}"`);
      return id;
    };

    // Institutions, looked up later by short name or full name.
    const institutionIds = new Map<string, string>();
    const remember = (id: string, row: { name: string; shortName?: string | null }) => {
      institutionIds.set(row.name.toLowerCase(), id);
      if (row.shortName) institutionIds.set(row.shortName.toLowerCase(), id);
    };
    for (const row of batch.institutions) {
      try {
        const existing = await prisma.admInstitution.findFirst({ where: { name: { equals: row.name, mode: 'insensitive' } }, select: { id: true } });
        if (existing) {
          remember(existing.id, row);
          counts.institutions.skipped += 1;
          continue;
        }
        const sourceId = sourceFor(row.source, row.name);
        if (dryRun) {
          remember(`dry-${row.name}`, row);
          counts.institutions.added += 1;
          continue;
        }
        const input = data.institutionSchema.parse({
          name: row.name,
          shortName: row.shortName ?? null,
          type: row.type,
          ownership: row.ownership,
          state: row.state,
          city: row.city ?? null,
          description: row.description ?? null,
          website: row.website ?? null,
          admissionPortal: row.admissionPortal ?? null,
          email: row.email ?? null,
          phone: row.phone ?? null,
          address: row.address ?? null,
          yearFounded: row.yearFounded ?? null,
          isDemo: false,
          sourceId,
        });
        const created = await data.createInstitution(input);
        if (publish) await prisma.admInstitution.update({ where: { id: created.id }, data: { status: 'PUBLISHED' } });
        remember(created.id, row);
        counts.institutions.added += 1;
      } catch (error) {
        counts.institutions.failed += 1;
        problems.push(`${label} institution ${row.name}: ${(error as Error).message}`);
      }
    }
    const institutionFor = async (ref: string) => {
      const known = institutionIds.get(ref.toLowerCase());
      if (known) return known;
      const found = await prisma.admInstitution.findFirst({
        where: { OR: [{ shortName: { equals: ref, mode: 'insensitive' } }, { name: { equals: ref, mode: 'insensitive' } }, { slug: ref }] },
        select: { id: true },
      });
      if (!found) throw new Error(`institution "${ref}" not found`);
      return found.id;
    };

    // Courses come from the shared list.
    const courseIds = new Map<string, string>();
    const courseFor = async (name: string) => {
      const cached = courseIds.get(name.toLowerCase());
      if (cached) return cached;
      const existing = await prisma.admCourse.findFirst({ where: { name: { equals: name, mode: 'insensitive' } }, select: { id: true } });
      let id = existing?.id;
      if (!id) {
        const meta = COURSES[name];
        if (!meta) throw new Error(`course "${name}" is not on the course list`);
        id = dryRun
          ? `dry-${name}`
          : (await data.createCourse(data.courseSchema.parse({ name, field: meta.field, degree: meta.degree, durationYears: meta.years, careers: meta.careers, aliases: [] }))).id;
        counts.courses.added += 1;
      }
      courseIds.set(name.toLowerCase(), id);
      return id;
    };

    const offeringFor = async (institutionId: string, courseId: string) =>
      dryRun && (institutionId.startsWith('dry-') || courseId.startsWith('dry-'))
        ? null
        : prisma.admOffering.findUnique({ where: { institutionId_courseId: { institutionId, courseId } }, select: { id: true } });

    for (const row of batch.offerings) {
      try {
        const institutionId = await institutionFor(row.institution);
        const courseId = await courseFor(row.course);
        if (await offeringFor(institutionId, courseId)) {
          counts.offerings.skipped += 1;
          continue;
        }
        const sourceId = sourceFor(row.source, `${row.institution} ${row.course}`);
        if (dryRun) {
          counts.offerings.added += 1;
          continue;
        }
        let facultyId: string | null = null;
        if (row.faculty) {
          const slug = row.faculty.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 120);
          facultyId = (await prisma.admFaculty.upsert({ where: { institutionId_slug: { institutionId, slug } }, create: { institutionId, name: row.faculty, slug }, update: {} })).id;
        }
        let departmentId: string | null = null;
        if (row.department) {
          const slug = row.department.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 120);
          departmentId = (await prisma.admDepartment.upsert({ where: { institutionId_slug: { institutionId, slug } }, create: { institutionId, facultyId, name: row.department, slug }, update: {} })).id;
        }
        await data.createOffering(data.offeringSchema.parse({ institutionId, courseId, facultyId, departmentId, status: 'PUBLISHED', sourceId }));
        counts.offerings.added += 1;
      } catch (error) {
        counts.offerings.failed += 1;
        problems.push(`${label} offering ${row.institution} / ${row.course}: ${(error as Error).message}`);
      }
    }

    for (const row of batch.cutoffs) {
      const what = `${row.institution ?? row.institutionType ?? 'national'} ${row.course ?? ''} ${row.kind} ${row.session}`.replace(/\s+/g, ' ');
      try {
        const sessionId = sessions.get(row.session);
        if (!sessionId) throw new Error(`session ${row.session} is not set up`);
        const institutionId = row.institution ? await institutionFor(row.institution) : null;
        let offeringId: string | null = null;
        if (row.course) {
          if (!institutionId) throw new Error('a course cut-off needs its institution');
          const offering = await offeringFor(institutionId, await courseFor(row.course));
          if (!offering && !dryRun) throw new Error(`${row.course} is not listed at ${row.institution}`);
          offeringId = offering?.id ?? null;
        }
        const sourceId = sourceFor(row.source, what);
        const existing = await prisma.admCutoff.findFirst({
          where: { institutionId, institutionType: row.institutionType ?? null, offeringId, sessionId, kind: row.kind, scoreType: row.scoreType, label: row.label && row.label.length > 120 ? `${row.label.slice(0, 117).trimEnd()}...` : row.label ?? null },
          select: { id: true },
        });
        if (existing) {
          counts.cutoffs.skipped += 1;
          continue;
        }
        if (dryRun) {
          counts.cutoffs.added += 1;
          continue;
        }
        const createdCutoff = await data.createCutoff(
          data.cutoffSchema.parse({
            institutionId,
            institutionType: row.institutionType ?? null,
            offeringId,
            sessionId,
            kind: row.kind,
            scoreType: row.scoreType,
            value: row.value,
            maxScore: row.maxScore ?? null,
            // Long labels are shortened for display; the full wording stays in the notes.
            label: row.label && row.label.length > 120 ? `${row.label.slice(0, 117).trimEnd()}...` : row.label ?? null,
            notes: row.publicNote ?? (row.label && row.label.length > 120 ? row.label.slice(0, 1000) : null),
            sourceId,
          }),
        );
        // The research evidence is for the data team, so it goes in the staff-only verification note.
        if (row.evidence) await prisma.admCutoff.update({ where: { id: createdCutoff.id }, data: { verificationNote: `Research note: ${row.evidence}`.slice(0, 1000) } });
        counts.cutoffs.added += 1;
      } catch (error) {
        counts.cutoffs.failed += 1;
        problems.push(`${label} cut-off ${what}: ${(error as Error).message}`);
      }
    }

    for (const row of batch.requirements) {
      const what = `${row.institution} ${row.course} ${row.session}`;
      try {
        const sessionId = sessions.get(row.session);
        if (!sessionId) throw new Error(`session ${row.session} is not set up`);
        const institutionId = await institutionFor(row.institution);
        const offering = await offeringFor(institutionId, await courseFor(row.course));
        if (!offering && !dryRun) throw new Error(`${row.course} is not listed at ${row.institution}`);
        const sourceId = sourceFor(row.source, what);
        if (dryRun) {
          counts.requirements.added += 1;
          continue;
        }
        const existing = await prisma.admRequirement.findUnique({ where: { offeringId_sessionId: { offeringId: offering!.id, sessionId } }, select: { id: true } });
        if (existing) {
          counts.requirements.skipped += 1;
          continue;
        }
        await data.upsertRequirement(
          admin?.id ?? 'import',
          data.requirementSchema.parse({
            offeringId: offering!.id,
            sessionId,
            minUtmeScore: row.minUtmeScore ?? null,
            utmeRules: row.utmeRules,
            olevelRules: row.olevelRules,
            olevelMinCredits: row.olevelMinCredits,
            olevelMaxSittings: row.olevelMaxSittings,
            postUtmeRequired: row.postUtmeRequired,
            otherConditions: row.otherConditions,
            sourceId,
          }),
        );
        if (row.evidence)
          await prisma.admRequirement.update({ where: { offeringId_sessionId: { offeringId: offering!.id, sessionId } }, data: { verificationNote: `Research note: ${row.evidence}`.slice(0, 1000) } });
        counts.requirements.added += 1;
      } catch (error) {
        counts.requirements.failed += 1;
        problems.push(`${label} requirement ${what}: ${(error as Error).message}`);
      }
    }
  }

  console.log(dryRun ? 'Dry run: nothing was written.' : 'Done.');
  if (!(await prisma.admAcademicSession.count({ where: { isCurrent: true } })))
    console.log('No academic session is marked current yet. Set one in the console under Settings (/admissions/manage/settings) so eligibility checks know which year to use.');
  console.table(counts);
  if (problems.length) {
    console.log(`\n${problems.length} rows were not loaded:`);
    for (const problem of problems) console.log(`  - ${problem}`);
  }
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
