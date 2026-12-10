import {
  agentRestrictionProblems,
  buildRoutingEntry,
  declaredRoutingEntries,
  fieldKind,
  isEntryPermittedByDeclared,
  MAX_LIST_ENTRIES,
  normalizeRoutingEntry,
  permittedThresholds,
  ROUTING_THRESHOLDS,
  splitRoutingEntry,
  triggerCategoryOf,
  validateNameListDraft,
  validateRoutingDraft,
} from '@/composables/labelOverrideLists';

const codes = (problems: { code: string }[]) => problems.map((p) => p.code);

describe('labelOverrideLists mutants', () => {
  describe('entry helpers', () => {
    it('splits on the first colon pair only and defaults the threshold to empty', () => {
      expect(splitRoutingEntry('a')).toEqual({ reference: 'a', threshold: '' });
      expect(splitRoutingEntry('a:major')).toEqual({ reference: 'a', threshold: 'major' });
      expect(splitRoutingEntry('a:major:extra')).toEqual({ reference: 'a', threshold: 'major' });
    });

    it('builds entries without a dangling colon', () => {
      expect(buildRoutingEntry('a', '')).toBe('a');
      expect(buildRoutingEntry('a', 'minor')).toBe('a:minor');
    });

    it('normalizes to lowercase id and threshold with all as the default', () => {
      expect(normalizeRoutingEntry('Docker.Policy')).toBe('docker.policy:all');
      expect(normalizeRoutingEntry('A:')).toBe('a:all');
      expect(normalizeRoutingEntry('A:MAJOR')).toBe('a:major');
    });

    it('keeps declared list parsing strict', () => {
      expect(declaredRoutingEntries(['a', 3, 'b', null] as never)).toEqual(['a', 'b']);
      expect(declaredRoutingEntries('a' as never)).toEqual([]);
      expect(declaredRoutingEntries(undefined)).toEqual([]);
    });

    it('maps fields to kinds and trigger categories', () => {
      expect(fieldKind('displayName')).toBe('text');
      expect(fieldKind('dependsOn')).toBe('name-list');
      expect(fieldKind('actionTriggerAuto')).toBe('trigger-list');
      expect(triggerCategoryOf('notificationTriggerExclude')).toBe('notification');
      expect(triggerCategoryOf('actionTriggerInclude')).toBe('action');
      expect(triggerCategoryOf('displayName')).toBeNull();
    });

    it('returns a fresh copy of the thresholds for an unrestricted reference', () => {
      const all = permittedThresholds('a', []);
      expect(all).toEqual([]);
      const open = permittedThresholds('a', ['a']);
      expect(open).toEqual([...ROUTING_THRESHOLDS]);
      expect(open).not.toBe(ROUTING_THRESHOLDS);
      expect(permittedThresholds('a', ['a:major'])).toEqual(['major']);
      expect(permittedThresholds('b', ['a'])).toEqual([]);
    });
  });

  describe('validateNameListDraft', () => {
    const names = (count: number) => Array.from({ length: count }, (_, i) => `name${i}`);

    it('accepts exactly the maximum and rejects one more', () => {
      expect(validateNameListDraft(names(MAX_LIST_ENTRIES), [])).toEqual([]);
      expect(validateNameListDraft(names(MAX_LIST_ENTRIES + 1), [])).toEqual([
        { code: 'too-many-entries', entries: [] },
      ]);
    });

    it('reports each problem with its offending entries', () => {
      expect(validateNameListDraft(['-bad', 'ok', 'ok', 'self'], ['self'])).toEqual([
        { code: 'invalid-name', entries: ['-bad'] },
        { code: 'duplicate-entry', entries: ['ok'] },
        { code: 'depends-on-self', entries: ['self'] },
      ]);
      expect(validateNameListDraft(['ok'], ['other'])).toEqual([]);
    });
  });

  describe('validateRoutingDraft', () => {
    const refs = (count: number) => Array.from({ length: count }, (_, i) => `t${i}`);

    it('accepts exactly the maximum and rejects one more', () => {
      expect(validateRoutingDraft(refs(MAX_LIST_ENTRIES), 'action', null)).toEqual([]);
      expect(validateRoutingDraft(refs(MAX_LIST_ENTRIES + 1), 'action', null)).toEqual([
        { code: 'too-many-entries', entries: [] },
      ]);
    });

    it('accepts a bare reference and a reference with a valid threshold in any case', () => {
      expect(validateRoutingDraft(['a'], 'action', null)).toEqual([]);
      expect(validateRoutingDraft(['a:MAJOR', 'b:minor-only'], 'action', null)).toEqual([]);
      expect(validateRoutingDraft(['a.b.c'], 'action', null)).toEqual([]);
    });

    it('flags malformed references and extra colon parts as invalid-reference only', () => {
      expect(validateRoutingDraft(['a b', 'a:major:x', '-a', 'a.b.c.d'], 'action', null)).toEqual([
        { code: 'invalid-reference', entries: ['a b', 'a:major:x', '-a', 'a.b.c.d'] },
      ]);
    });

    it('flags unsupported thresholds, including an empty one, but not on bad references', () => {
      expect(validateRoutingDraft(['a:bogus', 'b:', 'c d:bogus'], 'action', null)).toEqual([
        { code: 'invalid-reference', entries: ['c d:bogus'] },
        { code: 'invalid-threshold', entries: ['a:bogus', 'b:'] },
      ]);
    });

    it('treats a missing threshold and an explicit all as the same entry', () => {
      expect(validateRoutingDraft(['A', 'a:ALL', 'b', 'b:major'], 'action', null)).toEqual([
        { code: 'duplicate-entry', entries: ['a:ALL'] },
      ]);
    });

    describe('known triggers', () => {
      const known = {
        action: ['docker.update', 'dockercompose.web.main'],
        notification: ['slack.team', 'smtp.mail'],
      };

      it('matches by full id, bare name or provider.name, case-insensitively', () => {
        const problems = validateRoutingDraft(
          [
            'docker.update',
            'UPDATE',
            'Docker.Update',
            'web.main',
            'main',
            'dockercompose.web.main',
          ],
          'action',
          known,
        );
        expect(codes(problems)).not.toContain('unknown-trigger-reference');
        expect(codes(problems)).not.toContain('wrong-trigger-category');
      });

      it('does not match a partial dotted suffix on a longer id or a missing segment', () => {
        const problems = validateRoutingDraft(
          ['dockercompose.web', 'compose.main'],
          'action',
          known,
        );
        expect(problems).toEqual([
          { code: 'unknown-trigger-reference', entries: ['dockercompose.web', 'compose.main'] },
        ]);
      });

      it('does not let a single-segment id match an undefined-prefixed reference', () => {
        expect(
          validateRoutingDraft(['undefined.solo'], 'action', {
            action: ['solo'],
            notification: [],
          }),
        ).toEqual([{ code: 'unknown-trigger-reference', entries: ['undefined.solo'] }]);
        expect(
          validateRoutingDraft(['solo'], 'action', { action: ['solo'], notification: [] }),
        ).toEqual([]);
      });

      it('separates unknown from wrong-category references in both directions', () => {
        expect(
          validateRoutingDraft(['slack.team', 'nope', 'docker.update'], 'action', known),
        ).toEqual([
          { code: 'unknown-trigger-reference', entries: ['nope'] },
          { code: 'wrong-trigger-category', entries: ['slack.team'] },
        ]);
        expect(
          validateRoutingDraft(['docker.update', 'nope', 'smtp.mail'], 'notification', known),
        ).toEqual([
          { code: 'unknown-trigger-reference', entries: ['nope'] },
          { code: 'wrong-trigger-category', entries: ['docker.update'] },
        ]);
      });

      it('skips the known check for malformed references and when the list is unavailable', () => {
        expect(validateRoutingDraft(['bad ref'], 'action', known)).toEqual([
          { code: 'invalid-reference', entries: ['bad ref'] },
        ]);
        expect(validateRoutingDraft(['nope'], 'action', null)).toEqual([]);
      });
    });
  });

  describe('declared-list permission', () => {
    it('trims and lowercases declared entries and falls back to all for odd thresholds', () => {
      expect(isEntryPermittedByDeclared('foo:major', [' FOO : Major '])).toBe(true);
      expect(isEntryPermittedByDeclared('foo:minor', [' FOO : Major '])).toBe(false);
      expect(isEntryPermittedByDeclared('foo', [' FOO : Major '])).toBe(false);
      expect(isEntryPermittedByDeclared('foo:minor', ['foo:bogus'])).toBe(true);
      expect(isEntryPermittedByDeclared('foo:MINOR', ['foo:'])).toBe(true);
      expect(isEntryPermittedByDeclared('foo:all', ['foo:major'])).toBe(false);
    });

    it('requires the declared reference to be the same id, not just an overlapping one', () => {
      expect(isEntryPermittedByDeclared('a.x', ['x'])).toBe(false);
      expect(isEntryPermittedByDeclared('x', ['a.x'])).toBe(false);
      expect(isEntryPermittedByDeclared('a.x', ['a.x'])).toBe(true);
      expect(isEntryPermittedByDeclared('A.X', ['a.x'])).toBe(true);
      expect(isEntryPermittedByDeclared('x', [])).toBe(false);
    });

    it('lets the first overlapping declared entry decide', () => {
      expect(isEntryPermittedByDeclared('a.x', ['x:major', 'a.x'])).toBe(false);
      expect(isEntryPermittedByDeclared('x', ['a.x:major', 'x'])).toBe(false);
      expect(isEntryPermittedByDeclared('b.x', ['a.x:major', 'b.x'])).toBe(true);
      expect(isEntryPermittedByDeclared('x.b', ['x.a:major', 'x.b'])).toBe(true);
      expect(permittedThresholds('b.x', ['a.x:major', 'b.x'])).toEqual([...ROUTING_THRESHOLDS]);
    });

    it('matches suffixes on whole segments only', () => {
      expect(permittedThresholds('xx', ['x'])).toEqual([]);
      expect(permittedThresholds('a.b.c', ['b.c:minor'])).toEqual([]);
      expect(permittedThresholds('b.c', ['a.b.c:minor'])).toEqual([]);
    });
  });

  describe('agentRestrictionProblems', () => {
    it('requires an exclude to start with the declared entries in order', () => {
      expect(
        agentRestrictionProblems('actionTriggerExclude', ['a:major', 'b', 'c'], ['a:major', 'b']),
      ).toEqual([]);
      expect(
        agentRestrictionProblems('actionTriggerExclude', ['a:major'], ['a:major', 'b']),
      ).toEqual([{ code: 'agent-enforced-widening', entries: ['b:all'] }]);
      expect(
        agentRestrictionProblems('actionTriggerExclude', ['b', 'a:major'], ['a:major', 'b']),
      ).toEqual([{ code: 'agent-enforced-widening', entries: ['a:major', 'b:all'] }]);
      expect(agentRestrictionProblems('actionTriggerExclude', [], [])).toEqual([]);
      expect(agentRestrictionProblems('actionTriggerExclude', ['z'], [])).toEqual([]);
    });

    it('reports only the missing declared entries when others are merely misplaced', () => {
      expect(
        agentRestrictionProblems('actionTriggerExclude', ['x', 'a:major'], ['a:major', 'b']),
      ).toEqual([{ code: 'agent-enforced-widening', entries: ['b:all'] }]);
    });

    it('compares excludes by normalized key', () => {
      expect(
        agentRestrictionProblems(
          'actionTriggerExclude',
          ['A:ALL', 'b:Major'],
          ['a', ' b : major '],
        ),
      ).toEqual([]);
      expect(agentRestrictionProblems('actionTriggerExclude', ['a:minor'], ['a:major'])).toEqual([
        { code: 'agent-enforced-widening', entries: ['a:major'] },
      ]);
    });

    it('does not let an include be emptied while the labels declare one', () => {
      expect(agentRestrictionProblems('actionTriggerInclude', [], ['a:major', 'b'])).toEqual([
        { code: 'agent-enforced-widening', entries: ['a:major', 'b:all'] },
      ]);
      expect(agentRestrictionProblems('actionTriggerInclude', [], [])).toEqual([]);
      expect(agentRestrictionProblems('actionTriggerAuto', [], ['a'])).toEqual([]);
    });

    it('rejects include and auto entries outside the declared list', () => {
      for (const field of ['actionTriggerInclude', 'actionTriggerAuto'] as const) {
        expect(agentRestrictionProblems(field, ['a:major', 'b'], ['a'])).toEqual([
          { code: 'agent-enforced-widening', entries: ['b:all'] },
        ]);
        expect(agentRestrictionProblems(field, ['a:major'], ['a'])).toEqual([]);
        expect(agentRestrictionProblems(field, ['a:minor'], ['a:major'])).toEqual([
          { code: 'agent-enforced-widening', entries: ['a:minor'] },
        ]);
        expect(agentRestrictionProblems(field, ['a'], [])).toEqual([
          { code: 'agent-enforced-widening', entries: ['a:all'] },
        ]);
      }
    });

    it('leaves other fields unrestricted', () => {
      expect(agentRestrictionProblems('notificationTriggerInclude', ['zzz'], ['a'])).toEqual([]);
      expect(agentRestrictionProblems('displayName', ['zzz'], ['a'])).toEqual([]);
    });
  });
});
