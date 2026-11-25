import { defineBackground } from 'wxt/utils/define-background';
import { AgentConnection } from '../../agentic/connection';
import { BrowserLease } from '../../agentic/lease';
import {
  SETTINGS_KEY,
  STATUS_KEY,
  type BrowserMessage,
  type BrowserSettings,
} from '../../agentic/protocol';

const KEEP_CONNECTED = 'agentic-browser-connect';

export default defineBackground(() => {
  const connections = new Map<string, AgentConnection>();
  const updateStatus = () => {
    const agents = Object.fromEntries(
      Array.from(connections, ([id, connection]) => [id, connection.status]),
    );
    void chrome.storage.session.set({ [STATUS_KEY]: { busy: lease.busy, agents } });
  };
  const lease = new BrowserLease(() => {
    for (const connection of connections.values()) connection.publishBusy();
    updateStatus();
  });

  chrome.runtime.onMessage.addListener((message: BrowserMessage, sender, sendResponse) => {
    if (message?.to !== 'agentic-background') return;
    void lease.receive(message, sender).then(sendResponse);
    return true;
  });

  const initialized = lease.init();
  let refresh = initialized;
  const refreshConnections = () => {
    refresh = refresh
      .catch((error: unknown) => console.error(error))
      .then(async () => {
        const stored = await chrome.storage.local.get(SETTINGS_KEY);
        const settings: BrowserSettings = stored[SETTINGS_KEY] ?? {
          browserName: 'Agentic Browser',
          agents: [],
        };
        const browserId = settings.browserId || crypto.randomUUID();
        if (!settings.browserId)
          await chrome.storage.local.set({ [SETTINGS_KEY]: { ...settings, browserId } });
        for (const [id, connection] of connections) {
          const endpoint = settings.agents.find((item) => item.id === id);
          if (
            !endpoint ||
            endpoint.url !== connection.endpoint.url ||
            endpoint.token !== connection.endpoint.token ||
            settings.browserName !== connection.browser.browserName ||
            browserId !== connection.browser.browserId
          ) {
            connection.close();
            connections.delete(id);
          }
        }
        for (const endpoint of settings.agents) {
          let connection = connections.get(endpoint.id);
          if (!connection) {
            connection = new AgentConnection(
              endpoint,
              { browserId, browserName: settings.browserName },
              lease,
              updateStatus,
            );
            connections.set(endpoint.id, connection);
          }
          connection.open();
        }
        if (settings.agents.length > 0) {
          if (!(await chrome.alarms.get(KEEP_CONNECTED))) {
            await chrome.alarms.create(KEEP_CONNECTED, { periodInMinutes: 1 });
          }
        } else {
          await chrome.alarms.clear(KEEP_CONNECTED);
        }
        lease.checkIdle();
        updateStatus();
      });
    void refresh.catch((error: unknown) => console.error(error));
  };

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && SETTINGS_KEY in changes) refreshConnections();
  });
  chrome.alarms.onAlarm.addListener((alarm) => {
    if (alarm.name === KEEP_CONNECTED) refreshConnections();
  });
  chrome.runtime.onStartup.addListener(refreshConnections);
  refreshConnections();
});
