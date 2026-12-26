"use client";

import { useLayoutEffect, type FormEvent, type ReactNode } from "react";

type Place = { path: string; id: string; top: number; action: string; button: string };

/** Kept outside the component, because a redirect can mount a fresh one. */
let place: Place | null = null;

/** What a form does. Each row or panel has at most one form for each action. */
const actionOf = (form: Element) =>
  form.querySelector<HTMLInputElement>('input[name="action"]')?.value ?? "";

/** Which of a form's buttons this is, where they do different things. */
const buttonOf = (button: Element | null | undefined) =>
  button instanceof HTMLButtonElement && button.name ? `${button.name}=${button.value}` : "";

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
      const control = before.button
        ? [...spot.querySelectorAll("button")].find(
            (button) => spotOf(button) === spot && buttonOf(button) === before.button,
          )
        : again?.querySelector<HTMLElement>("input:not([type=hidden]), button");
      // One that is switched off cannot have it. An answer for the people who are
      // ticked is, until somebody else is.
      const next = control && !control.matches(":disabled") ? control : spot;
      if (next === spot) spot.tabIndex = -1;
      next.focus({ preventScroll: true });
    });
  }, [renderedAt]);

  function remember(event: FormEvent) {
    const form = event.target as HTMLFormElement;
    const pressed = (event.nativeEvent as SubmitEvent).submitter;
    const button = buttonOf(pressed);
    const spot = spotOf(button ? pressed! : form);
    if (!spot) return;
    place = {
      path: window.location.pathname,
      id: spot.id,
      top: spot.getBoundingClientRect().top,
      action: actionOf(form),
      button,
    };
  }

  return <div onSubmitCapture={remember}>{children}</div>;
}
