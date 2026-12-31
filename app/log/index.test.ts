import pino from 'pino';
import { serializeError } from './error-serializer.js';
import log from './index.js';

// Mock the configuration module
vi.mock('../configuration', () => ({
  getLogLevel: vi.fn(() => 'info'),
  getLogFormat: vi.fn(() => 'json'),
  getLogTimestampsEnabled: vi.fn(() => true),
  getLogBufferEnabled: vi.fn(() => true),
}));

describe('Logger', () => {
  test('should export a pino logger instance', async () => {
    expect(log).toBeDefined();
    expect(typeof log.info).toBe('function');
    expect(typeof log.warn).toBe('function');
    expect(typeof log.error).toBe('function');
    expect(typeof log.debug).toBe('function');
  });

  test('should have correct logger name', async () => {
    expect(log.bindings().name).toBe('drydock');
  });

  test('should have correct log level', async () => {
    expect(log.level).toBe('info');
  });

  test('should serialize errors with only the allowed fields', () => {
    const serializers = log[pino.symbols.serializersSym as never] as Record<string, unknown>;
    expect(serializers.err).toBe(serializeError);
  });
});
