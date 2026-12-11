import { useEffect, useRef, useState } from "react";
import { Button } from "./ui/Button";
import { Dialog } from "./ui/Dialog";
import { useTranslation } from "react-i18next";
import {
  LuCheck,
  LuChevronLeft,
  LuChevronRight,
  LuClock,
  LuCopy,
  LuFileText,
  LuGitBranch,
  LuRotateCw,
  LuTrash2,
} from "react-icons/lu";
import { renderMarkdown, type TurnUsageTotals } from "../api";
import { formatCredits } from "../credits";
import { formatDateTime, formatDuration, formatNumber } from "../i18n/format";
import "./TurnInfoBar.css";

/** Markdown → 纯文本：交给渲染管线出 HTML，再取文本节点，避免自己写正则。 */
function markdownToText(markdown: string): string {
  const template = document.createElement("template");
  template.innerHTML = renderMarkdown(markdown);
  return (template.content.textContent ?? "").trim();
}

/**
 * 每一轮回复末尾的操作行：复制为 Markdown / 复制为纯文本 / 创建新分支，
 * 右侧是对话结束时间；悬停时间显示「耗时 / 使用 Token」小卡片。
 */
export function TurnInfoBar({
  durationMs,
  endedAt,
  usage,
  markdown,
  onBranch,
  onRetry,
  onDeleteTurn,
  versionIndex,
  versionCount,
  onPrevVersion,
  onNextVersion,
}: {
  durationMs: number;
  endedAt?: string;
  usage?: TurnUsageTotals;
  /** 本轮 assistant 正文（Markdown 原文），复制用 */
  markdown: string;
  onBranch?: () => void;
  onRetry?: () => void;
  /** 删除这一轮（本轮的提问 + 回答），会话保留 */
  onDeleteTurn?: () => void;
  /** 当前是版本链里的第几遍（从 1 开始）；与 versionCount 一起显示 < n/m > */
  versionIndex?: number;
  versionCount?: number;
  onPrevVersion?: () => void;
  onNextVersion?: () => void;
}) {
  const { t } = useTranslation("chat");
  const [copied, setCopied] = useState<"markdown" | "text" | null>(null);
  const copiedTimer = useRef<number | null>(null);
  /*
   * 删除确认。
   *
   * 这个按钮在每一轮回复末尾，和复制 / 分支 / 重试挨着 —— 用户会理解成
   * 「删这一轮」。但它删的是**整个对话**，而且后端是 unlink 硬删除，
   * 没有回收站、不可回滚。以前点一下就直接没了，必须加确认。
   */
  const [confirmDelete, setConfirmDelete] = useState(false);

  useEffect(
    () => () => {
      if (copiedTimer.current) window.clearTimeout(copiedTimer.current);
    },
    [],
  );

  const copy = async (kind: "markdown" | "text") => {
    const text = kind === "markdown" ? markdown : markdownToText(markdown);
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      setCopied(kind);
      if (copiedTimer.current) window.clearTimeout(copiedTimer.current);
      copiedTimer.current = window.setTimeout(() => setCopied(null), 1_500);
    } catch {
      // 剪贴板不可用（权限/安全上下文）：保持原样，不打断阅读
    }
  };

  const time = endedAt ? formatDateTime(new Date(endedAt)) : "";
  // 纯工具/被中止的回合没有 assistant 正文：复制按钮置灰，避免看起来可点却静默无响应
  const hasCopyText = markdown.trim().length > 0;
  const copyTitle = (key: "turnFooter.copyMarkdown" | "turnFooter.copyPlain") =>
    hasCopyText ? t(key) : t("turnFooter.copyEmpty");

  return (
    <div className="mc-turninfo">
      <div className="mc-turninfo__actions">
        <button
          type="button"
          className="mc-turninfo__action"
          disabled={!hasCopyText}
          title={copyTitle("turnFooter.copyMarkdown")}
          aria-label={copyTitle("turnFooter.copyMarkdown")}
          onClick={() => void copy("markdown")}
        >
          {copied === "markdown" ? <LuCheck size={14} /> : <LuCopy size={14} />}
        </button>
        <button
          type="button"
          className="mc-turninfo__action"
          disabled={!hasCopyText}
          title={copyTitle("turnFooter.copyPlain")}
          aria-label={copyTitle("turnFooter.copyPlain")}
          onClick={() => void copy("text")}
        >
          {copied === "text" ? <LuCheck size={14} /> : <LuFileText size={14} />}
        </button>
        {onBranch ? (
          <button
            type="button"
            className="mc-turninfo__action"
            title={t("turnFooter.branch")}
            aria-label={t("turnFooter.branch")}
            onClick={onBranch}
          >
            <LuGitBranch size={14} />
          </button>
        ) : null}
        {onRetry ? (
          <button
            type="button"
            className="mc-turninfo__action"
            title="重试本轮提问（保留上一遍结果）"
            aria-label="重试本轮提问"
            onClick={onRetry}
          >
            <LuRotateCw size={14} />
          </button>
        ) : null}
        {onDeleteTurn ? (
          <button
            type="button"
            className="mc-turninfo__action mc-turninfo__action--danger"
            title="删除这一轮（提问和回答一起删掉）"
            aria-label="删除这一轮"
            onClick={() => setConfirmDelete(true)}
          >
            <LuTrash2 size={14} />
          </button>
        ) : null}
        {versionCount !== undefined && versionIndex !== undefined && versionCount > 1 ? (
          <span className="mc-turninfo__versions">
            <button
              type="button"
              className="mc-turninfo__action"
              title="上一遍生成结果"
              aria-label="上一遍生成结果"
              disabled={versionIndex <= 0 || !onPrevVersion}
              onClick={onPrevVersion}
            >
              <LuChevronLeft size={14} />
            </button>
            <span className="mc-turninfo__versioncount">
              {versionIndex + 1}/{versionCount}
            </span>
            <button
              type="button"
              className="mc-turninfo__action"
              title="下一遍生成结果"
              aria-label="下一遍生成结果"
              disabled={versionIndex >= versionCount - 1 || !onNextVersion}
              onClick={onNextVersion}
            >
              <LuChevronRight size={14} />
            </button>
          </span>
        ) : null}
        {/* 本轮已用积分：跟着左侧工具条排，不跑到右边 */}
        {usage?.credits ? (
          <span
            className="mc-turninfo__credits"
            title={t("turnFooter.creditsHint")}
            aria-label={t("turnFooter.creditsUsed", { value: formatCredits(usage.credits) })}
          >
            {t("turnFooter.creditsUsed", { value: formatCredits(usage.credits) })}
          </span>
        ) : null}
      </div>
      {time ? (
        <span className="mc-turninfo__timewrap" tabIndex={0} aria-label={t("turnFooter.time")}>
          <LuClock size={12} className="mc-turninfo__icon" aria-hidden="true" />
          <span className="mc-turninfo__time">{time}</span>
          <span className="mc-turninfo__card" role="tooltip">
            <span className="mc-turninfo__row">
              <span>{t("turnFooter.duration")}</span>
              <span>{formatDuration(durationMs)}</span>
            </span>
            <span className="mc-turninfo__row">
              <span>{t("turnFooter.tokens")}</span>
              <span>{usage ? formatNumber(usage.totalTokens) : "—"}</span>
            </span>
          </span>
        </span>
      ) : null}

      {/*
        删除本轮的确认框：只抹掉这一轮的提问和回答，会话本身和其它轮次不动。
        这个按钮长在每轮回复末尾，和「复制 / 分支 / 重试」同一行，语义就是
        「这一轮不要了」。以前它被接成「删除整个对话」，点一下整条会话全没，
        而且后端是 unlink 直删、没有回收站 —— 一次误点就等于丢数据。
      */}
      <Dialog
        open={confirmDelete}
        onClose={() => setConfirmDelete(false)}
        labelledBy="mc-turninfo-delete-title"
      >
        <span className="mc-dialog__title" id="mc-turninfo-delete-title">
          {t("turnFooter.deleteDialogTitle")}
        </span>
        <p className="mc-dialog__desc">{t("turnFooter.deleteDialogDesc")}</p>
        <div className="mc-dialog__footer">
          <Button variant="ghost" onClick={() => setConfirmDelete(false)}>
            {t("turnFooter.cancel")}
          </Button>
          <Button
            variant="danger"
            onClick={() => {
              setConfirmDelete(false);
              onDeleteTurn?.();
            }}
          >
            {t("turnFooter.deleteConfirm")}
          </Button>
        </div>
      </Dialog>
    </div>
  );
}