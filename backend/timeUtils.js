/**
 * Parse BMTC timestamp strings ("DD-MM-YYYY HH:MM:SS" or ISO) explicitly as Asia/Kolkata (+05:30).
 * Ensures identical UTC epoch results whether the server runs in UTC (Render) or local IST.
 */
export function parseBmtcTimestamp(rawTs) {
  if (!rawTs) return NaN;
  const s = String(rawTs).trim();
  const m = s.match(/^(\d{2})-(\d{2})-(\d{4})\s+(\d{2}):(\d{2}):(\d{2})$/);
  if (m) {
    return Date.parse(`${m[3]}-${m[2]}-${m[1]}T${m[4]}:${m[5]}:${m[6]}+05:30`);
  }
  if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}$/.test(s)) {
    return Date.parse(s.replace(' ', 'T') + '+05:30');
  }
  return Date.parse(s.includes('+') || s.endsWith('Z') ? s : `${s} +0530`);
}
