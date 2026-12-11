import type {ReactNode} from 'react';
import {LuArrowUp} from 'react-icons/lu';
import './UserBubble.css';
import './Composer.css';

export function SendButton({label,disabled,onClick}:{label:string;disabled:boolean;onClick:()=>void}) {
  return <button type="button" className="mc-sendbtn" aria-label={label} title={label} disabled={disabled} onClick={onClick}><LuArrowUp size={17}/></button>;
}
export function Bubble({editing,children}:{editing?:boolean;children:ReactNode}) {
  return <div className={'mc-userbubble'+(editing?' mc-userbubble--editing':'')}>{children}</div>;
}
export function MessageImage({src,alt}:{src?:string;alt:string}) {
  return <img className="mc-userbubble__image" src={src} alt={alt} referrerPolicy="no-referrer"/>;
}
