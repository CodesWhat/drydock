import {
  getAvailabilityTopic,
  getContainerStateTopic,
  HASS_AVAILABILITY_OFFLINE,
  HASS_AVAILABILITY_ONLINE,
  normalizeAgentValue,
} from './topics.js';

describe('agent value', () => {
  test('an empty or non-string agent means no agent', () => {
    expect(normalizeAgentValue('')).toBeUndefined();
    expect(normalizeAgentValue(undefined)).toBeUndefined();
    expect(normalizeAgentValue(7)).toBeUndefined();
    expect(normalizeAgentValue('edge')).toBe('edge');
  });

  test('an empty agent never adds an agent segment to the state topic', () => {
    const container = { id: 'c1', name: 'web', watcher: 'local', agent: '' };
    expect(
      getContainerStateTopic({ baseTopic: 'dd/container', container, agentTopicSegment: true }),
    ).toBe('dd/container/local/web');
    expect(
      getContainerStateTopic({
        baseTopic: 'dd/container',
        container: { ...container, agent: 'edge' },
        agentTopicSegment: true,
      }),
    ).toBe('dd/container/agent/edge/local/web');
  });
});

describe('availability topic', () => {
  test('hangs a status topic off the base topic', () => {
    expect(getAvailabilityTopic('dd/container')).toBe('dd/container/status');
  });

  test('uses the online and offline payloads', () => {
    expect(HASS_AVAILABILITY_ONLINE).toBe('online');
    expect(HASS_AVAILABILITY_OFFLINE).toBe('offline');
  });
});
