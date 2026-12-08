import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { LuShieldCheck, LuShieldX, LuTriangleAlert, LuMonitor } from "react-icons/lu";
import "./ApprovalCard.css";

type RememberScope = "tool" | "path" | "command-exact" | "command-prefix";

/** computer-* 这类「操控桌面应用」的工具：卡片要用软件名而不是工具名说话 */
const DESKTOP_TOOLS = new Set([
  "computer_windows",
  "computer_state",
  "computer_act",
  "computer_click_at",
  "computer_keys",
  "computer_type",
]);

export type ApprovalCardProps = {
  /** 审批请求 id，用于区分「同一条审批」与「换了一条」 */
  callId?: string;
  tool?: string;
  input?: unknown;
  diff?: string;
  risk?: { level: "medium" | "high"; categories?: string[]; reasons: string[] };
  stale?: boolean;
  agentDescription?: string;
  kind?: "tool" | "hook";
  command?: string;
  hookEvent?: string;
  matcher?: string;
  source?: string;
  hookReason?: string;
  sandboxEscape?: { command: string; detail: string };
  onApprove: (options?: { remember?: RememberScope }) => void;
  onDeny: (feedback?: string) => void;
};

/** 从工具入参里猜出「目标软件」，卡片上要说人话 */
function targetLabel(tool: string | undefined, input: unknown): string {
  const obj = (input ?? {}) as Record<string, unknown>;
  if (!DESKTOP_TOOLS.has(String(tool ?? ""))) return "";
  const win = obj.window;
  if (typeof win === "string" && win.trim()) return win.trim();
  // computer_click_at / computer_keys 可能只给 hwnd 或坐标
  const hwnd = obj.hwnd;
  if (typeof hwnd === "string" || typeof hwnd === "number") return `hwnd ${hwnd}`;
  return "";
}

/** 把工具调用翻成一句话动作描述 */
function describeAction(tool: string | undefined, input: unknown, t: (k: string, o?: any) => string): string {
  const obj = (input ?? {}) as Record<string, unknown>;
  switch (tool) {
    case "computer_act":
      return t("approvalCard.actAct", {
        defaultValue: "操作界面控件 {{index}}（{{action}}）",
        index: String(obj.index ?? "?"),
        action: String(obj.action ?? "invoke"),
      });
    case "computer_click_at":
      return t("approvalCard.actClick", {
        defaultValue: "在屏幕坐标 ({{x}}, {{y}}) 点击",
        x: String(obj.x ?? "?"),
        y: String(obj.y ?? "?"),
      });
    case "computer_keys":
      return t("approvalCard.actKeys", {
        defaultValue: "发送按键 {{keys}}",
        keys: String(obj.key ?? obj.keys ?? "?"),
      });
    case "computer_type":
      return t("approvalCard.actType", {
        defaultValue: "输入文本「{{text}}」",
        text: String(obj.text ?? "").slice(0, 40),
      });
    default:
      return t("approvalCard.actGeneric", { defaultValue: "执行 {{tool}}", tool: String(tool ?? "") });
  }
}

/**
 * 审批卡片：嵌在对话底部（输入框上方），不再盖住整屏。
 *
 * 以前是模态弹窗，会遮住正在看的内容，而且用户点「拒绝」还得先找弹窗在哪。
 * 贴在输入框上方后：一眼看到、随手答、不打断阅读。完全访问模式下后端不会
 * 再发 approval_required，所以这张卡片天然不会出现。
 */
export function ApprovalCard(props: ApprovalCardProps) {
  const { t } = useTranslation("shell");
  const { tool, input, risk, stale, agentDescription, kind, command, hookReason, sandboxEscape } = props;

  const [feedback, setFeedback] = useState("");
  const [showFeedback, setShowFeedback] = useState(false);
  const [remember, setRemember] = useState(false);
  const feedbackRef = useRef<HTMLInputElement | null>(null);

  // 换了一条审批就重置草稿，别把上一条的理由带过来
  useEffect(() => {
    setFeedback("");
    setShowFeedback(false);
    setRemember(false);
  }, [props.callId]);

  useEffect(() => {
    if (showFeedback) feedbackRef.current?.focus();
  }, [showFeedback]);

  const isDesktop = DESKTOP_TOOLS.has(String(tool ?? ""));
  const target = useMemo(() => targetLabel(tool, input), [tool, input]);
  const action = useMemo(() => describeAction(tool, input, t), [tool, input, t]);

  const title = isDesktop
    ? target
      ? t("approvalCard.titleDesktop", {
          defaultValue: "允许 Agent 操控「{{target}}」吗？",
          target,
        })
      : t("approvalCard.titleDesktopNoTarget", { defaultValue: "允许 Agent 操控桌面应用吗？" })
    : kind === "hook"
      ? t("approvalCard.titleHook", { defaultValue: "允许执行这个 hook 命令吗？" })
      : t("approvalCard.titleGeneric", { defaultValue: "允许 Agent 执行 {{tool}} 吗？", tool: String(tool ?? "") });

  const deny = useCallback(() => {
    props.onDeny(showFeedback ? feedback.trim() || undefined : undefined);
  }, [props, showFeedback, feedback]);

  const approve = useCallback(() => {
    props.onApprove(remember ? { remember: isDesktop ? "tool" : "tool" } : undefined);
  }, [props, remember, isDesktop]);

  // Enter 批准、Esc 拒绝：审批是打断性的，键盘能答完就不用找鼠标
  const onKeyDown = (event: React.KeyboardEvent) => {
    if (event.key === "Escape") {
      event.preventDefault();
      deny();
    } else if (event.key === "Enter" && !event.shiftKey) {
      // 正在写拒绝理由时 Enter 不该批准
      if ((event.target as HTMLElement)?.tagName === "INPUT") return;
      event.preventDefault();
      approve();
    }
  };

  return (
    <div
      className="mc-approvalcard"
      role="alertdialog"
      aria-live="polite"
      tabIndex={-1}
      onKeyDown={onKeyDown}
    >
      <div className="mc-approvalcard__head">
        <span className="mc-approvalcard__icon" data-tone={risk?.level === "high" ? "high" : "normal"}>
          {isDesktop ? <LuMonitor size={15} /> : <LuShieldCheck size={15} />}
        </span>
        <div className="mc-approvalcard__titles">
          <span className="mc-approvalcard__title">{title}</span>
          {agentDescription ? (
            <span className="mc-approvalcard__agent">
              {t("approvalCard.fromAgent", { defaultValue: "来自 {{agent}}", agent: agentDescription })}
            </span>
          ) : null}
        </div>
        {risk?.level ? (
          <span className="mc-approvalcard__risk" data-level={risk.level}>
            <LuTriangleAlert size={12} />
            {risk.level === "high"
              ? t("approvalCard.riskHigh", { defaultValue: "高风险" })
              : t("approvalCard.riskMedium", { defaultValue: "需留意" })}
          </span>
        ) : null}
      </div>

      <div className="mc-approvalcard__body">
        <div className="mc-approvalcard__action">{action}</div>

        {isDesktop ? (
          <p className="mc-approvalcard__deskhint">
            {t("approvalCard.desktopHint", {
              defaultValue:
                "Agent 会在这个窗口里点击、输入或读取控件。它不会抢走你的鼠标焦点，但屏幕上会发生真实的操作。",
            })}
          </p>
        ) : null}

        {kind === "hook" && command ? (
          <code className="mc-approvalcard__code">{command}</code>
        ) : null}

        {hookReason ? <p className="mc-approvalcard__reason">{hookReason}</p> : null}

        {sandboxEscape ? (
          <p className="mc-approvalcard__reason">
            {t("approvalCard.sandboxEscape", {
              defaultValue: "命令被沙箱拦下，需要在沙箱外重跑：{{detail}}",
              detail: sandboxEscape.detail,
            })}
          </p>
        ) : null}

        {stale ? (
          <p className="mc-approvalcard__stale">
            {t("approvalCard.stale", {
              defaultValue: "目标文件在审批期间被改动了，预览已重新生成，请再确认一次。",
            })}
          </p>
        ) : null}

        {risk?.reasons?.length ? (
          <ul className="mc-approvalcard__why">
            {risk.reasons.slice(0, 4).map((reason) => (
              <li key={reason}>{reason}</li>
            ))}
          </ul>
        ) : null}

        {props.diff ? <pre className="mc-approvalcard__diff">{props.diff}</pre> : null}
      </div>

      {showFeedback ? (
        <input
          ref={feedbackRef}
          className="mc-approvalcard__feedback"
          placeholder={t("approvalCard.feedbackPlaceholder", {
            defaultValue: "告诉 Agent 为什么不行（可留空）",
          })}
          value={feedback}
          onChange={(event) => setFeedback(event.target.value)}
        />
      ) : null}

      <div className="mc-approvalcard__foot">
        <label className="mc-approvalcard__remember">
          <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} />
          {isDesktop
            ? t("approvalCard.rememberDesktop", { defaultValue: "本项目内不再询问桌面操控" })
            : t("approvalCard.remember", { defaultValue: "本项目内不再询问" })}
        </label>

        <div className="mc-approvalcard__actions">
          <button
            type="button"
            className="mc-approvalcard__btn"
            data-variant="ghost"
            onClick={() => (showFeedback ? deny() : setShowFeedback(true))}
          >
            {showFeedback
              ? t("approvalCard.denySubmit", { defaultValue: "拒绝并说明" })
              : t("approvalCard.deny", { defaultValue: "拒绝" })}
          </button>
          <button
            type="button"
            className="mc-approvalcard__btn"
            data-variant="primary"
            onClick={approve}
          >
            <LuShieldCheck size={13} />
            {t("approvalCard.allow", { defaultValue: "允许" })}
          </button>
        </div>
      </div>
    </div>
  );
}
