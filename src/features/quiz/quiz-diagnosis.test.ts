import assert from 'node:assert/strict';
import { test } from 'node:test';
import { platformNextStep } from './quiz-diagnosis';

const facts = (overallAttempted: number) => ({
  subjectName: 'Physics',
  scorePercent: 28,
  correctCount: 11,
  totalQuestions: 40,
  previousScorePercent: null,
  topics: [{ name: 'Mechanics', correct: 2, attempted: 9, overallCorrect: 3, overallAttempted }],
});

test('a first long paper is never called several weak quizzes', () => {
  assert.match(platformNextStep(facts(9)), /^Practise Mechanics/);
  assert.match(platformNextStep(facts(15)), /tutor session on Mechanics.*more than one quiz/);
});
