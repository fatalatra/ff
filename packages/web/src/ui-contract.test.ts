import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const app = readFileSync(new URL("./App.tsx", import.meta.url), "utf8");
const apiSource = readFileSync(new URL("./api.ts", import.meta.url), "utf8");
const appState = readFileSync(new URL("./app-state.ts", import.meta.url), "utf8");
const components = readFileSync(new URL("./components.tsx", import.meta.url), "utf8");
const selectMenu = readFileSync(new URL("./select-menu.tsx", import.meta.url), "utf8");
const workspaceNavigator = readFileSync(new URL("./workspace-navigator.tsx", import.meta.url), "utf8");
const styles = readFileSync(new URL("./styles.css", import.meta.url), "utf8");
const selectStyles = readFileSync(new URL("./select-menu.css", import.meta.url), "utf8");
const appearanceStyles = readFileSync(new URL("./appearance.css", import.meta.url), "utf8");
const conversationWorkspaceStyles = readFileSync(new URL("./conversation-workspace.css", import.meta.url), "utf8");
const workspaceNavigatorStyles = readFileSync(new URL("./workspace-navigator.css", import.meta.url), "utf8");

test("overlay layers stay above the transcript and composer", () => {
  assert.match(styles, /\.cc-workspace-header\s*\{[^}]*z-index:\s*40;/s);
  assert.match(styles, /\.cc-modal-backdrop\s*\{[^}]*z-index:\s*800;/s);
  assert.match(styles, /\.cc-palette-backdrop\s*\{[^}]*z-index:\s*850;/s);
  assert.match(styles, /\.cc-toast\s*\{[^}]*z-index:\s*1100;/s);
  assert.match(selectStyles, /\.ff-select-popover\.is-floating\s*\{[^}]*z-index:\s*1000;/s);
});

test("destructive and full-access actions use one accessible themed confirmation flow", () => {
  assert.doesNotMatch(app, /window\.(?:confirm|alert|prompt)\s*\(/);
  assert.match(components, /createPortal\([\s\S]*?<ConfirmationDialog[\s\S]*?document\.body/s);
  assert.match(components, /role="alertdialog"/);
  assert.match(components, /aria-describedby=\{ariaDescribedBy/);
  assert.match(components, /className="cc-secondary-button" autoFocus onClick=\{onCancel\}>Отмена/);
  assert.match(components, /if \(!isTopmostOverlay\(stackToken\)\) return;/);
  assert.match(styles, /\.cc-modal-backdrop\.is-confirmation\s*\{[^}]*z-index:\s*1050;/s);
  assert.equal([...app.matchAll(/requestConfirmation\(\{/g)].length, 6);
});

test("portalled listboxes clear anchored coordinates before measured placement", () => {
  assert.match(selectStyles, /\.ff-select-popover\.is-floating\s*\{[^}]*top:\s*auto;[^}]*bottom:\s*auto;/s);
  assert.match(selectMenu, /\.\.\.\(opensDown \? \{ top: rect\.bottom \+ gap \} : \{ bottom: window\.innerHeight - rect\.top \+ gap \}\)/);
});

test("portalled listboxes keep Escape and Tab inside their owning dialog", () => {
  const optionKeyboardHandler = selectMenu.slice(selectMenu.indexOf("function optionKeyDown"), selectMenu.indexOf("const groups"));
  assert.match(optionKeyboardHandler, /event\.stopPropagation\(\)/);
  assert.match(optionKeyboardHandler, /closest<HTMLElement>\('\[role="dialog"\]'\)/);
  assert.match(optionKeyboardHandler, /dialog \? focusable\[backwards \? focusable\.length - 1 : 0\]/);
  assert.match(components, /if \(event\.defaultPrevented\) return;/);
  assert.match(components, /previousFocusRef = useRef<HTMLElement \| null>\(document\.activeElement/);
  assert.match(components, /previousFocusRef\.current\?\.isConnected/);
  assert.match(selectMenu, /if \(\(disabled \|\| busy\) && open\) close\(true\);/);
  assert.match(selectMenu, /if \(trigger && !trigger\.disabled\) trigger\.focus\(\);\s*else rootRef\.current\?\.focus\(\);/s);
  assert.match(selectMenu, /role="group" aria-label=\{ariaLabel\} tabIndex=\{-1\}/);
  assert.match(selectMenu, /registerOverlay\(token\)/);
  assert.match(selectMenu, /!isTopmostOverlay\(token\) \|\| event\.key !== "Escape"/);
});

test("one overlay authority coordinates modal, dropdown, mobile surfaces, palette and shortcuts", () => {
  assert.match(app, /import \{ hasActiveOverlay, isTopmostOverlay, registerOverlay \} from "\.\/overlay-stack\.js";/);
  assert.match(app, /if \(dialog \|\| paletteOpen \|\| hasActiveOverlay\(\)\) return;/);
  const overlaySurfaces = `${app}\n${workspaceNavigator}`;
  assert.ok([...overlaySurfaces.matchAll(/registerOverlay\(token\)/g)].length >= 4);
  assert.ok([...overlaySurfaces.matchAll(/!isTopmostOverlay\(token\)/g)].length >= 4);
  assert.match(workspaceNavigator, /const unregisterOverlay = registerOverlay\(token\)/);
  assert.match(workspaceNavigator, /const restoreFocus = unregisterOverlay\(\);[\s\S]*?restoreFocus && previouslyFocused\?\.isConnected/s);
  assert.match(components, /const unregisterOverlay = registerOverlay\(stackToken\)/);
  assert.match(components, /const restoreFocus = unregisterOverlay\(\);[\s\S]*?if \(restoreFocus && previousFocusRef\.current\?\.isConnected\)/s);
});

test("successful Stop and permission REST mutations resync every status surface when Live is offline", () => {
  assert.match(app, /await api\.cancel\(threadId\);\s*markLocalThreadMutation\(threadId\);\s*await syncSuccessfulRestMutation\(threadId, true\);/s);
  assert.match(app, /await api\.permission\(threadId, request\.requestId, decision\);[\s\S]*?await syncSuccessfulRestMutation\(threadId\);/s);
  assert.match(app, /liveOnline: streamConnectionRef\.current === "online"/);
  assert.match(app, /refreshThread: \(\) => projectId \? refreshAgentStatus\(threadId, projectId\)/);
  assert.match(app, /if \(selectedThreadRef\.current === threadId\) return loadDetail\(threadId\)/);
  assert.match(app, /refreshProject: \(\) => loadProjectData\(projectId\)/);
  assert.match(app, /refreshStatus: async \(\) => \{ await refreshProviderStatus\(\); \}/);
});

test("project loading is independent of the single provider status refresh", () => {
  const shell = app.slice(app.indexOf("const loadShell ="), app.indexOf("const loadTeamContext ="));
  assert.match(shell, /void refreshProviderStatus\(\)\.catch/);
  assert.match(shell, /const nextProjectsPage = await api\.projects\(\)/);
  assert.doesNotMatch(shell, /await refreshProviderStatus|api\.status|api\.providers|setProviders|setStatus/);
  assert.equal([...app.matchAll(/setProviders\(next\.providers\)/g)].length, 1);
  assert.doesNotMatch(app, /api\.providers\(/);
  assert.match(app, /Only a confirmed deletion[\s\S]*?cause instanceof ApiError && cause\.status === 404/);
  assert.match(app, /if \(receivedServerFrame\) resyncFromRest\(\);/);
  assert.match(app, /realtimeReconnectDelay\(\+\+consecutiveFailures\)/);
  assert.doesNotMatch(app, /setRestConnection\("online"\)/, "API request ordering owns connection status, not late probe callbacks");
});

test("project deletion clears project-scoped drafts, operation intents and every thread transient", () => {
  assert.equal([...app.matchAll(/clearProjectTransientState\(projectId, threadsRef\.current\)/g)].length, 1);
  assert.match(app, /clearProjectTransientState\(event\.projectId, threadsRef\.current\)/);
  assert.match(app, /removeStoredDrafts\(safeLocalStorage, ids\)/);
  assert.match(app, /removeStoredProjectDrafts\(safeLocalStorage, projectId\)/);
  assert.match(app, /createThreadIntents\.forgetProject\(projectId\)/);
  assert.match(app, /operationIntents\.forgetProject\(projectId\)/);
  assert.match(app, /draftRevision\.current,[\s\S]*?attachmentRevision\.current,[\s\S]*?sendIntents\.current,[\s\S]*?queueIntents\.current,[\s\S]*?forkIntents\.current/s);
  assert.match(app, /updateDraftRecords\(\(current\) => omitRecordKeys\(current, ids\)\)/);
  assert.match(app, /updateAttachmentRecords\(\(current\) => omitRecordKeys\(current, ids\)\)/);
});

test("send, queue and fork use the reload-safe operation intent registry", () => {
  assert.match(app, /createBrowserOperationIntentRegistry\(\)/);
  assert.match(app, /operationIntents\.claim\(\{ kind: delivery/);
  assert.match(app, /operationIntents\.claim\(\{ kind: "queue"/);
  assert.match(app, /operationIntents\.claim\(\{ kind: "fork"/);
  assert.match(app, /clientMessageId: lease\.clientRequestId/);
  assert.match(app, /operationIntents\.markSubmitted\(intent\.lease\)/);
  assert.match(app, /function settleAcknowledgedComposer\([\s\S]*?persistStoredComposerDraft\([\s\S]*?operationIntents\.forget\(intent\.lease\)[\s\S]*?updateAttachmentRecords/s);
  assert.match(app, /Отправка заблокирована: браузер не смог надёжно сохранить точный текст и список вложений/);
  assert.match(app, /Очередь заблокирована: браузер не смог надёжно сохранить точный текст и список вложений/);
  assert.match(app, /operationIntents\.forget\(intent\.lease\)/);
});

test("editing a completed user turn uses a durable retry id and replaces stale transcript state", () => {
  assert.match(app, /operationIntents\.claim\(\{[\s\S]*?kind: "edit"[\s\S]*?messageId,[\s\S]*?expectedSequence,[\s\S]*?operationIntents\.markSubmitted/s);
  assert.match(app, /api\.editMessage\(threadId, messageId, \{[\s\S]*?expectedSequence,[\s\S]*?clientMessageId: lease\.clientRequestId/s);
  assert.match(app, /thread\.status === "running" \|\| thread\.status === "waiting_permission"/);
  assert.match(app, /Повторный запуск удалит последующие сообщения и прежний ответ\. Уже выполненные изменения файлов не отменяются\./);
  assert.match(app, /setHistoryWindow\([\s\S]*?threadEventBuffer\.current\.delete\(threadId\)[\s\S]*?messages: \[\], messagePage: undefined, liveBlocks: undefined/s);
  assert.match(app, /loadDetail\(threadId, true\)/);
  assert.match(app, /event\.type === "thread\.transcript_replaced"[\s\S]*?void loadDetail\(event\.threadId, true\)/s);
});

test("composer text and attachments share one durable reload snapshot", () => {
  assert.match(app, /loadStoredComposerDraft\(safeLocalStorage, selectedThreadId\)\.text/);
  assert.match(app, /loadStoredComposerDraft\(safeLocalStorage, selectedThreadId\)\.files/);
  assert.match(app, /window\.addEventListener\("pagehide", persistBeforePageExit\)/);
  assert.match(app, /operationIntents\.hasSubmittedIntent\(selectedThreadId\)[\s\S]*?Текст зафиксирован для безопасного повтора/s);
  assert.match(app, /operationIntents\.hasSubmittedIntent\(threadId\)[\s\S]*?Список вложений зафиксирован для безопасного повтора/s);

  const directSend = app.slice(app.indexOf("async function sendMessage"), app.indexOf("async function queueMessage"));
  assert.match(directSend, /persistStoredComposerDraft\([\s\S]*?operationIntents\.markSubmitted\(intent\.lease\)[\s\S]*?api\.send/s);
  assert.doesNotMatch(directSend.slice(directSend.indexOf("api.send"), directSend.indexOf("acknowledgeDirectSend")), /updateAttachmentRecords|setAttachments/);

  const queueSend = app.slice(app.indexOf("async function queueMessage"), app.indexOf("async function updateQueuedFollowup"));
  assert.match(queueSend, /persistStoredComposerDraft\([\s\S]*?operationIntents\.markSubmitted\(intent\.lease\)[\s\S]*?api\.enqueue/s);
});

test("definitive busy conflicts reroute only an unchanged direct send after it settles", () => {
  const directSend = app.slice(app.indexOf("async function sendMessage"), app.indexOf("async function queueMessage"));
  assert.match(directSend, /isQueueableSendConflict\(cause\)[\s\S]*?operationIntents\.forget\(intent\.lease\)[\s\S]*?sendIntents\.current\.delete\(threadId\)[\s\S]*?sameComposerSnapshot/s);
  assert.match(directSend, /finally \{\s*finishDirectSendOperation\(threadId, clientMessageId\);\s*\}[\s\S]*?if \(rerouteToQueue\) await queueMessage\(\{ reroutedSend: rerouteToQueue \}\);/s);
  const queueSend = app.slice(app.indexOf("async function queueMessage"), app.indexOf("async function acquireQueuedFollowupEditLease"));
  assert.match(queueSend, /!retryingSubmittedQueue && !reroutedSend && selectedDetail\?\.queueSnapshot\?\.complete === false/);
  assert.match(queueSend, /operationIntents\.claim\(\{ kind: "queue"[\s\S]*?operationIntents\.markSubmitted\(intent\.lease\)[\s\S]*?api\.enqueue/s);
});

test("a stale idle view never silently moves an own-thread immediate instruction to queue", () => {
  const directSend = app.slice(app.indexOf("async function sendMessage"), app.indexOf("async function queueMessage"));
  const ownConflict = directSend.match(/if \(cause instanceof ApiError && \(cause\.code === "thread_active" \|\| cause\.code === "queue_pending"\)\) \{([\s\S]*?)\n          \}/s);
  assert.ok(ownConflict);
  assert.match(ownConflict[1]!, /loadDetail\(threadId\)/);
  assert.match(ownConflict[1]!, /не добавлено в очередь/);
  assert.match(ownConflict[1]!, /return;/);
  assert.doesNotMatch(ownConflict[1]!, /rerouteToQueue\s*=|queueMessage\(/);
});

test("an ambiguous direct retry keeps its identity on every 4xx before busy rerouting", () => {
  const directSend = app.slice(app.indexOf("async function sendMessage"), app.indexOf("async function queueMessage"));
  assert.match(directSend, /const retryingSubmittedSend = retryingSubmittedNow \|\| operationIntents\.hasSubmittedIntent\(threadId, "send"\);[\s\S]*?operationIntents\.markSubmitted\(intent\.lease\)/s);
  const guardedRetry = directSend.match(
    /else if \(retryingSubmittedSend && cause instanceof ApiError && cause\.status >= 400 && cause\.status < 500\) \{([\s\S]*?)\}\s*else if \(intent\.delivery !== "send_now" && isQueueableSendConflict\(cause\)\)/s,
  );
  assert.ok(guardedRetry, "uncertain retries must intercept 4xx before definitive busy conflicts can reroute");
  assert.match(guardedRetry[1]!, /toast\(/);
  assert.doesNotMatch(guardedRetry[1]!, /operationIntents\.forget|sendIntents\.current\.delete|rerouteToQueue\s*=|queueMessage\(|api\.(?:send|enqueue)\(|acknowledgeDirectSend\(/);
  assert.match(directSend, /await \(intent\.delivery === "send_now" \? api\.sendNow : api\.send\)[\s\S]*?acknowledgeDirectSend\(threadId, clientMessageId\);\s*\} catch \(cause\)/s,
    "a positive HTTP replay still acknowledges the original identity");
});

test("an ambiguous queue retry keeps its identity on 4xx except confirmed delivery", () => {
  const queueSend = app.slice(app.indexOf("async function queueMessage"), app.indexOf("async function acquireQueuedFollowupEditLease"));
  assert.match(queueSend, /const retryingSubmittedQueue = operationIntents\.hasSubmittedIntent\(threadId, "queue"\);[\s\S]*?operationIntents\.markSubmitted\(intent\.lease\)/s);
  const guardedRetry = queueSend.match(
    /if \(cause instanceof ApiError && cause\.code === "queue_item_delivered"\) \{\s*acceptQueueSendIntent\(threadId, intent, "Сообщение уже доставлено агенту"\);\s*\} else if \(retryingSubmittedQueue && cause instanceof ApiError && cause\.status >= 400 && cause\.status < 500\) \{([\s\S]*?)\} else if \(cause instanceof ApiError && cause\.status >= 400 && cause\.status < 500\) \{\s*const forgotten = operationIntents\.forget\(intent\.lease\);/s,
  );
  assert.ok(guardedRetry, "only confirmed delivery may acknowledge before the uncertain retry guard");
  assert.match(guardedRetry[1]!, /toast\(/);
  assert.doesNotMatch(guardedRetry[1]!, /operationIntents\.forget|queueIntents\.current\.delete|rerouteToQueue\s*=|queueMessage\(|api\.(?:send|enqueue)\(|acceptQueueSendIntent\(/);
  assert.match(queueSend, /if \(queueIntents\.current\.get\(threadId\)\?\.clientMessageId === clientMessageId\) \{\s*if \(cause instanceof ApiError && cause\.code === "queue_item_delivered"\)/s,
    "even delivery acknowledgement must belong to the current queue request");
});

test("tool payloads have explicit wrap, scroll and copy affordances without widening the message grid", () => {
  assert.match(components, /aria-pressed=\{wrapped\}/);
  assert.match(components, /aria-label=\{copied \? "Код скопирован" : "Копировать код"\} aria-live="polite"/);
  assert.match(styles, /\.cc-tool-detail > div,[\s\S]*?min-width:\s*0;[\s\S]*?max-width:\s*100%;/);
  assert.match(styles, /\.cc-code-block\.is-wrapped code\s*\{[^}]*white-space:\s*pre-wrap;/s);
  assert.match(styles, /\.cc-code-block pre\s*\{[^}]*overflow:\s*auto;/s);
});

test("safety and connectivity states remain independently visible", () => {
  assert.match(app, /requests=\{permissionQueue\(selectedDetail\)\}/);
  assert.match(app, /const \[restConnection, setRestConnection\]/);
  assert.match(app, /const \[streamConnection, setStreamConnection\]/);
  assert.match(app, /subscribeApiConnection\(setRestConnection\)/);
  assert.doesNotMatch(app, /noteRestFailure/);
  assert.match(app, /permissionMode: options\.permissionMode,\s*reasoningEffort: options\.reasoningEffort,\s*prompt,/s);
  assert.doesNotMatch(app, /permissionMode: "auto",\s*\.\.\.\(options\.environmentId/s);
  assert.match(app, /Рабочую копию использует «\{threadTitle\(environmentBusyThread\)\}»/);
  assert.match(app, />Открыть агента<\/button>/);
  assert.match(app, />Новый чат в worktree<\/button>/);
  assert.match(app, /currentSocket\.onopen = \(\) => \{[\s\S]*?subscribeToThread\(currentSocket, selectedThreadRef\.current\)[\s\S]*?loadShell\(false\)[\s\S]*?loadProjectData/s);
  assert.match(app, /event\.type === "subscribed"[\s\S]*?subscribeToThread\(currentSocket, selected\)[\s\S]*?loadDetail\(selected\)[\s\S]*?loadDiff\(selected, diffScopeRef\.current\)/s);
  assert.match(app, /currentSocket\.onclose = \(\) => \{[\s\S]*?resetRealtimeTracking\(\)[\s\S]*?resyncFromRest\(\)/s);
  assert.match(app, /appendByteBoundedEvent\([\s\S]*?THREAD_EVENT_BUFFER_LIMIT,[\s\S]*?THREAD_EVENT_BUFFER_BYTES[\s\S]*?appended\.overflowed[\s\S]*?resyncThreadRef\.current\(threadId\)/s);
  assert.match(app, /function applyQueueSnapshot\([\s\S]*?if \(threadId !== selectedThreadRef\.current\) return;/s);
  assert.doesNotMatch(app, /threadEventBuffer\.current\.set\(threadId, next\.length > THREAD_EVENT_BUFFER_LIMIT \? next\.slice/);
});

test("composer queue and ambiguous retry states are explicit, coherent, and responsive", () => {
  assert.match(appState, /export function deriveComposerDispatchState/);
  assert.match(appState, /Добавить в конец · №\$\{queuePosition\}/);
  assert.match(appState, /statusChipLabel: `В очереди: \$\{pendingQueueCount\}`/);
  assert.match(appState, /input\.submittedIntent\s*\?\?/);
  assert.match(appState, /input\.threadBusy \|\| pendingQueueCount > 0 \? "send_now" : "send"/);
  assert.match(app, /const baseDispatchState = deriveComposerDispatchState\(\{/);
  assert.match(app, /const dispatchState = externalDispatchBlockedReason[\s\S]*?enabled: false[\s\S]*?: baseDispatchState;/);
  assert.match(app, /readOnly=\{dispatchState\.readOnly\}/);
  assert.match(app, /dispatchState\.showQueueStatusChip \? <span className="cc-composer-queue-chip"/);
  assert.match(app, /pendingSummary=\{dispatchState\.queueSummary\}/);
  assert.match(app, /if \(currentThread\.status === "running"[\s\S]*?pendingQueueNow\) delivery = "send_now";/s);
  assert.match(app, /if \(environmentBusyNow\) \{\s*await queueMessage\(\);/s);
  assert.match(styles, /\.cc-composer-action\.has-label\s*\{[^}]*width:\s*auto;/s);
  assert.match(styles, /@media \(max-width: 620px\)[\s\S]*?\.cc-composer-action-label\.is-compact/s);
  assert.match(appearanceStyles, /data-ff-resolved-theme="light"\] \.cc-composer-queue-chip/);
});

test("file picking and ambiguous retry freeze dispatch and thread settings coherently", () => {
  assert.match(appState, /pickingFiles: boolean;/);
  assert.match(appState, /input\.pickingFiles\s*\? "Дождитесь завершения выбора файлов"/s);
  assert.match(app, /const filePickersInFlight = useRef\(new Set<string>\(\)\)/);
  assert.match(app, /filePickersInFlight\.current\.add\(threadId\);[\s\S]*?api\.pickFiles[\s\S]*?finally \{\s*filePickersInFlight\.current\.delete\(threadId\);/s);
  assert.match(app, /async function sendMessage[\s\S]*?filePickersInFlight\.current\.has\(threadId\)[\s\S]*?Дождитесь завершения выбора файлов перед отправкой сообщения\./s);
  assert.match(app, /async function queueMessage[\s\S]*?filePickersInFlight\.current\.has\(threadId\)[\s\S]*?Дождитесь завершения выбора файлов перед добавлением сообщения в очередь\./s);
  assert.match(app, /const baseDispatchState = deriveComposerDispatchState\(\{[\s\S]*?pickingFiles,/s);
  assert.match(app, /const settingsInteractionDisabledReason = externalDispatchBlockedReason[\s\S]*?: pickingFiles[\s\S]*?: submittedIntent[\s\S]*?Настройки зафиксированы до подтверждения безопасного повтора/s);
  assert.match(app, /const settingsDisabled = [^;]*Boolean\(settingsInteractionDisabledReason\)/);
  assert.match(app, /async function reconfigureThread[\s\S]*?filePickersInFlight\.current\.has\(threadId\)[\s\S]*?operationIntents\.hasSubmittedIntent\(threadId\)[\s\S]*?api\.updateThread/s);
  assert.match(app, /disabled=\{modelDisabled\}/);
  assert.match(app, /disabled=\{settingsDisabled \|\| reasoningEfforts\.length < 2\}/);
  assert.match(app, /disabled=\{projectless \|\| settingsDisabled\}/);
});

test("late thread mutations cannot leak across a project switch", () => {
  assert.match(app, /markThreadListRevision\(updated\.projectId\);\s*if \(!receivedNewerEvent && selectedProjectRef\.current === updated\.projectId\) \{\s*updateThreads/s);
  assert.match(app, /const localMutationEpochAtStart = localThreadMutationEpoch\.current\.get\(threadId\) \?\? 0;[\s\S]*?threadSnapshotWasSuperseded\([\s\S]*?void loadDetail\(threadId\);/s);
  assert.match(app, /const results = \[await loadShell\(false\)\];[\s\S]*?const projectId = selectedProjectRef\.current;\s*const threadId = selectedThreadRef\.current;/s);
});

test("App selection persistence cannot throw through browser localStorage", () => {
  assert.match(app, /import \{[^}]*\bsafeLocalStorage\b[^}]*\} from "\.\/safe-storage\.js";/);
  assert.doesNotMatch(app, /\blocalStorage\.(?:getItem|setItem|removeItem)\(/);
  assert.match(app, /safeLocalStorage\.getItem\(PROJECT_STORAGE_KEY\)/);
  assert.match(app, /safeLocalStorage\.getItem\(THREAD_STORAGE_KEY\)/);
  assert.match(app, /safeLocalStorage\.setItem\(PROJECT_STORAGE_KEY/);
  assert.match(app, /safeLocalStorage\.setItem\(THREAD_STORAGE_KEY/);
  assert.match(app, /safeLocalStorage\.removeItem\(PROJECT_STORAGE_KEY\)/);
  assert.match(app, /safeLocalStorage\.removeItem\(THREAD_STORAGE_KEY\)/);
});

test("all UI thread creation paths use one App-lifetime idempotency registry", () => {
  assert.match(app, /const createThreadIntentsRef = useRef<ThreadCreateIntentRegistry \| null>\(null\)/);
  assert.match(app, /createThreadIntents=\{createThreadIntents\}/);
  assert.equal([...app.matchAll(/withThreadCreateClientRequestId\(input, lease\)/g)].length, 2);
  assert.equal([...app.matchAll(/settleThreadCreateFailure\(createThreadIntents, lease, cause\)/g)].length, 2);
  assert.match(app, /clientRequestId: options\.clientRequestId \?\? lease\.clientRequestId/);
});

test("pagination and the command palette preserve authoritative ordering and provider guards", () => {
  assert.match(app, /\.\.\.result\.projects\.filter\(\(project\) => !known\.has\(project\.id\)\)\]\s*\.sort\(\(left, right\) => right\.updatedAt\.localeCompare\(left\.updatedAt\) \|\| right\.id\.localeCompare\(left\.id\)\)/s);
  assert.match(app, /id: "new-team"[\s\S]*?detail: createChatDisabledReason \?\? "Руководитель и дочерние агенты"[\s\S]*?disabledReason: createChatDisabledReason/s);
});

test("draft chat creation supports an explicit folder or a projectless personal chat", () => {
  assert.doesNotMatch(app, /setDialog\("chat"\)/);
  assert.match(app, /function openWorktreeChatDialog\([\s\S]*?environmentValue: NEW_WORKTREE_ENVIRONMENT_VALUE/s);
  assert.match(app, /onCreateWorktreeChat=\{\(\) => invokeFromNavigator\(\(\) => openWorktreeChatDialog\(\)\)\}/);
  assert.match(app, /const requestedProjectId = options\.projectId;/);
  assert.match(app, /projectId: requestedProjectId,/);
  assert.match(app, /requestedProjectId && \(options\.environmentId \? \{ environmentId: options\.environmentId \} : \{ isolate: options\.isolate === true \}\)/);
  assert.match(app, /const creationScope = requestedProjectId \|\| "__projectless__";/);
  assert.match(app, /onCreateChat=\{\(environmentId\) => openNewChat\(\{[\s\S]*?projectId: selectedProject\.id,[\s\S]*?environmentValue: environmentId/s);
  assert.match(app, /title="Создать обычный чат в этом worktree"/);
  assert.match(app, /api\.pickDirectory\(\)/, "native project folder picker remains available");
});

test("bounded inputs validate Unicode code points against the API contract", () => {
  assert.match(app, /function boundedInputForValidation\(value: string, limit: number\)/);
  assert.match(app, /Array\.from\(boundedUnits\)\.slice\(0, limit \+ 1\)\.join\(""\)/);
  assert.doesNotMatch(app, /maxLength=\{API_LIMITS\./, "HTML maxLength counts UTF-16 units, not API Unicode code points");
  assert.match(app, /boundedInputForValidation\(event\.target\.value, API_LIMITS\.projectNameChars\)/);
  assert.match(app, /boundedInputForValidation\(event\.target\.value, API_LIMITS\.threadTitleChars\)/);
  assert.match(app, /boundedInputForValidation\(event\.target\.value, API_LIMITS\.messageChars\)/);
  assert.match(app, /const draftWithinLimit = draftLength <= API_LIMITS\.messageChars;/);
  assert.match(app, /const promptLength = characterCount\(prompt\);/);
  assert.match(app, /Название проекта <small>необязательно · \{nameLength\}\/\{API_LIMITS\.projectNameChars\}/);
  assert.match(app, /Цель команды"\} <small>необязательно · \{titleLength\}\/\{API_LIMITS\.threadTitleChars\}/);
});

test("list pagination preserves deep selections and exposes explicit continuation", () => {
  assert.match(app, /api\.project\(previousProjectId, \{ limit: 1 \}\)/);
  assert.match(app, /api\.thread\(requestedThreadId, \{ limit: 1 \}\)/);
  assert.match(app, /onLoadMoreProjects=\{\(\) => void loadMoreProjectsPage\(\)\}/);
  assert.match(app, /onLoadMoreThreads=\{\(\) => void loadMoreThreadsPage\(\)\}/);
  assert.match(workspaceNavigator, /const page = selected \? threadsPage : snapshot\?\.page/);
  assert.match(workspaceNavigator, /page\?\.hasMore[\s\S]*?selected \? onLoadMoreThreads\(\) : onLoadProject\?\.\(candidate\.id, true\)[\s\S]*?Ещё чаты/s);
  assert.match(workspaceNavigator, /projectsPage\?\.hasMore[\s\S]*?onClick=\{onLoadMoreProjects\}[\s\S]*?Ещё проекты/s);
});

test("sidebar and search open the explicit owning project and cancel deferred menu actions on navigation", () => {
  const chooseThread = app.slice(app.indexOf("function chooseThread("), app.indexOf("function chooseNextAttentionThread("));
  assert.match(chooseThread, /projectId && projectId !== selectedProjectRef\.current/);
  assert.match(chooseThread, /chooseProject\(projectId\)/);
  for (const entry of ["chooseProject", "chooseThread", "openNewChat"]) {
    const start = app.indexOf(`function ${entry}(`);
    assert.match(app.slice(start, start + 200), /setPendingNavigatorAction\(undefined\)/);
  }
  const action = app.slice(app.indexOf("function handleNavigatorThreadAction("), app.indexOf("function invokeFromNavigator("));
  assert.ok(action.indexOf("chooseThread(threadId, projectId)") < action.indexOf("setPendingNavigatorAction({ threadId, action })"));
  assert.match(app, /onSearchThread=\{\(thread, history\) => \{\s*if \(history\?\.source === "message"\) focusHistoryMatch\(thread, history\.messageSequence\);\s*else chooseThread\(thread\.id, thread\.projectId\);/);
});

test("background folders refresh after manual refresh, stream reconnect and authoritative resync", () => {
  for (const entry of ["const resyncFromRest =", "currentSocket.onopen =", "async function refreshCurrent()"] ) {
    const start = app.indexOf(entry);
    assert.notEqual(start, -1);
    assert.match(app.slice(start, start + 450), /setSidebarRefreshVersion\(\(version\) => version \+ 1\)/);
  }
});

test("restoring an old selected chat revalidates live revisions and selection before replacing its project snapshot", () => {
  const loadProject = app.slice(app.indexOf("const loadProjectData = useCallback"), app.indexOf("const loadMoreProjectsPage = useCallback"));
  assert.match(loadProject, /const selectedThreadAtLookup = selectedThreadRef\.current;\s*const requestedThreadId = selectedThreadAtLookup \?\? savedThreadId;/);
  const afterLookup = loadProject.slice(loadProject.indexOf("await api.thread(requestedThreadId"));
  const beforeReplace = afterLookup.slice(0, afterLookup.indexOf("replaceThreads(nextThreads)"));
  assert.match(beforeReplace, /if \(request !== projectRequest\.current \|\| selectedProjectRef\.current !== projectId\) return false;/);
  assert.match(beforeReplace, /if \(\(threadListRevision\.current\.get\(projectId\) \?\? 0\) !== revisionAtStart\s*\|\| selectedThreadRef\.current !== selectedThreadAtLookup\) \{[\s\S]*?void loadProjectData\(projectId\);\s*return true;/);
  assert.doesNotMatch(beforeReplace, /selectedThreadRef\.current\s*=(?!=)/, "a stale lookup must not reset the newer selection before retrying");
});

test("local file links never degrade into a silent click", () => {
  assert.match(app, /async function copyLocalPathFallback/);
  assert.match(app, /if \(!selectedEnvironment\) \{[\s\S]*?copyLocalPathFallback/);
  assert.match(app, /if \(offline\) \{[\s\S]*?copyLocalPathFallback/);
  assert.match(app, /navigator\.clipboard\.writeText\(location\)/);
  assert.match(app, /typeof crypto\?\.getRandomValues === "function"/);
  assert.doesNotMatch(app, /globalThis\.crypto\.randomUUID\(\)/);
});

test("inspector activity labels paginated transcript metrics as loaded values", () => {
  assert.match(app, /KeyValue label="Загружено сообщений"/);
  assert.match(app, /KeyValue label="Вызовы инструментов \(загружено\)"/);
  assert.doesNotMatch(app, /KeyValue label="Сообщения" value=\{String\(detail\?\.messages\.length/);
});

test("mobile navigation and command palette expose complete keyboard semantics", () => {
  assert.match(workspaceNavigator, /if \(event\.key === "Escape"\)[\s\S]*?onCloseRef\.current\(\)/s);
  assert.match(workspaceNavigator, /MOBILE_NAVIGATOR_QUERY[\s\S]*?media\.addEventListener\("change", sync\)/s);
  assert.match(workspaceNavigator, /ref=\{navigatorRef\}[\s\S]*?role=\{mobileModalOpen \? "dialog" : undefined\}[\s\S]*?aria-modal=\{mobileModalOpen \? true : undefined\}[\s\S]*?inert=\{mobile && !open \? true : undefined\}/s);
  assert.match(workspaceNavigator, /event\.key !== "Tab"[\s\S]*?visibleFocusableElements\(navigator\)[\s\S]*?last\.focus\(\)/s);
  assert.match(app, /role="combobox" aria-label="Поиск команд и чатов" aria-autocomplete="list"/);
  assert.match(app, /id="ff-command-results" role="listbox"/);
  assert.match(app, /role="option" aria-selected=\{index === activeIndex\}/);
  assert.match(app, /createChatDisabledReason=\{quickChatUnavailable\}/);
  assert.match(app, /function choose\(action: \(\) => void\): void \{\s*triggerRef\.current\?\.focus\(\);\s*setOpen\(false\);/s);
  assert.match(app, /function invokeFromNavigator\(action: \(\) => void\): void \{[\s\S]*?querySelector<HTMLButtonElement>\("\.cc-nav-trigger"\)\?\.focus\(\);[\s\S]*?setNavigatorOpen\(false\);\s*action\(\);/s);
  assert.match(app, /const invoke = \(action: \(\) => void\): void => \{\s*if \(previousFocusRef\.current\?\.isConnected\) previousFocusRef\.current\.focus\(\);\s*onClose\(\);\s*action\(\);/s);
  assert.match(app, /className="cc-inspector" role=\{modalInspector \? "dialog" : undefined\} aria-modal=\{modalInspector \|\| undefined\}/s);
  assert.match(app, /if \(event\.key === "Escape"\)[\s\S]*?closeRef\.current\(\);[\s\S]*?if \(event\.key !== "Tab" \|\| !inspectorRef\.current\) return;/s);
});

test("the mobile composer keeps model, effort and permission state visible", () => {
  const narrowRule = conversationWorkspaceStyles.slice(conversationWorkspaceStyles.lastIndexOf("@container composer-dock (max-width: 360px)"));
  assert.match(narrowRule, /grid-template-columns:\s*44px minmax\(0, 1fr\) 52px 60px;/);
  assert.match(narrowRule, /\.cc-composer-select\.is-effort \.ff-select-compact-value,[\s\S]*?\.cc-composer-select\.is-permission \.ff-select-compact-value\s*\{\s*display:\s*block;/s);
  assert.match(conversationWorkspaceStyles, /@container composer-dock \(max-width: 720px\)[\s\S]*?grid-template-columns:\s*44px minmax\(120px, 1fr\)/s);
  assert.match(selectMenu, /compactLabel \? <span className="ff-select-compact-value" aria-hidden="true">\{compactLabel\}<\/span>/);
  assert.match(selectStyles, /\.ff-select-compact-value\s*\{[^}]*display:\s*none;/s);
  assert.match(app, /compactLabel=\{reasoningEffortCompactLabel\(selectedReasoningEffort, thread\.providerId\)\}/);
  assert.match(app, /compactLabel=\{permissionModeCompactLabel\(thread\.permissionMode\)\}/);
  assert.match(app, /ariaLabel=\{`Выбранная модель:/);
});

test("Russian provider health copy includes the current GLM credential detail", () => {
  assert.match(app, /Credential found from OpenCode Z\.AI Coding Plan; API access has not been probed yet/);
  assert.match(app, /Данные входа найдены в OpenCode Z\.AI Coding Plan; доступ к API ещё не проверен/);
});

test("long transcripts render a bounded tail with an explicit older-history control", () => {
  assert.match(app, /visibleTranscriptMessages\(detail\.messages, visibleMessageCount\)/);
  assert.match(app, /className="cc-load-older"/);
  assert.match(app, /api\.thread\(threadId, \{ before, limit: TRANSCRIPT_PAGE_SIZE \}\)/);
  assert.match(app, /element\.scrollTop \+= element\.scrollHeight - previousHeight/);
});

test("history-search results open an exact bounded transcript window instead of skipping the middle", () => {
  assert.match(app, /function focusHistoryMatch\(thread: Thread, sequence\?: number\): void/);
  assert.match(app, /api\.thread\(thread\.id, \{ before: sequence \+ 1, limit: TRANSCRIPT_PAGE_SIZE \}\)/);
  assert.match(app, /setHistoryWindow\(\{ threadId: thread\.id, detail: page, sequence \}\)/);
  assert.match(app, /Показан фрагмент истории около найденного сообщения\./);
  assert.match(app, /Вернуться к последним/);
  assert.match(app, /id=\{`ff-message-\$\{message\.id\}`\}/);
  assert.match(app, /element\.scrollIntoView\(\{ block: "center", behavior: "smooth" \}\)/);
});

test("bounded server diffs remain explicit in the inspector", () => {
  assert.match(app, /setDiffTruncated\(next\.truncated\)/);
  assert.match(app, /serverTruncated \? <div className="cc-diff-limit"><AlertTriangle size=\{13\} \/>Git diff сокращён сервером до безопасного размера\. Хвост изменений не показан\.<\/div>/);
  assert.match(app, /const previewTruncated = rawDiff\.length > DIFF_PARSE_LIMIT;/);
  assert.match(app, /selected\.lines\.length \? <pre>/, "new-file patches render their actual content");
  assert.doesNotMatch(app, /selected\.untracked \? <div className="cc-untracked-note">Новый файл\. Его содержимое ещё не входит/);
});

test("Git scope changes reload only the diff without resetting detail or reconnecting Live", () => {
  const loadDiffSource = app.slice(
    app.indexOf("const loadDiff = useCallback"),
    app.indexOf("useEffect(() => { void loadShell", app.indexOf("const loadDiff = useCallback")),
  );
  assert.match(loadDiffSource, /requestedScope: ThreadDiffScope/);
  assert.match(loadDiffSource, /api\.diff\(threadId, requestedScope\)/);
  assert.match(loadDiffSource, /\}, \[\]\);/);

  const threadEffectStart = app.indexOf("useEffect(() => {\n    detailRequest.current++;");
  const threadEffect = app.slice(threadEffectStart, app.indexOf("\n\n  useEffect", threadEffectStart));
  assert.doesNotMatch(threadEffect, /diffRequest|setRawDiff|loadDiff/);
  assert.match(app, /useEffect\(\(\) => \{\s*diffRequest\.current\+\+;[\s\S]*?void loadDiff\(selectedThreadId, diffScope\);\s*\}, \[diffScope, loadDiff, selectedThreadId\]\);/s);

  const liveEffectStart = app.indexOf("useEffect(() => {\n    let disposed = false;\n    let socket: WebSocket");
  const liveEffect = app.slice(liveEffectStart, app.indexOf("\n\n  eventHandlerRef.current", liveEffectStart));
  assert.match(liveEffect, /loadDiff\(selectedThreadRef\.current, diffScopeRef\.current\)/);
  assert.match(liveEffect, /\}, \[loadDetail, loadDiff, loadProjectData, loadShell\]\);/);
});

test("legacy queue previews cannot overwrite durable full text and remain deletable", () => {
  assert.match(app, /if \(item\.wireTruncated \|\| selectedDetail\?\.queueSnapshot\?\.complete === false\) \{[\s\S]*?Полный текст этой записи не загружен\./s);
  assert.match(app, /async function begin\(item: QueuedTurn, recoveredValue\?: string\): Promise<void> \{\s*if \(item\.wireTruncated \|\| partialReason/);
  assert.match(app, /async function retry\(item: QueuedTurn\): Promise<void> \{\s*if \(item\.wireTruncated \|\| partialReason/);
  assert.match(app, /onClick=\{\(\) => void remove\(item\)\} disabled=\{Boolean\(mutating\[item\.id\]\) \|\| Boolean\(blockedReason\) \|\| editorBusy \|\| Boolean\(foreignLeaseBlockedReason\(item\.id\)\)\}/);
  assert.match(app, /className="cc-followup-wire-note" role="note"/);
  assert.match(app, /Показано \$\{items\.length\} из \$\{snapshot\.total\}/);
  assert.match(app, /const totalCount = snapshot\?\.total \?\? items\.length;/);
  assert.match(app, /aria-label=\{`Следующие сообщения: \$\{totalCount\}`\} hidden=\{totalCount === 0 && !recovery\}/);
  assert.match(app, /<b>\{totalCount\}<\/b>/);
  assert.match(app, /mutation\.kind === "delete"\s*\? false\s*:/, "realtime disappearance cannot impersonate a successful CAS delete");
  assert.match(app, /const snapshot = await api\.deleteQueuedTurn\(threadId, item\.id, \{ expectedVersion: item\.version \}\)/);
  assert.match(app, /snapshot\.queue,[\s\S]*?total: snapshot\.total, complete: snapshot\.complete/s);
  assert.match(styles, /\.cc-followup-item\.is-wire-truncated:not\(\.is-failed\)\s*\{[^}]*border-color:\s*var\(--cc-amber-line\);/s);
  assert.match(styles, /\.cc-followup-item \.cc-followup-wire-note\s*\{[^}]*color:\s*var\(--cc-amber-text,/s);
});

test("a historical search fragment never presents the current live run as adjacent history", () => {
  assert.match(app, /!historyWindow && detail\.liveBlocks\?\.length \? \(/);
  assert.match(app, /: !historyWindow && thread\.status === "running" \?/);
  assert.match(app, /Показан фрагмент истории около найденного сообщения[\s\S]*?Вернуться к последним/s);
});

test("queued-turn deletion requires confirmation and revalidates the reviewed revision", () => {
  const deletion = app.slice(
    app.indexOf("async function deleteQueuedFollowup"),
    app.indexOf("async function pickAttachments"),
  );
  const confirmation = deletion.indexOf("await requestConfirmation");
  const durableDelete = deletion.indexOf("await api.deleteQueuedTurn");
  assert.ok(confirmation >= 0 && durableDelete > confirmation, "confirmation must precede the durable DELETE");
  assert.match(deletion, /title: "Удалить сообщение из очереди\?"/);
  assert.match(deletion, /if \(!confirmed\) return true;/);
  assert.match(deletion, /currentItem\.version !== item\.version/);
  assert.match(deletion, /api\.deleteQueuedTurn\(threadId, item\.id, \{ expectedVersion: item\.version \}\)/);
});

test("queued-turn editor owns a renewable lease and preserves conflict recovery", () => {
  const queueUi = app.slice(app.indexOf("function QueuedTurns"), app.indexOf("function ComposerDock"));
  const begin = queueUi.slice(queueUi.indexOf("async function begin"), queueUi.indexOf("async function submit"));
  assert.match(apiSource, /acquireQueuedTurnEditLease:[\s\S]*?request<QueuedTurnEditLeaseResponse>\("POST",[\s\S]*?\/edit-lease`, input, 5_000\)/);
  assert.match(apiSource, /releaseQueuedTurnEditLease:[\s\S]*?request<QueuedTurn>\("DELETE",[\s\S]*?\/edit-lease`, input, 5_000\)/);
  assert.ok(begin.indexOf("await acquireLeaseRef.current") < begin.indexOf("installLease({"), "the editor opens only after the lease is acquired");
  assert.match(queueUi, /window\.setInterval\(\(\) => void renewLease\(\), QUEUE_EDIT_LEASE_RENEW_MS\)/);
  assert.match(queueUi, /current\.expectedVersion, current\.leaseId/);
  assert.match(queueUi, /const renewInFlight = useRef<\{ leaseId: string; settled: Promise<void> \}/);
  assert.match(queueUi, /renewInFlight\.current = \{ leaseId: current\.leaseId, settled \};\s*await settled;/s);
  assert.match(queueUi, /function releaseLease\(lease: QueueEditorLease\)[\s\S]*?renewInFlight\.current\?\.leaseId === lease\.leaseId[\s\S]*?releaseQueuedTurnEditLeaseAfterRenewal\([\s\S]*?releaseLeaseRef\.current/s);
  assert.match(queueUi, /useEffect\(\(\) => \{\s*mounted\.current = true;\s*return \(\) => \{[\s\S]*?activeLeaseRef\.current = undefined;[\s\S]*?if \(lease\) releaseLease\(lease\);[\s\S]*?\};\s*\}, \[\]\);/s);
  assert.match(queueUi, /function closeEditor[\s\S]*?installLease\(undefined\);[\s\S]*?if \(shouldRelease && lease\) releaseLease\(lease\);/s);
  assert.match(app, /expectedVersion: editorLease\?\.expectedVersion \?\? item\.version,[\s\S]*?editLeaseId: editorLease\.leaseId/s);
  assert.match(app, /cause instanceof ApiError && cause\.status === 409[\s\S]*?outcome: "conflict"/s);
  assert.match(queueUi, /setRecovery\(\{ itemId: lease\.itemId, text: valueRef\.current, message \}\)/);
  assert.match(queueUi, /className="cc-followup-recovery" role="alert"[\s\S]*?<textarea readOnly/s);
  assert.match(queueUi, /closeEditor\(item\.id, true\)/);
  assert.match(styles, /\.cc-followup-recovery\s*\{[^}]*grid-template-columns:/s);
  assert.match(styles, /@media \(max-width: 620px\)[\s\S]*?\.cc-followup-recovery-actions/s);
  assert.match(appearanceStyles, /data-ff-resolved-theme="light"\] \.cc-followup-recovery textarea/);
  assert.match(components, /queue_edit_lease_conflict:/);
  assert.match(components, /queue_edit_lease_expired:/);
  assert.match(components, /queue_version_conflict:/);
});

test("foreign queue edit leases disable conflicting controls and wake at expiry", () => {
  const queueUi = app.slice(app.indexOf("function QueuedTurns"), app.indexOf("function ComposerDock"));
  assert.match(appState, /export function foreignQueuedTurnEditLeaseExpiry/);
  assert.match(appState, /item\.id === ownedItemId[\s\S]*?expiry > nowMs/s);
  assert.match(appState, /export function nextForeignQueuedTurnEditLeaseExpiry/);
  assert.match(queueUi, /const locallyOwnedItemId = activeLease\?\.itemId \?\? startingId;/);
  assert.match(queueUi, /window\.setTimeout\([\s\S]*?nextForeignLeaseExpiry - Date\.now\(\) \+ 25[\s\S]*?window\.clearTimeout\(timer\)/s);
  assert.match(queueUi, /\}, \[nextForeignLeaseExpiry\]\);/);
  assert.match(queueUi, /className="cc-followup-edit-lock"[\s\S]*?<LockKeyhole[\s\S]*?Редактируется в другом окне/s);
  assert.equal((queueUi.match(/disabled=\{[^}]*Boolean\(foreignLeaseBlockedReason\(item\.id\)\)[^}]*\}/g) ?? []).length, 3);
  assert.equal((queueUi.match(/title=\{[^}]*foreignLeaseBlockedReason\(item\.id\)[^}]*\}/g) ?? []).length, 3);
  assert.match(styles, /\.cc-followup-item\.is-edit-locked\s*\{[^}]*border-color:\s*var\(--cc-amber-line\);/s);
  assert.match(styles, /\.cc-followup-item \.cc-followup-edit-lock\s*\{[^}]*display:\s*inline-flex;[^}]*white-space:\s*normal;/s);
  assert.match(appearanceStyles, /data-ff-resolved-theme="light"\] \.cc-followup-item\.is-edit-locked/);
});

test("short and narrow layouts preserve status, actions and complete titles", () => {
  assert.match(styles, /@media \(max-height: 700px\)[\s\S]*?\.cc-action-dock\s*\{[^}]*max-height:[^}]*overflow-y:\s*auto;/s);
  assert.match(styles, /\.cc-thread-actions-menu\s*\{[^}]*max-height:[^}]*overflow-y:\s*auto;/s);
  assert.match(styles, /\.cc-tool-state\s*\{\s*display:\s*inline-flex;/s);
  assert.match(workspaceNavigator, /<strong title=\{threadTitle\(thread\)\}>\{threadTitle\(thread\)\}<\/strong>/);
  assert.match(workspaceNavigatorStyles, /\.ff-nav-thread-copy strong\s*\{[^}]*text-overflow:\s*ellipsis;[^}]*white-space:\s*nowrap;/s);
  // Idle roles use quiet theme tokens; identity remains in the icon and label,
  // while attention/running states retain their separate semantic marks.
  assert.match(workspaceNavigatorStyles, /\.ff-nav-thread-icon\.is-chief\s*\{[^}]*color:\s*var\(--cc-text-muted\);/s);
  assert.match(workspaceNavigatorStyles, /\.ff-nav-thread-icon\.is-child\s*\{[^}]*color:\s*var\(--cc-text-faint\);/s);
  assert.match(styles, /\.cc-role-pill\.is-chief svg\s*\{[^}]*color:\s*var\(--cc-accent-text, var\(--cc-accent\)\);/s);
  assert.match(styles, /\.cc-role-pill\.is-child svg\s*\{[^}]*color:\s*var\(--cc-blue-text, var\(--cc-blue\)\);/s);
  assert.match(styles, /\.cc-permission-actions button\s*\{[^}]*min-height:\s*44px;/s);
  assert.match(app, /ariaLabel=\{`Глубина рассуждений: \$\{reasoningEffortLabel/);
  assert.match(app, /ariaLabel=\{`Режим доступа: \$\{permissionModeLabel/);
  assert.match(workspaceNavigatorStyles, /\.ff-nav-expanded\s*\{[^}]*min-height:\s*0;[^}]*flex:\s*1;/s);
  assert.match(workspaceNavigatorStyles, /\.ff-nav-scroll\s*\{[^}]*min-height:\s*0;[^}]*flex:\s*1;[^}]*overflow-y:\s*auto;/s);
  assert.match(workspaceNavigatorStyles, /@media \(max-width: 899px\)[\s\S]*?grid-template-columns:\s*minmax\(0, 1fr\);[\s\S]*?height:\s*100dvh;/s);
  assert.match(workspaceNavigatorStyles, /@media \(pointer: coarse\)[\s\S]*?\.ff-nav-thread-actions-trigger[\s\S]*?width:\s*44px;[\s\S]*?height:\s*44px;[\s\S]*?opacity:\s*1;/s);
  assert.match(styles, /\.cc-header-delegate:hover:not\(:disabled\)\s*\{[^}]*color:\s*var\(--cc-accent-text/s);
  assert.match(styles, /\.cc-inline-error button\s*\{[^}]*color:\s*var\(--cc-red-text/s);
});
