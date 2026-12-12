import axios from 'axios';
import Dhi from './Dhi.js';

vi.mock('axios', () => ({ default: vi.fn() }));

const mockedAxios = vi.mocked(axios) as unknown as ReturnType<typeof vi.fn>;

beforeEach(() => {
  mockedAxios.mockReset();
  mockedAxios.mockResolvedValue({ data: { token: 'dhi-bearer' } });
});

describe('Dhi mutation guards', () => {
  test('keeps a configured password when no token is configured', async () => {
    const dhi = new Dhi();
    await dhi.register('registry', 'dhi', 'test', { login: 'user', password: 'pw' });

    expect(dhi.configuration.password).toBe('pw');
    expect(dhi.configuration.url).toBe('https://dhi.io');
  });

  test('trusts the dhi.io token endpoint even when no registry url is known yet', async () => {
    const dhi = new Dhi();
    dhi.configuration = {};

    const result = await dhi.authenticate({ name: 'python' } as never, { headers: {} });

    expect(result.headers.Authorization).toBe('Bearer dhi-bearer');
  });
});
