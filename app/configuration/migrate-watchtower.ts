import { isScalar, parseAllDocuments, visit, type YAMLMap, type YAMLSeq } from 'yaml';

/**
 * Watchtower to drydock config migration.
 *
 * Only labels with a true drydock equal are rewritten. Everything else is left
 * byte-for-byte and reported as a plain sentence so the user knows what still
 * needs manual work. `WATCHTOWER_*` environment variables belong to the
 * watchtower service drydock replaces, so they are reported, never rewritten.
 */

const GUIDE = '/docs/guides/migrating-from-watchtower';
const HOOKS_DOCS = '/docs/configuration/hooks';

export interface WatchtowerMigrationResult {
  content: string;
  envReplacements: number;
  labelReplacements: number;
  notes: string[];
  /** Notes that need manual work (as opposed to advisory notes on converted labels). */
  manualItems: number;
  convertedItems: number;
}

const LABEL_OR_ENV_PATTERN =
  /(?<![A-Za-z0-9_.-])(?:com\.centurylinklabs\.watchtower\.([A-Za-z0-9_.-]*[A-Za-z0-9_])|(WATCHTOWER_[A-Z0-9_]*[A-Z0-9]))(?![A-Za-z0-9_])/g;

const INLINE_VALUE_PATTERN =
  /^(["']?[ \t]*[=:][ \t]*)(?:(["'])([^"'\r\n]*)|([^\s"',]+(?:[ \t]*,[ \t]*[^\s"',]+)*))/;

const dependencyKey = 'com.centurylinklabs.watchtower.depends-on';

function recordFlowSeq(seq: YAMLSeq, content: string, ends: Map<number, number>) {
  if (!seq.flow) {
    return;
  }
  for (const item of seq.items) {
    if (!isScalar(item) || !item.range) {
      continue;
    }
    const [start, end] = item.range;
    const source = content.slice(start, end);
    if (source.startsWith(`${dependencyKey}=`)) {
      ends.set(start + dependencyKey.length, end);
    }
  }
}

function recordFlowMap(map: YAMLMap, content: string, ends: Map<number, number>) {
  if (!map.flow) {
    return;
  }
  for (const { key, value } of map.items) {
    if (!isScalar(key) || key.value !== dependencyKey || !key.range) continue;
    const offset = content.slice(key.range[0], key.range[1]).indexOf(dependencyKey);
    if (offset < 0) continue;
    const end = key.range[0] + offset + dependencyKey.length;
    ends.set(end, isScalar(value) && value.range ? value.range[1] : end);
  }
}

function findFlowDependencyValueEnds(content: string): Map<number, number> {
  const ends = new Map<number, number>();
  for (const doc of parseAllDocuments(content, { uniqueKeys: false })) {
    visit(doc, {
      Seq(_key, seq) {
        recordFlowSeq(seq, content, ends);
      },
      Map(_key, map) {
        recordFlowMap(map, content, ends);
      },
    });
  }
  return ends;
}

function normalizeDependsOnValue(rawValue: string): string {
  return rawValue.replace(
    /^(\s*)(.*?)(\s*)$/s,
    (_whole, leading: string, body: string, trailing: string) =>
      `${leading}${body
        .split(',')
        .map((name) => name.trim().replace(/^\/+/, ''))
        .join(',')}${trailing}`,
  );
}

function labelNote(key: string): { note: string; manual: boolean } {
  if (key === 'depends-on') {
    return {
      manual: false,
      note: 'com.centurylinklabs.watchtower.depends-on was converted to dd.depends_on. Watchtower restarted dependents. Drydock orders updates by dependency inside a batch and updates dependents by default. To restart a dependent instead, set dd.depends_on.action=restart on that dependent, the container that carries dd.depends_on. It is restarted when it is updated together with its dependency in a bulk or dependency-group update, not on every automatic update of the dependency.',
    };
  }
  if (key === 'monitor-only') {
    return {
      manual: true,
      note: `com.centurylinklabs.watchtower.monitor-only has no single drydock label, so it was left as is. To keep a container watch-only, leave it out of dd.action.auto and dd.action.include when the action runs with AUTO=onauto or oninclude, or set dd.action.exclude=<your action>. See ${GUIDE}.`,
    };
  }
  if (key === 'scope') {
    return {
      manual: true,
      note: `com.centurylinklabs.watchtower.scope has no equal because drydock has no instance scopes. Turn off watch-by-default and label containers with dd.watch=true, or run a dedicated watcher. See ${GUIDE}.`,
    };
  }
  if (key.startsWith('lifecycle') || /(^|[.-])timeout$/.test(key)) {
    return {
      manual: true,
      note: `com.centurylinklabs.watchtower.${key} has no equal. Watchtower ran lifecycle commands inside the target container, while dd.hook.pre and dd.hook.post run inside the drydock container, are off unless DD_HOOKS_ENABLED=true, and are checked against a command allowlist. See ${HOOKS_DOCS}.`,
    };
  }
  return {
    manual: true,
    note: `com.centurylinklabs.watchtower.${key} has no drydock equal and was left as is. See ${GUIDE}.`,
  };
}

function envNote(name: string): string {
  return `${name} has no drydock rewrite because it configures the watchtower service that drydock replaces. See ${GUIDE} for the matching DD_WATCHER_*, DD_ACTION_* and DD_NOTIFICATION_* settings.`;
}

export function migrateWatchtowerConfigContent(content: string): WatchtowerMigrationResult {
  const notes: string[] = [];
  const seen = new Set<string>();
  let manualItems = 0;
  let labelReplacements = 0;
  let output = '';
  let cursor = 0;
  let flowDependencyValueEnds: Map<number, number> | undefined;

  const addNote = (id: string, note: string, manual: boolean) => {
    if (seen.has(id)) {
      return;
    }
    seen.add(id);
    notes.push(note);
    if (manual) {
      manualItems += 1;
    }
  };

  for (const match of content.matchAll(LABEL_OR_ENV_PATTERN)) {
    const start = match.index;
    const end = start + match[0].length;
    const labelKey = match[1];
    const envName = match[2];

    if (envName) {
      addNote(envName, envNote(envName), true);
      continue;
    }

    if (labelKey === 'enable') {
      output += `${content.slice(cursor, start)}dd.watch`;
      cursor = end;
      labelReplacements += 1;
      continue;
    }

    if (labelKey === 'depends-on') {
      output += `${content.slice(cursor, start)}dd.depends_on`;
      cursor = end;
      labelReplacements += 1;
      flowDependencyValueEnds ??= findFlowDependencyValueEnds(content);
      const valueMatch = INLINE_VALUE_PATTERN.exec(
        content.slice(end, flowDependencyValueEnds.get(end)),
      );
      if (valueMatch) {
        const [whole, separator, quote = '', quotedValue, bareValue] = valueMatch;
        output += `${separator}${quote}${normalizeDependsOnValue(quotedValue ?? bareValue)}`;
        cursor = end + whole.length;
      }
      const { note } = labelNote(labelKey);
      addNote(`label:${labelKey}`, note, false);
      continue;
    }

    const { note, manual } = labelNote(labelKey);
    addNote(`label:${labelKey}`, note, manual);
  }

  output += content.slice(cursor);

  return {
    content: output,
    envReplacements: 0,
    labelReplacements,
    notes,
    manualItems,
    convertedItems: labelReplacements,
  };
}
