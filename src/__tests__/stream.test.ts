import type {
  Api,
  AssistantMessage,
  AssistantMessageEvent,
  AssistantMessageEventStream,
  Model,
  ToolCall,
  TranscriptContext,
} from "@earendil-works/pi-ai";
import { normalizeContext } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as debugLog from "../debug-log.js";
import { resetQoderEndpointElection } from "../endpoints.js";
import { streamQoder } from "../stream.js";
import { resetQoderQuotaCache } from "../usage.js";

// A quota endpoint response that reports credits remaining (not exhausted).
const QUOTA_OK_JSON = JSON.stringify({
  isQuotaExceeded: false,
  userQuota: { total: 100, used: 10, remaining: 90, percentage: 0.1, unit: "credits" },
  orgResourcePackage: { total: 100, used: 0, remaining: 100, percentage: 0, unit: "credits" },
});

function jsonResponse(body: string): Response {
  return new Response(body, { status: 200, headers: { "content-type": "application/json" } });
}

/** Endpoint-election probe URL (GET /algo/api/v1/ping). */
function isProbeUrl(url: string): boolean {
  return url.includes("/algo/api/v1/ping");
}

/** Identity, quota and endpoint probes are not chat requests. */
function isNonChatUrl(url: string): boolean {
  return url.includes("/userinfo") || url.includes("/quota/usage") || isProbeUrl(url);
}

/** Build a single SSE `data:` line carrying a Qoder envelope. */
function sseEnvelope(body: object, statusCodeValue = 200, statusCode = "OK"): string {
  return (
    "data:" +
    JSON.stringify({
      headers: { "Content-Type": ["application/json"] },
      body: JSON.stringify(body),
      statusCodeValue,
      statusCode,
    }) +
    "\n\n"
  );
}

const DONE_SSE =
  "data:" +
  JSON.stringify({
    headers: { "Content-Type": ["application/json"] },
    body: "[DONE]",
    statusCodeValue: 200,
    statusCode: "OK",
  }) +
  "\n\n";

function chunk(delta: object, extra: object = {}): object {
  return {
    choices: [{ delta, index: 0 }],
    created: 1,
    id: "test-id",
    model: "auto",
    object: "chat.completion.chunk",
    ...extra,
  };
}

function finishChunk(finish_reason: string, extra: object = {}): object {
  return {
    choices: [{ finish_reason, index: 0 }],
    created: 1,
    id: "test-id",
    model: "auto",
    object: "chat.completion.chunk",
    usage: { completion_tokens: 1, prompt_tokens: 1, total_tokens: 2 },
    ...extra,
  };
}

const SUCCESS_SSE =
  sseEnvelope(chunk({ role: "assistant" })) +
  sseEnvelope(chunk({ reasoning_content: "The user wants OK.", role: "assistant" })) +
  sseEnvelope(chunk({ content: "OK", role: "assistant" })) +
  sseEnvelope(finishChunk("stop")) +
  DONE_SSE;

const BLOCKED_SSE = sseEnvelope(
  { code: "provider_error", message: "Session blocked", request_id: "r", type: "provider_error" },
  406,
  "Not Acceptable",
);

// A 10605 "model queued" payload, wrapped in the nested upstream envelope.
const QUEUED_SSE = sseEnvelope(
  {
    code: "403",
    message: JSON.stringify({
      code: "10605",
      message: JSON.stringify({
        isQueued: true,
        modelKey: "ultimate",
        queueCount: 1033,
        queueType: "slow",
        retryAfterSeconds: 0,
        serviceAvailable: true,
        waitTime: 0,
      }),
    }),
  },
  403,
  "Forbidden",
);

function mockFetch(body: string): typeof fetch {
  const response = new Response(body, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
  return vi.fn(async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    // resolveQoderIdentity calls /userinfo first (when auth.json is missing);
    // return a valid identity so the chat request proceeds.
    if (url.includes("/userinfo")) {
      return jsonResponse(JSON.stringify({ id: "user-test", email: "t@qoder.com", name: "T" }));
    }
    if (url.includes("/quota/usage")) {
      return jsonResponse(QUOTA_OK_JSON);
    }
    if (isProbeUrl(url)) {
      return jsonResponse("pong");
    }
    return response;
  }) as unknown as typeof fetch;
}

/** Return a chat response whose body emits the supplied SSE data but never closes. */
function openEndedFetch(body: string, onCancel: () => void): typeof fetch {
  return vi.fn(async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.includes("/userinfo")) {
      return jsonResponse(JSON.stringify({ id: "user-test", email: "t@qoder.com", name: "T" }));
    }
    if (url.includes("/quota/usage")) {
      return jsonResponse(QUOTA_OK_JSON);
    }
    if (isProbeUrl(url)) {
      return jsonResponse("pong");
    }
    const responseBody = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(body));
      },
      cancel() {
        onCancel();
      },
    });
    return new Response(responseBody, { status: 200, headers: { "content-type": "text/event-stream" } });
  }) as unknown as typeof fetch;
}

/** Return a chat response whose body repeatedly yields empty chunks. */
function zeroProgressFetch(onCancel: () => void): typeof fetch {
  return vi.fn(async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.includes("/userinfo")) {
      return jsonResponse(JSON.stringify({ id: "user-test", email: "t@qoder.com", name: "T" }));
    }
    if (url.includes("/quota/usage")) {
      return jsonResponse(QUOTA_OK_JSON);
    }
    if (isProbeUrl(url)) {
      return jsonResponse("pong");
    }
    const responseBody = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array());
      },
      cancel() {
        onCancel();
      },
    });
    return new Response(responseBody, { status: 200, headers: { "content-type": "text/event-stream" } });
  }) as unknown as typeof fetch;
}

/** Return a fresh Response per call, so each chat attempt gets its own body. */
function sequenceFetch(bodies: string[]): typeof fetch {
  let call = 0;
  return vi.fn(async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.includes("/userinfo")) {
      return jsonResponse(JSON.stringify({ id: "user-test", email: "t@qoder.com", name: "T" }));
    }
    if (url.includes("/quota/usage")) {
      return jsonResponse(QUOTA_OK_JSON);
    }
    if (isProbeUrl(url)) {
      return jsonResponse("pong");
    }
    const body = bodies[Math.min(call, bodies.length - 1)];
    call += 1;
    return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
  }) as unknown as typeof fetch;
}

function chatFetchCalls(fetchMock: ReturnType<typeof vi.fn>): number {
  return fetchMock.mock.calls.filter((c) => !isNonChatUrl(String(c[0]))).length;
}

function makeModel(): Model<Api> {
  return { id: "ultimate", api: "qoder-api" as Api, provider: "qoder", contextWindow: 1000000 } as Model<Api>;
}

function makeContext(): TranscriptContext {
  return normalizeContext({
    systemPrompt: "test",
    messages: [{ role: "user", content: "hi", timestamp: Date.now() }],
    tools: [],
  });
}

function makeContextWithTools(): TranscriptContext {
  return normalizeContext({
    systemPrompt: "test",
    messages: [{ role: "user", content: "hi", timestamp: Date.now() }],
    tools: [
      {
        name: "bash",
        description: "Run a shell command",
        parameters: {
          type: "object",
          properties: { command: { type: "string" } },
          required: ["command"],
        } as never,
      },
    ],
  });
}

function decodeQoderBody(encoded: string): string {
  const custom = "_doRTgHZBKcGVjlvpC,@aFSx#DPuNJme&i*MzLOEn)sUrthbf%Y^w.(kIQyXqWA!";
  const standard = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  const decoded = new Array<string>(encoded.length);
  const segmentLength = Math.floor(encoded.length / 3);
  for (let i = 0; i < encoded.length; i++) {
    const sourceIndex =
      i < segmentLength
        ? encoded.length - segmentLength + i
        : i < encoded.length - segmentLength
          ? i
          : i - (encoded.length - segmentLength);
    const char = encoded[i];
    const alphabetIndex = custom.indexOf(char);
    decoded[sourceIndex] = char === "$" ? "=" : alphabetIndex >= 0 ? standard[alphabetIndex] : char;
  }
  return Buffer.from(decoded.join(""), "base64").toString("utf8");
}

async function consume(stream: AssistantMessageEventStream): Promise<AssistantMessageEvent[]> {
  const events: AssistantMessageEvent[] = [];
  for await (const ev of stream) {
    events.push(ev);
    if (ev.type === "done" || ev.type === "error") break;
  }
  return events;
}

describe("streamQoder", () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = originalFetch;
    delete process.env.QODER_QUEUE_RETRY_MAX;
    delete process.env.QODER_IDLE_TIMEOUT_MS;
    delete process.env.QODER_FIRST_PAYLOAD_TIMEOUT_MS;
    delete process.env.QODER_STREAM_TIMEOUT_MS;
    delete process.env.QODER_HTTP_TIMEOUT_MS;
    resetQoderQuotaCache();
    resetQoderEndpointElection();
    vi.restoreAllMocks();
  });

  it("parses a successful SSE stream into text + stop", async () => {
    globalThis.fetch = mockFetch(SUCCESS_SSE);
    const stream = streamQoder(makeModel(), makeContext(), { apiKey: "fake" });
    const events = await consume(stream);

    const done = events.find((e) => e.type === "done");
    expect(done, "expected a done event").toBeDefined();
    const msg = (done as { message: AssistantMessage }).message;
    expect(msg.stopReason).toBe("stop");
    const text = msg.content.find((c) => c.type === "text");
    expect(text && "text" in text ? text.text : "").toBe("OK");
  });

  it("fits oversized image history and preserves it across queue and malformed retries", async () => {
    const context = normalizeContext({
      systemPrompt: "test",
      tools: [{ name: "read", description: "Read", parameters: { type: "object", properties: {} } as never }],
      messages: [
        { role: "user", content: "inspect", timestamp: 1 },
        {
          role: "assistant",
          api: "qoder-api" as Api,
          provider: "qoder",
          model: "ultimate",
          stopReason: "toolUse",
          timestamp: 2,
          usage: {} as AssistantMessage["usage"],
          content: [{ type: "toolCall", id: "read-image", name: "read", arguments: {} }],
        },
        {
          role: "toolResult",
          toolCallId: "read-image",
          toolName: "read",
          timestamp: 3,
          isError: false,
          content: [
            { type: "text", text: "Screenshot paths preserved" },
            { type: "image", data: "a".repeat(17 * 1024 * 1024), mimeType: "image/png" },
            { type: "image", data: "latest-image", mimeType: "image/png" },
          ],
        },
      ],
    });
    const originalImage = "a".repeat(17 * 1024 * 1024);
    const malformed = sseEnvelope(finishChunk("tool_calls")) + DONE_SSE;
    const fetchMock = sequenceFetch([QUEUED_SSE, malformed, SUCCESS_SSE]);
    globalThis.fetch = fetchMock;
    process.env.QODER_QUEUE_RETRY_MAX = "1";

    const events = await consume(streamQoder(makeModel(), context, { apiKey: "fake" }));
    const done = events.find((event) => event.type === "done") as { message: AssistantMessage } | undefined;
    expect(done).toBeDefined();
    const notices = done?.message.content.filter(
      (block) => block.type === "text" && block.text.includes("本次请求已省略"),
    );
    expect(notices).toHaveLength(1);
    expect(notices?.[0]).toMatchObject({ text: expect.stringContaining("1 张") });

    const calls = (fetchMock as unknown as ReturnType<typeof vi.fn>).mock.calls.filter((call) => {
      return !isNonChatUrl(String(call[0]));
    });
    expect(calls).toHaveLength(3);
    for (const call of calls) {
      const decoded = decodeQoderBody(Buffer.from(call[1].body).toString("utf8"));
      expect(Buffer.byteLength(decoded)).toBeLessThanOrEqual(16 * 1024 * 1024);
      const body = JSON.parse(decoded);
      expect(body.messages.some((m: { tool_call_id?: string }) => m.tool_call_id === "read-image")).toBe(true);
      expect(decoded).toContain("Screenshot paths preserved");
      expect(decoded).toContain("data:image/png;base64,latest-image");
      expect(decoded).toContain("Earlier image omitted");
      expect(decoded).not.toContain("本次请求已省略");
    }
    const toolResult = context.messages.find((message) => message.role === "toolResult");
    expect(toolResult?.content.find((block) => block.type === "image")).toMatchObject({ data: originalImage });
    expect(events.filter((event) => event.type === "text_end").length).toBeGreaterThan(0);
  });

  it("reports /compact advice without sending an oversized text-only chat request", async () => {
    const context = normalizeContext({
      systemPrompt: "test",
      tools: [],
      messages: [{ role: "user", content: "x".repeat(17 * 1024 * 1024), timestamp: 1 }],
    });
    const fetchMock = mockFetch(SUCCESS_SSE);
    globalThis.fetch = fetchMock;
    const events = await consume(streamQoder(makeModel(), context, { apiKey: "fake" }));
    const error = events.find((event) => event.type === "error") as { error: AssistantMessage } | undefined;
    expect(error?.error.errorMessage).toContain("/compact");
    expect(chatFetchCalls(fetchMock as unknown as ReturnType<typeof vi.fn>)).toBe(0);
  });

  it("retries an unparseable DSML tool call once without streaming the malformed fragment", async () => {
    const malformedDsml = "</｜｜DSML｜｜ parameter>\n</｜｜DSML｜｜ invoke>\n</｜｜DSML｜｜ calls>";
    const malformedResponse =
      sseEnvelope(chunk({ content: `Let me check the logs.\n${malformedDsml}`, role: "assistant" })) +
      sseEnvelope(finishChunk("tool_calls")) +
      DONE_SSE;
    const validToolResponse =
      sseEnvelope(
        chunk({
          tool_calls: [
            { index: 0, id: "call-retry", function: { name: "bash", arguments: '{"command":"Get-ChildItem"}' } },
          ],
        }),
      ) +
      sseEnvelope(finishChunk("tool_calls")) +
      DONE_SSE;
    const fetchMock = sequenceFetch([malformedResponse, validToolResponse]);
    const fetchMockCalls = fetchMock as unknown as ReturnType<typeof vi.fn>;
    globalThis.fetch = fetchMock;

    const events = await consume(streamQoder(makeModel(), makeContextWithTools(), { apiKey: "fake" }));

    const done = events.find((event) => event.type === "done") as { message: AssistantMessage } | undefined;
    expect(done).toBeDefined();
    expect(done?.message.stopReason).toBe("toolUse");
    expect(done?.message.usage.totalTokens).toBe(4);
    expect(done?.message.content.some((block) => block.type === "toolCall")).toBe(true);
    const visibleText = done?.message.content
      .filter((block): block is Extract<typeof block, { type: "text" }> => block.type === "text")
      .map((block) => block.text)
      .join("");
    expect(visibleText).toContain("Let me check the logs.");
    expect(visibleText).not.toContain("<invoke>");

    const chatCalls = fetchMockCalls.mock.calls.filter((call) => {
      const url = String(call[0]);
      return !isNonChatUrl(url);
    });
    expect(chatCalls).toHaveLength(2);
    const secondBody = Buffer.from(chatCalls[1][1]?.body as Buffer).toString("utf8");
    const retryRequest = JSON.parse(decodeQoderBody(secondBody));
    expect(retryRequest.is_retry).toBe(true);
    expect(retryRequest.messages.at(-2)).toEqual({
      role: "assistant",
      content: "Let me check the logs.\n</parameter>\n</invoke>\n</calls>",
    });
    expect(retryRequest.messages.at(-1)).toEqual({
      role: "user",
      content: "Your tool call was malformed and could not be parsed. Please retry.",
    });
  });

  it("does not retry a malformed tool call more than once", async () => {
    const malformedResponse =
      sseEnvelope(
        chunk({
          content: "</｜｜DSML｜｜ parameter>\n</｜｜DSML｜｜ invoke>\n</｜｜DSML｜｜ calls>",
          role: "assistant",
        }),
      ) +
      sseEnvelope(finishChunk("tool_calls")) +
      DONE_SSE;
    const fetchMock = sequenceFetch([malformedResponse, malformedResponse]);
    const fetchMockCalls = fetchMock as unknown as ReturnType<typeof vi.fn>;
    globalThis.fetch = fetchMock;

    const events = await consume(streamQoder(makeModel(), makeContextWithTools(), { apiKey: "fake" }));

    const error = events.find((event) => event.type === "error") as { error: AssistantMessage } | undefined;
    expect(error?.error.errorMessage).toContain("after one retry");
    const chatCalls = fetchMockCalls.mock.calls.filter((call) => {
      const url = String(call[0]);
      return !isNonChatUrl(url);
    });
    expect(chatCalls).toHaveLength(2);
  });

  it.each([
    ["nested Qoder envelope", DONE_SSE],
    ["raw SSE marker", "data: [DONE]\n\n"],
  ])("finishes at the %s DONE marker without waiting for transport EOF", async (_label, doneMarker) => {
    let cancelled = false;
    const sse =
      sseEnvelope(chunk({ content: "OK", role: "assistant" })) + sseEnvelope(finishChunk("stop")) + doneMarker;
    globalThis.fetch = openEndedFetch(sse, () => {
      cancelled = true;
    });

    const stream = streamQoder(makeModel(), makeContext(), { apiKey: "fake" });
    const events = await Promise.race([
      consume(stream),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("stream waited for transport EOF")), 250)),
    ]);

    expect(
      events.find((event) => event.type === "done"),
      "expected a done event at the protocol marker",
    ).toBeDefined();
    expect(cancelled, "the still-open response body should be cancelled").toBe(true);
  });

  it("rejects a transport EOF that arrives before a terminal response event", async () => {
    globalThis.fetch = mockFetch(sseEnvelope(chunk({ content: "partial", role: "assistant" })));
    const stream = streamQoder(makeModel(), makeContext(), { apiKey: "fake" });
    const events = await consume(stream);

    const err = events.find((event) => event.type === "error");
    expect(err, "expected an error event for a truncated stream").toBeDefined();
    expect((err as { error: AssistantMessage }).error.errorMessage).toContain("ended before a terminal response event");
    expect(events.find((event) => event.type === "done")).toBeUndefined();
  });

  it("rejects malformed SSE JSON instead of treating it as a successful response", async () => {
    globalThis.fetch = mockFetch("data:{not-json}\n\n");
    const stream = streamQoder(makeModel(), makeContext(), { apiKey: "fake" });
    const events = await consume(stream);

    const err = events.find((event) => event.type === "error");
    expect(err, "expected an error event for malformed SSE").toBeDefined();
    expect((err as { error: AssistantMessage }).error.errorMessage).toContain("malformed SSE JSON");
  });

  it("replaces an empty tool-arguments placeholder instead of concatenating onto it", async () => {
    // Qoder sometimes opens the call with `{}` and then streams the real JSON.
    // Appending produced `{}{...}`, which failed to parse and burned a retry.
    const placeholderThenReal =
      sseEnvelope(
        chunk({
          tool_calls: [{ index: 0, id: "call-placeholder", function: { name: "bash", arguments: "{}" } }],
        }),
      ) +
      sseEnvelope(
        chunk({
          tool_calls: [{ index: 0, function: { arguments: '{"command":"Get-ChildItem"}' } }],
        }),
      ) +
      sseEnvelope(finishChunk("tool_calls")) +
      DONE_SSE;
    globalThis.fetch = mockFetch(placeholderThenReal);

    const events = await consume(streamQoder(makeModel(), makeContext(), { apiKey: "fake" }));

    const done = events.find((event) => event.type === "done") as { message: AssistantMessage } | undefined;
    expect(done).toBeDefined();
    const toolCall = done?.message.content.find((block) => block.type === "toolCall");
    expect(toolCall).toMatchObject({ name: "bash", arguments: { command: "Get-ChildItem" } });
  });

  it("rejects malformed tool arguments instead of executing an empty object", async () => {
    const malformedTool =
      sseEnvelope(
        chunk({
          tool_calls: [{ index: 0, id: "call-1", function: { name: "bash", arguments: '{"command":' } }],
        }),
      ) + sseEnvelope(finishChunk("tool_calls"));
    globalThis.fetch = mockFetch(malformedTool);
    const stream = streamQoder(makeModel(), makeContext(), { apiKey: "fake" });
    const events = await consume(stream);

    const err = events.find((event) => event.type === "error");
    expect(err, "expected an error event for malformed tool arguments").toBeDefined();
    expect((err as { error: AssistantMessage }).error.errorMessage).toContain("unparseable tool call");
    expect(events.some((event) => event.type === "toolcall_start" || event.type === "toolcall_end")).toBe(false);
    expect(events.find((event) => event.type === "done")).toBeUndefined();
  });

  it.each([
    '{"command":',
    "null",
    "[]",
    "42",
  ])("corrects invalid native arguments %s once without executing the abandoned batch", async (argumentsText) => {
    const first =
      sseEnvelope(chunk({ reasoning_content: "Need to inspect the log.", content: "Checking." })) +
      sseEnvelope(
        chunk({
          tool_calls: [
            { index: 0, id: "bad", function: { name: "bash", arguments: argumentsText } },
            { index: 1, id: "sibling", function: { name: "bash", arguments: '{"command":"ls"}' } },
          ],
        }),
      ) +
      sseEnvelope(finishChunk("tool_calls")) +
      DONE_SSE;
    const second =
      sseEnvelope(
        chunk({
          tool_calls: [{ index: 0, id: "corrected", function: { name: "bash", arguments: '{"command":"pwd"}' } }],
        }),
      ) +
      sseEnvelope(finishChunk("tool_calls")) +
      DONE_SSE;
    const fetchMock = sequenceFetch([first, second]) as unknown as ReturnType<typeof vi.fn>;
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const events = await consume(streamQoder(makeModel(), makeContextWithTools(), { apiKey: "fake" }));
    const done = events.find((event) => event.type === "done") as { message: AssistantMessage };
    expect(done).toBeDefined();
    expect(done.message.content.filter((block) => block.type === "toolCall")).toEqual([
      { type: "toolCall", id: "corrected", name: "bash", arguments: { command: "pwd" } },
    ]);
    expect(events.filter((event) => event.type === "toolcall_start")).toHaveLength(1);
    expect(done.message.usage.totalTokens).toBe(4);
    const calls = fetchMock.mock.calls.filter((call) => !isNonChatUrl(String(call[0])));
    expect(calls).toHaveLength(2);
    const request = JSON.parse(decodeQoderBody(Buffer.from(calls[1][1].body).toString("utf8")));
    const assistant = request.messages.find((message: { tool_calls?: unknown[] }) => message.tool_calls?.length === 2);
    expect(assistant).toMatchObject({ content: "Checking.", reasoning_content: "Need to inspect the log." });
    expect(assistant.content).not.toContain("<thinking>");
    const feedback = request.messages.filter((message: { role: string }) => message.role === "tool");
    expect(feedback.map((message: { tool_call_id: string }) => message.tool_call_id)).toEqual(["bad", "sibling"]);
    expect(feedback[0].content).toContain("not a valid JSON object");
    expect(feedback[1].content).toContain("another call");
  });

  it("keeps native and DSML calls separate in a valid mixed response", async () => {
    const sse =
      sseEnvelope(
        chunk({
          content: '<invoke name="read"><parameter name="path">README.md</parameter></invoke>',
          tool_calls: [{ index: 0, id: "native", function: { name: "bash", arguments: '{"command":"ls"}' } }],
        }),
      ) +
      sseEnvelope(finishChunk("tool_calls")) +
      DONE_SSE;
    globalThis.fetch = mockFetch(sse);
    const events = await consume(streamQoder(makeModel(), makeContextWithTools(), { apiKey: "fake" }));
    const done = events.find((event) => event.type === "done") as { message: AssistantMessage };
    const calls = done.message.content.filter((block) => block.type === "toolCall");
    expect(calls).toHaveLength(2);
    expect(calls.map((call) => call.name)).toEqual(["read", "bash"]);
    expect(calls[1].id).toBe("native");
    expect(events.filter((event) => event.type === "toolcall_end")).toHaveLength(2);
  });

  it("provides paired feedback for DSML siblings when a native call is malformed", async () => {
    const first =
      sseEnvelope(
        chunk({
          content: '<invoke name="read"><parameter name="path">README.md</parameter></invoke>',
          tool_calls: [{ index: 0, id: "bad", function: { name: "bash", arguments: '{"command":' } }],
        }),
      ) +
      sseEnvelope(finishChunk("tool_calls")) +
      DONE_SSE;
    const fetchMock = sequenceFetch([first, SUCCESS_SSE]) as unknown as ReturnType<typeof vi.fn>;
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    const events = await consume(streamQoder(makeModel(), makeContextWithTools(), { apiKey: "fake" }));
    expect(events.some((event) => event.type === "done")).toBe(true);
    expect(events.some((event) => event.type === "toolcall_start")).toBe(false);
    const requests = fetchMock.mock.calls.filter((call) => !isNonChatUrl(String(call[0])));
    const request = JSON.parse(decodeQoderBody(Buffer.from(requests[1][1].body).toString("utf8")));
    const assistant = request.messages.find((message: { tool_calls?: unknown[] }) => message.tool_calls?.length === 2);
    const results = request.messages.filter((message: { role: string }) => message.role === "tool");
    expect(assistant.tool_calls.map((call: { id: string }) => call.id)).toEqual(
      results.map((message: { tool_call_id: string }) => message.tool_call_id),
    );
  });

  it("honors cancellation on the corrective retry without exposing bad tools", async () => {
    const invalid =
      sseEnvelope(
        chunk({ tool_calls: [{ index: 0, id: "bad", function: { name: "bash", arguments: '{"command":' } }] }),
      ) +
      sseEnvelope(finishChunk("tool_calls")) +
      DONE_SSE;
    const controller = new AbortController();
    const baseFetch = sequenceFetch([invalid]);
    let chats = 0;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (!isNonChatUrl(String(input))) {
        chats++;
        if (chats === 2) {
          controller.abort();
          throw new Error("aborted");
        }
      }
      return baseFetch(input, init);
    }) as unknown as typeof fetch;
    const events = await consume(
      streamQoder(makeModel(), makeContextWithTools(), { apiKey: "fake", signal: controller.signal }),
    );
    const error = events.find((event) => event.type === "error") as { error: AssistantMessage };
    expect(error.error.stopReason).toBe("aborted");
    expect(error.error.usage.totalTokens).toBe(2);
    expect(chats).toBe(2);
    expect(events.some((event) => event.type === "toolcall_start")).toBe(false);
  });

  it("limits native malformed-argument retries to one", async () => {
    const invalid =
      sseEnvelope(
        chunk({ tool_calls: [{ index: 0, id: "bad", function: { name: "bash", arguments: '{"command":' } }] }),
      ) +
      sseEnvelope(finishChunk("tool_calls")) +
      DONE_SSE;
    const fetchMock = sequenceFetch([invalid, invalid]) as unknown as ReturnType<typeof vi.fn>;
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    const events = await consume(streamQoder(makeModel(), makeContextWithTools(), { apiKey: "fake" }));
    const error = events.find((event) => event.type === "error") as { error: AssistantMessage };
    expect(error.error.errorMessage).toContain("after one retry");
    expect(error.error.usage.totalTokens).toBe(4);
    expect(events.some((event) => event.type === "toolcall_start")).toBe(false);
    expect(chatFetchCalls(fetchMock)).toBe(2);
  });

  it("retries malformed reasoning DSML even when upstream finishes with stop", async () => {
    const first =
      sseEnvelope(
        chunk({
          reasoning_content: "Need a tool.\n</｜｜DSML｜｜ parameter>\n</｜｜DSML｜｜ invoke>\n</｜｜DSML｜｜ calls>",
        }),
      ) +
      sseEnvelope(finishChunk("stop")) +
      DONE_SSE;
    const fetchMock = sequenceFetch([first, SUCCESS_SSE]) as unknown as ReturnType<typeof vi.fn>;
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    const events = await consume(streamQoder(makeModel(), makeContextWithTools(), { apiKey: "fake" }));
    const done = events.find((event) => event.type === "done") as { message: AssistantMessage };
    expect(done).toBeDefined();
    expect(chatFetchCalls(fetchMock)).toBe(2);
    expect(JSON.stringify(done.message.content)).not.toMatch(/DSML|<\/invoke>|<\/parameter>/);
  });

  it("does not execute or retry a complete invoke draft in reasoning", async () => {
    const draft = '<invoke name="bash">\n<parameter name="command">ls</parameter>\n</invoke>';
    const first =
      sseEnvelope(chunk({ reasoning_content: draft.slice(0, 40) })) +
      sseEnvelope(chunk({ reasoning_content: draft.slice(40) })) +
      sseEnvelope(chunk({ content: "Answer." })) +
      sseEnvelope(finishChunk("stop")) +
      DONE_SSE;
    const fetchMock = sequenceFetch([first]) as unknown as ReturnType<typeof vi.fn>;
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    const events = await consume(streamQoder(makeModel(), makeContextWithTools(), { apiKey: "fake" }));
    const done = events.find((event) => event.type === "done") as { message: AssistantMessage };
    expect(done.message.content.some((block) => block.type === "toolCall")).toBe(false);
    expect(chatFetchCalls(fetchMock)).toBe(1);
  });

  it.each([false, "off", undefined])("parses inline thinking even with reasoning=%s", async (reasoning) => {
    const sse =
      sseEnvelope(chunk({ reasoning_content: "<thi" })) +
      sseEnvelope(chunk({ reasoning_content: "nk>native</think>" })) +
      sseEnvelope(chunk({ content: "<think>first</think>before<thinking>second</thinking>after" })) +
      sseEnvelope(finishChunk("stop")) +
      DONE_SSE;
    globalThis.fetch = mockFetch(sse);
    const options = { apiKey: "fake", reasoning } as unknown as Parameters<typeof streamQoder>[2];
    const events = await consume(streamQoder(makeModel(), makeContext(), options));
    const done = events.find((event) => event.type === "done") as { message: AssistantMessage };
    const thought = done.message.content.filter((block) => block.type === "thinking").map((block) => block.thinking);
    const text = done.message.content
      .filter((block) => block.type === "text")
      .map((block) => block.text)
      .join("");
    expect(thought).toEqual(["native", "first", "second"]);
    expect(text).toBe("beforeafter");
    for (const event of events) {
      if ("contentIndex" in event) {
        expect(done.message.content[event.contentIndex].type).toBe(
          event.type.startsWith("thinking") ? "thinking" : "text",
        );
      }
    }
  });

  it("preserves summary tags rather than silently discarding the response", async () => {
    const text = "<analysis>analysis</analysis><summary>summary</summary>";
    globalThis.fetch = mockFetch(sseEnvelope(chunk({ content: text })) + sseEnvelope(finishChunk("stop")) + DONE_SSE);
    const events = await consume(streamQoder(makeModel(), makeContext(), { apiKey: "fake" }));
    const done = events.find((event) => event.type === "done") as { message: AssistantMessage };
    expect(done.message.content).toEqual([{ type: "text", text }]);
  });

  it("logs summary diagnostics without recording private prompt contents", async () => {
    vi.spyOn(debugLog, "isQoderDebugEnabled").mockReturnValue(true);
    const logged = vi.spyOn(debugLog, "logDebug").mockImplementation(() => {});
    const text = "<analysis>private-response</analysis><summary>summary</summary>";
    globalThis.fetch = mockFetch(sseEnvelope(chunk({ content: text })) + sseEnvelope(finishChunk("stop")) + DONE_SSE);
    const context = normalizeContext({
      systemPrompt: "Create a detailed summary. token=private-system-token",
      messages: [{ role: "user", content: "Bearer private-user-token", timestamp: 1 }],
    });
    const events = await consume(streamQoder(makeModel(), context, { apiKey: "fake" }));
    expect(events.some((event) => event.type === "done")).toBe(true);
    const request = logged.mock.calls.find(([level]) => level === "request-snapshot");
    const response = logged.mock.calls.find(([level]) => level === "summary-response");
    expect(request).toBeDefined();
    expect(response).toBeDefined();
    expect(JSON.stringify(request)).toContain("detailed-summary");
    expect(JSON.stringify(logged.mock.calls)).not.toContain("private-");
  });

  it("rejects a tool_calls finish reason when no tool call was emitted", async () => {
    globalThis.fetch = mockFetch(sseEnvelope(finishChunk("tool_calls")));
    const stream = streamQoder(makeModel(), makeContext(), { apiKey: "fake" });
    const events = await consume(stream);

    const err = events.find((event) => event.type === "error");
    expect(err, "expected an error event for an empty tool_calls response").toBeDefined();
    expect((err as { error: AssistantMessage }).error.errorMessage).toContain("without a tool call");
  });

  it("aborts a response that remains open after data without a terminal event", async () => {
    process.env.QODER_STREAM_TIMEOUT_MS = "50";
    globalThis.fetch = openEndedFetch(sseEnvelope(chunk({ content: "partial", role: "assistant" })), () => {});
    const stream = streamQoder(makeModel(), makeContext(), { apiKey: "fake" });
    const events = await consume(stream);

    const err = events.find((event) => event.type === "error");
    expect(err, "expected an error event after the stream timeout").toBeDefined();
    expect((err as { error: AssistantMessage }).error.errorMessage).toContain("stream timeout");
  });

  it("times out a chat connection that never returns response headers", async () => {
    process.env.QODER_HTTP_TIMEOUT_MS = "20";
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/userinfo")) return jsonResponse(JSON.stringify({ id: "user-test" }));
      if (url.includes("/quota/usage")) return jsonResponse(QUOTA_OK_JSON);
      if (isProbeUrl(url)) return jsonResponse("pong");
      return await new Promise<Response>(() => {});
    }) as unknown as typeof fetch;

    const stream = streamQoder(makeModel(), makeContext(), { apiKey: "fake" });
    const events = await consume(stream);
    const err = events.find((event) => event.type === "error");
    expect(err, "expected a connection timeout error").toBeDefined();
    expect((err as { error: AssistantMessage }).error.errorMessage).toContain("chat connection timeout");
  });

  it("surfaces an upstream 406 'Session blocked' as an error event and releases its response body", async () => {
    let cancelled = false;
    globalThis.fetch = openEndedFetch(BLOCKED_SSE, () => {
      cancelled = true;
    });
    const stream = streamQoder(makeModel(), makeContext(), { apiKey: "fake" });
    const events = await consume(stream);

    const err = events.find((e) => e.type === "error");
    expect(err, "expected an error event").toBeDefined();
    const msg = (err as { error: AssistantMessage }).error;
    expect(msg.stopReason).toBe("error");
    expect(msg.errorMessage).toMatch(/Session blocked/);
    expect(msg.errorMessage).toMatch(/406/);
    expect(events.find((e) => e.type === "done")).toBeUndefined();
    expect(cancelled, "the errored response body should be cancelled").toBe(true);
  });

  it("times out repeated empty reads without starving the event loop", async () => {
    process.env.QODER_IDLE_TIMEOUT_MS = "30";
    process.env.QODER_FIRST_PAYLOAD_TIMEOUT_MS = "30";
    let cancelled = false;
    globalThis.fetch = zeroProgressFetch(() => {
      cancelled = true;
    });

    const stream = streamQoder(makeModel(), makeContext(), { apiKey: "fake" });
    const events = await Promise.race([
      consume(stream),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("empty reads caused a busy loop")), 250)),
    ]);

    const err = events.find((event) => event.type === "error");
    expect(err, "expected an idle timeout error").toBeDefined();
    expect((err as { error: AssistantMessage }).error.errorMessage).toMatch(/长时间未返回响应/);
    expect(cancelled, "the zero-progress response body should be cancelled").toBe(true);
  });

  it("preserves finish_reason=length instead of overwriting to stop", async () => {
    const sse =
      sseEnvelope(chunk({ content: "partial", role: "assistant" })) + sseEnvelope(finishChunk("length")) + DONE_SSE;
    globalThis.fetch = mockFetch(sse);
    const stream = streamQoder(makeModel(), makeContext(), { apiKey: "fake" });
    const events = await consume(stream);

    const done = events.find((e) => e.type === "done");
    const msg = (done as { message: AssistantMessage }).message;
    expect(msg.stopReason).toBe("length");
  });

  it("captures usage, responseId and responseModel from the finish chunk", async () => {
    const sse =
      sseEnvelope(chunk({ content: "OK", role: "assistant" })) +
      sseEnvelope(
        finishChunk("stop", {
          id: "chatcmpl-abc123",
          model: "qmodel_latest",
          usage: {
            prompt_tokens: 42,
            completion_tokens: 7,
            total_tokens: 49,
            completion_tokens_details: { reasoning_tokens: 3 },
            // prompt_tokens (42) INCLUDES cached_tokens (5) per OpenAI
            // semantics; pi expects input to exclude them (promptTokens =
            // input + cacheRead + cacheWrite), so input = 42 - 5 - 10 = 27.
            prompt_tokens_details: { cacheable_tokens: 99, cache_write_tokens: 10, cached_tokens: 5 },
          },
        }),
      ) +
      DONE_SSE;
    globalThis.fetch = mockFetch(sse);
    const stream = streamQoder(makeModel(), makeContext(), { apiKey: "fake" });
    const events = await consume(stream);

    const done = events.find((e) => e.type === "done");
    const msg = (done as { message: AssistantMessage }).message;
    expect(msg.responseId).toBe("chatcmpl-abc123");
    expect(msg.responseModel).toBe("qmodel_latest");
    expect(msg.usage.input).toBe(27);
    expect(msg.usage.output).toBe(7);
    expect(msg.usage.totalTokens).toBe(49);
    expect(msg.usage.cacheRead).toBe(5);
    expect(msg.usage.cacheWrite).toBe(10);
  });

  it("folds Qoder credits into usage.cost for footer accumulation", async () => {
    const sse =
      sseEnvelope(chunk({ content: "OK", role: "assistant" })) +
      sseEnvelope(
        finishChunk("stop", {
          usage: {
            prompt_tokens: 13,
            completion_tokens: 11,
            total_tokens: 24,
            billable: true,
            credits: 0.0007885714285714286,
            original_credits: 0.0007885714285714286,
            prompt_tokens_details: { cached_tokens: 0 },
          },
        }),
      ) +
      DONE_SSE;
    globalThis.fetch = mockFetch(sse);
    const stream = streamQoder(makeModel(), makeContext(), { apiKey: "fake" });
    const events = await consume(stream);

    const done = events.find((e) => e.type === "done");
    const msg = (done as { message: AssistantMessage }).message;
    // total must equal the upstream credits so pi's footer accumulates them.
    expect(msg.usage.cost.total).toBeCloseTo(0.0007885714285714286, 12);
    // input/output split by token share (13 prompt / 24 total, 11 completion / 24 total).
    expect(msg.usage.cost.input).toBeCloseTo((0.0007885714285714286 * 13) / 24, 12);
    expect(msg.usage.cost.output).toBeCloseTo((0.0007885714285714286 * 11) / 24, 12);
  });

  it("keeps cost zeroed when the usage tail carries no credits", async () => {
    const sse =
      sseEnvelope(chunk({ content: "OK", role: "assistant" })) +
      sseEnvelope(finishChunk("stop", { usage: { prompt_tokens: 13, completion_tokens: 11, total_tokens: 24 } })) +
      DONE_SSE;
    globalThis.fetch = mockFetch(sse);
    const stream = streamQoder(makeModel(), makeContext(), { apiKey: "fake" });
    const events = await consume(stream);

    const done = events.find((e) => e.type === "done");
    const msg = (done as { message: AssistantMessage }).message;
    expect(msg.usage.cost.total).toBe(0);
    expect(msg.usage.cost.input).toBe(0);
    expect(msg.usage.cost.output).toBe(0);
  });

  it("names the billed model in business and sends a client-shaped model_config", async () => {
    const fetchMock = mockFetch(SUCCESS_SSE) as unknown as ReturnType<typeof vi.fn>;
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    await consume(streamQoder(makeModel(), makeContext(), { apiKey: "fake" }));

    const call = fetchMock.mock.calls.find((c) => !isNonChatUrl(String(c[0])));
    expect(call, "expected a chat request").toBeDefined();
    const request = JSON.parse(decodeQoderBody(Buffer.from(call?.[1]?.body as Buffer).toString("utf8")));
    const mc = request.model_config;
    // Without these Qoder books the call as Auto whatever model was asked for.
    expect(mc.key).toBe(request.business.model_key);
    expect(mc.key).toBe("ultimate");
    // Catalog-only fields must not ride along in the request body.
    for (const key of ["price_factor", "minimal_version", "strategies", "context_config", "thinking_config", "enable"]) {
      expect(mc).not.toHaveProperty(key);
    }
    expect(mc).toMatchObject({ model: "", api_key: "", url: "" });
  });

  it("reports a tool_use stop reason when the stream emits tool calls", async () => {
    const sse =
      sseEnvelope(
        chunk({
          tool_calls: [{ index: 0, id: "call_1", function: { name: "bash", arguments: '{"command":"ls"}' } }],
        }),
      ) +
      sseEnvelope(finishChunk("tool_calls")) +
      DONE_SSE;
    globalThis.fetch = mockFetch(sse);
    const stream = streamQoder(makeModel(), makeContext(), { apiKey: "fake" });
    const events = await consume(stream);

    const done = events.find((e) => e.type === "done");
    const msg = (done as { message: AssistantMessage }).message;
    expect(msg.stopReason).toBe("toolUse");
    const toolCall = msg.content.find((c) => c.type === "toolCall");
    expect(toolCall).toBeDefined();
  });

  it("converts Qoder's DSML tool-call text into a tool call", async () => {
    const dsml =
      '<invoke name="ask_user"><parameter name="remark">Need &lt;help&gt;</parameter><parameter name="options" string="false">[{"title":"Yes"}]</parameter></invoke>';
    const sse =
      sseEnvelope(chunk({ content: "before<inv" })) +
      sseEnvelope(chunk({ content: `${dsml.slice("<inv".length)}after` })) +
      sseEnvelope(finishChunk("stop")) +
      DONE_SSE;
    globalThis.fetch = mockFetch(sse);
    const events = await consume(streamQoder(makeModel(), makeContext(), { apiKey: "fake" }));

    const done = events.find((e) => e.type === "done");
    const msg = (done as { message: AssistantMessage }).message;
    const toolCall = msg.content.find((content) => content.type === "toolCall") as ToolCall | undefined;
    const text = msg.content.find((content) => content.type === "text") as { text: string } | undefined;
    expect(text?.text).toBe("beforeafter");
    expect(toolCall?.name).toBe("ask_user");
    expect(toolCall?.arguments).toEqual({ remark: "Need <help>", options: [{ title: "Yes" }] });
    expect(msg.stopReason).toBe("toolUse");
  });

  it("emits a tool call that arrives with no arguments", async () => {
    // A no-argument tool: the block used to be created only when arguments were
    // present, so the finalizer claimed toolUse on a message with no tool call,
    // dead-ending the turn.
    const sse =
      sseEnvelope(
        chunk({
          tool_calls: [{ index: 0, id: "call_1", function: { name: "advisor", arguments: "" } }],
        }),
      ) +
      sseEnvelope(finishChunk("tool_calls")) +
      DONE_SSE;
    globalThis.fetch = mockFetch(sse);
    const stream = streamQoder(makeModel(), makeContext(), { apiKey: "fake" });
    const events = await consume(stream);

    const done = events.find((e) => e.type === "done");
    const msg = (done as { message: AssistantMessage }).message;
    const toolCall = msg.content.find((c) => c.type === "toolCall") as ToolCall | undefined;
    expect(toolCall, "a named tool call must reach the message even with no arguments").toBeDefined();
    expect(toolCall?.name).toBe("advisor");
    expect(toolCall?.id).toBe("call_1");
    expect(toolCall?.arguments).toEqual({});
    expect(msg.stopReason).toBe("toolUse");
  });

  it("picks up an id and name that arrive after the block is open", async () => {
    // Streamed the other way round: arguments first, identity later.
    const sse =
      sseEnvelope(chunk({ tool_calls: [{ index: 0, function: { name: "bash", arguments: '{"comm' } }] })) +
      sseEnvelope(chunk({ tool_calls: [{ index: 0, id: "call_9", function: { arguments: 'and":"ls"}' } }] })) +
      sseEnvelope(finishChunk("tool_calls")) +
      DONE_SSE;
    globalThis.fetch = mockFetch(sse);
    const stream = streamQoder(makeModel(), makeContext(), { apiKey: "fake" });
    const events = await consume(stream);

    const done = events.find((e) => e.type === "done");
    const msg = (done as { message: AssistantMessage }).message;
    const toolCall = msg.content.find((c) => c.type === "toolCall") as ToolCall | undefined;
    expect(toolCall?.id).toBe("call_9");
    expect(toolCall?.name).toBe("bash");
    expect(toolCall?.arguments).toEqual({ command: "ls" });
  });

  it("buffers tool arguments until the call identity arrives", async () => {
    const sse =
      sseEnvelope(chunk({ tool_calls: [{ index: 0, function: { arguments: '{"command":"ls"}' } }] })) +
      sseEnvelope(chunk({ tool_calls: [{ index: 0, id: "call_10", function: { name: "bash" } }] })) +
      sseEnvelope(finishChunk("tool_calls")) +
      DONE_SSE;
    globalThis.fetch = mockFetch(sse);
    const events = await consume(streamQoder(makeModel(), makeContext(), { apiKey: "fake" }));

    const done = events.find((event) => event.type === "done");
    const msg = (done as { message: AssistantMessage }).message;
    const toolCall = msg.content.find((content) => content.type === "toolCall") as ToolCall | undefined;
    expect(toolCall?.name).toBe("bash");
    expect(toolCall?.arguments).toEqual({ command: "ls" });
  });

  it("does not claim toolUse when no tool call reached the message", async () => {
    // A malformed stream: a tool_calls delta with neither id nor name.
    const sse =
      sseEnvelope(chunk({ content: "thinking about it", role: "assistant" })) +
      sseEnvelope(chunk({ tool_calls: [{ index: 0, function: {} }] })) +
      sseEnvelope(finishChunk("stop")) +
      DONE_SSE;
    globalThis.fetch = mockFetch(sse);
    const stream = streamQoder(makeModel(), makeContext(), { apiKey: "fake" });
    const events = await consume(stream);

    const done = events.find((e) => e.type === "done");
    const msg = (done as { message: AssistantMessage }).message;
    expect(msg.content.find((c) => c.type === "toolCall")).toBeUndefined();
    expect(msg.stopReason).toBe("stop");
  });

  it("auto-retries after a 10605 queue response and then succeeds", async () => {
    globalThis.fetch = sequenceFetch([QUEUED_SSE, SUCCESS_SSE]);
    const stream = streamQoder(makeModel(), makeContext(), { apiKey: "fake" });
    const events = await consume(stream);

    const done = events.find((e) => e.type === "done");
    expect(done, "expected a done event after the queue retry").toBeDefined();
    const msg = (done as { message: AssistantMessage }).message;
    expect(msg.stopReason).toBe("stop");
    // The live queue notice is a leading text block; the real reply follows it.
    const texts = msg.content.filter((c) => c.type === "text").map((c) => (c as { text: string }).text);
    expect(texts[0]).toContain("排队中");
    expect(texts[1]).toBe("OK");
    // userinfo once + queued chat attempt + successful chat attempt.
    expect(chatFetchCalls(globalThis.fetch as ReturnType<typeof vi.fn>)).toBe(2);
  });

  it("surfaces the friendly queue error when retries are exhausted", async () => {
    process.env.QODER_QUEUE_RETRY_MAX = "1";
    globalThis.fetch = sequenceFetch([QUEUED_SSE, QUEUED_SSE, QUEUED_SSE]);
    const stream = streamQoder(makeModel(), makeContext(), { apiKey: "fake" });
    const events = await consume(stream);

    const err = events.find((e) => e.type === "error");
    expect(err, "expected an error event after the queue retries run out").toBeDefined();
    const msg = (err as { error: AssistantMessage }).error;
    expect(msg.stopReason).toBe("error");
    expect(msg.errorMessage).toMatch(/正在排队/);
    // One initial attempt + one retry.
    expect(chatFetchCalls(globalThis.fetch as ReturnType<typeof vi.fn>)).toBe(2);
  });

  it("does not auto-retry when QODER_QUEUE_RETRY_MAX=0", async () => {
    process.env.QODER_QUEUE_RETRY_MAX = "0";
    globalThis.fetch = sequenceFetch([QUEUED_SSE, SUCCESS_SSE]);
    const stream = streamQoder(makeModel(), makeContext(), { apiKey: "fake" });
    const events = await consume(stream);

    const err = events.find((e) => e.type === "error");
    expect(err, "expected an error event when auto-retry is disabled").toBeDefined();
    expect(chatFetchCalls(globalThis.fetch as ReturnType<typeof vi.fn>)).toBe(1);
  });

  it("fails fast with a friendly message when the quota is exhausted", async () => {
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/userinfo")) {
        return jsonResponse(JSON.stringify({ id: "user-test", email: "t@qoder.com", name: "T" }));
      }
      if (url.includes("/quota/usage")) {
        return jsonResponse(
          JSON.stringify({
            isQuotaExceeded: true,
            userQuota: { total: 3000, used: 3000, remaining: 0, percentage: 1, unit: "credits" },
            orgResourcePackage: { total: 100, used: 100, remaining: 0, percentage: 1, unit: "credits" },
            upgradeUrl: "https://qoder.com/pricing",
          }),
        );
      }
      throw new Error("chat endpoint must not be called when the quota is exhausted");
    }) as unknown as typeof fetch;

    const stream = streamQoder(makeModel(), makeContext(), { apiKey: "fake" });
    const events = await consume(stream);

    const err = events.find((e) => e.type === "error");
    expect(err, "expected an error event when the quota is exhausted").toBeDefined();
    const msg = (err as { error: AssistantMessage }).error;
    expect(msg.stopReason).toBe("error");
    expect(msg.errorMessage).toMatch(/额度已用完/);
    // The chat request must never be issued; only userinfo + quota checks ran.
    expect(chatFetchCalls(globalThis.fetch as ReturnType<typeof vi.fn>)).toBe(0);
  });

  it("surfaces the transport cause of a bare fetch failure", async () => {
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/userinfo")) return jsonResponse(JSON.stringify({ id: "user-test" }));
      if (url.includes("/quota/usage")) return jsonResponse(QUOTA_OK_JSON);
      const err = new TypeError("fetch failed");
      (err as { cause?: unknown }).cause = { code: "EAI_AGAIN", message: "getaddrinfo EAI_AGAIN api.qoder.sh" };
      throw err;
    }) as unknown as typeof fetch;

    const stream = streamQoder(makeModel(), makeContext(), { apiKey: "fake" });
    const events = await consume(stream);

    const err = events.find((e) => e.type === "error");
    expect(err, "expected an error event for the transport failure").toBeDefined();
    expect((err as { error: AssistantMessage }).error.errorMessage).toBe(
      "fetch failed (EAI_AGAIN: getaddrinfo EAI_AGAIN api.qoder.sh)",
    );
  });

  it("fails over to the other elected gateway when the first chat connection resets", async () => {
    const attempts: string[] = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/userinfo")) return jsonResponse(JSON.stringify({ id: "user-test" }));
      if (url.includes("/quota/usage")) return jsonResponse(QUOTA_OK_JSON);
      if (isProbeUrl(url)) {
        // Keep api.qoder.sh first in the election so the failover direction is deterministic.
        if (url.includes("api3.qoder.sh")) await new Promise((resolve) => setTimeout(resolve, 25));
        return jsonResponse("pong");
      }
      attempts.push(url);
      if (url.startsWith("https://api.qoder.sh/")) {
        const error = new TypeError("fetch failed");
        (error as { cause?: unknown }).cause = {
          code: "ECONNRESET",
          message: "Client network socket disconnected before secure TLS connection was established",
        };
        throw error;
      }
      return new Response(SUCCESS_SSE, { status: 200, headers: { "content-type": "text/event-stream" } });
    }) as unknown as typeof fetch;

    const events = await consume(streamQoder(makeModel(), makeContext(), { apiKey: "fake" }));
    const done = events.find((e) => e.type === "done");
    expect(done, "expected a done event after failover").toBeDefined();
    expect(attempts).toHaveLength(2);
    expect(attempts[0]).toContain("https://api.qoder.sh/");
    expect(attempts[1]).toContain("https://api3.qoder.sh/");
  });

  it("aborts a hung stream after the first-payload timeout with a friendly message", async () => {
    process.env.QODER_FIRST_PAYLOAD_TIMEOUT_MS = "100";
    // The chat endpoint answers HTTP 200 but its body never delivers a byte
    // (the upstream behaviour when the quota is exhausted).
    const hanging = new ReadableStream({
      start(controller) {
        // Never enqueue or close — the stream just hangs.
        void controller;
      },
    });
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/userinfo")) {
        return jsonResponse(JSON.stringify({ id: "user-test", email: "t@qoder.com", name: "T" }));
      }
      if (url.includes("/quota/usage")) {
        return jsonResponse(QUOTA_OK_JSON);
      }
      if (isProbeUrl(url)) return jsonResponse("pong");
      return new Response(hanging, { status: 200, headers: { "content-type": "text/event-stream" } });
    }) as unknown as typeof fetch;

    const stream = streamQoder(makeModel(), makeContext(), { apiKey: "fake" });
    const events = await consume(stream);

    const err = events.find((e) => e.type === "error");
    expect(err, "expected an error event after the idle timeout").toBeDefined();
    const msg = (err as { error: AssistantMessage }).error;
    expect(msg.errorMessage).toMatch(/长时间未返回响应/);
  });

  it("uses the idle timeout after data has flowed, not the first-payload timeout", async () => {
    process.env.QODER_FIRST_PAYLOAD_TIMEOUT_MS = "5000";
    process.env.QODER_IDLE_TIMEOUT_MS = "50";
    const encoder = new TextEncoder();
    // One real SSE chunk arrives, then the upstream goes silent mid-stream.
    const stalled = new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode(sseEnvelope(chunk({ content: "partial", role: "assistant" }))));
        // Never enqueue more or close — the stream just stalls.
      },
    });
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/userinfo")) {
        return jsonResponse(JSON.stringify({ id: "user-test", email: "t@qoder.com", name: "T" }));
      }
      if (url.includes("/quota/usage")) {
        return jsonResponse(QUOTA_OK_JSON);
      }
      if (isProbeUrl(url)) return jsonResponse("pong");
      return new Response(stalled, { status: 200, headers: { "content-type": "text/event-stream" } });
    }) as unknown as typeof fetch;

    const stream = streamQoder(makeModel(), makeContext(), { apiKey: "fake" });
    const startedAt = Date.now();
    const events = await consume(stream);

    const err = events.find((e) => e.type === "error");
    expect(err, "expected an error event after the idle timeout").toBeDefined();
    const msg = (err as { error: AssistantMessage }).error;
    expect(msg.errorMessage).toMatch(/长时间未返回响应/);
    expect(Date.now() - startedAt).toBeLessThan(2000);
  });
});
