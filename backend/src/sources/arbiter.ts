import type { NormalizedVehicleRecord, SourceId } from './types.js';

export interface SourceHealth {
  okCount: number;
  errCount: number;
  consecutiveErrors: number;
  lastSuccessAt: number;
  degraded: boolean;
}

/**
 * Per-bus source arbiter:
 * - Prefers newest fixTs
 * - On tie, prefers record with speed and heading
 * - Tracks per-source health so a degraded source triggers automatic fallback without removing buses
 */
export class SourceArbiter {
  private health: Record<SourceId, SourceHealth> = {
    bmtc: { okCount: 0, errCount: 0, consecutiveErrors: 0, lastSuccessAt: 0, degraded: false },
    chalo: { okCount: 0, errCount: 0, consecutiveErrors: 0, lastSuccessAt: 0, degraded: false }
  };

  recordSuccess(source: SourceId): void {
    const h = this.health[source];
    h.okCount++;
    h.consecutiveErrors = 0;
    h.lastSuccessAt = Date.now();
    h.degraded = false;
  }

  recordError(source: SourceId): void {
    const h = this.health[source];
    h.errCount++;
    h.consecutiveErrors++;
    if (h.consecutiveErrors >= 5) {
      h.degraded = true;
    }
  }

  getHealth(): Record<SourceId, SourceHealth> {
    return this.health;
  }

  /**
   * Returns true if incoming record should replace existing record for the same bus.
   */
  shouldAccept(existingFixTs: number, existingHasSpeedAndHeading: boolean, incoming: NormalizedVehicleRecord): boolean {
    if (incoming.fixTs > existingFixTs) return true;
    if (incoming.fixTs < existingFixTs) return false;
    const incomingRich = (incoming.speedKmh !== undefined && incoming.speedKmh >= 0) &&
      (incoming.heading !== undefined && incoming.heading >= 0);
    return incomingRich && !existingHasSpeedAndHeading;
  }
}
