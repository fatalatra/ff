export interface AgentDeliveryCapabilities {
  /** Current FF adapters have no wired, durable same-turn steering contract. */
  sameTurnSteering: false;
  busyDelivery: "send_now";
  sendNowLabel: string;
  sendLabel: string;
  queueLabel: string;
  busyExplanation: string;
}

/** Labels describe the installed implementation, not potential vendor features. */
export function agentDeliveryCapabilities(providerId: string): AgentDeliveryCapabilities {
  return {
    sameTurnSteering: false,
    busyDelivery: "send_now",
    sendNowLabel: "Отправить сейчас",
    sendLabel: "Отправить",
    queueLabel: "В очередь",
    busyExplanation: `${providerId === "glm" ? "GLM" : providerId === "acp-grok" ? "Grok" : "Агент"} остановит текущий ответ и начнёт новый с вашим сообщением. Чтобы не прерывать работу, выберите «В очередь».`,
  };
}
