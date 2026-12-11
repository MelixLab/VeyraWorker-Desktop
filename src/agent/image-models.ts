/**
 * 生图模型预设（与旧版 E:\VeyraWorker\src\lib\imageModels.ts 对齐）。
 *
 * 图像模型不走 /v1/models 清单，由代码维护；调用方式与对话模型相同：
 * 同一个 baseUrl + apiKey，只是路径换成 /v1/images/generations。
 * 计费按张，perImageCredits 只用于界面告知，真实扣费看 x-lx-cost。
 */

export interface ImageModelPreset {
  id: string;
  label: string;
  perImageCredits: number;
  note?: string;
}

export const IMAGE_MODELS: ImageModelPreset[] = [
  {
    /*
     * 后台真实模型代号是 gpt-image-2.6。
     * 之前这里写的是 2.5 —— 那个 id 后台没配，调一次就是 20ms 返回
     * 「图像模型 gpt-image-2.5 不可用」，而客户端把它当成「上游没回图」，
     * 于是看起来像「瞬间失败、连云都没请求」。
     */
    id: "gpt-image-2.6",
    label: "GPT Image-2.6",
    perImageCredits: 100,
    note: "指令跟随与文字渲染强，适合海报、界面示意、带文字的图。",
  },
];

export const DEFAULT_IMAGE_MODEL = IMAGE_MODELS[0]?.id ?? "";

export function imageModelById(id: string): ImageModelPreset | null {
  return IMAGE_MODELS.find((model) => model.id === id) ?? null;
}

export function imageModelLabel(id: string): string {
  const model = imageModelById(id);
  if (!model) return id;
  return model.perImageCredits > 0
    ? `${model.label} · 每张 ${model.perImageCredits} 积分`
    : model.label;
}

export function imageModelPriceLine(): string {
  return IMAGE_MODELS.map((model) => imageModelLabel(model.id)).join("；");
}

/** 生图结果：base64 直接回给工具行和视觉模型，同时落盘一份给用户。 */
export type GeneratedImage = {
  path: string;
  rel: string;
  mime: string;
  b64: string;
  revisedPrompt?: string;
};

export type ImageGenerateResult = {
  ok: boolean;
  requested: number;
  images: GeneratedImage[];
  cost?: {
    credits?: string;
    count?: string;
    balance?: string;
    model?: string;
    modelName?: string;
  };
  error?: string;
  /** 上游业务错误码（如 model_not_found），便于前端/日志区分故障类型 */
  upstreamCode?: string;
};
