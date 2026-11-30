import { isRecord, errorMessage } from '../../shared/value.ts';
import type { BrowserBridge } from '../browser.ts';
import type { SourceCheck } from '../../shared/source.ts';
import { createHash } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { resolveSourceHints } from './resolve.ts';

export function decodeSourceMarker(value: unknown, precision = 'source-element') {
  if (typeof value !== 'string' || value.length > 4000) return null;
  try {
    const m: unknown = JSON.parse(decodeURIComponent(value));
    if (
      !isRecord(m) ||
      m.v !== 1 ||
      typeof m.file !== 'string' ||
      m.file.length > 2000 ||
      typeof m.project !== 'string' ||
      !/^[a-f0-9]{20}$/.test(m.project) ||
      typeof m.hash !== 'string' ||
      !/^[a-f0-9]{20}$/.test(m.hash) ||
      typeof m.line !== 'number' ||
      !Number.isInteger(m.line) ||
      typeof m.column !== 'number' ||
      !Number.isInteger(m.column) ||
      m.line < 1 ||
      m.column < 1
    )
      return null;
    return {
      name: String(m.tag || 'Source element').slice(0, 100),
      source: {
        file: m.file,
        line: m.line,
        column: m.column,
        projectId: m.project,
        contentHash: m.hash,
        precision,
      },
    };
  } catch {
    return null;
  }
}

type SourcePageBrowser = Pick<BrowserBridge, 'callTab'> & {
  peer: object | null;
  tabs: ReadonlyMap<number, { url?: string; boundOrigin?: string | null }>;
};

export async function checkSourcePage(
  browser: SourcePageBrowser,
  root: string,
  tabId?: number,
): Promise<SourceCheck & { matched?: number; documentId?: unknown }> {
  const unavailable = (message: string): SourceCheck => ({
    state: 'unavailable',
    message,
    checkedAt: new Date().toISOString(),
  });
  if (tabId === undefined || !Number.isInteger(tabId) || tabId < 1 || !browser.peer)
    return unavailable('Open Piko on your app tab, then check again.');
  const tab = browser.tabs.get(tabId);
  if (!tab) return unavailable('Open Piko on your app tab, then check again.');
  if (!tab.url || !/^https?:/.test(tab.url))
    return unavailable('Open the running development app on an HTTP(S) page.');
  try {
    if (tab.boundOrigin && new URL(tab.url).origin !== tab.boundOrigin)
      return unavailable('This tab changed sites. Bind it again with the Piko toolbar button.');
  } catch {
    return unavailable('The app page URL is unavailable.');
  }
  root = await realpath(root);
  const projectId = createHash('sha256').update(root).digest('hex').slice(0, 20);
  try {
    const snapshot = await browser.callTab(tabId, 'source');
    if (browser.tabs.get(tabId) !== tab || !browser.peer)
      return unavailable('The page changed during the check. Try again.');
    if (
      !isRecord(snapshot) ||
      snapshot.readyState !== 'complete' ||
      !Array.isArray(snapshot.markers)
    )
      return unavailable('The app page is still loading. Check again once it is ready.');
    const markers = snapshot.markers
      .slice(0, 80)
      .map((v) => decodeSourceMarker(v))
      .filter((marker) => marker !== null);
    const candidates = markers.filter((o) => o.source.projectId === projectId).slice(0, 16);
    const result = await resolveSourceHints(root, { owners: candidates });
    // Re-read metadata after disk verification: HMR/navigation may have superseded the markers.
    const latest = await browser.callTab(tabId, 'source');
    if (
      browser.tabs.get(tabId) !== tab ||
      !isRecord(latest) ||
      latest.documentId !== snapshot.documentId ||
      latest?.revision !== snapshot.revision
    )
      return unavailable('The page changed during the check. Try again.');
    const verified = (result.owners || []).filter(
      (owner) =>
        isRecord(owner) &&
        isRecord(owner.source) &&
        owner.source.resolution === 'verified-template-location',
    );
    if (result.editTarget?.exact)
      return {
        state: 'connected',
        message:
          'Current page source information matches this project. Individual elements are checked separately.',
        checkedAt: new Date().toISOString(),
        matched: verified.length,
        documentId: snapshot.documentId,
      };
    if (snapshot.truncated || markers.filter((o) => o.source.projectId === projectId).length > 16)
      return unavailable(
        'The source sample could not be fully verified. Check a specific element or try again.',
      );
    return {
      state: 'missing',
      checkedAt: new Date().toISOString(),
      message: candidates.length
        ? 'Source information is stale or cannot be matched to the current project files. Reload the app and check again.'
        : markers.length
          ? 'The page source information belongs to a different project.'
          : 'No matching source information was found on this page. Start with the project command, reload, then check again.',
    };
  } catch (error) {
    return unavailable(errorMessage(error));
  }
}
