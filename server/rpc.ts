import { resolveSourceHints } from './source/resolve.ts';
import { selectionSelectors } from './selection-store.ts';
import type {Sessions} from './sessions.ts';
import type {BrowserBridge} from './browser.ts';
import type {Store} from './store.ts';

export function createRpc({ sessions, browser, store }:{sessions:Sessions;browser:BrowserBridge;store:Store}) {
  async function rpc(session:string, method:string, args:Record<string,unknown>) {
    sessions.get(session);
    if (method === 'skills') return { skills: sessions.get(session).skills };
    if (method === 'selections') return browser.selections(session);
    if (method === 'selection' || method === 'get_selection') {
      const selectors = selectionSelectors(args);
      const selected = await Promise.all(
        selectors.map((selector) => browser.selection(session, selector)),
      );
      if (selected.some((item) => item.id !== selected[0].id))
        throw new Error('Selection identifiers refer to different attachments.');
      return selected[0];
    }
    if (method === 'get_status') {
      const s = sessions.get(session),
        tab = s.tabId===null ? undefined : browser.tabs.get(s.tabId);
      return { connected: !!browser.peer && !!tab, tab: tab || null };
    }
    const operations: Readonly<Partial<Record<string,string>>> = {
      get_page_map: 'grid',
      take_screenshot: 'shot',
      capture_animation_frames: 'frames',
      reload_page: 'refresh',
      execute_js: 'execute_js',
      inspect_element: 'inspect',
      get_component_tree: 'component',
      get_matched_styles: 'styles',
      click_element: 'interaction',
      fill_input: 'interaction',
      scroll_to: 'interaction',
    };
    const operation=Object.hasOwn(operations,method) ? operations[method] : undefined;
    if (!operation) throw new Error('Unknown Piko method.');
    if (method === 'execute_js' && (typeof args.code !== 'string' || args.code.length > 20000))
      throw new Error('Invalid JavaScript.');
    const result = await browser.call(session, operation, {
      ...args,
      ...(operation === 'interaction' ? { operation: method } : {}),
    });
    return operation === 'component'
      ? resolveSourceHints(store.project(sessions.get(session).projectId).path, result)
      : result;
  }
  return rpc;
}
