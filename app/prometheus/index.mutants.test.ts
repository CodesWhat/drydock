import * as prometheus from './index.js';

const mockInfo = vi.hoisted(() => vi.fn());
const mockGetPrometheusConfiguration = vi.hoisted(() => vi.fn());

vi.mock('../configuration', () => ({
  getPrometheusConfiguration: mockGetPrometheusConfiguration,
}));

vi.mock('@prometheus-io/client', () => ({
  collectDefaultMetrics: vi.fn(),
  register: { metrics: vi.fn() },
}));

vi.mock('../log/index.js', () => ({
  default: { child: vi.fn(() => ({ info: mockInfo })) },
}));

vi.mock('./container', () => ({ init: vi.fn() }));
vi.mock('./compatibility', () => ({ init: vi.fn() }));
vi.mock('./trigger', () => ({ init: vi.fn() }));
vi.mock('./watcher', () => ({ init: vi.fn() }));
vi.mock('./registry', () => ({ init: vi.fn() }));
vi.mock('./audit', () => ({ init: vi.fn() }));
vi.mock('./container-actions', () => ({ init: vi.fn() }));
vi.mock('./webhook', () => ({ init: vi.fn() }));
vi.mock('./rollback', () => ({ init: vi.fn() }));
vi.mock('./auth', () => ({ init: vi.fn() }));

beforeEach(() => {
  mockInfo.mockClear();
});

test('logs that monitoring is disabled when prometheus is turned off', () => {
  mockGetPrometheusConfiguration.mockReturnValue({ enabled: false });

  prometheus.init();

  expect(mockInfo).toHaveBeenCalledTimes(1);
  expect(mockInfo).toHaveBeenCalledWith('Prometheus monitoring disabled');
});

test('logs the module init when prometheus is turned on', () => {
  mockGetPrometheusConfiguration.mockReturnValue({ enabled: true });

  prometheus.init();

  expect(mockInfo).toHaveBeenCalledTimes(1);
  expect(mockInfo).toHaveBeenCalledWith('Init Prometheus module');
});
