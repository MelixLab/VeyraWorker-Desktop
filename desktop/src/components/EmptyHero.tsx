import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import "./EmptyHero.css";

const TYPE_MS = 90; // 每个字的间隔
const DELETE_MS = 45; // 删字快一点，别让用户等
const HOLD_MS = 1800; // 打完停一下
const GAP_MS = 380; // 删完到下一个词之间

/**
 * 首页标语：把静态的「一起来创造些什么？」换成会打字的问候。
 *
 * 为什么做这个：原来每次打开都是同一句话，看着像占位符。现在按当前登录的
 * 凌汐用户名轮播几句子：
 *   有账号 → 「你好，MEMZUAC。」「MEMZUAC，今天想做点什么？」
 *   没账号 → 退回通用问候
 */
export function EmptyHero({
  canUse,
  nickname,
}: {
  canUse: boolean;
  /** 凌汐账号昵称；未登录时为空 */
  nickname?: string | null;
}) {
  const { t } = useTranslation("chat");

  // 还没配置模型时优先提示去配置，别用动画掩盖真正的问题
  if (!canUse) {
    return (
      <div className="mc-empty" aria-label={t("empty.setup")}>
        <p className="mc-empty__text">{t("empty.setup")}</p>
      </div>
    );
  }

  const name = (nickname ?? "").trim();
  const lines = name
    ? [
        t("empty.helloName", { name, defaultValue: "你好，{{name}}。" }),
        t("empty.askName", { name, defaultValue: "{{name}}，今天想做点什么？" }),
        t("empty.createWithName", { name, defaultValue: "和 {{name}} 一起创造些什么。" }),
      ]
    : [t("empty.title"), t("empty.hello", { defaultValue: "你好，今天想做点什么？" })];

  return <Typewriter lines={lines} />;
}

function Typewriter({ lines }: { lines: string[] }) {
  const [display, setDisplay] = useState("");
  /** 第几句 */
  const lineRef = useRef(0);
  /** 当前敲到第几个字 */
  const posRef = useRef(0);
  /** typing | deleting */
  const phaseRef = useRef<"typing" | "deleting">("typing");

  // 减少动态效果：直接静态显示第一条
  const reduceMotion =
    typeof window !== "undefined" &&
    window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true;

  useEffect(() => {
    if (reduceMotion) return;

    let timer: number | undefined;
    let cancelled = false;

    /*
     * 用 ref 推进而不是把 text 放进 effect 依赖：
     * 后者每次 setState 都会清掉定时器重建，节奏会越跑越乱。
     */
    const step = () => {
      if (cancelled) return;
      const full = lines[lineRef.current % lines.length] ?? "";

      if (phaseRef.current === "typing") {
        if (posRef.current < full.length) {
          posRef.current += 1;
          setDisplay(full.slice(0, posRef.current));
          timer = window.setTimeout(step, TYPE_MS);
        } else {
          // 打完：停一会儿再删
          timer = window.setTimeout(() => {
            phaseRef.current = "deleting";
            step();
          }, HOLD_MS);
        }
        return;
      }

      // deleting
      if (posRef.current > 0) {
        posRef.current -= 1;
        setDisplay(full.slice(0, posRef.current));
        timer = window.setTimeout(step, DELETE_MS);
      } else {
        // 删完：换下一句
        phaseRef.current = "typing";
        lineRef.current += 1;
        timer = window.setTimeout(step, GAP_MS);
      }
    };

    timer = window.setTimeout(step, GAP_MS);
    return () => {
      cancelled = true;
      if (timer) window.clearTimeout(timer);
    };
  }, [lines, reduceMotion]);

  if (reduceMotion) {
    return (
      <div className="mc-empty mc-empty--hero" aria-label={lines[0]}>
        <p className="mc-empty__text mc-empty__text--hero">{lines[0]}</p>
      </div>
    );
  }

  return (
    <div className="mc-empty mc-empty--hero">
      <p className="mc-empty__text mc-empty__text--hero" aria-live="polite">
        {display}
        <span className="mc-empty__caret" aria-hidden="true" />
      </p>
    </div>
  );
}
