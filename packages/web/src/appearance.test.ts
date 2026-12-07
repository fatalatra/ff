import assert from "node:assert/strict";
import test from "node:test";
import {
  APPEARANCE_CODE_FONT_STACKS,
  APPEARANCE_FONT_STACKS,
  APPEARANCE_STORAGE_KEY,
  DEFAULT_APPEARANCE,
  FONT_SIZE_CHOICES,
  appearanceRootState,
  loadAppearancePreferences,
  parseAppearancePreferences,
  persistAppearancePreferences,
  resolveTheme,
  sanitizeAppearancePreferences,
  serializeAppearancePreferences,
} from "./appearance.js";

test("readable defaults and larger sizes preserve explicitly saved appearance", () => {
  assert.equal(DEFAULT_APPEARANCE.fontFamily, "apple");
  assert.equal(DEFAULT_APPEARANCE.fontSize, 16);
  assert.equal(DEFAULT_APPEARANCE.codeFontSize, 14);
  for (const fontSize of [18, 20]) {
    assert.ok(FONT_SIZE_CHOICES.includes(fontSize as 18 | 20));
    assert.equal(parseAppearancePreferences(serializeAppearancePreferences({ fontSize })).fontSize, fontSize);
  }
  const existing = { ...DEFAULT_APPEARANCE, fontSize: 13, fontFamily: "mono", theme: "light", density: "compact" };
  assert.deepEqual(parseAppearancePreferences(JSON.stringify({ version: 3, ...existing })), existing);
});

test("parseAppearancePreferences returns complete defaults for absent or malformed storage", () => {
  assert.deepEqual(parseAppearancePreferences(null), DEFAULT_APPEARANCE);
  assert.deepEqual(parseAppearancePreferences("{"), DEFAULT_APPEARANCE);
  assert.deepEqual(parseAppearancePreferences("[]"), DEFAULT_APPEARANCE);
});

test("sanitizeAppearancePreferences keeps supported values and repairs fields independently", () => {
  assert.deepEqual(sanitizeAppearancePreferences({
    fontFamily: "mono",
    fontSize: 16,
    codeFontFamily: "modern",
    codeFontSize: 15,
    density: "compact",
    motion: "reduce",
    theme: "dark",
    ignored: "future-field",
  }), {
    fontFamily: "mono",
    fontSize: 16,
    codeFontFamily: "modern",
    codeFontSize: 15,
    density: "compact",
    motion: "reduce",
    theme: "dark",
  });

  assert.deepEqual(sanitizeAppearancePreferences({
    fontFamily: "comic-sans",
    fontSize: "16",
    codeFontFamily: "papyrus",
    codeFontSize: 99,
    density: "tiny",
    motion: true,
  }), DEFAULT_APPEARANCE);

  assert.deepEqual(sanitizeAppearancePreferences({ density: "compact" }), {
    ...DEFAULT_APPEARANCE,
    density: "compact",
  });
});

test("serializeAppearancePreferences is versioned and round-trips through the pure parser", () => {
  const preferences = { fontFamily: "apple", fontSize: 15, codeFontFamily: "classic", codeFontSize: 14, density: "compact", motion: "system", theme: "light" } as const;
  const serialized = serializeAppearancePreferences(preferences);
  assert.equal(JSON.parse(serialized).version, 3);
  assert.deepEqual(parseAppearancePreferences(serialized), preferences);
});

test("appearanceRootState projects typography and a resolved color theme", () => {
  const state = appearanceRootState({ fontFamily: "geist", fontSize: 13, codeFontFamily: "modern", codeFontSize: 15, density: "compact", motion: "reduce", theme: "system" }, true);
  assert.equal(state.variables["--cc-ui-font-family"], APPEARANCE_FONT_STACKS.geist);
  assert.equal(state.variables["--cc-ui-font-size"], "13px");
  assert.equal(state.variables["--cc-font"], "var(--cc-ui-font-family)");
  assert.equal(state.variables["--cc-mono"], APPEARANCE_CODE_FONT_STACKS.modern);
  assert.equal(state.variables["--cc-code-font-size"], "15px");
  assert.equal(state.attributes["data-ff-code-font-family"], "modern");
  assert.equal(state.attributes["data-ff-density"], "compact");
  assert.equal(state.attributes["data-ff-motion"], "reduce");
  assert.equal(state.attributes["data-ff-theme"], "system");
  assert.equal(state.attributes["data-ff-resolved-theme"], "dark");
});

test("resolveTheme follows the device only in system mode", () => {
  assert.equal(resolveTheme("system", false), "light");
  assert.equal(resolveTheme("system", true), "dark");
  assert.equal(resolveTheme("light", true), "light");
  assert.equal(resolveTheme("dark", false), "dark");
});

test("v2 preferences migrate code typography without losing existing fields", () => {
  const migrated = parseAppearancePreferences(JSON.stringify({
    version: 2,
    fontFamily: "apple",
    fontSize: 16,
    density: "compact",
    motion: "reduce",
    theme: "dark",
  }));
  assert.deepEqual(migrated, {
    fontFamily: "apple",
    fontSize: 16,
    codeFontFamily: DEFAULT_APPEARANCE.codeFontFamily,
    codeFontSize: DEFAULT_APPEARANCE.codeFontSize,
    density: "compact",
    motion: "reduce",
    theme: "dark",
  });
});

test("storage adapters are testable without browser localStorage", () => {
  const values = new Map<string, string>();
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
  };
  const preferences = { fontFamily: "mono", fontSize: 16, codeFontFamily: "classic", codeFontSize: 12, density: "compact", motion: "reduce", theme: "dark" } as const;

  assert.equal(persistAppearancePreferences(preferences, storage), true);
  assert.ok(values.get(APPEARANCE_STORAGE_KEY)?.includes('"fontFamily":"mono"'));
  assert.deepEqual(loadAppearancePreferences(storage), preferences);
});

test("storage failures fall back safely instead of breaking startup", () => {
  const brokenStorage = {
    getItem: (_key: string): string | null => { throw new Error("blocked"); },
    setItem: (_key: string, _value: string): void => { throw new Error("blocked"); },
  };
  assert.deepEqual(loadAppearancePreferences(brokenStorage), DEFAULT_APPEARANCE);
  assert.equal(persistAppearancePreferences(DEFAULT_APPEARANCE, brokenStorage), false);
});
