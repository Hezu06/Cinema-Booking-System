const bearer = [{ BearerAuth: [] }];
const idParameter = {
  name: "id",
  in: "path",
  required: true,
  schema: { type: "string", format: "uuid" },
  description: "UUID của đơn đặt vé",
};

export const bookingPaths = {
  "/api/bookings": {
    post: {
      tags: ["Bookings"],
      security: bearer,
      summary: "Tạo Booking chờ thanh toán (Customer & Admin)",
      description:
        "Tạo Booking PENDING từ các ghế người dùng đang giữ. Vé chỉ được tạo sau khi VNPAY IPN xác nhận thanh toán.",
      requestBody: {
        required: true,
        content: {
          "application/json": {
            schema: { $ref: "#/components/schemas/BookingInput" },
          },
        },
      },
      responses: {
        "201": {
          description: "Đặt vé thành công",
          content: {
            "application/json": {
              schema: {
                type: "object",
                properties: {
                  success: { type: "boolean", example: true },
                  message: { type: "string", example: "Booking confirmed successfully" },
                  data: { $ref: "#/components/schemas/BookingDetail" },
                },
              },
            },
          },
        },
        "400": { description: "Dữ liệu không hợp lệ hoặc danh sách ghế trùng" },
        "401": { description: "Chưa đăng nhập (Thiếu Bearer Token)" },
        "404": { description: "Suất chiếu hoặc ghế không tồn tại" },
        "409": { description: "Một hoặc nhiều ghế đã bị khách hàng khác đặt trước đó (Chống Double-Booking)" },
      },
    },
    get: {
      tags: ["Bookings"],
      security: bearer,
      summary: "Danh sách tất cả đơn đặt vé trong hệ thống (Admin only)",
      description: "Quản trị viên tra cứu toàn bộ đơn đặt vé trong hệ thống.",
      parameters: [
        { name: "userId", in: "query", schema: { type: "string", format: "uuid" } },
        { name: "showtimeId", in: "query", schema: { type: "string", format: "uuid" } },
        { name: "status", in: "query", schema: { type: "string", enum: ["PENDING", "CONFIRMED", "CANCELLED", "EXPIRED"] } },
        { name: "bookingCode", in: "query", schema: { type: "string" } },
      ],
      responses: {
        "200": { description: "Danh sách đơn đặt vé" },
        "401": { description: "Chưa đăng nhập" },
        "403": { description: "Không có quyền (Chỉ dành cho Admin)" },
      },
    },
  },

  "/api/bookings/hold": {
    post: { tags: ["Bookings"], security: bearer, summary: "Hold seats and receive reservationId",
      requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["showtimeId", "showtimeSeatIds"], properties: {
        showtimeId: { type: "string", format: "uuid" }, showtimeSeatIds: { type: "array", minItems: 1, maxItems: 8, items: { type: "string", format: "uuid" } },
        durationMinutes: { type: "integer", minimum: 1, maximum: 30, default: 10 },
      } } } } }, responses: { "200": { description: "reservationId, heldSeatIds, holdExpiresAt and expiresInSeconds" }, "409": { description: "Seats unavailable or an existing checkout must first be resolved" } } },
  },
  "/api/bookings/release": {
    post: { tags: ["Bookings"], security: bearer, summary: "Release the complete identified reservation",
      requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["reservationId", "showtimeId"], properties: {
        reservationId: { type: "string", format: "uuid" }, showtimeId: { type: "string", format: "uuid" },
      } } } } }, responses: { "200": { description: "releasedCount. Stale reservations release zero seats" }, "409": { description: "Payment outcome still unresolved" } } },
  },

  "/api/bookings/my-bookings": {
    get: {
      tags: ["Bookings"],
      security: bearer,
      summary: "Xem lịch sử đặt vé của chính mình (Customer & Admin)",
      description: "Lấy toàn bộ danh sách các đơn đặt vé của tài khoản đang đăng nhập.",
      responses: {
        "200": { description: "Lịch sử đặt vé" },
        "401": { description: "Chưa đăng nhập" },
      },
    },
  },

  "/api/bookings/{id}": {
    get: {
      tags: ["Bookings"],
      security: bearer,
      summary: "Xem chi tiết một đơn đặt vé",
      description: "Xem đầy đủ thông tin đơn vé, phim, rạp, phòng, danh sách ghế và vé. Khách hàng chỉ xem được vé của mình; Admin xem được tất cả.",
      parameters: [idParameter],
      responses: {
        "200": { description: "Chi tiết đơn đặt vé" },
        "401": { description: "Chưa đăng nhập" },
        "403": { description: "Không có quyền xem đơn vé của người khác" },
        "404": { description: "Đơn đặt vé không tồn tại" },
      },
    },
  },

  "/api/bookings/{id}/cancel": {
    post: {
      tags: ["Bookings"],
      security: bearer,
        summary: "Hủy đơn đặt vé và tự động giải phóng ghế",
        description:
          "Booking đã thanh toán chỉ được hủy trước giờ chiếu ít nhất 2 giờ. Hệ thống trả ghế về AVAILABLE và ghi nhận nghĩa vụ hoàn tiền PENDING để đối soát và xử lý. Thanh toán chưa rõ kết quả trả 409.",
        parameters: [idParameter],
        requestBody: {
          required: false,
          content: {
            "application/json": {
              schema: {
                type: "object",
                properties: { reason: { type: "string", maxLength: 500 } },
              },
            },
          },
        },
        responses: {
          "200": { description: "Hủy vé, nhả ghế sở hữu và ghi nhận hoàn tiền chờ xử lý" },
        "401": { description: "Chưa đăng nhập" },
        "403": { description: "Không có quyền hủy vé của người khác" },
        "404": { description: "Đơn đặt vé không tồn tại" },
        "409": { description: "Đơn vé đã bị hủy hoặc suất chiếu đã bắt đầu" },
      },
    },
  },
};
