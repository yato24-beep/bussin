/**
 * Classification Configuration for BMTC Bus Categories
 *
 * Precedence order (mutually exclusive):
 * 1. Feeder: any token of routeNo starting with FEEDER_TOKEN_PREFIXES ('MF')
 * 2. Express (EXP token): any token starting with EXPRESS_TOKEN_PREFIXES ('EX')
 * 3. AC: upstream servicetypeid === 73, or routeNo starting with AC_ROUTE_PREFIXES ('V-', 'KIA-'), or '-AC' suffix
 * 4. Express & Ring Road (when EXPRESS_STRICT === false):
 *    - RING_ROAD: non-AC routes starting with '500'
 *    - G_SERIES: routes starting with 'G-' or 'G '
 *    - KBS: routes containing 'KBS'
 * 5. Standard: everything else
 */

export const CLASSIFICATION_CONFIG = {
  FEEDER_TOKEN_PREFIXES: ['MF'],
  EXPRESS_TOKEN_PREFIXES: ['EX'],
  AC_SERVICE_TYPE_IDS: [73],
  AC_ROUTE_PREFIXES: ['V-', 'KIA-'],
  EXPRESS_STRICT: false,
  EXPRESS_FAMILIES: {
    EXP: true,
    RING_ROAD: true,
    G_SERIES: true,
    KBS: true
  }
};
