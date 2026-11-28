import test from 'node:test';
import assert from 'node:assert/strict';
import { parseBmtcTimestamp } from '../timeUtils.js';

test('parseBmtcTimestamp parses DD-MM-YYYY HH:MM:SS explicitly as Asia/Kolkata (+05:30)', () => {
  // 2026-11-28 11:30:44 IST == 2026-11-28 06:00:44 UTC
  const expectedUtc = Date.UTC(2026, 10, 28, 6, 0, 44);
  const actual = parseBmtcTimestamp('28-11-2026 11:30:44');
  assert.equal(actual, expectedUtc);
});

test('parseBmtcTimestamp handles midnight IST rollover to previous UTC day', () => {
  // 2026-11-28 01:15:00 IST == 2026-11-27 19:45:00 UTC
  const expectedUtc = Date.UTC(2026, 10, 27, 19, 45, 0);
  const actual = parseBmtcTimestamp('28-11-2026 01:15:00');
  assert.equal(actual, expectedUtc);
});

test('parseBmtcTimestamp returns NaN for empty or invalid input', () => {
  assert.ok(Number.isNaN(parseBmtcTimestamp('')));
  assert.ok(Number.isNaN(parseBmtcTimestamp(null)));
});
