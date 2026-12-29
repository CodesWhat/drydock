import type { HTMLAttributes } from "react";

type Props = HTMLAttributes<HTMLElement> & { as?: "div" | "pre"; label: string };

// A box that scrolls sideways needs focus and a name, or keyboard users can't read all of it.
export function ScrollRegion({ as: Tag = "div", label, ...props }: Props) {
  return <Tag role="group" aria-label={label} tabIndex={0} {...props} />;
}
