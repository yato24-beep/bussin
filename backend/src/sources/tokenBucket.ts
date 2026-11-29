export class TokenBucket {
  private tokens: number;
  private lastRefillMs: number;
  private readonly getRateFn: () => number;
  private readonly burstCap: number;

  constructor(getRateFn: () => number, burstCap = 1) {
    this.getRateFn = getRateFn;
    this.burstCap = Math.max(1, burstCap);
    this.tokens = this.burstCap;
    this.lastRefillMs = Date.now();
  }

  private refill(now: number): void {
    const elapsedSec = Math.max(0, (now - this.lastRefillMs) / 1000);
    const rate = Math.max(0.5, this.getRateFn());
    this.tokens = Math.min(Math.max(this.burstCap, rate), this.tokens + elapsedSec * rate);
    this.lastRefillMs = now;
  }

  tryConsume(): boolean {
    const now = Date.now();
    this.refill(now);
    if (this.tokens >= 1) {
      this.tokens -= 1;
      return true;
    }
    return false;
  }

  async acquire(abortCheck?: () => boolean): Promise<void> {
    while (true) {
      if (abortCheck && abortCheck()) {
        throw new Error('TokenBucket acquisition aborted');
      }
      if (this.tryConsume()) return;
      const rate = Math.max(0.5, this.getRateFn());
      const waitMs = Math.max(25, Math.ceil((1 - this.tokens) / rate * 1000));
      await new Promise(r => setTimeout(r, Math.min(200, waitMs)));
    }
  }
}

export function getIstHour(nowMs = Date.now()): number {
  return new Date(nowMs + 5.5 * 3600 * 1000).getUTCHours();
}
