import { expireStaleBookings } from "./booking-expiration.js";
import { withShowtimeLock } from "./booking-transaction.js";
import { prisma } from "../prisma/client.js";
import type {
  CreateShowtimeData,
  ShowtimeFilters,
  ShowtimeRepository,
  UpdateShowtimeData,
} from "../../business/interfaces/showtime.interface.js";
import type { Showtime, ShowtimeSeatView } from "../../business/models/showtime.model.js";
import { ConflictError } from "../../shared/errors/index.js";

function isPrismaErrorWithCode(error: unknown, code: string): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as Record<string, unknown>).code === code
  );
}

const showtimeInclude = {
  movie: true,
  room: {
    include: {
      cinema: true,
    },
  },
} as const;

type BasePrismaShowtime = NonNullable<Awaited<ReturnType<typeof prisma.showtime.findFirst>>>;

type PopulatedPrismaShowtime = BasePrismaShowtime & {
  movie?: any;
  room?: any;
};

function mapShowtime(showtime: PopulatedPrismaShowtime): Showtime {
  const { movie, room, ...rest } = showtime;
  return {
    ...rest,
    basePrice: Number(showtime.basePrice),
    ...(movie ? { movie } : {}),
    ...(room ? { room } : {}),
  };
}

export class PrismaShowtimeRepository implements ShowtimeRepository {
  async findAll(filters: ShowtimeFilters = {}): Promise<Showtime[]> {
    const now = new Date();
    const nextDay = filters.date ? new Date(filters.date.getTime() + 24 * 60 * 60 * 1000) : undefined;
    const lowerBound = filters.date && filters.date > now ? filters.date : now;
    const showtimes = await prisma.showtime.findMany({
      where: {
        ...(filters.movieId !== undefined ? { movieId: filters.movieId } : {}),
        ...(filters.roomId !== undefined ? { roomId: filters.roomId } : {}),
        ...(filters.cinemaId !== undefined ? { room: { cinemaId: filters.cinemaId } } : {}),
        status: filters.status ?? "SCHEDULED",
        ...(filters.date !== undefined && nextDay !== undefined
          ? { startTime: { gt: lowerBound, lt: nextDay } }
          : { startTime: { gt: now } }),
      },
      include: showtimeInclude,
      orderBy: { startTime: "asc" },
    });
    return showtimes.map(mapShowtime);
  }

  async findById(id: string): Promise<Showtime | null> {
    const showtime = await prisma.showtime.findUnique({
      where: { id },
      include: showtimeInclude,
    });
    return showtime ? mapShowtime(showtime) : null;
  }

  async findOverlapping(roomId: string, startTime: Date, endTime: Date, excludeId?: string): Promise<Showtime | null> {
    const showtime = await prisma.showtime.findFirst({
      where: {
        roomId,
        status: { not: "CANCELLED" },
        ...(excludeId !== undefined ? { id: { not: excludeId } } : {}),
        startTime: { lt: endTime },
        endTime: { gt: startTime },
      },
    });
    return showtime ? mapShowtime(showtime) : null;
  }

  async findSeats(showtimeId: string): Promise<ShowtimeSeatView[]> {
    await expireStaleBookings({ showtimeId });
    const seats = await prisma.showtimeSeat.findMany({
      where: { showtimeId, seat: { active: true } },
      include: { seat: true },
      orderBy: [{ seat: { rowLabel: "asc" } }, { seat: { seatNumber: "asc" } }],
    });
    return seats.map((item) => ({ ...item, price: Number(item.price) }));
  }

  async create(data: CreateShowtimeData): Promise<Showtime> {
    const showtime = await prisma.$transaction(async (transaction) => {
      const created = await transaction.showtime.create({
        data: {
          movieId: data.movieId,
          roomId: data.roomId,
          startTime: data.startTime,
          endTime: data.endTime,
          basePrice: data.basePrice,
          ...(data.status !== undefined ? { status: data.status } : {}),
        },
      });
      const seats = await transaction.seat.findMany({
        where: { roomId: data.roomId, active: true },
        select: { id: true, type: true },
      });
      if (seats.length > 0) {
        const base = Number(data.basePrice);
        await transaction.showtimeSeat.createMany({
          data: seats.map((seat) => {
            let seatPrice = base;
            if (seat.type === "VIP") {
              seatPrice = Math.round(base * 1.25);
            } else if (seat.type === "COUPLE") {
              seatPrice = Math.round(base * 1.5);
            }
            return {
              showtimeId: created.id,
              seatId: seat.id,
              price: seatPrice,
            };
          }),
        });
      }
      return created;
    });
    return mapShowtime(showtime);
  }

  async update(id: string, data: UpdateShowtimeData): Promise<Showtime | null> {
    const current = await prisma.showtime.findUnique({ where: { id } });
    if (!current) return null;

    try {
      const updated = await withShowtimeLock(id, async (transaction) => {
        const owned = await transaction.showtimeSeat.count({ where: { showtimeId: id, status: { in: ["HELD", "BOOKED"] } } });
        if (owned && (data.roomId !== undefined || data.status !== undefined || data.startTime !== undefined)) {
          throw new ConflictError("Không thể thay đổi suất chiếu có ghế đang giữ hoặc đã đặt");
        }
        const result = await transaction.showtime.update({
          where: { id },
          data: {
            ...(data.movieId !== undefined ? { movieId: data.movieId } : {}),
            ...(data.roomId !== undefined ? { roomId: data.roomId } : {}),
            ...(data.startTime !== undefined ? { startTime: data.startTime } : {}),
            ...(data.endTime !== undefined ? { endTime: data.endTime } : {}),
            ...(data.basePrice !== undefined ? { basePrice: data.basePrice } : {}),
            ...(data.status !== undefined ? { status: data.status } : {}),
          },
        });

        if (data.roomId !== undefined && data.roomId !== current.roomId) {
          await transaction.showtimeSeat.deleteMany({ where: { showtimeId: id } });
          const seats = await transaction.seat.findMany({
            where: { roomId: data.roomId, active: true },
            select: { id: true, type: true },
          });
          if (seats.length > 0) {
            const base = Number(data.basePrice ?? current.basePrice);
            await transaction.showtimeSeat.createMany({
              data: seats.map((seat) => {
                let seatPrice = base;
                if (seat.type === "VIP") {
                  seatPrice = Math.round(base * 1.25);
                } else if (seat.type === "COUPLE") {
                  seatPrice = Math.round(base * 1.5);
                }
                return {
                  showtimeId: id,
                  seatId: seat.id,
                  price: seatPrice,
                };
              }),
            });
          }
        } else if (data.basePrice !== undefined) {
          const newBase = Number(data.basePrice);
          await transaction.showtimeSeat.updateMany({
            where: { showtimeId: id, status: "AVAILABLE", seat: { type: "STANDARD" } },
            data: { price: newBase },
          });
          await transaction.showtimeSeat.updateMany({
            where: { showtimeId: id, status: "AVAILABLE", seat: { type: "VIP" } },
            data: { price: Math.round(newBase * 1.25) },
          });
          await transaction.showtimeSeat.updateMany({
            where: { showtimeId: id, status: "AVAILABLE", seat: { type: "COUPLE" } },
            data: { price: Math.round(newBase * 1.5) },
          });
        }
        return result;
      });
      return mapShowtime(updated);
    } catch (error) {
      if (isPrismaErrorWithCode(error, "P2025")) return null;
      if (isPrismaErrorWithCode(error, "P2003")) {
        throw new ConflictError("Showtime has related booking data");
      }
      throw error;
    }
  }

  async delete(id: string): Promise<Showtime | null> {
    const showtime = await prisma.showtime.findUnique({ where: { id } });
    if (!showtime) return null;
    try {
      const deleted = await prisma.showtime.delete({ where: { id } });
      return mapShowtime(deleted);
    } catch (error) {
      if (isPrismaErrorWithCode(error, "P2025")) return null;
      if (isPrismaErrorWithCode(error, "P2003")) {
        throw new ConflictError("Showtime has related booking data");
      }
      throw error;
    }
  }
}
