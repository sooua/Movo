/** The stacked-cards mark, in the theme's neutrals. */
export function MovoMark({ size = 20 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 120 120" className="mark" aria-hidden="true">
      <rect x="10" y="12" width="76" height="88" rx="16" className="mark-back" />
      <rect x="34" y="30" width="76" height="88" rx="16" className="mark-front" />
    </svg>
  );
}
