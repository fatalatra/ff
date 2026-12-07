import { Brain } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";

export interface ThinkingPreviewProps {
  /** The live reasoning text. It is intentionally not persisted by this component. */
  text: string;
  active: boolean;
}

export interface ThinkingLine {
  text: string;
  index: number;
}

const TRANSITION_THROTTLE_MS = 800;

/** Returns the latest meaningful reasoning line and its source line number. */
export function latestThinkingLine(text: string): ThinkingLine | undefined {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const value = lines[index]?.trim();
    if (value) return { text: value, index };
  }
  return undefined;
}

function reduceMotion(): boolean {
  if (typeof window === "undefined") return false;
  return document.documentElement.dataset.ffMotion === "reduce"
    || window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true;
}

/**
 * A restrained, live-only thought preview. New reasoning lines are deliberately
 * rate-limited so a token stream cannot make the chat header jump around.
 */
export function ThinkingPreview({ text, active }: ThinkingPreviewProps): ReactNode {
  const nextLine = latestThinkingLine(text);
  const [shown, setShown] = useState<ThinkingLine | undefined>(nextLine);
  const [animationVersion, setAnimationVersion] = useState(0);
  const [leaving, setLeaving] = useState<string>();
  const [overflowing, setOverflowing] = useState(false);
  const [reduced, setReduced] = useState(reduceMotion);
  const shownRef = useRef(shown);
  const pendingRef = useRef<ThinkingLine | undefined>(undefined);
  const timerRef = useRef<number | undefined>(undefined);
  const exitTimerRef = useRef<number | undefined>(undefined);
  const changedAtRef = useRef(0);
  const lineRef = useRef<HTMLSpanElement>(null);

  shownRef.current = shown;

  useEffect(() => {
    const update = (): void => setReduced(reduceMotion());
    const media = window.matchMedia?.("(prefers-reduced-motion: reduce)");
    media?.addEventListener("change", update);
    const observer = new MutationObserver(update);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-ff-motion"] });
    return () => { media?.removeEventListener("change", update); observer.disconnect(); };
  }, []);

  const clearTransition = (): void => {
    if (timerRef.current !== undefined) window.clearTimeout(timerRef.current);
    timerRef.current = undefined;
    pendingRef.current = undefined;
  };

  useEffect(() => {
    if (!active) {
      clearTransition();
      if (exitTimerRef.current !== undefined) window.clearTimeout(exitTimerRef.current);
      setLeaving(undefined);
      return;
    }
    if (!nextLine) return;

    const current = shownRef.current;
    // A provider appending tokens to its current final line must remain calm.
    if (!current || current.index === nextLine.index) {
      clearTransition();
      setShown(nextLine);
      return;
    }

    const showNext = (): void => {
      timerRef.current = undefined;
      const pending = pendingRef.current;
      pendingRef.current = undefined;
      if (!pending) return;
      changedAtRef.current = Date.now();
      if (exitTimerRef.current !== undefined) window.clearTimeout(exitTimerRef.current);
      setLeaving(reduceMotion() ? undefined : shownRef.current?.text);
      exitTimerRef.current = window.setTimeout(() => setLeaving(undefined), 300);
      setShown(pending);
      if (!reduceMotion()) setAnimationVersion((version) => version + 1);
    };

    if (reduceMotion()) {
      clearTransition();
      pendingRef.current = nextLine;
      showNext();
      return;
    }

    pendingRef.current = nextLine;
    const wait = Math.max(0, TRANSITION_THROTTLE_MS - (Date.now() - changedAtRef.current));
    if (timerRef.current === undefined) timerRef.current = window.setTimeout(showNext, wait);
    return () => {
      if (!active) clearTransition();
    };
  }, [active, nextLine?.index, nextLine?.text, reduced]);

  useEffect(() => () => {
    clearTransition();
    if (exitTimerRef.current !== undefined) window.clearTimeout(exitTimerRef.current);
  }, []);

  useEffect(() => {
    const measure = (): void => {
      const element = lineRef.current;
      setOverflowing(Boolean(element && element.scrollWidth > element.clientWidth + 1));
      if (element) element.scrollLeft = element.scrollWidth;
    };
    measure();
    const observer = typeof ResizeObserver === "undefined" || !lineRef.current ? undefined : new ResizeObserver(measure);
    if (observer && lineRef.current) observer.observe(lineRef.current);
    return () => observer?.disconnect();
  }, [shown?.text]);

  if (!active || !shown) return null;
  return (
    <span className="ff-thinking-preview" aria-label="Агент размышляет">
      <span className="ff-thinking-preview-label" aria-hidden="true"><Brain size={14} />Думает</span>
      <span className="ff-thinking-preview-viewport">
      {leaving ? <span className="ff-thinking-preview-leaving" aria-hidden="true">{leaving}</span> : null}
      <span
        ref={lineRef}
        key={animationVersion}
        className={`ff-thinking-preview-line${overflowing ? " is-overflowing" : ""}`}
        aria-hidden="true"
      >{shown.text}</span>
      </span>
    </span>
  );
}

export default ThinkingPreview;
