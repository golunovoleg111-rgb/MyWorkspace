import { CHANNEL_VERSION, localWorkspaceSender, validCommand } from './channel.js';

import { createCheckpointStore } from './checkpoint-store.js';
import { COLLECTION_WINDOW, MISSED_AFTER, nextScannerCycle } from './monitor.js';

const MONITOR = 'mw-scanner-cycle';
const bridgeUrl = chrome.runtime.getURL('bridge.html');
const { state } = createCheckpointStore(indexedDB, IDBKeyRange);

async function schedule() {
  const grant = await state('monitor');
  if (grant?.origin && grant?.scope) {
    const { startAt, expectedAt } = nextScannerCycle(Date.now());
    await chrome.alarms.create(MONITOR, { when: startAt });
    await state('nextCycle', { startAt, expectedAt });
  } else {
    await chrome.alarms.clear(MONITOR);
    await state('nextCycle', null);
  }
}

async function wakeBridge() {
  if (bridge) bridge.postMessage({ monitor: true });
  else await chrome.tabs.create({ url: bridgeUrl + '#monitor', active: false });
}

async function restore() {
  const grant = await state('monitor');
  if (!grant) return;
  if (!await chrome.alarms.get(MONITOR)) await schedule();
  const due = await state('dueCycle');
  const job = await state('job');
  if (due && job?.monitorSlot === due.startAt && !job.manualPause
    && !job.snapshot.errors?.length && job.phase !== 'done'
    && Date.now() < due.startAt + COLLECTION_WINDOW) await wakeBridge();
}

chrome.runtime.onStartup.addListener(() => restore().catch(console.error));
chrome.alarms.onAlarm.addListener(alarm => {
  if (alarm.name !== MONITOR) return;
  (async () => {
    const next = await state('nextCycle');
    const grant = await state('monitor');
    if (!grant || next?.startAt !== alarm.scheduledTime) return;
    await schedule();
    if (Date.now() - next.startAt > MISSED_AFTER) {
      await state('monitorNotice', 'Цикл пропущен. Браузер или компьютер был недоступен.');
      return;
    }
    await state('dueCycle', { ...next, scope: grant.scope, origin: grant.origin });
    await wakeBridge();
  })().catch(console.error);
});

chrome.action.onClicked.addListener(() => chrome.tabs.create({ url: bridgeUrl }));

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
  if (port.name !== 'mw-scanner-internal' || port.sender?.url?.split('#')[0] !== bridgeUrl
    || port.sender.id !== chrome.runtime.id) return;
  bridge?.disconnect();
  bridge = port;
  port.onDisconnect.addListener(() => {
    if (bridge !== port) return;
    bridge = undefined;
    closeWorkspace();
  });
  port.onMessage.addListener(message => {
    if (bridge !== port) return;
    if (message?.monitorConfig === true) {
      schedule().then(() => port.postMessage({ monitorConfigured: true })).catch(() => port.postMessage({ monitorConfigured: false }));
      return;
    }
    if (!workspace || message?.session !== sessionId) return;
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
