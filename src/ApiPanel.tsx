import React, { useEffect, useState } from 'react';

type ApiStatus = { running: boolean; port: number | null };
export type ApiBridge = { apiStatus(): Promise<ApiStatus>; apiStart(): Promise<{ port: number; readToken: string; controlToken: string }>; apiStop(): Promise<ApiStatus>; apiDocumentation(): Promise<string> };
export function ApiPanel({ bridge, close }: { bridge: ApiBridge; close: () => void }) {
  const [status, setStatus] = useState<ApiStatus>({ running: false, port: null });
  const [tokens, setTokens] = useState<{ readToken: string; controlToken: string } | null>(null);
  const [error, setError] = useState('');
  const [documentation, setDocumentation] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => { bridge.apiStatus().then(setStatus).catch(() => setError('Не удалось получить состояние API')); }, [bridge]);
  async function start() {
    setBusy(true); setError('');
    try { const result = await bridge.apiStart(); setStatus({ running: true, port: result.port }); setTokens({ readToken: result.readToken, controlToken: result.controlToken }); }
    catch { setError('Не удалось включить API'); }
    finally { setBusy(false); }
  }
  async function stop() {
    setBusy(true); setError('');
    try { setStatus(await bridge.apiStop()); setTokens(null); }
    catch { setError('Не удалось отключить API'); }
    finally { setBusy(false); }
  }
  return <div className="modal-bg"><section className="modal guide-modal" aria-label="API и подключения" style={{ maxHeight: '90vh', overflow: 'auto' }}>
    <button className="close" aria-label="Закрыть" onClick={close}>×</button><h2>API и подключения</h2>
    <p>API доступен только на этом компьютере и отключён до включения. Каждый запуск создаёт новые токены.</p>
    <p>Состояние: {status.running ? `включён, локальный порт ${status.port}` : 'выключен'}</p>
    {status.running && <p>Виджет чата и событий для локального OBS: <code>{`http://127.0.0.1:${status.port}/overlay`}</code>. Он доступен локальным программам без токена.</p>}
    <button className="start" disabled={busy} onClick={status.running ? stop : start}>{status.running ? 'Отключить API' : 'Включить API'}</button>
    {error && <p role="alert" className="error-note">{error}</p>}
    {tokens && <><p>Скопируйте нужный токен сейчас: после закрытия окна его нельзя будет показать снова. Для выпуска новых токенов выключите и включите API.</p>
      <label>Только чтение<input type="password" readOnly value={tokens.readToken} /><button onClick={() => navigator.clipboard.writeText(tokens.readToken)}>Копировать</button></label>
      <label>Управление<input type="password" readOnly value={tokens.controlToken} /><button onClick={() => navigator.clipboard.writeText(tokens.controlToken)}>Копировать</button></label></>}
    <button onClick={() => bridge.apiDocumentation().then(setDocumentation).catch(() => setError('Не удалось открыть описание API'))}>Показать документацию API</button>
    {documentation && <pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', fontSize: 11 }}>{documentation}</pre>}
  </section></div>;
}
