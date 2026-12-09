/**
 * OpenAIWorkersAI - Full OpenAI-Compatible Cloudflare Workers AI Gateway
 * Supports:
 *  - POST /v1/chat/completions (Text, Reasoning/Thinking control, Vision/Multimodal, Tools, Streaming SSE, Decision/Classification/Translation bridge)
 *  - POST /v1/embeddings (BGE-M3, Qwen3-Embedding, EmbeddingGemma-2, BGE-en)
 *  - POST /v1/images/generations (Flux-1-Schnell, Flux-2-Klein-4B/9B, Flux-2-Dev, Leonardo Phoenix/Lucid-Origin; b64_json & KV-hosted URL)
 *  - POST /v1/audio/transcriptions (Whisper, Whisper-Large-V3-Turbo, Deepgram Nova-3)
 *  - POST /v1/audio/speech (Deepgram Aura TTS)
 *  - POST /v1/run/:model+ (Universal raw Workers AI pass-through for Clairic, Clef, ResNet-50, Reranker, etc.)
 *  - GET  /v1/models (Live Cloudflare catalog + convenience aliases)
 *  - POST /telegram/webhook (Rich Telegram Admin Panel with Tehran Jalali timestamps)
 */

import { handleTelegramWebhook, sendPushNotification } from "./telegram.js";
import { formatTehranTime, recordRequest } from "./telemetry.js";

const MODEL_ALIASES = {
  "gpt-4o": "@cf/google/gemma-4-26b-a4b-it",
  "gpt-4o-mini": "@cf/aisingapore/gemma-sea-lion-v4-27b-it",
  "gpt-4.1": "@cf/qwen/qwen3.8-27b",
  "gpt-4.1-mini": "@cf/zai-org/glm-4.7-flash",
  "gpt-3.5-turbo": "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
  "o3-mini": "@cf/openai/gpt-oss-120b",
  "gemma-4": "@cf/google/gemma-4-26b-a4b-it",
  "sealion": "@cf/aisingapore/gemma-sea-lion-v4-27b-it",
  "qwen-3.8": "@cf/qwen/qwen3.8-27b",
  "llama-4-scout": "@cf/meta/llama-4-scout-17b-16e-instruct",
  "llama-3.3-70b": "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
  "glm-4.7-flash": "@cf/zai-org/glm-4.7-flash",
  "moondream": "@cf/moondream/moondream3.1-9B-A2B",
  "clairic": "@cf/cloudflare/clairic-flash",
  "clef": "@cf/cloudflare/clef-flash",
  "text-embedding-3-large": "@cf/baai/bge-m3",
  "text-embedding-3-small": "@cf/qwen/qwen3-embedding-0.6b",
  "bge-m3": "@cf/baai/bge-m3",
  "dall-e-3": "@cf/black-forest-labs/flux-1-schnell",
  "flux": "@cf/black-forest-labs/flux-1-schnell",
  "flux-2": "@cf/black-forest-labs/flux-2-klein-4b",
  "whisper-1": "@cf/openai/whisper-large-v3-turbo",
  "tts-1": "@cf/deepgram/aura-2-en",
};

function corsHeaders(origin = "*") {
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Requested-With, x-api-key, api-key",
  };
}

function jsonResponse(data, status = 200, origin = "*") {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...corsHeaders(origin),
    },
  });
}

function errorResponse(message, status = 400, type = "invalid_request_error", origin = "*") {
  return jsonResponse({ error: { message, type, code: status } }, status, origin);
}

function authenticate(request, env) {
  const expected = env.API_KEY;
  if (!expected) return false;
  const authHeader = request.headers.get("Authorization") || "";
  if (authHeader.startsWith("Bearer ")) {
    return authHeader.slice(7).trim() === expected;
  }
  const xKey = request.headers.get("x-api-key") || request.headers.get("api-key") || "";
  return xKey.trim() === expected;
}

function resolveModel(requested, fallback) {
  if (!requested) return fallback;
  const m = String(requested).trim();
  if (MODEL_ALIASES[m]) return MODEL_ALIASES[m];
  return m;
}

function arrayBufferToBase64(buf) {
  const bytes = new Uint8Array(buf);
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function base64ToUint8Array(b64) {
  const clean = b64.includes(",") ? b64.split(",")[1] : b64;
  const bin = atob(clean);
  const arr = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
  return arr;
}

async function normalizeMessagesForVision(messages) {
  const out = [];
  const extractedImages = [];

  for (const msg of messages) {
    if (!Array.isArray(msg.content)) {
      out.push(msg);
      continue;
    }
    const newParts = [];
    for (const part of msg.content) {
      if (part.type === "image_url" && part.image_url?.url) {
        let url = part.image_url.url;
        if (url.startsWith("http://") || url.startsWith("https://")) {
          const imgResp = await fetch(url);
          if (!imgResp.ok) throw new Error(`Failed to fetch image URL: ${imgResp.status}`);
          const mime = imgResp.headers.get("content-type") || "image/jpeg";
          const buf = await imgResp.arrayBuffer();
          const b64 = arrayBufferToBase64(buf);
          url = `data:${mime};base64,${b64}`;
          extractedImages.push(new Uint8Array(buf));
        } else if (url.startsWith("data:")) {
          extractedImages.push(base64ToUint8Array(url));
        }
        newParts.push({ type: "image_url", image_url: { url } });
      } else {
        newParts.push(part);
      }
    }
    out.push({ ...msg, content: newParts });
  }

  return { messages: out, extractedImages };
}

function extractTextFromMessages(messages) {
  const lastUser = [...messages].reverse().find((m) => m.role === "user") || messages[messages.length - 1];
  if (!lastUser) return "";
  if (typeof lastUser.content === "string") return lastUser.content;
  if (Array.isArray(lastUser.content)) {
    return lastUser.content
      .filter((p) => p.type === "text")
      .map((p) => p.text)
      .join("\n");
  }
  return JSON.stringify(lastUser.content);
}

function parseJsonSafe(str) {
  try {
    return JSON.parse(str);
  } catch {
    return null;
  }
}

function logAndNotify(ctx, env, entry) {
  ctx.waitUntil(
    recordRequest(env, entry)
      .then(() => sendPushNotification(env, entry))
      .catch((e) => console.error("Telemetry error:", e))
  );
}

async function handleModels(env, origin) {
  const cacheKey = "cache:cf_models_v1";
  let liveModels = env.STATS_KV ? await env.STATS_KV.get(cacheKey, "json") : null;

  if (!liveModels && env.CF_ACCOUNT_ID && env.CF_API_TOKEN) {
    try {
      const r = await fetch(
        `https://api.cloudflare.com/client/v4/accounts/${env.CF_ACCOUNT_ID}/ai/models/search?per_page=100`,
        { headers: { Authorization: `Bearer ${env.CF_API_TOKEN}` } }
      );
      const j = await r.json();
      if (j.success && Array.isArray(j.result)) {
        liveModels = j.result.map((m) => ({
          id: m.name,
          object: "model",
          created: 1730000000,
          owned_by: "cloudflare-workers-ai",
          task: m.task?.name || "Unknown",
          description: m.description || "",
        }));
        if (env.STATS_KV) {
          await env.STATS_KV.put(cacheKey, JSON.stringify(liveModels), { expirationTtl: 900 });
        }
      }
    } catch {
      liveModels = null;
    }
  }

  const aliasEntries = Object.entries(MODEL_ALIASES).map(([alias, target]) => ({
    id: alias,
    object: "model",
    created: 1730000000,
    owned_by: `alias -> ${target}`,
  }));

  const data = liveModels ? [...liveModels, ...aliasEntries] : aliasEntries;
  return jsonResponse({ object: "list", data }, 200, origin);
}

async function handleChatCompletions(request, env, ctx, origin) {
  const t0 = Date.now();
  let body;
  try {
    body = await request.json();
  } catch {
    return errorResponse("Invalid JSON body", 400, "invalid_request_error", origin);
  }

  const model = resolveModel(body.model, env.DEFAULT_CHAT_MODEL || "@cf/google/gemma-4-26b-a4b-it");
  const rawMessages = body.messages;
  if (!Array.isArray(rawMessages) || rawMessages.length === 0) {
    return errorResponse("Field 'messages' array is required.", 400, "invalid_request_error", origin);
  }

  const stream = Boolean(body.stream);
  let normalizedMessages = rawMessages;
  let extractedImages = [];

  try {
    const norm = await normalizeMessagesForVision(rawMessages);
    normalizedMessages = norm.messages;
    extractedImages = norm.extractedImages;
  } catch (err) {
    return errorResponse(err.message, 400, "invalid_request_error", origin);
  }

  try {
    // Special task bridges inside /v1/chat/completions for Decision / Classification / Translation / Moondream
    if (
      model.includes("clairic") ||
      model.includes("clef") ||
      model.includes("distilbert") ||
      model.includes("reranker") ||
      model.includes("m2m100") ||
      model.includes("moondream") ||
      model.includes("resnet")
    ) {
      const promptText = extractTextFromMessages(normalizedMessages);
      const parsed = parseJsonSafe(promptText);
      let aiPayload = {};

      if (model.includes("clairic")) {
        const subModel = model.includes("flash") ? "clairic-flash" : "clairic";
        aiPayload = parsed && parsed.fields
          ? { model: subModel, ...parsed }
          : {
              model: subModel,
              state: body.state || promptText,
              fields: body.fields || { answer: { type: "text", description: "Answer or decision based on the state" } },
            };
      } else if (model.includes("clef")) {
        const subModel = model.includes("flash") ? "clef-flash" : model.includes("omni") ? "clef-omni" : "clef";
        aiPayload = parsed && parsed.questions
          ? { model: subModel, ...parsed }
          : {
              model: subModel,
              state: body.state || promptText,
              questions: body.questions || {
                decision: { type: "noul", instructions: "Is the statement true, approved, or positive?" },
              },
            };
      } else if (model.includes("moondream")) {
        aiPayload = {
          task: body.task || "query",
          question: promptText || "Describe this image.",
          ...(extractedImages[0] ? { image: Array.from(extractedImages[0]) } : {}),
        };
      } else if (model.includes("resnet")) {
        if (!extractedImages[0]) throw new Error("Image is required for ResNet classification.");
        aiPayload = { image: Array.from(extractedImages[0]) };
      } else if (model.includes("distilbert")) {
        aiPayload = { text: promptText };
      } else if (model.includes("reranker")) {
        aiPayload = parsed && parsed.contexts ? parsed : { query: promptText, contexts: body.contexts || [] };
      } else if (model.includes("m2m100")) {
        aiPayload = parsed && parsed.target_lang ? parsed : {
          text: promptText,
          source_lang: body.source_lang || "en",
          target_lang: body.target_lang || "fa",
        };
      }

      const aiRes = await env.AI.run(model, aiPayload);
      const latencyMs = Date.now() - t0;
      const content = typeof aiRes === "string" ? aiRes : JSON.stringify(aiRes, null, 2);

      logAndNotify(ctx, env, {
        timestamp: t0,
        endpoint: "/v1/chat/completions",
        model,
        status: 200,
        latencyMs,
        promptTokens: Math.round(promptText.length / 4),
        completionTokens: Math.round(content.length / 4),
      });

      return jsonResponse(
        {
          id: `chatcmpl-${t0}`,
          object: "chat.completion",
          created: Math.floor(t0 / 1000),
          model,
          choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
          usage: {
            prompt_tokens: Math.round(promptText.length / 4),
            completion_tokens: Math.round(content.length / 4),
            total_tokens: Math.round((promptText.length + content.length) / 4),
          },
        },
        200,
        origin
      );
    }

    // Fast REST path for thinking-enabled models when chat_template_kwargs is used (env.AI.run strips chat_template_kwargs)
    const needsTemplateKwargs =
      body.chat_template_kwargs ||
      (!body.reasoning_effort && (model.includes("gemma-4") || model.includes("glm-4.7") || model.includes("qwen3.8")));

    if (needsTemplateKwargs && env.CF_ACCOUNT_ID && env.CF_API_TOKEN) {
      const cfPayload = {
        model,
        messages: normalizedMessages,
        max_tokens: body.max_tokens || body.max_completion_tokens || 1024,
        stream,
        ...(body.temperature !== undefined ? { temperature: body.temperature } : {}),
        ...(body.top_p !== undefined ? { top_p: body.top_p } : {}),
        ...(body.tools ? { tools: body.tools } : {}),
        ...(body.tool_choice ? { tool_choice: body.tool_choice } : {}),
        ...(body.response_format ? { response_format: body.response_format } : {}),
        chat_template_kwargs: body.chat_template_kwargs || { enable_thinking: false },
      };

      const cfResp = await fetch(
        `https://api.cloudflare.com/client/v4/accounts/${env.CF_ACCOUNT_ID}/ai/v1/chat/completions`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${env.CF_API_TOKEN}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(cfPayload),
        }
      );

      if (stream) {
        if (!cfResp.ok) {
          const errTxt = await cfResp.text();
          throw new Error(`CF Stream HTTP ${cfResp.status}: ${errTxt}`);
        }
        const latencyMs = Date.now() - t0;
        logAndNotify(ctx, env, {
          timestamp: t0,
          endpoint: "/v1/chat/completions",
          model,
          status: 200,
          latencyMs,
          stream: true,
        });
        return new Response(cfResp.body, {
          headers: {
            "Content-Type": "text/event-stream; charset=utf-8",
            "Cache-Control": "no-cache",
            Connection: "keep-alive",
            ...corsHeaders(origin),
          },
        });
      }

      const cfJson = await cfResp.json();
      const latencyMs = Date.now() - t0;
      if (!cfResp.ok || cfJson.success === false) {
        const msg = cfJson?.errors?.[0]?.message || cfJson?.error?.message || `HTTP ${cfResp.status}`;
        throw new Error(msg);
      }

      const u = cfJson.usage || {};
      logAndNotify(ctx, env, {
        timestamp: t0,
        endpoint: "/v1/chat/completions",
        model,
        status: 200,
        latencyMs,
        promptTokens: u.prompt_tokens || 0,
        completionTokens: u.completion_tokens || 0,
        stream: false,
      });
      return jsonResponse(cfJson, 200, origin);
    }

    // Standard / Vision / Reasoning Chat Completions via env.AI.run
    const aiInput = {
      messages: normalizedMessages,
      max_tokens: body.max_tokens || body.max_completion_tokens || 1024,
      ...(body.temperature !== undefined ? { temperature: body.temperature } : {}),
      ...(body.top_p !== undefined ? { top_p: body.top_p } : {}),
      ...(body.tools ? { tools: body.tools } : {}),
      ...(body.tool_choice ? { tool_choice: body.tool_choice } : {}),
      ...(body.response_format ? { response_format: body.response_format } : {}),
      ...(body.reasoning_effort ? { reasoning_effort: body.reasoning_effort } : {}),
    };

    // Thinking toggle support: honor explicit chat_template_kwargs or default off for Gemma4/GLM4.7/Qwen3.8 unless reasoning_effort requested
    if (body.chat_template_kwargs) {
      aiInput.chat_template_kwargs = body.chat_template_kwargs;
    } else if (
      !body.reasoning_effort &&
      (model.includes("gemma-4") || model.includes("glm-4.7") || model.includes("qwen3.8"))
    ) {
      aiInput.chat_template_kwargs = { enable_thinking: false };
    }

    if (stream) {
      const aiStream = await env.AI.run(model, { ...aiInput, stream: true });
      const { readable, writable } = new TransformStream();
      const writer = writable.getWriter();
      const encoder = new TextEncoder();
      const decoder = new TextDecoder();

      ctx.waitUntil(
        (async () => {
          let buffer = "";
          let completionChars = 0;
          const reader = aiStream.getReader();
          try {
            while (true) {
              const { done, value } = await reader.read();
              if (done) break;
              buffer += decoder.decode(value, { stream: true });
              const lines = buffer.split("\n");
              buffer = lines.pop() || "";

              for (const line of lines) {
                const trimmed = line.trim();
                if (!trimmed.startsWith("data:")) continue;
                const payloadStr = trimmed.slice(5).trim();
                if (payloadStr === "[DONE]") {
                  continue;
                }
                const parsed = parseJsonSafe(payloadStr);
                if (!parsed) continue;

                // If Cloudflare already emits OpenAI chunk format, normalize id/model and pass through
                if (Array.isArray(parsed.choices)) {
                  if (parsed.choices.length === 0) continue;
                  const deltaContent = parsed.choices[0]?.delta?.content || "";
                  completionChars += deltaContent.length;
                  const outChunk = {
                    id: `chatcmpl-${t0}`,
                    object: "chat.completion.chunk",
                    created: Math.floor(t0 / 1000),
                    model,
                    choices: parsed.choices,
                  };
                  await writer.write(encoder.encode(`data: ${JSON.stringify(outChunk)}\n\n`));
                } else if (parsed.response !== undefined) {
                  completionChars += String(parsed.response).length;
                  const outChunk = {
                    id: `chatcmpl-${t0}`,
                    object: "chat.completion.chunk",
                    created: Math.floor(t0 / 1000),
                    model,
                    choices: [{ index: 0, delta: { content: parsed.response }, finish_reason: null }],
                  };
                  await writer.write(encoder.encode(`data: ${JSON.stringify(outChunk)}\n\n`));
                }
              }
            }
            await writer.write(encoder.encode("data: [DONE]\n\n"));
          } catch (e) {
            console.error("SSE stream error:", e);
          } finally {
            await writer.close();
            const latencyMs = Date.now() - t0;
            await recordRequest(env, {
              timestamp: t0,
              endpoint: "/v1/chat/completions",
              model,
              status: 200,
              latencyMs,
              stream: true,
              promptTokens: Math.round(JSON.stringify(normalizedMessages).length / 4),
              completionTokens: Math.round(completionChars / 4),
            });
          }
        })()
      );

      return new Response(readable, {
        headers: {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
          ...corsHeaders(origin),
        },
      });
    }

    // Non-streaming
    const aiResult = await env.AI.run(model, aiInput);
    const latencyMs = Date.now() - t0;

    let messageObj = { role: "assistant", content: "" };
    let finishReason = "stop";
    let usageObj = aiResult?.usage || null;

    if (typeof aiResult === "string") {
      messageObj.content = aiResult;
    } else if (aiResult?.choices?.[0]) {
      const ch = aiResult.choices[0];
      messageObj = {
        role: ch.message?.role || "assistant",
        content: ch.message?.content ?? ch.text ?? "",
        ...(ch.message?.reasoning_content ? { reasoning_content: ch.message.reasoning_content } : {}),
        ...(ch.message?.tool_calls ? { tool_calls: ch.message.tool_calls } : {}),
      };
      finishReason = ch.finish_reason || "stop";
    } else if (aiResult?.response !== undefined) {
      messageObj.content = aiResult.response;
      if (aiResult.tool_calls) messageObj.tool_calls = aiResult.tool_calls;
    } else {
      messageObj.content = JSON.stringify(aiResult);
    }

    const promptTokens = usageObj?.prompt_tokens ?? Math.round(JSON.stringify(normalizedMessages).length / 4);
    const completionTokens = usageObj?.completion_tokens ?? Math.round(String(messageObj.content || "").length / 4);

    logAndNotify(ctx, env, {
      timestamp: t0,
      endpoint: "/v1/chat/completions",
      model,
      status: 200,
      latencyMs,
      promptTokens,
      completionTokens,
      stream: false,
    });

    return jsonResponse(
      {
        id: `chatcmpl-${t0}`,
        object: "chat.completion",
        created: Math.floor(t0 / 1000),
        model,
        choices: [{ index: 0, message: messageObj, finish_reason: finishReason }],
        usage: {
          prompt_tokens: promptTokens,
          completion_tokens: completionTokens,
          total_tokens: promptTokens + completionTokens,
          ...(usageObj?.neurons !== undefined ? { neurons: usageObj.neurons } : {}),
        },
      },
      200,
      origin
    );
  } catch (err) {
    const latencyMs = Date.now() - t0;
    logAndNotify(ctx, env, {
      timestamp: t0,
      endpoint: "/v1/chat/completions",
      model,
      status: 500,
      latencyMs,
      error: err?.message || String(err),
    });
    return errorResponse(err?.message || String(err), 500, "api_error", origin);
  }
}

async function handleEmbeddings(request, env, ctx, origin) {
  const t0 = Date.now();
  let body;
  try {
    body = await request.json();
  } catch {
    return errorResponse("Invalid JSON body", 400, "invalid_request_error", origin);
  }

  const model = resolveModel(body.model, env.DEFAULT_EMBEDDING_MODEL || "@cf/baai/bge-m3");
  let inputs = body.input;
  if (typeof inputs === "string") inputs = [inputs];
  if (!Array.isArray(inputs) || inputs.length === 0) {
    return errorResponse("Field 'input' is required (string or array of strings).", 400, "invalid_request_error", origin);
  }

  try {
    const aiResult = await env.AI.run(model, { text: inputs });
    const latencyMs = Date.now() - t0;

    const vectors = aiResult?.data || aiResult || [];
    const data = vectors.map((vec, index) => ({
      object: "embedding",
      index,
      embedding: Array.isArray(vec) ? vec : vec?.values || [],
    }));

    const promptTokens = Math.round(inputs.join(" ").length / 4);
    logAndNotify(ctx, env, {
      timestamp: t0,
      endpoint: "/v1/embeddings",
      model,
      status: 200,
      latencyMs,
      promptTokens,
      completionTokens: 0,
    });

    return jsonResponse(
      {
        object: "list",
        data,
        model,
        usage: { prompt_tokens: promptTokens, total_tokens: promptTokens },
      },
      200,
      origin
    );
  } catch (err) {
    const latencyMs = Date.now() - t0;
    logAndNotify(ctx, env, {
      timestamp: t0,
      endpoint: "/v1/embeddings",
      model,
      status: 500,
      latencyMs,
      error: err?.message || String(err),
    });
    return errorResponse(err?.message || String(err), 500, "api_error", origin);
  }
}

async function handleImageGeneration(request, env, ctx, origin) {
  const t0 = Date.now();
  let body;
  try {
    body = await request.json();
  } catch {
    return errorResponse("Invalid JSON body", 400, "invalid_request_error", origin);
  }

  const model = resolveModel(body.model, env.DEFAULT_IMAGE_MODEL || "@cf/black-forest-labs/flux-1-schnell");
  const prompt = body.prompt;
  if (!prompt) return errorResponse("Field 'prompt' is required.", 400, "invalid_request_error", origin);

  const responseFormat = body.response_format || "b64_json";

  try {
    let aiResult;
    // Flux-2 and Lucid-Origin require multipart FormData input
    if (model.includes("flux-2") || model.includes("lucid-origin")) {
      const form = new FormData();
      form.append("prompt", prompt);
      if (body.steps) form.append("steps", String(body.steps));
      if (body.width) form.append("width", String(body.width));
      if (body.height) form.append("height", String(body.height));
      if (body.guidance) form.append("guidance", String(body.guidance));
      const formResp = new Response(form);
      aiResult = await env.AI.run(model, {
        multipart: {
          body: formResp.body,
          contentType: formResp.headers.get("content-type"),
        },
      });
    } else {
      aiResult = await env.AI.run(model, {
        prompt,
        steps: body.steps || 4,
        ...(body.width ? { width: body.width } : {}),
        ...(body.height ? { height: body.height } : {}),
        ...(body.guidance ? { guidance: body.guidance } : {}),
      });
    }

    const latencyMs = Date.now() - t0;
    let b64 = "";
    if (typeof aiResult === "string") {
      b64 = aiResult;
    } else if (aiResult instanceof ReadableStream) {
      const buf = await new Response(aiResult).arrayBuffer();
      b64 = arrayBufferToBase64(buf);
    } else if (aiResult instanceof Uint8Array || aiResult instanceof ArrayBuffer) {
      b64 = arrayBufferToBase64(aiResult);
    } else if (aiResult?.image) {
      b64 = aiResult.image;
    } else if (aiResult?.data?.[0]) {
      b64 = aiResult.data[0];
    }

    let dataItem;
    if (responseFormat === "url" && env.STATS_KV) {
      const fileId = crypto.randomUUID();
      await env.STATS_KV.put(`img:${fileId}`, b64, { expirationTtl: 3600 });
      const workerOrigin = new URL(request.url).origin;
      dataItem = { url: `${workerOrigin}/v1/images/files/${fileId}` };
    } else {
      dataItem = { b64_json: b64 };
    }

    logAndNotify(ctx, env, {
      timestamp: t0,
      endpoint: "/v1/images/generations",
      model,
      status: 200,
      latencyMs,
    });

    return jsonResponse({ created: Math.floor(t0 / 1000), data: [dataItem] }, 200, origin);
  } catch (err) {
    const latencyMs = Date.now() - t0;
    logAndNotify(ctx, env, {
      timestamp: t0,
      endpoint: "/v1/images/generations",
      model,
      status: 500,
      latencyMs,
      error: err?.message || String(err),
    });
    return errorResponse(err?.message || String(err), 500, "api_error", origin);
  }
}

async function handleAudioTranscription(request, env, ctx, origin) {
  const t0 = Date.now();
  let model = env.DEFAULT_AUDIO_MODEL || "@cf/openai/whisper-large-v3-turbo";
  try {
    const form = await request.formData();
    const file = form.get("file");
    const reqModel = form.get("model");
    if (!file) return errorResponse("Multipart 'file' is required.", 400, "invalid_request_error", origin);

    model = resolveModel(reqModel, model);
    const language = form.get("language");
    const prompt = form.get("prompt");
    const task = form.get("task");
    const buf = await file.arrayBuffer();

    let aiInput;
    if (model.includes("deepgram")) {
      aiInput = {
        audio: {
          body: new Response(buf).body,
          contentType: file.type || "audio/mpeg",
        },
        ...(language ? { language: String(language) } : { detect_language: true }),
        smart_format: true,
      };
    } else if (model === "@cf/openai/whisper") {
      aiInput = { audio: Array.from(new Uint8Array(buf)) };
    } else {
      aiInput = {
        audio: arrayBufferToBase64(buf),
        ...(language ? { language: String(language) } : {}),
        ...(prompt ? { initial_prompt: String(prompt) } : {}),
        ...(task ? { task: String(task) } : {}),
      };
    }

    const aiResult = await env.AI.run(model, aiInput);
    const latencyMs = Date.now() - t0;

    const text = aiResult?.text || aiResult?.results?.channels?.[0]?.alternatives?.[0]?.transcript || "";
    logAndNotify(ctx, env, {
      timestamp: t0,
      endpoint: "/v1/audio/transcriptions",
      model,
      status: 200,
      latencyMs,
    });

    return jsonResponse({ text }, 200, origin);
  } catch (err) {
    const latencyMs = Date.now() - t0;
    logAndNotify(ctx, env, {
      timestamp: t0,
      endpoint: "/v1/audio/transcriptions",
      model,
      status: 500,
      latencyMs,
      error: err?.message || String(err),
    });
    return errorResponse(err?.message || String(err), 500, "api_error", origin);
  }
}

async function handleAudioSpeech(request, env, ctx, origin) {
  const t0 = Date.now();
  let body;
  try {
    body = await request.json();
  } catch {
    return errorResponse("Invalid JSON body", 400, "invalid_request_error", origin);
  }

  const model = resolveModel(body.model, env.DEFAULT_TTS_MODEL || "@cf/deepgram/aura-2-en");
  const text = body.input || body.text;
  if (!text) return errorResponse("Field 'input' is required.", 400, "invalid_request_error", origin);

  try {
    const audioStream = await env.AI.run(model, {
      text,
      ...(body.voice ? { speaker: body.voice } : {}),
    });
    const latencyMs = Date.now() - t0;

    logAndNotify(ctx, env, {
      timestamp: t0,
      endpoint: "/v1/audio/speech",
      model,
      status: 200,
      latencyMs,
      promptTokens: Math.round(text.length / 4),
    });

    return new Response(audioStream, {
      headers: {
        "Content-Type": "audio/mpeg",
        ...corsHeaders(origin),
      },
    });
  } catch (err) {
    const latencyMs = Date.now() - t0;
    logAndNotify(ctx, env, {
      timestamp: t0,
      endpoint: "/v1/audio/speech",
      model,
      status: 500,
      latencyMs,
      error: err?.message || String(err),
    });
    return errorResponse(err?.message || String(err), 500, "api_error", origin);
  }
}

async function handleRawRun(request, env, ctx, origin, modelPath) {
  const t0 = Date.now();
  let body;
  try {
    body = await request.json();
  } catch {
    return errorResponse("Invalid JSON body", 400, "invalid_request_error", origin);
  }

  const model = decodeURIComponent(modelPath || body.model || "");
  if (!model) return errorResponse("Model name is required in URL or body.model", 400, "invalid_request_error", origin);

  try {
    const aiRes = await env.AI.run(model, body.input || body);
    const latencyMs = Date.now() - t0;
    logAndNotify(ctx, env, {
      timestamp: t0,
      endpoint: "/v1/run",
      model,
      status: 200,
      latencyMs,
    });
    return jsonResponse({ success: true, model, latency_ms: latencyMs, result: aiRes }, 200, origin);
  } catch (err) {
    const latencyMs = Date.now() - t0;
    logAndNotify(ctx, env, {
      timestamp: t0,
      endpoint: "/v1/run",
      model,
      status: 500,
      latencyMs,
      error: err?.message || String(err),
    });
    return errorResponse(err?.message || String(err), 500, "api_error", origin);
  }
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const origin = request.headers.get("Origin") || "*";
    const path = url.pathname;

    if (request.method === "OPTIONS") {
      return new Response(null, { headers: corsHeaders(origin) });
    }

    // Telegram Bot Webhook (secured via secret header in handleTelegramWebhook)
    if (path === "/telegram/webhook" && request.method === "POST") {
      return handleTelegramWebhook(request, env);
    }

    // Hosted temporary generated images (when response_format="url")
    if (path.startsWith("/v1/images/files/") && request.method === "GET") {
      const id = path.replace("/v1/images/files/", "");
      const b64 = env.STATS_KV ? await env.STATS_KV.get(`img:${id}`) : null;
      if (!b64) return errorResponse("Image expired or not found", 404, "not_found", origin);
      return new Response(base64ToUint8Array(b64), {
        headers: { "Content-Type": "image/png", "Cache-Control": "public, max-age=3600", ...corsHeaders(origin) },
      });
    }

    // Health check
    if (path === "/" || path === "/health") {
      return jsonResponse(
        {
          status: "healthy",
          service: "OpenAIWorkersAI Gateway",
          tehran_time: formatTehranTime(),
          endpoints: [
            "GET  /v1/models",
            "POST /v1/chat/completions",
            "POST /v1/embeddings",
            "POST /v1/images/generations",
            "POST /v1/audio/transcriptions",
            "POST /v1/audio/speech",
            "POST /v1/run/<@cf/...>",
          ],
        },
        200,
        origin
      );
    }

    // Authenticated OpenAI-compatible routes
    if (path.startsWith("/v1/")) {
      if (!authenticate(request, env)) {
        return errorResponse("Invalid or missing API Key.", 401, "authentication_error", origin);
      }

      if (path === "/v1/models" && request.method === "GET") {
        return handleModels(env, origin);
      }
      if (path === "/v1/chat/completions" && request.method === "POST") {
        return handleChatCompletions(request, env, ctx, origin);
      }
      if (path === "/v1/embeddings" && request.method === "POST") {
        return handleEmbeddings(request, env, ctx, origin);
      }
      if (path === "/v1/images/generations" && request.method === "POST") {
        return handleImageGeneration(request, env, ctx, origin);
      }
      if (path === "/v1/audio/transcriptions" && request.method === "POST") {
        return handleAudioTranscription(request, env, ctx, origin);
      }
      if (path === "/v1/audio/speech" && request.method === "POST") {
        return handleAudioSpeech(request, env, ctx, origin);
      }
      if (path.startsWith("/v1/run") && request.method === "POST") {
        const modelPath = path.replace(/^\/v1\/run\/?/, "");
        return handleRawRun(request, env, ctx, origin, modelPath);
      }
    }

    return errorResponse("Not Found", 404, "invalid_request_error", origin);
  },
};
