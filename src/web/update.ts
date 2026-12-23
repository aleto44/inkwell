// A new version of the app takes over by reloading the page, but never under a message that's being written.

let writing = 0;

/** Call when a message is opened for writing, and what it returns when that's closed. */
export function holdReload(): () => void {
  writing++;
  return () => void writing--;
}

/** Reloads now, or if you're writing, the next time the app is out of sight and you're not. */
export function reloadWhenFree(): void {
  if (!writing) return location.reload();
  document.addEventListener('visibilitychange', () => document.hidden && !writing && location.reload());
}
