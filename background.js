const GEMINI_BASE_URL = "https://generativelanguage.googleapis.com/v1beta/models";
const GROQ_CHAT_URL = "https://api.groq.com/openai/v1/chat/completions";
// Tried in order; a model that fails is skipped while it cools down.
const GROQ_MODELS = ["openai/gpt-oss-120b", "llama-3.3-70b-versatile", "openai/gpt-oss-20b", "llama-3.1-8b-instant"];
const SYSTEM_PROMPT = [
  "Bạn là trợ giảng tiếng Việt.",
  "Hãy giải từng câu hỏi dựa trên nội dung được cung cấp.",
  "Các lựa chọn được đánh thứ tự A, B, C, D, E theo đúng thứ tự trong mảng choices.",
  "Chỉ trả lời mỗi câu trên một dòng theo mẫu: Câu 1: B.",
  "Không chép lại đáp án, không giải thích, không dùng Markdown và không thêm lời mở đầu hay kết luận.",
  "Nếu thiếu dữ kiện hoặc không xác định được, ghi: Câu 1: Không chắc chắn."
].join(" ");
const MAX_MODEL_ATTEMPTS = 5;
const REQUEST_TIMEOUT_MS = 45000;
const MINUTE = 60 * 1000;
const DAY = 24 * 60 * MINUTE;

// Optional local config.js (git-ignored) bundles default Groq keys.
try { importScripts("config.js"); } catch {}

chrome.runtime.onInstalled.addListener(async () => {
  const { groqApiKey } = await chrome.storage.local.get("groqApiKey");
  const [firstDefault] = self.DEFAULT_GROQ_API_KEYS || [];
  if (!groqApiKey && firstDefault) await chrome.storage.local.set({ groqApiKey: firstDefault });
});

// Cooldowns belong to one API key's quota, so a new key starts clean.
chrome.storage.onChanged.addListener((changes) => {
  if (changes.geminiApiKey || changes.groqApiKey) chrome.storage.local.remove("modelCooldowns");
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type === "LIST_GEMINI_MODELS") {
    listGeminiModels(message.apiKey)
      .then((models) => sendResponse({ ok: true, models }))
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }

  if (message?.type !== "ANALYZE_QUESTIONS") return;

  analyzeQuestions(message.questions)
    .then((result) => sendResponse({ ok: true, result }))
    .catch((error) => sendResponse({ ok: false, error: error.message }));

  return true;
});

async function listGeminiModels(providedApiKey) {
  const stored = await chrome.storage.local.get("geminiApiKey");
  const apiKey = providedApiKey?.trim() || stored.geminiApiKey;
  if (!apiKey) throw new Error("Hãy nhập Gemini API key trước.");

  const response = await fetch(`${GEMINI_BASE_URL}?pageSize=1000`, {
    headers: { "x-goog-api-key": apiKey }
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const detail = payload?.error?.message || `Không thể tải danh sách model (${response.status}).`;
    throw new Error(friendlyGeminiError(detail, response.status));
  }

  return (payload.models || [])
    .filter((model) => model.supportedGenerationMethods?.includes("generateContent"))
    .map((model) => ({
      id: String(model.name || "").replace(/^models\//, ""),
      label: model.displayName || model.name
    }))
    .filter((model) => model.id)
    .sort((a, b) => a.label.localeCompare(b.label));
}

async function analyzeQuestions(questions) {
  if (!Array.isArray(questions) || questions.length === 0) {
    throw new Error("Không tìm thấy câu hỏi nào trên trang.");
  }
  const { geminiApiKey, groqApiKey } = await chrome.storage.local.get(["geminiApiKey", "groqApiKey"]);
  const groqKeys = [...new Set([groqApiKey, ...(self.DEFAULT_GROQ_API_KEYS || [])].filter(Boolean))];
  if (!geminiApiKey && !groqKeys.length) {
    throw new Error("Bạn chưa cấu hình API key. Hãy mở Cài đặt của extension và nhập Gemini hoặc Groq API key.");
  }
  if (!groqKeys.length) return analyzeWithGemini(questions);
  if (!geminiApiKey) return analyzeWithGroq(questions, groqKeys);
  try {
    return await analyzeWithGemini(questions);
  } catch (geminiError) {
    return analyzeWithGroq(questions, groqKeys).catch((groqError) => {
      throw new Error(`Gemini: ${geminiError.message}\nGroq: ${groqError.message}`);
    });
  }
}

// Free-tier limits are per Groq account and model, so each key+model pair cools down separately.
async function analyzeWithGroq(questions, apiKeys) {
  const { modelCooldowns = {} } = await chrome.storage.local.get("modelCooldowns");
  let invalidKeys = 0;
  keys: for (const apiKey of apiKeys) {
    const keySlot = `groq:${apiKey.slice(-6)}`;
    if (modelCooldowns[keySlot] > Date.now()) {
      invalidKeys += 1;
      continue;
    }
    for (const model of GROQ_MODELS) {
      const slot = `groq:${apiKey.slice(-6)}:${model}`;
      if (modelCooldowns[slot] > Date.now()) continue;
      let response;
      try {
        response = await fetch(GROQ_CHAT_URL, {
          method: "POST",
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
          body: JSON.stringify({
            model,
            temperature: 0.2,
            messages: [
              { role: "system", content: SYSTEM_PROMPT },
              { role: "user", content: JSON.stringify(questions) }
            ]
          })
        });
      } catch (error) {
        if (error.name !== "TimeoutError") throw new Error("Không kết nối được tới Groq. Hãy kiểm tra mạng rồi thử lại.");
        await coolDownModel(slot, 5 * MINUTE);
        continue;
      }
      const payload = await response.json().catch(() => ({}));
      const text = payload.choices?.[0]?.message?.content?.trim();
      if (response.ok && text) return text;

      const detail = payload?.error?.message || `Groq API trả về lỗi ${response.status}.`;
      if (response.status === 401) {
        invalidKeys += 1;
        await coolDownModel(keySlot, DAY);
        continue keys;
      }
      const retrySeconds = Number(response.headers.get("retry-after"));
      const cooldownMs = response.status === 429 || response.status === 413 ? (retrySeconds > 0 ? retrySeconds * 1000 : 10 * MINUTE)
        : /does not exist|decommissioned|model_not_found|not supported/i.test(detail) ? 30 * DAY
        : response.status >= 500 ? 5 * MINUTE : 0;
      if (!cooldownMs) throw new Error(detail);
      await coolDownModel(slot, cooldownMs);
    }
  }
  if (invalidKeys === apiKeys.length) throw new Error("Groq API key không hợp lệ. Hãy tạo key mới tại console.groq.com và dán lại.");
  throw new Error(`Tất cả ${apiKeys.length} Groq key đang hết lượt hoặc quá tải. Hãy thử lại sau ít phút hoặc thêm key từ tài khoản Groq khác.`);
}

async function analyzeWithGemini(questions, attemptedModels = new Set(), candidateModel) {
  const { geminiApiKey, geminiModel, modelCooldowns: cooldowns = {} } =
    await chrome.storage.local.get(["geminiApiKey", "geminiModel", "modelCooldowns"]);

  if (!geminiModel) {
    throw new Error("Chưa chọn model. Hãy mở Cài đặt để extension tự tải model phù hợp.");
  }

  const resolvedModel = candidateModel || await resolveModelId(geminiModel, geminiApiKey);
  // The saved model failed recently: skip it without spending a request.
  if (cooldowns[resolvedModel] > Date.now()) {
    const next = await pickFallbackModel("", geminiApiKey, attemptedModels, cooldowns);
    if (next) return analyzeWithGemini(questions, attemptedModels, next);
    const waitMinutes = Math.ceil((Math.min(...Object.values(cooldowns).filter((t) => t > Date.now())) - Date.now()) / MINUTE);
    throw new Error(`Các model Gemini khả dụng vừa bị lỗi hoặc hết quota. Hãy thử lại sau khoảng ${waitMinutes} phút.`);
  }
  attemptedModels.add(resolvedModel);
  const model = encodeURIComponent(resolvedModel);
  const response = await fetch(`${GEMINI_BASE_URL}/${model}:generateContent`, {
    method: "POST",
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    headers: {
      "Content-Type": "application/json",
      "x-goog-api-key": geminiApiKey
    },
    body: JSON.stringify({
      system_instruction: { parts: [{ text: SYSTEM_PROMPT }] },
      contents: [{
        role: "user",
        parts: [{ text: JSON.stringify(questions) }]
      }],
      generationConfig: {
        temperature: 0.2
      }
    })
  }).catch((error) => {
    if (error.name !== "TimeoutError") throw error;
    // A hung model is treated like a 503 so the fallback below switches models.
    return new Response(JSON.stringify({ error: { message: "Model phản hồi quá lâu." } }), { status: 504 });
  });

  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const detail = payload?.error?.message || `Gemini API trả về lỗi ${response.status}.`;
    const quotaExceeded = response.status === 429 || /quota exceeded|rate limit/i.test(detail);
    const temporarilyBusy = response.status === 503 ||
      response.status >= 500 ||
      /high demand|overloaded|temporarily unavailable|try again later|unavailable/i.test(detail);
    const modelUnavailable = /model .*not found|not found for api version|not supported|unsupported model|no longer available/i.test(detail);
    const details = payload?.error?.details || [];
    const perDay = details.some((d) => d.violations?.some((v) => /PerDay/i.test(v.quotaId || "")));
    const retrySeconds = Math.ceil(parseFloat(details.find((d) => d.retryDelay)?.retryDelay));
    const cooldownMs = modelUnavailable ? 30 * DAY
      : quotaExceeded ? (perDay || /limit: 0\b/.test(detail) ? DAY : retrySeconds > 0 ? retrySeconds * 1000 : 10 * MINUTE)
      : temporarilyBusy ? 5 * MINUTE : 0;
    if (cooldownMs) await coolDownModel(resolvedModel, cooldownMs);
    if (cooldownMs && attemptedModels.size < MAX_MODEL_ATTEMPTS) {
      const next = await pickFallbackModel(detail, geminiApiKey, attemptedModels, cooldowns);
      if (next) return analyzeWithGemini(questions, attemptedModels, next);
    }
    if (quotaExceeded) {
      if (perDay) throw new Error("Gemini đã hết quota miễn phí trong ngày của API key này. Hãy chờ sang ngày mới, dùng API key khác hoặc bật thanh toán trong Google AI Studio.");
      if (retrySeconds > 0) throw new Error(`Gemini free tier giới hạn số lần gọi mỗi phút. Hãy chờ khoảng ${retrySeconds} giây rồi bấm phân tích lại.`);
      throw new Error("Gemini đã hết quota cho các model khả dụng. Hãy chờ hết thời gian giới hạn, dùng API key khác hoặc bật thanh toán trong Google AI Studio.");
    }
    if (temporarilyBusy) {
      throw new Error("Các model Gemini khả dụng đang quá tải tạm thời. Extension đã thử tự đổi model nhưng chưa thành công, hãy thử lại sau vài phút.");
    }
    if (modelUnavailable) {
      throw new Error("Model Gemini đã lưu không còn khả dụng. Hãy mở Cài đặt và bấm Tải lại để chọn model mới.");
    }
    throw new Error(friendlyGeminiError(detail, response.status));
  }

  const text = extractGeminiText(payload);
  if (!text) throw new Error("API không trả về nội dung có thể hiển thị.");
  if (resolvedModel !== geminiModel) await chrome.storage.local.set({ geminiModel: resolvedModel });
  return text;
}

function friendlyGeminiError(detail, status) {
  if (/project has been denied access/i.test(detail)) {
    return "Dự án Google của API key này đã bị từ chối truy cập Gemini. Hãy tạo API key bằng tài khoản Google cá nhân trong một project mới tại Google AI Studio; nếu vẫn lỗi, chủ tài khoản cần liên hệ Google Support. Tài khoản trường học/cơ quan có thể bị quản trị viên giới hạn.";
  }
  if (/api key not valid|invalid api key/i.test(detail)) {
    return "Gemini API key không hợp lệ. Hãy tạo key mới trong Google AI Studio và dán lại toàn bộ key.";
  }
  if (status === 403 || /permission denied|permission_denied/i.test(detail)) {
    return "API key không có quyền sử dụng Gemini API. Hãy kiểm tra project, điều khoản sử dụng, giới hạn API key hoặc thử project mới trong Google AI Studio.";
  }
  return detail;
}

async function pickFallbackModel(detail, apiKey, attemptedModels, cooldowns) {
  const usable = (id) => !attemptedModels.has(id) && !(cooldowns[id] > Date.now());
  // Google's deprecation message names its replacement, e.g. "use models/gemini-4-carbon".
  const suggested = detail.match(/use models\/([\w.-]+)/i)?.[1];
  if (suggested && usable(suggested)) return suggested;
  const models = await listGeminiModels(apiKey).catch(() => []);
  return models
    .filter((model) => {
      const value = `${model.id} ${model.label}`.toLowerCase();
      return value.includes("gemini") &&
        !/(embedding|embed|image|imagen|tts|audio|live|robotics|computer.use|aqa)/.test(value) &&
        usable(model.id);
    })
    .sort((a, b) => fallbackScore(b) - fallbackScore(a))[0]?.id;
}

async function coolDownModel(model, ms) {
  const { modelCooldowns = {} } = await chrome.storage.local.get("modelCooldowns");
  const now = Date.now();
  const active = Object.fromEntries(Object.entries(modelCooldowns).filter(([, until]) => until > now));
  await chrome.storage.local.set({ modelCooldowns: { ...active, [model]: now + ms } });
}

function fallbackScore(model) {
  const value = `${model.id} ${model.label}`.toLowerCase();
  let score = /flash[- ]lite/.test(value) ? 10000 : 20000;
  const version = value.match(/gemini[- ]?(\d+)(?:\.(\d+))?/);
  if (version) score += Number(version[1]) * 100 + Number(version[2] || 0);
  if (!/(preview|experimental|exp)/.test(value)) score += 1000;
  return score;
}

async function resolveModelId(configuredModel, apiKey) {
  if (configuredModel !== "gemini-3.7-flash") return configuredModel;
  try {
    const models = await listGeminiModels(apiKey);
    const match = models.find((model) => {
      const value = `${model.id} ${model.label}`.toLowerCase();
      return value.includes("3.7") && value.includes("flash");
    });
    return match?.id || configuredModel;
  } catch {
    return configuredModel;
  }
}

function extractGeminiText(payload) {
  return (payload.candidates || [])
    .flatMap((candidate) => candidate?.content?.parts || [])
    .filter((part) => typeof part.text === "string")
    .map((part) => part.text)
    .join("\n")
    .trim();
}
