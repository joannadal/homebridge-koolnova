'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { API_BASE_URL, USER_AGENT } = require('./settings');

const REQUEST_TIMEOUT_MS = 20000;
const TOKEN_RENEW_MARGIN_S = 120;
const MAX_RETRY_AFTER_S = 10;
const MAX_PAGES = 20;
const PAGE_SIZE = 50;

class KoolnovaError extends Error {
  constructor(message, status) {
    super(message);
    this.name = 'KoolnovaError';
    this.status = status;
  }
}

class KoolnovaAuthError extends KoolnovaError {
  constructor(message, status) {
    super(message, status);
    this.name = 'KoolnovaAuthError';
  }
}

/** Expiry (seconds since the epoch) of a JWT, or 0 if it cannot be read. */
function jwtExpiry(token) {
  try {
    const payload = JSON.parse(Buffer.from(String(token).split('.')[1], 'base64url').toString());
    return Number(payload.exp) || 0;
  } catch {
    return 0;
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const accountId = (username) =>
  crypto.createHash('sha256').update(String(username).trim().toLowerCase()).digest('hex').slice(0, 16);

/**
 * Minimal client for the Koolnova cloud API (https://api.koolnova.com), the one used by the
 * Koolnova app. The API is not documented: see the README for what is known about it.
 */
class KoolnovaApi {
  /**
   * @param {object} options
   * @param {any} options.log Homebridge logger.
   * @param {() => {username: string, password: string}} options.credentials Returns the account.
   * @param {string} options.tokensFile Where the session tokens are kept (created with mode 600).
   * @param {string} [options.baseUrl] API base URL (for tests).
   */
  constructor({ log, credentials, tokensFile, baseUrl }) {
    this.log = log;
    this.credentials = credentials;
    this.tokensFile = tokensFile;
    this.baseUrl = (baseUrl || API_BASE_URL).replace(/\/+$/, '');
    this.tokens = null;
    this.tokenTask = null;
  }

  // ---------------------------------------------------------------------------------------------
  // Tokens
  // ---------------------------------------------------------------------------------------------

  loadTokens(account) {
    try {
      const saved = JSON.parse(fs.readFileSync(this.tokensFile, 'utf8'));
      if (saved && saved.account === account && saved.access_token) {
        return saved;
      }
    } catch {
      // No saved session.
    }
    return null;
  }

  saveTokens() {
    fs.mkdirSync(path.dirname(this.tokensFile), { recursive: true, mode: 0o700 });
    const tmp = `${this.tokensFile}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.tokens), { mode: 0o600 });
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, this.tokensFile);
  }

  /** Runs one login/refresh at a time, shared by every request waiting for it. */
  once(task) {
    if (!this.tokenTask) {
      this.tokenTask = task().finally(() => {
        this.tokenTask = null;
      });
    }
    return this.tokenTask;
  }

  async login() {
    const { username, password } = this.credentials();
    const account = accountId(username);
    // The Koolnova app sends the account as `username`; some accounts are also accepted as `email`.
    /** @type {Array<Record<string, string>>} */
    const attempts = [{ username, password }];
    if (String(username).includes('@')) {
      attempts.push({ email: username, password });
    }
    let status;
    for (const body of attempts) {
      const res = await this.send('POST', '/auth/v2/login/', body);
      status = res.status;
      if (status === 200 && res.data && res.data.access_token) {
        this.tokens = {
          account,
          access_token: res.data.access_token,
          refresh_token: res.data.refresh_token || null,
        };
        this.saveTokens();
        this.log.info('Logged in to the Koolnova cloud.');
        return;
      }
      if (status >= 500 || status === 429) {
        break;
      }
    }
    if (status === 400 || status === 401 || status === 403) {
      throw new KoolnovaAuthError(
        `Koolnova rejected the login (HTTP ${status}): check the username and password.`,
        status,
      );
    }
    throw new KoolnovaError(`Koolnova login failed (HTTP ${status}).`, status);
  }

  async refresh() {
    if (!this.tokens || !this.tokens.refresh_token) {
      return this.login();
    }
    const res = await this.send('POST', '/auth/v2/token/refresh/', { refresh: this.tokens.refresh_token });
    if (res.status !== 200 || !res.data || !res.data.access) {
      this.log.debug(`Could not refresh the session (HTTP ${res.status}); logging in again.`);
      return this.login();
    }
    this.tokens = {
      ...this.tokens,
      access_token: res.data.access,
      refresh_token: res.data.refresh || this.tokens.refresh_token,
    };
    this.saveTokens();
    this.log.debug('Koolnova session refreshed.');
  }

  async accessToken() {
    if (!this.tokens) {
      this.tokens = this.loadTokens(accountId(this.credentials().username));
    }
    if (!this.tokens) {
      await this.once(() => this.login());
    } else if (jwtExpiry(this.tokens.access_token) - Date.now() / 1000 < TOKEN_RENEW_MARGIN_S) {
      await this.once(() => this.refresh());
    }
    return this.tokens.access_token;
  }

  // ---------------------------------------------------------------------------------------------
  // HTTP
  // ---------------------------------------------------------------------------------------------

  async send(method, urlPath, body, token) {
    // The API answers default HTTP client user agents with a fake 404, so a custom one is required.
    const headers = { 'User-Agent': USER_AGENT, Accept: 'application/json' };
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
    }
    if (token) {
      headers.Authorization = `Bearer ${token}`;
    }
    let res;
    try {
      res = await fetch(this.baseUrl + urlPath, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (e) {
      const reason =
        e && e.name === 'TimeoutError' ? 'timed out' : (e && e.cause && e.cause.code) || e.message;
      throw new KoolnovaError(`${method} ${urlPath.split('?')[0]}: ${reason}`);
    }
    const text = await res.text();
    let data;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null; // not JSON (for example an HTML error page)
    }
    return { status: res.status, data, headers: res.headers };
  }

  /** Authenticated request: refreshes the session on 401 and waits once on 429. */
  async request(method, urlPath, body) {
    let reauthenticated = false;
    let throttled = false;
    for (;;) {
      const res = await this.send(method, urlPath, body, await this.accessToken());
      if (res.status === 401 && !reauthenticated) {
        reauthenticated = true;
        await this.once(() => this.refresh());
        continue;
      }
      if (res.status === 429 && !throttled) {
        throttled = true;
        const retryAfter = Number(res.headers.get('retry-after'));
        const seconds = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : 3;
        await sleep(Math.min(seconds, MAX_RETRY_AFTER_S) * 1000);
        continue;
      }
      if (res.status < 200 || res.status >= 300) {
        const Err = res.status === 401 || res.status === 403 ? KoolnovaAuthError : KoolnovaError;
        throw new Err(`${method} ${urlPath.split('?')[0]}: HTTP ${res.status}`, res.status);
      }
      return res.data;
    }
  }

  async paginated(urlPath) {
    const items = [];
    for (let page = 1; page <= MAX_PAGES; page++) {
      const separator = urlPath.includes('?') ? '&' : '?';
      const data = await this.request('GET', `${urlPath}${separator}page=${page}&page_size=${PAGE_SIZE}`);
      const pageItems = (data && Array.isArray(data.data) && data.data) || [];
      items.push(...pageItems);
      if (!data || !data.lastPage || page >= data.lastPage || pageItems.length === 0) {
        break;
      }
    }
    return items;
  }

  // ---------------------------------------------------------------------------------------------
  // Endpoints
  // ---------------------------------------------------------------------------------------------

  /** Installations ("projects") of the account. */
  getProjects() {
    return this.paginated('/projects/');
  }

  /** Zones ("sensors") of an installation, each with the installation state in `topic_info`. */
  getZones(projectId) {
    return this.paginated(`/topics/sensors/?project_id=${encodeURIComponent(projectId)}`);
  }

  /** Changes a zone: { status: '03' | '02' } (on/off) or { setpoint_temperature: number }. */
  patchZone(zoneId, body) {
    return this.request('PATCH', `/topics/sensors/${encodeURIComponent(zoneId)}/`, body);
  }

  /** Changes the installation: { mode: '1' | '2' | '4' | '5' | '6' } or { is_stop: boolean }. */
  patchInstallation(topicId, body) {
    return this.request('PATCH', `/topics/${encodeURIComponent(topicId)}/`, body);
  }
}

module.exports = { KoolnovaApi, KoolnovaError, KoolnovaAuthError, jwtExpiry, accountId };
