import { bmtc } from './bmtcClient.js';
import { getUnverifiedFallbackFare } from './unverifiedFares.js';

function haversineDistance(lat1, lon1, lat2, lon2) {
  const R = 6371; // km
  const dLat = (lat2 - lat1) * Math.PI / 180;
  const dLon = (lon2 - lon1) * Math.PI / 180;
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) *
    Math.sin(dLon / 2) * Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
}

/**
 * Computes fare: attempts real BMTC WebAPI first, falls back to unverified stage table.
 */
export async function calculateFare({ fromStationId, toStationId, routeNo, busType, distanceKm }) {
  const fromId = Number(fromStationId);
  const toId = Number(toStationId);

  // 1. Try real API fare flow if stations are provided
  if (fromId && toId && fromId !== toId) {
    try {
      const fareRoutes = await bmtc.getFareRoutes(fromId, toId);
      if (Array.isArray(fareRoutes) && fareRoutes.length > 0) {
        // Try to match specific route if routeNo provided, else use first
        let target = fareRoutes[0];
        if (routeNo) {
          const match = fareRoutes.find(f => 
            String(f.routeno).toUpperCase().includes(String(routeNo).toUpperCase()) ||
            String(routeNo).toUpperCase().includes(String(f.routeno).toUpperCase())
          );
          if (match) target = match;
        }

        const fareData = await bmtc.getMobileFareDataV2({
          routeid: target.routeid,
          routeno: target.routeno,
          route_direction: target.route_direction || 'UP',
          source_code: target.source_code,
          destination_code: target.destination_code
        });

        if (Array.isArray(fareData) && fareData.length > 0 && fareData[0].fare) {
          const rawFare = parseFloat(fareData[0].fare);
          if (!isNaN(rawFare) && rawFare > 0) {
            return {
              fare: rawFare,
              isOfficial: true,
              isEstimated: false,
              label: `₹${rawFare}`,
              serviceType: fareData[0].servicetype || busType || 'Standard',
              source: 'BMTC Official Tariff API'
            };
          }
        }
      }
    } catch (err) {
      // Gracefully proceed to fallback
    }
  }

  // 2. Unverified Fallback stage calculation
  const fallbackFare = getUnverifiedFallbackFare(distanceKm || 6, busType);
  return {
    fare: fallbackFare,
    isOfficial: false,
    isEstimated: true,
    label: `≈ ₹${fallbackFare} (approx.)`,
    tooltip: 'Estimated, check with conductor',
    serviceType: busType || 'Standard',
    source: 'Unverified stage fare model'
  };
}

export { haversineDistance };
