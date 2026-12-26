"use client";

import { startTransition, useRef, useState, type FormEvent, type ReactNode } from "react";
import { tooBigToSend } from "@/lib/import/upload-size";

/** The pieces every screen that loads a file has in common. */

/**
 * Submit through the action without letting React reset the form afterwards.
 * A reset puts each picker back to its first option on screen while the page
 * still believes another is chosen, and the retry would then load the file for
 * the wrong vendor.
 */
export function submitTo(action: (formData: FormData) => void) {
  return (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const formData = new FormData(event.currentTarget);
    startTransition(() => action(formData));
  };
}

/** Only one of the two is read, so using either clears the other. */
export function FileOrPaste({ className = "" }: { className?: string }) {
  const file = useRef<HTMLInputElement>(null);
  const [pasted, setPasted] = useState("");
  return (
    <>
      <div className={className}>
        <label className="label" htmlFor="file">CSV or Excel file</label>
        <input
          ref={file}
          id="file"
          type="file"
          name="file"
          accept=".csv,.tsv,.txt,.xlsx,.xls,text/csv"
          onChange={(e) => {
            if (e.target.files?.length) setPasted("");
            // Said here, because one that is too big never arrives in one piece.
            e.target.setCustomValidity(tooBigToSend(e.target.files?.[0]?.size ?? 0));
            e.target.reportValidity();
          }}
          className="input"
        />
      </div>

      <div className={className}>
        <label className="label" htmlFor="pasted">Or paste tabular data</label>
        <textarea
          id="pasted"
          name="pasted"
          value={pasted}
          onChange={(e) => {
            setPasted(e.target.value);
            if (e.target.value.trim() && file.current) {
              file.current.value = "";
              file.current.setCustomValidity("");
            }
          }}
          rows={6}
          className="input font-mono text-xs"
          placeholder="Paste straight from a spreadsheet — commas or tabs both work. First row must be the column headers."
        />
      </div>
    </>
  );
}

export function Problem({ children, className = "" }: { children: ReactNode; className?: string }) {
  return (
    <p
      role="alert"
      className={`rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-800 ${className}`}
    >
      {children}
    </p>
  );
}

export function Notice({ children }: { children: ReactNode }) {
  return (
    <div className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900">
      {children}
    </div>
  );
}
