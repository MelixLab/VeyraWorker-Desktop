import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { LuCopy } from "react-icons/lu";
import { api } from "../../api";
import { highlightToLines } from "../../code-highlight";
import { formatNumber } from "../../i18n/format";
import { FileIcon } from "../ui/FileIcon";
import { MarkdownDocument } from "../ui/MarkdownDocument";
import { OpenWithButton } from "./OpenWithButton";
import "./FilePreview.css";

/** 单次渲染行数上限（1MB 文本可能上万行，只展示前 N 行并提示） */
const MAX_VIEW_LINES = 3_000;

type PreviewKind = "text" | "markdown" | "html" | "image" | "video" | "audio" | "pdf";

const MARKDOWN_EXTS = new Set(["md", "markdown", "mdown", "mkd"]);
const HTML_EXTS = new Set(["html", "htm"]);
const IMAGE_EXTS = new Set(["png", "jpg", "jpeg", "gif", "webp", "bmp", "ico", "svg", "avif"]);
const VIDEO_EXTS = new Set(["mp4", "webm", "mov", "m4v", "ogv"]);
const AUDIO_EXTS = new Set(["mp3", "wav", "ogg", "m4a", "flac"]);

function previewKind(filePath: string): PreviewKind {
  const ext = filePath.split(".").pop()?.toLowerCase() ?? "";
  if (MARKDOWN_EXTS.has(ext)) return "markdown";
  if (HTML_EXTS.has(ext)) return "html";
  if (IMAGE_EXTS.has(ext)) return "image";
  if (VIDEO_EXTS.has(ext)) return "video";
  if (AUDIO_EXTS.has(ext)) return "audio";
  if (ext === "pdf") return "pdf";
  return "text";
}

function joinWorkspacePath(workspace: string, relative: string): string {
  const base = workspace.replace(/[\\/]+$/, "");
  const separator = base.includes("\\") ? "\\" : "/";
  return `${base}${separator}${relative.replace(/[\\/]+/g, separator)}`;
}

/** base64 → Blob URL（图片/视频/音频/PDF 预览） */
function base64ToBlobUrl(contentBase64: string, mime: string): string {
  const binary = atob(contentBase64);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return URL.createObjectURL(new Blob([bytes], { type: mime }));
}

/** HTML 预览里不参与本地解析的引用：协议地址、协议相对地址、纯锚点 */
function isExternalRef(ref: string): boolean {
  return /^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(ref.trim());
}

function dirOfPath(path: string): string {
  const index = path.lastIndexOf("/");
  return index >= 0 ? path.slice(0, index) : "";
}

/** 把 HTML/CSS 里的相对引用按所在目录归一成工作区相对路径（去掉查询串与锚点） */
function resolveRelative(baseDir: string, ref: string): string {
  let clean = ref.trim().split("#")[0].split("?")[0];
  try {
    clean = decodeURIComponent(clean);
  } catch {
    // 非法百分号编码按原样处理
  }
  const absolute = clean.startsWith("/") ? clean.slice(1) : `${baseDir}/${clean}`;
  const parts: string[] = [];
  for (const segment of absolute.split("/")) {
    if (!segment || segment === ".") continue;
    if (segment === "..") {
      parts.pop();
      continue;
    }
    parts.push(segment);
  }
  return parts.join("/");
}

async function readWorkspaceText(relativePath: string): Promise<string> {
  const result = await api<{ content: string }>(
    `/workspace/file?path=${encodeURIComponent(relativePath)}`,
  );
  return result.content;
}

async function readWorkspaceBlobUrl(relativePath: string): Promise<string> {
  const raw = await api<{ mime: string; contentBase64: string }>(
    `/workspace/raw?path=${encodeURIComponent(relativePath)}`,
  );
  return base64ToBlobUrl(raw.contentBase64, raw.mime);
}

/** CSS 里的 url(...) 换成 Blob URL（背景图、字体等同理，避免预览页因相对路径取不到资源） */
async function inlineCssResources(
  css: string,
  cssDir: string,
  blobFor: (ref: string, baseDir: string) => Promise<string> | null,
): Promise<string> {
  const pattern = /url\(\s*(['"]?)([^'")]+)\1\s*\)/g;
  const refs = [...new Set([...css.matchAll(pattern)].map((match) => match[2].trim()))].filter(
    (ref) => ref && !isExternalRef(ref),
  );
  if (refs.length === 0) return css;
  const replacements = new Map<string, string>();
  await Promise.all(
    refs.map(async (ref) => {
      try {
        const url = await blobFor(ref, cssDir);
        if (url) replacements.set(ref, url);
      } catch {
        // 单个资源缺失时保留原引用
      }
    }),
  );
  if (replacements.size === 0) return css;
  return css.replace(pattern, (whole, _quote, ref) =>
    replacements.get(String(ref).trim())
      ? `url("${replacements.get(String(ref).trim())}")`
      : whole,
  );
}

/**
 * 生成 HTML 预览文档：把同工作区里的 CSS / JS 自动内联、图片等二进制转 Blob URL。
 * 只处理本地相对引用，网络地址与 data: 原样保留；单个资源失败不影响整页预览。
 */
async function buildHtmlPreview(
  htmlPath: string,
  html: string,
  createdUrls: string[],
): Promise<string> {
  const doc = new DOMParser().parseFromString(html, "text/html");
  const htmlDir = dirOfPath(htmlPath);
  const blobTasks = new Map<string, Promise<string>>();

  const blobFor = (ref: string, baseDir: string): Promise<string> | null => {
    if (isExternalRef(ref)) return null;
    const relative = resolveRelative(baseDir, ref);
    if (!relative) return null;
    let task = blobTasks.get(relative);
    if (!task) {
      task = readWorkspaceBlobUrl(relative).then((url) => {
        createdUrls.push(url);
        return url;
      });
      blobTasks.set(relative, task);
    }
    return task;
  };

  await Promise.all([
    ...Array.from(doc.querySelectorAll<HTMLLinkElement>('link[rel~="stylesheet"][href]')).map(
      async (link) => {
        const href = link.getAttribute("href") ?? "";
        if (isExternalRef(href)) return;
        try {
          const relative = resolveRelative(htmlDir, href);
          const css = await readWorkspaceText(relative);
          const style = doc.createElement("style");
          style.textContent = await inlineCssResources(css, dirOfPath(relative), blobFor);
          link.replaceWith(style);
        } catch {
          // 样式缺失时保留原 <link>
        }
      },
    ),
    ...Array.from(doc.querySelectorAll<HTMLScriptElement>("script[src]")).map(async (script) => {
      const src = script.getAttribute("src") ?? "";
      if (isExternalRef(src)) return;
      try {
        const relative = resolveRelative(htmlDir, src);
        const code = await readWorkspaceText(relative);
        const inline = doc.createElement("script");
        for (const attribute of Array.from(script.attributes)) {
          if (attribute.name !== "src") inline.setAttribute(attribute.name, attribute.value);
        }
        inline.textContent = code;
        script.replaceWith(inline);
      } catch {
        // 脚本缺失时保留原 <script src>
      }
    }),
    ...Array.from(
      doc.querySelectorAll<Element>("img[src], source[src], video[src], video[poster], audio[src]"),
    ).map(async (node) => {
      for (const attribute of ["src", "poster"]) {
        const value = node.getAttribute(attribute);
        if (!value) continue;
        const task = blobFor(value, htmlDir);
        if (!task) continue;
        try {
          node.setAttribute(attribute, await task);
        } catch {
          // 资源缺失时保留原引用
        }
      }
    }),
    ...Array.from(doc.querySelectorAll<HTMLStyleElement>("style")).map(async (style) => {
      style.textContent = await inlineCssResources(style.textContent ?? "", htmlDir, blobFor);
    }),
  ]);

  return `<!doctype html>\n${doc.documentElement.outerHTML}`;
}

/**
 * 文件预览：文本（行号 + 等宽）、图片 / 视频 / 音频 / PDF（经 /workspace/raw 转 Blob）。
 * 工作区限定由服务端保证；二进制 20MB、文本 1MB 上限。
 */
export function FilePreview({ path: relativePath, workspace }: { path: string; workspace?: string }) {
  const { t } = useTranslation("panel");
  const kind = previewKind(relativePath);
  const [state, setState] = useState<{ status: "loading" | "ready" | "error"; content?: string; message?: string }>({
    status: "loading",
  });
  const [mediaUrl, setMediaUrl] = useState<string | null>(null);
  const [htmlDoc, setHtmlDoc] = useState<string | null>(null);
  const [view, setView] = useState<"preview" | "source">("preview");
  const [reloadKey, setReloadKey] = useState(0);

  // 外部改动当前文件：重新拉取（路径按 / 归一后比较）
  useEffect(() => {
    const normalized = relativePath.split("\\").join("/");
    const off = window.veyra.onEvent((event) => {
      const payload = event as { type?: string; paths?: string[] };
      if (payload.type !== "workspace_changed" || !Array.isArray(payload.paths)) return;
      if (payload.paths.some((item) => item.split("\\").join("/") === normalized)) {
        setReloadKey((current) => current + 1);
      }
    });
    return off;
  }, [relativePath]);

  useEffect(() => {
    setView("preview");
  }, [relativePath]);

  useEffect(() => {
    let disposed = false;
    let createdUrl: string | null = null;
    setState({ status: "loading" });
    setMediaUrl(null);

    const load = async () => {
      try {
        if (kind === "text" || kind === "markdown" || kind === "html") {
          const result = await api<{ content: string }>(`/workspace/file?path=${encodeURIComponent(relativePath)}`);
          if (!disposed) setState({ status: "ready", content: result.content });
          return;
        }
        const raw = await api<{ mime: string; contentBase64: string }>(
          `/workspace/raw?path=${encodeURIComponent(relativePath)}`,
        );
        const url = base64ToBlobUrl(raw.contentBase64, raw.mime);
        createdUrl = url;
        if (disposed) {
          URL.revokeObjectURL(url);
          return;
        }
        setMediaUrl(url);
        setState({ status: "ready" });
      } catch (error) {
        if (!disposed) {
          setState({ status: "error", message: error instanceof Error ? error.message : String(error) });
        }
      }
    };
    void load();

    return () => {
      disposed = true;
      if (createdUrl) URL.revokeObjectURL(createdUrl);
    };
  }, [relativePath, kind, reloadKey]);

  // HTML：把页面引用的本地 CSS / JS / 图片一并内联成可直接渲染的 srcdoc
  useEffect(() => {
    if (kind !== "html" || state.status !== "ready") {
      setHtmlDoc(null);
      return;
    }
    let disposed = false;
    const createdUrls: string[] = [];
    setHtmlDoc(null);
    void buildHtmlPreview(relativePath, state.content ?? "", createdUrls)
      .then((document) => {
        if (!disposed) setHtmlDoc(document);
      })
      .catch(() => {
        // 构建失败时留在 loading 文案，不阻塞源码模式
      });
    return () => {
      disposed = true;
      for (const url of createdUrls) URL.revokeObjectURL(url);
    };
  }, [kind, state.status, state.content, relativePath]);

  const lines = useMemo(() => (state.content ?? "").split(/\r?\n/), [state.content]);
  const visible = lines.slice(0, MAX_VIEW_LINES);
  // 语法高亮按行拆分（跨行 span 在行尾闭合、下行重开），颜色走 --code-tok-* 主题令牌
  const highlighted = useMemo(
    () =>
      kind === "text" || kind === "html"
        ? highlightToLines(state.content ?? "", relativePath)
        : null,
    [state.content, relativePath, kind],
  );

  const copyPath = () => {
    void navigator.clipboard?.writeText(relativePath).catch(() => undefined);
  };

  return (
    <div className="mc-preview">
      <div className="mc-preview__head">
        <FileIcon path={relativePath} size={13} />
        <span className="mc-preview__path mc-truncate" title={relativePath}>
          {relativePath}
        </span>
        {kind === "markdown" || kind === "html" ? (
          <div className="mc-preview__viewtoggle" role="group">
            <button
              type="button"
              data-active={view === "preview"}
              onClick={() => setView("preview")}
            >
              {t("filePreview.preview")}
            </button>
            <button
              type="button"
              data-active={view === "source"}
              onClick={() => setView("source")}
            >
              {t("filePreview.source")}
            </button>
          </div>
        ) : null}
        <button type="button" className="mc-preview__btn" aria-label={t("filePreview.copyPath")} title={t("filePreview.copyPath")} onClick={copyPath}>
          <LuCopy size={13} />
        </button>
        <OpenWithButton
          target={workspace ? joinWorkspacePath(workspace, relativePath) : null}
          disabled={!workspace}
        />
      </div>

      {state.status === "loading" ? (
        <p className="mc-preview__empty">{t("filePreview.loading")}</p>
      ) : state.status === "error" ? (
        <p className="mc-preview__empty">{state.message}</p>
      ) : kind === "image" && mediaUrl ? (
        <div className="mc-preview__mediawrap">
          <img className="mc-preview__media" src={mediaUrl} alt={relativePath} />
        </div>
      ) : kind === "video" && mediaUrl ? (
        <div className="mc-preview__mediawrap">
          <video className="mc-preview__media" src={mediaUrl} controls />
        </div>
      ) : kind === "audio" && mediaUrl ? (
        <div className="mc-preview__mediawrap">
          <audio className="mc-preview__audio" src={mediaUrl} controls />
        </div>
      ) : kind === "pdf" && mediaUrl ? (
        <iframe className="mc-preview__frame" src={mediaUrl} title={relativePath} />
      ) : kind === "html" && view === "preview" && htmlDoc ? (
        <iframe
          className="mc-preview__frame"
          data-html="true"
          sandbox="allow-scripts allow-forms allow-modals allow-popups allow-downloads"
          srcDoc={htmlDoc}
          title={relativePath}
        />
      ) : kind === "html" && view === "preview" ? (
        <p className="mc-preview__empty">{t("filePreview.loading")}</p>
      ) : kind === "markdown" && view === "preview" ? (
        <div className="mc-preview__doc">
          <MarkdownDocument
            content={state.content ?? ""}
            docPath={relativePath}
            workspace={workspace}
          />
        </div>
      ) : (
        <div className="mc-preview__body">
          {visible.map((line, index) => (
            <div className="mc-preview__line" key={index}>
              <span className="mc-preview__no">{index + 1}</span>
              {highlighted ? (
                <span
                  className="mc-preview__text"
                  dangerouslySetInnerHTML={{ __html: highlighted[index] || " " }}
                />
              ) : (
                <span className="mc-preview__text">{line || " "}</span>
              )}
            </div>
          ))}
          {lines.length > MAX_VIEW_LINES ? (
            <p className="mc-preview__truncated">
              {t("filePreview.truncated", {
                shown: formatNumber(MAX_VIEW_LINES),
                total: formatNumber(lines.length),
              })}
            </p>
          ) : null}
        </div>
      )}
    </div>
  );
}
