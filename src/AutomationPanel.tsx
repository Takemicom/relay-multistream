import React, { useEffect, useState } from 'react';

type Rule = { id: string; enabled: boolean; kind: string; source: string; contains: string; action: 'notify' | 'obs_scene'; value: string; sound: boolean };
export type AutomationBridge = { automationList(): Promise<Rule[]>; automationSave(rules: Rule[]): Promise<Rule[]>; onAutomationError(callback: (message: string) => void): () => void };
export function AutomationPanel({ bridge, close }: { bridge: AutomationBridge; close: () => void }) {
  const [rules, setRules] = useState<Rule[]>([]);
  const [kind, setKind] = useState('error');
  const [source, setSource] = useState('');
  const [contains, setContains] = useState('');
  const [action, setAction] = useState<'notify' | 'obs_scene'>('notify');
  const [value, setValue] = useState('');
  const [sound, setSound] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => { bridge.automationList().then(setRules).catch(() => setError('Не удалось прочитать сценарии; файл не перезаписан')); return bridge.onAutomationError(() => setError('Сценарий не выполнен')); }, [bridge]);
  async function save(next: Rule[]) { setBusy(true); setError(''); try { setRules(await bridge.automationSave(next)); } catch { setError('Не удалось сохранить сценарии'); } finally { setBusy(false); } }
  function add() {
    if (!value.trim()) return;
    if (action === 'obs_scene' && !window.confirm('Разрешить этому событию автоматически переключать сцену OBS?')) return;
    const rule = { id: crypto.randomUUID(), enabled: true, kind, source: source.trim(), contains: contains.trim(), action, value: value.trim(), sound };
    void save([...rules, rule]); setValue('');
  }
  return <div className="modal-bg"><section className="modal guide-modal" aria-label="Автоматизация" style={{ maxHeight: '90vh', overflow: 'auto' }}>
    <button className="close" aria-label="Закрыть" onClick={close}>×</button><h2>Автоматизация</h2><p>Сценарии используют фиксированные действия; текст входящего события не становится командой.</p>
    {error && <p role="alert" className="error-note">{error}</p>}
    {rules.map(rule => <div className="setting-row" key={rule.id}><div><b>{rule.kind} → {rule.action === 'notify' ? 'уведомление' : 'сцена OBS'}</b><span>{rule.value}</span></div><div><label><input type="checkbox" checked={rule.enabled} disabled={busy} onChange={e => { if (e.target.checked && rule.action === 'obs_scene' && !window.confirm('Включить автоматическое переключение сцены OBS?')) return; void save(rules.map(x => x.id === rule.id ? { ...x, enabled: e.target.checked } : x)); }} /> Включён</label><button disabled={busy} onClick={() => save(rules.filter(x => x.id !== rule.id))}>Удалить</button></div></div>)}
    <label>Событие<select value={kind} onChange={e => setKind(e.target.value)}><option value="error">Ошибка</option><option value="connection">Площадка</option><option value="stream">Входящий поток</option><option value="chat">Сообщение чата</option><option value="follow">Подписчик</option><option value="subscription">Платная подписка</option><option value="donation">Донат</option><option value="raid">Рейд</option></select></label>
    <label>Площадка или источник, необязательно<input value={source} onChange={e => setSource(e.target.value)} maxLength={64} /></label>
    <label>Текст события содержит, необязательно<input value={contains} onChange={e => setContains(e.target.value)} maxLength={128} /></label>
    <label>Действие<select value={action} onChange={e => setAction(e.target.value as Rule['action'])}><option value="notify">Системное уведомление</option><option value="obs_scene">Переключить сцену OBS</option></select></label>
    <label>{action === 'notify' ? 'Текст уведомления' : 'Точное имя сцены'}<input value={value} onChange={e => setValue(e.target.value)} maxLength={256} /></label>
    {action === 'notify' && <label><input type="checkbox" checked={sound} onChange={e => setSound(e.target.checked)} /> Системный звук уведомления</label>}
    <button className="start" disabled={busy || !value.trim() || rules.length >= 50} onClick={add}>Добавить сценарий</button>
  </section></div>;
}
