import "dotenv/config";
import app from "./app.js";
import { container } from "./config/container.js";
import { prisma } from "./data-access/prisma/client.js";
import { closeRedis } from "./infrastructure/cache/redis.client.js";

const PORT = Number(process.env.PORT ?? 3000);

const server = app.listen(PORT, () => {
  console.log(`Cinema Booking System API running on port ${PORT}`);
  container.bookingExpirationWorker.start();
  container.outboxWorker.start();
  container.paymentReconciliationWorker.start();
  container.sepayReconciliationWorker.start();
});

const gracefulShutdown = (signal: string) => {
  console.log(`Received ${signal}. Shutting down gracefully...`);
  const workersStopped = Promise.all([
    container.bookingExpirationWorker.stop(),
    container.outboxWorker.stop(),
    container.paymentReconciliationWorker.stop(),
    container.sepayReconciliationWorker.stop(),
  ]);
  server.close(async () => {
    try {
      await workersStopped;
      await Promise.allSettled([prisma.$disconnect(), closeRedis()]);
      console.log("Database and Redis disconnected. Server closed cleanly.");
      process.exit(0);
    } catch (err) {
      console.error("Error during disconnect:", err);
      process.exit(1);
    }
  });

  setTimeout(() => {
    console.error(
      "Could not close connections in time, forcefully shutting down",
    );
    process.exit(1);
  }, 10_000).unref();
};

process.on("SIGTERM", () => gracefulShutdown("SIGTERM"));
process.on("SIGINT", () => gracefulShutdown("SIGINT"));
