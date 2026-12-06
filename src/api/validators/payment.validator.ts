import { z } from "zod";

export const createVnpayPaymentSchema = z.object({
  bookingId: z.string().uuid("bookingId must be a valid UUID"),
  bankCode: z.string().trim().min(1).max(30).optional(),
});

export const paymentBookingParamSchema = z.object({
  bookingId: z.string().uuid("bookingId must be a valid UUID"),
});

/**
 * Creating a SePay virtual account needs only the booking: the provider decides the bank
 * and account number, so unlike VNPAY there is no bank selection to validate.
 */
export const createSepayPaymentSchema = z.object({
  bookingId: z.string().uuid("bookingId must be a valid UUID"),
});
