// Shared lifecycle only. Correctness and work ownership live in database writes.
export abstract class PollingWorker {
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<unknown> | null = null;
  constructor(private readonly intervalMs = 30_000) {}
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
  private tick(): void {
    if (this.running) return;
    this.running = this.runOnce()
      .catch(() => {
        // Provider and database errors can contain private payloads.
        console.error(
          `[${this.constructor.name}] sweep failed, work remains durable`,
        );
      })
      .finally(() => {
        this.running = null;
      });
  }
}
