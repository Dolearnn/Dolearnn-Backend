/*
 * DEMO DATA for trying DoLearnn Admissions on a local database.
 *
 *   npx tsx scripts/seed-admissions-demo.ts
 *
 * Everything here is invented. The institutions are fictional, flagged
 * isDemo (the site shows a "sample data" banner on them) and their names say
 * "(sample data)". The numbers are made up for testing and must never be read
 * as real requirements or cut-off marks. The script refuses to run against
 * production or a Neon database.
 *
 * Local test accounts it creates (password for all three: DemoAdmissions1!):
 *   demo.admin@dolearnn.local       a platform admin (full console access)
 *   demo.learner@dolearnn.local     a learner with UTME and WAEC results
 *   demo.consultant@dolearnn.local  an approved consultant with open slots
 */
import 'dotenv/config';
import bcrypt from 'bcryptjs';
import { AuthProvider, Role } from '@prisma/client';
import { prisma } from '../src/lib/prisma';
import { applyAsConsultant, addSlots } from '../src/features/admissions/consult.service';
import * as data from '../src/features/admissions/manage-data.service';
import { decideConsultant } from '../src/features/admissions/manage-ops.service';
import { addSitting, saveInstitution, saveProfile, saveUtme } from '../src/features/admissions/profile.service';

const PASSWORD = 'DemoAdmissions1!';

function refuseProduction() {
  const url = process.env.DATABASE_URL ?? '';
  if (process.env.NODE_ENV === 'production' || /neon\.tech|amazonaws|supabase/i.test(url)) {
    console.error('Refusing to add demo admissions data: this looks like a production database.');
    process.exit(1);
  }
}

async function upsertUser(email: string, name: string, role: Role) {
  const passwordHash = await bcrypt.hash(PASSWORD, 10);
  return prisma.user.upsert({
    where: { email },
    update: {},
    create: { email, name, role, passwordHash, authProvider: AuthProvider.EMAIL },
    select: { id: true, email: true, role: true, name: true },
  });
}

async function course(slug: string, name: string, field: string, durationYears: number, careers: string[]) {
  const existing = await prisma.admCourse.findUnique({ where: { slug } });
  return existing ?? data.createCourse({ slug, name, field, durationYears, degree: ({ 'Medicine and Surgery': 'MBBS', 'Nursing Science': 'B.N.Sc', Law: 'LL.B' } as Record<string, string>)[name] ?? 'B.Sc', careers, aliases: [] });
}

const WAEC_POINTS = { A1: 8, B2: 7, B3: 6, C4: 5, C5: 4, C6: 3 };

async function main() {
  refuseProduction();
  const admin = await upsertUser('demo.admin@dolearnn.local', 'Demo Admissions Admin', Role.ADMIN);
  const sessions = await prisma.admAcademicSession.findMany({ orderBy: { startYear: 'asc' } });
  const current = sessions.find((session) => session.isCurrent);
  if (!current) throw new Error('Run prisma/admissions.sql first (it adds the academic sessions).');
  const past = sessions.filter((session) => session.startYear < current.startYear).slice(-3);

  const source =
    (await prisma.admDataSource.findFirst({ where: { title: { startsWith: 'DEMO' } } })) ??
    (await data.createSource(admin.id, {
      title: 'DEMO: invented sample data for testing (not real)',
      sourceType: 'OTHER',
      accessedAt: new Date(),
      notes: 'Created by scripts/seed-admissions-demo.ts. None of these figures are real.',
    }));

  const courses = {
    medicine: await course('medicine-and-surgery', 'Medicine and Surgery', 'Health Sciences', 6, ['Doctor', 'Surgeon', 'Public health officer']),
    nursing: await course('nursing-science', 'Nursing Science', 'Health Sciences', 5, ['Nurse', 'Midwife']),
    computer: await course('computer-science', 'Computer Science', 'Sciences', 4, ['Software developer', 'Data analyst']),
    law: await course('law', 'Law', 'Law', 5, ['Lawyer', 'Legal adviser']),
    accounting: await course('accounting', 'Accounting', 'Management Sciences', 4, ['Accountant', 'Auditor']),
    economics: await course('economics', 'Economics', 'Social Sciences', 4, ['Economist', 'Analyst']),
  };

  const science = (third: string, fourth: string) => [
    { pick: 1, from: ['ENG'] },
    { pick: 1, from: [third] },
    { pick: 1, from: [fourth] },
    { pick: 1, from: ['PHY', 'MTH'], label: 'Physics or Mathematics' },
  ];
  const plan = [
    { key: 'medicine', utme: science('BIO', 'CHM'), olevel: ['ENG', 'MTH', 'BIO', 'CHM', 'PHY'], min: 200, cut: [262, 268, 271] },
    { key: 'nursing', utme: science('BIO', 'CHM'), olevel: ['ENG', 'MTH', 'BIO', 'CHM', 'PHY'], min: 200, cut: [238, 241, 244] },
    { key: 'computer', utme: [{ pick: 1, from: ['ENG'] }, { pick: 1, from: ['MTH'] }, { pick: 1, from: ['PHY'] }, { pick: 1, from: ['CHM', 'BIO', 'ECO'] }], olevel: ['ENG', 'MTH', 'PHY', 'CHM'], min: 180, cut: [225, 230, 236] },
    { key: 'law', utme: [{ pick: 1, from: ['ENG'] }, { pick: 1, from: ['LIT'] }, { pick: 2, from: ['GOV', 'CRS', 'IRS', 'HIS', 'ECO'] }], olevel: ['ENG', 'MTH', 'LIT'], min: 200, cut: [250, 255, 258] },
    { key: 'accounting', utme: [{ pick: 1, from: ['ENG'] }, { pick: 1, from: ['MTH'] }, { pick: 1, from: ['ECO'] }, { pick: 1, from: ['ACC', 'COM', 'GOV'] }], olevel: ['ENG', 'MTH', 'ECO'], min: 180, cut: [215, 220, 224] },
    { key: 'economics', utme: [{ pick: 1, from: ['ENG'] }, { pick: 1, from: ['MTH'] }, { pick: 1, from: ['ECO'] }, { pick: 1, from: ['GOV', 'GEO', 'ACC', 'COM'] }], olevel: ['ENG', 'MTH', 'ECO'], min: 180, cut: [210, 214, 219] },
  ] as const;

  const institutions = [
    { slug: 'demo-federal-university', name: 'Demo Federal University (sample data)', shortName: 'DFU', type: 'UNIVERSITY', ownership: 'FEDERAL', state: 'Lagos', city: 'Ikeja', shift: 0 },
    { slug: 'demo-state-university', name: 'Demo State University (sample data)', shortName: 'DSU', type: 'UNIVERSITY', ownership: 'STATE', state: 'Oyo', city: 'Ibadan', shift: -18 },
    { slug: 'demo-private-university', name: 'Demo Private University (sample data)', shortName: 'DPU', type: 'UNIVERSITY', ownership: 'PRIVATE', state: 'Ogun', city: 'Abeokuta', shift: -35 },
  ] as const;

  for (const entry of institutions) {
    let institution = await prisma.admInstitution.findUnique({ where: { slug: entry.slug } });
    if (institution) {
      console.log(`${entry.name} already exists; skipping.`);
      continue;
    }
    institution = await data.createInstitution({
      slug: entry.slug,
      name: entry.name,
      shortName: entry.shortName,
      type: entry.type,
      ownership: entry.ownership,
      state: entry.state,
      city: entry.city,
      description: 'A fictional institution used to demonstrate DoLearnn Admissions. Nothing on this page is real.',
      isDemo: true,
      sourceId: source.id,
    });
    await data.setInstitutionStatus(institution.id, 'PUBLISHED');
    await data.verifyRecord(admin.id, { entityType: 'INSTITUTION', entityId: institution.id, status: 'VERIFIED', note: 'Demo data' });

    const faculty = await data.createFaculty(institution.id, { name: 'Faculty of Demo Studies' });
    const minimum = await data.createCutoff({
      institutionId: institution.id,
      sessionId: current.id,
      kind: 'INSTITUTION_MINIMUM',
      scoreType: 'UTME',
      value: entry.ownership === 'PRIVATE' ? 160 : 180,
      sourceId: source.id,
    });
    await data.verifyRecord(admin.id, { entityType: 'CUTOFF', entityId: minimum.id, status: 'VERIFIED', note: 'Demo data' });

    const formula = await data.createFormula({
      institutionId: institution.id,
      sessionId: current.id,
      name: 'Demo screening aggregate',
      offeringIds: [],
      components: [
        { key: 'utme', label: 'UTME', input: 'UTME_TOTAL', max: 400, weight: 50 },
        { key: 'post', label: 'Post-UTME screening', input: 'POST_UTME', max: 100, weight: 30 },
        { key: 'olevel', label: "O'Level (five subjects)", input: 'OLEVEL_POINTS', weight: 20, count: 5, subjects: ['ENG', 'MTH'], mode: 'LISTED_PLUS_BEST', gradePoints: WAEC_POINTS },
      ],
      rounding: { mode: 'ROUND', decimals: 2 },
      maxScore: 100,
      explanation: 'Demo formula: half from UTME, 30% from screening and 20% from five O\'Level grades. Invented for testing.',
      sourceId: source.id,
    });
    await data.verifyRecord(admin.id, { entityType: 'FORMULA', entityId: formula.id, status: 'VERIFIED', note: 'Demo data' });

    for (const item of plan) {
      const offering = await data.createOffering({ institutionId: institution.id, courseId: courses[item.key].id, facultyId: faculty.id, status: 'PUBLISHED', sourceId: source.id });
      const requirement = await data.upsertRequirement(admin.id, {
        offeringId: offering.id,
        sessionId: current.id,
        minUtmeScore: item.min + (entry.ownership === 'PRIVATE' ? -20 : 0),
        utmeRules: item.utme.map((rule) => ({ ...rule, from: [...rule.from] })),
        olevelRules: item.olevel.map((code) => ({ pick: 1, from: [code], minGrade: 'C6' })),
        olevelMinCredits: 5,
        olevelMaxSittings: item.key === 'medicine' ? 1 : 2,
        acceptedBodies: ['WAEC', 'NECO', 'NABTEB', 'WAEC_GCE', 'NECO_GCE'],
        postUtmeRequired: true,
        postUtmeMinScore: 50,
        postUtmeMaxScore: 100,
        otherConditions: item.key === 'law' ? ['Demo: an interview may be held for shortlisted candidates.'] : [],
        sourceId: source.id,
      });
      await data.verifyRecord(admin.id, { entityType: 'REQUIREMENT', entityId: requirement.id, status: 'VERIFIED', note: 'Demo data' });
      for (const [index, session] of past.entries()) {
        const cutoff = await data.createCutoff({
          institutionId: institution.id,
          offeringId: offering.id,
          sessionId: session.id,
          kind: 'DEPARTMENTAL',
          scoreType: 'UTME',
          value: Math.max(item.min, (item.cut[index] ?? item.cut[item.cut.length - 1]!) + entry.shift),
          sourceId: source.id,
        });
        await data.verifyRecord(admin.id, { entityType: 'CUTOFF', entityId: cutoff.id, status: 'VERIFIED', note: 'Demo data' });
      }
    }

    await data.createFact({
      institutionId: institution.id,
      sessionId: current.id,
      kind: 'FEES',
      title: 'Demo first-year fees',
      body: 'Invented figures for testing the fees display.',
      amountMin: entry.ownership === 'PRIVATE' ? 1_200_000 : 90_000,
      amountMax: entry.ownership === 'PRIVATE' ? 2_500_000 : 180_000,
      sortOrder: 0,
      sourceId: source.id,
    });
    const announcement = await data.createAnnouncement(admin.id, {
      institutionId: institution.id,
      sessionId: current.id,
      kind: 'POST_UTME_REGISTRATION',
      title: 'Demo: screening registration opens',
      body: 'This is a sample announcement for testing notifications. It is not a real admission notice.',
      deadline: new Date(Date.now() + 21 * 24 * 60 * 60 * 1000),
      sourceId: source.id,
    });
    await data.verifyRecord(admin.id, { entityType: 'ANNOUNCEMENT', entityId: announcement.id, status: 'VERIFIED', note: 'Demo data' });
    await data.publishAnnouncement(announcement.id, 'PUBLISHED');
    console.log(`Added ${entry.name}`);
  }

  // A learner with results.
  const learner = await upsertUser('demo.learner@dolearnn.local', 'Demo Learner', Role.STUDENT);
  if (!(await prisma.admProfile.findUnique({ where: { userId: learner.id } }))) {
    await saveProfile(learner.id, { consent: true, stateOfOrigin: 'Ogun', preferredStates: ['Lagos', 'Ogun', 'Oyo'], preferredTypes: ['UNIVERSITY'], preferredCourseIds: [courses.medicine.id, courses.nursing.id] });
    await saveUtme(learner.id, {
      examYear: current.startYear,
      scores: [
        { subjectCode: 'ENG', score: 68 },
        { subjectCode: 'BIO', score: 66 },
        { subjectCode: 'CHM', score: 62 },
        { subjectCode: 'PHY', score: 59 },
      ],
    });
    await addSitting(learner.id, {
      body: 'WAEC',
      examYear: current.startYear - 1,
      examSeries: 'MAY_JUNE',
      status: 'RELEASED',
      grades: [
        { subjectCode: 'ENG', grade: 'B3' },
        { subjectCode: 'MTH', grade: 'B2' },
        { subjectCode: 'BIO', grade: 'A1' },
        { subjectCode: 'CHM', grade: 'C4' },
        { subjectCode: 'PHY', grade: 'C5' },
        { subjectCode: 'CIV', grade: 'B2' },
        { subjectCode: 'AGR', grade: 'B3' },
      ],
    });
    const demoUniversity = await prisma.admInstitution.findUnique({ where: { slug: 'demo-federal-university' } });
    if (demoUniversity) await saveInstitution(learner.id, demoUniversity.id, true);
  }

  // An approved consultant with free times over the next two weeks.
  const consultantUser = await upsertUser('demo.consultant@dolearnn.local', 'Demo Consultant', Role.TEACHER);
  if (!(await prisma.admConsultant.findUnique({ where: { userId: consultantUser.id } }))) {
    const categories = await prisma.admConsultCategory.findMany({ take: 4, orderBy: { sortOrder: 'asc' } });
    const saved = await applyAsConsultant(consultantUser, {
      displayName: 'Demo Consultant (sample)',
      bio: 'A sample consultant profile for testing bookings. Sessions booked with this profile are not real consultations.',
      qualifications: ['Demo qualification'],
      yearsExperience: 6,
      price: 5000,
      sessionMinutes: 45,
      categoryIds: categories.map((category) => category.id),
    });
    await decideConsultant(saved.consultant!.id, { status: 'APPROVED' });
    await addSlots(consultantUser.id, { weekly: { weekdays: [1, 3, 5, 6], times: ['10:00', '14:00', '17:30'], weeks: 2 } });
  }

  console.log('Demo admissions data is ready. Sign in as demo.learner@dolearnn.local or demo.consultant@dolearnn.local (password in this file).');
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
