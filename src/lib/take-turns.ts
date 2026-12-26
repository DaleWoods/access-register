/**
 * Lets the server answer other requests during long work.
 *
 * Node does one thing at a time, and the live server has a tenth of a processor. Two
 * seconds of comparing names here is twenty there, and Render takes a server that
 * does not answer for a minute to be broken and restarts it. Waiting for the database
 * is a pause already, so this is for loops that only compute.
 */
export function takeTurns(everyMs = 50): () => Promise<void> | undefined {
  let since = performance.now();
  return () => {
    if (performance.now() - since < everyMs) return undefined;
    return new Promise((resolve) =>
      setImmediate(() => {
        since = performance.now();
        resolve();
      }),
    );
  };
}
