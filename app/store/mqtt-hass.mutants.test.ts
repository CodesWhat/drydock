import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { createMigratedMemoryDatabase } from '../test/sqlite-db.js';
import type { Database } from './db/driver.js';
import { readStoreMetadata } from './db/import.js';
import * as mqttHass from './mqtt-hass.js';

const ROUTE = {
  brokerUrl: 'mqtt://broker-a:1883',
  baseTopic: 'dd',
  discoveryPrefix: 'homeassistant',
  agentTopicSegment: false,
};

describe('MQTT Hass store mutants', () => {
  let db: Database;

  beforeEach(() => {
    db = createMigratedMemoryDatabase();
    mqttHass.createCollections(db);
  });

  afterEach(() => {
    vi.useRealTimers();
    db.close();
  });

  test('the marker key prefix is the stable store_metadata key', () => {
    expect(mqttHass.HASS_IDENTITY_TOPIC_CLEANUP_MARKER_KEY).toBe(
      'mqtt-hass-identity-topic-cleanup',
    );
  });

  test('route keys are pinned sha256 prefixes of the NUL-joined route fields', () => {
    expect(mqttHass.getHassIdentityTopicCleanupRouteKey(ROUTE)).toBe('41700d9aaf34cad5');
    expect(
      mqttHass.getHassIdentityTopicCleanupRouteKey({ ...ROUTE, agentTopicSegment: true }),
    ).toBe('4b2909584521eb59');
    expect(mqttHass.getHassIdentityTopicCleanupRouteKey({ ...ROUTE, brokerUrl: undefined })).toBe(
      '51eaf77863e59dc4',
    );
  });

  test('a missing broker url routes the same as an empty one', () => {
    expect(mqttHass.getHassIdentityTopicCleanupRouteKey({ ...ROUTE, brokerUrl: '' })).toBe(
      mqttHass.getHassIdentityTopicCleanupRouteKey({ ...ROUTE, brokerUrl: undefined }),
    );
  });

  test('fields that would collide under naive concatenation get different keys', () => {
    const first = mqttHass.getHassIdentityTopicCleanupRouteKey({
      brokerUrl: 'b',
      baseTopic: 'a',
      discoveryPrefix: 'b:1',
      agentTopicSegment: false,
    });
    const second = mqttHass.getHassIdentityTopicCleanupRouteKey({
      brokerUrl: 'b',
      baseTopic: 'a:b',
      discoveryPrefix: '1',
      agentTopicSegment: false,
    });
    const third = mqttHass.getHassIdentityTopicCleanupRouteKey({
      brokerUrl: 'ba',
      baseTopic: 'b:1',
      discoveryPrefix: '',
      agentTopicSegment: false,
    });
    expect(new Set([first, second, third]).size).toBe(3);
  });

  test('the key is 16 lowercase hex characters', () => {
    expect(mqttHass.getHassIdentityTopicCleanupRouteKey(ROUTE)).toMatch(/^[0-9a-f]{16}$/);
  });

  test('the completion marker is stored under the prefixed route key with a timestamp', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-03-04T05:06:07.000Z'));
    const routeKey = mqttHass.getHassIdentityTopicCleanupRouteKey(ROUTE);
    mqttHass.markHassIdentityTopicCleanupComplete(routeKey);
    expect(readStoreMetadata(db, 'mqtt-hass-identity-topic-cleanup:41700d9aaf34cad5')).toBe(
      '2026-03-04T05:06:07.000Z',
    );
    expect(mqttHass.hasRunHassIdentityTopicCleanup(routeKey)).toBe(true);
    expect(mqttHass.hasRunHassIdentityTopicCleanup('0000000000000000')).toBe(false);
  });
});
