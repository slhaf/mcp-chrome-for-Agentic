export type ConsoleLogLevel = 'debug' | 'info' | 'log' | 'warn' | 'error';

export interface ConsoleLogOptions {
  filter?: string;
  levels?: ConsoleLogLevel[];
  limit: number;
}

export interface ConsoleLogEntry {
  level: ConsoleLogLevel;
  message: string;
  timestamp: string;
  url?: string;
}

interface ConsoleValue {
  type: string;
  value?: unknown;
  description?: string;
}

interface ConsoleEvent {
  type: string;
  args?: ConsoleValue[];
  stackTrace?: { callFrames: { url: string }[] };
}

interface ExceptionEvent {
  exceptionDetails?: {
    exception?: ConsoleValue;
    text?: string;
    url?: string;
  };
}

const MAX_ENTRIES = 500;

export class ConsoleLogBuffer {
  private readonly entries: ConsoleLogEntry[] = [];

  receive(method: string, params?: object): void {
    if (!params) return;

    let level: ConsoleLogLevel = 'log';
    let message: string;
    let url: string | undefined;
    if (method === 'Runtime.consoleAPICalled') {
      const event = params as ConsoleEvent;
      switch (event.type) {
        case 'debug':
        case 'info':
        case 'error':
          level = event.type;
          break;
        case 'warning':
        case 'warn':
          level = 'warn';
          break;
      }
      message = (event.args ?? [])
        .map((arg) => {
          if (arg.type === 'string') return String(arg.value ?? '');
          if (arg.value !== undefined) return String(arg.value);
          return arg.description ?? '[object]';
        })
        .join(' ');
      url = event.stackTrace?.callFrames[0]?.url;
    } else if (method === 'Runtime.exceptionThrown') {
      const { exceptionDetails } = params as ExceptionEvent;
      if (!exceptionDetails) return;
      const { exception, text, url: source } = exceptionDetails;
      level = 'error';
      message =
        typeof exception?.value === 'string'
          ? exception.value
          : (exception?.description ?? text ?? 'Uncaught exception');
      url = source;
    } else {
      return;
    }

    this.entries.push({
      level,
      message,
      timestamp: new Date().toISOString(),
      ...(url ? { url } : {}),
    });
    if (this.entries.length > MAX_ENTRIES) this.entries.shift();
  }

  read({ filter, levels, limit }: ConsoleLogOptions): ConsoleLogEntry[] {
    return this.entries
      .filter(
        (entry) =>
          (!filter || entry.message.includes(filter)) && (!levels || levels.includes(entry.level)),
      )
      .slice(-limit);
  }
}
