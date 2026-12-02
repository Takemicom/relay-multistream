import React, { useEffect, useMemo, useState } from 'react';
import { Activity, BookOpen, Check, CircleHelp, Clipboard, Eye, EyeOff, LayoutDashboard, Link2, MonitorUp, Plus, Radio, RefreshCw, ShieldCheck, Trash2, Wifi, X, Zap } from 'lucide-react';
import { createRoot } from 'react-dom/client';
import { ObsPanel, type ObsBridge } from './ObsPanel';
import { ChatPanel, type ChatBridge } from './ChatPanel';
import { ApiPanel, type ApiBridge } from './ApiPanel';
import { AutomationPanel, type AutomationBridge } from './AutomationPanel';
import { StatisticsPanel, type StatisticsBridge } from './StatisticsPanel';
import { EventsPanel, type DonationBridge } from './EventsPanel';
import './styles.css';

type State = 'disabled' | 'ready' | 'live' | 'connecting' | 'error';
type Connection = { id: number; name: string; url: string; key: string; enabled: boolean; state: State; uptime: number; bitrateMbps?: number };
type SavedConnection = Pick<Connection, 'id' | 'name' | 'url' | 'key' | 'enabled'>;
type VideoInfo = { codec: string; width?: number; height?: number; fps?: number };
type AudioInfo = { codec: string };
type InputInfo = { server: string; key: string; url: string; receiving: boolean; inboundBitrateMbps: number | null; outboundBitrateMbps: number | null; video: VideoInfo | null; audio: AudioInfo | null };
type TargetDiagnostic = { id: number; name: string; status: 'ok' | 'error'; message: string };
type Diagnostics = { input: InputInfo; targets: TargetDiagnostic[] };
type UpdateState = 'idle' | 'checking' | 'current' | 'available' | 'downloading' | 'downloaded' | 'dev' | 'error';

declare global {
  interface Window {
    relay?: ObsBridge & ChatBridge & ApiBridge & AutomationBridge & StatisticsBridge & DonationBridge & {
      start: (targets: Connection[], input: string) => Promise<unknown>;
      stop: (id?: number) => Promise<unknown>;
      streamActivity: () => Promise<number[]>;
      onStreamActivity: (cb: (ids: number[]) => void) => () => void;
      getInput: () => Promise<InputInfo>;
      diagnose: (targets: Connection[]) => Promise<Diagnostics>;
      getAppInfo: () => Promise<{ version: string }>;
      loadConnections: () => Promise<Connection[]>;
      configBackups: () => Promise<{ name: string; modifiedAt: string }[]>;
      configRestore: (name: string) => Promise<void>;
      saveConnections: (connections: SavedConnection[]) => Promise<unknown>;
      checkForUpdate: () => Promise<{ status: UpdateState; version?: string; message?: string }>;
      downloadUpdate: () => Promise<unknown>;
      installUpdate: () => Promise<unknown>;
      onUpdate: (cb: (event: { status: UpdateState; info?: { version?: string } | string }) => void) => () => void;
      onEvent: (cb: (event: { id: number; state: State; message?: string; bitrateMbps?: number }) => void) => () => void;
      moderationDecide: (id: string, approved: boolean) => Promise<unknown>;
      onModerationApproval: (cb: (item: { id: string; platform: string; action: 'delete' | 'timeout' | 'ban'; userName: string; duration?: number }) => void) => () => void;
      onAuditError: (cb: (message: string) => void) => () => void;
    };
  }
}

const labels: Record<State, string> = { disabled: 'Отключено', ready: 'Готово', live: 'В эфире', connecting: 'Подключение', error: 'Ошибка' };
const colors: Record<State, string> = { disabled: 'muted', ready: 'ready', live: 'live', connecting: 'connecting', error: 'error' };
const emptyInput: InputInfo = { server: 'rtmp://127.0.0.1:1935/live/relay', key: '', url: 'rtmp://127.0.0.1:1935/live/relay', receiving: false, inboundBitrateMbps: null, outboundBitrateMbps: null, video: null, audio: null };
function destinationLabel(value: string) {
  try { const url = new URL(value); return `${url.protocol}//${url.host}/…`; }
  catch { return 'Адрес скрыт'; }
}

function App() {
  const [connections, setConnections] = useState<Connection[]>([]);
  const [configStatus, setConfigStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const [saveError, setSaveError] = useState(false);
  const [backups, setBackups] = useState<{ name: string; modifiedAt: string }[] | null>(null);
  const [selected, setSelected] = useState<number | null>(null);
  const [running, setRunning] = useState(false);
  const [input, setInput] = useState<InputInfo>(emptyInput);
  const [showKey, setShowKey] = useState(false);
  const [showObsHelp, setShowObsHelp] = useState(false);
  const [showGuide, setShowGuide] = useState(false);
  const [showConnectionModal, setShowConnectionModal] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const [showObs, setShowObs] = useState(false);
  const [showChat, setShowChat] = useState(false);
  const [showApi, setShowApi] = useState(false);
  const [showAutomation, setShowAutomation] = useState(false);
  const [showStatistics, setShowStatistics] = useState(false);
  const [showEvents, setShowEvents] = useState(false);
  const [form, setForm] = useState({ name: '', url: '', key: '' });
  const [diagnostics, setDiagnostics] = useState<Diagnostics | null>(null);
  const [diagnosticsChecking, setDiagnosticsChecking] = useState(false);
  const [diagnosticsError, setDiagnosticsError] = useState<string | null>(null);
  const [version, setVersion] = useState('0.1.22');
  const [update, setUpdate] = useState<{ status: UpdateState; version?: string; message?: string }>({ status: 'idle' });
  const [logs, setLogs] = useState<string[]>(['Ожидаем состояние RTMP-приёмника']);
  const savedConfig = useMemo(() => JSON.stringify(connections.map(({ id, name, url, key, enabled }) => ({ id, name, url, key, enabled }))), [connections]);

  const active = connections.find((connection) => connection.id === selected) ?? null;
  const enabledCount = connections.filter((connection) => connection.enabled).length;
  const liveConnections = connections.filter((connection) => connection.state === 'live');
  const connectingConnections = connections.filter((connection) => connection.state === 'connecting');
  const activeLiveConnections = running ? liveConnections : [];
  const activeConnectingConnections = running ? connectingConnections : [];
  const liveUptime = Math.max(0, ...activeLiveConnections.map((connection) => connection.uptime));
  const liveBitrates = activeLiveConnections.map((connection) => connection.bitrateMbps).filter((bitrate): bitrate is number => bitrate != null);
  const outputBitrateMbps = liveBitrates.reduce((total, bitrate) => total + bitrate, 0);
  const streamInterrupted = running && activeLiveConnections.length === 0 && activeConnectingConnections.length === 0;
  const canStart = configStatus === 'ready' && input.receiving && enabledCount > 0 && !running;
  const setupMessage = enabledCount === 0 ? 'Сначала добавьте платформу' : 'Подайте поток из OBS, чтобы запустить мультистрим';

  useEffect(() => {
    if (!window.relay) { setConfigStatus('ready'); return; }
    let active = true;
    window.relay.loadConnections().then((saved) => {
      if (!active) return;
      setConnections(saved);
      setSelected(saved[0]?.id ?? null);
      setConfigStatus('ready');
    }).catch(() => { if (active) setConfigStatus('error'); });
    window.relay?.getAppInfo().then((info) => setVersion(info.version)).catch(() => undefined);
    return () => { active = false; };
  }, []);

  useEffect(() => {
    const refreshInput = () => window.relay?.getInput().then((next) => setInput(next)).catch(() => undefined);
    refreshInput();
    const timer = window.setInterval(refreshInput, 3000);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    if (configStatus === 'ready') window.relay?.saveConnections(JSON.parse(savedConfig) as SavedConnection[]).then(() => setSaveError(false)).catch(() => setSaveError(true));
  }, [savedConfig, configStatus]);

  useEffect(() => {
    if (!running) return;
    const timer = window.setInterval(() => setConnections((items) => items.map((connection) => connection.state === 'live' ? { ...connection, uptime: connection.uptime + 1 } : connection)), 1000);
    return () => window.clearInterval(timer);
  }, [running]);

  useEffect(() => window.relay?.onEvent((event) => {
    setConnections((items) => items.map((connection) => {
      if (connection.id !== event.id) return connection;
      if (!connection.enabled) return { ...connection, state: 'disabled', uptime: 0 };
      return {
        ...connection,
        state: event.state,
        uptime: event.state === 'live' ? connection.uptime : 0,
        bitrateMbps: event.state === 'live' ? event.bitrateMbps ?? connection.bitrateMbps : undefined,
      };
    }));
    if (event.message) setLogs((items) => [`${event.message}`, ...items].slice(0, 200));
  }), []);
  useEffect(() => {
    let received = false;
    const off = window.relay?.onStreamActivity(ids => { received = true; setRunning(ids.length > 0); });
    window.relay?.streamActivity().then(ids => { if (!received) setRunning(ids.length > 0); }).catch(() => undefined);
    return off;
  }, []);

  useEffect(() => window.relay?.onUpdate((event) => {
    const versionFromEvent = typeof event.info === 'object' ? event.info?.version : undefined;
    const message = typeof event.info === 'string' ? event.info : undefined;
    setUpdate((current) => ({ status: event.status, version: versionFromEvent ?? current.version, message }));
  }), []);
  useEffect(() => window.relay?.onAutomationError(() => setLogs(items => ['Сценарий автоматизации не выполнен', ...items].slice(0, 200))), []);
  useEffect(() => window.relay?.onAuditError(() => setLogs(items => ['Не удалось записать результат модерации', ...items].slice(0, 200))), []);
  useEffect(() => window.relay?.onModerationApproval(item => {
    const actions = { delete: 'Удалить сообщение', timeout: `Заблокировать на ${item.duration} с`, ban: 'Заблокировать бессрочно' };
    const approved = window.confirm(`Запрос API (${item.platform}): ${actions[item.action]} пользователя ${item.userName}?`);
    window.relay?.moderationDecide(item.id, approved).catch(() => setLogs(items => ['Не удалось обработать запрос модерации', ...items].slice(0, 200)));
  }), []);

  const time = (seconds: number) => `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`;
  const saveConnections = (next: Connection[]) => setConnections(next);
  const toggle = (id: number) => {
    const target = connections.find((connection) => connection.id === id);
    if (!target) return;

    if (target.enabled) {
      window.relay?.stop(id).catch(() => undefined);
      saveConnections(connections.map((connection) => connection.id === id ? { ...connection, enabled: false, state: 'disabled', uptime: 0 } : connection));
      if (connections.filter((connection) => connection.id !== id && connection.enabled).length === 0) setRunning(false);
      return;
    }

    const updated: Connection = { ...target, enabled: true, state: running ? 'connecting' : 'ready', uptime: 0, bitrateMbps: undefined };
    saveConnections(connections.map((connection) => connection.id === id ? updated : connection));
    if (running) window.relay?.start([updated], input.url).catch(() => undefined);
  };
  const updateActive = (patch: Partial<Connection>) => active && saveConnections(connections.map((connection) => connection.id === active.id ? { ...connection, ...patch } : connection));
  const runDiagnostics = () => {
    if (!window.relay) return;
    setDiagnosticsChecking(true);
    setDiagnosticsError(null);
    window.relay.diagnose(connections).then((result) => {
      setDiagnostics(result);
      setInput(result.input);
    }).catch(() => setDiagnosticsError('Не удалось выполнить проверку.')).finally(() => setDiagnosticsChecking(false));
  };
  const remove = (id: number) => {
    const next = connections.filter((connection) => connection.id !== id);
    window.relay?.stop(id).catch(() => undefined);
    if (!next.some(connection => connection.enabled)) setRunning(false);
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
    setLogs((items) => [`Добавлено назначение: ${connection.name}`, ...items].slice(0, 200));
  };
  const start = () => {
    if (!canStart) return;
    setRunning(true);
    saveConnections(connections.map((connection) => connection.enabled ? { ...connection, state: 'connecting', uptime: 0, bitrateMbps: undefined } : connection));
    window.relay?.start(connections.filter((connection) => connection.enabled), input.url).catch(() => undefined);
    setLogs((items) => ['Мультистрим запущен: подключаем платформы', ...items].slice(0, 200));
  };
  const stop = () => {
    setRunning(false);
    window.relay?.stop().catch(() => undefined);
    saveConnections(connections.map((connection) => connection.state === 'live' || connection.state === 'connecting' ? { ...connection, state: 'ready', uptime: 0, bitrateMbps: undefined } : connection));
    setLogs((items) => ['Мультистрим остановлен', ...items].slice(0, 200));
  };
  const copy = (value: string) => navigator.clipboard?.writeText(value).then(() => setLogs((items) => ['Скопировано в буфер обмена', ...items].slice(0, 200))).catch(() => undefined);
  const checkForUpdate = () => {
    if (!window.relay) {
      setUpdate({ status: 'dev' });
      return;
    }
    setUpdate({ status: 'checking' });
    window.relay.checkForUpdate().then((result) => setUpdate(result)).catch((error) => setUpdate({ status: 'error', message: String(error) }));
  };
  const updateText: Record<UpdateState, string> = { idle: 'Проверяем наличие обновлений…', checking: 'Проверяем наличие обновлений…', current: 'Нет доступных обновлений', available: `Найдено обновление v${update.version ?? ''}. Загрузка начнётся автоматически.`.trim(), downloading: update.version ? `Скачиваем обновление v${update.version} автоматически…` : 'Скачиваем обновление автоматически…', downloaded: 'Обновление загружено. Перезапустите приложение для установки.', dev: 'Проверка обновлений доступна в установленном приложении', error: 'Не удалось проверить обновления' };

  if (configStatus === 'loading') return <main><h1>Relay Multistream</h1><p role="status">Загрузка подключений…</p></main>;

  return <div className="app">
    <aside>
      <div className="brand"><div className="brandmark"><Radio size={18} /></div><span>RELAY</span><small>v{version}</small></div>
      <nav>
        <button className="nav active"><LayoutDashboard size={18} />Обзор</button>
        <button className={`nav ${showObs ? 'active' : ''}`} onClick={() => setShowObs(true)}><MonitorUp size={18} />OBS</button>
        <button className={`nav ${showChat ? 'active' : ''}`} onClick={() => setShowChat(true)}><Radio size={18} />Чат</button>
        <button className={`nav ${showApi ? 'active' : ''}`} onClick={() => setShowApi(true)}><ShieldCheck size={18} />API</button>
        <button className={`nav ${showStatistics ? 'active' : ''}`} onClick={() => setShowStatistics(true)}><Activity size={18} />Аналитика</button>
        <button className={`nav ${showEvents ? 'active' : ''}`} onClick={() => setShowEvents(true)}><Zap size={18} />События</button>
        <button className={`nav ${showAutomation ? 'active' : ''}`} onClick={() => setShowAutomation(true)}><Zap size={18} />Автоматизация</button>
        <button className={`nav ${showGuide ? 'active' : ''}`} onClick={() => setShowGuide(true)}><BookOpen size={18} />Руководство</button>
        <button className="nav" onClick={() => setShowSettings(true)}><RefreshCw size={18} />Обновление</button>
      </nav>
      <div className="side-title">ПЛАТФОРМЫ <button aria-label="Добавить платформу" disabled={configStatus !== 'ready'} onClick={() => setShowConnectionModal(true)}><Plus size={15} /></button></div>
      <div className="platforms">
        {connections.length === 0 ? <p className="side-empty">Пока нет назначений</p> : connections.map((connection) => <button className={`platform ${selected === connection.id ? 'selected' : ''}`} onClick={() => setSelected(connection.id)} key={connection.id}><span className={`dot ${colors[connection.state]}`} /><span>{connection.name}</span><span className="platform-state">{labels[connection.state]}</span></button>)}
      </div>
      <div className="side-foot"><ShieldCheck size={16} /><span>Ключи хранятся локально</span></div>
    </aside>
    <main>
      <header>
        <div><div className="eyebrow">ОБЗОР / МУЛЬТИСТРИМ</div><h1>Центр управления</h1><p>Один поток. Несколько платформ.</p></div>
        <div className="header-right"><div className="status-pill"><span className={`dot ${streamInterrupted ? 'error' : activeLiveConnections.length > 0 ? 'live' : 'connecting'}`} />{streamInterrupted ? 'Трансляция прервана' : activeLiveConnections.length > 0 ? 'Мультистрим в эфире' : running ? 'Подключаем платформы' : canStart ? 'Готово к запуску' : 'Требуется настройка'}</div><button className="icon-btn" aria-label="Открыть руководство" onClick={() => setShowGuide(true)}><CircleHelp size={18} /></button></div>
      </header>
      {configStatus === 'error' && <p role="alert" className="error-note">Не удалось загрузить настройки площадок. Сохранённый файл не изменён; управление площадками отключено. Проверьте системное шифрование и перезапустите программу.</p>}
      {saveError && <p role="alert" className="error-note">Не удалось сохранить подключения. Проверьте доступность системного шифрования и права на папку настроек.</p>}
      <section className="hero">
        <div><div className="hero-kicker"><Zap size={15} /> LIVE CONTROL</div><h2>{streamInterrupted ? 'Трансляция прервана' : activeLiveConnections.length > 0 ? 'Трансляция идёт' : running ? 'Подключаем платформы…' : 'Настройте поток перед запуском'}</h2><p>{streamInterrupted ? 'Проверьте последние события: Relay покажет ответ платформы.' : activeLiveConnections.length > 0 ? 'Поток отправляется на выбранные платформы.' : running ? 'Relay устанавливает соединение с выбранными платформами.' : setupMessage}</p></div>
        {running ? <button className="stop" onClick={stop}><span />Остановить</button> : enabledCount === 0 ? <button className="start" disabled={configStatus !== 'ready'} onClick={() => setShowConnectionModal(true)}><Plus size={17} />Добавить платформу</button> : <button className="start" disabled={!canStart} onClick={start}><Radio size={17} />Запустить мультистрим</button>}
      </section>
      <section className={`source-card ${input.receiving ? 'received' : ''}`}>
        <div className="source-icon"><MonitorUp size={21} /></div>
        <div className="source-copy"><div className="source-title"><span>ИСТОЧНИК ТРАНСЛЯЦИИ</span><strong>OBS Studio</strong></div><p>{input.receiving ? 'Поток получен. Можно запускать выбранные платформы.' : 'Настройте OBS на отправку потока в Relay.'}</p></div>
        <div className="source-status"><span className={`dot ${input.receiving ? 'live' : 'connecting'}`} />{input.receiving ? 'ПОТОК ПОЛУЧЕН' : 'ОЖИДАЕМ OBS'}</div>
        <button className="outline-btn" onClick={() => setShowObsHelp(!showObsHelp)}>{showObsHelp ? 'Скрыть настройки' : 'Настроить OBS'}</button>
      </section>
      {showObsHelp && <section className="obs-guide"><div><span>СЕРВЕР В OBS</span><code>{input.server}</code><button aria-label="Скопировать сервер" onClick={() => copy(input.server)}><Clipboard size={15} /></button></div><div><span>КЛЮЧ ПОТОКА В OBS</span><code>{input.key || 'Оставьте пустым'}</code></div><p>В OBS откройте «Настройки → Трансляция», выберите «Настраиваемый…», вставьте сервер и оставьте поле ключа пустым. Затем нажмите «Запустить трансляцию» в OBS.</p></section>}
      <div className="metrics">
        <div><span>АКТИВНЫЕ ПЛАТФОРМЫ</span><strong>{enabledCount ? <>{activeLiveConnections.length} <em>/ {enabledCount}</em></> : 'Нет целей'}</strong></div>
        <div><span>БИТРЕЙТ НА ПЛАТФОРМЫ</span><strong>{!running || liveBitrates.length === 0 ? '—' : outputBitrateMbps.toFixed(1)} <em>{running && liveBitrates.length > 0 ? 'Мбит/с' : ''}</em></strong></div>
        <div><span>ВРЕМЯ В ЭФИРЕ</span><strong>{time(liveUptime)}</strong></div>
        <div><span>ВХОДНОЙ ПОТОК</span><strong className={input.receiving ? 'online' : 'waiting'}><i />{input.receiving ? 'ПОЛУЧЕН' : 'НЕ ПОДКЛЮЧЁН'}</strong></div>
      </div>
      <section className="content">
        <div className="panel connections">
          <div className="panel-head"><div><h3>Платформы-назначения</h3><p>Куда Relay отправляет поток из OBS</p></div><button className="add-btn" disabled={configStatus !== 'ready'} onClick={() => setShowConnectionModal(true)}><Plus size={16} />Добавить</button></div>
          {connections.length === 0 ? <div className="empty-table"><Radio size={27} /><b>{configStatus === 'error' ? 'Настройки площадок недоступны' : 'Пока нет платформ'}</b><p>Добавьте YouTube, Twitch, VK, Kick или другое RTMP-назначение.</p><button className="outline-btn" disabled={configStatus !== 'ready'} onClick={() => setShowConnectionModal(true)}><Plus size={15} />Добавить первую платформу</button></div> : <div className="table"><div className="tr th"><span>ПЛАТФОРМА</span><span>RTMP АДРЕС</span><span>СТАТУС</span><span>ВРЕМЯ</span><span /></div>{connections.map((connection) => <div className="tr" key={connection.id}><span className="platform-name"><span className={`logo ${connection.name.toLowerCase().includes('youtube') ? 'youtube' : connection.name.toLowerCase().includes('twitch') ? 'twitch' : connection.name.toLowerCase().includes('kick') ? 'kick' : 'vk'}`}>{connection.name[0]}</span><b>{connection.name}</b></span><span className="url">{destinationLabel(connection.url)}</span><span><span className={`badge ${colors[connection.state]}`}><i />{labels[connection.state]}</span></span><span className="uptime">{time(connection.uptime)}</span><span className="actions"><button aria-label={`Включить ${connection.name}`} onClick={() => toggle(connection.id)} className={connection.enabled ? 'switch on' : 'switch'}><i /></button><button aria-label={`Удалить ${connection.name}`} className="trash" onClick={() => remove(connection.id)}><Trash2 size={15} /></button></span></div>)}</div>}
        </div>
        <div className="right-col">
          <div className="panel details"><div className="panel-head"><div><h3>Детали подключения</h3><p>{active ? 'Настройки выбранной платформы' : 'Выберите платформу из списка'}</p></div></div>{active ? <><label>НАЗВАНИЕ<input value={active.name} onChange={(event) => updateActive({ name: event.target.value })} /></label><label>RTMP URL<div className="input-icon"><Link2 size={15} /><input type={showKey ? 'text' : 'password'} value={active.url} onChange={(event) => updateActive({ url: event.target.value })} /></div></label><label>STREAM KEY<div className="input-icon"><ShieldCheck size={15} /><input type={showKey ? 'text' : 'password'} value={active.key} onChange={(event) => updateActive({ key: event.target.value })} /><button aria-label="Показать или скрыть адрес и ключ" onClick={() => setShowKey(!showKey)}>{showKey ? <EyeOff size={16} /> : <Eye size={16} />}</button></div></label><div className="security"><ShieldCheck size={17} /><div><b>Защищённое хранение</b><span>Ключ шифруется при сохранении и используется для подключения к площадке</span></div></div></> : <div className="empty-details"><Link2 size={24} /><b>Платформа не выбрана</b><p>Выберите существующую или добавьте новую платформу.</p></div>}</div>
          <div className="panel diagnostics"><div className="panel-head"><div><h3>Диагностика</h3><p>Проверка потока OBS и RTMP-адресов</p></div><button className="outline-btn" disabled={diagnosticsChecking} onClick={runDiagnostics}><RefreshCw size={15} />{diagnosticsChecking ? 'Проверяем…' : 'Проверить'}</button></div>{diagnosticsError && <p className="error-note">{diagnosticsError}</p>}{diagnostics ? <div className="diagnostics-list"><div className="diagnostic-row"><span>Поток OBS</span><b className={diagnostics.input.receiving ? 'ok' : 'problem'}>{diagnostics.input.receiving ? 'Получен' : 'Не подключён'}</b></div><div className="diagnostic-row"><span>Видео</span><b>{diagnostics.input.video ? [diagnostics.input.video.codec, diagnostics.input.video.width && diagnostics.input.video.height ? `${diagnostics.input.video.width}×${diagnostics.input.video.height}` : '', diagnostics.input.video.fps ? `${diagnostics.input.video.fps} FPS` : ''].filter(Boolean).join(' · ') : 'Не определено'}</b></div><div className="diagnostic-row"><span>Аудио</span><b>{diagnostics.input.audio?.codec ?? 'Не определено'}</b></div><div className="diagnostic-row"><span>Битрейт из OBS</span><b>{diagnostics.input.inboundBitrateMbps == null ? 'Подождите 3 секунды' : `${diagnostics.input.inboundBitrateMbps.toFixed(1)} Мбит/с`}</b></div><div className="diagnostics-targets">{diagnostics.targets.length ? diagnostics.targets.map((target) => <div className="diagnostic-target" key={target.id}><span className={`dot ${target.status === 'ok' ? 'live' : 'error'}`} /><div><b>{target.name}</b><span>{target.message}</span></div></div>) : <p>Нет включённых площадок для проверки.</p>}</div></div> : <div className="diagnostics-empty">Нажмите «Проверить» перед запуском, чтобы убедиться, что OBS подключён, а серверы площадок доступны.</div>}</div>
          <div className="panel log"><div className="panel-head"><div><h3>Последние события</h3><p>Системный журнал</p></div><Activity size={17} /></div>{logs.slice(0, 4).map((log, index) => <div className="log-row" key={`${log}-${index}`}><span className={index === 0 ? 'log-dot active' : 'log-dot'} /><span>{log}</span><time>сейчас</time></div>)}</div>
        </div>
      </section>
    </main>
    {showConnectionModal && <div className="modal-bg"><div className="modal"><button className="close" aria-label="Закрыть" onClick={() => setShowConnectionModal(false)}><X size={18} /></button><h2>Новое назначение</h2><p>Добавьте RTMP-платформу, куда Relay отправит поток из OBS.</p><label>НАЗВАНИЕ<input placeholder="Например, YouTube" value={form.name} onChange={(event) => setForm({ ...form, name: event.target.value })} /></label><label>RTMP URL<input placeholder="rtmp://…" value={form.url} onChange={(event) => setForm({ ...form, url: event.target.value })} /></label><label>STREAM KEY<input type="password" placeholder="Введите ключ платформы" value={form.key} onChange={(event) => setForm({ ...form, key: event.target.value })} /></label><button className="start full" disabled={!form.name.trim() || !form.url.trim() || !form.key.trim()} onClick={add}>Сохранить платформу</button></div></div>}
    {showGuide && <div className="modal-bg"><section className="modal guide-modal" aria-label="Руководство Relay"><button className="close" aria-label="Закрыть" onClick={() => setShowGuide(false)}><X size={18} /></button><div className="guide-heading"><div className="guide-icon"><BookOpen size={20} /></div><div><span>RELAY MULTISTREAM</span><h2>Руководство по запуску</h2><p>От OBS до первого эфира — по шагам.</p></div></div><div className="guide-steps"><article><b>1</b><div><h3>Подайте поток из OBS</h3><p>В OBS откройте «Настройки → Трансляция», выберите «Настраиваемый…» и укажите сервер Relay.</p><code>{input.server}</code><button className="guide-copy" onClick={() => copy(input.server)}><Clipboard size={14} />Скопировать сервер</button><p className="guide-note">Поле «Ключ потока» в OBS оставьте пустым.</p></div></article><article><b>2</b><div><h3>Добавьте площадку</h3><p>Нажмите «Добавить», впишите название, RTMP-адрес и ключ из кабинета площадки. Ключ хранится локально в зашифрованном виде.</p></div></article><article><b>3</b><div><h3>Проверьте соединение</h3><p>Нажмите «Проверить» в блоке «Диагностика». Должны появиться «Поток OBS: Получен» и зелёная отметка у нужной площадки.</p></div></article><article><b>4</b><div><h3>Запустите мультистрим</h3><p>Включите нужные тумблеры и нажмите «Запустить мультистрим». Статус «В эфире» означает, что площадка приняла поток.</p></div></article></div><div className="guide-grid"><section><h3>Если Twitch не подключается</h3><p>Используйте адрес <code>rtmp://ingest.global-contribute.live-video.net/app</code> и текущий ключ Twitch. Если через 30 секунд появится ошибка, посмотрите «Последние события».</p></section><section><h3>Управление эфиром</h3><p>Тумблер останавливает только одну площадку. Кнопка «Остановить» завершает весь мультистрим, но не выключает OBS.</p></section><section><h3>Безопасность</h3><p>Не отправляйте ключи трансляций в чат и не показывайте их на скриншотах. При подозрении на утечку обновите ключ в кабинете площадки.</p></section></div></section></div>}
    {showObs && window.relay && <ObsPanel bridge={window.relay} close={() => setShowObs(false)} />}
    {showChat && window.relay && <ChatPanel bridge={window.relay} close={() => setShowChat(false)} />}
    {showApi && window.relay && <ApiPanel bridge={window.relay} close={() => setShowApi(false)} />}
    {showStatistics && window.relay && <StatisticsPanel bridge={window.relay} close={() => setShowStatistics(false)} />}
    {showEvents && window.relay && <EventsPanel bridge={window.relay} close={() => setShowEvents(false)} />}
    {showAutomation && window.relay && <AutomationPanel bridge={window.relay} close={() => setShowAutomation(false)} />}
    {showSettings && <div className="modal-bg"><div className="modal settings-modal" style={{ maxHeight: '90vh', overflow: 'auto' }}><button className="close" aria-label="Закрыть" onClick={() => setShowSettings(false)}><X size={18} /></button><h2>Настройки и обновление</h2><div className="setting-row update-row"><div><b>Обновления</b><span>{updateText[update.status]}</span></div>{update.status === 'downloaded' ? <button className="start" onClick={() => window.relay?.installUpdate()}>Перезапустить</button> : <button className="outline-btn" disabled={update.status === 'checking' || update.status === 'downloading' || update.status === 'available'} onClick={checkForUpdate}><RefreshCw size={15} />{update.status === 'downloading' || update.status === 'available' ? 'Скачивается…' : 'Проверить'}</button>}</div>{update.message && <p className="error-note">{update.message}</p>}
      <div className="setting-row"><div><b>Резервные копии подключений</b><span>Перед восстановлением остановите выходы. Текущие настройки будут сохранены в зашифрованной копии.</span></div><button onClick={() => window.relay?.configBackups().then(setBackups).catch(() => setSaveError(true))}>Показать</button></div>
      {backups && (backups.length ? backups.map(backup => <div className="setting-row" key={backup.name}><span>{new Date(backup.modifiedAt).toLocaleString()}</span><button onClick={() => { if (window.confirm('Восстановить выбранные подключения? Текущие настройки будут сохранены, интерфейс перезагрузится.')) window.relay?.configRestore(backup.name).catch(() => setSaveError(true)); }}>Восстановить</button></div>) : <p>Зашифрованных копий нет.</p>)}
      {saveError && <p role="alert" className="error-note">Не удалось сохранить или восстановить настройки. Проверьте шифрование и остановите выходные потоки.</p>}
    </div></div>}
  </div>;
}

createRoot(document.getElementById('root')!).render(<React.StrictMode><App /></React.StrictMode>);
