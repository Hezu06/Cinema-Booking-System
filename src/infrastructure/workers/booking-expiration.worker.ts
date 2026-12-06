import { expireStaleBookings, releaseExpiredSeatHolds } from "../../data-access/repositories/booking-expiration.js";

export interface SweepResult {
  expiredBookingsSwept: boolean;
  orphanedSeatsReleased: number;
}

export class BookingExpirationWorker {
  private timer: NodeJS.Timeout | null = null;
  private isRunning = false;

  constructor(private readonly intervalMs: number = 30_000) {}

  start(): void {
    if (this.timer) return;
    console.log(`[BookingExpirationWorker] Started with interval ${this.intervalMs}ms`);
    void this.sweepSafely();
    this.timer = setInterval(() => {
      void this.sweepSafely();
    }, this.intervalMs);
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
      console.log("[BookingExpirationWorker] Stopped");
    }
  }

  async runOnce(): Promise<SweepResult> {
    await expireStaleBookings();
    const orphanedSeatsReleased = await releaseExpiredSeatHolds();

    return {
      expiredBookingsSwept: true,
      orphanedSeatsReleased,
    };
  }

  private async sweepSafely(): Promise<void> {
    if (this.isRunning) return;
    this.isRunning = true;
    try {
      await this.runOnce();
    } catch (error) {
      console.error("[BookingExpirationWorker] Error during expiration sweep:", error);
    } finally {
      this.isRunning = false;
    }
  }
}
