# Benchmark — load, CPU và RAM

Đo **thông lượng, độ trễ, CPU và RAM** của backend Cinema Booking System, để so sánh **trước và
sau** khi tối ưu. Thiết kế để chạy trên Kaggle (không Docker, không MySQL/Redis cài sẵn).

Đọc hết mục **An toàn** trước khi chạy bất cứ điều gì.

> **Tìm tài liệu kiểm thử?** File này chỉ nói về **hiệu năng** (RPS, latency, CPU/RAM).
> Danh sách toàn bộ test đúng/sai — circuit breaker, retry, tranh chấp ghế, outbox, toàn vẹn
> dữ liệu — nằm ở **[TESTING.md](TESTING.md)**, có mục lục và bảng tổng hợp.

---

## Mục lục

- [Nội dung thư mục](#nội-dung-thư-mục)
- [Đo cái gì](#đo-cái-gì)
- [Chạy trên Kaggle](#chạy-trên-kaggle)
  - [Vì sao phải upload `benchmarks/` thành Dataset](#vì-sao-phải-upload-benchmarks-thành-dataset)
  - [Các bước](#các-bước)
- [⚠️ An toàn — đọc trước](#an-toàn--đọc-trước)
  - [1. Không bao giờ trỏ `DATABASE_URL` vào production để chạy scenario ghi](#1-không-bao-giờ-trỏ-databaseurl-vào-production-để-chạy-scenario-ghi)
  - [1b. Cách an toàn nhất: dựng database bench riêng](#1b-cách-an-toàn-nhất-dựng-database-bench-riêng)
  - [2. Rate limiting sẽ bóp méo phép đo nếu không xử lý](#2-rate-limiting-sẽ-bóp-méo-phép-đo-nếu-không-xử-lý)
  - [3. Một instance Kaggle không nói được gì về scale ngang](#3-một-instance-kaggle-không-nói-được-gì-về-scale-ngang)
- [Kết quả khoẻ mạnh vs bất thường](#kết-quả-khoẻ-mạnh-vs-bất-thường)
- [Endpoint public (không cần JWT)](#endpoint-public-không-cần-jwt)
- [So sánh trước / sau: commit nào dùng được](#so-sánh-trước--sau-commit-nào-dùng-được)
- [Giới hạn đã biết](#giới-hạn-đã-biết)
  - [Về việc đợi giữa hai lần chạy](#về-việc-đợi-giữa-hai-lần-chạy)
- [Kết quả chính - Kaggle 2026-12-07, Redis bật](#kết-quả-chính---kaggle-2026-12-07-redis-bật)
  - [Bảng so sánh](#bảng-so-sánh)
  - [Ba kết luận, kèm bằng chứng](#ba-kết-luận-kèm-bằng-chứng)
  - [CPU: nút thắt là mạng, không phải tính toán](#cpu-nút-thắt-là-mạng-không-phải-tính-toán)
  - [RSS: tăng nhẹ, không rò rỉ](#rss-tăng-nhẹ-không-rò-rỉ)
  - [Một outlier đáng điều tra](#một-outlier-đáng-điều-tra)
- [Kết quả tham chiếu phụ (máy dev 12 vCPU)](#kết-quả-tham-chiếu-phụ-máy-dev-12-vcpu)

---

## Nội dung thư mục

| File | Mục đích |
|---|---|
| `load_benchmark.ipynb` | Notebook Kaggle: cài đặt → build → bật server → đo → vẽ CPU/RAM → teardown. |
| `build_notebook.py` | Sinh ra file `.ipynb`. Sửa notebook bằng cách sửa file này rồi chạy lại — diff sẽ đọc được, và JSON notebook không bị hỏng. |
| `bench_runner.py` | Engine đo. Chạy độc lập được: `python benchmarks/bench_runner.py run …` / `compare …`. |
| `scenarios.json` | Danh sách endpoint và tham số tải. **Cùng một file cho cả hai lần chạy** — đây là điều kiện để so sánh công bằng. |
| `provision_bench_db.ts` | Tạo database `cinema_bench` riêng trên cùng cluster để đo mà không đụng production. |
| `TESTING.md` | **Toàn bộ test đúng/sai của dự án** — không phải hiệu năng. Có bảng tổng hợp và mục lục riêng. |
| `results/2026-12-07-kaggle-redis/` | **Lần chạy hợp lệ** — xem [Kết quả chính](#kết-quả-chính---kaggle-2026-12-07-redis-bật). |
| `results/2026-12-07-kaggle/` | Lần chạy đầu, **không dùng được** vì Redis bị tắt — giữ lại kèm giải thích để làm bằng chứng. |

> **Kết quả tóm tắt:** cache-aside + rate limiting cho `mixed_reads` **+530% RPS** và p50
> **−67%**, `showtimes` **+381%**. Hiệu suất dùng concurrency từ **41% lên 86%**. Đọc phần
> [Kết quả chính](#kết-quả-chính---kaggle-2026-12-07-redis-bật) để biết con số nào dùng được và
> con số nào chỉ là khoảng cách địa lý của Kaggle.

---

## Đo cái gì

Mỗi scenario báo cáo:

- **total / RPS** — số request và thông lượng thực tế.
- **p50 / p95 / p99 / max latency** — percentile kiểu nearest-rank, cùng công thức với
  `scripts/test-load-scenarios.ts`.
- **status distribution** — 200/4xx/5xx tách riêng.
- **errorCode distribution** — ví dụ `RATE_LIMIT_EXCEEDED`, `VALIDATION_ERROR`, `ROUTE_NOT_FOUND`.
- **max requests per client IP** — để biết scenario có vượt budget rate limit hay không.

Trong lúc chạy, một thread riêng sample **CPU% và RSS** của PID server mỗi 200 ms; notebook vẽ hai
biểu đồ theo thời gian và tô nền theo từng scenario.

CPU được biểu diễn bằng **% của một core** (giống `psutil`). Trên máy 4 vCPU, `400%` = dùng hết
máy.

---

## Chạy trên Kaggle

### Vì sao phải upload `benchmarks/` thành Dataset

Notebook clone repo tại `REPO_REF` để đo code của commit đó. Nhưng mốc "before" là một commit
**cũ hơn thời điểm `benchmarks/` được commit** — nên nếu lấy harness từ repo vừa clone, lần chạy
"before" sẽ không có `bench_runner.py`.

Quan trọng hơn: harness phải là **cùng một bản** cho cả before và after. Đo hai commit khác nhau
bằng hai bộ đo khác nhau thì phép so sánh mất ý nghĩa. Vì vậy notebook tìm harness **bên ngoài
repo** và ghim nó vào `WORK_ROOT/harness` trước khi chạy.

### Các bước

1. **Upload `benchmarks/` thành Kaggle Dataset.**
   Kaggle → Datasets → New Dataset → upload thư mục `benchmarks/` (đặt tên bất kỳ, ví dụ
   `cbs-benchmark`). Cấu trúc sau khi upload:
   ```
   /kaggle/input/cbs-benchmark/benchmarks/bench_runner.py
   /kaggle/input/cbs-benchmark/benchmarks/scenarios.json
   ```
2. Trong notebook: **Add Input →** chọn dataset vừa upload. Notebook tự dò `/kaggle/input/**/benchmarks`.

   Nếu để ở chỗ khác, đặt env `CBS_BENCH_DIR` trỏ thẳng tới thư mục chứa `bench_runner.py`.

3. **Add-ons → Secrets →** thêm `DATABASE_URL` và attach vào notebook.
   ⚠️ Ô **Value** chỉ chứa chuỗi `mysql://...` — **không** kèm `DATABASE_URL=` và **không** có
   dấu nháy. Copy nguyên dòng từ file `.env` là lỗi phổ biến nhất; notebook có sửa tự động,
   nhưng nên nhập đúng ngay từ đầu.

4. Mở `load_benchmark.ipynb`, sửa:
   - `REPO_REF` — commit cần đo (`99a7c56` cho before, `d9c1b97` cho after).
   - `CBS_LABEL` (env) — nhãn cho lần chạy.

5. **Run All**. Cell teardown phải chạy kể cả khi có cell lỗi.

Chạy lại lần hai với `REPO_REF` khác và label khác, rồi chạy cell so sánh để in bảng.

Chạy engine trực tiếp, không qua notebook:

```bash
python benchmarks/bench_runner.py run \
  --base-url http://127.0.0.1:3000 --pid <server-pid> \
  --label after --commit $(git rev-parse HEAD) \
  --out-dir benchmarks/results

python benchmarks/bench_runner.py compare \
  benchmarks/results/before-*.json benchmarks/results/after-*.json
```

---

## ⚠️ An toàn — đọc trước

### 1. Không bao giờ trỏ `DATABASE_URL` vào production để chạy scenario ghi

Notebook mặc định **chỉ gọi endpoint read-only**. Nhưng nếu bạn bật `writeScenarios` trong
`scenarios.json`, các request sẽ tạo booking và **giữ ghế thật**. Trên TiDB production dùng chung,
điều đó ảnh hưởng người dùng thật.

Dùng bản sao DB, hoặc chỉ chạy read-only. Notebook in cảnh báo nếu host trông giống production
(`prod` + `tidbcloud`).

Ngay cả read-only cũng tạo tải lên DB production. Đừng chạy suite dài vào giờ cao điểm.

### 1b. Cách an toàn nhất: dựng database bench riêng

`provision_bench_db.ts` tạo một database anh em trên **cùng cluster** — cùng region nên RTT
không đổi, phép so sánh before/after vẫn công bằng, nhưng tách hẳn khỏi dữ liệu thật.

```bash
# Xem trước, không ghi gì
npx tsx benchmarks/provision_bench_db.ts

# Tạo thật: CREATE DATABASE + prisma migrate deploy + copy dữ liệu
npx tsx benchmarks/provision_bench_db.ts --apply
```

Script làm ba việc: tạo `cinema_bench` với charset khớp bản gốc, chạy `prisma migrate deploy`
để schema **đúng y như code đang test**, rồi copy dữ liệu bằng `INSERT ... SELECT` — câu lệnh
chạy bên trong TiDB nên 28k dòng `showtime_seats` không phải truyền qua máy bạn.

Đổi tên database bằng `BENCH_DB_NAME`; dựng lại từ đầu bằng `--force` (xoá database cũ).

Sau đó dùng chuỗi kết nối trỏ vào `cinema_bench` làm Kaggle Secret. Script chỉ in URL đã che
credential — đừng dán chuỗi thật vào notebook cell hay file commit.

### 2. Rate limiting sẽ bóp méo phép đo nếu không xử lý

`src/api/middlewares/rate-limit.middleware.ts`:

| Limiter | Giới hạn | Áp dụng cho |
|---|---|---|
| `globalLimiter` | **300 request / 15 phút / IP** | mọi `/api/*` (trừ payment callback) |
| `authLimiter` | 5 request / 60 giây / IP | login, register, forgot/reset password |
| `seatHoldLimiter` | 10 request / 60 giây / user | `POST /api/bookings/hold` |
| `emailLimiter` | 1 request / 60 giây | endpoint gửi email |

Benchmark ngây thơ sẽ nhận 429 sau 300 request và "đo" limiter thay vì đo ứng dụng.

Cách notebook xử lý:

- `app.set("trust proxy", 1)` khiến phần tử cuối của `X-Forwarded-For` trở thành khoá đếm.
  Engine luân chuyển **40 IP tổng hợp** mỗi scenario, lấy từ dải tài liệu RFC 5737
  (`198.51.100.x`, `203.0.113.x`, `192.0.2.x`) — không thể định tuyến trên Internet nên không lẫn
  với IP thật.
- **40 × 300 = 12 000 request** mỗi scenario trước khi có 429. Scenario nặng nhất (~150 rps × 20 s
  ≈ 3 000 request) nằm dưới ngưỡng.
- **429 được đếm riêng**, không bao giờ cộng vào `success`.
- Một scenario `limiter_check` **cố ý** vượt budget của một IP, để chứng minh limiter chạy. Kết quả
  đúng là ~299 × 200 rồi phần còn lại 429.
- Engine ghi `_ip_ledger.json`: địa chỉ đã dùng sẽ bị tránh trong 15 phút tiếp theo, vì limiter
  Redis giữ counter suốt cửa sổ đó. Hai lần chạy liền nhau không giẫm chân nhau.

**Nếu bạn benchmark host Render đã deploy, những điều trên không giúp được.** Proxy của Render ghi
IP thật của bạn vào `X-Forwarded-For`, nên `trust proxy 1` lấy **IP egress của bạn** và bạn chỉ có
**300 request / 15 phút** cho `/api/*`. Muốn đo remote cho tử tế, phải tắt limiter ở server (biến
môi trường) hoặc chấp nhận rằng mọi số liệu sau 300 request là 429.

### 3. Một instance Kaggle không nói được gì về scale ngang

Notebook chạy **một** process Node, **một** DB pool (10 connection trong
`src/data-access/prisma/client.ts`). Vì thế:

- RPS tuyệt đối phản ánh **Kaggle ↔ DB**, không phải Render. Trên Kaggle DB ở xa: p50 ~100 ms cho
  `/api/movies` gần như toàn bộ là RTT mạng, không phải CPU xử lý.
- Không thấy tranh chấp giữa nhiều replica (Redis, DB lock, `throttlingMiddleware` đa process).
- Không có Nginx gatekeeper như production.

**So sánh before/after vẫn hợp lệ** vì cả hai chịu cùng RTT và cùng một DB — nhưng đừng dùng số
tuyệt đối để dự đoán production.

---

## Kết quả khoẻ mạnh vs bất thường

**Khoẻ mạnh:**

- `success` ≈ `total` ở mọi scenario read-only, `5xx` = 0.
- `p95` không quá ~3× `p50`. p95/p99 vọt 10× p50 nghĩa là có hàng đợi/timeout (throttling cho phép
  100 request đồng thời, queue 50, timeout 2 s).
- CPU tăng theo tải nhưng **không** chạm trần trước khi RPS bão hoà.
- RSS đi ngang ở nửa sau của timeline (tăng ở nửa đầu là JIT + Prisma pool khởi tạo).
- `mixed_reads` có RPS ≥ `showtimes_steady`.

**Bất thường:**

| Dấu hiệu | Nguyên nhân khả dĩ |
|---|---|
| `429 > 0` ở scenario steady | hết budget IP, hoặc limiter Redis dùng chung với người khác |
| `5xx > 0` | lỗi thật — xem `errorCode`, rồi `server.log` |
| p99 ≫ p95 | request phải xếp hàng (throttling) hoặc DB pool cạn |
| RPS tăng, latency tăng theo | đã bão hoà |
| RSS tăng đơn điệu suốt timeline | rò rỉ bộ nhớ hoặc cache không giới hạn |
| `/health` cũng chậm | harness/mạng/GC, không phải logic nghiệp vụ |

---

## Endpoint public (không cần JWT)

Đọc từ `src/api/routes/*.ts`:

| Method | Path | Ghi chú |
|---|---|---|
| GET | `/health` | liveness; miễn gatekeeper, rate limit, throttling |
| GET | `/health/ready` | readiness; **gọi DB**, trả 503 nếu DB/Redis không sẵn sàng |
| GET | `/api/movies` | danh sách phim |
| GET | `/api/movies/:id` | chi tiết phim (cần UUID hợp lệ) |
| GET | `/api/cinemas`, `/api/cinema` | danh sách rạp (hai mount point, cùng router) |
| GET | `/api/cinemas/:id` | chi tiết rạp |
| GET | `/api/showtimes` | danh sách suất chiếu (join Movie/Room) |
| GET | `/api/showtimes/:id` | chi tiết suất chiếu |
| GET | `/api/showtimes/:id/seats` | sơ đồ ghế |
| POST | `/api/payments/vnpay/ipn`, `/vnpay/return`, `/sepay/webhook` | callback provider; **miễn** global limiter và throttling, xác thực bằng chữ ký HMAC |

Mọi route `/api/rooms`, `/api/seats` yêu cầu **ADMIN**. `/api/bookings/*` yêu cầu JWT.
`/api/auth/*` là public nhưng có `authLimiter` (5/phút).

Benchmark chỉ dùng `/health`, `/api/movies`, `/api/cinemas`, `/api/showtimes`.

---

## So sánh trước / sau: commit nào dùng được

Đã kiểm chứng bằng cách build và chạy thật từng commit với TiDB hiện tại:

| Commit | Dùng được? | Bằng chứng |
|---|---|---|
| `phase-1-baseline` (29d57ba, 2026-10-23) | **Không** | `src/data-access/prisma/client.ts` thời điểm đó chưa có TLS. Chạy với TiDB Cloud: mọi query timeout 30 s, `P2039 pool timeout`, `/api/movies` trả **500 sau 60 s**. |
| `99a7c56` (2026-10-27) | **Có — "before" tốt nhất** | Có TLS (commit này chính là bản fix TLS). Có composite index. **Chưa** có rate limiting, Redis cache, throttling, gatekeeper. `/api/movies`, `/api/cinemas`, `/api/showtimes` đều trả 200. |
| `999ff0a` (2026-11-09) | Có | Bắt đầu có `globalLimiter` + Redis cache. `limiter_check` bắt đầu thấy 429. |
| `d7d829f` (2026-11-15) | Có | Thêm gatekeeper + throttling. |

**Vì sao `99a7c56` tương thích schema hiện tại:** ba migration sau đó chỉ **thêm** bảng mới
(`reservations`, `checkout_keys`, `payment_events`, `outbox_messages`) và cột nullable
(`reservation_id`, `owner_booking_id`, `checkout_url`, …). Các cột mà code cũ SELECT
(`Movie`, `Cinema`, `Showtime`, `ShowtimeSeat`) không bị đổi tên hay xoá. Prisma client của
`99a7c56` chỉ SELECT những cột nó biết, nên cột thừa không gây lỗi.

**Cảnh báo:** nếu commit "before" của bạn **cũ hơn `99a7c56`**, bạn sẽ phải vá TLS cho
`src/data-access/prisma/client.ts` trong bản checkout tạm (không sửa repo), hoặc trỏ vào DB
localhost. Nếu commit đó cũ hơn migration nào có `MODIFY COLUMN` không tương thích, nó có thể
**không đọc được** dữ liệu hiện tại — khi đó chỉ còn cách (a) benchmark host Render đã deploy, hoặc
(b) snapshot DB về đúng thời điểm commit.

---

## Giới hạn đã biết

1. **Rate limit** — xem mục An toàn. Số liệu remote bị chặn ở 300 request / 15 phút.
2. **Một process** — không đo scale ngang, không đo tranh chấp đa replica. Deployment thật chạy
   `numInstances: 2` (xem `render.yaml`), nên concurrency thực tế giữa hai process **không** được
   đo ở đây.
3. **RTT mạng tới DB và Redis chi phối latency.** Trên Kaggle mỗi lượt tới Upstash ≈ 223 ms và
   tới TiDB ≈ 794 ms (suy ra từ lần chạy 2026-12-07). Đó là khoảng cách địa lý, **không** phải CPU
   của Express. Mọi con số tuyệt đối trong bảng kết quả phải đọc theo tinh thần này; chỉ chiều và
   tỉ lệ cải thiện là dùng được.
4. **Redis phải bật thì phép so sánh mới có ý nghĩa.** Cache-aside là thứ được thêm vào giữa
   hai mốc. `RedisCacheService.get()` trả `null` khi không có client, nên tắt Redis khiến **cả
   before lẫn after** truy vấn DB mỗi request — đo như vậy chỉ thấy RTT tới TiDB, không thấy tác
   dụng của cache.

   Notebook **từ chối khởi động** nếu thiếu `REDIS_URL`. Muốn chủ động đo đường không-cache thì
   đặt `CBS_NO_REDIS=1`, và kết quả phải được đọc là "không có cache", không phải "cache không
   giúp gì".
5. **Background workers** (`server.ts`) chạy cùng process: booking expiration (30 s), outbox (5 s),
   hai payment reconciler (30 s). Chúng gọi DB định kỳ và tạo nhiễu nền — có thật, và có ở cả hai
   lần chạy, nên so sánh vẫn công bằng.
6. **Cold start:** Prisma client và connection pool ấm dần trong vài giây đầu. Engine gửi
   `warmupRequests` (mặc định 3–6) trước khi đo và **loại** chúng khỏi kết quả.
7. **Harness phải là bản mới nhất.** Lần chạy 2026-12-07 dùng dataset `hezu06/benchmarks` upload
   **trước** khi `ipsPerScenario` giảm 40 → 20, nên file JSON ghi `ipsPerScenario: 40`. Không gây
   cảnh báo ở lần đó chỉ vì hai lần đo cách nhau 20 phút. **Upload lại dataset** trước lần chạy
   tới, nếu không chạy hai lần liên tiếp sẽ gặp lại `IP ADDRESS SPACE EXHAUSTED`.

### Về việc đợi giữa hai lần chạy

`scenarios.json` đặt `ipsPerScenario = 20`, tức 140 địa chỉ mỗi lần chạy trên tổng 762. Năm lần
chạy liên tiếp vẫn không tái sử dụng địa chỉ nào, nên **không cần đợi chỉ vì rate limit**.

Tuy vậy cell 8.5 vẫn đợi (mặc định 16 phút) trước lần đo thứ hai, vì hai lý do khác:

- TiDB và Upstash cần lắng sau một đợt tải; đo ngay có thể thấy latency cao hơn do hàng đợi
  connection chưa rút hết.
- Before và after nên chịu cùng điều kiện mạng. Hai lần cách nhau vài phút có thể rơi vào hai
  trạng thái mạng khác nhau, và chênh lệch khi đó là nhiễu.

Cell tự tính thời gian còn lại từ file kết quả gần nhất và đếm ngược, không phải canh. Bỏ qua
bằng `CBS_SKIP_COOLDOWN=1` nếu bạn biết mình đang làm gì.

---

## Kết quả chính - Kaggle 2026-12-07, Redis bật

Đây là lần chạy **hợp lệ đầu tiên**: Redis kết nối được, server do chính notebook khởi động
(`health` sẵn sàng sau 1.0 s, không phải 0.0 s như khi một process cũ còn giữ port), và hai lần
đo cách nhau 19 phút 49 giây.

Dữ liệu gốc: [`results/2026-12-07-kaggle-redis/`](results/2026-12-07-kaggle-redis/)
(`before-20261207-094254.json`, `after-20261207-100242.json`).

```
Môi trường : Kaggle 4 vCPU / 31 GB, Node v22.23.4
before     : 99a7c56   (chưa có cache, limiter, throttling)
after      : d9c1b97   (có cache-aside + rate limiting)
Redis      : Upstash, kết nối thành công
```

> ### ⚠️ Đọc con số tuyệt đối cho đúng
>
> **Đây là số đo trên Kaggle, không phải số tuyệt đối của hệ thống.** Kaggle đặt xa cả Upstash
> lẫn TiDB Cloud, nên mỗi round-trip mạng tốn hàng trăm mili-giây:
>
> | Đường đi | p50 đo được |
> |---|---|
> | 1 lượt tới Redis (Upstash) | **~223 ms** |
> | 1 lượt tới DB (TiDB) | **~794 ms** |
>
> Vì thế `441 ms` cho một lần đọc *cache hit* là con số của **khoảng cách địa lý**, không phải
> của code. Trên production (Render Singapore → Upstash Singapore → TiDB Singapore) mỗi lượt chỉ
> vài mili-giây và mọi giá trị tuyệt đối sẽ khác hoàn toàn.
>
> **Cái dùng được là chiều và độ lớn tương đối của cải thiện** — chúng đo *tỉ lệ*, ít phụ thuộc
> khoảng cách.

### Bảng so sánh

| Scenario | conc | RPS before → after | p50 before → after | p95 before → after | 429 |
|---|---|---|---|---|---|
| `health_baseline` | 8 | 2 231 → 2 053 (**−8%**) | 3 → 3 ms | 6.7 → 6.9 ms | 0 / 0 |
| `movies_steady` | 16 | 15.7 → **31.9 (+104%)** | 794 → **441 ms (−44%)** | 1 356 → **445 ms (−67%)** | 0 / 0 |
| `cinemas_steady` | 8 | 11.4 → **16.3 (+42%)** | 459 → 440 ms (−4%) | 517 → **445 ms (−14%)** | 0 / 0 |
| `showtimes_steady` | 8 | 2.9 → **13.9 (+381%)** | 1 608 → **492 ms (−69%)** | 2 003 → **655 ms (−67%)** | 0 / 0 |
| `mixed_reads` | 24 | 7.3 → **46.0 (+530%)** | 1 349 → **446 ms (−67%)** | 4 319 → **474 ms (−89%)** | 0 / 0 |
| `limiter_check` | 4 | 6.7 → 9.4 | 652 → 441 ms | 723 → 442 ms | 0 / **21** |
| `probe_invalid_param` | 4 | 1 547 → 17.9 (**−99%**) | 2 → **223 ms** | 4.4 → 223 ms | 0 / 0 |

CPU đỉnh 173% của một core (≈43% host 4 vCPU) ở **cả hai** bên. RSS đỉnh 268 → 325 MB.

### Ba kết luận, kèm bằng chứng

**1. Cache hoạt động thật — bằng chứng là độ ổn định, không phải tốc độ.**

| | p50 → p95 (before) | p50 → p95 (after) |
|---|---|---|
| `movies` | 794 → 1 356 ms (**+71%**) | 441 → 445 ms (**+1%**) |
| `cinemas` | 459 → 517 ms (+13%) | 440 → 445 ms (+1%) |

Ở `after`, p95 chỉ cao hơn p50 **1%**. Đó là dấu hiệu của cache hit: mọi request đi cùng một
đường, cùng chi phí. Ở `before`, p95 cao hơn 71% — biến thiên của một query DB thật. Nếu cache
không hoạt động, `after` sẽ có biến thiên giống `before`.

**2. Throughput tăng vì concurrency được dùng hiệu quả hơn, không phải vì CPU nhanh hơn.**

Hiệu suất dùng concurrency = `RPS thực / (concurrency ÷ p50)`:

| Scenario | before | after |
|---|---|---|
| `movies_steady` | 78% | **88%** |
| `cinemas_steady` | 66% | **90%** |
| `showtimes_steady` | 58% | **86%** |
| `mixed_reads` | **41%** | **86%** |

`mixed_reads` từ 41% lên 86%: trước đây mỗi worker phải chờ DB với thời gian biến động mạnh
(p95 = 4 319 ms gấp 3.2× p50), nên phần lớn thời gian worker ngồi không. Latency ổn định làm
cùng số worker đó phục vụ được nhiều request hơn gấp đôi.

Đây là chỉ số nên trích dẫn nhất, vì nó là **tỉ lệ** nên không bị ảnh hưởng bởi khoảng cách
địa lý.

**3. Cái giá phải trả là một network hop mới tới Redis — thấy rõ ở `probe_invalid_param`.**

```
before: 2 ms      →  after: 223 ms     (chậm ~111×)
```

Endpoint này trả 400 ngay khi vào handler, **không chạm cache**. Nó chỉ đi qua `globalLimiter`
dùng `RedisStore`, nên 223 ms chính là **một RTT tới Upstash**. Mô hình kiểm chứng:

```
probe  (1 RTT Redis)      = 223 ms
movies (2 RTT Redis)      = 441 ms  ≈ 223 × 2
cinemas (2 RTT Redis)     = 440 ms
showtimes (2 RTT Redis)   = 492 ms
```

Mọi endpoint `/api/*` giờ chịu thêm một round-trip tới Redis cho rate limiting, bất kể có cache
hit hay không. Trên production chi phí này là vài mili-giây; trên Kaggle nó là 223 ms vì
khoảng cách. Đây là **đánh đổi có chủ đích** để nhiều instance chia sẻ chung một quota (xem
`render.yaml` với `numInstances: 2`).

### CPU: nút thắt là mạng, không phải tính toán

Đọc biểu đồ CPU theo từng scenario:

| Giai đoạn | CPU | Nghĩa |
|---|---|---|
| `health_baseline` | **100–173%** | in-process, không mạng → đây là CPU thật của Express |
| `movies` / `cinemas` / `showtimes` | **~5–15%** | chờ Redis |
| `probe_invalid_param` | **100–173%** | validation chạy CPU, không chạm cache |

CPU chỉ cao ở hai scenario **không chạm mạng**. Mọi scenario truy cập cache đều có CPU gần 0 —
xác nhận bằng số liệu rằng toàn bộ thời gian là chờ mạng, không phải xử lý.

Vì vậy CPU/RSS **không** phản ánh chất lượng code ở đây; chúng phản ánh việc process đang chờ.

### RSS: tăng nhẹ, không rò rỉ

```
before: đỉnh 268 MB, cuối 183 MB
after : đỉnh 325 MB, cuối 231 MB   (+48 MB)
```

+48 MB là ioredis client cộng buffer serialize/deserialize cache — hợp lý.

Biểu đồ có những cú giảm lớn (268→148 MB ở 27 s; 325→195 MB ở 21 s). Đó là **major GC của V8**,
không phải restart: pid giữ nguyên và `health_baseline` chạy tiếp ngay sau đó. Sau mỗi lần GC,
RSS ổn định đến cuối lần đo.

### Một outlier đáng điều tra

`cinemas_steady` ở `before` có **max = 7 419 ms** trong khi p95 chỉ 517 ms. Một request đơn lẻ
chờ gấp 14 lần p95 — nghi connection pool cạn (`connectionLimit: 10` trong
`src/data-access/prisma/client.ts`). Không ảnh hưởng kết luận, nhưng đáng xem nếu muốn tối ưu
tiếp.

---

## Toàn vẹn dữ liệu — tranh chấp ghế và gửi lặp (2026-12-07)

Benchmark tải ở trên đo **tốc độ**. Mục này đo một thứ khác hẳn: **tính đúng đắn dưới đồng thời
(concurrency)** — hai người giữ cùng một ghế, một người bấm đặt hai lần, cổng thanh toán gửi
callback hai lần.

```bash
npm run test:integrity                                    # 6 user × 3 vòng
npm run test:integrity -- --concurrency 12 --rounds 5     # nặng hơn
```

| Lần chạy | Kết quả | Chi tiết |
|---|---|---|
| `--concurrency 6 --rounds 3` | **20/20** | 3 vòng: 1 thắng + 5 `ConflictError` mỗi vòng |
| `--concurrency 12 --rounds 5` | **20/20** | 60 lần giữ ghế → đúng **5** thắng, **55** `ConflictError` |

### Vì sao đây không phải unit test nghiệp vụ

Bảo đảm nằm ở database, không ở TypeScript:

```ts
// src/data-access/repositories/booking-transaction.ts
SELECT id FROM showtimes WHERE id = ? FOR UPDATE
```

`FOR UPDATE` là row lock của MySQL/TiDB. Mock repository là bỏ đi đúng thứ đang cần kiểm chứng,
nên test có mock sẽ **luôn xanh** dù code thật hỏng. Ba bất biến dưới đây chỉ chứng minh được
bằng nhiều connection thật cùng đua trên một row thật.

Script gọi thẳng `PrismaBookingRepository` / `PrismaPaymentRepository` chứ không qua HTTP. Qua
HTTP sẽ chủ yếu đo **rate limiter**: `/auth/register` và `/auth/login` cho 5 request/phút, và
login từ chối tài khoản chưa xác thực, nên một cuộc đua 6–12 người không thể bắt đầu nếu không
tự tạo trạng thái xác thực. Express không thêm gì vào phép chứng minh này.

### Chứng minh cái gì

| Bất biến | Cách chứng minh |
|---|---|
| N người giữ cùng một ghế → đúng 1 thắng | N lần `holdSeats` song song trên cùng `showtimeSeatId` |
| Ghế trỏ đúng reservation + đúng người giữ | đọc lại `showtime_seats` sau mỗi vòng |
| Gửi cùng một lượt giữ 2 lần → 1 đơn | `bookings.reservation_id` `@unique` |
| Người khác không tiêu được lượt giữ của nạn nhân | `createWithSeats` với `userId` khác |
| Cùng `Idempotency-Key` → cùng một payment | `checkout_keys @@unique([bookingId, key])` |
| Hai key khác nhau → vẫn 1 lần thanh toán sống | đếm `payments` PENDING |
| Callback thanh toán 2 lần → không sinh vé trùng | `processCallback` song song, đếm `tickets` vs `booking_seats` |
| Không có hàng mâu thuẫn sau khi chạy | 6 phép quét SQL toàn database |

Hai điểm về cách đo đáng nói, vì cả hai đều là bẫy:

**Ticket code khác nhau ở hai lần gọi, có chủ ý.** Nếu cả hai lần dùng cùng generator, một vé
trùng sẽ bị `tickets.ticket_code @unique` chặn và lỗi trông giống "đã bảo vệ". Dùng code khác
nhau thì nếu guard hỏng, hai vé cho cùng một ghế sẽ **hiện ra** thay vì bị unique index che.

**Các phép quét tự chứng minh mình bắt được lỗi.** Mỗi vi phạm được cố ý tạo trong một
transaction rồi rollback; phép quét tương ứng phải báo > 0. Lần chạy in ra
`6/6 phép quét bắt được`. Nếu một phép quét trả 0 ở bước này thì nó là **query hỏng**, không
phải database sạch — một suite toàn xanh mà không thể đỏ thì không chứng minh gì.

### Ghi chú dữ liệu: 36 ghế BOOKED mồ côi trong seed

`cinema_bench` (và cả production) có **36 ghế `BOOKED` với `reservation_id`, `owner_booking_id`,
`held_by_user_id` đều NULL** và không thuộc `booking_seats` nào. Đây là dữ liệu seed, không phải
sản phẩm của code: cùng một con số ở cả hai database, không ghế nào trong đó gắn với đơn hàng.

Ban đầu mình có một phép quét "ghế đang giữ/đã đặt phải có reservation" không giới hạn, nên nó
báo 36 và **không bao giờ đỏ được nữa** (`36 ≤ baseline 36`). Đã sửa: phép quét chỉ xét ghế
thuộc một đơn (`EXISTS booking_seats`). Nhờ vậy nó vẫn bắt được ghế mồ côi **mới** do code tạo
ra, còn 36 hàng seed kia là chuyện dọn dữ liệu, không phải tiêu chí pass.

### An toàn khi chạy

Script **ghi** users, reservations, bookings, payments, tickets rồi xoá. Nó tự đổi `DATABASE_URL`
sang database có tên chứa `bench` và **từ chối chạy** nếu không đúng — vì `.env` của dự án này
trỏ vào TiDB production dùng chung. Mọi row tạo ra đều được ghi id và xoá theo đúng thứ tự FK;
ghế được trả về `AVAILABLE`.

---

## Kết quả tham chiếu phụ (máy dev 12 vCPU)

Số này đo trên máy dev có RTT thấp tới TiDB, nên **gần với production hơn** về giá trị tuyệt
đối. Dùng để đối chiếu chiều hướng, không để so trực tiếp với bảng Kaggle ở trên.

12 vCPU / 24 GB, Node 24.18, TiDB Cloud Singapore, `REDIS_URL` bật (Upstash). `before = 99a7c56`,
`after = d9c1b97`, cùng `scenarios.json`:

> **Phạm vi so sánh — đọc trước khi trích dẫn.** Giữa hai mốc này có **49 commit**, nhưng chỉ
> **một** chạm vào đường đọc được benchmark: `999ff0a` (rate limiting + Redis cache-aside). 48
> commit còn lại là payment, worker, checkout, ingress — không ảnh hưởng tới `/api/movies`,
> `/api/cinemas`, `/api/showtimes`. Vì vậy bảng dưới đo đúng tác động của **pattern**, nhưng tên
> gọi chính xác là "trước và sau khi cài pattern", không phải "trước và sau tối ưu hiệu năng".
> Kiểm chứng: `git log --oneline 99a7c56..d9c1b97 -- src/business/services/movie.service.ts
> src/business/services/showtime.service.ts src/business/services/cinema.service.ts`.

| Scenario | RPS before → after | p95 before → after | 429 |
|---|---|---|---|
| `health_baseline` | 4 418 → 4 325 | 4.3 → 4.4 ms | 0 / 0 |
| `movies_steady` | 98 → **147 (+51%)** | 189 → **110 ms (−42%)** | 0 / 0 |
| `cinemas_steady` | 82 → 75 | 104 → 105 ms | 0 / 0 |
| `showtimes_steady` | 18 → **46 (+152%)** | 507 → **190 ms (−63%)** | 0 / 0 |
| `mixed_reads` | 47 → **144 (+206%)** | 984 → **210 ms (−79%)** | 0 / 0 |
| `limiter_check` | 42 → 40 | 102 → 106 ms | 0 / 21 |
| `probe_invalid_param` | 3 707 → 76 | 2 → 55 ms | 0 / 0 |

Peak CPU 123% → 169% của một core; peak RSS 348 → 295 MB.

Đọc bảng này:

- **`/api/movies` và `/api/showtimes` nhanh hơn rõ rệt** — hợp lý với Redis cache-aside
  (`movies:all` TTL 300 s, `showtimes:query:*` TTL 180 s) được thêm sau `99a7c56`.
- **`/health` gần như không đổi** (4 418 → 4 325 rps) — đúng như mong đợi, nó không đi qua DB hay
  cache. Đây là bằng chứng harness không thiên lệch: nếu cả hai bên đều "nhanh hơn", nút thắt là
  máy đo chứ không phải code.
- **`/api/cinemas` gần như không đổi** — hợp lý: nó cũng có cache (`cinemas:all`), nhưng tập dữ liệu
  rạp nhỏ và endpoint này chủ yếu chờ RTT; cache không cắt được RTT vì mỗi lần vẫn là một query rẻ.
- **`probe_invalid_param` chậm hơn ~60×** — cần đọc cho đúng, và con số này **không** phải do
  Redis. Trong lần đo đã tạo ra bảng trên, notebook **xoá `REDIS_URL`** nên limiter dùng store
  in-memory; không có round-trip Upstash nào. Cái làm chậm là: build `after` đi qua **ba lớp
  middleware mà `before` không có** (gatekeeper, globalLimiter, throttling), cộng thêm việc
  `before` trả lỗi gần như ngay khi vào handler trong khi `after` phải chạy limiter trước.
  Nói cách khác, `before` nhanh vì nó **thiếu tính năng**, không phải vì code tốt hơn — so sánh
  này giống so xe đạp với xe hơi về số bánh.

  Bảng Kaggle ở trên đo đúng trường hợp **có Redis** và cho cùng kết luận với con số rõ ràng
  hơn: 2 → 223 ms, tức một RTT tới Upstash.
- **`limiter_check`**: `before` 320/320 thành công (không có limiter); `after` ~299 thành công rồi
  429. Đây là hành vi được thiết kế.

Số trên máy dev **không** dùng để dự đoán Kaggle hay Render.
