import { useEffect } from "react";
import { isTauri } from "@tauri-apps/api/core";
import { Icon } from "@/components/Icon";
import { Modal } from "@/components/Modal";
import { useAssistantStore } from "@/store/assistantStore";
import { localModels, mockComputerSpecs } from "../mockData";
import { recommendLocalModel } from "../recommendModel";
import styles from "./LocalModelDialog.module.css";

function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  return `${Math.round(bytes / (1024 * 1024))} MB`;
}

/** "Download a local model": what this computer has, and a list of GGUF models to download & manage. */
export function LocalModelDialog() {
  const {
    downloadDialogOpen,
    downloadNotice,
    closeDownloads,
    downloaded,
    progress,
    downloadBytes,
    downloadErrors,
    startDownload,
    cancelDownload,
    removeModel,
    useLocal,
    localModel,
    runtime,
    models,
    computerSpecs,
    specsLoading,
    refreshModels,
  } = useAssistantStore();

  useEffect(() => {
    if (downloadDialogOpen) {
      void refreshModels();
    }
  }, [downloadDialogOpen, refreshModels]);

  const displayModels = models && models.length > 0 ? models : localModels;
  const effectiveSpecs = computerSpecs ?? (isTauri()
    ? null
    : {
        cpu: mockComputerSpecs[0] ?? "",
        memory: mockComputerSpecs[1] ?? "",
        gpu: "",
      });
  const recommendedId = specsLoading
    ? null
    : recommendLocalModel(
        effectiveSpecs,
        displayModels.map((m) => m.id),
      );
  const specItems = computerSpecs
    ? [
        { label: "CPU", value: computerSpecs.cpu },
        { label: "Memory", value: computerSpecs.memory },
        { label: "GPU", value: computerSpecs.gpu },
      ]
    : mockComputerSpecs.map((s) => {
        const [label, ...rest] = s.split(" ");
        return { label, value: rest.join(" ") || s };
      });

  return (
    <Modal
      open={downloadDialogOpen}
      onClose={closeDownloads}
      size="lg"
      showClose
      title="Local models"
      description={
        downloadNotice ??
        "Run Mittens on-device via llama.cpp. Prompt-injection and signing checks stay active; cloud privacy routing (Tor, OHTTP, and masking) is skipped."
      }
    >
      <div className={styles.computer}>
        <strong className={styles.computerTitle}>Your computer</strong>
        {specsLoading ? (
          <div className={styles.specLoadingRow}>
            <span className={styles.spinner} aria-hidden />
            <span>Detecting hardware capabilities & hardware acceleration…</span>
          </div>
        ) : (
          <div className={styles.specGrid}>
            {specItems.map((item) => (
              <div key={item.label} className={styles.specItem}>
                <span className={styles.specLabel}>{item.label}</span>
                <span className={styles.specValue}>{item.value}</span>
              </div>
            ))}
          </div>
        )}
      </div>

      <div className={`${styles.list} ${specsLoading ? styles.listDisabled : ""}`}>
        {displayModels.map((m) => {
          const pct = progress[m.id];
          const bytes = downloadBytes[m.id];
          const err = downloadErrors[m.id];
          const isDownloaded = downloaded.includes(m.id) || Boolean("downloaded" in m && m.downloaded);
          const isActive = runtime === "local" && localModel === m.id;
          const isRecommended = recommendedId === m.id;

          return (
            <div key={m.id} className={`${styles.card} ${isActive ? styles.cardActive : ""} ${specsLoading ? styles.cardDisabled : ""}`}>
              <div className={styles.cardMain}>
                <div className={styles.titleRow}>
                  <span className={styles.name}>{m.name}</span>
                  <span className={styles.size}>{m.sizeGb.toFixed(1)} GB</span>
                  {isRecommended && <span className={styles.recommended}>Recommended</span>}
                  {isActive && <span className={styles.activeBadge}>Active</span>}
                  {isDownloaded && (
                    <span className={styles.downloaded}>
                      <Icon name="check" size={14} strokeWidth={2.4} /> Downloaded
                    </span>
                  )}
                </div>
                <p className={styles.bestFor}>{m.bestFor}</p>
                <div className={styles.specs}>
                  <span>
                    <b className={styles.specKey}>CPU:</b> {m.cpu}
                  </span>
                  <span>
                    <b className={styles.specKey}>GPU:</b> {m.gpu}
                  </span>
                </div>
                {err && (
                  <p className={styles.error} role="alert">
                    {err}
                  </p>
                )}
              </div>

              <div className={styles.action}>
                {pct !== undefined ? (
                  <div className={styles.progressWrap}>
                    <div
                      className={styles.progress}
                      role="progressbar"
                      aria-label={`Downloading ${m.name}`}
                      aria-valuenow={Math.round(pct)}
                      aria-valuemin={0}
                      aria-valuemax={100}
                    >
                      <div className={styles.progressHeader}>
                        <span>{pct === 0 && (!bytes || bytes.downloadedBytes === 0) ? "Starting…" : `${Math.round(pct)}%`}</span>
                        {bytes && bytes.totalBytes > 0 && (
                          <span className={styles.bytes}>
                            {formatBytes(bytes.downloadedBytes)} / {formatBytes(bytes.totalBytes)}
                          </span>
                        )}
                      </div>
                      <span className={styles.bar}>
                        <span style={{ width: `${Math.max(4, pct)}%` }} />
                      </span>
                    </div>
                    <button
                      type="button"
                      className={styles.cancel}
                      aria-label={`Cancel downloading ${m.name}`}
                      onClick={() => void cancelDownload(m.id)}
                    >
                      Cancel
                    </button>
                  </div>
                ) : isDownloaded ? (
                  <div className={styles.actionsRow}>
                    {/* The active model's one "Active" tag is the badge by its name. */}
                    {!isActive && (
                      <button type="button" className={styles.use} disabled={specsLoading} onClick={() => useLocal(m.id)}>
                        Use this model
                      </button>
                    )}
                    <button
                      type="button"
                      className={styles.remove}
                      disabled={specsLoading}
                      aria-label={`Remove ${m.name}`}
                      onClick={() => void removeModel(m.id)}
                    >
                      Remove
                    </button>
                  </div>
                ) : (
                  <button type="button" className={styles.download} disabled={specsLoading} onClick={() => void startDownload(m.id)}>
                    {err ? "Retry" : "Download"}
                  </button>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </Modal>
  );
}
