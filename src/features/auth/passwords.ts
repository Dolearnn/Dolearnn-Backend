import bcrypt from 'bcryptjs';
import { createQueue } from '../../lib/busy';

// bcrypt work factor. 10 (~60-100ms) is the accepted baseline and keeps login /
// registration snappy on shared-CPU hosting; 12 was ~4x slower per hash.
const BCRYPT_ROUNDS = 10;

// Checking a password is the heaviest thing the server does. Without a queue, a
// rush of sign-ins would slow every page for everyone already inside.
const inTurn = createQueue({ atOnce: 2, maxWaiting: 60, maxWaitMs: 15_000 });

export const hashPassword = (password: string) => inTurn(() => bcrypt.hash(password, BCRYPT_ROUNDS));
export const checkPassword = (password: string, hash: string) => inTurn(() => bcrypt.compare(password, hash));
