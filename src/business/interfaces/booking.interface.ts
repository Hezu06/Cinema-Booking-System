import type {
  BookingDetail,
  BookingStatus,
} from "../models/booking.model.js";

export interface CreateBookingData {
  reservationId: string;
  userId: string;
  showtimeId: string;
  showtimeSeatIds: string[];
}

export interface HoldSeatsData {
  userId: string;
  showtimeId: string;
  showtimeSeatIds: string[];
  durationMinutes?: number | undefined;
}

export interface HoldSeatsResult {
  reservationId: string;
  showtimeId: string;
  heldSeatIds: string[];
  holdExpiresAt: Date;
  expiresInSeconds: number;
}

export interface ReleaseSeatsData {
  reservationId: string;
  userId: string;
  showtimeId: string;
  showtimeSeatIds?: string[] | undefined;
}

export interface BookingFilters {
  userId?: string | undefined;
  showtimeId?: string | undefined;
  status?: BookingStatus | undefined;
  bookingCode?: string | undefined;
}

export interface BookingRepository {
  createWithSeats(
    data: CreateBookingData,
    bookingCode: string,
  ): Promise<BookingDetail>;
  holdSeats(data: HoldSeatsData, expiresAt: Date): Promise<HoldSeatsResult>;
  releaseSeats(data: ReleaseSeatsData): Promise<number>;
  findById(id: string): Promise<BookingDetail | null>;
  findByCode(bookingCode: string): Promise<BookingDetail | null>;
  findAll(filters?: BookingFilters): Promise<BookingDetail[]>;
  cancel(id: string, reason?: string): Promise<BookingDetail | null>;
}
