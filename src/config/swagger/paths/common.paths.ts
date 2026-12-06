export const commonPaths = {
  "/health": {
    get: {
      tags: ["Health"],

      summary:
        "Kiểm tra tình trạng hoạt động của API server",

      responses: {
        200: {
          description:
            "Server đang hoạt động bình thường",

          content: {
            "application/json": {
              schema: {
                $ref:
                  "#/components/schemas/HealthResponse",
              },
            },
          },
        },
      },
    },
  },
  "/health/ready": {
    get: {
      tags: ["Health"],
      summary: "Kiểm tra DB và Redis trước khi nhận lưu lượng",
      responses: {
        200: { description: "Các dependency bắt buộc đã sẵn sàng" },
        503: { description: "Ít nhất một dependency bắt buộc chưa sẵn sàng" },
      },
    },
  },
};
