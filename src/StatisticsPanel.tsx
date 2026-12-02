import React, { useEffect, useState } from 'react';

type Session = { startedAt: string; endedAt: string; durationSeconds: number; targets: number[]; errors: number; reconnects: number; messages: number; subscriptions: number; donations: number };
type Snapshot = { current: Omit<Session, 'endedAt' | 'subscriptions' | 'donations'> | null; history: Session[]; persistenceOk: boolean; systemCpuPercent: number | null; systemRamUsedBytes: number; relayRamBytes: number; gpuPercent: number | null; vramBytes: number | null; viewerCounts: null };
export type StatisticsBridge = { statsSnapshot(): Promise<Snapshot | null>; twitchViewers(): Promise<{ viewers: number | null; live: boolean; at: string } | null>; youtubeViewers(): Promise<{ viewers: number; at: string } | null> };
export function StatisticsPanel({ bridge, close }: { bridge: StatisticsBridge; close: () => void }) {
  const [data, setData] = useState<Snapshot | null>(null);
  const [error, setError] = useState('');
  const [viewers, setViewers] = useState<{ viewers: number | null; live: boolean; at: string } | null>(null);
  const [youtubeViewers, setYouTubeViewers] = useState<{ viewers: number; at: string } | null>(null);
  useEffect(() => { const refresh = () => bridge.statsSnapshot().then(setData).catch(() => setError('Статистика недоступна')); refresh(); const timer = window.setInterval(refresh, 5000); return () => window.clearInterval(timer); }, [bridge]);
  useEffect(() => { const refresh = () => bridge.twitchViewers().then(setViewers).catch(() => setViewers(null)); refresh(); const timer = window.setInterval(refresh, 30000); return () => window.clearInterval(timer); }, [bridge]);
  useEffect(() => { const refresh = () => bridge.youtubeViewers().then(setYouTubeViewers).catch(() => setYouTubeViewers(null)); refresh(); const timer = window.setInterval(refresh, 30000); return () => window.clearInterval(timer); }, [bridge]);
  const mb = (bytes: number) => `${Math.round(bytes / 1048576)} МБ`;
  return <div className="modal-bg"><section className="modal guide-modal" aria-label="Аналитика" style={{ maxHeight: '90vh', overflow: 'auto' }}>
    <button className="close" aria-label="Закрыть" onClick={close}>×</button><h2>Аналитика</h2>
    {error && <p role="alert" className="error-note">{error}</p>}
    {data && <><p>CPU компьютера: {data.systemCpuPercent == null ? 'измерение…' : `${data.systemCpuPercent.toFixed(1)}%`} · RAM компьютера: {mb(data.systemRamUsedBytes)} · RAM процесса Relay: {mb(data.relayRamBytes)}</p>
      <p>GPU и VRAM: нет данных. Twitch: {viewers ? viewers.live ? `${viewers.viewers} зрителей` : 'трансляция не найдена' : 'зрители неизвестны'}. YouTube: {youtubeViewers ? `${youtubeViewers.viewers} зрителей` : 'зрители неизвестны'}.</p>
      {!data.persistenceOk && <p role="alert" className="error-note">Не удалось прочитать или сохранить историю статистики.</p>}
      {data.current ? <p>Текущий сеанс: {data.current.durationSeconds} с, площадок {data.current.targets.length}, сообщений {data.current.messages}, ошибок {data.current.errors}, повторов {data.current.reconnects}.</p> : <p>Сеанс Relay не запущен.</p>}
      <h3>Завершённые сеансы</h3>{data.history.slice().reverse().map((entry, i) => <div className="setting-row" key={`${entry.startedAt}-${i}`}><span>{new Date(entry.startedAt).toLocaleString()}</span><span>{entry.durationSeconds} с · площадок {entry.targets.length} · сообщений {entry.messages} · ошибок {entry.errors} · повторов {entry.reconnects}</span></div>)}
    </>}
  </section></div>;
}
