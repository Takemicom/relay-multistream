import { spawn, ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';

export type StreamTarget = { id:number; name:string; url:string; key:string; enabled:boolean };
export type StreamEvent = { id:number; state:'connecting'|'live'|'error'|'ready'; message?:string; bitrateMbps?:number };

export function splitFfmpegOutput(buffer: string, chunk: Buffer) {
  const parts = `${buffer}${chunk.toString()}`.split(/\r\n|[\r\n]/);
  return { lines: parts.slice(0, -1), remainder: parts[parts.length - 1] ?? '' };
}

export function hasPublishedFrame(line: string) {
  const match = /^frame=\s*(\d+)/i.exec(line);
  return match ? Number(match[1]) > 0 : false;
}

export function parseBitrateMbps(line: string) {
  const match = /^bitrate=\s*([\d.]+)\s*kbits\/s/i.exec(line);
  return match ? Number(match[1]) / 1000 : undefined;
}

export class StreamManager extends EventEmitter {
  private processes = new Map<number, ChildProcess>();
  private stopping = new Set<number>();
  private retries = new Map<number, number>();
  private retryTimers = new Map<number, NodeJS.Timeout>();
  private connectionTimers = new Map<number, NodeJS.Timeout>();
  private targets = new Map<number, StreamTarget>();
  private diagnostics = new Map<number, string[]>();

  constructor(private readonly ffmpeg = process.env.FFMPEG_PATH || 'ffmpeg') { super(); }

  start(target: StreamTarget, inputUrl:string) {
    this.stopping.delete(target.id);
    this.startProcess(target, inputUrl);
  }

  private startProcess(target: StreamTarget, inputUrl: string) {
    if (!target.enabled || this.stopping.has(target.id) || this.processes.has(target.id)) return;

    this.targets.set(target.id, target);
    this.diagnostics.delete(target.id);
    this.emit('event', { id: target.id, state: 'connecting' } satisfies StreamEvent);

    const output = `${target.url.replace(/\/+$/, '')}/${target.key.trim()}`;
    const child = spawn(this.ffmpeg, ['-nostats', '-progress', 'pipe:2', '-thread_queue_size', '8192', '-i', inputUrl, '-c', 'copy', '-f', 'flv', output], { windowsHide: true });
    let stderrBuffer = '';
    let failureReported = false;
    let liveReported = false;

    const reportFailure = (fallback: string) => {
      if (failureReported || this.stopping.has(target.id)) return;
      failureReported = true;
      const details = this.diagnostics.get(target.id);
      const specific = details?.slice().reverse().find((line) => /(server error|denied|refused|broken pipe|invalid|timed out|not found)/i.test(line));
      this.fail(target, specific ?? (details ? details[details.length - 1] : undefined) ?? fallback);
    };

    const handleStderr = (rawLine: string) => {
      if (this.processes.get(target.id) !== child) return;
      const line = this.redact(rawLine.trim(), target);
      if (!line) return;

      if (!liveReported && !this.stopping.has(target.id) && hasPublishedFrame(line)) {
        liveReported = true;
        this.clearConnectionTimer(target.id);
        this.retries.delete(target.id);
        this.emit('event', { id: target.id, state: 'live' } satisfies StreamEvent);
      }

      const bitrateMbps = parseBitrateMbps(line);
      if (liveReported && bitrateMbps != null && Number.isFinite(bitrateMbps)) {
        this.emit('event', { id: target.id, state: 'live', bitrateMbps } satisfies StreamEvent);
      }

      const harmlessFlvWarning = /failed to update header with correct (duration|filesize)/i.test(line);
      if (!harmlessFlvWarning && /(server error|error|failed|denied|refused|broken pipe|invalid|timed out|unable|not found)/i.test(line)) {
        const details = this.diagnostics.get(target.id) ?? [];
        this.diagnostics.set(target.id, [...details.slice(-4), line]);
      }
    };

    this.processes.set(target.id, child);
    const connectionTimer = setTimeout(() => {
      this.connectionTimers.delete(target.id);
      if (liveReported || this.processes.get(target.id) !== child || this.stopping.has(target.id)) return;
      this.processes.delete(target.id);
      reportFailure('Не удалось подключиться к платформе за 30 секунд');
      child.kill('SIGTERM');
    }, 30_000);
    this.connectionTimers.set(target.id, connectionTimer);
    child.stderr?.on('data', (chunk:Buffer) => {
      const { lines, remainder } = splitFfmpegOutput(stderrBuffer, chunk);
      stderrBuffer = remainder;
      lines.forEach(handleStderr);
    });
    child.on('error', (error) => {
      if (this.processes.get(target.id) !== child) return;
      this.clearConnectionTimer(target.id);
      this.processes.delete(target.id);
      reportFailure(`Не удалось запустить FFmpeg: ${this.redact(error.message, target)}`);
    });
    child.on('exit', (code) => {
      if (this.processes.get(target.id) !== child) return;
      this.clearConnectionTimer(target.id);
      handleStderr(stderrBuffer);
      this.processes.delete(target.id);
      reportFailure(`Соединение с платформой закрыто (код FFmpeg: ${code ?? 'unknown'})`);
    });
  }

  stop(id:number) {
    this.stopping.add(id);
    this.clearConnectionTimer(id);
    this.diagnostics.delete(id);
    this.retries.delete(id);
    const retryTimer = this.retryTimers.get(id);
    if (retryTimer) clearTimeout(retryTimer);
    this.retryTimers.delete(id);

    const process = this.processes.get(id);
    if (process) process.kill('SIGTERM');
    this.processes.delete(id);
    this.emit('event', { id, state: 'ready' } satisfies StreamEvent);
  }

  stopAll() {
    const ids = new Set([...this.targets.keys(), ...this.processes.keys(), ...this.retryTimers.keys(), ...this.connectionTimers.keys()]);
    ids.forEach((id) => this.stop(id));
  }

  private fail(target:StreamTarget, message:string) {
    this.clearConnectionTimer(target.id);
    this.emit('event', { id: target.id, state: 'error', message } satisfies StreamEvent);
    const retry = (this.retries.get(target.id) || 0) + 1;
    this.retries.set(target.id, retry);
    if (retry <= 5 && !this.stopping.has(target.id)) {
      const timer = setTimeout(() => {
        this.retryTimers.delete(target.id);
        this.startProcess(target, process.env.RELAY_INPUT || 'rtmp://127.0.0.1:1935/live/relay');
      }, Math.min(retry * 3000, 15000));
      this.retryTimers.set(target.id, timer);
    }
  }

  private clearConnectionTimer(id: number) {
    const connectionTimer = this.connectionTimers.get(id);
    if (connectionTimer) clearTimeout(connectionTimer);
    this.connectionTimers.delete(id);
  }

  private redact(message: string, target: StreamTarget) {
    const withoutKey = target.key ? message.split(target.key).join('[скрыт]') : message;
    return withoutKey.replace(/(rtmps?:\/\/[^/\s]+\/)[^\s'"]+/gi, '$1[скрыт]');
  }
}
