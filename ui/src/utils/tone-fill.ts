/** Dots and fills take the tone itself; its -text and -badge variants are darkened for labels. */
export function toneFillColor(color: string): string {
  return color.replace(
    /^var\(--dd-(success|danger|warning|caution|info|primary|alt|neutral)-(?:text|badge)\)$/,
    'var(--dd-$1)',
  );
}
