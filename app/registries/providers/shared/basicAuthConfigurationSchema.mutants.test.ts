import Joi from 'joi';
import { getBasicAuthConfigurationSchema } from './basicAuthConfigurationSchema.js';

describe('getBasicAuthConfigurationSchema credential conflicts', () => {
  test('names both the login and the password as conflicting with auth', () => {
    const schema = getBasicAuthConfigurationSchema(Joi);

    const { error } = schema.validate(
      { login: 'drydock', password: 'secret', auth: Buffer.from('user:pass').toString('base64') },
      { abortEarly: false },
    );

    // The object schema is one alternative, so its own messages sit under the match error.
    const reported = JSON.stringify(error?.details);
    expect(reported).toContain('\\"login\\" conflict with forbidden peer \\"auth\\"');
    expect(reported).toContain('\\"password\\" conflict with forbidden peer \\"auth\\"');
  });
});
