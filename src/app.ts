import compression from 'compression';
import { requestTiming } from './middleware/request-timing';
import cors from 'cors';
import express from 'express';
import helmet from 'helmet';
import { env } from './config/env';
import { setupSwagger } from './docs/swagger';
import { AppError } from './lib/http';
import { errorHandler, notFoundHandler } from './middleware/error';
import { busyGuard } from './middleware/busy';
import { countTraffic } from './features/uptime/traffic';
import { activityLog } from './middleware/activity-log';
import { withRequestContext } from './lib/request-context';
import { routes } from './routes';

function isLocalDevOrigin(origin: string) {
  if (env.NODE_ENV === 'production') return false;

  try {
    const url = new URL(origin);
    return (
      (url.hostname === 'localhost' || url.hostname === '127.0.0.1') &&
      Number(url.port) >= 3000 &&
      Number(url.port) <= 3010
    );
  } catch {
    return false;
  }
}

function allowedOrigins() {
  const configured = [
    env.FRONTEND_URL,
    ...(env.FRONTEND_URLS ?? '').split(','),
    // The admissions site (its own subdomain) calls the same API.
    ...(env.ADMISSIONS_URL ? [new URL(env.ADMISSIONS_URL).origin] : []),
  ]
    .map((origin) => origin.trim())
    .filter(Boolean);

  if (env.NODE_ENV !== 'production') {
    configured.push('http://localhost:3000', 'http://localhost:3001');
  }

  return new Set(configured);
}

export function createApp() {
  const app = express();
  const origins = allowedOrigins();

  app.use(requestTiming);
  app.use(helmet());
  app.use(compression());

  app.use(
    cors({
      origin(origin, callback) {
        if (!origin || origins.has(origin) || isLocalDevOrigin(origin)) {
          callback(null, true);
          return;
        }

        callback(new AppError(403, `Origin ${origin} is not allowed by CORS`));
      },
      credentials: true,
      // Browsers ask permission before a call to another site. Remember the answer
      // (Chrome keeps it for at most 2 hours) instead of asking before every call.
      maxAge: 86_400,
    }),
  );
  // Keeps the exact bytes too, so Paystack's webhook signature can be checked.
  app.use(
    express.json({
      verify: (req, _res, buffer) => {
        (req as express.Request).rawBody = buffer;
      },
    }),
  );

  app.get("/", (req,res)=>{
    res.json({
      msg: "sucess"
    })
  })
  setupSwagger(app);
  app.use('/api', countTraffic, busyGuard(), withRequestContext, activityLog, routes);
  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}
