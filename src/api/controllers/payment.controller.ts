import type { Request, Response } from "express";
import type { PaymentService } from "../../business/services/payment.service.js";
import type { AuthenticatedRequest } from "../middlewares/auth.middleware.js";
import { asyncHandler } from "../utils/async-handler.util.js";

function queryToStrings(query: Request["query"]): Record<string, string> {
  const entries = Object.entries(query)
    .filter(([key, value]) => key.startsWith("vnp_") && typeof value === "string")
    .map(([key, value]) => [key, value as string]);
  return Object.fromEntries(entries);
}

export class PaymentController {
  constructor(private readonly paymentService: PaymentService) {}

  createVnpayPayment = asyncHandler(async (request: Request, response: Response) => {
    const user = (request as AuthenticatedRequest).user;
    // Uses trusted clientIp populated by Gatekeeper middleware (or fallback to clean IPv4)
    const ipAddress =
      (request as any).clientIp ||
      request.ip?.replace(/^::ffff:/, "") ||
      "127.0.0.1";

    const data = await this.paymentService.createVnpayPayment(
      user.userId,
      request.body.bookingId,
      ipAddress,
      request.body.bankCode,
      request.get("Idempotency-Key"),
    );
    return response.status(201).json({ success: true, message: "VNPAY payment URL created", data });
  });

  getBookingPayments = asyncHandler(async (request: AuthenticatedRequest<{ bookingId: string }>, response: Response) => {
    const user = request.user;
    const data = await this.paymentService.getBookingPayments(user.userId, user.role, request.params.bookingId);
    return response.status(200).json({ success: true, message: "Get booking payments", data });
  });

  vnpayIpn = asyncHandler(async (request: Request, response: Response) => {
    try {
      const result = await this.paymentService.handleIpn(queryToStrings(request.query));
      return response.status(200).json({ RspCode: result.rspCode, Message: result.message });
    } catch (error) {
      console.error("Error processing VNPAY IPN:", error);
      return response.status(200).json({ RspCode: "99", Message: "Unknown error" });
    }
  });

  vnpayReturn = asyncHandler(async (request: Request, response: Response) => {
    const result = await this.paymentService.inspectReturn(queryToStrings(request.query));
    const defaultClientUrl = process.env.NODE_ENV === "production"
      ? "https://cbs-project8.vercel.app/payment/result"
      : "http://localhost:5173/payment/result";
    const clientRedirectUrl = process.env.CLIENT_PAYMENT_RESULT_URL || defaultClientUrl;

    const redirectUrl = new URL(clientRedirectUrl);
    redirectUrl.searchParams.set("responseCode", result.responseCode);
    redirectUrl.searchParams.set("valid", String(result.valid));
    if (result.payment) {
      redirectUrl.searchParams.set("bookingId", result.payment.bookingId);
      redirectUrl.searchParams.set("txnRef", result.payment.txnRef);
      redirectUrl.searchParams.set("status", result.payment.status);
    }

    return response.redirect(redirectUrl.toString());
  });
  /**
   * Creates a SePay virtual account for a booking.
   *
   * Returns the account details rather than a redirect URL: the customer transfers money
   * to that account, so the client renders it and polls (or waits) for confirmation.
   */
  createSepayPayment = asyncHandler(async (request: Request, response: Response) => {
    const user = (request as AuthenticatedRequest).user;
    const data = await this.paymentService.createSepayVirtualAccount(
      user.userId,
      request.body.bookingId,
      request.get("Idempotency-Key"),
    );
    return response.status(201).json({
      success: true,
      message: "SePay virtual account created",
      data,
    });
  });

  /**
   * Receives SePay transfer notifications.
   *
   * Authentication is the HMAC signature over the raw body, so the body must not be
   * re-serialised. Always answers 200 once the signature checks out: SePay retries
   * non-2xx responses, and a transfer that is merely not ours must not be retried.
   */
  sepayWebhook = asyncHandler(async (request: Request, response: Response) => {
    const rawBody = (request as Request & { rawBody?: Buffer }).rawBody;
    const signature = request.get("x-sepay-signature") ?? undefined;
    const timestamp = request.get("x-sepay-timestamp") ?? undefined;

    if (!rawBody || !signature || !timestamp) {
      return response.status(401).json({ success: false, message: "Missing signature" });
    }
    if (!this.paymentService.verifySepayWebhook({ rawBody, signature, timestamp })) {
      return response.status(401).json({ success: false, message: "Invalid signature" });
    }

    const result = await this.paymentService.handleSepayTransfer(
      request.body as Record<string, never>,
    );
    return response.status(200).json({ success: true, message: result.message });
  });
  /**
   * Cancels an abandoned SePay checkout at the customer's request.
   *
   * The response always states which of the three outcomes happened, because they need
   * different UI: cancelled (go back to seats), already paid (go to the ticket), and
   * unverifiable (stay put — the seats are deliberately still held).
   */
  cancelSepayCheckout = asyncHandler(async (request: Request, response: Response) => {
    const user = (request as AuthenticatedRequest).user;
    const bookingId = (request.params as { bookingId: string }).bookingId;
    const result = await this.paymentService.cancelSepayCheckout(user.userId, bookingId);
    return response.status(200).json({
      success: true,
      message: result.message,
      data: result,
    });
  });
  /** Which payment routes the checkout screen should offer. Public: it leaks no secrets. */
  paymentChannels = asyncHandler(async (_request: Request, response: Response) => {
    return response.status(200).json({
      success: true,
      message: "Available payment channels",
      data: this.paymentService.getAvailableChannels(),
    });
  });
}
