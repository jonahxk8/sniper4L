import { setTimeout as sleep } from 'node:timers/promises';

const API = 'https://discord.com/api/v10';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const SUPER_PROPS = Buffer.from(JSON.stringify({
  os: 'Windows', browser: 'Chrome', device: '', system_locale: 'en-US',
  browser_version: '120.0.0.0', os_version: '10.0', release_channel: 'stable',
  client_build_number: 252000, client_event_source: null,
})).toString('base64');

export class ApiError extends Error {
  constructor(status, data, method, path) {
    super(`${method} ${path} failed: ${status}${data?.message ? ` (${data.message})` : ''}`);
    this.name = 'ApiError';
    this.status = status;
    this.code = data?.code;
    this.data = data;
  }
}

export class UserRest {
  #getToken;
  #chain = Promise.resolve();
  minDelay = 300;

  constructor(getToken) { this.#getToken = getToken; }

  request(method, path, opts = {}) {
    const run = () => this.#run(method, path, opts);
    const next = this.#chain.then(run, run);
    this.#chain = next.then(() => {}, () => {});
    return next;
  }

  async #run(method, path, opts) {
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

      if (res.status === 429) {
        const info = await res.json().catch(() => ({}));
        await sleep(Math.min(15000, (info.retry_after ?? 1) * 1000 + 150));
        continue;
      }

      const text = await res.text();
      let data = null;
      if (text) { try { data = JSON.parse(text); } catch { data = text; } }
      await sleep(this.minDelay);
      if (!res.ok) throw new ApiError(res.status, data, method, path);
      return data;
    }
    throw new ApiError(429, { message: 'Rate limited repeatedly' }, method, path);
  }

  me() { return this.request('GET', '/users/@me'); }
  getInvite(code) { return this.request('GET', `/invites/${encodeURIComponent(code)}?with_expiration=true`); }
  setVanity(guildId, code) { return this.request('PATCH', `/guilds/${guildId}/vanity-url`, { body: { code } }); }
  setTag(guildId, tag) { return this.request('PATCH', `/guilds/${guildId}/tag`, { body: { tag } }); }
  async setTagColor(guildId, color) {
    try {
      return await this.request('PATCH', `/guilds/${guildId}/tag/color`, { body: { color } });
    } catch (e) {
      if (e.status === 404 || e.status === 405) {
        return this.request('PATCH', `/guilds/${guildId}/tag`, { body: { color } });
      }
      throw e;
    }
  }
  setTagIcon(guildId, buffer, filename, type) {
    const form = new FormData();
    form.append('file', new Blob([buffer], { type }), filename);
    return this.request('PUT', `/guilds/${guildId}/tag/icon`, { form });
  }
  deleteTagIcon(guildId) { return this.request('DELETE', `/guilds/${guildId}/tag/icon`); }
  deleteTag(guildId) { return this.request('DELETE', `/guilds/${guildId}/tag`); }
}
