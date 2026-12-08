import { useMemo, type CSSProperties } from "react";
import { useTranslation } from "react-i18next";
import { LuCircleAlert } from "react-icons/lu";
import type { GitDiffResult } from "../../api";
import { isPatchNoiseRow, parsePatch } from "../../git/patch";
import "./git.css";

/** VeyraWorker 花瓣：四片圆瓣 + 中央十字镂空，颜色跟随 currentColor。 */
function PawSvg() {
  return (
    <svg viewBox="0 0 64 64" fill="currentColor" aria-hidden="true">
      <circle cx="19" cy="19" r="16" />
      <circle cx="45" cy="19" r="16" />
      <circle cx="19" cy="45" r="16" />
      <circle cx="45" cy="45" r="16" />
      <path
        d="M29 8h6v15h15v6H35v15h-6V29H14v-6h15V8Z"
        fill="var(--bg, #0d0d0d)"
      />
    </svg>
  );
}

/** diff 空状态：一串花瓣从左到右依次浮现，走完淡出循环（节奏在 git.css）。 */
function PawWalk() {
  return (
    <div className="mc-git__pawwalk" aria-hidden="true">
      {Array.from({ length: 5 }, (_, index) => (
        <span key={index} className="mc-git__paw" style={{ "--i": index } as CSSProperties}>
          <PawSvg />
        </span>
      ))}
    </div>
  );
}

/** patch 渲染：双行号 + 着色 + 截断提示。数据由 useGitView 传入。 */
export function DiffView({
  diff,
  loading,
  emptyHint,
}: {
  diff: GitDiffResult | null;
  loading?: boolean;
  emptyHint?: string;
}) {
  const { t } = useTranslation("git");
  const parsed = useMemo(() => (diff?.patch ? parsePatch(diff.patch) : { rows: [], omitted: 0 }), [diff?.patch]);
  // git 的 patch 头（diff --git / index / 模式 / --- +++ / @@）在正文里只是噪声
  const rows = useMemo(() => parsed.rows.filter((row) => !isPatchNoiseRow(row)), [parsed]);

  if (loading) return <div className="mc-git__placeholder">{t("diff.loading")}</div>;
  if (!diff)
    return (
      <div className="mc-git__placeholder mc-git__emptywalk">
        <PawWalk />
        <span>{emptyHint ?? t("diff.select")}</span>
      </div>
    );
  if (diff.binary) return <div className="mc-git__placeholder">{t("diff.binary")}</div>;
  if (!diff.patch.trim() || rows.length === 0) return <div className="mc-git__placeholder">{t("diff.empty")}</div>;

  return (
    <div className="mc-git__diff">
      <div className="mc-git__diffbar">
        {/* 提交详情里没有 numstat，两个数都是 0：这时不显示，免得看起来像"没有增删" */}
        {diff.added || diff.removed ? (
          <>
            <span className="mc-git__count" data-kind="add">
              +{diff.added}
            </span>
            <span className="mc-git__count" data-kind="del">
              −{diff.removed}
            </span>
          </>
        ) : null}
        {diff.truncated ? (
          <span className="mc-git__warn">
            <LuCircleAlert size={12} /> {t("diff.truncated")}
          </span>
        ) : null}
      </div>
      <pre className="mc-git__patch">
        {rows.map((row, index) => (
          <div key={index} className="mc-git__line" data-kind={row.kind}>
            <span className="mc-git__ln">{row.oldNo ?? ""}</span>
            <span className="mc-git__ln">{row.newNo ?? ""}</span>
            <span className="mc-git__code">{row.text || " "}</span>
          </div>
        ))}
        {parsed.omitted > 0 ? (
          <div className="mc-git__line" data-kind="meta">
            <span className="mc-git__ln" />
            <span className="mc-git__ln" />
            <span className="mc-git__code">... [{parsed.omitted} more lines not rendered]</span>
          </div>
        ) : null}
      </pre>
    </div>
  );
}