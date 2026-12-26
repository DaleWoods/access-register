"use client";

import type { ComponentProps } from "react";

/**
 * For choosing rows to do something with. Pressing Enter on an ordinary tick box presses
 * the first button of the form it is in, so somebody going down a list with the keyboard
 * would answer for everybody they had ticked. On this one it does nothing.
 */
export function TickBox(props: Omit<ComponentProps<"input">, "type" | "onKeyDown">) {
  return (
    <input
      {...props}
      type="checkbox"
      onKeyDown={(event) => {
        if (event.key === "Enter") event.preventDefault();
      }}
    />
  );
}
