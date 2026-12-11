import { LuSparkles, LuTriangleAlert } from "react-icons/lu";
import "./ImageGenProgress.css";

/**
 * 生图占位框 —— 占的就是「图片出图后要占的那块地方」。
 *
 * 尺寸规则与真实图片一致（max-width min(560px,100%) / max-height 280px /
 * 圆角 radius-md），只是图还没出来，所以整块铺成流动的粉紫渐变。
 *
 * 三种状态：
 *  running —— 显示估算百分比 + 模型名，渐变流动
 *  done    —— 淡出（调用方随即换成真实图片）
 *  failed  —— 不显示百分比（那会让人以为"卡在 65%"），改成一句失败提示
 */
export function ImageGenProgress({
  percent,
  model,
  aspect,
  state = "running",
}: {
  percent: number;
  model?: string;
  /** "16:9" 这种；非法 / 缺省按 1:1 */
  aspect?: string;
  state?: "running" | "done" | "failed";
}) {
  const value = Math.min(100, Math.max(0, Math.round(percent)));

  // 只认 W:H，宽高都在合理范围，防止奇怪输入把布局撑爆
  const ratio = (() => {
    const match = /^(\d{1,2}):(\d{1,2})$/.exec(aspect?.trim() ?? "");
    if (!match) return { w: 1, h: 1 };
    const w = Number(match[1]);
    const h = Number(match[2]);
    if (!w || !h || w > 32 || h > 32) return { w: 1, h: 1 };
    return { w, h };
  })();
  const portrait = ratio.h > ratio.w;

  return (
    <div
      className="mc-imagegen"
      data-state={state}
      role="status"
      aria-label={
        state === "failed"
          ? "图片生成失败"
          : `正在生成图片 ${value}%${model ? `（${model}）` : ""}`
      }
    >
      <div
        className="mc-imagegen__frame"
        data-portrait={portrait ? "true" : undefined}
        style={{ aspectRatio: `${ratio.w} / ${ratio.h}` }}
      >
        <span className="mc-imagegen__aurora" data-layer="1" aria-hidden="true" />
        <span className="mc-imagegen__aurora" data-layer="2" aria-hidden="true" />
        <span className="mc-imagegen__aurora" data-layer="3" aria-hidden="true" />
        <span className="mc-imagegen__sheen" aria-hidden="true" />

        {/* 全部信息都压在框里：图出来时这里会被图片整块替换，位置不跳动 */}
        <span className="mc-imagegen__center">
          {state === "failed" ? (
            <LuTriangleAlert size={24} className="mc-imagegen__icon" aria-hidden="true" />
          ) : (
            <LuSparkles size={26} className="mc-imagegen__icon" aria-hidden="true" />
          )}
          <span className="mc-imagegen__pct">
            {state === "failed" ? "生成失败" : `${value}%`}
          </span>
          {model ? <span className="mc-imagegen__model">{model}</span> : null}
        </span>
      </div>
    </div>
  );
}
