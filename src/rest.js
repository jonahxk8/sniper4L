import { setTimeout as sleep } from 'node:timers/promises';

const API = 'https://discord.com/api/v10';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const SUPER_PROPS = Buffer.from(JSON.stringify({
  os: 'Windows', browser: 'Chrome', device: '', system_locale: 'en-US',
  browser_version: '120.0.0.0', os_version: '10.0', release_channel: 'stable',
  client_build_number: 252000, client_event_source: null,
})).toString('base64');

export class ApiError extends Error {
  constructor(status, data, method, path, options = {}) {
    super(`${method} ${path} failed: ${status}${data?.message ? ` (${data.message})` : ''}`);
    this.name = 'ApiError';
    this.status = status;
    this.code = data?.code;
    this.data = data;
    this.retryAfterMs = options.retryAfterMs ?? 0;
    this.global = options.global ?? false;
  }
}

export function getRetryAfterMs(headers, data, now = Date.now()) {
  const candidates = [];
  const addSeconds = (value) => {
    const seconds = Number(value);
    if (Number.isFinite(seconds) && seconds >= 0) candidates.push(seconds * 1000);
  };
  addSeconds(data?.retry_after);
  addSeconds(headers?.get?.('retry-after'));
  addSeconds(headers?.get?.('x-ratelimit-reset-after'));

  const retryDate = headers?.get?.('retry-after');
  if (retryDate && !Number.isFinite(Number(retryDate))) {
    const timestamp = Date.parse(retryDate);
    if (Number.isFinite(timestamp)) candidates.push(Math.max(0, timestamp - now));
  }
  return candidates.length ? Math.ceil(Math.max(...candidates)) : 1000;
}

export class UserRest {
  #getToken;
  #chain = Promise.resolve();
  #notBefore = 0;
  minDelay = 300;

  constructor(getToken) { this.#getToken = getToken; }

  request(method, path, opts = {}) {
    const run = () => this.#run(method, path, opts);
    const next = this.#chain.then(run, run);
    this.#chain = next.then(() => {}, () => {});
    return next;
  }

  async #run(method, path, opts) {
    if (!['GET', 'HEAD'].includes(method.toUpperCase())) {
      throw new ApiError(405, { message: 'User REST client is read-only' }, method, path);
    }

    const cooldown = this.#notBefore - Date.now();
    if (cooldown > 0) await sleep(cooldown);

    const token = this.#getToken();
    if (!token) throw new ApiError(401, { message: 'No user token stored. Use /token set first.' }, method, path);

    for (let attempt = 0; attempt < 5; attempt++) {
      const headers = {
        Authorization: token,
        'User-Agent': UA,
        'X-Super-Properties': SUPER_PROPS,
        'X-Discord-Locale': 'en-US',
        Accept: '*/*',
      };
      let body;
      if (opts.form) body = opts.form;
      else if (opts.body !== undefined) {
        headers['Content-Type'] = 'application/json';
        body = JSON.stringify(opts.body);
      }

      const res = await fetch(API + path, { method, headers, body });
      const text = await res.text();
      let data = null;
      if (text) { try { data = JSON.parse(text); } catch { data = text; } }

      if (res.status === 429) {
        const retryAfterMs = getRetryAfterMs(res.headers, data);
        const isGlobal = Boolean(data?.global) || res.headers.get('x-ratelimit-global') === 'true';
        this.#notBefore = Math.max(this.#notBefore, Date.now() + retryAfterMs);
        const error = new ApiError(429, data, method, path, { retryAfterMs, global: isGlobal });
        if (!['GET', 'HEAD'].includes(method.toUpperCase())) throw error;
        if (attempt === 4) throw error;
        await sleep(retryAfterMs + 250);
        continue;
      }

      await sleep(this.minDelay);
      if (!res.ok) throw new ApiError(res.status, data, method, path);
      return data;
    }
    throw new ApiError(429, { message: 'Rate limited repeatedly' }, method, path);
  }

  me() { return this.request('GET', '/users/@me'); }
  getInvite(code) { return this.request('GET', `/invites/${encodeURIComponent(code)}?with_expiration=true`); }
}
