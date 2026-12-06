import assert from "node:assert/strict";
import type { NextFunction, Request, Response } from "express";
import { internalHealthGuard } from "../src/api/middlewares/internal-health.middleware.js";
import { GoogleOAuthGateway } from "../src/data-access/gateways/google-oauth.gateway.js";
import { TmdbGateway } from "../src/data-access/gateways/tmdb.gateway.js";
import { CircuitBreaker, CircuitState } from "../src/data-access/resilience/circuit-breaker.js";
import { HealthService } from "../src/infrastructure/health/health.service.js";

const delay = (milliseconds: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, milliseconds));

async function testReadinessAndStoredDependencyStatus() {
  const healthy = new HealthService({
    probes: [
      { name: "database", required: true, enabled: true, check: async () => 1 },
      { name: "redis", required: false, enabled: false, check: async () => "PONG" },
    ],
    timeoutMs: 50,
  });
  const ready = await healthy.checkReadiness();
  assert.equal(ready.status, "READY");
  assert.equal(ready.components.redis?.state, "DISABLED");

  const failing = new HealthService({
    probes: [{
      name: "database",
      required: true,
      enabled: true,
      check: async () => { throw new Error("database unavailable"); },
    }],
    timeoutMs: 50,
  });
  assert.equal((await failing.checkReadiness()).status, "NOT_READY");

  const breaker = new CircuitBreaker<[], string>({ name: "test-provider" });
  breaker.forceOpen();
  const dependencyStatus = healthy.getDependencyStatus({ provider: breaker });
  assert.equal(dependencyStatus.status, "DEGRADED");
  const provider = dependencyStatus.gateways.provider;
  assert.ok(provider && "state" in provider);
  assert.equal(provider.state, CircuitState.OPEN);
}

function testDependencyEndpointGuard() {
  const originalToken = process.env.HEALTH_DETAILS_TOKEN;
  const originalGatekeeperSecret = process.env.GATEKEEPER_SECRET;
  const invoke = (headers: Record<string, string>) => {
    let statusCode = 200;
    let nextCalled = false;
    const request = {
      header: (name: string) => headers[name.toLowerCase()],
    } as Request;
    const response = {
      status(code: number) {
        statusCode = code;
        return this;
      },
      json() {
        return this;
      },
    } as unknown as Response;
    const next = (() => { nextCalled = true; }) as NextFunction;
    internalHealthGuard(request, response, next);
    return { statusCode, nextCalled };
  };

  try {
    delete process.env.GATEKEEPER_SECRET;
    delete process.env.HEALTH_DETAILS_TOKEN;
    assert.equal(invoke({}).statusCode, 503);

    process.env.HEALTH_DETAILS_TOKEN = "health-test-token";
    assert.equal(invoke({ "x-health-token": "wrong" }).statusCode, 403);
    assert.equal(
      invoke({ authorization: "Bearer health-test-token" }).nextCalled,
      true,
    );
  } finally {
    if (originalToken === undefined) delete process.env.HEALTH_DETAILS_TOKEN;
    else process.env.HEALTH_DETAILS_TOKEN = originalToken;
    if (originalGatekeeperSecret === undefined) delete process.env.GATEKEEPER_SECRET;
    else process.env.GATEKEEPER_SECRET = originalGatekeeperSecret;
  }
}

async function testHalfOpenProbeLimit() {
  const breaker = new CircuitBreaker<[], string>({
    name: "half-open-probe-test",
    resetTimeoutMs: 15,
    timeoutMs: 500,
    halfOpenMaxCalls: 1,
  });
  breaker.forceOpen();
  await delay(25);
  assert.equal(breaker.getState(), CircuitState.HALF_OPEN);

  let releaseProbe!: () => void;
  const probeReleased = new Promise<void>((resolve) => { releaseProbe = resolve; });
  let providerCalls = 0;
  const operation = async () => {
    providerCalls++;
    await probeReleased;
    return "ok";
  };

  const admitted = breaker.execute(operation);
  await delay(0);
  const rejected = await Promise.allSettled([
    breaker.execute(operation),
    breaker.execute(operation),
    breaker.execute(operation),
  ]);
  assert.equal(providerCalls, 1, "only one HALF_OPEN probe may reach the provider");
  assert.equal(rejected.filter((result) => result.status === "rejected").length, 3);
  assert.equal(breaker.getMetrics().halfOpenCallsInFlight, 1);

  releaseProbe();
  assert.equal(await admitted, "ok");
  assert.equal(breaker.getState(), CircuitState.CLOSED);
  assert.equal(breaker.getMetrics().halfOpenCallsInFlight, 0);
}

async function testExternalFetchesAreAborted() {
  const originalFetch = globalThis.fetch;
  const originalGoogleUrl = process.env.GOOGLE_OAUTH_URL;
  const originalTmdbUrl = process.env.TMDB_API_URL;
  const originalTmdbKey = process.env.TMDB_API_KEY;
  let abortedRequests = 0;

  globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
    const signal = init?.signal;
    assert.ok(signal, "external fetch must receive an AbortSignal");
    return new Promise<Response>((_resolve, reject) => {
      const rejectAsAborted = () => {
        abortedRequests++;
        const error = new Error("request aborted");
        error.name = "AbortError";
        reject(error);
      };
      if (signal.aborted) rejectAsAborted();
      else signal.addEventListener("abort", rejectAsAborted, { once: true });
    });
  }) as typeof fetch;

  process.env.GOOGLE_OAUTH_URL = "https://google.invalid/tokeninfo";
  process.env.TMDB_API_URL = "https://tmdb.invalid/now-playing";
  process.env.TMDB_API_KEY = "test-key";

  try {
    const google = new GoogleOAuthGateway({ timeoutMs: 25, volumeThreshold: 10 });
    await assert.rejects(() => google.verifyIdToken("header.payload.signature"));

    const tmdb = new TmdbGateway({ timeoutMs: 25, volumeThreshold: 10 });
    const fallback = await tmdb.getNowPlayingMovies();
    assert.ok(fallback.length > 0);

    await delay(10);
    assert.equal(abortedRequests, 2, "Google and TMDB requests must both be aborted");
  } finally {
    globalThis.fetch = originalFetch;
    if (originalGoogleUrl === undefined) delete process.env.GOOGLE_OAUTH_URL;
    else process.env.GOOGLE_OAUTH_URL = originalGoogleUrl;
    if (originalTmdbUrl === undefined) delete process.env.TMDB_API_URL;
    else process.env.TMDB_API_URL = originalTmdbUrl;
    if (originalTmdbKey === undefined) delete process.env.TMDB_API_KEY;
    else process.env.TMDB_API_KEY = originalTmdbKey;
  }
}

async function main() {
  await testReadinessAndStoredDependencyStatus();
  testDependencyEndpointGuard();
  await testHalfOpenProbeLimit();
  await testExternalFetchesAreAborted();
  console.log("Health, HALF_OPEN limiting, and external request abort tests passed.");
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
