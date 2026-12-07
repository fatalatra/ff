import { ArrowDownLeft, CornerDownLeft, LoaderCircle, Maximize2 } from "lucide-react";
import { useId } from "react";
import type { FormEvent, ReactNode } from "react";
import { createPortal } from "react-dom";
import { Modal } from "./components.js";

/** A second view of the caller's draft, never a second draft or send path. */
export function ExpandedTextEditor({
  title,
  context,
  value,
  placeholder,
  limit,
  readOnly = false,
  busy = false,
  submitDisabled = false,
  submitLabel,
  note,
  attachments,
  onChange,
  onSubmit,
  onClose,
}: {
  title: string;
  context?: string;
  value: string;
  placeholder?: string;
  limit: number;
  readOnly?: boolean;
  busy?: boolean;
  submitDisabled?: boolean;
  submitLabel: string;
  note?: string;
  attachments?: readonly string[];
  onChange: (value: string) => void;
  onSubmit: (event: FormEvent<HTMLFormElement>) => void;
  onClose: () => void;
}): ReactNode {
  const hintId = useId();
  const length = Array.from(value.trim()).length;
  return createPortal(
    <Modal title={title} description={context} wide closeDisabled={busy} onClose={onClose}>
      <form className="ff-writing-room" onSubmit={onSubmit}>
        <div className="ff-writing-room-caption">
          <span><Maximize2 size={14} aria-hidden="true" />Пространство для мысли</span>
          <span className={length > limit ? "is-over-limit" : ""}>{length.toLocaleString("ru-RU")} / {limit.toLocaleString("ru-RU")}</span>
        </div>
        <textarea
          autoFocus
          aria-label={title}
          aria-describedby={hintId}
          placeholder={placeholder}
          value={value}
          readOnly={readOnly || busy}
          onChange={(event) => onChange(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && (event.metaKey || event.ctrlKey) && !event.nativeEvent.isComposing) {
              event.preventDefault();
              if (!busy && !submitDisabled) event.currentTarget.form?.requestSubmit();
            }
          }}
        />
        {attachments?.length ? <div className="ff-writing-room-files" aria-label="Вложения">{attachments.map((path) => <span key={path} title={path}>{path.split(/[\\/]/u).at(-1) ?? path}</span>)}</div> : null}
        <div className="ff-writing-room-hint" id={hintId}>
          <span>{note ?? "Сверните окно, чтобы вернуться к чату. Набранный текст останется в редакторе."}</span>
          <kbd>⌘ / Ctrl + Enter</kbd>
        </div>
        <footer>
          <button type="button" className="cc-secondary-button" onClick={onClose} disabled={busy}><ArrowDownLeft size={15} />Свернуть</button>
          <button type="submit" className="cc-primary-button" disabled={busy || submitDisabled}>{busy ? <LoaderCircle className="cc-spin" size={15} /> : <CornerDownLeft size={16} />}{submitLabel}</button>
        </footer>
      </form>
    </Modal>,
    document.body,
  );
}
