import { useMemo } from "react";
import { LuImage, LuLoaderCircle } from "react-icons/lu";
import type { ToolViewProps } from "./types";
import { asRecord, textArg } from "./parse";
import { OutputText, ToolNote } from "./parts";

/**
 * generate_image 的展开体。
 *
 * 提示词 + 尺寸这些参数在行头已经能看个大概，这里主要补三件事：
 *   1. 完整提示词（行头会截断）
 *   2. 运行中：进度提示（真正的光晕进度框在 ToolRow 的 ImageGenProgress 里，
 *      那是行级 UI，不在展开体）
 *   3. 出图后：模型名与结果文本
 */
export function ImageGenView({ item, status, t }: ToolViewProps) {
  const input = useMemo(() => asRecord(item.input), [item.input]);
  const prompt = useMemo(() => textArg(input, "prompt"), [input]);
  const model = useMemo(
    () => textArg(input, "model") || textArg(input, "modelId"),
    [input],
  );
  const size = useMemo(
    () => textArg(input, "size") || textArg(input, "aspectRatio"),
    [input],
  );
  const running = status === "running";

  return (
    <div className="mc-tv mc-tv__imagegen">
      {prompt ? <p className="mc-tv__imagegenprompt">{prompt}</p> : null}

      <div className="mc-tv__imagegenmeta">
        {model ? (
          <span className="mc-tv__imagegentag">
            <LuImage size={11} />
            {model}
          </span>
        ) : null}
        {size ? <span className="mc-tv__imagegentag">{size}</span> : null}
        {running ? (
          <span className="mc-tv__imagegentag" data-tone="running">
            <LuLoaderCircle size={11} className="mc-tv__spin" />
            {t("tool.generating", { defaultValue: "生成中…" })}
          </span>
        ) : null}
      </div>

      {item.output ? (
        <OutputText text={item.output} error={status === "failed"} />
      ) : running ? null : (
        <ToolNote>{t("tool.emptyOutput")}</ToolNote>
      )}
    </div>
  );
}
