// @pipeline ui
/**
 * "Bucket (Optional)" in the Approve payment dialog (Figma): a pill that opens a Bucket list of coloured
 * pills. It files the payment under a spending bucket once it is signed (features/actions passes the id as
 * AppTxContext.bucketId). It is only a label: nothing here reaches prepare, review or sign. Pick one, tap it
 * again to clear, or add your own with +.
 */
import { useEffect, useState } from "react";
import { Icon } from "@/components/Icon";
import { createBucket, listBuckets, type Bucket } from "../api";
import { BucketIcon } from "./BucketIcon";
import styles from "./BucketPicker.module.css";

interface BucketPickerProps {
  value: string | null;
  onChange: (id: string | null) => void;
  disabled?: boolean;
}

export function BucketPicker({ value, onChange, disabled = false }: BucketPickerProps) {
  const [open, setOpen] = useState(false);
  const [buckets, setBuckets] = useState<Bucket[] | null>(null);
  const [error, setError] = useState("");
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState("");
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let active = true;
    listBuckets()
      .then((b) => active && setBuckets(b.filter((x) => !x.archived)))
      .catch((e: unknown) => active && setError(e instanceof Error ? e.message : String(e)));
    return () => {
      active = false;
    };
  }, []);

  const picked = buckets?.find((b) => b.id === value) ?? null;

  async function add() {
    const trimmed = name.trim();
    if (!trimmed || saving) return;
    setSaving(true);
    setError("");
    try {
      const created = await createBucket(trimmed, "tag");
      setBuckets((current) => [...(current ?? []), created]);
      onChange(created.id);
      setName("");
      setAdding(false);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className={styles.picker}>
      <button type="button" className={styles.trigger} data-open={open} aria-expanded={open} disabled={disabled} onClick={() => setOpen((o) => !o)}>
        {picked ? <BucketIcon icon={picked.icon} size={18} /> : <BucketIcon icon="pail" size={18} />}
        <span className={styles.label}>
          Bucket <span className={styles.optional}>{picked ? `(${picked.name})` : "(Optional)"}</span>
        </span>
        <Icon name="chevronDown" size={20} strokeWidth={2.2} className={open ? styles.chevronOpen : undefined} />
      </button>
      {open && (
        <div className={styles.panel}>
          <div className={styles.head}>
            <strong>Bucket list</strong>
            <button type="button" className={styles.add} aria-label="Add a bucket" aria-expanded={adding} disabled={disabled} onClick={() => setAdding((a) => !a)}>
              <Icon name="plus" size={18} strokeWidth={2.4} />
            </button>
          </div>
          {adding && (
            <form
              className={styles.newForm}
              onSubmit={(e) => {
                e.preventDefault();
                void add();
              }}
            >
              <input className={styles.input} value={name} maxLength={40} placeholder="New bucket name" aria-label="New bucket name" onChange={(e) => setName(e.target.value)} autoFocus />
              <button type="submit" className={styles.save} disabled={saving || !name.trim()}>
                {saving ? "Adding…" : "Add"}
              </button>
            </form>
          )}
          {error && (
            <p className={styles.error} role="alert">
              {error}
            </p>
          )}
          {!buckets && !error && <p className={styles.note}>Loading…</p>}
          {buckets && (
            <ul className={styles.list}>
              {buckets.map((b) => (
                <li key={b.id}>
                  <button type="button" className={styles.item} aria-pressed={b.id === value} disabled={disabled} onClick={() => onChange(b.id === value ? null : b.id)}>
                    <BucketIcon icon={b.icon} size={16} />
                    <span className={styles.itemName}>{b.name}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}
