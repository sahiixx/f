import { WorkflowEntrypoint, tracing } from "cloudflare:workers";

const WORKERS_AI_MODELS = [
  "@cf/zai-org/glm-4.7-flash",
  "@cf/zai-org/glm-5.2",
  "@cf/moonshotai/kimi-k2.6",
  "@cf/google/gemma-4-26b-a4b-it",
  "@cf/qwen/qwen3-30b-a3b-fp8",
  "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
];

const OMNIROUTE_FALLBACK = "http://localhost:20128/api/v1";

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function isWorkersAiModel(model) {
  return model.startsWith("@cf/");
}

async function workersAiChat(env, model, messages, maxTokens) {
  const out = await env.AI.run(model, {
    messages: messages.map((m) => ({ role: m.role, content: m.content })),
    stream: false,
    ...(maxTokens ? { max_tokens: maxTokens } : {}),
  });
  console.log("Workers AI raw response:", JSON.stringify(out).slice(0, 500));
  const content = out?.response ?? out?.choices?.[0]?.message?.content ?? out?.content ?? "";
  const usage = {
    prompt_tokens: out?.usage?.input_tokens ?? out?.usage?.prompt_tokens ?? 0,
    completion_tokens: out?.usage?.output_tokens ?? out?.usage?.completion_tokens ?? 0,
    total_tokens: out?.usage?.total_tokens ?? 0,
  };
  return { content, usage };
}

async function omniRouteChat(model, messages, maxTokens) {
  const base = (envVars?.OMNIROUTE_BASE_URL || OMNIROUTE_FALLBACK).replace(/\/+$/, "");
  const resp = await fetch(`${base}/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model,
      messages,
      max_tokens: maxTokens ?? 512,
      stream: false,
    }),
  });
  if (!resp.ok) {
    const err = await resp.text().catch(() => "unknown");
    throw new Error(`OmniRoute ${resp.status}: ${err.slice(0, 200)}`);
  }
  const data = await resp.json();
  const choice = data?.choices?.[0]?.message;
  return {
    content: choice?.content ?? "",
    usage: {
      prompt_tokens: data?.usage?.prompt_tokens ?? 0,
      completion_tokens: data?.usage?.completion_tokens ?? 0,
      total_tokens: data?.usage?.total_tokens ?? 0,
    },
  };
}

let envVars = null;

// ── Minimal MCP server (JSON-RPC 2.0, Streamable HTTP) ─────────────────────
// Hand-rolled so it runs inside a Cloudflare Worker with no external MCP dep
// (fastmcp's published builds don't expose a Worker fetch handler). Speaks the
// 2024-11-05 protocol the `mcp` Python SDK uses over Streamable HTTP.
const MCP_PROTOCOL = "2024-11-05";

const MCP_TOOLS = [
  {
    name: "chat_completion",
    description: "Run a chat completion using Workers AI models or OmniRoute fallback. Returns OpenAI-compatible response.",
    inputSchema: {
      type: "object",
      properties: {
        model: { type: "string", description: "Model ID (e.g. @cf/zai-org/glm-4.7-flash for Workers AI, auto/best-fast for OmniRoute)" },
        messages: {
          type: "array",
          items: { type: "object", properties: { role: { type: "string", enum: ["system", "user", "assistant"] }, content: { type: "string" } }, required: ["role", "content"] },
        },
        max_tokens: { type: "number" },
        stream: { type: "boolean", default: false },
      },
      required: ["model", "messages"],
    },
  },
  {
    name: "list_models",
    description: "List all available AI models (Workers AI + OmniRoute).",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "workflow_run",
    description: "Start an async workflow for durable AI execution.",
    inputSchema: {
      type: "object",
      properties: {
        model: { type: "string" },
        messages: {
          type: "array",
          items: { type: "object", properties: { role: { type: "string", enum: ["system", "user", "assistant"] }, content: { type: "string" } }, required: ["role", "content"] },
        },
        maxTokens: { type: "number" },
      },
    },
  },
];

async function mcpHandleTool(name, args) {
  if (name === "chat_completion") {
    const { model, messages, max_tokens, stream } = args;
    let result;
    if (isWorkersAiModel(model)) result = await workersAiChat(envVars, model, messages, max_tokens);
    else result = await omniRouteChat(model, messages, max_tokens);
    if (result.error) return { content: [{ type: "text", text: `Error: ${result.error}` }], isError: true };
    return { content: [{ type: "text", text: JSON.stringify({
      id: `chatcmpl-${crypto.randomUUID()}`, object: "chat.completion", model,
      choices: [{ index: 0, message: { role: "assistant", content: result.content }, finish_reason: "stop" }], usage: result.usage,
    }) }] };
  }
  if (name === "list_models") {
    const remote = envVars?.OMNIROUTE_BASE_URL || OMNIROUTE_FALLBACK;
    let remoteModels = [];
    try {
      const r = await fetch(`${remote}/models`, { signal: AbortSignal.timeout(3000) });
      const data = await r.json();
      remoteModels = (data?.data || data || []).map((m) => ({ id: m.id, object: "model", owned_by: "omniroute" }));
    } catch {}
    const localModels = WORKERS_AI_MODELS.map((id) => ({ id, object: "model", owned_by: "workers-ai" }));
    return { content: [{ type: "text", text: JSON.stringify({ object: "list", data: [...localModels, ...remoteModels] }) }] };
  }
  if (name === "workflow_run") {
    const { model, messages, maxTokens } = args;
    const instance = await envVars.MY_WORKFLOW.create({
      params: { model: model || "@cf/zai-org/glm-4.7-flash", messages: messages || [{ role: "user", content: "hello" }], maxTokens: maxTokens || 128 },
    });
    return { content: [{ type: "text", text: JSON.stringify({ id: instance.id, status: await instance.status() }) }] };
  }
  throw new Error(`Unknown tool: ${name}`);
}

function jsonRpc(id, result) { return { jsonrpc: "2.0", id, result }; }
function jsonRpcError(id, code, message) { return { jsonrpc: "2.0", id, error: { code, message } }; }

async function mcpHandler(req, env) {
  envVars = env;
  const ct = req.headers.get("content-type") || "";
  if (!ct.includes("application/json")) {
    return new Response("MCP endpoint expects JSON", { status: 415 });
  }
  let body;
  try { body = await req.json(); } catch { return new Response("Invalid JSON", { status: 400 }); }

  // Batch support (array of requests)
  const batch = Array.isArray(body) ? body : [body];
  const responses = [];
  for (const msg of batch) {
    const id = msg.id ?? null;
    try {
      switch (msg.method) {
        case "initialize":
          responses.push(jsonRpc(id, {
            protocolVersion: MCP_PROTOCOL,
            capabilities: { tools: {} },
            serverInfo: { name: "f-worker-ai", version: "0.1.0" },
          }));
          break;
        case "notifications/initialized":
        case "ping":
          if (msg.method === "ping") responses.push(jsonRpc(id, {}));
          break;
        case "tools/list":
          responses.push(jsonRpc(id, { tools: MCP_TOOLS }));
          break;
        case "tools/call": {
          const out = await mcpHandleTool(msg.params.name, msg.params.arguments || {});
          responses.push(jsonRpc(id, out));
          break;
        }
        default:
          responses.push(jsonRpcError(id, -32601, `Method not found: ${msg.method}`));
      }
    } catch (e) {
      responses.push(jsonRpcError(id, -32603, e.message));
    }
  }
  const payload = Array.isArray(body) ? responses : responses[0];
  const json = JSON.stringify(payload);

  // MCP Streamable HTTP: respond with SSE when the client accepts it.
  const accept = req.headers.get("accept") || "";
  if (accept.includes("text/event-stream")) {
    const sse = `event: message\ndata: ${json}\n\n`;
    return new Response(sse, {
      status: 200,
      headers: {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        "Access-Control-Allow-Origin": "*",
      },
    });
  }
  return new Response(json, {
    status: 200,
    headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" },
  });
}

export class MyWorkflow extends WorkflowEntrypoint {
  async run(event, step) {
    const { model, messages, maxTokens } = event.payload;
    const result = await step.do("chat completion", async () => {
      try {
        if (isWorkersAiModel(model)) {
          return await workersAiChat(this.env, model, messages, maxTokens);
        }
        return await omniRouteChat(model, messages, maxTokens);
      } catch (e) {
        return { error: e.message };
      }
    });
    return result;
  }
}

export default {
  async fetch(req, env, ctx) {
    envVars = env;
    const url = new URL(req.url);

    if (url.pathname === "/health" || url.pathname === "/") {
      return json({ status: "ok", name: "f", version: "0.1.0" });
    }

    if (url.pathname === "/v1/models") {
      const remote = env.OMNIROUTE_BASE_URL || OMNIROUTE_FALLBACK;
      let remoteModels = [];
      try {
        const r = await fetch(`${remote}/models`, { signal: AbortSignal.timeout(3000) });
        const data = await r.json();
        remoteModels = (data?.data || data || []).map((m) => ({
          id: m.id,
          object: "model",
          owned_by: "omniroute",
        }));
      } catch {}
      const localModels = WORKERS_AI_MODELS.map((id) => ({
        id,
        object: "model",
        owned_by: "workers-ai",
      }));
      return json({ object: "list", data: [...localModels, ...remoteModels] });
    }

    if (url.pathname === "/v1/chat/completions") {
      let body;
      try {
        body = await req.json();
      } catch {
        return json({ error: "Invalid JSON body" }, 400);
      }
      const { model, messages, max_tokens, stream } = body;
      if (!model || !messages) {
        return json({ error: "model and messages required" }, 400);
      }

      if (stream) {
        return handleStreaming(env, model, messages, max_tokens);
      }

      return tracing.enterSpan("chat.completion", async (span) => {
        span.setAttribute("model", model);
        try {
          let result;
          if (isWorkersAiModel(model)) {
            result = await workersAiChat(env, model, messages, max_tokens);
          } else {
            result = await omniRouteChat(model, messages, max_tokens);
          }
          if (result.error) {
            return json({ error: result.error }, 502);
          }
          return json({
            id: `chatcmpl-${crypto.randomUUID()}`,
            object: "chat.completion",
            model,
            choices: [{ index: 0, message: { role: "assistant", content: result.content }, finish_reason: "stop" }],
            usage: result.usage,
          });
        } catch (e) {
          return json({ error: e.message }, 502);
        }
      });
    }

    if (url.pathname.startsWith("/workflow")) {
      const instance = await env.MY_WORKFLOW.create({
        params: { model: url.searchParams.get("model") || "@cf/zai-org/glm-4.7-flash", messages: [{ role: "user", content: "hello" }], maxTokens: 128 },
      });
      return json({ id: instance.id, status: await instance.status() });
    }

    // Mount MCP server on /mcp (hand-rolled Streamable HTTP JSON-RPC)
    if (url.pathname.startsWith("/mcp")) {
      return mcpHandler(req, env);
    }

    return new Response("Not Found", { status: 404 });
  },
};

async function handleStreaming(env, model, messages, maxTokens) {
  const { ReadableStream } = globalThis;
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    async start(controller) {
      try {
        const id = `chatcmpl-${crypto.randomUUID()}`;
        controller.enqueue(encoder.encode(`data: ${JSON.stringify({ id, object: "chat.completion.chunk", model, choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }] })}\n\n`));
        if (isWorkersAiModel(model)) {
          const out = await env.AI.run(model, {
            messages: messages.map((m) => ({ role: m.role, content: m.content })),
            stream: true,
            ...(maxTokens ? { max_tokens: maxTokens } : {}),
          });
          for await (const chunk of out) {
            const text = chunk?.response ?? chunk?.choices?.[0]?.delta?.content ?? "";
            if (text) {
              controller.enqueue(encoder.encode(`data: ${JSON.stringify({ id, object: "chat.completion.chunk", model, choices: [{ index: 0, delta: { content: text }, finish_reason: null }] })}\n\n`));
            }
          }
        } else {
          const base = (env.OMNIROUTE_BASE_URL || OMNIROUTE_FALLBACK).replace(/\/+$/, "");
          const resp = await fetch(`${base}/chat/completions`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ model, messages, max_tokens: maxTokens ?? 512, stream: true }),
          });
          if (!resp.ok) {
            controller.enqueue(encoder.encode(`data: ${JSON.stringify({ error: `OmniRoute ${resp.status}` })}\n\n`));
          } else {
            const reader = resp.body.getReader();
            const decoder = new TextDecoder();
            while (true) {
              const { done, value } = await reader.read();
              if (done) break;
              controller.enqueue(value);
            }
          }
        }
        controller.enqueue(encoder.encode(`data: ${JSON.stringify({ id, object: "chat.completion.chunk", model, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`));
        controller.enqueue(encoder.encode("data: [DONE]\n\n"));
      } catch (e) {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify({ error: e.message })}\n\n`));
      }
      controller.close();
    },
  });
  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    },
  });
}
