# Kết quả benchmark — 2026-12-07 (Kaggle) — KHÔNG DÙNG ĐƯỢC

> **Lần chạy này đã bị thay thế.** Xem
> [`../2026-12-07-kaggle-redis/`](../2026-12-07-kaggle-redis/) và mục
> [Kết quả chính](../../README.md#-kết-quả-chính--kaggle-2026-12-07-redis-bật) trong README.
>
> Notebook trong lần này **xoá `REDIS_URL`** trước khi bật server, nên cache là no-op ở cả hai
> mốc và phép so sánh không đo được tác dụng của cache — vốn là thứ duy nhất được thêm vào giữa
> hai commit đó. Thư mục này được giữ lại làm bằng chứng cho thấy harness đã phát hiện ra vấn đề
> và vì sao cần bật Redis.

Lần chạy đầu tiên trên Kaggle: so sánh commit `99a7c56` (before) với `d9c1b97` (after).
Kỹ thuật chạy thành công. **Nhưng kết quả không đủ tin cậy để kết luận cải tiến** — lý do
ghi rõ bên dưới.

## Files

| File | Nội dung |
|---|---|
| `executed-notebook.ipynb` | Notebook đã chạy, giữ nguyên toàn bộ output |
| `run-log.txt` | Toàn bộ log dạng text, dễ đọc và grep |
| `comparison.csv` | Bảng so sánh before/after, dạng máy đọc được |
| `cpu-ram.png` | Biểu đồ CPU% và RSS theo thời gian |

## Môi trường đo

```
Kaggle          4 vCPU / 31.3 GB RAM (notebook giả định 16 GB)
Node            v22.23.4   npm 10.8.2
DB              TiDB Cloud Singapore (từ Kaggle: RTT rất cao)
REDIS_URL       bị xoá → cache là no-op, limiter dùng in-memory
before          99a7c56  fix(prisma): support SSL for TiDB Cloud
after           d9c1b97  refactor(architecture): SePay port + drop duplicate health route
```

## Bảng kết quả (trích)

| Scenario | RPS before → after | p50 before → after | 429 |
|---|---|---|---|
| `health_baseline` | 2307 → 2310 (+0.1%) | 3 → 3 ms | 0 / 0 |
| `movies_steady` | 25.3 → 28.9 (+14%) | 542 → **551 ms** | 0 / 0 |
| `cinemas_steady` | 21.2 → 23.8 (+12%) | 338 → 332 ms | 0 / 0 |
| `showtimes_steady` | 4.6 → 6.6 (+42%) | 1188 → 1177 ms | 0 / 0 |
| `mixed_reads` | 11.0 → 14.3 (+30%) | 1033 → 1028 ms | 0 / 0 |
| `limiter_check` | 8.8 → 8.8 | 498 → 492 ms | 21 / 21 |
| `probe_invalid_param` | 1549 → 1575 (+1.7%) | 2.0 → 1.9 ms | 0 / 0 |
| process | peakCPU 23% → 50% | peakRSS 172 → 233 MB | |

---

## ⚠️ Ba vấn đề làm kết quả này không dùng được để kết luận

### 1. Không thể tăng RPS khi latency không giảm

Đây là mâu thuẫn toán học, không phải ý kiến. Với concurrency cố định:

```
RPS ≈ concurrency / (p50 tính bằng giây)
```

Kiểm tra từng scenario:

| Scenario | conc | p50 before | p50 after | RPS lý thuyết (after) | RPS thực tế (after) |
|---|---|---|---|---|---|
| movies | 16 | 542 ms | **551 ms** | 29.0 | 28.9 |
| cinemas | 8 | 338 ms | 332 ms | 24.1 | 23.8 |
| showtimes | 8 | 1188 ms | 1177 ms | 6.8 | 6.6 |
| mixed | 24 | 1033 ms | 1028 ms | 23.4 | **14.3** |

`movies_steady` là bằng chứng rõ nhất: **p50 tệ hơn** (542 → 551 ms) nhưng RPS **cao hơn**
(25.3 → 28.9). Nếu code thực sự nhanh hơn thì latency phải giảm. Không có.

`mixed_reads` lệch nặng: lý thuyết 23.4 nhưng thực tế 14.3 — chênh 39%. Nghĩa là trong 20 giây
đo, có thời gian worker không gửi được request (chờ DB hoặc chờ giữa các lượt).

**Kết luận: chênh lệch RPS là nhiễu do thời điểm đo, không phải do code nhanh hơn.**

### 2. Cảnh báo hết dải IP — số liệu bị nhiễm

```
IP ADDRESS SPACE EXHAUSTED: needed 280 unused addresses but only 201 were left,
so 79 address(es) were reused and their 429s are not a property of the code under test.
Wait 15 minutes before trusting this run.
```

Chính harness tự cảnh báo. 79 IP bị tái sử dụng → mỗi IP đó có thể đã tiêu một phần quota 300
request từ scenario trước. Hệ quả:

- Một số 429 có thể đã bị đếm vào scenario không liên quan
- Lần chạy `after` (08:06) và `before` (08:08) cách nhau **2 phút 42 giây**, không đủ 15 phút
  để quota reset

Nói cách khác: **before và after không đo trong cùng điều kiện quota.**

### 3. Cache không hoạt động — nên không có gì để "nhanh hơn"

Đây là điểm quan trọng nhất và mình đã kiểm chứng trong code:

```ts
// redis-cache.service.ts
async get<T>(key: string): Promise<T | null> {
  const client = getRedisClient();
  if (!client) return null;        // ← không có Redis thì luôn miss
```

Notebook xoá `REDIS_URL`, nên **mọi lần đọc cache đều miss** và rơi xuống DB. Còn
`99a7c56` (before) hoàn toàn không có cache service.

Vậy hai bên đều truy vấn DB mỗi request. Khác biệt duy nhất là `after` **có thêm** lớp
middleware (gatekeeper, rate limiter, throttling) — tức là **thêm việc**, không bớt.

Điều này giải thích tại sao latency gần như y hệt: **cả hai đều chờ RTT tới TiDB Singapore**,
và các lớp middleware thêm vào quá nhỏ so với 500–1200 ms RTT.

### 4. Nút thắt không phải CPU

```
CPU: median 0.0%, max 23.3% (before) / max 49.9% (after)
```

CPU gần như rảnh. Toàn bộ thời gian là **chờ mạng**. Vì vậy:

- CPU/RAM không phản ánh chất lượng code, chỉ phản ánh nó đang chờ
- `probe_invalid_param` đạt 1549 RPS và `/health` đạt 2307 RPS — đó là throughput thật của
  Express trên 4 vCPU khi **không chờ DB**
- 4.6–28.9 RPS của các endpoint DB là **RTT TiDB từ Kaggle**, không phải hiệu năng ứng dụng

---

## Số liệu này nói được gì

Những điểm **hợp lệ** vì không phụ thuộc so sánh:

1. **Harness hoạt động.** 12/12 cell chạy, server boot 1.0 s, health 200, CPU/RAM sampling
   có dữ liệu, teardown sạch.
2. **Rate limiter đúng thiết kế.** `limiter_check` cho đúng 299 × 200 rồi 21 × 429.
3. **Không có 5xx ở bất kỳ scenario nào.** 0 lỗi server trong toàn bộ lần chạy.
4. **Không rò rỉ bộ nhớ.** RSS ổn định ở nửa sau (172 MB before, 233 MB after).
5. **`probe_invalid_param`**: 7.748 request, tất cả trả `VALIDATION_ERROR`, 0 vào DB — chứng
   tỏ validation chặn trước khi chạm tầng dữ liệu.

Những điểm **không** kết luận được:

- Không kết luận được cache làm nhanh hơn (cache tắt)
- Không kết luận được pattern cải thiện hiệu năng (latency không đổi)
- Không so sánh được với máy dev (RTT khác hoàn toàn)

---

## Cách chạy lại để có số liệu dùng được

### 1. Bật Redis để cache thực sự hoạt động

Không có bước này thì không có gì để đo — cả hai bên đều truy vấn DB.

```python
# cell 10, trước khi start server
os.environ["CBS_KEEP_REDIS"] = "1"
```

Cần `REDIS_URL` trỏ tới Upstash hoặc Redis reachable từ Kaggle.

### 2. Chờ quota reset giữa hai lần chạy

```python
import time
time.sleep(16 * 60)   # 16 phút > cửa sổ 15 phút
```

Hoặc giảm `ipsPerScenario` xuống 15 trong `scenarios.json` để không tràn dải IP.

### 3. Chạy before và after trong cùng một session, sát nhau

Hiện tại after chạy trước before gần 3 phút. Tốt nhất: chạy before → nghỉ 16 phút → chạy
after → compare.

### 4. Dùng `cinema_bench`, không phải production

Notebook đã cảnh báo đúng — lần này `DATABASE_URL` trỏ vào `cinema_booking`. Đổi sang
`cinema_bench` để số liệu không bị nhiễu bởi người dùng thật và không tạo tải lên DB dùng chung.

---

## Ghi chú phạm vi

49 commit nằm giữa hai mốc, nhưng chỉ `999ff0a` chạm đường đọc (`movie.service`,
`showtime.service`, `cinema.service`). 48 commit còn lại là payment/worker/checkout. Kiểm chứng:

```bash
git log --oneline 99a7c56..d9c1b97 -- \
  src/business/services/movie.service.ts \
  src/business/services/showtime.service.ts \
  src/business/services/cinema.service.ts
```
