/**
 * DEV ONLY: elaborate chronological trace of everything the agent did in a turn (data loads,
 * local security checks, Prompt Guard, TaggerV2 & EntityVault masking, NEAR AI planner & summarizer,
 * tools, math/prechecks, alignment judge, memory & final audit). Automatically unwraps JSON and
 * nested JSON strings (like LLM `content`) into readable key-value sections instead of raw JSON,
 * rendered purely as text inside native <details>/<summary> disclosures.
 * TODO(frontend): remove before release, with workers/devStages.ts.
 */
import { useRef, useState } from "react";
import { CopiedTag } from "@/components/CopiedTag";
import { Icon } from "@/components/Icon";
import type { DevTraceEntry } from "@/workers/devStages";
import styles from "./DevTrace.module.css";

const ms = (n: number | null) => (n === null ? "" : n >= 1000 ? `${(n / 1000).toFixed(1)} s` : `${n} ms`);

/** Recursively parses JSON strings (and nested JSON-encoded string fields like LLM `content`). */
export function parseStructuredTraceValue(raw: string): { ok: true; value: unknown } | { ok: false; text: string } {
  const trimmed = raw.trim();
  if (!trimmed || (trimmed[0] !== "{" && trimmed[0] !== "[")) {
    return { ok: false, text: raw };
  }
  try {
    return { ok: true, value: unwrapNestedJson(JSON.parse(trimmed), 0) };
  } catch {
    return { ok: false, text: raw };
  }
}

function unwrapNestedJson(val: unknown, depth: number): unknown {
  if (depth > 4) return val;
  if (typeof val === "string") {
    const s = val.trim();
    if ((s.startsWith("{") && s.endsWith("}")) || (s.startsWith("[") && s.endsWith("]"))) {
      try {
        return unwrapNestedJson(JSON.parse(s), depth + 1);
      } catch {
        return val;
      }
    }
    return val;
  }
  if (Array.isArray(val)) {
    return val.map((item) => unwrapNestedJson(item, depth + 1));
  }
  if (val !== null && typeof val === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val)) {
      out[k] = unwrapNestedJson(v, depth + 1);
    }
    return out;
  }
  return val;
}

function formatKey(key: string): string {
  return key
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .replace(/^\w/, (c) => c.toUpperCase());
}

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function DevTrace({ entries, liveStage = null }: { entries: DevTraceEntry[]; liveStage?: string | null }) {
  const [open, setOpen] = useState(false);
  const [allExpanded, setAllExpanded] = useState(false);
  const [copied, setCopied] = useState(false);
  const listRef = useRef<HTMLOListElement | null>(null);

  const stepSum = entries
    .filter((e) => e.category !== "result" && !e.label.startsWith("Model route:"))
    .reduce((acc, e) => acc + (e.ms ?? 0), 0);
  const total = stepSum > 0 ? stepSum : (entries.find((e) => e.category === "result")?.ms ?? entries.at(-1)?.ms ?? null);
  const failed = entries.filter((e) => e.failed).length;

  function syncAllExpanded() {
    const items = listRef.current?.querySelectorAll<HTMLDetailsElement>(":scope > li > details");
    if (!items || items.length === 0) return;
    setAllExpanded(Array.from(items).every((d) => d.open));
  }

  function toggleAll() {
    const next = !allExpanded;
    const items = listRef.current?.querySelectorAll<HTMLDetailsElement>(":scope > li > details");
    if (items) {
      for (const d of items) d.open = next;
    }
    setAllExpanded(next);
  }

  function copyJson() {
    void navigator.clipboard?.writeText(JSON.stringify(entries, null, 2)).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    }).catch(() => {});
  }

  return (
    <div className={styles.trace}>
      <button type="button" className={styles.header} aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        <Icon name="chevronRight" size={14} strokeWidth={2.2} className={styles.chevron} />
        <span>
          Agent steps ({entries.length}){failed > 0 ? ` · ${failed} failed` : ""}{liveStage ? ` · ${liveStage}` : ""}
        </span>
        <span className={styles.time}>{liveStage ? "live" : ms(total)}</span>
        <span className={styles.dev}>dev</span>
      </button>
      {open && (
        <div className={styles.panel}>
          <div className={styles.toolbar}>
            <div className={styles.actions}>
              <button type="button" className={styles.toolBtn} aria-expanded={allExpanded} onClick={toggleAll}>
                {allExpanded ? "Collapse all" : "Expand all"}
              </button>
              <button type="button" className={styles.toolBtn} onClick={copyJson}>
                Copy JSON
              </button>
              {copied && <CopiedTag />}
            </div>
          </div>
          <ol ref={listRef} className={styles.list}>
            {entries.map((e, i) => (
              <Step key={`${i}-${e.label}`} entry={e} onToggle={syncAllExpanded} />
            ))}
            {liveStage && (
              <li className={styles.liveRow}>
                <span className={styles.liveDot} aria-hidden="true" />
                <span className={styles.label}>Running: {liveStage}</span>
                <span className={styles.time}>live</span>
              </li>
            )}
          </ol>
        </div>
      )}
    </div>
  );
}

function Step({ entry: e, onToggle }: { entry: DevTraceEntry; onToggle: () => void }) {
  const [rawMode, setRawMode] = useState(false);
  const statusTag =
    e.status && e.status !== "ok"
      ? e.status.toUpperCase()
      : e.failed
        ? "FAILED"
        : null;

  return (
    <li className={styles.step} data-failed={e.failed} data-status={e.status ?? (e.failed ? "failed" : "ok")}>
      <details className={styles.details} onToggle={onToggle}>
        <summary className={styles.row}>
          <Icon name="chevronRight" size={12} strokeWidth={2.4} className={styles.chevron} />
          <span className={styles.labelWrap}>
            <span className={styles.label}>{e.label}</span>
            {e.summary && <span className={styles.summary}>{e.summary}</span>}
          </span>
          {statusTag && (
            <span className={styles.statusText} data-status={e.status ?? "failed"}>
              {statusTag}
            </span>
          )}
          <span className={styles.time}>{e.failed && e.ms === null ? "failed" : ms(e.ms)}</span>
        </summary>
        <div className={styles.detail}>
          <div className={styles.detailTop}>
            {e.summary && <p className={styles.summaryFull}>{e.summary}</p>}
            <button type="button" className={styles.rawToggle} onClick={() => setRawMode((r) => !r)}>
              {rawMode ? "Structured view" : "Raw text"}
            </button>
          </div>
          {e.input !== null && (
            <>
              <p className={styles.kicker}>Input</p>
              <TracePayload text={e.input} rawMode={rawMode} />
            </>
          )}
          <p className={styles.kicker}>{e.failed ? "Error" : "Output"}</p>
          <TracePayload text={e.output} rawMode={rawMode} />
        </div>
      </details>
    </li>
  );
}

function TracePayload({ text, rawMode }: { text: string; rawMode: boolean }) {
  if (rawMode) {
    return <pre className={styles.pre}>{text}</pre>;
  }
  const parsed = parseStructuredTraceValue(text);
  if (!parsed.ok) {
    return <div className={styles.textBlock}>{parsed.text || "—"}</div>;
  }
  return (
    <div className={styles.structBox}>
      <StructuredValue value={parsed.value} depth={0} />
    </div>
  );
}

function StructuredValue({ value, fieldKey, depth }: { value: unknown; fieldKey?: string; depth: number }) {
  if (value === null || value === undefined) {
    return <span className={styles.mutedVal}>—</span>;
  }
  if (typeof value === "boolean") {
    return (
      <span className={styles.boolPill} data-val={value}>
        {value ? "true" : "false"}
      </span>
    );
  }
  if (typeof value === "number") {
    return <span className={styles.numVal}>{value}</span>;
  }
  if (typeof value === "string") {
    if (!value) return <span className={styles.mutedVal}>(empty)</span>;
    if (value.includes("\n") || value.length > 90) {
      return <div className={styles.textBlock}>{value}</div>;
    }
    return <span className={styles.strVal}>{value}</span>;
  }
  if (Array.isArray(value)) {
    if (value.length === 0) {
      return <span className={styles.mutedVal}>none</span>;
    }
    if (value.every((v) => v === null || typeof v === "string" || typeof v === "number" || typeof v === "boolean") && value.every((v) => String(v).length <= 42)) {
      return (
        <div className={styles.chipList}>
          {value.map((item, i) => (
            <span key={i} className={styles.chipItem}>
              {String(item)}
            </span>
          ))}
        </div>
      );
    }
    // Chat messages array -> role header + readable message card
    if (fieldKey === "messages" && value.every((v) => isPlainRecord(v) && typeof v.role === "string" && "content" in v)) {
      return (
        <div className={styles.cardList}>
          {(value as Array<Record<string, unknown>>).map((msg, i) => (
            <div key={i} className={styles.subCard}>
              <div className={styles.subCardHead}>{String(msg.role).toUpperCase()}</div>
              <StructuredValue value={msg.content} depth={depth + 1} />
            </div>
          ))}
        </div>
      );
    }
    return (
      <div className={styles.cardList}>
        {value.map((item, i) => (
          <div key={i} className={styles.subCard}>
            <div className={styles.subCardHead}>
              {isPlainRecord(item) && typeof item.stepId === "string"
                ? `${item.stepId}${typeof item.op === "string" ? ` · ${item.op}` : ""}`
                : `#${i + 1}`}
            </div>
            <StructuredValue value={item} depth={depth + 1} />
          </div>
        ))}
      </div>
    );
  }
  if (isPlainRecord(value)) {
    const entries = Object.entries(value);
    if (entries.length === 0) {
      return <span className={styles.mutedVal}>none</span>;
    }
    return (
      <dl className={depth > 0 ? styles.kvNested : styles.kvGrid}>
        {entries.map(([k, v]) => {
          const wide =
            Array.isArray(v) ||
            isPlainRecord(v) ||
            (typeof v === "string" && (v.includes("\n") || v.length > 72));
          return (
            <div key={k} className={wide ? styles.kvRowWide : styles.kvRow}>
              <dt className={styles.kvKey}>{formatKey(k)}</dt>
              <dd className={styles.kvVal}>
                <StructuredValue value={v} fieldKey={k} depth={depth + 1} />
              </dd>
            </div>
          );
        })}
      </dl>
    );
  }
  return <span className={styles.strVal}>{String(value)}</span>;
}
