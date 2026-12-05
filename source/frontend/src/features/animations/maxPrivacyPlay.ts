// @pipeline ui
/**
 * "Maximum privacy just switched on": the settings switch calls `playMaxPrivacy()`, and the big Mittens in the chat
 * plays the spy clip once (MittensHero) and then calls `finish`. A store of one flag, so the two never import each other.
 */
import { useSyncExternalStore } from "react";

let playing = false;
let run = 0;
const listeners = new Set<() => void>();
const set = (value: boolean) => {
  playing = value;
  listeners.forEach((l) => l());
};
const snapshot = () => (playing ? run : -1);

/** Plays for a few seconds at most, so a hero that is not on screen now does not replay it later. */
let stop = 0;
export const playMaxPrivacy = () => {
  run += 1; // switching on again while it plays starts the clip over
  set(true);
  window.clearTimeout(stop);
  stop = window.setTimeout(() => set(false), 8_000);
};

/** Switching Maximum privacy off while the clip plays stops it, so a quick on / off / on never shows half of an old run. */
export const stopMaxPrivacy = () => {
  window.clearTimeout(stop);
  set(false);
};

export function useMaxPrivacyPlaying(): { playing: boolean; run: number; finish: () => void } {
  const now = useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    snapshot,
    () => -1,
  );
  return { playing: now >= 0, run: Math.max(now, 0), finish: stopMaxPrivacy };
}
