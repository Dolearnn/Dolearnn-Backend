import { env } from '../../config/env';
import { emailReady } from '../../lib/email';
import { AppError } from '../../lib/http';
import { prisma } from '../../lib/prisma';
import { messageEmail, tryEmail, type Message } from './deliver';
import { NO_RESULTS, resultsByKind, type Goal } from './results';

/*
 * The automatic messages: what each is, whether it is on, and its wording.
 * The words live in the code that sends each one; an admin can replace them
 * here with a template, and from then on the template is used.
 */
const DAY_MS = 24 * 60 * 60 * 1000;
export const RESULTS_DAYS = 30;

type Vars = Record<string, string>;
type AutoDefinition = {
  kind: string;
  name: string;
  when: string;
  channels: Array<'in_app' | 'email' | 'whatsapp'>;
  goal: Goal;
  /** What acting on it means, for the results. */
  acted: string;
  /** The words an admin starts from, with the {details} this message can use. */
  template: { title: string; body: string; cta: string };
  /** A made-up learner, for the preview and the test send. */
  sample: Vars;
  /** Built from the learner's week, so its words cannot be edited. */
  fixed?: boolean;
};

const BOTH: AutoDefinition['channels'] = ['in_app', 'email'];
const PRACTISED = 'Finished a quiz';
const RENEWED = 'Renewed Pro';
const plan = { plan: 'Pro Monthly', price: '₦7,000' };

export const AUTO_MESSAGES: AutoDefinition[] = [
  {
    kind: 'welcome',
    name: 'Welcome',
    when: 'Right after sign-up',
    channels: BOTH,
    goal: 'PRACTISE',
    acted: PRACTISED,
    template: {
      title: 'Welcome to DoLearnn',
      body: 'Find your weak topics in about 3 minutes. Answer 10 questions and we will show you what to fix first.',
      cta: 'Start my 10 questions',
    },
    sample: {},
  },
  {
    kind: 'first_check',
    name: 'First check is waiting',
    when: '1 hour after sign-up, if no quiz yet',
    channels: BOTH,
    goal: 'PRACTISE',
    acted: PRACTISED,
    template: {
      title: 'Your 10-question check is waiting',
      body: 'It takes about 3 minutes and shows you which topics to fix first.',
      cta: 'Start now',
    },
    sample: {},
  },
  {
    kind: 'weak_topics',
    name: 'Weakest topics are ready',
    when: 'After the first quiz',
    channels: ['in_app'],
    goal: 'PRACTISE',
    acted: PRACTISED,
    template: { title: 'Your weakest topics are ready', body: 'From your first quiz: {topics}.', cta: 'See them' },
    sample: { topics: 'Algebra, Mechanics, Electrolysis' },
  },
  {
    kind: 'day_two_mission',
    name: "Today's mission",
    when: 'The day after sign-up, 6 pm',
    channels: BOTH,
    goal: 'PRACTISE',
    acted: PRACTISED,
    template: { title: "Today's mission: 5 questions on {topic}", body: 'About five minutes. Tap to start.', cta: 'Start my mission' },
    sample: { topic: 'Algebra' },
  },
  {
    kind: 'prove_it',
    name: 'Prove it: retake',
    when: 'Day 3 to 5, if no retake yet',
    channels: BOTH,
    goal: 'RETAKE',
    acted: 'Finished a retake',
    template: {
      title: 'Prove it: retake {topic}',
      body: 'You scored {score}% on it in your first quiz. New questions, same topics: see your score move.',
      cta: 'Retake',
    },
    sample: { topic: 'Algebra', score: '40' },
  },
  {
    kind: 'comeback',
    name: 'Come back',
    when: 'After 5 quiet days',
    channels: BOTH,
    goal: 'PRACTISE',
    acted: PRACTISED,
    template: { title: '5 quick questions to get back on track', body: 'On {topic}. About five minutes.', cta: 'Start' },
    sample: { topic: 'Algebra' },
  },
  {
    kind: 'week_check',
    name: 'How did your week go?',
    when: 'Sunday, 5 pm, after a week with practice',
    channels: BOTH,
    goal: 'WEEK_CHECK',
    acted: 'Answered the weekly check',
    template: {
      title: 'How did your week go?',
      body: 'You practised on {days}. Answer 3 quick questions and see this week beside last week.',
      cta: 'Open my week',
    },
    sample: { days: '3 days' },
  },
  {
    kind: 'parent_report',
    name: 'Parent report',
    when: 'Sunday, 6 pm, for Pro students with a parent’s number. An admin presses send',
    channels: ['whatsapp'],
    goal: 'OPEN',
    acted: 'Opened the report',
    template: { title: 'Weekly parent report', body: 'Days practised, score, most improved topic, next focus and next class.', cta: 'See progress' },
    sample: {},
    fixed: true,
  },
  {
    kind: 'study_reminder_streak',
    name: 'Streak ends tonight',
    when: 'Evenings, when a streak is about to end',
    channels: ['email'],
    goal: 'PRACTISE',
    acted: PRACTISED,
    template: { title: 'Your {streak}-day streak ends tonight', body: 'One short quiz today keeps it going.', cta: 'Keep my streak' },
    sample: { streak: '4' },
  },
  {
    kind: 'study_reminder_mistakes',
    name: 'Questions to try again',
    when: 'Evenings, when missed questions are due again',
    channels: ['email'],
    goal: 'PRACTISE',
    acted: PRACTISED,
    template: {
      title: 'Ready to try again: {questions}',
      body: 'You got these wrong earlier. Trying them again takes about five minutes and helps the right answer stick.',
      cta: 'Try them again',
    },
    sample: { questions: '6 questions' },
  },
  {
    kind: 'last_message',
    name: 'Last message',
    when: 'After 21 quiet days',
    channels: BOTH,
    goal: 'PRACTISE',
    acted: PRACTISED,
    template: {
      title: 'Your progress is saved',
      body: 'This is our last reminder. Your topics and scores will be here whenever you are ready to carry on.',
      cta: 'Carry on',
    },
    sample: {},
  },
  {
    kind: 'class_reminder',
    name: 'Class in 1 hour',
    when: '1 hour before each live class',
    channels: BOTH,
    goal: 'CLASS',
    acted: 'Joined a class',
    template: { title: '{subject} class at {time}', body: 'Join opens 10 minutes before the start.', cta: 'Open the class' },
    sample: { subject: 'Physics', time: '6 pm' },
  },
  {
    kind: 'missed_class',
    name: 'Missed a class',
    when: 'When the recording or notes are added',
    channels: BOTH,
    goal: 'OPEN',
    acted: 'Opened the class page',
    template: {
      title: 'You missed {subject}',
      body: 'Notes and recording are ready. Watch it before the next class.',
      cta: 'Watch the recording',
    },
    sample: { subject: 'Physics' },
  },
  {
    kind: 'renewal_five_days',
    name: 'Pro ends in 5 days',
    when: '5 days before Pro ends',
    channels: BOTH,
    goal: 'PAY',
    acted: RENEWED,
    template: {
      title: 'Your Pro plan ends in {days}',
      body: 'Pro does not renew by itself. Renew {plan} for {price} to keep unlimited practice.',
      cta: 'Renew Pro',
    },
    sample: { ...plan, days: '5 days' },
  },
  {
    kind: 'renewal_one_day',
    name: 'Pro ends tomorrow',
    when: 'The day before Pro ends',
    channels: BOTH,
    goal: 'PAY',
    acted: RENEWED,
    template: {
      title: 'Your Pro plan ends tomorrow',
      body: 'Pro does not renew by itself. Renew {plan} for {price} to keep unlimited practice.',
      cta: 'Renew Pro',
    },
    sample: plan,
  },
  {
    kind: 'renewal_today',
    name: 'Pro ends today',
    when: 'The day Pro ends',
    channels: BOTH,
    goal: 'PAY',
    acted: RENEWED,
    template: {
      title: 'Your Pro plan ends today',
      body: 'Pro does not renew by itself. Renew {plan} for {price} to keep unlimited practice.',
      cta: 'Renew Pro',
    },
    sample: plan,
  },
  {
    kind: 'renewal_ended',
    name: 'Back on Free',
    when: 'When the extra days after Pro are over',
    channels: BOTH,
    goal: 'PAY',
    acted: RENEWED,
    template: {
      title: 'You are on the Free plan now',
      body: 'Your Pro time is over and nothing was charged. Renew {plan} for {price} whenever you are ready.',
      cta: 'Get Pro again',
    },
    sample: plan,
  },
  {
    kind: 'free_days_ending',
    name: 'Free days of Pro end tomorrow',
    when: 'The day before the 7 free days from an invite end, if they have never paid',
    channels: BOTH,
    goal: 'PAY',
    acted: 'Paid for Pro',
    template: {
      title: 'Your free days of Pro end tomorrow',
      body: 'Keep unlimited practice and live classes with {plan} for {price}. If you do nothing you move to Free, and your scores stay.',
      cta: 'Keep Pro',
    },
    sample: plan,
  },
];

const definitionOf = (kind: string) => AUTO_MESSAGES.find((message) => message.kind === kind);

export function goalOf(kind: string): Goal {
  return definitionOf(kind)?.goal ?? 'OPEN';
}

export const firstNameOf = (name: string | null | undefined) => name?.trim().split(/\s+/)[0] || 'there';

const PLACEHOLDER = /\{([a-z_]+)\}/g;

/** Fills in {details}. Null when the person has no value for one of them. */
export function fill(text: string, vars: Record<string, string | null | undefined>): string | null {
  let complete = true;
  const filled = text.replace(PLACEHOLDER, (_whole, name: string) => {
    const value = vars[name];
    if (value === null || value === undefined) complete = false;
    return value ?? '';
  });
  return complete ? filled : null;
}

export function placeholdersIn(text: string) {
  return [...text.matchAll(PLACEHOLDER)].map((match) => match[1]);
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

type Setting = { enabled: boolean; title: string | null; body: string | null; cta: string | null };
const ON: Setting = { enabled: true, title: null, body: null, cta: null };
// Sweeps ask once per learner; another server notices a change within this time.
const CACHE_MS = 30 * 1000;
let cache: { at: number; rows: Map<string, Setting> } | null = null;

async function settingOf(kind: string) {
  if (!cache || Date.now() - cache.at > CACHE_MS) {
    const rows = await prisma.autoMessage.findMany();
    cache = { at: Date.now(), rows: new Map(rows.map((row) => [row.kind, row])) };
  }
  return cache.rows.get(kind) ?? ON;
}

export async function isAutoOn(kind: string) {
  return (await settingOf(kind)).enabled;
}

/** The admin's words when they wrote some, otherwise the ones passed in. */
export async function worded<M extends Message>(
  kind: string,
  learner: { name: string },
  message: M,
  vars: Vars = {},
): Promise<{ message: M; edited: boolean }> {
  const setting = await settingOf(kind);
  if (!setting.title || !setting.body || !setting.cta) return { message, edited: false };
  const all = { first_name: firstNameOf(learner.name), ...vars };
  const title = fill(setting.title, all);
  const body = fill(setting.body, all);
  // A detail this learner does not have: better our own words than a gap.
  if (title === null || body === null) return { message, edited: false };
  return { message: { ...message, title, body, cta: setting.cta }, edited: true };
}

export async function listAutoMessages(now = new Date()) {
  const [settings, results] = await Promise.all([
    prisma.autoMessage.findMany(),
    resultsByKind(new Date(now.getTime() - RESULTS_DAYS * DAY_MS)),
  ]);
  return {
    // Automatic emails need the switch on the server as well as a working sender.
    emailsOn: emailReady() && env.REMINDER_EMAILS_ENABLED,
    messages: AUTO_MESSAGES.map(({ template, sample, goal: _goal, ...message }) => {
      const setting = settings.find((row) => row.kind === message.kind);
      const edited = Boolean(setting?.title);
      return {
        ...message,
        fixed: message.fixed ?? false,
        enabled: setting?.enabled ?? true,
        edited,
        wording: edited ? { title: setting!.title!, body: setting!.body!, cta: setting!.cta! } : template,
        original: template,
        sample: { first_name: 'Ada', ...sample } as Vars,
        results: results.get(message.kind) ?? NO_RESULTS,
      };
    }),
  };
}

export type Wording = { title: string; body: string; cta: string };

function checkWording(definition: AutoDefinition, wording: Wording) {
  if (definition.fixed) throw new AppError(400, 'This message is written from each student’s week, so its words cannot be changed.');
  const allowed = ['first_name', ...Object.keys(definition.sample)];
  const unknown = placeholdersIn(`${wording.title} ${wording.body} ${wording.cta}`).find((name) => !allowed.includes(name));
  if (unknown) throw new AppError(400, `{${unknown}} cannot be used in this message. You can use ${allowed.map((name) => `{${name}}`).join(', ')}.`);
  if (placeholdersIn(wording.cta).length > 0) throw new AppError(400, 'The button needs plain words.');
}

/** wording: null goes back to our own words. Left out, it stays as it is. */
export async function saveAutoMessage(adminId: string, kind: string, input: { enabled?: boolean; wording?: Wording | null }) {
  const definition = definitionOf(kind);
  if (!definition) throw new AppError(404, 'That message does not exist.');
  if (input.wording) checkWording(definition, input.wording);
  const words = input.wording === undefined ? {} : (input.wording ?? { title: null, body: null, cta: null });
  const change = { ...(input.enabled === undefined ? {} : { enabled: input.enabled }), ...words, updatedById: adminId };
  await prisma.autoMessage.upsert({ where: { kind }, create: { kind, ...change }, update: change });
  cache = null;
  return { kind, name: definition.name, ...input };
}

/** Emails the admin the message as a learner would get it. */
export async function testAutoMessage(admin: { id: string; email: string; name: string }, kind: string, wording: Wording) {
  const definition = definitionOf(kind);
  if (!definition) throw new AppError(404, 'That message does not exist.');
  checkWording(definition, wording);
  const vars = { first_name: firstNameOf(admin.name), ...definition.sample };
  await sendTest(admin, { title: fill(wording.title, vars)!, body: fill(wording.body, vars)!, cta: wording.cta, path: '/admin/messages' });
  return { to: admin.email };
}

export async function sendTest(admin: { id: string; email: string; name: string }, message: Message) {
  if (!emailReady()) throw new AppError(503, 'Email is not set up on this server, so a test cannot be sent.');
  if (!(await tryEmail(messageEmail(admin, { ...message, title: `[Test] ${message.title}` })))) {
    throw new AppError(502, 'The test email could not be sent. Please try again.');
  }
}
