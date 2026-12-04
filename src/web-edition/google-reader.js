const DRIVE = 'https://www.googleapis.com/auth/drive.file';
const SHEETS = 'https://www.googleapis.com/auth/spreadsheets.readonly';

export function createGoogleReader({ fetcher = globalThis.fetch, now = Date.now } = {}) {
  let token = null;
  let scopes = new Set();
  let expires = 0;
  let session = 0;

  async function read(url, scope) {
    if (!token || expires <= now()) throw new Error('GOOGLE_SIGN_IN_REQUIRED');
    if (!scopes.has(scope)) throw new Error('GOOGLE_SCOPE_REQUIRED');
    const active = session;
    const response = await fetcher(url, { method: 'GET', headers: { Authorization: 'Bearer ' + token }, redirect: 'error' });
    if (active !== session) throw new Error('GOOGLE_SESSION_CHANGED');
    if (response.status === 401) { clear(); throw new Error('GOOGLE_SIGN_IN_REQUIRED'); }
    if (response.status === 403) throw new Error('GOOGLE_PERMISSION_OR_QUOTA');
    if (response.status === 404) throw new Error('GOOGLE_NOT_FOUND');
    if (!response.ok) {
      const error = new Error(response.status === 429 ? 'GOOGLE_QUOTA' : 'GOOGLE_READ_ERROR');
      const retry = response.headers?.get('Retry-After');
      if (retry && /^\d+$/.test(retry)) error.retryAfter = Number(retry) * 1000;
      else if (retry && Number.isFinite(Date.parse(retry))) error.retryAfter = Math.max(0, Date.parse(retry) - now());
      throw error;
    }
    const payload = await response.json();
    if (active !== session) throw new Error('GOOGLE_SESSION_CHANGED');
    if (expires <= now()) { clear(); throw new Error('GOOGLE_SIGN_IN_REQUIRED'); }
    return payload;
  }

  function clear() { token = null; expires = 0; scopes = new Set(); session++; }
  const id = value => {
    if (typeof value !== 'string' || !/^[\w-]{8,200}$/.test(value)) throw new Error('INVALID_GOOGLE_RESOURCE');
    return encodeURIComponent(value);
  };

  return {
    get expiresAt() { return expires; },
    get status() { return token && expires > now() ? 'AUTHORIZED' : 'DISCONNECTED'; },
    connect(oauth, clientId, resource) {
      if (!/^[\w.-]+\.apps\.googleusercontent\.com$/.test(clientId) || !oauth?.initTokenClient) {
        return Promise.reject(new Error('GOOGLE_NOT_CONFIGURED'));
      }
      clear();
      const active = session;
      const scope = resource === 'sheets' ? SHEETS : DRIVE;
      return new Promise((resolve, reject) => {
        oauth.initTokenClient({
          client_id: clientId, scope, include_granted_scopes: false,
          callback: response => {
            if (active !== session) return reject(new Error('GOOGLE_SESSION_CHANGED'));
            if (response.error || !response.access_token || !Number.isFinite(Number(response.expires_in))
              || !oauth.hasGrantedAllScopes(response, scope)) return reject(new Error('GOOGLE_CONSENT_REQUIRED'));
            token = response.access_token;
            scopes.add(scope);
            expires = now() + Number(response.expires_in) * 1000;
            resolve();
          },
          error_callback: () => reject(new Error('GOOGLE_POPUP_FAILED')),
        }).requestAccessToken();
      });
    },
    disconnect(oauth) {
      const previous = token;
      clear();
      if (previous) oauth?.revoke?.(previous, () => {});
    },
    readSheet(fileId, range) {
      if (typeof range !== 'string' || !range.trim() || range.length > 200) throw new Error('INVALID_SHEET_RANGE');
      return read('https://sheets.googleapis.com/v4/spreadsheets/' + id(fileId)
        + '/values/' + encodeURIComponent(range), SHEETS);
    },
    readSheets(fileId, ranges) {
      if (!Array.isArray(ranges) || !ranges.length || ranges.length > 12
        || ranges.some(range => typeof range !== 'string' || !range.trim() || range.length > 200)) {
        throw new Error('INVALID_SHEET_RANGE');
      }
      const params = new URLSearchParams({ majorDimension: 'ROWS', valueRenderOption: 'FORMATTED_VALUE' });
      for (const range of ranges) params.append('ranges', range);
      return read('https://sheets.googleapis.com/v4/spreadsheets/' + id(fileId)
        + '/values:batchGet?' + params, SHEETS);
    },
    pickPrivateFile(picker, apiKey, projectNumber, origin) {
      if (!token || expires <= now()) return Promise.reject(new Error('GOOGLE_SIGN_IN_REQUIRED'));
      if (!scopes.has(DRIVE)) return Promise.reject(new Error('GOOGLE_SCOPE_REQUIRED'));
      if (!picker?.PickerBuilder || !/^[\w-]{15,120}$/.test(apiKey) || !/^\d+$/.test(projectNumber)
        || origin !== globalThis.location?.origin) return Promise.reject(new Error('GOOGLE_PICKER_NOT_CONFIGURED'));
      const active = session;
      return new Promise((resolve, reject) => {
        const view = new picker.DocsView(picker.ViewId.DOCS).setMimeTypes('application/json');
        new picker.PickerBuilder().setAppId(projectNumber).setDeveloperKey(apiKey)
          .setOrigin(origin).setOAuthToken(token).addView(view)
          .setCallback(data => {
            if (session !== active) { reject(new Error('GOOGLE_SESSION_CHANGED')); return; }
            if (data.action === picker.Action.CANCEL) { resolve(null); return; }
            if (data.action !== picker.Action.PICKED) return;
            try {
              if (data.docs?.length !== 1) throw new Error('GOOGLE_PICKER_INVALID_FILE');
              id(data.docs[0].id);
              resolve(data.docs[0].id);
            } catch (error) { reject(error); }
          }).build().setVisible(true);
      });
    },
    async readPrivateBundle(fileId) {
      const origin = 'https://www.googleapis.com/drive/v3/files/' + id(fileId);
      const active = session;
      const permissions = await read(origin + '/permissions?fields=nextPageToken,permissions(type)', DRIVE);
      if (active !== session || permissions.nextPageToken || !Array.isArray(permissions.permissions)
        || !permissions.permissions.length || permissions.permissions.some(item => !['user', 'group'].includes(item.type))) {
        throw new Error('GOOGLE_PRIVATE_ACL_UNVERIFIED');
      }
      return read(origin + '?alt=media', DRIVE);
    },
  };
}

export function loadGoogleIdentity() {
  if (globalThis.google?.accounts?.oauth2) return Promise.resolve(globalThis.google.accounts.oauth2);
  return new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = 'https://accounts.google.com/gsi/client';
    script.async = true;
    script.onload = () => globalThis.google?.accounts?.oauth2
      ? resolve(globalThis.google.accounts.oauth2) : reject(new Error('GOOGLE_CLIENT_UNAVAILABLE'));
    script.onerror = () => { script.remove(); reject(new Error('GOOGLE_NETWORK_FAILED')); };
    document.head.append(script);
  });
}

export function loadGooglePicker() {
  if (globalThis.google?.picker) return Promise.resolve(globalThis.google.picker);
  return new Promise((resolve, reject) => {
    const load = () => globalThis.gapi.load('picker', {
      callback: () => globalThis.google?.picker ? resolve(globalThis.google.picker) : reject(new Error('GOOGLE_PICKER_UNAVAILABLE')),
      onerror: () => reject(new Error('GOOGLE_PICKER_UNAVAILABLE')),
      ontimeout: () => reject(new Error('GOOGLE_PICKER_TIMEOUT')), timeout: 10000,
    });
    if (globalThis.gapi?.load) { load(); return; }
    const script = document.createElement('script');
    script.src = 'https://apis.google.com/js/api.js';
    script.async = true;
    script.onload = load;
    script.onerror = () => { script.remove(); reject(new Error('GOOGLE_PICKER_NETWORK_FAILED')); };
    document.head.append(script);
  });
}
