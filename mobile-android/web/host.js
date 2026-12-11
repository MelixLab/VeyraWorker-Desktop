'use strict';
if (window === window.top && location.href === 'https://work.invalid/index.html') {
  Object.defineProperty(window,'WorkHost',{value:Object.freeze({call(id,method,json) {
    if ([id,method,json].some(v => typeof v !== 'string')) throw new TypeError('Expected strings');
    window.WorkPort.postMessage(JSON.stringify([id,method,json]));
  }})});
}
