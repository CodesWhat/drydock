import Joi from 'joi';
import { getSelfHostedBasicConfigurationSchema } from './selfHostedBasicConfigurationSchema.js';

describe('getSelfHostedBasicConfigurationSchema credential conflicts', () => {
  test('names both the login and the password as conflicting with auth', () => {
    const schema = getSelfHostedBasicConfigurationSchema(Joi);

    const { error } = schema.validate(
      {
        url: 'https://registry.acme.com',
        login: 'admin',
        password: 'secret',
        auth: Buffer.from('user:pass').toString('base64'),
      },
      { abortEarly: false },
    );

    expect(error?.message).toContain('"login" conflict with forbidden peer "auth"');
    expect(error?.message).toContain('"password" conflict with forbidden peer "auth"');
  });
});
