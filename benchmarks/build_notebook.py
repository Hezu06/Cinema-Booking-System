#!/usr/bin/env python3
"""
Builds benchmarks/load_benchmark.ipynb.

A notebook is JSON, and hand-editing JSON is how notebooks get corrupted. Keeping the
generator in source means the notebook can be regenerated after any change and the diff is
reviewable. Run:  python benchmarks/build_notebook.py
"""

from __future__ import annotations

import json
from pathlib import Path

MARKDOWN = "markdown"
CODE = "code"

CELLS: list[dict] = []


def md(text: str) -> None:
    CELLS.append({"cell_type": MARKDOWN, "metadata": {}, "source": text.strip("\n").splitlines(True)})


def code(text: str) -> None:
    CELLS.append(
        {
            "cell_type": CODE,
            "execution_count": None,
            "metadata": {},
            "outputs": [],
            "source": text.strip("\n").splitlines(True),
        }
    )


# --------------------------------------------------------------------------------------
md(
    """
# Cinema Booking System — load / CPU / RAM benchmark

Notebook này đo **thông lượng, độ trễ, CPU và RAM** của backend Cinema Booking System, để so
sánh *trước* và *sau* khi tối ưu. Nó chạy trên Kaggle: chỉ cần CPU, không cần Docker, không
cần MySQL/Redis cài sẵn.

Đọc `benchmarks/README.md` trước khi chạy. Ba điều quan trọng nhất:

1. **Rate limiter sẽ bóp méo phép đo.** `/api/*` cho phép **300 request / 15 phút / IP**
   (`src/api/middlewares/rate-limit.middleware.ts`). Notebook này luân chuyển nhiều IP tổng hợp
   qua `X-Forwarded-For` (app đặt `trust proxy 1`) để không bị chặn, và **đếm 429 riêng**, không
   bao giờ tính 429 là thành công.
2. **Không được ghi vào database production.** Mặc định chỉ gọi endpoint **read-only**.
   `DATABASE_URL` trong Kaggle phải trỏ tới bản sao/DB tạm, không phải TiDB production.
3. **Kaggle ~4 vCPU / 16 GB RAM** (giả định, sửa ở cell cấu hình). Một máy đơn lẻ **không** đo
   được khả năng scale ngang; nó đo được *chi phí xử lý mỗi request trên một process*.
"""
)

md(
    """
## 0. Giả định môi trường

| Thành phần | Giả định | Cách override |
|---|---|---|
| vCPU | 4 | `EXPECTED_VCPUS` |
| RAM | 16 GB | `EXPECTED_RAM_GB` |
| Node | >= 20 (repo dùng Node 24, TypeScript 7) | `NODE_MAJOR_MIN` |
| DB | MySQL/TiDB từ xa | `DATABASE_URL` trong Kaggle Secret |

Nếu số thực tế khác, cell dưới sẽ in cảnh báo và các con số của bạn **không so sánh trực tiếp**
được với số trong README.
"""
)

code(
    """
import os, sys, json, platform, shutil, subprocess, time
from pathlib import Path

EXPECTED_VCPUS = 4
EXPECTED_RAM_GB = 16
NODE_MAJOR_MIN = 20

# Kaggle: /kaggle/working là thư mục ghi được và được giữ lại.
WORK_ROOT = Path(os.environ.get("CBS_WORK_ROOT", "/kaggle/working/cbs" if Path("/kaggle").exists() else Path.cwd() / "_cbs_work"))
WORK_ROOT.mkdir(parents=True, exist_ok=True)

REPO_DIR = WORK_ROOT / "repo"           # bản checkout để benchmark
RESULTS_DIR = WORK_ROOT / "results"     # file JSON kết quả
RESULTS_DIR.mkdir(parents=True, exist_ok=True)

BASE_URL = os.environ.get("CBS_BASE_URL", "http://127.0.0.1:3000")
PORT = int(os.environ.get("CBS_PORT", "3000"))

def resolve(program):
    \"\"\"Tìm đường dẫn thật của node/npm/git.

    Trên Windows, npm là file .cmd nên subprocess không tự thêm đuôi khi gọi bằng tên.
    resolve() xử lý cả Linux lẫn Windows để notebook chạy được ở cả hai.
    \"\"\"
    found = shutil.which(program)
    if found:
        return found
    for suffix in (".cmd", ".exe", ".bat"):
        found = shutil.which(program + suffix)
        if found:
            return found
    return program

NODE = resolve("node")
NPM = resolve("npm")
GIT = resolve("git")

def run(cmd, cwd=None, check=True, capture=True, env=None):
    cmd = [resolve(str(cmd[0])), *[str(c) for c in cmd[1:]]]
    printable = " ".join(str(c) for c in cmd)
    print(f"$ {printable}")
    completed = subprocess.run(
        cmd, cwd=cwd, check=False, shell=False,
        text=True, capture_output=capture, env=env,
    )
    if capture and completed.stdout:
        print(completed.stdout.strip()[-4000:])
    if capture and completed.returncode != 0 and completed.stderr:
        print(completed.stderr.strip()[-4000:])
    if check and completed.returncode != 0:
        raise SystemExit(f"Lệnh thất bại (rc={completed.returncode}): {printable}")
    return completed

def cpu_count():
    return os.cpu_count() or 1

def ram_gb():
    try:
        import psutil
        return round(psutil.virtual_memory().total / (1024**3), 1)
    except Exception:
        try:
            return round(os.sysconf("SC_PAGE_SIZE") * os.sysconf("SC_PHYS_PAGES") / (1024**3), 1)
        except Exception:
            return None

print("platform :", platform.platform())
print("python   :", sys.version.split()[0])
print("node     :", NODE)
print("npm      :", NPM)
print("vCPU     :", cpu_count(), "(giả định", EXPECTED_VCPUS, ")")
print("RAM GB   :", ram_gb(), "(giả định", EXPECTED_RAM_GB, ")")
print("work dir :", WORK_ROOT)
print("target   :", BASE_URL)

if cpu_count() < EXPECTED_VCPUS:
    print(f"\\nCẢNH BÁO: chỉ có {cpu_count()} vCPU, ít hơn giả định {EXPECTED_VCPUS}.")
if (ram_gb() or 0) < EXPECTED_RAM_GB * 0.8:
    print(f"CẢNH BÁO: RAM thấp hơn giả định {EXPECTED_RAM_GB} GB.")
"""
)

md(
    """
## 1. Lấy source và cài dependency

Đặt `REPO_URL` và `REPO_REF` ở cell dưới.

* `REPO_REF` là commit/branch cho lần chạy **after** (mặc định: `develop`).
* Muốn chạy **before**, đổi `REPO_REF` sang commit cũ rồi chạy lại toàn bộ notebook
  (xem mục *So sánh trước/sau* ở cuối để biết commit nào dùng được).

Repo là private hay public? Nếu private, đặt token vào Kaggle Secret `GITHUB_TOKEN` và dùng
URL dạng `https://<token>@github.com/...`.
"""
)

code(
    """
# =============================================================================
# SỬA HAI DÒNG DƯỚI ĐÂY CHO MỖI LẦN CHẠY
# =============================================================================
# BEFORE:  REPO_REF = "99a7c56"   LABEL = "before"
# AFTER:   REPO_REF = "d9c1b97"   LABEL = "after"
#
# Biến môi trường cùng tên (CBS_REPO_REF, CBS_LABEL) vẫn được ưu tiên nếu có, nhưng
# không bắt buộc phải dùng: sửa trực tiếp ở đây là đủ và ít nhầm hơn.
REPO_REF = os.environ.get("CBS_REPO_REF", "d9c1b97")   # ← đổi sang commit cần đo
LABEL = os.environ.get("CBS_LABEL", "after")           # ← "before" hoặc "after"

REPO_URL = os.environ.get("CBS_REPO_URL", "https://github.com/Hezu06/Cinema-Booking-System.git")
NPM_FLAGS = ["--no-audit", "--no-fund"]

print(f"REPO_REF = {REPO_REF!r}   LABEL = {LABEL!r}")

run([NODE, "--version"])
major = int(run([NODE, "--version"], capture=True).stdout.strip().lstrip("v").split(".")[0])
assert major >= NODE_MAJOR_MIN, f"Cần Node >= {NODE_MAJOR_MIN}, đang có {major}"

if REPO_DIR.exists():
    print(f"Đã có {REPO_DIR}, fetch lại...")
    run([GIT, "fetch", "--all", "--tags"], cwd=REPO_DIR)
else:
    run([GIT, "clone", REPO_URL, REPO_DIR])

run([GIT, "checkout", REPO_REF], cwd=REPO_DIR)
commit = run([GIT, "rev-parse", "HEAD"], cwd=REPO_DIR).stdout.strip()
subject = run([GIT, "log", "-1", "--format=%h %ci %s"], cwd=REPO_DIR).stdout.strip()
print("\\ncommit :", commit)
print("subject:", subject)
"""
)

md(
    """
### 1.1 Kiểm tra môi trường trước khi build

`npm ci` cần `package-lock.json`; `prisma generate` cần `DATABASE_URL` chỉ để đọc schema
(không kết nối). Cell này kiểm tra cả hai và **dừng sớm** nếu thiếu.
"""
)

code(
    """
import urllib.parse

assert (REPO_DIR / "package-lock.json").exists(), "Thiếu package-lock.json — không dùng npm ci được."
assert (REPO_DIR / "package.json").exists(), "Thiếu package.json."

# DATABASE_URL: cần cho Prisma generate và cho server khi chạy.
# Trên Kaggle đặt trong Add-ons > Secrets, rồi bật "Attach to notebook".

def clean_database_url(raw: str) -> str:
    # Làm sạch giá trị DATABASE_URL lấy từ Secret.
    #
    # Người dùng thường copy nguyên dòng trong file .env, tức là
    # 'DATABASE_URL="mysql://..."' thay vì chỉ 'mysql://...'. Prisma/mariadb nhận nguyên
    # chuỗi đó và new URL() ném ERR_INVALID_URL, server chết với rc=1 trước cả khi nghe
    # cổng, và log chỉ có stack trace không nói gì về nguyên nhân thật.
    #
    # Sửa tại đây thay vì bắt người dùng sửa Secret: dấu nháy và tiền tố là lỗi nhập liệu
    # phổ biến, không phải cấu hình sai.
    value = (raw or "").strip()
    # Bỏ tiền tố 'DATABASE_URL=' nếu có.
    if "=" in value and not value.startswith("mysql"):
        value = value.split("=", 1)[1].strip()
    # Bỏ nháy bao quanh (cả nháy đơn và nháy kép).
    # Dùng tuple thay vì chuỗi chứa dấu nháy: giá trị này được nhúng vào một string
    # literal của Python, nên viết '"\\'' sẽ bị lớp escape bên ngoài ăn mất và sinh ra
    # notebook hỏng cú pháp.
    if len(value) >= 2 and value[0] == value[-1] and value[0] in ('"', "'"):
        value = value[1:-1].strip()
    return value


def read_secret(name: str) -> str:
    # Đọc một giá trị từ env, fallback sang Kaggle Secrets.
    #
    # Trên Kaggle, Secret KHÔNG tự xuất hiện trong os.environ — phải gọi get_secret()
    # thủ công. Mọi biến nhạy cảm (DATABASE_URL, REDIS_URL) đều phải đi qua hàm này, nếu
    # chỉ đọc os.environ thì Secret đã đặt vẫn bị coi là thiếu.
    #
    # Tên lớp là UserSecretsClient (có "s"), không phải UserSecretClient.
    value = (os.environ.get(name) or "").strip()
    if value:
        return value
    try:
        from kaggle_secrets import UserSecretsClient
        value = UserSecretsClient().get_secret(name) or ""
        value = value.strip()
        if value:
            os.environ[name] = value
            print(f"Đã đọc {name} từ Kaggle Secret.")
        return value
    except Exception as exc:
        print(f"Không đọc được Secret {name}:", exc)
        return ""


database_url = clean_database_url(read_secret("DATABASE_URL"))

# REDIS_URL đi cùng đường với DATABASE_URL. Trước đây nó chỉ được đọc từ os.environ,
# nên đặt trong Kaggle Secrets vẫn bị coi là thiếu và notebook dừng oan.
redis_url = read_secret("REDIS_URL")
if redis_url:
    os.environ["REDIS_URL"] = redis_url

# Kiểm tra sớm: nếu chuỗi không parse được thì dừng ngay tại đây với thông điệp rõ ràng,
# thay vì để server chết với stack trace khó hiểu.
try:
    _parsed = urllib.parse.urlparse(database_url)
    assert _parsed.scheme.startswith("mysql"), f"scheme phải là mysql://, nhận được {_parsed.scheme!r}"
    assert _parsed.hostname, "thiếu host"
    assert _parsed.path.strip("/"), "thiếu tên database"
except Exception as exc:
    # Nối bằng chr(10) thay vì ký tự escape xuống dòng: chuỗi này nằm trong một string
    # literal của Python, nên escape sẽ bị lớp ngoài xử lý và làm đứt literal trong notebook.
    raise SystemExit(
        chr(10).join([
            f"DATABASE_URL không hợp lệ: {exc}",
            f"Giá trị nhận được bắt đầu bằng: {database_url[:40]!r}",
            "Chỉ dán đúng chuỗi 'mysql://...'; đừng kèm 'DATABASE_URL=' hay dấu nháy.",
        ])
    )

assert database_url, (
    "Thiếu DATABASE_URL. Thêm Kaggle Secret tên DATABASE_URL. "
    "Đây KHÔNG được là TiDB production nếu bạn chạy scenario ghi dữ liệu."
)
host = database_url.split("@")[-1].split("/")[0] if "@" in database_url else "?"
print("DB host:", host)
if "prod" in host and "tidbcloud" in host:
    print("\\nCẢNH BÁO: DATABASE_URL trông giống TiDB PRODUCTION.")
    print("Chỉ tiếp tục nếu bạn chỉ chạy scenario read-only (mặc định của notebook này).")
"""
)

md(
    """
## 2. Build server

`npm run build` chạy `prisma generate` (prebuild) rồi `tsc`, xuất ra `dist/src/server.js`.
"""
)

code(
    """
run([NPM, "ci", *NPM_FLAGS], cwd=REPO_DIR, capture=True)
run([NPM, "run", "build"], cwd=REPO_DIR, capture=True)
assert (REPO_DIR / "dist" / "src" / "server.js").exists(), "Build xong nhưng không thấy dist/src/server.js"
print("\\nBuild OK:", REPO_DIR / "dist" / "src" / "server.js")
"""
)

md(
    """
## 3. Khởi động server trong background

Server được chạy bằng `node dist/src/server.js` (không dùng `npm run dev` — `tsx watch`
thêm một process giám sát và độ trễ khởi động, làm sai phép đo).

`REDIS_URL` được **xoá** để limiter dùng in-memory store và để kết quả không phụ thuộc vào
độ trễ mạng tới Upstash. Muốn đo *có* Redis thì đặt `CBS_KEEP_REDIS=1`.

Cell này chờ `/health` trả 200 rồi lưu PID. `/health` được miễn gatekeeper, rate limit và
throttling nên nó là phép đo "sàn" của chính process.
"""
)

code(
    """
import signal

# Log tách theo label: dùng một file thì lần chạy sau ghi đè lần trước, và khi cần chẩn
# đoán "lần before có kết nối Redis không" thì log đã bị after xoá mất.
# Dùng LABEL (đặt ở cell cấu hình) chứ không phải BENCH_LABEL — biến kia chỉ có ở cell sau.
LOG_PATH = WORK_ROOT / f"server_{LABEL}.log"
SERVER_PID = None
SERVER_PROCESS = None


def _alive(process):
    \"\"\"True nếu process còn chạy.

    Dùng Popen.poll() thay vì os.kill(pid, 0): trên Windows os.kill(pid, 0) ném OSError
    (WinError 87) chứ không phải ProcessLookupError, nên cách kiểm tra kiểu POSIX sẽ làm
    cell teardown crash đúng lúc cần nó nhất.
    \"\"\"
    if process is None:
        return False
    return process.poll() is None


def stop_server():
    \"\"\"Dừng server nếu còn sống. Gọi được nhiều lần, kể cả khi chưa start.\"\"\"
    global SERVER_PID, SERVER_PROCESS
    if SERVER_PROCESS is None:
        print("Không có server nào đang chạy.")
        SERVER_PID = None
        return

    process = SERVER_PROCESS
    if _alive(process):
        print("Dừng server pid", process.pid, "...")
        try:
            process.terminate()          # SIGTERM trên POSIX, TerminateProcess trên Windows
        except Exception as exc:
            print("terminate() lỗi:", exc)
    try:
        process.wait(timeout=15)
        print("Server đã dừng (rc=", process.returncode, ")")
    except subprocess.TimeoutExpired:
        print("Không dừng trong 15s, kill cứng.")
        try:
            process.kill()
            process.wait(timeout=5)
        except Exception as exc:
            print("kill() lỗi:", exc)

    SERVER_PROCESS = None
    SERVER_PID = None

def start_server():
    \"\"\"Khởi động server, chờ /health, lưu PID.\"\"\"
    global SERVER_PID, SERVER_PROCESS
    stop_server()

    # Chờ port thực sự trống trước khi spawn.
    #
    # stop_server() gọi terminate() và wait(), nhưng trên Linux process con có thể còn giữ
    # socket trong lúc thoát. Nếu spawn ngay, process mới nhận EADDRINUSE, chết, trong khi
    # process CŨ vẫn trả /health 200 — notebook tưởng server mới đã sẵn sàng, đọc log rỗng
    # của process đã chết, và báo "không thấy Redis" trong khi Redis hoàn toàn bình thường.
    import socket as _socket
    for _ in range(100):
        with _socket.socket(_socket.AF_INET, _socket.SOCK_STREAM) as _probe:
            _probe.settimeout(0.3)
            if _probe.connect_ex(("127.0.0.1", PORT)) != 0:
                break
        time.sleep(0.1)
    else:
        raise SystemExit(
            f"Port {PORT} vẫn bị chiếm sau 10s. Một process cũ chưa thoát — dừng nó trước "
            f"khi đo (trên Kaggle: !pkill -f 'node dist/src/server.js')."
        )

    env = os.environ.copy()
    env["PORT"] = str(PORT)
    env.setdefault("NODE_ENV", "production")

    # Redis PHẢI bật, nếu không phép so sánh vô nghĩa: cache-aside là thứ được thêm vào
    # giữa hai mốc, và không có Redis thì RedisCacheService.get() luôn trả null, nên cả
    # before lẫn after đều truy vấn DB mỗi request. Đo như vậy chỉ thấy RTT tới TiDB.
    #
    # Chỉ tắt khi thực sự muốn đo đường không-cache (CBS_NO_REDIS=1), và khi đó phải ghi
    # rõ trong kết quả vì hai bên không còn gì khác biệt để so.
    if os.environ.get("CBS_NO_REDIS") == "1":
        env.pop("REDIS_URL", None)
        print("CẢNH BÁO: Redis bị tắt (CBS_NO_REDIS=1). Cache là no-op ở cả hai mốc.")
    elif not env.get("REDIS_URL"):
        raise SystemExit(
            chr(10).join([
                "Thiếu REDIS_URL.",
                "",
                "Không có Redis thì cache-aside không hoạt động: RedisCacheService.get() trả",
                "null ở CẢ HAI mốc, nên before và after đều truy vấn DB mỗi request và phép",
                "so sánh chỉ còn đo RTT tới TiDB.",
                "",
                "Cách sửa:",
                "  Kaggle → Add-ons → Secrets → thêm REDIS_URL (dán chuỗi rediss://... )",
                "  → bật 'Attach to notebook' cho notebook này.",
                "",
                "Hoặc nếu bạn chủ định đo đường không cache, đặt CBS_NO_REDIS=1.",
            ])
        )
    else:
        # Xác nhận Redis thực sự kết nối được, không chỉ có biến. Một URL sai khiến
        # limiter âm thầm fallback in-memory và phép đo lại thành vô nghĩa.
        print("REDIS_URL: đã có, kiểm tra kết nối...")

    env.setdefault("JWT_SECRET", "benchmark-only-secret-not-for-production-use-32chars")
    env.setdefault("GATEKEEPER_SECRET", "")   # để trống = không bắt buộc header

    log = open(LOG_PATH, "w", encoding="utf-8")
    process = subprocess.Popen(
        [NODE, "dist/src/server.js"],
        cwd=REPO_DIR, env=env, stdout=log, stderr=subprocess.STDOUT,
        start_new_session=True,   # tạo process group riêng để dọn sạch cả cây con
    )
    SERVER_PROCESS = process
    SERVER_PID = process.pid
    print("server pid:", SERVER_PID, "log:", LOG_PATH)

    deadline = time.time() + 90
    while time.time() < deadline:
        if process.poll() is not None:
            raise SystemExit(f"Server thoát sớm (rc={process.returncode}). Xem {LOG_PATH}")
        try:
            import urllib.request
            with urllib.request.urlopen(f"{BASE_URL}/health", timeout=3) as response:
                if response.status == 200:
                    elapsed = round(time.time() - (deadline - 90), 1)
                    print(f"health: 200 — server sẵn sàng sau {elapsed}s")

                    # health 200 chỉ nói "có ai đó trả lời", không nói "process mình vừa
                    # spawn trả lời". Nếu một instance cũ còn giữ port, request này tới
                    # instance đó, log của process mới rỗng, và mọi kết luận rút ra từ log
                    # đều sai. Kiểm tra log có nội dung của chính process này không.
                    log_text = LOG_PATH.read_text(encoding="utf-8", errors="replace")
                    if f"running on port {PORT}" not in log_text:
                        raise SystemExit(chr(10).join([
                            f"health trả 200 nhưng log của pid {process.pid} không có dòng khởi động.",
                            "Nghĩa là request đang được trả bởi một process CŨ còn giữ port,",
                            "không phải process vừa spawn. Dừng process cũ rồi chạy lại:",
                            "  !pkill -f 'node dist/src/server.js'",
                            f"Log: {LOG_PATH}",
                        ]))
                    if os.environ.get("CBS_NO_REDIS") != "1":
                        # Chỉ áp dụng cho commit CÓ Redis client. "before" (99a7c56) không
                        # có src/infrastructure/cache, nên nó không thể và không cần kết nối
                        # Redis — cảnh báo ở đó là sai và làm người đọc tưởng phép đo hỏng.
                        has_redis_client = (REPO_DIR / "src" / "infrastructure" / "cache" / "redis.client.ts").exists()
                        if not has_redis_client:
                            print("Redis: commit này không có Redis client (cache chưa tồn tại) — bỏ qua kiểm tra.")
                        else:
                            # Redis kết nối bất đồng bộ sau khi HTTP server đã mở, nên
                            # /health 200 không có nghĩa log đã ghi xong. Chờ tối đa 15s cho
                            # tới khi thấy dòng ready, thay vì đọc log một lần rồi kết luận.
                            for _ in range(150):
                                log_text = LOG_PATH.read_text(encoding="utf-8", errors="replace")
                                if ("Redis connection established and ready" in log_text
                                        or "REDIS_URL is not set" in log_text):
                                    break
                                time.sleep(0.1)

                        if has_redis_client and "Redis connection established and ready" in log_text:
                            print("Redis: đã kết nối và ready ✓")
                        elif has_redis_client and "REDIS_URL is not set" in log_text:
                            print(chr(10).join([
                                "CẢNH BÁO: server báo REDIS_URL không được set.",
                                "  Biến đã có trong Python nhưng không tới được process con.",
                                "  Cache sẽ là no-op và phép so sánh không đo được tác dụng của nó.",
                            ]))
                        else:
                            # chr(10).join thay vì escape xuống dòng trong literal: đây là
                            # chuỗi lồng trong string của builder, escape sẽ bị lớp ngoài
                            # xử lý và làm đứt literal trong notebook.
                            print(chr(10).join([
                                "CẢNH BÁO: không thấy dấu hiệu Redis kết nối trong log.",
                                "  Cache có thể đang là no-op và phép so sánh sẽ không đo được",
                                "  tác dụng của cache. Kiểm tra REDIS_URL và xem server.log.",
                            ]))
                    return
        except Exception:
            time.sleep(1.0)

    print(LOG_PATH.read_text(encoding="utf-8", errors="replace")[-3000:])
    raise SystemExit("Server không trả /health trong 90s.")

start_server()
"""
)

md(
    """
### 3.1 Kiểm tra nhanh endpoint public

Xác nhận các endpoint read-only trả 200 **trước** khi đo, để một lỗi DB/khác cấu hình không bị
báo nhầm thành "chậm".
"""
)

code(
    """
import urllib.request, urllib.error

def probe(path, note=""):
    started = time.perf_counter()
    try:
        request = urllib.request.Request(f"{BASE_URL}{path}", headers={"Accept": "application/json"})
        with urllib.request.urlopen(request, timeout=30) as response:
            response.read()
            ms = (time.perf_counter() - started) * 1000
            print(f"  {response.status}  {ms:7.1f}ms  {path}  {note}")
            return response.status
    except urllib.error.HTTPError as exc:
        ms = (time.perf_counter() - started) * 1000
        print(f"  {exc.code}  {ms:7.1f}ms  {path}  {note}")
        return exc.code
    except Exception as exc:
        print(f"  ERR  {path}  {exc}")
        return None

print("Kiểm tra endpoint:")
statuses = {path: probe(path) for path in ["/health", "/api/movies", "/api/cinemas", "/api/showtimes"]}
for path, status in statuses.items():
    if path != "/health" and status != 200:
        print(f"\\nCẢNH BÁO: {path} trả {status}. Số liệu của endpoint này sẽ không dùng được.")
print("\\nhealth/ready (cần DB):", end=" ")
probe("/health/ready", "(readiness: DB bắt buộc)")
"""
)

md(
    """
## 4. Trước khi đo: hiểu rate limiter

`rate-limit.middleware.ts`:

```text
globalLimiter : 300 request / 15 phút / IP   (mọi /api/*, trừ payment notification)
authLimiter   :   5 request / 60 giây / IP   (login/register/forgot/reset)
seatHoldLimiter:  10 request / 60 giây      (POST /api/bookings/hold)
emailLimiter  :   1 request / 60 giây       (endpoint gửi email)
```

Vì `app.set("trust proxy", 1)`, header `X-Forwarded-For` (1 phần tử) trở thành khoá đếm. Notebook
này dùng pool địa chỉ RFC 5737 (`198.51.100.x`, `203.0.113.x`, `192.0.2.x`) — không thể định
tuyến trên Internet, nên không lẫn với IP thật.

**Toán cho suite mặc định:** 40 IP × 300 = **12 000 request** mỗi scenario trước khi có 429.
Scenario nặng nhất (movies, ~150 rps trong 20s) khoảng **3 000 request** → an toàn.

**Nhưng nếu bạn benchmark một host Render đã deploy:** proxy của Render tự ghi IP thật của bạn vào
`X-Forwarded-For`, nên `trust proxy 1` sẽ lấy **IP egress của bạn**. Khi đó bạn chỉ có **300
request / 15 phút** cho toàn bộ `/api/*`, bất kể notebook xoay IP thế nào. Vì vậy notebook này
mặc định chạy **local**.
"""
)

code(
    """
# Kiểm tra limiter có thực sự gắn trên build này hay không, và đếm còn bao nhiêu.
import http.client

def read_limit_header(ip: str, path: str = "/api/movies"):
    host, _, _ = BASE_URL.replace("http://", "").replace("https://", "").partition("/")
    use_tls = BASE_URL.startswith("https://")
    hostname, _, port_text = host.partition(":")
    port = int(port_text) if port_text else (443 if use_tls else 80)
    connection = (
        http.client.HTTPSConnection(hostname, port, timeout=20)
        if use_tls else http.client.HTTPConnection(hostname, port, timeout=20)
    )
    try:
        connection.request("GET", path, headers={"Accept": "application/json", "X-Forwarded-For": ip})
        response = connection.getresponse()
        header = response.getheader("RateLimit")
        response.read()
        return response.status, header
    finally:
        connection.close()

status, header = read_limit_header("192.0.2.250")
print("status:", status)
print("RateLimit:", header)
if header is None:
    print("\\n=> Build này KHÔNG có global limiter (giống commit trước khi thêm rate limiting).")
    print("   Scenario 'limiter_check' sẽ thấy 320/320 request thành công. Đó là đúng, không phải lỗi.")
else:
    limit = int(header.split("limit=")[1].split(",")[0])
    remaining = int(header.split("remaining=")[1].split(",")[0])
    print(f"\\n=> limiter có hiệu lực: {limit} request/cửa sổ, còn {remaining}.")
    print(f"   Một IP chỉ chịu được {remaining} request nữa trước khi 429.")
"""
)

md(
    """
## 5. Chạy suite đo

`benchmarks/scenarios.json` là **cùng một file** cho cả hai lần chạy — đó là điều kiện để so sánh
công bằng. `bench_runner.py` chạy worker theo `concurrency`, ghi p50/p95/p99 (nearest-rank, giống
`scripts/test-load-scenarios.ts`), phân bố status và `errorCode`, đồng thời sample CPU/RSS của PID
server mỗi 200 ms.

Các scenario mặc định (tất cả **read-only**):

| id | endpoint | tải | mục đích |
|---|---|---|---|
| `health_baseline` | `/health` | 8 worker, 10 s | sàn của harness (không DB) |
| `movies_steady` | `/api/movies` | 16 worker, 20 s | read đơn bảng |
| `cinemas_steady` | `/api/cinemas` | 8 worker, 15 s | read đơn bảng thứ hai |
| `showtimes_steady` | `/api/showtimes` | 8 worker, 15 s | read có join, nặng nhất |
| `mixed_reads` | 3 endpoint | 24 worker, 20 s | **số headline** |
| `limiter_check` | `/api/movies` | 320 request, 1 IP | chứng minh limiter (không phải throughput) |
| `probe_invalid_param` | `/api/showtimes?movieId=…` | 4 worker, 5 s | chi phí middleware (không DB) |
"""
)

code(
    """
# Dùng LABEL đã đặt ở cell cấu hình, không tự suy ra từ REPO_REF: một commit hash
# không nói được đây là "before" hay "after", và tên file kết quả phụ thuộc vào nó.
BENCH_LABEL = LABEL
print("bench label:", BENCH_LABEL)


def find_bench_dir():
    \"\"\"Tìm thư mục chứa bench_runner.py và scenarios.json.

    Harness KHÔNG lấy từ commit đang được đo. Lý do: mốc "before" là một commit cũ,
    trước khi benchmarks/ tồn tại — nếu lấy harness từ mỗi commit thì hai lần chạy dùng
    hai bộ đo khác nhau, và phép so sánh mất ý nghĩa. Harness phải là cùng một bản cho
    cả before lẫn after.

    Thứ tự tìm:
      1. CBS_BENCH_DIR (chỉ định rõ)
      2. /kaggle/input/**/benchmarks  (dataset upload — cách dùng trên Kaggle)
      3. REPO_DIR/benchmarks         (commit hiện tại có thư mục này)
      4. cwd/benchmarks và các thư mục cha
    \"\"\"
    candidates = []

    override = os.environ.get("CBS_BENCH_DIR")
    if override:
        candidates.append(Path(override))

    # Kaggle: dataset/notebook được mount read-only dưới /kaggle/input.
    kaggle_input = Path("/kaggle/input")
    if kaggle_input.exists():
        for child in sorted(kaggle_input.iterdir()):
            candidates.append(child / "benchmarks")
            candidates.append(child)
            # Dataset có thể bọc thêm một cấp thư mục.
            if child.is_dir():
                for grandchild in sorted(child.iterdir()):
                    if grandchild.is_dir():
                        candidates.append(grandchild / "benchmarks")

    candidates.append(REPO_DIR / "benchmarks")

    here = Path.cwd()
    for parent in [here, *here.parents]:
        candidates.append(parent / "benchmarks")

    seen = set()
    for candidate in candidates:
        key = str(candidate)
        if key in seen:
            continue
        seen.add(key)
        if (candidate / "bench_runner.py").exists() and (candidate / "scenarios.json").exists():
            return candidate

    # Nối bằng chr(10): escape xuống dòng trong literal này sẽ bị lớp ngoài xử lý và
    # làm đứt chuỗi khi cell được sinh ra.
    raise SystemExit(
        chr(10).join([
            "Không tìm thấy bench_runner.py + scenarios.json.",
            "Trên Kaggle: upload thư mục benchmarks/ thành một Dataset rồi Add Input,",
            "hoặc đặt env CBS_BENCH_DIR tới thư mục đó.",
            f"Đã thử {len(seen)} đường dẫn, gồm: {[str(c) for c in candidates[:8]]}...",
        ])
    )


# Ghim harness vào WORK_ROOT để before và after chắc chắn dùng cùng một bản.
_source_bench_dir = find_bench_dir()
HARNESS_DIR = WORK_ROOT / "harness"
if HARNESS_DIR.resolve() != _source_bench_dir.resolve():
    if HARNESS_DIR.exists():
        shutil.rmtree(HARNESS_DIR)
    shutil.copytree(_source_bench_dir, HARNESS_DIR)
print("bench harness:", _source_bench_dir)
print("  (đã ghim vào", HARNESS_DIR, "để cả before và after dùng chung)")

BENCH_DIR = HARNESS_DIR
runner = BENCH_DIR / "bench_runner.py"
scenarios_file = BENCH_DIR / "scenarios.json"
assert runner.exists(), f"Thiếu {runner}"
print("bench dir:", BENCH_DIR)

# KHÔNG xoá _ip_ledger.json. File đó ghi những địa chỉ đã dùng trong 15 phút qua, và chính
# nó là thứ giúp lần chạy "after" không rơi vào counter còn sót của lần "before". Nếu limiter
# dùng Redis store, counter tồn tại 15 phút bất kể notebook có xoá file hay không.

print(f"Chạy suite (label={BENCH_LABEL}, pid={SERVER_PID})...\\n")
completed = subprocess.run(
    [
        sys.executable, str(runner), "run",
        "--base-url", BASE_URL,
        "--pid", str(SERVER_PID),
        "--label", BENCH_LABEL,
        "--commit", commit,
        "--scenarios", str(scenarios_file),
        "--out-dir", str(RESULTS_DIR),
    ],
    cwd=REPO_DIR, text=True,
)
assert completed.returncode == 0, f"bench_runner thất bại (rc={completed.returncode})"

latest = max(RESULTS_DIR.glob(f"{BENCH_LABEL}-*.json"), key=lambda p: p.stat().st_mtime)
print("\\nKết quả:", latest)
"""
)

md(
    """
## 6. Bảng tổng hợp

Đọc file JSON vừa tạo và in bảng gọn. Cột `success` **không** tính 429; 429 có cột riêng.
"""
)

code(
    """
import json

document = json.loads(latest.read_text(encoding="utf-8"))

def fmt(value, digits=1):
    return f"{value:,.{digits}f}"

header = f"{'scenario':<22}{'requests':>9}{'rps':>9}{'p50':>8}{'p95':>8}{'p99':>8}{'max':>8}{'2xx':>9}{'429':>7}{'5xx':>6}"
print(header)
print("-" * len(header))
for scenario in document["scenarios"]:
    print(
        f"{scenario['id']:<22}"
        f"{scenario['total']:>9,}"
        f"{fmt(scenario['rps']):>9}"
        f"{fmt(scenario['p50'],0)+'ms':>8}"
        f"{fmt(scenario['p95'],0)+'ms':>8}"
        f"{fmt(scenario['p99'],0)+'ms':>8}"
        f"{fmt(scenario['max'],0)+'ms':>8}"
        f"{scenario['success']:>9,}"
        f"{scenario['rateLimited']:>7,}"
        f"{scenario['serverErrors']:>6,}"
    )

print("\\nCommit:", document["commit"])
print("Sinh lúc:", document["generatedAt"])
print("Môi trường:", document["environment"])

codes = {s["id"]: s["errorCodes"] for s in document["scenarios"] if s["errorCodes"]}
if codes:
    print("\\nerrorCode theo scenario:")
    for key, value in codes.items():
        print(f"  {key}: {value}")
"""
)

md(
    """
## 7. CPU và RAM của process trong lúc chạy

Đây là phần hay bị bỏ sót. CPU được biểu diễn bằng **% của một core** (giống `psutil`): 400% nghĩa
là dùng hết 4 core. Vùng tô màu là thời lượng từng scenario, để thấy scenario nào đẩy CPU lên.

**Cách đọc:**

* `/health` gần như **không** tốn CPU/DB — nó là sàn. Nếu `/health` cũng chậm, nút thắt nằm ở
  harness hoặc mạng, không phải ứng dụng.
* RSS tăng dần rồi **không giảm** qua các scenario là dấu hiệu rò rỉ bộ nhớ hoặc cache tăng
  không giới hạn. RSS tăng rồi đi ngang là bình thường (V8 heap + Prisma pool).
* CPU chạm trần (≥ ~100% × số core) trong khi RPS không tăng nữa = **CPU-bound**; lúc đó thêm
  worker chỉ tăng latency.
"""
)

code(
    """
import matplotlib
# Backend không tương tác: bắt buộc trên Kaggle (headless) và tránh treo khi chạy cell
# không tương tác. Vẫn hiển thị được vì notebook dùng display hook của IPython.
matplotlib.use("Agg")
import matplotlib.pyplot as plt

samples = document["sampling"]["samples"]
if not samples:
    print("Không có mẫu CPU/RSS. Chạy lại cell 5 với --pid hợp lệ.")
else:
    times = [s["tMs"] / 1000.0 for s in samples]
    cpus = [s["cpuPercent"] for s in samples]
    rss = [s["rssMb"] for s in samples]
    cores = cpu_count()

    figure, (axis_cpu, axis_rss) = plt.subplots(2, 1, figsize=(12, 7), sharex=True)

    # Tô nền theo scenario để biết tải nào gây ra đỉnh.
    for scenario in document["scenarios"]:
        start, end = scenario["startedMs"] / 1000.0, scenario["endedMs"] / 1000.0
        for axis in (axis_cpu, axis_rss):
            axis.axvspan(start, end, alpha=0.07, color="tab:blue")
        axis_cpu.text((start + end) / 2, max(cpus) * 1.02, scenario["id"],
                      rotation=90, fontsize=7, ha="center", va="bottom", alpha=0.7)

    axis_cpu.plot(times, cpus, linewidth=1.0, color="tab:red")
    axis_cpu.axhline(100, linestyle="--", linewidth=1, color="grey")
    axis_cpu.axhline(100 * cores, linestyle=":", linewidth=1, color="black")
    axis_cpu.set_ylabel("CPU (% của 1 core)")
    axis_cpu.set_title(
        f"CPU — đỉnh {max(cpus):.0f}% của 1 core ({max(cpus)/cores:.0f}% host, {cores} vCPU)"
    )

    axis_rss.plot(times, rss, linewidth=1.0, color="tab:green")
    axis_rss.set_ylabel("RSS (MB)")
    axis_rss.set_xlabel("thời gian (s)")
    axis_rss.set_title(f"RSS — đầu {rss[0]:.0f} MB, đỉnh {max(rss):.0f} MB, cuối {rss[-1]:.0f} MB")

    plt.tight_layout()
    # Đặt tên theo label: chạy before rồi after mà ghi cùng một file thì lần sau xoá lần
    # trước, và biểu đồ duy nhất còn lại không nói được nó thuộc mốc nào.
    chart_path = WORK_ROOT / f"cpu_ram_{BENCH_LABEL}.png"
    plt.savefig(chart_path, dpi=110)

    # Hiển thị ảnh: IPython nếu có (Kaggle/Jupyter), nếu không thì chỉ lưu file.
    # Không gọi plt.show(): với backend tương tác nó chặn cho tới khi đóng cửa sổ.
    try:
        from IPython.display import Image, display
        display(Image(filename=str(chart_path)))
    except Exception:
        print("(không có IPython display; xem ảnh tại file bên dưới)")
    plt.close("all")
    print("Đã lưu:", chart_path)

    # Tóm tắt định lượng
    print(f"\\nCPU: min {min(cpus):.1f}%  median {sorted(cpus)[len(cpus)//2]:.1f}%  max {max(cpus):.1f}%")
    print(f"RSS: min {min(rss):.1f} MB  max {max(rss):.1f} MB  tăng {max(rss)-min(rss):.1f} MB")

    # So sánh nửa sau của mỗi nửa thời gian, không so điểm đầu với điểm cuối. Lần chạy đầu
    # của Node luôn tăng RSS do JIT + Prisma pool khởi tạo; đó là warm-up, không phải rò rỉ.
    # Rò rỉ thật biểu hiện bằng RSS tiếp tục leo ở nửa sau của timeline.
    if len(rss) >= 20:
        midpoint = len(rss) // 2
        first_half_peak = max(rss[:midpoint])
        second_half_peak = max(rss[midpoint:])
        tail_growth = second_half_peak - first_half_peak
        print(f"RSS nửa đầu đỉnh {first_half_peak:.1f} MB, nửa sau đỉnh {second_half_peak:.1f} MB")
        if tail_growth > max(60.0, first_half_peak * 0.4):
            print(f"CẢNH BÁO: RSS còn tăng {tail_growth:.1f} MB ở nửa sau — nghi rò rỉ.")
        else:
            print("RSS ổn định ở nửa sau (tăng trong nửa đầu là warm-up JIT/connection pool).")
"""
)

md(
    """
## 8. Kết quả này nói gì / không nói gì

### Kết quả khoẻ mạnh trông thế nào

* `success` ≈ `total` ở mọi scenario read-only; `5xx` = 0.
* `p95` không quá ~3× `p50`. Nếu p95/p99 vọt lên 10× p50, có nghĩa một số request phải chờ
  (DB pool, event loop, GC) chứ không phải "máy chậm đều".
* CPU tăng theo tải nhưng **không** chạm trần trước khi RPS bão hoà.
* RSS đi ngang sau khi ổn định (không tăng tuyến tính theo thời gian).
* `mixed_reads` có RPS ≥ `showtimes_steady` (vì có 2 endpoint nhẹ hơn trộn vào).

### Kết quả bất thường

| Dấu hiệu | Nghĩa khả dĩ |
|---|---|
| `429 > 0` ở scenario steady | hết budget IP, hoặc limiter dùng **Redis dùng chung** với người khác |
| `5xx > 0` | lỗi thật — xem `errorCode`, rồi `server.log` |
| p99 ≫ p95 | có hàng đợi/timeout (throttling 100 concurrent, queue 50, timeout 2 s) |
| RPS tăng nhưng latency tăng theo | đã bão hoà; thêm tải không có lợi |
| RSS tăng đơn điệu | rò rỉ hoặc cache unbounded |
| `/health` cũng chậm | harness/mạng/GC, không phải logic nghiệp vụ |

### Điều một instance Kaggle **không thể** cho biết

* **Khả năng scale ngang.** Một process, một DB pool (10 connection trong
  `src/data-access/prisma/client.ts`). Bạn không biết 2 replica có tốt gấp đôi hay không, và
  không thấy tranh chấp Redis/DB giữa các replica.
* **Hành vi dưới tải phân tán thật.** Không có Nginx gatekeeper, không có nhiều IP thật, không có
  `throttlingMiddleware` chạy đa process.
* **Chi phí mạng tới DB.** Trên Kaggle, DB ở xa: mỗi query chịu RTT. Con số p50 ~100 ms cho
  `/api/movies` gần như **toàn bộ là RTT**, không phải CPU xử lý. Vì thế so sánh *trước/sau* vẫn
  hợp lệ (cùng một RTT) nhưng **không** dùng số tuyệt đối để dự đoán production.
* **Số tuyệt đối về RPS.** Chúng phản ánh Kaggle ↔ DB, không phải Render.
"""
)

md(
    """
## 8.5 Đợi hết cửa sổ rate-limit (bỏ qua được)

Redis giữ bộ đếm theo IP trong **15 phút**. Nếu lần chạy trước còn trong cửa sổ đó, các
request sẽ bị 429 vì lý do lịch sử chứ không phải vì code — đúng loại nhiễu làm hỏng phép
so sánh.

Chạy cell dưới **trước lần đo thứ hai**. Nó tự tính thời gian còn lại từ file kết quả gần
nhất, in đếm ngược, rồi tự hết giờ khi đến lượt. Bạn không phải canh.

Đặt `CBS_SKIP_COOLDOWN=1` để bỏ qua (chỉ nên làm khi đã giảm `ipsPerScenario` đủ nhỏ để
không chạm ngưỡng).
"""
)

code(
    """
# 8.5 Đợi hết cửa sổ limiter trước lần đo tiếp theo.
#
# Việc này không bắt buộc nếu dải IP còn dư: 762 địa chỉ, 20 × 7 = 140 mỗi lần chạy, nên
# năm lần chạy liên tiếp vẫn không tái sử dụng địa chỉ nào. Nhưng cái đáng chờ không chỉ
# là IP: TiDB và Upstash cũng cần lắng sau một đợt tải, và đợi trong cùng một cửa sổ đo
# giúp before/after chịu cùng điều kiện mạng.

COOLDOWN_SECONDS = int(os.environ.get("CBS_COOLDOWN_SECONDS", str(16 * 60)))
SKIP_COOLDOWN = os.environ.get("CBS_SKIP_COOLDOWN") == "1"

existing = sorted(RESULTS_DIR.glob("*.json"), key=lambda p: p.stat().st_mtime)

if SKIP_COOLDOWN:
    print("Bỏ qua cooldown (CBS_SKIP_COOLDOWN=1).")
elif not existing:
    print("Chưa có lần chạy nào trước đó — không cần đợi. Chạy cell 1 → 7 để đo.")
else:
    last = existing[-1]
    age = time.time() - last.stat().st_mtime
    remaining = max(0.0, COOLDOWN_SECONDS - age)

    print(f"Lần chạy trước: {last.name}")
    print(f"  cách đây {age/60:.1f} phút  |  cần đợi {remaining/60:.1f} phút  |  tổng {COOLDOWN_SECONDS/60:.0f} phút")

    if remaining <= 0:
        print("\\nĐã đủ thời gian. Chạy cell 1 → 7 cho lần đo tiếp theo.")
    else:
        # Hiện đếm ngược mỗi giây để biết cell còn sống, không phải treo.
        started = time.time()
        try:
            while True:
                left = remaining - (time.time() - started)
                if left <= 0:
                    break
                mins, secs = divmod(int(left), 60)
                sys.stdout.write(f"\\r  còn {mins:02d}:{secs:02d} ... ")
                sys.stdout.flush()
                time.sleep(1)
            sys.stdout.write("\\r" + " " * 40 + "\\r")
            sys.stdout.flush()
            print("Đã đủ thời gian. Chạy cell 1 → 7 cho lần đo tiếp theo.")
        except KeyboardInterrupt:
            # Dừng giữa chừng không phải lỗi: người dùng có thể chủ động chạy sớm.
            print("\\nĐã dừng đợi (Ctrl-C). Chạy tiếp cell 1 → 7 nếu bạn chấp nhận rủi ro nhiễu.")
"""
)

md(
    """
## 9. So sánh trước / sau

Có hai cách, chọn theo câu hỏi của bạn.

### Cách A — cùng notebook, đổi `REPO_REF` (khuyến nghị)

1. Chạy cell 1–7 với `REPO_REF="<commit-cu>"`, `LABEL="before"`.
2. Chạy **cell 8.5** để đợi hết cửa sổ limiter (tự đếm ngược, không phải canh).
3. Chạy lại cell 1–7 với `REPO_REF="d9c1b97"`, `LABEL="after"`.
4. Chạy cell 9.1 để in bảng so sánh.

Điều kiện: commit cũ phải **build được** và **chạy được với schema DB hiện tại**. Với repo này:

| Commit | Dùng được? | Vì sao |
|---|---|---|
| `phase-1-baseline` (29d57ba, 2026-10-23) | **Không** | `src/data-access/prisma/client.ts` chưa có TLS cho TiDB → mọi query vào TiDB Cloud timeout 30 s (`P2039`). |
| `99a7c56` (2026-10-27) | **Có** | Có TLS; có composite index; **chưa** có rate limiting, Redis cache, throttling. Đây là "before" tốt. |
| `999ff0a` … `d7d829f` | Có | Bắt đầu có limiter → `limiter_check` đổi kết quả, xem cột 429. |

`99a7c56` đọc được DB hiện tại vì 3 migration sau đó chỉ **thêm** bảng/cột nullable; endpoint
read-only (`Movie`, `Cinema`, `Showtime`) không đổi cột nào mà code cũ cần. Đã kiểm chứng: build
`99a7c56`, chạy với TiDB hiện tại, `/api/movies` `/api/cinemas` `/api/showtimes` đều 200.

### Cách B — benchmark host Render đã deploy

Đặt `CBS_BASE_URL=https://<host>` và **bỏ qua** cell 3 (không khởi động server local). Chỉ chạy
`bench_runner.py` với `--base-url`. Giới hạn: **300 request / 15 phút** cho `/api/*` (xem mục 4),
trừ khi bạn tắt limiter ở server hoặc chấp nhận đo 429.
"""
)

code(
    """
# 9.1 So sánh hai file kết quả trong RESULTS_DIR.
BEFORE_LABEL = os.environ.get("CBS_BEFORE_LABEL", "before")
AFTER_LABEL = os.environ.get("CBS_AFTER_LABEL", "after")


def newest(label):
    candidates = sorted(RESULTS_DIR.glob(f"{label}-*.json"), key=lambda p: p.stat().st_mtime)
    return candidates[-1] if candidates else None


before_file, after_file = newest(BEFORE_LABEL), newest(AFTER_LABEL)

# Nếu không tìm thấy đúng label, thử dùng hai file mới nhất bất kể tên. Lần chạy đầu
# thường đặt label mặc định ("run"), và bắt người dùng đoán đúng tên file là không cần
# thiết khi thư mục chỉ có hai kết quả.
if not (before_file and after_file):
    all_files = sorted(RESULTS_DIR.glob("*.json"), key=lambda p: p.stat().st_mtime)
    if len(all_files) >= 2:
        before_file, after_file = all_files[0], all_files[-1]
        print(f"Không thấy label {BEFORE_LABEL!r}/{AFTER_LABEL!r}; dùng hai file mới nhất.")
        print("  before:", before_file.name, "->", "after:", after_file.name)

print("before:", before_file)
print("after :", after_file)

if before_file and after_file:
    completed = subprocess.run(
        [sys.executable, str(runner), "compare", str(before_file), str(after_file)],
        cwd=REPO_DIR, text=True,
    )
    if completed.returncode != 0:
        print("compare thất bại (rc=", completed.returncode, ")")
else:
    found = sorted(p.name for p in RESULTS_DIR.glob("*.json"))
    print("\\nChưa đủ hai lần chạy. Hiện có", len(found), "file:", found)
    print("Chạy lại cell 1 → 8 với REPO_REF/LABEL khác (before), rồi với after.")
"""
)

md(
    """
## 10. Teardown (bắt buộc)

Cell này dừng server. Chạy nó **kể cả khi notebook lỗi giữa đường** — nếu không, process Node
vẫn giữ port 3000 ở lần chạy sau.

Trong Kaggle, "Run All" sẽ bỏ qua cell nếu một cell trước raise. Vì vậy:
`Runtime > Restart & Clear Output` trước mỗi lần chạy mới, hoặc bấm vào cell này và Shift+Enter.
"""
)

code(
    """
stop_server()

# Kiểm tra cổng đã được giải phóng.
import socket
with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as probe_socket:
    probe_socket.settimeout(2)
    still_open = probe_socket.connect_ex(("127.0.0.1", PORT)) == 0
print("port", PORT, "= còn mở" if still_open else "= đã đóng")
if still_open:
    print("CẢNH BÁO: vẫn còn process giữ port. Kiểm tra bằng: !ps aux | grep server.js")
"""
)

md(
    """
## Phụ lục — chạy scenario ghi dữ liệu (không khuyến nghị)

`scenarios.json` có mục `writeScenarios` **bị tắt**. Chúng tạo dữ liệu thật (giữ ghế, booking).
Chỉ bật khi:

* `DATABASE_URL` trỏ tới DB tạm/bản sao, **không** phải production;
* bạn hiểu `seatHoldLimiter` chỉ cho 10 lần/phút/user và cần JWT;
* bạn truyền `--allow-risky` cho `bench_runner.py`.

Nếu DB là TiDB production dùng chung, **đừng** chạy. Ghế bị HELD sẽ ảnh hưởng người dùng thật.
"""
)


def build_notebook(path: Path) -> None:
    notebook = {
        "cells": CELLS,
        "metadata": {
            "kernelspec": {
                "display_name": "Python 3",
                "language": "python",
                "name": "python3",
            },
            "language_info": {
                "name": "python",
                "version": "3.11",
                "mimetype": "text/x-python",
                "file_extension": ".py",
            },
            "kaggle": {"accelerator": "none", "dataSources": [], "isGpuEnabled": False},
        },
        "nbformat": 4,
        "nbformat_minor": 5,
    }
    path.write_text(json.dumps(notebook, indent=1, ensure_ascii=False) + "\n", encoding="utf-8")
    print(f"wrote {path} ({len(CELLS)} cells)")


if __name__ == "__main__":
    build_notebook(Path(__file__).with_name("load_benchmark.ipynb"))
