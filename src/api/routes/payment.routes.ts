import express from "express";
import { container } from "../../config/container.js";
import { authMiddleware } from "../middlewares/auth.middleware.js";
import { validateRequest } from "../middlewares/validate.middleware.js";
import {
  createSepayPaymentSchema,
  createVnpayPaymentSchema,
  paymentBookingParamSchema,
} from "../validators/payment.validator.js";

const paymentRouter = express.Router();

// Which routes are offered. Public and cheap, so the checkout screen does not render a
// choice that the server would refuse.
paymentRouter.get("/channels", container.paymentController.paymentChannels);

// VNPAY calls these endpoints without JWT; authenticity is verified by HMAC-SHA512.
paymentRouter.get("/vnpay/ipn", container.paymentController.vnpayIpn);
paymentRouter.get("/vnpay/return", container.paymentController.vnpayReturn);

paymentRouter.post(
  "/vnpay/create",
  authMiddleware,
  validateRequest({ body: createVnpayPaymentSchema }),
  container.paymentController.createVnpayPayment,
);

// SePay virtual-account flow.
//
// The webhook is public: SePay calls it directly, and authenticity comes from the HMAC
// signature over the raw body (verified in the controller). It must stay unauthenticated
// because SePay has no JWT, but it must never be exempt from signature checking.
paymentRouter.post("/sepay/webhook", container.paymentController.sepayWebhook);

paymentRouter.post(
  "/sepay/create",
  authMiddleware,
  validateRequest({ body: createSepayPaymentSchema }),
  container.paymentController.createSepayPayment,
);

/**
 * Customer-initiated cancellation of a transfer checkout.
 *
 * Asks the provider whether the money arrived before releasing anything, so pressing
 * "back" cannot cancel a payment that was already made.
 */
paymentRouter.post(
  "/sepay/booking/:bookingId/cancel",
  authMiddleware,
  validateRequest({ params: paymentBookingParamSchema }),
  container.paymentController.cancelSepayCheckout,
);

paymentRouter.get(
  "/booking/:bookingId",
  authMiddleware,
  validateRequest({ params: paymentBookingParamSchema }),
  container.paymentController.getBookingPayments,
);

export default paymentRouter;
