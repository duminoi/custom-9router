const { err } = require("../logger");
const { IS_DEV } = require("../config");
const { fetchRouter, pipeTransformedEventStream } = require("./base");
const fs = require("fs");
const path = require("path");

// Debug trace log — written to data/logs/mitm/kiro-debug.log (dev only)
const DEBUG_LOG = path.join(__dirname, "../../../data/logs/mitm/kiro-debug.log");
function dbg(msg) {
  if (!IS_DEV) return;
  try {
    fs.appendFileSync(DEBUG_LOG, `${new Date().toISOString()} ${msg}\n`);
  } catch {}
}

// ─── CRC32 (standard, polynomial 0xEDB88320 — same as AWS EventStream) ───────
const CRC32_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = (crc >>> 8) ^ CRC32_TABLE[(crc ^ buf[i]) & 0xff];
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/**
 * Initialize state for the Kiro response translator
 */
function initKiroState(modelId) {
  return {
    modelId: modelId || null,
    toolCallInit: {},
    hasToolCalls: false,
    finishSent: false,
    usage: null,
    inThink: false,
    thinkBuf: ""
  };
}

/**
 * Extract thinking blocks from text content.
 * Handles both <thinking>...</thinking> and <think>...</think> tags,
 * including partial tags split across SSE chunks.
 */
function extractThinking(text, state) {
  if (!text) return { thinking: null, text: null };

  let working = text;

  if (state.inThink && state.thinkBuf) {
    working = state.thinkBuf + working;
    state.thinkBuf = "";
    state.inThink = false;
  }

  const startRe = /<thinking>|<think>/i;
  const startMatch = working.match(startRe);

  if (!startMatch) {
    return { thinking: null, text: working };
  }

  const tag = startMatch[0].toLowerCase();
  const closeTag = tag === "<think>" ? "</think>" : "</thinking>";
  const startIdx = startMatch.index;
  const endIdx = working.indexOf(closeTag, startIdx + tag.length);

  if (endIdx === -1) {
    state.inThink = true;
    state.thinkBuf = working.slice(startIdx);
    const before = working.slice(0, startIdx).trim();
    return { thinking: null, text: before || null };
  }

  const thinking = working.slice(startIdx + tag.length, endIdx);
  const before = working.slice(0, startIdx).trim();
  const after = working.slice(endIdx + closeTag.length).trim();
  const rest = [before, after].filter(Boolean).join("");

  const recurse = rest
    ? extractThinking(rest, { inThink: false, thinkBuf: "" })
    : { thinking: null, text: null };

  return {
    thinking: thinking || null,
    text: recurse.text || null
  };
}

// ─── AWS EventStream frame builder ────────────────────────────────────────────
function encodeHeader(name, value) {
  const nameBuf = Buffer.from(name, "utf8");
  const valueBuf = Buffer.from(value, "utf8");
  const buf = Buffer.alloc(1 + nameBuf.length + 1 + 2 + valueBuf.length);
  let o = 0;
  buf[o++] = nameBuf.length;
  nameBuf.copy(buf, o); o += nameBuf.length;
  buf[o++] = 7;
  buf.writeUInt16BE(valueBuf.length, o); o += 2;
  valueBuf.copy(buf, o);
  return buf;
}

function buildEventStreamFrame(eventType, payload) {
  const payloadBuf = Buffer.from(
    typeof payload === "string" ? payload : JSON.stringify(payload),
    "utf8"
  );

  const headersBuf = Buffer.concat([
    encodeHeader(":message-type", "event"),
    encodeHeader(":event-type", eventType),
    encodeHeader(":content-type", "application/json"),
  ]);
  const headersLen = headersBuf.length;

  const totalLen = 4 + 4 + 4 + headersLen + payloadBuf.length + 4;
  const frame = Buffer.alloc(totalLen);

  frame.writeUInt32BE(totalLen, 0);
  frame.writeUInt32BE(headersLen, 4);
  frame.writeUInt32BE(crc32(frame.slice(0, 8)), 8);
  headersBuf.copy(frame, 12);
  payloadBuf.copy(frame, 12 + headersLen);
  frame.writeUInt32BE(crc32(frame.slice(0, totalLen - 4)), totalLen - 4);

  return frame;
}

// ─── CodeWhisperer → OpenAI conversion ───────────────────────────────────────

function safeArgsString(value) {
  if (typeof value === "string") return value;
  if (value == null) return "{}";
  try { return JSON.stringify(value); } catch { return "{}"; }
}

/**
 * Convert a CodeWhisperer image entry to an OpenAI image_url content block.
 *
 * CodeWhisperer image shape (placed directly on userInputMessage.images):
 *   { format: "jpeg" | "png" | "gif" | "webp",
 *     source: { bytes: "<base64 data, may include data: URL prefix>" } }
 *
 * OpenAI image_url shape (used inside message content[]):
 *   { type: "image_url",
 *     image_url: { url: "data:image/<fmt>;base64,<data>" } }
 *
 * Handles both raw base64 and full data URLs, and resolves the media type
 * from `format`, the data URL prefix, or falls back to "jpeg".
 */
function convertKiroImageToOpenAI(img) {
  if (!img || typeof img !== "object") return null;
  const source = img.source || {};

  // `bytes` may be raw base64 or a "data:image/...;base64,..." URL
  let rawBytes = source.bytes || source.data || img.bytes || img.data || "";
  if (typeof rawBytes !== "string" || !rawBytes) return null;

  // Strip optional data URL prefix
  let mediaType = "";
  if (rawBytes.startsWith("data:")) {
    const commaIdx = rawBytes.indexOf(",");
    if (commaIdx !== -1) {
      const header = rawBytes.slice(5, commaIdx); // "image/jpeg;base64"
      const semiIdx = header.indexOf(";");
      mediaType = semiIdx !== -1 ? header.slice(0, semiIdx) : header;
      rawBytes = rawBytes.slice(commaIdx + 1);
    }
  }

  // Resolve format: prefer explicit `format`, else infer from data URL, else default
  let format = (img.format || "").toString().toLowerCase();
  if (!format && mediaType && mediaType.startsWith("image/")) {
    format = mediaType.slice("image/".length);
  }
  if (!format) format = "jpeg";
  if (format === "jpg") format = "jpeg";

  return {
    type: "image_url",
    image_url: {
      url: `data:image/${format};base64,${rawBytes}`,
    },
  };
}

/**
 * Convert a CodeWhisperer userInputMessage to one or more OpenAI messages.
 *
 * A user turn can contain:
 *   - plain text content           → { role:"user", content }
 *   - images (multimodal)          → text + image_url blocks inside content[]
 *   - toolResults only             → one { role:"tool", tool_call_id, content } per result
 *   - text + images                → one user message with mixed content[]
 *   - text + toolResults + images  → tool messages first, then a user message
 *                                    with text + image_url blocks
 *
 * Note: CodeWhisperer puts `images` directly on userInputMessage (NOT inside
 * userInputMessageContext), matching the native Kiro IDE format.
 */
function convertUserInputMessage(uim) {
  const out = [];
  const toolResults = uim.userInputMessageContext?.toolResults || [];
  const images = Array.isArray(uim.images) ? uim.images : [];

  // Emit one "tool" message per tool result (OpenAI multi-tool format)
  for (const tr of toolResults) {
    const text = (tr.content || []).map(c => c.text || "").join("\n");
    out.push({
      role: "tool",
      tool_call_id: tr.toolUseId || "",
      content: text,
    });
  }

  // Build the user message. If images are present we MUST switch to the
  // content[] array form so multimodal BYOK models (Claude, GPT-4o, ...) can
  // see the images.
  const text = (uim.content || "").trim();
  const imageBlocks = images
    .map(convertKiroImageToOpenAI)
    .filter(Boolean);

  if (imageBlocks.length > 0) {
    const content = [];
    if (text) content.push({ type: "text", text });
    content.push(...imageBlocks);
    // Always emit a user message when images exist, even if text is empty.
    out.push({ role: "user", content });
  } else if (text || toolResults.length === 0) {
    out.push({ role: "user", content: text });
  }

  return out;
}

/**
 * Convert a CodeWhisperer assistantResponseMessage to an OpenAI assistant message.
 */
function convertAssistantResponseMessage(arm) {
  const toolUses = arm.toolUses || [];

  if (toolUses.length > 0) {
    return {
      role: "assistant",
      content: arm.content || null,
      tool_calls: toolUses.map(tu => ({
        id: tu.toolUseId || `call_${Date.now()}`,
        type: "function",
        function: {
          name: tu.name || "",
          arguments: safeArgsString(tu.input),
        },
      })),
    };
  }

  return { role: "assistant", content: arm.content || "" };
}

/**
 * Convert AWS CodeWhisperer conversationState to an OpenAI messages array.
 */
function codeWhispererToMessages(body) {
  const cs = body.conversationState || {};
  const history = cs.history || [];
  const currentMsg = cs.currentMessage;
  const messages = [];

  for (const item of history) {
    if (item.userInputMessage) {
      messages.push(...convertUserInputMessage(item.userInputMessage));
    } else if (item.assistantResponseMessage) {
      messages.push(convertAssistantResponseMessage(item.assistantResponseMessage));
    }
  }

  if (currentMsg?.userInputMessage) {
    messages.push(...convertUserInputMessage(currentMsg.userInputMessage));
  }

  return messages;
}

/**
 * Extract tool definitions from a CodeWhisperer request and convert to OpenAI format.
 */
function extractTools(body) {
  const cs = body.conversationState || {};
  const fromCurrent = cs.currentMessage?.userInputMessage?.userInputMessageContext?.tools || [];
  const fromHistory = cs.history?.find(h => h.userInputMessage?.userInputMessageContext?.tools)
    ?.userInputMessage?.userInputMessageContext?.tools || [];
  const cwTools = fromCurrent.length > 0 ? fromCurrent : fromHistory;

  if (!cwTools.length) return [];

  return cwTools.map(item => {
    const spec = item.toolSpecification || item;
    return {
      type: "function",
      function: {
        name: spec.name || "",
        description: spec.description || `Tool: ${spec.name || "unknown"}`,
        parameters: spec.inputSchema?.json || { type: "object", properties: {}, required: [] },
      },
    };
  });
}

// ─── OpenAI SSE → EventStream binary conversion ───────────────────────────────

function convertOpenAIToKiro(chunk, state) {
  if (!chunk) {
    if (state.finishSent) return null;
    if (state.inThink && state.thinkBuf) {
      state.inThink = false;
      const thinking = state.thinkBuf;
      state.thinkBuf = "";
      return buildEventStreamFrame("reasoningContentEvent", {
        content: thinking,
        modelId: state.modelId || "kiro-unknown"
      });
    }
    return buildEventStreamFrame("messageStopEvent", {});
  }

  const frames = [];
  const choice = chunk.choices?.[0];
  const delta = choice?.delta || {};

  if (!state.modelId && chunk.model) {
    state.modelId = chunk.model;
  }
  const modelId = state.modelId || "unknown";

  if (chunk.usage) {
    state.usage = chunk.usage;
  }

  if (delta.tool_calls) {
    state.hasToolCalls = true;
    for (const tc of delta.tool_calls) {
      const idx = tc.index ?? 0;

      if (tc.id && tc.function?.name && !state.toolCallInit[idx]) {
        state.toolCallInit[idx] = { id: tc.id, name: tc.function.name };
        dbg(`toolUseEvent init: ${tc.function.name} (${tc.id})`);
        frames.push(buildEventStreamFrame("toolUseEvent", {
          name: tc.function.name,
          toolUseId: tc.id
        }));
      }

      if (tc.function?.arguments) {
        const init = state.toolCallInit[idx];
        dbg(`toolUseEvent fragment: ${tc.function.arguments.slice(0, 100)}`);
        frames.push(buildEventStreamFrame("toolUseEvent", {
          input: tc.function.arguments,
          name: init?.name || tc.function?.name || "",
          toolUseId: init?.id || tc.id || ""
        }));
      }
    }
  }

  if (delta.reasoning_content) {
    frames.push(buildEventStreamFrame("reasoningContentEvent", {
      content: delta.reasoning_content,
      modelId
    }));
  }

  if (delta.content) {
    const { thinking, text } = extractThinking(delta.content, state);

    if (thinking) {
      frames.push(buildEventStreamFrame("reasoningContentEvent", {
        content: thinking,
        modelId
      }));
    }

    if (text) {
      frames.push(buildEventStreamFrame("assistantResponseEvent", {
        content: text,
        modelId
      }));
    }
  }

  if (choice?.finish_reason) {
    const finishFrames = emitFinish(state);
    if (finishFrames) {
      frames.push(...(Array.isArray(finishFrames) ? finishFrames : [finishFrames]));
    }
  }

  if (frames.length === 0) return null;
  return frames.length === 1 ? frames[0] : frames;
}

function emitFinish(state) {
  const frames = [];

  if (state.hasToolCalls) {
    for (const idx of Object.keys(state.toolCallInit).sort()) {
      const tc = state.toolCallInit[idx];
      frames.push(buildEventStreamFrame("toolUseEvent", {
        name: tc.name,
        stop: true,
        toolUseId: tc.id
      }));
    }
  } else {
    frames.push(buildEventStreamFrame("messageStopEvent", {}));
  }
  state.finishSent = true;

  if (state.usage) {
    frames.push(buildEventStreamFrame("usageEvent", {
      inputTokens: state.usage.prompt_tokens || 0,
      outputTokens: state.usage.completion_tokens || 0
    }));
  }

  state.toolCallInit = {};
  return frames.length > 0 ? frames : null;
}

// ─── MITM intercept entry point ───────────────────────────────────────────────
async function intercept(req, res, bodyBuffer, mappedModel) {
  try {
    if (isBinaryEventStream(bodyBuffer)) {
      throw new Error(`Binary EventStream format detected (${bodyBuffer.length}B) - request should use passthrough instead of intercept`);
    }

    const body = JSON.parse(bodyBuffer.toString());

    const messages = codeWhispererToMessages(body);
    if (messages.length === 0) {
      throw new Error("codeWhispererToMessages produced 0 messages — check request body");
    }

    const tools = extractTools(body);

    const openaiBody = {
      model: mappedModel,
      messages,
      stream: true,
      ...(tools.length > 0 && { tools, tool_choice: "auto" }),
    };

    const routerRes = await fetchRouter(openaiBody, "/v1/chat/completions", req.headers);

    const state = initKiroState(mappedModel);

    await pipeTransformedEventStream(routerRes, res, convertOpenAIToKiro, state);
  } catch (error) {
    err(`[Kiro MITM] Request processing failed: ${error.message}`);
    if (!res.headersSent) {
      res.writeHead(500, { "Content-Type": "application/json" });
    }
    res.end(JSON.stringify({
      error: {
        message: error.message,
        type: "mitm_error",
        handler: "kiro"
      }
    }));
  }
}

function isBinaryEventStream(buffer) {
  if (!buffer || buffer.length < 12) return false;
  const totalLen = buffer.readUInt32BE(0);
  const headersLen = buffer.readUInt32BE(4);
  return totalLen > 12 && totalLen < 1000000 && headersLen < totalLen - 12;
}

module.exports = { intercept };
