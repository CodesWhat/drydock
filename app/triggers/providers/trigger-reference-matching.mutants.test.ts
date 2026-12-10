import type { Container } from '../../model/container.js';
import {
  doesReferenceMatchId,
  matchesTriggerReferenceList,
  parseIncludeOrIncludeTriggerString,
} from './trigger-reference-matching.js';

function containerWithSemverDiff(semverDiff: string): Container {
  return {
    updateKind: { kind: 'tag', localValue: '1.0.0', remoteValue: '1.1.0', semverDiff },
  } as unknown as Container;
}

describe('trigger-reference-matching mutants', () => {
  describe('parseIncludeOrIncludeTriggerString', () => {
    test('a bare threshold word without a separator is a trigger id, not a threshold', () => {
      expect(parseIncludeOrIncludeTriggerString('major')).toStrictEqual({
        id: 'major',
        threshold: 'all',
      });
      expect(parseIncludeOrIncludeTriggerString('digest')).toStrictEqual({
        id: 'digest',
        threshold: 'all',
      });
    });

    test('reads the threshold after the first separator only', () => {
      expect(parseIncludeOrIncludeTriggerString('a:major')).toStrictEqual({
        id: 'a',
        threshold: 'major',
      });
      expect(parseIncludeOrIncludeTriggerString(':minor')).toStrictEqual({
        id: '',
        threshold: 'minor',
      });
    });

    test('a second separator leaves the threshold at all', () => {
      expect(parseIncludeOrIncludeTriggerString('a:major:minor')).toStrictEqual({
        id: 'a',
        threshold: 'all',
      });
      expect(parseIncludeOrIncludeTriggerString('a::major')).toStrictEqual({
        id: 'a',
        threshold: 'all',
      });
      expect(parseIncludeOrIncludeTriggerString('a:major:')).toStrictEqual({
        id: 'a',
        threshold: 'all',
      });
    });

    test('trims the id and the threshold and lowercases the threshold', () => {
      expect(parseIncludeOrIncludeTriggerString('  a  ')).toStrictEqual({
        id: 'a',
        threshold: 'all',
      });
      expect(parseIncludeOrIncludeTriggerString('  a  :  MAJOR  ')).toStrictEqual({
        id: 'a',
        threshold: 'major',
      });
      expect(parseIncludeOrIncludeTriggerString('a:Minor-No-Digest')).toStrictEqual({
        id: 'a',
        threshold: 'minor-no-digest',
      });
    });

    test('an unsupported or empty threshold falls back to all', () => {
      expect(parseIncludeOrIncludeTriggerString('a:bogus')).toStrictEqual({
        id: 'a',
        threshold: 'all',
      });
      expect(parseIncludeOrIncludeTriggerString('a:')).toStrictEqual({ id: 'a', threshold: 'all' });
    });
  });

  describe('doesReferenceMatchId', () => {
    test('an empty trigger-name segment never matches an empty reference', () => {
      expect(doesReferenceMatchId('', 'docker.')).toBe(false);
      expect(doesReferenceMatchId('docker', 'docker.')).toBe(false);
    });

    test('a full multi-segment id matches itself even when no tail form does', () => {
      expect(doesReferenceMatchId('agent.docker.update', 'agent.docker.update')).toBe(true);
      expect(doesReferenceMatchId('AGENT.Docker.Update', 'agent.docker.update')).toBe(true);
      expect(doesReferenceMatchId('x.agent.docker.update', 'agent.docker.update')).toBe(false);
    });

    test('a single-segment id has no provider to match against', () => {
      expect(doesReferenceMatchId('undefined.update', 'update')).toBe(false);
      expect(doesReferenceMatchId('update', 'update')).toBe(true);
    });

    test('matches the provider.name tail of a longer id, case-insensitively', () => {
      expect(doesReferenceMatchId('Docker.Update', 'agent.docker.update')).toBe(true);
      expect(doesReferenceMatchId('agent.update', 'agent.docker.update')).toBe(false);
      expect(doesReferenceMatchId('UPDATE', 'agent.docker.update')).toBe(true);
    });
  });

  describe('matchesTriggerReferenceList', () => {
    test('matches the id case-insensitively and applies the threshold of the matched reference', () => {
      const major = containerWithSemverDiff('major');
      expect(matchesTriggerReferenceList('Docker.Update', 'update:patch', major)).toBe(false);
      expect(matchesTriggerReferenceList('Docker.Update', 'UPDATE:MAJOR', major)).toBe(true);
      expect(matchesTriggerReferenceList('docker.update', 'update:minor', major)).toBe(false);
      expect(matchesTriggerReferenceList('docker.update', 'other, update:minor-only', major)).toBe(
        false,
      );
      expect(matchesTriggerReferenceList('docker.update', 'other, update:major-only', major)).toBe(
        true,
      );
    });

    test('uses the first matching reference only', () => {
      const major = containerWithSemverDiff('major');
      expect(matchesTriggerReferenceList('docker.update', 'update:patch,update:all', major)).toBe(
        false,
      );
    });

    test('empty or missing lists never match', () => {
      const major = containerWithSemverDiff('major');
      expect(matchesTriggerReferenceList('docker.update', undefined, major)).toBe(false);
      expect(matchesTriggerReferenceList('docker.update', '', major)).toBe(false);
    });
  });
});
