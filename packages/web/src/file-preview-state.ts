import { ApiError } from "./api.js";

/** Environment identity is part of a preview request: identical diff paths in
 * two worktrees must never share an in-flight response. */
export function filePreviewSourceKey(environmentId: string | undefined, path: string): string {
  return `${environmentId ?? ""}\0${path}`;
}

/** A closed panel or a newer source/request invalidates an older completion. */
export function isCurrentFilePreviewRequest(
  activeSourceKey: string,
  requestSourceKey: string,
  activeGeneration: number,
  requestGeneration: number,
): boolean {
  return activeSourceKey === requestSourceKey && activeGeneration === requestGeneration;
}

/** Convert deliberately structured local-reader failures into a useful UI state. */
export function filePreviewFailureMessage(cause: unknown): string {
  if (cause instanceof ApiError) {
    switch (cause.code) {
      case "file_binary": return "Это двоичный или не-UTF-8 файл. Его содержимое не показывается.";
      case "file_too_large": return "Файл больше 512 КиБ. Предпросмотр не загружается, чтобы интерфейс оставался быстрым.";
      case "file_not_regular": return "Можно открыть только обычный файл, не папку и не специальный объект.";
      case "file_outside_environment": return "Файл ведёт за пределы выбранной рабочей среды и заблокирован.";
      case "file_changed": return "Файл изменился во время открытия. Обновите список и повторите.";
      case "file_unavailable": return "Файл больше недоступен в этой рабочей среде.";
      case "environment_unavailable": return "Рабочая среда больше недоступна.";
      case "invalid_preview_path": return "Некорректный путь файла из diff.";
      case "loopback_required": return "Просмотр файлов доступен только из локального приложения FF.";
      case "not_found": return "Предпросмотр файлов пока недоступен в локальном сервисе FF. Обновите сервис и повторите.";
      default: return cause.message;
    }
  }
  return cause instanceof Error ? cause.message : "Не удалось открыть файл.";
}
