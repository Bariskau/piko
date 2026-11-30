import { PANEL_PORT, developmentBuild } from '../messages.ts';
import type { ConnectRequest, ServiceConnection } from '../messages.ts';

/** The shell command that starts the local Piko service. Shown, and copyable, while offline. */
export const START_COMMAND = developmentBuild ? 'npm run dev' : 'piko';
export const OFFLINE_TITLE = 'Piko is offline';
export const OFFLINE_HINT =
  'Run `' + START_COMMAND + '` in a terminal to start it. This panel reconnects automatically.';
export const RETRY_MIN_MS = 1000;
export const RETRY_MAX_MS = 10000;

export function errorText(error: unknown): string {
  const message =
    typeof error === 'object' && error !== null && 'message' in error ? error.message : error;
  return String(message || 'Piko is unavailable.');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

// Only a loopback HTTP origin and a hex token are ever accepted as the service to talk to.
export function validConnection(connection: unknown): ServiceConnection {
  const origin = isRecord(connection) ? connection.origin : undefined,
    token = isRecord(connection) ? connection.token : undefined;
  if (
    typeof origin !== 'string' ||
    !/^http:\/\/127\.0\.0\.1:\d+$/.test(origin) ||
    typeof token !== 'string' ||
    !/^[0-9a-f]+$/i.test(token)
  )
    throw new Error('Piko returned an invalid local connection.');
  return { origin, token };
}

export interface ConnectionState {
  /** The last valid service connection. Kept while the service is briefly unreachable. */
  connection: ServiceConnection | null;
  /** Counts real connection changes (origin or token); the app is rebuilt once per change. */
  generation: number;
  /** Whether the service is reachable right now. */
  connected: boolean;
  /** Why the service is unreachable, or '' when connected. Never contains the token. */
  message: string;
}

export interface PanelPort {
  onMessage: { addListener(listener: (message: unknown) => void): void };
  onDisconnect: { addListener(listener: () => void): void };
  disconnect?: () => void;
}
export interface PanelRuntime {
  connect(info: { name: string }): PanelPort;
  sendMessage(message: ConnectRequest): Promise<unknown>;
  lastError?: unknown;
}
export interface PanelTimers {
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: never): void;
}
export interface ServiceConnectionOptions {
  runtime: PanelRuntime;
  tabId: number;
  update: (state: ConnectionState) => void;
  timers?: {
    setTimeout(callback: () => void, ms: number): unknown;
    clearTimeout(handle?: unknown): void;
  };
}

const browserTimers: NonNullable<ServiceConnectionOptions['timers']> = {
  setTimeout: (callback, ms) => globalThis.setTimeout(callback, ms),
  clearTimeout: (handle) => {
    if (typeof handle === 'number') globalThis.clearTimeout(handle);
  },
};

// Connects the side panel to the local service through the extension's existing native-messaging
// handshake. While the service is offline it keeps asking, backing off from one to ten seconds,
// so starting `piko` is all the user has to do. `generation` changes only when origin or token
// really change, so status updates never rebuild the terminal. A port update that arrives before
// the initial reply is newer and wins. `update` receives a copy of the state after every change.
export function createServiceConnection({
  runtime,
  tabId,
  update,
  timers = browserTimers,
}: ServiceConnectionOptions) {
  const state: ConnectionState = {
    connection: null,
    generation: 0,
    connected: false,
    message: 'Connecting to Piko…',
  };
  let port: PanelPort | null = null,
    portRetry: unknown = null,
    connectRetry: unknown = null,
    delay = RETRY_MIN_MS,
    asking = false,
    disposed = false;
  const emit = (patch: Partial<ConnectionState>) => {
    Object.assign(state, patch);
    if (!disposed) update({ ...state });
  };

  function install(connection: unknown) {
    const next = validConnection(connection);
    const patch: Partial<ConnectionState> = { connected: true, message: '' };
    if (state.connection?.origin !== next.origin || state.connection?.token !== next.token) {
      patch.connection = next;
      patch.generation = state.generation + 1;
    }
    timers.clearTimeout(connectRetry);
    connectRetry = null;
    delay = RETRY_MIN_MS;
    emit(patch);
  }
  function offline(message: string) {
    emit({ connected: false, message });
    scheduleConnect();
  }
  function scheduleConnect() {
    timers.clearTimeout(connectRetry);
    if (disposed) return;
    connectRetry = timers.setTimeout(() => {
      connectRetry = null;
      void connect();
    }, delay);
    delay = Math.min(delay * 2, RETRY_MAX_MS);
  }
  function onMessage(message: unknown) {
    if (!isRecord(message)) return;
    if (message.type === 'service-connection') {
      try {
        install(message);
      } catch (error) {
        offline(errorText(error));
      }
    } else if (message.type === 'service-status') {
      offline(message.error ? errorText(message.error) : 'Reconnecting to Piko…');
    }
  }
  function schedulePort() {
    timers.clearTimeout(portRetry);
    if (!disposed) portRetry = timers.setTimeout(openPort, RETRY_MIN_MS);
  }
  function openPort() {
    if (disposed) return;
    let next: PanelPort;
    try {
      next = runtime.connect({ name: PANEL_PORT });
    } catch {
      schedulePort();
      return;
    }
    port = next;
    next.onMessage.addListener(onMessage);
    // The extension service worker can restart; reattach so later reconnects still arrive.
    next.onDisconnect.addListener(() => {
      void runtime.lastError;
      port = null;
      schedulePort();
    });
  }
  async function connect() {
    if (disposed || asking) return;
    asking = true;
    try {
      const result = await runtime.sendMessage({ type: 'connect', tabId });
      if (disposed || state.connected) return;
      if (!isRecord(result) || result.error)
        throw new Error(
          isRecord(result) && result.error ? errorText(result.error) : 'Piko did not answer.',
        );
      install(result);
    } catch (error) {
      if (!disposed && !state.connected) offline(errorText(error));
    } finally {
      asking = false;
    }
  }

  return {
    state,
    start() {
      openPort();
      return connect();
    },
    /** Asks again immediately (the offline screen's "retry now"), restarting the backoff. */
    retryNow() {
      timers.clearTimeout(connectRetry);
      connectRetry = null;
      delay = RETRY_MIN_MS;
      return connect();
    },
    dispose() {
      disposed = true;
      timers.clearTimeout(portRetry);
      timers.clearTimeout(connectRetry);
      port?.disconnect?.();
      port = null;
    },
  };
}

export type ServiceConnectionController = ReturnType<typeof createServiceConnection>;
