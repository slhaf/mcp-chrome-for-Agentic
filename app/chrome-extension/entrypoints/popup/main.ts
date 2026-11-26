import '../styles/browser.css';
import {
  SETTINGS_KEY,
  STATUS_KEY,
  defaultBrowserName,
  localize,
  overallState,
  message,
  normalizeWebSocketEndpoint,
  showStatus,
  type Endpoint,
  type BrowserSettings,
  type BrowserStatus,
} from '../../agentic/browser-settings';

localize();
const form = document.querySelector<HTMLFormElement>('#settings-form')!;
const browserName = document.querySelector<HTMLInputElement>('#browser-name')!;
const browserStatus = document.querySelector<HTMLElement>('#browser-status')!;
const sessionName = document.querySelector<HTMLElement>('#session-name')!;
const connections = document.querySelector<HTMLElement>('#connections')!;
const empty = document.querySelector<HTMLElement>('#empty-connections')!;
const template = document.querySelector<HTMLTemplateElement>('#connection-template')!;
const addButton = document.querySelector<HTMLButtonElement>('#add-connection')!;
const save = document.querySelector<HTMLButtonElement>('#save')!;
const saveStatus = document.querySelector<HTMLElement>('#save-status')!;
let status: BrowserStatus | undefined;

function connectionRows() {
  return Array.from(connections.querySelectorAll<HTMLFieldSetElement>('.connection'));
}

function renderStatus() {
  sessionName.textContent = status?.displayName ?? '';
  sessionName.hidden = !status?.displayName;
  const rows = connectionRows();
  empty.hidden = rows.length !== 0;
  for (const row of rows) {
    const agent = status?.agents[row.dataset.pairingId!];
    const state = agent?.state ?? 'offline';
    showStatus(row.querySelector('[data-agent-status]')!, state);
    const agentId = row.querySelector<HTMLElement>('[data-agent-id]')!;
    agentId.textContent = agent?.agentId ?? '';
    agentId.hidden = !agent?.agentId;
    const error = row.querySelector<HTMLElement>('[data-agent-error]')!;
    error.textContent = agent?.error ?? '';
    error.hidden = !agent?.error;
  }
  showStatus(
    browserStatus,
    overallState(
      status,
      rows.map((row) => row.dataset.pairingId!),
    ),
  );
}

function addConnection(pairing: Endpoint, focus = false) {
  const row = template.content.firstElementChild!.cloneNode(true) as HTMLFieldSetElement;
  localize(row);
  row.dataset.pairingId = pairing.id;
  const url = row.querySelector<HTMLInputElement>('[data-url]')!;
  const token = row.querySelector<HTMLInputElement>('[data-token]')!;
  url.value = pairing.url;
  token.value = pairing.token;
  row.querySelector('[data-remove]')!.addEventListener('click', () => {
    const adjacent = row.nextElementSibling ?? row.previousElementSibling;
    row.remove();
    renderStatus();
    (adjacent?.querySelector<HTMLInputElement>('[data-url]') ?? addButton).focus();
    saveStatus.textContent = '';
  });
  connections.append(row);
  if (focus) url.focus();
}

function validate(input: HTMLInputElement): boolean {
  let issue = '';
  if (!input.value.trim()) {
    issue = input === browserName ? 'browserNameRequired' : 'tokenRequired';
  }
  input.setCustomValidity(issue ? message(issue) : '');
  return !issue;
}

function validateEndpoint(input: HTMLInputElement): string | undefined {
  const endpoint = normalizeWebSocketEndpoint(input.value);
  input.setCustomValidity(
    endpoint ? '' : message(input.value.trim() ? 'endpointInvalid' : 'endpointRequired'),
  );
  return endpoint;
}

async function initialize() {
  const [local, session] = await Promise.all([
    chrome.storage.local.get(SETTINGS_KEY),
    chrome.storage.session.get(STATUS_KEY),
  ]);
  const settings = local[SETTINGS_KEY] as BrowserSettings | undefined;
  status = session[STATUS_KEY] as BrowserStatus | undefined;
  browserName.value = settings?.browserName ?? defaultBrowserName;
  for (const pairing of settings?.agents ?? []) addConnection(pairing);
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'session' || !changes[STATUS_KEY]) return;
    status = changes[STATUS_KEY].newValue as BrowserStatus | undefined;
    renderStatus();
  });
  renderStatus();
  addButton.disabled = false;
  save.disabled = false;
}

addButton.addEventListener('click', () => {
  addConnection({ id: crypto.randomUUID(), url: '', token: '' }, true);
  renderStatus();
  saveStatus.textContent = '';
});
form.addEventListener('input', (event) => {
  if (event.target instanceof HTMLInputElement) event.target.setCustomValidity('');
  saveStatus.textContent = '';
});
form.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (save.disabled || !validate(browserName)) {
    browserName.reportValidity();
    return;
  }
  const agents: Endpoint[] = [];
  const endpoints = new Set<string>();
  for (const row of connectionRows()) {
    const url = row.querySelector<HTMLInputElement>('[data-url]')!;
    const token = row.querySelector<HTMLInputElement>('[data-token]')!;
    const normalizedUrl = validateEndpoint(url);
    if (!normalizedUrl || !validate(token)) {
      form.reportValidity();
      return;
    }
    if (endpoints.has(normalizedUrl)) {
      saveStatus.textContent = message('endpointDuplicate');
      url.focus();
      return;
    }
    endpoints.add(normalizedUrl);
    agents.push({ id: row.dataset.pairingId!, url: normalizedUrl, token: token.value.trim() });
  }
  save.disabled = true;
  saveStatus.textContent = '';
  try {
    const current = (await chrome.storage.local.get(SETTINGS_KEY))[SETTINGS_KEY] as
      | BrowserSettings
      | undefined;
    const settings: BrowserSettings = { ...current, browserName: browserName.value.trim(), agents };
    await chrome.storage.local.set({ [SETTINGS_KEY]: settings });
    saveStatus.textContent = message('saved');
  } catch {
    saveStatus.textContent = message('saveError');
  } finally {
    save.disabled = false;
  }
});

void initialize().catch(() => {
  saveStatus.textContent = message('loadError');
});
