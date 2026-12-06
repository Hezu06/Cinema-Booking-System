import React, { useState, useEffect, useRef } from 'react';
import { useNavigate, useLocation, useParams } from 'react-router-dom';
import { Star, AlertCircle, Armchair, Clock, AlertTriangle, X, ShieldCheck } from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import { api } from '../api/client';
import type { BookingDetail, Payment } from '../types';
import { checkoutStatus, loadCheckout, saveCheckoutDraft } from '../booking/checkout-state';
import type { CheckoutDraft } from '../booking/checkout-state';
import { BookingStepper } from '../components/booking/BookingStepper';
import {
  PaymentMethodSelector,
  VirtualAccountPanel,
  type PaymentChannel,
} from '../components/booking/PaymentMethodPanel';

export const CheckoutPage: React.FC = () => {
  const navigate = useNavigate();
  const location = useLocation();
  const { showtimeId: routeShowtimeId } = useParams<{ showtimeId: string }>();
  const { user, isAuthenticated, isLoading: authLoading, openAuthModal } = useAuth();

  const [bookingDraft, setBookingDraft] = useState<CheckoutDraft | null>(null);
  const [activeBooking, setActiveBooking] = useState<BookingDetail | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [restoring, setRestoring] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [remainingSeconds, setRemainingSeconds] = useState(0);
  /**
   * Which provider the customer intends to use.
   *
   * Kept in page state rather than on the server: the choice only matters until a payment
   * is created, and after that the payment row itself records the provider.
   */
  const [channel, setChannel] = useState<PaymentChannel>('SEPAY');
  /** The SePay payment awaiting a bank transfer, if that is the chosen route. */
  const [virtualPayment, setVirtualPayment] = useState<Payment | null>(null);
  const [checkingStatus, setCheckingStatus] = useState(false);
  /**
   * Which routes the server will accept, fetched once on mount.
   *
   * Starts as both so the panel is usable immediately; the response narrows it. If the
   * lookup fails the defaults stand, because a network blip should not hide a working
   * payment method.
   */
  const [availableChannels, setAvailableChannels] = useState<{
    sepay: boolean;
    vnpay: boolean;
  } | null>(null);
  const actionRunning = useRef(false);
  const knownBookingId = useRef<string | null>(null);
  const requestVersion = useRef(0);
  const showtimeIdRef = useRef<string | null>(null);
  const status = checkoutStatus(activeBooking);
  const isExpired = !status.pendingPayment && !!bookingDraft &&
    Date.parse(bookingDraft.holdExpiresAt || '') <= Date.now();
  const canPay = !restoring && !isSubmitting && remainingSeconds > 0 && status.canPay;

  // Ask the server which routes it currently offers. One request per visit, not polled.
  useEffect(() => {
    let cancelled = false;
    api
      .getPaymentChannels()
      .then((response) => {
        if (cancelled || !response.success || !response.data) return;
        setAvailableChannels(response.data);
        /**
         * Do not leave the customer on a route the server will refuse. Switching only
         * happens when the current choice is unavailable, so a deliberate selection is never
         * overridden.
         */
        if (!response.data.vnpay) setChannel('SEPAY');
        else if (!response.data.sepay) setChannel('VNPAY');
      })
      .catch(() => {
        /* Keep the permissive default rather than hiding a working provider. */
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (authLoading) return;
    setRestoring(true);
    setBookingDraft(null);
    setActiveBooking(null);
    knownBookingId.current = null;
    let disposed = false;
    let fetching = false;
    const restore = async () => {
      if (fetching || actionRunning.current) return;
      fetching = true;
      const version = ++requestVersion.current;
      try {
        if (!user) {
          setRestoring(false);
          return;
        }
        let showtimeId = routeShowtimeId;
        if (!showtimeId) {
          let stored: Partial<CheckoutDraft> | null = null;
          try {
            stored = JSON.parse(sessionStorage.getItem('ticketor_booking_draft') || 'null');
          } catch { /* Recover from the pending booking below. */ }
          showtimeId = location.state?.showtime?.id || stored?.showtimeId || stored?.showtime?.id;
        }
        if (!showtimeId) {
          const id = sessionStorage.getItem('ticketor_pending_booking_id');
          if (id) {
            const response = await api.getBookingById(id);
            if (response.success && response.data?.userId === user.id) showtimeId = response.data.showtimeId;
          }
        }
        if (!showtimeId) throw new Error('Không tìm thấy lượt giữ ghế. Vui lòng quay lại chọn suất chiếu.');
        showtimeIdRef.current = showtimeId;
        const checkout = await loadCheckout(showtimeId, user.id);
        if (disposed || version !== requestVersion.current) return;
        if (!checkout.draft) {
          const id = knownBookingId.current || sessionStorage.getItem('ticketor_pending_booking_id');
          if (id) {
            const response = await api.getBookingById(id);
            if (disposed || version !== requestVersion.current) return;
            if (response.success && response.data?.userId === user.id &&
                response.data.showtimeId === showtimeId && response.data.status !== 'PENDING') {
              navigate(`/payment/result?bookingId=${encodeURIComponent(id)}`, { replace: true });
              return;
            }
          }
          throw new Error('Lượt giữ ghế đã kết thúc. Vui lòng quay lại sơ đồ ghế.');
        }
        knownBookingId.current = checkout.booking?.id ?? null;
        setActiveBooking(checkout.booking);
        setBookingDraft(checkout.draft);
        saveCheckoutDraft(checkout.draft);

        /**
         * Sync the visible route with whatever attempt is actually pending.
         *
         * Seeding only the transfer case left the opposite bug: a booking with a pending
         * VNPAY payment still rendered the two-way selector, so the customer could pick
         * "bank transfer" on a booking the server considers a VNPAY checkout — and got a
         * transfer panel with no account number, because that payment has none. The channel
         * now follows the pending payment, and the selector hides while one exists.
         */
        const pendingAny = checkout.booking?.payments?.find(
          (payment) => payment.status === 'PENDING',
        );
        if (pendingAny?.method === 'SEPAY') {
          setChannel('SEPAY');
          setVirtualPayment(pendingAny as unknown as Payment);
        } else if (pendingAny) {
          setChannel('VNPAY');
          setVirtualPayment(null);
        }

        setRestoring(false);
      } catch (err) {
        if (!disposed && version === requestVersion.current) {
          setRestoring(true);
          setError(err instanceof Error ? err.message : 'Không thể kiểm tra đơn thanh toán.');
        }
      } finally {
        fetching = false;
      }
    };
    void restore();
    /**
     * Re-check while the customer is on this page, slowly.
     *
     * Each pass costs three requests (showtime, seats, active checkout). At the previous
     * 3.5s cadence that was ~51 requests per minute, which exhausts the server's
     * 300-per-15-minutes budget in about six minutes — the page would throttle itself into
     * a 429 while the customer was still choosing how to pay. Thirty seconds is frequent
     * enough for a seat map, and confirmation of a transfer arrives by webhook anyway.
     */
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') void restore();
    }, 30_000);
    window.addEventListener('focus', restore);
    return () => {
      disposed = true;
      requestVersion.current++;
      clearInterval(timer);
      window.removeEventListener('focus', restore);
    };
  }, [routeShowtimeId, location.key, navigate, user?.id, authLoading]);

  useEffect(() => {
    const tick = () => {
      const deadline = Date.parse(bookingDraft?.holdExpiresAt || '');
      setRemainingSeconds(Number.isFinite(deadline)
        ? Math.max(0, Math.floor((deadline - Date.now()) / 1000)) : 0);
    };
    tick();
    const timer = setInterval(tick, 1000);
    return () => clearInterval(timer);
  }, [bookingDraft?.holdExpiresAt]);

  /**
   * Leaves the checkout, cancelling the pending transfer first when there is one.
   *
   * The server asks SePay whether money arrived before releasing anything, so this is not
   * an unconditional abandon: if the transfer was already made, the booking is confirmed
   * and the customer goes to the ticket instead of back to seat selection. If the provider
   * cannot be reached, the seats stay held and the customer is told why.
   */
  const handleReturnToSeats = async () => {
    const bookingId = virtualPayment?.bookingId || knownBookingId.current;
    const targetShowtime = routeShowtimeId || showtimeIdRef.current;
    const leave = () => navigate(targetShowtime ? `/booking/${targetShowtime}` : '/');

    /**
     * Only the transfer route can be cancelled from here.
     *
     * A VNPAY payment is a redirect in progress: the customer may be part-way through a
     * card authorisation, and there is no local call that can retract it. Cancelling is
     * also not ours to decide — leaving is enough, and the seats are released by the
     * protection deadline if nothing completes. Calling the cancel endpoint here would just
     * fail with "chỉ hủy được lượt thanh toán chuyển khoản" on every click, which is what
     * turned the button into a request loop.
     */
    const hasPendingTransfer =
      virtualPayment !== null ||
      activeBooking?.payments?.some(
        (payment) => payment.status === 'PENDING' && payment.method === 'SEPAY',
      );

    if (!bookingId || !hasPendingTransfer) {
      leave();
      return;
    }

    if (actionRunning.current) return;
    actionRunning.current = true;
    setIsSubmitting(true);
    setError(null);
    try {
      const result = await api.cancelSepayCheckout(bookingId);
      const outcome = result.data?.outcome;

      if (outcome === 'ALREADY_PAID') {
        sessionStorage.removeItem('ticketor_booking_draft');
        sessionStorage.removeItem('ticketor_pending_booking_id');
        setError(result.message || 'Đã nhận được thanh toán');
        navigate(`/ticket/${bookingId}`);
        return;
      }

      if (outcome === 'UNVERIFIABLE') {
        // Keeping the seats is the safe outcome; stay so the customer can retry or wait.
        setError(
          result.message ||
            'Chưa xác minh được thanh toán. Ghế vẫn được giữ để tránh huỷ nhầm giao dịch đã chuyển tiền.',
        );
        return;
      }

      sessionStorage.removeItem('ticketor_booking_draft');
      sessionStorage.removeItem('ticketor_pending_booking_id');
      setVirtualPayment(null);
      setActiveBooking(null);
      knownBookingId.current = null;
      leave();
    } catch (err) {
      // Cancellation itself failed; report it rather than silently navigating away, so the
      // customer knows their seats may still be held.
      setError(
        err instanceof Error ? err.message : 'Không huỷ được đơn. Vui lòng thử lại.',
      );
    } finally {
      actionRunning.current = false;
      setIsSubmitting(false);
    }
  };

  if (!bookingDraft || (!user && !authLoading)) {
    return (
      <div className="max-w-xl mx-auto px-4 py-20 text-center space-y-4">
        <p>{error || (user || authLoading ? 'Đang kiểm tra lượt giữ ghế...' : 'Vui lòng đăng nhập để tiếp tục đơn của bạn.')}</p>
        {!user && !authLoading && <button onClick={() => openAuthModal('login')}>Đăng nhập</button>}
        <button onClick={handleReturnToSeats}>Quay lại chọn ghế</button>
      </div>
    );
  }

  const showtime = bookingDraft.showtime;
  const movie = showtime.movie;
  const cinema = showtime.room?.cinema;
  const selectedSeats = bookingDraft.selectedSeats;
  const grandTotal = bookingDraft.totalSeatsAmount;

  const handleCompletePayment = async () => {
    if (actionRunning.current || !canPay || !user) return;
    if (!isAuthenticated) {
      openAuthModal('login');
      return;
    }
    actionRunning.current = true;
    requestVersion.current++;
    setError(null);
    setIsSubmitting(true);
    try {
      const checkout = await loadCheckout(showtime.id, user.id);
      if (!checkout.draft || !checkoutStatus(checkout.booking).canPay ||
          Date.parse(checkout.draft.holdExpiresAt || '') <= Date.now())
        throw new Error('Đơn đã hết thời hạn thanh toán hoặc cần xác minh. Vui lòng kiểm tra trạng thái.');
      let booking = checkout.booking;
      if (!booking) {
        const response = await api.createBooking({
          reservationId: checkout.draft.reservationId,
          showtimeId: showtime.id,
          showtimeSeatIds: checkout.draft.selectedSeatIds,
        });
        if (!response.success || !response.data)
          throw new Error(response.message || 'Không thể tạo đơn thanh toán.');
        booking = response.data as BookingDetail;
      }
      knownBookingId.current = booking.id;
      setActiveBooking(booking);
      const draft = { ...checkout.draft, pendingBookingId: booking.id };
      saveCheckoutDraft(draft);
      const activeBookingId = booking.id;
      const bookingCode = booking.bookingCode;

      if (channel === 'SEPAY') {
        /**
         * SePay issues a virtual account instead of a redirect URL, so the customer stays
         * on this page. The booking is already created and holds the seats, which is why
         * an error here must not lose that state: the receipt and pending id are saved
         * before the provider call so a reload can resume the same checkout.
         */
        sessionStorage.setItem('ticketor_pending_booking_id', activeBookingId);
        const sepayRes = await api.createSepayPayment(activeBookingId);
        if (!sepayRes.success || !sepayRes.data?.payment)
          throw new Error(sepayRes.message || 'Không tạo được thông tin chuyển khoản.');

        const payment = sepayRes.data.payment;
        setVirtualPayment(payment);

        sessionStorage.setItem(
          'ticketor_latest_receipt',
          JSON.stringify({
            bookingId: activeBookingId,
            bookingCode: bookingCode || activeBookingId.slice(0, 8).toUpperCase(),
            movie,
            cinema,
            showtime,
            selectedSeats,
            grandTotal,
            customer: {
              name: user?.fullName || 'Khách hàng',
              phone: user?.phone || '0901234567',
              email: user?.email || 'user@example.com',
            },
          }),
        );
        return;
      }

      const paymentRes = await api.createVnpayPayment(activeBookingId);
      if (!paymentRes.success || !paymentRes.data?.paymentUrl)
        throw new Error(paymentRes.message || 'Không thể phục hồi liên kết VNPAY.');

      // Save receipt state with populated data
      sessionStorage.setItem(
        'ticketor_latest_receipt',
        JSON.stringify({
          bookingId: activeBookingId,
          bookingCode: bookingCode || activeBookingId.slice(0, 8).toUpperCase(),
          movie,
          cinema,
          showtime,
          selectedSeats,
          grandTotal,
          customer: {
            name: user?.fullName || 'Khách hàng',
            phone: user?.phone || '0901234567',
            email: user?.email || 'user@example.com',
          },
        })
      );

      // Preserve recovery data when leaving for the provider.
      sessionStorage.setItem('ticketor_pending_booking_id', activeBookingId);
      window.location.assign(paymentRes.data.paymentUrl);
    } catch (err: any) {
      console.error('Booking checkout error:', err);
      setError(err.message || 'Đặt vé thất bại. Một số ghế có thể đã hết hạn giữ chỗ hoặc được người khác đặt trước.');
    } finally {
      actionRunning.current = false;
      setIsSubmitting(false);
    }
  };

  /**
   * Re-reads the booking to see whether the transfer has been confirmed.
   *
   * Confirmation is driven by the SePay webhook, not by this call, so this is a poll: it
   * asks the server what it already knows. On success the customer is sent to the ticket
   * page, which is what the VNPAY redirect would have done.
   */
  const checkTransferStatus = async () => {
    const bookingId = virtualPayment?.bookingId || knownBookingId.current;
    if (!bookingId || checkingStatus) return;
    setCheckingStatus(true);
    setError(null);
    try {
      const response = await api.getBookingById(bookingId);
      if (response.success && response.data) {
        const fresh = response.data as BookingDetail;
        setActiveBooking(fresh);
        if (fresh.status === 'CONFIRMED') {
          sessionStorage.removeItem('ticketor_booking_draft');
          sessionStorage.removeItem('ticketor_pending_booking_id');
          navigate(`/ticket/${fresh.id}`, { state: { booking: fresh } });
          return;
        }
        /**
         * Still pending: say so instead of leaving the button looking inert. The customer
         * needs to know the check actually ran, otherwise they press it repeatedly and
         * assume the page is broken.
         */
        if (fresh.status === 'PENDING') {
          setError(
            'Chưa nhận được thanh toán. Sau khi chuyển khoản, hệ thống cần vài giây để xác nhận — hãy thử lại sau ít phút.',
          );
        } else {
          setError(`Đơn đang ở trạng thái ${fresh.status}. Vui lòng kiểm tra lịch sử đặt vé.`);
        }
      }
    } catch (err) {
      console.error('Failed to check transfer status:', err);
      setError('Không kiểm tra được trạng thái thanh toán. Vui lòng thử lại.');
    } finally {
      setCheckingStatus(false);
    }
  };

  const timerMin = Math.floor(remainingSeconds / 60);
  const timerSec = remainingSeconds % 60;
  const formattedCountdown = `${String(timerMin).padStart(2, '0')}:${String(timerSec).padStart(2, '0')}`;
  const isLowTime = remainingSeconds > 0 && remainingSeconds <= 120;

  return (
    <div className="w-full text-[#F1F1F4] pb-24">
      {/* Top Header Row with Title and Stepper */}
      <div className="max-w-6xl mx-auto px-4 sm:px-6 pt-4 pb-2 flex flex-col md:flex-row items-center justify-between gap-4 border-b border-[#20202E]">
        <div>
          <h1 className="text-xl sm:text-2xl font-black text-white">{movie?.title}</h1>
          <div className="flex items-center gap-2 text-xs text-[#8E8E9E] mt-0.5">
            <span>{movie?.durationMinutes} phút</span>
            <span>·</span>
            <span className="border border-[#353545] px-1.5 py-0.5 rounded text-[10px] text-white">T16</span>
            <span>·</span>
            <span className="flex items-center gap-1 text-[#FCFC65] font-bold">
              <Star size={12} fill="currentColor" />
              {movie?.genre || 'Điện ảnh'}
            </span>
          </div>
        </div>

        {/* Stepper */}
        <div className="w-full md:w-auto">
          <BookingStepper currentStep="payment" />
        </div>
      </div>

      {/* Seat Holding Timer Banner */}
      <div className="max-w-6xl mx-auto px-4 sm:px-6 mt-4">
        <div
          className={`rounded-2xl p-3.5 sm:p-4 border transition-all flex flex-col sm:flex-row items-center justify-between gap-3 shadow-xl ${
            isExpired
              ? 'bg-red-950/50 border-red-500/80 text-red-300'
              : isLowTime
              ? 'bg-red-950/40 border-red-500/60 ring-2 ring-red-500/30 animate-pulse'
              : 'bg-[#14141E] border-amber-500/40'
          }`}
        >
          <div className="flex items-center gap-3">
            <div
              className={`p-2.5 rounded-xl flex items-center justify-center ${
                isExpired
                  ? 'bg-red-500/30 text-red-300'
                  : isLowTime
                  ? 'bg-red-500/20 text-red-400'
                  : 'bg-amber-500/20 text-amber-400'
              }`}
            >
              <Clock size={20} className={isLowTime ? 'animate-spin' : ''} />
            </div>
            <div>
              <div className="text-xs text-white font-bold flex items-center gap-2">
                <span>{status.pendingPayment ? 'Đang chờ kết quả thanh toán' : 'Thời gian bắt đầu thanh toán'}</span>
                {isLowTime && (
                  <span className="text-[10px] px-2 py-0.5 rounded bg-red-500 text-white font-bold">
                    Sắp hết giờ!
                  </span>
                )}
                {isExpired && (
                  <span className="text-[10px] px-2 py-0.5 rounded bg-red-600 text-white font-bold">
                    Đã hết giờ
                  </span>
                )}
              </div>
              <div className="text-[11px] text-[#A0A0B0] mt-0.5">
                {status.reviewRequired
                  ? 'Chưa xác định được kết quả giao dịch. Vui lòng liên hệ hỗ trợ và cung cấp mã đơn.'
                  : status.pendingPayment
                    ? 'Ghế được bảo vệ trong lúc xác minh. Hết thời hạn tiếp tục thanh toán, bạn vẫn có thể kiểm tra kết quả.'
                    : 'Hoàn tất bước thanh toán trước thời hạn hiển thị.'}
              </div>
            </div>
          </div>

          <div className="flex items-center gap-3">
            <div className="text-right">
              <span className="text-[9px] uppercase tracking-wider font-bold text-[#8E8E9E] block">
                Thời gian còn lại
              </span>
              <span
                className={`font-mono text-2xl font-black ${
                  isExpired ? 'text-red-400' : isLowTime ? 'text-red-400' : 'text-[#FCFC65]'
                }`}
              >
                {status.pendingPayment && remainingSeconds <= 0 ? 'Đang xác minh' : formattedCountdown}
              </span>
            </div>
          </div>
        </div>
      </div>

      {error && (
        <div className="max-w-6xl mx-auto px-4 sm:px-6 mt-4">
          <div className="flex items-center justify-between gap-2 p-3 text-xs text-red-400 bg-red-950/30 border border-red-800/50 rounded-xl transition-all">
            <div className="flex items-center gap-2">
              <AlertCircle size={16} className="shrink-0" />
              <span>{error}</span>
            </div>
            <button
              type="button"
              onClick={() => setError(null)}
              className="p-1 text-red-400 hover:text-red-200 hover:bg-red-900/30 rounded-lg transition-colors shrink-0"
              title="Đóng thông báo"
            >
              <X size={14} />
            </button>
          </div>
        </div>
      )}

      {/* Main 3-Column Layout */}
      <div className="max-w-6xl mx-auto px-4 sm:px-6 mt-6">
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-8 items-start">
          {/* 1. LEFT COLUMN: Order Summary */}
          <div className="lg:col-span-3 space-y-5">
            <div className="aspect-[2/3] rounded-3xl overflow-hidden bg-[#161622] border border-[#252535] shadow-xl">
              <img
                src={movie?.posterUrl}
                alt={movie?.title}
                className="w-full h-full object-cover"
              />
            </div>

            <div className="space-y-3">
              <div>
                <h4 className="font-bold text-white text-sm">
                  {cinema?.name || 'Rạp Chiếu Phim'}
                </h4>
                <p className="text-[11px] text-[#74CFCF] mt-0.5">
                  {cinema?.address || 'Hà Nội / TP. Hồ Chí Minh'}
                </p>
                <div className="mt-1 text-xs text-[#FCFC65] font-semibold">
                  {showtime?.room?.name} · {showtime?.room?.type}
                </div>
              </div>

              {/* Date & Time Badges */}
              <div className="flex gap-2">
                <div className="flex-1 bg-[#14141E] border border-[#222230] rounded-xl p-2.5">
                  <div className="text-[9px] uppercase tracking-wider text-[#8E8E9E]">Ngày chiếu</div>
                  <div className="text-xs font-bold text-white mt-0.5">
                    {showtime?.startTime ? new Date(showtime.startTime).toLocaleDateString('vi-VN', { weekday: 'short', day: '2-digit', month: '2-digit' }) : 'Hôm nay'}
                  </div>
                </div>

                <div className="flex-1 bg-[#14141E] border border-[#222230] rounded-xl p-2.5">
                  <div className="text-[9px] uppercase tracking-wider text-[#8E8E9E]">Giờ chiếu</div>
                  <div className="text-xs font-bold text-[#FCFC65] mt-0.5">
                    {showtime?.startTime ? new Date(showtime.startTime).toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit', hour12: false }) : '10:30'}
                  </div>
                </div>
              </div>

              {/* Selected Seats Badges */}
              <div className="space-y-1.5 pt-1">
                <div className="text-[11px] text-[#8E8E9E] flex items-center gap-1">
                  <Armchair size={12} className="text-[#FCFC65]" />
                  <span>Ghế đang giữ</span>
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {selectedSeats.length > 0 ? (
                    selectedSeats.map((s: any) => (
                      <span
                        key={s.id}
                        className="px-2.5 py-1 bg-[#181824] border border-[#2A2A3A] text-[#FCFC65] text-xs font-mono font-bold rounded-lg shadow-sm"
                      >
                        {s.seat.rowLabel}{s.seat.seatNumber}
                      </span>
                    ))
                  ) : (
                    <span className="text-xs text-gray-400">Chưa chọn ghế</span>
                  )}
                </div>
              </div>
            </div>
          </div>

          {/* 2. CENTER COLUMN: Method of Payment & Details */}
          <div className="lg:col-span-6 bg-[#101016] border border-[#1E1E2A] rounded-3xl p-6 sm:p-8 shadow-2xl space-y-6">
            <div>
              <h3 className="font-bold text-white text-base">Phương thức thanh toán</h3>
              <p className="text-xs text-[#8E8E9E] mt-1">
                Lựa chọn phương thức thanh toán an toàn được bảo vệ bởi chuẩn mã hóa giao dịch 256-bit.
              </p>
            </div>

            {/* Provider choice — locked once a payment exists for this booking. */}
            {virtualPayment ? (
              <VirtualAccountPanel
                payment={virtualPayment}
                amount={virtualPayment.amount}
                bookingCode={activeBooking?.bookingCode ?? ''}
                secondsLeft={remainingSeconds}
                isPolling={checkingStatus}
                onCheckStatus={checkTransferStatus}
              />
            ) : (
              <>
                <PaymentMethodSelector
                  channel={channel}
                  onChange={setChannel}
                  disabled={isSubmitting || status.pendingPayment}
                  available={availableChannels}
                />

                {/* Instructions adapt to the chosen route. */}
                <div className="p-4 rounded-2xl bg-[#0D0D14] border border-[#242434] space-y-3">
                  <div className="flex items-center gap-2 text-xs font-semibold text-white">
                    <ShieldCheck size={16} className="text-[#FCFC65]" />
                    <span>Quy trình thanh toán &amp; nhận vé:</span>
                  </div>
                  <ul className="space-y-2 text-xs text-[#8E8E9E] pl-6 list-disc leading-relaxed">
                    {channel === 'SEPAY' ? (
                      <>
                        <li>Bấm <strong>"Tạo thông tin chuyển khoản"</strong> để nhận số tài khoản riêng cho đơn này.</li>
                        <li>Chuyển khoản đúng số tiền và <strong>đúng nội dung</strong> hiển thị trên trang.</li>
                        <li>Hệ thống nhận được tiền sẽ tự xác nhận; vé điện tử hiện ra và gửi về email.</li>
                      </>
                    ) : (
                      <>
                        <li>Bấm <strong>"Thanh toán qua VNPAY"</strong> ở cột bên phải để chuyển sang cổng thanh toán.</li>
                        <li>Quét mã QR bằng ứng dụng ngân hàng hoặc dùng thông tin thẻ test trên trang VNPAY.</li>
                        <li>Sau khi thanh toán xong, vé điện tử kèm mã QR hiển thị tức thì và gửi về email.</li>
                      </>
                    )}
                  </ul>
                </div>
              </>
            )}
          </div>

          {/* 3. RIGHT COLUMN: Order Details (Figma screen 1 & 2) */}
          <div className="lg:col-span-3 bg-[#12121A] border border-[#20202E] rounded-3xl p-6 space-y-5 shadow-xl">
            <h3 className="font-bold text-white text-base">Chi tiết đơn hàng</h3>

            {/* Selected seats list breakdown */}
            <div className="space-y-2 text-xs">
              <div className="flex items-center justify-between text-[#8E8E9E] font-semibold border-b border-[#1E1E2C] pb-2">
                <span>Ghế đã chọn</span>
                <span>Giá</span>
              </div>

              <div className="max-h-48 overflow-y-auto space-y-2 pr-1 custom-scrollbar">
                {selectedSeats.map((s: any) => {
                  const type = s.seat?.type || 'STANDARD';
                  const isVip = type === 'VIP';
                  const isCouple = type === 'COUPLE';

                  return (
                    <div key={s.id} className="flex justify-between items-center text-xs py-1">
                      <div className="flex items-center gap-2">
                        <span className="font-mono font-bold text-white px-2 py-0.5 bg-[#181824] border border-[#2A2A3A] rounded">
                          {s.seat.rowLabel}{s.seat.seatNumber}
                        </span>
                        <span
                          className={`text-[10px] px-1.5 py-0.5 rounded border ${
                            isVip
                              ? 'bg-[#F59E0B]/20 border-[#F59E0B]/40 text-[#FCD34D]'
                              : isCouple
                              ? 'bg-[#EC4899]/20 border-[#EC4899]/40 text-[#F472B6]'
                              : 'bg-[#262634] border-[#3E3E52] text-[#8E8E9E]'
                          }`}
                        >
                          {isVip ? 'VIP' : isCouple ? 'Ghế đôi' : 'Thường'}
                        </span>
                      </div>
                      <span className="font-semibold text-white">
                        {Number(s.price).toLocaleString('vi-VN')} đ
                      </span>
                    </div>
                  );
                })}
              </div>
            </div>

            {/* Convenience fee & Taxes */}
            <div className="space-y-1.5 text-xs text-[#8E8E9E] pt-2 border-t border-[#1C1C26]">
              <div className="flex justify-between">
                <span>Phí tiện ích:</span>
                <span className="text-emerald-400 font-semibold">Miễn phí</span>
              </div>
              <div className="flex justify-between">
                <span>Thuế VAT:</span>
                <span className="text-white">Đã bao gồm trong giá vé</span>
              </div>
            </div>

            {/* TOTAL */}
            <div className="pt-4 border-t border-[#20202E] flex items-center justify-between">
              <span className="text-xs font-bold text-white uppercase tracking-wider">TỔNG TIỀN</span>
              <span className="text-xl font-black text-[#FCFC65]">{grandTotal.toLocaleString('vi-VN')} đ</span>
            </div>

            {/* Complete Payment Button */}
            <div className="pt-2 space-y-2.5">
              <button
                onClick={handleCompletePayment}
                disabled={!canPay || !!virtualPayment}
                className="w-full py-3.5 rounded-xl bg-[#FCFC65] hover:bg-[#EAEA48] disabled:opacity-40 disabled:cursor-not-allowed text-[#08080C] font-bold text-xs shadow-neon transition transform active:scale-95 flex items-center justify-center gap-2"
              >
                {isSubmitting ? (
                  <>
                    <span className="w-3.5 h-3.5 border-2 border-black border-t-transparent rounded-full animate-spin" />
                    <span>
                      {channel === 'SEPAY'
                        ? 'Đang tạo thông tin chuyển khoản...'
                        : 'Đang tạo liên kết VNPAY...'}
                    </span>
                  </>
                ) : (
                  <span>
                    {channel === 'SEPAY'
                      ? status.pendingPayment
                        ? 'Xem lại thông tin chuyển khoản'
                        : 'Tạo thông tin chuyển khoản'
                      : status.pendingPayment
                        ? 'Tiếp tục thanh toán VNPAY'
                        : 'Thanh toán qua VNPAY'}
                  </span>
                )}
              </button>

              {activeBooking && (
                <button
                  onClick={() => navigate(`/payment/result?bookingId=${encodeURIComponent(activeBooking.id)}`)}
                  className="w-full py-2.5 rounded-xl border border-[#2E2E3E] text-xs font-semibold"
                >
                  Kiểm tra kết quả thanh toán
                </button>
              )}
              <button
                onClick={handleReturnToSeats}
                className="w-full py-2.5 rounded-xl border border-[#2E2E3E] text-xs font-semibold text-gray-300 hover:text-white hover:bg-[#1A1A26] transition"
              >
                Quay lại chọn ghế
              </button>
            </div>
          </div>
        </div>
      </div>

      {/* Timeout Expiration Modal */}
      {isExpired && (
        <div className="fixed inset-0 z-50 bg-black/80 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="bg-[#14141E] border border-red-500/60 rounded-3xl p-6 sm:p-8 max-w-md w-full text-center space-y-5 shadow-2xl animate-in fade-in zoom-in duration-200">
            <div className="w-16 h-16 rounded-full bg-red-500/20 border border-red-500/40 flex items-center justify-center mx-auto text-red-400">
              <AlertTriangle size={32} />
            </div>
            <div>
              <h3 className="text-lg font-bold text-white">Hết thời gian giữ ghế</h3>
              <p className="text-xs text-[#8E8E9E] mt-2 leading-relaxed">
                Đã hết thời gian bắt đầu thanh toán. Quay lại sơ đồ ghế để tải trạng thái mới nhất từ hệ thống.
              </p>
            </div>
            <button
              onClick={handleReturnToSeats}
              className="w-full py-3.5 rounded-xl bg-[#FCFC65] hover:bg-[#EAEA48] text-black font-bold text-xs shadow-neon transition transform active:scale-95"
            >
              Chọn lại ghế ngay
            </button>
          </div>
        </div>
      )}
    </div>
  );
};
