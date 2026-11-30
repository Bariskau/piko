// Messages exchanged between the side panel and the extension service worker.

/** The local Piko service, as answered by the CLI's native host. */
export interface ServiceConnection {
  origin: string;
  token: string;
}

/** Panel -> worker, one-shot (`chrome.runtime.sendMessage`). Answered with `ConnectReply`. */
export interface ConnectRequest {
  type: 'connect';
  tabId: number;
}
export type ConnectReply = ServiceConnection | { error: string };

/** Worker -> panel over the long-lived `piko-panel` port. */
export interface ServiceConnectionMessage extends ServiceConnection {
  type: 'service-connection';
}
export interface ServiceStatusMessage {
  type: 'service-status';
  error?: string;
}
export type PanelPortMessage = ServiceConnectionMessage | ServiceStatusMessage;

export const PANEL_PORT = 'piko-panel';
declare const __PIKO_DEV__: boolean;
export const developmentBuild = typeof __PIKO_DEV__ !== 'undefined' && __PIKO_DEV__;
export const NATIVE_HOST = developmentBuild ? 'local.piko.dev' : 'local.piko.cli';
