import { api } from '../api/client';
import type { BookingDetail, Showtime, ShowtimeSeat } from '../types';

export interface CheckoutDraft {
  showtimeId: string;
  showtime: Showtime;
  selectedSeatIds: string[];
  selectedSeats: ShowtimeSeat[];
  totalSeatsAmount: number;
  holdExpiresAt: string | null;
  reservationId: string;
  pendingBookingId?: string;
}

export function checkoutStatus(booking: BookingDetail | null, now = Date.now()) {
  const pendingPayment = booking?.payments?.find((payment) => payment.status === 'PENDING');
  const deadline = booking?.expiresAt ? Date.parse(booking.expiresAt) : 0;
  return {
    pendingPayment: !!pendingPayment,
    reviewRequired: pendingPayment?.reviewRequired === true,
    canPay: !booking || (booking.status === 'PENDING' && deadline > now &&
      !pendingPayment?.reviewRequired),
  };
}

// Server state is authoritative, including when sessionStorage is empty or stale.
export async function loadCheckout(
  showtimeId: string,
  userId: string,
  inventory?: { showtime: Showtime; seats: ShowtimeSeat[] },
) {
  const [showtimeRes, seatsRes, bookingRes] = await Promise.all([
    inventory ? Promise.resolve({ success: true, data: inventory.showtime }) : api.getShowtimeById(showtimeId),
    inventory ? Promise.resolve({ success: true, data: inventory.seats }) : api.getShowtimeSeats(showtimeId),
    api.getActiveCheckout(showtimeId),
  ]);
  if (!showtimeRes.success || !showtimeRes.data || !seatsRes.success || !seatsRes.data ||
      !bookingRes.success) {
    throw new Error('Không thể kiểm tra lượt giữ ghế. Vui lòng thử lại.');
  }
  const booking = bookingRes.data ?? null;
  const seats: ShowtimeSeat[] = seatsRes.data;
  const owned = seats.filter((seat) => seat.status === 'HELD' && seat.heldByUserId === userId);
  const reservationId = booking?.reservationId ||
    owned.find((seat) => seat.reservationId && Date.parse(seat.holdExpiresAt || '') > Date.now())?.reservationId;
  if (!reservationId) return { booking, draft: null };

  const selectedSeats = owned.filter((seat) => seat.reservationId === reservationId);
  // A pending payment retains its reservation after the checkout deadline.
  if (!booking && selectedSeats.length === 0) return { booking, draft: null };
  const expiresAt = booking?.expiresAt || selectedSeats[0]?.holdExpiresAt || null;
  const draft: CheckoutDraft = {
    showtimeId,
    showtime: showtimeRes.data,
    selectedSeatIds: selectedSeats.map((seat) => seat.id),
    selectedSeats,
    totalSeatsAmount: booking?.totalAmount ??
      selectedSeats.reduce((sum, seat) => sum + Number(seat.price), 0),
    holdExpiresAt: expiresAt,
    reservationId,
    ...(booking && { pendingBookingId: booking.id }),
  };
  return { booking, draft };
}

export function saveCheckoutDraft(draft: CheckoutDraft) {
  sessionStorage.setItem('ticketor_booking_draft', JSON.stringify(draft));
  if (draft.pendingBookingId) sessionStorage.setItem('ticketor_pending_booking_id', draft.pendingBookingId);
  else sessionStorage.removeItem('ticketor_pending_booking_id');
}
