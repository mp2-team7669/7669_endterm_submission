// @pipeline ui
/**
 * The icon of a spending bucket: a coloured line icon per default bucket (Figma "Bucket list"), and a tag for
 * your own. Also the bucket pail used on the picker's button.
 */
interface IconSpec {
  color: string;
  paths: string[];
  dots?: boolean;
}

const ICONS: Record<string, IconSpec> = {
  food: { color: "#f59e0b", paths: ["M6 3v6a2 2 0 0 0 4 0V3", "M8 3v18", "M16 21V3c-2 1-3 4-3 8h3"] },
  clothes: { color: "#5b6cff", paths: ["M8 3 3 6l2.5 3.5L8 8.5V20h8V8.5l2.5 1L21 6l-5-3a4 4 0 0 1-8 0Z"] },
  education: { color: "#4f5bff", paths: ["M2 9l10-5 10 5-10 5Z", "M6 11v5c0 1.5 3 3 6 3s6-1.5 6-3v-5", "M22 9v6"] },
  travel: { color: "#14b8a6", paths: ["M10.5 13.5 3 11l1-2 7.5 1L16 5.5a1.7 1.7 0 0 1 2.5 2.5L14 12.5l1 7.5-2 1-2.5-7.5Z"] },
  shopping: { color: "#ec4899", paths: ["M5 8h14l-1 12H6L5 8Z", "M9 8V6a3 3 0 0 1 6 0v2"] },
  entertainment: { color: "#a855f7", paths: ["M4 8h16v12H4Z", "M4 8l3-4h3L7 8", "M10 8l3-4h3l-3 4"] },
  bills_utilities: { color: "#22c55e", paths: ["M6 3h12v18l-3-2-3 2-3-2-3 2Z", "M9 8h6", "M9 12h6"] },
  others: { color: "currentColor", paths: [], dots: true },
  tag: { color: "#8d99ae", paths: ["M3 12V4h8l10 10-8 8Z", "M7.5 8.5h.01"] },
  pail: { color: "#f59e0b", paths: ["M5 8h14l-1.5 12h-11Z", "M4 8h16", "M8 8V6a4 4 0 0 1 8 0v2"] },
};

export function BucketIcon({ icon, size = 22 }: { icon: string; size?: number }) {
  const spec = ICONS[icon] ?? ICONS.tag!;
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={spec.color} strokeWidth={1.9} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {spec.paths.map((d) => (
        <path key={d} d={d} />
      ))}
      {spec.dots && [5, 12, 19].map((x) => <circle key={x} cx={x} cy={12} r={1.6} fill="currentColor" stroke="none" />)}
    </svg>
  );
}
