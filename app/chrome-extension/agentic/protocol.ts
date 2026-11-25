export const SETTINGS_KEY = 'agenticBrowserSettings';
export const STATUS_KEY = 'agenticBrowserStatus';
export const API_VERSION = 1;

export interface Endpoint {
  id: string;
  url: string;
  token: string;
}

export interface BrowserSettings {
  browserId?: string;
  browserName: string;
  agents: Endpoint[];
}

export interface EndpointStatus {
  state: 'connecting' | 'online' | 'offline';
  agentId?: string;
  error?: string;
}

export type LeaseRequest =
  | { type: 'acquire'; requestId: string; name: string; idleTimeoutSeconds: number }
  | { type: 'repl'; requestId: string; leaseId: string; code: string; timeoutMs: number }
  | { type: 'reset'; requestId: string; leaseId: string }
  | { type: 'release'; requestId: string; leaseId: string };

export class BrowserError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export function errorDetails(error: unknown) {
  return {
    code: error instanceof BrowserError ? error.code : 'browser_runtime_error',
    message: error instanceof Error ? error.message : String(error),
  };
}

export type Image = { mimeType: string; data: string };
export type Content = { type: 'text'; text: string } | ({ type: 'image' } & Image);
export type ReplResult = {
  content: Content[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
};

export type Target = { selector: string; ref?: never } | { ref: string; selector?: never };
export type BrowserCall =
  | { op: 'tabs.list' }
  | { op: 'tabs.new'; url?: string }
  | {
      op: 'tab.get' | 'tab.url' | 'tab.title' | 'tab.close' | 'tab.snapshot' | 'tab.screenshot';
      tabId: number;
    }
  | { op: 'tab.goto'; tabId: number; url: string }
  | { op: 'element.click'; tabId: number; target: Target }
  | { op: 'element.fill' | 'element.press'; tabId: number; target: Target; value: string };

export type OffscreenRequest = { to: 'agentic-offscreen'; leaseId: string } & (
  | { type: 'eval'; runId: string; code: string; timeoutMs: number }
  | { type: 'start' }
  | { type: 'stop' }
);

export type WorkerRequest =
  | { type: 'eval'; runId: string; code: string }
  | { type: 'response'; runId: string; callId: string; reply: Reply<unknown> };

export type WorkerMessage =
  | { type: 'ready' }
  | { type: 'startup-error'; error: { code: string; message: string } }
  | { type: 'browser'; runId: string; callId: string; call: BrowserCall }
  | { type: 'result'; runId: string; reply: Reply<ReplResult> };

export type BrowserMessage = {
  to: 'agentic-background';
  leaseId: string;
  runId: string;
  call: BrowserCall;
};

export type Reply<T> = { value: T } | { error: { code: string; message: string } };
