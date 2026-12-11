import { useMemo } from 'react';
import { LuCircleAlert, LuCircleCheck, LuInfo } from 'react-icons/lu';
import { Bubble, MessageImage } from '../components/ChatParts';
import { AgentCat } from '../components/ui/AgentCat';
import { Markdown } from '../components/ui/Markdown';
import { Spinner } from '../components/ui/Spinner';
import '../components/ui/Markdown.css';
import '../components/AssistantMessage.css';
import '../components/UserBubble.css';
import '../components/ToolRow.css';
import '../components/AssistantStatusLine.css';
import type { DetailMessage, TurnItem } from './bridge';

/** 只允许内联的 base64 位图：中转与云端都不会返回远程图片地址，
 *  这样模型即使输出 ![](https://tracker/…) 也不会让 WebView 外发请求。 */
export function safeImage(value: unknown): string | undefined {
  if (typeof value !== 'string') return;
  if (/^data:image\/(png|jpeg|webp|gif);base64,[a-z\d+/=]+$/i.test(value)) return value;
}

/* Markdown rendering is the desktop component itself (marked + DOMPurify + hljs +
   copy buttons), so chat bodies look and behave exactly like the desktop app. */

/** Message row: user bubble, assistant body, tools, notice and error all share the
 *  desktop class names so the theme, spacing and typography stay identical. */
export function MessageItem({ item, index }: { item: TurnItem; index: number }) {
  const pictures = useMemo(
    () => (item.images ?? []).map(image => safeImage(image)).filter((src): src is string => Boolean(src)),
    [item.images],
  );
  const gallery = pictures.length ? (
    <div className="mc-userbubble__images">
      {pictures.map((src, i) => <MessageImage key={i} src={src} alt="会话图片" />)}
    </div>
  ) : null;

  if (item.kind === 'notice') {
    return (
      <div key={index} className="mc-noticeitem" role="status">
        <LuInfo size={15} className="mc-noticeitem__icon" />
        <span className="mc-noticeitem__text">{item.text}</span>
        {item.action ? <button type="button" className="mc-noticeitem__action" onClick={item.action.run}>{item.action.label}</button> : null}
      </div>
    );
  }
  if (item.kind === 'error') {
    return (
      <div key={index} className="mc-erritem" role="alert">
        <LuCircleAlert size={15} className="mc-erritem__icon" />
        <span className="mc-erritem__text">{item.text}</span>
      </div>
    );
  }
  if (item.kind === 'tool') {
    const status = item.status ?? 'ok';
    return (
      <div key={index} className="mc-toolrow" data-status={status}>
        <div className="mc-toolrow__head" role="status">
          <span className="mc-toolrow__icon" aria-hidden>
            {status === 'running' ? <Spinner size={16} /> :
              status === 'failed' ? <LuCircleAlert size={16} /> : <LuCircleCheck size={16} />}
          </span>
          <span className={`mc-toolrow__label${status === 'running' ? ' mc-shimmer-text' : ''}`}>{item.label}</span>
          {item.detail ? <span className="mc-toolrow__note">{item.detail}</span> : null}
        </div>
        {gallery}
      </div>
    );
  }
  if (item.kind === 'status') {
    return (
      <div key={index} className="mc-statusline">
        <span className={`mc-statusline__text${item.busy ? ' mc-statusline__shimmer' : ''}`}>{item.text}</span>
      </div>
    );
  }
  if (item.kind === 'message' && item.role === 'user') {
    return (
      <article key={index} className="mc-userrow" aria-label="你">
        <Bubble>{gallery}{item.text}</Bubble>
      </article>
    );
  }
  return (
    <article key={index} className="mc-assistant" aria-label="助手">
      <AgentCat size={20} />
      <Markdown content={item.text} className="mc-assistant__body" />
      {gallery}
    </article>
  );
}

/** Convert native-authored metadata into timeline rows; plain messages flow through.
 *  Tool/status rows survive as real tool cards rather than being flattened to text so
 *  desktop parity is preserved whenever the native side publishes them. */
export function toTurnItems(messages: DetailMessage[]): TurnItem[] {
  const out: TurnItem[] = [];
  for (const message of messages) {
    switch (message.kind ?? 'message') {
      case 'tool':
        out.push({ kind: 'tool', label: message.label ?? message.tool ?? '工具', detail: message.detail,
          status: message.status ?? 'ok', images: message.images });
        break;
      case 'notice':
        out.push({ kind: 'notice', text: message.text, images: message.images });
        break;
      case 'error':
        out.push({ kind: 'error', text: message.text, images: message.images });
        break;
      case 'status':
        out.push({ kind: 'status', text: message.text, busy: message.busy, images: message.images });
        break;
      default:
        out.push({ kind: 'message', role: message.role, text: message.text, images: message.images });
    }
  }
  return out;
}

/** Group timeline rows into the desktop's user-per-turn rhythm. */
export function groupTurnItems(items: TurnItem[]): TurnItem[][] {
  const turns: TurnItem[][] = [];
  let current: TurnItem[] = [];
  for (const item of items) {
    if (item.kind === 'message' && item.role === 'user' && current.length) {
      turns.push(current);
      current = [];
    }
    current.push(item);
  }
  if (current.length) turns.push(current);
  return turns;
}
