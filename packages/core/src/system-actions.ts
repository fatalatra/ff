import { execFile } from "node:child_process";
import { resolve } from "node:path";
import type { PickDirectoryResponse, PickFilesResponse } from "@ff/shared";

const PICK_TIMEOUT_MS = 120_000;
const REVEAL_TIMEOUT_MS = 15_000;

export class SystemActionError extends Error {
  constructor(message: string, readonly code: "platform_unsupported" | "system_action_failed") {
    super(message);
  }
}

export interface SystemActions {
  pickDirectory(signal?: AbortSignal): Promise<PickDirectoryResponse>;
  pickFiles(signal?: AbortSignal): Promise<PickFilesResponse>;
  revealPath(path: string, signal?: AbortSignal): Promise<void>;
}

type ExecFileResult = { stdout: string; stderr: string };

function run(executable: string, args: readonly string[], timeout: number, signal?: AbortSignal): Promise<ExecFileResult> {
  // Do not spawn a native dialog after its HTTP owner has already gone away.
  // `execFile` also observes the signal after spawn, but this preflight closes
  // the small admission window for already-aborted requests.
  if (signal?.aborted) {
    return Promise.reject(signal.reason ?? new Error("Системное действие отменено"));
  }
  return new Promise((resolvePromise, reject) => {
    execFile(executable, [...args], {
      encoding: "utf8",
      maxBuffer: 64 * 1024,
      timeout,
      signal,
    }, (error, stdout, stderr) => {
      if (error) {
        reject(Object.assign(error, { stderr: String(stderr ?? "") }));
        return;
      }
      resolvePromise({ stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
    });
  });
}

function errorText(error: unknown): string {
  if (!error || typeof error !== "object") return String(error);
  const candidate = error as { message?: unknown; stderr?: unknown };
  return `${String(candidate.message ?? "")} ${String(candidate.stderr ?? "")}`.trim();
}

export function createNativeSystemActions(platform = process.platform): SystemActions {
  return {
    async pickDirectory(signal) {
      if (platform !== "darwin") {
        throw new SystemActionError("Системный выбор папки сейчас доступен только на macOS", "platform_unsupported");
      }
      try {
        const result = await run("/usr/bin/osascript", [
          "-e",
          'POSIX path of (choose folder with prompt "Выберите папку проекта")',
        ], PICK_TIMEOUT_MS, signal);
        const selected = result.stdout.trim();
        if (!selected) throw new SystemActionError("Системное окно не вернуло выбранную папку", "system_action_failed");
        return { status: "selected", path: resolve(selected) };
      } catch (error) {
        const detail = errorText(error);
        if (/user canceled|\(-128\)/iu.test(detail)) return { status: "cancelled" };
        if (error instanceof SystemActionError) throw error;
        throw new SystemActionError(`Не удалось открыть окно выбора папки: ${detail}`, "system_action_failed");
      }
    },

    async pickFiles(signal) {
      if (platform !== "darwin") {
        throw new SystemActionError("Системный выбор файлов сейчас доступен только на macOS", "platform_unsupported");
      }
      try {
        const result = await run("/usr/bin/osascript", [
          "-l",
          "JavaScript",
          "-e",
          "const app=Application.currentApplication(); app.includeStandardAdditions=true; JSON.stringify(app.chooseFile({withPrompt:'Выберите файлы для вложения',multipleSelectionsAllowed:true}).map(file=>file.toString()));",
        ], PICK_TIMEOUT_MS, signal);
        const parsed: unknown = JSON.parse(result.stdout.trim());
        if (!Array.isArray(parsed) || parsed.some((path) => typeof path !== "string")) {
          throw new SystemActionError("Системное окно вернуло некорректный список файлов", "system_action_failed");
        }
        return { status: "selected", paths: parsed.map((path) => resolve(path)) };
      } catch (error) {
        const detail = errorText(error);
        if (/user canceled|\(-128\)/iu.test(detail)) return { status: "cancelled" };
        if (error instanceof SystemActionError) throw error;
        throw new SystemActionError(`Не удалось открыть окно выбора файлов: ${detail}`, "system_action_failed");
      }
    },

    async revealPath(path, signal) {
      if (platform !== "darwin") {
        throw new SystemActionError("Показ папки в Finder сейчас доступен только на macOS", "platform_unsupported");
      }
      try {
        await run("/usr/bin/open", ["-R", path], REVEAL_TIMEOUT_MS, signal);
      } catch (error) {
        throw new SystemActionError(`Не удалось показать путь в Finder: ${errorText(error)}`, "system_action_failed");
      }
    },
  };
}
