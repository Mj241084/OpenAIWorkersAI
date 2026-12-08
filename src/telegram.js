/**
 * Rich Telegram Bot API Panel for OpenAIWorkersAI
 * Displays usage metrics, latencies, errors, model breakdown, and live alerts in Tehran Time (Asia/Tehran).
 */

import {
  escapeHtml,
  formatTehranTime,
  getTelegramConfig,
  getTelemetrySnapshot,
  resetTelemetry,
  saveTelegramConfig,
} from "./telemetry.js";

const TG_API = "https://api.telegram.org/bot";

export async function tgCall(token, method, body) {
  if (!token) return null;
  const resp = await fetch(`${TG_API}${token}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  try {
    return await resp.json();
  } catch {
    return null;
  }
}

function mainKeyboard(notifyMode = "errors") {
  const notifyLabel =
    notifyMode === "all"
      ? "🔔 هشدار: همه درخواست‌ها"
      : notifyMode === "errors"
      ? "🔔 هشدار: فقط خطاها"
      : "🔕 هشدار: خاموش";

  return {
    inline_keyboard: [
      [
        { text: "📊 آمار کلی", callback_data: "panel:overview" },
        { text: "🤖 آمار مدل‌ها", callback_data: "panel:models" },
      ],
      [
        { text: "🕒 آخرین لاگ‌ها", callback_data: "panel:logs" },
        { text: "🚨 لاگ خطاها", callback_data: "panel:errors" },
      ],
      [
        { text: "⚡ تست زنده سلامت", callback_data: "panel:health" },
        { text: notifyLabel, callback_data: "panel:toggle_notify" },
      ],
      [
        { text: "🔄 بروزرسانی پنل", callback_data: "panel:overview" },
        { text: "🗑 پاک‌سازی آمار", callback_data: "panel:confirm_reset" },
      ],
    ],
  };
}

function renderOverview(snapshot, cfg, workerUrl) {
  const { stats } = snapshot;
  const total = stats.totalRequests || 0;
  const ok = stats.successRequests || 0;
  const err = stats.errorRequests || 0;
  const rate = total > 0 ? ((ok / total) * 100).toFixed(1) : "100.0";
  const avgMs = total > 0 ? Math.round(stats.totalLatencyMs / total) : 0;
  const minMs = stats.minLatencyMs ?? 0;
  const maxMs = stats.maxLatencyMs || 0;
  const totalTok = (stats.totalPromptTokens || 0) + (stats.totalCompletionTokens || 0);

  const epLines = Object.entries(stats.byEndpoint || {})
    .sort((a, b) => b[1].calls - a[1].calls)
    .map(([ep, d]) => {
      const avg = d.calls ? Math.round(d.totalLatencyMs / d.calls) : 0;
      return `• <code>${escapeHtml(ep)}</code>: <b>${d.calls}</b> بار (خطا: ${d.errors} | میانگین: ${avg}ms)`;
    });

  const notifyText =
    cfg.notifyMode === "all"
      ? "همه درخواست‌ها 🟢"
      : cfg.notifyMode === "errors"
      ? "فقط خطاها 🟡"
      : "خاموش 🔴";

  return [
    `🛰 <b>پنل مانیتورینگ OpenAIWorkersAI</b>`,
    `🕒 <b>زمان تهران:</b> <code>${escapeHtml(formatTehranTime())}</code>`,
    workerUrl ? `🔗 <b>اندپوینت:</b> <code>${escapeHtml(workerUrl)}/v1</code>` : "",
    ``,
    `📈 <b>آمار کل درخواست‌ها</b>`,
    `• کل درخواست‌ها: <b>${total}</b> (موفق: <b>${ok}</b> ✅ | خطا: <b>${err}</b> ❌)`,
    `• نرخ موفقیت: <b>${rate}%</b>`,
    `• توکن مصرفی کل: <b>${totalTok.toLocaleString("en-US")}</b> (ورودی: ${stats.totalPromptTokens.toLocaleString("en-US")} | خروجی: ${stats.totalCompletionTokens.toLocaleString("en-US")})`,
    ``,
    `⏱ <b>تاخیر (Latency)</b>`,
    `• میانگین: <b>${avgMs} ms</b> | کمترین: <b>${minMs} ms</b> | بیشترین: <b>${maxMs} ms</b>`,
    ``,
    `🔌 <b>مصرف به تفکیک اندپوینت</b>`,
    epLines.length ? epLines.join("\n") : "• هنوز درخواستی ثبت نشده است.",
    ``,
    `🔔 <b>حالت پوش‌نوتیفیکیشن:</b> ${notifyText}`,
    `🗓 <b>شروع ثبت آمار از:</b> <code>${escapeHtml(formatTehranTime(stats.startedAt))}</code>`,
  ]
    .filter(Boolean)
    .join("\n");
}

function renderLogs(snapshot) {
  const logs = snapshot.logs || [];
  if (!logs.length) {
    return `🕒 <b>آخرین درخواست‌ها</b>\n\nهنوز هیچ درخواستی ثبت نشده است.\n🕒 <code>${escapeHtml(formatTehranTime())}</code>`;
  }
  const lines = logs.slice(0, 12).map((l, idx) => {
    const icon = l.status >= 200 && l.status < 400 && !l.err ? "✅" : "❌";
    const tokStr = l.pt || l.ct ? ` | ${l.pt + l.ct} tok` : "";
    const streamStr = l.stream ? " 🌊" : "";
    const shortModel = String(l.model).replace(/^@cf\//, "");
    const errPart = l.err ? `\n   └ <i>${escapeHtml(l.err.slice(0, 80))}</i>` : "";
    return `${idx + 1}. ${icon} <code>${escapeHtml(l.tehran)}</code> | <b>${l.ms}ms</b>${streamStr}\n   <code>${escapeHtml(l.ep)}</code> → <code>${escapeHtml(shortModel)}</code> [${l.status}${tokStr}]${errPart}`;
  });
  return `🕒 <b>۱۲ درخواست اخیر (به وقت تهران)</b>\n\n${lines.join("\n\n")}`;
}

function renderErrors(snapshot) {
  const errors = snapshot.errors || [];
  if (!errors.length) {
    return `🚨 <b>لاگ خطاها</b>\n\nهیچ خطایی تا این لحظه ثبت نشده! 🎉\n🕒 <code>${escapeHtml(formatTehranTime())}</code>`;
  }
  const lines = errors.slice(0, 10).map((e, idx) => {
    const shortModel = String(e.model).replace(/^@cf\//, "");
    return `${idx + 1}. ❌ <code>${escapeHtml(e.tehran)}</code> [${e.status}] (${e.ms}ms)\n   <code>${escapeHtml(e.ep)}</code> | <code>${escapeHtml(shortModel)}</code>\n   💬 <i>${escapeHtml(e.err || "Unknown error")}</i>`;
  });
  return `🚨 <b>۱۰ خطای اخیر (به وقت تهران)</b>\n\n${lines.join("\n\n")}`;
}

function renderModels(snapshot) {
  const entries = Object.entries(snapshot.stats.byModel || {}).sort(
    (a, b) => b[1].calls - a[1].calls
  );
  if (!entries.length) {
    return `🤖 <b>آمار به تفکیک مدل</b>\n\nهنوز مدلی فراخوانی نشده است.\n🕒 <code>${escapeHtml(formatTehranTime())}</code>`;
  }
  const lines = entries.slice(0, 15).map(([model, d], idx) => {
    const avg = d.calls ? Math.round(d.totalLatencyMs / d.calls) : 0;
    const shortModel = model.replace(/^@cf\//, "");
    return `${idx + 1}. <code>${escapeHtml(shortModel)}</code>\n   فراخوانی: <b>${d.calls}</b> | خطا: <b>${d.errors}</b> | میانگین: <b>${avg}ms</b> | توکن: <b>${d.tokens}</b>\n   آخرین مصرف: <code>${escapeHtml(formatTehranTime(d.lastUsedAt))}</code>`;
  });
  return `🤖 <b>گزارش مصرف مدل‌ها</b>\n\n${lines.join("\n\n")}`;
}

async function runLiveHealthCheck(env) {
  const t0 = Date.now();
  const model = env.DEFAULT_CHAT_MODEL || "@cf/google/gemma-4-26b-a4b-it";
  try {
    const res = await env.AI.run(model, {
      messages: [{ role: "user", content: "Reply with just: OK" }],
      max_tokens: 16,
      temperature: 0,
      chat_template_kwargs: { enable_thinking: false },
    });
    const ms = Date.now() - t0;
    const txt =
      res?.choices?.[0]?.message?.content ||
      res?.response ||
      JSON.stringify(res).slice(0, 80);
    return [
      `⚡ <b>نتیجه تست زنده سلامت</b>`,
      ``,
      `• وضعیت: <b>سالم و متصل ✅</b>`,
      `• مدل تست‌شده: <code>${escapeHtml(model)}</code>`,
      `• تاخیر بایندینگ AI: <b>${ms} ms</b>`,
      `• پاسخ مدل: <code>${escapeHtml(String(txt).trim())}</code>`,
      `🕒 <b>زمان تهران:</b> <code>${escapeHtml(formatTehranTime())}</code>`,
    ].join("\n");
  } catch (err) {
    const ms = Date.now() - t0;
    return [
      `⚡ <b>نتیجه تست زنده سلامت</b>`,
      ``,
      `• وضعیت: <b>خطا در اتصال ❌</b>`,
      `• تاخیر: <b>${ms} ms</b>`,
      `• متن خطا: <code>${escapeHtml(err?.message || String(err))}</code>`,
      `🕒 <b>زمان تهران:</b> <code>${escapeHtml(formatTehranTime())}</code>`,
    ].join("\n");
  }
}

export async function sendPushNotification(env, entry) {
  const token = env.TG_BOT_TOKEN;
  if (!token || !env.STATS_KV) return;

  const cfg = await getTelegramConfig(env.STATS_KV);
  const targetChatId = env.TG_OWNER_ID ? Number(env.TG_OWNER_ID) : cfg.ownerChatId;
  if (!targetChatId) return;

  const isErr = !(entry.status >= 200 && entry.status < 400 && !entry.error);
  if (cfg.notifyMode === "off") return;
  if (cfg.notifyMode === "errors" && !isErr) return;

  const icon = isErr ? "🚨 <b>خطا در درخواست API</b>" : "📡 <b>گزارش درخواست API</b>";
  const tokStr =
    entry.promptTokens || entry.completionTokens
      ? `\n• توکن: <b>${(entry.promptTokens || 0) + (entry.completionTokens || 0)}</b> (${entry.promptTokens || 0} in / ${entry.completionTokens || 0} out)`
      : "";
  const errStr = entry.error
    ? `\n• خطا: <code>${escapeHtml(String(entry.error).slice(0, 300))}</code>`
    : "";

  const text = [
    icon,
    `• زمان تهران: <code>${escapeHtml(formatTehranTime(entry.timestamp))}</code>`,
    `• اندپوینت: <code>${escapeHtml(entry.endpoint)}</code>`,
    `• مدل: <code>${escapeHtml(entry.model)}</code>`,
    `• وضعیت: <b>${entry.status}</b> | تاخیر: <b>${entry.latencyMs} ms</b>${entry.stream ? " (Stream)" : ""}${tokStr}${errStr}`,
  ].join("\n");

  await tgCall(token, "sendMessage", {
    chat_id: targetChatId,
    text,
    parse_mode: "HTML",
    disable_web_page_preview: true,
  });
}

export async function handleTelegramWebhook(request, env) {
  const token = env.TG_BOT_TOKEN;
  if (!token) return new Response("Bot token not configured", { status: 500 });

  // Optional Telegram webhook secret validation
  if (env.TG_WEBHOOK_SECRET) {
    const hdr = request.headers.get("X-Telegram-Bot-Api-Secret-Token");
    if (hdr !== env.TG_WEBHOOK_SECRET) {
      return new Response("Unauthorized webhook", { status: 401 });
    }
  }

  let update;
  try {
    update = await request.json();
  } catch {
    return new Response("Bad JSON", { status: 400 });
  }

  const origin = new URL(request.url).origin;
  const cfg = await getTelegramConfig(env.STATS_KV);

  const strictOwnerId = env.TG_OWNER_ID ? Number(env.TG_OWNER_ID) : null;

  // 1. Handle Slash Commands / Messages
  if (update.message) {
    const msg = update.message;
    const chatId = msg.chat?.id;
    const userId = msg.from?.id;
    const text = (msg.text || "").trim();

    if (!chatId || !userId) return new Response("ok");

    if (strictOwnerId) {
      if (userId !== strictOwnerId || chatId !== strictOwnerId) {
        await tgCall(token, "sendMessage", {
          chat_id: chatId,
          text: "⛔ این ربات کاملاً خصوصی است و فقط برای مالک مجاز کار می‌کند.",
        });
        return new Response("ok");
      }
      if (cfg.ownerChatId !== strictOwnerId) {
        cfg.ownerChatId = strictOwnerId;
        await saveTelegramConfig(env.STATS_KV, cfg);
      }
    } else if (!cfg.ownerChatId) {
      cfg.ownerChatId = chatId;
      await saveTelegramConfig(env.STATS_KV, cfg);
    } else if (cfg.ownerChatId !== chatId) {
      await tgCall(token, "sendMessage", {
        chat_id: chatId,
        text: "⛔ این ربات خصوصی است.",
      });
      return new Response("ok");
    }

    const cmd = text.split(/\s+/)[0].toLowerCase();
    const snapshot = await getTelemetrySnapshot(env.STATS_KV);

    let replyText = "";
    if (cmd === "/logs") {
      replyText = renderLogs(snapshot);
    } else if (cmd === "/errors") {
      replyText = renderErrors(snapshot);
    } else if (cmd === "/models") {
      replyText = renderModels(snapshot);
    } else if (cmd === "/health") {
      replyText = await runLiveHealthCheck(env);
    } else if (cmd === "/help") {
      replyText = [
        `📖 <b>راهنمای OpenAIWorkersAI</b>`,
        ``,
        `🔗 <b>Base URL:</b> <code>${escapeHtml(origin)}/v1</code>`,
        `🔑 <b>API Key:</b> <code>${escapeHtml(env.API_KEY)}</code>`,
        ``,
        `<b>دستورات پنل:</b>`,
        `/panel یا /start — داشبورد تعاملی اصلی`,
        `/stats — آمار کلی مصرف و تاخیر`,
        `/logs — ۱۲ درخواست اخیر به وقت تهران`,
        `/errors — ۱۰ خطای اخیر`,
        `/models — مصرف به تفکیک مدل`,
        `/health — تست زنده اتصال به Workers AI`,
      ].join("\n");
    } else {
      replyText = renderOverview(snapshot, cfg, origin);
    }

    await tgCall(token, "sendMessage", {
      chat_id: chatId,
      text: replyText,
      parse_mode: "HTML",
      disable_web_page_preview: true,
      reply_markup: mainKeyboard(cfg.notifyMode),
    });
    return new Response("ok");
  }

  // 2. Handle Inline Keyboard Callbacks
  if (update.callback_query) {
    const cq = update.callback_query;
    const chatId = cq.message?.chat?.id;
    const userId = cq.from?.id;
    const messageId = cq.message?.message_id;
    const data = cq.data || "";

    const unauthorized = strictOwnerId
      ? userId !== strictOwnerId || chatId !== strictOwnerId
      : !chatId || (cfg.ownerChatId && cfg.ownerChatId !== chatId);

    if (unauthorized) {
      await tgCall(token, "answerCallbackQuery", {
        callback_query_id: cq.id,
        text: "⛔ دسترسی غیرمجاز",
        show_alert: true,
      });
      return new Response("ok");
    }

    let text = "";
    let markup = mainKeyboard(cfg.notifyMode);
    let toast = "بروزرسانی شد ✅";

    if (data === "panel:toggle_notify") {
      const order = ["errors", "all", "off"];
      const idx = order.indexOf(cfg.notifyMode || "errors");
      cfg.notifyMode = order[(idx + 1) % order.length];
      await saveTelegramConfig(env.STATS_KV, cfg);
      const snapshot = await getTelemetrySnapshot(env.STATS_KV);
      text = renderOverview(snapshot, cfg, origin);
      markup = mainKeyboard(cfg.notifyMode);
      toast =
        cfg.notifyMode === "all"
          ? "هشدار برای همه درخواست‌ها روشن شد 🔔"
          : cfg.notifyMode === "errors"
          ? "هشدار فقط روی خطاها تنظیم شد 🟡"
          : "هشدارها خاموش شد 🔕";
    } else if (data === "panel:confirm_reset") {
      text = `⚠️ <b>تایید پاک‌سازی آمار و لاگ‌ها</b>\n\nآیا مطمئن هستید که می‌خواهید کل آمار، تاریخچه درخواست‌ها و لاگ خطاها را پاک کنید؟`;
      markup = {
        inline_keyboard: [
          [
            { text: "✅ بله، پاک کن", callback_data: "panel:do_reset" },
            { text: "❌ انصراف", callback_data: "panel:overview" },
          ],
        ],
      };
      toast = "تایید پاک‌سازی";
    } else if (data === "panel:do_reset") {
      await resetTelemetry(env.STATS_KV);
      const snapshot = await getTelemetrySnapshot(env.STATS_KV);
      text = renderOverview(snapshot, cfg, origin);
      markup = mainKeyboard(cfg.notifyMode);
      toast = "تمامی آمار و لاگ‌ها پاک شد 🗑";
    } else if (data === "panel:health") {
      await tgCall(token, "answerCallbackQuery", {
        callback_query_id: cq.id,
        text: "در حال تست زنده مدل...",
      });
      text = await runLiveHealthCheck(env);
      await tgCall(token, "editMessageText", {
        chat_id: chatId,
        message_id: messageId,
        text,
        parse_mode: "HTML",
        disable_web_page_preview: true,
        reply_markup: markup,
      });
      return new Response("ok");
    } else {
      const snapshot = await getTelemetrySnapshot(env.STATS_KV);
      if (data === "panel:logs") {
        text = renderLogs(snapshot);
      } else if (data === "panel:errors") {
        text = renderErrors(snapshot);
      } else if (data === "panel:models") {
        text = renderModels(snapshot);
      } else {
        text = renderOverview(snapshot, cfg, origin);
      }
    }

    await tgCall(token, "answerCallbackQuery", {
      callback_query_id: cq.id,
      text: toast,
    });

    await tgCall(token, "editMessageText", {
      chat_id: chatId,
      message_id: messageId,
      text,
      parse_mode: "HTML",
      disable_web_page_preview: true,
      reply_markup: markup,
    });
    return new Response("ok");
  }

  return new Response("ok");
}
