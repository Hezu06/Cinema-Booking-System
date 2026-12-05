import { expireStaleBookings } from "../../data-access/repositories/booking-expiration.js";
import { PollingWorker } from "./polling-worker.js";

export interface SweepResult {
  expiredBookingsSwept: boolean;
  orphanedSeatsReleased: number;
}
export class BookingExpirationWorker extends PollingWorker {
  async runOnce(): Promise<SweepResult> {
    await expireStaleBookings();
    return { expiredBookingsSwept: true, orphanedSeatsReleased: 0 };
  }
}
