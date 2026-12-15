import { isReservedAgentName, LOCAL_AGENT_RESTRICTION_VALUE } from './reserved-name.js';

describe('agent/reserved-name', () => {
  test('the controller name starts with a character no agent name can have', () => {
    expect(LOCAL_AGENT_RESTRICTION_VALUE).toBe('@controller');
    // Edge agent names are slugs of lowercase letters, digits and hyphens.
    expect(LOCAL_AGENT_RESTRICTION_VALUE).not.toMatch(/^[a-z0-9-]{1,64}$/);
  });

  test.each([
    '@controller',
    '@Controller',
    '  @CONTROLLER  ',
    'controller',
    'Controller',
    ' CONTROLLER ',
  ])('%j is reserved', (name) => {
    expect(isReservedAgentName(name)).toBe(true);
  });

  test.each(['local', '@controller2', 'controller-2', 'my-controller', 'edge-a', ''])(
    '%j is not reserved',
    (name) => {
      expect(isReservedAgentName(name)).toBe(false);
    },
  );
});
