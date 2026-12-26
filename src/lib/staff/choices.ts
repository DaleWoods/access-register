import { z } from "zod";
import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import type { StaffChoices } from "@/lib/staff/columns";

/**
 * How last month's staff list was read, so this month's needs no answers. Kept
 * with the app's settings because there is one HR system, not one per vendor.
 */

const KEY = "staffList";

const choices = z.record(
  z.object({
    field: z.enum(["email", "number", "name", "status", "leaveDate"]),
    dateOrder: z.enum(["DMY", "MDY"]).optional(),
    orderChecked: z.boolean().optional(),
    statuses: z.record(z.enum(["HERE", "LEFT"])).optional(),
  }),
);
const saved = z.object({ mapping: z.record(z.string()), choices });

export type SavedColumns = { mapping: Record<string, string>; choices: StaffChoices };

/** Choices from the browser, or none if they make no sense: the questions are then asked again. */
export function readStaffChoices(value: unknown): StaffChoices {
  const parsed = choices.safeParse(value);
  return parsed.success ? parsed.data : {};
}

export async function savedStaffColumns(): Promise<SavedColumns | null> {
  const row = await prisma.appSetting.findUnique({ where: { key: KEY } });
  const parsed = saved.safeParse(row?.value);
  return parsed.success ? parsed.data : null;
}

export async function saveStaffColumns(columns: SavedColumns): Promise<void> {
  const value = columns as Prisma.InputJsonValue;
  await prisma.appSetting.upsert({ where: { key: KEY }, create: { key: KEY, value }, update: { value } });
}
