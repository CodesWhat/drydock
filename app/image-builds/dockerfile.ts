/**
 * A small Dockerfile reader, enough to say which lines a build step came from and
 * which external images the classic builder used. BuildKit's own parser is the
 * authority on what a build does; nothing here changes what is built.
 */
import type { LineRange } from './types.js';

export interface Instruction {
  keyword: string;
  /** Arguments with continuations joined and runs of whitespace collapsed. */
  args: string;
  lines: LineRange;
}

const DIRECTIVE = /^#\s*([a-z]+)\s*=\s*(\S+)\s*$/i;
const HEREDOC = /<<-?\s*(["']?)([A-Za-z_][A-Za-z0-9_]*)\1/g;

function findEscape(lines: string[]): string {
  for (const line of lines) {
    const directive = DIRECTIVE.exec(line.trim());
    if (!directive) {
      break;
    }
    if (directive[1].toLowerCase() === 'escape' && directive[2] === '`') {
      return '`';
    }
  }
  return '\\';
}

function collapse(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

export function parseDockerfile(text: string): Instruction[] {
  const lines = text.split(/\r?\n/);
  const escapeChar = findEscape(lines);
  const instructions: Instruction[] = [];
  let index = 0;
  while (index < lines.length) {
    let line = lines[index].trim();
    if (line === '' || line.startsWith('#')) {
      index += 1;
      continue;
    }
    const start = index + 1;
    let joined = '';
    while (line.endsWith(escapeChar) && index + 1 < lines.length) {
      joined += line.slice(0, -1);
      index += 1;
      // Comment lines inside a continued instruction are dropped.
      while (index + 1 < lines.length && lines[index].trim().startsWith('#')) {
        index += 1;
      }
      line = lines[index].trimEnd();
    }
    joined += line;
    index += 1;
    const [, keyword, args] = /^\s*(\S+)\s*([\s\S]*)$/.exec(joined) as RegExpExecArray;
    index = skipHeredocs(lines, index, keyword, args);
    instructions.push({
      keyword: keyword.toUpperCase(),
      args: collapse(args),
      lines: { start, end: Math.min(index, lines.length) },
    });
  }
  return instructions;
}

const STEP_NAME = /^(?:\[[^\]]*\]\s+|Step \d+\/\d+ : )?([A-Za-z]+)(?:\s+([\s\S]*))?$/;

/** The lines a step came from, when exactly one instruction reads like it. */
export function findStepLines(
  instructions: readonly Instruction[],
  stepName: string,
): LineRange | null {
  const step = STEP_NAME.exec(stepName);
  if (!step) {
    return null;
  }
  const keyword = step[1].toUpperCase();
  const args = collapse(step[2] ?? '');
  const matches = instructions.filter(
    (instruction) => instruction.keyword === keyword && instruction.args === args,
  );
  return matches.length === 1 ? matches[0].lines : null;
}

const VARIABLE = /\$(?:\{([A-Za-z_][A-Za-z0-9_]*)(?::?-([^}]*))?\}|([A-Za-z_][A-Za-z0-9_]*))/g;

function expand(value: string, variables: ReadonlyMap<string, string>): string | undefined {
  let unresolved = false;
  const expanded = value.replace(VARIABLE, (_match, braced, fallback, bare) => {
    const found = variables.get(braced ?? bare) ?? fallback;
    unresolved ||= found === undefined;
    return found ?? '';
  });
  return unresolved ? undefined : expanded;
}

function words(args: string): { flags: string[]; rest: string[] } {
  const parts = args.split(' ').filter((part) => part !== '');
  const firstValue = parts.findIndex((part) => !part.startsWith('--'));
  const split = firstValue === -1 ? parts.length : firstValue;
  return { flags: parts.slice(0, split), rest: parts.slice(split) };
}

/**
 * Every image a `FROM` or `COPY --from` names that is neither `scratch` nor an
 * earlier stage. One whose variables cannot be resolved is left out.
 */
export function findExternalImages(
  instructions: readonly Instruction[],
  buildArgs: Readonly<Record<string, string>> = {},
): string[] {
  const variables = new Map<string, string>();
  const stages = new Set<string>();
  const images = new Set<string>();
  const add = (image: string | undefined) => {
    if (image && image !== 'scratch' && !stages.has(image.toLowerCase())) {
      images.add(image);
    }
  };
  let beforeFirstStage = true;
  for (const { keyword, args } of instructions) {
    if (keyword === 'ARG' && beforeFirstStage) {
      readArgument(args, variables, buildArgs);
    } else if (keyword === 'FROM') {
      beforeFirstStage = false;
      const [image = '', as, alias] = words(args).rest;
      add(expand(image, variables));
      if (as?.toUpperCase() === 'AS' && alias) {
        stages.add(alias.toLowerCase());
      }
    } else if (keyword === 'COPY') {
      const from = words(args).flags.find((flag) => flag.startsWith('--from='));
      const source = from && expand(from.slice('--from='.length), variables);
      if (source && !/^\d+$/.test(source)) {
        add(source);
      }
    }
  }
  return [...images];
}

function skipHeredocs(lines: string[], start: number, keyword: string, args: string) {
  let index = start;
  if (/^(RUN|COPY|ADD)$/i.test(keyword)) {
    for (const heredoc of args.matchAll(HEREDOC)) {
      while (index < lines.length && lines[index].trim() !== heredoc[2]) {
        index += 1;
      }
      index += 1;
    }
  }
  return index;
}

function readArgument(
  args: string,
  variables: Map<string, string>,
  buildArgs: Readonly<Record<string, string>>,
) {
  const [name, ...value] = args.split('=');
  const declared = value.length === 0 ? undefined : value.join('=').replace(/^(["'])(.*)\1$/, '$2');
  const resolved = Object.hasOwn(buildArgs, name) ? buildArgs[name] : declared;
  if (resolved !== undefined) {
    variables.set(name, resolved);
  }
}
