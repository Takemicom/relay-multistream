import { spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';

export class MediaSupervisor extends EventEmitter {
  private child?: ChildProcess;
  private desired = false;
  private retries = 0;
  private retryTimer?: NodeJS.Timeout;
  private healthyTimer?: NodeJS.Timeout;
  constructor(private readonly executable: string, private readonly config: string, private readonly spawnProcess: typeof spawn = spawn) { super(); }
  start() { this.desired = true; if (this.retryTimer) clearTimeout(this.retryTimer); this.retryTimer = undefined; this.open(); }
  stop() {
    this.desired = false;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    if (this.healthyTimer) clearTimeout(this.healthyTimer);
    this.retryTimer = undefined; this.healthyTimer = undefined;
    this.child?.kill('SIGTERM');
  }
  private open() {
    if (!this.desired || this.child) return;
    let child: ChildProcess;
    try { child = this.spawnProcess(this.executable, [this.config], { windowsHide: true }); }
    catch { this.emit('status', 'error'); this.schedule(); return; }
    this.child = child;
    // Drain process output without logging it; it may contain addresses.
    child.stdout?.resume(); child.stderr?.resume();
    child.on('spawn', () => {
      if (this.child !== child) return;
      this.emit('status', 'running');
      this.healthyTimer = setTimeout(() => { this.retries = 0; this.healthyTimer = undefined; }, 30000);
    });
    child.on('error', () => { if (this.child === child) this.emit('status', 'error'); });
    child.on('close', () => {
      if (this.child !== child) return;
      this.child = undefined;
      if (this.healthyTimer) clearTimeout(this.healthyTimer);
      this.healthyTimer = undefined;
      if (this.desired) { this.emit('status', 'error'); this.schedule(); }
      else this.emit('status', 'stopped');
    });
  }
  private schedule() {
    if (!this.desired || this.retryTimer) return;
    const delay = Math.min(++this.retries * 3000, 30000);
    this.retryTimer = setTimeout(() => { this.retryTimer = undefined; this.open(); }, delay);
  }
}
