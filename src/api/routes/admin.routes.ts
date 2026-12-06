import { Router } from "express";
import { hostname } from "node:os";
import { container } from "../../config/container.js";
import { authMiddleware } from "../middlewares/auth.middleware.js";
import { requireAdmin } from "../middlewares/role.middleware.js";
import type { CircuitBreakerMetrics } from "../../data-access/resilience/circuit-breaker.js";

/**
 * Reads circuit metrics off a gateway without assuming every gateway has one.
 *
 * The gateways keep their breaker as a plain field, so this is the one place that knows the
 * shape. Returning null (rather than throwing) means a gateway that has no breaker — TMDB,
 * which uses a different resilience path — simply does not appear instead of breaking the
 * whole report.
 */
function metricsOf(gateway: unknown): CircuitBreakerMetrics | null {
  const observable = gateway as {
    breaker?: { getMetrics?: () => CircuitBreakerMetrics };
  };
  return observable.breaker?.getMetrics?.() ?? null;
}

const adminRouter = Router();

/**
 * Runtime state of the outbound dependencies.
 *
 * Answers the question that is otherwise unanswerable from a deployed instance: is a
 * provider failing right now, or is it just this request? Each entry reports the breaker's
 * state and counters, which is what turns "payments feel broken" into "SepayApiGateway is
 * OPEN, 12 rejections".
 *
 * Admin-only. It exposes operational detail (failure counts, timings, instance identity)
 * that is useful to an operator and noise to anyone else.
 */
adminRouter.get("/operations", authMiddleware, requireAdmin, (_request, response) => {
  response.status(200).json({
    success: true,
    message: "Dependency health",
    data: {
      generatedAt: new Date().toISOString(),
      instance: hostname(),
      dependencies: [
        /**
         * The breaker's own `name` is kept as `circuit` rather than overwritten, so the label
         * here stays a stable route identifier and the circuit keeps the identity it logs
         * under. Operators match the two when reading logs.
         */
        { route: "vnpay", circuit: metricsOf(container.vnpayGateway) },
        { route: "sepay", circuit: metricsOf(container.sepayGateway) },
        { route: "tmdb", circuit: metricsOf(container.tmdbGateway) },
        { route: "google", circuit: metricsOf(container.googleOAuthGateway) },
      ],
    },
  });
});

export default adminRouter;
