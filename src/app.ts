import express, { type Request } from "express";
import helmet from "helmet";
import cors from "cors";

import authRouter from "./api/routes/auth.routes.js";
import movieRouter from "./api/routes/movie.routes.js";
import cinemaRouter from "./api/routes/cinema.routes.js";
import roomRouter from "./api/routes/room.routes.js";
import seatRouter from "./api/routes/seat.routes.js";
import showtimeRouter from "./api/routes/showtime.routes.js";
import bookingRouter from "./api/routes/booking.routes.js";
import paymentRouter from "./api/routes/payment.routes.js";
import adminRouter from "./api/routes/admin.routes.js";

import { setupSwagger } from "./config/swagger/index.js";
import { notFoundHandler } from "./api/middlewares/not-found.middleware.js";
import { errorHandler } from "./api/middlewares/error.middleware.js";
import { gatekeeperMiddleware } from "./api/middlewares/gatekeeper.middleware.js";
import { globalLimiter } from "./api/middlewares/rate-limit.middleware.js";
import { throttlingMiddleware } from "./api/middlewares/throttling.middleware.js";
import {
  dependencyHealthHandler,
  livenessHandler,
  readinessHandler,
} from "./api/controllers/health.controller.js";
import { internalHealthGuard } from "./api/middlewares/internal-health.middleware.js";

const app = express();

// Enable proxy trust (trust 1st proxy hop from Render Ingress or Nginx Gatekeeper)
app.set("trust proxy", 1);

app.use(
  helmet({
    contentSecurityPolicy: false,
  }),
);

app.use(cors());
/**
 * Retain the raw bytes of JSON bodies.
 *
 * SePay signs `${timestamp}.${rawBody}`, so verification must run against exactly what
 * arrived. Re-serialising the parsed object changes whitespace and key order, which would
 * make every signature check fail. Only the webhook route reads this field.
 */
app.use(
  express.json({
    limit: "2mb",
    verify: (request, _response, buffer) => {
      (request as Request & { rawBody?: Buffer }).rawBody = buffer;
    },
  }),
);
app.use(express.urlencoded({ extended: true, limit: "2mb" }));

setupSwagger(app);

// Health check endpoint (exempt from Gatekeeper secret, Rate Limiting, and Throttling)
app.get("/health", livenessHandler);
app.get("/health/ready", readinessHandler);

// Master Ingress Pipeline:
// L1 Ingress: Gatekeeper (Header sanitization, internal secret validation, IP normalization)
app.use(gatekeeperMiddleware);

// Operational metrics are protected separately and never trigger partner API calls.
app.get(
  "/internal/health/dependencies",
  internalHealthGuard,
  dependencyHealthHandler,
);

// L2 Ingress: Tiered Rate Limiting (Hard drop 429 via Redis Store)
app.use(globalLimiter);

// L3 Ingress: Concurrency Throttling (Bounded queue, 503 backpressure, bypass for VNPAY callback)
app.use(throttlingMiddleware);

app.use("/api/auth", authRouter);
app.use("/api/movies", movieRouter);
app.use("/api/cinemas", cinemaRouter);
app.use("/api/cinema", cinemaRouter);
app.use("/api/rooms", roomRouter);
app.use("/api/seats", seatRouter);
app.use("/api/showtimes", showtimeRouter);
app.use("/api/bookings", bookingRouter);
app.use("/api/payments", paymentRouter);
app.use("/api/admin", adminRouter);

// Fallback: 404 for unmatched routes
app.use(notFoundHandler);

// Centralized Global Error Handler
app.use(errorHandler);

export default app;
