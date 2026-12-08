/*
 * Imported first by admissions.integration.test.ts, before any app module
 * reads the environment. Points the app at the test database and switches
 * payments, email and AI off. Does nothing unless ADMISSIONS_TEST_DATABASE_URL
 * names a database with "test" in its address.
 */
const url = process.env.ADMISSIONS_TEST_DATABASE_URL;

export const integrationEnabled = Boolean(url && /test/i.test(url));

if (integrationEnabled) {
  Object.assign(process.env, {
    DATABASE_URL: url,
    NODE_ENV: 'test',
    JWT_SECRET: 'admissions-integration-test-secret-0123456789',
    PAYSTACK_SECRET_KEY: '',
    ANTHROPIC_API_KEY: '',
    EMAIL_FROM_EMAIL: ' ',
    RESEND_API_KEY: '',
    SENDGRID_API_KEY: '',
    SMTP_HOST: '',
    ADMISSIONS_URL: '',
  });
}
