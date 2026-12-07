import { Archive, ArrowUpRight, FolderGit2, GitFork, ListChecks, Search, Wrench } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import type { ReactNode } from "react";
import "./conversation-welcome.css";

export interface ConversationWelcomeProps {
  projectName?: string;
  mode: "chat" | "chief" | "child";
  archived: boolean;
  providerId: string;
  /** Fill the current composer; never dispatch work from a suggestion. */
  onPrompt: (text: string) => void;
}

interface StarterPrompt {
  label: string;
  detail: string;
  text: string;
  icon: LucideIcon;
}

function starterPrompts(mode: ConversationWelcomeProps["mode"], providerId: string): StarterPrompt[] {
  if (mode === "chief") return [
    {
      label: "Подготовить план",
      detail: "Этапы, зависимости и ожидаемый результат",
      text: "Помоги составить план работы над проектом. Сначала изучи текущую структуру, выдели конкретные этапы, зависимости и критерии готовности. Пока ничего не меняй.",
      icon: ListChecks,
    },
    {
      label: "Разделить работу",
      detail: providerId === "glm" ? "Независимые поручения для дочерних агентов" : "Поручения для ручного делегирования",
      text: providerId === "glm"
        ? "Предложи, как разделить задачу между дочерними агентами: для каждого укажи границы работы, результат и способ проверки. Сначала покажи план, пока не создавай агентов и не меняй файлы. Задача: "
        : "Подготовь отдельные поручения для дочерних агентов, которых я добавлю вручную через «Делегировать». Для каждого укажи границы работы, результат и способ проверки. Пока не меняй файлы. Задача: ",
      icon: GitFork,
    },
    {
      label: "Найти слабые места",
      detail: "Приоритеты, а не длинный список пожеланий",
      text: "Изучи проект и выдели три самых важных слабых места. Для каждого приведи конкретный пример из кода, влияние на пользователя и следующий шаг. Пока только анализ, без изменений.",
      icon: Search,
    },
  ];
  if (mode === "child") return [
    {
      label: "Дать точечную задачу",
      detail: "Один результат и понятные границы",
      text: "Выполни отдельную задачу в рамках этого чата. Не затрагивай чужие изменения и соседние функции. Ожидаемый результат: ",
      icon: Wrench,
    },
    {
      label: "Проверить участок кода",
      detail: "Наблюдения с конкретными файлами",
      text: "Проведи read-only ревью указанного участка кода. Найди ошибки и некорректные состояния, приведи файлы и условия воспроизведения. Ничего не исправляй автоматически. Участок: ",
      icon: Search,
    },
    {
      label: "Уточнить поручение",
      detail: "Что делать, чего не трогать, как проверить",
      text: "Помоги уточнить это поручение: сформулируй ожидаемый результат, границы изменений и критерии готовности. Пока не начинай реализацию. Поручение: ",
      icon: ListChecks,
    },
  ];
  return [
    {
      label: "Разобраться в проекте",
      detail: "Карта кода и главные точки входа",
      text: "Изучи структуру проекта и объясни, как он устроен: основные части, точки входа и как они связаны. Отдельно отметь, что пока не удалось подтвердить. Ничего не меняй.",
      icon: Search,
    },
    {
      label: "Разобрать ошибку",
      detail: "Причина, воспроизведение и план исправления",
      text: "Помоги разобраться в ошибке. Сначала найди причину и условия воспроизведения, затем предложи минимальное исправление. Пока не меняй код. Что происходит: ",
      icon: Wrench,
    },
    {
      label: "Продумать изменение",
      detail: "От идеи к небольшому понятному плану",
      text: "Помоги продумать изменение в проекте: где его реализовать, что оно затронет и как проверить результат. Начни с короткого плана, пока не меняй код. Хочу: ",
      icon: ListChecks,
    },
  ];
}

export function ConversationWelcome({ projectName, mode, archived, providerId, onPrompt }: ConversationWelcomeProps): ReactNode {
  const title = archived
    ? "Этот чат в архиве"
    : mode === "chief"
      ? "Начнём с общей задачи"
      : mode === "child"
        ? "Задача агенту"
        : "Что сделаем в проекте?";
  const description = archived
    ? "Здесь пока нет сообщений. Восстановите чат через его меню, чтобы продолжить работу."
    : mode === "chief"
      ? providerId === "glm"
        ? "Опишите результат. GLM может подготовить план и предложить дочерние задачи — создание агентов подтверждаете вы."
        : "Опишите результат. Grok ведёт основной чат; дочерних агентов можно добавить вручную через «Делегировать»."
      : mode === "child"
        ? "Дайте отдельное поручение: что получить на выходе и чего не трогать. Этот чат принадлежит дочернему агенту."
        : "Можно разобраться в коде, исследовать ошибку или подготовить изменение. Начните со своего вопроса.";

  return (
    <section className={`ff-conversation-welcome${archived ? " is-archived" : ""}`} aria-label="Начало разговора">
      <div className="ff-conversation-welcome-context">
        {archived ? <Archive size={14} aria-hidden="true" /> : <FolderGit2 size={14} aria-hidden="true" />}
        <span title={projectName}>{projectName || "Рабочий проект"}</span>
        <span className="ff-conversation-welcome-mode">{archived ? "Архив" : mode === "chief" ? "Команда" : mode === "child" ? "Дочерний агент" : "Новый разговор"}</span>
      </div>
      <h2>{title}</h2>
      <p>{description}</p>
      {!archived ? (
        <div className="ff-conversation-starters" role="group" aria-label="Вставить пример поручения в поле сообщения">
          {starterPrompts(mode, providerId).map(({ label, detail, text, icon: Icon }) => (
            <button type="button" key={label} onClick={() => onPrompt(text)} title="Вставить в поле сообщения — без отправки">
              <Icon size={17} aria-hidden="true" />
              <span><strong>{label}</strong><small>{detail}</small></span>
              <ArrowUpRight size={15} aria-hidden="true" />
            </button>
          ))}
          <small className="ff-conversation-starters-note">Пример появится в поле сообщения. Измените его перед отправкой.</small>
        </div>
      ) : null}
    </section>
  );
}
