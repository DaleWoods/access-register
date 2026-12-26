"use client";

import { useLayoutEffect, type FormEvent, type MouseEvent, type ReactNode } from "react";

type Spot = { element: HTMLElement; id: string; top: number; rows: Element[] };
type Place = {
  path: string;
  spot: Spot;
  row: string;
  action: string;
  pressed: HTMLElement | null;
  button: string;
  focused: Element | null;
  scrolled: number;
  /** What somebody went on to while this was being saved. */
  since?: Spot;
};

/** Kept outside the component, because a redirect can mount a fresh one. */
let place: Place | null = null;
let press = { x: 0, y: 0 };
let drawnAt = 0;

/** What a form is about, and what it does. Each row or panel has at most one form for each action. */
const rowOf = (form: Element | null) =>
  form?.querySelector<HTMLInputElement>('input[type="hidden"]:not([name^="$"])')?.value ?? "";
const actionOf = (form: Element) =>
  form.querySelector<HTMLInputElement>('input[name="action"]')?.value ?? "";

/** Which of a form's buttons this is, where they do different things. */
const buttonOf = (button: Element | null | undefined) =>
  button instanceof HTMLButtonElement && button.name ? `${button.name}=${button.value}` : "";

/** The row, or failing that the panel, that something belongs to. */
const spotOf = (element: Element | null) => element?.closest<HTMLElement>("[id]") ?? null;
const topOf = (element: Element) => element.getBoundingClientRect().top;
const measured = (element: HTMLElement): Spot => ({
  element,
  id: element.id,
  top: topOf(element),
  rows: [...(element.parentElement?.children ?? [])],
});

/**
 * The same row, wherever it is now. If it has gone, that is the next one there was, or
 * failing that whatever comes after the one before it. Several can have gone at once.
 */
function drawnAgain({ element, id, rows }: Spot): HTMLElement | null {
  if (element.isConnected) return element;
  const at = rows.indexOf(element);
  const next = rows.slice(at).find((row) => row.isConnected);
  const last = rows.slice(0, at).reverse().find((row) => row.isConnected);
  return document.getElementById(id) ?? ((next ?? last?.nextElementSibling ?? last ?? null) as HTMLElement | null);
}

/**
 * Saving can take seconds on a small server, and people do not wait for it. If they have
 * gone on to another box, or scrolled on, that is what has to stay where it is.
 */
function follow() {
  // With the row gone, it is not somebody scrolling. The router can empty the page before it
  // draws it again, and that puts it at the top.
  if (!place?.spot.element.isConnected) return;
  const { activeElement: focused, body, documentElement } = document;
  const elsewhere = focused !== body && focused !== place.focused;
  const scrolledOn = Math.abs(window.scrollY - place.scrolled) > 50;
  const inView = document.elementFromPoint(window.innerWidth / 2, window.innerHeight / 3);
  place.spot.top = topOf(place.spot.element);
  place.since =
    elsewhere || scrolledOn ? measured(spotOf(elsewhere ? focused : inView) ?? documentElement) : undefined;
}

function watch(next: Place | null) {
  place = next;
  const change = next ? "addEventListener" : "removeEventListener";
  window[change]("scroll", follow);
  document[change]("focusin", follow);
}

/**
 * Keeps the page where it was after a decision.
 *
 * Every decision ends in a redirect, so that what is shown is what was saved.
 * A redirect also scrolls to the top, which on row 80 of a long preview means
 * finding row 80 again after every click.
 *
 * If a decision was refused and the page shows that somewhere else, that has the
 * id "refused", and the reader is taken there unless they have gone on already.
 */
export function KeepPlace({ renderedAt, children }: { renderedAt: number; children: ReactNode }) {
  useLayoutEffect(() => {
    const before = place;
    watch(null);
    if (before?.path !== window.location.pathname) return;
    drawnAt = performance.now();
    // Queued so it runs after the router's own scrolling, but before anything
    // is painted, so nothing is seen to move.
    queueMicrotask(() => {
      const { since } = before;
      const refused = document.getElementById("refused");
      if (refused && !since) return refused.focus();

      const at = since ?? before.spot;
      const spot = drawnAgain(at);
      if (!spot) return;
      window.scrollBy({ top: topOf(spot) - at.top, behavior: "instant" });
      if (before.pressed?.isConnected && before.pressed.getAttribute("aria-busy") === "true") {
        // This was the answer before it. The one given since is still being saved.
        const own = measured(drawnAgain(before.spot) ?? spot);
        return watch({ ...before, spot: own, since: since && measured(spot), scrolled: window.scrollY });
      }
      if (since) return;
      // The control that was pressed has been drawn again, so without this
      // somebody using the keyboard would start from the top of the page. It
      // has to be that same control or none: put on whichever button came
      // first, a second press of Enter undid the decision. If another row has
      // taken the place of this one, nobody has looked at that yet.
      const again = [...spot.querySelectorAll("form")].find(
        (form) =>
          spotOf(form.parentElement) === spot && actionOf(form) === before.action && rowOf(form) === before.row,
      );
      const control = before.button
        ? [...spot.querySelectorAll("button")].find(
            (button) =>
              spotOf(button) === spot && buttonOf(button) === before.button && rowOf(button.form) === before.row,
          )
        : again?.querySelector<HTMLElement>("input:not([type=hidden]), select, button");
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
    const spot = spotOf(button ? pressed : form);
    if (!spot) return;
    watch({
      path: window.location.pathname,
      spot: measured(spot),
      row: rowOf(form),
      action: actionOf(form),
      pressed,
      button,
      focused: document.activeElement,
      scrolled: window.scrollY,
    });
  }

  /** The second half of a double click would answer for whatever has just taken the place of the first. */
  function once(event: MouseEvent) {
    const { clientX: x, clientY: y, detail } = event;
    if (!detail || !(event.target as Element).closest("button")) return;
    const sameSpot = Math.abs(x - press.x) < 5 && Math.abs(y - press.y) < 5;
    if (sameSpot && performance.now() - drawnAt < 500) event.preventDefault();
    press = { x, y };
  }

  return (
    <div onSubmitCapture={remember} onClickCapture={once}>
      {children}
    </div>
  );
}
