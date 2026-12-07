# Kết quả benchmark — 2026-12-07 (Kaggle, Redis bật)

> ✅ **Lần chạy hợp lệ.** Đây là dữ liệu nên trích dẫn. Bản phân tích đầy đủ nằm ở
> [README của `benchmarks/`](../../README.md#-kết-quả-chính--kaggle-2026-12-07-redis-bật).

## Điều kiện đo

```
Môi trường : Kaggle 4 vCPU / 31 GB, Node v22.23.4, Python 3.13.18
before     : 99a7c56  2026-12-07T09:42:53Z   (chưa có cache / limiter / throttling)
after      : d9c1b97  2026-12-07T10:02:42Z   (cache-aside + rate limiting)
Cách nhau  : 19 phút 49 giây  (đủ để cửa sổ rate-limit 15 phút reset)
Redis      : Upstash, kết nối thành công — "Redis: đã kết nối và ready ✓"
Server     : do notebook khởi động, health 200 sau 1.0 s
```

Hai dấu hiệu xác nhận lần chạy này đáng tin, mà hai lần trước không có:

- `health: 200 — server sẵn sàng sau 1.0s`. Con số 0.0 s ở lần trước nghĩa là một process cũ còn
  giữ port đang trả lời, không phải process vừa spawn.
- `Redis: đã kết nối và ready ✓`. Lần trước Redis bị xoá khỏi môi trường nên cache là no-op.

## Files

| File | Nội dung |
|---|---|
| `before-20261207-094254.json` | Kết quả `99a7c56`, gồm sampling CPU/RSS từng 200 ms |
| `after-20261207-100242.json` | Kết quả `d9c1b97`, cùng định dạng |

Hai file này là đầu vào của `bench_runner.py compare`; mọi bảng trong README đều tính từ chúng.

## Tóm tắt

| Scenario | RPS | p50 |
|---|---|---|
| `movies_steady` | 15.7 → **31.9** (+104%) | 794 → **441 ms** (−44%) |
| `cinemas_steady` | 11.4 → **16.3** (+42%) | 459 → 440 ms |
| `showtimes_steady` | 2.9 → **13.9** (+381%) | 1 608 → **492 ms** (−69%) |
| `mixed_reads` | 7.3 → **46.0** (+530%) | 1 349 → **446 ms** (−67%) |
| `health_baseline` | 2 231 → 2 053 (−8%) | 3 → 3 ms |

## ⚠️ Không đọc con số tuyệt đối như số của hệ thống

Kaggle đặt xa cả Upstash lẫn TiDB Cloud. Từ dữ liệu suy ra:

| Đường đi | p50 |
|---|---|
| 1 round-trip tới Redis (Upstash) | ~223 ms |
| 1 round-trip tới DB (TiDB) | ~794 ms |

Vì thế `441 ms` cho một lần **cache hit** là chi phí khoảng cách địa lý, không phải chi phí của
code. Trên production (Render Singapore → Upstash Singapore → TiDB Singapore) mỗi lượt chỉ vài
mili-giây, và mọi giá trị tuyệt đối sẽ khác hoàn toàn.

**Dùng được:** chiều thay đổi, tỉ lệ phần trăm, và hiệu suất dùng concurrency — vì đó là các
đại lượng tỉ lệ, ít phụ thuộc khoảng cách.

## Hai ghi chú khi đọc dữ liệu

**RSS giảm mạnh là GC, không phải restart.** Biểu đồ có cú giảm 268 → 148 MB (before, 27 s) và
325 → 195 MB (after, 21 s). PID giữ nguyên và `health_baseline` chạy tiếp ngay sau đó, nên đây
là major GC của V8. RSS ổn định đến cuối lần đo — không có rò rỉ.

**`cinemas_steady` ở `before` có max = 7 419 ms** trong khi p95 chỉ 517 ms. Một request đơn lẻ
chờ gấp 14 lần p95, nghi connection pool cạn (`connectionLimit: 10`). Không ảnh hưởng kết luận
nhưng đáng điều tra nếu muốn tối ưu tiếp.

## Cảnh báo về harness đã dùng

Hai file JSON ghi `"ipsPerScenario": 40`, tức bản harness **cũ hơn** bản trong repo (đã giảm
xuống 20). Nguyên nhân: dataset Kaggle `hezu06/benchmarks` được upload trước khi có thay đổi đó.

Không gây cảnh báo `IP ADDRESS SPACE EXHAUSTED` ở lần này chỉ vì hai lần đo cách nhau gần 20
phút — quota đã reset. **Upload lại dataset trước lần chạy tới**, nếu không chạy hai lần liền
nhau sẽ gặp lại cảnh báo đó và số 429 sẽ không phải thuộc tính của code.
