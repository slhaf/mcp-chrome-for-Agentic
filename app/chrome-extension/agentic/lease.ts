import { closeCapabilities } from './capabilities';
import { runBrowserCall } from './browser-ops';
import { LeaseTabs } from './lease-tabs';
import { BrowserDevTools } from './devtools';
import {
  BrowserError,
  errorDetails,
  type BrowserMessage,
  type LeaseRequest,
  type OffscreenRequest,
  type ReplResult,
  type Reply,
} from './protocol';

const OFFSCREEN_PATH = 'offscreen.html';
const expired = () => new BrowserError('browser_lease_expired', 'The browser lease has ended.');
const busy = () =>
  new BrowserError('browser_busy', 'The browser already has an active lease or operation.');

interface Owner {
  endpointId: string;
  agentId?: string;
  browserId: string;
  send(message: object): void;
}

interface Run {
  id: string;
  operations: Set<Promise<unknown>>;
  cancellation: AbortController;
}

interface Lease {
  id: string;
  name: string;
  owner: Owner;
  devtools: BrowserDevTools;
  tabs: LeaseTabs;
  displayName?: string;
  idleMs: number;
  expiresAt: number;
  timer?: ReturnType<typeof setTimeout>;
  run?: Run;
  starting?: Promise<unknown>;
  resetting?: Promise<unknown>;
  stopping?: Promise<void>;
}

export class BrowserLease {
  private lease?: Lease;
  private offscreen?: Promise<void>;
  private offscreenPresent = false;

  constructor(private readonly onChange: () => void) {}

  get busy(): boolean {
    return this.lease !== undefined;
  }

  get displayName() {
    return this.lease?.displayName;
  }

  async init() {
    const contexts = await chrome.runtime.getContexts({
      contextTypes: [chrome.runtime.ContextType.OFFSCREEN_DOCUMENT],
      documentUrls: [chrome.runtime.getURL(OFFSCREEN_PATH)],
    });
    // A service worker restart loses the in-memory owner. Stop any previous worker.
    if (contexts.length) await chrome.offscreen.closeDocument();
  }

  private ensureOffscreen() {
    this.offscreen ??= chrome.offscreen
      .createDocument({
        url: OFFSCREEN_PATH,
        reasons: [chrome.offscreen.Reason.WORKERS],
        justification: 'Run the paired Agentic Browser REPL in an interruptible worker.',
      })
      .then(() => {
        this.offscreenPresent = true;
      })
      .catch((error: unknown) => {
        this.offscreen = undefined;
        throw error;
      });
    return this.offscreen;
  }

  private async ask<T>(request: OffscreenRequest): Promise<T> {
    const reply = await chrome.runtime.sendMessage<OffscreenRequest, Reply<T>>(request);
    if (!reply)
      throw new BrowserError('browser_runtime_error', 'The browser worker is unavailable.');
    if ('error' in reply) throw new BrowserError(reply.error.code, reply.error.message);
    return reply.value;
  }

  private async startWorker(lease: Lease) {
    await this.ensureOffscreen();
    if (lease.stopping) throw expired();
    await this.ask({
      to: 'agentic-offscreen',
      type: 'start',
      leaseId: lease.id,
      browserId: lease.owner.browserId,
    });
  }

  private async stopWorker(lease: Lease) {
    await this.offscreen;
    if (this.offscreenPresent)
      await this.ask<void>({ to: 'agentic-offscreen', type: 'stop', leaseId: lease.id });
  }

  private renew(lease: Lease) {
    clearTimeout(lease.timer);
    lease.timer = undefined;
    lease.expiresAt = Date.now() + lease.idleMs;
    if (lease.run || lease.starting || lease.resetting || lease.stopping) return;
    lease.timer = setTimeout(() => this.end(lease), lease.idleMs);
  }

  checkIdle() {
    const lease = this.lease;
    if (
      lease &&
      !lease.run &&
      !lease.starting &&
      !lease.resetting &&
      !lease.stopping &&
      Date.now() >= lease.expiresAt
    ) {
      void this.end(lease);
    }
  }

  ownerDisconnected(owner: Owner) {
    if (this.lease?.owner === owner) void this.end(this.lease);
  }

  private end(lease: Lease, explicitRelease = false): Promise<void> {
    if (lease.stopping) return lease.stopping;
    lease.run?.cancellation.abort(expired());
    clearTimeout(lease.timer);
    lease.stopping = (async () => {
      // The offscreen page might already have been removed by Chrome.
      try {
        await this.stopWorker(lease);
      } catch {
        if (this.offscreenPresent) {
          this.offscreen = undefined;
          this.offscreenPresent = false;
          await chrome.offscreen.closeDocument().catch(() => {});
        }
      } finally {
        await Promise.allSettled(lease.run?.operations ?? []);
        try {
          await closeCapabilities(lease.devtools);
          await lease.tabs.finish(explicitRelease, (id) => lease.devtools.removeTab(id));
        } finally {
          await lease.devtools.close();
          this.lease = undefined;
          lease.owner.send({ type: 'leaseEnded', leaseId: lease.id });
          this.onChange();
        }
      }
    })();
    return lease.stopping;
  }

  execute(owner: Owner, request: LeaseRequest): Promise<object> {
    this.checkIdle();
    return this.handle(owner, request);
  }

  private async handle(owner: Owner, request: LeaseRequest): Promise<object> {
    const lease = this.lease;
    if (request.type === 'acquire') {
      if (lease) {
        if (lease.stopping || lease.owner !== owner || lease.name !== request.name) throw busy();
        await lease.starting;
        if (lease.stopping) throw expired();
        lease.idleMs = request.idleTimeoutSeconds * 1000;
        this.renew(lease);
        return { leaseId: lease.id };
      }
      const newLease: Lease = {
        id: crypto.randomUUID(),
        name: request.name,
        owner,
        devtools: new BrowserDevTools(),
        tabs: new LeaseTabs(owner.endpointId, owner.agentId!, request.name),
        idleMs: request.idleTimeoutSeconds * 1000,
        expiresAt: 0,
      };
      this.lease = newLease;
      newLease.starting = Promise.all([this.startWorker(newLease), newLease.tabs.restore()]);
      this.onChange();
      try {
        await newLease.starting;
        if (newLease.stopping) throw expired();
        return { leaseId: newLease.id };
      } catch (error) {
        await this.end(newLease);
        throw error;
      } finally {
        newLease.starting = undefined;
        this.renew(newLease);
      }
    }
    if (!lease || lease.stopping || lease.owner !== owner || lease.id !== request.leaseId)
      throw expired();
    if (request.type === 'release') {
      await this.end(lease, true);
      return { released: true };
    }
    if (lease.run || lease.starting || lease.resetting) throw busy();
    clearTimeout(lease.timer);
    if (request.type === 'reset') {
      lease.resetting = this.stopWorker(lease).then(() => this.startWorker(lease));
      try {
        await lease.resetting;
        if (lease.stopping) throw expired();
        return {};
      } finally {
        lease.resetting = undefined;
        this.renew(lease);
      }
    }

    const run: Run = {
      id: crypto.randomUUID(),
      operations: new Set(),
      cancellation: new AbortController(),
    };
    lease.run = run;
    const startedAt = Date.now();
    try {
      await this.ensureOffscreen();
      const timeoutMs = request.timeoutMs - (Date.now() - startedAt);
      if (lease.stopping) throw expired();
      if (timeoutMs <= 0)
        throw new BrowserError('browser_repl_timeout', 'The browser REPL timed out.');
      const result = await this.ask<ReplResult>({
        to: 'agentic-offscreen',
        type: 'eval',
        browserId: owner.browserId,
        leaseId: lease.id,
        runId: run.id,
        code: request.code,
        timeoutMs,
      });
      if (lease.stopping) throw expired();
      return result;
    } finally {
      run.cancellation.abort(expired());
      await Promise.allSettled(run.operations);
      lease.run = undefined;
      this.renew(lease);
    }
  }

  receive(message: BrowserMessage, sender: chrome.runtime.MessageSender): Promise<Reply<unknown>> {
    const lease = this.lease;
    const run = lease?.run;
    if (
      sender.id !== chrome.runtime.id ||
      sender.url !== chrome.runtime.getURL(OFFSCREEN_PATH) ||
      lease?.id !== message.leaseId ||
      !run ||
      run.cancellation.signal.aborted ||
      run.id !== message.runId
    ) {
      return Promise.resolve({ error: errorDetails(expired()) });
    }
    const call = message.call;
    const operation =
      call.op === 'session.name'
        ? Promise.resolve().then(() => {
            lease.displayName = call.name;
            this.onChange();
          })
        : runBrowserCall(call, lease.devtools, run.cancellation.signal, lease.tabs);
    run.operations.add(operation);
    return operation
      .then(
        (value) => ({ value }),
        (error: unknown) => ({ error: errorDetails(error) }),
      )
      .finally(() => {
        run.operations.delete(operation);
      });
  }
}
