import { AlertTriangle, Eye, FileCode2, LoaderCircle, RefreshCw, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import type { EnvironmentFilePreviewResponse } from "@ff/shared";
import { filePreviewFailureMessage, isCurrentFilePreviewRequest } from "./file-preview-state.js";
import "./file-preview.css";

type PreviewState =
  | { kind: "idle" }
  | { kind: "loading" }
  | { kind: "ready"; value: EnvironmentFilePreviewResponse }
  | { kind: "error"; message: string };

export function FilePreview({ path, sourceKey, load, disabledReason }: {
  path: string;
  sourceKey: string;
  load?: () => Promise<EnvironmentFilePreviewResponse>;
  disabledReason?: string;
}): ReactNode {
  const [state, setState] = useState<PreviewState>({ kind: "idle" });
  const requestGeneration = useRef(0);
  const activeSourceKey = useRef(sourceKey);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      requestGeneration.current++;
    };
  }, []);
  useEffect(() => {
    requestGeneration.current++;
    activeSourceKey.current = sourceKey;
    setState({ kind: "idle" });
  }, [sourceKey]);

  async function open(): Promise<void> {
    if (!load || disabledReason || state.kind === "loading") return;
    const request = ++requestGeneration.current;
    const requestSourceKey = sourceKey;
    setState({ kind: "loading" });
    try {
      const value = await load();
      if (mounted.current && isCurrentFilePreviewRequest(activeSourceKey.current, requestSourceKey, requestGeneration.current, request)) {
        setState({ kind: "ready", value });
      }
    } catch (cause) {
      if (mounted.current && isCurrentFilePreviewRequest(activeSourceKey.current, requestSourceKey, requestGeneration.current, request)) {
        setState({ kind: "error", message: filePreviewFailureMessage(cause) });
      }
    }
  }

  return <section className="ff-file-preview" aria-label={`Предпросмотр ${path}`}>
    <div className="ff-file-preview-actions">
      <button type="button" onClick={() => void open()} disabled={!load || Boolean(disabledReason) || state.kind === "loading"} title={disabledReason ?? "Открыть содержимое файла"} aria-label="Открыть содержимое выбранного файла">
        {state.kind === "loading" ? <LoaderCircle className="cc-spin" size={13} /> : state.kind === "error" ? <RefreshCw size={13} /> : <Eye size={13} />}
        {state.kind === "loading" ? "Открываем…" : state.kind === "error" ? "Повторить" : "Открыть файл"}
      </button>
      {state.kind !== "idle" ? <button type="button" className="is-close" onClick={() => { requestGeneration.current++; setState({ kind: "idle" }); }} aria-label="Закрыть предпросмотр файла" title="Закрыть предпросмотр"><X size={13} /></button> : null}
    </div>
    {state.kind === "error" ? <div className="ff-file-preview-error" role="alert"><AlertTriangle size={13} /><span>{state.message}</span></div> : null}
    {state.kind === "ready" ? <div className="ff-file-preview-content">
      <div className="ff-file-preview-title"><FileCode2 size={13} /><span title={state.value.path}>{state.value.path}</span><small>{state.value.byteLength.toLocaleString("ru-RU")} Б</small></div>
      <pre aria-label={`Содержимое ${state.value.path}`}><code>{state.value.content}</code></pre>
    </div> : null}
  </section>;
}
