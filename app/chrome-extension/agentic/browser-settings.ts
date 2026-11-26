import type { EndpointStatus } from './protocol';

export { SETTINGS_KEY, STATUS_KEY } from './protocol';
export type { BrowserSettings, Endpoint } from './protocol';
export const defaultBrowserName = 'Agentic Browser';

export function normalizeWebSocketEndpoint(value: string): string | undefined {
  try {
    const endpoint = new URL(value.trim());
    if (
      !['ws:', 'wss:'].includes(endpoint.protocol) ||
      endpoint.username ||
      endpoint.password ||
      endpoint.href.includes('#')
    ) {
      return;
    }
    return endpoint.href;
  } catch {
    return;
  }
}

export interface BrowserStatus {
  busy: boolean;
  displayName?: string;
  agents: Record<string, EndpointStatus>;
}

type BrowserState = EndpointStatus['state'] | 'occupied';

export function overallState(
  status: BrowserStatus | undefined,
  endpointIds: string[],
): BrowserState {
  if (status?.busy) return 'occupied';
  const states = endpointIds.map((id) => status?.agents[id]?.state);
  if (states.includes('online')) return 'online';
  if (states.includes('connecting')) return 'connecting';
  return 'offline';
}

export function message(key: string): string {
  return chrome.i18n.getMessage(key);
}

export function localize(root: ParentNode = document) {
  document.documentElement.lang = chrome.i18n.getUILanguage();
  for (const element of root.querySelectorAll<HTMLElement>('[data-i18n]')) {
    element.textContent = message(element.dataset.i18n!);
  }
}

export function showStatus(element: HTMLElement, state: BrowserState) {
  element.dataset.state = state;
  element.textContent = message(state);
}
