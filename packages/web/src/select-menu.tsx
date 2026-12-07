import { Check, ChevronDown } from "lucide-react";
import {
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import type { KeyboardEvent as ReactKeyboardEvent, ReactNode } from "react";
import { isTopmostOverlay, overlayGeneration, registerOverlay } from "./overlay-stack.js";
import "./select-menu.css";

export interface SelectMenuOption {
  value: string;
  label: string;
  description?: string;
  group?: string;
  disabled?: boolean;
}

interface SelectMenuProps {
  value: string;
  options: SelectMenuOption[];
  onChange: (value: string) => void;
  ariaLabel: string;
  disabled?: boolean;
  title?: string;
  className?: string;
  icon?: ReactNode;
  valuePrefix?: string;
  compactLabel?: string;
  busy?: boolean;
  menuLabel?: string;
  placement?: "up" | "down";
}

interface FloatingPosition {
  top?: number;
  bottom?: number;
  left: number;
  width: number;
  maxHeight: number;
}

/**
 * Compact, keyboard-complete listbox used by the composer. Native selects are
 * intentionally avoided here: their platform popup cannot match the product
 * theme, cannot explain options, and clipped provider/model labels on macOS.
 */
export function SelectMenu({
  value,
  options,
  onChange,
  ariaLabel,
  disabled = false,
  title,
  className = "",
  icon,
  valuePrefix,
  compactLabel,
  busy = false,
  menuLabel,
  placement = "up",
}: SelectMenuProps): ReactNode {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const overlayTokenRef = useRef(Symbol("select-menu"));
  const optionRefs = useRef(new Map<string, HTMLButtonElement>());
  const requestedFocus = useRef<string | undefined>(undefined);
  const [floating, setFloating] = useState<FloatingPosition>();
  const menuId = useId();
  const selected = options.find((option) => option.value === value);
  const enabled = useMemo(() => options.filter((option) => !option.disabled), [options]);

  function close(restoreFocus = false): void {
    const restoreGeneration = overlayGeneration();
    const restoreWasTopmost = isTopmostOverlay(overlayTokenRef.current);
    setOpen(false);
    if (restoreFocus) window.requestAnimationFrame(() => {
      // A selection can synchronously open a confirmation modal. Do not move
      // focus back under that newer topmost overlay when this listbox unmounts.
      if (!restoreWasTopmost || overlayGeneration() !== restoreGeneration) return;
      const trigger = triggerRef.current;
      // Selecting an option often makes this control busy in the same render.
      // A native disabled button cannot receive focus, so retain the stable,
      // labelled wrapper as a programmatic fallback.
      if (trigger && !trigger.disabled) trigger.focus();
      else rootRef.current?.focus();
    });
  }

  function focusOption(optionValue?: string): void {
    const target = optionValue && optionRefs.current.get(optionValue)
      ? optionValue
      : enabled[0]?.value;
    if (target) window.requestAnimationFrame(() => {
      const option = optionRefs.current.get(target);
      option?.focus({ preventScroll: true });
      option?.scrollIntoView({ block: "nearest" });
    });
  }

  function show(preferred?: "first" | "last"): void {
    if (disabled || busy || !enabled.length) return;
    setOpen(true);
    const next = preferred === "first"
      ? enabled[0]?.value
      : preferred === "last"
        ? enabled.at(-1)?.value
        : selected && !selected.disabled
          ? selected.value
          : enabled[0]?.value;
    requestedFocus.current = next;
  }

  useEffect(() => {
    if (!open) return;
    const token = overlayTokenRef.current;
    const unregisterOverlay = registerOverlay(token);
    const outside = (event: PointerEvent): void => {
      const target = event.target as Node;
      if (!rootRef.current?.contains(target) && !menuRef.current?.contains(target)) close();
    };
    const onKeyDown = (event: globalThis.KeyboardEvent): void => {
      if (event.defaultPrevented || !isTopmostOverlay(token) || event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      close(true);
    };
    window.addEventListener("pointerdown", outside);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      unregisterOverlay();
      window.removeEventListener("pointerdown", outside);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  useLayoutEffect(() => {
    if (!open) return;
    const position = (): void => {
      const trigger = triggerRef.current;
      if (!trigger) return;
      const rect = trigger.getBoundingClientRect();
      const margin = 12;
      const gap = 8;
      const preferredWidth = className.includes("cc-form-select-menu") ? 260 : 320;
      const width = Math.min(Math.max(rect.width, preferredWidth), window.innerWidth - margin * 2);
      const left = Math.max(margin, Math.min(rect.left, window.innerWidth - margin - width));
      const above = Math.max(0, rect.top - gap - margin);
      const below = Math.max(0, window.innerHeight - rect.bottom - gap - margin);
      const opensDown = placement === "down"
        ? below >= Math.min(220, above) || below >= above
        : !(above >= Math.min(220, below) || above >= below);
      const available = opensDown ? below : above;
      setFloating({
        left,
        width,
        maxHeight: Math.max(40, Math.min(430, available)),
        ...(opensDown ? { top: rect.bottom + gap } : { bottom: window.innerHeight - rect.top + gap }),
      });
    };
    position();
    window.addEventListener("resize", position);
    window.addEventListener("scroll", position, true);
    return () => {
      window.removeEventListener("resize", position);
      window.removeEventListener("scroll", position, true);
    };
  }, [className, open, placement]);

  useLayoutEffect(() => {
    if (!open || !floating || !requestedFocus.current) return;
    const next = requestedFocus.current;
    requestedFocus.current = undefined;
    focusOption(next);
  }, [floating, open]);

  useEffect(() => {
    // A remote status update can disable the trigger while focus is inside the
    // portalled listbox. Restore focus explicitly before the options unmount.
    if ((disabled || busy) && open) close(true);
  }, [busy, disabled, open]);

  function triggerKeyDown(event: ReactKeyboardEvent<HTMLButtonElement>): void {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      show(event.key === "ArrowDown" ? "first" : "last");
    }
  }

  function optionKeyDown(event: ReactKeyboardEvent<HTMLButtonElement>, optionValue: string): void {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      close(true);
      return;
    }
    if (event.key === "Tab") {
      event.preventDefault();
      event.stopPropagation();
      const backwards = event.shiftKey;
      close();
      window.requestAnimationFrame(() => {
        const dialog = triggerRef.current?.closest<HTMLElement>('[role="dialog"]');
        const scope: Document | HTMLElement = dialog ?? document;
        const focusable = [...scope.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), textarea:not(:disabled), select:not(:disabled), [href], [tabindex]:not([tabindex="-1"])')]
          .filter((element) => !element.hidden && getComputedStyle(element).display !== "none" && getComputedStyle(element).visibility !== "hidden");
        const index = triggerRef.current ? focusable.indexOf(triggerRef.current) : -1;
        const targetIndex = index + (backwards ? -1 : 1);
        const target = focusable[targetIndex]
          ?? (dialog ? focusable[backwards ? focusable.length - 1 : 0] : undefined)
          ?? triggerRef.current;
        target?.focus();
      });
      return;
    }
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      onChange(optionValue);
      close(true);
      return;
    }
    if (event.key.length === 1 && !event.metaKey && !event.ctrlKey && !event.altKey) {
      const query = event.key.toLocaleLowerCase("ru-RU");
      const current = enabled.findIndex((option) => option.value === optionValue);
      const ordered = [...enabled.slice(current + 1), ...enabled.slice(0, current + 1)];
      const match = ordered.find((option) => option.label.toLocaleLowerCase("ru-RU").startsWith(query));
      if (match) {
        event.preventDefault();
        focusOption(match.value);
      }
      return;
    }
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    const current = enabled.findIndex((option) => option.value === optionValue);
    const next = event.key === "Home"
      ? 0
      : event.key === "End"
        ? enabled.length - 1
        : (current + (event.key === "ArrowDown" ? 1 : -1) + enabled.length) % enabled.length;
    focusOption(enabled[next]?.value);
  }

  const groups: { name?: string; options: SelectMenuOption[] }[] = [];
  for (const option of options) {
    const group = groups.find((item) => item.name === option.group);
    if (group) group.options.push(option);
    else groups.push({ name: option.group, options: [option] });
  }

  return (
    <div ref={rootRef} className={`ff-select-menu is-${placement} ${open ? "is-open" : ""} ${className}`.trim()} role="group" aria-label={ariaLabel} tabIndex={-1}>
      <button
        ref={triggerRef}
        type="button"
        className="ff-select-trigger"
        aria-label={`${ariaLabel}. Текущее значение: ${selected?.label ?? value}`}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-busy={busy || undefined}
        aria-controls={open ? menuId : undefined}
        disabled={disabled || busy || !enabled.length}
        title={title}
        onKeyDown={triggerKeyDown}
        onClick={() => open ? close() : show()}
      >
        {icon ? <span className="ff-select-icon" aria-hidden="true">{icon}</span> : null}
        <span className="ff-select-value">
          {valuePrefix ? <small>{valuePrefix}</small> : null}
          <strong>{selected?.label ?? value}</strong>
        </span>
        {compactLabel ? <span className="ff-select-compact-value" aria-hidden="true">{compactLabel}</span> : null}
        <ChevronDown className="ff-select-chevron" size={14} aria-hidden="true" />
      </button>
      {open && floating ? createPortal(
        <div id={menuId} ref={menuRef} className="ff-select-popover is-floating" style={floating} role="listbox" aria-label={menuLabel ?? ariaLabel}>
          {groups.map((group, groupIndex) => {
            const groupLabelId = `${menuId}-group-${groupIndex}`;
            return (
            <div className="ff-select-group" role={group.name ? "group" : "presentation"} aria-labelledby={group.name ? groupLabelId : undefined} key={`${group.name ?? "default"}-${groupIndex}`}>
              {group.name ? <div id={groupLabelId} className="ff-select-group-label" role="presentation">{group.name}</div> : null}
              {group.options.map((option) => (
                <button
                  ref={(node) => { if (node) optionRefs.current.set(option.value, node); else optionRefs.current.delete(option.value); }}
                  type="button"
                  role="option"
                  aria-selected={option.value === value}
                  className={option.value === value ? "is-selected" : ""}
                  disabled={option.disabled}
                  onKeyDown={(event) => optionKeyDown(event, option.value)}
                  onClick={() => { onChange(option.value); close(true); }}
                  key={option.value}
                >
                  <span className="ff-select-check">{option.value === value ? <Check size={15} /> : null}</span>
                  <span className="ff-select-option-copy"><strong>{option.label}</strong>{option.description ? <small>{option.description}</small> : null}</span>
                </button>
              ))}
            </div>
          );})}
        </div>,
        document.body,
      ) : null}
    </div>
  );
}
