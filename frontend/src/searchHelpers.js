/**
 * Route and vehicle registration search normalization & matching helpers.
 * Preserves canonical IDs and never merges distinct buses whose text looks similar.
 */

export function escapeHtml(raw) {
  return String(raw ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function normalizeRouteToken(raw) {
  return String(raw || '').trim().toUpperCase().replace(/[\s_-]+/g, '');
}

export function normalizePlateToken(raw) {
  return String(raw || '').trim().toUpperCase().replace(/[\s_-]+/g, '');
}

export function extractRoutePrefix(raw) {
  const norm = normalizeRouteToken(raw);
  const m = norm.match(/^([A-Z]*\d+)/);
  if (m && m[1] && m[1].length >= 2 && m[1] !== norm) return m[1];
  const digits = norm.match(/(\d{2,4})/);
  if (digits && digits[1] && digits[1] !== norm) return digits[1];
  return '';
}

export function isExpressQuery(raw) {
  const s = String(raw || '').trim().toUpperCase();
  if (!s) return false;
  if (/\bEXPRESS\b/.test(s)) return true;
  if (/^(?:O[\s\-_]*)?EXP(?:[\s\-_]|$|\d|[A-Z])/.test(s)) return true;
  if (/^(?:O[\s\-_]*)?EX[\s\-_]*\d/.test(s)) return true;
  return false;
}

export function isExpressRouteNo(routeNo) {
  const s = String(routeNo || '').trim().toUpperCase();
  return /(?:^|\b|\s)EXP(?:\b|\s|\-|$)|\bEXPRESS\b|(?:^|\s)EX\d/.test(s);
}

export function getRouteServiceLabel(routeNo) {
  const s = String(routeNo || '').trim().toUpperCase();
  if (isExpressRouteNo(s)) return 'Express';
  if (/^(?:V-|VV-|KIA-)/.test(s)) return 'AC / Vajra';
  return 'Standard';
}

export function extractExpressTail(raw) {
  let s = String(raw || '').trim().toUpperCase();
  s = s.replace(/\bEXPRESS\b/g, ' ').trim();
  s = s.replace(/^(?:O[\s\-_]*)?(?:EXP|EX)[\s\-_]*/, '');
  return s.replace(/[\s_-]+/g, '');
}

export function expandExpressSearchQueries(raw) {
  if (!isExpressQuery(raw)) return [];
  const tail = extractExpressTail(raw);
  if (!tail || tail.length < 2) return [];
  const queries = [`EXP-${tail}`, `O EXP-${tail}`];
  // Handle "O EXP V-213VJ" vs "EX213VJ" / "EXP-213V"
  const m = tail.match(/^(\d+[A-Z]*)$/);
  if (m) {
    const numAlpha = tail.match(/^(\d+)([A-Z]+)$/);
    if (numAlpha) {
      queries.push(`O EXP ${numAlpha[2][0]}-${tail}`);
    }
    queries.push(`O EXP V-${tail}`);
  }
  return Array.from(new Set(queries));
}

export function rankAndFilterRouteResults(routes = [], rawQuery = '') {
  const deduped = [];
  const seen = new Set();
  for (const r of routes) {
    if (!r || !r.routeNo) continue;
    const key = String(r.routeParentId || r.routeNo);
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(r);
  }

  const wantExp = isExpressQuery(rawQuery);
  const normQ = normalizeRouteToken(rawQuery);
  const tail = wantExp ? extractExpressTail(rawQuery) : normQ;

  if (wantExp) {
    const expOnly = deduped.filter(r => isExpressRouteNo(r.routeNo));
    expOnly.sort((a, b) => {
      const na = normalizeRouteToken(a.routeNo).replace(/^OEXP/, 'EXP');
      const nb = normalizeRouteToken(b.routeNo).replace(/^OEXP/, 'EXP');
      const exactA = na === `EXP${tail}` || na === `EXPV${tail}` ? 0 : 1;
      const exactB = nb === `EXP${tail}` || nb === `EXPV${tail}` ? 0 : 1;
      if (exactA !== exactB) return exactA - exactB;
      return a.routeNo.length - b.routeNo.length;
    });
    return expOnly;
  }

  deduped.sort((a, b) => {
    const na = normalizeRouteToken(a.routeNo);
    const nb = normalizeRouteToken(b.routeNo);
    const baseA = na.replace(/^(?:O)?EXP(?:V)?/, '');
    const baseB = nb.replace(/^(?:O)?EXP(?:V)?/, '');
    const exactBaseA = (na === normQ || baseA === normQ) ? 0 : 1;
    const exactBaseB = (nb === normQ || baseB === normQ) ? 0 : 1;
    if (exactBaseA !== exactBaseB) return exactBaseA - exactBaseB;
    const expA = isExpressRouteNo(a.routeNo) ? 1 : 0;
    const expB = isExpressRouteNo(b.routeNo) ? 1 : 0;
    if (expA !== expB) return expA - expB;
    const exactA = na === normQ ? 0 : 1;
    const exactB = nb === normQ ? 0 : 1;
    if (exactA !== exactB) return exactA - exactB;
    return a.routeNo.length - b.routeNo.length;
  });
  return deduped;
}

export function countLiveBusesByRoute(currentBuses = [], liveMaxAgeSec = 120) {
  const byParentId = new Map();
  const byNormRoute = new Map();
  const seenPlates = new Set();

  for (const b of currentBuses) {
    if (!Array.isArray(b)) continue;
    const ageSec = Number(b[10] || 0);
    if (ageSec > liveMaxAgeSec) continue;
    const pk = String(b[1] || b[0]).toUpperCase().trim();
    if (seenPlates.has(pk)) continue;
    seenPlates.add(pk);

    const pid = Number(b[14] || 0);
    if (pid > 0) byParentId.set(pid, (byParentId.get(pid) || 0) + 1);
    const normR = normalizeRouteToken(b[2]);
    if (normR) byNormRoute.set(normR, (byNormRoute.get(normR) || 0) + 1);
  }
  return { byParentId, byNormRoute };
}

export function findMatchingLiveBuses(currentBuses = [], rawQuery = '', scope = 'all', limit = 8) {
  const normQ = normalizePlateToken(rawQuery);
  const qUpper = String(rawQuery || '').trim().toUpperCase();
  if (normQ.length < 2) return [];

  const out = [];
  const seenIds = new Set();
  for (const b of currentBuses) {
    if (!Array.isArray(b)) continue;
    const id = Number(b[0]);
    if (!id || seenIds.has(id)) continue;
    const plate = String(b[1] || '');
    const routeNo = String(b[2] || '');
    const normPlate = normalizePlateToken(plate);
    const normRoute = normalizeRouteToken(routeNo);

    const plateHit = normPlate.includes(normQ);
    const routeHit = scope === 'buses' && (normRoute.includes(normQ) || routeNo.toUpperCase().includes(qUpper));
    if (plateHit || routeHit) {
      seenIds.add(id);
      out.push({
        id,
        plate,
        routeNo,
        lat: Number(b[3]),
        lng: Number(b[4]),
        ageSec: Number(b[10] || 0),
        typeClass: b[20] || 'standard',
      });
      if (out.length >= limit) break;
    }
  }
  return out;
}
