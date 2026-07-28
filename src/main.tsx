import React, { useEffect, useMemo, useState } from 'react';
import { Activity, Check, CircleHelp, Clipboard, Eye, EyeOff, FileText, LayoutDashboard, Link2, MonitorUp, Plus, Radio, RefreshCw, Settings, ShieldCheck, Trash2, Wifi, X, Zap } from 'lucide-react';
import { createRoot } from 'react-dom/client';
import './styles.css';

type State = 'disabled' | 'ready' | 'live' | 'connecting' | 'error';
type Connection = { id: number; name: string; url: string; key: string; enabled: boolean; state: State; uptime: number };
type InputInfo = { server: string; key: string; url: string; receiving: boolean };
type UpdateState = 'idle' | 'checking' | 'current' | 'available' | 'downloading' | 'downloaded' | 'dev' | 'error';

declare global {
  interface Window {
    relay?: {
      start: (targets: Connection[], input: string) => Promise<unknown>;
      stop: (id?: number) => Promise<unknown>;
      getInput: () => Promise<InputInfo>;
      getAppInfo: () => Promise<{ version: string }>;
      loadConnections: () => Promise<Connection[]>;
      saveConnections: (connections: Connection[]) => Promise<unknown>;
      checkForUpdate: () => Promise<{ status: UpdateState; version?: string; message?: string }>;
      downloadUpdate: () => Promise<unknown>;
      installUpdate: () => Promise<unknown>;
      onUpdate: (cb: (event: { status: UpdateState; info?: { version?: string } | string }) => void) => () => void;
      onEvent: (cb: (event: { id: number; state: State; message?: string }) => void) => () => void;
    };
  }
}

const labels: Record<State, string> = { disabled: 'Отключено', ready: 'Готово', live: 'В эфире', connecting: 'Подключение', error: 'Ошибка' };
const colors: Record<State, string> = { disabled: 'muted', ready: 'ready', live: 'live', connecting: 'connecting', error: 'error' };
const emptyInput: InputInfo = { server: 'rtmp://127.0.0.1:1935/live', key: 'relay', url: 'rtmp://127.0.0.1:1935/live/relay', receiving: false };

function App() {
  const [connections, setConnections] = useState<Connection[]>([]);
  const [selected, setSelected] = useState<number | null>(null);
  const [running, setRunning] = useState(false);
  const [input, setInput] = useState<InputInfo>(emptyInput);
  const [showKey, setShowKey] = useState(false);
  const [showObsHelp, setShowObsHelp] = useState(false);
  const [showConnectionModal, setShowConnectionModal] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const [form, setForm] = useState({ name: '', url: '', key: '' });
  const [version, setVersion] = useState('0.1.6');
  const [update, setUpdate] = useState<{ status: UpdateState; version?: string; message?: string }>({ status: 'idle' });
  const [logs, setLogs] = useState<string[]>(['RTMP-приёмник для OBS запущен', 'Ожидаем входящий поток из OBS']);

  const active = connections.find((connection) => connection.id === selected) ?? null;
  const enabledCount = connections.filter((connection) => connection.enabled).length;
  const liveConnections = connections.filter((connection) => connection.state === 'live');
  const liveUptime = Math.max(0, ...liveConnections.map((connection) => connection.uptime));
  const canStart = input.receiving && enabledCount > 0 && !running;
  const setupMessage = enabledCount === 0 ? 'Сначала добавьте платформу' : 'Подайте поток из OBS, чтобы запустить мультистрим';

  useEffect(() => {
    window.relay?.loadConnections().then((saved) => {
      setConnections(saved);
      setSelected(saved[0]?.id ?? null);
    }).catch(() => undefined);
    window.relay?.getAppInfo().then((info) => setVersion(info.version)).catch(() => undefined);
  }, []);

  useEffect(() => {
    const refreshInput = () => window.relay?.getInput().then((next) => setInput(next)).catch(() => undefined);
    refreshInput();
    const timer = window.setInterval(refreshInput, 3000);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    window.relay?.saveConnections(connections).catch(() => undefined);
  }, [connections]);

  useEffect(() => {
    if (!running) return;
    const timer = window.setInterval(() => setConnections((items) => items.map((connection) => connection.state === 'live' ? { ...connection, uptime: connection.uptime + 1 } : connection)), 1000);
    return () => window.clearInterval(timer);
  }, [running]);

  useEffect(() => window.relay?.onEvent((event) => {
    setConnections((items) => items.map((connection) => connection.id === event.id ? { ...connection, state: event.state } : connection));
    if (event.message) setLogs((items) => [`${event.message}`, ...items]);
  }), []);

  useEffect(() => window.relay?.onUpdate((event) => {
    const versionFromEvent = typeof event.info === 'object' ? event.info?.version : undefined;
    setUpdate({ status: event.status, version: versionFromEvent });
  }), []);

  const time = (seconds: number) => `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`;
  const saveConnections = (next: Connection[]) => setConnections(next);
  const toggle = (id: number) => saveConnections(connections.map((connection) => connection.id === id ? { ...connection, enabled: !connection.enabled, state: !connection.enabled ? 'ready' : 'disabled' } : connection));
  const updateActive = (patch: Partial<Connection>) => active && saveConnections(connections.map((connection) => connection.id === active.id ? { ...connection, ...patch } : connection));
  const remove = (id: number) => {
    const next = connections.filter((connection) => connection.id !== id);
    saveConnections(next);
    if (selected === id) setSelected(next[0]?.id ?? null);
  };
  const add = () => {
    if (!form.name.trim() || !form.url.trim() || !form.key.trim()) return;
    const connection: Connection = { id: Date.now(), name: form.name.trim(), url: form.url.trim(), key: form.key.trim(), enabled: true, state: 'ready', uptime: 0 };
    saveConnections([...connections, connection]);
    setSelected(connection.id);
    setShowConnectionModal(false);
    setForm({ name: '', url: '', key: '' });
    setLogs((items) => [`Добавлено назначение: ${connection.name}`, ...items]);
  };
  const start = () => {
    if (!canStart) return;
    setRunning(true);
    saveConnections(connections.map((connection) => connection.enabled ? { ...connection, state: 'connecting', uptime: 0 } : connection));
    window.relay?.start(connections.filter((connection) => connection.enabled), input.url).catch(() => undefined);
    setLogs((items) => ['Мультистрим запущен: подключаем платформы', ...items]);
  };
  const stop = () => {
    setRunning(false);
    window.relay?.stop().catch(() => undefined);
    saveConnections(connections.map((connection) => connection.state === 'live' || connection.state === 'connecting' ? { ...connection, state: 'ready', uptime: 0 } : connection));
    setLogs((items) => ['Мультистрим остановлен', ...items]);
  };
  const copy = (value: string) => navigator.clipboard?.writeText(value).then(() => setLogs((items) => ['Скопировано в буфер обмена', ...items])).catch(() => undefined);
  const checkForUpdate = () => {
    if (!window.relay) {
      setUpdate({ status: 'dev' });
      return;
    }
    setUpdate({ status: 'checking' });
    window.relay.checkForUpdate().then((result) => setUpdate(result)).catch((error) => setUpdate({ status: 'error', message: String(error) }));
  };
  const updateText: Record<UpdateState, string> = { idle: 'Проверка ещё не выполнялась', checking: 'Проверяем обновления…', current: 'Установлена последняя версия', available: `Доступна версия ${update.version ?? ''}`.trim(), downloading: 'Загрузка обновления…', downloaded: 'Обновление готово к установке', dev: 'Проверка обновлений доступна в установленном приложении', error: 'Не удалось проверить обновления' };

  return <div className="app">
    <aside>
      <div className="brand"><div className="brandmark"><Radio size={18} /></div><span>RELAY</span><small>v{version}</small></div>
      <nav>
        <button className="nav active"><LayoutDashboard size={18} />Обзор</button>
        <button className="nav"><Link2 size={18} />Подключения</button>
        <button className="nav"><FileText size={18} />Журнал</button>
        <button className="nav" onClick={() => setShowSettings(true)}><Settings size={18} />Настройки</button>
      </nav>
      <div className="side-title">ПЛАТФОРМЫ <button aria-label="Добавить платформу" onClick={() => setShowConnectionModal(true)}><Plus size={15} /></button></div>
      <div className="platforms">
        {connections.length === 0 ? <p className="side-empty">Пока нет назначений</p> : connections.map((connection) => <button className={`platform ${selected === connection.id ? 'selected' : ''}`} onClick={() => setSelected(connection.id)} key={connection.id}><span className={`dot ${colors[connection.state]}`} /><span>{connection.name}</span><span className="platform-state">{labels[connection.state]}</span></button>)}
      </div>
      <div className="side-foot"><ShieldCheck size={16} /><span>Ключи хранятся локально</span></div>
    </aside>
    <main>
      <header>
        <div><div className="eyebrow">ОБЗОР / МУЛЬТИСТРИМ</div><h1>Центр управления</h1><p>Один поток. Несколько платформ.</p></div>
        <div className="header-right"><div className="status-pill"><span className={`dot ${canStart || running ? 'live' : 'connecting'}`} />{running ? 'Мультистрим в эфире' : canStart ? 'Готово к запуску' : 'Требуется настройка'}</div><button className="icon-btn" aria-label="Помощь по OBS" onClick={() => setShowObsHelp(true)}><CircleHelp size={18} /></button></div>
      </header>
      <section className="hero">
        <div><div className="hero-kicker"><Zap size={15} /> LIVE CONTROL</div><h2>{running ? 'Трансляция идёт' : 'Настройте поток перед запуском'}</h2><p>{running ? 'Поток отправляется на выбранные платформы.' : setupMessage}</p></div>
        {running ? <button className="stop" onClick={stop}><span />Остановить</button> : enabledCount === 0 ? <button className="start" onClick={() => setShowConnectionModal(true)}><Plus size={17} />Добавить платформу</button> : <button className="start" disabled={!canStart} onClick={start}><Radio size={17} />Запустить мультистрим</button>}
      </section>
      <section className={`source-card ${input.receiving ? 'received' : ''}`}>
        <div className="source-icon"><MonitorUp size={21} /></div>
        <div className="source-copy"><div className="source-title"><span>ИСТОЧНИК ТРАНСЛЯЦИИ</span><strong>OBS Studio</strong></div><p>{input.receiving ? 'Поток получен. Можно запускать выбранные платформы.' : 'Настройте OBS на отправку потока в Relay.'}</p></div>
        <div className="source-status"><span className={`dot ${input.receiving ? 'live' : 'connecting'}`} />{input.receiving ? 'ПОТОК ПОЛУЧЕН' : 'ОЖИДАЕМ OBS'}</div>
        <button className="outline-btn" onClick={() => setShowObsHelp(!showObsHelp)}>{showObsHelp ? 'Скрыть настройки' : 'Настроить OBS'}</button>
      </section>
      {showObsHelp && <section className="obs-guide"><div><span>СЕРВЕР В OBS</span><code>{input.server}</code><button aria-label="Скопировать сервер" onClick={() => copy(input.server)}><Clipboard size={15} /></button></div><div><span>КЛЮЧ ПОТОКА В OBS</span><code>{input.key}</code><button aria-label="Скопировать ключ" onClick={() => copy(input.key)}><Clipboard size={15} /></button></div><p>В OBS откройте «Настройки → Трансляция», выберите «Настраиваемый…» и вставьте сервер и ключ. Затем нажмите «Запустить трансляцию» в OBS.</p></section>}
      <div className="metrics">
        <div><span>АКТИВНЫЕ ПЛАТФОРМЫ</span><strong>{enabledCount ? <>{liveConnections.length} <em>/ {enabledCount}</em></> : 'Нет целей'}</strong></div>
        <div><span>ОБЩИЙ БИТРЕЙТ</span><strong>{running ? '8.4' : '—'} <em>{running ? 'Мбит/с' : ''}</em></strong></div>
        <div><span>ВРЕМЯ В ЭФИРЕ</span><strong>{time(liveUptime)}</strong></div>
        <div><span>ВХОДНОЙ ПОТОК</span><strong className={input.receiving ? 'online' : 'waiting'}><i />{input.receiving ? 'ПОЛУЧЕН' : 'НЕ ПОДКЛЮЧЁН'}</strong></div>
      </div>
      <section className="content">
        <div className="panel connections">
          <div className="panel-head"><div><h3>Платформы-назначения</h3><p>Куда Relay отправляет поток из OBS</p></div><button className="add-btn" onClick={() => setShowConnectionModal(true)}><Plus size={16} />Добавить</button></div>
          {connections.length === 0 ? <div className="empty-table"><Radio size={27} /><b>Пока нет платформ</b><p>Добавьте YouTube, Twitch, VK, Kick или другое RTMP-назначение.</p><button className="outline-btn" onClick={() => setShowConnectionModal(true)}><Plus size={15} />Добавить первую платформу</button></div> : <div className="table"><div className="tr th"><span>ПЛАТФОРМА</span><span>RTMP АДРЕС</span><span>СТАТУС</span><span>ВРЕМЯ</span><span /></div>{connections.map((connection) => <div className="tr" key={connection.id}><span className="platform-name"><span className={`logo ${connection.name.toLowerCase().includes('youtube') ? 'youtube' : connection.name.toLowerCase().includes('twitch') ? 'twitch' : connection.name.toLowerCase().includes('kick') ? 'kick' : 'vk'}`}>{connection.name[0]}</span><b>{connection.name}</b></span><span className="url">{connection.url}</span><span><span className={`badge ${colors[connection.state]}`}><i />{labels[connection.state]}</span></span><span className="uptime">{time(connection.uptime)}</span><span className="actions"><button aria-label={`Включить ${connection.name}`} onClick={() => toggle(connection.id)} className={connection.enabled ? 'switch on' : 'switch'}><i /></button><button aria-label={`Удалить ${connection.name}`} className="trash" onClick={() => remove(connection.id)}><Trash2 size={15} /></button></span></div>)}</div>}
        </div>
        <div className="right-col">
          <div className="panel details"><div className="panel-head"><div><h3>Детали подключения</h3><p>{active ? 'Настройки выбранной платформы' : 'Выберите платформу из списка'}</p></div></div>{active ? <><label>НАЗВАНИЕ<input value={active.name} onChange={(event) => updateActive({ name: event.target.value })} /></label><label>RTMP URL<div className="input-icon"><Link2 size={15} /><input value={active.url} onChange={(event) => updateActive({ url: event.target.value })} /></div></label><label>STREAM KEY<div className="input-icon"><ShieldCheck size={15} /><input type={showKey ? 'text' : 'password'} value={active.key} onChange={(event) => updateActive({ key: event.target.value })} /><button aria-label="Показать или скрыть ключ" onClick={() => setShowKey(!showKey)}>{showKey ? <EyeOff size={16} /> : <Eye size={16} />}</button></div></label><div className="security"><ShieldCheck size={17} /><div><b>Защищённое хранение</b><span>Ключ шифруется и не покидает устройство</span></div></div></> : <div className="empty-details"><Link2 size={24} /><b>Платформа не выбрана</b><p>Выберите существующую или добавьте новую платформу.</p></div>}</div>
          <div className="panel log"><div className="panel-head"><div><h3>Последние события</h3><p>Системный журнал</p></div><Activity size={17} /></div>{logs.slice(0, 4).map((log, index) => <div className="log-row" key={`${log}-${index}`}><span className={index === 0 ? 'log-dot active' : 'log-dot'} /><span>{log}</span><time>сейчас</time></div>)}</div>
        </div>
      </section>
    </main>
    {showConnectionModal && <div className="modal-bg"><div className="modal"><button className="close" aria-label="Закрыть" onClick={() => setShowConnectionModal(false)}><X size={18} /></button><h2>Новое назначение</h2><p>Добавьте RTMP-платформу, куда Relay отправит поток из OBS.</p><label>НАЗВАНИЕ<input placeholder="Например, YouTube" value={form.name} onChange={(event) => setForm({ ...form, name: event.target.value })} /></label><label>RTMP URL<input placeholder="rtmp://…" value={form.url} onChange={(event) => setForm({ ...form, url: event.target.value })} /></label><label>STREAM KEY<input type="password" placeholder="Введите ключ платформы" value={form.key} onChange={(event) => setForm({ ...form, key: event.target.value })} /></label><button className="start full" disabled={!form.name.trim() || !form.url.trim() || !form.key.trim()} onClick={add}>Сохранить платформу</button></div></div>}
    {showSettings && <div className="modal-bg"><div className="modal settings-modal"><button className="close" aria-label="Закрыть" onClick={() => setShowSettings(false)}><X size={18} /></button><h2>Настройки</h2><div className="setting-row"><div><b>Версия приложения</b><span>Relay Multistream v{version}</span></div><Check size={18} /></div><div className="setting-row update-row"><div><b>Обновления</b><span>{updateText[update.status]}</span></div>{update.status === 'downloaded' ? <button className="start" onClick={() => window.relay?.installUpdate()}>Установить</button> : update.status === 'available' ? <button className="start" onClick={() => window.relay?.downloadUpdate()}>Загрузить</button> : <button className="outline-btn" disabled={update.status === 'checking'} onClick={checkForUpdate}><RefreshCw size={15} />Проверить</button>}</div>{update.message && <p className="error-note">{update.message}</p>}</div></div>}
  </div>;
}

createRoot(document.getElementById('root')!).render(<React.StrictMode><App /></React.StrictMode>);
