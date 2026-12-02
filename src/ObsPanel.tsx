import React, { useEffect, useState } from 'react';

type State = 'disconnected' | 'connecting' | 'connected' | 'reconnecting' | 'error';
export type ObsBridge = {
  obsConnect(url: string, password: string): Promise<State>;
  obsDisconnect(): Promise<State>;
  obsStatus(): Promise<State>;
  obsRequest(type: string, data?: Record<string, unknown>): Promise<unknown>;
  onObsStatus(callback: (state: State) => void): () => void;
};
type Snapshot = { scene: string; scenes: string[]; streaming: boolean; recording: boolean; cpu: number | null; memory: number | null; inputs: string[] };
type Item = { sceneItemId: number; sourceName: string; sceneItemEnabled: boolean };

export function ObsPanel({ bridge, close }: { bridge: ObsBridge; close: () => void }) {
  const [url, setUrl] = useState('ws://127.0.0.1:4455');
  const [password, setPassword] = useState('');
  const [state, setState] = useState<State>('disconnected');
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [items, setItems] = useState<Item[]>([]);
  const [input, setInput] = useState('');
  const [muted, setMuted] = useState<boolean | null>(null);
  const [volume, setVolume] = useState<number | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    bridge.obsStatus().then(setState).catch(() => setState('disconnected'));
    return bridge.onObsStatus(next => { setState(next); if (next !== 'connected') setSnapshot(null); });
  }, [bridge]);

  async function refresh() {
    const [scenes, stream, record, stats, inputs] = await Promise.all([
      bridge.obsRequest('GetSceneList'), bridge.obsRequest('GetStreamStatus'), bridge.obsRequest('GetRecordStatus'), bridge.obsRequest('GetStats'), bridge.obsRequest('GetInputList'),
    ]) as [any, any, any, any, any];
    const scene = typeof scenes.currentProgramSceneName === 'string' ? scenes.currentProgramSceneName : '';
    setSnapshot({ scene, scenes: (scenes.scenes ?? []).map((x: any) => x.sceneName).filter((x: unknown) => typeof x === 'string'), streaming: stream.outputActive === true, recording: record.outputActive === true, cpu: typeof stats.cpuUsage === 'number' ? stats.cpuUsage : null, memory: typeof stats.memoryUsage === 'number' ? stats.memoryUsage : null, inputs: (inputs.inputs ?? []).map((x: any) => x.inputName).filter((x: unknown) => typeof x === 'string') });
    if (scene) {
      const result = await bridge.obsRequest('GetSceneItemList', { sceneName: scene }) as { sceneItems?: Item[] };
      setItems(Array.isArray(result.sceneItems) ? result.sceneItems : []);
    } else setItems([]);
  }
  useEffect(() => {
    if (state !== 'connected') return;
    let active = true;
    const update = () => refresh().catch(() => { if (active) setError('Не удалось получить состояние OBS'); });
    update();
    const timer = window.setInterval(update, 5000);
    return () => { active = false; window.clearInterval(timer); };
  }, [state, bridge]);

  async function action(type: string, data: Record<string, unknown> = {}) {
    setBusy(true); setError('');
    try { await bridge.obsRequest(type, data); await refresh(); }
    catch { setError('OBS не подтвердил операцию'); }
    finally { setBusy(false); }
  }
  async function selectInput(name: string) {
    setInput(name); setMuted(null); setVolume(null);
    if (!name) return;
    try {
      const [m, v] = await Promise.all([bridge.obsRequest('GetInputMute', { inputName: name }), bridge.obsRequest('GetInputVolume', { inputName: name })]) as [{ inputMuted: boolean }, { inputVolumeMul: number }];
      setMuted(m.inputMuted); setVolume(v.inputVolumeMul);
    } catch { setError('Для выбранного источника звук недоступен'); }
  }
  const stateLabel: Record<State, string> = { disconnected: 'Отключён', connecting: 'Подключение', connected: 'Подключён', reconnecting: 'Переподключение', error: 'Подключение отклонено' };

  return <div className="modal-bg"><section className="modal guide-modal" aria-label="Управление OBS" style={{ maxHeight: '90vh', overflow: 'auto' }}>
    <button className="close" aria-label="Закрыть" onClick={close}>×</button><h2>OBS</h2><p>Состояние: {stateLabel[state]}</p>
    {(state === 'disconnected' || state === 'error') ? <>
      <label>Адрес WebSocket<input value={url} onChange={e => setUrl(e.target.value)} /></label>
      <label>Пароль OBS<input type="password" value={password} onChange={e => setPassword(e.target.value)} /></label>
      <p>Для удалённого подключения требуется wss. Пароль сохраняется только в памяти процесса до отключения.</p>
      <button className="start" onClick={() => { setError(''); bridge.obsConnect(url, password).then(setState).catch(() => setError('Не удалось начать подключение к OBS')); setPassword(''); }}>Подключить</button>
    </> : <button className="outline-btn" onClick={() => bridge.obsDisconnect().then(setState)}>Отключить</button>}
    {error && <p role="alert" className="error-note">{error}</p>}
    {snapshot && <>
      <div className="setting-row"><span>Эфир: {snapshot.streaming ? 'идёт' : 'остановлен'}<br />Запись: {snapshot.recording ? 'идёт' : 'остановлена'}</span>
        <div><button disabled={busy} onClick={() => { if (window.confirm(snapshot.streaming ? 'Остановить эфир OBS?' : 'Начать эфир OBS?')) action(snapshot.streaming ? 'StopStream' : 'StartStream'); }}>{snapshot.streaming ? 'Остановить эфир' : 'Начать эфир'}</button>{' '}
        <button disabled={busy} onClick={() => action(snapshot.recording ? 'StopRecord' : 'StartRecord')}>{snapshot.recording ? 'Остановить запись' : 'Начать запись'}</button></div></div>
      <p>CPU OBS: {snapshot.cpu == null ? 'нет данных' : `${snapshot.cpu.toFixed(1)}%`}; память OBS: {snapshot.memory == null ? 'нет данных' : `${snapshot.memory.toFixed(0)} МБ`}</p>
      <label>Текущая сцена<select value={snapshot.scene} disabled={busy} onChange={e => action('SetCurrentProgramScene', { sceneName: e.target.value })}>{snapshot.scenes.map(s => <option key={s} value={s}>{s}</option>)}</select></label>
      <h3>Источники сцены</h3>{items.map(item => <div className="setting-row" key={item.sceneItemId}><span>{item.sourceName}</span><button disabled={busy} onClick={() => action('SetSceneItemEnabled', { sceneName: snapshot.scene, sceneItemId: item.sceneItemId, sceneItemEnabled: !item.sceneItemEnabled })}>{item.sceneItemEnabled ? 'Скрыть' : 'Показать'}</button></div>)}
      <label>Звук источника<select value={input} onChange={e => selectInput(e.target.value)}><option value="">Выберите источник</option>{snapshot.inputs.map(s => <option key={s} value={s}>{s}</option>)}</select></label>
      {input && muted != null && volume != null && <div className="setting-row"><button disabled={busy} onClick={async () => { await action('SetInputMute', { inputName: input, inputMuted: !muted }); await selectInput(input); }}>{muted ? 'Включить звук' : 'Выключить звук'}</button><label>Громкость<input type="range" min="0" max="1" step="0.01" value={Math.min(volume, 1)} onChange={e => setVolume(Number(e.target.value))} onMouseUp={() => action('SetInputVolume', { inputName: input, inputVolumeMul: volume })} onKeyUp={() => action('SetInputVolume', { inputName: input, inputVolumeMul: volume })} /></label></div>}
    </>}
  </section></div>;
}
