import type { Machine } from "./provider.ts";

const minute = 60_000;

// Keep provider lifetime bounded even if the broker disappears. Independent
// jobs prevent a queued checkpoint from delaying lease renewal.
export class Turn {
  readonly controller = new AbortController();
  gitWarning = false;
  private leaseWarning = false;
  private saveWarning = false;
  private started?: number;
  private lastActivity: number;
  private lastSave?: number;
  private fingerprint = "";
  private probe?: () => Promise<string>;
  private jobs = new Set<Promise<void>>();
  private timer?: ReturnType<typeof setInterval>;
  private busy = new Set<string>();
  private nextSave = 0;
  private stopped = false;
  private expired = false;
  readonly request: string;
  private now: () => number;

  constructor(request: string, now: () => number) {
    this.request = request;
    this.now = now;
    this.lastActivity = now();
  }

  observe(probe: () => Promise<string>) {
    this.probe = probe;
  }

  info() {
    return {
      request: this.request, started: this.started, lastActivity: this.lastActivity,
      lastSave: this.lastSave, cancelling: this.controller.signal.aborted,
      quiet: !!this.started && this.now() - this.lastActivity >= 15 * minute,
      gitWarning: this.gitWarning, leaseWarning: this.leaseWarning, saveWarning: this.saveWarning,
    };
  }

  private once(key: string, work: () => Promise<void>) {
    if (this.busy.has(key)) return;
    this.busy.add(key);
    const job = work().finally(() => {
      this.busy.delete(key);
      this.jobs.delete(job);
    });
    this.jobs.add(job);
  }

  start(machine: Machine, lease: {expires: number}, persist: () => void, save: () => Promise<void>) {
    this.started = this.lastActivity = this.now();
    this.nextSave = this.now() + 15 * minute;
    const tick = () => {
      if (this.stopped) return;
      if (machine.renew && lease.expires - this.now() <= 35 * minute) {
        this.once("lease", async () => {
          try {
            lease.expires = await machine.renew!(3600);
            persist();
            this.leaseWarning = false;
          } catch { this.leaseWarning = true; }
        });
      }
      if (lease.expires - this.now() <= 8 * minute && !this.controller.signal.aborted) {
        this.expired = true;
        this.controller.abort();
      }
      if (this.controller.signal.aborted) return;
      if (this.probe) this.once("activity", async () => {
        try {
          const value = await this.probe!();
          if (value && value !== this.fingerprint) {
            this.lastActivity = this.now();
            this.fingerprint = value;
          }
        } catch { /* A missed sample must not count as progress. */ }
      });
      if (this.now() >= this.nextSave) this.once("save", async () => {
        try {
          await save();
          this.lastSave = this.now();
          this.saveWarning = false;
        } catch { this.saveWarning = true; }
        this.nextSave = this.now() + (this.saveWarning ? 5 : 15) * minute;
      });
    };
    this.timer = setInterval(tick, minute);
    tick();
  }

  get ending() { return this.stopped; }
  get leaseExpired() { return this.expired; }

  async finish() {
    this.stopped = true;
    clearInterval(this.timer);
    await Promise.allSettled([...this.jobs]);
  }
}
