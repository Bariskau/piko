import serializer from '@xterm/addon-serialize';
import type {Terminal} from '@xterm/headless';

// Mouse report encodings xterm keeps apart from the tracking mode. Only the
// last one set is active; resetting either returns to the legacy encoding.
const ENCODINGS = new Map([
  [1006, '\x1b[?1006h'],
  [1016, '\x1b[?1016h'],
]);

// @xterm/addon-serialize 0.14 restores mouse tracking (?1000/1002/1003) but not
// its SGR (?1006) or SGR-pixel (?1016) encoding, so a replayed browser terminal
// would report the wheel in legacy bytes. Watch the same parser dispatches xterm
// applies itself (DECSET/DECRST and RIS). Every hook returns false, so xterm's
// own handler still runs and the screen is never written or queried.
export class ScreenSnapshot {
  readonly addon=new serializer.SerializeAddon();
  encoding='';
  constructor(screen:Terminal) {
    screen.loadAddon(this.addon);
    const mode = (set:boolean) => (params:(number|number[])[]) => {
      // Subparameters arrive as arrays; xterm only matches top-level numbers.
      for (const p of params) {
        const encoding=typeof p==='number' ? ENCODINGS.get(p) : undefined;
        if(encoding) this.encoding=set ? encoding : '';
      }
      return false;
    };
    screen.parser.registerCsiHandler({ prefix: '?', final: 'h' }, mode(true));
    screen.parser.registerCsiHandler({ prefix: '?', final: 'l' }, mode(false));
    screen.parser.registerEscHandler({ final: 'c' }, () => {
      this.encoding = '';
      return false;
    });
  }
  serialize(options?:serializer.ISerializeOptions) {
    return this.addon.serialize(options) + (options?.excludeModes ? '' : this.encoding);
  }
}
