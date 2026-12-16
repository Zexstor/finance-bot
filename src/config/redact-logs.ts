import { inspect } from 'node:util';

// Keeps secrets out of the logs. Library errors embed them: a grammY network
// error carries the request URL, which contains the bot token (this is how
// the token once ended up in `docker logs` after a startup timeout), and
// google-auth-library errors carry the Authorization header. Rather than
// trusting every `console.error(..., error)` call site, every log line is
// scrubbed on the way out.

// Telegram bot tokens look like "<bot id>:<35+ url-safe chars>".
// No leading word boundary: in a request URL the token follows "bot" directly.
const BOT_TOKEN_PATTERN = /\d{6,}:[A-Za-z0-9_-]{30,}/g;
const BEARER_PATTERN = /(Bearer\s+)[A-Za-z0-9._~+/-]{20,}=*/g;
const REDACTED = '[redacted]';
const MIN_SECRET_LENGTH = 12;

export function redactSecrets(text: string, secrets: string[]): string {
  let result = text;
  for (const secret of secrets) {
    if (secret.length >= MIN_SECRET_LENGTH) {
      result = result.split(secret).join(REDACTED);
    }
  }
  return result.replace(BOT_TOKEN_PATTERN, REDACTED).replace(BEARER_PATTERN, `$1${REDACTED}`);
}

export function installLogRedaction(secrets: string[]): void {
  for (const method of ['log', 'warn', 'error'] as const) {
    const original = console[method].bind(console);
    console[method] = (...args: unknown[]): void => {
      original(
        ...args.map((arg) =>
          redactSecrets(typeof arg === 'string' ? arg : inspect(arg, { depth: 6 }), secrets),
        ),
      );
    };
  }

  // An uncaught error is printed by Node itself, bypassing console -- route
  // it through the scrubbed logger instead, then exit so Docker restarts us.
  process.on('uncaughtException', (error) => {
    console.error('Uncaught exception:', error);
    process.exit(1);
  });
  process.on('unhandledRejection', (reason) => {
    console.error('Unhandled rejection:', reason);
    process.exit(1);
  });
}
