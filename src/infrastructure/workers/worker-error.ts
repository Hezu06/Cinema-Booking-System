// Never emit raw messages, stacks, driver metadata, or provider responses.
// Diagnostics use allowlisted schema identifiers, validated codes, and fixed descriptions.
const errorNames = new Set([
  "Error", "TypeError", "RangeError", "SyntaxError", "AbortError", "TimeoutError",
  "SqlError", "CircuitBreakerError", "CircuitBreakerTimeoutError",
  "PrismaClientKnownRequestError", "PrismaClientUnknownRequestError",
  "PrismaClientInitializationError", "PrismaClientRustPanicError",
  "PrismaClientValidationError",
]);

const connectionCodes = new Set([
  "ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "EPIPE", "ENOTFOUND", "EAI_AGAIN",
  "ER_GET_CONNECTION_TIMEOUT", "ER_CONNECTION_TIMEOUT", "ER_SOCKET_TIMEOUT",
  "ER_CONNECTION_ALREADY_CLOSED",
]);

const workerModels = new Set([
  "Booking", "BookingSeat", "CheckoutKey", "OutboxMessage", "Payment",
  "PaymentEvent", "Reservation", "ShowtimeSeat", "Ticket",
]);

const schemaIdentifiers = new Set([
  "bookings", "booking_seats", "checkout_keys", "outbox_messages", "payments",
  "payment_events", "reservations", "showtime_seats", "tickets",
  "reservation_id", "owner_booking_id", "checkout_bank", "checkout_url",
  "check_count", "lease_token", "lease_until", "next_check_at", "protect_until",
  "review_required",
]);

type Category =
  | "database_connectivity"
  | "database_schema"
  | "database_transaction"
  | "database"
  | "external_service"
  | "application";

function errorFields(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)
    : {};
}

export function describeWorkerError(error: unknown, external: boolean) {
  const fields = errorFields(error);
  const name = typeof fields.name === "string" && errorNames.has(fields.name)
    ? fields.name
    : error instanceof Error ? "Error" : "UnknownError";
  const prismaCode = [fields.code, fields.errorCode].find(
    (code): code is string => typeof code === "string" && /^P[1-6]\d{3}$/.test(code),
  );
  const meta = errorFields(fields.meta);
  const cause = errorFields(fields.cause);
  const adapterCause = errorFields(errorFields(meta.driverAdapterError).cause);
  const driverCode = [fields.errno, cause.errno, meta.code, adapterCause.originalCode]
    .map((code) => typeof code === "number" ? String(code) : code)
    .find((code): code is string => typeof code === "string" &&
      /^(?:104[0459]|1054|1146|120[35]|1213|200[236]|2013|45012|45028)$/.test(code));
  const model = typeof meta.modelName === "string" && workerModels.has(meta.modelName)
    ? meta.modelName
    : undefined;
  const schemaObject = [adapterCause.column, meta.column, adapterCause.table, meta.table]
    .map((value) => typeof value === "string" ? value.split(".").at(-1) : undefined)
    .find((value) => value !== undefined && schemaIdentifiers.has(value));

  const networkCode = [fields.code, cause.code].find(
    (code): code is string => typeof code === "string" && connectionCodes.has(code),
  );

  const diagnostic = { errorName: name, prismaCode, networkCode, model, schemaObject };
  const describe = (category: Category, message: string) => ({
    ...diagnostic,
    category,
    message,
    driverCode,
  });

  if (prismaCode === "P2021" || driverCode === "1146") {
    return describe("database_schema", "A required database table is missing");
  }
  if (prismaCode === "P2022" || driverCode === "1054") {
    return describe("database_schema", "A required database column is missing");
  }
  if (prismaCode === "P1003" || driverCode === "1049") {
    return describe("database_schema", "The configured database does not exist");
  }
  if (["P1000", "P1010"].includes(prismaCode ?? "") ||
      ["1044", "1045"].includes(driverCode ?? "")) {
    return describe("database_connectivity", "Database authentication or authorization failed");
  }
  if (["P1001", "P1002", "P1008", "P1011", "P1017", "P2024", "P2037"].includes(prismaCode ?? "") ||
      ["1040", "1203", "2002", "2003", "2006", "2013", "45012", "45028"].includes(driverCode ?? "") ||
      (networkCode && !external)) {
    return describe("database_connectivity", "Database connection, connection pool, or operation timed out or failed");
  }
  if (prismaCode === "P2028") {
    return describe("database_transaction", "Database transaction could not start or finish");
  }
  if (prismaCode === "P2034" || ["1205", "1213"].includes(driverCode ?? "")) {
    return describe("database_transaction", "Database transaction hit a write conflict, lock timeout, or deadlock");
  }
  if (prismaCode || name.startsWith("PrismaClient") || name === "SqlError") {
    return describe("database", "Prisma or its database driver rejected the operation");
  }
  if (external) {
    if (name === "TimeoutError" || name === "AbortError" ||
        name === "CircuitBreakerTimeoutError" || networkCode === "ETIMEDOUT") {
      return describe("external_service", "Provider request timed out or was aborted");
    }
    if (name === "CircuitBreakerError") {
      return describe("external_service", "Circuit breaker rejected the provider request");
    }
    return describe("external_service", "Provider request failed");
  }
  return describe("application", "Worker operation failed");
}
