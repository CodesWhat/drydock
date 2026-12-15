import { createHash, timingSafeEqual } from 'node:crypto';
import type { AuthRequest } from '../../../api/auth-types.js';
import {
  type Authenticator,
  markVerifiedCredentialsDeclined,
} from '../../../api/authenticator-chain.js';
import type { AuthenticatedPrincipal } from '../../../api/principal.js';
import { DEFAULT_ROLE, ROLES, type Role } from '../../../api/roles.js';
import {
  deriveSubjectId,
  isSecondFactorRequired,
  resolveLocalIdentity,
} from '../../../api/totp-identity.js';
import { assertNotShadowedByOrphanedFactor } from '../../../api/totp-orphans.js';
import {
  observeAuthLoginDuration,
  recordAuthLogin,
  recordAuthUsernameMismatch,
} from '../../../prometheus/auth.js';
import Authentication from '../Authentication.js';
import {
  getBasicAuthorizationFailureStatus,
  parseBasicAuthorization,
} from './basic-authorization.js';
import { normalizeHash, parseArgon2Hash, verifyPassword } from './password-hash.js';

interface BasicConfiguration {
  user: string;
  hash: string;
  /** `DD_AUTH_BASIC_<name>_ROLE`. Absent means admin, which is what every user was before roles. */
  role?: Role;
}

function hashValue(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

// Stryker disable next-line StringLiteral: the code is only ever used as a self-consistent key (helpers.error and messages both read this constant), so any other string yields the same message
const JOI_INVALID_HASH_CODE = 'an'.concat('y.invalid');

function getElapsedSeconds(startedAt: bigint): number {
  return Number(process.hrtime.bigint() - startedAt) / 1_000_000_000;
}

/**
 * Basic authentication backed by argon2id password hashes.
 * Only argon2id password hashes are accepted.
 */
class Basic extends Authentication<BasicConfiguration> {
  /**
   * Get the Trigger configuration schema.
   * @returns {*}
   */
  getConfigurationSchema() {
    return this.joi.object().keys({
      user: this.joi.string().required(),
      hash: this.joi
        .string()
        .trim()
        .required()
        .custom((value: string, helpers: { error: (key: string) => unknown }) => {
          const normalizedHash = normalizeHash(value);
          if (!parseArgon2Hash(normalizedHash)) {
            return helpers.error(JOI_INVALID_HASH_CODE);
          }
          return value;
        }, 'password hash validation')
        .messages({
          [JOI_INVALID_HASH_CODE]:
            '"hash" must be an argon2id hash ($argon2id$v=19$m=65536,t=3,p=4$salt$hash) or compatible Drydock format (argon2id$memory$passes$parallelism$salt$hash)',
        }),
      // Fails registration on anything else, so a typo locks this user out
      // rather than guessing a role for them.
      role: this.joi
        .string()
        .trim()
        .lowercase()
        .valid(...ROLES)
        .messages({ 'any.only': `"role" must be one of ${ROLES.join(', ')}` }),
    });
  }

  /**
   * Sanitize sensitive data
   * @returns {*}
   */
  maskConfiguration() {
    return {
      user: this.configuration.user,
      hash: Basic.mask(this.configuration.hash),
      role: this.getRole(),
    };
  }

  /** The role this user holds: the configured one, or admin when none is set. */
  getRole(): Role {
    return this.configuration.role ?? DEFAULT_ROLE;
  }

  /**
   * Return the authenticator this provider contributes to the chain.
   *
   * persistsSession is false: a credential presented in a header proves the
   * caller for this request only, and nothing on this path can turn it into a
   * stored session.
   */
  getAuthenticator(_app?: unknown): Authenticator {
    const readLocalSubjectId = (): string => deriveSubjectId(this.getId(), this.configuration.user);
    return {
      id: this.getId(),
      persistsSession: false,
      readsBasicHeader: true,
      grantedRole: { role: this.getRole(), explicit: this.configuration.role !== undefined },
      // Read on use, so it names the account as it is configured now. A factor
      // enrolled under any other subject is orphaned (spec 11.1.2 decision 10).
      get localSubjectId(): string {
        return readLocalSubjectId();
      },
      authenticate: (req: AuthRequest) => this.authenticateRequest(req),
      authenticateForLogin: (req: AuthRequest) => this.verifyRequestCredentials(req),
      getFailureStatus: (req: AuthRequest) =>
        getBasicAuthorizationFailureStatus(req.headers?.authorization),
    };
  }

  /**
   * Resolve an `Authorization: Basic` header to a principal, or undefined so
   * the chain moves on. A wrong password and a missing header are the same
   * answer here; only the shared login route distinguishes them, and only to
   * count the attempt against the lockout budget.
   *
   * A subject with an active second factor is declined as well, however right
   * the password: a password alone is not an authenticated principal for such a
   * subject (spec 11.1.2 decision 2), so a header can never stand in for the
   * login challenge on any route. The login route reads the verified password
   * through `verifyRequestCredentials` instead.
   */
  async authenticateRequest(req: AuthRequest): Promise<AuthenticatedPrincipal | undefined> {
    const principal = await this.verifyRequestCredentials(req);
    if (principal === undefined) {
      return undefined;
    }
    if (isSecondFactorRequired(principal.identity.subjectId)) {
      markVerifiedCredentialsDeclined(req);
      return undefined;
    }
    return principal;
  }

  /**
   * Verify the `Authorization: Basic` header against the configured account,
   * regardless of whether a second factor is also due. Used directly only by
   * the login route, which turns a verified enrolled subject into a challenge.
   */
  verifyRequestCredentials(
    req: AuthRequest,
  ): Promise<(AuthenticatedPrincipal & { kind: 'basic' }) | undefined> {
    const authorization = parseBasicAuthorization(req.headers?.authorization);
    if (authorization.outcome !== 'credentials') {
      return Promise.resolve(undefined);
    }

    return new Promise((resolve, reject) => {
      this.authenticate(authorization.userid, authorization.password, (_error, user) => {
        try {
          resolve(user ? this.toBasicPrincipal(user.username) : undefined);
        } catch (error: unknown) {
          reject(error);
        }
      });
    });
  }

  /**
   * The verified identity as a principal carrying its stable subject. When the
   * subject version cannot be read this throws rather than answering as a wrong
   * password: a store fault is the server's, so it must not count toward the
   * caller's lockout, and the session it would mint could not be checked later.
   *
   * It throws the same way while a factor is orphaned and this account has
   * none of its own: the account may be the renamed owner of that factor, and
   * signing it in on a password would drop a second factor nobody removed.
   */
  private toBasicPrincipal(username: string): AuthenticatedPrincipal & { kind: 'basic' } {
    const identity = resolveLocalIdentity(this.getId(), username);
    assertNotShadowedByOrphanedFactor(identity.subjectId);
    return { kind: 'basic', username, identity };
  }

  /**
   * Re-check the password of the account a session already belongs to, for
   * actions that ask the person to prove themselves again. The hash is always
   * run, whatever the username, and neither a login metric nor a lockout is
   * touched here: the caller owns the failure budget.
   */
  async verifyPasswordForUser(username: string, password: string): Promise<boolean> {
    const userMatches =
      username.length > 0 &&
      timingSafeEqual(hashValue(username), hashValue(this.configuration.user));
    const passwordMatches =
      typeof password === 'string' && (await verifyPassword(password, this.configuration.hash));
    return userMatches && passwordMatches;
  }

  getStrategyDescription() {
    return {
      type: 'basic',
      name: 'Login',
    };
  }

  authenticate(
    user: unknown,
    pass: string,
    done: (error: unknown, user?: { username: string } | false) => void,
  ): void {
    const providedUser = typeof user === 'string' ? user : '';
    const userMatches =
      providedUser.length > 0 &&
      timingSafeEqual(hashValue(providedUser), hashValue(this.configuration.user));
    const verificationStartedAt = process.hrtime.bigint();
    const completeVerification = (outcome: 'success' | 'invalid' | 'error'): void => {
      recordAuthLogin(outcome, 'basic');
      observeAuthLoginDuration(outcome, 'basic', getElapsedSeconds(verificationStartedAt));
    };

    // No user or different user? => still run argon2 to prevent timing side-channel,
    // then reject.  This equalizes response time regardless of whether the username
    // matched, eliminating username-enumeration via latency measurement.
    if (!userMatches) {
      recordAuthUsernameMismatch();
      void verifyPassword(pass, this.configuration.hash)
        .catch(() => undefined)
        .finally(() => {
          completeVerification('invalid');
          done(null, false);
        });
      return;
    }

    void verifyPassword(pass, this.configuration.hash)
      .then((passwordMatches) => {
        if (!passwordMatches) {
          completeVerification('invalid');
          done(null, false);
          return;
        }

        completeVerification('success');
        done(null, {
          username: this.configuration.user,
        });
      })
      .catch(() => {
        completeVerification('error');
        done(null, false);
      });
  }
}

export default Basic;
