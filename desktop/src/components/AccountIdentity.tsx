import type { ReactNode } from 'react';
import { LuLogIn } from 'react-icons/lu';
import './RailAccount.css';

export function AccountAvatar({src, large = false}: {src?: string; large?: boolean}) {
  const cls = large ? 'mc-railacct__big' : 'mc-railacct__avatar';
  return src ? <img className={cls} src={src} alt="" draggable={false} referrerPolicy="no-referrer" /> : <span className={cls+' '+cls+'--empty'}>{!large && <LuLogIn size={15}/>}</span>;
}
export function AccountIdentity({src,name,children}: {src?:string; name:string; children?:ReactNode}) {
  return <div className="mc-railacct__head"><AccountAvatar src={src} large/><div className="mc-railacct__meta"><span className="mc-railacct__name">{name}</span>{children && <span className="mc-railacct__line">{children}</span>}</div></div>;
}
