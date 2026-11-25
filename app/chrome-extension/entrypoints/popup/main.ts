import '../styles/browser.css';
import {
  SETTINGS_KEY,
  STATUS_KEY,
  defaultBrowserName,
  localize,
  overallState,
  message,
  showStatus,
  type BrowserSettings,
  type BrowserStatus,
} from '../../agentic/browser-settings';

localize();
const browserName = document.querySelector<HTMLElement>('#browser-name')!;
const browserStatus = document.querySelector<HTMLElement>('#browser-status')!;
const connectionList = document.querySelector<HTMLUListElement>('#connections')!;
const empty = document.querySelector<HTMLElement>('#empty')!;
connectionList.setAttribute('aria-label', message('connections'));

async function render() {
  const [local, session] = await Promise.all([
    chrome.storage.local.get(SETTINGS_KEY),
    chrome.storage.session.get(STATUS_KEY),
  ]);
  const settings = local[SETTINGS_KEY] as BrowserSettings | undefined;
  const status = session[STATUS_KEY] as BrowserStatus | undefined;
  const name = settings?.browserName ?? defaultBrowserName;
  browserName.textContent = name;
  browserName.hidden = name === defaultBrowserName;

  const agents = settings?.agents ?? [];
  showStatus(
    browserStatus,
    overallState(
      status,
      agents.map(({ id }) => id),
    ),
  );

  connectionList.replaceChildren(
    ...agents.map(({ id, url }) => {
      const row = document.createElement('li');
      const identity = document.createElement('div');
      const agent = status?.agents[id];
      const name = document.createElement('span');
      name.className = 'connection-name';
      name.textContent = agent?.agentId || url;
      identity.append(name);
      if (agent?.agentId) {
        const endpoint = document.createElement('span');
        endpoint.className = 'connection-endpoint';
        endpoint.textContent = url;
        identity.append(endpoint);
      }
      const connectionStatus = document.createElement('span');
      connectionStatus.className = 'status';
      showStatus(connectionStatus, agent?.state ?? 'offline');
      row.append(identity, connectionStatus);
      return row;
    }),
  );
  connectionList.hidden = agents.length === 0;
  empty.hidden = agents.length !== 0;
}

function refresh() {
  void render().catch(() => {
    showStatus(browserStatus, 'offline');
    empty.textContent = message('loadError');
    empty.hidden = false;
  });
}

chrome.storage.onChanged.addListener((changes) => {
  if (changes[SETTINGS_KEY] || changes[STATUS_KEY]) refresh();
});
document.querySelector('#open-settings')!.addEventListener('click', () => {
  void chrome.runtime.openOptionsPage();
});
refresh();
