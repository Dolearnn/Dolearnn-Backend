import { Router, type Request } from 'express';
import { clientIp } from '../../lib/client-ip';
import { normalizeEmail } from '../../lib/email-address';
import { asyncHandler } from '../../lib/http';
import { requireAuth } from '../../middleware/auth';
import { rateLimit } from '../../middleware/rate-limit';
import {
  changePasswordSchema,
  forgotPasswordSchema,
  googleAuthSchema,
  loginSchema,
  resetPasswordSchema,
  registerSchema,
} from './auth.schemas';
import {
  changePassword,
  currentUser,
  forgotPassword,
  loginOrRegisterWithGoogle,
  loginWithPassword,
  logoutUser,
  registerAccount,
  resetPassword,
} from './auth.service';

export const authRoutes = Router();

/*
 * A whole school, and thousands of phones on one mobile network, can share a
 * single internet address. So the strict limits are per account, and the ones
 * per connection only stop floods. Right passwords never count.
 */
const QUARTER_HOUR = 15 * 60 * 1000;

const emailIn = (req: Request) =>
  typeof req.body?.email === 'string' && req.body.email.trim() ? normalizeEmail(req.body.email).slice(0, 200) : null;

const wrongPassword = (wait: string) => `Too many wrong passwords. Try again in ${wait}, or reset your password.`;
const slowDown = (wait: string) => `Too many attempts from this connection. Please try again in ${wait}.`;

const loginLimits = [
  rateLimit({ keyPrefix: 'auth-login', windowMs: QUARTER_HOUR, max: 200, failuresOnly: true, message: slowDown }),
  // One account from one connection, then from everywhere together.
  rateLimit({
    keyPrefix: 'auth-login-account',
    windowMs: QUARTER_HOUR,
    max: 10,
    failuresOnly: true,
    message: wrongPassword,
    keyGenerator: (req) => {
      const email = emailIn(req);
      return email && `${email}|${clientIp(req)}`;
    },
  }),
  rateLimit({
    keyPrefix: 'auth-login-everywhere',
    windowMs: QUARTER_HOUR,
    max: 50,
    failuresOnly: true,
    message: wrongPassword,
    keyGenerator: emailIn,
  }),
];

authRoutes.post(
  '/register',
  rateLimit({ keyPrefix: 'auth-register', windowMs: QUARTER_HOUR, max: 300, message: slowDown }),
  rateLimit({
    keyPrefix: 'auth-register-email',
    windowMs: QUARTER_HOUR,
    max: 10,
    message: (wait) => `Too many sign-up attempts for this email. Please try again in ${wait}.`,
    keyGenerator: emailIn,
  }),
  asyncHandler(async (req, res) => {
    const input = registerSchema.parse(req.body);
    const result = await registerAccount(input);
    res.status(201).json(result);
  }),
);

authRoutes.post(
  '/login',
  loginLimits,
  asyncHandler(async (req, res) => {
    const input = loginSchema.parse(req.body);
    const result = await loginWithPassword(input);
    res.json(result);
  }),
);

authRoutes.post(
  '/google',
  rateLimit({ keyPrefix: 'auth-google', windowMs: QUARTER_HOUR, max: 300, message: slowDown }),
  asyncHandler(async (req, res) => {
    const input = googleAuthSchema.parse(req.body);
    const result = await loginOrRegisterWithGoogle(input);
    res.json(result);
  }),
);

authRoutes.get(
  '/me',
  requireAuth,
  asyncHandler(async (req, res) => {
    const user = await currentUser(req.user!.id);
    res.json({ user });
  }),
);

authRoutes.post(
  '/change-password',
  requireAuth,
  rateLimit({
    keyPrefix: 'auth-change-password',
    windowMs: QUARTER_HOUR,
    max: 10,
    failuresOnly: true,
    message: (wait) => `Too many attempts. Please try again in ${wait}.`,
    keyGenerator: (req) => req.user!.id,
  }),
  asyncHandler(async (req, res) => {
    const input = changePasswordSchema.parse(req.body);
    const result = await changePassword(req.user!.id, input);
    res.json(result);
  }),
);

authRoutes.post(
  '/forgot-password',
  rateLimit({ keyPrefix: 'auth-forgot-password', windowMs: QUARTER_HOUR, max: 50, message: slowDown }),
  rateLimit({
    keyPrefix: 'auth-forgot-password-email',
    windowMs: QUARTER_HOUR,
    max: 5,
    message: (wait) => `We have already sent several links to this email. Check the spam folder, or try again in ${wait}.`,
    keyGenerator: emailIn,
  }),
  asyncHandler(async (req, res) => {
    const input = forgotPasswordSchema.parse(req.body);
    await forgotPassword(input);
    res.status(204).send();
  }),
);

authRoutes.post(
  '/reset-password',
  rateLimit({ keyPrefix: 'auth-reset-password', windowMs: QUARTER_HOUR, max: 50, failuresOnly: true, message: slowDown }),
  asyncHandler(async (req, res) => {
    const input = resetPasswordSchema.parse(req.body);
    const result = await resetPassword(input);
    res.json(result);
  }),
);

authRoutes.post(
  '/logout',
  requireAuth,
  asyncHandler(async (req, res) => {
    await logoutUser(req.user!.id);
    res.status(204).send();
  }),
);
