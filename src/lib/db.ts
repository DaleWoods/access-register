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

/** Transaction client type, for helpers that must run inside an import commit. */
export type Tx = Omit<
  PrismaClient,
  "$connect" | "$disconnect" | "$on" | "$transaction" | "$use" | "$extends"
>;
