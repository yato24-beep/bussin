import { CLASSIFICATION_CONFIG } from './classification.config.js';

export const BUS_TYPES = ['Standard', 'AC', 'Express', 'Feeder'];

export const CATEGORY_CODES = {
  STANDARD: 'standard',
  AC: 'ac',
  EXPRESS: 'express',
  FEEDER: 'feeder'
};

export function normalizeRouteNo(routeNo = '') {
  return String(routeNo || '').toUpperCase().replace(/[\s\-_/]+/g, '');
}

function tokenizeRoute(routeNo = '') {
  return String(routeNo || '')
    .toUpperCase()
    .split(/[\s\-_/]+/)
    .map(t => t.trim())
    .filter(Boolean);
}

/**
 * Mutually Exclusive Bus Classification using CLASSIFICATION_CONFIG.
 * Order: Feeder (MF*) -> EXP token (EX*) -> AC (stId 73 / V- / KIA- / -AC) -> Express & Ring Road (500-x / G- / KBS) -> Standard
 */
export function classifyBusType(serviceType = '', routeNo = '', vehicleNumber = '', serviceTypeId = 0) {
  const rawUpper = String(routeNo || '').toUpperCase().trim();
  const tokens = tokenizeRoute(routeNo);
  const st = String(serviceType || '').toUpperCase().trim();
  const stId = Number(serviceTypeId || 0);

  // 1. Express (EXP token): any token starting with 'EX' (excluding VVEXP which is Vayu Vajra AC)
  const isVayuVajra = /VVEXP/i.test(rawUpper);
  const hasExpressToken = !isVayuVajra && CLASSIFICATION_CONFIG.EXPRESS_FAMILIES.EXP && (
    tokens.some(tok => CLASSIFICATION_CONFIG.EXPRESS_TOKEN_PREFIXES.some(p => tok.startsWith(p)))
  );
  if (hasExpressToken) {
    return {
      typeCode: 'express',
      subFamily: 'exp',
      name: 'Express',
      code: 2,
      isExpress: true,
      isAC: false,
      isFeeder: false,
      isStandard: false,
      source: 'prefix'
    };
  }

  // 2. AC: upstream servicetypeid 73 first, then V- / KIA- prefixes or -AC suffix
  const isUpstreamAC = CLASSIFICATION_CONFIG.AC_SERVICE_TYPE_IDS.includes(stId) ||
    (st.includes('AC') && !st.includes('NON AC') && !st.includes('NON-AC') && !st.includes('NONAC'));
  const isAcPrefix = isVayuVajra || CLASSIFICATION_CONFIG.AC_ROUTE_PREFIXES.some(p => rawUpper.startsWith(p)) || /-AC\b/.test(rawUpper);
  if (isUpstreamAC || isAcPrefix) {
    return {
      typeCode: 'ac',
      subFamily: 'ac',
      name: 'AC',
      code: 1,
      isExpress: false,
      isAC: true,
      isFeeder: false,
      isStandard: false,
      source: isUpstreamAC ? 'upstream' : 'prefix'
    };
  }

  // 3. Feeder: non-AC Metro Feeder / Mini routes (strict prefix MF- / MF / tokens[0] === 'MF' or upstream Feeder/Mini)
  const isFeederToken = /^MF([-\s\d]|$)/.test(rawUpper) ||
    (tokens.length > 0 && tokens[0] === 'MF') ||
    st.includes('FEEDER') ||
    st.includes('MINI');
  if (isFeederToken) {
    return {
      typeCode: 'feeder',
      subFamily: 'mf',
      name: 'Feeder',
      code: 3,
      isExpress: false,
      isAC: false,
      isFeeder: true,
      isStandard: false,
      source: 'prefix'
    };
  }

  // 4. Express & Ring Road families (when EXPRESS_STRICT is false): 500-x, G-, KBS, NICE-
  if (!CLASSIFICATION_CONFIG.EXPRESS_STRICT) {
    const isRingRoad = CLASSIFICATION_CONFIG.EXPRESS_FAMILIES.RING_ROAD && /^500(\b|[-/\s])/.test(rawUpper);
    const isG = CLASSIFICATION_CONFIG.EXPRESS_FAMILIES.G_SERIES && (/^G-/.test(rawUpper) || /^G\s/.test(rawUpper));
    const isKbs = CLASSIFICATION_CONFIG.EXPRESS_FAMILIES.KBS && rawUpper.includes('KBS');
    const isNice = /^NICE[-\s]/.test(rawUpper);

    if (isRingRoad || isG || isKbs || isNice) {
      const subFamily = isRingRoad ? 'ring' : (isG ? 'g' : (isKbs ? 'kbs' : 'exp'));
      return {
        typeCode: 'express',
        subFamily,
        name: 'Express',
        code: 2,
        isExpress: true,
        isAC: false,
        isFeeder: false,
        isStandard: false,
        source: 'prefix'
      };
    }
  }

  // 5. Standard: Non AC/Ordinary (72) and all other routes
  return {
    typeCode: 'standard',
    subFamily: 'std',
    name: 'Standard',
    code: 0,
    isExpress: false,
    isAC: false,
    isFeeder: false,
    isStandard: true,
    source: stId === 72 || st.includes('NON AC') || st.includes('ORDINARY') ? 'upstream' : 'default'
  };
}

export function isExpressRoute(routeNo = '', serviceType = '', vehicleNumber = '', serviceTypeId = 0) {
  return classifyBusType(serviceType, routeNo, vehicleNumber, serviceTypeId).isExpress;
}
