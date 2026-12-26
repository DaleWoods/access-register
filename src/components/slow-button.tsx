"use client";

import type { ComponentProps } from "react";
import { useFormStatus } from "react-dom";

/**
 * A button for something that can take a while. Until the form has been dealt with, every
 * one in it is switched off, so that nobody presses again to find out whether it worked,
 * and the one that was pressed says what is going on. With `name=""` it is the only one.
 */
export function SlowButton({
  working,
  name = "pressed",
  value = "",
  ...button
}: Omit<ComponentProps<"button">, "type"> & { working?: string }) {
  const { pending, data } = useFormStatus();
  const pressed = pending && (!name || data.get(name) === value);
  return (
    <button
      {...button}
      type="submit"
      name={name}
      value={value}
      disabled={pending || button.disabled}
      aria-busy={pressed || undefined}
    >
      {pressed && working ? working : button.children}
    </button>
  );
}
