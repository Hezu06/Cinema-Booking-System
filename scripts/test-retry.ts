/**
 * Unit test for `executeWithRetry` — bounded retry with exponential backoff and full jitter.
 *
 * Why this is a unit test, unlike the other tests in this folder
 * -------------------------------------------------------------
 * This module is pure: it takes an operation, a policy and two injectable seams (`random`,
 * `sleep`), and touches no network, database or clock of its own beyond `Date.now()` for the
 * deadline. There is no lock, no unique constraint and no provider to talk to, so the test can
 * be exact — it controls jitter and records the sleeps that would have happened, instead of
 * measuring wall-clock time and hoping.
 *
 * How it is measured
 * ------------------
 * `random` is pinned so delays are `floor(random * (cap + 1))` with a known value, and `sleep`
 * records the requested delay and returns instantly. That makes the whole schedule assertable
 * without waiting: a test that sleeps for real would either be slow or flaky.
 *
 * What is proven
 * --------------
 *  1. Backoff grows exponentially and is capped by `maxDelayMs`.
 *  2. Full jitter spans 0..cap inclusive and never exceeds the cap.
 *  3. No backoff after the final attempt; `sleep` is called exactly `attempts - 1` times.
 *  4. `shouldRetry` returning false stops immediately without sleeping.
 *  5. `maxAttempts` is clamped to at least 1 and floored, including non-finite input — the
 *     function must always call the operation and must never resolve `undefined`.
 *  6. The total deadline stops the loop, and a delay that would cross it is not slept.
 *  7. `remainingMs` shrinks across attempts and is never below 1, because callers pass it
 *     straight to a request timeout (`Math.min(timeout, remainingMs)`).
 *  8. An exception from the operation propagates — retry is for *results* the policy chose to
 *     retry, not a blanket swallow of programmer errors.
 *  9. The result of the last attempt is returned unchanged.
 *
 * Run: npm run test:retry
 */
import assert from "node:assert/strict";
import { executeWithRetry } from "../src/data-access/resilience/retry.js";

// ---------------------------------------------------------------------------
// Reporting
// ---------------------------------------------------------------------------

const checks: Array<{ label: string; ok: boolean; detail: string }> = [];
function check(label: string, ok: boolean, detail: string): void {
  checks.push({ label, ok, detail });
  console.log(`  ${ok ? "✓" : "✗"} ${label.padEnd(58)} ${detail}`);
}

/** Equality that reports both sides, so a failure is diagnosable from the output alone. */
function same<T>(actual: T, expected: T): boolean {
  return JSON.stringify(actual) === JSON.stringify(expected);
}

interface Harness {
  calls: number;
  attempts: number[];
  remaining: number[];
  sleeps: number[];
}

/**
 * Runs the retry with recording seams.
 *
 * `random` defaults to "top of the range" (0.999999) so each delay equals its cap, which makes
 * the exponential progression directly observable.
 */
async function run<TResult>(config: {
  maxAttempts: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  totalDeadlineMs?: number;
  shouldRetry?: (result: TResult) => boolean;
  resultFor?: (attempt: number) => TResult;
  random?: number | (() => number);
  /** Optional real delay per attempt, to exercise the deadline against a slow operation. */
  operationDelayMs?: number;
}): Promise<{ harness: Harness; result: TResult | undefined }> {
  const harness: Harness = { calls: 0, attempts: [], remaining: [], sleeps: [] };
  const randomValue = config.random ?? 0.999999;
  const random = typeof randomValue === "function" ? randomValue : () => randomValue;

  const result = await executeWithRetry<TResult>(
    async ({ attempt, remainingMs }) => {
      harness.calls += 1;
      harness.attempts.push(attempt);
      harness.remaining.push(remainingMs);
      if (config.operationDelayMs) {
        await new Promise((resolve) => setTimeout(resolve, config.operationDelayMs));
      }
      return config.resultFor ? config.resultFor(attempt) : ("retryable" as unknown as TResult);
    },
    {
      maxAttempts: config.maxAttempts,
      baseDelayMs: config.baseDelayMs ?? 100,
      maxDelayMs: config.maxDelayMs ?? 1_000,
      totalDeadlineMs: config.totalDeadlineMs ?? 10_000,
      shouldRetry: config.shouldRetry ?? (() => true),
      random,
      sleep: async (delayMs: number) => {
        harness.sleeps.push(delayMs);
      },
    },
  );

  return { harness, result };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  console.log("==================================================================");
  console.log("🔁 executeWithRetry — backoff, jitter, deadline, attempt budget");
  console.log("==================================================================");

  // ---- 1: exponential growth, capped ------------------------------------
  console.log("\n[1/9] Backoff tăng theo cấp số nhân và bị chặn bởi maxDelayMs");
  {
    const { harness } = await run({ maxAttempts: 6, baseDelayMs: 100, maxDelayMs: 1_000 });
    check(
      "delay = base × 2^(n-1), chặn ở maxDelay",
      same(harness.sleeps, [100, 200, 400, 800, 1_000]),
      JSON.stringify(harness.sleeps),
    );
    check(
      "không bao giờ vượt maxDelayMs",
      harness.sleeps.every((delay) => delay <= 1_000),
      `max=${Math.max(...harness.sleeps)}`,
    );
  }

  // ---- 2: full jitter covers the whole range ----------------------------
  console.log("\n[2/9] Full jitter: delay nằm trong 0..cap (bao gồm hai biên)");
  {
    const none = await run({ maxAttempts: 4, random: 0, baseDelayMs: 100 });
    check(
      "random=0 → mọi delay bằng 0 (không sleep vì delay=0)",
      none.harness.sleeps.length === 0 && none.harness.calls === 4,
      `${none.harness.calls} lần gọi · ${none.harness.sleeps.length} lần sleep`,
    );

    const top = await run({ maxAttempts: 3, random: 0.999999, baseDelayMs: 100 });
    check(
      "random≈1 → delay = cap (100, 200)",
      same(top.harness.sleeps, [100, 200]),
      JSON.stringify(top.harness.sleeps),
    );

    const mid = await run({ maxAttempts: 3, random: 0.5, baseDelayMs: 100 });
    check(
      "random=0.5 → floor(0.5 × (cap+1)) = 50, 100",
      same(mid.harness.sleeps, [50, 100]),
      JSON.stringify(mid.harness.sleeps),
    );
  }

  // ---- 3: no sleep after the last attempt ------------------------------
  console.log("\n[3/9] Không backoff sau lần thử cuối");
  {
    const { harness, result } = await run({ maxAttempts: 4 });
    check(
      "sleep được gọi đúng attempts-1 lần",
      harness.calls === 4 && harness.sleeps.length === 3,
      `${harness.calls} lần gọi · ${harness.sleeps.length} lần sleep`,
    );
    check(
      "đáp án của lần cuối được trả về nguyên vẹn",
      result === "retryable",
      JSON.stringify(result),
    );
  }

  // ---- 4: shouldRetry=false stops without sleeping ---------------------
  console.log("\n[4/9] shouldRetry=false dừng ngay, không sleep");
  {
    const { harness, result } = await run({
      maxAttempts: 5,
      baseDelayMs: 500,
      shouldRetry: () => false,
      resultFor: () => "definitive" as const,
    });
    check(
      "chỉ gọi operation một lần",
      harness.calls === 1,
      `${harness.calls} lần gọi`,
    );
    check(
      "không sleep lần nào",
      harness.sleeps.length === 0,
      JSON.stringify(harness.sleeps),
    );
    check(
      "kết quả dừng được trả về, không bị thay bằng lần thử khác",
      result === "definitive",
      JSON.stringify(result),
    );
  }

  // ---- 5: attempt budget is clamped and always calls -------------------
  console.log("\n[5/9] maxAttempts luôn được kẹp và operation luôn được gọi");
  {
    const zero = await run({ maxAttempts: 0 });
    check(
      "maxAttempts=0 → kẹp thành 1 lần gọi",
      zero.harness.calls === 1,
      `${zero.harness.calls} lần gọi`,
    );

    const negative = await run({ maxAttempts: -5 });
    check(
      "maxAttempts âm → kẹp thành 1 lần gọi",
      negative.harness.calls === 1,
      `${negative.harness.calls} lần gọi`,
    );

    const fractional = await run({ maxAttempts: 2.7 });
    check(
      "maxAttempts=2.7 → làm tròn xuống 2",
      fractional.harness.calls === 2,
      `${fractional.harness.calls} lần gọi`,
    );

    /**
     * Non-finite input used to skip the loop entirely and resolve `undefined`, which the
     * signature (`Promise<TResult>`) forbids — the caller would have got `undefined` where it
     * expected a result. Unreachable from the gateways (both sanitise their config with
     * `positiveNumber`), but a trap for any future caller, and the test is what found it.
     */
    const nan = await run({ maxAttempts: Number.NaN });
    check(
      "maxAttempts=NaN vẫn gọi operation và không trả undefined",
      nan.harness.calls === 1 && nan.result !== undefined,
      `${nan.harness.calls} lần gọi · result=${JSON.stringify(nan.result)}`,
    );
  }

  // ---- 6: the deadline stops the loop ---------------------------------
  console.log("\n[6/9] Deadline tổng dừng vòng lặp");
  {
    // A slow operation: each attempt takes 80 ms against a 200 ms budget.
    const startedAt = Date.now();
    const { harness } = await run({
      maxAttempts: 10,
      totalDeadlineMs: 200,
      baseDelayMs: 1,
      maxDelayMs: 1,
      random: 0,
      operationDelayMs: 80,
    });
    const elapsed = Date.now() - startedAt;
    check(
      "dừng trước khi vượt maxAttempts khi hết deadline",
      harness.calls < 10 && harness.calls >= 2,
      `${harness.calls}/10 lần trong ${elapsed}ms (ngân sách 200ms)`,
    );
    check(
      "không chạy quá lâu so với deadline",
      elapsed < 400,
      `${elapsed}ms`,
    );

    /**
     * A delay that would cross the deadline must not be slept at all.
     *
     * The numbers are chosen so the answer does not depend on timer granularity: the first
     * delay (50 ms) already exceeds the whole budget (20 ms), so `elapsed + delay >= deadline`
     * is true immediately and the loop returns after a single attempt. An earlier version used
     * a 10 ms delay against a 15 ms budget, which flaked because Windows timer granularity is
     * ~15 ms — the second attempt was sometimes skipped by elapsed time rather than by the
     * delay check, so the assertion was measuring the host clock, not the policy.
     */
    const crossing = await run({
      maxAttempts: 5,
      baseDelayMs: 50,
      maxDelayMs: 50,
      totalDeadlineMs: 20,
      random: 0.999999,
    });
    check(
      "delay vượt deadline thì không sleep mà trả kết quả luôn",
      crossing.harness.calls === 1 && crossing.harness.sleeps.length === 0,
      `${crossing.harness.calls} lần gọi · sleeps=${JSON.stringify(crossing.harness.sleeps)}`,
    );
  }

  // ---- 7: remainingMs --------------------------------------------------
  console.log("\n[7/9] remainingMs giảm dần và không bao giờ dưới 1");
  {
    const { harness } = await run({
      maxAttempts: 4,
      totalDeadlineMs: 10_000,
      baseDelayMs: 20,
      maxDelayMs: 20,
      random: 0.999999,
      operationDelayMs: 20,
    });
    const decreasing = harness.remaining.every(
      (value, index) => index === 0 || value <= harness.remaining[index - 1]!,
    );
    check(
      "remainingMs không tăng giữa các lần thử",
      decreasing,
      JSON.stringify(harness.remaining),
    );

    /**
     * Callers do `Math.min(timeoutMs, remainingMs)` and hand the result to a request timeout,
     * so a zero or negative value would produce an instantly-aborted request.
     */
    const tiny = await run({ maxAttempts: 3, totalDeadlineMs: 1, baseDelayMs: 1, maxDelayMs: 1, random: 0 });
    check(
      "deadline=1ms → remainingMs vẫn ≥ 1 cho mọi lần thử",
      tiny.harness.remaining.every((value) => value >= 1),
      JSON.stringify(tiny.harness.remaining),
    );
  }

  // ---- 8: exceptions propagate ----------------------------------------
  console.log("\n[8/9] Exception từ operation được ném ra, không bị nuốt");
  {
    let caught = "";
    let calls = 0;
    try {
      await executeWithRetry(
        async () => {
          calls += 1;
          throw new Error("boom");
        },
        {
          maxAttempts: 3,
          baseDelayMs: 1,
          maxDelayMs: 1,
          totalDeadlineMs: 1_000,
          shouldRetry: () => true,
          random: () => 0,
          sleep: async () => {},
        },
      );
    } catch (error) {
      caught = error instanceof Error ? error.message : String(error);
    }
    check(
      "lỗi lập trình không bị retry âm thầm",
      caught === "boom" && calls === 1,
      `thrown="${caught}" sau ${calls} lần gọi`,
    );
  }

  // ---- 9: retry only while the policy says so -------------------------
  console.log("\n[9/9] Chỉ thử lại khi policy đồng ý, và dừng ở kết quả cuối");
  {
    // Succeeds on the third attempt: the policy must have been consulted each time.
    const seen: string[] = [];
    const { harness, result } = await run({
      maxAttempts: 5,
      baseDelayMs: 1,
      maxDelayMs: 1,
      random: 0,
      shouldRetry: (value: string) => {
        seen.push(value);
        return value === "retryable";
      },
      resultFor: (attempt) => (attempt < 3 ? "retryable" : "ok"),
    });
    check(
      "dừng ngay khi kết quả không còn retryable",
      harness.calls === 3 && result === "ok",
      `${harness.calls} lần gọi · result=${JSON.stringify(result)}`,
    );
    check(
      "policy được hỏi sau mỗi lần thử",
      same(seen, ["retryable", "retryable", "ok"]),
      JSON.stringify(seen),
    );
  }

  const failed = checks.filter((item) => !item.ok);
  console.log("\n==================================================================");
  console.log(`🏁 KẾT QUẢ: ${checks.length - failed.length}/${checks.length} kiểm tra đạt`);
  if (failed.length > 0) {
    for (const item of failed) console.log(`   ✗ ${item.label} — ${item.detail}`);
    console.log("==================================================================");
    throw new Error(`${failed.length} kiểm tra thất bại`);
  }
  console.log("==================================================================");
}

main()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error("\n❌ Test thất bại:", error instanceof Error ? error.message : error);
    process.exit(1);
  });
