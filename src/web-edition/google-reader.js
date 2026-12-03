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
    if (response.status === 429) throw new Error('GOOGLE_QUOTA');
    if (!response.ok) throw new Error('GOOGLE_READ_ERROR');
    const payload = await response.json();
    if (active !== session) throw new Error('GOOGLE_SESSION_CHANGED');
    return payload;
  }

  function clear() { token = null; expires = 0; scopes = new Set(); session++; }
  const id = value => {
    if (typeof value !== 'string' || !/^[\w-]{8,200}$/.test(value)) throw new Error('INVALID_GOOGLE_RESOURCE');
    return encodeURIComponent(value);
  };

  return {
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
      if (previous) oauth?.revoke(previous, () => {});
    },
    readSheet(fileId, range) {
      if (typeof range !== 'string' || !range.trim() || range.length > 200) throw new Error('INVALID_SHEET_RANGE');
      return read('https://sheets.googleapis.com/v4/spreadsheets/' + id(fileId)
        + '/values/' + encodeURIComponent(range), SHEETS);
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
