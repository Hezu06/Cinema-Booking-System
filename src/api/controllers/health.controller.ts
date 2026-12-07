import type { Request, Response } from "express";
import { container } from "../../config/container.js";
import { prisma } from "../../data-access/prisma/client.js";
import type { CircuitBreakerMetrics } from "../../data-access/resilience/circuit-breaker.js";
import { getRedisClient } from "../../infrastructure/cache/redis.client.js";
import { HealthService } from "../../infrastructure/health/health.service.js";

interface BreakerOwner {
  breaker?: { getMetrics(): CircuitBreakerMetrics };
}

type BreakerMetricsSource = { getMetrics(): CircuitBreakerMetrics };

function breakerFrom(value: unknown): BreakerMetricsSource | null {
  if (!value || typeof value !== "object") return null;
  const breaker = (value as BreakerOwner).breaker;
  if (!breaker || typeof breaker.getMetrics !== "function") return null;
  return breaker;
}

const redisConfigured = Boolean(process.env.REDIS_URL?.trim());

export const healthService = new HealthService({
  probes: [
    {
      name: "database",
      required: true,
      enabled: true,
      check: () => prisma.$queryRaw`SELECT 1`,
    },
    {
      name: "redis",
      required: redisConfigured,
      enabled: redisConfigured,
      check: async () => {
        const client = getRedisClient();
        if (!client) throw new Error("Redis client is unavailable");
        if (client.status !== "ready") {
          throw new Error(`Redis client is ${client.status}`);
        }
        const response = await client.ping();
        if (response !== "PONG") throw new Error("Redis PING did not return PONG");
      },
    },
  ],
});

export function livenessHandler(_request: Request, response: Response) {
  return response.status(200).json({
    success: true,
    status: "ALIVE",
    message: "Cinema Booking System API is running",
  });
}

export async function readinessHandler(_request: Request, response: Response) {
  const result = await healthService.checkReadiness();
  return response.status(result.status === "READY" ? 200 : 503).json({
    success: result.status === "READY",
    ...result,
  });
}

export function dependencyHealthHandler(_request: Request, response: Response) {
  const result = healthService.getDependencyStatus({
    vnpay: breakerFrom(container.vnpayGateway),
    // Both payment routes are reported even when one is switched off: the circuit state is
    // what distinguishes "disabled on purpose" from "disabled and also failing".
    sepay: breakerFrom(container.sepayGateway),
    brevo: breakerFrom(container.emailGateway),
    tmdb: breakerFrom(container.tmdbGateway),
    google: breakerFrom(container.googleOAuthGateway),
  });
  return response.status(result.status === "UNHEALTHY" ? 503 : 200).json({
    success: result.status !== "UNHEALTHY",
    ...result,
  });
}

