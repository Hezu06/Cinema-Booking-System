# Benchmark hiệu năng

Đo thông lượng, độ trễ, CPU và RAM của backend, để so sánh trước và sau khi tối ưu. Chạy được trên
Kaggle — không cần Docker, không cần cài MySQL hay Redis.

Đọc mục [An toàn](#an-toàn-đọc-trước-khi-chạy) trước khi chạy bất cứ thứ gì.

> **Đang tìm tài liệu test?** File này chỉ nói về tốc độ. Danh sách test đúng/sai — circuit breaker,
> thử lại, tranh chấp ghế, outbox — nằm ở [TESTING.md](TESTING.md).

---

## Mục lục

- [Trong thư mục có gì](#trong-thư-mục-có-gì)
- [Đo những gì](#đo-những-gì)
- [Chạy trên Kaggle](#chạy-trên-kaggle)
  - [Vì sao phải upload thư mục này thành Dataset](#vì-sao-phải-upload-thư-mục-này-thành-dataset)
  - [Các bước](#các-bước)
- [An toàn: đọc trước khi chạy](#an-toàn-đọc-trước-khi-chạy)
  - [Đừng trỏ vào database production](#đừng-trỏ-vào-database-production)
  - [Cách an toàn nhất: dựng database riêng](#cách-an-toàn-nhất-dựng-database-riêng)
  - [Giới hạn tần suất sẽ làm hỏng phép đo](#giới-hạn-tần-suất-sẽ-làm-hỏng-phép-đo)
  - [Một process không nói được gì về chạy nhiều máy](#một-process-không-nói-được-gì-về-chạy-nhiều-máy)
- [Kết quả bình thường và bất thường](#kết-quả-bình-thường-và-bất-thường)
- [Các endpoint public](#các-endpoint-public)
- [Nên đo commit nào](#nên-đo-commit-nào)
- [Những giới hạn cần biết](#những-giới-hạn-cần-biết)
- [Kết quả chính: Kaggle 2026-12-07](#kết-quả-chính-kaggle-2026-12-07)
- [Kết quả trên máy dev 12 vCPU](#kết-quả-trên-máy-dev-12-vcpu)

---

## Trong thư mục có gì

| File | Dùng để làm gì |
|---|---|
| `load_benchmark.ipynb` | Notebook Kaggle: cài đặt, build, bật server, đo, vẽ biểu đồ CPU/RAM, dọn dẹp |
| `build_notebook.py` | Sinh ra file `.ipynb`. Muốn sửa notebook thì sửa file này rồi chạy lại — diff đọc được, và file notebook không bị hỏng |
| `bench_runner.py` | Phần đo. Chạy được độc lập: `python benchmarks/bench_runner.py run …` hoặc `compare …` |
| `scenarios.json` | Danh sách endpoint và mức tải. **Dùng cùng một file cho cả hai lần chạy**, nếu không thì so sánh vô nghĩa |
| `provision_bench_db.ts` | Tạo database `cinema_bench` trên cùng cluster, để đo mà không đụng dữ liệu thật |
| `TESTING.md` | Danh sách toàn bộ test đúng/sai của dự án |
| `results/2026-12-07-kaggle-redis/` | Lần chạy hợp lệ — nên trích số từ đây |
| `results/2026-12-07-kaggle/` | Lần chạy hỏng vì Redis bị tắt. Giữ lại để đối chiếu |

Tóm tắt kết quả: thêm cache và giới hạn tần suất làm `mixed_reads` tăng **530%** số request mỗi
giây và giảm **67%** độ trễ trung vị. `showtimes` tăng **381%**. Tỉ lệ dùng hết khả năng của số
worker đồng thời tăng từ 41% lên 86%. Nhưng đọc [Kết quả chính](#kết-quả-chính-kaggle-2026-12-07)
trước khi trích dẫn — phần lớn con số tuyệt đối ở đó là khoảng cách địa lý của Kaggle, không phải
hiệu năng của code.

---

## Đo những gì

Mỗi lần đo báo cáo:

- **Số request và RPS** — thông lượng thực tế
- **p50 / p95 / p99 / max** — độ trễ theo percentile
- **Phân bố mã trạng thái** — 200/4xx/5xx tách riêng
- **Phân bố mã lỗi** — ví dụ `RATE_LIMIT_EXCEEDED`, `VALIDATION_ERROR`
- **Số request nhiều nhất từ một IP** — để biết có vượt giới hạn tần suất không

Trong lúc chạy, một luồng riêng lấy mẫu CPU và RAM của process server mỗi 200 ms. Notebook vẽ hai
biểu đồ theo thời gian, tô nền theo từng giai đoạn đo.

CPU tính bằng phần trăm của một core. Trên máy 4 core, 400% là dùng hết máy.

---

## Chạy trên Kaggle

### Vì sao phải upload thư mục này thành Dataset

Notebook clone repo tại commit cần đo. Nhưng mốc "before" cũ hơn thời điểm thư mục `benchmarks/`
được commit, nên nếu lấy phần đo từ repo vừa clone thì lần chạy before sẽ không có `bench_runner.py`.

Lý do quan trọng hơn: phần đo phải **giống hệt nhau** ở cả hai lần chạy. Đo hai commit bằng hai bộ
đo khác nhau thì không so sánh được gì. Vì vậy notebook tìm phần đo ở ngoài repo và chép vào
`WORK_ROOT/harness` trước khi bắt đầu.

### Các bước

1. **Upload thư mục `benchmarks/` thành Kaggle Dataset.** Kaggle → Datasets → New Dataset → chọn
   thư mục `benchmarks/`, đặt tên gì cũng được (ví dụ `cbs-benchmark`). Sau khi upload sẽ có:

   ```
   /kaggle/input/cbs-benchmark/benchmarks/bench_runner.py
   /kaggle/input/cbs-benchmark/benchmarks/scenarios.json
   ```

2. Trong notebook, **Add Input** → chọn dataset vừa upload. Notebook tự tìm thư mục
   `/kaggle/input/**/benchmarks`. Nếu để chỗ khác, đặt biến `CBS_BENCH_DIR` trỏ tới thư mục chứa
   `bench_runner.py`.

3. **Add-ons → Secrets** → thêm `DATABASE_URL` và gắn vào notebook.

   Ô **Value** chỉ chứa chuỗi `mysql://...`, không kèm `DATABASE_URL=` và không có dấu nháy. Copy
   nguyên dòng từ file `.env` là lỗi hay gặp nhất; notebook có sửa lại nhưng nên nhập đúng từ đầu.

4. Mở `load_benchmark.ipynb`, sửa hai chỗ:
   - `REPO_REF` — commit cần đo (`99a7c56` cho before, `d9c1b97` cho after)
   - `CBS_LABEL` — nhãn cho lần chạy

5. **Run All**. Cell dọn dẹp phải chạy được kể cả khi có cell lỗi.

Chạy lần hai với commit và nhãn khác, rồi chạy cell so sánh để in bảng.

Nếu muốn chạy trực tiếp không qua notebook:

```bash
python benchmarks/bench_runner.py run \
  --base-url http://127.0.0.1:3000 --pid <server-pid> \
  --label after --commit $(git rev-parse HEAD) \
  --out-dir benchmarks/results

python benchmarks/bench_runner.py compare \
  benchmarks/results/before-*.json benchmarks/results/after-*.json
```

---

## An toàn: đọc trước khi chạy

### Đừng trỏ vào database production

Notebook mặc định chỉ gọi các endpoint đọc. Nhưng nếu bật `writeScenarios` trong `scenarios.json`
thì request sẽ tạo đơn và **giữ ghế thật**. Trên TiDB production dùng chung, việc đó ảnh hưởng
người dùng thật.

Hãy dùng bản sao database, hoặc chỉ chạy phần đọc. Notebook có in cảnh báo nếu host trông giống
production (tên chứa `prod` và `tidbcloud`).

Kể cả khi chỉ đọc, việc chạy vẫn tạo tải lên database production. Đừng chạy lâu vào giờ cao điểm.

### Cách an toàn nhất: dựng database riêng

`provision_bench_db.ts` tạo một database anh em trên cùng cluster. Cùng region nên độ trễ không
đổi, phép so sánh vẫn công bằng, nhưng tách hẳn khỏi dữ liệu thật.

```bash
# Xem trước, không ghi gì
npx tsx benchmarks/provision_bench_db.ts

# Tạo thật: CREATE DATABASE, migrate, copy dữ liệu
npx tsx benchmarks/provision_bench_db.ts --apply
```

Script làm ba việc: tạo `cinema_bench` với charset giống bản gốc, chạy `prisma migrate deploy` để
schema đúng như code đang test, rồi copy dữ liệu bằng `INSERT ... SELECT`. Câu lệnh chạy bên trong
TiDB nên 28 nghìn dòng `showtime_seats` không phải truyền qua máy bạn.

Đổi tên database bằng `BENCH_DB_NAME`. Muốn dựng lại từ đầu thì thêm `--force` (xoá database cũ).

Sau đó dùng chuỗi kết nối trỏ vào `cinema_bench` làm Kaggle Secret. Script chỉ in URL đã che mật
khẩu — đừng dán chuỗi thật vào notebook hay file commit.

### Giới hạn tần suất sẽ làm hỏng phép đo

Bốn bộ đếm đang chạy trong `src/api/middlewares/rate-limit.middleware.ts`:

| Bộ đếm | Giới hạn | Áp dụng cho |
|---|---|---|
| `globalLimiter` | 300 request / 15 phút / IP | mọi `/api/*` trừ callback thanh toán |
| `authLimiter` | 5 request / 60 giây / IP | đăng nhập, đăng ký, quên mật khẩu |
| `seatHoldLimiter` | 10 request / 60 giây / user | `POST /api/bookings/hold` |
| `emailLimiter` | 1 request / 60 giây | các endpoint gửi email |

Đo một cách ngây thơ sẽ nhận 429 sau 300 request và hoá ra đang đo bộ đếm chứ không đo ứng dụng.

Notebook xử lý như sau:

- `app.set("trust proxy", 1)` khiến phần tử cuối của `X-Forwarded-For` được dùng làm khoá đếm. Phần
  đo luân chuyển 40 IP tổng hợp mỗi lần, lấy từ dải dành cho tài liệu RFC 5737 (`198.51.100.x`,
  `203.0.113.x`, `192.0.2.x`) — không định tuyến được trên Internet nên không lẫn với IP thật.
- 40 IP × 300 request = 12 000 request mỗi lần đo trước khi bị chặn. Bài đo nặng nhất khoảng 3 000
  request, vẫn dưới ngưỡng.
- 429 được đếm riêng, không cộng vào số request thành công.
- Có một bài đo `limiter_check` **cố ý** vượt hạn mức, để chứng minh bộ đếm chạy. Kết quả đúng là
  khoảng 299 lần thành công rồi phần còn lại bị chặn.
- Phần đo ghi file `_ip_ledger.json`: địa chỉ đã dùng sẽ tránh trong 15 phút sau, vì bộ đếm Redis
  giữ số suốt cửa sổ đó. Hai lần chạy liền nhau không giẫm chân nhau.

**Nếu bạn đo trên host Render đã deploy thì những điều trên không giúp được.** Proxy của Render ghi
IP thật của bạn vào `X-Forwarded-For`, nên `trust proxy 1` sẽ lấy IP egress của bạn và bạn chỉ có
300 request / 15 phút. Muốn đo remote tử tế thì phải tắt bộ đếm ở server bằng biến môi trường, hoặc
chấp nhận rằng mọi số sau 300 request đều là 429.

### Một process không nói được gì về chạy nhiều máy

Notebook chạy một process Node, một pool database 10 kết nối
(`src/data-access/prisma/client.ts`). Vì vậy:

- RPS tuyệt đối phản ánh khoảng cách Kaggle tới database, không phải Render. Trên Kaggle, p50
  khoảng 100 ms cho `/api/movies` gần như toàn bộ là thời gian mạng, không phải CPU xử lý.
- Không thấy tranh chấp giữa nhiều bản chạy song song.
- Không có Nginx như production.

So sánh before/after vẫn hợp lệ vì cả hai chịu cùng độ trễ và cùng một database. Nhưng đừng dùng số
tuyệt đối để dự đoán production.

---

## Kết quả bình thường và bất thường

**Bình thường:**

- Số request thành công xấp xỉ tổng số request, không có 5xx
- p95 không quá khoảng 3 lần p50. Nếu p95 hoặc p99 vọt lên 10 lần p50 thì có hàng đợi hoặc timeout
  (throttling cho phép 100 request đồng thời, hàng đợi 50, chờ tối đa 2 giây)
- CPU tăng theo tải nhưng không chạm trần trước khi RPS bão hoà
- RAM đi ngang ở nửa sau. Tăng ở nửa đầu là bình thường, do JIT và pool kết nối khởi tạo

**Bất thường:**

| Dấu hiệu | Có thể do |
|---|---|
| 429 xuất hiện ở bài đo bình thường | Hết hạn mức IP, hoặc bộ đếm Redis dùng chung với người khác |
| Có 5xx | Lỗi thật — xem mã lỗi, rồi xem `server.log` |
| p99 lớn hơn p95 nhiều | Request phải xếp hàng, hoặc pool kết nối database cạn |
| RPS tăng mà độ trễ cũng tăng | Đã bão hoà |
| RAM tăng đều suốt thời gian | Rò rỉ bộ nhớ, hoặc cache không giới hạn |
| `/health` cũng chậm | Vấn đề ở phần đo hoặc mạng, không phải logic nghiệp vụ |

---

## Các endpoint public

Lấy từ `src/api/routes/*.ts`:

| Method | Đường dẫn | Ghi chú |
|---|---|---|
| GET | `/health` | Kiểm tra sống; miễn gatekeeper, giới hạn tần suất và throttling |
| GET | `/health/ready` | Kiểm tra sẵn sàng; gọi database, trả 503 nếu chưa sẵn sàng |
| GET | `/api/movies` | Danh sách phim |
| GET | `/api/movies/:id` | Chi tiết phim (cần UUID hợp lệ) |
| GET | `/api/cinemas`, `/api/cinema` | Danh sách rạp (hai đường dẫn, cùng router) |
| GET | `/api/cinemas/:id` | Chi tiết rạp |
| GET | `/api/showtimes` | Danh sách suất chiếu |
| GET | `/api/showtimes/:id` | Chi tiết suất chiếu |
| GET | `/api/showtimes/:id/seats` | Sơ đồ ghế |
| POST | `/api/payments/vnpay/ipn`, `/vnpay/return`, `/sepay/webhook` | Callback từ provider; miễn giới hạn tần suất và throttling, xác thực bằng chữ ký HMAC |

`/api/rooms` và `/api/seats` cần quyền ADMIN. `/api/bookings/*` cần JWT. `/api/auth/*` public nhưng
có `authLimiter` 5 lần mỗi phút.

Benchmark chỉ dùng `/health`, `/api/movies`, `/api/cinemas`, `/api/showtimes`.

---

## Nên đo commit nào

Đã build và chạy thật từng commit với TiDB hiện tại:

| Commit | Dùng được không | Lý do |
|---|---|---|
| `phase-1-baseline` (29d57ba, 23/10/2026) | **Không** | `src/data-access/prisma/client.ts` thời điểm đó chưa hỗ trợ TLS. Chạy với TiDB Cloud thì mọi query timeout 30 giây, gặp lỗi `P2039 pool timeout`, `/api/movies` trả 500 sau 60 giây |
| `99a7c56` (27/10/2026) | **Được — mốc before tốt nhất** | Đã có TLS (chính commit này là bản sửa TLS) và composite index. Chưa có giới hạn tần suất, cache Redis, throttling, gatekeeper. Ba endpoint đọc đều trả 200 |
| `999ff0a` (09/11/2026) | Được | Bắt đầu có `globalLimiter` và cache Redis |
| `d7d829f` (15/11/2026) | Được | Thêm gatekeeper và throttling |

**Vì sao `99a7c56` vẫn đọc được schema hiện tại:** ba migration sau đó chỉ **thêm** bảng mới
(`reservations`, `checkout_keys`, `payment_events`, `outbox_messages`) và cột cho phép null
(`reservation_id`, `owner_booking_id`, `checkout_url`…). Các cột mà code cũ đọc không bị đổi tên
hay xoá. Prisma client của `99a7c56` chỉ đọc những cột nó biết, nên cột thừa không gây lỗi.

**Cảnh báo:** nếu commit before của bạn cũ hơn `99a7c56` thì phải vá TLS trong bản checkout tạm
(không sửa repo), hoặc trỏ vào database local. Nếu commit đó cũ hơn một migration có `MODIFY COLUMN`
không tương thích, nó có thể không đọc được dữ liệu hiện tại — khi đó chỉ còn hai cách: đo trên host
Render đã deploy, hoặc lấy snapshot database đúng thời điểm commit.

---

## Những giới hạn cần biết

1. **Giới hạn tần suất.** Xem mục An toàn. Đo từ xa bị chặn ở 300 request mỗi 15 phút.

2. **Chỉ một process.** Không đo được chạy nhiều máy, không đo tranh chấp giữa các bản chạy song
   song. Deployment thật chạy `numInstances: 2` (xem `render.yaml`), nên mức đồng thời thực tế giữa
   hai process không được đo ở đây.

3. **Độ trễ mạng chi phối kết quả.** Trên Kaggle, mỗi lượt tới Upstash khoảng 223 ms và tới TiDB
   khoảng 794 ms (suy ra từ lần chạy 2026-12-07). Đó là khoảng cách địa lý, không phải CPU của
   Express. Mọi con số tuyệt đối phải đọc theo tinh thần này; chỉ chiều và tỉ lệ cải thiện là dùng
   được.

4. **Phải bật Redis thì phép so sánh mới có nghĩa.** Cache là thứ được thêm vào giữa hai mốc.
   `RedisCacheService.get()` trả `null` khi không có kết nối, nên tắt Redis khiến cả before lẫn
   after đều truy vấn database mỗi request — đo như vậy chỉ thấy độ trễ tới TiDB, không thấy tác
   dụng của cache.

   Notebook từ chối khởi động nếu thiếu `REDIS_URL`. Nếu chủ động muốn đo đường không có cache thì
   đặt `CBS_NO_REDIS=1`, và phải hiểu kết quả là "không có cache", không phải "cache không giúp gì".

5. **Worker chạy cùng process.** `server.ts` khởi động booking expiration (30 giây), outbox (5
   giây) và hai payment reconciler (30 giây). Chúng gọi database định kỳ và tạo nhiễu nền. Nhiễu
   này có thật, nhưng có ở cả hai lần chạy nên so sánh vẫn công bằng.

6. **Khởi động chậm.** Prisma client và pool kết nối cần vài giây đầu để ấm. Phần đo gửi trước một
   số request làm nóng (mặc định 3–6) rồi loại chúng khỏi kết quả.

7. **Phần đo phải là bản mới nhất.** Lần chạy 2026-12-07 dùng dataset upload **trước** khi
   `ipsPerScenario` giảm từ 40 xuống 20, nên file JSON ghi `ipsPerScenario: 40`. Không gây cảnh báo
   chỉ vì hai lần đo cách nhau 20 phút. **Upload lại dataset** trước lần chạy tới, nếu không chạy
   hai lần liền nhau sẽ gặp lại cảnh báo hết dải IP.

### Về việc đợi giữa hai lần chạy

`scenarios.json` đặt `ipsPerScenario = 20`, tức 140 địa chỉ mỗi lần đo trên tổng 762. Năm lần chạy
liên tiếp vẫn không dùng lại địa chỉ nào, nên không cần đợi chỉ vì giới hạn tần suất.

Tuy vậy notebook vẫn đợi (mặc định 16 phút) trước lần đo thứ hai, vì hai lý do khác:

- TiDB và Upstash cần thời gian lắng sau một đợt tải. Đo ngay có thể thấy độ trễ cao hơn do hàng
  đợi kết nối chưa rút hết.
- Before và after nên chịu cùng điều kiện mạng. Hai lần cách nhau vài phút có thể rơi vào hai trạng
  thái mạng khác nhau, và chênh lệch khi đó là nhiễu.

Notebook tự tính thời gian còn lại từ file kết quả gần nhất và đếm ngược. Muốn bỏ qua thì đặt
`CBS_SKIP_COOLDOWN=1`.

---

## Kết quả chính: Kaggle 2026-12-07

Đây là lần chạy hợp lệ đầu tiên. Redis kết nối được, server do chính notebook khởi động (health sẵn
sàng sau 1.0 giây, không phải 0.0 giây như khi một process cũ còn giữ port), và hai lần đo cách nhau
19 phút 49 giây.

Dữ liệu gốc ở [`results/2026-12-07-kaggle-redis/`](results/2026-12-07-kaggle-redis/).

```
Môi trường : Kaggle 4 vCPU / 31 GB, Node v22.23.4
before     : 99a7c56   (chưa có cache, giới hạn tần suất, throttling)
after      : d9c1b97   (có cache và giới hạn tần suất)
Redis      : Upstash, kết nối thành công
```

### Đọc con số tuyệt đối cho đúng

Đây là số đo trên Kaggle, không phải số của hệ thống. Kaggle đặt xa cả Upstash lẫn TiDB Cloud, nên
mỗi lượt đi về tốn hàng trăm mili-giây:

| Đường đi | p50 đo được |
|---|---|
| Một lượt tới Redis | khoảng 223 ms |
| Một lượt tới database | khoảng 794 ms |

Vì thế 441 ms cho một lần đọc từ cache là con số của khoảng cách địa lý, không phải của code. Trên
production (Render Singapore → Upstash Singapore → TiDB Singapore) mỗi lượt chỉ vài mili-giây và mọi
giá trị tuyệt đối sẽ khác hoàn toàn.

Cái dùng được là chiều và độ lớn tương đối của cải thiện, vì chúng đo tỉ lệ và ít phụ thuộc khoảng
cách.

### Bảng so sánh

| Bài đo | Số worker | RPS trước → sau | p50 | p95 | 429 |
|---|---|---|---|---|---|
| `health_baseline` | 8 | 2 231 → 2 053 (−8%) | 3 → 3 ms | 6.7 → 6.9 ms | 0 / 0 |
| `movies_steady` | 16 | 15.7 → **31.9 (+104%)** | 794 → **441 ms** (−44%) | 1 356 → **445 ms** (−67%) | 0 / 0 |
| `cinemas_steady` | 8 | 11.4 → **16.3 (+42%)** | 459 → 440 ms (−4%) | 517 → **445 ms** (−14%) | 0 / 0 |
| `showtimes_steady` | 8 | 2.9 → **13.9 (+381%)** | 1 608 → **492 ms** (−69%) | 2 003 → **655 ms** (−67%) | 0 / 0 |
| `mixed_reads` | 24 | 7.3 → **46.0 (+530%)** | 1 349 → **446 ms** (−67%) | 4 319 → **474 ms** (−89%) | 0 / 0 |
| `limiter_check` | 4 | 6.7 → 9.4 | 652 → 441 ms | 723 → 442 ms | 0 / **21** |
| `probe_invalid_param` | 4 | 1 547 → 17.9 (−99%) | 2 → **223 ms** | 4.4 → 223 ms | 0 / 0 |

CPU đỉnh 173% của một core (khoảng 43% của máy 4 core) ở cả hai bên. RAM đỉnh 268 → 325 MB.

### Ba điều rút ra

**Cache hoạt động thật, và bằng chứng là độ ổn định chứ không phải tốc độ.**

| Bài đo | p50 → p95 trước | p50 → p95 sau |
|---|---|---|
| `movies` | 794 → 1 356 ms (+71%) | 441 → 445 ms (+1%) |
| `cinemas` | 459 → 517 ms (+13%) | 440 → 445 ms (+1%) |

Ở after, p95 chỉ cao hơn p50 đúng 1%. Đó là dấu hiệu của đọc từ cache: mọi request đi cùng một
đường, cùng chi phí. Ở before, p95 cao hơn 71% — đó là độ biến động của một query database thật.
Nếu cache không hoạt động, after sẽ có độ biến động giống before.

**Thông lượng tăng vì dùng hết số worker đồng thời, không phải vì CPU nhanh hơn.**

Tỉ lệ dùng hết khả năng = RPS thực tế ÷ (số worker ÷ p50):

| Bài đo | Trước | Sau |
|---|---|---|
| `movies_steady` | 78% | 88% |
| `cinemas_steady` | 66% | 90% |
| `showtimes_steady` | 58% | 86% |
| `mixed_reads` | 41% | 86% |

`mixed_reads` từ 41% lên 86%. Trước đây mỗi worker phải chờ database với thời gian biến động mạnh
(p95 gấp 3.2 lần p50), nên phần lớn thời gian worker ngồi không. Khi độ trễ ổn định, cùng số worker
đó phục vụ được hơn gấp đôi số request.

Đây là chỉ số nên trích dẫn nhất, vì nó là tỉ lệ nên không bị ảnh hưởng bởi khoảng cách địa lý.

**Cái giá là thêm một lượt đi về Redis, thấy rõ ở `probe_invalid_param`.**

```
trước: 2 ms      sau: 223 ms     (chậm khoảng 111 lần)
```

Endpoint này trả 400 ngay khi vào handler, không chạm cache. Nó chỉ đi qua `globalLimiter` dùng
`RedisStore`, nên 223 ms chính là một lượt đi về tới Upstash. Kiểm tra lại bằng số:

```
probe     (1 lượt Redis)  = 223 ms
movies    (2 lượt Redis)  = 441 ms  ≈ 223 × 2
cinemas   (2 lượt Redis)  = 440 ms
showtimes (2 lượt Redis)  = 492 ms
```

Mọi endpoint `/api/*` giờ chịu thêm một lượt tới Redis cho việc đếm request, bất kể có đọc cache hay
không. Trên production chi phí này là vài mili-giây; trên Kaggle là 223 ms vì khoảng cách. Đây là
đánh đổi có chủ đích, để nhiều instance chia sẻ chung một hạn mức (xem `render.yaml` với
`numInstances: 2`).

### CPU: nút thắt là mạng

| Giai đoạn | CPU | Nghĩa là |
|---|---|---|
| `health_baseline` | 100–173% | Chạy trong process, không qua mạng — đây là CPU thật của Express |
| `movies` / `cinemas` / `showtimes` | khoảng 5–15% | Đang chờ Redis |
| `probe_invalid_param` | 100–173% | Kiểm tra dữ liệu đầu vào chạy CPU, không chạm cache |

CPU chỉ cao ở hai bài đo không chạm mạng. Mọi bài đo có cache đều gần 0% CPU. Số liệu xác nhận toàn
bộ thời gian là chờ mạng, không phải xử lý.

Vì vậy CPU và RAM ở đây không phản ánh chất lượng code, chúng phản ánh việc process đang chờ.

### RAM: tăng nhẹ, không rò rỉ

```
trước: đỉnh 268 MB, cuối 183 MB
sau  : đỉnh 325 MB, cuối 231 MB   (+48 MB)
```

48 MB là ioredis cộng buffer cho việc chuyển dữ liệu cache — hợp lý.

Biểu đồ có vài cú giảm lớn (268 xuống 148 MB ở giây 27; 325 xuống 195 MB ở giây 21). Đó là garbage
collection của V8, không phải process khởi động lại: PID giữ nguyên và bài đo tiếp theo chạy ngay
sau đó. Sau mỗi lần như vậy, RAM ổn định đến cuối.

### Một điểm bất thường

`cinemas_steady` ở before có max 7 419 ms trong khi p95 chỉ 517 ms. Một request đơn lẻ chờ gấp 14
lần p95, nghi do pool kết nối cạn (`connectionLimit: 10` trong
`src/data-access/prisma/client.ts`). Không ảnh hưởng kết luận, nhưng đáng xem nếu muốn tối ưu tiếp.

---

## Kết quả trên máy dev 12 vCPU

Số này đo trên máy dev có độ trễ thấp tới TiDB, nên gần với production hơn về giá trị tuyệt đối.
Dùng để đối chiếu chiều hướng, không so trực tiếp với bảng Kaggle ở trên.

Máy 12 vCPU / 24 GB, Node 24.18, TiDB Cloud Singapore, Redis bật. Before `99a7c56`, after `d9c1b97`,
cùng một `scenarios.json`.

> **Phạm vi so sánh — đọc trước khi trích dẫn.** Giữa hai mốc có 49 commit, nhưng chỉ một commit
> chạm vào đường đọc được đo: `999ff0a` (giới hạn tần suất và cache Redis). 48 commit còn lại là
> thanh toán, worker, checkout, cổng vào — không ảnh hưởng tới `/api/movies`, `/api/cinemas`,
> `/api/showtimes`. Vì vậy bảng dưới đo đúng tác động của pattern, nhưng tên gọi chính xác là
> "trước và sau khi thêm pattern", không phải "trước và sau tối ưu hiệu năng".
>
> Kiểm chứng:
> `git log --oneline 99a7c56..d9c1b97 -- src/business/services/movie.service.ts src/business/services/showtime.service.ts src/business/services/cinema.service.ts`

| Bài đo | RPS trước → sau | p95 trước → sau | 429 |
|---|---|---|---|
| `health_baseline` | 4 418 → 4 325 | 4.3 → 4.4 ms | 0 / 0 |
| `movies_steady` | 98 → **147 (+51%)** | 189 → **110 ms** (−42%) | 0 / 0 |
| `cinemas_steady` | 82 → 75 | 104 → 105 ms | 0 / 0 |
| `showtimes_steady` | 18 → **46 (+152%)** | 507 → **190 ms** (−63%) | 0 / 0 |
| `mixed_reads` | 47 → **144 (+206%)** | 984 → **210 ms** (−79%) | 0 / 0 |
| `limiter_check` | 42 → 40 | 102 → 106 ms | 0 / 21 |
| `probe_invalid_param` | 3 707 → 76 | 2 → 55 ms | 0 / 0 |

CPU đỉnh 123% → 169% của một core. RAM đỉnh 348 → 295 MB.

Đọc bảng này:

- `/api/movies` và `/api/showtimes` nhanh hơn rõ rệt, đúng như mong đợi với cache Redis
  (`movies:all` giữ 300 giây, `showtimes:query:*` giữ 180 giây)
- `/health` gần như không đổi (4 418 → 4 325 RPS). Đúng như mong đợi vì nó không đi qua database
  hay cache. Đây là bằng chứng phần đo không thiên lệch: nếu cả hai bên đều "nhanh hơn" thì vấn đề
  nằm ở cách đo chứ không phải code

Riêng `probe_invalid_param` tụt từ 3 707 xuống 76 RPS: endpoint này không chạm cache nên chỉ chịu
thêm lượt đi về Redis cho việc đếm request, và ở đây nó bộc lộ rõ nhất.
