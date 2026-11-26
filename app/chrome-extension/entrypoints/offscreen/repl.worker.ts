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

import sdk from '../../agentic/sdk/browser.js?raw';
import inputSdk from '../../agentic/sdk/input.js?raw';
import capabilitiesSdk from '../../agentic/sdk/capabilities.js?raw';
import playwrightSdk from '../../agentic/sdk/playwright.js?raw';

// QuickJS global async scripts support top-level await and retain global lexical bindings.
const JS_EVAL_FLAG_ASYNC = 1 << 7;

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
  const fromBase64 = context.newFunction('fromBase64', (data) => {
    const raw = atob(context.getString(data));
    return context.newArrayBuffer(
      Uint8Array.from(raw, (character) => character.charCodeAt(0)).buffer,
    );
  });
  const outputBytes = context.newFunction('outputBytes', (buffer, offset, length) => {
    if (!current) return;
    const handle = context.getArrayBuffer(buffer);
    try {
      const start = context.getNumber(offset);
      const bytes = handle.value.subarray(start, start + context.getNumber(length));
      let mimeType: string;
      if (bytes[0] === 0xff && bytes[1] === 0xd8) mimeType = 'image/jpeg';
      else if (bytes[0] === 0x89 && bytes[1] === 0x50) mimeType = 'image/png';
      else if (bytes[0] === 0x47 && bytes[1] === 0x49) mimeType = 'image/gif';
      else if (bytes[0] === 0x52 && bytes[8] === 0x57) mimeType = 'image/webp';
      else throw new TypeError('Unknown image format');
      const chunks: string[] = [];
      for (let i = 0; i < bytes.length; i += 0x8000)
        chunks.push(String.fromCharCode(...bytes.subarray(i, i + 0x8000)));
      current.result.content.push({ type: 'image', mimeType, data: btoa(chunks.join('')) });
    } finally {
      handle.dispose();
    }
  });
  const factory = context.unwrapResult(context.evalCode(sdk));
  const browserId = context.newString(self.name);
  const modules = [inputSdk, capabilitiesSdk, playwrightSdk].map((source) =>
    context.unwrapResult(context.evalCode(source)),
  );
  const controller = context.unwrapResult(
    context.callFunction(
      factory,
      context.undefined,
      callBrowser,
      emit,
      fromBase64,
      outputBytes,
      browserId,
      ...modules,
    ),
  );
  const settle = context.getProp(controller, 'settle');
  const clear = context.getProp(controller, 'clear');
  controller.dispose();
  for (const module of modules) module.dispose();
  browserId.dispose();
  factory.dispose();
  callBrowser.dispose();
  emit.dispose();
  fromBase64.dispose();
  outputBytes.dispose();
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
      context.evalCode(message.code, 'browser.repl.js', JS_EVAL_FLAG_ASYNC),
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
