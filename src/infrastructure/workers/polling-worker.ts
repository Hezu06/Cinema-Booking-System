import { performance } from "node:perf_hooks";
import { describeWorkerError } from "./worker-error.js";

const ERROR_LOG_INTERVAL_MS = 60_000;
const MAX_TRACKED_ERRORS = 64;

export abstract class PollingWorker {
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<unknown> | null = null;
  private readonly failures = new Map<string, { loggedAt: number; suppressed: number }>();

  constructor(
    private readonly intervalMs = 30_000,
    private readonly sweepOperation = "run sweep",
  ) {}

  abstract runOnce(): Promise<unknown>;

  start(): void {
    if (this.timer) return;
    this.tick();
    this.timer = setInterval(() => this.tick(), this.intervalMs);
    this.timer.unref();
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await this.running;
  }

  protected reportFailure(
    error: unknown,
    operation: string,
    options: { external?: boolean; safeMessage?: string; phase?: "sweep" | "item" } = {},
  ): void {
    const diagnostic = describeWorkerError(error, options.external ?? false);
    const entry = {
      worker: this.constructor.name,
      phase: options.phase ?? "item",
      operation,
      ...diagnostic,
      message: options.safeMessage ?? diagnostic.message,
    };
    const key = JSON.stringify(entry);
    const now = performance.now();
    const previous = this.failures.get(key);
    if (previous && now - previous.loggedAt < ERROR_LOG_INTERVAL_MS) {
      previous.suppressed++;
      return;
    }
    if (previous) this.failures.delete(key);
    if (this.failures.size >= MAX_TRACKED_ERRORS) {
      const oldest = this.failures.keys().next().value;
      if (oldest !== undefined) this.failures.delete(oldest);
    }
    this.failures.set(key, { loggedAt: now, suppressed: 0 });
    console.error(JSON.stringify({
      event: "worker_failure",
      ...entry,
      suppressedSinceLastLog: previous?.suppressed ?? 0,
    }));
  }

  private tick(): void {
    if (this.running) return;
    this.running = Promise.resolve()
      .then(() => this.runOnce())
      .catch((error: unknown) => {
        this.reportFailure(error, this.sweepOperation, { phase: "sweep" });
      })
      .finally(() => {
        this.running = null;
      });
  }
}
