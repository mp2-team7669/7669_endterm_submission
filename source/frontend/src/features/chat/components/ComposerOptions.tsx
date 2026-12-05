import { Icon } from "@/components/Icon";
import { OptionList } from "@/components/OptionList";
import { Popover } from "@/components/Popover";
import { useCallback, useEffect, useState } from "react";
import { CreditsChip, CreditsModals } from "@/features/credits";
import { openSettingsSection } from "@/features/settings";
import { getLlmStatus } from "@/lib/backend";
import { NO_ZKAPI } from "@/lib/phone";
import { useAssistantStore } from "@/store/assistantStore";
import { useLayoutStore } from "@/store/layoutStore";
import { cloudModels, localModels, runtimeOptions, type Runtime } from "../mockData";
import { ConnectionStatus } from "./ConnectionStatus";
import styles from "./ComposerOptions.module.css";

// Phone: no Cloud / Local picker and no AI credits (no local models or zkAPI route on a phone); who answers is NEAR AI
// with the user's own key, or OpenRouter.
const PHONE = Boolean(import.meta.env.VITE_PAWS_PHONE);

/** Which of the user's own AI keys are set (the sidecar reports it; the keys themselves never reach the window). Null until known. */
function useKeyState(): { nearKey: boolean; openRouter: boolean } | null {
  const [keys, setKeys] = useState<{ nearKey: boolean; openRouter: boolean } | null>(null);
  const reload = useCallback(() => {
    getLlmStatus().then(
      (s) => setKeys({ nearKey: Boolean(s.nearKeyConfigured), openRouter: Boolean(s.openRouterKeyConfigured) }),
      () => {},
    );
  }, []);
  useEffect(() => {
    reload();
    window.addEventListener("focus", reload);
    return () => window.removeEventListener("focus", reload);
  }, [reload]);
  return keys;
}

/** "Claude Sonnet ⌄   ☁ Cloud ⌄" under the composer: model picker and where Mittens runs. */
export function ComposerOptions() {
  const keys = useKeyState();
  const { runtime, cloudModel, localModel, downloaded, models, setCloudModel, useLocal, useCloud, requestLocal, openDownloads } = useAssistantStore();
  // Maximum privacy: local models only, so no cloud model, no Cloud runtime and no AI credits (zkAPI) are offered.
  const localOnly = useLayoutStore((s) => s.maxPrivacy);

  const availableModels = models && models.length > 0 ? models : localModels;
  const local = availableModels.find((m) => m.id === localModel);
  const modelLabel = runtime === "local" && local ? local.name : (cloudModels.find((m) => m.value === cloudModel)?.label ?? "Model");
  const runtimeLabel = runtimeOptions.find((r) => r.value === runtime)!.label;

  // Phone: with neither key, nothing can answer (no AI balance or local models there), so say so before the user types.
  const needsKey = PHONE && keys !== null && !keys.nearKey && !keys.openRouter;

  return (
    <>
    {needsKey && (
      <p className={styles.keyNotice} role="status">
        Mittens needs an AI key to answer. Add a NEAR AI or OpenRouter API key in Settings.
        <button type="button" className={styles.keyNoticeButton} onClick={() => openSettingsSection("aiFallback")}>
          Add a key
        </button>
      </p>
    )}
    <div className={styles.options}>
      <ConnectionStatus />
      {!NO_ZKAPI && !localOnly && runtime !== "local" && (
        <>
          <CreditsChip />
          <CreditsModals />
        </>
      )}
      <Popover
        placement="top-end"
        triggerClassName={styles.trigger}
        triggerLabel="Choose model"
        trigger={
          <>
            {modelLabel}
            <Icon name="chevronDown" size={16} />
          </>
        }
      >
        {(close) =>
          runtime === "local" || localOnly ? (
            <OptionList
              heading="Choose model"
              options={availableModels
                .filter((m) => downloaded.includes(m.id) || Boolean("downloaded" in m && m.downloaded))
                .map((m) => ({ value: m.id, label: m.name, description: `${m.sizeGb.toFixed(1)} GB. ${m.fit}` }))}
              value={localModel}
              onSelect={(id) => {
                useLocal(id);
                close();
              }}
              footer={
                <button
                  type="button"
                  className={styles.downloadMore}
                  onClick={() => {
                    close();
                    openDownloads();
                  }}
                >
                  <Icon name="arrowDown" size={16} strokeWidth={2.2} /> Download another model
                </button>
              }
            />
          ) : (
            <OptionList
              heading="Choose model"
              options={cloudModels}
              value={cloudModel}
              onSelect={(id) => {
                close();
                // A model that needs the user's own key, with none set yet: open Settings → AI fallback to enter it.
                if ((id === "near_key" && !keys?.nearKey) || (id === "openrouter" && !keys?.openRouter)) openSettingsSection("aiFallback");
                else setCloudModel(id);
              }}
            />
          )
        }
      </Popover>

      {!PHONE && (
        <Popover
          placement="top-end"
          triggerClassName={styles.trigger}
          triggerLabel="Run Mittens on"
          trigger={
            <>
              <Icon name={runtime === "local" ? "monitor" : "cloud"} size={18} />
              {runtimeLabel}
              <Icon name="chevronDown" size={16} />
            </>
          }
        >
          {(close) => (
            <OptionList<Runtime>
              heading="Run Mittens on"
              options={localOnly ? runtimeOptions.filter((r) => r.value === "local") : runtimeOptions}
              value={runtime}
              onSelect={(value) => {
                close();
                if (value === "cloud") useCloud();
                else requestLocal();
              }}
            />
          )}
        </Popover>
      )}
    </div>
    </>
  );
}
