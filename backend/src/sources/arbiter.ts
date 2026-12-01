import type { NormalizedVehicleRecord, SourceId, TimestampConfidence } from './types.js';

export interface SourceHealth {
  okCount: number;
  errCount: number;
  timeoutCount: number;
  retryCount: number;
  consecutiveErrors: number;
  lastSuccessAt: number;
  lastErrorAt: number;
  lastError: string | null;
  avgLatencyMs: number;
  degraded: boolean;
}

function confidenceRank(c?: TimestampConfidence): number {
  if (c === 'verified_gps') return 3;
  if (c === 'source_reported') return 2;
  return 1;
}

/**
 * Per-bus source arbiter:
 * - Tracks per-provider health independently (BMTC and Chalo operate simultaneously)
 * - Reconciles incoming observations by timestamp quality, delivery type, and GPS recency
 * - Never lets an older snapshot/poll overwrite a newer push, nor an inferred timestamp
 *   overwrite a fresher verified GPS timestamp.
 */
export class SourceArbiter {
  private health: Record<SourceId, SourceHealth> = {
    bmtc: {
      okCount: 0,
      errCount: 0,
      timeoutCount: 0,
      retryCount: 0,
      consecutiveErrors: 0,
      lastSuccessAt: 0,
      lastErrorAt: 0,
      lastError: null,
      avgLatencyMs: 0,
      degraded: false,
    },
    chalo: {
      okCount: 0,
      errCount: 0,
      timeoutCount: 0,
      retryCount: 0,
      consecutiveErrors: 0,
      lastSuccessAt: 0,
      lastErrorAt: 0,
      lastError: null,
      avgLatencyMs: 0,
      degraded: false,
    },
  };

  recordSuccess(source: SourceId, latencyMs?: number): void {
    const h = this.health[source];
    h.okCount++;
    h.consecutiveErrors = 0;
    h.lastSuccessAt = Date.now();
    h.degraded = false;
    if (latencyMs !== undefined && Number.isFinite(latencyMs) && latencyMs >= 0) {
      h.avgLatencyMs = h.avgLatencyMs > 0
        ? Math.round(h.avgLatencyMs * 0.85 + latencyMs * 0.15)
        : Math.round(latencyMs);
    }
  }

  recordError(source: SourceId, errorMsg?: string, isTimeout = false): void {
    const h = this.health[source];
    h.errCount++;
    if (isTimeout) h.timeoutCount++;
    h.consecutiveErrors++;
    h.lastErrorAt = Date.now();
    if (errorMsg) h.lastError = errorMsg;
    if (h.consecutiveErrors >= 5) {
      h.degraded = true;
    }
  }

  recordRetry(source: SourceId): void {
    this.health[source].retryCount++;
  }

  getHealth(): Record<SourceId, SourceHealth> {
    return this.health;
  }

  /**
   * Returns decision + reason for whether `incoming` should replace active canonical position.
   */
  decideAcceptance(
    existingFixTs: number,
    existingConfidence: TimestampConfidence,
    existingSourceId: SourceId,
    existingHasRichTelemetry: boolean,
    incoming: NormalizedVehicleRecord,
    movedM: number
  ): { accept: boolean; reason: string; sameTsCoordChanged?: boolean } {
    const incConf = incoming.timestampConfidence || 'verified_gps';
    const incRank = confidenceRank(incConf);
    const extRank = confidenceRank(existingConfidence);

    // Do not let an unverified receive-time guess (inferred_receive) overwrite a valid reported/verified GPS fix
    // unless the existing fix is already older than 120s AND coords actually moved >= 15m.
    // Once both timestamps are valid reported/verified timestamps (source_reported or verified_gps), recency wins.
    if (incRank <= 1 && extRank >= 2 && incoming.sourceId !== existingSourceId) {
      const existingAgeAtIncoming = incoming.fixTs - existingFixTs;
      if (existingAgeAtIncoming < 120_000 || movedM < 15) {
        return { accept: false, reason: 'unverifiedBlockedByVerified' };
      }
    }

    if (incoming.fixTs > existingFixTs) {
      return { accept: true, reason: 'newerFixTs' };
    }

    if (incoming.fixTs < existingFixTs) {
      return { accept: false, reason: 'notNewer' };
    }

    // Equal fixTs
    if (movedM >= 5) {
      // Do not let a stale `once` snapshot overwrite a `push` unless coords genuinely differ cleanly
      return { accept: true, reason: 'sameTsCoordChanged', sameTsCoordChanged: true };
    }

    const incomingRich = (incoming.speedKmh !== undefined && incoming.speedKmh >= 0) ||
      (incoming.heading !== undefined && incoming.heading >= 0);
    if (incomingRich && !existingHasRichTelemetry && incoming.sourceId === existingSourceId) {
      return { accept: true, reason: 'richerTelemetryTie' };
    }

    return { accept: false, reason: 'notNewer' };
  }

  /**
   * Backward-compatible boolean helper.
   */
  shouldAccept(existingFixTs: number, existingHasSpeedAndHeading: boolean, incoming: NormalizedVehicleRecord): boolean {
    const res = this.decideAcceptance(existingFixTs, 'verified_gps', incoming.sourceId, existingHasSpeedAndHeading, incoming, 0);
    return res.accept;
  }
}
