import { test } from 'node:test';
import assert from 'node:assert/strict';
import { redactSecrets } from './redact-logs.js';

// Fake values in the real formats.
const FAKE_BOT_TOKEN = '1234567890:AAExampleExampleExampleExampleExample';

test('redactSecrets: a bot token inside a request URL is removed', () => {
  const line = `FetchError: request to https://api.telegram.org/bot${FAKE_BOT_TOKEN}/setMyCommands failed`;
  const out = redactSecrets(line, []);
  assert.ok(!out.includes(FAKE_BOT_TOKEN));
  assert.equal(
    out,
    'FetchError: request to https://api.telegram.org/bot[redacted]/setMyCommands failed',
  );
});

test('redactSecrets: known secret values and bearer tokens are removed', () => {
  const key = 'sk-proj-abcdefghijklmnopqrstuvwxyz';
  const out = redactSecrets(
    `key=${key} Authorization: Bearer ya29.a0AfH6SMBexampleexampleexample`,
    [key],
  );
  assert.equal(out, 'key=[redacted] Authorization: Bearer [redacted]');
});

test('redactSecrets: ordinary text, amounts and ids pass through unchanged', () => {
  const line = 'Failed to notify user 1037589399: 12:30 transaction 25.00 EUR';
  assert.equal(redactSecrets(line, ['short']), line);
});
