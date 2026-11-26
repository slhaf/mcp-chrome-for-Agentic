import { waitForSignal } from './devtools';
import { BrowserError } from './protocol';

interface Registration {
  callName: string;
  title?: string;
  description?: string;
  inputSchema: unknown;
  annotations?: unknown;
  origin: string;
  pageUrl: string;
}

type FrameOp =
  | { action: 'discover'; lease: string; pageUrl: string; topDocument: string }
  | {
      action: 'invoke';
      lease: string;
      pageUrl: string;
      topDocument: string;
      handle: string;
      runId: string;
      input: unknown;
      timeoutMs?: number;
    }
  | { action: 'cancel'; runId: string };

interface NativeTool {
  name: string;
  window?: Window;
  source?: Window;
  origin: string;
  title?: string;
  description?: string;
  inputSchema?: unknown;
  annotations?: unknown;
}

interface NativeContext extends EventTarget {
  getTools(): Promise<NativeTool[]>;
  executeTool(tool: NativeTool, input: unknown, options: { signal: AbortSignal }): Promise<unknown>;
}

interface FrameState {
  scope: string;
  revision: number;
  handles: Map<string, { native: NativeTool; descriptor: string; id: string }>;
  controllers: Map<string, AbortController>;
}

type FrameReply = { registrations?: Registration[]; result?: unknown; error?: string };

// Chrome serializes this function into the extension's isolated world. Hold native tool objects
// there so an old REPL handle cannot call a replacement tool that happens to share its name.
async function frameWebMcp(request: FrameOp): Promise<FrameReply> {
  const global = globalThis as typeof globalThis & { __agenticWebMcp?: FrameState };
  let state = global.__agenticWebMcp;
  const stale = 'WebMCP registration is stale. Call fetchTools() again.';
  let controller: AbortController | undefined;
  try {
    if (request.action === 'cancel') {
      state?.controllers.get(request.runId)?.abort();
      return {};
    }
    const context = (document as Document & { modelContext?: NativeContext }).modelContext;
    if (
      !context ||
      typeof context.getTools !== 'function' ||
      typeof context.executeTool !== 'function' ||
      globalThis.origin === 'null'
    )
      return request.action === 'discover' ? { registrations: [] } : { error: stale };

    const scope = JSON.stringify([
      request.lease,
      request.topDocument,
      request.pageUrl,
      location.href,
    ]);
    if (!state) {
      state = { scope, revision: 0, handles: new Map(), controllers: new Map() };
      global.__agenticWebMcp = state;
      const current = state;
      context.addEventListener('toolchange', () => {
        current.handles.clear();
        current.revision++;
      });
    } else if (state.scope !== scope) {
      if (request.action === 'invoke') return { error: stale };
      state.scope = scope;
      state.handles.clear();
      state.revision++;
    }

    if (request.action === 'invoke') {
      controller = new AbortController();
      state.controllers.set(request.runId, controller);
    }
    // Replacing a tool emits separate removal and addition events. Chrome can deliver those
    // into each frame while getTools is pending. Publish only a stable registration snapshot.
    const deadline = performance.now() + 10_000;
    let revision: number;
    let nativeTools: NativeTool[];
    do {
      revision = state.revision;
      nativeTools = await context.getTools();
    } while (
      request.action === 'discover' &&
      revision !== state.revision &&
      performance.now() < deadline
    );
    if (revision !== state.revision) return { error: stale };
    const tools = nativeTools.filter(
      (tool) => (tool.window === window || tool.source === window) && tool.origin !== 'null',
    );
    const describe = (tool: NativeTool) => ({
      title: tool.title,
      description: tool.description,
      inputSchema:
        typeof tool.inputSchema === 'string'
          ? JSON.parse(tool.inputSchema)
          : (tool.inputSchema ?? null),
      annotations: tool.annotations,
      origin: tool.origin,
    });
    if (request.action === 'discover') {
      const found = new Map<string, { native: NativeTool; descriptor: string; id: string }>();
      const previousHandles = state.handles;
      const registrations = tools.map((tool) => {
        const metadata = describe(tool);
        const descriptor = JSON.stringify(metadata);
        const previous = previousHandles.get(tool.name);
        const id =
          previous?.descriptor === descriptor
            ? previous.id
            : tool.name + '__' + crypto.randomUUID();
        found.set(tool.name, { native: tool, descriptor, id });
        return { callName: id, ...metadata, pageUrl: request.pageUrl };
      });
      state.handles = found;
      return { registrations };
    }

    const entry = [...state.handles.entries()].find(([, handle]) => handle.id === request.handle);
    if (!entry) return { error: stale };
    const [name, handle] = entry;
    const current = tools.find((tool) => tool.name === name);
    if (!current || JSON.stringify(describe(current)) !== handle.descriptor)
      return { error: stale };
    const arity = context.executeTool.length;
    if (arity !== 1 && arity !== 2)
      return { error: 'Unsupported native WebMCP executeTool signature.' };
    const signal =
      request.timeoutMs === undefined
        ? controller!.signal
        : AbortSignal.any([controller!.signal, AbortSignal.timeout(request.timeoutMs)]);
    signal.throwIfAborted();
    const input = arity === 2 ? JSON.stringify(request.input) : request.input;
    return { result: await context.executeTool(handle.native, input, { signal }) };
  } catch (error) {
    if (
      request.action === 'discover' &&
      error instanceof DOMException &&
      ['NotAllowedError', 'SecurityError'].includes(error.name)
    )
      return { registrations: [] };
    return { error: error instanceof Error ? error.message : String(error) };
  } finally {
    if (controller && request.action === 'invoke') state?.controllers.delete(request.runId);
  }
}

function inject(tabId: number, documentId: string, op: FrameOp) {
  return chrome.scripting
    .executeScript({
      target: { tabId, documentIds: [documentId] },
      world: 'ISOLATED',
      injectImmediately: true,
      func: frameWebMcp,
      args: [op],
    })
    .then(([frame]) => frame?.result);
}

export async function discoverWebMcp(tabId: number, lease: string, signal: AbortSignal) {
  const frames = await waitForSignal(chrome.webNavigation.getAllFrames({ tabId }), signal);
  const top = frames?.find((frame) => frame.frameId === 0);
  if (!frames || !top || !/^https?:/.test(top.url)) return [];
  const results = await Promise.all(
    frames
      .filter((frame) => frame.documentLifecycle === 'active' && /^https?:/.test(frame.url))
      .map(async (frame) => {
        signal.throwIfAborted();
        // Chrome can block injection in individual frames or the frame may navigate during discovery.
        const reply = await inject(tabId, frame.documentId, {
          action: 'discover',
          lease,
          pageUrl: top.url,
          topDocument: top.documentId,
        }).catch(() => undefined);
        if (reply?.error) throw new BrowserError('browser_page_error', reply.error);
        return (reply?.registrations ?? []).map((tool) => ({
          ...tool,
          documentId: frame.documentId,
        }));
      }),
  );
  signal.throwIfAborted();
  return results.flat();
}

export async function callWebMcp(
  tabId: number,
  lease: string,
  request: { documentId: string; handle: string; input: unknown; timeoutMs?: number },
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  if (
    request.timeoutMs !== undefined &&
    (!Number.isSafeInteger(request.timeoutMs) || request.timeoutMs <= 0)
  )
    throw new BrowserError(
      'browser_invalid_argument',
      'WebMCP timeoutMs must be a positive integer.',
    );
  const top = await chrome.webNavigation.getFrame({ tabId, frameId: 0 });
  if (!top)
    throw new BrowserError(
      'browser_page_error',
      'WebMCP registration is stale. Call fetchTools() again.',
    );
  signal.throwIfAborted();
  const runId = crypto.randomUUID();
  const cancel = () => {
    void inject(tabId, request.documentId, { action: 'cancel', runId }).catch(() => {});
  };
  signal.addEventListener('abort', cancel, { once: true });
  try {
    const invocation = inject(tabId, request.documentId, {
      ...request,
      action: 'invoke',
      lease,
      runId,
      pageUrl: top.url,
      topDocument: top.documentId,
    });
    const reply = await waitForSignal(invocation, signal);
    if (!reply || reply.error)
      throw new BrowserError(
        'browser_page_error',
        reply?.error ?? 'WebMCP registration is stale. Call fetchTools() again.',
      );
    return reply.result;
  } finally {
    signal.removeEventListener('abort', cancel);
  }
}
