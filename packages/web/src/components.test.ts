import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ContentBlocks, ToolBlock, MessageCopyAction, createConfirmationRequestGate, errorText } from "./components.js";

test("thinking preview appears only for the actively streamed last reasoning block", () => {
  const thinking = { type: "thinking" as const, text: "First line\nCurrent thought" };
  const active = renderToStaticMarkup(createElement(ContentBlocks, { blocks: [thinking], live: true }));
  assert.match(active, /Думает/);
  assert.match(active, /Current thought/);
  const saved = renderToStaticMarkup(createElement(ContentBlocks, { blocks: [thinking] }));
  assert.doesNotMatch(saved, /Думает|Current thought/);
  const answering = renderToStaticMarkup(createElement(ContentBlocks, { blocks: [thinking, { type: "text", text: "Answer" }], live: true }));
  assert.doesNotMatch(answering, /Думает|Current thought/);
});

test("activity collapses logs without hiding failure counts or chat errors", () => {
  const html = renderToStaticMarkup(createElement(ContentBlocks, { blocks: [
    { type: "thinking", text: "internal reasoning" },
    { type: "tool_call", id: "failed", name: "shell", input: {}, status: "failed", output: "large diagnostic log" },
    { type: "tool_call", id: "denied", name: "shell", input: {}, status: "denied" },
    { type: "error", message: "Provider unavailable" },
    { type: "text", text: "User-facing answer" },
  ] }));
  assert.match(html, /Выполнено 0 из 2/);
  assert.match(html, /1 ошибка/);
  assert.match(html, /1 отклонение/);
  assert.match(html, /class="cc-block-error" role="alert"/);
  assert.match(html, /Provider unavailable|User-facing answer/);
  assert.doesNotMatch(html, /internal reasoning|large diagnostic log/);
  assert.doesNotMatch(html, /<details[^>]*\sopen(?:=|[ >])/);
});

test("activity counter advances only successful known actions and exposes a semantic progress bar", () => {
  const complete = renderToStaticMarkup(createElement(ContentBlocks, { blocks: [
    { type: "tool_call", id: "one", name: "shell", input: {}, status: "completed" },
    { type: "tool_call", id: "two", name: "shell", input: {}, status: "completed" },
  ] }));
  assert.match(complete, /class="ff-activity-counter">Выполнено 2 из 2/);
  assert.match(complete, /class="ff-activity-progress" value="2" max="2"/);
  assert.match(complete, /aria-label="Выполнено 2 из 2 известных действий агента\./);

  const inFlightAndFailed = renderToStaticMarkup(createElement(ContentBlocks, { blocks: [
    { type: "tool_call", id: "done", name: "shell", input: {}, status: "completed" },
    { type: "tool_call", id: "running", name: "shell", input: {}, status: "running" },
    { type: "tool_call", id: "failed", name: "shell", input: {}, status: "failed" },
  ] }));
  assert.match(inFlightAndFailed, /class="ff-activity-counter">Выполнено 1 из 3/);
  assert.match(inFlightAndFailed, /class="ff-activity-progress" value="1" max="3"/);
  assert.match(inFlightAndFailed, /1 ошибка/);

  const thinkingOnly = renderToStaticMarkup(createElement(ContentBlocks, { blocks: [{ type: "thinking", text: "reasoning" }] }));
  assert.doesNotMatch(thinkingOnly, /ff-activity-counter|ff-activity-progress|0 из 0/);
});

test("copy answer is available only for text, never reasoning-only or tool-only turns", () => {
  assert.equal(renderToStaticMarkup(createElement(MessageCopyAction, { blocks: [{ type: "thinking", text: "private" }] })), "");
  const html = renderToStaticMarkup(createElement(MessageCopyAction, { blocks: [{ type: "text", text: "Answer" }] }));
  assert.match(html, /aria-label="Скопировать ответ"/);
  assert.doesNotMatch(html, /disabled=/);
});

test("tool results stay collapsed in every state, including failure, with nested input details", () => {
  for (const status of ["pending", "running", "completed", "failed", "denied"] as const) {
    const html = renderToStaticMarkup(createElement(ToolBlock, {
      block: { type: "tool_call", id: "compact-tool", name: "shell", status,
        input: { command: "example" }, output: "Command exited with code 1", locations: ["/repo/a.ts"] },
    }));
    assert.match(html, new RegExp(`<details class="cc-tool-call status-${status}">`));
    assert.doesNotMatch(html, /<details[^>]*\sopen(?:=|[ >])/);
    assert.ok(html.indexOf("Результат") < html.indexOf("Параметры вызова"));
    assert.match(html, /<details class="cc-tool-input">/);
    assert.match(html, /Command exited with code 1/);
    assert.match(html, /\/repo\/a\.ts/);
  }
});

test("long chat errors retain their full content without automatically expanding", () => {
  const message = "Provider unavailable\n" + "Diagnostic detail. ".repeat(100);
  const html = renderToStaticMarkup(createElement(ContentBlocks, { blocks: [{ type: "error", message }] }));
  assert.match(html, /class="cc-block-error" role="alert"><details><summary>/);
  assert.doesNotMatch(html, /<details[^>]*\sopen(?:=|[ >])/);
  assert.ok(html.includes(message));
});

test("a normal stopped turn is a neutral Russian status, not an error alert", () => {
  const html = renderToStaticMarkup(createElement(ContentBlocks, {
    blocks: [{ type: "error", message: "Turn cancelled." }],
  }));
  assert.match(html, /Остановлено пользователем/);
  assert.match(html, /class="cc-block-cancelled" role="status"/);
  assert.doesNotMatch(html, /Turn cancelled|cc-block-error|role="alert"/);
});

test("cancellation styling never hides ownership, cleanup, or other real errors", () => {
  for (const message of [
    "GLM_SHELL_PROCESS_OWNERSHIP_LOST: inventory unavailable",
    "Turn cancelled. Provider cleanup failed; workspace blocked.",
    "ACP_PROCESS_OWNERSHIP_LOST",
    "The provider refused this request.",
  ]) {
    const html = renderToStaticMarkup(createElement(ContentBlocks, { blocks: [{ type: "error", message }] }));
    assert.match(html, /class="cc-block-error" role="alert"/);
    assert.doesNotMatch(html, /cc-block-cancelled|Остановлено пользователем/);
    assert.ok(html.includes(message));
  }
  const html = renderToStaticMarkup(createElement(ContentBlocks, {
    blocks: [
      { type: "error", message: "Turn cancelled." },
      { type: "error", message: "Provider cleanup failed; workspace blocked." },
    ],
  }));
  assert.match(html, /Остановлено пользователем/);
  assert.match(html, /class="cc-block-error" role="alert"/);
  assert.match(html, /Provider cleanup failed; workspace blocked\./);
});

test("errorText localizes stable API error codes without exposing implementation copy", () => {
  assert.equal(
    errorText({ code: "invalid_reasoning_effort", message: "Reasoning effort xhigh is unsupported" }),
    "Эта глубина рассуждений не поддерживается выбранной моделью.",
  );
  assert.equal(
    errorText({ code: "path_not_registered", message: "Only registered paths can be revealed" }),
    "ff может открыть только подключённый проект, рабочую среду или файл внутри них.",
  );
  assert.equal(
    errorText({ code: "queue_pending", message: "The oldest queued follow-up must run first" }),
    "Сначала будет выполнено сообщение, уже стоящее в очереди.",
  );
  assert.equal(
    errorText({ code: "workspace_busy", message: "Workspace is busy" }),
    "Рабочая папка занята другим агентом. Сообщение можно поставить в очередь.",
  );
  assert.equal(
    errorText({ code: "queued_attachment_unavailable", message: "Queued attachment disappeared" }),
    "Одно из вложений очереди больше недоступно.",
  );
  assert.equal(
    errorText({ code: "worktree_cleanup_failed", message: "duplicate cleanup failed" }),
    "Не удалось полностью убрать временный worktree. Проверьте состояние Git.",
  );
  assert.equal(
    errorText({ code: "provider_timeout", message: "Provider timed out" }),
    "Провайдер не ответил вовремя.",
  );
  assert.equal(
    errorText({ code: "invalid_environment_kind", message: "Invalid environment kind" }),
    "Выбран неизвестный тип рабочей среды.",
  );
  assert.equal(
    errorText({ code: "active_child_limit", message: "Maximum active children reached" }),
    "У команды уже запущено максимальное число дочерних агентов. Дождитесь завершения одного из них.",
  );
  assert.equal(
    errorText({ code: "direct_child_limit", message: "Maximum direct children reached" }),
    "У команды уже создано максимальное число дочерних агентов.",
  );
  assert.equal(
    errorText({ code: "worktree_not_clean", message: "Git refused deletion" }),
    "Worktree содержит незакоммиченные изменения и сохранён на диске. Сначала проверьте или зафиксируйте их.",
  );
  assert.equal(
    errorText({ code: "provider_cleanup_failed", message: "process remains" }),
    "ff не смог подтвердить завершение процесса провайдера. Новые запуски заблокированы для защиты рабочей папки.",
  );
});

test("send-now uncertainty is localized without promising delivery or safe new retries", () => {
  assert.match(errorText({ code: "send_now_in_progress", message: "private implementation detail" }), /Дождитесь/u);
  const recovery = errorText({ code: "send_now_recovery_required", message: "private implementation detail" });
  assert.match(recovery, /идентификатор сохранены/u);
  assert.match(recovery, /новая отправка заблокирована/u);
  assert.doesNotMatch(recovery, /private implementation detail/u);
});

test("errorText keeps unknown provider detail and explains network failures", () => {
  assert.equal(errorText(new Error("provider-specific failure")), "provider-specific failure");
  assert.equal(
    errorText(new TypeError("Failed to fetch")),
    "Нет связи с ядром ff. Проверьте, что локальный сервис запущен.",
  );
});

test("confirmation gate is single-flight and settles exactly once", async () => {
  const gate = createConfirmationRequestGate();
  const first = gate.begin();
  const duplicate = gate.begin();

  assert.equal(first.accepted, true);
  assert.equal(duplicate.accepted, false);
  assert.equal(await duplicate.result, false);
  assert.equal(gate.isActive(), true);
  assert.equal(gate.settle(true), true);
  assert.equal(gate.settle(true), false);
  assert.equal(await first.result, true);
  assert.equal(gate.isActive(), false);
});

test("confirmation gate cancels pending work on dispose and rejects future requests", async () => {
  const gate = createConfirmationRequestGate();
  const pending = gate.begin();

  gate.dispose();
  gate.dispose();

  assert.equal(await pending.result, false);
  assert.equal(gate.isActive(), false);
  const afterDispose = gate.begin();
  assert.equal(afterDispose.accepted, false);
  assert.equal(await afterDispose.result, false);

  gate.activate();
  const afterStrictModeReplay = gate.begin();
  assert.equal(afterStrictModeReplay.accepted, true);
  gate.settle(false);
  assert.equal(await afterStrictModeReplay.result, false);
});
