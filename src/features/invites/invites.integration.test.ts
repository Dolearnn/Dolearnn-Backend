// Must come first: it points the app at the test database.
import { integrationEnabled as enabled } from '../quiz/integration-test-env';
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { AccountStatus } from '@prisma/client';
import { prisma } from '../../lib/prisma';
import { getStudentStory } from '../admin/audit/activity-view.service';
import { registerSchema } from '../auth/auth.schemas';
import { registerAccount } from '../auth/auth.service';
import { inviteCodeFor, inviterId } from './invites.service';

/*
 *   QUIZ_TEST_DATABASE_URL=postgresql://.../quiz_test npx tsx --test src/features/invites/invites.integration.test.ts
 */

const EMAIL = '@invites.test';

async function signUp(name: string, source?: Record<string, string>) {
  const input = registerSchema.parse({
    name,
    email: `${name.toLowerCase()}${EMAIL}`,
    password: 'a-long-Passw0rd',
    whatsapp: '08031234567',
    source,
  });
  await registerAccount(input);
  return prisma.user.findUniqueOrThrow({ where: { email: `${name.toLowerCase()}${EMAIL}` } });
}

describe('links learners share', { skip: !enabled }, () => {
  const clear = () => prisma.user.deleteMany({ where: { email: { endsWith: EMAIL } } });
  before(clear);
  after(async () => {
    await clear();
    await prisma.$disconnect();
  });

  test('one code per learner, even when asked for twice at once', async () => {
    const ada = await signUp('Ada');
    const [first, second] = await Promise.all([inviteCodeFor(ada.id), inviteCodeFor(ada.id)]);
    assert.match(first, /^[A-HJKMNP-Z2-9]{7}$/);
    assert.equal(first, second);
    assert.equal(await inviteCodeFor(ada.id), first);
  });

  test('a sign-up from a shared card records the source and who shared it', async () => {
    const ada = await prisma.user.findUniqueOrThrow({ where: { email: `ada${EMAIL}` } });
    const code = await inviteCodeFor(ada.id);
    const bola = await signUp('Bola', { utmSource: 'improvement_card', utmMedium: 'student_share', ref: code.toLowerCase(), landingPath: '/register' });
    assert.equal(bola.signupSource, 'improvement_card');
    assert.equal(bola.utmMedium, 'student_share');
    assert.equal(bola.referredById, ada.id);

    const { student } = await getStudentStory(bola.id, false);
    assert.equal(student.source, 'improvement_card');
    assert.equal(student.invitedBy, 'Ada');
  });

  test('a wrong code never stops a sign-up', async () => {
    const chidi = await signUp('Chidi', { utmSource: 'improvement_card', ref: 'ZZZZZZZ' });
    assert.equal(chidi.referredById, null);
    assert.equal(chidi.signupSource, 'improvement_card', 'the source is kept');
    const dayo = await signUp('Dayo', { utmSource: 'improvement_card', ref: '<script>' });
    assert.equal(dayo.referredById, null);
    assert.equal(dayo.signupSource, 'improvement_card');
  });

  test('a suspended learner’s code no longer counts', async () => {
    const ada = await prisma.user.findUniqueOrThrow({ where: { email: `ada${EMAIL}` } });
    const code = await inviteCodeFor(ada.id);
    const other = Object.values(AccountStatus).find((status) => status !== AccountStatus.ACTIVE)!;
    await prisma.user.update({ where: { id: ada.id }, data: { status: other } });
    assert.equal(await inviterId(code), null);
  });
});
