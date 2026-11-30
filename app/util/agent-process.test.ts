import { afterEach, expect, test } from 'vitest';
import { isAgentProcess, setAgentProcess } from './agent-process.js';

afterEach(() => {
  setAgentProcess(false);
});

test('is a controller process until the registry says otherwise', () => {
  expect(isAgentProcess()).toBe(false);
  setAgentProcess(true);
  expect(isAgentProcess()).toBe(true);
});
