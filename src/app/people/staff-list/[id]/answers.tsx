"use client";

import { useId, useLayoutEffect, useRef, useState } from "react";
import { SlowButton } from "@/components/slow-button";
import { TickBox } from "@/components/tick-box";

export type Answer = { decision: string; label: string; needsReason?: boolean };

/**
 * Not called "id". A field with that name hides the id of the form it is in, and
 * React then sends the form without saying which button was pressed.
 */
const boxesIn = (form: HTMLFormElement) => [...form.querySelectorAll<HTMLInputElement>('input[name="chosen"]')];

/**
 * One answer for everybody ticked in the form this is in. The buttons send the
 * form as it stands, so this only counts the ticks and explains itself.
 */
export function Answers({ answers, clearable }: { answers: Answer[]; clearable: boolean }) {
  const bar = useRef<HTMLDivElement>(null);
  const reason = useId();
  const needed = answers.filter((a) => a.needsReason).map((a) => a.label);
  // Unknown until the page is running, so that the buttons still work if it never does.
  const [ticks, setTicks] = useState<{ ticked: number; of: number } | null>(null);

  // Before anything is drawn, so that the keyboard is not left on a button that is about to be switched off.
  useLayoutEffect(() => {
    const form = bar.current?.closest("form");
    if (!form) return;
    const count = () => {
      const boxes = boxesIn(form);
      setTicks({ ticked: boxes.filter((box) => box.checked).length, of: boxes.length });
    };
    count();
    form.addEventListener("change", count);
    return () => form.removeEventListener("change", count);
  }, []);

  function tickAll(on: boolean) {
    const boxes = boxesIn(bar.current!.closest("form")!);
    for (const box of boxes) box.checked = on;
    setTicks({ ticked: on ? boxes.length : 0, of: boxes.length });
  }

  return (
    <div ref={bar} className="flex flex-wrap items-end gap-3 border-b border-slate-200 bg-slate-50 px-5 py-3">
      {/* Pressing Enter in the reason box presses the form's first button. This one does nothing. */}
      <button type="submit" disabled hidden aria-hidden />
      <label className="flex items-center gap-2 self-center text-xs">
        <TickBox
          checked={ticks !== null && ticks.of > 0 && ticks.ticked === ticks.of}
          onChange={(e) => tickAll(e.target.checked)}
        />
        Tick everybody on this page
      </label>
      <div className="min-w-64 flex-1">
        <label className="label" htmlFor={reason}>
          Reason
          <span className="font-normal normal-case tracking-normal">
            {needed.length ? `, needed for “${needed.join("” and “")}”` : ", if there is one"}
          </span>
        </label>
        <input id={reason} name="note" maxLength={500} required className="input" />
      </div>
      <div className="flex flex-wrap gap-2">
        {[...answers, ...(clearable ? [{ decision: "", label: "Clear answer" }] : [])].map(
          ({ decision, label, needsReason }: Answer) => (
            <SlowButton
              key={decision}
              name="decision"
              value={decision}
              working="Saving…"
              formNoValidate={!needsReason}
              disabled={ticks?.ticked === 0}
              className="btn-secondary btn-sm"
            >
              {label}
              {ticks?.ticked ? ` (${ticks.ticked})` : ""}
            </SlowButton>
          ),
        )}
      </div>
    </div>
  );
}
