/**
 * =========================================================================
 * UNVERIFIED FALLBACK STAGE FARE CONFIGURATION
 * =========================================================================
 * WARNING: These fare stages are an unverified approximate fallback model.
 * BMTC's official fare table is stage-based (each stage is approx. 2 km).
 * Real official fares are retrieved whenever possible via:
 *   1. WebAPI/GetFareRoutes { fromstationid, tostationid }
 *   2. WebAPI/GetMobileFareData_v2 { routeid, routeno, route_direction, source_code, destination_code }
 *
 * When this fallback table is used, the frontend displays:
 *   "≈ ₹X (approx.)" with the tooltip "Estimated, check with conductor".
 * Update this table as official BMTC tariff revisions are announced.
 * =========================================================================
 */

export const UNVERIFIED_STAGE_FARES = {
  // Ordinary non-AC City & Suburban services (Bengaluru Sarige / Suvarna)
  standard: [
    { maxKm: 2, fare: 5 },
    { maxKm: 4, fare: 10 },
    { maxKm: 8, fare: 15 },
    { maxKm: 14, fare: 20 },
    { maxKm: 22, fare: 25 },
    { maxKm: 999, fare: 30 }
  ],

  // Vajra AC Volvos
  acVajra: [
    { maxKm: 2, fare: 10 },
    { maxKm: 4, fare: 15 },
    { maxKm: 8, fare: 20 },
    { maxKm: 14, fare: 25 },
    { maxKm: 20, fare: 35 },
    { maxKm: 999, fare: 45 }
  ],

  // Metro Feeder (MF routes)
  feeder: [
    { maxKm: 3, fare: 5 },
    { maxKm: 6, fare: 10 },
    { maxKm: 999, fare: 15 }
  ],

  // Vayu Vajra Airport (KIA routes) - Distance zone approximations
  airportVayuVajra: [
    { maxKm: 15, fare: 150 },
    { maxKm: 25, fare: 200 },
    { maxKm: 35, fare: 260 },
    { maxKm: 50, fare: 330 },
    { maxKm: 999, fare: 410 }
  ]
};

export function getUnverifiedFallbackFare(distanceKm, busType = 'Standard') {
  const km = Math.max(1, parseFloat(distanceKm) || 5);
  const type = String(busType).toUpperCase();

  let table = UNVERIFIED_STAGE_FARES.standard;
  if (type.includes('KIA') || type.includes('VAYU') || type.includes('AIRPORT')) {
    table = UNVERIFIED_STAGE_FARES.airportVayuVajra;
  } else if (type.includes('AC') || type.includes('VAJRA')) {
    table = UNVERIFIED_STAGE_FARES.acVajra;
  } else if (type.includes('FEEDER') || type.startsWith('MF-')) {
    table = UNVERIFIED_STAGE_FARES.feeder;
  }

  for (const stage of table) {
    if (km <= stage.maxKm) {
      return stage.fare;
    }
  }
  return table[table.length - 1].fare;
}
