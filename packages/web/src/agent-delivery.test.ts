import assert from "node:assert/strict";
import test from "node:test";
import { api, ApiError } from "./api.js";
import { AgentReplyRejectedError, sendAgentReply } from "./agent-delivery.js";
import { agentDeliveryCapabilities } from "./agent-delivery-capabilities.js";
import type { QueuedTurn, SendMessageResponse } from "@ff/shared";

function sentAcknowledgement(started: boolean): SendMessageResponse {
  return {
    started,
    message: {
      id: "message-1", threadId: "child", clientMessageId: "fixed-id", role: "user",
      blocks: [{ type: "text", text: "exact text" }], createdAt: "2026-09-04T15:00:00.000Z",
    },
  };
}

function queuedAcknowledgement(status: QueuedTurn["status"] = "pending"): QueuedTurn {
  return {
    id: "queue-1", threadId: "child", clientMessageId: "fixed-id", version: 1,
    text: "exact text", status, createdAt: "2026-09-04T15:00:00.000Z", updatedAt: "2026-09-04T15:00:00.000Z",
  };
}

test("first busy rejection suggests explicit queue without changing endpoint", async (context) => {
  const send = context.mock.method(api, "send", async () => {
    throw new ApiError("busy", 409, "workspace_busy");
  });
  const enqueue = context.mock.method(api, "enqueue", async () => { throw new Error("must not enqueue"); });
  await assert.rejects(sendAgentReply("child", "exact text", "send", "fixed-id", false), (error: unknown) => {
    assert.ok(error instanceof AgentReplyRejectedError);
    assert.equal(error.definitive, true);
    assert.equal(error.queueSuggested, true);
    return true;
  });
  assert.deepEqual(send.mock.calls[0]?.arguments, ["child", "exact text", undefined, "fixed-id"]);
  assert.equal(enqueue.mock.callCount(), 0);
});

test("retry 4xx stays ambiguous and preserves the endpoint and exact payload", async (context) => {
  const cause = new ApiError("busy", 409, "thread_active");
  const send = context.mock.method(api, "send", async () => { throw cause; });
  const enqueue = context.mock.method(api, "enqueue", async () => { throw new Error("must not enqueue"); });
  await assert.rejects(sendAgentReply("child", "  exact text  ", "send", "fixed-id", true), (error) => {
    assert.equal(error, cause);
    assert.equal(error instanceof AgentReplyRejectedError, false);
    return true;
  });
  assert.deepEqual(send.mock.calls[0]?.arguments, ["child", "  exact text  ", undefined, "fixed-id"]);
  assert.equal(enqueue.mock.callCount(), 0);
});

test("idle-to-running race leaves child draft for explicit send-now, not silent queue or interruption", async (context) => {
  context.mock.method(api, "send", async () => { throw new ApiError("running", 409, "thread_active"); });
  const enqueue = context.mock.method(api, "enqueue", async () => { throw new Error("must not enqueue"); });
  const sendNow = context.mock.method(api, "sendNow", async () => { throw new Error("must not interrupt implicitly"); });
  await assert.rejects(sendAgentReply("child", "text", "send", "fixed-id", false), (cause: unknown) => {
    assert.ok(cause instanceof AgentReplyRejectedError);
    assert.match(cause.message, /Отправить сейчас/u);
    return true;
  });
  assert.equal(enqueue.mock.callCount(), 0);
  assert.equal(sendNow.mock.callCount(), 0);
});

test("delivered queue replay is acknowledged without issuing a direct send", async (context) => {
  const enqueue = context.mock.method(api, "enqueue", async () => {
    throw new ApiError("already delivered", 409, "queue_item_delivered");
  });
  const send = context.mock.method(api, "send", async () => { throw new Error("must not send"); });
  assert.deepEqual(await sendAgentReply("child", "exact text", "queue", "fixed-id", true), { delivery: "queued" });
  assert.deepEqual(enqueue.mock.calls[0]?.arguments, ["child", "exact text", undefined, "fixed-id"]);
  assert.equal(send.mock.callCount(), 0);
});

test("queue fingerprint rejection is not mistaken for a delivered acknowledgement", async (context) => {
  const cause = new ApiError("different payload", 409, "client_message_id_conflict");
  context.mock.method(api, "enqueue", async () => { throw cause; });
  await assert.rejects(sendAgentReply("child", "text", "queue", "fixed-id", true), (error) => error === cause);
});

test("transport and server failures never unlock an ambiguous intent", async (context) => {
  const cause = new ApiError("unavailable", 503, "provider_unavailable");
  context.mock.method(api, "send", async () => { throw cause; });
  await assert.rejects(sendAgentReply("child", "text", "send", "fixed-id", false), (error) => {
    assert.equal(error, cause);
    assert.equal(error instanceof AgentReplyRejectedError, false);
    return true;
  });
});

test("current adapters never advertise unwired same-turn steering", () => {
  for (const providerId of ["glm", "acp-grok", "other"]) {
    const capability = agentDeliveryCapabilities(providerId);
    assert.equal(capability.sameTurnSteering, false);
    assert.equal(capability.busyDelivery, "send_now");
    assert.equal(capability.queueLabel, "В очередь");
    assert.ok(capability.busyExplanation);
  }
});

test("send-now uses one atomic endpoint and never performs client cancellation or queue fallback", async (context) => {
  const sendNow = context.mock.method(api, "sendNow", async () => sentAcknowledgement(true));
  const send = context.mock.method(api, "send", async () => { throw new Error("must not switch endpoint"); });
  const enqueue = context.mock.method(api, "enqueue", async () => { throw new Error("must not enqueue"); });
  assert.deepEqual(await sendAgentReply("child", "exact text", "send_now", "fixed-id", false), { delivery: "sent" });
  assert.deepEqual(sendNow.mock.calls[0]?.arguments, ["child", "exact text", undefined, "fixed-id"]);
  assert.equal(send.mock.callCount(), 0);
  assert.equal(enqueue.mock.callCount(), 0);
});

test("uncertain send-now replay keeps its ID and cannot interrupt through a different endpoint", async (context) => {
  const cause = new ApiError("needs recovery", 503, "send_now_recovery_required");
  const sendNow = context.mock.method(api, "sendNow", async () => { throw cause; });
  const send = context.mock.method(api, "send", async () => { throw new Error("must not switch endpoint"); });
  const enqueue = context.mock.method(api, "enqueue", async () => { throw new Error("must not enqueue"); });
  await assert.rejects(sendAgentReply("child", "  exact text  ", "send_now", "fixed-id", true), (error) => error === cause);
  assert.deepEqual(sendNow.mock.calls[0]?.arguments, ["child", "  exact text  ", undefined, "fixed-id"]);
  assert.equal(send.mock.callCount(), 0);
  assert.equal(enqueue.mock.callCount(), 0);
});

test("accepted direct replay acknowledges the original turn without enqueueing", async (context) => {
  const send = context.mock.method(api, "send", async () => sentAcknowledgement(false));
  const enqueue = context.mock.method(api, "enqueue", async () => { throw new Error("must not enqueue"); });
  assert.deepEqual(await sendAgentReply("child", "exact text", "send", "fixed-id", true), { delivery: "sent" });
  assert.deepEqual(send.mock.calls[0]?.arguments, ["child", "exact text", undefined, "fixed-id"]);
  assert.equal(enqueue.mock.callCount(), 0);
});

test("first direct acceptance stays sent even when the caller uses padded text", async (context) => {
  const send = context.mock.method(api, "send", async () => sentAcknowledgement(true));
  assert.deepEqual(await sendAgentReply("child", "  exact text\n", "send", "fixed-id", false), { delivery: "sent" });
  assert.deepEqual(send.mock.calls[0]?.arguments, ["child", "  exact text\n", undefined, "fixed-id"]);
});

test("existing queued admission is acknowledged with exactly the original request", async (context) => {
  const enqueue = context.mock.method(api, "enqueue", async () => queuedAcknowledgement());
  const send = context.mock.method(api, "send", async () => { throw new Error("must not send"); });
  assert.deepEqual(await sendAgentReply("child", "  exact text\n", "queue", "fixed-id", true), { delivery: "queued" });
  assert.deepEqual(enqueue.mock.calls[0]?.arguments, ["child", "  exact text\n", undefined, "fixed-id"]);
  assert.equal(send.mock.callCount(), 0);
});

test("a queued item's later failure does not undo the positive admission receipt", async (context) => {
  context.mock.method(api, "enqueue", async () => queuedAcknowledgement("failed"));
  assert.deepEqual(await sendAgentReply("child", "exact text", "queue", "fixed-id", true), { delivery: "queued" });
});

test("first 4xx rejections preserve diagnostic codes without inventing queue eligibility", async (context) => {
  const send = context.mock.method(api, "send");
  for (const [status, code] of [[400, "bad_request"], [403, "permission_denied"], [404, "not_found"], [409, "thread_archived"], [429, "rate_limited"]] as const) {
    const cause = new ApiError("rejected", status, code);
    send.mock.mockImplementation(async () => { throw cause; });
    await assert.rejects(sendAgentReply("child", "text", "send", "fixed-id", false), (error: unknown) => {
      assert.ok(error instanceof AgentReplyRejectedError);
      assert.equal(error.status, status);
      assert.equal(error.code, code);
      assert.equal(error.queueSuggested, false);
      assert.equal(error.cause, cause);
      return true;
    });
  }
});

test("all retry 4xx retain uncertainty for both endpoints, including lost/deleted targets", async (context) => {
  const send = context.mock.method(api, "send");
  const enqueue = context.mock.method(api, "enqueue");
  for (const delivery of ["send", "queue"] as const) {
    for (const [status, code] of [[400, "bad_request"], [404, "not_found"], [409, "thread_archived"], [409, "idempotency_key_reused"], [409, "idempotency_recovery_unverifiable"], [429, "rate_limited"]] as const) {
      const cause = new ApiError("rejected", status, code);
      const endpoint = delivery === "send" ? send : enqueue;
      endpoint.mock.mockImplementation(async () => { throw cause; });
      await assert.rejects(sendAgentReply("child", "text", delivery, "fixed-id", true), (error) => error === cause);
    }
  }
});

test("first queue 4xx is a rejection, not a reason to switch to direct send", async (context) => {
  context.mock.method(api, "enqueue", async () => { throw new ApiError("archived", 409, "thread_archived"); });
  const send = context.mock.method(api, "send", async () => { throw new Error("must not send"); });
  await assert.rejects(sendAgentReply("child", "text", "queue", "fixed-id", false), (error: unknown) => {
    assert.ok(error instanceof AgentReplyRejectedError);
    assert.equal(error.queueSuggested, false);
    return true;
  });
  assert.equal(send.mock.callCount(), 0);
});

test("delivered acknowledgement requires both the queue endpoint and exact API error shape", async (context) => {
  const send = context.mock.method(api, "send");
  const enqueue = context.mock.method(api, "enqueue");
  for (const [delivery, cause] of [
    ["send", new ApiError("delivered", 409, "queue_item_delivered")],
    ["queue", new ApiError("delivered", 500, "queue_item_delivered")],
    ["queue", new Error("queue_item_delivered")],
  ] as const) {
    const endpoint = delivery === "send" ? send : enqueue;
    endpoint.mock.mockImplementation(async () => { throw cause; });
    await assert.rejects(sendAgentReply("child", "text", delivery, "fixed-id", true), (error) => error === cause);
  }
});

test("timeouts, network failures and server errors stay ambiguous on first attempt and retry", async (context) => {
  const send = context.mock.method(api, "send");
  const enqueue = context.mock.method(api, "enqueue");
  for (const delivery of ["send", "queue"] as const) {
    for (const retry of [false, true]) {
      for (const cause of [new DOMException("timeout", "TimeoutError"), new TypeError("Failed to fetch"), new ApiError("failed", 500, "internal_error")]) {
        const endpoint = delivery === "send" ? send : enqueue;
        endpoint.mock.mockImplementation(async () => { throw cause; });
        await assert.rejects(sendAgentReply("child", "text", delivery, "fixed-id", retry), (error) => error === cause);
      }
    }
  }
});
