import crypto from 'node:crypto';
import { ErrorCode } from './constants.mjs';
import { MultiplayerError } from './errors.mjs';

/**
 * Identity, token issuance/refresh, persona lookup, and cross-platform opt-in store.
 */
export class IdentityService {
  constructor({ defaultTokenTtlMs = 60_000 } = {}) {
    this.defaultTokenTtlMs = defaultTokenTtlMs;
    this.accounts = new Map();
    this.tokens = new Map();
    this.refreshTokens = new Map();
  }

  registerAccount({
    account_id,
    persona_id,
    display_name,
    platform_id,
    credential,
    entitlement_status = 'active',
    crossplay_opt_in = 'enabled',
  }) {
    this.accounts.set(account_id, {
      account_id,
      persona_id,
      display_name,
      platform_id,
      credential,
      entitlement_status,
      crossplay_opt_in,
    });
  }

  authenticate({ account_id, credential, platform_id, token_ttl_ms }) {
    const acct = this.accounts.get(account_id);
    if (!acct || acct.credential !== credential) {
      throw new MultiplayerError(ErrorCode.AUTH_FAILED, 'Invalid account credentials');
    }
    if (platform_id && acct.platform_id !== platform_id) {
      throw new MultiplayerError(ErrorCode.AUTH_FAILED, 'Platform identity mismatch');
    }
    if (acct.entitlement_status !== 'active') {
      throw new MultiplayerError(ErrorCode.AUTH_FAILED, `Account entitlement is ${acct.entitlement_status}`);
    }
    return this._issueToken(acct, token_ttl_ms ?? this.defaultTokenTtlMs);
  }

  _issueToken(acct, ttlMs) {
    const access_token = `at_${crypto.randomBytes(16).toString('hex')}`;
    const refresh_token = `rt_${crypto.randomBytes(16).toString('hex')}`;
    const token_expiry_utc = Date.now() + ttlMs;
    this.tokens.set(access_token, { account_id: acct.account_id, expiresAt: token_expiry_utc });
    this.refreshTokens.set(refresh_token, { account_id: acct.account_id, ttlMs });
    return {
      account_id: acct.account_id,
      persona_id: acct.persona_id,
      display_name: acct.display_name,
      platform_id: acct.platform_id,
      access_token,
      refresh_token,
      token_type: 'Bearer',
      token_expiry_utc,
      entitlement_status: acct.entitlement_status,
      crossplay_opt_in: acct.crossplay_opt_in,
    };
  }

  validateToken(accessToken) {
    const entry = this.tokens.get(accessToken);
    if (!entry) {
      throw new MultiplayerError(ErrorCode.AUTH_FAILED, 'Unknown access token');
    }
    if (Date.now() >= entry.expiresAt) {
      throw new MultiplayerError(ErrorCode.TOKEN_EXPIRED, 'Access token has expired');
    }
    return this.accounts.get(entry.account_id);
  }

  refreshToken(refreshTokenValue, ttlMs = null) {
    const entry = this.refreshTokens.get(refreshTokenValue);
    if (!entry) {
      throw new MultiplayerError(ErrorCode.AUTH_FAILED, 'Invalid refresh token');
    }
    const acct = this.accounts.get(entry.account_id);
    if (!acct) {
      throw new MultiplayerError(ErrorCode.AUTH_FAILED, 'Account no longer exists');
    }
    this.refreshTokens.delete(refreshTokenValue);
    return this._issueToken(acct, ttlMs ?? this.defaultTokenTtlMs);
  }

  setCrossplayOptIn(account_id, optIn) {
    const acct = this.accounts.get(account_id);
    if (!acct) throw new MultiplayerError(ErrorCode.AUTH_FAILED, 'Account not found');
    acct.crossplay_opt_in = optIn === 'enabled' ? 'enabled' : 'disabled';
    return { account_id, crossplay_opt_in: acct.crossplay_opt_in };
  }

  lookupUsers({ query, platform_id = null, cross_platform = false }) {
    const results = [];
    for (const acct of this.accounts.values()) {
      if (!cross_platform && platform_id && acct.platform_id !== platform_id) continue;
      if (!query || acct.display_name.toLowerCase().includes(query.toLowerCase()) || acct.account_id === query) {
        results.push({
          account_id: acct.account_id,
          persona_id: acct.persona_id,
          display_name: acct.display_name,
          platform_id: acct.platform_id,
          crossplay_opt_in: acct.crossplay_opt_in,
        });
      }
    }
    return results;
  }
}
