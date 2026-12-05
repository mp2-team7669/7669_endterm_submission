import { create } from "zustand";

interface LayoutState {
  /** The ☰ side menu. Open pushes the page right and switches the wallet column to its compact layout. */
  menuOpen: boolean;
  setMenuOpen: (open: boolean) => void;
  /** Current Max Privacy UI state, mirrored from the native safety preferences. */
  maxPrivacy: boolean;
  setMaxPrivacy: (on: boolean) => void;
}

export const useLayoutStore = create<LayoutState>()((set) => ({
  menuOpen: false,
  setMenuOpen: (menuOpen) => set({ menuOpen }),
  maxPrivacy: false,
  setMaxPrivacy: (maxPrivacy) => set({ maxPrivacy }),
}));
