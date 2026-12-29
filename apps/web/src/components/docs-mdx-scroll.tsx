import { CodeBlock, Pre } from "fumadocs-ui/components/codeblock";
import type { ComponentProps } from "react";
import { ScrollRegion } from "@/components/scroll-region";

// Code blocks and tables scroll sideways, so each scrolling box takes focus and has a name.
export const docsMdxScrollRegions = {
  pre: ({ children, ...props }: ComponentProps<typeof CodeBlock>) => (
    <CodeBlock {...props} viewportProps={{ role: "group", "aria-label": "Code sample" }}>
      <Pre>{children}</Pre>
    </CodeBlock>
  ),
  table: (props: ComponentProps<"table">) => (
    <ScrollRegion
      className="prose-no-margin relative my-6 overflow-auto"
      data-table-scroll=""
      label="Table"
    >
      <table {...props} />
    </ScrollRegion>
  ),
};
