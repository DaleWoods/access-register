import { PrismaClient } from "@prisma/client";
// Plain JS helper, shared with the deploy bootstrap which runs under bare
// node before any build step exists.
import { composeDatabaseUrl } from "./database-url.mjs";

const globalForPrisma = globalThis as unknown as { prisma?: PrismaClient };

export const prisma =
  globalForPrisma.prisma ??
  new PrismaClient({
    // Applies the schema and connection-limit parameters when the platform
    // supplies a bare connection string. See database-url.mjs.
    datasourceUrl: composeDatabaseUrl() ?? undefined,
    // Prisma gives up on a transaction after five seconds. The live server is
    // small, and writing down a few thousand accounts takes it longer than that.
    transactionOptions: { maxWait: 20_000, timeout: 120_000 },
    log: process.env.NODE_ENV === "development" ? ["warn", "error"] : ["error"],
  });

if (process.env.NODE_ENV !== "production") globalForPrisma.prisma = prisma;

/**
 * A long list, a part at a time. Written all in one go, a few thousand rows take
 * more memory than the live server has.
 */
export async function inParts<T>(items: T[], write: (part: T[]) => Promise<unknown>): Promise<void> {
  const size = 500;
  for (let i = 0; i < items.length; i += size) await write(items.slice(i, i + size));
}

/**
 * For the biggest import and the longest staff list. On the live server, with somebody else
 * using it, either can take well over a minute, and it may have to wait for the other first.
 */
export const LONG_WRITE = { timeout: 300_000 };

/**
 * Did the database stop this because somebody else was writing to the same things? It does
 * that when they got there first (P2034), when each was waiting for the other (40P01), and
 * when it was told not to wait (55P03). None of it was written, and it can be tried again.
 */
export function gotInTheWay(error: unknown): boolean {
  const { code, message = "" } = error as { code?: string; message?: string };
  return code === "P2034" || /"(40P01|55P03)"/.test(message);
}

/** Transaction client type, for helpers that must run inside an import commit. */
export type Tx = Omit<
  PrismaClient,
  "$connect" | "$disconnect" | "$on" | "$transaction" | "$use" | "$extends"
>;
