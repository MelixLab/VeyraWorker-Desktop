import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  LuAlarmClock, LuBlocks, LuChevronDown, LuGitBranch, LuHouse, LuLogIn, LuLogOut, LuMenu, LuPlus,
  LuRefreshCw, LuSearch, LuSettings, LuWorkflow, LuX,
} from 'react-icons/lu';
import type { ThemePalette, ThemePreference } from '../api';
import { AccountAvatar } from '../components/AccountIdentity';
import { Button } from '../components/ui/Button';
import { IconButton } from '../components/ui/IconButton';
import { SegmentedControl } from '../components/ui/SegmentedControl';
import { SendButton } from '../components/ChatParts';
import { Spinner } from '../components/ui/Spinner';
import { EmptyHero } from '../components/EmptyHero';
import flowerIcon from '../assets/icon.webp';
import { ApprovalCard } from '../components/ApprovalCard';
import { formatDateTime } from '../i18n/format';
import { apply as applyTheme, readPalette, readPreference, storePalette, storePreference, watchSystem } from './theme';
import {
  call, type Account, type Boot, type Detail, type ModelInfo, type Session, type TurnItem,
} from './bridge';
import { groupTurnItems, toTurnItems, MessageItem, safeImage } from './Message';
import { createRoot } from 'react-dom/client';
import { setupI18n } from '../i18n';
// 桌面端的全局样式是 App.tsx/各组件各自 import 的，手机壳没有那层 App，
// 必须在这里补齐主题变量与基础样式，否则所有 --bg-*/--fg-* 都是空值（整页无样式）。
import '../theme/tokens.css';
import '../theme/palettes.css';
import '../theme/base.css';
import '../theme/code-highlight.css';
// 桌面壳用的是 .mc-header / .mc-convpanel / .mc-rail / .mc-stream 这些类名，
// 它们的样式分别挂在各组件文件里，手机壳没有那层组件树，必须显式引入。
import '../components/AppShell.css';
import '../components/TitleBar.css';
import '../components/ChatHeader.css';
import '../components/ConversationPanel.css';
import '../components/MessageList.css';
import '../components/EmptyHero.css';
import '../components/Rail.css';
import './mobile.css';

type Mode = 'cloud' | 'remote';
type NativeApproval = Parameters<typeof ApprovalCard>[0];

/** 与桌面「设置 → 外观」同一份配色白名单（theme.tsx 的 PALETTE_VALUES）。 */
const PALETTES: { value: ThemePalette; label: string }[] = [
  { value: 'classic', label: '经典' },
  { value: 'lava', label: '熔岩橙' },
  { value: 'bee', label: '蜜黄' },
  { value: 'mint', label: '薄荷' },
  { value: 'parchment', label: '羊皮纸' },
  { value: 'harmony', label: '和韵' },
];

const modelName = (model: ModelInfo) => (typeof model === 'string' ? model : model.id || model.name || '');
const accountName = (account: Account | null | undefined) =>
  account?.name || account?.username || account?.sub || '未登录';
const detailTime = (session: Detail | null) =>
  session?.updatedAt ? formatDateTime(session.updatedAt) : '';

/** Desktop rail, collapsed to a bottom bar on phones. The same icon set and active
 *  semantics as components/Rail.tsx; desktop-only destinations stay disabled here. */
function WorkRail({ view, onHome, onSessions, onSettings, compact = false }: {
  view: string;
  onHome: () => void;
  onSessions: () => void;
  onSettings: () => void;
  compact?: boolean;
}) {
  const items = [
    { key: 'chat', label: '对话', icon: <LuHouse size={compact ? 20 : 18} />, run: onHome },
    { key: 'sessions', label: '会话', icon: <LuMenu size={compact ? 20 : 18} />, run: onSessions },
    { key: 'settings', label: '设置', icon: <LuSettings size={compact ? 20 : 18} />, run: onSettings },
  ];
  return (
    <nav className={compact ? 'mc-rail mc-rail--mobile' : 'mc-rail'} aria-label="主导航">
      {items.map(item => (
        <button key={item.key} type="button" className="mc-rail__btn" data-active={view === item.key}
          aria-label={item.label} title={item.label} onClick={item.run}>{item.icon}</button>
      ))}
      {!compact ? (
        <>
          <span className="mc-rail__btn mc-rail__btn--inert" title="架构（桌面端）" aria-label="架构（桌面端）"><LuWorkflow size={18} /></span>
          <span className="mc-rail__btn mc-rail__btn--inert" title="Git（桌面端）" aria-label="Git（桌面端）"><LuGitBranch size={18} /></span>
          <span className="mc-rail__btn mc-rail__btn--inert" title="插件（桌面端）" aria-label="插件（桌面端）"><LuBlocks size={18} /></span>
          <span className="mc-rail__btn mc-rail__btn--inert" title="自动化（桌面端）" aria-label="自动化（桌面端）"><LuAlarmClock size={18} /></span>
        </>
      ) : null}
    </nav>
  );
}

/** Session list: mirrors ConversationPanel's new-chat row, section label and row pill. */
function SessionList({ sessions, active, loading, onSelect, onCreate }: {
  sessions: Session[];
  active: string;
  loading: boolean;
  onSelect: (id: string) => void;
  onCreate: () => void;
}) {
  return (
    <section className="mc-convpanel mc-convpanel--mobile" aria-label="会话列表">
      <div className="mc-convpanel__top">
        <button type="button" className="mc-convpanel__new" onClick={onCreate}>
          <LuPlus size={15} /> 新对话
        </button>
      </div>
      {loading ? <div className="mc-stream__switching"><Spinner size={22} /></div> :
        sessions.length ? (
          <div className="mc-convpanel__scroll">
            <div className="mc-convpanel__section">最近会话</div>
            {sessions.map(session => (
              <button key={session.id} type="button" className="mc-convpanel__rowbtn"
                data-active={session.id === active} onClick={() => onSelect(session.id)}>
                <span className="mc-convpanel__itemname">{session.title || session.id}</span>
                {session.updatedAt ? <span className="mc-convpanel__itemtime">{formatDateTime(session.updatedAt)}</span> : null}
              </button>
            ))}
          </div>
        ) : (
          <div className="mc-convpanel__section">暂无会话</div>
        )}
    </section>
  );
}

/** Settings sheet: everything the bridge can actually read/write — account identity,
 *  model/provider, pairing state and connection. Desktop-only settings are listed as
 *  computed so the parity gap is visible rather than silently missing. */
function SettingsSheet({ boot, mode, model, paired, busy, preference, palette, onPreference, onPalette, onMode, onModel, onLogin, onLogout, onPair, onRefresh }: {
  boot: Boot | null; mode: Mode; model: string; paired: boolean; busy: boolean;
  preference: ThemePreference; palette: ThemePalette;
  onPreference: (next: ThemePreference) => void; onPalette: (next: ThemePalette) => void;
  onMode: (mode: Mode) => void; onModel: (model: string) => void;
  onLogin: () => void; onLogout: () => void; onPair: () => void; onRefresh: () => void;
}) {
  return (
    <div className="mw-settings">
      <header className="mc-header"><div className="mc-header__bar"><span className="mc-header__name">设置</span></div></header>
      <div className="mw-settings__body">
        <div className="mw-settings__group">
          <span className="mw-settings__label">账户</span>
          <div className="mw-settings__identity">
            <AccountAvatar src={safeImage(boot?.account?.avatar)} large />
            <div>
              <div className="mc-railacct__name">{accountName(boot?.account)}</div>
              <div className="mc-railacct__line">{boot?.account ? '已登录云端账号' : '未登录'}</div>
            </div>
          </div>
          <Button icon={boot?.account ? <LuLogOut size={14} /> : <LuLogIn size={14} />}
            disabled={busy || !boot} onClick={boot?.account ? onLogout : onLogin}>
            {boot?.account ? '退出登录' : '登录账号'}
          </Button>
        </div>
        {/* 外观：与桌面同一套 tokens.css / palettes.css，写同样的 <html> 属性 */}
        <div className="mw-settings__group">
          <span className="mw-settings__label">外观</span>
          <SegmentedControl value={preference} ariaLabel="明暗" disabled={busy} options={[
            { value: 'system', label: '跟随系统' },
            { value: 'light', label: '浅色' },
            { value: 'dark', label: '深色' },
          ]} onChange={value => onPreference(value as ThemePreference)} />
          <label className="mw-settings__model">
            <span>配色</span>
            <select value={palette} disabled={busy} onChange={event => onPalette(event.target.value as ThemePalette)}>
              {PALETTES.map(({ value, label }) => <option key={value} value={value}>{label}</option>)}
            </select>
          </label>
        </div>
        <div className="mw-settings__group">
          <span className="mw-settings__label">对话位置</span>
          <SegmentedControl value={mode} ariaLabel="对话位置" disabled={busy} options={[
            { value: 'cloud', label: '云端对话' },
            { value: 'remote', label: '远程桌面' },
          ]} onChange={onMode} />
          {mode === 'remote' && !paired ? (
            <Button disabled={busy} onClick={onPair}>配对电脑</Button>
          ) : null}
        </div>
        {mode === 'cloud' ? (
          <div className="mw-settings__group">
            <span className="mw-settings__label">模型 / 服务商</span>
            {boot?.models.length ? (
              <label className="mw-settings__model">
                <span>对话模型</span>
                <select value={model} disabled={busy} onChange={event => onModel(event.target.value)}>
                  {boot.models.map((entry, i) => {
                    const name = modelName(entry);
                    return <option key={`${name}-${i}`} value={name}>{name}</option>;
                  })}
                </select>
              </label>
            ) : <small className="mw-settings__hint">{boot?.account ? '没有可用的对话模型' : '登录后显示可用模型'}</small>}
          </div>
        ) : null}
        <div className="mw-settings__group">
          <span className="mw-settings__label">连接</span>
          <div className="mw-settings__hint">桌面连接 · {paired ? '已配对' : '未配对'}</div>
          <Button icon={<LuRefreshCw size={14} />} disabled={busy} onClick={onRefresh}>刷新状态</Button>
        </div>
        <p className="mw-settings__note">桌面端专属设置（工作区、工具权限、外观、插件、架构）在手机上不可用；会话在已配对的电脑上运行。</p>
      </div>
    </div>
  );
}

export default function App() {
  const [boot, setBoot] = useState<Boot | null>(null);
  const [revision, reload] = useState(0);
  const [mode, setMode] = useState<Mode>('cloud');
  const [view, setView] = useState<'chat' | 'sessions' | 'settings'>('chat');
  const [drawer, setDrawer] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [offline, setOffline] = useState(false);
  const [model, setModel] = useState('');
  const [sessions, setSessions] = useState<Session[]>([]);
  const [selected, setSelected] = useState('');
  const [detail, setDetail] = useState<Detail | null>(null);
  const [history, setHistory] = useState<{ role: 'user' | 'assistant'; text: string; images?: string[] }[]>([]);
  const [draft, setDraft] = useState('');
  /** Live cloud reply being painted: native deltas are matched by request id. */
  const [stream, setStream] = useState<{ id: string; user: string; text: string } | null>(null);
  const [approval, setApproval] = useState<NativeApproval | null>(null);
  const [checking, setChecking] = useState(false);
  /** 明暗与配色：桌面端由 ThemeProvider 写 <html data-theme data-palette>，
   *  手机壳没有那层 Provider，必须自己接上，否则永远停在 tokens.css 的深色默认值。 */
  const [preference, setPreference] = useState<ThemePreference>(readPreference);
  const [palette, setPalette] = useState<ThemePalette>(readPalette);
  const tail = useRef<HTMLDivElement>(null);
  const locked = useRef(false);
  const owner = useRef<string | null>(null);
  const started = useRef(0);

  const reason = (e: unknown) => (e instanceof Error ? e.message : '请求失败');
  const paired = Boolean(boot?.paired);

  // 主题：写 <html data-theme data-palette>，并在偏好为 system 时跟随系统切换。
  useEffect(() => {
    applyTheme(preference, palette);
    storePreference(preference);
    storePalette(palette);
    if (preference !== 'system') return;
    return watchSystem(() => applyTheme(preference, palette));
  }, [preference, palette]);

  useEffect(() => {
    const changed = () => reload(n => n + 1);
    const full = () => { reload(n => n + 1); changed(); };
    const disconnected = () => { setOffline(true); setSelected(''); setSessions([]); setDetail(null); setDraft(''); reload(n => n + 1); };
    /** Optional native extension: workEvent('approval', payload) drives the same
     *  ApprovalCard the desktop shell uses when a paired desktop asks for consent. */
    const approvalEvent = (event: Event) => {
      const data = (event as CustomEvent<unknown>).detail;
      if (!data || typeof data !== 'object') return;
      const candidate = data as Partial<NativeApproval>;
      if (typeof candidate.onApprove === 'function' && typeof candidate.onDeny === 'function') {
        setApproval(candidate as NativeApproval);
      }
    };
    const clearApproval = () => setApproval(null);
    /** `work:delta` carries {id,text}: append only when it matches the live request. */
    const deltaEvent = (event: Event) => {
      const data = (event as CustomEvent<unknown>).detail as { id?: unknown; text?: unknown } | null;
      if (!data || typeof data.id !== 'string' || typeof data.text !== 'string') return;
      const { id, text } = data;
      setStream(prev => prev && prev.id === id ? { ...prev, text: prev.text + text } : prev);
    };
    window.addEventListener('work:change', changed);
    window.addEventListener('work:refresh', full);
    window.addEventListener('work:offline', disconnected);
    window.addEventListener('work:approval', approvalEvent);
    window.addEventListener('work:approval:clear', clearApproval);
    window.addEventListener('work:delta', deltaEvent);
    return () => {
      window.removeEventListener('work:change', changed);
      window.removeEventListener('work:refresh', full);
      window.removeEventListener('work:offline', disconnected);
      window.removeEventListener('work:approval', approvalEvent);
      window.removeEventListener('work:approval:clear', clearApproval);
      window.removeEventListener('work:delta', deltaEvent);
    };
  }, []);

  useEffect(() => {
    let current = true;
    call('bootstrap').then(value => {
      if (!current) return;
      if (!Array.isArray(value.models) || typeof value.paired !== 'boolean') throw new Error('无法读取应用状态');
      const name = accountName(value.account);
      if (owner.current !== name) { setHistory([]); setDraft(''); owner.current = name; }
      setBoot(value);
      const names = value.models.map(modelName);
      setModel(prev => names.includes(prev) ? prev : names[0] ?? '');
      if (!value.paired) { setSelected(''); setSessions([]); setDetail(null); }
      setOffline(false);
    }).catch(e => { if (current) { setBoot(null); setHistory([]); setError(reason(e)); } });
    return () => { current = false; };
  }, [revision]);

  useEffect(() => {
    if (mode !== 'remote' || !paired) return;
    let current = true;
    call('sessions').then(({ sessions: list }) => {
      if (!current) return;
      setSessions(list);
      setSelected(prev => list.some(s => s.id === prev) ? prev : list[0]?.id ?? '');
      setOffline(false);
    }).catch(e => { if (current) { setError(reason(e)); setOffline(true); } });
    return () => { current = false; };
  }, [mode, paired, revision]);

  useEffect(() => {
    if (mode !== 'remote' || !paired || !selected) return;
    let current = true;
    setChecking(true);
    call('detail', { id: selected }).then(value => {
      if (current && value.id === selected) setDetail(value);
    }).catch(e => { if (current) setError(reason(e)); })
      .finally(() => { if (current) setChecking(false); });
    return () => { current = false; };
  }, [mode, paired, selected, revision]);

  useEffect(() => { tail.current?.scrollIntoView({ block: 'end' }); }, [detail, history, mode, checking, approval, stream]);
  useEffect(() => { setDraft(''); setStream(null); }, [mode, selected]);

  const act = useCallback(async (task: () => Promise<void>) => {
    if (locked.current) return;
    locked.current = true; setBusy(true); setError('');
    try { await task(); } catch (e) { setError(reason(e)); }
    finally { locked.current = false; setBusy(false); }
  }, []);
  const reloadAll = () => { setError(''); reload(n => n + 1); };

  const ready = mode === 'remote'
    ? paired && !offline && Boolean(selected) && detail?.id === selected
    : Boolean(boot?.account && model);

  const send = async () => {
    if (!ready || !draft.trim()) return;
    const text = draft.trim();
    if (mode === 'remote') {
      started.current = Date.now();
      const result = await call('send', { id: selected, text });
      setSelected(result.sessionId);
      setDetail(prev => prev ? { ...prev, messages: [...prev.messages, { role: 'user', text }] } : prev);
      reload(n => n + 1);
    } else {
      const messages = [...history.map(m => ({ role: m.role, content: m.text })), { role: 'user' as const, content: text }];
      const account = owner.current;
      // Paint the reply while it streams; the settled text replaces it so nothing is lost.
      let requestId = '';
      setStream({ id: requestId, user: text, text: '' });
      try {
        const reply = await call('cloudChatStream', { model, messages }, id => {
          requestId = id;
          setStream({ id, user: text, text: '' });
        });
        if (account !== owner.current) return;
        if (typeof reply.text !== 'string') throw new Error('未收到文本回复');
        setHistory([...messages.map(m => ({ role: m.role, text: m.content })), { role: 'assistant', text: reply.text }]);
      } finally {
        setStream(null);
      }
    }
    setDraft('');
  };

  const sendMessage = () => void act(send);
  const chooseSession = (id: string) => { setSelected(id); setDetail(null); setView('chat'); setDrawer(false); };
  const createSession = () => void act(async () => {
    const result = await call('create');
    chooseSession(result.sessionId);
    reload(n => n + 1);
  });
  const pair = () => void act(async () => { await call('pair'); reloadAll(); });
  const login = () => void act(async () => { await call('login'); reloadAll(); });
  const logout = () => void act(async () => { await call('logout'); reloadAll(); });

  const remoteItems = useMemo(() => {
    const items: TurnItem[] = [];
    const messages = detail?.id === selected ? detail.messages : [];
    items.push(...toTurnItems(messages));
    if (busy && started.current && mode === 'remote' && messages.at(-1)?.role === 'user') {
      items.push({ kind: 'status', text: '等待桌面回应…', busy: true });
    }
    return items;
  }, [detail, selected, busy, mode]);

  const cloudItems = useMemo<TurnItem[]>(() => {
    const rows: TurnItem[] = history.map(m => ({
      kind: 'message', role: m.role, text: m.text, images: m.images,
    }));
    if (stream) {
      rows.push({ kind: 'message', role: 'user', text: stream.user });
      rows.push(stream.text
        ? { kind: 'message', role: 'assistant', text: stream.text }
        : { kind: 'status', text: '模型思考中…', busy: true });
    }
    return rows;
  }, [history, stream]);

  const turns = useMemo(() => groupTurnItems(mode === 'remote' ? remoteItems : cloudItems),
    [mode, remoteItems, cloudItems]);

  const activeTitle = mode === 'remote'
    ? detail?.title || sessions.find(s => s.id === selected)?.title || ''
    : '云端对话';
  const activeSubtitle = mode === 'remote'
    ? (detailTime(detail) || (paired ? '已配对桌面' : '未配对'))
    : (boot?.account ? `${model || '未选择模型'} · 云端模型` : '登录后可开始对话');

  return (
    <div className="mc-root mw-root">
      {/* 标题栏：与桌面 TitleBar 同一套 .mc-titlebar 类名与品牌区（花瓣图标 + 字标），
          只是把窗口按钮换成手机上的账号与设置入口。 */}
      <header className="mc-titlebar mw-titlebar">
        <button type="button" className="mc-rail__btn mw-menu" aria-label="打开会话列表" title="会话" onClick={() => setDrawer(true)}><LuMenu size={18} /></button>
        <div className="mc-titlebar__brand">
          <img className="mc-titlebar__flower" src={flowerIcon} alt="" draggable={false} />
          <span className="mc-titlebar__name">VeyraWorker</span>
        </div>
        <div className="mw-titlebar__right">
          <AccountAvatar src={safeImage(boot?.account?.avatar)} />
          <button type="button" className="mc-rail__btn" aria-label="设置" title="设置" onClick={() => setView('settings')}><LuSettings size={18} /></button>
        </div>
      </header>

      <div className="mw-main">
        {view === 'settings' ? (
          <SettingsSheet boot={boot} mode={mode} model={model} paired={paired} busy={busy}
            preference={preference} palette={palette} onPreference={setPreference} onPalette={setPalette}
            onMode={setMode} onModel={setModel} onLogin={login} onLogout={logout} onPair={pair} onRefresh={reloadAll} />
        ) : (
          <>
            <header className="mc-header mw-chatheader">
              <div className="mc-header__bar">
                <div className="mc-header__title"><div className="mc-header__titles">
                  <span className="mc-header__name mc-truncate" title={activeTitle}>{activeTitle || '新对话'}</span>
                  {activeSubtitle ? <span className="mc-header__cwd mc-truncate">{activeSubtitle}</span> : null}
                </div></div>
                <div className="mc-header__right">
                  <div className="mc-header__actions">
                    <IconButton label="搜索会话" size="md" onClick={() => setDrawer(true)}><LuSearch size={15} /></IconButton>
                    <IconButton label="返回底部" size="md" onClick={() => tail.current?.scrollIntoView({ block: 'end' })}><LuChevronDown size={15} /></IconButton>
                  </div>
                </div>
              </div>
            </header>

            {error ? <div className="notice" role="alert">{error}</div> : null}
            {mode === 'remote' && offline ? <div className="notice" role="status">桌面连接已断开，请刷新重连。</div> : null}
            {!ready && !checking ? (
              <div className="mw-context">
                {mode === 'cloud'
                  ? <small>云端模型仅接收文本；图片与工具操控请切到「远程桌面」。</small>
                  : !paired ? <small>配对电脑后即可查看桌面会话与图片。</small>
                    : !selected ? <small>暂无桌面会话，点击左上角菜单新建。</small> : null}
                {mode === 'remote' && boot ? (paired ? null : <Button disabled={busy} onClick={pair}>配对电脑</Button>) : null}
              </div>
            ) : null}

            <div className="mc-streamwrap mw-streamwrap">
              <div className="mc-stream mw-stream">
                <div className="mc-stream__inner">
                  {checking ? <div className="mc-stream__switching"><Spinner size={22} /></div> :
                    turns.length ? (
                      <div className="mc-stream__list">
                        {turns.map((turn, index) => (
                          <div className="mc-turn" key={index}>
                            <div className="mc-turn__body">
                              {turn.map((item, i) => <MessageItem key={i} item={item} index={i} />)}
                            </div>
                          </div>
                        ))}
                      </div>
                    ) : (
                      // 桌面首页就是 EmptyHero 打字机；手机不再自己写一句静态占位。
                      <EmptyHero canUse={mode === 'cloud' ? Boolean(boot?.account) : paired}
                        nickname={boot?.account?.name || boot?.account?.username} />
                    )}
                  <div ref={tail} />
                </div>
              </div>
            </div>

            {approval ? <ApprovalCard {...approval} /> : null}
            {busy ? <small className="mw-busy" role="status">正在处理…</small> : null}
            <footer className="mc-composerwrap">
              <div className="mc-composer">
                <div className="mc-composer__textwrap">
                  <textarea className="mc-composer__input" aria-label="消息"
                    placeholder={mode === 'remote' ? '发送到桌面…' : '询问云端模型…'}
                    disabled={busy || !ready} value={draft}
                    onChange={event => setDraft(event.target.value)}
                    onKeyDown={event => { if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); sendMessage(); } }} />
                </div>
                <div className="mc-composer__bar">
                  {mode === 'cloud' ? (
                    <span className="mc-composer__model" title={model}>{model || '未选择模型'}</span>
                  ) : (
                    <span className="mc-composer__effort">{paired ? '桌面会话' : '未配对'}</span>
                  )}
                  <SendButton label="发送" disabled={busy || !ready || !draft.trim()} onClick={sendMessage} />
                </div>
              </div>
            </footer>
          </>
        )}
      </div>

      <WorkRail view={view} compact onHome={() => setView('chat')}
        onSessions={() => setDrawer(true)} onSettings={() => setView('settings')} />

      {drawer ? (
        <div className="mw-drawer" role="dialog" aria-label="会话列表">
          <div className="mw-drawer__scrim" onClick={() => setDrawer(false)} />
          <aside className="mw-drawer__panel">
            <header className="mc-header"><div className="mc-header__bar">
              <span className="mc-header__name">会话</span>
              <IconButton label="关闭" size="md" onClick={() => setDrawer(false)}><LuX size={15} /></IconButton>
            </div></header>
            {mode === 'remote' ? (
              <SessionList sessions={sessions} active={selected} loading={checking}
                onSelect={chooseSession} onCreate={createSession} />
            ) : (
              <div className="mc-convpanel mc-convpanel--mobile">
                <div className="mc-convpanel__top">
                  <button type="button" className="mc-convpanel__new" onClick={() => { setHistory([]); setDraft(''); setView('chat'); setDrawer(false); }}>
                    <LuPlus size={15} /> 新对话
                  </button>
                </div>
                <div className="mc-convpanel__section">云端对话</div>
                <button type="button" className="mc-convpanel__rowbtn" data-active="true" onClick={() => { setView('chat'); setDrawer(false); }}>
                  <span className="mc-convpanel__itemname">当前云端对话</span>
                </button>
                <p className="mw-settings__note">云端对话只在本机保留当前会话；完整历史保存在已配对的电脑。</p>
              </div>
            )}
          </aside>
        </div>
      ) : null}
    </div>
  );
}

// 复用桌面 Markdown 组件时它通过 window.veyra.openExternal 开链接；
// WebView 里没有 Tauri 桥，这里把它接到原生 openExternal 方法上（只放行 http/https）。
if (!window.veyra) {
  (window as unknown as { veyra: { openExternal: (url: string) => Promise<void> } }).veyra = {
    openExternal: async (url: string) => { await call('openExternal', { url }); },
  };
}
// 与桌面端一致：语言必须在首帧前就绪，否则非中文用户会先看到一屏中文
setupI18n();
const root = document.getElementById('root');
if (root) createRoot(root).render(<App />);
