import fs from 'node:fs';
import {
  isAlias,
  isCollection,
  isMap,
  isScalar,
  isSeq,
  Lexer,
  type Node,
  parseAllDocuments,
  visit,
} from 'yaml';
import { resolveConfiguredPathWithinBase } from '../runtime/paths.js';
import { getTriggerCategoryForType } from '../triggers/trigger-category.js';
import { migrateWatchtowerConfigContent } from './migrate-watchtower.js';

const DEFAULT_CONFIG_CANDIDATES = [
  '.env',
  '.env.local',
  '.env.example',
  'docker-compose.yml',
  'docker-compose.yaml',
  'compose.yml',
  'compose.yaml',
] as const;

const LEGACY_LABEL_MAPPINGS = [
  ['wud.watch', 'dd.watch'],
  ['wud.tag.include', 'dd.tag.include'],
  ['wud.tag.exclude', 'dd.tag.exclude'],
  ['wud.tag.transform', 'dd.tag.transform'],
  ['wud.watch.digest', 'dd.watch.digest'],
  ['wud.link.template', 'dd.link.template'],
  ['wud.display.name', 'dd.display.name'],
  ['wud.display.icon', 'dd.display.icon'],
  ['wud.inspect.tag.path', 'dd.inspect.tag.path'],
  ['wud.registry.lookup.image', 'dd.registry.lookup.image'],
  ['wud.registry.lookup.url', 'dd.registry.lookup.url'],
  ['wud.group', 'dd.group'],
  ['wud.hook.pre', 'dd.hook.pre'],
  ['wud.hook.post', 'dd.hook.post'],
  ['wud.hook.pre.abort', 'dd.hook.pre.abort'],
  ['wud.hook.timeout', 'dd.hook.timeout'],
  ['wud.rollback.auto', 'dd.rollback.auto'],
  ['wud.rollback.window', 'dd.rollback.window'],
  ['wud.rollback.interval', 'dd.rollback.interval'],
  ['wud.compose.file', 'dd.compose.file'],
  ['wud.webhook.enabled', 'dd.webhook.enabled'],
  ['wud.display.picture', 'dd.display.picture'],
] as const;

const SUPPORTED_MIGRATION_SOURCES = ['auto', 'wud', 'watchtower', 'trigger'] as const;
type MigrationSource = (typeof SUPPORTED_MIGRATION_SOURCES)[number];

interface MigrateCliOptions {
  files: string[];
  dryRun: boolean;
  help: boolean;
  source: MigrationSource;
}

/**
 * Exported so `config-cli.ts`'s `validate` and `export` handlers accept the
 * same injected-io shape `migrate` always has, instead of declaring their
 * own structurally-identical interface.
 */
export interface MigrateCliIo {
  out(message: string): void;
  err(message: string): void;
}

interface MigrationResult {
  content: string;
  envReplacements: number;
  labelReplacements: number;
  requiresTriggerPolicyReview?: boolean;
  hasUnclassifiedTriggerLabels?: boolean;
  /** Plain-sentence report lines, e.g. Watchtower labels that have no drydock equal. */
  notes?: string[];
  /** Action triggers that got an explicit AUTO=true so a WUD trigger without AUTO keeps auto-updating. */
  preservedAutoNotes?: string[];
  /** How many of the notes need manual work. */
  manualItems?: number;
  /** How many Watchtower labels were rewritten. */
  convertedItems?: number;
}

interface RunMigrateCliOptions {
  cwd?: string;
  io?: MigrateCliIo;
}

type ParseOptionsResult =
  | { kind: 'ok'; options: MigrateCliOptions }
  | { kind: 'error'; error: string };

function escapeForRegExp(value: string) {
  return value.replaceAll(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const COMPILED_WUD_LABEL_MAPPINGS = LEGACY_LABEL_MAPPINGS.map(
  ([legacyLabel, newLabel]) =>
    [new RegExp(`\\b${escapeForRegExp(legacyLabel)}\\b`, 'g'), newLabel] as const,
);

type CompiledLabelMapping = (typeof COMPILED_WUD_LABEL_MAPPINGS)[number];

function replaceWithCount(
  input: string,
  pattern: RegExp,
  buildReplacement: (...parts: string[]) => string,
) {
  let count = 0;
  const output = input.replace(pattern, (...parts: string[]) => {
    count += 1;
    return buildReplacement(...parts);
  });
  return { output, count };
}

function replaceLabelMappings(content: string, labelMappings: readonly CompiledLabelMapping[]) {
  let migratedContent = content;
  let labelReplacements = 0;

  for (const [labelPattern, newLabel] of labelMappings) {
    const replaced = replaceWithCount(migratedContent, labelPattern, () => newLabel);
    migratedContent = replaced.output;
    labelReplacements += replaced.count;
  }

  return {
    content: migratedContent,
    labelReplacements,
  };
}

/**
 * WUD 9.x trigger provider directories that Drydock renamed. Applied to the
 * trigger type segment of env vars and to the type of include/exclude label
 * entries before the action/notification split is decided.
 */
const TRIGGER_TYPE_RENAMES: Record<string, string> = {
  githubactions: 'githubdispatch',
  gitlabci: 'gitlabpipeline',
};

/** WUD 9.x OIDC option names (final segment of WUD_AUTH_OIDC_<NAME>_<KEY>) and their Drydock names. */
const OIDC_OPTION_RENAMES: Record<string, string> = {
  RWGROUP: 'OPERATORGROUP',
  ROGROUP: 'VIEWERGROUP',
  GROUPSCLAIM: 'GROUPCLAIM',
  IDTOKENSIGNEDRESPONSEALG: 'IDTOKENSIGNEDALG',
};

const WUD_OIDC_OPTION_PATTERN =
  /^AUTH_OIDC_(.+)_(RWGROUP|ROGROUP|GROUPSCLAIM|IDTOKENSIGNEDRESPONSEALG)(__FILE)?$/;

function renameTriggerType(type: string): string {
  const key = type.toLowerCase();
  if (!Object.hasOwn(TRIGGER_TYPE_RENAMES, key)) {
    return type;
  }
  const renamed = TRIGGER_TYPE_RENAMES[key];
  return type === type.toUpperCase() ? renamed.toUpperCase() : renamed;
}

/**
 * Rewrite the part of a trigger env key after `TRIGGER_` (<TYPE>_<NAME>_<OPTION>)
 * to its DD_ACTION_ / DD_NOTIFICATION_ form. The category comes from the same
 * classifier the trigger registry uses; like the startup rejection message in
 * configuration/index.ts, only the first segment is read as the type, so a key
 * with a single segment is classified on that segment.
 */
function toCategorizedTriggerEnvKey(triggerRemainder: string): string {
  const segments = triggerRemainder.split('_');
  segments[0] = renameTriggerType(segments[0]);
  const prefix =
    getTriggerCategoryForType(segments[0]) === 'action' ? 'DD_ACTION_' : 'DD_NOTIFICATION_';
  return `${prefix}${segments.join('_')}`;
}

/** Map the part of a WUD_* env key after `WUD_` to its Drydock name. */
function toDrydockEnvKeyFromWud(suffix: string): string {
  if (suffix.startsWith('TRIGGER_')) {
    return toCategorizedTriggerEnvKey(suffix.slice('TRIGGER_'.length));
  }
  const oidc = WUD_OIDC_OPTION_PATTERN.exec(suffix);
  if (oidc) {
    return `DD_AUTH_OIDC_${oidc[1]}_${OIDC_OPTION_RENAMES[oidc[2]]}${oidc[3] ?? ''}`;
  }
  return `DD_${suffix}`;
}

const ENV_KEY_PATTERNS = {
  WUD_: [
    /^(\s*export\s+)WUD_([A-Z0-9_]+)([ \t]*=)/gm,
    /^(\s*-\s*['"]?)WUD_([A-Z0-9_]+)(['"]?[ \t]*=)/gm,
    /^(\s*['"]?)WUD_([A-Z0-9_]+)(['"]?[ \t]*=)/gm,
    /^(\s*['"]?)WUD_([A-Z0-9_]+)(['"]?[ \t]*:)/gm,
  ],
  DD_TRIGGER_: [
    /^(\s*export\s+)DD_TRIGGER_([A-Z0-9_]+)([ \t]*=)/gm,
    /^(\s*-\s*['"]?)DD_TRIGGER_([A-Z0-9_]+)(['"]?[ \t]*=)/gm,
    /^(\s*['"]?)DD_TRIGGER_([A-Z0-9_]+)(['"]?[ \t]*=)/gm,
    /^(\s*['"]?)DD_TRIGGER_([A-Z0-9_]+)(['"]?[ \t]*:)/gm,
  ],
} as const;

function replaceEnvKeys(
  content: string,
  sourcePrefix: 'WUD_' | 'DD_TRIGGER_',
  rewriteKey: (suffix: string) => string,
) {
  let migratedContent = content;
  let envReplacements = 0;

  // .env style or list style env vars using "=", then YAML map style env vars using ":"
  for (const pattern of ENV_KEY_PATTERNS[sourcePrefix]) {
    const replaced = replaceWithCount(
      migratedContent,
      pattern,
      (_full, prefix, suffix, separator) => `${prefix}${rewriteKey(suffix)}${separator}`,
    );
    migratedContent = replaced.output;
    envReplacements += replaced.count;
  }

  return { content: migratedContent, envReplacements };
}

// <indent/list marker/flag/quote> <wud|dd>.trigger.<include|exclude> <key quote> <sep> <value>
const TRIGGER_LABEL_LINE_PATTERNS = {
  wud: /^(.*?)(?<![\w.])wud\.trigger\.(include|exclude)(?![\w.-])(['"]?)([ \t]*[=:][ \t]*)?(.*)$/gm,
  dd: /^(.*?)(?<![\w.])dd\.trigger\.(include|exclude)(?![\w.-])(['"]?)([ \t]*[=:][ \t]*)?(.*)$/gm,
} as const;
const TRIGGER_LABEL_VALUE_PATTERN = /^(["']?)([^"'$\\{}[\]>|]*?)(["']?)(\s*(?:\\\s*|#.*)?)$/;
// On a docker run line the value is followed by the rest of the command.
const INLINE_TRIGGER_LABEL_VALUE_PATTERN = /^(["']?)([^"'$\\{}[\]>|\s]*)(["']?)(\s.*|)$/;
const STRUCTURAL_LABEL_PREFIX_PATTERN = /^\s*(?:-\s*)?["']?$/;
const INLINE_LABEL_FLAG_PATTERN = /(--label(?:=|\s+)|-l\s+)(["']?)$/;
const SHELL_LABEL_PREFIX_SPANS = /\\.|(?:^|\s)#|"(?:\\.|[^"\\])*(?:"|$)|'[^']*(?:'|$)/gu;
const INLINE_SHELL_COMMAND_PREFIX =
  /^\s*(?:(?:env(?:\s+[A-Za-z_]\w*=\S*)*\s+)?(?:sudo\s+)?docker(?:\s+container)?\s+run\b|-\S)/;

function hasLabelPrefixComment(prefix: string, shell: boolean): boolean {
  // Stryker disable next-line ConditionalExpression,StringLiteral: early exit only, the loop below finds no span starting with # in a prefix without one
  if (!prefix.includes('#')) return false;
  // Stryker disable next-line ArrayDeclaration: a no-match fallback entry never starts with #, so the loop result is the same
  const spans = shell ? (prefix.match(SHELL_LABEL_PREFIX_SPANS) ?? []) : new Lexer().lex(prefix);
  for (const span of spans) {
    if (span.trimStart().startsWith('#')) return true;
  }
  return false;
}

interface TriggerLabelEntries {
  action: string[];
  notification: string[];
}

function splitTriggerLabelValue(body: string): TriggerLabelEntries | undefined {
  const entries = body
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  if (entries.length === 0) {
    return undefined;
  }
  const result: TriggerLabelEntries = { action: [], notification: [] };
  for (const entry of entries) {
    if (entry.indexOf('.') <= 0) {
      // A bare trigger name carries no type, so it can't be classified.
      result.action.push(entry);
      result.notification.push(entry);
      continue;
    }
    // An agent trigger id is <agent>.<type>.<name>; otherwise it is <type>.<name>.
    const parts = entry.split('.');
    // The entry holds a dot, so there are at least two parts and two parts put the type first.
    const typeIndex = parts.length - 2;
    parts[typeIndex] = renameTriggerType(parts[typeIndex]);
    result[getTriggerCategoryForType(parts[typeIndex])].push(parts.join('.'));
  }
  return result;
}

// A label entry inside a YAML flow mapping: the prefix ends at `{` or `,` (plus an optional key quote).
const FLOW_LABEL_PREFIX_PATTERN = /[{,]\s*(["']?)$/;
// Quoted value, or a plain flow scalar that stops at the next `,` or `}`; then the rest of the collection.
const FLOW_LABEL_VALUE_PATTERN =
  /^(?:(["'])([^"'$\\{}[\]>|]*)\1|()([^"'$\\{}[\]>|,]*?))(\s*[,}].*|\s*)$/;

const LABEL_VALUE_BODY_PATTERN = /^[^"'$\\{}[\]>|]*$/;

function rewriteTriggerLabels(content: string, source: 'wud' | 'dd', shellContinuation = false) {
  let labelReplacements = 0;
  let requiresTriggerPolicyReview = false;
  let hasUnclassifiedTriggerLabels = false;
  // Everything the callback leaves untouched is migrated again, so several
  // labels on one line (docker run flags, flow maps) are all rewritten.
  const rescan = (text: string, shell: boolean): string => {
    const nested = rewriteTriggerLabels(text, source, shell);
    labelReplacements += nested.labelReplacements;
    requiresTriggerPolicyReview ||= nested.requiresTriggerPolicyReview;
    hasUnclassifiedTriggerLabels ||= nested.hasUnclassifiedTriggerLabels;
    return nested.content;
  };
  const output = content.replace(
    TRIGGER_LABEL_LINE_PATTERNS[source],
    (
      full: string,
      prefix: string,
      direction: string,
      keyQuote: string,
      separator: string | undefined,
      rest: string,
    ) => {
      const flag = INLINE_LABEL_FLAG_PATTERN.exec(prefix);
      const shell = shellContinuation || INLINE_SHELL_COMMAND_PREFIX.test(prefix);
      if (hasLabelPrefixComment(prefix, shell)) {
        return full;
      }
      labelReplacements += 1;
      const fallback = () => {
        hasUnclassifiedTriggerLabels ||= rest.trim().length > 0;
        return `${prefix}dd.action.${direction}${keyQuote}${separator ?? ''}${rescan(rest, shell)}`;
      };
      if (separator === undefined) {
        return fallback();
      }
      const structural = STRUCTURAL_LABEL_PREFIX_PATTERN.test(prefix);
      const flowMatch = FLOW_LABEL_PREFIX_PATTERN.exec(prefix);
      if (!structural && !flag && !flowMatch) {
        return fallback();
      }
      let openQuote = '';
      let body: string;
      let closeQuote: string;
      let tail: string;
      if (flowMatch) {
        const flowValue = FLOW_LABEL_VALUE_PATTERN.exec(rest);
        if (!flowValue || !separator.includes(':')) {
          return fallback();
        }
        openQuote = flowValue[1] ?? '';
        body = flowValue[1] ? flowValue[2] : flowValue[4];
        closeQuote = openQuote;
        tail = flowValue[5];
        const flowEntries = splitTriggerLabelValue(body);
        if (!flowEntries) {
          return fallback();
        }
        const flowUnits = (['action', 'notification'] as const)
          .filter((category) => flowEntries[category].length > 0)
          .map(
            (category) =>
              `dd.${category}.${direction}${keyQuote}${separator}${openQuote}${flowEntries[category].join(',')}${closeQuote}`,
          );
        requiresTriggerPolicyReview ||= direction === 'include' && flowUnits.length === 1;
        return `${prefix}${flowUnits.join(`, ${flowMatch[1]}`)}${rescan(tail, shell)}`;
      }
      if (flag?.[2]) {
        // The quote opened before the key, so the value runs to its closing quote.
        const closeIndex = rest.indexOf(flag[2]);
        // Stryker disable next-line EqualityOperator: an index of 0 slices to the same empty body
        body = closeIndex < 0 ? '' : rest.slice(0, closeIndex);
        // A missing closing quote leaves an empty body, which splits to nothing and falls back.
        if (!LABEL_VALUE_BODY_PATTERN.test(body)) {
          return fallback();
        }
        closeQuote = flag[2];
        tail = rest.slice(closeIndex + 1);
      } else if (!structural && /^["']/.test(rest)) {
        // The quote opens after the `=` (--label key="a, b"), so the value runs to its closing quote.
        const closeIndex = rest.indexOf(rest[0], 1);
        body = rest.slice(1, closeIndex);
        // A missing closing quote leaves the whole value, quote first, as the tail, which falls back.
        tail = rest.slice(closeIndex + 1);
        if (!LABEL_VALUE_BODY_PATTERN.test(body) || /^\S/.test(tail)) {
          return fallback();
        }
        openQuote = rest[0];
        closeQuote = rest[0];
      } else {
        const value = (
          structural ? TRIGGER_LABEL_VALUE_PATTERN : INLINE_TRIGGER_LABEL_VALUE_PATTERN
        ).exec(rest);
        if (!value) {
          return fallback();
        }
        [, openQuote, body, closeQuote, tail] = value;
        const quoteIsBalanced =
          openQuote === '' ? prefix.endsWith(closeQuote) : closeQuote === openQuote;
        if (!quoteIsBalanced) {
          return fallback();
        }
      }
      const entries = splitTriggerLabelValue(body);
      if (!entries) {
        return fallback();
      }
      const units = (['action', 'notification'] as const)
        .filter((category) => entries[category].length > 0)
        .map(
          (category) =>
            `dd.${category}.${direction}${keyQuote}${separator}${openQuote}${entries[category].join(',')}${closeQuote}`,
        );
      requiresTriggerPolicyReview ||= direction === 'include' && units.length === 1;
      if (structural) {
        return units.map((unit) => `${prefix}${unit}${tail}`).join('\n');
      }
      // Stryker disable next-line OptionalChaining: the structural and flow cases returned above, so a flag is always set here
      return `${prefix}${units.join(` ${flag?.[1]}${flag?.[2]}`)}${rescan(tail, shell)}`;
    },
  );
  return {
    content: output,
    labelReplacements,
    requiresTriggerPolicyReview,
    hasUnclassifiedTriggerLabels,
  };
}

const MIGRATED_KEY_PATTERN = /^(?:dd\.(?:action|notification)\.(?:include|exclude)|DD_[A-Z0-9_]+)$/;
// A `KEY=value` line in a .env file, which YAML reads as one plain scalar rather than a map.
const DOTENV_KEY_PATTERN = /^[ \t]*(?:export[ \t]+)?(DD_[A-Z0-9_]+)[ \t]*=/gm;

function checkScopedLabel(seen: Set<string>, label: unknown) {
  if (typeof label !== 'string' || !MIGRATED_KEY_PATTERN.test(label)) return;
  if (seen.has(label)) {
    throw new Error(`Migration would duplicate ${label}. Reconcile these keys before migrating.`);
  }
  seen.add(label);
}

const PLAIN_TRIGGER_LABEL_KEY_PATTERN =
  /^(\s*(?:-\s+)?)((?:["']?)(?:wud|dd)\.trigger\.(?:include|exclude)["']?\s*:)\s*([^\s"'#>|&*!{[][^#]*)?$/;

/**
 * A plain YAML scalar can continue on more-indented lines, which fold to one
 * space. Join those lines so the whole value is read before it is split.
 */
function foldTriggerLabelContinuations(content: string): string {
  const lines = content.split('\n');
  const folded: string[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const key = PLAIN_TRIGGER_LABEL_KEY_PATTERN.exec(line);
    if (!key) {
      folded.push(line);
      continue;
    }
    const keyIndent = key[1].length;
    let value = (key[3] ?? '').trim();
    let next = index + 1;
    while (
      next < lines.length &&
      lines[next].trim().length > 0 &&
      !lines[next].includes('#') &&
      // Stryker disable next-line OptionalChaining,Regex: /^\s*/ always matches at index 0, and so does an unanchored \s*
      /^\s*/.exec(lines[next])?.[0].length > keyIndent
    ) {
      value = value.length > 0 ? `${value} ${lines[next].trim()}` : lines[next].trim();
      next += 1;
    }
    folded.push(next === index + 1 ? line : `${key[1]}${key[2]} ${value}`);
    index = next - 1;
  }
  return folded.join('\n');
}

function migrateTriggerLabels(content: string, source: 'wud' | 'dd', envReplacements = 0) {
  const migrated = rewriteTriggerLabels(foldTriggerLabelContinuations(content), source);
  if (migrated.labelReplacements + envReplacements > 0) {
    // Stryker disable next-line ObjectLiteral,BooleanLiteral: uniqueKeys only adds DUPLICATE_KEY errors this call never reads
    const docs = parseAllDocuments(migrated.content, { uniqueKeys: false });
    if (!Array.from(docs).some((doc) => isCollection(doc.contents))) {
      const seen = new Set<string>();
      for (const [, key] of migrated.content.matchAll(DOTENV_KEY_PATTERN)) {
        checkScopedLabel(seen, key);
      }
    }
    checkTriggerDocuments(docs);
  }
  return migrated;
}

const GITHUB_DISPATCH_OWNER_REPO_PATTERN =
  /^([ \t]*(?:export\s+|-[ \t]*)?['"]?)DD_NOTIFICATION_GITHUBDISPATCH_(.+)_(OWNER|REPO)(['"]?[ \t]*[=:][ \t]*)(['"]?)([^'"\s#]+)(['"]?)[ \t]*(\r?\n|$)/gm;

interface GithubOption {
  index: number;
  scope: number;
  name: string;
  option: string;
  value: string;
}

interface YamlEntry {
  /** Offset just past the entry's value. */
  end: number;
  /** The quote character enclosing the whole value, or '' when it isn't quoted. */
  quote: string;
  /** A scalar value: lines inside it are text, not further entries. */
  opaque: boolean;
}

/** Where a map's last `<<` merge key starts and where its value ends. */
interface MergeKey {
  start: number;
  end: number;
}

const YAML_QUOTE_CHARS: Record<string, string> = { QUOTE_DOUBLE: '"', QUOTE_SINGLE: "'" };

function recordYamlEntry(entries: Map<number, YamlEntry>, keyNode: Node, valueNode: Node | null) {
  // A flow map key written without a value (`{ a }`) has no value node.
  const value = valueNode ?? keyNode;
  entries.set((keyNode.range as [number, number, number])[0], {
    end: (value.range as [number, number, number])[1],
    quote: isScalar(value) ? (YAML_QUOTE_CHARS[value.type as string] ?? '') : '',
    opaque: !isCollection(value),
  });
}

/**
 * Collections of a YAML file as `[start, end, merged]`, where `merged` lists the
 * start offsets of the maps pulled in by `<<: *anchor`, plus every map entry and
 * scalar list item by the offset it starts at. A dotenv file parses as a plain
 * scalar, has no collection, and is one scope.
 */
function collectYamlScopes(content: string) {
  const ranges: Array<[number, number]> = [];
  const merges = new Map<number, number[]>();
  const mergeKeys = new Map<number, MergeKey>();
  const flows = new Set<number>();
  const entries = new Map<number, YamlEntry>();
  const extensions = new Set<number>();
  // Stryker disable next-line ObjectLiteral,BooleanLiteral: uniqueKeys only adds DUPLICATE_KEY errors this loop never reads
  for (const doc of parseAllDocuments(content, { uniqueKeys: false })) {
    // A top-level `x-` map is a place to keep an anchor, not an environment of its own.
    if (isMap(doc.contents)) {
      for (const pair of doc.contents.items) {
        const keyStart = (pair.key as Node).range as [number, number, number];
        if (isMap(pair.value) && content.startsWith('x-', keyStart[0])) {
          extensions.add((pair.value.range as [number, number, number])[0]);
        }
      }
    }
    visit(doc, {
      Collection(_key, node) {
        const [start, end] = node.range as [number, number, number];
        ranges.push([start, end]);
        if (node.flow) flows.add(start);
        if (!isMap(node)) {
          for (const item of node.items) {
            if (isScalar(item)) recordYamlEntry(entries, item, item);
          }
          return;
        }
        for (const pair of node.items) {
          const mergeValue = pair.value as Node | null;
          recordYamlEntry(entries, pair.key as Node, mergeValue);
          // A quoted "<<" is an ordinary key, and a bare `<<` has no value to merge.
          if (
            !isScalar(pair.key) ||
            pair.key.value !== '<<' ||
            pair.key.type !== 'PLAIN' ||
            !mergeValue
          ) {
            continue;
          }
          mergeKeys.set(start, {
            start: (pair.key.range as [number, number, number])[0],
            end: (mergeValue.range as [number, number, number])[1],
          });
          const starts = mergeSourceStarts(mergeValue, doc);
          merges.set(start, [...(merges.get(start) ?? []), ...starts]);
        }
      },
    });
  }
  return { ranges, merges, mergeKeys, flows, entries, extensions };
}

function collectionStartAt(ranges: Array<[number, number]>, offset: number): number {
  let start = -1;
  let end = Number.POSITIVE_INFINITY;
  for (const [rangeStart, rangeEnd] of ranges) {
    if (
      offset >= rangeStart &&
      offset < rangeEnd &&
      // Stryker disable next-line ConditionalExpression,EqualityOperator: ranges arrive outer first, so a later containing range is never larger and this only breaks ties
      rangeEnd - rangeStart <
        // Stryker disable next-line ArithmeticOperator: start is never negative here once a range is chosen, so end + start is at least the chosen size and never turns a later, smaller range away
        end - start
    ) {
      start = rangeStart;
      end = rangeEnd;
    }
  }
  return start;
}

/**
 * WUD's GitHub Actions trigger takes the owner and repository name as two
 * options. Drydock's githubdispatch trigger reads one `repository` option as
 * `owner/repo`, so each complete pair becomes a single _REPOSITORY value. A
 * pair is read from one environment's effective options (its own plus those a
 * `<<: *anchor` merge key pulls in), per trigger name, so two Compose services
 * never pair with each other. A merged-in option is dropped from its anchor
 * once every environment that inherits it has paired it.
 */
function mergeGithubActionsRepository(content: string): string {
  if (!content.includes('DD_NOTIFICATION_GITHUBDISPATCH_')) return content;
  const { ranges, merges } = collectYamlScopes(content);
  const options: GithubOption[] = [];
  for (const match of content.matchAll(GITHUB_DISPATCH_OWNER_REPO_PATTERN)) {
    const [, prefix, name, option, , , value] = match;
    options.push({
      index: match.index,
      scope: collectionStartAt(ranges, match.index + prefix.length),
      name,
      option,
      value,
    });
  }
  const own = new Map<string, GithubOption>();
  for (const opt of options) own.set(`${opt.scope}:${opt.name}:${opt.option}`, opt);
  const effective = (scope: number, name: string, option: string, seen: number[]) => {
    const local = own.get(`${scope}:${name}:${option}`);
    if (local || seen.includes(scope)) return local;
    for (const source of merges.get(scope) ?? []) {
      const inherited = effective(source, name, option, [...seen, scope]);
      if (inherited) return inherited;
    }
    return undefined;
  };
  const edits = new Map<number, string | null>();
  const inheritors = new Map<number, Set<number>>();
  const consumers = new Map<number, Set<number>>();
  const scopes = new Set([...options.map((opt) => opt.scope), ...merges.keys()]);
  for (const scope of scopes) {
    for (const name of new Set(options.map((opt) => opt.name))) {
      const owner = effective(scope, name, 'OWNER', []);
      const repo = effective(scope, name, 'REPO', []);
      for (const opt of [owner, repo]) {
        if (!opt || opt.scope === scope) continue;
        inheritors.set(opt.index, (inheritors.get(opt.index) ?? new Set()).add(scope));
      }
      if (!owner || !repo) continue;
      const anchorOpt = repo.scope === scope ? repo : owner.scope === scope ? owner : undefined;
      // Both options inherited unchanged: whichever environment declares them converts them.
      if (!anchorOpt) continue;
      edits.set(anchorOpt.index, `${owner.value}/${repo.value}`);
      if (anchorOpt === repo && owner.scope === scope) edits.set(owner.index, null);
      for (const opt of [owner, repo]) {
        consumers.set(opt.index, (consumers.get(opt.index) ?? new Set()).add(scope));
      }
    }
  }
  for (const [index, scopesInheriting] of inheritors) {
    // Never overwrite an edit already made for another environment.
    if (edits.has(index)) continue;
    const consumed = consumers.get(index);
    if (consumed && [...scopesInheriting].every((scope) => consumed.has(scope))) {
      edits.set(index, null);
    }
  }
  const merged = content.replace(
    GITHUB_DISPATCH_OWNER_REPO_PATTERN,
    (full, prefix, name, _option, separator, openQuote, _value, closeQuote, eol, offset) => {
      const edit = edits.get(offset);
      if (edit === undefined) return full;
      if (edit === null) return '';
      return `${prefix}DD_NOTIFICATION_GITHUBDISPATCH_${name}_REPOSITORY${separator}${openQuote}${edit}${closeQuote}${eol}`;
    },
  );
  return restoreEmptiedAnchors(content, merged);
}

function beforeTrailingBlanks(content: string, start: number): number {
  let end = start;
  // An empty node starts after any blanks that precede a trailing comment.
  while (content[end - 1] === ' ' || content[end - 1] === '\t') end -= 1;
  return end;
}

/**
 * Anchored nodes keyed by name and occurrence (an anchor name may be reused):
 * those on non-empty maps, and the offsets where an empty anchor's text ends.
 */
function collectAnchors(content: string) {
  const populated = new Set<string>();
  const empty = new Map<string, number>();
  const seen = new Map<string, number>();
  // Stryker disable next-line ObjectLiteral,BooleanLiteral: uniqueKeys only adds DUPLICATE_KEY errors this loop never reads
  for (const doc of parseAllDocuments(content, { uniqueKeys: false })) {
    visit(doc, (_key, node) => {
      if (!isScalar(node) && !isCollection(node)) return;
      if (!node.anchor) return;
      const occurrence = seen.get(node.anchor) ?? 0;
      // Stryker disable next-line ArithmeticOperator: ids only need to differ per occurrence, and counting down differs too
      seen.set(node.anchor, occurrence + 1);
      const id = `${node.anchor}#${occurrence}`;
      if (
        isMap(node) &&
        // Stryker disable next-line ConditionalExpression,EqualityOperator: an empty map stays an empty map after an edit, so it never matches an emptied scalar id
        node.items.length > 0
      ) {
        populated.add(id);
      }
      if (
        isScalar(node) &&
        // Stryker disable next-line ConditionalExpression: only ids of populated maps survive the filter, and an edit never turns a scalar with a value into a map
        node.value === null
      ) {
        const end = beforeTrailingBlanks(content, (node.range as [number, number, number])[0]);
        empty.set(id, end);
      }
    });
  }
  return { populated, empty };
}

/**
 * Removing the last option under a YAML anchor leaves `key: &anchor` with a null
 * value, and a later `<<: *anchor` would merge null, which Compose rejects. Keep
 * such an anchor as an empty map so the merge stays valid.
 */
function restoreEmptiedAnchors(before: string, after: string): string {
  const { populated } = collectAnchors(before);
  const offsets = [...collectAnchors(after).empty]
    .filter(([id]) => populated.has(id))
    .map(([, offset]) => offset)
    .sort((a, b) => b - a);
  let result = after;
  for (const offset of offsets) {
    result = `${result.slice(0, offset)} {}${result.slice(offset)}`;
  }
  return result;
}

const WUD_ENV_LINE_PATTERNS = ENV_KEY_PATTERNS.WUD_.map((pattern) => new RegExp(pattern.source));
// The same line shapes for an AUTO that is already written as a Drydock action key.
const DD_ACTION_ENV_LINE_PATTERNS = ENV_KEY_PATTERNS.WUD_.map(
  (pattern) => new RegExp(pattern.source.replace('WUD_', 'DD_ACTION_')),
);
// A plain word, quoted or not, that ends its line: the one kind of AUTO value that can be copied.
const AUTO_VALUE_PATTERN = /^[ \t]*((["']?)[\w-]+\2)[ \t]*,?(?:[ \t]+#.*)?[ \t]*\r?$/;

function firstLineMatch(patterns: RegExp[], line: string) {
  return patterns.map((pattern) => pattern.exec(line)).find((found) => found !== null);
}

/**
 * The key a line sets when it takes part in the AUTO pass, with what follows `TRIGGER_`: a WUD
 * trigger option, or an AUTO already written as `DD_ACTION_<TYPE>_<NAME>_AUTO`.
 */
function readAutoPassKey(line: string) {
  const wud = firstLineMatch(WUD_ENV_LINE_PATTERNS, line);
  if (wud) {
    return wud[2].startsWith('TRIGGER_')
      ? { match: wud, remainder: wud[2].slice('TRIGGER_'.length) }
      : undefined;
  }
  const existing = firstLineMatch(DD_ACTION_ENV_LINE_PATTERNS, line);
  return existing?.[2].endsWith('_AUTO') ? { match: existing, remainder: existing[2] } : undefined;
}

interface WudTriggerAutoScope {
  scope: number;
  triggerKey: string;
  type: string;
  name: string;
  hasAuto: boolean;
  /** The AUTO value to copy when it is one word on one line. */
  autoValue?: string;
  /** The last line of this trigger in the scope, its match, and where its value ends. */
  index: number;
  match: RegExpExecArray;
  endLine: number;
  quote: string;
}

interface WudAutoInsertion {
  /** The line index the new line goes in front of, or the line the text goes into. */
  at: number;
  line: string;
  type: string;
  name: string;
  /** Where in line `at` the text goes for an entry inside a flow map, else -1 for a whole line. */
  column: number;
  /** The AUTO value copied to keep an environment's own policy, when this is not AUTO=true. */
  override?: string;
}

// The first assignment of a .env file: only blank lines and comments come before it.
const DOTENV_FILE_PATTERN = /^(?:[ \t]*(?:#.*)?\r?\n)*[ \t]*(?:export[ \t]+)?[\w.-]+[ \t]*=/;
// One .env assignment. A quoted value runs to its closing quote, across lines if it must.
// A double-quoted value takes an escape as a pair, so `\\"` closes and `\"` does not.
const DOTENV_ASSIGNMENT_PATTERN =
  // Stryker disable next-line Regex: an unquoted, empty or exported assignment records a one-line entry that ends on its own line with no quote, which is what a line with no entry resolves to, and the pattern is anchored to a line start so no later match is shadowed
  /^[ \t]*(?:export[ \t]+)?[\w.-]+[ \t]*=[ \t]*(?:'(?:\\'|[^'])*'|"(?:\\[\s\S]|[^"\\])*"|`(?:\\`|[^`])*`)?/gm;

/** How a config file is written, when the CLI knows it from the file name. */
type ConfigFileFormat = 'yaml' | 'dotenv';

/** The format a file name implies, or undefined when the content has to say. */
function configFileFormat(file: string): ConfigFileFormat | undefined {
  if (/\.ya?ml$/i.test(file)) {
    return 'yaml';
  }
  // The CLI passes paths resolved inside the working directory, so a separator always precedes the name.
  return /[\\/](?:[^\\/]*\.)?env(?:\.[^\\/]*)?$/i.test(file) ? 'dotenv' : undefined;
}

/**
 * Without a known format, a file that opens with an assignment is a .env file unless YAML reads
 * it as a mapping or sequence, as it does a Compose file whose first key is `x-a=b`.
 */
function looksLikeDotenv(content: string): boolean {
  if (!DOTENV_FILE_PATTERN.test(content)) {
    return false;
  }
  return !parseAllDocuments(content, { uniqueKeys: false }).some(
    (doc) => doc.errors.length === 0 && isCollection(doc.contents),
  );
}

/**
 * The scopes of a file for the AUTO pass. A .env file is one scope whose assignments follow
 * dotenv rules, because YAML would read `OTHER='a: b` as a key and misplace the value ends.
 */
function collectAutoScopes(content: string, format?: ConfigFileFormat) {
  if (format === 'yaml' || (format === undefined && !looksLikeDotenv(content))) {
    return collectYamlScopes(content);
  }
  const entries = new Map<number, YamlEntry>();
  for (const match of content.matchAll(DOTENV_ASSIGNMENT_PATTERN)) {
    entries.set(match.index, { end: match.index + match[0].length, quote: '', opaque: true });
  }
  return {
    ranges: [] as Array<[number, number]>,
    merges: new Map<number, number[]>(),
    mergeKeys: new Map<number, MergeKey>(),
    flows: new Set<number>(),
    entries,
    extensions: new Set<number>(),
  };
}

/**
 * WUD ran an action trigger for every container unless AUTO said otherwise, while Drydock
 * defaults action triggers to AUTO=oninclude. Add AUTO=true to each WUD action trigger that
 * resolves no AUTO so the migrated config keeps updating the same containers.
 *
 * A trigger is tracked per YAML collection, so an anchored environment block and a service
 * that overrides it are judged separately. A collection resolves a key like YAML merge does:
 * its own entry first, then each `<<: *anchor` source in order. The line goes into the
 * outermost collection where it changes no other collection's resolved AUTO, so a service
 * that merges `[*a, *b]` with an AUTO only in `b` keeps it, and the collections that do need
 * their own line get one. It follows the whole value of the last option (a block scalar or a
 * multi-line value included) and carries quotes only when they enclose that entire value. A
 * flow map or sequence takes the entry in front of the last option instead, with a comma. An
 * AUTO already written as a DD_ACTION key counts as an AUTO for its trigger.
 *
 * When the only collection that can take the line would change what another collection
 * resolves, such as a service that anchors its environment and a consumer that merges it after
 * a shared source with its own AUTO, that consumer gets a copy of its original AUTO instead. A
 * merge-only environment takes its line after the merge key, or inside the braces when the map
 * is written as a flow map.
 *
 * `format` is what the caller knows about the file. Without it the content decides.
 */
function preserveWudTriggerAutoDefault(
  content: string,
  format?: ConfigFileFormat,
): { content: string; notes: string[]; renamedLines: number } {
  const lines = content.split('\n');
  const candidates: { index: number; match: RegExpExecArray; segments: string[]; type: string }[] =
    [];
  for (const [index, line] of lines.entries()) {
    const key = readAutoPassKey(line);
    if (!key) {
      continue;
    }
    const segments = key.remainder.split('_');
    if (segments.length < 3) {
      continue;
    }
    const type = renameTriggerType(segments[0]);
    if (getTriggerCategoryForType(type) !== 'action') {
      continue;
    }
    candidates.push({ index, match: key.match, segments, type });
  }
  if (candidates.length === 0) {
    return { content, notes: [], renamedLines: 0 };
  }

  const lineStarts: number[] = [];
  let lineStart = 0;
  for (const line of lines) {
    lineStarts.push(lineStart);
    lineStart += line.length + 1;
  }
  // The last line that starts at or before the offset.
  const lineOf = (offset: number) => {
    let low = 0;
    // Stryker disable next-line ArithmeticOperator: an index past the end reads undefined, which is never at or before the offset, so the search narrows back
    let high = lineStarts.length - 1;
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      if (lineStarts[middle] <= offset) {
        low = middle;
      } else {
        high = middle - 1;
      }
    }
    return low;
  };

  const { ranges, merges, mergeKeys, flows, entries, extensions } = collectAutoScopes(
    content,
    format,
  );
  const entryByLine = new Map<number, { endLine: number; quote: string }>();
  const insideValue = new Set<number>();
  // Entries are recorded outer first. Setting in reverse leaves the outermost one on a line.
  for (const [start, entry] of [...entries].reverse()) {
    const first = lineOf(start);
    const endLine = lineOf(Math.max(entry.end - 1, start));
    entryByLine.set(first, { endLine, quote: entry.quote });
    for (let inside = first + 1; entry.opaque && inside <= endLine; inside += 1) {
      insideValue.add(inside);
    }
  }

  const scopes = new Map<string, WudTriggerAutoScope>();
  for (const { index, match, segments, type } of candidates) {
    if (insideValue.has(index)) {
      continue;
    }
    const scope = collectionStartAt(ranges, lineStarts[index] + match[1].length);
    // The key patterns only accept A-Z, 0-9 and _, so the type is already upper case.
    const triggerKey = `${type}|${segments[1]}`;
    const id = `${scope}|${triggerKey}`;
    const entry = entryByLine.get(index);
    const tracked: Pick<
      WudTriggerAutoScope,
      'scope' | 'triggerKey' | 'type' | 'name' | 'hasAuto' | 'autoValue'
    > = scopes.get(id) ?? {
      scope,
      triggerKey,
      type: segments[0],
      name: segments[1],
      hasAuto: false,
    };
    const isAuto = segments.slice(2).join('_') === 'AUTO';
    const endLine = entry?.endLine ?? index;
    scopes.set(id, {
      ...tracked,
      hasAuto: tracked.hasAuto || isAuto,
      autoValue: isAuto
        ? endLine === index
          ? AUTO_VALUE_PATTERN.exec(lines[index].slice(match[0].length))?.[1]
          : undefined
        : tracked.autoValue,
      index,
      match,
      endLine,
      quote: entry?.quote ?? '',
    });
  }

  const byTrigger = new Map<string, Map<number, WudTriggerAutoScope>>();
  for (const tracked of scopes.values()) {
    const owners = byTrigger.get(tracked.triggerKey) ?? new Map<number, WudTriggerAutoScope>();
    owners.set(tracked.scope, tracked);
    byTrigger.set(tracked.triggerKey, owners);
  }

  const lastLine = lines.length - 1;
  const lineIndent = (line: number) =>
    lines[line].slice(0, lines[line].length - lines[line].trimStart().length);
  const ownerLine = (tracked: WudTriggerAutoScope) => {
    const keyLine = lines[tracked.index];
    const carriageReturn = keyLine.endsWith('\r') ? '\r' : '';
    const [full, prefix, , separator] = tracked.match;
    // Stryker disable next-line StringLiteral: only the leading blanks of rest are read, so text added at its end changes nothing
    const rest = keyLine.slice(full.length).replace(/\r$/, '');
    const spacing = rest.slice(0, rest.length - rest.trimStart().length);
    // A map value opens its quote here; a list item's opening quote is already in the prefix.
    const newRest = separator.endsWith(':')
      ? `${spacing || ' '}${tracked.quote}true${tracked.quote}`
      : `${spacing}true${tracked.quote}`;
    const comma = flows.has(tracked.scope) ? ',' : '';
    return `${prefix}WUD_TRIGGER_${tracked.type}_${tracked.name}_AUTO${separator}${newRest}${comma}${carriageReturn}`;
  };
  // A flow collection can't take a new line after its last entry, and a keep-chomped block
  // scalar ending the file in a spaces-only line would swallow a terminator: go in front.
  const ownerAt = (tracked: WudTriggerAutoScope) =>
    flows.has(tracked.scope) ||
    (tracked.endLine === lastLine && lines[tracked.endLine].trim() === '')
      ? tracked.index
      : tracked.endLine + 1;

  const insertions: WudAutoInsertion[] = [];
  for (const owners of byTrigger.values()) {
    const [{ type, name }] = [...owners.values()];
    const sourcesOf = (scope: number) => merges.get(scope) ?? [];
    // The scope that supplies this trigger's AUTO to `scope`: its own, else the first merge
    // source that has one. A source reached a second time adds nothing, so cycles resolve to
    // nothing and a source shared by many paths is looked at once.
    const resolve = (scope: number, withAuto: Set<number>): number | undefined => {
      const visited = new Set<number>();
      const walk = (current: number): number | undefined => {
        if (withAuto.has(current)) return current;
        if (visited.has(current)) return undefined;
        visited.add(current);
        for (const source of sourcesOf(current)) {
          const found = walk(source);
          if (found !== undefined) return found;
        }
        return undefined;
      };
      return walk(scope);
    };
    const present = (scope: number): boolean => {
      const visited = new Set<number>();
      const walk = (current: number): boolean => {
        if (owners.has(current)) return true;
        if (visited.has(current)) return false;
        visited.add(current);
        return sourcesOf(current).some((source) => walk(source));
      };
      return walk(scope);
    };
    // Merge levels below a scope, worked out once per scope. A cycle adds no level.
    const depths = new Map<number, number>();
    const inProgress = new Set<number>();
    const depth = (scope: number): number => {
      const known = depths.get(scope);
      if (known !== undefined) return known;
      if (inProgress.has(scope)) return 0;
      inProgress.add(scope);
      const levels = 1 + Math.max(0, ...sourcesOf(scope).map((source) => depth(source)));
      inProgress.delete(scope);
      depths.set(scope, levels);
      return levels;
    };

    const originalAuto = new Set(
      [...owners.values()].filter((tracked) => tracked.hasAuto).map((tracked) => tracked.scope),
    );
    const nodes = [...new Set([...owners.keys(), ...merges.keys()])]
      .filter((scope) => present(scope))
      .sort((a, b) => depth(a) - depth(b));
    const originalSupplier = new Map(nodes.map((scope) => [scope, resolve(scope, originalAuto)]));
    const withAuto = new Set(originalAuto);
    // An environment given a copy of the AUTO it resolved before stands for that supplier.
    const copiedFrom = new Map<number, number>();
    const shadowedBy = (trial: Set<number>) =>
      nodes.filter((other) => {
        const original = originalSupplier.get(other);
        if (original === undefined) return false;
        const supplier = resolve(other, trial) as number;
        return (copiedFrom.get(supplier) ?? supplier) !== original;
      });

    // An AUTO line for an environment that only merges the trigger in: after its merge key,
    // or inside the braces when the map is a flow map.
    const mergeInsertion = (scope: number, copy?: string): WudAutoInsertion | undefined => {
      const mergeKey = mergeKeys.get(scope) as MergeKey;
      const value = copy ?? 'true';
      if (flows.has(scope)) {
        // The rename pass only reads keys at the start of a line, so this one is written renamed.
        const at = lineOf(mergeKey.end - 1);
        return {
          at,
          column: mergeKey.end - lineStarts[at],
          line: `, DD_ACTION_${type}_${name}_AUTO: ${value}`,
          type,
          name,
          override: copy,
        };
      }
      const mergeLine = lineOf(mergeKey.start);
      if (!lines[mergeLine].trimStart().startsWith('<<')) return undefined;
      const carriageReturn = lines[mergeLine].endsWith('\r') ? '\r' : '';
      return {
        at: lineOf(mergeKey.end - 1) + 1,
        column: -1,
        line: `${lineIndent(mergeLine)}WUD_TRIGGER_${type}_${name}_AUTO: ${value}${carriageReturn}`,
        type,
        name,
        override: copy,
      };
    };
    const insertionFor = (scope: number): WudAutoInsertion | undefined => {
      const tracked = owners.get(scope);
      return tracked
        ? { at: ownerAt(tracked), column: -1, line: ownerLine(tracked), type, name }
        : mergeInsertion(scope);
    };

    // A merged map whose consumers got an AUTO of their own is an anchor, not an environment.
    const feedsSuppliedConsumer = (scope: number) =>
      nodes.some(
        (consumer) =>
          sourcesOf(consumer).includes(scope) &&
          originalSupplier.get(consumer) === undefined &&
          resolve(consumer, withAuto) !== undefined,
      );

    // Sources come first, so a shared anchor is tried before the scopes that merge it. The
    // first pass takes a scope only if no other environment changes. The second takes one
    // that would shadow another environment's AUTO, and gives that environment a copy of the
    // AUTO it had. It leaves out anchors: a top-level `x-` map, or a map whose consumers
    // already have an AUTO, only matters through the environments that merge it.
    for (const keepingPolicy of [false, true]) {
      for (const scope of nodes) {
        // withAuto starts as originalAuto and only grows, so a scope that had a supplier still has one.
        if (resolve(scope, withAuto) !== undefined) {
          continue;
        }
        if (keepingPolicy && (extensions.has(scope) || feedsSuppliedConsumer(scope))) continue;
        const shadowed = shadowedBy(new Set(withAuto).add(scope));
        if (shadowed.length > 0 && !keepingPolicy) continue;
        const planned = [
          insertionFor(scope),
          ...shadowed.map((other) => {
            const supplier = originalSupplier.get(other) as number;
            const copy = (owners.get(supplier) as WudTriggerAutoScope).autoValue;
            return copy === undefined ? undefined : mergeInsertion(other, copy);
          }),
        ];
        if (planned.includes(undefined)) continue;
        withAuto.add(scope);
        for (const other of shadowed) {
          copiedFrom.set(other, originalSupplier.get(other) as number);
          withAuto.add(other);
        }
        insertions.push(...(planned as WudAutoInsertion[]));
      }
    }
  }

  const notes: string[] = [];
  let renamedLines = 0;
  const ordered = insertions.sort((a, b) => b.at - a.at || b.column - a.column);
  // An entry inside a flow map changes one line and no line numbers, so it goes in first.
  for (const insertion of ordered) {
    // Stryker disable next-line EqualityOperator: a flow insertion sits after a non-empty merge value, so its column is at least 1
    if (insertion.column >= 0) {
      const text = lines[insertion.at];
      lines[insertion.at] =
        `${text.slice(0, insertion.column)}${insertion.line}${text.slice(insertion.column)}`;
    }
  }
  for (const insertion of ordered) {
    // Stryker disable next-line EqualityOperator: a flow insertion sits after a non-empty merge value, so its column is at least 1
    if (insertion.column < 0) {
      lines.splice(insertion.at, 0, insertion.line);
      renamedLines += 1;
    }
    const trigger = `${insertion.type.toLowerCase()}.${insertion.name.toLowerCase()}`;
    notes.unshift(
      insertion.override === undefined
        ? `Added AUTO=true to action trigger ${trigger}. WUD ran an action trigger without AUTO for every container, and Drydock defaults it to AUTO=oninclude, so the explicit value keeps your containers updating automatically. Remove it or set AUTO=oninclude to update only containers labeled dd.action.include.`
        : `Set AUTO=${insertion.override.replaceAll(/["']/g, '')} on an environment that merges action trigger ${trigger}. It had that AUTO from another source, and the AUTO=true added for the trigger's other environments would have replaced it.`,
    );
  }
  return { content: lines.join('\n'), notes, renamedLines };
}

function migrateWudLegacyConfigContent(
  content: string,
  format?: ConfigFileFormat,
): MigrationResult {
  const preserved = preserveWudTriggerAutoDefault(content, format);
  const envResult = replaceEnvKeys(preserved.content, 'WUD_', toDrydockEnvKeyFromWud);
  envResult.envReplacements -= preserved.renamedLines;
  const triggerLabelResult = migrateTriggerLabels(
    mergeGithubActionsRepository(envResult.content),
    'wud',
    envResult.envReplacements,
  );
  const labelReplacementResult = replaceLabelMappings(
    triggerLabelResult.content,
    COMPILED_WUD_LABEL_MAPPINGS,
  );

  return {
    content: labelReplacementResult.content,
    envReplacements: envResult.envReplacements,
    preservedAutoNotes: preserved.notes,
    requiresTriggerPolicyReview: triggerLabelResult.requiresTriggerPolicyReview,
    hasUnclassifiedTriggerLabels: triggerLabelResult.hasUnclassifiedTriggerLabels,
    labelReplacements:
      triggerLabelResult.labelReplacements + labelReplacementResult.labelReplacements,
  };
}

function migrateLegacyTriggerConfigContent(content: string): MigrationResult {
  const envResult = replaceEnvKeys(content, 'DD_TRIGGER_', toCategorizedTriggerEnvKey);
  const labelResult = migrateTriggerLabels(envResult.content, 'dd', envResult.envReplacements);

  return {
    content: labelResult.content,
    envReplacements: envResult.envReplacements,
    labelReplacements: labelResult.labelReplacements,
    requiresTriggerPolicyReview: labelResult.requiresTriggerPolicyReview,
    hasUnclassifiedTriggerLabels: labelResult.hasUnclassifiedTriggerLabels,
  };
}

function parseMigrationSource(value: string): MigrationSource | null {
  const normalized = value.toLowerCase();
  if (
    normalized === 'auto' ||
    normalized === 'wud' ||
    normalized === 'watchtower' ||
    normalized === 'trigger'
  ) {
    return normalized;
  }
  return null;
}

export function migrateLegacyConfigContent(
  content: string,
  source: MigrationSource = 'auto',
  format?: ConfigFileFormat,
): MigrationResult {
  if (source === 'trigger') {
    return migrateLegacyTriggerConfigContent(content);
  }

  if (source === 'wud') {
    return migrateWudLegacyConfigContent(content, format);
  }

  if (source === 'watchtower') {
    return migrateWatchtowerConfigContent(content);
  }

  const wudResult = migrateWudLegacyConfigContent(content, format);
  const watchtowerResult = migrateWatchtowerConfigContent(wudResult.content);
  const triggerResult = migrateLegacyTriggerConfigContent(watchtowerResult.content);
  return {
    content: triggerResult.content,
    notes: watchtowerResult.notes,
    preservedAutoNotes: wudResult.preservedAutoNotes,
    manualItems: watchtowerResult.manualItems,
    convertedItems: watchtowerResult.convertedItems,
    requiresTriggerPolicyReview:
      wudResult.requiresTriggerPolicyReview || triggerResult.requiresTriggerPolicyReview,
    hasUnclassifiedTriggerLabels:
      wudResult.hasUnclassifiedTriggerLabels || triggerResult.hasUnclassifiedTriggerLabels,
    // The Watchtower pass never rewrites env keys, so its envReplacements is always 0.
    envReplacements: wudResult.envReplacements + triggerResult.envReplacements,
    labelReplacements:
      wudResult.labelReplacements +
      watchtowerResult.labelReplacements +
      triggerResult.labelReplacements,
  };
}

function printHelp(io: MigrateCliIo) {
  io.out('Usage: node dist/index.js config migrate [--file <path>] [--dry-run] [--source <name>]');
  io.out('');
  io.out('Migrates legacy config inputs from supported source platforms to drydock format.');
  io.out('');
  io.out('Options:');
  io.out('  --file <path>   Migrate a specific file (can be passed multiple times)');
  io.out('  --dry-run       Show what would change without writing files');
  io.out(`  --source <name> Migration source: ${SUPPORTED_MIGRATION_SOURCES.join(', ')}`);
  io.out('  --help          Show this help');
  io.out('');
  io.out(
    'With --source watchtower (or auto), Watchtower labels and WATCHTOWER_* variables that have no drydock equal are left as is and listed as notes.',
  );
}

type ParseOptionStepResult = { kind: 'ok'; nextIndex: number } | { kind: 'error'; error: string };

type ParseOptionValueResult =
  | { kind: 'ok'; value: string; nextIndex: number }
  | { kind: 'error'; error: string };

type OptionHandler = (
  args: string[],
  index: number,
  options: MigrateCliOptions,
) => ParseOptionStepResult;

function parseRequiredOptionValue(
  args: string[],
  index: number,
  missingValueError: string,
): ParseOptionValueResult {
  const value = args[index + 1];
  if (!value || value.startsWith('-')) {
    return { kind: 'error', error: missingValueError };
  }
  return { kind: 'ok', value, nextIndex: index + 1 };
}

const OPTION_HANDLERS: Record<string, OptionHandler> = {
  '--dry-run': (_args, index, options) => {
    options.dryRun = true;
    return { kind: 'ok', nextIndex: index };
  },
  '--help': (_args, index, options) => {
    options.help = true;
    return { kind: 'ok', nextIndex: index };
  },
  '-h': (_args, index, options) => {
    options.help = true;
    return { kind: 'ok', nextIndex: index };
  },
  '--file': (args, index, options) => {
    const valueResult = parseRequiredOptionValue(args, index, '--file requires a path value');
    if (valueResult.kind === 'error') {
      return valueResult;
    }
    options.files.push(valueResult.value);
    return { kind: 'ok', nextIndex: valueResult.nextIndex };
  },
  '--source': (args, index, options) => {
    const valueResult = parseRequiredOptionValue(args, index, '--source requires a value');
    if (valueResult.kind === 'error') {
      return valueResult;
    }
    const source = parseMigrationSource(valueResult.value);
    if (!source) {
      return {
        kind: 'error',
        error: `Unsupported source "${valueResult.value}". Supported: ${SUPPORTED_MIGRATION_SOURCES.join(', ')}`,
      };
    }
    options.source = source;
    return { kind: 'ok', nextIndex: valueResult.nextIndex };
  },
};

function parseOptions(args: string[]): ParseOptionsResult {
  const options: MigrateCliOptions = {
    files: [],
    dryRun: false,
    help: false,
    source: 'auto',
  };

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    const handler = OPTION_HANDLERS[arg];
    if (!handler) {
      return { kind: 'error', error: `Unknown argument: ${arg}` };
    }
    const result = handler(args, i, options);
    if (result.kind === 'error') {
      return result;
    }
    i = result.nextIndex;
  }

  return { kind: 'ok', options };
}

function formatCliErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message) {
    return error.message;
  }
  return String(error);
}

function isMissingPathError(error: unknown): boolean {
  if (!error) {
    return false;
  }
  const errorCode = (error as NodeJS.ErrnoException).code;
  return errorCode === 'ENOENT' || errorCode === 'ENOTDIR';
}

function isSymlinkPathError(error: unknown): boolean {
  if (!error) {
    return false;
  }
  const errorCode = (error as NodeJS.ErrnoException).code;
  return errorCode === 'ELOOP';
}

function writeContentToOpenFile(fileDescriptor: number, content: string) {
  const payload = Buffer.from(content, 'utf-8');
  fs.ftruncateSync(fileDescriptor, 0);

  let bytesWritten = 0;
  while (bytesWritten < payload.length) {
    const written = fs.writeSync(
      fileDescriptor,
      payload,
      bytesWritten,
      payload.length - bytesWritten,
      bytesWritten,
    );
    if (written <= 0) {
      throw new Error('write failed');
    }
    bytesWritten += written;
  }
}

/**
 * Shared `argv[0] === 'config' && argv[1] === subcommand` matcher (roadmap
 * 7.1 slice 3, spec-7.1-config-file.md section 6): `isConfigMigrateCommand`
 * generalised so `config-cli.ts`'s `validate` and `export` handlers use the
 * same check `migrate` always has, rather than each re-deriving it. `migrate`
 * itself is untouched — same dispatch site (`main.ts`, after the file layer
 * loads), same behaviour, same test file.
 */
export function isConfigSubcommand(argv: string[], subcommand: string): boolean {
  return argv[0] === 'config' && argv[1] === subcommand;
}

function isConfigMigrateCommand(argv: string[]) {
  return isConfigSubcommand(argv, 'migrate');
}

/** Exported for the same reason `MigrateCliIo` is: shared by `config-cli.ts`. */
export function resolveCliIo(io?: MigrateCliIo): MigrateCliIo {
  return (
    io || {
      out: (message) => process.stdout.write(`${message}\n`),
      err: (message) => process.stderr.write(`${message}\n`),
    }
  );
}

function getConfiguredFiles(options: MigrateCliOptions) {
  return options.files.length > 0 ? options.files : [...DEFAULT_CONFIG_CANDIDATES];
}

type ResolveCandidateFilesResult =
  | { kind: 'ok'; files: string[] }
  | { kind: 'error'; error: string };

function resolveCandidateFiles(
  cwd: string,
  configuredFiles: string[],
): ResolveCandidateFilesResult {
  try {
    const files = configuredFiles.map((filePath) =>
      resolveConfiguredPathWithinBase(cwd, filePath, {
        label: '--file path',
      }),
    );
    return { kind: 'ok', files: Array.from(new Set(files)) };
  } catch (error) {
    return { kind: 'error', error: (error as Error).message };
  }
}

type MigrationStats = {
  scannedFiles: number;
  updatedFiles: number;
  missingFiles: number;
  envReplacements: number;
  labelReplacements: number;
  reportedItems: number;
  manualItems: number;
  convertedItems: number;
};

function createMigrationStats(): MigrationStats {
  return {
    scannedFiles: 0,
    updatedFiles: 0,
    missingFiles: 0,
    envReplacements: 0,
    labelReplacements: 0,
    reportedItems: 0,
    manualItems: 0,
    convertedItems: 0,
  };
}

type OpenCandidateResult =
  | { kind: 'ok'; fileDescriptor: number }
  | { kind: 'missing' }
  | { kind: 'symlink' }
  | { kind: 'error'; error: string };

function openCandidateFile(
  candidate: string,
  dryRun: boolean,
  noFollowFlag: number,
): OpenCandidateResult {
  try {
    const openFlags = dryRun ? fs.constants.O_RDONLY : fs.constants.O_RDWR;
    const fileDescriptor = fs.openSync(candidate, openFlags | noFollowFlag);
    return { kind: 'ok', fileDescriptor };
  } catch (error) {
    if (isMissingPathError(error)) {
      return { kind: 'missing' };
    }
    if (isSymlinkPathError(error)) {
      return { kind: 'symlink' };
    }
    return { kind: 'error', error: formatCliErrorMessage(error) };
  }
}

type ReadCandidateResult =
  | { kind: 'ok'; content: string }
  | { kind: 'missing' }
  | { kind: 'error'; error: string };

function readCandidateFile(fileDescriptor: number): ReadCandidateResult {
  try {
    return { kind: 'ok', content: fs.readFileSync(fileDescriptor, 'utf-8') };
  } catch (error) {
    if (isMissingPathError(error)) {
      return { kind: 'missing' };
    }
    return { kind: 'error', error: formatCliErrorMessage(error) };
  }
}

type ProcessCandidateResult =
  | { kind: 'missing' }
  | { kind: 'skipped' }
  | {
      kind: 'processed';
      updated: boolean;
      envReplacements: number;
      labelReplacements: number;
      reportedItems: number;
      manualItems: number;
      convertedItems: number;
    }
  | { kind: 'error'; error: string };

function processCandidate(
  candidate: string,
  migrateOptions: MigrateCliOptions,
  io: MigrateCliIo,
  noFollowFlag: number,
): ProcessCandidateResult {
  const openResult = openCandidateFile(candidate, migrateOptions.dryRun, noFollowFlag);
  if (openResult.kind === 'missing') {
    return { kind: 'missing' };
  }
  if (openResult.kind === 'symlink') {
    io.err(`Refusing to process symlink: ${candidate}`);
    return { kind: 'skipped' };
  }
  if (openResult.kind === 'error') {
    return { kind: 'error', error: `Failed to inspect "${candidate}": ${openResult.error}` };
  }

  const candidateFileDescriptor = openResult.fileDescriptor;
  try {
    const readResult = readCandidateFile(candidateFileDescriptor);
    if (readResult.kind === 'missing') {
      return { kind: 'missing' };
    }
    if (readResult.kind === 'error') {
      return { kind: 'error', error: `Failed to read "${candidate}": ${readResult.error}` };
    }

    const originalContent = readResult.content;
    let migrated: MigrationResult;
    try {
      migrated = migrateLegacyConfigContent(
        originalContent,
        migrateOptions.source,
        configFileFormat(candidate),
      );
    } catch (error) {
      return {
        kind: 'error',
        error: `Failed to migrate "${candidate}": ${formatCliErrorMessage(error)}`,
      };
    }
    const notes = migrated.notes ?? [];
    if (migrated.hasUnclassifiedTriggerLabels) {
      if (!migrateOptions.dryRun) {
        return {
          kind: 'error',
          error: `Failed to migrate "${candidate}": Classify unreadable trigger labels manually as dd.action.* or dd.notification.* before writing.`,
        };
      }
      io.err(
        `Warning for ${candidate}: Check your action and notification labels. The preview lists unreadable legacy values as dd.action.* for manual review. A write would leave this file untouched.`,
      );
    }
    if (migrated.requiresTriggerPolicyReview) {
      io.err(
        `Warning for ${candidate}: Check your action and notification labels before deploying. An omitted category keeps its default: action triggers default to AUTO=oninclude, so a container without dd.action.include gets no automatic update, and notification triggers default to AUTO=true, so they still fire for every container.`,
      );
    }
    const reportFields = {
      reportedItems: notes.length,
      manualItems: migrated.manualItems ?? 0,
      convertedItems: migrated.convertedItems ?? 0,
    };
    const printNotes = () => {
      for (const note of [...(migrated.preservedAutoNotes ?? []), ...notes]) {
        io.out(`  NOTE ${candidate}: ${note}`);
      }
    };

    if (migrated.content === originalContent) {
      io.out(`UNCHANGED ${candidate}`);
      printNotes();
      return {
        kind: 'processed',
        updated: false,
        envReplacements: migrated.envReplacements,
        labelReplacements: migrated.labelReplacements,
        ...reportFields,
      };
    }

    if (!migrateOptions.dryRun) {
      try {
        writeContentToOpenFile(candidateFileDescriptor, migrated.content);
      } catch (error) {
        return {
          kind: 'error',
          error: `Failed to write "${candidate}": ${formatCliErrorMessage(error)}`,
        };
      }
    }

    const status = migrateOptions.dryRun ? 'DRY-RUN' : 'UPDATED';
    io.out(
      `${status} ${candidate} (env=${migrated.envReplacements}, labels=${migrated.labelReplacements})`,
    );
    printNotes();

    return {
      kind: 'processed',
      updated: true,
      envReplacements: migrated.envReplacements,
      labelReplacements: migrated.labelReplacements,
      ...reportFields,
    };
  } finally {
    fs.closeSync(candidateFileDescriptor);
  }
}

type ProcessCandidatesResult = { kind: 'ok'; stats: MigrationStats } | { kind: 'error' };

function accumulateMigrationStats(
  stats: MigrationStats,
  result: Extract<ProcessCandidateResult, { kind: 'processed' }>,
) {
  stats.scannedFiles += 1;
  if (result.updated) {
    stats.updatedFiles += 1;
  }
  stats.envReplacements += result.envReplacements;
  stats.labelReplacements += result.labelReplacements;
  stats.reportedItems += result.reportedItems;
  stats.manualItems += result.manualItems;
  stats.convertedItems += result.convertedItems;
}

function processCandidates(
  candidates: string[],
  migrateOptions: MigrateCliOptions,
  io: MigrateCliIo,
): ProcessCandidatesResult {
  const stats = createMigrationStats();
  const noFollowFlag = fs.constants.O_NOFOLLOW || 0;

  for (const candidate of candidates) {
    const result = processCandidate(candidate, migrateOptions, io, noFollowFlag);
    if (result.kind === 'error') {
      io.err(`Error: ${result.error}`);
      return { kind: 'error' };
    }
    if (result.kind === 'missing') {
      stats.missingFiles += 1;
      continue;
    }
    if (result.kind === 'skipped') {
      continue;
    }
    accumulateMigrationStats(stats, result);
  }

  return { kind: 'ok', stats };
}

function printNoFilesScannedMessage(io: MigrateCliIo, migrateOptions: MigrateCliOptions) {
  io.out('No config files found to migrate.');
  if (migrateOptions.files.length > 0) {
    io.out(`Checked files: ${migrateOptions.files.join(', ')}`);
    return;
  }
  io.out(
    `Checked defaults: ${DEFAULT_CONFIG_CANDIDATES.join(', ')} (use --file to target specific files)`,
  );
}

function printMigrationSummary(io: MigrateCliIo, stats: MigrationStats, dryRun: boolean) {
  io.out('');
  io.out(
    `Summary: scanned=${stats.scannedFiles}, updated=${stats.updatedFiles}, missing=${stats.missingFiles}, env_rewrites=${stats.envReplacements}, label_rewrites=${stats.labelReplacements}`,
  );
  if (stats.reportedItems > 0 || stats.convertedItems > 0) {
    const noteHint = stats.reportedItems > 0 ? ' (see NOTE lines above)' : '';
    io.out(
      `Watchtower report: converted=${stats.convertedItems}, manual=${stats.manualItems}${noteHint}`,
    );
  }
  if (dryRun) {
    io.out('Dry-run mode: no files were modified.');
  }
}

export function runConfigMigrateCommandIfRequested(
  argv: string[],
  options: RunMigrateCliOptions = {},
): number | null {
  if (!isConfigMigrateCommand(argv)) {
    return null;
  }

  const io = resolveCliIo(options.io);
  const cwd = options.cwd || process.cwd();

  const parsed = parseOptions(argv.slice(2));
  if (parsed.kind === 'error') {
    io.err(`Error: ${parsed.error}`);
    printHelp(io);
    return 1;
  }
  const migrateOptions = parsed.options;
  if (migrateOptions.help) {
    printHelp(io);
    return 0;
  }

  const configuredFiles = getConfiguredFiles(migrateOptions);
  const resolvedCandidates = resolveCandidateFiles(cwd, configuredFiles);
  if (resolvedCandidates.kind === 'error') {
    io.err(`Error: ${resolvedCandidates.error}`);
    return 1;
  }

  const processResult = processCandidates(resolvedCandidates.files, migrateOptions, io);
  if (processResult.kind === 'error') {
    return 1;
  }

  if (processResult.stats.scannedFiles === 0) {
    printNoFilesScannedMessage(io, migrateOptions);
    return 0;
  }

  printMigrationSummary(io, processResult.stats, migrateOptions.dryRun);
  return 0;
}

function mergeSourceStarts(mergeValue: Node, doc: ReturnType<typeof parseAllDocuments>[number]) {
  const sources = isSeq(mergeValue) ? mergeValue.items : [mergeValue];
  const starts: number[] = [];
  for (const source of sources) {
    const target = isAlias(source) ? source.resolve(doc) : source;
    if (isMap(target)) starts.push((target.range as [number, number, number])[0]);
  }
  return starts;
}

function checkSequenceLabels(items: unknown[], doc: ReturnType<typeof parseAllDocuments>[number]) {
  const seen = new Set<string>();
  for (const item of items) {
    const entry = isAlias(item) ? item.resolve(doc) : item;
    if (isScalar(entry) && typeof entry.value === 'string') {
      checkScopedLabel(seen, entry.value.split('=', 1)[0]);
    }
  }
}

function checkTriggerDocuments(docs: ReturnType<typeof parseAllDocuments>) {
  for (const doc of docs) {
    visit(doc, {
      Map(_key, map) {
        const seen = new Set<string>();
        for (const { key } of map.items) {
          if (isScalar(key)) checkScopedLabel(seen, key.value);
        }
      },
      Pair(_key, pair) {
        if (
          !isScalar(pair.key) ||
          (pair.key.value !== 'labels' && pair.key.value !== 'environment') ||
          !isSeq(pair.value)
        )
          return;
        checkSequenceLabels(pair.value.items, doc);
      },
    });
  }
}
