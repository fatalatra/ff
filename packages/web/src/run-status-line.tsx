import { AlertCircle, CircleDotDashed, LoaderCircle, ShieldAlert, UsersRound } from "lucide-react";
import type { ReactNode } from "react";
import type { Thread, ThreadStatus } from "@ff/shared";
import { loadedTeamThreads, teamThreadTitle } from "./team-progress-state.js";

export interface RunStatusLineProps {
  /** The conversation currently open in the workspace. */
  thread: Thread;
  /** The loaded thread index. It may be partial, so counts are intentionally conservative. */
  threads: Thread[];
  /** Whether `threads` contains the complete current index. */
  complete: boolean;
  offline: boolean;
  onOpen: (id: string) => void;
}

type RunKind = "running" | "waiting_permission" | "error" | "offline";

export interface RunStatusSnapshot {
  kind: RunKind;
  label: string;
  activeChildren: Thread[];
  complete: boolean;
}

const ACTIVE_STATUSES = new Set<ThreadStatus>(["running", "waiting_permission"]);

/**
 * Produces only facts already represented by thread lifecycle records. There is
 * deliberately no percent, ETA, goal, or inferred completion state here.
 */
export function getRunStatusSnapshot(thread: Thread, threads: readonly Thread[], complete: boolean, offline: boolean): RunStatusSnapshot | undefined {
  const descendants = loadedTeamThreads(thread, threads).slice(1);
  const activeChildren = descendants.filter((item) => ACTIVE_STATUSES.has(item.status));

  if (offline && (thread.status !== "idle" || activeChildren.length > 0)) {
    return { kind: "offline", label: "Нет связи с агентом", activeChildren, complete };
  }
  if (thread.status === "waiting_permission") {
    return { kind: "waiting_permission", label: "Ожидает разрешения", activeChildren, complete };
  }
  if (thread.status === "error") {
    return { kind: "error", label: "Последний запуск завершился с ошибкой", activeChildren, complete };
  }
  if (thread.status === "running") {
    return { kind: "running", label: "Агент работает", activeChildren, complete };
  }
  if (activeChildren.length) {
    return { kind: "running", label: "Агенты работают", activeChildren, complete };
  }
  return undefined;
}

function StatusIcon({ kind }: { kind: RunKind }): ReactNode {
  if (kind === "waiting_permission") return <ShieldAlert aria-hidden="true" size={15} />;
  if (kind === "error") return <AlertCircle aria-hidden="true" size={15} />;
  if (kind === "offline") return <CircleDotDashed aria-hidden="true" size={15} />;
  return <LoaderCircle aria-hidden="true" size={15} className="cc-spin" />;
}

export function RunStatusLine({ thread, threads, complete, offline, onOpen }: RunStatusLineProps): ReactNode {
  const snapshot = getRunStatusSnapshot(thread, threads, complete, offline);
  if (!snapshot) return null;
  const shownChildren = snapshot.activeChildren.slice(0, 2);
  const hiddenChildren = snapshot.activeChildren.length - shownChildren.length;
  const countLabel = snapshot.activeChildren.length === 1 ? "1 агент" : `${snapshot.activeChildren.length} агента`;

  return <section className={`ff-run-status is-${snapshot.kind}`} aria-label="Статус запуска">
    <div className="ff-run-status-main" role="status">
      <StatusIcon kind={snapshot.kind} />
      <strong>{snapshot.label}</strong>
      {snapshot.activeChildren.length ? <span className="ff-run-status-count"><UsersRound aria-hidden="true" size={14} />{countLabel}</span> : null}
      {!snapshot.complete ? <span className="ff-run-status-partial" title="В списке загружена не вся команда">Часть команды</span> : null}
    </div>
    {shownChildren.length ? <div className="ff-run-status-children" aria-label="Активные дочерние агенты">
      {shownChildren.map((child) => <button type="button" key={child.id} onClick={() => onOpen(child.id)} title={`Открыть: ${teamThreadTitle(child)}`}>
        <i className={`is-${child.status}`} aria-hidden="true" />{teamThreadTitle(child)}
      </button>)}
      {hiddenChildren > 0 ? <span title={`Ещё активных агентов: ${hiddenChildren}`}>+{hiddenChildren}</span> : null}
    </div> : null}
  </section>;
}
