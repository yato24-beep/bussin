import { CONFIG } from './config.js';

class BMTCClient {
  constructor() {
    this.baseUrl = CONFIG.BMTC_BASE_URL;
    this.slotAcquirer = null;
  }

  setSlotAcquirer(fn) {
    this.slotAcquirer = fn;
  }

  async post(endpoint, body = {}, timeoutMs = 12000, retries = 2) {
    let lastError = null;
    for (let attempt = 0; attempt <= retries; attempt++) {
      if (attempt > 0 && typeof this.slotAcquirer === 'function') {
        await this.slotAcquirer();
      }
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);

      try {
        const res = await fetch(`${this.baseUrl}/${endpoint}`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'lan': 'en',
            'deviceType': 'WEB',
            'User-Agent': CONFIG.USER_AGENT
          },
          body: JSON.stringify(body),
          signal: controller.signal
        });

        clearTimeout(timer);

        if (!res.ok) {
          throw new Error(`HTTP ${res.status} from ${endpoint}`);
        }

        const text = await res.text();
        if (!text || !text.trim()) {
          throw new Error(`Empty response from ${endpoint}`);
        }

        const data = JSON.parse(text);
        return data;
      } catch (err) {
        clearTimeout(timer);
        lastError = err;
        if (attempt < retries) {
          const delay = (attempt + 1) * 300 + Math.floor(Math.random() * 150);
          await new Promise(r => setTimeout(r, delay));
        }
      }
    }
    throw lastError;
  }

  async searchRoute(routetext) {
    const res = await this.post('SearchRoute_v2', { routetext: String(routetext) });
    return res && res.data ? res.data : [];
  }

  async getRoutePoints(routeid) {
    const res = await this.post('RoutePoints', { routeid: Number(routeid) });
    return res && res.data ? res.data : [];
  }

  async getRouteDetails(routeid, servicetypeid = 0, retries = 1) {
    const res = await this.post('SearchByRouteDetails_v4', {
      routeid: Number(routeid),
      servicetypeid: Number(servicetypeid)
    }, 10000, retries);
    return res || { up: null, down: null };
  }

  async getVehicleTrip(vehicleId) {
    const res = await this.post('VehicleTripDetails_v2', { vehicleId: Number(vehicleId) });
    return res && res.RouteDetails ? res.RouteDetails : [];
  }

  async listVehicles(vehicleRegNo) {
    const res = await this.post('ListVehicles', { vehicleRegNo: String(vehicleRegNo), deviceType: 'WEB' });
    return res && res.data ? res.data : [];
  }

  async findNearbyBusStop(stationName) {
    const res = await this.post('FindNearByBusStop_v2', { stationName: String(stationName) });
    return res && res.data ? res.data : [];
  }

  /**
   * Retrieves official fare routes connecting two bus stations
   */
  async getFareRoutes(fromstationid, tostationid) {
    try {
      const res = await this.post('GetFareRoutes', {
        fromstationid: Number(fromstationid),
        tostationid: Number(tostationid)
      }, 7000, 1);
      return res && res.data ? res.data : [];
    } catch {
      return [];
    }
  }

  /**
   * Retrieves real fare data using matched fare route metadata
   */
  async getMobileFareDataV2({ routeid, routeno, route_direction, source_code, destination_code }) {
    try {
      const res = await this.post('GetMobileFareData_v2', {
        routeid: Number(routeid),
        routeno: String(routeno),
        route_direction: String(route_direction || 'UP'),
        source_code: String(source_code),
        destination_code: String(destination_code)
      }, 7000, 1);
      return res && res.data ? res.data : null;
    } catch {
      return null;
    }
  }
}

export const bmtc = new BMTCClient();
