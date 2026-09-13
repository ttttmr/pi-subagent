import { getProcessIdentity } from "./process-identity.ts";

export type AliveCheck = (pid: number, expectedIdentity?: string) => boolean;

export interface WatchdogOptions {
  parentPid: number;
  expectedIdentity: string;
  intervalMs?: number;
  isAlive?: AliveCheck;
  onParentExit: () => void | Promise<void>;
}

/** Child-owned parent-loss watchdog with PID start-identity protection. */
export class ParentWatchdog {
  private timer?: ReturnType<typeof setInterval>;
  private stopped = false;
  private fired = false;

  constructor(private readonly options: WatchdogOptions) {}

  start(): void {
    if (this.timer || this.stopped) return;
    const check = this.options.isAlive ?? ((pid: number, identity?: string) => getProcessIdentity(pid) === identity);
    this.timer = setInterval(() => {
      if (this.stopped || this.fired) return;
      if (!check(this.options.parentPid, this.options.expectedIdentity)) {
        this.fired = true;
        this.stop();
        void this.options.onParentExit();
      }
    }, this.options.intervalMs ?? 100);
    this.timer.unref?.();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }
}
