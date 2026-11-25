import variant from '@jitl/quickjs-singlefile-browser-release-sync';
import {
  newQuickJSWASMModuleFromVariant,
  type QuickJSContext,
  type QuickJSHandle,
} from 'quickjs-emscripten-core';
import {
  BrowserError,
  errorDetails,
  type BrowserCall,
  type ReplResult,
  type WorkerMessage,
  type WorkerRequest,
} from '../../agentic/protocol';

// Only these two callbacks cross the boundary from evaluated JavaScript to the extension.
const sdk = String.raw`(send, emit) => {
  const calls = new Map();
  const stringify = JSON.stringify;
  const parse = JSON.parse;
  let sequence = 0;

  function rpc(request) {
    return new Promise((resolve, reject) => {
      const id = String(++sequence);
      calls.set(id, { resolve, reject });
      send(id, stringify(request));
    });
  }

  function text(value, label) {
    if (typeof value !== 'string' || value.length === 0) {
      throw new TypeError(label + ' must be a nonempty string');
    }
    return value;
  }

  function locator(tabId, target) {
    return Object.freeze({
      click: () => rpc({ op: 'element.click', tabId, target }),
      fill: (value) => {
        if (typeof value !== 'string') throw new TypeError('Value must be a string');
        return rpc({ op: 'element.fill', tabId, target, value });
      },
      press: (key) => rpc({ op: 'element.press', tabId, target, value: text(key, 'Key') }),
    });
  }

  function tab(id) {
    return Object.freeze({
      id,
      goto: (url) => rpc({ op: 'tab.goto', tabId: id, url: text(url, 'URL') }),
      url: () => rpc({ op: 'tab.url', tabId: id }),
      title: () => rpc({ op: 'tab.title', tabId: id }),
      close: () => rpc({ op: 'tab.close', tabId: id }),
      domSnapshot: () => rpc({ op: 'tab.snapshot', tabId: id }),
      locator: (selector) => locator(id, { selector: text(selector, 'Selector') }),
      ref: (ref) => locator(id, { ref: text(ref, 'Reference') }),
      screenshot: () => rpc({ op: 'tab.screenshot', tabId: id }),
    });
  }

  const tabs = Object.freeze({
    list: () => rpc({ op: 'tabs.list' }),
    get: async (id) => {
      if (!Number.isSafeInteger(id) || id < 0) throw new TypeError('Tab ID must be a nonnegative integer');
      await rpc({ op: 'tab.get', tabId: id });
      return tab(id);
    },
    new: async (url) => tab(await rpc({ op: 'tabs.new', url: url === undefined ? undefined : text(url, 'URL') })),
  });

  Object.defineProperties(globalThis, {
    browser: { value: Object.freeze({ tabs }) },
    nodeRepl: { value: Object.freeze({
      write(value) {
        const json = stringify(value, null, 2);
        const output = typeof value === 'string' ? value : json ?? String(value);
        const structured = value !== null && typeof value === 'object' && !Array.isArray(value) ? json : '';
        emit('text', output, structured ?? '');
      },
      emitImage(image) {
        if (!image || !['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(image.mimeType) ||
            typeof image.data !== 'string' || image.data.length === 0) {
          throw new TypeError('Image requires a supported mimeType and base64 data');
        }
        emit('image', image.data, image.mimeType);
      },
    }) },
  });

  return {
    settle(id, raw) {
      const action = calls.get(id);
      if (!action) return;
      calls.delete(id);
      const reply = parse(raw);
      if (reply.error) {
        const error = new Error(reply.error.message);
        error.code = reply.error.code;
        action.reject(error);
      } else {
        action.resolve(reply.value);
      }
    },
    clear() { calls.clear(); },
  };
}`;

interface Run {
  id: string;
  result: ReplResult;
}

let current: Run | undefined;

function send(message: WorkerMessage) {
  self.postMessage(message);
}

function errorText(context: QuickJSContext, handle: QuickJSHandle): string {
  const error: unknown = context.dump(handle);
  if (typeof error === 'object' && error !== null && 'message' in error)
    return String(error.message);
  return String(error);
}

function drainJobs(context: QuickJSContext) {
  const result = context.runtime.executePendingJobs();
  if (result.error) {
    const error = errorText(context, result.error);
    result.error.dispose();
    throw new Error(error);
  }
}

async function initialize() {
  const module = await newQuickJSWASMModuleFromVariant(variant);
  const context = module.newContext();
  context.runtime.setMemoryLimit(64 * 1024 * 1024);
  context.runtime.setMaxStackSize(1024 * 1024);

  const callBrowser = context.newFunction('send', (id, raw) => {
    if (!current) return;
    send({
      type: 'browser',
      runId: current.id,
      callId: context.getString(id),
      call: JSON.parse(context.getString(raw)) as BrowserCall,
    });
  });
  const emit = context.newFunction('emit', (kind, value, metadata) => {
    if (!current) return;
    if (context.getString(kind) === 'image') {
      current.result.content.push({
        type: 'image',
        data: context.getString(value),
        mimeType: context.getString(metadata),
      });
      return;
    }
    current.result.content.push({ type: 'text', text: context.getString(value) });
    const structured = context.getString(metadata);
    if (structured) {
      const value: unknown = JSON.parse(structured);
      if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
        current.result.structuredContent = value as Record<string, unknown>;
      }
    }
  });
  const factory = context.unwrapResult(context.evalCode(sdk));
  const controller = context.unwrapResult(
    context.callFunction(factory, context.undefined, callBrowser, emit),
  );
  const settle = context.getProp(controller, 'settle');
  const clear = context.getProp(controller, 'clear');
  controller.dispose();
  factory.dispose();
  callBrowser.dispose();
  emit.dispose();
  return { context, settle, clear };
}

async function evaluate(
  kernel: Awaited<ReturnType<typeof initialize>>,
  message: Extract<WorkerRequest, { type: 'eval' }>,
) {
  const { context, clear } = kernel;
  const run: Run = { id: message.runId, result: { content: [] } };
  current = run;
  let evaluation: QuickJSHandle | undefined;
  try {
    evaluation = context.unwrapResult(
      context.evalCode(`(async () => {\n${message.code}\n})()`, 'browser.repl.js'),
    );
    const settled = context.resolvePromise(evaluation);
    drainJobs(context);
    const result = await settled;
    if (result.error) {
      const message = errorText(context, result.error);
      result.error.dispose();
      throw new Error(message);
    }
    result.value.dispose();
  } catch (error) {
    run.result.isError = true;
    run.result.content.push({ type: 'text', text: errorDetails(error).message });
  } finally {
    evaluation?.dispose();
    current = undefined;
    context.unwrapResult(context.callFunction(clear, context.undefined)).dispose();
  }
  send({ type: 'result', runId: run.id, reply: { value: run.result } });
}

void initialize().then(
  (kernel) => {
    self.onmessage = (event: MessageEvent<WorkerRequest>) => {
      const message = event.data;
      if (message.type === 'eval') {
        void evaluate(kernel, message).catch((error: unknown) => {
          send({ type: 'result', runId: message.runId, reply: { error: errorDetails(error) } });
        });
        return;
      }
      if (current?.id !== message.runId) return;
      const { context, settle } = kernel;
      const id = context.newString(message.callId);
      const reply = context.newString(JSON.stringify(message.reply));
      try {
        context.unwrapResult(context.callFunction(settle, context.undefined, id, reply)).dispose();
        drainJobs(context);
      } catch (error) {
        throw new BrowserError('browser_runtime_error', errorDetails(error).message);
      } finally {
        id.dispose();
        reply.dispose();
      }
    };
    send({ type: 'ready' });
  },
  (error: unknown) => {
    send({ type: 'startup-error', error: errorDetails(error) });
  },
);
