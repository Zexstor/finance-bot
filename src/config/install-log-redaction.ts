import { env } from './env.js';
import { installLogRedaction } from './redact-logs.js';

// Imported first in index.ts so it is in place before anything else can log.
installLogRedaction(
  [
    env.TELEGRAM_BOT_TOKEN,
    env.SUPABASE_SERVICE_ROLE_KEY,
    env.OPENAI_API_KEY,
    env.GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY,
  ].filter((value): value is string => Boolean(value)),
);
