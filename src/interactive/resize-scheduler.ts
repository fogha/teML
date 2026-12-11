export type ResizeDimensions = {
  width: number;
  height: number;
};

const RESIZE_REDRAW_INTERVAL_MS = 34;

function sameDimensions(left: ResizeDimensions | undefined, right: ResizeDimensions): boolean {
  return left?.width === right.width && left.height === right.height;
}

export class LatestResizeScheduler {
  private pending: ResizeDimensions | undefined;
  private lastSent: ResizeDimensions | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private nextSendAt = 0;
  private inFlight = false;
  private stopped = false;

  constructor(private readonly send: (dimensions: ResizeDimensions) => void) {}

  /**
   * Record the latest terminal size. Returns whether a send is now pending,
   * i.e. whether the caller should still expect a resize frame.
   *
   * A request matching the last sent size with nothing pending is a no-op
   * (`false`), so the caller must not wait for a frame that never comes. A
   * request that *returns* to the last sent size while a different size was
   * pending still sends: the terminal passed through other dimensions (and
   * may have reflowed or cleared the screen), so it needs a repaint even though
   * the layout width ends where it started.
   */
  request(dimensions: ResizeDimensions): boolean {
    if (this.stopped) return false;
    if (sameDimensions(this.lastSent, dimensions) && this.pending === undefined) return false;
    this.pending = { ...dimensions };
    this.schedule();
    return true;
  }

  /** True while a requested size has not been handed to `send` yet. */
  get hasPending(): boolean {
    return this.pending !== undefined;
  }

  complete(): void {
    if (this.stopped || !this.inFlight) return;
    this.inFlight = false;
    this.schedule();
  }

  stop(): void {
    this.stopped = true;
    this.pending = undefined;
    this.inFlight = false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
  }

  private schedule(): void {
    if (this.stopped || this.inFlight || !this.pending || this.timer) return;
    const delay = Math.max(0, this.nextSendAt - Date.now());
    if (delay === 0) {
      this.flush();
      return;
    }
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.flush();
    }, delay);
  }

  private flush(): void {
    if (this.stopped || this.inFlight || !this.pending) return;
    const next = this.pending;
    this.pending = undefined;
    this.lastSent = next;
    this.inFlight = true;
    this.nextSendAt = Date.now() + RESIZE_REDRAW_INTERVAL_MS;
    this.send(next);
  }
}
