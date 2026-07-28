import { spawn, ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';

export type StreamTarget = { id:number; name:string; url:string; key:string; enabled:boolean };
export type StreamEvent = { id:number; state:'connecting'|'live'|'error'|'ready'; message?:string };

export class StreamManager extends EventEmitter {
  private processes = new Map<number, ChildProcess>();
  private stopping = new Set<number>();
  private retries = new Map<number, number>();
  constructor(private readonly ffmpeg = process.env.FFMPEG_PATH || 'ffmpeg') { super(); }

  start(target: StreamTarget, inputUrl:string) {
    if (!target.enabled || this.processes.has(target.id)) return;
    this.stopping.delete(target.id);
    this.emit('event', {id:target.id, state:'connecting'} satisfies StreamEvent);
    const output = `${target.url}/${target.key}`;
    const child = spawn(this.ffmpeg, ['-re','-i',inputUrl,'-c','copy','-f','flv',output], {windowsHide:true});
    this.processes.set(target.id, child);
    child.stderr?.on('data', (chunk:Buffer)=>{
      const line = chunk.toString().trim();
      if (/connected|handshake|frame=/.test(line)) this.emit('event', {id:target.id,state:'live'} satisfies StreamEvent);
    });
    child.on('error', (error)=>this.fail(target, error.message));
    child.on('exit', (code)=>{ this.processes.delete(target.id); if (!this.stopping.has(target.id) && code !== 0) this.fail(target, `FFmpeg завершился с кодом ${code ?? 'unknown'}`); else if (!this.stopping.has(target.id)) this.emit('event',{id:target.id,state:'ready'} satisfies StreamEvent); });
  }

  stop(id:number) { const p=this.processes.get(id); if(!p)return; this.stopping.add(id); p.kill('SIGTERM'); this.processes.delete(id); this.emit('event',{id,state:'ready'} satisfies StreamEvent); }
  stopAll() { [...this.processes.keys()].forEach(id=>this.stop(id)); }
  private fail(target:StreamTarget,message:string) { this.emit('event',{id:target.id,state:'error',message} satisfies StreamEvent); const retry=(this.retries.get(target.id)||0)+1; this.retries.set(target.id,retry); if(retry<=5&&!this.stopping.has(target.id)) setTimeout(()=>this.start(target, process.env.RELAY_INPUT || 'rtmp://127.0.0.1:1935/live/relay'), Math.min(retry*3000,15000)); }
}
