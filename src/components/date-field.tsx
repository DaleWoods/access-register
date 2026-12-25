"use client";

import { useState } from "react";
import type { FieldState } from "@prisma/client";
import { formatDate } from "@/components/ui";

/** What somebody can say about a date. "NEVER" is stored as captured with no date. */
type Known = FieldState | "NEVER";

/**
 * A date, and what is known about it.
 *
 * The two boxes move together. Emptying a date used to leave "Captured" beside
 * it, which is how the register records that there is no such date, so clearing
 * a wrong last login marked the account as never used, and dormant.
 */
export function DateField({
  label,
  name,
  value = null,
  state,
  none,
  disabled = false,
}: {
  label: string;
  name: string;
  value?: Date | null;
  state: FieldState;
  /** What it means when there is no such date. Left out where there always is one. */
  none?: string;
  disabled?: boolean;
}) {
  // Beside "N/A" there can be one from before the vendor stopped giving it.
  const [date, setDate] = useState(state === "CAPTURED" ? formatDate(value) : "");
  const [known, setKnown] = useState<Known>(
    state === "CAPTURED" && !value ? (none ? "NEVER" : "BLANK") : state,
  );
  return (
    <div>
      <label className="label" htmlFor={name}>
        {label}
      </label>
      <div className="flex gap-2">
        <input
          id={name}
          type="date"
          name={name}
          value={date}
          onChange={(e) => {
            setDate(e.target.value);
            if (e.target.value) setKnown("CAPTURED");
            else if (known === "CAPTURED") setKnown("BLANK");
          }}
          required={known === "CAPTURED"}
          disabled={disabled}
          className="input"
        />
        <select
          name={`${name}State`}
          aria-label={`What is known about ${label.toLowerCase()}`}
          value={known}
          onChange={(e) => {
            setKnown(e.target.value as Known);
            if (e.target.value !== "CAPTURED") setDate("");
          }}
          disabled={disabled}
          title="“Not captured” is work still to do. “N/A” means this vendor will never provide it."
          className="input w-44"
        >
          <option value="CAPTURED">Date given</option>
          {none ? <option value="NEVER">{none}</option> : null}
          <option value="BLANK">Not captured</option>
          <option value="NOT_EXPOSED">N/A – not exposed</option>
        </select>
      </div>
    </div>
  );
}
