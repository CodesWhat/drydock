import { compile } from "@mdx-js/mdx";
import { remarkGfm, remarkHeading } from "fumadocs-core/mdx-plugins";
import remarkCustomHeadingId from "remark-custom-heading-id";
import {
  rewriteChangelogLinksForVersion,
  rewriteDocsLinksForVersion,
} from "./docs-link-rewriter.mjs";

const RELEASE_LINE = /^## \[(\d+\.\d+)\.\d+(?:[-+][^\]\s]+)?\]/u;
const CUSTOM_HEADING_ID = /(?:\{#[^}]+\}|\[#[^\]]+\])\s*#*\s*$/u;

// GitHub accepts HTML comments, but MDX does not. Remove complete comments
// before reading headings and leave any unterminated comment for MDX to reject.
function stripHtmlComments(text) {
  let result = "";
  let cursor = 0;
  for (let open = text.indexOf("<!--"); open !== -1; open = text.indexOf("<!--", cursor)) {
    const close = text.indexOf("-->", open + 4);
    if (close === -1) break;
    result += text.slice(cursor, open);
    cursor = close + 3;
  }
  return result + text.slice(cursor);
}

function preserveHeadingIds(node, body, group, edits) {
  const id = node.type === "heading" && node.data?.hProperties?.id;
  if (id) {
    group.ids.push(id);
    const { start, end } = node.position;
    const heading = body.slice(start.offset, end.offset);
    if (!CUSTOM_HEADING_ID.test(heading)) {
      const textEnd = node.children.at(-1)?.position.end.offset ?? end.offset;
      edits.push({ offset: textEnd, text: ` {#${id}}` });
    }
  }
  for (const child of node.children ?? []) {
    preserveHeadingIds(child, body, group, edits);
  }
}

function blockWithHeadingIds(node, body, block, group) {
  const edits = [];
  preserveHeadingIds(node, body, group, edits);
  let withIds = block;
  for (const { offset, text } of edits.reverse()) {
    const split = offset - node.position.start.offset;
    withIds = withIds.slice(0, split) + text + withIds.slice(split);
  }
  return withIds;
}

function renderPage(title, description, blocks, definitions) {
  return [
    `---\ntitle: ${JSON.stringify(title)}\ndescription: ${JSON.stringify(description)}\n---`,
    ...blocks,
    ...definitions,
    "",
  ].join("\n\n");
}

// Build headings from the complete document with the same slugger as the site.
// Repeated headings such as "Fixed" keep their old suffixes on the split pages.
export async function generateChangelogPages(markdown, versionSlug) {
  const body = rewriteDocsLinksForVersion(
    rewriteChangelogLinksForVersion(
      stripHtmlComments(markdown.replace(/\r\n/g, "\n").replace(/^# Changelog\n/u, "")).replace(
        /\n{3,}/g,
        "\n\n",
      ),
      versionSlug,
    ),
    versionSlug,
  );

  const main = { blocks: [], ids: [] };
  const archives = new Map();
  const definitions = [];
  let latestLine;
  let group = main;

  await compile(body, {
    outputFormat: "function-body",
    remarkPlugins: [
      remarkGfm,
      [remarkHeading, { generateToc: false }],
      remarkCustomHeadingId,
      () => (tree) => {
        for (const node of tree.children) {
          const { start, end } = node.position;
          const block = body.slice(start.offset, end.offset);
          if (node.type === "definition") {
            definitions.push(block);
            continue;
          }
          const release = node.type === "heading" && node.depth === 2 && RELEASE_LINE.exec(block);
          if (release) {
            const line = `v${release[1]}`;
            latestLine ??= line;
            if (line === latestLine) {
              group = main;
            } else {
              if (!archives.has(line)) archives.set(line, { blocks: [], ids: [] });
              group = archives.get(line);
            }
          }

          group.blocks.push(blockWithHeadingIds(node, body, block, group));
        }
      },
    ],
  });

  const basePath = `/docs/${versionSlug}/changelog`;
  const pages = new Map();
  const olderLinks = [];
  const destinations = {};

  for (const [line, entry] of archives) {
    const path = `${basePath}/${line}`;
    olderLinks.push(`[${line}](${path})`);
    destinations[path] = entry.ids;
    pages.set(
      `${line}.mdx`,
      renderPage(
        `Changelog ${line}`,
        `Release notes for Drydock ${line}.`,
        [`[Back to the changelog](${basePath})`, ...entry.blocks],
        definitions,
      ),
    );
  }

  const links = olderLinks.length
    ? [
        `**Older releases**

${olderLinks.join(" · ")}`,
        `<ChangelogAnchorRedirect destinations={${JSON.stringify(destinations)}} />`,
      ]
    : [];
  pages.set(
    "index.mdx",
    renderPage(
      "Changelog",
      "Release notes for the latest Drydock release line and upcoming changes.",
      [...links, ...main.blocks],
      definitions,
    ),
  );
  return pages;
}
