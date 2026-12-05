/**
 * Test data for the Expenditures screen: made-up spending, the same shape the real figures have, so the
 * bars and the pie can be seen without any payments. Deterministic (the same slot always gets the same
 * numbers). Never mixed with real figures: the screen labels it "Test data".
 */
import type { Slot } from "./periods";
import type { BucketSpend } from "./periods";

const BUCKETS: { id: string; name: string; icon: string; weight: number }[] = [
  { id: "food", name: "Food", icon: "food", weight: 5 },
  { id: "clothes", name: "Clothes", icon: "clothes", weight: 2 },
  { id: "education", name: "Education", icon: "education", weight: 3 },
  { id: "travel", name: "Travel", icon: "travel", weight: 4 },
  { id: "others", name: "Others", icon: "others", weight: 1 },
];

const MILLI_ETH = 1_000_000_000_000_000n;

/** A small stable pseudo-random number in [0, 1). */
function rand(seed: number): number {
  const x = Math.sin(seed * 12.9898) * 43758.5453;
  return x - Math.floor(x);
}

export function sampleSpend(slots: readonly Slot[]): BucketSpend[][] {
  return slots.map((slot, i) =>
    BUCKETS.flatMap((b, j) => {
      const seed = Math.floor(slot.fromMs / 86_400_000) * 7 + j * 13 + i;
      if (rand(seed) < 0.45) return []; // no payment in this bucket in this slot
      const milli = BigInt(Math.round(rand(seed + 1) * 20 * b.weight) + 1);
      return [{ bucketId: b.id, name: b.name, icon: b.icon, wei: milli * MILLI_ETH, count: 1 + Math.floor(rand(seed + 2) * 3) }];
    }),
  );
}
