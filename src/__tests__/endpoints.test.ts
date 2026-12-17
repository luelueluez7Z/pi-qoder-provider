import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getQoderChatURL, getQoderModelListURL } from "../cosy.js";
import {
  getQoderGatewayChatURLs,
  getQoderGatewayModelListURLs,
  isQoderTransportError,
  reportQoderEndpointFailure,
  resetQoderEndpointElection,
} from "../endpoints.js";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function originOf(input: RequestInfo | URL): string {
  const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
  return new URL(url).origin;
}

describe("Qoder gateway endpoint election", () => {
  const originalFetch = globalThis.fetch;
  beforeEach(() => {
    resetQoderEndpointElection();
  });
  afterEach(() => {
    globalThis.fetch = originalFetch;
    resetQoderEndpointElection();
    vi.restoreAllMocks();
  });

  it("keeps the CN gateway single and does not probe it", async () => {
    const fetchMock = vi.fn(async () => {
      throw new Error("CN mode must not call endpoint election");
    });
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    expect(await getQoderGatewayChatURLs("cn")).toEqual([getQoderChatURL("cn")]);
    expect(await getQoderGatewayModelListURLs("cn")).toEqual([getQoderModelListURL("cn")]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("elects the fastest healthy global endpoint and caches the result", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      if (originOf(input) === "https://api.qoder.sh") {
        await sleep(25);
      }
      return new Response("pong", { status: 200 });
    });
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const chatURLs = await getQoderGatewayChatURLs("global");
    expect(chatURLs[0]).toBe(
      "https://api3.qoder.sh/algo/api/v2/service/pro/sse/agent_chat_generation?FetchKeys=llm_model_result&AgentId=agent_common&Encode=1",
    );
    expect(chatURLs[1]).toBe(
      "https://api.qoder.sh/algo/api/v2/service/pro/sse/agent_chat_generation?FetchKeys=llm_model_result&AgentId=agent_common&Encode=1",
    );

    const callsAfterElection = fetchMock.mock.calls.length;
    expect(callsAfterElection).toBe(2);
    const listURLs = await getQoderGatewayModelListURLs("global");
    expect(listURLs[0]).toBe("https://api3.qoder.sh/algo/api/v2/model/list?Encode=1");
    expect(listURLs[1]).toBe("https://api.qoder.sh/algo/api/v2/model/list?Encode=1");
    expect(fetchMock.mock.calls.length).toBe(callsAfterElection);
  });

  it("falls back to the default candidate order when every probe fails", async () => {
    globalThis.fetch = vi.fn(async () => {
      throw new TypeError("fetch failed");
    }) as unknown as typeof fetch;

    const urls = await getQoderGatewayModelListURLs("global");
    expect(urls.map(originOf)).toEqual(["https://api.qoder.sh", "https://api3.qoder.sh"]);
  });

  it("puts a failed endpoint into cooldown and re-elects the other endpoint first", async () => {
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      if (originOf(input) === "https://api3.qoder.sh") {
        await sleep(25);
      }
      return new Response("pong", { status: 200 });
    }) as unknown as typeof fetch;

    const initial = await getQoderGatewayChatURLs("global");
    expect(initial.map(originOf)).toEqual(["https://api.qoder.sh", "https://api3.qoder.sh"]);

    reportQoderEndpointFailure(initial[0]);

    const afterFailure = await getQoderGatewayChatURLs("global");
    expect(afterFailure.map(originOf)).toEqual(["https://api3.qoder.sh", "https://api.qoder.sh"]);

    const again = await getQoderGatewayChatURLs("global");
    expect(again.map(originOf)).toEqual(["https://api3.qoder.sh", "https://api.qoder.sh"]);
  });

  it("classifies transport failures without matching business errors", () => {
    const reset = Object.assign(new TypeError("fetch failed"), {
      cause: { code: "ECONNRESET", message: "Client network socket disconnected" },
    });
    expect(isQoderTransportError(reset)).toBe(true);
    expect(isQoderTransportError(new TypeError("terminated"))).toBe(true);
    expect(isQoderTransportError(new Error("Qoder chat connection timeout after 60000ms"))).toBe(true);
    expect(isQoderTransportError(Object.assign(new Error("socket closed"), { code: "UND_ERR_SOCKET" }))).toBe(true);

    expect(isQoderTransportError(new Error("Qoder 模型长时间未返回响应"))).toBe(false);
    expect(isQoderTransportError(new TypeError("Cannot read properties of undefined"))).toBe(false);
    expect(isQoderTransportError("fetch failed")).toBe(false);
  });
});
