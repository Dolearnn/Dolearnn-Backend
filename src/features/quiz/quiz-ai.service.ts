import Anthropic from '@anthropic-ai/sdk';
import { QuizAttemptStatus } from '@prisma/client';
import { env } from '../../config/env';
import { AppError } from '../../lib/http';
import { prisma } from '../../lib/prisma';
import { loadQuestionPicture, type PictureBlock } from './question-picture';

type QuestionOption = { id: string; text: string };

// Kept identical on every call so it is a stable prompt prefix.
const SYSTEM_PROMPT = `You are a patient, encouraging tutor helping Nigerian secondary-school students prepare for external examinations.

You will be given a multiple-choice question together with its official answer key. The answer key is authoritative: explain why that option is correct.

If the question has a diagram, it is attached. Read it closely, take the values and labels you need from it, and refer to them by name so the student can follow on the diagram.

The student sees only your reply. Never mention the answer key, the answer key note, or what you were or were not given.

If you believe the key is wrong, or the diagram does not match the question, still explain the keyed answer, then add one final line for the school's staff that starts with "REVIEW:" saying what looks off. It is removed before the student sees the reply. Most replies need no REVIEW line. Never write one because a result was rounded or the key is only the closest option.

Write in plain text (no markdown symbols, no bullet characters, no bold). Use exactly these three short parts, each starting on its own line:
Answer: one sentence naming the correct option and its value.
Steps: the working or reasoning as short numbered lines (1. 2. 3.), using formulas and numbers where relevant.
Watch out: one or two sentences on the mistake that makes a wrong option tempting.

Keep the reply under 170 words. Use simple English. Do not greet the student or add closing remarks.`;

let client: Anthropic | null = null;

export function aiExplanationsEnabled() {
  return Boolean(env.ANTHROPIC_API_KEY);
}

function getClient() {
  if (!env.ANTHROPIC_API_KEY) {
    throw new AppError(503, 'AI explanations are not switched on yet.');
  }
  client ??= new Anthropic({ apiKey: env.ANTHROPIC_API_KEY });
  return client;
}

// Two learners asking about the same new question at once share one model call.
const inflight = new Map<string, Promise<string>>();

// Saved with the model's name, so an explanation written without the diagram
// can be told apart and written again.
const WITH_PICTURE = '+picture';

/** Splits the student's text from the line meant for staff ("Note:" in older ones). */
export function splitReview(text: string) {
  const at = text.search(/^(REVIEW|Note):/m);
  if (at < 0) return { body: text.trim(), review: null };
  return { body: text.slice(0, at).trim(), review: text.slice(at).replace(/^(REVIEW|Note):\s*/, '').trim() || null };
}

// Puts the AI's doubt beside the students' own reports, once per question.
async function reportDoubt(questionId: string, review: string) {
  const prefix = 'AI tutor: ';
  try {
    const known = await prisma.questionReport.findFirst({
      where: { kind: 'bank', questionId, note: { startsWith: prefix } },
      select: { id: true },
    });
    if (known) return;
    await prisma.questionReport.create({
      data: { kind: 'bank', questionId, reason: 'wrong_answer', note: `${prefix}${review}`.slice(0, 500) },
    });
  } catch (error) {
    console.error(`Could not save the AI's doubt about question ${questionId}`, error);
  }
}

async function generateExplanation(question: {
  id: string;
  text: string;
  options: QuestionOption[];
  correctOptionId: string;
  explanation: string | null;
  subjectName: string;
  topicName: string;
  hasPicture: boolean;
  picture: PictureBlock | null;
}): Promise<string> {
  const optionLines = question.options
    .map((option) => `${option.id}. ${option.text}`)
    .join('\n');
  const correct = question.options.find(
    (option) => option.id === question.correctOptionId,
  );

  const prompt = [
    `Subject: ${question.subjectName} (${question.topicName})`,
    '',
    `Question: ${question.text}`,
    optionLines,
    '',
    `Official answer key: ${question.correctOptionId}. ${correct?.text ?? ''}`,
    question.explanation ? `Answer key note: ${question.explanation}` : '',
    question.hasPicture && !question.picture
      ? 'The diagram could not be attached. Rely on the answer key note, and do not describe anything in the diagram that the note does not give.'
      : '',
  ]
    .filter((line, index, all) => line !== '' || all[index - 1] !== '')
    .join('\n');

  let response: Anthropic.Beta.BetaMessage;
  try {
    response = await getClient().beta.messages.create({
      model: env.AI_MODEL,
      max_tokens: 4096,
      output_config: { effort: 'medium' },
      // If a safety filter wrongly declines a question, the API retries it on a
      // fallback model instead of failing.
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      system: SYSTEM_PROMPT,
      messages: [
        {
          role: 'user',
          content: question.picture ? [question.picture, { type: 'text', text: prompt }] : prompt,
        },
      ],
    });
  } catch (error) {
    if (error instanceof AppError) throw error;
    if (error instanceof Anthropic.AuthenticationError) {
      console.error('Anthropic rejected the API key', error.message);
      throw new AppError(503, 'AI explanations are not available right now.');
    }
    if (error instanceof Anthropic.RateLimitError) {
      throw new AppError(503, 'The AI tutor is busy. Please try again in a minute.');
    }
    if (error instanceof Anthropic.APIError) {
      console.error(`Anthropic API error ${error.status}`, error.message);
      throw new AppError(502, 'Could not get an explanation. Please try again.');
    }
    throw error;
  }

  if (response.stop_reason === 'refusal' || response.stop_reason === 'max_tokens') {
    console.error(`Explanation for ${question.id} stopped: ${response.stop_reason}`);
    throw new AppError(502, 'Could not get an explanation for this question.');
  }

  const text = response.content
    .flatMap((block) => (block.type === 'text' ? [block.text] : []))
    .join('\n')
    .trim();

  if (!text) {
    throw new AppError(502, 'Could not get an explanation for this question.');
  }

  const { body, review } = splitReview(text);
  if (!body) {
    throw new AppError(502, 'Could not get an explanation for this question.');
  }
  if (review) {
    console.warn(`AI flagged a possible problem on question ${question.id}`);
    await reportDoubt(question.id, review);
  }
  return body;
}

export async function explainQuestion(
  userId: string,
  attemptId: string,
  questionId: string,
) {
  const attempt = await prisma.quizAttempt.findFirst({
    where: { id: attemptId, userId },
    select: { status: true, questionIds: true },
  });

  if (!attempt) {
    throw new AppError(404, 'Quiz attempt not found');
  }

  // Explanations reveal the answer, so they only open after the quiz is submitted.
  if (attempt.status !== QuizAttemptStatus.SUBMITTED) {
    throw new AppError(409, 'Submit the quiz to see explanations.');
  }

  if (!attempt.questionIds.includes(questionId)) {
    throw new AppError(404, 'Question not found in this quiz');
  }

  const [stored, question] = await Promise.all([
    prisma.questionExplanation.findUnique({
      where: { questionId },
      select: { body: true, model: true, createdAt: true },
    }),
    prisma.question.findUnique({
      where: { id: questionId },
      select: {
        id: true,
        text: true,
        imageUrl: true,
        options: true,
        correctOptionId: true,
        explanation: true,
        updatedAt: true,
        subject: { select: { name: true } },
        topic: { select: { name: true } },
      },
    }),
  ]);
  if (!question) throw new AppError(404, 'Question not found');

  // One written before the question was last edited may explain an old answer.
  const usable = stored && stored.createdAt >= question.updatedAt ? splitReview(stored.body).body : null;
  const sawPicture = !question.imageUrl || stored?.model.endsWith(WITH_PICTURE);
  if (usable && sawPicture) {
    return { explanation: usable, cached: true };
  }

  const pending = inflight.get(questionId);
  if (pending) {
    return { explanation: await pending, cached: false };
  }

  const generation = (async () => {
    const picture = question.imageUrl ? await loadQuestionPicture(question.imageUrl) : null;
    // Without the diagram a new one would be no better than the saved one.
    if (usable && !picture) return usable;

    let body: string;
    try {
      body = await generateExplanation({
        id: question.id,
        text: question.text,
        options: question.options as QuestionOption[],
        correctOptionId: question.correctOptionId,
        explanation: question.explanation,
        subjectName: question.subject.name,
        topicName: question.topic.name,
        hasPicture: Boolean(question.imageUrl),
        picture,
      });
    } catch (error) {
      if (usable) return usable;
      throw error;
    }

    const saved = {
      body,
      model: picture ? `${env.AI_MODEL}${WITH_PICTURE}` : env.AI_MODEL,
      createdAt: new Date(),
    };
    await prisma.questionExplanation.upsert({
      where: { questionId },
      create: { questionId, ...saved },
      update: saved,
    });
    return body;
  })();

  inflight.set(questionId, generation);
  try {
    return { explanation: await generation, cached: false };
  } finally {
    inflight.delete(questionId);
  }
}
