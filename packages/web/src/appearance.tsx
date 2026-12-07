import { Check, RotateCcw, Type } from "lucide-react";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useState,
} from "react";
import type { ReactNode } from "react";
import type { KeyboardEvent as ReactKeyboardEvent } from "react";
import { Modal } from "./components.js";

export const APPEARANCE_STORAGE_KEY = "ff.appearance.v1";
export const APPEARANCE_VERSION = 3;

export const FONT_FAMILY_CHOICES = ["inter", "geist", "apple", "mono"] as const;
export const FONT_SIZE_CHOICES = [13, 14, 15, 16, 18, 20] as const;
export const CODE_FONT_FAMILY_CHOICES = ["sfmono", "modern", "classic"] as const;
export const CODE_FONT_SIZE_CHOICES = [12, 13, 14, 15] as const;
export const DENSITY_CHOICES = ["compact", "comfortable"] as const;
export const MOTION_CHOICES = ["system", "reduce"] as const;
export const THEME_CHOICES = ["system", "light", "dark"] as const;

export type UiFontFamily = typeof FONT_FAMILY_CHOICES[number];
export type UiFontSize = typeof FONT_SIZE_CHOICES[number];
export type UiCodeFontFamily = typeof CODE_FONT_FAMILY_CHOICES[number];
export type UiCodeFontSize = typeof CODE_FONT_SIZE_CHOICES[number];
export type UiDensity = typeof DENSITY_CHOICES[number];
export type UiMotion = typeof MOTION_CHOICES[number];
export type UiTheme = typeof THEME_CHOICES[number];
export type ResolvedUiTheme = Exclude<UiTheme, "system">;

export interface AppearancePreferences {
  fontFamily: UiFontFamily;
  fontSize: UiFontSize;
  codeFontFamily: UiCodeFontFamily;
  codeFontSize: UiCodeFontSize;
  density: UiDensity;
  motion: UiMotion;
  theme: UiTheme;
}

export const DEFAULT_APPEARANCE: Readonly<AppearancePreferences> = Object.freeze({
  fontFamily: "apple",
  fontSize: 16,
  codeFontFamily: "sfmono",
  codeFontSize: 14,
  density: "comfortable",
  motion: "system",
  theme: "system",
});

export const APPEARANCE_FONT_STACKS: Readonly<Record<UiFontFamily, string>> = Object.freeze({
  inter: '"Helvetica Neue", Arial, Helvetica, sans-serif',
  geist: '"Avenir Next", Avenir, "Century Gothic", ui-sans-serif, sans-serif',
  apple: '-apple-system, BlinkMacSystemFont, "SF Pro Text", "SF Pro Display", "Helvetica Neue", sans-serif',
  mono: '"SFMono-Regular", "Cascadia Code", Consolas, "Liberation Mono", Menlo, monospace',
});

export const APPEARANCE_CODE_FONT_STACKS: Readonly<Record<UiCodeFontFamily, string>> = Object.freeze({
  sfmono: '"SFMono-Regular", "SF Mono", Menlo, Monaco, Consolas, monospace',
  modern: '"Cascadia Code", "JetBrains Mono", "SFMono-Regular", Consolas, monospace',
  classic: 'Menlo, Monaco, Consolas, "Liberation Mono", monospace',
});

export interface AppearanceStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export interface AppearanceRootState {
  attributes: {
    "data-ff-appearance": "true";
    "data-ff-font-family": UiFontFamily;
    "data-ff-code-font-family": UiCodeFontFamily;
    "data-ff-density": UiDensity;
    "data-ff-motion": UiMotion;
    "data-ff-theme": UiTheme;
    "data-ff-resolved-theme": ResolvedUiTheme;
  };
  variables: {
    "--cc-ui-font-family": string;
    "--cc-ui-font-size": string;
    "--cc-font": "var(--cc-ui-font-family)";
    "--cc-mono": string;
    "--cc-code-font-size": string;
  };
  rootFontSize: "var(--cc-ui-font-size)";
}

function isRecord(input: unknown): input is Record<string, unknown> {
  return typeof input === "object" && input !== null && !Array.isArray(input);
}

function allowedValue<T extends string | number>(choices: readonly T[], input: unknown, fallback: T): T {
  return choices.includes(input as T) ? input as T : fallback;
}

/** Pure boundary sanitizer for localStorage, migrations, imports, and tests. */
export function sanitizeAppearancePreferences(input: unknown): AppearancePreferences {
  const record = isRecord(input) ? input : {};
  return {
    fontFamily: allowedValue(FONT_FAMILY_CHOICES, record.fontFamily, DEFAULT_APPEARANCE.fontFamily),
    fontSize: allowedValue(FONT_SIZE_CHOICES, record.fontSize, DEFAULT_APPEARANCE.fontSize),
    codeFontFamily: allowedValue(CODE_FONT_FAMILY_CHOICES, record.codeFontFamily, DEFAULT_APPEARANCE.codeFontFamily),
    codeFontSize: allowedValue(CODE_FONT_SIZE_CHOICES, record.codeFontSize, DEFAULT_APPEARANCE.codeFontSize),
    density: allowedValue(DENSITY_CHOICES, record.density, DEFAULT_APPEARANCE.density),
    motion: allowedValue(MOTION_CHOICES, record.motion, DEFAULT_APPEARANCE.motion),
    theme: allowedValue(THEME_CHOICES, record.theme, DEFAULT_APPEARANCE.theme),
  };
}

/** Pure parser. Invalid or absent storage always produces a complete safe value. */
export function parseAppearancePreferences(raw: string | null | undefined): AppearancePreferences {
  if (!raw) return { ...DEFAULT_APPEARANCE };
  try {
    return sanitizeAppearancePreferences(JSON.parse(raw) as unknown);
  } catch {
    return { ...DEFAULT_APPEARANCE };
  }
}

export function serializeAppearancePreferences(input: unknown): string {
  return JSON.stringify({ version: APPEARANCE_VERSION, ...sanitizeAppearancePreferences(input) });
}

/** Pure projection used by the DOM adapter and unit tests. */
export function resolveTheme(theme: UiTheme, systemDark: boolean): ResolvedUiTheme {
  return theme === "system" ? (systemDark ? "dark" : "light") : theme;
}

function systemPrefersDark(): boolean {
  return typeof window !== "undefined"
    && typeof window.matchMedia === "function"
    && window.matchMedia("(prefers-color-scheme: dark)").matches;
}

export function appearanceRootState(input: unknown, systemDark = false): AppearanceRootState {
  const preferences = sanitizeAppearancePreferences(input);
  const resolvedTheme = resolveTheme(preferences.theme, systemDark);
  return {
    attributes: {
      "data-ff-appearance": "true",
      "data-ff-font-family": preferences.fontFamily,
      "data-ff-code-font-family": preferences.codeFontFamily,
      "data-ff-density": preferences.density,
      "data-ff-motion": preferences.motion,
      "data-ff-theme": preferences.theme,
      "data-ff-resolved-theme": resolvedTheme,
    },
    variables: {
      "--cc-ui-font-family": APPEARANCE_FONT_STACKS[preferences.fontFamily],
      "--cc-ui-font-size": `${preferences.fontSize}px`,
      "--cc-font": "var(--cc-ui-font-family)",
      "--cc-mono": APPEARANCE_CODE_FONT_STACKS[preferences.codeFontFamily],
      "--cc-code-font-size": `${preferences.codeFontSize}px`,
    },
    rootFontSize: "var(--cc-ui-font-size)",
  };
}

export function applyAppearancePreferences(input: unknown, root?: HTMLElement): AppearancePreferences {
  const preferences = sanitizeAppearancePreferences(input);
  const target = root ?? (typeof document === "undefined" ? undefined : document.documentElement);
  if (!target) return preferences;
  const state = appearanceRootState(preferences, systemPrefersDark());
  for (const [name, value] of Object.entries(state.attributes)) target.setAttribute(name, value);
  for (const [name, value] of Object.entries(state.variables)) target.style.setProperty(name, value);
  target.style.setProperty("font-size", state.rootFontSize);
  target.style.setProperty("color-scheme", state.attributes["data-ff-resolved-theme"]);
  if (typeof document !== "undefined" && target === document.documentElement) {
    document.querySelector<HTMLMetaElement>('meta[name="theme-color"]')?.setAttribute(
      "content",
      state.attributes["data-ff-resolved-theme"] === "light" ? "#ffffff" : "#0c0d10",
    );
  }
  return preferences;
}

function browserStorage(): AppearanceStorage | undefined {
  if (typeof window === "undefined") return undefined;
  try {
    return window.localStorage;
  } catch {
    return undefined;
  }
}

export function loadAppearancePreferences(
  storage: AppearanceStorage | undefined = browserStorage(),
  storageKey = APPEARANCE_STORAGE_KEY,
): AppearancePreferences {
  if (!storage) return { ...DEFAULT_APPEARANCE };
  try {
    return parseAppearancePreferences(storage.getItem(storageKey));
  } catch {
    return { ...DEFAULT_APPEARANCE };
  }
}

export function persistAppearancePreferences(
  preferences: unknown,
  storage: AppearanceStorage | undefined = browserStorage(),
  storageKey = APPEARANCE_STORAGE_KEY,
): boolean {
  if (!storage) return false;
  try {
    storage.setItem(storageKey, serializeAppearancePreferences(preferences));
    return true;
  } catch {
    return false;
  }
}

/** Call once before createRoot to avoid a typography/density flash on startup. */
export function bootstrapAppearance(options: {
  storage?: AppearanceStorage;
  storageKey?: string;
  root?: HTMLElement;
} = {}): AppearancePreferences {
  const preferences = loadAppearancePreferences(options.storage, options.storageKey);
  return applyAppearancePreferences(preferences, options.root);
}

export interface AppearanceContextValue {
  preferences: AppearancePreferences;
  persistenceAvailable: boolean;
  updatePreferences: (patch: Partial<AppearancePreferences>) => void;
  resetPreferences: () => void;
}

const AppearanceContext = createContext<AppearanceContextValue | undefined>(undefined);
const useBrowserLayoutEffect = typeof window === "undefined" ? useEffect : useLayoutEffect;

export interface AppearanceProviderProps {
  children: ReactNode;
  initialPreferences?: AppearancePreferences;
  storage?: AppearanceStorage;
  storageKey?: string;
  root?: HTMLElement;
}

export function AppearanceProvider({
  children,
  initialPreferences,
  storage,
  storageKey = APPEARANCE_STORAGE_KEY,
  root,
}: AppearanceProviderProps): ReactNode {
  const resolvedStorage = useMemo(() => storage ?? browserStorage(), [storage]);
  const [preferences, setPreferences] = useState<AppearancePreferences>(() => initialPreferences
    ? sanitizeAppearancePreferences(initialPreferences)
    : loadAppearancePreferences(resolvedStorage, storageKey));
  const [persistenceAvailable, setPersistenceAvailable] = useState(Boolean(resolvedStorage));

  useBrowserLayoutEffect(() => {
    applyAppearancePreferences(preferences, root);
  }, [preferences, root]);

  useEffect(() => {
    const persisted = persistAppearancePreferences(preferences, resolvedStorage, storageKey);
    setPersistenceAvailable((current) => current === persisted ? current : persisted);
  }, [preferences, resolvedStorage, storageKey]);

  useEffect(() => {
    if (preferences.theme !== "system" || typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const query = window.matchMedia("(prefers-color-scheme: dark)");
    const onChange = (): void => { applyAppearancePreferences(preferences, root); };
    query.addEventListener?.("change", onChange);
    return () => query.removeEventListener?.("change", onChange);
  }, [preferences, root]);

  useEffect(() => {
    if (storage || typeof window === "undefined") return;
    const onStorage = (event: StorageEvent): void => {
      if (event.key !== storageKey) return;
      setPreferences(parseAppearancePreferences(event.newValue));
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [storage, storageKey]);

  const updatePreferences = useCallback((patch: Partial<AppearancePreferences>): void => {
    setPreferences((current) => sanitizeAppearancePreferences({ ...current, ...patch }));
  }, []);
  const resetPreferences = useCallback((): void => setPreferences({ ...DEFAULT_APPEARANCE }), []);
  const value = useMemo(
    () => ({ preferences, persistenceAvailable, updatePreferences, resetPreferences }),
    [persistenceAvailable, preferences, resetPreferences, updatePreferences],
  );

  return <AppearanceContext.Provider value={value}>{children}</AppearanceContext.Provider>;
}

export function useAppearance(): AppearanceContextValue {
  const value = useContext(AppearanceContext);
  if (!value) throw new Error("useAppearance must be used inside AppearanceProvider");
  return value;
}

interface Choice<T extends string | number> {
  value: T;
  label: string;
  detail?: string;
  sample?: string;
  sampleFont?: UiFontFamily;
  sampleCodeFont?: UiCodeFontFamily;
}

function ChoiceGroup<T extends string | number>({
  id,
  label,
  value,
  choices,
  columns,
  onChange,
}: {
  id: string;
  label: string;
  value: T;
  choices: readonly Choice<T>[];
  columns: 2 | 3 | 4;
  onChange: (value: T) => void;
}): ReactNode {
  function keyDown(event: ReactKeyboardEvent<HTMLButtonElement>, index: number): void {
    const key = event.key;
    if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"].includes(key)) return;
    event.preventDefault();
    const last = choices.length - 1;
    const nextIndex = key === "Home"
      ? 0
      : key === "End"
        ? last
        : key === "ArrowLeft" || key === "ArrowUp"
          ? (index - 1 + choices.length) % choices.length
          : (index + 1) % choices.length;
    onChange(choices[nextIndex]!.value);
    const radios = event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('[role="radio"]');
    radios?.[nextIndex]?.focus();
  }

  return (
    <section className="cc-appearance-section" aria-labelledby={`${id}-label`}>
      <h3 id={`${id}-label`}>{label}</h3>
      <div className={`cc-appearance-options is-${columns}`} role="radiogroup" aria-labelledby={`${id}-label`}>
        {choices.map((choice, index) => {
          const selected = choice.value === value;
          return (
            <button
              type="button"
              className={`cc-appearance-option ${selected ? "is-selected" : ""}`}
              role="radio"
              aria-checked={selected}
              tabIndex={selected ? 0 : -1}
              onKeyDown={(event) => keyDown(event, index)}
              onClick={() => onChange(choice.value)}
              key={choice.value}
            >
              {choice.sample ? <span className="cc-appearance-sample" style={choice.sampleFont ? { fontFamily: APPEARANCE_FONT_STACKS[choice.sampleFont] } : choice.sampleCodeFont ? { fontFamily: APPEARANCE_CODE_FONT_STACKS[choice.sampleCodeFont] } : undefined} aria-hidden="true">{choice.sample}</span> : null}
              <span className="cc-appearance-option-copy"><strong>{choice.label}</strong>{choice.detail ? <small>{choice.detail}</small> : null}</span>
              <Check className="cc-appearance-check" size={14} aria-hidden="true" />
            </button>
          );
        })}
      </div>
    </section>
  );
}

const FONT_OPTIONS: readonly Choice<UiFontFamily>[] = [
  { value: "inter", label: "Нейтральный", detail: "Чистый системный гротеск", sample: "Аа", sampleFont: "inter" },
  { value: "geist", label: "Современный", detail: "Геометричный Avenir", sample: "Бб", sampleFont: "geist" },
  { value: "apple", label: "SF / Apple", detail: "Системный шрифт macOS", sample: "SF", sampleFont: "apple" },
  { value: "mono", label: "Моноширинный", detail: "Удобен для кода", sample: "01", sampleFont: "mono" },
];

const SIZE_OPTIONS: readonly Choice<UiFontSize>[] = FONT_SIZE_CHOICES.map((value) => ({
  value,
  label: `${value}px`,
}));

const CODE_FONT_OPTIONS: readonly Choice<UiCodeFontFamily>[] = [
  { value: "sfmono", label: "SF Mono", detail: "Нативный для macOS", sample: "{}", sampleCodeFont: "sfmono" },
  { value: "modern", label: "Современный", detail: "Cascadia / JetBrains", sample: "=>", sampleCodeFont: "modern" },
  { value: "classic", label: "Классический", detail: "Menlo / Monaco", sample: "01", sampleCodeFont: "classic" },
];

const CODE_SIZE_OPTIONS: readonly Choice<UiCodeFontSize>[] = CODE_FONT_SIZE_CHOICES.map((value) => ({
  value,
  label: `${value}px`,
}));

const DENSITY_OPTIONS: readonly Choice<UiDensity>[] = [
  { value: "compact", label: "Компактная", detail: "Больше информации на экране" },
  { value: "comfortable", label: "Комфортная", detail: "Больше воздуха между элементами" },
];

const MOTION_OPTIONS: readonly Choice<UiMotion>[] = [
  { value: "system", label: "Системная", detail: "Как в настройках устройства" },
  { value: "reduce", label: "Минимальная", detail: "Без лишних анимаций" },
];

const THEME_OPTIONS: readonly Choice<UiTheme>[] = [
  { value: "system", label: "Системная", detail: "Следовать настройкам устройства" },
  { value: "light", label: "Светлая", detail: "Светлые рабочие поверхности" },
  { value: "dark", label: "Тёмная", detail: "Спокойная тёмная палитра" },
];

export interface AppearanceDialogProps {
  open: boolean;
  onClose: () => void;
}

export function AppearanceDialog({ open, onClose }: AppearanceDialogProps): ReactNode {
  const { preferences, persistenceAvailable, updatePreferences, resetPreferences } = useAppearance();
  if (!open) return null;
  const isDefault = Object.entries(DEFAULT_APPEARANCE).every(([key, value]) => preferences[key as keyof AppearancePreferences] === value);

  return (
    <Modal title="Оформление" description="Тема, шрифт, плотность и анимация на этом устройстве." wide onClose={onClose}>
      <div className="cc-appearance-dialog">
        {!persistenceAvailable ? (
          <div className="cc-dialog-note is-warning" role="status">
            Настройки применены для текущей вкладки, но браузер запретил их сохранение. После перезагрузки они могут сброситься.
          </div>
        ) : null}
        <div className="cc-appearance-preview" aria-live="polite">
          <div className="cc-appearance-preview-mark"><Type size={20} aria-hidden="true" /></div>
          <div><strong>Работайте без визуального шума.</strong><span>{preferences.fontSize}px · {preferences.density === "compact" ? "компактно" : "комфортно"} · {preferences.theme === "system" ? "системная тема" : preferences.theme === "light" ? "светлая тема" : "тёмная тема"}</span></div>
          <code>const result = await agent.run(); <i>{preferences.codeFontSize}px</i></code>
        </div>

        <ChoiceGroup id="appearance-theme" label="Тема" value={preferences.theme} choices={THEME_OPTIONS} columns={3} onChange={(theme) => updatePreferences({ theme })} />
        <ChoiceGroup id="appearance-font" label="Шрифт интерфейса" value={preferences.fontFamily} choices={FONT_OPTIONS} columns={2} onChange={(fontFamily) => updatePreferences({ fontFamily })} />
        <ChoiceGroup id="appearance-size" label="Размер текста чата и интерфейса" value={preferences.fontSize} choices={SIZE_OPTIONS} columns={4} onChange={(fontSize) => updatePreferences({ fontSize })} />
        <ChoiceGroup id="appearance-code-font" label="Шрифт кода" value={preferences.codeFontFamily} choices={CODE_FONT_OPTIONS} columns={3} onChange={(codeFontFamily) => updatePreferences({ codeFontFamily })} />
        <ChoiceGroup id="appearance-code-size" label="Размер кода" value={preferences.codeFontSize} choices={CODE_SIZE_OPTIONS} columns={4} onChange={(codeFontSize) => updatePreferences({ codeFontSize })} />
        <ChoiceGroup id="appearance-density" label="Плотность" value={preferences.density} choices={DENSITY_OPTIONS} columns={2} onChange={(density) => updatePreferences({ density })} />
        <ChoiceGroup id="appearance-motion" label="Анимация" value={preferences.motion} choices={MOTION_OPTIONS} columns={2} onChange={(motion) => updatePreferences({ motion })} />

        <footer className="cc-appearance-footer">
          <button type="button" className="cc-appearance-reset" disabled={isDefault} title={isDefault ? "Уже используются настройки по умолчанию" : "Сбросить оформление"} onClick={resetPreferences}><RotateCcw size={15} aria-hidden="true" />Сбросить</button>
          <button type="button" className="cc-appearance-done" onClick={onClose}>Готово</button>
        </footer>
      </div>
    </Modal>
  );
}
