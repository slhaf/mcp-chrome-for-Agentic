import ReplWorker from './repl.worker?worker';
import {
  BrowserError,
  errorDetails,
  type BrowserMessage,
  type OffscreenRequest,
  type ReplResult,
  type Reply,
  type WorkerMessage,
  type WorkerRequest,
} from '../../agentic/protocol';

interface ActiveRun {
  id: string;
  timer: ReturnType<typeof setTimeout>;
  finish(reply: Reply<ReplResult>): void;
}

interface Kernel {
  leaseId: string;
  worker: Worker;
  ready: Promise<void>;
  finishStartup(error?: BrowserError): void;
  run?: ActiveRun;
}

let kernel: Kernel | undefined;

function stop(target: Kernel, error: BrowserError) {
  target.worker.terminate();
  kernel = undefined;
  target.finishStartup(error);
  if (target.run) {
    clearTimeout(target.run.timer);
    target.run.finish({ error: errorDetails(error) });
  }
}

function start(leaseId: string, browserId: string): Kernel {
  const worker = new ReplWorker({ name: browserId });
  let finishStartup!: Kernel['finishStartup'];
  const ready = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      stop(
        target,
        new BrowserError('browser_runtime_error', 'The browser REPL worker did not start.'),
      );
    }, 10_000);
    finishStartup = (error) => {
      clearTimeout(timer);
      if (error) reject(error);
      else resolve();
    };
  });
  const target: Kernel = { leaseId, worker, ready, finishStartup };
  worker.onmessage = (event: MessageEvent<WorkerMessage>) => {
    const message = event.data;
    if (kernel !== target) return;
    if (message.type === 'ready') {
      target.finishStartup();
      return;
    }
    if (message.type === 'startup-error') {
      stop(target, new BrowserError(message.error.code, message.error.message));
      return;
    }
    const run = target.run;
    if (!run || run.id !== message.runId) return;
    if (message.type === 'result') {
      clearTimeout(run.timer);
      target.run = undefined;
      run.finish(message.reply);
      return;
    }
    const respond = (reply: Reply<unknown>) => {
      if (kernel === target && target.run === run) {
        const response: WorkerRequest = {
          type: 'response',
          runId: run.id,
          callId: message.callId,
          reply,
        };
        worker.postMessage(response);
      }
    };
    const request: BrowserMessage = {
      to: 'agentic-background',
      leaseId,
      runId: run.id,
      call: message.call,
    };
    void chrome.runtime.sendMessage(request).then(
      (reply: Reply<unknown> | undefined) =>
        respond(
          reply ?? { error: errorDetails(new Error('The browser background is unavailable.')) },
        ),
      (error: unknown) => respond({ error: errorDetails(error) }),
    );
  };
  worker.onerror = () => {
    if (kernel === target)
      stop(
        target,
        new BrowserError('browser_runtime_error', 'The browser REPL worker stopped unexpectedly.'),
      );
  };
  return target;
}

async function handle(message: OffscreenRequest, sendResponse: (reply: Reply<unknown>) => void) {
  if (message.type === 'stop') {
    if (kernel?.leaseId === message.leaseId) {
      stop(kernel, new BrowserError('browser_lease_expired', 'The browser worker was stopped.'));
    }
    sendResponse({ value: null });
    return;
  }
  const startedAt = Date.now();
  const target = (kernel ??= start(message.leaseId, message.browserId));
  if (target.leaseId !== message.leaseId)
    throw new BrowserError('browser_busy', 'The browser REPL already has an active lease.');
  await target.ready;
  if (kernel !== target)
    throw new BrowserError('browser_lease_expired', 'The browser worker was stopped.');
  if (message.type === 'start') {
    sendResponse({ value: null });
    return;
  }
  if (target.run)
    throw new BrowserError('browser_busy', 'The browser REPL already has an active operation.');
  const timeoutMs = message.timeoutMs - (Date.now() - startedAt);
  if (timeoutMs <= 0) throw new BrowserError('browser_repl_timeout', 'The browser REPL timed out.');
  const timer = setTimeout(() => {
    stop(
      target,
      new BrowserError(
        'browser_repl_timeout',
        'The browser REPL timed out. The JavaScript context was cleared.',
      ),
    );
  }, timeoutMs);
  target.run = { id: message.runId, timer, finish: sendResponse };
  const request: WorkerRequest = { type: 'eval', runId: message.runId, code: message.code };
  target.worker.postMessage(request);
}

chrome.runtime.onMessage.addListener((message: OffscreenRequest, sender, sendResponse) => {
  if (message?.to !== 'agentic-offscreen' || sender.id !== chrome.runtime.id || sender.tab) return;
  void handle(message, sendResponse).catch((error: unknown) =>
    sendResponse({ error: errorDetails(error) }),
  );
  return true;
});
