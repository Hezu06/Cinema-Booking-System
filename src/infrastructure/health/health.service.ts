import type { CircuitBreakerMetrics } from "../../data-access/resilience/circuit-breaker.js";

export type HealthComponentState = "UP" | "DOWN" | "DISABLED";

export interface HealthComponentResult {
  state: HealthComponentState;
  required: boolean;
  latencyMs: number;
  message?: string;
}

export interface ReadinessResult {
  status: "READY" | "NOT_READY";
  checkedAt: string;
  components: Record<string, HealthComponentResult>;
}

interface HealthProbe {
  name: string;
  required: boolean;
  enabled: boolean;
  check: () => Promise<unknown>;
}

export interface HealthServiceOptions {
  probes: HealthProbe[];
  timeoutMs?: number;
  now?: () => Date;
}

export interface DependencyStatusResult {
  status: "HEALTHY" | "DEGRADED" | "UNHEALTHY";
  checkedAt: string;
  readiness: ReadinessResult | null;
  gateways: Record<string, CircuitBreakerMetrics | { available: false }>;
}

async function withTimeout<T>(operation: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Health probe exceeded ${timeoutMs}ms`)), timeoutMs);
  });

  try {
    return await Promise.race([operation, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Executes only local infrastructure probes. External partners are represented by
 * their already-collected circuit-breaker metrics and are never called by health checks.
 */
export class HealthService {
  private readonly probes: HealthProbe[];
  private readonly timeoutMs: number;
  private readonly now: () => Date;
  private latestReadiness: ReadinessResult | null = null;

  constructor(options: HealthServiceOptions) {
    this.probes = options.probes;
    const configuredTimeout = Number(
      options.timeoutMs ?? process.env.HEALTH_PROBE_TIMEOUT_MS ?? 1500,
    );
    this.timeoutMs = Number.isFinite(configuredTimeout)
      ? Math.max(1, configuredTimeout)
      : 1500;
    this.now = options.now ?? (() => new Date());
  }

  async checkReadiness(): Promise<ReadinessResult> {
    const entries = await Promise.all(
      this.probes.map(async (probe): Promise<[string, HealthComponentResult]> => {
        if (!probe.enabled) {
          return [probe.name, { state: "DISABLED", required: probe.required, latencyMs: 0 }];
        }

        const startedAt = performance.now();
        try {
          await withTimeout(Promise.resolve().then(probe.check), this.timeoutMs);
          return [
            probe.name,
            {
              state: "UP",
              required: probe.required,
              latencyMs: Math.round((performance.now() - startedAt) * 100) / 100,
            },
          ];
        } catch {
          return [
            probe.name,
            {
              state: "DOWN",
              required: probe.required,
              latencyMs: Math.round((performance.now() - startedAt) * 100) / 100,
              // Readiness is public; never expose driver errors, hosts, or credentials.
              message: `${probe.name} probe failed`,
            },
          ];
        }
      }),
    );

    const components = Object.fromEntries(entries);
    const ready = Object.values(components).every(
      (component) => !component.required || component.state === "UP",
    );
    this.latestReadiness = {
      status: ready ? "READY" : "NOT_READY",
      checkedAt: this.now().toISOString(),
      components,
    };
    return this.latestReadiness;
  }

  getDependencyStatus(
    breakers: Record<string, { getMetrics(): CircuitBreakerMetrics } | null>,
  ): DependencyStatusResult {
    const gateways = Object.fromEntries(
      Object.entries(breakers).map(([name, breaker]) => [
        name,
        breaker ? breaker.getMetrics() : { available: false as const },
      ]),
    );
    const breakerStates = Object.values(gateways)
      .filter((gateway): gateway is CircuitBreakerMetrics => "state" in gateway)
      .map((gateway) => gateway.state);

    const status =
      this.latestReadiness?.status === "NOT_READY"
        ? "UNHEALTHY"
        : this.latestReadiness === null ||
            breakerStates.some((state) => state !== "CLOSED")
          ? "DEGRADED"
          : "HEALTHY";

    return {
      status,
      checkedAt: this.now().toISOString(),
      readiness: this.latestReadiness,
      gateways,
    };
  }
}

