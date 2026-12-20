import type { ReactNode } from "react";

type Align = "left" | "right";

export function SectionHeading({
  title,
  subtitle,
  align = "left",
}: {
  title: string;
  subtitle?: ReactNode;
  align?: Align;
}) {
  const isRight = align === "right";
  return (
    <div className={`website-section-heading ${isRight ? "website-section-heading-right" : ""}`}>
      <h2 className="website-section-title">{title}</h2>
      {subtitle ? <p className="website-section-subtitle">{subtitle}</p> : null}
    </div>
  );
}
