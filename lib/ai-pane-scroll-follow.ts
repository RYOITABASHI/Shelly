/**
 * lib/ai-pane-scroll-follow.ts
 *
 * Helpers for the AI pane's tail-follow scrolling.
 */

/**
 * Coalesces bursts of `call()` into a single `requestAnimationFrame`
 * invocation of `fn`. Once that frame has fired, a later `call()` schedules
 * again. `cancel()` drops a pending invocation.
 */
export function createRafCoalescer(fn: () => void): { call: () => void; cancel: () => void } {
  let handle: number | null = null;
  return {
    call() {
      if (handle !== null) return;
      handle = requestAnimationFrame(() => {
        handle = null;
        fn();
      });
    },
    cancel() {
      if (handle === null) return;
      cancelAnimationFrame(handle);
      handle = null;
    },
  };
}
