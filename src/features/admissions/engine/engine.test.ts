import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { applyRounding, computeAggregate, postUtmeNeeded, validateFormula, type FormulaInput } from './aggregate';
import { evaluateEligibility, type EligibilityInput } from './eligibility';
import { gradeRank, isCredit, isValidGrade, meetsGrade } from './grades';
import { matchRules } from './matching';
import { buildRecommendations, classify, pickBenchmark, type Candidate, type Preferences } from './recommend';
import type { CutoffInput, OlevelSittingInput, RequirementInput, StudentAcademics } from './types';

const name = (code: string) => code;

const CS_REQUIREMENT: RequirementInput = {
  id: 'req-cs',
  sessionName: '2026/2027',
  sessionStartYear: 2026,
  minUtmeScore: 200,
  utmeRules: [
    { pick: 1, from: ['ENG'] },
    { pick: 2, from: ['MTH', 'PHY'] },
    { pick: 1, from: ['CHM', 'BIO', 'ECO', 'GEO'] },
  ],
  olevelRules: [
    { pick: 4, from: ['ENG', 'MTH', 'PHY', 'CHM'], minGrade: 'C6' },
    { pick: 1, from: ['BIO', 'AGR', 'ECO', 'GEO', 'FMT'], minGrade: 'C6' },
  ],
  olevelMinCredits: 5,
  olevelMaxSittings: 2,
  acceptedBodies: ['WAEC', 'NECO', 'NABTEB', 'WAEC_GCE', 'NECO_GCE'],
  postUtmeRequired: true,
  postUtmeMinScore: null,
  postUtmeMaxScore: 100,
  otherConditions: [],
  verification: 'VERIFIED',
};

function sitting(id: string, grades: Record<string, string>, extra: Partial<OlevelSittingInput> = {}): OlevelSittingInput {
  return {
    id,
    body: 'WAEC',
    examYear: 2025,
    status: 'RELEASED',
    grades: Object.entries(grades).map(([subjectCode, grade]) => ({ subjectCode, grade })),
    ...extra,
  };
}

function student(overrides: Partial<StudentAcademics> = {}): StudentAcademics {
  return {
    utme: [
      {
        examYear: 2026,
        total: 248,
        scores: [
          { subjectCode: 'ENG', score: 62 },
          { subjectCode: 'MTH', score: 71 },
          { subjectCode: 'PHY', score: 58 },
          { subjectCode: 'CHM', score: 57 },
        ],
      },
    ],
    sittings: [sitting('s1', { ENG: 'C4', MTH: 'B3', PHY: 'B2', CHM: 'C5', BIO: 'C6', CIV: 'A1' })],
    postUtme: [],
    ...overrides,
  };
}

function check(input: Partial<EligibilityInput> = {}) {
  return evaluateEligibility({
    requirement: CS_REQUIREMENT,
    student: student(),
    institutionId: 'inst-1',
    utmeMinimum: { value: 200, level: 'COURSE', sessionName: '2026/2027', verification: 'VERIFIED', label: 'course minimum' },
    subjectName: name,
    ...input,
  });
}

describe('grades', () => {
  it('ranks WAEC and NABTEB grades on one scale', () => {
    assert.equal(gradeRank('B3'), 3);
    assert.equal(gradeRank('a3'), 3);
    assert.equal(gradeRank('P7'), 7);
    assert.equal(gradeRank('X1'), null);
  });
  it('treats C6 and better as a credit', () => {
    assert.ok(isCredit('C6'));
    assert.ok(!isCredit('D7'));
    assert.ok(meetsGrade('B2', 'C4'));
    assert.ok(!meetsGrade('C5', 'C4'));
  });
  it('accepts only the grades each body awards', () => {
    assert.ok(isValidGrade('WAEC', 'B2'));
    assert.ok(!isValidGrade('WAEC', 'A2'));
    assert.ok(isValidGrade('NABTEB', 'A2'));
    assert.ok(!isValidGrade('NABTEB', 'B2'));
  });
});

describe('subject matching', () => {
  it('counts each subject once across overlapping rules', () => {
    const rules = [
      { pick: 2, from: ['MTH', 'PHY', 'CHM'] },
      { pick: 1, from: ['PHY', 'BIO'] },
    ];
    // A greedy pass could put PHY in the first rule and leave the second empty.
    const result = matchRules(rules, ['PHY', 'MTH', 'CHM']);
    assert.equal(result.satisfied, true);
    assert.deepEqual(result.rules[1].matched, ['PHY']);
  });
  it('reports how many places are short', () => {
    const result = matchRules([{ pick: 3, from: ['MTH', 'PHY', 'CHM'] }], ['MTH']);
    assert.equal(result.satisfied, false);
    assert.equal(result.rules[0].short, 2);
  });
});

describe('eligibility', () => {
  it('is ELIGIBLE when every rule is met, with Post-UTME still to come', () => {
    const result = check();
    assert.equal(result.outcome, 'ELIGIBLE');
    assert.equal(result.checks.find((entry) => entry.key === 'post-utme')?.status, 'PENDING');
  });

  it('is NOT_ELIGIBLE when a required O’Level subject is missing', () => {
    const result = check({
      student: student({ sittings: [sitting('s1', { ENG: 'C4', MTH: 'B3', PHY: 'B2', BIO: 'C6', ECO: 'B3' })] }),
    });
    assert.equal(result.outcome, 'NOT_ELIGIBLE');
    const rule = result.checks.find((entry) => entry.key === 'olevel-rule-0');
    assert.equal(rule?.status, 'NOT_MET');
    assert.match(rule!.explanation, /1 more subject/);
  });

  it('is NOT_ELIGIBLE for a UTME combination that does not fit', () => {
    const result = check({
      student: student({
        utme: [
          {
            examYear: 2026,
            total: 260,
            scores: [
              { subjectCode: 'ENG', score: 70 },
              { subjectCode: 'LIT', score: 60 },
              { subjectCode: 'GOV', score: 70 },
              { subjectCode: 'CRS', score: 60 },
            ],
          },
        ],
      }),
    });
    assert.equal(result.outcome, 'NOT_ELIGIBLE');
    assert.equal(result.checks.find((entry) => entry.key === 'utme-subjects-1')?.status, 'NOT_MET');
  });

  it('is NOT_ELIGIBLE below the UTME minimum', () => {
    const result = check({ utmeMinimum: { value: 250, level: 'INSTITUTION', sessionName: '2026/2027', verification: 'VERIFIED', label: 'institution' } });
    assert.equal(result.outcome, 'NOT_ELIGIBLE');
    assert.match(result.checks[0].explanation, /2 below/);
  });

  it('combines two sittings when allowed', () => {
    const two = student({
      sittings: [
        sitting('s1', { ENG: 'C4', MTH: 'F9', PHY: 'B2', CHM: 'C5', BIO: 'C6' }),
        sitting('s2', { MTH: 'C6', ENG: 'D7' }, { body: 'NECO', examYear: 2025 }),
      ],
    });
    const result = check({ student: two });
    assert.equal(result.outcome, 'ELIGIBLE');
    assert.equal(result.olevelUsed?.sittingIds.length, 2);
    assert.equal(result.olevelUsed?.grades.ENG, 'C4');
  });

  it('explains when only the sittings limit stands in the way', () => {
    const two = student({
      sittings: [
        sitting('s1', { ENG: 'C4', MTH: 'F9', PHY: 'B2', CHM: 'C5', BIO: 'C6' }),
        sitting('s2', { MTH: 'C6' }, { body: 'NECO' }),
      ],
    });
    const result = check({ student: two, requirement: { ...CS_REQUIREMENT, olevelMaxSittings: 1 } });
    assert.equal(result.outcome, 'NOT_ELIGIBLE');
    assert.equal(result.checks.find((entry) => entry.key === 'olevel-sittings')?.status, 'NOT_MET');
  });

  it('ignores results from examinations the course does not accept', () => {
    const result = check({ requirement: { ...CS_REQUIREMENT, acceptedBodies: ['NECO'] } });
    assert.equal(result.outcome, 'INCOMPLETE');
    assert.ok(result.checks.some((entry) => entry.key.startsWith('olevel-body') && entry.status === 'WARNING'));
  });

  it('is INCOMPLETE while the O’Level result is awaited', () => {
    const result = check({ student: student({ sittings: [sitting('s1', {}, { status: 'AWAITING' })] }) });
    assert.equal(result.outcome, 'INCOMPLETE');
  });

  it('is INCOMPLETE without a UTME result', () => {
    const result = check({ student: student({ utme: [] }) });
    assert.equal(result.outcome, 'INCOMPLETE');
  });

  it('is UNABLE_TO_VERIFY without a requirement on record', () => {
    const result = check({ requirement: null });
    assert.equal(result.outcome, 'UNABLE_TO_VERIFY');
  });

  it('is UNABLE_TO_VERIFY when no UTME minimum is known', () => {
    const result = check({ utmeMinimum: null });
    assert.equal(result.outcome, 'UNABLE_TO_VERIFY');
  });

  it('gives only a provisional outcome on unverified requirements', () => {
    const result = check({ requirement: { ...CS_REQUIREMENT, verification: 'UNVERIFIED' } });
    assert.equal(result.outcome, 'UNABLE_TO_VERIFY');
    assert.equal(result.provisionalOutcome, 'ELIGIBLE');
  });

  it('compares a Post-UTME score with its minimum', () => {
    const requirement = { ...CS_REQUIREMENT, postUtmeMinScore: 50 };
    const low = check({ requirement, student: student({ postUtme: [{ institutionId: 'inst-1', score: 40, maxScore: 100 }] }) });
    assert.equal(low.outcome, 'NOT_ELIGIBLE');
    const scaled = check({ requirement, student: student({ postUtme: [{ institutionId: 'inst-1', score: 30, maxScore: 50 }] }) });
    assert.equal(scaled.outcome, 'ELIGIBLE');
    const elsewhere = check({ requirement, student: student({ postUtme: [{ institutionId: 'other', score: 90, maxScore: 100 }] }) });
    assert.equal(elsewhere.checks.find((entry) => entry.key === 'post-utme')?.status, 'PENDING');
  });

  it('lists conditions it cannot check without changing the outcome', () => {
    const result = check({ requirement: { ...CS_REQUIREMENT, otherConditions: ['Must be 16 by October'] } });
    assert.equal(result.outcome, 'ELIGIBLE');
    assert.equal(result.checks.at(-1)?.status, 'MANUAL');
  });
});

const FORMULA: FormulaInput = {
  name: 'UTME 50, Post-UTME 30, O’Level 20',
  maxScore: 100,
  rounding: { mode: 'ROUND', decimals: 2 },
  components: [
    { key: 'utme', label: 'UTME', input: 'UTME_TOTAL', max: 400, weight: 50 },
    { key: 'post', label: 'Post-UTME', input: 'POST_UTME', max: 100, weight: 30 },
    {
      key: 'olevel',
      label: "O'Level",
      input: 'OLEVEL_POINTS',
      weight: 20,
      count: 5,
      subjects: ['ENG', 'MTH'],
      mode: 'LISTED_PLUS_BEST',
      gradePoints: { A1: 6, B2: 5, B3: 4, C4: 3, C5: 2, C6: 1 },
    },
  ],
};

describe('aggregate', () => {
  it('applies each weighted component and shows the working', () => {
    const result = computeAggregate(FORMULA, {
      utmeTotal: 280,
      postUtme: { score: 60, maxScore: 100 },
      olevelGrades: { ENG: 'C4', MTH: 'B3', PHY: 'B2', CHM: 'C5', BIO: 'C6', CIV: 'A1' },
    });
    // UTME 280/400×50 = 35; Post 60/100×30 = 18;
    // O'Level ENG 3 + MTH 4 + best three others (CIV 6, PHY 5, CHM 2) = 20 of 30 → 13.33.
    assert.equal(result.steps[0].value, 35);
    assert.equal(result.steps[1].value, 18);
    assert.equal(Number(result.steps[2].value!.toFixed(2)), 13.33);
    assert.equal(result.total, 66.33);
    assert.match(result.steps[0].working, /280 ÷ 400 × 50/);
  });

  it('reports missing inputs instead of guessing', () => {
    const result = computeAggregate(FORMULA, { utmeTotal: 280, olevelGrades: { ENG: 'C4' } });
    assert.equal(result.total, null);
    assert.ok(result.missing.includes('Post-UTME score'));
    assert.ok(result.missing.some((entry) => entry.includes("O'Level")));
  });

  it('scores only the listed subjects in LISTED mode', () => {
    const listed: FormulaInput = {
      name: 'O’Level only',
      maxScore: 10,
      rounding: { mode: 'NONE', decimals: 2 },
      components: [
        { key: 'o', label: 'O', input: 'OLEVEL_POINTS', weight: 10, count: 2, subjects: ['ENG', 'MTH'], mode: 'LISTED', gradePoints: { A1: 2, B2: 1 } },
      ],
    };
    assert.equal(computeAggregate(listed, { olevelGrades: { ENG: 'A1', MTH: 'B2', PHY: 'A1' } }).total, 7.5);
  });

  it('rounds as the formula says', () => {
    assert.equal(applyRounding(66.335, { mode: 'ROUND', decimals: 2 }), 66.34);
    assert.equal(applyRounding(66.339, { mode: 'FLOOR', decimals: 1 }), 66.3);
    assert.equal(applyRounding(66.301, { mode: 'CEIL', decimals: 0 }), 67);
  });

  it('rejects formulas whose weights do not add up', () => {
    const problems = validateFormula({ ...FORMULA, maxScore: 90 });
    assert.ok(problems.some((problem) => problem.includes('add up')));
    assert.deepEqual(validateFormula(FORMULA), []);
  });

  it('works out the Post-UTME score needed for a target', () => {
    const needed = postUtmeNeeded(FORMULA, { utmeTotal: 280, olevelGrades: { ENG: 'C4', MTH: 'B3', PHY: 'B2', CHM: 'C5', BIO: 'C6', CIV: 'A1' } }, 60);
    // 60 - (35 + 13.333) = 11.667 of 30 → 38.89/100.
    assert.equal(needed?.needed, 38.89);
    assert.equal(needed?.possible, true);
  });
});

function cutoff(value: number, extra: Partial<CutoffInput> = {}): CutoffInput {
  return {
    kind: 'DEPARTMENTAL',
    scoreType: 'UTME',
    value,
    maxScore: 400,
    sessionName: '2025/2026',
    sessionStartYear: 2025,
    verification: 'VERIFIED',
    ...extra,
  };
}

function candidate(cutoffs: CutoffInput[], extra: Partial<Candidate> = {}): Candidate {
  return {
    offeringId: 'off-1',
    institution: { id: 'inst-1', slug: 'demo', name: 'Demo University', shortName: null, state: 'Lagos', city: null, type: 'UNIVERSITY', ownership: 'FEDERAL', isDemo: true },
    course: { id: 'course-cs', slug: 'computer-science', name: 'Computer Science', field: 'Computing' },
    eligibility: check(),
    requirementVerification: 'VERIFIED',
    requirementSession: '2026/2027',
    cutoffs,
    formula: null,
    ...extra,
  };
}

describe('recommendations', () => {
  it('is COMPETITIVE at or above the latest verified cut-off', () => {
    const result = classify(candidate([cutoff(240), cutoff(260, { sessionName: '2023/2024', sessionStartYear: 2023 })]));
    assert.equal(result.tier, 'COMPETITIVE');
    assert.equal(result.margin, 8);
  });

  it('is REACH just below, and left out well below', () => {
    assert.equal(classify(candidate([cutoff(260)])).tier, 'REACH');
    assert.equal(classify(candidate([cutoff(290)])).tier, 'BELOW');
  });

  it('never decides a group from an unverified cut-off', () => {
    const result = classify(candidate([cutoff(200, { verification: 'UNVERIFIED' })]));
    assert.equal(result.tier, 'ALTERNATIVE');
    assert.equal(pickBenchmark([cutoff(200, { verification: 'UNVERIFIED' })], true), null);
  });

  it('works out the Post-UTME needed against an aggregate cut-off', () => {
    const formula = { ...FORMULA, verification: 'VERIFIED' as const, sessionName: '2025/2026' };
    // UTME 248 → 31, O'Level → 13.33; 58 needs 13.67 of 30 → 45.56/100.
    const result = classify(candidate([cutoff(58, { scoreType: 'AGGREGATE', maxScore: 100 })], { formula }));
    assert.equal(result.tier, 'COMPETITIVE');
    assert.equal(result.postUtmeNeeded?.needed, 45.56);
    const hard = classify(candidate([cutoff(70, { scoreType: 'AGGREGATE', maxScore: 100 })], { formula }));
    assert.equal(hard.tier, 'REACH');
    const impossible = classify(candidate([cutoff(76, { scoreType: 'AGGREGATE', maxScore: 100 })], { formula }));
    assert.equal(impossible.tier, 'BELOW');
  });

  it('does not compare aggregates without a verified formula', () => {
    const formula = { ...FORMULA, verification: 'UNVERIFIED' as const, sessionName: '2025/2026' };
    assert.equal(classify(candidate([cutoff(60, { scoreType: 'AGGREGATE' })], { formula })).tier, 'ALTERNATIVE');
  });

  it('groups candidates and keeps ineligible preferred courses aside with reasons', () => {
    const prefs: Preferences = { courseIds: ['course-cs'], relatedFields: [], institutionIds: [], states: ['Lagos'], types: [], ownership: [] };
    const ineligible = candidate([], {
      offeringId: 'off-2',
      eligibility: check({ utmeMinimum: { value: 280, level: 'COURSE', sessionName: '2026/2027', verification: 'VERIFIED', label: 'course minimum' } }),
    });
    const unverified = candidate([], { offeringId: 'off-3', eligibility: check({ requirement: { ...CS_REQUIREMENT, verification: 'UNVERIFIED' } }) });
    const report = buildRecommendations([candidate([cutoff(230)]), ineligible, unverified], student(), prefs, name);
    assert.equal(report.tiers.COMPETITIVE.length, 1);
    assert.ok(report.tiers.COMPETITIVE[0].preferenceReasons.includes('A course you chose'));
    assert.equal(report.notEligible.length, 1);
    assert.equal(report.unassessed.length, 1);
    assert.equal(report.counts.considered, 3);
    assert.ok(report.strengths.some((entry) => entry.subject === 'MTH'));
  });
});
