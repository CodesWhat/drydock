import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const configurationMock = vi.hoisted(() => ({
  getStoreConfiguration: vi.fn((): { path?: string } | undefined => undefined),
}));
vi.mock('../configuration/index.js', () => configurationMock);

import {
  AUDIENCE_PIN_FILE,
  AudienceMismatchError,
  AudiencePinStore,
  parsePortwingInfo,
} from './portwing-audience.js';

const AGENT_ID = '0123456789abcdef0123456789abcdef';

describe('portwing-audience mutants', () => {
  test('the pin file name is stable on disk', () => {
    expect(AUDIENCE_PIN_FILE).toBe('portwing-audience-pins.json');
  });

  describe('parsePortwingInfo', () => {
    test('omits the agentId key entirely when the agent reported none', () => {
      const info = parsePortwingInfo({ v3: false });
      expect(info).toStrictEqual({ v3: false });
      expect(Object.keys(info)).toStrictEqual(['v3']);
      expect('agentId' in info).toBe(false);
    });

    test('omits the agentId key when the reported agent ID is not a string', () => {
      expect(parsePortwingInfo({ agentId: 7, v3: true })).toStrictEqual({ v3: false });
    });

    test('keeps an unusable string agent ID but never offers v3 for it', () => {
      expect(parsePortwingInfo({ agentId: 'Not Valid', v3: true })).toStrictEqual({
        agentId: 'Not Valid',
        v3: false,
      });
    });

    test('only an explicit boolean true enables v3', () => {
      expect(parsePortwingInfo({ agentId: AGENT_ID, v3: 'true' }).v3).toBe(false);
      expect(parsePortwingInfo({ agentId: AGENT_ID, v3: 1 }).v3).toBe(false);
    });

    test('drops the reason once v3 is usable', () => {
      expect(
        parsePortwingInfo({ agentId: AGENT_ID, v3: true, v3Reason: 'agent-id-not-persistent' }),
      ).toStrictEqual({ agentId: AGENT_ID, v3: true });
    });
  });

  describe('AudienceMismatchError', () => {
    test('spells out the pinned and reported IDs and the exact recovery steps', () => {
      expect(new AudienceMismatchError('edge', AGENT_ID, 'other-id').message).toBe(
        `Agent edge no longer matches its pinned Portwing agent ID ${AGENT_ID} (it reported other-id). ` +
          'Drydock stopped signing requests to it. If the agent was replaced on purpose, ' +
          'clear its pin from the Agents view (or DELETE /api/v1/agents/edge/audience-pin), ' +
          'or remove "edge" from portwing-audience-pins.json in the store directory and restart Drydock.',
      );
    });

    test('leaves out the reported clause when nothing was reported', () => {
      expect(new AudienceMismatchError('edge', AGENT_ID, undefined).message).toBe(
        `Agent edge no longer matches its pinned Portwing agent ID ${AGENT_ID}. ` +
          'Drydock stopped signing requests to it. If the agent was replaced on purpose, ' +
          'clear its pin from the Agents view (or DELETE /api/v1/agents/edge/audience-pin), ' +
          'or remove "edge" from portwing-audience-pins.json in the store directory and restart Drydock.',
      );
      expect(new AudienceMismatchError('edge', AGENT_ID, '').message).not.toContain('reported');
    });
  });

  describe('AudiencePinStore file contents', () => {
    let directory: string;
    let filePath: string;

    beforeEach(() => {
      directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dd-audience-mut-'));
      filePath = path.join(directory, AUDIENCE_PIN_FILE);
    });

    afterEach(() => {
      fs.rmSync(directory, { recursive: true, force: true });
    });

    test.each([
      ['null', 'null'],
      ['a string', '"ab"'],
      ['a number', '12'],
      ['a boolean', 'true'],
    ])('a pin file holding %s yields no pins', (_label, content) => {
      fs.writeFileSync(filePath, content);
      const store = new AudiencePinStore(filePath);
      expect(store.get('0')).toBeUndefined();
      expect(store.get('edge')).toBeUndefined();
      expect(store.delete('0')).toBe(false);
    });

    test('a non-string pin value is dropped', () => {
      fs.writeFileSync(filePath, JSON.stringify({ edge: 7, lab: null, good: AGENT_ID }));
      const store = new AudiencePinStore(filePath);
      expect(store.get('edge')).toBeUndefined();
      expect(store.get('lab')).toBeUndefined();
      expect(store.get('good')).toBe(AGENT_ID);
    });

    test('writing rewrites the file as indented JSON and leaves no temporary file behind', () => {
      new AudiencePinStore(filePath).set('edge', AGENT_ID);
      expect(fs.readFileSync(filePath, 'utf8')).toBe(`{\n  "edge": "${AGENT_ID}"\n}\n`);
      expect(fs.readdirSync(directory)).toStrictEqual([AUDIENCE_PIN_FILE]);
    });

    test('a later set for the same agent replaces its pin', () => {
      const store = new AudiencePinStore(filePath);
      store.set('edge', AGENT_ID);
      store.set('edge', 'agent-b');
      expect(store.get('edge')).toBe('agent-b');
    });
  });

  describe('getAudiencePinStore store path validation', () => {
    afterEach(() => {
      vi.resetModules();
    });

    test('an empty configured store path is rejected under its configuration name', async () => {
      vi.resetModules();
      configurationMock.getStoreConfiguration.mockReturnValue({ path: '   ' });
      const fresh = await import('./portwing-audience.js');
      expect(() => fresh.getAudiencePinStore()).toThrow('DD_STORE_PATH cannot be empty');
    });

    test('a store path with a null byte is rejected under its configuration name', async () => {
      vi.resetModules();
      configurationMock.getStoreConfiguration.mockReturnValue({ path: '/store\0/x' });
      const fresh = await import('./portwing-audience.js');
      expect(() => fresh.getAudiencePinStore()).toThrow('DD_STORE_PATH contains invalid null byte');
    });
  });
});
