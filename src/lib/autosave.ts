// Automatic saving (experimental): a save runs a moment after the last edit, only when something was actually
// edited. Off unless the user turns it on (in the editor's ⋯ menu); the choice is remembered on this device.
// With it off, only Ctrl+S / Save uploads; edits still go to a draft (or a file's recovery copy) on this device
// a few seconds after each change, so a crash doesn't lose them.

import { kvGet, kvSet } from "./storage/kv";

const AUTOSAVE_KEY = "formstr-sheets:autosave";

const listeners = new Set<(on: boolean) => void>();

export function autosaveEnabled(): boolean {
  return kvGet(AUTOSAVE_KEY) === "1";
}

export function setAutosaveEnabled(on: boolean): void {
  kvSet(AUTOSAVE_KEY, on ? "1" : "0");
  for (const listener of listeners) listener(on);
}

/** Called whenever the choice changes; returns the unsubscribe. */
export function onAutosaveChange(listener: (on: boolean) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
