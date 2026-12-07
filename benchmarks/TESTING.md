# Kiểm thử — toàn bộ test của dự án

Tài liệu này là điểm vào duy nhất cho câu hỏi *"hệ thống đã được kiểm chứng những gì?"*.
Nó liệt kê mọi test đang có, mỗi test **chứng minh điều gì**, chạy bằng lệnh nào, và — quan
trọng nhất — **những gì cố ý không được test, hoặc test yếu**.

Benchmark hiệu năng (RPS, latency, CPU/RAM) nằm ở [README.md](README.md), không ở đây.

---

## Mục lục

- [1. Cách đọc tài liệu này](#1-cách-đọc-tài-liệu-này)
- [2. Chạy nhanh: lệnh gộp](#2-chạy-nhanh-lệnh-gộp)
- [3. Bảng tổng hợp toàn bộ test](#3-bảng-tổng-hợp-toàn-bộ-test)
- [4. Nhóm A — Kiểm chứng tính đúng đắn nghiệp vụ](#4-nhóm-a--kiểm-chứng-tính-đúng-đắn-nghiệp-vụ)
  - [4.1 Thanh toán & đối soát](#41-thanh-toán--đối-soát)
  - [4.2 Giữ ghế, đặt vé, tranh chấp](#42-giữ-ghế-đặt-vé-tranh-chấp)
  - [4.3 Hàng đợi outbox](#43-hàng-đợi-outbox)
- [5. Nhóm B — Kiểm chứng pattern hạ tầng](#5-nhóm-b--kiểm-chứng-pattern-hạ-tầng)
  - [5.1 Circuit Breaker](#51-circuit-breaker)
  - [5.2 Retry + backoff + jitter](#52-retry--backoff--jitter)
  - [5.3 Rate limiting & throttling](#53-rate-limiting--throttling)
  - [5.4 Cache-aside](#54-cache-aside)
  - [5.5 Health & readiness](#55-health--readiness)
- [6. Nhóm C — Benchmark hiệu năng](#6-nhóm-c--benchmark-hiệu-năng)
- [7. Lỗ hổng đã biết — đọc trước khi tin vào "tất cả đã pass"](#7-lỗ-hổng-đã-biết--đọc-trước-khi-tin-vào-tất-cả-đã-pass)
- [8. Nguyên tắc viết test trong dự án này](#8-nguyên-tắc-viết-test-trong-dự-án-này)
- [9. Lịch sử: test nào được thêm vì bug nào](#9-lịch-sử-test-nào-được-thêm-vì-bug-nào)

---

## 1. Cách đọc tài liệu này

> ⚠️ **Tài liệu này mô tả toàn bộ test của dự án, nhưng chúng không nằm cùng một branch.**
> Một số `npm run …` bên dưới sẽ báo `Cannot find module` nếu bạn đang ở `develop` — không phải
> lỗi, mà là test đó chưa merge. Cột **Branch** ở [bảng tổng hợp](#3-bảng-tổng-hợp-toàn-bộ-test)
> cho biết test nào ở đâu. Xem thêm [mục 9](#9-lịch-sử-test-nào-được-thêm-vì-bug-nào).

Mỗi test được ghi theo năm thông tin:

| Cột | Ý nghĩa |
|---|---|
| **Lệnh** | Chạy đúng lệnh này, không tự đoán |
| **Chứng minh** | Bất biến cụ thể mà test khoá lại |
| **Nền** | Cần gì: DB thật, HTTP server, hay thuần unit |
| **Branch** | Test nằm ở branch nào (`develop` = đã merge) |
| **Đỏ được?** | Test này đã từng được chứng minh là *có thể thất bại* chưa |

Cột cuối là cột quan trọng nhất và thường bị bỏ qua. Một test luôn xanh vì nó không thể đỏ
**không chứng minh gì cả** — xem [mục 8](#8-nguyên-tắc-viết-test-trong-dự-án-này).

Ba mức "đỏ được":

- **Đã sabotage** — đã cố ý phá code để xác nhận test đỏ, rồi khôi phục.
- **Chạy trên code cũ** — đã chạy với bản code trước khi sửa, xác nhận đỏ đúng chỗ.
- **Chưa kiểm chứng** — test xanh nhưng chưa ai chứng minh nó có thể đỏ.

---

## 2. Chạy nhanh: lệnh gộp

```bash
# Nhanh, không cần DB / server ngoài (unit + mock server nội bộ)
npm run test:retry
npm run test:vnpay
npm run test:sepay-resilience

# Cần Redis trong .env
npm run test:rate-limit-and-cache
npm run test:ingress

# Cần DB thật — đọc kỹ cảnh báo an toàn trước
npm run test:data-integrity     # ghi vào cinema_bench, tự dọn
npm run test:outbox             # ghi vào cinema_bench, tự dọn
npm run test:expiration         # rollback transaction, không lưu gì
npm run test:abandoned-checkout # mock QueryDR, không cần DB ghi

# Circuit breaker (mock server nội bộ)
npm run test:all-circuit-breakers
npm run test:google-circuit-breaker
npm run test:health-resilience
PAYMENT_RESILIENCE_PROFILE=G2 npm run test:payment-resilience   # xem cảnh báo ở mục 7.1
```

> ⚠️ **Đừng chạy `scripts/test-email-verification.ts`.** Nó **ghi user thật vào DB production**
> và **gửi email thật qua Brevo**. Không có npm entry, và đó là chủ ý. Xem [mục 7.4](#74-test-email-verification-ghi-vào-production).

---

## 3. Bảng tổng hợp toàn bộ test

| # | Test | Lệnh | Branch | Trạng thái | Đỏ được? |
|---|---|---|---|---|---|
| 1 | Retry/backoff/jitter | `test:retry` | `test/hezu/retry-backoff-deadline` | 22/22 | ✅ đã sabotage 3 cơ chế |
| 2 | VNPAY URL signing | `test:vnpay` | `develop` | pass | ✅ sabotage bỏ `×100` → exit 1 |
| 3 | SePay breaker + webhook | `test:sepay-resilience` | `fix/hezu/sepay-breaker-never-opens` | 23/23 | ✅ chạy trên code cũ: 19/23 |
| 4 | Circuit breaker toàn hệ | `test:all-circuit-breakers` | `develop` | pass | ✅ sabotage breaker không trip → exit 1 |
| 5 | Google breaker | `test:google-circuit-breaker` | `develop` | pass | ✅ sabotage breaker không trip → exit 1 |
| 6 | Payment resilience G0/G1/G2 | `PAYMENT_RESILIENCE_PROFILE=G2` | `develop` | pass | ✅ G2 assert breaker OPEN |
| 7 | Health & readiness | `test:health-resilience` | `develop` | pass | ✅ sabotage readiness luôn READY → exit 1 |
| 8 | Ingress & throttling | `test:ingress` | `develop` | pass | ✅ sabotage tắt gatekeeper secret → exit 1 |
| 9 | Rate limit & cache | `test:rate-limit-and-cache` | `develop` | pass | ✅ **đã sửa** — xem 7.3 |
| 10 | Abandoned checkout | `test:abandoned-checkout` | `develop` | 11/11 | ✅ mock 91 vs 99 |
| 11 | Expiration | `test:expiration` | `develop` | 11/11 | ✅ chạy trên code cũ |
| 12 | Toàn vẹn dữ liệu | `test:data-integrity` | `feat/hezu/data-integrity-test` | 20/20 | ✅ phá 6/6 sweep |
| 13 | Outbox lease/fencing | `test:outbox` | `test/hezu/outbox-lease-fencing` | 20/20 | ✅ đã sabotage 3 cơ chế |

**Tổng: 13 test, cả 13 đã được chứng minh là có thể thất bại.**

Sáu test tự in tổng số assertion khi chạy (**107**): retry 22, sepay 23, integrity 20,
outbox 20, abandoned 11, expiration 11. Bảy test còn lại viết assertion trực tiếp không có tổng
thống nhất, nên **không có con số tổng đáng tin cho cả bộ** — đừng trích một con số duy nhất.

**4 test còn ở branch riêng, chờ merge** (`test:sepay-resilience`, `test:data-integrity`,
`test:outbox`, `test:retry`).

---

## 4. Nhóm A — Kiểm chứng tính đúng đắn nghiệp vụ

Nhóm này trả lời: *"tiền và ghế có bị sai không?"*. Đây là nhóm quan trọng nhất, vì sai ở đây
là mất tiền của khách hoặc bán một ghế cho hai người.

### 4.1 Thanh toán & đối soát

#### `test:sepay-resilience` — SePay breaker, retry, chữ ký webhook

**Chứng minh:** breaker SePay thật sự mở khi provider sập; 401 không mở breaker; retry đúng
budget; chữ ký HMAC webhook đúng/sai được phân biệt.

**Nền:** mock HTTP server nội bộ. Không cần DB, không cần credentials thật.

**Vì sao test này tồn tại:** breaker SePay **chưa bao giờ hoạt động**. Nó đếm lỗi bằng `catch`,
nhưng gateway **trả về** object lỗi thay vì `throw`, nên mỗi lỗi bị tính là *thành công*. Đo
được: 16 lần provider trả 503 liên tiếp → `failedCalls=0`, state `CLOSED`.

**Đỏ được:** chạy trên code cũ → **19/23**, đỏ đúng 4 assertion về breaker. Đây là bằng chứng
test không phải để cho có.

Chi tiết đáng chú ý: biên giới "transient" hẹp có chủ ý. `SEPAY_ORDER_NOT_LISTED` và
`SEPAY_ORDER_PENDING` **không** được tính là lỗi — nếu tính, breaker sẽ mở giữa lúc khách đang
chuyển khoản, tệ hơn chính bug đang sửa.

---

#### `test:abandoned-checkout` — ba kết cục của một giao dịch bỏ dở

**Chứng minh:** `91` → NOT_FOUND (được phép nhả ghế sau 2 lần xác nhận); `99`/5xx → UNKNOWN
(không bao giờ nhả); SUCCESS/FINAL_FAILURE không bị đụng.

**Nền:** mock server QueryDR tự ký response.

**Vì sao:** trước đây mọi kết cục đều thành UNKNOWN, nên booking treo PENDING vĩnh viễn — 9
booking bị kẹt thật.

---

#### `test:expiration` — cửa sổ bảo vệ có thời hạn

**Chứng minh:** `protectUntil` hết hạn thì booking được giải phóng; payment `SUCCESS` **luôn**
bảo vệ; `protectUntil` NULL **không** bị coi là hết hạn.

**Nền:** DB thật, chạy trong transaction luôn rollback — không lưu gì.

**Vì sao:** test này bắt được hai bug trong chính bản sửa đầu tiên của mình:
`NULL > NOW()` trong MySQL trả `NULL` (không phải `FALSE`), và payment `SUCCESS` không được
đối xử như đang bảo vệ. Cả hai đều làm nhả ghế của khách đã trả tiền.

---

#### `test:vnpay`, `test:payment-resilience`, `test:all-circuit-breakers`, `test:google-circuit-breaker`

Bốn test cũ hơn, xem bảng tổng hợp. Điểm cần biết: `test:payment-resilience` mặc định là
**G0 — profile tắt breaker**, xem [cảnh báo 7.1](#71-testpayment-resilience-mặc-định-chạy-profile-tắt-breaker).

### 4.2 Giữ ghế, đặt vé, tranh chấp

#### `test:data-integrity` — tranh chấp ghế và gửi lặp

**Chứng minh:**

| Bất biến | Cách chứng minh |
|---|---|
| N người giữ cùng ghế → đúng 1 thắng | N lần `holdSeats` song song |
| Ghế trỏ đúng reservation + đúng người giữ | đọc lại `showtime_seats` |
| Gửi cùng lượt giữ 2 lần → 1 booking | `bookings.reservation_id` `@unique` |
| Người khác không tiêu được lượt giữ | `createWithSeats` với `userId` khác |
| Cùng `Idempotency-Key` → cùng payment | `checkout_keys @@unique` |
| Callback 2 lần → không sinh vé trùng | `processCallback` song song |
| Không có hàng mâu thuẫn | 6 phép quét SQL toàn database |

**Nền:** DB thật `cinema_bench`, ghi rồi tự dọn.

**Vì sao không phải unit test:** bảo đảm là `SELECT ... FOR UPDATE` — row lock của MySQL.
Mock repository là bỏ đúng thứ cần kiểm chứng.

**Kết quả:** `--concurrency 6 --rounds 3` → 20/20. `--concurrency 12 --rounds 5` → 20/20,
60 lần giữ ghế cho đúng 5 thắng và 55 `ConflictError`.

**Đỏ được:** 6 phép quét SQL tự chứng minh bằng cách cố ý tạo vi phạm trong transaction rồi
rollback — in ra `6/6 phép quét bắt được`.

**Hai bẫy đã xử lý:**
- Hai lần confirm dùng **generator ticket code khác nhau có chủ ý**. Nếu dùng cùng generator,
  vé trùng sẽ bị `ticket_code @unique` chặn và lỗi trông giống "đã bảo vệ".
- Phép quét "ghế phải có reservation" ban đầu báo 36 và **không bao giờ đỏ lại được**
  (`36 ≤ baseline 36`). Đã scope về ghế thuộc một đơn. 36 hàng đó là seed data, giống hệt ở
  production.

### 4.3 Hàng đợi outbox

#### `test:outbox` — lease độc quyền, fencing, retry, dead-letter

**Chứng minh:** 8 nhóm, 20 check — hai worker không lấy cùng job; lease sống không bị claim
lại; **token cũ không complete/fail được** job người khác đang giữ; lease hết hạn thì claim lại
được với token mới; `fail()` hẹn backoff; lượt cuối → DEAD; worker chết ở lượt cuối bị quét
sang DEAD; `complete(skipped)` → SKIPPED.

**Nền:** DB thật `cinema_bench`, ghi rồi tự dọn.

**Đỏ được:** sabotage cả hai lớp kiểm tra lease → đỏ với `4 lần lấy lại được` (cùng một row bị
claim 4 lần). Sabotage chỉ một lớp vẫn xanh — đúng, vì `claim()` có defense-in-depth thật.

**Một phát hiện về chính test:** lần đầu phá `findMany` mà test **vẫn xanh 20/20** — test 2 là
**vacuous**, vì `claim()` luôn tìm được row PENDING khác để trả về. Phải rút cạn hàng đợi trước
để row đang giữ lease thành ứng viên duy nhất thì test mới chứng minh được gì.

---

## 5. Nhóm B — Kiểm chứng pattern hạ tầng

Nhóm này trả lời: *"khi provider sập hoặc tải tăng, hệ thống có tự bảo vệ đúng cách không?"*.

### 5.1 Circuit Breaker

| Gateway | Test | Breaker mở khi |
|---|---|---|
| Brevo email | `test-all-circuit-breakers` | 5xx/timeout |
| Google OAuth | `test-google-circuit-breaker` | 5xx |
| TMDB | `test-all-circuit-breakers` | 5xx, có fallback 8 phim |
| VNPAY | `test-payment-resilience` G2 | 3 lỗi → OPEN, recovery → CLOSED |
| **SePay** | `test-sepay-resilience` | 3 lỗi → OPEN, **đã từng không bao giờ mở** |

**Bài học chung, áp dụng cho breaker bất kỳ:** `CircuitBreaker` đếm lỗi bằng `catch`. Một method
**trả về** object lỗi sẽ được tính là thành công. Trước khi tin một breaker, hỏi: method được
bọc `throw` hay `return` khi lỗi?

### 5.2 Retry + backoff + jitter

#### `test:retry` — `executeWithRetry`

**Chứng minh:** 9 nhóm, 22 check.

| Nhóm | Bất biến |
|---|---|
| 1 | delay = `base × 2^(n-1)`, chặn ở `maxDelayMs` |
| 2 | Full jitter phủ 0..cap, gồm cả hai biên |
| 3 | Không backoff sau lần cuối; `sleep` gọi đúng `attempts-1` lần |
| 4 | `shouldRetry=false` dừng ngay, không sleep |
| 5 | `maxAttempts` kẹp ≥1, floor, và **luôn gọi operation** |
| 6 | Deadline dừng vòng lặp; delay vượt deadline thì không sleep |
| 7 | `remainingMs` giảm dần, không bao giờ < 1 |
| 8 | Exception từ operation **được ném ra**, không bị nuốt |
| 9 | Policy được hỏi sau mỗi lần thử; kết quả cuối trả về nguyên vẹn |

**Nền:** thuần unit. `random` và `sleep` được inject nên toàn bộ schedule assert được mà không
phải chờ thật.

**Vì sao test này quan trọng:** nhóm 7 — caller làm `Math.min(timeoutMs, remainingMs)` rồi đưa
vào request timeout. `remainingMs` = 0 hoặc NaN sẽ tạo request bị abort ngay lập tức.

**Bug thật tìm được:** `maxAttempts = NaN` → `Math.max(1, NaN)` = `NaN` → `attempt <= NaN` luôn
sai → **operation không chạy lần nào** và hàm trả `undefined`, dù kiểu khai báo
`Promise<TResult>`. Cả VNPay và SePay đều sanitise config qua `positiveNumber` nên đường này
**không chạm tới được từ production** — nhưng đó là bẫy cho caller tương lai, và chính test này
phát hiện ra. Đã sửa 1 dòng.

**Đỏ được:** sabotage 3 cơ chế riêng biệt, cả 3 đều bị bắt:
- Bỏ cap `maxDelayMs` → `[100,200,400,800,1600]` thay vì chặn ở 1000.
- Bỏ early-return ở lần cuối → sleep gọi 4 lần thay vì 3.
- Bỏ jitter (delay cố định) → `random=0` vẫn sleep.

### 5.3 Rate limiting & throttling

#### `test:ingress` — gatekeeper, throttling, VIP bypass

**Chứng minh:** header giả bị strip; thiếu secret → 403; throttling nhả 4×200 rồi 3×503 kèm
`Retry-After`; **VNPAY IPN không bao giờ bị throttle**.

**Nền:** Express app thật + Redis thật.

**Vì sao IPN bypass quan trọng:** provider retry nhanh hơn rate limit reset. Một 429 ở đây nghĩa
là tiền đã chuyển mà hệ thống không bao giờ ghi nhận.

#### `test:rate-limit-and-cache` — limiter đúng ngưỡng

**Chứng minh:** login trả 401 đúng 5 lần rồi 429 ở request thứ 6.

**Nền:** Express app thật + Redis thật.

### 5.4 Cache-aside

Nằm trong `test:rate-limit-and-cache`. **Test này từng là test giả** — không thể đỏ vì
`process.exit(0)` trong `finally` nuốt mọi lỗi. Đã sửa; xem
[mục 7.3](#73-testrate-limit-and-cache-từng-là-test-giả--đã-sửa).

Nó assert cơ chế (key được ghi, hai response giống nhau), **không** assert "hit nhanh hơn miss" —
chênh lệch trên máy local chỉ ~3%, là nhiễu. Độ trễ đường cache do benchmark tải đo.

### 5.5 Health & readiness

#### `test:health-resilience` — readiness, HALF_OPEN limiting, abort

**Chứng minh:** probe `required` quyết định READY/NOT_READY; `enabled: false` → DISABLED; breaker
giới hạn số probe khi HALF_OPEN; request ngoài bị abort đúng lúc.

**Nền:** unit + mock gateway.

---

## 6. Nhóm C — Benchmark hiệu năng

Không phải test đúng/sai. Xem [README.md](README.md).

| Tài liệu | Nội dung |
|---|---|
| [README.md](README.md) | Benchmark tải, CPU/RAM; kết quả Kaggle 2026-12-07 |
| [results/2026-12-07-kaggle-redis/](results/2026-12-07-kaggle-redis/) | Lần chạy hợp lệ — dùng số này |
| [results/2026-12-07-kaggle/](results/2026-12-07-kaggle/) | Lần chạy **KHÔNG dùng được**, giữ làm bằng chứng |

---

## 7. Lỗ hổng đã biết — đọc trước khi tin vào "tất cả đã pass"

Phần này tồn tại vì một suite xanh thường được đọc là "mọi thứ ổn". Nó không có nghĩa đó.

### 7.1 `test:payment-resilience` mặc định chạy profile **tắt breaker**

```ts
process.env.VNPAY_BREAKER_ENABLED = PROFILE === "G2" ? "true" : "false";
```

`npm run test:payment-resilience` không set env → chạy **G0** → breaker tắt. Output sẽ in
`breaker: CLOSED, failedCalls: 0` **kể cả sau `sustained-503`**, đọc như breaker hỏng.

Breaker chỉ thực sự được test khi tự tay đặt `PAYMENT_RESILIENCE_PROFILE=G2`, và **không có npm
script nào làm việc đó**. Đã chạy G2 và nó đúng (3 lỗi → OPEN, 2 bị chặn, recovery → CLOSED).

**Chưa sửa.** Đề xuất: thêm script `test:payment-resilience:breaker` hoặc đổi mặc định.

### 7.2 Không có test cho worker `runOnce()` end-to-end

`test:outbox` kiểm chứng repository (lease, fencing, retry). Nó **không** chạy
`OutboxWorker.runOnce()` — tức phần ghép email + booking + `complete`/`fail`. Nếu phần ghép đó
sai (ví dụ gửi email cho booking đã huỷ), test hiện tại không bắt được.

Rủi ro trung bình: logic ở `runOnce` ngắn và có guard `status !== "CONFIRMED"`, nhưng chưa có
gì chạy lại nó.

### 7.3 `test:rate-limit-and-cache` từng là test giả — đã sửa

**Đây là lỗi nặng nhất tìm được trong bộ test, và nó nằm ở chính test chứ không ở code.**

Hai khiếm khuyết cộng lại khiến test này **không thể đỏ**:

1. Rate limiter không bao giờ trả 429 → chỉ `console.warn`, rồi đi tiếp.
2. `finally { … process.exit(0) }` — `finally` chạy **trước** khi exception thoát ra, nên
   `process.exit(0)` kết thúc process với mã **thành công** kể cả khi assert bên trong `try`
   vừa ném lỗi.

Đo được: sabotage auth limiter thành `limit: 100000` (rate limiting hỏng hoàn toàn) → test in
`⚠️ Rate Limiter chưa chặn ở request #6.` và **exit 0**. Thêm assert vào cũng **không cứu được**,
vì `process.exit(0)` trong `finally` vẫn nuốt lỗi — phải sửa cả hai chỗ mới đỏ được.

Đã sửa:
- Bỏ `process.exit(0)` khỏi `finally` (cleanup không được quyết định kết luận).
- Rate limiter không trả 429 → **throw**.
- Cache: assert key được ghi **và** hai response giống nhau.

Về phần cache: **không** assert "hit nhanh hơn miss". Đo được 113.9 ms miss vs 110.1 ms hit
(~3%) — chênh lệch đó là nhiễu, assert nó sẽ flaky chứ không có nghĩa. Cái kiểm chứng được là cơ
chế: key được ghi, và cache không phục vụ dữ liệu khác. Độ trễ của đường cache do benchmark tải
đo ([README.md](README.md)), đúng chỗ của nó.

Sau khi sửa: sabotage limiter → **exit 1** với thông điệp rõ ràng.

### 7.4 `test-email-verification` ghi vào production

`scripts/test-email-verification.ts`:
- **Không có npm entry** (chủ ý)
- Ghi user thật vào DB **production** (`cinema_booking`)
- **Gửi email thật** qua Brevo

**Đừng đưa nó vào bất kỳ lệnh chạy gộp nào.** Nếu cần test luồng xác thực email, phải trỏ
`DATABASE_URL` vào bench và stub `EmailService` trước.

### 7.5 Không có test cho race trên `PaymentService` hai provider

Đã có test cho idempotency ở tầng repository (`test:data-integrity`), và cho breaker từng
provider. Nhưng chưa có test cho tình huống khách **đổi provider giữa lúc checkout** — chọn
VNPAY, quay lại, chọn SePay. Code đã xử lý (đóng payment PENDING của provider kia), nhưng đường
đó chỉ được kiểm chứng thủ công.

### 7.6 Bốn pattern hạ tầng vẫn chưa có test

| Pattern | Nơi cài | Ghi chú |
|---|---|---|
| Template Method | `polling-worker.ts` | base class cho 4 worker, 0 test |
| Graceful shutdown | `server.ts` SIGTERM/SIGINT | 0 test, có timeout 10s |
| Validation middleware | `validate.middleware.ts` | chỉ test gián tiếp |
| Error hierarchy | `shared/errors/app.error.ts` | 9 class, test gián tiếp qua mã lỗi |

---

## 8. Nguyên tắc viết test trong dự án này

Rút ra từ các lỗi thật đã mắc trong quá trình làm.

### 8.1 Một test chỉ có giá trị nếu nó có thể đỏ

Suite xanh không chứng minh gì. Trước khi tin một test, hoặc sabotage code để xem nó đỏ, hoặc
chạy nó trên bản code trước khi sửa.

Đã có **ba** trường hợp test của chính mình không thể đỏ:
- Phép quét SQL "ghế phải có reservation" báo 36 và không bao giờ đỏ lại được vì bị chặn bởi
  baseline (`36 ≤ 36`).
- Test 2 của outbox vẫn xanh 20/20 khi phá `findMany`, vì `claim()` luôn tìm được row khác.
- `test:rate-limit-and-cache` in cảnh báo rồi `exit 0`, và `process.exit(0)` trong `finally`
  nuốt mọi assert — xem [7.3](#73-testrate-limit-and-cache-từng-là-test-giả--đã-sửa).

Cách phòng: với mỗi bất biến, **cố ý tạo vi phạm** và assert rằng check báo lỗi. Cụ thể là
sabotage code nguồn, chạy test, xác nhận **exit code ≠ 0**, rồi khôi phục.

> **Kiểm tra exit code, không đọc log.** `npx tsx … | tail` và `npx tsx … 2>&1 | grep` đều trả
> mã thoát của **pipe**, không phải của test — một test đỏ vẫn hiện `EXIT=0` nếu bạn đọc sai
> cách. Dùng `> /tmp/out 2>&1; echo $?` hoặc `if ! npx tsx …; then …`.

> **`process.exit(0)` trong `finally` là bẫy.** `finally` chạy trước khi exception thoát ra, nên
> nó biến mọi thất bại thành thành công. Cleanup không được quyết định kết luận.

### 8.2 Fixture phải nói cùng "phương ngữ" với production

Trên cluster này, `NOW()` trả giờ local (+07) còn Prisma ghi UTC:

| Ghi bằng | Đọc bằng | Kết quả cho `13:00Z` |
|---|---|---|
| raw mariadb | raw mariadb | 13:00 ✓ |
| raw mariadb | Prisma | **20:00** (+7) |
| Prisma | Prisma | 13:00 ✓ |

Prisma→Prisma nhất quán, và production chỉ làm vậy — nên đây không phải bug sản phẩm. Nhưng
fixture tạo bằng raw driver sẽ khiến row "không bao giờ due". **Fixture cho field thời gian
phải tạo qua Prisma.**

Và so sánh timestamp phải trong **cùng một đồng hồ**: `TIMESTAMPDIFF(SECOND, NOW(), ?)` trên
cùng connection, không phải `row.date.getTime() - Date.now()`.

### 8.3 Static import của `src/` đánh bại việc đổi `DATABASE_URL`

ES static import bị **hoist** lên trên mọi câu lệnh. Nếu file làm:

```ts
import { X } from "../src/data-access/repositories/..."   // ← Prisma dựng ở đây
process.env.DATABASE_URL = benchUrl;                       // ← quá muộn
```

thì Prisma đã kết nối bằng giá trị `.env` gốc — **production**.

Điều này **đã xảy ra thật**: một bản `test-outbox.ts` ghi 16 row vào `cinema_booking`.

Quy tắc:
- Mọi import từ `src/` trong script đổi `DATABASE_URL` phải là `await import()` **sau** phép gán.
- Guard phải kiểm tra **kết nối sống**, không phải chuỗi cấu hình:
  `SELECT DATABASE() AS d` rồi so sánh. Check chuỗi đã pass suốt thời gian ghi nhầm, vì chuỗi
  đã được đổi.

### 8.4 Unique constraint có thể che lỗi thay vì phơi ra

Test gửi lặp thanh toán hai lần: nếu cả hai lần dùng **cùng** generator ticket code, vé trùng sẽ
bị `ticket_code @unique` chặn và lỗi trông giống "đã bảo vệ". Dùng generator **khác nhau** thì
nếu guard hỏng, hai vé cho cùng ghế sẽ **hiện ra**.

### 8.5 Kiểm chứng cái mình định kiểm chứng

Đã có lần báo cáo "webhook đã được xác thực" trong khi thực ra chỉ tự ký request của mình bằng
một secret tự đặt — test cái verifier của mình, không phải delivery của provider.

Và đã có lần relay `+206%` cùng giải thích "nhờ Redis" mà chưa kiểm chứng. Quy tắc: đếm commit
chạm đường đọc **và** kiểm tra số học `RPS ≈ concurrency / p50` trước khi kết luận.

---

## 9. Lịch sử: test nào được thêm vì bug nào

| Test | Bug / lý do | Kết quả |
|---|---|---|
| `test:expiration` | Booking treo PENDING vĩnh viễn, 9 booking kẹt; `querydr` không trả lời nên guard `payments: none PENDING` không bao giờ hết | `b47c067` |
| `test:abandoned-checkout` | `91` (không có giao dịch) bị coi là UNKNOWN như `99` (lỗi gateway) | `b47c067` |
| `test:sepay-resilience` | Breaker SePay **chưa bao giờ mở**: trả object lỗi thay vì throw | `4ed9424` |
| `test:data-integrity` | `test:concurrency` trỏ tới file **chưa từng tồn tại** — không có test đồng thời nào | `00be335` |
| `test:outbox` | Outbox có lease/fencing phức tạp nhất codebase, **0 test** | `a7ff6f1` |
| `test:retry` | Retry chỉ test gián tiếp qua VNPAY; và `maxAttempts=NaN` làm operation không chạy | branch `test/hezu/retry-backoff-deadline` |

Bốn test đầu tiên nằm ở `develop`. Ba test sau ở branch riêng, **chờ merge**:

| Branch | Nội dung | PR |
|---|---|---|
| `fix/hezu/sepay-breaker-never-opens` | Sửa breaker + test | `4ed9424` |
| `feat/hezu/data-integrity-test` | Test toàn vẹn dữ liệu | `00be335` |
| `test/hezu/outbox-lease-fencing` | Test outbox | `a7ff6f1` |
| `test/hezu/retry-backoff-deadline` | Test retry + sửa NaN | (branch hiện tại) |

> **Lưu ý về thứ tự merge:** `test:retry` sửa `retry.ts`, và cả VNPAY lẫn SePay đều dùng module
> đó. Đã kiểm chứng chéo: merge thay đổi retry vào branch SePay, chạy `test:sepay-resilience`
> → 23/23 và `test:retry` → 22/22 cùng lúc. Không xung đột.
