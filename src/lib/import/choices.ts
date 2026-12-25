import { z } from "zod";
import type { ColumnChoices } from "@/lib/import/columns";

const schema = z.record(
  z.object({
    field: z.string(),
    dateOrder: z.enum(["DMY", "MDY"]).optional(),
    orderChecked: z.boolean().optional(),
    emptyMeans: z.enum(["unknown", "never"]).optional(),
    statuses: z.record(z.enum(["ACTIVE", "DISABLED", "REMOVED"])).optional(),
  }),
);

/**
 * Saved or submitted column choices, or none if they do not make sense. Losing
 * them only means the questions are asked again, which is always safe.
 */
export function readChoices(value: unknown): ColumnChoices {
  const parsed = schema.safeParse(value);
  return parsed.success ? parsed.data : {};
}
