import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";
import { isTauri } from "@tauri-apps/api/core";
import { cloudModels, DEFAULT_CLOUD_MODEL, localModels, type Runtime } from "@/features/chat/mockData";
import { applyMaximumPrivacyPreferences, clearPreviousPrivacy } from "@/features/settings/privacyMode";
import { useLayoutStore } from "@/store/layoutStore";
import {
  type LocalModelInfo,
  type SystemSpecs,
  listLocalModels,
  getSystemSpecs,
  downloadLocalModel,
  cancelLocalModelDownload,
  deleteLocalModel,
  selectLocalModel,
  onModelDownload,
} from "@/lib/backend";

export interface AssistantState {
  runtime: Runtime;
  cloudModel: string;
  /** Selected local model id (null until one is downloaded). */
  localModel: string | null;
  models: LocalModelInfo[];
  computerSpecs: SystemSpecs | null;
  specsLoading: boolean;
  downloaded: string[];
  /** Download progress 0–100 per model id, while downloading. */
  progress: Record<string, number>;
  /** Byte-level progress per model id, while downloading. */
  downloadBytes: Record<string, { downloadedBytes: number; totalBytes: number }>;
  /** Last error per model id if a download failed. */
  downloadErrors: Record<string, string>;
  downloadDialogOpen: boolean;
  downloadNotice: string | null;
  pendingMaxPrivacy: boolean;
  localModelError: string | null;

  setCloudModel: (id: string) => void;
  useCloud: () => void;
  /** Switch to a downloaded local model; returns false if configuring it fails. */
  useLocal: (id: string) => Promise<boolean>;
  /** "Local" picked: use the current local model, or ask for a download first. */
  requestLocal: () => void;
  openDownloads: (notice?: string, options?: { forMaxPrivacy?: boolean }) => void;
  closeDownloads: () => void;
  startDownload: (id: string) => void | Promise<void>;
  cancelDownload: (id: string) => Promise<void>;
  removeModel: (id: string) => Promise<void>;
  refreshModels: () => Promise<void>;
}

const defaultModels: LocalModelInfo[] = localModels.map((m) => ({
  id: m.id,
  name: m.name,
  sizeGb: m.sizeGb,
  cpu: m.cpu,
  gpu: m.gpu,
  bestFor: m.bestFor,
  fit: m.fit,
  downloaded: false,
}));

/** The model choice outlives a restart (localStorage, like the theme: not secret). Without it every launch went back to
 *  "NEAR AI · zkAPI", and the unlock opened (and paid) a zkAPI connection for a user who had picked another model. */
export const MODEL_CHOICE_KEY = "paws.modelChoice";
type ModelChoice = Pick<AssistantState, "runtime" | "cloudModel" | "localModel">;

/** A stored choice is used only if it names a model the picker offers; anything else keeps the defaults. */
export function restoredChoice(saved: unknown): Partial<ModelChoice> {
  if (typeof saved !== "object" || saved === null) return {};
  const fields = new Map<string, unknown>(Object.entries(saved));
  const [runtime, cloudModel, localModel] = [fields.get("runtime"), fields.get("cloudModel"), fields.get("localModel")];
  const out: Partial<ModelChoice> = {};
  if (typeof cloudModel === "string" && cloudModels.some((m) => m.value === cloudModel)) out.cloudModel = cloudModel;
  if (typeof localModel === "string" && localModels.some((m) => m.id === localModel)) {
    out.localModel = localModel;
    if (runtime === "local") out.runtime = "local";
  }
  return out;
}

let listeningToDownloads = false;
let refreshSeq = 0;
const demoDownloadTimers = new Map<string, ReturnType<typeof setInterval>>();

/**
 * Mittens' model settings.
 * In desktop (Tauri), models are listed from the backend, downloads use real IPC,
 * and selecting a model notifies the backend LLM service.
 * In web/demo mode, timer simulation is preserved.
 */
export const useAssistantStore = create<AssistantState>()(persist((set, get) => {
  function ensureDownloadListener() {
    if (listeningToDownloads) return;
    if (typeof window === "undefined" || !isTauri()) return;
    listeningToDownloads = true;
    try {
      onModelDownload(({ id, progress, downloadedBytes, totalBytes }) => {
        if (progress < 100) {
          set((s) => ({
            progress: { ...s.progress, [id]: progress },
            ...(downloadedBytes !== undefined && totalBytes !== undefined
              ? { downloadBytes: { ...s.downloadBytes, [id]: { downloadedBytes, totalBytes } } }
              : {}),
          }));
        } else {
          // Kept at 100 until startDownload's call returns and marks the model downloaded, so the row never offers
          // "Download" again in between.
          set((s) => {
            const { [id]: _err, ...restErrors } = s.downloadErrors;
            return { progress: { ...s.progress, [id]: 100 }, downloadErrors: restErrors };
          });
        }
      });
    } catch (e) {
      console.warn("Could not attach model download listener:", e);
    }
  }

  return {
    runtime: "cloud",
    cloudModel: DEFAULT_CLOUD_MODEL,
    localModel: null,
    models: defaultModels,
    computerSpecs: null,
    specsLoading: false,
    downloaded: [],
    progress: {},
    downloadBytes: {},
    downloadErrors: {},
    downloadDialogOpen: false,
    downloadNotice: null,
    pendingMaxPrivacy: false,
    localModelError: null,

    setCloudModel: (cloudModel) => {
      if (useLayoutStore.getState().maxPrivacy) return; // Maximum privacy keeps every message on this computer.
      set({ cloudModel, runtime: "cloud" });
      if (isTauri()) {
        void selectLocalModel(null).catch(() => {});
      }
    },
    useCloud: () => {
      if (useLayoutStore.getState().maxPrivacy) return;
      set({ runtime: "cloud" });
      if (isTauri()) {
        void selectLocalModel(null).catch(() => {});
      }
    },
    useLocal: async (id) => {
      if (isTauri()) {
        try {
          await selectLocalModel(id);
        } catch (e) {
          const msg = e instanceof Error ? e.message : "Could not configure the local model.";
          set((s) => ({
            localModelError: msg,
            downloadErrors: { ...s.downloadErrors, [id]: msg },
          }));
          return false;
        }
      }

      if (get().pendingMaxPrivacy) {
        try {
          await applyMaximumPrivacyPreferences(true);
        } catch (e) {
          const msg = e instanceof Error ? e.message : "Unable to save maximum privacy.";
          set({
            runtime: "local",
            localModel: id,
            localModelError: msg,
            pendingMaxPrivacy: false,
            downloadNotice: msg,
          });
          // The model is in use, but Maximum privacy is not on: not the success the caller asked for.
          return false;
        }
      }

      set({
        runtime: "local",
        localModel: id,
        localModelError: null,
        pendingMaxPrivacy: false,
        downloadDialogOpen: false,
        downloadNotice: null,
      });
      return true;
    },
    requestLocal: () => {
      const { localModel, downloaded } = get();
      const pick = localModel ?? downloaded[0];
      if (pick) {
        void get().useLocal(pick);
      } else {
        get().openDownloads();
      }
    },
    openDownloads: (notice, options) => {
      set({
        downloadDialogOpen: true,
        downloadNotice: notice ?? null,
        pendingMaxPrivacy: Boolean(options?.forMaxPrivacy),
      });
      if (isTauri()) {
        void get().refreshModels();
      }
    },
    closeDownloads: () => {
      clearPreviousPrivacy();
      set({ downloadDialogOpen: false, downloadNotice: null, pendingMaxPrivacy: false });
    },

    refreshModels: async () => {
      if (!isTauri()) return;
      ensureDownloadListener();
      const seq = ++refreshSeq;
      set({ specsLoading: true });
      try {
        const [list, specs] = await Promise.all([
          listLocalModels(),
          getSystemSpecs().catch(() => null),
        ]);
        if (seq !== refreshSeq) {
          set({ specsLoading: false });
          return;
        }
        const downloaded = list.filter((m) => m.downloaded).map((m) => m.id);
        set((s) => ({
          models: list,
          ...(specs ? { computerSpecs: specs } : {}),
          specsLoading: false,
          downloaded,
          localModel: s.localModel && !downloaded.includes(s.localModel) ? (downloaded[0] ?? null) : s.localModel,
        }));
      } catch (e) {
        console.warn("Failed to refresh local models:", e);
        set({ specsLoading: false });
      }
    },

    startDownload: async (id) => {
      if (get().progress[id] !== undefined || get().downloaded.includes(id)) return;
      if (!isTauri()) {
        const model = get().models.find((m) => m.id === id) ?? localModels.find((m) => m.id === id);
        const step = 100 / Math.max(10, Math.round((2 + (model?.sizeGb ?? 4) * 0.45) * 5));
        set((s) => ({ progress: { ...s.progress, [id]: 0 } }));
        const timer = setInterval(() => {
          const current = get().progress[id] ?? 0;
          const next = Math.min(100, current + step);
          if (next < 100) {
            set((s) => ({ progress: { ...s.progress, [id]: next } }));
            return;
          }
          clearInterval(timer);
          demoDownloadTimers.delete(id);
          set((s) => {
            const { [id]: _done, ...rest } = s.progress;
            const downloaded = s.downloaded.includes(id) ? s.downloaded : [...s.downloaded, id];
            return { progress: rest, downloaded };
          });
          void get().useLocal(id);
        }, 200);
        demoDownloadTimers.set(id, timer);
        return;
      }

      ensureDownloadListener();
      set((s) => {
        const { [id]: _oldErr, ...restErrors } = s.downloadErrors;
        return { progress: { ...s.progress, [id]: 0 }, downloadErrors: restErrors };
      });
      try {
        const res = await downloadLocalModel(id);
        if (res.ok) {
          ++refreshSeq;
          set((s) => {
            const { [id]: _done, ...rest } = s.progress;
            const { [id]: _doneBytes, ...restBytes } = s.downloadBytes;
            const downloaded = s.downloaded.includes(id) ? s.downloaded : [...s.downloaded, id];
            const models = s.models.map((m) => (m.id === id ? { ...m, downloaded: true } : m));
            return {
              progress: rest,
              downloadBytes: restBytes,
              downloaded,
              models,
            };
          });
          await get().useLocal(id);
        } else if (res.cancelled) {
          set((s) => {
            const { [id]: _c, ...rest } = s.progress;
            const { [id]: _cBytes, ...restBytes } = s.downloadBytes;
            return { progress: rest, downloadBytes: restBytes };
          });
        } else {
          set((s) => {
            const { [id]: _err, ...rest } = s.progress;
            const { [id]: _errBytes, ...restBytes } = s.downloadBytes;
            return {
              progress: rest,
              downloadBytes: restBytes,
              downloadErrors: { ...s.downloadErrors, [id]: "Download failed. Please try again." },
            };
          });
        }
      } catch (e) {
        const msg = e instanceof Error ? e.message : "Download failed.";
        set((s) => {
          const { [id]: _err, ...rest } = s.progress;
          const { [id]: _errBytes, ...restBytes } = s.downloadBytes;
          return {
            progress: rest,
            downloadBytes: restBytes,
            downloadErrors: { ...s.downloadErrors, [id]: msg },
          };
        });
      }
    },

    cancelDownload: async (id) => {
      const timer = demoDownloadTimers.get(id);
      if (timer) {
        clearInterval(timer);
        demoDownloadTimers.delete(id);
      }
      set((s) => {
        const { [id]: _c, ...rest } = s.progress;
        const { [id]: _cBytes, ...restBytes } = s.downloadBytes;
        const { [id]: _cErr, ...restErrors } = s.downloadErrors;
        return { progress: rest, downloadBytes: restBytes, downloadErrors: restErrors };
      });
      if (isTauri()) {
        await cancelLocalModelDownload(id).catch(() => {});
      }
    },

    removeModel: async (id) => {
      if (isTauri()) {
        await deleteLocalModel(id);
      }
      set((s) => {
        const downloaded = s.downloaded.filter((d) => d !== id);
        const models = s.models.map((m) => (m.id === id ? { ...m, downloaded: false } : m));
        const switching = s.localModel === id;
        const nextLocal = switching ? (downloaded[0] ?? null) : s.localModel;
        return {
          downloaded,
          models,
          localModel: nextLocal,
          runtime: switching && !nextLocal ? "cloud" : s.runtime,
        };
      });
      if (isTauri() && get().localModel === null) {
        void selectLocalModel(null).catch(() => {});
      }
    },
  };
}, {
  name: MODEL_CHOICE_KEY,
  storage: createJSONStorage(() => localStorage),
  partialize: (s): ModelChoice => ({ runtime: s.runtime, cloudModel: s.cloudModel, localModel: s.localModel }),
  merge: (saved, current) => ({ ...current, ...restoredChoice(saved) }),
  // The sidecar starts on cloud; a restored local choice is handed to it. A model deleted in the app is never
  // restored (removeModel updates the saved choice).
  onRehydrateStorage: () => (s) => {
    if (s?.runtime === "local" && s.localModel && typeof window !== "undefined" && isTauri()) {
      void selectLocalModel(s.localModel).catch(() => {});
    }
  },
}));
