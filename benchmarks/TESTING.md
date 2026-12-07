# Kiểm thử

Danh sách toàn bộ test của dự án: mỗi test kiểm tra cái gì, chạy bằng lệnh nào, và — phần hay bị
bỏ qua nhất — test nào thực sự đáng tin, test nào chỉ tỏ ra đáng tin.

Hiệu năng (RPS, độ trễ, CPU, RAM) là chuyện khác, xem [README.md](README.md).

---

## Mục lục

- [Đọc file này thế nào](#đọc-file-này-thế-nào)
- [Chạy thử](#chạy-thử)
- [Bảng tổng hợp](#bảng-tổng-hợp)
- [Test nghiệp vụ: tiền và ghế](#test-nghiệp-vụ-tiền-và-ghế)
  - [Thanh toán và đối soát](#thanh-toán-và-đối-soát)
  - [Giữ ghế, đặt vé, tranh chấp](#giữ-ghế-đặt-vé-tranh-chấp)
  - [Hàng đợi gửi email (outbox)](#hàng-đợi-gửi-email-outbox)
- [Test hạ tầng: khi provider sập hoặc tải tăng](#test-hạ-tầng-khi-provider-sập-hoặc-tải-tăng)
  - [Circuit breaker](#circuit-breaker)
  - [Thử lại (retry)](#thử-lại-retry)
  - [Giới hạn tần suất](#giới-hạn-tần-suất)
  - [Cache](#cache)
  - [Health check](#health-check)
- [Benchmark hiệu năng](#benchmark-hiệu-năng)
- [Những chỗ còn hở](#những-chỗ-còn-hở)
- [Kinh nghiệm viết test của dự án này](#kinh-nghiệm-viết-test-của-dự-án-này)
- [Test nào ra đời vì bug nào](#test-nào-ra-đời-vì-bug-nào)

---

## Đọc file này thế nào

Mỗi test ghi bốn thứ: **chạy bằng lệnh gì**, **nó kiểm tra điều gì**, **cần chuẩn bị gì**, và
**đã ai thử làm hỏng nó chưa**.

Cột cuối là quan trọng nhất. Test nào cũng xanh khi code đúng — điều đáng hỏi là khi code *sai*
thì nó có báo không. Một test không bao giờ báo sai thì không bảo vệ được gì, dù nó chạy xanh
mỗi ngày.

Cách mình kiểm chứng: cố ý phá code, chạy test, xem nó có báo lỗi thật không, rồi khôi phục code.
Trong bảng dưới mình ghi lại đã phá cái gì.

Ba mức:

| Ghi trong bảng | Nghĩa là |
|---|---|
| **Đã thử phá** | Cố ý làm hỏng code, test báo lỗi đúng chỗ, rồi khôi phục |
| **Chạy trên code cũ** | Chạy test với bản code trước khi sửa, nó báo lỗi — chứng minh test bắt được bug thật |
| **Chưa thử** | Test xanh, nhưng chưa ai chứng minh nó biết báo lỗi |

Hiện tại cả 13 test đều đã được kiểm chứng theo một trong hai cách đầu.

---

## Chạy thử

Nhóm nhanh, không cần database hay server ngoài:

```bash
npm run test:retry
npm run test:vnpay
npm run test:sepay-resilience
npm run test:all-circuit-breakers
npm run test:google-circuit-breaker
npm run test:health-resilience
```

Nhóm cần Redis trong `.env`:

```bash
npm run test:rate-limit-and-cache
npm run test:ingress
```

Nhóm cần database thật — đọc cảnh báo bên dưới trước:

```bash
npm run test:data-integrity      # ghi vào cinema_bench, tự dọn
npm run test:outbox              # ghi vào cinema_bench, tự dọn
npm run test:expiration          # không lưu gì, chạy trong transaction rồi rollback
npm run test:abandoned-checkout  # dùng server giả, không cần DB ghi
```

RIêng `test:payment-resilience` cần đặt biến môi trường mới kiểm tra được circuit breaker:

```bash
PAYMENT_RESILIENCE_PROFILE=G2 npm run test:payment-resilience
```

> **Đừng chạy `scripts/test-email-verification.ts`.** File này tạo user thật trong database
> production và gửi email thật qua Brevo. Nó cố tình không có lệnh npm nào — xem
> [mục còn hở](#test-email-verification-ghi-vào-production).

---

## Bảng tổng hợp

| # | Test | Lệnh | Cần gì | Đã kiểm chứng chưa |
|---|---|---|---|---|
| 1 | Thử lại có giới hạn | `test:retry` | không cần gì | Đã thử phá 3 cách |
| 2 | Ký URL thanh toán VNPAY | `test:vnpay` | không cần gì | Đã thử phá: bỏ nhân 100 |
| 3 | Circuit breaker SePay | `test:sepay-resilience` | server giả | Chạy trên code cũ: 19/23 |
| 4 | Circuit breaker toàn hệ thống | `test:all-circuit-breakers` | server giả | Đã thử phá: breaker không mở |
| 5 | Circuit breaker Google | `test:google-circuit-breaker` | server giả | Đã thử phá: breaker không mở |
| 6 | Thanh toán qua 3 giai đoạn | `PAYMENT_RESILIENCE_PROFILE=G2` | server giả | Chạy G0/G1/G2 đều đúng |
| 7 | Health check | `test:health-resilience` | không cần gì | Đã thử phá: luôn báo READY |
| 8 | Chặn request ở cổng vào | `test:ingress` | Redis | Đã thử phá: tắt kiểm tra secret |
| 9 | Giới hạn tần suất và cache | `test:rate-limit-and-cache` | Redis | Đã thử phá: limiter không chặn |
| 10 | Đơn bỏ dở | `test:abandoned-checkout` | server giả | Server giả trả 91 vs 99 |
| 11 | Hết hạn giữ ghế | `test:expiration` | database | Chạy trên code cũ |
| 12 | Tranh chấp ghế, gửi trùng | `test:data-integrity` | database | Phá cả 6 phép kiểm tra |
| 13 | Hàng đợi outbox | `test:outbox` | database | Đã thử phá 3 cách |

Sáu test tự in tổng số lần kiểm tra khi chạy: retry 22, sepay 23, integrity 20, outbox 20,
abandoned 11, expiration 11 — cộng lại 107. Bảy test còn lại viết kiểm tra rải rác, không có tổng
thống nhất, nên đừng trích một con số chung cho cả bộ.

---

## Test nghiệp vụ: tiền và ghế

Đây là nhóm quan trọng nhất. Sai ở đây nghĩa là khách mất tiền, hoặc một ghế bán cho hai người.

### Thanh toán và đối soát

#### SePay: `test:sepay-resilience`

Kiểm tra circuit breaker của SePay có thật sự mở khi provider sập không; lỗi 401 (sai cấu hình
của mình) có bị hiểu nhầm là provider sập không; việc thử lại có đúng số lần không; chữ ký webhook
có phân biệt được thật và giả không.

Dùng server giả, không cần credentials thật.

**Vì sao test này tồn tại:** circuit breaker của SePay trước đây chưa bao giờ hoạt động. Lý do:
breaker đếm lỗi bằng cách bắt exception, nhưng gateway lại *trả về* object lỗi thay vì ném
exception, nên mỗi lỗi bị tính là thành công.

Đo cụ thể: cho provider trả lỗi 503 mười sáu lần liên tiếp, breaker vẫn báo `failedCalls=0` và
giữ trạng thái `CLOSED` — tức là nó không hề bảo vệ gì cả. Đây là provider đang chạy thật trên
production.

Chạy test với bản code cũ: báo lỗi 19/23, đúng 4 chỗ liên quan breaker.

Một chi tiết đáng chú ý: không phải lỗi nào cũng tính là lỗi của provider. `SEPAY_ORDER_NOT_LISTED`
(đơn không có trong trang đầu) và `SEPAY_ORDER_PENDING` (khách chưa chuyển khoản) là provider trả
lời bình thường, không phải sự cố. Nếu tính chúng là lỗi, breaker sẽ mở đúng lúc khách đang chuyển
khoản — hỏng còn nặng hơn bug ban đầu.

#### Đơn bỏ dở: `test:abandoned-checkout`

Ba kết cục có thể xảy ra khi khách mở trang thanh toán rồi bỏ đi, và test này đảm bảo chúng không
bị nhập làm một:

- Provider nói "không có giao dịch này" → sau hai lần xác nhận thì được nhả ghế
- Provider báo lỗi hoặc không trả lời → **không** được nhả ghế
- Thanh toán đã thành công → không được đụng vào

**Vì sao quan trọng:** trước đây cả ba trường hợp đều bị hiểu là "không biết", nên đơn treo vĩnh
viễn ở trạng thái chờ. Đã có 9 đơn bị kẹt thật như vậy.

#### Ghế được giữ trong bao lâu: `test:expiration`

Kiểm tra thời hạn bảo vệ của một lần thanh toán đang chờ. Hết hạn thì ghế được trả lại; thanh toán
đã thành công thì luôn được bảo vệ; thanh toán không có thời hạn cũng không bị coi là hết hạn.

Chạy trong transaction rồi rollback, nên không ghi gì vào database.

**Vì sao đáng chú ý:** lần đầu mình sửa bug này, chính test này bắt được hai lỗi nữa trong bản sửa
của mình. Thứ nhất, trong MySQL `NULL > NOW()` trả về `NULL` chứ không phải `FALSE`, nên thanh
toán chưa có thời hạn bị hiểu nhầm là đã hết hạn. Thứ hai, thanh toán thành công không được tính
là đang bảo vệ. Cả hai đều dẫn tới nhả ghế của người đã trả tiền.

#### Ba test cũ hơn

`test:vnpay`, `test:payment-resilience`, `test:all-circuit-breakers`, `test:google-circuit-breaker`
có trước, xem bảng tổng hợp. Một điều cần biết: `test:payment-resilience` mặc định chạy ở profile
G0, mà G0 tắt circuit breaker — xem [mục còn hở](#testpayment-resilience-mặc-định-không-kiểm-tra-breaker).

### Giữ ghế, đặt vé, tranh chấp

#### `test:data-integrity`

Đây là test trả lời câu hỏi: hai người cùng bấm đặt một ghế thì chuyện gì xảy ra.

Kiểm tra:

- N người giữ cùng một ghế cùng lúc → đúng một người được, còn lại nhận lỗi xung đột
- Ghế sau đó trỏ đúng về người thắng và đúng lượt giữ của họ
- Gửi cùng một lượt giữ hai lần → chỉ ra một đơn
- Người khác không dùng được lượt giữ của người ta
- Gửi lại cùng một `Idempotency-Key` → cùng một lần thanh toán
- Callback thanh toán về hai lần → không sinh hai vé
- Quét toàn database, không có dòng nào mâu thuẫn

Ghi vào `cinema_bench` rồi tự dọn.

**Vì sao không viết thành unit test:** điều cần kiểm tra là `SELECT ... FOR UPDATE` — một cơ chế
khoá của database. Nếu giả lập database thì cơ chế đó biến mất, và test sẽ xanh dù code hỏng. Chỉ
có nhiều kết nối thật tranh nhau trên cùng một dòng mới kiểm tra được.

Kết quả: 6 người, 3 vòng → 20/20. 12 người, 5 vòng → 20/20, tức 60 lần giữ ghế cho ra đúng 5
người thắng và 55 lần nhận lỗi xung đột.

Phần "đã kiểm chứng chưa": sáu phép quét database tự chứng minh bằng cách cố ý tạo dữ liệu sai
trong transaction rồi rollback — in ra `6/6 phép quét bắt được`.

Hai chỗ dễ bị lừa, đã xử lý:

- Hai lần xác nhận thanh toán dùng **hai bộ sinh mã vé khác nhau**. Nếu dùng cùng bộ, vé trùng sẽ
  bị ràng buộc `ticket_code @unique` chặn, và lỗi trông giống như "đã được bảo vệ" — trong khi
  thực ra ràng buộc database che mất lỗi.
- Phép quét "ghế phải có lượt giữ" ban đầu báo 36 dòng vi phạm và **không bao giờ báo lỗi lại
  được** nữa, vì mình so với chính con số 36 đó. Đã thu hẹp phạm vi quét. 36 dòng kia là dữ liệu
  mẫu, giống hệt ở production.

### Hàng đợi gửi email (outbox)

#### `test:outbox`

Khi thanh toán xong, hệ thống không gửi email ngay mà đưa vào một hàng đợi. Nhiều worker cùng lấy
việc từ hàng đợi này, nên phải đảm bảo hai worker không gửi trùng một email.

Test kiểm tra tám tình huống:

1. Hai worker lấy việc cùng lúc → mỗi người lấy một việc khác nhau
2. Việc đang có worker làm → không ai lấy lại được
3. Worker cũ bị treo, worker mới nhận việc → worker cũ **không** đánh dấu xong được nữa
4. Việc hết hạn chờ → worker khác nhận lại được, với mã mới
5. Gửi thất bại → hẹn giờ thử lại
6. Thử lần cuối vẫn thất bại → đánh dấu chết, không thử nữa
7. Worker chết giữa lúc làm việc cuối → lần lấy việc sau đánh dấu chết
8. Email bị bỏ qua (đơn bị huỷ) → đánh dấu bỏ qua, không ghi giờ gửi

Ghi vào `cinema_bench` rồi tự dọn.

Phần "đã kiểm chứng chưa": phá cả hai lớp kiểm tra khoá → test báo lỗi với `4 lần lấy lại được`,
tức cùng một việc bị bốn worker lấy. Phá chỉ một lớp thì test vẫn xanh — đúng, vì code có hai lớp
bảo vệ và mỗi lớp một mình vẫn đủ.

Đáng nói: lần đầu mình phá code mà test **vẫn xanh 20/20**. Hoá ra phần kiểm tra đó vô nghĩa, vì
hàng đợi luôn còn việc khác để lấy. Phải rút hết việc khác trước thì mới kiểm tra được đúng điều
cần kiểm tra.

---

## Test hạ tầng: khi provider sập hoặc tải tăng

Nhóm này trả lời: lúc có sự cố, hệ thống tự bảo vệ có đúng không.

### Circuit breaker

Năm gateway, mỗi cái có breaker riêng:

| Gateway | Test | Breaker mở khi |
|---|---|---|
| Gửi email (Brevo) | `test-all-circuit-breakers` | Provider trả lỗi 5xx hoặc timeout |
| Đăng nhập Google | `test-google-circuit-breaker` | Provider trả lỗi 5xx |
| Phim (TMDB) | `test-all-circuit-breakers` | Provider trả lỗi 5xx, có dữ liệu dự phòng |
| VNPAY | `test-payment-resilience` G2 | 3 lỗi → mở, sau đó tự đóng lại khi provider khoẻ |
| **SePay** | `test-sepay-resilience` | 3 lỗi → mở. **Trước đây không bao giờ mở** |

Bài học chung khi đọc breaker: breaker đếm lỗi bằng cách bắt exception. Nếu hàm được bảo vệ *trả
về* object lỗi thay vì ném exception, breaker sẽ hiểu là thành công. Trước khi tin một breaker,
hãy xem hàm đó ném lỗi hay trả về lỗi.

### Thử lại (retry)

#### `test:retry`

Hàm `executeWithRetry` thử lại một thao tác thất bại, với thời gian chờ tăng dần. Đây là unit
test thuần — không cần database, không cần server, và kiểm tra chính xác được vì có thể truyền
vào một hàm "ngủ giả" để ghi lại thời gian chờ thay vì chờ thật.

Chín nhóm kiểm tra:

| Nhóm | Điều được đảm bảo |
|---|---|
| 1 | Thời gian chờ tăng gấp đôi mỗi lần, nhưng không vượt mức trần |
| 2 | Thời gian chờ ngẫu nhiên nằm trong khoảng 0 đến mức trần |
| 3 | Không chờ sau lần thử cuối; số lần chờ = số lần thử trừ 1 |
| 4 | Khi không cần thử lại thì dừng ngay, không chờ |
| 5 | Số lần thử luôn ít nhất là 1, kể cả khi truyền vào số vô lý |
| 6 | Hết thời gian tổng thì dừng, và không chờ nếu chờ sẽ vượt hạn |
| 7 | Thời gian còn lại giảm dần và không bao giờ nhỏ hơn 1 |
| 8 | Exception từ thao tác được ném ra ngoài, không bị nuốt |
| 9 | Chỉ thử lại khi được phép, và trả về kết quả của lần cuối |

Nhóm 7 quan trọng hơn vẻ ngoài: code gọi hàm này dùng `Math.min(timeoutMs, remainingMs)` để đặt
thời gian chờ request. Nếu `remainingMs` bằng 0 hoặc không phải số, request sẽ bị huỷ ngay lập tức.

**Một lỗi thật tìm ra khi viết test:** truyền `maxAttempts` không phải số (ví dụ `NaN`) thì hàm
**không chạy thao tác lần nào** và trả về `undefined`, dù khai báo kiểu là `Promise<TResult>`.
Không chạm tới được từ production vì cả VNPAY và SePay đều làm sạch cấu hình trước, nhưng đó là bẫy
cho người viết sau. Đã sửa.

Phần "đã kiểm chứng chưa": phá ba cơ chế riêng biệt, cả ba đều bị bắt:
- Bỏ mức trần → thời gian chờ thành 100, 200, 400, 800, 1600 thay vì dừng ở 1000
- Bỏ điều kiện dừng ở lần cuối → chờ 4 lần thay vì 3
- Bỏ phần ngẫu nhiên → vẫn chờ dù được yêu cầu không chờ

### Giới hạn tần suất

#### `test:ingress`

Kiểm tra lớp chặn ở cổng vào: header giả bị loại bỏ, thiếu secret thì bị từ chối, và khi quá tải
thì trả về 503 kèm hướng dẫn chờ.

Điều đáng chú ý nhất: thông báo thanh toán từ VNPAY **không bao giờ bị chặn**, kể cả khi đang quá
tải. Vì provider gửi lại rất nhanh, nhanh hơn giới hạn của mình. Bị chặn ở đây nghĩa là tiền đã
chuyển mà hệ thống không ghi nhận.

#### `test:rate-limit-and-cache`

Kiểm tra bộ đếm request: đăng nhập sai 5 lần thì lần thứ 6 bị chặn.

**Test này từng là test giả, và đó là lỗi nặng nhất tìm được trong bộ test.** Hai chỗ cộng lại:

1. Limiter không chặn thì chỉ in cảnh báo rồi đi tiếp.
2. Cuối hàm có `process.exit(0)` trong khối `finally`. Khối `finally` chạy *trước* khi lỗi thoát
   ra, nên nó kết thúc chương trình với mã thành công kể cả khi kiểm tra bên trong vừa báo lỗi.

Đo được: phá limiter thành `limit: 100000` (giới hạn hỏng hoàn toàn) → test vẫn báo thành công.
Thêm kiểm tra vào cũng không cứu được, phải bỏ `process.exit(0)` mới báo lỗi. Sau khi sửa, cùng
phép phá đó cho ra lỗi rõ ràng.

### Cache

Nằm trong `test:rate-limit-and-cache`. Kiểm tra rằng key `movies:all` được ghi vào Redis và hai lần
gọi liên tiếp trả về dữ liệu giống nhau.

Cố tình **không** kiểm tra "lần hai nhanh hơn lần một". Trên máy local, đo được 113.9 ms cho lần
đầu và 110.1 ms cho lần sau — chênh 3%, là nhiễu chứ không phải tín hiệu. Kiểm tra điều đó sẽ
lúc đúng lúc sai. Độ trễ của cache do benchmark đo, đúng chỗ của nó.

### Health check

#### `test:health-resilience`

Kiểm tra: component bắt buộc hỏng thì hệ thống báo chưa sẵn sàng; component tắt thì báo tắt; khi
breaker đang nửa mở thì số lần thử bị giới hạn; request ra ngoài bị huỷ đúng lúc.

---

## Benchmark hiệu năng

Không phải test đúng sai. Xem [README.md](README.md).

| Tài liệu | Nội dung |
|---|---|
| [README.md](README.md) | Đo tải, CPU, RAM; kết quả Kaggle ngày 2026-12-07 |
| [results/2026-12-07-kaggle-redis/](results/2026-12-07-kaggle-redis/) | Lần chạy hợp lệ — dùng số ở đây |
| [results/2026-12-07-kaggle/](results/2026-12-07-kaggle/) | Lần chạy hỏng, giữ lại để đối chiếu |

---

## Những chỗ còn hở

Phần này có vì "tất cả test đều xanh" thường bị hiểu là "mọi thứ ổn". Không phải vậy.

### `test:payment-resilience` mặc định không kiểm tra breaker

```ts
process.env.VNPAY_BREAKER_ENABLED = PROFILE === "G2" ? "true" : "false";
```

Chạy `npm run test:payment-resilience` mà không đặt gì thêm thì nó chạy profile G0, tức **tắt
breaker**. Kết quả in ra `breaker: CLOSED, failedCalls: 0` kể cả khi provider vừa trả lỗi liên
tiếp, đọc qua tưởng breaker hỏng.

Breaker chỉ thật sự được kiểm tra khi tự đặt `PAYMENT_RESILIENCE_PROFILE=G2`, và hiện không có
lệnh npm nào làm việc đó. Mình đã chạy G2 và nó đúng, nhưng cái tên `test:payment-resilience` gây
hiểu nhầm.

Chưa sửa. Nên thêm một lệnh riêng cho G2, hoặc đổi mặc định.

### Chưa test phần worker ghép email

`test:outbox` kiểm tra hàng đợi ở tầng dữ liệu (khoá, thử lại, đánh dấu chết). Nó **không** chạy
phần `OutboxWorker.runOnce()` — tức phần ghép email với đơn hàng rồi gọi gửi.

Nếu phần đó sai, ví dụ gửi email cho đơn đã huỷ, test hiện tại không bắt được. Rủi ro ở mức trung
bình vì đoạn code đó ngắn và có kiểm tra trạng thái đơn, nhưng chưa có gì chạy lại nó.

### Không test việc đổi provider giữa lúc thanh toán

Đã test được việc gửi trùng và việc từng breaker hoạt động. Chưa test tình huống khách chọn VNPAY,
quay lại, rồi chọn SePay. Code đã xử lý (đóng lần thanh toán cũ của provider kia trước), nhưng
đường đó mới chỉ được kiểm tra bằng tay.

### `test-email-verification` ghi vào production

File `scripts/test-email-verification.ts`:

- Không có lệnh npm nào (cố ý)
- Tạo user thật trong database production `cinema_booking`
- Gửi email thật qua Brevo

Đừng đưa nó vào bất kỳ lệnh chạy gộp nào. Nếu cần test luồng xác thực email, phải trỏ
`DATABASE_URL` vào database bench và thay phần gửi email bằng bản giả trước.

### Bốn pattern hạ tầng chưa có test

| Pattern | Nơi cài | Ghi chú |
|---|---|---|
| Template Method | `polling-worker.ts` | Lớp cha của 4 worker, chưa test |
| Tắt server êm | `server.ts` SIGTERM/SIGINT | Chưa test, có hạn chờ 10 giây |
| Kiểm tra dữ liệu đầu vào | `validate.middleware.ts` | Chỉ test gián tiếp |
| Phân loại lỗi | `shared/errors/app.error.ts` | 9 loại, test gián tiếp qua mã lỗi |

---

## Kinh nghiệm viết test của dự án này

Rút ra từ lỗi thật đã mắc, không phải lý thuyết.

### Test không báo lỗi được thì không bảo vệ được gì

Đã có **ba** trường hợp test của chính mình không thể báo lỗi:

- Phép quét "ghế phải có lượt giữ" báo 36 dòng và không bao giờ báo lỗi lại được, vì mình so với
  chính con số 36 đó (`36 ≤ 36` luôn đúng).
- Test outbox vẫn xanh dù phá code, vì hàng đợi luôn còn việc khác để lấy.
- `test:rate-limit-and-cache` nuốt mọi lỗi bằng `process.exit(0)` trong `finally`.

Cách phòng: cố ý tạo vi phạm, chạy test, xem mã thoát. Cụ thể là phá code nguồn, chạy, kiểm tra
mã thoát khác 0, rồi khôi phục.

> **Kiểm tra mã thoát, đừng đọc log.** Lệnh `npx tsx test.ts | tail` trả về mã thoát của `tail`,
> không phải của test. Test hỏng vẫn hiện `EXIT=0` nếu đọc sai cách. Dùng
> `npx tsx test.ts > /tmp/out 2>&1; echo $?`.

> **`process.exit(0)` trong `finally` là bẫy.** Nó chạy trước khi lỗi thoát ra, nên biến mọi thất
> bại thành thành công. Phần dọn dẹp không được quyết định kết luận.

### Dữ liệu test phải viết cùng cách với production

Trên cluster này, `NOW()` trả giờ địa phương (+07) còn Prisma ghi giờ UTC:

| Ghi bằng | Đọc bằng | Kết quả với mốc 13:00Z |
|---|---|---|
| driver thô | driver thô | 13:00 ✓ |
| driver thô | Prisma | **20:00** (lệch 7 giờ) |
| Prisma | Prisma | 13:00 ✓ |

Prisma ghi rồi đọc thì nhất quán, và production chỉ làm vậy — nên đây không phải lỗi sản phẩm.
Nhưng dữ liệu test tạo bằng driver thô sẽ bị hiểu là ở tương lai và không bao giờ được xử lý. Quy
tắc: **tạo dữ liệu test bằng Prisma**.

Và so sánh thời gian phải trong cùng một đồng hồ. Dùng `TIMESTAMPDIFF(SECOND, NOW(), ?)` trên
cùng một kết nối, đừng trừ bằng `Date.now()` — chính mình đã bị lỗi này cho ra `-25184s`.

### Import tĩnh làm hỏng việc đổi database

Import tĩnh trong JavaScript bị đưa lên đầu file. Nếu file làm vậy:

```ts
import { X } from "../src/..."   // Prisma khởi tạo ở đây
process.env.DATABASE_URL = benchUrl;   // quá muộn
```

thì Prisma đã kết nối bằng giá trị trong `.env` — **production**.

Chuyện này đã xảy ra thật: một bản test outbox ghi 16 dòng vào `cinema_booking`.

Quy tắc: trong script có đổi `DATABASE_URL`, mọi thứ từ `src/` phải import bằng `await import()`
sau khi đã gán. Và phải kiểm tra **kết nối thật**, không phải biến môi trường:
`SELECT DATABASE() AS d` rồi so sánh. Kiểm tra biến môi trường đã đúng suốt thời gian ghi nhầm,
vì biến đã được đổi.

### Ràng buộc unique có thể che lỗi

Test gửi thanh toán hai lần: nếu cả hai lần dùng **cùng** bộ sinh mã vé, vé trùng sẽ bị ràng buộc
`ticket_code @unique` chặn và lỗi trông giống "đã được bảo vệ". Dùng **khác nhau** thì nếu có lỗi,
hai vé cho cùng một ghế sẽ hiện ra.

### Phải kiểm chứng đúng thứ mình định kiểm chứng

Có lần mình báo "webhook đã được xác thực" trong khi thực ra chỉ tự ký request của mình bằng một
secret tự đặt — kiểm tra bộ xác thực của mình, không phải việc provider gửi thật.

Và có lần relay `+206%` kèm giải thích "nhờ Redis" mà chưa kiểm chứng. Quy tắc: đếm commit chạm
đường đọc, và kiểm tra số học `RPS ≈ concurrency / p50` trước khi kết luận.

---

## Test nào ra đời vì bug nào

| Test | Bug / lý do |
|---|---|
| `test:expiration` | Đơn treo chờ vĩnh viễn, 9 đơn kẹt thật. Nguyên nhân: điều kiện bảo vệ không bao giờ hết hạn |
| `test:abandoned-checkout` | "Không có giao dịch" bị hiểu giống "provider lỗi", nên ghế của đơn bỏ dở không bao giờ được nhả |
| `test:sepay-resilience` | Circuit breaker SePay chưa bao giờ mở, vì gateway trả về lỗi thay vì ném exception |
| `test:data-integrity` | `test:concurrency` trỏ tới file chưa từng tồn tại — không có test đồng thời nào cả |
| `test:outbox` | Hàng đợi có cơ chế khoá phức tạp nhất dự án, và không có test nào |
| `test:retry` | Retry chỉ được test gián tiếp qua VNPAY; và hàm trả `undefined` khi tham số không phải số |

Cả sáu đã nằm trong `develop`.
