import { Heading } from "fumadocs-ui/components/heading";
import defaultMdxComponents from "fumadocs-ui/mdx";
import { LinkIcon } from "lucide-react";
import { Children, type ComponentPropsWithoutRef, isValidElement, type ReactNode } from "react";
import { cn } from "@/lib/utils";

type HeadingTag = "h1" | "h2" | "h3" | "h4" | "h5" | "h6";

function containsLink(children: ReactNode): boolean {
  return Children.toArray(children).some(
    (child) =>
      isValidElement<{ children?: ReactNode }>(child) &&
      (child.type === "a" ||
        child.type === defaultMdxComponents.a ||
        containsLink(child.props.children)),
  );
}

// The table of contents already links each label to the heading.
export function tocLabel(children: ReactNode): ReactNode {
  if (!containsLink(children)) return children;
  return Children.map(children, (child) =>
    isValidElement<{ children?: ReactNode }>(child) ? tocLabel(child.props.children) : child,
  );
}

function docsHeading(Tag: HeadingTag) {
  return function DocsHeading({
    children,
    className,
    id,
    ...props
  }: ComponentPropsWithoutRef<HeadingTag>) {
    // Fumadocs wraps the heading text in its permalink. An inline link needs a sibling permalink.
    if (!id || !containsLink(children)) {
      return (
        <Heading as={Tag} className={className} id={id} {...props}>
          {children}
        </Heading>
      );
    }

    return (
      <Tag
        className={cn("group/heading flex scroll-m-28 items-center gap-1", className)}
        id={id}
        {...props}
      >
        <span className="min-w-0">{children}</span>
        <a
          aria-label="Link to this heading"
          className="not-prose shrink-0 p-1 opacity-0 transition-opacity group-hover/heading:opacity-100 focus-visible:opacity-100"
          href={`#${id}`}
        >
          <LinkIcon aria-hidden="true" className="size-4" />
        </a>
      </Tag>
    );
  };
}

export const docsMdxHeadings = {
  h1: docsHeading("h1"),
  h2: docsHeading("h2"),
  h3: docsHeading("h3"),
  h4: docsHeading("h4"),
  h5: docsHeading("h5"),
  h6: docsHeading("h6"),
};
