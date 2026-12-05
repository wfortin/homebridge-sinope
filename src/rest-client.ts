import { Logger } from 'homebridge';
import axios from 'axios';
import { AxiosRequestConfig } from 'axios';
import { SinopePlatformConfig } from './config';
import AsyncLock from 'async-lock';

const tokenExpiration = (9.5*60*1000);
const CLIENT_KEY = 'rest-client';
const MIN_BACKOFF_MS = 60 * 1000;
const MAX_BACKOFF_MS = 60 * 60 * 1000;

type NeviwebError = { code?: string };

/**
 * Describes an error without leaking request headers (session ids, refresh tokens) or credentials.
 */
export function describeError(error: unknown): string {
  if (axios.isAxiosError(error)) {
    const parts = [error.message];
    const code = (error.response?.data as { error?: NeviwebError } | undefined)?.error?.code;
    if (code) {
      parts.push('neviweb code ' + code);
    }
    return parts.join(', ');
  }
  if (error instanceof Error) {
    return error.message;
  }
  const code = (error as NeviwebError | undefined)?.code;
  return code ? 'neviweb code ' + code : JSON.stringify(error);
}

export class NeviwebRestClient {
  private access = '';
  private iat = 0;
  private refresh = '';
  private connected = false;
  private lock = new AsyncLock({ timeout: 30000 });
  private backoffUntil = 0;
  private backoffMs = 0;

  constructor(
    private readonly config: SinopePlatformConfig,
    private readonly log: Logger,
  ) {}

  /**
   * Milliseconds left before we are allowed to hit the Neviweb API again, 0 if not backing off.
   */
  backoffRemaining(): number {
    return Math.max(0, this.backoffUntil - Date.now());
  }

  private resetBackoff() {
    this.backoffMs = 0;
    this.backoffUntil = 0;
  }

  private startBackoff(error: unknown) {
    let delay = this.backoffMs ? Math.min(this.backoffMs * 2, MAX_BACKOFF_MS) : MIN_BACKOFF_MS;
    if (axios.isAxiosError(error)) {
      const retryAfter = Number(error.response?.headers?.['retry-after']);
      if (retryAfter > 0) {
        delay = Math.min(Math.max(retryAfter * 1000, delay), MAX_BACKOFF_MS);
      }
    }
    this.backoffMs = delay;
    this.backoffUntil = Date.now() + delay;
    this.log.warn('backing off from the neviweb API for ' + Math.round(delay / 1000) + 's');
  }

  private neviwebCode(error: unknown): string | undefined {
    if (axios.isAxiosError(error)) {
      return (error.response?.data as { error?: NeviwebError } | undefined)?.error?.code;
    }
    return (error as NeviwebError | undefined)?.code;
  }

  private logNeviwebCode(error: unknown) {
    switch (this.neviwebCode(error)) {
      case 'ACCSESSEXC':
        this.log.error('too many session open on the neviweb API, please retry in 10 minutes');
        break;
      case 'USRLOCKED':
      case 'USRMAXLOGRETRY':
        this.log.error('too many authentication attempt failed, the account is currently locked');
        break;
      case 'USRSESSEXP':
        this.log.error('the neviweb session expired');
        break;
    }
  }

  async login(): Promise<boolean> {
    this.log.debug('login as ' + this.config.username);
    if (this.backoffRemaining() > 0) {
      this.log.debug('skipping login, backing off from the neviweb API');
      return false;
    }
    
    const req: AxiosRequestConfig = {
      method: 'POST',
      url: this.config.url + '/login',
      data: {
        username: this.config.username,
        password: this.config.password,
        interface: 'neviweb',
        stayConnected: 1,
      },
    };

    try {
      const response = await axios(req);
      if (response.data.error) {
        throw response.data.error;
      }

      this.access = response.data.session;
      this.iat = response.data.iat;
      this.refresh = response.data.refreshToken;
      this.connected = true;
      this.resetBackoff();
      return true;
    } catch(error: unknown) {
      this.logNeviwebCode(error);
      this.log.error('could not authenticate against the neviweb API (' + describeError(error) + ')');
      this.startBackoff(error);
      return false;
    }

    // if (this.auth.iat && this.auth.iat + tokenExpiration > Date.now()) {
    //   this.log.debug('the neviweb session is still active,');
    // }
  }

  async connect(): Promise<boolean> {
    this.log.debug('renewing the access token with the refresh token');
    
    const req: AxiosRequestConfig = {
      method: 'POST',
      url: this.config.url + '/connect',
      headers: {
        refreshToken: this.refresh,
      },
    };

    try {
      const response = await axios(req);
      if (response.data.error) {
        throw response.data.error;
      }

      this.access = response.data.session;
      this.iat = response.data.iat;
      this.refresh = response.data.refreshToken;
      this.connected = true;

      this.resetBackoff();
      this.log.debug('successfully renewed the neviweb session');

      return true;
    } catch(error: unknown) {
      this.logNeviwebCode(error);
      this.log.error('could not reconnect against the neviweb API (' + describeError(error) + ')');
      if (axios.isAxiosError(error) && error.response?.status === 429) {
        this.startBackoff(error);
      }
      return false;
    }
  }

  async logout(): Promise<boolean> {
    const req: AxiosRequestConfig = {
      method: 'GET',
      url: this.config.url + '/logout',
      headers: {
        'session-id': this.access,
        refreshToken: this.refresh,
      },
    };

    try {
      const response = await axios(req);
      if (!response.data.success) {
        throw response.data;
      }

      this.connected = false;
      return true;
    } catch(error) {
      this.log.debug('unexpected error while logging out: ' + describeError(error));
    }

    return false;
  }

  async request<T = void>(options: AxiosRequestConfig & { url: string }): Promise<T> {
    this.log.debug('requesting ' + options.url);

    if (this.backoffRemaining() > 0) {
      throw new Error('backing off from the neviweb API for another ' + Math.round(this.backoffRemaining() / 1000) + 's');
    }

    // Require the lock to be acquired when determining whether the session is still valid, and optionally renewing it
    await this.lock.acquire(CLIENT_KEY, async () => {
      if (this.connected && Date.now() >= this.iat+tokenExpiration) {
        this.log.debug('the neviweb session expired, renewing it first...');
        if (!await this.connect()) {
          this.connected = false;
        }
      }

      if (!this.connected) {
        this.log.warn('not connected to the neviweb API, logging in again...');
        if (!await this.login()) {
          throw new Error('not connected to the neviweb API');
        }
        this.log.info('successfully re-authenticated to the neviweb API');
      }
    });

    // TODO(palourde): Verify that the access token is still valid with this.iat and optionally refresh it with this.refresh
    if (!options.headers) {
      options.headers = {};
    }
    options.headers['session-id'] = this.access;

    try {
      const response = await axios(options);
      this.log.debug('received ' + JSON.stringify(response.data));

      if (response.data.error) {
        throw response.data;
      }

      const data = response.data as T;
      return data;

      // return true;
    } catch(error) {
      this.log.debug('unexpected error during request: ' + describeError(error));
      throw error;
    }
  }
}
