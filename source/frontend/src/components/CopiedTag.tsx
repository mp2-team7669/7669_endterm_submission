// @pipeline ui
/** The one "Copied" confirmation shown after any copy to clipboard (green rounded rectangle, white text). */
export function CopiedTag({ className }: { className?: string }) {
  return (
    <span role="status" className={className ? `paws-copied ${className}` : "paws-copied"}>
      Copied
    </span>
  );
}
