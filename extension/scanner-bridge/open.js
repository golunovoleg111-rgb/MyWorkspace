import { CHANNEL_VERSION, localWorkspaceSender, validCommand } from './channel.js';

chrome.action.onClicked.addListener(() => chrome.tabs.create({ url: chrome.runtime.getURL('bridge.html') }));

let bridge;
let workspace;
let lastId = 0;
let sessionId;
const pending = new Set();

function closeWorkspace() {
  const prior = workspace;
  workspace = undefined;
  pending.clear();
  prior?.disconnect();
}

chrome.runtime.onConnect.addListener(port => {
  if (port.name !== 'mw-scanner-internal' || port.sender?.url !== chrome.runtime.getURL('bridge.html')
    || port.sender.id !== chrome.runtime.id) return;
  bridge?.disconnect();
  bridge = port;
  port.onDisconnect.addListener(() => {
    if (bridge !== port) return;
    bridge = undefined;
    closeWorkspace();
  });
  port.onMessage.addListener(message => {
    if (bridge !== port || !workspace || message?.session !== sessionId) return;
    if (message?.paired === true) workspace.postMessage({ paired: true, version: CHANNEL_VERSION });
    if (pending.delete(message?.id)) workspace.postMessage(message);
    if (message?.disconnect) closeWorkspace();
  });
});

chrome.runtime.onConnectExternal.addListener(port => {
  if (!localWorkspaceSender(port.sender) || port.name !== 'mw-scanner-local' || !bridge || workspace) {
    port.disconnect();
    return;
  }
  workspace = port;
  lastId = 0;
  sessionId = crypto.randomUUID();
  bridge.postMessage({ pair: true, session: sessionId });
  port.onDisconnect.addListener(() => {
    if (workspace !== port) return;
    workspace = undefined;
    pending.clear();
    bridge?.postMessage({ revoke: true });
  });
  port.onMessage.addListener(message => {
    if (workspace !== port || !bridge) return;
    if (!validCommand(message) || message.id <= lastId || pending.size >= 2) {
      bridge.postMessage({ revoke: true });
      closeWorkspace();
      return;
    }
    lastId = message.id;
    pending.add(lastId);
    bridge.postMessage({ ...message, session: sessionId });
  });
});
