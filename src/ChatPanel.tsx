import React, { useEffect, useState } from 'react';

type State = 'disconnected' | 'connecting' | 'connected' | 'reconnecting' | 'error';
type RelayEvent = { id: string; source: string; kind: string; at: string; text: string; userName?: string; userId?: string; avatar?: string; filtered?: boolean; badges?: string[]; emotes?: { id: string; text: string }[]; fragments?: { text: string; emoteId?: string }[] };
export type ChatBridge = {
  chatList(): Promise<RelayEvent[]>;
  twitchStatus(): Promise<State>;
  twitchCapabilities(): Promise<string[]>;
  twitchConnect(config: { clientId: string; token: string; broadcasterId: string }): Promise<void>;
  twitchDisconnect(): Promise<void>;
  twitchSend(message: string, replyId?: string): Promise<boolean>;
  twitchModerate(action: 'delete' | 'timeout' | 'ban', messageId: string, userId: string, duration?: number): Promise<boolean>;
  youtubeStatus(): Promise<State>;
  youtubeConnect(config: { token: string; liveChatId?: string; videoId?: string }): Promise<void>;
  youtubeDisconnect(): Promise<void>;
  youtubeSend(message: string): Promise<boolean>;
  youtubeModerate(action: 'delete' | 'timeout' | 'ban', messageId: string, userId: string, duration?: number): Promise<boolean>;
  filterGet(): Promise<{ words: string[]; spam: boolean }>;
  filterSave(config: { words: string[]; spam: boolean }): Promise<{ words: string[]; spam: boolean }>;
  moderationLog(): Promise<{ id: string; at: string; platform: string; action: string; userId: string; status: string }[]>;
  onRelayEvent(callback: (event: RelayEvent) => void): () => void;
  onTwitchStatus(callback: (state: State) => void): () => void;
  onYouTubeStatus(callback: (state: State) => void): () => void;
};

export function ChatPanel({ bridge, close }: { bridge: ChatBridge; close: () => void }) {
  const [state, setState] = useState<State>('disconnected');
  const [youtubeState, setYouTubeState] = useState<State>('disconnected');
  const [records, setRecords] = useState<RelayEvent[]>([]);
  const [clientId, setClientId] = useState('');
  const [token, setToken] = useState('');
  const [broadcasterId, setBroadcasterId] = useState('');
  const [youtubeToken, setYouTubeToken] = useState('');
  const [liveChatId, setLiveChatId] = useState('');
  const [videoId, setVideoId] = useState('');
  const [destination, setDestination] = useState<'Twitch' | 'YouTube'>('Twitch');
  const [filter, setFilter] = useState('');
  const [message, setMessage] = useState('');
  const [reply, setReply] = useState<RelayEvent | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [capabilities, setCapabilities] = useState<string[]>([]);
  const [words, setWords] = useState('');
  const [spam, setSpam] = useState(false);
  const [showFiltered, setShowFiltered] = useState(false);
  const [audit, setAudit] = useState<{ id: string; at: string; platform: string; action: string; userId: string; status: string }[] | null>(null);
  useEffect(() => {
    const removeEvent = bridge.onRelayEvent(event => setRecords(current => [...current.filter(x => !(x.id === event.id && x.source === event.source)), event].slice(-500)));
    const removeStatus = bridge.onTwitchStatus(setState);
    const removeYouTubeStatus = bridge.onYouTubeStatus(setYouTubeState);
    bridge.chatList().then(initial => setRecords(current => [...initial.filter(x => !current.some(y => y.id === x.id && y.source === x.source)), ...current].slice(-500))).catch(() => setError('Не удалось загрузить события'));
    bridge.twitchStatus().then(setState).catch(() => setState('error'));
    bridge.youtubeStatus().then(setYouTubeState).catch(() => setYouTubeState('error'));
    bridge.filterGet().then(config => { setWords(config.words.join('\n')); setSpam(config.spam); }).catch(() => setError('Не удалось прочитать фильтр чата'));
    return () => { removeEvent(); removeStatus(); removeYouTubeStatus(); };
  }, [bridge]);
  useEffect(() => { if (state === 'connected') bridge.twitchCapabilities().then(setCapabilities).catch(() => setCapabilities([])); else setCapabilities([]); }, [state, bridge]);
  async function send() {
    setBusy(true); setError('');
    try { if (destination === 'Twitch') await bridge.twitchSend(message, reply?.id); else await bridge.youtubeSend(message); setMessage(''); setReply(null); }
    catch { setError('Площадка не подтвердила отправку. Проверьте права токена и соединение.'); }
    finally { setBusy(false); }
  }
  async function moderate(action: 'delete' | 'timeout' | 'ban', item: RelayEvent) {
    if (!item.userId) return;
    const labels = { delete: 'Удалить сообщение', timeout: 'Заблокировать на 10 минут', ban: 'Заблокировать бессрочно' };
    if (!window.confirm(`${labels[action]}: ${item.userName || item.userId}?`)) return;
    setBusy(true); setError('');
    try { if (item.source === 'Twitch') await bridge.twitchModerate(action, item.id, item.userId, action === 'timeout' ? 600 : undefined); else if (item.source === 'YouTube') await bridge.youtubeModerate(action, item.id, item.userId, action === 'timeout' ? 600 : undefined); }
    catch { setError('Площадка не подтвердила действие. Проверьте права модератора.'); }
    finally { setBusy(false); }
  }
  const labels: Record<State, string> = { disconnected: 'отключён', connecting: 'подключение', connected: 'подключён', reconnecting: 'переподключение', error: 'ошибка подключения' };
  const shown = records.filter(item => item.kind === 'chat' && (showFiltered || !item.filtered) && `${item.source} ${item.userName ?? ''} ${item.text}`.toLocaleLowerCase().includes(filter.toLocaleLowerCase()));
  return <div className="modal-bg"><section className="modal guide-modal" aria-label="Общий чат" style={{ maxHeight: '90vh', overflow: 'auto' }}>
    <button className="close" aria-label="Закрыть" onClick={close}>×</button><h2>Чат</h2><p>Twitch: {labels[state]}</p>
    {state === 'connected' && <p>Подключённые типы событий: {capabilities.length ? capabilities.join(', ') : 'нет подтверждённых подписок'}.</p>}
    {(state === 'disconnected' || state === 'error') ? <>
      <label>Client ID<input value={clientId} onChange={e => setClientId(e.target.value)} /></label>
      <label>OAuth-токен<input type="password" value={token} onChange={e => setToken(e.target.value)} /></label>
      <label>ID владельца канала<input value={broadcasterId} onChange={e => setBroadcasterId(e.target.value)} /></label>
      <p>Для чтения нужен user:read:chat, для отправки — user:write:chat. Токен остаётся только в памяти до отключения.</p>
      <button className="start" disabled={!clientId || !token || !broadcasterId} onClick={() => { setError(''); bridge.twitchConnect({ clientId, token, broadcasterId }).catch(() => setError('Twitch не подтвердил подключение или права токена')); setToken(''); }}>Подключить Twitch</button>
    </> : <button onClick={() => bridge.twitchDisconnect()}>Отключить Twitch</button>}
    <p>YouTube: {labels[youtubeState]}</p>
    {(youtubeState === 'disconnected' || youtubeState === 'error') ? <>
      <label>OAuth-токен YouTube<input type="password" value={youtubeToken} onChange={e => setYouTubeToken(e.target.value)} /></label>
      <label>Live Chat ID<input value={liveChatId} onChange={e => setLiveChatId(e.target.value)} /></label>
      <label>ID видео YouTube<input value={videoId} onChange={e => setVideoId(e.target.value)} /></label>
      <p>Достаточно указать ID видео или ID чата. Для счётчика зрителей нужен ID видео.</p>
      <p>Для отправки и модерации требуется разрешение youtube.force-ssl. Чтение расходует квоту API. Токен остаётся в памяти до отключения.</p>
      <button className="start" disabled={!youtubeToken || (!liveChatId && !videoId)} onClick={() => { setError(''); bridge.youtubeConnect({ token: youtubeToken, liveChatId, videoId }).catch(() => setError('YouTube не подтвердил доступ к чату')); setYouTubeToken(''); }}>Подключить YouTube</button>
    </> : <button onClick={() => bridge.youtubeDisconnect()}>Отключить YouTube</button>}
    {error && <p role="alert" className="error-note">{error}</p>}
    <details><summary>Фильтр и запрещённые слова</summary><p>По одному слову или фразе в строке. Фильтр скрывает сообщения в Relay и виджете, но не удаляет их на площадке.</p>
      <textarea value={words} onChange={e => setWords(e.target.value)} rows={3} /><label><input type="checkbox" checked={spam} onChange={e => setSpam(e.target.checked)} /> Скрывать повтор одного сообщения в течение 10 секунд</label>
      <button onClick={() => bridge.filterSave({ words: words.split('\n').map(x => x.trim()).filter(Boolean), spam }).then(config => { setWords(config.words.join('\n')); setError(''); }).catch(() => setError('Не удалось сохранить фильтр'))}>Сохранить фильтр</button>
      <label><input type="checkbox" checked={showFiltered} onChange={e => setShowFiltered(e.target.checked)} /> Показывать скрытые сообщения</label></details>
    <label>Фильтр<input value={filter} onChange={e => setFilter(e.target.value)} placeholder="Имя, текст или площадка" /></label>
    <div style={{ maxHeight: 300, overflow: 'auto' }} aria-label="Сообщения">
      {shown.map(item => <div className="setting-row" key={`${item.source}:${item.id}`}><div>{item.avatar && <img src={item.avatar} alt="" width="32" height="32" referrerPolicy="no-referrer" />} <b>{item.source} · {item.userName || 'Пользователь'}</b> {item.filtered && <small>[фильтр] </small>}{item.badges?.map(b => <small key={b}>[{b}] </small>)}<p>{item.fragments?.length ? item.fragments.map((fragment, i) => fragment.emoteId ? <img key={i} src={`https://static-cdn.jtvnw.net/emoticons/v2/${fragment.emoteId}/default/dark/1.0`} alt={fragment.text} title={fragment.text} referrerPolicy="no-referrer" /> : <React.Fragment key={i}>{fragment.text}</React.Fragment>) : item.text}</p></div>
        <div>{item.source === 'Twitch' && <button onClick={() => { setDestination('Twitch'); setReply(item); }}>Ответить</button>}{' '}{item.userId && <><button disabled={busy} onClick={() => moderate('delete', item)}>Удалить</button>{' '}<button disabled={busy} onClick={() => moderate('timeout', item)}>Тайм-аут</button>{' '}<button disabled={busy} onClick={() => moderate('ban', item)}>Бан</button></>}</div></div>)}
    </div>
    {reply && <p>Ответ для {reply.userName} <button onClick={() => setReply(null)}>Отмена</button></p>}
    <label>Площадка<select value={destination} onChange={e => { setDestination(e.target.value as 'Twitch' | 'YouTube'); setReply(null); }}><option>Twitch</option><option>YouTube</option></select></label>
    <label>Сообщение<input maxLength={destination === 'Twitch' ? 500 : 200} value={message} onChange={e => setMessage(e.target.value)} /></label><button className="start" disabled={busy || (destination === 'Twitch' ? state : youtubeState) !== 'connected' || !message.trim()} onClick={send}>Отправить в {destination}</button>
    <p>Модерация требует прав площадки и отдельного подтверждения каждого действия. Ответ на конкретное сообщение поддерживается для Twitch.</p>
    <button onClick={() => bridge.moderationLog().then(setAudit).catch(() => setError('Не удалось прочитать журнал модерации'))}>Показать журнал модерации</button>
    {audit && <div>{audit.slice().reverse().map((entry, i) => <p key={`${entry.id}-${i}`}>{entry.at} · {entry.platform} · {entry.action} · {entry.userId} · {entry.status}</p>)}</div>}
  </section></div>;
}
