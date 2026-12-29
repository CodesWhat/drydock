import { defineConfig, defineDocs } from "fumadocs-mdx/config";
import remarkCustomHeadingId from "remark-custom-heading-id";

import remarkGithubAlerts from "./src/lib/remark-github-alerts.mjs";
import remarkLiteralIdentifierExpressions from "./src/lib/remark-literal-identifier-expressions.mjs";

export const docs = defineDocs({
  dir: "content/docs",
});

export default defineConfig({
  mdxOptions: {
    rehypeCodeOptions: {
      // github-dark's comment grey is under 4.5:1 on the dark code backgrounds.
      colorReplacements: { "github-dark": { "#6a737d": "#9da5b1" } },
    },
    remarkPlugins: [remarkCustomHeadingId, remarkLiteralIdentifierExpressions, remarkGithubAlerts],
  },
});
