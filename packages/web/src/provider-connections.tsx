import { Check, CircleAlert, KeyRound, LoaderCircle, ShieldCheck, TerminalSquare } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import type { FormEvent, ReactNode } from "react";
import type { ProviderConnectionInfo } from "@ff/shared";
import { ApiError, api } from "./api.js";

export interface ProviderConnectionsProps {
  offline: boolean;
  /** Called after a successful credential write so every picker gets the fresh health state. */
  onChanged: () => Promise<void>;
  /** The server is the source of truth: this list never contains a credential value. */
  connections: ProviderConnectionInfo[];
}

function connectionByProvider(connections: ProviderConnectionInfo[], providerId: string): ProviderConnectionInfo | undefined {
  return connections.find((connection) => connection.providerId === providerId);
}

export function providerConnectionErrorText(cause: unknown): string {
  if (cause instanceof ApiError) {
    if (cause.code === "provider_busy") return "GLM сейчас работает в чате. Дождитесь завершения или остановите задачу, затем повторите.";
    if (cause.code === "provider_reconfiguring") return "Настройки GLM уже меняются в другом окне. Дождитесь завершения операции.";
    if (cause.code === "provider_connection_failed") return "Не удалось подтвердить доступ GLM. Проверьте ключ или лимит Coding Plan.";
    if (cause.code === "invalid_provider_key") return "Ключ GLM не принят. Проверьте его и повторите попытку.";
    if (cause.code === "provider_auth_unsupported") return "Этот способ авторизации GLM не поддерживается текущей установкой FF.";
    if (cause.code === "provider_settings_unavailable" || cause.code === "credential_store_unavailable") return "Системное хранилище ключей недоступно. Разрешите доступ к системному хранилищу и повторите попытку.";
    if (cause.code === "loopback_required" || cause.code === "local_connection_required") return "Ключ можно подключать только из локально открытого приложения FF.";
    if (cause.code === "invalid_provider_connection") return "Этот способ подключения пока не поддерживается.";
    if (cause.code === "invalid_api_key") return "Введите ключ GLM Coding Plan.";
  }
  return "Не удалось проверить подключение. Повторите попытку.";
}

export function providerConnectionStatus(connection: ProviderConnectionInfo | undefined, providerId: "glm" | "acp-grok" = "glm"): { label: string; detail: string; tone: "ok" | "muted" | "warning" } {
  const missing = providerId === "glm"
    ? "Подключите ключ Coding Plan, чтобы получить модели GLM."
    : "В этой версии FF проверьте вход через установленный Grok CLI.";
  if (!connection) return { label: "Не подключено", detail: missing, tone: "muted" };
  const verified = connection.connected && connection.health?.ok && connection.health.readiness === "verified";
  if (verified) return { label: "Подключено", detail: connection.credentialSource ?? "Подключение подтверждено.", tone: "ok" };
  if (connection.connected) return { label: "Нужно проверить", detail: connection.health?.detail ?? "Подключение сохранено, но модели пока недоступны.", tone: "warning" };
  return { label: "Не подключено", detail: connection.health?.detail ?? missing, tone: "muted" };
}

/**
 * Provider setup deliberately owns the sensitive input only for the duration of
 * this mounted dialog. It never uses browser storage and clears it after a
 * successful write or when the dialog unmounts.
 */
export function ProviderConnections({ offline, connections, onChanged }: ProviderConnectionsProps): ReactNode {
  const inputId = useId();
  const [apiKey, setApiKey] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [notice, setNotice] = useState<string>();
  const inputRef = useRef<HTMLInputElement>(null);
  const glm = connectionByProvider(connections, "glm");
  const grok = connectionByProvider(connections, "acp-grok");
  const glmStatus = providerConnectionStatus(glm, "glm");
  const grokStatus = providerConnectionStatus(grok, "acp-grok");

  useEffect(() => () => {
    // Clearing the DOM value is intentional: modal state can otherwise remain
    // visible in retained browser history during a fast navigation.
    if (inputRef.current) inputRef.current.value = "";
  }, []);

  async function connectGlm(event: FormEvent): Promise<void> {
    event.preventDefault();
    const credential = apiKey.trim();
    if (!credential || submitting || offline) return;
    setSubmitting(true);
    setNotice(undefined);
    let saved = false;
    try {
      await api.saveProviderConnection({ providerId: "glm", apiKey: credential });
      // Never retain the secret in React state after it crosses the local API boundary.
      setApiKey("");
      saved = true;
      await onChanged();
      setNotice("GLM подключён. Доступные модели обновлены.");
    } catch (cause) {
      setNotice(saved
        ? "Ключ GLM сохранён. Не удалось обновить список моделей; откройте настройки снова."
        : providerConnectionErrorText(cause));
    } finally {
      setSubmitting(false);
    }
  }

  return <section className="ff-provider-connections" aria-label="Способы подключения">

    <article className="ff-provider-connection-card" data-provider="glm">
      <div className="ff-provider-connection-heading">
        <span className="ff-provider-connection-icon" aria-hidden="true"><KeyRound size={16} /></span>
        <div><strong>GLM Coding Plan</strong><small>Ключ подписки / API-ключ Z.ai</small></div>
        <span className={`ff-provider-connection-status is-${glmStatus.tone}`}>{glmStatus.tone === "ok" ? <Check size={13} /> : <CircleAlert size={13} />}{glmStatus.label}</span>
      </div>
      <p className="ff-provider-connection-detail">{glmStatus.detail}</p>
      <form className="ff-provider-key-form" onSubmit={(event) => void connectGlm(event)}>
        <label htmlFor={inputId}>Ключ GLM Coding Plan</label>
        <div>
          <input ref={inputRef} id={inputId} value={apiKey} onChange={(event) => setApiKey(event.target.value)} type="password" autoComplete="off" spellCheck={false} placeholder="Вставьте ключ" disabled={offline || submitting} />
          <button className="cc-primary-button" type="submit" disabled={offline || submitting || !apiKey.trim()}>{submitting ? <LoaderCircle className="cc-spin" size={14} /> : <ShieldCheck size={14} />}{submitting ? "Проверяем…" : "Проверить и подключить"}</button>
        </div>
        <small><CircleAlert size={13} />Проверка выполняет реальный запрос к GLM и может расходовать лимит тарифа.</small>
      </form>
    </article>

    <article className="ff-provider-connection-card is-readonly" data-provider="acp-grok">
      <div className="ff-provider-connection-heading">
        <span className="ff-provider-connection-icon" aria-hidden="true"><TerminalSquare size={16} /></span>
        <div><strong>Grok Build</strong><small>Официальная авторизация через Grok CLI</small></div>
        <span className={`ff-provider-connection-status is-${grokStatus.tone}`}>{grokStatus.tone === "ok" ? <Check size={13} /> : <CircleAlert size={13} />}{grokStatus.label}</span>
      </div>
      <p className="ff-provider-connection-detail">{grokStatus.detail}</p>
      <p className="ff-provider-readonly-note"><TerminalSquare size={14} />В этой версии FF Grok Build использует уже выполненный вход официального Grok CLI. Поле для произвольного токена здесь намеренно не показывается.</p>
    </article>
    {notice ? <p className="ff-provider-connection-notice" role="status">{notice}</p> : null}
  </section>;
}
