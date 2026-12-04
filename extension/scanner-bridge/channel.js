export const CHANNEL_VERSION = 1;
export const BRIDGE_RELEASE = '0.3.0';
export const LOCAL_WORKSPACE = 'http://127.0.0.1:4173/MyWorkspace/';
export const WORKSPACE_URL = LOCAL_WORKSPACE;

export function verifyWorkspaceUrl(value) {
  const url = new URL(value);
  if (url.href === LOCAL_WORKSPACE) return url;
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash
    || url.pathname !== '/MyWorkspace/' || /(?:^|\.)github\.io$/i.test(url.hostname)
    || url.hostname === 'fbswb.tiovskiy.ru') throw new Error('Для рабочего контура нужен выделенный HTTPS origin.');
  return url;
}

export const RAW_LIMIT = 32 * 1024 * 1024;
export const RAW_CHUNK = 128 * 1024;
export const ACTIONS = new Set(['STATUS', 'PRECHECK', 'POINT', 'FULL', 'PAUSE', 'RESUME', 'CANCEL', 'RAW_INFO', 'RAW_CHUNK', 'RAW_DONE']);

export function localWorkspaceSender(sender) {
  if (sender?.frameId !== 0 || !sender.documentId || !Number.isInteger(sender.tab?.id)
    || sender.origin !== new URL(WORKSPACE_URL).origin) return false;
  try {
    const url = new URL(sender.url);
    url.hash = '';
    return url.href === WORKSPACE_URL;
  } catch { return false; }
}

export function validCommand(message) {
  return message?.version === CHANNEL_VERSION && Number.isSafeInteger(message.id) && message.id > 0
    && ACTIONS.has(message.action);
}
