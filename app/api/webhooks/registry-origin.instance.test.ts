const { mockLogWarn } = vi.hoisted(() => ({ mockLogWarn: vi.fn() }));

vi.mock('../../log/index.js', () => ({
  default: { child: () => ({ warn: mockLogWarn }) },
}));

import Acr from '../../registries/providers/acr/Acr.js';
import Ecr from '../../registries/providers/ecr/Ecr.js';
import { findContainersForImageReferences } from './registry-origin.js';

function container(id: string, name: string, registryUrl: string) {
  return {
    id,
    name: id,
    image: { name, registry: { url: registryUrl }, tag: { value: '1' } },
  } as never;
}

function acrComponent(loginserver?: string) {
  const component = new Acr();
  component.type = 'acr';
  component.configuration = {
    clientid: 'clientid',
    clientsecret: 'clientsecret',
    ...(loginserver ? { loginserver } : {}),
  };
  return component;
}

function ecrComponent(accountid?: string) {
  const component = new Ecr();
  component.type = 'ecr';
  component.configuration = {
    accesskeyid: 'accesskeyid',
    secretaccesskey: 'secretaccesskey',
    region: 'eu-west-1',
    ...(accountid ? { accountid } : {}),
  };
  return component;
}

function ids(
  containers: unknown[],
  provider: 'acr' | 'ecr' | 'harbor',
  registries: Record<string, unknown> | undefined,
  image = 'acme/app',
) {
  return findContainersForImageReferences(
    containers as never[],
    [{ image, tag: '1' }],
    provider,
    registries as never,
  ).map((match) => match.id);
}

const alpha = container('alpha', 'acme/app', 'https://alpha.azurecr.io/v2');
const beta = container('beta', 'acme/app', 'https://beta.azurecr.io/v2');
const gamma = container('gamma', 'acme/app', 'https://gamma.azurecr.io/v2');
const acctA = container(
  'acct-a',
  'acme/app',
  'https://111111111111.dkr.ecr.eu-west-1.amazonaws.com',
);
const acctB = container(
  'acct-b',
  'acme/app',
  'https://222222222222.dkr.ecr.eu-west-1.amazonaws.com',
);
const azureContainers = [alpha, beta, gamma];
const ecrContainers = [acctA, acctB];

beforeEach(() => {
  mockLogWarn.mockClear();
});

describe('ACR webhook origin policy', () => {
  test('a pinned login server allows exactly that host', () => {
    const registries = { 'acr.main': acrComponent('alpha.azurecr.io') };
    expect(ids(azureContainers, 'acr', registries)).toEqual(['alpha']);
    expect(mockLogWarn).not.toHaveBeenCalled();
  });

  test('a pinned login server refuses another host of the family named in the payload', () => {
    const registries = { 'acr.main': acrComponent('alpha.azurecr.io') };
    expect(ids(azureContainers, 'acr', registries, 'beta.azurecr.io/acme/app')).toEqual([]);
    expect(ids(azureContainers, 'acr', registries, 'alpha.azurecr.io/acme/app')).toEqual(['alpha']);
  });

  test('without a login server the whole azurecr.io family stays allowed and the option is named once', () => {
    const registries = { 'acr.prod': acrComponent() };
    expect(ids(azureContainers, 'acr', registries)).toEqual(['alpha', 'beta', 'gamma']);
    expect(ids(azureContainers, 'acr', registries)).toEqual(['alpha', 'beta', 'gamma']);
    expect(mockLogWarn).toHaveBeenCalledTimes(1);
    const message = String(mockLogWarn.mock.calls[0][0]);
    expect(message).toContain('acr.prod');
    expect(message).toContain('DD_REGISTRY_ACR_PROD_LOGINSERVER');
  });

  test('two components pinned to different instances serve their own hosts and nothing else', () => {
    const registries = {
      'acr.one': acrComponent('alpha.azurecr.io'),
      'acr.two': acrComponent('beta.azurecr.io'),
    };
    expect(ids(azureContainers, 'acr', registries)).toEqual(['alpha', 'beta']);
    expect(mockLogWarn).not.toHaveBeenCalled();
  });

  test('a pinned component does not narrow an unpinned component of the same family', () => {
    const registries = {
      'acr.pinned': acrComponent('alpha.azurecr.io'),
      'acr.legacy': acrComponent(),
    };
    expect(ids(azureContainers, 'acr', registries)).toEqual(['alpha', 'beta', 'gamma']);
    expect(mockLogWarn).toHaveBeenCalledTimes(1);
    expect(String(mockLogWarn.mock.calls[0][0])).toContain('acr.legacy');
    expect(String(mockLogWarn.mock.calls[0][0])).not.toContain('acr.pinned');
  });

  test('an ECR component pinned to an instance does not vouch for ACR hosts, nor the reverse', () => {
    const registries = {
      'acr.main': acrComponent('alpha.azurecr.io'),
      'ecr.main': ecrComponent('111111111111'),
    };
    expect(ids([...azureContainers, ...ecrContainers], 'acr', registries)).toEqual(['alpha']);
    expect(ids([...azureContainers, ...ecrContainers], 'ecr', registries)).toEqual(['acct-a']);
  });
});

describe('ECR webhook origin policy', () => {
  test('a pinned account allows exactly that registry host', () => {
    const registries = { 'ecr.main': ecrComponent('111111111111') };
    expect(ids(ecrContainers, 'ecr', registries)).toEqual(['acct-a']);
    expect(mockLogWarn).not.toHaveBeenCalled();
  });

  test('a host learned from authorization does not pin: cross-account registries keep working with no config', () => {
    const component = ecrComponent();
    component.getLearnedInstanceHost = () => '222222222222.dkr.ecr.eu-west-1.amazonaws.com';
    expect(ids(ecrContainers, 'ecr', { 'ecr.main': component })).toEqual(['acct-a', 'acct-b']);
  });

  test('the warning suggests the exact account and host learned from authorization', () => {
    const component = ecrComponent();
    component.getLearnedInstanceHost = () => '222222222222.dkr.ecr.eu-west-1.amazonaws.com';
    ids(ecrContainers, 'ecr', { 'ecr.main': component });
    expect(mockLogWarn).toHaveBeenCalledTimes(1);
    expect(String(mockLogWarn.mock.calls[0][0])).toContain(
      'DD_REGISTRY_ECR_MAIN_ACCOUNTID=222222222222 to scope them to 222222222222.dkr.ecr.eu-west-1.amazonaws.com',
    );
  });

  test('a learned host that does not carry an account falls back to the generic warning', () => {
    const component = ecrComponent();
    component.getLearnedInstanceHost = () => 'registry.dkr.ecr.eu-west-1.amazonaws.com';
    ids(ecrContainers, 'ecr', { 'ecr.main': component });
    const message = String(mockLogWarn.mock.calls[0][0]);
    expect(message).toContain('DD_REGISTRY_ECR_MAIN_ACCOUNTID to scope them to one registry');
    expect(message).not.toContain('ACCOUNTID=');
  });

  test('an explicit pin wins over the learned host and stays silent', () => {
    const component = ecrComponent('111111111111');
    component.getLearnedInstanceHost = () => '222222222222.dkr.ecr.eu-west-1.amazonaws.com';
    expect(ids(ecrContainers, 'ecr', { 'ecr.main': component })).toEqual(['acct-a']);
    expect(mockLogWarn).not.toHaveBeenCalled();
  });

  test('without a known instance the whole ECR family stays allowed and the option is named once', () => {
    const registries = { 'ecr.shared_prod': ecrComponent() };
    expect(ids(ecrContainers, 'ecr', registries)).toEqual(['acct-a', 'acct-b']);
    expect(ids(ecrContainers, 'ecr', registries)).toEqual(['acct-a', 'acct-b']);
    expect(mockLogWarn).toHaveBeenCalledTimes(1);
    const message = String(mockLogWarn.mock.calls[0][0]);
    expect(message).toContain('ecr.shared_prod');
    expect(message).toContain('DD_REGISTRY_ECR_SHARED_PROD_ACCOUNTID');
  });

  test('two components pinned to different accounts serve their own hosts and nothing else', () => {
    const third = container(
      'acct-c',
      'acme/app',
      'https://333333333333.dkr.ecr.eu-west-1.amazonaws.com',
    );
    const registries = {
      'ecr.one': ecrComponent('111111111111'),
      'ecr.two': ecrComponent('222222222222'),
    };
    expect(ids([...ecrContainers, third], 'ecr', registries)).toEqual(['acct-a', 'acct-b']);
  });
});

describe('instance host edge cases', () => {
  const served = () => true;

  test.each([
    [
      'throws',
      () => {
        throw new Error('boom');
      },
    ],
    ['is not a string', () => 42],
    ['is blank', () => '   '],
    ['is not a host', () => 'bad host.io'],
    ['is undefined', () => undefined],
  ])('a getInstanceHost that %s leaves the component unpinned', (_label, getInstanceHost) => {
    const registries = {
      'acr.main': { type: 'acr', match: served, getInstanceHost },
    };
    expect(ids(azureContainers, 'acr', registries)).toEqual(['alpha', 'beta', 'gamma']);
    expect(mockLogWarn).toHaveBeenCalledTimes(1);
  });

  test.each([
    [
      'throws',
      () => {
        throw new Error('boom');
      },
    ],
    ['is not a string', () => 42],
    ['is not a host', () => 'bad host.io'],
    ['is undefined', () => undefined],
  ])('a getLearnedInstanceHost that %s gives the generic warning', (_label, getLearned) => {
    const registries = {
      'ecr.main': { type: 'ecr', match: served, getLearnedInstanceHost: getLearned },
    };
    expect(ids(ecrContainers, 'ecr', registries)).toEqual(['acct-a', 'acct-b']);
    expect(String(mockLogWarn.mock.calls[0][0])).toContain('to scope them to one registry');
  });

  test('a learned host gives no ACR suggestion, since a login server cannot be derived from it', () => {
    const registries = {
      'acr.main': {
        type: 'acr',
        match: served,
        getLearnedInstanceHost: () => 'alpha.azurecr.io',
      },
    };
    expect(ids(azureContainers, 'acr', registries)).toEqual(['alpha', 'beta', 'gamma']);
    expect(String(mockLogWarn.mock.calls[0][0])).toContain(
      'DD_REGISTRY_ACR_MAIN_LOGINSERVER to scope them to one registry',
    );
  });

  test('an instance host is compared in its normalized form', () => {
    const registries = {
      'acr.main': {
        type: 'acr',
        match: served,
        getInstanceHost: () => 'https://ALPHA.azurecr.io/',
      },
    };
    expect(ids(azureContainers, 'acr', registries)).toEqual(['alpha']);
  });

  test('a pinned component still has to match the host it is pinned to', () => {
    const registries = {
      'acr.main': {
        type: 'acr',
        match: () => false,
        getInstanceHost: () => 'alpha.azurecr.io',
      },
    };
    expect(ids(azureContainers, 'acr', registries)).toEqual([]);
  });

  test('a component without getInstanceHost warns under its own id, even when the id lacks the type prefix', () => {
    const registries = { main: { type: 'acr', match: served } };
    expect(ids(azureContainers, 'acr', registries)).toEqual(['alpha', 'beta', 'gamma']);
    expect(String(mockLogWarn.mock.calls[0][0])).toContain('DD_REGISTRY_ACR_MAIN_LOGINSERVER');
  });

  test('Harbor needs no pin and never warns', () => {
    const registries = { 'harbor.main': { type: 'harbor', match: served } };
    expect(ids(azureContainers, 'harbor', registries)).toEqual(['alpha', 'beta', 'gamma']);
    expect(mockLogWarn).not.toHaveBeenCalled();
  });

  test('a log-injecting component id is sanitized in the warning', () => {
    const registries = { 'acr.evil\nINJECTED': { type: 'acr', match: served } };
    ids(azureContainers, 'acr', registries);
    expect(String(mockLogWarn.mock.calls[0][0])).not.toContain('\n');
  });
});
