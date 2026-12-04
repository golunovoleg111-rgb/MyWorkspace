const DRIVE = 'https://www.googleapis.com/auth/drive.file';
const SHEETS = 'https://www.googleapis.com/auth/spreadsheets.readonly';

export function createGoogleReader({ fetcher = globalThis.fetch, now = Date.now } = {}) {
  let token = null;
  let scopes = new Set();
  let expires = 0;
  let session = 0;

  async function read(url, scope, options = {}) {
    if (!token || expires <= now()) throw new Error('GOOGLE_SIGN_IN_REQUIRED');
    if (!scopes.has(scope)) throw new Error('GOOGLE_SCOPE_REQUIRED');
    const active = session;
    const response = await fetcher(url, { method: options.method ?? 'GET', body: options.body,
      headers: { Authorization: 'Bearer ' + token, ...options.headers }, redirect: 'error' });
    if (active !== session) throw new Error('GOOGLE_SESSION_CHANGED');
    if (response.status === 401) { clear(); throw new Error('GOOGLE_SIGN_IN_REQUIRED'); }
    if (response.status === 403) throw new Error('GOOGLE_PERMISSION_OR_QUOTA');
    if (response.status === 404) throw new Error('GOOGLE_NOT_FOUND');
    if (response.status === 409) throw new Error('GOOGLE_CONFLICT');
    if (response.status === 429) throw new Error('GOOGLE_QUOTA');
    if (!response.ok) throw new Error('GOOGLE_READ_ERROR');
    let payload;
    if (options.limit && response.body) {
      if (Number(response.headers.get('Content-Length')) > options.limit) throw new Error('GOOGLE_UPLOAD_LIMIT');
      const stream = response.body.getReader();
      const decode = new TextDecoder('utf-8', { fatal: true });
      let text = '';
      let length = 0;
      try {
        for (;;) {
          const chunk = await stream.read();
          if (chunk.done) break;
          length += chunk.value.byteLength;
          if (length > options.limit) {
            await stream.cancel();
            throw new Error('GOOGLE_UPLOAD_LIMIT');
          }
          text += decode.decode(chunk.value, { stream: true });
        }
        payload = JSON.parse(text + decode.decode());
      } finally { stream.releaseLock(); }
    } else payload = await response.json();
    if (active !== session) throw new Error('GOOGLE_SESSION_CHANGED');
    if (expires <= now()) { clear(); throw new Error('GOOGLE_SIGN_IN_REQUIRED'); }
    return payload;
  }

  function clear() { token = null; expires = 0; scopes = new Set(); session++; }
  const id = value => {
    if (typeof value !== 'string' || !/^[\w-]{8,200}$/.test(value)) throw new Error('INVALID_GOOGLE_RESOURCE');
    return encodeURIComponent(value);
  };

  const drive = 'https://www.googleapis.com/drive/v3/files';
  const fileFields = 'id,name,mimeType,parents,trashed,appProperties,capabilities(canAddChildren)';
  async function verifyPrivate(fileId) {
    const permissions = await read(drive + '/' + id(fileId) + '/permissions?fields=nextPageToken,permissions(type)', DRIVE);
    if (permissions.nextPageToken || !Array.isArray(permissions.permissions)
      || !permissions.permissions.length || permissions.permissions.some(item => !['user', 'group'].includes(item.type))) {
      throw new Error('GOOGLE_PRIVATE_ACL_UNVERIFIED');
    }
  }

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
      if (previous) oauth?.revoke(previous, () => {});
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
    pickPrivateFile(picker, apiKey, projectNumber, origin, folder = false) {
      if (!token || expires <= now()) return Promise.reject(new Error('GOOGLE_SIGN_IN_REQUIRED'));
      if (!scopes.has(DRIVE)) return Promise.reject(new Error('GOOGLE_SCOPE_REQUIRED'));
      if (!picker?.PickerBuilder || !/^[\w-]{15,120}$/.test(apiKey) || !/^\d+$/.test(projectNumber)
        || origin !== globalThis.location?.origin) return Promise.reject(new Error('GOOGLE_PICKER_NOT_CONFIGURED'));
      const active = session;
      return new Promise((resolve, reject) => {
        const view = new picker.DocsView(picker.ViewId.DOCS);
        if (folder) view.setIncludeFolders(true).setSelectFolderEnabled(true).setMimeTypes('application/vnd.google-apps.folder');
        else view.setMimeTypes('application/json');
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
      const active = session;
      await verifyPrivate(fileId);
      if (active !== session) throw new Error('GOOGLE_SESSION_CHANGED');
      return read(drive + '/' + id(fileId) + '?alt=media', DRIVE, { limit: 4_000_000 });
    },
    async verifyLibraryFolder(folderId, write = false) {
      const active = session;
      const folder = await read(drive + '/' + id(folderId) + '?fields=' + fileFields, DRIVE);
      if (folder.mimeType !== 'application/vnd.google-apps.folder' || folder.trashed
        || (write && folder.capabilities?.canAddChildren !== true)) throw new Error('GOOGLE_FOLDER_UNVERIFIED');
      if (active !== session) throw new Error('GOOGLE_SESSION_CHANGED');
      await verifyPrivate(folderId);
      return folder;
    },
    async listLibrary(folderId) {
      const active = session;
      await this.verifyLibraryFolder(folderId);
      const q = "'" + id(folderId) + "' in parents and trashed=false and mimeType='application/json' and appProperties has { key='mwState' and value='committed' }";
      const query = new URLSearchParams({ q, fields: 'nextPageToken,files(' + fileFields + ')', pageSize: '100' });
      const items = [];
      const tokens = new Set();
      for (;;) {
        if (active !== session) throw new Error('GOOGLE_SESSION_CHANGED');
        const result = await read(drive + '?' + query, DRIVE);
        if (!Array.isArray(result.files)) throw new Error('GOOGLE_LIBRARY_UNVERIFIED');
        items.push(...result.files);
        if (!result.nextPageToken) return items;
        if (tokens.has(result.nextPageToken) || tokens.size >= 19) throw new Error('GOOGLE_LIBRARY_LIMIT');
        tokens.add(result.nextPageToken);
        query.set('pageToken', result.nextPageToken);
      }
    },
    async newLibraryId() {
      const generated = await read(drive + '/generateIds?count=1&space=drive&type=files', DRIVE);
      id(generated.ids?.[0]);
      return generated.ids[0];
    },
    libraryFile(fileId) { return read(drive + '/' + id(fileId) + '?fields=' + fileFields, DRIVE); },
    async stageLibraryFile(folderId, fileId, operation, json) {
      const active = session;
      await this.verifyLibraryFolder(folderId, true);
      if (active !== session) throw new Error('GOOGLE_SESSION_CHANGED');
      id(fileId);
      if (!/^[a-f0-9]{64}$/.test(operation) || new TextEncoder().encode(json).length > 4_000_000) throw new Error('GOOGLE_UPLOAD_LIMIT');
      const boundary = 'mw_' + crypto.randomUUID();
      const metadata = { id: fileId, name: 'MyWorkspace-' + operation.slice(0, 12) + '.json', parents: [folderId],
        mimeType: 'application/json', appProperties: { mwState: 'staging', mwOperation: operation } };
      const body = '--' + boundary + '\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n' + JSON.stringify(metadata)
        + '\r\n--' + boundary + '\r\nContent-Type: application/json\r\n\r\n' + json + '\r\n--' + boundary + '--';
      return read('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=' + fileFields, DRIVE, {
        method: 'POST', headers: { 'Content-Type': 'multipart/related; boundary=' + boundary }, body,
      });
    },
    async commitLibraryFile(folderId, fileId, operation) {
      const active = session;
      await this.verifyLibraryFolder(folderId, true);
      const file = await this.libraryFile(fileId);
      if (active !== session || file.trashed || file.parents?.length !== 1 || file.parents[0] !== folderId
        || file.appProperties?.mwOperation !== operation || file.appProperties.mwState !== 'staging') throw new Error('GOOGLE_LIBRARY_CONFLICT');
      await verifyPrivate(fileId);
      if (active !== session) throw new Error('GOOGLE_SESSION_CHANGED');
      return read(drive + '/' + id(fileId) + '?fields=' + fileFields, DRIVE, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ appProperties: { mwState: 'committed', mwOperation: operation } }),
      });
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
