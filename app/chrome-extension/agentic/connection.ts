import { BrowserLease } from './lease';
import {
  API_VERSION,
  MAX_WIRE_BYTES,
  errorDetails,
  type BrowserSettings,
  type Endpoint,
  type EndpointStatus,
  type LeaseRequest,
} from './protocol';

const HEARTBEAT_MS = 20_000;
const CONNECT_TIMEOUT_MS = 10_000;
const MAX_TIMER_MS = 2_147_483_647;

function parseRequest(message: Record<string, unknown>): LeaseRequest | undefined {
  const { type, requestId, leaseId, name, idleTimeoutSeconds, code, timeoutMs } = message;
  if (typeof requestId !== 'string' || !requestId) return;
  if (
    type === 'acquire' &&
    typeof name === 'string' &&
    name.trim() &&
    typeof idleTimeoutSeconds === 'number' &&
    Number.isSafeInteger(idleTimeoutSeconds) &&
    idleTimeoutSeconds > 0 &&
    idleTimeoutSeconds * 1000 <= MAX_TIMER_MS
  ) {
    return { type, requestId, name, idleTimeoutSeconds };
  }
  if (typeof leaseId !== 'string' || !leaseId) return;
  if (type === 'reset' || type === 'release') return { type, requestId, leaseId };
  if (
    type === 'repl' &&
    typeof code === 'string' &&
    typeof timeoutMs === 'number' &&
    Number.isSafeInteger(timeoutMs) &&
    timeoutMs > 0 &&
    timeoutMs <= MAX_TIMER_MS
  ) {
    return { type, requestId, leaseId, code, timeoutMs };
  }
}

interface Peer {
  endpointId: string;
  browserId: string;
  socket: WebSocket;
  send(message: object | string): void;
  welcomeTimer?: ReturnType<typeof setTimeout>;
  heartbeat?: ReturnType<typeof setInterval>;
  awaitingPong: boolean;
  agentId?: string;
}

export class AgentConnection {
  status: EndpointStatus = { state: 'connecting' };
  private peer?: Peer;
  private retry?: ReturnType<typeof setTimeout>;
  private retryMs = 1_000;

  constructor(
    readonly endpoint: Endpoint,
    readonly browser: Required<Pick<BrowserSettings, 'browserId' | 'browserName'>>,
    private readonly lease: BrowserLease,
    private readonly onChange: () => void,
  ) {}

  open() {
    if (this.peer || this.retry) return;
    let socket: WebSocket;
    try {
      socket = new WebSocket(this.endpoint.url);
    } catch {
      this.setStatus({ state: 'offline', error: 'Invalid WebSocket endpoint.' });
      return;
    }
    const peer: Peer = {
      endpointId: this.endpoint.id,
      browserId: this.browser.browserId,
      socket,
      awaitingPong: false,
      send: (message) => {
        if (this.peer === peer && socket.readyState === WebSocket.OPEN)
          socket.send(typeof message === 'string' ? message : JSON.stringify(message));
      },
    };
    this.peer = peer;
    this.setStatus({ state: 'connecting' });
    peer.welcomeTimer = setTimeout(
      () => this.disconnected(peer, 'Agentic did not complete pairing.'),
      CONNECT_TIMEOUT_MS,
    );
    socket.onopen = () =>
      peer.send({
        type: 'hello',
        token: this.endpoint.token,
        ...this.browser,
        apiVersion: API_VERSION,
        extensionVersion: chrome.runtime.getManifest().version,
      });
    socket.onmessage = (event: MessageEvent) => this.receive(peer, event.data);
    socket.onclose = () => this.disconnected(peer, 'The Agentic connection closed.');
    socket.onerror = () => this.disconnected(peer, 'Could not reach the Agentic endpoint.');
  }

  publishBusy() {
    if (this.peer?.agentId) this.peer.send({ type: 'status', busy: this.lease.busy });
  }

  close() {
    clearTimeout(this.retry);
    this.retry = undefined;
    if (this.peer) this.drop(this.peer);
  }

  private setStatus(status: EndpointStatus) {
    this.status = status;
    this.onChange();
  }

  private drop(peer: Peer) {
    this.peer = undefined;
    clearTimeout(peer.welcomeTimer);
    clearInterval(peer.heartbeat);
    peer.socket.close();
    this.lease.ownerDisconnected(peer);
  }

  private disconnected(peer: Peer, message: string) {
    if (this.peer !== peer) return;
    this.drop(peer);
    this.setStatus({ state: 'offline', error: message });
    this.retry = setTimeout(() => {
      this.retry = undefined;
      this.open();
    }, this.retryMs);
    this.retryMs = Math.min(this.retryMs * 2, 15_000);
  }

  private receive(peer: Peer, data: unknown) {
    if (this.peer !== peer || typeof data !== 'string') return;
    let message: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(data);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
      message = parsed as Record<string, unknown>;
    } catch {
      this.disconnected(peer, 'Agentic sent an invalid message.');
      return;
    }
    if (!peer.agentId) {
      if (message.type === 'error') {
        const error = message.error as { message?: unknown } | undefined;
        this.disconnected(
          peer,
          typeof error?.message === 'string' ? error.message : 'Agentic rejected pairing.',
        );
        return;
      }
      if (
        message.type !== 'welcome' ||
        message.apiVersion !== API_VERSION ||
        typeof message.agentId !== 'string' ||
        !message.agentId
      ) {
        this.disconnected(peer, 'Agentic sent an invalid pairing response.');
        return;
      }
      clearTimeout(peer.welcomeTimer);
      peer.agentId = message.agentId;
      this.retryMs = 1_000;
      peer.heartbeat = setInterval(() => {
        if (peer.awaitingPong) {
          this.disconnected(peer, 'The Agentic connection stopped responding.');
          return;
        }
        peer.awaitingPong = true;
        peer.send({ type: 'ping' });
      }, HEARTBEAT_MS);
      this.setStatus({ state: 'online', agentId: peer.agentId });
      this.publishBusy();
      return;
    }
    if (message.type === 'pong') {
      peer.awaitingPong = false;
      return;
    }
    const request = parseRequest(message);
    if (!request) {
      if (typeof message.requestId === 'string')
        peer.send({
          type: 'result',
          requestId: message.requestId,
          error: { code: 'browser_invalid_request', message: 'The browser request is invalid.' },
        });
      return;
    }
    void this.lease.execute(peer, request).then(
      (result) => {
        const payload = JSON.stringify({ type: 'result', requestId: request.requestId, result });
        if (new TextEncoder().encode(payload).byteLength <= MAX_WIRE_BYTES) {
          peer.send(payload);
        } else {
          peer.send({
            type: 'result',
            requestId: request.requestId,
            error: {
              code: 'browser_result_too_large',
              message:
                'The browser result exceeds the WebSocket limit. Use a smaller capture or return fewer images.',
            },
          });
        }
      },
      (error: unknown) =>
        peer.send({ type: 'result', requestId: request.requestId, error: errorDetails(error) }),
    );
  }
}
