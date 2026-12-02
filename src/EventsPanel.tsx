import React, { useEffect, useState } from 'react';
import type { ChatBridge } from './ChatPanel';

type Event = Awaited<ReturnType<ChatBridge['chatList']>>[number];
type State = 'disconnected' | 'connecting' | 'connected' | 'reconnecting' | 'error';
export type DonationBridge = { donationStatus(): Promise<State>; donationConnect(token: string): Promise<void>; donationDisconnect(): Promise<void>; onDonationStatus(callback: (state: State) => void): () => void };
export function EventsPanel({ bridge, close }: { bridge: ChatBridge & DonationBridge; close: () => void }) {
  const [events, setEvents] = useState<Event[]>([]);
  const [error, setError] = useState('');
  const [kind, setKind] = useState('all');
  const [state, setState] = useState<State>('disconnected');
  const [token, setToken] = useState('');
  useEffect(() => {
    const off = bridge.onRelayEvent(event => setEvents(current => [...current.filter(x => !(x.id === event.id && x.source === event.source)), event].slice(-500)));
    const offStatus = bridge.onDonationStatus(setState);
    bridge.donationStatus().then(setState).catch(() => setState('error'));
    bridge.chatList().then(initial => setEvents(current => [...initial.filter(x => !current.some(y => y.id === x.id && y.source === x.source)), ...current].slice(-500))).catch(() => setError('Не удалось получить события'));
    return () => { off(); offStatus(); };
  }, [bridge]);
  const shown = events.filter(event => event.kind !== 'chat' && (kind === 'all' || event.kind === kind));
  return <div className="modal-bg"><section className="modal guide-modal" aria-label="События и уведомления" style={{ maxHeight: '90vh', overflow: 'auto' }}>
    <button className="close" aria-label="Закрыть" onClick={close}>×</button><h2>События и уведомления</h2>
    <p>Последние события текущего запуска. Получение зависит от подключённой площадки и предоставленных ей прав.</p>
    <p>DonationAlerts: {{ disconnected: 'отключён', connecting: 'подключение', connected: 'подключён', reconnecting: 'переподключение', error: 'ошибка' }[state]}.</p>
    {(state === 'disconnected' || state === 'error') ? <><label>OAuth-токен DonationAlerts<input type="password" value={token} onChange={e => setToken(e.target.value)} /></label><p>Необходимы права oauth-user-show и oauth-donation-subscribe. Токен хранится только в памяти до отключения. Подключение ещё не проверено с реальным аккаунтом.</p><button disabled={!token} onClick={() => { setError(''); bridge.donationConnect(token).catch(() => setError('DonationAlerts не подтвердил подключение')); setToken(''); }}>Подключить</button></> : <button onClick={() => bridge.donationDisconnect()}>Отключить</button>}
    {error && <p role="alert" className="error-note">{error}</p>}
    <label>Тип<select value={kind} onChange={e => setKind(e.target.value)}><option value="all">Все события</option><option value="donation">Платные события</option><option value="subscription">Подписки</option><option value="follow">Подписчики</option><option value="raid">Рейды</option><option value="stream">Трансляция</option><option value="connection">Подключения</option><option value="error">Ошибки</option><option value="moderation">Модерация</option></select></label>
    {shown.length ? shown.slice().reverse().map(event => <div className="setting-row" key={`${event.source}:${event.id}`}><div><b>{event.source} · {event.kind}{event.userName ? ` · ${event.userName}` : ''}</b><span>{event.filtered ? 'Событие скрыто фильтром' : event.text}</span></div><span>{event.at}</span></div>) : <p>Событий пока нет.</p>}
  </section></div>;
}
