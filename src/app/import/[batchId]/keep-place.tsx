"use client";

import { useLayoutEffect, type FormEvent, type ReactNode } from "react";

type Place = { path: string; id: string; top: number; action: string };

/** Kept outside the component, because a redirect can mount a fresh one. */
let place: Place | null = null;

/** What a form does. Each row or panel has at most one form for each action. */
const actionOf = (form: Element) =>
  form.querySelector<HTMLInputElement>('input[name="action"]')?.value ?? "";

/** The row, or failing that the panel, that something belongs to. */
const spotOf = (element: Element) => element.closest<HTMLElement>("[id]");

/**
 * Keeps the page where it was after a decision.
 *
 * Every decision ends in a redirect, so that what is shown is what was saved.
 * A redirect also scrolls to the top, which on row 80 of a long preview means
 * finding row 80 again after every click.
 */
export function KeepPlace({ renderedAt, children }: { renderedAt: number; children: ReactNode }) {
  useLayoutEffect(() => {
    const before = place;
    place = null;
    if (before?.path !== window.location.pathname) return;
    // Queued so it runs after the router's own scrolling, but before anything
    // is painted, so nothing is seen to move.
    queueMicrotask(() => {
      const spot = document.getElementById(before.id);
      if (!spot) return;
      window.scrollBy({ top: spot.getBoundingClientRect().top - before.top, behavior: "instant" });
      // The control that was pressed has been drawn again, so without this
      // somebody using the keyboard would start from the top of the page. It
      // has to be that same control or none: put on whichever button came
      // first, a second press of Enter undid the decision.
      const again = [...spot.querySelectorAll("form")].find(
        (form) => spotOf(form.parentElement!) === spot && actionOf(form) === before.action,
      );
      const control = again?.querySelector<HTMLElement>("input:not([type=hidden]), button");
      if (!control) spot.tabIndex = -1;
      (control ?? spot).focus({ preventScroll: true });
    });
  }, [renderedAt]);

  function remember(event: FormEvent) {
    const form = event.target as HTMLFormElement;
    const spot = spotOf(form);
    if (!spot) return;
    place = {
      path: window.location.pathname,
      id: spot.id,
      top: spot.getBoundingClientRect().top,
      action: actionOf(form),
    };
  }

  return <div onSubmitCapture={remember}>{children}</div>;
}
