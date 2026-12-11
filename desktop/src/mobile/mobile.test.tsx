// @vitest-environment jsdom
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import App from './main';
import { MessageItem, groupTurnItems, toTurnItems } from './Message';
import { call } from './bridge';
import type { DetailMessage } from './bridge';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
beforeAll(() => { Element.prototype.scrollIntoView = vi.fn(); });
afterEach(() => { delete window.WorkHost; });

describe('Work UI message rendering', () => {
  const png = 'data:image/png;base64,AAAA';

  it('renders formatted assistant text and safe images, never active markup or links', () => {
    const body = document.createElement('div');
    body.innerHTML = renderToStaticMarkup(
      <MessageItem index={0} item={{ kind: 'message', role: 'assistant',
        text: '**yes** [site](https://example.org) <iframe src="https://example.org"></iframe>',
        images: [png, 'file:///x', 'javascript:bad'] }} />,
    );
    expect(body.querySelector('strong')?.textContent).toBe('yes');
    // 桌面 Markdown 组件会把链接渲染成 a；这里只确认它不会注入可执行标记
    expect(body.querySelector('iframe')).toBeNull();
    expect(body.querySelector('a')?.getAttribute('href')).toBe('https://example.org');
    expect(body.textContent).not.toContain('<iframe');
    expect(Array.from(body.querySelectorAll('.mc-userbubble__image'), img => img.getAttribute('src'))).toEqual([png]);
    expect(body.querySelector('.mc-assistant')).not.toBeNull();
  });

  it('renders user messages as the desktop bubble with images', () => {
    const body = document.createElement('div');
    body.innerHTML = renderToStaticMarkup(
      <MessageItem index={0} item={{ kind: 'message', role: 'user', text: 'hello', images: [png] }} />,
    );
    expect(body.querySelector('.mc-userrow .mc-userbubble')?.textContent).toContain('hello');
    expect(body.querySelector('.mc-userbubble__image')?.getAttribute('src')).toBe(png);
  });

  it('renders native-authored tool, notice, error and running-status rows with desktop classes', () => {
    const html = renderToStaticMarkup(
      <>
        <MessageItem index={0} item={{ kind: 'tool', label: '读取文件', detail: 'a.ts', status: 'ok' }} />
        <MessageItem index={1} item={{ kind: 'notice', text: '已重连' }} />
        <MessageItem index={2} item={{ kind: 'error', text: '失败' }} />
        <MessageItem index={3} item={{ kind: 'status', text: '思考中…', busy: true }} />
      </>,
    );
    expect(html).toContain('mc-toolrow');
    expect(html).toContain('mc-noticeitem');
    expect(html).toContain('mc-erritem');
    expect(html).toContain('mc-statusline__shimmer');
  });

  it('converts bridge messages to rows and groups them by user turn without losing tools', () => {
    const messages: DetailMessage[] = [
      { role: 'user', text: 'q1' },
      { role: 'assistant', text: 'a1' },
      { role: 'assistant', kind: 'tool', text: '', label: 'T', tool: 'grep', status: 'ok' },
      { role: 'user', text: 'q2' },
      { role: 'assistant', text: 'a2' },
    ];
    const rows = toTurnItems(messages);
    expect(rows.map(r => r.kind)).toEqual(['message', 'message', 'tool', 'message', 'message']);
    const turns = groupTurnItems(rows);
    expect(turns).toHaveLength(2);
    expect(turns[0].map(r => r.kind)).toEqual(['message', 'message', 'tool']);
    expect(turns[1][0]).toMatchObject({ kind: 'message', role: 'user', text: 'q2' });
  });

  it('survives malformed or absent image data', () => {
    const html = renderToStaticMarkup(
      <MessageItem index={0} item={{ kind: 'message', role: 'assistant', text: 'ok',
        images: ['javascript:alert(1)', 'data:text/html;base64,AAAA', 42 as unknown as string] }} />,
    );
    expect(html).not.toContain('mc-userbubble__image');
    expect(html).not.toContain('javascript:');
  });
});

describe('Work app shell', () => {
  it('composes account identity, mode bar, rail, stream and composer, and switches to settings', async () => {
    const host = vi.fn((_id: string, method: string) => {
      if (method === 'bootstrap') window.workReply(_id, true, {
        account: { name: 'YG', avatar: 'https://example.org/a.png' },
        models: ['model-a'], paired: true,
      });
      else if (method === 'sessions') window.workReply(_id, true, { sessions: [{ id: 's1', title: 'First' }] });
      else if (method === 'detail') window.workReply(_id, true, { id: 's1', title: 'First', messages: [{ role: 'user', text: 'hello' }] });
      else window.workReply(_id, true, {});
    });
    window.WorkHost = { call: host };
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => { root.render(<App />); });
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });

    // 标题栏用的是桌面 .mc-titlebar（品牌区 + 花瓣图标），不再是自造的 mw-topbar
    expect(container.querySelector('.mc-titlebar__name')?.textContent).toBe('VeyraWorker');
    expect(container.querySelector('.mc-titlebar__flower')).not.toBeNull();
    // 对话位置不再占一行常驻切换条，收进设置页
    expect(container.querySelector('.mw-modebar')).toBeNull();
    expect(container.querySelector('.mc-rail--mobile')).not.toBeNull();
    expect(container.querySelector('.mc-composer__input')).not.toBeNull();
    expect(container.querySelector('.mc-stream')).not.toBeNull();

    const settings = Array.from(container.querySelectorAll('.mc-rail--mobile .mc-rail__btn'))
      .find(btn => btn.getAttribute('aria-label') === '设置') as HTMLButtonElement;
    await act(async () => { settings.click(); });
    expect(container.textContent).toContain('模型 / 服务商');
    expect(container.textContent).toContain('桌面连接');
    // 外观分组：明暗 + 配色，与桌面同一套 token
    expect(container.textContent).toContain('外观');
    expect(container.textContent).toContain('配色');
    await act(async () => { root.unmount(); });
    container.remove();
  });

  it('opens the session drawer and lists paired desktop sessions', async () => {
    window.WorkHost = { call: (_id: string, method: string) => {
      if (method === 'bootstrap') window.workReply(_id, true, { account: null, models: [], paired: true });
      else if (method === 'sessions') window.workReply(_id, true, { sessions: [{ id: 'x', title: '桌面会话' }] });
      else if (method === 'detail') window.workReply(_id, true, { id: 'x', title: '桌面会话', messages: [] });
      else window.workReply(_id, true, {});
    } };
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => { root.render(<App />); });
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    const menu = container.querySelector('.mw-menu') as HTMLButtonElement;
    await act(async () => { menu.click(); });
    expect(container.querySelector('.mw-drawer')).not.toBeNull();
    expect(container.querySelector('.mw-drawer .mc-convpanel__new')?.textContent).toContain('新对话');
    await act(async () => { root.unmount(); });
    container.remove();
  });
});

describe('native bridge contract', () => {
  it('correlates concurrent native replies by string id rather than arrival order', async () => {
    const host = vi.fn(); window.WorkHost = { call: host };
    const a = call('detail', { id: 'a' });
    const b = call('detail', { id: 'b' });
    const [one, two] = host.mock.calls;
    expect(two.slice(1)).toEqual(['detail', '{"id":"b"}']);
    window.workReply(two[0], false, 'offline');
    window.workReply(one[0], true, { id: 'a' });
    await expect(a).resolves.toEqual({ id: 'a' });
    await expect(b).rejects.toThrow('offline');
  });

  it('rejects when the native host is absent, preserving the phone-only error message', async () => {
    await expect(call('bootstrap')).rejects.toThrow('此页面需要在 Work 安卓应用中打开。');
  });

  it('dispatches change / refresh / offline as DOM events', () => {
    const change = vi.fn(), refresh = vi.fn(), offline = vi.fn();
    window.addEventListener('work:change', change);
    window.addEventListener('work:refresh', refresh);
    window.addEventListener('work:offline', offline);
    window.workEvent('change', { id: 'x' });
    window.workEvent('refresh', null);
    window.workEvent('offline', null);
    expect(change).toHaveBeenCalledTimes(1);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(offline).toHaveBeenCalledTimes(1);
    window.removeEventListener('work:change', change);
    window.removeEventListener('work:refresh', refresh);
    window.removeEventListener('work:offline', offline);
  });

  it('hands out the request id before calling native so streamed deltas can be matched', async () => {
    const host = vi.fn(); window.WorkHost = { call: host };
    let early = '';
    const pending = call('cloudChatStream', { model: 'm', messages: [] }, id => { early = id; });
    const [sent] = host.mock.calls;
    expect(early).toBe(sent[0]);
    window.workReply(sent[0], true, { text: 'done' });
    await expect(pending).resolves.toEqual({ text: 'done' });
  });
});

describe('streamed cloud replies', () => {
  it('paints deltas for the live request and drops the rest', async () => {
    let streamId = '';
    window.WorkHost = { call: (id: string, method: string) => {
      if (method === 'bootstrap') window.workReply(id, true, { account: { name: 'YG' }, models: ['model-a'], paired: false });
      else if (method === 'cloudChatStream') { streamId = id; }
      else window.workReply(id, true, {});
    } };
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => { root.render(<App />); });
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });

    const input = container.querySelector('.mc-composer__input') as HTMLTextAreaElement;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
      setter.call(input, '你好');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      (container.querySelector('.mc-sendbtn') as HTMLButtonElement).click();
      await Promise.resolve();
    });
    expect(streamId).not.toBe('');
    // 不是本次请求的 delta 一律丢弃，不能串到别的会话
    await act(async () => { window.workEvent('delta', { id: 'other', text: '串台' }); });
    expect(container.textContent).not.toContain('串台');
    await act(async () => { window.workEvent('delta', { id: streamId, text: '逐' }); });
    await act(async () => { window.workEvent('delta', { id: streamId, text: '字' }); });
    expect(container.textContent).toContain('逐字');
    // 最终回复落地后，流式草稿必须被替换掉而不是重复一份
    await act(async () => { window.workReply(streamId, true, { text: '逐字完成' }); await Promise.resolve(); });
    expect(container.textContent).toContain('逐字完成');
    expect(container.querySelectorAll('.mc-assistant')).toHaveLength(1);
    await act(async () => { root.unmount(); });
    container.remove();
  });
});
