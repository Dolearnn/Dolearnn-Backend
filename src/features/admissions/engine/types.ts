/*
 * Plain data shapes the admissions engine works on. The engine never touches
 * the database: services load records, turn them into these shapes and pass
 * them in, so every rule can be tested on its own.
 */

export type Verification = 'UNVERIFIED' | 'VERIFIED' | 'OFFICIAL' | 'OUTDATED';
export type ExamBody = 'WAEC' | 'NECO' | 'NABTEB' | 'WAEC_GCE' | 'NECO_GCE';
export type ResultStatus = 'RELEASED' | 'AWAITING' | 'WITHHELD';
export type ScoreType = 'UTME' | 'AGGREGATE' | 'POST_UTME';
export type Outcome = 'ELIGIBLE' | 'NOT_ELIGIBLE' | 'INCOMPLETE' | 'UNABLE_TO_VERIFY';

/** Pick `pick` different subjects from `from` (subject codes). */
export type SubjectRule = { pick: number; from: string[]; label?: string };

/** As SubjectRule, each at `minGrade` or better (e.g. "C6" means a credit). */
export type OlevelRule = SubjectRule & { minGrade: string };

export type UtmeResultInput = {
  examYear: number;
  total: number;
  scores: Array<{ subjectCode: string; score: number }>;
};

export type OlevelSittingInput = {
  id: string;
  body: ExamBody;
  examYear: number;
  examSeries?: string | null;
  status: ResultStatus;
  grades: Array<{ subjectCode: string; grade: string }>;
};

export type PostUtmeInput = {
  institutionId: string;
  sessionStartYear?: number | null;
  score: number;
  maxScore: number;
};

export type StudentAcademics = {
  utme: UtmeResultInput[];
  sittings: OlevelSittingInput[];
  postUtme: PostUtmeInput[];
};

export type RequirementInput = {
  id: string;
  sessionName: string;
  sessionStartYear: number;
  minUtmeScore: number | null;
  utmeRules: SubjectRule[];
  olevelRules: OlevelRule[];
  olevelMinCredits: number;
  olevelMaxSittings: number;
  acceptedBodies: ExamBody[];
  postUtmeRequired: boolean;
  postUtmeMinScore: number | null;
  postUtmeMaxScore: number | null;
  otherConditions: string[];
  verification: Verification;
  source?: SourceRef | null;
};

export type SourceRef = {
  title: string;
  url: string | null;
  sourceType: string;
  accessedAt: string | null;
};

/** A cut-off mark, already narrowed to the institution/course being checked. */
export type CutoffInput = {
  kind: string;
  scoreType: ScoreType;
  value: number;
  maxScore: number | null;
  sessionName: string;
  sessionStartYear: number;
  verification: Verification;
  label?: string | null;
  source?: SourceRef | null;
};

export type CheckStatus =
  | 'MET'
  | 'NOT_MET'
  // The learner has not entered the result this check needs.
  | 'MISSING'
  // Cannot be done yet, e.g. Post-UTME not written. Does not block eligibility.
  | 'PENDING'
  // The requirement data does not say; we cannot judge.
  | 'UNKNOWN'
  // A condition we cannot check automatically; the learner must confirm it.
  | 'MANUAL'
  // Worth knowing, but does not change the outcome.
  | 'WARNING';

export type EligibilityCheck = {
  key: string;
  requirement: string;
  studentResult: string;
  status: CheckStatus;
  explanation: string;
  /** What to do about it, when there is something to do. */
  action?: string;
};
