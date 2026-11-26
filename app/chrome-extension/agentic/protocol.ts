import type { CapabilityCall } from './capabilities';
import type { PlaywrightCall } from './playwright';
import type { InputCall } from './input';
import type { UserTab } from './lease-tabs';
import type { ConsoleLogOptions } from './console-logs';

export const SETTINGS_KEY = 'agenticBrowserSettings';
export const STATUS_KEY = 'agenticBrowserStatus';
export const API_VERSION = 1;
export const MAX_WIRE_BYTES = 16 * 1024 * 1024;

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

export type Rect = { x: number; y: number; width: number; height: number };
export type ScreenshotOptions = { fullPage?: boolean; clip?: Rect };

export interface JsDialog {
  id: string;
  type: 'alert' | 'confirm' | 'prompt' | 'beforeunload';
  message: string;
  defaultValue?: string;
}

export type BrowserCall =
  | InputCall
  | PlaywrightCall
  | CapabilityCall
  | { op: 'tabs.list' | 'tabs.selected' | 'user.openTabs' }
  | { op: 'user.claimTab'; tab: string | UserTab }
  | { op: 'session.name'; name: string }
  | { op: 'tab.mark'; tabId: number; mark: 'handoff' | 'deliverable' }
  | {
      op: 'tabs.content';
      urls: string[];
      contentType: 'text' | 'html' | 'domSnapshot';
      timeoutMs: number;
    }
  | { op: 'tabs.new' }
  | {
      op:
        | 'tab.get'
        | 'tab.url'
        | 'tab.title'
        | 'tab.close'
        | 'tab.reload'
        | 'tab.back'
        | 'tab.forward'
        | 'tab.getJsDialog';
      tabId: number;
    }
  | { op: 'tab.goto'; tabId: number; url: string }
  | { op: 'tab.waitForJsDialog'; tabId: number; timeoutMs: number }
  | { op: 'tab.handleJsDialog'; tabId: number; id: string; accept: boolean; text?: string }
  | { op: 'tab.dev.logs'; tabId: number; options: ConsoleLogOptions }
  | { op: 'tab.screenshot'; tabId: number; options?: ScreenshotOptions };

export type OffscreenRequest = { to: 'agentic-offscreen'; leaseId: string } & (
  | { type: 'eval'; browserId: string; runId: string; code: string; timeoutMs: number }
  | { type: 'start'; browserId: string }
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
