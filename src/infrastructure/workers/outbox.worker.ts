import type { BookingRepository } from "../../business/interfaces/booking.interface.js";
import type { EmailService } from "../../business/interfaces/email.interface.js";
import { getClientTicketUrl } from "../../business/utils/client-url.util.js";
import { PrismaOutboxRepository } from "../../data-access/repositories/outbox.repository.js";
import { PollingWorker } from "./polling-worker.js";

export class OutboxWorker extends PollingWorker {
  constructor(
    private readonly bookings: BookingRepository,
    private readonly email: EmailService,
    private readonly outbox = new PrismaOutboxRepository(),
    intervalMs = 5_000,
  ) {
    super(intervalMs);
  }
  async runOnce(): Promise<void> {
    // Bounded work per tick and one network call per lease. Gateway retries for
    // email must stay disabled unless a shared total budget is agreed with Chang.
    for (let index = 0; index < 20; index++) {
      const job = await this.outbox.claim();
      if (!job) return;
      try {
        const booking = await this.bookings.findById(job.bookingId);
        if (!booking || booking.status !== "CONFIRMED") {
          await this.outbox.complete(job.id, job.leaseToken, true);
          continue;
        }
        if (!booking.user?.email) throw new Error("Missing recipient");
        const sent = await this.email.sendBookingTicketEmail({
          to: booking.user.email,
          name: booking.user.fullName,
          bookingCode: booking.bookingCode,
          bookingId: booking.id,
          movieTitle: booking.showtime.movie.title,
          moviePosterUrl: booking.showtime.movie.posterUrl,
          cinemaName: booking.showtime.room.cinema.name,
          cinemaAddress: booking.showtime.room.cinema.address,
          roomName: booking.showtime.room.name,
          startTime: booking.showtime.startTime,
          seatLabels: booking.bookingSeats.map(
            (s) => `${s.seat.rowLabel}${s.seat.seatNumber}`,
          ),
          totalAmount: booking.totalAmount,
          ticketUrl: getClientTicketUrl(booking.id),
        });
        if (!sent) throw new Error("Provider did not accept email");
        await this.outbox.complete(job.id, job.leaseToken);
      } catch {
        await this.outbox.fail(job.id, job.leaseToken, job.attempts);
      }
    }
  }
}
