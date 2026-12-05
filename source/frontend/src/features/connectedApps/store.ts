import { create } from "zustand";
import { mockConnectedApps, type ConnectedApp } from "./mockData";

const APP_TO_VENUES: Record<string, readonly string[]> = {
  uniswap: ["uniswap_v3", "uniswap_v2"],
  sushiswap: ["sushiswap_v2"],
  pancakeswap: ["pancakeswap_v3"],
};

interface ConnectedAppsState {
  apps: ConnectedApp[];
  update: (id: string, patch: Partial<ConnectedApp>) => void;
  disconnectAll: () => void;
}

export const useConnectedAppsStore = create<ConnectedAppsState>()((set) => ({
  apps: mockConnectedApps,
  update: (id, patch) =>
    set((s) => ({
      apps: s.apps.map((a) => (a.id === id ? { ...a, ...patch } : a)),
    })),
  disconnectAll: () =>
    set((s) => ({
      apps: s.apps.map((a) => ({ ...a, connected: false })),
    })),
}));

/** Maps currently connected DEX apps to backend DEX venue IDs. */
export function connectedVenueIds(apps: readonly ConnectedApp[]): string[] {
  const out: string[] = [];
  for (const app of apps) {
    if (!app.connected) continue;
    const venues = APP_TO_VENUES[app.id];
    if (venues) out.push(...venues);
  }
  return out;
}
