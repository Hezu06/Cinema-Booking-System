#!/usr/bin/env python3
"""
Load / CPU / RAM benchmark engine for the Cinema Booking System.

Why this file exists
--------------------
`scripts/test-load-scenarios.ts` (the repo's reference load test) measures latency and
status distribution but it does not sample process CPU/RSS, and it always spends a whole
rate-limit budget on a single client IP. This runner keeps the same measurement model
(worker loop, nearest-rank percentiles, status + errorCode distribution) and adds:

  * process CPU% and RSS sampling for a given PID, on a background thread;
  * a pool of synthetic client IPs (X-Forwarded-For) so a normal multi-client workload is
    not collapsed into one 300-request bucket;
  * an explicit, labelled 429 bucket that is never counted as success;
  * a machine-readable result file so "before" and "after" runs can be compared exactly.

Design constraints that shaped it
---------------------------------
* stdlib only (http.client) so it runs on a bare Kaggle image. `psutil` is optional and
  falls back to /proc parsing on Linux.
* Keep-alive per worker thread, so latency is request latency and not TCP setup.
* No writes to production data: the scenario file only lists read-only endpoints unless a
  scenario is explicitly marked as risky and the caller passes --allow-risky.

Usage
-----
    python benchmarks/bench_runner.py run --base-url http://127.0.0.1:3000 --pid 1234 \
        --label after --out-dir benchmarks/results

    python benchmarks/bench_runner.py compare \
        benchmarks/results/before-*.json benchmarks/results/after-*.json

Rate-limit model (read this before trusting a number)
-----------------------------------------------------
`src/api/middlewares/rate-limit.middleware.ts` allows 300 requests / 15 min per IP for
every /api/* route, keyed on the normalized client IP. The app sets `trust proxy 1`, so a
single-element `X-Forwarded-For` header becomes the rate-limit key. This runner therefore
rotates a pool of documentation-range IPs (RFC 5737) and reports, per scenario, the
largest number of requests any single IP actually received. If that number exceeds 300 the
scenario WILL show 429s and the load numbers are about the limiter, not the app.

The same headline applies to a deployed host: behind Render/Nginx the ingress proxy appends
the real client IP, so `trust proxy 1` resolves to your real egress IP and IP rotation does
not work. A remote target is therefore capped at 300 /api requests per 15 minutes.
"""

from __future__ import annotations

import argparse
import glob
import http.client
import itertools
import json
import os
import platform
import socket
import statistics
import sys
import threading
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence, Tuple

try:  # optional: used for CPU/RSS sampling when available
    import psutil  # type: ignore
except Exception:  # pragma: no cover - fallback path is exercised on minimal images
    psutil = None


# --------------------------------------------------------------------------------------
# Rate-limit constants, mirroring src/api/middlewares/rate-limit.middleware.ts
# --------------------------------------------------------------------------------------
GLOBAL_LIMIT = 300
GLOBAL_WINDOW_S = 15 * 60
AUTH_LIMIT = 5
AUTH_WINDOW_S = 60
SUCCESS_STATUSES = {200, 201, 204}

# RFC 5737 documentation ranges. Never routed on the public internet, so they cannot
# collide with real client IPs in logs or in a Redis limiter store.
IP_POOL_BASE = ("198.51.100.", "203.0.113.", "192.0.2.")


ADDRESS_SPACE = [
    f"{base}{host}" for base in IP_POOL_BASE for host in range(1, 255)
]
"""All 762 documentation-range addresses, in a stable order."""


def build_ip_pool(size: int, exclude: Optional[Sequence[str]] = None) -> List[str]:
    """
    Returns up to `size` addresses that were not in `exclude`.

    The Redis-backed limiter keeps a per-IP counter for 15 minutes. Two benchmark runs
    inside that window that reused an address would show 429s unrelated to the code under
    test, so the caller passes recently used addresses and this picks pristine ones.
    """
    banned = set(exclude or ())
    free = [address for address in ADDRESS_SPACE if address not in banned]
    return free[: max(0, int(size))]


def load_ip_ledger(path: Path, ttl_s: int = GLOBAL_WINDOW_S + 60) -> Dict[str, float]:
    """Reads the used-address ledger, dropping entries older than `ttl_s`."""
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except Exception:
        return {}
    now = time.time()
    return {
        address: float(stamp)
        for address, stamp in raw.items()
        if isinstance(stamp, (int, float)) and now - float(stamp) < ttl_s
    }


def save_ip_ledger(path: Path, ledger: Dict[str, float], used: Sequence[str]) -> None:
    now = time.time()
    for address in used:
        ledger[address] = now
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps(ledger), encoding="utf-8")
    except Exception:
        pass  # a read-only results directory must not fail the benchmark


# --------------------------------------------------------------------------------------
# CPU / RSS sampling
# --------------------------------------------------------------------------------------
@dataclass
class Sample:
    t_ms: float
    cpu_percent: float
    rss_mb: float


class ProcessSampler(threading.Thread):
    """
    Samples CPU% and RSS for `pid` (plus its children) until stopped.

    CPU is expressed as a percentage of ONE core, which is what psutil reports for a
    process. On a 4-vCPU host, 400% means every core saturated. Dividing by os.cpu_count()
    gives host utilisation, which is what the notebook plots.
    """

    def __init__(self, pid: int, interval_s: float = 0.2) -> None:
        super().__init__(daemon=True)
        self.pid = pid
        self.interval_s = interval_s
        self.samples: List[Sample] = []
        self._stop_event = threading.Event()
        self._started_at = 0.0
        self._proc = None
        self._children: List[Any] = []
        self._child_refresh_at = 0.0
        self._last_proc_ticks: Optional[Tuple[int, int]] = None
        self._last_proc_at = 0.0
        self.error: Optional[str] = None

    # -- psutil path ------------------------------------------------------------------
    def _sample_psutil(self) -> Optional[Tuple[float, float]]:
        try:
            if self._proc is None:
                self._proc = psutil.Process(self.pid)  # type: ignore[union-attr]
                self._proc.cpu_percent(None)  # prime, first call is always 0.0
            now = time.monotonic()
            # Refresh the child list occasionally; it is the expensive part.
            if now - self._child_refresh_at > 2.0:
                try:
                    self._children = self._proc.children(recursive=True)
                except Exception:
                    self._children = []
                self._child_refresh_at = now

            cpu = self._proc.cpu_percent(None)
            rss = self._proc.memory_info().rss
            for child in self._children:
                try:
                    cpu += child.cpu_percent(None)
                    rss += child.memory_info().rss
                except Exception:
                    continue
            return cpu, rss / (1024 * 1024)
        except Exception as exc:  # process gone or access denied
            self.error = f"{type(exc).__name__}: {exc}"
            return None

    # -- /proc path (Linux without psutil) --------------------------------------------
    def _sample_proc(self) -> Optional[Tuple[float, float]]:
        try:
            now = time.monotonic()
            with open(f"/proc/{self.pid}/stat", "r", encoding="utf-8") as handle:
                stat = handle.read()
            # The comm field can contain spaces/parens; split after the last ')'.
            fields = stat[stat.rfind(")") + 2 :].split()
            utime, stime = int(fields[11]), int(fields[12])
            ticks = utime + stime
            hz = os.sysconf("SC_CLK_TCK") if hasattr(os, "sysconf") else 100
            cpu_percent = 0.0
            if self._last_proc_ticks is not None and now > self._last_proc_at:
                delta = ticks - self._last_proc_ticks[0] - self._last_proc_ticks[1] * 0
                cpu_percent = (delta / hz) / (now - self._last_proc_at) * 100.0
            self._last_proc_ticks = (utime + stime, 0)
            self._last_proc_at = now
            rss_kb = 0
            with open(f"/proc/{self.pid}/status", "r", encoding="utf-8") as handle:
                for line in handle:
                    if line.startswith("VmRSS:"):
                        rss_kb = int(line.split()[1])
                        break
            return cpu_percent, rss_kb / 1024.0
        except Exception as exc:
            self.error = f"{type(exc).__name__}: {exc}"
            return None

    def sample_now(self, force: bool = False) -> Optional[Sample]:
        value = None
        if psutil is not None:
            value = self._sample_psutil()
        if value is None and platform.system() == "Linux":
            value = self._sample_proc()
        if value is None:
            return None
        return Sample(
            t_ms=(time.monotonic() - self._started_at) * 1000.0,
            cpu_percent=round(value[0], 2),
            rss_mb=round(value[1], 2),
        )

    def run(self) -> None:
        self._started_at = time.monotonic()
        self.sample_now(force=True)  # prime counters before the load starts
        while not self._stop_event.is_set():
            sample = self.sample_now()
            if sample is not None:
                self.samples.append(sample)
            self._stop_event.wait(self.interval_s)

    def stop(self) -> List[Sample]:
        self._stop_event.set()
        self.join(timeout=max(2.0, self.interval_s * 4))
        return self.samples

    def mark(self) -> float:
        return (time.monotonic() - self._started_at) * 1000.0


# --------------------------------------------------------------------------------------
# HTTP client
# --------------------------------------------------------------------------------------
class KeepAliveClient:
    """One persistent HTTP connection per worker thread, reconnected on failure."""

    def __init__(self, host: str, port: int, timeout_s: float, use_tls: bool) -> None:
        self.host = host
        self.port = port
        self.timeout_s = timeout_s
        self.use_tls = use_tls
        self._conn: Optional[http.client.HTTPConnection] = None

    def _connect(self) -> http.client.HTTPConnection:
        if self.use_tls:
            return http.client.HTTPSConnection(
                self.host, self.port, timeout=self.timeout_s
            )
        return http.client.HTTPConnection(self.host, self.port, timeout=self.timeout_s)

    def close(self) -> None:
        if self._conn is not None:
            try:
                self._conn.close()
            except Exception:
                pass
            self._conn = None

    def request(
        self,
        method: str,
        path: str,
        headers: Dict[str, str],
        body: Optional[bytes],
        keep_body: bool,
    ) -> Tuple[Optional[int], float, Optional[str], Optional[str], int]:
        """
        Returns (status, latency_ms, errorCode, transportError, bodyBytes).

        status is None when the request never produced a response.
        """
        started = time.perf_counter()
        try:
            if self._conn is None:
                self._conn = self._connect()
            self._conn.request(method, path, body=body, headers=headers)
            response = self._conn.getresponse()
            raw = response.read()
            latency_ms = (time.perf_counter() - started) * 1000.0
            error_code = None
            content_type = response.getheader("Content-Type", "") or ""
            if keep_body and "json" in content_type.lower() and raw:
                try:
                    payload = json.loads(raw[:65536])
                    if isinstance(payload, dict):
                        candidate = payload.get("errorCode")
                        if isinstance(candidate, str):
                            error_code = candidate
                except Exception:
                    pass
            # A 4xx/5xx body is read; the connection may be closed by the server.
            if response.getheader("Connection", "").lower() == "close":
                self.close()
            return response.status, latency_ms, error_code, None, len(raw)
        except Exception as exc:
            latency_ms = (time.perf_counter() - started) * 1000.0
            self.close()  # a broken connection must not be reused
            return None, latency_ms, None, f"{type(exc).__name__}: {exc}", 0


# --------------------------------------------------------------------------------------
# Scenario execution
# --------------------------------------------------------------------------------------
@dataclass
class RequestOutcome:
    status: Optional[int]
    latency_ms: float
    error_code: Optional[str]
    transport_error: Optional[str]
    client_ip: str


@dataclass
class ScenarioResult:
    id: str
    name: str
    method: str
    paths: List[str]
    concurrency: int
    total: int = 0
    elapsed_ms: float = 0.0
    rps: float = 0.0
    p50: float = 0.0
    p95: float = 0.0
    p99: float = 0.0
    max: float = 0.0
    mean: float = 0.0
    status_counts: Dict[str, int] = field(default_factory=dict)
    error_codes: Dict[str, int] = field(default_factory=dict)
    transport_failures: int = 0
    transport_errors: List[str] = field(default_factory=list)
    request_budget: Optional[int] = None
    budget_exhausted: bool = False
    success: int = 0
    expected: int = 0
    rate_limited: int = 0
    server_errors: int = 0
    max_requests_per_ip: int = 0
    client_ips_used: int = 0
    rate_limited_route: bool = True
    expected_statuses: List[int] = field(default_factory=list)
    started_ms: float = 0.0  # offset inside the sampling timeline
    ended_ms: float = 0.0

    def as_dict(self) -> Dict[str, Any]:
        return {
            "id": self.id,
            "name": self.name,
            "method": self.method,
            "paths": self.paths,
            "concurrency": self.concurrency,
            "total": self.total,
            "elapsedMs": round(self.elapsed_ms, 1),
            "rps": round(self.rps, 2),
            "p50": round(self.p50, 1),
            "p95": round(self.p95, 1),
            "p99": round(self.p99, 1),
            "max": round(self.max, 1),
            "mean": round(self.mean, 1),
            "statusCounts": self.status_counts,
            "errorCodes": self.error_codes,
            "transportFailures": self.transport_failures,
            "requestBudget": self.request_budget,
            "budgetExhausted": self.budget_exhausted,
            "transportErrors": self.transport_errors[:5],
            "success": self.success,
            "expected": self.expected,
            "rateLimited": self.rate_limited,
            "serverErrors": self.server_errors,
            "maxRequestsPerClientIp": self.max_requests_per_ip,
            "clientIpsUsed": self.client_ips_used,
            "rateLimitedRoute": self.rate_limited_route,
            "expectedStatuses": self.expected_statuses,
            "startedMs": round(self.started_ms, 1),
            "endedMs": round(self.ended_ms, 1),
        }


def nearest_rank(sorted_values: Sequence[float], pct: float) -> float:
    """Nearest-rank percentile, matching scripts/test-load-scenarios.ts."""
    if not sorted_values:
        return 0.0
    index = min(
        len(sorted_values) - 1,
        max(0, -(-int(pct * len(sorted_values) / 100)) - 1),  # ceil(n*p/100) - 1
    )
    return float(sorted_values[index])


def parse_target(base_url: str) -> Tuple[str, int, bool]:
    url = base_url.rstrip("/")
    if url.startswith("https://"):
        rest, use_tls = url[len("https://") :], True
    elif url.startswith("http://"):
        rest, use_tls = url[len("http://") :], False
    else:
        rest, use_tls = url, False
        url = "http://" + url

    slash = rest.find("/")
    if slash != -1:
        rest = rest[:slash]
    if ":" in rest:
        host, port_text = rest.rsplit(":", 1)
        port = int(port_text)
    else:
        host, port = rest, (443 if use_tls else 80)
    return host, port, use_tls


def run_scenario(
    scenario: Dict[str, Any],
    defaults: Dict[str, Any],
    base_url: str,
    sampler: ProcessSampler,
    scenario_ips: List[str],
    control_ip: str,
    allow_risky: bool,
    out: List[str],
) -> Optional[ScenarioResult]:
    scenario_id = scenario["id"]
    if scenario.get("enabled", True) is False:
        out.append(f"  - {scenario_id}: skipped (disabled in scenarios.json)")
        return None

    risk = scenario.get("risk")
    if risk and not allow_risky and not _is_local(base_url):
        out.append(
            f"  - {scenario_id}: skipped (risk={risk}, non-local target; pass --allow-risky)"
        )
        return None

    paths: List[str] = (
        [scenario["path"]] if "path" in scenario else list(scenario["paths"])
    )
    method = str(scenario.get("method", "GET")).upper()
    concurrency = int(scenario.get("concurrency", defaults.get("concurrency", 16)))
    timeout_s = float(scenario.get("timeoutMs", defaults.get("timeoutMs", 20000))) / 1000.0
    rotate_ip = bool(scenario.get("rotateClientIp", defaults.get("rotateClientIp", True)))
    duration_s = scenario.get("durationSeconds")
    request_count = scenario.get("requests")
    warmup_requests = int(scenario.get("warmupRequests", defaults.get("warmupRequests", 0)))

    raw_body = scenario.get("body")
    body_bytes = json.dumps(raw_body).encode("utf-8") if raw_body is not None else None

    host, port, use_tls = parse_target(base_url)
    ip_counter = itertools.count()
    # scenario_ips is a disjoint slice of the pool reserved for this scenario by
    # run_suite. Disjointness is what keeps a burst (e.g. limiter_check) from leaving
    # 429-triggering counters on addresses the next scenario will use.
    ip_pool = scenario_ips or ["198.51.100.250"]
    # emulateClientIp lets the limiter-check scenario deliberately reuse one address;
    # otherwise every measured request rotates through the slice.
    fixed_ip = str(scenario.get("emulateClientIp") or "") or (ip_pool[0] if not rotate_ip else "")
    rate_limited_route = bool(scenario.get("rateLimited", True))
    measured_ips = set(ip_pool)
    limiter_detected: Optional[bool] = None
    if scenario.get("probeFreshClientIp"):
        # A "spend one IP's whole budget" scenario only measures the limiter if that IP
        # starts with a full budget. Search for a clean one and record what we found.
        picked, limiter_detected, remaining = probe_limiter(
            base_url,
            # Prefer addresses outside the measured slices, then any untouched address.
            [item for item in ADDRESS_SPACE if item not in measured_ips]
            or list(ADDRESS_SPACE),
            scenario.get("path", "/api/movies"),
        )
        if picked:
            fixed_ip = picked
            out.append(
                f"  {scenario_id}: limiter probe -> ip={picked} detected={limiter_detected} "
                f"remaining={remaining}"
            )
        else:
            out.append(
                f"  {scenario_id}: no address with a full budget was found; the burst will "
                "start from a partially spent counter and the 429 count will be inflated"
            )

    results = ScenarioResult(
        id=scenario_id,
        name=scenario.get("name", scenario_id),
        method=method,
        paths=paths,
        concurrency=concurrency,
        rate_limited_route=rate_limited_route,
        expected_statuses=[
            int(item)
            for item in scenario.get(
                "expectedStatuses",
                [200, 201, 204] if rate_limited_route else [200],
            )
        ],
    )
    outcomes: List[RequestOutcome] = []
    outcomes_lock = threading.Lock()

    def next_ip() -> str:
        if fixed_ip:
            return fixed_ip
        return ip_pool[next(ip_counter) % len(ip_pool)]

    def execute(client: KeepAliveClient, path: str) -> RequestOutcome:
        client_ip = next_ip()
        headers = {
            "Accept": "application/json",
            "User-Agent": "cbs-bench/1.0",
            "Connection": "keep-alive",
            "X-Forwarded-For": client_ip,
        }
        if body_bytes is not None:
            headers["Content-Type"] = "application/json"
        status, latency, error_code, transport_error, _ = client.request(
            method,
            path,
            headers,
            body_bytes,
            keep_body=True,
        )
        return RequestOutcome(status, latency, error_code, transport_error, client_ip)

    deadline: Optional[float] = None
    if duration_s is not None:
        deadline = time.monotonic() + float(duration_s)

    # Hard ceiling on requests per scenario. Without it, a duration-based scenario on a
    # very fast endpoint (validation only, ~1 ms) can issue far more requests than the IP
    # slice's rate-limit budget and every sample after that is a 429. The default keeps a
    # scenario at 70% of its slice budget, leaving room for the probe and warm-up.
    slice_budget = GLOBAL_LIMIT * max(1, len(scenario_ips)) if rate_limited_route else None
    if request_count is None and duration_s is not None and slice_budget:
        request_count = int(slice_budget * float(defaults.get("sliceBudgetFraction", 0.7)))

    budget = threading.Semaphore(int(request_count)) if request_count else None

    def worker(worker_index: int) -> None:
        client = KeepAliveClient(host, port, timeout_s, use_tls)
        local: List[RequestOutcome] = []
        try:
            local_index = 0
            while True:
                if deadline is not None and time.monotonic() >= deadline:
                    break
                # The budget applies in both modes: it is the rate-limit safety valve.
                if budget is not None and not budget.acquire(blocking=False):
                    break
                path = paths[(local_index + worker_index) % len(paths)]
                local_index += 1
                local.append(execute(client, path))
        finally:
            client.close()
            with outcomes_lock:
                outcomes.extend(local)

    started_ms = sampler.mark()
    started = time.monotonic()

    if warmup_requests:
        # Discard warm-up traffic: it pays for DNS, connection setup and, on a cold DB, the
        # first query plan compilation. Counting it would inflate p99 for every later run.
        primer = KeepAliveClient(host, port, timeout_s, use_tls)
        try:
            for index in range(warmup_requests):
                path = paths[index % len(paths)]
                status, _, _, error, _ = primer.request(
                    method,
                    path,
                    {"Accept": "application/json", "X-Forwarded-For": control_ip},
                    body_bytes,
                    keep_body=False,
                )
                if status is None:
                    out.append(f"  ! {scenario_id} warmup failed: {error}")
                    break
        finally:
            primer.close()

    threads = [
        threading.Thread(target=worker, args=(i,), daemon=True) for i in range(concurrency)
    ]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()
    elapsed_ms = (time.monotonic() - started) * 1000.0
    results.started_ms = started_ms
    results.ended_ms = sampler.mark()

    if not outcomes:
        results.elapsed_ms = elapsed_ms
        out.append(f"  - {scenario_id}: NO SAMPLES (server unreachable?)")
        return results

    latencies = sorted(item.latency_ms for item in outcomes)
    status_counts: Dict[str, int] = {}
    error_codes: Dict[str, int] = {}
    per_ip: Dict[str, int] = {}
    transport_errors: List[str] = []
    for item in outcomes:
        key = str(item.status) if item.status is not None else "transport_error"
        status_counts[key] = status_counts.get(key, 0) + 1
        if item.error_code:
            error_codes[item.error_code] = error_codes.get(item.error_code, 0) + 1
        per_ip[item.client_ip] = per_ip.get(item.client_ip, 0) + 1
        if item.transport_error:
            transport_errors.append(item.transport_error)
        if item.status in SUCCESS_STATUSES:
            results.success += 1
        elif item.status == 429:
            results.rate_limited += 1
        elif item.status is not None and item.status >= 500:
            results.server_errors += 1
        if item.status is not None and item.status in results.expected_statuses:
            results.expected += 1

    results.total = len(outcomes)
    results.elapsed_ms = elapsed_ms
    results.rps = results.total / (elapsed_ms / 1000.0) if elapsed_ms > 0 else 0.0
    results.p50 = nearest_rank(latencies, 50)
    results.p95 = nearest_rank(latencies, 95)
    results.p99 = nearest_rank(latencies, 99)
    results.max = latencies[-1]
    results.mean = statistics.fmean(latencies)
    results.status_counts = dict(sorted(status_counts.items(), key=lambda kv: kv[0]))
    results.error_codes = dict(sorted(error_codes.items(), key=lambda kv: (-kv[1], kv[0])))
    results.transport_failures = len(transport_errors)
    # If the semaphore ran dry the run stopped on the budget, not on the clock. The RPS
    # number then describes a shorter interval and the duration is not comparable.
    results.request_budget = int(request_count) if request_count else None
    results.budget_exhausted = bool(request_count) and results.total >= int(request_count)
    results.transport_errors = transport_errors
    results.max_requests_per_ip = max(per_ip.values()) if per_ip else 0
    results.client_ips_used = len(per_ip)

    return results


def _is_local(base_url: str) -> bool:
    host, _, _ = parse_target(base_url)
    return host in {"127.0.0.1", "localhost", "0.0.0.0", "::1"}


def probe_limiter(
    base_url: str, candidate_ips: Sequence[str], path: str = "/api/movies"
) -> Tuple[Optional[str], Optional[bool], int]:
    """
    Finds an address whose limiter counter is still pristine.

    Returns (chosenIp, limiterDetected, remainingBefore).

    `limiterDetected` is None when the response carried no RateLimit header, which means the
    build has no limiter mounted (99a7c56 is such a build).

    This is what makes a single-IP burst trustworthy. If a previous run already spent an
    address's 300-request budget, reusing it would make the limiter look like it rejected
    request #1. Reading `RateLimit: remaining=` lets us skip spent addresses instead.
    """
    host, port, use_tls = parse_target(base_url)
    for address in candidate_ips:
        connection = (
            http.client.HTTPSConnection(host, port, timeout=10.0)
            if use_tls
            else http.client.HTTPConnection(host, port, timeout=10.0)
        )
        try:
            connection.request(
                "GET",
                path,
                headers={"Accept": "application/json", "X-Forwarded-For": address},
            )
            response = connection.getresponse()
            header = response.getheader("RateLimit")
            response.read()
        except Exception:
            continue
        finally:
            try:
                connection.close()
            except Exception:
                pass

        if header is None:
            return address, None, GLOBAL_LIMIT  # no limiter on this build

        remaining = 0
        for part in header.split(","):
            if "remaining=" in part:
                try:
                    remaining = int(part.split("remaining=")[1].split(";")[0].strip())
                except Exception:
                    remaining = 0
                break
        if remaining >= GLOBAL_LIMIT - 1:
            # The probe request itself already consumed one slot, so an untouched address
            # reports limit-1 here. Anything lower was spent by an earlier run.
            return address, True, remaining
    return None, None, 0


# --------------------------------------------------------------------------------------
# Suite orchestration
# --------------------------------------------------------------------------------------
def wait_for_health(
    base_url: str, timeout_s: float = 90.0, log_path: Optional[str] = None
) -> Tuple[bool, str]:
    """Blocks until /health answers 200. Returns (ok, lastObservation)."""
    host, port, use_tls = parse_target(base_url)
    deadline = time.monotonic() + timeout_s
    last = "no attempt"
    while time.monotonic() < deadline:
        client = KeepAliveClient(host, port, 3.0, use_tls)
        try:
            status, latency, _, error, _ = client.request(
                "GET", "/health", {"Accept": "application/json"}, None, keep_body=False
            )
            if status == 200:
                return True, f"200 in {latency:.0f}ms"
            last = f"status={status} err={error}"
        finally:
            client.close()
        time.sleep(1.0)
    if log_path and os.path.exists(log_path):
        try:
            tail = Path(log_path).read_text(encoding="utf-8", errors="replace")[-2000:]
            last += f" | server log tail: {tail}"
        except Exception:
            pass
    return False, last


def run_suite(
    base_url: str,
    scenarios_path: str,
    pid: Optional[int],
    label: str,
    out_dir: str,
    only: Optional[Sequence[str]] = None,
    allow_risky: bool = False,
    commit: Optional[str] = None,
    quiet: bool = False,
) -> Dict[str, Any]:
    """
    Runs every enabled scenario against `base_url`, sampling `pid` throughout.

    Returns the full result document; also writes <out_dir>/<label>-<timestamp>.json.
    """
    def say(message: str) -> None:
        if not quiet:
            print(message, flush=True)

    scenario_doc = json.loads(Path(scenarios_path).read_text(encoding="utf-8"))
    defaults = scenario_doc.get("defaults", {})
    scenarios = scenario_doc["scenarios"]
    if only:
        wanted = {item.strip() for item in only if item.strip()}
        scenarios = [item for item in scenarios if item["id"] in wanted]
        if not scenarios:
            raise SystemExit(f"No scenario matched --only {sorted(wanted)}")

    measured = [item for item in scenarios if item.get("enabled", True) is not False]
    notes: List[str] = []

    # Every scenario needs enough pristine addresses that no single address crosses the
    # 300-request budget. `ipsPerScenario` * 300 is the scenario's ceiling; the default 40
    # allows ~12k requests, more than a 20s run at 200 rps produces.
    ips_per_scenario = int(defaults.get("ipsPerScenario", 40))
    required = ips_per_scenario * max(1, len(measured))
    capacity = len(ADDRESS_SPACE)  # 762 usable documentation addresses

    # Addresses used in the last 15 minutes still carry limiter counters, so they are
    # banned for this run. The ledger lives next to the results, not in the repo root.
    ledger_path = Path(out_dir) / "_ip_ledger.json"
    ledger = load_ip_ledger(ledger_path)
    ip_pool = build_ip_pool(required, exclude=list(ledger))

    if len(ip_pool) < required:
        # Not enough pristine addresses: the space is exhausted or the ledger is full.
        # Drop the ban rather than silently shrinking the run, and say so loudly.
        shortfall = required - len(ip_pool)
        ip_pool = build_ip_pool(required, exclude=[])
        notes.append(
            f"IP ADDRESS SPACE EXHAUSTED: needed {required} unused addresses but only "
            f"{required - shortfall} were left, so {shortfall} address(es) were reused "
            "and their 429s are not a property of the code under test. Wait 15 minutes "
            "before trusting this run."
        )
    ips_per_scenario = min(ips_per_scenario, max(1, len(ip_pool) // max(1, len(measured))))
    if ips_per_scenario < 1:
        ips_per_scenario = 1

    # Warm-up requests are discarded, so they must not spend the budget of an IP that a
    # measured request will later use. Reserve one address outside the measured pool.
    control_ip = next(
        (address for address in ADDRESS_SPACE if address not in ip_pool), "192.0.2.254"
    )

    # Disjoint contiguous slices: scenario i owns addresses [i*k, (i+1)*k).
    slices: Dict[str, List[str]] = {}
    for index, item in enumerate(measured):
        start = index * ips_per_scenario
        slices[item["id"]] = ip_pool[start : start + ips_per_scenario]

    sampler = ProcessSampler(pid, float(defaults.get("samplingIntervalMs", 200)) / 1000.0) if pid else None
    if sampler is not None:
        sampler.start()
        time.sleep(0.1)

    say("=" * 78)
    say(f" CBS BENCHMARK  label={label}  target={base_url}")
    say(f" commit={commit or 'unknown'}  node={platform.node()}  cpus={os.cpu_count()}")
    say(
        f" ipPool={len(ip_pool)}  globalLimit={GLOBAL_LIMIT}/{GLOBAL_WINDOW_S}s per IP  "
        f"authLimit={AUTH_LIMIT}/{AUTH_WINDOW_S}s per IP"
    )
    if pid:
        say(f" sampling PID={pid} every {defaults.get('samplingIntervalMs', 200)}ms")
    say("=" * 78)

    results: List[ScenarioResult] = []
    printed_notes = 0
    try:
        for scenario in scenarios:
            say(f"\n> {scenario['id']}: {scenario.get('name', '')}")
            result = run_scenario(
                scenario,
                defaults,
                base_url,
                sampler,  # type: ignore[arg-type]
                slices.get(scenario["id"], ip_pool),
                control_ip,
                allow_risky,
                notes,
            )
            for note in notes[printed_notes:]:
                say(note)
            printed_notes = len(notes)
            if result is None:
                continue
            results.append(result)
            say(
                f"  requests={result.total}  rps={result.rps:.1f}  "
                f"p50={result.p50:.0f}ms p95={result.p95:.0f}ms p99={result.p99:.0f}ms "
                f"max={result.max:.0f}ms"
            )
            say(f"  statuses={json.dumps(result.status_counts)}")
            if result.error_codes:
                say(f"  errorCodes={json.dumps(result.error_codes)}")
            if result.transport_failures:
                say(
                    f"  transportFailures={result.transport_failures} "
                    f"first={result.transport_errors[0] if result.transport_errors else ''}"
                )
            budget_note = (
                "OK"
                if result.max_requests_per_ip <= GLOBAL_LIMIT
                else "OVER BUDGET"
            )
            if result.max_requests_per_ip > GLOBAL_LIMIT and result.rate_limited == 0:
                # Exceeding the budget without a single 429 means there is no limiter to
                # exceed. Do not print OVER BUDGET as if the app had misbehaved.
                budget_note = "OVER BUDGET (no limiter observed)"
            if not result.rate_limited_route:
                say(
                    f"  rate-limit: not applied to this route; {result.max_requests_per_ip} "
                    f"req from the busiest of {result.client_ips_used} IP(s)"
                )
            else:
                say(
                    f"  rate-limit: max {result.max_requests_per_ip} req to one IP "
                    f"({result.client_ips_used} IPs used) -> {budget_note}"
                )
            if result.budget_exhausted:
                say(
                    f"  note: stopped at the {result.request_budget}-request budget "
                    "(rate-limit headroom), not at the time limit — RPS covers a shorter "
                    "interval, so read it as a floor"
                )
            if result.rate_limited:
                say(
                    f"  NOTE {result.rate_limited} responses were HTTP 429 "
                    f"({100.0 * result.rate_limited / max(1, result.total):.1f}% of samples); "
                    "they are excluded from success, not counted as throughput wins"
                )
            # Distinguish "the limiter fired because this build has one" from "this build
            # has no limiter at all". Only worth saying when the budget was actually
            # exceeded; under budget, zero 429s is the correct outcome.
            if (
                result.rate_limited_route
                and result.rate_limited == 0
                and result.max_requests_per_ip > GLOBAL_LIMIT
            ):
                say(
                    "  note: no 429 seen even past the per-IP budget — this build may not "
                    "have the global limiter mounted (see limiter_check expectation)"
                )
    finally:
        samples = sampler.stop() if sampler else []
        # Every address that took traffic now carries a limiter counter for 15 minutes.
        # Record it so the next run starts from pristine addresses instead of inheriting
        # 429s that belong to this run.
        save_ip_ledger(ledger_path, ledger, [address for slice_ in slices.values() for address in slice_] + [control_ip])

    document: Dict[str, Any] = {
        "schemaVersion": 1,
        "label": label,
        "commit": commit,
        "target": base_url,
        "generatedAt": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
        "environment": {
            "python": sys.version.split()[0],
            "platform": platform.platform(),
            "cpuCount": os.cpu_count(),
            "node": _version_of("node"),
            "npm": _version_of("npm"),
            "psutil": getattr(psutil, "__version__", None),
            "sanitized": True,
        },
        "rateLimitModel": {
            "global": {"limit": GLOBAL_LIMIT, "windowSeconds": GLOBAL_WINDOW_S},
            "auth": {"limit": AUTH_LIMIT, "windowSeconds": AUTH_WINDOW_S},
            "ipPoolSize": len(ip_pool),
            "scenariosPerSlice": len(measured),
            "ipsPerScenario": ips_per_scenario,
            "requestsAllowedBeforeAny429": GLOBAL_LIMIT * len(ip_pool),
        },
        "scenarios": [item.as_dict() for item in results],
        "notes": notes,
        "sampling": {
            "intervalMs": defaults.get("samplingIntervalMs", 200),
            "cpuUnit": "percent of one core (divide by cpuCount for host utilisation)",
            "samples": [
                {"tMs": round(sample.t_ms, 1), "cpuPercent": sample.cpu_percent, "rssMb": sample.rss_mb}
                for sample in samples
            ],
        },
    }

    out_path = Path(out_dir)
    out_path.mkdir(parents=True, exist_ok=True)
    stamp = time.strftime("%Y%m%d-%H%M%S")
    target = out_path / f"{label}-{stamp}.json"
    target.write_text(json.dumps(document, indent=2), encoding="utf-8")

    say("\n" + "=" * 78)
    say(f" result written to {target}")
    if samples:
        peak_cpu = max(sample.cpu_percent for sample in samples)
        peak_rss = max(sample.rss_mb for sample in samples)
        say(f" peak CPU {peak_cpu:.1f}% of one core, peak RSS {peak_rss:.1f} MB")
    invalid = [
        item
        for item in results
        if item.total > 0 and item.expected == 0
    ]
    if invalid:
        say(
            f" WARNING: no response matched the expected statuses in "
            f"{[(item.id, item.expected_statuses, item.status_counts) for item in invalid]}"
        )
    say("=" * 78)
    document["_path"] = str(target)
    return document


def _version_of(binary: str) -> Optional[str]:
    try:
        import subprocess

        completed = subprocess.run(
            [binary, "--version"], capture_output=True, text=True, timeout=15
        )
        return (completed.stdout or completed.stderr).strip().splitlines()[0]
    except Exception:
        return None


# --------------------------------------------------------------------------------------
# Comparison
# --------------------------------------------------------------------------------------
def compare(path_before: str, path_after: str) -> None:
    before = json.loads(Path(path_before).read_text(encoding="utf-8"))
    after = json.loads(Path(path_after).read_text(encoding="utf-8"))

    print("=" * 96)
    print(f" BEFORE: {before.get('label')}  commit={before.get('commit')}  {before.get('generatedAt')}")
    print(f" AFTER : {after.get('label')}  commit={after.get('commit')}  {after.get('generatedAt')}")
    print("=" * 96)

    by_id_before = {item["id"]: item for item in before.get("scenarios", [])}
    by_id_after = {item["id"]: item for item in after.get("scenarios", [])}

    header = (
        f"{'scenario':<22} {'metric':<10} {'before':>10} {'after':>10} {'delta':>10}"
    )
    print(header)
    print("-" * len(header))

    for scenario_id in by_id_after:
        left = by_id_before.get(scenario_id)
        right = by_id_after[scenario_id]
        if not left:
            print(f"{scenario_id:<22} (only in AFTER)")
            continue
        for metric, lower_is_better in (
            ("rps", False),
            ("p50", True),
            ("p95", True),
            ("p99", True),
            ("max", True),
            ("rateLimited", True),
            ("serverErrors", True),
        ):
            a = float(left.get(metric, 0))
            b = float(right.get(metric, 0))
            if a == 0:
                delta = "n/a" if b == 0 else f"{b:+.1f}"
            else:
                pct = (b - a) / a * 100.0
                delta = f"{pct:+.1f}%"
            marker = ""
            if lower_is_better and b < a:
                marker = " better"
            elif not lower_is_better and b > a:
                marker = " better"
            print(
                f"{scenario_id:<22} {metric:<10} {a:>10.1f} {b:>10.1f} "
                f"{delta:>10}{marker}"
            )
        print("-" * len(header))

    def peaks(document: Dict[str, Any]) -> Tuple[float, float]:
        samples = document.get("sampling", {}).get("samples", [])
        if not samples:
            return 0.0, 0.0
        return (
            max(item["cpuPercent"] for item in samples),
            max(item["rssMb"] for item in samples),
        )

    cpu_before, rss_before = peaks(before)
    cpu_after, rss_after = peaks(after)
    print(
        f"{'process':<22} {'peakCPU%':<10} {cpu_before:>10.1f} {cpu_after:>10.1f} "
        f"{(cpu_after - cpu_before) / cpu_before * 100 if cpu_before else 0:>+9.1f}%"
    )
    print(
        f"{'process':<22} {'peakRSS':<10} {rss_before:>10.1f} {rss_after:>10.1f} "
        f"{(rss_after - rss_before) / rss_before * 100 if rss_before else 0:>+9.1f}%"
    )
    print("=" * 96)
    print("rps higher is better; latency lower is better; 429 and 5xx are never success.")


# --------------------------------------------------------------------------------------
# CLI
# --------------------------------------------------------------------------------------
def main(argv: Optional[Sequence[str]] = None) -> int:
    default_scenarios = str(Path(__file__).with_name("scenarios.json"))

    parser = argparse.ArgumentParser(
        description="Cinema Booking System load / CPU / RAM benchmark"
    )
    subparsers = parser.add_subparsers(dest="command", required=True)

    run_parser = subparsers.add_parser("run", help="run the scenario suite")
    run_parser.add_argument("--base-url", default="http://127.0.0.1:3000")
    run_parser.add_argument("--scenarios", default=default_scenarios)
    run_parser.add_argument("--pid", type=int, default=None, help="server PID to sample")
    run_parser.add_argument("--label", default="run")
    run_parser.add_argument("--out-dir", default=str(Path(__file__).with_name("results")))
    run_parser.add_argument("--only", default=None, help="comma separated scenario ids")
    run_parser.add_argument("--allow-risky", action="store_true")
    run_parser.add_argument("--commit", default=None)
    run_parser.add_argument("--quiet", action="store_true")

    compare_parser = subparsers.add_parser("compare", help="compare two result files")
    compare_parser.add_argument("before")
    compare_parser.add_argument("after")

    args = parser.parse_args(argv)

    if args.command == "run":
        only = args.only.split(",") if args.only else None
        run_suite(
            base_url=args.base_url,
            scenarios_path=args.scenarios,
            pid=args.pid,
            label=args.label,
            out_dir=args.out_dir,
            only=only,
            allow_risky=args.allow_risky,
            commit=args.commit,
            quiet=args.quiet,
        )
        return 0

    if args.command == "compare":
        compare(args.before, args.after)
        return 0

    return 2


if __name__ == "__main__":
    raise SystemExit(main())
