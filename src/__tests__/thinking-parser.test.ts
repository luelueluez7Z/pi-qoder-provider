import type { Api, AssistantMessage, AssistantMessageEvent, AssistantMessageEventStream } from "@earendil-works/pi-ai";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { stripThinkingTags, ThinkingTagParser, ThinkingTagStripper } from "../thinking-parser.js";

function createMockStream() {
  const events: AssistantMessageEvent[] = [];
  const push = vi.fn((event: AssistantMessageEvent) => events.push(event));
  const stream = {
    push,
    end: vi.fn(),
    [Symbol.iterator]: function* () {},
    [Symbol.asyncIterator]: function* () {},
    events,
  } as unknown as AssistantMessageEventStream;
  return { stream, push, events };
}

function createOutput(): AssistantMessage {
  return {
    role: "assistant",
    content: [],
    api: "qoder-api" as Api,
    provider: "qoder",
    model: "test",
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: Date.now(),
  } as AssistantMessage;
}

describe("ThinkingTagParser", () => {
  let output: AssistantMessage;
  let stream: AssistantMessageEventStream;
  let pushMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    output = createOutput();
    const mock = createMockStream();
    stream = mock.stream;
    pushMock = mock.push;
  });

  it("passes plain text through without modification", () => {
    const parser = new ThinkingTagParser(output, stream);
    parser.processChunk("Hello world");
    parser.finalize();

    expect(output.content).toHaveLength(1);
    expect(output.content[0]).toMatchObject({ type: "text", text: "Hello world" });
  });

  it("extracts repeated and mixed thinking variants without changing emitted indexes", () => {
    const parser = new ThinkingTagParser(output, stream);
    parser.processChunk("before<think>first</think>middle<thinking>second</thinking>after");
    parser.finalize();

    expect(output.content).toEqual([
      { type: "text", text: "before" },
      { type: "thinking", thinking: "first" },
      { type: "text", text: "middle" },
      { type: "thinking", thinking: "second" },
      { type: "text", text: "after" },
    ]);
    for (const [event] of pushMock.mock.calls) {
      if ("contentIndex" in event) {
        const expectedType = event.type.startsWith("thinking") ? "thinking" : "text";
        expect(output.content[event.contentIndex].type).toBe(expectedType);
      }
    }
    expect(pushMock.mock.calls.filter(([event]) => event.type === "text_end")).toHaveLength(3);
    expect(pushMock.mock.calls.filter(([event]) => event.type === "thinking_end")).toHaveLength(2);
  });

  it("keeps ordinary thinking/response words intact at every chunk boundary", () => {
    const input = "I am thinking about the response.";
    for (let split = 1; split < input.length; split++) {
      const result = createOutput();
      const parser = new ThinkingTagParser(result, createMockStream().stream);
      parser.processChunk(input.slice(0, split));
      parser.processChunk(input.slice(split));
      parser.finalize();
      expect(result.content).toEqual([{ type: "text", text: input }]);
      const stripper = new ThinkingTagStripper();
      expect(stripper.push(input.slice(0, split)) + stripper.push(input.slice(split)) + stripper.finish()).toBe(input);
    }
  });

  it("does not treat prose containing 'thinking' followed by punctuation as a bare marker", () => {
    for (const input of [
      "tidy 会把思考显示成 `🧠 thinking` 行，然后继续输出正文。",
      "Next: text.length + thinking.length = ? Then keep going.",
      'The word " thinking" or " response" appears in this sentence.',
      "( thinking) and thinking, done.",
    ]) {
      const result = createOutput();
      const parser = new ThinkingTagParser(result, createMockStream().stream);
      parser.processChunk(input);
      parser.finalize();
      expect(result.content).toEqual([{ type: "text", text: input }]);
    }
  });

  it("flushes an unmatched bare opener as text instead of swallowing the rest", () => {
    const parser = new ThinkingTagParser(output, stream);
    parser.processChunk("before  thinkingstill working");
    parser.finalize();
    expect(output.content).toEqual([{ type: "text", text: "before  thinkingstill working" }]);
  });

  it("keeps ordinary bare words in prose after an XML thinking block", () => {
    const parser = new ThinkingTagParser(output, stream);
    parser.processChunk("<think>thought</think>I am thinking about the response.");
    parser.finalize();
    expect(output.content).toEqual([
      { type: "thinking", thinking: "thought" },
      { type: "text", text: "I am thinking about the response." },
    ]);
  });

  it("recognizes think tags split at every possible boundary", () => {
    const input = "<think>thought</think>answer";
    for (let split = 1; split < input.length; split++) {
      const result = createOutput();
      const parser = new ThinkingTagParser(result, createMockStream().stream);
      parser.processChunk(input.slice(0, split));
      parser.processChunk(input.slice(split));
      parser.finalize();
      expect(result.content).toEqual([
        { type: "thinking", thinking: "thought" },
        { type: "text", text: "answer" },
      ]);
    }
  });

  it("closes an unfinished thinking block even when its buffer is empty", () => {
    const parser = new ThinkingTagParser(output, stream);
    parser.processChunk("<think>unfinished");
    parser.finalize();
    expect(pushMock.mock.calls.filter(([event]) => event.type === "thinking_end")).toHaveLength(1);
  });

  it("strips reasoning wrappers split at every possible boundary", () => {
    const input = "<think>thought</think><thinking>more</thinking>";
    for (let split = 1; split < input.length; split++) {
      const stripper = new ThinkingTagStripper();
      const text = stripper.push(input.slice(0, split)) + stripper.push(input.slice(split)) + stripper.finish();
      expect(text).toBe("thoughtmore");
    }
  });

  it("handles empty input", () => {
    const parser = new ThinkingTagParser(output, stream);
    parser.finalize();
    expect(output.content).toHaveLength(0);
  });

  it("extracts thinking content from <thinking> tags", () => {
    const parser = new ThinkingTagParser(output, stream);
    parser.processChunk("Hello <thinking>reasoning here</thinking> world");
    parser.finalize();

    expect(output.content).toHaveLength(3);
    expect(output.content[0]).toMatchObject({ type: "text", text: "Hello " });
    expect(output.content[1]).toMatchObject({ type: "thinking", thinking: "reasoning here" });
    expect(output.content[2]).toMatchObject({ type: "text", text: " world" });
  });

  it("handles thinking-only content", () => {
    const parser = new ThinkingTagParser(output, stream);
    parser.processChunk("<thinking>just thinking</thinking>");
    parser.finalize();

    expect(output.content).toHaveLength(1);
    expect(output.content[0]).toMatchObject({ type: "thinking", thinking: "just thinking" });
  });

  it("handles  thinking tags", () => {
    const parser = new ThinkingTagParser(output, stream);
    parser.processChunk("Hello  thinkingreasoning response world");
    parser.finalize();

    expect(output.content).toHaveLength(3);
    expect(output.content[0]).toMatchObject({ type: "text", text: "Hello " });
    expect(output.content[1]).toMatchObject({ type: "thinking", thinking: "reasoning" });
    expect(output.content[2]).toMatchObject({ type: "text", text: " world" });
  });

  it("handles <reasoning> tags", () => {
    const parser = new ThinkingTagParser(output, stream);
    parser.processChunk("<reasoning>deep thought</reasoning>");
    parser.finalize();

    expect(output.content).toHaveLength(1);
    expect(output.content[0]).toMatchObject({ type: "thinking", thinking: "deep thought" });
  });

  it("handles <thought> tags", () => {
    const parser = new ThinkingTagParser(output, stream);
    parser.processChunk("<thought>pondering</thought>");
    parser.finalize();

    expect(output.content).toHaveLength(1);
    expect(output.content[0]).toMatchObject({ type: "thinking", thinking: "pondering" });
  });

  it("handles thinking content split across multiple chunks", () => {
    const parser = new ThinkingTagParser(output, stream);
    parser.processChunk("Hello <thin");
    parser.processChunk("king>part1 ");
    parser.processChunk("part2</think");
    parser.processChunk("ing> world");
    parser.finalize();

    expect(output.content).toHaveLength(3);
    expect(output.content[0]).toMatchObject({ type: "text", text: "Hello " });
    expect(output.content[1]).toMatchObject({ type: "thinking", thinking: "part1 part2" });
    expect(output.content[2]).toMatchObject({ type: "text", text: " world" });
  });

  it("handles open tag split across chunks", () => {
    const parser = new ThinkingTagParser(output, stream);
    parser.processChunk("text <thin");
    parser.processChunk("king>body</thinking>");
    parser.finalize();

    expect(output.content).toHaveLength(2);
    expect(output.content[0]).toMatchObject({ type: "text", text: "text " });
    expect(output.content[1]).toMatchObject({ type: "thinking", thinking: "body" });
  });

  it("handles text ending with partial tag prefix (flushes on finalize)", () => {
    const parser = new ThinkingTagParser(output, stream);
    parser.processChunk("Hello <think");
    parser.finalize();

    const textBlocks = output.content.filter((c) => c.type === "text");
    expect(textBlocks.length).toBeGreaterThanOrEqual(1);
    const allText = textBlocks.map((c) => (c as { type: string; text: string }).text).join("");
    expect(allText).toContain("Hello");
    expect(allText).toContain("<think");
  });

  it("strips trailing newline after closing tag", () => {
    const parser = new ThinkingTagParser(output, stream);
    parser.processChunk("<thinking>thought</thinking>\n\nActual text");
    parser.finalize();

    expect(output.content[0]).toMatchObject({ type: "thinking", thinking: "thought" });
    expect(output.content[1]).toMatchObject({ type: "text", text: "Actual text" });
  });

  it("emits text_start/text_delta and thinking_start/thinking_delta/thinking_end events", () => {
    const parser = new ThinkingTagParser(output, stream);
    parser.processChunk("Hi <thinking>deep</thinking>");
    parser.finalize();

    const eventTypes = pushMock.mock.calls.map((c) => c[0].type);
    expect(eventTypes).toContain("text_start");
    expect(eventTypes).toContain("text_delta");
    expect(eventTypes).toContain("thinking_start");
    expect(eventTypes).toContain("thinking_delta");
    expect(eventTypes).toContain("thinking_end");
  });

  it("finalize flushes remaining thinking when in thinking mode", () => {
    const parser = new ThinkingTagParser(output, stream);
    parser.processChunk("<thinking>unfinished");
    parser.finalize();

    expect(output.content).toHaveLength(1);
    expect(output.content[0]).toMatchObject({ type: "thinking", thinking: "unfinished" });
  });

  // Regression: Qoder splits one <thinking> pair across two SSE fields — opener
  // into reasoning_content, closer into content. The closer has no opener in the
  // content stream and must be dropped instead of leaking into visible text.
  it("drops an orphan closing tag at the start of content", () => {
    const parser = new ThinkingTagParser(output, stream);
    parser.processChunk("</thinking>\n\n让我查一下这个选项");
    parser.finalize();

    const textBlocks = output.content.filter((c) => c.type === "text");
    expect(textBlocks).toHaveLength(1);
    const text = (textBlocks[0] as { type: string; text: string }).text;
    expect(text).toBe("让我查一下这个选项");
    expect(text).not.toContain("</thinking>");
    expect(output.content.some((c) => c.type === "thinking")).toBe(false);
  });

  it("drops an orphan closer split across stream chunks", () => {
    const parser = new ThinkingTagParser(output, stream);
    parser.processChunk("</think");
    parser.processChunk("ing>\n\nanswer");
    parser.finalize();

    const textBlocks = output.content.filter((c) => c.type === "text");
    expect(textBlocks).toHaveLength(1);
    const text = (textBlocks[0] as { type: string; text: string }).text;
    expect(text).toBe("answer");
    expect(text).not.toContain("</thinking>");
    expect(text).not.toContain("</think");
  });

  it("drops an orphan closer for the <reasoning> variant too", () => {
    const parser = new ThinkingTagParser(output, stream);
    parser.processChunk("</reasoning>\n\nresult");
    parser.finalize();

    const text = (output.content.find((c) => c.type === "text") as { type: string; text: string })?.text ?? "";
    expect(text).toBe("result");
    expect(text).not.toContain("</reasoning>");
  });

  it("stripThinkingTags removes opening and closing tag variants", () => {
    expect(stripThinkingTags("<thinking>hello</thinking>")).toBe("hello");
    expect(stripThinkingTags("<reasoning>deep</reasoning>")).toBe("deep");
    expect(stripThinkingTags("plain text")).toBe("plain text");
    expect(stripThinkingTags("<thinking>")).toBe("");
    expect(stripThinkingTags("</thinking>")).toBe("");
  });
});
