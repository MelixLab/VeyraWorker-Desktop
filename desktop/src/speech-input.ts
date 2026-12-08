/**
 * 语音输入：浏览器自带的 SpeechRecognition，不加载本地模型。
 *
 * 边说边出字、断句自动结束，中英文都不用配置；代价是要联网。
 * 调用方先用 `speechInputSupported()` 判断，不支持就把麦克风按钮藏起来。
 */

interface SpeechRecognitionAlternativeLike {
  transcript: string;
}

interface SpeechRecognitionResultLike {
  isFinal: boolean;
  length: number;
  [index: number]: SpeechRecognitionAlternativeLike;
}

interface SpeechRecognitionEventLike {
  resultIndex: number;
  results: { length: number; [index: number]: SpeechRecognitionResultLike };
}

interface SpeechRecognitionLike {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  maxAlternatives: number;
  start(): void;
  stop(): void;
  abort(): void;
  onresult: ((event: SpeechRecognitionEventLike) => void) | null;
  onerror: ((event: { error?: string }) => void) | null;
  onend: (() => void) | null;
  onstart: (() => void) | null;
}

type Ctor = new () => SpeechRecognitionLike;

function getCtor(): Ctor | null {
  if (typeof window === "undefined") return null;
  const w = window as unknown as {
    SpeechRecognition?: Ctor;
    webkitSpeechRecognition?: Ctor;
  };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}

export function speechInputSupported(): boolean {
  return getCtor() !== null;
}

export interface SpeechInputOptions {
  /** 识别语言，默认中文 */
  lang?: string;
  /** 边说边出的临时文本 */
  onPartial?: (text: string) => void;
  /** 状态变化：录音中 / 已结束 */
  onState?: (state: "listening" | "ended") => void;
  /** 出错（网络、麦克风权限） */
  onError?: (message: string) => void;
}

export interface SpeechInputHandle {
  /** 停止并返回最终文本 */
  stop: () => void;
  cancel: () => void;
}

/**
 * 开始识别。最终文本通过 onFinal 回调交付 —— 浏览器要等用户说完、
 * 云端出结果才给最终文本，提前 resolve 会让输入框先出现半截图。
 */
export function startSpeechInput(
  options: SpeechInputOptions & { onFinal: (text: string) => void },
): SpeechInputHandle | null {
  const Ctor = getCtor();
  if (!Ctor) return null;

  const recognition = new Ctor();
  recognition.lang = options.lang ?? "zh-CN";
  recognition.continuous = true;
  recognition.interimResults = true;
  recognition.maxAlternatives = 1;

  let finalText = "";
  let cancelled = false;
  let stopped = false;
  let finished = false;

  /** 已入账到第几条 final：results 是累积列表，不去重会重复累加同一句 */
  let finalizedUpTo = 0;
  /** 最近一次还没定稿的临时文本：说一半就点结束时也要算数 */
  let lastInterim = "";
  let restarts = 0;

  const emitFinal = () => {
    if (finished) return;
    finished = true;
    options.onState?.("ended");
    options.onFinal((finalText + lastInterim).trim());
  };

  recognition.onstart = () => options.onState?.("listening");

  recognition.onresult = (event) => {
    if (cancelled || stopped) return;

    let interim = "";
    for (let i = event.resultIndex; i < event.results.length; i += 1) {
      const result = event.results[i];
      const text = result[0]?.transcript ?? "";
      if (result.isFinal) {
        if (i >= finalizedUpTo) {
          finalText += text;
          finalizedUpTo = i + 1;
        }
      } else {
        interim += text;
      }
    }
    lastInterim = interim;
    options.onPartial?.((finalText + interim).trim());
  };

  recognition.onerror = (event) => {
    const key = event?.error ?? "";
    if (cancelled || stopped || key === "aborted") return;
    if (key === "no-speech") return;

    const map: Record<string, string> = {
      "not-allowed": "没有麦克风权限",
      "service-not-allowed": "系统没有开启语音识别",
      "audio-capture": "找不到麦克风",
      network: "语音识别需要联网",
    };
    options.onError?.(map[key] ?? `语音识别失败（${key || "未知"}）`);
  };

  recognition.onend = () => {
    if (cancelled || stopped) {
      emitFinal();
      return;
    }
    if (restarts >= 5) {
      options.onError?.("语音识别服务已停止，请重新点一次麦克风");
      return;
    }
    restarts += 1;
    finalizedUpTo = 0;
    lastInterim = "";
    try {
      recognition.start();
    } catch {
      /* 刚 abort 过起不来：等用户再点一次 */
    }
  };

  try {
    recognition.start();
  } catch {
    return null;
  }

  return {
    cancel() {
      cancelled = true;
      stopped = true;
      try {
        recognition.abort();
      } catch {
        /* 已经停了 */
      }
    },
    stop() {
      if (stopped) return;
      stopped = true;
      try {
        recognition.stop();
      } catch {
        /* 已经停了 */
      }
      // 兜底：识别可能已自己结束，再 stop 不会再触发 onend
      setTimeout(() => {
        options.onState?.("ended");
        emitFinal();
      }, 1200);
    },
  };
}
