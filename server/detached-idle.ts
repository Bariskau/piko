// Per PTY, not per conversation. No periodic scan of historical sessions.
export const DETACHED_GRACE_MS = 5 * 60_000;
export class DetachedIdle {
  private viewers = 0;
  get attached() { return this.viewers > 0; }
  private timer?: NodeJS.Timeout;
  private generation = 0;
  private closed = false;
  constructor(privateCheck: () => Promise<boolean>, release: () => void) {
    this.check = privateCheck;
    this.release = release;
  }
  private readonly check: () => Promise<boolean>;
  private readonly release: () => void;
  touch() {
    this.generation++;
    if (this.viewers || this.closed) return;
    if (this.timer) { this.timer.refresh(); return; }
    this.timer = setTimeout(() => {
      this.timer = undefined;
      const generation = this.generation;
      void this.check().then(ok => {
        if (ok && generation === this.generation && !this.viewers && !this.closed) this.release();
      }).catch(() => { /* Unknown state: keep the PTY. */ });
    }, DETACHED_GRACE_MS);
    this.timer.unref();
  }
  attach() {
    this.viewers++;
    this.generation++;
    clearTimeout(this.timer);
    this.timer = undefined;
    let attached = true;
    return () => {
      if (!attached) return;
      attached = false;
      if (--this.viewers === 0) this.touch();
    };
  }
  dispose() {
    this.closed = true;
    this.generation++;
    clearTimeout(this.timer);
  }
}
