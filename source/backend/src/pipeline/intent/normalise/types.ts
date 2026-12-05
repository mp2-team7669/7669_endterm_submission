import type { EntityType } from "./rules";

export type { EntityType };

export interface Entity {
  type: EntityType;
  /** The masked text after Unicode cleaning (as in Python), e.g. "0xab12...ef34" for "0xab12…ef34". */
  value: string;
  /** UTF-16 offsets into the ORIGINAL input (JS string indices): raw.slice(start, end). */
  start: number;
  end: number;
}

/**
 * What the cleaning steps changed. Same keys and values as the Python reference's flags dict.
 * The lists contain the user's own words: never log them; only the key names may leave.
 */
export interface NormaliseFlags {
  nfkc_changed?: true;
  zero_width_removed?: true;
  confusables_replaced?: [string, string][];
  fuzzy_corrections?: [string, string][];
}

export interface NormaliseResult {
  text: string;
  /** In text order, as in Python. */
  entities: Entity[];
  flags: NormaliseFlags;
}
